/**
 * Captures real API responses into test/fixtures/ so CI needs no live media
 * stack (design spec §17). Run by the maintainer, never in CI.
 *
 *   npm run capture                        # reads ./config/config.yaml
 *   ARR_MCP_CAPTURE_CONFIG=/path npm run capture
 *
 * Credentials are read from the config file and never printed. Redaction is
 * secrets-only by decision (Phase 2 design §7): real titles, usernames, LAN
 * addresses and mount paths are published.
 */
import { listInstances } from '../src/config/instances.ts';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadConfig } from '../src/config/load.ts';
import type { Config, ServiceId } from '../src/config/schema.ts';
import {
    apiKeyHeader,
    basicAuth,
    delugeSession,
    embyToken,
    plexToken,
    grimmorySession,
    qbittorrentSession,
    noAuth,
    queryParamKey,
    transmissionRpc,
    type AuthStrategy
} from '../src/core/auth.ts';
import { parseEventStream } from '../src/core/eventStream.ts';
import { ServiceHttp } from '../src/core/http.ts';
import { EMBY } from '../src/services/emby.ts';
import { JELLYFIN } from '../src/services/jellyfin.ts';
import { parseServiceFilter } from './lib/captureArgs.ts';
import { anonymiseSessions } from './lib/jellyfinCapture.ts';
import { anonymiseArrHistory, pickHistory } from './lib/arrHistoryCapture.ts';
import { IndexerScrubber } from './lib/prowlarrCapture.ts';
import { DELUGE_ENDPOINTS } from './lib/delugeCapture.ts';
import { anonymiseActivityLog, anonymiseLogUser, EmbyScrubber } from './lib/embyCapture.ts';
import {
    anonymiseLidarrAlbum,
    anonymiseLidarrArtist,
    anonymiseLidarrBlocklistRow,
    anonymiseLidarrHistoryRow,
    anonymiseLidarrQueueRow,
    lidarrAlbumPath,
    lidarrArtistDetailPath,
    lidarrCalendarPath,
    lidarrReleasePath,
    LIDARR_STATIC_PATHS
} from './lib/lidarrCapture.ts';
import { anonymiseDispatcharr } from './lib/dispatcharrCapture.ts';
import { anonymiseGrimmory } from './lib/grimmoryCapture.ts';
import { anonymiseShelfmarkConfig, anonymiseShelfmarkHistory, anonymiseShelfmarkReleases, anonymiseShelfmarkSearch, anonymiseShelfmarkSnapshot, anonymiseShelfmarkStatus } from './lib/shelfmarkCapture.ts';
import {
    anonymiseArrHealth,
    anonymiseArrLog,
    anonymiseBazarrLog,
    anonymiseSeerrLog,
    anonymiseImages,
    anonymisePlexAccounts,
    anonymisePlexHistory,
    anonymisePlexIdentity,
    anonymisePlexSections,
    anonymiseNzbgetHealth,
    anonymiseNzbgetLog,
    anonymiseNzbgetRows,
    anonymiseNzbgetStatus,
    createAccountIdMapper,
    fakeTrackerHosts,
    hostsInAuthorityPosition,
    hostsOf,
    neutralisePlexWatchState,
    redact,
    secretParams,
    redactHosts,
    redactPlexLibraryListing,
    redactPlexSessions,
    isRow,
    replaceIfString,
    secretsOf,
    synthesisePlexFilePaths,
    ANONYMOUS_URL,
    type Row
} from './lib/redact.ts';
import {
    firstPartBearingSectionAll,
    firstRatingKeyWithPart,
    PLEX_TYPE_EPISODE,
    plexAccountsPath,
    plexHistoryPath,
    plexOnDeckPath,
    plexSearchPath,
    plexSectionAllPath,
    sectionKeys
} from './lib/plexCapture.ts';

/**
 * `path` may be a function when the endpoint needs an id from something
 * captured earlier: Sonarr's episode list needs a series id, and inventing
 * one would capture a 404 rather than a shape. It receives the fixtures
 * captured so far for the same service, keyed by endpoint name, and returning
 * undefined skips the endpoint with a reason rather than guessing.
 */
type Endpoint = {
    name: string;
    path?: string | ((captured: Map<string, unknown>) => string | undefined);
    body?: unknown;
    /** The response is a bare string rather than JSON (qBittorrent only).
     *  `anonymise` is what shapes it into something writable as a fixture. */
    text?: boolean;
    anonymise?: (body: unknown) => unknown;
    /**
     * An override for endpoints that need more than one request to decide
     * what to capture: `plex/section-all` walks sections looking for a
     * Part-bearing one (see N5) rather than fetching a single fixed path.
     * Takes over the request entirely: `path`/`body`/`text` are ignored when
     * this is set, and it returns undefined to skip the endpoint the same
     * way an undefined `path` does.
     */
    fetch?: (http: ServiceHttp, captured: Map<string, unknown>) => Promise<{ path: string; body: unknown } | undefined>;
};

/** First numeric `id` in an array-shaped fixture. */
const firstId = (body: unknown): number | undefined => {
    const rows = Array.isArray(body) ? body : [];
    const row = rows[0] as { id?: unknown } | undefined;
    return typeof row?.id === 'number' ? row.id : undefined;
};

/** First numeric `field` in a captured Bazarr `{ data: [...] }` list. */
const firstBazarrId = (body: unknown, field: string): number | undefined => {
    const rows = (body as { data?: unknown } | undefined)?.data;
    const row = (Array.isArray(rows) ? rows[0] : undefined) as Record<string, unknown> | undefined;
    return typeof row?.[field] === 'number' ? row[field] : undefined;
};

/**
 * First series in a captured `series` fixture that actually has files on disk.
 *
 * Deliberately not `firstId`: `/episodefile?seriesId=` for a series with
 * nothing downloaded answers `[]`, and an empty array is a fixture that guards
 * nothing: the contract test would pass forever whatever upstream renamed.
 * Undefined when no captured series has a file, like every other helper here,
 * so the endpoint is skipped with a reason rather than capturing a shape that
 * does not exist.
 */
const firstSeriesWithFiles = (body: unknown): number | undefined => {
    const rows = Array.isArray(body) ? body : [];
    for (const row of rows as { id?: unknown; statistics?: { episodeFileCount?: unknown } }[]) {
        const files = row.statistics?.episodeFileCount;
        if (typeof row.id === 'number' && typeof files === 'number' && files > 0) return row.id;
    }
    return undefined;
};

/**
 * The user Emby's per-user captures read as: the first who is not an
 * administrator, else the first. The API key's own administrator is often an
 * account nobody watches on, and a per-user fixture from a user with no watch
 * state has no rows to contract against.
 */
const embyViewer = (captured: Map<string, unknown>): string | undefined => {
    const users = captured.get('users');
    if (!Array.isArray(users)) return undefined;
    type User = { Id?: string; Policy?: { IsAdministrator?: boolean } };
    const viewer = (users as User[]).find(u => u.Policy?.IsAdministrator === false) ?? (users as User[])[0];
    return viewer?.Id;
};

const embyScrubber = new EmbyScrubber();
/** A session's user, which the scrub has made `User 2`, in the `userN` shape the fixture guard asks of a `UserName`. */
const userNameOf = (name: string, fallback: number): string => `user${/^User (\d+)$/.exec(name)?.[1] ?? fallback}`;
/** The scrub every Emby capture gets (see `EmbyScrubber`), then the endpoint's own anonymiser. */
const scrubbed = (endpoints: Endpoint[]): Endpoint[] =>
    endpoints.map(e => ({ ...e, anonymise: body => (e.anonymise ?? (b => b))(embyScrubber.scrub(body)) }));

/**
 * The captured series most likely to actually enumerate episodes.
 *
 * Deliberately not the *first* series: a Jellyfin `Series` row exists whether
 * or not any episode of it is present, and `/Shows/{id}/Episodes` for one with
 * none answers `TotalRecordCount: 0`, a fixture that guards nothing, for the
 * same reason `test/contract.test.ts` refuses to contract an empty queue.
 * `UnplayedItemCount` is the only episode count `items-library` already asks
 * for, so the row with the most unwatched episodes is the one picked.
 */
const richestSeriesId = (body: unknown): string | undefined => {
    type SeriesRow = { Id?: unknown; Type?: unknown; UserData?: { UnplayedItemCount?: unknown } };
    const items = (body as { Items?: SeriesRow[] }).Items;
    const unplayed = (row: SeriesRow) =>
        typeof row.UserData?.UnplayedItemCount === 'number' ? row.UserData.UnplayedItemCount : 0;

    const best = (Array.isArray(items) ? items : [])
        .filter(i => i.Type === 'Series' && typeof i.Id === 'string')
        .sort((a, b) => unplayed(b) - unplayed(a))[0];
    return best?.Id as string | undefined;
};

/**
 * Identity scrubbing, which is a different job from secret redaction above.
 *
 * Redaction removes credentials. This removes *who and where you are*: account
 * names, email addresses, and the indexers you subscribe to. None of it is a
 * secret, all of it is permanent once committed to a public repository.
 *
 * It is deliberately declared per endpoint rather than by key name. `Name` is
 * an identity on `/Users` and a scheduled task on `/ScheduledTasks`, and a
 * blanket rule on the key would destroy the fixture that tells us which task
 * scans the library.
 */

/**
 * Watch history is the one genuinely personal thing in the fixture set: the
 * library titles are already public in radarr/movie.json, but who has watched
 * what is not. Keys and types are preserved, which is all the contract test
 * reads; the values are synthetic.
 *
 * A live 10.11.11 response carries more per-item watch signal than
 * Played/PlayCount/LastPlayedDate: PlaybackPositionTicks (exact resume point),
 * PlayedPercentage and UnplayedItemCount (partial series progress) and
 * IsFavorite are all real behavioural data that the adapter never reads, so
 * they are neutralised here too rather than left to leak past the three fields
 * the adapter does.
 */
const neutraliseWatchState = (body: unknown): unknown => {
    const page = body as { Items?: Row[] };
    if (!Array.isArray(page.Items)) return body;
    return {
        ...page,
        Items: page.Items.map((item, i) => ({
            ...item,
            UserData:
                item.UserData === undefined
                    ? undefined
                    : {
                          ...(item.UserData as Row),
                          Played: i % 2 === 0,
                          PlayCount: i % 2 === 0 ? 1 : 0,
                          LastPlayedDate: undefined,
                          PlaybackPositionTicks: 0,
                          IsFavorite: false,
                          ...('PlayedPercentage' in (item.UserData as Row)
                              ? { PlayedPercentage: i % 2 === 0 ? 100 : 0 }
                              : {}),
                          ...('UnplayedItemCount' in (item.UserData as Row)
                              ? { UnplayedItemCount: i % 2 === 0 ? 0 : 1 }
                              : {})
                      }
        }))
    };
};

/**
 * Resume rows, neutralised without contradicting the endpoint.
 *
 * `neutraliseWatchState` zeroes `PlaybackPositionTicks` and drops
 * `LastPlayedDate`. On a resumable set that would produce a fixture no
 * `/UserItems/Resume` could ever return, and drop the two fields
 * `getPlayback` reads for `percentComplete` and `lastPlayed`. A fixed
 * position and date keep the shape honest while carrying no real watch
 * history.
 */
const neutraliseResumeState = (body: unknown): unknown => {
    const page = body as { Items?: Row[] };
    if (!Array.isArray(page.Items)) return body;
    return {
        ...page,
        Items: page.Items.map((item, i) => ({
            ...item,
            UserData:
                item.UserData === undefined
                    ? undefined
                    : {
                          ...(item.UserData as Row),
                          Played: false,
                          PlayCount: 1,
                          IsFavorite: false,
                          LastPlayedDate: `2026-01-0${i + 1}T20:00:00.0000000Z`,
                          // Zero stays zero: Emby puts a series' next episode
                          // in this read at position zero, and that zero is
                          // what tells it from a part-watched row.
                          PlaybackPositionTicks: (item.UserData as Row).PlaybackPositionTicks === 0 ? 0 : 18_000_000_000 * (i + 1),
                          ...('PlayedPercentage' in (item.UserData as Row) ? { PlayedPercentage: 25 * (i + 1) } : {})
                      }
        }))
    };
};

/** Shared by Prowlarr, Radarr and Sonarr, so an indexer keeps its stand-in in every fixture of one run. */
const indexerScrubber = new IndexerScrubber();

/** A few rows of each type in `codes`, the grabs first. Each service numbers its event types its own way. */
const arrHistory = (codes: readonly number[]): Endpoint => ({
    name: 'history',
    fetch: async http => {
        const path = '/api/v3/history';
        const pages: Row[][] = [];
        for (const code of codes) {
            const page = await http.get<{ records?: Row[] }>(`${path}?page=1&pageSize=100&sortKey=date&sortDirection=descending&eventType=${code}`);
            pages.push(page.records ?? []);
        }
        return { path, body: { records: pickHistory(pages) } };
    },
    anonymise: body => anonymiseArrHistory(body, name => indexerScrubber.name(name))
});

/**
 * An episode file names where the user keeps their media and who they take it
 * from, the same class of thing as an indexer name, and permanent once it is
 * in a public repository.
 *
 * The scrubbed list is every string-valued path- or release-shaped property on
 * Sonarr's own `EpisodeFileResource` (`specs/sonarr.json`): `path` (absolute,
 * so it carries the whole library layout), `relativePath` (the folder and file
 * naming scheme), `sceneName` (the release name, which names the group, the
 * tracker's conventions and often the uploader) and `releaseGroup`.
 * `originalFilePath` and `sourcePath` are not on the 4.0 schema but are
 * emitted by some import paths, and an unrecognised key surviving is worse
 * than a known one rewritten twice.
 *
 * Everything else is left exactly as captured, because it is the shape the
 * contract test reads and none of it is identifying: `id`, `seriesId`,
 * `seasonNumber`, `size`, `dateAdded`, `quality`, `languages`, `mediaInfo`,
 * `customFormats`, `customFormatScore`, `indexerFlags`, `releaseType`,
 * `qualityCutoffNotMet`. Values are replaced rather than dropped, so each
 * field keeps its presence and its type.
 */
function anonymiseEpisodeFile(row: Row, index: number): Row {
    const n = String(index + 1).padStart(2, '0');
    const file = `Series.Title.S01E${n}.1080p.WEB-DL.x264-GROUP`;
    return {
        ...row,
        path: replaceIfString(row.path, `/media/tv/Series Title/Season 01/${file}.mkv`),
        relativePath: replaceIfString(row.relativePath, `Season 01/${file}.mkv`),
        originalFilePath: replaceIfString(row.originalFilePath, `Series Title/Season 01/${file}.mkv`),
        sourcePath: replaceIfString(row.sourcePath, `/downloads/${file}/${file}.mkv`),
        sceneName: replaceIfString(row.sceneName, file),
        releaseGroup: replaceIfString(row.releaseGroup, 'GROUP')
    };
}

/** A torrent name is a release name, and an info hash identifies the release
 *  exactly; both say what the user is downloading. `infohash_v1`/`_v2` repeat
 *  `hash`, `root_path` repeats the name, and `comment` is whatever the uploader
 *  wrote: on a private tracker, a URL with the account's ids in it. */
function anonymiseTorrent(row: Row, index: number, trackerHost: (url: unknown) => string): Row {
    const n = index + 1;
    const hash = String(n).repeat(64);
    return {
        ...row,
        name: replaceIfString(row.name, `Release.Name.${n}.1080p.WEB-DL.x264-GROUP`),
        hash: replaceIfString(row.hash, hash.slice(0, 40)),
        infohash_v1: replaceIfString(row.infohash_v1, hash.slice(0, 40)),
        infohash_v2: replaceIfString(row.infohash_v2, hash),
        comment: replaceIfString(row.comment, ''),
        root_path: replaceIfString(row.root_path, `/downloads/release-${n}`),
        save_path: replaceIfString(row.save_path, '/downloads'),
        content_path: replaceIfString(row.content_path, `/downloads/release-${n}`),
        download_path: replaceIfString(row.download_path, '/downloads'),
        magnet_uri: replaceIfString(row.magnet_uri, 'magnet:?xt=urn:btih:__REDACTED__'),
        // One fake host per real one, so a per-tracker grouping still groups (#531).
        tracker: replaceIfString(row.tracker, row.tracker === '' ? '' : `https://${trackerHost(row.tracker)}/announce`),
        category: replaceIfString(row.category, 'category'),
        tags: replaceIfString(row.tags, '')
    };
}

/** One torrent per distinct state, at most five: a seeding server holds
 *  hundreds and the fixture grew by 35,900 lines, but the adapter's state
 *  mapping only needs each state seen once. */
const anonymiseTorrents = (body: unknown): unknown => {
    if (!Array.isArray(body)) return body;
    const seen = new Set<unknown>();
    const kept = (body as Row[]).filter(row => !seen.has(row.state) && seen.add(row.state));
    const trackerHost = fakeTrackerHosts();
    return kept.slice(0, 5).map((row, i) => anonymiseTorrent(row, i, trackerHost));
};

/** Jellyfin's `/System/Info` carries the name its owner gave the server. */
const anonymiseServerName = (body: unknown): unknown =>
    isRow(body) ? { ...body, ServerName: replaceIfString(body.ServerName, 'Server 1') } : body;

function anonymiseSeerrUser(row: Row, index: number): Row {
    const n = index + 1;
    return {
        ...row,
        email: replaceIfString(row.email, `user${n}@example.test`),
        username: replaceIfString(row.username, `user${n}`),
        plexUsername: replaceIfString(row.plexUsername, `user${n}`),
        jellyfinUsername: replaceIfString(row.jellyfinUsername, `user${n}`),
        displayName: replaceIfString(row.displayName, `User ${n}`),
        // A gravatar URL embeds a hash of the email address, so leaving it
        // would undo the line above.
        avatar: replaceIfString(row.avatar, '/avatarproxy/anonymous')
    };
}

/**
 * A Seerr request row names two people, the requester and whoever last
 * modified it; both are identity. The row is the same shape in the request
 * list, in `/request/{id}` and nested under a title's `mediaInfo.requests`.
 */
function anonymiseSeerrRequest(r: Row, i: number): Row {
    return {
        ...r,
        requestedBy: anonymiseSeerrUser((r.requestedBy ?? {}) as Row, i),
        ...(isRow(r.modifiedBy) ? { modifiedBy: anonymiseSeerrUser(r.modifiedBy, i) } : {})
    };
}

/** tmdbId of the first captured `request` row of the given media type. */
const seerrTmdbIdOf = (mediaType: 'movie' | 'tv') => (captured: Map<string, unknown>): number | undefined => {
    const results = (captured.get('request') as { results?: Row[] } | undefined)?.results;
    const row = Array.isArray(results)
        ? results.find(r => isRow(r.media) && r.media.mediaType === mediaType && typeof r.media.tmdbId === 'number')
        : undefined;
    return isRow(row?.media) ? (row.media.tmdbId as number) : undefined;
};

/** Anonymise every request nested under a title's `mediaInfo.requests`. */
const anonymiseSeerrTitle = (body: unknown): unknown => {
    const title = body as Row;
    const info = title.mediaInfo;
    if (!isRow(info) || !Array.isArray(info.requests)) return body;
    return { ...title, mediaInfo: { ...info, requests: (info.requests as Row[]).map(anonymiseSeerrRequest) } };
};

/**
 * Whisparr is the one service here whose *library* is the sensitive part.
 *
 * Everywhere else the fixtures carry film and series titles that are already
 * public facts, so only paths, release names and account identities are
 * scrubbed. Here the title, the studio, the artwork URL and the external id all
 * say what the operator's library holds, so every row-bearing endpoint is
 * anonymised rather than only the file-shaped ones.
 *
 * Values are replaced, never dropped. The contract test reads the shape, so
 * every key and every type has to survive the pass.
 *
 * External ids go with the titles. A real `tvdbId` resolves to a real TPDB
 * site, so it still names the content by reference once the title is gone.
 * Internal `id`s and their types stay: the id type is precisely what these
 * fixtures exist to prove.
 */

/** Maps the `records` array of a paged *arr response, leaving the page counters
 *  alone: they are shape the adapter reads and say nothing about the library. */
const mapRecords = (fn: (row: Row, index: number) => Row) => (body: unknown) =>
    isRow(body) && Array.isArray(body.records)
        ? { ...body, records: (body.records as Row[]).map(fn) }
        : body;

const mapRows = (fn: (row: Row, index: number) => Row) => (body: unknown) =>
    Array.isArray(body) ? (body as Row[]).map(fn) : body;

/**
 * `actors` names real people.
 *
 * It is the only place in any fixture here that does, and it arrives nested
 * two levels down (an episode's `actors[]`, each with its own `images[]`),
 * which is why the first pass over these hooks missed it entirely. The
 * performer's name, the character, the TPDB id that resolves to their profile
 * and the poster URL that embeds their slug all go.
 */
const anonymiseWhisparrActors = (actors: unknown): unknown =>
    Array.isArray(actors)
        ? (actors as Row[]).map((actor, i) => ({
              ...actor,
              name: replaceIfString(actor.name, `Performer ${i + 1}`),
              character: replaceIfString(actor.character, `Performer ${i + 1}`),
              tpdbId:
                  typeof actor.tpdbId === 'number'
                      ? 5000 + i
                      : replaceIfString(actor.tpdbId, `performer-${i + 1}`),
              images: anonymiseImages(actor.images)
          }))
        : actors;

/**
 * `statistics.releaseGroups` is a list of release-group names the app parsed
 * out of the filenames on disk, which for this service means fragments of
 * real scene titles and performer names, not group tags.
 *
 * It appears twice per series, once at the top level and once inside every
 * `seasons[]` entry, and it is the leak that survived the first review: sorted
 * samples of it open with `1080p` and `720p`, so it reads as resolutions until
 * the whole list is printed.
 */
const anonymiseStatistics = (statistics: unknown): unknown =>
    isRow(statistics) && Array.isArray(statistics.releaseGroups)
        ? { ...statistics, releaseGroups: (statistics.releaseGroups as unknown[]).map((_, i) => `Group ${i + 1}`) }
        : statistics;

/** A site, in Whisparr's UI; a series on its API, because it is a Sonarr fork. */
function anonymiseWhisparrSeries(row: Row, index: number): Row {
    const n = index + 1;
    return {
        ...row,
        title: replaceIfString(row.title, `Site ${n}`),
        sortTitle: replaceIfString(row.sortTitle, `site ${n}`),
        cleanTitle: replaceIfString(row.cleanTitle, `site${n}`),
        titleSlug: replaceIfString(row.titleSlug, `site-${n}`),
        overview: replaceIfString(row.overview, 'A site.'),
        network: replaceIfString(row.network, `Network ${n}`),
        path: replaceIfString(row.path, `/media/whisparr/Site ${n}`),
        rootFolderPath: replaceIfString(row.rootFolderPath, '/media/whisparr'),
        folder: replaceIfString(row.folder, `Site ${n}`),
        imdbId: replaceIfString(row.imdbId, `tt${1_000_000 + n}`),
        foreignId: replaceIfString(row.foreignId, `site-${n}`),
        tvdbId: typeof row.tvdbId === 'number' ? 1000 + n : row.tvdbId,
        tmdbId: typeof row.tmdbId === 'number' ? 2000 + n : row.tmdbId,
        tvMazeId: typeof row.tvMazeId === 'number' ? 3000 + n : row.tvMazeId,
        images: anonymiseImages(row.images),
        // Separate from `images[]`, and only present on lookup responses, so it
        // survived the first pass: a lookup poster URL embeds the site's slug.
        remotePoster: replaceIfString(row.remotePoster, ANONYMOUS_URL),
        statistics: anonymiseStatistics(row.statistics),
        seasons: Array.isArray(row.seasons)
            ? (row.seasons as Row[]).map(season => ({ ...season, statistics: anonymiseStatistics(season.statistics) }))
            : row.seasons
    };
}

/** A scene, in the UI; an episode on the API. */
function anonymiseWhisparrEpisode(row: Row, index: number): Row {
    const n = index + 1;
    return {
        ...row,
        title: replaceIfString(row.title, `Scene ${n}`),
        overview: replaceIfString(row.overview, 'A scene.'),
        tvdbId: typeof row.tvdbId === 'number' ? 4000 + n : row.tvdbId,
        images: anonymiseImages(row.images),
        actors: anonymiseWhisparrActors(row.actors),
        series: isRow(row.series) ? anonymiseWhisparrSeries(row.series, index) : row.series
    };
}

function anonymiseWhisparrQueueItem(row: Row, index: number): Row {
    const n = index + 1;
    return {
        ...row,
        title: replaceIfString(row.title, `Scene.${n}.1080p.WEB-DL.x264-GROUP`),
        // Same class as the blocklist's: which trackers the operator uses.
        indexer: replaceIfString(row.indexer, `Indexer ${n}`),
        outputPath: replaceIfString(row.outputPath, `/downloads/scene-${n}`),
        // A download id is the client's handle on the release, and for a
        // torrent it is the info hash, which identifies the content exactly.
        downloadId: replaceIfString(row.downloadId, String(n).repeat(32).slice(0, 32)),
        errorMessage: replaceIfString(row.errorMessage, ''),
        series: isRow(row.series) ? anonymiseWhisparrSeries(row.series, index) : row.series,
        episode: isRow(row.episode) ? anonymiseWhisparrEpisode(row.episode, index) : row.episode
    };
}

function anonymiseWhisparrBlocklistItem(row: Row, index: number): Row {
    const n = index + 1;
    return {
        ...row,
        sourceTitle: replaceIfString(row.sourceTitle, `Scene.${n}.1080p.WEB-DL.x264-GROUP`),
        // The same class of thing `anonymiseIndexer` scrubs on Prowlarr: which
        // trackers the operator subscribes to.
        indexer: replaceIfString(row.indexer, `Indexer ${n}`),
        series: isRow(row.series) ? anonymiseWhisparrSeries(row.series, index) : row.series
    };
}

/** `unmappedFolders` is the point of this fixture (#214), and every entry in it
 *  is a folder name the operator chose, which is a title by another route. */
function anonymiseWhisparrRootFolder(row: Row, index: number): Row {
    const unmapped = Array.isArray(row.unmappedFolders)
        ? (row.unmappedFolders as Row[]).map((folder, i) => ({
              ...folder,
              name: replaceIfString(folder.name, `Unmapped ${i + 1}`),
              path: replaceIfString(folder.path, `/media/whisparr/Unmapped ${i + 1}`),
              relativePath: replaceIfString(folder.relativePath, `Unmapped ${i + 1}`)
          }))
        : row.unmappedFolders;

    return {
        ...row,
        path: replaceIfString(row.path, `/media/whisparr${index === 0 ? '' : `-${index + 1}`}`),
        unmappedFolders: unmapped
    };
}

/**
 * What each adapter needs to see. Extend this when an adapter starts reading a
 * new endpoint: a fixture that does not exist cannot be tested against.
 */
// One mapper for the whole run, shared by accounts/sessions/history below:
// the same real account id must produce the same synthetic id in all three,
// or the joins the adapter's tests rely on break. See G2.
const mapPlexAccountId = createAccountIdMapper();

const ENDPOINTS: Record<ServiceId, Endpoint[]> = {
    radarr: [
        { name: 'system-status', path: '/api/v3/system/status' },
        { name: 'diskspace', path: '/api/v3/diskspace' },
        { name: 'health', path: '/api/v3/health', anonymise: anonymiseArrHealth },
        { name: 'system-task', path: '/api/v3/system/task' },
        // What `get_stack_health` reports as recent warnings and errors.
        {
            name: 'log',
            path: '/api/v3/log?page=1&pageSize=20&sortKey=time&sortDirection=descending&level=warn',
            anonymise: anonymiseArrLog
        },
        { name: 'queue', path: '/api/v3/queue', anonymise: body => indexerScrubber.arrRecords(body) },
        // Grabbed, imported, failed, deleted.
        arrHistory([1, 3, 4, 6]),
        {
            name: 'blocklist',
            path: '/api/v3/blocklist?page=1&pageSize=10',
            anonymise: body => indexerScrubber.arrRecords(body)
        },
        {
            name: 'calendar',
            // Without dates Radarr answers for a couple of days, which is often
            // empty and then contracts nothing. Five rows are enough for the shape.
            path: () => {
                const day = (offset: number): string => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
                return `/api/v3/calendar?start=${day(-90)}&end=${day(90)}`;
            },
            anonymise: body => (Array.isArray(body) ? (body as unknown[]).slice(0, 5) : body)
        },
        { name: 'movie', path: '/api/v3/movie' },
        // The detail endpoint returns the same shape as a list element, so the
        // list is what the contract test needs, but capturing one detail
        // response proves the path and the id type.
        {
            name: 'movie-detail',
            path: captured => {
                const id = firstId(captured.get('movie'));
                return id === undefined ? undefined : `/api/v3/movie/${id}`;
            }
        },
        { name: 'movie-lookup', path: '/api/v3/movie/lookup?term=matrix' },
        // The profile list `fix_profile` and `get_profile_issues` read. The
        // single-profile read and the `PUT` (qualityprofile-detail.json,
        // qualityprofile-put*.json) were recorded against a throwaway copy by
        // hand, since this script only reads.
        { name: 'qualityprofile', path: '/api/v3/qualityprofile' },
        // `unmappedFolders` rides along on this response and is what
        // `get_stack_health` reports about folders the instance maps to no item.
        { name: 'rootfolder', path: '/api/v3/rootfolder' }
    ],
    sonarr: [
        { name: 'system-status', path: '/api/v3/system/status' },
        { name: 'diskspace', path: '/api/v3/diskspace' },
        { name: 'health', path: '/api/v3/health', anonymise: anonymiseArrHealth },
        { name: 'system-task', path: '/api/v3/system/task' },
        // What `get_stack_health` reports as recent warnings and errors.
        {
            name: 'log',
            path: '/api/v3/log?page=1&pageSize=20&sortKey=time&sortDirection=descending&level=warn',
            anonymise: anonymiseArrLog
        },
        { name: 'queue', path: '/api/v3/queue', anonymise: body => indexerScrubber.arrRecords(body) },
        // Grabbed, imported, failed, deleted.
        arrHistory([1, 3, 4, 5]),
        {
            name: 'blocklist',
            path: '/api/v3/blocklist?page=1&pageSize=10',
            anonymise: body => indexerScrubber.arrRecords(body)
        },
        { name: 'calendar', path: '/api/v3/calendar' },
        // See the Radarr entry: `unmappedFolders` rides along on this read.
        { name: 'rootfolder', path: '/api/v3/rootfolder' },
        // The profile list `fix_profile` and `get_profile_issues` read. No PUT
        // is recorded for Sonarr: this script only reads.
        { name: 'qualityprofile', path: '/api/v3/qualityprofile' },
        { name: 'series', path: '/api/v3/series' },
        {
            name: 'episode',
            path: captured => {
                const id = firstId(captured.get('series'));
                return id === undefined ? undefined : `/api/v3/episode?seriesId=${id}`;
            }
        },
        {
            // delete_episode_files resolves its whole delete set from this
            // payload (`id`, `seasonNumber` and `size`), and none of the three
            // is contracted, because until now no fixture existed to contract
            // them against. A rename of `seasonNumber` would put every file in
            // season 0, so `delete_episode_files { season: 1 }` would delete
            // nothing at all with a green suite.
            name: 'episodefile',
            path: captured => {
                const id = firstSeriesWithFiles(captured.get('series'));
                return id === undefined ? undefined : `/api/v3/episodefile?seriesId=${id}`;
            },
            anonymise: body => (Array.isArray(body) ? (body as Row[]).map(anonymiseEpisodeFile) : body)
        },
        { name: 'series-lookup', path: '/api/v3/series/lookup?term=breaking%20bad' }
    ],
    // Whisparr V2 only: a Sonarr fork, so `/series` and `/episode` throughout.
    // Eros answers on the same path with `/movie` and is a separate service id,
    // which is what keeps this list static instead of probed for at runtime.
    //
    // Every row-bearing entry carries an `anonymise` hook. That is not optional
    // here: `test/fixtures/` is committed to a public repository and this
    // service's library is the sensitive part.
    whisparr: [
        { name: 'system-status', path: '/api/v3/system/status' },
        {
            name: 'diskspace',
            path: '/api/v3/diskspace',
            anonymise: mapRows((row, i) => ({
                ...row,
                path: replaceIfString(row.path, `/media/whisparr${i === 0 ? '' : `-${i + 1}`}`),
                label: replaceIfString(row.label, `Volume ${i + 1}`)
            }))
        },
        {
            name: 'health',
            // A health message quotes the item it is about, so the text is
            // library content even though the field is diagnostic.
            path: '/api/v3/health',
            anonymise: anonymiseArrHealth
        },
        { name: 'system-task', path: '/api/v3/system/task' },
        { name: 'queue', path: '/api/v3/queue', anonymise: mapRecords(anonymiseWhisparrQueueItem) },
        {
            name: 'blocklist',
            path: '/api/v3/blocklist?page=1&pageSize=10',
            anonymise: mapRecords(anonymiseWhisparrBlocklistItem)
        },
        {
            // An explicit range, because a bare `/calendar` answers `[]` here:
            // Whisparr's default window is anchored on air dates its scenes do
            // not have, so the fixture it produces contracts nothing. The dates
            // are fixed rather than relative to keep the capture reproducible;
            // if they ever fall outside the library the contract test fails on
            // the empty result rather than passing quietly.
            name: 'calendar',
            path: '/api/v3/calendar?start=2026-09-01&end=2026-12-31',
            anonymise: mapRows(anonymiseWhisparrEpisode)
        },
        // See the Radarr entry: `unmappedFolders` rides along on this read.
        { name: 'rootfolder', path: '/api/v3/rootfolder', anonymise: mapRows(anonymiseWhisparrRootFolder) },
        {
            name: 'series',
            path: '/api/v3/series',
            // The first forty rows only. A live library runs to thousands of
            // sites, and the contract test needs the shape, not the census;
            // the full capture was 6 MB, most of the repository. The episode
            // and episodefile picks below read this trimmed body, so they
            // always land inside it.
            anonymise: body => (Array.isArray(body) ? (body as Row[]).slice(0, 40).map(anonymiseWhisparrSeries) : body)
        },
        {
            name: 'episode',
            path: captured => {
                const id = firstId(captured.get('series'));
                return id === undefined ? undefined : `/api/v3/episode?seriesId=${id}`;
            },
            anonymise: mapRows(anonymiseWhisparrEpisode)
        },
        {
            // Same reasoning as Sonarr's: `id`, `seasonNumber` and `size` are
            // what a delete resolves against, and an empty array contracts
            // nothing. Sonarr's own hook applies unchanged: the resource is
            // the same one, and its synthetic values are already generic.
            name: 'episodefile',
            path: captured => {
                const id = firstSeriesWithFiles(captured.get('series'));
                return id === undefined ? undefined : `/api/v3/episodefile?seriesId=${id}`;
            },
            anonymise: mapRows(anonymiseEpisodeFile)
        },
        {
            // A neutral term, because the query string is captured alongside
            // the results: searching for something real would put it in the
            // fixture's own filename path.
            name: 'series-lookup',
            path: '/api/v3/series/lookup?term=studio',
            anonymise: mapRows(anonymiseWhisparrSeries)
        }
    ],
    // Lidarr answers on `/api/v1`, not `/api/v3`: the one *arr here that does.
    //
    // The scrubbing hooks and the path list live in `lib/lidarrCapture.ts`,
    // because `test/scriptsLidarrCapture.test.ts` checks both against the
    // vendored spec and this file cannot be imported by a test.
    lidarr: [
        { name: 'system-status', path: LIDARR_STATIC_PATHS['system-status'] },
        { name: 'diskspace', path: LIDARR_STATIC_PATHS['diskspace'] },
        { name: 'health', path: LIDARR_STATIC_PATHS['health'], anonymise: anonymiseArrHealth },
        { name: 'system-task', path: LIDARR_STATIC_PATHS['system-task'] },
        { name: 'log', path: LIDARR_STATIC_PATHS['log'], anonymise: anonymiseArrLog },
        { name: 'command', path: LIDARR_STATIC_PATHS['command'] },
        {
            // `includeUnknownArtistItems` is off upstream by default, which
            // hides records whose artist was deleted. Same trap as the Radarr
            // and Sonarr queue reads.
            name: 'queue',
            path: LIDARR_STATIC_PATHS['queue'],
            anonymise: mapRecords(anonymiseLidarrQueueRow)
        },
        {
            name: 'blocklist',
            path: LIDARR_STATIC_PATHS['blocklist'],
            anonymise: mapRecords(anonymiseLidarrBlocklistRow)
        },
        {
            name: 'artist',
            path: LIDARR_STATIC_PATHS['artist'],
            // The first forty rows, for the reason the Whisparr `series` entry
            // gives: a live library runs to thousands and the contract test
            // needs the shape, not the census.
            anonymise: body => (Array.isArray(body) ? (body as Row[]).slice(0, 40).map(anonymiseLidarrArtist) : body)
        },
        {
            name: 'artist-detail',
            path: captured => {
                const id = firstId(captured.get('artist'));
                return id === undefined ? undefined : lidarrArtistDetailPath(id);
            },
            anonymise: body => (isRow(body) ? anonymiseLidarrArtist(body) : body)
        },
        {
            // A neutral term. `artist/lookup` also falls through to a ranked
            // text search on anything it cannot parse as an id prefix.
            name: 'artist-lookup',
            path: LIDARR_STATIC_PATHS['artist-lookup'],
            anonymise: mapRows(anonymiseLidarrArtist)
        },
        {
            name: 'album',
            path: captured => {
                const id = firstId(captured.get('artist'));
                return id === undefined ? undefined : lidarrAlbumPath(id);
            },
            anonymise: mapRows(anonymiseLidarrAlbum)
        },
        {
            // After `album`, because the window comes from the albums. A fixed
            // forward-looking window captured nothing on a real instance: see
            // lidarrCalendarPath.
            name: 'calendar',
            path: captured => {
                const albums = captured.get('album');
                return lidarrCalendarPath(Array.isArray(albums) ? (albums as Row[]) : []);
            },
            anonymise: mapRows(anonymiseLidarrAlbum)
        },
        {
            name: 'wanted-missing',
            path: LIDARR_STATIC_PATHS['wanted-missing'],
            anonymise: mapRecords(anonymiseLidarrAlbum)
        },
        {
            name: 'wanted-cutoff',
            path: LIDARR_STATIC_PATHS['wanted-cutoff'],
            anonymise: mapRecords(anonymiseLidarrAlbum)
        },
        { name: 'history', path: LIDARR_STATIC_PATHS['history'], anonymise: mapRecords(anonymiseLidarrHistoryRow) },
        {
            name: 'release',
            path: captured => {
                const id = firstId(captured.get('album'));
                return id === undefined ? undefined : lidarrReleasePath(id);
            }
        },
        { name: 'rootfolder', path: LIDARR_STATIC_PATHS['rootfolder'] },
        { name: 'qualityprofile', path: LIDARR_STATIC_PATHS['qualityprofile'] },
        { name: 'metadataprofile', path: LIDARR_STATIC_PATHS['metadataprofile'] },
        { name: 'tag', path: LIDARR_STATIC_PATHS['tag'] },
        { name: 'indexer', path: LIDARR_STATIC_PATHS['indexer'] }
    ],
    prowlarr: [
        { name: 'system-status', path: '/api/v1/system/status' },
        { name: 'health', path: '/api/v1/health', anonymise: anonymiseArrHealth },
        { name: 'diskspace', path: '/api/v1/diskspace' },
        {
            name: 'indexer',
            path: '/api/v1/indexer',
            anonymise: body => indexerScrubber.indexers(body)
        },
        { name: 'indexerstatus', path: '/api/v1/indexerstatus' },
        { name: 'indexerstats', path: '/api/v1/indexerstats', anonymise: body => indexerScrubber.stats(body) },
        { name: 'history', path: '/api/v1/history?pageSize=20', anonymise: body => indexerScrubber.history(body) },
        { name: 'command', path: '/api/v1/command' },
        {
            // Every level, unlike the Radarr, Sonarr and Lidarr entries: the
            // adapter asks for warnings and worse, but a healthy Prowlarr has
            // none, and an empty list records no shape.
            name: 'log',
            path: '/api/v1/log?page=1&pageSize=20&sortKey=time&sortDirection=descending',
            anonymise: anonymiseArrLog
        },
        // Deliberately a query nothing will match well: this is captured for
        // its *shape*, and a popular term would pull hundreds of release names
        // into a public repository for no extra information.
        { name: 'search', path: '/api/v1/search?query=zzzq', anonymise: body => indexerScrubber.search(body) }
    ],
    bazarr: [
        { name: 'system-status', path: '/api/system/status' },
        { name: 'system-health', path: '/api/system/health' },
        { name: 'log', path: '/api/system/logs', anonymise: anonymiseBazarrLog },
        { name: 'providers', path: '/api/providers' },
        { name: 'movies-wanted', path: '/api/movies/wanted' },
        { name: 'episodes-wanted', path: '/api/episodes/wanted' },
        // The one-item reads `diagnose_media` makes. A movie takes the wanted list's
        // own filter; `episodes/wanted` ignores `seriesid[]`, so a series is
        // read from `episodes` (kept where a subtitle is missing) plus
        // `series` for its title.
        {
            name: 'movies-wanted-one',
            path: captured => {
                const id = firstBazarrId(captured.get('movies-wanted'), 'radarrId');
                return id === undefined ? undefined : `/api/movies/wanted?radarrid[]=${id}`;
            }
        },
        {
            name: 'episodes-series',
            path: captured => {
                const id = firstBazarrId(captured.get('episodes-wanted'), 'sonarrSeriesId');
                return id === undefined ? undefined : `/api/episodes?seriesid[]=${id}`;
            }
        },
        {
            name: 'series-one',
            path: captured => {
                const id = firstBazarrId(captured.get('episodes-wanted'), 'sonarrSeriesId');
                return id === undefined ? undefined : `/api/series?seriesid[]=${id}`;
            }
        }
    ],
    jellyfin: [
        { name: 'system-info', path: '/System/Info', anonymise: anonymiseServerName },
        {
            name: 'users',
            path: '/Users',
            anonymise: body =>
                Array.isArray(body)
                    ? (body as Row[]).map((u, i) => ({ ...u, Name: replaceIfString(u.Name, `User ${i + 1}`) }))
                    : body
        },
        // Deliberately NOT anonymised: `Name` here is a scheduled task, and
        // this is the fixture that identifies the library-scan task.
        { name: 'scheduled-tasks', path: '/ScheduledTasks' },
        { name: 'sessions', path: '/Sessions', anonymise: anonymiseSessions },
        {
            name: 'items-search',
            // Must match what JellyfinAdapter.search actually requests. Without
            // Fields, Jellyfin returns no ProviderIds at all, which is exactly
            // what the resolver joins on.
            path: '/Items?searchTerm=a&Recursive=true&IncludeItemTypes=Movie,Series&Limit=5&Fields=ProviderIds'
        },
        {
            name: 'items-library',
            // Per-user, because UserData (the watched state) only comes back
            // when Jellyfin knows who is asking. The id is read from the users
            // fixture captured a moment earlier.
            path: captured => {
                const users = captured.get('users');
                const id = Array.isArray(users) ? (users[0] as { Id?: string } | undefined)?.Id : undefined;
                // EnableImages=false is capture-only trim: the adapter reads
                // none of ImageTags/BackdropImageTags/ImageBlurHashes, and a
                // flat-colour blurhash is long, alphanumeric-only, and
                // undelimited, exactly the shape the fixture secret guard in
                // test/fixtures.test.ts treats as a possible credential.
                return id === undefined
                    ? undefined
                    : `/Items?userId=${id}&Recursive=true&IncludeItemTypes=Movie,Series` +
                      '&Fields=ProviderIds,Genres&EnableUserData=true&EnableImages=false&Limit=20';
            },
            anonymise: neutraliseWatchState
        },
        {
            name: 'watch-target',
            // set_watched's target read: one item by id, with the asking user's
            // watched state. The /Items/{id}?userId= form was captured on Jellyfin
            // 12.4.0; a bare /Items/{id} answered 400 on 10.11.11, cause unproven.
            // Images are stripped because a blurhash trips the fixture secret
            // guard.
            path: captured => {
                const users = captured.get('users');
                const userId = Array.isArray(users) ? (users[0] as { Id?: string } | undefined)?.Id : undefined;
                const items = (captured.get('items-library') as { Items?: { Id?: string }[] } | undefined)?.Items;
                const itemId = Array.isArray(items) ? items[0]?.Id : undefined;
                return userId === undefined || itemId === undefined
                    ? undefined
                    : `/Items/${itemId}?userId=${userId}`;
            },
            anonymise: body => {
                const { ImageTags: _t, BackdropImageTags: _b, ImageBlurHashes: _h, ...rest } = body as Row;
                return { ...rest, UserData: { Played: false } };
            }
        },
        {
            name: 'album-artists',
            /**
             * The music half of a library build, and the only Jellyfin read that
             * publishes a MusicBrainz id for an artist, which is what joins
             * music to Lidarr.
             *
             * Captured by @ghostintherack from Jellyfin 12.4.0 and anonymised by
             * hand: no anonymiser here covers an artist list, and one is
             * personal. Five rows, placeholder names and ids, MusicBrainz ids
             * as `00000000-0000-4000-8000-00000000000N`. The adapter reads none
             * of the image fields, so they are constant placeholders.
             */
            path: captured => {
                const users = captured.get('users');
                const id = Array.isArray(users) ? (users[0] as { Id?: string } | undefined)?.Id : undefined;
                return id === undefined
                    ? undefined
                    : `/Artists/AlbumArtists?userId=${id}&Recursive=true&Fields=ProviderIds&Limit=20&StartIndex=0`;
            }
        },
        {
            name: 'resume',
            // getPlayback's resumable half. Per-user like items-library, and
            // from the same users[0]. If that user happens to have nothing in
            // progress the fixture comes back empty and the contract entry for
            // it goes red, which is the honest outcome: there is nothing to
            // contract against.
            //
            // EnableImages=false is the same capture-only trim items-library
            // uses. A live resume row carries four blurhashes, and a blurhash
            // is long, alphanumeric and undelimited, the exact shape the
            // fixture secret guard flags as a possible credential.
            path: captured => {
                const users = captured.get('users');
                const id = Array.isArray(users) ? (users[0] as { Id?: string } | undefined)?.Id : undefined;
                return id === undefined ? undefined : `/UserItems/Resume?userId=${id}&Limit=500&EnableImages=false`;
            },
            anonymise: neutraliseResumeState
        },
        {
            name: 'show-episodes',
            // What set_watched enumerates before marking a season. Per-user
            // for the same reason items-library is: UserData is the only thing
            // that tells a watched episode from an unwatched one.
            path: captured => {
                const users = captured.get('users');
                const userId = Array.isArray(users) ? (users[0] as { Id?: string } | undefined)?.Id : undefined;
                const seriesId = richestSeriesId(captured.get('items-library'));
                return userId === undefined || seriesId === undefined
                    ? undefined
                    : `/Shows/${seriesId}/Episodes?userId=${userId}&EnableUserData=true&EnableImages=false&Fields=Path`;
            },
            anonymise: neutraliseWatchState
        }
    ],
    // Every one also goes through `EmbyScrubber`, in this order.
    emby: scrubbed([
        { name: 'system-info', path: '/System/Info' },
        {
            name: 'users',
            path: '/Users',
            // `Prefix` is the first letter of the name it replaces. The scrub
            // replaces each name in the fixtures after this one too.
            anonymise: body =>
                Array.isArray(body)
                    ? (body as Row[]).map((u, i) => {
                          if (typeof u.Name === 'string') embyScrubber.rename(u.Name, `User ${i + 1}`);
                          return { ...u, Name: replaceIfString(u.Name, `User ${i + 1}`), ...(u.Prefix === undefined ? {} : { Prefix: 'U' }) };
                      })
                    : body
        },
        // Not anonymised beyond the scrub, as for Jellyfin: `Key` is what identifies the scan.
        { name: 'scheduled-tasks', path: '/ScheduledTasks' },
        // Captured while a client is playing something, so a row carries `NowPlayingItem`.
        {
            name: 'sessions',
            path: '/Sessions',
            anonymise: body =>
                Array.isArray(body)
                    ? (body as Row[]).map((s, i) => (typeof s.UserName === 'string' ? { ...s, UserName: userNameOf(s.UserName, i + 1) } : s))
                    : body
        },
        {
            name: 'items-search',
            // `de`, not Jellyfin's `a`: Emby matches the start of a word, from
            // two letters, and a single letter finds nothing. `ProductionYear`
            // is in `Fields` because Emby sends no year without it (see
            // EMBY.yearField). EnableImages=false is the capture-only trim
            // items-library uses.
            path: '/Items?searchTerm=de&Recursive=true&IncludeItemTypes=Movie,Series&Limit=5&Fields=ProviderIds,ProductionYear&EnableImages=false'
        },
        {
            name: 'items-library',
            path: captured => {
                const id = embyViewer(captured);
                return id === undefined
                    ? undefined
                    : `/Items?userId=${id}&Recursive=true&IncludeItemTypes=Movie,Series` +
                      '&Fields=ProviderIds,Genres,OriginalTitle,RecursiveItemCount,ProductionYear&EnableUserData=true&EnableImages=false&Limit=20';
            },
            anonymise: neutraliseWatchState
        },
        {
            name: 'watch-target',
            // Emby's per-user item read: `/Items/{id}?userId=` answers 404 here.
            path: captured => {
                const userId = embyViewer(captured);
                const items = (captured.get('items-library') as { Items?: { Id?: string }[] } | undefined)?.Items;
                const itemId = Array.isArray(items) ? items[0]?.Id : undefined;
                return userId === undefined || itemId === undefined ? undefined : `/Users/${userId}/Items/${itemId}`;
            },
            anonymise: body => ({ ...(body as Row), UserData: { Played: false } })
        },
        {
            name: 'album-artists',
            path: captured => {
                const id = embyViewer(captured);
                return id === undefined
                    ? undefined
                    : `/Artists/AlbumArtists?userId=${id}&Recursive=true&Fields=ProviderIds&Limit=20&StartIndex=0`;
            },
            // A public-domain recording on the test server, so the scrub is all it needs.
        },
        {
            name: 'resume',
            // `MediaTypes=Video` is what makes Emby answer at all: see EMBY.resume.
            path: captured => {
                const id = embyViewer(captured);
                return id === undefined ? undefined : `/Users/${id}/Items/Resume?MediaTypes=Video&Limit=500&EnableImages=false`;
            },
            anonymise: neutraliseResumeState
        },
        {
            name: 'next-up',
            path: captured => {
                const id = embyViewer(captured);
                return id === undefined ? undefined : `/Shows/NextUp?userId=${id}&LegacyNextUp=true&EnableImages=false`;
            }
        },
        {
            name: 'show-episodes',
            path: captured => {
                const userId = embyViewer(captured);
                const seriesId = richestSeriesId(captured.get('items-library'));
                return userId === undefined || seriesId === undefined
                    ? undefined
                    : `/Shows/${seriesId}/Episodes?userId=${userId}&EnableUserData=true&EnableImages=false&Fields=Path`;
            },
            anonymise: neutraliseWatchState
        },
        // fix_metadata's reads, as the adapter makes them. `Settings` is what
        // carries the locks Emby's re-identify would clear, which the repair
        // checks before it offers a token: a series' own and its episodes' as
        // the server holds them, with no user.
        {
            name: 'episode-metadata',
            path: captured => {
                const userId = embyViewer(captured);
                const seriesId = richestSeriesId(captured.get('items-library'));
                return userId === undefined || seriesId === undefined
                    ? undefined
                    : `/Shows/${seriesId}/Episodes?userId=${userId}&Fields=Path,ProviderIds,Settings&EnableImages=false`;
            },
            anonymise: neutraliseWatchState
        },
        {
            name: 'series-locks',
            path: captured => {
                const seriesId = richestSeriesId(captured.get('items-library'));
                return seriesId === undefined ? undefined : `/Items?ids=${seriesId}&Fields=Settings&EnableImages=false`;
            }
        },
        {
            name: 'episode-locks',
            path: captured => {
                const seriesId = richestSeriesId(captured.get('items-library'));
                return seriesId === undefined ? undefined : `/Shows/${seriesId}/Episodes?Fields=Settings&EnableImages=false`;
            }
        },
        {
            name: 'film-metadata',
            path: captured => {
                const userId = embyViewer(captured);
                const items = (captured.get('items-library') as { Items?: { Id?: string; Type?: string }[] } | undefined)?.Items;
                const filmId = Array.isArray(items) ? items.find(i => i.Type === 'Movie')?.Id : undefined;
                return userId === undefined || filmId === undefined
                    ? undefined
                    : `/Items?userId=${userId}&ids=${filmId}&Fields=Path,ProviderIds,Settings,ProductionYear&EnableImages=false`;
            },
            anonymise: neutraliseWatchState
        },
        // Nothing reads an Emby log entry's sentence: a play of an item deleted
        // since is left out there. A play's is kept as Emby writes it once the
        // scrub has renamed its user; the rest become placeholders, and
        // `Overview` goes in the scrub.
        {
            name: 'activity-log',
            path: '/System/ActivityLog/Entries?hasUserId=true&limit=20',
            anonymise: anonymiseActivityLog
        },
        {
            name: 'log-user',
            // The log names a user by an internal number; this is the read that
            // turns one into the `/Users` id.
            path: captured => {
                const items = (captured.get('activity-log') as { Items?: { UserId?: string }[] } | undefined)?.Items;
                const logId = Array.isArray(items) ? items.find(e => typeof e.UserId === 'string')?.UserId : undefined;
                return logId === undefined ? undefined : `/Users/${logId}`;
            },
            anonymise: anonymiseLogUser
        }
    ]),
    seerr: [
        { name: 'status', path: '/api/v1/status' },
        {
            name: 'user',
            path: '/api/v1/user',
            anonymise: body => {
                const page = body as { results?: Row[] };
                return Array.isArray(page.results)
                    ? { ...page, results: page.results.map(anonymiseSeerrUser) }
                    : body;
            }
        },
        { name: 'settings-about', path: '/api/v1/settings/about' },
        { name: 'log', path: '/api/v1/settings/logs?take=20&skip=0&filter=warn', anonymise: anonymiseSeerrLog },
        {
            name: 'request',
            path: '/api/v1/request?take=20',
            // Requests name who made them and who last changed them, which is
            // identity, not a secret.
            anonymise: body => {
                const page = body as { results?: Row[] };
                return Array.isArray(page.results)
                    ? { ...page, results: page.results.map(anonymiseSeerrRequest) }
                    : body;
            }
        },
        { name: 'search', path: '/api/v1/search?query=matrix' },
        { name: 'discover-movies', path: '/api/v1/discover/movies' },
        {
            name: 'issue',
            path: '/api/v1/issue?take=5&skip=0&sort=added&filter=all',
            anonymise: body => {
                const page = body as { results?: Row[] };
                if (!Array.isArray(page.results)) return body;
                const person = (v: unknown, i: number): unknown => (isRow(v) ? anonymiseSeerrUser(v, i) : v);
                return {
                    ...page,
                    results: page.results.map((r, i) => ({
                        ...r,
                        createdBy: person(r.createdBy, i),
                        modifiedBy: person(r.modifiedBy, i),
                        comments: Array.isArray(r.comments)
                            ? (r.comments as Row[]).map((c, j) => ({
                                  ...c,
                                  user: person(c.user, i),
                                  message: `Comment ${j + 1}`
                              }))
                            : r.comments
                    }))
                };
            }
        },
        {
            name: 'request-by-id',
            path: captured => {
                const results = (captured.get('request') as { results?: Row[] } | undefined)?.results;
                const id = Array.isArray(results) ? results[0]?.id : undefined;
                return typeof id === 'number' ? `/api/v1/request/${id}` : undefined;
            },
            anonymise: body => anonymiseSeerrRequest(body as Row, 0)
        },
        {
            name: 'movie-detail',
            path: captured => {
                const id = seerrTmdbIdOf('movie')(captured);
                return id === undefined ? undefined : `/api/v1/movie/${id}`;
            },
            anonymise: anonymiseSeerrTitle
        },
        {
            name: 'tv-detail',
            path: captured => {
                const id = seerrTmdbIdOf('tv')(captured);
                return id === undefined ? undefined : `/api/v1/tv/${id}`;
            },
            anonymise: anonymiseSeerrTitle
        }
    ],
    sabnzbd: [
        { name: 'version', path: '/api?mode=version&output=json' },
        { name: 'queue', path: '/api?mode=queue&output=json' },
        { name: 'server-stats', path: '/api?mode=server_stats&output=json' },
        { name: 'warnings', path: '/api?mode=warnings&output=json' }
    ],
    nzbget: [
        { name: 'version', path: '/jsonrpc', body: { jsonrpc: '2.0', method: 'version', params: [], id: 1 } },
        {
            name: 'status',
            path: '/jsonrpc',
            body: { jsonrpc: '2.0', method: 'status', params: [], id: 2 },
            anonymise: anonymiseNzbgetStatus
        },
        {
            name: 'queue',
            path: '/jsonrpc',
            body: { jsonrpc: '2.0', method: 'listgroups', params: [0], id: 3 },
            anonymise: anonymiseNzbgetRows
        },
        {
            name: 'history',
            path: '/jsonrpc',
            body: { jsonrpc: '2.0', method: 'history', params: [false], id: 4 },
            anonymise: anonymiseNzbgetRows
        },
        {
            name: 'systemhealth',
            path: '/jsonrpc',
            body: { jsonrpc: '2.0', method: 'systemhealth', params: [], id: 5 },
            anonymise: anonymiseNzbgetHealth
        },
        {
            // import_download's postprocess reads the log: NZBGet reports a
            // refused "post-process again" there and nowhere else.
            name: 'log',
            path: '/jsonrpc',
            body: { jsonrpc: '2.0', method: 'log', params: [0, 5], id: 6 },
            anonymise: anonymiseNzbgetLog
        }
    ],
    transmission: [{ name: 'session-get', path: '/transmission/rpc', body: { method: 'session-get' } }],
    qbittorrent: [
        { name: 'version', path: '/api/v2/app/version', text: true, anonymise: body => ({ version: body }) },
        { name: 'torrents-info', path: '/api/v2/torrents/info', anonymise: anonymiseTorrents },
        // Trimmed to the one `server_state` field the adapter reads: the rest
        // of maindata is the torrent list again, and `server_state` carries the
        // server's public address (`last_external_address_v4`/`_v6`).
        {
            name: 'maindata',
            path: '/api/v2/sync/maindata',
            anonymise: body => ({
                server_state: {
                    free_space_on_disk: (body as { server_state?: { free_space_on_disk?: unknown } }).server_state
                        ?.free_space_on_disk
                }
            })
        },
        // Trimmed to the one field the adapter reads. The full preferences
        // object carries `web_ui_password`, proxy credentials and RSS feeds,
        // and `SECRET_KEY` matches none of those key names.
        {
            name: 'preferences',
            path: '/api/v2/app/preferences',
            anonymise: body => ({ save_path: (body as { save_path?: unknown }).save_path ?? '' })
        }
    ],
    deluge: DELUGE_ENDPOINTS,
    plex: [
        // machineIdentifier is the server's own real, stable 40-hex id;
        // getVersion reads only `version` from this endpoint.
        { name: 'identity', path: '/identity', anonymise: anonymisePlexIdentity },
        // The tester's own account name, anonymised like Jellyfin's `users`.
        // Capped the same way `history` is: a local token's owner lookup
        // only needs the owner row, and the tester's server answers ~103
        // accounts uncapped, most of it other households' names. `id` is
        // remapped through the shared mapper below, not just `name`: three
        // rows on his server carried a real plex.tv account id next to a
        // name this already scrubbed. See G2.
        { name: 'accounts', path: plexAccountsPath(0, 5), anonymise: body => anonymisePlexAccounts(body, mapPlexAccountId) },
        // Real library names/types/paths are published by design (see the
        // top-of-file comment), but `uuid` and `Location[].path` name a
        // specific library and the tester's mount layout; #sections never
        // reads either.
        { name: 'sections', path: '/library/sections', anonymise: anonymisePlexSections },
        // Carries Player.remotePublicAddress (the viewer's public IP) and
        // User.title/User.thumb (a username and an avatar URL that can embed
        // an account id). User.id is kept but remapped, same reasoning as
        // `accounts` above: it joins to the same account there. See G2.
        //
        // excludeFields=summary only, not excludeElements: verified on the
        // tester's server that /status/sessions silently ignores
        // excludeElements (onDeck, queried the same way, honours it; that's
        // the control) rather than erroring or trimming anything, so it would
        // look like a working trim in code while doing nothing to the
        // response. excludeFields IS honoured here, so it's kept as a free
        // second layer on top of the row-level scrub, which is what's
        // actually doing the work. Do not "simplify" this to match onDeck's
        // excludeElements: that would silently stop trimming anything.
        { name: 'sessions', path: '/status/sessions?excludeFields=summary', anonymise: body => redactPlexSessions(body, mapPlexAccountId) },
        // The tester's resume list: his most recent watch state, per item.
        // A row exists only because he watched or is watching it, so titles
        // are scrubbed too, not just the watch-state numbers. See I1.
        // Shares the same account-id mapper as accounts/sessions/history
        // (N6): no accountID was seen on an onDeck row on the tester's
        // server, but onDeck is server-side scoped to one account the same
        // as history, so nothing rules one out on another server.
        // excludeElements/excludeFields (plexOnDeckPath) ask the server not
        // to send Media/Part/Role/Writer/Director/Producer/summary at all:
        // #commonPlayback never reads them, so not fetching beats fetching
        // and scrubbing. See B3.
        { name: 'ondeck', path: plexOnDeckPath(), anonymise: body => anonymisePlexHistory(body, mapPlexAccountId) },
        // His complete watch history. Mirrors PlexAdapter#getWatchHistory's
        // exact query form, including the sort: everything but
        // X-Plex-Container-Size, deliberately smaller here: a handful of rows
        // proves the shape without pulling his whole server-wide history. See
        // I1, G1. accountID is remapped through the same shared mapper as
        // `accounts`/`sessions`, so the join between all three still holds. See G2.
        // Same excludeElements/excludeFields trim as onDeck, and the same
        // reasoning. See B3.
        { name: 'history', path: plexHistoryPath(0, 5), anonymise: body => anonymisePlexHistory(body, mapPlexAccountId) },
        // Same MediaContainer.Metadata shape as onDeck/history: Plex scopes a
        // library response to the requesting account, so a search result can
        // carry that account's viewCount/lastViewedAt same as any other listing.
        // includeGuids=1 matches what PlexAdapter#search actually sends:
        // without it Plex returns Guid-less rows. See F3. title/summary/studio
        // stay real (a library listing, published by design), but
        // sourceTitle (the server's own friendlyName) and librarySectionUUID
        // are not media data, and Media[].Part[].file is the tester's real
        // path, not a title: see redactPlexLibraryListing/synthesisePlexFilePaths.
        {
            name: 'search',
            path: plexSearchPath('a'),
            anonymise: body => synthesisePlexFilePaths(redactPlexLibraryListing(neutralisePlexWatchState(body)))
        },
        // A short page: the tester's library may hold thousands of items, and
        // the fixture only needs the shape. includeGuids=1 matches what
        // PlexAdapter#paged actually sends (see src/services/plex.ts), the
        // same per-account listing that feeds `#toIndexItem`'s viewCount and
        // lastViewedAt reads, so it carries the same watch state as history.
        {
            name: 'section-all',
            // Walks sections looking for one whose page has a Part-bearing
            // row, rather than just fetching the first section's key: a
            // server whose first section is TV-only can hold thousands of
            // Part-less show/season rows before any episode, and `metadata-detail`
            // below picks its ratingKey out of *this* fixture. See N5.
            //
            // Deliberately no excludeElements/excludeFields trim here, unlike
            // history/onDeck: getMediaDetails genuinely reads
            // Media[0].Part[0].file/.size, and excluding Media from this raw
            // capture would also starve the N5 walk above of the very field
            // it's searching for. Real titles/studio are published here
            // regardless: section-all is a library listing, not a watch
            // record (design §7; see neutralisePlexWatchState's own comment
            // in redact.ts), but Media[].Part[].file is a real on-disk path,
            // not a title, so it is synthesised rather than published; See
            // B3 and synthesisePlexFilePaths's own doc. section-all's
            // MediaContainer itself also carries the real librarySectionUUID
            // (this listing is scoped to one library): redactPlexLibraryListing
            // handles that, same as it does for search/metadata-detail.
            fetch: async (http, captured) => {
                const keys = sectionKeys(captured.get('sections'));
                if (keys.length === 0) return undefined;
                const picked = await firstPartBearingSectionAll(keys, key => http.get<unknown>(plexSectionAllPath(key, 0, 5)));
                return picked === undefined ? undefined : { path: plexSectionAllPath(picked.key, 0, 5), body: picked.body };
            },
            anonymise: body => synthesisePlexFilePaths(redactPlexLibraryListing(neutralisePlexWatchState(body)))
        },
        // The episode half of a TV library, which no other Plex fixture holds:
        // `section-all` walks movie and show sections alike and settles on
        // whichever lists a Part-bearing row first, and `ondeck` asks the
        // server to omit `Media` entirely. `readEpisodeMetadata` (#203) needs
        // a row with `Media[].Part[].file` alongside `index`/`parentIndex`,
        // and there is currently nothing to write it against.
        //
        // `type=4` mirrors `PlexAdapter#listUserSeasons`, which reads episodes
        // this exact way against a live server; `test/scriptsPlexCapture.test.ts`
        // asserts the two requests match, since nobody here can run the capture.
        //
        // Show sections only. A movie section holds no episodes, and the walk
        // would skip with "needs an id" on a server full of TV.
        {
            name: 'section-artists',
            /**
             * Artists from a music section, the read that joins a Plex library to
             * Lidarr on `mbid://`.
             *
             * Captured by @ghostintherack from Plex Media Server 1.43.5 and
             * anonymised by hand, like Jellyfin's `album-artists`. Five rows, and
             * the last has no `mbid://` guid. That is real, and worth keeping: not every
             * artist carries one.
             */
            fetch: async http => {
                const sections = await http.get<unknown>('/library/sections');
                const dirs = (sections as { MediaContainer?: { Directory?: { key?: unknown; type?: unknown }[] } })
                    .MediaContainer?.Directory;
                const music = (Array.isArray(dirs) ? dirs : []).find(
                    (d): d is { key: string; type?: unknown } => d.type === 'artist' && typeof d.key === 'string'
                );
                if (music === undefined) return undefined;
                const path =
                    `/library/sections/${music.key}/all?type=8&includeGuids=1` +
                    '&X-Plex-Container-Start=0&X-Plex-Container-Size=20';
                return { path, body: await http.get<unknown>(path) };
            }
        },
        {
            name: 'section-episodes',
            fetch: async (http, captured) => {
                const keys = sectionKeys(captured.get('sections'), ['show']);
                if (keys.length === 0) return undefined;
                const picked = await firstPartBearingSectionAll(keys, key =>
                    http.get<unknown>(plexSectionAllPath(key, 0, 5, PLEX_TYPE_EPISODE))
                );
                return picked === undefined
                    ? undefined
                    : { path: plexSectionAllPath(picked.key, 0, 5, PLEX_TYPE_EPISODE), body: picked.body };
            },
            anonymise: body => synthesisePlexFilePaths(redactPlexLibraryListing(neutralisePlexWatchState(body)))
        },
        {
            name: 'metadata-detail',
            // Deliberately not the *first* item: a section can list a
            // Part-less row first (a bare `show` container, say), and a
            // fixture built from one never contracts getMediaDetails'
            // Media[0].Part[0].file/.size mapping. See G3. Same
            // container-level librarySectionUUID as section-all above.
            path: captured => {
                const id = firstRatingKeyWithPart(captured.get('section-all'));
                return id === undefined ? undefined : `/library/metadata/${id}`;
            },
            anonymise: body => synthesisePlexFilePaths(redactPlexLibraryListing(neutralisePlexWatchState(body)))
        }
    ],
    profilarr: [
        { name: 'status', path: '/api/v1/status' },
        { name: 'arr', path: '/api/v1/arr' },
        { name: 'health', path: '/api/v1/health' }
    ],
    cleanuparr: [
        { name: 'status', path: '/api/status' },
        { name: 'health-detailed', path: '/health/detailed' },
        { name: 'status-arrs', path: '/api/status/arrs', anonymise: body => rewriteUrls(body, 'url') },
        { name: 'status-download-client', path: '/api/status/download-client', anonymise: body => rewriteUrls(body, 'host') },
        { name: 'events', path: '/api/events?pageSize=50', anonymise: anonymiseCleanuparrEvents },
        { name: 'jobs', path: '/api/jobs' },
        { name: 'configuration-general', path: '/api/configuration/general' },
        // seeding-rules-<type>.json is captured by hand with GET /api/seeding-rules/<id> for each id in
        // status-download-client.json, until the script supports dependent paths.
        { name: 'configuration-download_cleaner', path: '/api/configuration/download_cleaner' },
        { name: 'configuration-queue_cleaner', path: '/api/configuration/queue_cleaner' },
        { name: 'queue-rules-stall', path: '/api/queue-rules/stall' },
        { name: 'queue-rules-slow', path: '/api/queue-rules/slow' },
        { name: 'configuration-malware_blocker', path: '/api/configuration/malware_blocker', anonymise: anonymiseBlocklistPaths },
        { name: 'configuration-seeker', path: '/api/configuration/seeker' },
        { name: 'strikes', path: '/api/strikes?page=1&pageSize=500', anonymise: anonymiseCleanuparrStrikes },
        { name: 'manualevents', path: '/api/manualevents?isResolved=false&pageSize=20', anonymise: anonymiseCleanuparrEvents }
    ],
    reclaimerr: [
        // Moved to specs/reclaimerr.json, the vendored spec the contract test reads.
        { name: 'openapi', path: '/api/v1/openapi.json' },
        { name: 'discovery', path: '/api/v1' },
        { name: 'system', path: '/api/v1/system' },
        { name: 'stats', path: '/api/v1/stats' },
        { name: 'rules', path: '/api/v1/rules' },
        { name: 'candidates', path: '/api/v1/candidates?page=1&per_page=200', anonymise: anonymiseReclaimerr },
        { name: 'protections', path: '/api/v1/protections?page=1&per_page=200&active_only=false', anonymise: anonymiseReclaimerr },
        {
            name: 'events',
            path: () => `/api/v1/events?limit=200&occurred_after=${encodeURIComponent(new Date(Date.now() - 365 * 86_400_000).toISOString())}`,
            anonymise: anonymiseReclaimerr
        }
    ],
    // No authentication of its own. Never captured: /api/settings, which answers with the Plex token and every *arr's API key.
    maintainerr: [
        { name: 'status', path: '/api/app/status' },
        { name: 'health', path: '/api/health' },
        { name: 'collections', path: '/api/collections' },
        { name: 'exclusions', path: '/api/rules/exclusion' },
        { name: 'collection-media', path: captured => maintainerrCollection(captured, 'movie', id => `/api/collections/media?collectionId=${id}`) },
        {
            name: 'collection-content',
            path: captured => maintainerrCollection(captured, 'movie', id => `/api/collections/media/${id}/content/1?size=100&sort=deleteSoonest&sortOrder=asc`)
        },
        // A show collection too: its content can hold fewer rows than its members (see the adapter).
        { name: 'collection-media-show', path: captured => maintainerrCollection(captured, 'show', id => `/api/collections/media?collectionId=${id}`) },
        {
            name: 'collection-content-show',
            path: captured => maintainerrCollection(captured, 'show', id => `/api/collections/media/${id}/content/1?size=100&sort=deleteSoonest&sortOrder=asc`)
        },
        { name: 'collection-logs', path: captured => maintainerrCollection(captured, 'movie', id => `/api/collections/logs/${id}/content/1?size=100&filter=1`) }
    ],
    // Behind the owner's bearer key, except /health. Server names and ids become stand-ins.
    tracearr: [
        { name: 'health', path: '/health' },
        { name: 'servers', path: '/api/v2/public/servers', anonymise: anonymiseTracearrServers },
        { name: 'users', path: '/api/v2/public/users?pageSize=100', anonymise: anonymiseTracearrUsers },
        { name: 'history', path: '/api/v2/public/history?pageSize=100', anonymise: anonymiseTracearrHistory },
        { name: 'watched-movies', path: '/api/v2/public/watched-media?media_type=movie&min_state=partial&pageSize=3', anonymise: anonymiseTracearrPlayed },
        { name: 'watched-episodes', path: '/api/v2/public/watched-media?media_type=episode&min_state=partial&pageSize=3', anonymise: anonymiseTracearrPlayed }
    ],
    // Reads only: every cruddb body here is `getById`, or `getAll` to find one file per state.
    tdarr: [
        { name: 'status', path: '/api/v2/status' },
        { name: 'nodes', path: '/api/v2/get-nodes', anonymise: anonymiseTdarrNodes },
        { name: 'statistics', path: '/api/v2/cruddb', body: tdarrRead('StatisticsJSONDB', 'statistics'), anonymise: anonymiseTdarrStatistics },
        ...(
            [
                ['file-queued', 'Queued'],
                ['file-success', 'Transcode success'],
                ['file-not-required', 'Not required'],
                ['file-error', 'Transcode error']
            ] as const
        ).map(([name, state]) => ({ name, fetch: (http: ServiceHttp) => tdarrFile(http, state), anonymise: anonymiseTdarrFile }))
    ],
    dispatcharr: [
        { name: 'version', path: '/api/core/version/' },
        // Scrubbed in lib/dispatcharrCapture.ts: these bodies hold IPTV provider credentials.
        { name: 'm3u-accounts', path: '/api/m3u/accounts/', anonymise: anonymiseDispatcharr },
        { name: 'epg-sources', path: '/api/epg/sources/', anonymise: anonymiseDispatcharr }
    ],
    // Behind a login that grimmorySession does once. Never captured: /api/v1/users/me (the account's
    // email) and /api/v1/app/libraries (answers 500 at v3.5.0). The audit log is admin only. Scrubbed
    // in lib/grimmoryCapture.ts.
    grimmory: [
        { name: 'healthcheck', path: '/api/v1/healthcheck' },
        { name: 'version', path: '/api/v1/version' },
        { name: 'libraries', path: '/api/v1/libraries', anonymise: anonymiseGrimmory },
        { name: 'libraries-health', path: '/api/v1/libraries/health' },
        { name: 'bookdrop-notification', path: '/api/v1/bookdrop/notification' },
        { name: 'bookdrop-files-pending', path: '/api/v1/bookdrop/files?status=pending&page=0&size=3', anonymise: anonymiseGrimmory },
        { name: 'app-books-page', path: '/api/v1/app/books?page=0&size=3', anonymise: anonymiseGrimmory },
        { name: 'app-books-search', path: '/api/v1/app/books/search?q=the&page=0&size=3', anonymise: anonymiseGrimmory },
        {
            name: 'book',
            // The first book of the page captured above: a made-up id would capture a 404.
            path: captured => {
                const id = (captured.get('app-books-page') as { content?: { id?: unknown }[] } | undefined)?.content?.[0]?.id;
                return typeof id === 'number' ? `/api/v1/books/${id}` : undefined;
            },
            anonymise: anonymiseGrimmory
        },
        { name: 'audit-logs', path: '/api/v1/audit-logs?page=0&size=20', anonymise: anonymiseGrimmory },
        { name: 'metadata-providers', path: '/api/v1/metadata/providers', anonymise: anonymiseGrimmory },
        { name: 'app-books-read', path: '/api/v1/app/books?page=0&size=3&status=READ', anonymise: anonymiseGrimmory },
        {
            name: 'book-read',
            // A book with a read status, for the status and date finished the adapter reads.
            path: captured => {
                const id = (captured.get('app-books-read') as { content?: { id?: unknown }[] } | undefined)?.content?.[0]?.id;
                return typeof id === 'number' ? `/api/v1/books/${id}` : undefined;
            },
            anonymise: anonymiseGrimmory
        },
        {
            name: 'metadata-prospective',
            // A POST that only reads (v3.5.0 saves nothing: the service is readOnly and no parser writes).
            // It answers an event stream, and every enabled provider is searched, which outlasts the default timeout.
            fetch: async (http, captured) => {
                const book = captured.get('book') as
                    | { id?: unknown; metadata?: { isbn13?: string; isbn10?: string; title?: string; authors?: string[] } }
                    | undefined;
                const providers = (captured.get('metadata-providers') as { name?: string; enabled?: boolean }[] | undefined)
                    ?.filter(p => p.enabled === true && typeof p.name === 'string')
                    .map(p => p.name as string);
                if (typeof book?.id !== 'number' || providers === undefined || providers.length === 0) return undefined;
                const meta = book.metadata;
                const isbn = meta?.isbn13 ?? meta?.isbn10;
                const search =
                    isbn !== undefined
                        ? { isbn }
                        : { ...(meta?.title === undefined ? {} : { title: meta.title }), ...(meta?.authors?.[0] === undefined ? {} : { author: meta.authors[0] }) };
                const path = `/api/v1/books/${book.id}/metadata/prospective`;
                const text = await http.postText(path, { bookId: book.id, providers, ...search }, { timeoutMs: 60_000 });
                return { path, body: parseEventStream(text) };
            },
            anonymise: anonymiseGrimmory
        }
    ],
    // Capture with no key or the admin key: the read-only key reaches only /api/stats.
    shelfmark: [
        { name: 'health', path: '/api/health' },
        { name: 'stats', path: '/api/stats' },
        // Scrubbed in lib/shelfmarkCapture.ts: these bodies hold hosts, paths, user names and indexer keys.
        { name: 'config', path: '/api/config', anonymise: anonymiseShelfmarkConfig },
        { name: 'status', path: '/api/status', anonymise: anonymiseShelfmarkStatus },
        { name: 'activity-snapshot', path: '/api/activity/snapshot', anonymise: anonymiseShelfmarkSnapshot },
        { name: 'activity-history', path: '/api/activity/history?limit=500', anonymise: anonymiseShelfmarkHistory },
        { name: 'metadata-search', path: '/api/metadata/search?query=the%20dutch%20republic%20israel&limit=3', anonymise: anonymiseShelfmarkSearch },
        {
            name: 'releases',
            // Every source Shelfmark has is searched, which outlasts the default timeout.
            fetch: async (http, captured) => {
                const books = (captured.get('metadata-search') as { books?: { provider?: string; provider_id?: string }[] } | undefined)?.books;
                const book = books?.[0];
                if (book?.provider === undefined || book.provider_id === undefined) return undefined;
                const path = `/api/releases?${new URLSearchParams({ provider: book.provider, book_id: book.provider_id, content_type: 'ebook' }).toString()}`;
                return { path, body: await http.get<unknown>(path, { timeoutMs: 120_000, retry: false }) };
            },
            anonymise: anonymiseShelfmarkReleases
        }
    ],
    // The public /api/v1 with an X-Api-Key from Profile, plus /api/health, which needs none. Never captured:
    // /api/config/*, whose bodies hold the TMDB, Seerr and media server keys.
    suggestarr: [
        { name: 'status', path: '/api/v1/status' },
        { name: 'health', path: '/api/health' },
        { name: 'me', path: '/api/v1/me', anonymise: anonymiseSuggestarr },
        { name: 'jobs', path: '/api/v1/jobs?per_page=100', anonymise: anonymiseSuggestarr },
        { name: 'runs', path: '/api/v1/runs?per_page=20', anonymise: anonymiseSuggestarr },
        {
            name: 'run',
            // The newest run, for the per-run deliveries only one run's read carries.
            path: captured => {
                const id = (captured.get('runs') as { data?: { id?: unknown }[] } | undefined)?.data?.[0]?.id;
                return typeof id === 'number' ? `/api/v1/runs/${id}` : undefined;
            },
            anonymise: anonymiseSuggestarr
        },
        { name: 'requests', path: '/api/v1/requests?per_page=50', anonymise: anonymiseSuggestarr },
        { name: 'requests-stats', path: '/api/v1/requests/stats' },
        { name: 'suggestions', path: '/api/v1/suggestions?status=all&per_page=50', anonymise: anonymiseSuggestarr },
        { name: 'installation-stats', path: '/api/v1/installation/stats' }
    ]
};

/** Server names are whatever the owner typed, and the ids are this install's own. */
function anonymiseTracearrServers(body: unknown): unknown {
    const b = body as Row & { data?: Row[] };
    return { ...b, data: (b.data ?? []).map((s, i) => ({ ...s, server_id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`, server_name: `Server ${i + 1}` })) };
}

/** Only the fields that link an account to its media server, with stand-ins for every id and name. */
function anonymiseTracearrUsers(body: unknown): unknown {
    const b = body as { data?: { accounts?: Row[] }[]; meta?: unknown };
    const id = (kind: number, n: number) => `00000000-0000-4000-${8000 + kind}-${String(n + 1).padStart(12, '0')}`;
    return {
        data: (b.data ?? []).map((u, i) => ({
            id: id(1, i),
            username: `user${i + 1}`,
            accounts: (u.accounts ?? []).map(a => ({ server_id: id(0, 0), server_type: a['server_type'], server_user_id: id(2, i), external_user_id: String(i + 1).padStart(32, '0'), username: `user${i + 1}`, removed_at: null }))
        })),
        meta: { nextCursor: null }
    };
}

/** Which titles the household played becomes numbered stand-ins; what stays is which fields are filled. */
function anonymiseTracearrPlayed(body: unknown): unknown {
    const rows = (body as { data?: Row[] }).data ?? [];
    const uuid = (n: number) => `00000000-0000-4000-8003-${String(n).padStart(12, '0')}`;
    const stand = (key: string, value: unknown, i: number): unknown => {
        if (value === null || ['media_type', 'watched_state', 'plays'].includes(key)) return value;
        if (key === 'media_id') return uuid(i + 1);
        if (key === 'show_media_id') return uuid(100);
        if (key === 'title') return `Title ${i + 1}`;
        if (key === 'show_title') return 'Some Show';
        if (key === 'last_watched_day') return `2026-01-${String(28 - i).padStart(2, '0')}`;
        if (key === 'year') return 2020;
        if (key === 'imdb_id') return `tt000000${i + 1}`;
        if (key === 'show_imdb_id') return 'tt0000100';
        return key.startsWith('show_') ? 100 : i + 1;
    };
    return { data: rows.map((r, i) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, stand(k, v, i)]))), meta: { nextCursor: null } };
}

/** How plays were delivered, never who watched what or when: every transcode and five others, titles and dates replaced. */
function anonymiseTracearrHistory(body: unknown): unknown {
    const rows = (body as { data?: Row[] }).data ?? [];
    const kept = [...rows.filter(r => r['is_transcode'] === true).slice(0, 5), ...rows.filter(r => r['is_transcode'] !== true).slice(0, 5)];
    const keep = ['media_type', 'is_transcode', 'video_decision', 'audio_decision', 'source_video_codec', 'source_audio_codec', 'resolution', 'product', 'transcode_info', 'subtitle_info'];
    return {
        data: kept.map((r, i) => ({
            server_id: '00000000-0000-4000-8000-000000000001',
            media_title: `Title ${i + 1}`,
            show_title: r['media_type'] === 'episode' ? 'Some Show' : null,
            year: 2020,
            started_at: new Date(Date.UTC(2026, 0, 28 - i)).toISOString(),
            ...Object.fromEntries(keep.map(k => [k, r[k]])),
            user: { id: '00000000-0000-4000-8001-000000000001', server_user_id: '00000000-0000-4000-8002-000000000001', username: 'user1' }
        })),
        meta: { nextCursor: null }
    };
}

function tdarrRead(collection: string, docID: string): unknown {
    return { data: { collection, mode: 'getById', docID } };
}

/** Every file with its state: a large answer, so it is read once for the four file fixtures. */
let tdarrFiles: Promise<Row[]> | undefined;
async function tdarrFile(http: ServiceHttp, state: string): Promise<{ path: string; body: unknown } | undefined> {
    const path = '/api/v2/cruddb';
    tdarrFiles ??= http
        .post<Row[] | Record<string, Row>>(path, { data: { collection: 'FileJSONDB', mode: 'getAll' } }, false, { timeoutMs: 60_000 })
        .then(all => Object.values(all));
    const hit = (await tdarrFiles).find(f => f.TranscodeDecisionMaker === state);
    return hit === undefined ? undefined : { path, body: await http.post<unknown>(path, tdarrRead('FileJSONDB', String(hit._id))) };
}

/** A node carries its whole config (API key, paths, addresses) and its processes; none of that is read, so none is kept. */
function anonymiseTdarrNodes(body: unknown): unknown {
    return Object.fromEntries(
        Object.values(body as Record<string, Row>).map((node, i) => {
            const { config: _config, processes: _processes, ...rest } = node;
            return [`node${i + 1}`, { ...rest, _id: `node${i + 1}`, nodeName: `Node ${i + 1}`, remoteAddress: '' }];
        })
    );
}

/** The warning names the owner's libraries. */
function anonymiseTdarrStatistics(body: unknown): unknown {
    return { ...(body as Row), processWarning: '' };
}

/**
 * The path is the id, so it is replaced. Only the flat fields are kept: the
 * nested ones are probe data and file times, and a transcoded file carries a
 * copy of the original's record there, real path included.
 */
function anonymiseTdarrFile(body: unknown): unknown {
    const rest = Object.fromEntries(Object.entries(body as Row).filter(([k, v]) => k !== 'history' && (v === null || typeof v !== 'object')));
    const name = 'Some.Show.S01E01.1080p.WEB-DL';
    const path = `/media/tv/Some Show/Season 01/${name}.mkv`;
    return { ...rest, _id: path, file: path, fileNameWithoutExtension: name, DB: 'library1', footprintId: 'footprint1' };
}

/** SuggestArr names the media server's users; the ids and names become stand-ins, kept apart by first sight. */
const suggestarrUsers = new Map<string, string>();
function anonymiseSuggestarr(body: unknown): unknown {
    const user = (v: unknown): unknown => {
        if (typeof v !== 'string' && typeof v !== 'number') return v;
        const key = String(v);
        if (!suggestarrUsers.has(key)) suggestarrUsers.set(key, `user${suggestarrUsers.size + 1}`);
        return suggestarrUsers.get(key);
    };
    const walk = (v: unknown): unknown => {
        if (Array.isArray(v)) return v.map(walk);
        if (typeof v !== 'object' || v === null) return v;
        const out: Row = {};
        for (const [k, x] of Object.entries(v as Row)) {
            if (k === 'username' || k === 'user_name' || k === 'media_user_id' || k === 'user_id') out[k] = user(x);
            else if (k === 'user_ids' && Array.isArray(x)) out[k] = x.map(user);
            else if (k === 'media_user' && typeof x === 'object' && x !== null) out[k] = { ...(x as Row), id: user((x as Row).id) };
            else out[k] = walk(x);
        }
        return out;
    };
    return walk(body);
}

/**
 * Reclaimerr names what is in the library, and its reasons name the people who
 * watched it. One mapper for candidates, protections and events, so a title
 * keeps the same stand-in (and TMDB id) everywhere it appears and the joins hold.
 */
const reclaimerrTitles = new Map<string, { title: string; tmdb: number }>();
function reclaimerrStandIn(row: Row): { title: string; tmdb: number } {
    const key = `${String(row.media_type)}:${String(row.tmdb_id ?? row.title)}`;
    const known = reclaimerrTitles.get(key);
    if (known !== undefined) return known;
    const n = reclaimerrTitles.size + 1;
    const made = { title: `Example ${row.media_type === 'series' ? 'Series' : 'Movie'} ${n}`, tmdb: 900_000 + n };
    reclaimerrTitles.set(key, made);
    return made;
}

function anonymiseReclaimerrRow(row: Row): Row {
    const out: Row = { ...row };
    if (typeof row.title === 'string') {
        const { title, tmdb } = reclaimerrStandIn(row);
        // A season or episode candidate's title ends in S01 or S01E02, which stays.
        const suffix = /\sS\d{2}(?:E\d{2})?$/.exec(row.title)?.[0] ?? '';
        out.title = `${title}${suffix}`;
        if (typeof row.tmdb_id === 'number') out.tmdb_id = tmdb;
    }
    for (const key of ['reason', 'lifecycle_reason', 'last_delete_error']) {
        if (typeof row[key] === 'string' && row[key] !== '') out[key] = `Example ${key.replaceAll('_', ' ')}`;
    }
    if (Array.isArray(row.blockers)) out.blockers = row.blockers.map((_, i) => `Example blocker ${i + 1}`);
    for (const key of ['candidate', 'protection']) {
        if (isRow(row[key])) out[key] = anonymiseReclaimerrRow(row[key]);
    }
    if (isRow(row.payload)) out.payload = anonymiseReclaimerrRow(row.payload);
    return out;
}

function anonymiseReclaimerr(body: unknown): unknown {
    if (!isRow(body) || !Array.isArray(body.items)) return body;
    return { ...body, items: (body.items as unknown[]).map(item => (isRow(item) ? anonymiseReclaimerrRow(item) : item)) };
}

/** The first Maintainerr collection of `type` in the captured list, put into `path`. */
function maintainerrCollection(captured: Map<string, unknown>, type: string, path: (id: number) => string): string | undefined {
    const list = captured.get('collections');
    const row = (Array.isArray(list) ? list : []).find((c: unknown) => isRow(c) && c.type === type) as { id?: unknown } | undefined;
    return typeof row?.id === 'number' ? path(row.id) : undefined;
}

/** A blocklist can live on the operator's own host or under their home directory; keep only URL-or-file. */
function anonymiseBlocklistPaths(body: unknown): unknown {
    if (!isRow(body)) return body;
    return Object.fromEntries(
        Object.entries(body).map(([k, v]) => {
            if (!isRow(v) || typeof v.blocklistPath !== 'string' || v.blocklistPath === '') return [k, v];
            const url = /^https?:\/\//i.test(v.blocklistPath);
            return [k, { ...v, blocklistPath: url ? 'https://blocklist.example/blocklist.txt' : '/config/blocklist.txt' }];
        })
    );
}

/** Titles, hashes and ids stand in for real ones; counts, kinds, flags and times stay. */
function anonymiseCleanuparrStrikes(body: unknown): unknown {
    if (!isRow(body) || !Array.isArray(body.items)) return body;
    return {
        ...body,
        items: (body.items as unknown[]).map((item, n): unknown => {
            if (!isRow(item)) return item;
            const hash = (n + 1).toString(16).padStart(8, '0').repeat(5);
            return {
                ...item,
                ...(typeof item.title === 'string' ? { title: `Example.Title.${n + 1}` } : {}),
                ...(typeof item.downloadId === 'string' ? { downloadId: hash } : {}),
                ...(typeof item.downloadItemId === 'string' ? { downloadItemId: `00000000-0000-0000-0000-${String(n + 1).padStart(12, '0')}` } : {}),
                ...(Array.isArray(item.strikes)
                    ? {
                          strikes: (item.strikes as unknown[]).map((s, i) =>
                              isRow(s) ? { ...s, id: `00000000-0000-0000-0001-${String(i + 1).padStart(12, '0')}`, jobRunId: null } : s
                          )
                      }
                    : {})
            };
        })
    };
}

/** Replaces event titles and hashes with stable dummies; one download's events share a hash. */
function anonymiseCleanuparrEvents(body: unknown): unknown {
    if (!isRow(body) || !Array.isArray(body.items)) return body;
    const hashes = new Map<string, string>();
    const titles = new Map<string, string>();
    const dummy = (map: Map<string, string>, key: string, make: (n: number) => string): string => {
        const known = map.get(key);
        if (known !== undefined) return known;
        const made = make(map.size + 1);
        map.set(key, made);
        return made;
    };
    return {
        ...body,
        items: (body.items as unknown[]).map((item): unknown => {
            if (!isRow(item)) return item;
            const out: Row = { ...item };
            if (typeof item.message === 'string') out.message = 'Example event message';
            if (typeof item.cleanedCategory === 'string') out.cleanedCategory = 'example-category';
            if (Array.isArray(item.failedImportReasons)) out.failedImportReasons = item.failedImportReasons.map(() => 'Example import failure reason');
            if (Array.isArray(item.grabbedItems)) out.grabbedItems = item.grabbedItems.map((_, i) => ({ title: `Example.Grab.${i + 1}` }));
            if (typeof item.itemTitle === 'string') out.itemTitle = dummy(titles, item.itemTitle, n => `Example.Title.${n}`);
            if (typeof item.itemHash === 'string') out.itemHash = dummy(hashes, item.itemHash, n => n.toString(16).padStart(8, '0').repeat(5));
            return out;
        })
    };
}

/** Points every `key` URL in the body at `<name>.example`, keeping the port. */
function rewriteUrls(body: unknown, key: string): unknown {
    if (Array.isArray(body)) return body.map(v => rewriteUrls(v, key));
    if (!isRow(body)) return body;
    return Object.fromEntries(
        Object.entries(body).map(([k, v]) => {
            if (k === key && typeof v === 'string') {
                try {
                    const u = new URL(v);
                    const label = String(body.name ?? 'host').toLowerCase().replace(/[^a-z0-9]+/g, '-');
                    return [k, `${u.protocol}//${label}.example${u.port === '' ? '' : `:${u.port}`}${u.pathname === '/' ? '/' : u.pathname}`];
                } catch {
                    return [k, 'http://host.example/'];
                }
            }
            return [k, rewriteUrls(v, key)];
        })
    );
}

function strategyFor(id: ServiceId, service: NonNullable<Config['services'][ServiceId]>): AuthStrategy {
    if (id === 'nzbget') {
        const n = service as { username?: string; password?: string };
        return basicAuth({
            ...(n.username === undefined ? {} : { username: n.username }),
            ...(n.password === undefined ? {} : { password: n.password })
        });
    }
    if (id === 'transmission') {
        const t = service as { username?: string; password?: string };
        return transmissionRpc({
            ...(t.username === undefined ? {} : { username: t.username }),
            ...(t.password === undefined ? {} : { password: t.password })
        });
    }
    if (id === 'qbittorrent') {
        const q = service as { url: string; timeout_ms: number; username?: string; password?: string };
        return qbittorrentSession({
            id,
            url: q.url,
            timeoutMs: q.timeout_ms,
            ...(q.username === undefined ? {} : { username: q.username }),
            ...(q.password === undefined ? {} : { password: q.password })
        });
    }
    if (id === 'deluge') {
        const d = service as { url: string; timeout_ms: number; password: string };
        return delugeSession({ id, url: d.url, timeoutMs: d.timeout_ms, password: d.password });
    }
    if (id === 'grimmory') {
        const g = service as { url: string; timeout_ms: number; username: string; password: string };
        return grimmorySession({ id, url: g.url, timeoutMs: g.timeout_ms, username: g.username, password: g.password });
    }
    if ((id === 'shelfmark' || id === 'maintainerr' || id === 'tdarr') && (service as { api_key?: string }).api_key === undefined) return noAuth;
    const key = (service as { api_key: string }).api_key;
    if (id === 'jellyfin' || id === 'emby') return embyToken(key, (id === 'emby' ? EMBY : JELLYFIN).apiKeys);
    if (id === 'plex') return plexToken(key);
    if (id === 'sabnzbd') return queryParamKey('apikey', key);
    if (id === 'bazarr') return apiKeyHeader('X-API-KEY', key);
    if (id === 'reclaimerr' || id === 'tracearr') return apiKeyHeader('Authorization', `Bearer ${key}`);
    if (id === 'dispatcharr') return apiKeyHeader('X-API-Key', key);
    return apiKeyHeader('X-Api-Key', key);
}

// `hostsOf`, `secretsOf`, `redact` and `hostsInAuthorityPosition` live in
// `scripts/lib/redact.ts`, shared with `integration.ts`: all three scripts
// need the same "every host the user configured" and "every credential"
// lists, and a second hand-written copy is exactly the kind of drift this
// phase exists to eliminate. They are also the only code standing between a
// live credential and a public repository, which is why they are tested
// (`test/scriptsRedact.test.ts`) rather than inlined, including the gate's
// own predicate above, which this script itself (top-level `loadConfig()` on
// import) is too awkward to unit test directly.

// `npm run capture -- plex` captures only Plex. No argument keeps the old
// behaviour, every configured service, which is the maintainer refresh.
const only = parseServiceFilter(process.argv.slice(2));

const configDir = process.env.ARR_MCP_CAPTURE_CONFIG ?? './config';
// `persist: false`: capturing fixtures reads the user's config; it must never
// write to the file holding their credentials.
const { config } = await loadConfig(configDir, { persist: false });
const secrets = secretsOf(config);
const hosts = hostsOf(config);

// Hosts rather than secrets: a Shelfmark with no authentication has none to hold.
if (hosts.length === 0) {
    console.error(`No services found in ${configDir}/config.yaml, nothing to capture.`);
    process.exit(1);
}

let captured = 0;
let skipped = 0;

// One instance per service type. Fixtures are recorded per service, not per
// instance (`test/fixtures/radarr` describes what a Radarr says, and an HD and
// a 4K instance answer the same shapes), so capturing both would mean the
// second silently overwrote the first.
const capturedTypes = new Set<ServiceId>();

for (const instance of listInstances(config)) {
    if (only !== undefined && !only.includes(instance.type)) continue;

    if (capturedTypes.has(instance.type)) {
        console.log(`  skipping ${instance.id}: already captured ${instance.type}`);
        continue;
    }
    capturedTypes.add(instance.type);

    const id = instance.type;
    const service = instance.config;

    const http = new ServiceHttp(id, service, strategyFor(id, service));
    const dir = join('test', 'fixtures', id);
    await mkdir(dir, { recursive: true });

    // Fixtures captured for this service so far, so an endpoint needing an id
    // can take a real one rather than inventing a 404.
    const soFar = new Map<string, unknown>();

    for (const endpoint of ENDPOINTS[id]) {
        let path: string | undefined;
        if (endpoint.fetch === undefined) {
            path = typeof endpoint.path === 'function' ? endpoint.path(soFar) : endpoint.path;
            if (path === undefined) {
                console.warn(`skipped  ${id}/${endpoint.name}: needs an id from an endpoint that did not capture`);
                skipped += 1;
                continue;
            }
        }

        try {
            let raw: unknown;
            if (endpoint.fetch !== undefined) {
                const result = await endpoint.fetch(http, soFar);
                if (result === undefined) {
                    console.warn(`skipped  ${id}/${endpoint.name}: needs an id from an endpoint that did not capture`);
                    skipped += 1;
                    continue;
                }
                raw = result.body;
            } else if (endpoint.text === true) {
                raw = await http.getText(path as string);
            } else if (endpoint.body === undefined) {
                raw = await http.get<unknown>(path as string);
            } else {
                raw = await http.post<unknown>(path as string, endpoint.body);
            }
            soFar.set(endpoint.name, raw);

            // Anonymise identity first, then redact credentials, so a value
            // the anonymiser rewrites is still checked for leaked secrets.
            const identified = endpoint.anonymise === undefined ? raw : endpoint.anonymise(raw);
            const serialised = JSON.stringify(redact(identified, secrets, hosts), null, 2);

            // The gate. If a configured credential or host survived, refuse to
            // write rather than trusting a reviewer to spot it in a diff.
            if (secrets.some(s => serialised.includes(s))) {
                console.error(`REFUSING TO WRITE ${id}/${endpoint.name}: a configured credential survived redaction`);
                process.exit(1);
            }
            if (secretParams(serialised).length > 0) {
                console.error(`REFUSING TO WRITE ${id}/${endpoint.name}: a credential in a URL survived redaction`);
                process.exit(1);
            }
            // hostsInAuthorityPosition, not a substring check: `redact()` above
            // only rewrites a host in authority position, so a blind substring
            // gate disagreed with it and fired on ordinary text (a host named
            // `plex` next to `agent: "tv.plex.agents.movie"`). Both now share
            // one predicate (scripts/lib/redact.ts), so they cannot drift
            // apart again. See C1.
            if (hostsInAuthorityPosition(serialised, hosts)) {
                console.error(`REFUSING TO WRITE ${id}/${endpoint.name}: a configured host survived redaction`);
                process.exit(1);
            }

            await writeFile(join(dir, `${endpoint.name}.json`), `${serialised}\n`);
            console.log(`captured ${id}/${endpoint.name}`);
            captured += 1;
        } catch (err) {
            // A missing endpoint is information, not a failure: it tells us the
            // service does not have that capability. Record and continue.
            //
            // `classifyFetchError` (src/core/errors.ts) deliberately embeds the
            // host in a Timeout/Unreachable ServiceError's own `.message`. The
            // fixture-writing path below never sees that (it redacts hosts out
            // of *captured response bodies*), but this line prints the error
            // itself, straight to the terminal, unredacted otherwise.
            console.warn(`skipped  ${id}/${endpoint.name}: ${redactHosts((err as Error).message, hosts)}`);
            skipped += 1;
        }
    }
}

console.log(`\n${captured} captured, ${skipped} skipped.`);
console.log('Review `git diff test/fixtures/` before committing: redaction is secrets-only by design.');
