import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { INSTANCE_PARAM_DESCRIPTION, instancesOfType, resolveInstance } from './resolveInstance.ts';
import type { ServiceId } from '../config/schema.ts';
import { serviceOf } from '../config/schema.ts';
import { ServiceError } from '../core/errors.ts';
import { gather } from '../core/gather.ts';
import { newestFirst } from '../core/instant.ts';
import { logger } from '../core/logger.ts';
import { DetailSchema, LimitSchema, OffsetSchema, PagedOutputSchema, READ_ONLY, applyLimit, listText, toolInput, windowEnd, type DetailLevel, unreachableTail } from '../core/shape.ts';
import type { WebhookEvents } from '../core/webhookEvents.ts';
import { WEBHOOK_SERVICES } from '../services/arrWebhook.ts';
import { HISTORY_EVENT_TYPES, hasHistory, type HistoryEntry, type HistoryEventType, type ServiceAdapter } from '../services/types.ts';
import { readTargets, resolveTarget, serviceTarget } from './serviceTarget.ts';

/** The stored events, and whether more are being recorded. A log turned off keeps what it has. */
export type EventLog = { store: WebhookEvents; enabled: boolean };

/** Named in `degraded` when the store cannot be read. No `:`, so it costs a verdict its certainty. */
export const EVENT_LOG_SOURCE = 'event-log';

type GetHistoryResult = {
    items: HistoryEntry[];
    total: number;
    returned: number;
    offset: number;
    truncated: boolean;
    degraded: string[];
    counts: Record<string, number>;
    /** `total` is a ceiling, not a count. */
    totalIsUpperBound?: true;
    /** Present when optional failure diagnostics had to be omitted for the response budget. */
    note?: string;
};

const EventTypeSchema = z
    .enum(HISTORY_EVENT_TYPES)
    .optional()
    .describe('Only entries of this normalised type. Omit for all.');

/**
 * Every service's `since` filter compares instants, so the value has to be
 * one: `last week` would read as the epoch and keep everything.
 */
const SINCE_FORMAT = 'must be an ISO 8601 date or time, e.g. "2026-08-01" or "2026-08-01T00:00:00Z"';
const SinceSchema = z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}/, SINCE_FORMAT)
    .refine(v => Number.isFinite(Date.parse(v)), SINCE_FORMAT)
    .optional()
    .describe('ISO 8601. Only entries at or after this time.');

/**
 * `guid` and `indexerId` ride along for a future release-grab tool and are
 * not otherwise useful reading; `rawEvent` is upstream's own spelling, kept
 * for the same "inspect the raw thing" reason `service`+`id` is on
 * get_media_details. Both trimmed below `full`.
 */
/**
 * Page-level emitted UTF-8 byte caps for optional failure diagnostics across
 * both `structuredContent` and `content[0].text` (`historyLine`). Measures the
 * page's actual baseline (titles, metadata, and full MCP response envelope) and
 * allocates only the remaining room inside the 40,000-token (160,000-byte)
 * response budget, accounting for fixed per-row field overhead and the omission
 * `note`.
 */
const MAX_HISTORY_RESPONSE_HARD_BYTES = 160_000;
const MAX_HISTORY_RESPONSE_EMITTED_BYTES = 159_000;
const MAX_PAGE_DOWNLOAD_LOG_EMITTED_BYTES = 72_000;
const MAX_PAGE_FAILURE_REASON_EMITTED_BYTES = 40_000;
/** Fixed UTF-8 bytes added per row by `,"reason":` in JSON + `, ` in `historyLine`. */
const REASON_ROW_FIXED_OVERHEAD = 14;
/** Fixed UTF-8 bytes added per row by `,"downloadLog":[]` in JSON + `, download: ` in `historyLine`. */
const DOWNLOAD_LOG_ROW_FIXED_OVERHEAD = 32;

const FENCED_STAGE_LINE = /^(<<untrusted:[^>]*>>)([\s\S]*)(<<\/>>)$/;

/** Upper bound on UTF-8 bytes one fenced string contributes to both JSON representations. */
const emittedFencedLineBytes = (fenced: string): number =>
    2 * Buffer.byteLength(JSON.stringify(fenced), 'utf8') + 4;

/** Surrogate- and fence-escape-safe trim of a fenced string to fit `maxEmittedBytes`. */
function trimFencedLine(
    fenced: string,
    maxEmittedBytes: number
): { line: string; emittedBytes: number } | null {
    const fullBytes = emittedFencedLineBytes(fenced);
    if (fullBytes <= maxEmittedBytes) return { line: fenced, emittedBytes: fullBytes };
    const match = FENCED_STAGE_LINE.exec(fenced);
    if (match === null) return null;
    const open = match[1]!;
    const body = match[2]!;
    const close = match[3]!;
    const suffix = '…[truncated]';
    const minLine = `${open}${suffix}${close}`;
    const minBytes = emittedFencedLineBytes(minLine);
    if (minBytes > maxEmittedBytes) return null;

    let lo = 0;
    let hi = body.length;
    let best = minLine;
    let bestBytes = minBytes;
    while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        let cutIdx = mid;
        if (cutIdx > 0) {
            const last = body.charCodeAt(cutIdx - 1);
            if (last >= 0xd800 && last <= 0xdbff) cutIdx -= 1;
        }
        const safeSlice = body.slice(0, cutIdx).replace(/\\(?:u(?:0(?:03?)?)?)?$/, '').trimEnd();
        const candidate = `${open}${safeSlice}${suffix}${close}`;
        const bytes = emittedFencedLineBytes(candidate);
        if (bytes <= maxEmittedBytes) {
            best = candidate;
            bestBytes = bytes;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return { line: best, emittedBytes: bestBytes };
}

/** Ensures a fenced line explicitly ends with `…[truncated]<</>>` within `maxEmittedBytes`. */
function markFencedLineTruncated(
    fenced: string,
    maxEmittedBytes: number
): { line: string; emittedBytes: number } | null {
    if (fenced.endsWith('…[truncated]<</>>')) {
        const bytes = emittedFencedLineBytes(fenced);
        return bytes <= maxEmittedBytes ? { line: fenced, emittedBytes: bytes } : trimFencedLine(fenced, maxEmittedBytes);
    }
    const match = FENCED_STAGE_LINE.exec(fenced);
    if (match === null) return null;
    const open = match[1]!;
    const body = match[2]!;
    const close = match[3]!;
    const suffix = '…[truncated]';
    const withMarker = `${open}${body}${suffix}${close}`;
    const withMarkerBytes = emittedFencedLineBytes(withMarker);
    if (withMarkerBytes <= maxEmittedBytes) return { line: withMarker, emittedBytes: withMarkerBytes };
    const minLine = `${open}${suffix}${close}`;
    const minBytes = emittedFencedLineBytes(minLine);
    if (minBytes > maxEmittedBytes) return null;

    let lo = 0;
    let hi = body.length;
    let best = minLine;
    let bestBytes = minBytes;
    while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        let cutIdx = mid;
        if (cutIdx > 0) {
            const last = body.charCodeAt(cutIdx - 1);
            if (last >= 0xd800 && last <= 0xdbff) cutIdx -= 1;
        }
        const safeSlice = body.slice(0, cutIdx).replace(/\\(?:u(?:0(?:03?)?)?)?$/, '').trimEnd();
        const candidate = `${open}${safeSlice}${suffix}${close}`;
        const bytes = emittedFencedLineBytes(candidate);
        if (bytes <= maxEmittedBytes) {
            best = candidate;
            bestBytes = bytes;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return { line: best, emittedBytes: bestBytes };
}

const hasDownloadClientFailureReason = (item: HistoryEntry): boolean =>
    item.event === 'failed' &&
    item.reason !== undefined &&
    item.reason !== '' &&
    DOWNLOAD_CLIENT_HISTORY_SERVICES.has(item.service.split('/')[0] ?? '');

const DIAGNOSTICS_OMITTED_NOTE =
    'Some failure details omitted for response size; use a smaller limit.';
const SHORT_OMITTED_NOTE = 'Details omitted.';
/** Worst-case UTF-8 bytes `DIAGNOSTICS_OMITTED_NOTE` adds across `structuredContent.note` and `content[0].text`. */
const NOTE_EMITTED_OVERHEAD = 2 * Buffer.byteLength(JSON.stringify(DIAGNOSTICS_OMITTED_NOTE), 'utf8') + 16;

function formatHistorySummary(result: {
    returned: number;
    total: number;
    totalIsUpperBound?: true;
    degraded: string[];
    note?: string;
}): string {
    return (
        `${result.returned} of ${result.totalIsUpperBound ? 'at most ' : ''}${result.total} history entr${result.returned === 1 ? 'y' : 'ies'}` +
        unreachableTail(result.degraded) +
        (result.note === undefined ? '' : ` ${result.note}`)
    );
}

/** Appends `…[truncated]` inside a fence without cutting its body, if it fits within `maxEmittedBytes`. */
function appendMarkerWithoutCutting(
    fenced: string,
    maxEmittedBytes: number
): { line: string; emittedBytes: number } | null {
    const match = FENCED_STAGE_LINE.exec(fenced);
    if (match === null) return null;
    const withMarker = `${match[1]!}${match[2]!}…[truncated]${match[3]!}`;
    const emittedBytes = emittedFencedLineBytes(withMarker);
    return emittedBytes <= maxEmittedBytes ? { line: withMarker, emittedBytes } : null;
}

/** Matches a complete SABnzbd `Servers` byte-count suffix (`=<int>[ ]B` or `=<number> [KMGTPE]B`), distinguishing entry boundaries from commas inside a server display name. */
const SERVER_USAGE_VALUE = /=(?:\d+ ?B|\d+(?:[.,]\d+)? [KMGTPE]B)$/;

/**
 * Fits the longest complete leading `, `-separated provider prefix of a single
 * `Servers` fenced line (SABnzbd joins providers as `host1=1.0 MB, host2=1.0 MB`
 * in one action, and a server display name itself may contain `, `). Appends an
 * inline `…[truncated]` suffix only when it fits on that longest prefix; otherwise
 * keeps every complete provider that fit and returns `unmarkedOmission: true` so
 * the page `note` reports the omission.
 */
function fitCommaSeparatedServerLine(
    fenced: string,
    maxEmittedBytes: number
): { line: string; emittedBytes: number; unmarkedOmission: boolean } | null {
    const match = FENCED_STAGE_LINE.exec(fenced);
    if (match === null) return null;
    const open = match[1]!;
    const body = match[2]!;
    const close = match[3]!;
    const rawParts = body.split(', ');
    if (rawParts.length < 2) return null;

    // Recombine parts split inside a display name (e.g. `Main, west=1.0 MB`) until
    // the accumulated segment closes with a complete SABnzbd byte-count suffix.
    const entries: string[] = [];
    let current = '';
    for (const part of rawParts) {
        current = current === '' ? part : `${current}, ${part}`;
        if (SERVER_USAGE_VALUE.test(current)) {
            entries.push(current);
            current = '';
        }
    }
    if (current !== '') entries.push(current);
    if (entries.length < 2) return null;

    let bestPrefix = '';
    let bestUnmarked: { line: string; emittedBytes: number } | null = null;
    let prefix = '';
    for (let i = 0; i < entries.length - 1; i += 1) {
        prefix = i === 0 ? entries[0]! : `${prefix}, ${entries[i]!}`;
        const unmarkedLine = `${open}${prefix}${close}`;
        const unmarkedBytes = emittedFencedLineBytes(unmarkedLine);
        if (unmarkedBytes > maxEmittedBytes) break;
        bestPrefix = prefix;
        bestUnmarked = { line: unmarkedLine, emittedBytes: unmarkedBytes };
    }
    if (bestUnmarked === null) return null;
    const markedLine = `${open}${bestPrefix}…[truncated]${close}`;
    const markedBytes = emittedFencedLineBytes(markedLine);
    if (markedBytes <= maxEmittedBytes) {
        return { line: markedLine, emittedBytes: markedBytes, unmarkedOmission: false };
    }
    return { ...bestUnmarked, unmarkedOmission: true };
}

function fitLogLines(
    stageLines: readonly string[],
    budget: number,
    opts: { preserveCommaSegment?: boolean } = {}
): { kept: string[]; usedBytes: number; unmarkedOmission: boolean } {
    const kept: string[] = [];
    const keptBytes: number[] = [];
    let remaining = budget;
    let usedBytes = 0;
    let omitted = false;
    let unmarkedOmission = false;
    for (let idx = 0; idx < stageLines.length; idx += 1) {
        const line = stageLines[idx]!;
        if (remaining <= 0) {
            omitted = true;
            break;
        }
        const fullBytes = emittedFencedLineBytes(line);
        if (fullBytes > remaining && idx === 0 && opts.preserveCommaSegment) {
            const commaFit = fitCommaSeparatedServerLine(line, remaining);
            if (commaFit !== null) {
                kept.push(commaFit.line);
                keptBytes.push(commaFit.emittedBytes);
                usedBytes += commaFit.emittedBytes;
                remaining -= commaFit.emittedBytes;
                if (commaFit.unmarkedOmission) unmarkedOmission = true;
                if (idx < stageLines.length - 1) omitted = true;
                break;
            }
        }
        const fitted = trimFencedLine(line, remaining);
        if (fitted === null) {
            omitted = true;
            break;
        }
        kept.push(fitted.line);
        keptBytes.push(fitted.emittedBytes);
        usedBytes += fitted.emittedBytes;
        remaining -= fitted.emittedBytes;
        if (fitted.line !== line) {
            if (idx < stageLines.length - 1) omitted = true;
            break;
        }
    }
    if (omitted && kept.length > 0 && !kept[kept.length - 1]!.endsWith('…[truncated]<</>>')) {
        while (kept.length > 0) {
            const lastIdx = kept.length - 1;
            const lastAllowed = keptBytes[lastIdx]! + remaining;
            if (kept.length === 1) {
                // Keep a sole surviving line intact rather than cutting or popping it when
                // its inline truncation marker cannot fit; report omission via page `note`.
                const marked = appendMarkerWithoutCutting(kept[0]!, lastAllowed);
                if (marked !== null) {
                    usedBytes += marked.emittedBytes - keptBytes[0]!;
                    kept[0] = marked.line;
                } else {
                    unmarkedOmission = true;
                }
                break;
            }
            const marked = markFencedLineTruncated(kept[lastIdx]!, lastAllowed);
            if (marked !== null) {
                usedBytes += marked.emittedBytes - keptBytes[lastIdx]!;
                kept[lastIdx] = marked.line;
                break;
            }
            const removedBytes = keptBytes.pop()!;
            kept.pop();
            usedBytes -= removedBytes;
            remaining += removedBytes;
        }
    }
    return { kept, usedBytes, unmarkedOmission };
}

function budgetPageFailureDiagnostics(
    items: HistoryEntry[],
    detail: DetailLevel,
    envelope: {
        total: number;
        returned: number;
        offset: number;
        truncated: boolean;
        degraded: string[];
        counts: Record<string, number>;
        totalIsUpperBound?: true;
    },
    serversStartByIndex: readonly (number | undefined)[] = []
): { items: HistoryEntry[]; note?: string } {
    let remainingReasonRows = items.reduce((n, item) => n + (hasDownloadClientFailureReason(item) ? 1 : 0), 0);
    let remainingLogRows =
        detail === 'full'
            ? items.reduce((n, item) => n + (item.downloadLog !== undefined && item.downloadLog.length > 0 ? 1 : 0), 0)
            : 0;
    if (remainingReasonRows === 0 && remainingLogRows === 0) return { items };

    // Measure the exact serialized baseline of the full MCP tool response without
    // optional diagnostics (including counts, degraded, summary, and JSON framing).
    const baseItems = items.map(item => {
        const { downloadLog: _log, ...withoutLog } = item;
        if (hasDownloadClientFailureReason(withoutLog)) {
            const { reason: _reason, ...withoutReason } = withoutLog;
            return withoutReason;
        }
        return withoutLog;
    });
    const baseStructured = { ...envelope, items: baseItems };
    const baseSummary = formatHistorySummary(envelope);
    const basePayload = {
        content: [{ type: 'text', text: listText(baseSummary, baseItems, historyLine) }],
        structuredContent: baseStructured
    };
    const baselineBytes = Buffer.byteLength(JSON.stringify(basePayload), 'utf8');
    const availableDiagnosticBytes = Math.max(
        0,
        MAX_HISTORY_RESPONSE_EMITTED_BYTES - baselineBytes - NOTE_EMITTED_OVERHEAD
    );

    let remainingReasonBytes =
        remainingReasonRows === 0
            ? 0
            : remainingLogRows === 0
              ? Math.min(MAX_PAGE_FAILURE_REASON_EMITTED_BYTES, availableDiagnosticBytes)
              : Math.min(MAX_PAGE_FAILURE_REASON_EMITTED_BYTES, Math.floor(availableDiagnosticBytes * 0.36));

    // Pass 1: budget failure reasons (including per-row key/label overhead) and carry
    // unused bytes forward to `downloadLog`.
    let totalReasonUsed = 0;
    let omittedAnyDiagnostic = false;
    const afterReasons = items.map(item => {
        if (!hasDownloadClientFailureReason(item) || remainingReasonRows <= 0) return item;
        const reasonBudget = Math.floor(remainingReasonBytes / remainingReasonRows);
        remainingReasonRows -= 1;
        const bodyBudget = reasonBudget - REASON_ROW_FIXED_OVERHEAD;
        const fitted = bodyBudget > 0 ? trimFencedLine(item.reason!, bodyBudget) : null;
        if (fitted === null) {
            omittedAnyDiagnostic = true;
            const { reason: _dropped, ...rest } = item;
            return rest;
        }
        const rowCost = fitted.emittedBytes + REASON_ROW_FIXED_OVERHEAD;
        totalReasonUsed += rowCost;
        remainingReasonBytes = Math.max(0, remainingReasonBytes - rowCost);
        return fitted.line === item.reason ? item : { ...item, reason: fitted.line };
    });

    const pickOmissionNote = (finalItems: HistoryEntry[]): string | undefined => {
        if (!omittedAnyDiagnostic) return undefined;
        // If baseline already exceeded the 40,000-token ceiling on its own (pre-existing long titles),
        // always attach the helpful omission note. Otherwise, only emit a notice that keeps the final
        // serialized response strictly within 160,000 bytes.
        if (baselineBytes > MAX_HISTORY_RESPONSE_HARD_BYTES) return DIAGNOSTICS_OMITTED_NOTE;
        const sizeWithNote = (candidate: string): number => {
            const structured = { ...envelope, items: finalItems, note: candidate };
            const summary = formatHistorySummary({ ...envelope, note: candidate });
            return Buffer.byteLength(
                JSON.stringify({
                    content: [{ type: 'text', text: listText(summary, finalItems, historyLine) }],
                    structuredContent: structured
                }),
                'utf8'
            );
        };
        if (sizeWithNote(DIAGNOSTICS_OMITTED_NOTE) <= MAX_HISTORY_RESPONSE_HARD_BYTES) {
            return DIAGNOSTICS_OMITTED_NOTE;
        }
        if (sizeWithNote(SHORT_OMITTED_NOTE) <= MAX_HISTORY_RESPONSE_HARD_BYTES) {
            return SHORT_OMITTED_NOTE;
        }
        return undefined;
    };

    if (remainingLogRows === 0) {
        const note = pickOmissionNote(afterReasons);
        return { items: afterReasons, ...(note === undefined ? {} : { note }) };
    }

    // Pass 2: budget `downloadLog` across remaining room (including per-row field/label
    // overhead), reserving room for trailing `Servers` lines when present so long
    // `Download` lines do not erase the per-server breakdown on large pages.
    let remainingLogBytes = Math.min(
        MAX_PAGE_DOWNLOAD_LOG_EMITTED_BYTES,
        Math.max(0, availableDiagnosticBytes - totalReasonUsed)
    );
    const budgetedItems = afterReasons.map((item, itemIdx) => {
        if (item.downloadLog === undefined || item.downloadLog.length === 0 || remainingLogRows <= 0) return item;
        const rowBudget = Math.floor(remainingLogBytes / remainingLogRows);
        remainingLogRows -= 1;
        const rowRemaining = rowBudget - DOWNLOAD_LOG_ROW_FIXED_OVERHEAD;
        const serversStart = serversStartByIndex[itemIdx];

        let kept: string[];
        let rowUsed: number;
        if (rowRemaining <= 0) {
            kept = [];
            rowUsed = 0;
        } else if (serversStart !== undefined && serversStart > 0 && serversStart < item.downloadLog.length) {
            const totalRowBytes = item.downloadLog.reduce((sum, l) => sum + emittedFencedLineBytes(l), 0);
            if (totalRowBytes <= rowRemaining) {
                kept = item.downloadLog;
                rowUsed = totalRowBytes;
            } else {
                const downloadLines = item.downloadLog.slice(0, serversStart);
                const serverLines = item.downloadLog.slice(serversStart);
                const firstServerBytes = emittedFencedLineBytes(serverLines[0]!);
                const allServersBytes = serverLines.reduce((sum, l) => sum + emittedFencedLineBytes(l), 0);
                const serverReserve = Math.min(
                    allServersBytes,
                    Math.max(Math.floor(rowRemaining / 2), Math.min(firstServerBytes, rowRemaining))
                );
                const dlFit = fitLogLines(downloadLines, rowRemaining - serverReserve);
                const srvFit = fitLogLines(serverLines, rowRemaining - dlFit.usedBytes, {
                    preserveCommaSegment: true
                });
                if (
                    (downloadLines.length > 0 && dlFit.kept.length === 0) ||
                    (serverLines.length > 0 && srvFit.kept.length === 0) ||
                    dlFit.unmarkedOmission ||
                    srvFit.unmarkedOmission
                ) {
                    omittedAnyDiagnostic = true;
                }
                kept = [...dlFit.kept, ...srvFit.kept];
                rowUsed = dlFit.usedBytes + srvFit.usedBytes;
            }
        } else {
            const fit = fitLogLines(item.downloadLog, rowRemaining, {
                preserveCommaSegment: serversStart === 0
            });
            if (fit.unmarkedOmission) omittedAnyDiagnostic = true;
            kept = fit.kept;
            rowUsed = fit.usedBytes;
        }

        if (kept.length === 0) {
            omittedAnyDiagnostic = true;
            const { downloadLog: _dropped, ...rest } = item;
            return rest;
        }
        remainingLogBytes = Math.max(0, remainingLogBytes - (rowUsed + DOWNLOAD_LOG_ROW_FIXED_OVERHEAD));
        if (kept.length === item.downloadLog.length && kept.every((l, idx) => l === item.downloadLog![idx])) {
            return item;
        }
        return { ...item, downloadLog: kept };
    });
    const note = pickOmissionNote(budgetedItems);
    return { items: budgetedItems, ...(note === undefined ? {} : { note }) };
}

const project = (h: HistoryEntry, detail: DetailLevel): HistoryEntry => {
    if (detail === 'minimal') {
        return {
            service: h.service,
            id: h.id,
            at: h.at,
            event: h.event,
            title: h.title,
            ...(h.mediaId === undefined ? {} : { mediaId: h.mediaId })
        };
    }
    const {
        qualityInfo: _qualityInfo,
        downloadLogServersStart: _downloadLogServersStart,
        ...publicEntry
    } = h;
    if (detail === 'full') return publicEntry;
    const { rawEvent: _rawEvent, guid: _guid, indexerId: _indexerId, downloadLog: _downloadLog, ...rest } = publicEntry;
    return rest;
};

/** Services whose live history row ids can be passed to `mark_history_failed`. */
const ARR_HISTORY_SERVICES = new Set(['radarr', 'sonarr', 'whisparr', 'lidarr']);

/** Download clients whose failed history rows carry a failure message worth surfacing in text lines. */
const DOWNLOAD_CLIENT_HISTORY_SERVICES = new Set(['sabnzbd', 'nzbget', 'shelfmark']);

/**
 * One history row as a line, led by its timestamp for the reason the calendar
 * is: this is a chronology, and the time is what a reader orders it by.
 *
 * Includes `mediaId` (for `get_media_details` and `trigger_search`) and, on
 * live *arr rows, the history row's own `id` (`history #<id>`) so text-only
 * clients can pass it to `mark_history_failed` without confusing it with
 * `mediaId`.
 */
export function historyLine(entry: HistoryEntry, opts: { includeHistoryId?: boolean } = {}): string {
    const facts: string[] = [entry.event === 'unknown' && entry.rawEvent !== undefined ? entry.rawEvent : entry.event];
    if (entry.mediaId !== undefined) facts.push(`${entry.service}:${entry.mediaId}`);
    else facts.push(entry.service);
    const serviceType = entry.service.split('/')[0] ?? '';
    const showHistoryId = opts.includeHistoryId ?? entry.externalIds === undefined;
    if (showHistoryId && entry.id !== '' && ARR_HISTORY_SERVICES.has(serviceType)) {
        facts.push(`history #${entry.id}`);
    }
    if (entry.quality !== undefined && entry.quality !== '') facts.push(entry.quality);
    if (entry.customFormatScore !== undefined && (entry.customFormatScore !== 0 || (entry.customFormats !== undefined && entry.customFormats.length > 0))) {
        const cfNames = entry.customFormats !== undefined && entry.customFormats.length > 0 ? ` (${entry.customFormats.join(', ')})` : '';
        facts.push(`CF score ${entry.customFormatScore}${cfNames}`);
    } else if (entry.customFormats !== undefined && entry.customFormats.length > 0) {
        facts.push(`CF: ${entry.customFormats.join(', ')}`);
    }
    if (entry.indexer !== undefined && entry.indexer !== '') facts.push(entry.indexer);

    if (entry.strikeCount !== undefined) facts.push(`${entry.strikeCount} strike${entry.strikeCount === 1 ? '' : 's'}`);
    // `externalIds` only a stored event has, and its reason is why a file or title went.
    if (
        entry.reason !== undefined &&
        entry.reason !== '' &&
        (entry.service === 'cleanuparr' ||
            entry.service === 'reclaimerr' ||
            entry.service === 'maintainerr' ||
            entry.service === 'suggestarr' ||
            entry.externalIds !== undefined ||
            (entry.event === 'failed' && DOWNLOAD_CLIENT_HISTORY_SERVICES.has(serviceType)))
    ) {
        facts.push(entry.reason);
    }
    if (entry.downloadLog !== undefined && entry.downloadLog.length > 0) {
        facts.push(`download: ${entry.downloadLog.join('; ')}`);
    }
    if (entry.oldCategory !== undefined || entry.newCategory !== undefined) facts.push(`${entry.oldCategory ?? '(none)'} → ${entry.newCategory ?? '(none)'}`);
    if (entry.downloadClient !== undefined) facts.push(`on ${entry.downloadClient}`);
    if (entry.clientRemoved === true) facts.push('on a client since deleted from Cleanuparr');
    if (entry.dryRun === true) facts.push('dry run, nothing was done');

    return `${entry.at}: ${entry.title}: ${facts.join(', ')}`;
}

const TARGET = serviceTarget({
    services: ['radarr', 'sonarr', 'lidarr', 'sabnzbd', 'nzbget', 'bazarr', 'cleanuparr', 'reclaimerr', 'maintainerr', 'shelfmark', 'grimmory', 'suggestarr'],
    can: hasHistory,
    cannot: 'has no history to return',
    hint: 'A media server has no download history.'
});

export async function buildGetHistory(
    adapters: readonly ServiceAdapter[],
    opts: {
        service?: ServiceId;
        instance?: string;
        id?: string;
        eventType?: HistoryEventType;
        since?: string;
        detail: DetailLevel;
        limit: number;
        offset?: number;
    }
): Promise<GetHistoryResult> {
    // `id` names one movie, series or artist, and Radarr's movieId, Sonarr's
    // seriesId and Lidarr's artistId are different namespaces that can share a
    // number, passing it to every adapter unscoped would silently mix two
    // unrelated items' history together.
    if (opts.id !== undefined && opts.service === undefined) {
        throw new Error('`id` scopes to one movie, series or artist; pass `service` (and `instance` if it is named) to say which.');
    }

    // An id belongs to one instance's namespace, so it names one instance.
    const scoped =
        opts.id !== undefined && opts.service !== undefined
            ? [resolveTarget(adapters, TARGET, opts.service, opts.instance)]
            : readTargets(adapters, TARGET, opts.service, opts.instance);

    // Each service hands over its newest `want` rows and says how many it has.
    // The merged window is then the same one the whole histories would give.
    const want = windowEnd(opts.limit, opts.offset);
    let atMost = false;
    const { items, degraded, counts } = await gather(
        scoped.map(a => ({
            id: a.id,
            fetch: async () => {
                const read = await a.readHistory({
                    ...(opts.id === undefined ? {} : { id: opts.id }),
                    ...(opts.since === undefined ? {} : { since: opts.since }),
                    ...(opts.eventType === undefined ? {} : { eventType: opts.eventType }),
                    want
                });
                // Filtered inside the source, not after gather, so `counts`
                // reports what each service actually contributed to this
                // answer rather than its unfiltered total.
                if (!Array.isArray(read)) {
                    if (read.atMost) atMost = true;
                    return read;
                }
                return opts.eventType === undefined ? read : read.filter(r => r.event === opts.eventType);
            }
        }))
    );

    // Newest first: "why did last night's download fail" is a question about
    // the most recent attempt, not the oldest.
    items.sort(newestFirst);

    const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
    const shaped = applyLimit(items, opts.limit, opts.offset, total);
    const serversStartByIndex = shaped.items.map(i => i.downloadLogServersStart);
    const projected = shaped.items.map(i => project(i, opts.detail));
    const envelope = {
        total: shaped.total,
        returned: shaped.returned,
        offset: shaped.offset,
        truncated: shaped.truncated,
        degraded,
        counts,
        ...(atMost ? { totalIsUpperBound: true as const } : {})
    };
    const budgeted = budgetPageFailureDiagnostics(projected, opts.detail, envelope, serversStartByIndex);
    return {
        ...shaped,
        items: budgeted.items,
        degraded,
        counts,
        ...(atMost ? { totalIsUpperBound: true as const } : {}),
        ...(budgeted.note === undefined ? {} : { note: budgeted.note })
    };
}

type EventLogOptions = {
    service?: ServiceId;
    instance?: string;
    id?: string;
    eventType?: HistoryEventType;
    since?: string;
    detail: DetailLevel;
    limit: number;
    offset?: number;
};

/** Every configured instance's id; none configured is `resolveInstance`'s refusal. */
function everyInstance(adapters: readonly ServiceAdapter[], service: ServiceId): string[] {
    const all = instancesOfType(adapters, service);
    return all.length === 0 ? [resolveInstance(adapters, service).id] : all.map(a => a.id);
}

/**
 * `source: "webhooks"`: what Radarr, Sonarr and Lidarr reported, read from arr-mcp's own
 * store. A separate read from `buildGetHistory`, because a stored row and the
 * service's own row for the same grab would otherwise both appear.
 *
 * `service` scopes the same way the default source does: with an `id` or an
 * `instance` it is one instance, alone it is every configured instance of it.
 * Events from an instance since removed from the config are reachable only
 * without a `service`.
 */
export function readEventLog(
    adapters: readonly ServiceAdapter[],
    log: EventLog | undefined,
    opts: EventLogOptions
): GetHistoryResult & { note?: string } {
    if (opts.id !== undefined && opts.service === undefined) {
        throw new Error('`id` scopes to one movie, series or artist; pass `service` (and `instance` if it is named) to say which.');
    }
    if (opts.service !== undefined && !Object.hasOwn(WEBHOOK_SERVICES, opts.service)) {
        // Refused, because an empty list would read as "nothing happened to it".
        throw new ServiceError('NotFound', opts.service, `${opts.service} does not send events to arr-mcp`, {
            remedy: 'The event log only holds what Radarr, Sonarr and Lidarr report. Leave `source` out to read the service\'s own history.'
        });
    }
    // As the default source: an id or a named instance is one instance, a
    // service alone is every configured instance of it.
    const service =
        opts.service === undefined
            ? undefined
            : opts.id !== undefined || (opts.instance !== undefined && opts.instance !== '')
              ? resolveInstance(adapters, opts.service, opts.instance).id
              : everyInstance(adapters, opts.service);
    const query = {
        ...(service === undefined ? {} : { service }),
        ...(opts.id === undefined ? {} : { id: opts.id }),
        ...(opts.eventType === undefined ? {} : { eventType: opts.eventType }),
        ...(opts.since === undefined ? {} : { since: opts.since })
    };
    const OFF = 'The library event log is off, so nothing new is being recorded. Turn it on under Library event log on the Settings page.';
    const empty = { ...applyLimit<HistoryEntry>([], opts.limit, opts.offset, 0), counts: {} };

    if (log === undefined) return { ...empty, degraded: [], note: OFF };

    let read: ReturnType<WebhookEvents['read']>;
    let counts: Record<string, number>;
    let anything: number;
    try {
        read = log.store.read({ ...query, want: windowEnd(opts.limit, opts.offset) });
        counts = log.store.counts(query);
        // A row in the answer is proof the log holds something; only an empty
        // filtered answer needs the whole log counted to tell "nothing matched"
        // from "nothing arrived".
        const filtered = Object.keys(query).length > 0;
        anything = read.total > 0 || !filtered ? read.total : Object.values(log.store.counts({})).reduce((a, b) => a + b, 0);
    } catch (err) {
        logger.warn({ err }, 'could not read the library event log');
        return { ...empty, degraded: [EVENT_LOG_SOURCE] };
    }

    const shaped = applyLimit(read.items, opts.limit, opts.offset, read.total);
    const note = !log.enabled
        ? OFF
        : anything === 0
          ? 'The library event log is on, but nothing has arrived. Each Radarr, Sonarr and Lidarr instance needs a webhook connection, and the Settings page has the details.'
          : undefined;
    return {
        ...shaped,
        // `rawEvent` stays on an unknown event, because it is the only thing saying what it was.
        items: shaped.items.map(i => ({ ...project(i, opts.detail), ...(i.event === 'unknown' && i.rawEvent !== undefined ? { rawEvent: i.rawEvent } : {}) })),
        degraded: [],
        counts,
        ...(note === undefined ? {} : { note })
    };
}

const GetHistoryInput = toolInput({
    source: z
        .enum(['services', 'webhooks'])
        .default('services')
        .describe('`services` asks each service for its own history.[[radarr|sonarr|lidarr:  `webhooks` reads the events {{and: radarr=Radarr; sonarr=Sonarr; lidarr=Lidarr}} reported to arr-mcp, which survive deleting a title.]]'),
    service: serviceOf(TARGET.services).optional().describe('Scope to one service. Required alongside `id`.'),
    instance: z.string().optional().describe(INSTANCE_PARAM_DESCRIPTION),
    id: z.string().min(1).optional().describe('One {{or: radarr=movie; sonarr|whisparr=series; lidarr=Lidarr artist}} id: `acquisition.id` on a get_library or get_media_details record. Requires `service`.'),
    event_type: EventTypeSchema,
    since: SinceSchema,
    detail: DetailSchema,
    limit: LimitSchema,
    offset: OffsetSchema
});

const GetHistoryOutput = PagedOutputSchema.extend({
    note: z
        .string()
        .optional()
        .describe(
            'Why a `source: "webhooks"` answer may be empty (the log is off, or nothing has arrived), or why failure details were omitted on a large `source: "services"` page to stay within the response size budget.'
        )
});

export function registerGetHistory(server: McpServer, adapters: readonly ServiceAdapter[], eventLog?: EventLog): void {
    server.registerTool(
        'get_history',
        {
            title: 'Download history',
            annotations: READ_ONLY,
            description:
                'What happened to a download after it left the queue (grabbed, imported, failed, deleted), merged across {{and: else=every service; radarr|sonarr|whisparr|lidarr=the *arrs; sabnzbd=SABnzbd; nzbget=NZBGet; bazarr=Bazarr (`subtitle` rows); cleanuparr=Cleanuparr (strikes and removals); reclaimerr=Reclaimerr (cleanup); maintainerr=Maintainerr (cleanup); suggestarr=SuggestArr (`requested` rows); shelfmark=Shelfmark; grimmory=Grimmory}}, in one vocabulary with the upstream word kept as `rawEvent`. This answers "why did last night\'s download fail": get_queue cannot see finished or failed items, and a failure carries the download client\'s own message. [[radarr|sonarr|whisparr|lidarr: Pass `service` and `id` to scope it to one {{or: radarr=movie; sonarr|whisparr=series; lidarr=Lidarr artist}}.]] `downloadId` links a row to its *arr grab[[nzbget: ; on an NZBGet row it is what import_download `action: "postprocess"` takes]]. [[radarr|sonarr|lidarr: Deleting a title also deletes its {{and: radarr=Radarr; sonarr=Sonarr; lidarr=Lidarr}} history, so `source: "webhooks"` reads what they reported to arr-mcp instead, when the library event log is on.]] Field reference: arr://docs/get_history.',
            outputSchema: GetHistoryOutput,
            inputSchema: GetHistoryInput
        },
        async ({ source, service, instance, id, event_type, since, detail, limit, offset }) => {
            const opts = {
                ...(service === undefined ? {} : { service }),
                ...(instance === undefined ? {} : { instance }),
                ...(id === undefined ? {} : { id }),
                ...(event_type === undefined ? {} : { eventType: event_type }),
                ...(since === undefined ? {} : { since }),
                detail,
                limit,
                offset
            };
            if (source === 'webhooks') {
                const stored = readEventLog(adapters, eventLog, opts);
                const said =
                    `${stored.returned} of ${stored.total} stored event${stored.total === 1 ? '' : 's'}` +
                    (stored.degraded.length > 0 ? '; the event log could not be read.' : '.') +
                    (stored.note === undefined ? '' : ` ${stored.note}`);
                return {
                    content: [{ type: 'text', text: listText(said, stored.items, item => historyLine(item, { includeHistoryId: false })) }],
                    structuredContent: stored
                };
            }

            const result = await buildGetHistory(adapters, opts);
            const summary = formatHistorySummary(result);

            return { content: [{ type: 'text', text: listText(summary, result.items, historyLine) }], structuredContent: result };
        }
    );
}
