import { fenceText } from '../core/fence.ts';
import type { ServiceHttp } from '../core/http.ts';
import type { ArrKind } from '../core/resolver.ts';
import { arrItemId } from './arrCommands.ts';
import { pageArr } from './arrPaging.ts';
import { lidarrDate, mediaIdOf, protocolName } from './arrRecord.ts';
import type { CalendarEntry, DeleteMediaOptions, QueueItem, RemoveQueueOptions } from './types.ts';

/**
 * Radarr and Sonarr share a framework, so their queue and calendar responses
 * differ only in the fields naming the media. Lidarr's queue is the same
 * framework again, naming its media `artistId`. One implementation for all of
 * them.
 */

type RawQueueRecord = {
    id?: number;
    title?: string;
    status?: string;
    protocol?: string;
    size?: number;
    sizeleft?: number;
    timeleft?: string;
    errorMessage?: string;
    movieId?: number;
    seriesId?: number;
    /** Lidarr only. `int?` in its `QueueResource`, like the two above. */
    artistId?: number | null;
    /** Lidarr only, and null when the release matched no album (`QueueService` then maps one row with none). */
    albumId?: number | null;
    trackedDownloadState?: string;
    downloadId?: string;
    statusMessages?: { title?: string | null; messages?: string[] | null }[] | null;
};

const MAX_STATUS_MESSAGES = 10;

/**
 * Upstream titles each entry with the release, a filename, or the message
 * itself when `messages` is empty. The release title only repeats the row's.
 */
function statusMessagesOf(service: string, r: RawQueueRecord): string[] {
    const lines = (r.statusMessages ?? []).flatMap(m => {
        const title = m.title ?? '';
        const messages = (m.messages ?? []).filter(text => text !== '');
        if (messages.length === 0) return title === '' ? [] : [title];
        return messages.map(text => (title === '' || title === r.title ? text : `${title}: ${text}`));
    });
    const shown = lines.slice(0, MAX_STATUS_MESSAGES).map(line => fenceText(line, { service, field: 'statusMessage' }));
    return lines.length > MAX_STATUS_MESSAGES ? [...shown, `${lines.length - MAX_STATUS_MESSAGES} more not shown`] : shown;
}

/**
 * Radarr and Sonarr report time remaining as a .NET `TimeSpan`, whose "c"
 * format is `[d.]hh:mm:ss[.fffffff]`: the fraction appears whenever it is
 * non-zero, which is most of the time. Splitting on the first dot read
 * `00:04:32.1234567` as a day count of `00:04:32` and gave up, so the download
 * came back with no ETA at all.
 */
const TIMESPAN = /^(?:(\d+)\.)?(\d+):(\d+):(\d+)(?:\.\d+)?$/;

export function parseTimeleft(value: string | undefined): number | undefined {
    const parts = value === undefined ? null : TIMESPAN.exec(value.trim());
    if (parts === null) return undefined;
    return Number(parts[1] ?? 0) * 86_400 + Number(parts[2]) * 3600 + Number(parts[3]) * 60 + Number(parts[4]);
}

/** Each service's spelling of "include rows whose media is gone". */
const INCLUDE_UNKNOWN = {
    movie: 'includeUnknownMovieItems=true',
    series: 'includeUnknownSeriesItems=true',
    artist: 'includeUnknownArtistItems=true'
} as const;

/**
 * The default order is time left, which changes between two page reads, so a
 * queue longer than one page could list a row twice and skip another. `added`
 * does not change. `id` would not do: Radarr 6 and Sonarr 4 ignore it on the
 * queue and fall back to time left (checked live).
 */
const QUEUE_SORT = 'sortKey=added&sortDirection=ascending';

/** `kind` is passed in because `service` may be an instance id like `radarr/hd`. */
export async function readArrQueue(
    http: ServiceHttp,
    service: string,
    kind: ArrKind
): Promise<QueueItem[]> {
    // Off upstream by default, which hides records whose movie, series or
    // artist was deleted: stuck at importBlocked forever, and invisible here.
    const includeUnknown = INCLUDE_UNKNOWN[kind];
    const records = await pageArr<RawQueueRecord>(http, `${http.apiRoot}/queue`, `${includeUnknown}&${QUEUE_SORT}`);

    return records
        .filter((r): r is RawQueueRecord & { id: number } => typeof r.id === 'number')
        .map(r => {
            const eta = parseTimeleft(r.timeleft);
            const statusMessages = statusMessagesOf(service, r);
            const mediaId = mediaIdOf(r, kind);
            return {
                service,
                id: String(r.id),
                title: fenceText(r.title ?? '', { service, field: 'title' }),
                status: r.status ?? 'unknown',
                ...(r.protocol === undefined ? {} : { protocol: protocolName(r.protocol) }),
                ...(r.size === undefined ? {} : { sizeBytes: r.size }),
                ...(r.sizeleft === undefined ? {} : { remainingBytes: r.sizeleft }),
                ...(eta === undefined ? {} : { etaSeconds: eta }),
                ...(r.errorMessage ? { errorMessage: fenceText(r.errorMessage, { service, field: 'errorMessage' }) } : {}),
                // `mediaIdOf` reads a null as no id, not only an absent key: the
                // generated spec types these as `number | null`, so a build that
                // serialises the null instead of omitting the key would hide the
                // very rows `includeUnknownMovieItems=true` was added to surface.
                ...(mediaId === undefined ? { orphaned: true } : { mediaId: String(mediaId) }),
                // Lidarr ignores a download only with its albums (`IgnoredDownloadService`).
                ...(kind === 'artist' && mediaId !== undefined && (r.albumId === null || r.albumId === undefined) ? { noAlbum: true as const } : {}),
                // Omitted when it only repeats `status`, which is the common case.
                ...(r.trackedDownloadState === undefined || r.trackedDownloadState === r.status
                    ? {}
                    : { importState: r.trackedDownloadState }),
                ...(r.downloadId === undefined ? {} : { downloadId: r.downloadId }),
                ...(statusMessages.length === 0 ? {} : { statusMessages })
            };
        });
}

/** The quality and languages a grab was recorded with, straight from the
 *  queue row: `QueueResource` reports the release the *arr itself chose. */
type RawGrab = { downloadId?: string; quality?: unknown; languages?: unknown };

/**
 * What the *arr knows it grabbed, found by download id.
 *
 * It is the only quality anything has for a file whose name the service cannot
 * parse: the manual-import read leaves the field out for such a file, and
 * importing it as Unknown leaves the *arr hunting an upgrade for a release it
 * already has. Best effort, because this answers a question the import does
 * not depend on: a queue read that fails costs the grabbed quality, not the
 * import.
 */
export async function readArrGrab(http: ServiceHttp, kind: ArrKind, downloadId: string): Promise<RawGrab | undefined> {
    const wanted = downloadId.toLowerCase();
    const isWanted = (r: RawGrab): boolean => r.downloadId?.toLowerCase() === wanted;
    try {
        const records = await pageArr<RawGrab>(
            http,
            `${http.apiRoot}/queue`,
            `${INCLUDE_UNKNOWN[kind]}&${QUEUE_SORT}`,
            page => page.some(isWanted)
        );
        return records.find(isWanted);
    } catch {
        return undefined;
    }
}

/**
 * Shared for the same reason the read above is: Radarr and Sonarr expose the
 * identical `DELETE /api/v3/queue/{id}` with the identical two flags, and
 * Lidarr the same route under `/api/v1` with the same defaults
 * (`QueueController.RemoveAction`, Lidarr 3.1.0). Writing it more than once is
 * how they drift into disagreeing about what `blocklist` means.
 */
export async function removeArrQueueItem(
    http: ServiceHttp,
    service: string,
    id: string,
    opts: RemoveQueueOptions
): Promise<void> {
    const numeric = arrItemId(service, 'queue', id);

    // Both flags are serialised explicitly rather than omitted when false:
    // Radarr defaults `removeFromClient` to true, so leaving it out on a
    // remove-from-*arr-only request would also wipe it from the download
    // client: the opposite of what was asked for.
    await http.delete(
        `${http.apiRoot}/queue/${numeric}?removeFromClient=${String(opts.removeFromClient)}&blocklist=${String(opts.blocklist)}`
    );
}

/**
 * Radarr spells the import-list exclusion `addImportExclusion`; Sonarr spells
 * the same flag `addImportListExclusion`, and so do Whisparr, which forked
 * it, and Lidarr (`ArtistController.DeleteArtist`). Both names are in the
 * vendored specs. The difference matters because
 * ASP.NET drops a query parameter it cannot bind rather than refusing the
 * request, so Radarr's name sent to Sonarr deleted the series with the
 * exclusion defaulted to false and still answered 200.
 */
const EXCLUSION_PARAM = {
    movie: 'addImportExclusion',
    series: 'addImportListExclusion',
    artist: 'addImportListExclusion'
} as const satisfies Record<ArrKind, string>;

/** Radarr's `/movie/{id}`, Sonarr's `/series/{id}`, Lidarr's `/artist/{id}`: same flags, different noun. */
export async function deleteArrMedia(
    http: ServiceHttp,
    service: string,
    resource: ArrKind,
    id: string,
    opts: DeleteMediaOptions
): Promise<void> {
    const numeric = arrItemId(service, resource, id);

    await http.delete(
        `${http.apiRoot}/${resource}/${numeric}?deleteFiles=${String(opts.deleteFiles)}` +
            `&${EXCLUSION_PARAM[resource]}=${String(opts.addImportExclusion)}`
    );
}

type RawCalendarMovie = {
    id?: number;
    title?: string;
    inCinemas?: string;
    physicalRelease?: string;
    digitalRelease?: string;
    hasFile?: boolean;
    monitored?: boolean;
};

/**
 * A film has up to three dates, and Radarr lists it when any one falls in the
 * window. The date shown is the earliest of those inside the window, so a film
 * in cinemas this week is not dated by a digital release months away. With
 * none inside (no range given, or a build that matched differently) it is the
 * first of digital, physical, cinema. A row with none of the three is
 * dropped: an undated calendar entry is noise.
 */
export function readRadarrCalendar(
    movies: RawCalendarMovie[],
    service: string,
    range?: { start: Date; end: Date }
): CalendarEntry[] {
    const inside = (date: string | undefined): date is string => {
        const t = Date.parse(date ?? '');
        return range !== undefined && t >= range.start.getTime() && t <= range.end.getTime();
    };
    const dated = (m: RawCalendarMovie): string | undefined =>
        [m.digitalRelease, m.physicalRelease, m.inCinemas].filter(inside).sort((a, b) => Date.parse(a) - Date.parse(b))[0] ??
        m.digitalRelease ??
        m.physicalRelease ??
        m.inCinemas;
    return movies
        .filter((m): m is RawCalendarMovie & { id: number } => typeof m.id === 'number')
        .map(m => ({ m, date: dated(m) }))
        .filter((row): row is { m: RawCalendarMovie & { id: number }; date: string } => typeof row.date === 'string')
        .map(({ m, date }) => ({
            service,
            kind: 'movie' as const,
            id: m.id,
            title: fenceText(m.title ?? '', { service, field: 'title' }),
            date,
            hasFile: m.hasFile ?? false
        }));
}

type RawCalendarEpisode = {
    id?: number;
    title?: string;
    seasonNumber?: number;
    episodeNumber?: number;
    airDateUtc?: string;
    releaseDate?: string;
    hasFile?: boolean;
    monitored?: boolean;
    series?: { title?: string };
};

/**
 * `dateField` exists because Whisparr V2 dates a scene with `releaseDate` and
 * never sends `airDateUtc`, and this filter drops any row without the field it
 * is given. Left hardcoded, a Whisparr calendar would come back empty: every
 * row silently discarded, no error, nothing to notice. A Sonarr caller passes
 * nothing and is unaffected.
 */
export function readSonarrCalendar(
    episodes: RawCalendarEpisode[],
    service: string,
    dateField: 'airDateUtc' | 'releaseDate' = 'airDateUtc'
): CalendarEntry[] {
    return episodes
        .filter(
            (e): e is RawCalendarEpisode & { id: number } =>
                typeof e.id === 'number' && typeof e[dateField] === 'string'
        )
        .map(e => ({
            service,
            kind: 'episode' as const,
            id: e.id,
            title: fenceText(e.title ?? '', { service, field: 'title' }),
            ...(e.series?.title === undefined
                ? {}
                : { seriesTitle: fenceText(e.series.title, { service, field: 'series.title' }) }),
            ...(e.seasonNumber === undefined ? {} : { season: e.seasonNumber }),
            ...(e.episodeNumber === undefined ? {} : { episode: e.episodeNumber }),
            date: e[dateField] as string,
            hasFile: e.hasFile ?? false
        }));
}

type RawCalendarAlbum = {
    id?: number;
    title?: string;
    releaseDate?: string | null;
    monitored?: boolean;
    /**
     * All three count the tracks of the album's selected release
     * (`ArtistStatisticsRepository`, Lidarr 3.1.0). `totalTrackCount` is every
     * one of them. `trackCount` counts only the tracks Lidarr expects, those of
     * a monitored, released album, plus any already on disk, so it shrinks to
     * the files present on an unmonitored album and cannot measure "complete".
     */
    statistics?: { trackFileCount?: number; trackCount?: number; totalTrackCount?: number };
    /** Asked for with `includeArtist=true`; see `lidarrCalendarPath`. */
    artist?: { artistName?: string };
};

/**
 * Whether the whole album is on disk: at least one track, and every track of
 * the selected release (`totalTrackCount`). A calendar's "has a file" is the
 * question "do I have it", and half an album does not answer yes, or
 * `missingFiles` would count a partial download as done. `trackCount` is only
 * the fallback when Lidarr sends no total: on an unmonitored album it equals
 * the files present, so it would call any partial album complete.
 */
const albumComplete = (stats: RawCalendarAlbum['statistics']): boolean => {
    const have = stats?.trackFileCount ?? 0;
    const need = stats?.totalTrackCount ?? stats?.trackCount ?? 0;
    return have > 0 && have >= need;
};

/**
 * Lidarr's calendar is a list of albums. One with no release date, or with
 * Lidarr's year-one "no date", has nothing to place on a calendar and is
 * dropped, as an undated film is. `hasFile` means every track of the album is
 * on disk, not merely one of them.
 */
export function readLidarrCalendar(albums: RawCalendarAlbum[], service: string): CalendarEntry[] {
    return albums
        .map(a => ({ a, date: lidarrDate(a.releaseDate) }))
        .filter((row): row is { a: RawCalendarAlbum & { id: number }; date: string } =>
            typeof row.a.id === 'number' && row.date !== undefined
        )
        .map(({ a, date }) => ({
            service,
            kind: 'album' as const,
            id: a.id,
            title: fenceText(a.title ?? '', { service, field: 'title' }),
            // An empty name is no name: it would print as an empty slot in the line.
            ...(typeof a.artist?.artistName === 'string' && a.artist.artistName !== ''
                ? { artist: fenceText(a.artist.artistName, { service, field: 'artist.artistName' }) }
                : {}),
            date,
            hasFile: albumComplete(a.statistics)
        }));
}

export const calendarPath = (apiRoot: string, range: { start: Date; end: Date }): string =>
    `${apiRoot}/calendar?start=${range.start.toISOString()}&end=${range.end.toISOString()}`;

/**
 * Sonarr omits the series object from calendar rows unless asked, so
 * `seriesTitle` came back empty for every episode: an episode calendar that
 * cannot say which series an episode belongs to is close to useless. Confirmed
 * against a live Sonarr 4.0.19 during a live capture.
 */
export const sonarrCalendarPath = (apiRoot: string, range: { start: Date; end: Date }): string =>
    `${calendarPath(apiRoot, range)}&includeSeries=true`;

/**
 * Sends `includeArtist=true`, the documented way to ask for each album's
 * artist (`CalendarController` defaults it to false). Lidarr embeds the artist
 * anyway; `readArrWanted` in `arrWanted.ts` says why the flag is still sent.
 */
export const lidarrCalendarPath = (apiRoot: string, range: { start: Date; end: Date }): string =>
    `${calendarPath(apiRoot, range)}&includeArtist=true`;
