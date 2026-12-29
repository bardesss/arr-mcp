/**
 * Radarr's and Sonarr's `/history` for the fixtures: which rows to keep, and
 * what is taken out of them. Split out of `capture-fixtures.ts` so it can be
 * unit tested: that script runs a top-level `loadConfig()` on import.
 */
import { ANONYMOUS_URL, isRow, type Row } from './redact.ts';

const GRAB_ROWS = 3;
const OTHER_ROWS = 2;

/** The score as it was at the event is in `data`, and the one on the row is worked out again on every read. */
const scoresDiffer = (row: Row): boolean =>
    isRow(row.data) && row.data.customFormatScore !== undefined && String(row.customFormatScore) !== row.data.customFormatScore;

/**
 * A few rows of each type, from one list per type with the grabs first: up to
 * three rows of the largest grab that covers several episodes, then a grab
 * whose two scores differ, or else the first single one.
 */
export function pickHistory([grabs = [], ...others]: readonly (readonly Row[])[]): Row[] {
    const byDownload = new Map<unknown, Row[]>();
    for (const row of grabs) byDownload.set(row.downloadId, [...(byDownload.get(row.downloadId) ?? []), row]);
    const pack = [...byDownload.values()].filter(rows => rows.length > 1).sort((a, b) => b.length - a.length)[0] ?? [];
    const singles = grabs.filter(row => !pack.includes(row));
    const single = singles.find(scoresDiffer) ?? singles[0];
    return [...pack.slice(0, GRAB_ROWS), ...(single === undefined ? [] : [single]), ...others.flatMap(rows => rows.slice(0, OTHER_ROWS))];
}

/** The same value gets the same number every time, counted from 1. */
function numbering(): (value: unknown) => number {
    const seen = new Map<unknown, number>();
    return value => {
        if (!seen.has(value)) seen.set(value, seen.size + 1);
        return seen.get(value)!;
    };
}

/** `data` fields that say nothing about the release, its owner or where it came from. */
const PLAIN_DATA = new Set(['customFormatScore', 'downloadClient', 'protocol', 'reason', 'releaseSource', 'releaseType', 'movieMatchType', 'seriesMatchType', 'indexerFlags']);

/** What every other `data` field is replaced with. One in neither list is dropped. */
const DATA_STAND_INS: Record<string, string> = {
    age: '1',
    ageHours: '24',
    ageMinutes: '1440',
    downloadClientName: 'Download client',
    downloadUrl: ANONYMOUS_URL,
    droppedPath: '/downloads/release',
    fileId: '1',
    guid: ANONYMOUS_URL,
    imdbId: 'tt0000001',
    importedPath: '/media/title/file.mkv',
    indexerId: '1',
    message: 'Failure message',
    nzbInfoUrl: ANONYMOUS_URL,
    publishedDate: '2026-01-01T00:00:00Z',
    releaseGroup: 'GROUP',
    size: '1000000000',
    tmdbId: '1',
    torrentInfoHash: '0'.repeat(40),
    tvRageId: '0',
    tvdbId: '1'
};

function dataValue(key: string, value: unknown, indexerName: (name: string) => string): unknown {
    if (typeof value !== 'string' || PLAIN_DATA.has(key)) return value;
    return key === 'indexer' ? indexerName(value) : DATA_STAND_INS[key];
}

/** History says who downloads what and when, so only the shape, the scores and what ties rows together are kept. */
export function anonymiseArrHistory(body: unknown, indexerName: (name: string) => string): unknown {
    if (!isRow(body) || !Array.isArray(body.records)) return body;
    const [media, episode, download, release, format] = [numbering(), numbering(), numbering(), numbering(), numbering()];
    const records = body.records.filter(isRow).map((row, i) => ({
        id: i + 1,
        eventType: row.eventType,
        // An hour apart, newest first, as the service sorts them.
        date: new Date(Date.UTC(2026, 0, 2) - i * 3_600_000).toISOString().replace('.000Z', 'Z'),
        ...('movieId' in row ? { movieId: media(row.movieId) } : {}),
        ...('seriesId' in row ? { seriesId: media(row.seriesId) } : {}),
        ...('episodeId' in row ? { episodeId: episode(row.episodeId) } : {}),
        sourceTitle: `Release.Title.${release(row.sourceTitle)}`,
        ...(typeof row.downloadId === 'string' ? { downloadId: `DOWNLOAD-${download(row.downloadId)}` } : {}),
        ...('quality' in row ? { quality: row.quality } : {}),
        ...(Array.isArray(row.customFormats)
            ? {
                  customFormats: row.customFormats.filter(isRow).map(f => {
                      const n = format(f.name);
                      return { id: n, name: `Format ${n}` };
                  })
              }
            : {}),
        ...('customFormatScore' in row ? { customFormatScore: row.customFormatScore } : {}),
        ...('qualityCutoffNotMet' in row ? { qualityCutoffNotMet: row.qualityCutoffNotMet } : {}),
        ...(isRow(row.data)
            ? {
                  data: Object.fromEntries(
                      Object.entries(row.data)
                          .filter(([key]) => PLAIN_DATA.has(key) || key === 'indexer' || key in DATA_STAND_INS)
                          .map(([key, value]) => [key, dataValue(key, value, indexerName)])
                  )
              }
            : {})
    }));
    return { page: 1, pageSize: records.length, sortKey: 'date', sortDirection: 'descending', totalRecords: records.length, records };
}
