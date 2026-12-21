import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { IdentityResolver } from '../core/identity.ts';
import { isOutage } from '../core/errors.ts';
import { logger } from '../core/logger.ts';
import { DetailSchema, LimitSchema, OffsetSchema, PagedOutputSchema, READ_ONLY, applyLimit, listText, toolInput, type DetailLevel } from '../core/shape.ts';
import { NO_MEDIA_SERVER_NOTE, type MediaServerAdapter, type PlaybackEntry, type ServiceUser } from '../services/types.ts';
import { bothIds, byMediaServers, pickMediaServer, serviceInput, withBoth, type MediaServers } from './mediaServers.ts';
import { episodeCode } from '../core/labels.ts';
import { playsFrom, type PlayHistory } from '../core/playHistory.ts';
import type { TracearrAdapter } from '../services/tracearr.ts';
import { SinceSchema } from './getHistory.ts';
import { buildTranscodes, summarizeTranscodes, transcodeLine } from './transcodes.ts';

type GetPlaybackResult = {
    items: PlaybackEntry[];
    total: number;
    returned: number;
    offset: number;
    truncated: boolean;
    degraded: string[];
    /** A fact about the stack's config, not this call; see `NO_MEDIA_SERVER_NOTE`. */
    note?: string;
};

export const UserSchema = z
    .string()
    .min(1)
    .optional()
    .describe(
        'Whose playback to read; defaults to the configured default_user, any other needs allow_other_users.'
    );

type PlaybackScope = 'active' | 'next_up' | 'history';

const SCOPES = ['active', 'next_up', 'history'] as const;
const SCOPE_TEXT =
        '`active` (default): now playing and what can be resumed. `next_up`: the next unwatched episode of every ' +
            "series this user has in progress, your media server's own answer to what to watch next. `history`: " +
            'watched movies and episodes, newest first, including ones the server has since forgotten, on {{or: jellyfin=Jellyfin; emby=Emby; else=Jellyfin}} ' +
            'also plays its activity log holds that never got marked played, such as an offline client syncing back.';
const ScopeSchema = z.enum(SCOPES).default('active').describe(SCOPE_TEXT);
/** `transcodes` is offered only with Tracearr, the one service that keeps how a play was delivered. */
const TracearrScopeSchema = z
    .enum([...SCOPES, 'transcodes'])
    .default('active')
    .describe(`${SCOPE_TEXT} \`transcodes\`: what had to be transcoded and why, from Tracearr.`);

const project = ({ releaseYear: _store, ...e }: PlaybackEntry, detail: DetailLevel): PlaybackEntry => {
    // `releaseYear` is for the play store's matching, not an answer field.
    if (detail === 'full') return e;
    if (detail === 'minimal') {
        return { service: e.service, kind: e.kind, itemId: e.itemId, title: e.title, user: e.user };
    }
    const { device: _d, lastPlayed: _l, ...rest } = e;
    // `lastPlayed` is the one field `history` exists to answer, so a history
    // entry keeps it even at standard detail. `active` and `next_up` entries
    // never carry either history kind, so this cannot move their output.
    return (e.kind === 'watched' || e.kind === 'partially_watched') && e.lastPlayed !== undefined
        ? { ...rest, lastPlayed: e.lastPlayed }
        : rest;
};

export async function buildGetPlayback(
    adapter: MediaServerAdapter | undefined,
    resolver: IdentityResolver | undefined,
    opts: { detail: DetailLevel; limit: number; offset?: number; user?: string; scope?: PlaybackScope },
    plays?: PlayHistory
): Promise<GetPlaybackResult> {
    if (adapter === undefined || resolver === undefined) {
        return {
            items: [],
            total: 0,
            returned: 0,
            offset: 0,
            truncated: false,
            degraded: [],
            note: NO_MEDIA_SERVER_NOTE
        };
    }

    // An authorization or configuration failure must reach the caller as an
    // error, not be flattened into `degraded`. A model told "Jellyfin is down"
    // when it was actually refused will retry forever; one told it was refused
    // will not. A server that is simply down degrades like the read below.
    let user: ServiceUser;
    try {
        user = await resolver.resolve(opts.user);
    } catch (err) {
        if (!isOutage(err)) throw err;
        logger.warn({ service: adapter.id, err }, 'playback user lookup failed; degrading');
        return { items: [], total: 0, returned: 0, offset: 0, truncated: false, degraded: [adapter.id] };
    }

    const scope = opts.scope ?? 'active';
    const read =
        scope === 'next_up'
            ? () => adapter.getNextUp(user)
            : scope === 'history'
              ? () => adapter.getWatchHistory(user)
              : () => adapter.getPlayback(user);

    let entries: PlaybackEntry[];
    try {
        entries = await read();
    } catch (err) {
        logger.warn({ service: adapter.id, err }, 'playback read failed; degrading');
        return { items: [], total: 0, returned: 0, offset: 0, truncated: false, degraded: [adapter.id] };
    }

    if (scope === 'history' && plays !== undefined) entries = withStoredPlays(adapter.id, user, entries, plays);

    const shaped = applyLimit(entries, opts.limit, opts.offset);
    return { ...shaped, items: shaped.items.map(e => project(e, opts.detail)), degraded: [] };
}

/**
 * The server's history, plus the plays it has stopped returning: a title
 * deleted since, a play older than Jellyfin's activity log, or a film past the
 * first 500 played. What was just read is recorded first, so any user's history
 * read keeps their plays, not only the default user's hourly sync.
 *
 * A store that fails costs only the stored half: the server's own answer is
 * still correct, and losing it over a supplementary read would not be.
 */
function withStoredPlays(server: string, user: ServiceUser, live: PlaybackEntry[], plays: PlayHistory): PlaybackEntry[] {
    try {
        // One row at a time, so each row is tied to its own record and not to a position.
        const rows = live.map(entry => ({ entry, play: playsFrom(server, user, [entry], [])[0] }));
        const kept = plays.record(server, user, rows.flatMap(r => r.play ?? []));
        const titles = new Map(kept.map(k => [k.seen, k.record.entry.title]));
        // A deleted episode's row can come without its title; the store kept
        // the one it had while the episode existed.
        const answered = rows.map(({ entry, play }) => {
            const title = play === undefined ? undefined : titles.get(play);
            return entry.title === '' && title !== undefined && title !== '' ? { ...entry, title } : entry;
        });
        // Left out by the key each server row was just stored under, which for
        // a deleted item can be the row it had while it existed.
        const stored = plays.read(server, user.id, { except: new Set(kept.map(k => k.key)) }).map(r => ({ ...r.entry, user: user.name }));
        // ISO-8601 UTC strings sort lexically; an entry with no date goes last.
        return [...answered, ...stored].sort((a, b) => (b.lastPlayed ?? '').localeCompare(a.lastPlayed ?? ''));
    } catch (err) {
        logger.warn({ service: server, err }, 'play history store failed; history is what the server returned');
        return live;
    }
}

/**
 * `note` replaces the counts rather than being appended to them: a correction
 * printed behind "0 item(s) playing now" leaves the claim standing, which is
 * the reading it exists to prevent. `degraded` already works this way.
 */
export const summarize = (scope: PlaybackScope, result: GetPlaybackResult): string => {
    if (result.note !== undefined) return result.note;
    if (result.degraded.length > 0)
        return `${result.degraded.join(', ')} could not be reached; no playback information available.`;
    if (scope === 'next_up') return `${result.total} series with a next episode to watch.`;
    if (scope === 'history') {
        const partial = result.items.filter(i => i.kind === 'partially_watched').length;
        return partial === 0
            ? `${result.total} recently watched item(s).`
            : `${result.total} recently watched item(s); ${partial} of those shown stopped partway.`;
    }
    const playing = result.items.filter(i => i.kind === 'now_playing').length;
    return `${playing} item(s) playing now, ${result.total - playing} to continue.`;
};

/**
 * One playback row as a line. `kind` leads because a `now_playing` row and a
 * `resume` row mean quite different things and the scope alone does not
 * separate them; `scope: "active"` returns both.
 *
 * `user` is named on every row: `allow_other_users` lets one call span a
 * household, and a progress figure with no name against it invites the model
 * to attribute it to whoever asked.
 */
export function playbackLine(entry: PlaybackEntry): string {
    const numbering =
        entry.season === undefined || entry.episode === undefined
            ? ''
            : ` ${episodeCode(entry.season, entry.episode)}`;
    const name =
        entry.seriesTitle === undefined ? entry.title : `${entry.seriesTitle}${numbering} ${entry.title}`;

    const facts = [entry.kind, entry.user];
    if (entry.percentComplete !== undefined) facts.push(`${Math.round(entry.percentComplete)}%`);
    if (entry.device !== undefined && entry.device !== '') facts.push(entry.device);
    if (entry.stream !== undefined) {
        const reasons = entry.stream.transcode?.reasons;
        facts.push(`${entry.stream.method.replace('_', ' ')}${reasons === undefined ? '' : ` (${reasons.join(', ')})`}`);
    }
    // Said on the row: an `activity_log` play is the server's log, not its
    // played flag, and a cleanup tool keyed on that flag will not see it.
    if (entry.source === 'activity_log')
        facts.push(entry.removedFromLibrary === true ? 'from activity log, since removed from library' : 'from activity log, not marked played');

    return `${name}: ${facts.join(', ')}`;
}

type PlaybackArgs = {
    detail: DetailLevel;
    limit: number;
    offset: number;
    user?: string | undefined;
    scope: PlaybackScope | 'transcodes';
    service?: string | undefined;
    since?: string | undefined;
};

/** Typed as always present, as `serviceInput` is, so the handler reads a `string | undefined`. */
const sinceInput = (tracearr: boolean): { since: z.ZodOptional<z.ZodString> } =>
    (tracearr ? { since: SinceSchema.describe('Only for `scope: "transcodes"`. ISO 8601; defaults to 90 days back.') } : {}) as { since: z.ZodOptional<z.ZodString> };

const playbackInput = (tracearr: boolean) => byMediaServers(ids => toolInput({
    detail: DetailSchema,
    limit: LimitSchema,
    offset: OffsetSchema,
    user: UserSchema,
    scope: tracearr ? TracearrScopeSchema : ScopeSchema,
    ...sinceInput(tracearr),
    ...serviceInput(ids)
}));

const getPlaybackInput = playbackInput(false);
const getPlaybackTracearrInput = playbackInput(true);

const GetPlaybackOutput = PagedOutputSchema.extend({
    summary: z.looseObject({}).optional().describe('Totals of `scope: "transcodes"`.'),
    note: z
        .string()
        .optional()
        .describe(
            "Present when a fact about the stack's config, not this call, needs stating: for example no media server configured at all."
        )
});

export function registerGetPlayback(server: McpServer, servers: MediaServers, plays?: PlayHistory, tracearr?: TracearrAdapter): void {
    server.registerTool(
        'get_playback',
        {
            title: 'Playback activity',
            annotations: READ_ONLY,
            description:
                'What a media-server user is watching, has next, or has watched; watch state exists only on the media server. `scope: "active"` (default): now playing (direct play or transcode, and why) and resumable, with position. `"next_up"`: the next unwatched episode of each series in progress. `"history"`: plays newest first, kept by arr-mcp after the server forgets them (a deleted title, an old play); [[jellyfin|emby: on {{or: jellyfin=Jellyfin; emby=Emby}} also plays from its activity log never marked played (an offline client syncing back), tagged `source: "activity_log"`.]][[tracearr:  `"transcodes"`: which titles, codecs and players transcoded, and why.]] Defaults to the configured user; another needs allow_other_users. With no media server configured every scope is empty and `note` says why: report that rather than saying nothing is playing. Field reference: arr://docs/get_playback.' +
                withBoth(
                    bothIds(servers),
                    'With two media servers configured, `service` picks one; it defaults to the primary. Call once per server for everything playing everywhere.'
                ),
            outputSchema: GetPlaybackOutput,
            inputSchema: tracearr === undefined ? getPlaybackInput(bothIds(servers)) : getPlaybackTracearrInput(bothIds(servers))
        },
        async (args: PlaybackArgs) => {
            const { detail, limit, offset, user, scope, service, since } = args;
            const chosen = pickMediaServer(servers, service);
            if (scope === 'transcodes' && tracearr !== undefined) {
                const result = await buildTranscodes(tracearr, chosen?.adapter, chosen?.identity, {
                    detail,
                    limit,
                    offset,
                    ...(user === undefined ? {} : { user }),
                    ...(since === undefined ? {} : { since })
                });
                return {
                    content: [{ type: 'text', text: listText(summarizeTranscodes(result), result.items, transcodeLine) }],
                    structuredContent: result
                };
            }
            if (scope === 'transcodes' || since !== undefined) {
                throw new Error('since applies only to scope: "transcodes", which needs Tracearr. Drop it, or ask for that scope.');
            }
            const result = await buildGetPlayback(chosen?.adapter, chosen?.identity, {
                detail,
                limit,
                offset,
                scope,
                ...(user === undefined ? {} : { user })
            }, plays);

            return {
                content: [{ type: 'text', text: listText(summarize(scope, result), result.items, playbackLine) }],
                structuredContent: result
            };
        }
    );
}
