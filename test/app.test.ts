import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import { describe, expect, it, vi } from 'vitest';
import { buildApp, instructionsFor } from '../src/app.ts';
import { ConfigSchema, ServiceIdSchema, type Config, type ServiceId } from '../src/config/schema.ts';
import { WriteAudit } from '../src/core/audit.ts';
import { attachLogStore, detachLogStore } from '../src/core/logger.ts';
import { LogStore } from '../src/core/logs.ts';
import { LogLimiter } from '../src/core/logLimiter.ts';
import { Runtime } from '../src/core/runtime.ts';
import { hashPassword } from '../src/core/session.ts';
import { EmbyAdapter } from '../src/services/emby.ts';
import { JellyfinAdapter } from '../src/services/jellyfin.ts';
import { LidarrAdapter } from '../src/services/lidarr.ts';
import { PlexAdapter } from '../src/services/plex.ts';
import { RadarrAdapter } from '../src/services/radarr.ts';
import type { ProfileDiagnosticsCapable, ServiceAdapter } from '../src/services/types.ts';
import { DRIFT_PENDING_NOTE, NO_MATCHING_INSTANCE_NOTE } from '../src/tools/profileIssues/index.ts';
import { TOOL_SERVICES } from '../src/mcp/toolSurface.ts';
import { TOOL_NAMES, WRITE_TOOLS } from '../src/tools/register.ts';
import { rpcPayload as parseRpcPayload } from '../scripts/lib/rpc.ts';
import { jsonResponse } from './helpers/serve.ts';

const TOKEN = 'a'.repeat(64);
const WRONG = 'b'.repeat(64);

/** In-memory, so these tests never touch a config directory. */
const audit = () => WriteAudit.ephemeral();

const PASSWORD_HASH = await hashPassword('unused-here');

const configWith = (over: Record<string, unknown> = {}): Config =>
    ConfigSchema.parse({
        auth: { bearer_token: TOKEN, password_hash: PASSWORD_HASH, ...over },
        services: {}
    });

const config = configWith();

const appWith = (cfg: Config, adapters: readonly ServiceAdapter[] = []) =>
    buildApp({
        runtime: Runtime.fromConfig(cfg, audit(), { adapters }),
        audit: audit(),
        logs: LogStore.ephemeral()
    });

const app = () => appWith(config);

const rpc = (body: unknown, headers: Record<string, string> = {}) => ({
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(body)
});

const toolsList = { jsonrpc: '2.0', id: 1, method: 'tools/list' };

/**
 * Through the shared parser, not a fourth copy of the same slice: the framing
 * assumption lives in one place so it cannot drift between the scripts and
 * this suite.
 */
const rpcPayload = async (
    res: Response
): Promise<{ result?: Record<string, unknown>; error?: { code?: number; message?: string } }> =>
    parseRpcPayload<Record<string, unknown>>(await res.text());

/**
 * The 2026-07-28 envelope.
 *
 * `Mcp-Method` is mandatory on Streamable HTTP POSTs as of that revision
 * (SEP-2243), and a request without it is refused -32020 whatever the body
 * says — which looks exactly like an unimplemented method if you are not
 * expecting it. The SDK has also refused a missing `MCP-Protocol-Version`
 * header the same way since 2.1.0, when the body claims the revision.
 */
const modernRpc = (body: { method: string; params?: Record<string, unknown>; name?: string }) => ({
    method: 'POST',
    headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${TOKEN}`,
        'MCP-Protocol-Version': '2026-07-28',
        'Mcp-Method': body.method,
        // And `Mcp-Name` alongside it whenever the body names a target — a
        // resource uri, a tool name. `resources/read` without it is refused
        // -32020 exactly like a missing `Mcp-Method`, naming the header it
        // wanted.
        ...(body.name === undefined ? {} : { 'Mcp-Name': body.name })
    },
    body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: body.method,
        params: {
            ...(body.params ?? {}),
            _meta: {
                'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                'io.modelcontextprotocol/clientCapabilities': {}
            }
        }
    })
});

describe('GET /healthz', () => {
    it('is reachable without a token — it is a container probe, not an API', async () => {
        const res = await app().request('http://localhost:6060/healthz');
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ status: 'ok', name: 'arr-mcp' });
    });
});

describe('bearer auth on /mcp', () => {
    it('rejects a request with no Authorization header', async () => {
        const res = await app().request('http://localhost:6060/mcp', { method: 'POST' });
        expect(res.status).toBe(401);
        expect(res.headers.get('WWW-Authenticate')).toMatch(/^Bearer/);
    });

    it('rejects a wrong token', async () => {
        const res = await app().request(
            'http://localhost:6060/mcp',
            rpc(toolsList, { Authorization: `Bearer ${WRONG}` })
        );
        expect(res.status).toBe(401);
    });

    it('rejects a token of the wrong length without throwing', async () => {
        const res = await app().request('http://localhost:6060/mcp', rpc(toolsList, { Authorization: 'Bearer short' }));
        expect(res.status).toBe(401);
    });

    it('rejects a non-Bearer scheme', async () => {
        const res = await app().request(
            'http://localhost:6060/mcp',
            rpc(toolsList, { Authorization: `Basic ${Buffer.from('u:p').toString('base64')}` })
        );
        expect(res.status).toBe(401);
    });

    it('rejects a bare token with no scheme', async () => {
        const res = await app().request('http://localhost:6060/mcp', rpc(toolsList, { Authorization: TOKEN }));
        expect(res.status).toBe(401);
    });

    it('does not echo the presented token back in the body', async () => {
        const res = await app().request(
            'http://localhost:6060/mcp',
            rpc(toolsList, { Authorization: `Bearer ${WRONG}` })
        );
        expect(await res.text()).not.toContain(WRONG);
    });

    it('accepts the configured token and reaches the MCP handler', async () => {
        const res = await app().request(
            'http://localhost:6060/mcp',
            rpc(toolsList, { Authorization: `Bearer ${TOKEN}` })
        );

        expect(res.status).toBe(200);
        expect(await res.text()).toContain('get_stack_health');
    });

    it('guards every method on /mcp, not just POST', async () => {
        for (const method of ['GET', 'DELETE']) {
            const res = await app().request('http://localhost:6060/mcp', { method });
            expect(res.status).toBe(401);
        }
    });
});

describe('the token in the URL', () => {
    const allowed = configWith({ allow_token_in_url: true });

    it('is refused by default, and the refusal names the flag', async () => {
        const res = await app().request(`http://localhost:6060/mcp?token=${TOKEN}`, rpc(toolsList));
        expect(res.status).toBe(401);
        expect(await res.json()).toMatchObject({ detail: expect.stringContaining('auth.allow_token_in_url') });
    });

    it('says nothing about the flag when no token was offered at all', async () => {
        const res = await app().request('http://localhost:6060/mcp', rpc(toolsList));
        expect(res.status).toBe(401);
        expect(await res.json()).not.toHaveProperty('detail');
    });

    it('is accepted once the flag is on', async () => {
        const res = await appWith(allowed).request(`http://localhost:6060/mcp?token=${TOKEN}`, rpc(toolsList));
        expect(res.status).toBe(200);
        const payload = await rpcPayload(res);
        expect(payload.result?.tools).toBeDefined();
    });

    it('still refuses a wrong token in the URL', async () => {
        const res = await appWith(allowed).request(`http://localhost:6060/mcp?token=${WRONG}`, rpc(toolsList));
        expect(res.status).toBe(401);
    });

    it('lets a wrong header lose, even beside a right parameter', async () => {
        const res = await appWith(allowed).request(`http://localhost:6060/mcp?token=${TOKEN}`, {
            ...rpc(toolsList),
            headers: { ...rpc(toolsList).headers, Authorization: `Bearer ${WRONG}` }
        });
        expect(res.status).toBe(401);
    });

    it('leaves the header working with the flag on', async () => {
        const res = await appWith(allowed).request(
            'http://localhost:6060/mcp',
            rpc(toolsList, { Authorization: `Bearer ${TOKEN}` })
        );
        expect(res.status).toBe(200);
    });

    it('authenticates nothing but /mcp', async () => {
        const res = await appWith(allowed).request(`http://localhost:6060/ui?token=${TOKEN}`, {
            redirect: 'manual'
        });
        expect(res.status).toBe(302);
        expect(res.headers.get('location')).toBe('/ui/login');
    });

    // `logger` only ever forwards to the store `attachLogStore` last set, and
    // that pointer is process-global — so this attaches it itself and undoes
    // it afterward, or a leaked sink would corrupt logs in other test files.
    it('never writes the token to a log line, on a rejected request or an accepted one', async () => {
        const logs = LogStore.ephemeral();
        attachLogStore(logs);
        try {
            const app = buildApp({
                runtime: Runtime.fromConfig(allowed, audit(), { adapters: [] }),
                audit: audit(),
                logs
            });

            await app.request(`http://localhost:6060/mcp?token=${WRONG}`, rpc(toolsList));

            // Proves the sink is actually wired up — without this, an
            // unattached store would pass the assertions below vacuously.
            // Nothing logs on an accepted request, so this has to come from
            // the rejection above, not from the accepted request below.
            expect(logs.recent().length).toBeGreaterThan(0);

            const res = await app.request(`http://localhost:6060/mcp?token=${TOKEN}`, rpc(toolsList));
            expect(res.status).toBe(200);

            const lines = JSON.stringify(logs.recent());
            expect(lines).not.toContain(WRONG);
            expect(lines).not.toContain(TOKEN);
        } finally {
            detachLogStore();
            logs.close();
        }
    });
});

describe('the transport stays stateless', () => {
    it('never issues an Mcp-Session-Id header', async () => {
        const res = await app().request(
            'http://localhost:6060/mcp',
            rpc(toolsList, { Authorization: `Bearer ${TOKEN}` })
        );
        expect(res.headers.get('Mcp-Session-Id')).toBeNull();
    });

    it('answers a second request without any prior initialize handshake', async () => {
        // Statelessness means each request stands alone: no session to
        // establish, so an identical second call must succeed identically.
        const a = app();
        const first = await a.request('http://localhost:6060/mcp', rpc(toolsList, { Authorization: `Bearer ${TOKEN}` }));
        const second = await a.request(
            'http://localhost:6060/mcp',
            rpc({ ...toolsList, id: 2 }, { Authorization: `Bearer ${TOKEN}` })
        );

        expect(first.status).toBe(200);
        expect(second.status).toBe(200);
        expect(await second.text()).toContain('get_stack_health');
    });
});

describe('DNS rebinding protection', () => {
    // Probed through `/ui/app.css`, not `/healthz`: health sits ahead of the
    // allowlist (see below), so it would pass whether the middleware worked or
    // not. The stylesheet is unauthenticated but gated, so it reports honestly.
    it('serves requests when no hostnames are pinned', async () => {
        // Regression: the adapter gates its host-validation middleware on
        // `if (allowedHosts)`, and [] is truthy — passing an empty array
        // installs validation with an empty allow-list and 403s everything.
        // A container that rejects 100% of traffic looks healthy until used.
        const res = await app().request('http://192.168.1.50:6060/ui/app.css');
        expect(res.status).toBe(200);
    });

    it('rejects a foreign Host once hostnames are pinned', async () => {
        const pinned = appWith(configWith({ allowed_hosts: ['arr.example.com'] }));

        // Hono's synthetic request helper does not derive a Host header from
        // the URL, so set it explicitly — the validator reads the header, not
        // the URL, and treats a missing one as invalid.
        const allowed = await pinned.request('http://arr.example.com:6060/ui/app.css', {
            headers: { Host: 'arr.example.com:6060' }
        });
        const foreign = await pinned.request('http://evil.example.com:6060/ui/app.css', {
            headers: { Host: 'evil.example.com:6060' }
        });

        expect(allowed.status).toBe(200); // port-agnostic match on the hostname
        expect(foreign.status).toBe(403);
    });

    // The gate covers `/mcp`, not just the UI: the adapter app registers only
    // middleware, so our own `/mcp` handler sits below the allowlist. A valid
    // token must not buy a way past an unlisted Host. (#232)
    it('rejects /mcp from an unlisted Host, valid bearer token and all', async () => {
        const pinned = appWith(configWith({ allowed_hosts: ['arr.example.com'] }));

        const allowed = await pinned.request(
            'http://arr.example.com:6060/mcp',
            rpc(toolsList, { Host: 'arr.example.com:6060', Authorization: `Bearer ${TOKEN}` })
        );
        const foreign = await pinned.request(
            'http://evil.example.com:6060/mcp',
            rpc(toolsList, { Host: 'evil.example.com:6060', Authorization: `Bearer ${TOKEN}` })
        );

        expect(allowed.status).toBe(200);
        expect(foreign.status).toBe(403);
    });

    /**
     * The Dockerfile probes `localhost:${ARR_MCP_PORT}` — a name no operator
     * pinning their reverse-proxy hostname would list. Behind the allowlist
     * every probe 403s, the container is never healthy, and that stalls
     * `depends_on: service_healthy` and restart-loops under autoheal.
     */
    it('keeps health reachable from an unlisted Host, so the container probe passes', async () => {
        const pinned = appWith(configWith({ allowed_hosts: ['arr.example.com'] }));

        const health = await pinned.request('http://localhost:6060/healthz', {
            headers: { Host: 'localhost:6060' }
        });
        const gated = await pinned.request('http://localhost:6060/ui/app.css', {
            headers: { Host: 'localhost:6060' }
        });

        expect(health.status).toBe(200);
        expect(gated.status).toBe(403);
    });

    it('matches a bracketed IPv6 Host, with and without a port', async () => {
        // Splitting on the first colon to drop the port lands inside the
        // address for `[fd00::1]:6060` and yields "[", so every request 403s —
        // including the config page that is the only way to undo the pin.
        // web/origin.ts already parses this shape correctly.
        const pinned = appWith(configWith({ allowed_hosts: ['[fd00::1]'] }));

        const withPort = await pinned.request('http://[fd00::1]:6060/ui/app.css', {
            headers: { Host: '[fd00::1]:6060' }
        });
        const withoutPort = await pinned.request('http://[fd00::1]/ui/app.css', { headers: { Host: '[fd00::1]' } });

        expect(withPort.status).toBe(200);
        expect(withoutPort.status).toBe(200);
    });
});

describe('the advertised tool surface', () => {
    type Advertised = {
        name: string;
        title?: string;
        description?: string;
        inputSchema?: { properties?: Record<string, unknown> };
        annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
        outputSchema?: { properties?: Record<string, unknown>; required?: string[] };
    };

    const listToolsOf = async (a: ReturnType<typeof appWith>): Promise<Advertised[]> => {
        const res = await a.request('http://localhost:6060/mcp', rpc(toolsList, { Authorization: `Bearer ${TOKEN}` }));
        const body = await res.text();
        const payload = JSON.parse(body.slice(body.indexOf('{'), body.lastIndexOf('}') + 1)) as {
            result: { tools: Advertised[] };
        };
        return payload.result.tools;
    };

    const listTools = (): Promise<Advertised[]> => listToolsOf(app());

    /** The writes. Everything else only reads. */
    const WRITES = [
        'add_media',
        'add_nzb',
        'add_torrent',
        'blocklist_media',
        'delete_episode_files',
        'delete_indexer',
        'delete_media',
        'delete_request',
        'fix_metadata',
        'fix_profile',
        'grab_release',
        'import_download',
        'manage_indexer',
        'manage_tag',
        'mark_history_failed',
        'pause_downloads',
        'reannounce_torrent',
        'recheck_torrents',
        'remove_blocklist_item',
        'remove_queue_item',
        'rename_torrent_file',
        'request_media',
        'respond_to_request',
        'retry_download',
        'set_monitoring',
        'set_torrent_category',
        'set_torrent_location',
        'set_watched',
        'sync_database',
        'trigger_scan',
        'trigger_search',
        'trigger_subtitle_search',
        'update_book',
        'update_client_settings',
        'update_media'
    ];

    /**
     * Of those, the sixteen whose effect cannot be undone by calling again.
     * `set_torrent_location` and `set_torrent_category` are here for `move_files`,
     * and `add_torrent`, `recheck_torrents` and `set_torrent_category` for `allow_removal`.
     * `fix_profile` is here because the old minimum is put back only by hand.
     * `blocklist_media` is here for its `remove`, which Seerr carries out by
     * deleting the title's requests and issues; its `add` is safe tier.
     * `manage_tag` is here for its `delete`, which permanently removes the tag
     * id (recreating the label allocates a new id); `create` and `rename` are
     * safe tier.
     * `update_media` is here for a Lidarr `metadata_profile`; every other
     * field is safe tier.
     *
     * `fix_metadata` is the one that destroys no *file*: it replaces metadata
     * with `replaceAllMetadata`, so what it overwrites — including anything
     * corrected by hand in Jellyfin — is gone. Unrecoverable is the tier test,
     * not whether bytes were deleted.
     */
    const DESTRUCTIVE = [
        'add_torrent',
        'blocklist_media',
        'delete_episode_files',
        'delete_indexer',
        'delete_media',
        'delete_request',
        'fix_metadata',
        'fix_profile',
        'manage_tag',
        'mark_history_failed',
        'recheck_torrents',
        'remove_queue_item',
        'set_torrent_category',
        'set_torrent_location',
        'update_client_settings',
        'update_media'
    ];

    /**
     * Design spec §18: the tool surface is the public API, and renaming one
     * breaks users' saved prompts **silently** — the model stops finding the
     * tool rather than raising an error. This asserts the exact set, so any
     * change to it has to be deliberate enough to edit a test.
     */
    it('exposes exactly the frozen surface, no more and no fewer', async () => {
        expect((await listTools()).map(t => t.name).sort()).toEqual([...TOOL_NAMES].sort());
    });

    it('registers every tool before anything is configured', async () => {
        // Nothing is configured in this test app, so there is no stack to
        // tailor to and every tool shows.
        expect(await listTools()).toHaveLength(TOOL_NAMES.length);
    });

    const withServices = (services: Record<string, unknown>) =>
        appWith(ConfigSchema.parse({ auth: { bearer_token: TOKEN, password_hash: PASSWORD_HASH }, services }));

    it('lists a write tool only where one of its services is configured', async () => {
        const listed = (await listToolsOf(withServices({ radarr: { url: 'http://192.0.2.10:7878', api_key: 'k' } }))).map(t => t.name);
        const left = [
            'add_nzb',
            'add_torrent',
            'delete_episode_files',
            'delete_indexer',
            'delete_request',
            'fix_metadata',
            'manage_indexer',
            'pause_downloads',
            'reannounce_torrent',
            'recheck_torrents',
            'rename_torrent_file',
            'request_media',
            'respond_to_request',
            'retry_download',
            'set_monitoring',
            'set_torrent_category',
            'set_torrent_location',
            'set_watched',
            'sync_database',
            'trigger_subtitle_search',
            'update_book',
            'update_client_settings'
        ];
        expect(TOOL_NAMES.filter(n => !listed.includes(n)).sort()).toEqual(left);
        expect(listed).toContain('get_subtitles');
        expect(listed).toHaveLength(TOOL_NAMES.length - 22);
    });

    it('advertises no book field on update_media without grimmory', async () => {
        const tools = await listToolsOf(withServices({ radarr: { url: 'http://192.0.2.10:7878', api_key: 'k' } }));
        const fields = Object.keys(tools.find(t => t.name === 'update_media')?.inputSchema?.properties ?? {});
        expect(fields).toContain('quality_profile');
        expect(fields.filter(f => ['title', 'authors', 'lock_fields'].includes(f))).toEqual([]);
        const description = tools.find(t => t.name === 'update_media')?.description ?? '';
        expect(description).not.toMatch(/Grimmory|lock_fields|series number/);
    });

    it('gives every write tool a TOOL_SERVICES entry', () => {
        expect(WRITES.filter(n => TOOL_SERVICES[n] === undefined)).toEqual([]);
    });

    it('keeps a typical stack within the typical-stack tool budget', async () => {
        const svc = (port: number, extra: Record<string, unknown> = {}) => ({ url: `http://192.0.2.10:${port}`, api_key: 'k', ...extra });
        const small = withServices({ radarr: svc(7878), sonarr: svc(8989), sabnzbd: svc(8080), jellyfin: svc(8096, { default_user: 'u' }) });
        expect((await listToolsOf(small)).length).toBeLessThanOrEqual(41);
    });

    /**
     * Every description is loaded into the client's context on every session,
     * before the first call (#518). A description says what the tool is for,
     * when to pick it over a sibling, and the pitfalls that cause a wrong call;
     * field-by-field detail goes in `arr://docs/<tool>`. Raising either number
     * is a decision, not a fix for a failing test.
     */
    const DESCRIPTION_CAP = 1000;
    const DESCRIPTIONS_TOTAL_CAP = 33_000;

    it(`keeps every tool description under ${DESCRIPTION_CAP} characters`, async () => {
        const long = (await listTools())
            .filter(t => (t.description ?? '').length > DESCRIPTION_CAP)
            .map(t => `${t.name}: ${t.description?.length}`);
        expect(long).toEqual([]);
    });

    it(`keeps all tool descriptions together under ${DESCRIPTIONS_TOTAL_CAP} characters`, async () => {
        const total = (await listTools()).reduce((n, t) => n + (t.description ?? '').length, 0);
        expect(total).toBeLessThanOrEqual(DESCRIPTIONS_TOTAL_CAP);
    });

    /**
     * The whole of `tools/list`, schemas included: what every session pays
     * before its first call. 113,867 bytes before the nine qBittorrent and
     * SABnzbd chores (130,045 before the write output schema and the shared
     * parameter text were cut), plus Emby, Deluge, Maintainerr, SuggestArr,
     * tag filtering and discover exclusions from upstream 2.4-2.7,
     * `mark_history_failed` (#13) and `manage_tag` (#51); raising it is a
     * decision, as above.
     */
    const SURFACE_BYTES_CAP = 140_000;

    it(`keeps the whole tool list under ${SURFACE_BYTES_CAP} bytes`, async () => {
        expect(Buffer.byteLength(JSON.stringify(await listTools()))).toBeLessThanOrEqual(SURFACE_BYTES_CAP);
    });

    /** Sent with every write tool; the conditional fields arrive in `structuredContent` all the same. */
    it('declares only the fields every write result carries', async () => {
        const writes = (await listTools()).filter(t => t.annotations?.readOnlyHint === false);
        expect(writes.length).toBeGreaterThan(20);
        for (const t of writes) expect(Object.keys(t.outputSchema?.properties ?? {}).sort(), t.name).toEqual([...(t.outputSchema?.required ?? [])].sort());
    });

    it('never sends a description scope marker', async () => {
        const raw = JSON.stringify(await listTools());
        expect(raw).not.toContain('[[');
        expect(raw).not.toContain('x-arr-services');
    });

    it('points only at docs resources that exist', async () => {
        const res = await app().request(
            'http://localhost:6060/mcp',
            rpc({ jsonrpc: '2.0', id: 1, method: 'resources/list' }, { Authorization: `Bearer ${TOKEN}` })
        );
        const listed = new Set(((await rpcPayload(res)).result as { resources: { uri: string }[] }).resources.map(r => r.uri));
        const pointers = (await listTools()).flatMap(t => [...(t.description ?? '').matchAll(/arr:\/\/docs\/[a-z_]+/g)].map(m => m[0]));
        expect(pointers.length).toBeGreaterThan(0);
        expect(pointers.filter(p => !listed.has(p))).toEqual([]);
    });

    it('gives every tool a description, which is the only documentation a model reads', async () => {
        const undocumented = (await listTools()).filter(t => (t.description ?? '').length < 40);
        expect(undocumented.map(t => t.name)).toEqual([]);
    });

    /**
     * Without `readOnlyHint`, `delete_media` and `get_queue` are the same kind
     * of thing to a client that decides what to auto-approve from annotations —
     * so a surface with this many writes on it reads as either all safe or all
     * dangerous. The hint is the only machine-readable way to tell them apart;
     * the descriptions say so in prose, which nothing but a model can act on.
     */
    it('says which tools only read, so a client can tell the writes from the rest', async () => {
        const tools = await listTools();
        const unmarked = tools.filter(t => t.annotations?.readOnlyHint === undefined);
        expect(unmarked.map(t => t.name)).toEqual([]);

        const writes = tools.filter(t => t.annotations?.readOnlyHint === false).map(t => t.name);
        expect(writes.sort()).toEqual(WRITES);
        expect([...WRITE_TOOLS].sort()).toEqual(writes);
    });

    /**
     * `destructiveHint` is the permission tier the write gate already runs on,
     * said out loud. Reading it from `spec.tier` is what keeps the two from
     * drifting: a tool cannot be gated as destructive and advertised as safe.
     */
    it('marks a write destructive when its own permission tier is', async () => {
        const tools = await listTools();
        const destructive = tools.filter(t => t.annotations?.destructiveHint === true).map(t => t.name);
        expect(destructive.sort()).toEqual(DESTRUCTIVE);

        // Meaningful only when readOnlyHint is false, so a read tool must not
        // claim it either way — the spec leaves it undefined there.
        const reads = tools.filter(t => t.annotations?.readOnlyHint === true);
        expect(reads.filter(t => t.annotations?.destructiveHint !== undefined).map(t => t.name)).toEqual([]);
    });

    it('gives every tool a title, so a client shows a name a person can read', async () => {
        const untitled = (await listTools()).filter(t => (t.title ?? '') === '' || t.title === t.name);
        expect(untitled.map(t => t.name)).toEqual([]);
    });
});

/**
 * `instructions` is the one piece of documentation every client gets, whether
 * or not it surfaces prompts or resources — and this server's two rules that
 * are not derivable from any single tool's description live there: a list
 * reports `total` for the whole list rather than the window, and a write
 * previews before it applies.
 */
describe('what the server says about itself at initialize', () => {
    const initialize = async (): Promise<{ instructions?: string }> => {
        const res = await app().request(
            'http://localhost:6060/mcp',
            rpc(
                {
                    jsonrpc: '2.0',
                    id: 1,
                    method: 'initialize',
                    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } }
                },
                { Authorization: `Bearer ${TOKEN}` }
            )
        );
        return ((await rpcPayload(res)).result ?? {}) as { instructions?: string };
    };

    it('ships instructions, which is the only documentation a client always reads', async () => {
        const { instructions } = await initialize();
        expect(instructions ?? '').not.toBe('');
    });

    // Record<ServiceId, …> so a new service fails typecheck here until it is named.
    const DISPLAY: Record<ServiceId, string> = {
        radarr: 'Radarr', sonarr: 'Sonarr', whisparr: 'Whisparr', lidarr: 'Lidarr', prowlarr: 'Prowlarr',
        bazarr: 'Bazarr', jellyfin: 'Jellyfin', emby: 'Emby', seerr: 'Seerr', sabnzbd: 'SABnzbd', nzbget: 'NZBGet',
        transmission: 'Transmission', qbittorrent: 'qBittorrent', deluge: 'Deluge', plex: 'Plex', profilarr: 'Profilarr',
        cleanuparr: 'Cleanuparr', reclaimerr: 'Reclaimerr', maintainerr: 'Maintainerr', dispatcharr: 'Dispatcharr', shelfmark: 'Shelfmark', grimmory: 'Grimmory',
        suggestarr: 'SuggestArr'
    };

    it('names every service arr-mcp has an adapter for', async () => {
        const { instructions = '' } = await initialize();
        expect(ServiceIdSchema.options.filter(id => !instructions.includes(DISPLAY[id]))).toEqual([]);
    });

    it('does not claim a write never takes a title', async () => {
        const { instructions = '' } = await initialize();
        expect(instructions).not.toContain('never a title');
    });

    it('names the two rules no single tool description can carry', async () => {
        const { instructions = '' } = await initialize();
        // The write handshake, and what `total` counts.
        expect(instructions).toContain('confirm');
        expect(instructions).toContain('total');
    });
});

describe('a thrown ServiceError reaches the client with its remedy', () => {
    const radarrConfig = {
        url: 'http://192.0.2.10:7878',
        api_key: 'k',
        timeout_ms: 10_000,
        permissions: { safe_write: false, destructive: false }
    };

    /**
     * This is the exact path a live tool call takes: registerGetMediaDetails
     * throws a ServiceError, the MCP SDK's own dispatch loop catches it and
     * builds the tool result from `error.message` alone
     * (`@modelcontextprotocol/server`'s `createToolError`) — it reads nothing else.
     * A remedy that does not reach `.message` is dropped here, not in
     * application code, which is why the fix has to live in the error class
     * rather than in a tool-layer catch.
     */
    it('surfaces the remedy for an auth failure through get_media_details', async () => {
        const unauthorized: typeof fetch = async () =>
            new Response(JSON.stringify({ message: 'Unauthorized' }), {
                status: 401,
                headers: { 'content-type': 'application/json' }
            });
        const withRadarr = appWith(config, [new RadarrAdapter(radarrConfig, unauthorized)]);

        const callTool = {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'get_media_details', arguments: { service: 'radarr', id: '42', detail: 'standard', limit: 50 } }
        };
        const res = await withRadarr.request(
            'http://localhost:6060/mcp',
            rpc(callTool, { Authorization: `Bearer ${TOKEN}` })
        );

        const payload = await rpcPayload(res);
        const result = payload.result as { isError?: boolean; content?: { type: string; text: string }[] };
        expect(result.isError).toBe(true);
        expect(result.content?.[0]?.text).toMatch(/API key is wrong/i);
    });

    /**
     * The reported bug, reproduced end to end: a request for a Radarr id that
     * does not exist. Confirmed live against the published 0.3.1 container as
     * `radarr not found: HTTP 404 at /api/v3/movie/999999` with no remedy at
     * all. With both fixes in, the model is told a remedy, and the right one —
     * a missing id, not a misconfigured base URL.
     */
    it('tells the model to check the id, not the base URL, for a 404 on a nonexistent Radarr id', async () => {
        const notFound: typeof fetch = async () =>
            new Response(JSON.stringify({ message: 'NotFound' }), {
                status: 404,
                headers: { 'content-type': 'application/json' }
            });
        const withRadarr = appWith(config, [new RadarrAdapter(radarrConfig, notFound)]);

        const callTool = {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
                name: 'get_media_details',
                arguments: { service: 'radarr', id: '999999', detail: 'standard', limit: 50 }
            }
        };
        const res = await withRadarr.request(
            'http://localhost:6060/mcp',
            rpc(callTool, { Authorization: `Bearer ${TOKEN}` })
        );

        const payload = await rpcPayload(res);
        const result = payload.result as { isError?: boolean; content?: { type: string; text: string }[] };
        const text = result.content?.[0]?.text ?? '';
        expect(result.isError).toBe(true);
        expect(text).toContain('HTTP 404 at /api/v3/movie/999999');
        expect(text).not.toMatch(/base path/i);
        expect(text).toMatch(/id/i);
    });
});

/**
 * Through the SDK, not the builder: the tool's `outputSchema` is checked only
 * on this path, and an artist failed it. A builder test passes the same
 * artist untouched, which is how this went unnoticed.
 */
describe('get_media_details answers for a Lidarr artist', () => {
    const lidarrConfig = {
        url: 'http://192.0.2.10:8686',
        api_key: 'k',
        timeout_ms: 10_000,
        permissions: { safe_write: false, destructive: false }
    };

    const ROUTES: Record<string, unknown> = {
        '/api/v1/artist/4': {
            id: 4,
            artistName: 'Artist 4',
            foreignArtistId: '00000000-0000-4000-8000-000000000004',
            status: 'continuing',
            monitored: true,
            statistics: { trackFileCount: 1, albumCount: 1, sizeOnDisk: 1000 }
        },
        '/api/v1/album': [
            {
                id: 12,
                title: 'Album 12',
                releaseDate: '2001-01-01T00:00:00Z',
                albumType: 'Album',
                monitored: true,
                foreignAlbumId: '00000000-0000-4000-8000-000000000012',
                statistics: { trackFileCount: 1 }
            }
        ]
    };
    const lidarrFetch: typeof fetch = async input => {
        const path = new URL(String(input)).pathname;
        return path in ROUTES ? jsonResponse(ROUTES[path]) : jsonResponse({ message: 'not found' }, 404);
    };

    it('returns the artist with its albums by service and id', async () => {
        const app = appWith(config, [new LidarrAdapter(lidarrConfig, lidarrFetch)]);
        const res = await app.request(
            'http://localhost:6060/mcp',
            rpc(
                {
                    jsonrpc: '2.0',
                    id: 1,
                    method: 'tools/call',
                    params: { name: 'get_media_details', arguments: { service: 'lidarr', id: '4', detail: 'full', limit: 50 } }
                },
                { Authorization: `Bearer ${TOKEN}` }
            )
        );

        const result = (await rpcPayload(res)).result as {
            isError?: boolean;
            content?: { text: string }[];
            structuredContent?: { kind?: string; albums?: { id: string }[] };
        };
        expect(result.content?.[0]?.text ?? '').not.toMatch(/validation/i);
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent?.kind).toBe('artist');
        expect(result.structuredContent?.albums?.map(a => a.id)).toEqual(['12']);
    });
});

/**
 * Reported from a live agent session (#103): a caller sent `offset`, `source`
 * and `totally_made_up` to `get_library` and got a clean 200 back. Nothing
 * objected, so the model concluded the parameters existed and that its
 * pagination was simply broken — it then reported a 243-item library as
 * unpaginable, having never learned that `limit` was the parameter it wanted.
 *
 * A dropped argument is indistinguishable from an honoured one, which makes
 * silence the worst possible answer: the caller's next move is to trust the
 * result. These run through the real HTTP path because the SDK validates
 * against the schema *before* the handler — a test that calls the handler
 * directly, as `toolSurface.test.ts` does, never sees this at all.
 */
describe('an argument this server does not have is refused, not ignored', () => {
    const callTool = async (name: string, args: Record<string, unknown>) => {
        const res = await app().request(
            'http://localhost:6060/mcp',
            rpc(
                { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
                { Authorization: `Bearer ${TOKEN}` }
            )
        );
        const payload = await rpcPayload(res);
        return (payload.result ?? {}) as { isError?: boolean; content?: { type: string; text: string }[] };
    };

    /**
     * The call from #103, minus `offset` — which that issue asked for and this
     * tool now has, so it is no longer an invented parameter. The other two
     * never existed and still do not.
     */
    it('refuses the invented parameters from #103, naming each one', async () => {
        const result = await callTool('get_library', { source: 'media', totally_made_up: true });

        expect(result.isError).toBe(true);
        const text = result.content?.[0]?.text ?? '';
        expect(text).toContain('source');
        expect(text).toContain('totally_made_up');
    });

    it('honours `offset`, which #103 asked for, rather than refusing it', async () => {
        expect((await callTool('get_library', { offset: 100, limit: 5 })).isError).toBeFalsy();
    });

    /**
     * The half that turns a refusal into a recovery. "offset is not a
     * parameter" leaves the model exactly as stuck as silence did; naming the
     * parameters it *can* send is what lets it find `limit` on its own, which
     * is the answer it was looking for in #103.
     */
    it('names the parameters the tool does accept, so the caller can correct itself', async () => {
        const text = (await callTool('get_library', { source: 'media' })).content?.[0]?.text ?? '';

        expect(text).toContain('limit');
        expect(text).toContain('offset');
        expect(text).toContain('min_rating');
    });

    /**
     * The undocumented 1.0 spellings are accepted and stay unadvertised — an
     * error message that listed them would teach the old name to every caller
     * that made a typo, which is the one thing keeping them undocumented was
     * for.
     */
    it('still accepts the undocumented aliases, and does not advertise them', async () => {
        expect((await callTool('get_library', { watched_by: 'Someone' })).isError).toBeFalsy();
        expect((await callTool('discover_media', { media_type: 'tv' })).isError).toBeFalsy();

        const text = (await callTool('get_library', { source: 'media' })).content?.[0]?.text ?? '';
        expect(text).not.toContain('watched_by');
    });

    /**
     * `dry_run` and `confirm` are added to every write tool by
     * `registerWriteTool`, after the tool declared its own arguments — so a
     * strictness applied only to the tool's half would refuse the two
     * parameters the write protocol itself depends on.
     */
    it('keeps the write protocol’s own parameters valid on a write tool', async () => {
        const text = (await callTool('set_monitoring', { nonsense: 1 })).content?.[0]?.text ?? '';

        expect(text).toContain('nonsense');
        expect(text).toContain('dry_run');
        expect(text).toContain('confirm');
    });

    /**
     * The SDK refuses an unknown argument before any handler runs, so the scrub
     * the write harness gives its own errors (#6) never sees this text. A
     * tracker URL pasted as an argument name keeps only its scheme and host.
     */
    it('cuts a URL given as an argument name down to scheme and host', async () => {
        const passkey = '0123456789abcdef0123456789abcdef';
        const text = (await callTool('set_monitoring', { [`https://tracker.example.org/${passkey}/announce`]: 1 })).content?.[0]?.text ?? '';

        expect(text).toContain('Unknown argument(s): https://tracker.example.org/...');
        expect(text).not.toContain(passkey);
    });

    /**
     * The guard for tool number twenty. Strictness that has to be remembered
     * per tool is strictness that will be forgotten, and the failure mode is
     * silent — so this asserts the property across the whole surface rather
     * than sampling it.
     */
    it('advertises no tool that would accept an unknown argument', async () => {
        const res = await app().request(
            'http://localhost:6060/mcp',
            rpc(toolsList, { Authorization: `Bearer ${TOKEN}` })
        );
        const { result } = (await rpcPayload(res)) as {
            result: { tools: { name: string; inputSchema: { additionalProperties?: boolean } }[] };
        };

        const permissive = result.tools.filter(t => t.inputSchema.additionalProperties !== false);
        expect(permissive.map(t => t.name)).toEqual([]);
    });
});

/**
 * #103 reported `total` as missing from `structuredContent`. It was never
 * missing — but no tool declared an `outputSchema`, and a client that gates
 * `structuredContent` on a declared schema surfaces nothing without one, which
 * from the far side is the same thing. The reporter parsed the count out of the
 * summary sentence instead.
 *
 * Declaring one is not free: the SDK validates `structuredContent` against it
 * and fails the *whole call* on a mismatch. On a write that means a change that
 * already landed would be reported as an error. So these drive real payloads
 * through the validating path — an empty result validates against almost
 * anything, and would prove nothing.
 */
describe('every tool declares the shape it answers in', () => {
    const film = {
        id: 1,
        title: 'Some Film',
        year: 2026,
        monitored: true,
        hasFile: true,
        tmdbId: 550,
        movieFile: { size: 4_000_000_000, quality: { quality: { name: 'Bluray-1080p' } } }
    };

    /** Reachable, with one film and a scan capability — enough for a read, a
     *  health answer and a write preview to all produce a real payload. */
    const radarr = (): ServiceAdapter =>
        ({
            id: 'radarr',
            type: 'radarr',
            testConnection: async () => ({ ok: true, service: 'radarr', latency_ms: 3 }),
            getVersion: async () => '5.0.0',
            listLibrary: async () => [
                {
                    kind: 'movie',
                    title: film.title,
                    year: film.year,
                    ids: { tmdb: film.tmdbId },
                    acquisition: { service: 'radarr', monitored: true, hasFile: true, quality: 'Bluray-1080p' }
                }
            ],
            startLibraryScan: async () => ({ commandId: 42 })
        }) as unknown as ServiceAdapter;

    /**
     * Permissions are read from the config, never from the adapter, so a write
     * preview needs a `services.radarr` block even though the adapter above is
     * a stub. Without it `trigger_scan` is refused before it can produce the
     * shape this is here to validate.
     */
    const writable = ConfigSchema.parse({
        auth: { bearer_token: TOKEN, password_hash: PASSWORD_HASH },
        services: { radarr: { url: 'http://192.0.2.10:7878', api_key: 'k', permissions: { safe_write: true } } }
    });

    const call = async (name: string, args: Record<string, unknown> = {}) => {
        const res = await appWith(writable, [radarr()]).request(
            'http://localhost:6060/mcp',
            rpc(
                { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
                { Authorization: `Bearer ${TOKEN}` }
            )
        );
        return ((await rpcPayload(res)).result ?? {}) as {
            isError?: boolean;
            content?: { text: string }[];
            structuredContent?: Record<string, unknown>;
        };
    };

    it('declares an output schema on every tool, not only the ones that were easy', async () => {
        const res = await app().request(
            'http://localhost:6060/mcp',
            rpc(toolsList, { Authorization: `Bearer ${TOKEN}` })
        );
        const { result } = (await rpcPayload(res)) as { result: { tools: { name: string; outputSchema?: unknown }[] } };

        expect(result.tools.filter(t => t.outputSchema === undefined).map(t => t.name)).toEqual([]);
    });

    /** The field #103 could not reach, now declared and still populated. */
    it('returns a validated envelope carrying `total` for a real library read', async () => {
        const result = await call('get_library');

        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({ total: 1, returned: 1, offset: 0, truncated: false });
    });

    it('validates the answer of the one read tool that is not a list', async () => {
        const result = await call('get_stack_health');

        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toHaveProperty('services');
    });

    /**
     * A write preview, which is where a wrong schema would cost the most: the
     * call fails *after* `apply` has run, so a completed change gets reported
     * as an error. This one stops before `apply` — no token was presented —
     * but it exercises the same validation on the same shape.
     */
    it('validates a write preview, token and all', async () => {
        const result = await call('trigger_scan', { service: 'radarr' });

        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toMatchObject({ applied: false, tool: 'trigger_scan', tier: 'safe' });
        expect(result.structuredContent?.['confirm_token']).toEqual(expect.any(String));
    });

    /**
     * The lane a confirmed write waits in (#7) listens to the request's own
     * abort signal. Over HTTP, that is the caller dropping the request: this
     * runs through the real transport to show a confirm aborted while it waits
     * never writes, and leaves its token for a retry.
     */
    it('never applies a queued confirm whose HTTP request was aborted, and keeps its token', async () => {
        let scans = 0;
        let release = (): void => undefined;
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        let entered = (): void => undefined;
        const holding = new Promise<void>(resolve => {
            entered = resolve;
        });
        const held = {
            ...(radarr() as unknown as Record<string, unknown>),
            startLibraryScan: async () => {
                scans += 1;
                if (scans === 1) {
                    entered();
                    await gate;
                }
                return { commandId: 42 };
            }
        } as unknown as ServiceAdapter;
        // The audit the writes go through, read below to show the second request reached the queue.
        const trail = audit();
        const shared = buildApp({ runtime: Runtime.fromConfig(writable, trail, { adapters: [held] }), audit: trail, logs: LogStore.ephemeral() });
        const send = (args: Record<string, unknown>, signal?: AbortSignal) =>
            shared.request('http://localhost:6060/mcp', {
                ...rpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'trigger_scan', arguments: args } }, { Authorization: `Bearer ${TOKEN}` }),
                ...(signal === undefined ? {} : { signal })
            });
        const result = async (res: Response) => ((await rpcPayload(res)).result ?? {}) as { structuredContent?: Record<string, unknown> };
        const token = async () => (await result(await send({ service: 'radarr' }))).structuredContent?.['confirm_token'];
        const settle = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));
        const first = await token();
        // A token is issued per millisecond, so the second preview waits one out to get its own.
        await settle(2);
        const second = await token();
        expect(second).not.toBe(first);

        try {
            const applying = send({ service: 'radarr', confirm: first });
            await holding;
            const abort = new AbortController();
            const waiting = Promise.resolve(send({ service: 'radarr', confirm: second }, abort.signal)).catch((err: unknown) => err);
            await settle();
            abort.abort();
            await waiting;
            await settle();
            // Refused while it waited behind the first: the wording a request cancelled before it queued never gets.
            const rows = trail.recent() as { outcome: string; detail: string | null }[];
            expect(rows.some(row => row.outcome === 'denied' && (row.detail ?? '').includes('cancelled while it waited'))).toBe(true);
            release();
            expect((await result(await applying)).structuredContent).toMatchObject({ applied: true });
            await settle();
            expect(scans).toBe(1);
        } finally {
            release();
        }
        expect((await result(await send({ service: 'radarr', confirm: second }))).structuredContent).toMatchObject({ applied: true });
        expect(scans).toBe(2);
    });
});

describe('get_profile_issues', () => {
    const sonarr = (): ServiceAdapter & ProfileDiagnosticsCapable => ({
        id: 'sonarr',
        type: 'sonarr',
        testConnection: async () => ({ ok: true, service: 'sonarr', latency_ms: 3 }),
        getVersion: async () => '4.0.0',
        // `minFormatScore` equals the sum of the positive scores, which is
        // exactly the knife-edge case `floorFindings` exists to catch.
        readProfileDiagnostics: async () => ({
            profiles: [{ name: 'HD-1080p', minFormatScore: 10, formatItems: [{ name: 'French', score: 10 }] }],
            formats: [],
            languages: []
        })
    });

    /** A named instance, so a drift finding's `instance` field has something
     *  to actually carry — `sonarr()` above has none, which cannot tell
     *  attribution apart from the unattributed branch. */
    const sonarr4k = (): ServiceAdapter & ProfileDiagnosticsCapable => ({
        id: 'sonarr/4k',
        type: 'sonarr',
        instance: 'sonarr/4k',
        testConnection: async () => ({ ok: true, service: 'sonarr/4k', latency_ms: 3 }),
        getVersion: async () => '4.0.0',
        readProfileDiagnostics: async () => ({ profiles: [], formats: [], languages: [] })
    });

    type DriftFixture = {
        id: number;
        name: string;
        type: 'radarr' | 'sonarr';
        enabled: boolean;
        drift: null | { lastCheckedAt: string; drifted: boolean; details: { qualityProfiles: number; delayProfiles: number; mediaManagement: number } };
    };
    type ArrEntryFixture = { id: number; name: string; type: 'radarr' | 'sonarr'; url: string };

    const profilarr = (
        arrs: DriftFixture[],
        entries: ArrEntryFixture[] = []
    ): ServiceAdapter & { status: () => Promise<{ arrs: DriftFixture[] }>; listArrs: () => Promise<ArrEntryFixture[]> } => ({
        id: 'profilarr',
        type: 'profilarr',
        testConnection: async () => ({ ok: true, service: 'profilarr', latency_ms: 3 }),
        getVersion: async () => '2.2.0',
        status: async () => ({ arrs }),
        listArrs: async () => entries
    });

    const throwingProfilarr = (): ServiceAdapter & { status: () => Promise<never>; listArrs: () => Promise<ArrEntryFixture[]> } => ({
        id: 'profilarr',
        type: 'profilarr',
        testConnection: async () => ({ ok: true, service: 'profilarr', latency_ms: 3 }),
        getVersion: async () => '2.2.0',
        status: async () => {
            throw new Error('unreachable');
        },
        listArrs: async () => []
    });

    const callTool = async (
        name: string,
        args: Record<string, unknown>,
        adapters: readonly ServiceAdapter[] = [sonarr()]
    ) => {
        const res = await appWith(config, adapters).request(
            'http://localhost:6060/mcp',
            rpc(
                { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
                { Authorization: `Bearer ${TOKEN}` }
            )
        );
        return ((await rpcPayload(res)).result ?? {}) as {
            isError?: boolean;
            content?: { text: string }[];
            structuredContent?: Record<string, unknown>;
        };
    };

    it('reports a knife-edge floor from a configured sonarr', async () => {
        const result = await callTool('get_profile_issues', {});
        const kinds = (result.structuredContent as { items: Array<{ kind: string }> }).items.map(i => i.kind);
        expect(kinds).toContain('knife_edge_floor');
    });

    it('says drift was not checked when no profilarr is configured', async () => {
        const result = await callTool('get_profile_issues', {});
        expect((result.structuredContent as { note?: string }).note).toMatch(/profilarr/i);
    });

    /**
     * The language map is built per instance from that instance's own
     * `/api/v3/language` — a stub returning `languages: []` (every test above
     * this one) never exercises it, so `dialectFindings` runs against an empty
     * map and the wiring at `index.ts` connecting the two goes unverified. A
     * load-bearing Dutch-only format with both Dutch and Flemish in the
     * instance's language table is the case that catches a dropped or
     * mis-keyed map.
     */
    it('resolves the language map per instance and finds a missing dialect sibling', async () => {
        const radarr = (): ServiceAdapter & ProfileDiagnosticsCapable => ({
            id: 'radarr',
            type: 'radarr',
            testConnection: async () => ({ ok: true, service: 'radarr', latency_ms: 3 }),
            getVersion: async () => '6.0.0',
            readProfileDiagnostics: async () => ({
                profiles: [{ name: 'Dutch-only', minFormatScore: 5, formatItems: [{ name: 'Dutch', score: 5 }] }],
                formats: [
                    {
                        name: 'Dutch',
                        specifications: [
                            { implementation: 'LanguageSpecification', negate: false, required: false, fields: [{ name: 'value', value: 1 }] }
                        ]
                    }
                ],
                languages: [
                    { id: 1, name: 'Dutch' },
                    { id: 2, name: 'Flemish' }
                ]
            })
        });

        const result = await callTool('get_profile_issues', {}, [radarr()]);
        const items = (result.structuredContent as { items: Array<{ kind: string; detail: string }> }).items;
        const dialect = items.find(i => i.kind === 'dialect_sibling_missing');
        expect(dialect).toBeDefined();
        expect(dialect?.detail).toContain('Flemish');
    });

    /**
     * A naive `Promise.all` with no per-adapter try/catch would fail the whole
     * call the moment one instance throws. The other instance's findings must
     * still come back, and the throwing one must be named in `degraded`.
     */
    it('degrades a throwing adapter without losing the other instance’s findings', async () => {
        const radarr = (): ServiceAdapter & ProfileDiagnosticsCapable => ({
            id: 'radarr',
            type: 'radarr',
            testConnection: async () => ({ ok: true, service: 'radarr', latency_ms: 3 }),
            getVersion: async () => '6.0.0',
            readProfileDiagnostics: async () => {
                throw new Error('unreachable');
            }
        });

        const result = await callTool('get_profile_issues', {}, [radarr(), sonarr()]);
        const body = result.structuredContent as { items: Array<{ kind: string; service: string }>; degraded: string[] };

        expect(body.degraded).toContain('radarr');
        expect(body.items.some(i => i.kind === 'knife_edge_floor' && i.service === 'sonarr')).toBe(true);
    });

    it('reports an explanatory note and an empty list when no arr service is configured at all', async () => {
        const result = await callTool('get_profile_issues', {}, []);
        const body = result.structuredContent as { items: unknown[]; total: number; note?: string };

        expect(body.items).toEqual([]);
        expect(body.total).toBe(0);
        expect(body.note).toBeDefined();
    });

    it('filters to one service, dropping findings from the others', async () => {
        const radarr = (): ServiceAdapter & ProfileDiagnosticsCapable => ({
            id: 'radarr',
            type: 'radarr',
            testConnection: async () => ({ ok: true, service: 'radarr', latency_ms: 3 }),
            getVersion: async () => '6.0.0',
            readProfileDiagnostics: async () => ({
                profiles: [{ name: 'Unreachable', minFormatScore: 100, formatItems: [{ name: 'X', score: 10 }] }],
                formats: [],
                languages: []
            })
        });

        const result = await callTool('get_profile_issues', { service: 'sonarr' }, [radarr(), sonarr()]);
        const items = (result.structuredContent as { items: Array<{ kind: string; service: string }> }).items;

        expect(items.length).toBeGreaterThan(0);
        expect(items.every(i => i.service === 'sonarr')).toBe(true);
        expect(items.some(i => i.kind === 'unreachable_floor')).toBe(false);
    });

    describe('profilarr drift', () => {
        it('reports a certain drift finding attributed to the matched instance', async () => {
            // `sonarr/4k` in both the entry name and the fixture's `instance`
            // is the fact that distinguishes attribution from the unattributed
            // branch — `service`/`confidence`/a detail substring alone cannot,
            // since the unattributed branch emits the same three.
            const pf = profilarr(
                [{ id: 1, name: 'sonarr/4k', type: 'sonarr', enabled: true, drift: { lastCheckedAt: '2026-09-14T00:00:00Z', drifted: true, details: { qualityProfiles: 2, delayProfiles: 0, mediaManagement: 1 } } }],
                [{ id: 1, name: 'sonarr/4k', type: 'sonarr', url: 'http://sonarr4k.example:8989' }]
            );

            const result = await callTool('get_profile_issues', {}, [sonarr4k(), pf]);
            const items = (result.structuredContent as {
                items: Array<{ kind: string; service: string; instance?: string; confidence: string; detail: string }>;
            }).items;
            const drift = items.find(i => i.kind === 'profilarr_drift');

            expect(drift).toBeDefined();
            expect(drift?.service).toBe('sonarr');
            expect(drift?.instance).toBe('sonarr/4k');
            expect(drift?.confidence).toBe('certain');
            expect(drift?.detail).toContain('2 quality profile');
            expect(drift?.detail).not.toContain('unattributed');
        });

        it('reports an unattributed drift finding when the entry matches no configured instance', async () => {
            const pf = profilarr(
                [{ id: 1, name: 'Radarr 4K', type: 'radarr', enabled: true, drift: { lastCheckedAt: '2026-09-14T00:00:00Z', drifted: true, details: { qualityProfiles: 1, delayProfiles: 0, mediaManagement: 0 } } }],
                [{ id: 1, name: 'Radarr 4K', type: 'radarr', url: 'http://radarr4k.example:7878' }]
            );

            // Only sonarr is configured, so the radarr entry Profilarr reports
            // drift for cannot be matched to anything.
            const result = await callTool('get_profile_issues', {}, [sonarr(), pf]);
            const items = (result.structuredContent as {
                items: Array<{ kind: string; instance?: string; detail: string }>;
            }).items;
            const drift = items.find(i => i.kind === 'profilarr_drift');

            expect(drift).toBeDefined();
            expect(drift?.instance).toBeUndefined();
            expect(drift?.detail).toContain('unattributed');
        });

        it('never reports drift as clean when Profilarr has not checked yet', async () => {
            const pf = profilarr(
                [{ id: 1, name: 'Sonarr', type: 'sonarr', enabled: true, drift: null }],
                [{ id: 1, name: 'Sonarr', type: 'sonarr', url: 'http://sonarr.example:8989' }]
            );

            const result = await callTool('get_profile_issues', {}, [sonarr(), pf]);
            const body = result.structuredContent as { items: Array<{ kind: string }>; note?: string };

            expect(body.items.some(i => i.kind === 'profilarr_drift')).toBe(false);
            expect(body.note).toContain(DRIFT_PENDING_NOTE);
        });

        it('still reports drift as pending when an instance filter matches nothing', async () => {
            // `instance: 'sonarr/4k'` matches no configured adapter at all
            // (the default `sonarr()` fixture carries no `instance`), so the
            // entry cannot be attributed. The pending note must survive that
            // regardless — a null drift silently rendering as clean is the
            // exact failure the global constraint forbids.
            const pf = profilarr(
                [{ id: 1, name: 'Sonarr', type: 'sonarr', enabled: true, drift: null }],
                [{ id: 1, name: 'Sonarr', type: 'sonarr', url: 'http://sonarr.example:8989' }]
            );

            const result = await callTool('get_profile_issues', { instance: 'sonarr/4k' }, [sonarr(), pf]);
            const body = result.structuredContent as { items: Array<{ kind: string }>; note?: string };

            expect(body.items.some(i => i.kind === 'profilarr_drift')).toBe(false);
            expect(body.note).toContain(DRIFT_PENDING_NOTE);
        });

        it('skips a disabled arr entry entirely, neither drifted nor pending', async () => {
            const pf = profilarr(
                [
                    { id: 1, name: 'Sonarr', type: 'sonarr', enabled: false, drift: null },
                    {
                        id: 2,
                        name: 'Sonarr 2',
                        type: 'sonarr',
                        enabled: false,
                        drift: { lastCheckedAt: '2026-09-14T00:00:00Z', drifted: true, details: { qualityProfiles: 1, delayProfiles: 0, mediaManagement: 0 } }
                    }
                ],
                [
                    { id: 1, name: 'Sonarr', type: 'sonarr', url: 'http://sonarr.example:8989' },
                    { id: 2, name: 'Sonarr 2', type: 'sonarr', url: 'http://sonarr2.example:8989' }
                ]
            );

            const result = await callTool('get_profile_issues', {}, [sonarr(), pf]);
            const body = result.structuredContent as { items: Array<{ kind: string }>; note?: string };

            expect(body.items.some(i => i.kind === 'profilarr_drift')).toBe(false);
            expect(body.note).toBeUndefined();
        });

        it('is quiet when Profilarr has checked and found no drift', async () => {
            const pf = profilarr(
                [{ id: 1, name: 'Sonarr', type: 'sonarr', enabled: true, drift: { lastCheckedAt: '2026-09-14T00:00:00Z', drifted: false, details: { qualityProfiles: 0, delayProfiles: 0, mediaManagement: 0 } } }],
                [{ id: 1, name: 'Sonarr', type: 'sonarr', url: 'http://sonarr.example:8989' }]
            );

            const result = await callTool('get_profile_issues', {}, [sonarr(), pf]);
            const body = result.structuredContent as { items: Array<{ kind: string }>; note?: string };

            expect(body.items.some(i => i.kind === 'profilarr_drift')).toBe(false);
            expect(body.note).toBeUndefined();
        });

        it('degrades a throwing Profilarr without losing the arr findings', async () => {
            const result = await callTool('get_profile_issues', {}, [sonarr(), throwingProfilarr()]);
            const body = result.structuredContent as { items: Array<{ kind: string }>; degraded: string[] };

            expect(body.degraded).toContain('profilarr');
            expect(body.items.some(i => i.kind === 'knife_edge_floor')).toBe(true);
        });

        it('does not mistake a degraded Profilarr for every arr instance degrading', async () => {
            const result = await callTool('get_profile_issues', {}, [sonarr(), throwingProfilarr()]);
            const text = result.content?.[0]?.text ?? '';

            expect(text).not.toContain('no profile diagnostics available');
        });
    });

    describe('note composition', () => {
        it('says the filter excluded everything, alongside the drift note, when service matches no instance', async () => {
            const result = await callTool('get_profile_issues', { service: 'radarr' }, [sonarr()]);
            const body = result.structuredContent as { items: unknown[]; note?: string };

            expect(body.items).toEqual([]);
            expect(body.note).toContain(NO_MATCHING_INSTANCE_NOTE);
        });

        it('keeps the drift-not-checked note in the summary text when every arr degrades', async () => {
            const failing = (): ServiceAdapter & ProfileDiagnosticsCapable => ({
                id: 'sonarr',
                type: 'sonarr',
                testConnection: async () => ({ ok: true, service: 'sonarr', latency_ms: 3 }),
                getVersion: async () => '4.0.0',
                readProfileDiagnostics: async () => {
                    throw new Error('unreachable');
                }
            });

            const result = await callTool('get_profile_issues', {}, [failing()]);
            const text = result.content?.[0]?.text ?? '';

            expect(text).toContain('could not be reached');
            expect(text).toContain('profilarr');
        });
    });
});

/**
 * The bet this whole phase rests on: client support for prompts and resources
 * is uneven, and arr-mcp has to work on all of them. So a client that surfaces
 * neither must be exactly as capable as before. Too central to leave resting on
 * it being obvious.
 */
describe('prompts and resources, beside the tools rather than instead of them', () => {
    const list = async (method: string): Promise<Record<string, unknown>> => {
        const res = await app().request(
            'http://localhost:6060/mcp',
            rpc({ jsonrpc: '2.0', id: 1, method }, { Authorization: `Bearer ${TOKEN}` })
        );
        return (await rpcPayload(res)).result ?? {};
    };

    it('advertises the five prompts', async () => {
        const { prompts } = (await list('prompts/list')) as { prompts: { name: string }[] };
        expect(prompts.map(p => p.name).sort()).toEqual([
            'best_in_library',
            'what_to_watch',
            'whats_new',
            'whats_wrong',
            'why_not_playable'
        ]);
    });

    it('advertises the four data resources beside the tool references', async () => {
        const { resources } = (await list('resources/list')) as { resources: { uri: string }[] };
        // `ui://` is the MCP Apps card view, a view of tool answers rather than data (test/mcpApps.test.ts).
        expect(resources.map(r => r.uri).filter(u => u.startsWith('arr://') && !u.startsWith('arr://docs/')).sort()).toEqual([
            'arr://health',
            'arr://instances',
            'arr://library/summary',
            'arr://lidarr/monitoring'
        ]);
    });

    /**
     * The count is asserted against TOOL_NAMES rather than a literal, because a
     * literal in a test is a second place the number lives and the two drift.
     * `CONTRIBUTING.md` caps this near forty — accuracy degrades past it — so
     * the guard that matters is the ceiling, not the exact figure.
     */
    it('advertises exactly the frozen tool list, and the tool count stays within the forty-tool ceiling', async () => {
        const res = await app().request(
            'http://localhost:6060/mcp',
            rpc(toolsList, { Authorization: `Bearer ${TOKEN}` })
        );
        const { result } = (await rpcPayload(res)) as { result: { tools: unknown[] } };
        expect(result.tools).toHaveLength(TOOL_NAMES.length);
        // 44 since 2.0.0 dropped the deprecated aliases. This fork adds nine for routine qBittorrent and SABnzbd chores,
        // `mark_history_failed` (#13) and `manage_tag` (#51), each a separate permission and confirm token that no existing
        // tool could carry without overloading an unrelated ID namespace or making its schema unreadable.
        expect(TOOL_NAMES.length).toBeLessThanOrEqual(55);
    });
});

describe('request body limit', () => {
    // Comfortably over the 4 MB cap without building a string so large the
    // test itself is slow.
    const oversized = 'x'.repeat(5 * 1024 * 1024);

    it('refuses an oversized body on /mcp before checking the token', async () => {
        // With a declared Content-Length, hono/body-limit takes its early-return
        // branch — the one `@hono/node-server` actually forwards the client's
        // header into in production. No header (the other test below) exercises
        // the streaming/counting branch instead; both need coverage.
        const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { pad: oversized } });
        const res = await app().request('http://localhost:6060/mcp', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json, text/event-stream',
                'Content-Length': String(Buffer.byteLength(body))
            },
            body
        });

        // 413 rather than 401: the point is that the limit runs first. A 401
        // here would mean the body was buffered before it was rejected.
        expect(res.status).toBe(413);
        expect(res.headers.get('content-type')).toContain('application/json');
        expect(await res.json()).toMatchObject({ error: { code: -32600 } });
    });

    it('refuses an oversized body on the login form', async () => {
        const res = await app().request('http://localhost:6060/ui/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: `username=admin&password=${oversized}`
        });
        expect(res.status).toBe(413);
    });

    it('lets an ordinary tool call through', async () => {
        const res = await app().request(
            'http://localhost:6060/mcp',
            rpc(toolsList, { Authorization: `Bearer ${TOKEN}` })
        );
        expect(res.status).toBe(200);
    });
});


const LIST_TTL_MS = 60 * 60 * 1000;

describe('list caching', () => {
    it('tells clients the tool list is cacheable for an hour', async () => {
        const res = await app().request('http://localhost:6060/mcp', modernRpc({ method: 'tools/list' }));
        const { result } = await rpcPayload(res);

        expect(result?.ttlMs).toBe(LIST_TTL_MS);
        expect(result?.cacheScope).toBe('private');
    });

    it('says the same for prompts and resources', async () => {
        for (const method of ['prompts/list', 'resources/list']) {
            const res = await app().request('http://localhost:6060/mcp', modernRpc({ method }));
            const { result } = await rpcPayload(res);
            expect(result?.ttlMs, method).toBe(LIST_TTL_MS);
        }
    });

    it('leaves the per-resource hints alone', async () => {
        // A per-resource `cacheHint` wins over the per-operation one, field by
        // field. Both are asserted, because arr://health's deliberate 0 — a
        // dashboard showing a cached dead service is the failure that hint
        // exists to prevent — is indistinguishable from the SDK's default 0.
        // arr://instances' hour is what proves the hints reach the wire at all.
        const read = async (uri: string) => {
            const res = await app().request(
                'http://localhost:6060/mcp',
                modernRpc({ method: 'resources/read', params: { uri }, name: uri })
            );
            return (await rpcPayload(res)).result;
        };

        expect((await read('arr://health'))?.ttlMs).toBe(0);
        expect((await read('arr://instances'))?.ttlMs).toBe(60 * 60 * 1000);
    });
});


describe('2026-07-28 protocol', () => {
    it('answers server/discover with its identity and capabilities', async () => {
        const res = await app().request('http://localhost:6060/mcp', modernRpc({ method: 'server/discover' }));
        expect(res.status).toBe(200);

        const { result } = await rpcPayload(res);
        expect(result?.resultType).toBe('complete');
        expect(result?.capabilities).toMatchObject({ tools: {}, prompts: {}, resources: {} });
    });

    it('marks an ordinary result complete and names the server', async () => {
        const res = await app().request('http://localhost:6060/mcp', modernRpc({ method: 'tools/list' }));
        const { result } = await rpcPayload(res);

        expect(result?.resultType).toBe('complete');
        // Servers SHOULD identify themselves in each result's _meta.
        expect((result?._meta as Record<string, unknown>)?.['io.modelcontextprotocol/serverInfo']).toMatchObject({
            name: 'arr-mcp'
        });
    });

    it('still serves the whole tool surface on the modern path', async () => {
        const res = await app().request('http://localhost:6060/mcp', modernRpc({ method: 'tools/list' }));
        const { result } = await rpcPayload(res);
        expect((result?.tools as unknown[]).length).toBe(TOOL_NAMES.length);
    });

    it('refuses a POST whose Mcp-Method header is missing', async () => {
        // Mandatory as of this revision (SEP-2243). -32020 is the renumbered
        // HeaderMismatch code; a request without the header is refused
        // whatever the body says, which reads exactly like an unimplemented
        // method if you are not expecting it.
        //
        // `clientCapabilities` is present deliberately: without it the
        // envelope itself is invalid and the refusal is -32602 before the
        // header check ever runs — which would make this test pass for
        // something other than the reason it claims.
        const res = await app().request('http://localhost:6060/mcp', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json, text/event-stream',
                Authorization: `Bearer ${TOKEN}`
            },
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/list',
                params: {
                    _meta: {
                        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                        'io.modelcontextprotocol/clientCapabilities': {}
                    }
                }
            })
        });

        const { error } = await rpcPayload(res);
        expect(error?.code).toBe(-32020);
    });

    it('refuses a POST whose Mcp-Method header disagrees with its body', async () => {
        const { headers, ...rest } = modernRpc({ method: 'tools/list' });
        const res = await app().request('http://localhost:6060/mcp', {
            ...rest,
            headers: { ...headers, 'Mcp-Method': 'prompts/list' }
        });

        const { error } = await rpcPayload(res);
        expect(error?.code).toBe(-32020);
    });

    it('refuses a resources/read whose Mcp-Name header is missing', async () => {
        // The same rule, for the header that names the target rather than the
        // operation. Pinned because it is the one that is easy to forget: the
        // body carries the uri, so the request looks complete.
        const res = await app().request(
            'http://localhost:6060/mcp',
            modernRpc({ method: 'resources/read', params: { uri: 'arr://health' } })
        );

        const { error } = await rpcPayload(res);
        expect(error?.code).toBe(-32020);
    });

    it('does not claim a list-changed notification it never sends', async () => {
        // The lists are static by construction. A modern-era client reads
        // these bits to decide what to request on its subscriptions/listen
        // filter, so advertising true would have it wait for an event that
        // does not exist.
        const res = await app().request('http://localhost:6060/mcp', modernRpc({ method: 'server/discover' }));
        const { result } = await rpcPayload(res);
        const caps = result?.capabilities as Record<string, { listChanged?: boolean }>;

        expect(caps.tools?.listChanged).toBe(false);
        expect(caps.prompts?.listChanged).toBe(false);
        expect(caps.resources?.listChanged).toBe(false);
    });

    it('no longer answers ping', async () => {
        // Removed in this revision.
        const res = await app().request('http://localhost:6060/mcp', modernRpc({ method: 'ping' }));
        const { error } = await rpcPayload(res);
        expect(error?.code).toBe(-32601);
    });
});

describe('2025-era back-compat', () => {
    it('still serves a bare request with no _meta', async () => {
        // The old era is deprecated, not removed. A client that never learned
        // the new envelope must keep working.
        const res = await app().request(
            'http://localhost:6060/mcp',
            rpc(toolsList, { Authorization: `Bearer ${TOKEN}` })
        );
        expect(res.status).toBe(200);

        const { result } = await rpcPayload(res);
        expect((result?.tools as unknown[]).length).toBe(TOOL_NAMES.length);
        // The 2026 fields are absent on this path, by design — the 2025-era
        // codec has no cache code path at all.
        expect(result?.resultType).toBeUndefined();
        expect(result?.ttlMs).toBeUndefined();
    });

    it('says the same about list-changed on the 2025 path', async () => {
        // The capability set is era-blind, so turning it off must not have
        // been a modern-era-only change.
        const res = await app().request(
            'http://localhost:6060/mcp',
            rpc(
                {
                    jsonrpc: '2.0',
                    id: 1,
                    method: 'initialize',
                    params: {
                        protocolVersion: '2025-06-18',
                        capabilities: {},
                        clientInfo: { name: 'old', version: '1' }
                    }
                },
                { Authorization: `Bearer ${TOKEN}` }
            )
        );
        const { result } = await rpcPayload(res);
        const caps = result?.capabilities as Record<string, { listChanged?: boolean }>;

        expect(caps.tools?.listChanged).toBe(false);
    });

    it('still answers initialize', async () => {
        const res = await app().request(
            'http://localhost:6060/mcp',
            rpc(
                {
                    jsonrpc: '2.0',
                    id: 1,
                    method: 'initialize',
                    params: {
                        protocolVersion: '2025-06-18',
                        capabilities: {},
                        clientInfo: { name: 'old', version: '1' }
                    }
                },
                { Authorization: `Bearer ${TOKEN}` }
            )
        );
        expect(res.status).toBe(200);
    });
});

/**
 * The fields on the rejection line, which are the whole diagnostic value of it:
 * a 401 on `/mcp` is both the normal opening move of an MCP client and the
 * symptom of a client still holding a rotated token, and the message alone
 * cannot tell those apart.
 */
describe('what a refused /mcp request records', () => {
    const rejection = async (path: string, headers: Record<string, string> = {}) => {
        const logs = LogStore.ephemeral();
        attachLogStore(logs);
        try {
            const app = buildApp({
                runtime: Runtime.fromConfig(config, audit(), { adapters: [] }),
                audit: audit(),
                logs
            });
            const res = await app.request(`http://localhost:6060${path}`, rpc(toolsList, headers));
            expect(res.status).toBe(401);

            const row = logs.recent().find(r => r.msg === 'rejected unauthenticated MCP request');
            expect(row).toBeDefined();
            return JSON.parse(row!.fields) as Record<string, unknown>;
        } finally {
            detachLogStore();
            logs.close();
        }
    };

    it('says when a client presented nothing at all', async () => {
        expect(await rejection('/mcp')).toMatchObject({ via: 'none', queryOffered: false });
    });

    it('distinguishes a token that was presented and did not match', async () => {
        expect(await rejection('/mcp', { Authorization: `Bearer ${WRONG}` })).toMatchObject({ via: 'header' });
    });

    it('names a query token refused by the flag, rather than logging it as no token', async () => {
        expect(await rejection(`/mcp?token=${TOKEN}`)).toMatchObject({ via: 'none', queryOffered: true });
    });

    it('records a claimed X-Forwarded-For beside the peer address, never in place of it', async () => {
        const fields = await rejection('/mcp', { 'X-Forwarded-For': '10.0.0.9, 10.0.0.1' });
        expect(fields.forwardedFor).toBe('10.0.0.9');
        expect(fields.ip).not.toBe('10.0.0.9');
    });

    // Anyone who reaches the port can cause this line, and each one lands in
    // the ring the config UI reads, pushing real lines out.
    it('logs one line per peer per minute, however many requests it refuses', async () => {
        const logs = LogStore.ephemeral();
        attachLogStore(logs);
        try {
            const app = buildApp({
                runtime: Runtime.fromConfig(config, audit(), { adapters: [] }),
                audit: audit(),
                logs
            });
            for (let i = 0; i < 20; i++) {
                expect((await app.request('http://localhost:6060/mcp', rpc(toolsList))).status).toBe(401);
            }
            expect(logs.recent().filter(r => r.msg === 'rejected unauthenticated MCP request')).toHaveLength(1);
        } finally {
            detachLogStore();
            logs.close();
        }
    });
});

// The SDK's own warning went to stderr as plain text, the one non-JSON line in
// `docker logs`, and named an option this app does not use.
describe('the startup line about Host names', () => {
    const build = (allowed_hosts: string[]) => {
        const logs = LogStore.ephemeral();
        attachLogStore(logs);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
            buildApp({
                runtime: Runtime.fromConfig({ ...config, auth: { ...config.auth, allowed_hosts } }, audit(), { adapters: [] }),
                audit: audit(),
                logs
            });
            return { warned: warn.mock.calls.length, lines: logs.recent().map(r => r.msg) };
        } finally {
            warn.mockRestore();
            detachLogStore();
            logs.close();
        }
    };

    it('goes through the logger and names auth.allowed_hosts', () => {
        const { warned, lines } = build([]);
        expect(warned).toBe(0);
        expect(lines.some(l => l.includes('auth.allowed_hosts'))).toBe(true);
    });

    it('is not written once hosts are pinned', () => {
        const { warned, lines } = build(['arr.example.com']);
        expect(warned).toBe(0);
        expect(lines.some(l => l.includes('auth.allowed_hosts'))).toBe(false);
    });
});

describe('LogLimiter', () => {
    it('lets the first line through, drops the rest of the window, then reports the count', () => {
        let now = 0;
        const limiter = new LogLimiter(60_000, () => now);
        expect(limiter.admit('a')).toBe(0);
        expect(limiter.admit('a')).toBeUndefined();
        expect(limiter.admit('a')).toBeUndefined();
        expect(limiter.admit('b')).toBe(0);
        now = 60_000;
        expect(limiter.admit('a')).toBe(2);
        expect(limiter.admit('a')).toBeUndefined();
    });
});

const OAUTH = {
    issuer: 'https://auth.example.com',
    audience: 'arr-mcp',
    jwks_uri: 'https://auth.example.com/.well-known/jwks.json'
};

describe('RFC 9728 protected resource metadata', () => {
    it('is absent when no oauth block is configured', async () => {
        const res = await app().request('/.well-known/oauth-protected-resource/mcp');
        expect(res.status).toBe(404);
    });

    it('serves the document at both well-known paths when oauth is configured', async () => {
        const configured = appWith(configWith({ oauth: OAUTH }));
        for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
            const res = await configured.request(path, { headers: { host: 'arr.example.com' } });
            expect(res.status).toBe(200);
            expect(res.headers.get('access-control-allow-origin')).toBe('*');
            expect(await res.json()).toMatchObject({
                authorization_servers: ['https://auth.example.com'],
                scopes_supported: ['arr-mcp:read', 'arr-mcp:write', 'arr-mcp:destructive']
            });
        }
    });

    // How a client discovers where to authenticate.
    it('points the 401 from /mcp at the metadata document', async () => {
        const configured = appWith(configWith({ oauth: OAUTH }));
        const res = await configured.request('/mcp', rpc(toolsList, { Authorization: `Bearer ${WRONG}` }));
        expect(res.status).toBe(401);
        expect(res.headers.get('www-authenticate')).toContain('resource_metadata=');
    });

    describe('the scheme of the metadata URL', () => {
        const peer = (address: string) => ({ incoming: { socket: { remoteAddress: address, remoteFamily: 'IPv4' } } });
        const metadataFrom = async (cfg: Config, address: string, headers: Record<string, string>) =>
            (await appWith(cfg).request('/mcp', rpc(toolsList, { Authorization: `Bearer ${WRONG}`, ...headers }), peer(address))).headers.get(
                'www-authenticate'
            );

        it('takes X-Forwarded-Proto from any peer while no trusted proxies are set', async () => {
            const header = await metadataFrom(configWith({ oauth: OAUTH }), '192.168.1.50', { 'x-forwarded-proto': 'https' });
            expect(header).toContain('resource_metadata="https://');
        });

        it('takes it only from a listed proxy once trusted proxies are set', async () => {
            const cfg = configWith({ oauth: OAUTH, trusted_proxies: ['172.18.0.0/16'] });
            expect(await metadataFrom(cfg, '192.168.1.50', { 'x-forwarded-proto': 'https' })).toContain('resource_metadata="http://');
            expect(await metadataFrom(cfg, '172.18.0.5', { 'x-forwarded-proto': 'https' })).toContain('resource_metadata="https://');
        });

        it("reads Forwarded's proto from a listed proxy", async () => {
            const cfg = configWith({ oauth: OAUTH, trusted_proxies: ['172.18.0.0/16'] });
            const forwarded = { forwarded: 'for=203.0.113.9;proto=https' };
            expect(await metadataFrom(cfg, '172.18.0.5', forwarded)).toContain('resource_metadata="https://');
            expect(await metadataFrom(cfg, '192.168.1.50', forwarded)).toContain('resource_metadata="http://');
        });
    });

    it('leaves the 401 unchanged for a deployment with no oauth block', async () => {
        const res = await app().request('/mcp', rpc(toolsList, { Authorization: `Bearer ${WRONG}` }));
        expect(res.status).toBe(401);
        expect(res.headers.get('www-authenticate')).toBe('Bearer realm="arr-mcp"');
    });

    // A browser-based client preflights the discovery fetch because it sets
    // MCP-Protocol-Version; a 404 on OPTIONS fails that preflight before the
    // GET the CORS header exists for is ever sent.
    it('answers a CORS preflight rather than 404ing it', async () => {
        const configured = appWith(configWith({ oauth: OAUTH }));
        const res = await configured.request('/.well-known/oauth-protected-resource/mcp', {
            method: 'OPTIONS',
            headers: { host: 'arr.example.com', 'access-control-request-headers': 'authorization' }
        });
        expect(res.status).toBe(204);
        expect(res.headers.get('access-control-allow-methods')).toBe('GET, HEAD, OPTIONS');
        expect(res.headers.get('access-control-allow-headers')).toBe('authorization');
    });

    it('refuses a non-GET method with 405 rather than 404', async () => {
        const configured = appWith(configWith({ oauth: OAUTH }));
        const res = await configured.request('/.well-known/oauth-protected-resource/mcp', { method: 'POST' });
        expect(res.status).toBe(405);
        expect(res.headers.get('allow')).toBe('GET, HEAD, OPTIONS');
    });

    it('answers HEAD with the same headers as GET and no body', async () => {
        const configured = appWith(configWith({ oauth: OAUTH }));
        const [head, get] = await Promise.all([
            configured.request('/.well-known/oauth-protected-resource/mcp', { method: 'HEAD', headers: { host: 'arr.example.com' } }),
            configured.request('/.well-known/oauth-protected-resource/mcp', { headers: { host: 'arr.example.com' } })
        ]);
        expect(head.status).toBe(200);
        expect(head.headers.get('content-type')).toBe(get.headers.get('content-type'));
        expect(await head.text()).toBe('');
    });
});

// jose mints the keys and the tokens, exactly as test/oauthVerifier.test.ts
// does — real signature verification, no network. Top-level await, since
// key generation is async and `describe` callbacks cannot be.
const { privateKey: oauthPrivateKey, publicKey: oauthPublicKey } = await generateKeyPair('RS256');
const oauthJwk = { ...(await exportJWK(oauthPublicKey)), kid: 'test', alg: 'RS256' };
const oauthKeys = createLocalJWKSet({ keys: [oauthJwk] });

const deletableRadarr = (): ServiceAdapter =>
    ({
        id: 'radarr',
        type: 'radarr',
        testConnection: async () => ({ ok: true, service: 'radarr', latency_ms: 3 }),
        getVersion: async () => '5.0.0',
        getMediaDetails: async () => ({ title: 'Alien', year: 1979, sizeBytes: 4_000_000_000 }),
        deleteMedia: async () => {}
    }) as unknown as ServiceAdapter;

const deleteMovieCall = {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'delete_media', arguments: { service: 'radarr', id: '412' } }
};

describe('OAuth tokens at /mcp', () => {
    const oauthConfig = (services: Record<string, unknown> = {}): Config =>
        ConfigSchema.parse({
            auth: { bearer_token: TOKEN, password_hash: PASSWORD_HASH, oauth: OAUTH },
            services
        });

    const oauthApp = (cfg: Config, adapters: readonly ServiceAdapter[] = []) =>
        buildApp({
            runtime: Runtime.fromConfig(cfg, audit(), { adapters, oauthKeys }),
            audit: audit(),
            logs: LogStore.ephemeral()
        });

    const unreachableApp = () =>
        buildApp({
            runtime: Runtime.fromConfig(oauthConfig(), audit(), {
                oauthKeys: (() => Promise.reject(new TypeError('fetch failed'))) as never
            }),
            audit: audit(),
            logs: LogStore.ephemeral()
        });

    const signed = (scope: string) =>
        new SignJWT({ iss: OAUTH.issuer, aud: OAUTH.audience, sub: 'client-1', scope })
            .setProtectedHeader({ alg: 'RS256', kid: 'test' })
            .setIssuedAt()
            .setExpirationTime('5m')
            .sign(oauthPrivateKey);

    // Signed with the real key, but naming an issuer this server does not
    // trust — the same failure a stolen-and-replayed token from elsewhere
    // would produce.
    const foreign = () =>
        new SignJWT({ iss: 'https://evil.example.com', aud: OAUTH.audience, sub: 'client-1', scope: 'arr-mcp:read' })
            .setProtectedHeader({ alg: 'RS256', kid: 'test' })
            .setIssuedAt()
            .setExpirationTime('5m')
            .sign(oauthPrivateKey);

    const permissiveRadarr = () =>
        oauthConfig({ radarr: { url: 'http://192.0.2.10:7878', api_key: 'k', permissions: { safe_write: true, destructive: true } } });

    const lockedRadarr = () =>
        oauthConfig({ radarr: { url: 'http://192.0.2.10:7878', api_key: 'k', permissions: { safe_write: false, destructive: false } } });

    it('still accepts the legacy bearer token with oauth configured', async () => {
        const res = await oauthApp(oauthConfig()).request(
            'http://localhost:6060/mcp',
            rpc(toolsList, { Authorization: `Bearer ${TOKEN}` })
        );
        expect(res.status).toBe(200);
    });

    it('accepts a valid access token', async () => {
        const res = await oauthApp(oauthConfig()).request(
            'http://localhost:6060/mcp',
            rpc(toolsList, { Authorization: `Bearer ${await signed('arr-mcp:read')}` })
        );
        expect(res.status).toBe(200);
    });

    // A token granted nothing here should be told so, not quietly handed the
    // library.
    it('refuses a token carrying none of the three scopes with 403', async () => {
        const res = await oauthApp(oauthConfig()).request(
            'http://localhost:6060/mcp',
            rpc(toolsList, { Authorization: `Bearer ${await signed('openid profile')}` })
        );
        expect(res.status).toBe(403);
        expect(res.headers.get('www-authenticate')).toContain('insufficient_scope');
        expect(res.headers.get('www-authenticate')).toContain('resource_metadata=');
    });

    it('refuses a token from an unknown issuer with 401', async () => {
        const res = await oauthApp(oauthConfig()).request(
            'http://localhost:6060/mcp',
            rpc(toolsList, { Authorization: `Bearer ${await foreign()}` })
        );
        expect(res.status).toBe(401);
    });

    // The presented token may be perfectly good; we simply cannot check it.
    it('answers 503 when the issuer keys cannot be fetched, never 401', async () => {
        const res = await unreachableApp().request(
            'http://localhost:6060/mcp',
            rpc(toolsList, { Authorization: `Bearer ${await signed('arr-mcp:read')}` })
        );
        expect(res.status).toBe(503);
        expect(Number(res.headers.get('Retry-After'))).toBeGreaterThan(0);
    });

    // A 503 there would tell the user their credential is fine when it isn't.
    it('answers 401 for an expired token even when the issuer keys cannot be fetched', async () => {
        const expired = await new SignJWT({ iss: OAUTH.issuer, aud: OAUTH.audience, sub: 'client-1', scope: 'arr-mcp:read' })
            .setProtectedHeader({ alg: 'RS256', kid: 'test' })
            .setIssuedAt(Math.floor(Date.now() / 1000) - 3600)
            .setExpirationTime(Math.floor(Date.now() / 1000) - 120)
            .sign(oauthPrivateKey);
        const res = await unreachableApp().request('http://localhost:6060/mcp', rpc(toolsList, { Authorization: `Bearer ${expired}` }));
        expect(res.status).toBe(401);
        expect(res.headers.get('www-authenticate')).toContain('error="invalid_token"');
    });

    // The case MCP07 names: one client that reads and one that writes.
    it('refuses a destructive write to a read-scoped token, against a config that permits it', async () => {
        const res = await oauthApp(permissiveRadarr(), [deletableRadarr()]).request(
            'http://localhost:6060/mcp',
            rpc(deleteMovieCall, { Authorization: `Bearer ${await signed('arr-mcp:read')}` })
        );
        const payload = await rpcPayload(res);
        expect(JSON.stringify(payload)).toContain('access token');
    });

    // get_stack_health's permissions list is what a model plans from, so it has
    // to show the same ceiling the gate enforces.
    it('reports permissions capped to the token in get_stack_health', async () => {
        const stackHealth = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_stack_health', arguments: { detail: 'full' } } };
        const permissionsFor = async (bearer: string) => {
            const res = await oauthApp(permissiveRadarr(), [deletableRadarr()]).request(
                'http://localhost:6060/mcp',
                rpc(stackHealth, { Authorization: `Bearer ${bearer}` })
            );
            return ((await rpcPayload(res)) as { result: { structuredContent: { permissions: unknown } } }).result.structuredContent
                .permissions;
        };

        expect(await permissionsFor(await signed('arr-mcp:read'))).toEqual([
            { instance: 'radarr', safe_write: false, destructive: false }
        ]);
        expect(await permissionsFor(await signed('arr-mcp:write'))).toEqual([
            { instance: 'radarr', safe_write: true, destructive: false }
        ]);
        expect(await permissionsFor(TOKEN)).toEqual([{ instance: 'radarr', safe_write: true, destructive: true }]);
    });

    // A compromised or over-generous issuer cannot grant a write this server
    // was never configured to allow.
    it('refuses a write the config denies, even to a destructively-scoped token', async () => {
        const res = await oauthApp(lockedRadarr(), [deletableRadarr()]).request(
            'http://localhost:6060/mcp',
            rpc(deleteMovieCall, { Authorization: `Bearer ${await signed('arr-mcp:destructive')}` })
        );
        const payload = await rpcPayload(res);
        expect(JSON.stringify(payload)).toContain('destructive');
    });

    // `/ui/config` guards on the session cookie alone (`guard(c)` in
    // web/routes.ts never reads Authorization) — this pins that separation so
    // it cannot regress into treating an OAuth credential as a session.
    it('does not let an oauth token reach the config UI, which has its own credential', async () => {
        const res = await oauthApp(oauthConfig()).request('http://localhost:6060/ui/config', {
            headers: { Authorization: `Bearer ${await signed('arr-mcp:destructive')}` },
            redirect: 'manual'
        });
        expect(res.status).toBe(302);
    });

    /**
     * The audit's answer to "which of the two tokens deleted it" (#269).
     * `cappedTools` is the one per-request place holding `authInfo`, so the
     * caller rides the same branch the ceiling does — and this pins that
     * wiring, because a break in it is silent: every row would read `bearer`
     * and still look like a complete trail.
     */
    it('records the token\'s client id against the write it made', async () => {
        const trail = audit();
        const app = buildApp({
            runtime: Runtime.fromConfig(permissiveRadarr(), trail, { adapters: [deletableRadarr()], oauthKeys }),
            audit: trail,
            logs: LogStore.ephemeral()
        });

        const res = await app.request(
            'http://localhost:6060/mcp',
            rpc(deleteMovieCall, { Authorization: `Bearer ${await signed('arr-mcp:destructive')}` })
        );
        expect(res.status).toBe(200);

        // No client_id claim on this token, so the verifier falls back to
        // `sub` — the row records what it resolved, not an empty cell.
        expect(trail.recent()[0]?.caller).toBe('oauth:client-1');
    });

    it('records the legacy bearer token as the default named token', async () => {
        const trail = audit();
        const app = buildApp({
            runtime: Runtime.fromConfig(permissiveRadarr(), trail, { adapters: [deletableRadarr()], oauthKeys }),
            audit: trail,
            logs: LogStore.ephemeral()
        });

        await app.request('http://localhost:6060/mcp', rpc(deleteMovieCall, { Authorization: `Bearer ${TOKEN}` }));
        expect(trail.recent()[0]?.caller).toEqual(expect.stringMatching(/^bearer:default#[0-9a-f]{8}$/));
    });

    // `logger` only ever forwards to the store `attachLogStore` last set, and
    // that pointer is process-global — so this attaches it itself and undoes
    // it afterward, mirroring the static-token version of this test above.
    it('logs a refused token by client id, not by its bytes', async () => {
        const logs = LogStore.ephemeral();
        attachLogStore(logs);
        try {
            const app = buildApp({
                runtime: Runtime.fromConfig(oauthConfig(), audit(), { adapters: [], oauthKeys }),
                audit: audit(),
                logs
            });

            const token = await signed('openid profile');
            const res = await app.request('http://localhost:6060/mcp', rpc(toolsList, { Authorization: `Bearer ${token}` }));
            expect(res.status).toBe(403);

            const entries = logs.recent();
            const row = entries.find(r => r.msg === 'rejected a token with no arr-mcp scope');
            expect(row === undefined ? undefined : (JSON.parse(row.fields) as { clientId?: string }).clientId).toBe('client-1');

            expect(JSON.stringify(entries)).not.toContain(token);
        } finally {
            detachLogStore();
            logs.close();
        }
    });
});

describe('named tokens at /mcp', () => {
    const PHONE = 'amcp_' + 'd'.repeat(64);
    const LAPTOP = 'amcp_' + 'e'.repeat(64);
    const writableRadarr = { url: 'http://192.0.2.10:7878', api_key: 'k', permissions: { safe_write: true, destructive: true } };

    const withTokens = (tokens: unknown[], auth: Record<string, unknown> = {}): Config =>
        ConfigSchema.parse({ auth: { tokens, password_hash: PASSWORD_HASH, ...auth }, services: { radarr: writableRadarr } });

    const withTrail = (cfg: Config, extra: { oauthKeys?: typeof oauthKeys } = {}) => {
        const trail = audit();
        const app = buildApp({
            runtime: Runtime.fromConfig(cfg, trail, { adapters: [deletableRadarr()], ...extra }),
            audit: trail,
            logs: LogStore.ephemeral()
        });
        return { app, trail };
    };

    const stackHealth = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_stack_health', arguments: { detail: 'full' } } };

    it('accepts a named token and refuses an unknown one', async () => {
        const app = appWith(withTokens([{ name: 'phone', tier: 'read', token: PHONE }]));
        expect((await app.request('http://localhost:6060/mcp', rpc(toolsList, { Authorization: `Bearer ${PHONE}` }))).status).toBe(200);
        expect((await app.request('http://localhost:6060/mcp', rpc(toolsList, { Authorization: `Bearer ${WRONG}` }))).status).toBe(401);
    });

    it('accepts a named token from the URL when that is allowed', async () => {
        const app = appWith(withTokens([{ name: 'phone', tier: 'read', token: PHONE }], { allow_token_in_url: true }));
        expect((await app.request(`http://localhost:6060/mcp?token=${PHONE}`, rpc(toolsList))).status).toBe(200);
    });

    it('refuses everything when there are no tokens', async () => {
        const app = appWith(withTokens([]));
        expect((await app.request('http://localhost:6060/mcp', rpc(toolsList, { Authorization: `Bearer ${TOKEN}` }))).status).toBe(401);
        expect((await app.request('http://localhost:6060/mcp', rpc(toolsList, { Authorization: 'Bearer ' }))).status).toBe(401);
    });

    it('says when a token has expired, and does not try OAuth', async () => {
        const app = appWith(withTokens([{ name: 'phone', tier: 'read', token: PHONE, expires: '2020-01-01' }]));
        const res = await app.request('http://localhost:6060/mcp', rpc(toolsList, { Authorization: `Bearer ${PHONE}` }));
        expect(res.status).toBe(401);
        expect(res.headers.get('WWW-Authenticate')).toBe(
            `Bearer realm="arr-mcp", error="invalid_token", error_description="token 'phone' expired on 2020-01-01"`
        );
        expect(await res.json()).toMatchObject({ error: 'unauthorized', detail: "token 'phone' expired on 2020-01-01" });
    });

    // An unknown token goes on to OAuth; an expired one must not, or it would
    // come back as a bad JWT (or a 503 here) instead of a dated token.
    it('answers an expired token itself even with oauth configured', async () => {
        const { app } = withTrail(withTokens([{ name: 'phone', tier: 'read', token: PHONE, expires: '2020-01-01' }], { oauth: OAUTH }), {
            oauthKeys: (() => Promise.reject(new TypeError('fetch failed'))) as never
        });
        const res = await app.request('http://localhost:6060/mcp', rpc(toolsList, { Authorization: `Bearer ${PHONE}` }));
        expect(res.status).toBe(401);
        expect(res.headers.get('WWW-Authenticate')).toMatch(
            /^Bearer realm="arr-mcp", resource_metadata="[^"]+", error="invalid_token", error_description="token 'phone' expired on 2020-01-01"$/
        );
        expect(await res.json()).toMatchObject({ detail: "token 'phone' expired on 2020-01-01" });
    });

    it('still hands an unknown token to OAuth when an issuer is configured', async () => {
        const { app } = withTrail(withTokens([{ name: 'phone', tier: 'read', token: PHONE }], { oauth: OAUTH }), {
            oauthKeys: (() => Promise.reject(new TypeError('fetch failed'))) as never
        });
        const res = await app.request('http://localhost:6060/mcp', rpc(toolsList, { Authorization: `Bearer ${WRONG}` }));
        expect(res.status).toBe(401);
        expect(res.headers.get('WWW-Authenticate')).toContain('invalid_token');
    });

    it('logs an expired token by name, not by its bytes', async () => {
        const logs = LogStore.ephemeral();
        attachLogStore(logs);
        try {
            const app = appWith(withTokens([{ name: 'phone', tier: 'read', token: PHONE, expires: '2020-01-01' }]));
            await app.request('http://localhost:6060/mcp', rpc(toolsList, { Authorization: `Bearer ${PHONE}` }));
            const row = logs.recent().find(r => r.msg === 'rejected an expired MCP token');
            expect(row === undefined ? undefined : (JSON.parse(row.fields) as { token?: string }).token).toBe('phone');
            expect(JSON.stringify(logs.recent())).not.toContain(PHONE);
        } finally {
            detachLogStore();
            logs.close();
        }
    });

    it('refuses a write above the token tier, naming the token, and audits the caller', async () => {
        const { app, trail } = withTrail(withTokens([{ name: 'phone', tier: 'read', token: PHONE }]));
        const payload = await rpcPayload(
            await app.request('http://localhost:6060/mcp', rpc(deleteMovieCall, { Authorization: `Bearer ${PHONE}` }))
        );
        expect(JSON.stringify(payload)).toContain("token 'phone' is read-only");
        expect(trail.recent()[0]?.caller).toEqual(expect.stringMatching(/^bearer:phone#[0-9a-f]{8}$/));
        expect(JSON.stringify(trail.recent())).not.toContain(PHONE);
    });

    it('refuses a destructive write to a write-tier token', async () => {
        const { app } = withTrail(withTokens([{ name: 'laptop', tier: 'write', token: LAPTOP }]));
        const payload = await rpcPayload(
            await app.request('http://localhost:6060/mcp', rpc(deleteMovieCall, { Authorization: `Bearer ${LAPTOP}` }))
        );
        expect(JSON.stringify(payload)).toContain("token 'laptop' has the write tier, which does not allow destructive writes");
    });

    it('reports permissions capped to the token in get_stack_health', async () => {
        const cfg = withTokens([
            { name: 'phone', tier: 'read', token: PHONE },
            { name: 'laptop', tier: 'write', token: LAPTOP },
            { name: 'admin', tier: 'destructive', token: TOKEN }
        ]);
        const permissionsFor = async (bearer: string) => {
            const res = await withTrail(cfg).app.request('http://localhost:6060/mcp', rpc(stackHealth, { Authorization: `Bearer ${bearer}` }));
            return ((await rpcPayload(res)) as { result: { structuredContent: { permissions: unknown } } }).result.structuredContent.permissions;
        };

        expect(await permissionsFor(PHONE)).toEqual([{ instance: 'radarr', safe_write: false, destructive: false }]);
        expect(await permissionsFor(LAPTOP)).toEqual([{ instance: 'radarr', safe_write: true, destructive: false }]);
        expect(await permissionsFor(TOKEN)).toEqual([{ instance: 'radarr', safe_write: true, destructive: true }]);
    });

    it('keeps the legacy token working as destructive', async () => {
        const cfg = ConfigSchema.parse({ auth: { bearer_token: TOKEN, password_hash: PASSWORD_HASH }, services: { radarr: writableRadarr } });
        const { app, trail } = withTrail(cfg);
        const payload = (await rpcPayload(
            await app.request('http://localhost:6060/mcp', rpc(deleteMovieCall, { Authorization: `Bearer ${TOKEN}` }))
        )) as { result: { structuredContent: { permission: { allowed: boolean } } } };
        expect(payload.result.structuredContent.permission.allowed).toBe(true);
        expect(trail.recent()[0]?.caller).toEqual(expect.stringMatching(/^bearer:default#[0-9a-f]{8}$/));
    });
});

// The Plex setting and a token's tier are both ceilings on the same gate:
// neither may quietly replace the other.
describe('fix_metadata on Plex at /mcp', () => {
    const WRITER = 'amcp_' + 'f'.repeat(64);
    const ADMIN = 'amcp_' + '9'.repeat(64);

    const plexFetch = (async (input: string | URL | Request) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.pathname === '/library/sections') {
            return jsonResponse({ MediaContainer: { Directory: [{ key: '2', type: 'show', agent: 'tv.plex.agents.series' }] } });
        }
        if (url.pathname === '/library/sections/2/all' && !url.searchParams.has('type')) {
            return jsonResponse({ MediaContainer: { Metadata: [{ ratingKey: '900100', type: 'show', title: 'Fixture show 2' }] } });
        }
        if (url.pathname === '/library/metadata/900100/allLeaves') {
            return jsonResponse({
                MediaContainer: {
                    Metadata: [
                        {
                            ratingKey: '900101',
                            type: 'episode',
                            title: 'Fixture show 2',
                            parentIndex: 1,
                            index: 1,
                            Media: [{ Part: [{ file: '/library/tv/Fixture show 2/Season 01/Fixture show 2 - S01E02 - Some other words.mkv' }] }]
                        }
                    ]
                }
            });
        }
        return jsonResponse({ message: 'not found' }, 404);
    }) as unknown as typeof fetch;

    const call = async (allow: boolean, bearer: string, args: Record<string, unknown> = {}) => {
        const plex = { url: 'http://192.0.2.20:32400', api_key: 'tok', default_user: 'Sam', allow_metadata_repair: allow, permissions: { destructive: true } };
        const cfg = ConfigSchema.parse({
            auth: {
                tokens: [
                    { name: 'laptop', tier: 'write', token: WRITER },
                    { name: 'admin', tier: 'destructive', token: ADMIN }
                ],
                password_hash: PASSWORD_HASH
            },
            services: { plex }
        });
        const app = appWith(cfg, [new PlexAdapter(cfg.services.plex as never, plexFetch)]);
        const body = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'fix_metadata', arguments: { query: 'Fixture show 2', ...args } } };
        return JSON.stringify(await rpcPayload(await app.request('http://localhost:6060/mcp', rpc(body, { Authorization: `Bearer ${bearer}` }))));
    };

    it('lets a destructive token preview with the setting on', async () => {
        expect(await call(true, ADMIN, { dry_run: true })).toContain('"permission":{"allowed":true}');
    });

    it('keeps the token refusal when the setting is on', async () => {
        const text = await call(true, WRITER);
        expect(text).toContain("token 'laptop' has the write tier");
        expect(text).not.toContain('Plex repair is off');
    });

    it('names the setting to a destructive token when it is off', async () => {
        expect(await call(false, ADMIN)).toContain('Plex repair is off');
    });

    it('names the setting ahead of a token that falls short as well', async () => {
        expect(await call(false, WRITER)).toContain('Plex repair is off');
    });
});

describe('server instructions', () => {
    const ALL = ['Radarr', 'Sonarr', 'Lidarr', 'Whisparr', 'Prowlarr', 'Profilarr', 'Bazarr', 'Jellyfin', 'Plex', 'Seerr', 'Grimmory', 'Shelfmark', 'SABnzbd', 'NZBGet', 'Transmission', 'qBittorrent', 'Cleanuparr', 'Reclaimerr', 'Dispatcharr'];

    it('names only configured services', () => {
        const text = instructionsFor({ configured: new Set<ServiceId>(['radarr', 'sonarr', 'sabnzbd', 'jellyfin']), hideUnusable: false });
        for (const name of ['Radarr', 'Sonarr', 'SABnzbd', 'Jellyfin']) expect(text).toContain(name);
        for (const name of ['Lidarr', 'Whisparr', 'Grimmory', 'Shelfmark', 'Cleanuparr', 'Reclaimerr', 'Dispatcharr', 'Plex', 'Seerr']) expect(text).not.toContain(name);
    });

    it('names every service before anything is configured', () => {
        const text = instructionsFor({ configured: new Set(), hideUnusable: false });
        for (const name of ALL) expect(text).toContain(name);
        expect(text).not.toContain('[[');
    });
});

/**
 * Jellyfin and Emby both write watch state, and set_watched writes to one:
 * the primary. Its description names that one alone.
 */
describe('set_watched with Jellyfin and Emby both configured', () => {
    const USER = 'aaaabbbbccccddddeeeeffff00001111';
    const JF_ITEM = 'f1e2d3c4b5a69788f1e2d3c4b5a69788';
    const answering = (routes: Record<string, unknown>) =>
        (async (input: string | URL | Request) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            if (url.pathname === '/Users') return jsonResponse([{ Id: USER, Name: 'Sam' }]);
            const body = routes[`${url.pathname}${url.search}`];
            return body === undefined ? jsonResponse({ message: 'not found' }, 404) : jsonResponse(body);
        }) as unknown as typeof fetch;
    const block = (port: number) => ({ url: `http://192.0.2.10:${port}`, api_key: 'k', default_user: 'Sam' });
    const stack = (primary: 'jellyfin' | 'emby') => {
        const cfg = ConfigSchema.parse({
            auth: { bearer_token: TOKEN, password_hash: PASSWORD_HASH },
            services: { jellyfin: block(8096), emby: { ...block(8096), url: 'http://192.0.2.11:8096' } },
            primary_media_server: primary
        });
        return appWith(cfg, [
            new JellyfinAdapter(cfg.services.jellyfin!, answering({ [`/Items/${JF_ITEM}?userId=${USER}`]: { Id: JF_ITEM, Name: 'Alien', Type: 'Movie', UserData: { Played: false } } })),
            new EmbyAdapter(cfg.services.emby!, answering({ [`/Users/${USER}/Items/12`]: { Id: '12', Name: 'Detour', Type: 'Movie', UserData: { Played: false } } }))
        ]);
    };
    const post = async (app: ReturnType<typeof appWith>, body: unknown) =>
        rpcPayload(await app.request('http://localhost:6060/mcp', rpc(body, { Authorization: `Bearer ${TOKEN}` })));

    it.each([
        ['jellyfin', 'Jellyfin', 'Emby', JF_ITEM],
        ['emby', 'Emby', 'Jellyfin', '12']
    ] as const)('writes to %s as the primary, and names only it', async (primary, name, other, itemId) => {
        const app = stack(primary);
        const list = await post(app, toolsList);
        const tool = (list.result?.['tools'] as { name: string; description: string }[]).find(t => t.name === 'set_watched');
        expect(tool?.description).toContain(`watched or unwatched in ${name}.`);
        expect(tool?.description).not.toContain(other);

        const call = await post(app, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'set_watched', arguments: { item_id: itemId, watched: true, dry_run: true } } });
        expect((call.result?.['structuredContent'] as { target?: string }).target).toBe(`${primary}:${itemId}`);
    });
});
