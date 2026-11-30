import { describe, expect, it } from 'vitest';
import type { KeyedServiceConfig } from '../src/config/schema.ts';
import { fenceText } from '../src/core/fence.ts';
import { unfenced } from '../src/core/titleMatch.ts';
import type { IdentityResolver } from '../src/core/identity.ts';
import type { IndexInput } from '../src/core/resolver.ts';
import { LidarrAdapter } from '../src/services/lidarr.ts';
import { RadarrAdapter } from '../src/services/radarr.ts';
import { SonarrAdapter } from '../src/services/sonarr.ts';
import type { ServiceAdapter } from '../src/services/types.ts';
import { buildGetLibrary, libraryLine } from '../src/tools/getLibrary.ts';
import { buildResolvedMediaDetails } from '../src/tools/getMediaDetails.ts';
import { LibraryLoader } from '../src/tools/library.ts';
import { serving } from './helpers/serve.ts';

const keyed: KeyedServiceConfig = {
    url: 'http://192.0.2.10:7878',
    api_key: 'k',
    timeout_ms: 10_000,
    permissions: { safe_write: false, destructive: false }
};

const TAGS = [
    { id: 1, label: 'janitorr-keep' },
    { id: 2, label: 'kids' }
];

const plain = (tags: Partial<Record<string, string[]>> | undefined) =>
    tags === undefined ? undefined : Object.fromEntries(Object.entries(tags).map(([k, v]) => [k, (v ?? []).map(unfenced)]));

describe('*arr adapters read tag labels (#727)', () => {
    it('Radarr names each film tag on its library row, keyed by instance', async () => {
        const radarr = new RadarrAdapter(
            { ...keyed, name: '4k' } as never,
            serving({ '/api/v3/movie': [{ id: 1, title: 'A', tmdbId: 10, tags: [1, 2] }, { id: 2, title: 'B', tmdbId: 11 }], '/api/v3/tag': TAGS })
        );
        const [a, b] = await radarr.listLibrary();
        expect(plain(a?.tags)).toEqual({ 'radarr/4k': ['janitorr-keep', 'kids'] });
        expect(a?.tags?.['radarr/4k']?.[0]).toBe(fenceText('janitorr-keep', { service: 'radarr/4k', field: 'label' }));
        // Held, untagged: an empty list, not a missing key.
        expect(plain(b?.tags)).toEqual({ 'radarr/4k': [] });
    });

    it('leaves tags off when the tag list cannot be read, rather than reporting none', async () => {
        const radarr = new RadarrAdapter(keyed, serving({ '/api/v3/movie': [{ id: 1, title: 'A', tmdbId: 10, tags: [1] }] }));
        const [a] = await radarr.listLibrary();
        expect(a).not.toHaveProperty('tags');
    });

    it('drops an id the tag list no longer names', async () => {
        const radarr = new RadarrAdapter(keyed, serving({ '/api/v3/movie': [{ id: 1, title: 'A', tmdbId: 10, tags: [1, 99] }], '/api/v3/tag': TAGS }));
        expect(plain((await radarr.listLibrary())[0]?.tags)).toEqual({ radarr: ['janitorr-keep'] });
    });

    it('Radarr, Sonarr and Lidarr put the labels on their own details view', async () => {
        const radarr = new RadarrAdapter(keyed, serving({ '/api/v3/movie/1': { id: 1, title: 'A', tags: [2] }, '/api/v3/tag': TAGS }));
        expect((await radarr.getMediaDetails('1')).tags?.map(unfenced)).toEqual(['kids']);

        const sonarr = new SonarrAdapter(keyed, serving({ '/api/v3/series/3': { id: 3, title: 'S', tags: [] }, '/api/v3/tag': TAGS }));
        expect((await sonarr.getMediaDetails('3', { includeEpisodes: false, episodeLimit: 10 })).tags).toEqual([]);

        const lidarr = new LidarrAdapter(keyed, serving({ '/api/v1/artist/4': { id: 4, artistName: 'X', tags: [1] }, '/api/v1/tag': TAGS }));
        expect((await lidarr.getMediaDetails('4', { includeEpisodes: false, episodeLimit: 10 })).tags?.map(unfenced)).toEqual(['janitorr-keep']);
    });
});

const fenced = (service: string, ...labels: string[]) => labels.map(l => fenceText(l, { service, field: 'label' }));

const film = (service: string, tmdb: number, tags: string[] | undefined, over: Partial<IndexInput> = {}): IndexInput => ({
    kind: 'movie',
    title: `Film ${tmdb}`,
    ids: { tmdb },
    acquisition: { service, id: String(tmdb), monitored: true, hasFile: true },
    ...(tags === undefined ? {} : { tags: { [service]: fenced(service, ...tags) } }),
    ...over
});

const arr = (id: string, items: IndexInput[]): ServiceAdapter =>
    ({ id, type: id.split('/')[0], testConnection: async () => ({ ok: true }), getVersion: async () => '1', listLibrary: async () => items }) as unknown as ServiceAdapter;

const jellyfin = {
    id: 'jellyfin',
    testConnection: async () => ({ ok: true }),
    getVersion: async () => '10',
    listUserLibrary: async () => [],
    listUserMusic: async () => []
} as unknown as ServiceAdapter;

const identity = { resolve: async () => ({ id: 'u1', name: 'Someone' }) } as unknown as IdentityResolver;

/** An HD and a 4K Radarr: 10 in both, tagged only in HD; 11 in HD tagged nowhere; 12 in 4K, tagged there. */
const twoRadarrs = (fourK: IndexInput[] = [film('radarr/4k', 10, []), film('radarr/4k', 12, ['janitorr-keep'])]) =>
    new LibraryLoader([arr('radarr', [film('radarr', 10, ['janitorr-keep', 'kids']), film('radarr', 11, [])]), arr('radarr/4k', fourK), jellyfin], identity);

const base = { detail: 'standard' as const, limit: 50 };
const tmdbs = (items: { ids: { tmdb?: number } }[]) => items.map(i => i.ids.tmdb).sort();

describe('get_library tag filter (#727)', () => {
    it('keeps each instance its own key when HD and 4K join into one row', async () => {
        const { index } = await twoRadarrs().load();
        const row = index.all().find(i => i.ids.tmdb === 10);
        expect(plain(row?.tags)).toEqual({ radarr: ['janitorr-keep', 'kids'], 'radarr/4k': [] });
    });

    it('matches a tag on any instance, ignoring case', async () => {
        const result = await buildGetLibrary(twoRadarrs(), { ...base, tag: 'Janitorr-Keep' });
        expect(tmdbs(result.items)).toEqual([10, 12]);
    });

    it('"!" finds what carries the tag on no instance', async () => {
        const result = await buildGetLibrary(twoRadarrs(), { ...base, tag: '!janitorr-keep' });
        expect(tmdbs(result.items)).toEqual([11]);
    });

    it('shows the per-instance map, so tagged in HD and not in 4K can be read', async () => {
        const result = await buildGetLibrary(twoRadarrs(), { ...base, tag: 'janitorr-keep' });
        const row = result.items.find(i => i.ids.tmdb === 10);
        expect(plain(row?.tags)).toEqual({ radarr: ['janitorr-keep', 'kids'], 'radarr/4k': [] });
        expect(libraryLine(row!)).toContain('radarr/4k tags: none');
    });

    it('keeps tags off standard rows nobody filtered by tag, and drops an all-empty map at full', async () => {
        const standard = await buildGetLibrary(twoRadarrs(), base);
        expect(standard.items.every(i => i.tags === undefined)).toBe(true);

        const full = await buildGetLibrary(twoRadarrs(), { ...base, detail: 'full' });
        expect(full.items.find(i => i.ids.tmdb === 11)).not.toHaveProperty('tags');
        expect(full.items.find(i => i.ids.tmdb === 10)).toHaveProperty('tags');
    });

    it('carries tags at minimal too when the tag filters', async () => {
        const result = await buildGetLibrary(twoRadarrs(), { ...base, detail: 'minimal', tag: 'kids' });
        expect(plain(result.items[0]?.tags)).toMatchObject({ radarr: ['janitorr-keep', 'kids'] });
    });

    it('refuses a tag no item carries, naming the tags in use, for "!" too', async () => {
        const refusal = buildGetLibrary(twoRadarrs(), { ...base, tag: 'janitor-keep' });
        await expect(refusal).rejects.toThrow(/No item carries the tag "janitor-keep"/);
        // The labels stay fenced: they are service data in a message the model reads.
        await expect(refusal).rejects.toThrow(`Tags in use: ${fenced('radarr', 'janitorr-keep', 'kids').join(', ')}.`);
        await expect(buildGetLibrary(twoRadarrs(), { ...base, tag: '!janitor-keep' })).rejects.toThrow(/No item carries the tag/);
    });

    it('refuses a bare "!"', async () => {
        await expect(buildGetLibrary(twoRadarrs(), { ...base, tag: '!' })).rejects.toThrow(/needs a tag name/);
    });

    it('refuses tag on books', async () => {
        await expect(buildGetLibrary(twoRadarrs(), { ...base, kind: 'book', tag: 'kids' })).rejects.toThrow(/book carries none/);
    });

    it('leaves out media nothing could have tagged, and names an instance whose list was unread', async () => {
        // 4K's tag list failed: its rows carry no key for it.
        const loader = twoRadarrs([film('radarr/4k', 12, undefined)]);
        const result = await buildGetLibrary(loader, { ...base, tag: '!janitorr-keep' });
        // 12 is only in 4K, unread: in neither answer.
        expect(tmdbs(result.items)).toEqual([11]);
        expect(result.degraded).toContain('radarr/4k:tags');

        const untouched = await buildGetLibrary(loader, base);
        expect(untouched.degraded).not.toContain('radarr/4k:tags');
    });
});

describe('get_media_details by title shows tags (#727)', () => {
    it('carries the per-instance map on the merged record', async () => {
        const record = await buildResolvedMediaDetails(twoRadarrs(), 'Film 10');
        expect(plain(record.tags)).toEqual({ radarr: ['janitorr-keep', 'kids'], 'radarr/4k': [] });
    });

    it('drops a map of empty lists', async () => {
        expect(await buildResolvedMediaDetails(twoRadarrs(), 'Film 11')).not.toHaveProperty('tags');
    });
});
