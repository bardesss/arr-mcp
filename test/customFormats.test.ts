import { McpServer } from '@modelcontextprotocol/server';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { ServiceAdapter } from '../src/services/types.ts';
import { LidarrAdapter } from '../src/services/lidarr.ts';
import { RadarrAdapter } from '../src/services/radarr.ts';
import { SonarrAdapter } from '../src/services/sonarr.ts';
import { WhisparrAdapter } from '../src/services/whisparr.ts';
import { resolveMediaDetails } from '../src/tools/getMediaDetails.ts';
import { registerGetInstanceOptions } from '../src/tools/instanceOptions.ts';
import { LibraryLoader } from '../src/tools/library.ts';

const fixture = (name: string): unknown => JSON.parse(readFileSync(`test/fixtures/${name}.json`, 'utf8'));
const config = { url: 'http://192.0.2.10:1', api_key: 'k', timeout_ms: 5000, permissions: { safe_write: false, destructive: false } };

/** Answers each path from `routes`, and records what was asked. */
const serve = (routes: Record<string, unknown>) => {
    const seen: string[] = [];
    const impl = (async (input: unknown) => {
        const url = new URL(String(input));
        seen.push(url.pathname);
        const body = routes[url.pathname];
        return new Response(JSON.stringify(body ?? []), {
            status: body === undefined && url.pathname.includes('/movie') ? 404 : 200,
            headers: { 'content-type': 'application/json' }
        });
    }) as unknown as typeof fetch;
    return { impl, seen };
};

const series = (fixture('sonarr/series') as { id: number; title: string }[]).find(s => s.id === 15)!;
const sonarrRoutes = {
    '/api/v3/series': [series],
    '/api/v3/series/15': series,
    '/api/v3/episode': fixture('sonarr/episode'),
    '/api/v3/episodefile': fixture('sonarr/episodefile')
};
// The calendar rows are whole films with the file embedded, the only Radarr capture that has the formats.
const film = (fixture('radarr/calendar') as { id: number; title: string }[]).find(m => m.id === 1729)!;
const radarrRoutes = { '/api/v3/movie': [film], '/api/v3/movie/1729': film };

const ask = (adapter: ServiceAdapter, opts: { id?: string; query?: string; detail: 'minimal' | 'standard' | 'full' }) =>
    resolveMediaDetails([adapter], new LibraryLoader([adapter], undefined), {
        ...(opts.id === undefined ? {} : { service: adapter.type, id: opts.id }),
        ...(opts.query === undefined ? {} : { query: opts.query }),
        detail: opts.detail,
        limit: 50
    });

const SONARR_FORMATS =
    '<<untrusted:sonarr.customFormats>>1080p WEB-DL, 5.1 Surround, Amazon Enhancement, AMZN, Dolby Digital +, WEB Tier 01, WEB-DL Tier 2<</>>';

describe('custom formats of the file in get_media_details', () => {
    it.each([{ id: '15' }, { query: series.title }])('carries them on each Sonarr episode at full, asked by %o', async form => {
        const details = await ask(new SonarrAdapter(config, serve(sonarrRoutes).impl), { ...form, detail: 'full' });
        expect(details.episodes?.find(e => e.id === 831)).toMatchObject({ customFormats: SONARR_FORMATS, customFormatScore: 383680 });
    });

    it('leaves the formats out when none matched, and keeps the score of 0 (Whisparr)', async () => {
        const files = fixture('whisparr/episodefile') as { id: number; seriesId: number }[];
        const site = (fixture('whisparr/series') as { id: number }[]).find(s => s.id === files[0]!.seriesId)!;
        const scene = { ...(fixture('whisparr/episode') as object[])[0], hasFile: true, episodeFileId: files[0]!.id };
        const adapter = new WhisparrAdapter(
            config,
            serve({ [`/api/v3/series/${site.id}`]: site, '/api/v3/episode': [scene], '/api/v3/episodefile': files }).impl
        );
        const row = (await ask(adapter, { id: String(site.id), detail: 'full' })).episodes?.[0];
        expect(row).toMatchObject({ customFormatScore: 0 });
        expect(row).not.toHaveProperty('customFormats');
    });

    it.each([{ id: '1729' }, { query: film.title }])('carries them on a Radarr film at full, asked by %o', async form => {
        const details = await ask(new RadarrAdapter(config, serve(radarrRoutes).impl), { ...form, detail: 'full' });
        expect(details).toMatchObject({
            customFormatScore: 928060,
            customFormats: expect.stringMatching(/^<<untrusted:radarr\.customFormats>>2160p WEB-DL, .*WEB-DL Tier 2<<\/>>$/)
        });
    });

    it('still answers by title when the film read fails', async () => {
        const details = await ask(new RadarrAdapter(config, serve({ '/api/v3/movie': [film] }).impl), { query: film.title, detail: 'full' });
        expect(details).toMatchObject({ kind: 'movie' });
        expect(details).not.toHaveProperty('customFormatScore');
    });

    it.each(['minimal', 'standard'] as const)('adds nothing at %s, and no extra read by title', async detail => {
        for (const form of [{ id: '1729' }, { query: film.title }]) {
            const { impl, seen } = serve(radarrRoutes);
            expect(JSON.stringify(await ask(new RadarrAdapter(config, impl), { ...form, detail }))).not.toContain('customFormat');
            if ('query' in form) expect(seen).not.toContain('/api/v3/movie/1729');
        }
    });

    it('stays out of the tools that read episodes for their own use', async () => {
        const details = await new SonarrAdapter(config, serve(sonarrRoutes).impl).getMediaDetails('15', { includeEpisodes: true, episodeLimit: 5 });
        expect(details.episodes).toHaveLength(5);
        expect(JSON.stringify(details)).not.toContain('customFormat');
    });
});

type Options = { items: { qualityProfiles: Record<string, unknown>[] }[] };
const options = async (adapter: ServiceAdapter, args: Record<string, unknown>) => {
    const server = new McpServer({ name: 'test', version: '0.0.0' });
    registerGetInstanceOptions(server, [adapter]);
    const tool = (server as unknown as {
        _registeredTools: Record<string, { handler: (a: object, e: object) => Promise<{ content: { text: string }[]; structuredContent: Options }> }>;
    })._registeredTools.get_instance_options!;
    const result = await tool.handler(args, {});
    return { text: result.content[0]!.text, profiles: result.structuredContent.items[0]!.qualityProfiles };
};

describe('quality profile limits in get_instance_options', () => {
    const profilesOf = (service: string) => fixture(`${service}/qualityprofile`);

    it('says at full whether a Radarr profile upgrades, until what, and its score limits', async () => {
        const adapter = new RadarrAdapter(config, serve({ '/api/v3/qualityprofile': profilesOf('radarr') }).impl);
        const { profiles, text } = await options(adapter, { detail: 'full' });
        // Cutoff 1003 is a quality group, 18 a single quality.
        expect(profiles.find(p => p.id === 1)).toEqual({
            id: 1,
            name: '<<untrusted:radarr.name>>Any<</>>',
            upgradeAllowed: true,
            cutoff: '<<untrusted:radarr.cutoff>>WEB 2160p<</>>',
            minFormatScore: 0,
            cutoffFormatScore: 0,
            minUpgradeFormatScore: 1
        });
        expect(profiles.find(p => p.id === 5)).toMatchObject({ cutoff: '<<untrusted:radarr.cutoff>>WEBDL-2160p<</>>', cutoffFormatScore: 1200 });
        expect(text).toContain('(9) [upgrades until <<untrusted:radarr.cutoff>>1080p Balanced<</>> and score 888888, minimum score 20000]');
    });

    it('reads the same from Sonarr', async () => {
        const adapter = new SonarrAdapter(config, serve({ '/api/v3/qualityprofile': profilesOf('sonarr') }).impl);
        const { profiles } = await options(adapter, { detail: 'full' });
        expect(profiles.find(p => p.id === 4)).toMatchObject({ upgradeAllowed: true, cutoff: '<<untrusted:sonarr.cutoff>>HDTV-1080p<</>>', cutoffFormatScore: 1200 });
    });

    it('says a Lidarr profile does not upgrade, and leaves out the limit Lidarr does not have', async () => {
        const adapter = new LidarrAdapter(config, serve({ '/api/v1/qualityprofile': profilesOf('lidarr') }).impl);
        const { profiles, text } = await options(adapter, { detail: 'full' });
        const lossless = profiles.find(p => p.id === 2);
        expect(lossless).toMatchObject({ upgradeAllowed: false, cutoff: '<<untrusted:lidarr.cutoff>>Lossless<</>>' });
        expect(lossless).not.toHaveProperty('minUpgradeFormatScore');
        expect(text).toContain('(2) [no upgrades, minimum score 0]');
    });

    it.each([{}, { detail: 'standard' }, { detail: 'minimal' }])('lists only ids and names with %o', async args => {
        const adapter = new RadarrAdapter(config, serve({ '/api/v3/qualityprofile': profilesOf('radarr') }).impl);
        const { profiles, text } = await options(adapter, args);
        expect(profiles.every(p => Object.keys(p).join() === 'id,name')).toBe(true);
        expect(text).not.toContain('score');
    });
});
