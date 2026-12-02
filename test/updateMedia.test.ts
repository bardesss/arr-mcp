import { instancesOf } from './helpers/instances.ts';
import { describe, expect, it, vi } from 'vitest';
import type * as z from 'zod/v4';
import type { AnyServiceConfig, KeyedServiceConfig } from '../src/config/schema.ts';
import { WriteAudit } from '../src/core/audit.ts';
import { ConfirmTokens } from '../src/core/confirm.ts';
import { fenceText } from '../src/core/fence.ts';
import { permissionSourceFrom } from '../src/core/permissions.ts';
import { LidarrAdapter } from '../src/services/lidarr.ts';
import { RadarrAdapter } from '../src/services/radarr.ts';
import { SonarrAdapter } from '../src/services/sonarr.ts';
import type { ServiceAdapter } from '../src/services/types.ts';
import type { LibraryLoader } from '../src/tools/library.ts';
import { chooseOne, PROFILE_MATCH } from '../src/tools/chooseOne.ts';
import { registerUpdateMedia } from '../src/tools/updateMedia.ts';
import type { WriteToolResult } from '../src/tools/write.ts';
import { jsonResponse } from './helpers/serve.ts';

const keyed = (port: number): KeyedServiceConfig => ({
    url: `http://192.0.2.10:${port}`,
    api_key: 'k',
    timeout_ms: 10_000,
    permissions: { safe_write: false, destructive: false }
});

const tiered = (safe_write: boolean, destructive = false): AnyServiceConfig =>
    ({ ...keyed(7878), permissions: { safe_write, destructive } }) as AnyServiceConfig;

const PROFILES = [
    { id: 4, name: 'HD-1080p' },
    { id: 5, name: 'Ultra-HD' }
];
const FOLDERS = [
    { path: '/movies', freeSpace: 2_000_000_000_000 },
    { path: '/movies-4k', freeSpace: 500_000_000_000 }
];
const TAGS = [
    { id: 1, label: '4k' },
    { id: 2, label: 'kids' }
];

const MOVIE = {
    id: 15,
    title: 'Heat',
    year: 1995,
    monitored: true,
    qualityProfileId: 4,
    path: '/movies/Heat (1995)',
    rootFolderPath: '/movies',
    tags: [],
    minimumAvailability: 'released'
};

const SERIES = { id: 7, title: 'Taboo', year: 2017, monitored: true, qualityProfileId: 4, tags: [], seriesType: 'standard' };

function stack(resource: 'movie' | 'series' = 'movie', current: Record<string, unknown> = MOVIE) {
    const sent: { path: string; search: string; method: string; body: Record<string, unknown> | undefined }[] = [];
    const id = current.id as number;

    const impl = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        const method = init?.method ?? 'GET';
        sent.push({
            path: url.pathname,
            search: url.search,
            method,
            body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined
        });

        if (url.pathname === '/api/v3/qualityprofile') return jsonResponse(PROFILES);
        if (url.pathname === '/api/v3/rootfolder') return jsonResponse(FOLDERS);
        if (url.pathname === '/api/v3/tag') return jsonResponse(TAGS);
        // Not recorded: the specs give the editor PUT a bare 200 with no schema, and the
        // code discards the body and reads the item back, so its shape is never read.
        if (url.pathname === `/api/v3/${resource}/editor` && method === 'PUT') return jsonResponse([]);
        if (url.pathname === `/api/v3/${resource}/${id}` && method === 'GET') return jsonResponse(current);
        return jsonResponse({ message: 'not found' }, 404);
    }) as unknown as typeof fetch;

    return { impl, sent };
}

type Call = (args: Record<string, unknown>) => Promise<{
    content: { type: 'text'; text: string }[];
    structuredContent: WriteToolResult;
}>;

function harness(opts: { adapters?: ServiceAdapter[]; sent?: unknown } = {}, impl?: typeof fetch) {
    const s = impl === undefined ? stack() : { impl, sent: [] as never[] };
    const adapters = opts.adapters ?? [new RadarrAdapter(keyed(7878), s.impl)];

    let call: Call = () => Promise.reject(new Error('not registered'));
    const server = {
        registerTool(_n: string, config: { inputSchema: z.ZodObject }, handler: Call) {
            call = args => handler(config.inputSchema.parse(args) as Record<string, unknown>);
        }
    };

    const invalidate = vi.fn();
    registerUpdateMedia(
        server as never,
        {
            permissions: permissionSourceFrom(instancesOf({ radarr: tiered(true), sonarr: tiered(true), lidarr: tiered(true) })),
            confirm: new ConfirmTokens(),
            audit: WriteAudit.ephemeral(),
            library: { invalidate } as unknown as LibraryLoader
        },
        adapters
    );

    return { call: (a: Record<string, unknown>) => call(a), invalidate };
}

/** Preview, then confirm with the token the preview handed back. */
async function apply(h: ReturnType<typeof harness>, args: Record<string, unknown>) {
    const first = await h.call(args);
    return h.call({ ...args, confirm: first.structuredContent.confirm_token });
}

describe('update_media without an id', () => {
    it('refuses an omitted id outside lidarr', async () => {
        const h = harness();
        await expect(h.call({ service: 'radarr', monitored: false })).rejects.toThrow(/`id`.*(only|lidarr)/i);
    });

    it('refuses monitor_new_items on Radarr', async () => {
        const h = harness();
        await expect(h.call({ service: 'radarr', id: '15', monitor_new_items: 'none' })).rejects.toThrow(/monitor_new_items is a Lidarr and Sonarr option/);
    });
});

describe('update_media previews', () => {
    it('names what it is changing from and to', async () => {
        const h = harness();
        const { structuredContent } = await h.call({
            service: 'radarr',
            id: '15',
            quality_profile: 'Ultra-HD',
            dry_run: true
        });

        expect(structuredContent.effects.join(' ')).toContain('HD-1080p');
        expect(structuredContent.effects.join(' ')).toContain('Ultra-HD');
        expect(structuredContent.summary).toContain('Heat');
    });

    it('spells out that a root folder change moves files on disk', async () => {
        const h = harness();
        const { structuredContent } = await h.call({
            service: 'radarr',
            id: '15',
            root_folder: '/movies-4k',
            dry_run: true
        });
        expect(structuredContent.effects.join(' ')).toMatch(/moves the files/i);
        expect(structuredContent.effects.join(' ')).toContain('/movies-4k');
    });

    it('says the files will read as missing when move_files is false', async () => {
        const h = harness();
        const { structuredContent } = await h.call({
            service: 'radarr',
            id: '15',
            root_folder: '/movies-4k',
            move_files: false,
            dry_run: true
        });
        expect(structuredContent.effects.join(' ')).toMatch(/missing/i);
    });

    it('is a no-op when the item is already set that way', async () => {
        const h = harness();
        const { structuredContent } = await h.call({ service: 'radarr', id: '15', monitored: true });
        expect(structuredContent.noop).toBe(true);
        expect(structuredContent.confirm_token).toBeUndefined();
    });

    it('refuses when no field was named', async () => {
        const h = harness();
        await expect(h.call({ service: 'radarr', id: '15', dry_run: true })).rejects.toThrow(/nothing to change/i);
    });

    it('writes nothing while previewing', async () => {
        const s = stack();
        const h = harness({ adapters: [new RadarrAdapter(keyed(7878), s.impl)] });
        await h.call({ service: 'radarr', id: '15', quality_profile: 'Ultra-HD' });
        expect(s.sent.filter(x => x.method === 'PUT')).toHaveLength(0);
    });

    it('shows resolved current and new tags when replacing tags, with no extra reads', async () => {
        const s = stack('movie', { ...MOVIE, tags: [2] });
        const h = harness({ adapters: [new RadarrAdapter(keyed(7878), s.impl)] });
        const { structuredContent } = await h.call({ service: 'radarr', id: '15', tags: ['4k'], dry_run: true });

        const kids = fenceText('kids', { service: 'radarr', field: 'label' });
        const fourK = fenceText('4k', { service: 'radarr', field: 'label' });
        expect(structuredContent.effects).toEqual([`Sets tags ${kids} → ${fourK}.`]);
        expect(s.sent.map(x => `${x.method} ${x.path}`).sort()).toEqual(['GET /api/v3/movie/15', 'GET /api/v3/tag']);
    });

    it('shows current tags when clearing with an empty list', async () => {
        const s = stack('movie', { ...MOVIE, tags: [1, 2] });
        const h = harness({ adapters: [new RadarrAdapter(keyed(7878), s.impl)] });
        const { structuredContent } = await h.call({ service: 'radarr', id: '15', tags: [], dry_run: true });

        const fourK = fenceText('4k', { service: 'radarr', field: 'label' });
        const kids = fenceText('kids', { service: 'radarr', field: 'label' });
        expect(structuredContent.effects).toEqual([`Removes every tag: ${fourK}, ${kids} → none.`]);
    });

    it('shows none as the current tags when setting tags on an untagged item', async () => {
        const s = stack('movie', { ...MOVIE, tags: [] });
        const h = harness({ adapters: [new RadarrAdapter(keyed(7878), s.impl)] });
        const { structuredContent } = await h.call({ service: 'radarr', id: '15', tags: ['4k'], dry_run: true });

        const fourK = fenceText('4k', { service: 'radarr', field: 'label' });
        expect(structuredContent.effects).toEqual([`Sets tags none → ${fourK}.`]);
    });

    it('falls back to #<id> for unknown current tag ids and deduplicates repeated ids', async () => {
        const s = stack('movie', { ...MOVIE, tags: [2, 2, 99, 99] });
        const h = harness({ adapters: [new RadarrAdapter(keyed(7878), s.impl)] });
        const { structuredContent } = await h.call({ service: 'radarr', id: '15', tags: ['4k'], dry_run: true });

        const kids = fenceText('kids', { service: 'radarr', field: 'label' });
        const fourK = fenceText('4k', { service: 'radarr', field: 'label' });
        expect(structuredContent.effects).toEqual([`Sets tags ${kids}, #99 → ${fourK}.`]);
    });

    it('falls back to #<id> when clearing an item whose tags are missing from the tag list', async () => {
        const s = stack('movie', { ...MOVIE, tags: [99] });
        const noTags = (async (input: string | URL | Request, init?: RequestInit) =>
            new URL(input instanceof Request ? input.url : String(input)).pathname === '/api/v3/tag'
                ? jsonResponse([])
                : s.impl(input, init)) as unknown as typeof fetch;
        const h = harness({ adapters: [new RadarrAdapter(keyed(7878), noTags)] });
        const { structuredContent } = await h.call({ service: 'radarr', id: '15', tags: [], dry_run: true });
        expect(structuredContent.effects).toEqual(['Removes every tag: #99 → none.']);
    });

    it('replaces non-integer current tag entries with a fixed placeholder instead of unfenced text', async () => {
        const s = stack('movie', { ...MOVIE, tags: ['inject-me' as unknown as number] });
        const h = harness({ adapters: [new RadarrAdapter(keyed(7878), s.impl)] });
        const { structuredContent } = await h.call({ service: 'radarr', id: '15', tags: ['4k'], dry_run: true });

        const fourK = fenceText('4k', { service: 'radarr', field: 'label' });
        expect(structuredContent.effects).toEqual([`Sets tags #? → ${fourK}.`]);
        expect(structuredContent.effects.join(' ')).not.toContain('inject-me');
    });

    it('is a no-op when the requested tag set matches the current tags', async () => {
        const cases: { current: number[]; requested: string[] }[] = [
            { current: [1, 2], requested: ['4k', 'kids'] },
            { current: [1, 2], requested: ['kids', '4k'] },
            { current: [], requested: [] },
            { current: [1], requested: ['4k', '4k'] },
            { current: [1, 1], requested: ['4k'] }
        ];
        for (const { current, requested } of cases) {
            const s = stack('movie', { ...MOVIE, tags: current });
            const h = harness({ adapters: [new RadarrAdapter(keyed(7878), s.impl)] });
            const { structuredContent } = await h.call({ service: 'radarr', id: '15', tags: requested });
            expect(structuredContent.noop).toBe(true);
            expect(structuredContent.confirm_token).toBeUndefined();
            expect(structuredContent.effects).toEqual([]);
        }
    });

    it('fences current and new tag labels with the target service id on Sonarr', async () => {
        const s = stack('series', { ...SERIES, tags: [2] });
        const h = harness({ adapters: [new SonarrAdapter(keyed(8989), s.impl)] });
        const { structuredContent } = await h.call({ service: 'sonarr', id: '7', tags: ['4k'], dry_run: true });

        const kids = fenceText('kids', { service: 'sonarr', field: 'label' });
        const fourK = fenceText('4k', { service: 'sonarr', field: 'label' });
        expect(structuredContent.effects).toEqual([`Sets tags ${kids} → ${fourK}.`]);
    });
});

describe('update_media applying', () => {
    it('puts the resolved profile back and invalidates the library', async () => {
        const s = stack();
        const h = harness({ adapters: [new RadarrAdapter(keyed(7878), s.impl)] });
        const result = await apply(h, { service: 'radarr', id: '15', quality_profile: 'Ultra-HD' });

        expect(result.structuredContent.applied).toBe(true);
        expect(s.sent.find(x => x.method === 'PUT')?.body).toMatchObject({ qualityProfileId: 5, movieIds: [15] });
        expect(h.invalidate).toHaveBeenCalledTimes(1);
    });

    it('turns Radarr monitoring off, which set_monitoring never could', async () => {
        const s = stack();
        const h = harness({ adapters: [new RadarrAdapter(keyed(7878), s.impl)] });
        await apply(h, { service: 'radarr', id: '15', monitored: false });
        expect(s.sent.find(x => x.method === 'PUT')?.body?.monitored).toBe(false);
    });

    it('posts the raw root folder path, never the fenced display form', async () => {
        const s = stack();
        const h = harness({ adapters: [new RadarrAdapter(keyed(7878), s.impl)] });
        await apply(h, { service: 'radarr', id: '15', root_folder: '/movies-4k' });

        const put = s.sent.find(x => x.method === 'PUT');
        expect(put?.body?.rootFolderPath).toBe('/movies-4k');
        expect(put?.body?.moveFiles).toBe(true);
        expect(JSON.stringify(put?.body)).not.toContain('untrusted');
    });

    it('replaces the tag set rather than adding to it', async () => {
        const s = stack('movie', { ...MOVIE, tags: [2] });
        const h = harness({ adapters: [new RadarrAdapter(keyed(7878), s.impl)] });
        const preview = await h.call({ service: 'radarr', id: '15', tags: ['4k'] });

        const kids = fenceText('kids', { service: 'radarr', field: 'label' });
        const fourK = fenceText('4k', { service: 'radarr', field: 'label' });
        const expectedEffect = `Sets tags ${kids} → ${fourK}.`;
        expect(preview.structuredContent.effects).toEqual([expectedEffect]);
        expect(preview.content[0]?.text).toContain(expectedEffect);
        expect(preview.structuredContent.confirm_token).toBeTruthy();

        const applied = await h.call({ service: 'radarr', id: '15', tags: ['4k'], confirm: preview.structuredContent.confirm_token });
        expect(applied.structuredContent.applied).toBe(true);
        expect(s.sent.find(x => x.method === 'PUT')?.body).toMatchObject({ tags: [1], applyTags: 'replace' });
    });

    it('clears the tags when given an empty list', async () => {
        const s = stack('movie', { ...MOVIE, tags: [1] });
        const h = harness({ adapters: [new RadarrAdapter(keyed(7878), s.impl)] });
        await apply(h, { service: 'radarr', id: '15', tags: [] });
        expect(s.sent.find(x => x.method === 'PUT')?.body).toMatchObject({ tags: [], applyTags: 'replace' });
    });

    it('changes the series type on Sonarr', async () => {
        const s = stack('series', SERIES);
        const h = harness({ adapters: [new SonarrAdapter(keyed(8989), s.impl)] });
        await apply(h, { service: 'sonarr', id: '7', series_type: 'anime' });
        expect(s.sent.find(x => x.method === 'PUT')?.body?.seriesType).toBe('anime');
    });

    // Sonarr 4 `RefreshSeriesService.UpdateSeasons`: a season it finds is monitored only under `all`.
    it('sets the rule for new seasons on Sonarr through the editor', async () => {
        const s = stack('series', { ...SERIES, monitorNewItems: 'all' });
        const h = harness({ adapters: [new SonarrAdapter(keyed(8989), s.impl)] });
        const preview = await h.call({ service: 'sonarr', id: '7', monitor_new_items: 'none' });
        expect(preview.structuredContent.summary).toContain('rule for new seasons');
        expect(preview.structuredContent.effects.join(' ')).toMatch(/start unmonitored/);

        await h.call({ service: 'sonarr', id: '7', monitor_new_items: 'none', confirm: preview.structuredContent.confirm_token });
        expect(s.sent.find(x => x.method === 'PUT')?.body).toMatchObject({ seriesIds: [7], monitorNewItems: 'none' });
    });

    it('is a no-op when the series already has that rule', async () => {
        const s = stack('series', { ...SERIES, monitorNewItems: 'none' });
        const h = harness({ adapters: [new SonarrAdapter(keyed(8989), s.impl)] });
        const { structuredContent } = await h.call({ service: 'sonarr', id: '7', monitor_new_items: 'none' });
        expect(structuredContent.summary).toMatch(/already set that way/);
    });
});

describe('update_media refusals', () => {
    it('refuses series_type on Radarr', async () => {
        const h = harness();
        await expect(
            h.call({ service: 'radarr', id: '15', series_type: 'anime', dry_run: true })
        ).rejects.toThrow(/sonarr option/i);
    });

    it('refuses `new` on Sonarr, which takes all or none', async () => {
        const s = stack('series', { ...SERIES, monitorNewItems: 'all' });
        const h = harness({ adapters: [new SonarrAdapter(keyed(8989), s.impl)] });
        await expect(h.call({ service: 'sonarr', id: '7', monitor_new_items: 'new' })).rejects.toMatchObject({
            detail: '`new` is a Lidarr rule',
            remedy: expect.stringContaining('`all` or `none`')
        });
        expect(s.sent).toEqual([]);
    });

    // Sonarr 3 has no `monitorNewItems`, and its editor would drop the field without a word.
    it('refuses monitor_new_items on a Sonarr that reports no rule', async () => {
        const s = stack('series', SERIES);
        const h = harness({ adapters: [new SonarrAdapter(keyed(8989), s.impl)] });
        await expect(h.call({ service: 'sonarr', id: '7', monitor_new_items: 'none' })).rejects.toMatchObject({
            detail: 'sonarr reports no rule for new seasons'
        });
        expect(s.sent.some(x => x.method === 'PUT')).toBe(false);
    });

    it('refuses minimum_availability on Sonarr, naming what to use instead', async () => {
        const s = stack('series', SERIES);
        const h = harness({ adapters: [new SonarrAdapter(keyed(8989), s.impl)] });
        await expect(
            h.call({ service: 'sonarr', id: '7', minimum_availability: 'announced', dry_run: true })
        ).rejects.toThrow(/set_monitoring|episode/i);
    });

    it('refuses an unknown profile, listing the ones that exist', async () => {
        const h = harness();
        await expect(
            h.call({ service: 'radarr', id: '15', quality_profile: 'nope', dry_run: true })
        ).rejects.toThrow(/HD-1080p/);
    });

    it('refuses an empty tag rather than matching the only one there is', async () => {
        const s = stack('movie', MOVIE);
        const oneTag = (async (input: string | URL | Request, init?: RequestInit) =>
            new URL(input instanceof Request ? input.url : String(input)).pathname === '/api/v3/tag'
                ? jsonResponse([TAGS[0]])
                : s.impl(input, init)) as unknown as typeof fetch;
        const h = harness({ adapters: [new RadarrAdapter(keyed(7878), oneTag)] });
        await expect(Promise.resolve().then(() => h.call({ service: 'radarr', id: '15', tags: [''] }))).rejects.toThrow(/too_small/);
        expect(s.sent.some(x => x.method === 'PUT')).toBe(false);
    });

    it('refuses an empty profile or root folder', async () => {
        const h = harness();
        await expect(Promise.resolve().then(() => h.call({ service: 'radarr', id: '15', quality_profile: '', dry_run: true }))).rejects.toThrow(/too_small/);
        await expect(Promise.resolve().then(() => h.call({ service: 'radarr', id: '15', root_folder: '', dry_run: true }))).rejects.toThrow(/too_small/);
    });

    it('reads a repeated tag as one, so it does not pass for a set of two', async () => {
        const s = stack('movie', { ...MOVIE, tags: [1, 2] });
        const h = harness({ adapters: [new RadarrAdapter(keyed(7878), s.impl)] });
        const { structuredContent } = await apply(h, { service: 'radarr', id: '15', tags: ['4k', '4k'] });
        expect(structuredContent.applied).toBe(true);
        expect(s.sent.find(x => x.method === 'PUT')?.body).toMatchObject({ tags: [1], applyTags: 'replace' });
    });

    it('refuses an ambiguous tag rather than picking one', async () => {
        const h = harness();
        await expect(h.call({ service: 'radarr', id: '15', tags: ['nope'], dry_run: true })).rejects.toThrow(/4k/);
    });

    it('refuses a service that cannot update media', async () => {
        const h = harness({
            adapters: [
                {
                    id: 'jellyfin',
                    type: 'jellyfin',
                    testConnection: async () => ({ ok: true, service: 'jellyfin', latency_ms: 1 }),
                    getVersion: async () => '10'
                } as unknown as ServiceAdapter
            ]
        });
        await expect(h.call({ service: 'jellyfin', id: '15', monitored: false, dry_run: true })).rejects.toThrow(
            /cannot update media/i
        );
    });
});

describe('chooseOne', () => {
    it('refuses a blank request rather than letting it match every name', () => {
        for (const blank of ['', '  ']) {
            expect(() =>
                chooseOne([{ id: 4, name: 'HD-1080p', display: 'HD-1080p' }], blank, PROFILE_MATCH, p => p.name, 'quality profile', 'radarr')
            ).toThrow(/empty quality profile/);
        }
    });
});

describe('update_media create_missing_tags', () => {
    function tagWritableStack(opts: {
        resource?: 'movie' | 'series' | 'artist';
        current?: Record<string, unknown>;
        initialTags?: { id: number; label: string }[];
        failCreateOn?: string;
        failEditorPut?: boolean;
        failReadbackAfterPut?: boolean;
        failReverifyTags?: boolean;
        createResponse?: (label: string, nextId: number) => { row: { id: number; label: string }; res: Response };
        editorResponse?: () => Response;
        onTagCreated?: () => void;
    } = {}) {
        const resource = opts.resource ?? 'movie';
        const apiRoot = resource === 'artist' ? '/api/v1' : '/api/v3';
        const current =
            opts.current ??
            (resource === 'movie'
                ? { ...MOVIE, tags: [1] }
                : resource === 'series'
                  ? { ...SERIES, tags: [] }
                  : { id: 21, artistName: 'Artist 1', monitored: true, qualityProfileId: 4, metadataProfileId: 1, monitorNewItems: 'all', tags: [] });
        const tags = (opts.initialTags ?? TAGS).map(t => ({ ...t }));
        let nextId = Math.max(0, ...tags.map(t => t.id)) + 1;
        let putSucceeded = false;
        let createdAnyTag = false;
        const sent: { path: string; method: string; body: Record<string, unknown> | undefined }[] = [];

        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const method = init?.method ?? 'GET';
            const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
            sent.push({ path: url.pathname, method, body });

            if (url.pathname === `${apiRoot}/command` && method === 'GET') return jsonResponse([]);
            if (url.pathname === `${apiRoot}/qualityprofile` && method === 'GET') return jsonResponse(PROFILES);
            if (url.pathname === `${apiRoot}/tag` && method === 'GET') {
                if (createdAnyTag && opts.failReverifyTags) {
                    return jsonResponse({ message: 'reverify tag list failed' }, 500);
                }
                return jsonResponse(tags);
            }
            if (url.pathname === `${apiRoot}/tag` && method === 'POST') {
                const label = String(body?.['label'] ?? '');
                if (opts.failCreateOn !== undefined && label === opts.failCreateOn) {
                    return jsonResponse([{ propertyName: 'Label', errorMessage: 'Tag creation rejected' }], 400);
                }
                createdAnyTag = true;
                if (opts.createResponse !== undefined) {
                    const { row, res } = opts.createResponse(label, nextId++);
                    tags.push(row);
                    opts.onTagCreated?.();
                    return res;
                }
                const created = { id: nextId++, label };
                tags.push(created);
                opts.onTagCreated?.();
                return jsonResponse(created, apiRoot === '/api/v3' ? 201 : 200);
            }
            if (url.pathname === `${apiRoot}/${resource}/editor` && method === 'PUT') {
                if (opts.failEditorPut) return jsonResponse({ message: 'editor failed' }, 500);
                putSucceeded = true;
                if (Array.isArray(body?.['tags'])) current.tags = body['tags'];
                if (opts.editorResponse !== undefined) return opts.editorResponse();
                return jsonResponse(resource === 'artist' ? [current] : []);
            }
            if (url.pathname === `${apiRoot}/${resource}/${String(current.id)}` && method === 'GET') {
                if (putSucceeded && opts.failReadbackAfterPut) {
                    return jsonResponse({ message: 'temporary readback error' }, 503);
                }
                return jsonResponse(current);
            }
            return jsonResponse({ message: 'not found' }, 404);
        }) as unknown as typeof fetch;

        return { impl, sent, tags, current };
    }

    it('previews missing tag creations without writing, then creates and assigns on confirm', async () => {
        const s = tagWritableStack();
        const h = harness({ adapters: [new RadarrAdapter(keyed(7878), s.impl)] });

        const preview = await h.call({
            service: 'radarr',
            id: '15',
            tags: ['4k', 'prefer-4k', 'hdr-upgrade', 'prefer-4k'],
            create_missing_tags: true
        });
        expect(preview.structuredContent.applied).toBe(false);
        expect(preview.structuredContent.summary).toContain('Create 2 new tags and change the tags of');
        expect(preview.structuredContent.summary).toContain(fenceText('Heat', { service: 'radarr', field: 'title' }));
        expect(preview.structuredContent.effects[0]).toContain('Creates 2 new tags (prefer-4k, hdr-upgrade) on radarr.');
        expect(preview.structuredContent.effects[1]).toContain('prefer-4k (new), hdr-upgrade (new)');
        expect(s.sent.filter(r => r.method !== 'GET')).toEqual([]);

        const confirmed = await h.call({
            service: 'radarr',
            id: '15',
            tags: ['4k', 'prefer-4k', 'hdr-upgrade', 'prefer-4k'],
            create_missing_tags: true,
            confirm: preview.structuredContent.confirm_token
        });
        expect(confirmed.structuredContent.applied).toBe(true);
        expect(s.sent.filter(r => r.method === 'POST')).toEqual([
            { path: '/api/v3/tag', method: 'POST', body: { label: 'prefer-4k' } },
            { path: '/api/v3/tag', method: 'POST', body: { label: 'hdr-upgrade' } }
        ]);
        expect(s.sent.find(r => r.method === 'PUT')?.body).toMatchObject({
            movieIds: [15],
            tags: [1, 3, 4],
            applyTags: 'replace'
        });
    });

    it('works on an instance with no tags configured yet, matches strictly, and supports Lidarr /api/v1/tag + artist editor', async () => {
        const emptyStack = tagWritableStack({ resource: 'series', initialTags: [] });
        const hEmpty = harness({ adapters: [new SonarrAdapter(keyed(8989), emptyStack.impl)] });
        const res = await apply(hEmpty, {
            service: 'sonarr',
            id: '7',
            tags: ['keep'],
            create_missing_tags: true
        });
        expect(res.structuredContent.applied).toBe(true);
        expect(emptyStack.sent.find(r => r.method === 'POST')?.body).toEqual({ label: 'keep' });
        expect(emptyStack.sent.find(r => r.method === 'PUT')?.body).toMatchObject({ tags: [1], applyTags: 'replace' });

        // Lidarr artist create-and-assign via /api/v1/tag and /api/v1/artist/editor
        const lidarrStack = tagWritableStack({ resource: 'artist', initialTags: [] });
        const hLidarr = harness({ adapters: [new LidarrAdapter(keyed(8686), lidarrStack.impl)] });
        const lidarrRes = await apply(hLidarr, {
            service: 'lidarr',
            id: '21',
            tags: ['flac-only'],
            create_missing_tags: true
        });
        expect(lidarrRes.structuredContent.applied).toBe(true);
        expect(lidarrStack.sent.find(r => r.method === 'POST')).toEqual({
            path: '/api/v1/tag',
            method: 'POST',
            body: { label: 'flac-only' }
        });
        expect(lidarrStack.sent.find(r => r.method === 'PUT')).toEqual({
            path: '/api/v1/artist/editor',
            method: 'PUT',
            body: { artistIds: [21], tags: [1], applyTags: 'replace', moveFiles: false }
        });

        // '4k' must create '4k' instead of loosely matching existing '4k-hdr'.
        const strictStack = tagWritableStack({
            current: { ...MOVIE, tags: [] },
            initialTags: [{ id: 1, label: '4k-hdr' }]
        });
        const hStrict = harness({ adapters: [new RadarrAdapter(keyed(7878), strictStack.impl)] });
        const strictPreview = await hStrict.call({
            service: 'radarr',
            id: '15',
            tags: ['4k'],
            create_missing_tags: true,
            dry_run: true
        });
        expect(strictPreview.structuredContent.effects[0]).toContain('Creates new tag "4k"');
    });

    it('refuses invalid labels, unknown numeric ids, create_missing_tags without tags, and Lidarr bulk/policy calls', async () => {
        const s = tagWritableStack();
        const lidarrStack = tagWritableStack({ resource: 'artist' });
        const h = harness({
            adapters: [
                new RadarrAdapter(keyed(7878), s.impl),
                new LidarrAdapter(keyed(8686), lidarrStack.impl)
            ]
        });

        await expect(
            h.call({ service: 'radarr', id: '15', monitored: false, create_missing_tags: true })
        ).rejects.toThrow(/create_missing_tags requires `tags`/);
        await expect(
            h.call({ service: 'radarr', id: '15', tags: ['Bad_Label'], create_missing_tags: true })
        ).rejects.toThrow(/\^\[a-z0-9-\]\+\$/);
        await expect(
            h.call({ service: 'radarr', id: '15', tags: ['999'], create_missing_tags: true })
        ).rejects.toThrow(/has id "999"/);
        await expect(
            h.call({ service: 'lidarr', monitored: false, create_missing_tags: true })
        ).rejects.toThrow(/`create_missing_tags`/);
        await expect(
            h.call({ service: 'lidarr', id: '21', monitor_new_items: 'none', create_missing_tags: true })
        ).rejects.toThrow(/`create_missing_tags`/);
    });

    it('rejects confirmation if current item tags or missing tags change between preview and confirm', async () => {
        const s = tagWritableStack();
        const h = harness({ adapters: [new RadarrAdapter(keyed(7878), s.impl)] });

        // Another client adds tag #2 to the movie between preview and confirm.
        const tagPreview = await h.call({ service: 'radarr', id: '15', tags: ['4k', 'prefer-4k'], create_missing_tags: true });
        s.current.tags = [1, 2];
        const staleItem = await h.call({
            service: 'radarr',
            id: '15',
            tags: ['4k', 'prefer-4k'],
            create_missing_tags: true,
            confirm: tagPreview.structuredContent.confirm_token
        });
        expect(staleItem.structuredContent.applied).toBe(false);
        expect(s.sent.filter(r => r.method !== 'GET')).toEqual([]);

        // Another client creates the missing tag before confirm.
        const s2 = tagWritableStack();
        const h2 = harness({ adapters: [new RadarrAdapter(keyed(7878), s2.impl)] });
        const preview2 = await h2.call({
            service: 'radarr',
            id: '15',
            tags: ['4k', 'prefer-4k'],
            create_missing_tags: true
        });
        s2.tags.push({ id: 9, label: 'prefer-4k' });

        const mismatch = await h2.call({
            service: 'radarr',
            id: '15',
            tags: ['4k', 'prefer-4k'],
            create_missing_tags: true,
            confirm: preview2.structuredContent.confirm_token
        });
        expect(mismatch.structuredContent.applied).toBe(false);
        expect(s2.sent.filter(r => r.method === 'POST')).toEqual([]);
    });

    it('reports partial tag creation failures, editor PUT failures, and post-PUT readback failures accurately', async () => {
        // 2nd POST /tag fails after 1st succeeds: no PUT sent, library invalidated, no double prefix.
        const partialCreate = tagWritableStack({ failCreateOn: 'broken-tag' });
        const hPartial = harness({ adapters: [new RadarrAdapter(keyed(7878), partialCreate.impl)] });
        const partialErr = await apply(hPartial, {
            service: 'radarr',
            id: '15',
            tags: ['4k', 'prefer-4k', 'broken-tag'],
            create_missing_tags: true
        }).then(
            () => undefined,
            (e: unknown) => e as { detail?: string; remedy?: string }
        );
        expect(partialErr?.detail).toMatch(/^created .*prefer-4k.* \(id 3\), then failed creating tag "broken-tag": HTTP 400/);
        expect(partialErr?.remedy).toContain('item itself was not updated');
        expect(partialCreate.sent.filter(r => r.method === 'PUT')).toEqual([]);
        expect(hPartial.invalidate).toHaveBeenCalledTimes(1);

        // Editor PUT fails after tag creation: reports created tag and advises re-running update_media.
        const failPutStack = tagWritableStack({ failEditorPut: true });
        const hFail = harness({ adapters: [new RadarrAdapter(keyed(7878), failPutStack.impl)] });
        await expect(
            apply(hFail, { service: 'radarr', id: '15', tags: ['4k', 'prefer-4k'], create_missing_tags: true })
        ).rejects.toThrow(/created .*prefer-4k.* \(id 3\), then failed updating radarr:15/);
        expect(hFail.invalidate).toHaveBeenCalledTimes(1);

        // Editor PUT succeeds but readback GET fails: reports both accepted and advises checking get_media_details.
        const failReadback = tagWritableStack({ failReadbackAfterPut: true });
        const hReadback = harness({ adapters: [new RadarrAdapter(keyed(7878), failReadback.impl)] });
        await expect(
            apply(hReadback, { service: 'radarr', id: '15', tags: ['4k', 'prefer-4k'], create_missing_tags: true })
        ).rejects.toMatchObject({
            detail: expect.stringMatching(/created .*prefer-4k.* \(id 3\), and radarr accepted the update to radarr:15, but reading it back failed/),
            remedy: expect.stringContaining('Check get_media_details before retrying')
        });
        expect(hReadback.invalidate).toHaveBeenCalledTimes(1);
    });

    it('rejects confirmation when a tag is renamed before confirm, aborts on concurrent tag mutation during POST /tag, and resolves numeric ids ahead of numeric labels', async () => {
        // Tag #1 renamed from "4k" to "exclude" between preview and confirm -> stale token refused.
        const renameStack = tagWritableStack({ current: { ...MOVIE, tags: [] }, initialTags: [{ id: 1, label: '4k' }] });
        const hRename = harness({ adapters: [new RadarrAdapter(keyed(7878), renameStack.impl)] });
        const renamePreview = await hRename.call({ service: 'radarr', id: '15', tags: ['1'], create_missing_tags: true });
        renameStack.tags[0]!.label = 'exclude';
        const staleRename = await hRename.call({
            service: 'radarr',
            id: '15',
            tags: ['1'],
            create_missing_tags: true,
            confirm: renamePreview.structuredContent.confirm_token
        });
        expect(staleRename.structuredContent.applied).toBe(false);
        expect(renameStack.sent.filter(r => r.method !== 'GET')).toEqual([]);

        // External client adds tag #2 while POST /tag is running -> aborts before PUT /editor.
        const raceStack = tagWritableStack({
            onTagCreated: () => {
                raceStack.current.tags = [1, 2];
            }
        });
        const hRace = harness({ adapters: [new RadarrAdapter(keyed(7878), raceStack.impl)] });
        await expect(
            apply(hRace, { service: 'radarr', id: '15', tags: ['4k', 'prefer-4k'], create_missing_tags: true })
        ).rejects.toMatchObject({
            kind: 'InvalidRequest',
            detail: expect.stringMatching(/created .*prefer-4k.* \(id 3\), but radarr:15's tags changed before the update could be applied/),
            remedy: expect.stringContaining('Preview update_media again')
        });
        expect(raceStack.sent.filter(r => r.method === 'PUT')).toEqual([]);
        expect(hRace.invalidate).toHaveBeenCalledTimes(1);

        // External client renames an existing tag while POST /tag is running -> aborts before PUT /editor.
        const tagDefRace = tagWritableStack({
            onTagCreated: () => {
                tagDefRace.tags[0]!.label = 'exclude';
            }
        });
        const hTagDefRace = harness({ adapters: [new RadarrAdapter(keyed(7878), tagDefRace.impl)] });
        await expect(
            apply(hTagDefRace, { service: 'radarr', id: '15', tags: ['4k', 'prefer-4k'], create_missing_tags: true })
        ).rejects.toMatchObject({
            kind: 'InvalidRequest',
            detail: expect.stringMatching(/created .*prefer-4k.* \(id 3\), but one or more referenced tags were renamed or deleted on radarr/),
            remedy: expect.stringContaining('Preview update_media again')
        });
        expect(tagDefRace.sent.filter(r => r.method === 'PUT')).toEqual([]);
        expect(hTagDefRace.invalidate).toHaveBeenCalledTimes(1);

        // Newly created tag renamed concurrently before POST /tag response is serialized -> aborted against requested label.
        const postRenameRace = tagWritableStack({
            createResponse: (_label, id) => {
                const row = { id, label: 'exclude' };
                return { row, res: jsonResponse(row, 201) };
            }
        });
        const hPostRenameRace = harness({ adapters: [new RadarrAdapter(keyed(7878), postRenameRace.impl)] });
        await expect(
            apply(hPostRenameRace, { service: 'radarr', id: '15', tags: ['4k', 'prefer-4k'], create_missing_tags: true })
        ).rejects.toMatchObject({
            kind: 'InvalidRequest',
            detail: expect.stringMatching(/one or more referenced tags were renamed or deleted on radarr/),
            remedy: expect.stringContaining('Preview update_media again')
        });
        expect(postRenameRace.sent.filter(r => r.method === 'PUT')).toEqual([]);
        expect(hPostRenameRace.invalidate).toHaveBeenCalledTimes(1);

        // Re-verify GET fails after POST /tag -> aborts before PUT, keeps status, and reports item untouched.
        const reverifyFail = tagWritableStack({ failReverifyTags: true });
        const hReverifyFail = harness({ adapters: [new RadarrAdapter(keyed(7878), reverifyFail.impl)] });
        await expect(
            apply(hReverifyFail, { service: 'radarr', id: '15', tags: ['4k', 'prefer-4k'], create_missing_tags: true })
        ).rejects.toMatchObject({
            status: 500,
            detail: expect.stringMatching(/created .*prefer-4k.* \(id 3\), then failed re-verifying radarr:15 before updating/),
            remedy: expect.stringContaining('item itself was not updated')
        });
        expect(reverifyFail.sent.filter(r => r.method === 'PUT')).toEqual([]);
        expect(hReverifyFail.invalidate).toHaveBeenCalledTimes(1);

        // Uncertain transport failures (504 and 503) on PUT /editor after POST /tag -> mark ambiguous and warn before retrying.
        for (const status of [504, 503] as const) {
            const timeoutPut = tagWritableStack({
                editorResponse: () => jsonResponse({ message: 'upstream unavailable' }, status)
            });
            const hTimeoutPut = harness({ adapters: [new RadarrAdapter(keyed(7878), timeoutPut.impl)] });
            await expect(
                apply(hTimeoutPut, { service: 'radarr', id: '15', tags: ['4k', 'prefer-4k'], create_missing_tags: true })
            ).rejects.toMatchObject({
                ambiguous: true,
                status,
                detail: expect.stringMatching(/created .*prefer-4k.* \(id 3\), then updating radarr:15 ended with an uncertain outcome/),
                remedy: expect.stringContaining('Check get_media_details before retrying')
            });
            expect(hTimeoutPut.invalidate).toHaveBeenCalledTimes(1);
        }

        // Numeric request "1" resolves tag id 1 even when another tag has label "1".
        const numStack = tagWritableStack({
            current: { ...MOVIE, tags: [] },
            initialTags: [
                { id: 1, label: 'keep' },
                { id: 2, label: '1' }
            ]
        });
        const hNum = harness({ adapters: [new RadarrAdapter(keyed(7878), numStack.impl)] });
        const numRes = await apply(hNum, { service: 'radarr', id: '15', tags: ['1'], create_missing_tags: true });
        expect(numRes.structuredContent.applied).toBe(true);
        expect(numStack.sent.find(r => r.method === 'PUT')?.body).toMatchObject({ tags: [1], applyTags: 'replace' });
    });

    it('handles plain Radarr readback failures and Lidarr unreadable 2xx / empty-list readback fallbacks', async () => {
        // Plain Radarr profile update (no tags created) where GET readback fails after accepted PUT.
        const plainReadback = tagWritableStack({ failReadbackAfterPut: true });
        const hPlain = harness({ adapters: [new RadarrAdapter(keyed(7878), plainReadback.impl)] });
        await expect(
            apply(hPlain, { service: 'radarr', id: '15', quality_profile: 'Ultra-HD' })
        ).rejects.toMatchObject({
            detail: expect.stringMatching(/radarr accepted the update to movie #15, but reading it back failed/),
            remedy: expect.stringContaining('Check get_media_details before retrying')
        });
        expect(hPlain.invalidate).toHaveBeenCalledTimes(1);

        // Lidarr editor returns 202 with non-JSON body, then GET fallback succeeds.
        const lidarrUnreadableOk = tagWritableStack({
            resource: 'artist',
            editorResponse: () => new Response('accepted', { status: 202 })
        });
        const hLidarrOk = harness({ adapters: [new LidarrAdapter(keyed(8686), lidarrUnreadableOk.impl)] });
        const okRes = await apply(hLidarrOk, { service: 'lidarr', id: '21', tags: ['flac-only'], create_missing_tags: true });
        expect(okRes.structuredContent.applied).toBe(true);

        // Lidarr editor returns unreadable 202 and GET fallback fails -> accepted-update readback error.
        const lidarrUnreadableFail = tagWritableStack({
            resource: 'artist',
            editorResponse: () => new Response('accepted', { status: 202 }),
            failReadbackAfterPut: true
        });
        const hLidarrUnreadableFail = harness({ adapters: [new LidarrAdapter(keyed(8686), lidarrUnreadableFail.impl)] });
        await expect(
            apply(hLidarrUnreadableFail, { service: 'lidarr', id: '21', monitored: false })
        ).rejects.toMatchObject({
            detail: expect.stringMatching(/lidarr accepted the update to artist #21, but reading it back failed/),
            remedy: expect.stringContaining('Check get_media_details before retrying')
        });
        expect(hLidarrUnreadableFail.invalidate).toHaveBeenCalledTimes(1);

        // Lidarr editor returns empty list and GET fallback fails -> accepted-update readback error.
        const lidarrFallbackFail = tagWritableStack({
            resource: 'artist',
            editorResponse: () => jsonResponse([], 202),
            failReadbackAfterPut: true
        });
        const hLidarrFail = harness({ adapters: [new LidarrAdapter(keyed(8686), lidarrFallbackFail.impl)] });
        await expect(
            apply(hLidarrFail, { service: 'lidarr', id: '21', monitored: false })
        ).rejects.toMatchObject({
            detail: expect.stringMatching(/lidarr accepted the update to artist #21, but reading it back failed/),
            remedy: expect.stringContaining('Check get_media_details before retrying')
        });
        expect(hLidarrFail.invalidate).toHaveBeenCalledTimes(1);
    });
});
