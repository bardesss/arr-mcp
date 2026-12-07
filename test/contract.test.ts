import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { QUEUE_KEYS } from '../src/services/deluge.ts';
import { GRIMMORY_HISTORY_ACTIONS } from '../src/services/grimmory.ts';

/**
 * Design spec §17 asks contract tests to catch upstream drift before users do.
 *
 * This asserts that the response fields each adapter *reads* still exist —
 * deliberately not that every fixture validates against its whole spec schema.
 * The generated *arr specs are loose about nullability and upstream adds fields
 * routinely, so whole-schema validation would go red for drift that cannot
 * affect us. A check that cries wolf is a check that gets skipped, which costs
 * exactly the protection §17 is buying.
 */
const ROOT = join(import.meta.dirname, '..');
const read = (path: string): unknown => JSON.parse(readFileSync(join(ROOT, path), 'utf8'));

type Dependency = {
    /** OpenAPI path, when the service publishes a spec. */
    path?: string;
    method?: 'get' | 'post' | 'delete';
    fixture: string;
    /** Dotted paths the adapter reads. */
    fields: string[];
};

type ServiceContract = { spec?: string; dependencies: Dependency[] };

/** Does one sample (never itself an array — see `fixtureHasField`) carry this dotted path? */
function sampleHasField(sample: unknown, dotted: string): boolean {
    if (sample === undefined || sample === null) return false;

    let node: unknown = sample;
    for (const part of dotted.split('.')) {
        const here = Array.isArray(node) ? node[0] : node;
        if (here === null || typeof here !== 'object' || !(part in here)) return false;
        node = (here as Record<string, unknown>)[part];
    }
    return true;
}

/**
 * Does the recorded response actually carry this dotted path?
 *
 * A top-level array checks *every* element, not just the first: a field a
 * real service only ever populates on some rows (Radarr's `movieFile`, only
 * present once a movie actually has one) would otherwise never be
 * contractable at all against a whole-library fixture whose first movie
 * happens to have none — a check that appears to pass or fail is not the
 * same as a check that actually exercises the field (whole-phase review item
 * 6: "a path that passes for the wrong reason guards nothing"). Interior
 * arrays reached partway through a dotted path (e.g. Jellyfin's nested
 * `Items`) still use only their first element, matching what every existing
 * contract entry already relies on.
 */
export function fixtureHasField(fixture: unknown, dotted: string): boolean {
    const samples = Array.isArray(fixture) ? fixture : [fixture];
    return samples.some(sample => sampleHasField(sample, dotted));
}

const deref = (spec: Record<string, unknown>, node: unknown): unknown => {
    let current = node;
    for (let hops = 0; hops < 10; hops += 1) {
        const ref = (current as Record<string, unknown> | undefined)?.['$ref'];
        if (typeof ref !== 'string' || !ref.startsWith('#/')) return current;
        current = ref
            .slice(2)
            .split('/')
            .reduce<unknown>((acc, part) => (acc as Record<string, unknown> | undefined)?.[part], spec);
    }
    return current;
};

/** The 200 response body's schema, or undefined when the spec declares no such operation. */
export function resolveResponseSchema(spec: unknown, path: string, method: string): unknown {
    const doc = spec as Record<string, never>;
    const operation = (doc.paths as Record<string, never> | undefined)?.[path]?.[method];
    if (operation === undefined) return undefined;

    const responses = (operation as Record<string, never>).responses as Record<string, never> | undefined;
    const ok = responses?.['200'] ?? responses?.default;
    const content = (ok as Record<string, never> | undefined)?.content as Record<string, never> | undefined;
    const media = content?.['application/json'] ?? Object.values(content ?? {})[0];
    return (media as Record<string, never> | undefined)?.schema;
}

/** Properties of a schema node, seeing through $refs, arrays and compositions. */
function declaredProperties(spec: Record<string, unknown>, node: unknown): Record<string, unknown> | undefined {
    let current = deref(spec, node);
    for (let hops = 0; hops < 10; hops += 1) {
        const here = current as Record<string, unknown> | undefined;
        if (here === undefined || here === null) return undefined;
        if (here.properties !== undefined) return here.properties as Record<string, unknown>;

        if (here.items !== undefined) {
            current = deref(spec, here.items);
            continue;
        }

        const branches = (here.allOf ?? here.oneOf ?? here.anyOf) as unknown[] | undefined;
        if (branches === undefined) return undefined;
        if (branches.length === 1) {
            current = deref(spec, branches[0]);
            continue;
        }

        // Several branches: a field declared by any of them is declared.
        const merged: Record<string, unknown> = {};
        for (const branch of branches) Object.assign(merged, declaredProperties(spec, branch) ?? {});
        return merged;
    }
    return undefined;
}

/**
 * Does the spec declare this dotted path, all the way down? Checking only the
 * first segment would pass `Items.UserData.Played` on the strength of `Items`.
 */
export function specDeclaresField(spec: unknown, schema: unknown, dotted: string): boolean {
    const doc = spec as Record<string, unknown>;
    let node = schema;
    for (const part of dotted.split('.')) {
        const properties = declaredProperties(doc, node);
        if (properties === undefined || !(part in properties)) return false;
        node = properties[part];
    }
    return true;
}

/**
 * Health dependencies are deliberately absent for Radarr, Sonarr and Bazarr:
 * all three returned `[]` during the capture run because the stack is healthy,
 * so there is no recorded row to assert against. Design spec §21.7 stays open
 * rather than being closed on an assumption. Add them the first time a real
 * instance reports a problem.
 */
const CONTRACTS: Record<string, ServiceContract> = {
    radarr: {
        spec: 'specs/radarr.json',
        dependencies: [
            { path: '/api/v3/system/status', method: 'get', fixture: 'test/fixtures/radarr/system-status.json', fields: ['version'] },
            { path: '/api/v3/diskspace', method: 'get', fixture: 'test/fixtures/radarr/diskspace.json', fields: ['path', 'label', 'freeSpace', 'totalSpace'] },
            { path: '/api/v3/system/task', method: 'get', fixture: 'test/fixtures/radarr/system-task.json', fields: ['taskName', 'lastExecution'] },
            { fixture: 'test/fixtures/radarr/calendar.json', fields: ['id', 'title', 'hasFile', 'monitored'] },
            {
                // `movieFile.size` and `movieFile.quality.quality.name` are
                // only ever present on a row that actually has a file — the
                // whole-library fixture's first movie does not, so these are
                // only assertable at all because `fixtureHasField` now checks
                // every element, not just the first. They feed
                // `acquisition.sizeBytes`/`acquisition.quality`, and
                // `get_library`'s `quality` filter runs on the latter — an
                // upstream rename would silently make that filter match
                // nothing, with a green suite, if these went uncontracted.
                fixture: 'test/fixtures/radarr/movie.json',
                fields: [
                    'id',
                    'title',
                    'year',
                    'monitored',
                    'hasFile',
                    'tmdbId',
                    'qualityProfileId',
                    'ratings',
                    'genres',
                    'movieFile.id',
                    'movieFile.size',
                    'movieFile.quality.quality.name'
                ]
            },
            { fixture: 'test/fixtures/radarr/movie-lookup.json', fields: ['title', 'tmdbId'] },
            {
                // `unmappedFolders[].name` is the whole of what `get_stack_health`
                // reports about a folder the instance maps to no item, and it
                // is the only API-visible trace of a mapping the service has
                // lost. `readRootFolders` has read `path` and `freeSpace` here
                // uncontracted since it was written; contracting all three now
                // means the nightly spec drift job catches an upstream rename
                // rather than a user finding a field that silently went empty.
                path: '/api/v3/rootfolder',
                method: 'get',
                fixture: 'test/fixtures/radarr/rootfolder.json',
                fields: ['path', 'freeSpace', 'unmappedFolders', 'unmappedFolders.name']
            },
            {
                // `fix_profile` writes the profile back whole with one field
                // changed, so the id it addresses and the two fields it
                // compares must exist.
                path: '/api/v3/qualityprofile',
                method: 'get',
                fixture: 'test/fixtures/radarr/qualityprofile.json',
                fields: [
                    'id',
                    'name',
                    'upgradeAllowed',
                    'cutoff',
                    'minFormatScore',
                    'cutoffFormatScore',
                    'minUpgradeFormatScore',
                    'items',
                    'items.allowed',
                    'items.items',
                    'items.quality.id',
                    'items.quality.name',
                    'items.quality.source',
                    'items.quality.resolution',
                    'items.quality.modifier',
                    'formatItems',
                    'formatItems.name',
                    'formatItems.score'
                ]
            },
            {
                path: '/api/v3/blocklist',
                method: 'get',
                fixture: 'test/fixtures/radarr/blocklist.json',
                fields: ['records.id', 'records.movieId', 'records.sourceTitle', 'records.date', 'records.indexer', 'records.message']
            },
            {
                path: '/api/v3/log',
                method: 'get',
                fixture: 'test/fixtures/radarr/log.json',
                fields: ['records.time', 'records.level', 'records.logger', 'records.message', 'records.exceptionType']
            },
            {
                path: '/api/v3/tag',
                method: 'get',
                fixture: 'test/fixtures/radarr/tag.json',
                fields: ['id', 'label']
            },
            {
                path: '/api/v3/tag/detail',
                method: 'get',
                fixture: 'test/fixtures/radarr/tag-detail.json',
                fields: [
                    'id',
                    'label',
                    'movieIds',
                    'delayProfileIds',
                    'importListIds',
                    'notificationIds',
                    'releaseProfileIds',
                    'indexerIds',
                    'downloadClientIds',
                    'autoTagIds'
                ]
            }
            // No `queue` entry: the queue was empty at capture time, and an
            // empty array confirms nothing. Add it when something is downloading.
        ]
    },
    sonarr: {
        spec: 'specs/sonarr.json',
        dependencies: [
            { path: '/api/v3/system/status', method: 'get', fixture: 'test/fixtures/sonarr/system-status.json', fields: ['version'] },
            { path: '/api/v3/diskspace', method: 'get', fixture: 'test/fixtures/sonarr/diskspace.json', fields: ['path', 'label', 'freeSpace', 'totalSpace'] },
            {
                // No `unmappedFolders.name` here, unlike Radarr: the capture
                // run found every folder in this instance's root mapped, so
                // the recorded array is empty and there is no row to assert
                // against. Same reasoning as the absent health dependencies
                // above — left open rather than closed on an assumption. Add
                // it the first time a real instance reports an unmapped
                // folder.
                path: '/api/v3/rootfolder',
                method: 'get',
                fixture: 'test/fixtures/sonarr/rootfolder.json',
                fields: ['path', 'freeSpace', 'unmappedFolders']
            },
            { path: '/api/v3/system/task', method: 'get', fixture: 'test/fixtures/sonarr/system-task.json', fields: ['taskName', 'lastExecution'] },
            {
                fixture: 'test/fixtures/sonarr/calendar.json',
                fields: ['id', 'title', 'seasonNumber', 'episodeNumber', 'airDateUtc', 'hasFile', 'monitored']
            },
            {
                // `ratings` here is flat — { votes, value } — not Radarr's
                // per-source map. §21.2, resolved by the capture run.
                //
                // `statistics.episodeFileCount` is read by listLibrary to
                // derive hasFile — a series has no single file, so this count
                // stands in for it. Without this entry an upstream rename
                // would make every series report hasFile: false with a green
                // suite: the bare `statistics` key would still resolve.
                // `statistics.sizeOnDisk` feeds `acquisition.sizeBytes`,
                // displayed by get_library/get_media_details — uncontracted
                // before this phase turned display text into a filter input
                // elsewhere in this same object (`statistics.episodeFileCount`,
                // just above).
                //
                // The `seasons[]` fields are the same argument one level down.
                // `seasonNumber` is what every season row is keyed and merged
                // on, and the three counts become `onDisk`, `aired` and
                // `total` — with `total` the denominator `complete` is
                // computed against. A rename of `totalEpisodeCount` would make
                // `complete` vanish library-wide, silently, since every unit
                // test builds its own fixture and would keep passing.
                fixture: 'test/fixtures/sonarr/series.json',
                fields: [
                    'id',
                    'title',
                    'monitored',
                    'tvdbId',
                    'qualityProfileId',
                    'ratings',
                    'statistics',
                    'statistics.episodeFileCount',
                    'statistics.sizeOnDisk',
                    'genres',
                    'seasons.seasonNumber',
                    'seasons.statistics.episodeFileCount',
                    'seasons.statistics.episodeCount',
                    'seasons.statistics.totalEpisodeCount'
                ]
            },
            {
                // `episodeFileId` is what delete_episode_files.ts resolves an
                // episode id to a file id through — it reads the field off
                // `EpisodeSummary`, itself mapped straight from this one.
                // Without this entry an upstream rename would make every
                // episode look fileless to that tool: it would report
                // "nothing to delete" for a season that plainly has files, a
                // silent no-op nobody notices with a green suite.
                fixture: 'test/fixtures/sonarr/episode.json',
                fields: ['id', 'seasonNumber', 'episodeNumber', 'title', 'hasFile', 'monitored', 'episodeFileId']
            },
            {
                // The whole delete set `delete_episode_files` resolves comes
                // from these three fields, and nothing else in the suite would
                // notice them changing: every unit test builds its own episode
                // -file rows, so the mapping stays green whatever upstream
                // does. `seasonNumber` is the sharpest case — `listEpisodeFiles`
                // reads it as `f.seasonNumber ?? 0`, so a rename would put
                // *every* file in season 0 and `delete_episode_files
                // { season: 1 }` would resolve an empty id set: "no files on
                // disk" reported as a no-op for a season plainly full of them,
                // with a green suite. `id` is what the bulk DELETE body carries
                // — losing it deletes nothing — and `size` is the number the
                // preview shows to make someone hesitate before confirming.
                path: '/api/v3/episodefile',
                method: 'get',
                fixture: 'test/fixtures/sonarr/episodefile.json',
                fields: ['id', 'seasonNumber', 'size', 'quality.quality.name', 'customFormats', 'customFormats.name', 'customFormatScore']
            },
            {
                path: '/api/v3/qualityprofile',
                method: 'get',
                fixture: 'test/fixtures/sonarr/qualityprofile.json',
                fields: [
                    'id',
                    'name',
                    'upgradeAllowed',
                    'cutoff',
                    'minFormatScore',
                    'cutoffFormatScore',
                    'minUpgradeFormatScore',
                    'items',
                    'items.allowed',
                    'items.items',
                    'items.quality.id',
                    'items.quality.name',
                    'items.quality.source',
                    'items.quality.resolution',
                    'formatItems'
                ]
            },
            { fixture: 'test/fixtures/sonarr/series-lookup.json', fields: ['title', 'tvdbId'] },
            {
                path: '/api/v3/blocklist',
                method: 'get',
                fixture: 'test/fixtures/sonarr/blocklist.json',
                fields: ['records.id', 'records.seriesId', 'records.sourceTitle', 'records.date', 'records.indexer', 'records.message']
            },
            {
                path: '/api/v3/tag',
                method: 'get',
                fixture: 'test/fixtures/sonarr/tag.json',
                fields: ['id', 'label']
            },
            {
                path: '/api/v3/tag/detail',
                method: 'get',
                fixture: 'test/fixtures/sonarr/tag-detail.json',
                fields: [
                    'id',
                    'label',
                    'seriesIds',
                    'delayProfileIds',
                    'importListIds',
                    'notificationIds',
                    'restrictionIds',
                    'indexerIds',
                    'downloadClientIds',
                    'autoTagIds'
                ]
            }
        ]
    },
    whisparr: {
        spec: 'specs/whisparr.json',
        dependencies: [
            { path: '/api/v3/system/status', method: 'get', fixture: 'test/fixtures/whisparr/system-status.json', fields: ['version'] },
            { path: '/api/v3/diskspace', method: 'get', fixture: 'test/fixtures/whisparr/diskspace.json', fields: ['path', 'label', 'freeSpace', 'totalSpace'] },
            {
                // `unmappedFolders.name` is contracted here where Sonarr's
                // entry has to leave it open: this instance reports 53 of them,
                // so there is a real row to assert against.
                path: '/api/v3/rootfolder',
                method: 'get',
                fixture: 'test/fixtures/whisparr/rootfolder.json',
                fields: ['path', 'freeSpace', 'unmappedFolders', 'unmappedFolders.name']
            },
            { path: '/api/v3/system/task', method: 'get', fixture: 'test/fixtures/whisparr/system-task.json', fields: ['taskName', 'lastExecution'] },
            {
                // No `episodeNumber` and no `airDateUtc`, unlike Sonarr's
                // otherwise identical calendar row. `releaseDate` is what dates
                // a scene, and `readSonarrCalendar` drops every row missing the
                // field it is told to date by — so a rename here empties the
                // Whisparr calendar rather than erroring, which is exactly the
                // silent failure this entry exists to catch.
                fixture: 'test/fixtures/whisparr/calendar.json',
                fields: ['id', 'title', 'seasonNumber', 'releaseDate', 'hasFile', 'monitored']
            },
            {
                // The same argument as Sonarr's series entry, and it holds
                // field for field because V2 is that fork. `seasonNumber` is a
                // release year here, which changes nothing about the join it
                // keys — only what a caller has to pass to match it.
                fixture: 'test/fixtures/whisparr/series.json',
                fields: [
                    'id',
                    'title',
                    'monitored',
                    'tvdbId',
                    'qualityProfileId',
                    'ratings',
                    'statistics',
                    'statistics.episodeFileCount',
                    'statistics.sizeOnDisk',
                    'genres',
                    'seasons.seasonNumber',
                    'seasons.statistics.episodeFileCount',
                    'seasons.statistics.episodeCount',
                    'seasons.statistics.totalEpisodeCount'
                ]
            },
            {
                fixture: 'test/fixtures/whisparr/episode.json',
                fields: ['id', 'seasonNumber', 'title', 'hasFile', 'monitored', 'episodeFileId', 'releaseDate']
            },
            {
                path: '/api/v3/episodefile',
                method: 'get',
                fixture: 'test/fixtures/whisparr/episodefile.json',
                fields: ['id', 'seasonNumber', 'size', 'quality.quality.name', 'customFormats', 'customFormatScore']
            },
            {
                // Flat fields only. Unlike Sonarr's, a Whisparr queue record
                // carries no nested `series` or `episode` object — just the
                // ids — which is all `readArrQueue` reads anyway.
                path: '/api/v3/queue',
                method: 'get',
                fixture: 'test/fixtures/whisparr/queue.json',
                fields: ['records.id', 'records.title', 'records.status', 'records.protocol', 'records.size', 'records.sizeleft', 'records.timeleft', 'records.seriesId']
            },
            { fixture: 'test/fixtures/whisparr/series-lookup.json', fields: ['title', 'tvdbId'] },
            {
                path: '/api/v3/blocklist',
                method: 'get',
                fixture: 'test/fixtures/whisparr/blocklist.json',
                fields: ['records.id', 'records.seriesId', 'records.sourceTitle', 'records.date', 'records.indexer', 'records.message']
            }
        ]
    },
    // The one service here whose rows the adapter maps by hand from a local
    // narrow type (`RawAlbum` in src/services/lidarr.ts), so the field names
    // below are the adapter's only tie to upstream. Every one of them feeds a
    // `get_library` field: rename `foreignAlbumId` and an album stops having an
    // identity, rename `statistics.trackFileCount` and `has_file` becomes false
    // for a library that is entirely on disk.
    lidarr: {
        spec: 'specs/lidarr.json',
        dependencies: [
            {
                path: '/api/v1/system/status',
                method: 'get',
                fixture: 'test/fixtures/lidarr/system-status.json',
                fields: ['version']
            },
            {
                path: '/api/v1/artist',
                method: 'get',
                fixture: 'test/fixtures/lidarr/artist.json',
                fields: [
                    'id',
                    'artistName',
                    'foreignArtistId',
                    'status',
                    'monitored',
                    'monitorNewItems',
                    'added',
                    'genres',
                    'path',
                    'qualityProfileId',
                    'statistics.albumCount',
                    'statistics.trackFileCount',
                    'statistics.sizeOnDisk'
                ]
            },
            {
                // `get_media_details` on an artist. The library rows on artists,
                // so this is the only read that carries an album id.
                path: '/api/v1/album',
                method: 'get',
                fixture: 'test/fixtures/lidarr/album.json',
                fields: ['id', 'title', 'foreignAlbumId', 'releaseDate', 'albumType', 'monitored', 'statistics.trackFileCount']
            },
            {
                path: '/api/v1/qualityprofile',
                method: 'get',
                fixture: 'test/fixtures/lidarr/qualityprofile.json',
                fields: [
                    'id',
                    'name',
                    'upgradeAllowed',
                    'cutoff',
                    'minFormatScore',
                    'cutoffFormatScore',
                    'items',
                    'items.allowed',
                    'items.items',
                    'items.quality.id',
                    'items.quality.name',
                    'formatItems'
                ]
            },
            {
                // `readArrQueue` with `kind: 'artist'`. `artistId` is what
                // `orphaned` is read from: a row whose artist was deleted has none.
                // `albumId` is what `noAlbum` is read from.
                path: '/api/v1/queue',
                method: 'get',
                fixture: 'test/fixtures/lidarr/queue.json',
                fields: [
                    'records.id',
                    'records.title',
                    'records.status',
                    'records.protocol',
                    'records.size',
                    'records.sizeleft',
                    'records.errorMessage',
                    'records.artistId',
                    'records.albumId',
                    'records.trackedDownloadState',
                    'records.downloadId',
                    'records.statusMessages'
                ]
            },
            {
                // `readArrHistory` with `kind: 'artist'`, and `arrGrabRecorded`.
                // `eventType` is a string here even though the request filters
                // on integers.
                path: '/api/v1/history',
                method: 'get',
                fixture: 'test/fixtures/lidarr/history.json',
                fields: [
                    'records.id',
                    'records.eventType',
                    'records.date',
                    'records.sourceTitle',
                    'records.downloadId',
                    'records.artistId',
                    'records.albumId',
                    'records.quality.quality.name',
                    'records.customFormats',
                    'records.customFormats.name',
                    'records.customFormatScore',
                    'records.data'
                ]
            },
            {
                path: '/api/v1/blocklist',
                method: 'get',
                fixture: 'test/fixtures/lidarr/blocklist.json',
                fields: ['records.id', 'records.artistId', 'records.sourceTitle', 'records.date', 'records.indexer', 'records.message', 'records.protocol']
            },
            // The shared `arr*` system reads `get_stack_health` makes.
            { path: '/api/v1/diskspace', method: 'get', fixture: 'test/fixtures/lidarr/diskspace.json', fields: ['path', 'label', 'freeSpace', 'totalSpace'] },
            { path: '/api/v1/health', method: 'get', fixture: 'test/fixtures/lidarr/health.json', fields: ['source', 'type', 'message'] },
            { path: '/api/v1/system/task', method: 'get', fixture: 'test/fixtures/lidarr/system-task.json', fields: ['taskName', 'lastExecution'] },
            {
                // `get_stack_health` at `detail: "full"`. The captured page has no
                // `exceptionType`, which the adapter also reads.
                path: '/api/v1/log',
                method: 'get',
                fixture: 'test/fixtures/lidarr/log.json',
                fields: ['totalRecords', 'records.time', 'records.level', 'records.logger', 'records.message']
            },
            {
                // `readArrWanted` with `kind: 'artist'`. `id` is the album and
                // `artistId` the artist, Sonarr's episode/series trap one level up.
                path: '/api/v1/wanted/missing',
                method: 'get',
                fixture: 'test/fixtures/lidarr/wanted-missing.json',
                fields: ['records.id', 'records.artistId', 'records.title', 'records.releaseDate', 'records.monitored', 'records.artist.artistName']
            },
            {
                path: '/api/v1/wanted/cutoff',
                method: 'get',
                fixture: 'test/fixtures/lidarr/wanted-cutoff.json',
                fields: ['records.id', 'records.artistId', 'records.title', 'records.releaseDate', 'records.monitored', 'records.artist.artistName']
            },
            {
                path: '/api/v1/calendar',
                method: 'get',
                fixture: 'test/fixtures/lidarr/calendar.json',
                // `hasFile` reads all three counts: `readLidarrCalendar` says why.
                fields: [
                    'id',
                    'title',
                    'releaseDate',
                    'monitored',
                    'statistics.trackFileCount',
                    'statistics.totalTrackCount',
                    'statistics.trackCount',
                    'artist.artistName'
                ]
            },
            {
                // `get_releases` and `grab_release`. `seeders` is on the torrent
                // rows only, which is why it is optional in `ReleaseCandidate`.
                path: '/api/v1/release',
                method: 'get',
                fixture: 'test/fixtures/lidarr/release.json',
                fields: ['guid', 'indexerId', 'indexer', 'title', 'size', 'seeders', 'age', 'quality.quality.name', 'protocol', 'rejected', 'rejections']
            },
            {
                // Read before an album's release search, to check the album is
                // the artist's: Lidarr searches an album by its id alone.
                path: '/api/v1/album/{id}',
                method: 'get',
                fixture: 'test/fixtures/lidarr/album.json',
                fields: ['id', 'artistId']
            },
            {
                // search_media discover and `add_media`. An artist not yet added carries
                // no `id`, which is how "already there" is told apart.
                path: '/api/v1/artist/lookup',
                method: 'get',
                fixture: 'test/fixtures/lidarr/artist-lookup-mbid.json',
                fields: ['artistName', 'foreignArtistId']
            },
            {
                path: '/api/v1/artist',
                method: 'post',
                fixture: 'test/fixtures/lidarr/artist-add.json',
                fields: ['id', 'artistName']
            },
            {
                // `defaultMetadataProfileId` is what `add_media` falls back to.
                path: '/api/v1/rootfolder',
                method: 'get',
                fixture: 'test/fixtures/lidarr/rootfolder.json',
                fields: ['path', 'freeSpace', 'defaultMetadataProfileId']
            },
            {
                path: '/api/v1/metadataprofile',
                method: 'get',
                fixture: 'test/fixtures/lidarr/metadataprofile.json',
                fields: ['id', 'name']
            },
            {
                // `update_media`'s preview reads the artist itself.
                path: '/api/v1/artist/{id}',
                method: 'get',
                fixture: 'test/fixtures/lidarr/artist-detail.json',
                fields: ['id', 'artistName', 'monitored', 'qualityProfileId', 'metadataProfileId', 'monitorNewItems', 'path', 'tags']
            },
            {
                // `update_media` writes through the Artist Editor and reads its
                // answer. The spec declares no body for it (Lidarr answers 202
                // with the artists), so only the recorded response is checked.
                fixture: 'test/fixtures/lidarr/artist-editor-update.json',
                fields: ['id', 'artistName', 'monitored', 'qualityProfileId', 'metadataProfileId', 'monitorNewItems', 'path', 'tags']
            },
            {
                // `fix_metadata`'s music preview, and its check after the retag.
                // `oldValue` is left out when the file lacked the tag, so it is
                // not a field every change carries.
                path: '/api/v1/retag',
                method: 'get',
                fixture: 'test/fixtures/lidarr/retag.json',
                fields: ['trackFileId', 'albumId', 'path', 'changes.field', 'changes.newValue']
            },
            {
                path: '/api/v1/config/metadataprovider',
                method: 'get',
                fixture: 'test/fixtures/lidarr/config-metadataprovider.json',
                fields: ['scrubAudioTags', 'writeAudioTags']
            },
            {
                path: '/api/v1/tag',
                method: 'get',
                fixture: 'test/fixtures/lidarr/tag.json',
                fields: ['id', 'label']
            },
            {
                path: '/api/v1/tag/detail',
                method: 'get',
                fixture: 'test/fixtures/lidarr/tag-detail.json',
                fields: [
                    'id',
                    'label',
                    'artistIds',
                    'delayProfileIds',
                    'importListIds',
                    'notificationIds',
                    'restrictionIds',
                    'indexerIds',
                    'downloadClientIds',
                    'autoTagIds'
                ]
            }
        ]
    },
    prowlarr: {
        spec: 'specs/prowlarr.json',
        dependencies: [
            { path: '/api/v1/system/status', method: 'get', fixture: 'test/fixtures/prowlarr/system-status.json', fields: ['version'] },
            {
                fixture: 'test/fixtures/prowlarr/indexer.json',
                fields: ['id', 'name', 'enable', 'protocol', 'priority']
            },
            {
                // Records carry `successful` and `data`, but `data` has **no
                // reason field** — the adapter describes the event instead.
                fixture: 'test/fixtures/prowlarr/history.json',
                fields: ['records']
            },
            { fixture: 'test/fixtures/prowlarr/indexerstats.json', fields: ['indexers'] },
            {
                // Captured with housekeeping rows only: no sync had run in the
                // window, and starting one to record it would change the stack.
                fixture: 'test/fixtures/prowlarr/command.json',
                fields: ['id', 'name', 'commandName', 'status', 'queued', 'started', 'ended']
            },
            {
                // Captured at every level, since this Prowlarr had no warnings,
                // so no row here carries the `exceptionType` the adapter also reads.
                path: '/api/v1/log',
                method: 'get',
                fixture: 'test/fixtures/prowlarr/log.json',
                fields: ['totalRecords', 'records.time', 'records.level', 'records.logger', 'records.message']
            }
            // No `search` entry: the capture used a deliberately unmatchable
            // query, so no release shape was recorded. Publishing real release
            // names to catch this would cost more than it is worth.
        ]
    },
    // Spec-checked despite the adapter using local narrow types: a fixture is a
    // frozen recording, so the spec is the only half that can drift.
    jellyfin: {
        spec: 'specs/jellyfin.json',
        dependencies: [
            { path: '/System/Info', method: 'get', fixture: 'test/fixtures/jellyfin/system-info.json', fields: ['Version'] },
            { path: '/Users', method: 'get', fixture: 'test/fixtures/jellyfin/users.json', fields: ['Id', 'Name'] },
            {
                path: '/ScheduledTasks',
                method: 'get',
                fixture: 'test/fixtures/jellyfin/scheduled-tasks.json',
                fields: ['Key', 'State', 'LastExecutionResult']
            },
            { path: '/Sessions', method: 'get', fixture: 'test/fixtures/jellyfin/sessions.json', fields: ['UserId', 'PlayState'] },
            { path: '/Items', method: 'get', fixture: 'test/fixtures/jellyfin/items-search.json', fields: ['Items'] },
            {
                path: '/Items',
                method: 'get',
                // Only assertable now that the capture requests Fields=ProviderIds.
                // The resolver joins on these; an upstream change here breaks the
                // three-way join silently.
                fixture: 'test/fixtures/jellyfin/items-search.json',
                fields: ['Items.Id', 'Items.Name', 'Items.ProviderIds']
            },
            {
                // `Items.Genres` is read by listUserLibrary and fenced into
                // the merged item's genre list — omitted here, an upstream
                // rename would silently make every item report no genres.
                //
                // The bare `Items.UserData` entry only asserts the container
                // exists — `listUserLibrary` reads the two sub-fields below
                // directly, and `get_library`'s `watched` filter runs on both,
                // so a rename to either would silently make that filter match
                // nothing with a green suite.
                path: '/Items',
                method: 'get',
                fixture: 'test/fixtures/jellyfin/items-library.json',
                fields: [
                    'Items.Id',
                    'Items.Name',
                    'Items.Type',
                    'Items.ProviderIds',
                    'Items.UserData',
                    'Items.UserData.Played',
                    'Items.UserData.PlayCount',
                    'Items.Genres'
                ]
            },
            {
                // listUserMusic. `/Artists/AlbumArtists` is the only Jellyfin
                // read that publishes a MusicBrainz id for an artist, and that
                // GUID is the join to Lidarr.
                //
                // Declared as `Items.ProviderIds` and not the `MusicBrainzArtist`
                // key inside it: the spec types ProviderIds as a free-form map,
                // so the key cannot be checked against it. The fixture carries
                // the real key and `test/fixtures.test.ts` would keep it, while
                // the adapter test asserts it is read.
                path: '/Artists/AlbumArtists',
                method: 'get',
                fixture: 'test/fixtures/jellyfin/album-artists.json',
                fields: ['Items.Id', 'Items.Name', 'Items.Type', 'Items.ProviderIds']
            },
            {
                // getPlayback's resumable half, which went uncontracted while it
                // called `/Users/{userId}/Items/Resume`: that route is absent
                // from the spec (obsolete since 10.9, undocumented in 12), so
                // no entry here could have covered it. `/UserItems/Resume` is
                // the documented form, and this entry now fails loudly if it
                // goes the same way.
                //
                // `PlaybackPositionTicks` and `LastPlayedDate` are what become
                // `percentComplete` and `lastPlayed`; a rename to either would
                // leave every resume row looking freshly started.
                path: '/UserItems/Resume',
                method: 'get',
                fixture: 'test/fixtures/jellyfin/resume.json',
                fields: [
                    'Items.Id',
                    'Items.Name',
                    'Items.Type',
                    'Items.RunTimeTicks',
                    'Items.UserData.PlaybackPositionTicks',
                    'Items.UserData.LastPlayedDate'
                ]
            },
            {
                // get_playback history's second source: plays an offline
                // client synced back without the item ever getting Played.
                // `ItemId` joins a stop to its item and `UserId` narrows the
                // household-wide log; `Name` titles a row whose item is gone.
                path: '/System/ActivityLog/Entries',
                method: 'get',
                fixture: 'test/fixtures/jellyfin/activity-log.json',
                fields: ['Items.Type', 'Items.ItemId', 'Items.Date', 'Items.UserId', 'Items.Name']
            },
            {
                path: '/Shows/{seriesId}/Episodes',
                method: 'get',
                fixture: 'test/fixtures/jellyfin/show-episodes.json',
                // `Items.Path` comes back only because the read asks for it
                // via `Fields=Path` — it is absent from an unqualified
                // episode read, so the fixture had to be recaptured for it.
                // fix_metadata compares it against `Name` and the index
                // numbers, which is the whole mismatch heuristic.
                fields: ['Items.Id', 'Items.Name', 'Items.IndexNumber', 'Items.ParentIndexNumber', 'Items.Path', 'Items.UserData.Played']
            },
            {
                // set_watched's target read. Without `userId` Jellyfin answers
                // this path 400; with it, `Type` picks the kind, `Name` titles
                // the confirmation and `UserData.Played` is the before-state.
                path: '/Items/{itemId}',
                method: 'get',
                fixture: 'test/fixtures/jellyfin/watch-target.json',
                fields: ['Type', 'Name', 'UserData.Played']
            }
        ]
    },
    // No spec: Emby serves its swagger from the running server only, so the
    // fixtures, captured from Emby 4.10.2.0, are the whole contract.
    emby: {
        dependencies: [
            { fixture: 'test/fixtures/emby/system-info.json', fields: ['Version'] },
            { fixture: 'test/fixtures/emby/users.json', fields: ['Id', 'Name'] },
            {
                fixture: 'test/fixtures/emby/scheduled-tasks.json',
                fields: ['Id', 'Key', 'State', 'LastExecutionResult.EndTimeUtc']
            },
            {
                // Captured while a client was playing, so `NowPlayingItem`
                // and its position are on the row that getPlayback reads.
                fixture: 'test/fixtures/emby/sessions.json',
                fields: ['UserId', 'DeviceName', 'PlayState.PositionTicks', 'NowPlayingItem.Id', 'NowPlayingItem.RunTimeTicks']
            },
            // `ProductionYear` only because the reads name it in `Fields`: see EMBY.yearField.
            { fixture: 'test/fixtures/emby/items-search.json', fields: ['Items.Id', 'Items.Name', 'Items.Type', 'Items.ProductionYear', 'Items.ProviderIds'] },
            {
                fixture: 'test/fixtures/emby/items-library.json',
                fields: [
                    'Items.Id',
                    'Items.Name',
                    'Items.OriginalTitle',
                    'Items.Type',
                    'Items.ProductionYear',
                    'Items.ProviderIds',
                    'Items.UserData.Played',
                    'Items.UserData.PlayCount',
                    'Items.Genres'
                ]
            },
            {
                // `/Users/{userId}/Items/Resume?MediaTypes=Video`. Holds a
                // next episode at position zero beside the part-watched rows.
                fixture: 'test/fixtures/emby/resume.json',
                fields: [
                    'Items.Id',
                    'Items.Name',
                    'Items.Type',
                    'Items.RunTimeTicks',
                    'Items.UserData.PlaybackPositionTicks',
                    'Items.UserData.LastPlayedDate'
                ]
            },
            {
                fixture: 'test/fixtures/emby/next-up.json',
                fields: ['Items.Id', 'Items.Name', 'Items.SeriesName', 'Items.ParentIndexNumber', 'Items.IndexNumber']
            },
            {
                // `ItemId` joins a stop to its item; `UserId` is an internal
                // number here, resolved through `/Users/{n}` (log-user.json).
                fixture: 'test/fixtures/emby/activity-log.json',
                fields: ['Items.Type', 'Items.ItemId', 'Items.Date', 'Items.UserId']
            },
            { fixture: 'test/fixtures/emby/log-user.json', fields: ['Id'] },
            {
                fixture: 'test/fixtures/emby/show-episodes.json',
                fields: ['Items.Id', 'Items.Name', 'Items.IndexNumber', 'Items.ParentIndexNumber', 'Items.Path', 'Items.UserData.Played']
            },
            {
                // fix_metadata's reads. `LockData` and `LockedFields` come back
                // as false and [] when nothing is locked: the lock check reads
                // a missing pair as locks it cannot see.
                fixture: 'test/fixtures/emby/episode-metadata.json',
                fields: ['Items.Id', 'Items.Name', 'Items.IndexNumber', 'Items.ParentIndexNumber', 'Items.Path', 'Items.ProviderIds', 'Items.LockData', 'Items.LockedFields']
            },
            { fixture: 'test/fixtures/emby/series-locks.json', fields: ['Items.Id', 'Items.Type', 'Items.LockData', 'Items.LockedFields'] },
            {
                fixture: 'test/fixtures/emby/episode-locks.json',
                fields: ['Items.Id', 'Items.Name', 'Items.IndexNumber', 'Items.ParentIndexNumber', 'Items.LockData', 'Items.LockedFields']
            },
            {
                fixture: 'test/fixtures/emby/film-metadata.json',
                fields: ['Items.Id', 'Items.Name', 'Items.ProductionYear', 'Items.Path', 'Items.ProviderIds', 'Items.LockData', 'Items.LockedFields']
            },
            {
                // `/Users/{userId}/Items/{itemId}`: set_watched's target read.
                fixture: 'test/fixtures/emby/watch-target.json',
                fields: ['Type', 'Name', 'UserData.Played']
            },
            {
                // Emby spells the key `MusicBrainzArtist`, as Jellyfin does.
                fixture: 'test/fixtures/emby/album-artists.json',
                fields: ['Items.Id', 'Items.Name', 'Items.ProviderIds.MusicBrainzArtist']
            }
        ]
    },
    seerr: {
        spec: 'specs/seerr.json',
        dependencies: [
            { path: '/status', method: 'get', fixture: 'test/fixtures/seerr/status.json', fields: ['version'] },
            { path: '/user', method: 'get', fixture: 'test/fixtures/seerr/user.json', fields: ['results'] },
            {
                path: '/request',
                method: 'get',
                // `results.media.tvdbId` is read as the diagnose matcher's
                // fallback when a request carries no tmdbId (Task 7 Finding
                // B). Present but null on every recorded row, since the
                // capture happens to hold only movie requests — nullability
                // is confirmed against specs/seerr.json's MediaInfo schema.
                fixture: 'test/fixtures/seerr/request.json',
                fields: ['results', 'results.media.tvdbId']
            },
            { path: '/discover/movies', method: 'get', fixture: 'test/fixtures/seerr/discover-movies.json', fields: ['results'] },
            {
                // No `path`: specs/seerr.json documents a bare array, and the
                // live service answers with `pageInfo` and `results`.
                fixture: 'test/fixtures/seerr/log.json',
                fields: ['pageInfo.results', 'results.timestamp', 'results.level', 'results.label', 'results.message', 'results.errorMessage']
            }
        ]
    },
    // Bazarr, SABnzbd, Transmission, qBittorrent and Plex publish no OpenAPI document,
    // so the nightly job cannot see their drift. Fixture-only by necessity.
    bazarr: {
        dependencies: [
            { fixture: 'test/fixtures/bazarr/system-status.json', fields: ['data.bazarr_version'] },
            { fixture: 'test/fixtures/bazarr/log.json', fields: ['data.timestamp', 'data.type', 'data.message'] },
            // `status` is "Good" with a capital G; `retry` is "-" when idle.
            { fixture: 'test/fixtures/bazarr/providers.json', fields: ['data.name', 'data.status', 'data.retry'] },
            {
                fixture: 'test/fixtures/bazarr/movies-wanted.json',
                fields: ['data.radarrId', 'data.title', 'data.sceneName', 'data.missing_subtitles']
            },
            {
                // `episode_number` is a combined "5x2" string — there are no
                // separate season and episode fields.
                fixture: 'test/fixtures/bazarr/episodes-wanted.json',
                fields: ['data.sonarrEpisodeId', 'data.seriesTitle', 'data.episode_number', 'data.missing_subtitles']
            },
            {
                fixture: 'test/fixtures/bazarr/movies-wanted-one.json',
                fields: ['data.radarrId', 'data.title', 'data.sceneName', 'data.missing_subtitles']
            },
            {
                // `episodes/wanted` ignores `seriesid[]`; `episodes` honours it and carries
                // the numbers separately, but no series title (that is `series-one`).
                fixture: 'test/fixtures/bazarr/episodes-series.json',
                fields: [
                    'data.sonarrEpisodeId',
                    'data.sonarrSeriesId',
                    'data.title',
                    'data.season',
                    'data.episode',
                    'data.sceneName',
                    'data.missing_subtitles'
                ]
            },
            { fixture: 'test/fixtures/bazarr/series-one.json', fields: ['data.sonarrSeriesId', 'data.title'] }
        ]
    },
    sabnzbd: {
        dependencies: [
            { fixture: 'test/fixtures/sabnzbd/version.json', fields: ['version'] },
            { fixture: 'test/fixtures/sabnzbd/queue.json', fields: ['queue.diskspace1', 'queue.diskspacetotal1'] },
            // Hand-written from a live `mode=pause`, not captured: the capture
            // script only issues reads. The point of contracting a two-field
            // body is `status` itself — SABnzbd answers a *failure* with HTTP
            // 200 and `status: false`, so this is the field that tells a pause
            // that happened from one that did not.
            { fixture: 'test/fixtures/sabnzbd/pause.json', fields: ['status'] },
            { fixture: 'test/fixtures/sabnzbd/server-stats.json', fields: ['total', 'month', 'week', 'day', 'servers'] }
        ]
    },
    // Captured live from NZBGet 26.3. JSON-RPC with no published schema.
    // Disk sizes are split into Hi/Lo 32-bit halves; the adapter reads both.
    nzbget: {
        dependencies: [
            { fixture: 'test/fixtures/nzbget/version.json', fields: ['result'] },
            {
                fixture: 'test/fixtures/nzbget/status.json',
                fields: [
                    'result.DownloadRate',
                    'result.DownloadRateLo',
                    'result.DownloadRateHi',
                    'result.DownloadLimit',
                    'result.ServerPaused',
                    'result.DownloadPaused',
                    'result.Download2Paused',
                    'result.FreeDiskSpaceLo',
                    'result.FreeDiskSpaceHi',
                    'result.TotalDiskSpaceLo',
                    'result.TotalDiskSpaceHi'
                ]
            },
            {
                fixture: 'test/fixtures/nzbget/queue.json',
                fields: [
                    'result.NZBID',
                    'result.NZBName',
                    'result.NZBNicename',
                    'result.NZBFilename',
                    'result.Status',
                    'result.FileSizeLo',
                    'result.FileSizeHi',
                    'result.RemainingSizeLo',
                    'result.RemainingSizeHi',
                    'result.PausedSizeLo',
                    'result.PausedSizeHi',
                    'result.Parameters.Name',
                    'result.Parameters.Value'
                ]
            },
            {
                fixture: 'test/fixtures/nzbget/history.json',
                fields: [
                    'result.ID',
                    'result.NZBID',
                    'result.Kind',
                    'result.Name',
                    'result.NZBName',
                    'result.NZBNicename',
                    'result.DestDir',
                    'result.FinalDir',
                    'result.HistoryTime',
                    'result.Status',
                    'result.ParStatus',
                    'result.UnpackStatus',
                    'result.MoveStatus',
                    'result.ScriptStatus',
                    'result.DeleteStatus',
                    'result.MarkStatus',
                    'result.UrlStatus',
                    'result.Parameters.Name',
                    'result.Parameters.Value'
                ]
            },
            {
                // Most sections send empty lists, so option fields are checked in nzbget.test.ts.
                fixture: 'test/fixtures/nzbget/systemhealth.json',
                fields: ['result.Alerts', 'result.Sections.Name', 'result.Sections.Issues', 'result.Sections.Options', 'result.Sections.Subsections']
            },
            { fixture: 'test/fixtures/nzbget/log.json', fields: ['result.ID', 'result.Kind', 'result.Text'] }
        ]
    },
    transmission: {
        dependencies: [
            {
                fixture: 'test/fixtures/transmission/session-get.json',
                fields: ['result', 'arguments.version', 'arguments.download-dir', 'arguments.download-dir-free-space']
            },
            // Also hand-written from a live call. Same reason as SABnzbd's:
            // every Transmission failure arrives as HTTP 200, so `result` is
            // the only thing separating success from "no such torrent".
            { fixture: 'test/fixtures/transmission/torrent-stop.json', fields: ['result'] }
        ]
    },
    qbittorrent: {
        dependencies: [
            { fixture: 'test/fixtures/qbittorrent/version.json', fields: ['version'] },
            {
                fixture: 'test/fixtures/qbittorrent/torrents-info.json',
                fields: ['hash', 'name', 'state', 'size', 'amount_left', 'eta']
            },
            { fixture: 'test/fixtures/qbittorrent/maindata.json', fields: ['server_state.free_space_on_disk'] },
            { fixture: 'test/fixtures/qbittorrent/preferences.json', fields: ['save_path'] }
        ]
    },
    // Captured live from Deluge 2.2.0 with `npm run capture -- deluge`, run
    // once each with the daemon connected, the session paused, the Web UI
    // disconnected and the daemon stopped. Every answer is HTTP 200, so the
    // envelope's `result` and `error` are what the adapter reads first.
    // `not-authenticated.json` is hand-written from a live call: the capture
    // logs in before its first request.
    deluge: {
        dependencies: [
            { fixture: 'test/fixtures/deluge/web-connected.json', fields: ['result', 'error'] },
            { fixture: 'test/fixtures/deluge/web-disconnected.json', fields: ['result'] },
            { fixture: 'test/fixtures/deluge/not-authenticated.json', fields: ['error.code', 'error.message'] },
            { fixture: 'test/fixtures/deluge/login-refused.json', fields: ['result', 'error'] },
            { fixture: 'test/fixtures/deluge/unknown-method.json', fields: ['error.code', 'error.message'] },
            { fixture: 'test/fixtures/deluge/daemon-version.json', fields: ['result'] },
            { fixture: 'test/fixtures/deluge/hosts.json', fields: ['result'] },
            { fixture: 'test/fixtures/deluge/host-status-online.json', fields: ['result'] },
            { fixture: 'test/fixtures/deluge/host-status-offline.json', fields: ['result'] },
            {
                fixture: 'test/fixtures/deluge/config-values.json',
                fields: [
                    'result.download_location',
                    'result.max_download_speed',
                    'result.stop_seed_at_ratio',
                    'result.stop_seed_ratio',
                    'result.remove_seed_at_ratio'
                ]
            },
            { fixture: 'test/fixtures/deluge/free-space.json', fields: ['result'] },
            { fixture: 'test/fixtures/deluge/session-paused.json', fields: ['result'] },
            { fixture: 'test/fixtures/deluge/torrent-status-unknown.json', fields: ['result'] },
            // Every key the queue read asks for. Keyed by info hash, which the
            // capture numbers, so the first torrent stands for every row.
            {
                fixture: 'test/fixtures/deluge/torrents-status.json',
                fields: QUEUE_KEYS.map(key => `result.${'1'.repeat(40)}.${key === 'trackers' ? 'trackers.url' : key}`)
            }
        ]
    },
    // Captured live from Plex Media Server 1.43.3.10896 (issue #180) with
    // `npm run capture`. Every endpoint the adapter reads is contracted except
    // /matches (no capture yet) and allLeaves (covered by the section-listing capture).
    plex: {
        dependencies: [
            { fixture: 'test/fixtures/plex/identity.json', fields: ['MediaContainer.version'] },
            {
                fixture: 'test/fixtures/plex/accounts.json',
                fields: ['MediaContainer.Account', 'MediaContainer.Account.id', 'MediaContainer.Account.name']
            },
            {
                // #sections() backs listUserLibrary, listUserSeasons and
                // getScanState — refreshing/scannedAt feed getScanState directly.
                fixture: 'test/fixtures/plex/sections.json',
                fields: [
                    'MediaContainer.Directory',
                    'MediaContainer.Directory.key',
                    'MediaContainer.Directory.type',
                    'MediaContainer.Directory.refreshing',
                    'MediaContainer.Directory.scannedAt',
                    'MediaContainer.Directory.agent',
                    'MediaContainer.Directory.language'
                ]
            },
            {
                // getPlayback's now_playing half. User.id is the per-user
                // filter; Player.title becomes `device`.
                fixture: 'test/fixtures/plex/sessions.json',
                fields: [
                    'MediaContainer.Metadata',
                    'MediaContainer.Metadata.ratingKey',
                    'MediaContainer.Metadata.title',
                    'MediaContainer.Metadata.grandparentTitle',
                    'MediaContainer.Metadata.parentIndex',
                    'MediaContainer.Metadata.index',
                    'MediaContainer.Metadata.viewOffset',
                    'MediaContainer.Metadata.duration',
                    'MediaContainer.Metadata.User.id',
                    'MediaContainer.Metadata.Player.title'
                ]
            },
            {
                // getPlayback's resume half and getNextUp, split by viewOffset.
                // No User field on this endpoint — see #isResuming's doc comment.
                fixture: 'test/fixtures/plex/ondeck.json',
                fields: [
                    'MediaContainer.Metadata',
                    'MediaContainer.Metadata.ratingKey',
                    'MediaContainer.Metadata.title',
                    'MediaContainer.Metadata.grandparentTitle',
                    'MediaContainer.Metadata.parentIndex',
                    'MediaContainer.Metadata.index',
                    'MediaContainer.Metadata.viewOffset',
                    'MediaContainer.Metadata.duration'
                ]
            },
            {
                // getWatchHistory. lastViewedAt is read too (RawPlexItem), but
                // this capture's rows carry only viewedAt — the field the
                // adapter prefers — so lastViewedAt isn't contractable here.
                fixture: 'test/fixtures/plex/history.json',
                fields: [
                    'MediaContainer.Metadata',
                    'MediaContainer.Metadata.ratingKey',
                    'MediaContainer.Metadata.title',
                    'MediaContainer.Metadata.grandparentTitle',
                    'MediaContainer.Metadata.parentIndex',
                    'MediaContainer.Metadata.index',
                    'MediaContainer.Metadata.accountID',
                    'MediaContainer.Metadata.viewedAt'
                ]
            },
            {
                fixture: 'test/fixtures/plex/search.json',
                fields: [
                    'MediaContainer.Metadata',
                    'MediaContainer.Metadata.ratingKey',
                    'MediaContainer.Metadata.type',
                    'MediaContainer.Metadata.title',
                    'MediaContainer.Metadata.year',
                    'MediaContainer.Metadata.Guid',
                    'MediaContainer.Metadata.Guid.id'
                ]
            },
            {
                // listUserLibrary/listUserSeasons over a movie section.
                // viewCount/lastViewedAt aren't contracted: none of the 5
                // captured movies has ever been watched by this account, so
                // neither field survives into the fixture.
                fixture: 'test/fixtures/plex/section-all.json',
                fields: [
                    'MediaContainer.Metadata',
                    'MediaContainer.Metadata.ratingKey',
                    'MediaContainer.Metadata.title',
                    'MediaContainer.Metadata.year',
                    'MediaContainer.Metadata.Genre',
                    'MediaContainer.Metadata.Genre.tag',
                    'MediaContainer.Metadata.Guid',
                    'MediaContainer.Metadata.Guid.id',
                    'MediaContainer.Metadata.Media.Part.file'
                ]
            },
            {
                // listUserMusic. `type=8` is Plex's artist type, and the join
                // reads `Guid` for the mbid:// entry. One captured row has no
                // such guid, which is the real case: not every artist has one.
                fixture: 'test/fixtures/plex/section-artists.json',
                fields: [
                    'MediaContainer.Metadata.ratingKey',
                    'MediaContainer.Metadata.title',
                    'MediaContainer.Metadata.Genre.tag',
                    'MediaContainer.Metadata.Guid.id'
                ]
            },
            {
                // readEpisodeMetadata. Captured from a type=4 section listing;
                // allLeaves is assumed to return the same episode rows.
                fixture: 'test/fixtures/plex/section-episodes.json',
                fields: [
                    'MediaContainer.Metadata',
                    'MediaContainer.Metadata.ratingKey',
                    'MediaContainer.Metadata.type',
                    'MediaContainer.Metadata.title',
                    'MediaContainer.Metadata.parentIndex',
                    'MediaContainer.Metadata.index',
                    'MediaContainer.Metadata.Media.Part.file'
                ]
            },
            {
                // getMediaDetails. ratingKey comes from the caller, not the
                // body, so it is not read off this fixture.
                fixture: 'test/fixtures/plex/metadata-detail.json',
                fields: [
                    'MediaContainer.Metadata',
                    'MediaContainer.Metadata.type',
                    'MediaContainer.Metadata.title',
                    'MediaContainer.Metadata.year',
                    'MediaContainer.Metadata.summary',
                    'MediaContainer.Metadata.Guid',
                    'MediaContainer.Metadata.Guid.id',
                    'MediaContainer.Metadata.Media.Part.file',
                    'MediaContainer.Metadata.Media.Part.size',
                    'MediaContainer.Metadata.librarySectionID'
                ]
            }
        ]
    },
    // Reclaimerr publishes /api/v1/openapi.json; these fixtures are its live 0.6.5 answers.
    reclaimerr: {
        dependencies: [
            { path: '/api/v1', fixture: 'test/fixtures/reclaimerr/discovery.json', fields: ['granted_scopes'] },
            { path: '/api/v1/system', fixture: 'test/fixtures/reclaimerr/system.json', fields: ['status', 'version', 'has_main_media_server'] },
            {
                path: '/api/v1/stats',
                fixture: 'test/fixtures/reclaimerr/stats.json',
                fields: ['candidates_total', 'reclaimable_bytes', 'reclaimed_bytes_total', 'reclaimed_items_total', 'next_auto_delete_at', 'auto_delete_task_enabled']
            },
            { path: '/api/v1/rules', fixture: 'test/fixtures/reclaimerr/rules.json', fields: ['items.id', 'items.name', 'items.media_type', 'items.outcome', 'items.enabled'] },
            {
                path: '/api/v1/candidates',
                fixture: 'test/fixtures/reclaimerr/candidates.json',
                fields: [
                    'total_pages',
                    'items.id',
                    'items.media_type',
                    'items.scope',
                    'items.season_number',
                    'items.episode_number',
                    'items.title',
                    'items.year',
                    'items.tmdb_id',
                    'items.matched_rule_ids',
                    'items.reason',
                    'items.delete_operation',
                    'items.auto_delete_state',
                    'items.auto_delete_eligible_at',
                    'items.auto_delete_postponed_until',
                    'items.blockers',
                    'items.delete_attempts',
                    'items.last_delete_error'
                ]
            },
            {
                path: '/api/v1/protections',
                fixture: 'test/fixtures/reclaimerr/protections.json',
                fields: ['total_pages', 'items.media_type', 'items.scope', 'items.title', 'items.tmdb_id', 'items.permanent', 'items.expires_at', 'items.reason', 'items.active']
            },
            {
                path: '/api/v1/events',
                fixture: 'test/fixtures/reclaimerr/events.json',
                fields: ['has_more', 'next_cursor', 'items.id', 'items.type', 'items.occurred_at', 'items.payload.candidate.title', 'items.payload.candidate.tmdb_id', 'items.payload.candidate.media_type']
            }
        ]
    },
    // No vendored spec: Maintainerr serves its OpenAPI at runtime only (/api/swagger-json). These fixtures are its live 3.33.0 answers.
    maintainerr: {
        dependencies: [
            { path: '/api/app/status', fixture: 'test/fixtures/maintainerr/status.json', fields: ['version'] },
            { path: '/api/health', fixture: 'test/fixtures/maintainerr/health.json', fields: ['status', 'database'] },
            {
                path: '/api/collections',
                fixture: 'test/fixtures/maintainerr/collections.json',
                fields: ['id', 'title', 'isActive', 'arrAction', 'deleteAfterDays', 'type', 'totalSizeBytes', 'handledMediaAmount', 'handledMediaSizeBytes']
            },
            // Only its length is read: the capture had no exclusions, so no row shape is contracted.
            { path: '/api/rules/exclusion', fixture: 'test/fixtures/maintainerr/exclusions.json', fields: [] },
            { path: '/api/collections/media', fixture: 'test/fixtures/maintainerr/collection-media.json', fields: ['id', 'tmdbId', 'addDate', 'isManual', 'ruleEvaluationFailed'] },
            { path: '/api/collections/media', fixture: 'test/fixtures/maintainerr/collection-media-show.json', fields: ['id', 'tmdbId', 'addDate', 'isManual', 'ruleEvaluationFailed'] },
            {
                path: '/api/collections/media/{id}/content/{page}',
                fixture: 'test/fixtures/maintainerr/collection-content.json',
                fields: ['totalSize', 'items.id', 'items.mediaData.title', 'items.mediaData.year']
            },
            {
                path: '/api/collections/logs/{id}/content/{page}',
                fixture: 'test/fixtures/maintainerr/collection-logs.json',
                fields: ['totalSize', 'items.id', 'items.timestamp', 'items.message', 'items.type']
            }
        ]
    },
    // No vendored spec: Dispatcharr serves its OpenAPI at runtime only. These fixtures are its live 0.33.0 answers.
    dispatcharr: {
        dependencies: [
            { path: '/api/core/version/', fixture: 'test/fixtures/dispatcharr/version.json', fields: ['version'] },
            {
                path: '/api/m3u/accounts/',
                fixture: 'test/fixtures/dispatcharr/m3u-accounts.json',
                fields: [
                    'id',
                    'name',
                    'is_active',
                    'status',
                    'last_message',
                    'updated_at',
                    'refresh_interval',
                    'cron_expression',
                    'profiles.name',
                    'profiles.is_active',
                    'profiles.exp_date'
                ]
            },
            { path: '/api/epg/sources/', fixture: 'test/fixtures/dispatcharr/epg-sources.json', fields: ['id', 'name', 'is_active', 'status', 'last_message'] }
        ]
    },
    // No published spec. These fixtures are a live v1.6.1's answers, with no authentication set up.
    shelfmark: {
        dependencies: [
            { path: '/api/health', fixture: 'test/fixtures/shelfmark/health.json', fields: ['coordinator', 'status'] },
            { path: '/api/stats', fixture: 'test/fixtures/shelfmark/stats.json', fields: ['errors.failed_7d'] },
            { path: '/api/config', fixture: 'test/fixtures/shelfmark/config.json', fields: ['release_version'] },
            { path: '/api/metadata/search', fixture: 'test/fixtures/shelfmark/metadata-search.json', fields: ['books.provider', 'books.provider_id', 'books.title', 'books.authors', 'books.publish_year'] },
            { path: '/api/releases', fixture: 'test/fixtures/shelfmark/releases.json', fields: ['releases.source', 'releases.source_id', 'releases.title', 'releases.indexer', 'releases.format', 'releases.protocol', 'releases.size_bytes'] },
            { path: '/api/releases/download', fixture: 'test/fixtures/shelfmark/download.json', fields: ['status'] }
        ]
    },
    // Hand-written against fixtures captured live from v3.5.0 (2026-11-27). The public /api/v1 serves OpenAPI
    // at runtime; the adapter reads few enough fields that it is not vendored.
    suggestarr: {
        dependencies: [
            { path: '/api/health', fixture: 'test/fixtures/suggestarr/health.json', fields: ['arr', 'db', 'seer', 'tmdb', 'status'] },
            { path: '/api/v1/me', fixture: 'test/fixtures/suggestarr/me.json', fields: ['data.role'] },
            {
                path: '/api/v1/jobs',
                fixture: 'test/fixtures/suggestarr/jobs.json',
                fields: [
                    'data.id',
                    'data.name',
                    'data.job_type',
                    'data.enabled',
                    'data.media_type',
                    'data.schedule_value',
                    'data.max_results',
                    'data.max_requests_per_user',
                    'data.request_limit_window_hours',
                    // `filters.max_similar_movie` and `_tv` are read too, but only the Default Automation job
                    // carries them: a job made in the UI has `filters: {}` and falls back to the global setting.
                    'data.filters',
                    'meta.pages'
                ]
            },
            { path: '/api/v1/runs', fixture: 'test/fixtures/suggestarr/runs.json', fields: ['data.job_id', 'data.status', 'data.started_at', 'data.requested_count', 'data.error_message'] },
            {
                path: '/api/v1/requests',
                fixture: 'test/fixtures/suggestarr/requests.json',
                fields: ['data.tmdb_id', 'data.media_type', 'data.title', 'data.source_media_id', 'data.requested_at', 'meta.pages']
            },
            { path: '/api/v1/requests/stats', fixture: 'test/fixtures/suggestarr/requests-stats.json', fields: ['data.today', 'data.this_week', 'data.this_month', 'data.total'] },
            { path: '/api/v1/installation/stats', fixture: 'test/fixtures/suggestarr/installation-stats.json', fields: ['data.queue.failed'] }
        ]
    },
    // The v3.5.0 spec, vendored from the release. Fixtures are the maintainer's live v3.5.0.
    grimmory: {
        spec: 'specs/grimmory.json',
        dependencies: [
            { path: '/api/v1/healthcheck', fixture: 'test/fixtures/grimmory/healthcheck.json', fields: ['data.version'] },
            { path: '/api/v1/libraries', fixture: 'test/fixtures/grimmory/libraries.json', fields: ['id', 'name', 'watch'] },
            // A bare id-to-boolean map, so there is no named field to contract.
            { path: '/api/v1/libraries/health', fixture: 'test/fixtures/grimmory/libraries-health.json', fields: [] },
            { path: '/api/v1/app/books', fixture: 'test/fixtures/grimmory/app-books-page.json', fields: ['content', 'hasNext', 'totalElements', 'totalPages', 'content.id', 'content.title', 'content.authors', 'content.primaryFileType', 'content.fileSizeKb', 'content.primaryFileId', 'content.addedOn'] },
            { path: '/api/v1/app/books/search', fixture: 'test/fixtures/grimmory/app-books-search.json', fields: ['content', 'hasNext', 'totalElements', 'content.id', 'content.title', 'content.authors', 'content.publishedDate'] },
            {
                // `metadata.asin` is read too, but the captured book has none (absent, not null).
                path: '/api/v1/books/{bookId}',
                fixture: 'test/fixtures/grimmory/book.json',
                fields: [
                    'libraryId',
                    'libraryName',
                    'addedOn',
                    'alternativeFormats',
                    'metadataMatchScore',
                    'metadata.title',
                    'metadata.authors',
                    'metadata.publishedDate',
                    'metadata.seriesName',
                    'metadata.seriesNumber',
                    'metadata.isbn13',
                    'primaryFile.fileName',
                    'primaryFile.fileSizeKb',
                    'primaryFile.bookType'
                ]
            },
            { path: '/api/v1/bookdrop/notification', fixture: 'test/fixtures/grimmory/bookdrop-notification.json', fields: ['pendingCount'] },
            // `createdAt` is read here but not contracted: the captured Bookdrop was empty.
            { path: '/api/v1/bookdrop/files', fixture: 'test/fixtures/grimmory/bookdrop-files-pending.json', fields: ['content'] },
            { path: '/api/v1/version', fixture: 'test/fixtures/grimmory/version.json', fields: ['current', 'latest'] },
            // Admin-only. `content.userId` is null in the capture and the adapter does not read it.
            {
                path: '/api/v1/audit-logs',
                fixture: 'test/fixtures/grimmory/audit-logs.json',
                fields: ['content', 'page.totalElements', 'page.totalPages', 'content.action', 'content.entityType', 'content.entityId', 'content.description', 'content.createdAt']
            },
            { path: '/api/v1/metadata/providers', fixture: 'test/fixtures/grimmory/metadata-providers.json', fields: ['name', 'enabled'] },
            {
                path: '/api/v1/app/books',
                fixture: 'test/fixtures/grimmory/app-books-read.json',
                fields: ['content.readStatus', 'content.libraryId', 'content.metadataMatchScore', 'content.isbn13', 'content.allMetadataLocked']
            },
            {
                // `metadata.allMetadataLocked` is read too (absent counts as not locked), but the live book detail omits it; the spec declares it.
                path: '/api/v1/books/{bookId}',
                fixture: 'test/fixtures/grimmory/book-read.json',
                fields: [
                    'readStatus',
                    'metadata.titleLocked',
                    'metadata.authorsLocked',
                    'metadata.seriesNameLocked',
                    'metadata.seriesNumberLocked',
                    'metadata.categoriesLocked'
                ]
            },
            // Read-only server-side, but it fans out to external providers: never called by the integration run.
            {
                path: '/api/v1/books/{bookId}/metadata/prospective',
                method: 'post',
                fixture: 'test/fixtures/grimmory/metadata-prospective.json',
                fields: ['title', 'authors', 'isbn13', 'provider']
            },
            // The two write responses below are hand-made mocks: no live book was deleted or changed.
            { path: '/api/v1/books', method: 'delete', fixture: 'test/fixtures/grimmory/mock-books-delete.json', fields: ['deleted', 'failedFileDeletions'] },
            { path: '/api/v1/books/status', method: 'post', fixture: 'test/fixtures/grimmory/mock-books-status.json', fields: ['bookId', 'readStatus'] },
            { path: '/api/v1/bookdrop/files', fixture: 'test/fixtures/grimmory/mock-bookdrop-files-pending.json', fields: ['content.id', 'content.fileName', 'content.createdAt'] }
        ]
    }
};

describe('adapter contracts', () => {
    for (const [service, contract] of Object.entries(CONTRACTS)) {
        describe(service, () => {
            for (const dep of contract.dependencies) {
                const label = dep.path ?? dep.fixture.split('/').pop();

                it(`${label} still returns the fields the adapter reads`, () => {
                    const fixture = read(dep.fixture);
                    const missing = dep.fields.filter(f => !fixtureHasField(fixture, f));
                    expect(missing, `missing from the recorded response`).toEqual([]);
                });

                // Bound outside the closure: narrowing on `contract.spec` does
                // not survive into a callback TypeScript cannot prove runs now.
                const spec = contract.spec;
                const path = dep.path;
                const method = dep.method ?? 'get';

                if (spec !== undefined && path !== undefined) {
                    it(`${label} still declares those fields in the vendored spec`, () => {
                        const doc = read(spec);
                        const schema = resolveResponseSchema(doc, path, method);
                        expect(schema, `no ${method} ${path} in ${spec}`).toBeDefined();

                        const missing = dep.fields.filter(f => !specDeclaresField(doc, schema, f));
                        expect(missing, 'upstream renamed or removed a field we read').toEqual([]);
                    });
                }
            }
        });
    }
});

/** The `application/json` request body schema of an operation, or undefined when the spec declares none. */
function resolveRequestSchema(spec: unknown, path: string, method: string): unknown {
    const doc = spec as Record<string, never>;
    const operation = (doc.paths as Record<string, never> | undefined)?.[path]?.[method];
    if (operation === undefined) return undefined;

    const body = deref(doc, (operation as Record<string, never>).requestBody) as Record<string, never> | undefined;
    const content = body?.content as Record<string, never> | undefined;
    const media = content?.['application/json'] ?? Object.values(content ?? {})[0];
    return (media as Record<string, never> | undefined)?.schema;
}

describe('grimmory request bodies', () => {
    const spec = read('specs/grimmory.json');
    const bodies: Array<[string, string, string[]]> = [
        ['post', '/api/v1/books/{bookId}/metadata/prospective', ['bookId', 'providers', 'isbn', 'title', 'author']],
        [
            'put',
            '/api/v1/books/{bookId}/metadata',
            ['metadata', 'clearFlags', 'metadata.title', 'metadata.authors', 'metadata.seriesName', 'metadata.seriesNumber', 'metadata.categories', 'clearFlags.categories', 'clearFlags.seriesName']
        ],
        ['put', '/api/v1/books/metadata/toggle-field-locks', ['bookIds', 'fieldActions']],
        ['post', '/api/v1/bookdrop/files/discard', ['selectAll', 'selectedIds', 'excludedIds']],
        ['post', '/api/v1/books/status', ['bookIds', 'status']]
    ];

    for (const [method, path, fields] of bodies) {
        it(`${method} ${path} still declares the body fields the adapter sends`, () => {
            const schema = resolveRequestSchema(spec, path, method);
            expect(schema, `no JSON request body for ${method} ${path}`).toBeDefined();
            const missing = fields.filter(f => !specDeclaresField(spec, schema, f));
            expect(missing, 'upstream renamed or removed a field we send').toEqual([]);
        });
    }

    it('every Grimmory route the adapter writes to exists with that method', () => {
        const doc = spec as { paths: Record<string, Record<string, unknown>> };
        const routes: Array<[string, string]> = [
            ['put', '/api/v1/libraries/{libraryId}/refresh'],
            ['post', '/api/v1/bookdrop/rescan'],
            ...bodies.map(([method, path]): [string, string] => [method, path])
        ];
        const missing = routes.filter(([method, path]) => doc.paths[path]?.[method] === undefined).map(([method, path]) => `${method} ${path}`);
        expect(missing).toEqual([]);
    });

    it('the audit-log query takes action and from', () => {
        const doc = spec as { paths: Record<string, Record<string, { parameters?: Array<{ name: string }> }>> };
        const names = (doc.paths['/api/v1/audit-logs']?.get?.parameters ?? []).map(p => p.name);
        expect(names).toEqual(expect.arrayContaining(['action', 'from']));
    });

    // The live capture holds only BOOK_DELETED rows, so the other actions get_history
    // reads are pinned to the spec's action enum: a rename upstream fails here.
    it('every audit action get_history reads is one Grimmory declares', () => {
        const doc = spec as { paths: Record<string, Record<string, { parameters?: Array<{ name: string; schema?: { enum?: string[] } }> }>> };
        const declared = (doc.paths['/api/v1/audit-logs']?.get?.parameters ?? []).find(p => p.name === 'action')?.schema?.enum ?? [];
        expect(declared).toEqual(expect.arrayContaining(Object.keys(GRIMMORY_HISTORY_ACTIONS)));
    });
});

describe('uncaptured custom-format response fields in vendored specs', () => {
    const cases: Array<[string, string, string[]]> = [
        [
            'specs/radarr.json',
            '/api/v3/moviefile/{id}',
            ['id', 'size', 'quality.quality.name', 'mediaInfo.audioLanguages', 'customFormats.id', 'customFormats.name', 'customFormatScore']
        ],
        [
            'specs/radarr.json',
            '/api/v3/history',
            [
                'records.customFormats.id',
                'records.customFormats.name',
                'records.customFormatScore',
                'records.quality.quality.id',
                'records.quality.quality.name',
                'records.quality.quality.source',
                'records.quality.quality.resolution',
                'records.quality.quality.modifier'
            ]
        ],
        [
            'specs/sonarr.json',
            '/api/v3/episodefile',
            ['id', 'size', 'quality.quality.name', 'mediaInfo.audioLanguages', 'customFormats.id', 'customFormats.name', 'customFormatScore']
        ],
        [
            'specs/sonarr.json',
            '/api/v3/history',
            [
                'records.customFormats.id',
                'records.customFormats.name',
                'records.customFormatScore',
                'records.quality.quality.id',
                'records.quality.quality.name',
                'records.quality.quality.source',
                'records.quality.quality.resolution'
            ]
        ],
        [
            'specs/whisparr.json',
            '/api/v3/episodefile',
            ['id', 'size', 'quality.quality.name', 'mediaInfo.audioLanguages', 'customFormats.id', 'customFormats.name', 'customFormatScore']
        ],
        [
            'specs/whisparr.json',
            '/api/v3/history',
            ['records.customFormats.id', 'records.customFormats.name', 'records.customFormatScore']
        ]
    ];

    for (const [specFile, path, fields] of cases) {
        it(`${specFile} GET ${path} declares the custom-format and quality fields we read`, () => {
            const doc = read(specFile);
            const schema = resolveResponseSchema(doc, path, 'get');
            expect(schema, `no get ${path} in ${specFile}`).toBeDefined();
            const missing = fields.filter(f => !specDeclaresField(doc, schema, f));
            expect(missing, 'upstream renamed or removed a field we read').toEqual([]);
        });
    }
});

describe('fixtureHasField', () => {
    it('finds a top-level field on an object response', () => {
        expect(fixtureHasField({ version: '1.0' }, 'version')).toBe(true);
    });

    it('checks the first element of an array response', () => {
        expect(fixtureHasField([{ freeSpace: 1 }], 'freeSpace')).toBe(true);
    });

    it('walks a dotted path', () => {
        expect(fixtureHasField({ a: { b: 2 } }, 'a.b')).toBe(true);
    });

    it('reports a missing field', () => {
        expect(fixtureHasField({ a: 1 }, 'b')).toBe(false);
    });

    it('treats an empty array as unable to confirm, not as confirmed', () => {
        // This is why the health dependencies are absent rather than passing.
        expect(fixtureHasField([], 'anything')).toBe(false);
    });

    // Whole-phase review item 6: a field a real service only populates on
    // some rows (Radarr's movieFile, present only once a movie has a file)
    // must still be contractable against a whole-library array fixture whose
    // first element happens not to carry it.
    it('finds a field present on a later element, not just the first, of an array response', () => {
        expect(fixtureHasField([{ hasFile: false }, { hasFile: true, movieFile: { size: 1 } }], 'movieFile.size')).toBe(true);
    });

    it('still reports false when no element of the array carries the field, not just the first', () => {
        expect(fixtureHasField([{ a: 1 }, { a: 2 }, { a: 3 }], 'movieFile.size')).toBe(false);
    });
});

describe('specDeclaresField', () => {
    const spec = {
        components: {
            schemas: {
                Item: { properties: { Id: { type: 'string' }, UserData: { $ref: '#/components/schemas/UserData' } } },
                UserData: { properties: { Played: { type: 'boolean' } } },
                Page: { properties: { Items: { type: 'array', items: { $ref: '#/components/schemas/Item' } } } }
            }
        }
    };

    it('finds a top-level property', () => {
        expect(specDeclaresField(spec, { properties: { version: {} } }, 'version')).toBe(true);
    });

    it('walks into an array of $refs', () => {
        expect(specDeclaresField(spec, { $ref: '#/components/schemas/Page' }, 'Items.Id')).toBe(true);
    });

    it('walks two $refs deep', () => {
        expect(specDeclaresField(spec, { $ref: '#/components/schemas/Page' }, 'Items.UserData.Played')).toBe(true);
    });

    it('reports a leaf the spec does not declare, even when its parents exist', () => {
        expect(specDeclaresField(spec, { $ref: '#/components/schemas/Page' }, 'Items.UserData.Watched')).toBe(false);
    });

    it('merges the branches of a composition', () => {
        const schema = { allOf: [{ properties: { a: {} } }, { properties: { b: {} } }] };
        expect(specDeclaresField(spec, schema, 'b')).toBe(true);
    });

    it('reports false rather than throwing when a segment bottoms out on a scalar', () => {
        expect(specDeclaresField(spec, { properties: { version: { type: 'string' } } }, 'version.major')).toBe(false);
    });
});

describe('mark_history_failed spec contracts', () => {
    it.each([
        ['radarr', '/api/v3'],
        ['sonarr', '/api/v3'],
        ['whisparr', '/api/v3'],
        ['lidarr', '/api/v1']
    ] as const)('%s declares POST %s/history/failed/{id}, GET %s/history downloadId filter, and GET %s/config/downloadclient Redownload Failed fields', (service, apiRoot) => {
        const doc = read(`specs/${service}.json`) as {
            paths?: Record<string, Record<string, { parameters?: { name?: string; in?: string }[] }>>;
        };
        expect(doc.paths?.[`${apiRoot}/history/failed/{id}`]?.['post'], `${service} lost POST ${apiRoot}/history/failed/{id}`).toBeDefined();
        const historyParams = doc.paths?.[`${apiRoot}/history`]?.['get']?.parameters ?? [];
        expect(
            historyParams.some(p => p.in === 'query' && p.name === 'downloadId'),
            `${service} lost GET ${apiRoot}/history query parameter downloadId`
        ).toBe(true);
        const cfgSchema = resolveResponseSchema(doc, `${apiRoot}/config/downloadclient`, 'get');
        expect(cfgSchema, `${service} lost GET ${apiRoot}/config/downloadclient`).toBeDefined();
        expect(specDeclaresField(doc, cfgSchema, 'autoRedownloadFailed')).toBe(true);
        expect(specDeclaresField(doc, cfgSchema, 'autoRedownloadFailedFromInteractiveSearch')).toBe(true);
    });
});

describe('manage_tag spec contracts', () => {
    it.each([
        ['radarr', '/api/v3', 'movieIds', 'releaseProfileIds'],
        ['sonarr', '/api/v3', 'seriesIds', 'restrictionIds'],
        ['lidarr', '/api/v1', 'artistIds', 'restrictionIds']
    ] as const)(
        '%s declares GET/POST %s/tag, PUT/DELETE %s/tag/{id}, and GET %s/tag/detail usage fields',
        (service, apiRoot, mediaField, ruleField) => {
            const doc = read(`specs/${service}.json`) as {
                paths?: Record<string, Record<string, unknown>>;
            };
            expect(doc.paths?.[`${apiRoot}/tag`]?.['get'], `${service} lost GET ${apiRoot}/tag`).toBeDefined();
            expect(doc.paths?.[`${apiRoot}/tag`]?.['post'], `${service} lost POST ${apiRoot}/tag`).toBeDefined();
            expect(doc.paths?.[`${apiRoot}/tag/{id}`]?.['put'], `${service} lost PUT ${apiRoot}/tag/{id}`).toBeDefined();
            expect(doc.paths?.[`${apiRoot}/tag/{id}`]?.['delete'], `${service} lost DELETE ${apiRoot}/tag/{id}`).toBeDefined();

            const detailSchema = resolveResponseSchema(doc, `${apiRoot}/tag/detail`, 'get');
            expect(detailSchema, `${service} lost GET ${apiRoot}/tag/detail`).toBeDefined();
            for (const field of ['id', 'label', mediaField, ruleField, 'indexerIds', 'notificationIds', 'delayProfileIds', 'importListIds', 'downloadClientIds', 'autoTagIds']) {
                expect(specDeclaresField(doc, detailSchema, field), `${service} lost ${field} on TagDetailsResource`).toBe(true);
            }
        }
    );
});
