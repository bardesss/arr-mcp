import { instancesOf } from './helpers/instances.ts';
import { describe, expect, it, vi } from 'vitest';
import type * as z from 'zod/v4';
import type { AnyServiceConfig, KeyedServiceConfig } from '../src/config/schema.ts';
import { WriteAudit } from '../src/core/audit.ts';
import { ConfirmTokens } from '../src/core/confirm.ts';
import { permissionSourceFrom } from '../src/core/permissions.ts';
import { unfence } from '../src/core/fence.ts';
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

type StackOptions = { tags?: { id: number; label: string }[]; editorStatus?: number; refuseLabel?: string };

function stack(resource: 'movie' | 'series' = 'movie', current: Record<string, unknown> = MOVIE, opts: StackOptions = {}) {
    let nextTagId = 50;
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
        // Not recorded: no tag has been created on a live instance. The spec answers a
        // `TagResource`, and `TagService.Add` stores the label in lower case.
        if (url.pathname === '/api/v3/tag' && method === 'POST') {
            const { label } = JSON.parse(String(init?.body)) as { label: string };
            if (label === opts.refuseLabel) return jsonResponse({ message: 'no' }, 500);
            return jsonResponse({ id: nextTagId++, label: label.toLowerCase() }, 201);
        }
        if (url.pathname === '/api/v3/tag') return jsonResponse(opts.tags ?? TAGS);
        // Not recorded: the specs give the editor PUT a bare 200 with no schema, and the
        // code discards the body and reads the item back, so its shape is never read.
        if (url.pathname === `/api/v3/${resource}/editor` && method === 'PUT') return jsonResponse([], opts.editorStatus ?? 200);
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
            permissions: permissionSourceFrom(instancesOf({ radarr: tiered(true), sonarr: tiered(true) })),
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

    it('says that monitoring starts no search', async () => {
        const s = stack('movie', { ...MOVIE, monitored: false });
        const h = harness({ adapters: [new RadarrAdapter(keyed(7878), s.impl)] });
        const { structuredContent } = await h.call({ service: 'radarr', id: '15', monitored: true });
        expect(structuredContent.effects.join(' ')).toMatch(/starts no search.*trigger_search/);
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
        await apply(h, { service: 'radarr', id: '15', tags: ['4k'] });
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

describe('update_media naming the current tags', () => {
    const effects = async (current: Record<string, unknown>, tags: string[]) => {
        const s = stack('movie', current);
        const h = harness({ adapters: [new RadarrAdapter(keyed(7878), s.impl)] });
        const { structuredContent } = await h.call({ service: 'radarr', id: '15', tags });
        return { text: unfence(structuredContent.effects.join(' ')), sent: s.sent };
    };

    it('names the current tags next to the new ones, without another request', async () => {
        const { text, sent } = await effects({ ...MOVIE, tags: [1, 2] }, ['kids']);
        expect(text).toBe('Sets the tags to kids, replacing the current ones: 4k, kids.');
        expect(sent.map(x => x.path).sort()).toEqual(['/api/v3/movie/15', '/api/v3/tag']);
    });

    it('says so when the item has none', async () => {
        const { text } = await effects(MOVIE, ['kids']);
        expect(text).toBe('Sets the tags to kids. It has none now.');
    });

    it('names what clearing removes', async () => {
        const { text } = await effects({ ...MOVIE, tags: [1, 2] }, []);
        expect(text).toBe('Removes every tag: 4k, kids.');
    });

    it('gives the id of a current tag the instance does not list', async () => {
        const { text } = await effects({ ...MOVIE, tags: [2, 9] }, ['4k']);
        expect(text).toBe('Sets the tags to 4k, replacing the current ones: kids, tag id 9.');
    });
});

describe('update_media creating tags', () => {
    const radarr = (current: Record<string, unknown> = MOVIE, opts: StackOptions = {}) => {
        const s = stack('movie', current, opts);
        return { h: harness({ adapters: [new RadarrAdapter(keyed(7878), s.impl)] }), sent: s.sent };
    };
    const writes = (sent: ReturnType<typeof stack>['sent']) =>
        sent.filter(x => x.method !== 'GET').map(x => ({ call: `${x.method} ${x.path}`, body: x.body }));

    it.each([
        ['radarr', 'movie', MOVIE, 'movieIds', RadarrAdapter],
        ['sonarr', 'series', SERIES, 'seriesIds', SonarrAdapter]
    ] as const)('creates the tag on %s at the confirm, then sets it', async (service, resource, item, ids, Adapter) => {
        const s = stack(resource, { ...item, tags: [2] });
        const h = harness({ adapters: [new Adapter(keyed(7878), s.impl)] });
        const args = { service, id: String(item.id), tags: ['kids', 'Anime-Dub'], create_tags: true };

        const preview = await h.call(args);
        expect(unfence(preview.structuredContent.effects.join(' '))).toBe(
            `Creates the tag anime-dub on ${service}. Sets the tags to kids, anime-dub, replacing the current ones: kids.`
        );
        expect(preview.structuredContent.summary).toContain('Create the tag anime-dub, then change the tags of');
        expect(writes(s.sent)).toEqual([]);

        const done = await h.call({ ...args, confirm: preview.structuredContent.confirm_token });
        expect(done.structuredContent.applied).toBe(true);
        expect(writes(s.sent)).toEqual([
            { call: 'POST /api/v3/tag', body: { label: 'anime-dub' } },
            { call: `PUT /api/v3/${resource}/editor`, body: { [ids]: [item.id], tags: [2, 50], applyTags: 'replace', moveFiles: false } }
        ]);
    });

    it.each([
        ['radarr', 'movie', MOVIE, RadarrAdapter],
        ['sonarr', 'series', SERIES, SonarrAdapter]
    ] as const)('refuses a typo on %s with the option off', async (service, resource, item, Adapter) => {
        const s = stack(resource, item);
        const h = harness({ adapters: [new Adapter(keyed(7878), s.impl)] });
        await expect(h.call({ service, id: String(item.id), tags: ['kidz'] })).rejects.toThrow(/no tag on \w+ matches "kidz"/);
        expect(writes(s.sent)).toEqual([]);
    });

    it('creates a label that is only part of an existing one, instead of using that one', async () => {
        const { h, sent } = radarr();
        await apply(h, { service: 'radarr', id: '15', tags: ['kid'], create_tags: true });
        expect(writes(sent)[0]).toEqual({ call: 'POST /api/v3/tag', body: { label: 'kid' } });
    });

    it('creates one tag for a label given twice, on an instance with no tags at all', async () => {
        const { h, sent } = radarr(MOVIE, { tags: [] });
        await apply(h, { service: 'radarr', id: '15', tags: ['New', ' new '], create_tags: true });
        expect(writes(sent).map(w => w.call)).toEqual(['POST /api/v3/tag', 'PUT /api/v3/movie/editor']);
    });

    it('creates nothing when every tag exists', async () => {
        const { h, sent } = radarr();
        await apply(h, { service: 'radarr', id: '15', tags: ['KIDS'], create_tags: true });
        expect(writes(sent).map(w => w.call)).toEqual(['PUT /api/v3/movie/editor']);
    });

    it('refuses a number, which is always an id', async () => {
        const { h } = radarr();
        await expect(h.call({ service: 'radarr', id: '15', tags: ['99'], create_tags: true })).rejects.toThrow(/no tag on radarr matches "99"/);
    });

    it('refuses a label the service would not take, before anything is created', async () => {
        const { h, sent } = radarr();
        await expect(h.call({ service: 'radarr', id: '15', tags: ['ok', 'my tag'], create_tags: true })).rejects.toThrow(/"my tag".*a-z, 0-9 and -/);
        expect(writes(sent)).toEqual([]);
    });

    it('refuses create_tags without tags', async () => {
        const { h } = radarr();
        await expect(h.call({ service: 'radarr', id: '15', monitored: false, create_tags: true })).rejects.toThrow(/`create_tags` needs `tags`/);
    });

    it('says the tag was created when the update then fails', async () => {
        const { h, sent } = radarr(MOVIE, { editorStatus: 500 });
        await expect(apply(h, { service: 'radarr', id: '15', tags: ['new'], create_tags: true })).rejects.toMatchObject({
            kind: 'UpstreamError',
            status: 500,
            message: expect.stringMatching(/HTTP 500 at \/api\/v3\/movie\/editor.*created the tag new.*still there.*may not have been changed/)
        });
        expect(writes(sent).map(w => w.call)).toEqual(['POST /api/v3/tag', 'PUT /api/v3/movie/editor']);
    });

    it('names the tags already created when a later one fails, and leaves the item alone', async () => {
        const { h, sent } = radarr(MOVIE, { refuseLabel: 'two' });
        await expect(apply(h, { service: 'radarr', id: '15', tags: ['one', 'two'], create_tags: true })).rejects.toThrow(
            /HTTP 500 at \/api\/v3\/tag.*created the tag one\b/
        );
        expect(writes(sent).map(w => w.call)).toEqual(['POST /api/v3/tag', 'POST /api/v3/tag']);
    });

    it('reports a plain failure when no tag was created', async () => {
        const { h } = radarr(MOVIE, { refuseLabel: 'one' });
        await expect(apply(h, { service: 'radarr', id: '15', tags: ['one'], create_tags: true })).rejects.toThrow(/^radarr upstream error: HTTP 500 at \/api\/v3\/tag$/);
    });

    it('refuses an answer that carries no id', async () => {
        const noId = (async () => jsonResponse({ label: 'one' }, 201)) as unknown as typeof fetch;
        await expect(new RadarrAdapter(keyed(7878), noId).createTag('one')).rejects.toThrow(/without an id/);
    });
});

describe('update_media incremental tags (add_tags and remove_tags)', () => {
    const writes = (sent: ReturnType<typeof stack>['sent']) =>
        sent.filter(x => x.method !== 'GET').map(x => ({ call: `${x.method} ${x.path}`, body: x.body }));

    it.each([
        {
            name: 'adds a tag while keeping existing ones on Radarr',
            service: 'radarr' as const,
            resource: 'movie' as const,
            item: { ...MOVIE, tags: [2] },
            Adapter: RadarrAdapter,
            extra: { add_tags: ['4k'] },
            expectedEffect: 'Adds the tag 4k, keeping the current ones: kids.',
            expectedBody: { movieIds: [15], tags: [1], applyTags: 'add', moveFiles: false }
        },
        {
            name: 'adds a tag when the item has none on Sonarr',
            service: 'sonarr' as const,
            resource: 'series' as const,
            item: { ...SERIES, tags: [] },
            Adapter: SonarrAdapter,
            extra: { add_tags: ['4k', '4k'] },
            expectedEffect: 'Adds the tag 4k. It has none now.',
            expectedBody: { seriesIds: [7], tags: [1], applyTags: 'add', moveFiles: false }
        },
        {
            name: 'only previews and sends tags not already on the item',
            service: 'radarr' as const,
            resource: 'movie' as const,
            item: { ...MOVIE, tags: [2] },
            Adapter: RadarrAdapter,
            extra: { add_tags: ['kids', '4k'] },
            expectedEffect: 'Adds the tag 4k, keeping the current ones: kids.',
            expectedBody: { movieIds: [15], tags: [1], applyTags: 'add', moveFiles: false }
        },
        {
            name: 'removes a tag while keeping unrelated ones on Radarr',
            service: 'radarr' as const,
            resource: 'movie' as const,
            item: { ...MOVIE, tags: [1, 2] },
            Adapter: RadarrAdapter,
            extra: { remove_tags: ['4k'] },
            expectedEffect: 'Removes the tag 4k, keeping the remaining ones: kids.',
            expectedBody: { movieIds: [15], tags: [1], applyTags: 'remove', moveFiles: false }
        },
        {
            name: 'names an unlisted remaining tag by id when removing another',
            service: 'radarr' as const,
            resource: 'movie' as const,
            item: { ...MOVIE, tags: [1, 9] },
            Adapter: RadarrAdapter,
            extra: { remove_tags: ['4k'] },
            expectedEffect: 'Removes the tag 4k, keeping the remaining ones: tag id 9.',
            expectedBody: { movieIds: [15], tags: [1], applyTags: 'remove', moveFiles: false }
        },
        {
            name: 'says none left when removing the last tag on Sonarr',
            service: 'sonarr' as const,
            resource: 'series' as const,
            item: { ...SERIES, tags: [1] },
            Adapter: SonarrAdapter,
            extra: { remove_tags: ['4k', 'kids'] },
            expectedEffect: 'Removes the tag 4k. It will have none left.',
            expectedBody: { seriesIds: [7], tags: [1], applyTags: 'remove', moveFiles: false }
        }
    ])('$name', async ({ service, resource, item, Adapter, extra, expectedEffect, expectedBody }) => {
        const s = stack(resource, item);
        const h = harness({ adapters: [new Adapter(keyed(7878), s.impl)] });
        const args = { service, id: String(item.id), ...extra };

        const preview = await h.call(args);
        expect(unfence(preview.structuredContent.effects.join(' '))).toBe(expectedEffect);
        expect(writes(s.sent)).toEqual([]);

        const done = await h.call({ ...args, confirm: preview.structuredContent.confirm_token });
        expect(done.structuredContent.applied).toBe(true);
        expect(writes(s.sent)).toEqual([{ call: `PUT /api/v3/${resource}/editor`, body: expectedBody }]);
    });

    it.each([
        ['add_tags already present', { ...MOVIE, tags: [1, 2] }, { add_tags: ['4k'] }],
        ['remove_tags already absent', { ...MOVIE, tags: [2] }, { remove_tags: ['4k'] }],
        ['remove_tags on item with no tags', MOVIE, { remove_tags: ['4k'] }]
    ] as const)('is a no-op when %s', async (_name, item, extra) => {
        const s = stack('movie', item);
        const h = harness({ adapters: [new RadarrAdapter(keyed(7878), s.impl)] });
        const { structuredContent } = await h.call({ service: 'radarr', id: '15', ...extra });
        expect(structuredContent.noop).toBe(true);
        expect(structuredContent.confirm_token).toBeUndefined();
        expect(writes(s.sent)).toEqual([]);
    });

    it('omits tags from the PUT when incremental tags are already satisfied alongside another change', async () => {
        const s = stack('movie', { ...MOVIE, tags: [1] });
        const h = harness({ adapters: [new RadarrAdapter(keyed(7878), s.impl)] });
        const done = await apply(h, { service: 'radarr', id: '15', add_tags: ['4k'], monitored: false });
        expect(done.structuredContent.applied).toBe(true);
        expect(writes(s.sent)).toEqual([
            { call: 'PUT /api/v3/movie/editor', body: { movieIds: [15], monitored: false, moveFiles: false } }
        ]);
    });

    it('refuses an add_tags token for a replace that lands on the same tag ids', async () => {
        const s = stack('movie', { ...MOVIE, tags: [2] });
        const h = harness({ adapters: [new RadarrAdapter(keyed(7878), s.impl)] });
        const preview = await h.call({ service: 'radarr', id: '15', add_tags: ['4k'] });
        const swapped = await h.call({
            service: 'radarr',
            id: '15',
            tags: ['4k'],
            confirm: preview.structuredContent.confirm_token
        });
        expect(swapped.structuredContent.confirm_error).toContain('different operation or different arguments');
        expect(writes(s.sent)).toEqual([]);
    });

    it.each([
        ['radarr', 'movie', MOVIE, 'movieIds', RadarrAdapter],
        ['sonarr', 'series', SERIES, 'seriesIds', SonarrAdapter]
    ] as const)('creates missing tags with create_tags + add_tags on %s then sends applyTags: add', async (service, resource, item, idsField, Adapter) => {
        const s = stack(resource, { ...item, tags: [2] });
        const h = harness({ adapters: [new Adapter(keyed(7878), s.impl)] });
        const args = { service, id: String(item.id), add_tags: ['kids', 'Sci-Fi'], create_tags: true };

        const preview = await h.call(args);
        expect(unfence(preview.structuredContent.effects.join(' '))).toBe(
            `Creates the tag sci-fi on ${service}. Adds the tag sci-fi, keeping the current ones: kids.`
        );
        expect(preview.structuredContent.summary).toContain('Create the tag sci-fi, then change the tags of');
        expect(writes(s.sent)).toEqual([]);

        const done = await h.call({ ...args, confirm: preview.structuredContent.confirm_token });
        expect(done.structuredContent.applied).toBe(true);
        expect(writes(s.sent)).toEqual([
            { call: 'POST /api/v3/tag', body: { label: 'sci-fi' } },
            { call: `PUT /api/v3/${resource}/editor`, body: { [idsField]: [item.id], tags: [50], applyTags: 'add', moveFiles: false } }
        ]);
    });

    it('reports the created tag if the add_tags editor PUT fails', async () => {
        const s = stack('movie', { ...MOVIE, tags: [2] }, { editorStatus: 500 });
        const h = harness({ adapters: [new RadarrAdapter(keyed(7878), s.impl)] });
        await expect(apply(h, { service: 'radarr', id: '15', add_tags: ['new'], create_tags: true })).rejects.toMatchObject({
            kind: 'UpstreamError',
            status: 500,
            message: expect.stringMatching(/created the tag new.*still there/)
        });
    });

    it.each([
        ['tags and add_tags', { tags: ['4k'], add_tags: ['kids'] }, /only one of `tags`, `add_tags` or `remove_tags`/],
        ['tags and remove_tags', { tags: ['4k'], remove_tags: ['kids'] }, /only one of `tags`, `add_tags` or `remove_tags`/],
        ['add_tags and remove_tags', { add_tags: ['4k'], remove_tags: ['kids'] }, /only one of `tags`, `add_tags` or `remove_tags`/],
        ['all three tag modes', { tags: ['4k'], add_tags: ['kids'], remove_tags: ['kids'] }, /only one of `tags`, `add_tags` or `remove_tags`/],
        ['create_tags with remove_tags', { remove_tags: ['kids'], create_tags: true }, /`create_tags` needs `tags` or `add_tags`/],
        ['unknown tag in add_tags without create_tags', { add_tags: ['nope'] }, /no tag on radarr matches "nope"/],
        ['unknown tag in remove_tags', { remove_tags: ['nope'] }, /no tag on radarr matches "nope"/],
        ['empty add_tags', { add_tags: [] }, /too_small/],
        ['empty remove_tags', { remove_tags: [] }, /too_small/]
    ] as const)('refuses %s', async (_name, extra, pattern) => {
        const s = stack('movie', { ...MOVIE, tags: [2] });
        const h = harness({ adapters: [new RadarrAdapter(keyed(7878), s.impl)] });
        await expect(Promise.resolve().then(() => h.call({ service: 'radarr', id: '15', ...extra }))).rejects.toThrow(pattern);
        expect(writes(s.sent)).toEqual([]);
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
