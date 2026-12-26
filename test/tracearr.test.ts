import { describe, expect, it } from 'vitest';
import { ConfigSchema } from '../src/config/schema.ts';
import { fenceText } from '../src/core/fence.ts';
import { TracearrAdapter } from '../src/services/tracearr.ts';

const config = { url: 'http://192.0.2.10:3000', api_key: 'trr_pub_k', timeout_ms: 5000, permissions: { safe_write: false, destructive: false } };

const SERVERS = '/api/v2/public/servers';
const server = (over: Record<string, unknown> = {}) => ({
    server_id: '00000000-0000-4000-8000-000000000001',
    server_name: 'Attic',
    status: 'up',
    reason: null,
    server_type: 'jellyfin',
    historical: false,
    active_streams: 0,
    version: '12.4.0',
    ...over
});
const answer = (servers: unknown[]) => ({ data: servers, tracearr_version: 'v3.3.3' });

/** Answers `/servers`; a number answers with that status. `seen` records every request. */
function stub(body: unknown, seen: { line: string; auth: string | null }[] = []): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        seen.push({ line: `${init?.method ?? 'GET'} ${url.pathname}`, auth: new Headers(init?.headers).get('Authorization') });
        if (url.pathname !== SERVERS) return new Response('{}', { status: 404 });
        if (typeof body === 'number') return new Response('{"message":"no"}', { status: body });
        return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as unknown as typeof fetch;
}
const adapter = (body: unknown, seen?: { line: string; auth: string | null }[]) => new TracearrAdapter(config, stub(body, seen));
const findings = (...servers: unknown[]) => adapter(answer(servers)).getFailedHealthChecks();

describe('TracearrAdapter connection', () => {
    it('reads its version from the servers list, with the key as a bearer token', async () => {
        const seen: { line: string; auth: string | null }[] = [];
        expect(await adapter(answer([server()]), seen).testConnection()).toMatchObject({ ok: true, version: '3.3.3' });
        expect(seen).toEqual([{ line: `GET ${SERVERS}`, auth: 'Bearer trr_pub_k' }]);
    });

    it('says where the key comes from when Tracearr refuses it', async () => {
        expect(await adapter(401).testConnection()).toMatchObject({ ok: false, error: { kind: 'AuthFailed', remedy: expect.stringContaining('Settings') } });
    });

    it('refuses a Tracearr older than the one that added the servers list', async () => {
        const result = await adapter({ data: [], tracearr_version: 'v2.6.3' }).testConnection();
        expect(result.ok).toBe(false);
    });

    it('reads once for a connection test and the health checks after it', async () => {
        const seen: { line: string; auth: string | null }[] = [];
        const a = adapter(answer([server()]), seen);
        await a.testConnection();
        await a.getFailedHealthChecks();
        expect(seen).toHaveLength(1);
    });
});

describe('TracearrAdapter health', () => {
    it('finds nothing wrong with a server it reaches', async () => {
        expect(await findings(server())).toEqual([]);
    });

    it('reports a server it cannot reach, since its plays go unrecorded', async () => {
        const [found, ...rest] = await findings(server({ status: 'down' }), server({ server_name: 'Cellar' }));
        expect(rest).toEqual([]);
        expect(found).toMatchObject({ service: 'tracearr', source: 'servers', type: 'error' });
        expect(found?.message).toContain('Attic');
        expect(found?.message).toContain('not being recorded');
    });

    it('says when the media server rejected the credentials Tracearr holds', async () => {
        const [found] = await findings(server({ status: 'down', reason: 'unauthorized' }));
        expect(found?.message).toContain('rejected');
    });

    it('warns about a server it has had no recent contact with', async () => {
        expect(await findings(server({ status: 'unknown' }))).toMatchObject([{ type: 'warning' }]);
    });

    it('leaves out a server switched to historical, which Tracearr no longer contacts', async () => {
        expect(await findings(server({ status: 'unknown', historical: true }))).toEqual([]);
    });

    it('warns when no media server is connected at all', async () => {
        expect(await findings()).toMatchObject([{ type: 'warning', message: expect.stringContaining('no media server') }]);
    });

    it('fences the server name, which somebody typed', async () => {
        const [found] = await findings(server({ status: 'down', server_name: 'Attic' }));
        expect(found?.message).toContain(fenceText('Attic', { service: 'tracearr', field: 'server_name' }));
    });
});

describe('tracearr config', () => {
    const AUTH = { bearer_token: 'a'.repeat(64), password_hash: 'scrypt$00$11' };
    const parse = (tracearr: unknown) => ConfigSchema.safeParse({ auth: AUTH, services: { tracearr } });

    it('reads write permissions as off, since nothing writes to it', () => {
        const parsed = parse({ url: 'http://tracearr:3000', api_key: 'k', permissions: { safe_write: true, destructive: true } });
        expect(parsed.data?.services.tracearr?.permissions).toEqual({ safe_write: false, destructive: false });
    });

    it('refuses a list of instances', () => {
        expect(parse([{ url: 'http://a:3000', api_key: 'k' }]).error?.message).toMatch(/single block/);
    });
});
