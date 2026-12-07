import { isIP } from 'node:net';
import { instanceId } from '../config/instances.ts';
import { instantOf } from '../core/instant.ts';
import type { ConfigByService, ServiceId } from '../config/schema.ts';
import { queryParamKey } from '../core/auth.ts';
import { SHORT_READ_TTL_MS, cached } from '../core/cache.ts';
import { ServiceError } from '../core/errors.ts';
import { ServiceHttp } from '../core/http.ts';
import { FENCE_MAX_LENGTH, fenceText, stripDangerous } from '../core/fence.ts';
import { scrubUrls } from '../core/pastedUrl.ts';
import {
    diagnoseConnection,
    RESUME_HELD_QUEUE,
    sabWaits,
    withHold,
    type ConnectionDiagnosis,
    type DiskSpace,
    type DiskSpaceCapable,
    type HealthCheck,
    type HealthCheckCapable,
    type HistoryCapable,
    type HistoryEntry,
    type NzbAddCapable,
    type NzbSource,
    type PauseCapable,
    type PauseState,
    type QueueCapable,
    type QueueHold,
    type QueueItem,
    type QueueRemoveCapable,
    type RemoveQueueOptions,
    type RetryCapable,
    type RetryMethod,
    type RetryOutcome,
    type RetryTarget,
    type SabArticleWindowStats,
    type SabClientServersResult,
    type SabClientSettingsRead,
    type SabServerConfig,
    type SabServerStats,
    type SabSettingChange,
    type ServiceAdapter,
    type SpeedLimit,
    type SpeedLimitCapable
} from './types.ts';

/**
 * Hand-written: SABnzbd's API is query-parameter driven and publishes no
 * OpenAPI document. The key travels in the URL, which is why ServiceHttp never
 * puts a full URL into an error message.
 */
type RawVersion = { version?: string };
type RawQueue = {
    queue?: {
        diskspace1?: string;
        diskspacetotal1?: string;
        diskspace2?: string;
        diskspacetotal2?: string;
        status?: string;
        /** Queue-wide. Also set while SABnzbd waits for post-processing to end,
         *  with its "Pause Downloading During Post-Processing" switch on, and a
         *  resume does not end that wait (`Downloader.resume`). */
        paused?: boolean;
        /** The cap in bytes/s, as a string. `speedlimit` beside it is a
         *  percentage: see `setSpeedLimit`. */
        speedlimit_abs?: string;
        slots?: RawSlot[];
    };
};
type RawHistory = { history?: { slots?: RawHistorySlot[] } };
/**
 * `get_config` for one keyword: `{ config: { misc: { pause_on_post_processing: 0 } } }`. `OptionBool`
 * stores 0 or 1 before SABnzbd 4.4.0, and a bool from it on (`bool_conv`), so the switch reads 1 or true.
 */
type RawWaitSwitch = { config?: { misc?: { pause_on_post_processing?: unknown } } };
/** SABnzbd 4.x and 5.x send objects; `time` is unix seconds. */
type RawWarning = { type?: unknown; text?: unknown; time?: unknown; origin?: unknown };
type RawWarnings = { warnings?: unknown };
type RawHistorySlot = {
    nzo_id?: string;
    name?: string;
    status?: string;
    fail_message?: string;
    stage_log?: unknown;
    /** Unix seconds. */
    completed?: number;
    /** The job SABnzbd's post-processor is working on now (`pp_active`), which sets the wait as it starts. */
    loaded?: boolean;
};

type RawSlot = {
    nzo_id?: string;
    filename?: string;
    status?: string;
    mb?: string;
    mbleft?: string;
    timeleft?: string;
    /** `Force` downloads through a manual pause of the queue (`NzbQueue`),
     *  though not through the wait for post-processing, and the *arrs read it
     *  as paused only when it is paused itself (`Sabnzbd`). */
    priority?: string;
    /** 3.0.0 and later list flags such as `ENCRYPTED` here, beside a plain
     *  `filename`; 2.x prefixed the filename instead (`ENCRYPTED / name`). */
    labels?: string[];
};

/** A slot reads Queued: under the queue's `paused` flag, a pause by hand (`sabWaiting`). */
const anyQueued = (queue: RawQueue['queue']): boolean => (queue?.slots ?? []).some(s => (s.status ?? '').toLowerCase() === 'queued');

/**
 * Whether the queue's `paused` flag is the wait for post-processing, which a
 * resume does not end (`Downloader`), rather than a manual pause, which it
 * does. Under a manual pause a slot shows its job's own status (`build_queue`):
 * Queued for one waiting its turn, and Downloading for a Force job, which
 * downloads through the pause (`NzbQueue`), and for one forced during a pause,
 * which keeps that status after its priority drops (`set_priority`). During the
 * wait alone no slot reads Queued, every one not paused, fetching, grabbing or
 * checking reads Downloading or Propagating, and nothing downloads, Force
 * included (`Downloader.run`). So the wait is read from such a slot not at
 * Force priority, with none reading Queued, and then holds every slot; the
 * remedies built on it still say to resume the queue if it stays paused.
 * Where no slot shows it, `#waitOn` reads the switch and the history instead.
 */
const sabWaiting = (queue: RawQueue['queue']): boolean => {
    if (queue?.paused !== true) return false;
    const status = (slot: RawSlot): string => (slot.status ?? '').toLowerCase();
    return !anyQueued(queue) && (queue.slots ?? []).some(s => s.priority !== 'Force' && ['downloading', 'propagating'].includes(status(s)));
};

/**
 * Whether the queue reads paused and its slots leave the wait unknown where it
 * would change the answer for `slots`: no slot shows the wait, and either none
 * reads Queued or one of `slots` is at Force, which the wait holds and a pause
 * by hand does not.
 */
const waitUnknown = (queue: RawQueue['queue'], slots: readonly RawSlot[]): boolean =>
    queue?.paused === true && !sabWaiting(queue) && (!anyQueued(queue) || slots.some(s => s.priority === 'Force'));

/** Whether the history shows SABnzbd's post-processor working on a download (`loaded`), as `#waitOn` reads it. */
const inPostProcessing = (history: RawHistory): boolean => (history.history?.slots ?? []).some(s => s.loaded === true);

/** What else holds a SABnzbd job: its paused queue, or its wait for post-processing. */
type SabHold = Extract<QueueHold, 'queue' | 'postProcessing'>;

/**
 * What holds each slot while the queue's `paused` flag is set (`sabWaiting`).
 * `waitOn` is the wait as `#waitOn` read it where the slots cannot tell: then
 * it holds a Force slot, and every slot when none reads Queued; with one that
 * does, a pause by hand holds the rest too.
 */
const sabHolds = (queue: RawQueue['queue'], waitOn = false): ((slot: RawSlot) => SabHold | undefined) => {
    if (queue?.paused !== true) return () => undefined;
    if (sabWaiting(queue)) return () => 'postProcessing';
    const byHand = anyQueued(queue);
    return slot => {
        if (waitOn && (slot.priority === 'Force' || !byHand)) return 'postProcessing';
        return slot.priority === 'Force' ? undefined : 'queue';
    };
};

/** For an encrypted job that is not paused itself: there is nothing to unlock, and this is what, if anything, holds it. */
function notPausedRemedy(heldBy: SabHold | undefined): string {
    const nothing = 'It is not paused itself, so there is nothing to unlock';
    if (heldBy === 'postProcessing') return `${nothing}; ${sabWaits('SABnzbd')}, so the job starts once that ends; ${RESUME_HELD_QUEUE}`;
    if (heldBy === 'queue') return `${nothing}, but SABnzbd's whole queue is paused, so it waits there: ${RESUME_HELD_QUEUE}`;
    return 'It is already running in SABnzbd, so there is nothing to unlock. Check its progress with get_queue.';
}

const BYTES_PER_MB = 1024 ** 2;

const megabytesToBytes = (value: string | undefined): number | undefined => {
    if (value === undefined) return undefined;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.round(parsed * BYTES_PER_MB) : undefined;
};

const SAB_TIMELEFT = /^(?:(\d+):)?(\d+):(\d+):(\d+)$/;

/**
 * SABnzbd's timeleft is "H:MM:SS", or "D:HH:MM:SS" once more than 24h remain.
 * "0:00:00" is its placeholder for paused, stalled or zero-speed slots, so it
 * means no estimate rather than done.
 */
export function parseSabTimeleft(value: string | undefined): number | undefined {
    const parts = value === undefined ? null : SAB_TIMELEFT.exec(value.trim());
    if (parts === null) return undefined;
    const seconds = Number(parts[1] ?? 0) * 86_400 + Number(parts[2]) * 3600 + Number(parts[3]) * 60 + Number(parts[4]);
    return seconds > 0 ? seconds : undefined;
}

const BYTES_PER_GB = 1024 ** 3;

/**
 * SABnzbd reports disk space as gigabytes in a string: confirmed against a
 * live 5.0.4, which returned `"4711.95"`. A silent NaN here would surface as
 * "0 bytes free" in get_stack_health, which reads as a crisis rather than a bug.
 */
const gigabytesToBytes = (value: string | undefined): number | undefined => {
    if (value === undefined) return undefined;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.round(parsed * BYTES_PER_GB) : undefined;
};

/** How long a retry or unlock is watched for proof SABnzbd acted: 20 × 250 ms. */
const RETRY_POLL_MS = 250;
const RETRY_POLLS = 20;

const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/** The 2.x display form, where the label was baked into the queue name. */
const ENCRYPTED_PREFIX = 'ENCRYPTED / ';

/**
 * Whether SABnzbd flagged the slot as encrypted. Since 3.0.0 `build_queue`
 * sets `filename` to the plain `final_name` and the flag lives in `labels`;
 * the prefix check covers 2.x.
 *
 * The label is `T("ENCRYPTED")`, translated into SABnzbd's UI language, so
 * on a non-English SABnzbd it is not recognised here. `findRetryTarget`
 * refuses such a paused slot rather than guessing.
 */
const isEncrypted = (slot: RawSlot): boolean =>
    (slot.labels ?? []).some(l => l.toUpperCase() === 'ENCRYPTED') || (slot.filename ?? '').startsWith(ENCRYPTED_PREFIX);

/** The job's real name, which is what a rename has to send back unchanged. */
const plainName = (filename: string | undefined): string =>
    (filename ?? '').startsWith(ENCRYPTED_PREFIX) ? (filename ?? '').slice(ENCRYPTED_PREFIX.length) : (filename ?? '');

/** Queue statuses SABnzbd shows while post-processing rather than downloading. */
const PROCESSING_STATUSES = new Set(['verifying', 'repairing', 'extracting', 'moving', 'running']);


/**
 * How far back a warning still counts as failing. `mode=warnings` is a log
 * kept until restart or until someone clears it, not a current state: a live
 * capture held week-old "connection refused" rows for a provider that had long
 * since recovered. A day keeps what is plausibly still true.
 */
const WARNING_WINDOW_MS = 24 * 60 * 60 * 1000;

const MISSING_REMEDY =
    'Take a current id from get_history or get_queue. If Radarr or Sonarr grabbed it, its "Remove Failed" setting (Settings → Download Clients) deletes failed downloads from SABnzbd; turn it off to keep them retryable.';

/** `action_on_unwanted_extensions` as SABnzbd stores it. */
const UNWANTED_ACTIONS = ['off', 'pause', 'abort'] as const;

/** The only keywords this adapter reads or writes through `get_config` and `set_config`, all in `misc`. */
const SETTING_KEYWORDS = [
    'fail_hopeless_jobs',
    'pre_check',
    'unwanted_extensions',
    'unwanted_extensions_mode',
    'action_on_unwanted_extensions',
    'cleanup_list',
    'history_retention_option',
    'history_retention_number'
] as const;

type SettingKeyword = (typeof SETTING_KEYWORDS)[number];

const WRITABLE_KEYWORDS: ReadonlySet<string> = new Set<SettingKeyword>(SETTING_KEYWORDS.filter(k => k !== 'unwanted_extensions_mode'));

/** `OptionBool` reads 0 or 1 before 4.4.0 and a bool after. */
const boolSetting = (value: unknown): boolean | null => {
    if (typeof value === 'boolean') return value;
    if (value === 0 || value === 1 || value === '0' || value === '1') return Number(value) === 1;
    return null;
};

const numberSetting = (value: unknown): number | null => {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value !== 'string' || value.trim() === '') return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
};

/** `OptionList` is a JSON list, or a comma-separated string on older builds. */
const listSetting = (value: unknown): string[] | null => {
    if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string' && v !== '');
    if (typeof value === 'string') return value.split(',').map(v => v.trim()).filter(v => v !== '');
    return null;
};

/** The value `set_config` takes for one setting. */
const settingValue = (keyword: string, value: unknown): string => {
    if (Array.isArray(value)) return value.join(',');
    if (keyword === 'action_on_unwanted_extensions') return String(UNWANTED_ACTIONS.indexOf(value as (typeof UNWANTED_ACTIONS)[number]));
    if (typeof value === 'boolean') return value ? '1' : '0';
    return String(value);
};

const sameSetting = (keyword: string, sent: unknown, read: unknown): boolean => {
    if (Array.isArray(sent)) return (listSetting(read) ?? []).join(',') === sent.join(',');
    if (typeof sent === 'boolean') return boolSetting(read) === sent;
    if (keyword === 'action_on_unwanted_extensions') return numberSetting(read) === UNWANTED_ACTIONS.indexOf(sent as (typeof UNWANTED_ACTIONS)[number]);
    return String(read) === String(sent);
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const nonNegativeNumber = (value: unknown): number | null => {
    const parsed = numberSetting(value);
    return parsed !== null && parsed >= 0 ? parsed : null;
};

const DAY_MS = 86_400_000;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const PLAIN_HOSTNAME = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.?$/;
const PLAIN_QUOTA = /^\d+(?:\.\d+)?(?:[ \t]*(?:[KMGTPE]i?B?|B))?$/i;
const ALLOWED_STAGE_NAMES = new Set(['download', 'servers']);
const MAX_DOWNLOAD_LOG_LINES = 50;
/** Per-slot fenced JSON byte cap for `downloadLog` (further bounded across the page in `get_history`). */
const MAX_DOWNLOAD_LOG_SLOT_BYTES = 4_096;

function isValidServerHost(value: string): boolean {
    if (isIP(value) !== 0 || PLAIN_HOSTNAME.test(value)) return true;
    const bracketed = /^\[([^\]]+)\](?::(\d{1,5}))?$/.exec(value);
    if (bracketed !== null) {
        const port = bracketed[2] === undefined ? 1 : Number(bracketed[2]);
        return isIP(bracketed[1]!) === 6 && port >= 1 && port <= 65535;
    }
    const hostPort = /^([^:]+):(\d{1,5})$/.exec(value);
    if (hostPort !== null) {
        const port = Number(hostPort[2]);
        return (isIP(hostPort[1]!) === 4 || PLAIN_HOSTNAME.test(hostPort[1]!)) && port >= 1 && port <= 65535;
    }
    return false;
}

const parseIsoDateUtcMs = (key: string): number | null => {
    const match = ISO_DATE.exec(key);
    if (match === null) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const date = new Date(0);
    date.setUTCFullYear(year, month - 1, day);
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
    return date.getTime();
};

const formatIsoDateUtc = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

const hasValidDateEntry = (map: unknown, key: string): boolean =>
    isRecord(map) && Object.hasOwn(map, key) && nonNegativeNumber(map[key]) !== null;

/**
 * Sums a SABnzbd `YYYY-MM-DD -> count` article map into total, 30-day and
 * 7-day counters anchored on `endDateMs` (so every window spans exactly 7 or
 * 30 calendar dates) and multi-year daily maps never enter model context.
 */
function aggregateArticleCounters(raw: unknown, endDateMs: number): SabArticleWindowStats | undefined {
    if (!isRecord(raw)) return undefined;
    const entries = Object.entries(raw);
    if (entries.length === 0) return { total: 0, last_30_days: 0, last_7_days: 0 };

    const cutoff30 = endDateMs - 29 * DAY_MS;
    const cutoff7 = endDateMs - 6 * DAY_MS;

    let total = 0;
    let last30 = 0;
    let last7 = 0;
    let sawValid = false;

    for (const [key, value] of entries) {
        const dateMs = parseIsoDateUtcMs(key);
        if (dateMs === null) continue;
        const count = nonNegativeNumber(value);
        if (count === null) continue;
        sawValid = true;
        total += count;
        if (dateMs <= endDateMs) {
            if (dateMs >= cutoff30) last30 += count;
            if (dateMs >= cutoff7) last7 += count;
        }
    }

    return sawValid ? { total, last_30_days: last30, last_7_days: last7 } : undefined;
}

/**
 * Resolves one shared `endDateMs` anchor for an entire `mode=server_stats`
 * response so every provider on one SABnzbd instance shares the exact same
 * 7-day and 30-day calendar windows.
 *
 * SABnzbd initializes new daily bins for active (enabled) servers using its
 * local date. We inspect enabled servers' recent bins in order `tomorrow` UTC
 * (east-of-UTC hosts), `today` UTC, then `yesterday` UTC (west-of-UTC hosts
 * just after UTC midnight), falling back to `today` UTC when no enabled server
 * has a recent bin so disabled providers cannot pull the window backward.
 */
function resolveStatsEndDateMs(
    statsMap: Record<string, unknown>,
    enabledNames: ReadonlySet<string>,
    nowMs: number
): number {
    const now = new Date(nowMs);
    const todayUtcMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    if (enabledNames.size === 0) return todayUtcMs;

    const tomorrowUtcMs = todayUtcMs + DAY_MS;
    const yesterdayUtcMs = todayUtcMs - DAY_MS;
    const tomorrowKey = formatIsoDateUtc(tomorrowUtcMs);
    const todayKey = formatIsoDateUtc(todayUtcMs);
    const yesterdayKey = formatIsoDateUtc(yesterdayUtcMs);

    const hasDate = (dateKey: string): boolean => {
        for (const name of enabledNames) {
            if (!Object.hasOwn(statsMap, name)) continue;
            const raw = statsMap[name];
            if (!isRecord(raw)) continue;
            const rawFailed = raw.articles_failed !== undefined ? raw.articles_failed : raw.articles_success;
            if (
                hasValidDateEntry(raw.daily, dateKey) ||
                hasValidDateEntry(raw.articles_tried, dateKey) ||
                hasValidDateEntry(rawFailed, dateKey)
            ) {
                return true;
            }
        }
        return false;
    };

    if (hasDate(tomorrowKey)) return tomorrowUtcMs;
    if (hasDate(todayKey)) return todayUtcMs;
    if (hasDate(yesterdayKey)) return yesterdayUtcMs;
    return todayUtcMs;
}

/**
 * Summarizes one server's `mode=server_stats` entry.
 *
 * SABnzbd API quirk: before 5.2.0, `mode=server_stats` reported **failed**
 * article counts under the misnamed key `articles_success` (fixed in 5.2.0 by
 * renaming the key to `articles_failed`). Both upstream spellings are read as
 * failure counts, and `articles_success` is derived as `tried - failed` over
 * the exact same windows.
 */
function summarizeServerStats(raw: unknown, endDateMs: number): SabServerStats | undefined {
    if (!isRecord(raw)) return undefined;
    const total = nonNegativeNumber(raw.total);
    const month = nonNegativeNumber(raw.month);
    const week = nonNegativeNumber(raw.week);
    const day = nonNegativeNumber(raw.day);
    const rawFailed = raw.articles_failed !== undefined ? raw.articles_failed : raw.articles_success;

    const articles_tried = aggregateArticleCounters(raw.articles_tried, endDateMs);
    const articles_failed = aggregateArticleCounters(rawFailed, endDateMs);
    const articles_success =
        articles_tried !== undefined && articles_failed !== undefined
            ? {
                  total: Math.max(0, articles_tried.total - articles_failed.total),
                  last_30_days: Math.max(0, articles_tried.last_30_days - articles_failed.last_30_days),
                  last_7_days: Math.max(0, articles_tried.last_7_days - articles_failed.last_7_days)
              }
            : undefined;

    if (
        total === null &&
        month === null &&
        week === null &&
        day === null &&
        articles_tried === undefined &&
        articles_failed === undefined
    ) {
        return undefined;
    }
    return {
        total,
        month,
        week,
        day,
        ...(articles_tried === undefined ? {} : { articles_tried }),
        ...(articles_success === undefined ? {} : { articles_success }),
        ...(articles_failed === undefined ? {} : { articles_failed })
    };
}

/**
 * Strictly validates a Usenet server host. Accepts a plain hostname/IP
 * (optionally with `:port`), a bare `scheme://authority` (with optional single
 * trailing `/`, rejecting raw `?`, `#`, or path segments such as `/..`), or a
 * schemeless `userinfo@host` authority (rejecting path/query prefixes),
 * dropping any userinfo and returning `null` for anything else.
 */
function sanitizeServerHost(raw: unknown): string | null {
    if (typeof raw !== 'string') return null;
    const trimmed = stripDangerous(raw).trim();
    if (trimmed === '') return null;
    if (isValidServerHost(trimmed)) return trimmed;

    // Scheme-prefixed authority validated before any URL normalization so raw `?`, `#`,
    // `\`, or `/foo/..` cannot slip through.
    const schemeMatch = /^[a-z][a-z0-9+.-]*:\/\/(.*)$/i.exec(trimmed);
    if (schemeMatch !== null) {
        const rest = schemeMatch[1]!;
        if (rest.includes('?') || rest.includes('#') || rest.includes('\\')) return null;
        const authority = rest.endsWith('/') ? rest.slice(0, -1) : rest;
        if (authority === '' || authority.includes('/')) return null;
        const at = authority.lastIndexOf('@');
        const hostPart = at === -1 ? authority : authority.slice(at + 1);
        return isValidServerHost(hostPart) ? hostPart : null;
    }

    // Schemeless authority: reject query, fragment, and backslash markers outright.
    if (trimmed.includes('?') || trimmed.includes('#') || trimmed.includes('\\')) return null;
    const at = trimmed.lastIndexOf('@');
    if (at === -1) return null;
    const beforeAt = trimmed.slice(0, at);
    const afterAt = trimmed.slice(at + 1);
    if (!isValidServerHost(afterAt)) return null;
    // Allow `/` inside a password only when an explicit `user:` prefix precedes it,
    // rejecting path-like prefixes such as `evil.example/dir/@host`.
    const slash = beforeAt.indexOf('/');
    const colon = beforeAt.indexOf(':');
    if (slash !== -1 && (colon === -1 || slash < colon)) return null;
    return afterAt;
}

const LEADING_WRAPPERS = new Set(['(', '[', '<', '"', "'", '{', '`']);
const TRAILING_PUNCT = new Set([',', ';', '.', ')', ']', '}', '>', '"', "'", '`', ':', '!', '?']);
const CLOCK_TIMESTAMP = /^\d{1,2}:\d{2}(?::\d{2})?$/;
const SERVER_SIZE_DELIM = /=\s*\d+(?:\.\d+)?[ \t]*(?:[KMGTPE]i?B?|B)(?=\s*(?:,|$))/gi;
const HOST_BOUNDARY_AFTER = /^[=,;)\]}"'<>`:/?#!.]/;

function extractCandidateHost(afterAt: string): string {
    if (afterAt.startsWith('[')) {
        const ipv6 = /^\[[^\]]+\](?::\d{1,5})?/.exec(afterAt);
        return ipv6?.[0] ?? '';
    }
    const match = /^[^\s=,;)\]}"'<>({`@%/?#!]+/.exec(afterAt);
    let candidate = match?.[0] ?? '';
    while (candidate.endsWith(':')) candidate = candidate.slice(0, -1);
    // Strip sentence-ending dot after a `:port` (`news.example.test:563.`), while
    // keeping a trailing-dot DNS hostname (`news.example.test.`).
    if (candidate.includes(':') && candidate.endsWith('.')) {
        candidate = candidate.slice(0, -1);
    }
    return candidate;
}

function isDottedOrIpHost(candidateHost: string): boolean {
    return (
        candidateHost !== '' &&
        isValidServerHost(candidateHost) &&
        (candidateHost.includes('.') || candidateHost.includes(':'))
    );
}

function analyzeCredStarter(token: string, lower: string): { isStarter: boolean; openCount: number } {
    let openCount = 0;
    while (openCount < token.length && LEADING_WRAPPERS.has(token[openCount]!)) openCount += 1;
    const inner = token.slice(openCount);
    const innerLower = lower.slice(openCount);
    // Keep URLs that `scrubUrls` intentionally preserved (such as `https://sabnzbd.org/...`).
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(inner)) return { isStarter: false, openCount };
    let bareEnd = inner.length;
    while (bareEnd > 0 && TRAILING_PUNCT.has(inner[bareEnd - 1]!)) bareEnd -= 1;
    const bare = inner.slice(0, bareEnd);
    if (CLOCK_TIMESTAMP.test(bare)) return { isStarter: false, openCount };
    if (/^\[[^\]]+\](?::\d{1,5})?$/.test(bare) && isValidServerHost(bare)) return { isStarter: false, openCount };
    if (/^\d{1,3}(?:\.\d{1,3}){3}:\d{1,5}$/.test(bare) && isValidServerHost(bare)) return { isStarter: false, openCount };
    const colonIdx = innerLower.indexOf(':');
    const pct3aIdx = innerLower.indexOf('%3a');
    const hasColonCred = colonIdx !== -1 && colonIdx + 1 < innerLower.length;
    const hasPct3aCred = pct3aIdx !== -1 && pct3aIdx + 3 < innerLower.length;
    return { isStarter: hasColonCred || hasPct3aCred, openCount };
}

/**
 * True when a URL authority token is a genuine `host:port` (with optional path/query),
 * requiring a dotted hostname, IP literal, or `localhost` before `:port` so single-label
 * `user:1234/pass` prefixes are never mistaken for `host:port/path`.
 */
function isRealHostPortToken(tok: string): boolean {
    const slash = tok.indexOf('/');
    const query = tok.indexOf('?');
    const hash = tok.indexOf('#');
    let end = tok.length;
    if (slash !== -1 && slash < end) end = slash;
    if (query !== -1 && query < end) end = query;
    if (hash !== -1 && hash < end) end = hash;
    const authority = tok.slice(0, end);
    const ipv6 = /^\[([^\]]+)\]:(\d{1,5})$/.exec(authority);
    if (ipv6 !== null) {
        const port = Number(ipv6[2]);
        return isIP(ipv6[1]!) === 6 && port >= 1 && port <= 65535;
    }
    const hostPort = /^([^:]+):(\d{1,5})$/.exec(authority);
    if (hostPort === null) return false;
    const host = hostPort[1]!;
    const port = Number(hostPort[2]);
    if (port < 1 || port > 65535) return false;
    return (
        isIP(host) === 4 ||
        host.toLowerCase() === 'localhost' ||
        (host.includes('.') && PLAIN_HOSTNAME.test(host))
    );
}

/**
 * Strips space-containing userinfo from `scheme://user:my pass@<host>` (or
 * `scheme://my user:pass@<host>`) before `scrubUrls` runs, preserving `scheme://`
 * so `scrubUrls` still recognizes and redacts any URL path or query parameters
 * that follow. Strictly linear time.
 */
function stripSchemeSpacedUserinfoLine(line: string): string {
    if (!line.includes('://')) return line;
    const lineLower = line.toLowerCase();
    const chunks: string[] = [];
    let pos = 0;
    while (pos < line.length) {
        const sep = line.indexOf('://', pos);
        if (sep === -1) break;
        let schemeStart = sep;
        while (schemeStart > pos && /[A-Za-z0-9+.-]/.test(line[schemeStart - 1]!)) schemeStart -= 1;
        const precededByBoundary = schemeStart === pos || /[\s([<"'`{=,;]/.test(line[schemeStart - 1]!);
        if (schemeStart === sep || !/[A-Za-z]/.test(line[schemeStart]!) || !precededByBoundary) {
            chunks.push(line.slice(pos, sep + 3));
            pos = sep + 3;
            continue;
        }
        const authStart = sep + 3;
        let tokEnd = authStart;
        while (tokEnd < line.length && !/\s/.test(line[tokEnd]!)) tokEnd += 1;
        const firstTok = line.slice(authStart, tokEnd);
        const firstLower = lineLower.slice(authStart, tokEnd);
        if (firstTok === '' || isRealHostPortToken(firstTok)) {
            chunks.push(line.slice(pos, tokEnd));
            pos = tokEnd;
            continue;
        }
        const nextScheme = line.indexOf('://', tokEnd);
        let limit = line.length;
        if (nextScheme !== -1) {
            let nextStart = nextScheme;
            while (nextStart > tokEnd && /[A-Za-z0-9+.-]/.test(line[nextStart - 1]!)) nextStart -= 1;
            limit = nextStart > tokEnd ? nextStart : nextScheme;
        }
        // Scan `[tokEnd, limit)` once to locate the rightmost `@`/`%40` and check whether
        // this disjoint span has any bare `@` (without its own `:`) or any `:` before `@`.
        let lastAtInLimit = -1;
        let firstColonInRest = -1;
        let hasBareAtInRest = false;
        let k = tokEnd;
        while (k < limit) {
            while (k < limit && /\s/.test(line[k]!)) k += 1;
            if (k >= limit) break;
            const tStart = k;
            let tColon = -1;
            let tAt = -1;
            while (k < limit && !/\s/.test(line[k]!)) {
                const ch = line[k];
                if (ch === ':') {
                    if (tColon === -1) tColon = k;
                    if (firstColonInRest === -1) firstColonInRest = k;
                } else if (ch === '@') {
                    tAt = k;
                    lastAtInLimit = k;
                } else if (lineLower[k] === '%' && k + 2 < limit) {
                    const hex = lineLower.slice(k + 1, k + 3);
                    if (hex === '3a') {
                        if (tColon === -1) tColon = k;
                        if (firstColonInRest === -1) firstColonInRest = k;
                    } else if (hex === '40') {
                        tAt = k;
                        lastAtInLimit = k;
                    }
                }
                k += 1;
            }
            if (tAt !== -1 && (tColon === -1 || tColon > tAt) && tAt >= tStart) {
                hasBareAtInRest = true;
            }
        }
        if (lastAtInLimit === -1) {
            chunks.push(line.slice(pos, limit));
            pos = limit;
            continue;
        }
        const colonIdx = firstLower.indexOf(':');
        const pctIdx = firstLower.indexOf('%3a');
        const sepIdx =
            colonIdx !== -1 && pctIdx !== -1 ? Math.min(colonIdx, pctIdx) : Math.max(colonIdx, pctIdx);
        const firstHasPath = /[/?#]/.test(firstTok);
        const firstAt = firstTok.lastIndexOf('@');
        const firstPct = firstLower.lastIndexOf('%40');
        let firstAtEnd = -1;
        if (firstAt > firstPct && firstAt >= 0) firstAtEnd = firstAt + 1;
        else if (firstPct > firstAt && firstPct >= 0) firstAtEnd = firstPct + 3;
        // Skip only when the first token already finishes a complete `@<dotted-or-ip-host>`
        // authority AND either has a path/query or no bare `@` continuation follows.
        if (
            firstAtEnd !== -1 &&
            isDottedOrIpHost(extractCandidateHost(firstTok.slice(firstAtEnd))) &&
            (firstHasPath || !hasBareAtInRest)
        ) {
            chunks.push(line.slice(pos, tokEnd));
            pos = tokEnd;
            continue;
        }
        const beforeColon = sepIdx === -1 ? '' : firstTok.slice(0, sepIdx);
        const spacedUsernameStarter =
            sepIdx === -1 &&
            !firstHasPath &&
            !isDottedOrIpHost(firstTok) &&
            firstLower !== 'localhost' &&
            firstColonInRest !== -1 &&
            firstColonInRest < lastAtInLimit;
        if ((sepIdx === -1 && !spacedUsernameStarter) || (sepIdx !== -1 && /[/?#]/.test(beforeColon))) {
            chunks.push(line.slice(pos, tokEnd));
            pos = tokEnd;
            continue;
        }
        // Scan tokens in `[tokEnd, limit)` for the credential's `@<host>` terminator.
        let scan = tokEnd;
        let strippedEnd = -1;
        while (scan < limit) {
            while (scan < limit && /\s/.test(line[scan]!)) scan += 1;
            if (scan >= limit) break;
            const tStart = scan;
            while (scan < limit && !/\s/.test(line[scan]!)) scan += 1;
            const tText = line.slice(tStart, scan);
            const tLower = lineLower.slice(tStart, scan);
            const lastAt = tText.lastIndexOf('@');
            const lastPct = tLower.lastIndexOf('%40');
            let atEnd = -1;
            if (lastAt > lastPct && lastAt >= 0) atEnd = lastAt + 1;
            else if (lastPct > lastAt && lastPct >= 0) atEnd = lastPct + 3;
            if (atEnd === -1) continue;
            const afterAt = tText.slice(atEnd);
            const candidateHost = extractCandidateHost(afterAt);
            const remainder = afterAt.slice(candidateHost.length);
            const restHasAt = lastAtInLimit >= scan;
            const matchesHost =
                isDottedOrIpHost(candidateHost) ||
                (candidateHost !== '' &&
                    isValidServerHost(candidateHost) &&
                    (!restHasAt || HOST_BOUNDARY_AFTER.test(remainder))) ||
                (candidateHost === '' && (remainder === '' || HOST_BOUNDARY_AFTER.test(remainder)) && !restHasAt);
            if (matchesHost) {
                strippedEnd = tStart + atEnd;
                break;
            }
        }
        if (strippedEnd !== -1) {
            chunks.push(line.slice(pos, authStart));
            pos = strippedEnd;
        } else {
            chunks.push(line.slice(pos, limit));
            pos = limit;
        }
    }
    if (pos < line.length) chunks.push(line.slice(pos));
    return chunks.join('');
}

function stripSchemeSpacedUserinfo(text: string): string {
    return text.split('\n').map(stripSchemeSpacedUserinfoLine).join('\n');
}

type LineToken = {
    start: number;
    end: number;
    text: string;
    lower: string;
    atStart: number;
    atEnd: number;
    isStarter: boolean;
    openCount: number;
    hasColonBeforeAt: boolean;
};

/**
 * Strips both single-token and space-containing `user:my pass@host` (or
 * `:my pass@host` / `%3A` / `%40` / multiple colons or multiple credentials)
 * anywhere inside a single line in strict O(N) time, without crossing line
 * breaks or disturbing ordinary labels like `Provider@Home`, `Age: 142d`, or
 * clock timestamps like `12:30`.
 */
function stripLineUserinfo(line: string): string {
    if (!line.includes('@') && !line.toLowerCase().includes('%40')) return line;

    const tokens: LineToken[] = [];
    let i = 0;
    while (i < line.length) {
        while (i < line.length && /\s/.test(line[i]!)) i += 1;
        if (i >= line.length) break;
        const start = i;
        while (i < line.length && !/\s/.test(line[i]!)) i += 1;
        const text = line.slice(start, i);
        const lower = text.toLowerCase();
        const lastAt = text.lastIndexOf('@');
        const lastPct40 = lower.lastIndexOf('%40');
        let atStart = -1;
        let atEnd = -1;
        if (lastAt > lastPct40 && lastAt >= 0) {
            atStart = lastAt;
            atEnd = lastAt + 1;
        } else if (lastPct40 > lastAt && lastPct40 >= 0) {
            atStart = lastPct40;
            atEnd = lastPct40 + 3;
        }
        const { isStarter, openCount } = analyzeCredStarter(text, lower);
        const beforeAt = atStart > openCount ? lower.slice(openCount, atStart) : '';
        const hasColonBeforeAt = atStart > openCount && (beforeAt.includes(':') || beforeAt.includes('%3a'));
        tokens.push({ start, end: i, text, lower, atStart, atEnd, isStarter, openCount, hasColonBeforeAt });
    }

    // O(M) right-to-left pass: track whether a later `@` exists in the current span
    // or anywhere later on the line without its own leading `:`.
    const hasLaterAtInSpan = new Array<boolean>(tokens.length).fill(false);
    const hasAnyLaterBareAt = new Array<boolean>(tokens.length).fill(false);
    let seenAt = false;
    let seenBareAt = false;
    for (let idx = tokens.length - 1; idx >= 0; idx -= 1) {
        hasLaterAtInSpan[idx] = seenAt;
        hasAnyLaterBareAt[idx] = seenBareAt;
        const tok = tokens[idx]!;
        if (tok.atStart !== -1) {
            seenAt = true;
            if (!tok.hasColonBeforeAt) seenBareAt = true;
        } else if (tok.isStarter) {
            seenAt = false;
        }
    }

    // O(M) left-to-right pass emitting chunks without rescanning earlier prefixes.
    const chunks: string[] = [];
    let cursor = 0;
    let pendingCredStart = -1;
    for (let idx = 0; idx < tokens.length; idx += 1) {
        const tok = tokens[idx]!;
        if (tok.atStart !== -1) {
            const afterAt = tok.text.slice(tok.atEnd);
            const candidateHost = extractCandidateHost(afterAt);
            const remainder = afterAt.slice(candidateHost.length);
            const dottedOrIp = isDottedOrIpHost(candidateHost);
            const nextTok = tokens[idx + 1];
            const hasBoundaryAfter =
                remainder === ''
                    ? nextTok === undefined ||
                      nextTok.text.startsWith('(') ||
                      nextTok.text.startsWith('[') ||
                      !hasLaterAtInSpan[idx]!
                    : HOST_BOUNDARY_AFTER.test(remainder);
            const singleLabelHost = candidateHost !== '' && isValidServerHost(candidateHost) && hasBoundaryAfter;
            const emptyHostAtBoundary =
                candidateHost === '' &&
                (remainder === '' || HOST_BOUNDARY_AFTER.test(remainder)) &&
                !hasLaterAtInSpan[idx]!;

            // Check if a `,` or `;` immediately after the host starts a new credential
            // inside the same whitespace token (for example `host,user2:pw word@host2`).
            const trailingCredStart = (): number => {
                if (remainder.length <= 1 || (remainder[0] !== ',' && remainder[0] !== ';')) return -1;
                const rest = remainder.slice(1);
                const restInfo = analyzeCredStarter(rest, rest.toLowerCase());
                if (!restInfo.isStarter) return -1;
                return tok.start + tok.atEnd + candidateHost.length + 1 + restInfo.openCount;
            };

            if (pendingCredStart !== -1) {
                if (dottedOrIp || singleLabelHost || emptyHostAtBoundary) {
                    chunks.push(line.slice(cursor, pendingCredStart));
                    cursor = tok.start + tok.atEnd;
                    pendingCredStart = trailingCredStart();
                }
                continue;
            }

            // If this token itself starts a credential (`:` before `@`) and a later `@`
            // (or bare `@` continuation) exists on the line, defer stripping until the
            // final `@<host>` so internal `@` characters (including `@word.example.test`
            // or empty-host `@`) cannot split a password.
            if (
                tok.hasColonBeforeAt &&
                ((!isValidServerHost(candidateHost) && hasLaterAtInSpan[idx]!) || hasAnyLaterBareAt[idx]!)
            ) {
                pendingCredStart = tok.start + tok.openCount;
                continue;
            }

            const nextCredAfterDelim = trailingCredStart();
            if (tok.hasColonBeforeAt) {
                chunks.push(line.slice(cursor, tok.start + tok.openCount));
                cursor = tok.start + tok.atEnd;
                pendingCredStart = nextCredAfterDelim;
            } else if (nextCredAfterDelim !== -1) {
                pendingCredStart = nextCredAfterDelim;
            }
            continue;
        }

        if (pendingCredStart === -1 && tok.isStarter) {
            pendingCredStart = tok.start + tok.openCount;
        }
    }

    if (cursor < line.length) chunks.push(line.slice(cursor));
    return chunks.join('');
}

/**
 * Removes embedded `user:pass@` credentials from free text (server labels,
 * `stage_log` lines, and failure messages) line-by-line after normalizing
 * invisible/control characters, never collapsing across line breaks.
 */
function stripEmbeddedUserinfo(text: string): string {
    return stripDangerous(text)
        .split('\n')
        .map(stripLineUserinfo)
        .join('\n');
}

function scrubFreeTextCredentials(raw: string): string {
    return stripEmbeddedUserinfo(scrubUrls(stripSchemeSpacedUserinfo(stripDangerous(raw))));
}

/**
 * Scrubs URLs and embedded userinfo from a server `name` or `displayname`
 * before fencing, since SABnzbd defaults a new server's name from its host.
 */
function sanitizeServerLabel(raw: string, service: string, field: 'server.name' | 'server.displayname'): string {
    return fenceLineWithinBytes(scrubFreeTextCredentials(raw), service, field, Number.POSITIVE_INFINITY)?.fenced ?? '';
}

function sanitizeExpireDate(raw: unknown): string | null {
    if (typeof raw !== 'string') return null;
    const trimmed = stripDangerous(raw).trim();
    if (trimmed === '' || parseIsoDateUtcMs(trimmed) === null) return null;
    return trimmed;
}

function sanitizeQuota(raw: unknown): string | null {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return String(raw);
    if (typeof raw !== 'string') return null;
    const trimmed = stripDangerous(raw).trim();
    if (trimmed === '' || !PLAIN_QUOTA.test(trimmed)) return null;
    return trimmed;
}

type ProjectedServer = { lookupName: string; config: SabServerConfig };

/**
 * Projects one SABnzbd server config object strictly through the 12-field
 * non-secret allowlist. Credentials (`username`, `password`), `notes`, and any
 * unrecognised keys are never read or copied.
 */
function projectServerConfig(entry: Record<string, unknown>, fallbackName: string, service: string): ProjectedServer {
    // Preserve the exact untrimmed upstream server name for `server_stats` lookup
    // and structured output, falling back to `fallbackName` when blank.
    const lookupName =
        typeof entry.name === 'string' && entry.name.trim() !== '' ? entry.name : fallbackName;
    const rawDisplay = typeof entry.displayname === 'string' ? entry.displayname.trim() : '';
    return {
        lookupName,
        config: {
            name: lookupName === '' ? '' : sanitizeServerLabel(lookupName, service, 'server.name'),
            displayname: rawDisplay === '' ? null : sanitizeServerLabel(rawDisplay, service, 'server.displayname'),
            host: sanitizeServerHost(entry.host),
            port: numberSetting(entry.port),
            ssl: boolSetting(entry.ssl),
            enable: boolSetting(entry.enable),
            priority: numberSetting(entry.priority),
            connections: numberSetting(entry.connections),
            optional: boolSetting(entry.optional),
            retention: numberSetting(entry.retention),
            expire_date: sanitizeExpireDate(entry.expire_date),
            quota: sanitizeQuota(entry.quota)
        }
    };
}

/**
 * Recognizes complete `<server_label>=<size>` entries in SABnzbd's `Servers`
 * stage before scrubbing each label in linear time, so `=`, `,`, or `;` inside
 * an embedded password cannot split a credential across segments. Ambiguous
 * trailing fragments after the last recognized entry are dropped.
 */
function scrubServersStageLine(line: string): string {
    const entries: Array<{ leadingSpace: string; label: string; sizeSuffix: string }> = [];
    let pos = 0;
    SERVER_SIZE_DELIM.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = SERVER_SIZE_DELIM.exec(line)) !== null) {
        const rawLabel = line.slice(pos, match.index);
        const leadingSpace = /^\s*/.exec(rawLabel)?.[0] ?? '';
        entries.push({
            leadingSpace,
            label: rawLabel.slice(leadingSpace.length),
            sizeSuffix: match[0]
        });
        pos = match.index + match[0].length;
        while (pos < line.length && (line[pos] === ' ' || line[pos] === '\t')) pos += 1;
        if (pos < line.length && line[pos] === ',') pos += 1;
    }
    if (entries.length === 0) return stripLineUserinfo(line);

    // If an earlier label looks like an unterminated credential prefix (`user:pass`
    // or `user:p@ss`) and a later label carries `@`/`%40`, an embedded password may
    // have contained `=<size>, `; scrub the whole line together in O(N) time.
    let sawNonHostColon = false;
    for (const entry of entries) {
        const lower = entry.label.toLowerCase();
        if (sawNonHostColon && (entry.label.includes('@') || lower.includes('%40'))) {
            // Reconstruct only recognized entries so ambiguous trailing fragments are dropped here too.
            const recognized = entries.map(e => `${e.leadingSpace}${e.label}${e.sizeSuffix}`).join(',');
            return stripLineUserinfo(recognized);
        }
        const trimmed = entry.label.trim();
        const trimmedLower = trimmed.toLowerCase();
        const lastAt = trimmed.lastIndexOf('@');
        const lastPct = trimmedLower.lastIndexOf('%40');
        let atEnd = -1;
        if (lastAt > lastPct && lastAt >= 0) atEnd = lastAt + 1;
        else if (lastPct > lastAt && lastPct >= 0) atEnd = lastPct + 3;
        const alreadyTerminatedByDottedHost =
            atEnd !== -1 && isDottedOrIpHost(extractCandidateHost(trimmed.slice(atEnd)));
        if (
            !isValidServerHost(trimmed) &&
            !CLOCK_TIMESTAMP.test(trimmed) &&
            !alreadyTerminatedByDottedHost &&
            (trimmed.includes(':') || trimmedLower.includes('%3a'))
        ) {
            sawNonHostColon = true;
        }
    }

    return entries.map(e => `${e.leadingSpace}${stripLineUserinfo(e.label)}${e.sizeSuffix}`).join(',');
}

/** Slices without leaving a lone UTF-16 high surrogate at the end. */
function cutSurrogateSafe(value: string, length: number): string {
    const out = value.slice(0, length);
    const last = out.charCodeAt(out.length - 1);
    return last >= 0xd800 && last <= 0xdbff ? out.slice(0, -1) : out;
}

/** Exact length `fenceText` produces after `<`/`>` escaping (before truncation). */
function fenceEscapedLength(value: string): number {
    let extra = 0;
    for (let i = 0; i < value.length; i += 1) {
        const ch = value[i];
        if (ch === '<' || ch === '>') extra += 5;
    }
    return value.length + extra;
}

/**
 * Fences one untrusted line and binary-searches a surrogate-safe prefix when
 * either `fenceText`'s internal `FENCE_MAX_LENGTH` cap or `maxJsonBytes` would
 * be exceeded, so `<`/`>` escapes (`\u003c`/`\u003e`) are never cut mid-escape.
 */
function fenceLineWithinBytes(
    text: string,
    service: string,
    field: string,
    maxJsonBytes: number
): { fenced: string; jsonBytes: number; truncated: boolean } | null {
    if (text === '') return null;
    const escapedLen = fenceEscapedLength(text);
    if (escapedLen <= FENCE_MAX_LENGTH) {
        const full = fenceText(text, { service, field });
        if (full === '') return null;
        const fullBytes = Buffer.byteLength(JSON.stringify(full), 'utf8');
        if (fullBytes <= maxJsonBytes) return { fenced: full, jsonBytes: fullBytes, truncated: false };
    }

    const suffix = '…[truncated]';
    const minFenced = fenceText(suffix, { service, field });
    const minBytes = Buffer.byteLength(JSON.stringify(minFenced), 'utf8');
    if (minBytes > maxJsonBytes) return null;

    let lo = 0;
    let hi = text.length;
    let best = minFenced;
    let bestBytes = minBytes;
    while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const prefix = cutSurrogateSafe(text, mid).trimEnd();
        if (fenceEscapedLength(prefix) + suffix.length > FENCE_MAX_LENGTH) {
            hi = mid - 1;
            continue;
        }
        const candidate = fenceText(`${prefix}${suffix}`, { service, field });
        const bytes = Buffer.byteLength(JSON.stringify(candidate), 'utf8');
        if (bytes <= maxJsonBytes) {
            best = candidate;
            bestBytes = bytes;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return { fenced: best, jsonBytes: bestBytes, truncated: true };
}

/**
 * Extracts only the `Download` and `Servers` stages from SABnzbd's history
 * `stage_log`, dropping `Source` (which often holds indexer URLs with API keys)
 * and post-processing stages. Reconstructs SABnzbd's semicolon-split actions
 * and normalizes `<br>` breaks to newlines before scrubbing URLs and embedded
 * server-label userinfo, then caps both line count and fenced JSON byte budget
 * per slot (with page-level budgeting applied in `get_history`).
 */
function extractDownloadLog(stageLog: unknown, service: string): string[] | undefined {
    if (!Array.isArray(stageLog)) return undefined;
    const lines: string[] = [];
    const marker = fenceText('…[truncated]', { service, field: 'stage_log' });
    const markerBytes = Buffer.byteLength(JSON.stringify(marker), 'utf8') + 1;
    let remainingBytes = MAX_DOWNLOAD_LOG_SLOT_BYTES;
    const appendOmissionMarker = (): string[] => {
        if (lines.length === 0) return [marker];
        if (lines[lines.length - 1]!.endsWith('…[truncated]<</>>')) return lines;
        if (lines.length < MAX_DOWNLOAD_LOG_LINES && remainingBytes >= markerBytes) {
            lines.push(marker);
            return lines;
        }
        lines[lines.length - 1] = marker;
        return lines;
    };
    for (const stage of stageLog) {
        if (!isRecord(stage)) continue;
        const name = typeof stage.name === 'string' ? stage.name.trim().toLowerCase() : '';
        if (!ALLOWED_STAGE_NAMES.has(name)) continue;
        if (!Array.isArray(stage.actions)) continue;
        const rawActions = stage.actions.filter((a): a is string => typeof a === 'string');
        if (rawActions.length === 0) continue;
        const reconstructed = stripDangerous(rawActions.join(';')).replace(/<br\s*\/?>/gi, '\n');
        const preScrubbed = scrubUrls(stripSchemeSpacedUserinfo(reconstructed));
        // Keep `;` intact in `Servers` stage and scrub `Download` lines before splitting
        // on `;` so `;` inside an embedded password cannot split userinfo across parts.
        const candidateLines =
            name === 'servers'
                ? preScrubbed.split('\n').map(l => scrubServersStageLine(l.trim()))
                : stripEmbeddedUserinfo(preScrubbed)
                      .split(/[;\n]+/)
                      .map(l => l.trim());
        for (const cleaned of candidateLines) {
            if (cleaned === '') continue;
            if (lines.length >= MAX_DOWNLOAD_LOG_LINES || remainingBytes <= 0) {
                return appendOmissionMarker();
            }
            const fitted = fenceLineWithinBytes(cleaned, service, 'stage_log', remainingBytes);
            if (fitted === null) return appendOmissionMarker();
            lines.push(fitted.fenced);
            remainingBytes -= fitted.jsonBytes + 1;
            if (fitted.truncated) return lines;
        }
    }
    return lines.length > 0 ? lines : undefined;
}

export class SabnzbdAdapter
    implements
        ServiceAdapter,
        DiskSpaceCapable,
        HealthCheckCapable,
        QueueCapable,
        QueueRemoveCapable,
        PauseCapable,
        SpeedLimitCapable,
        HistoryCapable,
        RetryCapable,
        NzbAddCapable
{
    readonly type: ServiceId = 'sabnzbd';
    readonly instance: string | undefined;
    readonly id: string;
    readonly #http: ServiceHttp;
    /** SABnzbd's "Pause Downloading During Post-Processing" switch, the one setting `#waitOn` reads. */
    readonly #waitSwitch = cached(SHORT_READ_TTL_MS, () =>
        this.#read<RawWaitSwitch>('/api?mode=get_config&section=misc&keyword=pause_on_post_processing&output=json')
    );
    /** The history's first ten rows, where `#waitOn` looks for the download in post-processing; kept only when they show one. */
    readonly #waitHistory = cached(
        SHORT_READ_TTL_MS,
        () => this.#read<RawHistory>('/api?mode=history&limit=10&output=json'),
        inPostProcessing
    );

    constructor(config: ConfigByService['sabnzbd'], fetchImpl: typeof fetch = fetch) {
        this.instance = config.name;
        this.id = instanceId('sabnzbd', config.name);
        this.#http = new ServiceHttp(this.id, config, queryParamKey('apikey', config.api_key), fetchImpl);
    }

    async getVersion(): Promise<string> {
        const body = await this.#http.get<RawVersion>('/api?mode=version&output=json');
        if (!body.version) {
            throw new ServiceError('UpstreamError', this.id, 'mode=version returned no version field');
        }
        return body.version;
    }

    /**
     * SABnzbd reports up to two download volumes. Both are surfaced, because a
     * stack with an incomplete and a complete directory on different disks can
     * run out of space on either.
     */
    async getDiskSpace(): Promise<DiskSpace[]> {
        const body = await this.#read<RawQueue>('/api?mode=queue&output=json');
        // `string | undefined` rather than optional: exactOptionalPropertyTypes
        // treats "absent" and "present but undefined" as different types, and
        // these fields are always present here, sometimes holding undefined.
        const volumes: { label: string; free: string | undefined; total: string | undefined }[] = [
            { label: 'SABnzbd download', free: body.queue?.diskspace1, total: body.queue?.diskspacetotal1 },
            { label: 'SABnzbd secondary', free: body.queue?.diskspace2, total: body.queue?.diskspacetotal2 }
        ];

        return volumes.flatMap(({ label, free, total }) => {
            const freeBytes = gigabytesToBytes(free);
            if (freeBytes === undefined) return [];
            const totalBytes = gigabytesToBytes(total);
            return [
                {
                    service: this.id,
                    path: label,
                    label,
                    freeSpace: freeBytes,
                    ...(totalBytes === undefined ? {} : { totalSpace: totalBytes })
                }
            ];
        });
    }

    /**
     * SABnzbd's warnings from the last day, one row per source and severity.
     * `origin` is the code line that logged it (`newswrapper.py705`), so one
     * flaky provider fills the log with near-identical rows that differ only
     * in a connection number; the newest text stands for the rest, with a
     * count. Info rows are not failures, and the text is in SABnzbd's UI
     * language, so nothing here matches on it.
     */
    async getFailedHealthChecks(): Promise<HealthCheck[]> {
        const body = await this.#read<RawWarnings>('/api?mode=warnings&output=json');
        if (!Array.isArray(body.warnings)) {
            throw new ServiceError('UpstreamError', this.id, 'mode=warnings returned no warnings list');
        }

        const since = Date.now() - WARNING_WINDOW_MS;
        const groups = new Map<string, { type: string; origin: string; text: string; time: number; count: number }>();
        for (const raw of body.warnings as unknown[]) {
            if (typeof raw !== 'object' || raw === null) continue;
            const w = raw as RawWarning;
            const type = typeof w.type === 'string' ? w.type.toLowerCase() : '';
            if (type !== 'warning' && type !== 'error') continue;
            if (typeof w.time !== 'number' || w.time * 1000 < since) continue;
            const origin = typeof w.origin === 'string' && w.origin.length > 0 ? w.origin : 'unknown';
            const text = typeof w.text === 'string' ? w.text : '';
            const key = `${type} ${origin}`;
            const seen = groups.get(key);
            if (seen === undefined) groups.set(key, { type, origin, text, time: w.time, count: 1 });
            else {
                seen.count += 1;
                if (w.time >= seen.time) Object.assign(seen, { text, time: w.time });
            }
        }

        return [...groups.values()]
            .sort((a, b) => b.time - a.time)
            .map(g => ({
                service: this.id,
                source: this.#fence(g.origin, 'origin'),
                type: g.type,
                message:
                    this.#fence(g.text, 'text') +
                    (g.count > 1 ? ` (and ${g.count - 1} more like it in the last day)` : '')
            }));
    }

    async getQueue(): Promise<QueueItem[]> {
        const body = await this.#read<RawQueue>('/api?mode=queue&output=json');
        const slots = body.queue?.slots ?? [];
        const holdOf = slots.length === 0 ? () => undefined : await this.#holdsOf(body.queue, slots);
        return slots
            .filter((s): s is RawSlot & { nzo_id: string } => typeof s.nzo_id === 'string')
            .map(s => {
                const size = megabytesToBytes(s.mb);
                const remaining = megabytesToBytes(s.mbleft);
                const eta = parseSabTimeleft(s.timeleft);
                return {
                    service: this.id,
                    id: s.nzo_id,
                    // A queue entry's filename is the release name it came from.
                    title: fenceText(s.filename ?? '', { service: this.id, field: 'filename' }),
                    status: (s.status ?? 'unknown').toLowerCase(),
                    protocol: 'usenet',
                    ...(size === undefined ? {} : { sizeBytes: size }),
                    ...(remaining === undefined ? {} : { remainingBytes: remaining }),
                    ...(eta === undefined ? {} : { etaSeconds: eta }),
                    // Radarr, Sonarr and Lidarr take the nzo_id as their download
                    // id unchanged (`Sabnzbd`), so this ties the row to theirs.
                    downloadId: s.nzo_id,
                    ...withHold(holdOf(s))
                };
            });
    }

    /** SABnzbd has no blocklist: that lives in the *arr that queued the grab. */
    readonly supportsBlocklist = false;

    /** `*` is SABnzbd's name for its default category. */
    async nzbCategories(): Promise<string[]> {
        const body = await this.#read<{ categories?: unknown }>('/api?mode=get_cats&output=json');
        return Array.isArray(body.categories) ? body.categories.filter((c): c is string => typeof c === 'string') : [];
    }

    /**
     * Both are POSTs, so an indexer's key in the URL stays out of the query
     * string and every access log on the way. Both answer 200 with
     * `status: false` when SABnzbd refuses, so the body decides. A failed
     * request keeps its status and drops the upstream's words, which can repeat
     * the URL it was given.
     */
    async addNzb(source: NzbSource, opts: { category?: string }): Promise<{ ids: string[] }> {
        const cat = opts.category === undefined ? '' : `&cat=${encodeURIComponent(opts.category)}`;
        const remedy = 'Check the source is a valid NZB and that SABnzbd can reach it, then try again.';
        let body: { status?: boolean; nzo_ids?: unknown };
        try {
            if (source.kind === 'url') {
                body = await this.#http.postForm('/api', {
                    mode: 'addurl',
                    name: source.url,
                    output: 'json',
                    ...(opts.category === undefined ? {} : { cat: opts.category })
                });
            } else {
                const form = new FormData();
                form.set('name', new Blob([new Uint8Array(source.bytes)], { type: 'application/x-nzb' }), source.filename);
                body = await this.#http.postMultipart(`/api?mode=addfile${cat}&output=json`, form);
            }
        } catch (err) {
            if (!(err instanceof ServiceError)) throw err;
            throw new ServiceError(err.kind, this.id, `SABnzbd did not add the NZB (HTTP ${err.status ?? 'error'})`, {
                remedy: err.kind === 'AuthFailed' && err.remedy !== undefined ? err.remedy : remedy,
                ...(err.status === undefined ? {} : { status: err.status })
            });
        }
        if (body.status !== true) throw new ServiceError('UpstreamError', this.id, 'SABnzbd did not add the NZB', { remedy });
        return { ids: Array.isArray(body.nzo_ids) ? body.nzo_ids.filter((i): i is string => typeof i === 'string') : [] };
    }

    /**
     * One keyword per request, so the `misc` read never returns API keys or
     * passwords outside the allowlisted keywords.
     */
    async getClientSettings(): Promise<SabClientSettingsRead> {
        const values = await Promise.all(SETTING_KEYWORDS.map(keyword => this.#setting(keyword)));
        const of = (keyword: SettingKeyword): unknown => values[SETTING_KEYWORDS.indexOf(keyword)];
        const action = numberSetting(of('action_on_unwanted_extensions'));
        const mode = numberSetting(of('unwanted_extensions_mode'));
        const option = of('history_retention_option');
        return {
            fail_hopeless_jobs: boolSetting(of('fail_hopeless_jobs')),
            pre_check: boolSetting(of('pre_check')),
            unwanted_extensions: listSetting(of('unwanted_extensions')),
            unwanted_extensions_mode: mode === 0 ? 'blacklist' : mode === 1 ? 'whitelist' : null,
            action_on_unwanted_extensions: action === null ? null : (UNWANTED_ACTIONS[action] ?? null),
            cleanup_list: listSetting(of('cleanup_list')),
            history_retention_option: typeof option === 'string' && option !== '' ? option : null,
            history_retention_number: numberSetting(of('history_retention_number'))
        };
    }

    /**
     * Reads `mode=get_config&section=servers` and merges compact per-server
     * usage from `mode=server_stats` (joined by SABnzbd's raw server `name`).
     *
     * Security boundary: `get_config&section=servers` returns server `username`,
     * `notes`, and (masked on recent SABnzbd versions, or plaintext on older
     * builds) `password`. This method projects every entry immediately through
     * the 12-field allowlist in memory, never logs raw payloads, and drops
     * upstream body text and causes on error paths.
     */
    async getClientServers(): Promise<SabClientServersResult> {
        const [projected, statsMap] = await Promise.all([this.#readProjectedServers(), this.#readServerStatsSafe()]);
        const enabledNames = new Set(
            projected.filter(p => p.config.enable === true && p.lookupName !== '').map(p => p.lookupName)
        );
        const endDateMs = statsMap === undefined ? undefined : resolveStatsEndDateMs(statsMap, enabledNames, Date.now());
        const servers = projected.map(({ lookupName, config }) => {
            const rawStats =
                lookupName !== '' && statsMap !== undefined && Object.hasOwn(statsMap, lookupName)
                    ? statsMap[lookupName]
                    : undefined;
            const stats = endDateMs === undefined ? undefined : summarizeServerStats(rawStats, endDateMs);
            return stats === undefined ? config : { ...config, stats };
        });
        return {
            servers,
            ...(statsMap === undefined ? { statsUnavailable: true as const } : {})
        };
    }

    /**
     * Reads `mode=get_config&section=servers` and projects every entry through
     * the 12-field allowlist immediately before returning, so raw credential
     * payloads never outlive this method even while `server_stats` is in flight.
     */
    async #readProjectedServers(): Promise<ProjectedServer[]> {
        let body: unknown;
        try {
            body = await this.#http.get<unknown>('/api?mode=get_config&section=servers&output=json');
        } catch (err) {
            if (err instanceof ServiceError) {
                throw new ServiceError(
                    err.kind,
                    this.id,
                    `SABnzbd did not return server settings (${err.status === undefined ? err.kind : `HTTP ${err.status}`})`,
                    {
                        remedy:
                            err.kind === 'AuthFailed' && err.remedy !== undefined
                                ? err.remedy
                                : 'Check that SABnzbd is running and reachable, then try again.',
                        ...(err.status === undefined ? {} : { status: err.status })
                    }
                );
            }
            throw new ServiceError('UpstreamError', this.id, 'SABnzbd did not return server settings', {
                remedy: 'Check that SABnzbd is running and reachable, then try again.'
            });
        }
        if (!isRecord(body) || body.status === false) {
            throw new ServiceError('UpstreamError', this.id, 'mode=get_config&section=servers was refused', {
                remedy: 'Check the API key and that SABnzbd is running.'
            });
        }
        const config = body.config;
        if (!isRecord(config)) {
            throw new ServiceError('UpstreamError', this.id, 'mode=get_config&section=servers returned no config object');
        }
        const raw = config.servers;
        // A fresh SABnzbd with no configured servers returns `{"config": {}}`.
        if (raw === undefined) return [];
        if (Array.isArray(raw)) {
            return raw.filter(isRecord).map(entry => projectServerConfig(entry, '', this.id));
        }
        if (isRecord(raw)) {
            return Object.entries(raw)
                .filter((pair): pair is [string, Record<string, unknown>] => isRecord(pair[1]))
                .map(([key, entry]) => projectServerConfig(entry, key, this.id));
        }
        throw new ServiceError('UpstreamError', this.id, 'mode=get_config&section=servers returned no servers list');
    }

    async #readServerStatsSafe(): Promise<Record<string, unknown> | undefined> {
        try {
            const body = await this.#read<unknown>('/api?mode=server_stats&output=json');
            if (!isRecord(body) || !isRecord(body.servers)) return undefined;
            return body.servers;
        } catch {
            return undefined;
        }
    }

    async #setting(keyword: SettingKeyword): Promise<unknown> {
        const body = await this.#read<{ config?: { misc?: Record<string, unknown> } }>(
            `/api?mode=get_config&section=misc&keyword=${keyword}&output=json`
        );
        return body.config?.misc?.[keyword];
    }

    /**
     * One `set_config` per setting, each checked against what SABnzbd says it
     * stored. A failure part-way names what already changed, since nothing rolls
     * those back. When both halves of the retention change, the order keeps a
     * failure part-way from deleting more than either policy would: a policy
     * already deleting is parked on `all` while the count changes, and otherwise
     * the count goes first, so a new policy never starts on the old number. A
     * new extension list and a new action on it go the same way: the action is
     * off while the list changes, so no job meets a pairing nobody asked for.
     */
    async updateClientSettings(changes: SabSettingChange): Promise<void> {
        const applied: string[] = [];
        const earlier = (): string => (applied.length === 0 ? 'Nothing else was changed.' : `Already changed before this failed: ${[...new Set(applied)].join(', ')}.`);
        const { history_retention_option: option, history_retention_number: count, unwanted_extensions: extensions, action_on_unwanted_extensions: action, ...rest } = changes;
        const both = option !== undefined && count !== undefined;
        const deleting = both && String(await this.#setting('history_retention_option')).endsWith('-delete');
        const steps: [string, unknown][] = [
            ...Object.entries(rest),
            ...(deleting ? ([['history_retention_option', 'all']] as [string, unknown][]) : []),
            ...(count === undefined ? [] : ([['history_retention_number', count]] as [string, unknown][])),
            ...(option === undefined ? [] : ([['history_retention_option', option]] as [string, unknown][])),
            ...(extensions !== undefined && action !== undefined ? ([['action_on_unwanted_extensions', 'off']] as [string, unknown][]) : []),
            ...(extensions === undefined ? [] : ([['unwanted_extensions', extensions]] as [string, unknown][])),
            ...(action === undefined ? [] : ([['action_on_unwanted_extensions', action]] as [string, unknown][]))
        ];
        for (const [keyword, value] of steps) {
            if (!WRITABLE_KEYWORDS.has(keyword)) throw new ServiceError('PermissionDenied', this.id, `${keyword} is not a setting this server may change`);
            let body: { config?: { misc?: Record<string, unknown> } };
            try {
                body = await this.#http.getAsWrite(`/api?mode=set_config&section=misc&keyword=${keyword}&value=${encodeURIComponent(settingValue(keyword, value))}&output=json`);
            } catch (err) {
                if (!(err instanceof ServiceError)) throw err;
                throw new ServiceError(err.kind, this.id, `SABnzbd did not confirm ${keyword}: ${err.detail}`, {
                    remedy: `${keyword} may or may not have changed. ${earlier()} Read them back with get_client_settings.`
                });
            }
            const stored = body.config?.misc?.[keyword];
            if (stored === undefined || !sameSetting(keyword, value, stored)) {
                throw new ServiceError('UpstreamError', this.id, `SABnzbd did not store ${keyword}`, {
                    remedy: `${earlier()} Check the value, and read them back with get_client_settings.`
                });
            }
            applied.push(keyword);
        }
    }

    /**
     * A write over GET, because that is SABnzbd's entire API: every mode,
     * read or write, is a query parameter on `/api`. It answers
     * `{"status": true}` on success and, notably, **also 200 with
     * `{"status": false}`** for an nzo_id it does not have, so the body has to
     * be checked. Trusting the status line would report a deletion that never
     * happened.
     */
    async removeQueueItem(id: string, opts: RemoveQueueOptions): Promise<void> {
        const body = await this.#http.getAsWrite<{ status?: boolean; error?: string }>(
            `/api?mode=queue&name=delete&value=${encodeURIComponent(id)}&del_files=${opts.removeFromClient ? 1 : 0}&output=json`
        );

        if (body.status !== true) {
            throw new ServiceError('UpstreamError', this.id, `queue delete of ${id} was refused`, {
                remedy: this.#refusal(
                    body.error,
                    'SABnzbd reported no failure reason. Check the item is still in the queue. Take a current id from get_queue.'
                )
            });
        }
    }

    /**
     * The queue-wide paused flag is read directly, unless the rows show the
     * wait for post-processing (`sabWaiting`), or the switch and the history
     * do (`#waitOn`): the queue is then held by that wait, and paused by hand
     * too only where a Queued row shows that.
     *
     * With an id, the answer comes from that slot's own status, and a slot
     * that is no longer in the queue is refused, not reported as paused. The
     * same response says what else holds it.
     */
    async readPauseState(id?: string): Promise<PauseState> {
        const body = await this.#read<RawQueue>('/api?mode=queue&output=json');

        if (id === undefined) {
            const scope = 'the SABnzbd queue';
            if (sabWaiting(body.queue)) return { paused: false, scope, heldBy: 'postProcessing' };
            const paused = body.queue?.paused === true;
            // Where the rows cannot tell, and beside the pause by hand a Queued row proves, which the wait can lie behind too.
            return paused && (await this.#waitOn()) ? { paused: anyQueued(body.queue), scope, heldBy: 'postProcessing' } : { paused, scope };
        }

        const slot = (body.queue?.slots ?? []).find(s => s.nzo_id === id);
        if (slot === undefined) {
            throw new ServiceError('NotFound', this.id, `nothing in the queue has id "${id}"`, {
                remedy: 'Take a current nzo id from get_queue: ids do not survive an item leaving the queue.'
            });
        }
        return {
            paused: (slot.status ?? '').toLowerCase() === 'paused',
            scope: `queue item ${id}`,
            ...withHold((await this.#holdsOf(body.queue, [slot]))(slot))
        };
    }

    /**
     * Like every SABnzbd write, a GET, and like every SABnzbd write, a
     * failure arrives as HTTP 200 with `status: false`, so the body is what
     * says whether anything happened.
     */
    async setPaused(paused: boolean, id?: string): Promise<void> {
        const path =
            id === undefined
                ? `/api?mode=${paused ? 'pause' : 'resume'}&output=json`
                : `/api?mode=queue&name=${paused ? 'pause' : 'resume'}&value=${encodeURIComponent(id)}&output=json`;

        const body = await this.#http.getAsWrite<{ status?: boolean; error?: string }>(path);
        if (body.status !== true) {
            throw new ServiceError(
                'UpstreamError',
                this.id,
                `${paused ? 'pause' : 'resume'} was refused`,
                {
                    remedy: this.#refusal(
                        body.error,
                        'SABnzbd reported no failure reason. Check the queue is reachable. Call get_queue.'
                    )
                }
            );
        }
    }

    /**
     * `speedlimit_abs` is the cap in **bytes per second**, as a string;
     * `speedlimit` beside it is a percentage of the configured maximum, which
     * is the trap this whole capability exists around. An empty or zero
     * absolute value means no cap.
     */
    async readSpeedLimit(): Promise<SpeedLimit> {
        const body = await this.#read<RawQueue>('/api?mode=queue&output=json');
        const bytes = Number(body.queue?.speedlimit_abs ?? '');
        if (!Number.isFinite(bytes) || bytes <= 0) return { service: this.id };
        return { service: this.id, kbps: Math.round(bytes / 1024) };
    }

    /**
     * The `K` suffix is load-bearing: `value=100` sets **100 percent** of the
     * configured line speed, `value=100K` sets 100 KiB/s. `value=0` clears it.
     */
    async setSpeedLimit(kbps: number | undefined): Promise<void> {
        const value = kbps === undefined || kbps <= 0 ? '0' : `${Math.round(kbps)}K`;
        const body = await this.#http.getAsWrite<{ status?: boolean; error?: string }>(
            `/api?mode=config&name=speedlimit&value=${encodeURIComponent(value)}&output=json`
        );

        if (body.status !== true) {
            throw new ServiceError('UpstreamError', this.id, 'the speed limit was refused', {
                remedy: this.#refusal(body.error, 'SABnzbd reported no failure reason. Check it is reachable. Call get_queue.')
            });
        }
    }

    /**
     * SABnzbd's own history: what happened to a download after it left the
     * queue, one layer below the *arr history `get_history` already merges.
     * When Radarr says "grabbed" and nothing arrived, this is where the reason
     * is.
     *
     * `id` is refused rather than answered empty: SABnzbd has no idea what a
     * movie or series id is, and an empty list would read as "nothing ever
     * happened to that film".
     */
    async readHistory(opts: { id?: string; since?: string }): Promise<HistoryEntry[]> {
        if (opts.id !== undefined) {
            throw new ServiceError('NotFound', this.id, 'SABnzbd has no per-movie or per-series history', {
                remedy: 'Scope `id` to radarr or sonarr, which know what the id means. SABnzbd answers for the whole client.'
            });
        }

        const body = await this.#read<RawHistory>('/api?mode=history&limit=100&output=json');

        return (body.history?.slots ?? [])
            .filter((s): s is RawHistorySlot & { nzo_id: string } => typeof s.nzo_id === 'string')
            .flatMap(s => {
                // `completed` is unix seconds. A row that cannot be dated is
                // dropped rather than stamped with the epoch: `get_history`
                // sorts and filters by instant, so a 1970 date would quietly
                // sink to the bottom of every answer.
                if (typeof s.completed !== 'number' || !Number.isFinite(s.completed)) return [];
                const at = new Date(s.completed * 1000).toISOString();
                if (opts.since !== undefined && instantOf(at) < instantOf(opts.since)) return [];

                const status = (s.status ?? '').toLowerCase();
                const reason =
                    typeof s.fail_message === 'string' && s.fail_message !== ''
                        ? fenceLineWithinBytes(
                              scrubFreeTextCredentials(s.fail_message),
                              this.id,
                              'fail_message',
                              Number.POSITIVE_INFINITY
                          )?.fenced
                        : undefined;
                const downloadLog = status === 'failed' ? extractDownloadLog(s.stage_log, this.id) : undefined;
                return [
                    {
                        service: this.id,
                        id: s.nzo_id,
                        at,
                        event: status === 'completed' ? 'imported' : status === 'failed' ? 'failed' : 'unknown',
                        rawEvent: s.status ?? 'unknown',
                        title: fenceText(s.name ?? '', { service: this.id, field: 'name' }),
                        ...(reason === undefined ? {} : { reason }),
                        ...(downloadLog === undefined ? {} : { downloadLog })
                    }
                ];
            });
    }

    /**
     * One queue slot by id, and the queue it was read from. `nzo_ids` filters
     * server-side from 4.x on, but 3.0.0's `_api_queue_default` ignores it and
     * answers the whole queue, so the match is always made here.
     */
    async #queueSlot(id: string): Promise<{ slot: RawSlot | undefined; queue: RawQueue['queue'] }> {
        const body = await this.#read<RawQueue>(`/api?mode=queue&nzo_ids=${encodeURIComponent(id)}&output=json`);
        return { slot: (body.queue?.slots ?? []).find(s => s.nzo_id === id), queue: body.queue };
    }

    /**
     * What holds a queue slot while the queue's `paused` flag is set
     * (`sabHolds`). Telling the wait for post-processing from a pause takes
     * every slot (`sabWaiting`), and a 4.x read by id has the one, so a queue
     * that reads paused is read once more, whole, unless the read by id
     * already decides: it answered other slots too (3.x ignores `nzo_ids`),
     * or the slot reads Queued, which no slot does during the wait. A failed
     * or empty read leaves the switch and history to tell, and reads as a
     * pause by hand where they do not either (a Force job downloads through
     * one, and the remedy for any other also covers the wait, "if it stays
     * paused"), so a retry that has already landed is not reported as failed.
     */
    async #holding(slot: RawSlot, queue: RawQueue['queue']): Promise<SabHold | undefined> {
        if (queue?.paused !== true) return undefined;
        const decided = (queue.slots ?? []).length > 1 || (slot.status ?? '').toLowerCase() === 'queued';
        const whole = decided
            ? queue
            : await this.#read<RawQueue>('/api?mode=queue&output=json').then(
                  body => body.queue,
                  () => undefined
              );
        // A failed or empty read has no slots to show the wait, so `#holdsOf` reads the switch and history.
        return (await this.#holdsOf(whole ?? { paused: true, slots: [] }, [slot]))(slot);
    }

    /** What holds each of `slots` (`sabHolds`), with the wait read from the switch and history where the slots cannot tell. */
    async #holdsOf(queue: RawQueue['queue'], slots: readonly RawSlot[]): Promise<(slot: RawSlot) => SabHold | undefined> {
        return sabHolds(queue, waitUnknown(queue, slots) && (await this.#waitOn()));
    }

    /**
     * Whether SABnzbd waits for post-processing, read where its slots cannot
     * tell (`waitUnknown`), and for the whole queue beside a Queued row, which
     * the wait can hold as well: its "Pause Downloading During Post-Processing"
     * switch is on and its post-processor is working on a download, which
     * sets the wait as it starts it (`PostProcessor.run`: `pp_active`, then
     * `wait_for_postproc`, both cleared as it ends), and which the history
     * marks `loaded`. A job only queued for post-processing, as one is while
     * post-processing is paused, does not. Only that one setting is asked
     * for: `get_config` with no keyword answers every setting, the API and NZB
     * keys among them. It changes rarely, so it is shared for ten seconds, as
     * a stack health pass shares its reads. The history lists the downloads in
     * post-processing first. A read that shows one is shared the same way, so
     * for up to ten seconds after the wait ends the queue can still read as
     * held by it. A read that shows none is not kept: post-processing can
     * start at any moment, and a stale no would have pause_downloads answer
     * "already paused" for a queue the wait has just started holding, and send
     * nothing. A failed read answers no, which leaves the slots' own reading,
     * and the next call reads again.
     */
    async #waitOn(): Promise<boolean> {
        try {
            const on = (await this.#waitSwitch()).config?.misc?.pause_on_post_processing;
            if (on !== 1 && on !== true) return false;
            return inPostProcessing(await this.#waitHistory());
        } catch {
            return false;
        }
    }

    /**
     * One history slot by id. No `limit`: 3.0.0's `build_history` ignores
     * `nzo_ids`, and a limit would hide an older failure from it.
     */
    async #historySlot(id: string): Promise<RawHistorySlot | undefined> {
        const body = await this.#read<RawHistory>(`/api?mode=history&nzo_ids=${encodeURIComponent(id)}&output=json`);
        return (body.history?.slots ?? []).find(s => s.nzo_id === id);
    }

    #fence(value: string, field: string): string {
        return fenceText(value, { service: this.id, field });
    }

    /**
     * A read whose body may be a refusal: SABnzbd can answer 200 with
     * `{"status": false, "error": ...}`, which otherwise reads as an empty
     * queue, no disks or no history.
     */
    async #read<T>(path: string): Promise<T> {
        const body = await this.#http.get<T & { status?: unknown; error?: unknown }>(path);
        if (body.status === false) {
            const mode = /mode=(\w+)/.exec(path)?.[1] ?? 'read';
            throw new ServiceError('UpstreamError', this.id, `mode=${mode} was refused`, {
                remedy:
                    typeof body.error === 'string' && body.error !== ''
                        ? this.#fence(body.error, 'error')
                        : 'SABnzbd reported no failure reason. Check the API key and that SABnzbd is running.'
            });
        }
        return body;
    }

    /** A write's refusal text, fenced, or `fallback` when SABnzbd gave none. */
    #refusal(error: string | undefined, fallback: string): string {
        return error ? this.#fence(error, 'error') : fallback;
    }

    /**
     * The two things SABnzbd can do for a stuck job: re-queue a failed one
     * from history (`retry`), or give a job it paused as encrypted its
     * password (`unlock`). Anything else is refused before a write is offered.
     */
    async findRetryTarget(id: string, opts: { hasPassword: boolean }): Promise<RetryTarget> {
        const { slot: queued, queue } = await this.#queueSlot(id);
        if (queued !== undefined) {
            const base = {
                id,
                title: this.#fence(plainName(queued.filename), 'filename'),
                where: 'queue' as const,
                status: this.#fence(queued.status ?? 'unknown', 'status'),
                downloadId: id
            };
            const paused = (queued.status ?? '').toLowerCase() === 'paused';

            if (isEncrypted(queued)) {
                // The label outlives the pause: `resume()` sets `encrypted = 2`
                // and the label stays. A running job has nothing to unlock,
                // and a watch on it would "succeed" without any write landing.
                if (!paused) {
                    const remedy = notPausedRemedy(await this.#holding(queued, queue));
                    throw new ServiceError('NotFound', this.id, `download ${id} is encrypted but not paused`, { remedy });
                }
                if (!opts.hasPassword) {
                    throw new ServiceError('NotFound', this.id, `download ${id} is paused because it is encrypted`, {
                        remedy: 'Pass `password` with the archive password from the site the NZB came from; SABnzbd cannot unpack it without one.'
                    });
                }
                return { ...base, method: 'unlock' };
            }
            if (paused && opts.hasPassword) {
                // The ENCRYPTED label is translated, so a non-English SABnzbd
                // can hide it. Without it, a password would be a guess.
                throw new ServiceError('NotFound', this.id, `download ${id} is paused, but not flagged as encrypted`, {
                    remedy: "Encryption could not be confirmed: the label may be in another language on a non-English SABnzbd. If it is encrypted, set its password and resume it from SABnzbd's own UI."
                });
            }
            throw new ServiceError('NotFound', this.id, `download ${id} has not failed; it is still in the queue`, {
                remedy: 'Check its progress with get_queue. Only a failed download, or one paused as encrypted, can be retried.'
            });
        }

        const filed = await this.#historySlot(id);
        if (filed === undefined) {
            throw new ServiceError('NotFound', this.id, `nothing in the queue or history has id "${id}"`, {
                remedy: MISSING_REMEDY
            });
        }
        if (filed.status !== 'Failed') {
            throw new ServiceError('NotFound', this.id, `download ${id} did not fail; only a failed download can be retried`, {
                remedy: `SABnzbd shows it as ${this.#fence(filed.status ?? 'unknown', 'status')}. Take a failed id from get_history.`
            });
        }
        return {
            id,
            title: this.#fence(filed.name ?? '', 'name'),
            where: 'history',
            status: this.#fence(filed.status, 'status'),
            ...(filed.fail_message ? { reason: this.#fence(filed.fail_message, 'fail_message') } : {}),
            downloadId: id,
            method: 'retry'
        };
    }

    /**
     * Re-resolves the target first, so a job that changed since the preview
     * is refused rather than sent the wrong write. The password only ever
     * travels in a POST form body: SABnzbd's API reads POST fields like query
     * ones, and a URL ends up in proxy and access logs.
     */
    async runRetry(id: string, opts: { method: RetryMethod; password?: string }): Promise<RetryOutcome> {
        const target = await this.findRetryTarget(id, { hasPassword: opts.password !== undefined && opts.password !== '' });
        if (target.method !== opts.method) {
            throw new ServiceError('NotFound', this.id, `download ${id} now needs "${target.method}", not "${opts.method}"`, {
                remedy: 'It changed since the preview. Preview retry_download again.'
            });
        }
        return opts.method === 'unlock'
            ? this.#unlock(target, opts.password as string)
            : this.#retry(target, opts.password);
    }

    /**
     * `mode=retry` (3.0.0 `_api_retry` → `retry_job`) removes the history row
     * and queues the job again under a **new** nzo_id, which is what is
     * watched. The password reaches the new job only on the repair path; a
     * job that was fetched from a URL is re-fetched and gets none.
     *
     * Success is a bare `{"nzo_id": ...}`: `_api_retry` answers through
     * `report(keyword="nzo_id", data=...)`, which adds `status` only when it
     * has no data. A failure is `{"status": false, "error": ...}`. Either way
     * the watch below is the proof, not the answer.
     *
     * A refusal's `error` is dropped when a password was sent, in case
     * SABnzbd ever quotes it back.
     */
    async #retry(target: RetryTarget, password: string | undefined): Promise<RetryOutcome> {
        const body = await this.#http.postForm<{ status?: boolean; nzo_id?: string; error?: string }>('/api', {
            mode: 'retry',
            value: target.id,
            output: 'json',
            ...(password ? { password } : {})
        });

        if (body.status === false || typeof body.nzo_id !== 'string' || body.nzo_id === '') {
            const fixed = 'SABnzbd gave no new job. Check it is still in history as Failed. Take a current id from get_history.';
            throw new ServiceError('UpstreamError', this.id, `SABnzbd refused to retry ${target.id}`, {
                remedy: password || !body.error ? fixed : this.#fence(body.error, 'error')
            });
        }

        const newId = body.nzo_id;
        for (let poll = 0; poll < RETRY_POLLS; poll++) {
            if (poll > 0) await delay(RETRY_POLL_MS);
            const seen = await this.#whereNow(target, newId);
            if (seen !== undefined) return seen;
        }
        throw new ServiceError('UpstreamError', this.id, `SABnzbd accepted the retry, but the new job ${newId} never appeared`, {
            remedy: 'Check get_queue and get_history; SABnzbd may still be fetching the NZB again.'
        });
    }

    /**
     * Renames the job to its own name with the password as `value3`, which
     * 3.0.0's `change_name` hands to `set_final_name_and_scan_password`. With
     * an explicit password that skips `scan_password`, so the name is stored
     * as sent and the `{{password}}` form never enters it.
     *
     * Then a resume: `NzbObject.resume()` sets `encrypted = 2`, and the
     * assembler only checks for encryption while `encrypted == 0`, so the
     * job is not paused again, even if the password is wrong, which surfaces
     * later as an unpack failure in history.
     */
    async #unlock(target: RetryTarget, password: string): Promise<RetryOutcome> {
        // Read again for the raw name: the target only carries it fenced.
        const { slot } = await this.#queueSlot(target.id);
        if (slot === undefined) {
            throw new ServiceError('NotFound', this.id, `download ${target.id} left the queue`, { remedy: MISSING_REMEDY });
        }
        const renamed = await this.#http.postForm<{ status?: boolean }>('/api', {
            mode: 'queue',
            name: 'rename',
            value: target.id,
            value2: plainName(slot.filename),
            value3: password,
            output: 'json'
        });
        if (renamed.status !== true) {
            throw new ServiceError('UpstreamError', this.id, `SABnzbd refused to set the password on ${target.id}`, {
                remedy: 'Nothing was resumed. Check the job is still in the queue. Take a current id from get_queue.'
            });
        }

        const resumed = await this.#http.getAsWrite<{ status?: boolean; error?: string }>(
            `/api?mode=queue&name=resume&value=${encodeURIComponent(target.id)}&output=json`
        );
        if (resumed.status !== true) {
            throw new ServiceError('UpstreamError', this.id, `SABnzbd set the password but refused to resume ${target.id}`, {
                remedy: resumed.error
                    ? this.#fence(resumed.error, 'error')
                    : 'Resume it with pause_downloads, or from SABnzbd\'s own UI.'
            });
        }

        for (let poll = 0; poll < RETRY_POLLS; poll++) {
            if (poll > 0) await delay(RETRY_POLL_MS);
            const seen = await this.#whereNow(target, target.id, true);
            if (seen !== undefined) return seen;
        }
        throw new ServiceError('UpstreamError', this.id, `download ${target.id} is still paused after the resume`, {
            remedy: 'Check get_queue; if it stays paused, resume it from SABnzbd\'s own UI.'
        });
    }

    /**
     * Where `id` stands now, or `undefined` while there is no proof yet. For
     * an unlock, a slot still `Paused` is not proof.
     */
    async #whereNow(target: RetryTarget, id: string, pausedIsPending = false): Promise<RetryOutcome | undefined> {
        const { slot: queued, queue } = await this.#queueSlot(id);
        if (queued !== undefined) {
            const raw = queued.status ?? 'unknown';
            if (pausedIsPending && raw.toLowerCase() === 'paused') return undefined;
            if (PROCESSING_STATUSES.has(raw.toLowerCase())) return { target, id, state: 'processing', status: this.#fence(raw, 'status') };
            const heldBy = await this.#holding(queued, queue);
            return {
                target,
                id,
                state: 'downloading',
                status: this.#fence(raw, 'status'),
                ...withHold(heldBy),
                ...(raw.toLowerCase() === 'paused' ? { pausedItself: true as const } : {})
            };
        }

        const filed = await this.#historySlot(id);
        if (filed === undefined) return undefined;
        const raw = filed.status ?? 'unknown';
        const status = this.#fence(raw, 'status');
        // History also holds jobs still in post-processing (Extracting,
        // Repairing, Moving…). Only Completed and Failed are an end; calling
        // an unpack in progress "imported" would be wrong if it then fails.
        if (raw === 'Completed') return { target, id, state: 'finished', status, event: 'imported' };
        if (raw === 'Failed') return { target, id, state: 'finished', status, event: 'failed' };
        return { target, id, state: 'processing', status };
    }

    async testConnection(): Promise<ConnectionDiagnosis> {
        return diagnoseConnection(this.id, this.type, async () => {
            const version = await this.getVersion();
            // `mode=version` answers without a key, so a wrong one passes it.
            await this.#read<RawQueue>('/api?mode=queue&limit=1&output=json');
            return version;
        });
    }
}
