import type { Display } from './display.ts';
import { RANK_NONE, literalTitle, rankTitle, unfenced } from './titleMatch.ts';

export type ExternalIds = { tmdb?: number; tvdb?: number; imdb?: string; mbid?: string };

/**
 * What a merged row can be. `artist` is Lidarr's, and it joins to a media server
 * on the MusicBrainz artist id, which is why a music row can carry `presence`
 * like a film or a series.
 *
 * `book` is Grimmory's. A book carries no external id, so it never merges, and
 * no media server reads books, so its `presence` is always `unknown`.
 */
export type LibraryKind = 'movie' | 'series' | 'artist' | 'book';

/**
 * The kinds an *arr manages and the acquisition chain reads: everything but a
 * book. The *arr helpers key their tables on this, and `diagnose_media` reads only
 * these rows.
 */
export type ArrKind = Exclude<LibraryKind, 'book'>;

/** The kind of title each *arr holds. A media server is not in here: it holds all of them. */
export const ARR_KIND: Readonly<Record<string, ArrKind>> = {
    radarr: 'movie',
    sonarr: 'series',
    whisparr: 'series',
    lidarr: 'artist'
};

/** What each *arr is called in text written for the user. */
export const ARR_NAMES: Readonly<Record<string, string>> = {
    radarr: 'Radarr',
    sonarr: 'Sonarr',
    whisparr: 'Whisparr',
    lidarr: 'Lidarr'
};

/** The *arr Seerr hands an approved request to, by Seerr's media type, whatever else the stack runs. */
export const SEERR_ARR: Readonly<Record<'movie' | 'tv', string>> = { movie: 'Radarr', tv: 'Sonarr' };

/** Seerr's media type for a film or a series. */
export const seerrMediaType = (kind: string | undefined): 'movie' | 'tv' => (kind === 'movie' ? 'movie' : 'tv');

/** A merged row the *arr chain can read. See `isArrItem`. */
export type ArrItem = MergedItem & { kind: ArrKind };

/**
 * A merged row with a kind the film-and-series readers accept. Narrower than
 * `MergedItem`, so a caller that has been through `filmOrSeriesMatch` can pass
 * its row to a type that names only those two without a cast.
 */
export type FilmOrSeries = MergedItem & { kind: 'movie' | 'series' };

/**
 * Named sources rather than a loose map, which would accept a source name that
 * does not exist.
 *
 * A film populates some subset of the first five; a series populates `tvdb`,
 * plus `imdb` from the IMDb dataset. Sonarr's own rating is one flat value,
 * unrelated to Radarr's per-source map; the two never mix.
 */
export type MergedRatings = {
    imdb?: number;
    tmdb?: number;
    rottenTomatoes?: number;
    trakt?: number;
    metacritic?: number;
    tvdb?: number;
};

/**
 * One season's watch state, joined from two services that each know half of it.
 *
 * Every field but `season` is optional because either half can be missing.
 * `complete` is **absent, never `false`**: a `false` would put a season you had
 * finished onto a list of things still to watch.
 */
export type SeasonSummary = {
    season: number;
    /** Jellyfin: episodes in this season with `UserData.Played`. */
    watched?: number;
    /** Jellyfin: the newest `LastPlayedDate` across the season. */
    lastPlayed?: string;
    /** Sonarr `episodeFileCount`; what is on disk. */
    onDisk?: number;
    /** Sonarr `episodeCount`; what has aired. */
    aired?: number;
    /** Sonarr `totalEpisodeCount`. TVDB's count, including unaired. */
    total?: number;
    /** Computed in `LibraryIndex.build`, never by a service. */
    complete?: boolean;
    /**
     * Sonarr's per-season monitoring flag, so `seasons[].monitored` means the
     * same thing here as on `MediaDetails.seasons`. `get_media_details`
     * returns either shape depending on how it was asked, and a key that
     * carried monitoring on one form and nothing on the other is how a caller
     * reads "no `monitored`" as "not monitored", unmonitors nothing, and
     * deletes files Sonarr immediately re-downloads.
     *
     * **Absent, never `false`**, like every other field here: a series no
     * Sonarr manages has no monitoring at all, and `false` would be a claim
     * about a service that was never asked.
     */
    monitored?: boolean;
};

export type MergedItem = {
    kind: LibraryKind;
    title: string;
    year?: number;
    /**
     * Artists only: how many albums Lidarr holds for it.
     *
     * An artist row cannot carry its albums (that is what makes the library
     * 1,600 rows rather than 36,000) so this one count is what a caller gets
     * instead, and `get_media_details` is where the albums themselves are.
     */
    albumCount?: number;
    /** Books only: the Grimmory library the book is in, fenced. */
    library?: string;
    /**
     * Absent from the record and required because `genre` is a `get_library`
     * filter, and no other field in the merged shape could answer one.
     * Recorded here as a correction to the design rather than bolted on later.
     */
    genres?: string[];
    /**
     * *arr tag labels, fenced, keyed by the instance id that assigned them
     * (#727). Per instance because an HD and a 4K Radarr join into one row and
     * tag it separately. Every instance that holds the item has a key, with an
     * empty list when it assigns none, so "tagged in HD, not in 4K" can be
     * read. An instance whose tag list could not be read has no key: unread,
     * never "no tags".
     */
    tags?: Partial<Record<string, string[]>>;
    ids: ExternalIds;
    acquisition?: {
        service: string;
        /**
         * The managing service's own id, as an integer string; the value
         * `delete_media`, `trigger_search`, `set_monitoring`, `get_releases`
         * and `update_media` all take as `id`. Absent when the service
         * reported none, which is what a lookup for something not in the
         * library returns.
         */
        id?: string;
        /**
         * The managing service's own status word. `continuing`, `ended` or
         * `upcoming` from Sonarr, `announced`, `inCinemas` or `released` from
         * Radarr, and the album type (`Album`, `EP`, `Single`) from Lidarr,
         * which has no run status to report. Passed through rather than
         * normalised: the vocabularies describe different things, and one
         * shared spelling would invent a third meaning none of them holds.
         */
        status?: string;
        monitored: boolean;
        hasFile: boolean;
        /**
         * The profile the service grabs against. A present `qualityProfileId`
         * with no `qualityProfile` means the profile list could not be read,
         * not that the item has no profile.
         */
        qualityProfileId?: number;
        qualityProfile?: string;
        /** Where the managing service keeps it on disk. */
        path?: string;
        quality?: string;
        sizeBytes?: number;
        /**
         * When the managing service added it, ISO 8601, as reported.
         *
         * On `acquisition` rather than on the item, deliberately: "when Radarr
         * added this" and Jellyfin's `DateCreated` are different facts, and one
         * field holding both repeats the mistake Sonarr's unlabelled rating
         * taught. Jellyfin-only media has no acquisition half and so no added
         * date, which `sort: 'added'` reports by omission rather than guessing.
         */
        addedAt?: string;
    };
    /**
     * `itemId` is the media server's own id for this title; what `set_watched`
     * takes. Named for the media server, not for Jellyfin.
     *
     * `watched` is optional in its own right, not merely because the object is:
     * a Plex series reporting no leaf counts has genuinely unknown completion,
     * which is a different fact from "not watched".
     */
    /** `empty`: a series the media server holds with no episodes, an empty folder (#535). Only on `jellyfin_only` rows in get_library. */
    playback?: { user: string; itemId?: string; watched?: boolean; playCount?: number; userRating?: number; lastPlayed?: string; empty?: true };
    /** Series only. Films have no seasons and carry this field never. */
    seasons?: SeasonSummary[];
    ratings?: MergedRatings;
    /**
     * What no single service can tell you. `arr_only` **with a file** means a
     * broken import; `jellyfin_only` means media nothing is managing.
     *
     * A degraded or unconfigured media server gets `unknown`, never
     * `arr_only`; that claim asserts the server looked and did not find it.
     *
     * An artist reads like a film or a series: Jellyfin, Emby and Plex all
     * publish the MusicBrainz artist id, so music joins on it. An artist found on both
     * sides is `both`, and one the server never saw is `arr_only`.
     *
     * Named for Jellyfin from when it was the only media server. Now that
     * Plex is a second one, the literal stays `jellyfin_only` regardless;
     * it is a frozen output contract, and a rename would break every saved
     * prompt that matches on it.
     *
     * With two media servers it is measured against the primary.
     */
    presence: 'both' | 'arr_only' | 'jellyfin_only' | 'unknown';
    /**
     * Which media server has this item, keyed by server id. Only set when two
     * are configured; a server that was not read is absent, never `present: false`.
     */
    media_servers?: Partial<Record<string, MediaServerPresence>>;
};

export type MediaServerPresence = { present: boolean; itemId?: string };

export type IndexInput = Omit<MergedItem, 'presence'> & {
    /**
     * Other names the service knows this item by: Radarr's `originalTitle` and
     * `alternateTitles`, Sonarr's `alternateTitles`, the media server's
     * original title. Matched by `search`, never returned (#517).
     *
     * Kept off `MergedItem` on purpose: a Radarr with localized metadata
     * carries dozens of alternate titles per film, and every `get_library`
     * row would carry them.
     */
    aliases?: string[];
    /**
     * What a poster card shows. Kept off `MergedItem` for the reason `aliases`
     * is: every row of every list would carry it. Read with `displayOf`.
     */
    display?: Display;
};

/** One `search` hit and how well it matched, lower is better (`titleMatch.ts`). */
type RankedHit = { item: MergedItem; rank: number };

export type BuildOptions = {
    /**
     * Whether the media server's half of this build was gathered; configured
     * *and* read without error. Defaults to `true`.
     *
     * "Looked and found nothing" and "was never asked" both arrive with
     * `playback` unset, and an unset field carries no reason. `LibraryLoader`
     * owns the fetch, so it passes in which one this was.
     */
    playbackGathered?: boolean;
    /**
     * Whether the media server's *music* half was gathered.
     *
     * Separate from `playbackGathered` because the two reads fail separately. A
     * music read that failed while films succeeded would otherwise let every
     * artist read `arr_only`; a claim that the server looked and found nothing,
     * which nobody made. Absent means the same as `playbackGathered`: assume the
     * half was read.
     */
    musicGathered?: boolean;
};

/**
 * Namespaced so a film with tmdb 550 never merges with a series carrying
 * tvdb 550; unrelated id spaces that happen to collide numerically.
 */
const keysOf = (kind: LibraryKind, ids: ExternalIds): string[] => {
    const out: string[] = [];
    if (ids.tmdb !== undefined) out.push(`${kind}:tmdb:${ids.tmdb}`);
    if (ids.tvdb !== undefined) out.push(`${kind}:tvdb:${ids.tvdb}`);
    if (ids.imdb !== undefined) out.push(`${kind}:imdb:${ids.imdb}`);
    // MusicBrainz ids are GUIDs, so they cannot collide with the integer
    // spaces above even without the kind prefix. Kept prefixed anyway:
    // `keysOf` is the one place that decides what identity means here.
    if (ids.mbid !== undefined) out.push(`${kind}:mbid:${ids.mbid.toLowerCase()}`);
    return out;
};

/**
 * Joins season rows **per season number**, because the two halves of one row
 * come from different services: Sonarr supplies the denominators, Jellyfin the
 * watch counts.
 *
 * `absorb` replaces `playback` wholesale, which is right for a field one service
 * owns end to end. Doing the same here would let whichever source merged last
 * erase the other's half of every row, and which one merges last depends on
 * adapter order, so the bug would be intermittent rather than obvious.
 *
 * Both mappers omit absent fields rather than setting them undefined, so the
 * spread cannot clobber a known value with a hole.
 */
function mergeSeasons(target: SeasonSummary[] | undefined, input: readonly SeasonSummary[]): SeasonSummary[] {
    const rows = new Map<number, SeasonSummary>();
    for (const row of target ?? []) rows.set(row.season, { ...row });
    for (const row of input) rows.set(row.season, { ...rows.get(row.season), ...row });
    return [...rows.values()].sort((a, b) => a.season - b.season);
}

function mergeInto(
    target: MergedItem,
    input: IndexInput,
    aliases: Map<MergedItem, Set<string>>,
    displays: Map<MergedItem, Display>
): void {
    // The *arr's artwork wins for the reason its title does; the media
    // server's own images are internal URLs and never reach this field.
    if (input.display !== undefined && (input.acquisition !== undefined || !displays.has(target))) {
        displays.set(target, input.display);
    }

    // The *arr title wins: it is the managed one, and the one a user sees in
    // the service they would go and fix something in. The losing title is
    // kept as an alias, because people still ask by it (#517).
    const names = aliases.get(target) ?? new Set<string>();
    for (const alias of input.aliases ?? []) names.add(alias);
    if (input.acquisition !== undefined || target.title === '') {
        if (target.title !== '' && target.title !== input.title) names.add(target.title);
        target.title = input.title;
    } else if (input.title !== '' && input.title !== target.title) {
        names.add(input.title);
    }
    names.delete(target.title);
    if (names.size > 0) aliases.set(target, names);
    // `exactOptionalPropertyTypes` forbids assigning a possibly-undefined value
    // into an optional field, so the incoming value must be known-present.
    if (target.year === undefined && input.year !== undefined) target.year = input.year;
    if (target.genres === undefined && input.genres !== undefined) target.genres = input.genres;

    target.ids = { ...target.ids, ...input.ids };
    // Joined, not replaced: each instance contributes its own key.
    if (input.tags !== undefined) target.tags = { ...target.tags, ...input.tags };
    if (input.acquisition !== undefined) target.acquisition = input.acquisition;
    if (input.playback !== undefined) target.playback = input.playback;
    if (input.seasons !== undefined) target.seasons = mergeSeasons(target.seasons, input.seasons);
    if (input.ratings !== undefined) target.ratings = { ...target.ratings, ...input.ratings };
}

export const isFilmOrSeries = (item: MergedItem): item is FilmOrSeries =>
    item.kind === 'movie' || item.kind === 'series';

export const isArrItem = (item: MergedItem): item is ArrItem => item.kind !== 'book';

/** An artist refusal that keeps the artist, so a tool that repairs music by id can name it. */
export class ArtistTitleRefusal extends Error {
    /** The library row the title matched. */
    readonly artist: MergedItem;

    constructor(message: string, artist: MergedItem) {
        super(message);
        this.artist = artist;
    }
}

/**
 * The refusal for an artist that reached a film-and-series reader.
 *
 * Names the route that holds the albums: `get_media_details` on the Lidarr
 * artist, which is where an album id comes from. A pointer to `get_library`
 * alone sent a caller after an album id no library row carries.
 */
const artistRefusal = (name: string, artist: MergedItem): Error =>
    new ArtistTitleRefusal(
        `"${name}" is a Lidarr artist, and this tool reads the film and series chain. For its albums and their ids, use get_media_details with service: "lidarr", the artist id and detail: "full". get_library with kind: "artist" lists artists with their album count, profile and file state.`,
        artist
    );

/** A book refusal that keeps the book id, so a tool that repairs books by id can name it. */
export class BookTitleRefusal extends Error {
    /** The Grimmory book id the title matched, when the row carried one. */
    readonly bookId: string | undefined;

    constructor(message: string, bookId: string | undefined) {
        super(message);
        this.bookId = bookId;
    }
}

/**
 * The refusal for a book that reached a film-and-series reader by title.
 *
 * The book is in the library, so "nothing matches" would be false. It still
 * points at `search_media`, because a film of the same name that is not in the
 * library yet is what someone asking this tool may well have meant.
 */
const bookRefusal = (name: string, id: string | undefined): Error =>
    new BookTitleRefusal(
        `"${name}" matches only a Grimmory book in your library, and this tool reads the film and series chain. For the book, use get_media_details with service: "grimmory"${id === undefined ? ' and its id' : ` and id: "${id}"`}. A film or series of that name not in your library yet is found by search_media.`,
        id
    );

/**
 * The best match among films and series, for the readers whose question is
 * about that chain: `get_media_details` and `fix_metadata`. `diagnose_media` also reads
 * artists, so it does not use this.
 *
 * An artist must not shadow a film that happens to share its title, which the
 * ranking alone cannot prevent. And when an artist is the only thing that
 * matched, this throws rather than letting the caller answer "nothing in your
 * library matches"; that sentence would be false about a library this server
 * has just read the artist from.
 */
export function filmOrSeriesMatch(hits: readonly MergedItem[], query: string): FilmOrSeries | undefined {
    // An artist outranks a book for the refusal: its message is the one that
    // names a route holding something to read on this chain's side.
    const best = hits.find(isFilmOrSeries) ?? hits.find(isArrItem) ?? hits[0];
    if (best === undefined) return undefined;
    if (best.kind === 'book') throw bookRefusal(query, best.acquisition?.id);
    if (!isFilmOrSeries(best)) throw artistRefusal(query, best);
    return best;
}

/**
 * What `presence` a fully merged item gets.
 *
 * Read as a list of cases rather than nested conditionals: there are four
 * outcomes and one of them is reached from two directions, which is exactly the
 * shape a conditional chain hides.
 */
const presenceVerdict = (
    item: MergedItem,
    playbackGathered: boolean,
    musicGathered: boolean
): MergedItem['presence'] => {
    // No media server reads books, so neither half of `both` or `arr_only` can be asserted.
    if (item.kind === 'book') return 'unknown';
    const managed = item.acquisition !== undefined;
    // An artist's server half is the music read, not the film one.
    const serverGathered = item.kind === 'artist' ? musicGathered : playbackGathered;
    const played = item.playback !== undefined;

    if (managed && played) return 'both';
    // Played but unmanaged is media the servers hold and no *arr does.
    if (played) return 'jellyfin_only';
    if (!managed) return 'unknown';
    // `arr_only` claims the media server looked and found nothing, not a claim
    // to make when it was never read.
    return serverGathered ? 'arr_only' : 'unknown';
};

/**
 * the shared join. Records merge when **any** strong id matches, which is what
 * handles Radarr knowing only `tmdbId` while Jellyfin knows only `Imdb`.
 *
 * Records sharing no id stay separate. That is correct rather than lossy:
 * absent a shared identifier there is no evidence they are the same item, and
 * merging on title similarity is how a remake gets fused with its original.
 */
export class LibraryIndex {
    readonly #items: MergedItem[];
    readonly #byKey: Map<string, MergedItem>;
    readonly #aliases: ReadonlyMap<MergedItem, ReadonlySet<string>>;
    readonly #displays: ReadonlyMap<MergedItem, Display>;

    private constructor(
        items: MergedItem[],
        byKey: Map<string, MergedItem>,
        aliases: ReadonlyMap<MergedItem, ReadonlySet<string>>,
        displays: ReadonlyMap<MergedItem, Display> = new Map()
    ) {
        this.#items = items;
        this.#byKey = byKey;
        this.#aliases = aliases;
        this.#displays = displays;
    }

    /** What a poster card shows for this item, from whichever service had artwork. */
    displayOf(item: MergedItem): Display | undefined {
        return this.#displays.get(item);
    }

    static build(inputs: readonly IndexInput[], opts: BuildOptions = {}): LibraryIndex {
        const playbackGathered = opts.playbackGathered ?? true;
        const musicGathered = opts.musicGathered ?? playbackGathered;
        const byKey = new Map<string, MergedItem>();
        const items: MergedItem[] = [];

        // Membership as a Set, order as the array. `items.includes` per key per
        // input and `indexOf`/`splice` per fusion made this quadratic: a 10k
        // item library is 10^8+ comparisons on every cache-miss build, which on
        // a NAS is seconds of user-facing latency behind a 5-minute TTL.
        // Absorbed groups are dropped from `live` and the array is compacted
        // once, after the loop.
        const live = new Set<MergedItem>();
        // Every name an item answers to besides `title`, including the titles
        // that lost the merge: Jellyfin's "Runner" when Radarr's French
        // "Le Transport" wins the display title (#517).
        const aliases = new Map<MergedItem, Set<string>>();
        const displays = new Map<MergedItem, Display>();

        for (const input of inputs) {
            const keys = keysOf(input.kind, input.ids);
            // A record can carry ids that already belong to *two* separate
            // groups; e.g. a second Jellyfin copy holding both the tmdb id
            // one group formed around and the imdb id another group formed
            // around. Collecting every distinct match (not just the first)
            // is what lets them be fused instead of orphaning all but one:
            // taking only the first match would leave the other group's only
            // index entry overwritten by the re-index below, unreachable via
            // `find` but still sitting in `#items` reporting stale presence.
            // `byKey` is patched incrementally in this loop (see the re-index
            // comment below) and can still hold a key pointing at a group
            // already spliced out of `items` by an earlier iteration. If such
            // a stale key were allowed to win here, `matches[0]` would be that
            // ghost: `mergeInto` below would write this input's evidence into
            // an object outside `items`, no new item would be created because
            // `matches.length` is not zero, and the evidence would be gone;
            // present nowhere in the final `all()`. Filtering to objects still
            // in `items` is what keeps a spliced-out group from ever winning a
            // later merge.
            const matches = [
                ...new Set(keys.map(k => byKey.get(k)).filter((v): v is MergedItem => v !== undefined))
            ].filter(m => live.has(m));

            if (matches.length === 0) {
                // Recomputed by `presenceVerdict` below; a book is `unknown` from the start.
                const { aliases: inputAliases, display, ...rest } = input;
                const created: MergedItem = { ...rest, presence: input.kind === 'book' ? 'unknown' : 'arr_only' };
                if (inputAliases !== undefined && inputAliases.length > 0) aliases.set(created, new Set(inputAliases));
                if (display !== undefined) displays.set(created, display);
                items.push(created);
                live.add(created);
                for (const key of keys) byKey.set(key, created);
                continue;
            }

            // One survivor absorbs the rest. mergeInto reads the *incoming*
            // record's `acquisition` to decide whether its title wins, so
            // fusing a loser this way still lets it win the title over the
            // survivor if the loser is the one carrying acquisition.
            const survivor = matches[0]!;
            for (const loser of matches.slice(1)) {
                const loserDisplay = displays.get(loser);
                mergeInto(
                    survivor,
                    { ...loser, aliases: [...(aliases.get(loser) ?? [])], ...(loserDisplay === undefined ? {} : { display: loserDisplay }) },
                    aliases,
                    displays
                );
                aliases.delete(loser);
                displays.delete(loser);
                live.delete(loser);
            }
            mergeInto(survivor, input, aliases, displays);

            // Re-index under every id the survivor now knows, from fused
            // losers and from this input, so a later record carrying any of
            // them still finds this one group *during the build*. This is
            // still an incremental patch, not a removal: it only ever adds or
            // overwrites keys, so a key that used to point at a group later
            // absorbed elsewhere (e.g. the loser fused above) can be left
            // stale here, pointing at an object no longer in `items`.
            for (const key of keysOf(survivor.kind, survivor.ids)) byKey.set(key, survivor);
        }

        // `byKey`, patched incrementally above, can still hold stale entries
        // from groups that were fused away partway through the loop; a key
        // set while a loser was still its own group, never revisited once
        // that group merged into someone else's survivor. Rebuilding from
        // `items` (the authoritative final set) is what guarantees `find`
        // can never return an object `all()` does not contain, and it is
        // also the natural place to compute `presence`: every item here has
        // reached its final, fully-merged shape.
        // Compacted once rather than spliced per fusion; same order, same
        // contents, linear instead of quadratic.
        const merged = items.filter(i => live.has(i));

        const finalByKey = new Map<string, MergedItem>();
        for (const item of merged) {
            item.presence = presenceVerdict(item, playbackGathered, musicGathered);
            // Here rather than in `absorb` for the reason `presence` is here:
            // this is the first point at which an item is fully merged, and a
            // verdict computed mid-merge would be computed against half the
            // evidence. `total === 0` is excluded because 0 >= 0 would report a
            // season with no episodes as finished.
            if (item.seasons !== undefined) {
                item.seasons = item.seasons.map(s =>
                    s.total === undefined || s.watched === undefined || s.total === 0
                        ? s
                        : { ...s, complete: s.watched >= s.total }
                );
            }
            for (const key of keysOf(item.kind, item.ids)) finalByKey.set(key, item);
        }

        return new LibraryIndex(merged, finalByKey, aliases, displays);
    }

    /**
     * Undefined for an empty id set: no id is not a wildcard.
     *
     * `kind` is optional so today's callers, which do not have one to hand,
     * keep scanning movie keys before series keys unchanged. A caller that
     * *does* know which it wants (`diagnose_media` will, since it already holds
     * the kind of the thing it is chasing) should pass it: a film and a
     * series can share the same numeric tmdb/tvdb id (unrelated id spaces
     * colliding), and without `kind` the first one indexed wins, silently
     * hiding the other.
     */
    find(ids: ExternalIds, kind?: LibraryKind): MergedItem | undefined {
        const kinds = kind !== undefined ? [kind] : (['movie', 'series', 'artist'] as const);
        for (const k of kinds) {
            for (const key of keysOf(k, ids)) {
                const hit = this.#byKey.get(key);
                if (hit !== undefined) return hit;
            }
        }
        return undefined;
    }

    /** Ranked by relevance, non-matches excluded rather than ranked last. */
    search(query: string): MergedItem[] {
        return this.searchRanked(query).map(({ item }) => item);
    }

    /**
     * As `search`, with each hit's rank, so a caller can tell a clear winner
     * from a tie. The rank is against the part of the query that matched: the
     * title without "(2013)" or "S04E03".
     */
    searchRanked(query: string): RankedHit[] {
        // "The Fall (2013)" names a year, and no title carries it in brackets.
        const dated = /^(.*\S)\s*\((\d{4})\)\s*$/.exec(query);
        if (dated?.[1] !== undefined) {
            const year = Number(dated[2]);
            const hits = this.#ranked(dated[1]).filter(h => h.item.year === year);
            if (hits.length > 0) return hits;
        }
        const hits = this.#ranked(query);
        if (hits.length > 0) return hits;

        // People ask the way release names read: "Shogun 2024 S04E03" (#308).
        // Only tried when the whole query matched nothing, so "Blade Runner
        // 2049" and "1917" keep matching their own titles.
        const episode = /^(.*\S)\s+(?:[Ss]\d{1,3}(?:[Ee]\d{1,4}(?:-?[Ee]?\d{1,4})?)?|\d{1,2}x\d{1,3})$/.exec(query);
        if (episode?.[1] !== undefined) return this.searchRanked(episode[1]);

        const bareYear = /^(.*\S)\s+(\d{4})$/.exec(query);
        if (bareYear?.[1] !== undefined) {
            const year = Number(bareYear[2]);
            return this.#ranked(bareYear[1]).filter(h => h.item.year === year);
        }
        return [];
    }

    #ranked(query: string): RankedHit[] {
        // Ranking drops the article, so "The Fall" and "Fall" tie; the one
        // spelled as asked goes first (#312).
        const spelled = (title: string): number => (literalTitle(title) === literalTitle(query) ? 0 : 1);
        return this.#items
            .map(item => {
                const own = rankTitle(item.title, query);
                // The best of every name the item answers to, so the film
                // Jellyfin calls "Runner" is an exact match even when Radarr
                // displays it as "Le Transport" (#517).
                let rank = own;
                let name = item.title;
                for (const alias of this.#aliases.get(item) ?? []) {
                    const r = rankTitle(alias, query);
                    if (r < rank) {
                        rank = r;
                        name = alias;
                    }
                }
                // At equal rank, a match on the displayed title beats one on
                // an alias: an alternate title of one film can be the real
                // title of another.
                return { item, rank, viaAlias: rank < own ? 1 : 0, name };
            })
            .filter(({ rank }) => rank !== RANK_NONE)
            // Every production title is fenced (`<<untrusted:service.field>>…`),
            // and the fence prefix carries the *service* name. Comparing the
            // raw strings would tie-break alphabetically by service first,
            // "all Jellyfin-sourced items, then all *arr-sourced items", and
            // only alphabetically by title within each group. unfenced() is
            // what makes the tiebreak compare the title a person reads.
            .sort(
                (a, b) =>
                    a.rank - b.rank ||
                    a.viaAlias - b.viaAlias ||
                    spelled(a.name) - spelled(b.name) ||
                    unfenced(a.item.title).localeCompare(unfenced(b.item.title))
            )
            .map(({ item, rank }) => ({ item, rank }));
    }

    all(): readonly MergedItem[] {
        return this.#items;
    }
}
