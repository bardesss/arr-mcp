import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ConfigSchema } from '../src/config/schema.ts';
import type { MergedItem } from '../src/core/resolver.ts';
import { EmbyAdapter } from '../src/services/emby.ts';
import { JellyfinAdapter } from '../src/services/jellyfin.ts';
import type { MediaDetails, ServiceAdapter } from '../src/services/types.ts';
import { buildResolvedMediaDetails, registerGetMediaDetails, resolveMediaDetails } from '../src/tools/getMediaDetails.ts';
import type { LibraryLoader } from '../src/tools/library.ts';

const KEY = 'jellyfin-api-key-0000';
const INTERNAL = 'http://jellyfin.internal:8096';
const PUBLIC = 'https://watch.example.org/jellyfin';
const SERIES = 'a'.repeat(32);
const SERVER = 'f'.repeat(32);
const id = (n: number): string => n.toString(16).padStart(32, '0');

const episode = (n: number, season: number, number: number, extra: object = {}) => ({
    Id: id(n),
    Name: `Episode ${n}`,
    ParentIndexNumber: season,
    IndexNumber: number,
    LocationType: 'FileSystem',
    ...extra
});

type Answers = { item?: object; episodes?: object | ((start: number) => object) | 'down' };

function stack(answers: Answers = {}, publicUrl: string | null = PUBLIC) {
    const requests: URL[] = [];
    const fetchImpl = (async (input: string | URL) => {
        const url = new URL(String(input));
        requests.push(url);
        if (url.pathname.endsWith('/Episodes')) {
            const e = answers.episodes ?? { Items: [], TotalRecordCount: 0 };
            if (e === 'down') return new Response('nope', { status: 503 });
            return Response.json(typeof e === 'function' ? e(Number(url.searchParams.get('StartIndex'))) : e);
        }
        return Response.json({
            Items: [answers.item ?? { Id: SERIES, Name: 'Example Show', Type: 'Series', ServerId: SERVER, ImageTags: { Primary: 'tag1' } }]
        });
    }) as typeof fetch;
    const adapter = new JellyfinAdapter(
        {
            url: INTERNAL,
            api_key: KEY,
            timeout_ms: 5000,
            permissions: { safe_write: false, destructive: false },
            allow_other_users: false,
            ...(publicUrl === null ? {} : { public_url: publicUrl })
        },
        fetchImpl
    );
    return { adapter, requests };
}

const read = (adapter: JellyfinAdapter, opts: { limit?: number; offset?: number; full?: boolean } = {}) =>
    adapter.getMediaDetails(SERIES, {
        includeEpisodes: opts.full ?? true,
        episodeLimit: opts.limit ?? 50,
        ...(opts.offset === undefined ? {} : { episodeOffset: opts.offset })
    });

const series = (extra: Partial<MergedItem> = {}): MergedItem => ({
    kind: 'series',
    title: 'Example Show',
    ids: { tvdb: 1 },
    presence: 'jellyfin_only',
    playback: { user: 'alice', itemId: SERIES },
    ...extra
});

const loader = (items: MergedItem[], degraded: string[] = []): LibraryLoader =>
    ({ load: async () => ({ index: { searchRanked: () => items.map(item => ({ item, rank: 0 })) }, degraded }), primaryMediaServerId: 'jellyfin' }) as unknown as LibraryLoader;

describe('Jellyfin episodes', () => {
    it('lists what Jellyfin holds, specials first, without virtual episodes', async () => {
        const { adapter } = stack({
            episodes: {
                Items: [episode(1, 1, 1), episode(2, 1, 2, { IndexNumberEnd: 3 }), episode(3, 0, 1), episode(4, 1, 4, { LocationType: 'Virtual' })],
                TotalRecordCount: 4
            }
        });
        const view = (await read(adapter)).jellyfin!;

        expect(view.source).toBe('jellyfin');
        expect(view.episodes).toMatchObject({
            status: 'complete',
            total: 3,
            truncated: false,
            seasons: [
                { season: 0, episodes: 1 },
                { season: 1, episodes: 2 }
            ]
        });
        expect(view.episodes!.items.map(e => [e.itemId, e.season, e.episode, e.episodeEnd])).toEqual([
            [id(3), 0, 1, undefined],
            [id(1), 1, 1, undefined],
            [id(2), 1, 2, 3]
        ]);
    });

    it('reads the captured episode list', async () => {
        const captured = JSON.parse(readFileSync(new URL('./fixtures/jellyfin/show-episodes.json', import.meta.url), 'utf8')) as {
            Items: { LocationType?: string }[];
        };
        const { adapter } = stack({ episodes: captured });
        const episodes = (await read(adapter, { limit: 500 })).jellyfin!.episodes!;

        expect(episodes.total).toBe(captured.Items.filter(e => e.LocationType !== 'Virtual').length);
        expect(JSON.stringify(episodes)).not.toContain('/storage/');
    });

    it('windows after reading every page, so totals describe the series', async () => {
        const all = Array.from({ length: 501 }, (_, i) => episode(i + 1, 1, i + 1));
        const { adapter, requests } = stack({ episodes: start => ({ Items: all.slice(start, start + 500), TotalRecordCount: 501 }) });
        const episodes = (await read(adapter, { offset: 499, limit: 1 })).jellyfin!.episodes!;

        expect(episodes).toMatchObject({ status: 'complete', total: 501, offset: 499, truncated: true });
        expect(episodes.items.map(e => e.episode)).toEqual([500]);
        expect(requests.filter(u => u.pathname.endsWith('/Episodes'))).toHaveLength(2);
    });

    it('answers an empty series as complete and empty', async () => {
        expect((await read(stack().adapter)).jellyfin!.episodes).toMatchObject({ status: 'complete', total: 0, items: [], seasons: [] });
    });

    it('says partial when Jellyfin counts more than it sent', async () => {
        const { adapter } = stack({ episodes: { Items: [episode(1, 1, 1)], TotalRecordCount: 9 } });
        expect((await read(adapter)).jellyfin!.episodes!.status).toBe('partial');
    });

    it('says partial when a row has no usable id', async () => {
        const { adapter } = stack({ episodes: { Items: [episode(1, 1, 1), { Name: 'no id' }, episode(2, 1, 2, { Id: '../../Users' })] } });
        const episodes = (await read(adapter)).jellyfin!.episodes!;
        expect(episodes).toMatchObject({ status: 'partial', total: 1 });
    });

    it.each([['down' as const], [{}]])('says unknown, not empty, when the read fails (%o)', async episodes => {
        const view = (await read(stack({ episodes }).adapter)).jellyfin!;
        expect(view.episodes).toMatchObject({ status: 'unknown', items: [] });
        expect(view.episodes!.total).toBeUndefined();
    });
});

describe('Jellyfin links and posters', () => {
    it('builds them on public_url, with no key and no internal address', async () => {
        const { adapter } = stack({ episodes: { Items: [episode(1, 1, 1)] } }, `${PUBLIC}/`);
        const view = (await read(adapter)).jellyfin!;

        expect(view.url).toBe(`${PUBLIC}/web/#/details?id=${SERIES}&serverId=${SERVER}`);
        expect(view.posterUrl).toBe(`${PUBLIC}/Items/${SERIES}/Images/Primary?tag=tag1&fillWidth=342&quality=90`);
        expect(view.episodes!.items[0]!.url).toBe(`${PUBLIC}/web/#/details?id=${id(1)}&serverId=${SERVER}`);
        expect(JSON.stringify(view)).not.toContain(KEY);
        expect(JSON.stringify(view)).not.toContain('jellyfin.internal');
    });

    it('offers no poster URL for an item with no image', async () => {
        const view = (await read(stack({ item: { Id: SERIES, Type: 'Series' } }).adapter)).jellyfin!;
        expect(view.posterUrl).toBeUndefined();
        expect(view.url).toBeDefined();
    });

    it('offers no URL at all without public_url, and no block when nothing was asked', async () => {
        const { adapter } = stack({ episodes: { Items: [episode(1, 1, 1)] } }, null);
        expect(JSON.stringify((await read(adapter)).jellyfin)).not.toContain('http');
        expect((await read(adapter, { full: false })).jellyfin).toBeUndefined();
    });

    it('leaves an Emby item as it was', async () => {
        const emby = new EmbyAdapter(
            { url: INTERNAL, api_key: KEY, timeout_ms: 5000, permissions: { safe_write: false, destructive: false }, allow_other_users: false },
            (async () => Response.json({ Items: [{ Id: '12', Type: 'Series' }] })) as typeof fetch
        );
        expect((await emby.getMediaDetails('12', { includeEpisodes: true, episodeLimit: 5 })).jellyfin).toBeUndefined();
    });

    it.each(['ftp://x.example', 'https://u:p@x.example', 'https://x.example/?api_key=1', 'https://x.example/#/', 'javascript:alert(1)'])(
        'refuses %s as public_url',
        public_url => {
            const parsed = ConfigSchema.shape.services.safeParse({ jellyfin: { url: INTERNAL, api_key: KEY, public_url } });
            expect(parsed.success).toBe(false);
        }
    );
});

describe('get_media_details with Jellyfin', () => {
    const full = { detail: 'full' as const, limit: 50 };

    it('answers for a series no *arr manages', async () => {
        const { adapter } = stack({ episodes: { Items: [episode(1, 1, 1), episode(2, 1, 2)] } });
        const out = await buildResolvedMediaDetails(loader([series()]), 'Example Show', { adapters: [adapter], ...full });

        expect(out.jellyfin!.episodes!.items).toHaveLength(2);
        expect(out.episodes).toBeUndefined();
    });

    it("keeps Sonarr's episodes and Jellyfin's apart when they disagree", async () => {
        const { adapter } = stack({ episodes: { Items: [episode(1, 1, 1), episode(2, 1, 2)] } });
        const sonarrEpisodes = [{ id: 1, season: 1, episode: 1, title: 'Only one on disk', hasFile: true, monitored: true }];
        const sonarr = {
            id: 'sonarr',
            type: 'sonarr',
            getMediaDetails: async () => ({ episodes: sonarrEpisodes, episodeCount: 1 }) as unknown as MediaDetails
        } as unknown as ServiceAdapter;
        const item = series({ presence: 'both', acquisition: { service: 'sonarr', id: '7', monitored: true, hasFile: true } });

        const out = await buildResolvedMediaDetails(loader([item]), 'Example Show', { adapters: [sonarr, adapter], ...full });

        expect(out.episodes).toEqual(sonarrEpisodes);
        expect(out.jellyfin!.episodes!.total).toBe(2);
    });

    it.each([
        ['Jellyfin was down', ['jellyfin'], /could not be read/],
        ['nothing matched', [], /No Jellyfin item was matched/]
    ])('says unknown when %s', async (_, degraded, note) => {
        const { adapter, requests } = stack();
        const item = series({ presence: 'unknown' });
        delete item.playback;
        const out = await buildResolvedMediaDetails(loader([item], degraded), 'Example Show', { adapters: [adapter], ...full });

        expect(out.jellyfin).toMatchObject({ source: 'jellyfin', episodes: { status: 'unknown' } });
        expect(out.jellyfin!.note).toMatch(note);
        expect(requests).toHaveLength(0);
    });

    it("never takes another server's item id for Jellyfin's", async () => {
        const { adapter, requests } = stack();
        const plexFirst = { ...loader([series()]), primaryMediaServerId: 'plex' } as LibraryLoader;
        const out = await buildResolvedMediaDetails(plexFirst, 'Example Show', { adapters: [adapter], ...full });

        expect(out.jellyfin!.episodes!.status).toBe('unknown');
        expect(requests).toHaveLength(0);
    });

    it('answers by id as before, with the Jellyfin block beside it', async () => {
        const { adapter } = stack({ episodes: { Items: [episode(1, 1, 1)] } });
        const out = await resolveMediaDetails([adapter], loader([]), { service: 'jellyfin', id: SERIES, ...full });

        expect(out).toMatchObject({ service: 'jellyfin', kind: 'item', id: SERIES, title: expect.any(String) });
        expect(out.jellyfin!.episodes!.total).toBe(1);
    });
});

describe('get_media_details posterUrl', () => {
    type Handler = (args: object, ctx: object) => Promise<{ structuredContent: { posterUrl?: string }; content: { text: string }[] }>;

    const call = async (item: MergedItem) => {
        const { adapter } = stack({ item: { Id: SERIES, Type: 'Movie', ServerId: SERVER, ImageTags: { Primary: 'tag1' } } });
        let handler: Handler | undefined;
        const server = { registerTool: (_: string, __: object, h: Handler) => (handler = h) };
        registerGetMediaDetails(server as never, [adapter], loader([item]), undefined, undefined, false);
        return handler!({ query: 'Example Show', detail: 'standard', limit: 50 }, {});
    };

    it.each([
        ["the *arr's public one first", 'https://image.tmdb.org/t/p/w342/a.jpg', 'https://image.tmdb.org/t/p/w342/a.jpg'],
        ["Jellyfin's when there is none", undefined, `${PUBLIC}/Items/${SERIES}/Images/Primary`],
        ["Jellyfin's over an internal address", 'http://radarr:7878/MediaCover/1/poster.jpg', `${PUBLIC}/Items/${SERIES}/Images/Primary`]
    ])('gives a film %s', async (_, poster, expected) => {
        const out = await call(series({ kind: 'movie', ...(poster === undefined ? {} : { display: { poster } }) }));

        expect(out.structuredContent.posterUrl).toContain(expected);
        expect(out.structuredContent).not.toHaveProperty('display');
        expect(out.content[0]!.text).toContain(`poster: ${out.structuredContent.posterUrl}`);
        expect(out.content[0]!.text).toContain(`open in Jellyfin: ${PUBLIC}/web/#/details?id=${SERIES}`);
    });
});
