import { cached } from '../core/cache.ts';
import { ServiceError } from '../core/errors.ts';
import type { ExternalIds, MergedItem } from '../core/resolver.ts';
import { normaliseTitle, unfenced } from '../core/titleMatch.ts';
import type { TracearrAdapter, TracearrPlayed } from '../services/tracearr.ts';
import type { MediaServers } from './mediaServers.ts';

/**
 * Whether anyone in the household played a title, from Tracearr. arr-mcp reads
 * a media server as one user at a time, so this is the only source that can
 * answer for everyone, and it never says who.
 */

/** Tracearr itself holds its answer for 60 seconds. */
const PLAYS_TTL_MS = 60_000;
/** The start of the history moves only when older plays are imported. */
const START_TTL_MS = 86_400_000;

/** Days are UTC, as Tracearr keeps them. */
export type HouseholdPlay = {
    plays: number;
    lastPlayed: string;
    /** Films only: someone saw it to the end. */
    finished?: boolean;
    /** Series only. No "finished": Tracearr counts the episodes on disk, not those that aired. */
    episodesPlayed?: number;
    episodesFinished?: number;
};

export type HouseholdRead = {
    /** The day Tracearr's history starts; a play before it is unknown. */
    since: string;
    of: (item: MergedItem) => HouseholdPlay | undefined;
    /** Asked when `of` found nothing. False when a play may have been missed, so the item is never called unplayed. */
    canJudge: (item: MergedItem) => boolean;
};

type Kind = 'movie' | 'series';

const ID_SOURCES = ['tmdb', 'tvdb', 'imdb'] as const;
const idKeys = (kind: string, ids: ExternalIds): string[] =>
    ID_SOURCES.flatMap(source => (ids[source] === undefined ? [] : [`${kind} ${source} ${ids[source]}`]));
/** Only for a row with no id at all: matching it on title errs towards "played". */
const titleKey = (kind: Kind, title: string, year: number | undefined): string =>
    `${kind} title ${normaliseTitle(unfenced(title))}${kind === 'movie' ? ` ${year ?? ''}` : ''}`;

type Identity = { kind: Kind; ids: ExternalIds; title: string; year: number | undefined };
const identityOf = (row: TracearrPlayed): Identity => {
    const kind: Kind = row.media_type === 'episode' ? 'series' : 'movie';
    const [tmdb, tvdb, imdb] =
        kind === 'series' ? [row.show_tmdb_id, row.show_tvdb_id, row.show_imdb_id] : [row.tmdb_id, row.tvdb_id, row.imdb_id];
    const ids = { ...(tmdb ? { tmdb } : {}), ...(tvdb ? { tvdb } : {}), ...(imdb ? { imdb } : {}) };
    return { kind, ids, title: (kind === 'series' ? row.show_title : row.title) ?? '', year: row.year ?? undefined };
};
const keysOf = ({ kind, ids, title, year }: Identity): string[] => {
    const keys = idKeys(kind, ids);
    return keys.length > 0 ? keys : [titleKey(kind, title, year)];
};

/**
 * Whether a play under the same title could be this item although no id says
 * so. One id source on both sides settles it. Without one, only two known and
 * different years tell two films apart.
 */
const mayBe = (item: MergedItem, played: Identity): boolean => {
    if (ID_SOURCES.some(s => item.ids[s] !== undefined && played.ids[s] !== undefined)) return false;
    return item.kind === 'series' || item.year === undefined || played.year === undefined || item.year === played.year;
};

export class HouseholdPlays {
    readonly #read: () => Promise<HouseholdRead>;

    private constructor(read: () => Promise<HouseholdRead>) {
        this.#read = read;
    }

    /**
     * Undefined unless every configured media server allows other users. With
     * one of them closed, "nobody played it" would be a claim about plays the
     * config says not to look at.
     */
    static from(tracearr: TracearrAdapter | undefined, { primary, secondary }: MediaServers): HouseholdPlays | undefined {
        const servers = [primary, secondary].filter(s => s !== undefined);
        if (tracearr === undefined || servers.length === 0 || !servers.every(s => s.identity?.allowsOtherUsers === true)) return undefined;

        const serverIds = async (): Promise<string[]> =>
            Promise.all(
                servers.map(async ({ adapter }) => {
                    const account = await tracearr.findAccount(adapter.type, await adapter.listUsers());
                    if (account !== undefined) return account.serverId;
                    throw new ServiceError('NotFound', tracearr.id, `Tracearr has no account for any user of ${adapter.id}`, {
                        remedy: `Check that Tracearr watches this ${adapter.id}.`
                    });
                })
            );
        const starts = cached(START_TTL_MS, async () => {
            const days = await Promise.all((await serverIds()).map(id => tracearr.findFirstPlay(id)));
            const known = days.filter(d => d !== undefined);
            // The latest start: before it, at least one server's plays are unknown.
            const latest = known.sort().at(-1);
            if (latest !== undefined && known.length === days.length) return latest.slice(0, 10);
            throw new ServiceError('NotFound', tracearr.id, 'Tracearr has recorded no plays yet, so it cannot say what nobody played');
        });
        const plays = cached(PLAYS_TTL_MS, async () => {
            const ids = await serverIds();
            const lists = await Promise.all(ids.flatMap(id => [tracearr.getPlayed(id, 'movie'), tracearr.getPlayed(id, 'episode')]));
            const index = new Map<string, TracearrPlayed[]>();
            const namesakes = new Map<string, Identity[]>();
            for (const row of lists.flat()) {
                const played = identityOf(row);
                for (const key of keysOf(played)) index.set(key, [...(index.get(key) ?? []), row]);
                const title = titleKey(played.kind, played.title, undefined);
                namesakes.set(title, [...(namesakes.get(title) ?? []), played]);
            }
            return { index, namesakes };
        });

        return new HouseholdPlays(async () => {
            const [since, { index, namesakes }] = await Promise.all([starts(), plays()]);
            const of = (item: MergedItem): HouseholdPlay | undefined => {
                if (item.kind !== 'movie' && item.kind !== 'series') return undefined;
                const keys = [...idKeys(item.kind, item.ids), titleKey(item.kind, item.title, item.year)];
                // A row sits under each of its ids, so it is counted once.
                const rows = [...new Set(keys.flatMap(k => index.get(k) ?? []))];
                return rows.length === 0 ? undefined : total(item.kind, rows);
            };
            const canJudge = (item: MergedItem): boolean => {
                if ((item.kind !== 'movie' && item.kind !== 'series') || idKeys(item.kind, item.ids).length === 0) return false;
                return !(namesakes.get(titleKey(item.kind, item.title, undefined)) ?? []).some(played => mayBe(item, played));
            };
            return { since, of, canJudge };
        });
    }

    read(): Promise<HouseholdRead> {
        return this.#read();
    }
}

function total(kind: Kind, rows: TracearrPlayed[]): HouseholdPlay {
    const finished = rows.filter(r => r.watched_state === 'watched');
    const base = {
        plays: rows.reduce((sum, r) => sum + (r.plays ?? 0), 0),
        lastPlayed: rows.map(r => r.last_watched_day ?? '').sort().at(-1) ?? ''
    };
    if (kind === 'movie') return { ...base, finished: finished.length > 0 };
    const distinct = (of: TracearrPlayed[]): number => new Set(of.map(r => `${r.season_number}x${r.episode_number}`)).size;
    return { ...base, episodesPlayed: distinct(rows), episodesFinished: distinct(finished) };
}

/** Undefined when Tracearr saw nothing but the media server knows better: a play from before its history. */
export function householdSentence(label: string, item: MergedItem, read: HouseholdRead): string | undefined {
    const play = read.of(item);
    if (play === undefined) {
        if (playedOnServer(item) || !read.canJudge(item)) return undefined;
        return `No play of ${label} by anyone in the household is recorded since ${read.since}, when Tracearr's history starts.`;
    }
    const count = `${play.plays} ${play.plays === 1 ? 'play' : 'plays'}`;
    if (play.episodesPlayed !== undefined) {
        const episodes = `${play.episodesPlayed} ${play.episodesPlayed === 1 ? 'episode' : 'episodes'}`;
        return `${label} was played in the household: ${count} of ${episodes}, ${play.episodesFinished ?? 0} finished, last on ${play.lastPlayed}.`;
    }
    return `${label} was ${play.finished === true ? 'played in' : 'started but not finished by someone in'} the household: ${count}, last on ${play.lastPlayed}.`;
}

export const playedOnServer = (item: MergedItem): boolean => item.playback?.watched === true || (item.playback?.playCount ?? 0) > 0;
