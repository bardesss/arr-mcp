import { AsyncLocalStorage } from 'node:async_hooks';
import { sanitizeGuid, fencer } from '../core/fence.ts';
import type { ServiceHttp } from '../core/http.ts';
import { ServiceError } from '../core/errors.ts';
import { isAmbiguousTransportError } from './arrCommandGuard.ts';
import { arrItemId } from './arrCommands.ts';
import { protocolName } from './arrRecord.ts';
import type { ReleaseCandidate, ReleaseScope } from './types.ts';

/**
 * `/release` (`/api/v3` on Radarr and Sonarr, `/api/v1` on Lidarr) polls every
 * configured indexer synchronously. A live capture measured a Radarr movie
 * search at 0.5s but a Sonarr season search at 14.3s, and a cold search across
 * more indexers, or a longer season, runs longer still. The adapter-wide
 * HTTP timeout (10s default) would cut that off, so this call gets its own,
 * generous one: bounded so a dead indexer does not hang forever, but not so
 * tight that a real search gets mistaken for one.
 */
export const RELEASE_SEARCH_TIMEOUT_MS = 120_000;

/**
 * How long after an ambiguously failed `/release` search started (timeout,
 * mid-flight abort, socket drop, or gateway 502/504) grabs for other scopes
 * stay refused, because Servarr keeps running an interactive search after the
 * client or proxy drops the connection.
 */
export const AMBIGUOUS_SEARCH_COOLDOWN_MS = RELEASE_SEARCH_TIMEOUT_MS * 2;

type ReleaseWaiter = {
    kind: 'shared' | 'exclusive';
    scope: string;
    wake: () => void;
};

type GrabTurnWaiter = {
    wake: () => void;
};

type ReleaseCacheState = {
    seq: number;
    /** Active shared searches per scope query, so same-scope searches do not stall a grab for that same scope. */
    activeByScope: Map<string, number>;
    exclusive: boolean;
    /** Fair FIFO queue so neither shared searches nor exclusive grabs can starve each other. */
    waiters: ReleaseWaiter[];
    /** Serializes only grabs' post-search finalize phase (never blocks reads or other writes), preventing multi-grab livelock. */
    grabTurnActive: boolean;
    grabTurnWaiters: GrabTurnWaiter[];
    /** Active `grab_release` confirms on this backend, mapped to the seq taken before their latest search started. */
    pendingGrabs: Map<symbol, number>;
    /** `${indexerId}\0${guid}` -> (scope query -> latest completed seq that returned that release). */
    writes: Map<string, Map<string, number>>;
    /** Scope query -> latest seq of a search that finished with a definitive HTTP error and may have touched the cache. */
    unknownWrites: Map<string, number>;
    /** Scope query -> monotonic `performance.now()` deadline until which an ambiguously failed search may still be running. */
    ambiguousUntil: Map<string, number>;
    /** Scope query -> monotonic `performance.now()` deadline until which an ambiguously failed grab POST may still read the cache. */
    ambiguousGrabUntil: Map<string, number>;
};

/**
 * Per-backend coordination for *arr release searches and grabs (#32).
 *
 * Radarr, Sonarr, Whisparr and Lidarr cache the release decision from their
 * latest `/release` search keyed by `(indexerId, guid)` and grab from that
 * cache on `POST /release`. Running slow searches outside the instance's write
 * lane lets unrelated writes and concurrent grabs proceed, while this guard
 * ensures a grab never posts against a cache entry overwritten by a concurrent
 * arr-mcp search for a different item or clouded by a timed-out or gateway-cut
 * search that may still be executing on the server.
 *
 * Keyed by normalized backend endpoint (`ServiceHttp.endpointKey`) so config
 * reloads and multiple configured instances pointing at the same *arr server
 * coordinate over one cache state.
 */
const releaseCaches = new Map<string, ReleaseCacheState>();
const exclusiveHolder = new AsyncLocalStorage<string>();
const searchSignalStorage = new AsyncLocalStorage<AbortSignal | undefined>();

/** Propagates a request's cancellation signal into `acquireSharedSearch` and the `/release` GET. */
export function runWithReleaseSearchSignal<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    return searchSignalStorage.run(signal, fn);
}

const releaseKey = (indexerId: number, guid: string): string => `${indexerId}\0${guid}`;

function getReleaseCache(cacheKey: string): ReleaseCacheState {
    let state = releaseCaches.get(cacheKey);
    if (state === undefined) {
        state = {
            seq: 0,
            activeByScope: new Map(),
            exclusive: false,
            waiters: [],
            grabTurnActive: false,
            grabTurnWaiters: [],
            pendingGrabs: new Map(),
            writes: new Map(),
            unknownWrites: new Map(),
            ambiguousUntil: new Map(),
            ambiguousGrabUntil: new Map()
        };
        releaseCaches.set(cacheKey, state);
    }
    return state;
}

function totalActiveSearches(state: ReleaseCacheState): number {
    let sum = 0;
    for (const count of state.activeByScope.values()) sum += count;
    return sum;
}

function hasOtherActiveSearches(state: ReleaseCacheState, scope: string): boolean {
    for (const [activeScope, count] of state.activeByScope) {
        if (activeScope !== scope && count > 0) return true;
    }
    return false;
}

function incrementActiveScope(state: ReleaseCacheState, scope: string): void {
    state.activeByScope.set(scope, (state.activeByScope.get(scope) ?? 0) + 1);
}

function decrementActiveScope(state: ReleaseCacheState, scope: string): void {
    const next = (state.activeByScope.get(scope) ?? 0) - 1;
    if (next <= 0) state.activeByScope.delete(scope);
    else state.activeByScope.set(scope, next);
}

function pruneExpiredAmbiguous(state: ReleaseCacheState, now = performance.now()): void {
    for (const [scope, until] of state.ambiguousUntil) {
        if (until <= now) state.ambiguousUntil.delete(scope);
    }
    for (const [scope, until] of state.ambiguousGrabUntil) {
        if (until <= now) state.ambiguousGrabUntil.delete(scope);
    }
}

function hasOtherAmbiguousGrab(state: ReleaseCacheState, scope: string, now = performance.now()): boolean {
    pruneExpiredAmbiguous(state, now);
    for (const [grabScope, until] of state.ambiguousGrabUntil) {
        if (grabScope !== scope && until > now) return true;
    }
    return false;
}

const ambiguousGrabBlockErrors = new WeakSet<ServiceError>();

/** True when `err` is a release-search refusal caused by an active ambiguous grab window. */
export const isAmbiguousGrabBlockError = (err: unknown): boolean =>
    err instanceof ServiceError && ambiguousGrabBlockErrors.has(err);

function ambiguousGrabBlocksSearchError(service: string): ServiceError {
    const err = new ServiceError(
        'UpstreamError',
        service,
        `a release grab on ${service} ended without a definitive response and may still read the release cache`,
        {
            remedy: `Wait for that grab window on ${service} to clear before searching releases for a different item.`,
            preflight: true
        }
    );
    ambiguousGrabBlockErrors.add(err);
    return err;
}

/**
 * Records that a `POST /release` grab for `scope` ended with an ambiguous
 * transport error (timeout, socket drop, or gateway 502/504). While the
 * delayed POST may still read the *arr's release cache, searches for other
 * scopes are refused so they cannot overwrite the cached release target.
 */
export function recordAmbiguousArrGrab(cacheKey: string, scope: string, startedAt = performance.now()): void {
    const state = getReleaseCache(cacheKey);
    const until = Math.max(startedAt + AMBIGUOUS_SEARCH_COOLDOWN_MS, performance.now() + RELEASE_SEARCH_TIMEOUT_MS);
    const prev = state.ambiguousGrabUntil.get(scope) ?? 0;
    if (until > prev) state.ambiguousGrabUntil.set(scope, until);
}

function cleanupReleaseCache(cacheKey: string, state: ReleaseCacheState): void {
    pruneExpiredAmbiguous(state);
    if (state.pendingGrabs.size === 0) {
        state.writes.clear();
        state.unknownWrites.clear();
    }
    if (
        totalActiveSearches(state) === 0 &&
        !state.exclusive &&
        state.waiters.length === 0 &&
        !state.grabTurnActive &&
        state.grabTurnWaiters.length === 0 &&
        state.pendingGrabs.size === 0 &&
        state.ambiguousUntil.size === 0 &&
        state.ambiguousGrabUntil.size === 0
    ) {
        releaseCaches.delete(cacheKey);
    }
}

function pruneStaleWrites(state: ReleaseCacheState): void {
    if (state.pendingGrabs.size === 0) {
        state.writes.clear();
        state.unknownWrites.clear();
        return;
    }
    let minStart = Infinity;
    for (const startSeq of state.pendingGrabs.values()) {
        if (startSeq < minStart) minStart = startSeq;
    }
    for (const [key, byScope] of state.writes) {
        for (const [scope, seq] of byScope) {
            if (seq <= minStart) byScope.delete(scope);
        }
        if (byScope.size === 0) state.writes.delete(key);
    }
    for (const [scope, seq] of state.unknownWrites) {
        if (seq <= minStart) state.unknownWrites.delete(scope);
    }
}

function removeWaiter<T>(list: T[], waiter: T): void {
    const idx = list.indexOf(waiter);
    if (idx !== -1) list.splice(idx, 1);
}

function wakeReleaseCache(cacheKey: string, state: ReleaseCacheState): void {
    if (state.exclusive) return;
    while (state.waiters.length > 0) {
        const head = state.waiters[0]!;
        if (head.kind === 'exclusive') {
            if (hasOtherActiveSearches(state, head.scope)) return;
            state.waiters.shift();
            // Mark exclusive before resolving the waiter so no shared search can slip in ahead of it.
            state.exclusive = true;
            head.wake();
            return;
        }
        state.waiters.shift();
        incrementActiveScope(state, head.scope);
        head.wake();
    }
    cleanupReleaseCache(cacheKey, state);
}

function releaseGrabTurn(cacheKey: string, state: ReleaseCacheState): void {
    const next = state.grabTurnWaiters.shift();
    if (next !== undefined) {
        next.wake();
        return;
    }
    state.grabTurnActive = false;
    cleanupReleaseCache(cacheKey, state);
}

async function acquireSharedSearch(cacheKey: string, service: string, scope: string): Promise<ReleaseCacheState> {
    const signal = searchSignalStorage.getStore();
    const aborted = (): boolean => signal?.aborted === true;
    if (aborted()) {
        throw new Error(`the request was cancelled before searching for releases on ${service}`);
    }

    const state = getReleaseCache(cacheKey);
    if (hasOtherAmbiguousGrab(state, scope)) {
        cleanupReleaseCache(cacheKey, state);
        throw ambiguousGrabBlocksSearchError(service);
    }
    if (!state.exclusive && state.waiters.length === 0) {
        incrementActiveScope(state, scope);
        return state;
    }

    const deadline = performance.now() + RELEASE_SEARCH_TIMEOUT_MS;
    const outcome = await new Promise<'acquired' | 'cancelled' | 'timeout'>(resolve => {
        const waiter: ReleaseWaiter = {
            kind: 'shared',
            scope,
            wake: () => settle('acquired')
        };
        const settle = (result: 'acquired' | 'cancelled' | 'timeout'): void => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            if (result !== 'acquired') removeWaiter(state.waiters, waiter);
            resolve(result);
        };
        const onAbort = (): void => settle('cancelled');
        const timer = setTimeout(() => settle('timeout'), RELEASE_SEARCH_TIMEOUT_MS);
        signal?.addEventListener('abort', onAbort, { once: true });
        state.waiters.push(waiter);
    });

    if (outcome === 'cancelled') {
        wakeReleaseCache(cacheKey, state);
        throw new Error(`the request was cancelled while waiting to search for releases on ${service}`);
    }
    if (outcome === 'timeout') {
        wakeReleaseCache(cacheKey, state);
        throw new ServiceError(
            'Timeout',
            service,
            `release search on ${service} waited more than ${RELEASE_SEARCH_TIMEOUT_MS / 1000}s behind an active grab`,
            { remedy: 'Wait for the active grab to finish, then try again.', preflight: true }
        );
    }
    if (aborted()) {
        releaseSharedSearch(cacheKey, state, scope);
        throw new Error(`the request was cancelled while waiting to search for releases on ${service}`);
    }
    if (performance.now() >= deadline) {
        releaseSharedSearch(cacheKey, state, scope);
        throw new ServiceError(
            'Timeout',
            service,
            `release search on ${service} waited more than ${RELEASE_SEARCH_TIMEOUT_MS / 1000}s behind an active grab`,
            { remedy: 'Wait for the active grab to finish, then try again.', preflight: true }
        );
    }
    if (hasOtherAmbiguousGrab(state, scope)) {
        releaseSharedSearch(cacheKey, state, scope);
        throw ambiguousGrabBlocksSearchError(service);
    }
    return state;
}

function releaseSharedSearch(cacheKey: string, state: ReleaseCacheState, scope: string): void {
    decrementActiveScope(state, scope);
    wakeReleaseCache(cacheKey, state);
}

function releaseExclusiveGrab(cacheKey: string, state: ReleaseCacheState): void {
    state.exclusive = false;
    wakeReleaseCache(cacheKey, state);
}

type ArrGrabExclusiveOutcome<T> =
    | { acquired: true; value: T }
    | { acquired: false; why: 'cancelled' | 'timeout' };

type ArrGrabGuard = {
    /**
     * Serializes only the post-search finalize phase of grabs on this backend
     * (never blocks reads or non-grab writes), preventing two colliding grabs
     * from ping-ponging while draining/re-searching outside the write lane.
     */
    withGrabTurn: <T>(signal: AbortSignal | undefined, fn: () => Promise<T>) => Promise<ArrGrabExclusiveOutcome<T>>;
    /** Waits for active searches on other scopes to drain and runs `fn` while no new search can start. */
    withExclusive: <T>(
        scope: string,
        signal: AbortSignal | undefined,
        fn: () => Promise<T>
    ) => Promise<ArrGrabExclusiveOutcome<T>>;
    /**
     * Non-blocking exclusive claim for use inside the write lane once draining
     * and any re-search have completed outside the lane.
     */
    tryAcquireExclusive: (scope: string) => (() => void) | undefined;
    /** True while any search for a different scope is currently active on this backend. */
    hasOtherActiveSearches: (scope: string) => boolean;
    /** True if a search for a different scope ended ambiguously and may still be executing on the server. */
    hasAmbiguousSearch: (scope: string) => boolean;
    /** True if a grab POST for a different scope ended ambiguously and may still read the release cache. */
    hasAmbiguousGrab: (scope: string) => boolean;
    /** True if any search for a different scope may have written `(indexerId, guid)` after this grab's latest search started. */
    wasOverwritten: (scope: string, indexerId: number, guid: string) => boolean;
    /** Advances this grab's baseline seq right before an exclusive re-search so older overwrites are cleared. */
    markRefreshed: () => void;
    /** Releases tracking state for this grab; always call in `finally`. */
    finish: () => void;
};

/** Exact query scope key that `readReleases` records for a Radarr, Sonarr, Whisparr or Lidarr search. */
export function arrReleaseScopeKey(type: 'radarr' | 'sonarr' | 'whisparr' | 'lidarr', opts: ReleaseScope): string {
    if (type === 'radarr') return `movieId=${Number(opts.id)}`;
    if (type === 'lidarr') return opts.album !== undefined ? `albumId=${Number(opts.album)}` : `artistId=${Number(opts.id)}`;
    return opts.episode !== undefined ? `episodeId=${Number(opts.episode)}` : `seriesId=${Number(opts.id)}&seasonNumber=${opts.season}`;
}

/**
 * Starts release-cache overwrite tracking for one confirmed *arr `grab_release`.
 * Call before the pre-lane `findReleases` search and always call `finish()` in `finally`.
 */
export function beginArrGrab(cacheKey: string): ArrGrabGuard {
    const state = getReleaseCache(cacheKey);
    const token = Symbol(`grab:${cacheKey}`);
    let startSeq = ++state.seq;
    state.pendingGrabs.set(token, startSeq);

    const hasOtherActive = (scope: string): boolean => hasOtherActiveSearches(state, scope);

    const hasAmbiguousSearch = (scope: string): boolean => {
        const now = performance.now();
        pruneExpiredAmbiguous(state, now);
        for (const [otherScope, until] of state.ambiguousUntil) {
            if (otherScope !== scope && until > now) return true;
        }
        return false;
    };

    const hasAmbiguousGrab = (scope: string): boolean => hasOtherAmbiguousGrab(state, scope);

    const wasOverwritten = (scope: string, indexerId: number, guid: string): boolean => {
        for (const [otherScope, failedSeq] of state.unknownWrites) {
            if (otherScope !== scope && failedSeq > startSeq) return true;
        }
        const byScope = state.writes.get(releaseKey(indexerId, guid));
        if (byScope !== undefined) {
            for (const [otherScope, writtenSeq] of byScope) {
                if (otherScope !== scope && writtenSeq > startSeq) return true;
            }
        }
        return false;
    };

    const markRefreshed = (): void => {
        startSeq = ++state.seq;
        state.pendingGrabs.set(token, startSeq);
        pruneStaleWrites(state);
    };

    const tryAcquireExclusive = (scope: string): (() => void) | undefined => {
        if (state.exclusive || hasOtherActiveSearches(state, scope) || state.waiters.length > 0) return undefined;
        state.exclusive = true;
        let released = false;
        return () => {
            if (released) return;
            released = true;
            releaseExclusiveGrab(cacheKey, state);
        };
    };

    const withGrabTurn = async <T>(
        signal: AbortSignal | undefined,
        fn: () => Promise<T>
    ): Promise<ArrGrabExclusiveOutcome<T>> => {
        const aborted = (): boolean => signal?.aborted === true;
        if (aborted()) return { acquired: false, why: 'cancelled' };
        if (!state.grabTurnActive) {
            state.grabTurnActive = true;
        } else {
            const deadline = performance.now() + RELEASE_SEARCH_TIMEOUT_MS;
            const waitOutcome = await new Promise<'acquired' | 'cancelled' | 'timeout'>(resolve => {
                const waiter: GrabTurnWaiter = { wake: () => settle('acquired') };
                const settle = (outcome: 'acquired' | 'cancelled' | 'timeout'): void => {
                    clearTimeout(timer);
                    signal?.removeEventListener('abort', onAbort);
                    if (outcome !== 'acquired') removeWaiter(state.grabTurnWaiters, waiter);
                    resolve(outcome);
                };
                const onAbort = (): void => settle('cancelled');
                const timer = setTimeout(() => settle('timeout'), RELEASE_SEARCH_TIMEOUT_MS);
                signal?.addEventListener('abort', onAbort, { once: true });
                state.grabTurnWaiters.push(waiter);
            });
            if (waitOutcome !== 'acquired') {
                cleanupReleaseCache(cacheKey, state);
                return { acquired: false, why: waitOutcome };
            }
            if (aborted()) {
                releaseGrabTurn(cacheKey, state);
                return { acquired: false, why: 'cancelled' };
            }
            if (performance.now() >= deadline) {
                releaseGrabTurn(cacheKey, state);
                return { acquired: false, why: 'timeout' };
            }
        }

        try {
            const value = await fn();
            return { acquired: true, value };
        } finally {
            releaseGrabTurn(cacheKey, state);
        }
    };

    const withExclusive = async <T>(
        scope: string,
        signal: AbortSignal | undefined,
        fn: () => Promise<T>
    ): Promise<ArrGrabExclusiveOutcome<T>> => {
        const aborted = (): boolean => signal?.aborted === true;
        if (aborted()) return { acquired: false, why: 'cancelled' };
        if (!state.exclusive && !hasOtherActiveSearches(state, scope) && state.waiters.length === 0) {
            state.exclusive = true;
        } else {
            const deadline = performance.now() + RELEASE_SEARCH_TIMEOUT_MS;
            const waitOutcome = await new Promise<'acquired' | 'cancelled' | 'timeout'>(resolve => {
                const waiter: ReleaseWaiter = {
                    kind: 'exclusive',
                    scope,
                    wake: () => settle('acquired')
                };
                const settle = (outcome: 'acquired' | 'cancelled' | 'timeout'): void => {
                    clearTimeout(timer);
                    signal?.removeEventListener('abort', onAbort);
                    if (outcome !== 'acquired') removeWaiter(state.waiters, waiter);
                    resolve(outcome);
                };
                const onAbort = (): void => settle('cancelled');
                const timer = setTimeout(() => settle('timeout'), RELEASE_SEARCH_TIMEOUT_MS);
                signal?.addEventListener('abort', onAbort, { once: true });
                state.waiters.push(waiter);
            });
            if (waitOutcome !== 'acquired') {
                wakeReleaseCache(cacheKey, state);
                return { acquired: false, why: waitOutcome };
            }
            if (aborted()) {
                releaseExclusiveGrab(cacheKey, state);
                return { acquired: false, why: 'cancelled' };
            }
            if (performance.now() >= deadline) {
                releaseExclusiveGrab(cacheKey, state);
                return { acquired: false, why: 'timeout' };
            }
        }

        try {
            const value = await exclusiveHolder.run(cacheKey, fn);
            return { acquired: true, value };
        } finally {
            releaseExclusiveGrab(cacheKey, state);
        }
    };

    let finished = false;
    const finish = (): void => {
        if (finished) return;
        finished = true;
        state.pendingGrabs.delete(token);
        pruneStaleWrites(state);
        cleanupReleaseCache(cacheKey, state);
    };

    return {
        withGrabTurn,
        withExclusive,
        tryAcquireExclusive,
        hasOtherActiveSearches: hasOtherActive,
        hasAmbiguousSearch,
        hasAmbiguousGrab,
        wasOverwritten,
        markRefreshed,
        finish
    };
}

type RawLanguage = { id?: number; name?: string };

type RawRelease = {
    guid?: string;
    indexerId?: number;
    indexer?: string;
    title?: string;
    size?: number;
    seeders?: number;
    age?: number;
    quality?: { quality?: { name?: string } };
    languages?: RawLanguage[];
    protocol?: string;
    rejected?: boolean;
    rejections?: string[];
};

export async function findArrReleases(
    http: ServiceHttp,
    service: string,
    kind: 'movie' | 'series' | 'site',
    opts: ReleaseScope
): Promise<ReleaseCandidate[]> {
    // Refused rather than dropped: without it the search would cover the
    // whole film or series, which is not what was asked for.
    if (opts.album !== undefined) {
        throw new ServiceError('NotFound', service, '`album` is a Lidarr option', {
            remedy: 'Only a Lidarr artist has albums. Scope a Sonarr or Whisparr search with `season` or `episode`, and a Radarr one with neither.'
        });
    }
    if (kind === 'movie' && (opts.season !== undefined || opts.episode !== undefined)) {
        throw new ServiceError('NotFound', service, `${service} has no seasons or episodes: that scope is Sonarr-only`, {
            remedy: 'Drop `season` and `episode` for a Radarr search, or point it at a configured Sonarr instance.'
        });
    }
    if (opts.season !== undefined && opts.episode !== undefined) {
        throw new ServiceError('NotFound', service, '`season` and `episode` were both given', {
            remedy: 'They are different scopes: send one. `episode` searches that episode alone; `season` searches every episode in the season.'
        });
    }

    // Ids go into a query string, so they are checked here rather than
    // encoded: `0` or `abc` would search for nothing and answer an empty list.
    const itemId = arrItemId(service, kind, opts.id);
    const episodeId =
        opts.episode === undefined ? undefined : arrItemId(service, kind === 'site' ? 'scene' : 'episode', opts.episode);

    // Sonarr 4 and Whisparr V2 answer a bare `seriesId` with their RSS feed,
    // releases for any series, and Sonarr 5 with a 400: neither has a
    // whole-series search. Fanning out per season would cost a sweep each.
    if (kind !== 'movie' && opts.season === undefined && episodeId === undefined) {
        throw new ServiceError('NotFound', service, `${service} cannot search a whole ${kind} for releases`, {
            remedy: 'Pass `season` to search one season, or `episode` to search one episode (a single indexer search).'
        });
    }

    // Sonarr runs one indexer search per episode, so a season search costs
    // that many sweeps; `episodeId` alone is a single one.
    const query =
        kind === 'movie'
            ? `movieId=${itemId}`
            : episodeId !== undefined
              ? `episodeId=${episodeId}`
              : `seriesId=${itemId}&seasonNumber=${opts.season}`;

    return readReleases(http, service, query);
}

/**
 * Lidarr's interactive search: the artist, or one album of it. Lidarr's
 * `ReleaseController` takes `albumId` or `artistId`, and answers its RSS feed
 * when it gets neither, so the adapter checks the ids before this is reached.
 */
export async function findLidarrReleases(
    http: ServiceHttp,
    service: string,
    opts: { artistId: number; albumId?: number }
): Promise<ReleaseCandidate[]> {
    return readReleases(
        http,
        service,
        opts.albumId === undefined ? `artistId=${opts.artistId}` : `albumId=${opts.albumId}`
    );
}

async function readReleases(http: ServiceHttp, service: string, query: string): Promise<ReleaseCandidate[]> {
    const cacheKey = http.endpointKey;
    const ownsExclusive = exclusiveHolder.getStore() === cacheKey;
    const state = ownsExclusive ? getReleaseCache(cacheKey) : await acquireSharedSearch(cacheKey, service, query);
    if (ownsExclusive && hasOtherAmbiguousGrab(state, query)) {
        throw ambiguousGrabBlocksSearchError(service);
    }
    const signal = searchSignalStorage.getStore();
    const startedAt = performance.now();

    try {
        // `retry: false`: the default timeout retry re-issues the whole request,
        // which here means a second full synchronous poll of every configured
        // indexer stacked on the first: the exact "starts a second sweep" this
        // tool's own description warns a caller against causing by retrying.
        const raw = await http.get<RawRelease[]>(`${http.apiRoot}/release?${query}`, {
            timeoutMs: RELEASE_SEARCH_TIMEOUT_MS,
            retry: false,
            ...(signal === undefined ? {} : { signal })
        });

        // Every other adapter guards its top-level shape before iterating it;
        // this one did not, and a non-array body (an error page, a changed
        // response shape) would throw a bare TypeError out of `.filter` instead
        // of the ServiceError vocabulary every other failure here uses.
        if (!Array.isArray(raw)) {
            throw new ServiceError('UpstreamError', service, `${http.apiRoot}/release did not return an array`, { status: 200 });
        }

        const fence = fencer(service);

        const candidates = raw
            .filter(
                (r): r is RawRelease & { guid: string; indexerId: number } =>
                    typeof r.guid === 'string' && typeof r.indexerId === 'number'
            )
            .map(r => ({
                service,
                // Not fenced: a future grab tool needs this verbatim (its
                // own type comment says as much), but it is still an indexer-chosen
                // string, stripped of the code points that let one render as
                // something it is not.
                guid: sanitizeGuid(r.guid),
                indexerId: r.indexerId,
                indexer: fence(r.indexer ?? '', 'indexer'),
                title: fence(r.title ?? '', 'title'),
                ...(r.size === undefined ? {} : { sizeBytes: r.size }),
                ...(r.seeders === undefined ? {} : { seeders: r.seeders }),
                ...(r.age === undefined ? {} : { age: r.age }),
                ...(r.quality?.quality?.name === undefined ? {} : { quality: r.quality.quality.name }),
                ...(r.languages?.[0]?.name === undefined ? {} : { language: r.languages[0].name }),
                ...(r.protocol === undefined ? {} : { protocol: protocolName(r.protocol) }),
                rejected: r.rejected ?? false,
                rejections: (r.rejections ?? []).map(reason => fence(reason, 'rejection'))
            }));

        if (state.pendingGrabs.size > 0) {
            const completedSeq = ++state.seq;
            for (const c of candidates) {
                const key = releaseKey(c.indexerId, c.guid);
                let byScope = state.writes.get(key);
                if (byScope === undefined) {
                    byScope = new Map();
                    state.writes.set(key, byScope);
                }
                byScope.set(query, completedSeq);
            }
        }

        return candidates;
    } catch (err) {
        if (isAmbiguousTransportError(err)) {
            // A timed-out, mid-flight-aborted, socket-dropped, or gateway-cut
            // (502/504) search may still be executing on the *arr server after
            // this call returns, so it could overwrite the cache even after an
            // exclusive re-search. Hold a monotonic window measured from search
            // start (with at least one full search timeout remaining) so grabs
            // for other scopes refuse unspent until it clears.
            const until = Math.max(
                startedAt + AMBIGUOUS_SEARCH_COOLDOWN_MS,
                performance.now() + RELEASE_SEARCH_TIMEOUT_MS
            );
            const prev = state.ambiguousUntil.get(query) ?? 0;
            if (until > prev) state.ambiguousUntil.set(query, until);
        } else if (state.pendingGrabs.size > 0 && !(err instanceof ServiceError && err.preflight === true)) {
            state.unknownWrites.set(query, ++state.seq);
        }
        throw err;
    } finally {
        if (!ownsExclusive) releaseSharedSearch(cacheKey, state, query);
    }
}

/**
 * Sends one already-listed release to the download client.
 *
 * `discardBody`: every *arr answers a successful grab with the release
 * echoed back, and nothing here reads it. A guid the indexer no longer serves
 * answers 404, which is the failure this cannot distinguish from a bad path:
 * so `grab_release` re-runs the search first and refuses before reaching here.
 */
export async function grabArrRelease(
    http: ServiceHttp,
    opts: { guid: string; indexerId: number },
    timeoutMs?: number
): Promise<void> {
    await http.post(
        `${http.apiRoot}/release`,
        { guid: opts.guid, indexerId: opts.indexerId },
        true,
        timeoutMs === undefined ? undefined : { timeoutMs }
    );
}

/**
 * Lidarr's grab answers only once it has fetched the release from the indexer
 * and handed it to the download client. Live on 3.1.6, that ran past the 10s
 * default: the release was grabbed and the tool reported a timeout, which
 * invites a retry that grabs it twice. So it gets the release-search timeout,
 * and a timeout that still happens says the grab may have gone through.
 */
export async function grabLidarrRelease(
    http: ServiceHttp,
    service: string,
    opts: { guid: string; indexerId: number }
): Promise<void> {
    try {
        await grabArrRelease(http, opts, RELEASE_SEARCH_TIMEOUT_MS);
    } catch (err) {
        if (err instanceof ServiceError && err.kind === 'Timeout' && err.preflight !== true) {
            throw new ServiceError('Timeout', service, err.detail, {
                remedy: `The grab may still have gone through: ${service} answers only after handing the release to the download client. Check get_queue or get_history before grabbing again, or it may download twice.`,
                cause: err,
                ...(err.ambiguous === undefined ? {} : { ambiguous: err.ambiguous })
            });
        }
        throw err;
    }
}
