import { readFileSync } from 'node:fs';
import { join } from 'node:path';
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
import { registerManageTag } from '../src/tools/manageTag.ts';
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

type TagRow = { id: number; label: string };
type TagDetailRow = Record<string, unknown> & { id: number; label: string };

type SentReq = { path: string; method: string; body: Record<string, unknown> | undefined };

function mockArr(opts: {
    apiRoot?: '/api/v3' | '/api/v1';
    tags?: TagRow[];
    details?: TagDetailRow[];
    failCreateOn?: string;
    failRenameStatus?: number;
    failDeleteStatus?: number;
    createResponse?: (label: string, nextId: number) => Response;
    renameResponse?: () => Response;
} = {}) {
    const apiRoot = opts.apiRoot ?? '/api/v3';
    const tags: TagRow[] = [...(opts.tags ?? [{ id: 1, label: '4k' }, { id: 2, label: 'kids' }])];
    const details: TagDetailRow[] = [
        ...(opts.details ?? [
            { id: 1, label: '4k', movieIds: [10, 20], indexerIds: [3], notificationIds: [7] },
            { id: 2, label: 'kids', movieIds: [] }
        ])
    ];
    let nextId = Math.max(0, ...tags.map(t => t.id), ...details.map(d => d.id)) + 1;
    const sent: SentReq[] = [];

    const impl = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
        sent.push({ path: url.pathname, method, body });

        if (url.pathname === `${apiRoot}/movie` && method === 'GET') {
            return jsonResponse([]);
        }
        if (url.pathname === `${apiRoot}/tag` && method === 'GET') {
            return jsonResponse(tags);
        }
        if (url.pathname === `${apiRoot}/tag/detail` && method === 'GET') {
            return jsonResponse(details);
        }
        if (url.pathname === `${apiRoot}/tag` && method === 'POST') {
            const label = String(body?.['label'] ?? '');
            if (opts.failCreateOn !== undefined && label === opts.failCreateOn) {
                return jsonResponse([{ propertyName: 'Label', errorMessage: 'Simulated create failure' }], 400);
            }
            if (opts.createResponse !== undefined) {
                return opts.createResponse(label, nextId++);
            }
            const created = { id: nextId++, label };
            tags.push(created);
            details.push({ id: created.id, label: created.label });
            return jsonResponse(created, apiRoot === '/api/v3' ? 201 : 200);
        }
        const tagIdMatch = new RegExp(`^${apiRoot}/tag/(\\d+)$`).exec(url.pathname);
        if (tagIdMatch !== null && method === 'PUT') {
            if (opts.renameResponse !== undefined) {
                return opts.renameResponse();
            }
            if (opts.failRenameStatus !== undefined) {
                return jsonResponse([{ propertyName: 'Label', errorMessage: 'Duplicate tag label' }], opts.failRenameStatus);
            }
            const id = Number(tagIdMatch[1]);
            const label = String(body?.['label'] ?? '');
            const existing = tags.find(t => t.id === id);
            if (existing !== undefined) existing.label = label;
            const detail = details.find(d => d.id === id);
            if (detail !== undefined) detail.label = label;
            return jsonResponse({ id, label }, 200);
        }
        if (tagIdMatch !== null && method === 'DELETE') {
            if (opts.failDeleteStatus !== undefined) {
                return jsonResponse({ message: 'Tag cannot be deleted since it is still in use' }, opts.failDeleteStatus);
            }
            const id = Number(tagIdMatch[1]);
            const idx = tags.findIndex(t => t.id === id);
            if (idx >= 0) tags.splice(idx, 1);
            const dIdx = details.findIndex(d => d.id === id);
            if (dIdx >= 0) details.splice(dIdx, 1);
            return new Response(null, { status: 200 });
        }
        return jsonResponse({ message: 'not found' }, 404);
    }) as unknown as typeof fetch;

    return { impl, sent, tags, details };
}

type Call = (args: Record<string, unknown>) => Promise<{
    content: { type: 'text'; text: string }[];
    structuredContent: WriteToolResult;
}>;

function harness(opts: {
    adapters?: ServiceAdapter[];
    permissions?: Record<string, AnyServiceConfig>;
} = {}) {
    const defaultMock = mockArr();
    const adapters = opts.adapters ?? [new RadarrAdapter(keyed(7878), defaultMock.impl)];
    const permissions = opts.permissions ?? {
        radarr: tiered(true, true),
        sonarr: tiered(true, true),
        lidarr: tiered(true, true)
    };

    let call: Call = () => Promise.reject(new Error('not registered'));
    const server = {
        registerTool(_n: string, config: { inputSchema: z.ZodObject }, handler: Call) {
            call = args => handler(config.inputSchema.parse(args) as Record<string, unknown>);
        }
    };

    const invalidate = vi.fn();
    registerManageTag(
        server as never,
        {
            permissions: permissionSourceFrom(instancesOf(permissions)),
            confirm: new ConfirmTokens(),
            audit: WriteAudit.ephemeral(),
            library: { invalidate } as unknown as LibraryLoader
        },
        adapters
    );

    return { call: (a: Record<string, unknown>) => call(a), invalidate, mock: defaultMock };
}

async function apply(h: ReturnType<typeof harness>, args: Record<string, unknown>) {
    const first = await h.call(args);
    return h.call({ ...args, confirm: first.structuredContent.confirm_token });
}

describe('manage_tag create', () => {
    it('previews and creates a single tag on Radarr without writing during preview', async () => {
        const m = mockArr();
        const h = harness({ adapters: [new RadarrAdapter(keyed(7878), m.impl)] });

        const preview = await h.call({ service: 'radarr', action: 'create', label: 'keep' });
        expect(preview.structuredContent.applied).toBe(false);
        expect(preview.structuredContent.tier).toBe('safe');
        expect(preview.structuredContent.summary).toContain('Create tag "keep" on radarr');
        expect(m.sent.filter(r => r.method !== 'GET')).toEqual([]);

        const confirmed = await h.call({
            service: 'radarr',
            action: 'create',
            label: 'keep',
            confirm: preview.structuredContent.confirm_token
        });
        expect(confirmed.structuredContent.applied).toBe(true);
        expect(confirmed.content[0]?.text).toContain('(id 3)');
        expect(m.sent.find(r => r.method === 'POST')).toEqual({
            path: '/api/v3/tag',
            method: 'POST',
            body: { label: 'keep' }
        });
        expect(h.invalidate).toHaveBeenCalledTimes(1);
    });

    it('supports batch creation, deduplicates input, and skips existing tags on Sonarr and Lidarr', async () => {
        const sonarrMock = mockArr({ apiRoot: '/api/v3', tags: [{ id: 1, label: 'keep' }] });
        const lidarrMock = mockArr({ apiRoot: '/api/v1', tags: [] });
        const h = harness({
            adapters: [
                new SonarrAdapter(keyed(8989), sonarrMock.impl),
                new LidarrAdapter(keyed(8686), lidarrMock.impl)
            ]
        });

        const preview = await h.call({
            service: 'sonarr',
            action: 'create',
            labels: ['keep', 'prefer-4k', 'hdr-upgrade', 'prefer-4k']
        });
        expect(preview.structuredContent.summary).toContain('Create 2 tags on sonarr: prefer-4k, hdr-upgrade');
        expect(preview.structuredContent.effects.join(' ')).toContain('Skips 1 already existing tag');
        expect(preview.structuredContent.effects.join(' ')).toContain(fenceText('keep', { service: 'sonarr', field: 'label' }));

        const confirmed = await h.call({
            service: 'sonarr',
            action: 'create',
            labels: ['keep', 'prefer-4k', 'hdr-upgrade', 'prefer-4k'],
            confirm: preview.structuredContent.confirm_token
        });
        expect(confirmed.structuredContent.applied).toBe(true);
        const posts = sonarrMock.sent.filter(r => r.method === 'POST');
        expect(posts).toEqual([
            { path: '/api/v3/tag', method: 'POST', body: { label: 'prefer-4k' } },
            { path: '/api/v3/tag', method: 'POST', body: { label: 'hdr-upgrade' } }
        ]);

        const lidarrResult = await apply(h, { service: 'lidarr', action: 'create', labels: ['flac-only', '2026'] });
        expect(lidarrResult.structuredContent.applied).toBe(true);
        expect(lidarrMock.sent.filter(r => r.method === 'POST')).toEqual([
            { path: '/api/v1/tag', method: 'POST', body: { label: 'flac-only' } },
            { path: '/api/v1/tag', method: 'POST', body: { label: '2026' } }
        ]);
    });

    it('returns a no-op when every requested tag already exists', async () => {
        const m = mockArr({ tags: [{ id: 1, label: '4k' }, { id: 2, label: 'kids' }] });
        const h = harness({ adapters: [new RadarrAdapter(keyed(7878), m.impl)] });

        const single = await h.call({ service: 'radarr', action: 'create', label: '4k' });
        expect(single.structuredContent.noop).toBe(true);
        expect(single.structuredContent.confirm_token).toBeUndefined();

        const batch = await h.call({ service: 'radarr', action: 'create', labels: ['4k', 'kids'] });
        expect(batch.structuredContent.noop).toBe(true);
        expect(m.sent.filter(r => r.method === 'POST')).toEqual([]);
    });

    it('validates the *arr tag format and refuses invalid labels or mismatched params', async () => {
        const h = harness();
        for (const bad of ['Keep', 'prefer 4k', 'prefer_4k', '4k!', 'héllo']) {
            await expect(h.call({ service: 'radarr', action: 'create', label: bad })).rejects.toThrow(/\^\[a-z0-9-\]\+\$/);
        }
        await expect(h.call({ service: 'radarr', action: 'create', id: 1, label: 'keep' })).rejects.toThrow(/not `id`/);
        await expect(h.call({ service: 'radarr', action: 'create', label: 'keep', new_label: 'other' })).rejects.toThrow(/not `new_label`/);
        await expect(h.call({ service: 'radarr', action: 'create', label: 'keep', labels: ['other'] })).rejects.toThrow(/not both/);
        await expect(h.call({ service: 'radarr', action: 'create' })).rejects.toThrow(/requires `label` or `labels`/);
    });

    it('reports already-created tags without duplicating prefixes when a batch create fails partway through', async () => {
        const m = mockArr({ tags: [], details: [], failCreateOn: 'broken-tag' });
        const h = harness({ adapters: [new RadarrAdapter(keyed(7878), m.impl)] });

        const err = await apply(h, { service: 'radarr', action: 'create', labels: ['keep', 'broken-tag'] }).then(
            () => undefined,
            (e: unknown) => e as { message: string; detail?: string }
        );
        expect(err?.detail).toMatch(/^created .*keep.* \(id 1\), then failed creating tag "broken-tag": HTTP 400/);
        expect(err?.detail).not.toContain('radarr upstream error:');
        expect(h.invalidate).toHaveBeenCalledTimes(1);

        // Unreadable 2xx on 2nd POST /tag preserves ambiguity and directs caller to get_instance_options.
        const mAmb = mockArr({
            tags: [],
            details: [],
            createResponse: (label, id) =>
                label === 'second-tag' ? new Response('not-json', { status: 201 }) : jsonResponse({ id, label }, 201)
        });
        const hAmb = harness({ adapters: [new RadarrAdapter(keyed(7878), mAmb.impl)] });
        await expect(
            apply(hAmb, { service: 'radarr', action: 'create', labels: ['first-tag', 'second-tag'] })
        ).rejects.toMatchObject({
            ambiguous: true,
            detail: expect.stringMatching(/^created .*first-tag.* \(id 1\), then creating tag "second-tag" ended with an uncertain outcome/),
            remedy: expect.stringContaining('get_instance_options')
        });
        expect(hAmb.invalidate).toHaveBeenCalledTimes(1);

        // Uncertain 503 on the first/only POST /tag also marks ambiguous and directs caller to get_instance_options.
        const mFirst = mockArr({
            tags: [],
            details: [],
            createResponse: () => jsonResponse({ message: 'service unavailable' }, 503)
        });
        const hFirst = harness({ adapters: [new RadarrAdapter(keyed(7878), mFirst.impl)] });
        await expect(apply(hFirst, { service: 'radarr', action: 'create', label: 'only-tag' })).rejects.toMatchObject({
            ambiguous: true,
            status: 503,
            detail: expect.stringMatching(/^creating tag "only-tag" ended with an uncertain outcome/),
            remedy: expect.stringContaining('get_instance_options')
        });
        expect(hFirst.invalidate).toHaveBeenCalledTimes(1);
    });

    it('fails cleanly when POST /tag returns no valid positive id', async () => {
        const m = mockArr({
            tags: [],
            details: [],
            createResponse: label => jsonResponse({ id: 0, label }, 201)
        });
        const h = harness({ adapters: [new RadarrAdapter(keyed(7878), m.impl)] });

        await expect(apply(h, { service: 'radarr', action: 'create', label: 'keep' })).rejects.toThrow(/returned no id/);
    });

    it('refuses a confirm token if a tag was created externally before confirmation', async () => {
        const m = mockArr({ tags: [{ id: 1, label: '4k' }] });
        const h = harness({ adapters: [new RadarrAdapter(keyed(7878), m.impl)] });

        const preview = await h.call({ service: 'radarr', action: 'create', labels: ['keep', 'prefer-4k'] });
        m.tags.push({ id: 9, label: 'keep' });

        const second = await h.call({
            service: 'radarr',
            action: 'create',
            labels: ['keep', 'prefer-4k'],
            confirm: preview.structuredContent.confirm_token
        });
        expect(second.structuredContent.applied).toBe(false);
        expect(m.sent.filter(r => r.method === 'POST')).toEqual([]);
    });

    it('runs on safe_write without destructive permission', async () => {
        const m = mockArr({ tags: [] });
        const h = harness({
            adapters: [new RadarrAdapter(keyed(7878), m.impl)],
            permissions: { radarr: tiered(true, false) }
        });
        const res = await apply(h, { service: 'radarr', action: 'create', label: 'keep' });
        expect(res.structuredContent.applied).toBe(true);
    });
});

describe('manage_tag rename', () => {
    it('previews usage counts from /tag/detail and renames by id on Radarr', async () => {
        const m = mockArr({
            details: [
                {
                    id: 1,
                    label: 'manual',
                    movieIds: [10, 20, 30],
                    indexerIds: [4],
                    notificationIds: [7, 8],
                    delayProfileIds: [1],
                    importListIds: [2],
                    releaseProfileIds: [5],
                    downloadClientIds: [6],
                    autoTagIds: [9],
                    futureFeatureIds: [99]
                }
            ]
        });
        const h = harness({
            adapters: [new RadarrAdapter(keyed(7878), m.impl)],
            permissions: { radarr: tiered(true, false) }
        });

        const preview = await h.call({ service: 'radarr', action: 'rename', id: 1, new_label: 'keep' });
        expect(preview.structuredContent.applied).toBe(false);
        expect(preview.structuredContent.tier).toBe('safe');
        const effectText = preview.structuredContent.effects.join(' ');
        expect(effectText).toContain('3 movies');
        expect(effectText).toContain('1 indexer');
        expect(effectText).toContain('2 notifications');
        expect(effectText).toContain('1 delay profile');
        expect(effectText).toContain('1 import list');
        expect(effectText).toContain('1 release profile');
        expect(effectText).toContain('1 download client');
        expect(effectText).toContain('1 auto-tag');
        expect(effectText).toContain('1 other reference');
        expect(effectText).toContain('(12 total)');

        const confirmed = await h.call({
            service: 'radarr',
            action: 'rename',
            id: 1,
            new_label: 'keep',
            confirm: preview.structuredContent.confirm_token
        });
        expect(confirmed.structuredContent.applied).toBe(true);
        expect(m.sent.find(r => r.method === 'PUT')).toEqual({
            path: '/api/v3/tag/1',
            method: 'PUT',
            body: { id: 1, label: 'keep' }
        });
    });

    it('renames by label on Sonarr (folding restrictionIds into release profiles) and Lidarr, and returns no-op when unchanged', async () => {
        const sonarrMock = mockArr({
            apiRoot: '/api/v3',
            details: [{ id: 5, label: 'old-tag', seriesIds: [11], restrictionIds: [2], excludedReleaseProfileIds: [3] }]
        });
        const lidarrMock = mockArr({
            apiRoot: '/api/v1',
            details: [{ id: 8, label: 'music-old', artistIds: [42, 43] }]
        });
        const h = harness({
            adapters: [
                new SonarrAdapter(keyed(8989), sonarrMock.impl),
                new LidarrAdapter(keyed(8686), lidarrMock.impl)
            ]
        });

        const sonarrPreview = await h.call({ service: 'sonarr', action: 'rename', label: 'OLD-TAG', new_label: 'new-tag' });
        expect(sonarrPreview.structuredContent.effects.join(' ')).toContain('1 series');
        expect(sonarrPreview.structuredContent.effects.join(' ')).toContain('1 release profile');
        expect(sonarrPreview.structuredContent.effects.join(' ')).toContain('1 excluded release profile');

        const lidarrRes = await apply(h, { service: 'lidarr', action: 'rename', label: 'music-old', new_label: 'music-new' });
        expect(lidarrRes.structuredContent.applied).toBe(true);
        expect(lidarrMock.sent.find(r => r.method === 'PUT')).toEqual({
            path: '/api/v1/tag/8',
            method: 'PUT',
            body: { id: 8, label: 'music-new' }
        });

        const noop = await h.call({ service: 'lidarr', action: 'rename', id: 8, new_label: 'music-new' });
        expect(noop.structuredContent.noop).toBe(true);

        // Legacy Lidarr label outside ^[a-z0-9-]+$ escalates to destructive tier via the write harness:
        // dry_run stays ungated (reporting tier: destructive and permission.allowed: false), while live calls refuse without destructive permission.
        const legacyMock = mockArr({
            apiRoot: '/api/v1',
            details: [{ id: 9, label: 'chamber music', artistIds: [] }]
        });
        const hLegacySafeOnly = harness({
            adapters: [new LidarrAdapter(keyed(8686), legacyMock.impl)],
            permissions: { lidarr: tiered(true, false) }
        });
        const legacyDry = await hLegacySafeOnly.call({
            service: 'lidarr',
            action: 'rename',
            id: 9,
            new_label: 'chamber-music',
            dry_run: true
        });
        expect(legacyDry.structuredContent.applied).toBe(false);
        expect(legacyDry.structuredContent.dry_run).toBe(true);
        expect(legacyDry.structuredContent.tier).toBe('destructive');
        expect(legacyDry.structuredContent.permission.allowed).toBe(false);
        expect(legacyDry.structuredContent.effects.join(' ')).toContain('may not be restorable');

        await expect(
            hLegacySafeOnly.call({ service: 'lidarr', action: 'rename', id: 9, new_label: 'chamber-music' })
        ).rejects.toMatchObject({
            kind: 'PermissionDenied',
            detail: expect.stringMatching(/destructive write manage_tag/)
        });
        expect(legacyMock.sent.filter(r => r.method === 'PUT')).toEqual([]);

        const hLegacy = harness({
            adapters: [new LidarrAdapter(keyed(8686), legacyMock.impl)],
            permissions: { lidarr: tiered(true, true) }
        });
        const legacyPreview = await hLegacy.call({ service: 'lidarr', action: 'rename', id: 9, new_label: 'chamber-music' });
        expect(legacyPreview.structuredContent.tier).toBe('destructive');
        expect(legacyPreview.structuredContent.permission.allowed).toBe(true);
        const legacyEffects = legacyPreview.structuredContent.effects.join(' ');
        expect(legacyEffects).toContain('may not be restorable');
        expect(legacyEffects).toContain('manage_tag cannot set it');
        expect(legacyEffects).not.toContain('Reversible by renaming');
        const legacyApplied = await hLegacy.call({
            service: 'lidarr',
            action: 'rename',
            id: 9,
            new_label: 'chamber-music',
            confirm: legacyPreview.structuredContent.confirm_token
        });
        expect(legacyApplied.structuredContent.applied).toBe(true);
        expect(legacyApplied.structuredContent.tier).toBe('destructive');

        // Uncertain rename response (unreadable 200) clears both adapter libraryCache and merged library cache.
        const uncRenameMock = mockArr({
            details: [{ id: 1, label: 'old-tag', movieIds: [] }],
            renameResponse: () => new Response('not-json', { status: 200 })
        });
        const uncAdapter = new RadarrAdapter(keyed(7878), uncRenameMock.impl);
        await uncAdapter.listLibrary();
        const movieGetsBefore = uncRenameMock.sent.filter(r => r.path === '/api/v3/movie' && r.method === 'GET').length;
        const hUnc = harness({ adapters: [uncAdapter] });
        await expect(
            apply(hUnc, { service: 'radarr', action: 'rename', id: 1, new_label: 'new-tag' })
        ).rejects.toMatchObject({
            ambiguous: true,
            detail: expect.stringMatching(/renaming tag #1 to "new-tag" ended with an uncertain outcome/),
            remedy: expect.stringContaining('get_instance_options')
        });
        expect(hUnc.invalidate).toHaveBeenCalledTimes(1);
        await uncAdapter.listLibrary();
        const movieGetsAfter = uncRenameMock.sent.filter(r => r.path === '/api/v3/movie' && r.method === 'GET').length;
        expect(movieGetsAfter).toBe(movieGetsBefore + 1);
    });

    it('rejects a stale confirm token on rename when usage changes and surfaces upstream PUT failures', async () => {
        const m = mockArr({ details: [{ id: 1, label: 'old-tag', movieIds: [10] }] });
        const h = harness({ adapters: [new RadarrAdapter(keyed(7878), m.impl)] });

        const preview = await h.call({ service: 'radarr', action: 'rename', id: 1, new_label: 'new-tag' });
        m.details[0]!['movieIds'] = [10, 20];

        const stale = await h.call({
            service: 'radarr',
            action: 'rename',
            id: 1,
            new_label: 'new-tag',
            confirm: preview.structuredContent.confirm_token
        });
        expect(stale.structuredContent.applied).toBe(false);
        expect(m.sent.filter(r => r.method === 'PUT')).toEqual([]);

        const failMock = mockArr({ details: [{ id: 1, label: 'old-tag', movieIds: [] }], failRenameStatus: 400 });
        const hFail = harness({ adapters: [new RadarrAdapter(keyed(7878), failMock.impl)] });
        await expect(apply(hFail, { service: 'radarr', action: 'rename', id: 1, new_label: 'new-tag' })).rejects.toThrow(/Duplicate tag label/);
    });

    it('refuses conflicts, unknown tags (never substring matching), invalid new_label, and mismatched id/label', async () => {
        const m = mockArr({
            details: [
                { id: 1, label: '4k-hdr', movieIds: [] },
                { id: 2, label: 'kids', movieIds: [] }
            ]
        });
        const h = harness({ adapters: [new RadarrAdapter(keyed(7878), m.impl)] });

        await expect(h.call({ service: 'radarr', action: 'rename', id: 1, new_label: 'kids' })).rejects.toThrow(/already exists/);
        await expect(h.call({ service: 'radarr', action: 'rename', label: '4k', new_label: 'uhd' })).rejects.toThrow(/matches "4k"/);
        await expect(h.call({ service: 'radarr', action: 'rename', id: 99, new_label: 'uhd' })).rejects.toThrow(/has id 99/);
        await expect(h.call({ service: 'radarr', action: 'rename', id: 1, label: 'kids', new_label: 'uhd' })).rejects.toThrow(/not "kids"/);
        await expect(h.call({ service: 'radarr', action: 'rename', id: 1, new_label: 'Bad_Label' })).rejects.toThrow(/\^\[a-z0-9-\]\+\$/);
        await expect(h.call({ service: 'radarr', action: 'rename', id: 1 })).rejects.toThrow(/requires `new_label`/);
        await expect(h.call({ service: 'radarr', action: 'rename', labels: ['4k-hdr'], new_label: 'uhd' })).rejects.toThrow(/not `labels`/);
    });
});

describe('manage_tag delete', () => {
    it('requires destructive permission and refuses safe_write-only config', async () => {
        const m = mockArr();
        const h = harness({
            adapters: [new RadarrAdapter(keyed(7878), m.impl)],
            permissions: { radarr: tiered(true, false) }
        });

        await expect(h.call({ service: 'radarr', action: 'delete', id: 2 })).rejects.toThrow(/destructive writes are disabled/);
        expect(m.sent).toEqual([]);

        const dry = await h.call({ service: 'radarr', action: 'delete', id: 2, dry_run: true });
        expect(dry.structuredContent.applied).toBe(false);
        expect(dry.structuredContent.permission.allowed).toBe(false);
        expect(dry.structuredContent.tier).toBe('destructive');
    });

    it('refuses deletion in preview when /tag/detail reports references, naming the usage counts', async () => {
        const m = mockArr({
            details: [{ id: 1, label: '4k', movieIds: [10, 20], indexerIds: [3], notificationIds: [7] }]
        });
        const h = harness({ adapters: [new RadarrAdapter(keyed(7878), m.impl)] });

        await expect(h.call({ service: 'radarr', action: 'delete', label: '4k' })).rejects.toThrow(
            /still referenced by 2 movies, 1 indexer, 1 notification \(4 total\) and cannot be deleted while in use/
        );
        expect(m.sent.filter(r => r.method === 'DELETE')).toEqual([]);
    });

    it('deletes unused tags on confirmation across Radarr, Sonarr and Lidarr (noting Lidarr root-folder defaults)', async () => {
        const radarrMock = mockArr({
            apiRoot: '/api/v3',
            details: [{ id: 2, label: 'unused', movieIds: [] }]
        });
        const sonarrMock = mockArr({
            apiRoot: '/api/v3',
            details: [{ id: 3, label: 'old-show-tag', seriesIds: [] }]
        });
        const lidarrMock = mockArr({
            apiRoot: '/api/v1',
            details: [{ id: 4, label: 'vinyl', artistIds: [] }]
        });
        const h = harness({
            adapters: [
                new RadarrAdapter(keyed(7878), radarrMock.impl),
                new SonarrAdapter(keyed(8989), sonarrMock.impl),
                new LidarrAdapter(keyed(8686), lidarrMock.impl)
            ]
        });

        const radarrRes = await apply(h, { service: 'radarr', action: 'delete', label: 'unused' });
        expect(radarrRes.structuredContent.applied).toBe(true);
        expect(radarrMock.sent.find(r => r.method === 'DELETE')).toEqual({
            path: '/api/v3/tag/2',
            method: 'DELETE',
            body: undefined
        });

        const sonarrRes = await apply(h, { service: 'sonarr', action: 'delete', id: 3 });
        expect(sonarrRes.structuredContent.applied).toBe(true);
        expect(sonarrMock.sent.find(r => r.method === 'DELETE')).toEqual({
            path: '/api/v3/tag/3',
            method: 'DELETE',
            body: undefined
        });

        const lidarrPreview = await h.call({ service: 'lidarr', action: 'delete', id: 4 });
        expect(lidarrPreview.structuredContent.effects[0]).toContain('root-folder default tags');
        const lidarrDeleted = await h.call({
            service: 'lidarr',
            action: 'delete',
            id: 4,
            confirm: lidarrPreview.structuredContent.confirm_token
        });
        expect(lidarrDeleted.structuredContent.applied).toBe(true);
        expect(lidarrMock.sent.find(r => r.method === 'DELETE')).toEqual({
            path: '/api/v1/tag/4',
            method: 'DELETE',
            body: undefined
        });
    });

    it('translates upstream HTTP 409 on DELETE into an actionable InvalidRequest error', async () => {
        const lidarrMock = mockArr({
            apiRoot: '/api/v1',
            details: [{ id: 4, label: 'vinyl', artistIds: [] }],
            failDeleteStatus: 409
        });
        const h = harness({ adapters: [new LidarrAdapter(keyed(8686), lidarrMock.impl)] });

        await expect(apply(h, { service: 'lidarr', action: 'delete', id: 4 })).rejects.toMatchObject({
            kind: 'InvalidRequest',
            status: 409,
            detail: expect.stringContaining('still in use'),
            remedy: expect.stringContaining('root-folder default')
        });
    });

    it('refuses confirmation if tag references appear between preview and confirmation', async () => {
        const m = mockArr({ details: [{ id: 2, label: 'unused', movieIds: [] }] });
        const h = harness({ adapters: [new RadarrAdapter(keyed(7878), m.impl)] });

        const preview = await h.call({ service: 'radarr', action: 'delete', id: 2 });
        m.details[0]!['movieIds'] = [55];

        await expect(
            h.call({
                service: 'radarr',
                action: 'delete',
                id: 2,
                confirm: preview.structuredContent.confirm_token
            })
        ).rejects.toThrow(/still referenced by 1 movie/);
        expect(m.sent.filter(r => r.method === 'DELETE')).toEqual([]);
    });

    it('refuses invalid parameter combinations and unknown tags on delete', async () => {
        const m = mockArr({ details: [{ id: 1, label: '4k-hdr', movieIds: [] }] });
        const h = harness({ adapters: [new RadarrAdapter(keyed(7878), m.impl)] });

        await expect(h.call({ service: 'radarr', action: 'delete', labels: ['4k-hdr'] })).rejects.toThrow(/not `labels`/);
        await expect(h.call({ service: 'radarr', action: 'delete', id: 1, new_label: 'other' })).rejects.toThrow(/does not take `new_label`/);
        await expect(h.call({ service: 'radarr', action: 'delete' })).rejects.toThrow(/requires `id` or `label`/);
        await expect(h.call({ service: 'radarr', action: 'delete', label: '4k' })).rejects.toThrow(/matches "4k"/);
    });
});

describe('adapter tag cache invalidation', () => {
    it('clears cached library tags after createTag, renameTag, and deleteTag', async () => {
        let tagReads = 0;
        const tags: TagRow[] = [{ id: 1, label: '4k' }];
        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const method = init?.method ?? 'GET';
            if (url.pathname === '/api/v3/movie' && method === 'GET') {
                return jsonResponse([{ id: 10, title: 'Movie 1', year: 2020, tmdbId: 100, monitored: true, hasFile: true, tags: [1] }]);
            }
            if (url.pathname === '/api/v3/qualityprofile' && method === 'GET') return jsonResponse([{ id: 1, name: 'HD' }]);
            if (url.pathname === '/api/v3/tag' && method === 'GET') {
                tagReads += 1;
                return jsonResponse(tags);
            }
            if (url.pathname === '/api/v3/tag' && method === 'POST') {
                const body = JSON.parse(String(init?.body)) as { label: string };
                const created = { id: 2, label: body.label };
                tags.push(created);
                return jsonResponse(created, 201);
            }
            if (url.pathname === '/api/v3/tag/2' && method === 'PUT') {
                const body = JSON.parse(String(init?.body)) as { id: number; label: string };
                tags[1]!.label = body.label;
                return jsonResponse(body, 200);
            }
            if (url.pathname === '/api/v3/tag/2' && method === 'DELETE') {
                tags.splice(1, 1);
                return new Response(null, { status: 200 });
            }
            return jsonResponse({}, 404);
        }) as unknown as typeof fetch;

        const adapter = new RadarrAdapter(keyed(7878), impl);
        await adapter.listLibrary();
        expect(tagReads).toBe(1);
        await adapter.listLibrary();
        expect(tagReads).toBe(1);

        await adapter.createTag('keep');
        await adapter.listLibrary();
        expect(tagReads).toBe(2);

        await adapter.renameTag(2, 'archive');
        await adapter.listLibrary();
        expect(tagReads).toBe(3);

        await adapter.deleteTag(2);
        await adapter.listLibrary();
        expect(tagReads).toBe(4);
    });
});

describe('recorded tag and tag-detail fixtures', () => {
    const readFixture = (service: 'radarr' | 'sonarr' | 'lidarr', name: 'tag' | 'tag-detail'): unknown =>
        JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', service, `${name}.json`), 'utf8'));

    it.each([
        ['radarr', '/api/v3', 'movies', (impl: typeof fetch) => new RadarrAdapter(keyed(7878), impl)],
        ['sonarr', '/api/v3', 'series', (impl: typeof fetch) => new SonarrAdapter(keyed(8989), impl)],
        ['lidarr', '/api/v1', 'artists', (impl: typeof fetch) => new LidarrAdapter(keyed(8686), impl)]
    ] as const)(
        'parses recorded %s tag.json and tag-detail.json fixtures and refuses deleting referenced tags',
        async (service, apiRoot, mediaBucket, makeAdapter) => {
            const rawTags = readFixture(service, 'tag') as TagRow[];
            const rawDetails = readFixture(service, 'tag-detail') as TagDetailRow[];
            const m = mockArr({ apiRoot, tags: rawTags, details: rawDetails });
            const adapter = makeAdapter(m.impl);

            const tags = await adapter.listTags();
            expect(tags).toHaveLength(rawTags.length);
            expect(tags.map(t => [t.id, t.label])).toEqual(rawTags.map(t => [t.id, t.label]));

            const details = await adapter.listTagDetails();
            expect(details).toHaveLength(rawDetails.length);
            expect(details.every(d => d.usage[mediaBucket] > 0 && d.usage.total >= d.usage[mediaBucket])).toBe(true);
            expect(details.every(d => d.display === fenceText(d.label, { service, field: 'label' }))).toBe(true);

            const h = harness({ adapters: [adapter] });
            const first = details[0]!;
            await expect(h.call({ service, action: 'delete', id: first.id })).rejects.toThrow(/still referenced/);
            expect(m.sent.filter(r => r.method === 'DELETE')).toEqual([]);
        }
    );
});
