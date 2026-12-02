import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ServiceError, classifyFetchError } from '../src/core/errors.ts';
import { scrubErrorLogMethod, serializeError } from '../src/core/logger.ts';
import { LEVELS, LOG_FILENAME, LOG_RING_SIZE, LogStore, logFields } from '../src/core/logs.ts';

let store: LogStore | undefined;
const tempDirs: string[] = [];
const open = (): LogStore => (store = LogStore.ephemeral());

afterEach(() => {
    store?.close();
    store = undefined;
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const line = (over: Record<string, unknown> = {}): string =>
    JSON.stringify({ level: LEVELS.info, time: 1_786_000_000_000, app: 'arr-mcp', msg: 'hello', ...over });

describe('the log ring buffer', () => {
    it('stores a pino line', () => {
        const logs = open();
        logs.write(line({ msg: 'listening' }));

        const [row] = logs.recent();
        expect(row?.msg).toBe('listening');
        expect(row?.level).toBe(LEVELS.info);
        expect(row?.levelName).toBe('info');
    });

    it('promotes the service a line is about into its own column', () => {
        const logs = open();
        logs.write(line({ service: 'radarr', msg: 'unreachable' }));
        expect(logs.recent()[0]?.service).toBe('radarr');
    });

    // `app` is the process; `service` is the media service a line is about.
    it('does not mistake the app name for a service', () => {
        const logs = open();
        logs.write(line());
        expect(logs.recent()[0]?.service).toBeNull();
    });

    it('keeps everything else as fields rather than dropping it', () => {
        const logs = open();
        logs.write(line({ service: 'radarr', port: 7878, err: { kind: 'Unreachable' } }));

        const fields = JSON.parse(logs.recent()[0]?.fields ?? '{}') as Record<string, unknown>;
        expect(fields.port).toBe(7878);
        expect(fields.err).toEqual({ kind: 'Unreachable' });
    });

    it('returns newest first', () => {
        const logs = open();
        logs.write(line({ msg: 'first' }));
        logs.write(line({ msg: 'second' }));
        expect(logs.recent()[0]?.msg).toBe('second');
    });

    // Logging must never be able to break the thing it is logging about.
    it('swallows a malformed line rather than throwing', () => {
        const logs = open();
        expect(() => logs.write('not json')).not.toThrow();
        expect(() => logs.write('')).not.toThrow();
        expect(logs.recent().length).toBe(0);
    });

    it('survives a line with no message or level', () => {
        const logs = open();
        logs.write(JSON.stringify({ time: 1 }));
        expect(logs.recent()[0]?.msg).toBe('');
    });
});

describe('filtering', () => {
    const seeded = (): LogStore => {
        const logs = open();
        logs.write(line({ level: LEVELS.info, msg: 'ok', service: 'radarr' }));
        logs.write(line({ level: LEVELS.warn, msg: 'slow', service: 'sonarr' }));
        logs.write(line({ level: LEVELS.error, msg: 'broken', service: 'radarr' }));
        return logs;
    };

    it('filters by minimum level, inclusively', () => {
        const rows = seeded().recent({ minLevel: LEVELS.warn });
        expect(rows.map(r => r.msg).sort()).toEqual(['broken', 'slow']);
    });

    it('filters by service', () => {
        const rows = seeded().recent({ service: 'radarr' });
        expect(rows.map(r => r.msg).sort()).toEqual(['broken', 'ok']);
    });

    it('combines both filters', () => {
        const rows = seeded().recent({ service: 'radarr', minLevel: LEVELS.error });
        expect(rows.map(r => r.msg)).toEqual(['broken']);
    });

    it('lists only services that actually logged, so the filter offers no dead options', () => {
        expect(seeded().services()).toEqual(['radarr', 'sonarr']);
    });

    it('returns only rows newer than one already seen, for polling', () => {
        const logs = seeded();
        const newest = logs.recent()[0]!.id;
        logs.write(line({ msg: 'later' }));

        expect(logs.recent({ afterId: newest }).map(r => r.msg)).toEqual(['later']);
    });

    it('clamps a silly limit rather than trusting it', () => {
        const logs = seeded();
        expect(logs.recent({ limit: 0 })).toHaveLength(1);
        expect(logs.recent({ limit: 10_000_000 }).length).toBeLessThanOrEqual(LOG_RING_SIZE);
    });
});

describe('ring behaviour', () => {
    // The whole point of a ring buffer: a chatty service must not fill a home
    // server's disk.
    it('discards the oldest rows once it is full', () => {
        // On disk, so the rows can be counted past `recent()`'s own clamp.
        const dir = mkdtempSync(join(tmpdir(), 'arr-mcp-logs-'));
        tempDirs.push(dir);
        const logs = (store = LogStore.open(dir));
        for (let i = 0; i < LOG_RING_SIZE + 250; i += 1) logs.write(line({ msg: `line ${i}` }));
        logs.prune();

        // Exactly the size, not "at most": `<=` is what let the ring keep
        // LOG_RING_SIZE - 1 rows unnoticed.
        const reader = new Database(join(dir, LOG_FILENAME), { readonly: true });
        try {
            expect((reader.prepare('SELECT COUNT(*) AS n FROM log').get() as { n: number }).n).toBe(LOG_RING_SIZE);
        } finally {
            reader.close();
        }
        // The newest survived, the oldest did not.
        expect(logs.recent({ limit: 1 })[0]?.msg).toBe(`line ${LOG_RING_SIZE + 249}`);
        expect(logs.recent({ limit: LOG_RING_SIZE }).some(r => r.msg === 'line 0')).toBe(false);
    });
});

describe('the fields a row carries', () => {
    it('flattens one level, so a serialized error reads as fields rather than a blob', () => {
        const logs = open();
        logs.write(
            line({
                level: LEVELS.warn,
                service: 'radarr',
                msg: 'source failed; degrading rather than failing',
                err: { type: 'ServiceError', kind: 'Timeout', detail: 'no response within the configured timeout' }
            })
        );

        const [row] = logs.recent();
        expect(logFields(row!.fields)).toEqual([
            ['err.type', 'ServiceError'],
            ['err.kind', 'Timeout'],
            ['err.detail', 'no response within the configured timeout']
        ]);
    });

    it('drops the stack, which is the one field a table cannot show', () => {
        const logs = open();
        logs.write(line({ err: { kind: 'Timeout', stack: 'ServiceError: ...\n    at somewhere' }, stack: 'top' }));

        const keys = logFields(logs.recent()[0]!.fields).map(([key]) => key);
        expect(keys).toEqual(['err.kind']);
    });

    it('keeps scalars as they are, and renders a non-string as JSON', () => {
        const logs = open();
        logs.write(line({ ip: '192.168.178.82', port: 6060, queryOffered: false }));

        expect(logFields(logs.recent()[0]!.fields)).toEqual([
            ['ip', '192.168.178.82'],
            ['port', '6060'],
            ['queryOffered', 'false']
        ]);
    });

    it('has nothing to show for a line that carried no extra fields', () => {
        const logs = open();
        logs.write(line());

        expect(logFields(logs.recent()[0]!.fields)).toEqual([]);
    });

    it('shows an unparseable blob verbatim rather than dropping it', () => {
        expect(logFields('not json')).toEqual([['fields', 'not json']]);
    });
});

describe('statement preparation', () => {
    it('prepares nothing per write, prune or services call', () => {
        const logs = open();
        const prepare = vi.spyOn(Database.prototype, 'prepare');
        try {
            for (let i = 0; i < 3; i++) logs.write(JSON.stringify({ level: 30, time: Date.now(), msg: 'x' }));
            logs.prune();
            logs.services();
            expect(prepare).not.toHaveBeenCalled();
        } finally {
            prepare.mockRestore();
        }
        expect(logs.recent().length).toBe(3);
    });
});

describe('error log serialization (#28)', () => {
    it('scrubs URLs from nested undici causes before writing to stdout or the log store', async () => {
        const key = 'd41d8cd98f00b204e9800998ecf8427e';
        const logs = open();
        const lines: string[] = [];
        const log = pino(
            { serializers: { err: serializeError } },
            {
                write(entry: string): void {
                    lines.push(entry);
                    logs.write(entry);
                }
            }
        );

        const credErr = await fetch(`http://user:${key}@192.0.2.1:1/${key}/api?apikey=${key}`).catch((e: unknown) => e);
        log.warn({ service: 'radarr', err: classifyFetchError(credErr, 'radarr', 'http://192.0.2.1:1') }, 'probe failed');

        // Also verify a raw ServiceError wrapping an unscrubbed undici error directly.
        const invalidErr = await fetch(`http://[invalid/${key}?apikey=${key}`).catch((e: unknown) => e);
        const rawWrapped = new ServiceError('Unreachable', 'radarr', 'bad address', { cause: invalidErr });
        log.warn({ service: 'radarr', err: rawWrapped }, 'raw cause logged');

        // And a direct ERR_INVALID_URL cause whose `input` holds the full URL.
        const innerCause = (invalidErr as { cause?: unknown }).cause;
        log.warn({ service: 'radarr', err: innerCause }, 'direct invalid url error');

        expect(lines).toHaveLength(3);
        for (const rawLine of lines) {
            expect(rawLine).not.toContain(key);
        }

        const rows = logs.recent();
        expect(rows).toHaveLength(3);
        for (const row of rows) {
            expect(row.fields).not.toContain(key);
            const pairs = logFields(row.fields);
            expect(JSON.stringify(pairs)).not.toContain(key);
        }
    });

    it('preserves file:/// stack frames while scrubbing URLs in error and cause headers', () => {
        const key = 'd41d8cd98f00b204e9800998ecf8427e';
        const cause = new Error(`bad response from https://example.test/${key}/api?apikey=${key}`);
        cause.stack = `Error: bad response from https://example.test/${key}/api?apikey=${key}\n    at fetchImpl (file:///media/src/core/http.ts:411:25)`;
        const outer = new ServiceError('Unreachable', 'radarr', 'transport failed', {
            remedy: 'Check the service.',
            cause
        });

        const serialized = serializeError(outer) as { message: string; stack: string; remedy?: string };
        expect(serialized.remedy).toBeUndefined();
        expect(serialized.message).not.toContain(key);
        expect(serialized.message).toContain('https://example.test/...');
        expect(serialized.stack).not.toContain(key);
        expect(serialized.stack).toContain('file:///media/src/core/http.ts:411:25');
    });

    it('scrubs indented URL lines in AggregateError stacks, bare logger.error(err) msgs, DNS hostnames, and preserves cause codes', async () => {
        const key = 'd41d8cd98f00b204e9800998ecf8427e';
        const lines: string[] = [];
        const log = pino(
            {
                hooks: { logMethod: scrubErrorLogMethod },
                serializers: { err: serializeError }
            },
            {
                write(entry: string): void {
                    lines.push(entry);
                }
            }
        );

        // Bare logger.error(err) AND object-form logger.error({ err }) must scrub pino's auto-copied `msg`.
        const credErr = (await fetch(`http://user:s3cret@192.0.2.1:1/a b?apikey=${key}`).catch((e: unknown) => e)) as Error;
        log.error(credErr);
        const line1 = JSON.parse(lines[0]!) as { msg: string; err: { message: string } };
        expect(line1.msg).not.toContain(key);
        expect(line1.msg).not.toContain('s3cret');
        expect(line1.err.message).toContain('http://192.0.2.1:1/...');

        log.warn({ service: 'radarr', err: credErr });
        const lineObj = JSON.parse(lines[1]!) as { msg: string; err: { message: string } };
        expect(lineObj.msg).not.toContain(key);
        expect(lineObj.msg).not.toContain('s3cret');
        expect(lineObj.err.message).toContain('http://192.0.2.1:1/...');

        // Logging classifyFetchError keeps the `/...` placeholder intact (idempotent).
        const classified = classifyFetchError(credErr, 'radarr', 'http://192.0.2.1:1');
        log.warn({ service: 'radarr', err: classified }, 'probe failed');
        const line2 = JSON.parse(lines[2]!) as { err: { detail: string; message: string } };
        expect(line2.err.detail).toContain('http://192.0.2.1:1/...');
        expect(line2.err.message).toContain('http://192.0.2.1:1/...');

        // Indented `    at udp://...` and `    at ht\ttps://...` with `:line:col` must still be scrubbed.
        const nested = new Error(
            `Bad URL\n    at https://example.test/${key}/announce\n    at udp://example.test/${key}:1:2\n    at ht\ttps://example.test/${key}:3:4`
        );
        const agg = new AggregateError([nested], `failed https://example.test/${key}`);
        const aggSerialized = serializeError(agg) as Record<string, unknown>;
        expect(JSON.stringify(aggSerialized)).not.toContain(key);
        expect(aggSerialized.type).toBe('AggregateError');
        expect(Array.isArray(aggSerialized.aggregateErrors)).toBe(true);
        expect(aggSerialized.errors).toBeUndefined();

        // Undici ERR_INVALID_URL wrapper lifts `code: ERR_INVALID_URL` into the serialized error.
        const invalidErr = await fetch(`http:bad%zz.test/?apikey=${key}`).catch((e: unknown) => e);
        const invalidSerialized = serializeError(classifyFetchError(invalidErr, 'radarr', 'http://example.test')) as {
            code?: string;
            message: string;
            stack: string;
        };
        expect(invalidSerialized.code).toBe('ERR_INVALID_URL');
        expect(invalidSerialized.message).not.toContain(key);
        expect(invalidSerialized.stack).not.toContain(key);

        // DNS ENOTFOUND with a passkey hostname masks the hostname in logs.
        const dnsHost = `foo-${key}.example.test`;
        const dnsErr = Object.assign(new Error(`getaddrinfo ENOTFOUND ${dnsHost}`), {
            code: 'ENOTFOUND',
            hostname: dnsHost
        });
        const dnsSerialized = serializeError(dnsErr) as { code?: string; hostname?: string; message: string; stack: string };
        expect(dnsSerialized.code).toBe('ENOTFOUND');
        expect(dnsSerialized.hostname).toBe('foo-***.example.test');
        expect(dnsSerialized.message).not.toContain(key);
        expect(dnsSerialized.stack).not.toContain(key);
    });

    it('scrubs forged cause/frame separators, explicit undefined messages, and plain error-like objects', async () => {
        const key = 'd41d8cd98f00b204e9800998ecf8427e';
        const lines: string[] = [];
        const log = pino(
            {
                hooks: { logMethod: scrubErrorLogMethod },
                serializers: { err: serializeError }
            },
            {
                write(entry: string): void {
                    lines.push(entry);
                }
            }
        );

        for (const forgedUrl of [
            `https://bad host/a\ncaused by: token=${key}`,
            `http://example.test:99999/...: Invalid URL: apikey=${key}`,
            `https://bad host/a\n    at note (node:example/${key}:1:1)`,
            `https://bad host/a\n    at node: apikey=${key}`,
            `https://bad host/a\n    at apikey=${key}:1:2`
        ]) {
            const err = (await fetch(forgedUrl).catch((e: unknown) => e)) as Error;
            log.error(err);
            log.error({ err });
            log.error(err, undefined);
            log.error({ err }, undefined);
        }

        // Plain error-like object without an Error prototype must also have its auto-copied `msg` scrubbed.
        log.error({ err: { message: `GET http://example.test/api?apikey=${key}` } });

        // ServiceError keeps its `type` when serialized after scrubbing.
        const serviceErr = new ServiceError('Unreachable', 'radarr', 'bad address', {
            cause: new Error(`refused https://example.test/${key}`)
        });
        const serializedService = serializeError(serviceErr) as { type?: string; message: string; stack: string };
        expect(serializedService.type).toBe('ServiceError');
        expect(serializedService.message).not.toContain(key);
        expect(serializedService.stack).not.toContain(key);

        // Real undici DNS ENOTFOUND with a Unicode-slash Punycode host scrubs raw errors too.
        const shortKey = '0123456789abcdef';
        const unicodeDnsErr = (await fetch(`https://tracker.test\u2215${shortKey}.invalid/`).catch((e: unknown) => e)) as Error;
        log.error(unicodeDnsErr);
        expect(lines[lines.length - 1]).not.toContain(shortKey);

        // Custom err.name URL in stack prefix, forged file:///https:// frame, servername, toJSON,
        // non-enumerable URL input, and VError-style callable cause() with `this` binding.
        const namedErr = new Error('ordinary message');
        namedErr.name = `https://example.test/${key}`;
        expect(JSON.stringify(serializeError(namedErr))).not.toContain(key);

        const forgedFileFrame = new Error('boom');
        forgedFileFrame.stack = `Error: boom\n    at f (file:///x/https://t.example/${key}:1:2)`;
        expect(JSON.stringify(serializeError(forgedFileFrame))).not.toContain(key);

        const nestedEvalErr = new Error('eval boom');
        nestedEvalErr.stack =
            'Error: eval boom\n    at eval (eval at <anonymous> (file:///media/src/a.ts:1:1), <anonymous>:1:1)';
        expect((serializeError(nestedEvalErr) as { stack: string }).stack).toBe(nestedEvalErr.stack);

        const verrorLike = Object.assign(new Error('outer'), {
            _inner: new Error(`inner https://example.test/${key}`),
            cause() {
                return this._inner;
            }
        });
        const verrorSerialized = serializeError(verrorLike) as { message: string; stack: string };
        expect(verrorSerialized.message).toBe('outer');
        expect(verrorSerialized.stack).toContain('https://example.test/...');
        expect(verrorSerialized.stack).not.toContain(key);

        const nonEnumUrlErr = new Error(`bad https://example.test/${key}`);
        Object.defineProperty(nonEnumUrlErr, 'input', {
            value: new URL(`https://example.test/${key}`),
            enumerable: false
        });
        expect(JSON.stringify(serializeError(nonEnumUrlErr))).not.toContain(key);

        const tlsServernameErr = Object.assign(new Error('tls fail'), { servername: `node-${key}.example.test` });
        expect((serializeError(tlsServernameErr) as { servername?: string }).servername).toBe('node-***.example.test');

        const toJsonErr = Object.assign(new Error('wrapped'), {
            meta: {
                toJSON() {
                    return { target: `https://example.test/${key}` };
                }
            }
        });
        expect(JSON.stringify(serializeError(toJsonErr))).not.toContain(key);

        // `{ err, msg: null }` must not emit a duplicate `"msg"` JSON key.
        log.error({ err: new Error(`bad https://example.test/${key}`), msg: null });
        const nullMsgLine = lines[lines.length - 1]!;
        expect(nullMsgLine).not.toContain(key);
        expect((nullMsgLine.match(/"msg":/g) ?? []).length).toBe(1);

        // Custom err.name matching err.message substring, truncated err.message after reading stack,
        // newline in err.name, enumerable and prototype Error.toJSON, Array.toJSON, overridden Date.toJSON,
        // deep/cyclic callable cause(), self-referencing AggregateError, Punycode host:port, and CRLF/@scope frames.
        const nameSubstrErr = new Error('example');
        nameSubstrErr.name = `https://example.test/${shortKey}`;
        expect(JSON.stringify(serializeError(nameSubstrErr))).not.toContain(shortKey);

        const truncatedErr = new Error(`fetch https://h.example/announce?pk=${key} failed`);
        void truncatedErr.stack;
        truncatedErr.message = truncatedErr.message.slice(0, 27);
        expect(JSON.stringify(serializeError(truncatedErr))).not.toContain(key);

        const nlNameErr = new TypeError(`Failed to parse URL from https://bad host/a\n    at ${key} (file:///a:1:1)`);
        nlNameErr.name = 'Custom\nTypeError';
        expect(JSON.stringify(serializeError(nlNameErr))).not.toContain(key);

        const errWithToJson = Object.assign(new Error('boom'), {
            toJSON() {
                return { url: `https://example.test/${key}` };
            }
        });
        log.error({ err: errWithToJson }, 'error toJSON');
        expect(lines[lines.length - 1]).not.toContain(key);

        class ProtoToJsonError extends Error {
            readonly #secret = `https://example.test/${key}`;
            toJSON(): { message: string; url: string } {
                return { message: this.message, url: this.#secret };
            }
        }
        log.error(
            { err: Object.assign(new Error('clean outer'), { meta: { inner: new ProtoToJsonError('clean inner') } }) },
            'nested prototype Error.toJSON'
        );
        expect(lines[lines.length - 1]).not.toContain(key);

        const overriddenDate = new Date();
        overriddenDate.toJSON = () => `https://example.test/${key}`;
        log.error({ err: Object.assign(new Error('clean'), { at: overriddenDate }) }, 'overridden Date.toJSON');
        expect(lines[lines.length - 1]).not.toContain(key);

        const overriddenIsoDate = new Date();
        overriddenIsoDate.toISOString = () => `https://example.test/${key}`;
        log.error({ err: Object.assign(new Error('clean'), { at: overriddenIsoDate }) }, 'overridden Date.toISOString');
        expect(lines[lines.length - 1]).not.toContain(key);

        const overriddenUrl = new URL('https://example.test');
        overriddenUrl.toJSON = () => `https://example.test/${key}`;
        log.error({ err: Object.assign(new Error('clean'), { target: overriddenUrl }) }, 'overridden URL.toJSON');
        expect(lines[lines.length - 1]).not.toContain(key);

        // An own `href` shadowing URL.prototype.href must not let native URL.prototype.toJSON emit the real secret URL.
        const shadowedUrl = new URL(`https://user:${key}@example.test/secret`);
        Object.defineProperty(shadowedUrl, 'href', { value: 'https://safe.example/' });
        log.error({ err: Object.assign(new Error('clean'), { target: shadowedUrl }) }, 'shadowed URL.href');
        expect(lines[lines.length - 1]).not.toContain(key);

        // An error whose constructor.name carries a URL must not leak it via `err.type`.
        const SecretErrorClass = {
            [`https://user:${key}@example.test/secret`]: class extends Error {}
        }[`https://user:${key}@example.test/secret`]!;
        log.error(new SecretErrorClass('boom'));
        expect(lines[lines.length - 1]).not.toContain(key);

        // A throwing callable `cause()` or throwing getter must not crash logging.
        const throwingCauseErr = Object.assign(new Error('outer'), {
            cause() {
                throw new Error('cause getter failed');
            }
        });
        expect(() => log.error({ err: throwingCauseErr }, 'throwing cause')).not.toThrow();

        const throwingGetterErr = new Error('outer');
        Object.defineProperty(throwingGetterErr, 'extra', {
            enumerable: true,
            get() {
                throw new Error('boom');
            }
        });
        expect(() => log.error({ err: throwingGetterErr }, 'throwing getter')).not.toThrow();

        // A non-string `err.message` (e.g. null) must not crash bare or object logging, and still scrubs `stack`.
        const nullMessageErr = new Error(`bad https://example.test/${key}`);
        void nullMessageErr.stack;
        (nullMessageErr as { message: unknown }).message = null;
        expect(() => log.error(nullMessageErr)).not.toThrow();
        expect(lines[lines.length - 1]).not.toContain(key);
        expect(() => serializeError(nullMessageErr)).not.toThrow();

        // A diamond DAG of shared AggregateError children must stay linear in serialized size.
        let dag: Error = new Error(`leaf https://example.test/${key}`);
        for (let i = 0; i < 17; i += 1) {
            dag = new AggregateError([dag, dag], `level ${i}`);
        }
        log.error({ err: dag }, 'aggregate dag');
        expect(lines[lines.length - 1]!.length).toBeLessThan(50_000);
        expect(lines[lines.length - 1]).not.toContain(key);

        // Nested AggregateError child constructor.name and non-string URL `err.stack` must be scrubbed.
        const nestedAgg = new AggregateError([new SecretErrorClass('child')], 'outer');
        log.error({ err: nestedAgg }, 'nested ctor name');
        expect(lines[lines.length - 1]).not.toContain(key);

        const urlStackErr = new Error('clean');
        (urlStackErr as { stack: unknown }).stack = new URL(`https://user:${key}@example.test/secret`);
        log.error({ err: urlStackErr }, 'url stack');
        expect(lines[lines.length - 1]).not.toContain(key);

        // Frozen errors, throwing constructor/URL.toJSON getters, and self-referential error-like `errors` must not throw.
        expect(() => log.error({ err: Object.freeze(new Error('frozen clean')) }, 'frozen')).not.toThrow();

        const badCtorErr = new Error('clean');
        Object.defineProperty(badCtorErr, 'constructor', {
            get() {
                throw new Error('ctor threw');
            }
        });
        expect(() => log.error({ err: badCtorErr }, 'bad ctor')).not.toThrow();

        const badUrl = new URL(`https://user:${key}@example.test/secret`);
        Object.defineProperty(badUrl, 'toJSON', {
            get() {
                throw new Error('toJSON getter threw');
            }
        });
        expect(() => log.error({ err: Object.assign(new Error('clean'), { u: badUrl }) }, 'bad url getter')).not.toThrow();
        expect(lines[lines.length - 1]).not.toContain(key);

        const selfArr: unknown[] = [];
        selfArr.push(selfArr);
        const plainSelfErr = { message: 'plain', errors: selfArr };
        expect(() => log.error({ err: plainSelfErr }, 'self errors array')).not.toThrow();

        // Plain-object diamond DAG and shared `errors` array across sibling aggregates must stay linear in JSON size.
        let plainDag: Record<string, unknown> = { leaf: `https://example.test/${key}` };
        for (let i = 0; i < 16; i += 1) {
            plainDag = { a: plainDag, b: plainDag };
        }
        log.error({ err: Object.assign(new Error('plain dag'), { meta: plainDag }) }, 'plain dag');
        expect(lines[lines.length - 1]!.length).toBeLessThan(20_000);
        expect(lines[lines.length - 1]).not.toContain(key);

        const sharedItems = Array.from({ length: 128 }, (_, i) => new Error(`item ${i} https://example.test/${key}`));
        const siblings = Array.from({ length: 128 }, (_, i) => Object.assign(new Error(`sib ${i}`), { errors: sharedItems }));
        log.error({ err: new AggregateError(siblings, 'shared errors') }, 'shared errors');
        expect(lines[lines.length - 1]!.length).toBeLessThan(200_000);
        expect(lines[lines.length - 1]).not.toContain(key);

        // Nested plain error-like object with URL constructor.name, throwing constructor/message getters, Symbol stack, URL message, and throwing URL.toJSON.
        const plainNestedCtor = Object.assign(new Error('outer'), {
            meta: { inner: { message: 'x', constructor: { name: `https://user:${key}@example.test/secret` } } }
        });
        log.error({ err: plainNestedCtor }, 'plain nested ctor');
        expect(lines[lines.length - 1]).not.toContain(key);

        const plainThrowingCtor = { message: 'x' };
        Object.defineProperty(plainThrowingCtor, 'constructor', {
            get() {
                throw new Error('plain ctor threw');
            }
        });
        expect(() => log.error({ err: plainThrowingCtor }, 'plain throwing ctor')).not.toThrow();

        const throwingMsgErr = new Error('x');
        Object.defineProperty(throwingMsgErr, 'message', {
            get() {
                throw new Error('msg threw');
            }
        });
        expect(() => log.error(throwingMsgErr)).not.toThrow();

        const urlMsgErr = new Error('x');
        (urlMsgErr as { message: unknown }).message = new URL(`https://user:${key}@example.test/secret`);
        log.error(urlMsgErr);
        expect(lines[lines.length - 1]).not.toContain(key);

        const symStackErr = new Error('outer', { cause: new Error('inner') });
        (symStackErr as { stack: unknown }).stack = Symbol(`https://user:${key}@example.test/secret`);
        expect(() => log.error({ err: symStackErr }, 'symbol stack')).not.toThrow();
        expect(lines[lines.length - 1]).not.toContain(key);

        const throwingUrl = new URL(`https://user:${key}@example.test/secret?apikey=${key}`);
        throwingUrl.toJSON = () => {
            throw new Error('toJSON threw');
        };
        log.error({ err: Object.assign(new Error('clean'), { u: throwingUrl }) }, 'throwing url toJSON');
        expect(lines[lines.length - 1]).not.toContain(key);

        // Repeated references to a large shared Error or URL stay O(N + L) in size and runtime.
        const largeSharedErr = new Error(`big ${'x'.repeat(20_000)} https://example.test/${key}`);
        const repeatedErrs = Array.from({ length: 200 }, () => largeSharedErr);
        log.error({ err: new AggregateError(repeatedErrs, 'many refs') }, 'repeated large error');
        expect(lines[lines.length - 1]!.length).toBeLessThan(200_000);
        expect(lines[lines.length - 1]).not.toContain(key);

        const largeSharedUrl = new URL(`https://example.test/${'a'.repeat(10_000)}/${key}`);
        const repeatedUrls = Array.from({ length: 200 }, () => largeSharedUrl);
        log.error({ err: Object.assign(new Error('urls'), { urls: repeatedUrls }) }, 'repeated large url');
        expect(lines[lines.length - 1]!.length).toBeLessThan(20_000);
        expect(lines[lines.length - 1]).not.toContain(key);

        // Frozen nested metadata with a clean `type`, throwing sibling getter without `msg`, non-string constructor.name, and bare URL with attached own property.
        expect(() =>
            log.error({ err: Object.assign(new Error('clean'), { meta: Object.freeze({ type: 'download' }) }) }, 'frozen meta')
        ).not.toThrow();

        const payloadWithThrowingExtra: Record<string, unknown> = { err: new Error('clean') };
        Object.defineProperty(payloadWithThrowingExtra, 'extra', {
            enumerable: true,
            get() {
                throw new Error('extra threw');
            }
        });
        expect(() => log.error(payloadWithThrowingExtra)).not.toThrow();

        // A one-shot getter that succeeds once and throws on a second read must only be evaluated once.
        let oneShotReads = 0;
        const payloadWithOneShotGetter: Record<string, unknown> = { err: new Error('clean') };
        Object.defineProperty(payloadWithOneShotGetter, 'extra', {
            enumerable: true,
            get() {
                oneShotReads += 1;
                if (oneShotReads > 1) throw new Error('second read threw');
                return 'once';
            }
        });
        expect(() => log.error(payloadWithOneShotGetter)).not.toThrow();
        expect(oneShotReads).toBe(1);

        class WeirdNameErr extends Error {}
        Object.defineProperty(WeirdNameErr, 'name', { value: { url: `https://example.test/${key}` } });
        log.error({ err: new WeirdNameErr('clean') }, 'non-string ctor name');
        expect(lines[lines.length - 1]).not.toContain(key);

        const bareUrlWithProp = Object.assign(new URL('https://example.test/clean'), {
            secret: `https://example.test/${key}`
        });
        expect(JSON.stringify(serializeError(bareUrlWithProp))).not.toContain(key);

        const nullNameErr = new Error(`bad https://example.test/${key}`);
        (nullNameErr as { name: unknown }).name = null;
        expect(JSON.stringify(serializeError(nullNameErr))).not.toContain(key);

        const rawPctSlashServername = Object.assign(new Error('tls fail'), {
            servername: 'tracker.test%E2%88%95shortsecret'
        });
        expect((serializeError(rawPctSlashServername) as { servername?: string }).servername).toBe('tracker.test');

        const arrWithToJson = Object.assign(['clean'], {
            toJSON() {
                return { url: `https://example.test/${key}` };
            }
        });
        log.error({ err: Object.assign(new Error('boom'), { items: arrWithToJson }) }, 'array toJSON');
        expect(lines[lines.length - 1]).not.toContain(key);

        const cyclicCallable = Object.assign(new Error('example'), {
            cause() {
                return this;
            }
        });
        expect((serializeError(cyclicCallable) as { message: string }).message).toBe('example: ...');

        let deepCause: Error = new Error(`leaf https://example.test/${key}`);
        for (let i = 0; i < 200; i += 1) {
            const inner = deepCause;
            deepCause = Object.assign(new Error(`node ${i}`), {
                cause() {
                    return inner;
                }
            });
        }
        expect(JSON.stringify(serializeError(deepCause))).not.toContain(key);

        const selfAgg = new AggregateError([], 'self');
        selfAgg.errors.push(selfAgg);
        expect((serializeError(selfAgg) as { type?: string }).type).toBe('AggregateError');

        const punyHostWithPort = `${new URL(`https://tracker.test\u2215${shortKey}.invalid/`).hostname}:443`;
        const hostPortErr = Object.assign(new Error('connect failed'), { host: punyHostWithPort });
        expect((serializeError(hostPortErr) as { host?: string }).host).toBe('tracker.test:443');

        const rawSlashServername = Object.assign(new Error('tls fail'), { servername: 'tracker.test\u2215shortsecret' });
        expect((serializeError(rawSlashServername) as { servername?: string }).servername).toBe('tracker.test');

        for (const frame of [
            '    at Server.onrequest (file:///media/node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.js:123:45)',
            '    at file:///media/a(b)/index.js:1:1',
            '    at fn (file:///media/a(b)/index.js:1:2)\r'
        ]) {
            const scopedErr = new Error('boom');
            scopedErr.stack = `Error: boom\n${frame}`;
            expect((serializeError(scopedErr) as { stack: string }).stack).toBe(scopedErr.stack);
        }

        expect(lines.length).toBe(55);
        for (const rawLine of lines) {
            expect(rawLine).not.toContain(key);
        }
    });
});
