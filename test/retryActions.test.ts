import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type * as z from 'zod/v4';
import type { AnyServiceConfig } from '../src/config/schema.ts';
import { WriteAudit } from '../src/core/audit.ts';
import { ConfirmTokens } from '../src/core/confirm.ts';
import { permissionSourceFrom } from '../src/core/permissions.ts';
import { DelugeAdapter } from '../src/services/deluge.ts';
import { LidarrAdapter } from '../src/services/lidarr.ts';
import { QbittorrentAdapter } from '../src/services/qbittorrent.ts';
import { RadarrAdapter } from '../src/services/radarr.ts';
import { SabnzbdAdapter } from '../src/services/sabnzbd.ts';
import { SonarrAdapter } from '../src/services/sonarr.ts';
import { TransmissionAdapter } from '../src/services/transmission.ts';
import type { ServiceAdapter } from '../src/services/types.ts';
import { WhisparrAdapter } from '../src/services/whisparr.ts';
import type { LibraryLoader } from '../src/tools/library.ts';
import { registerRetryDownload } from '../src/tools/retryDownload.ts';
import type { WriteToolResult } from '../src/tools/write.ts';
import { instancesOf } from './helpers/instances.ts';
import { jsonResponse } from './helpers/serve.ts';

/**
 * The actions of retry_download besides `retry`, through the real adapters
 * over a fake fetch. No exchange was captured: paths and bodies follow each
 * service's API spec and source (docs/writes.md lists them as unproven live).
 */

const fixture = (name: string): unknown => JSON.parse(readFileSync(`test/fixtures/${name}.json`, 'utf8'));
const base = { url: 'http://192.0.2.10:1', timeout_ms: 5000, permissions: { safe_write: true, destructive: false } };
const keyed = { ...base, api_key: 'k' };
const login = { ...base, username: 'u', password: 'p' };

type Sent = { method: string; path: string; query: URLSearchParams; body: string };
type Call = (args: Record<string, unknown>) => Promise<{ content: { text: string }[]; structuredContent: WriteToolResult }>;

function tool(adapter: ServiceAdapter): Call {
    let call: Call = () => Promise.reject(new Error('not registered'));
    const server = {
        registerTool(_n: string, config: { inputSchema: z.ZodObject }, handler: Call) {
            call = args => handler(config.inputSchema.parse(args) as Record<string, unknown>);
        }
    };
    registerRetryDownload(
        server as never,
        {
            permissions: permissionSourceFrom(instancesOf({ [adapter.type]: keyed as unknown as AnyServiceConfig })),
            confirm: new ConfirmTokens(),
            audit: WriteAudit.ephemeral(),
            library: { invalidate: vi.fn() } as unknown as LibraryLoader
        },
        [adapter]
    );
    return args => call({ service: adapter.type, ...args });
}

type Row = Record<string, unknown> & { id: number };
type Kind = 'radarr' | 'sonarr' | 'lidarr' | 'whisparr';
const ARR = { radarr: RadarrAdapter, sonarr: SonarrAdapter, lidarr: LidarrAdapter, whisparr: WhisparrAdapter };

/** An *arr whose history holds `rows`, newest first, paged and filtered as the service does it. */
function arr(kind: Kind, rows: Row[], opts: { config?: unknown; ignoreFilter?: boolean } = {}) {
    const sent: Sent[] = [];
    const impl = (async (input: unknown, init?: RequestInit) => {
        const url = new URL(String(input));
        const query = url.searchParams;
        const path = url.pathname.replace(/^\/api\/v\d/, '');
        sent.push({ method: init?.method ?? 'GET', path, query, body: String(init?.body ?? '') });
        if (path === '/history') {
            const wanted = query.get('downloadId');
            const all = wanted === null || opts.ignoreFilter === true ? rows : rows.filter(r => r.downloadId === wanted);
            const [page, size] = [Number(query.get('page')), Number(query.get('pageSize'))];
            return jsonResponse({ records: all.slice((page - 1) * size, page * size), totalRecords: all.length });
        }
        if (path === '/config/downloadclient') {
            return opts.config === undefined ? new Response('{}', { status: 404 }) : jsonResponse(opts.config);
        }
        return jsonResponse({});
    }) as unknown as typeof fetch;
    return { call: tool(new ARR[kind](keyed, impl)), sent, posts: () => sent.filter(s => s.method === 'POST') };
}

const ON = { autoRedownloadFailed: true, autoRedownloadFailedFromInteractiveSearch: true };
const movieRow = (id: number, eventType: string, over: Partial<Row> = {}): Row => ({
    id,
    eventType,
    date: `2026-12-01T10:00:${String(id).padStart(2, '0')}Z`,
    sourceTitle: 'Some.Movie.2020.1080p',
    movieId: 5,
    downloadId: 'ABCDEF',
    data: eventType === 'grabbed' ? { releaseSource: 'Rss' } : {},
    ...over
});
const imported = [movieRow(12, 'downloadFolderImported'), movieRow(11, 'grabbed')];

const said = (r: { structuredContent: WriteToolResult }): string => r.structuredContent.effects.join('\n');

describe('retry_download, action mark_failed', () => {
    it('previews an imported film, then marks its grab as failed on confirm', async () => {
        const h = arr('radarr', imported, { config: ON });
        const preview = await h.call({ action: 'mark_failed', id: '12' });
        expect(preview.structuredContent).toMatchObject({ applied: false, tier: 'safe', target: 'radarr:mark_failed/11' });
        expect(preview.structuredContent.summary).toContain('Some.Movie.2020.1080p');
        expect(said(preview)).toContain('remove_blocklist_item undoes it');
        expect(said(preview)).toContain('radarr then searches for a replacement');
        expect(said(preview)).toContain('The imported file stays');
        expect(h.posts()).toEqual([]);

        const done = await h.call({ action: 'mark_failed', id: '12', confirm: preview.structuredContent.confirm_token });
        expect(done.structuredContent.applied).toBe(true);
        expect(h.posts().map(p => p.path)).toEqual(['/history/failed/11']);
        expect(done.structuredContent.result).toMatchObject({ action: 'mark_failed', history_id: 11, searches_again: 'yes' });
    });

    const interactive = [movieRow(11, 'grabbed', { data: { releaseSource: 'InteractiveSearch' } })];
    it.each([
        ['Redownload Failed is off', imported, { ...ON, autoRedownloadFailed: false }, 'radarr does not search for a replacement'],
        ['an interactive grab is left out of it', interactive, { ...ON, autoRedownloadFailedFromInteractiveSearch: false }, 'radarr does not search for a replacement'],
        ['an interactive grab is included', interactive, ON, 'radarr then searches for a replacement'],
        ['an older build has no setting for interactive grabs', interactive, { autoRedownloadFailed: true }, 'Could not tell whether radarr then searches'],
        ['the settings cannot be read', imported, undefined, 'Could not tell whether radarr then searches']
    ])('says whether it searches again when %s', async (_case, rows, config, text) => {
        const h = arr('radarr', rows, { config });
        expect(said(await h.call({ action: 'mark_failed', id: '11' }))).toContain(text);
    });

    const pack = (n: number): Row[] =>
        Array.from({ length: n }, (_, i) => ({
            id: 100 + n - i,
            eventType: 'grabbed',
            date: '2026-12-01T10:00:00Z',
            sourceTitle: 'Some.Show.S01.1080p',
            seriesId: 7,
            episodeId: 900 + n - i,
            downloadId: 'PACK',
            episode: { seasonNumber: 1, episodeNumber: n - i },
            data: {}
        }));

    it('names every episode of a season pack, and that one cannot be failed alone', async () => {
        const h = arr('sonarr', pack(3), { config: ON });
        const preview = await h.call({ action: 'mark_failed', id: '102' });
        expect(said(preview)).toContain('covers 3 episodes (S01E01, S01E02, S01E03), and they fail together');
        expect(h.sent.find(s => s.query.has('downloadId'))?.query.get('includeEpisode')).toBe('true');
    });

    it('counts a pack longer than the list it prints', async () => {
        const h = arr('sonarr', pack(24), { config: ON });
        const text = said(await h.call({ action: 'mark_failed', id: '102' }));
        expect(text).toContain('covers 24 episodes');
        expect(text).toContain('S01E10 and 14 more');
    });

    it('counts Whisparr scenes, which have no episode number', async () => {
        const rows = pack(2).map(r => ({ ...r, episode: { seasonNumber: 2006 } }));
        expect(said(await arr('whisparr', rows, { config: ON }).call({ action: 'mark_failed', id: '101' }))).toContain('covers 2 scenes, and they fail together');
    });

    it('marks a grab from the captured Lidarr history through its own API root', async () => {
        const { records } = fixture('lidarr/history') as { records: Row[] };
        const h = arr('lidarr', records, { config: ON });
        const preview = await h.call({ action: 'mark_failed', id: '105' });
        expect(preview.structuredContent.summary).toContain('lidarr item 1');
        await h.call({ action: 'mark_failed', id: '105', confirm: preview.structuredContent.confirm_token });
        expect(h.posts().map(p => p.path)).toEqual(['/history/failed/105']);
    });

    it('points to remove_queue_item when nothing was imported', async () => {
        const text = said(await arr('radarr', [movieRow(11, 'grabbed')], { config: ON }).call({ action: 'mark_failed', id: '11' }));
        expect(text).toContain('remove_queue_item');
        expect(text).not.toContain('The imported file stays');
    });

    it('has nothing to do for a download already marked failed', async () => {
        const h = arr('radarr', [movieRow(13, 'downloadFailed'), ...imported], { config: ON });
        const { structuredContent } = await h.call({ action: 'mark_failed', id: '12' });
        expect(structuredContent).toMatchObject({ noop: true, applied: false });
        expect(structuredContent.confirm_token).toBeUndefined();
    });

    it('does it again for a release grabbed anew after it failed', async () => {
        const h = arr('radarr', [movieRow(14, 'grabbed'), movieRow(13, 'downloadFailed'), ...imported], { config: ON });
        expect((await h.call({ action: 'mark_failed', id: '12' })).structuredContent).toMatchObject({ noop: false, target: 'radarr:mark_failed/14' });
    });

    it('finds an old event past the first page, and stops once it has it', async () => {
        const rows = [...Array.from({ length: 1500 }, (_, i) => movieRow(5000 - i, 'movieFileRenamed', { downloadId: `other-${i}`, date: '2026-12-02T10:00:00Z' })), ...imported, ...Array.from({ length: 1500 }, (_, i) => movieRow(9 - i, 'grabbed', { downloadId: `old-${i}`, date: '2020-01-01T00:00:00Z' }))];
        const h = arr('radarr', rows, { config: ON });
        expect((await h.call({ action: 'mark_failed', id: '11' })).structuredContent.target).toBe('radarr:mark_failed/11');
        expect(h.sent.filter(s => s.path === '/history' && !s.query.has('downloadId'))).toHaveLength(2);
    });

    it.each([
        ['an event it does not have', '99', imported, /no history event/],
        ['an id that is not a number', 'abc', imported, /no history event/],
        ['an import it did not grab', '12', [movieRow(12, 'downloadFolderImported')], /no grab/],
        ['an event with no download', '12', [movieRow(12, 'movieFileDeleted', { downloadId: undefined })], /no grab/]
    ])('refuses %s', async (_case, id, rows, message) => {
        const h = arr('radarr', rows, { config: ON });
        await expect(h.call({ action: 'mark_failed', id })).rejects.toThrow(message);
        expect(h.posts()).toEqual([]);
    });

    it('marks a grab that has no download id by itself', async () => {
        const h = arr('radarr', [movieRow(11, 'grabbed', { downloadId: undefined })], { config: ON });
        expect((await h.call({ action: 'mark_failed', id: '11' })).structuredContent.target).toBe('radarr:mark_failed/11');
    });

    it('refuses when the service ignored the download filter, rather than fail other downloads', async () => {
        const h = arr('radarr', [...imported, movieRow(3, 'grabbed', { downloadId: 'OTHER' })], { config: ON, ignoreFilter: true });
        await expect(h.call({ action: 'mark_failed', id: '11' })).rejects.toThrow(/not filtered/);
    });
});

const HASH = '1111111111111111111111111111111111111111';
const STOPPED_HASH = '2222222222222222222222222222222222222222';

const clients = {
    qbittorrent: () => {
        const sent: Sent[] = [];
        const impl = (async (input: unknown, init?: RequestInit) => {
            const url = new URL(String(input));
            sent.push({ method: init?.method ?? 'GET', path: url.pathname, query: url.searchParams, body: String(init?.body ?? '') });
            if (url.pathname.endsWith('/auth/login')) return new Response('Ok.', { headers: { 'set-cookie': 'SID=abc; path=/' } });
            if (url.pathname.endsWith('/torrents/info')) {
                const [one, two] = fixture('qbittorrent/torrents-info') as Record<string, unknown>[];
                return jsonResponse([one, { ...two, state: 'stoppedUP' }]);
            }
            return new Response('');
        }) as unknown as typeof fetch;
        return {
            adapter: new QbittorrentAdapter(login, impl),
            writes: () => sent.filter(s => s.path.includes('/torrents/re')).map(s => [s.path, s.body])
        };
    },
    transmission: () => {
        const sent: { method: string; arguments?: unknown }[] = [];
        const impl = (async (_input: unknown, init?: RequestInit) => {
            const body = JSON.parse(String(init?.body)) as { method: string; arguments?: unknown };
            sent.push(body);
            if (body.method === 'session-get') return jsonResponse(fixture('transmission/session-get'));
            const torrents = [
                { id: 1, name: 'one', status: 4, hashString: HASH, totalSize: 10, leftUntilDone: 5 },
                { id: 2, name: 'two', status: 0, hashString: STOPPED_HASH, totalSize: 10, leftUntilDone: 0 }
            ];
            return jsonResponse({ result: 'success', arguments: body.method === 'torrent-get' ? { torrents } : {} });
        }) as unknown as typeof fetch;
        return {
            adapter: new TransmissionAdapter(login, impl),
            writes: () => sent.filter(s => /verify|reannounce/.test(s.method)).map(s => [s.method, s.arguments])
        };
    },
    deluge: () => {
        const sent: { method: string; params: unknown[] }[] = [];
        const impl = (async (_input: unknown, init?: RequestInit) => {
            const body = JSON.parse(String(init?.body)) as { method: string; params: unknown[] };
            sent.push(body);
            const answers: Record<string, unknown> = {
                'auth.login': true,
                'web.connected': true,
                'core.is_session_paused': false,
                'core.get_config_values': (fixture('deluge/config-values') as { result: unknown }).result,
                'core.get_torrents_status': (fixture('deluge/torrents-status') as { result: unknown }).result
            };
            return new Response(JSON.stringify({ result: answers[body.method] ?? null, error: null, id: 1 }), {
                headers: { 'content-type': 'application/json', 'set-cookie': '_session_id=abc; path=/json' }
            });
        }) as unknown as typeof fetch;
        return {
            adapter: new DelugeAdapter({ ...base, password: 'p' }, impl),
            writes: () => sent.filter(s => s.method.startsWith('core.force_')).map(s => [s.method, s.params])
        };
    }
};

describe('retry_download, actions recheck and reannounce', () => {
    it.each([
        ['qbittorrent', 'recheck', ['/api/v2/torrents/recheck', `hashes=${HASH}`]],
        ['qbittorrent', 'reannounce', ['/api/v2/torrents/reannounce', `hashes=${HASH}`]],
        ['transmission', 'recheck', ['torrent-verify', { ids: [HASH] }]],
        ['transmission', 'reannounce', ['torrent-reannounce', { ids: [HASH] }]],
        ['deluge', 'recheck', ['core.force_recheck', [[HASH]]]],
        ['deluge', 'reannounce', ['core.force_reannounce', [[HASH]]]]
    ] as const)('%s: previews a %s and sends it only on confirm', async (client, action, write) => {
        const { adapter, writes } = clients[client]();
        const call = tool(adapter);
        const preview = await call({ action, id: HASH.toUpperCase() });
        expect(preview.structuredContent).toMatchObject({ applied: false, tier: 'safe', target: `${client}:${action}/${HASH}` });
        expect(said(preview)).toContain(action === 'recheck' ? 'downloads any that are damaged or missing again' : 'may limit how often');
        expect(writes()).toEqual([]);

        const done = await call({ action, id: HASH.toUpperCase(), confirm: preview.structuredContent.confirm_token });
        expect(done.structuredContent.applied).toBe(true);
        expect(writes()).toEqual([write]);
    });

    it.each(['qbittorrent', 'transmission', 'deluge'] as const)('%s: refuses a torrent it does not have', async client => {
        const { adapter, writes } = clients[client]();
        await expect(tool(adapter)({ action: 'recheck', id: '3'.repeat(39) + '4' })).rejects.toThrow(/no torrent/);
        expect(writes()).toEqual([]);
    });

    it.each(['qbittorrent', 'transmission', 'deluge'] as const)('%s: says a stopped torrent gets nothing from it until it runs', async client => {
        const { adapter } = clients[client]();
        for (const action of ['recheck', 'reannounce']) {
            expect(said(await tool(adapter)({ action, id: STOPPED_HASH }))).toMatch(/It is (stopped|paused), so /);
        }
    });

    it('has nothing to do for a recheck already running', async () => {
        const { adapter } = clients.qbittorrent();
        vi.spyOn(adapter, 'getQueue').mockResolvedValue([{ id: HASH, title: 'x', status: 'verifying' } as never]);
        const { structuredContent } = await tool(adapter)({ action: 'recheck', id: HASH });
        expect(structuredContent).toMatchObject({ noop: true });
        expect(structuredContent.confirm_token).toBeUndefined();
    });
});

describe('an action the service cannot do', () => {
    const unused = (async () => jsonResponse({})) as unknown as typeof fetch;
    it.each([
        ['retry', new RadarrAdapter(keyed, unused), 'mark_failed'],
        ['recheck', new RadarrAdapter(keyed, unused), 'mark_failed'],
        ['mark_failed', new SabnzbdAdapter(keyed, unused), 'retry'],
        ['retry', clients.qbittorrent().adapter, 'recheck']
    ])('%s is refused with the one that works', async (action, adapter, works) => {
        await expect(tool(adapter)({ action, id: '1' })).rejects.toMatchObject({ kind: 'NotFound', remedy: expect.stringContaining(works) });
    });

    it('refuses a password for anything but a retry', async () => {
        await expect(tool(new RadarrAdapter(keyed, unused))({ action: 'mark_failed', id: '1', password: 'x' })).rejects.toThrow(/password/);
    });
});
