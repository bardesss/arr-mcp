import type { McpServer } from '@modelcontextprotocol/server';
import { MEDIA_SERVER_NAMES, type MediaServerId } from '../config/schema.ts';
import {
    findMismatches,
    findMovieMismatches,
    movieRemedy,
    pinnedToProvider,
    summariseSeries,
    type ManagedFolder,
    type Remedy
} from '../core/episodeMismatch.ts';
import { fenceText } from '../core/fence.ts';
import { TtlCache } from '../core/cache.ts';
import { isOutage } from '../core/errors.ts';
import { mapLimit } from '../core/gather.ts';
import { deadline, TIMED_OUT } from '../core/timeout.ts';
import type { IndexInput } from '../core/resolver.ts';
import { logger } from '../core/logger.ts';
import type { IdentityResolver } from '../core/identity.ts';
import type { PermissionSource } from '../core/permissions.ts';
import { unfenced } from '../core/titleMatch.ts';
import { DetailSchema, LimitSchema, OffsetSchema, PagedOutputSchema, READ_ONLY, applyLimit, listText, toolInput, type DetailLevel } from '../core/shape.ts';
import {
    hasMetadataInspect,
    hasMetadataRepair,
    hasUserLibrary,
    type BookMetadataIssueCapable,
    type MetadataInspectCapable,
    type ServiceAdapter,
    type ServiceUser
} from '../services/types.ts';
import { bothIds, byMediaServers, pickMediaServer, serviceInput, withBoth, type MediaServers } from './mediaServers.ts';
import { managedFilms, managedFolders, mergedHow, otherFilmLine, plexRepairAllowed, withLocks } from './fixMetadata.ts';
import type { LibraryLoader } from './library.ts';
import { BOOK_MATCH_THRESHOLD } from '../services/grimmory.ts';

/**
 * The discovery half of `fix_metadata`.
 *
 * `fix_metadata` only ever looks at a series you already suspect, and the
 * expensive lesson from a real library is that you mostly do not know which to
 * suspect: sweeping 101 series turned up two problems nobody had noticed
 * beside the one that prompted the work.
 *
 * Read-only, and deliberately not folded into `get_library`: this costs one
 * episode read per series, which is far too expensive to ride along on a
 * cached list every caller pays for.
 */

type MetadataIssue = {
    service: string;
    /** The media server's item id, what `fix_metadata` acts on. */
    itemId: string;
    /** Which kind of item this row is about. Films have no episode numbering,
     *  so their confident signal is the year instead. */
    kind: 'movie' | 'series' | 'book';
    title: string;
    mismatches: number;
    /**
     * Optional because `detail: "minimal"` drops them, not because they are
     * ever unknown; same contract as `get_subtitles`. `mismatches`, `remedy`
     * and `fix` are the answer and survive every detail level.
     */
    /** How many of the series' episodes had a file to compare at all. */
    compared?: number;
    /** The confident half: the path's own season/episode disagrees. */
    numbering?: number;
    /** The advisory half: the words disagree. */
    titleOnly?: number;
    /** How many mismatching episodes the server had already matched to a
     *  provider episode; the signal that decides `remedy`. */
    pinned?: number;
    /** How many have the disagreeing field locked, which no repair overwrites. */
    locked?: number;
    /** How many carry a neighbouring episode's title, are specials, or are
     *  titled in a different language from the file. */
    shifted?: number;
    specials?: number;
    languages?: number;
    /** A book's own match score (0-100) from its library; only books carry one. */
    matchScore?: number;
    /** Why a book is listed: a low match score, and whether it also has no ISBN or catalogue id. Only books carry one. */
    reason?: string;
    remedy: Remedy;
    /** What to actually run. */
    fix: string;
    examples?: string[];
};

type GetMetadataIssuesResult = {
    items: MetadataIssue[];
    total: number;
    returned: number;
    offset: number;
    truncated: boolean;
    degraded: string[];
    /** How many films, series and books were read, so a small `total` can be read as
     *  "few problems" rather than "few looked at". */
    itemsScanned: number;
    /**
     * Items whose files the server would not name, so nothing about them was
     * compared. Reported apart from both `itemsScanned` and `degraded`: the
     * read succeeded, so the instance is not degraded, but the answer for these
     * is "could not look" rather than "nothing is wrong".
     */
    notComparable?: string[];
    /** How many reads failed outright. `itemsScanned` counts successes only, so
     *  without this the denominator silently shrinks. */
    itemsSkipped?: number;
    /** Series the time budget ran out before, so nothing is claimed about them. */
    notSwept?: number;
};

const FIX: Record<Remedy, string> = {
    refresh_metadata: 'fix_metadata: the server holds nothing of its own here, or matched the wrong thing, and re-identifying re-derives it.',
    rename_files:
        'trigger_scan with action "rename" on the managing Radarr or Sonarr, then trigger_scan on the media server. An episode\'s season and number are stored at scan time, so only the file can change.',
    // Deliberately not an instruction. A title-only disagreement on an item the
    // server already matched could be a wrong match or a correct title in
    // another language, and nothing in the comparison separates those. Naming a
    // fix here would send a destructive write at a coin flip.
    inspect:
        'Look before acting: the file and the server disagree on wording only, and this cannot tell which is right. A title in a different language from the filename is a legitimate disagreement. Compare against the managing Radarr or Sonarr.',
    unlock_fields:
        'The disagreeing field is locked on the item, so neither fix_metadata nor a refresh will change it. If the locked value is wrong, unlock it on the item in the media server, then run fix_metadata.'
};

const FILM_YEAR_INSPECT =
    "Look before acting: Plex already matched this film, and a repair re-matches it to the same id while the Plex Movie agent keeps Plex's own year, so fix_metadata is not expected to change it. Check the year in Radarr and the file name; if Plex matched a different film of the same name, use Fix Match in Plex.";

/**
 * Where the re-identify clears the locks it meets (Emby), fix_metadata checks
 * the locks this read does not all see (a series' own, a lock on a field other
 * than the title) and refuses rather than take them.
 */
const locksRefused = (server: string): string =>
    ` On ${server}, fix_metadata refuses an item with a lock of its own, or with an episode under it locked as a whole: unlock it first.`;

const fixFor = (remedy: Remedy, adapter: ServiceAdapter & MetadataInspectCapable, repairAllowed: boolean): string =>
    remedy === 'refresh_metadata' && adapter.type === 'plex' && !repairAllowed
        ? `${FIX[remedy]} The repair is off on this Plex until services.plex.allow_metadata_repair is set.`
        : remedy === 'unlock_fields'
          ? `${FIX[remedy]} To unlock: ${adapter.unlockHow}.`
          : remedy === 'refresh_metadata' && hasMetadataRepair(adapter) && adapter.identifyClearsLocks === true
            ? `${FIX[remedy]}${locksRefused(MEDIA_SERVER_NAMES[adapter.type as MediaServerId])}`
            : FIX[remedy];

/** Said on the row, because these are the findings a rematch was measured not to fix. */
const advisoryNote = (v: { shifted: number; specials: number; languages: number }): string =>
    (v.shifted === 0
        ? ''
        : ` ${v.shifted} carry the title the server gives another episode in the same season: a different episode order rather than a wrong match, which a rematch did not move on a real library.`) +
    (v.specials === 0 ? '' : ` ${v.specials} are specials (season 0), which sources number differently, so treat those as a hint.`) +
    (v.languages === 0
        ? ''
        : ` ${v.languages} have the filename and the server title in different languages, which a rematch does not change.`);

const project = (issue: MetadataIssue, detail: DetailLevel): MetadataIssue => {
    if (detail === 'full') return issue;
    if (detail === 'standard') {
        const { examples: _e, ...rest } = issue;
        return rest;
    }
    // minimal: which series, how bad, and what to run. `remedy` and `fix` stay
    //; they are the answer, not the detail.
    const { examples: _e, pinned: _p, locked: _l, shifted: _s, specials: _sp, languages: _lg, compared: _c, numbering: _n, titleOnly: _t, ...rest } = issue;
    return rest;
};

const EXAMPLE_LIMIT = 3;

const bookFix = (id: string, allLocked: boolean, reason: string): string =>
    allLocked
        ? `Every metadata field on this book is locked, so a refresh changes nothing. Unlock the fields on the book in Grimmory, then run fix_metadata with id "grimmory:${id}".`
        : `fix_metadata with id "grimmory:${id}" (listed for: ${reason}). Re-fetching its metadata can fill that in.`;

/**
 * One metadata issue as a line. `fix` is carried verbatim because it is the
 * whole point of the row; it names the call that repairs this item, and a
 * reader who only sees the text block would otherwise have the diagnosis and
 * no remedy.
 */
export function metadataIssueLine(issue: MetadataIssue): string {
    const facts = [
        issue.kind,
        `${issue.service}:${issue.itemId}`,
        issue.reason === undefined ? `${issue.mismatches} mismatch(es)` : issue.reason,
        issue.remedy
    ];
    return `${issue.title}: ${facts.join(', ')}; ${issue.fix}`;
}

type Sweep = { issues: MetadataIssue[]; degraded: string[]; scanned: number; skipped: number; notComparable: string[]; notSwept?: number };

/** The books half: one adapter call, and a failure only degrades it by name. */
async function sweepBooks(books: ServiceAdapter & BookMetadataIssueCapable): Promise<Sweep> {
    try {
        const { issues, scanned, skipped } = await books.listBookMetadataIssues(BOOK_MATCH_THRESHOLD);
        return {
            issues: issues.map(b => ({
                service: books.id,
                itemId: b.id,
                kind: 'book' as const,
                title: b.title,
                mismatches: 1,
                ...(b.matchScore === undefined ? {} : { matchScore: b.matchScore }),
                reason: b.reason,
                remedy: b.allLocked ? ('unlock_fields' as const) : ('refresh_metadata' as const),
                fix: bookFix(b.id, b.allLocked, b.reason)
            })),
            degraded: [],
            scanned,
            skipped: skipped ?? 0,
            notComparable: []
        };
    } catch (err) {
        logger.warn({ service: books.id, err }, 'metadata sweep could not read books');
        return { issues: [], degraded: [books.id], scanned: 0, skipped: 0, notComparable: [] };
    }
}

/**
 * Long enough to page through one answer, short enough that a fix made in the
 * media server's own UI shows on the next sweep. A write through this server
 * clears it sooner (see `registerGetMetadataIssues`).
 */
const SWEEP_TTL_MS = 120_000;
const DEGRADED_SWEEP_TTL_MS = 20_000;
/**
 * How long the series half may take. One episode read per series has no end on
 * a big library, and a call that outlives the client's own timeout returns
 * nothing at all; this returns what was compared and counts the rest.
 */
const SWEEP_BUDGET_MS = 45_000;

/** Both halves, merged and sorted worst first, before paging. */
async function sweepAll(
    adapters: readonly ServiceAdapter[],
    identity: IdentityResolver | undefined,
    opts: { user?: string; permissions?: PermissionSource; library?: LibraryLoader; books?: ServiceAdapter & BookMetadataIssueCapable; budgetMs?: number }
): Promise<Sweep> {
    const [media, books] = await Promise.all([sweepMedia(adapters, identity, opts), opts.books === undefined ? undefined : sweepBooks(opts.books)]);
    const issues = [...media.issues, ...(books?.issues ?? [])];
    // Worst first: numbering findings outrank title ones, then sheer count,
    // then the lowest book score. Sorted before projection, where `numbering`
    // is always present.
    issues.sort((a, b) => (b.numbering ?? 0) - (a.numbering ?? 0) || b.mismatches - a.mismatches || (a.matchScore ?? 0) - (b.matchScore ?? 0));
    return {
        issues,
        degraded: [...media.degraded, ...(books?.degraded ?? [])],
        scanned: media.scanned + (books?.scanned ?? 0),
        skipped: media.skipped + (books?.skipped ?? 0),
        notComparable: media.notComparable,
        ...(media.notSwept === undefined ? {} : { notSwept: media.notSwept })
    };
}

export async function buildGetMetadataIssues(
    adapters: readonly ServiceAdapter[],
    identity: IdentityResolver | undefined,
    opts: {
        detail: DetailLevel;
        limit: number;
        offset: number;
        user?: string;
        permissions?: PermissionSource;
        library?: LibraryLoader;
        books?: ServiceAdapter & BookMetadataIssueCapable;
        /** Holds the whole sweep briefly, so paging with `offset` does not repeat it. */
        sweeps?: TtlCache;
        budgetMs?: number;
    }
): Promise<GetMetadataIssuesResult> {
    const run = () => sweepAll(adapters, identity, opts);
    const key = `sweep:${adapters.map(a => a.id).join(',')}:${opts.user ?? ''}:${opts.books?.id ?? ''}`;
    const { issues, degraded, scanned, skipped, notComparable, notSwept } =
        opts.sweeps === undefined
            ? await run()
            : await opts.sweeps.get(key, SWEEP_TTL_MS, run, s => (s.degraded.length === 0 && s.notSwept === undefined ? SWEEP_TTL_MS : DEGRADED_SWEEP_TTL_MS));

    const paged = applyLimit(issues, opts.limit, opts.offset);
    return {
        ...paged,
        items: paged.items.map(i => project(i, opts.detail)),
        degraded,
        itemsScanned: scanned,
        ...(skipped === 0 ? {} : { itemsSkipped: skipped }),
        ...(notComparable.length === 0 ? {} : { notComparable }),
        ...(notSwept === undefined ? {} : { notSwept })
    };
}

const SERIES_CONCURRENCY = 4;

type SeriesResult =
    | { kind: 'issue'; issue: MetadataIssue }
    | { kind: 'notComparable'; title: string }
    | { kind: 'clean' }
    | { kind: 'skipped' }
    | { kind: 'notSwept' };

async function sweepMedia(
    adapters: readonly ServiceAdapter[],
    identity: IdentityResolver | undefined,
    opts: { user?: string; permissions?: PermissionSource; library?: LibraryLoader; budgetMs?: number }
): Promise<Sweep> {
    const adapter = adapters.find(a => hasMetadataInspect(a) && hasUserLibrary(a));

    if (adapter === undefined || !hasMetadataInspect(adapter) || !hasUserLibrary(adapter) || identity === undefined) {
        // Not an error: no media server is a configuration, not a failure, and
        // `degraded` is for things that were asked and did not answer.
        return { issues: [], degraded: [], scanned: 0, skipped: 0, notComparable: [] };
    }

    // A server that is down degrades this half by name, so the book findings
    // still arrive and the summary says nothing was compared. A refusal or a
    // user that matches nobody is config, and stays an error.
    let viewer: ServiceUser;
    let library: readonly IndexInput[];
    try {
        viewer = await identity.resolve(opts.user);
        // The loader already holds this server's rows when it read them itself, so
        // a sweep that follows a get_library call does not list the library twice.
        const snapshot = opts.library === undefined ? undefined : await opts.library.load(opts.user).catch(() => undefined);
        library = snapshot?.playbackFrom === adapter.id && snapshot.playbackRows !== undefined ? snapshot.playbackRows : await adapter.listUserLibrary(viewer);
    } catch (err) {
        if (!isOutage(err)) throw err;
        logger.warn({ service: adapter.id, err }, 'metadata sweep could not read the library');
        return { issues: [], degraded: [adapter.id], scanned: 0, skipped: 0, notComparable: [] };
    }
    const repairAllowed = opts.permissions !== undefined && plexRepairAllowed(opts.permissions);
    const series = library.filter(i => i.kind === 'series' && i.playback?.itemId !== undefined);

    const issues: MetadataIssue[] = [];
    const degraded: string[] = [];
    const notComparable: string[] = [];
    let scanned = 0;
    let skipped = 0;
    // Read once, and only when a series is flagged.
    let folders: Promise<ManagedFolder[]> | undefined;
    const sonarrFolders = (): Promise<ManagedFolder[]> =>
        (folders ??= opts.library === undefined ? Promise.resolve([]) : managedFolders(opts.library));

    // Films first, and in one request: they need no per-title read, so the
    // whole film half of the library costs what a single series costs.
    try {
        const read = await adapter.readMovieMetadata(viewer);
        scanned += read.length;
        const films = opts.library === undefined ? [] : await managedFilms(opts.library);
        const { rows: movies, mismatches } = await withLocks(adapter, read, rows => findMovieMismatches(rows, films));
        for (const mismatch of mismatches) {
            const record = movies.find(m => m.id === mismatch.id);
            const pinned = record !== undefined && pinnedToProvider(record) ? 1 : 0;
            const lockedCount = mismatch.locked === true ? 1 : 0;
            // The confident half for a film: another year, or another film in Radarr.
            const confident = mismatch.reasons.includes('year') || mismatch.reasons.includes('id');
            const otherLine = otherFilmLine(mismatch, MEDIA_SERVER_NAMES[adapter.type as MediaServerId]);
            const remedy = movieRemedy(mismatch.reasons, pinned === 1, lockedCount === 1, { keepsOwnYear: adapter.type === 'plex' });

            issues.push({
                service: adapter.id,
                itemId: mismatch.id,
                kind: 'movie',
                title: mismatch.serverTitle,
                compared: 1,
                mismatches: 1,
                numbering: confident ? 1 : 0,
                titleOnly: confident ? 0 : 1,
                pinned,
                locked: lockedCount,
                remedy,
                fix:
                    remedy === 'inspect' && mismatch.reasons.includes('year')
                        ? FILM_YEAR_INSPECT
                        : `${otherLine === undefined ? '' : `${otherLine}. `}${fixFor(remedy, adapter, repairAllowed)}`,
                examples: [
                    fenceText(
                        `${unfenced(mismatch.path).split(/[/\\]/).at(-1) ?? ''} → ${unfenced(mismatch.serverTitle)}${mismatch.serverYear === undefined ? '' : ` (${mismatch.serverYear})`}`,
                        // The line is a filename and a title together, so the
                        // label names the pair rather than claiming it is a path.
                        { service: adapter.id, field: 'Path/Name' }
                    )
                ]
            });
        }
    } catch (err) {
        logger.warn({ service: adapter.id, err }, 'metadata sweep could not read films');
        if (!degraded.includes(adapter.id)) degraded.push(adapter.id);
    }

    const inspectSeries = async (item: IndexInput): Promise<SeriesResult> => {
        const itemId = item.playback?.itemId;
        if (itemId === undefined) return { kind: 'clean' };
        try {
            const listed = await adapter.readEpisodeMetadata(viewer, itemId);

            // "Could not look" is not "looked and found nothing". A series whose
            // episodes came back with no file paths compared nothing, and
            // counting it as scanned-and-clean is how a sweep of a library the
            // token cannot see file paths for answers "0 items disagree".
            // fix_metadata already refuses this exact state as an error; the two
            // must not contradict each other about the same input.
            if (listed.length > 0 && listed.every(e => e.path === undefined || e.path.trim() === '')) {
                return { kind: 'notComparable', title: item.title };
            }

            const { rows: episodes, mismatches } = await withLocks(adapter, listed, findMismatches);
            if (mismatches.length === 0) return { kind: 'clean' };
            const verdict = summariseSeries(episodes, await sonarrFolders());
            if (verdict === undefined) return { kind: 'clean' };

            const examples = findMismatches(episodes)
                .slice(0, EXAMPLE_LIMIT)
                .map(m => `${unfenced(m.path).split(/[/\\]/).at(-1) ?? ''} → ${unfenced(m.serverTitle)}`);

            const issue: MetadataIssue = {
                service: adapter.id,
                itemId,
                kind: 'series',
                title: item.title,
                compared: verdict.compared,
                mismatches: verdict.mismatches,
                numbering: verdict.numbering,
                titleOnly: verdict.titleOnly,
                pinned: verdict.pinned,
                locked: verdict.locked,
                shifted: verdict.shifted,
                languages: verdict.languages,
                specials: verdict.specials,
                remedy: verdict.remedy,
                fix:
                    verdict.mergedFrom === undefined
                        ? fixFor(verdict.remedy, adapter, repairAllowed) + advisoryNote(verdict)
                        : `Look before acting: ${mergedHow(adapter, verdict.mergedFrom)}`,
                // Re-fenced after the basename split, for the reason
                // fixMetadata's own formatter documents: the closing marker
                // contains a slash, so splitting a fenced path on separators
                // returns the tail of the marker instead of the filename.
                examples: examples.map(e => fenceText(e, { service: adapter.id, field: 'Path/Name' }))
            };
            return { kind: 'issue', issue };
        } catch (err) {
            // One unreadable series must not turn a useful sweep into an
            // error. Named rather than swallowed, so a short list is legible.
            logger.warn({ service: adapter.id, itemId, err }, 'metadata sweep skipped a series');
            return { kind: 'skipped' };
        }
    };

    const budget = deadline(opts.budgetMs ?? SWEEP_BUDGET_MS);
    const results = await mapLimit(series, SERIES_CONCURRENCY, async (item): Promise<SeriesResult> => {
        // Once the budget is spent a read could only be thrown away, so it is not started.
        if (budget.expired()) return { kind: 'notSwept' };
        const result = await budget.race(inspectSeries(item));
        return result === TIMED_OUT ? { kind: 'notSwept' } : result;
    });
    budget.clear();

    let notSwept = 0;

    for (const result of results) {
        if (result.kind === 'skipped') {
            skipped += 1;
            if (!degraded.includes(adapter.id)) degraded.push(adapter.id);
            continue;
        }
        if (result.kind === 'notComparable') {
            notComparable.push(result.title);
            continue;
        }
        if (result.kind === 'notSwept') {
            notSwept += 1;
            continue;
        }
        scanned += 1;
        if (result.kind === 'issue') issues.push(result.issue);
    }

    return { issues, degraded, scanned, skipped, notComparable, ...(notSwept === 0 ? {} : { notSwept }) };
}

const getMetadataIssuesInput = byMediaServers(ids =>
    toolInput({ detail: DetailSchema, limit: LimitSchema, offset: OffsetSchema, ...serviceInput(ids) })
);

export function registerGetMetadataIssues(
    server: McpServer,
    servers: MediaServers,
    permissions?: PermissionSource,
    library?: LibraryLoader,
    books?: ServiceAdapter & BookMetadataIssueCapable
): void {
    // A landed write (fix_metadata among them) clears it with the library cache.
    const sweeps = new TtlCache();
    library?.onInvalidate(() => sweeps.clear());
    server.registerTool(
        'get_metadata_issues',
        {
            title: 'Metadata issues',
            annotations: READ_ONLY,
            description:
                'Sweeps the whole media-server library for series whose metadata does not describe the files on disk: the discovery fix_metadata cannot do, since it needs a title. Each row has `numbering` findings (confident), `titleOnly` findings (advisory) and a `remedy`: `refresh_metadata`, `rename_files` (the filename is the outlier, which no refresh fixes) or `unlock_fields`. Pass a row\'s `service:itemId` to fix_metadata as `id`. **Slow**: one call per series. Read-only. [[grimmory: With Grimmory it also lists books whose match score is under 45, as `grimmory:<id>`.]] Titles and paths are fenced as untrusted data. Field reference: arr://docs/get_metadata_issues.' +
                withBoth(bothIds(servers), 'With two media servers configured, `service` picks one; it defaults to the primary.'),
            outputSchema: PagedOutputSchema,
            inputSchema: getMetadataIssuesInput(bothIds(servers))
        },
        async ({ detail, limit, offset, service }) => {
            const chosen = pickMediaServer(servers, service);
            const result = await buildGetMetadataIssues(chosen === undefined ? [] : [chosen.adapter], chosen?.identity, { detail, limit, offset, sweeps, ...(permissions === undefined ? {} : { permissions }), ...(library === undefined ? {} : { library }), ...(books === undefined ? {} : { books }) });

            return { content: [{ type: 'text', text: listText(metadataIssuesSummary(result), result.items, metadataIssueLine) }], structuredContent: result };
        }
    );
}

/** The line above the rows: what was compared, what disagrees, and what could not be read. */
export function metadataIssuesSummary(result: GetMetadataIssuesResult): string {
    if (result.itemsScanned === 0 && result.notSwept === undefined) return 'No media server library could be read, so nothing was compared. This is not a clean result.';
    const rename = result.items.filter(i => i.remedy === 'rename_files').length;
    const look = result.items.filter(i => i.remedy === 'inspect').length;
    const skipped = result.itemsSkipped ?? 0;
    return (
        `${result.total} of ${result.itemsScanned} items have metadata that disagrees with their files` +
        (result.total === 0
            ? '.'
            : `; ${rename} ${rename === 1 ? 'needs' : 'need'} a rename rather than a metadata refresh` +
              (look === 0 ? '.' : `, and ${look} ${look === 1 ? 'needs' : 'need'} a look because this cannot tell which side is wrong.`)) +
        // A skip with nothing degraded is a lone book (or series) that could not
        // be read; it still shrinks the count, so it is said here too.
        // A whole half that failed (the server down, or its films) skips no
        // single item, and "0 could not be read" would say nothing was lost.
        (result.degraded.length > 0
            ? skipped > 0
                ? ` ${skipped} could not be read at all (${result.degraded.join(', ')}), so the count above is out of fewer than the library holds.`
                : ` ${result.degraded.join(', ')} could not be read in full, so the count above is out of fewer than the library holds.`
            : skipped > 0
              ? ` ${skipped} could not be read, so the count above is out of fewer than the library holds.`
              : '') +
        // Said out loud, because it is the difference between a
        // quiet library and one nothing could be compared in.
        (result.notComparable === undefined ? '' : ` ${result.notComparable.length} series had no file paths to compare, so nothing is claimed about them.`) +
        (result.notSwept === undefined
            ? ''
            : ` ${result.notSwept} series were not swept within the ${SWEEP_BUDGET_MS / 1000} s time budget, so nothing is claimed about them.`)
    );
}
