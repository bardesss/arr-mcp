import pino from 'pino';
import { scrubCauseForLog } from './errors.ts';
import type { LogStore } from './logs.ts';
import { scrubErrorUrls } from './pastedUrl.ts';

/** Walks an error's cause chain for the first string `code` (e.g. `ERR_INVALID_URL`, `ECONNREFUSED`). */
function findCauseCode(err: unknown): string | undefined {
    const seen = new WeakSet<object>();
    let current: unknown = err;
    while (typeof current === 'object' && current !== null) {
        if (seen.has(current)) break;
        seen.add(current);
        const rec = current as { code?: unknown; cause?: unknown };
        if (typeof rec.code === 'string' && rec.code !== '') return rec.code;
        current = typeof rec.cause === 'object' ? rec.cause : undefined;
    }
    return undefined;
}

/**
 * Serializes an error for pino. Every error and cause in the tree is scrubbed
 * individually before `pino.stdSerializers.err` joins `message` and `stack`
 * across causes, so a raw undici rejection cannot disguise part of its URL
 * argument as a `: Invalid URL` suffix, a `\ncaused by: ` separator, or a V8
 * stack frame. Drops the duplicate `remedy` field and lifts any nested cause
 * `code` that pino's default serializer omits.
 */
function scrubSerializedTypes(value: unknown, seen: WeakSet<object>): void {
    if (typeof value !== 'object' || value === null) return;
    if (seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
        for (const item of value) scrubSerializedTypes(item, seen);
        return;
    }
    const obj = value as Record<string, unknown>;
    if (typeof obj.type === 'string') {
        const scrubbed = scrubErrorUrls(obj.type);
        if (scrubbed !== obj.type) {
            try {
                obj.type = scrubbed;
            } catch {
                // Read-only or frozen nested metadata cannot be overwritten in place.
            }
        }
    }
    for (const key of Object.keys(obj)) {
        if (key === 'type') continue;
        scrubSerializedTypes(obj[key], seen);
    }
}

function scrubLogMessageValue(rawMsg: unknown): string {
    if (typeof rawMsg === 'string') return scrubErrorUrls(rawMsg);
    if (rawMsg === undefined || rawMsg === null) return '';
    const scrubbed = scrubCauseForLog(rawMsg);
    if (typeof scrubbed === 'string') return scrubbed;
    try {
        return JSON.stringify(scrubbed) ?? '';
    } catch {
        return '';
    }
}

function sanitizeLogPayload(obj: Record<string, unknown>, dropMsg: boolean): Record<string, unknown> {
    let needsCopy = dropMsg;
    if (!needsCopy) {
        for (const key of Object.keys(obj)) {
            const desc = Object.getOwnPropertyDescriptor(obj, key);
            if (desc?.get !== undefined) {
                needsCopy = true;
                break;
            }
        }
    }
    if (!needsCopy) return obj;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj)) {
        if (dropMsg && key === 'msg') continue;
        try {
            out[key] = obj[key];
        } catch {
            // Skip throwing enumerable getters when copying log payload.
        }
    }
    return out;
}

export function serializeError(err: unknown): unknown {
    const cleaned = scrubCauseForLog(err);
    const serialized = pino.stdSerializers.err(cleaned as Error);
    if (typeof serialized !== 'object' || serialized === null) return serialized;
    const { remedy: _remedy, ...rest } = serialized;
    if (err instanceof Error) {
        try {
            const ctorName = err.constructor?.name;
            if (typeof ctorName === 'string' && ctorName !== '') {
                rest.type = scrubErrorUrls(ctorName);
            }
        } catch {
            // Keep the serialized type when reading constructor.name throws.
        }
    }
    scrubSerializedTypes(rest, new WeakSet());
    if (rest.code === undefined) {
        const causeCode = findCauseCode(cleaned);
        if (causeCode !== undefined) rest.code = causeCode;
    }
    return rest;
}

/**
 * Pino `logMethod` hook so a bare `logger.error(err)`, `logger.error(err, undefined)`,
 * `logger.error({ err })`, or error-like `{ err: { message } }` (whose `msg` pino
 * copies directly from `err.message` before running the `err` serializer) scrubs
 * `msg` as well, and never throws on throwing getters or leaks non-string `err.message`.
 */
export function scrubErrorLogMethod(
    this: pino.Logger,
    args: Parameters<pino.LogFn>,
    method: pino.LogFn
): void {
    if (args.length === 1 || (args.length >= 2 && args[1] === undefined)) {
        const first = args[0];
        const restArgs = args.length > 2 ? args.slice(2) : [];
        if (first instanceof Error) {
            let rawMsg: unknown;
            let readOk = true;
            try {
                rawMsg = first.message;
            } catch {
                readOk = false;
            }
            const scrubbedMsg = readOk ? scrubLogMessageValue(rawMsg) : '';
            method.apply(this, [{ err: first }, scrubbedMsg, ...restArgs] as Parameters<pino.LogFn>);
            return;
        }
        if (typeof first === 'object' && first !== null && 'err' in first) {
            const rec = first as Record<string, unknown>;
            let msgVal: unknown;
            let errVal: unknown;
            let msgReadOk = true;
            try {
                msgVal = rec.msg;
            } catch {
                msgReadOk = false;
            }
            try {
                errVal = rec.err;
            } catch {
                errVal = undefined;
            }
            if ((!msgReadOk || typeof msgVal !== 'string') && typeof errVal === 'object' && errVal !== null) {
                let errMsg: unknown;
                let errReadOk = true;
                try {
                    errMsg = (errVal as { message?: unknown }).message;
                } catch {
                    errReadOk = false;
                }
                if (!errReadOk || errMsg !== undefined) {
                    const payload = sanitizeLogPayload(rec, 'msg' in first);
                    const scrubbedMsg = errReadOk ? scrubLogMessageValue(errMsg) : '';
                    method.apply(this, [payload, scrubbedMsg, ...restArgs] as Parameters<pino.LogFn>);
                    return;
                }
            }
        }
    }
    method.apply(this, args);
}

/**
 * The ring-buffer sink, attached late.
 *
 * `logger` is imported at module load by nearly every file, but the store
 * needs the config directory, which only `index.ts` knows. So the destination
 * is a stable object that forwards to a store once one exists and drops
 * otherwise, rather than a second logger built later, which would silently
 * lose every line emitted during startup.
 */
let sink: LogStore | undefined;

export function attachLogStore(store: LogStore): void {
    sink = store;
}

/** For tests: undoes `attachLogStore` so the sink doesn't leak across files. */
export function detachLogStore(): void {
    sink = undefined;
}

/**
 * stderr under `--stdio`, where stdout is the MCP connection and one stray log
 * line corrupts it. Read from argv at module load rather than set by the entry
 * point, because ES imports run first and a line logged while they load would
 * otherwise already have gone to stdout.
 */
export const logStream = (argv: readonly string[]): NodeJS.WriteStream =>
    argv.includes('--stdio') ? process.stderr : process.stdout;

const out = logStream(process.argv);

/**
 * Writes to stdout (stderr under `--stdio`) **and** the ring buffer.
 *
 * The stream first and unconditionally: `docker logs` is the only way in before
 * anyone has reached the UI, and a failing store must not cost a line there.
 * `LogStore.write` swallows its own errors for the same reason.
 */
const destination = {
    write(line: string): void {
        out.write(line);
        sink?.write(line);
    }
};

/**
 * Process-wide logger. Writes to stdout, and to the SQLite ring buffer behind
 * the config UI's log streams once `attachLogStore` has been called.
 */
export const logger = pino(
    {
        level: process.env.LOG_LEVEL ?? 'info',
        // `app`, not `service`: `service` belongs to the media service a log
        // line is about (radarr, sonarr, …), which is what the config UI's
        // "By service" stream filters on. Binding both to `service` emits a
        // duplicate JSON key and silently loses one of them.
        //
        // This file used to promise "three log streams" from a design spec
        // that is not in this repository, so nothing could check the claim.
        // The three that exist are defined in `web/pages.ts` as LOG_STREAMS,
        // all activity, problems, and one service, chosen from what this
        // logger actually binds rather than from the unavailable spec.
        base: { app: 'arr-mcp' },
        hooks: {
            logMethod: scrubErrorLogMethod
        },
        serializers: {
            // pino's default `err` serializer spreads every own enumerable
            // property, and `ServiceError.message` embeds `.remedy` (see
            // core/errors.ts), without this, `remedy` would appear twice in
            // every logged error: once inline in `message`, once as its own
            // field. `kind`/`service`/`detail` stay, since those are structured
            // fields the config UI's log streams can filter on and are not
            // themselves duplicated prose. Causes and stack headers are also
            // scrubbed so an underlying undici error cannot leak a URL into
            // container logs or the config page's log view.
            err: serializeError
        }
    },
    destination
);
