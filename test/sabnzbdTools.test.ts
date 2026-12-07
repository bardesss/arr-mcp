import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import type { KeyedServiceConfig } from '../src/config/schema.ts';
import { SabnzbdAdapter } from '../src/services/sabnzbd.ts';
import { MAX_BODY_BYTES } from '../src/app.ts';
import { MAX_NZB_BASE64, registerSabnzbdTools } from '../src/tools/sabnzbdTools.ts';
import type { ServiceAdapter } from '../src/services/types.ts';
import { PASSKEY, confirmed, toolServer, writeContext } from './helpers/fakeQbittorrent.ts';
import { instancesOf } from './helpers/instances.ts';
import { jsonResponse } from './helpers/serve.ts';

const API_KEY = 'sab-api-key-0123456789';

const config = (over: Record<string, unknown> = {}) =>
    ({ url: 'http://192.0.2.10:8080', api_key: API_KEY, timeout_ms: 10_000, permissions: { safe_write: true, destructive: true }, ...over }) as KeyedServiceConfig;

const SETTINGS: Record<string, unknown> = {
    fail_hopeless_jobs: 1,
    pre_check: 0,
    unwanted_extensions: ['exe'],
    unwanted_extensions_mode: 0,
    action_on_unwanted_extensions: 1,
    cleanup_list: ['nfo'],
    history_retention_option: 'all',
    history_retention_number: 1
};

const SERVER_USER = 'usenet-secret-user';
const SERVER_PASS = 'usenet-secret-password-9876';
const SERVER_NOTES = 'private-billing-note-do-not-leak';

const DEFAULT_SERVERS = [
    {
        name: 'news1.example.test',
        displayname: 'Primary Provider',
        host: 'news.shared.example.test',
        port: 563,
        ssl: 1,
        enable: 1,
        priority: 0,
        connections: 20,
        optional: 0,
        retention: 3000,
        expire_date: '2027-01-15',
        quota: '',
        username: SERVER_USER,
        password: SERVER_PASS,
        notes: SERVER_NOTES,
        extra_secret: 'should-be-dropped'
    },
    {
        name: 'block-backup',
        displayname: 'Block Backup',
        host: 'news.shared.example.test',
        port: 563,
        ssl: true,
        enable: true,
        priority: 10,
        connections: 8,
        optional: true,
        retention: 4000,
        expire_date: '',
        quota: '500G',
        username: `${SERVER_USER}-2`,
        password: `${SERVER_PASS}-2`,
        notes: `${SERVER_NOTES}-2`
    }
];

const DEFAULT_SERVER_STATS = {
    total: 15_000_000_000,
    month: 3_000_000_000,
    week: 1_000_000_000,
    day: 250_000_000,
    servers: {
        // SABnzbd 5.2+ spelling (`articles_failed`).
        'news1.example.test': {
            total: 12_000_000_000,
            month: 2_500_000_000,
            week: 800_000_000,
            day: 200_000_000,
            daily: { '2026-12-07': 200_000_000, '2026-11-01': 1_000_000_000 },
            articles_tried: { '2026-12-07': 1000, '2026-12-02': 500, '2026-11-20': 200, '2025-01-01': 9000 },
            articles_failed: { '2026-12-07': 50, '2026-12-02': 20, '2026-11-20': 10, '2025-01-01': 500 }
        },
        // Pre-5.2 SABnzbd spelling (misnamed `articles_success`, actually failure counts).
        'block-backup': {
            total: 3_000_000_000,
            month: 500_000_000,
            week: 200_000_000,
            day: 50_000_000,
            daily: { '2026-12-07': 50_000_000 },
            articles_tried: { '2026-12-07': 50, '2026-11-20': 10 },
            articles_success: { '2026-12-07': 5, '2026-11-20': 2 }
        }
    }
};

function harness(
    opts: {
        stores?: boolean;
        refuses?: string;
        breaksOn?: string;
        addStatus?: boolean;
        addRefusal?: string;
        extra?: ServiceAdapter[];
        over?: Record<string, unknown>;
        servers?: unknown;
        serversResponse?: () => Response;
        serverStats?: unknown;
        serverStatsResponse?: () => Response;
    } = {}
) {
    const settings = { ...SETTINGS };
    const requests: URL[] = [];
    const addresses: string[] = [];
    const uploads: FormData[] = [];
    const uploadHeaders: Headers[] = [];
    const impl = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        addresses.push(url.href);
        if (init?.body instanceof FormData) uploadHeaders.push(new Headers(init.headers));
        if (typeof init?.body === 'string') for (const [key, value] of new URLSearchParams(init.body)) url.searchParams.set(key, value);
        requests.push(url);
        const section = url.searchParams.get('section') ?? '';
        const keyword = url.searchParams.get('keyword') ?? '';
        if (keyword === opts.breaksOn && url.searchParams.get('mode') === 'set_config') return jsonResponse({ error: 'broken' }, 500);
        switch (url.searchParams.get('mode')) {
            case 'get_cats':
                return jsonResponse({ categories: ['*', 'movies', 'tv'] });
            case 'get_config':
                if (section === 'servers') {
                    if (opts.serversResponse !== undefined) return opts.serversResponse();
                    return jsonResponse({ config: { servers: opts.servers ?? DEFAULT_SERVERS } });
                }
                return jsonResponse({ config: { misc: { [keyword]: settings[keyword] } } });
            case 'server_stats':
                if (opts.serverStatsResponse !== undefined) return opts.serverStatsResponse();
                return jsonResponse(opts.serverStats ?? DEFAULT_SERVER_STATS);
            case 'set_config': {
                const value = url.searchParams.get('value') ?? '';
                if (opts.stores !== false && keyword !== opts.refuses) settings[keyword] = keyword === 'unwanted_extensions' || keyword === 'cleanup_list' ? value.split(',').filter(v => v !== '') : value;
                return jsonResponse({ config: { misc: { [keyword]: settings[keyword] } } });
            }
            case 'addurl':
                if (opts.addRefusal !== undefined) return jsonResponse([{ errorMessage: opts.addRefusal }], 400);
                return jsonResponse({ status: opts.addStatus ?? true, nzo_ids: ['SABnzbd_nzo_1'] });
            case 'addfile':
                uploads.push(init?.body as FormData);
                return jsonResponse({ status: opts.addStatus ?? true, nzo_ids: ['SABnzbd_nzo_2'] });
            default:
                return jsonResponse({ status: false }, 404);
        }
    }) as unknown as typeof fetch;
    const cfg = config(opts.over);
    const { server, call } = toolServer();
    const context = writeContext(instancesOf({ sabnzbd: cfg }));
    const adapters = [new SabnzbdAdapter(cfg, impl), ...(opts.extra ?? [])];
    registerSabnzbdTools(server, context, adapters);
    const sent = (mode: string) => requests.filter(r => r.searchParams.get('mode') === mode);
    /** The tools as another request's server registers them: the same tokens, audit and adapters, a fresh registration. */
    const anotherRequest = () => {
        const other = toolServer();
        registerSabnzbdTools(other.server, { ...context }, adapters);
        return other.call;
    };
    return { call, context, requests, addresses, uploads, uploadHeaders, sent, settings, anotherRequest };
}

const NZB = '<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"></nzb>';
const b64 = (text: string | Buffer) => Buffer.from(text).toString('base64');

describe('add_nzb', () => {
    it('adds from a URL once confirmed, and not before', async () => {
        const h = harness();
        const args = { url: 'https://indexer.example/get/1.nzb', category: 'movies' };
        const preview = await h.call('add_nzb', args);
        expect(preview.structuredContent.applied).toBe(false);
        expect(h.sent('addurl')).toEqual([]);

        const applied = await h.call('add_nzb', { ...args, confirm: preview.structuredContent.confirm_token });
        expect(applied.structuredContent.applied).toBe(true);
        expect(h.sent('addurl')[0]!.searchParams.get('name')).toBe(args.url);
        expect(h.sent('addurl')[0]!.searchParams.get('cat')).toBe('movies');
    });

    it.each([
        ['a plain file', NZB, 'film.nzb'],
        ['a gzipped file', gzipSync(NZB), 'film.nzb.gz']
    ])('uploads %s', async (_why, file, filename) => {
        const h = harness();
        await confirmed(h.call, 'add_nzb', { nzb_base64: b64(file), filename });
        expect((h.uploads[0]!.get('name') as File).name).toBe(filename);
    });

    it('sends the category with an upload, and leaves the multipart boundary to fetch', async () => {
        const h = harness();
        await confirmed(h.call, 'add_nzb', { nzb_base64: b64(NZB), filename: 'film.nzb', category: 'movies' });
        expect(h.sent('addfile')[0]!.searchParams.get('cat')).toBe('movies');
        expect(h.uploadHeaders[0]!.get('content-type')).toBeNull();
    });

    it('keeps the URL out of the address it calls, where access logs would keep it', async () => {
        const h = harness();
        await confirmed(h.call, 'add_nzb', { url: `https://indexer.example/get/1.nzb?apikey=${PASSKEY}` });
        expect(h.sent('addurl')).toHaveLength(1);
        expect(h.addresses.join(' ')).not.toContain(PASSKEY);
    });

    it('accepts a gzipped NZB too large to inflate whole', async () => {
        const padding = Array.from({ length: 40_000 }, (_, i) => `<file subject="${i}"/>`).join('');
        await expect(harness().call('add_nzb', { nzb_base64: b64(gzipSync(`<nzb>${padding}</nzb>`)), filename: 'big.nzb.gz' })).resolves.toBeDefined();
    });

    it('refuses a gzip of something else, however large', async () => {
        const html = `<html>${'x'.repeat(500_000)}</html>`;
        await expect(harness().call('add_nzb', { nzb_base64: b64(gzipSync(html)), filename: 'big.nzb.gz' })).rejects.toThrow(/not an NZB/);
    });

    it('keeps an upload inside what one request can carry', () => {
        expect(MAX_NZB_BASE64 + 64 * 1024).toBeLessThan(MAX_BODY_BYTES);
    });

    it('drops upstream words that repeat the source key, from the error and the audit', async () => {
        const h = harness({ addRefusal: `could not fetch https://indexer.example/get/1.nzb?apikey=${PASSKEY}` });
        const failure = await confirmed(h.call, 'add_nzb', { url: `https://indexer.example/get/1.nzb?apikey=${PASSKEY}` }).catch((err: Error) => err);
        expect(String(failure)).toContain('did not add');
        expect(String(failure)).not.toContain(PASSKEY);
        expect(JSON.stringify(h.context.audit.recent())).not.toContain(PASSKEY);
    });

    it('binds the token to the name of an uploaded file', async () => {
        const h = harness();
        const preview = await h.call('add_nzb', { nzb_base64: b64(NZB), filename: 'first.nzb' });
        const renamed = await h.call('add_nzb', { nzb_base64: b64(NZB), filename: 'other.nzb', confirm: preview.structuredContent.confirm_token });
        expect(renamed.structuredContent.applied).toBe(false);
        expect(h.uploads).toEqual([]);
    });

    it('never repeats a URL that carries a key', async () => {
        const h = harness();
        const url = `https://indexer.example/get/1.nzb?apikey=${PASSKEY}`;
        const preview = await h.call('add_nzb', { url });
        const applied = await h.call('add_nzb', { url, confirm: preview.structuredContent.confirm_token });
        expect(JSON.stringify([preview, applied, h.context.audit.recent()])).not.toContain(PASSKEY);
    });

    it('binds the token to the exact source', async () => {
        const h = harness();
        const preview = await h.call('add_nzb', { url: 'https://indexer.example/a.nzb' });
        const swapped = await h.call('add_nzb', { url: 'https://indexer.example/b.nzb', confirm: preview.structuredContent.confirm_token });
        expect(swapped.structuredContent.applied).toBe(false);
        expect(h.sent('addurl')).toEqual([]);
    });

    it('warns when an *arr watches the category', async () => {
        const radarr = {
            id: 'radarr',
            type: 'radarr',
            getDownloadClients: () => Promise.resolve([{ name: 'sab', implementation: 'Sabnzbd', enabled: true, categories: ['movies'] }])
        } as unknown as ServiceAdapter;
        const preview = await harness({ extra: [radarr] }).call('add_nzb', { url: 'https://indexer.example/a.nzb', category: 'movies' });
        expect(preview.structuredContent.effects[0]).toContain('radarr watches category "movies"');
    });

    it.each([
        ['both sources', { url: 'https://a.example/x.nzb', nzb_base64: b64(NZB) }, /^sabnzbd invalid request: pass exactly one/],
        ['no source', {}, /^sabnzbd invalid request: pass exactly one/],
        ['a file that is not an NZB', { nzb_base64: b64('<html></html>') }, /^sabnzbd invalid request: that file is not an NZB/],
        ['a gzip that is not an NZB', { nzb_base64: b64(gzipSync('<html></html>')) }, /^sabnzbd invalid request: that file is not an NZB/],
        ['a file name with a path', { nzb_base64: b64(NZB), filename: '../../etc/x.nzb' }, /^sabnzbd invalid request: `filename` must be a plain file name/],
        ['text that is not base64', { nzb_base64: 'not base64!' }, /^sabnzbd invalid request: `nzb_base64` is not valid base64/],
        ['another scheme', { url: 'file:///etc/passwd' }, /^sabnzbd invalid request: only http and https/],
        // The one refusal here whose target really is missing.
        ['a category that does not exist', { url: 'https://a.example/x.nzb', category: 'nope' }, /^sabnzbd not found: sabnzbd has no such category/]
    ])('refuses %s, with a prefix that says why', async (_why, args, message) => {
        await expect(harness().call('add_nzb', args)).rejects.toThrow(message);
    });

    it('reports a refusal from SABnzbd as a failure', async () => {
        const h = harness({ addStatus: false });
        await expect(confirmed(h.call, 'add_nzb', { url: 'https://indexer.example/a.nzb' })).rejects.toThrow(/did not add/);
    });
});

describe('get_client_settings', () => {
    it('reads allowlisted misc settings (including pre_check), allowlisted server config, and compact stats without leaking secrets', async () => {
        vi.useFakeTimers();
        try {
            vi.setSystemTime(new Date('2026-12-07T12:00:00Z'));
            const h = harness();
            const result = await h.call('get_client_settings', {});
            const sc = result.structuredContent as unknown as {
                settings: unknown;
                servers: Record<string, unknown>[];
            };
            expect(sc.settings).toEqual({
                fail_hopeless_jobs: true,
                pre_check: false,
                unwanted_extensions: ['exe'],
                unwanted_extensions_mode: 'blacklist',
                action_on_unwanted_extensions: 'pause',
                cleanup_list: ['nfo'],
                history_retention_option: 'all',
                history_retention_number: 1
            });

            // Two servers share the same host, yet each joins its own stats by raw server name.
            expect(sc.servers).toHaveLength(2);
            expect(sc.servers[0]).toEqual({
                name: '<<untrusted:sabnzbd.server.name>>news1.example.test<</>>',
                displayname: '<<untrusted:sabnzbd.server.displayname>>Primary Provider<</>>',
                host: 'news.shared.example.test',
                port: 563,
                ssl: true,
                enable: true,
                priority: 0,
                connections: 20,
                optional: false,
                retention: 3000,
                expire_date: '2027-01-15',
                quota: null,
                stats: {
                    total: 12_000_000_000,
                    month: 2_500_000_000,
                    week: 800_000_000,
                    day: 200_000_000,
                    articles_tried: { total: 10_700, last_30_days: 1_700, last_7_days: 1_500 },
                    articles_success: { total: 10_120, last_30_days: 1_620, last_7_days: 1_430 },
                    articles_failed: { total: 580, last_30_days: 80, last_7_days: 70 }
                }
            });
            expect(sc.servers[1]).toEqual({
                name: '<<untrusted:sabnzbd.server.name>>block-backup<</>>',
                displayname: '<<untrusted:sabnzbd.server.displayname>>Block Backup<</>>',
                host: 'news.shared.example.test',
                port: 563,
                ssl: true,
                enable: true,
                priority: 10,
                connections: 8,
                optional: true,
                retention: 4000,
                expire_date: null,
                quota: '500G',
                stats: {
                    total: 3_000_000_000,
                    month: 500_000_000,
                    week: 200_000_000,
                    day: 50_000_000,
                    articles_tried: { total: 60, last_30_days: 60, last_7_days: 50 },
                    articles_success: { total: 53, last_30_days: 53, last_7_days: 45 },
                    articles_failed: { total: 7, last_30_days: 7, last_7_days: 5 }
                }
            });

            // Secrets, notes, extra fields, and raw daily maps must never survive.
            const serialized = JSON.stringify(result);
            expect(serialized).not.toContain(SERVER_USER);
            expect(serialized).not.toContain(SERVER_PASS);
            expect(serialized).not.toContain(SERVER_NOTES);
            expect(serialized).not.toContain('should-be-dropped');
            expect(serialized).not.toContain('"daily"');
            expect(serialized).not.toContain('2026-12-02');
            expect(serialized).not.toContain(API_KEY);
            expect(result.content[0]?.text).toContain('Primary Provider');
            expect(result.content[0]?.text).toContain('priority 10');
            expect(result.content[0]?.text).toContain('quota 500G');
        } finally {
            vi.useRealTimers();
        }
    });

    it('asks only for allowlisted misc keywords one at a time, plus section=servers and server_stats', async () => {
        const h = harness();
        await h.call('get_client_settings', {});
        const miscCalls = h.sent('get_config').filter(r => r.searchParams.get('section') === 'misc');
        const serverCalls = h.sent('get_config').filter(r => r.searchParams.get('section') === 'servers');
        expect(miscCalls.map(r => r.searchParams.get('keyword')).sort()).toEqual(Object.keys(SETTINGS).sort());
        expect(serverCalls).toHaveLength(1);
        expect(serverCalls[0]!.searchParams.get('keyword')).toBeNull();
        expect(h.sent('get_config')).toHaveLength(Object.keys(SETTINGS).length + 1);
        expect(h.sent('server_stats')).toHaveLength(1);
    });

    it('aggregates the recorded multi-year server-stats fixture into compact counters without raw daily maps', async () => {
        vi.useFakeTimers();
        try {
            vi.setSystemTime(new Date('2026-08-05T12:00:00Z'));
            const fixtureStats = JSON.parse(
                readFileSync(join(import.meta.dirname, 'fixtures/sabnzbd/server-stats.json'), 'utf8')
            ) as unknown;
            const h = harness({
                servers: [
                    { name: 'news1.example.test', displayname: 'News 1', host: 'news1.example.test', port: 563, ssl: 1, enable: 1, priority: 0, connections: 20, optional: 0, retention: 0, expire_date: '', quota: '' },
                    { name: 'news2.example.test', displayname: 'News 2', host: 'news2.example.test', port: 563, ssl: 1, enable: 1, priority: 1, connections: 10, optional: 1, retention: 0, expire_date: '', quota: '' }
                ],
                serverStats: fixtureStats
            });
            const result = await h.call('get_client_settings', {});
            const sc = result.structuredContent as unknown as {
                servers: {
                    stats?: {
                        total: number;
                        articles_tried?: { total: number; last_30_days: number; last_7_days: number };
                        articles_success?: { total: number; last_30_days: number; last_7_days: number };
                        articles_failed?: { total: number; last_30_days: number; last_7_days: number };
                    };
                }[];
            };
            // Pre-5.2 SABnzbd fixture reports failed counts under `articles_success`;
            // successes are derived as tried - failed.
            expect(sc.servers[0]?.stats?.total).toBe(70_990_898_739_451);
            expect(sc.servers[0]?.stats?.articles_tried?.total).toBe(92_028_717);
            expect(sc.servers[0]?.stats?.articles_failed?.total).toBe(5_688_554);
            expect(sc.servers[0]?.stats?.articles_success?.total).toBe(86_340_163);
            expect(sc.servers[0]?.stats?.articles_tried?.last_7_days).toBeGreaterThan(0);
            expect(sc.servers[0]?.stats?.articles_tried?.last_30_days).toBeGreaterThanOrEqual(
                sc.servers[0]?.stats?.articles_tried?.last_7_days ?? 0
            );
            expect(sc.servers[1]?.stats?.articles_tried?.total).toBe(11_670_762);
            expect(sc.servers[1]?.stats?.articles_failed?.total).toBe(4_606_340);
            expect(sc.servers[1]?.stats?.articles_success?.total).toBe(7_064_422);
            // Compact: the 342 KB multi-year fixture compresses to a couple KB.
            expect(JSON.stringify(result).length).toBeLessThan(4_000);
            expect(JSON.stringify(result)).not.toContain('2020-07-09');
        } finally {
            vi.useRealTimers();
        }
    });

    it('keeps recent article windows to exactly 7 and 30 calendar dates across all providers on one east-of-UTC instance', async () => {
        vi.useFakeTimers();
        try {
            vi.setSystemTime(new Date('2026-12-07T23:00:00Z'));
            // Host is already on 2026-12-08 locally: primary logged 2026-12-08 while backup only has
            // older history. Both providers must share the Dec 2..Dec 8 (7d) and Nov 9..Dec 8 (30d) windows.
            const h = harness({
                servers: [
                    { name: 'east', displayname: 'east', host: 'news.example.test', port: 563, ssl: 1, enable: 1, priority: 0, connections: 8, optional: 0, retention: 0, expire_date: '', quota: '' },
                    { name: 'east-backup', displayname: 'East Backup', host: 'news2.example.test', port: 563, ssl: 1, enable: 0, priority: 10, connections: 4, optional: 1, retention: 0, expire_date: '', quota: '' }
                ],
                serverStats: {
                    servers: {
                        east: {
                            total: 1000,
                            month: 100,
                            week: 50,
                            day: 10,
                            articles_tried: {
                                '2026-12-08': 10,
                                '2026-12-02': 20,
                                '2026-12-01': 100,
                                '2026-11-09': 30,
                                '2026-11-08': 200
                            },
                            articles_failed: {
                                '2026-12-08': 1,
                                '2026-12-02': 2,
                                '2026-12-01': 10,
                                '2026-11-09': 3,
                                '2026-11-08': 20
                            }
                        },
                        'east-backup': {
                            total: 500,
                            month: 50,
                            week: 0,
                            day: 0,
                            articles_tried: {
                                '2026-12-02': 15,
                                '2026-12-01': 40,
                                '2026-11-09': 5,
                                '2026-11-08': 80
                            },
                            articles_failed: {
                                '2026-12-02': 3,
                                '2026-12-01': 4,
                                '2026-11-09': 1,
                                '2026-11-08': 8
                            }
                        }
                    }
                }
            });
            const result = await h.call('get_client_settings', {});
            const servers = (result.structuredContent as unknown as { servers: { stats?: { articles_tried?: unknown; articles_failed?: unknown; articles_success?: unknown } }[] }).servers;
            expect(servers[0]!.stats?.articles_tried).toEqual({ total: 360, last_30_days: 160, last_7_days: 30 });
            expect(servers[0]!.stats?.articles_failed).toEqual({ total: 36, last_30_days: 16, last_7_days: 3 });
            expect(servers[0]!.stats?.articles_success).toEqual({ total: 324, last_30_days: 144, last_7_days: 27 });
            // Backup without a Dec 8 entry uses the same instance anchor and excludes Dec 1 from 7d and Nov 8 from 30d.
            expect(servers[1]!.stats?.articles_tried).toEqual({ total: 140, last_30_days: 60, last_7_days: 15 });
            expect(servers[1]!.stats?.articles_failed).toEqual({ total: 16, last_30_days: 8, last_7_days: 3 });
            expect(servers[1]!.stats?.articles_success).toEqual({ total: 124, last_30_days: 52, last_7_days: 12 });
            // `displayname === name` must not print a redundant `(name ...)` suffix for `east`,
            // while `east-backup` has a distinct displayname so it prints `(name ...)`.
            const lines = (result.content[0]?.text ?? '').split('\n');
            const eastLine = lines.find(l => l.includes('east>>') || l.includes('>east<'));
            const backupLine = lines.find(l => l.includes('East Backup'));
            expect(eastLine).not.toContain('(name ');
            expect(backupLine).toContain('(name <<untrusted:sabnzbd.server.name>>east-backup<</>>)');
        } finally {
            vi.useRealTimers();
        }
    });

    it('anchors west-of-UTC instances on yesterday UTC just after midnight so the 7th local day is not dropped', async () => {
        vi.useFakeTimers();
        try {
            vi.setSystemTime(new Date('2026-12-08T02:00:00Z'));
            // Host is in UTC-5 (still 2026-12-07 21:00 locally): no 2026-12-08 bin exists yet,
            // so the 7-day window anchors on 2026-12-07 and keeps Dec 1..Dec 7 (excluding Nov 30).
            const h = harness({
                servers: [
                    { name: 'west', displayname: 'West', host: '2001:db8::1', port: 563, ssl: 1, enable: 1, priority: 0, connections: 8, optional: 0, retention: 0, expire_date: '', quota: '' }
                ],
                serverStats: {
                    servers: {
                        west: {
                            total: 1000,
                            month: 100,
                            week: 50,
                            day: 10,
                            daily: { '2026-12-07': 10 },
                            articles_tried: { '2026-12-07': 10, '2026-12-01': 20, '2026-11-30': 100 },
                            articles_failed: { '2026-12-07': 1, '2026-12-01': 2, '2026-11-30': 10 }
                        }
                    }
                }
            });
            const result = await h.call('get_client_settings', {});
            const server = (result.structuredContent as unknown as { servers: { stats?: { articles_tried?: unknown; articles_failed?: unknown; articles_success?: unknown } }[] }).servers[0]!;
            expect(server.stats?.articles_tried).toEqual({ total: 130, last_30_days: 130, last_7_days: 30 });
            expect(server.stats?.articles_failed).toEqual({ total: 13, last_30_days: 13, last_7_days: 3 });
            expect(server.stats?.articles_success).toEqual({ total: 117, last_30_days: 117, last_7_days: 27 });
            // Bare IPv6 literals are bracketed when rendered with `:port`.
            expect(result.content[0]?.text).toContain('[2001:db8::1]:563');
        } finally {
            vi.useRealTimers();
        }
    });

    it('does not let a disabled provider pull the recent window anchor away from enabled servers or UTC today', async () => {
        vi.useFakeTimers();
        try {
            vi.setSystemTime(new Date('2026-12-08T12:00:00Z'));
            // Disabled-only provider with Dec 7 + Dec 1 bins falls back to UTC today (Dec 8),
            // so 7d covers Dec 2..Dec 8 (10 attempts, excluding Dec 1) while still reporting disabled stats.
            const disabledOnly = harness({
                servers: [
                    { name: 'disabled-only', displayname: 'Disabled Backup', host: 'news.example.test', port: 563, ssl: 1, enable: 0, priority: 10, connections: 4, optional: 1, retention: 0, expire_date: '', quota: '' }
                ],
                serverStats: {
                    servers: {
                        'disabled-only': {
                            total: 1000,
                            month: 100,
                            week: 50,
                            day: 0,
                            daily: { '2026-12-07': 10 },
                            articles_tried: { '2026-12-07': 10, '2026-12-01': 20 },
                            articles_failed: { '2026-12-07': 1, '2026-12-01': 2 }
                        }
                    }
                }
            });
            const disabledRes = await disabledOnly.call('get_client_settings', {});
            const onlyServer = (disabledRes.structuredContent as unknown as { servers: { stats?: { articles_tried?: unknown } }[] }).servers[0]!;
            expect(onlyServer.stats?.articles_tried).toEqual({ total: 30, last_30_days: 30, last_7_days: 10 });

            // With an enabled provider on Dec 8 and a disabled provider holding a stale tomorrow bin (Dec 9),
            // the disabled provider must not shift the window forward to Dec 9.
            const mixed = harness({
                servers: [
                    { name: 'active', displayname: 'Active', host: 'news1.example.test', port: 563, ssl: 1, enable: 1, priority: 0, connections: 8, optional: 0, retention: 0, expire_date: '', quota: '' },
                    { name: 'disabled-future', displayname: 'Disabled', host: 'news2.example.test', port: 563, ssl: 1, enable: 0, priority: 10, connections: 4, optional: 1, retention: 0, expire_date: '', quota: '' }
                ],
                serverStats: {
                    servers: {
                        active: {
                            total: 1000,
                            month: 100,
                            week: 50,
                            day: 10,
                            daily: { '2026-12-08': 10 },
                            articles_tried: { '2026-12-08': 10, '2026-12-02': 20 },
                            articles_failed: { '2026-12-08': 0, '2026-12-02': 0 }
                        },
                        'disabled-future': {
                            total: 500,
                            month: 50,
                            week: 20,
                            day: 0,
                            daily: { '2026-12-09': 1 },
                            articles_tried: { '2026-12-09': 1, '2026-12-02': 5 },
                            articles_failed: { '2026-12-09': 0, '2026-12-02': 0 }
                        }
                    }
                }
            });
            const mixedRes = await mixed.call('get_client_settings', {});
            const activeServer = (mixedRes.structuredContent as unknown as { servers: { stats?: { articles_tried?: unknown } }[] }).servers[0]!;
            expect(activeServer.stats?.articles_tried).toEqual({ total: 30, last_30_days: 30, last_7_days: 30 });
        } finally {
            vi.useRealTimers();
        }
    });

    it('handles a fresh SABnzbd with no servers section ({"config": {}}) or an empty servers list', async () => {
        for (const payload of [{ config: {} }, { config: { servers: [] } }]) {
            const h = harness({ serversResponse: () => jsonResponse(payload) });
            const result = await h.call('get_client_settings', {});
            const sc = result.structuredContent as unknown as { settings: { pre_check: boolean }; servers: unknown[] };
            expect(sc.settings.pre_check).toBe(false);
            expect(sc.servers).toEqual([]);
            expect(result.content[0]?.text).toContain('Servers: none');
        }
    });

    it('joins server_stats by the exact untrimmed server name and keeps distinct names distinct in output', async () => {
        const h = harness({
            servers: [
                { name: 'Server 1', displayname: 'Server One', host: 'news.example.test', port: 563, ssl: 1, enable: 1, priority: 0, connections: 4, optional: 0, retention: 0, expire_date: '', quota: '' },
                { name: ' Server 1 ', displayname: 'Server One Spaced', host: 'news.example.test', port: 563, ssl: 1, enable: 1, priority: 1, connections: 4, optional: 1, retention: 0, expire_date: '', quota: '' }
            ],
            serverStats: {
                servers: {
                    'Server 1': { total: 111, month: 11, week: 1, day: 1 },
                    ' Server 1 ': { total: 222, month: 22, week: 2, day: 2 }
                }
            }
        });
        const result = await h.call('get_client_settings', {});
        const sc = result.structuredContent as unknown as { servers: { name: string; stats?: { total: number } }[] };
        expect(sc.servers[0]?.name).toBe('<<untrusted:sabnzbd.server.name>>Server 1<</>>');
        expect(sc.servers[1]?.name).toBe('<<untrusted:sabnzbd.server.name>> Server 1 <</>>');
        expect(sc.servers[0]?.stats?.total).toBe(111);
        expect(sc.servers[1]?.stats?.total).toBe(222);
    });

    it('accepts object-shaped config.servers and degrades gracefully when server_stats fails', async () => {
        const h = harness({
            servers: {
                'primary-usenet': {
                    displayname: 'Primary',
                    host: 'news1.example.test',
                    port: '563',
                    ssl: 1,
                    enable: 1,
                    priority: 0,
                    connections: 12,
                    optional: 0,
                    retention: 1500,
                    expire_date: '',
                    quota: '',
                    username: SERVER_USER,
                    password: SERVER_PASS
                }
            },
            serverStatsResponse: () => jsonResponse({ status: false, error: 'unavailable' }, 500)
        });
        const result = await h.call('get_client_settings', {});
        const sc = result.structuredContent as unknown as {
            servers: { name: string; port: number; stats?: unknown }[];
            degraded?: string[];
        };
        expect(sc.servers).toHaveLength(1);
        expect(sc.servers[0]?.name).toBe('<<untrusted:sabnzbd.server.name>>primary-usenet<</>>');
        expect(sc.servers[0]?.port).toBe(563);
        expect(sc.servers[0]?.stats).toBeUndefined();
        expect(sc.degraded).toEqual(['server_stats']);
        expect(result.content[0]?.text).toContain('server stats could not be read');
        expect(JSON.stringify(result)).not.toContain(SERVER_PASS);
    });

    it('validates and strips misconfigured host, name, and displayname credentials, avoids double ports, and rejects non-numeric coercions', async () => {
        const h = harness({
            servers: [
                {
                    name: `https://user:${SERVER_PASS}@news.example.test/path?apikey=${PASSKEY}`,
                    displayname: 'Provider <script>alert(1)</script>',
                    host: `user:pa/ss word ${SERVER_PASS}@news.example.test`,
                    port: false,
                    ssl: 1,
                    enable: 1,
                    priority: '   ',
                    connections: [],
                    optional: 0,
                    retention: true,
                    expire_date: `never https://billing.example.test/?token=${PASSKEY}`,
                    quota: `unlimited https://billing.example.test/?apikey=${PASSKEY}`
                },
                {
                    name: `user:${SERVER_PASS}@news.example.test:563`,
                    displayname: `user:${SERVER_PASS}@news.example.test:563`,
                    host: `nntps://user:${SERVER_PASS}@news.example.test:563`,
                    port: 563,
                    ssl: 1,
                    enable: 1,
                    priority: 1,
                    connections: 4,
                    optional: 0,
                    retention: 0,
                    expire_date: '',
                    quota: '500\nGB'
                },
                {
                    name: `user%3A${SERVER_PASS}%40news.example.test`,
                    displayname: `user%3A${SERVER_PASS}%40news.example.test`,
                    host: `user%3A${SERVER_PASS}%40news.example.test`,
                    port: 563,
                    ssl: 1,
                    enable: 1,
                    priority: 2,
                    connections: 4,
                    optional: 0,
                    retention: 0,
                    expire_date: '',
                    quota: ''
                },
                {
                    name: 'bad-host-path-at',
                    displayname: 'Bad Host Path At',
                    host: 'evil.example/dir/@news.example.test',
                    port: 563,
                    ssl: 1,
                    enable: 1,
                    priority: 3,
                    connections: 4,
                    optional: 0,
                    retention: 0,
                    expire_date: '',
                    quota: ''
                },
                {
                    name: 'bad-host-query-at',
                    displayname: 'Bad Host Query At',
                    host: `evil.example/path?apikey=${PASSKEY}&email=a@news.example.test`,
                    port: 563,
                    ssl: 1,
                    enable: 1,
                    priority: 4,
                    connections: 4,
                    optional: 0,
                    retention: 0,
                    expire_date: '',
                    quota: ''
                },
                {
                    name: 'trailing-dot',
                    displayname: 'News @ EU',
                    host: 'news.example.test.',
                    port: 563,
                    ssl: 1,
                    enable: 1,
                    priority: 5,
                    connections: 4,
                    optional: 0,
                    retention: 0,
                    expire_date: '',
                    quota: ''
                },
                {
                    name: 'Provider@Home',
                    displayname: `My server user:my p@ss ${SERVER_PASS}@news.example.test (EU)`,
                    host: 'nntps://news.example.test/foo/..',
                    port: 563,
                    ssl: 1,
                    enable: 1,
                    priority: 6,
                    connections: 4,
                    optional: 0,
                    retention: 0,
                    expire_date: '',
                    quota: ''
                },
                {
                    name: `user%3Apass%2F${SERVER_PASS}%2B1%40news.example.test`,
                    displayname: `user:${SERVER_PASS}%40news.example.test`,
                    host: 'nntps://news.example.test?',
                    port: 563,
                    ssl: 1,
                    enable: 1,
                    priority: 7,
                    connections: 4,
                    optional: 0,
                    retention: 0,
                    expire_date: '',
                    quota: ''
                },
                {
                    name: `user%3A${SERVER_PASS}@news.example.test (US)`,
                    displayname: 'News@EU',
                    host: 'nntps://news.example.test/',
                    port: 563,
                    ssl: 1,
                    enable: 1,
                    priority: 8,
                    connections: 4,
                    optional: 0,
                    retention: 0,
                    expire_date: '',
                    quota: ''
                },
                {
                    name: `:${SERVER_PASS}@news.example.test`,
                    displayname: `%3A${SERVER_PASS}%40news.example.test`,
                    host: 'https://other.example.test\\path@news.example.test',
                    port: 563,
                    ssl: 1,
                    enable: 1,
                    priority: 9,
                    connections: 4,
                    optional: 0,
                    retention: 0,
                    expire_date: `user:${SERVER_PASS}@news.example.test`,
                    quota: `user:${SERVER_PASS}@news.example.test`
                },
                {
                    name: `nntps://user:my ${SERVER_PASS}@news.example.test`,
                    displayname: `user:my pass:${SERVER_PASS}@news.example.test`,
                    host: 'news.example.test',
                    port: 563,
                    ssl: 1,
                    enable: 1,
                    priority: 10,
                    connections: 4,
                    optional: 0,
                    retention: 0,
                    expire_date: '2027-02-30',
                    quota: -5
                },
                {
                    name: `"user:my ${SERVER_PASS}@news.example.test" and <user2:my ${SERVER_PASS}@news2.example.test>`,
                    displayname: `Failed at 12:30 from Backup@news.example.test; user:my ${SERVER_PASS}@localhost (EU); user:my ${SERVER_PASS}@[2001:db8::1]:563`,
                    host: 'news.example.test',
                    port: 563,
                    ssl: 1,
                    enable: 1,
                    priority: 11,
                    connections: 4,
                    optional: 0,
                    retention: 0,
                    expire_date: '0001-01-01',
                    quota: '1i'
                },
                {
                    name: `https://user1:part@word ${SERVER_PASS}@indexer.example.test/api?apikey=${PASSKEY}`,
                    displayname: `http://news1.example.test:563 https://user:my ${SERVER_PASS}@indexer.example.test/api?apikey=${PASSKEY}`,
                    host: 'news.example.test',
                    port: 563,
                    ssl: 1,
                    enable: 1,
                    priority: 12,
                    connections: 4,
                    optional: 0,
                    retention: 0,
                    expire_date: '',
                    quota: '500iB'
                },
                {
                    name: `{user:my ${SERVER_PASS}@news.example.test} and \`user2:my ${SERVER_PASS}@news2.example.test:563.\` and user:my ${SERVER_PASS} @news3.example.test`,
                    displayname: `Error from user:my ${SERVER_PASS}@news.example.test: refused; user:p@${SERVER_PASS} foo:bar tail@news2.example.test; Aborted - https://sabnzbd.org/not-complete reported by Backup@news3.example.test`,
                    host: 'news.example.test',
                    port: 563,
                    ssl: 1,
                    enable: 1,
                    priority: 13,
                    connections: 4,
                    optional: 0,
                    retention: 0,
                    expire_date: '',
                    quota: '500 GiB'
                },
                {
                    name: `https://user:p@word.example.test ${SERVER_PASS}@news.example.test/api?apikey=${PASSKEY}`,
                    displayname: `https://user:1234/my ${SERVER_PASS}@indexer.example.test/api?apikey=${PASSKEY} and https://my user:${SERVER_PASS}@indexer2.example.test/api?apikey=${PASSKEY}`,
                    host: 'news.example.test',
                    port: 563,
                    ssl: 1,
                    enable: 1,
                    priority: 14,
                    connections: 4,
                    optional: 0,
                    retention: 0,
                    expire_date: '',
                    quota: ''
                },
                {
                    name: `a@news.example.test,user2:another ${SERVER_PASS}@news2.example.test;user3:third ${SERVER_PASS}@news3.example.test`,
                    displayname: `http://news1.example.test:563 reported by Backup@news2.example.test; user:a://b ${SERVER_PASS}@news3.example.test; user:pass@ ${SERVER_PASS} a:tail@news4.example.test`,
                    host: 'news.example.test',
                    port: 563,
                    ssl: 1,
                    enable: 1,
                    priority: 15,
                    connections: 4,
                    optional: 0,
                    retention: 0,
                    expire_date: '',
                    quota: ''
                },
                {
                    name: 'angle-label',
                    displayname: `${'<'.repeat(800)}😀`,
                    host: 'news.example.test',
                    port: 563,
                    ssl: 1,
                    enable: 1,
                    priority: 16,
                    connections: 4,
                    optional: 0,
                    retention: 0,
                    expire_date: '',
                    quota: ''
                }
            ]
        });
        const result = await h.call('get_client_settings', {});
        const serialized = JSON.stringify(result);
        expect(serialized).not.toContain(SERVER_PASS);
        expect(serialized).not.toContain(PASSKEY);
        expect(serialized).not.toContain('pa/ss');
        const servers = (result.structuredContent as unknown as { servers: Record<string, unknown>[] }).servers;
        expect(servers[0]!.host).toBe('news.example.test');
        expect(servers[0]!.port).toBeNull();
        expect(servers[0]!.priority).toBeNull();
        expect(servers[0]!.connections).toBeNull();
        expect(servers[0]!.retention).toBeNull();
        // Malformed expire_date and quota values outside ISO date / plain quota return null.
        expect(servers[0]!.expire_date).toBeNull();
        expect(servers[0]!.quota).toBeNull();
        // Scheme+authority host extracts host:port and text output does not double-append `:563`.
        expect(servers[1]!.host).toBe('news.example.test:563');
        expect(servers[1]!.name).toBe('<<untrusted:sabnzbd.server.name>>news.example.test:563<</>>');
        expect(servers[1]!.displayname).toBe('<<untrusted:sabnzbd.server.displayname>>news.example.test:563<</>>');
        expect(result.content[0]?.text).not.toContain('news.example.test:563:563');
        expect(servers[1]!.quota).toBeNull();
        // Unparseable or path/query-bearing hosts return null instead of echoing fragments.
        expect(servers[2]!.host).toBeNull();
        expect(servers[3]!.host).toBeNull();
        expect(servers[4]!.host).toBeNull();
        // Trailing-dot DNS hostname and ordinary displaynames containing `@` stay intact.
        expect(servers[5]!.host).toBe('news.example.test.');
        expect(servers[5]!.displayname).toBe('<<untrusted:sabnzbd.server.displayname>>News @ EU<</>>');
        // Ordinary compact `Provider@Home` / `News@EU` labels survive, while embedded credentials are stripped.
        expect(servers[6]!.name).toBe('<<untrusted:sabnzbd.server.name>>Provider@Home<</>>');
        expect(servers[6]!.displayname).toBe('<<untrusted:sabnzbd.server.displayname>>My server news.example.test (EU)<</>>');
        expect(servers[6]!.host).toBeNull();
        expect(servers[7]!.name).toBe('<<untrusted:sabnzbd.server.name>>news.example.test<</>>');
        expect(servers[7]!.displayname).toBe('<<untrusted:sabnzbd.server.displayname>>news.example.test<</>>');
        expect(servers[7]!.host).toBeNull();
        expect(servers[8]!.name).toBe('<<untrusted:sabnzbd.server.name>>news.example.test (US)<</>>');
        expect(servers[8]!.displayname).toBe('<<untrusted:sabnzbd.server.displayname>>News@EU<</>>');
        expect(servers[8]!.host).toBe('news.example.test');
        // Empty-username credentials are stripped, backslash path hosts return null, and credential-bearing quota/expire_date return null.
        expect(servers[9]!.name).toBe('<<untrusted:sabnzbd.server.name>>news.example.test<</>>');
        expect(servers[9]!.displayname).toBe('<<untrusted:sabnzbd.server.displayname>>news.example.test<</>>');
        expect(servers[9]!.host).toBeNull();
        expect(servers[9]!.expire_date).toBeNull();
        expect(servers[9]!.quota).toBeNull();
        // Scheme-prefixed spaced password, multi-colon spaced password, invalid calendar date, and negative quota.
        expect(servers[10]!.displayname).toBe('<<untrusted:sabnzbd.server.displayname>>news.example.test<</>>');
        expect(servers[10]!.expire_date).toBeNull();
        expect(servers[10]!.quota).toBeNull();
        // Multiple wrapped credentials on one line, clock timestamp preserved, localhost (EU), and bracketed IPv6 with spaces.
        expect(servers[11]!.name).toBe('<<untrusted:sabnzbd.server.name>>"news.example.test" and \\u003cnews2.example.test\\u003e<</>>');
        expect(servers[11]!.displayname).toBe(
            '<<untrusted:sabnzbd.server.displayname>>Failed at 12:30 from Backup@news.example.test; localhost (EU); [2001:db8::1]:563<</>>'
        );
        // Years 0001-0099 validate without Date.UTC remapping; incomplete quota units like `1i` / `500iB` return null.
        expect(servers[11]!.expire_date).toBe('0001-01-01');
        expect(servers[11]!.quota).toBeNull();
        expect(servers[12]!.quota).toBeNull();
        // Spaced URL userinfo with internal `@` and second URL after `host:port` both scrub secrets and API keys.
        expect(String(servers[12]!.name)).not.toContain('word');
        expect(String(servers[12]!.displayname)).toContain('http://news1.example.test:563');
        // Braces, backticks, space before `@`, trailing `:`/`.`, intermediate colon after `user:p@ss`, and kept sabnzbd.org URL.
        expect(servers[13]!.name).toBe(
            '<<untrusted:sabnzbd.server.name>>{news.example.test} and `news2.example.test:563.` and news3.example.test<</>>'
        );
        expect(servers[13]!.displayname).toBe(
            '<<untrusted:sabnzbd.server.displayname>>Error from news.example.test: refused; news2.example.test; Aborted - https://sabnzbd.org/... reported by Backup@news3.example.test<</>>'
        );
        expect(servers[13]!.quota).toBe('500 GiB');
        // Dotted host inside spaced URL password, single-label numeric `user:1234/my`, and spaced username before `:`.
        expect(String(servers[14]!.name)).not.toContain('word.example.test');
        expect(String(servers[14]!.displayname)).not.toContain('1234/my');
        // Comma/semicolon-joined credentials without spaces, benign bare `http://host:port`, `user:a://b`, and empty-host `user:pass@`.
        expect(servers[15]!.name).toBe(
            '<<untrusted:sabnzbd.server.name>>a@news.example.test,news2.example.test;news3.example.test<</>>'
        );
        expect(servers[15]!.displayname).toBe(
            '<<untrusted:sabnzbd.server.displayname>>http://news1.example.test:563 reported by Backup@news2.example.test; news3.example.test; news4.example.test<</>>'
        );
        // `<`-heavy server displayname truncates without splitting `\u003c`.
        expect(String(servers[16]!.displayname)).not.toMatch(/\\(?:u0{0,2}3?)?…\[truncated\]<<\/>>$/);
    });

    it('scrubs repeated ordinary `@` labels and trailing-punctuation runs in linear time without quadratic slowdown', async () => {
        const manyOrdinaryLabels = Array.from({ length: 6_000 }, () => 'a@1.1').join(' ');
        const punctStorm = `a@b ${','.repeat(12_000)}z@news.example.test ${'.'.repeat(12_000)}x`;
        const h = harness({
            servers: [
                {
                    name: manyOrdinaryLabels,
                    displayname: punctStorm,
                    host: 'news.example.test',
                    port: 563,
                    ssl: 1,
                    enable: 1,
                    priority: 0,
                    connections: 4,
                    optional: 0,
                    retention: 0,
                    expire_date: '',
                    quota: ''
                }
            ]
        });
        const started = performance.now();
        const result = await h.call('get_client_settings', {});
        const elapsedMs = performance.now() - started;
        expect(elapsedMs).toBeLessThan(1_000);
        const servers = (result.structuredContent as unknown as { servers: Record<string, unknown>[] }).servers;
        expect(String(servers[0]!.name)).toContain('a@1.1 a@1.1');
    });

    it.each([
        ['HTTP 400 validation body', () => jsonResponse([{ errorMessage: `password=${SERVER_PASS}` }], 400)],
        ['HTTP 500 body', () => new Response(`{"password":"${SERVER_PASS}"}`, { status: 500 })],
        ['malformed JSON body', () => new Response(`{"password":"${SERVER_PASS}"`, { status: 200, headers: { 'content-type': 'application/json' } })],
        ['status: false refusal body', () => jsonResponse({ status: false, error: `denied for ${SERVER_USER}:${SERVER_PASS}` })]
    ])('drops upstream error body text and cause on section=servers (%s)', async (_why, serversResponse) => {
        const h = harness({ serversResponse });
        const err = await h.call('get_client_settings', {}).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).cause).toBeUndefined();
        const text = `${String(err)} ${JSON.stringify(err)}`;
        expect(text).not.toContain(SERVER_PASS);
        expect(text).not.toContain(SERVER_USER);
    });
});

describe('update_client_settings', () => {
    it('shows each old and new value, then writes only what changes', async () => {
        const h = harness();
        const args = { action_on_unwanted_extensions: 'abort', fail_hopeless_jobs: true };
        const preview = await h.call('update_client_settings', args);
        expect(preview.structuredContent.effects[0]).toBe('action_on_unwanted_extensions: pause becomes abort.');
        expect(preview.structuredContent.effects.join(' ')).not.toContain('fail_hopeless_jobs');
        expect(h.sent('set_config')).toEqual([]);

        await h.call('update_client_settings', { ...args, confirm: preview.structuredContent.confirm_token });
        expect(h.sent('set_config').map(r => [r.searchParams.get('keyword'), r.searchParams.get('value')])).toEqual([['action_on_unwanted_extensions', '2']]);
    });

    it('needs the destructive tier', async () => {
        const h = harness({ over: { permissions: { safe_write: true, destructive: false } } });
        await expect(h.call('update_client_settings', { fail_hopeless_jobs: false })).rejects.toThrow(/destructive/);
    });

    it.each([
        ['misc', 'api_key'],
        ['misc', 'username'],
        ['servers', 'host'],
        ['misc', 'password']
    ])('has no way to reach %s.%s', async (section, keyword) => {
        const h = harness();
        await expect(h.call('update_client_settings', { section, keyword, value: 'x', fail_hopeless_jobs: false })).rejects.toThrow(/Unknown argument/);
        expect(h.requests).toEqual([]);
    });

    it('normalises list entries the way SABnzbd stores them, so the read-back agrees', async () => {
        const h = harness();
        await confirmed(h.call, 'update_client_settings', { cleanup_list: ['.NFO', '*.TMP', 'images/*'], unwanted_extensions: ['.EXE', 'bat'] });
        expect(h.settings.cleanup_list).toEqual(['nfo', '*.tmp', 'images/*']);
        expect(h.settings.unwanted_extensions).toEqual(['exe', 'bat']);
    });

    it('fails when SABnzbd did not store a value, and names what already changed', async () => {
        const h = harness({ refuses: 'action_on_unwanted_extensions' });
        await expect(confirmed(h.call, 'update_client_settings', { fail_hopeless_jobs: false, action_on_unwanted_extensions: 'abort' })).rejects.toMatchObject({
            detail: expect.stringContaining('did not store action_on_unwanted_extensions'),
            remedy: expect.stringContaining('Already changed before this failed: fail_hopeless_jobs')
        });
    });

    it('names what already changed when a later request fails outright', async () => {
        const h = harness({ breaksOn: 'action_on_unwanted_extensions' });
        await expect(confirmed(h.call, 'update_client_settings', { fail_hopeless_jobs: false, action_on_unwanted_extensions: 'abort' })).rejects.toMatchObject({
            remedy: expect.stringMatching(/action_on_unwanted_extensions may or may not have changed.*fail_hopeless_jobs/)
        });
    });

    it('stores the retention count before the policy that counts it', async () => {
        const h = harness();
        await confirmed(h.call, 'update_client_settings', { history_retention_option: 'number-delete', history_retention_number: 50 });
        expect(h.sent('set_config').map(r => r.searchParams.get('keyword'))).toEqual(['history_retention_number', 'history_retention_option']);
    });

    it('replaces a policy already deleting before lowering the count it would apply', async () => {
        const h = harness();
        h.settings.history_retention_option = 'days-delete';
        h.settings.history_retention_number = 30;
        await confirmed(h.call, 'update_client_settings', { history_retention_option: 'number-delete', history_retention_number: 1000 });
        expect(h.sent('set_config').map(r => [r.searchParams.get('keyword'), r.searchParams.get('value')])).toEqual([
            ['history_retention_option', 'all'],
            ['history_retention_number', '1000'],
            ['history_retention_option', 'number-delete']
        ]);
    });

    it('leaves a deleting policy parked on keep-all when the count cannot be written', async () => {
        const h = harness({ breaksOn: 'history_retention_number' });
        h.settings.history_retention_option = 'days-delete';
        h.settings.history_retention_number = 7;
        await expect(confirmed(h.call, 'update_client_settings', { history_retention_option: 'number-delete', history_retention_number: 1000 })).rejects.toThrow(/did not confirm history_retention_number/);
        expect(h.settings.history_retention_option).toBe('all');
    });

    it('writes the count first when the policy in force deletes nothing', async () => {
        const h = harness();
        h.settings.history_retention_option = 'days-archive';
        await confirmed(h.call, 'update_client_settings', { history_retention_option: 'number-delete', history_retention_number: 50 });
        expect(h.sent('set_config').map(r => r.searchParams.get('keyword'))).toEqual(['history_retention_number', 'history_retention_option']);
    });

    it('turns the action off while a new list and a new action are both written', async () => {
        const h = harness();
        h.settings.action_on_unwanted_extensions = 2;
        await confirmed(h.call, 'update_client_settings', { unwanted_extensions: ['exe', 'zip'], action_on_unwanted_extensions: 'pause' });
        expect(h.sent('set_config').map(r => [r.searchParams.get('keyword'), r.searchParams.get('value')])).toEqual([
            ['action_on_unwanted_extensions', '0'],
            ['unwanted_extensions', 'exe,zip'],
            ['action_on_unwanted_extensions', '1']
        ]);
    });

    it('fails when SABnzbd did not store a list', async () => {
        const h = harness({ refuses: 'unwanted_extensions' });
        await expect(confirmed(h.call, 'update_client_settings', { unwanted_extensions: ['iso'] })).rejects.toThrow(/did not store unwanted_extensions/);
    });

    it('leaves the action alone when only the list changes', async () => {
        const h = harness();
        h.settings.action_on_unwanted_extensions = 2;
        await confirmed(h.call, 'update_client_settings', { unwanted_extensions: ['iso'] });
        expect(h.sent('set_config').map(r => r.searchParams.get('keyword'))).toEqual(['unwanted_extensions']);
    });

    it('does not repeat a tracker URL passed as a category, in the refusal or the audit', async () => {
        const h = harness();
        const category = `https://tracker.example.org/${PASSKEY}/announce`;
        const refusal = await h.call('add_nzb', { url: 'https://indexer.example/a.nzb', category }).catch((err: Error) => err.message);
        expect(String(refusal)).not.toContain(PASSKEY);
        expect(JSON.stringify(h.context.audit.recent())).not.toContain(PASSKEY);
    });

    it('does not let a token overwrite a value edited since the preview', async () => {
        const h = harness();
        h.settings.history_retention_number = 1000;
        const args = { history_retention_number: 100 };
        const preview = await h.call('update_client_settings', args);
        h.settings.history_retention_number = 500;
        const late = await h.call('update_client_settings', { ...args, confirm: preview.structuredContent.confirm_token });
        expect(late.structuredContent.applied).toBe(false);
        expect(h.sent('set_config')).toEqual([]);
    });

    it.each([
        ['does not have', undefined],
        ['answers with a value it cannot read', 5]
    ])('refuses a setting this SABnzbd %s, without claiming which', async (_why, value) => {
        const h = harness();
        if (value === undefined) delete h.settings.cleanup_list;
        else h.settings.cleanup_list = value;
        await expect(h.call('update_client_settings', { cleanup_list: ['nfo'] })).rejects.toThrow(
            /^sabnzbd version unsupported: this SABnzbd gave no readable value for cleanup_list\. These settings need SABnzbd 4\.4 or later\. If it is newer, check them in SABnzbd itself\.$/
        );
    });

    it('does not let a token apply once the stored retention count has changed', async () => {
        const h = harness();
        h.settings.history_retention_number = 100;
        const args = { history_retention_option: 'number-delete' };
        const preview = await h.call('update_client_settings', args);
        expect(preview.structuredContent.effects.join(' ')).toContain('number-delete, counting 100');
        h.settings.history_retention_number = 1;
        const late = await h.call('update_client_settings', { ...args, confirm: preview.structuredContent.confirm_token });
        expect(late.structuredContent.applied).toBe(false);
        expect(h.sent('set_config')).toEqual([]);
    });

    it.each([
        [0, 'blacklist mode: these extensions count as unwanted'],
        [1, 'whitelist mode: only these extensions are allowed']
    ])('says what the extension list means in mode %i', async (mode, meaning) => {
        const h = harness();
        h.settings.unwanted_extensions_mode = mode;
        const preview = await h.call('update_client_settings', { unwanted_extensions: ['iso'] });
        expect(preview.structuredContent.effects.join(' ')).toContain(meaning);
    });

    it('does not let a token apply once the list has come to mean the opposite', async () => {
        const h = harness();
        const args = { unwanted_extensions: ['mkv'] };
        const preview = await h.call('update_client_settings', args);
        h.settings.unwanted_extensions_mode = 1;
        const late = await h.call('update_client_settings', { ...args, confirm: preview.structuredContent.confirm_token });
        expect(late.structuredContent.applied).toBe(false);
        expect(h.sent('set_config')).toEqual([]);
    });

    it('does not let a token apply once the action on the list has changed', async () => {
        const h = harness();
        const args = { unwanted_extensions: ['mkv'] };
        const preview = await h.call('update_client_settings', args);
        expect(preview.structuredContent.effects.join(' ')).toContain('Unwanted extensions afterwards: mkv, action pause.');
        h.settings.action_on_unwanted_extensions = 2;
        const late = await h.call('update_client_settings', { ...args, confirm: preview.structuredContent.confirm_token });
        expect(late.structuredContent.applied).toBe(false);
        expect(h.sent('set_config')).toEqual([]);
    });

    it('does not let a token for the action apply once the list has changed', async () => {
        const h = harness();
        const args = { action_on_unwanted_extensions: 'abort' };
        const preview = await h.call('update_client_settings', args);
        h.settings.unwanted_extensions = ['mkv'];
        const late = await h.call('update_client_settings', { ...args, confirm: preview.structuredContent.confirm_token });
        expect(late.structuredContent.applied).toBe(false);
        expect(h.sent('set_config')).toEqual([]);
    });

    it('refuses a keyword outside the list at the adapter too', async () => {
        const adapter = new SabnzbdAdapter(config(), (async () => jsonResponse({})) as unknown as typeof fetch);
        await expect(adapter.updateClientSettings({ api_key: 'x' } as never)).rejects.toThrow(/not a setting this server may change/);
    });

    it.each([
        ['nothing to change', {}, /at least one/],
        ['a retention count of nothing', { history_retention_option: 'number-delete' }, undefined]
    ])('handles %s', async (_why, args, message) => {
        const call = harness().call('update_client_settings', args);
        if (message === undefined) await expect(call).resolves.toBeDefined();
        else await expect(call).rejects.toThrow(message);
    });

    it('refuses a retention option that needs a count when none is stored', async () => {
        const h = harness();
        h.settings.history_retention_number = '';
        await expect(h.call('update_client_settings', { history_retention_option: 'days-delete' })).rejects.toThrow(/^sabnzbd invalid request: history retention "days-delete" needs `history_retention_number`/);
    });

    it.each([
        ['an extension with a path', { unwanted_extensions: ['../x'] }],
        ['a cleanup entry with a climb', { cleanup_list: ['../secret'] }],
        ['a cleanup entry of only dots', { cleanup_list: ['...'] }],
        ['an unknown action', { action_on_unwanted_extensions: 'delete' }],
        ['an unknown retention option', { history_retention_option: 'forever' }]
    ])('refuses %s at the schema', async (_why, args) => {
        await expect(harness().call('update_client_settings', args)).rejects.toThrow();
    });

    it.each([['foo..nfo'], ['images/..nfo'], ['sub..dir/*'], ['*..tmp']])('refuses the cleanup entry %s, which SABnzbd would store and never apply', async entry => {
        const h = harness();
        await expect(h.call('update_client_settings', { cleanup_list: ['nfo', entry] })).rejects.toThrow(/must not contain \.\., which SABnzbd stores but never applies/);
        expect(h.sent('set_config')).toEqual([]);
    });

    it('runs two racing confirmations one after the other, so the second reads what the first wrote', async () => {
        const h = harness();
        const first = { fail_hopeless_jobs: false };
        const second = { history_retention_option: 'all-delete' };
        const a = await h.call('update_client_settings', first);
        const b = await h.call('update_client_settings', second);
        const before = h.requests.length;
        const applied = await Promise.all([
            h.call('update_client_settings', { ...first, confirm: a.structuredContent.confirm_token }),
            h.call('update_client_settings', { ...second, confirm: b.structuredContent.confirm_token })
        ]);
        expect(applied.map(r => r.structuredContent.applied)).toEqual([true, true]);
        const during = h.requests.slice(before);
        const firstWrite = during.findIndex(r => r.searchParams.get('mode') === 'set_config');
        // The second plan reads every setting, and all of those reads come after the first write.
        const readAfter = new Set(during.slice(firstWrite).filter(r => r.searchParams.get('mode') === 'get_config').map(r => r.searchParams.get('keyword')));
        expect([...readAfter].sort()).toEqual(Object.keys(SETTINGS).sort());
        expect(h.settings).toMatchObject({ fail_hopeless_jobs: '0', history_retention_option: 'all-delete' });
    });

    it('lets only the first of two racing confirmations from different requests overwrite the same setting', async () => {
        const h = harness();
        const other = h.anotherRequest();
        const a = await h.call('update_client_settings', { cleanup_list: ['srt'] });
        const b = await other('update_client_settings', { cleanup_list: ['sfv'] });
        const [first, second] = await Promise.all([
            h.call('update_client_settings', { cleanup_list: ['srt'], confirm: a.structuredContent.confirm_token }),
            other('update_client_settings', { cleanup_list: ['sfv'], confirm: b.structuredContent.confirm_token })
        ]);
        expect(first.structuredContent.applied).toBe(true);
        // The second plans after the first wrote, so its token no longer matches what it would replace.
        expect(second.structuredContent.applied).toBe(false);
        expect(second.structuredContent.confirm_error).toBeDefined();
        expect(h.sent('set_config').map(r => r.searchParams.get('value'))).toEqual(['srt']);
        expect(h.settings.cleanup_list).toEqual(['srt']);
    });

    it('stops at the format for an entry that fails it, without checking it further', async () => {
        const call = harness().call('update_client_settings', { cleanup_list: [`a${'.'.repeat(5_000)}b`] });
        await expect(call).rejects.toThrow(/must be an extension, file name or pattern/);
        await expect(call).rejects.not.toThrow(/must not contain \.\./);
    });

    it('accepts outer dots SABnzbd strips from an entry with no folder', async () => {
        const h = harness();
        await confirmed(h.call, 'update_client_settings', { cleanup_list: ['..srt', 'sfv..'] });
        expect(h.settings.cleanup_list).toEqual(['srt', 'sfv']);
    });

    it('never puts the API key in a preview', async () => {
        const preview = await harness().call('update_client_settings', { fail_hopeless_jobs: false });
        expect(JSON.stringify(preview)).not.toContain(API_KEY);
    });

    it('previews and updates pre_check without touching section=servers', async () => {
        const h = harness();
        const preview = await h.call('update_client_settings', { pre_check: true });
        expect(preview.structuredContent.effects[0]).toBe('pre_check: false becomes true.');
        expect(h.sent('set_config')).toEqual([]);

        const applied = await h.call('update_client_settings', {
            pre_check: true,
            confirm: preview.structuredContent.confirm_token
        });
        expect(applied.structuredContent.applied).toBe(true);
        expect(h.sent('set_config').map(r => [r.searchParams.get('keyword'), r.searchParams.get('value')])).toEqual([
            ['pre_check', '1']
        ]);
        expect(h.sent('get_config').some(r => r.searchParams.get('section') === 'servers')).toBe(false);
        expect(h.sent('server_stats')).toEqual([]);
    });
});
