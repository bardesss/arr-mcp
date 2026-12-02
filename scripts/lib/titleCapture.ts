/**
 * Fork-only library title scrubber for `capture-fixtures.ts` and
 * `capture-webhooks.ts` (issue #37).
 *
 * Upstream keeps real film, series, album and book titles in recorded fixtures.
 * This fork replaces library titles with deterministic placeholders (`Title N`,
 * `Episode N`, `Artist N`, `Album N`, `Track N`, `Author N`, `Collection N`)
 * while preserving the IDs and cross-field relationships that adapters and
 * contract tests rely on.
 *
 * Every scrubber here is idempotent: running a second pass (on the same
 * instance or a fresh one) produces the exact same output, and no field is
 * invented that was absent from the captured payload.
 *
 * Note: a real library title that already matches a placeholder literal such as
 * `Title 7` is treated as already scrubbed and keeps its number. External
 * catalog IDs (`tmdbId`, `tvdbId`, `imdbId`, MusicBrainz IDs) are preserved
 * intentionally per issue #37 so adapter contract joins stay intact.
 */
import type { ServiceId } from '../../src/config/schema.ts';
import { extractFileTitle, findMismatches } from '../../src/core/episodeMismatch.ts';
import { anonymiseImages, ANONYMOUS_URL, isRow, type Row } from './redact.ts';
import { parseTitleDenylist, type DenylistEntry } from './titleDenylist.ts';

export type TitleKind = 'title' | 'episode' | 'artist' | 'album' | 'track' | 'author' | 'collection';

const KIND_PREFIX: Record<TitleKind, string> = {
    title: 'Title',
    episode: 'Episode',
    artist: 'Artist',
    album: 'Album',
    track: 'Track',
    author: 'Author',
    collection: 'Collection'
};

const PLACEHOLDER_BY_KIND: Record<TitleKind, RegExp> = {
    title: /^Title ([1-9]\d*)$/,
    episode: /^Episode ([1-9]\d*)$/,
    artist: /^Artist ([1-9]\d*)$/,
    album: /^Album ([1-9]\d*)$/,
    track: /^Track ([1-9]\d*)$/,
    author: /^Author ([1-9]\d*)$/,
    collection: /^Collection ([1-9]\d*)$/
};
const PLACEHOLDER_MISMATCH_EPISODE = /^Episode([1-9]\d*) Label\1$/;
const mismatchEpisodeLabel = (n: number): string => `Episode${n} Label${n}`;

const MEDIA_EXT_LIST =
    '(?:mkv|mp4|avi|mov|m4v|ts|m2ts|mpg|mpeg|vob|ogm|wmv|flv|webm|iso|nzb|rar|zip|7z|epub|pdf|mobi|azw3|cbz|cbr|m4b|flac|mp3|m4a|ogg|opus|wav|aac|alac|srt|ass|sub|idx|vtt|nfo)';
const RELEASE_TITLE_PLACEHOLDER = new RegExp(
    `^Title\\.([1-9]\\d*)(?:\\.(S\\d{1,4}(?:E\\d{1,4}(?:-?E\\d{1,4})?)?))?(?:\\.Part[1-9]\\d*)?\\.(?:1080p\\.WEB-DL\\.x264-GROUP|FLAC-GROUP)(?:\\.(?:${MEDIA_EXT_LIST.slice(3, -1)}|torrent)){0,2}$`,
    'i'
);
const EPISODE_CODE_RANGE = /(?<![A-Za-z0-9])S(\d{1,4})E(\d{1,4})(?:(?:-[Ee]?|[Ee])(\d{1,4}))?(?!\d)/gi;
const SEASON_ONLY_CODE = /\bS(\d{2,4})\b/i;
const ALT_EPISODE_CODE = /(?:^|[\s._-])(\d{1,2})x(\d{2,3})(?:-(\d{2,3}))?(?=$|[\s._-])/gi;
const PAREN_YEAR = /\((\d{4})\)/;
const FILE_EXTENSION = /(\.(?:mkv|mp4|avi|mov|m4v|ts|m2ts|mpg|mpeg|vob|ogm|wmv|flv|webm|iso|flac|mp3|m4a|m4b|ogg|opus|wav|aac|alac|epub|pdf|mobi|azw3|cbz|cbr|rar|zip|7z|srt|ass|sub|idx|vtt|nfo|torrent|nzb)(?:\.nzb)?)$/i;
const PLACEHOLDER_SLUG = /^title-([1-9]\d*)$/;
const PLACEHOLDER_UNMAPPED = /^Unmapped ([1-9]\d*)$/;
const PLACEHOLDER_ALTERNATE = /^Title [1-9]\d* Alternate [1-9]\d*$/;
const SYNTHETIC_TV_PATH_TITLE = /^\/(?:media|library)\/(?:tv|whisparr)\/(Title [1-9]\d*)\//;
const SYNTHETIC_MUSIC_PATH = /^\/(?:media|library)\/music\/(Artist [1-9]\d*)(?:\/(Album [1-9]\d*))?(?:\/|$)/;
const SYNTHETIC_GUID_URL = /^https:\/\/indexer\.example\.test\/guid\/([1-9]\d*)$/;
const PLEX_GUID_TMDB = /^tmdb:\/\/(\d+)$/i;
const PLEX_GUID_TVDB = /^tvdb:\/\/(\d+)$/i;
const PLEX_GUID_MBID = /^mbid:\/\/([0-9a-f-]{36})$/i;
const PLAYBACK_TYPE = /^(?:playback\.|(?:Video|Audio)Playback)/i;
const CANONICAL_PLAYBACK_SENTENCE =
    /^User \d+ (?:is playing|has finished playing|has started playing) Title [1-9]\d*(?: on Device \d+)?$/;
const ENGLISH_PLAYBACK_SENTENCE =
    /^(User \d+ (?:is playing|has finished playing|has started playing) )(.+?)(?: (on [^\r\n]+))?$/;
const USER_PREFIX = /^(User \d+)\b/;
const GENERIC_SECTION_TITLE = /^(?:Movies|TV Shows|Shows|Music|Books|Library|All Movies|All Shows|All Artists|All Episodes)$/i;
const SAB_DOTTED_RELEASE =
    /(?<![A-Za-z0-9/\\.-])(?:[A-Za-z0-9][A-Za-z0-9_-]*\.){3,}[A-Za-z0-9_-]+(?![A-Za-z0-9])/g;
const MEDIA_FILENAME_TOKEN = new RegExp(
    `(?<![A-Za-z0-9/\\\\.-])(?:[A-Za-z0-9][A-Za-z0-9_-]*\\.)+${MEDIA_EXT_LIST}(?![A-Za-z0-9])`,
    'gi'
);
const SAFE_DOTTED_TOKEN =
    /^(?:news\d+\.example\.test|service\.example\.test|indexer\.example\.test|sabnzbd\.org|[\d.]+|[A-Za-z0-9_-]+\.py\d*)$/i;
const PROTECTED_PLACEHOLDER_SOURCE = [
    'Title\\.[1-9]\\d*(?:\\.S\\d{1,4}(?:E\\d{1,4}(?:-?E\\d{1,4})?)?)?(?:\\.Part[1-9]\\d*)?\\.(?:1080p\\.WEB-DL\\.x264-GROUP|FLAC-GROUP)(?:\\.(?:mkv|mp4|avi|m4v|ts|flac|mp3|m4a|m4b|epub|pdf|mobi|azw3|rar|zip|7z|srt|ass|torrent|nzb)){0,2}',
    'Release\\.Name(?:\\.[1-9]\\d*)?\\.1080p\\.WEB-DL\\.x264-GROUP',
    'Series\\.Title\\.S\\d{1,4}E\\d{1,4}(?:-?E\\d{1,4})?\\.1080p\\.WEB-DL\\.x264-GROUP',
    'Scene\\.[1-9]\\d*(?:\\.Part[1-9]\\d*)?\\.1080p\\.WEB-DL\\.x264-GROUP',
    '(?:Title|Episode|Artist|Album|Track|Author|Collection|Indexer|Unmapped|Example Book|Example Movie|Example Series|Example Author|Example Library|Site|Scene|User|Device|Member|Person|Studio|Network|Comment|Fixture message|Health message|Status message) [1-9]\\d*',
    'Episode[1-9]\\d* Label[1-9]\\d*',
    'Example\\.(?:Title|Grab)\\.[1-9]\\d*',
    'nzbget item [1-9]\\d*',
    'news[1-9]\\d*\\.example\\.test',
    'service\\.example\\.test',
    'indexer\\.example\\.test'
].join('|');
const PROTECTED_PLACEHOLDER_RE = new RegExp(`(?<![\\p{L}\\p{N}])(?:${PROTECTED_PLACEHOLDER_SOURCE})(?![\\p{L}\\p{N}])`, 'giu');
const FREE_TEXT_WORD_RE = /[\p{L}\p{M}\p{N}]+/gu;
const COMBINING_MARKS_RE = /\p{M}+/gu;
const VALID_TITLE_SEP_RE = /^[\s._:'\u2019/&,+!?()-]+$/;
const LEADING_ARTICLE_WORDS = new Set(['the', 'a', 'an']);
const DIAGNOSTIC_UNIX_MEDIA_PATH = new RegExp(
    `(?<![A-Za-z0-9:/])\\/(?:[^\\r\\n"'<>|;:]|:(?!\\s)|(?<=[\\p{L}])'(?=[\\p{L}]))+\\.${MEDIA_EXT_LIST}(?![A-Za-z0-9])`,
    'giu'
);
const DIAGNOSTIC_WIN_MEDIA_PATH = new RegExp(
    `(?<![A-Za-z0-9])[A-Za-z]:\\\\(?:[^\\r\\n"'<>|;]|(?<=[\\p{L}])'(?=[\\p{L}]))+\\.${MEDIA_EXT_LIST}(?![A-Za-z0-9])`,
    'giu'
);
const DIAGNOSTIC_QUOTED_PATH = /(['"])((?:\/|[A-Za-z]:\\)[^'"\r\n]+)\1/g;
const DIR_PATH_STOP_WORDS =
    '(?:is|are|was|were|has|have|had|does|do|did|can|could|will|would|should|cannot|not|and|or|but|because|until|since|while|when|if|that|which|gone|missing|failed|retry|exists?|found|unavailable)';
const DIR_PATH_WORD = `(?!${DIR_PATH_STOP_WORDS}\\b)[\\p{L}\\d](?:[^\\s"'<>|;,:!?()]|(?<=[\\p{L}])'(?=[\\p{L}]))*`;
const DIAGNOSTIC_UNQUOTED_DIR_PATH = new RegExp(
    `(?<![A-Za-z0-9:/])(?:(?:\\/(?:[^\\s"'<>|;,:!?()]|(?<=[\\p{L}])'(?=[\\p{L}]))+){2,}|[A-Za-z]:\\\\(?:[^\\s"'<>|;,]|(?<=[\\p{L}])'(?=[\\p{L}]))+)(?:(?:\\s+(?:(?:&|\\+|-(?!\\s))|(?:(?:(?:of|the|and|a|an|in|on|at|to|for|by|de|la|el|le|du|or|vs)\\s+)+${DIR_PATH_WORD})|${DIR_PATH_WORD}|(?:\\(\\d{4}\\))|(?:\\[[^\\]]+\\])))+)?(?<!\\.)`,
    'giu'
);
const SAFE_SYNTHETIC_ROOT_DIR =
    /^\/(?:media|library)\/(?:movies|tv|music|books|whisparr|library|nzbget)(?:-[1-9]\d*)?(?:\/(?:path|item))?$/i;
const SAFE_SYNTHETIC_ENTITY_PATH = new RegExp(
    `^\\/(?:media|library)\\/(?:movies|tv|music|books|whisparr|library|nzbget)(?:-[1-9]\\d*)?\\/(?:Title|Artist|Album|Track|Author|Unmapped|Site|Example Book|Fixture [A-Za-z]+) [1-9]\\d*(?: \\(\\d{4}\\))?(?:\\/(?:Season \\d{2,4}|Album [1-9]\\d*))?(?:\\/(?:(?:Title|Artist|Album|Track|Author|Site|Example Book|Fixture [A-Za-z]+) [1-9]\\d*(?: \\(\\d{4}\\))?(?: - S\\d{1,4}E\\d{1,4}(?:-?E\\d{1,4})?(?: - (?:Episode [1-9]\\d*|Episode[1-9]\\d* Label[1-9]\\d*))?)?|01 - Track [1-9]\\d*|Title\\.[1-9]\\d*(?:\\.S\\d{1,4}(?:E\\d{1,4}(?:-?E\\d{1,4})?)?)?(?:\\.Part[1-9]\\d*)?(?:\\.(?:1080p\\.WEB-DL\\.x264-GROUP|FLAC-GROUP))?)(?:\\.${MEDIA_EXT_LIST})?)?$`,
    'i'
);
const SAFE_SYNTHETIC_RELEASE_PATH = new RegExp(
    `^\\/(?:(?:media|library)\\/(?:movies|tv|music|books|whisparr|library|nzbget)(?:-[1-9]\\d*)?|downloads)\\/(?:Title\\.[1-9]\\d*(?:\\.S\\d{1,4}(?:E\\d{1,4}(?:-?E\\d{1,4})?)?)?(?:\\.Part[1-9]\\d*)?(?:\\.(?:1080p\\.WEB-DL\\.x264-GROUP|FLAC-GROUP))?(?:\\.${MEDIA_EXT_LIST}){0,2}|Release\\.Name(?:\\.[1-9]\\d*)?\\.1080p\\.WEB-DL\\.x264-GROUP(?:\\.${MEDIA_EXT_LIST})?|Series\\.Title\\.S\\d{1,4}E\\d{1,4}(?:-?E\\d{1,4})?\\.1080p\\.WEB-DL\\.x264-GROUP(?:\\.${MEDIA_EXT_LIST})?|Scene\\.[1-9]\\d*(?:\\.Part[1-9]\\d*)?\\.1080p\\.WEB-DL\\.x264-GROUP(?:\\.${MEDIA_EXT_LIST})?|scene-[1-9]\\d*)$`,
    'i'
);
const isSafeSyntheticMediaPath = (value: string): boolean =>
    SAFE_SYNTHETIC_ROOT_DIR.test(value) ||
    SAFE_SYNTHETIC_ENTITY_PATH.test(value) ||
    SAFE_SYNTHETIC_RELEASE_PATH.test(value);
const SAFE_API_PATH = /^\/api(?:\/|$)/;
const SEASON_FOLDER_RE = /^season\s*(\d{1,3})$/i;
const SPECIALS_FOLDER_RE = /^specials?$/i;
const EPISODE_WORD_RE = /\bepisode\s*(\d{1,4})\b/i;
const FREE_TEXT_STOP_WORDS = new Set([
    'removed', 'added', 'deleted', 'handled', 'excluded', 'unavailable', 'missing', 'failed',
    'error', 'warning', 'pending', 'queued', 'complete', 'completed', 'downloading', 'imported',
    'grabbed', 'renamed', 'series', 'movie', 'movies', 'episode', 'episodes', 'season', 'album',
    'artist', 'track', 'book', 'collection', 'client', 'indexer', 'download', 'health', 'status',
    'unknown', 'default', 'media', 'video', 'audio', 'title', 'file', 'folder', 'path', 'disk',
    'space', 'root', 'queue', 'history', 'import', 'unpack', 'verify', 'repair', 'retry',
    'timeout', 'offline', 'online', 'paused', 'running', 'stopped', 'started', 'finished',
    'playing', 'system', 'server', 'service', 'update', 'refresh', 'search', 'scan', 'check',
    'test', 'none', 'null', 'true', 'false', 'the', 'and', 'for', 'with', 'from', 'this', 'that',
    'not', 'are', 'was', 'has', 'have', 'been', 'can', 'will', 'all', 'one', 'two', 'new', 'old'
]);
const MAINTAINERR_LOG_VERBS = new Set([
    'Added',
    'Successfully handled',
    'Removed',
    'Added a specific exclusion for'
]);

// Already-anonymised patterns from service-specific scrubbers so defensive
// handlers stay strictly idempotent when run after `endpoint.anonymise`.
const ALREADY_WHISPARR_SITE = /^Site [1-9]\d*$/;
const ALREADY_WHISPARR_SCENE = /^Scene [1-9]\d*$/;
const ALREADY_WHISPARR_RELEASE = /^Scene\.[1-9]\d*(?:\.Part[1-9]\d*)?\.1080p\.WEB-DL\.x264-GROUP(?:\.[a-z0-9]{2,4})?$/i;
const ALREADY_EPISODEFILE_RELEASE = /^Series\.Title\.S\d{1,4}E\d{1,4}(?:-?E\d{1,4})?\.1080p\.WEB-DL\.x264-GROUP$/;
const ALREADY_GENERIC_RELEASE = /^Release\.Name(?:\.[1-9]\d*)?\.1080p\.WEB-DL\.x264-GROUP$/;
const ALREADY_NZBGET_ITEM = /^nzbget item [1-9]\d*$/;
const ALREADY_GRIMMORY_BOOK = /^Example Book \d+$/;
const ALREADY_GRIMMORY_AUTHOR = /^Example Author \d+$/;
const ALREADY_RECLAIMERR_TITLE = /^Example (?:Movie|Series) [1-9]\d*(?:\sS\d{2}(?:E\d{2})?)?$/;
const ALREADY_CLEANUPARR_TITLE = /^Example\.(?:Title|Grab)\.[1-9]\d*$/;
const ALREADY_PLEX_FIXTURE = /^Fixture [A-Za-z]+ [1-9]\d*$/;

const ALREADY_SYNTHETIC_MEDIA_FILE = new RegExp(
    `^Title\\.[1-9]\\d*(?:\\.S\\d{1,4}(?:E\\d{1,4}(?:-?E\\d{1,4})?)?)?(?:\\.Part[1-9]\\d*)?(?:\\.${MEDIA_EXT_LIST}){1,2}$`,
    'i'
);

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const pad2 = (value: number): string => String(Math.max(0, Math.trunc(value))).padStart(2, '0');
const normalizeText = (value: string): string => value.trim().replace(/\s+/g, ' ').toLowerCase();
const foldToken = (value: string): string => value.normalize('NFKD').replace(COMBINING_MARKS_RE, '').toLowerCase();
const tokenizeText = (value: string): string[] =>
    (value.match(FREE_TEXT_WORD_RE) ?? []).map(foldToken).filter(t => t !== '');
const nonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';
const firstNonEmpty = (...values: unknown[]): string | undefined => {
    for (const v of values) {
        if (nonEmptyString(v)) return v;
    }
    return undefined;
};
const hasKey = (row: Row, key: string): boolean => Object.prototype.hasOwnProperty.call(row, key);

const replaceNonEmpty = (value: unknown, replacement: string): unknown =>
    typeof value === 'string' && value !== '' ? replacement : value;

const mapArray = <T>(value: unknown, fn: (item: unknown, index: number) => T): unknown =>
    Array.isArray(value) ? (value as unknown[]).map(fn) : value;

const mapRecords = (body: unknown, fn: (row: Row, index: number) => Row): unknown =>
    isRow(body) && Array.isArray(body.records)
        ? { ...body, records: (body.records as unknown[]).map((r, i) => (isRow(r) ? fn(r, i) : r)) }
        : body;

const mapRows = (body: unknown, fn: (row: Row, index: number) => Row): unknown =>
    Array.isArray(body) ? (body as unknown[]).map((r, i) => (isRow(r) ? fn(r, i) : r)) : body;

const lastRegexMatch = (re: RegExp, value: string): RegExpExecArray | null => {
    const global = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
    let found: RegExpExecArray | null = null;
    for (let m = global.exec(value); m !== null; m = global.exec(value)) found = m;
    return found;
};

const padAtLeast2 = (digits: string): string => (digits.length >= 2 ? digits : digits.padStart(2, '0'));

const extractEpisodeCodeFromSegment = (segment: string): string | undefined => {
    const se = lastRegexMatch(EPISODE_CODE_RANGE, segment);
    if (se !== null) {
        const s = padAtLeast2(se[1]!);
        const e = padAtLeast2(se[2]!);
        return se[3] !== undefined ? `S${s}E${e}-E${padAtLeast2(se[3])}` : `S${s}E${e}`;
    }
    const nx = lastRegexMatch(ALT_EPISODE_CODE, segment);
    if (nx !== null) {
        const base = `S${padAtLeast2(nx[1]!)}E${padAtLeast2(nx[2]!)}`;
        return nx[3] !== undefined ? `${base}-E${padAtLeast2(nx[3])}` : base;
    }
    return undefined;
};

const extractEpisodeCode = (value: unknown): string | undefined => {
    if (typeof value !== 'string') return undefined;
    // Check the filename (basename) first so a parent folder like `S01E01 Collection/`
    // never overrides the file's own `3x04` or `Season 03/Episode 4.mkv` numbering.
    const parts = value.split(/[/\\]/).filter(p => p !== '');
    const base = (parts.at(-1) ?? '').replace(/\.[^./]+$/, '');
    const parent = (parts.at(-2) ?? '').trim();
    const fromBase = extractEpisodeCodeFromSegment(base);
    if (fromBase !== undefined) return fromBase;
    const worded = EPISODE_WORD_RE.exec(base);
    if (worded?.[1] !== undefined) {
        let seasonDigits: string | undefined;
        if (SPECIALS_FOLDER_RE.test(parent)) {
            seasonDigits = '00';
        } else {
            const folder = SEASON_FOLDER_RE.exec(parent);
            if (folder?.[1] !== undefined) seasonDigits = padAtLeast2(folder[1]);
        }
        if (seasonDigits !== undefined) {
            return `S${seasonDigits}E${padAtLeast2(worded[1])}`;
        }
    }
    return extractEpisodeCodeFromSegment(value);
};

export const extractEpisodeCodeFrom = (...values: unknown[]): string | undefined => {
    for (const v of values) {
        const code = extractEpisodeCode(v);
        if (code !== undefined) return code;
    }
    return undefined;
};

const extractSeasonOrEpisodeCode = (value: unknown): string | undefined => {
    const ep = extractEpisodeCode(value);
    if (ep !== undefined) return ep;
    if (typeof value !== 'string') return undefined;
    const season = SEASON_ONLY_CODE.exec(value);
    return season !== null ? `S${season[1]}` : undefined;
};

const extractExtension = (value: unknown): string => {
    if (typeof value !== 'string') return '';
    return FILE_EXTENSION.exec(value)?.[1] ?? '';
};

const extractYearFromPath = (value: unknown): number | undefined => {
    if (typeof value !== 'string') return undefined;
    const match = PAREN_YEAR.exec(value);
    if (match === null) return undefined;
    const yr = Number(match[1]);
    return yr >= 1900 && yr <= 2100 ? yr : undefined;
};

/** Splits a strong key like `tmdb:movie:603` into `[namespace, idValue, domain]`. */
function parseStrongKey(key: string): { ns: string; value: string; domain?: string } | undefined {
    const lastColon = key.lastIndexOf(':');
    if (lastColon <= 0) return undefined;
    const ns = key.slice(0, lastColon);
    const value = key.slice(lastColon + 1);
    if (value === '') return undefined;
    let domain: string | undefined;
    if (ns === 'radarr:movie' || ns === 'tmdb:movie' || ns === 'imdb:movie') domain = 'movie';
    else if (ns === 'sonarr:series' || ns === 'tvdb:series' || ns === 'tmdb:series' || ns === 'imdb:series') domain = 'series';
    else if (ns === 'whisparr:series' || ns === 'whisparr:tvdb') domain = 'whisparr';
    else if (ns === 'shelfmark:book' || ns === 'shelfmark:task' || ns === 'grimmory:book') domain = 'book';
    return domain === undefined ? { ns, value } : { ns, value, domain };
}

type KindPool = {
    byId: Map<string, number>;
    byNorm: Map<string, number>;
    idsOfNum: Map<number, Map<string, string>>;
    domainOfNum: Map<number, string>;
    taken: Set<number>;
    next: number;
};

const emptyPool = (): KindPool => ({
    byId: new Map(),
    byNorm: new Map(),
    idsOfNum: new Map(),
    domainOfNum: new Map(),
    taken: new Set(),
    next: 1
});

/** Endpoints that carry authoritative entity lists and should seed IDs before free-text/queue/log endpoints. */
const AUTHORITATIVE_ENDPOINT_ORDER = new Set([
    'rootfolder',
    'movie',
    'movie-detail',
    'series',
    'episode',
    'artist',
    'artist-detail',
    'album',
    'items-library',
    'section-all',
    'section-artists',
    'section-episodes',
    'collections',
    'collection-media',
    'collection-media-show',
    'collection-content',
    'collection-content-show',
    'metadata-search',
    'queue',
    'requests'
]);

/**
 * Explicit registry of endpoints that carry no library titles so tests can
 * verify every `(service, endpoint)` in `capture-fixtures.ts` is accounted for.
 */
export const NON_TITLE_ENDPOINTS: Readonly<Record<ServiceId, readonly string[]>> = {
    radarr: ['system-status', 'diskspace', 'system-task', 'log', 'qualityprofile', 'tag', 'tag-detail'],
    sonarr: ['system-status', 'diskspace', 'system-task', 'log', 'qualityprofile', 'tag', 'tag-detail'],
    whisparr: ['system-status', 'diskspace', 'system-task'],
    lidarr: ['system-status', 'diskspace', 'system-task', 'log', 'qualityprofile', 'metadataprofile', 'tag', 'tag-detail', 'indexer'],
    prowlarr: ['system-status', 'health', 'diskspace', 'indexer', 'indexerstatus', 'indexerstats', 'history', 'command', 'log'],
    bazarr: ['system-status', 'system-health', 'log', 'providers'],
    jellyfin: ['system-info', 'users', 'scheduled-tasks'],
    emby: ['system-info', 'users', 'scheduled-tasks', 'log-user'],
    seerr: ['status', 'user', 'settings-about', 'log'],
    sabnzbd: ['version', 'server-stats'],
    nzbget: ['version', 'status', 'systemhealth', 'log'],
    transmission: ['session-get'],
    qbittorrent: ['version', 'preferences'],
    deluge: [
        'web-connected',
        'web-disconnected',
        'hosts',
        'host-status',
        'host-status-online',
        'host-status-offline',
        'daemon-version',
        'config-values',
        'free-space',
        'session-running',
        'session-paused',
        'torrent-status-unknown',
        'unknown-method',
        'login-refused'
    ],
    plex: ['identity', 'accounts', 'sections'],
    profilarr: ['status', 'arr', 'health'],
    cleanuparr: [
        'status',
        'health-detailed',
        'status-arrs',
        'status-download-client',
        'jobs',
        'configuration-general',
        'configuration-download_cleaner',
        'configuration-queue_cleaner',
        'queue-rules-stall',
        'queue-rules-slow',
        'configuration-malware_blocker',
        'configuration-seeker'
    ],
    reclaimerr: ['openapi', 'discovery', 'system', 'stats', 'rules'],
    maintainerr: ['status', 'health'],
    dispatcharr: ['version', 'm3u-accounts', 'epg-sources'],
    grimmory: ['healthcheck', 'version', 'libraries', 'libraries-health', 'bookdrop-notification', 'audit-logs', 'metadata-providers'],
    shelfmark: ['health', 'stats', 'config'],
    suggestarr: ['status', 'health', 'me', 'jobs', 'requests-stats', 'installation-stats']
};

type FreeTextTrieNode = {
    children: Map<string, FreeTextTrieNode>;
    placeholder?: string;
};

/**
 * Stateful per-capture-run title scrubber.
 *
 * Keep one instance for an entire capture run so the same movie, series,
 * episode, artist, album or book receives the same placeholder across
 * endpoints and across services (`radarr` + `bazarr` + `jellyfin`, etc.).
 */
export class TitleScrubber {
    readonly #pools: Record<TitleKind, KindPool> = {
        title: emptyPool(),
        episode: emptyPool(),
        artist: emptyPool(),
        album: emptyPool(),
        track: emptyPool(),
        author: emptyPool(),
        collection: emptyPool()
    };

    /** Maps canonical token sequences of non-placeholder titles to their placeholder for free-text scrubbing. */
    readonly #realTexts = new Map<string, string>();
    /** Multi-word real library titles observed in this run for the always-on write-refusal self-check. */
    readonly #observedTitles = new Set<string>();
    /** Maps 1-2 character titles (e.g. `up`, `it`) for context-scoped matching (`"Up"`, `Up (2009)`, `Up.2009`). */
    readonly #shortRealTexts = new Map<string, string>();
    #freeTextTrie: FreeTextTrieNode = { children: new Map() };
    #shortTextRegex: RegExp | null = null;
    #freeTextDirty = true;
    /** Tracks `baseRoot -> Map<realRootPath, syntheticRootPath>` so multi-root setups stay linked. */
    readonly #rootFolders = new Map<string, Map<string, string>>();
    /** Tracks synthetic root paths already allocated or reserved per `baseRoot` so distinct roots never collide. */
    readonly #usedRootSynthetics = new Map<string, Set<string>>();
    /** Tracks synthetic roots pre-reserved from the input batch before real roots are allocated. */
    readonly #reservedRootSynthetics = new Map<string, Set<string>>();
    /** Maps real Prowlarr URL guids to unique synthetic URL guids. */
    readonly #guidUrls = new Map<string, number>();
    readonly #takenGuids = new Set<number>();
    #nextGuid = 1;
    /** Maps magnet `dn=` values so Shelfmark IDs keep matching across `id`, `item_key`, `source_id`. */
    readonly #magnetNames = new Map<string, number>();
    /** Increments whenever two previously separate placeholder numbers are unified. */
    #mergeGeneration = 0;

    get mergeGeneration(): number {
        return this.#mergeGeneration;
    }

    /**
     * Builds a denylist from multi-word library titles observed during this
     * capture run so the capture write gate refuses to write any file where a
     * known title survived in an unexpected field, even without an external
     * `ARR_MCP_FIXTURE_TITLE_DENYLIST`.
     */
    buildObservedTitleDenylist(): DenylistEntry[] {
        if (this.#observedTitles.size === 0) return [];
        return parseTitleDenylist([...this.#observedTitles].join('\n'));
    }

    #reservePlaceholders(node: unknown): void {
        if (typeof node === 'string') {
            for (const kind of Object.keys(PLACEHOLDER_BY_KIND) as TitleKind[]) {
                const match = PLACEHOLDER_BY_KIND[kind].exec(node);
                if (match !== null) this.#pools[kind].taken.add(Number(match[1]));
            }
            for (const mismatchMatch of node.matchAll(/\bEpisode([1-9]\d*) Label\1\b/g)) {
                this.#pools.episode.taken.add(Number(mismatchMatch[1]));
            }
            const relMatch = RELEASE_TITLE_PLACEHOLDER.exec(node);
            if (relMatch !== null) this.#pools.title.taken.add(Number(relMatch[1]));
            const slugMatch = PLACEHOLDER_SLUG.exec(node);
            if (slugMatch !== null) this.#pools.title.taken.add(Number(slugMatch[1]));
            const guidMatch = SYNTHETIC_GUID_URL.exec(node);
            if (guidMatch !== null) this.#takenGuids.add(Number(guidMatch[1]));
            const dnMatch = /(?:[?&]|%3F|%26)dn(?:=|%3D)Title\.([1-9]\d*)(?:[&\s]|%26|$)/i.exec(node);
            if (dnMatch !== null) this.#pools.title.taken.add(Number(dnMatch[1]));
            const trimmedRoot = node.replace(/[/\\]+$/, '');
            const rootMatch = /^(\/media\/(?:movies|tv|music|whisparr|books))(?:-(?:[2-9]|[1-9]\d+))?$/.exec(trimmedRoot);
            if (rootMatch !== null) {
                const base = rootMatch[1]!;
                let reserved = this.#reservedRootSynthetics.get(base);
                if (reserved === undefined) {
                    reserved = new Set();
                    this.#reservedRootSynthetics.set(base, reserved);
                }
                reserved.add(trimmedRoot);
            }
            return;
        }
        if (Array.isArray(node)) {
            for (const item of node) this.#reservePlaceholders(item);
            return;
        }
        if (isRow(node)) {
            for (const value of Object.values(node)) this.#reservePlaceholders(value);
        }
    }

    #hasStrongConflict(
        pool: KindPool,
        num: number,
        parsedStrong: readonly { ns: string; value: string; domain?: string }[],
        rejectDisjointExternal = false
    ): boolean {
        const existingDomain = pool.domainOfNum.get(num);
        const existingIds = pool.idsOfNum.get(num);
        let incomingHasExternal = false;
        for (const item of parsedStrong) {
            if (existingDomain !== undefined && item.domain !== undefined && existingDomain !== item.domain) {
                return true;
            }
            if (item.ns.startsWith('webhook:download:')) continue;
            if (/^(?:tmdb|tvdb|imdb|mbid):/.test(item.ns)) incomingHasExternal = true;
            if (existingIds !== undefined) {
                const knownVal = existingIds.get(item.ns);
                if (knownVal !== undefined && knownVal !== item.value) return true;
            }
        }
        if (rejectDisjointExternal && incomingHasExternal && existingIds !== undefined) {
            for (const ns of existingIds.keys()) {
                if (/^(?:tmdb|tvdb|imdb|mbid):/.test(ns)) return true;
            }
        }
        return false;
    }

    /** Merges `fromNum` into `toNum` when a row links two previously separate strong IDs without conflict. */
    #mergeNumbers(pool: KindPool, kind: TitleKind, fromNum: number, toNum: number): void {
        if (fromNum === toNum) return;
        const fromDomain = pool.domainOfNum.get(fromNum);
        const toDomain = pool.domainOfNum.get(toNum);
        if (fromDomain !== undefined && toDomain !== undefined && fromDomain !== toDomain) return;
        const fromIds = pool.idsOfNum.get(fromNum);
        const toIds = pool.idsOfNum.get(toNum);
        if (fromIds !== undefined && toIds !== undefined) {
            for (const [ns, val] of fromIds) {
                if (ns.startsWith('webhook:download:')) continue;
                const existing = toIds.get(ns);
                if (existing !== undefined && existing !== val) return;
            }
        }
        this.#mergeGeneration += 1;

        for (const [k, v] of pool.byId) {
            if (v === fromNum) pool.byId.set(k, toNum);
        }
        for (const [k, v] of pool.byNorm) {
            if (v === fromNum) pool.byNorm.set(k, toNum);
        }
        if (fromIds !== undefined) {
            let targetIds = pool.idsOfNum.get(toNum);
            if (targetIds === undefined) {
                targetIds = new Map();
                pool.idsOfNum.set(toNum, targetIds);
            }
            for (const [ns, val] of fromIds) {
                if (!targetIds.has(ns)) targetIds.set(ns, val);
            }
            pool.idsOfNum.delete(fromNum);
        }
        if (fromDomain !== undefined && !pool.domainOfNum.has(toNum)) {
            pool.domainOfNum.set(toNum, fromDomain);
        }
        pool.domainOfNum.delete(fromNum);

        const oldLabel = `${KIND_PREFIX[kind]} ${fromNum}`;
        const newLabel = `${KIND_PREFIX[kind]} ${toNum}`;
        let changed = false;
        for (const [k, v] of this.#realTexts) {
            if (v === oldLabel) {
                this.#realTexts.set(k, newLabel);
                changed = true;
            }
        }
        for (const [k, v] of this.#shortRealTexts) {
            if (v === oldLabel) {
                this.#shortRealTexts.set(k, newLabel);
                changed = true;
            }
        }
        if (changed) this.#freeTextDirty = true;
    }

    #bindNumber(
        pool: KindPool,
        num: number,
        strongKeys: readonly string[],
        parsedStrong: readonly { ns: string; value: string; domain?: string }[],
        normKey: string | undefined
    ): void {
        pool.taken.add(num);
        let ids = pool.idsOfNum.get(num);
        if (ids === undefined) {
            ids = new Map();
            pool.idsOfNum.set(num, ids);
        }
        for (let i = 0; i < strongKeys.length; i++) {
            const key = strongKeys[i]!;
            if (!pool.byId.has(key)) pool.byId.set(key, num);
            const parsed = parsedStrong[i];
            if (parsed !== undefined) {
                if (!ids.has(parsed.ns)) ids.set(parsed.ns, parsed.value);
                if (parsed.domain !== undefined && !pool.domainOfNum.has(num)) {
                    pool.domainOfNum.set(num, parsed.domain);
                }
            }
        }
        if (normKey !== undefined && !pool.byNorm.has(normKey)) {
            pool.byNorm.set(normKey, num);
        }
    }

    /**
     * Assigns or recalls a deterministic 1-based number for `kind`.
     * Resolves strong typed IDs before weak display-text fallback so homonymous
     * entities with different IDs never collide, reconciles separately discovered
     * strong IDs when a bridging row links them, and recognizes existing
     * placeholders for strict idempotency.
     */
    assignNumber(kind: TitleKind, rawText: unknown, strongKeys: readonly string[] = []): number {
        const pool = this.#pools[kind];
        const cleanStrong = strongKeys.filter(k => k !== '');
        const parsedStrong = cleanStrong.map(parseStrongKey).filter((p): p is { ns: string; value: string; domain?: string } => p !== undefined);
        let existingPlaceholder: number | undefined;
        let normKey: string | undefined;

        if (nonEmptyString(rawText)) {
            const trimmed = rawText.trim();
            const direct = PLACEHOLDER_BY_KIND[kind].exec(trimmed);
            if (direct !== null) {
                existingPlaceholder = Number(direct[1]);
            } else if (kind === 'episode') {
                const mismatch = PLACEHOLDER_MISMATCH_EPISODE.exec(trimmed);
                if (mismatch !== null) existingPlaceholder = Number(mismatch[1]);
            } else if (kind === 'title') {
                const rel = RELEASE_TITLE_PLACEHOLDER.exec(trimmed);
                if (rel !== null) existingPlaceholder = Number(rel[1]);
                else {
                    const slug = PLACEHOLDER_SLUG.exec(trimmed);
                    if (slug !== null) existingPlaceholder = Number(slug[1]);
                }
            }
            if (existingPlaceholder === undefined) {
                normKey = normalizeText(trimmed);
            }
        }

        let assigned = existingPlaceholder;

        // 1. Strong ID lookup first (reconciling multiple linked IDs to the smallest non-conflicting number).
        if (assigned === undefined) {
            const matchedNums: number[] = [];
            for (const key of cleanStrong) {
                const known = pool.byId.get(key);
                if (
                    known !== undefined &&
                    !matchedNums.includes(known) &&
                    !this.#hasStrongConflict(pool, known, parsedStrong, false)
                ) {
                    matchedNums.push(known);
                }
            }
            if (matchedNums.length > 0) {
                matchedNums.sort((a, b) => a - b);
                assigned = matchedNums[0]!;
                for (let i = 1; i < matchedNums.length; i++) {
                    this.#mergeNumbers(pool, kind, matchedNums[i]!, assigned);
                }
            }
        }

        // 2. Weak text fallback only when unambiguous (no conflicting strong ID, domain, or disjoint external catalog ID).
        if (assigned === undefined && normKey !== undefined) {
            const candidate = pool.byNorm.get(normKey);
            if (candidate !== undefined && (parsedStrong.length === 0 || !this.#hasStrongConflict(pool, candidate, parsedStrong, true))) {
                assigned = candidate;
            }
        }

        // 3. Allocate a new number.
        if (assigned === undefined) {
            while (pool.taken.has(pool.next)) pool.next += 1;
            assigned = pool.next;
            pool.next += 1;
        }

        this.#bindNumber(pool, assigned, cleanStrong, parsedStrong, normKey);

        const label = `${KIND_PREFIX[kind]} ${assigned}`;
        if (existingPlaceholder === undefined && nonEmptyString(rawText)) {
            this.#rememberRaw(rawText, label, kind);
        }

        return assigned;
    }

    assignLabel(kind: TitleKind, rawText: unknown, strongKeys: readonly string[] = []): string {
        const n = this.assignNumber(kind, rawText, strongKeys);
        return `${KIND_PREFIX[kind]} ${n}`;
    }

    /** Records a raw title/alternate/release string for free-text scrubbing and the always-on write gate. */
    #rememberRaw(raw: unknown, placeholder: string, kind: TitleKind = 'title'): void {
        if (!nonEmptyString(raw)) return;
        const trimmed = raw.trim();
        if (trimmed === placeholder) return;
        if (
            RELEASE_TITLE_PLACEHOLDER.test(trimmed) ||
            PLACEHOLDER_ALTERNATE.test(trimmed) ||
            PLACEHOLDER_MISMATCH_EPISODE.test(trimmed)
        ) {
            return;
        }
        if (
            ALREADY_GENERIC_RELEASE.test(trimmed) ||
            ALREADY_WHISPARR_RELEASE.test(trimmed) ||
            ALREADY_EPISODEFILE_RELEASE.test(trimmed) ||
            ALREADY_WHISPARR_SITE.test(trimmed) ||
            ALREADY_WHISPARR_SCENE.test(trimmed) ||
            ALREADY_PLEX_FIXTURE.test(trimmed) ||
            ALREADY_GRIMMORY_BOOK.test(trimmed) ||
            ALREADY_GRIMMORY_AUTHOR.test(trimmed) ||
            ALREADY_RECLAIMERR_TITLE.test(trimmed) ||
            ALREADY_CLEANUPARR_TITLE.test(trimmed) ||
            ALREADY_NZBGET_ITEM.test(trimmed)
        ) {
            return;
        }
        for (const re of Object.values(PLACEHOLDER_BY_KIND)) {
            if (re.test(trimmed)) return;
        }
        const tokens = tokenizeText(trimmed);
        if (tokens.length === 0) return;

        // Episode titles are kept out of unscoped free-text replacement so words like
        // `Removed` or `Unavailable` never corrupt Maintainerr verbs or health checks,
        // while substantial multi-word episode titles are still tracked for the write gate.
        if (kind === 'episode') {
            if (
                tokens.length >= 2 &&
                tokens.join('').length >= 8 &&
                !GENERIC_SECTION_TITLE.test(trimmed) &&
                !trimmed.includes('|')
            ) {
                this.#observedTitles.add(trimmed);
            }
            return;
        }

        // 1-2 character titles (`Up`, `It`) are kept separate so they only match in title contexts.
        if (tokens.length === 1 && tokens[0]!.length < 3) {
            const shortKey = tokens[0]!;
            if (!this.#shortRealTexts.has(shortKey)) {
                this.#shortRealTexts.set(shortKey, placeholder);
                this.#freeTextDirty = true;
            }
            return;
        }

        // Skip single-word operational/stop words in unscoped free-text replacement.
        if (tokens.length === 1 && FREE_TEXT_STOP_WORDS.has(tokens[0]!)) return;

        const addFreeTextKey = (key: string): void => {
            if (!this.#realTexts.has(key)) {
                this.#realTexts.set(key, placeholder);
                this.#freeTextDirty = true;
            }
        };

        const canonical = tokens.join(' ');
        addFreeTextKey(canonical);

        // Also index article-dropped multi-word titles (`The Lord of the Rings` -> `lord of the rings`)
        // and separator-free compact forms (`Cobalt Horizon` -> `cobalthorizon`).
        if (tokens.length >= 2) {
            const compact = tokens.join('');
            if (compact.length >= 8) addFreeTextKey(compact);
            if (tokens.length >= 3 && LEADING_ARTICLE_WORDS.has(tokens[0]!)) {
                const dropped = tokens.slice(1);
                if (dropped.join('').length >= 6) {
                    addFreeTextKey(dropped.join(' '));
                    if (dropped.join('').length >= 8) addFreeTextKey(dropped.join(''));
                }
            }
            // Record substantial multi-word library titles (excluding generic section/genre labels)
            // for the always-on write-refusal self-check.
            if (
                compact.length >= 8 &&
                !GENERIC_SECTION_TITLE.test(trimmed) &&
                !/^(?:science fiction|action adventure|crime drama|sci-fi|tv movie)$/i.test(trimmed) &&
                !trimmed.includes('|')
            ) {
                this.#observedTitles.add(trimmed);
            }
        }
    }

    /** Maps a real root folder path to a stable synthetic root (`/media/movies`, `/media/movies-2`, ...). */
    #mapRootFolder(baseRoot: string, rawRoot: unknown): string {
        if (!nonEmptyString(rawRoot)) return baseRoot;
        const normalized = rawRoot.replace(/[/\\]+$/, '');
        let table = this.#rootFolders.get(baseRoot);
        if (table === undefined) {
            table = new Map();
            this.#rootFolders.set(baseRoot, table);
        }
        let used = this.#usedRootSynthetics.get(baseRoot);
        if (used === undefined) {
            used = new Set();
            this.#usedRootSynthetics.set(baseRoot, used);
        }
        const reserved = this.#reservedRootSynthetics.get(baseRoot);
        const existing = table.get(normalized);
        if (existing !== undefined) return existing;
        const isSyntheticShape =
            normalized === baseRoot || new RegExp(`^${escapeRegExp(baseRoot)}-(?:[2-9]|[1-9]\\d+)$`).test(normalized);
        if (isSyntheticShape) {
            used.add(normalized);
            table.set(normalized, normalized);
            return normalized;
        }
        let idx = 1;
        while (true) {
            const candidate = idx === 1 ? baseRoot : `${baseRoot}-${idx}`;
            if (!used.has(candidate) && !(reserved?.has(candidate) === true && candidate !== normalized)) {
                used.add(candidate);
                table.set(normalized, candidate);
                return candidate;
            }
            idx += 1;
        }
    }

    #syntheticGuid(raw: string): string {
        const existingPlaceholder = SYNTHETIC_GUID_URL.exec(raw);
        if (existingPlaceholder !== null) {
            this.#takenGuids.add(Number(existingPlaceholder[1]));
            return raw;
        }
        const known = this.#guidUrls.get(raw);
        if (known !== undefined) return `https://indexer.example.test/guid/${known}`;
        while (this.#takenGuids.has(this.#nextGuid)) this.#nextGuid += 1;
        const n = this.#nextGuid;
        this.#nextGuid += 1;
        this.#takenGuids.add(n);
        this.#guidUrls.set(raw, n);
        return `https://indexer.example.test/guid/${n}`;
    }

    #ensureFreeTextIndex(): void {
        if (!this.#freeTextDirty) return;
        const root: FreeTextTrieNode = { children: new Map() };
        for (const [canonical, placeholder] of this.#realTexts) {
            const parts = canonical.split(' ');
            let node = root;
            for (const part of parts) {
                let next = node.children.get(part);
                if (next === undefined) {
                    next = { children: new Map() };
                    node.children.set(part, next);
                }
                node = next;
            }
            node.placeholder = placeholder;
        }
        this.#freeTextTrie = root;
        if (this.#shortRealTexts.size > 0) {
            const alts = [...this.#shortRealTexts.keys()]
                .sort((a, b) => b.length - a.length)
                .map(escapeRegExp)
                .join('|');
            this.#shortTextRegex = new RegExp(
                `(["'])(${alts})\\1|(?<![\\p{L}\\p{N}])(${alts})(\\s*\\((?:19|20)\\d{2}\\)|\\.(?:19|20)\\d{2}(?!\\d))`,
                'giu'
            );
        } else {
            this.#shortTextRegex = null;
        }
        this.#freeTextDirty = false;
    }

    /**
     * Single-pass non-re-entrant free-text replacement using a cached token
     * trie (scales with text length and protected-placeholder spans rather than
     * library size). Protected placeholders are matched first and never
     * modified; multi-word titles match across spaces, dots, underscores,
     * hyphens, `&`, `,`, `+`, and decomposed Unicode accents; 1-2 character
     * titles only match in quoted or year-qualified title contexts (`"Up"`,
     * `Up (2009)`, `Up.2009`).
     */
    scrubKnownTitlesInText(text: string): string {
        if (text === '' || (this.#realTexts.size === 0 && this.#shortRealTexts.size === 0)) return text;
        this.#ensureFreeTextIndex();

        // Collect protected placeholder ranges once.
        const protectedRanges: Array<[number, number]> = [];
        PROTECTED_PLACEHOLDER_RE.lastIndex = 0;
        for (let m = PROTECTED_PLACEHOLDER_RE.exec(text); m !== null; m = PROTECTED_PLACEHOLDER_RE.exec(text)) {
            protectedRanges.push([m.index, m.index + m[0].length]);
        }
        const overlapsProtected = (start: number, end: number): boolean => {
            for (const [ps, pe] of protectedRanges) {
                if (start < pe && end > ps) return true;
            }
            return false;
        };

        let result = text;
        if (this.#realTexts.size > 0) {
            const tokens: Array<{ lower: string; start: number; end: number }> = [];
            FREE_TEXT_WORD_RE.lastIndex = 0;
            for (let m = FREE_TEXT_WORD_RE.exec(text); m !== null; m = FREE_TEXT_WORD_RE.exec(text)) {
                const folded = foldToken(m[0]);
                if (folded !== '') {
                    tokens.push({ lower: folded, start: m.index, end: m.index + m[0].length });
                }
            }
            if (tokens.length > 0) {
                let out = '';
                let cursor = 0;
                let i = 0;
                while (i < tokens.length) {
                    const tok = tokens[i]!;
                    if (overlapsProtected(tok.start, tok.end)) {
                        i += 1;
                        continue;
                    }
                    const startNode = this.#freeTextTrie.children.get(tok.lower);
                    if (startNode === undefined) {
                        i += 1;
                        continue;
                    }
                    let node: FreeTextTrieNode = startNode;
                    let bestEndIdx = node.placeholder !== undefined ? i : -1;
                    let bestPlaceholder = node.placeholder;
                    let j = i + 1;
                    while (j < tokens.length) {
                        const prev = tokens[j - 1]!;
                        const nextTok = tokens[j]!;
                        if (overlapsProtected(nextTok.start, nextTok.end)) break;
                        const sep = text.slice(prev.end, nextTok.start);
                        if (!VALID_TITLE_SEP_RE.test(sep)) break;
                        const child: FreeTextTrieNode | undefined = node.children.get(nextTok.lower);
                        if (child === undefined) break;
                        node = child;
                        if (node.placeholder !== undefined) {
                            bestEndIdx = j;
                            bestPlaceholder = node.placeholder;
                        }
                        j += 1;
                    }
                    if (bestEndIdx !== -1 && bestPlaceholder !== undefined) {
                        const spanStart = tok.start;
                        const spanEnd = tokens[bestEndIdx]!.end;
                        const rawSpan = text.slice(spanStart, spanEnd);
                        const usesDots = bestEndIdx > i && !rawSpan.includes(' ') && rawSpan.includes('.');
                        const replacement = usesDots ? bestPlaceholder.replace(/ /g, '.') : bestPlaceholder;
                        out += text.slice(cursor, spanStart) + replacement;
                        cursor = spanEnd;
                        i = bestEndIdx + 1;
                    } else {
                        i += 1;
                    }
                }
                if (cursor > 0) {
                    result = out + text.slice(cursor);
                }
            }
        }

        if (this.#shortTextRegex !== null) {
            result = result.replace(
                this.#shortTextRegex,
                (full, quote?: string, qTitle?: string, yTitle?: string, ySuffix?: string) => {
                    if (quote !== undefined && qTitle !== undefined) {
                        const ph = this.#shortRealTexts.get(qTitle.toLowerCase());
                        return ph === undefined ? full : `${quote}${ph}${quote}`;
                    }
                    if (yTitle !== undefined && ySuffix !== undefined) {
                        const ph = this.#shortRealTexts.get(yTitle.toLowerCase());
                        if (ph === undefined) return full;
                        return ySuffix.startsWith('.') ? `${ph.replace(/ /g, '.')}${ySuffix}` : `${ph}${ySuffix}`;
                    }
                    return full;
                }
            );
        }

        return result;
    }

    /** Scrubs filesystem paths, known titles, dotted release names and media filenames in diagnostic text. */
    #scrubDiagnosticText(text: string): string {
        const scrubMediaPath = (rawPath: string): string => {
            if (isSafeSyntheticMediaPath(rawPath) || SAFE_API_PATH.test(rawPath)) return rawPath;
            const ext = extractExtension(rawPath);
            const code = extractSeasonOrEpisodeCode(rawPath);
            const n = this.assignNumber('title', rawPath);
            return code === undefined ? `/media/library/Title.${n}${ext}` : `/media/library/Title.${n}.${code}${ext}`;
        };
        const mediaPathScrubbed = text
            .replace(DIAGNOSTIC_UNIX_MEDIA_PATH, scrubMediaPath)
            .replace(DIAGNOSTIC_WIN_MEDIA_PATH, scrubMediaPath)
            .replace(DIAGNOSTIC_QUOTED_PATH, (full, quote: string, inner: string) => {
                if (isSafeSyntheticMediaPath(inner) || SAFE_API_PATH.test(inner)) return full;
                return `${quote}/media/library/path${quote}`;
            });
        const knownScrubbed = this.scrubKnownTitlesInText(mediaPathScrubbed);
        const dirPathScrubbed = knownScrubbed.replace(DIAGNOSTIC_UNQUOTED_DIR_PATH, rawPath => {
            if (isSafeSyntheticMediaPath(rawPath) || SAFE_API_PATH.test(rawPath)) return rawPath;
            return '/media/library/path';
        });
        const replaceToken = (token: string): string => {
            if (
                SAFE_DOTTED_TOKEN.test(token) ||
                RELEASE_TITLE_PLACEHOLDER.test(token) ||
                ALREADY_SYNTHETIC_MEDIA_FILE.test(token) ||
                ALREADY_GENERIC_RELEASE.test(token) ||
                ALREADY_WHISPARR_RELEASE.test(token) ||
                ALREADY_EPISODEFILE_RELEASE.test(token)
            ) {
                return token;
            }
            const ext = extractExtension(token);
            const code = extractSeasonOrEpisodeCode(token);
            const n = this.assignNumber('title', token);
            const base =
                code === undefined ? `Title.${n}.1080p.WEB-DL.x264-GROUP` : `Title.${n}.${code}.1080p.WEB-DL.x264-GROUP`;
            return `${base}${ext}`;
        };
        return dirPathScrubbed.replace(SAB_DOTTED_RELEASE, replaceToken).replace(MEDIA_FILENAME_TOKEN, replaceToken);
    }

    /**
     * Two-pass batch scrub across one or more services:
     * 1. Seed pass (authoritative endpoints first, then remaining endpoints) to
     *    populate all entity IDs, reconcile bridging ID equivalences, and fill
     *    the free-text title index.
     * 2. Emit pass over the original payloads using the complete unified state.
     */
    scrubBatch(entries: readonly { service: ServiceId; endpoint: string; body: unknown }[]): unknown[] {
        for (const { body } of entries) this.#reservePlaceholders(body);
        // Pass 1a: seed from authoritative endpoints first so primary library items get low sequential numbers.
        for (const { service, endpoint, body } of entries) {
            if (AUTHORITATIVE_ENDPOINT_ORDER.has(endpoint)) {
                this.scrub(service, endpoint, body);
            }
        }
        // Pass 1b: seed remaining endpoints so cross-endpoint ID bridges and free-text titles are complete.
        for (const { service, endpoint, body } of entries) {
            if (!AUTHORITATIVE_ENDPOINT_ORDER.has(endpoint)) {
                this.scrub(service, endpoint, body);
            }
        }
        // Pass 2: emit every endpoint once against the unified state.
        return entries.map(({ service, endpoint, body }) => this.scrub(service, endpoint, body));
    }

    /** Scrubs one captured endpoint response for `service`/`endpoint`. */
    scrub(service: ServiceId, endpoint: string, body: unknown): unknown {
        this.#reservePlaceholders(body);
        switch (service) {
            case 'radarr':
                return this.#scrubRadarr(endpoint, body);
            case 'sonarr':
                return this.#scrubSonarr(endpoint, body);
            case 'whisparr':
                return this.#scrubWhisparr(endpoint, body);
            case 'lidarr':
                return this.#scrubLidarr(endpoint, body);
            case 'bazarr':
                return this.#scrubBazarr(endpoint, body);
            case 'jellyfin':
            case 'emby':
                return this.#scrubMediaServer(service, endpoint, body);
            case 'plex':
                return this.#scrubPlex(endpoint, body);
            case 'seerr':
                return this.#scrubSeerr(endpoint, body);
            case 'maintainerr':
                return this.#scrubMaintainerr(endpoint, body);
            case 'shelfmark':
                return this.#scrubShelfmark(endpoint, body);
            case 'suggestarr':
                return this.#scrubSuggestarr(endpoint, body);
            case 'sabnzbd':
                return this.#scrubSabnzbd(endpoint, body);
            case 'prowlarr':
                return this.#scrubProwlarr(endpoint, body);
            case 'qbittorrent':
                return this.#scrubQbittorrent(endpoint, body);
            case 'nzbget':
                return this.#scrubNzbget(endpoint, body);
            case 'deluge':
                return this.#scrubDeluge(endpoint, body);
            case 'grimmory':
                return this.#scrubGrimmory(endpoint, body);
            case 'reclaimerr':
                return this.#scrubReclaimerr(endpoint, body);
            case 'cleanuparr':
                return this.#scrubCleanuparr(endpoint, body);
            default:
                return body;
        }
    }

    /** Scrubs one *arr webhook payload (`radarr`, `sonarr`, `lidarr`). Pass `rawBody` when an upstream anonymiser ran first so episode numbering in file paths is preserved. */
    scrubWebhook(service: 'radarr' | 'sonarr' | 'lidarr', body: unknown, rawBody?: unknown): unknown {
        this.#reservePlaceholders(body);
        if (!isRow(body)) return body;
        const raw = isRow(rawBody) ? rawBody : undefined;
        const out: Row = { ...body };

        let entityNum: number | undefined;
        let entityCode: string | undefined;
        const releaseKeys = nonEmptyString(body.downloadId) ? [`webhook:download:${service}:${body.downloadId}`] : [];

        if (service === 'radarr') {
            if (isRow(body.movie)) {
                entityNum = this.assignNumber('title', body.movie.title, [...this.#radarrMovieKeys(body.movie), ...releaseKeys]);
                out.movie = this.#scrubRadarrMovie(body.movie, true);
            }
            if (isRow(body.remoteMovie)) {
                const rm = body.remoteMovie;
                const keys = [
                    ...(typeof rm.tmdbId === 'number' && rm.tmdbId > 0 ? [`tmdb:movie:${rm.tmdbId}`] : []),
                    ...(nonEmptyString(rm.imdbId) ? [`imdb:movie:${rm.imdbId}`] : []),
                    ...releaseKeys
                ];
                const n = entityNum ?? this.assignNumber('title', rm.title, keys);
                entityNum = n;
                const label = `Title ${n}`;
                this.#rememberRaw(rm.title, label);
                out.remoteMovie = {
                    ...rm,
                    ...(hasKey(rm, 'title') ? { title: replaceNonEmpty(rm.title, label) } : {}),
                    ...(hasKey(rm, 'originalTitle') ? { originalTitle: replaceNonEmpty(rm.originalTitle, label) } : {}),
                    ...(hasKey(rm, 'sortTitle') ? { sortTitle: replaceNonEmpty(rm.sortTitle, `title ${n}`) } : {}),
                    ...(hasKey(rm, 'cleanTitle') ? { cleanTitle: replaceNonEmpty(rm.cleanTitle, `title${n}`) } : {}),
                    ...(hasKey(rm, 'folderName') ? { folderName: replaceNonEmpty(rm.folderName, label) } : {})
                };
            }
            if (isRow(body.movieFile)) {
                const rawMf = isRow(raw?.movieFile) ? raw.movieFile : undefined;
                const rawHint = firstNonEmpty(rawMf?.sceneName, rawMf?.relativePath, body.movieFile.sceneName, body.movieFile.relativePath);
                const n = entityNum ?? this.assignNumber('title', rawHint, releaseKeys);
                entityNum = n;
                out.movieFile = this.#scrubWebhookFileRow(body.movieFile, n, undefined, '/media/movies');
            }
        } else if (service === 'sonarr') {
            let seriesId: number | undefined;
            if (isRow(body.series)) {
                seriesId = typeof body.series.id === 'number' ? body.series.id : undefined;
                entityNum = this.assignNumber('title', body.series.title, [...this.#sonarrSeriesKeys(body.series), ...releaseKeys]);
                out.series = this.#scrubSonarrSeries(body.series, true);
            }
            if (Array.isArray(body.episodes)) {
                out.episodes = (body.episodes as unknown[]).map(ep => {
                    if (!isRow(ep)) return ep;
                    if (entityCode === undefined && typeof ep.seasonNumber === 'number' && typeof ep.episodeNumber === 'number') {
                        entityCode = `S${pad2(ep.seasonNumber)}E${pad2(ep.episodeNumber)}`;
                    }
                    return this.#scrubSonarrWebhookEpisode(ep, seriesId);
                });
            }
            if (isRow(body.episodeFile)) {
                const rawEf = isRow(raw?.episodeFile) ? raw.episodeFile : undefined;
                const n = entityNum ?? this.assignNumber('title', firstNonEmpty(rawEf?.sceneName, rawEf?.relativePath, body.episodeFile.sceneName, body.episodeFile.relativePath), releaseKeys);
                entityNum = n;
                const rawCode = extractEpisodeCodeFrom(
                    rawEf?.sceneName,
                    rawEf?.relativePath,
                    rawEf?.path,
                    body.episodeFile.sceneName,
                    body.episodeFile.relativePath,
                    body.episodeFile.path
                );
                const code = rawCode ?? entityCode;
                out.episodeFile = this.#scrubWebhookFileRow(body.episodeFile, n, code, '/media/tv', rawCode !== undefined);
            }
            if (Array.isArray(body.episodeFiles)) {
                const rawEfs = Array.isArray(raw?.episodeFiles) ? (raw.episodeFiles as unknown[]) : [];
                out.episodeFiles = (body.episodeFiles as unknown[]).map((ef, idx) => {
                    if (!isRow(ef)) return ef;
                    const rawEf = isRow(rawEfs[idx]) ? rawEfs[idx] : undefined;
                    const n = entityNum ?? this.assignNumber('title', firstNonEmpty(rawEf?.sceneName, rawEf?.relativePath, ef.sceneName, ef.relativePath), releaseKeys);
                    const rawCode = extractEpisodeCodeFrom(
                        rawEf?.sceneName,
                        rawEf?.relativePath,
                        rawEf?.path,
                        ef.sceneName,
                        ef.relativePath,
                        ef.path
                    );
                    const code = rawCode ?? entityCode;
                    return this.#scrubWebhookFileRow(ef, n, code, '/media/tv', rawCode !== undefined);
                });
            }
        } else {
            // lidarr
            let artistId: number | undefined;
            if (isRow(body.artist)) {
                const a = body.artist;
                artistId = typeof a.id === 'number' ? a.id : undefined;
                const keys = [
                    ...(typeof a.id === 'number' && a.id > 0 ? [`lidarr:artist:${a.id}`] : []),
                    ...(nonEmptyString(a.mbId) ? [`mbid:artist:${a.mbId}`] : []),
                    ...(nonEmptyString(a.foreignArtistId) ? [`mbid:artist:${a.foreignArtistId}`] : [])
                ];
                const artistNum = this.assignNumber('artist', a.name ?? a.artistName, keys);
                const artistLabel = `Artist ${artistNum}`;
                out.artist = {
                    ...a,
                    ...(hasKey(a, 'name') ? { name: replaceNonEmpty(a.name, artistLabel) } : {}),
                    ...(hasKey(a, 'artistName') ? { artistName: replaceNonEmpty(a.artistName, artistLabel) } : {}),
                    ...(hasKey(a, 'sortName') ? { sortName: replaceNonEmpty(a.sortName, `artist ${artistNum}`) } : {}),
                    ...(hasKey(a, 'cleanName') ? { cleanName: replaceNonEmpty(a.cleanName, `artist${artistNum}`) } : {}),
                    ...(hasKey(a, 'disambiguation') ? { disambiguation: replaceNonEmpty(a.disambiguation, '') } : {}),
                    ...(hasKey(a, 'overview') ? { overview: replaceNonEmpty(a.overview, 'An artist.') } : {}),
                    ...(hasKey(a, 'images') ? { images: anonymiseImages(a.images) } : {})
                };
            }
            if (isRow(body.album)) {
                out.album = this.#scrubLidarrWebhookAlbum(body.album, artistId);
            }
            if (Array.isArray(body.albums)) {
                out.albums = (body.albums as unknown[]).map(alb =>
                    isRow(alb) ? this.#scrubLidarrWebhookAlbum(alb, artistId) : alb
                );
            }
            if (Array.isArray(body.tracks)) {
                out.tracks = (body.tracks as unknown[]).map(tr => {
                    if (!isRow(tr)) return tr;
                    const keys = typeof tr.id === 'number' && tr.id > 0 ? [`lidarr:track:${tr.id}`] : [];
                    const tLabel = this.assignLabel('track', tr.title, keys);
                    return {
                        ...tr,
                        ...(hasKey(tr, 'title') ? { title: replaceNonEmpty(tr.title, tLabel) } : {})
                    };
                });
            }
        }

        // Scrub release, downloadInfo, downloadStatusMessages, errorMessage and message across all webhook services.
        const rawReleaseTitle = isRow(raw?.release)
            ? raw.release.releaseTitle ?? raw.release.title
            : raw?.releaseTitle ?? (isRow(raw?.downloadInfo) ? raw.downloadInfo.title : undefined);
        const bodyReleaseTitle = isRow(body.release)
            ? body.release.releaseTitle ?? body.release.title
            : body.releaseTitle ?? (isRow(body.downloadInfo) ? body.downloadInfo.title : undefined);
        const releaseHint =
            nonEmptyString(rawReleaseTitle) && !ALREADY_GENERIC_RELEASE.test(rawReleaseTitle)
                ? rawReleaseTitle
                : nonEmptyString(bodyReleaseTitle) && !ALREADY_GENERIC_RELEASE.test(bodyReleaseTitle)
                  ? bodyReleaseTitle
                  : undefined;
        if (entityNum !== undefined && releaseKeys.length > 0) {
            // Link the shared downloadId to the resolved entity so follow-up unlinked events keep the same placeholder.
            this.assignNumber('title', `Title ${entityNum}`, releaseKeys);
        }
        const releaseNum = entityNum ?? this.assignNumber('title', releaseHint, releaseKeys);
        const releaseStr =
            service === 'lidarr'
                ? `Title.${releaseNum}.FLAC-GROUP`
                : entityCode === undefined
                  ? `Title.${releaseNum}.1080p.WEB-DL.x264-GROUP`
                  : `Title.${releaseNum}.${entityCode}.1080p.WEB-DL.x264-GROUP`;

        if (isRow(body.release)) {
            const rel = body.release;
            out.release = {
                ...rel,
                ...(hasKey(rel, 'releaseTitle') ? { releaseTitle: replaceNonEmpty(rel.releaseTitle, releaseStr) } : {}),
                ...(hasKey(rel, 'title') ? { title: replaceNonEmpty(rel.title, releaseStr) } : {}),
                ...(hasKey(rel, 'releaseGroup') ? { releaseGroup: replaceNonEmpty(rel.releaseGroup, 'GROUP') } : {})
            };
        }
        if (hasKey(body, 'releaseTitle')) out.releaseTitle = replaceNonEmpty(body.releaseTitle, releaseStr);
        if (hasKey(body, 'sourceTitle')) out.sourceTitle = replaceNonEmpty(body.sourceTitle, releaseStr);
        if (isRow(body.downloadInfo) && hasKey(body.downloadInfo, 'title')) {
            out.downloadInfo = { ...body.downloadInfo, title: replaceNonEmpty(body.downloadInfo.title, releaseStr) };
        }
        if (Array.isArray(body.downloadStatusMessages)) {
            out.downloadStatusMessages = this.#scrubStatusMessages(
                body.downloadStatusMessages,
                bodyReleaseTitle,
                releaseStr,
                releaseNum,
                service === 'lidarr',
                true
            );
        }
        if (hasKey(body, 'errorMessage')) out.errorMessage = replaceNonEmpty(body.errorMessage, 'A message.');
        if (hasKey(body, 'message')) out.message = replaceNonEmpty(body.message, 'A message.');

        return out;
    }

    #scrubWebhookFileRow(row: Row, n: number, code: string | undefined, baseRoot: string, preserveCodeOnPlaceholderPath = false): Row {
        const release =
            code === undefined ? `Title.${n}.1080p.WEB-DL.x264-GROUP` : `Title.${n}.${code}.1080p.WEB-DL.x264-GROUP`;
        const ext = extractExtension(firstNonEmpty(row.relativePath, row.path)) || '.mkv';
        const isAlreadyPlaceholderPath = (v: unknown): boolean => typeof v === 'string' && v === '/media/library/item';
        const rewritePath = (v: unknown): boolean => !isAlreadyPlaceholderPath(v) || (preserveCodeOnPlaceholderPath && code !== undefined);
        return {
            ...row,
            ...(hasKey(row, 'sceneName') ? { sceneName: replaceNonEmpty(row.sceneName, release) } : {}),
            ...(hasKey(row, 'releaseGroup') ? { releaseGroup: replaceNonEmpty(row.releaseGroup, 'GROUP') } : {}),
            ...(hasKey(row, 'relativePath') && rewritePath(row.relativePath)
                ? { relativePath: replaceNonEmpty(row.relativePath, `${release}${ext}`) }
                : {}),
            ...(hasKey(row, 'path') && rewritePath(row.path)
                ? { path: replaceNonEmpty(row.path, `${baseRoot}/Title ${n}/${release}${ext}`) }
                : {}),
            ...(hasKey(row, 'sourcePath') && !isAlreadyPlaceholderPath(row.sourcePath)
                ? { sourcePath: replaceNonEmpty(row.sourcePath, `/downloads/${release}${ext}`) }
                : {})
        };
    }

    #scrubSonarrWebhookEpisode(row: Row, seriesId: number | undefined): Row {
        const keys = [
            ...(typeof row.id === 'number' && row.id > 0 ? [`sonarr:episode:${row.id}`] : []),
            ...(seriesId !== undefined && typeof row.seasonNumber === 'number' && typeof row.episodeNumber === 'number'
                ? [`sonarr:ep:${seriesId}:S${pad2(row.seasonNumber)}E${pad2(row.episodeNumber)}`]
                : [])
        ];
        const label = this.assignLabel('episode', row.title, keys);
        return {
            ...row,
            ...(hasKey(row, 'title') ? { title: replaceNonEmpty(row.title, label) } : {}),
            ...(hasKey(row, 'overview') ? { overview: replaceNonEmpty(row.overview, 'An episode.') } : {})
        };
    }

    #scrubLidarrWebhookAlbum(row: Row, artistId: number | undefined): Row {
        const keys = [
            ...(typeof row.id === 'number' && row.id > 0 ? [`lidarr:album:${row.id}`] : []),
            ...(nonEmptyString(row.foreignAlbumId) ? [`mbid:album:${row.foreignAlbumId}`] : []),
            ...(artistId !== undefined && nonEmptyString(row.title)
                ? [`lidarr:album-by-artist:${artistId}:${normalizeText(row.title)}`]
                : [])
        ];
        const label = this.assignLabel('album', row.title, keys);
        return {
            ...row,
            ...(hasKey(row, 'title') ? { title: replaceNonEmpty(row.title, label) } : {}),
            ...(hasKey(row, 'disambiguation') ? { disambiguation: replaceNonEmpty(row.disambiguation, '') } : {}),
            ...(hasKey(row, 'overview') ? { overview: replaceNonEmpty(row.overview, 'An album.') } : {}),
            ...(hasKey(row, 'images') ? { images: anonymiseImages(row.images) } : {})
        };
    }

    /* ------------------------------------------------------------------ */
    /* Radarr                                                             */
    /* ------------------------------------------------------------------ */

    #radarrMovieKeys(row: Row): string[] {
        const keys: string[] = [];
        if (typeof row.id === 'number' && row.id > 0) keys.push(`radarr:movie:${row.id}`);
        if (typeof row.tmdbId === 'number' && row.tmdbId > 0) keys.push(`tmdb:movie:${row.tmdbId}`);
        if (nonEmptyString(row.imdbId)) keys.push(`imdb:movie:${row.imdbId}`);
        return keys;
    }

    #scrubRadarr(endpoint: string, body: unknown): unknown {
        if (endpoint === 'movie' || endpoint === 'movie-lookup' || endpoint === 'calendar') {
            return mapRows(body, row => this.#scrubRadarrMovie(row));
        }
        if (endpoint === 'movie-detail') {
            return isRow(body) ? this.#scrubRadarrMovie(body) : body;
        }
        if (endpoint === 'blocklist') {
            return mapRecords(body, row => this.#scrubArrBlocklistRow('radarr', row));
        }
        if (endpoint === 'queue') {
            return Array.isArray(body)
                ? mapRows(body, row => this.#scrubArrQueueRow('radarr', row))
                : mapRecords(body, row => this.#scrubArrQueueRow('radarr', row));
        }
        if (endpoint === 'rootfolder') {
            return mapRows(body, row => this.#scrubArrRootFolder('/media/movies', row));
        }
        if (endpoint === 'health') {
            return mapRows(body, row => this.#scrubArrHealthRow(row));
        }
        return body;
    }

    #scrubRadarrMovie(row: Row, preserveWebhookFolder = false): Row {
        const n = this.assignNumber('title', row.title, this.#radarrMovieKeys(row));
        const title = `Title ${n}`;
        this.#rememberRaw(row.originalTitle, title);
        const yearSuffix = typeof row.year === 'number' && row.year > 0 ? ` (${row.year})` : '';
        const folderLabel = `${title}${yearSuffix}`;
        const root = this.#mapRootFolder('/media/movies', row.rootFolderPath);
        const release = `Title.${n}.1080p.WEB-DL.x264-GROUP`;

        const out: Row = { ...row };
        if (hasKey(row, 'title')) out.title = replaceNonEmpty(row.title, title);
        if (hasKey(row, 'originalTitle')) out.originalTitle = replaceNonEmpty(row.originalTitle, title);
        if (hasKey(row, 'sortTitle')) out.sortTitle = replaceNonEmpty(row.sortTitle, `title ${n}`);
        if (hasKey(row, 'cleanTitle')) out.cleanTitle = replaceNonEmpty(row.cleanTitle, `title${n}`);
        if (hasKey(row, 'cleanOriginalTitle')) out.cleanOriginalTitle = replaceNonEmpty(row.cleanOriginalTitle, `title${n}`);
        if (hasKey(row, 'titleSlug')) out.titleSlug = replaceNonEmpty(row.titleSlug, `title-${n}`);
        if (hasKey(row, 'overview')) out.overview = replaceNonEmpty(row.overview, 'A movie.');
        if (hasKey(row, 'studio')) out.studio = replaceNonEmpty(row.studio, 'Studio');
        if (hasKey(row, 'folder')) out.folder = replaceNonEmpty(row.folder, folderLabel);
        if (hasKey(row, 'folderName')) out.folderName = replaceNonEmpty(row.folderName, folderLabel);
        if (hasKey(row, 'folderPath') && !(preserveWebhookFolder && row.folderPath === '/media/library/item')) {
            out.folderPath = replaceNonEmpty(row.folderPath, `${root}/${folderLabel}`);
        }
        if (hasKey(row, 'path') && !(preserveWebhookFolder && row.path === '/media/library/item')) {
            out.path = replaceNonEmpty(row.path, `${root}/${folderLabel}`);
        }
        if (hasKey(row, 'rootFolderPath')) out.rootFolderPath = replaceNonEmpty(row.rootFolderPath, root);
        if (hasKey(row, 'website')) out.website = replaceNonEmpty(row.website, ANONYMOUS_URL);
        if (hasKey(row, 'youTubeTrailerId')) out.youTubeTrailerId = replaceNonEmpty(row.youTubeTrailerId, '');
        if (hasKey(row, 'remotePoster')) out.remotePoster = replaceNonEmpty(row.remotePoster, ANONYMOUS_URL);
        if (hasKey(row, 'images')) out.images = anonymiseImages(row.images);

        if (Array.isArray(row.keywords)) {
            out.keywords = (row.keywords as unknown[]).map((kw, i) =>
                typeof kw === 'string' ? `keyword-${i + 1}` : kw
            );
        }

        if (Array.isArray(row.alternateTitles)) {
            out.alternateTitles = (row.alternateTitles as unknown[]).map((alt, i) => {
                if (!isRow(alt)) return alt;
                this.#rememberRaw(alt.title, title);
                return {
                    ...alt,
                    ...(hasKey(alt, 'title') ? { title: replaceNonEmpty(alt.title, `${title} Alternate ${i + 1}`) } : {}),
                    ...(hasKey(alt, 'cleanTitle') ? { cleanTitle: replaceNonEmpty(alt.cleanTitle, `title${n}alternate${i + 1}`) } : {})
                };
            });
        }

        if (isRow(row.collection)) {
            const col = row.collection;
            const colKeys = typeof col.tmdbId === 'number' && col.tmdbId > 0 ? [`tmdb:collection:${col.tmdbId}`] : [];
            const colTitle = this.assignLabel('collection', col.title, colKeys);
            out.collection = {
                ...col,
                ...(hasKey(col, 'title') ? { title: replaceNonEmpty(col.title, colTitle) } : {}),
                ...(hasKey(col, 'overview') ? { overview: replaceNonEmpty(col.overview, 'A collection.') } : {}),
                ...(hasKey(col, 'images') ? { images: anonymiseImages(col.images) } : {})
            };
        }

        if (isRow(row.movieFile)) {
            const mf = row.movieFile;
            const mfYear = extractYearFromPath(mf.path ?? mf.relativePath) ?? (typeof row.year === 'number' && row.year > 0 ? row.year : undefined);
            const mfFolder = mfYear === undefined ? title : `${title} (${mfYear})`;
            const ext = extractExtension(mf.relativePath ?? mf.path) || '.mkv';
            out.movieFile = {
                ...mf,
                ...(hasKey(mf, 'path') ? { path: replaceNonEmpty(mf.path, `${root}/${mfFolder}/${release}${ext}`) } : {}),
                ...(hasKey(mf, 'relativePath') ? { relativePath: replaceNonEmpty(mf.relativePath, `${release}${ext}`) } : {}),
                ...(hasKey(mf, 'originalFilePath') ? { originalFilePath: replaceNonEmpty(mf.originalFilePath, `${release}${ext}`) } : {}),
                ...(hasKey(mf, 'sceneName') ? { sceneName: replaceNonEmpty(mf.sceneName, release) } : {}),
                ...(hasKey(mf, 'releaseGroup') ? { releaseGroup: replaceNonEmpty(mf.releaseGroup, 'GROUP') } : {})
            };
        }

        return out;
    }

    /* ------------------------------------------------------------------ */
    /* Sonarr & Whisparr                                                  */
    /* ------------------------------------------------------------------ */

    #sonarrSeriesKeys(row: Row, nsPrefix: 'sonarr' | 'whisparr' = 'sonarr'): string[] {
        const keys: string[] = [];
        if (typeof row.id === 'number' && row.id > 0) keys.push(`${nsPrefix}:series:${row.id}`);
        if (nsPrefix === 'whisparr') {
            if (typeof row.tvdbId === 'number' && row.tvdbId > 0) keys.push(`whisparr:tvdb:${row.tvdbId}`);
            return keys;
        }
        if (typeof row.tvdbId === 'number' && row.tvdbId > 0) keys.push(`tvdb:series:${row.tvdbId}`);
        if (typeof row.tmdbId === 'number' && row.tmdbId > 0) keys.push(`tmdb:series:${row.tmdbId}`);
        if (nonEmptyString(row.imdbId)) keys.push(`imdb:series:${row.imdbId}`);
        return keys;
    }

    #scrubSonarr(endpoint: string, body: unknown): unknown {
        if (endpoint === 'series' || endpoint === 'series-lookup') {
            return mapRows(body, row => this.#scrubSonarrSeries(row));
        }
        if (endpoint === 'episode' || endpoint === 'calendar') {
            return mapRows(body, row => this.#scrubSonarrEpisode(row));
        }
        if (endpoint === 'episodefile') {
            return mapRows(body, (row, i) => this.#scrubEpisodeFileRow(row, i, '/media/tv', 'sonarr'));
        }
        if (endpoint === 'blocklist') {
            return mapRecords(body, row => this.#scrubArrBlocklistRow('sonarr', row));
        }
        if (endpoint === 'queue') {
            return Array.isArray(body)
                ? mapRows(body, row => this.#scrubArrQueueRow('sonarr', row))
                : mapRecords(body, row => this.#scrubArrQueueRow('sonarr', row));
        }
        if (endpoint === 'rootfolder') {
            return mapRows(body, row => this.#scrubArrRootFolder('/media/tv', row));
        }
        if (endpoint === 'health') {
            return mapRows(body, row => this.#scrubArrHealthRow(row));
        }
        return body;
    }

    /** Defensive handler for Whisparr: idempotent over `anonymiseWhisparr*` placeholders and scrubs raw rows if called directly. */
    #scrubWhisparr(endpoint: string, body: unknown): unknown {
        if (endpoint === 'series' || endpoint === 'series-lookup') {
            return mapRows(body, row => {
                if (typeof row.title === 'string' && ALREADY_WHISPARR_SITE.test(row.title)) {
                    const out: Row = { ...row };
                    if (hasKey(row, 'originalTitle')) out.originalTitle = replaceNonEmpty(row.originalTitle, row.title);
                    if (hasKey(row, 'cleanOriginalTitle')) {
                        out.cleanOriginalTitle = replaceNonEmpty(row.cleanOriginalTitle, row.title.toLowerCase().replace(/\s+/g, ''));
                    }
                    if (hasKey(row, 'pendingPath')) out.pendingPath = replaceNonEmpty(row.pendingPath, `/media/whisparr/${row.title}`);
                    if (Array.isArray(row.alternateTitles)) {
                        out.alternateTitles = (row.alternateTitles as unknown[]).map((alt, i) =>
                            isRow(alt) && hasKey(alt, 'title')
                                ? { ...alt, title: replaceNonEmpty(alt.title, `${row.title as string} Alternate ${i + 1}`) }
                                : nonEmptyString(alt)
                                  ? `${row.title as string} Alternate ${i + 1}`
                                  : alt
                        );
                    }
                    return out;
                }
                return this.#scrubSonarrSeries(row, false, 'whisparr');
            });
        }
        if (endpoint === 'episode' || endpoint === 'calendar') {
            return mapRows(body, row => {
                if (typeof row.title === 'string' && ALREADY_WHISPARR_SCENE.test(row.title)) {
                    const out: Row = { ...row };
                    if (hasKey(row, 'originalTitle')) out.originalTitle = replaceNonEmpty(row.originalTitle, row.title);
                    if (isRow(row.series)) {
                        const s = row.series;
                        out.series =
                            typeof s.title === 'string' && ALREADY_WHISPARR_SITE.test(s.title)
                                ? s
                                : this.#scrubSonarrSeries(s, false, 'whisparr');
                    }
                    return out;
                }
                return this.#scrubSonarrEpisode(row, 'whisparr');
            });
        }
        if (endpoint === 'episodefile') {
            return mapRows(body, (row, i) => {
                if (typeof row.sceneName === 'string' && ALREADY_EPISODEFILE_RELEASE.test(row.sceneName)) return row;
                return this.#scrubEpisodeFileRow(row, i, '/media/whisparr', 'whisparr');
            });
        }
        if (endpoint === 'queue') {
            return mapRecords(body, row => {
                const already = typeof row.title === 'string' && ALREADY_WHISPARR_RELEASE.test(row.title);
                if (!already) return this.#scrubArrQueueRow('whisparr', row);
                const out: Row = { ...row };
                const sceneMatch = /^Scene\.([1-9]\d*)\./.exec(row.title as string);
                const n = sceneMatch !== null ? Number(sceneMatch[1]) : 1;
                if (hasKey(row, 'errorMessage') && nonEmptyString(row.errorMessage)) {
                    out.errorMessage = this.#scrubDiagnosticText(row.errorMessage);
                }
                if (Array.isArray(row.statusMessages)) {
                    out.statusMessages = this.#scrubStatusMessages(row.statusMessages, row.title, row.title as string, n, false);
                }
                return out;
            });
        }
        if (endpoint === 'blocklist') {
            return mapRecords(body, row => {
                if (typeof row.sourceTitle === 'string' && ALREADY_WHISPARR_RELEASE.test(row.sourceTitle)) return row;
                return this.#scrubArrBlocklistRow('whisparr', row);
            });
        }
        if (endpoint === 'rootfolder') {
            return mapRows(body, row => this.#scrubArrRootFolder('/media/whisparr', row));
        }
        if (endpoint === 'health') {
            return mapRows(body, (row, i) => {
                if (typeof row.message === 'string' && /^Health message [1-9]\d*$/.test(row.message)) return row;
                return hasKey(row, 'message') ? { ...row, message: replaceNonEmpty(row.message, `Health message ${i + 1}`) } : row;
            });
        }
        return body;
    }

    #scrubSonarrStatistics(stats: unknown): unknown {
        if (!isRow(stats) || !Array.isArray(stats.releaseGroups)) return stats;
        return {
            ...stats,
            releaseGroups: (stats.releaseGroups as unknown[]).map((_, i) => `Group ${i + 1}`)
        };
    }

    #scrubSonarrSeries(row: Row, preserveWebhookPath = false, nsPrefix: 'sonarr' | 'whisparr' = 'sonarr'): Row {
        const n = this.assignNumber('title', row.title, this.#sonarrSeriesKeys(row, nsPrefix));
        const title = `Title ${n}`;
        this.#rememberRaw(row.originalTitle, title);
        const defaultRoot = nsPrefix === 'whisparr' ? '/media/whisparr' : '/media/tv';
        const root = this.#mapRootFolder(defaultRoot, row.rootFolderPath);
        const out: Row = { ...row };

        if (hasKey(row, 'title')) out.title = replaceNonEmpty(row.title, title);
        if (hasKey(row, 'originalTitle')) out.originalTitle = replaceNonEmpty(row.originalTitle, title);
        if (hasKey(row, 'sortTitle')) out.sortTitle = replaceNonEmpty(row.sortTitle, `title ${n}`);
        if (hasKey(row, 'cleanTitle')) out.cleanTitle = replaceNonEmpty(row.cleanTitle, `title${n}`);
        if (hasKey(row, 'cleanOriginalTitle')) out.cleanOriginalTitle = replaceNonEmpty(row.cleanOriginalTitle, `title${n}`);
        if (hasKey(row, 'titleSlug')) out.titleSlug = replaceNonEmpty(row.titleSlug, `title-${n}`);
        if (hasKey(row, 'overview')) out.overview = replaceNonEmpty(row.overview, 'A series.');
        if (hasKey(row, 'network')) out.network = replaceNonEmpty(row.network, 'Network');
        if (hasKey(row, 'folder')) out.folder = replaceNonEmpty(row.folder, title);
        if (hasKey(row, 'path') && !(preserveWebhookPath && row.path === '/media/library/item')) {
            out.path = replaceNonEmpty(row.path, `${root}/${title}`);
        }
        if (hasKey(row, 'pendingPath')) out.pendingPath = replaceNonEmpty(row.pendingPath, `${root}/${title}`);
        if (hasKey(row, 'rootFolderPath')) out.rootFolderPath = replaceNonEmpty(row.rootFolderPath, root);
        if (hasKey(row, 'remotePoster')) out.remotePoster = replaceNonEmpty(row.remotePoster, ANONYMOUS_URL);
        if (hasKey(row, 'images')) out.images = anonymiseImages(row.images);
        if (hasKey(row, 'statistics')) out.statistics = this.#scrubSonarrStatistics(row.statistics);

        if (Array.isArray(row.keywords)) {
            out.keywords = (row.keywords as unknown[]).map((kw, i) => (typeof kw === 'string' ? `keyword-${i + 1}` : kw));
        }

        if (Array.isArray(row.seasons)) {
            out.seasons = (row.seasons as unknown[]).map(season =>
                isRow(season) && hasKey(season, 'statistics')
                    ? { ...season, statistics: this.#scrubSonarrStatistics(season.statistics) }
                    : season
            );
        }

        if (Array.isArray(row.alternateTitles)) {
            out.alternateTitles = (row.alternateTitles as unknown[]).map((alt, i) => {
                if (!isRow(alt)) return alt;
                this.#rememberRaw(alt.title, title);
                return hasKey(alt, 'title') ? { ...alt, title: replaceNonEmpty(alt.title, `${title} Alternate ${i + 1}`) } : alt;
            });
        }

        return out;
    }

    #scrubEpisodeFileRow(row: Row, index: number, baseRoot: string, nsPrefix: 'sonarr' | 'whisparr' = 'sonarr'): Row {
        if (typeof row.sceneName === 'string' && ALREADY_EPISODEFILE_RELEASE.test(row.sceneName)) {
            return row;
        }
        const seriesId = typeof row.seriesId === 'number' && row.seriesId > 0 ? row.seriesId : undefined;
        const existingSeries =
            (typeof row.sceneName === 'string' && RELEASE_TITLE_PLACEHOLDER.test(row.sceneName) ? row.sceneName : undefined) ??
            (typeof row.path === 'string' ? SYNTHETIC_TV_PATH_TITLE.exec(row.path)?.[1] : undefined);
        const sNum = this.assignNumber('title', existingSeries, seriesId === undefined ? [] : [`${nsPrefix}:series:${seriesId}`]);
        const sPad = typeof row.seasonNumber === 'number' ? pad2(row.seasonNumber) : '01';
        const code = extractEpisodeCodeFrom(row.sceneName, row.relativePath, row.path) ?? `S${sPad}E${pad2(index + 1)}`;
        const ext = extractExtension(firstNonEmpty(row.relativePath, row.path)) || '.mkv';
        const release = `Title.${sNum}.${code}.1080p.WEB-DL.x264-GROUP`;
        return {
            ...row,
            ...(hasKey(row, 'path') ? { path: replaceNonEmpty(row.path, `${baseRoot}/Title ${sNum}/Season ${sPad}/${release}${ext}`) } : {}),
            ...(hasKey(row, 'relativePath') ? { relativePath: replaceNonEmpty(row.relativePath, `Season ${sPad}/${release}${ext}`) } : {}),
            ...(hasKey(row, 'originalFilePath') ? { originalFilePath: replaceNonEmpty(row.originalFilePath, `Title ${sNum}/Season ${sPad}/${release}${ext}`) } : {}),
            ...(hasKey(row, 'sourcePath') ? { sourcePath: replaceNonEmpty(row.sourcePath, `/downloads/${release}/${release}${ext}`) } : {}),
            ...(hasKey(row, 'sceneName') ? { sceneName: replaceNonEmpty(row.sceneName, release) } : {}),
            ...(hasKey(row, 'releaseGroup') ? { releaseGroup: replaceNonEmpty(row.releaseGroup, 'GROUP') } : {})
        };
    }

    #scrubSonarrEpisode(row: Row, nsPrefix: 'sonarr' | 'whisparr' = 'sonarr'): Row {
        const seriesId = typeof row.seriesId === 'number' && row.seriesId > 0 ? row.seriesId : undefined;
        let seriesNum: number | undefined;
        const out: Row = { ...row };

        if (isRow(row.series)) {
            const scrubbedSeries = this.#scrubSonarrSeries(row.series, false, nsPrefix);
            out.series = scrubbedSeries;
            seriesNum = this.assignNumber('title', scrubbedSeries.title, this.#sonarrSeriesKeys(row.series, nsPrefix));
        } else if (seriesId !== undefined) {
            const ef = isRow(row.episodeFile) ? row.episodeFile : undefined;
            const existingSeries =
                (typeof ef?.sceneName === 'string' && RELEASE_TITLE_PLACEHOLDER.test(ef.sceneName) ? ef.sceneName : undefined) ??
                (typeof ef?.path === 'string' ? SYNTHETIC_TV_PATH_TITLE.exec(ef.path)?.[1] : undefined);
            seriesNum = this.assignNumber('title', existingSeries, [`${nsPrefix}:series:${seriesId}`]);
        }

        const epKeys: string[] = [];
        if (typeof row.id === 'number' && row.id > 0) epKeys.push(`${nsPrefix}:episode:${row.id}`);
        if (seriesId !== undefined && typeof row.seasonNumber === 'number' && typeof row.episodeNumber === 'number') {
            epKeys.push(`${nsPrefix}:ep:${seriesId}:S${pad2(row.seasonNumber)}E${pad2(row.episodeNumber)}`);
        }
        const epTitle = this.assignLabel('episode', row.title, epKeys);

        if (hasKey(row, 'title')) out.title = replaceNonEmpty(row.title, epTitle);
        if (hasKey(row, 'overview')) out.overview = replaceNonEmpty(row.overview, 'An episode.');
        if (hasKey(row, 'images')) out.images = anonymiseImages(row.images);

        if (isRow(row.episodeFile)) {
            const ef = row.episodeFile;
            const s = typeof row.seasonNumber === 'number' ? pad2(row.seasonNumber) : '01';
            const e = typeof row.episodeNumber === 'number' ? pad2(row.episodeNumber) : '01';
            const code = extractEpisodeCodeFrom(ef.sceneName, ef.relativePath, ef.path) ?? `S${s}E${e}`;
            const existingSeries =
                (typeof ef.sceneName === 'string' && RELEASE_TITLE_PLACEHOLDER.test(ef.sceneName) ? ef.sceneName : undefined) ??
                (typeof ef.path === 'string' ? SYNTHETIC_TV_PATH_TITLE.exec(ef.path)?.[1] : undefined);
            const sNum = seriesNum ?? this.assignNumber('title', existingSeries);
            const ext = extractExtension(firstNonEmpty(ef.relativePath, ef.path)) || '.mkv';
            const release = `Title.${sNum}.${code}.1080p.WEB-DL.x264-GROUP`;
            const baseRoot = nsPrefix === 'whisparr' ? '/media/whisparr' : '/media/tv';
            out.episodeFile = {
                ...ef,
                ...(hasKey(ef, 'path') ? { path: replaceNonEmpty(ef.path, `${baseRoot}/Title ${sNum}/Season ${s}/${release}${ext}`) } : {}),
                ...(hasKey(ef, 'relativePath') ? { relativePath: replaceNonEmpty(ef.relativePath, `Season ${s}/${release}${ext}`) } : {}),
                ...(hasKey(ef, 'sceneName') ? { sceneName: replaceNonEmpty(ef.sceneName, release) } : {}),
                ...(hasKey(ef, 'releaseGroup') ? { releaseGroup: replaceNonEmpty(ef.releaseGroup, 'GROUP') } : {})
            };
        }

        return out;
    }

    /* ------------------------------------------------------------------ */
    /* Shared Radarr/Sonarr blocklist, queue, health and rootfolder       */
    /* ------------------------------------------------------------------ */

    /**
     * Scrubs `statusMessages` while keeping the `sm.title === row.title` equality
     * signal that `arrQueue.ts` reads AND preserving distinct per-file titles
     * (`FirstPart.mkv` vs `SecondPart.mkv`) so they never collapse.
     */
    #scrubStatusMessages(
        items: readonly unknown[],
        rawRowTitle: unknown,
        scrubbedRowTitle: string,
        entityNum: number,
        isAudio: boolean,
        replaceMessagesWithPlaceholder = false
    ): unknown[] {
        const distinctFiles = new Map<string, string>();
        const usedTitles = new Set<string>();
        let partCounter = 0;

        return items.map(sm => {
            if (!isRow(sm)) return sm;
            let smTitle: string | undefined;
            if (hasKey(sm, 'title') && nonEmptyString(sm.title)) {
                const rawTitle = sm.title;
                if (rawTitle === rawRowTitle || rawTitle === scrubbedRowTitle) {
                    smTitle = scrubbedRowTitle;
                } else if (RELEASE_TITLE_PLACEHOLDER.test(rawTitle) || ALREADY_WHISPARR_RELEASE.test(rawTitle)) {
                    smTitle = rawTitle;
                } else {
                    const normKey = normalizeText(rawTitle);
                    const cached = distinctFiles.get(normKey);
                    if (cached !== undefined) {
                        smTitle = cached;
                    } else {
                        const ext = extractExtension(rawTitle);
                        const suffix = isAudio ? 'FLAC-GROUP' : '1080p.WEB-DL.x264-GROUP';
                        const code = isAudio ? undefined : extractSeasonOrEpisodeCode(rawTitle);
                        let candidate =
                            code !== undefined
                                ? `Title.${entityNum}.${code}.${suffix}${ext}`
                                : `Title.${entityNum}.Part${++partCounter}.${suffix}${ext}`;
                        if (usedTitles.has(candidate) || candidate === scrubbedRowTitle) {
                            candidate =
                                code !== undefined
                                    ? `Title.${entityNum}.${code}.Part${++partCounter}.${suffix}${ext}`
                                    : `Title.${entityNum}.Part${++partCounter}.${suffix}${ext}`;
                        }
                        usedTitles.add(candidate);
                        distinctFiles.set(normKey, candidate);
                        smTitle = candidate;
                        this.#rememberRaw(rawTitle, candidate);
                        const stem = ext !== '' ? rawTitle.slice(0, -ext.length) : '';
                        if (stem.length >= 4) this.#rememberRaw(stem, candidate);
                    }
                }
            }
            return {
                ...sm,
                ...(smTitle !== undefined ? { title: smTitle } : {}),
                ...(Array.isArray(sm.messages)
                    ? {
                          messages: (sm.messages as unknown[]).map(msg =>
                              typeof msg === 'string'
                                  ? replaceMessagesWithPlaceholder
                                      ? 'A message.'
                                      : this.#scrubDiagnosticText(msg)
                                  : msg
                          )
                      }
                    : {})
            };
        });
    }

    #scrubArrHealthRow(row: Row): Row {
        if (!hasKey(row, 'message') || !nonEmptyString(row.message)) return row;
        return { ...row, message: this.#scrubDiagnosticText(row.message) };
    }

    #scrubArrBlocklistRow(service: 'radarr' | 'sonarr' | 'whisparr', row: Row): Row {
        const out: Row = { ...row };
        const entityKeys: string[] = [];
        let titleNum: number | undefined;

        if (service === 'radarr') {
            if (typeof row.movieId === 'number' && row.movieId > 0) entityKeys.push(`radarr:movie:${row.movieId}`);
            if (isRow(row.movie)) {
                const movieKeys = [...entityKeys, ...this.#radarrMovieKeys(row.movie)];
                titleNum = this.assignNumber('title', row.movie.title, movieKeys);
                out.movie = this.#scrubRadarrMovie(row.movie);
            }
        } else {
            const ns = service;
            if (typeof row.seriesId === 'number' && row.seriesId > 0) entityKeys.push(`${ns}:series:${row.seriesId}`);
            if (isRow(row.series)) {
                const seriesKeys = [...entityKeys, ...this.#sonarrSeriesKeys(row.series, ns)];
                titleNum = this.assignNumber('title', row.series.title, seriesKeys);
                out.series = this.#scrubSonarrSeries(row.series, false, ns);
            }
        }

        if (hasKey(row, 'sourceTitle') && nonEmptyString(row.sourceTitle)) {
            const n = titleNum ?? this.assignNumber('title', row.sourceTitle, entityKeys);
            const code = service !== 'radarr' ? extractSeasonOrEpisodeCode(row.sourceTitle) : undefined;
            const release = code === undefined ? `Title.${n}.1080p.WEB-DL.x264-GROUP` : `Title.${n}.${code}.1080p.WEB-DL.x264-GROUP`;
            this.#rememberRaw(row.sourceTitle, release);
            out.sourceTitle = release;
        }

        if (hasKey(row, 'message') && nonEmptyString(row.message)) {
            out.message = this.#scrubDiagnosticText(row.message);
        }

        return out;
    }

    #scrubArrQueueRow(service: 'radarr' | 'sonarr' | 'whisparr', row: Row): Row {
        const out: Row = { ...row };
        const entityKeys: string[] = [];
        let titleNum: number | undefined;

        if (service === 'radarr') {
            if (typeof row.movieId === 'number' && row.movieId > 0) entityKeys.push(`radarr:movie:${row.movieId}`);
            if (isRow(row.movie)) {
                titleNum = this.assignNumber('title', row.movie.title, [...entityKeys, ...this.#radarrMovieKeys(row.movie)]);
                out.movie = this.#scrubRadarrMovie(row.movie);
            }
        } else {
            const ns = service;
            if (typeof row.seriesId === 'number' && row.seriesId > 0) entityKeys.push(`${ns}:series:${row.seriesId}`);
            if (isRow(row.series)) {
                titleNum = this.assignNumber('title', row.series.title, [...entityKeys, ...this.#sonarrSeriesKeys(row.series, ns)]);
                out.series = this.#scrubSonarrSeries(row.series, false, ns);
            }
            if (isRow(row.episode)) {
                out.episode = this.#scrubSonarrEpisode(row.episode, ns);
            }
        }

        const n = titleNum ?? this.assignNumber('title', row.title, entityKeys);
        const code = service !== 'radarr' ? extractSeasonOrEpisodeCode(row.title) : undefined;
        const release = code === undefined ? `Title.${n}.1080p.WEB-DL.x264-GROUP` : `Title.${n}.${code}.1080p.WEB-DL.x264-GROUP`;

        if (hasKey(row, 'title') && nonEmptyString(row.title)) {
            this.#rememberRaw(row.title, release);
            out.title = release;
        }
        if (hasKey(row, 'outputPath')) out.outputPath = replaceNonEmpty(row.outputPath, `/downloads/${release}`);
        if (hasKey(row, 'errorMessage') && nonEmptyString(row.errorMessage)) {
            out.errorMessage = this.#scrubDiagnosticText(row.errorMessage);
        }
        if (Array.isArray(row.statusMessages)) {
            out.statusMessages = this.#scrubStatusMessages(row.statusMessages, row.title, release, n, false);
        }

        return out;
    }

    #scrubArrRootFolder(baseRoot: string, row: Row): Row {
        const rootPath = this.#mapRootFolder(baseRoot, row.path);
        const out: Row = { ...row };
        if (hasKey(row, 'path')) out.path = replaceNonEmpty(row.path, rootPath);
        if (hasKey(row, 'name')) {
            const suffix = rootPath === baseRoot ? '' : ` ${rootPath.slice(baseRoot.length + 1)}`;
            out.name = replaceNonEmpty(row.name, `Library${suffix}`);
        }
        if (Array.isArray(row.unmappedFolders)) {
            out.unmappedFolders = (row.unmappedFolders as unknown[]).map((folder, i) => {
                if (!isRow(folder)) return folder;
                const existing = typeof folder.name === 'string' ? PLACEHOLDER_UNMAPPED.exec(folder.name) : null;
                const label = existing !== null ? (folder.name as string) : `Unmapped ${i + 1}`;
                if (existing === null && nonEmptyString(folder.name)) {
                    const bare = folder.name
                        .replace(/(?:\s*\[[^\]]*\])+\s*$/, '')
                        .replace(/\s*\(\d{4}\)\s*$/, '')
                        .trim();
                    this.#rememberRaw(folder.name, label);
                    if (bare !== '' && bare !== folder.name) this.#rememberRaw(bare, label);
                }
                return {
                    ...folder,
                    ...(hasKey(folder, 'name') ? { name: replaceNonEmpty(folder.name, label) } : {}),
                    ...(hasKey(folder, 'path') ? { path: replaceNonEmpty(folder.path, `${rootPath}/${label}`) } : {}),
                    ...(hasKey(folder, 'relativePath') ? { relativePath: replaceNonEmpty(folder.relativePath, label) } : {})
                };
            });
        }
        return out;
    }

    /* ------------------------------------------------------------------ */
    /* Lidarr                                                             */
    /* ------------------------------------------------------------------ */

    #lidarrArtistKeys(row: Row): string[] {
        const keys: string[] = [];
        if (typeof row.id === 'number' && row.id > 0) keys.push(`lidarr:artist:${row.id}`);
        if (nonEmptyString(row.foreignArtistId)) keys.push(`mbid:artist:${row.foreignArtistId}`);
        return keys;
    }

    #lidarrAlbumKeys(row: Row): string[] {
        const keys: string[] = [];
        if (typeof row.id === 'number' && row.id > 0) keys.push(`lidarr:album:${row.id}`);
        if (nonEmptyString(row.foreignAlbumId)) keys.push(`mbid:album:${row.foreignAlbumId}`);
        return keys;
    }

    #scrubLidarr(endpoint: string, body: unknown): unknown {
        if (endpoint === 'artist' || endpoint === 'artist-lookup') {
            return mapRows(body, row => this.#scrubLidarrArtist(row));
        }
        if (endpoint === 'artist-detail') {
            return isRow(body) ? this.#scrubLidarrArtist(body) : body;
        }
        if (endpoint === 'album' || endpoint === 'calendar') {
            return mapRows(body, row => this.#scrubLidarrAlbum(row));
        }
        if (endpoint === 'wanted-missing' || endpoint === 'wanted-cutoff') {
            return mapRecords(body, row => this.#scrubLidarrAlbum(row));
        }
        if (endpoint === 'queue') {
            return mapRecords(body, row => this.#scrubLidarrQueueRow(row));
        }
        if (endpoint === 'blocklist') {
            return mapRecords(body, row => this.#scrubLidarrBlocklistRow(row));
        }
        if (endpoint === 'history') {
            return mapRecords(body, row => this.#scrubLidarrHistoryRow(row));
        }
        if (endpoint === 'release') {
            return mapRows(body, row => this.#scrubLidarrReleaseRow(row));
        }
        if (endpoint === 'rootfolder') {
            return mapRows(body, row => this.#scrubArrRootFolder('/media/music', row));
        }
        if (endpoint === 'health') {
            return mapRows(body, row => this.#scrubArrHealthRow(row));
        }
        if (endpoint === 'command') {
            return mapRows(body, row => this.#scrubLidarrCommandRow(row));
        }
        return body;
    }

    #scrubLidarrCommandRow(row: Row): Row {
        const out: Row = { ...row };
        if (hasKey(row, 'message') && nonEmptyString(row.message)) {
            out.message = this.#scrubDiagnosticText(row.message);
        }
        if (isRow(row.body)) {
            const body: Row = { ...row.body };
            const artistKeys = typeof body.artistId === 'number' && body.artistId > 0 ? [`lidarr:artist:${body.artistId}`] : [];
            const rawPath = body.sourcePath ?? body.destinationPath ?? body.path;
            const pathArtistMatch = typeof rawPath === 'string' ? SYNTHETIC_MUSIC_PATH.exec(rawPath) : null;
            const pathBasename =
                pathArtistMatch?.[1] ??
                (typeof rawPath === 'string' ? rawPath.replace(/[/\\]+$/, '').split(/[/\\]/).pop() : undefined);
            const artistHint = nonEmptyString(body.artistName) ? body.artistName : pathBasename;
            const needsArtist =
                hasKey(body, 'artistName') ||
                hasKey(body, 'sourcePath') ||
                hasKey(body, 'destinationPath') ||
                hasKey(body, 'path') ||
                Array.isArray(body.files);
            const artistLabel = needsArtist ? this.assignLabel('artist', artistHint, artistKeys) : undefined;
            if (artistLabel !== undefined) {
                if (hasKey(body, 'artistName')) body.artistName = replaceNonEmpty(body.artistName, artistLabel);
                for (const pathKey of ['sourcePath', 'destinationPath', 'path']) {
                    if (hasKey(body, pathKey) && nonEmptyString(body[pathKey])) {
                        const rawP = body[pathKey].replace(/[/\\]+$/, '');
                        const lastSlash = Math.max(rawP.lastIndexOf('/'), rawP.lastIndexOf('\\'));
                        const parentDir = lastSlash > 0 ? rawP.slice(0, lastSlash) : undefined;
                        const mappedRoot = this.#mapRootFolder('/media/music', parentDir);
                        body[pathKey] = `${mappedRoot}/${artistLabel}`;
                    }
                }
                if (Array.isArray(body.files)) {
                    body.files = (body.files as unknown[]).map((f, i) =>
                        nonEmptyString(f) ? `/media/music/${artistLabel}/Album 1/01 - Track ${i + 1}.flac` : f
                    );
                }
            }
            if (hasKey(body, 'message') && nonEmptyString(body.message)) {
                body.message = this.#scrubDiagnosticText(body.message);
            }
            out.body = body;
        }
        return out;
    }

    #scrubLidarrLinks(links: unknown): unknown {
        return mapArray(links, (link, i) =>
            isRow(link)
                ? {
                      ...link,
                      ...(hasKey(link, 'url') ? { url: replaceNonEmpty(link.url, ANONYMOUS_URL) } : {}),
                      ...(hasKey(link, 'name') ? { name: replaceNonEmpty(link.name, `link-${i + 1}`) } : {})
                  }
                : link
        );
    }

    #scrubLidarrArtist(row: Row): Row {
        const n = this.assignNumber('artist', row.artistName, this.#lidarrArtistKeys(row));
        const name = `Artist ${n}`;
        const root = this.#mapRootFolder('/media/music', row.rootFolderPath);
        const out: Row = { ...row };

        if (hasKey(row, 'artistName')) out.artistName = replaceNonEmpty(row.artistName, name);
        if (hasKey(row, 'sortName')) out.sortName = replaceNonEmpty(row.sortName, `artist ${n}`);
        if (hasKey(row, 'cleanName')) out.cleanName = replaceNonEmpty(row.cleanName, `artist${n}`);
        if (hasKey(row, 'disambiguation')) out.disambiguation = replaceNonEmpty(row.disambiguation, '');
        if (hasKey(row, 'overview')) out.overview = replaceNonEmpty(row.overview, 'An artist.');
        if (hasKey(row, 'path')) out.path = replaceNonEmpty(row.path, `${root}/${name}`);
        if (hasKey(row, 'rootFolderPath')) out.rootFolderPath = replaceNonEmpty(row.rootFolderPath, root);
        if (hasKey(row, 'folder')) out.folder = replaceNonEmpty(row.folder, name);
        if (hasKey(row, 'links')) out.links = this.#scrubLidarrLinks(row.links);
        if (hasKey(row, 'images')) out.images = anonymiseImages(row.images);
        if (hasKey(row, 'remotePoster')) out.remotePoster = replaceNonEmpty(row.remotePoster, ANONYMOUS_URL);
        if (isRow(row.lastAlbum)) out.lastAlbum = this.#scrubLidarrAlbum(row.lastAlbum);
        if (isRow(row.nextAlbum)) out.nextAlbum = this.#scrubLidarrAlbum(row.nextAlbum);

        return out;
    }

    #scrubLidarrMediaList(media: unknown): unknown {
        return mapArray(media, (entry, i) =>
            isRow(entry) && hasKey(entry, 'mediumName')
                ? { ...entry, mediumName: replaceNonEmpty(entry.mediumName, `Medium ${i + 1}`) }
                : entry
        );
    }

    #scrubLidarrAlbum(row: Row): Row {
        const n = this.assignNumber('album', row.title, this.#lidarrAlbumKeys(row));
        const title = `Album ${n}`;
        const out: Row = { ...row };

        if (hasKey(row, 'title')) out.title = replaceNonEmpty(row.title, title);
        if (hasKey(row, 'disambiguation')) out.disambiguation = replaceNonEmpty(row.disambiguation, '');
        if (hasKey(row, 'overview')) out.overview = replaceNonEmpty(row.overview, 'An album.');
        if (hasKey(row, 'links')) out.links = this.#scrubLidarrLinks(row.links);
        if (hasKey(row, 'images')) out.images = anonymiseImages(row.images);
        if (hasKey(row, 'remoteCover')) out.remoteCover = replaceNonEmpty(row.remoteCover, ANONYMOUS_URL);
        if (hasKey(row, 'media')) out.media = this.#scrubLidarrMediaList(row.media);
        if (Array.isArray(row.releases)) {
            out.releases = (row.releases as unknown[]).map(rel => {
                if (!isRow(rel)) return rel;
                return {
                    ...rel,
                    ...(hasKey(rel, 'title') ? { title: replaceNonEmpty(rel.title, title) } : {}),
                    ...(hasKey(rel, 'disambiguation') ? { disambiguation: replaceNonEmpty(rel.disambiguation, '') } : {}),
                    ...(hasKey(rel, 'media') ? { media: this.#scrubLidarrMediaList(rel.media) } : {})
                };
            });
        }
        if (isRow(row.artist)) out.artist = this.#scrubLidarrArtist(row.artist);

        return out;
    }

    #scrubLidarrQueueRow(row: Row): Row {
        const out: Row = { ...row };
        if (isRow(row.artist)) out.artist = this.#scrubLidarrArtist(row.artist);
        if (isRow(row.album)) out.album = this.#scrubLidarrAlbum(row.album);

        const keys = [
            ...(typeof row.albumId === 'number' && row.albumId > 0 ? [`lidarr:release:album:${row.albumId}`] : []),
            ...(typeof row.artistId === 'number' && row.artistId > 0 ? [`lidarr:release:artist:${row.artistId}`] : [])
        ];
        const n = this.assignNumber('title', row.title, keys);
        const release = `Title.${n}.FLAC-GROUP`;
        if (hasKey(row, 'title') && nonEmptyString(row.title)) {
            this.#rememberRaw(row.title, release);
            out.title = release;
        }
        if (hasKey(row, 'outputPath')) out.outputPath = replaceNonEmpty(row.outputPath, `/downloads/${release}`);
        if (hasKey(row, 'errorMessage') && nonEmptyString(row.errorMessage)) {
            out.errorMessage = this.#scrubDiagnosticText(row.errorMessage);
        }
        if (Array.isArray(row.statusMessages)) {
            out.statusMessages = this.#scrubStatusMessages(row.statusMessages, row.title, release, n, true);
        }
        return out;
    }

    #scrubLidarrBlocklistRow(row: Row): Row {
        const out: Row = { ...row };
        if (isRow(row.artist)) out.artist = this.#scrubLidarrArtist(row.artist);
        const keys = typeof row.artistId === 'number' && row.artistId > 0 ? [`lidarr:release:artist:${row.artistId}`] : [];
        if (hasKey(row, 'sourceTitle') && nonEmptyString(row.sourceTitle)) {
            const n = this.assignNumber('title', row.sourceTitle, keys);
            const release = `Title.${n}.FLAC-GROUP`;
            this.#rememberRaw(row.sourceTitle, release);
            out.sourceTitle = release;
        }
        if (hasKey(row, 'message') && nonEmptyString(row.message)) {
            out.message = this.#scrubDiagnosticText(row.message);
        }
        return out;
    }

    #scrubLidarrHistoryRow(row: Row): Row {
        const out: Row = { ...row };
        const importedPath = isRow(row.data) && typeof row.data.importedPath === 'string' ? row.data.importedPath : undefined;
        const trackFilePath =
            isRow(row.track) && isRow(row.track.trackFile) && typeof row.track.trackFile.path === 'string'
                ? row.track.trackFile.path
                : undefined;
        const syntheticMusic =
            (importedPath === undefined ? null : SYNTHETIC_MUSIC_PATH.exec(importedPath)) ??
            (trackFilePath === undefined ? null : SYNTHETIC_MUSIC_PATH.exec(trackFilePath));
        let artistLabel: string | undefined = syntheticMusic?.[1];
        let albumLabel: string | undefined = syntheticMusic?.[2];
        if (isRow(row.artist)) {
            const scrubbedArtist = this.#scrubLidarrArtist(row.artist);
            out.artist = scrubbedArtist;
            if (typeof scrubbedArtist.artistName === 'string' && scrubbedArtist.artistName !== '') {
                artistLabel = scrubbedArtist.artistName;
            }
        } else if (typeof row.artistId === 'number' && row.artistId > 0) {
            artistLabel = this.assignLabel('artist', syntheticMusic?.[1], [`lidarr:artist:${row.artistId}`]);
        }

        if (isRow(row.album)) {
            const scrubbedAlbum = this.#scrubLidarrAlbum(row.album);
            out.album = scrubbedAlbum;
            if (typeof scrubbedAlbum.title === 'string' && scrubbedAlbum.title !== '') {
                albumLabel = scrubbedAlbum.title;
            }
        } else if (typeof row.albumId === 'number' && row.albumId > 0) {
            albumLabel = this.assignLabel('album', syntheticMusic?.[2], [`lidarr:album:${row.albumId}`]);
        }

        const syntheticTrack =
            (importedPath === undefined ? null : /\/01 - (Track [1-9]\d*)\.[a-z0-9]+$/i.exec(importedPath)) ??
            (trackFilePath === undefined ? null : /\/01 - (Track [1-9]\d*)\.[a-z0-9]+$/i.exec(trackFilePath));
        let trackLabel: string | undefined = syntheticTrack?.[1];
        if (trackLabel === undefined && typeof row.trackId === 'number' && row.trackId > 0) {
            trackLabel = this.assignLabel('track', undefined, [`lidarr:track:${row.trackId}`]);
        }
        const ensureArtist = (): string => (artistLabel ??= this.assignLabel('artist', undefined));
        const ensureAlbum = (): string => (albumLabel ??= this.assignLabel('album', undefined));
        const ensureTrack = (): string =>
            (trackLabel ??= this.assignLabel(
                'track',
                importedPath,
                typeof row.id === 'number' && row.id > 0 ? [`lidarr:history-track:${row.id}`] : []
            ));

        if (isRow(row.track)) {
            const tr = row.track;
            const trKeys = typeof tr.id === 'number' && tr.id > 0 ? [`lidarr:track:${tr.id}`] : [];
            trackLabel = this.assignLabel('track', tr.title, trKeys);
            const scrubbedTrack: Row = {
                ...tr,
                ...(hasKey(tr, 'title') ? { title: replaceNonEmpty(tr.title, trackLabel) } : {}),
                ...(isRow(tr.artist) ? { artist: this.#scrubLidarrArtist(tr.artist) } : {})
            };
            if (isRow(tr.trackFile)) {
                const tf = tr.trackFile;
                scrubbedTrack.trackFile = {
                    ...tf,
                    ...(hasKey(tf, 'path') ? { path: replaceNonEmpty(tf.path, `/media/music/${ensureArtist()}/${ensureAlbum()}/01 - ${trackLabel}.flac`) } : {}),
                    ...(hasKey(tf, 'relativePath') ? { relativePath: replaceNonEmpty(tf.relativePath, `${ensureAlbum()}/01 - ${trackLabel}.flac`) } : {})
                };
            }
            out.track = scrubbedTrack;
        }

        const releaseNum = this.assignNumber(
            'title',
            row.sourceTitle,
            typeof row.albumId === 'number' && row.albumId > 0 ? [`lidarr:release:album:${row.albumId}`] : []
        );
        const release = `Title.${releaseNum}.FLAC-GROUP`;
        if (hasKey(row, 'sourceTitle') && nonEmptyString(row.sourceTitle)) {
            this.#rememberRaw(row.sourceTitle, release);
            out.sourceTitle = release;
        }

        if (isRow(row.data)) {
            const data: Row = { ...row.data };
            if (hasKey(data, 'droppedPath')) data.droppedPath = replaceNonEmpty(data.droppedPath, `/downloads/${release}`);
            if (hasKey(data, 'importedPath')) {
                data.importedPath = replaceNonEmpty(data.importedPath, `/media/music/${ensureArtist()}/${ensureAlbum()}/01 - ${ensureTrack()}.flac`);
            }
            if (hasKey(data, 'nzbInfoUrl')) data.nzbInfoUrl = replaceNonEmpty(data.nzbInfoUrl, ANONYMOUS_URL);
            if (hasKey(data, 'message') && nonEmptyString(data.message)) {
                data.message = this.#scrubDiagnosticText(data.message);
            }
            if (hasKey(data, 'diff') && nonEmptyString(data.diff)) {
                data.diff = this.#scrubLidarrHistoryDiffJson(data.diff, ensureArtist, ensureAlbum, ensureTrack);
            }
            if (hasKey(data, 'statusMessages') && nonEmptyString(data.statusMessages)) {
                data.statusMessages = this.#scrubLidarrHistoryStatusMessagesJson(data.statusMessages, row.sourceTitle, release, releaseNum);
            }
            out.data = data;
        }

        return out;
    }

    #scrubLidarrHistoryDiffJson(
        rawDiff: string,
        ensureArtist: () => string,
        ensureAlbum: () => string,
        ensureTrack: () => string
    ): string {
        const scrubDiffEntry = (entry: Row): Row => {
            const field = typeof entry.field === 'string' ? entry.field.toLowerCase() : '';
            const mapVal = (v: unknown): unknown => {
                if (!nonEmptyString(v)) return v;
                if (field.includes('artist')) return this.assignLabel('artist', v);
                if (field.includes('album')) return this.assignLabel('album', v);
                if (field.includes('title') || field.includes('track')) return this.assignLabel('track', v);
                if (field.includes('path') || field.includes('file')) {
                    return `/media/music/${ensureArtist()}/${ensureAlbum()}/01 - ${ensureTrack()}.flac`;
                }
                return this.#scrubDiagnosticText(v);
            };
            const out: Row = {};
            for (const [k, v] of Object.entries(entry)) {
                if (k === 'oldValue' || k === 'newValue') out[k] = mapVal(v);
                else if (isRow(v)) out[k] = scrubDiffEntry(v);
                else if (Array.isArray(v)) out[k] = (v as unknown[]).map(x => (isRow(x) ? scrubDiffEntry(x) : nonEmptyString(x) ? this.#scrubDiagnosticText(x) : x));
                else if (nonEmptyString(v) && k !== 'field') out[k] = this.#scrubDiagnosticText(v);
                else out[k] = v;
            }
            return out;
        };
        try {
            const parsed: unknown = JSON.parse(rawDiff);
            if (Array.isArray(parsed)) {
                if (parsed.length === 0) return rawDiff;
                return JSON.stringify((parsed as unknown[]).map(entry => (isRow(entry) ? scrubDiffEntry(entry) : entry)));
            }
            if (isRow(parsed)) {
                return JSON.stringify(scrubDiffEntry(parsed));
            }
            return this.#scrubDiagnosticText(rawDiff);
        } catch {
            return this.#scrubDiagnosticText(rawDiff);
        }
    }

    #scrubLidarrHistoryStatusMessagesJson(rawStatus: string, rawRowTitle: unknown, release: string, releaseNum: number): string {
        try {
            const parsed: unknown = JSON.parse(rawStatus);
            if (Array.isArray(parsed)) {
                if (parsed.length === 0) return rawStatus;
                return JSON.stringify(this.#scrubStatusMessages(parsed, rawRowTitle, release, releaseNum, true));
            }
            if (isRow(parsed)) {
                const [scrubbed] = this.#scrubStatusMessages([parsed], rawRowTitle, release, releaseNum, true);
                return JSON.stringify(scrubbed);
            }
            return this.#scrubDiagnosticText(rawStatus);
        } catch {
            return this.#scrubDiagnosticText(rawStatus);
        }
    }

    #scrubLidarrReleaseRow(row: Row): Row {
        const out: Row = { ...row };
        const artistLabel =
            hasKey(row, 'artistName') && nonEmptyString(row.artistName) ? this.assignLabel('artist', row.artistName) : undefined;
        const albumLabel =
            hasKey(row, 'albumTitle') && nonEmptyString(row.albumTitle) ? this.assignLabel('album', row.albumTitle) : undefined;
        const n = this.assignNumber('title', row.title);
        const release = `Title.${n}.FLAC-GROUP`;

        if (hasKey(row, 'title')) out.title = replaceNonEmpty(row.title, release);
        if (artistLabel !== undefined) out.artistName = artistLabel;
        if (albumLabel !== undefined) out.albumTitle = albumLabel;
        if (hasKey(row, 'releaseGroup')) out.releaseGroup = replaceNonEmpty(row.releaseGroup, 'GROUP');
        for (const urlKey of ['infoUrl', 'downloadUrl', 'commentUrl', 'magnetUrl', 'wikiUrl']) {
            if (hasKey(row, urlKey)) out[urlKey] = replaceNonEmpty(row[urlKey], ANONYMOUS_URL);
        }
        return out;
    }

    /* ------------------------------------------------------------------ */
    /* Bazarr                                                             */
    /* ------------------------------------------------------------------ */

    #scrubBazarr(endpoint: string, body: unknown): unknown {
        if (!isRow(body) || !Array.isArray(body.data)) return body;
        const mapData = (fn: (row: Row) => Row): unknown => ({
            ...body,
            data: (body.data as unknown[]).map(item => (isRow(item) ? fn(item) : item))
        });

        if (endpoint === 'movies-wanted' || endpoint === 'movies-wanted-one') {
            return mapData(row => {
                const keys = typeof row.radarrId === 'number' && row.radarrId > 0 ? [`radarr:movie:${row.radarrId}`] : [];
                const n = this.assignNumber('title', row.title, keys);
                const title = `Title ${n}`;
                const out: Row = {
                    ...row,
                    ...(hasKey(row, 'title') ? { title: replaceNonEmpty(row.title, title) } : {}),
                    ...(hasKey(row, 'sceneName')
                        ? { sceneName: replaceNonEmpty(row.sceneName, `Title.${n}.1080p.WEB-DL.x264-GROUP`) }
                        : {}),
                    ...(hasKey(row, 'path') ? { path: replaceNonEmpty(row.path, `/media/movies/${title}/${title}.mkv`) } : {})
                };
                if (Array.isArray(row.alternativeTitles)) {
                    out.alternativeTitles = (row.alternativeTitles as unknown[]).map((alt, i) => {
                        if (nonEmptyString(alt)) {
                            this.#rememberRaw(alt, title);
                            return `${title} Alternate ${i + 1}`;
                        }
                        if (isRow(alt) && hasKey(alt, 'title')) {
                            this.#rememberRaw(alt.title, title);
                            return { ...alt, title: replaceNonEmpty(alt.title, `${title} Alternate ${i + 1}`) };
                        }
                        return alt;
                    });
                }
                return out;
            });
        }

        if (endpoint === 'episodes-wanted') {
            return mapData(row => {
                const sKeys = typeof row.sonarrSeriesId === 'number' && row.sonarrSeriesId > 0 ? [`sonarr:series:${row.sonarrSeriesId}`] : [];
                const eKeys = typeof row.sonarrEpisodeId === 'number' && row.sonarrEpisodeId > 0 ? [`sonarr:episode:${row.sonarrEpisodeId}`] : [];
                const sNum = this.assignNumber('title', row.seriesTitle, sKeys);
                const eLabel = this.assignLabel('episode', row.episodeTitle, eKeys);
                const code = extractEpisodeCode(row.sceneName) ?? extractEpisodeCode(row.episode_number) ?? 'S01E01';
                return {
                    ...row,
                    ...(hasKey(row, 'seriesTitle') ? { seriesTitle: replaceNonEmpty(row.seriesTitle, `Title ${sNum}`) } : {}),
                    ...(hasKey(row, 'episodeTitle') ? { episodeTitle: replaceNonEmpty(row.episodeTitle, eLabel) } : {}),
                    ...(hasKey(row, 'sceneName')
                        ? { sceneName: replaceNonEmpty(row.sceneName, `Title.${sNum}.${code}.1080p.WEB-DL.x264-GROUP`) }
                        : {})
                };
            });
        }

        if (endpoint === 'episodes-series') {
            return mapData(row => {
                const sKeys = typeof row.sonarrSeriesId === 'number' && row.sonarrSeriesId > 0 ? [`sonarr:series:${row.sonarrSeriesId}`] : [];
                const eKeys = typeof row.sonarrEpisodeId === 'number' && row.sonarrEpisodeId > 0 ? [`sonarr:episode:${row.sonarrEpisodeId}`] : [];
                const existingSeries =
                    (typeof row.sceneName === 'string' && RELEASE_TITLE_PLACEHOLDER.test(row.sceneName) ? row.sceneName : undefined) ??
                    (typeof row.path === 'string' ? SYNTHETIC_TV_PATH_TITLE.exec(row.path)?.[1] : undefined);
                const sNum = this.assignNumber('title', existingSeries, sKeys);
                const eLabel = this.assignLabel('episode', row.title, eKeys);
                const sPad = typeof row.season === 'number' ? pad2(row.season) : '01';
                const ePad = typeof row.episode === 'number' ? pad2(row.episode) : '01';
                const code = extractEpisodeCodeFrom(row.sceneName, row.path) ?? `S${sPad}E${ePad}`;
                const seriesTitle = `Title ${sNum}`;
                const baseDir = `/media/tv/${seriesTitle}/Season ${sPad}`;
                const baseFile = `${seriesTitle} - ${code} - ${eLabel}`;
                const out: Row = {
                    ...row,
                    ...(hasKey(row, 'title') ? { title: replaceNonEmpty(row.title, eLabel) } : {}),
                    ...(hasKey(row, 'sceneName')
                        ? { sceneName: replaceNonEmpty(row.sceneName, `Title.${sNum}.${code}.1080p.WEB-DL.x264-GROUP`) }
                        : {}),
                    ...(hasKey(row, 'path') ? { path: replaceNonEmpty(row.path, `${baseDir}/${baseFile}.mkv`) } : {})
                };
                if (Array.isArray(row.subtitles)) {
                    out.subtitles = (row.subtitles as unknown[]).map((sub, i) => {
                        if (!isRow(sub) || !hasKey(sub, 'path')) return sub;
                        const lang = nonEmptyString(sub.code2) ? sub.code2 : `lang${i + 1}`;
                        return { ...sub, path: replaceNonEmpty(sub.path, `${baseDir}/${baseFile}.${lang}.srt`) };
                    });
                }
                return out;
            });
        }

        if (endpoint === 'series-one') {
            return mapData(row => {
                const sKeys = typeof row.sonarrSeriesId === 'number' && row.sonarrSeriesId > 0 ? [`sonarr:series:${row.sonarrSeriesId}`] : [];
                const sNum = this.assignNumber('title', row.title, sKeys);
                const title = `Title ${sNum}`;
                const out: Row = {
                    ...row,
                    ...(hasKey(row, 'title') ? { title: replaceNonEmpty(row.title, title) } : {}),
                    ...(hasKey(row, 'overview') ? { overview: replaceNonEmpty(row.overview, 'A series.') } : {}),
                    ...(hasKey(row, 'path') ? { path: replaceNonEmpty(row.path, `/media/tv/${title}`) } : {}),
                    ...(hasKey(row, 'poster') ? { poster: replaceNonEmpty(row.poster, '') } : {}),
                    ...(hasKey(row, 'fanart') ? { fanart: replaceNonEmpty(row.fanart, '') } : {})
                };
                if (Array.isArray(row.alternativeTitles)) {
                    out.alternativeTitles = (row.alternativeTitles as unknown[]).map((alt, i) => {
                        if (nonEmptyString(alt)) {
                            this.#rememberRaw(alt, title);
                            return `${title} Alternate ${i + 1}`;
                        }
                        if (isRow(alt) && hasKey(alt, 'title')) {
                            this.#rememberRaw(alt.title, title);
                            return { ...alt, title: replaceNonEmpty(alt.title, `${title} Alternate ${i + 1}`) };
                        }
                        return alt;
                    });
                }
                return out;
            });
        }

        return body;
    }

    /* ------------------------------------------------------------------ */
    /* Jellyfin & Emby                                                    */
    /* ------------------------------------------------------------------ */

    #mediaServerItemKeys(
        service: 'jellyfin' | 'emby',
        row: Row,
        kind: 'movie' | 'series' | 'episode' | 'artist' | 'book' | 'other'
    ): string[] {
        const keys: string[] = [];
        if (nonEmptyString(row.Id)) keys.push(`${service}:item:${row.Id}`);
        if (isRow(row.ProviderIds)) {
            const p = row.ProviderIds;
            if (kind === 'movie' && nonEmptyString(p.Tmdb)) keys.push(`tmdb:movie:${p.Tmdb}`);
            if (kind === 'series' && nonEmptyString(p.Tvdb)) keys.push(`tvdb:series:${p.Tvdb}`);
            if (kind === 'series' && nonEmptyString(p.Tmdb)) keys.push(`tmdb:series:${p.Tmdb}`);
            if ((kind === 'movie' || kind === 'series') && nonEmptyString(p.Imdb)) keys.push(`imdb:${kind}:${p.Imdb}`);
            if (kind === 'artist' && nonEmptyString(p.MusicBrainzArtist)) keys.push(`mbid:artist:${p.MusicBrainzArtist}`);
        }
        return keys;
    }

    #scrubMediaServer(service: 'jellyfin' | 'emby', endpoint: string, body: unknown): unknown {
        const itemListEndpoints = new Set([
            'items-search',
            'items-library',
            'album-artists',
            'resume',
            'next-up',
            'show-episodes',
            'episode-metadata',
            'series-locks',
            'episode-locks',
            'film-metadata'
        ]);

        if (itemListEndpoints.has(endpoint)) {
            if (!isRow(body) || !Array.isArray(body.Items)) return body;
            return {
                ...body,
                Items: (body.Items as unknown[]).map(item => (isRow(item) ? this.#scrubMediaServerItem(service, item) : item))
            };
        }

        if (endpoint === 'watch-target') {
            return isRow(body) ? this.#scrubMediaServerItem(service, body) : body;
        }

        if (endpoint === 'sessions') {
            return mapRows(body, row => {
                const out: Row = { ...row };
                for (const itemKey of ['NowPlayingItem', 'FullNowPlayingItem', 'NowViewingItem']) {
                    if (isRow(row[itemKey])) {
                        out[itemKey] = this.#scrubMediaServerItem(service, row[itemKey]);
                    }
                }
                if (Array.isArray(row.NowPlayingQueueFullItems)) {
                    out.NowPlayingQueueFullItems = (row.NowPlayingQueueFullItems as unknown[]).map(item =>
                        isRow(item) ? this.#scrubMediaServerItem(service, item) : item
                    );
                }
                if (Array.isArray(row.NowPlayingQueue)) {
                    out.NowPlayingQueue = (row.NowPlayingQueue as unknown[]).map(item =>
                        isRow(item) && (hasKey(item, 'Name') || hasKey(item, 'SeriesName') || hasKey(item, 'Album'))
                            ? this.#scrubMediaServerItem(service, item)
                            : item
                    );
                }
                return out;
            });
        }

        if (endpoint === 'activity-log') {
            if (!isRow(body) || !Array.isArray(body.Items)) return body;
            return {
                ...body,
                Items: (body.Items as unknown[]).map((entry, idx) => this.#scrubActivityLogEntry(service, entry, idx))
            };
        }

        return body;
    }

    #scrubActivityLogEntry(service: 'jellyfin' | 'emby', entry: unknown, index: number): unknown {
        if (!isRow(entry)) return entry;
        const out: Row = { ...entry };
        if (hasKey(entry, 'ShortOverview')) out.ShortOverview = replaceNonEmpty(entry.ShortOverview, '');
        if (hasKey(entry, 'Overview')) out.Overview = replaceNonEmpty(entry.Overview, '');

        if (!nonEmptyString(entry.Name)) return out;
        if (CANONICAL_PLAYBACK_SENTENCE.test(entry.Name) || /^Fixture message [1-9]\d*$/.test(entry.Name)) {
            return out;
        }

        const isPlayback = typeof entry.Type === 'string' && PLAYBACK_TYPE.test(entry.Type);
        if (!isPlayback) {
            out.Name = `Fixture message ${index + 1}`;
            return out;
        }

        const itemKeys = nonEmptyString(entry.ItemId) ? [`${service}:item:${entry.ItemId}`] : [];
        const userLabel = USER_PREFIX.exec(entry.Name)?.[1] ?? 'User 1';
        const isStop = typeof entry.Type === 'string' && /stop/i.test(entry.Type);

        // Handle English sentences carefully even when the title itself contains ` on `:
        // anchor on the LAST ` on <device>` tail when present.
        const eng = ENGLISH_PLAYBACK_SENTENCE.exec(entry.Name);
        if (eng !== null) {
            const prefix = eng[1]!;
            const rest = entry.Name.slice(prefix.length);
            const lastOn = rest.lastIndexOf(' on ');
            const rawTitle = lastOn === -1 ? rest : rest.slice(0, lastOn);
            const title = this.assignLabel('title', rawTitle, itemKeys);
            const deviceSuffix = lastOn === -1 ? '' : ' on Device 1';
            out.Name = `${prefix}${title}${deviceSuffix}`;
            return out;
        }

        // Localized playback sentences (e.g. Dutch Jellyfin `VideoPlaybackStopped`):
        // replace whole sentence using the item's deterministic Title N so neither
        // localized user name nor real title survives.
        const title = this.assignLabel('title', undefined, itemKeys);
        const verb = isStop ? 'has finished playing' : 'is playing';
        out.Name = `${userLabel} ${verb} ${title} on Device 1`;
        return out;
    }

    #scrubMediaServerItem(service: 'jellyfin' | 'emby', row: Row): Row {
        const itemType = typeof row.Type === 'string' ? row.Type : '';
        const out: Row = { ...row };
        let displayName: string;
        let slugNum: number | undefined;
        let syntheticPath: string;
        let syntheticFileName: string;

        if (itemType === 'Episode') {
            const seriesKeys = nonEmptyString(row.SeriesId) ? [`${service}:item:${row.SeriesId}`] : [];
            const seriesNum = this.assignNumber('title', row.SeriesName, seriesKeys);
            const seriesTitle = `Title ${seriesNum}`;
            slugNum = seriesNum;
            const epKeys = this.#mediaServerItemKeys(service, row, 'episode');
            const epNum = this.assignNumber('episode', row.Name, epKeys);
            displayName = `Episode ${epNum}`;

            // Preserve original file numbering (including multi-episode ranges like S03E06-E07)
            // so `episodeMismatch` evidence is never erased when path and metadata disagree.
            const rawPathOrFile = typeof row.Path === 'string' ? row.Path : row.FileName;
            const pathCode = extractEpisodeCode(rawPathOrFile);
            const metaSeason = typeof row.ParentIndexNumber === 'number' ? pad2(row.ParentIndexNumber) : '01';
            const metaEpisode = typeof row.IndexNumber === 'number' ? pad2(row.IndexNumber) : '01';
            const effectiveCode = pathCode ?? `S${metaSeason}E${metaEpisode}`;
            const pathSeason = /^S(\d{2,4})/i.exec(effectiveCode)?.[1] ?? metaSeason;

            // Preserve title-mismatch evidence evaluated by `src/core/episodeMismatch.ts`:
            // when raw metadata `Name` and filename title disagree according to `findMismatches`,
            // emit disjoint two-content-word synthetic labels (`EpisodeN LabelN`) so the mismatch
            // detector still fires on the scrubbed fixture without retaining any real title words.
            let fileTitleLabel = displayName;
            if (typeof rawPathOrFile === 'string' && nonEmptyString(row.Name)) {
                const rawMismatches = findMismatches([
                    {
                        id: String(row.Id ?? '0'),
                        name: row.Name,
                        ...(typeof row.ParentIndexNumber === 'number' ? { season: row.ParentIndexNumber } : {}),
                        ...(typeof row.IndexNumber === 'number' ? { episode: row.IndexNumber } : {}),
                        path: rawPathOrFile
                    }
                ]);
                if (rawMismatches.some(m => m.reasons.includes('title'))) {
                    const rawFileTitle = extractFileTitle(rawPathOrFile);
                    const fileEpNum = this.assignNumber('episode', rawFileTitle);
                    const distinctFileNum = fileEpNum === epNum ? this.assignNumber('episode', undefined) : fileEpNum;
                    displayName = mismatchEpisodeLabel(epNum);
                    fileTitleLabel = mismatchEpisodeLabel(distinctFileNum);
                    this.#rememberRaw(row.Name, displayName, 'episode');
                    if (rawFileTitle !== undefined) this.#rememberRaw(rawFileTitle, fileTitleLabel, 'episode');
                }
            }
            const ext = extractExtension(rawPathOrFile) || '.mkv';
            syntheticFileName = `${seriesTitle} - ${effectiveCode} - ${fileTitleLabel}${ext}`;
            syntheticPath = `/media/tv/${seriesTitle}/Season ${pathSeason}/${syntheticFileName}`;
            if (hasKey(row, 'SeriesName')) out.SeriesName = replaceNonEmpty(row.SeriesName, seriesTitle);
            if (hasKey(row, 'SeasonName') && typeof row.ParentIndexNumber === 'number') {
                out.SeasonName = replaceNonEmpty(row.SeasonName, `Season ${row.ParentIndexNumber}`);
            }
        } else if (itemType === 'MusicArtist') {
            const keys = this.#mediaServerItemKeys(service, row, 'artist');
            const n = this.assignNumber('artist', row.Name, keys);
            displayName = `Artist ${n}`;
            syntheticFileName = `${displayName}.flac`;
            syntheticPath = `/media/music/${displayName}`;
        } else if (itemType === 'MusicAlbum') {
            const keys = this.#mediaServerItemKeys(service, row, 'other');
            const n = this.assignNumber('album', row.Name, keys);
            displayName = `Album ${n}`;
            const rawPathOrFile = typeof row.Path === 'string' ? row.Path : row.FileName;
            const pathMusic = typeof rawPathOrFile === 'string' ? SYNTHETIC_MUSIC_PATH.exec(rawPathOrFile) : null;
            const artist = nonEmptyString(row.AlbumArtist)
                ? this.assignLabel('artist', row.AlbumArtist)
                : this.assignLabel('artist', pathMusic?.[1]);
            syntheticFileName = `${displayName}.flac`;
            syntheticPath = `/media/music/${artist}/${displayName}`;
        } else if (itemType === 'Audio') {
            const keys = this.#mediaServerItemKeys(service, row, 'other');
            displayName = this.assignLabel('track', row.Name, keys);
            const rawPathOrFile = typeof row.Path === 'string' ? row.Path : row.FileName;
            const pathMusic = typeof rawPathOrFile === 'string' ? SYNTHETIC_MUSIC_PATH.exec(rawPathOrFile) : null;
            const artist = nonEmptyString(row.AlbumArtist)
                ? this.assignLabel('artist', row.AlbumArtist)
                : this.assignLabel('artist', pathMusic?.[1]);
            const album = nonEmptyString(row.Album)
                ? this.assignLabel('album', row.Album)
                : this.assignLabel('album', pathMusic?.[2]);
            const ext = extractExtension(rawPathOrFile) || '.flac';
            syntheticFileName = `01 - ${displayName}${ext}`;
            syntheticPath = `/media/music/${artist}/${album}/${syntheticFileName}`;
        } else if (itemType === 'Book' || itemType === 'AudioBook') {
            const keys = this.#mediaServerItemKeys(service, row, 'book');
            const n = this.assignNumber('title', row.Name, keys);
            slugNum = n;
            displayName = `Title ${n}`;
            const ext = extractExtension(row.Path ?? row.FileName) || (itemType === 'AudioBook' ? '.m4b' : '.epub');
            syntheticFileName = `${displayName}${ext}`;
            syntheticPath = `/media/books/${displayName}/${syntheticFileName}`;
        } else {
            const kind = itemType === 'Movie' ? 'movie' : itemType === 'Series' ? 'series' : 'other';
            const keys = this.#mediaServerItemKeys(service, row, kind);
            const n = this.assignNumber('title', row.Name, keys);
            slugNum = n;
            displayName = `Title ${n}`;
            this.#rememberRaw(row.OriginalTitle, displayName);
            const rawPathOrFile = typeof row.Path === 'string' ? row.Path : row.FileName;
            // Preserve discordant year in filename when present.
            const pathYear = extractYearFromPath(rawPathOrFile);
            const metaYear = typeof row.ProductionYear === 'number' && row.ProductionYear > 0 ? row.ProductionYear : undefined;
            const effectiveYear = pathYear ?? metaYear;
            const yearSuffix = effectiveYear === undefined ? '' : ` (${effectiveYear})`;
            const ext = extractExtension(rawPathOrFile) || '.mkv';
            if (itemType === 'Series') {
                syntheticFileName = `${displayName}${ext}`;
                syntheticPath = `/media/tv/${displayName}`;
            } else {
                syntheticFileName = `${displayName}${yearSuffix}${ext}`;
                syntheticPath = `/media/movies/${displayName}${yearSuffix}/${syntheticFileName}`;
            }
        }

        if (hasKey(row, 'Name')) out.Name = replaceNonEmpty(row.Name, displayName);
        if (hasKey(row, 'OriginalTitle')) out.OriginalTitle = replaceNonEmpty(row.OriginalTitle, displayName);
        if (hasKey(row, 'SortName')) out.SortName = replaceNonEmpty(row.SortName, displayName.toLowerCase());
        if (hasKey(row, 'ForcedSortName')) out.ForcedSortName = replaceNonEmpty(row.ForcedSortName, displayName.toLowerCase());
        if (hasKey(row, 'Overview')) out.Overview = replaceNonEmpty(row.Overview, 'A description.');
        if (hasKey(row, 'Path')) out.Path = replaceNonEmpty(row.Path, syntheticPath);
        if (hasKey(row, 'FileName')) out.FileName = replaceNonEmpty(row.FileName, syntheticFileName);
        if (hasKey(row, 'Album')) out.Album = replaceNonEmpty(row.Album, this.assignLabel('album', row.Album));
        if (hasKey(row, 'AlbumArtist')) out.AlbumArtist = replaceNonEmpty(row.AlbumArtist, this.assignLabel('artist', row.AlbumArtist));
        if (Array.isArray(row.Artists)) {
            out.Artists = (row.Artists as unknown[]).map(a =>
                nonEmptyString(a) ? this.assignLabel('artist', a) : isRow(a) && hasKey(a, 'Name') ? { ...a, Name: replaceNonEmpty(a.Name, this.assignLabel('artist', a.Name)) } : a
            );
        }
        if (Array.isArray(row.AlbumArtists)) {
            out.AlbumArtists = (row.AlbumArtists as unknown[]).map(a =>
                nonEmptyString(a) ? this.assignLabel('artist', a) : isRow(a) && hasKey(a, 'Name') ? { ...a, Name: replaceNonEmpty(a.Name, this.assignLabel('artist', a.Name)) } : a
            );
        }
        if (Array.isArray(row.ArtistItems)) {
            out.ArtistItems = (row.ArtistItems as unknown[]).map(a =>
                nonEmptyString(a) ? this.assignLabel('artist', a) : isRow(a) && hasKey(a, 'Name') ? { ...a, Name: replaceNonEmpty(a.Name, this.assignLabel('artist', a.Name)) } : a
            );
        }
        if (Array.isArray(row.Tags)) {
            out.Tags = (row.Tags as unknown[]).map((t, i) => (typeof t === 'string' ? `keyword-${i + 1}` : t));
        }
        if (Array.isArray(row.Chapters)) {
            out.Chapters = (row.Chapters as unknown[]).map((ch, i) =>
                isRow(ch) && hasKey(ch, 'Name') ? { ...ch, Name: replaceNonEmpty(ch.Name, `Chapter ${i + 1}`) } : ch
            );
        }
        if (Array.isArray(row.Taglines)) out.Taglines = (row.Taglines as unknown[]).map(() => 'A tagline.');
        if (Array.isArray(row.Studios)) {
            out.Studios = (row.Studios as unknown[]).map((s, i) =>
                isRow(s) && hasKey(s, 'Name') ? { ...s, Name: replaceNonEmpty(s.Name, `Studio ${i + 1}`) } : s
            );
        }
        if (Array.isArray(row.People)) {
            out.People = (row.People as unknown[]).map((p, i) =>
                isRow(p)
                    ? {
                          ...p,
                          ...(hasKey(p, 'Name') ? { Name: replaceNonEmpty(p.Name, `Person ${i + 1}`) } : {}),
                          ...(hasKey(p, 'Role') ? { Role: replaceNonEmpty(p.Role, `Role ${i + 1}`) } : {})
                      }
                    : p
            );
        }
        if (Array.isArray(row.ExternalUrls)) {
            out.ExternalUrls = (row.ExternalUrls as unknown[]).map(u =>
                isRow(u) && hasKey(u, 'Url') ? { ...u, Url: replaceNonEmpty(u.Url, ANONYMOUS_URL) } : u
            );
        }
        if (Array.isArray(row.RemoteTrailers)) {
            out.RemoteTrailers = (row.RemoteTrailers as unknown[]).map((t, i) =>
                isRow(t)
                    ? {
                          ...t,
                          ...(hasKey(t, 'Name') ? { Name: replaceNonEmpty(t.Name, `Trailer ${i + 1}`) } : {}),
                          ...(hasKey(t, 'Url') ? { Url: replaceNonEmpty(t.Url, ANONYMOUS_URL) } : {})
                      }
                    : t
            );
        }
        if (isRow(row.ProviderIds) && hasKey(row.ProviderIds, 'TvdbSlug')) {
            out.ProviderIds = {
                ...row.ProviderIds,
                TvdbSlug: replaceNonEmpty(row.ProviderIds.TvdbSlug, `title-${slugNum ?? 1}`)
            };
        }
        if (Array.isArray(row.MediaSources)) {
            out.MediaSources = (row.MediaSources as unknown[]).map(ms => {
                if (!isRow(ms)) return ms;
                return {
                    ...ms,
                    ...(hasKey(ms, 'Name') ? { Name: replaceNonEmpty(ms.Name, displayName) } : {}),
                    ...(hasKey(ms, 'Path') ? { Path: replaceNonEmpty(ms.Path, syntheticPath) } : {}),
                    ...(Array.isArray(ms.MediaStreams) ? { MediaStreams: this.#scrubMediaStreamPaths(ms.MediaStreams, syntheticPath) } : {})
                };
            });
        }
        if (Array.isArray(row.MediaStreams)) {
            out.MediaStreams = this.#scrubMediaStreamPaths(row.MediaStreams, syntheticPath);
        }

        return out;
    }

    #scrubMediaStreamPaths(streams: unknown[], mediaPath: string): unknown[] {
        const stem = mediaPath.replace(/\.[^./]+$/, '');
        return streams.map((stream, i) => {
            if (!isRow(stream)) return stream;
            const out: Row = { ...stream };
            const streamKind = typeof stream.Type === 'string' && /^[A-Za-z]+$/.test(stream.Type) ? stream.Type : 'Stream';
            const streamLabel = `${streamKind} ${i + 1}`;
            if (hasKey(stream, 'Path')) {
                const lang = nonEmptyString(stream.Language) ? stream.Language : `sub${i + 1}`;
                out.Path = replaceNonEmpty(stream.Path, `${stem}.${lang}.srt`);
            }
            if (hasKey(stream, 'Title')) out.Title = replaceNonEmpty(stream.Title, streamLabel);
            if (hasKey(stream, 'DisplayTitle')) out.DisplayTitle = replaceNonEmpty(stream.DisplayTitle, streamLabel);
            return out;
        });
    }

    /* ------------------------------------------------------------------ */
    /* Plex                                                               */
    /* ------------------------------------------------------------------ */

    #plexGuidKeys(row: Row, itemType: string): string[] {
        const keys: string[] = [];
        if (nonEmptyString(row.ratingKey)) keys.push(`plex:rk:${row.ratingKey}`);
        if (!Array.isArray(row.Guid)) return keys;
        for (const entry of row.Guid) {
            if (!isRow(entry) || typeof entry.id !== 'string') continue;
            const tmdb = PLEX_GUID_TMDB.exec(entry.id);
            if (tmdb !== null) {
                const mediaKind = itemType === 'show' ? 'series' : 'movie';
                keys.push(`tmdb:${mediaKind}:${tmdb[1]}`);
                continue;
            }
            const tvdb = PLEX_GUID_TVDB.exec(entry.id);
            if (tvdb !== null && itemType === 'show') {
                keys.push(`tvdb:series:${tvdb[1]}`);
                continue;
            }
            const mbid = PLEX_GUID_MBID.exec(entry.id);
            if (mbid !== null && itemType === 'artist') {
                keys.push(`mbid:artist:${mbid[1]}`);
            } else if (mbid !== null && itemType === 'album') {
                keys.push(`mbid:album:${mbid[1]}`);
            }
        }
        return keys;
    }

    #scrubPlex(endpoint: string, body: unknown): unknown {
        const metadataEndpoints = new Set([
            'search',
            'section-all',
            'section-artists',
            'section-episodes',
            'metadata-detail',
            'history',
            'ondeck',
            'sessions'
        ]);
        if (!metadataEndpoints.has(endpoint)) return body;
        if (!isRow(body) || !isRow(body.MediaContainer)) return body;
        const container = body.MediaContainer;
        if (!Array.isArray(container.Metadata)) return body;

        const isPreAnonymised = endpoint === 'history' || endpoint === 'ondeck' || endpoint === 'sessions';
        const scrubbedContainer: Row = {
            ...container,
            Metadata: (container.Metadata as unknown[]).map(item => {
                if (!isRow(item)) return item;
                if (isPreAnonymised && typeof item.title === 'string' && ALREADY_PLEX_FIXTURE.test(item.title)) {
                    const out: Row = { ...item };
                    if (hasKey(item, 'grandparentTitle') && nonEmptyString(item.grandparentTitle) && !ALREADY_PLEX_FIXTURE.test(item.grandparentTitle)) {
                        const gpKind = item.type === 'track' ? 'artist' : 'title';
                        const gpKeys = nonEmptyString(item.grandparentRatingKey) ? [`plex:rk:${item.grandparentRatingKey}`] : [];
                        out.grandparentTitle = this.assignLabel(gpKind, item.grandparentTitle, gpKeys);
                    }
                    if (
                        hasKey(item, 'parentTitle') &&
                        nonEmptyString(item.parentTitle) &&
                        !ALREADY_PLEX_FIXTURE.test(item.parentTitle) &&
                        !/^(?:Season \d+|Specials)$/i.test(item.parentTitle)
                    ) {
                        const pKind = item.type === 'album' ? 'artist' : item.type === 'track' ? 'album' : 'title';
                        const pKeys = nonEmptyString(item.parentRatingKey) ? [`plex:rk:${item.parentRatingKey}`] : [];
                        out.parentTitle = this.assignLabel(pKind, item.parentTitle, pKeys);
                    }
                    if (hasKey(item, 'originalTitle') && nonEmptyString(item.originalTitle) && !ALREADY_PLEX_FIXTURE.test(item.originalTitle)) {
                        out.originalTitle = item.title;
                    }
                    if (hasKey(item, 'editionTitle')) out.editionTitle = replaceNonEmpty(item.editionTitle, 'Edition');
                    if (hasKey(item, 'summary') && nonEmptyString(item.summary) && item.summary !== 'A summary.') {
                        out.summary = 'A summary.';
                    }
                    if (Array.isArray(item.Media)) {
                        out.Media = (item.Media as unknown[]).map(media => {
                            if (!isRow(media) || !Array.isArray(media.Part)) return media;
                            return {
                                ...media,
                                Part: (media.Part as unknown[]).map(part => {
                                    if (!isRow(part)) return part;
                                    const pOut: Row = { ...part };
                                    if (hasKey(part, 'file') && nonEmptyString(part.file) && !isSafeSyntheticMediaPath(part.file)) {
                                        const ext = extractExtension(part.file) || '.mkv';
                                        const code = extractEpisodeCode(part.file);
                                        pOut.file =
                                            code !== undefined
                                                ? `/library/tv/${item.title as string}/Season ${/^S(\d{2,4})/i.exec(code)?.[1] ?? '01'}/${item.title as string} - ${code}${ext}`
                                                : `/library/movies/${item.title as string}/${item.title as string}${ext}`;
                                    }
                                    if (Array.isArray(part.Stream)) {
                                        pOut.Stream = this.#scrubPlexStreams(part.Stream);
                                    }
                                    return pOut;
                                })
                            };
                        });
                    }
                    return out;
                }
                return this.#scrubPlexMetadata(item);
            })
        };
        for (const key of ['title1', 'title2', 'librarySectionTitle']) {
            if (hasKey(container, key) && nonEmptyString(container[key]) && !GENERIC_SECTION_TITLE.test(container[key])) {
                scrubbedContainer[key] = 'Library';
            }
        }
        return { ...body, MediaContainer: scrubbedContainer };
    }

    #scrubPlexMetadata(row: Row): Row {
        const itemType = typeof row.type === 'string' ? row.type : '';
        const out: Row = { ...row };
        let titleLabel: string;
        let slugNum: number | undefined;
        let showTitle: string | undefined;
        let musicArtistLabel: string | undefined;
        let musicAlbumLabel: string | undefined;

        if (itemType === 'artist') {
            const n = this.assignNumber('artist', row.title, this.#plexGuidKeys(row, itemType));
            titleLabel = `Artist ${n}`;
            musicArtistLabel = titleLabel;
        } else if (itemType === 'album') {
            const artistKeys = nonEmptyString(row.parentRatingKey) ? [`plex:rk:${row.parentRatingKey}`] : [];
            musicArtistLabel = this.assignLabel('artist', row.parentTitle, artistKeys);
            const albumKeys = this.#plexGuidKeys(row, itemType);
            titleLabel = this.assignLabel('album', row.title, albumKeys);
            musicAlbumLabel = titleLabel;
            if (hasKey(row, 'parentTitle')) out.parentTitle = replaceNonEmpty(row.parentTitle, musicArtistLabel);
        } else if (itemType === 'track') {
            const artistKeys = nonEmptyString(row.grandparentRatingKey) ? [`plex:rk:${row.grandparentRatingKey}`] : [];
            musicArtistLabel = this.assignLabel('artist', row.grandparentTitle, artistKeys);
            const albumKeys = nonEmptyString(row.parentRatingKey) ? [`plex:rk:${row.parentRatingKey}`] : [];
            musicAlbumLabel = this.assignLabel('album', row.parentTitle, albumKeys);
            const trackKeys = nonEmptyString(row.ratingKey) ? [`plex:rk:${row.ratingKey}`] : [];
            titleLabel = this.assignLabel('track', row.title, trackKeys);
            if (hasKey(row, 'grandparentTitle')) out.grandparentTitle = replaceNonEmpty(row.grandparentTitle, musicArtistLabel);
            if (hasKey(row, 'parentTitle')) out.parentTitle = replaceNonEmpty(row.parentTitle, musicAlbumLabel);
        } else if (itemType === 'season') {
            const showKeys = nonEmptyString(row.parentRatingKey) ? [`plex:rk:${row.parentRatingKey}`] : [];
            const showNum = this.assignNumber('title', row.parentTitle, showKeys);
            showTitle = `Title ${showNum}`;
            slugNum = showNum;
            const seasonNum = typeof row.index === 'number' ? row.index : 1;
            titleLabel =
                typeof row.title === 'string' && /^(?:Season \d+|Specials)$/i.test(row.title)
                    ? row.title
                    : `Season ${seasonNum}`;
            if (hasKey(row, 'parentTitle')) out.parentTitle = replaceNonEmpty(row.parentTitle, showTitle);
            if (hasKey(row, 'parentSlug')) out.parentSlug = replaceNonEmpty(row.parentSlug, `title-${showNum}`);
        } else if (itemType === 'episode') {
            const showKeys = nonEmptyString(row.grandparentRatingKey) ? [`plex:rk:${row.grandparentRatingKey}`] : [];
            const showNum = this.assignNumber('title', row.grandparentTitle, showKeys);
            showTitle = `Title ${showNum}`;
            slugNum = showNum;
            const epKeys = nonEmptyString(row.ratingKey) ? [`plex:rk:${row.ratingKey}`] : [];
            titleLabel = this.assignLabel('episode', row.title, epKeys);
            if (hasKey(row, 'grandparentTitle')) out.grandparentTitle = replaceNonEmpty(row.grandparentTitle, showTitle);
            if (hasKey(row, 'parentTitle')) {
                const seasonNum = typeof row.parentIndex === 'number' ? row.parentIndex : 1;
                out.parentTitle = replaceNonEmpty(row.parentTitle, `Season ${seasonNum}`);
            }
            if (hasKey(row, 'grandparentSlug')) out.grandparentSlug = replaceNonEmpty(row.grandparentSlug, `title-${showNum}`);
        } else {
            const n = this.assignNumber('title', row.title, this.#plexGuidKeys(row, itemType));
            slugNum = n;
            titleLabel = `Title ${n}`;
            this.#rememberRaw(row.originalTitle, titleLabel);
        }

        if (hasKey(row, 'title')) out.title = replaceNonEmpty(row.title, titleLabel);
        if (hasKey(row, 'originalTitle')) out.originalTitle = replaceNonEmpty(row.originalTitle, titleLabel);
        if (hasKey(row, 'editionTitle')) out.editionTitle = replaceNonEmpty(row.editionTitle, 'Edition');
        if (hasKey(row, 'titleSort')) out.titleSort = replaceNonEmpty(row.titleSort, titleLabel.toLowerCase());
        if (hasKey(row, 'summary')) out.summary = replaceNonEmpty(row.summary, 'A summary.');
        if (hasKey(row, 'tagline')) out.tagline = replaceNonEmpty(row.tagline, '');
        if (hasKey(row, 'studio')) out.studio = replaceNonEmpty(row.studio, 'Studio');
        if (hasKey(row, 'oneLiner')) out.oneLiner = replaceNonEmpty(row.oneLiner, '');
        if (hasKey(row, 'slug')) out.slug = replaceNonEmpty(row.slug, `title-${slugNum ?? 1}`);
        if (hasKey(row, 'librarySectionTitle') && nonEmptyString(row.librarySectionTitle) && !GENERIC_SECTION_TITLE.test(row.librarySectionTitle)) {
            out.librarySectionTitle = 'Library';
        }

        if (Array.isArray(row.Chapter)) {
            out.Chapter = (row.Chapter as unknown[]).map((ch, i) =>
                isRow(ch) && hasKey(ch, 'tag') ? { ...ch, tag: replaceNonEmpty(ch.tag, `Chapter ${i + 1}`) } : ch
            );
        }
        if (isRow(row.Extras) && Array.isArray(row.Extras.Metadata)) {
            out.Extras = {
                ...row.Extras,
                Metadata: (row.Extras.Metadata as unknown[]).map(ex => (isRow(ex) ? this.#scrubPlexMetadata(ex) : ex))
            };
        }

        if (Array.isArray(row.Image)) {
            out.Image = (row.Image as unknown[]).map(img =>
                isRow(img)
                    ? {
                          ...img,
                          ...(hasKey(img, 'alt') ? { alt: replaceNonEmpty(img.alt, titleLabel) } : {}),
                          ...(hasKey(img, 'url') ? { url: replaceNonEmpty(img.url, '') } : {})
                      }
                    : img
            );
        }

        for (const personKey of ['Role', 'Director', 'Writer', 'Producer']) {
            if (Array.isArray(row[personKey])) {
                out[personKey] = (row[personKey] as unknown[]).map((p, i) =>
                    isRow(p)
                        ? {
                              ...p,
                              ...(hasKey(p, 'tag') ? { tag: replaceNonEmpty(p.tag, `Person ${i + 1}`) } : {}),
                              ...(hasKey(p, 'role') ? { role: replaceNonEmpty(p.role, `Role ${i + 1}`) } : {}),
                              ...(hasKey(p, 'thumb') ? { thumb: replaceNonEmpty(p.thumb, '') } : {}),
                              ...(hasKey(p, 'tagKey') ? { tagKey: replaceNonEmpty(p.tagKey, '') } : {}),
                              ...(hasKey(p, 'filter') ? { filter: replaceNonEmpty(p.filter, '') } : {})
                          }
                        : p
                );
            }
        }

        for (const tagKey of ['Collection', 'Label']) {
            if (Array.isArray(row[tagKey])) {
                out[tagKey] = (row[tagKey] as unknown[]).map(t =>
                    isRow(t) && hasKey(t, 'tag')
                        ? { ...t, tag: replaceNonEmpty(t.tag, this.assignLabel('collection', t.tag)) }
                        : t
                );
            }
        }

        if (Array.isArray(row.Media)) {
            out.Media = (row.Media as unknown[]).map(media => {
                if (!isRow(media) || !Array.isArray(media.Part)) return media;
                return {
                    ...media,
                    Part: (media.Part as unknown[]).map(part => {
                        if (!isRow(part)) return part;
                        const pOut: Row = { ...part };
                        if (Array.isArray(part.Stream)) {
                            pOut.Stream = this.#scrubPlexStreams(part.Stream);
                        }
                        if (!hasKey(part, 'file') || !nonEmptyString(part.file)) return pOut;
                        const ext = extractExtension(part.file) || '.mkv';
                        if (itemType === 'episode') {
                            const code =
                                extractEpisodeCode(part.file) ??
                                (typeof row.parentIndex === 'number' && typeof row.index === 'number'
                                    ? `S${pad2(row.parentIndex)}E${pad2(row.index)}`
                                    : 'S01E01');
                            const season = /^S(\d{2,4})/i.exec(code)?.[1] ?? (typeof row.parentIndex === 'number' ? pad2(row.parentIndex) : '01');
                            const show = showTitle ?? this.assignLabel('title', SYNTHETIC_TV_PATH_TITLE.exec(part.file)?.[1]);
                            return { ...pOut, file: `/library/tv/${show}/Season ${season}/${show} - ${code}${ext}` };
                        }
                        if (itemType === 'artist' || itemType === 'album' || itemType === 'track') {
                            const musicExt = extractExtension(part.file) || '.flac';
                            const artist = musicArtistLabel ?? 'Artist 1';
                            if (itemType === 'artist') {
                                return { ...pOut, file: `/library/music/${artist}/${artist}${musicExt}` };
                            }
                            const album = musicAlbumLabel ?? 'Album 1';
                            const track = itemType === 'track' ? titleLabel : 'Track 1';
                            return { ...pOut, file: `/library/music/${artist}/${album}/01 - ${track}${musicExt}` };
                        }
                        const pathYear = extractYearFromPath(part.file);
                        const metaYear = typeof row.year === 'number' && row.year > 0 ? row.year : undefined;
                        const effectiveYear = pathYear ?? metaYear;
                        const yearSuffix = effectiveYear === undefined ? '' : ` (${effectiveYear})`;
                        return { ...pOut, file: `/library/movies/${titleLabel}${yearSuffix}/${titleLabel}${yearSuffix}${ext}` };
                    })
                };
            });
        }

        return out;
    }

    #scrubPlexStreams(streams: unknown[]): unknown[] {
        return streams.map((stream, i) => {
            if (!isRow(stream)) return stream;
            const out: Row = { ...stream };
            const label = `Stream ${i + 1}`;
            if (hasKey(stream, 'title')) out.title = replaceNonEmpty(stream.title, label);
            if (hasKey(stream, 'extendedDisplayTitle')) out.extendedDisplayTitle = replaceNonEmpty(stream.extendedDisplayTitle, label);
            if (hasKey(stream, 'displayTitle')) out.displayTitle = replaceNonEmpty(stream.displayTitle, label);
            return out;
        });
    }

    /* ------------------------------------------------------------------ */
    /* Seerr                                                              */
    /* ------------------------------------------------------------------ */

    #scrubSeerr(endpoint: string, body: unknown): unknown {
        if (endpoint === 'search' || endpoint === 'discover-movies') {
            if (!isRow(body) || !Array.isArray(body.results)) return body;
            return {
                ...body,
                results: (body.results as unknown[]).map(r => (isRow(r) ? this.#scrubSeerrSearchEntry(r) : r))
            };
        }
        if (endpoint === 'movie-detail' || endpoint === 'tv-detail') {
            return isRow(body) ? this.#scrubSeerrMedia(body, endpoint === 'tv-detail' ? 'tv' : 'movie') : body;
        }
        if (endpoint === 'request' || endpoint === 'issue') {
            if (!isRow(body) || !Array.isArray(body.results)) return body;
            return {
                ...body,
                results: (body.results as unknown[]).map(r => (isRow(r) ? this.#scrubSeerrRequestWrapper(r) : r))
            };
        }
        if (endpoint === 'request-by-id') {
            return isRow(body) ? this.#scrubSeerrRequestWrapper(body) : body;
        }
        return body;
    }

    #scrubSeerrSearchEntry(row: Row): Row {
        if (row.mediaType === 'person') {
            const out: Row = {
                ...row,
                ...(hasKey(row, 'name') ? { name: replaceNonEmpty(row.name, 'Person 1') } : {}),
                ...(hasKey(row, 'profilePath') ? { profilePath: replaceNonEmpty(row.profilePath, '') } : {})
            };
            if (Array.isArray(row.knownFor)) {
                out.knownFor = (row.knownFor as unknown[]).map(k => (isRow(k) ? this.#scrubSeerrMedia(k) : k));
            }
            return out;
        }
        return this.#scrubSeerrMedia(row);
    }

    #scrubSeerrMediaInfo(info: Row): Row {
        const mediaType = info.mediaType === 'tv' ? 'series' : 'movie';
        const keys = typeof info.tmdbId === 'number' && info.tmdbId > 0 ? [`tmdb:${mediaType}:${info.tmdbId}`] : [];
        const out: Row = { ...info };
        const n =
            hasKey(info, 'externalServiceSlug') || hasKey(info, 'externalServiceSlug4k')
                ? this.assignNumber('title', info.externalServiceSlug ?? info.externalServiceSlug4k, keys)
                : undefined;
        if (n !== undefined) {
            if (hasKey(info, 'externalServiceSlug')) out.externalServiceSlug = replaceNonEmpty(info.externalServiceSlug, `title-${n}`);
            if (hasKey(info, 'externalServiceSlug4k')) out.externalServiceSlug4k = replaceNonEmpty(info.externalServiceSlug4k, `title-${n}`);
        }
        for (const urlKey of ['serviceUrl', 'serviceUrl4k', 'mediaUrl', 'mediaUrl4k']) {
            if (hasKey(info, urlKey)) out[urlKey] = replaceNonEmpty(info[urlKey], ANONYMOUS_URL);
        }
        return out;
    }

    #scrubSeerrRequestWrapper(row: Row): Row {
        const out: Row = { ...row };
        if (isRow(row.media)) out.media = this.#scrubSeerrMediaInfo(row.media);
        if (hasKey(row, 'rootFolder')) {
            const mediaType = isRow(row.media) && row.media.mediaType === 'tv' ? 'tv' : 'movies';
            out.rootFolder = replaceNonEmpty(row.rootFolder, `/media/${mediaType}`);
        }
        if (Array.isArray(row.comments)) {
            out.comments = (row.comments as unknown[]).map((c, i) =>
                isRow(c) && hasKey(c, 'message') ? { ...c, message: replaceNonEmpty(c.message, `Comment ${i + 1}`) } : c
            );
        }
        return out;
    }

    #scrubSeerrPersonArray(people: unknown): unknown {
        return mapArray(people, (p, i) => {
            if (!isRow(p)) return p;
            return {
                ...p,
                ...(hasKey(p, 'name') ? { name: replaceNonEmpty(p.name, `Person ${i + 1}`) } : {}),
                ...(hasKey(p, 'original_name') ? { original_name: replaceNonEmpty(p.original_name, `Person ${i + 1}`) } : {}),
                ...(hasKey(p, 'character') ? { character: replaceNonEmpty(p.character, `Character ${i + 1}`) } : {}),
                ...(hasKey(p, 'profilePath') ? { profilePath: replaceNonEmpty(p.profilePath, '') } : {}),
                ...(hasKey(p, 'profile_path') ? { profile_path: replaceNonEmpty(p.profile_path, '') } : {})
            };
        });
    }

    #scrubSeerrMedia(row: Row, forcedType?: 'movie' | 'tv'): Row {
        const rawType = forcedType ?? (row.mediaType === 'tv' || (hasKey(row, 'name') && !hasKey(row, 'title')) ? 'tv' : 'movie');
        const kind = rawType === 'tv' ? 'series' : 'movie';
        const keys = typeof row.id === 'number' && row.id > 0 ? [`tmdb:${kind}:${row.id}`] : [];
        const rawTitle = rawType === 'tv' ? row.name : row.title;
        const n = this.assignNumber('title', rawTitle, keys);
        const label = `Title ${n}`;
        this.#rememberRaw(rawType === 'tv' ? row.originalName : row.originalTitle, label);
        const out: Row = { ...row };

        if (hasKey(row, 'title')) out.title = replaceNonEmpty(row.title, label);
        if (hasKey(row, 'originalTitle')) out.originalTitle = replaceNonEmpty(row.originalTitle, label);
        if (hasKey(row, 'name')) out.name = replaceNonEmpty(row.name, label);
        if (hasKey(row, 'originalName')) out.originalName = replaceNonEmpty(row.originalName, label);
        if (hasKey(row, 'overview')) out.overview = replaceNonEmpty(row.overview, 'A description.');
        if (hasKey(row, 'tagline')) out.tagline = replaceNonEmpty(row.tagline, '');
        if (hasKey(row, 'homepage')) out.homepage = replaceNonEmpty(row.homepage, ANONYMOUS_URL);
        if (hasKey(row, 'posterPath')) out.posterPath = replaceNonEmpty(row.posterPath, '/poster.jpg');
        if (hasKey(row, 'backdropPath')) out.backdropPath = replaceNonEmpty(row.backdropPath, '/backdrop.jpg');
        if (isRow(row.mediaInfo)) out.mediaInfo = this.#scrubSeerrMediaInfo(row.mediaInfo);

        if (Array.isArray(row.knownFor)) {
            out.knownFor = (row.knownFor as unknown[]).map(k => (isRow(k) ? this.#scrubSeerrMedia(k) : k));
        }

        if (isRow(row.externalIds)) {
            const ext: Row = { ...row.externalIds };
            for (const socialKey of ['facebookId', 'instagramId', 'twitterId', 'freebaseId', 'freebaseMid']) {
                if (hasKey(ext, socialKey)) ext[socialKey] = replaceNonEmpty(ext[socialKey], '');
            }
            out.externalIds = ext;
        }

        for (const epKey of ['lastEpisodeToAir', 'nextEpisodeToAir']) {
            if (isRow(row[epKey])) {
                const ep = row[epKey];
                const epLabel = this.assignLabel('episode', ep.name);
                out[epKey] = {
                    ...ep,
                    ...(hasKey(ep, 'name') ? { name: replaceNonEmpty(ep.name, epLabel) } : {}),
                    ...(hasKey(ep, 'overview') ? { overview: replaceNonEmpty(ep.overview, 'An episode.') } : {}),
                    ...(hasKey(ep, 'stillPath') ? { stillPath: replaceNonEmpty(ep.stillPath, '') } : {})
                };
            }
        }

        if (Array.isArray(row.seasons)) {
            out.seasons = (row.seasons as unknown[]).map((s, i) =>
                isRow(s)
                    ? {
                          ...s,
                          ...(hasKey(s, 'name') ? { name: replaceNonEmpty(s.name, `Season ${typeof s.seasonNumber === 'number' ? s.seasonNumber : i + 1}`) } : {}),
                          ...(hasKey(s, 'overview') ? { overview: replaceNonEmpty(s.overview, '') } : {}),
                          ...(hasKey(s, 'posterPath') ? { posterPath: replaceNonEmpty(s.posterPath, '') } : {})
                      }
                    : s
            );
        }

        if (isRow(row.credits)) {
            out.credits = {
                ...row.credits,
                ...(Array.isArray(row.credits.cast) ? { cast: this.#scrubSeerrPersonArray(row.credits.cast) } : {}),
                ...(Array.isArray(row.credits.crew) ? { crew: this.#scrubSeerrPersonArray(row.credits.crew) } : {})
            };
        }
        if (Array.isArray(row.createdBy)) out.createdBy = this.#scrubSeerrPersonArray(row.createdBy);
        if (Array.isArray(row.productionCompanies)) {
            out.productionCompanies = (row.productionCompanies as unknown[]).map((c, i) =>
                isRow(c)
                    ? {
                          ...c,
                          ...(hasKey(c, 'name') ? { name: replaceNonEmpty(c.name, `Studio ${i + 1}`) } : {}),
                          ...(hasKey(c, 'logoPath') ? { logoPath: replaceNonEmpty(c.logoPath, '') } : {})
                      }
                    : c
            );
        }
        if (Array.isArray(row.networks)) {
            out.networks = (row.networks as unknown[]).map((net, i) =>
                isRow(net)
                    ? {
                          ...net,
                          ...(hasKey(net, 'name') ? { name: replaceNonEmpty(net.name, `Network ${i + 1}`) } : {}),
                          ...(hasKey(net, 'logoPath') ? { logoPath: replaceNonEmpty(net.logoPath, '') } : {})
                      }
                    : net
            );
        }
        if (Array.isArray(row.relatedVideos)) {
            out.relatedVideos = (row.relatedVideos as unknown[]).map((v, i) =>
                isRow(v)
                    ? {
                          ...v,
                          ...(hasKey(v, 'name') ? { name: replaceNonEmpty(v.name, `Video ${i + 1}`) } : {}),
                          ...(hasKey(v, 'key') ? { key: replaceNonEmpty(v.key, `video-${i + 1}`) } : {}),
                          ...(hasKey(v, 'url') ? { url: replaceNonEmpty(v.url, ANONYMOUS_URL) } : {})
                      }
                    : v
            );
        }
        if (Array.isArray(row.keywords)) {
            out.keywords = (row.keywords as unknown[]).map((kw, i) =>
                isRow(kw) && hasKey(kw, 'name') ? { ...kw, name: replaceNonEmpty(kw.name, `keyword-${i + 1}`) } : kw
            );
        }

        const scrubWatchProviderEntry = (wp: unknown): unknown => {
            if (!isRow(wp) || !hasKey(wp, 'link') || !nonEmptyString(wp.link)) return wp;
            const rewritten = wp.link.replace(/(themoviedb\.org\/(?:movie|tv)\/\d+)-[^/?#]+/i, `$1-title-${n}`);
            return { ...wp, link: rewritten };
        };
        if (Array.isArray(row.watchProviders)) {
            out.watchProviders = (row.watchProviders as unknown[]).map(scrubWatchProviderEntry);
        } else if (isRow(row.watchProviders)) {
            const wpObj = row.watchProviders;
            out.watchProviders = Object.fromEntries(
                Object.entries(wpObj).map(([k, v]) => {
                    if (k === 'results' && isRow(v)) {
                        return [
                            k,
                            Object.fromEntries(
                                Object.entries(v).map(([locale, entry]) => [locale, scrubWatchProviderEntry(entry)])
                            )
                        ];
                    }
                    return [k, scrubWatchProviderEntry(v)];
                })
            );
        }

        for (const colKey of ['collection', 'belongsToCollection']) {
            if (isRow(row[colKey])) {
                const col = row[colKey];
                const colKeys = typeof col.id === 'number' && col.id > 0 ? [`tmdb:collection:${col.id}`] : [];
                const colName = this.assignLabel('collection', col.name, colKeys);
                out[colKey] = {
                    ...col,
                    ...(hasKey(col, 'name') ? { name: replaceNonEmpty(col.name, colName) } : {}),
                    ...(hasKey(col, 'overview') ? { overview: replaceNonEmpty(col.overview, 'A collection.') } : {}),
                    ...(hasKey(col, 'posterPath') ? { posterPath: replaceNonEmpty(col.posterPath, '/poster.jpg') } : {}),
                    ...(hasKey(col, 'backdropPath') ? { backdropPath: replaceNonEmpty(col.backdropPath, '/backdrop.jpg') } : {}),
                    ...(Array.isArray(col.parts)
                        ? { parts: (col.parts as unknown[]).map(p => (isRow(p) ? this.#scrubSeerrMedia(p, 'movie') : p)) }
                        : {})
                };
            }
        }

        return out;
    }

    /* ------------------------------------------------------------------ */
    /* Maintainerr                                                        */
    /* ------------------------------------------------------------------ */

    #maintainerrExclusionKind(row: Row): 'movie' | 'series' | undefined {
        const raw = row.type;
        if (raw === 'movie' || raw === 1) return 'movie';
        if (raw === 'show' || raw === 'series' || raw === 'season' || raw === 'episode' || raw === 2 || raw === 3 || raw === 4) {
            return 'series';
        }
        return undefined;
    }

    #scrubMaintainerr(endpoint: string, body: unknown): unknown {
        if (endpoint === 'collections') {
            return mapRows(body, row => {
                const keys = typeof row.id === 'number' && row.id > 0 ? [`maintainerr:collection:${row.id}`] : [];
                const colTitle = this.assignLabel('collection', row.title, keys);
                const out: Row = { ...row };
                if (hasKey(row, 'title')) out.title = replaceNonEmpty(row.title, colTitle);
                if (hasKey(row, 'description')) out.description = replaceNonEmpty(row.description, 'A collection.');
                if (hasKey(row, 'manualCollectionName')) out.manualCollectionName = replaceNonEmpty(row.manualCollectionName, colTitle);
                if (Array.isArray(row.media)) {
                    out.media = (row.media as unknown[]).map(m => {
                        if (!isRow(m)) return m;
                        return {
                            ...m,
                            ...(hasKey(m, 'image_path') ? { image_path: replaceNonEmpty(m.image_path, '/poster.jpg') } : {}),
                            ...(hasKey(m, 'title') ? { title: replaceNonEmpty(m.title, this.assignLabel('title', m.title)) } : {})
                        };
                    });
                }
                return out;
            });
        }

        if (endpoint === 'exclusions') {
            return mapRows(body, row => {
                if (!hasKey(row, 'title') || !nonEmptyString(row.title)) return row;
                const kind = this.#maintainerrExclusionKind(row);
                const keys =
                    kind !== undefined && typeof row.tmdbId === 'number' && row.tmdbId > 0 ? [`tmdb:${kind}:${row.tmdbId}`] : [];
                return { ...row, title: this.assignLabel('title', row.title, keys) };
            });
        }

        if (endpoint === 'collection-media' || endpoint === 'collection-media-show') {
            const mediaKind = endpoint.endsWith('-show') ? 'series' : 'movie';
            return mapRows(body, row => {
                const out: Row = { ...row };
                if (hasKey(row, 'image_path')) out.image_path = replaceNonEmpty(row.image_path, '/poster.jpg');
                if (hasKey(row, 'title') && nonEmptyString(row.title)) {
                    const keys = typeof row.tmdbId === 'number' && row.tmdbId > 0 ? [`tmdb:${mediaKind}:${row.tmdbId}`] : [];
                    out.title = this.assignLabel('title', row.title, keys);
                }
                return out;
            });
        }

        if (endpoint === 'collection-content' || endpoint === 'collection-content-show') {
            if (!isRow(body) || !Array.isArray(body.items)) return body;
            const mediaKind = endpoint.endsWith('-show') ? 'series' : 'movie';
            return {
                ...body,
                items: (body.items as unknown[]).map(item => {
                    if (!isRow(item)) return item;
                    const out: Row = { ...item };
                    if (hasKey(item, 'image_path')) out.image_path = replaceNonEmpty(item.image_path, '/poster.jpg');
                    if (isRow(item.mediaData)) {
                        const md = item.mediaData;
                        const keys: string[] = [];
                        if (typeof item.tmdbId === 'number' && item.tmdbId > 0) keys.push(`tmdb:${mediaKind}:${item.tmdbId}`);
                        if (typeof item.id === 'number' && item.id > 0) keys.push(`maintainerr:item:${item.id}`);
                        const title = this.assignLabel('title', md.title, keys);
                        const scrubbedMd: Row = {
                            ...md,
                            ...(hasKey(md, 'title') ? { title: replaceNonEmpty(md.title, title) } : {}),
                            ...(hasKey(md, 'summary') ? { summary: replaceNonEmpty(md.summary, 'A summary.') } : {}),
                            ...(hasKey(md, 'path') ? { path: replaceNonEmpty(md.path, `/media/library/${title}`) } : {}),
                            ...(hasKey(md, 'thumb') ? { thumb: replaceNonEmpty(md.thumb, '') } : {})
                        };
                        if (Array.isArray(md.actors)) {
                            scrubbedMd.actors = (md.actors as unknown[]).map((a, i) =>
                                isRow(a)
                                    ? {
                                          ...a,
                                          ...(hasKey(a, 'name') ? { name: replaceNonEmpty(a.name, `Person ${i + 1}`) } : {}),
                                          ...(hasKey(a, 'role') ? { role: replaceNonEmpty(a.role, `Role ${i + 1}`) } : {}),
                                          ...(hasKey(a, 'thumb') ? { thumb: replaceNonEmpty(a.thumb, '') } : {})
                                      }
                                    : a
                            );
                        }
                        if (isRow(md.library) && hasKey(md.library, 'title')) {
                            scrubbedMd.library = { ...md.library, title: replaceNonEmpty(md.library.title, 'Library') };
                        }
                        out.mediaData = scrubbedMd;
                    }
                    return out;
                })
            };
        }

        if (endpoint === 'collection-logs') {
            if (!isRow(body) || !Array.isArray(body.items)) return body;
            return {
                ...body,
                items: (body.items as unknown[]).map(item => {
                    if (!isRow(item) || !nonEmptyString(item.message)) return item;
                    // Preserve Maintainerr's fixed English verbs (`Added "X"`, `Successfully handled "X"`,
                    // `Removed "X"`, `Added a specific exclusion for "X"`) that the adapter parses,
                    // while also scrubbing any repeated title outside the quotes.
                    const open = item.message.indexOf('"');
                    const close = item.message.lastIndexOf('"');
                    if (open !== -1 && close > open) {
                        const rawTitle = item.message.slice(open + 1, close);
                        const bareTitle = rawTitle.replace(/\s*\(\d{4}\)$/, '').trim();
                        const label = this.assignLabel('title', bareTitle || rawTitle);
                        this.#rememberRaw(rawTitle, label);
                        const rawPrefix = item.message.slice(0, open);
                        const prefix = MAINTAINERR_LOG_VERBS.has(rawPrefix.trim())
                            ? rawPrefix
                            : this.scrubKnownTitlesInText(rawPrefix);
                        const suffix = this.scrubKnownTitlesInText(item.message.slice(close + 1));
                        return { ...item, message: `${prefix}"${label}"${suffix}` };
                    }
                    return { ...item, message: this.scrubKnownTitlesInText(item.message) };
                })
            };
        }

        return body;
    }

    /* ------------------------------------------------------------------ */
    /* Shelfmark                                                          */
    /* ------------------------------------------------------------------ */

    /** Rewrites magnet `dn=` display-name and `tr=` tracker announce parameters consistently across Shelfmark ID fields. */
    #scrubMagnetDisplayName(value: string): string {
        const dnScrubbed = value.replace(
            /([?&]dn=)([^&]+)|((?:%3F|%26)dn%3D)((?:(?!%26)[^&])+)/gi,
            (_full, plainLead?: string, plainDn?: string, encLead?: string, encDn?: string) => {
                const lead = plainLead ?? encLead ?? '';
                const rawDn = (plainDn ?? encDn ?? '').trim();
                if (/^Title(?:\.|%20|\+|_)([1-9]\d*)$/i.test(rawDn)) return `${lead}${rawDn}`;
                const decoded = decodeURIComponentSafe(rawDn.replace(/\+/g, ' '));
                const key = normalizeText(decoded);
                let n = this.#magnetNames.get(key);
                if (n === undefined) {
                    n = this.assignNumber('title', decoded);
                    this.#magnetNames.set(key, n);
                }
                return `${lead}Title.${n}`;
            }
        );
        return dnScrubbed
            .replace(/([?&]tr=)[^&\s]+/gi, '$1https%3A%2F%2Ftracker.example.test%2Fannounce')
            .replace(/((?:%3F|%26)tr%3D)(?:(?!%26)[^&\s])+/gi, '$1https%253A%252F%252Ftracker.example.test%252Fannounce');
    }

    #scrubShelfmark(endpoint: string, body: unknown): unknown {
        if (endpoint === 'status') {
            return this.#scrubShelfmarkBuckets(body);
        }
        if (endpoint === 'activity-snapshot') {
            if (!isRow(body)) return body;
            const out: Row = { ...body };
            if (isRow(body.status)) out.status = this.#scrubShelfmarkBuckets(body.status);
            if (Array.isArray(body.dismissed)) {
                out.dismissed = (body.dismissed as unknown[]).map(row => (isRow(row) ? this.#scrubShelfmarkHistoryRow(row) : row));
            }
            if (Array.isArray(body.requests)) {
                out.requests = (body.requests as unknown[]).map(row => (isRow(row) ? this.#scrubShelfmarkRequestRow(row) : row));
            }
            return out;
        }
        if (endpoint === 'activity-history') {
            return mapRows(body, row => this.#scrubShelfmarkHistoryRow(row));
        }
        if (endpoint === 'metadata-search') {
            if (!isRow(body) || !Array.isArray(body.books)) return body;
            return {
                ...body,
                ...(hasKey(body, 'query') ? { query: replaceNonEmpty(body.query, 'title') } : {}),
                books: (body.books as unknown[]).map(book => {
                    if (!isRow(book)) return book;
                    const keys =
                        nonEmptyString(book.provider) && nonEmptyString(book.provider_id)
                            ? [`shelfmark:book:${book.provider}:${book.provider_id}`]
                            : [];
                    const title = this.assignLabel('title', book.title, keys);
                    const out: Row = {
                        ...book,
                        ...(hasKey(book, 'title') ? { title: replaceNonEmpty(book.title, title) } : {}),
                        ...(hasKey(book, 'subtitle') ? { subtitle: replaceNonEmpty(book.subtitle, '') } : {}),
                        ...(hasKey(book, 'publisher') ? { publisher: replaceNonEmpty(book.publisher, 'Publisher') } : {}),
                        ...(hasKey(book, 'series_name')
                            ? { series_name: replaceNonEmpty(book.series_name, this.assignLabel('collection', book.series_name)) }
                            : {})
                    };
                    if (hasKey(book, 'author')) out.author = replaceNonEmpty(book.author, this.assignLabel('author', book.author));
                    if (Array.isArray(book.authors)) {
                        out.authors = (book.authors as unknown[]).map(a =>
                            nonEmptyString(a) ? this.assignLabel('author', a) : a
                        );
                    }
                    return out;
                })
            };
        }
        if (endpoint === 'releases') {
            if (!isRow(body) || !Array.isArray(body.releases)) return body;
            return {
                ...body,
                releases: (body.releases as unknown[]).map(rel => {
                    if (!isRow(rel)) return rel;
                    const keys = nonEmptyString(rel.source_id) ? [`shelfmark:release:${rel.source_id}`] : [];
                    const title = this.assignLabel('title', rel.title, keys);
                    const out: Row = {
                        ...rel,
                        ...(hasKey(rel, 'source_id') && nonEmptyString(rel.source_id)
                            ? { source_id: this.#scrubMagnetDisplayName(rel.source_id) }
                            : {}),
                        ...(hasKey(rel, 'title') ? { title: replaceNonEmpty(rel.title, title) } : {}),
                        ...(hasKey(rel, 'publisher') ? { publisher: replaceNonEmpty(rel.publisher, 'Publisher') } : {})
                    };
                    if (hasKey(rel, 'author')) out.author = replaceNonEmpty(rel.author, this.assignLabel('author', rel.author));
                    if (Array.isArray(rel.authors)) {
                        out.authors = (rel.authors as unknown[]).map(a =>
                            nonEmptyString(a) ? this.assignLabel('author', a) : a
                        );
                    }
                    return out;
                })
            };
        }
        return body;
    }

    #scrubShelfmarkHistoryRow(row: Row): Row {
        const out: Row = { ...row };
        for (const idKey of ['id', 'item_key', 'source_id']) {
            if (hasKey(row, idKey) && nonEmptyString(row[idKey])) {
                out[idKey] = this.#scrubMagnetDisplayName(row[idKey]);
            }
        }
        if (hasKey(row, 'title')) out.title = replaceNonEmpty(row.title, this.assignLabel('title', row.title));
        if (hasKey(row, 'author')) out.author = replaceNonEmpty(row.author, this.assignLabel('author', row.author));
        if (isRow(row.snapshot) && isRow(row.snapshot.download)) {
            out.snapshot = { ...row.snapshot, download: this.#scrubShelfmarkTask(row.snapshot.download) };
        }
        return out;
    }

    #scrubShelfmarkRequestRow(row: Row): Row {
        const out: Row = { ...row };
        if (hasKey(row, 'title')) out.title = replaceNonEmpty(row.title, this.assignLabel('title', row.title));
        if (hasKey(row, 'author')) out.author = replaceNonEmpty(row.author, this.assignLabel('author', row.author));
        if (isRow(row.book_data)) {
            const book = row.book_data;
            out.book_data = {
                ...book,
                ...(hasKey(book, 'title') ? { title: replaceNonEmpty(book.title, this.assignLabel('title', book.title)) } : {}),
                ...(hasKey(book, 'author') ? { author: replaceNonEmpty(book.author, this.assignLabel('author', book.author)) } : {}),
                ...(Array.isArray(book.authors)
                    ? { authors: (book.authors as unknown[]).map(a => (nonEmptyString(a) ? this.assignLabel('author', a) : a)) }
                    : {})
            };
        }
        if (isRow(row.release_data)) {
            const rel = row.release_data;
            out.release_data = {
                ...rel,
                ...(hasKey(rel, 'source_id') && nonEmptyString(rel.source_id) ? { source_id: this.#scrubMagnetDisplayName(rel.source_id) } : {}),
                ...(hasKey(rel, 'title') ? { title: replaceNonEmpty(rel.title, this.assignLabel('title', rel.title)) } : {}),
                ...(hasKey(rel, 'author') ? { author: replaceNonEmpty(rel.author, this.assignLabel('author', rel.author)) } : {})
            };
        }
        return out;
    }

    #scrubShelfmarkBuckets(body: unknown): unknown {
        if (!isRow(body)) return body;
        return Object.fromEntries(
            Object.entries(body).map(([bucket, tasks]) => [
                bucket,
                isRow(tasks)
                    ? Object.fromEntries(
                          Object.entries(tasks).map(([taskId, task]) => [
                              this.#scrubMagnetDisplayName(taskId),
                              isRow(task) ? this.#scrubShelfmarkTask(task) : task
                          ])
                      )
                    : tasks
            ])
        );
    }

    #scrubShelfmarkTask(task: Row): Row {
        const cleanId = nonEmptyString(task.id) ? this.#scrubMagnetDisplayName(task.id) : undefined;
        const keys = cleanId !== undefined ? [`shelfmark:task:${cleanId}`] : [];
        const out: Row = { ...task };
        if (cleanId !== undefined) out.id = cleanId;
        if (hasKey(task, 'title') && nonEmptyString(task.title)) {
            out.title = this.assignLabel('title', task.title, keys);
        }
        if (hasKey(task, 'author') && nonEmptyString(task.author)) {
            out.author = this.assignLabel('author', task.author);
        }
        if (Array.isArray(task.authors)) {
            out.authors = (task.authors as unknown[]).map(a => (nonEmptyString(a) ? this.assignLabel('author', a) : a));
        }
        if (hasKey(task, 'status_message') && nonEmptyString(task.status_message)) {
            out.status_message = this.#scrubDiagnosticText(task.status_message);
        }
        return out;
    }

    /* ------------------------------------------------------------------ */
    /* SuggestArr                                                         */
    /* ------------------------------------------------------------------ */

    #scrubSuggestarr(endpoint: string, body: unknown): unknown {
        if (endpoint === 'run' || endpoint === 'runs') {
            const scrubRun = (row: Row): Row => {
                const out: Row = { ...row };
                if (hasKey(row, 'error_message') && nonEmptyString(row.error_message)) {
                    out.error_message = this.#scrubDiagnosticText(row.error_message);
                }
                for (const listKey of ['deliveries', 'items', 'requests']) {
                    if (Array.isArray(row[listKey])) {
                        out[listKey] = (row[listKey] as unknown[]).map(entry =>
                            isRow(entry) ? this.#scrubSuggestarrMediaRow(entry) : entry
                        );
                    }
                }
                return out;
            };
            if (isRow(body) && Array.isArray(body.data)) {
                return { ...body, data: (body.data as unknown[]).map(r => (isRow(r) ? scrubRun(r) : r)) };
            }
            if (isRow(body) && isRow(body.data)) {
                return { ...body, data: scrubRun(body.data) };
            }
            return body;
        }
        if (endpoint !== 'requests' && endpoint !== 'suggestions') return body;
        if (!isRow(body) || !Array.isArray(body.data)) return body;
        return {
            ...body,
            data: (body.data as unknown[]).map(row => (isRow(row) ? this.#scrubSuggestarrMediaRow(row) : row))
        };
    }

    #scrubSuggestarrMediaRow(row: Row): Row {
        const mediaKind = row.media_type === 'tv' ? 'series' : 'movie';
        const keys = typeof row.tmdb_id === 'number' && row.tmdb_id > 0 ? [`tmdb:${mediaKind}:${row.tmdb_id}`] : [];
        const title = this.assignLabel('title', row.title, keys);
        const out: Row = {
            ...row,
            ...(hasKey(row, 'title') ? { title: replaceNonEmpty(row.title, title) } : {}),
            ...(hasKey(row, 'overview') ? { overview: replaceNonEmpty(row.overview, 'A description.') } : {})
        };
        if (hasKey(row, 'source_title') && nonEmptyString(row.source_title)) {
            const srcKeys =
                typeof row.source_media_id === 'string' && row.source_media_id !== ''
                    ? [`tmdb:${mediaKind}:${row.source_media_id}`]
                    : [];
            out.source_title = this.assignLabel('title', row.source_title, srcKeys);
        }
        if (isRow(row.metadata)) {
            const md = row.metadata;
            out.metadata = {
                ...md,
                ...(hasKey(md, 'title') ? { title: replaceNonEmpty(md.title, title) } : {}),
                ...(hasKey(md, 'overview') ? { overview: replaceNonEmpty(md.overview, 'A description.') } : {}),
                ...(hasKey(md, 'poster_path') ? { poster_path: replaceNonEmpty(md.poster_path, '/poster.jpg') } : {}),
                ...(hasKey(md, 'backdrop_path') ? { backdrop_path: replaceNonEmpty(md.backdrop_path, '/backdrop.jpg') } : {})
            };
        }
        return out;
    }

    /* ------------------------------------------------------------------ */
    /* SABnzbd & Prowlarr                                                 */
    /* ------------------------------------------------------------------ */

    #scrubSabnzbdWarningText(text: string): string {
        return this.#scrubDiagnosticText(text);
    }

    #scrubSabnzbd(endpoint: string, body: unknown): unknown {
        if (endpoint === 'queue' && isRow(body) && isRow(body.queue) && Array.isArray(body.queue.slots)) {
            return {
                ...body,
                queue: {
                    ...body.queue,
                    slots: (body.queue.slots as unknown[]).map(slot => {
                        if (!isRow(slot)) return slot;
                        const keys = nonEmptyString(slot.nzo_id) ? [`sabnzbd:slot:${slot.nzo_id}`] : [];
                        const rawName = slot.filename ?? slot.nzb_name;
                        const n = this.assignNumber('title', rawName, keys);
                        const code = extractSeasonOrEpisodeCode(rawName);
                        const release =
                            code === undefined
                                ? `Title.${n}.1080p.WEB-DL.x264-GROUP`
                                : `Title.${n}.${code}.1080p.WEB-DL.x264-GROUP`;
                        this.#rememberRaw(slot.filename, release);
                        this.#rememberRaw(slot.nzb_name, `${release}.nzb`);
                        return {
                            ...slot,
                            ...(hasKey(slot, 'filename') ? { filename: replaceNonEmpty(slot.filename, release) } : {}),
                            ...(hasKey(slot, 'nzb_name') ? { nzb_name: replaceNonEmpty(slot.nzb_name, `${release}.nzb`) } : {})
                        };
                    })
                }
            };
        }
        if (endpoint === 'warnings' && isRow(body) && Array.isArray(body.warnings)) {
            return {
                ...body,
                warnings: (body.warnings as unknown[]).map(entry => {
                    if (typeof entry === 'string') return this.#scrubSabnzbdWarningText(entry);
                    if (isRow(entry) && typeof entry.text === 'string') {
                        return { ...entry, text: this.#scrubSabnzbdWarningText(entry.text) };
                    }
                    return entry;
                })
            };
        }
        return body;
    }

    #scrubProwlarr(endpoint: string, body: unknown): unknown {
        if (endpoint !== 'search') return body;
        return mapRows(body, row => {
            const n = this.assignNumber('title', row.title);
            const code = extractSeasonOrEpisodeCode(row.title);
            const release =
                code === undefined ? `Title.${n}.1080p.WEB-DL.x264-GROUP` : `Title.${n}.${code}.1080p.WEB-DL.x264-GROUP`;
            const fileExt = extractExtension(row.fileName) || (row.protocol === 'torrent' ? '.torrent' : '.nzb');
            const out: Row = { ...row };
            if (hasKey(row, 'title')) out.title = replaceNonEmpty(row.title, release);
            if (hasKey(row, 'sortTitle')) out.sortTitle = replaceNonEmpty(row.sortTitle, `title ${n}`);
            if (hasKey(row, 'fileName')) out.fileName = replaceNonEmpty(row.fileName, `${release}${fileExt}`);
            if (hasKey(row, 'guid') && typeof row.guid === 'string' && /^https?:\/\/|^magnet:/i.test(row.guid)) {
                out.guid = this.#syntheticGuid(row.guid);
            }
            for (const urlKey of ['infoUrl', 'downloadUrl', 'commentUrl', 'magnetUrl']) {
                if (hasKey(row, urlKey) && typeof row[urlKey] === 'string' && /^https?:\/\/|^magnet:/i.test(row[urlKey])) {
                    out[urlKey] = ANONYMOUS_URL;
                }
            }
            return out;
        });
    }

    /* ------------------------------------------------------------------ */
    /* Defensive handlers for services with existing anonymisers          */
    /* ------------------------------------------------------------------ */

    #scrubQbittorrent(endpoint: string, body: unknown): unknown {
        const scrubTorrent = (row: Row): Row => {
            if (typeof row.name === 'string' && ALREADY_GENERIC_RELEASE.test(row.name)) {
                const safePath = `/downloads/${row.name}`;
                const alreadySafePath = (v: unknown): boolean =>
                    typeof v !== 'string' || v === '' || v === '/downloads' || v.startsWith('/downloads/Release.Name') || v.startsWith('/downloads/Title.');
                return {
                    ...row,
                    ...(hasKey(row, 'content_path') && !alreadySafePath(row.content_path) ? { content_path: safePath } : {}),
                    ...(hasKey(row, 'root_path') && !alreadySafePath(row.root_path) ? { root_path: safePath } : {}),
                    ...(hasKey(row, 'save_path') && !alreadySafePath(row.save_path) ? { save_path: '/downloads' } : {}),
                    ...(hasKey(row, 'download_path') && !alreadySafePath(row.download_path) ? { download_path: '/downloads' } : {}),
                    ...(hasKey(row, 'comment') && nonEmptyString(row.comment) ? { comment: '' } : {})
                };
            }
            const n = this.assignNumber('title', row.name);
            const release = `Title.${n}.1080p.WEB-DL.x264-GROUP`;
            return {
                ...row,
                ...(hasKey(row, 'name') ? { name: replaceNonEmpty(row.name, release) } : {}),
                ...(hasKey(row, 'content_path') ? { content_path: replaceNonEmpty(row.content_path, `/downloads/${release}`) } : {}),
                ...(hasKey(row, 'root_path') ? { root_path: replaceNonEmpty(row.root_path, `/downloads/${release}`) } : {}),
                ...(hasKey(row, 'save_path') ? { save_path: replaceNonEmpty(row.save_path, '/downloads') } : {}),
                ...(hasKey(row, 'download_path') ? { download_path: replaceNonEmpty(row.download_path, '/downloads') } : {}),
                ...(hasKey(row, 'comment') ? { comment: replaceNonEmpty(row.comment, '') } : {})
            };
        };
        if (endpoint === 'torrents-info') {
            return mapRows(body, scrubTorrent);
        }
        if (endpoint === 'maindata' && isRow(body) && isRow(body.torrents)) {
            return {
                ...body,
                torrents: Object.fromEntries(
                    Object.entries(body.torrents).map(([hash, item]) => [hash, isRow(item) ? scrubTorrent(item) : item])
                )
            };
        }
        return body;
    }

    #scrubDeluge(endpoint: string, body: unknown): unknown {
        if (endpoint !== 'torrents-status' && endpoint !== 'torrents-status-session-paused') return body;
        if (!isRow(body) || !isRow(body.result)) return body;
        const alreadySafeDir = (v: unknown): boolean => typeof v !== 'string' || v === '' || v === '/downloads';
        return {
            ...body,
            result: Object.fromEntries(
                Object.entries(body.result).map(([hash, item]) => {
                    if (!isRow(item)) return [hash, item];
                    if (typeof item.name === 'string' && ALREADY_GENERIC_RELEASE.test(item.name)) {
                        return [
                            hash,
                            {
                                ...item,
                                ...(hasKey(item, 'save_path') && !alreadySafeDir(item.save_path) ? { save_path: '/downloads' } : {}),
                                ...(hasKey(item, 'download_location') && !alreadySafeDir(item.download_location) ? { download_location: '/downloads' } : {}),
                                ...(hasKey(item, 'move_completed_path') && !alreadySafeDir(item.move_completed_path) ? { move_completed_path: '/downloads' } : {}),
                                ...(hasKey(item, 'comment') && nonEmptyString(item.comment) ? { comment: '' } : {})
                            }
                        ];
                    }
                    const n = this.assignNumber('title', item.name);
                    return [
                        hash,
                        {
                            ...item,
                            ...(hasKey(item, 'name') ? { name: replaceNonEmpty(item.name, `Title.${n}.1080p.WEB-DL.x264-GROUP`) } : {}),
                            ...(hasKey(item, 'save_path') ? { save_path: replaceNonEmpty(item.save_path, '/downloads') } : {}),
                            ...(hasKey(item, 'download_location') ? { download_location: replaceNonEmpty(item.download_location, '/downloads') } : {}),
                            ...(hasKey(item, 'move_completed_path') ? { move_completed_path: replaceNonEmpty(item.move_completed_path, '/downloads') } : {}),
                            ...(hasKey(item, 'comment') ? { comment: replaceNonEmpty(item.comment, '') } : {})
                        }
                    ];
                })
            )
        };
    }

    #scrubNzbget(endpoint: string, body: unknown): unknown {
        if (endpoint !== 'queue' && endpoint !== 'history') return body;
        const scrubRow = (row: Row): Row => {
            if (typeof row.NZBName === 'string' && ALREADY_NZBGET_ITEM.test(row.NZBName)) return row;
            const n = this.assignNumber('title', row.NZBName ?? row.Name ?? row.NZBNicename);
            const release = `Title.${n}.1080p.WEB-DL.x264-GROUP`;
            const out: Row = { ...row };
            for (const key of ['NZBName', 'NZBNicename', 'Name']) {
                if (hasKey(row, key)) out[key] = replaceNonEmpty(row[key], release);
            }
            if (hasKey(row, 'NZBFilename')) out.NZBFilename = replaceNonEmpty(row.NZBFilename, `${release}.nzb`);
            for (const dirKey of ['DestDir', 'FinalDir', 'TempDir', 'Directory']) {
                if (hasKey(row, dirKey)) out[dirKey] = replaceNonEmpty(row[dirKey], `/media/nzbget/Title ${n}`);
            }
            if (hasKey(row, 'DupeKey')) out.DupeKey = replaceNonEmpty(row.DupeKey, `title-${n}`);
            return out;
        };
        if (Array.isArray(body)) return mapRows(body, scrubRow);
        if (isRow(body) && Array.isArray(body.result)) {
            return { ...body, result: (body.result as unknown[]).map(r => (isRow(r) ? scrubRow(r) : r)) };
        }
        return body;
    }

    #scrubGrimmory(endpoint: string, body: unknown): unknown {
        const bookEndpoints = new Set([
            'app-books-page',
            'app-books-search',
            'app-books-read',
            'book',
            'book-read',
            'bookdrop-files-pending',
            'metadata-prospective'
        ]);
        if (!bookEndpoints.has(endpoint)) return body;
        const scrubNode = (node: unknown): unknown => {
            if (Array.isArray(node)) return node.map(scrubNode);
            if (!isRow(node)) return node;
            const keys = typeof node.id === 'number' && node.id > 0 ? [`grimmory:book:${node.id}`] : [];
            const rawTitle = hasKey(node, 'title') && nonEmptyString(node.title) ? node.title : undefined;
            const title =
                rawTitle === undefined
                    ? undefined
                    : ALREADY_GRIMMORY_BOOK.test(rawTitle)
                      ? rawTitle
                      : this.assignLabel('title', rawTitle, keys);
            const out: Row = {};
            for (const [k, v] of Object.entries(node)) {
                if (k === 'title' && title !== undefined) out[k] = title;
                else if ((k === 'fileName' || k === 'primaryFileName' || k === 'filePath') && nonEmptyString(v)) {
                    if (/^(?:\/media\/books\/)?(?:Example Book \d+|Title [1-9]\d*)\.[a-z0-9]{2,5}$/i.test(v)) {
                        out[k] = v;
                    } else {
                        const label = title ?? this.assignLabel('title', v, keys);
                        const ext = extractExtension(v) || '.epub';
                        out[k] = `${label}${ext}`;
                    }
                } else if (k === 'seriesName' && nonEmptyString(v)) {
                    out[k] = this.assignLabel('collection', v);
                } else if (k === 'authors' && Array.isArray(v)) {
                    out[k] = (v as unknown[]).map(a => {
                        if (nonEmptyString(a)) return ALREADY_GRIMMORY_AUTHOR.test(a) ? a : this.assignLabel('author', a);
                        if (isRow(a) && hasKey(a, 'name') && nonEmptyString(a.name)) {
                            return ALREADY_GRIMMORY_AUTHOR.test(a.name)
                                ? a
                                : { ...a, name: this.assignLabel('author', a.name) };
                        }
                        return a;
                    });
                } else {
                    out[k] = scrubNode(v);
                }
            }
            return out;
        };
        return scrubNode(body);
    }

    #scrubReclaimerr(endpoint: string, body: unknown): unknown {
        if (endpoint !== 'candidates' && endpoint !== 'protections' && endpoint !== 'events') return body;
        if (!isRow(body) || !Array.isArray(body.items)) return body;
        const scrubRow = (row: Row): Row => {
            const out: Row = { ...row };
            if (hasKey(row, 'title') && nonEmptyString(row.title) && !ALREADY_RECLAIMERR_TITLE.test(row.title)) {
                const kind = row.media_type === 'series' ? 'series' : 'movie';
                const keys = typeof row.tmdb_id === 'number' && row.tmdb_id > 0 ? [`tmdb:${kind}:${row.tmdb_id}`] : [];
                const suffix = /\sS\d{2}(?:E\d{2})?$/.exec(row.title)?.[0] ?? '';
                const bare = suffix === '' ? row.title : row.title.slice(0, -suffix.length);
                out.title = `${this.assignLabel('title', bare, keys)}${suffix}`;
            }
            for (const nested of ['candidate', 'protection', 'payload']) {
                if (isRow(row[nested])) out[nested] = scrubRow(row[nested]);
            }
            return out;
        };
        return { ...body, items: (body.items as unknown[]).map(item => (isRow(item) ? scrubRow(item) : item)) };
    }

    #scrubCleanuparr(endpoint: string, body: unknown): unknown {
        if (endpoint !== 'events' && endpoint !== 'strikes' && endpoint !== 'manualevents') return body;
        if (!isRow(body) || !Array.isArray(body.items)) return body;
        return {
            ...body,
            items: (body.items as unknown[]).map(item => {
                if (!isRow(item)) return item;
                const out: Row = { ...item };
                if (hasKey(item, 'title') && nonEmptyString(item.title) && !ALREADY_CLEANUPARR_TITLE.test(item.title)) {
                    out.title = `Title.${this.assignNumber('title', item.title)}.1080p.WEB-DL.x264-GROUP`;
                }
                if (hasKey(item, 'itemTitle') && nonEmptyString(item.itemTitle) && !ALREADY_CLEANUPARR_TITLE.test(item.itemTitle)) {
                    out.itemTitle = `Title.${this.assignNumber('title', item.itemTitle)}.1080p.WEB-DL.x264-GROUP`;
                }
                if (hasKey(item, 'message') && nonEmptyString(item.message) && item.message !== 'Example event message') {
                    out.message = this.#scrubDiagnosticText(item.message);
                }
                return out;
            })
        };
    }
}

const decodeURIComponentSafe = (value: string): string => {
    try {
        return decodeURIComponent(value.replace(/\+/g, ' '));
    } catch {
        return value;
    }
};

export function createTitleScrubber(): TitleScrubber {
    return new TitleScrubber();
}

export function scrubCapturedTitles(
    service: ServiceId,
    endpoint: string,
    body: unknown,
    scrubber: TitleScrubber = createTitleScrubber()
): unknown {
    return scrubber.scrub(service, endpoint, body);
}

export function scrubWebhookTitles(
    service: 'radarr' | 'sonarr' | 'lidarr',
    body: unknown,
    scrubber: TitleScrubber = createTitleScrubber(),
    rawBody?: unknown
): unknown {
    return scrubber.scrubWebhook(service, body, rawBody);
}
