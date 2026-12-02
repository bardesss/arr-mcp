import { describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { BaseServiceConfig } from '../src/config/schema.ts';
import { apiKeyHeader, embyToken, qbittorrentSession, queryParamKey, transmissionRpc } from '../src/core/auth.ts';
import { ReplayDeclinedError, ServiceHttp } from '../src/core/http.ts';
import type { KeyedServiceConfig } from '../src/config/schema.ts';
import {
    lookupArrForAdd,
    RADARR_ADD,
    readMetadataProfiles,
    readQualityProfiles,
    readRootFolders,
    readTags
} from '../src/services/arrAdd.ts';
import { arrDiskSpace, arrFailedHealthChecks, arrScanState } from '../src/services/arrSystem.ts';
import { ProwlarrAdapter } from '../src/services/prowlarr.ts';
import { SonarrAdapter } from '../src/services/sonarr.ts';

const config: BaseServiceConfig = {
    url: 'http://192.168.1.20:7878',
    timeout_ms: 10_000,
    permissions: { safe_write: false, destructive: false }
};

const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const timeoutError = () => Object.assign(new Error('aborted'), { name: 'AbortError' });
const refusedError = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });

const http = (fetchImpl: unknown, auth = apiKeyHeader('X-Api-Key', 'secret')) =>
    new ServiceHttp('radarr', config, auth, fetchImpl as typeof fetch);

describe('ServiceHttp request shaping', () => {
    it('resolves the path against the configured base url', async () => {
        const seen: string[] = [];
        const client = http(async (input: string) => {
            seen.push(String(input));
            return json({ ok: true });
        });
        await client.get('/api/v3/system/status');
        expect(seen[0]).toBe('http://192.168.1.20:7878/api/v3/system/status');
    });

    it('applies the auth strategy to every request', async () => {
        const client = http(async (_input: string, init?: RequestInit) => {
            expect(new Headers(init?.headers).get('X-Api-Key')).toBe('secret');
            return json({});
        });
        await client.get('/api/v3/system/status');
    });

    it('sends per-request headers, and the auth header still wins', async () => {
        let seen: Headers | undefined;
        const client = http(async (_input: string, init?: RequestInit) => {
            seen = new Headers(init?.headers);
            return json({});
        }, apiKeyHeader('X-Api-Key', 'k'));
        await client.get('/x', { headers: { 'X-Plex-Container-Start': '500', 'X-Api-Key': 'forged' } });
        expect(seen?.get('X-Plex-Container-Start')).toBe('500');
        expect(seen?.get('X-Api-Key')).toBe('k');
    });

    it('lets a query-parameter strategy put the key in the url', async () => {
        const seen: string[] = [];
        const client = http(
            async (input: string) => {
                seen.push(String(input));
                return json({});
            },
            queryParamKey('apikey', 'secret')
        );
        await client.get('/api?mode=version&output=json');
        expect(seen[0]).toContain('apikey=secret');
        expect(seen[0]).toContain('mode=version');
    });

    it('posts a JSON body with the right content type', async () => {
        const client = http(async (_input: string, init?: RequestInit) => {
            expect(init?.method).toBe('POST');
            expect(new Headers(init?.headers).get('content-type')).toBe('application/json');
            expect(init?.body).toBe(JSON.stringify({ method: 'session-get' }));
            return json({ result: 'success' });
        });
        await client.post('/transmission/rpc', { method: 'session-get' });
    });

    it('leaves the connection header to the runtime by default', async () => {
        const client = http(async (_input: string, init?: RequestInit) => {
            expect(new Headers(init?.headers).get('Connection')).toBeNull();
            return json({});
        });
        await client.get('/api/v3/system/status');
    });

    it('asks for Connection: close on every request when told to, after a failure too', async () => {
        const seen: (string | null)[] = [];
        let calls = 0;
        const client = new ServiceHttp(
            'nzbget',
            config,
            apiKeyHeader('X-Api-Key', 'secret'),
            (async (_input: string, init?: RequestInit) => {
                seen.push(new Headers(init?.headers).get('Connection'));
                return ++calls === 1 ? new Response('', { status: 401 }) : json({});
            }) as unknown as typeof fetch,
            { closeConnection: true }
        );
        await expect(client.post('/jsonrpc', {})).rejects.toMatchObject({ kind: 'AuthFailed' });
        await client.get('/jsonrpc');
        expect(seen).toEqual(['close', 'close']);
    });
});

/**
 * The API version segment the shared `arr*.ts` helpers build their paths under.
 * Radarr, Sonarr and Whisparr answer `/api/v3`; Lidarr answers `/api/v1`. The
 * default is what keeps every existing adapter on the path it used before the
 * parameter existed.
 */
describe('ServiceHttp api root', () => {
    it('defaults to /api/v3, which is what the existing adapters rely on', () => {
        expect(http(() => json({})).apiRoot).toBe('/api/v3');
    });

    it('exposes a root given at construction', () => {
        const client = new ServiceHttp(
            'lidarr',
            config,
            apiKeyHeader('X-Api-Key', 'k'),
            (async () => json({})) as typeof fetch,
            { apiRoot: '/api/v1' }
        );
        expect(client.apiRoot).toBe('/api/v1');
    });

    it('is what a shared helper puts in front of the resource path', async () => {
        const seen: string[] = [];
        const fetchImpl = async (input: string) => {
            seen.push(String(input));
            return json([]);
        };
        const v3 = new ServiceHttp('sonarr', config, apiKeyHeader('X-Api-Key', 'k'), fetchImpl as typeof fetch);
        const v1 = new ServiceHttp(
            'lidarr',
            config,
            apiKeyHeader('X-Api-Key', 'k'),
            fetchImpl as typeof fetch,
            { apiRoot: '/api/v1' }
        );

        await readQualityProfiles(v3, 'sonarr');
        await readQualityProfiles(v1, 'lidarr');

        expect(seen).toEqual([
            'http://192.168.1.20:7878/api/v3/qualityprofile',
            'http://192.168.1.20:7878/api/v1/qualityprofile'
        ]);
    });

    it('does not change the path a caller passes in full', async () => {
        const seen: string[] = [];
        const client = new ServiceHttp(
            'lidarr',
            config,
            apiKeyHeader('X-Api-Key', 'k'),
            (async (input: string) => {
                seen.push(String(input));
                return json({});
            }) as typeof fetch,
            { apiRoot: '/api/v1' }
        );
        await client.get('/api/v1/system/status');
        expect(seen[0]).toBe('http://192.168.1.20:7878/api/v1/system/status');
    });
});

/**
 * A service behind a URL base — the standard arrangement behind a reverse proxy,
 * and what the arr apps themselves call "URL Base". Every adapter path is
 * absolute, and `new URL('/api/...', 'http://host/bazarr')` *discards* the base
 * path, so the request landed at the host root and came back as the HTML app.
 */
describe('ServiceHttp with a url base', () => {
    const capture = (url: string) => {
        const seen: string[] = [];
        const client = new ServiceHttp(
            'bazarr',
            { ...config, url },
            apiKeyHeader('X-Api-Key', 'secret'),
            (async (input: string) => {
                seen.push(String(input));
                return json({ ok: true });
            }) as unknown as typeof fetch
        );
        return { client, seen };
    };

    it('keeps the base path in front of the adapter path', async () => {
        const { client, seen } = capture('http://bazarr:6767/bazarr');
        await client.get('/api/system/status');
        expect(seen[0]).toBe('http://bazarr:6767/bazarr/api/system/status');
    });

    it('does not double the slash when the base url ends in one', async () => {
        const { client, seen } = capture('http://bazarr:6767/bazarr/');
        await client.get('/api/system/status');
        expect(seen[0]).toBe('http://bazarr:6767/bazarr/api/system/status');
    });

    it('still keeps the query string the adapter asked for', async () => {
        const { client, seen } = capture('http://sab:8080/sabnzbd');
        await client.get('/api?mode=version&output=json');
        expect(seen[0]).toBe('http://sab:8080/sabnzbd/api?mode=version&output=json');
    });

    it('leaves a base url with no path alone', async () => {
        const { client, seen } = capture('http://192.168.1.20:7878');
        await client.get('/api/v3/system/status');
        expect(seen[0]).toBe('http://192.168.1.20:7878/api/v3/system/status');
    });

    it('names the full path, base included, when the response is not JSON', async () => {
        const client = new ServiceHttp(
            'bazarr',
            { ...config, url: 'http://bazarr:6767/bazarr' },
            apiKeyHeader('X-Api-Key', 'secret'),
            (async () => new Response('<html>', { status: 200 })) as unknown as typeof fetch
        );
        await expect(client.get('/api/system/status')).rejects.toThrow(
            'response from /bazarr/api/system/status was not valid JSON'
        );
    });
});

/**
 * `put`'s `discardBody` and `deleteWithBody` had no direct test at all, and the
 * adapter suites cannot supply one: their fake fetch answers every PUT with an
 * empty 200 regardless, which makes `put(path, body, true)` and
 * `put(path, body)` indistinguishable there. So a dropped `true` at a call site
 * — the exact trap `put`'s own comment names, a successful empty-200 write
 * turning into "response was not valid JSON" — would reach production green.
 * These are the tests that can tell the two apart.
 */
describe('ServiceHttp with credentials in the url', () => {
    const withUserinfo =
        (auth = queryParamKey('apikey', 'secret'), url = 'http://proxy%20user:p%40ss@192.168.1.20:8080/sab') =>
        (fetchImpl: unknown) =>
            new ServiceHttp('sabnzbd', { ...config, url }, auth, fetchImpl as typeof fetch);

    it('fetches without the userinfo and sends it as Basic auth', async () => {
        let seenUrl = '';
        let seenAuth: string | null = null;
        await withUserinfo()(async (input: string, init?: RequestInit) => {
            seenUrl = String(input);
            seenAuth = new Headers(init?.headers).get('Authorization');
            return json({});
        }).get('/api?mode=version');
        expect(seenUrl).toBe('http://192.168.1.20:8080/sab/api?mode=version&apikey=secret');
        expect(seenAuth).toBe(`Basic ${Buffer.from('proxy user:p@ss').toString('base64')}`);
    });

    it("lets the service's own Authorization header win", async () => {
        let seenAuth: string | null = null;
        await withUserinfo(embyToken('k', 'Dashboard → API Keys in Jellyfin'))(async (_input: string, init?: RequestInit) => {
            seenAuth = new Headers(init?.headers).get('Authorization');
            return json({});
        }).get('/System/Info');
        expect(seenAuth).toBe('MediaBrowser Token="k"');
    });

    it('works against the real fetch rather than throwing on the url', async () => {
        // A closed local port: refused at once, never a real host.
        const client = withUserinfo(undefined, 'http://u:p@127.0.0.1:1')(fetch);
        const failure = await client.get('/api?mode=version').catch((err: unknown) => err as Error);
        expect(String(failure)).not.toContain('includes credentials');
    });
});

describe('ServiceHttp put and deleteWithBody', () => {
    const emptyOk = () => new Response('', { status: 200 });

    it('sends a PUT with a JSON body to the given path', async () => {
        const seen: { url: string; method?: string; body?: unknown; contentType: string | null }[] = [];
        const client = http(async (input: string, init?: RequestInit) => {
            seen.push({
                url: String(input),
                ...(init?.method === undefined ? {} : { method: init.method }),
                body: init?.body,
                contentType: new Headers(init?.headers).get('content-type')
            });
            return emptyOk();
        });

        await client.put('/api/v3/episode/monitor', { episodeIds: [11], monitored: false }, true);
        expect(seen[0]?.method).toBe('PUT');
        expect(seen[0]?.url).toBe('http://192.168.1.20:7878/api/v3/episode/monitor');
        expect(seen[0]?.contentType).toBe('application/json');
        expect(seen[0]?.body).toBe(JSON.stringify({ episodeIds: [11], monitored: false }));
    });

    it('tolerates the empty 200 a successful write actually returns, when told to discard', async () => {
        const client = http(async () => emptyOk());
        await expect(client.put('/api/v3/episode/monitor', {}, true)).resolves.toBeUndefined();
    });

    it('turns that same empty 200 into an error when the flag is dropped', async () => {
        // Not a curiosity: this is what a call site forgetting `true` does to a
        // write that in fact succeeded.
        const client = http(async () => emptyOk());
        await expect(client.put('/api/v3/episode/monitor', {})).rejects.toThrow(/not valid JSON/);
    });

    it('parses the body when not told to discard it', async () => {
        const client = http(async () => json({ id: 7, monitored: false }));
        expect(await client.put('/api/v3/series/7', { monitored: false })).toEqual({ id: 7, monitored: false });
    });

    it('discards a body that is there, rather than returning it, when told to', async () => {
        const client = http(async () => json({ id: 7 }));
        await expect(client.put('/api/v3/series/7', {}, true)).resolves.toBeUndefined();
    });

    it('never auto-retries a PUT — a retried write is a second write', async () => {
        let calls = 0;
        const client = http(async () => {
            calls += 1;
            throw timeoutError();
        });
        await expect(client.put('/x', {}, true)).rejects.toThrow(/timed out/);
        expect(calls).toBe(1);
    });

    it('deleteForBody reads the JSON body and is not retried on timeout', async () => {
        const seen: { method?: string; url: string }[] = [];
        const client = http(async (input: string, init?: RequestInit) => {
            seen.push({ url: String(input), ...(init?.method === undefined ? {} : { method: init.method }) });
            return json({ deleted: [58], failedFileDeletions: [] });
        });
        expect(await client.deleteForBody('/api/v1/books?ids=58')).toEqual({ deleted: [58], failedFileDeletions: [] });
        expect(seen).toEqual([{ method: 'DELETE', url: 'http://192.168.1.20:7878/api/v1/books?ids=58' }]);

        let calls = 0;
        const slow = http(async () => {
            calls += 1;
            throw timeoutError();
        });
        await expect(slow.deleteForBody('/x')).rejects.toThrow(/timed out/);
        expect(calls).toBe(1);
    });

    it('sends deleteWithBody as a DELETE carrying the body, and discards the response', async () => {
        const seen: { method?: string; url: string; body?: unknown }[] = [];
        const client = http(async (input: string, init?: RequestInit) => {
            seen.push({ url: String(input), ...(init?.method === undefined ? {} : { method: init.method }), body: init?.body });
            return emptyOk();
        });

        await expect(
            client.deleteWithBody('/api/v3/episodefile/bulk', { episodeFileIds: [102, 103] })
        ).resolves.toBeUndefined();
        expect(seen[0]?.method).toBe('DELETE');
        expect(seen[0]?.url).toBe('http://192.168.1.20:7878/api/v3/episodefile/bulk');
        expect(seen[0]?.body).toBe(JSON.stringify({ episodeFileIds: [102, 103] }));
    });

    it('maps a failing deleteWithBody to a ServiceError rather than resolving', async () => {
        const client = http(async () => json({ message: 'nope' }, 404));
        await expect(client.deleteWithBody('/api/v3/episodefile/bulk', { episodeFileIds: [1] })).rejects.toThrow(
            /not found/i
        );
    });

    it('sends a PATCH to the given path and discards the response', async () => {
        const seen: { method?: string; url: string }[] = [];
        const client = http(async (input: string, init?: RequestInit) => {
            seen.push({ url: String(input), ...(init?.method === undefined ? {} : { method: init.method }) });
            return emptyOk();
        });

        await expect(client.patch('/api/movies/subtitles?radarrid=1')).resolves.toBeUndefined();
        expect(seen[0]?.method).toBe('PATCH');
        expect(seen[0]?.url).toBe('http://192.168.1.20:7878/api/movies/subtitles?radarrid=1');
    });

    it('never auto-retries a PATCH — it is a write', async () => {
        let calls = 0;
        const client = http(async () => {
            calls += 1;
            throw timeoutError();
        });
        await expect(client.patch('/x')).rejects.toThrow(/timed out/);
        expect(calls).toBe(1);
    });

    it('never auto-retries a deleteWithBody either', async () => {
        let calls = 0;
        const client = http(async () => {
            calls += 1;
            throw timeoutError();
        });
        await expect(client.deleteWithBody('/x', {})).rejects.toThrow(/timed out/);
        expect(calls).toBe(1);
    });
});

/**
 * A release search runs tens of seconds against a real Radarr/Sonarr — well
 * past the 10s default this config carries. `get`'s optional `timeoutMs`
 * exists so one caller can ask for longer without raising the adapter-wide
 * timeout, which would make every other call on a dead service wait just as
 * long. These assert the override reaches `AbortSignal.timeout` and that
 * every other call — including a plain `get` — still gets the configured
 * default.
 */
describe('ServiceHttp per-call timeout override', () => {
    it('passes an override through to AbortSignal.timeout', async () => {
        const spy = vi.spyOn(AbortSignal, 'timeout');
        try {
            const client = http(async () => json({ ok: true }));
            await client.get('/x', { timeoutMs: 120_000 });
            expect(spy).toHaveBeenCalledWith(120_000);
        } finally {
            spy.mockRestore();
        }
    });

    it('falls back to the configured timeout when no override is given', async () => {
        const spy = vi.spyOn(AbortSignal, 'timeout');
        try {
            const client = http(async () => json({ ok: true }));
            await client.get('/x');
            expect(spy).toHaveBeenCalledWith(config.timeout_ms);
        } finally {
            spy.mockRestore();
        }
    });

    it('leaves every other verb at the configured default', async () => {
        const spy = vi.spyOn(AbortSignal, 'timeout');
        try {
            const client = http(async () => json({ ok: true }));
            await client.post('/x', { a: 1 });
            await client.put('/x', { a: 1 }, true);
            await client.delete('/x');
            for (const call of spy.mock.calls) expect(call[0]).toBe(config.timeout_ms);
        } finally {
            spy.mockRestore();
        }
    });

    it('passes a put override through to AbortSignal.timeout', async () => {
        const spy = vi.spyOn(AbortSignal, 'timeout');
        try {
            const client = http(async () => json({ ok: true }));
            await client.put('/x', undefined, true, { timeoutMs: 120_000 });
            expect(spy).toHaveBeenCalledWith(120_000);
        } finally {
            spy.mockRestore();
        }
    });

    it('applies the override to the retry attempt too', async () => {
        const spy = vi.spyOn(AbortSignal, 'timeout');
        let calls = 0;
        try {
            const client = http(async () => {
                calls += 1;
                if (calls === 1) throw timeoutError();
                return json({ ok: true });
            });
            await client.get('/x', { timeoutMs: 120_000 });
            expect(spy.mock.calls.map(c => c[0])).toEqual([120_000, 120_000]);
        } finally {
            spy.mockRestore();
        }
    });
});

describe('ServiceHttp error mapping', () => {
    it('maps a 401 to AuthFailed without retrying — auth failure is not transient', async () => {
        let calls = 0;
        const client = http(async () => {
            calls += 1;
            return json({}, 401);
        });
        await expect(client.get('/api/v3/system/status')).rejects.toThrow(/auth failed/);
        expect(calls).toBe(1);
    });

    it('maps a non-JSON body to UpstreamError naming the path', async () => {
        const client = http(async () => new Response('<html>nope</html>', { status: 200 }));
        await expect(client.get('/api/v3/system/status')).rejects.toThrow(/system\/status/);
    });

    it('maps connection refused to Unreachable', async () => {
        const client = http(async () => {
            throw refusedError();
        });
        await expect(client.get('/api/v3/system/status')).rejects.toThrow(/unreachable/);
    });

    it('never puts a query-string api key into an error message', async () => {
        const client = http(
            async () => json({}, 500),
            queryParamKey('apikey', 'super-secret-key')
        );
        await expect(client.get('/api?mode=queue&output=json')).rejects.toThrow(
            expect.objectContaining({ message: expect.not.stringContaining('super-secret-key') })
        );
    });

    it('masks key-like base path segments across redirect exhaustion, body read failures, invalid JSON, and pre-send cancels', async () => {
        const key = 'd41d8cd98f00b204e9800998ecf8427e';
        const keyedCfg: BaseServiceConfig = {
            url: `http://example.test/${key}`,
            timeout_ms: 10_000,
            permissions: { safe_write: false, destructive: false }
        };
        const makeClient = (fetchImpl: unknown) =>
            new ServiceHttp('radarr', keyedCfg, apiKeyHeader('X-Api-Key', 'secret'), fetchImpl as typeof fetch);

        const redirectClient = makeClient(async () => new Response(null, { status: 302, headers: { location: `/${key}/loop` } }));
        await expect(redirectClient.get('/api')).rejects.toThrow(
            expect.objectContaining({ message: expect.not.stringContaining(key) })
        );

        const badJsonClient = makeClient(async () => new Response('<html>bad</html>', { status: 200 }));
        await expect(badJsonClient.get('/api')).rejects.toThrow(
            expect.objectContaining({ message: expect.not.stringContaining(key) })
        );

        const brokenBodyClient = makeClient(async () => ({
            status: 200,
            headers: new Headers(),
            text: async () => {
                throw new Error('stream failed');
            }
        }));
        await expect(brokenBodyClient.getText('/api')).rejects.toThrow(
            expect.objectContaining({ message: expect.not.stringContaining(key) })
        );

        const abortController = new AbortController();
        abortController.abort(new Error('cancelled'));
        const cancelClient = makeClient(async () => json({ ok: true }));
        await expect(cancelClient.get(`/${key}/api?apikey=short-secret`, { signal: abortController.signal })).rejects.toThrow(
            expect.objectContaining({
                message: expect.not.stringMatching(new RegExp(`${key}|short-secret`))
            })
        );

        const wrongShapeClient = makeClient(async () => json({ notAnArray: true }));
        await expect(wrongShapeClient.getArray('/api?apikey=short-secret')).rejects.toThrow(
            expect.objectContaining({ message: expect.not.stringContaining('short-secret') })
        );

        const embeddedCfg: BaseServiceConfig = {
            url: 'http://example.test/proxy/https://user1:short-secret@example.com/short-secret',
            timeout_ms: 10_000,
            permissions: { safe_write: false, destructive: false }
        };
        const makeEmbeddedClient = (fetchImpl: unknown) =>
            new ServiceHttp('radarr', embeddedCfg, apiKeyHeader('X-Api-Key', 'secret'), fetchImpl as typeof fetch);

        await expect(
            makeEmbeddedClient(
                async () => new Response(null, { status: 302, headers: { location: '/proxy/https://user1:short-secret@example.com/short-secret' } })
            ).get('/api')
        ).rejects.toThrow(expect.objectContaining({ message: expect.not.stringContaining('short-secret') }));

        await expect(
            makeEmbeddedClient(async () => new Response('<html>bad</html>', { status: 200 })).get('/api')
        ).rejects.toThrow(expect.objectContaining({ message: expect.not.stringContaining('short-secret') }));

        await expect(
            makeEmbeddedClient(async () => ({
                status: 200,
                headers: new Headers(),
                text: async () => {
                    throw new Error('stream failed');
                }
            })).getText('/api')
        ).rejects.toThrow(expect.objectContaining({ message: expect.not.stringContaining('short-secret') }));
    });
});

describe('ServiceHttp 400 validation messages', () => {
    const refuse = (body: string) => http(async () => new Response(body, { status: 400 })).put('/api/v3/qualityprofile/1', {});

    it('puts the arr errorMessage rows in the error, fenced, and keeps the status', async () => {
        const failure = refuse(JSON.stringify([{ propertyName: '', errorMessage: 'Minimum is unreachable', severity: 'error' }, { errorMessage: 'Second' }]));
        await expect(failure).rejects.toMatchObject({ status: 400 });
        await expect(failure).rejects.toThrow(/<<untrusted:radarr\.errorMessage>>Minimum is unreachable; Second/);
    });

    it('never lets attemptedValue or propertyName reach the error', async () => {
        const failure = refuse(JSON.stringify([{ propertyName: 'ApiKey', attemptedValue: 'hunter2-secret', errorMessage: 'Unable to connect' }]));
        await expect(failure).rejects.toThrow(/Unable to connect/);
        await expect(failure).rejects.toThrow(expect.objectContaining({ message: expect.not.stringMatching(/hunter2-secret|ApiKey/) }));
    });

    it('reads a long list whole and caps the joined message, not the body', async () => {
        const rows = Array.from({ length: 400 }, (_, i) => ({ errorMessage: `rule ${i} broken` }));
        await expect(refuse(JSON.stringify(rows))).rejects.toThrow(/rule 0 broken/);
    });

    it.each([
        ['an object', JSON.stringify({ message: 'bad' })],
        ['not JSON', '<html>bad</html>'],
        ['rows without errorMessage', JSON.stringify([{ propertyName: 'x' }, null])]
    ])('leaves the plain status error for %s', async (_name, body) => {
        const failure = refuse(body);
        await expect(failure).rejects.toThrow(/HTTP 400 at \/api\/v3\/qualityprofile\/1/);
        await expect(failure).rejects.toThrow(expect.objectContaining({ message: expect.not.stringContaining('untrusted') }));
    });
});

describe('ServiceHttp retry policy', () => {
    it('retries a read once on timeout, then succeeds', async () => {
        let calls = 0;
        const client = http(async () => {
            calls += 1;
            if (calls === 1) throw timeoutError();
            return json({ version: '1.0' });
        });
        expect(await client.get('/x')).toEqual({ version: '1.0' });
        expect(calls).toBe(2);
    });

    it('gives up after exactly one retry — reads do not retry forever', async () => {
        let calls = 0;
        const client = http(async () => {
            calls += 1;
            throw timeoutError();
        });
        await expect(client.get('/x')).rejects.toThrow(/timed out/);
        expect(calls).toBe(2);
    });

    it('never auto-retries a write — a retried add is a double-add', async () => {
        let calls = 0;
        const client = http(async () => {
            calls += 1;
            throw timeoutError();
        });
        await expect(client.post('/x', {})).rejects.toThrow(/timed out/);
        expect(calls).toBe(1);
    });

    it('honours `retry: false` on a read whose retry would repeat expensive upstream work', async () => {
        let calls = 0;
        const client = http(async () => {
            calls += 1;
            throw timeoutError();
        });
        await expect(client.get('/x', { retry: false })).rejects.toThrow(/timed out/);
        expect(calls).toBe(1);
    });

    it('still retries a plain get() with no opts — `retry: false` is opt-in, not the new default', async () => {
        let calls = 0;
        const client = http(async () => {
            calls += 1;
            if (calls === 1) throw timeoutError();
            return json({ version: '1.0' });
        });
        expect(await client.get('/x')).toEqual({ version: '1.0' });
        expect(calls).toBe(2);
    });
});

describe('ServiceHttp circuit breaker', () => {
    it('opens after five consecutive failures and stops calling out', async () => {
        let calls = 0;
        const client = http(async () => {
            calls += 1;
            throw refusedError();
        });

        for (let i = 0; i < 5; i += 1) {
            await expect(client.get('/x')).rejects.toThrow();
        }
        const callsAfterFive = calls;

        await expect(client.get('/x')).rejects.toThrow(/circuit/i);
        expect(calls).toBe(callsAfterFive);
    });

    it('does not count a 404 towards it — a missing id is not a sick service', async () => {
        // Looking up ids that do not exist is an ordinary per-request outcome,
        // not evidence the service is failing. Counting them meant five such
        // lookups in a row made a perfectly healthy Radarr unreachable for the
        // whole cooldown, including for the calls that would have worked.
        let calls = 0;
        const client = http(async () => {
            calls += 1;
            return json({ message: 'not found' }, 404);
        });

        for (let i = 0; i < 6; i += 1) {
            await expect(client.get(`/api/v3/movie/${i}`)).rejects.toThrow(/not found/i);
        }
        expect(calls).toBe(6);
    });

    it.each([400, 401, 403, 409, 422])('does not count a %i towards it: the service answered', async status => {
        let calls = 0;
        const client = http(async () => {
            calls += 1;
            return json([{ errorMessage: 'refused' }], status);
        });

        for (let i = 0; i < 6; i += 1) {
            await expect(client.post('/x', {})).rejects.toThrow(new RegExp(`HTTP ${status}`));
        }
        expect(calls).toBe(6);
    });

    it.each([408, 429, 500])('still counts a %i towards it', async status => {
        let calls = 0;
        const client = http(async () => {
            calls += 1;
            return json({}, status);
        });

        for (let i = 0; i < 5; i += 1) await expect(client.post('/x', {})).rejects.toThrow();
        await expect(client.post('/x', {})).rejects.toThrow(/circuit/i);
        expect(calls).toBe(5);
    });

    it('admits only one trial while half-open, refusing the rest until it answers', async () => {
        vi.useFakeTimers();
        try {
            let calls = 0;
            let answer: ((r: Response) => void) | undefined;
            let failing = true;
            const client = http(async () => {
                calls += 1;
                if (failing) throw refusedError();
                return new Promise<Response>(resolve => {
                    answer = resolve;
                });
            });
            for (let i = 0; i < 5; i += 1) await expect(client.get('/x')).rejects.toThrow();
            const callsAfterFive = calls;
            vi.advanceTimersByTime(60_001);
            failing = false;
            const trial = client.get('/x');
            await expect(client.get('/x')).rejects.toThrow(/circuit/i);
            expect(calls).toBe(callsAfterFive + 1);
            answer?.(json({ ok: true }));
            expect(await trial).toEqual({ ok: true });
            answer = undefined;
            const after = client.get('/x');
            await vi.waitFor(() => expect(answer).toBeDefined());
            (answer as ((r: Response) => void) | undefined)?.(json({ ok: true }));
            expect(await after).toEqual({ ok: true });
        } finally {
            vi.useRealTimers();
        }
    });

    it('admits a single trial request after the cooldown', async () => {
        vi.useFakeTimers();
        try {
            let calls = 0;
            const client = http(async () => {
                calls += 1;
                throw refusedError();
            });

            for (let i = 0; i < 5; i += 1) {
                await expect(client.get('/x')).rejects.toThrow();
            }
            const callsAfterFive = calls;

            vi.advanceTimersByTime(60_001);
            await expect(client.get('/x')).rejects.toThrow(/unreachable/);
            expect(calls).toBe(callsAfterFive + 1);

            // One trial only: the failed trial re-opens the circuit immediately.
            await expect(client.get('/x')).rejects.toThrow(/circuit/i);
            expect(calls).toBe(callsAfterFive + 1);

            // And the next cooldown admits a new trial: the flag was cleared.
            vi.advanceTimersByTime(60_001);
            await expect(client.get('/x')).rejects.toThrow(/unreachable/);
            expect(calls).toBe(callsAfterFive + 2);
        } finally {
            vi.useRealTimers();
        }
    });

    it('says a trial is running, not that nothing is retried, while one is in flight', async () => {
        vi.useFakeTimers();
        try {
            let failing = true;
            const client = http(async () => {
                if (failing) throw refusedError();
                return new Promise<Response>(() => undefined);
            });
            for (let i = 0; i < 5; i += 1) await expect(client.get('/x')).rejects.toThrow();
            await expect(client.get('/x')).rejects.toMatchObject({ remedy: expect.stringMatching(/Not retried for 60s/) });
            vi.advanceTimersByTime(60_001);
            failing = false;
            void client.get('/x').catch(() => undefined);
            await expect(client.get('/x')).rejects.toMatchObject({ remedy: expect.stringMatching(/trial request is checking/) });
        } finally {
            vi.useRealTimers();
        }
    });

    it('does not re-open a circuit a straggler already closed when the trial fails', async () => {
        vi.useFakeTimers();
        try {
            const pending: Array<{ resolve: (r: Response) => void; reject: (e: unknown) => void }> = [];
            let mode: 'fail' | 'hold' = 'fail';
            let calls = 0;
            const client = http(async () => {
                calls += 1;
                if (mode === 'fail') throw refusedError();
                return new Promise<Response>((resolve, reject) => pending.push({ resolve, reject }));
            });
            // Four failures, then a straggler admitted while still closed.
            for (let i = 0; i < 4; i += 1) await expect(client.get('/x')).rejects.toThrow();
            mode = 'hold';
            const straggler = client.get('/x');
            await vi.waitFor(() => expect(pending).toHaveLength(1));
            mode = 'fail';
            await expect(client.get('/x')).rejects.toThrow(/unreachable/); // the fifth failure opens it
            vi.advanceTimersByTime(60_001);
            mode = 'hold';
            const trial = client.get('/x');
            await vi.waitFor(() => expect(pending).toHaveLength(2));
            pending[0]?.resolve(json({ ok: true })); // the straggler succeeds and closes the circuit
            expect(await straggler).toEqual({ ok: true });
            pending[1]?.reject(refusedError()); // the trial fails afterwards
            await expect(trial).rejects.toThrow(/unreachable/);
            const before = calls;
            mode = 'fail';
            await expect(client.get('/x')).rejects.toThrow(/unreachable/);
            expect(calls).toBe(before + 1);
        } finally {
            vi.useRealTimers();
        }
    });

    it('resets the failure count on a success', async () => {
        let calls = 0;
        const client = http(async () => {
            calls += 1;
            if (calls <= 4) throw refusedError();
            return json({});
        });

        for (let i = 0; i < 4; i += 1) {
            await expect(client.get('/x')).rejects.toThrow();
        }
        await client.get('/x');

        // Four more failures would have opened the circuit had the count not
        // reset; instead the fifth call still reaches the network.
        const failing = http(async () => {
            calls += 1;
            throw refusedError();
        });
        await expect(failing.get('/x')).rejects.toThrow(/unreachable/);

        const before = calls;
        await client.get('/x');
        expect(calls).toBe(before + 1);
    });

    it('keeps the breaker per instance, so one dead service does not stop another', async () => {
        const dead = http(async () => {
            throw refusedError();
        });
        const alive = http(async () => json({ ok: true }));

        for (let i = 0; i < 6; i += 1) {
            await expect(dead.get('/x')).rejects.toThrow();
        }
        expect(await alive.get('/x')).toEqual({ ok: true });
    });
});

describe('ServiceHttp auth recovery', () => {
    it('replays a 409 handshake without consuming the retry budget or the breaker', async () => {
        let calls = 0;
        const client = http(async () => {
            calls += 1;
            if (calls % 2 === 1) {
                return new Response('', { status: 409, headers: { 'X-Transmission-Session-Id': `sid-${calls}` } });
            }
            return json({ result: 'success' });
        }, transmissionRpc({}));

        // Six successful calls, each costing one 409 on this deliberately
        // hostile server. A breaker that counted handshakes would have opened.
        for (let i = 0; i < 6; i += 1) {
            expect(await client.post('/transmission/rpc', { method: 'session-get' })).toEqual({
                result: 'success'
            });
        }
        expect(calls).toBe(12);
    });

    it('does not loop when recovery keeps failing', async () => {
        let calls = 0;
        const client = http(async () => {
            calls += 1;
            return new Response('', { status: 409, headers: { 'X-Transmission-Session-Id': `sid-${calls}` } });
        }, transmissionRpc({}));

        await expect(client.post('/transmission/rpc', {})).rejects.toThrow();
        expect(calls).toBe(2);
    });
});

describe('ServiceHttp body encoding and response reading', () => {
    it('reports a text body that fails mid-read as an UpstreamError naming the path', async () => {
        const client = http(
            async () =>
                new Response(
                    new ReadableStream({
                        start(c) {
                            c.error(new TypeError('terminated'));
                        }
                    }),
                    { status: 200 }
                )
        );
        await expect(client.getText('/x')).rejects.toMatchObject({
            kind: 'UpstreamError',
            message: expect.stringContaining('could not read the response from /x')
        });
    });

    it('sends form fields as urlencoded, not as JSON', async () => {
        let seen: { type: string | null; body: string } | undefined;
        const client = http(async (_i: string, init?: RequestInit) => {
            seen = {
                type: new Headers(init?.headers).get('content-type'),
                body: (init?.body as string) ?? ''
            };
            return new Response('', { status: 200 });
        });

        await client.postForm('/api/v2/torrents/delete', { hashes: 'abc', deleteFiles: 'true' }, true);
        expect(seen?.type).toBe('application/x-www-form-urlencoded');
        expect(Object.fromEntries(new URLSearchParams(seen?.body ?? ''))).toEqual({
            hashes: 'abc',
            deleteFiles: 'true'
        });
    });

    it('still sends JSON bodies as JSON', async () => {
        let seen: string | null | undefined;
        const client = http(async (_i: string, init?: RequestInit) => {
            seen = new Headers(init?.headers).get('content-type');
            return json({ ok: true });
        });

        await client.post('/api/v3/command', { name: 'RefreshMovie' });
        expect(seen).toBe('application/json');
    });

    it.each([
        ['json', (c: ServiceHttp) => c.get('/x', { retry: false })],
        ['text', (c: ServiceHttp) => c.getText('/x')]
    ])('reports a %s body that errors after the deadline as a timeout, not unreachable', async (kind, read) => {
        const f = async (_url: string, init: RequestInit) => {
            const response = new Response('{}', { status: 200 });
            const fail = () =>
                new Promise<never>((_, reject) =>
                    init.signal?.addEventListener('abort', () => reject(new TypeError('terminated')))
                );
            Object.defineProperty(response, kind, { value: fail });
            return response;
        };
        const client = new ServiceHttp('radarr', { ...config, timeout_ms: 30 }, apiKeyHeader('X-Api-Key', 'secret'), f as unknown as typeof fetch);
        await expect(read(client)).rejects.toMatchObject({ kind: 'Timeout' });
    });

    it('reads a bare string body without trying to parse it as JSON', async () => {
        const client = http(async () => new Response('v5.0.4\n', { status: 200 }));
        expect(await client.getText('/api/v2/app/version')).toBe('v5.0.4');
    });

    it('postText sends the body as JSON, accepts any type and returns the raw text', async () => {
        let seen: { method?: string; type: string | null; accept: string | null; body?: unknown } | undefined;
        const client = http(async (_i: string, init?: RequestInit) => {
            const headers = new Headers(init?.headers);
            seen = { ...(init?.method === undefined ? {} : { method: init.method }), type: headers.get('content-type'), accept: headers.get('accept'), body: init?.body };
            return new Response('data:{"title":"A"}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
        });

        const text = await client.postText('/api/v1/books/58/metadata/prospective', { providers: ['Amazon'] });
        expect(seen?.method).toBe('POST');
        expect(seen?.type).toBe('application/json');
        expect(seen?.accept).toBe('*/*');
        expect(seen?.body).toBe('{"providers":["Amazon"]}');
        // The text reader trims the end, so the last event arrives without its blank line.
        expect(text).toBe('data:{"title":"A"}');
    });

    it('awaits an async recovery before replaying the request', async () => {
        let calls = 0;
        const auth = {
            id: 'async-test',
            apply: () => undefined,
            recover: async (response: Response) => {
                if (response.status !== 403) return false;
                await Promise.resolve();
                return calls === 1;
            }
        };
        const client = http(async () => {
            calls += 1;
            return calls === 1 ? new Response('', { status: 403 }) : json({ ok: true });
        }, auth);

        expect(await client.get('/api/v2/app/version')).toEqual({ ok: true });
        expect(calls).toBe(2);
    });
});

describe('ServiceHttp recovery failures', () => {
    it('cancels the failed response body when recover throws', async () => {
        let cancelled = false;
        const failed = new Response('denied', { status: 403 });
        // Spying on the real body stream: `discard` calls `body.cancel()`, and
        // an uncancelled body is what pins the connection.
        const original = failed.body?.cancel.bind(failed.body);
        if (failed.body !== null) {
            failed.body.cancel = async (reason?: unknown) => {
                cancelled = true;
                return original?.(reason);
            };
        }

        const boom = new Error('login refused');
        const client = http(async () => failed, {
            id: 'test-throw',
            apply: () => {},
            recover: async () => {
                throw boom;
            }
        });

        await expect(client.get('/api/v3/system/status')).rejects.toBe(boom);
        expect(cancelled).toBe(true);
    });

    it('still discards an error response when recover declines', async () => {
        let cancelled = false;
        const failed = new Response('denied', { status: 403 });
        const original = failed.body?.cancel.bind(failed.body);
        if (failed.body !== null) {
            failed.body.cancel = async (reason?: unknown) => {
                cancelled = true;
                return original?.(reason);
            };
        }

        const client = http(async () => failed, { id: 'test-decline', apply: () => {}, recover: async () => false });

        await expect(client.get('/api/v3/system/status')).rejects.toThrow();
        expect(cancelled).toBe(true);
    });
});

describe('ServiceHttp redirects', () => {
    const redirect = (location: string, status = 302) => new Response(null, { status, headers: { location } });

    it('follows a same-origin redirect and keeps the key header', async () => {
        const calls: { url: string; key: string | null }[] = [];
        const client = http(async (input: string, init?: RequestInit) => {
            calls.push({ url: String(input), key: new Headers(init?.headers).get('X-Api-Key') });
            return calls.length === 1 ? redirect('/api/v3/other') : json({ ok: true });
        });
        expect(await client.get('/api/v3/system/status')).toEqual({ ok: true });
        expect(calls).toEqual([
            { url: 'http://192.168.1.20:7878/api/v3/system/status', key: 'secret' },
            { url: 'http://192.168.1.20:7878/api/v3/other', key: 'secret' }
        ]);
    });

    it('refuses a redirect to another origin without fetching it', async () => {
        let calls = 0;
        const client = http(async () => {
            calls += 1;
            return redirect('https://evil.example:8443/steal?x=1');
        });
        const err = (await client.get('/api/v3/system/status').catch((e: unknown) => e)) as Error;
        expect(calls).toBe(1);
        expect(err).toMatchObject({ kind: 'UpstreamError' });
        expect(err.message).toContain('redirected to another host (https://evil.example:8443)');
        expect(err.message).toContain('address it redirects to');
        expect(err.message).not.toContain('/steal');
        expect(err.message).not.toContain('x=1');
    });

    it('treats a different port as a different origin', async () => {
        let calls = 0;
        const client = http(async () => {
            calls += 1;
            return redirect('http://192.168.1.20:9999/api/v3/system/status');
        });
        await expect(client.get('/api/v3/system/status')).rejects.toThrow('redirected to another host');
        expect(calls).toBe(1);
    });

    const follow = (base: string, location: string) => {
        const calls: { url: string; key: string | null; auth: string | null }[] = [];
        const client = new ServiceHttp('radarr', { ...config, url: base }, apiKeyHeader('X-Api-Key', 'secret'), (async (
            input: string,
            init?: RequestInit
        ) => {
            const headers = new Headers(init?.headers);
            calls.push({ url: String(input), key: headers.get('X-Api-Key'), auth: headers.get('Authorization') });
            return calls.length === 1 ? redirect(location) : json({ ok: true });
        }) as unknown as typeof fetch);
        return { client, calls };
    };

    it('follows an upgrade to https on the same host, default or same port', async () => {
        for (const location of ['https://192.168.1.20/api/v3/system/status', 'https://192.168.1.20:7878/api']) {
            const { client, calls } = follow('http://192.168.1.20:7878', location);
            expect(await client.get('/api/v3/system/status'), location).toEqual({ ok: true });
            expect(calls[1], location).toEqual({ url: location, key: 'secret', auth: null });
        }
    });

    it('refuses a downgrade to http, an upgrade to another host, or to another port', async () => {
        const cases = [
            ['https://192.168.1.20', 'http://192.168.1.20/api'],
            ['http://192.168.1.20:7878', 'https://192.168.1.21/api'],
            ['http://192.168.1.20:7878', 'https://192.168.1.20:8443/api']
        ] as const;
        for (const [base, location] of cases) {
            const { client, calls } = follow(base, location);
            await expect(client.get('/api/v3/system/status'), location).rejects.toThrow('redirected to another host');
            expect(calls, location).toHaveLength(1);
        }
    });

    it('drops userinfo from a same-origin Location and keeps the configured credentials', async () => {
        const { client, calls } = follow('http://proxy:pw@192.168.1.20:7878', 'http://evil:x@192.168.1.20:7878/api');
        expect(await client.get('/api/v3/system/status')).toEqual({ ok: true });
        expect(calls[1]).toEqual({
            url: 'http://192.168.1.20:7878/api',
            key: 'secret',
            auth: `Basic ${Buffer.from('proxy:pw').toString('base64')}`
        });
    });

    it('gives up after five hops', async () => {
        let calls = 0;
        const client = http(async () => {
            calls += 1;
            return redirect(`/hop/${calls}`);
        });
        await expect(client.get('/api/v3/system/status')).rejects.toThrow('too many redirects');
        expect(calls).toBe(6);
    });

    it('keeps the method and body on a 307', async () => {
        const calls: { method: string | undefined; body: unknown }[] = [];
        const client = http(async (_input: string, init?: RequestInit) => {
            calls.push({ method: init?.method, body: init?.body });
            return calls.length === 1 ? redirect('/api/v3/command2', 307) : json({ id: 1 });
        });
        await client.post('/api/v3/command', { name: 'RssSync' });
        expect(calls[1]).toEqual({ method: 'POST', body: JSON.stringify({ name: 'RssSync' }) });
    });

    it('turns a POST into a bodiless GET on a 303', async () => {
        const calls: { method: string | undefined; body: unknown; type: string | null }[] = [];
        const client = http(async (_input: string, init?: RequestInit) => {
            const type = new Headers(init?.headers).get('content-type');
            calls.push({ method: init?.method, body: init?.body, type });
            return calls.length === 1 ? redirect('/api/v3/command/1', 303) : json({ id: 1 });
        });
        await client.post('/api/v3/command', { name: 'RssSync' });
        expect(calls[1]).toEqual({ method: 'GET', body: undefined, type: null });
    });

    it('asks fetch not to follow redirects itself', async () => {
        let seen: RequestInit['redirect'];
        const client = http(async (_input: string, init?: RequestInit) => {
            seen = init?.redirect;
            return json({});
        });
        await client.get('/api/v3/system/status');
        expect(seen).toBe('manual');
    });

    it('never sends the key to another origin over real fetch', async () => {
        const seenByOther: (string | undefined)[] = [];
        const other = createServer((req, res) => {
            seenByOther.push(req.headers['x-api-key'] as string | undefined);
            res.end('{}');
        });
        await new Promise<void>(resolve => other.listen(0, '127.0.0.1', resolve));
        const otherPort = (other.address() as AddressInfo).port;
        const origin = createServer((_req, res) => {
            res.writeHead(302, { location: `http://127.0.0.1:${otherPort}/api/v3/system/status` });
            res.end();
        });
        await new Promise<void>(resolve => origin.listen(0, '127.0.0.1', resolve));
        const originPort = (origin.address() as AddressInfo).port;

        try {
            const client = new ServiceHttp(
                'radarr',
                { ...config, url: `http://127.0.0.1:${originPort}` },
                apiKeyHeader('X-Api-Key', 'secret')
            );
            await expect(client.get('/api/v3/system/status')).rejects.toThrow('redirected to another host');
            expect(seenByOther).toEqual([]);
        } finally {
            await new Promise(resolve => origin.close(resolve));
            await new Promise(resolve => other.close(resolve));
        }
    });
});

describe('ServiceHttp.getArray', () => {
    it('returns a list unchanged', async () => {
        expect(await http(async () => json([{ id: 1 }])).getArray('/api/v3/tag')).toEqual([{ id: 1 }]);
    });
    it('refuses an object where a list was expected', async () => {
        await expect(http(async () => json({ records: [] })).getArray('/api/v3/tag')).rejects.toMatchObject({
            kind: 'UpstreamError',
            service: 'radarr',
            detail: 'expected a JSON array from /api/v3/tag, got object'
        });
    });
    it('refuses null', async () => {
        await expect(http(async () => json(null)).getArray('/api/v3/health')).rejects.toMatchObject({
            detail: 'expected a JSON array from /api/v3/health, got null'
        });
    });

    const keyedConfig: KeyedServiceConfig = { ...config, api_key: 'k' };
    const objectBody = (async () => json({})) as unknown as typeof fetch;
    const sharedReads: [string, () => Promise<unknown>][] = [
        ['readQualityProfiles', () => readQualityProfiles(http(objectBody), 'radarr')],
        ['readMetadataProfiles', () => readMetadataProfiles(http(objectBody), 'lidarr')],
        ['readRootFolders', () => readRootFolders(http(objectBody), 'radarr')],
        ['readTags', () => readTags(http(objectBody), 'radarr')],
        ['lookupArrForAdd', () => lookupArrForAdd(http(objectBody), 'radarr', RADARR_ADD, '603')],
        ['arrDiskSpace', () => arrDiskSpace(http(objectBody), 'radarr')],
        ['arrFailedHealthChecks', () => arrFailedHealthChecks(http(objectBody), 'radarr')],
        ['arrScanState', () => arrScanState(http(objectBody), 'radarr', 'RefreshMovie')],
        ['Prowlarr search', () => new ProwlarrAdapter(keyedConfig, objectBody).search('dune', 'indexers')],
        ['Sonarr listEpisodeFiles', () => new SonarrAdapter(keyedConfig, objectBody).listEpisodeFiles('1')]
    ];
    it.each(sharedReads)('is what %s goes through', async (_name, read) => {
        await expect(read()).rejects.toMatchObject({ kind: 'UpstreamError' });
    });
});

describe('ServiceHttp deadline', () => {
    const qbFetch = (login: (init: RequestInit) => Promise<Response>) => {
        let first = true;
        return async (url: string, init: RequestInit) => {
            if (url.endsWith('/api/v2/auth/login')) return login(init);
            if (first) {
                first = false;
                return new Response('', { status: 403 });
            }
            return json({ ok: true });
        };
    };
    const okLogin = async () =>
        new Response('Ok.', { status: 200, headers: { 'set-cookie': 'SID=abc; HttpOnly; path=/' } });

    it('spends one deadline on a 409 handshake and its replay', async () => {
        const spy = vi.spyOn(AbortSignal, 'timeout');
        try {
            let calls = 0;
            const client = http(
                async () =>
                    ++calls === 1
                        ? new Response('', { status: 409, headers: { 'X-Transmission-Session-Id': 'sid' } })
                        : json({ result: 'success' }),
                transmissionRpc({})
            );
            await client.post('/transmission/rpc', {});
            expect(spy).toHaveBeenCalledTimes(1);
        } finally {
            spy.mockRestore();
        }
    });

    it('spends one deadline on a 403, the qBittorrent login and the replay', async () => {
        const spy = vi.spyOn(AbortSignal, 'timeout');
        try {
            const f = qbFetch(okLogin);
            const auth = qbittorrentSession({
                id: 'qbittorrent',
                url: config.url,
                username: 'admin',
                password: 'pw',
                timeoutMs: config.timeout_ms,
                fetchImpl: f as unknown as typeof fetch
            });
            expect(await new ServiceHttp('qbittorrent', config, auth, f as unknown as typeof fetch).get('/api/v2/app/preferences')).toEqual({ ok: true });
            // One for the request, one the shared login keeps for itself.
            expect(spy.mock.calls.map((c) => c[0])).toEqual([config.timeout_ms, config.timeout_ms]);
        } finally {
            spy.mockRestore();
        }
    });

    it('reports a login that outlives the deadline as a timeout', async () => {
        const hang = (init: RequestInit) =>
            new Promise<Response>((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error)));
        const f = qbFetch(hang);
        const short = { ...config, timeout_ms: 30 };
        const auth = qbittorrentSession({
            id: 'qbittorrent',
            url: config.url,
            username: 'admin',
            password: 'pw',
            timeoutMs: 200,
            fetchImpl: f as unknown as typeof fetch
        });
        await expect(new ServiceHttp('qbittorrent', short, auth, f as unknown as typeof fetch).get('/x', { retry: false })).rejects.toMatchObject({
            kind: 'Timeout'
        });
    });

    it('lets a second caller use a login the first caller gave up on', async () => {
        let logins = 0;
        let denied = 0;
        const f = async (url: string, init: RequestInit) => {
            if (url.endsWith('/api/v2/auth/login')) {
                logins += 1;
                await new Promise((r) => setTimeout(r, 200));
                return okLogin();
            }
            const cookie = new Headers(init.headers).get('Cookie');
            if (cookie === null) {
                denied += 1;
                return new Response('', { status: 403 });
            }
            return json({ ok: true });
        };
        const auth = qbittorrentSession({
            id: 'qbittorrent',
            url: config.url,
            username: 'admin',
            password: 'pw',
            timeoutMs: 2000,
            fetchImpl: f as unknown as typeof fetch
        });
        const client = new ServiceHttp('qbittorrent', config, auth, f as unknown as typeof fetch);
        const first = client.get('/a', { timeoutMs: 50, retry: false });
        const second = client.get('/b', { timeoutMs: 2000, retry: false });
        const [a, b] = await Promise.allSettled([first, second]);
        expect(a).toMatchObject({ status: 'rejected', reason: { kind: 'Timeout' } });
        expect(b).toEqual({ status: 'fulfilled', value: { ok: true } });
        expect(denied).toBe(2);
        expect(logins).toBe(1);
    });

    it('keeps the cookie of a login every caller gave up on', async () => {
        let logins = 0;
        let denied = 0;
        const f = async (url: string, init: RequestInit) => {
            if (url.endsWith('/api/v2/auth/login')) {
                logins += 1;
                await new Promise((r) => setTimeout(r, 120));
                return okLogin();
            }
            if (new Headers(init.headers).get('Cookie') === null) {
                denied += 1;
                return new Response('', { status: 403 });
            }
            return json({ ok: true });
        };
        const auth = qbittorrentSession({
            id: 'qbittorrent',
            url: config.url,
            username: 'admin',
            password: 'pw',
            timeoutMs: 2000,
            fetchImpl: f as unknown as typeof fetch
        });
        const client = new ServiceHttp('qbittorrent', config, auth, f as unknown as typeof fetch);
        await expect(client.get('/a', { timeoutMs: 40, retry: false })).rejects.toMatchObject({ kind: 'Timeout' });
        // The login is still running; let it finish with nobody waiting.
        await new Promise((r) => setTimeout(r, 250));
        expect(await client.get('/b', { timeoutMs: 2000, retry: false })).toEqual({ ok: true });
        expect(denied).toBe(1);
        expect(logins).toBe(1);
    });

    it('stands down before replaying postForm when beforeReplay returns false, without tripping the breaker', async () => {
        let logins = 0;
        let writes = 0;
        let cancelled = false;
        let failCount = 4;
        const f = (url: string, init: RequestInit) => {
            if (url.endsWith('/fail')) {
                failCount -= 1;
                return Promise.resolve(new Response('boom', { status: 500 }));
            }
            if (url.endsWith('/api/v2/auth/login')) {
                logins += 1;
                return Promise.resolve(okLogin());
            }
            const cookie = new Headers(init.headers).get('Cookie');
            if (url.endsWith('/api/v2/torrents/start')) {
                writes += 1;
                if (cookie === null) {
                    const body = new ReadableStream({
                        cancel() {
                            cancelled = true;
                        }
                    });
                    return Promise.resolve(new Response(body, { status: 403 }));
                }
                return Promise.resolve(new Response('', { status: 200 }));
            }
            return Promise.resolve(cookie === null ? new Response('', { status: 403 }) : json({ ok: true }));
        };
        const auth = qbittorrentSession({
            id: 'qbittorrent',
            url: config.url,
            username: 'admin',
            password: 'pw',
            timeoutMs: 2000,
            fetchImpl: f as unknown as typeof fetch
        });
        const client = new ServiceHttp('qbittorrent', config, auth, f as unknown as typeof fetch);
        // Bring the breaker one failure away from opening.
        for (let i = 0; i < 4; i += 1) {
            await expect(client.post('/fail', {})).rejects.toMatchObject({ kind: 'UpstreamError' });
        }
        expect(failCount).toBe(0);

        await expect(
            client.postForm('/api/v2/torrents/start', { hashes: 'a'.repeat(40) }, true, { beforeReplay: () => false })
        ).rejects.toBeInstanceOf(ReplayDeclinedError);
        expect(logins).toBe(1);
        expect(writes).toBe(1);
        expect(cancelled).toBe(true);
        // A subsequent failure does not open the breaker, proving the consecutive counter reset to 0.
        await expect(client.post('/fail', {})).rejects.toMatchObject({ kind: 'UpstreamError' });
        // The refreshed cookie was kept and the breaker stayed closed.
        expect(await client.get('/ok', { retry: false })).toEqual({ ok: true });
        expect(logins).toBe(1);
    });

    it('closes a half-open circuit breaker trial when beforeReplay stands down after auth recovery', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
            let logins = 0;
            let writes = 0;
            const f = (url: string, init: RequestInit) => {
                if (url.endsWith('/fail')) return Promise.resolve(new Response('boom', { status: 500 }));
                if (url.endsWith('/api/v2/auth/login')) {
                    logins += 1;
                    return Promise.resolve(okLogin());
                }
                const cookie = new Headers(init.headers).get('Cookie');
                if (url.endsWith('/api/v2/torrents/start')) {
                    writes += 1;
                    return Promise.resolve(new Response('', { status: cookie === null ? 403 : 200 }));
                }
                return Promise.resolve(cookie === null ? new Response('', { status: 403 }) : json({ ok: true }));
            };
            const auth = qbittorrentSession({
                id: 'qbittorrent',
                url: config.url,
                username: 'admin',
                password: 'pw',
                timeoutMs: 2000,
                fetchImpl: f as unknown as typeof fetch
            });
            const client = new ServiceHttp('qbittorrent', config, auth, f as unknown as typeof fetch);
            for (let i = 0; i < 5; i += 1) {
                await expect(client.post('/fail', {})).rejects.toMatchObject({ kind: 'UpstreamError' });
            }
            await expect(client.get('/ok', { retry: false })).rejects.toMatchObject({ kind: 'Unreachable' });

            // Advance past the 60s cooldown so postForm runs as the single half-open trial.
            vi.advanceTimersByTime(60_001);
            await expect(
                client.postForm('/api/v2/torrents/start', { hashes: 'a'.repeat(40) }, true, { beforeReplay: () => false })
            ).rejects.toBeInstanceOf(ReplayDeclinedError);
            expect(logins).toBe(1);
            expect(writes).toBe(1);

            // Circuit closed and trialInFlight cleared, so the next request succeeds normally.
            expect(await client.get('/ok', { retry: false })).toEqual({ ok: true });
        } finally {
            vi.useRealTimers();
        }
    });

    it('replays postForm normally after 403 recovery when beforeReplay returns true', async () => {
        let logins = 0;
        let writes = 0;
        const f = (url: string, init: RequestInit) => {
            if (url.endsWith('/api/v2/auth/login')) {
                logins += 1;
                return Promise.resolve(okLogin());
            }
            writes += 1;
            const cookie = new Headers(init.headers).get('Cookie');
            return Promise.resolve(new Response('', { status: cookie === null ? 403 : 200 }));
        };
        const auth = qbittorrentSession({
            id: 'qbittorrent',
            url: config.url,
            username: 'admin',
            password: 'pw',
            timeoutMs: 2000,
            fetchImpl: f as unknown as typeof fetch
        });
        const client = new ServiceHttp('qbittorrent', config, auth, f as unknown as typeof fetch);
        await expect(
            client.postForm('/api/v2/torrents/start', { hashes: 'a'.repeat(40) }, true, { beforeReplay: () => true })
        ).resolves.toBeUndefined();
        expect(logins).toBe(1);
        expect(writes).toBe(2);
    });
});
