import { isOutage } from '../core/errors.ts';
import { bareName, fenceText } from '../core/fence.ts';
import type { IdentityResolver } from '../core/identity.ts';
import { logger } from '../core/logger.ts';
import { applyLimit, type DetailLevel } from '../core/shape.ts';
import type { TracearrAdapter, TracearrPlay } from '../services/tracearr.ts';
import { NO_MEDIA_SERVER_NOTE, type MediaServerAdapter } from '../services/types.ts';

/**
 * `get_playback` `scope: "transcodes"`: which titles the media server had to
 * transcode, and what they have in common. Tracearr is the only source: no
 * media server keeps how a finished play was delivered.
 */

const DEFAULT_DAYS = 90;

/** Plays beside transcodes: a codec behind every transcode may also be behind every direct play. */
type Share = { name: string; plays: number; transcodes: number };

type TranscodeSummary = {
    /** Absent when the totals cover everyone on the server. */
    user?: string;
    since: string;
    /** The oldest play counted: Tracearr may not reach back to `since`. */
    oldestPlay?: string;
    /** More plays than one read takes; only the newest are counted. */
    incomplete?: true;
    plays: number;
    transcodes: number;
    directStreams: number;
    directPlays: number;
    /** Plays Tracearr recorded without a method, such as imported ones. */
    unknownMethod?: number;
    reasons: { name: string; transcodes: number }[];
    videoCodecs: Share[];
    audioCodecs: Share[];
    resolutions: Share[];
    players: Share[];
};

type TranscodedTitle = {
    kind: 'movie' | 'series';
    title: string;
    year?: number;
    plays: number;
    transcodes: number;
    /** Of the transcoded plays only, as are the rest. */
    videoCodecs?: string[];
    audioCodecs?: string[];
    resolutions?: string[];
    reasons?: string[];
};

type TranscodesResult = {
    items: TranscodedTitle[];
    total: number;
    returned: number;
    offset: number;
    truncated: boolean;
    degraded: string[];
    note?: string;
    summary?: TranscodeSummary;
};

const unique = (values: (string | undefined)[]): string[] => [...new Set(values.filter(v => v !== undefined))];
const reasonsOf = (p: TracearrPlay): string[] => unique((p.transcode_info?.reasons ?? []).map(bareName));
const transcodedOnly = (plays: TracearrPlay[]): TracearrPlay[] => plays.filter(p => p.is_transcode === true);

function groupBy<T>(values: T[], keyOf: (value: T) => string | undefined): Map<string, T[]> {
    const groups = new Map<string, T[]>();
    for (const value of values) {
        const key = keyOf(value);
        if (key !== undefined) groups.set(key, [...(groups.get(key) ?? []), value]);
    }
    return groups;
}

const shares = (plays: TracearrPlay[], nameOf: (p: TracearrPlay) => string | undefined): Share[] =>
    [...groupBy(plays, nameOf)]
        .map(([name, of]) => ({ name, plays: of.length, transcodes: transcodedOnly(of).length }))
        .sort((a, b) => b.transcodes - a.transcodes || b.plays - a.plays || a.name.localeCompare(b.name));

function titleRows(plays: TracearrPlay[], detail: DetailLevel): TranscodedTitle[] {
    const titles = groupBy(plays, p => (p.media_type === 'episode' ? `series ${p.show_title ?? ''}` : `movie ${p.year ?? ''} ${p.media_title ?? ''}`));
    return [...titles.values()]
        .flatMap((of): TranscodedTitle[] => {
            const [first] = of;
            const hits = transcodedOnly(of);
            if (first === undefined || hits.length === 0) return [];
            const series = first.media_type === 'episode';
            return [
                {
                    kind: series ? 'series' : 'movie',
                    title: fenceText((series ? first.show_title : first.media_title) ?? '', { service: 'tracearr', field: 'title' }),
                    // An episode's year is its own, not the series'.
                    ...(series || typeof first.year !== 'number' ? {} : { year: first.year }),
                    plays: of.length,
                    transcodes: hits.length,
                    ...(detail === 'minimal'
                        ? {}
                        : {
                              videoCodecs: unique(hits.map(p => bareName(p.source_video_codec))),
                              audioCodecs: unique(hits.map(p => bareName(p.source_audio_codec))),
                              resolutions: unique(hits.map(p => bareName(p.resolution))),
                              reasons: unique(hits.flatMap(reasonsOf))
                          })
                }
            ];
        })
        .sort((a, b) => b.transcodes - a.transcodes || b.plays - a.plays);
}

function summaryOf(plays: TracearrPlay[]): Omit<TranscodeSummary, 'user' | 'since' | 'incomplete'> {
    const transcodes = transcodedOnly(plays);
    const rest = plays.filter(p => p.is_transcode === false);
    const copied = rest.filter(p => p.video_decision === 'copy' || p.audio_decision === 'copy');
    const unknown = plays.length - transcodes.length - rest.length;
    const oldest = plays.map(p => p.started_at).filter(d => d !== undefined).sort()[0];
    return {
        ...(oldest === undefined ? {} : { oldestPlay: oldest }),
        plays: plays.length,
        transcodes: transcodes.length,
        directStreams: copied.length,
        directPlays: rest.length - copied.length,
        ...(unknown === 0 ? {} : { unknownMethod: unknown }),
        reasons: shares(transcodes.flatMap(p => reasonsOf(p).map(reason => ({ is_transcode: true, product: reason }))), r => r.product ?? undefined)
            .map(({ name, transcodes: n }) => ({ name, transcodes: n })),
        videoCodecs: shares(plays, p => bareName(p.source_video_codec)),
        audioCodecs: shares(plays, p => bareName(p.source_audio_codec)),
        resolutions: shares(plays, p => bareName(p.resolution)),
        // A player names itself, so its name is fenced.
        players: shares(plays, p => (p.product ? fenceText(p.product, { service: 'tracearr', field: 'product' }) : undefined))
    };
}

export async function buildTranscodes(
    tracearr: TracearrAdapter,
    adapter: MediaServerAdapter | undefined,
    resolver: IdentityResolver | undefined,
    opts: { detail: DetailLevel; limit: number; offset?: number; user?: string; since?: string },
    now = new Date()
): Promise<TranscodesResult> {
    const empty = { items: [], total: 0, returned: 0, offset: 0, truncated: false, degraded: [] };
    if (adapter === undefined || resolver === undefined) return { ...empty, note: NO_MEDIA_SERVER_NOTE };

    // Everyone only where the config lets the caller read anyone; otherwise the
    // resolver refuses another user before Tracearr is asked.
    const everyone = opts.user === undefined && resolver.allowsOtherUsers;
    const since = opts.since === undefined ? new Date(now.getTime() - DEFAULT_DAYS * 86_400_000) : new Date(opts.since);

    let asking = adapter.id;
    try {
        const users = everyone ? await adapter.listUsers() : [await resolver.resolve(opts.user)];
        asking = tracearr.id;
        const account = await tracearr.findAccount(adapter.type, users);
        if (account === undefined) {
            return {
                ...empty,
                note: `Tracearr has no account for ${everyone ? `any user of ${adapter.id}` : `${users[0]?.name} on ${adapter.id}`}, so it recorded no plays to count. Check that Tracearr watches this media server.`
            };
        }

        const read = await tracearr.getPlays(account, { since: since.toISOString(), everyone });
        const plays = read.plays.filter(p => p.media_type === 'movie' || p.media_type === 'episode');
        return {
            ...applyLimit(titleRows(plays, opts.detail), opts.limit, opts.offset),
            degraded: [],
            summary: {
                ...(everyone || users[0] === undefined ? {} : { user: users[0].name }),
                since: since.toISOString(),
                ...(read.incomplete ? { incomplete: true as const } : {}),
                ...summaryOf(plays)
            }
        };
    } catch (err) {
        // A refusal has to reach the caller as one; only an outage degrades.
        if (!isOutage(err)) throw err;
        logger.warn({ service: asking, err }, 'transcode summary failed; degrading');
        return { ...empty, degraded: [asking] };
    }
}

export function summarizeTranscodes(result: TranscodesResult): string {
    if (result.note !== undefined) return result.note;
    const s = result.summary;
    if (s === undefined) return `${result.degraded.join(', ')} could not be reached; what transcoded is unknown.`;

    const day = (iso: string): string => iso.slice(0, 10);
    const whose = `by ${s.user ?? 'everyone on the server'} since ${day(s.since)}`;
    if (s.plays === 0) return `Tracearr recorded no plays ${whose}.`;
    const reach = s.incomplete === true ? `only the newest plays were read, back to ${day(s.oldestPlay ?? s.since)}` : `oldest play ${day(s.oldestPlay ?? s.since)}`;
    const players = s.players.map(p => `${p.name} ${p.transcodes} of ${p.plays}`).join(', ');
    const reasons = s.reasons.map(r => `${r.name} ${r.transcodes}`).join(', ');
    return `${s.transcodes} of ${s.plays} plays ${whose} transcoded (${reach}).${reasons === '' ? '' : ` Reasons: ${reasons}. Players: ${players}.`}`;
}

export function transcodeLine(t: TranscodedTitle): string {
    const source = [t.videoCodecs, t.audioCodecs, t.resolutions].flatMap(names => (names === undefined || names.length === 0 ? [] : [names.join('/')]));
    const why = t.reasons === undefined || t.reasons.length === 0 ? '' : ` (${t.reasons.join(', ')})`;
    return `${t.title}${t.year === undefined ? '' : ` (${t.year})`}: ${[t.kind, `${t.transcodes} of ${t.plays} transcoded`, ...source].join(', ')}${why}`;
}
