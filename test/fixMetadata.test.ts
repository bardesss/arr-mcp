import { instancesOf } from './helpers/instances.ts';
import { describe, expect, it, vi } from 'vitest';
import type * as z from 'zod/v4';
import type { AnyServiceConfig, MultiUserServiceConfig, PlexServiceConfig } from '../src/config/schema.ts';
import { WriteAudit } from '../src/core/audit.ts';
import { ConfirmTokens } from '../src/core/confirm.ts';
import { ServiceError } from '../src/core/errors.ts';
import { IdentityResolver } from '../src/core/identity.ts';
import { permissionSourceFrom, type WriteTier } from '../src/core/permissions.ts';
import { cappedTo } from '../src/mcp/scopes.ts';
import type { MergedItem } from '../src/core/resolver.ts';
import { EmbyAdapter } from '../src/services/emby.ts';
import { JellyfinAdapter } from '../src/services/jellyfin.ts';
import { PlexAdapter } from '../src/services/plex.ts';
import type { MediaServerAdapter, ServiceAdapter } from '../src/services/types.ts';
import { registerFixMetadata, type RepairTiming } from '../src/tools/fixMetadata.ts';
import type { LibraryLoader } from '../src/tools/library.ts';
import type { WriteToolResult } from '../src/tools/write.ts';
import { jsonResponse } from './helpers/serve.ts';

const SERIES = 'cf939e2aa448fbe76b4f5eb80fa0d39f';
const TVDB = 88031;

const jellyfinConfig = (over: Partial<MultiUserServiceConfig> = {}): MultiUserServiceConfig =>
    ({
        url: 'http://192.0.2.10:8096',
        api_key: 'k',
        timeout_ms: 10_000,
        default_user: 'Sam',
        allow_other_users: false,
        permissions: { safe_write: true, destructive: true },
        ...over
    }) as MultiUserServiceConfig;

/** The real intervals, so the wording is what ships, with no real waiting. */
const instant = (): RepairTiming & { slept: number[] } => {
    const slept: number[] = [];
    return { pollMs: 5_000, waitMs: 30_000, sleep: async ms => void slept.push(ms), slept };
};

const episodeId = (n: number) => `${String(n).padStart(2, '0')}${'abcdef1234567890'.repeat(2)}`.slice(0, 32);

/** A correctly matched episode: the path agrees with the numbers and the title. */
const healthy = (n: number) => ({
    Id: episodeId(n),
    Name: `Real Episode Title ${n}`,
    IndexNumber: n,
    ParentIndexNumber: 1,
    Path: `/storage/tv/Some Show/Season 01/Some Show - S01E0${n} - Real Episode Title ${n} [Bluray-1080p].mkv`
});

/** The Dragon Ball Kai shape: a file in Specials shown as season 1. */
const broken = (n: number) => ({
    Id: episodeId(n + 50),
    Name: 'Prologue to Battle! The Return of Goku!',
    IndexNumber: 1,
    ParentIndexNumber: 1,
    Path: `/storage/tv/Dragon Ball Kai (2009)/Specials/Episode 10${n} Videl's Crisis Gohan's Urgent Call-out!.mkv`
});

const seriesItem = (over: Partial<MergedItem> = {}): MergedItem =>
    ({
        kind: 'series',
        title: 'Dragon Ball Kai',
        ids: { tvdb: TVDB },
        playback: { user: 'Sam', itemId: SERIES },
        presence: 'both',
        ...over
    }) as MergedItem;

type Call = (args: Record<string, unknown>) => Promise<{
    content: { type: 'text'; text: string }[];
    structuredContent: WriteToolResult;
}>;

function harness(
    opts: {
        config?: MultiUserServiceConfig;
        episodes?: Record<string, unknown>[];
        item?: MergedItem;
        films?: Record<string, unknown>[];
        /** No media-server adapter at all. */
        adapters?: 'none';
        degraded?: string[];
        /** More series in the index, as a second Sonarr series would be. */
        others?: MergedItem[];
    } = {}
) {
    const config = opts.config ?? jellyfinConfig();
    const wrote: { method: string; path: string; query: string; body?: unknown }[] = [];
    const requested: string[] = [];

    const impl = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        const method = init?.method ?? 'GET';
        requested.push(`${method} ${url.pathname}`);

        if (url.pathname === '/Users') return jsonResponse([{ Id: 'user-sam', Name: 'Sam' }]);

        if (method === 'POST') {
            wrote.push({
                method,
                path: url.pathname,
                query: url.search,
                ...(init?.body === undefined ? {} : { body: JSON.parse(String(init.body)) as unknown })
            });
            // 204 rather than an empty JSON body: a Response cannot carry one
            // at that status, and this is what Jellyfin actually answers.
            return new Response(null, { status: 204 });
        }

        // Both film reads: the whole-library one and the by-id one fix_metadata
        // uses so a single repair does not pull the entire film library.
        if (url.pathname === '/Items') {
            const wanted = url.searchParams.get('ids');
            const films = opts.films ?? [];
            return jsonResponse({ Items: wanted === null ? films : films.filter(f => f.Id === wanted) });
        }

        if (url.pathname.startsWith('/Shows/')) {
            const rows = opts.episodes ?? [healthy(1), healthy(2), broken(1)];
            return jsonResponse({ Items: rows, TotalRecordCount: rows.length });
        }
        // A single item read, which the adapter uses when it needs one item
        // rather than a series' worth.
        if (url.pathname.startsWith('/Items/')) {
            const id = url.pathname.slice('/Items/'.length);
            const rows = opts.episodes ?? [healthy(1), healthy(2), broken(1)];
            const row = rows.find(r => r.Id === id);
            return row === undefined ? jsonResponse({ message: 'not found' }, 404) : jsonResponse(row);
        }
        return jsonResponse({ message: 'not found' }, 404);
    }) as unknown as typeof fetch;

    const adapter = new JellyfinAdapter(config, impl);

    let call: Call = () => Promise.reject(new Error('not registered'));
    const server = {
        registerTool(_n: string, cfg: { inputSchema: z.ZodObject }, handler: Call) {
            call = args => handler(cfg.inputSchema.parse(args) as Record<string, unknown>);
        }
    };

    const loader = {
        load: async () => ({
            index: { search: () => [opts.item ?? seriesItem()], searchRanked: () => [{ item: opts.item ?? seriesItem(), rank: 0 }], all: () => [opts.item ?? seriesItem(), ...(opts.others ?? [])] },
            degraded: opts.degraded ?? []
        }),
        invalidate: vi.fn()
    } as unknown as LibraryLoader;

    registerFixMetadata(
        server as never,
        {
            permissions: permissionSourceFrom(instancesOf({ jellyfin: config as unknown as AnyServiceConfig })),
            confirm: new ConfirmTokens(),
            audit: WriteAudit.ephemeral(),
            library: loader
        },
        opts.adapters === 'none' ? {} : { primary: { adapter, identity: new IdentityResolver(adapter, config) } },
        loader,
        instant()
    );

    return { call: (a: Record<string, unknown>) => call(a), wrote, requested };
}

describe('fix_metadata', () => {
    it('a bare "grimmory" id is refused before any request', async () => {
        const h = harness();
        // With no Grimmory configured, `grimmory:58` is refused the same way.
        for (const id of ['grimmory', 'grimmory:58', 'grimmory:abc']) {
            const err = (await h.call({ id, dry_run: true }).catch((e: unknown) => e)) as ServiceError;
            expect(err).toBeInstanceOf(ServiceError);
            expect(err.kind).toBe('NotFound');
            expect(err.service).toBe('grimmory');
        }
        expect(h.requested).toEqual([]);
    });

    // With Jellyfin configured and permitted, such an id used to be looked up there.
    it('a lidarr id is refused before any request when no Lidarr is configured', async () => {
        const h = harness();
        for (const id of ['lidarr:101', 'lidarr']) {
            await expect(h.call({ id })).rejects.toMatchObject({
                kind: 'NotFound',
                service: 'lidarr',
                message: 'lidarr not found: no Lidarr is configured. Add a services.lidarr block to config.yaml and restart.'
            });
        }
        expect(h.requested).toEqual([]);
    });

    it('fix_metadata refuses a Grimmory book matched by title, before any request', async () => {
        const book = {
            kind: 'book',
            title: '<<untrusted:grimmory.title>>Example Book 58 by Example Author 1<</>>',
            ids: {},
            acquisition: { service: 'grimmory', id: '58', monitored: false, hasFile: true },
            presence: 'unknown'
        } as MergedItem;
        const h = harness({ item: book });
        const err = (await h.call({ query: 'Example Book 58' }).catch((e: unknown) => e)) as Error;
        expect(err.message).toMatch(/Grimmory book/);
        expect(err.message).toContain('grimmory:58');
        expect(h.wrote).toEqual([]);
        expect(h.requested.filter(r => r !== 'GET /Users')).toEqual([]);
    });

    it('sends a lone server that could not be read to get_stack_health, not to default_user', async () => {
        const h = harness({ item: seriesItem({ playback: { user: 'Sam' } }), degraded: ['jellyfin'] });

        const err = (await h.call({ query: 'Dragon Ball Kai' }).catch((e: unknown) => e)) as ServiceError;
        expect(err).toBeInstanceOf(ServiceError);
        expect(err.detail).toMatch(/could not be read/);
        expect(err.remedy).toMatch(/get_stack_health/);
        expect(err.remedy).not.toMatch(/default_user/);
    });

    it('shows the mismatching file itself, not just a count', async () => {
        // A count is not approvable for a destructive write: the person
        // confirming has to be able to see what the tool thinks is wrong.
        const h = harness();
        const { structuredContent } = await h.call({ query: 'Dragon Ball Kai' });

        expect(structuredContent.effects.join('\n')).toContain('Videl');
        expect(structuredContent.summary).toContain('1 of 3 episodes');
    });

    it('separates the confident finding from the advisory one', async () => {
        const h = harness();
        const text = (await h.call({ query: 'Dragon Ball Kai' })).structuredContent.effects.join('\n');

        expect(text).toContain("1 episode where the path's own season/episode number disagrees");
        expect(text).toContain('0 where only the title text disagrees');
        expect(text).not.toContain('Plex takes season and episode numbers');
    });

    it('previews without writing anything', async () => {
        const h = harness();
        const { structuredContent } = await h.call({ query: 'Dragon Ball Kai' });

        expect(structuredContent.applied).toBe(false);
        expect(structuredContent.confirm_token).toBeDefined();
        expect(h.wrote).toHaveLength(0);
    });

    it('is a no-op on a series whose files all agree with its metadata', async () => {
        const h = harness({ episodes: [healthy(1), healthy(2)] });
        const { structuredContent } = await h.call({ query: 'Dragon Ball Kai' });

        expect(structuredContent.noop).toBe(true);
        expect(structuredContent.confirm_token).toBeUndefined();
        expect(h.wrote).toHaveLength(0);
    });

    /**
     * "Nothing was compared" and "nothing is wrong" arrive at the same count.
     * Reporting the first as the second is the reassuring lie the whole
     * preview exists to prevent.
     */
    it('refuses rather than reporting a clean result when no paths came back', async () => {
        const h = harness({ episodes: [{ Id: episodeId(1), Name: 'No path here', IndexNumber: 1, ParentIndexNumber: 1 }] });
        await expect(h.call({ query: 'Dragon Ball Kai' })).rejects.toThrow(/no file paths/i);
    });

    /** #312: one item holding two Sonarr series, where only a split helps. */
    describe('one item holding two Sonarr series', () => {
        const managed = (title: string, tvdb: number, path: string) =>
            seriesItem({ title, ids: { tvdb }, acquisition: { service: 'sonarr', id: String(tvdb), monitored: true, hasFile: true, path } });
        const newer = {
            ...healthy(3),
            Name: 'Some Show',
            Path: '/storage/tv/Some Show (2026)/Season 01/Some Show - S01E03 - Missouri Mutual Life.mkv'
        };

        it('says to separate it and offers no re-identify', async () => {
            const h = harness({
                episodes: [healthy(1), newer],
                item: managed('Some Show', TVDB, '/tv/Some Show'),
                others: [managed('Some Show (2026)', 99001, '/tv/Some Show (2026)')]
            });
            const { structuredContent } = await h.call({ query: 'Some Show' });

            expect(structuredContent.noop).toBe(true);
            expect(structuredContent.confirm_token).toBeUndefined();
            expect(structuredContent.summary).not.toContain('Re-identify');
            expect(structuredContent.effects.join('\n')).toContain('2 Sonarr series (Some Show, Some Show (2026))');
        });

        it('offers the repair as before with no Sonarr', async () => {
            const h = harness({ episodes: [healthy(1), newer] });
            const { structuredContent } = await h.call({ query: 'Dragon Ball Kai' });

            expect(structuredContent.summary).toContain('Re-identify');
            expect(structuredContent.confirm_token).toBeDefined();
        });
    });

    describe('films', () => {
        const MOVIE = 'aa939e2aa448fbe76b4f5eb80fa0d39f';
        const asFilm = (over: Record<string, unknown> = {}) => ({
            Id: MOVIE,
            Name: 'The Thing',
            ProductionYear: 2011,
            Path: '/movies/The Thing (1982)/The Thing (1982) [Bluray-1080p].mkv',
            ...over
        });
        const filmItem = seriesItem({ kind: 'movie', title: 'The Thing', playback: { user: 'Sam', itemId: MOVIE } });

        /** The year is the film's confident signal, standing in for the
         *  numbering a film does not have. */
        it('flags a film whose file names a different year', async () => {
            const h = harness({ item: filmItem, films: [asFilm()] });
            const { structuredContent } = await h.call({ query: 'The Thing' });

            expect(structuredContent.noop).toBe(false);
            expect(structuredContent.effects.join('\n')).toContain('year');
            expect(structuredContent.summary).toContain('its file names a different year');
        });

        /** Not the series wording: a film has no episodes and no numbering. */
        it('describes a film in film terms', async () => {
            const h = harness({ item: filmItem, films: [asFilm()] });
            const effects = (await h.call({ query: 'The Thing' })).structuredContent.effects.join('\n');

            expect(effects).toContain('The year in the filename disagrees');
            expect(effects).not.toContain('episode');
            expect(effects).not.toContain('only the title text');
        });

        it('is a no-op on a film whose file agrees with it', async () => {
            const h = harness({ item: filmItem, films: [asFilm({ ProductionYear: 1982 })] });
            expect((await h.call({ query: 'The Thing' })).structuredContent.noop).toBe(true);
        });

        it('prefers TMDB for a film, because Radarr is built on it', async () => {
            const h = harness({
                item: seriesItem({ kind: 'movie', title: 'The Thing', ids: { tmdb: 1234, tvdb: 9999 }, playback: { user: 'Sam', itemId: MOVIE } }),
                films: [asFilm()]
            });
            const preview = await h.call({ query: 'The Thing' });
            await h.call({ query: 'The Thing', confirm: preview.structuredContent.confirm_token });

            const apply = h.wrote.find(w => w.path.startsWith('/Items/RemoteSearch/Apply/'));
            expect(apply?.body).toEqual({ ProviderIds: { Tmdb: '1234' } });
        });
    });

    it('names every media server when none is configured', async () => {
        const h = harness({ adapters: 'none' });
        await expect(h.call({ query: 'Dragon Ball Kai' })).rejects.toThrow(/services\.jellyfin, services\.emby or services\.plex block/);
    });

    it('says so when no TVDB id is known, because the refresh may re-match the same way', async () => {
        const h = harness({ item: seriesItem({ ids: {} }) });
        const { structuredContent } = await h.call({ query: 'Dragon Ball Kai' });

        expect(structuredContent.effects.join('\n')).toContain('identity is not pinned');
    });

    describe('applying', () => {
        const confirmed = async (h: ReturnType<typeof harness>) => {
            const preview = await h.call({ query: 'Dragon Ball Kai' });
            return h.call({ query: 'Dragon Ball Kai', confirm: preview.structuredContent.confirm_token });
        };

        /**
         * One call, not two. Checked against the server source:
         * ApplySearchCriteria sets the provider ids and then awaits a full
         * refresh itself before answering, so a second /Refresh is another full
         * provider fetch of the same item for nothing.
         */
        it('pins the id and stops, because the identify call refreshes on its own', async () => {
            const h = harness();
            const { structuredContent } = await confirmed(h);

            expect(structuredContent.applied).toBe(true);

            const apply = h.wrote.find(w => w.path.startsWith('/Items/RemoteSearch/Apply/'));
            expect(apply?.body).toEqual({ ProviderIds: { Tvdb: String(TVDB) } });
            expect(h.wrote.some(w => w.path.endsWith('/Refresh'))).toBe(false);
        });

        /**
         * Jellyfin ignores query parameters it does not recognise, so a wrong
         * spelling returns 204 and changes nothing, a silent no-op reported as
         * a completed repair. The casing comes from the vendored spec.
         */
        it('spells the refresh parameters the way the server actually reads them', async () => {
            // The plain refresh only runs when there is no id to pin.
            const h = harness({ item: seriesItem({ ids: {} }) });
            await confirmed(h);

            const refresh = h.wrote.find(w => w.path.endsWith('/Refresh'));
            const params = new URLSearchParams(refresh?.query ?? '');
            expect(params.get('metadataRefreshMode')).toBe('FullRefresh');
            expect(params.get('imageRefreshMode')).toBe('FullRefresh');
            expect(params.get('replaceAllMetadata')).toBe('true');
        });

        it('does not apply an empty match when no provider id is known', async () => {
            const h = harness({ item: seriesItem({ ids: {} }) });
            await confirmed(h);

            expect(h.wrote.some(w => w.path.startsWith('/Items/RemoteSearch/Apply/'))).toBe(false);
            expect(h.wrote.some(w => w.path.endsWith('/Refresh'))).toBe(true);
        });

        /** The queued path is the only one that cannot answer yet. */
        it('says the count may improve only when the refresh was queued', async () => {
            const queued = harness({ item: seriesItem({ ids: {} }) });
            const { structuredContent } = await confirmed(queued);
            expect(JSON.stringify(structuredContent.result)).toContain('queues');
        });

        /** The identify path finished the work before replying, so an unchanged
         *  count is a final answer and saying "may be too early" would be a
         *  hedge the server has already resolved. */
        it('gives a final answer when the server finished before replying', async () => {
            const h = harness();
            const { structuredContent } = await confirmed(h);
            const text = JSON.stringify(structuredContent.result);

            expect(text).toContain('final answer');
            expect(text).not.toContain('too early');
            expect(text).not.toContain('Matched to');
        });

        it('is refused outright when the destructive tier is off', async () => {
            const h = harness({
                config: jellyfinConfig({ permissions: { safe_write: true, destructive: false } } as Partial<MultiUserServiceConfig>)
            });
            await expect(confirmed(h)).rejects.toThrow();
            expect(h.wrote).toHaveLength(0);
        });
    });
});

/**
 * The failure this whole group exists for: the first live run of fix_metadata
 * returned `applied: true` having changed nothing, because every mismatching
 * episode was pinned to its own (wrong) provider id and a refresh re-fetches
 * each episode from the id stored on it.
 */
describe('episodes pinned to their own provider ids', () => {
    const pinned = (n: number) => ({ ...broken(n), ProviderIds: { AniDB: '97203', Tvdb: '507731' } });

    it('states the wider scope in the preview, before it is confirmed', async () => {
        const h = harness({ episodes: [pinned(1)] });
        const { structuredContent } = await h.call({ query: 'Dragon Ball Kai' });

        expect(structuredContent.summary).toContain('expected to change nothing');
        expect(structuredContent.effects.join('\n')).toContain('EXPECTED TO ACHIEVE NOTHING');
    });

    it('counts only the pinned mismatches, not every mismatch', async () => {
        const h = harness({ episodes: [pinned(1), broken(2), healthy(1)] });
        const text = (await h.call({ query: 'Dragon Ball Kai' })).structuredContent.effects.join('\n');

        expect(text).toContain('1 of the 2 mismatching episodes were matched to a specific provider episode');
        expect(text).not.toContain('EXPECTED TO ACHIEVE NOTHING');
    });

    it('says when the mismatches are a shifted episode order', async () => {
        const at = (n: number, name: string, file: string) => ({
            Id: episodeId(n + 20),
            Name: name,
            IndexNumber: n,
            ParentIndexNumber: 1,
            Path: `/storage/tv/Some Show/Season 01/Some Show - S01E0${n} - ${file} [Bluray-1080p].mkv`
        });
        const h = harness({ episodes: [at(1, 'Stray Dog Strut', 'Asteroid Blues'), at(2, 'Honky Tonk Women', 'Stray Dog Strut')] });
        const effects = (await h.call({ query: 'Dragon Ball Kai' })).structuredContent.effects.join('\n');
        expect(effects).toContain('2 of the 2 mismatching episodes carry the title Jellyfin gives another episode in the same season');
    });

    it('says when the filename and the title are in different languages', async () => {
        const h = harness({
            episodes: [
                {
                    Id: episodeId(31),
                    Name: 'The Monster of the Sea',
                    IndexNumber: 1,
                    ParentIndexNumber: 1,
                    Path: '/storage/tv/Some Show/Season 01/Some Show - S01E01 - El monstruo del mar [Bluray-1080p].mkv'
                }
            ]
        });
        const effects = (await h.call({ query: 'Dragon Ball Kai' })).structuredContent.effects.join('\n');
        expect(effects).toContain('1 of the 1 mismatching episodes have the filename and the Jellyfin title in different languages');
    });

    it('says nothing about pinning when no episode carries an id', async () => {
        const h = harness();
        const text = (await h.call({ query: 'Dragon Ball Kai' })).structuredContent.effects.join('\n');

        expect(text).not.toContain('pinned');
    });

    /** A write the preview predicts will do nothing no longer issues a token:
     *  confirming a destructive no-op is how confirming becomes reflexive. */
    it('does not offer to confirm a repair it expects to achieve nothing', async () => {
        const h = harness({ episodes: [pinned(1)] });
        const { structuredContent } = await h.call({ query: 'Dragon Ball Kai' });

        expect(structuredContent.noop).toBe(true);
        expect(structuredContent.confirm_token).toBeUndefined();
        expect(h.wrote).toHaveLength(0);
    });

    it('reports the repair unverified when the mismatch count did not move', async () => {
        // Unpinned, so the repair is worth attempting and a token is issued.
        const h = harness({ episodes: [broken(1)] });
        const preview = await h.call({ query: 'Dragon Ball Kai' });
        const { structuredContent } = await h.call({
            query: 'Dragon Ball Kai',
            confirm: preview.structuredContent.confirm_token
        });

        // The write itself did happen: this is not a failed call.
        expect(structuredContent.applied).toBe(true);
        const result = structuredContent.result as { verified: boolean; note: string };
        expect(result.verified).toBe(false);
        expect(result.note).toContain('NOT FIXED');
    });
});

const PLEX_SERIES = '900100';

const plexConfig = (over: { allow?: boolean; destructive?: boolean } = {}): PlexServiceConfig => ({
    url: 'http://192.0.2.20:32400',
    api_key: 'tok',
    timeout_ms: 10_000,
    default_user: 'Sam',
    allow_other_users: false,
    allow_metadata_repair: over.allow ?? true,
    permissions: { safe_write: true, destructive: over.destructive ?? true }
});

/** Plex never matched these, so they carry no Guid and are not pinned. */
const plexEpisode = (n: number) => ({
    ratingKey: `90010${n}`,
    type: 'episode',
    title: 'Fixture show 2',
    parentIndex: 1,
    index: n,
    Media: [{ Part: [{ file: `/library/tv/Fixture show 2/Season 01/Fixture show 2 - S01E0${n} - Some other words.mkv` }] }]
});

const plexSeries = (over: Partial<MergedItem> = {}): MergedItem =>
    seriesItem({ title: 'Fixture show 2', ids: { tvdb: 900 }, playback: { user: 'Sam', itemId: PLEX_SERIES }, ...over });

function plexHarness(
    opts: { allow?: boolean; destructive?: boolean; item?: MergedItem; films?: Record<string, unknown>[];
        episodes?: Record<string, unknown>[];
        /** Served once a write has gone out. */
        repaired?: Record<string, unknown>[];
        /** Served one per read once a write has gone out, the last one repeating. */
        reads?: Record<string, unknown>[][];
        /** The same for the film read. */
        filmReads?: Record<string, unknown>[];
        /** More of the index, as the row Radarr holds for a film Plex matched to another. */
        others?: MergedItem[];
        /** What Radarr's lookup answers for a TMDB id. Absent: no Radarr. */
        lookup?: (id: string) => Promise<{ title: string; year?: number }>;
        /** How many reads after the write answer 503, as Plex does mid-refresh. */
        failAfterWrite?: number;
    } = {}
) {
    const config = plexConfig(opts);
    const timing = instant();
    let readsAfter = 0;
    let filmReadsAfter = 0;
    const sent: { method: string; path: string; params: Record<string, string> }[] = [];

    const impl = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        const method = init?.method ?? 'GET';
        sent.push({ method, path: url.pathname, params: Object.fromEntries(url.searchParams) });

        if (method === 'PUT') return new Response(null);
        if (url.pathname === '/accounts') return jsonResponse({ MediaContainer: { Account: [{ id: 1, name: 'Sam' }] } });
        if (url.pathname === '/library/sections') {
            return jsonResponse({
                MediaContainer: {
                    Directory: [
                        { key: '1', type: 'movie', agent: 'tv.plex.agents.movie', language: 'en-US' },
                        { key: '2', type: 'show', agent: 'tv.plex.agents.series', language: 'en-US' }
                    ]
                }
            });
        }
        // Like real Plex: list rows carry no Field, the item read does.
        const listed = (rows: Record<string, unknown>[] | undefined) =>
            jsonResponse({ MediaContainer: { Metadata: rows?.map(({ Field: _f, ...row }) => row) } });
        if (url.pathname === `/library/metadata/${PLEX_SERIES}/allLeaves`) {
            const written = sent.some(s => s.method === 'PUT');
            if (written && opts.failAfterWrite !== undefined && readsAfter < opts.failAfterWrite) {
                readsAfter++;
                return jsonResponse({ message: 'busy' }, 503);
            }
            if (written && opts.reads !== undefined) {
                return listed(opts.reads[Math.min(readsAfter++, opts.reads.length - 1)]);
            }
            return listed((written ? opts.repaired : undefined) ?? opts.episodes ?? [plexEpisode(1)]);
        }
        if (url.pathname === '/library/sections/1/all') return listed(opts.films ?? []);
        const episode = (opts.episodes ?? [plexEpisode(1)]).find(e => url.pathname === `/library/metadata/${String(e.ratingKey)}`);
        if (episode !== undefined) return jsonResponse({ MediaContainer: { Metadata: [episode] } });
        if (url.pathname.endsWith('/matches')) {
            return jsonResponse({ MediaContainer: { SearchResult: [{ guid: 'plex://show/fixture2', name: 'Fixture show 2', year: 2001, score: 100 }] } });
        }
        const film = (opts.films ?? []).find(f => url.pathname === `/library/metadata/${String(f.ratingKey)}`);
        if (film !== undefined) {
            const later = sent.some(s => s.method === 'PUT') ? opts.filmReads : undefined;
            const row = later === undefined ? film : later[Math.min(filmReadsAfter++, later.length - 1)];
            return jsonResponse({ MediaContainer: { Metadata: [row] } });
        }
        if (url.pathname === `/library/metadata/${PLEX_SERIES}`) {
            return jsonResponse({ MediaContainer: { Metadata: [{ ratingKey: PLEX_SERIES, type: 'show', librarySectionID: 2 }] } });
        }
        return jsonResponse({ message: 'not found' }, 404);
    }) as unknown as typeof fetch;

    const adapter = new PlexAdapter(config, impl);
    const audit = WriteAudit.ephemeral();

    let call: Call = () => Promise.reject(new Error('not registered'));
    const server = {
        registerTool(_n: string, cfg: { inputSchema: z.ZodObject }, handler: Call) {
            call = args => handler(cfg.inputSchema.parse(args) as Record<string, unknown>);
        }
    };
    const loader = {
        load: async () => ({ index: { search: () => [opts.item ?? plexSeries()], searchRanked: () => [{ item: opts.item ?? plexSeries(), rank: 0 }], all: () => [opts.item ?? plexSeries(), ...(opts.others ?? [])] }, degraded: [] }),
        invalidate: vi.fn()
    } as unknown as LibraryLoader;

    registerFixMetadata(
        server as never,
        {
            permissions: permissionSourceFrom(instancesOf({ plex: config as unknown as AnyServiceConfig })),
            confirm: new ConfirmTokens(),
            audit,
            library: loader
        },
        { primary: { adapter, identity: new IdentityResolver(adapter, config) } },
        loader,
        timing,
        undefined,
        opts.lookup === undefined ? [] : [{ id: 'radarr', type: 'radarr', lookupForAdd: opts.lookup, addMedia: vi.fn() } as unknown as ServiceAdapter]
    );

    return {
        call: (a: Record<string, unknown>) => call(a),
        sent,
        audit,
        timing,
        writes: () => sent.filter(s => s.method === 'PUT')
    };
}

const PLEX_OFF_REMEDY =
    'Set services.plex.allow_metadata_repair: true in config.yaml, or tick it on the Plex card, to allow it.';

describe('fix_metadata on Plex', () => {
    const confirmed = async (h: ReturnType<typeof plexHarness>, query = 'Fixture show 2') => {
        const preview = await h.call({ query });
        return h.call({ query, confirm: preview.structuredContent.confirm_token });
    };

    it('previews against Plex and binds the token to the Plex item', async () => {
        const h = plexHarness();
        const { structuredContent } = await h.call({ query: 'Fixture show 2' });

        expect(structuredContent.service).toBe('plex');
        expect(structuredContent.target).toBe(`plex:${PLEX_SERIES}`);
        expect(structuredContent.confirm_token).toBeDefined();
        expect(h.writes()).toHaveLength(0);
    });

    it('matches by the TVDB id and refreshes on confirm', async () => {
        const h = plexHarness();
        const { structuredContent } = await confirmed(h);

        expect(structuredContent.applied).toBe(true);
        expect(h.writes().map(w => w.path)).toEqual([`/library/metadata/${PLEX_SERIES}/match`, `/library/metadata/${PLEX_SERIES}/refresh`]);
        expect(h.sent.find(s => s.path.endsWith('/matches'))?.params.title).toBe('tvdb-900');
    });

    it('does not claim the repair worked, because Plex refreshes in the background', async () => {
        const h = plexHarness();
        const result = (await confirmed(h)).structuredContent.result as { verified: boolean; note: string };

        expect(result.verified).toBe(false);
        expect(result.note).toContain('NOT VERIFIED');
        expect(result.note).toContain('get_metadata_issues again in a few minutes');
        expect(result.note).toContain('after waiting 30 seconds');
    });

    it('says what Plex matched the item to', async () => {
        const h = plexHarness();
        const { note } = (await confirmed(h)).structuredContent.result as { note: string };

        expect(note).toMatch(/Matched to <<untrusted:[^>]*>>Fixture show 2<<\/>> \(2001\)\./);
    });

    it('says what Plex matched to when the repair already shows', async () => {
        const fixed = { ...plexEpisode(1), title: 'Some other words' };
        const h = plexHarness({ repaired: [fixed] });
        const { note } = (await confirmed(h)).structuredContent.result as { note: string };

        expect(note).toContain('Repaired');
        expect(note).toMatch(/Matched to .*Fixture show 2.* \(2001\)\./);
    });

    /** #312 on 1.44.4: only `structuredContent` said whether it worked (#234). */
    it('puts the verdict in the text', async () => {
        const fixed = { ...plexEpisode(1), title: 'Some other words' };
        const result = await confirmed(plexHarness({ repaired: [fixed] }));
        const { note } = result.structuredContent.result as { note: string };

        expect(result.content[0]?.text).toContain(note);
    });

    it('says a numbering mismatch on Plex usually needs a rename, not a rematch', async () => {
        const h = plexHarness({ episodes: [{ ...plexEpisode(1), index: 7 }] });
        const effects = (await h.call({ query: 'Fixture show 2' })).structuredContent.effects.join('\n');
        expect(effects).toContain('Plex takes season and episode numbers from the file names');
    });

    it('leaves the rename line out on Plex when only titles disagree', async () => {
        const h = plexHarness();
        const effects = (await h.call({ query: 'Fixture show 2' })).structuredContent.effects.join('\n');
        expect(effects).not.toContain('Plex takes season and episode numbers');
    });

    it('names no match on a plain refresh', async () => {
        const h = plexHarness({ item: plexSeries({ ids: {} }) });
        const { note } = (await confirmed(h)).structuredContent.result as { note: string };
        expect(note).not.toContain('Matched to');
    });

    it('matches a film by its TMDB id', async () => {
        const film = {
            ratingKey: '900200',
            type: 'movie',
            title: 'Fixture film',
            year: 2011,
            librarySectionID: 1,
            Media: [{ Part: [{ file: '/library/movies/Fixture film (1982)/Fixture film (1982).mkv' }] }]
        };
        const h = plexHarness({
            item: plexSeries({ kind: 'movie', title: 'Fixture film', ids: { tmdb: 901, tvdb: 902 }, playback: { user: 'Sam', itemId: '900200' } }),
            films: [film]
        });
        await confirmed(h, 'Fixture film');

        expect(h.sent.find(s => s.path === '/library/metadata/900200/matches')?.params).toMatchObject({
            title: 'tmdb-901',
            agent: 'tv.plex.agents.movie'
        });
        expect(h.writes().map(w => w.path)).toEqual(['/library/metadata/900200/match', '/library/metadata/900200/refresh']);
    });

    /** #312: Cannibal! The Musical kept Plex's year after a repair. The Plex
     *  Movie agent takes the year from Plex's own metadata, not from TMDB. */
    describe('a film Plex already matched to the id the repair pins', () => {
        const film = {
            ratingKey: '900300',
            type: 'movie',
            title: 'Fixture musical',
            year: 1993,
            librarySectionID: 1,
            Guid: [{ id: 'tmdb://903' }],
            Media: [{ Part: [{ file: '/library/movies/Fixture musical (1996)/Fixture musical (1996).mkv' }] }]
        };
        const preview = async () => {
            const h = plexHarness({
                item: plexSeries({ kind: 'movie', title: 'Fixture musical', ids: { tmdb: 903 }, playback: { user: 'Sam', itemId: '900300' } }),
                films: [film]
            });
            return (await h.call({ query: 'Fixture musical' })).structuredContent;
        };

        it('does not say the year comes from TMDB', async () => {
            const { summary } = await preview();
            expect(summary).not.toContain('against TMDB');
            expect(summary).toContain("Plex's own metadata");
        });

        it('says the year is not expected to move', async () => {
            const effects = (await preview()).effects.join('\n');
            expect(effects).toContain('already matched to TMDB 903');
            expect(effects).toContain('not expected to change the year');
        });
    });

    /** #844: Plex matched the file of Control (2022) to Under Her Control (2022). */
    describe('a film Radarr knows by another TMDB id', () => {
        const film = (over: Record<string, unknown> = {}) => ({
            ratingKey: '900400',
            type: 'movie',
            title: 'Under Her Control',
            year: 2022,
            librarySectionID: 1,
            Guid: [{ id: 'tmdb://946703' }],
            Media: [{ Part: [{ file: '/library/movies/Control (2022)/Control (2022).mkv' }] }],
            ...over
        });
        const right = film({ title: 'Control', Guid: [{ id: 'tmdb://986088' }] });
        const onPlex = plexSeries({
            kind: 'movie',
            title: 'Under Her Control',
            year: 2022,
            ids: { tmdb: 946703 },
            playback: { user: 'Sam', itemId: '900400' },
            presence: 'jellyfin_only'
        });
        const { playback: _p, ...bare } = plexSeries();
        const inRadarr: MergedItem = {
            ...bare,
            kind: 'movie',
            title: 'Control',
            year: 2022,
            ids: { tmdb: 986088 },
            acquisition: { service: 'radarr', id: '7', monitored: true, hasFile: true, path: '/movies/Control (2022)' },
            presence: 'arr_only'
        };
        const harnessed = (over: Parameters<typeof plexHarness>[0] = {}) => plexHarness({ item: onPlex, others: [inRadarr], films: [film()], ...over });
        const args = { id: 'plex:900400' };

        it('previews both ids, and says Radarr could be the wrong one', async () => {
            const { summary, effects, confirm_token } = (await harnessed().call(args)).structuredContent;
            expect(summary).toContain('TMDB 986088');
            expect(summary).toContain('TMDB 946703');
            expect(effects.join('\n')).toContain('If Radarr has the wrong film');
            expect(effects.join('\n')).not.toContain("the media server's own id");
            expect(confirm_token).toBeDefined();
        });

        it("re-matches to Radarr's id and checks that Plex took it", async () => {
            const h = harnessed({ filmReads: [right] });
            const preview = await h.call(args);
            const { structuredContent } = await h.call({ ...args, confirm: preview.structuredContent.confirm_token });

            expect(h.sent.find(s => s.path.endsWith('/matches'))?.params.title).toBe('tmdb-986088');
            expect(structuredContent.result).toMatchObject({ verified: true, mismatchesBefore: 1, mismatchesAfter: 0 });
        });

        it('does not call a film with no id yet repaired', async () => {
            const h = harnessed({ filmReads: [film({ title: 'Control', Guid: [] })] });
            const preview = await h.call(args);
            const { structuredContent } = await h.call({ ...args, confirm: preview.structuredContent.confirm_token });
            expect(structuredContent.result).toMatchObject({ verified: false, mismatchesAfter: 1 });
        });

        it("finds the Plex item by Radarr's title", async () => {
            const h = harnessed({ item: inRadarr, others: [onPlex] });
            const { structuredContent } = await h.call({ query: 'Control' });
            expect(structuredContent.target).toBe('plex:900400');
            expect(structuredContent.confirm_token).toBeDefined();
        });

        it('still says a film Plex has no file for is not there', async () => {
            const h = harnessed({ item: inRadarr, others: [], films: [] });
            await expect(h.call({ query: 'Control' })).rejects.toThrow(/is not in Plex/);
        });

        it('leaves a film whose ids agree alone', async () => {
            const h = harnessed({ item: { ...inRadarr, playback: { user: 'Sam', itemId: '900400' } }, others: [], films: [film({ Guid: [{ id: 'tmdb://986088' }] })] });
            expect((await h.call(args)).structuredContent.noop).toBe(true);
        });

        describe('with the film chosen by `tmdb_id`', () => {
            const chosen = { ...args, tmdb_id: 555 };
            const agreed = { item: { ...inRadarr, playback: { user: 'Sam', itemId: '900400' } }, others: [], films: [film({ Guid: [{ id: 'tmdb://986088' }] })] };

            it('previews the film by name, even when nothing disagrees', async () => {
                const lookup = vi.fn(async () => ({ title: 'Third Film', year: 2021 }));
                const { summary, effects, confirm_token } = (await harnessed({ ...agreed, lookup }).call(chosen)).structuredContent;
                expect(lookup).toHaveBeenCalledWith('555');
                expect(summary).toContain('Third Film (2021)');
                expect(summary).toContain('TMDB 555');
                expect(effects.join('\n')).toContain('Radarr has this file as Control (TMDB 986088)');
                expect(confirm_token).toBeDefined();
            });

            it("wins over Radarr's id, and is checked after the write", async () => {
                const h = harnessed({ filmReads: [film({ title: 'Third Film', Guid: [{ id: 'tmdb://555' }] })] });
                const preview = await h.call(chosen);
                const { structuredContent } = await h.call({ ...chosen, confirm: preview.structuredContent.confirm_token });
                expect(h.sent.find(s => s.path.endsWith('/matches'))?.params.title).toBe('tmdb-555');
                expect(structuredContent.result).toMatchObject({ verified: true, mismatchesBefore: 1, mismatchesAfter: 0 });
            });

            it('says when the id could not be named', async () => {
                for (const lookup of [undefined, () => Promise.reject(new Error('down'))]) {
                    const { effects, confirm_token } = (await harnessed(lookup === undefined ? {} : { lookup }).call(chosen)).structuredContent;
                    expect(effects.join('\n')).toContain('could not be looked up');
                    expect(confirm_token).toBeDefined();
                }
            });

            it('writes nothing when Plex already holds that id', async () => {
                const h = harnessed();
                expect((await h.call({ ...args, tmdb_id: 946703 })).structuredContent.noop).toBe(true);
                expect(h.writes()).toHaveLength(0);
            });

            it('does not accept a token given for another id', async () => {
                const h = harnessed();
                const preview = await h.call(chosen);
                await h.call({ ...args, tmdb_id: 556, confirm: preview.structuredContent.confirm_token }).catch(() => undefined);
                expect(h.writes()).toHaveLength(0);
            });

            it('offers no token while the title is locked', async () => {
                const { summary, noop } = (await harnessed({ films: [film({ Field: [{ name: 'title', locked: true }] })] }).call(chosen)).structuredContent;
                expect(noop).toBe(true);
                expect(summary).toContain('locked');
            });

            it('is refused for a series and a book', async () => {
                await expect(plexHarness().call({ query: 'Fixture show 2', tmdb_id: 555 })).rejects.toThrow(/`tmdb_id` is for a film/);
                await expect(harnessed().call({ id: 'grimmory:5', tmdb_id: 555, dry_run: true })).rejects.toThrow(/`tmdb_id` is for a film/);
            });
        });
    });

    it('only refreshes when no provider id is known', async () => {
        const h = plexHarness({ item: plexSeries({ ids: {} }) });
        await confirmed(h);

        expect(h.writes().map(w => w.path)).toEqual([`/library/metadata/${PLEX_SERIES}/refresh`]);
        expect(h.sent.some(s => s.path.endsWith('/matches'))).toBe(false);
    });

    it('previews the real mismatches with the setting off, refused and with no token', async () => {
        const h = plexHarness({ allow: false });
        const { structuredContent } = await h.call({ query: 'Fixture show 2', dry_run: true });

        expect(structuredContent.noop).toBe(false);
        expect(structuredContent.effects.join('\n')).toContain('Some other words');
        expect(structuredContent.permission).toEqual({ allowed: false, reason: 'Plex repair is off', remedy: PLEX_OFF_REMEDY });
        expect(structuredContent.confirm_token).toBeUndefined();
        expect(h.writes()).toHaveLength(0);
    });

    it('refuses the write with the setting off and audits it as denied', async () => {
        const h = plexHarness({ allow: false });
        await expect(h.call({ query: 'Fixture show 2' })).rejects.toThrow(/Plex repair is off/);

        expect(h.audit.recent()[0]).toMatchObject({
            tool: 'fix_metadata',
            service: 'plex',
            target: 'Fixture show 2',
            outcome: 'denied',
            detail: 'Plex repair is off'
        });
        expect(h.writes()).toHaveLength(0);
    });

    it('names the setting ahead of the destructive tier when both are off', async () => {
        const h = plexHarness({ allow: false, destructive: false });
        await expect(h.call({ query: 'Fixture show 2' })).rejects.toThrow(/Plex repair is off/);
    });

    it('is refused when the destructive tier is off, even with the setting on', async () => {
        const h = plexHarness({ destructive: false });
        await expect(h.call({ query: 'Fixture show 2' })).rejects.toThrow(/destructive writes are disabled for plex/);
        expect(h.writes()).toHaveLength(0);
    });

    describe('waiting on the queued refresh', () => {
        const ep = (n: number, title = 'Some other words') => ({ ...plexEpisode(n), title });

        /** Cowboy Bebop: one read straight after caught the show mid-rebuild
         *  with nothing to compare, and called that repaired. */
        it('does not call a show with fewer episodes to compare repaired', async () => {
            const h = plexHarness({ episodes: [plexEpisode(1), plexEpisode(2)], reads: [[], [plexEpisode(1), plexEpisode(2)]] });
            const result = (await confirmed(h)).structuredContent.result as { verified: boolean; note: string; mismatchesAfter: number };

            expect(result.verified).toBe(false);
            expect(result.mismatchesAfter).toBe(2);
            expect(result.note).toContain('NOT VERIFIED');
        });

        it('says so when the show is still rebuilding at the end of the wait', async () => {
            const h = plexHarness({ episodes: [plexEpisode(1), plexEpisode(2)], reads: [[ep(1)]] });
            const result = (await confirmed(h)).structuredContent.result as { verified: boolean; note: string };

            expect(result.verified).toBe(false);
            expect(result.note).toContain('still rebuilding');
            expect(result.note).toContain('compared 1 of the 2 episodes');
        });

        /** Scooby-Doo: the refresh landed seconds after the single read. */
        it('waits for a film whose refresh lands after the first read', async () => {
            const film = {
                ratingKey: '900200',
                type: 'movie',
                title: 'Fixture film',
                year: 2011,
                librarySectionID: 1,
                Media: [{ Part: [{ file: '/library/movies/Fixture film (1982)/Fixture film (1982).mkv' }] }]
            };
            const h = plexHarness({
                item: plexSeries({ kind: 'movie', title: 'Fixture film', ids: { tmdb: 901 }, playback: { user: 'Sam', itemId: '900200' } }),
                films: [film],
                filmReads: [film, { ...film, year: 1982 }]
            });
            const result = (await confirmed(h, 'Fixture film')).structuredContent.result as { verified: boolean; note: string };

            expect(result.verified).toBe(true);
            expect(result.note).toContain('Repaired: 1 of 1');
            expect(result.note).toContain('held across two reads');
        });

        it('does not trust an improvement that a second read takes back', async () => {
            const h = plexHarness({ episodes: [plexEpisode(1)], reads: [[ep(1, 'Fixture show 2')], [ep(1)], [plexEpisode(1)]] });
            const result = (await confirmed(h)).structuredContent.result as { verified: boolean };
            expect(result.verified).toBe(false);
        });

        it('stops waiting once the result holds', async () => {
            const h = plexHarness({ repaired: [ep(1)] });
            await confirmed(h);
            expect(h.timing.slept).toEqual([5_000]);
        });

        /** Broken Darkness: repaired, and reported as a 503 from the read after. */
        it('reads through a 503 while Plex refreshes the item', async () => {
            const h = plexHarness({ failAfterWrite: 2, repaired: [ep(1)] });
            const { structuredContent } = await confirmed(h);
            const result = structuredContent.result as { verified: boolean; note: string };

            expect(structuredContent.applied).toBe(true);
            expect(result.verified).toBe(true);
            expect(result.note).toContain('Repaired');
        });

        it('reports an unchecked repair, not an error, when every read fails', async () => {
            const h = plexHarness({ failAfterWrite: 100 });
            const { structuredContent } = await confirmed(h);
            const result = structuredContent.result as { verified: boolean; note: string; mismatchesAfter?: number };

            expect(structuredContent.applied).toBe(true);
            expect(result.verified).toBe(false);
            expect(result.mismatchesAfter).toBeUndefined();
            expect(result.note).toContain('answered every read after it with an error');
            expect(result.note).toContain('Matched to');
        });

        it('gives up after the wait', async () => {
            const h = plexHarness();
            await confirmed(h);
            expect(h.timing.slept).toHaveLength(6);
        });
    });

    describe('locked fields', () => {
        const lockedFilm = {
            ratingKey: '900200',
            type: 'movie',
            title: 'Fixture film',
            year: 2001,
            librarySectionID: 1,
            Field: [{ name: 'originallyAvailableAt', locked: true }],
            Media: [{ Part: [{ file: '/library/movies/Fixture film (1998)/Fixture film (1998).mkv' }] }]
        };
        const filmItem = plexSeries({ kind: 'movie', title: 'Fixture film', ids: { tmdb: 901 }, playback: { user: 'Sam', itemId: '900200' } });

        it('does not offer a repair a lock would ignore', async () => {
            const h = plexHarness({ item: filmItem, films: [lockedFilm] });
            const { structuredContent } = await h.call({ query: 'Fixture film' });

            expect(structuredContent.noop).toBe(true);
            expect(structuredContent.confirm_token).toBeUndefined();
            expect(structuredContent.summary).toContain('locked in Plex');
            expect(structuredContent.effects.join('\n')).toContain('unlock it on the item first');
        });

        it('offers it again once the field is unlocked', async () => {
            const h = plexHarness({ item: filmItem, films: [{ ...lockedFilm, Field: [{ name: 'originallyAvailableAt', locked: false }] }] });
            const { structuredContent } = await h.call({ query: 'Fixture film' });
            expect(structuredContent.confirm_token).toBeDefined();
        });

        /** Plex leaves Field off allLeaves, so an episode lock needs the item read. */
        it('sees an episode lock that only the item read carries', async () => {
            const h = plexHarness({ episodes: [{ ...plexEpisode(1), Field: [{ name: 'title', locked: true }] }] });
            const { structuredContent } = await h.call({ query: 'Fixture show 2' });

            expect(structuredContent.noop).toBe(true);
            expect(structuredContent.confirm_token).toBeUndefined();
            expect(h.sent.some(s => s.path === '/library/metadata/900101')).toBe(true);
        });

        it('reads locks only for the episodes that disagree', async () => {
            const fine = { ...plexEpisode(2), title: 'Some other words' };
            const h = plexHarness({ episodes: [plexEpisode(1), fine] });
            await h.call({ query: 'Fixture show 2' });

            expect(h.sent.some(s => s.path === '/library/metadata/900101')).toBe(true);
            expect(h.sent.some(s => s.path === '/library/metadata/900102')).toBe(false);
        });

        it('no longer says every hand edit is overwritten', async () => {
            const h = plexHarness();
            const effects = (await h.call({ query: 'Fixture show 2' })).structuredContent.effects.join('\n');
            expect(effects).toContain('unless the field is locked');
        });
    });

    describe('by id', () => {
        /** The Fall: the title resolved to the film Fall, the id cannot. */
        it('takes the id get_metadata_issues prints', async () => {
            const h = plexHarness({ item: plexSeries({ title: 'Some other title' }) });
            const { structuredContent } = await h.call({ id: `plex:${PLEX_SERIES}` });
            expect(structuredContent.target).toBe(`plex:${PLEX_SERIES}`);
            expect(structuredContent.confirm_token).toBeDefined();
        });

        it('keeps the managed ids when the item is in the library index', async () => {
            const h = plexHarness();
            const preview = await h.call({ id: PLEX_SERIES });
            await h.call({ id: PLEX_SERIES, confirm: preview.structuredContent.confirm_token });
            expect(h.sent.find(s => s.path.endsWith('/matches'))?.params.title).toBe('tvdb-900');
        });

        it('falls back to the media server for an item no index entry names', async () => {
            const h = plexHarness({ item: plexSeries({ playback: { user: 'Sam', itemId: '1' } }) });
            const { structuredContent } = await h.call({ id: `plex:${PLEX_SERIES}` });

            expect(structuredContent.target).toBe(`plex:${PLEX_SERIES}`);
            expect(structuredContent.effects.join('\n')).toContain('No provider id is known');
        });

        it('asks for one of the two when given neither', async () => {
            const h = plexHarness();
            await expect(h.call({})).rejects.toThrow(/`query`, or give its `id`/);
        });
    });
});

/** Checked against MetadataService.cs at v12.1: LockData skips every provider, LockedFields keeps the named field. */
describe('locks on Jellyfin', () => {
    const MOVIE = 'aa939e2aa448fbe76b4f5eb80fa0d39f';
    const film = (over: Record<string, unknown> = {}) => ({
        Id: MOVIE,
        Name: 'The Thing',
        ProductionYear: 2011,
        Path: '/movies/The Thing (1982)/The Thing (1982) [Bluray-1080p].mkv',
        ...over
    });
    const filmItem = seriesItem({ kind: 'movie', title: 'The Thing', playback: { user: 'Sam', itemId: MOVIE } });

    it('asks for the lock fields on both reads', async () => {
        const seen: string[] = [];
        const impl = (async (input: string | URL | Request) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            seen.push(url.searchParams.get('Fields') ?? '');
            return jsonResponse({ Items: [] });
        }) as unknown as typeof fetch;
        const adapter = new JellyfinAdapter(jellyfinConfig(), impl);
        const user = { id: 'user-sam', name: 'Sam' };

        await adapter.readEpisodeMetadata(user, SERIES);
        await adapter.readMovieMetadata(user);
        expect(seen).toEqual(['Path,ProviderIds,Settings', 'Path,ProviderIds,Settings']);
    });

    it('does not offer a repair on a locked item, because a refresh skips it entirely', async () => {
        const h = harness({ item: filmItem, films: [film({ LockData: true, LockedFields: [] })] });
        const { structuredContent } = await h.call({ query: 'The Thing' });
        const effects = structuredContent.effects.join('\n');

        expect(structuredContent.noop).toBe(true);
        expect(structuredContent.confirm_token).toBeUndefined();
        expect(structuredContent.summary).toContain('locked in Jellyfin');
        expect(effects).toContain('Lock this item to prevent future metadata changes');
        expect(effects).not.toContain('Fix Match');
    });

    it('treats a locked Name as a locked title', async () => {
        const named = { ...broken(1), LockData: false, LockedFields: ['Name'] };
        const titleOnly = { ...named, IndexNumber: 1, ParentIndexNumber: 1, Path: '/tv/Some Show/Season 01/Some Show - S01E01 - Videl Crisis Urgent.mkv' };
        const h = harness({ episodes: [titleOnly] });
        const { structuredContent } = await h.call({ query: 'Dragon Ball Kai' });

        expect(structuredContent.noop).toBe(true);
        expect(structuredContent.confirm_token).toBeUndefined();
    });

    /** Jellyfin has no year lock, so only LockData can hold a year. */
    it('ignores locks on fields a mismatch is not about', async () => {
        const h = harness({ item: filmItem, films: [film({ LockData: false, LockedFields: ['Name', 'Overview'] })] });
        const { structuredContent } = await h.call({ query: 'The Thing' });
        expect(structuredContent.confirm_token).toBeDefined();
    });
});

describe('fix_metadata with two media servers', () => {
    const mismatching = [{ id: 'e1', name: 'Real Title', season: 1, episode: 1, path: '/tv/Show/Season 01/Show - S01E05 - Other words.mkv' }];
    const fake = (id: 'plex' | 'jellyfin' | 'emby') =>
        ({
            id,
            type: id,
            readEpisodeMetadata: vi.fn(async () => mismatching),
            readMovieMetadata: vi.fn(async () => []),
            repairMetadata: vi.fn(async () => ({ settled: true }))
        }) as unknown as MediaServerAdapter & {
            readEpisodeMetadata: ReturnType<typeof vi.fn>;
            repairMetadata: ReturnType<typeof vi.fn>;
        };
    const viewers = { plex: { id: 'u-plex', name: 'PlexOwner' }, jellyfin: { id: 'u-jf', name: 'Sam' }, emby: { id: 'u-emby', name: 'Sam' } };
    const identityOf = (id: 'plex' | 'jellyfin' | 'emby') => {
        const resolve = vi.fn(async () => viewers[id]);
        return { identity: { resolve } as unknown as IdentityResolver, resolve };
    };
    const dualItem = seriesItem({
        playback: { user: 'Sam', itemId: 'p9' },
        media_servers: { plex: { present: true, itemId: 'p9' }, jellyfin: { present: true, itemId: 'j9' } }
    });

    function dual(
        opts: {
            plexRepair?: boolean;
            primary?: 'plex' | 'jellyfin';
            ceiling?: ReadonlySet<WriteTier>;
            snapshot?: { item: MergedItem; degraded: string[] };
        } = {}
    ) {
        const plex = fake('plex');
        const jellyfin = fake('jellyfin');
        const plexId = identityOf('plex');
        const jellyfinId = identityOf('jellyfin');
        const item = opts.snapshot?.item ?? dualItem;
        const configured = permissionSourceFrom(
            instancesOf({
                jellyfin: jellyfinConfig() as unknown as AnyServiceConfig,
                plex: plexConfig({ allow: opts.plexRepair ?? true }) as unknown as AnyServiceConfig
            })
        );
        let call: Call = () => Promise.reject(new Error('not registered'));
        const server = {
            registerTool(_n: string, cfg: { inputSchema: z.ZodObject }, handler: Call) {
                call = args => handler(cfg.inputSchema.parse(args) as Record<string, unknown>);
            }
        };
        const loader = {
            load: async () => ({ index: { search: () => [item], searchRanked: () => [{ item, rank: 0 }], all: () => [item] }, degraded: opts.snapshot?.degraded ?? [] }),
            invalidate: vi.fn()
        } as unknown as LibraryLoader;
        const plexChoice = { adapter: plex, identity: plexId.identity };
        const jellyfinChoice = { adapter: jellyfin, identity: jellyfinId.identity };
        registerFixMetadata(
            server as never,
            {
                permissions:
                    opts.ceiling === undefined
                        ? configured
                        : cappedTo(configured, opts.ceiling, () => ({ reason: 'token is capped', remedy: 'Use a token with a higher tier.' })),
                confirm: new ConfirmTokens(),
                audit: WriteAudit.ephemeral(),
                library: loader
            },
            opts.primary === 'jellyfin'
                ? { primary: jellyfinChoice, secondary: plexChoice }
                : { primary: plexChoice, secondary: jellyfinChoice },
            loader,
            instant()
        );
        return { call: (a: Record<string, unknown>) => call(a), plex, jellyfin, resolves: { plex: plexId.resolve, jellyfin: jellyfinId.resolve } };
    }

    it('reads through the server `service` names, by its own item id', async () => {
        const h = dual();
        const { structuredContent } = await h.call({ query: 'Dragon Ball Kai', service: 'jellyfin' });

        expect(structuredContent.service).toBe('jellyfin');
        expect(structuredContent.target).toBe('jellyfin:j9');
        expect(h.jellyfin.readEpisodeMetadata).toHaveBeenCalledWith(viewers.jellyfin, 'j9');
        expect(h.plex.readEpisodeMetadata).not.toHaveBeenCalled();
        expect(h.resolves.jellyfin).toHaveBeenCalled();
        expect(h.resolves.plex).not.toHaveBeenCalled();
    });

    it('defaults to the primary', async () => {
        const h = dual();
        const { structuredContent } = await h.call({ query: 'Dragon Ball Kai' });

        expect(structuredContent.target).toBe('plex:p9');
        expect(h.plex.readEpisodeMetadata).toHaveBeenCalledWith(viewers.plex, 'p9');
        expect(h.resolves.plex).toHaveBeenCalled();
        expect(h.resolves.jellyfin).not.toHaveBeenCalled();
    });

    it('keeps the token ceiling with the Plex gate in front of it', async () => {
        const h = dual({ plexRepair: false, primary: 'jellyfin', ceiling: new Set<WriteTier>(['safe']) });
        const { structuredContent } = await h.call({ query: 'Dragon Ball Kai', dry_run: true });

        expect(structuredContent.service).toBe('jellyfin');
        expect(structuredContent.permission).toMatchObject({ allowed: false, reason: 'token is capped' });
    });

    it('says a server that was not read could not be read, rather than send for a scan', async () => {
        const unread = seriesItem({ playback: { user: 'Sam', itemId: 'p9' }, media_servers: { plex: { present: true, itemId: 'p9' } } });
        const h = dual({ snapshot: { item: unread, degraded: ['jellyfin'] } });

        const err = await h.call({ query: 'Dragon Ball Kai', service: 'jellyfin' }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ServiceError);
        expect((err as ServiceError).detail).toMatch(/could not be read/);
        expect((err as ServiceError).remedy).toMatch(/get_stack_health/);
        expect((err as ServiceError).remedy).not.toMatch(/trigger_scan/);
    });

    it('leaves default_user out of the remedy when the unread secondary was simply down', async () => {
        const unread = seriesItem({ playback: { user: 'Sam', itemId: 'p9' }, media_servers: { plex: { present: true, itemId: 'p9' } } });
        const h = dual({ snapshot: { item: unread, degraded: ['jellyfin'] } });

        const err = (await h.call({ query: 'Dragon Ball Kai', service: 'jellyfin' }).catch((e: unknown) => e)) as ServiceError;
        expect(err.remedy).toMatch(/get_stack_health/);
        expect(err.remedy).not.toMatch(/default_user/);
    });

    it('names default_user when the secondary was skipped for it rather than down', async () => {
        const skipped = seriesItem({ playback: { user: 'Sam', itemId: 'p9' }, media_servers: { plex: { present: true, itemId: 'p9' } } });
        const h = dual({ snapshot: { item: skipped, degraded: [] } });

        const err = (await h.call({ query: 'Dragon Ball Kai', service: 'jellyfin' }).catch((e: unknown) => e)) as ServiceError;
        expect(err.detail).toMatch(/could not be read/);
        expect(err.remedy).toMatch(/services\.jellyfin\.default_user/);
    });

    it('still sends a title the server read but lacks for a scan', async () => {
        const absent = seriesItem({
            playback: { user: 'Sam', itemId: 'p9' },
            media_servers: { plex: { present: true, itemId: 'p9' }, jellyfin: { present: false } }
        });
        const h = dual({ snapshot: { item: absent, degraded: [] } });

        const err = await h.call({ query: 'Dragon Ball Kai', service: 'jellyfin' }).catch((e: unknown) => e);
        expect((err as ServiceError).remedy).toMatch(/trigger_scan/);
    });

    it('picks the server from a prefixed id', async () => {
        const h = dual();
        const { structuredContent } = await h.call({ id: 'jellyfin:j9' });

        expect(structuredContent.service).toBe('jellyfin');
        expect(h.jellyfin.readEpisodeMetadata).toHaveBeenCalledWith(expect.anything(), 'j9');
    });

    it('picks Emby from an `emby:` id beside Plex, and names that prefix', async () => {
        const plex = fake('plex');
        const emby = fake('emby');
        const item = seriesItem({
            playback: { user: 'Sam', itemId: 'p9' },
            media_servers: { plex: { present: true, itemId: 'p9' }, emby: { present: true, itemId: '42' } }
        });
        const loader = {
            load: async () => ({ index: { search: () => [item], searchRanked: () => [{ item, rank: 0 }], all: () => [item] }, degraded: [] }),
            invalidate: vi.fn()
        } as unknown as LibraryLoader;
        let call: Call = () => Promise.reject(new Error('not registered'));
        let description = '';
        const server = {
            registerTool(_n: string, cfg: { description: string; inputSchema: z.ZodObject }, handler: Call) {
                description = cfg.description;
                call = args => handler(cfg.inputSchema.parse(args) as Record<string, unknown>);
            }
        };
        registerFixMetadata(
            server as never,
            {
                permissions: permissionSourceFrom(
                    instancesOf({ emby: jellyfinConfig() as unknown as AnyServiceConfig, plex: plexConfig() as unknown as AnyServiceConfig })
                ),
                confirm: new ConfirmTokens(),
                audit: WriteAudit.ephemeral(),
                library: loader
            },
            { primary: { adapter: plex, identity: identityOf('plex').identity }, secondary: { adapter: emby, identity: identityOf('emby').identity } },
            loader,
            instant()
        );
        expect(description).toContain('an `id` prefixed `plex:` or `emby:` picks that server.');

        const { structuredContent } = await call({ id: 'emby:42' });
        expect(structuredContent.service).toBe('emby');
        expect(structuredContent.target).toBe('emby:42');
        expect(emby.readEpisodeMetadata).toHaveBeenCalledWith(viewers.emby, '42');
        expect(plex.readEpisodeMetadata).not.toHaveBeenCalled();
    });

    it('refuses a service that contradicts the id prefix, and accepts one that matches', async () => {
        const h = dual();

        await expect(h.call({ id: 'plex:p9', service: 'jellyfin', dry_run: true })).rejects.toThrow(
            /plex id.*drop `service` or pass `service: plex`/
        );
        expect(h.jellyfin.readEpisodeMetadata).not.toHaveBeenCalled();

        const { structuredContent } = await h.call({ id: 'jellyfin:j9', service: 'jellyfin', dry_run: true });
        expect(structuredContent.service).toBe('jellyfin');
    });

    it('repairs on the server it previewed', async () => {
        const h = dual();
        const preview = await h.call({ query: 'Dragon Ball Kai', service: 'jellyfin' });
        const applied = await h.call({ query: 'Dragon Ball Kai', service: 'jellyfin', confirm: preview.structuredContent.confirm_token });

        expect(applied.structuredContent.applied).toBe(true);
        expect(h.jellyfin.repairMetadata).toHaveBeenCalledWith('j9', { tvdbId: TVDB });
        expect(h.plex.repairMetadata).not.toHaveBeenCalled();
    });

    it('will not apply a Jellyfin preview to Plex', async () => {
        const h = dual();
        const preview = await h.call({ query: 'Dragon Ball Kai', service: 'jellyfin' });
        const again = await h.call({ query: 'Dragon Ball Kai', confirm: preview.structuredContent.confirm_token });

        expect(again.structuredContent.applied).toBe(false);
        expect(h.plex.repairMetadata).not.toHaveBeenCalled();
        expect(h.jellyfin.repairMetadata).not.toHaveBeenCalled();
    });

    it('gates Plex repair without gating Jellyfin', async () => {
        const h = dual({ plexRepair: false });

        const onPlex = await h.call({ query: 'Dragon Ball Kai', dry_run: true });
        expect(onPlex.structuredContent.permission.reason).toBe('Plex repair is off');

        const onJellyfin = await h.call({ query: 'Dragon Ball Kai', service: 'jellyfin', dry_run: true });
        expect(onJellyfin.structuredContent.permission.allowed).toBe(true);
    });

    it('gates a Plex secondary, not just the first media server', async () => {
        const h = dual({ plexRepair: false, primary: 'jellyfin' });

        const onJellyfin = await h.call({ query: 'Dragon Ball Kai', dry_run: true });
        expect(onJellyfin.structuredContent.service).toBe('jellyfin');
        expect(onJellyfin.structuredContent.permission.allowed).toBe(true);

        expect(h.resolves.jellyfin).toHaveBeenCalled();
        expect(h.resolves.plex).not.toHaveBeenCalled();

        const byService = await h.call({ query: 'Dragon Ball Kai', service: 'plex', dry_run: true });
        expect(h.plex.readEpisodeMetadata).toHaveBeenCalledWith(viewers.plex, 'p9');
        expect(byService.structuredContent.service).toBe('plex');
        expect(byService.structuredContent.permission).toMatchObject({ allowed: false, reason: 'Plex repair is off' });

        const byId = await h.call({ id: 'plex:p9', dry_run: true });
        expect(byId.structuredContent.service).toBe('plex');
        expect(byId.structuredContent.permission).toMatchObject({ allowed: false, reason: 'Plex repair is off' });
    });

    it('refuses a service that is not configured', async () => {
        const h = dual();
        await expect(async () => h.call({ query: 'Dragon Ball Kai', service: 'emby' })).rejects.toThrow(/jellyfin/);
    });
});

describe('fix_metadata input on one media server', () => {
    it('has no service input', async () => {
        let shape: Record<string, unknown> = {};
        registerFixMetadata(
            { registerTool: (_n: string, cfg: { inputSchema: z.ZodObject }) => void (shape = cfg.inputSchema.shape) } as never,
            {
                permissions: permissionSourceFrom([]),
                confirm: new ConfirmTokens(),
                audit: WriteAudit.ephemeral(),
                library: {} as LibraryLoader
            },
            {},
            {} as LibraryLoader
        );
        expect(Object.keys(shape)).not.toContain('service');
    });
});

/**
 * Emby's identify answers before it rebuilds the item, and clears the locks
 * of the item it re-identifies (both seen live on 4.10.2.0), so a locked Emby
 * item is refused and an unlocked one is waited on like a queued refresh.
 */
describe('fix_metadata on Emby', () => {
    const embyEpisode = (id: string, n: number, extra: Record<string, unknown> = {}) => ({
        Id: id,
        Name: `Real Episode Title ${n}`,
        IndexNumber: n,
        ParentIndexNumber: 1,
        Path: `/storage/tv/Some Show/Season 01/Some Show - S01E0${n} - Real Episode Title ${n}.mkv`,
        LockData: false,
        LockedFields: [],
        ...extra
    });
    // Shown as episode 5; its file says episode 3. No provider id, so a refresh can move it.
    const misnumbered = (extra: Record<string, unknown> = {}) => ({ ...embyEpisode('19', 3, extra), IndexNumber: 5 });

    // The test server's film, shown with a year its file does not name.
    const detour = (extra: Record<string, unknown> = {}) => ({
        Id: '12',
        Name: 'Detour',
        ProductionYear: 1990,
        Path: '/media/movies/Detour (1945)/Detour (1945).mp4',
        LockData: false,
        LockedFields: [],
        ...extra
    });

    function embyHarness(opts: { series?: Record<string, unknown>; episodes?: Record<string, unknown>[]; film?: Record<string, unknown> } = {}) {
        const config = jellyfinConfig();
        const wrote: string[] = [];
        const read: string[] = [];
        let repaired = false;
        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const method = init?.method ?? 'GET';
            if (url.pathname === '/Users') return jsonResponse([{ Id: 'user-sam', Name: 'Sam' }]);
            if (method === 'POST') {
                wrote.push(`${url.pathname}${url.search}`);
                repaired = true;
                return new Response(null, { status: 204 });
            }
            read.push(`${url.pathname}?${url.searchParams.get('ids') ?? ''}`);
            if (url.pathname === '/Items' && url.searchParams.get('ids') === '12' && opts.film !== undefined) {
                return jsonResponse({ Items: [detour(opts.film)] });
            }
            if (url.pathname === '/Items' && url.searchParams.get('ids') === '13') {
                return jsonResponse({ Items: [{ Id: '13', Type: 'Series', LockData: false, LockedFields: [], ...opts.series }] });
            }
            if (url.pathname === '/Shows/13/Episodes') {
                const rows = opts.episodes ?? [embyEpisode('17', 1), embyEpisode('18', 2), misnumbered()];
                return jsonResponse({ Items: repaired ? rows.map(r => ({ ...r, IndexNumber: r.Id === '19' ? 3 : r.IndexNumber })) : rows });
            }
            return jsonResponse({ message: 'not found' }, 404);
        }) as unknown as typeof fetch;
        const adapter = new EmbyAdapter(config, impl);
        const item =
            opts.film === undefined
                ? seriesItem({ playback: { user: 'Sam', itemId: '13' } } as Partial<MergedItem>)
                : seriesItem({ kind: 'movie', title: 'Detour', ids: { tmdb: 20367 }, playback: { user: 'Sam', itemId: '12' } } as Partial<MergedItem>);
        const loader = {
            load: async () => ({ index: { search: () => [item], searchRanked: () => [{ item, rank: 0 }], all: () => [item] }, degraded: [] }),
            invalidate: vi.fn()
        } as unknown as LibraryLoader;
        let call: Call = () => Promise.reject(new Error('not registered'));
        const server = {
            registerTool(_n: string, cfg: { inputSchema: z.ZodObject }, handler: Call) {
                call = args => handler(cfg.inputSchema.parse(args) as Record<string, unknown>);
            }
        };
        const timing = instant();
        registerFixMetadata(
            server as never,
            {
                permissions: permissionSourceFrom(instancesOf({ emby: config as unknown as AnyServiceConfig })),
                confirm: new ConfirmTokens(),
                audit: WriteAudit.ephemeral(),
                library: loader
            },
            { primary: { adapter, identity: new IdentityResolver(adapter, config) } },
            loader,
            timing
        );
        return { call: (a: Record<string, unknown>) => call(a), wrote, read, timing };
    }

    it("refuses a series with a lock of its own, which Emby's re-identify would clear", async () => {
        const h = embyHarness({ series: { LockData: true, LockedFields: ['Name'] } });
        const { structuredContent } = await h.call({ query: 'Dragon Ball Kai' });
        expect(structuredContent.noop).toBe(true);
        expect(structuredContent.confirm_token).toBeUndefined();
        expect(structuredContent.summary).toContain(
            "Dragon Ball Kai is locked in Emby, so it is not re-identified: Emby's re-identify clears the series' own locks (the item lock, the lock on Name) and overwrites what they protect. Unlock it first (Edit Metadata, then clear \"Lock this item to prevent future changes\", or the lock beside the field), repair, then lock it again if you still want it locked."
        );
        // The findings stay on the refusal, as on a merged item's.
        expect(structuredContent.effects.join('\n')).toContain('S1E5');
        expect(h.wrote).toEqual([]);
    });

    it("refuses a film with a lock of its own, read from the film read alone", async () => {
        const h = embyHarness({ film: { LockData: true } });
        const { structuredContent } = await h.call({ query: 'Detour' });
        expect(structuredContent.noop).toBe(true);
        expect(structuredContent.confirm_token).toBeUndefined();
        expect(structuredContent.summary).toContain(
            "Detour is locked in Emby, so it is not re-identified: Emby's re-identify clears the film's own lock (the item lock) and overwrites what it protects."
        );
        expect(structuredContent.effects.join('\n')).toContain('year');
        // The film read the repair already makes, and no read of its locks besides.
        expect(h.read).toEqual(['/Items?12']);
        expect(h.wrote).toEqual([]);
    });

    it('refuses when Emby does not report the locks, since none can be ruled out', async () => {
        const h = embyHarness({ series: { LockData: undefined, LockedFields: undefined } });
        const { structuredContent } = await h.call({ query: 'Dragon Ball Kai' });
        expect(structuredContent.noop).toBe(true);
        expect(structuredContent.summary).toContain(
            "Dragon Ball Kai is not re-identified: Emby did not report its locks, and a lock Emby's re-identify would clear cannot be ruled out."
        );
        expect(h.wrote).toEqual([]);
    });

    it('refuses a series with an episode locked as a whole, naming the episode to unlock rather than the series', async () => {
        const h = embyHarness({ episodes: [embyEpisode('17', 1, { LockData: true }), embyEpisode('18', 2), misnumbered()] });
        const { structuredContent } = await h.call({ query: 'Dragon Ball Kai' });
        expect(structuredContent.noop).toBe(true);
        expect(structuredContent.summary).toBe(
            "Dragon Ball Kai has an episode locked as a whole in Emby, so it is not re-identified: Emby's re-identify drops the provider ids of the episode under it locked as a whole (S01E01). Unlock that episode first (Edit Metadata, then clear \"Lock this item to prevent future changes\", or the lock beside the field), repair, then lock it again if you still want it locked."
        );
    });

    it('names both when the series and an episode under it are locked', async () => {
        const h = embyHarness({ series: { LockData: true }, episodes: [embyEpisode('17', 1, { LockData: true }), embyEpisode('18', 2, { LockData: true }), misnumbered()] });
        const { structuredContent } = await h.call({ query: 'Dragon Ball Kai' });
        expect(structuredContent.summary).toMatch(
            /^Dragon Ball Kai is locked in Emby, so it is not re-identified: Emby's re-identify clears the series' own lock \(the item lock\) and overwrites what it protects, and drops the provider ids of the 2 episodes under it locked as a whole \(S01E01, S01E02\)\. Unlock it and those episodes first \(.*\), repair, then lock them again if you still want them locked\.$/
        );
    });

    it('names the one episode beside the series when both are locked', async () => {
        const h = embyHarness({ series: { LockData: true }, episodes: [embyEpisode('17', 1, { LockData: true }), embyEpisode('18', 2), misnumbered()] });
        const { structuredContent } = await h.call({ query: 'Dragon Ball Kai' });
        expect(structuredContent.summary).toMatch(
            /, and drops the provider ids of the episode under it locked as a whole \(S01E01\)\. Unlock it and that episode first \(.*\), repair, then lock them again if you still want them locked\.$/
        );
    });

    it('names a locked episode with no number by its name, and one with no name either by its id', async () => {
        const unnumbered = (id: string, n: number, extra: Record<string, unknown> = {}) => {
            const { IndexNumber: _n, ...row } = embyEpisode(id, n, { LockData: true, ...extra });
            return row;
        };
        const h = embyHarness({ episodes: [unnumbered('17', 1), unnumbered('18', 2, { Name: '' }), misnumbered()] });
        const { structuredContent } = await h.call({ query: 'Dragon Ball Kai' });
        expect(structuredContent.summary).toContain('the 2 episodes under it locked as a whole (<<untrusted:emby.Name>>Real Episode Title 1<</>>, item 18).');
    });

    it("previews a series whose episodes have only field locks, which Emby's identify keeps", async () => {
        const h = embyHarness({ episodes: [embyEpisode('17', 1, { LockedFields: ['Name'] }), embyEpisode('18', 2), misnumbered()] });
        const { structuredContent } = await h.call({ query: 'Dragon Ball Kai' });
        expect(structuredContent.noop).toBe(false);
        expect(structuredContent.confirm_token).toBeDefined();
    });

    it('refuses at confirm a lock set after the preview, without spending the token', async () => {
        const opts: { series?: Record<string, unknown> } = {};
        const h = embyHarness(opts);
        const preview = await h.call({ query: 'Dragon Ball Kai' });
        expect(preview.structuredContent.confirm_token).toBeDefined();
        opts.series = { LockData: true };
        const refused = await h.call({ query: 'Dragon Ball Kai', confirm: preview.structuredContent.confirm_token });
        expect(refused.structuredContent.noop).toBe(true);
        expect(refused.structuredContent.summary).toContain('Dragon Ball Kai is locked in Emby, so it is not re-identified');
        expect(h.wrote).toEqual([]);
        // Unlocked again, the same token still applies.
        opts.series = {};
        await h.call({ query: 'Dragon Ball Kai', confirm: preview.structuredContent.confirm_token });
        expect(h.wrote).toEqual(['/Items/RemoteSearch/Apply/13?replaceAllImages=false']);
    });

    it('waits for the repair to hold, because Emby answers before it rebuilds the item', async () => {
        const h = embyHarness();
        const preview = await h.call({ query: 'Dragon Ball Kai' });
        const { structuredContent } = await h.call({ query: 'Dragon Ball Kai', confirm: preview.structuredContent.confirm_token });
        expect(h.wrote).toEqual([`/Items/RemoteSearch/Apply/13?replaceAllImages=false`]);
        expect(structuredContent.result).toMatchObject({ verified: true, note: 'Repaired: 1 of 1 mismatches are gone. That held across two reads 5 seconds apart.' });
        expect(h.timing.slept).toEqual([5_000]);
    });
});
