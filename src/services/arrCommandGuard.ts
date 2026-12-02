import { AsyncLocalStorage } from 'node:async_hooks';
import { ServiceError } from '../core/errors.ts';
import type { ServiceHttp } from '../core/http.ts';
import { SETTLED_COMMAND_STATUSES } from './arrCommands.ts';

/**
 * Tracks *arr commands that arr-mcp posts (`ManualImport` and `RenameFiles` on
 * Sonarr, `ManualImport` and `RetagFiles` on Lidarr), including commands whose
 * wait runs outside the instance's write lane (#30) and commands whose POST or
 * poll ended without a definitive terminal status.
 *
 * The *arr orders its own command queue, not direct REST writes such as
 * `delete_episode_files`, `delete_media`, `update_media`, or `set_monitoring`,
 * and a second `fix_metadata` retag planned before the first `RetagFiles` runs
 * would read stale differences and queue it again (#30). Conflicting plans
 * check this table before touching the same series or artist.
 *
 * Scoped to the active write-guard scope (`ConfirmTokens`, which survives
 * `Runtime.reload()`) and keyed by normalized backend endpoint so config
 * reloads and duplicate instances pointing at the same server share one guard
 * table while separate unit tests stay isolated.
 */

type GuardedArrKind = 'series' | 'artist';
type GuardedArrCommandName = 'ManualImport' | 'RenameFiles' | 'RetagFiles';

type GuardedArrTarget = {
    service: string;
    kind: GuardedArrKind;
    itemId: string;
};

type PendingArrCommandHandle = {
    /** Attaches the command id once `POST /command` returns. */
    setCommandId: (commandId: number | undefined) => void;
    /** Call once the command reached a terminal status or a definitive pre-queue refusal. */
    markSettled: () => void;
    /** Call if polling stopped without seeing a terminal status, or for a fire-and-forget queued command. */
    markUnsettled: () => void;
    /**
     * Call when `POST /command` failed ambiguously (timeout, socket drop, or
     * gateway timeout) or returned no command id, so an immediately empty
     * `/command` list does not drop the guard before the server queues it.
     */
    markAmbiguousPost: () => void;
};

type RawCommandRow = {
    id?: number;
    name?: string;
    commandName?: string;
    status?: string;
    body?: { seriesId?: unknown; artistId?: unknown; files?: unknown };
};

type LiveState = 'active' | 'settled' | 'unknown';
type ProbeResult = { state: LiveState; matchedId?: number };

type PendingEntry = {
    service: string;
    kind: GuardedArrKind;
    itemId: string;
    commandName: GuardedArrCommandName;
    commandId: number | undefined;
    state: 'active' | 'unsettled' | 'ambiguous_post';
    graceUntil: number | undefined;
    http: ServiceHttp;
};

/**
 * How long an ambiguous `POST /command` stays guarded even if `GET /command`
 * returns no matching row yet (e.g. a reverse proxy timed out while the
 * request was still being queued by the *arr).
 */
export const AMBIGUOUS_POST_GRACE_MS = 30_000;

/**
 * Once a backend accumulates more than this many tracked entries (for example
 * from many fire-and-forget `ManualImport` calls), trigger a single background
 * `GET /command` sweep to prune settled entries.
 */
const UNSETTLED_SWEEP_THRESHOLD = 64;

/**
 * HTTP status codes where an upstream proxy or gateway may have cut the
 * connection while the backend service is still executing the request.
 */
const AMBIGUOUS_HTTP_STATUSES = new Set([408, 502, 504, 522, 524]);

const guardScopeStorage = new AsyncLocalStorage<object>();
const httpByOwner = new WeakMap<object, ServiceHttp>();
const pendingByScope = new WeakMap<object, Map<string, Map<string, Set<PendingEntry>>>>();
const sweepingByScope = new WeakMap<object, Set<string>>();

/**
 * Runs a write-tool invocation under a shared guard scope (the Runtime's
 * `ConfirmTokens`, which survives `Runtime.reload()`).
 */
export function runWithWriteGuardScope<T>(scope: object, fn: () => Promise<T>): Promise<T> {
    return guardScopeStorage.run(scope, fn);
}

/** Returns the active write-guard scope, or undefined outside `registerWriteTool`. */
export function getWriteGuardScope(): object | undefined {
    return guardScopeStorage.getStore();
}

/**
 * Records an adapter's current `ServiceHttp` so post-reload live command
 * probes use the fresh adapter's credentials and timeout instead of a stale
 * pre-reload client.
 */
export function registerArrGuardHttp(owner: object, http: ServiceHttp): void {
    httpByOwner.set(owner, http);
}

/**
 * True when an error leaves the backend's execution state ambiguous: a request
 * that reached the transport and ended with a timeout, socket drop, gateway
 * timeout (`408`/`502`/`504`/`522`/`524`), or an unreadable `2xx` response
 * body (`ambiguous: true`). Preflight errors where nothing reached the server
 * (circuit breaker open, DNS failure, connection refused, TLS handshake
 * failure) and definitive backend HTTP responses return false.
 */
export const isAmbiguousTransportError = (err: unknown): boolean => {
    if (!(err instanceof ServiceError)) return false;
    if (err.preflight === true) return false;
    if (err.ambiguous === true) return true;
    if (err.status !== undefined) return AMBIGUOUS_HTTP_STATUSES.has(err.status);
    return err.kind === 'Timeout' || err.kind === 'Unreachable';
};

/** Normalizes positive integer ids so "05" and "5" share one guard slot. */
function normalizeItemId(raw: string): string {
    const trimmed = raw.trim();
    const numeric = Number(trimmed);
    return Number.isInteger(numeric) && numeric > 0 ? String(numeric) : trimmed;
}

const guardKey = (kind: GuardedArrKind, itemId: string): string => `${kind}\0${normalizeItemId(itemId)}`;

function ownerBackendKey(owner: object, fallbackService: string): string {
    if ('backendKey' in owner && typeof (owner as { backendKey?: unknown }).backendKey === 'string') {
        return (owner as { backendKey: string }).backendKey;
    }
    if ('endpointKey' in owner && typeof (owner as { endpointKey?: unknown }).endpointKey === 'string') {
        return (owner as { endpointKey: string }).endpointKey;
    }
    if ('id' in owner && typeof (owner as { id?: unknown }).id === 'string') {
        return (owner as { id: string }).id;
    }
    return fallbackService;
}

function deleteEntry(scope: object, backend: string, key: string, entry: PendingEntry): void {
    const byBackend = pendingByScope.get(scope);
    const table = byBackend?.get(backend);
    const entries = table?.get(key);
    if (entries === undefined) return;
    entries.delete(entry);
    if (entries.size === 0) table?.delete(key);
    if (table?.size === 0) byBackend?.delete(backend);
}

/**
 * Uses the same explicit terminal-status allowlist as `awaitArrCommand` so an
 * unrecognized or blank status never clears a guard while the poller would
 * still treat it as unresolved.
 */
function classifyCommandStatus(raw: string | undefined): LiveState {
    const status = (raw ?? '').trim().toLowerCase();
    if (status === 'queued' || status === 'started') return 'active';
    if (SETTLED_COMMAND_STATUSES.has(status)) return 'settled';
    return 'unknown';
}

function rowTargetsItem(
    row: RawCommandRow,
    kind: GuardedArrKind,
    commandName: GuardedArrCommandName,
    wantedId: number
): boolean {
    if (row.name !== commandName && row.commandName !== commandName) return false;
    if (commandName === 'ManualImport' && Array.isArray(row.body?.files)) {
        const idField = kind === 'series' ? 'seriesId' : 'artistId';
        const fileIds = row.body.files
            .map(f => (f as Record<string, unknown> | null)?.[idField])
            .filter((v): v is number => typeof v === 'number');
        if (fileIds.length > 0 && Number.isInteger(wantedId) && wantedId > 0) {
            return fileIds.includes(wantedId);
        }
        return true;
    }
    const idField = kind === 'series' ? 'seriesId' : 'artistId';
    const bodyId = row.body?.[idField];
    if (typeof bodyId === 'number' && Number.isInteger(wantedId) && wantedId > 0) {
        return bodyId === wantedId;
    }
    // No target id on the command row: stay conservative while a matching command exists.
    return true;
}

function probeFromCommandList(
    rows: readonly RawCommandRow[],
    kind: GuardedArrKind,
    itemId: string,
    commandName: GuardedArrCommandName,
    commandId: number | undefined
): ProbeResult {
    if (commandId !== undefined) {
        const row = rows.find(r => r.id === commandId);
        if (row === undefined) return { state: 'settled' };
        return { state: classifyCommandStatus(row.status) };
    }
    const wantedId = Number(itemId);
    let sawUnknown = false;
    for (const row of rows) {
        if (!rowTargetsItem(row, kind, commandName, wantedId)) continue;
        const status = classifyCommandStatus(row.status);
        if (status === 'active') {
            const id = typeof row.id === 'number' && Number.isInteger(row.id) && row.id > 0 ? row.id : undefined;
            return id === undefined ? { state: 'active' } : { state: 'active', matchedId: id };
        }
        if (status === 'unknown') sawUnknown = true;
    }
    return { state: sawUnknown ? 'unknown' : 'settled' };
}

async function fetchCommandList(http: ServiceHttp): Promise<RawCommandRow[] | undefined> {
    try {
        const rows = await http.get<RawCommandRow[]>(`${http.apiRoot}/command`);
        return Array.isArray(rows) ? rows : undefined;
    } catch {
        return undefined;
    }
}

async function probeLiveCommand(
    http: ServiceHttp,
    kind: GuardedArrKind,
    itemId: string,
    commandName: GuardedArrCommandName,
    commandId: number | undefined
): Promise<ProbeResult> {
    if (commandId !== undefined) {
        try {
            const row = await http.get<RawCommandRow>(`${http.apiRoot}/command/${commandId}`);
            return { state: classifyCommandStatus(row.status) };
        } catch (err) {
            // A 404 means the *arr already pruned the finished command row.
            if (err instanceof ServiceError && err.kind === 'NotFound') return { state: 'settled' };
            return { state: 'unknown' };
        }
    }

    const rows = await fetchCommandList(http);
    if (rows === undefined) return { state: 'unknown' };
    return probeFromCommandList(rows, kind, itemId, commandName, undefined);
}

function backendEntryCount(table: Map<string, Set<PendingEntry>>): number {
    let total = 0;
    for (const entries of table.values()) total += entries.size;
    return total;
}

/**
 * Best-effort single-request sweep triggered only once a backend accumulates
 * many entries (e.g. fire-and-forget `ManualImport` commands across many
 * items), pruning entries that the live `/command` list confirms are settled.
 */
async function sweepUnsettledBackend(scope: object, backend: string, http: ServiceHttp): Promise<void> {
    let activeSweeps = sweepingByScope.get(scope);
    if (activeSweeps === undefined) {
        activeSweeps = new Set();
        sweepingByScope.set(scope, activeSweeps);
    }
    if (activeSweeps.has(backend)) return;
    activeSweeps.add(backend);
    try {
        const table = pendingByScope.get(scope)?.get(backend);
        if (table === undefined) return;
        // Snapshot candidate entries BEFORE issuing `GET /command` so commands
        // registered while the GET is in flight are never pruned against an
        // older server snapshot.
        const candidates: { key: string; entry: PendingEntry }[] = [];
        for (const [key, entries] of table.entries()) {
            for (const entry of entries) {
                if (entry.state !== 'active') candidates.push({ key, entry });
            }
        }
        if (candidates.length === 0) return;

        const probeStartedAt = performance.now();
        const rows = await fetchCommandList(http);
        if (rows === undefined) return;
        for (const { key, entry } of candidates) {
            if (entry.state === 'active') continue;
            const probe = probeFromCommandList(rows, entry.kind, entry.itemId, entry.commandName, entry.commandId);
            if (probe.state === 'settled') {
                // Judge grace against when the GET started, not when it returned:
                // an empty list captured just before grace expired cannot prove
                // the command did not queue right after.
                if (entry.state === 'ambiguous_post' && probeStartedAt < (entry.graceUntil ?? 0)) continue;
                deleteEntry(scope, backend, key, entry);
            }
        }
    } finally {
        activeSweeps.delete(backend);
        if (activeSweeps.size === 0) sweepingByScope.delete(scope);
    }
}

/**
 * Registers a pending *arr command before `POST /command` is sent (so aliases
 * or concurrent plans cannot race between check and POST) and keeps it active
 * across the command wait. Any conflicting plan on the same backend for
 * `(kind, itemId)` is refused until `markSettled()` runs, or (after
 * `markUnsettled()` / `markAmbiguousPost()`) until the service reports the
 * command has reached a known terminal status.
 */
export function registerPendingArrCommand(
    owner: object,
    http: ServiceHttp,
    opts: GuardedArrTarget & { commandName: GuardedArrCommandName; commandId?: number | undefined }
): PendingArrCommandHandle {
    const scope = guardScopeStorage.getStore() ?? owner;
    const backend = ownerBackendKey(owner, opts.service);
    const itemId = normalizeItemId(opts.itemId);
    const key = guardKey(opts.kind, itemId);

    let byBackend = pendingByScope.get(scope);
    if (byBackend === undefined) {
        byBackend = new Map();
        pendingByScope.set(scope, byBackend);
    }
    let table = byBackend.get(backend);
    if (table === undefined) {
        table = new Map();
        byBackend.set(backend, table);
    }
    let entries = table.get(key);
    if (entries === undefined) {
        entries = new Set();
        table.set(key, entries);
    }

    const entry: PendingEntry = {
        service: opts.service,
        kind: opts.kind,
        itemId,
        commandName: opts.commandName,
        commandId: opts.commandId,
        state: 'active',
        graceUntil: undefined,
        http
    };
    entries.add(entry);

    if (backendEntryCount(table) > UNSETTLED_SWEEP_THRESHOLD) {
        void sweepUnsettledBackend(scope, backend, httpByOwner.get(owner) ?? http).catch(() => {});
    }

    const stillPresent = (): boolean => pendingByScope.get(scope)?.get(backend)?.get(key)?.has(entry) === true;

    return {
        setCommandId: (commandId: number | undefined) => {
            if (stillPresent()) entry.commandId = commandId;
        },
        markSettled: () => deleteEntry(scope, backend, key, entry),
        markUnsettled: () => {
            if (!stillPresent()) return;
            if (entry.commandId === undefined) {
                // Without a server-assigned command id, an immediately empty
                // `/command` list cannot distinguish a fast finish from a
                // command still entering the queue, so retain the grace window.
                entry.state = 'ambiguous_post';
                entry.graceUntil = performance.now() + AMBIGUOUS_POST_GRACE_MS;
                return;
            }
            entry.state = 'unsettled';
            entry.graceUntil = undefined;
        },
        markAmbiguousPost: () => {
            if (!stillPresent()) return;
            entry.state = 'ambiguous_post';
            entry.graceUntil = performance.now() + AMBIGUOUS_POST_GRACE_MS;
        }
    };
}

function pendingActiveError(entry: PendingEntry, serviceLabel?: string, matchedId?: number): ServiceError {
    const svc = serviceLabel ?? entry.service;
    const shownId = entry.commandId ?? matchedId;
    const idPart = shownId === undefined ? '' : ` (command ${shownId})`;
    return new ServiceError(
        'UpstreamError',
        svc,
        `${svc} still has a ${entry.commandName} command${idPart} queued or running for ${entry.kind} ${entry.itemId}`,
        {
            remedy: `Wait for ${entry.commandName}${idPart} to finish (get_stack_health's \`commands\` shows when it ends), then try again.`
        }
    );
}

function pendingUnknownError(entry: PendingEntry, serviceLabel?: string): ServiceError {
    const svc = serviceLabel ?? entry.service;
    const idPart = entry.commandId === undefined ? '' : ` (command ${entry.commandId})`;
    return new ServiceError(
        'UpstreamError',
        svc,
        `${svc} queued a ${entry.commandName} command${idPart} for ${entry.kind} ${entry.itemId}, and arr-mcp could not confirm whether it has finished`,
        {
            remedy: `Check get_stack_health's \`commands\` on ${svc} to make sure ${entry.commandName}${idPart} has finished, then try again.`
        }
    );
}

async function verifyEntriesClear(
    scope: object,
    owner: object,
    backend: string,
    key: string,
    list: readonly PendingEntry[],
    serviceLabel?: string,
    prefetched?: { rows: readonly RawCommandRow[]; startedAt: number }
): Promise<void> {
    for (const entry of list) {
        if (entry.state === 'active') throw pendingActiveError(entry, serviceLabel);
    }

    const liveHttp = httpByOwner.get(owner);
    let batch = prefetched;
    if (batch === undefined && list.length > 1) {
        const startedAt = performance.now();
        const rows = await fetchCommandList(liveHttp ?? list[0]!.http);
        if (rows !== undefined) batch = { rows, startedAt };
    }

    for (const entry of list) {
        let probeStartedAt: number;
        let probe: ProbeResult;
        if (batch !== undefined) {
            probeStartedAt = batch.startedAt;
            probe = probeFromCommandList(batch.rows, entry.kind, entry.itemId, entry.commandName, entry.commandId);
        } else {
            probeStartedAt = performance.now();
            probe = await probeLiveCommand(
                liveHttp ?? entry.http,
                entry.kind,
                entry.itemId,
                entry.commandName,
                entry.commandId
            );
        }

        if (probe.state === 'active') {
            // Keep `ambiguous_post` entries in `ambiguous_post` with their
            // grace window intact instead of adopting a potentially older
            // command id whose early completion could clear the guard while
            // the delayed POST has yet to enter the server's queue.
            throw pendingActiveError(entry, serviceLabel, probe.matchedId);
        }

        if (probe.state === 'settled') {
            if (entry.state === 'ambiguous_post' && probeStartedAt < (entry.graceUntil ?? 0)) {
                // Require a probe started AFTER the acceptance grace window
                // before dropping an ambiguous POST on absence: a list
                // captured before expiry may predate the command entering the
                // server's queue even if the response arrives after expiry.
                throw pendingUnknownError(entry, serviceLabel);
            }
            deleteEntry(scope, backend, key, entry);
            continue;
        }

        throw pendingUnknownError(entry, serviceLabel);
    }
}

async function verifyEntryGroups(
    scope: object,
    owner: object,
    backend: string,
    groups: readonly { key: string; entries: PendingEntry[] }[],
    serviceLabel: string
): Promise<void> {
    let probeCount = 0;
    let firstHttp: ServiceHttp | undefined;
    for (const { entries } of groups) {
        for (const entry of entries) {
            if (entry.state === 'active') throw pendingActiveError(entry, serviceLabel);
            probeCount += 1;
            firstHttp ??= entry.http;
        }
    }
    if (probeCount === 0) return;

    let batch: { rows: readonly RawCommandRow[]; startedAt: number } | undefined;
    if (probeCount > 1 && firstHttp !== undefined) {
        const startedAt = performance.now();
        const rows = await fetchCommandList(httpByOwner.get(owner) ?? firstHttp);
        if (rows !== undefined) batch = { rows, startedAt };
    }

    for (const { key, entries } of groups) {
        if (entries.length === 0) continue;
        await verifyEntriesClear(scope, owner, backend, key, entries, serviceLabel, batch);
    }
}

/**
 * Refuses a conflicting write plan while an arr-mcp command for the same
 * series or artist is still queued or started on this backend.
 */
export async function assertNoPendingArrCommand(owner: object, target: GuardedArrTarget): Promise<void> {
    const scope = guardScopeStorage.getStore() ?? owner;
    const backend = ownerBackendKey(owner, target.service);
    const key = guardKey(target.kind, target.itemId);
    const entries = pendingByScope.get(scope)?.get(backend)?.get(key);
    if (entries === undefined || entries.size === 0) return;

    await verifyEntriesClear(scope, owner, backend, key, [...entries], target.service);
}

/**
 * Refuses a bulk write plan targeting multiple items on one backend while any
 * of those items has a queued or started arr-mcp command, batching multiple
 * unsettled live checks into one `GET /command` call.
 */
export async function assertNoPendingArrCommands(
    owner: object,
    service: string,
    kind: GuardedArrKind,
    itemIds: readonly string[]
): Promise<void> {
    const scope = guardScopeStorage.getStore() ?? owner;
    const backend = ownerBackendKey(owner, service);
    const table = pendingByScope.get(scope)?.get(backend);
    if (table === undefined || table.size === 0) return;

    const seen = new Set<string>();
    const groups: { key: string; entries: PendingEntry[] }[] = [];
    for (const itemId of itemIds) {
        const key = guardKey(kind, itemId);
        if (seen.has(key)) continue;
        seen.add(key);
        const entries = table.get(key);
        if (entries !== undefined && entries.size > 0) {
            groups.push({ key, entries: [...entries] });
        }
    }
    if (groups.length === 0) return;

    await verifyEntryGroups(scope, owner, backend, groups, service);
}

/**
 * Refuses a server-wide operation (such as an episode remap that may
 * temporarily edit Sonarr's naming format) while any arr-mcp command on the
 * same backend is still queued or started.
 */
export async function assertNoPendingArrCommandsForBackend(owner: object, service: string): Promise<void> {
    const scope = guardScopeStorage.getStore() ?? owner;
    const backend = ownerBackendKey(owner, service);
    const table = pendingByScope.get(scope)?.get(backend);
    if (table === undefined || table.size === 0) return;

    const groups: { key: string; entries: PendingEntry[] }[] = [];
    for (const [key, entries] of table.entries()) {
        if (entries.size > 0) groups.push({ key, entries: [...entries] });
    }
    if (groups.length === 0) return;

    await verifyEntryGroups(scope, owner, backend, groups, service);
}
