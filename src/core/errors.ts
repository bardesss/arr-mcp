import {
    maskPasskeyRunsAcrossPercent,
    maskedHost,
    safeUrlHost,
    scrubErrorStack,
    scrubErrorUrls,
    scrubWholeUrlValue,
    shownValue
} from './pastedUrl.ts';

export type ServiceErrorKind =
    | 'Unreachable'
    | 'AuthFailed'
    | 'NotFound'
    | 'RateLimited'
    | 'Timeout'
    | 'VersionUnsupported'
    | 'PermissionDenied'
    | 'InvalidRequest'
    | 'UpstreamError';

const PROSE: Record<ServiceErrorKind, string> = {
    Unreachable: 'unreachable',
    AuthFailed: 'auth failed',
    NotFound: 'not found',
    RateLimited: 'rate limited',
    Timeout: 'timed out',
    VersionUnsupported: 'version unsupported',
    // The only kind that is not a fault of the service. It reads as
    // "radarr permission denied: destructive writes are disabled for radarr",
    // which is repetitive but keeps every error one shape, and the service
    // name is what tells the model *whose* config to change.
    PermissionDenied: 'permission denied',
    // Arguments arr-mcp refused before asking the service anything, or a request
    // the target's current state rules out. Not `NotFound`, which would read as
    // if the instance itself were missing.
    InvalidRequest: 'invalid request',
    UpstreamError: 'upstream error'
};

function formatServiceError(kind: ServiceErrorKind, service: string, detail: string, remedy?: string): string {
    const base = `${service} ${PROSE[kind]}: ${detail}`;
    return remedy ? `${base.replace(/\.$/, '')}. ${remedy}` : base;
}

/**
 * A model told *why* something failed reports it; a model handed an opaque
 * error invents an explanation. The remedy therefore lives
 * in `.message` itself: every path that throws
 * this error is caught somewhere as a plain `Error`, and the only field a
 * generic catcher reads is `.message`, including the MCP SDK's own tool
 * dispatch loop, which builds its error result from `error.message` alone.
 * `.message` never includes a stack trace, and never the underlying cause,
 * which stays available for logs via `.cause`.
 */
export class ServiceError extends Error {
    readonly kind: ServiceErrorKind;
    readonly service: string;
    readonly detail: string;
    readonly remedy: string | undefined;
    /** Set by IdentityResolver when no configured or named user exists, so
     *  that refusal is not mistaken for an HTTP 404 from the user listing. */
    readonly reason: 'unknown_user' | undefined;
    /** The HTTP status the service answered with, when that is what failed. */
    readonly status: number | undefined;
    /** True when the failure happened before any HTTP request reached the service (breaker open, DNS, ECONNREFUSED, TLS handshake). */
    readonly preflight: boolean | undefined;
    /** True when the service accepted the request (e.g. HTTP 2xx) but the response body could not be read or parsed. */
    readonly ambiguous: boolean | undefined;

    constructor(
        kind: ServiceErrorKind,
        service: string,
        detail: string,
        opts?: { remedy?: string; cause?: unknown; reason?: 'unknown_user'; status?: number; preflight?: boolean; ambiguous?: boolean }
    ) {
        super(
            formatServiceError(kind, service, detail, opts?.remedy),
            opts?.cause !== undefined ? { cause: opts.cause } : undefined
        );
        this.name = 'ServiceError';
        this.kind = kind;
        this.service = service;
        this.detail = detail;
        this.remedy = opts?.remedy;
        this.reason = opts?.reason;
        this.status = opts?.status;
        this.preflight = opts?.preflight;
        this.ambiguous = opts?.ambiguous;
    }
}

const OUTAGE_KINDS: ReadonlySet<ServiceErrorKind> = new Set(['Unreachable', 'Timeout', 'RateLimited', 'UpstreamError']);

/**
 * A service that did not answer, as opposed to one that refused or a config
 * that names nobody. A read degrades on the first; the second reaches the
 * caller as an error, since retrying a refusal changes nothing.
 */
export const isOutage = (err: unknown): boolean => err instanceof ServiceError && OUTAGE_KINDS.has(err.kind);

/** Origin only: a redirect target's path or query can carry anything. */
export function redirectedElsewhere(service: string, origin: string): ServiceError {
    return new ServiceError('UpstreamError', service, `redirected to another host (${scrubErrorUrls(origin)})`, {
        remedy: 'Set its url in the config to the address it redirects to.'
    });
}

/**
 * Strips any query string or fragment, scrubs embedded URLs, and masks any
 * segment of a URL path that looks like a secret key or passkey (matching
 * across valid `%HH` escapes without decoding unrelated escapes such as `%0A`
 * or failing on malformed sequences such as `%zz`).
 */
export function maskPathname(pathname: string): string {
    const stripped = pathname.replace(/[?#][\s\S]*$/, '');
    const scrubbed = scrubErrorUrls(stripped);
    return scrubbed.split('/').map(maskPasskeyRunsAcrossPercent).join('/');
}

/** Extracts host[:port] with any passkey-like run masked, matching the error message scrub. */
function safeHost(url: string): string {
    const host = safeUrlHost(url);
    if (host !== undefined) return host;
    // An unparseable URL (e.g. containing a space) must never echo its path or query.
    if (shownValue(url) !== url || /^[a-z][a-z0-9+.-]*:/i.test(url.trim())) return '(a URL, left out)';
    return maskPasskeyRunsAcrossPercent(scrubErrorUrls(url.replace(/[?#][\s\S]*$/, '')));
}

const ERROR_META_KEYS = ['code', 'errno', 'syscall', 'address', 'port', 'hostname', 'host', 'servername', 'input'] as const;

type HostMask = { patterns: readonly { lower: string; regex: RegExp }[]; masked: string } | undefined;

/** Extracts the raw written hostname from a URL string without percent-decoding it. */
function extractRawWrittenHostname(url: string): string | undefined {
    const scheme = /^[a-z][a-z0-9+.-]*:[/\\]*/i.exec(url);
    if (scheme === null) return undefined;
    const afterScheme = url.slice(scheme[0].length);
    const delim = afterScheme.search(/[/\\?#]/);
    const authority = delim === -1 ? afterScheme : afterScheme.slice(0, delim);
    const at = authority.lastIndexOf('@');
    const hostPort = at === -1 ? authority : authority.slice(at + 1);
    if (hostPort === '') return undefined;
    if (hostPort.startsWith('[')) {
        const close = hostPort.indexOf(']');
        return close === -1 ? undefined : hostPort.slice(0, close + 1);
    }
    const colon = hostPort.indexOf(':');
    return colon === -1 ? hostPort : hostPort.slice(0, colon);
}

function stripPort(hostPort: string): string {
    if (hostPort.startsWith('[')) {
        const close = hostPort.indexOf(']');
        return close === -1 ? hostPort : hostPort.slice(0, close + 1);
    }
    const colon = hostPort.indexOf(':');
    return colon === -1 ? hostPort : hostPort.slice(0, colon);
}

function buildHostMask(url: string): HostMask {
    const parsed = URL.parse(url);
    if (parsed === null || parsed.hostname === '') return undefined;
    const canonical = parsed.hostname.toLowerCase();
    const safeHostWithPort = safeUrlHost(url);
    const safeHostname = safeHostWithPort !== undefined ? stripPort(safeHostWithPort).toLowerCase() : undefined;
    const masked = safeHostname !== undefined && safeHostname !== canonical ? safeHostname : maskedHost(canonical);
    const rawHost = extractRawWrittenHostname(url)?.toLowerCase();
    const patterns: string[] = [];
    if (masked !== canonical) patterns.push(canonical);
    if (
        rawHost !== undefined &&
        rawHost !== '' &&
        rawHost !== canonical &&
        (masked !== canonical || maskPasskeyRunsAcrossPercent(rawHost) !== rawHost)
    ) {
        patterns.push(rawHost);
    }
    if (patterns.length === 0) return undefined;
    patterns.sort((a, b) => b.length - a.length);
    return {
        patterns: patterns.map(lower => ({
            lower,
            regex: new RegExp(lower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')
        })),
        masked
    };
}

function applyHostMask(text: string, hostMask: HostMask): string {
    if (hostMask === undefined) return text;
    let out = text;
    for (const { lower, regex } of hostMask.patterns) {
        if (out.toLowerCase().includes(lower)) {
            out = out.replaceAll(regex, () => hostMask.masked);
        }
    }
    return out;
}

function scrubCauseString(text: string, hostMask: HostMask): string {
    return applyHostMask(scrubErrorUrls(text), hostMask);
}

function scrubCauseStack(stack: string, hostMask: HostMask, rawMessage?: string, scrubbedMessage?: string): string {
    return applyHostMask(scrubErrorStack(stack, rawMessage, scrubbedMessage), hostMask);
}

function isUrlLikeInput(value: string, parentCode: unknown): boolean {
    if (parentCode === 'ERR_INVALID_URL') return true;
    if (shownValue(value) !== value) return true;
    const trimmed = value.trim();
    return /^(?:https?|wss?|ftp):[^\s]/i.test(trimmed) || /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
}

function scrubPropertyString(
    key: string,
    value: string,
    parentCode: unknown,
    hostMask: HostMask,
    rawMessage?: string,
    scrubbedMessage?: string
): string {
    if (key === 'stack') return scrubCauseStack(value, hostMask, rawMessage, scrubbedMessage);
    if (key === 'hostname' || key === 'host' || key === 'servername') {
        return applyHostMask(maskedHost(scrubErrorUrls(value)), hostMask);
    }
    if (key === 'input' && isUrlLikeInput(value, parentCode)) return scrubWholeUrlValue(value);
    return scrubCauseString(value, hostMask);
}

function copyMetaProperty(
    target: Record<string, unknown>,
    source: object,
    key: string,
    scrubbed: unknown
): void {
    const desc = Object.getOwnPropertyDescriptor(source, key);
    if (desc !== undefined && !desc.enumerable) {
        Object.defineProperty(target, key, {
            value: scrubbed,
            writable: true,
            enumerable: false,
            configurable: true
        });
    } else {
        target[key] = scrubbed;
    }
}

/** Caps cause/object recursion depth so pathological 8,000-link chains never overflow pino's stack. */
const MAX_CAUSE_DEPTH = 64;

function safeGet(rec: Record<string, unknown>, key: string): { ok: true; value: unknown } | { ok: false; value: undefined } {
    try {
        return { ok: true, value: rec[key] };
    } catch {
        return { ok: false, value: undefined };
    }
}

function readNativeUrlHref(value: URL): string | undefined {
    try {
        return URL.prototype.toJSON.call(value);
    } catch {
        return undefined;
    }
}

function readNativeDateIso(value: Date): string {
    try {
        return Date.prototype.toISOString.call(value);
    } catch {
        return '(invalid date)';
    }
}

function wrapCallableCause(
    owner: object,
    origCause: () => unknown,
    hostMask: HostMask,
    seen: WeakMap<object, unknown>,
    depth: number
): () => unknown {
    let called = false;
    let cached: unknown;
    return () => {
        if (!called) {
            called = true;
            if (depth >= MAX_CAUSE_DEPTH) {
                cached = new Error('(nested error truncated)');
            } else {
                try {
                    cached = cloneScrubbedCause(origCause.call(owner), hostMask, seen, new Set([owner]), depth + 1);
                } catch {
                    cached = undefined;
                }
            }
        }
        return cached;
    };
}

function needsCauseScrub(value: unknown, hostMask: HostMask, seen: WeakSet<object>, depth = 0): boolean {
    if (typeof value === 'string') return scrubCauseString(value, hostMask) !== value;
    if (typeof value === 'symbol') return true;
    if (typeof value !== 'object' || value === null) return false;
    if (depth >= MAX_CAUSE_DEPTH) return true;
    if (seen.has(value)) return true;
    seen.add(value);
    if (value instanceof URL) {
        const toJsonRead = safeGet(value as unknown as Record<string, unknown>, 'toJSON');
        const nativeHref = readNativeUrlHref(value);
        return (
            !toJsonRead.ok ||
            toJsonRead.value !== URL.prototype.toJSON ||
            Object.prototype.hasOwnProperty.call(value, 'href') ||
            Object.keys(value).length > 0 ||
            nativeHref === undefined ||
            scrubCauseString(nativeHref, hostMask) !== nativeHref
        );
    }
    if (value instanceof Date) {
        const toJsonRead = safeGet(value as unknown as Record<string, unknown>, 'toJSON');
        const toIsoRead = safeGet(value as unknown as Record<string, unknown>, 'toISOString');
        return (
            !toJsonRead.ok ||
            toJsonRead.value !== Date.prototype.toJSON ||
            !toIsoRead.ok ||
            toIsoRead.value !== Date.prototype.toISOString
        );
    }

    const rec = value as Record<string, unknown>;
    const toJsonRead = safeGet(rec, 'toJSON');
    if (!toJsonRead.ok || typeof toJsonRead.value === 'function') return true;

    if (Array.isArray(value)) {
        return value.some(item => needsCauseScrub(item, hostMask, seen, depth + 1));
    }

    const codeRead = safeGet(rec, 'code');
    if (!codeRead.ok) return true;
    const parentCode = codeRead.value;
    const msgRead = safeGet(rec, 'message');
    if (!msgRead.ok) return true;
    const isErrorLike = value instanceof Error || typeof msgRead.value === 'string';
    const rawMessage = typeof msgRead.value === 'string' ? msgRead.value : undefined;
    const scrubbedMessage = rawMessage !== undefined ? scrubCauseString(rawMessage, hostMask) : undefined;

    if (isErrorLike) {
        if (!Object.isExtensible(value)) return true;
        const ctorRead = safeGet(rec, 'constructor');
        if (!ctorRead.ok) return true;
        if (typeof ctorRead.value === 'function' || (typeof ctorRead.value === 'object' && ctorRead.value !== null)) {
            const ctorNameRead = safeGet(ctorRead.value as Record<string, unknown>, 'name');
            if (!ctorNameRead.ok) return true;
            if (typeof ctorNameRead.value === 'string') {
                if (scrubCauseString(ctorNameRead.value, hostMask) !== ctorNameRead.value) return true;
            } else if (ctorNameRead.value !== undefined) {
                return true;
            }
        }
        if (rawMessage !== undefined && scrubbedMessage !== rawMessage) return true;
        if (rawMessage === undefined && msgRead.value !== undefined && needsCauseScrub(msgRead.value, hostMask, seen, depth + 1)) {
            return true;
        }
        const nameRead = safeGet(rec, 'name');
        if (!nameRead.ok) return true;
        if (typeof nameRead.value === 'string') {
            if (scrubCauseString(nameRead.value, hostMask) !== nameRead.value) return true;
        } else if (nameRead.value !== undefined && needsCauseScrub(nameRead.value, hostMask, seen, depth + 1)) {
            return true;
        }
        const stackRead = safeGet(rec, 'stack');
        if (!stackRead.ok) return true;
        if (typeof stackRead.value === 'string') {
            if (scrubCauseStack(stackRead.value, hostMask, rawMessage, scrubbedMessage) !== stackRead.value) return true;
        } else if (stackRead.value !== undefined) {
            return true;
        }
        if ('cause' in value) {
            const causeRead = safeGet(rec, 'cause');
            if (!causeRead.ok || typeof causeRead.value === 'function') return true;
            if (needsCauseScrub(causeRead.value, hostMask, seen, depth + 1)) return true;
        }
        const errorsRead = safeGet(rec, 'errors');
        if (!errorsRead.ok) return true;
        if (Array.isArray(errorsRead.value)) {
            if (needsCauseScrub(errorsRead.value, hostMask, seen, depth + 1)) return true;
        }
        for (const key of ERROR_META_KEYS) {
            const metaRead = safeGet(rec, key);
            if (!metaRead.ok) return true;
            const meta = metaRead.value;
            if (typeof meta === 'string') {
                if (scrubPropertyString(key, meta, parentCode, hostMask, rawMessage, scrubbedMessage) !== meta) return true;
            } else if (meta !== undefined && typeof meta !== 'function' && needsCauseScrub(meta, hostMask, seen, depth + 1)) {
                return true;
            }
        }
    }

    for (const key in value) {
        const itemRead = safeGet(rec, key);
        if (!itemRead.ok) return true;
        const item = itemRead.value;
        if (typeof item === 'string') {
            if (scrubPropertyString(key, item, parentCode, hostMask, rawMessage, scrubbedMessage) !== item) return true;
        } else if ((key === 'cause' || key === 'toJSON') && typeof item === 'function') {
            return true;
        } else if (typeof item !== 'function' && needsCauseScrub(item, hostMask, seen, depth + 1)) {
            return true;
        }
    }
    return false;
}

function cloneScrubbedErrorsArray(
    errors: unknown[],
    hostMask: HostMask,
    seen: WeakMap<object, unknown>,
    ancestors: Set<object>,
    depth: number
): unknown[] {
    if (seen.has(errors)) {
        return ancestors.has(errors) ? ['(circular errors)'] : ['(shared errors reference)'];
    }
    const copy: unknown[] = [];
    seen.set(errors, copy);
    ancestors.add(errors);
    try {
        for (const item of errors) {
            if (typeof item === 'object' && item !== null && ancestors.has(item)) {
                copy.push('(circular error)');
            } else {
                copy.push(cloneScrubbedCause(item, hostMask, seen, ancestors, depth + 1));
            }
        }
        return copy;
    } finally {
        ancestors.delete(errors);
    }
}

/** Caps duplicate-error reference summaries so repeated references to large errors stay O(N + L). */
const MAX_DUPLICATE_ERROR_SUMMARY = 200;

function cloneScrubbedCause(
    value: unknown,
    hostMask: HostMask,
    seen: WeakMap<object, unknown>,
    ancestors: Set<object>,
    depth: number
): unknown {
    if (typeof value === 'string') return scrubCauseString(value, hostMask);
    if (typeof value === 'symbol') return scrubCauseString(String(value), hostMask);
    if (typeof value !== 'object' || value === null) return value;
    if (seen.has(value)) {
        if (ancestors.has(value)) {
            return value instanceof Error ? seen.get(value) : '(circular reference)';
        }
        if (value instanceof Error) {
            const first = seen.get(value);
            const rawDupMessage = first instanceof Error && typeof first.message === 'string' ? first.message : '';
            const dupMessage =
                rawDupMessage.length > MAX_DUPLICATE_ERROR_SUMMARY
                    ? `${rawDupMessage.slice(0, MAX_DUPLICATE_ERROR_SUMMARY)}...`
                    : rawDupMessage;
            const dup = new Error(dupMessage);
            const rawDupName = first instanceof Error && typeof first.name === 'string' && first.name !== '' ? first.name : 'Error';
            const dupName =
                rawDupName.length > MAX_DUPLICATE_ERROR_SUMMARY
                    ? `${rawDupName.slice(0, MAX_DUPLICATE_ERROR_SUMMARY)}...`
                    : rawDupName;
            dup.name = dupName;
            dup.stack =
                dupMessage !== ''
                    ? `${dupName}: ${dupMessage}\n    (duplicate error reference)`
                    : `${dupName}: (duplicate error reference)`;
            return dup;
        }
        return '(shared reference)';
    }
    if (depth >= MAX_CAUSE_DEPTH) {
        return value instanceof Error ? new Error('(nested error truncated)') : '(nested value truncated)';
    }
    if (value instanceof URL) {
        const toJsonRead = safeGet(value as unknown as Record<string, unknown>, 'toJSON');
        if (toJsonRead.ok && typeof toJsonRead.value === 'function' && toJsonRead.value !== URL.prototype.toJSON) {
            try {
                const jsonVal = (toJsonRead.value as () => unknown).call(value);
                if (jsonVal !== value) {
                    const placeholder: Record<string, unknown> = {};
                    seen.set(value, placeholder);
                    const scrubbed = cloneScrubbedCause(jsonVal, hostMask, seen, ancestors, depth + 1);
                    seen.set(value, scrubbed);
                    return scrubbed;
                }
            } catch {
                // Fall back to scrubbed native URL string instead of enumerating URL getters.
            }
        }
        const nativeHref = readNativeUrlHref(value);
        const scrubbedHref = nativeHref !== undefined ? scrubCauseString(nativeHref, hostMask) : '(a URL, left out)';
        seen.set(value, scrubbedHref);
        return scrubbedHref;
    }
    if (value instanceof Date) {
        const toJsonRead = safeGet(value as unknown as Record<string, unknown>, 'toJSON');
        const toIsoRead = safeGet(value as unknown as Record<string, unknown>, 'toISOString');
        if (
            toJsonRead.ok &&
            toJsonRead.value === Date.prototype.toJSON &&
            toIsoRead.ok &&
            toIsoRead.value === Date.prototype.toISOString
        ) {
            seen.set(value, value);
            return value;
        }
        if (!toJsonRead.ok || !toIsoRead.ok) {
            const iso = readNativeDateIso(value);
            seen.set(value, iso);
            return iso;
        }
    }

    const rec = value as Record<string, unknown>;
    const toJsonRead = safeGet(rec, 'toJSON');
    if (!(value instanceof Error) && toJsonRead.ok && typeof toJsonRead.value === 'function') {
        try {
            const jsonVal = (toJsonRead.value as () => unknown).call(value);
            if (jsonVal !== value) {
                const placeholder: Record<string, unknown> = {};
                seen.set(value, placeholder);
                const scrubbed = cloneScrubbedCause(jsonVal, hostMask, seen, ancestors, depth + 1);
                seen.set(value, scrubbed);
                return scrubbed;
            }
        } catch {
            // Fall through to plain property cloning if custom toJSON throws.
        }
    }

    ancestors.add(value);
    try {
        if (Array.isArray(value)) {
            const copy: unknown[] = [];
            seen.set(value, copy);
            for (const item of value) copy.push(cloneScrubbedCause(item, hostMask, seen, ancestors, depth + 1));
            return copy;
        }

        const codeRead = safeGet(rec, 'code');
        const parentCode = codeRead.ok ? codeRead.value : undefined;
        if (value instanceof Error) {
            const msgRead = safeGet(rec, 'message');
            const rawMessage = msgRead.ok && typeof msgRead.value === 'string' ? msgRead.value : undefined;
            const scrubbedMessage = rawMessage !== undefined ? scrubCauseString(rawMessage, hostMask) : undefined;
            const ctorMessage = scrubbedMessage ?? '';
            let copy: Error & Record<string, unknown>;
            if (value instanceof ServiceError) {
                const scrubbedDetail = scrubCauseString(value.detail, hostMask);
                const opts: {
                    remedy?: string;
                    reason?: 'unknown_user';
                    status?: number;
                    preflight?: boolean;
                    ambiguous?: boolean;
                } = {};
                if (value.remedy !== undefined) opts.remedy = scrubCauseString(value.remedy, hostMask);
                if (value.reason !== undefined) opts.reason = value.reason;
                if (value.status !== undefined) opts.status = value.status;
                if (value.preflight !== undefined) opts.preflight = value.preflight;
                if (value.ambiguous !== undefined) opts.ambiguous = value.ambiguous;
                copy = new ServiceError(value.kind, value.service, scrubbedDetail, opts) as unknown as Error &
                    Record<string, unknown>;
                if (scrubbedMessage !== undefined && copy.message !== scrubbedMessage) copy.message = scrubbedMessage;
            } else if (value instanceof AggregateError) {
                copy = new AggregateError([], ctorMessage) as unknown as Error & Record<string, unknown>;
            } else if (value instanceof TypeError) {
                copy = new TypeError(ctorMessage) as unknown as Error & Record<string, unknown>;
            } else {
                copy = new Error(ctorMessage) as unknown as Error & Record<string, unknown>;
            }
            seen.set(value, copy);
            if (rawMessage === undefined && msgRead.ok && Object.prototype.hasOwnProperty.call(value, 'message')) {
                copy.message = cloneScrubbedCause(msgRead.value, hostMask, seen, ancestors, depth + 1) as string;
            }
            const nameRead = safeGet(rec, 'name');
            if (nameRead.ok) {
                copy.name =
                    typeof nameRead.value === 'string'
                        ? scrubCauseString(nameRead.value, hostMask)
                        : (cloneScrubbedCause(nameRead.value, hostMask, seen, ancestors, depth + 1) as string);
            }
            const stackRead = safeGet(rec, 'stack');
            if (stackRead.ok) {
                if (typeof stackRead.value === 'string') {
                    copy.stack = scrubCauseStack(stackRead.value, hostMask, rawMessage, scrubbedMessage);
                } else if (stackRead.value !== undefined && Object.prototype.hasOwnProperty.call(value, 'stack')) {
                    copy.stack = cloneScrubbedCause(stackRead.value, hostMask, seen, ancestors, depth + 1) as string;
                }
            }
            if ('cause' in value) {
                const causeRead = safeGet(rec, 'cause');
                if (causeRead.ok && causeRead.value !== undefined) {
                    const origCause = causeRead.value;
                    const scrubbedCause =
                        typeof origCause === 'function'
                            ? wrapCallableCause(value, origCause as () => unknown, hostMask, seen, depth + 1)
                            : cloneScrubbedCause(origCause, hostMask, seen, ancestors, depth + 1);
                    Object.defineProperty(copy, 'cause', {
                        value: scrubbedCause,
                        writable: true,
                        enumerable: false,
                        configurable: true
                    });
                }
            }
            const errorsRead = safeGet(rec, 'errors');
            if (errorsRead.ok && Array.isArray(errorsRead.value)) {
                const scrubbedErrors = cloneScrubbedErrorsArray(errorsRead.value, hostMask, seen, ancestors, depth);
                if (copy instanceof AggregateError) {
                    for (const item of scrubbedErrors) copy.errors.push(item);
                } else {
                    Object.defineProperty(copy, 'errors', {
                        value: scrubbedErrors,
                        writable: true,
                        enumerable: false,
                        configurable: true
                    });
                }
            }
            for (const key of ERROR_META_KEYS) {
                const metaRead = safeGet(rec, key);
                if (!metaRead.ok) continue;
                const meta = metaRead.value;
                if (meta !== undefined && !(key in copy)) {
                    const scrubbedMeta =
                        typeof meta === 'string'
                            ? scrubPropertyString(key, meta, parentCode, hostMask, rawMessage, scrubbedMessage)
                            : typeof meta === 'function'
                              ? undefined
                              : cloneScrubbedCause(meta, hostMask, seen, ancestors, depth + 1);
                    if (scrubbedMeta !== undefined) copyMetaProperty(copy, value, key, scrubbedMeta);
                }
            }
            for (const key in value) {
                if (key === 'name' || key === 'message' || key === 'stack' || key === 'cause' || key === 'errors') continue;
                if (value instanceof ServiceError && (key === 'detail' || key === 'remedy')) continue;
                const itemRead = safeGet(rec, key);
                if (!itemRead.ok) continue;
                const item = itemRead.value;
                if (typeof item === 'function') continue;
                copy[key] =
                    typeof item === 'string'
                        ? scrubPropertyString(key, item, parentCode, hostMask, rawMessage, scrubbedMessage)
                        : cloneScrubbedCause(item, hostMask, seen, ancestors, depth + 1);
            }
            return copy;
        }

        const msgRead = safeGet(rec, 'message');
        const rawMessage = msgRead.ok && typeof msgRead.value === 'string' ? msgRead.value : undefined;
        const scrubbedMessage = rawMessage !== undefined ? scrubCauseString(rawMessage, hostMask) : undefined;
        const copy: Record<string, unknown> = {};
        seen.set(value, copy);
        for (const key in value) {
            const itemRead = safeGet(rec, key);
            if (!itemRead.ok) continue;
            const item = itemRead.value;
            if (key === 'cause' && typeof item === 'function') {
                copy[key] = wrapCallableCause(value, item as () => unknown, hostMask, seen, depth + 1);
            } else if (key === 'errors' && Array.isArray(item)) {
                copy[key] = cloneScrubbedErrorsArray(item, hostMask, seen, ancestors, depth);
            } else if (typeof item === 'function') {
                continue;
            } else {
                copy[key] =
                    typeof item === 'string'
                        ? scrubPropertyString(key, item, parentCode, hostMask, rawMessage, scrubbedMessage)
                        : cloneScrubbedCause(item, hostMask, seen, ancestors, depth + 1);
            }
        }
        if (rawMessage !== undefined) {
            const stackRead = safeGet(rec, 'stack');
            if (stackRead.ok && stackRead.value !== undefined && !Object.prototype.hasOwnProperty.call(copy, 'stack')) {
                Object.defineProperty(copy, 'stack', {
                    value:
                        typeof stackRead.value === 'string'
                            ? scrubCauseStack(stackRead.value, hostMask, rawMessage, scrubbedMessage)
                            : cloneScrubbedCause(stackRead.value, hostMask, seen, ancestors, depth + 1),
                    writable: true,
                    enumerable: false,
                    configurable: true
                });
            }
            if ('cause' in value && !Object.prototype.hasOwnProperty.call(copy, 'cause')) {
                const causeRead = safeGet(rec, 'cause');
                if (causeRead.ok && causeRead.value !== undefined) {
                    const origCause = causeRead.value;
                    const scrubbedCause =
                        typeof origCause === 'function'
                            ? wrapCallableCause(value, origCause as () => unknown, hostMask, seen, depth + 1)
                            : cloneScrubbedCause(origCause, hostMask, seen, ancestors, depth + 1);
                    Object.defineProperty(copy, 'cause', {
                        value: scrubbedCause,
                        writable: true,
                        enumerable: false,
                        configurable: true
                    });
                }
            }
            const errorsRead = safeGet(rec, 'errors');
            if (errorsRead.ok && Array.isArray(errorsRead.value) && !Object.prototype.hasOwnProperty.call(copy, 'errors')) {
                Object.defineProperty(copy, 'errors', {
                    value: cloneScrubbedErrorsArray(errorsRead.value, hostMask, seen, ancestors, depth),
                    writable: true,
                    enumerable: false,
                    configurable: true
                });
            }
            for (const key of ERROR_META_KEYS) {
                const metaRead = safeGet(rec, key);
                if (!metaRead.ok) continue;
                const meta = metaRead.value;
                if (meta !== undefined && !Object.prototype.hasOwnProperty.call(copy, key)) {
                    const scrubbedMeta =
                        typeof meta === 'string'
                            ? scrubPropertyString(key, meta, parentCode, hostMask, rawMessage, scrubbedMessage)
                            : typeof meta === 'function'
                              ? undefined
                              : cloneScrubbedCause(meta, hostMask, seen, ancestors, depth + 1);
                    if (scrubbedMeta !== undefined) copyMetaProperty(copy, value, key, scrubbedMeta);
                }
            }
        }
        return copy;
    } finally {
        ancestors.delete(value);
    }
}

/**
 * Returns a copy of a transport failure's cause with URLs and masked hostnames
 * scrubbed out of its messages, stacks, nested causes, `AggregateError` children
 * and string fields (such as Node's `input` on `ERR_INVALID_URL` and `hostname`
 * on `ENOTFOUND`), or the original value when nothing needed scrubbing.
 */
function scrubCause(cause: unknown, hostMask: HostMask): unknown {
    if (!needsCauseScrub(cause, hostMask, new WeakSet(), 0)) return cause;
    return cloneScrubbedCause(cause, hostMask, new WeakMap(), new Set(), 0);
}

/** Scrubs an arbitrary error or cause tree before pino serializes it. */
export function scrubCauseForLog(err: unknown): unknown {
    return scrubCause(err, undefined);
}

/** A plain endpoint-vocabulary word, or a REST version segment such as `v3`. */
const WORD_SEGMENT = /^([A-Za-z]+|v\d+)$/i;

/**
 * An integer id, or a GUID; hyphenated or not (Jellyfin's are 32 raw hex
 * characters, no hyphens). Requiring a digit alongside the hex letters keeps
 * an incidental all-letter word that happens to be hex-shaped (`face`,
 * `cafe`, `dead`) from being misread as an id.
 */
const ID_SEGMENT = /^(\d+|(?=[0-9a-f-]*\d)[0-9a-f]{4,}(-[0-9a-f]{4,})*)$/i;

/**
 * The only signal a 404 carries about *why* is the path it was for. Every
 * real by-id endpoint in this codebase (Radarr `/api/v3/movie/{id}`, Sonarr
 * `/api/v3/series/{id}`, and, critically, Jellyfin's
 * `/Users/{userId}/Items/Resume`, where the id sits mid-path, not last) has
 * an id-shaped segment *somewhere*; a collection or status endpoint
 * (`/api/v3/movie`, `/api/v3/system/status`) is made entirely of
 * endpoint-vocabulary words. Position must not matter (classifying only the
 * last segment is exactly what missed the Jellyfin case) so every segment is
 * inspected, and an id anywhere outweighs the rest of the path being
 * word-shaped. A segment that is neither a recognisable word nor a
 * recognisable id (a hash, a slug) makes the path genuinely ambiguous, so it
 * gets a remedy that says so instead of confidently guessing one cause.
 */
function classifyNotFoundPath(pathname: string): 'item' | 'collection' | 'ambiguous' {
    const segments = pathname.split('/').filter(Boolean);
    if (segments.length === 0) return 'collection';
    if (segments.some(s => ID_SEGMENT.test(s))) return 'item';
    if (segments.every(s => WORD_SEGMENT.test(s))) return 'collection';
    return 'ambiguous';
}

const NOT_FOUND_REMEDY: Record<ReturnType<typeof classifyNotFoundPath>, string> = {
    item: 'This id does not exist at that service. Verify it (e.g. via search) rather than guessing, before assuming the base URL is wrong.',
    collection: 'Wrong base path. Check the URL does not include a trailing path or reverse-proxy prefix.',
    ambiguous:
        'Could not tell from the URL alone whether this is a missing id or a wrong base path. Verify the id is correct, and separately that the URL has no trailing path or reverse-proxy prefix.'
};

export const API_KEY_REMEDY = 'The API key is wrong. Check the service’s Settings → General page.';

/** `authRemedy` is what to say about a 401 or 403: the API key text fits only a service that takes one. */
export function classifyHttpStatus(
    status: number,
    service: string,
    url: string,
    authRemedy: string = API_KEY_REMEDY
): ServiceError | undefined {
    if (status < 400) return undefined;
    const parsed = URL.parse(url);
    const rawPathname = parsed !== null ? parsed.pathname : url.replace(/[?#][\s\S]*$/, '');
    const pathname =
        parsed !== null
            ? maskPathname(parsed.pathname)
            : shownValue(url) !== url || /^[a-z][a-z0-9+.-]*:/i.test(url.trim())
              ? '(a URL, left out)'
              : maskPathname(rawPathname);
    const at = `HTTP ${status} at ${pathname}`;

    if (status === 401 || status === 403) {
        return new ServiceError('AuthFailed', service, at, { remedy: authRemedy, status });
    }
    if (status === 404) {
        return new ServiceError('NotFound', service, at, {
            remedy: NOT_FOUND_REMEDY[classifyNotFoundPath(rawPathname)],
            status
        });
    }
    if (status === 429) {
        return new ServiceError('RateLimited', service, at, { status });
    }
    return new ServiceError('UpstreamError', service, at, { status });
}

const TLS_CODES = new Set([
    'DEPTH_ZERO_SELF_SIGNED_CERT',
    'SELF_SIGNED_CERT_IN_CHAIN',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'CERT_HAS_EXPIRED',
    'ERR_TLS_CERT_ALTNAME_INVALID'
]);

export function classifyFetchError(err: unknown, service: string, url: string): ServiceError {
    const rec = typeof err === 'object' && err !== null ? (err as Record<string, unknown>) : {};
    const nameRead = safeGet(rec, 'name');
    const codeRead = safeGet(rec, 'code');
    const msgRead = safeGet(rec, 'message');
    const causeRead = safeGet(rec, 'cause');
    const rawCauseObj =
        causeRead.ok && typeof causeRead.value === 'object' && causeRead.value !== null
            ? (causeRead.value as Record<string, unknown>)
            : undefined;
    const causeCodeRead = rawCauseObj !== undefined ? safeGet(rawCauseObj, 'code') : { ok: true as const, value: undefined };
    const causeMsgRead = rawCauseObj !== undefined ? safeGet(rawCauseObj, 'message') : { ok: true as const, value: undefined };

    const eName = nameRead.ok && typeof nameRead.value === 'string' ? nameRead.value : undefined;
    // undici wraps the OS-level failure one level down as `cause`.
    const code =
        (codeRead.ok && typeof codeRead.value === 'string' ? codeRead.value : undefined) ??
        (causeCodeRead.ok && typeof causeCodeRead.value === 'string' ? causeCodeRead.value : undefined);
    const host = safeHost(url);
    const hostMask = buildHostMask(url);
    const cause = scrubCause(err, hostMask);

    if (eName === 'AbortError' || eName === 'TimeoutError') {
        return new ServiceError('Timeout', service, `no response from ${host} within the configured timeout`, {
            cause
        });
    }
    if (code !== undefined && TLS_CODES.has(code)) {
        return new ServiceError('Unreachable', service, `TLS error (${code}) at ${host}`, {
            remedy:
                'The TLS certificate could not be verified. Use http:// on the LAN, or install a trusted certificate.',
            cause,
            preflight: true
        });
    }
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
        return new ServiceError('Unreachable', service, `DNS lookup failed for ${host}`, {
            remedy: 'The hostname does not resolve. Use an IP address, or check your DNS.',
            cause,
            preflight: true
        });
    }
    if (code === 'ECONNREFUSED') {
        return new ServiceError('Unreachable', service, `connection refused at ${host}`, {
            remedy: 'Nothing is listening on that port. Check the service is running and the port is right.',
            cause,
            preflight: true
        });
    }
    // Windows reports a firewall-blocked outbound connection as EACCES on
    // connect, which reads nothing like a permission problem to the user.
    if (code === 'EACCES' || code === 'EPERM') {
        return new ServiceError('Unreachable', service, `connection blocked at ${host}`, {
            remedy: 'Something refused to let the connection out, usually a local firewall. Check the host can reach that address and port.',
            cause,
            preflight: true
        });
    }
    if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') {
        return new ServiceError('Unreachable', service, `no route to ${host}`, {
            remedy: 'That address is not reachable from this machine. Check the IP is right and on a network this host can see.',
            cause,
            preflight: true
        });
    }
    const isConnectSyscall = (value: unknown): boolean => {
        if (value === null || typeof value !== 'object') return false;
        const v = value as Record<string, unknown>;
        const sysRead = safeGet(v, 'syscall');
        if (sysRead.ok && sysRead.value === 'connect') return true;
        const errsRead = safeGet(v, 'errors');
        if (errsRead.ok && Array.isArray(errsRead.value) && errsRead.value.length > 0) {
            return errsRead.value.every(inner => {
                if (inner === null || typeof inner !== 'object') return false;
                const innerSys = safeGet(inner as Record<string, unknown>, 'syscall');
                return innerSys.ok && innerSys.value === 'connect';
            });
        }
        return false;
    };

    if (code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') {
        // Deliberately Unreachable rather than Timeout: Timeout makes reads
        // retry once, and a connect that timed out against a dead address will
        // simply time out again, doubling the wait for no new information.
        // Only connect-phase timeouts are guaranteed preflight; an OS read/write
        // ETIMEDOUT on an established socket leaves request state ambiguous.
        const preflight = code === 'UND_ERR_CONNECT_TIMEOUT' || isConnectSyscall(err) || isConnectSyscall(rawCauseObj);
        return new ServiceError('Unreachable', service, `connection to ${host} timed out`, {
            remedy: 'Nothing answered at that address. Check the IP and port, and that a firewall is not dropping the packets.',
            cause,
            ...(preflight ? { preflight: true } : {})
        });
    }

    // undici's own message is always the useless "fetch failed"; the cause
    // carries the one that says what actually happened. Node quotes the full URL
    // when it refuses one with userinfo, and a key can sit in its userinfo, path
    // or query, so every URL is cut to scheme and host, as write tools cut theirs.
    const rawDetail =
        (causeMsgRead.ok && causeMsgRead.value !== undefined ? causeMsgRead.value : undefined) ??
        (msgRead.ok && msgRead.value !== undefined ? msgRead.value : undefined);
    let detail: string;
    if (typeof rawDetail === 'string') {
        detail = scrubCauseString(rawDetail, hostMask);
    } else if (rawDetail !== undefined) {
        const scrubbed = scrubCause(rawDetail, hostMask);
        if (typeof scrubbed === 'string') {
            detail = scrubbed;
        } else {
            try {
                detail = JSON.stringify(scrubbed) ?? 'unknown error';
            } catch {
                detail = 'unknown error';
            }
        }
    } else {
        detail = 'unknown error';
    }
    return new ServiceError('Unreachable', service, `${detail} at ${host}`, { cause });
}
