import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ConfigSchema } from '../src/config/schema.ts';
import { fenceText } from '../src/core/fence.ts';
import { TdarrAdapter } from '../src/services/tdarr.ts';
import { buildStackHealth, transcodeLine } from '../src/tools/stackHealth.ts';

const config = { url: 'http://192.0.2.10:8266', timeout_ms: 5000, permissions: { safe_write: false, destructive: false } };
const fixture = (name: string): Record<string, unknown> =>
    JSON.parse(readFileSync(new URL(`./fixtures/tdarr/${name}.json`, import.meta.url), 'utf8')) as Record<string, unknown>;

const PATH = fixture('file-queued')._id as string;
const NODE = Object.values(fixture('nodes'))[0] as Record<string, unknown>;

type Seen = { line: string; key: string | null; body?: { data: Record<string, unknown> } };
type Setup = { nodes?: unknown; statistics?: unknown; files?: Record<string, unknown>; status?: number; seen?: Seen[] };

/** Answers as the captured server did: an unknown id is a 200 with an empty body. */
function tdarr({ nodes = fixture('nodes'), statistics = fixture('statistics'), files = {}, status, seen = [] }: Setup = {}, api_key?: string): TdarrAdapter {
    const impl = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        const body = init?.body === undefined ? undefined : (JSON.parse(String(init.body)) as { data: Record<string, unknown> });
        seen.push({ line: `${init?.method ?? 'GET'} ${url.pathname}`, key: new Headers(init?.headers).get('x-api-key'), ...(body === undefined ? {} : { body }) });
        const json = (v: unknown) => new Response(v === undefined ? '' : JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });
        if (url.pathname === '/api/v2/status') return json(fixture('status'));
        if (status !== undefined) return new Response('', { status });
        if (url.pathname === '/api/v2/get-nodes') return json(nodes);
        if (url.pathname === '/api/v2/cruddb') return json(body?.data.collection === 'StatisticsJSONDB' ? statistics : files[String(body?.data.docID)]);
        return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;
    return new TdarrAdapter({ ...config, ...(api_key === undefined ? {} : { api_key }) }, impl);
}

describe('TdarrAdapter reads only', () => {
    it('sends cruddb nothing but getById on two collections, whatever is asked of it', async () => {
        const seen: Seen[] = [];
        const a = tdarr({ seen, files: { [PATH]: fixture('file-queued') } });
        // Every public method, so one added later has to be added here too.
        const calls: Record<string, () => Promise<unknown>> = {
            getVersion: () => a.getVersion(),
            testConnection: () => a.testConnection(),
            getFailedHealthChecks: () => a.getFailedHealthChecks(),
            readTranscodeOverview: () => a.readTranscodeOverview(),
            readTranscodeState: () => a.readTranscodeState(PATH)
        };
        expect(Object.getOwnPropertyNames(TdarrAdapter.prototype).filter(n => n !== 'constructor').sort()).toEqual(Object.keys(calls).sort());
        for (const call of Object.values(calls)) await call();

        expect([...new Set(seen.map(s => s.line))].sort()).toEqual(['GET /api/v2/get-nodes', 'GET /api/v2/status', 'POST /api/v2/cruddb']);
        const sent = seen.flatMap(s => (s.body === undefined ? [] : [s.body.data]));
        expect(new Set(sent.map(d => d.mode))).toEqual(new Set(['getById']));
        expect(new Set(sent.map(d => d.collection))).toEqual(new Set(['StatisticsJSONDB', 'FileJSONDB']));
        for (const d of sent) expect(Object.keys(d).sort()).toEqual(['collection', 'docID', 'mode']);
    });

    it('names the cruddb route and its mode once each in the source', () => {
        const source = readFileSync(new URL('../src/services/tdarr.ts', import.meta.url), 'utf8');
        expect(source.match(/postText\(|\.post\(|\.put\(|\.delete\(|\.patch\(/g)).toEqual(['postText(']);
        expect(source.match(/mode: \w+/g)).toEqual(['mode: READ_MODE']);
        expect(source).toContain("const READ_MODE = 'getById';");
    });
});

describe('TdarrAdapter connection', () => {
    it('reads its version, and sends no key when it has none', async () => {
        const seen: Seen[] = [];
        expect(await tdarr({ seen }).testConnection()).toMatchObject({ ok: true, version: '2.86.01' });
        expect(seen.map(s => s.key)).toEqual([null, null]);
    });

    it('sends the key on every request when it has one', async () => {
        const seen: Seen[] = [];
        await tdarr({ seen }, 'tapi_k').testConnection();
        expect(seen.map(s => s.key)).toEqual(['tapi_k', 'tapi_k']);
    });

    it('fails when the status answers but the nodes refuse the key, and says where a key comes from', async () => {
        expect(await tdarr({ status: 401 }).testConnection()).toMatchObject({ ok: false, error: { kind: 'AuthFailed', remedy: expect.stringContaining('API Keys') } });
    });
});

describe('TdarrAdapter health', () => {
    const calm = { ...fixture('statistics'), table3Count: 0 };

    it('finds nothing wrong with a connected node and no failures', async () => {
        expect(await tdarr({ statistics: calm }).getFailedHealthChecks()).toEqual([]);
    });

    it('counts failed transcodes as a notice', async () => {
        expect(await tdarr().getFailedHealthChecks()).toMatchObject([{ service: 'tdarr', type: 'notice', message: expect.stringContaining('149 transcode(s) failed or were cancelled') }]);
    });

    it('warns when no node is connected', async () => {
        expect(await tdarr({ nodes: {}, statistics: calm }).getFailedHealthChecks()).toMatchObject([{ type: 'warning', message: expect.stringContaining('No node') }]);
    });

    it('warns when every node is paused, and not when one still runs', async () => {
        const paused = { ...NODE, nodePaused: true };
        expect(await tdarr({ nodes: { a: paused }, statistics: calm }).getFailedHealthChecks()).toMatchObject([{ type: 'warning' }]);
        expect(await tdarr({ nodes: { a: paused, b: NODE }, statistics: calm }).getFailedHealthChecks()).toEqual([]);
    });
});

describe('TdarrAdapter overview', () => {
    it('counts files held out of the queue apart from an empty queue', async () => {
        const { files, nodes } = await tdarr().readTranscodeOverview();
        const s = fixture('statistics') as Record<string, number>;
        expect(files).toEqual({ total: s.totalFileCount, queued: 0, done: 4207, failed: 149, heldBack: s.totalFileCount! - 4207 - 149 });
        expect(files.heldBack).toBeGreaterThan(20_000);
        expect(nodes).toEqual([{ name: fenceText('Node 1', { service: 'tdarr', field: 'nodeName' }), paused: false, busyWorkers: 0, transcodeWorkers: 1 }]);
    });

    // No capture holds a worker yet. Tdarr's own web UI reads `idle` on each entry.
    it('counts a worker listed as idle as not busy', async () => {
        const workers = { a: { idle: true }, b: { idle: false }, c: {} };
        const { nodes } = await tdarr({ nodes: { a: { ...NODE, workers } } }).readTranscodeOverview();
        expect(nodes[0]?.busyWorkers).toBe(2);
    });

    it('passes on nothing else a node says, such as the API key in its config', async () => {
        const nodes = { a: { ...NODE, config: { apiKey: 'tapi_secret', ffmpegPath: '/private/ffmpeg' } } };
        const text = JSON.stringify(await tdarr({ nodes }).readTranscodeOverview());
        expect(text).not.toContain('tapi_secret');
        expect(text).not.toContain('/private');
    });

    it('fails when the counts are missing, rather than reporting an empty queue', async () => {
        await expect(tdarr({ statistics: { _id: 'statistics' } }).readTranscodeOverview()).rejects.toThrow(/no file counts/);
        // `undefined` would take the default, so an absent document is a `null` one.
        await expect(tdarr({ statistics: null }).readTranscodeOverview()).rejects.toThrow(/no file counts/);
    });
});

describe('TdarrAdapter file lookup', () => {
    it.each([
        ['file-queued', 'waiting'],
        ['file-success', 'done'],
        ['file-not-required', 'done'],
        ['file-error', 'failed']
    ])('reads the captured %s as %s', async (name, state) => {
        expect(await tdarr({ files: { [PATH]: fixture(name) } }).readTranscodeState(PATH)).toBe(state);
    });

    // Not captured: the live Tdarr has no such file. The values are from `IFileObject.ts` in Tdarr_Plugins.
    it.each([
        ['Hold', 'waiting'],
        ['Transcode cancelled', 'cancelled']
    ])('reads %s, which Tdarr lists in its plugin types, as %s', async (value, state) => {
        expect(await tdarr({ files: { [PATH]: { _id: PATH, TranscodeDecisionMaker: value } } }).readTranscodeState(PATH)).toBe(state);
    });

    it('reads a state it has no name for as unknown', async () => {
        expect(await tdarr({ files: { [PATH]: { _id: PATH, TranscodeDecisionMaker: 'Something new' } } }).readTranscodeState(PATH)).toBe('unknown');
    });

    it('has no answer for a path Tdarr does not know, which it answers with an empty body', async () => {
        const seen: Seen[] = [];
        expect(await tdarr({ seen }).readTranscodeState('/elsewhere/a.mkv')).toBeUndefined();
        expect(seen.map(s => s.body?.data)).toEqual([{ collection: 'FileJSONDB', mode: 'getById', docID: '/elsewhere/a.mkv' }]);
    });

    it('does not take another file for the one asked about', async () => {
        expect(await tdarr({ files: { '/a.mkv': fixture('file-error') } }).readTranscodeState('/a.mkv')).toBeUndefined();
    });
});

describe('tdarr in get_stack_health', () => {
    it('carries the overview at standard and full, and leaves it out at minimal', async () => {
        for (const detail of ['standard', 'full'] as const) {
            expect((await buildStackHealth([tdarr()], { detail, limit: 50 })).transcoding).toMatchObject({ service: 'tdarr', files: { failed: 149 } });
        }
        expect('transcoding' in (await buildStackHealth([tdarr()], { detail: 'minimal', limit: 50 }))).toBe(false);
    });

    it('is degraded, with no overview, when its counts cannot be read', async () => {
        const result = await buildStackHealth([tdarr({ statistics: {} })], { detail: 'standard', limit: 50 });
        expect(result.degraded).toEqual(['tdarr']);
        expect(result.transcoding).toBeUndefined();
    });

    it('says in the summary that unprocessed files are held out of the queue', () => {
        const line = (heldBack: number) => transcodeLine({ service: 'tdarr', nodes: [], files: { total: 9, queued: 0, heldBack, done: 4, failed: 1 } });
        expect(line(4)).toBe(' tdarr: 0 file(s) queued, 4 not processed and held out of the queue, 1 failed or cancelled.');
        expect(line(0)).toBe(' tdarr: 0 file(s) queued, 1 failed or cancelled.');
        expect(transcodeLine(undefined)).toBe('');
    });
});

describe('tdarr config', () => {
    const AUTH = { bearer_token: 'a'.repeat(64), password_hash: 'scrypt$00$11' };
    const parse = (value: unknown) => ConfigSchema.safeParse({ auth: AUTH, services: { tdarr: value } });

    it('takes a url alone, and reads write permissions as off', () => {
        const parsed = parse({ url: 'http://tdarr:8266', permissions: { safe_write: true, destructive: true } });
        expect(parsed.data?.services.tdarr?.api_key).toBeUndefined();
        expect(parsed.data?.services.tdarr?.permissions).toEqual({ safe_write: false, destructive: false });
    });

    it('refuses a list of instances', () => {
        expect(parse([{ url: 'http://a:8266' }]).error?.message).toMatch(/single block/);
    });
});
