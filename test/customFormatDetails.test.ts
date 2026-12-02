import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import type { BaseServiceConfig, KeyedServiceConfig } from '../src/config/schema.ts';
import { apiKeyHeader } from '../src/core/auth.ts';
import { ServiceHttp } from '../src/core/http.ts';
import { readArrHistory } from '../src/services/arrHistory.ts';
import { readArrProfileDiagnostics } from '../src/services/arrProfiles.ts';
import { LidarrAdapter } from '../src/services/lidarr.ts';
import { RadarrAdapter } from '../src/services/radarr.ts';
import { SonarrAdapter } from '../src/services/sonarr.ts';
import { WhisparrAdapter } from '../src/services/whisparr.ts';
import type { ServiceAdapter } from '../src/services/types.ts';
import { buildGetHistory, historyLine } from '../src/tools/getHistory.ts';
import { buildGetMediaDetails, registerGetMediaDetails, resolveMediaDetails } from '../src/tools/getMediaDetails.ts';
import { buildInstanceOptions, registerGetInstanceOptions } from '../src/tools/instanceOptions.ts';
import { LibraryLoader } from '../src/tools/library.ts';
import { serving } from './helpers/serve.ts';

const keyed = (port: number): KeyedServiceConfig => ({
    url: `http://192.0.2.10:${port}`,
    api_key: 'k',
    timeout_ms: 10_000,
    permissions: { safe_write: false, destructive: false }
});

const baseCfg: BaseServiceConfig = {
    url: 'http://192.0.2.10:7878',
    timeout_ms: 10_000,
    permissions: { safe_write: false, destructive: false }
};

const json = (body: unknown) =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

const unfenceOne = (value: string): string =>
    value.replace(/^<<untrusted:[^>]+>>/, '').replace(/<<\/>>$/, '');

const loadFixture = (rel: string): unknown =>
    JSON.parse(readFileSync(join(import.meta.dirname, '..', rel), 'utf8'));

describe('Issue #14: custom formats and scores in get_history', () => {
    it('maps matched customFormats (fenced), customFormatScore (including 0 and negative), and internal qualityInfo', async () => {
        const http = new ServiceHttp(
            'radarr',
            baseCfg,
            apiKeyHeader('X-Api-Key', 'secret'),
            (async () =>
                json({
                    records: [
                        {
                            id: 10,
                            eventType: 'movieFileDeleted',
                            date: '2026-09-01T12:00:00Z',
                            sourceTitle: 'Example.Movie.2024.1080p.Remux',
                            movieId: 42,
                            quality: { quality: { id: 30, name: 'Remux-1080p', source: 'bluray', resolution: 1080, modifier: 'remux' } },
                            customFormats: [{ id: 1, name: 'Remux' }, { id: 2, name: 'DTS-HD\u202eMA' }],
                            customFormatScore: -10000,
                            data: { reason: 'Upgrade' }
                        },
                        {
                            id: 11,
                            eventType: 'downloadFolderImported',
                            date: '2026-09-01T12:00:05Z',
                            sourceTitle: 'Example.Movie.2024.1080p.WEB-DL',
                            movieId: 42,
                            quality: { quality: { id: 3, name: 'WEBDL-1080p', source: 'webdl', resolution: 1080, modifier: 'none' } },
                            customFormats: [],
                            customFormatScore: 0
                        }
                    ],
                    totalRecords: 2
                })) as unknown as typeof fetch
        );

        const rows = (await readArrHistory(http, 'radarr', 'movie', {})).items;
        expect(rows).toHaveLength(2);
        expect(rows[0]).toMatchObject({
            id: '10',
            customFormatScore: -10000,
            qualityInfo: { id: 30, name: 'Remux-1080p', source: 'bluray', resolution: 1080, modifier: 'remux' }
        });
        expect(rows[0]?.customFormats).toEqual([
            '<<untrusted:radarr.customFormat>>Remux<</>>',
            '<<untrusted:radarr.customFormat>>DTS-HDMA<</>>'
        ]);
        expect(rows[1]?.customFormats).toEqual([]);
        expect(rows[1]?.customFormatScore).toBe(0);
    });

    it('exposes customFormats and customFormatScore at standard/full, drops them at minimal, and strips internal qualityInfo everywhere', async () => {
        const radarr = new RadarrAdapter(
            keyed(7878),
            serving({
                '/api/v3/history': {
                    records: [
                        {
                            id: 1,
                            eventType: 'downloadFolderImported',
                            date: '2026-09-01T12:00:00Z',
                            sourceTitle: 'Example.Movie.2024.1080p.WEB-DL',
                            movieId: 5,
                            quality: { quality: { id: 3, name: 'WEBDL-1080p', source: 'webdl', resolution: 1080, modifier: 'none' } },
                            customFormats: [{ id: 7, name: 'WEB Tier 01' }],
                            customFormatScore: 1700
                        }
                    ],
                    totalRecords: 1
                }
            })
        );

        for (const detail of ['standard', 'full'] as const) {
            const res = await buildGetHistory([radarr], { detail, limit: 10 });
            expect(res.items[0]?.customFormatScore).toBe(1700);
            expect(res.items[0]?.customFormats).toEqual(['<<untrusted:radarr.customFormat>>WEB Tier 01<</>>']);
            expect(res.items[0]).not.toHaveProperty('qualityInfo');
        }

        const minimal = await buildGetHistory([radarr], { detail: 'minimal', limit: 10 });
        expect(minimal.items[0]).not.toHaveProperty('customFormatScore');
        expect(minimal.items[0]).not.toHaveProperty('customFormats');
        expect(minimal.items[0]).not.toHaveProperty('qualityInfo');
    });

    it('formats custom format scores in historyLine when non-zero or formats matched, and stays quiet at 0 with no formats', () => {
        const scored = historyLine({
            service: 'sonarr',
            id: '1',
            at: '2026-09-01T12:00:00Z',
            event: 'imported',
            title: '<<untrusted:sonarr.sourceTitle>>Example.Show.S01E01<</>>',
            mediaId: '7',
            quality: 'WEBDL-1080p',
            customFormats: ['<<untrusted:sonarr.customFormat>>WEB Tier 01<</>>'],
            customFormatScore: 1700
        });
        expect(scored).toContain('CF score 1700 (<<untrusted:sonarr.customFormat>>WEB Tier 01<</>>)');

        const neutral = historyLine({
            service: 'sonarr',
            id: '2',
            at: '2026-09-01T12:00:00Z',
            event: 'imported',
            title: '<<untrusted:sonarr.sourceTitle>>Example.Show.S01E02<</>>',
            mediaId: '7',
            quality: 'WEBDL-1080p',
            customFormats: [],
            customFormatScore: 0
        });
        expect(neutral).not.toContain('CF score');
    });
});

describe('Issue #14: file custom formats and quality profile in get_media_details', () => {
    it('returns quality profile and movieFile custom formats via /api/v3/moviefile/{id} fallback on Radarr', async () => {
        const radarr = new RadarrAdapter(
            keyed(7878),
            serving({
                '/api/v3/movie/42': {
                    id: 42,
                    title: 'Example Movie',
                    year: 2024,
                    monitored: true,
                    hasFile: true,
                    tmdbId: 1001,
                    qualityProfileId: 4,
                    movieFile: {
                        id: 901,
                        size: 5_000_000_000,
                        quality: { quality: { name: 'Bluray-1080p' } },
                        mediaInfo: { audioLanguages: 'eng' }
                    }
                },
                '/api/v3/moviefile/901': {
                    id: 901,
                    size: 5_000_000_000,
                    quality: { quality: { name: 'Bluray-1080p' } },
                    mediaInfo: { audioLanguages: 'eng' },
                    customFormats: [{ id: 10, name: 'HD Bluray Tier 01' }],
                    customFormatScore: 1800
                },
                '/api/v3/qualityprofile': [{ id: 4, name: 'HD-1080p' }],
                '/api/v3/tag': []
            })
        );

        const raw = await buildGetMediaDetails([radarr], { service: 'radarr', id: '42', detail: 'standard', limit: 50 });
        expect(raw.qualityProfileId).toBe(4);
        expect(unfenceOne(raw.qualityProfile ?? '')).toBe('HD-1080p');
        expect(raw.customFormatScore).toBe(1800);
        expect(raw.customFormats).toEqual(['<<untrusted:radarr.customFormat>>HD Bluray Tier 01<</>>']);
    });

    it('uses embedded movieFile custom formats without a second call and degrades cleanly when /moviefile fails', async () => {
        let movieFileCalls = 0;
        const embedded = new RadarrAdapter(
            keyed(7878),
            (async (input: string | URL | Request) => {
                const url = new URL(input instanceof Request ? input.url : String(input));
                if (url.pathname.startsWith('/api/v3/moviefile/')) {
                    movieFileCalls += 1;
                    return new Response('{}', { status: 500 });
                }
                if (url.pathname === '/api/v3/movie/42') {
                    return json({
                        id: 42,
                        title: 'Example Movie',
                        monitored: true,
                        hasFile: true,
                        qualityProfileId: 4,
                        movieFile: {
                            id: 901,
                            size: 1_000,
                            quality: { quality: { name: 'WEBDL-1080p' } },
                            customFormats: [{ id: 1, name: 'AMZN' }],
                            customFormatScore: 250
                        }
                    });
                }
                if (url.pathname === '/api/v3/qualityprofile') return json([{ id: 4, name: 'WEB-1080p' }]);
                return json([]);
            }) as unknown as typeof fetch
        );

        const details = await buildGetMediaDetails([embedded], { service: 'radarr', id: '42', detail: 'standard', limit: 50 });
        expect(movieFileCalls).toBe(0);
        expect(details.customFormatScore).toBe(250);
        expect(details.customFormats).toEqual(['<<untrusted:radarr.customFormat>>AMZN<</>>']);

        // When embedded fields are absent and /moviefile returns 404, details still succeed.
        const fallbackFail = new RadarrAdapter(
            keyed(7878),
            serving({
                '/api/v3/movie/42': {
                    id: 42,
                    title: 'Example Movie',
                    monitored: true,
                    hasFile: true,
                    qualityProfileId: 4,
                    movieFile: { id: 901, size: 1_000, quality: { quality: { name: 'WEBDL-1080p' } } }
                },
                '/api/v3/qualityprofile': [{ id: 4, name: 'WEB-1080p' }],
                '/api/v3/tag': []
            })
        );
        const degraded = await buildGetMediaDetails([fallbackFail], { service: 'radarr', id: '42', detail: 'standard', limit: 50 });
        expect(degraded.qualityProfileId).toBe(4);
        expect(degraded).not.toHaveProperty('customFormatScore');

        // When only one custom format field is null/missing, fallback still runs and never clobbers embedded fields with null.
        const partialNull = new RadarrAdapter(
            keyed(7878),
            serving({
                '/api/v3/movie/42': {
                    id: 42,
                    title: 'Example Movie',
                    monitored: true,
                    hasFile: true,
                    qualityProfileId: 4,
                    movieFile: {
                        id: 902,
                        size: 2_000,
                        quality: { quality: { name: 'Bluray-1080p' } },
                        mediaInfo: { audioLanguages: 'eng' },
                        customFormats: [{ id: 1, name: 'AMZN' }],
                        customFormatScore: null
                    }
                },
                '/api/v3/moviefile/902': {
                    id: 902,
                    mediaInfo: null,
                    quality: null,
                    customFormats: [{ id: 1, name: 'AMZN' }],
                    customFormatScore: 300
                },
                '/api/v3/qualityprofile': [{ id: 4, name: 'WEB-1080p' }],
                '/api/v3/tag': []
            })
        );
        const merged = await buildGetMediaDetails([partialNull], { service: 'radarr', id: '42', detail: 'standard', limit: 50 });
        expect(merged.customFormatScore).toBe(300);
        expect(merged.quality).toBe('Bluray-1080p');
        expect(merged.audioLanguages).toBe('eng');
    });

    it('enriches merged movie details at detail: full with file custom formats and shows profile in recordLine on both forms', async () => {
        const radarr = new RadarrAdapter(
            keyed(7878),
            serving({
                '/api/v3/movie': [
                    {
                        id: 42,
                        title: 'Example Movie',
                        year: 2024,
                        monitored: true,
                        hasFile: true,
                        tmdbId: 1001,
                        qualityProfileId: 4,
                        movieFile: { id: 901, size: 5_000_000_000, quality: { quality: { name: 'Bluray-1080p' } } }
                    }
                ],
                '/api/v3/movie/42': {
                    id: 42,
                    title: 'Example Movie',
                    year: 2024,
                    monitored: true,
                    hasFile: true,
                    tmdbId: 1001,
                    qualityProfileId: 4,
                    movieFile: { id: 901, size: 5_000_000_000, quality: { quality: { name: 'Bluray-1080p' } } }
                },
                '/api/v3/moviefile/901': {
                    id: 901,
                    customFormats: [{ id: 2, name: 'HDR' }],
                    customFormatScore: 500,
                    mediaInfo: { audioLanguages: 'eng' }
                },
                '/api/v3/qualityprofile': [{ id: 4, name: 'HD-1080p' }],
                '/api/v3/tag': []
            })
        );

        const loader = new LibraryLoader([radarr], undefined);
        const merged = await resolveMediaDetails([radarr], loader, { query: 'Example Movie', detail: 'full', limit: 50 });
        expect(merged).toMatchObject({
            kind: 'movie',
            customFormatScore: 500,
            customFormats: ['<<untrusted:radarr.customFormat>>HDR<</>>'],
            audioLanguages: 'eng'
        });

        const server = new McpServer({ name: 'test', version: '0.0.0' });
        registerGetMediaDetails(server, [radarr], loader, undefined, undefined, false);
        const tool = (server as unknown as {
            _registeredTools: Record<string, { handler: (a: Record<string, unknown>, e: object) => Promise<{ content: { text: string }[] }> }>;
        })._registeredTools.get_media_details!;

        const rawOut = await tool.handler({ service: 'radarr', id: '42', detail: 'standard', limit: 50 }, {});
        expect(rawOut.content[0]?.text).toContain('profile: <<untrusted:radarr.name>>HD-1080p<</>> (4)');
        expect(rawOut.content[0]?.text).toContain('CF score 500');

        const mergedOut = await tool.handler({ query: 'Example Movie', detail: 'full', limit: 50 }, {});
        expect(mergedOut.content[0]?.text).toContain('profile: <<untrusted:radarr.name>>HD-1080p<</>> (4)');
        expect(mergedOut.content[0]?.text).toContain('CF score 500');
    });

    it('returns quality profile on series and episode custom formats/scores from Sonarr, Whisparr, and Lidarr', async () => {
        const sonarr = new SonarrAdapter(
            keyed(8989),
            serving({
                '/api/v3/series/7': { id: 7, title: 'Example Show', monitored: true, qualityProfileId: 2, tvdbId: 99 },
                '/api/v3/qualityprofile': [{ id: 2, name: 'WEB-1080p' }],
                '/api/v3/tag': [],
                '/api/v3/episode': [
                    { id: 101, seasonNumber: 1, episodeNumber: 1, title: 'Pilot', hasFile: true, monitored: true, episodeFileId: 501 },
                    { id: 102, seasonNumber: 1, episodeNumber: 2, title: 'Next', hasFile: false, monitored: true }
                ],
                '/api/v3/episodefile': [
                    {
                        id: 501,
                        seasonNumber: 1,
                        size: 2_000_000_000,
                        quality: { quality: { name: 'WEBDL-1080p' } },
                        customFormats: [{ id: 11, name: 'AMZN' }, { id: 12, name: 'WEB Tier 01' }],
                        customFormatScore: 1750,
                        mediaInfo: { audioLanguages: 'eng' }
                    }
                ]
            })
        );

        const details = await buildGetMediaDetails([sonarr], { service: 'sonarr', id: '7', detail: 'full', limit: 50 });
        expect(details.qualityProfileId).toBe(2);
        expect(unfenceOne(details.qualityProfile ?? '')).toBe('WEB-1080p');
        expect(details.episodes?.[0]).toMatchObject({
            episodeFileId: 501,
            quality: 'WEBDL-1080p',
            customFormatScore: 1750,
            customFormats: [
                '<<untrusted:sonarr.customFormat>>AMZN<</>>',
                '<<untrusted:sonarr.customFormat>>WEB Tier 01<</>>'
            ]
        });
        expect(details.episodes?.[1]).not.toHaveProperty('customFormatScore');

        const files = await sonarr.listEpisodeFiles('7');
        expect(files[0]).toMatchObject({
            id: 501,
            quality: 'WEBDL-1080p',
            customFormatScore: 1750,
            customFormats: [
                '<<untrusted:sonarr.customFormat>>AMZN<</>>',
                '<<untrusted:sonarr.customFormat>>WEB Tier 01<</>>'
            ]
        });

        const whisparr = new WhisparrAdapter(
            keyed(6969),
            serving({
                '/api/v3/series/3': { id: 3, title: 'Example Site', monitored: true, qualityProfileId: 5 },
                '/api/v3/qualityprofile': [{ id: 5, name: 'HD' }],
                '/api/v3/tag': [],
                '/api/v3/episode': [{ id: 201, seasonNumber: 2025, title: 'Scene 1', hasFile: true, monitored: true, episodeFileId: 801 }],
                '/api/v3/episodefile': [{ id: 801, seasonNumber: 2025, size: 100, quality: { quality: { name: 'WEBDL-720p' } }, customFormats: [], customFormatScore: 0 }]
            })
        );
        const wDetails = await buildGetMediaDetails([whisparr], { service: 'whisparr', id: '3', detail: 'full', limit: 50 });
        expect(wDetails.qualityProfileId).toBe(5);
        expect(unfenceOne(wDetails.qualityProfile ?? '')).toBe('HD');
        expect(wDetails.episodes?.[0]).toMatchObject({ quality: 'WEBDL-720p', customFormats: [], customFormatScore: 0 });

        const lidarr = new LidarrAdapter(
            keyed(8686),
            serving({
                '/api/v1/artist/4': {
                    id: 4,
                    artistName: 'Example Artist',
                    foreignArtistId: '00000000-0000-4000-8000-000000000004',
                    monitored: true,
                    qualityProfileId: 1
                },
                '/api/v1/qualityprofile': [{ id: 1, name: 'Lossless' }],
                '/api/v1/tag': []
            })
        );
        const lDetails = await buildGetMediaDetails([lidarr], { service: 'lidarr', id: '4', detail: 'standard', limit: 50 });
        expect(lDetails.qualityProfileId).toBe(1);
        expect(unfenceOne(lDetails.qualityProfile ?? '')).toBe('Lossless');
    });
});

describe('Issue #14: readArrProfileDiagnostics and get_instance_options full profile details', () => {
    it('preserves upgradeAllowed, cutoff, thresholds and ordered quality items on recorded Radarr and Sonarr fixtures', async () => {
        for (const [svc, fixturePath] of [
            ['radarr', 'test/fixtures/radarr/qualityprofile.json'],
            ['sonarr', 'test/fixtures/sonarr/qualityprofile.json'],
            ['lidarr', 'test/fixtures/lidarr/qualityprofile.json']
        ] as const) {
            const fixture = loadFixture(fixturePath);
            const apiRoot = svc === 'lidarr' ? '/api/v1' : '/api/v3';
            const http = new ServiceHttp(
                svc,
                baseCfg,
                apiKeyHeader('X-Api-Key', 'secret'),
                serving({
                    [`${apiRoot}/qualityprofile`]: fixture,
                    [`${apiRoot}/customformat`]: [],
                    [`${apiRoot}/language`]: []
                }),
                { apiRoot }
            );
            const diag = await readArrProfileDiagnostics(http);
            expect(diag.profiles.length).toBeGreaterThan(0);
            const first = diag.profiles[0]!;
            expect(typeof first.upgradeAllowed).toBe('boolean');
            expect(typeof first.cutoff).toBe('number');
            expect(typeof first.cutoffFormatScore).toBe('number');
            expect(Array.isArray(first.items)).toBe(true);
            expect((first.items ?? []).length).toBeGreaterThan(0);
        }
    });

    it('returns full quality profile details in get_instance_options with detail: full, profile filter, and include_conditions', async () => {
        const radarr = new RadarrAdapter(
            keyed(7878),
            serving({
                '/api/v3/qualityprofile': [
                    {
                        id: 4,
                        name: 'HD Bluray + WEB',
                        upgradeAllowed: true,
                        cutoff: 1002,
                        minFormatScore: 0,
                        cutoffFormatScore: 10000,
                        minUpgradeFormatScore: 1,
                        items: [
                            { quality: { id: 1, name: 'SDTV', source: 'tv', resolution: 480, modifier: 'none' }, items: [], allowed: false },
                            {
                                id: 1002,
                                name: 'WEB 1080p',
                                allowed: true,
                                items: [
                                    { quality: { id: 12, name: 'WEBRip-1080p', source: 'webrip', resolution: 1080, modifier: 'none' }, items: [], allowed: true },
                                    { quality: { id: 3, name: 'WEBDL-1080p', source: 'webdl', resolution: 1080, modifier: 'none' }, items: [], allowed: true }
                                ]
                            },
                            { quality: { id: 7, name: 'Bluray-1080p', source: 'bluray', resolution: 1080, modifier: 'none' }, items: [], allowed: true }
                        ],
                        formatItems: [
                            { name: 'Remux', score: -10000 },
                            { name: 'Zero Format', score: 0 },
                            { name: 'English', score: 500 }
                        ]
                    },
                    {
                        id: 5,
                        name: 'Ultra-HD',
                        upgradeAllowed: false,
                        cutoff: 19,
                        minFormatScore: 0,
                        cutoffFormatScore: 0,
                        minUpgradeFormatScore: 1,
                        items: [
                            { quality: { id: 19, name: 'Bluray-2160p', source: 'bluray', resolution: 2160, modifier: 'none' }, items: [], allowed: true }
                        ],
                        formatItems: []
                    }
                ],
                '/api/v3/customformat': [
                    {
                        id: 1,
                        name: 'Remux',
                        specifications: [
                            { name: 'Is Remux', implementation: 'QualityModifierSpecification', negate: false, required: true, fields: [{ name: 'value', value: 5 }] }
                        ]
                    },
                    {
                        id: 2,
                        name: 'English',
                        specifications: [
                            { name: 'English Audio', implementation: 'LanguageSpecification', negate: false, required: false, fields: [{ name: 'value', value: 1 }] }
                        ]
                    }
                ],
                '/api/v3/language': [{ id: 1, name: 'English' }],
                '/api/v3/rootfolder': [{ path: '/media/movies', freeSpace: 1024 }],
                '/api/v3/tag': [{ id: 1, label: 'hd' }]
            })
        );

        const full = await buildInstanceOptions([radarr], { detail: 'full' }, () => {});
        expect(full).toHaveLength(1);
        const hd = full[0]?.qualityProfiles[0];
        expect(hd).toMatchObject({
            id: 4,
            name: '<<untrusted:radarr.name>>HD Bluray + WEB<</>>',
            upgradeAllowed: true,
            cutoff: 1002,
            cutoffName: '<<untrusted:radarr.qualityGroup>>WEB 1080p<</>>',
            minFormatScore: 0,
            cutoffFormatScore: 10000,
            minUpgradeFormatScore: 1
        });
        // Highest priority first: Bluray-1080p above WEB 1080p group, SDTV excluded (allowed: false).
        expect(hd?.qualities).toEqual([
            { id: 7, name: 'Bluray-1080p', source: 'bluray', resolution: 1080, modifier: 'none' },
            {
                id: 1002,
                name: '<<untrusted:radarr.qualityGroup>>WEB 1080p<</>>',
                group: true,
                qualities: [
                    { id: 12, name: 'WEBRip-1080p', source: 'webrip', resolution: 1080, modifier: 'none' },
                    { id: 3, name: 'WEBDL-1080p', source: 'webdl', resolution: 1080, modifier: 'none' }
                ]
            }
        ]);
        // Only non-zero scores, strongest magnitude first.
        expect(hd?.customFormatScores).toEqual([
            { name: '<<untrusted:radarr.customFormat>>Remux<</>>', score: -10000 },
            { name: '<<untrusted:radarr.customFormat>>English<</>>', score: 500 }
        ]);

        // Filtering by profile name or id implies full details; includeConditions resolves language names.
        const filtered = await buildInstanceOptions(
            [radarr],
            { profile: 'hd bluray + web', includeConditions: true },
            () => {}
        );
        expect(filtered[0]?.qualityProfiles).toHaveLength(1);
        const englishCf = filtered[0]?.qualityProfiles[0]?.customFormatScores?.find(c => c.score === 500);
        expect(englishCf?.conditions).toEqual([
            {
                name: '<<untrusted:radarr.condition>>English Audio<</>>',
                implementation: 'LanguageSpecification',
                negate: false,
                required: false,
                fields: [{ name: 'value', value: 'English' }]
            }
        ]);

        const byId = await buildInstanceOptions([radarr], { profile: '5' }, () => {});
        expect(byId[0]?.qualityProfiles.map(p => p.id)).toEqual([5]);
        expect(byId[0]?.qualityProfiles[0]?.cutoffName).toBe('Bluray-2160p');

        // Missing profile produces an informative note through the registered tool handler.
        const server = new McpServer({ name: 'test', version: '0.0.0' });
        registerGetInstanceOptions(server, [radarr as ServiceAdapter]);
        const tool = (server as unknown as {
            _registeredTools: Record<string, { handler: (a: Record<string, unknown>, e: object) => Promise<{ content: { text: string }[]; structuredContent: { note?: string; items: unknown[] } }> }>;
        })._registeredTools.get_instance_options!;
        const miss = await tool.handler({ profile: 'Nonexistent' }, {});
        expect(miss.structuredContent.note).toContain('<<untrusted:radarr.name>>HD Bluray + WEB<</>>');
        expect(miss.structuredContent.note).toContain('<<untrusted:radarr.name>>Ultra-HD<</>>');
    });

    it('preserves embedded Radarr quality and audio metadata when /moviefile/{id} returns null leaves', async () => {
        const radarr = new RadarrAdapter(
            keyed(7878),
            serving({
                '/api/v3/movie/88': {
                    id: 88,
                    title: 'Example Partial Fallback',
                    year: 2024,
                    hasFile: true,
                    qualityProfileId: 4,
                    movieFile: {
                        id: 500,
                        size: 5_000_000_000,
                        quality: { quality: { name: 'Bluray-1080p' } },
                        mediaInfo: { audioLanguages: 'eng/spa' }
                    }
                },
                '/api/v3/moviefile/500': {
                    id: 500,
                    quality: { quality: { name: null } },
                    mediaInfo: { audioLanguages: null },
                    customFormats: [{ id: 1, name: 'DTS-HD MA' }],
                    customFormatScore: 150
                },
                '/api/v3/qualityprofile': [{ id: 4, name: 'HD-1080p' }],
                '/api/v3/tag': []
            })
        );

        const details = await radarr.getMediaDetails('88');
        expect(details.quality).toBe('Bluray-1080p');
        expect(details.audioLanguages).toBe('eng/spa');
        expect(details.sizeBytes).toBe(5_000_000_000);
        expect(details.customFormatScore).toBe(150);
        expect(details.customFormats).toEqual(['<<untrusted:radarr.customFormat>>DTS-HD MA<</>>']);
    });

    it('fences nested object keys (including __proto__) and values in custom format conditions, and omits missing profile ids', async () => {
        const customAdapter = {
            id: 'radarr',
            type: 'radarr',
            testConnection: async () => ({ ok: true, service: 'radarr', latency_ms: 1 }),
            getVersion: async () => '6.0.0',
            listQualityProfiles: async () => [],
            listRootFolders: async () => [],
            listTags: async () => [],
            addMedia: async () => {
                throw new Error('unused');
            },
            readProfileDiagnostics: async () => ({
                profiles: [
                    {
                        name: 'No-Id Profile',
                        minFormatScore: 0,
                        formatItems: [{ name: 'Structured CF', score: 100 }]
                    }
                ],
                formats: [
                    {
                        name: 'Structured CF',
                        specifications: [
                            {
                                name: 'Nested Spec',
                                implementation: 'ReleaseTitleSpecification',
                                negate: false,
                                required: true,
                                fields: [
                                    {
                                        name: 'value',
                                        value: JSON.parse('{"__proto__":"<evil>","nested":["val<1>",{"innerKey":"innerVal"}]}')
                                    }
                                ]
                            }
                        ]
                    }
                ],
                languages: []
            })
        } as unknown as ServiceAdapter;

        const out = await buildInstanceOptions([customAdapter], { detail: 'full', includeConditions: true }, () => {});
        const profile = out[0]?.qualityProfiles[0];
        expect(profile).toBeDefined();
        expect('id' in (profile ?? {})).toBe(false);

        const fieldVal = profile?.customFormatScores?.[0]?.conditions?.[0]?.fields?.[0]?.value as Record<string, unknown>;
        expect(Object.getPrototypeOf(fieldVal)).toBeNull();
        expect(fieldVal['<<untrusted:radarr.conditionFieldKey>>__proto__<</>>']).toBe(
            '<<untrusted:radarr.conditionField>>\\u003cevil\\u003e<</>>'
        );
        const nested = fieldVal['<<untrusted:radarr.conditionFieldKey>>nested<</>>'] as unknown[];
        expect(nested[0]).toBe('<<untrusted:radarr.conditionField>>val\\u003c1\\u003e<</>>');
        expect((nested[1] as Record<string, unknown>)['<<untrusted:radarr.conditionFieldKey>>innerKey<</>>']).toBe(
            '<<untrusted:radarr.conditionField>>innerVal<</>>'
        );
    });
});
