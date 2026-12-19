import type { ConfigByService, ServiceId } from '../config/schema.ts';
import { apiKeyHeader } from '../core/auth.ts';
import { SHORT_READ_TTL_MS, cached } from '../core/cache.ts';
import { ServiceError } from '../core/errors.ts';
import { fenceText } from '../core/fence.ts';
import { ServiceHttp } from '../core/http.ts';
import { diagnoseConnection, type ConnectionDiagnosis, type HealthCheck, type HealthCheckCapable, type ServiceAdapter, type ServiceUser } from './types.ts';

const SERVERS_PATH = '/api/v2/public/servers';
const KEY_REMEDY = 'Tracearr refused the API key. Generate one in Tracearr under Settings → Data & API → API, signed in as the owner.';

type RawServer = { server_name?: string; status?: string; reason?: string | null; historical?: boolean };
type RawServers = { data?: RawServer[]; tracearr_version?: string };

type RawAccount = { server_id?: string; server_type?: string; server_user_id?: string; external_user_id?: string; username?: string };
type RawIdentity = { id?: string; accounts?: RawAccount[] };
type Page<T> = { data?: T[]; meta?: { nextCursor?: string | null } };

/** One play as Tracearr stores it. A resumed play is one row, described by its first session. */
export type TracearrPlay = {
    media_type?: string;
    media_title?: string | null;
    show_title?: string | null;
    year?: number | null;
    started_at?: string;
    product?: string | null;
    is_transcode?: boolean | null;
    video_decision?: string | null;
    audio_decision?: string | null;
    source_video_codec?: string | null;
    source_audio_codec?: string | null;
    resolution?: string | null;
    transcode_info?: { reasons?: string[] } | null;
    user?: { server_user_id?: string };
};

/** A film or an episode somebody played. An episode carries its series' ids beside its own. */
export type TracearrPlayed = {
    media_type?: string;
    title?: string;
    year?: number | null;
    tmdb_id?: number | null;
    tvdb_id?: number | null;
    imdb_id?: string | null;
    show_title?: string | null;
    show_tmdb_id?: number | null;
    show_tvdb_id?: number | null;
    show_imdb_id?: string | null;
    season_number?: number | null;
    episode_number?: number | null;
    watched_state?: string;
    plays?: number;
    last_watched_day?: string;
};

/** One person's account on one media server, as Tracearr files it. */
type TracearrAccount = { serverId: string; identityId: string; accountId: string };

const PAGE_SIZE = 100;
/** Every public read shares one per-minute limit, so a long history stops here: 2,000 plays. */
const HISTORY_PAGES = 20;
/** `/watched-media` allows larger pages: 50,000 titles. */
const PLAYED_PAGE_SIZE = 1000;
const PLAYED_PAGES = 50;
/** Where the search for the oldest play starts: before any of the media servers Tracearr imports from. */
const EARLIEST_MS = Date.UTC(2005, 0, 1);
const DAY_MS = 86_400_000;

/** Jellyfin writes its user ids with and without dashes. */
const sameId = (a: string | undefined, b: string): boolean => a?.replaceAll('-', '').toLowerCase() === b.replaceAll('-', '').toLowerCase();

/**
 * Tracearr's public `/api/v2`. Read only: the owner's key can also stop
 * streams through `/api/v1`, and arr-mcp sends only GETs with it.
 *
 * Single instance: one Tracearr records every media server of a household.
 */
export class TracearrAdapter implements ServiceAdapter, HealthCheckCapable {
    readonly type: ServiceId = 'tracearr';
    readonly id = 'tracearr';
    readonly #http: ServiceHttp;
    /** Carries the version and the health, so one read serves a whole get_stack_health pass. */
    readonly #servers = cached(SHORT_READ_TTL_MS, () => this.#http.get<RawServers>(SERVERS_PATH));

    constructor(config: ConfigByService['tracearr'], fetchImpl: typeof fetch = fetch) {
        this.#http = new ServiceHttp(this.id, config, { ...apiKeyHeader('Authorization', `Bearer ${config.api_key}`), remedy: KEY_REMEDY }, fetchImpl);
    }

    async getVersion(): Promise<string> {
        const version = (await this.#servers()).tracearr_version;
        if (!version) throw new ServiceError('UpstreamError', this.id, 'the servers list returned no tracearr_version');
        // It answers `v3.3.3`; every other service's version is bare.
        return version.replace(/^v/, '');
    }

    async testConnection(): Promise<ConnectionDiagnosis> {
        this.#servers.clear();
        return diagnoseConnection(this.id, this.type, () => this.getVersion());
    }

    /**
     * The Tracearr account of the first of these users it knows, matched on the
     * id their media server gave them. arr-mcp knows a Plex owner only by name, so Plex falls
     * back to the username, and only when a single account has it.
     */
    async findAccount(type: ServiceId, users: readonly ServiceUser[]): Promise<TracearrAccount | undefined> {
        const { rows } = await this.#pages<RawIdentity>('/api/v2/public/users', {});
        const accounts = rows.flatMap(i => (i.accounts ?? []).filter(a => a.server_type === type).map(a => ({ ...a, identityId: i.id })));
        for (const user of users) {
            const byName = type === 'plex' ? accounts.filter(a => a.username?.toLowerCase() === user.name.toLowerCase()) : [];
            const hit = accounts.find(a => sameId(a.external_user_id, user.id)) ?? (byName.length === 1 ? byName[0] : undefined);
            if (hit?.server_id !== undefined && hit.server_user_id !== undefined && hit.identityId !== undefined) {
                return { serverId: hit.server_id, identityId: hit.identityId, accountId: hit.server_user_id };
            }
        }
        return undefined;
    }

    /** Plays since an instant, newest first: one account's, or with `everyone` all on that account's server. */
    async getPlays(account: TracearrAccount, opts: { since: string; everyone: boolean }): Promise<{ plays: TracearrPlay[]; incomplete: boolean }> {
        const { rows, incomplete } = await this.#pages<TracearrPlay>('/api/v2/public/history', {
            server_id: account.serverId,
            since: opts.since,
            ...(opts.everyone ? {} : { user_id: account.identityId })
        });
        // `user_id` is a Tracearr identity, which can hold several accounts on one server.
        return { plays: opts.everyone ? rows : rows.filter(p => p.user?.server_user_id === account.accountId), incomplete };
    }

    /**
     * Every film or episode anyone started on a server. Series are not read:
     * Tracearr's own series list leaves out each one whose files are gone
     * (seen live on 3.3.3), while its episodes are still here.
     *
     * A list too long to read whole fails, because a title missing from it is
     * taken as never played.
     */
    async getPlayed(serverId: string, mediaType: 'movie' | 'episode'): Promise<TracearrPlayed[]> {
        const query = { server_id: serverId, media_type: mediaType, min_state: 'partial' };
        const { rows, incomplete } = await this.#pages<TracearrPlayed>('/api/v2/public/watched-media', query, PLAYED_PAGE_SIZE, PLAYED_PAGES);
        if (incomplete) throw new ServiceError('UpstreamError', this.id, `more than ${PLAYED_PAGE_SIZE * PLAYED_PAGES} played titles, too many to read whole`);
        return rows;
    }

    /** When a server's oldest play started. History only sorts newest first, so this halves the period until it is within a day. */
    async findFirstPlay(serverId: string): Promise<string | undefined> {
        let first: string | undefined;
        let before = Date.now();
        let after = EARLIEST_MS;
        while (before - after > DAY_MS) {
            // The first read asks for any play at all.
            const until = new Date(first === undefined && after === EARLIEST_MS ? before : (before + after) / 2);
            const params = new URLSearchParams({ server_id: serverId, until: until.toISOString(), pageSize: '1' });
            const started = (await this.#http.get<Page<TracearrPlay>>(`/api/v2/public/history?${params.toString()}`)).data?.[0]?.started_at;
            if (started !== undefined) {
                first = started;
                before = Math.min(Date.parse(started), until.getTime());
            } else if (first === undefined) return undefined;
            else after = until.getTime();
        }
        return first;
    }

    async #pages<T>(path: string, query: Record<string, string>, size = PAGE_SIZE, limit = HISTORY_PAGES): Promise<{ rows: T[]; incomplete: boolean }> {
        const rows: T[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < limit; page += 1) {
            const params = new URLSearchParams({ ...query, pageSize: String(size), ...(cursor === undefined ? {} : { cursor }) });
            const body = await this.#http.get<Page<T>>(`${path}?${params.toString()}`);
            rows.push(...(body.data ?? []));
            cursor = body.meta?.nextCursor ?? undefined;
            if (cursor === undefined) return { rows, incomplete: false };
        }
        return { rows, incomplete: true };
    }

    /** A server Tracearr cannot reach plays on unrecorded, and nothing fills that gap in afterwards. */
    async getFailedHealthChecks(): Promise<HealthCheck[]> {
        const check = (type: string, message: string): HealthCheck => ({ service: this.id, source: 'servers', type, message });
        const servers = (await this.#servers()).data ?? [];
        if (servers.length === 0) return [check('warning', 'Tracearr has no media server connected, so it records no plays')];

        return servers
            .filter(s => s.historical !== true)
            .flatMap(s => {
                const name = fenceText(s.server_name ?? '', { service: this.id, field: 'server_name' });
                if (s.status === 'down') {
                    const why = s.reason === 'unauthorized' ? ': the server rejected the credentials Tracearr holds' : '';
                    return [check('error', `Tracearr cannot reach ${name}${why}. Its plays are not being recorded`)];
                }
                return s.status === 'unknown' ? [check('warning', `Tracearr has had no recent contact with ${name}, so its plays may not be recorded`)] : [];
            });
    }
}
