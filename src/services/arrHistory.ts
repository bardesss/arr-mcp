import { ServiceError } from '../core/errors.ts';
import { sanitizeGuid, fencer } from '../core/fence.ts';
import type { ServiceHttp } from '../core/http.ts';
import { instantOf, isoInstant, newestFirst } from '../core/instant.ts';
import { logger } from '../core/logger.ts';
import { scrubUrls } from '../core/pastedUrl.ts';
import type { ArrKind } from '../core/resolver.ts';
import { readCustomFormats, readCustomFormatScore, type RawCustomFormatRef } from './arrMediaInfo.ts';
import { ARR_PAGE_SIZE, pageIsNewestFirst, pageSizeFor, readArrPages, readTotal, type ArrRead } from './arrPaging.ts';
import { mediaIdOf, mediaIdsParam, type ArrHistoryScope } from './arrRecord.ts';
import type { components as LidarrSchemas } from './generated/lidarr.ts';
import type { components as RadarrSchemas } from './generated/radarr.ts';
import type { components as SonarrSchemas } from './generated/sonarr.ts';
import type { components as WhisparrSchemas } from './generated/whisparr.ts';
import type { HistoryEntry, HistoryEventType, HistoryFailLookup, HistoryQuery, RedownloadFailedConfig, Window } from './types.ts';

/**
 * Radarr and Sonarr share one history vocabulary almost entirely: both spell
 * a grab `grabbed` and an import `downloadFolderImported`, with one
 * exception: deletion. Radarr says `movieFileDeleted`, Sonarr says
 * `episodeFileDeleted`. One vocabulary here regardless; the upstream string
 * survives as `rawEvent` so nothing is hidden, and an event this map does not
 * yet know becomes `unknown` rather than being dropped.
 *
 * Confirmed against a live capture: Radarr showed `grabbed`,
 * `downloadFolderImported`, `movieFileDeleted` and `downloadFailed`; Sonarr
 * showed `grabbed`, `downloadFolderImported` and `episodeFileDeleted`.
 * `episodeFileImported`/`movieFileImported`/renamed/ignored were never
 * observed live but are kept as defensive entries: the generated spec
 * types `eventType` as a bare string, so an older or newer build could still
 * send them.
 *
 * Lidarr names its own (`EntityHistoryEventType`, read from Lidarr 3.1.0):
 * three imports: `artistFolderImported`, `trackFileImported` and
 * `downloadImported`, and `albumImportIncomplete` beside `downloadFailed`, a
 * download that arrived but could not all be imported. `trackFileRetagged`,
 * a file whose embedded tags Lidarr rewrote, is `retagged`.
 */
const EVENT: Record<string, HistoryEventType> = {
    grabbed: 'grabbed',
    downloadFolderImported: 'imported',
    episodeFileImported: 'imported',
    movieFileImported: 'imported',
    artistFolderImported: 'imported',
    trackFileImported: 'imported',
    downloadImported: 'imported',
    downloadFailed: 'failed',
    albumImportIncomplete: 'failed',
    movieFileDeleted: 'deleted',
    episodeFileDeleted: 'deleted',
    trackFileDeleted: 'deleted',
    episodeFileRenamed: 'renamed',
    movieFileRenamed: 'renamed',
    trackFileRenamed: 'renamed',
    trackFileRetagged: 'retagged',
    downloadIgnored: 'ignored'
};

type RawHistoryQuality = {
    id?: number;
    name?: string | null;
    source?: string | null;
    resolution?: number | null;
    modifier?: string | null;
};

type RawHistory = {
    id?: number;
    eventType?: string | null;
    date?: string | null;
    sourceTitle?: string | null;
    movieId?: number | null;
    seriesId?: number | null;
    /** Lidarr only. */
    artistId?: number | null;
    /** Lidarr only. */
    albumId?: number | null;
    episodeId?: number | null;
    downloadId?: string | null;
    quality?: { quality?: RawHistoryQuality | null } | null;
    customFormats?: RawCustomFormatRef[] | null;
    customFormatScore?: number | null;
    data?: Record<string, string | number | null | undefined> | null;
};

type _CheckHistoryResource = [
    RadarrSchemas['schemas']['HistoryResource'],
    SonarrSchemas['schemas']['HistoryResource'],
    WhisparrSchemas['schemas']['HistoryResource'],
    LidarrSchemas['schemas']['HistoryResource']
] extends RawHistory[]
    ? true
    : never;
const _checkHistoryResource: _CheckHistoryResource = true;
void _checkHistoryResource;

const isRawHistory = (r: unknown): r is RawHistory => typeof r === 'object' && r !== null;

const HISTORY_SORT = 'sortKey=date&sortDirection=descending';

/**
 * The `eventType` query value for each type, so the service filters before it
 * pages. Integers, because that is what `/api/v3/history` binds, and the two
 * differ from `deleted` on. Read from `EpisodeHistory.cs` (Sonarr 4.0.0 and
 * 4.0.19) and `History.cs` (Radarr 4.0.0 and 6.4.4).
 *
 * One value per type, because Sonarr 4.0.0 binds a single `int? eventType`.
 * `unknown` has none and is filtered here instead. Any other type with no
 * code for a service, such as `subtitle`, the other services' types, or
 * `retagged` on Radarr, Sonarr and Whisparr, is one none of that service's
 * rows maps to, so it is answered without a read: filtering locally would
 * read the whole history, which a live Sonarr capture put at 12,614 records,
 * to find nothing.
 *
 * Lidarr is the exception: it binds `int[] eventType` (`HistoryController`,
 * Lidarr 3.1.0) and spreads one type over several codes, so it is sent every
 * code for the type. `EntityHistory.cs`: ArtistFolderImported 2,
 * TrackFileImported 3 and DownloadImported 8 are imports; DownloadFailed 4
 * and AlbumImportIncomplete 7 are failures; TrackFileRetagged is 9 and
 * DownloadIgnored 10.
 */
const EVENT_CODE: Record<ArrKind, Partial<Record<HistoryEventType, number | readonly number[]>>> = {
    movie: { grabbed: 1, imported: 3, failed: 4, deleted: 6, renamed: 8, ignored: 9 },
    series: { grabbed: 1, imported: 3, failed: 4, deleted: 5, renamed: 6, ignored: 7 },
    artist: { grabbed: 1, imported: [2, 3, 8], failed: [4, 7], deleted: 5, renamed: 6, retagged: 9, ignored: 10 }
};

/**
 * The newest rows first, filtered to `eventType` and `since`. With `want`, and
 * no `since`, it stops once it has that many and takes `total` from the
 * service (#293) rather than reading the whole history to count it.
 *
 * `scope` says how an `id` reaches the service: see `ArrHistoryScope`.
 */
export async function readArrHistory(
    http: ServiceHttp,
    service: string,
    kind: ArrKind,
    opts: HistoryQuery,
    scope: ArrHistoryScope = 'ids'
): Promise<Window<HistoryEntry>> {
    const code = opts.eventType === undefined ? undefined : EVENT_CODE[kind][opts.eventType];
    if (opts.eventType !== undefined && opts.eventType !== 'unknown' && code === undefined) return { items: [], total: 0 };
    if (opts.id !== undefined && scope === 'seriesEndpoint') return readSeriesHistory(http, service, kind, opts, opts.id);
    const local = opts.id !== undefined && scope === 'local';
    let pages = await readHistoryPages(http, service, kind, opts, code, local);
    // Radarr 4 filters history through `filterKey`/`filterValue` and ignores a
    // bare `eventType`, so a filter sent upstream is checked, not trusted.
    let sent = code;
    if (code !== undefined && pages.entries.some(e => e.event !== opts.eventType)) {
        sent = undefined;
        pages = await readHistoryPages(http, service, kind, opts, undefined, local);
    }
    // Radarr binds `movieIds` from 5.2 on and drops it before, answering every
    // film's rows. The caller says so by version (`local`); when the version
    // was not read, a foreign row still gives it away.
    const foreign = (e: HistoryEntry): boolean => opts.id !== undefined && e.mediaId !== undefined && e.mediaId !== opts.id;
    if (!local && pages.entries.some(foreign)) pages = await readHistoryPages(http, service, kind, opts, sent, true);

    const items = pages.entries.filter(e => (opts.eventType === undefined || e.event === opts.eventType) && !foreign(e));
    // Exact when the walk reached the end, an upper bound when a locally
    // filtered walk stopped early.
    const total = pages.windowed ? readTotal(pages.read, items.length) : items.length;
    const stoppedEarly = pages.read.totalRecords !== undefined && pages.read.records.length < pages.read.totalRecords;
    return { items, total, ...(pages.windowed && pages.filteredHere && stoppedEarly ? { atMost: true as const } : {}) };
}

/**
 * One series' history through `/history/series?seriesId=`, for Whisparr, whose
 * `/history` binds no `seriesIds` (its spec) and so would answer every site's
 * rows. That endpoint is a bare `HistoryResource[]` with no paging or sort,
 * so the whole list comes back in one read and is sorted, then filtered here.
 */
async function readSeriesHistory(
    http: ServiceHttp,
    service: string,
    kind: ArrKind,
    opts: HistoryQuery,
    id: string
): Promise<Window<HistoryEntry>> {
    const records = await http.get<RawHistory[]>(`${http.apiRoot}/history/series?seriesId=${encodeURIComponent(id)}`);
    const since = opts.since === undefined ? undefined : instantOf(opts.since);
    const items = toEntries(Array.isArray(records) ? records : [], service, kind, since)
        .filter(e => opts.eventType === undefined || e.event === opts.eventType)
        .sort(newestFirst);
    return { items, total: items.length };
}

async function readHistoryPages(
    http: ServiceHttp,
    service: string,
    kind: ArrKind,
    opts: HistoryQuery,
    code: number | readonly number[] | undefined,
    idHere: boolean
): Promise<{ entries: HistoryEntry[]; read: ArrRead<unknown>; windowed: boolean; filteredHere: boolean }> {
    // Confirmed live: /api/v3/history/movie?movieId=<id> answers a bare
    // HistoryResource[], not the {records, totalRecords} envelope pageArr
    // expects, so a scoped read through it always looked empty. The paged
    // /api/v3/history endpoint takes the same movieIds/seriesIds filter and
    // answers the real envelope, so scoping happens there instead. Lidarr's
    // takes `artistIds`, applied server-side on 2.1.3 (the version floor).
    const scoped = mediaIdsParam(kind);

    // Explicit, not assumed: the early exit below only works if the service
    // is actually sorted newest first, and a live capture showing that order
    // by default is not the same as asking for it.
    const query = [
        ...(opts.id === undefined || idHere ? [] : [`${scoped}=${encodeURIComponent(opts.id)}`]),
        ...(code === undefined ? [] : [code].flat().map(c => `eventType=${c}`)),
        HISTORY_SORT
    ].join('&');

    // A `since` read has to reach its boundary to count what is in range, so
    // only a read without one can stop at `want`.
    const since = opts.since === undefined ? undefined : instantOf(opts.since);
    const want = since === undefined ? opts.want : undefined;
    // The filter only happens here when no code was sent upstream. A sparse
    // type over an unfiltered list needs whole pages, and the walk stops on
    // the rows that match, not the rows read.
    const eventHere = opts.eventType !== undefined && code === undefined;
    const filterHere = eventHere || idHere;
    const id = idHere ? opts.id : undefined;
    let matched = 0;

    const read = await readArrPages<RawHistory>(http, `${http.apiRoot}/history`, query, {
        ...(want === undefined ? {} : { pageSize: filterHere ? ARR_PAGE_SIZE : pageSizeFor(want) }),
        stopWhen: (page, kept) => {
            if (filterHere) {
                matched += page.filter(
                    r =>
                        isRawHistory(r) &&
                        typeof r.id === 'number' &&
                        (!eventHere || (EVENT[r.eventType ?? ''] ?? 'unknown') === opts.eventType) &&
                        (id === undefined || String(mediaIdOf(r, kind) ?? id) === id)
                ).length;
            }
            // Trust an early exit only when this page is actually newest-first.
            if (!pageIsNewestFirst(page.map(r => (typeof r?.date === 'string' ? { date: r.date } : {})))) return false;
            // Once a page's oldest record predates `since`, every later page
            // does too. A live Sonarr capture held 12,614 records. Compared as
            // instants: `.000Z` and `+00:00` spellings do not sort as strings.
            const oldestDate = page[page.length - 1]?.date;
            if (since !== undefined) return instantOf(oldestDate ?? undefined) < since;
            if (want === undefined) return false;
            return filterHere ? matched >= want : kept >= want;
        }
    });
    const entries = toEntries(read.records, service, kind, since);
    return { entries, read, windowed: want !== undefined, filteredHere: filterHere };
}

function readQualityInfo(q: RawHistoryQuality | null | undefined): HistoryEntry['qualityInfo'] {
    if (q === null || q === undefined) return undefined;
    const id = typeof q.id === 'number' ? q.id : undefined;
    const name = typeof q.name === 'string' && q.name !== '' ? q.name : undefined;
    const source = typeof q.source === 'string' && q.source !== '' ? q.source : undefined;
    const resolution = typeof q.resolution === 'number' ? q.resolution : undefined;
    const modifier = typeof q.modifier === 'string' && q.modifier !== '' ? q.modifier : undefined;
    if (id === undefined && name === undefined && source === undefined && resolution === undefined && modifier === undefined) {
        return undefined;
    }
    return {
        ...(id === undefined ? {} : { id }),
        ...(name === undefined ? {} : { name }),
        ...(source === undefined ? {} : { source }),
        ...(resolution === undefined ? {} : { resolution }),
        ...(modifier === undefined ? {} : { modifier })
    };
}

function dataString(data: RawHistory['data'], key: string): string | undefined {
    const val = data?.[key];
    return typeof val === 'string' ? val : undefined;
}

function dataNumber(data: RawHistory['data'], key: string): number | undefined {
    const val = data?.[key];
    return typeof val === 'number' ? val : undefined;
}

function toEntries(records: readonly RawHistory[], service: string, kind: ArrKind, since: number | undefined): HistoryEntry[] {
    const fence = fencer(service);
    return records
        .filter((r): r is RawHistory & { id: number } => isRawHistory(r) && typeof r.id === 'number')
        .map(r => {
            const raw = r.eventType ?? '';
            const mediaId = mediaIdOf(r, kind);
            const reason = dataString(r.data, 'reason') ?? dataString(r.data, 'message');
            const date = typeof r.date === 'string' ? r.date : undefined;
            const dlId = downloadIdOf(r);
            const indexer = dataString(r.data, 'indexer');
            const guid = dataString(r.data, 'guid');
            const indexerId = dataNumber(r.data, 'indexerId');
            const qualityInfo = readQualityInfo(r.quality?.quality);
            const qualityName = qualityInfo?.name;
            const customFormats = readCustomFormats(r.customFormats, service);
            const customFormatScore = readCustomFormatScore(r.customFormatScore);
            return {
                service,
                id: String(r.id),
                at: isoInstant(date) ?? date ?? '',
                event: EVENT[raw] ?? 'unknown',
                rawEvent: raw,
                title: fence(scrubUrls(r.sourceTitle ?? ''), 'sourceTitle'),
                ...(mediaId === undefined ? {} : { mediaId: String(mediaId) }),
                ...(dlId === undefined ? {} : { downloadId: dlId.toLowerCase() }),
                ...(typeof r.episodeId === 'number' ? { episodeId: String(r.episodeId) } : {}),
                ...(indexer === undefined ? {} : { indexer: fence(indexer, 'indexer') }),
                ...(qualityName === undefined ? {} : { quality: qualityName }),
                ...(customFormats === undefined ? {} : { customFormats }),
                ...(customFormatScore === undefined ? {} : { customFormatScore }),
                ...(qualityInfo === undefined ? {} : { qualityInfo }),
                ...(reason === undefined ? {} : { reason: fence(reason, 'reason') }),
                // Not fenced: an opaque id pair a later release-grab tool needs
                // verbatim, not prose reaching model context. Still an
                // indexer-chosen string, so it is stripped of the same
                // dangerous code points fenced text is.
                ...(guid === undefined ? {} : { guid: sanitizeGuid(guid) }),
                ...(indexerId === undefined ? {} : { indexerId })
            };
        })
        // Filtered here rather than upstream: neither service takes a date
        // range on this endpoint. `stopWhen` above only ends the *paging*
        // early: the page holding the boundary still has older records on
        // it, and this is what drops them.
        .filter(e => since === undefined || instantOf(e.at) >= since);
}

/**
 * Maximum pages scanned when locating a single history record by id (5,000 rows).
 * None of Radarr, Sonarr, Whisparr or Lidarr exposes `GET /history/{id}`, so
 * lookup pages newest-first and stops as soon as the id appears. Bounding the
 * scan keeps a mistyped id from walking tens of thousands of records while
 * reporting honestly when the cap was hit.
 */
export const MAX_HISTORY_LOOKUP_PAGES = 25;

const INT32_MAX = 2_147_483_647;

function arrHistoryId(service: string, value: string): number {
    if (!/^[1-9]\d*$/.test(value)) {
        throw new ServiceError('InvalidRequest', service, `"${value}" is not a ${service} history id`, {
            remedy: `${service} history ids are positive integers. Take one from \`id\` on a get_history row.`
        });
    }
    const id = Number(value);
    if (!Number.isSafeInteger(id) || id > INT32_MAX) {
        throw new ServiceError('InvalidRequest', service, `"${value}" is not a ${service} history id`, {
            remedy: `${service} history ids are positive integers. Take one from \`id\` on a get_history row.`
        });
    }
    return id;
}

const downloadIdOf = (r: RawHistory): string | undefined =>
    typeof r.downloadId === 'string' && r.downloadId.trim() !== '' ? r.downloadId : undefined;

const sameDownloadId = (r: RawHistory, targetLower: string): boolean => {
    const raw = downloadIdOf(r);
    return raw !== undefined && raw.toLowerCase() === targetLower;
};

type DownloadScanResult =
    | { ok: true; records: RawHistory[] }
    | { ok: false; reason: 'unfiltered' | 'incomplete'; searched: number; total?: number };

/**
 * Reads every history row matching `rawDownloadId` and verifies that the
 * upstream service actually filtered by `downloadId` and returned a complete,
 * consistent page set (array `records`, valid unique numeric ids within and
 * across pages, consistent `totalRecords`, no page-cap truncation, no
 * premature empty page, no missing total on a full page).
 */
async function readDownloadHistory(http: ServiceHttp, rawDownloadId: string): Promise<DownloadScanResult> {
    const wantLower = rawDownloadId.toLowerCase();
    const records: RawHistory[] = [];
    const seenIds = new Set<number>();
    let expectedTotal: number | undefined;

    for (let page = 1; page <= MAX_HISTORY_LOOKUP_PAGES; page++) {
        const body = await http.get<{ records?: unknown; totalRecords?: unknown }>(
            `${http.apiRoot}/history?page=${page}&pageSize=${ARR_PAGE_SIZE}&downloadId=${encodeURIComponent(rawDownloadId)}&${HISTORY_SORT}`
        );
        const total = typeof body?.totalRecords === 'number' ? body.totalRecords : undefined;
        if (total !== undefined) {
            if (expectedTotal !== undefined && total !== expectedTotal) {
                return { ok: false, reason: 'incomplete', searched: records.length, total };
            }
            expectedTotal = total;
        }
        if (!Array.isArray(body?.records)) {
            return {
                ok: false,
                reason: 'incomplete',
                searched: records.length,
                ...(expectedTotal === undefined ? {} : { total: expectedTotal })
            };
        }
        const rawGot = body.records as unknown[];
        const got = rawGot.filter(isRawHistory);
        if (got.some(r => !sameDownloadId(r, wantLower))) {
            return { ok: false, reason: 'unfiltered', searched: records.length };
        }
        if (got.length !== rawGot.length) {
            return {
                ok: false,
                reason: 'incomplete',
                searched: records.length,
                ...(expectedTotal === undefined ? {} : { total: expectedTotal })
            };
        }

        for (const r of got) {
            if (typeof r.id !== 'number' || seenIds.has(r.id)) {
                return {
                    ok: false,
                    reason: 'incomplete',
                    searched: records.length,
                    ...(expectedTotal === undefined ? {} : { total: expectedTotal })
                };
            }
            seenIds.add(r.id);
        }
        records.push(...got);

        if (rawGot.length === 0) {
            if (expectedTotal !== undefined && records.length < expectedTotal) {
                return { ok: false, reason: 'incomplete', searched: records.length, total: expectedTotal };
            }
            return { ok: true, records };
        }
        if (expectedTotal === undefined) {
            if (rawGot.length >= ARR_PAGE_SIZE) {
                return { ok: false, reason: 'incomplete', searched: records.length };
            }
            return { ok: true, records };
        }
        if (records.length >= expectedTotal) {
            if (records.length !== expectedTotal) {
                return { ok: false, reason: 'incomplete', searched: records.length, total: expectedTotal };
            }
            return { ok: true, records };
        }
        if (page >= MAX_HISTORY_LOOKUP_PAGES) {
            return { ok: false, reason: 'incomplete', searched: records.length, total: expectedTotal };
        }
    }

    return { ok: true, records };
}

/**
 * Resolves a history event id into the `grabbed` event that
 * `mark_history_failed` posts to `/history/failed/{id}`, and collects every
 * `grabbed` row sharing the same `downloadId` so the preview can disclose pack
 * scope (e.g. multi-episode or multi-album grabs).
 *
 * When the caller passes an `imported` row (such as `downloadFolderImported`),
 * this requires a complete `downloadId`-filtered scan and matches media id,
 * episode/album id (when present), and timestamp order before resolving.
 */
export async function findArrHistoryForFail(
    http: ServiceHttp,
    service: string,
    kind: ArrKind,
    id: string
): Promise<HistoryFailLookup> {
    const numeric = arrHistoryId(service, id);
    let pagesRead = 0;
    const read = await readArrPages<RawHistory>(http, `${http.apiRoot}/history`, HISTORY_SORT, {
        stopWhen: page => {
            pagesRead += 1;
            return page.some(r => isRawHistory(r) && r.id === numeric) || pagesRead >= MAX_HISTORY_LOOKUP_PAGES;
        }
    });
    const raw = read.records.find(r => isRawHistory(r) && r.id === numeric);
    if (raw === undefined) {
        const uniqueSeen = new Set(
            read.records.filter(isRawHistory).map(r => r.id).filter((n): n is number => typeof n === 'number')
        ).size;
        const incomplete =
            (read.totalRecords !== undefined && uniqueSeen < read.totalRecords) ||
            (read.totalRecords === undefined && read.records.length >= ARR_PAGE_SIZE);
        if (incomplete) {
            return { found: false, searched: uniqueSeen, ...(read.totalRecords === undefined ? {} : { total: read.totalRecords }) };
        }
        return { found: false };
    }

    const requested = toEntries([raw], service, kind, undefined)[0]!;
    const rawDownloadId = downloadIdOf(raw);

    if (raw.eventType === 'grabbed') {
        if (rawDownloadId === undefined) {
            return {
                found: true,
                status: 'ready',
                requested,
                grab: requested,
                alreadyFailed: false,
                affectedGrabIds: [requested.id],
                packScopeUnknown: false
            };
        }
        const wantLower = rawDownloadId.toLowerCase();
        let scan: DownloadScanResult;
        try {
            scan = await readDownloadHistory(http, rawDownloadId);
        } catch (err) {
            logger.warn(
                {
                    service,
                    kind: err instanceof ServiceError ? err.kind : 'Error',
                    ...(err instanceof ServiceError && err.status !== undefined ? { status: err.status } : {})
                },
                'could not read downloadId history for direct grabbed event'
            );
            scan = { ok: false, reason: 'incomplete', searched: 0 };
        }
        const observedGrabIds = read.records
            .filter(
                (r): r is RawHistory & { id: number } =>
                    isRawHistory(r) && r.eventType === 'grabbed' && typeof r.id === 'number' && sameDownloadId(r, wantLower)
            )
            .map(r => r.id);
        const scanIds = new Set(
            scan.ok
                ? scan.records
                      .filter((r): r is RawHistory & { id: number } => r.eventType === 'grabbed' && typeof r.id === 'number')
                      .map(r => r.id)
                : []
        );
        const scanMissingObserved = !scan.ok || observedGrabIds.some(id => !scanIds.has(id));
        const alreadyFailed =
            (scan.ok && scan.records.some(r => r.eventType === 'downloadFailed')) ||
            read.records.some(r => isRawHistory(r) && r.eventType === 'downloadFailed' && sameDownloadId(r, wantLower));
        // Radarr's MarkAsFailed(historyId) acts on a single movie, whereas
        // Sonarr, Whisparr and Lidarr gather every grabbed row sharing the
        // downloadId (episodes or albums in a pack).
        const affectedGrabIds =
            kind === 'movie'
                ? [requested.id]
                : [...new Set([requested.id, ...observedGrabIds.map(String), ...[...scanIds].map(String)])].sort(
                      (a, b) => Number(a) - Number(b)
                  );
        return {
            found: true,
            status: 'ready',
            requested,
            grab: requested,
            alreadyFailed,
            affectedGrabIds,
            packScopeUnknown: kind !== 'movie' && scanMissingObserved
        };
    }

    if (requested.event !== 'imported') {
        return { found: true, status: 'not_grabbed', requested };
    }

    if (rawDownloadId === undefined) {
        return { found: true, status: 'no_download_id', requested };
    }

    const wantLower = rawDownloadId.toLowerCase();
    const scan = await readDownloadHistory(http, rawDownloadId);
    if (!scan.ok) {
        if (scan.reason === 'unfiltered') {
            throw new ServiceError(
                'UpstreamError',
                service,
                `${service} did not filter history by downloadId, so the matching grabbed event for history #${requested.id} could not be resolved safely`,
                { remedy: 'Find the `grabbed` row in get_history (with `event_type: "grabbed"`) and pass its `id` directly.' }
            );
        }
        return {
            found: true,
            status: 'incomplete_download_scan',
            requested,
            searched: scan.searched,
            ...(scan.total === undefined ? {} : { total: scan.total })
        };
    }

    const scanIdSet = new Set(scan.records.map(r => r.id));
    const observedForDownload = read.records.filter(
        (r): r is RawHistory & { id: number } => isRawHistory(r) && typeof r.id === 'number' && sameDownloadId(r, wantLower)
    );
    if (observedForDownload.some(r => !scanIdSet.has(r.id))) {
        return {
            found: true,
            status: 'incomplete_download_scan',
            requested,
            searched: scan.records.length
        };
    }

    const alreadyFailed = scan.records.some(r => r.eventType === 'downloadFailed');

    const grabs = scan.records.filter(
        (r): r is RawHistory & { id: number } => r.eventType === 'grabbed' && typeof r.id === 'number'
    );
    if (grabs.length === 0) {
        return { found: true, status: 'no_grab', requested };
    }

    const rawMediaId = mediaIdOf(raw, kind);
    const sameMedia = rawMediaId === undefined ? grabs : grabs.filter(r => mediaIdOf(r, kind) === rawMediaId);
    if (sameMedia.length === 0) {
        return { found: true, status: 'media_mismatch', requested, candidates: toEntries(grabs, service, kind, undefined) };
    }

    let narrowed = sameMedia;
    if (kind === 'series' && typeof raw.episodeId === 'number' && narrowed.some(r => typeof r.episodeId === 'number')) {
        const byEpisode = narrowed.filter(r => r.episodeId === raw.episodeId);
        if (byEpisode.length === 0) {
            return { found: true, status: 'part_mismatch', requested, candidates: toEntries(narrowed, service, kind, undefined) };
        }
        narrowed = byEpisode;
    } else if (kind === 'artist' && typeof raw.albumId === 'number' && narrowed.some(r => typeof r.albumId === 'number')) {
        const byAlbum = narrowed.filter(r => r.albumId === raw.albumId);
        if (byAlbum.length === 0) {
            return { found: true, status: 'part_mismatch', requested, candidates: toEntries(narrowed, service, kind, undefined) };
        }
        narrowed = byAlbum;
    }

    const importInstant = typeof raw.date === 'string' ? Date.parse(raw.date) : Number.NaN;
    if (Number.isFinite(importInstant)) {
        const notAfterImport = narrowed.filter(r => {
            const grabInstant = typeof r.date === 'string' ? Date.parse(r.date) : Number.NaN;
            return !Number.isFinite(grabInstant) || grabInstant <= importInstant;
        });
        if (notAfterImport.length === 0) {
            return { found: true, status: 'grab_after_import', requested, candidates: toEntries(narrowed, service, kind, undefined) };
        }
        narrowed = notAfterImport;
    }

    if (narrowed.length > 1) {
        const titles = new Set(narrowed.map(r => r.sourceTitle ?? ''));
        const mediaIds = new Set(narrowed.map(r => mediaIdOf(r, kind)));
        const guids = new Set(narrowed.map(r => r.data?.guid ?? ''));
        const indexerIds = new Set(narrowed.map(r => r.data?.indexerId ?? null));
        const datesByPart = new Map<number | null, Set<string>>();
        for (const r of narrowed) {
            const part = kind === 'series' ? (r.episodeId ?? null) : kind === 'artist' ? (r.albumId ?? null) : null;
            const date = typeof r.date === 'string' ? (isoInstant(r.date) ?? r.date) : '';
            const set = datesByPart.get(part) ?? new Set<string>();
            set.add(date);
            datesByPart.set(part, set);
        }
        const repeatedPartAtDifferentTimes = [...datesByPart.values()].some(set => set.size > 1);
        // Multiple rows for any part at different times, or rows with different
        // release identity (title, mediaId, guid, indexerId), require an explicit grab id.
        if (titles.size > 1 || mediaIds.size > 1 || guids.size > 1 || indexerIds.size > 1 || repeatedPartAtDifferentTimes) {
            return { found: true, status: 'ambiguous', requested, candidates: toEntries(narrowed, service, kind, undefined) };
        }
    }

    const chosen = toEntries(narrowed, service, kind, undefined).sort((a, b) => newestFirst(a, b) || Number(b.id) - Number(a.id))[0]!;
    const affectedGrabIds =
        kind === 'movie'
            ? [chosen.id]
            : [...new Set(grabs.map(r => String(r.id)))].sort((a, b) => Number(a) - Number(b));
    return {
        found: true,
        status: 'ready',
        requested,
        grab: chosen,
        alreadyFailed,
        affectedGrabIds,
        packScopeUnknown: false
    };
}

type RawDownloadClientConfig = {
    autoRedownloadFailed?: unknown;
    autoRedownloadFailedFromInteractiveSearch?: unknown;
};

/**
 * Reads an *arr's Redownload Failed settings from `/config/downloadclient`.
 * Never throws: if the endpoint fails or omits boolean fields, returns `{}`
 * so the preview warns that automatic redownload could not be determined.
 */
export async function readArrRedownloadFailedConfig(
    http: ServiceHttp,
    service: string
): Promise<RedownloadFailedConfig> {
    try {
        const raw = await http.get<RawDownloadClientConfig>(`${http.apiRoot}/config/downloadclient`);
        if (typeof raw !== 'object' || raw === null) return {};
        return {
            ...(typeof raw.autoRedownloadFailed === 'boolean' ? { autoRedownloadFailed: raw.autoRedownloadFailed } : {}),
            ...(typeof raw.autoRedownloadFailedFromInteractiveSearch === 'boolean'
                ? { autoRedownloadFailedFromInteractiveSearch: raw.autoRedownloadFailedFromInteractiveSearch }
                : {})
        };
    } catch (err) {
        logger.warn(
            {
                service,
                kind: err instanceof ServiceError ? err.kind : 'Error',
                ...(err instanceof ServiceError && err.status !== undefined ? { status: err.status } : {})
            },
            'could not read download client config for Redownload Failed setting'
        );
        return {};
    }
}

/**
 * Marks one `grabbed` history record as failed (`POST /history/failed/{id}`),
 * adding its release to the blocklist without deleting imported files.
 */
export async function markArrHistoryFailed(http: ServiceHttp, service: string, id: string): Promise<void> {
    const numeric = arrHistoryId(service, id);
    // Sonarr, Whisparr and Lidarr return an empty 200 OK; Radarr returns 200
    // with an empty or opaque body. Discard so an empty body never fails JSON parsing.
    await http.post(`${http.apiRoot}/history/failed/${numeric}`, undefined, true);
}
