import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ServiceId } from '../src/config/schema.ts';
import { findMismatches, parseFileNumbering } from '../src/core/episodeMismatch.ts';
import { DELUGE_ENDPOINTS } from '../scripts/lib/delugeCapture.ts';
import { synthesisePlexFilePaths } from '../scripts/lib/redact.ts';
import {
    createTitleScrubber,
    extractEpisodeCodeFrom,
    NON_TITLE_ENDPOINTS,
    scrubCapturedTitles,
    scrubWebhookTitles
} from '../scripts/lib/titleCapture.ts';
import { findDenylistedTitles, parseTitleDenylist } from '../scripts/lib/titleDenylist.ts';
import { anonymiseWebhook, createDownloadIdMapper } from '../scripts/lib/webhookCapture.ts';

const ROOT = join(import.meta.dirname, '..');
const fixture = (relPath: string): unknown => JSON.parse(readFileSync(join(ROOT, 'test', 'fixtures', relPath), 'utf8'));

function sampleHasField(sample: unknown, dotted: string): boolean {
    if (sample === undefined || sample === null) return false;
    let node: unknown = sample;
    for (const part of dotted.split('.')) {
        const here = Array.isArray(node) ? node[0] : node;
        if (here === null || typeof here !== 'object' || !(part in here)) return false;
        node = (here as Record<string, unknown>)[part];
    }
    return true;
}

const fixtureHasField = (body: unknown, dotted: string): boolean => {
    const samples = Array.isArray(body) ? body : [body];
    return samples.some(sample => sampleHasField(sample, dotted));
};

function createRng(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (1664525 * state + 1013904223) >>> 0;
        return state / 0x100000000;
    };
}

const tokenOf = (rng: () => number, prefix: string): string => {
    const alphabet = 'abcdefghijklmnopqrstuvwxyz';
    let tail = '';
    for (let i = 0; i < 8; i++) tail += alphabet[Math.floor(rng() * alphabet.length)];
    return `${prefix}${tail}`;
};

describe('TitleScrubber cross-endpoint and cross-service consistency', () => {
    it('assigns one deterministic Title N across Radarr, Bazarr, Jellyfin, Seerr, Maintainerr and SuggestArr while preserving IDs and multi-root links', () => {
        const scrubber = createTitleScrubber();

        const results = scrubber.scrubBatch([
            {
                service: 'radarr',
                endpoint: 'rootfolder',
                body: [
                    { id: 1, path: '/media/hd-movies', freeSpace: 1000, unmappedFolders: [{ name: 'Sample Orphan Film', path: '/media/hd-movies/Sample Orphan Film', relativePath: 'Sample Orphan Film' }] },
                    { id: 2, path: '/media/uhd-movies', freeSpace: 2000, unmappedFolders: [] }
                ]
            },
            {
                service: 'radarr',
                endpoint: 'blocklist',
                body: {
                    page: 1,
                    totalRecords: 1,
                    records: [
                        {
                            id: 901,
                            movieId: 42,
                            sourceTitle: 'Sample.Film.Alpha.2024.1080p.WEB-DL.x264-REALGRP',
                            indexer: 'Indexer 1 (Prowlarr)',
                            message: 'Import failed for Sample Film Alpha and Alpha Alternate',
                            movie: {
                                id: 42,
                                tmdbId: 603,
                                imdbId: 'tt0000603',
                                year: 2024,
                                title: 'Sample Film Alpha',
                                originalTitle: 'Sample Film Original',
                                sortTitle: 'sample film alpha',
                                cleanTitle: 'samplefilmalpha',
                                titleSlug: 'sample-film-alpha-2024',
                                overview: 'Private plot summary for Sample Film Alpha.',
                                path: '/media/uhd-movies/Sample Film Alpha (2024)',
                                rootFolderPath: '/media/uhd-movies',
                                folderName: 'Sample Film Alpha (2024)',
                                studio: 'Example Studio',
                                website: 'https://studio.example.test/sample-film-alpha',
                                youTubeTrailerId: 'abc123xyz',
                                keywords: ['secret-keyword-alpha'],
                                alternateTitles: [{ title: 'Alpha Alternate', sourceType: 'tmdb' }],
                                collection: { tmdbId: 500, title: 'Sample Trilogy Collection' },
                                images: [{ coverType: 'poster', url: '/MediaCover/42/poster.jpg', remoteUrl: 'https://cdn.example.test/alpha.jpg' }]
                            }
                        }
                    ]
                }
            },
            {
                service: 'radarr',
                endpoint: 'movie',
                body: [
                    {
                        id: 42,
                        tmdbId: 603,
                        year: 2024,
                        title: 'Sample Film Alpha',
                        rootFolderPath: '/media/uhd-movies',
                        path: '/media/uhd-movies/Sample Film Alpha (2024)',
                        monitored: true,
                        hasFile: true,
                        movieFile: {
                            id: 77,
                            size: 5_000_000_000,
                            path: '/media/uhd-movies/Sample Film Alpha (2024)/Sample.Film.Alpha.mkv',
                            relativePath: 'Sample.Film.Alpha.mkv',
                            sceneName: 'Sample.Film.Alpha.2024.1080p-REALGRP',
                            releaseGroup: 'REALGRP',
                            quality: { quality: { name: 'WEBDL-1080p' } }
                        }
                    },
                    {
                        id: 43,
                        tmdbId: 604,
                        year: 2025,
                        title: 'Sample Film Beta',
                        rootFolderPath: '/media/hd-movies',
                        path: '/media/hd-movies/Sample Film Beta (2025)',
                        monitored: false,
                        hasFile: false
                    }
                ]
            },
            {
                service: 'bazarr',
                endpoint: 'movies-wanted',
                body: {
                    data: [
                        {
                            radarrId: 42,
                            title: 'Sample Film Alpha',
                            sceneName: 'Sample.Film.Alpha.2024.1080p-REALGRP',
                            missing_subtitles: [{ name: 'English', code2: 'en' }]
                        }
                    ]
                }
            },
            {
                service: 'jellyfin',
                endpoint: 'items-library',
                body: {
                    Items: [
                        {
                            Id: 'jf-item-1',
                            Name: 'Sample Film Alpha',
                            OriginalTitle: 'Sample Film Original',
                            Type: 'Movie',
                            ProductionYear: 2024,
                            ProviderIds: { Tmdb: '603', Imdb: 'tt0000603', TvdbSlug: 'sample-film-alpha' },
                            Path: '/media/uhd-movies/Sample Film Alpha (2024)/Sample Film Alpha.mkv',
                            UserData: { Played: false, PlayCount: 0 }
                        }
                    ]
                }
            },
            {
                service: 'seerr',
                endpoint: 'movie-detail',
                body: {
                    id: 603,
                    title: 'Sample Film Alpha',
                    originalTitle: 'Sample Film Original',
                    overview: 'Private overview',
                    homepage: 'https://movie.example.test/alpha',
                    mediaInfo: {
                        tmdbId: 603,
                        mediaType: 'movie',
                        externalServiceSlug: 'sample-film-alpha-2024',
                        serviceUrl: 'https://radarr.example.test/movie/sample-film-alpha-2024'
                    }
                }
            },
            {
                service: 'suggestarr',
                endpoint: 'requests',
                body: {
                    data: [
                        {
                            tmdb_id: 603,
                            media_type: 'movie',
                            title: 'Sample Film Alpha',
                            source_media_id: '604',
                            source_title: 'Sample Film Beta',
                            metadata: { poster_path: '/real-poster.jpg' }
                        }
                    ]
                }
            },
            {
                service: 'maintainerr',
                endpoint: 'collection-content',
                body: {
                    totalSize: 1,
                    items: [
                        {
                            id: 11,
                            tmdbId: 603,
                            image_path: '/real-image.jpg',
                            mediaData: {
                                title: 'Sample Film Alpha',
                                year: 2024,
                                summary: 'Private summary',
                                path: '/media/uhd-movies/Sample Film Alpha.mkv'
                            }
                        }
                    ]
                }
            }
        ]);

        const [roots, blocklist, movieList, bazarrWanted, jellyfinLibrary, seerrDetail, suggestarrReq, maintainerrContent] = results as [
            Array<Record<string, unknown>>,
            { records: Array<Record<string, unknown>> },
            Array<Record<string, unknown>>,
            { data: Array<Record<string, unknown>> },
            { Items: Array<Record<string, unknown>> },
            Record<string, unknown>,
            { data: Array<Record<string, unknown>> },
            { items: Array<Record<string, unknown>> }
        ];

        // Multi-root consistency: second root maps to `/media/movies-2` in both rootfolder and movie rows.
        expect(roots[0]?.path).toBe('/media/movies');
        expect(roots[1]?.path).toBe('/media/movies-2');
        expect(movieList[0]?.rootFolderPath).toBe('/media/movies-2');
        expect(movieList[1]?.rootFolderPath).toBe('/media/movies');

        const rec = blocklist.records[0]!;
        expect(rec.movieId).toBe(42);
        expect(rec.sourceTitle).toBe('Title.1.1080p.WEB-DL.x264-GROUP');
        expect(rec.message).toBe('Import failed for Title 1 and Title 1');
        expect((rec.movie as Record<string, unknown>).title).toBe('Title 1');
        expect((rec.movie as Record<string, unknown>).keywords).toEqual(['keyword-1']);
        expect(((rec.movie as Record<string, unknown>).collection as Record<string, unknown>).title).toBe('Collection 1');

        expect(movieList[0]?.title).toBe('Title 1');
        expect(movieList[1]?.title).toBe('Title 2');
        expect(bazarrWanted.data[0]?.title).toBe('Title 1');
        expect(jellyfinLibrary.Items[0]?.Name).toBe('Title 1');
        expect(seerrDetail.title).toBe('Title 1');
        expect(suggestarrReq.data[0]?.title).toBe('Title 1');
        expect(suggestarrReq.data[0]?.source_title).toBe('Title 2');
        expect((maintainerrContent.items[0]?.mediaData as Record<string, unknown>).title).toBe('Title 1');

        const combined = JSON.stringify(results);
        for (const leaked of [
            'Sample Film Alpha',
            'Sample Film Original',
            'Alpha Alternate',
            'Sample Film Beta',
            'Sample Orphan Film',
            'secret-keyword-alpha',
            'Sample Trilogy',
            'REALGRP'
        ]) {
            expect(combined).not.toContain(leaked);
        }
    });

    it('keeps homonymous entities with distinct IDs separate and respects movie vs series namespaces', () => {
        const scrubber = createTitleScrubber();

        const movies = scrubber.scrub('radarr', 'movie', [
            { id: 1, tmdbId: 100, title: 'Shared Sample Title', year: 1995 },
            { id: 2, tmdbId: 200, title: 'Shared Sample Title', year: 2024 }
        ]) as Array<Record<string, unknown>>;

        const series = scrubber.scrub('sonarr', 'series', [
            { id: 1, tvdbId: 500, tmdbId: 100, title: 'Shared Sample Title', year: 2020 }
        ]) as Array<Record<string, unknown>>;

        const exclusions = scrubber.scrub('maintainerr', 'exclusions', [
            { id: 1, tmdbId: 100, type: 'movie', title: 'Shared Sample Title' },
            { id: 2, tmdbId: 100, type: 'show', title: 'Shared Sample Title' },
            { id: 3, tmdbId: 300, type: 'show', title: 'Other Series Title' }
        ]) as Array<Record<string, unknown>>;

        expect(movies[0]?.title).toBe('Title 1');
        expect(movies[1]?.title).toBe('Title 2');
        expect(series[0]?.title).toBe('Title 3');
        expect(exclusions[0]?.title).toBe('Title 1');
        expect(exclusions[1]?.title).toBe('Title 3');
        expect(exclusions[2]?.title).toBe('Title 4');
    });

    it('preserves episodeMismatch numbering/range/year signals in synthetic paths and prevents placeholder corruption in free text', () => {
        const scrubber = createTitleScrubber();

        // A short title `Web` must never corrupt `WEB-DL` inside placeholders.
        const blocklist = scrubber.scrub('radarr', 'blocklist', {
            records: [
                {
                    id: 1,
                    movieId: 10,
                    sourceTitle: 'Web.2024.1080p.WEB-DL.x264-GRP',
                    message: 'Rejected Web.2024.1080p.WEB-DL.x264-GRP for Web and Web Original',
                    movie: { id: 10, tmdbId: 10, title: 'Web', originalTitle: 'Web Original' }
                }
            ]
        }) as { records: Array<Record<string, unknown>> };
        expect(blocklist.records[0]?.message).toBe('Rejected Title.1.1080p.WEB-DL.x264-GROUP for Title 1 and Title 1');

        // Discordant path numbering `S03E06-E07` vs metadata `S02E05` must survive `parseFileNumbering`.
        const embyEp = scrubber.scrub('emby', 'episode-metadata', {
            Items: [
                {
                    Id: 'ep-mismatch',
                    Type: 'Episode',
                    SeriesId: 'ser-9',
                    SeriesName: 'Sample Show Omega',
                    Name: 'Metadata Episode Title',
                    ParentIndexNumber: 2,
                    IndexNumber: 5,
                    Path: '/media/tv/Sample Show Omega/Season 03/Sample Show Omega - S03E06-E07 - Wrong File Title.mkv'
                }
            ]
        }) as { Items: Array<Record<string, unknown>> };
        const scrubbedPath = embyEp.Items[0]?.Path as string;
        expect(scrubbedPath).not.toContain('Sample Show Omega');
        expect(scrubbedPath).not.toContain('Wrong File Title');
        expect(parseFileNumbering(scrubbedPath)).toEqual({ season: 3, episode: 6, episodeEnd: 7 });

        // Discordant year in movie filename `(2020)` vs `ProductionYear: 2024` is preserved.
        const embyFilm = scrubber.scrub('emby', 'film-metadata', {
            Items: [
                {
                    Id: 'film-mismatch',
                    Type: 'Movie',
                    Name: 'Sample Film Year',
                    ProductionYear: 2024,
                    Path: '/media/movies/Sample Film Year (2020)/Sample Film Year (2020).mkv'
                }
            ]
        }) as { Items: Array<Record<string, unknown>> };
        expect(embyFilm.Items[0]?.Path).toBe('/media/movies/Title 3 (2020)/Title 3 (2020).mkv');

        // Title-only episode mismatch (same S/E, disjoint titles) and shifted-season advisory
        // both remain detectable by `findMismatches` after scrubbing, without false positives on agreeing episodes.
        const rawTitleOnly = {
            Items: [
                {
                    Id: 'ep-title-only',
                    Type: 'Episode',
                    SeriesId: 'ser-title',
                    SeriesName: 'Sample Drama',
                    Name: 'Amber Harbor',
                    ParentIndexNumber: 1,
                    IndexNumber: 1,
                    Path: '/media/tv/Sample Drama/Season 01/Sample Drama - S01E01 - Cobalt Valley.mkv'
                },
                {
                    Id: 'ep-agreeing',
                    Type: 'Episode',
                    SeriesId: 'ser-title',
                    SeriesName: 'Sample Drama',
                    Name: 'Silver Meadow',
                    ParentIndexNumber: 1,
                    IndexNumber: 2,
                    Path: '/media/tv/Sample Drama/Season 01/Sample Drama - S01E02 - Silver Meadow.mkv'
                }
            ]
        };
        const toEpisodeRecords = (items: Array<Record<string, unknown>>) =>
            items.map(item => ({
                id: String(item.Id),
                name: String(item.Name),
                season: Number(item.ParentIndexNumber),
                episode: Number(item.IndexNumber),
                path: String(item.Path)
            }));
        expect(findMismatches(toEpisodeRecords(rawTitleOnly.Items)).map(m => ({ id: m.id, reasons: m.reasons }))).toEqual([
            { id: 'ep-title-only', reasons: ['title'] }
        ]);
        const titleOnlyScrubber = createTitleScrubber();
        const scrubbedTitleOnly = titleOnlyScrubber.scrub('jellyfin', 'show-episodes', rawTitleOnly) as {
            Items: Array<Record<string, unknown>>;
        };
        expect(JSON.stringify(scrubbedTitleOnly)).not.toContain('Amber Harbor');
        expect(JSON.stringify(scrubbedTitleOnly)).not.toContain('Cobalt Valley');
        expect(JSON.stringify(scrubbedTitleOnly)).not.toContain('Silver Meadow');
        expect(findMismatches(toEpisodeRecords(scrubbedTitleOnly.Items)).map(m => ({ id: m.id, reasons: m.reasons }))).toEqual([
            { id: 'ep-title-only', reasons: ['title'] }
        ]);
        expect(titleOnlyScrubber.scrub('jellyfin', 'show-episodes', scrubbedTitleOnly)).toEqual(scrubbedTitleOnly);
        expect(createTitleScrubber().scrub('jellyfin', 'show-episodes', scrubbedTitleOnly)).toEqual(scrubbedTitleOnly);

        const rawShifted = {
            Items: [
                {
                    Id: 'ep-shift-1',
                    Type: 'Episode',
                    SeriesId: 'ser-shift',
                    SeriesName: 'Sample Shift Show',
                    Name: 'Amber Harbor',
                    ParentIndexNumber: 1,
                    IndexNumber: 1,
                    Path: '/media/tv/Sample Shift Show/Season 01/Sample Shift Show - S01E01 - Cobalt Valley.mkv'
                },
                {
                    Id: 'ep-shift-2',
                    Type: 'Episode',
                    SeriesId: 'ser-shift',
                    SeriesName: 'Sample Shift Show',
                    Name: 'Cobalt Valley',
                    ParentIndexNumber: 1,
                    IndexNumber: 2,
                    Path: '/media/tv/Sample Shift Show/Season 01/Sample Shift Show - S01E02 - Amber Harbor.mkv'
                }
            ]
        };
        const scrubbedShifted = createTitleScrubber().scrub('emby', 'show-episodes', rawShifted) as {
            Items: Array<Record<string, unknown>>;
        };
        expect(
            findMismatches(toEpisodeRecords(scrubbedShifted.Items)).map(m => ({
                id: m.id,
                reasons: m.reasons,
                advisory: m.advisory
            }))
        ).toEqual([
            { id: 'ep-shift-1', reasons: ['title'], advisory: 'shifted' },
            { id: 'ep-shift-2', reasons: ['title'], advisory: 'shifted' }
        ]);
    });

    it('scrubs Seerr knownFor, Sonarr extra fields & episodefile, queue statusMessages, SABnzbd warnings & nzb_name, Shelfmark magnets, Jellyfin/Emby logs, Prowlarr guids, and webhooks', () => {
        const scrubber = createTitleScrubber();

        // Seerr search `knownFor`
        const seerrSearch = scrubber.scrub('seerr', 'search', {
            results: [
                {
                    id: 99,
                    mediaType: 'person',
                    name: 'Sample Actor',
                    knownFor: [
                        { id: 501, mediaType: 'movie', title: 'Sample Known Film', originalTitle: 'Sample Known Film' }
                    ]
                }
            ]
        }) as { results: Array<Record<string, unknown>> };
        expect(JSON.stringify(seerrSearch)).not.toContain('Sample Known Film');
        expect(JSON.stringify(seerrSearch)).not.toContain('Sample Actor');

        // Sonarr originalTitle, cleanOriginalTitle, pendingPath, episodefile, queue multi-file statusMessages
        const sonarrSeries = scrubber.scrub('sonarr', 'series', [
            {
                id: 20,
                tvdbId: 2000,
                title: 'Sample Series Zeta',
                originalTitle: 'Sample Original Zeta',
                cleanOriginalTitle: 'sampleoriginalzeta',
                pendingPath: '/media/tv/Sample Series Zeta'
            }
        ]) as Array<Record<string, unknown>>;
        expect(sonarrSeries[0]?.originalTitle).toBe('Title 2');
        expect(sonarrSeries[0]?.cleanOriginalTitle).toBe('title2');
        expect(sonarrSeries[0]?.pendingPath).toBe('/media/tv/Title 2');

        const sonarrQueue = scrubber.scrub('sonarr', 'queue', {
            records: [
                {
                    id: 1,
                    seriesId: 20,
                    title: 'Sample.Series.Zeta.S02.1080p.WEB-DL-GRP',
                    statusMessages: [
                        { title: 'Sample.Series.Zeta.S02E01.1080p.mkv', messages: ['Failed on Sample Series Zeta'] },
                        { title: 'Sample.Series.Zeta.S02E05.1080p.mkv', messages: ['Failed on Sample Original Zeta'] }
                    ]
                }
            ]
        }) as { records: Array<{ title: string; statusMessages: Array<{ title: string; messages: string[] }> }> };
        expect(sonarrQueue.records[0]?.title).toBe('Title.2.S02.1080p.WEB-DL.x264-GROUP');
        expect(sonarrQueue.records[0]?.statusMessages[0]?.title).toBe('Title.2.S02E01.1080p.WEB-DL.x264-GROUP.mkv');
        expect(sonarrQueue.records[0]?.statusMessages[1]?.title).toBe('Title.2.S02E05.1080p.WEB-DL.x264-GROUP.mkv');
        expect(sonarrQueue.records[0]?.statusMessages[0]?.messages).toEqual(['Failed on Title 2']);
        expect(sonarrQueue.records[0]?.statusMessages[1]?.messages).toEqual(['Failed on Title 2']);

        // SABnzbd queue with nzb_name only (fresh scrubber idempotency) + SABnzbd warnings
        const sabQueue = scrubber.scrub('sabnzbd', 'queue', {
            queue: { slots: [{ nzo_id: 'nzo-1', nzb_name: 'Sample.Release.Pack.S01E02.1080p.WEB-DL.nzb' }] }
        });
        expect(scrubCapturedTitles('sabnzbd', 'queue', sabQueue)).toEqual(sabQueue);

        const sabWarnings = scrubber.scrub('sabnzbd', 'warnings', {
            warnings: [
                {
                    type: 'WARNING',
                    text: 'Importeren van 1 bestanden van Sample.Series.Zeta.S01E12.Episode.Name.1080p.WEB-DL.mkv.nzb mislukt',
                    origin: 'nzbparser.py501'
                },
                {
                    type: 'WARNING',
                    text: 'Connection refused 2@news1.example.test:563 (news1.example.test) see https://sabnzbd.org/docs',
                    origin: 'newswrapper.py10'
                }
            ]
        }) as { warnings: Array<{ text: string }> };
        expect(sabWarnings.warnings[0]?.text).not.toContain('Sample.Series.Zeta');
        expect(sabWarnings.warnings[0]?.text).toContain('S01E12');
        expect(sabWarnings.warnings[0]?.text).toContain('.mkv.nzb');
        expect(sabWarnings.warnings[1]?.text).toContain('news1.example.test');
        expect(sabWarnings.warnings[1]?.text).toContain('https://sabnzbd.org/docs');

        // Shelfmark double-space status_message + magnet dn= matching across IDs
        const shelfmarkHist = scrubber.scrub('shelfmark', 'activity-history', [
            {
                id: 'download:magnet:?xt=urn:btih:abc&dn=Sample+Book+One',
                item_key: 'download:magnet:?xt=urn:btih:abc&dn=Sample+Book+One',
                source_id: 'magnet:?xt=urn:btih:abc&dn=Sample+Book+One',
                snapshot: {
                    download: {
                        id: 'magnet:?xt=urn:btih:abc&dn=Sample+Book+One',
                        title: 'Sample  Book  One',
                        author: 'Sample Author',
                        status_message: 'Completed Sample  Book  One'
                    }
                }
            }
        ]) as Array<Record<string, unknown>>;
        expect(JSON.stringify(shelfmarkHist)).not.toContain('Sample');
        const dl = (shelfmarkHist[0]?.snapshot as { download: Record<string, unknown> }).download;
        expect(shelfmarkHist[0]?.source_id).toBe(dl.id);
        expect(shelfmarkHist[0]?.id).toBe(`download:${dl.id as string}`);

        // Jellyfin localized activity-log + Emby title containing ` on `
        const jfLog = scrubber.scrub('jellyfin', 'activity-log', {
            Items: [
                { Type: 'VideoPlaybackStopped', ItemId: 'jf-99', Name: 'Someone heeft afspelen van Sample Secret Film gestopt op Pixel' }
            ]
        }) as { Items: Array<Record<string, unknown>> };
        expect(JSON.stringify(jfLog)).not.toContain('Sample Secret Film');
        expect(JSON.stringify(jfLog)).not.toContain('Someone');

        const embyLog = scrubber.scrub('emby', 'activity-log', {
            Items: [
                { Type: 'playback.start', ItemId: 'emby-99', Name: 'User 2 is playing Sample Life on Mars on Living Room TV' }
            ]
        }) as { Items: Array<Record<string, unknown>> };
        expect(embyLog.Items[0]?.Name).toMatch(/^User 2 is playing Title \d+ on Device 1$/);
        expect(JSON.stringify(embyLog)).not.toContain('Mars');

        // Prowlarr search keeps distinct guids and preserves `.torrent`
        const prowlarrSearch = scrubber.scrub('prowlarr', 'search', [
            { title: 'Sample.One.1080p', guid: 'https://tracker.example.test/details/1', protocol: 'torrent', fileName: 'Sample.One.torrent' },
            { title: 'Sample.Two.1080p', guid: 'https://tracker.example.test/details/2', protocol: 'torrent', fileName: 'Sample.Two.torrent' },
            { title: 'Sample.One.1080p', guid: 'https://tracker.example.test/details/1', protocol: 'torrent', fileName: 'Sample.One.torrent' }
        ]) as Array<Record<string, unknown>>;
        expect(prowlarrSearch[0]?.guid).not.toBe(prowlarrSearch[1]?.guid);
        expect(prowlarrSearch[0]?.guid).toBe(prowlarrSearch[2]?.guid);
        expect(prowlarrSearch[0]?.fileName).toMatch(/\.torrent$/);

        // Maintainerr collection-logs scrubs both quoted title and outside repeats while keeping exact verbs
        const maintLogs = scrubber.scrub('maintainerr', 'collection-logs', {
            items: [
                { id: 1, message: 'Added "Sample Life" because Sample Life matched rule' },
                { id: 2, message: 'Successfully handled "Sample Life"' }
            ]
        }) as { items: Array<{ message: string }> };
        expect(maintLogs.items[0]?.message).toMatch(/^Added "Title \d+" because Title \d+ matched rule$/);
        expect(maintLogs.items[1]?.message).toMatch(/^Successfully handled "Title \d+"$/);
        expect(JSON.stringify(maintLogs)).not.toContain('Sample Life');

        // Webhook after anonymiseWebhook: sortTitle, cleanTitle, release.title, errorMessage all scrubbed
        const rawWebhook = {
            eventType: 'Grab',
            instanceName: 'My Radarr',
            errorMessage: 'Failed grabbing Sample Webhook Film',
            movie: {
                id: 77,
                tmdbId: 770,
                title: 'Sample Webhook Film',
                sortTitle: 'sample webhook film',
                cleanTitle: 'samplewebhookfilm',
                alternateTitles: [{ title: 'Webhook Alt' }]
            },
            release: {
                title: 'Sample Webhook Film',
                releaseTitle: 'Sample.Webhook.Film.2024.1080p-GRP',
                releaseGroup: 'GRP'
            }
        };
        const afterAnon = anonymiseWebhook(rawWebhook, createDownloadIdMapper());
        const afterScrub = scrubWebhookTitles('radarr', afterAnon, scrubber) as Record<string, unknown>;
        const webhookJson = JSON.stringify(afterScrub);
        for (const leaked of ['Sample Webhook Film', 'sample webhook film', 'samplewebhookfilm', 'Webhook Alt']) {
            expect(webhookJson).not.toContain(leaked);
        }
        expect((afterScrub.release as Record<string, unknown>).releaseTitle).toMatch(/^Title\.\d+\.1080p\.WEB-DL\.x264-GROUP$/);
        expect((afterScrub.release as Record<string, unknown>).title).toMatch(/^Title\.\d+\.1080p\.WEB-DL\.x264-GROUP$/);
    });
});

describe('committed fixtures in-memory idempotency and contract preservation', () => {
    const cases: Array<[ServiceId, string, string, string[]]> = [
        ['radarr', 'movie', 'radarr/movie.json', ['id', 'title', 'year', 'monitored', 'hasFile', 'tmdbId', 'ratings', 'genres', 'movieFile.size', 'movieFile.quality.quality.name']],
        ['radarr', 'movie-detail', 'radarr/movie-detail.json', ['id', 'title', 'tmdbId']],
        ['radarr', 'movie-lookup', 'radarr/movie-lookup.json', ['title', 'tmdbId']],
        ['radarr', 'calendar', 'radarr/calendar.json', ['id', 'title', 'hasFile', 'monitored']],
        ['radarr', 'blocklist', 'radarr/blocklist.json', ['records.id', 'records.movieId', 'records.sourceTitle', 'records.date', 'records.indexer', 'records.message']],
        ['radarr', 'rootfolder', 'radarr/rootfolder.json', ['path', 'freeSpace', 'unmappedFolders', 'unmappedFolders.name']],
        ['sonarr', 'series', 'sonarr/series.json', ['id', 'title', 'monitored', 'tvdbId', 'ratings', 'statistics.episodeFileCount', 'seasons.seasonNumber']],
        ['sonarr', 'episode', 'sonarr/episode.json', ['id', 'seasonNumber', 'episodeNumber', 'title', 'hasFile', 'monitored', 'episodeFileId']],
        ['sonarr', 'episodefile', 'sonarr/episodefile.json', ['id', 'seasonNumber', 'size']],
        ['sonarr', 'calendar', 'sonarr/calendar.json', ['id', 'title', 'seasonNumber', 'episodeNumber', 'airDateUtc', 'hasFile', 'monitored']],
        ['sonarr', 'blocklist', 'sonarr/blocklist.json', ['records.id', 'records.seriesId', 'records.sourceTitle', 'records.date', 'records.indexer', 'records.message']],
        ['whisparr', 'series', 'whisparr/series.json', ['id', 'title', 'monitored', 'tvdbId']],
        ['whisparr', 'queue', 'whisparr/queue.json', ['records.id', 'records.title', 'records.seriesId']],
        ['lidarr', 'artist', 'lidarr/artist.json', ['id', 'artistName', 'foreignArtistId', 'status', 'monitored', 'path', 'statistics.albumCount']],
        ['lidarr', 'album', 'lidarr/album.json', ['id', 'title', 'foreignAlbumId', 'releaseDate', 'albumType', 'monitored']],
        ['lidarr', 'wanted-missing', 'lidarr/wanted-missing.json', ['records.id', 'records.artistId', 'records.title', 'records.artist.artistName']],
        ['lidarr', 'blocklist', 'lidarr/blocklist.json', ['records.id', 'records.artistId', 'records.sourceTitle', 'records.indexer']],
        ['lidarr', 'history', 'lidarr/history.json', ['records.id', 'records.eventType', 'records.sourceTitle', 'records.artistId']],
        ['lidarr', 'release', 'lidarr/release.json', ['guid', 'indexerId', 'indexer', 'title', 'size', 'quality.quality.name']],
        ['bazarr', 'movies-wanted', 'bazarr/movies-wanted.json', ['data.radarrId', 'data.title', 'data.sceneName', 'data.missing_subtitles']],
        ['bazarr', 'episodes-wanted', 'bazarr/episodes-wanted.json', ['data.sonarrEpisodeId', 'data.seriesTitle', 'data.episode_number', 'data.missing_subtitles']],
        ['bazarr', 'episodes-series', 'bazarr/episodes-series.json', ['data.sonarrEpisodeId', 'data.sonarrSeriesId', 'data.title', 'data.season', 'data.episode']],
        ['bazarr', 'series-one', 'bazarr/series-one.json', ['data.sonarrSeriesId', 'data.title']],
        ['jellyfin', 'items-library', 'jellyfin/items-library.json', ['Items.Id', 'Items.Name', 'Items.Type', 'Items.ProviderIds', 'Items.UserData.Played', 'Items.Genres']],
        ['jellyfin', 'show-episodes', 'jellyfin/show-episodes.json', ['Items.Id', 'Items.Name', 'Items.IndexNumber', 'Items.ParentIndexNumber', 'Items.Path']],
        ['jellyfin', 'watch-target', 'jellyfin/watch-target.json', ['Type', 'Name', 'UserData.Played']],
        ['jellyfin', 'activity-log', 'jellyfin/activity-log.json', ['Items.Type', 'Items.ItemId', 'Items.Date', 'Items.UserId', 'Items.Name']],
        ['emby', 'items-library', 'emby/items-library.json', ['Items.Id', 'Items.Name', 'Items.OriginalTitle', 'Items.Type', 'Items.ProviderIds']],
        ['emby', 'activity-log', 'emby/activity-log.json', ['Items.Type', 'Items.ItemId', 'Items.Date', 'Items.UserId']],
        ['plex', 'section-all', 'plex/section-all.json', ['MediaContainer.Metadata.ratingKey', 'MediaContainer.Metadata.title', 'MediaContainer.Metadata.Guid.id', 'MediaContainer.Metadata.Media.Part.file']],
        ['plex', 'section-episodes', 'plex/section-episodes.json', ['MediaContainer.Metadata.ratingKey', 'MediaContainer.Metadata.title', 'MediaContainer.Metadata.parentIndex', 'MediaContainer.Metadata.index', 'MediaContainer.Metadata.Media.Part.file']],
        ['plex', 'metadata-detail', 'plex/metadata-detail.json', ['MediaContainer.Metadata.type', 'MediaContainer.Metadata.title', 'MediaContainer.Metadata.summary', 'MediaContainer.Metadata.Guid.id', 'MediaContainer.Metadata.Media.Part.size']],
        ['plex', 'history', 'plex/history.json', ['MediaContainer.Metadata.ratingKey', 'MediaContainer.Metadata.title']],
        ['seerr', 'search', 'seerr/search.json', ['results']],
        ['seerr', 'discover-movies', 'seerr/discover-movies.json', ['results']],
        ['seerr', 'request', 'seerr/request.json', ['results', 'results.media.tvdbId']],
        ['maintainerr', 'collections', 'maintainerr/collections.json', ['id', 'title', 'isActive', 'arrAction', 'type']],
        ['maintainerr', 'collection-content', 'maintainerr/collection-content.json', ['totalSize', 'items.id', 'items.mediaData.title', 'items.mediaData.year']],
        ['maintainerr', 'collection-logs', 'maintainerr/collection-logs.json', ['totalSize', 'items.id', 'items.timestamp', 'items.message', 'items.type']],
        ['shelfmark', 'metadata-search', 'shelfmark/metadata-search.json', ['books.provider', 'books.provider_id', 'books.title', 'books.authors', 'books.publish_year']],
        ['shelfmark', 'releases', 'shelfmark/releases.json', ['releases.source', 'releases.source_id', 'releases.title', 'releases.indexer', 'releases.format']],
        ['suggestarr', 'requests', 'suggestarr/requests.json', ['data.tmdb_id', 'data.media_type', 'data.title', 'data.source_media_id', 'meta.pages']],
        ['sabnzbd', 'warnings', 'sabnzbd/warnings.json', ['warnings']],
        ['grimmory', 'book', 'grimmory/book.json', ['metadata.title', 'primaryFile.fileName']],
        ['reclaimerr', 'candidates', 'reclaimerr/candidates.json', ['items.title', 'items.tmdb_id']],
        ['cleanuparr', 'events', 'cleanuparr/events.json', ['items.itemTitle', 'items.message']],
        ['qbittorrent', 'torrents-info', 'qbittorrent/torrents-info.json', ['hash', 'name', 'state']],
        ['nzbget', 'history', 'nzbget/history.json', ['result.NZBName', 'result.Name']],
        ['deluge', 'torrents-status', 'deluge/torrents-status.json', [`result.${'1'.repeat(40)}.name`]]
    ];

    it.each(cases)('%s/%s preserves contracted fields and is strictly idempotent', (service, endpoint, path, fields) => {
        const raw = fixture(path);
        const scrubber = createTitleScrubber();
        const once = scrubber.scrub(service, endpoint, raw);

        for (const field of fields) {
            expect(fixtureHasField(once, field), `${path} lost contracted field ${field}`).toBe(true);
        }

        expect(scrubber.scrub(service, endpoint, once)).toEqual(once);
        expect(scrubCapturedTitles(service, endpoint, once)).toEqual(once);
    });
});

describe('seeded non-survival property checks', () => {
    it('leaves zero canary title substrings behind and passes denylist checks across endpoints and capture orders', () => {
        const rng = createRng(0x3737);
        for (let i = 0; i < 20; i++) {
            const movieTok = tokenOf(rng, 'FilmCanary');
            const seriesTok = tokenOf(rng, 'ShowCanary');
            const epTok = tokenOf(rng, 'EpCanary');
            const artistTok = tokenOf(rng, 'ArtistCanary');
            const albumTok = tokenOf(rng, 'AlbumCanary');
            const bookTok = tokenOf(rng, 'BookCanary');
            const authorTok = tokenOf(rng, 'AuthorCanary');

            const scrubber = createTitleScrubber();
            // Feed queue/blocklist/warnings BEFORE movie/series to verify scrubBatch handles capture order.
            const outputs = scrubber.scrubBatch([
                {
                    service: 'radarr',
                    endpoint: 'queue',
                    body: {
                        records: [
                            {
                                id: 9,
                                movieId: 10,
                                title: `${movieTok}.2024.1080p-GRP`,
                                errorMessage: `Import failed for ${movieTok}`
                            }
                        ]
                    }
                },
                {
                    service: 'radarr',
                    endpoint: 'movie',
                    body: [
                        {
                            id: 10,
                            tmdbId: 500 + i,
                            title: movieTok,
                            originalTitle: `${movieTok} Orig`,
                            sortTitle: movieTok.toLowerCase(),
                            cleanTitle: movieTok.toLowerCase(),
                            titleSlug: `${movieTok.toLowerCase()}-2024`,
                            overview: `Plot about ${movieTok}`,
                            path: `/media/movies/${movieTok}`
                        }
                    ]
                },
                {
                    service: 'sonarr',
                    endpoint: 'blocklist',
                    body: {
                        records: [
                            {
                                id: 2,
                                seriesId: 20,
                                sourceTitle: `${seriesTok}.S01E02.1080p-GRP`,
                                message: `Rejected ${seriesTok}`,
                                series: {
                                    id: 20,
                                    tvdbId: 700 + i,
                                    title: seriesTok,
                                    originalTitle: `${seriesTok} Orig`,
                                    cleanOriginalTitle: `${seriesTok.toLowerCase()}orig`,
                                    pendingPath: `/media/tv/${seriesTok}`,
                                    sortTitle: seriesTok.toLowerCase(),
                                    cleanTitle: seriesTok.toLowerCase(),
                                    titleSlug: seriesTok.toLowerCase(),
                                    overview: `About ${seriesTok}`,
                                    path: `/media/tv/${seriesTok}`
                                }
                            }
                        ]
                    }
                },
                {
                    service: 'sonarr',
                    endpoint: 'episode',
                    body: [{ id: 30, seriesId: 20, seasonNumber: 1, episodeNumber: 2, title: epTok, overview: `Summary ${epTok}` }]
                },
                {
                    service: 'lidarr',
                    endpoint: 'album',
                    body: [
                        {
                            id: 40,
                            title: albumTok,
                            overview: `Notes on ${albumTok}`,
                            artist: { id: 41, artistName: artistTok, sortName: artistTok.toLowerCase(), cleanName: artistTok.toLowerCase(), path: `/media/music/${artistTok}` }
                        }
                    ]
                },
                {
                    service: 'shelfmark',
                    endpoint: 'metadata-search',
                    body: {
                        query: bookTok,
                        books: [{ provider: 'hardcover', provider_id: `id-${i}`, title: bookTok, authors: [authorTok], publisher: `${bookTok} Press` }]
                    }
                },
                {
                    service: 'sabnzbd',
                    endpoint: 'warnings',
                    body: {
                        warnings: [{ type: 'WARNING', text: `Import of ${movieTok}.2024.1080p.WEB-DL.mkv.nzb failed`, origin: 'nzbparser.py1' }]
                    }
                }
            ]);

            const denylist = parseTitleDenylist([movieTok, seriesTok, epTok, artistTok, albumTok, bookTok, authorTok].join('\n'));
            for (const out of outputs) {
                const json = JSON.stringify(out);
                expect(findDenylistedTitles(json, denylist)).toEqual([]);
            }
        }
    });
});

describe('capture script wiring and endpoint coverage', () => {
    it('wires createTitleScrubber.scrubBatch and the optional denylist write-refusal gate in capture-fixtures.ts', () => {
        const source = readFileSync(join(ROOT, 'scripts', 'capture-fixtures.ts'), 'utf8');
        const anon = source.indexOf('endpoint.anonymise(raw, soFar)');
        const batch = source.indexOf('titleScrubber.scrubBatch(pendingWrites)');
        const red = source.indexOf('redact(titleScrubbed, secrets, hosts)');
        const deny = source.indexOf('findDenylistedTitles(serialised, titleDenylist)');
        expect(anon).toBeGreaterThan(-1);
        expect(batch).toBeGreaterThan(anon);
        expect(red).toBeGreaterThan(batch);
        expect(deny).toBeGreaterThan(red);
    });

    it('wires title scrubbing and the optional denylist gate in capture-webhooks.ts and webhookCapture.ts', () => {
        const script = readFileSync(join(ROOT, 'scripts', 'capture-webhooks.ts'), 'utf8');
        const lib = readFileSync(join(ROOT, 'scripts', 'lib', 'webhookCapture.ts'), 'utf8');
        expect(script).toContain('loadExternalTitleDenylist');
        const anon = lib.indexOf('anonymiseWebhook(body, mapId)');
        const scrub = lib.indexOf('titleScrubber.scrubWebhook(service, anonymised, body)');
        const red = lib.indexOf('redact(titleScrubbed, secrets, hosts)');
        const deny = lib.indexOf('findDenylistedTitles(serialised, titleDenylist)');
        expect(anon).toBeGreaterThan(-1);
        expect(scrub).toBeGreaterThan(anon);
        expect(red).toBeGreaterThan(scrub);
        expect(deny).toBeGreaterThan(red);
    });

    it('accounts for every (service, endpoint) declared in capture-fixtures.ts', () => {
        const source = readFileSync(join(ROOT, 'scripts', 'capture-fixtures.ts'), 'utf8');
        const start = source.indexOf('const ENDPOINTS: Record<ServiceId, Endpoint[]> = {');
        const end = source.indexOf('\n};\n', start);
        expect(start).toBeGreaterThan(-1);
        expect(end).toBeGreaterThan(start);
        const block = source.slice(start, end);

        const serviceHeaders = [...block.matchAll(/^\s{4}([a-z]+):\s*(?:\[|scrubbed\(\[|DELUGE_ENDPOINTS)/gm)];
        expect(serviceHeaders.length).toBeGreaterThanOrEqual(20);

        const uncovered: string[] = [];
        for (let i = 0; i < serviceHeaders.length; i++) {
            const service = serviceHeaders[i]![1] as ServiceId;
            const segStart = serviceHeaders[i]!.index;
            const segEnd = i + 1 < serviceHeaders.length ? serviceHeaders[i + 1]!.index : block.length;
            const seg = block.slice(segStart, segEnd);
            const names =
                service === 'deluge'
                    ? DELUGE_ENDPOINTS.map(e => e.name)
                    : [...seg.matchAll(/name:\s*'([^']+)'/g)].map(m => m[1]!);

            const nonTitle = new Set(NON_TITLE_ENDPOINTS[service]);
            for (const endpoint of names) {
                if (nonTitle.has(endpoint)) continue;
                // Seed a fresh scrubber with CanaryProbeTitle so free-text endpoints (health, logs, errors) transform too.
                const scrubber = createTitleScrubber();
                scrubber.scrub('radarr', 'movie', [{ id: 9999, tmdbId: 9999, title: 'CanaryProbeTitle' }]);

                // Probe with synthetic title-bearing payloads covering all endpoint envelope shapes.
                const probeItem = {
                    id: 1,
                    Id: '1',
                    Type: 'Movie',
                    title: 'CanaryProbeTitle',
                    Name: 'CanaryProbeTitle',
                    artistName: 'CanaryProbeTitle',
                    name: 'CanaryProbeTitle',
                    sourceTitle: 'CanaryProbeTitle',
                    sceneName: 'CanaryProbeTitle',
                    NZBName: 'CanaryProbeTitle',
                    message: 'Added "CanaryProbeTitle" to collection',
                    error_message: 'Failed for CanaryProbeTitle',
                    NowPlayingItem: { Id: '1', Type: 'Movie', Name: 'CanaryProbeTitle' },
                    media: { id: 1, mediaType: 'movie', externalServiceSlug: 'canary-probe-title' },
                    mediaData: { title: 'CanaryProbeTitle', mediaType: 'movie' }
                };
                const probeArr = [probeItem];
                const probeObj = {
                    records: probeArr,
                    data: probeArr,
                    Items: probeArr,
                    items: probeArr,
                    results: probeArr,
                    books: probeArr,
                    releases: probeArr,
                    warnings: [{ text: 'Import Canary.Probe.Title.1080p.nzb failed' }],
                    queue: { slots: [{ filename: 'CanaryProbeTitle' }] },
                    MediaContainer: { Metadata: [{ ratingKey: '1', title: 'CanaryProbeTitle' }] },
                    complete: { t1: { id: 't1', title: 'CanaryProbeTitle' } },
                    status: { complete: { t1: { id: 't1', title: 'CanaryProbeTitle' } } },
                    arguments: { torrents: [{ id: 1, name: 'CanaryProbeTitle' }] },
                    result: { h1: { name: 'CanaryProbeTitle' } },
                    torrents: { h1: { name: 'CanaryProbeTitle' } },
                    title: 'CanaryProbeTitle',
                    artistName: 'CanaryProbeTitle',
                    Name: 'CanaryProbeTitle',
                    message: 'Added "CanaryProbeTitle" to collection',
                    error_message: 'Failed for CanaryProbeTitle',
                    NowPlayingItem: { Id: '1', Type: 'Movie', Name: 'CanaryProbeTitle' },
                    media: { id: 1, mediaType: 'movie', externalServiceSlug: 'canary-probe-title' },
                    path: '/media/private-root',
                    unmappedFolders: [{ name: 'CanaryProbeTitle', path: '/media/private-root/CanaryProbeTitle', relativePath: 'CanaryProbeTitle' }]
                };
                const outArr = JSON.stringify(scrubber.scrub(service, endpoint, probeArr));
                const outObj = JSON.stringify(scrubber.scrub(service, endpoint, probeObj));
                const changed = outArr !== JSON.stringify(probeArr) || outObj !== JSON.stringify(probeObj);
                if (!changed) uncovered.push(`${service}/${endpoint}`);
            }

            // Also audit committed fixtures listed in NON_TITLE_ENDPOINTS for known title/path keys.
            const suspiciousNonTitleKeys = new Set([
                'sourcePath',
                'destinationPath',
                'seriesTitle',
                'artistName',
                'albumTitle',
                'NowPlayingItem',
                'FullNowPlayingItem',
                'alternativeTitles'
            ]);
            const findSuspiciousKey = (node: unknown): string | undefined => {
                if (Array.isArray(node)) {
                    for (const item of node) {
                        const hit = findSuspiciousKey(item);
                        if (hit !== undefined) return hit;
                    }
                } else if (node !== null && typeof node === 'object') {
                    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
                        if (suspiciousNonTitleKeys.has(k) && v !== null && v !== undefined && v !== '') return k;
                        const hit = findSuspiciousKey(v);
                        if (hit !== undefined) return hit;
                    }
                }
                return undefined;
            };
            for (const endpoint of nonTitle) {
                const fixturePath = join(ROOT, 'test', 'fixtures', service, `${endpoint}.json`);
                try {
                    const parsed: unknown = JSON.parse(readFileSync(fixturePath, 'utf8'));
                    const badKey = findSuspiciousKey(parsed);
                    if (badKey !== undefined) uncovered.push(`NON_TITLE_ENDPOINTS:${service}/${endpoint}:${badKey}`);
                } catch {
                    // Fixture not committed on disk; skip.
                }
            }
        }
        expect(uncovered).toEqual([]);
    });

    it('scrubs all Round 2 edge cases without breaking adapter contracts or performance', () => {
        // 1. Bazarr series-one alternativeTitles
        const bazarrOut = scrubCapturedTitles('bazarr', 'series-one', {
            data: [{ sonarrSeriesId: 305, title: 'Sample Series One', alternativeTitles: ['Sample Alt One'], path: '/storage/tv/Sample Series One' }]
        }) as { data: Array<{ title: string; alternativeTitles: string[] }> };
        expect(bazarrOut.data[0]?.title).toBe('Title 1');
        expect(bazarrOut.data[0]?.alternativeTitles).toEqual(['Title 1 Alternate 1']);
        expect(scrubCapturedTitles('bazarr', 'series-one', bazarrOut)).toEqual(bazarrOut);

        // 2. Shelfmark percent-encoded magnet dn= (no leftover tokens after %20)
        const smScrubber = createTitleScrubber();
        const smHist = smScrubber.scrub('shelfmark', 'activity-history', [
            {
                id: 'download:magnet:?xt=urn:btih:abc&dn=Example%20Cobalt%20Horizon',
                item_key: 'download:magnet:?xt=urn:btih:abc&dn=Example%20Cobalt%20Horizon',
                source_id: 'magnet:?xt=urn:btih:abc&dn=Example%20Cobalt%20Horizon',
                snapshot: {
                    download: {
                        id: 'magnet:?xt=urn:btih:abc&dn=Example%20Cobalt%20Horizon',
                        title: 'Example Cobalt Horizon'
                    }
                }
            }
        ]) as Array<{ id: string; item_key: string; source_id: string; snapshot: { download: { id: string; title: string } } }>;
        expect(JSON.stringify(smHist)).not.toContain('Cobalt');
        expect(JSON.stringify(smHist)).not.toContain('Horizon');
        expect(smHist[0]?.source_id).toBe('magnet:?xt=urn:btih:abc&dn=Title.1');
        expect(smHist[0]?.snapshot.download.id).toBe('magnet:?xt=urn:btih:abc&dn=Title.1');
        expect(smHist[0]?.snapshot.download.title).toBe('Title 1');

        // 3. Seerr movie-detail / tv-detail watchProviders[].link & collection.name
        const seerrDetail = scrubCapturedTitles('seerr', 'movie-detail', {
            id: 13,
            title: 'Sample Watch Film',
            collection: { id: 99, name: 'Sample Watch Film Collection', overview: 'Desc', posterPath: '/a.jpg' },
            watchProviders: [{ iso_3166_1: 'US', link: 'https://www.themoviedb.org/movie/13-sample-watch-film/watch?locale=US' }]
        }) as { collection: { name: string }; watchProviders: Array<{ link: string }> };
        expect(seerrDetail.collection.name).toBe('Collection 1');
        expect(seerrDetail.watchProviders[0]?.link).toBe('https://www.themoviedb.org/movie/13-title-1/watch?locale=US');

        // 4. Lidarr command + history JSON diff/statusMessages + links[].name
        const lidarrScrubber = createTitleScrubber();
        const lidarrArtist = lidarrScrubber.scrub('lidarr', 'artist', [
            { id: 10, artistName: 'Sample Artist Neon', links: [{ url: 'https://sampleartistneon.example.test', name: 'sampleartistneon' }] }
        ]) as Array<{ links: Array<{ name: string; url: string }> }>;
        expect(lidarrArtist[0]?.links[0]?.name).toBe('link-1');
        const lidarrCmd = lidarrScrubber.scrub('lidarr', 'command', [
            { name: 'MoveArtist', message: 'Updating info for Sample Artist Neon', body: { artistId: 10, sourcePath: '/music/Sample Artist Neon', destinationPath: '/music/Sample Artist Neon' } }
        ]) as Array<{ message: string; body: { sourcePath: string; destinationPath: string } }>;
        expect(lidarrCmd[0]?.message).toBe('Updating info for Artist 1');
        expect(lidarrCmd[0]?.body.sourcePath).toBe('/media/music/Artist 1');
        expect(lidarrScrubber.scrub('lidarr', 'command', lidarrCmd)).toEqual(lidarrCmd);

        const lidarrHist = lidarrScrubber.scrub('lidarr', 'history', {
            records: [
                {
                    id: 1,
                    artistId: 10,
                    albumId: 20,
                    sourceTitle: 'Sample.Artist.Neon.Album.FLAC',
                    data: {
                        diff: JSON.stringify([{ field: 'Title', oldValue: 'Sample Track Blue', newValue: 'Sample Track Green' }]),
                        statusMessages: JSON.stringify([{ title: '01 - Sample Track Blue.flac', messages: ['Failed on 01 - Sample Track Blue.flac'] }])
                    }
                }
            ]
        });
        expect(JSON.stringify(lidarrHist)).not.toContain('Sample Track');
        expect(lidarrScrubber.scrub('lidarr', 'history', lidarrHist)).toEqual(lidarrHist);

        // 5. Plex search season/album/track + pre-anonymised grandparentTitle
        const plexSearch = scrubCapturedTitles('plex', 'search', {
            MediaContainer: {
                Metadata: [
                    { ratingKey: '10', type: 'season', index: 2, title: 'Season 2', parentRatingKey: '1', parentTitle: 'Sample Show Plex' },
                    { ratingKey: '20', type: 'album', title: 'Sample Album Plex', parentRatingKey: '2', parentTitle: 'Sample Artist Plex' },
                    {
                        ratingKey: '30',
                        type: 'track',
                        title: 'Sample Track Plex',
                        parentRatingKey: '20',
                        parentTitle: 'Sample Album Plex',
                        grandparentRatingKey: '2',
                        grandparentTitle: 'Sample Artist Plex',
                        Media: [{ Part: [{ file: '/music/Sample Artist Plex/Sample Album Plex/01.flac' }] }]
                    }
                ]
            }
        }) as { MediaContainer: { Metadata: Array<Record<string, unknown>> } };
        expect(JSON.stringify(plexSearch)).not.toContain('Sample');
        expect(plexSearch.MediaContainer.Metadata[0]?.parentTitle).toBe('Title 1');
        expect(plexSearch.MediaContainer.Metadata[1]?.title).toBe('Album 1');
        expect(plexSearch.MediaContainer.Metadata[1]?.parentTitle).toBe('Artist 1');
        expect(plexSearch.MediaContainer.Metadata[2]?.title).toBe('Track 1');
        expect(plexSearch.MediaContainer.Metadata[2]?.parentTitle).toBe('Album 1');
        expect(plexSearch.MediaContainer.Metadata[2]?.grandparentTitle).toBe('Artist 1');
        const trackFile = ((plexSearch.MediaContainer.Metadata[2]?.Media as Array<{ Part: Array<{ file: string }> }>)[0]?.Part[0]?.file) ?? '';
        expect(trackFile).toBe('/library/music/Artist 1/Album 1/01 - Track 1.flac');

        const plexHist = scrubCapturedTitles('plex', 'history', {
            MediaContainer: { Metadata: [{ ratingKey: '99', type: 'episode', title: 'Fixture Episode 1', grandparentTitle: 'Secret Series' }] }
        });
        expect(JSON.stringify(plexHist)).not.toContain('Secret Series');

        // 6. Jellyfin/Emby sessions FullNowPlayingItem, NowViewingItem, NowPlayingQueueFullItems
        const jfSessions = scrubCapturedTitles('jellyfin', 'sessions', [
            {
                Id: 'sess-1',
                FullNowPlayingItem: { Id: 'i1', Type: 'Episode', SeriesId: 's1', SeriesName: 'Secret Show', Name: 'Secret Ep', Path: '/media/Secret Show/S01E01.mkv' },
                NowViewingItem: { Id: 'i2', Type: 'Movie', Name: 'Secret Movie', Path: '/media/Secret Movie.mkv' },
                NowPlayingQueueFullItems: [{ Id: 'i3', Type: 'Movie', Name: 'Secret Queued Movie', Path: '/media/Secret Queued.mkv' }]
            }
        ]);
        expect(JSON.stringify(jfSessions)).not.toContain('Secret');

        // 7. Maintainerr structured verb preservation & Sonarr health safety with operational episode/title names + dotted/short free text
        const diagScrubber = createTitleScrubber();
        const diagBatch = diagScrubber.scrubBatch([
            {
                service: 'sonarr',
                endpoint: 'series',
                body: [
                    { id: 1, tvdbId: 100, title: 'Cobalt Horizon' },
                    { id: 2, tvdbId: 200, title: 'Removed' }
                ]
            },
            {
                service: 'radarr',
                endpoint: 'movie',
                body: [{ id: 1, tmdbId: 300, title: 'It', year: 2017 }]
            },
            {
                service: 'sonarr',
                endpoint: 'episode',
                body: [
                    { id: 10, seriesId: 1, seasonNumber: 1, episodeNumber: 1, title: 'Removed' },
                    { id: 11, seriesId: 1, seasonNumber: 1, episodeNumber: 2, title: 'Unavailable' }
                ]
            },
            {
                service: 'maintainerr',
                endpoint: 'collection-logs',
                body: {
                    items: [
                        { id: 1, message: 'Removed "Removed" from collection' },
                        { id: 2, message: 'Added "Cobalt Horizon (2024)" to collection' }
                    ]
                }
            },
            {
                service: 'sonarr',
                endpoint: 'health',
                body: [
                    { message: 'Download client qBittorrent is unavailable' },
                    { message: 'Unable to import Cobalt.Horizon.S01E02.mkv' },
                    { message: 'It (2017) is missing; download it now' }
                ]
            },
            {
                service: 'sonarr',
                endpoint: 'queue',
                body: {
                    records: [
                        {
                            id: 1,
                            seriesId: 1,
                            title: 'Cobalt.Horizon.Pack.1080p',
                            statusMessages: [
                                { title: 'Cobalt.Horizon.Pack.1080p', messages: ['Same as row title'] },
                                { title: 'FirstPart.mkv', messages: ['Failed FirstPart.mkv'] },
                                { title: 'SecondPart.mkv', messages: ['Failed SecondPart.mkv'] }
                            ]
                        }
                    ]
                }
            },
            {
                service: 'sabnzbd',
                endpoint: 'warnings',
                body: { warnings: [{ text: 'Unpack failed for Cobalt.Horizon.rar' }] }
            }
        ]);
        const mLogs = diagBatch[3] as { items: Array<{ message: string }> };
        expect(mLogs.items[0]?.message).toBe('Removed "Title 2" from collection');
        expect(mLogs.items[1]?.message).toBe('Added "Title 1" to collection');

        const sHealth = diagBatch[4] as Array<{ message: string }>;
        expect(sHealth[0]?.message).toBe('Download client qBittorrent is unavailable');
        expect(sHealth[1]?.message).not.toContain('Cobalt');
        expect(sHealth[1]?.message).toContain('Title.1.S01E02.mkv');
        expect(sHealth[2]?.message).toBe('Title 3 (2017) is missing; download it now');

        const sQueue = diagBatch[5] as { records: Array<{ title: string; statusMessages: Array<{ title: string; messages: string[] }> }> };
        const sms = sQueue.records[0]!.statusMessages;
        expect(sms[0]?.title).toBe(sQueue.records[0]?.title);
        expect(sms[1]?.title).not.toBe(sms[2]?.title);
        expect(sms[1]?.messages[0]).not.toContain('FirstPart');
        expect(sms[2]?.messages[0]).not.toContain('SecondPart');

        const sabWarn = diagBatch[6] as { warnings: Array<{ text: string }> };
        expect(sabWarn.warnings[0]?.text).not.toContain('Cobalt');

        // 8. Cross-row strong ID unification in scrubBatch
        const unified = createTitleScrubber().scrubBatch([
            {
                service: 'radarr',
                endpoint: 'movie',
                body: [
                    { id: 1, title: 'Alpha Name' },
                    { tmdbId: 2, title: 'Beta Name' },
                    { id: 1, tmdbId: 2, title: 'Gamma Name' }
                ]
            }
        ])[0] as Array<{ title: string }>;
        expect(unified.map(r => r.title)).toEqual(['Title 1', 'Title 1', 'Title 1']);

        // 9. S003E106-E107 file numbering preservation
        const jfHighNum = scrubCapturedTitles('jellyfin', 'episode-metadata', {
            Items: [
                {
                    Id: 'ep-106',
                    Type: 'Episode',
                    SeriesId: 's-106',
                    SeriesName: 'Sample Long Anime',
                    Name: 'Ep Name',
                    ParentIndexNumber: 2,
                    IndexNumber: 5,
                    Path: '/media/tv/Sample Long Anime/Season 003/Sample Long Anime - S003E106-E107.mkv'
                }
            ]
        }) as { Items: Array<{ Path: string }> };
        expect(parseFileNumbering(jfHighNum.Items[0]!.Path)).toEqual({ season: 3, episode: 106, episodeEnd: 107 });

        // 10. Whisparr own namespace + episodefile S2011E01 idempotency + secondary fields + 12 root folders idempotency
        const multiScrubber = createTitleScrubber();
        const sonarrRow = multiScrubber.scrub('sonarr', 'series', [{ id: 2, title: 'Sonarr Series Two' }]) as Array<{ title: string }>;
        const whisparrRow = multiScrubber.scrub('whisparr', 'series', [{ id: 2, title: 'Whisparr Site Two' }]) as Array<{ title: string }>;
        expect(sonarrRow[0]?.title).not.toBe(whisparrRow[0]?.title);

        const whisparrSiteAnon = scrubCapturedTitles('whisparr', 'series', [
            { id: 1, title: 'Site 1', originalTitle: 'Secret Original Site', alternateTitles: [{ title: 'Secret Alt Site' }] }
        ]);
        expect(JSON.stringify(whisparrSiteAnon)).not.toContain('Secret');

        const whisparrEpFile = scrubCapturedTitles('whisparr', 'episodefile', [
            { id: 1, seriesId: 2, seasonNumber: 2011, sceneName: 'Secret.Site.S2011E01.1080p', path: '/media/whisparr/Secret Site/Season 2011/Secret.Site.S2011E01.mkv' }
        ]);
        expect(JSON.stringify(whisparrEpFile)).not.toContain('Secret');
        expect(scrubCapturedTitles('whisparr', 'episodefile', whisparrEpFile)).toEqual(whisparrEpFile);

        // 11. 12 root folders stay strictly idempotent past -10
        const twelveRoots = Array.from({ length: 12 }, (_, idx) => ({ id: idx + 1, path: `/mnt/disk${idx + 1}/movies` }));
        const rootsOnce = createTitleScrubber().scrubBatch([{ service: 'radarr', endpoint: 'rootfolder', body: twelveRoots }])[0] as Array<{ path: string }>;
        expect(rootsOnce.map(r => r.path)).toEqual([
            '/media/movies',
            ...Array.from({ length: 11 }, (_, idx) => `/media/movies-${idx + 2}`)
        ]);
        const rootsTwice = createTitleScrubber().scrubBatch([{ service: 'radarr', endpoint: 'rootfolder', body: rootsOnce }])[0];
        expect(rootsTwice).toEqual(rootsOnce);

        // 12. qBittorrent / Grimmory secondary fields & Radarr remoteMovie.sortTitle & distinct unlinked webhooks
        const qbit = scrubCapturedTitles('qbittorrent', 'torrents-info', [
            { name: 'Release.Name.1.1080p.WEB-DL.x264-GROUP', content_path: '/home/user/Secret Movie' }
        ]);
        expect(JSON.stringify(qbit)).not.toContain('Secret Movie');

        const grim = scrubCapturedTitles('grimmory', 'book', {
            id: 1,
            title: 'Example Book 1',
            fileName: 'Secret Book.epub',
            authors: ['Secret Author']
        });
        expect(JSON.stringify(grim)).not.toContain('Secret');

        const whScrubber = createTitleScrubber();
        const wh1 = whScrubber.scrubWebhook('radarr', {
            eventType: 'Grab',
            downloadId: 'AAA1',
            remoteMovie: { tmdbId: 50, title: 'Secret Remote', sortTitle: 'secret remote' },
            release: { releaseTitle: 'Release.Name.1080p.WEB-DL.x264-GROUP' }
        }) as { remoteMovie: { sortTitle: string }; release: { releaseTitle: string } };
        expect(wh1.remoteMovie.sortTitle).toBe('title 1');

        const unlinked1 = whScrubber.scrubWebhook('lidarr', { eventType: 'Grab', downloadId: 'DL1', release: { releaseTitle: 'Release.Name.1080p.WEB-DL.x264-GROUP' } }) as { release: { releaseTitle: string } };
        const unlinked2 = whScrubber.scrubWebhook('lidarr', { eventType: 'DownloadFailure', downloadId: 'DL2', release: { releaseTitle: 'Release.Name.1080p.WEB-DL.x264-GROUP' } }) as { release: { releaseTitle: string } };
        expect(unlinked1.release.releaseTitle).not.toBe(unlinked2.release.releaseTitle);
    });

    it('scrubs all Round 3 edge cases: unseeded health paths, punctuation/accents/articles, streams/chapters/extras, shared downloadId, distinct roots, and always-on self-denylist', () => {
        // 1. Unseeded path in health + `&`, `,`, decomposed accents, article-dropped, and separator-free compact in free text.
        const s = createTitleScrubber();
        const batch = s.scrubBatch([
            {
                service: 'sonarr',
                endpoint: 'series',
                body: [
                    { id: 1, tvdbId: 100, title: 'Law & Order' },
                    { id: 2, tvdbId: 200, title: 'Crazy, Stupid, Love' },
                    { id: 3, tvdbId: 300, title: 'Amélie Cobalt' },
                    { id: 4, tvdbId: 400, title: 'The Lord of the Rings' },
                    { id: 5, tvdbId: 500, title: 'Cobalt Horizon' }
                ]
            },
            {
                service: 'lidarr',
                endpoint: 'artist',
                body: [{ id: 1, artistName: 'Simon & Garfunkel' }]
            },
            {
                service: 'sonarr',
                endpoint: 'health',
                body: [
                    { message: 'Unable to import /media/tv/Example Unseeded Show/Example Unseeded Show.mkv' },
                    { message: 'Series Law & Order (tvdbid 100) was removed from TheTVDB' },
                    { message: 'Series Crazy, Stupid, Love was removed' },
                    { message: 'Missing Ame\u0301lie Cobalt files' },
                    { message: 'Failed Lord.of.the.Rings.2024.1080p' },
                    { message: 'Folder CobaltHorizon is missing and clean cobalthorizon failed' }
                ]
            },
            {
                service: 'lidarr',
                endpoint: 'command',
                body: [
                    {
                        name: 'MoveArtist',
                        message: 'Updating info for Simon & Garfunkel',
                        body: { artistId: 1, sourcePath: '/old-music/Simon & Garfunkel', destinationPath: '/new-music/Simon & Garfunkel' }
                    }
                ]
            }
        ]);
        const healthOut = batch[2] as Array<{ message: string }>;
        expect(JSON.stringify(healthOut)).not.toContain('Example Unseeded Show');
        expect(healthOut[1]?.message).toBe('Series Title 1 (tvdbid 100) was removed from TheTVDB');
        expect(healthOut[2]?.message).toBe('Series Title 2 was removed');
        expect(healthOut[3]?.message).toBe('Missing Title 3 files');
        expect(healthOut[4]?.message).not.toContain('Lord');
        expect(healthOut[5]?.message).toBe('Folder Title 5 is missing and clean Title 5 failed');

        const cmdOut = batch[3] as Array<{ message: string; body: { sourcePath: string; destinationPath: string } }>;
        expect(cmdOut[0]?.message).toBe('Updating info for Artist 1');
        expect(cmdOut[0]?.body.sourcePath).not.toBe(cmdOut[0]?.body.destinationPath);
        expect(cmdOut[0]?.body.sourcePath).toBe('/media/music/Artist 1');
        expect(cmdOut[0]?.body.destinationPath).toBe('/media/music-2/Artist 1');

        // 2. Always-on self-denylist detects any surviving multi-word title without external file.
        const observed = s.buildObservedTitleDenylist();
        expect(findDenylistedTitles(JSON.stringify(batch), observed)).toEqual([]);
        expect(findDenylistedTitles('{"oops":"Cobalt Horizon"}', observed).length).toBeGreaterThan(0);

        // 3. Plex editionTitle, Stream, Chapter, Extras + synthesisePlexFilePaths range & .flac preservation.
        const plexPre = synthesisePlexFilePaths({
            MediaContainer: {
                Metadata: [
                    {
                        ratingKey: '1',
                        type: 'episode',
                        parentIndex: 1,
                        index: 1,
                        Media: [{ Part: [{ file: '/tv/Show/Season 03/Show - S03E04-E06.mkv' }] }]
                    },
                    {
                        ratingKey: '2',
                        type: 'track',
                        Media: [{ Part: [{ file: '/music/Artist/Album/01.flac' }] }]
                    }
                ]
            }
        }) as { MediaContainer: { Metadata: Array<{ Media: Array<{ Part: Array<{ file: string }> }> }> } };
        expect(plexPre.MediaContainer.Metadata[0]?.Media[0]?.Part[0]?.file).toContain('S03E04-E06');
        expect(plexPre.MediaContainer.Metadata[1]?.Media[0]?.Part[0]?.file).toMatch(/\.flac$/);

        const plexDetail = scrubCapturedTitles('plex', 'metadata-detail', {
            MediaContainer: {
                Metadata: [
                    {
                        ratingKey: '10',
                        type: 'movie',
                        title: 'Example Cobalt Horizon',
                        editionTitle: 'Example Cobalt Horizon Cut',
                        Chapter: [{ tag: 'Example Cobalt Horizon Opening' }],
                        Extras: { Metadata: [{ ratingKey: '11', type: 'clip', title: 'Example Cobalt Horizon Behind Scenes' }] },
                        Media: [
                            {
                                Part: [
                                    {
                                        file: '/movies/Example Cobalt Horizon.mkv',
                                        Stream: [
                                            {
                                                title: 'Cobalt.Movie.2019.1080p.BluRay.x264-GRP',
                                                extendedDisplayTitle: 'Cobalt.Movie.2019.1080p.BluRay.x264-GRP (HEVC)'
                                            }
                                        ]
                                    }
                                ]
                            }
                        ]
                    }
                ]
            }
        });
        expect(JSON.stringify(plexDetail)).not.toContain('Cobalt');

        // 4. Jellyfin MediaStreams Title/DisplayTitle, Chapters, Tags, ArtistItems, Season 003 folder, Season 03/Episode 4 worded numbering.
        const jfOut = scrubCapturedTitles('jellyfin', 'episode-metadata', {
            Items: [
                {
                    Id: 'ep-worded',
                    Type: 'Episode',
                    SeriesId: 's-1',
                    SeriesName: 'Sample Worded Show',
                    Name: 'Metadata Name',
                    ParentIndexNumber: 2,
                    IndexNumber: 5,
                    Path: '/media/tv/Sample Worded Show/Season 03/Episode 4.mkv',
                    Tags: ['secret tag'],
                    Chapters: [{ Name: 'Secret Chapter' }],
                    ArtistItems: [{ Name: 'Secret Artist' }],
                    MediaStreams: [{ Title: 'Cobalt.Movie.2019.1080p.BluRay.x264-GRP', DisplayTitle: 'Cobalt.Movie.2019.1080p.BluRay.x264-GRP' }]
                },
                {
                    Id: 'ep-3digit',
                    Type: 'Episode',
                    SeriesId: 's-1',
                    SeriesName: 'Sample Worded Show',
                    Name: 'Ep 106',
                    ParentIndexNumber: 2,
                    IndexNumber: 5,
                    Path: '/media/tv/Sample Worded Show/Season 003/Sample Worded Show - S003E106-E107.mkv'
                }
            ]
        }) as { Items: Array<{ Path: string }> };
        expect(JSON.stringify(jfOut)).not.toContain('Secret');
        expect(JSON.stringify(jfOut)).not.toContain('Cobalt');
        expect(parseFileNumbering(jfOut.Items[0]!.Path)).toEqual({ season: 3, episode: 4 });
        expect(jfOut.Items[1]!.Path).toContain('/Season 003/');

        // 5. Distinct roots when one already equals `/media/movies`.
        const roots = createTitleScrubber().scrubBatch([
            { service: 'radarr', endpoint: 'rootfolder', body: [{ id: 1, path: '/media/movies' }, { id: 2, path: '/media/other' }] }
        ])[0] as Array<{ path: string }>;
        expect(roots.map(r => r.path)).toEqual(['/media/movies', '/media/movies-2']);

        // 6. Shared webhook downloadId + Lidarr webhook disambiguation + non-array JSON in Lidarr history.
        const whs = createTitleScrubber();
        const grab = whs.scrubWebhook('radarr', {
            eventType: 'Grab',
            downloadId: 'SHARED-HASH-1',
            movie: { id: 10, tmdbId: 100, title: 'Example Cobalt Horizon' },
            release: { releaseTitle: 'Example.Cobalt.Horizon.1080p' }
        }) as { release: { releaseTitle: string } };
        const followUp = whs.scrubWebhook('radarr', {
            eventType: 'DownloadFailure',
            downloadId: 'SHARED-HASH-1',
            release: { releaseTitle: 'Release.Name.1080p.WEB-DL.x264-GROUP' }
        }) as { release: { releaseTitle: string } };
        expect(followUp.release.releaseTitle).toBe(grab.release.releaseTitle);

        const lidarrWh = whs.scrubWebhook('lidarr', {
            eventType: 'AlbumDownload',
            artist: { id: 1, name: 'Example Artist', disambiguation: 'Example Cobalt Horizon' },
            album: { id: 2, title: 'Example Album', disambiguation: 'Example Cobalt Horizon' }
        });
        expect(JSON.stringify(lidarrWh)).not.toContain('Cobalt');

        const lidarrObjDiff = scrubCapturedTitles('lidarr', 'history', {
            records: [
                {
                    id: 1,
                    artistId: 1,
                    albumId: 2,
                    sourceTitle: 'Sample.Album.FLAC',
                    data: {
                        diff: JSON.stringify({ field: 'Title', oldValue: 'Secret Track A', newValue: 'Secret Track B' }),
                        statusMessages: JSON.stringify({ title: 'Secret Track A.flac', messages: ['Failed Secret Track A.flac'] })
                    }
                }
            ]
        });
        expect(JSON.stringify(lidarrObjDiff)).not.toContain('Secret Track');

        // 7. Shelfmark magnet raw space + tracker URL + Seerr nested watchProviders.results + Bazarr movies-wanted path/alt + Grimmory object author.
        const smRawSpace = scrubCapturedTitles('shelfmark', 'activity-history', [
            {
                id: 'download:magnet:?xt=urn:btih:abc&dn=Example Cobalt Horizon&tr=udp%3a%2f%2ftracker.opentrackr.org%3a1337',
                source_id: 'magnet:?xt=urn:btih:abc&dn=Example Cobalt Horizon&tr=udp%3a%2f%2ftracker.opentrackr.org%3a1337',
                snapshot: { download: { id: 'magnet:?xt=urn:btih:abc&dn=Example Cobalt Horizon', title: 'Example Cobalt Horizon' } }
            }
        ]) as Array<{ source_id: string; snapshot: { download: { id: string; title: string } } }>;
        expect(JSON.stringify(smRawSpace)).not.toContain('Cobalt');
        expect(JSON.stringify(smRawSpace)).not.toContain('opentrackr');
        expect(smRawSpace[0]?.source_id).toContain('dn=Title.1');
        expect(smRawSpace[0]?.snapshot.download.title).toBe('Title 1');

        const seerrNestedWp = scrubCapturedTitles('seerr', 'movie-detail', {
            id: 13,
            title: 'Secret Nested Film',
            watchProviders: { results: { US: { link: 'https://www.themoviedb.org/movie/13-secret-nested-film/watch?locale=US' } } }
        });
        expect(JSON.stringify(seerrNestedWp)).not.toContain('secret-nested-film');

        const bazarrMov = scrubCapturedTitles('bazarr', 'movies-wanted', {
            data: [{ radarrId: 1, title: 'Secret Film', path: '/storage/movies/Secret Film (2024)', alternativeTitles: ['Secret Alt'] }]
        });
        expect(JSON.stringify(bazarrMov)).not.toContain('Secret');

        const grimObjAuthor = scrubCapturedTitles('grimmory', 'book', {
            id: 1,
            title: 'Example Book 1',
            authors: [{ name: 'Secret Author' }]
        });
        expect(JSON.stringify(grimObjAuthor)).not.toContain('Secret Author');

        // 8. Round 4 regressions: unseeded paths with punctuation/parens/Unicode/Windows/directories,
        // no double-rewrite of Title.N.mkv, reverse-order distinct roots, unseeded stream titles,
        // and Plex synthesisePlexFilePaths Season 03/Episode 4 + extensionless filenames.
        const r4Batch = createTitleScrubber().scrubBatch([
            { service: 'radarr', endpoint: 'movie', body: [{ id: 1, tmdbId: 100, title: 'Example Cobalt Horizon', year: 2024 }] },
            {
                service: 'sonarr',
                endpoint: 'health',
                body: [
                    { message: 'Unable to import /media/tv/Example Cobalt & Horizon/Example Cobalt & Horizon.mkv' },
                    { message: 'Missing root folder: /mnt/storage/tv' },
                    { message: 'Import failed: /data/media/uhd/Example Cobalt Horizon (2024)/Example Cobalt Horizon (2024).mkv' },
                    { message: 'No files found in /data/usenet/complete/Example Cobalt Horizon (2024)' },
                    { message: 'Failed C:\\Media\\TV\\Law & Order\\Law & Order.mkv' },
                    { message: "Missing /data/movies/Ocean's Eleven (2001)/Ocean's Eleven (2001).mkv" }
                ]
            },
            {
                service: 'radarr',
                endpoint: 'rootfolder',
                body: [
                    { id: 1, path: '/srv/media/4k', unmappedFolders: [{ name: 'Secret Orphan Film (2020)', path: '/srv/media/4k/Secret Orphan Film (2020)' }] },
                    { id: 2, path: '/media/movies' }
                ]
            }
        ]);
        const r4Health = r4Batch[1] as Array<{ message: string }>;
        expect(r4Health[0]?.message).toBe('Unable to import /media/library/Title.2.mkv');
        expect(r4Health[1]?.message).toBe('Missing root folder: /media/library/path');
        expect(r4Health[2]?.message).not.toContain('/data/media/uhd');
        expect(r4Health[2]?.message).not.toContain('Title.Title.');
        expect(r4Health[3]?.message).toBe('No files found in /media/library/path');
        expect(r4Health[4]?.message).not.toContain('Law & Order');
        expect(r4Health[5]?.message).not.toContain("Ocean's Eleven");

        const r4Roots = r4Batch[2] as Array<{ path: string }>;
        expect(new Set(r4Roots.map(r => r.path)).size).toBe(2);
        expect(r4Roots.map(r => r.path)).toEqual(['/media/movies-2', '/media/movies']);

        // Unseeded plain-text stream titles scrubbed on Plex and Jellyfin.
        const plexUnseededStream = scrubCapturedTitles('plex', 'metadata-detail', {
            MediaContainer: {
                Metadata: [
                    {
                        ratingKey: '5',
                        type: 'movie',
                        title: 'Sample Film',
                        Media: [{ Part: [{ file: '/m/a.mkv', Stream: [{ title: 'Unseeded Secret Director Track', extendedDisplayTitle: 'Unseeded Secret Audio' }] }] }]
                    }
                ]
            }
        });
        expect(JSON.stringify(plexUnseededStream)).not.toContain('Unseeded Secret');

        const jfUnseededStream = scrubCapturedTitles('jellyfin', 'watch-target', {
            Id: '5',
            Type: 'Movie',
            Name: 'Sample Film',
            MediaStreams: [{ Type: 'Video', Title: 'Unseeded Secret Stream Title', DisplayTitle: 'Unseeded Secret Display' }]
        });
        expect(JSON.stringify(jfUnseededStream)).not.toContain('Unseeded Secret');

        // Plex synthesisePlexFilePaths preserves worded Season 03/Episode 4 and ignores non-extension `.Film`.
        const plexWorded = synthesisePlexFilePaths({
            MediaContainer: {
                Metadata: [
                    { ratingKey: '1', type: 'episode', parentIndex: 1, index: 1, Media: [{ Part: [{ file: '/tv/Show/Season 03/Episode 4.mkv' }] }] },
                    { ratingKey: '2', type: 'movie', Media: [{ Part: [{ file: '/data/Secret Film/Secret.Film' }] }] }
                ]
            }
        }) as { MediaContainer: { Metadata: Array<{ Media: Array<{ Part: Array<{ file: string }> }> }> } };
        expect(plexWorded.MediaContainer.Metadata[0]?.Media[0]?.Part[0]?.file).toContain('S03E04');
        expect(plexWorded.MediaContainer.Metadata[1]?.Media[0]?.Part[0]?.file).not.toContain('.Film');

        // 9. Round 5 regressions: unquoted directory tails, `/media/movies/Title Treatment/`, `.iso`,
        // unquoted apostrophe dir, `[tmdbid-N]` unmapped folder, trailing `/` roots, Bazarr code-less sceneName.
        const r5Batch = createTitleScrubber().scrubBatch([
            {
                service: 'sonarr',
                endpoint: 'health',
                body: [
                    { message: 'No files found in /media/downloads/Example Violet Orchard' },
                    { message: 'Unable to import /media/movies/Title Treatment/Title Treatment.mkv' },
                    { message: 'Missing series folder /tv/shows/The Marvelous Example' },
                    { message: 'Folder left at C:\\Media\\TV\\Oak & Cedar' },
                    { message: 'Unable to import /data/movies/Example Cobalt Horizon.iso' },
                    { message: "dir /data/media/Baker's Twelve (2004) gone" },
                    { message: 'Skipping orphan Secret Orphan Film until reviewed' }
                ]
            },
            {
                service: 'radarr',
                endpoint: 'rootfolder',
                body: [
                    {
                        id: 1,
                        path: '/media/other/',
                        unmappedFolders: [{ name: 'Secret Orphan Film (2020) [tmdbid-998846]', path: '/media/other/Secret Orphan Film (2020) [tmdbid-998846]' }]
                    },
                    { id: 2, path: '/media/movies/' }
                ]
            },
            {
                service: 'bazarr',
                endpoint: 'episodes-series',
                body: {
                    data: [
                        {
                            sonarrSeriesId: 10,
                            sonarrEpisodeId: 20,
                            season: 3,
                            episode: 4,
                            title: 'Ep Four',
                            sceneName: 'Sample.Show.1080p.WEB-DL',
                            path: '/media/tv/Sample Show/Season 03/Sample.Show.S03E04-E06.mkv'
                        }
                    ]
                }
            }
        ]);
        const r5Health = r5Batch[0] as Array<{ message: string }>;
        expect(r5Health[0]?.message).toBe('No files found in /media/library/path');
        expect(r5Health[1]?.message).toMatch(/^Unable to import \/media\/library\/Title\.\d+\.mkv$/);
        expect(r5Health[2]?.message).toBe('Missing series folder /media/library/path');
        expect(r5Health[3]?.message).toBe('Folder left at /media/library/path');
        expect(r5Health[4]?.message).toMatch(/^Unable to import \/media\/library\/Title\.\d+\.iso$/);
        expect(r5Health[5]?.message).toBe('dir /media/library/path gone');
        expect(r5Health[6]?.message).toBe('Skipping orphan Unmapped 1 until reviewed');

        const r5Roots = r5Batch[1] as Array<{ path: string }>;
        expect(r5Roots.map(r => r.path)).toEqual(['/media/movies-2', '/media/movies']);

        const r5Bazarr = r5Batch[2] as { data: Array<{ sceneName: string; path: string }> };
        expect(r5Bazarr.data[0]?.sceneName).toContain('S03E04-E06');
        expect(r5Bazarr.data[0]?.path).toContain('S03E04-E06');

        // 10. Round 6 regressions: anchored SAFE_SYNTHETIC_MEDIA_PATH, lowercase/multi-connector unquoted dir tails,
        // and extractEpisodeCodeFrom on last-match, worded, and 3x04 forms.
        const r6Health = scrubCapturedTitles('sonarr', 'health', [
            { message: 'Unable to import /media/movies/Title 2 Examples/Feature.mkv' },
            { message: 'No files found in /media/downloads/example violet orchard' },
            { message: 'No files found in /media/downloads/Sailors of the Horizon' },
            { message: 'Missing /tv/shows/The Beacon of the Peaks' },
            { message: 'Left /data/tv/Silver and the Lantern (2017) [tvdbid-123]' },
            { message: 'See /data/movies/Echoes of the Harbor and retry' }
        ]) as Array<{ message: string }>;
        expect(r6Health[0]?.message).toMatch(/^Unable to import \/media\/library\/Title\.\d+\.mkv$/);
        expect(r6Health[1]?.message).toBe('No files found in /media/library/path');
        expect(r6Health[2]?.message).toBe('No files found in /media/library/path');
        expect(r6Health[3]?.message).toBe('Missing /media/library/path');
        expect(r6Health[4]?.message).toBe('Left /media/library/path');
        expect(r6Health[5]?.message).toBe('See /media/library/path and retry');

        expect(extractEpisodeCodeFrom('S01E01 Collection/Example.S03E04-E06.mkv')).toBe('S03E04-E06');
        expect(extractEpisodeCodeFrom('Season 03/Episode 4.mkv')).toBe('S03E04');
        expect(extractEpisodeCodeFrom('Example 3x04.mkv')).toBe('S03E04');

        // 11. Round 7 regressions: lowercase `and`/`or` directory tails, SxxEyy-Ezz diagnostic idempotency,
        // basename-first episode extraction, shared downloadId homonyms, and disjoint external catalog IDs.
        const r7Scrubber = createTitleScrubber();
        const r7HealthInput = [
            { message: 'No files found in /media/downloads/example and violet orchard' },
            { message: 'No files found in /media/downloads/silver and the lantern (2017) [tvdbid-123]' },
            { message: 'Unable to import /data/Show.Name.S03E04-E06.mkv' }
        ];
        const r7Pass1 = r7Scrubber.scrub('sonarr', 'health', r7HealthInput) as Array<{ message: string }>;
        expect(r7Pass1[0]?.message).toBe('No files found in /media/library/path');
        expect(r7Pass1[1]?.message).toBe('No files found in /media/library/path');
        expect(r7Pass1[2]?.message).toBe('Unable to import /media/library/Title.1.S03E04-E06.mkv');
        expect(r7Scrubber.scrub('sonarr', 'health', r7Pass1)).toEqual(r7Pass1);
        expect(createTitleScrubber().scrub('sonarr', 'health', r7Pass1)).toEqual(r7Pass1);

        expect(extractEpisodeCodeFrom('S01E01 Collection/Example 3x04.mkv')).toBe('S03E04');
        expect(extractEpisodeCodeFrom('S01E01 Collection/Season 03/Episode 4.mkv')).toBe('S03E04');

        const homonymScrubber = createTitleScrubber();
        const w1 = homonymScrubber.scrubWebhook('radarr', {
            eventType: 'Grab',
            downloadId: 'download-1',
            movie: { id: 10, tmdbId: 1001, title: 'Shared Name' }
        }) as { movie: { title: string } };
        const w2 = homonymScrubber.scrubWebhook('radarr', {
            eventType: 'Grab',
            downloadId: 'download-1',
            movie: { id: 20, tmdbId: 2002, title: 'Shared Name' }
        }) as { movie: { title: string } };
        expect(w1.movie.title).toBe('Title 1');
        expect(w2.movie.title).toBe('Title 2');

        const disjointScrubber = createTitleScrubber();
        const tmdbOnly = disjointScrubber.scrub('radarr', 'movie', [
            { tmdbId: 5001, title: 'Duplicate Name' }
        ]) as Array<{ title: string }>;
        const imdbOnly = disjointScrubber.scrub('radarr', 'movie', [
            { imdbId: 'tt0009999', title: 'Duplicate Name' }
        ]) as Array<{ title: string }>;
        expect(tmdbOnly[0]?.title).toBe('Title 1');
        expect(imdbOnly[0]?.title).toBe('Title 2');
    });

    it('scrubs the entire committed fixture corpus quickly and idempotently', () => {
        const fixturesRoot = join(ROOT, 'test', 'fixtures');
        const entries: Array<{ service: ServiceId; endpoint: string; body: unknown }> = [];
        for (const dir of readdirSync(fixturesRoot, { withFileTypes: true })) {
            if (!dir.isDirectory() || dir.name === 'webhooks') continue;
            const service = dir.name as ServiceId;
            for (const file of readdirSync(join(fixturesRoot, service))) {
                if (!file.endsWith('.json')) continue;
                entries.push({
                    service,
                    endpoint: file.slice(0, -5),
                    body: JSON.parse(readFileSync(join(fixturesRoot, service, file), 'utf8')) as unknown
                });
            }
        }
        expect(entries.length).toBeGreaterThan(150);

        const t0 = performance.now();
        const scrubber = createTitleScrubber();
        const pass1 = scrubber.scrubBatch(entries);
        const elapsedMs = performance.now() - t0;
        expect(elapsedMs).toBeLessThan(3000);

        const pass2Same = scrubber.scrubBatch(pass1.map((body, i) => ({ ...entries[i]!, body })));
        const pass2Fresh = createTitleScrubber().scrubBatch(pass1.map((body, i) => ({ ...entries[i]!, body })));
        expect(pass2Same).toEqual(pass1);
        expect(pass2Fresh).toEqual(pass1);
    });
});
