import { aliasesOf } from '../core/titleMatch.ts';
import type { ConfigByService, ServiceId } from '../config/schema.ts';
import type { EpisodeRecord, MovieRecord } from '../core/episodeMismatch.ts';
import type { IndexInput } from '../core/resolver.ts';
import { plexToken } from '../core/auth.ts';
import { fenceText } from '../core/fence.ts';
import { ServiceError, type ServiceErrorKind } from '../core/errors.ts';
import { ServiceHttp } from '../core/http.ts';
import { logger } from '../core/logger.ts';
// A rematch can outlast the default timeout; the value and reasoning are documented in mediaBrowser.ts.
import { METADATA_REPAIR_TIMEOUT_MS } from './mediaBrowser.ts';
import {
    diagnoseConnection,
    type CommandHandle,
    type ConnectionDiagnosis,
    type LibraryScanCapable,
    type MediaDetailCapable,
    type MediaDetails,
    type MetadataInspectCapable,
    type MetadataRepairCapable,
    type PlaybackCapable,
    type PlaybackEntry,
    type ScanState,
    type ScanStateCapable,
    type SearchCapable,
    type SearchHit,
    type SearchSource,
    type ServiceAdapter,
    type ServiceUser,
    type UserDirectoryCapable,
    type UserLibraryCapable,
    type UserSeasonsCapable
} from './types.ts';

/**
 * Every Plex response wraps in `MediaContainer`, with rows under a key that
 * depends on what was asked: `Metadata` for items, `Directory` for library
 * sections, `Account` for accounts.
 */
type MediaContainer = { MediaContainer?: Record<string, unknown> };

export type RawPlexItem = {
    ratingKey?: string;
    key?: string;
    type?: string;
    title?: string;
    /** The title in the original language, when the agent knows one. */
    originalTitle?: string;
    grandparentTitle?: string;
    parentIndex?: number;
    index?: number;
    year?: number;
    /** `YYYY-MM-DD`. A history row for a deleted film keeps this and not `year`. */
    originallyAvailableAt?: string;
    summary?: string;
    duration?: number;
    viewOffset?: number;
    viewCount?: number;
    lastViewedAt?: number;
    /** `/status/sessions/history/all` only: documented and widely observed
     *  as the field history rows actually carry, unlike `lastViewedAt`.
     *  Unconfirmed against a live server pending the tester; read alongside
     *  `lastViewedAt` rather than betting on one. */
    viewedAt?: number;
    addedAt?: number;
    Genre?: { tag?: string }[];
    Media?: { Part?: { file?: string; size?: number }[] }[];
    /** Modern agents. */
    Guid?: { id?: string }[];
    /** Legacy agents, e.g. `com.plexapp.agents.imdb://tt0111161?lang=en`. */
    guid?: string;
    /** `/status/sessions` only: who is watching. XML-derived JSON, so this
     *  comes back as either a string or a number depending on the row. */
    User?: { id?: string | number; title?: string };
    /** `/status/sessions` only: what they are watching on. */
    Player?: { title?: string };
    /** Episodes from `/library/sections/{key}/all?type=4`: the series' ratingKey. */
    grandparentRatingKey?: string;
    /** `/status/sessions/history/all` only, which account watched this row. */
    accountID?: string | number;
    /** Show rows only: Plex's own series-completion counters. */
    viewedLeafCount?: number;
    leafCount?: number;
    /** `/library/metadata/{id}` rows: the library section holding the item. */
    librarySectionID?: number | string;
    /** Fields edited by hand in Plex. A locked one survives Fix Match and a
     *  refresh. XML-derived, so `locked` arrives as `true`, `1` or `"1"`. */
    Field?: { name?: string; locked?: boolean | number | string }[];
};

export const unwrap = <T>(body: unknown, key: string): T[] => {
    const rows = (body as MediaContainer | null)?.MediaContainer?.[key];
    return Array.isArray(rows) ? (rows as T[]) : [];
};

/** Plex counts milliseconds; Jellyfin counts 100ns ticks. Nothing shared. */
export const msToSeconds = (ms: number | undefined): number | undefined =>
    typeof ms === 'number' ? Math.round(ms / 1000) : undefined;

/**
 * Plex timestamps are unix epoch **seconds**. `lastPlayed` is consumed as ISO.
 *
 * Zero is treated as absent: no real playback happened at the epoch, and a
 * 1970 timestamp in a tool response reads as data rather than as a gap.
 */
export const epochToIso = (seconds: number | undefined): string | undefined =>
    typeof seconds === 'number' && seconds > 0 ? new Date(seconds * 1000).toISOString() : undefined;

/** The year of a `YYYY-MM-DD` date, or nothing for anything else. */
export const yearOf = (date: string | undefined): number | undefined => {
    const match = /^(\d{4})-\d{2}-\d{2}/.exec(date ?? '');
    return match === null ? undefined : Number(match[1]);
};

/** Digits required, not just finiteness: `Number('')` is 0 and would join
 *  against every other item missing an id. */
const numericId = (value: string | undefined): number | undefined =>
    value !== undefined && /^\d+$/.test(value.trim()) ? Number(value.trim()) : undefined;

const LEGACY_AGENTS: Record<string, 'imdb' | 'tmdb' | 'tvdb'> = {
    imdb: 'imdb',
    themoviedb: 'tmdb',
    thetvdb: 'tvdb'
};

/**
 * The join with Radarr and Sonarr is on these three ids, and Plex reports them
 * in two mutually exclusive shapes depending on the agent the library was built
 * with. A library on a legacy agent whose ids were dropped would produce items
 * with no ids at all: indistinguishable from a Plex library that genuinely
 * shares nothing, which would make `get_library` report every film as
 * `arr_only`. Both shapes are read for that reason.
 */
export function externalIds(item: RawPlexItem): { tmdb?: number; tvdb?: number; imdb?: string; mbid?: string } {
    const out: { tmdb?: number; tvdb?: number; imdb?: string; mbid?: string } = {};

    if (Array.isArray(item.Guid) && item.Guid.length > 0) {
        for (const g of item.Guid) {
            const m = /^(imdb|tmdb|tvdb|mbid):\/\/(.+)$/.exec(g.id ?? '');
            if (m === null) continue;
            const [, scheme, value] = m as unknown as [string, string, string];
            if (scheme === 'imdb') out.imdb = value;
            // `mbid://<guid>` on an artist in a music section. Kept as the GUID:
            // Lidarr's `foreignArtistId` is the same value, and that is the join.
            else if (scheme === 'mbid') out.mbid = value.toLowerCase();
            else {
                const n = numericId(value.split('/')[0]);
                if (n !== undefined) out[scheme as 'tmdb' | 'tvdb'] = n;
            }
        }
        return out;
    }

    const legacy = /^com\.plexapp\.agents\.([a-z]+):\/\/([^?]+)/.exec(item.guid ?? '');
    if (legacy === null) return out;
    const [, agent, rest] = legacy as unknown as [string, string, string];
    const kind = LEGACY_AGENTS[agent];
    if (kind === undefined) return out;
    const value = (rest.split('/')[0] ?? '').trim();
    if (kind === 'imdb') {
        if (value !== '') out.imdb = value;
    } else {
        const n = numericId(value);
        if (n !== undefined) out[kind] = n;
    }
    return out;
}

type RawIdentity = { MediaContainer?: { version?: string; machineIdentifier?: string } };
type RawAccount = { id?: number; name?: string };
type RawSection = {
    key?: string;
    type?: string;
    /** The library's name, as the operator sees it in Plex: what a partial
     *  scan failure names, since a section key identifies nothing to them. */
    title?: string;
    /** Whether this section is being scanned right now. XML-derived JSON, so
     *  this comes back as a boolean, a number, or a string depending on the
     *  server: never assume just one. */
    refreshing?: boolean | number | string;
    /** Epoch seconds this section last finished scanning. XML-derived JSON,
     *  same instability as `refreshing`: a string here must not silently
     *  drop out of `lastCompleted`. */
    scannedAt?: number | boolean | string;
    agent?: string;
    language?: string;
};

/** `refreshing` off XML-derived JSON: `true`, `1` and `"1"` all mean yes. */
const isRefreshing = (value: RawSection['refreshing']): boolean => value === true || value === 1 || value === '1';

/** `scannedAt` off XML-derived JSON: a numeric string counts, same as
 *  `refreshing` above. A boolean has no sensible epoch reading, so it is
 *  treated as absent rather than guessed at. */
const scannedAtSeconds = (value: RawSection['scannedAt']): number | undefined => {
    if (typeof value === 'number') return value;
    if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value);
    return undefined;
};

type RawSearchResult = { guid?: string; name?: string; year?: number; score?: number };

/** Only Plex's own agents accept `tvdb-N`/`tmdb-N` as an exact id search. */
const MODERN_AGENTS = new Set(['tv.plex.agents.series', 'tv.plex.agents.movie']);

/** Kinds that say something about the connection, so they survive `#step`'s rewrap. */
const KEPT_STEP_KINDS = new Set<ServiceErrorKind>(['Timeout', 'Unreachable', 'AuthFailed']);

/** How a library refresh failed, for naming mixed failures. Any other kind reads as `refused`. */
const SCAN_FAILURE: Partial<Record<ServiceErrorKind, string>> = {
    Timeout: 'timed out',
    Unreachable: 'unreachable',
    AuthFailed: 'token refused',
    NotFound: 'not found'
};

/** Plex library item types, for `?type=` on `/library/sections/{key}/all`. */
const PLEX_TYPE_MOVIE = 1;
const PLEX_TYPE_EPISODE = 4;
const PLEX_TYPE_ARTIST = 8;

/**
 * Plex's documented paging is the `X-Plex-Container-Start`/`X-Plex-Container-Size`
 * **headers**, sent through `ServiceHttp`'s per-request header option. The same
 * two values are also kept as query parameters, which Plex accepts too, until
 * a server with a section over 500 items confirms the headers alone advance.
 */
const PAGE_SIZE = 500;
const LOCK_READ_BATCH = 8;

/**
 * The server owner's fixed id in Plex's `/accounts` response, and the
 * `accountID` its history gives the owner's plays. A play from a webhook is
 * kept under it too, so it lands on the row the hourly sync keeps.
 */
export const OWNER_ACCOUNT_ID = 1;

export class PlexAdapter
    implements
        ServiceAdapter,
        UserDirectoryCapable,
        PlaybackCapable,
        UserLibraryCapable,
        UserSeasonsCapable,
        SearchCapable,
        MediaDetailCapable,
        ScanStateCapable,
        LibraryScanCapable,
        MetadataInspectCapable,
        MetadataRepairCapable
{
    readonly type: ServiceId = 'plex';
    readonly id: string = 'plex';
    readonly backendKey: string;
    readonly tokenOwnerOnly = true;
    readonly unlockHow = 'Edit, then the lock icon beside the field';
    readonly #http: ServiceHttp;
    readonly #defaultUser: string | undefined;
    #warnedUnverifiedOwner = false;
    #machineIdentifier: string | undefined;

    constructor(config: Omit<ConfigByService['plex'], 'allow_metadata_repair'>, fetchImpl: typeof fetch = fetch) {
        this.#http = new ServiceHttp('plex', config, plexToken(config.api_key), fetchImpl);
        this.backendKey = this.#http.endpointKey;
        this.#defaultUser = config.default_user;
    }

    async getVersion(): Promise<string> {
        const body = await this.#http.get<RawIdentity>('/identity');
        this.#keepMachineIdentifier(body);
        const version = body.MediaContainer?.version;
        if (version === undefined) {
            throw new ServiceError('UpstreamError', this.id, '/identity returned no version field');
        }
        return version;
    }

    /**
     * The server's own id, which a webhook names as `Server.uuid`. Kept once
     * read, here or by `getVersion` from the same endpoint, so a webhook costs
     * no request after the first. A failed or empty read is not kept, so the
     * next call asks again.
     */
    async machineIdentifier(): Promise<string> {
        if (this.#machineIdentifier !== undefined) return this.#machineIdentifier;
        this.#keepMachineIdentifier(await this.#http.get<RawIdentity>('/identity'));
        if (this.#machineIdentifier === undefined) {
            throw new ServiceError('UpstreamError', this.id, '/identity returned no machineIdentifier');
        }
        return this.#machineIdentifier;
    }

    #keepMachineIdentifier(body: RawIdentity): void {
        const id = body.MediaContainer?.machineIdentifier;
        if (typeof id === 'string' && id !== '') this.#machineIdentifier = id;
    }

    /**
     * A local `X-Plex-Token` is scoped to one account, so this always answers
     * with exactly one user: the owner `/accounts` names, or `default_user`
     * when it can't. Never `/myplex/account` or anything else that reaches
     * plex.tv: see CONTRIBUTING.
     */
    async listUsers(): Promise<ServiceUser[]> {
        const name = await this.#ownerName();

        if (name !== undefined && name !== '') {
            return [{ id: String(OWNER_ACCOUNT_ID), name }];
        }

        if (this.#defaultUser === undefined) {
            throw new ServiceError(
                'NotFound',
                this.id,
                'the server did not name the token owner and no fallback is configured',
                { remedy: 'Set services.plex.default_user to the Plex account this token belongs to.' }
            );
        }

        // /accounts is the documented candidate for naming the owner, but is
        // unverified against a live server: worth knowing at runtime if this
        // fallback is what actually ran. Logged once: every per-user call
        // reaches here, and a line per call would drown everything else.
        if (!this.#warnedUnverifiedOwner) {
            this.#warnedUnverifiedOwner = true;
            logger.warn({ service: this.id }, 'Plex did not name the token owner; using default_user unverified');
        }

        return [{ id: String(OWNER_ACCOUNT_ID), name: this.#defaultUser }];
    }

    /**
     * The owner's name per `/accounts`, or undefined when the server declines
     * to give one, including by not serving the endpoint at all.
     *
     * A 404 here is swallowed on purpose. `ServiceHttp` classifies it as
     * `NotFound`, the same kind `IdentityResolver` raises for "no user by that
     * name", and `library.ts` propagates `NotFound` rather than degrading
     * because a misspelled `default_user` is a config error worth failing on.
     * A server that simply does not serve `/accounts` is not that, but it
     * arrived as the same kind and so failed the whole `get_library` read with
     * a message about reverse-proxy prefixes, Radarr and Sonarr included
     * (#234). "The server did not name the owner" is exactly the case the
     * `default_user` fallback below already covers.
     *
     * Only 404: every other failure (auth, timeout, 5xx) still propagates,
     * since those are reachability problems the caller must hear about.
     */
    async #ownerName(): Promise<string | undefined> {
        try {
            const body = await this.#http.get<unknown>('/accounts');
            return unwrap<RawAccount>(body, 'Account').find(a => a.id === OWNER_ACCOUNT_ID)?.name?.trim();
        } catch (err) {
            if (err instanceof ServiceError && err.kind === 'NotFound') return undefined;
            throw err;
        }
    }

    #fence(field: string, value: string): string {
        return fenceText(value, { service: this.id, field });
    }

    #commonPlayback(user: ServiceUser, item: RawPlexItem) {
        return {
            service: this.id,
            itemId: item.ratingKey ?? '',
            title: this.#fence('title', item.title ?? ''),
            ...(item.grandparentTitle === undefined ? {} : { seriesTitle: this.#fence('grandparentTitle', item.grandparentTitle) }),
            ...(item.parentIndex === undefined ? {} : { season: item.parentIndex }),
            ...(item.index === undefined ? {} : { episode: item.index }),
            user: user.name
        };
    }

    #progress(position: number | undefined, runtime: number | undefined) {
        return {
            ...(position === undefined ? {} : { positionSeconds: position }),
            ...(runtime === undefined ? {} : { runtimeSeconds: runtime }),
            // Guarded against a zero runtime, which would divide to Infinity.
            ...(position !== undefined && runtime !== undefined && runtime > 0
                ? { percentComplete: Math.round((position / runtime) * 100) }
                : {})
        };
    }

    /**
     * `/library/onDeck` mixes resume and next-up rows with nothing marking
     * which is which: unverified against a live server (question 3 for the
     * tester). Until answered: a non-zero `viewOffset` reads as `resume`, its
     * absence (or zero) as `next_up`. `getPlayback` reads this concurrently
     * with sessions, exactly as `mediaBrowser.ts` reads `/Sessions` alongside
     * its resumable list, and keeps only the resume half; `getNextUp` reads
     * the same endpoint again and keeps only the other half.
     *
     * onDeck rows carry no per-user field in the documented shape: unlike
     * sessions, which are server-wide. A local token names exactly one
     * account (see `listUsers`), so every row here is that account's by
     * construction and needs no filter.
     */
    static #isResuming(item: RawPlexItem): boolean {
        return typeof item.viewOffset === 'number' && item.viewOffset > 0;
    }

    async getPlayback(user: ServiceUser): Promise<PlaybackEntry[]> {
        const [sessions, onDeck] = await Promise.all([
            this.#http.get<unknown>('/status/sessions'),
            this.#http.get<unknown>('/library/onDeck')
        ]);

        const nowPlaying: PlaybackEntry[] = unwrap<RawPlexItem>(sessions, 'Metadata')
            // Compared as strings: Plex's XML-derived JSON is inconsistent
            // about whether an id comes back as a string or a number, and a
            // strict `===` against a number would drop every session.
            .filter(item => String(item.User?.id) === user.id)
            .map(item => ({
                ...this.#commonPlayback(user, item),
                kind: 'now_playing' as const,
                ...this.#progress(msToSeconds(item.viewOffset), msToSeconds(item.duration)),
                ...(item.Player?.title === undefined ? {} : { device: item.Player.title })
            }));

        // A session's ratingKey routinely also shows up in onDeck (the
        // resume list), and without this the same item is reported twice:
        // once as now_playing, once as resume, doubling `total`. Blank ids
        // (a row with no ratingKey) are excluded from the set rather than
        // matched against each other, so two unrelated no-id rows are never
        // wrongly collapsed into one. See F1.
        const nowPlayingIds = new Set(nowPlaying.filter(e => e.itemId !== '').map(e => e.itemId));

        const resuming: PlaybackEntry[] = unwrap<RawPlexItem>(onDeck, 'Metadata')
            .filter(PlexAdapter.#isResuming)
            .map(item => ({
                ...this.#commonPlayback(user, item),
                kind: 'resume' as const,
                ...this.#progress(msToSeconds(item.viewOffset), msToSeconds(item.duration))
            }))
            .filter(entry => entry.itemId === '' || !nowPlayingIds.has(entry.itemId));

        return [...nowPlaying, ...resuming];
    }

    async getNextUp(user: ServiceUser): Promise<PlaybackEntry[]> {
        const body = await this.#http.get<unknown>('/library/onDeck');
        return unwrap<RawPlexItem>(body, 'Metadata')
            .filter(item => !PlexAdapter.#isResuming(item))
            .map(item => ({ ...this.#commonPlayback(user, item), kind: 'next_up' as const }));
    }

    /** How many server-wide history pages to scan hunting for this user's own
     *  rows before giving up. History is unbounded and server-wide, so a page
     *  cap keeps a busy, foreign-heavy server from being read to the end for
     *  a user with little or no history of their own. See F4. */
    static readonly #MAX_HISTORY_PAGES = 20;

    /**
     * Pages a full history read may make: 200,000 server-wide rows. The read
     * runs once per server and user, in the background, so it can be long; the
     * cap is only there so a server that never stops answering cannot hold it.
     */
    static readonly #MAX_FULL_HISTORY_PAGES = 400;

    async getWatchHistory(user: ServiceUser, opts: { full?: boolean; onTruncated?: () => void } = {}): Promise<PlaybackEntry[]> {
        // No accountID, no attribution: excluding is safer than guessing
        // whose watch this was.
        const isMine = (item: RawPlexItem): boolean => item.accountID !== undefined && String(item.accountID) === user.id;

        // Server-wide, not per-user: every account's rows come back
        // together, so the filter above is load-bearing: without it, another
        // household member's viewing would be stamped with this user's name.
        // A single unpaged page previously capped this at PAGE_SIZE
        // *server-wide* rows before filtering, so a busy server's newest
        // rows being mostly someone else's silently starved this user's
        // history. Paging on, stopping once PAGE_SIZE of this user's own
        // rows are found (or the server runs out), fixes that.
        // sort=viewedAt:desc: newest first, matching what this method
        // promises the caller. Plex's default history sort order, and the
        // parameter spelling itself, are unverified against a live server:
        // if wrong the cap below would truncate from the oldest end, the
        // least useful prefix, without anything upstream ever finding out.
        const rows = await this.#paged(
            start =>
                `/status/sessions/history/all?X-Plex-Container-Start=${start}&X-Plex-Container-Size=${PAGE_SIZE}&sort=viewedAt:desc`,
            opts.full === true
                ? { maxPages: PlexAdapter.#MAX_FULL_HISTORY_PAGES, stopEarly: () => false }
                : { maxPages: PlexAdapter.#MAX_HISTORY_PAGES, stopEarly: collected => collected.filter(isMine).length >= PAGE_SIZE }
        );

        // Every page full means the read stopped at the backstop, not at the end.
        if (opts.full === true && rows.length >= PlexAdapter.#MAX_FULL_HISTORY_PAGES * PAGE_SIZE) opts.onTruncated?.();

        // Music and other non-video plays share this history. A track carries
        // its artist in `grandparentTitle`, so it would read as an episode.
        const isVideo = (item: RawPlexItem): boolean => item.type === undefined || item.type === 'movie' || item.type === 'episode';

        return rows
            .filter(item => isMine(item) && isVideo(item))
            .map(item => {
                // viewedAt preferred: see the field comment on RawPlexItem.
                const lastPlayed = epochToIso(item.viewedAt ?? item.lastViewedAt);
                const releaseYear = item.type === 'movie' ? (item.year ?? yearOf(item.originallyAvailableAt)) : undefined;
                return {
                    ...this.#commonPlayback(user, item),
                    kind: 'watched' as const,
                    ...(lastPlayed === undefined ? {} : { lastPlayed }),
                    ...(releaseYear === undefined ? {} : { releaseYear })
                };
            });
    }

    /**
     * Pages a Plex `X-Plex-Container-Start`/`Size` listing to the end, or
     * until `stopEarly` says enough has already been collected.
     *
     * The tester's library is a few thousand items, so an unpaged read is a
     * live risk, not a theoretical one: looping until a short page comes
     * back is what stops one call pulling the whole thing at once.
     *
     * The paging is sent as headers and query parameters (see `PAGE_SIZE`'s
     * comment); if the server ignores both, every page is identical and `rows.length <
     * PAGE_SIZE` never fires. Rather than spin until timeout or OOM, a
     * repeated fingerprint of the *whole page* across two calls is treated as
     * proof paging did not advance and thrown as a diagnosis. Deliberately
     * not just the leading row: `ratingKey` identifies media, not a viewing
     * event, so two different pages can legitimately share a leading row
     * while every other row on the page differs: a leading-row-only
     * fingerprint would false-positive on that. Each row's own `ratingKey`
     * stands in for it when present, falling back to the whole row otherwise
     * (a row shape with no `ratingKey` would otherwise leave that row
     * comparing `undefined === undefined` forever). See N7.
     *
     * `maxPages` is a backstop, but the two callers want different things
     * from hitting it: a library section genuinely should never be that
     * long, so exceeding it is a diagnosis. `getWatchHistory` bounds a
     * server-wide, potentially foreign-heavy read on purpose: passing
     * `stopEarly` there means the cap is an expected, honest stop rather
     * than a failure, so it returns what was found instead of throwing.
     */
    async #paged(
        request: (start: number) => string,
        opts: { maxPages?: number; stopEarly?: (collected: readonly RawPlexItem[]) => boolean } = {}
    ): Promise<RawPlexItem[]> {
        const maxPages = opts.maxPages ?? 1000;
        const out: RawPlexItem[] = [];
        let previousFingerprint: string | undefined;
        for (let start = 0; ; start += PAGE_SIZE) {
            if (start / PAGE_SIZE >= maxPages) {
                if (opts.stopEarly !== undefined) {
                    // The honest-not-silent half of the contract: giving up
                    // here can mean this user's history keeps going past what
                    // was scanned, and nothing else in the return value says
                    // so. `getPlayback`'s `truncated` field reflects the tool
                    // limit, not this adapter-level scan cap, so a log line is
                    // what's available without changing that output shape.
                    logger.warn({ service: this.id, maxPages }, 'gave up scanning Plex history after the page cap; some matches may be missing');
                    return out;
                }
                throw new ServiceError('UpstreamError', this.id, `did not finish paging after ${maxPages} pages`, {
                    remedy: 'This is a backstop, not an expected outcome: check whether the section genuinely holds that many items.'
                });
            }
            const body = await this.#http.get<unknown>(request(start), {
                headers: { 'X-Plex-Container-Start': String(start), 'X-Plex-Container-Size': String(PAGE_SIZE) }
            });
            const rows = unwrap<RawPlexItem>(body, 'Metadata');
            const fingerprint = JSON.stringify(rows.map(r => (typeof r.ratingKey === 'string' ? r.ratingKey : r)));
            if (start > 0 && fingerprint === previousFingerprint) {
                throw new ServiceError('UpstreamError', this.id, 'did not advance past start=0: the whole page repeated', {
                    remedy: 'Plex appears to be ignoring the X-Plex-Container-Start/Size paging, so paging never advanced.'
                });
            }
            previousFingerprint = fingerprint;
            out.push(...rows);
            if (rows.length < PAGE_SIZE) return out;
            if (opts.stopEarly?.(out) === true) return out;
        }
    }

    #pagedSection(key: string, type?: number): Promise<RawPlexItem[]> {
        const typeParam = type === undefined ? '' : `type=${type}&`;
        return this.#paged(
            start =>
                `/library/sections/${encodeURIComponent(key)}/all?${typeParam}includeGuids=1&X-Plex-Container-Start=${start}&X-Plex-Container-Size=${PAGE_SIZE}`
        );
    }

    /** No `types` means every section, regardless of its type: what
     *  `getScanState` wants, since a scan can hit any of them. */
    async #sections(...types: string[]): Promise<(RawSection & { key: string })[]> {
        const body = await this.#http.get<unknown>('/library/sections');
        return unwrap<RawSection>(body, 'Directory').filter(
            (s): s is RawSection & { key: string } =>
                typeof s.key === 'string' && (types.length === 0 || types.includes(s.type ?? ''))
        );
    }

    /**
     * A movie's `viewCount > 0` is "watched": Plex has no partial-watch
     * state for a film. A show's `viewCount` counts *views*, not completion
     * (three replays of one episode would outscore a finished season), so a
     * series instead reads Plex's own `viewedLeafCount`/`leafCount` pair.
     * When a listing omits either, the honest answer is "unknown", not a
     * guess built from the wrong field, so `watched` is left off entirely.
     */
    static #watched(item: RawPlexItem, kind: 'movie' | 'series'): boolean | undefined {
        if (kind === 'movie') return (item.viewCount ?? 0) > 0;
        if (item.viewedLeafCount === undefined || item.leafCount === undefined) return undefined;
        return item.viewedLeafCount === item.leafCount;
    }

    #toIndexItem(user: ServiceUser, item: RawPlexItem, kind: 'movie' | 'series'): IndexInput {
        const lastPlayed = epochToIso(item.lastViewedAt);
        const watched = PlexAdapter.#watched(item, kind);
        return {
            kind,
            title: this.#fence('title', item.title ?? ''),
            ...((aliases => (aliases.length === 0 ? {} : { aliases }))(aliasesOf(item.title, [item.originalTitle]))),
            ...(item.year === undefined ? {} : { year: item.year }),
            ...(item.Genre === undefined
                ? {}
                : {
                      genres: item.Genre.map(g => g.tag)
                          .filter((t): t is string => typeof t === 'string')
                          .map(t => this.#fence('Genre', t))
                  }),
            ids: externalIds(item),
            playback: {
                user: user.name,
                ...(item.ratingKey === undefined ? {} : { itemId: item.ratingKey }),
                ...(watched === undefined ? {} : { watched }),
                ...(item.viewCount === undefined ? {} : { playCount: item.viewCount }),
                ...(lastPlayed === undefined ? {} : { lastPlayed }),
                ...(kind === 'series' && item.leafCount === 0 ? { empty: true as const } : {})
            }
        };
    }

    async listUserLibrary(user: ServiceUser): Promise<IndexInput[]> {
        const sections = await this.#sections('movie', 'show');
        const out: IndexInput[] = [];
        for (const section of sections) {
            const items = await this.#pagedSection(section.key);
            const kind = section.type === 'movie' ? ('movie' as const) : ('series' as const);
            out.push(...items.map(item => this.#toIndexItem(user, item, kind)));
        }
        return out;
    }

    /**
     * Artists from every music section, one row each, joined to Lidarr on the
     * `mbid://` guid.
     *
     * Its own read and its own source in a library build: a Plex whose music
     * half fails must not take films and series with it, and `musicGathered`
     * has to be able to say which half was missing.
     */
    async listUserMusic(user: ServiceUser): Promise<IndexInput[]> {
        const sections = await this.#sections('artist');
        const out: IndexInput[] = [];
        for (const section of sections) {
            const artists = await this.#pagedSection(section.key, PLEX_TYPE_ARTIST);
            out.push(...artists.map(item => this.#toMusicItem(user, item)));
        }
        return out;
    }

    /**
     * An artist in a music section, joined to Lidarr on `mbid://<guid>`.
     *
     * No `watched`: Plex has no finished-or-not answer for an artist, and a
     * `false` invented from that silence would be a claim the server never
     * made. `playback` still carries the server's id, which is what marks the
     * row as found on this side of the join.
     */
    #toMusicItem(user: ServiceUser, item: RawPlexItem): IndexInput {
        return {
            kind: 'artist',
            title: this.#fence('title', item.title ?? ''),
            ...(item.Genre === undefined
                ? {}
                : {
                      genres: item.Genre.map(g => g.tag)
                          .filter((t): t is string => typeof t === 'string')
                          .map(t => this.#fence('Genre', t))
                  }),
            ids: externalIds(item),
            playback: {
                user: user.name,
                ...(item.ratingKey === undefined ? {} : { itemId: item.ratingKey })
            }
        };
    }

    /**
     * Per-season watch state for every series in a show section.
     *
     * A second, independent read from `listUserLibrary`: deliberately not
     * shared, the same reasoning `mediaBrowser.ts` documents on its own
     * `listUserSeasons`: independent failure is the point. Episodes come from
     * `?type=4` on the same paged endpoint, standard Plex library-type
     * filtering (1 movie, 2 show, 3 season, 4 episode), and carry
     * `grandparentRatingKey` linking back to the series, and no id *of the
     * series* of their own, so the join happens here rather than per-episode.
     * They do carry provider ids, but those identify the episode (#272).
     */
    async listUserSeasons(_user: ServiceUser): Promise<IndexInput[]> {
        const sections = await this.#sections('show');

        const series: RawPlexItem[] = [];
        const episodes: RawPlexItem[] = [];
        for (const section of sections) {
            series.push(...(await this.#pagedSection(section.key)));
            episodes.push(...(await this.#pagedSection(section.key, PLEX_TYPE_EPISODE)));
        }

        const bySeries = new Map<string, Map<number, { watched: number; lastPlayed?: string }>>();
        for (const ep of episodes) {
            const seriesId = ep.grandparentRatingKey;
            const season = ep.parentIndex;
            if (seriesId === undefined || season === undefined) continue;

            const seasons = bySeries.get(seriesId) ?? new Map<number, { watched: number; lastPlayed?: string }>();
            bySeries.set(seriesId, seasons);

            const row = seasons.get(season) ?? { watched: 0 };
            if ((ep.viewCount ?? 0) > 0) row.watched += 1;
            const played = epochToIso(ep.lastViewedAt);
            if (played !== undefined && (row.lastPlayed === undefined || played > row.lastPlayed)) {
                row.lastPlayed = played;
            }
            seasons.set(season, row);
        }

        return series
            .filter((s): s is RawPlexItem & { ratingKey: string } => typeof s.ratingKey === 'string' && bySeries.has(s.ratingKey))
            .map(s => ({
                kind: 'series' as const,
                title: this.#fence('title', s.title ?? ''),
                ids: externalIds(s),
                seasons: [...(bySeries.get(s.ratingKey) ?? new Map<number, { watched: number; lastPlayed?: string }>()).entries()]
                    .map(([season, row]) => ({
                        season,
                        watched: row.watched,
                        ...(row.lastPlayed === undefined ? {} : { lastPlayed: row.lastPlayed })
                    }))
                    .sort((a, b) => a.season - b.season)
            }))
            // No external id, no join: see the identical filter in
            // mediaBrowser.ts's listUserSeasons for why this is dropped rather
            // than emitted as a second, seasons-only copy of the title.
            .filter(row => Object.keys(row.ids).length > 0);
    }

    async search(query: string, source: SearchSource): Promise<SearchHit[]> {
        if (source !== 'library') return [];

        // Without includeGuids=1, Plex returns Guid-less rows and this join
        // could never match Radarr/Sonarr: verified live: 0 Guid children
        // without it, 55 with it, on the identical query. That measures the
        // parameter, not the rows: sent, library items carry their own ids,
        // episodes included (#272). See F3.
        const body = await this.#http.get<unknown>(`/search?query=${encodeURIComponent(query)}&includeGuids=1`);
        return unwrap<RawPlexItem>(body, 'Metadata')
            .filter(
                (i): i is RawPlexItem & { ratingKey: string } =>
                    typeof i.ratingKey === 'string' && (i.type === 'movie' || i.type === 'show')
            )
            .map(i => ({
                service: this.id,
                source: 'library' as const,
                kind: i.type === 'show' ? ('series' as const) : ('movie' as const),
                id: i.ratingKey,
                title: this.#fence('title', i.title ?? ''),
                ...(i.year === undefined ? {} : { year: i.year }),
                ids: externalIds(i)
            }));
    }

    /**
     * Plex's ids are numeric strings: a weaker check than Jellyfin's 32-hex
     * item id, since it cannot tell a Plex rating key from a Radarr or Sonarr
     * id by shape alone. The remedy carries the weight that check can't.
     */
    #ratingKey(id: string): string {
        const clean = id.trim();
        if (!/^\d+$/.test(clean)) {
            throw new ServiceError('NotFound', this.id, `"${id}" is not a Plex rating key`, {
                remedy: 'Plex ids are numeric. Take one from a plex hit in search_media, or from get_playback’s itemId.'
            });
        }
        return clean;
    }

    async getMediaDetails(id: string): Promise<MediaDetails> {
        const ratingKey = this.#ratingKey(id);
        const body = await this.#http.get<unknown>(`/library/metadata/${ratingKey}`);
        const item = unwrap<RawPlexItem>(body, 'Metadata')[0];
        if (item === undefined) {
            throw new ServiceError('NotFound', this.id, `no item with id ${id}`, {
                remedy: 'Check the id came from a plex hit in search_media or get_playback rather than another service.'
            });
        }

        const file = item.Media?.[0]?.Part?.[0];
        return {
            service: this.id,
            // Mirrors mediaBrowser.ts: only a confirmed 'movie' or 'show' earns
            // that kind. Guessing 'movie' for anything else (an episode, a
            // season) would make diagnose/evidence.ts scan the wrong index
            // and silently miss real hits.
            kind: item.type === 'movie' ? 'movie' : item.type === 'show' ? 'series' : 'item',
            id: ratingKey,
            title: this.#fence('title', item.title ?? ''),
            ...(item.year === undefined ? {} : { year: item.year }),
            ...(item.summary === undefined ? {} : { overview: this.#fence('summary', item.summary) }),
            ...(file?.size === undefined ? {} : { sizeBytes: file.size }),
            ...(file?.file === undefined ? {} : { path: this.#fence('file', file.file) }),
            ids: externalIds(item)
        };
    }

    /** Jellyfin's key names, which the detector and fix_metadata read. */
    static #providerIds(item: RawPlexItem): Record<string, string> | undefined {
        const ids = externalIds(item);
        const out: Record<string, string> = {
            ...(ids.tvdb === undefined ? {} : { Tvdb: String(ids.tvdb) }),
            ...(ids.tmdb === undefined ? {} : { Tmdb: String(ids.tmdb) }),
            ...(ids.imdb === undefined ? {} : { Imdb: ids.imdb })
        };
        return Object.keys(out).length === 0 ? undefined : out;
    }

    static #lockedFields(item: RawPlexItem): string[] | undefined {
        const names = (item.Field ?? [])
            .filter(f => f.locked === true || f.locked === 1 || f.locked === '1')
            .map(f => f.name)
            .filter((n): n is string => typeof n === 'string' && n !== '');
        return names.length === 0 ? undefined : names;
    }

    /**
     * Plex leaves `Field` off section listings and `allLeaves`, with or
     * without `includeFields=1` (verified live in #312), so locks only come
     * back on a read of the item itself. Callers ask only for the rows that
     * mismatch, which keeps this to a handful of reads.
     */
    async readLockedFields(itemIds: readonly string[]): Promise<Map<string, string[]>> {
        const out = new Map<string, string[]>();
        for (let i = 0; i < itemIds.length; i += LOCK_READ_BATCH) {
            await Promise.all(
                itemIds.slice(i, i + LOCK_READ_BATCH).map(async id => {
                    const body = await this.#http.get<unknown>(`/library/metadata/${this.#ratingKey(id)}`);
                    const item = unwrap<RawPlexItem>(body, 'Metadata')[0];
                    out.set(id, (item === undefined ? undefined : PlexAdapter.#lockedFields(item)) ?? []);
                })
            );
        }
        return out;
    }

    static #firstFile(item: RawPlexItem): string | undefined {
        return item.Media?.flatMap(m => m.Part ?? []).find(p => typeof p.file === 'string')?.file;
    }

    async readEpisodeMetadata(_user: ServiceUser, seriesItemId: string): Promise<EpisodeRecord[]> {
        const ratingKey = this.#ratingKey(seriesItemId);
        const rows = await this.#paged(
            start =>
                `/library/metadata/${ratingKey}/allLeaves?includeGuids=1&X-Plex-Container-Start=${start}&X-Plex-Container-Size=${PAGE_SIZE}`
        );

        // No providerIds: Plex episode Guids follow from the show's match, so
        // they would mark every episode pinned, a Jellyfin-only concept.
        return rows
            .filter((e): e is RawPlexItem & { ratingKey: string } => typeof e.ratingKey === 'string' && e.type === 'episode')
            .map(e => {
                const file = PlexAdapter.#firstFile(e);
                const lockedFields = PlexAdapter.#lockedFields(e);
                return {
                    id: e.ratingKey,
                    name: this.#fence('title', e.title ?? ''),
                    ...(e.parentIndex === undefined ? {} : { season: e.parentIndex }),
                    ...(e.index === undefined ? {} : { episode: e.index }),
                    ...(file === undefined ? {} : { path: this.#fence('file', file) }),
                    ...(lockedFields === undefined ? {} : { lockedFields })
                };
            });
    }

    async readMovieMetadata(_user: ServiceUser, itemId?: string): Promise<MovieRecord[]> {
        const rows: RawPlexItem[] = [];
        if (itemId !== undefined) {
            const body = await this.#http.get<unknown>(`/library/metadata/${this.#ratingKey(itemId)}`);
            rows.push(...unwrap<RawPlexItem>(body, 'Metadata'));
        } else {
            for (const section of await this.#sections('movie')) {
                rows.push(...(await this.#pagedSection(section.key, PLEX_TYPE_MOVIE)));
            }
        }

        return rows
            .filter((m): m is RawPlexItem & { ratingKey: string } => typeof m.ratingKey === 'string')
            .map(m => {
                const file = PlexAdapter.#firstFile(m);
                const providerIds = PlexAdapter.#providerIds(m);
                const lockedFields = PlexAdapter.#lockedFields(m);
                return {
                    id: m.ratingKey,
                    name: this.#fence('title', m.title ?? ''),
                    ...(m.year === undefined ? {} : { year: m.year }),
                    ...(file === undefined ? {} : { path: this.#fence('file', file) }),
                    ...(providerIds === undefined ? {} : { providerIds }),
                    ...(lockedFields === undefined ? {} : { lockedFields })
                };
            });
    }

    async #sectionOf(ratingKey: string): Promise<RawSection & { key: string }> {
        const body = await this.#http.get<unknown>(`/library/metadata/${ratingKey}`);
        const item = unwrap<RawPlexItem>(body, 'Metadata')[0];
        if (item === undefined) {
            throw new ServiceError('NotFound', this.id, `no item with id ${ratingKey}`, {
                remedy: 'Check the id came from a plex hit in search_media or get_metadata_issues.'
            });
        }
        const section = (await this.#sections()).find(s => s.key === String(item.librarySectionID));
        if (item.librarySectionID === undefined || section === undefined) {
            throw new ServiceError('UpstreamError', this.id, `could not find the library holding item ${ratingKey}`);
        }
        return section;
    }

    async #step<T>(name: string, remedy: string, run: () => Promise<T>): Promise<T> {
        try {
            return await run();
        } catch (err) {
            const kind = err instanceof ServiceError && KEPT_STEP_KINDS.has(err.kind) ? err.kind : 'UpstreamError';
            const detail = err instanceof ServiceError ? err.detail : String(err);
            throw new ServiceError(kind, this.id, `the ${name} step failed: ${detail}`, {
                cause: err,
                remedy,
                ...(err instanceof ServiceError && err.status !== undefined ? { status: err.status } : {}),
                ...(err instanceof ServiceError && err.preflight !== undefined ? { preflight: err.preflight } : {}),
                ...(err instanceof ServiceError && err.ambiguous !== undefined ? { ambiguous: err.ambiguous } : {}),
                ...(err instanceof ServiceError && err.reason !== undefined ? { reason: err.reason } : {})
            });
        }
    }

    static #agentRefusal(agent: string): string {
        if (agent === '') return 'this library reports no agent, so it cannot match by id';
        const which = agent.startsWith('com.plexapp.agents.') ? 'the legacy agent' : 'the agent';
        return `this library uses ${which} ${agent}, which cannot match by id`;
    }

    /** Fix Match as python-plexapi drives it, then a refresh Plex runs in the background. */
    async repairMetadata(
        itemId: string,
        opts: { tvdbId?: number; tmdbId?: number }
    ): Promise<{ settled: boolean; matchedTo?: { name: string; year?: string } }> {
        const ratingKey = this.#ratingKey(itemId);
        const base = `/library/metadata/${ratingKey}`;
        const slow = { timeoutMs: METADATA_REPAIR_TIMEOUT_MS };
        let matchedTo: { name: string; year?: string } | undefined;

        const term =
            opts.tvdbId !== undefined ? `tvdb-${opts.tvdbId}` : opts.tmdbId !== undefined ? `tmdb-${opts.tmdbId}` : undefined;

        // A plain refresh works on any agent; only the id match needs a modern one.
        if (term !== undefined) {
            const section = await this.#sectionOf(ratingKey);
            const agent = section.agent ?? '';
            if (!MODERN_AGENTS.has(agent)) {
                throw new ServiceError('UpstreamError', this.id, PlexAdapter.#agentRefusal(agent), {
                    remedy: 'Switch the library to the Plex TV Series (or Plex Movie) agent in Plex first.'
                });
            }

            const query = new URLSearchParams({
                manual: '1',
                title: term,
                agent,
                ...(section.language === undefined ? {} : { language: section.language })
            });
            const body = await this.#step('search', 'Nothing was changed. Check the item in Plex before trying again.', () =>
                this.#http.get<unknown>(`${base}/matches?${query.toString()}`)
            );
            // Counted raw: a row missing its guid or name still makes the answer ambiguous.
            const results = unwrap<RawSearchResult>(body, 'SearchResult');
            const [first] = results;
            const nothingChanged = 'Nothing was changed. Check the id in Radarr or Sonarr, or use Fix Match on the item in Plex by hand.';
            if (first === undefined || results.length > 1) {
                throw new ServiceError(
                    results.length === 0 ? 'NotFound' : 'UpstreamError',
                    this.id,
                    `Plex found ${results.length} matches for ${term}, not exactly one`,
                    { remedy: nothingChanged }
                );
            }
            const { guid, name, year } = first;
            if (typeof guid !== 'string' || guid === '' || typeof name !== 'string' || name === '') {
                throw new ServiceError('UpstreamError', this.id, `Plex found 1 match for ${term}, but it has no guid or name to match with`, {
                    remedy: nothingChanged
                });
            }
            const params = new URLSearchParams({ guid, name });
            await this.#step(
                'match',
                'Nothing after the match was sent. If it timed out, the match may have been applied anyway, so check the item in Plex before trying again.',
                () => this.#http.put(`${base}/match?${params.toString()}`, undefined, true, slow)
            );
            matchedTo = {
                name: this.#fence('name', name),
                ...(typeof year === 'number' && Number.isFinite(year) ? { year: String(year) } : {})
            };
        }

        const refreshRemedy =
            matchedTo === undefined
                ? 'Run Refresh Metadata on the item in Plex, or try again in a minute.'
                : `The match to ${matchedTo.name} was applied; only the refresh failed. Run Refresh Metadata on the item in Plex, or run get_metadata_issues again in a minute.`;
        await this.#step('refresh', refreshRemedy, () => this.#http.put(`${base}/refresh?force=1`, undefined, true, slow));
        return { settled: false, ...(matchedTo === undefined ? {} : { matchedTo }) };
    }

    /**
     * The first write in this adapter, and deliberately the smallest one
     * available: Plex has no scan-the-whole-server call, so a library scan is
     * one refresh per section, each of which reads the filesystem and updates
     * Plex's own database. Nothing is deleted, moved or renamed, which is why
     * this is `safe` here exactly as it is on Jellyfin.
     *
     * Verified live against 1.43.1.10611: a refresh answers 200 with no body
     * and no `Content-Type` at all, hence `discardBody`, since parsing that
     * as JSON would report a scan that did start as a failure, and carries no
     * command id, so `commandId` is left out for the same reason Jellyfin's is
     * rather than inventing a number that looks pollable. The section's own
     * `refreshing` flag flipped true within a second, which is what
     * `getScanState` above already reads, so the follow-up needs no new call.
     *
     * A section that 404s is reported by name rather than thrown, because a
     * refresh already accepted for the other sections is a scan that really is
     * running: reporting a bare error would send someone to look for a scan
     * they'd be told had failed. All of them failing is a plain error, since
     * then nothing is running.
     */
    async startLibraryScan(): Promise<CommandHandle> {
        const sections = await this.#sections();
        if (sections.length === 0) {
            throw new ServiceError('NotFound', this.id, 'Plex has no library sections to scan', {
                remedy: 'Add a library in Plex first. A server with no sections has nothing to scan.'
            });
        }

        const results = await Promise.allSettled(
            sections.map(s => this.#http.getAsWrite(`/library/sections/${encodeURIComponent(s.key)}/refresh`, true))
        );
        const name = (s: RawSection & { key: string }): string => s.title ?? `section ${s.key}`;
        const failed = sections.filter((_, i) => results[i]?.status === 'rejected');

        if (failed.length === sections.length) {
            // A timeout or a refused token on every section is that, not a
            // missing library: keep the kind and its remedy.
            const reasons: unknown[] = results.map(r => (r.status === 'rejected' ? (r.reason as unknown) : undefined));
            const first = reasons[0];
            if (
                first instanceof ServiceError &&
                KEPT_STEP_KINDS.has(first.kind) &&
                reasons.every(r => r instanceof ServiceError && r.kind === first.kind)
            ) {
                throw first;
            }
            // Failures of more than one kind are named per library, so a timeout
            // is not reported as a refusal.
            const byKind = new Map<string, string[]>();
            sections.forEach((s, i) => {
                const r = reasons[i];
                const how = (r instanceof ServiceError ? SCAN_FAILURE[r.kind] : undefined) ?? 'refused';
                byKind.set(how, [...(byKind.get(how) ?? []), name(s)]);
            });
            const which = sections.length === 1 ? 'its library' : `any of its ${sections.length} libraries`;
            throw new ServiceError(
                'UpstreamError',
                this.id,
                byKind.size === 1
                    ? `Plex refused to scan ${which}`
                    : `Plex could not scan ${which}: ${[...byKind].map(([how, names]) => `${how} on ${names.join(', ')}`).join('; ')}`,
                { remedy: 'Check the libraries still exist in Plex and that the token may write to them.' }
            );
        }

        return {
            service: this.id,
            name: 'refresh',
            status: 'started',
            ...(failed.length === 0
                ? {}
                : {
                      detail: `${sections.length - failed.length} of ${sections.length} libraries started; Plex refused ${failed.map(name).join(', ')}.`
                  })
        };
    }

    /**
     * `/activities` was tried first and dropped: verified live, it carries
     * two `provider.subscription.refresh` activities permanently, which also
     * matched a `library|refresh` test, so `running` was true forever: see
     * F2 in the fix report. Each `/library/sections` row's own `refreshing`
     * flips true only for the section actually being scanned, confirmed
     * against a real scan, and costs no extra call since `#sections()` is
     * already fetched for every library read.
     *
     * `scannedAt` gives `lastCompleted` for free from the same read: the
     * most recent one across sections, since a whole-server "last scan" is
     * whichever section finished most recently.
     */
    async getScanState(): Promise<ScanState> {
        const sections = await this.#sections();
        const running = sections.some(s => isRefreshing(s.refreshing));
        const scannedAts = sections.map(s => scannedAtSeconds(s.scannedAt)).filter((n): n is number => n !== undefined);
        const lastCompleted = scannedAts.length === 0 ? undefined : epochToIso(Math.max(...scannedAts));
        return { service: this.id, running, ...(lastCompleted === undefined ? {} : { lastCompleted }) };
    }

    async testConnection(): Promise<ConnectionDiagnosis> {
        return diagnoseConnection(this.id, this.type, async () => {
            const version = await this.getVersion();
            // `/identity` answers without a token, so a wrong one passes it.
            await this.#sections();
            return version;
        });
    }
}
