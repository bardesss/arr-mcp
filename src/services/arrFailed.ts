import { ServiceError } from '../core/errors.ts';
import { fencer } from '../core/fence.ts';
import type { ServiceHttp } from '../core/http.ts';
import { instantOf } from '../core/instant.ts';
import { STORED_EVENT_PREFIX } from '../core/webhookEvents.ts';
import { ARR_PAGE_SIZE, pageIsNewestFirst, readArrPage, readArrPages } from './arrPaging.ts';
import type { FailTarget } from './types.ts';

/**
 * Marking a history event as failed: `POST /history/failed/{id}`, read in the
 * source of Radarr, Sonarr, Whisparr V2 and Lidarr (`FailedDownloadService`).
 * The history reads ran against a live Radarr and Sonarr; the POST has not.
 *
 * It acts on the event's whole download: every `grabbed` record with the same
 * download id. The release goes on the blocklist, and
 * `RedownloadFailedDownloadService` searches again when Redownload Failed is
 * on, and for a grab from an interactive search only when that setting's own
 * switch is on too. The endpoint takes no flag to skip that search. It reaches
 * neither the download client nor the library: `DownloadEventHub` removes a
 * download only for a failure that came from the queue, so an imported file
 * stays, and a replacement has to be an upgrade over it.
 */

type FailKind = 'movie' | 'series' | 'site' | 'artist';

type RawEvent = {
    id?: number;
    eventType?: string;
    date?: string;
    sourceTitle?: string;
    downloadId?: string;
    episodeId?: number;
    albumId?: number;
    episode?: { seasonNumber?: number; episodeNumber?: number } | null;
    album?: { title?: string } | null;
    data?: { releaseSource?: string } | null;
};

type RawClientConfig = { autoRedownloadFailed?: boolean; autoRedownloadFailedFromInteractiveSearch?: boolean };

const SORT = 'sortKey=date&sortDirection=descending';
/** Bigger than a listing's page, for the walk through a history the page search cannot use. */
const WALK_PAGE = 1000;

/** `downloadFolderImported` on Radarr, Sonarr and Whisparr; Lidarr's are per track and per download. */
const IMPORTED = new Set(['downloadFolderImported', 'downloadImported', 'trackFileImported']);

const INCLUDE: Readonly<Record<FailKind, string>> = {
    movie: '',
    series: '&includeEpisode=true',
    site: '&includeEpisode=true',
    artist: '&includeAlbum=true'
};

export async function findArrFailTarget(http: ServiceHttp, service: string, kind: FailKind, id: string): Promise<FailTarget> {
    if (id.startsWith(STORED_EVENT_PREFIX)) {
        throw new ServiceError('NotFound', service, `"${id}" is a row of arr-mcp's event log, not one of its own history`, {
            remedy: 'Take `id` from get_history without `source`, which reads the service\'s own history.'
        });
    }
    const event = await findEvent(http, id);
    if (event === undefined) {
        throw new ServiceError('NotFound', service, `no history event with id "${id}"`, {
            remedy: 'Take `id` from a get_history row of this service, not its `mediaId`.'
        });
    }

    const rows = event.downloadId === undefined || event.downloadId === '' ? [event] : await downloadEvents(http, service, kind, event.downloadId);
    const grabs = rows.filter(r => r.eventType === 'grabbed');
    const grab = newest(grabs);
    if (grab?.id === undefined) {
        throw new ServiceError('NotFound', service, 'its history has no grab for that event, so there is no release to mark as failed', {
            remedy: 'It only works on a download the service grabbed itself and still has in its history.'
        });
    }

    const parts = partsOf(service, kind, grabs);
    const failed = newest(rows.filter(r => r.eventType === 'downloadFailed'));
    return {
        historyId: grab.id,
        title: fencer(service)(grab.sourceTitle ?? '', 'sourceTitle'),
        // Grabbed again since it failed, it can fail again.
        alreadyFailed: failed !== undefined && instantOf(failed.date) >= instantOf(grab.date),
        imported: rows.some(r => IMPORTED.has(r.eventType ?? '')),
        ...(parts === undefined ? {} : { parts }),
        searchesAgain: await searchesAgain(http, grab.data?.releaseSource)
    };
}

export async function markArrFailed(http: ServiceHttp, historyId: number): Promise<void> {
    await http.post(`${http.apiRoot}/history/failed/${historyId}`, {}, true);
}

/**
 * No endpoint reads one event by id. Ids rise with time and the pages come
 * newest first, so a search over the pages reaches an old one in a few reads.
 * Rows of the same moment can come in either order (a live Sonarr lists those
 * with rising ids), so one can be a page away from where its id belongs. Where
 * a page is not in that order, or the id is on neither side of a page that
 * spans it, every page is read until the id turns up.
 */
async function findEvent(http: ServiceHttp, id: string): Promise<RawEvent | undefined> {
    if (!/^[1-9]\d*$/.test(id)) return undefined;
    const wanted = Number(id);
    const path = `${http.apiRoot}/history`;
    const isWanted = (r: RawEvent): boolean => r.id === wanted;

    const walk = async (): Promise<RawEvent | undefined> => {
        const { records } = await readArrPages<RawEvent>(http, path, SORT, { pageSize: WALK_PAGE, stopWhen: page => page.some(isWanted) });
        return records.find(isWanted);
    };

    const read = (page: number) => readArrPage<RawEvent>(http, path, page, ARR_PAGE_SIZE, SORT);

    let [low, high, last] = [1, 1, 1];
    for (let page = 1; low <= high; page = Math.floor((low + high) / 2)) {
        const { records, totalRecords } = await read(page);
        const hit = records.find(isWanted);
        if (hit !== undefined) return hit;
        if (totalRecords === undefined || records.length === 0 || !idsFollowDates(records)) return walk();
        if (page === 1) high = last = Math.ceil(totalRecords / ARR_PAGE_SIZE);
        const ids = records.map(r => r.id ?? 0);
        if (wanted > Math.max(...ids)) high = page - 1;
        else if (wanted < Math.min(...ids)) low = page + 1;
        else {
            for (const beside of [page - 1, page + 1].filter(p => p >= 1 && p <= last)) {
                const near = (await read(beside)).records.find(isWanted);
                if (near !== undefined) return near;
            }
            return walk();
        }
    }
    return undefined;
}

const idsFollowDates = (page: readonly RawEvent[]): boolean =>
    pageIsNewestFirst(page) && page.every((r, i) => i === 0 || (r.id ?? 0) < (page[i - 1]?.id ?? 0) || instantOf(r.date) === instantOf(page[i - 1]?.date));

/** Every event of one download. A row of another one means the filter was ignored, and its grabs would be taken for this download's. */
async function downloadEvents(http: ServiceHttp, service: string, kind: FailKind, downloadId: string): Promise<RawEvent[]> {
    const other = (r: RawEvent): boolean => r.downloadId !== downloadId;
    const { records } = await readArrPages<RawEvent>(
        http,
        `${http.apiRoot}/history`,
        `downloadId=${encodeURIComponent(downloadId)}${INCLUDE[kind]}&${SORT}`,
        { stopWhen: page => page.some(other) }
    );
    if (records.some(other)) {
        throw new ServiceError('UpstreamError', service, 'its history was not filtered to that download, so what would fail with it is unknown', {
            remedy: `Mark it as failed in ${service} itself.`
        });
    }
    return records;
}

const newest = (rows: readonly RawEvent[]): RawEvent | undefined =>
    rows.reduce<RawEvent | undefined>((best, r) => (best === undefined || instantOf(r.date) > instantOf(best.date) ? r : best), undefined);

/** The episodes, scenes or albums the grabs cover, in order, named where the service names them. */
function partsOf(service: string, kind: FailKind, grabs: readonly RawEvent[]): FailTarget['parts'] {
    if (kind === 'movie') return undefined;
    const byId = new Map<number, RawEvent>();
    for (const r of grabs) {
        const part = kind === 'artist' ? r.albumId : r.episodeId;
        if (part !== undefined) byId.set(part, r);
    }
    const two = (n: number): string => String(n).padStart(2, '0');
    const names = [...byId.values()].flatMap(r => {
        if (kind === 'artist') return r.album?.title === undefined ? [] : [fencer(service)(r.album.title, 'album.title')];
        const { seasonNumber, episodeNumber } = r.episode ?? {};
        return seasonNumber === undefined || episodeNumber === undefined ? [] : [`S${two(seasonNumber)}E${two(episodeNumber)}`];
    });
    return {
        noun: kind === 'artist' ? 'album' : kind === 'site' ? 'scene' : 'episode',
        count: byId.size,
        // All or none: a partial list would read as the whole one.
        names: names.length === byId.size ? names.sort() : []
    };
}

async function searchesAgain(http: ServiceHttp, releaseSource: string | undefined): Promise<FailTarget['searchesAgain']> {
    // The preview still says everything else when this cannot be read.
    const config = await http.get<RawClientConfig>(`${http.apiRoot}/config/downloadclient`).catch((): RawClientConfig => ({}));
    if (config.autoRedownloadFailed === undefined) return 'unknown';
    if (!config.autoRedownloadFailed) return 'no';
    if (releaseSource !== 'InteractiveSearch') return 'yes';
    const interactive = config.autoRedownloadFailedFromInteractiveSearch;
    return interactive === undefined ? 'unknown' : interactive ? 'yes' : 'no';
}
