/**
 * Does the file on disk agree with the metadata the media server put on it?
 *
 * This is the detect half of `fix_metadata` (#199), kept pure and separate
 * from any adapter because the repair it feeds is irreversible: a false
 * positive here ends with correct metadata overwritten. So the bias
 * throughout is precision over recall: every branch that cannot tell
 * returns nothing rather than a guess.
 *
 * Two independent signals, reported separately because they are not equally
 * trustworthy:
 *
 * - `numbering`: the season/episode the path states versus the one the
 *   server holds. High confidence. A `SxxExx` or a `Specials` folder is an
 *   explicit claim, not an inference.
 * - `title`: the words in the filename versus the words in the server's
 *   title. Advisory. Honest disagreements are common and legitimate: a
 *   romanised filename against an English title shares no words while both
 *   are correct.
 *
 * A caller showing this to a human should say which reason it was.
 */
import { normaliseTitle, unfenced } from './titleMatch.ts';

export type EpisodeRecord = {
    id: string;
    /** The server's title. May arrive fenced; comparison unfences it. */
    name: string;
    /** The server's season number. Jellyfin's `ParentIndexNumber`. */
    season?: number;
    /** The server's episode number. Jellyfin's `IndexNumber`. */
    episode?: number;
    /** Absent unless the read asked for it; see `Fields=Path`. */
    path?: string;
    /**
     * The episode's *own* provider ids, where the server holds any.
     *
     * Load-bearing rather than informational: an episode pinned to a provider
     * id is re-fetched from that id by a full refresh, so a refresh re-writes
     * the same metadata it already had. An episode pinned to the *wrong* id
     * therefore cannot be repaired by refreshing it; see `pinnedToProvider`.
     */
    providerIds?: Record<string, string>;
    /** Fields the server will not overwrite on a refresh, as `title` and
     *  `year` (Plex also names `originallyAvailableAt`). */
    lockedFields?: readonly string[];
};

/**
 * An item's locks in the server's own terms, kept only where a re-identify
 * does not respect them (Emby): `item` is the lock on the whole item, and
 * `fields` the server's names for the locked fields. Absent when the server
 * did not report them.
 */
export type ItemLocks = { item: boolean; fields: readonly string[] };

/**
 * Whether this episode's metadata comes from an id stored on the episode
 * itself, rather than being re-derived from the file each refresh.
 *
 * This is the difference between a repairable mismatch and one that will
 * survive any number of full refreshes.
 */
export const pinnedToProvider = (item: { providerIds?: Record<string, string> }): boolean =>
    item.providerIds !== undefined && Object.keys(item.providerIds).length > 0;

type MismatchReason = 'numbering' | 'title' | 'year' | 'id';

/**
 * A film, which has no episode numbering to compare and so needs its own
 * confident signal. The year is that signal: a film file names its year far
 * more reliably than an episode file names its title, and a year that
 * disagrees means the server matched a different film, not a differently
 * worded one.
 */
export type MovieRecord = {
    id: string;
    name: string;
    year?: number;
    path?: string;
    providerIds?: Record<string, string>;
    lockedFields?: readonly string[];
    /** The server's own locks, as it reported them: see `ItemLocks`. */
    locks?: ItemLocks;
};

export type Mismatch = {
    id: string;
    path: string;
    serverTitle: string;
    serverSeason?: number;
    serverEpisode?: number;
    fileSeason?: number;
    fileEpisode?: number;
    fileTitle?: string;
    /** Films only. */
    serverYear?: number;
    fileYear?: number;
    /** With reason `id`: the film Radarr has this file as, and the server's id. */
    managed?: { title: string; tmdbId: number };
    serverTmdbId?: number;
    /** Most trustworthy first: `numbering` before `title`. */
    reasons: MismatchReason[];
    /** A field this mismatch is about is locked, so no rematch or refresh
     *  will change it. */
    locked?: boolean;
    /**
     * Real, but not something a rematch fixes. `shifted`: the file carries the
     * title the server gives another episode in the same season, a different episode
     * order (Cowboy Bebop, TNG and 20 more on one Plex library; a rematch did
     * not move them). `special`: both sides say season 0, which sources number
     * differently. `language`: the file and the server title are in different
     * languages (Los Espookys, The House of Flowers).
     */
    advisory?: 'shifted' | 'special' | 'language';
};

/** Plex dates a film from `originallyAvailableAt` and derives `year` from it,
 *  so a lock on either holds the year. */
const LOCKS: Record<MismatchReason, readonly string[]> = {
    title: ['title'],
    year: ['year', 'originallyAvailableAt'],
    // A rematch moves the id, but a locked title keeps the wrong film's name.
    id: ['title'],
    numbering: []
};

const lockedFor = (item: { lockedFields?: readonly string[] }, reasons: readonly MismatchReason[]): boolean =>
    item.lockedFields !== undefined && reasons.some(r => LOCKS[r].some(f => item.lockedFields?.includes(f)));

/** Release tags live in brackets and are full of digits that read as
 *  numbering. `2160p`, `x265 10bit`, `FLAC 5.1`. Numbering and title are both
 *  parsed with these removed. */
const BRACKETED = /\[[^\]]*\]|\([^)]*\)/g;

/**
 * Four digits for the episode, not three, and a right boundary so the fourth
 * is not silently dropped. Sonarr's default `{episode:00}` emits `E1000` past
 * episode 999, and `\d{1,3}` read that as episode 100; a *confident* numbering
 * finding on every long-running anime, pointing at a rename that would change
 * nothing. `EPISODE_WORD` already allowed four; this did not.
 *
 * The left boundary stops a series title ending in a letter or digit from
 * contributing its tail to the match.
 */
// The optional tail is a multi-episode file: `S04E10-E11`, `S04E10E11`, `S04E10-11`.
const SEASON_EPISODE = /(?<![A-Za-z0-9])[Ss](\d{1,3})[Ee](\d{1,4})(?:(?:-[Ee]?|[Ee])(\d{1,4}))?(?!\d)/;

/**
 * The `1x02` form, narrowed to what that convention actually looks like: a
 * two- or three-digit episode, space-delimited. Anything looser reads a series
 * title as numbering. `2x2 Shinobuden` (a real series) parsed as season 2
 * episode 2, `4x4 Adventures` as season 4 episode 4, and a `640x480` resolution
 * tag as season 640.
 */
const SEASON_X_EPISODE = /(?:^|\s)(\d{1,2})x(\d{2,3})(?=\s|$)/;

/**
 * The *last* numbering match in a filename, not the first.
 *
 * A series whose own title contains one (`The S1E1 Podcast - S02E03 - …`)
 * puts a decoy to the left of the real thing, and every naming convention in
 * use puts the real numbering after the series name.
 */
const lastMatch = (re: RegExp, value: string): RegExpExecArray | null => {
    const global = new RegExp(re.source, `${re.flags.replace('g', '')}g`);
    let found: RegExpExecArray | null = null;
    for (let m = global.exec(value); m !== null; m = global.exec(value)) found = m;
    return found;
};
const EPISODE_WORD = /\bepisode\s*(\d{1,4})\b/i;
const SEASON_FOLDER = /^season\s*(\d{1,3})$/i;
const SPECIALS_FOLDER = /^specials?$/i;

/** Paths arrive fenced from the adapter. The fence markers sit at the ends of
 *  the string, where they would otherwise be read as part of the first and last
 *  path segment. */
const segments = (path: string): string[] => unfenced(path).split(/[/\\]/).filter(s => s !== '');

const withoutExtension = (name: string): string => name.replace(/\.[A-Za-z0-9]{2,4}$/, '');

/**
 * What the path itself claims about season and episode. Either half can be
 * absent; a `Season 03` folder with an unparseable filename genuinely knows
 * the season and not the episode, and saying so is not the same as claiming
 * episode zero.
 */
export function parseFileNumbering(path: string): { season?: number; episode?: number; episodeEnd?: number } {
    const parts = segments(path);
    const base = withoutExtension(parts.at(-1) ?? '').replace(BRACKETED, ' ');
    const parent = parts.at(-2) ?? '';

    let season: number | undefined;
    let episode: number | undefined;
    let episodeEnd: number | undefined;

    // The folder is the weaker claim, so it goes first and an explicit
    // SxxExx in the filename overwrites it below.
    if (SPECIALS_FOLDER.test(parent.trim())) {
        season = 0;
    } else {
        const folder = SEASON_FOLDER.exec(parent.trim());
        if (folder?.[1] !== undefined) season = Number(folder[1]);
    }

    const sxe = lastMatch(SEASON_EPISODE, base) ?? lastMatch(SEASON_X_EPISODE, base);
    if (sxe?.[1] !== undefined && sxe[2] !== undefined) {
        season = Number(sxe[1]);
        episode = Number(sxe[2]);
        if (sxe[3] !== undefined && Number(sxe[3]) > episode) episodeEnd = Number(sxe[3]);
    } else {
        const worded = EPISODE_WORD.exec(base);
        if (worded?.[1] !== undefined) episode = Number(worded[1]);
    }

    return {
        ...(season === undefined ? {} : { season }),
        ...(episode === undefined ? {} : { episode }),
        ...(episodeEnd === undefined ? {} : { episodeEnd })
    };
}

/**
 * The human-readable part of a filename, or nothing when there isn't one.
 *
 * Only the text *after* the numbering counts. Everything before it is the
 * series name, which agrees with the server on a broken library just as
 * readily as on a healthy one and would mask the disagreement being looked
 * for.
 */
export function extractFileTitle(path: string): string | undefined {
    return titleFields(path, BRACKETED)?.[0];
}

/**
 * Every title field after the numbering, parentheses kept, for the comparison
 * only. A file often names more than the server shows: `Chapter One - The Boy
 * in the Iceberg`, `Day of the Orphan (King Mario of Cramalot)`. Comparing the
 * first field alone flagged all of those on a real Plex library.
 */
const wideFileTitle = (path: string): string | undefined => titleFields(path, SQUARE_BRACKETED)?.join(' ');

const SQUARE_BRACKETED = /\[[^\]]*\]/g;

/**
 * The title, then each parenthesised segment substantial enough to stand as
 * a title of its own. Super Mario Bros. Super Show! names both halves,
 * `Bats in the Basement (Mario and the Beanstalk)`, and the server titles
 * the next episode after the second (#312).
 */
function fileTitleParts(path: string): string[] {
    const title = extractFileTitle(path);
    if (title === undefined) return [];
    const wide = titleFields(path, SQUARE_BRACKETED)?.[0] ?? '';
    const halves = [...wide.matchAll(/\(([^)]*)\)/g)]
        .map(m => m[1]?.trim() ?? '')
        .filter(h => contentWords(h).size >= MIN_WORDS);
    return [title, ...halves];
}

function titleFields(path: string, stripped: RegExp): string[] | undefined {
    // Dots are the scene separator, so they become spaces before anything else
    // looks at words. Left as dots, `1080p.BluRay.x264` is one long token that
    // no tag pattern matches and no title ever shares.
    const base = withoutExtension(segments(path).at(-1) ?? '')
        .replace(stripped, ' ')
        .replace(/\./g, ' ');

    const numbered = lastMatch(SEASON_EPISODE, base) ?? lastMatch(SEASON_X_EPISODE, base);
    const worded = numbered === null ? EPISODE_WORD.exec(base) : null;
    const marker = numbered ?? worded;
    if (marker === null) return undefined;

    const after = base.slice(marker.index + marker[0].length);

    /**
     * The discriminator between "this filename contains a title" and "this
     * filename contains release tags", and it is a naming convention rather
     * than a guess about the words themselves.
     *
     * A library-manager name delimits its fields: `… - S01E01 - 001 - Title
     * [tags]`. A scene release does not: `Show.Name.S03E07.1080p.WEB-DL.x264-
     * GROUP` carries no episode title at all. Trying to read a title out of
     * the second kind is what produced every false positive in a sweep of a
     * real 101-series library; six series flagged whose server titles were
     * all correct.
     *
     * So an `SxxExx` name must have a delimited field after the numbering for
     * its title to be trusted. `Episode 101 Videl's Crisis` is exempt: the
     * word form is not a scene convention, and what follows it is the title by
     * construction.
     */
    // The delimiter itself is the signal, not how many fields survive: a
    // perfectly ordinary `Show - S01E01 - Title` has exactly one.
    if (numbered !== null && !/\s-\s/.test(after)) return undefined;

    const fields = after
        .split(/\s+-\s+|\s{2,}/)
        .map(part => part.replace(/-[A-Za-z0-9_.]+$/, '').trim())
        .filter(part => part !== '' && !/^\d+$/.test(part));

    // The first surviving field is the title, not the longest. The absolute
    // episode number that sits in its own ` - 001 - ` field is already gone
    // (the numeric filter above), and "longest" preferred a trailing
    // release-tag blob: `… - Pilot - AMZN WEB-DL DDP5.1 H.264-NTb` extracted
    // the tags as the title, whose surviving words then matched nothing.
    return fields.length === 0 ? undefined : fields;
}

/**
 * Words too common to mean anything when two titles share them. Without this
 * the overlap test is satisfied by "the" and never fires; most English
 * episode titles share at least one of these with most others.
 */
/**
 * Resolution, source, codec and language tags. A scene release often carries
 * no episode title at all (`Rick.and.Morty.S03E07.1080p.BluRay.x264-GROUP`),
 * and without this the extractor treats the tags themselves as the title,
 * finds nothing in common with the real one, and flags a correct episode.
 *
 * Found by sweeping a real 101-series library: it was the only false positive,
 * and it was three of the five findings in it.
 */
const RELEASE_TAGS =
    /^(?:\d{3,4}[ip]|[xh]26[45]|hevc|avc|bluray|blu-ray|webrip|web-?dl|hdtv|dvdrip|remux|proper|repack|extended|uncut|aac\d?|ac3|eac3|dts(?:-hd)?|truehd|flac|opus|atmos|\d+bit|\d+(?:\.\d+)?ch|multi|dual|dub(?:bed)?|sub(?:bed|s)?|english|japanese|german|french|spanish|italian|dutch)$/i;

const STOPWORDS = new Set([
    'the',
    'and',
    'that',
    'this',
    'with',
    'for',
    'from',
    'was',
    'are',
    'but',
    'not',
    'you',
    'your',
    'his',
    'her',
    'its',
    'our',
    'their',
    'part'
]);

/** Short words carry too little signal to count as agreement, so the floor is
 *  three characters, which also drops "to", "of", "in" without listing them. */
const contentWords = (value: string): Set<string> =>
    new Set(
        // Accents folded: `Sensō Kōi` and `Sensô Kôi` are the same title.
        normaliseTitle(value.normalize('NFD').replace(/\p{M}/gu, ''))
            .split(' ')
            .filter(word => word.length >= 3 && !STOPWORDS.has(word) && !RELEASE_TAGS.test(word))
    );

/** Fewer than this many usable words on either side and the comparison is not
 *  worth making. "That Day" reduces to one word, and one word agreeing or
 *  disagreeing is noise. */
const MIN_WORDS = 2;

/**
 * True only when both titles are substantial enough to compare *and* share
 * nothing at all. Partial disagreement is deliberately not a finding:
 * punctuation, transliteration and part-numbering differ constantly on
 * correct libraries.
 */
/**
 * Anything outside the Latin script, which the word comparison cannot read.
 *
 * A Jellyfin set to a non-English `PreferredMetadataLanguage` holds titles in
 * that language while Sonarr and Radarr name files in English, so every pinned
 * episode in such a library disagrees by word overlap while both sides are
 * correct. Script is only the half of that this can detect cheaply; English
 * against Dutch is invisible here, which is why the remedy for a title-only
 * finding is `inspect` rather than an instruction.
 */
const NON_LATIN = /[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u;

/**
 * Function words per language. A word in several lists scores for each, so
 * `de` or `en` alone never decides anything.
 */
const LANGUAGE_WORDS: Record<string, ReadonlySet<string>> = {
    // `a`, `as`, `no` and `do` are here so they count as shared: "Wrath as a
    // Lightning" read as Portuguese (#312).
    en: new Set(['the', 'of', 'and', 'with', 'from', 'for', 'to', 'in', 'is', 'at', 'on', 'my', 'your', 'his', 'who', 'what', 'a', 'an', 'as', 'no', 'do']),
    es: new Set(['el', 'la', 'los', 'las', 'del', 'y', 'con', 'por', 'para', 'una', 'un', 'que', 'en', 'es', 'al', 'mi', 'su', 'sin', 'de', 'a']),
    fr: new Set(['le', 'la', 'les', 'des', 'du', 'et', 'avec', 'pour', 'une', 'un', 'dans', 'sur', 'est', 'au', 'aux', 'que', 'de', 'en', 'sans', 'mon', 'ma']),
    de: new Set(['der', 'die', 'das', 'und', 'mit', 'von', 'ein', 'eine', 'im', 'ist', 'zu', 'den', 'dem', 'auf', 'fur', 'nicht', 'in']),
    it: new Set(['il', 'lo', 'la', 'gli', 'le', 'di', 'del', 'della', 'e', 'con', 'per', 'una', 'un', 'che', 'nel', 'alla', 'a', 'in']),
    pt: new Set(['o', 'os', 'a', 'as', 'do', 'da', 'dos', 'das', 'e', 'com', 'para', 'uma', 'um', 'que', 'no', 'na', 'em']),
    nl: new Set(['de', 'het', 'een', 'van', 'en', 'met', 'voor', 'op', 'is', 'niet', 'zijn', 'mijn', 'naar', 'in'])
};

const sharedWords = (() => {
    const seen = new Map<string, number>();
    for (const set of Object.values(LANGUAGE_WORDS)) for (const w of set) seen.set(w, (seen.get(w) ?? 0) + 1);
    return new Set([...seen].filter(([, n]) => n > 1).map(([w]) => w));
})();

/** The language a title's function words point at, or undefined unless one
 *  language clearly wins on at least two of them, one of which no other
 *  language uses. Skeleton Crew read "of" as English and "as" as Portuguese
 *  (#312). */
const functionWords = (title: string): string[] =>
    unfenced(title)
        .normalize('NFD')
        .replace(/\p{M}/gu, '')
        .toLowerCase()
        .split(/[^\p{L}]+/u);

const hasWordOf = (title: string, language: string): boolean =>
    functionWords(title).some(w => LANGUAGE_WORDS[language]?.has(w) === true);

const hasAnyFunctionWord = (title: string): boolean =>
    Object.keys(LANGUAGE_WORDS).some(language => hasWordOf(title, language));

export function guessLanguage(title: string): string | undefined {
    const words = functionWords(title);
    const scores = Object.entries(LANGUAGE_WORDS)
        .map(([language, set]) => {
            const hits = words.filter(w => set.has(w));
            return { language, total: hits.length, own: hits.filter(w => !sharedWords.has(w)).length };
        })
        .sort((x, y) => y.total - x.total);
    const [best, next] = scores;
    return best !== undefined && best.total >= 2 && best.own >= 1 && best.total > (next?.total ?? 0) ? best.language : undefined;
}

/** Every content word of the shorter title appears in the longer one. */
function titlesMatch(a: string, b: string): boolean {
    const [small, large] = [contentWords(a), contentWords(b)].sort((x, y) => x.size - y.size) as [Set<string>, Set<string>];
    return small.size > 0 && [...small].every(w => large.has(w));
}

function titlesDisagree(serverTitle: string, fileTitle: string): boolean {
    if (NON_LATIN.test(unfenced(serverTitle)) || NON_LATIN.test(unfenced(fileTitle))) return false;

    const server = contentWords(serverTitle);
    const file = contentWords(fileTitle);
    if (server.size < MIN_WORDS || file.size < MIN_WORDS) return false;
    for (const word of file) {
        if (server.has(word)) return false;
    }
    return true;
}

/**
 * Which way round the disagreement points, and therefore which tool fixes it.
 *
 * A title mismatch says the file and the server disagree. It does not say
 * which one is wrong, and both directions are real. What separates them is
 * whether the server ever matched the episode at all:
 *
 * - **No provider ids.** The server never matched it and holds no episode
 *   metadata, so there is nothing for the file to contradict. A refresh can
 *   fill it in. (Measured: a series whose episodes were titled after the
 *   series itself; `fix_metadata` repaired both.)
 * - **Provider ids present.** The server matched it, so the server's title is
 *   the considered one and the filename is the outlier. Refreshing rewrites
 *   what is already correct. (Measured: a series where the first three files
 *   carried titles belonging to episodes 7, 4 and 6, and both the server and
 *   Sonarr had it right.)
 *
 * Numbering mismatches always want a rename: an episode's season and number
 * are stored on the item at scan time and no refresh re-derives them.
 *
 * Three real series stand behind this, which is enough to act on and not
 * enough to be certain. Callers should present it as the likely fix, not a
 * verdict.
 */
export type Remedy = 'refresh_metadata' | 'rename_files' | 'inspect' | 'unlock_fields';

type SeriesVerdict = {
    /** How many episodes had a file to compare at all. */
    compared: number;
    mismatches: number;
    numbering: number;
    titleOnly: number;
    /** Of the mismatching episodes, how many the server had already matched. */
    pinned: number;
    /** Of the mismatching episodes, how many have the disagreeing field locked. */
    locked: number;
    /** Of the mismatching episodes, how many are `advisory`, by kind. */
    shifted: number;
    specials: number;
    languages: number;
    remedy: Remedy;
    /** Titles of the managed series whose folders this one item holds. */
    mergedFrom?: string[];
};

/** A series folder a Sonarr manages. `key` tells two series apart. */
export type ManagedFolder = { key: string; title: string; path: string };

/**
 * The managed series whose folders hold these episodes' files. Matched on the
 * folder name and as many parents as agree, because the media server and
 * Sonarr often mount the same disk at different roots.
 */
export function managedSeriesOf(items: readonly EpisodeRecord[], folders: readonly ManagedFolder[]): ManagedFolder[] {
    const owners = new Map<string, ManagedFolder>();
    for (const item of items) {
        if (item.path === undefined || item.path.trim() === '') continue;
        const best = bestFolder(segments(item.path).slice(0, -1), folders);
        if (best !== undefined && !owners.has(best.folder.key)) owners.set(best.folder.key, best.folder);
    }
    return [...owners.values()];
}

/** The folder that agrees with `dirs` on the most trailing names, or none when two tie. */
function bestFolder<T extends ManagedFolder>(dirs: readonly string[], folders: readonly T[]): { folder: T; score: number } | undefined {
    let best: { folder: T; score: number } | undefined;
    let tied = false;
    for (const folder of folders) {
        const own = segments(folder.path);
        const at = dirs.lastIndexOf(own.at(-1) ?? '');
        if (at < 0) continue;
        let score = 0;
        while (score < own.length && score <= at && own[own.length - 1 - score] === dirs[at - score]) score += 1;
        if (best === undefined || score > best.score) [best, tied] = [{ folder, score }, false];
        else if (score === best.score && folder.key !== best.folder.key) tied = true;
    }
    return tied ? undefined : best;
}

/** A film a Radarr manages and holds a file for. */
export type ManagedFilm = ManagedFolder & { tmdbId: number; year?: number; imdbId?: string };

/**
 * The Radarr film whose folder directly holds this file. Stricter than the
 * series match, because the answer picks the id a repair pins: a file in a
 * folder of its own below is another film, and a year in the file name has to
 * agree with Radarr's. Without one, a bare folder name (`Crash`) is not enough.
 */
export function managedFilmOf(path: string, films: readonly ManagedFilm[]): ManagedFilm | undefined {
    const parent = segments(path).at(-2);
    if (parent === undefined) return undefined;
    const best = bestFolder(segments(path).slice(0, -1), films.filter(f => segments(f.path).at(-1) === parent));
    if (best === undefined) return undefined;
    const { year } = parseMovieFile(path);
    const agrees = year === undefined || best.folder.year === undefined ? best.score > 1 : Math.abs(year - best.folder.year) <= 2;
    return agrees ? best.folder : undefined;
}

/** Radarr's film for this file, when the server matched it to another TMDB id. */
function otherFilm(item: MovieRecord, films: readonly ManagedFilm[]): { managed: ManagedFilm; serverTmdbId: number } | undefined {
    const serverTmdbId = Number(item.providerIds?.Tmdb);
    if (item.path === undefined || !Number.isInteger(serverTmdbId) || serverTmdbId <= 0) return undefined;
    const managed = managedFilmOf(item.path, films);
    if (managed === undefined || managed.tmdbId === serverTmdbId) return undefined;
    // TMDB can hold one film twice; a shared IMDb id says it is the same one.
    if (managed.imdbId !== undefined && managed.imdbId === item.providerIds?.Imdb) return undefined;
    return { managed, serverTmdbId };
}

/**
 * Which way a *series* disagreement points.
 *
 *  is the only signal confident enough to name a fix on its own: an
 * episode's season and number are stored on the item at scan time and no
 * refresh re-derives them, so the file has to change. Measured.
 *
 * A title-only disagreement says the two sides differ, not which is wrong, and
 * the honest answer depends on something not in the comparison. An episode the
 * server never matched holds no title of its own, so filling it in is safe. An
 * episode it *did* match could be either a wrong match or a correct title in
 * another language, and this cannot tell those apart, so it says 
 * rather than sending a destructive write at a coin flip. That is narrower
 * than the rule three series originally suggested, and deliberately so.
 */
const seriesRemedy = (numbering: number, locked: number, repairable: number, mismatches: number): Remedy => {
    if (numbering > 0) return 'rename_files';
    if (locked === mismatches) return 'unlock_fields';
    return repairable === 0 ? 'inspect' : 'refresh_metadata';
};

/**
 * And a *film*.
 *
 * A film has no scan-time numbering, so the episode rule does not carry over:
 * its year and title both come from the provider match, and re-identifying it
 * re-derives both. A wrong year therefore means the wrong film was matched and
 *  is exactly the repair; the opposite of what the episode rule
 * would have said, since every matched film carries provider ids.
 */
export const movieRemedy = (
    reasons: readonly MismatchReason[],
    pinned: boolean,
    locked = false,
    server: { keepsOwnYear?: boolean } = {}
): Remedy => {
    if (locked) return 'unlock_fields';
    if (reasons.includes('id')) return 'refresh_metadata';
    // Plex: a repair re-pins the id Plex already holds and the Plex Movie
    // agent keeps its own year, so a matched film's year does not move (#312).
    if (server.keepsOwnYear === true && pinned && reasons.length === 1 && reasons[0] === 'year') return 'inspect';
    if (reasons.includes('year')) return 'refresh_metadata';
    return pinned ? 'inspect' : 'refresh_metadata';
};

export function summariseSeries(items: readonly EpisodeRecord[], folders: readonly ManagedFolder[] = []): SeriesVerdict | undefined {
    const compared = items.filter(i => i.path !== undefined && i.path.trim() !== '').length;
    const mismatches = findMismatches(items);
    if (mismatches.length === 0) return undefined;

    const byId = new Map(items.map(i => [i.id, i]));
    const numbering = mismatches.filter(m => m.reasons.includes('numbering')).length;
    const pinned = mismatches.filter(m => {
        const record = byId.get(m.id);
        return record !== undefined && pinnedToProvider(record);
    }).length;
    const locked = mismatches.filter(m => m.locked === true).length;
    // A refresh can help only an episode the server never matched and that is
    // not one of the advisory kinds.
    const repairable = mismatches.filter(m => {
        const record = byId.get(m.id);
        return m.advisory === undefined && !(record !== undefined && pinnedToProvider(record));
    }).length;
    // Two shows in one item: a repair re-identifies against the id it already
    // holds, and only splitting the item fixes it (#312).
    const owners = managedSeriesOf(items, folders);
    const merged = owners.length > 1;

    return {
        compared,
        mismatches: mismatches.length,
        numbering,
        titleOnly: mismatches.length - numbering,
        pinned,
        locked,
        shifted: mismatches.filter(m => m.advisory === 'shifted').length,
        specials: mismatches.filter(m => m.advisory === 'special').length,
        languages: mismatches.filter(m => m.advisory === 'language').length,
        remedy: merged ? 'inspect' : seriesRemedy(numbering, locked, repairable, mismatches.length),
        ...(merged ? { mergedFrom: owners.map(o => o.title) } : {})
    };
}

/**
 * The **parenthesised** year only, and that is the precision guard rather than
 * pedantry.
 *
 * A bare four-digit token is not a year, it is a number that looks like one:
 * `Blade Runner 2049 (2017)` reads as year 2049 and title "Blade Runner", which
 * then disagrees with a perfectly correct server record. `1917`, `2012` and
 * `Blade Runner 2049` are all real films whose titles are years.
 *
 * `(YYYY)` is the library-manager convention and is unambiguous, the same
 * "delimited form or no claim" rule the episode title extractor uses.
 */
const MOVIE_YEAR = /\((19|20)\d{2}\)/;

/**
 * What a film's filename claims: its title and its year.
 *
 * The year is required, and that is the precision guard. A film file names its
 * year almost universally (`Alien (1979) …`, `Alien.1979.1080p…`), and without
 * one there is no reliable boundary between the title and the release tags;
 * the same trap that made scene episode names unreadable. No year, no claim.
 */
export function parseMovieFile(path: string): { title?: string; year?: number } {
    // Read before any bracket stripping: the year lives in the parentheses that
    // stripping would remove, and removing it first is what made
    // `Blade Runner 2049 (2017)` parse as year 2049.
    const raw = withoutExtension(segments(path).at(-1) ?? '');

    const found = lastMatch(MOVIE_YEAR, raw);
    if (found === null) return {};

    const year = Number(found[0].slice(1, -1));
    // Everything before the year is the title; everything after it is tags.
    const title = raw
        .slice(0, found.index)
        .replace(BRACKETED, ' ')
        .replace(/\./g, ' ')
        .trim();

    return { ...(title === '' ? {} : { title }), year };
}

/**
 * Films whose file disagrees with their metadata. Same bias as the episode
 * pass: anything it cannot read confidently produces no finding.
 *
 * `films` is what Radarr manages. With it, a film matched to another TMDB id
 * than Radarr's is found even when its title and year pass (#844).
 */
export function findMovieMismatches(items: readonly MovieRecord[], films: readonly ManagedFilm[] = []): Mismatch[] {
    const out: Mismatch[] = [];

    for (const item of items) {
        const path = item.path;
        if (path === undefined || path.trim() === '') continue;

        const { title: fileTitle, year: fileYear } = parseMovieFile(path);
        const reasons: MismatchReason[] = [];
        const other = otherFilm(item, films);
        if (other !== undefined) reasons.push('id');

        // Three years apart, not one or two. Radarr names a file with the
        // release year it held at import, and festival, limited and regional
        // dates move it afterwards. On a real Plex library, 25 of the first 26
        // films flagged were the right film two years out.
        if (fileYear !== undefined && item.year !== undefined && Math.abs(fileYear - item.year) > 2) reasons.push('year');
        if (fileTitle !== undefined && titlesDisagree(item.name, fileTitle)) reasons.push('title');
        // A matched film whose year agrees is the same film under another
        // title: Mad Max 2 as The Road Warrior.
        if (reasons.length === 1 && reasons[0] === 'title' && pinnedToProvider(item)) continue;
        if (reasons.length === 0) continue;

        out.push({
            id: item.id,
            path,
            serverTitle: item.name,
            ...(item.year === undefined ? {} : { serverYear: item.year }),
            ...(fileYear === undefined ? {} : { fileYear }),
            ...(fileTitle === undefined ? {} : { fileTitle }),
            ...(other === undefined ? {} : { managed: { title: other.managed.title, tmdbId: other.managed.tmdbId }, serverTmdbId: other.serverTmdbId }),
            reasons,
            ...(lockedFor(item, reasons) ? { locked: true } : {})
        });
    }

    return out;
}

/**
 * Every episode whose file disagrees with its metadata, in the order given.
 * An episode with no path is skipped rather than reported: without the file
 * there is nothing to disagree with.
 */
export function findMismatches(items: readonly EpisodeRecord[]): Mismatch[] {
    const out: Mismatch[] = [];
    // Any episode in the same season, not just the neighbours: Goof Troop was
    // out by two and Cowboy Bebop reordered (#312). Both directions, so the
    // ends of a shifted run count too.
    const others = items.map(i => ({ id: i.id, season: i.season, name: i.name, files: i.path === undefined ? [] : fileTitleParts(i.path) }));
    const seasonHas = (item: EpisodeRecord, files: readonly string[]): boolean =>
        item.season !== undefined &&
        others.some(
            o =>
                o.id !== item.id &&
                o.season === item.season &&
                (files.some(f => titlesMatch(o.name, f)) || o.files.some(f => titlesMatch(item.name, f)))
        );

    // A title too short to place on its own takes the series' language:
    // Los Espookys has one function word per title but is Spanish throughout (#312).
    const seriesFileLanguage = guessLanguage(others.flatMap(o => o.files.slice(0, 1)).join(' '));
    const seriesServerLanguage = guessLanguage(items.map(i => i.name).join(' '));
    // A title with no function words at all only takes it when the other side
    // is placed by its own words in another language: "One Man's Many Faces"
    // against "Las Muchas Caras de Un Hombre".
    const placed = (title: string, series: string | undefined, other: string | undefined): string | undefined =>
        guessLanguage(title) ??
        (series !== undefined && (hasWordOf(title, series) || (other !== undefined && other !== series && !hasAnyFunctionWord(title)))
            ? series
            : undefined);
    const inDifferentLanguages = (serverTitle: string, fileTitle: string): boolean => {
        const file = placed(fileTitle, seriesFileLanguage, guessLanguage(serverTitle));
        const server = placed(serverTitle, seriesServerLanguage, guessLanguage(fileTitle));
        return file !== undefined && server !== undefined && file !== server;
    };

    for (const item of items) {
        const path = item.path;
        if (path === undefined || path.trim() === '') continue;

        const { season: fileSeason, episode: fileEpisode, episodeEnd } = parseFileNumbering(path);
        const fileTitle = extractFileTitle(path);
        const reasons: MismatchReason[] = [];
        const special = fileSeason === 0 && item.season === 0;

        // Only where both sides actually state a value. An absent number is
        // not a disagreement with the number that is present.
        const numberingOff =
            (fileSeason !== undefined && item.season !== undefined && fileSeason !== item.season) ||
            (!special &&
                fileEpisode !== undefined &&
                item.episode !== undefined &&
                (item.episode < fileEpisode || item.episode > (episodeEnd ?? fileEpisode)));
        if (numberingOff) reasons.push('numbering');

        if (fileTitle !== undefined && titlesDisagree(item.name, fileTitle) && titlesDisagree(item.name, wideFileTitle(path) ?? fileTitle)) {
            reasons.push('title');
        }

        if (reasons.length === 0) continue;

        const advisory = special
            ? 'special'
            : numberingOff || fileTitle === undefined
              ? undefined
              : seasonHas(item, fileTitleParts(path))
                ? 'shifted'
                : inDifferentLanguages(item.name, fileTitle)
                  ? 'language'
                  : undefined;

        out.push({
            id: item.id,
            path,
            serverTitle: item.name,
            ...(item.season === undefined ? {} : { serverSeason: item.season }),
            ...(item.episode === undefined ? {} : { serverEpisode: item.episode }),
            ...(fileSeason === undefined ? {} : { fileSeason }),
            ...(fileEpisode === undefined ? {} : { fileEpisode }),
            ...(fileTitle === undefined ? {} : { fileTitle }),
            reasons,
            ...(lockedFor(item, reasons) ? { locked: true } : {}),
            ...(advisory === undefined ? {} : { advisory })
        });
    }

    return out;
}
