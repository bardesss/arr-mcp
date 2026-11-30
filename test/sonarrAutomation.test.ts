import { describe, expect, it, vi } from 'vitest';
import type * as z from 'zod/v4';
import { SonarrAdapter } from '../src/services/sonarr.ts';
import { automationStateHash, buildSonarrAutomation, type SonarrAutomationRequest } from '../src/services/sonarrAutomation.ts';
import { ConfirmTokens } from '../src/core/confirm.ts';
import { WriteAudit } from '../src/core/audit.ts';
import { permissionSourceFrom } from '../src/core/permissions.ts';
import { registerUpdateMedia } from '../src/tools/updateMedia.ts';
import { buildInstanceOptions } from '../src/tools/instanceOptions.ts';
import type { WriteToolResult } from '../src/tools/write.ts';
import { instancesOf } from './helpers/instances.ts';
import { jsonResponse } from './helpers/serve.ts';

// Synthetic HTTP responses for unit tests, not recorded service fixtures.
function stack(failPath?: string, ignoreMonitoring = false, ignoreEpisodes = false) {
    const profiles: Record<string, unknown>[] = [{
        id: 4, name: 'Anime', upgradeAllowed: true, cutoff: 3, minFormatScore: 0,
        cutoffFormatScore: 5000, minUpgradeFormatScore: 1,
        items: [
            { quality: { id: 1, name: 'SDTV' }, allowed: false },
            { id: 100, name: '1080p', allowed: true, items: [
                { quality: { id: 3, name: 'WEBDL-1080p' }, allowed: true },
                { quality: { id: 7, name: 'Bluray-1080p' }, allowed: true }
            ] }
        ],
        formatItems: [{ format: 20, name: 'Existing rule', score: 50 }]
    }];
    const formats: Record<string, unknown>[] = [];
    const series = { id: 7, title: 'Example show', monitored: false, qualityProfileId: 4, monitorNewItems: 'none', tags: [8], seasons: [] };
    const other = { id: 8, title: 'Another monitored show', monitored: true, qualityProfileId: 4, monitorNewItems: 'none' };
    const episodes = [
        { id: 1, seasonNumber: 1, airDateUtc: '2000-01-01T00:00:00Z', monitored: true },
        { id: 2, seasonNumber: 1, airDateUtc: '2099-01-01T00:00:00Z', monitored: false },
        { id: 3, seasonNumber: 1, airDateUtc: null, monitored: false },
        { id: 4, seasonNumber: 0, airDateUtc: null, monitored: true }
    ];
    const indexers = [
        { id: 1, name: 'Selected', supportsRss: true, enableRss: false, enableAutomaticSearch: false, enableInteractiveSearch: true,
            fields: [{ name: 'apiKey', value: 'synthetic-provider-credential' }] },
        { id: 2, name: 'Untouched', supportsRss: true, enableRss: false, enableAutomaticSearch: false, enableInteractiveSearch: true, fields: [] }
    ];
    const sent: { path: string; method: string; body?: Record<string, unknown> }[] = [];
    const impl = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        const path = url.pathname.replace('/api/v3', '');
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
        sent.push({ path, method, ...(body === undefined ? {} : { body }) });
        if (method !== 'GET' && path === failPath) return jsonResponse({ message: 'synthetic-provider-credential' }, 400);
        if (path === '/qualityprofile' && method === 'GET') return jsonResponse(profiles);
        if (path === '/customformat' && method === 'GET') return jsonResponse(formats);
        if (path === '/indexer' && method === 'GET') return jsonResponse(indexers);
        if (path === '/series' && method === 'GET') return jsonResponse([series, other]);
        if (path === '/series/7' && method === 'GET') return jsonResponse(series);
        if (path === '/episode' && method === 'GET') return jsonResponse(episodes);
        if (path === '/rootfolder' || path === '/tag') return jsonResponse([]);
        if (path === '/customformat' && method === 'POST') {
            const created = { ...body, id: 30 };
            formats.push(created);
            return jsonResponse(created);
        }
        if (path === '/qualityprofile' && method === 'POST') {
            const created = { ...body, id: 5 };
            profiles.push(created);
            return jsonResponse(created);
        }
        if (path === '/series/editor' && method === 'PUT') {
            if (!ignoreMonitoring) Object.assign(series, { monitored: body?.monitored, monitorNewItems: body?.monitorNewItems, qualityProfileId: body?.qualityProfileId });
            return jsonResponse([]);
        }
        if (path === '/seasonpass' && method === 'POST') {
            if (!ignoreEpisodes) for (const e of episodes) e.monitored = e.seasonNumber > 0 && (e.airDateUtc === null || Date.parse(e.airDateUtc) >= Date.now());
            return jsonResponse([]);
        }
        const indexer = indexers.find(i => path === `/indexer/${i.id}`);
        if (indexer !== undefined && method === 'GET') return jsonResponse(indexer);
        if (indexer !== undefined && method === 'PUT') {
            Object.assign(indexer, body);
            return jsonResponse(indexer);
        }
        return jsonResponse({ message: 'not found' }, 404);
    }) as typeof fetch;
    const config = {
        url: 'http://192.0.2.10:8989', api_key: 'synthetic-service-key', timeout_ms: 10000,
        permissions: { safe_write: true, destructive: true }
    };
    const adapter = new SonarrAdapter(config, impl);
    return { adapter, sent, series, other, profiles, formats, indexers, config };
}

const request: SonarrAutomationRequest = {
    base_profile: 'Anime', qualities: ['WEBDL-1080p'], release_group: 'ToonsHub',
    group_score: 1000, indexer_ids: [1], allow_shared_indexers: true
};

async function run(s: ReturnType<typeof stack>, r = request) {
    const state = await s.adapter.readAutomationState('7');
    return s.adapter.applyAutomation('7', r, automationStateHash(state));
}

type Call = (args: Record<string, unknown>) => Promise<{ structuredContent: WriteToolResult }>;
function harness(s: ReturnType<typeof stack>, destructive = true) {
    let call: Call = () => Promise.reject(new Error('not registered'));
    const server = {
        registerTool(_name: string, config: { inputSchema: z.ZodObject }, handler: Call) {
            call = args => handler(config.inputSchema.parse(args));
        }
    };
    registerUpdateMedia(server as never, {
        permissions: permissionSourceFrom(instancesOf({ sonarr: { ...s.config, permissions: { safe_write: true, destructive } } })),
        confirm: new ConfirmTokens(), audit: WriteAudit.ephemeral(),
        library: { invalidate: vi.fn() } as never
    }, [s.adapter]);
    return (args: Record<string, unknown>) => call({ service: 'sonarr', id: '7', automation: request, ...args });
}

describe('native Sonarr automation', () => {
    it('requires explicit shared RSS approval and validates exact quality names', async () => {
        const state = await stack().adapter.readAutomationState('7');
        expect(() => buildSonarrAutomation(state, { ...request, allow_shared_indexers: false })).toThrow(/ALL|every monitored/i);
        expect(() => buildSonarrAutomation(state, { ...request, qualities: ['1080p'] })).toThrow(/qualit/i);
        expect(() => buildSonarrAutomation(state, { ...request, indexer_ids: [90] })).toThrow(/Unknown Sonarr indexer/);
        expect(() => buildSonarrAutomation(state, { ...request, base_profile: 'missing' })).toThrow(/base_profile/);
    });

    it('escapes release groups as literal regex and excludes a disallowed group sibling', async () => {
        const state = await stack().adapter.readAutomationState('7');
        const plan = buildSonarrAutomation(state, { ...request, release_group: 'Group.[x]+' });
        expect(plan.format?.specifications?.[0]?.fields?.[0]?.value).toBe('^Group\\.\\[x\\]\\+$');
        expect(plan.profile.items?.filter(i => i.allowed).map(i => i.quality?.name)).toEqual(['WEBDL-1080p']);
        expect(plan.profile.cutoff).toBe(3);
        expect(plan.profile.formatItems).toEqual(state.profiles[0]?.formatItems);
        expect(state.profiles[0]?.items?.[1]?.items).toHaveLength(2);
    });

    it('configures only the target series, copies scores, then enables selected RSS last', async () => {
        const s = stack();
        const other = structuredClone(s.other);
        const base = structuredClone(s.profiles[0]);
        await expect(run(s)).resolves.toMatchObject({ verified: true, qualityProfileId: 5, customFormatId: 30 });
        expect(s.other).toEqual(other);
        expect(s.profiles[0]).toEqual(base);
        expect(s.profiles[1]).toMatchObject({
            minFormatScore: 0, cutoffFormatScore: 5000, upgradeAllowed: true,
            formatItems: [{ format: 20, name: 'Existing rule', score: 50 }, { format: 30, name: expect.any(String), score: 1000 }]
        });
        const writes = s.sent.filter(x => x.method !== 'GET');
        expect(writes.map(x => x.path)).toEqual(['/customformat', '/qualityprofile', '/series/editor', '/seasonpass', '/indexer/1']);
        expect(writes[3]?.body).toEqual({ series: [{ id: 7, monitored: true }], monitoringOptions: { monitor: 'future' } });
        expect(s.indexers[0]).toMatchObject({ enableRss: true, enableAutomaticSearch: false, enableInteractiveSearch: true,
            fields: [{ name: 'apiKey', value: 'synthetic-provider-credential' }] });
        expect(s.indexers[1]?.enableRss).toBe(false);
    });

    it('does not require shared approval for already enabled RSS and does not recreate rules', async () => {
        const s = stack();
        await run(s);
        // Sonarr enriches returned field resources with UI metadata.
        const specs = s.formats[0]?.specifications as { id?: number; fields: { name: string; value: string; label?: string }[] }[];
        const first = specs[0];
        if (first !== undefined) { first.id = 0; if (first.fields[0] !== undefined) first.fields[0].label = 'Regular Expression'; }
        s.sent.length = 0;
        await run(s, { ...request, allow_shared_indexers: false });
        expect(s.sent.filter(x => x.method === 'POST').map(x => x.path)).toEqual(['/seasonpass']);
    });

    it('rejects stale state without making writes', async () => {
        const s = stack();
        const state = await s.adapter.readAutomationState('7');
        s.other.title = 'Changed title';
        await expect(s.adapter.applyAutomation('7', request, automationStateHash(state))).rejects.toThrow(/changed since/);
        expect(s.sent.every(x => x.method === 'GET')).toBe(true);
    });

    it('does not create a custom format without a group preference', async () => {
        const s = stack();
        await run(s, { ...request, release_group: undefined });
        expect(s.formats).toHaveLength(0);
        expect(s.profiles[1]?.formatItems).toEqual(s.profiles[0]?.formatItems);
    });

    it('rejects ambiguous profile names and a changed indexer credential without writing', async () => {
        const s = stack();
        s.profiles.push({ ...s.profiles[0], id: 9 });
        const ambiguous = await s.adapter.readAutomationState('7');
        expect(() => buildSonarrAutomation(ambiguous, request)).toThrow(/Ambiguous/);
        s.profiles.pop();
        const state = await s.adapter.readAutomationState('7');
        const field = s.indexers[0]?.fields[0];
        if (field !== undefined) field.value = 'another-synthetic-credential';
        await expect(s.adapter.applyAutomation('7', request, automationStateHash(state))).rejects.toThrow(/changed since/);
        expect(s.sent.every(x => x.method === 'GET')).toBe(true);
    });

    it('stops before enabling RSS if an earlier write fails and reports partial effects without provider details', async () => {
        const s = stack('/seasonpass');
        const pending = run(s);
        await expect(pending).rejects.toThrow(/Completed: created custom format 30; created quality profile 5; assigned/);
        await expect(pending).rejects.not.toThrow('synthetic-provider-credential');
        expect(s.indexers[0]?.enableRss).toBe(false);
    });

    it('rejects a failed read-back instead of claiming success', async () => {
        const s = stack(undefined, true);
        await expect(run(s)).rejects.toThrow(/did not finish/);
        expect(s.indexers[0]?.enableRss).toBe(false);
        const episodeFailure = stack(undefined, false, true);
        await expect(run(episodeFailure)).rejects.toThrow(/did not finish/);
        expect(episodeFailure.indexers[0]?.enableRss).toBe(false);
    });

    it('returns only safe indexer discovery fields', async () => {
        const s = stack();
        const options = await buildInstanceOptions([s.adapter], { service: 'sonarr' }, vi.fn(), true);
        expect(JSON.stringify(options)).toContain('WEBDL-1080p');
        expect(JSON.stringify(options)).not.toContain('synthetic-provider-credential');
        expect(JSON.stringify(options)).not.toContain('fingerprint');
        expect(JSON.stringify(options)).not.toContain('apiKey');
    });
});

describe('update_media automation safety envelope', () => {
    it('previews shared effects without writing or returning provider fields', async () => {
        const s = stack();
        const result = await harness(s)({ dry_run: true });
        expect(result.structuredContent.effects.join(' ')).toMatch(/Another monitored show/);
        expect(result.structuredContent.effects.join(' ')).toMatch(/aired episodes become unmonitored/);
        expect(JSON.stringify(result)).not.toContain('synthetic-provider-credential');
        expect(s.sent.every(x => x.method === 'GET')).toBe(true);
    });

    it('requires destructive permission even when safe writes are enabled', async () => {
        const s = stack();
        await expect(harness(s, false)({})).rejects.toThrow(/destructive/i);
        expect(s.sent).toHaveLength(0);
    });

    it('requires a confirmation and binds it to shared effects', async () => {
        const s = stack();
        const call = harness(s);
        const preview = await call({});
        expect(s.sent.every(x => x.method === 'GET')).toBe(true);
        s.other.title = 'New blast radius';
        const changed = await call({ confirm: preview.structuredContent.confirm_token });
        expect(changed.structuredContent.applied).toBe(false);
        expect(changed.structuredContent.confirm_error).toMatch(/changed since/);
        expect(s.sent.every(x => x.method === 'GET')).toBe(true);
    });

    it('confirms the exact plan and refuses mixing normal edits', async () => {
        const s = stack();
        const call = harness(s);
        await expect(call({ monitored: false })).rejects.toThrow(/alone/);
        const preview = await call({});
        const applied = await call({ confirm: preview.structuredContent.confirm_token });
        expect(applied.structuredContent.applied).toBe(true);
        await expect(call({ service: 'radarr' })).rejects.toThrow();
    });
});
