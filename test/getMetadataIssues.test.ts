import { McpServer } from '@modelcontextprotocol/server';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { EpisodeRecord, MovieRecord } from '../src/core/episodeMismatch.ts';
import { IdentityResolver } from '../src/core/identity.ts';
import { permissionSourceFrom } from '../src/core/permissions.ts';
import type { AnyServiceConfig } from '../src/config/schema.ts';
import { instancesOf } from './helpers/instances.ts';
import { buildGetMetadataIssues, metadataIssueLine, metadataIssuesSummary, registerGetMetadataIssues } from '../src/tools/getMetadataIssues.ts';
import type { BookMetadataIssue, ServiceAdapter } from '../src/services/types.ts';
import { LibraryLoader } from '../src/tools/library.ts';
import { TtlCache } from '../src/core/cache.ts';
import { ServiceError } from '../src/core/errors.ts';
import { PlexAdapter } from '../src/services/plex.ts';
import { serving } from './helpers/serve.ts';

/**
 * The discovery half is only worth having if a sweep of a library that is
 * mostly fine stays quiet, so most of what is asserted here is silence.
 */

const identity = { resolve: async () => ({ id: 'u1', name: 'Sam' }) } as unknown as IdentityResolver;

const healthy = (n: number): EpisodeRecord => ({
    id: `h${n}`,
    name: `Real Episode Title ${n}`,
    season: 1,
    episode: n,
    path: `/tv/Some Show/Season 01/Some Show - S01E0${n} - Real Episode Title ${n}.mkv`
});

/** Server never matched it: no ids, and the title is the series name. */
const unmatched = (n: number): EpisodeRecord => ({
    id: `u${n}`,
    name: 'Some Show',
    season: 1,
    episode: n,
    path: `/tv/Some Show/Season 01/Some Show - S01E0${n} - Missouri Mutual Life.mkv`
});

/** Server matched it and is right; the filename is the outlier. */
const misnamed = (n: number): EpisodeRecord => ({
    id: `p${n}`,
    name: 'My Life Had Stood a Loaded Gun',
    season: 1,
    episode: n,
    path: `/tv/Some Show/Season 01/Some Show - S01E0${n} - Flash Flood.mkv`,
    providerIds: { Tvdb: '11732470' }
});

const wrongNumbers = (n: number): EpisodeRecord => ({
    id: `n${n}`,
    name: 'Prologue to Battle! The Return of Goku!',
    season: 1,
    episode: 1,
    path: `/tv/Kai/Specials/Episode 10${n} Videls Crisis Gohans Urgent Callout.mkv`,
    providerIds: { Tvdb: '507731' }
});

function adapterWith(
    series: Record<string, EpisodeRecord[]>,
    failing: string[] = [],
    movies: MovieRecord[] = []
): ServiceAdapter {
    return {
        id: 'jellyfin',
        type: 'jellyfin',
        listUsers: async () => [{ id: 'u1', name: 'Sam' }],
        listUserLibrary: async () =>
            Object.keys(series).map(title => ({
                kind: 'series' as const,
                title,
                ids: {},
                playback: { user: 'Sam', itemId: `item-${title}` }
            })),
        readMovieMetadata: async () => movies,
        readEpisodeMetadata: async (_u: unknown, itemId: string) => {
            const title = itemId.replace(/^item-/, '');
            if (failing.includes(title)) throw new Error('boom');
            return series[title] ?? [];
        },
        getPlayback: async () => [],
        getNextUp: async () => [],
        getWatchHistory: async () => []
    } as unknown as ServiceAdapter;
}

const sweep = (adapter: ServiceAdapter) =>
    buildGetMetadataIssues([adapter], identity, { detail: 'full', limit: 50, offset: 0 });

describe('get_metadata_issues', () => {
    it('says nothing about a library whose files all agree', async () => {
        const result = await sweep(adapterWith({ Fine: [healthy(1), healthy(2)] }));

        expect(result.items).toEqual([]);
        expect(result.total).toBe(0);
        // The denominator matters: "0 problems" and "0 series looked at" read
        // identically without it.
        expect(result.itemsScanned).toBe(1);
    });

    it('sends an unmatched title mismatch to a metadata refresh', async () => {
        const result = await sweep(adapterWith({ DTF: [healthy(1), unmatched(4)] }));

        expect(result.items[0]).toMatchObject({ remedy: 'refresh_metadata', mismatches: 1, pinned: 0 });
        expect(result.items[0]?.fix).toContain('fix_metadata');
        expect(result.items[0]?.fix).not.toContain('allow_metadata_repair');
        expect(result.items[0]?.fix).not.toContain('On Emby');
    });

    /** fix_metadata refuses a locked item where the re-identify clears locks, which this read cannot always see. */
    it('says on Emby that the repair is refused while the item is locked', async () => {
        const emby = {
            ...adapterWith({ DTF: [healthy(1), unmatched(4)] }),
            id: 'emby',
            type: 'emby',
            repairMetadata: async () => ({ settled: false }),
            identifyClearsLocks: true
        } as ServiceAdapter;
        const result = await sweep(emby);
        expect(result.items[0]?.remedy).toBe('refresh_metadata');
        expect(result.items[0]?.fix).toBe(
            'fix_metadata: the server holds nothing of its own here, or matched the wrong thing, and re-identifying re-derives it. On Emby, fix_metadata refuses an item with a lock of its own, or with an episode under it locked as a whole: unlock it first.'
        );
    });

    /**
     * A matched title mismatch used to be sent to a rename, on the strength of
     * one series where the filenames were the outlier. It cannot know that: the
     * same finding is produced by a Jellyfin holding correct titles in another
     * language. It says so instead of naming a fix.
     */
    it('refuses to name a fix for a matched title mismatch', async () => {
        const result = await sweep(adapterWith({ Furious: [healthy(1), misnamed(2)] }));

        expect(result.items[0]).toMatchObject({ remedy: 'inspect', titleOnly: 1, pinned: 1 });
        expect(result.items[0]?.fix).toContain('cannot tell which is right');
    });

    it('ranks numbering findings above title ones', async () => {
        const result = await sweep(
            adapterWith({
                Titles: [misnamed(2), misnamed(3)],
                Numbers: [wrongNumbers(1)]
            })
        );

        expect(result.items.map(i => i.title)).toEqual(['Numbers', 'Titles']);
    });

    it('carries the item id fix_metadata acts on', async () => {
        const result = await sweep(adapterWith({ DTF: [unmatched(4)] }));
        expect(result.items[0]?.itemId).toBe('item-DTF');
    });

    /** One unreadable series must not turn a useful sweep into an error. */
    it('keeps going past a series it cannot read, and names the service', async () => {
        const result = await sweep(adapterWith({ Fine: [healthy(1)], Broken: [healthy(1)], DTF: [unmatched(4)] }, ['Broken']));

        expect(result.total).toBe(1);
        expect(result.itemsScanned).toBe(2);
        expect(result.degraded).toEqual(['jellyfin']);
    });

    it('stops at its time budget and counts the series it did not reach', async () => {
        const base = adapterWith({ DTF: [unmatched(4)], Slow1: [healthy(1)], Slow2: [healthy(1)], Slow3: [healthy(1)], Slow4: [healthy(1)], Late: [unmatched(4)] });
        const slow = {
            ...base,
            readEpisodeMetadata: async (u: unknown, itemId: string) =>
                itemId.startsWith('item-Slow') ? new Promise<never>(() => {}) : (base as unknown as { readEpisodeMetadata: (u: unknown, id: string) => Promise<EpisodeRecord[]> }).readEpisodeMetadata(u, itemId)
        } as unknown as ServiceAdapter;
        const result = await buildGetMetadataIssues([slow], identity, { detail: 'full', limit: 50, offset: 0, budgetMs: 50 });
        expect(result.items.map(i => i.title)).toEqual(['DTF']);
        expect(result.itemsScanned).toBe(1);
        expect(result.notSwept).toBe(5);
        expect(metadataIssuesSummary(result)).toContain('5 series were not swept within the 45 s time budget');
    });

    it('drops the detail but never the answer at minimal', async () => {
        const result = await buildGetMetadataIssues([adapterWith({ DTF: [unmatched(4)] })], identity, {
            detail: 'minimal',
            limit: 50,
            offset: 0
        });

        const [row] = result.items;
        expect(row?.remedy).toBe('refresh_metadata');
        expect(row?.mismatches).toBe(1);
        expect(row?.examples).toBeUndefined();
        expect(row?.pinned).toBeUndefined();
    });

    it('fences the examples, which are server-supplied paths and titles', async () => {
        const result = await sweep(adapterWith({ DTF: [unmatched(4)] }));
        expect(result.items[0]?.examples?.[0]).toContain('<<untrusted:');
    });

    /** #312: Plex merged two Sonarr series' folders into one item. */
    describe('one item holding two Sonarr series', () => {
        const at = (folder: string, e: EpisodeRecord): EpisodeRecord => ({ ...e, path: (e.path ?? '').replace('/tv/Some Show/', `/volume1/tv/${folder}/`) });
        const merged = { Merged: [at('Some Show', healthy(1)), at('Some Show (2026)', unmatched(2))] };
        const sonarr = (paths: string[]) =>
            ({
                load: async () => ({
                    index: {
                        all: () =>
                            paths.map((path, n) => ({
                                kind: 'series',
                                title: path.split('/').at(-1),
                                ids: { tvdb: 1000 + n },
                                acquisition: { service: 'sonarr', id: String(n + 1), monitored: true, hasFile: true, path },
                                presence: 'both'
                            }))
                    },
                    degraded: []
                })
            }) as unknown as LibraryLoader;
        const plex = () => ({ ...adapterWith(merged), id: 'plex', type: 'plex' }) as unknown as ServiceAdapter;

        it('sends it to inspect and says to Split it in Plex', async () => {
            const result = await buildGetMetadataIssues([plex()], identity, {
                detail: 'full',
                limit: 50,
                offset: 0,
                library: sonarr(['/tv/Some Show', '/tv/Some Show (2026)'])
            });
            expect(result.items[0]?.remedy).toBe('inspect');
            expect(result.items[0]?.fix).toContain('2 Sonarr series (Some Show, Some Show (2026))');
            expect(result.items[0]?.fix).toContain('Split');
            expect(result.items[0]?.fix).not.toContain('allow_metadata_repair');
        });

        it('keeps refresh_metadata with no Sonarr', async () => {
            for (const library of [undefined, sonarr([])]) {
                const result = await buildGetMetadataIssues([plex()], identity, {
                    detail: 'full',
                    limit: 50,
                    offset: 0,
                    ...(library === undefined ? {} : { library })
                });
                expect(result.items[0]?.remedy).toBe('refresh_metadata');
            }
        });

        it('keeps refresh_metadata when one Sonarr series holds every folder', async () => {
            const result = await buildGetMetadataIssues([plex()], identity, { detail: 'full', limit: 50, offset: 0, library: sonarr(['/tv/Some Show']) });
            expect(result.items[0]?.remedy).toBe('refresh_metadata');
        });
    });

    /** No media server is a configuration, not a failure: `degraded` is for
     *  things that were asked and did not answer. */
    it('answers empty rather than degraded when nothing can be swept', async () => {
        const result = await buildGetMetadataIssues([], undefined, { detail: 'full', limit: 50, offset: 0 });

        expect(result.items).toEqual([]);
        expect(result.degraded).toEqual([]);
        expect(result.itemsScanned).toBe(0);
    });
});

/**
 * Films have no episode numbering, so the year does that job. It is the more
 * reliable half of a film filename by some distance: a film names its year
 * almost universally and its release tags inconsistently.
 */
describe('films', () => {
    const film = (over: Partial<MovieRecord> & Pick<MovieRecord, 'id'>): MovieRecord => ({ name: '', ...over });

    const rightFilm = film({
        id: 'ok',
        name: 'Blade Runner 2049',
        year: 2017,
        path: '/movies/Blade Runner 2049 (2017)/Blade Runner 2049 (2017) [Bluray-2160p].mkv'
    });

    it('says nothing about a film whose file agrees with it', async () => {
        const result = await sweep(adapterWith({}, [], [rightFilm]));
        expect(result.items).toEqual([]);
        expect(result.itemsScanned).toBe(1);
    });

    it('flags a film whose file names a different year', async () => {
        const wrong = film({
            id: 'y',
            name: 'The Thing',
            year: 2011,
            path: '/movies/The Thing (1982)/The Thing (1982) [Bluray-1080p].mkv'
        });
        const [row] = (await sweep(adapterWith({}, [], [wrong]))).items;

        // Not a rename. A film's year comes from the provider match rather than
        // from a scan-time index, so re-identifying re-derives it: the episode
        // rule does not carry over, and every matched film is pinned.
        expect(row).toMatchObject({ kind: 'movie', numbering: 1, remedy: 'refresh_metadata' });
        expect(row?.examples?.[0]).toContain('2011');
    });

    /** A year that disagrees means the server matched a different film, so it
     *  outranks any number of title-only findings. */
    it('ranks a film year finding above title findings', async () => {
        const wrongYear = film({ id: 'y', name: 'The Thing', year: 2011, path: '/movies/The Thing (1982)/The Thing (1982).mkv' });
        const result = await sweep(
            adapterWith({ Titles: [misnamed(2), misnamed(3)] }, [], [wrongYear])
        );

        expect(result.items[0]?.title).toBe('The Thing');
    });

    it('sends an unmatched film to a metadata refresh', async () => {
        const unmatchedFilm = film({
            id: 'u',
            name: 'Some Folder Name',
            year: 1999,
            path: '/movies/The Matrix Reloaded (1999)/The Matrix Reloaded (1999) [Bluray-1080p].mkv'
        });
        const [row] = (await sweep(adapterWith({}, [], [unmatchedFilm]))).items;

        expect(row).toMatchObject({ kind: 'movie', remedy: 'refresh_metadata', pinned: 0 });
    });

    /** Precision guard: no year in the filename means no reliable boundary
     *  between the title and the release tags, so no claim at all. */
    it('says nothing about a film whose filename carries no year', async () => {
        const noYear = film({ id: 'n', name: 'Completely Different Words', path: '/movies/Some Movie [Bluray-1080p].mkv' });
        expect((await sweep(adapterWith({}, [], [noYear]))).items).toEqual([]);
    });

    it('keeps sweeping series when the film read fails', async () => {
        const adapter = adapterWith({ DTF: [unmatched(4)] });
        (adapter as unknown as { readMovieMetadata: () => Promise<never> }).readMovieMetadata = async () => {
            throw new Error('films unavailable');
        };
        const result = await sweep(adapter);

        expect(result.total).toBe(1);
        expect(result.degraded).toEqual(['jellyfin']);
    });
});

/**
 * M3. "Could not look" and "looked and found nothing" arrive at the same count.
 * A sweep whose token cannot see file paths (a non-administrator, which the
 * sibling tool's own remedy text warns about) answered "0 items disagree",
 * a clean bill of health from comparing nothing. `fix_metadata` already refuses
 * that exact state as an error; the two must not contradict each other.
 */
describe('a series with no file paths is not a clean one', () => {
    const noPaths = (n: number): EpisodeRecord => ({ id: `np${n}`, name: `Episode ${n}`, season: 1, episode: n });

    it('reports it as not comparable rather than as scanned and clean', async () => {
        const result = await sweep(adapterWith({ Hidden: [noPaths(1), noPaths(2)] }));

        expect(result.notComparable).toEqual(['Hidden']);
        expect(result.itemsScanned).toBe(0);
        expect(result.total).toBe(0);
    });

    it('does not call the instance degraded, because the read succeeded', async () => {
        const result = await sweep(adapterWith({ Hidden: [noPaths(1)] }));
        expect(result.degraded).toEqual([]);
    });

    it('stays absent when every series had something to compare', async () => {
        const result = await sweep(adapterWith({ Fine: [healthy(1)] }));
        expect(result.notComparable).toBeUndefined();
    });
});

describe('on Plex', () => {
    const fixture = (name: string): unknown =>
        JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/plex', name), 'utf8'));

    const plexAdapter = (extra: Record<string, unknown> = {}) =>
        new PlexAdapter(
            {
                url: 'http://192.0.2.10:32400',
                api_key: 'tok',
                timeout_ms: 10_000,
                allow_other_users: false,
                permissions: { safe_write: false, destructive: false }
            },
            serving({
                '/library/sections': { MediaContainer: { Directory: [{ key: '1', type: 'movie' }, { key: '2', type: 'show' }] } },
                '/library/sections/1/all': {
                    MediaContainer: {
                        Metadata: [
                            {
                                ratingKey: '900200',
                                type: 'movie',
                                title: 'Fixture film',
                                year: 2001,
                                Guid: [{ id: 'tmdb://900200' }],
                                Media: [{ Part: [{ file: '/library/movies/Fixture film (2001)/Fixture film (2001).mkv' }] }]
                            }
                        ]
                    }
                },
                '/library/sections/2/all': {
                    MediaContainer: {
                        Metadata: [
                            { ratingKey: '900100', type: 'show', title: 'Fixture show 2', Guid: [{ id: 'tvdb://900100' }] },
                            { ratingKey: '900300', type: 'show', title: 'Fixture show 3', Guid: [{ id: 'tvdb://900300' }] }
                        ]
                    }
                },
                ...extra,
                '/library/metadata/900100/allLeaves': fixture('allleaves-misnamed.json'),
                // One title-only mismatch, Guid and all, and nothing else.
                '/library/metadata/900300/allLeaves': {
                    MediaContainer: {
                        Metadata: [
                            {
                                ratingKey: '900301',
                                type: 'episode',
                                title: 'Fixture episode one',
                                parentIndex: 1,
                                index: 1,
                                Guid: [{ id: 'tvdb://900301' }],
                                Media: [{ Part: [{ file: '/library/tv/Fixture show 3/Season 01/Fixture show 3 - S01E01 - Wrong words entirely.mkv' }] }]
                            }
                        ]
                    }
                }
            })
        );

    it('sweeps a Plex library and finds the misnamed episodes', async () => {
        const result = await sweep(plexAdapter());

        expect(result.degraded).toEqual([]);
        // One film and two series, all read.
        expect(result.itemsScanned).toBe(3);
        expect(result.items).toHaveLength(2);
        expect(result.items.find(i => i.itemId === '900100')).toMatchObject({
            service: 'plex',
            kind: 'series',
            mismatches: 2,
            numbering: 1,
            titleOnly: 1,
            pinned: 0,
            remedy: 'rename_files'
        });
    });

    it('sends a misnamed Plex episode to a metadata refresh, because Plex episodes are never pinned', async () => {
        const issue = (await sweep(plexAdapter())).items.find(i => i.itemId === '900300');
        expect(issue).toMatchObject({ kind: 'series', mismatches: 1, titleOnly: 1, pinned: 0, remedy: 'refresh_metadata' });
        expect(issue?.fix).toContain('The repair is off on this Plex until services.plex.allow_metadata_repair is set.');
    });

    it('drops the "off" note once the repair is allowed', async () => {
        const permissions = permissionSourceFrom(
            instancesOf({ plex: { allow_metadata_repair: true, permissions: { safe_write: true, destructive: true } } as unknown as AnyServiceConfig })
        );
        const result = await buildGetMetadataIssues([plexAdapter()], identity, { detail: 'full', limit: 50, offset: 0, permissions });
        const issue = result.items.find(i => i.itemId === '900300');

        expect(issue?.remedy).toBe('refresh_metadata');
        expect(issue?.fix).not.toContain('allow_metadata_repair');
    });

    /** #312: detection failed outright on Plex until default_user was set. */
    it('sweeps Plex with no default_user, as the token owner', async () => {
        const adapter = plexAdapter({ '/accounts': { MediaContainer: { Account: [{ id: 1, name: 'Owner' }] } } });
        const result = await buildGetMetadataIssues([adapter], new IdentityResolver(adapter, { allow_other_users: false }), {
            detail: 'full',
            limit: 50,
            offset: 0
        });
        expect(result.itemsScanned).toBe(3);
    });

    /** #312 rerun: the listing never carries Field, so the sweep saw no lock at all. */
    it('reads locks by id for the flagged episodes', async () => {
        const adapter = plexAdapter({
            '/library/metadata/900301': {
                MediaContainer: { Metadata: [{ ratingKey: '900301', type: 'episode', Field: [{ name: 'title', locked: true }] }] }
            }
        });
        const issue = (await sweep(adapter)).items.find(i => i.itemId === '900300');
        expect(issue).toMatchObject({ locked: 1, remedy: 'unlock_fields' });
    });

    it('keeps the finding when the lock read fails', async () => {
        const issue = (await sweep(plexAdapter())).items.find(i => i.itemId === '900300');
        expect(issue).toMatchObject({ locked: 0, remedy: 'refresh_metadata' });
    });

    it('names the media server, not Jellyfin, in the rename fix', async () => {
        const issue = (await sweep(plexAdapter())).items.find(i => i.remedy === 'rename_files');
        expect(issue?.fix).toContain('then trigger_scan on the media server');
        expect(issue?.fix).not.toContain('Jellyfin');
    });
});

describe('locked fields', () => {
    it('sends a film whose year is locked to an unlock, not a repair', async () => {
        const film: MovieRecord = {
            id: 'm1',
            name: 'Fixture film',
            year: 2001,
            path: '/movies/Fixture film (1998)/Fixture film (1998).mkv',
            lockedFields: ['originallyAvailableAt']
        };
        const [issue] = (await sweep(adapterWith({}, [], [film]))).items;
        expect(issue).toMatchObject({ kind: 'movie', locked: 1, remedy: 'unlock_fields' });
        expect(issue?.fix).toContain('unlock it');
    });

    it('sends a series whose disagreeing titles are all locked to an unlock', async () => {
        const [issue] = (await sweep(adapterWith({ Show: [{ ...unmatched(1), lockedFields: ['title'] }] }))).items;
        expect(issue).toMatchObject({ locked: 1, remedy: 'unlock_fields' });
    });

    it('ignores a lock on a field that is not the one disagreeing', async () => {
        const [issue] = (await sweep(adapterWith({ Show: [{ ...unmatched(1), lockedFields: ['summary'] }] }))).items;
        expect(issue).toMatchObject({ locked: 0, remedy: 'refresh_metadata' });
    });
});

describe('advisory findings', () => {
    const at = (n: number, name: string, file: string): EpisodeRecord => ({
        id: `e${n}`,
        name,
        season: 1,
        episode: n,
        path: `/tv/Show/Season 01/Show - S01E0${n} - ${file}.mkv`
    });

    it('explains a shifted series instead of sending it to a repair', async () => {
        const [issue] = (
            await sweep(
                adapterWith({
                    Shifted: [at(1, 'Stray Dog Strut', 'Asteroid Blues'), at(2, 'Honky Tonk Women', 'Stray Dog Strut'), at(3, 'Gateway Shuffle', 'Honky Tonk Women')]
                })
            )
        ).items;
        expect(issue).toMatchObject({ shifted: 3, remedy: 'inspect' });
        expect(issue?.fix).toContain('3 carry the title the server gives another episode in the same season');
    });
});

/** #312 on 1.44.0: five Plex films flagged on year, none of which a repair moved. */
describe('films a Plex repair cannot move', () => {
    const plex = (movies: MovieRecord[]): ServiceAdapter => ({ ...(adapterWith({}, [], movies) as object), id: 'plex', type: 'plex' }) as unknown as ServiceAdapter;
    const matched: MovieRecord = {
        id: 'p1',
        name: 'Fixture Musical',
        year: 1993,
        path: '/movies/Fixture Musical (1996)/Fixture Musical (1996).mkv',
        providerIds: { Tmdb: '9001' }
    };

    it('sends a matched Plex film whose year alone disagrees to inspect', async () => {
        const [row] = (await sweep(plex([matched]))).items;
        expect(row).toMatchObject({ kind: 'movie', remedy: 'inspect' });
        expect(row?.fix).toContain('year');
        expect(row?.fix).not.toContain('wording only');
    });

    it('still re-identifies an unmatched Plex film', async () => {
        const { providerIds: _p, ...unmatched } = matched;
        const [row] = (await sweep(plex([unmatched]))).items;
        expect(row).toMatchObject({ remedy: 'refresh_metadata' });
    });

    /** #844: the title and year pass, and only Radarr knows it is another film. */
    it('sends a film Radarr knows by another TMDB id to a repair, naming both', async () => {
        const library = {
            load: async () => ({
                index: {
                    all: () => [
                        {
                            kind: 'movie',
                            title: 'Control',
                            year: 2022,
                            ids: { tmdb: 986088 },
                            acquisition: { service: 'radarr', id: '7', monitored: true, hasFile: true, path: '/data/movies/Control (2022)' },
                            presence: 'arr_only'
                        }
                    ]
                },
                degraded: []
            })
        } as unknown as LibraryLoader;
        const film = { id: 'p2', name: 'Under Her Control', year: 2022, path: '/movies/Control (2022)/Control (2022).mkv', providerIds: { Tmdb: '946703' } };
        const [row] = (await buildGetMetadataIssues([plex([film])], identity, { detail: 'full', limit: 50, offset: 0, library })).items;

        expect(row).toMatchObject({ itemId: 'p2', kind: 'movie', numbering: 1, titleOnly: 0, remedy: 'refresh_metadata' });
        expect(row?.fix).toContain('TMDB 986088');
        expect(row?.fix).toContain('TMDB 946703');
        expect(row?.fix).toContain('allow_metadata_repair');
    });

    // Jellyfin refreshes a film from TMDB, so a stale year there can move.
    it('leaves the same film on Jellyfin to a refresh', async () => {
        const [row] = (await sweep(adapterWith({}, [], [matched]))).items;
        expect(row).toMatchObject({ remedy: 'refresh_metadata' });
    });
});

describe('language findings', () => {
    it('explains a series titled in another language instead of sending it to a repair', async () => {
        const at = (n: number, name: string, file: string): EpisodeRecord => ({
            id: `es${n}`,
            name,
            season: 1,
            episode: n,
            path: `/tv/Show/Season 01/Show - S01E0${n} - ${file}.mkv`
        });
        const [issue] = (await sweep(adapterWith({ Espookys: [at(1, 'The Monster of the Sea', 'El monstruo del mar')] }))).items;
        expect(issue).toMatchObject({ languages: 1, remedy: 'inspect' });
        expect(issue?.fix).toContain('1 have the filename and the server title in different languages');
    });
});

describe('get_metadata_issues with two media servers', () => {
    const tagged = (id: string, type: 'jellyfin' | 'plex') => {
        const adapter = adapterWith({ Fine: [healthy(1)] }) as unknown as Record<string, unknown>;
        const listUserLibrary = vi.fn(adapter.listUserLibrary as () => Promise<unknown[]>);
        return { ...adapter, id, type, listUserLibrary } as unknown as ServiceAdapter & { listUserLibrary: typeof listUserLibrary };
    };
    const ident = { resolve: async () => ({ id: 'u1', name: 'Sam' }), hasDefaultUser: true } as unknown as IdentityResolver;
    const toolsOf = (register: (s: McpServer) => void) => {
        const server = new McpServer({ name: 'test', version: '0' });
        register(server);
        return (server as unknown as { _registeredTools: Record<string, { handler: (a: Record<string, unknown>, e: Record<string, unknown>) => Promise<unknown>; inputSchema: { shape: object } }> })._registeredTools;
    };

    it('sweeps the primary by default and the secondary when asked', async () => {
        const p = tagged('plex', 'plex');
        const j = tagged('jellyfin', 'jellyfin');
        const tools = toolsOf(s =>
            registerGetMetadataIssues(s, { primary: { adapter: p as never, identity: ident }, secondary: { adapter: j as never, identity: ident } })
        );

        await tools.get_metadata_issues!.handler({ detail: 'standard', limit: 50, offset: 0 }, {});
        expect(p.listUserLibrary).toHaveBeenCalledTimes(1);
        expect(j.listUserLibrary).not.toHaveBeenCalled();

        await tools.get_metadata_issues!.handler({ detail: 'standard', limit: 50, offset: 0, service: 'jellyfin' }, {});
        expect(j.listUserLibrary).toHaveBeenCalledTimes(1);
    });

    it('has no service argument on one media server', () => {
        const tools = toolsOf(s =>
            registerGetMetadataIssues(s, { primary: { adapter: tagged('jellyfin', 'jellyfin') as never, identity: ident } })
        );
        expect(Object.keys(tools.get_metadata_issues!.inputSchema.shape)).not.toContain('service');
    });
});

describe('books in get_metadata_issues', () => {
    const fenced = '<<<untrusted:grimmory:title>>>Example Book 58<<<end>>>';
    const issue = (over: Partial<BookMetadataIssue> = {}): BookMetadataIssue => ({ id: '58', title: fenced, matchScore: 38.2, hasIdentifier: true, reason: 'low match score (38.2)', allLocked: false, ...over });
    const books = (issues: BookMetadataIssue[], scanned = 12): ServiceAdapter =>
        ({ id: 'grimmory', type: 'grimmory', listBookMetadataIssues: vi.fn(async () => ({ issues, scanned })) }) as unknown as ServiceAdapter;
    const sweepBooks = (b: ServiceAdapter, detail: 'full' | 'minimal' = 'full', media?: ServiceAdapter) =>
        buildGetMetadataIssues(media === undefined ? [] : [media], media === undefined ? undefined : identity, {
            detail,
            limit: 50,
            offset: 0,
            books: b as never
        });

    it('books join with no media server configured', async () => {
        const result = await sweepBooks(books([issue()]));
        expect(result.itemsScanned).toBe(12);
        expect(result.degraded).toEqual([]);
        expect(result.items[0]).toMatchObject({ service: 'grimmory', itemId: '58', kind: 'book', mismatches: 1, remedy: 'refresh_metadata', matchScore: 38.2, title: fenced });

        const server = new McpServer({ name: 'test', version: '0' });
        registerGetMetadataIssues(server, {}, undefined, undefined, books([issue()]) as never);
        const tools = (server as unknown as { _registeredTools: Record<string, { handler: (a: Record<string, unknown>, e: Record<string, unknown>) => Promise<{ content: { text: string }[] }> }> })._registeredTools;
        const out = await tools.get_metadata_issues!.handler({ detail: 'standard', limit: 50, offset: 0 }, {});
        expect(out.content[0]!.text).not.toContain('nothing was compared');
        expect(out.content[0]!.text).toContain('1 of 12');
    });

    it('a book row hands fix_metadata its grimmory id', async () => {
        const result = await sweepBooks(books([issue()]));
        const line = metadataIssueLine(result.items[0]!);
        expect(line).toContain('grimmory:58');
        expect(line).toContain('fix_metadata');
    });

    it('shows why a book is listed in its row and its text line', async () => {
        const both = issue({ hasIdentifier: false, reason: 'low match score (38.2) and no ISBN or catalogue id' });
        const result = await sweepBooks(books([both]));
        expect(result.items[0]?.reason).toBe('low match score (38.2) and no ISBN or catalogue id');
        const line = metadataIssueLine(result.items[0]!);
        expect(line).toContain('low match score (38.2) and no ISBN or catalogue id');
    });

    it('counts books the adapter skipped', async () => {
        const skipping = { id: 'grimmory', type: 'grimmory', listBookMetadataIssues: async () => ({ issues: [issue()], scanned: 3, skipped: 2 }) } as unknown as ServiceAdapter;
        const result = await sweepBooks(skipping);
        expect(result.itemsSkipped).toBe(2);
        expect(result.degraded).toEqual([]);
        expect(metadataIssuesSummary(result)).toContain('2 could not be read, so the count above is out of fewer');
    });

    it('a fully locked book points at unlocking in Grimmory', async () => {
        const result = await sweepBooks(books([issue({ allLocked: true })]));
        expect(result.items[0]?.remedy).toBe('unlock_fields');
        expect(result.items[0]?.fix).toContain('Grimmory');
        expect(result.items[0]?.fix).toContain('Unlock the fields');
    });

    it('a Grimmory outage lands in degraded and keeps the media-server rows', async () => {
        const down = {
            id: 'grimmory',
            type: 'grimmory',
            listBookMetadataIssues: async () => {
                throw new Error('down');
            }
        } as unknown as ServiceAdapter;
        const result = await sweepBooks(down, 'full', adapterWith({ DTF: [healthy(1), unmatched(4)] }));
        expect(result.degraded).toEqual(['grimmory']);
        expect(result.items.map(i => i.kind)).toEqual(['series']);
    });

    it('minimal detail keeps matchScore', async () => {
        const result = await sweepBooks(books([issue()]), 'minimal');
        expect(result.items[0]?.matchScore).toBe(38.2);
    });

    it('leaves series rows without a matchScore', async () => {
        const result = await sweepBooks(books([]), 'full', adapterWith({ DTF: [unmatched(4)] }));
        expect(result.items[0]).not.toHaveProperty('matchScore');
        expect(result.itemsScanned).toBe(13);
    });
});

describe('get_metadata_issues library reuse and concurrency', () => {
    const counted = () => {
        const adapter = adapterWith({ Fine: [healthy(1)] }) as unknown as Record<string, unknown>;
        const listUserLibrary = vi.fn(adapter.listUserLibrary as () => Promise<unknown[]>);
        return { ...adapter, listUserLibrary } as unknown as ServiceAdapter & { listUserLibrary: typeof listUserLibrary };
    };
    const row = (title: string, tvdb: number, itemId: string) => ({
        kind: 'series' as const,
        title,
        ids: { tvdb },
        playback: { user: 'Sam', itemId }
    });
    // The merged index deliberately holds fewer rows than the server does, so a
    // sweep that read it would miss one.
    const loaderHolding = (playbackFrom: string, playbackRows = [row('Fine', 1, 'item-Fine')], load?: () => Promise<unknown>) =>
        ({
            load:
                load ??
                (async () => ({
                    index: { all: () => [{ ...row('Merged Away', 1, 'item-other'), presence: 'both' }] },
                    degraded: [],
                    counts: {},
                    playbackFrom,
                    playbackRows
                }))
        }) as unknown as LibraryLoader;

    it('sweeps the series the library loader already holds', async () => {
        const adapter = counted();
        const result = await buildGetMetadataIssues([adapter], identity, { detail: 'full', limit: 50, offset: 0, library: loaderHolding('jellyfin') });
        expect(adapter.listUserLibrary).not.toHaveBeenCalled();
        expect(result.itemsScanned).toBe(1);
    });

    it('sweeps two server series that share an external id, as the server lists them', async () => {
        const adapter = adapterWith({ A: [healthy(1), unmatched(4)], B: [healthy(1), unmatched(4)] }) as unknown as Record<string, unknown>;
        const listUserLibrary = vi.fn();
        const loader = loaderHolding('jellyfin', [row('A', 1, 'item-A'), row('B', 1, 'item-B')]);
        const result = await buildGetMetadataIssues([{ ...adapter, listUserLibrary } as unknown as ServiceAdapter], identity, {
            detail: 'full',
            limit: 50,
            offset: 0,
            library: loader
        });
        expect(listUserLibrary).not.toHaveBeenCalled();
        expect(result.itemsScanned).toBe(2);
        expect(result.items.map(i => i.title).sort()).toEqual(['A', 'B']);
    });

    it('falls back to one server listing when the loader rejects, and still scans', async () => {
        const adapter = counted();
        const loader = loaderHolding('jellyfin', [], async () => {
            throw new Error('loader down');
        });
        const result = await buildGetMetadataIssues([adapter], identity, { detail: 'full', limit: 50, offset: 0, library: loader });
        expect(adapter.listUserLibrary).toHaveBeenCalledTimes(1);
        expect(result.itemsScanned).toBe(1);
    });

    it("reads the server itself when the loader holds another server's rows", async () => {
        const adapter = counted();
        await buildGetMetadataIssues([adapter], identity, { detail: 'full', limit: 50, offset: 0, library: loaderHolding('plex') });
        expect(adapter.listUserLibrary).toHaveBeenCalledTimes(1);
    });

    it('reads at most four series at once', async () => {
        const titles = Array.from({ length: 10 }, (_, i) => `Show ${i}`);
        const series = Object.fromEntries(titles.map(t => [t, [healthy(1), unmatched(4)]]));
        const base = adapterWith(series) as unknown as Record<string, unknown>;
        const read = base.readEpisodeMetadata as (u: unknown, id: string) => Promise<EpisodeRecord[]>;
        let inFlight = 0;
        let peak = 0;
        const slow = {
            ...base,
            readEpisodeMetadata: async (u: unknown, id: string) => {
                inFlight += 1;
                peak = Math.max(peak, inFlight);
                // Earlier series are slower, so completion order runs against input order.
                await new Promise(resolve => setTimeout(resolve, 5 + (10 - Number(id.replace('item-Show ', ''))) * 3));
                inFlight -= 1;
                return read(u, id);
            }
        } as unknown as ServiceAdapter;
        const result = await buildGetMetadataIssues([slow], identity, { detail: 'full', limit: 50, offset: 0 });
        const sequential = await buildGetMetadataIssues([adapterWith(series)], identity, { detail: 'full', limit: 50, offset: 0 });
        expect(peak).toBe(4);
        expect(result.items.map(i => i.title)).toEqual(sequential.items.map(i => i.title));
        expect(result.items).toHaveLength(10);
    });
});

describe('get_metadata_issues with the media server down', () => {
    const unreachable = () => new ServiceError('Unreachable', 'jellyfin', 'connection refused');
    const bookIssue: BookMetadataIssue = { id: '58', title: 'Example Book 58', matchScore: 38.2, hasIdentifier: true, reason: 'low match score (38.2)', allLocked: false };
    const books = { id: 'grimmory', type: 'grimmory', listBookMetadataIssues: async () => ({ issues: [bookIssue], scanned: 12 }) } as never;

    it('keeps the book findings when the user lookup fails, and names the server', async () => {
        const down = { resolve: async () => Promise.reject(unreachable()) } as unknown as IdentityResolver;
        const result = await buildGetMetadataIssues([adapterWith({ DTF: [unmatched(4)] })], down, { detail: 'full', limit: 50, offset: 0, books });
        expect(result.degraded).toEqual(['jellyfin']);
        expect(result.items.map(i => i.kind)).toEqual(['book']);
        expect(metadataIssuesSummary(result)).toContain('jellyfin could not be read in full');
        expect(metadataIssuesSummary(result)).not.toContain('0 could not be read');
    });

    it('says nothing was compared when the library listing fails and there are no books', async () => {
        const adapter = { ...(adapterWith({}) as unknown as Record<string, unknown>), listUserLibrary: async () => Promise.reject(unreachable()) } as unknown as ServiceAdapter;
        const result = await buildGetMetadataIssues([adapter], identity, { detail: 'full', limit: 50, offset: 0 });
        expect(result.degraded).toEqual(['jellyfin']);
        expect(metadataIssuesSummary(result)).toMatch(/^No media server library could be read/);
    });

    it('still refuses when the server refuses the user', async () => {
        const refused = { resolve: async () => Promise.reject(new ServiceError('AuthFailed', 'jellyfin', 'refused')) } as unknown as IdentityResolver;
        await expect(buildGetMetadataIssues([adapterWith({})], refused, { detail: 'full', limit: 50, offset: 0, books })).rejects.toThrow(/auth failed/);
    });
});

describe('get_metadata_issues paging', () => {
    const counting = () => {
        const adapter = adapterWith({ A: [unmatched(4)], B: [unmatched(4)], C: [unmatched(4)] }) as unknown as Record<string, unknown>;
        const listUserLibrary = vi.fn(adapter.listUserLibrary as () => Promise<unknown[]>);
        return { ...adapter, listUserLibrary } as unknown as ServiceAdapter & { listUserLibrary: typeof listUserLibrary };
    };

    it('pages one sweep rather than sweeping again for every page', async () => {
        const adapter = counting();
        const sweeps = new TtlCache();
        const first = await buildGetMetadataIssues([adapter], identity, { detail: 'full', limit: 2, offset: 0, sweeps });
        const second = await buildGetMetadataIssues([adapter], identity, { detail: 'full', limit: 2, offset: 2, sweeps });
        expect(adapter.listUserLibrary).toHaveBeenCalledTimes(1);
        expect([...first.items, ...second.items].map(i => i.title).sort()).toEqual(['A', 'B', 'C']);
        expect(second.offset).toBe(2);
    });

    it('sweeps again after a write clears the library cache', async () => {
        const adapter = counting();
        const loader = new LibraryLoader([], undefined);
        const server = new McpServer({ name: 'test', version: '0' });
        registerGetMetadataIssues(server, { primary: { adapter: adapter as never, identity } }, undefined, loader);
        const tools = (server as unknown as { _registeredTools: Record<string, { handler: (a: Record<string, unknown>, e: Record<string, unknown>) => Promise<unknown> }> })._registeredTools;
        const call = (offset: number) => tools.get_metadata_issues!.handler({ detail: 'standard', limit: 2, offset }, {});
        await call(0);
        await call(2);
        expect(adapter.listUserLibrary).toHaveBeenCalledTimes(1);
        loader.invalidate();
        await call(0);
        expect(adapter.listUserLibrary).toHaveBeenCalledTimes(2);
    });
});
