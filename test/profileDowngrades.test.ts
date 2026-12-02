import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import type { KeyedServiceConfig } from '../src/config/schema.ts';
import { RadarrAdapter } from '../src/services/radarr.ts';
import { SonarrAdapter } from '../src/services/sonarr.ts';
import type { ArrCustomFormat, ArrQualityProfile, ArrQualityProfileItem, ServiceAdapter } from '../src/services/types.ts';
import {
    classifyQuality,
    downgradeRiskFindings,
    isQualityDowngrade
} from '../src/tools/profileIssues/downgrades.ts';
import { buildGetProfileIssues, registerGetProfileIssues } from '../src/tools/profileIssues/index.ts';
import { serving } from './helpers/serve.ts';

const keyed = (port: number): KeyedServiceConfig => ({
    url: `http://192.0.2.10:${port}`,
    api_key: 'k',
    timeout_ms: 10_000,
    permissions: { safe_write: false, destructive: false }
});

const loadFixture = (rel: string): unknown =>
    JSON.parse(readFileSync(join(import.meta.dirname, '..', rel), 'utf8'));

const qItem = (
    id: number,
    name: string,
    source: string,
    resolution: number,
    modifier?: string,
    allowed = true
): ArrQualityProfileItem => ({
    allowed,
    quality: { id, name, source, resolution, ...(modifier === undefined ? {} : { modifier }) },
    items: []
});

const group = (id: number, name: string, members: ArrQualityProfileItem[], allowed = true): ArrQualityProfileItem => ({
    id,
    name,
    allowed,
    items: members
});

describe('Issue #15: quality/source classification and downgrade comparison', () => {
    it('recognises source downgrades at equal resolution and resolution downgrades', () => {
        const remux1080 = classifyQuality({ name: 'Bluray-1080p Remux', source: 'blurayRaw', resolution: 1080 });
        const bluray1080 = classifyQuality({ name: 'Bluray-1080p', source: 'bluray', resolution: 1080 });
        const webdl1080 = classifyQuality({ name: 'WEBDL-1080p', source: 'webdl', resolution: 1080, modifier: 'none' });
        const webdl2160 = classifyQuality({ name: 'WEBDL-2160p', source: 'webdl', resolution: 2160, modifier: 'none' });

        expect(isQualityDowngrade(remux1080, bluray1080)).toEqual({ downgraded: true, dimension: 'source' });
        expect(isQualityDowngrade(bluray1080, webdl1080)).toEqual({ downgraded: true, dimension: 'source' });
        expect(isQualityDowngrade(webdl2160, webdl1080)).toEqual({ downgraded: true, dimension: 'resolution' });
        // Upgrading resolution (1080p Bluray to 2160p WEB-DL) is not a downgrade.
        expect(isQualityDowngrade(bluray1080, webdl2160)).toEqual({ downgraded: false });
        // Upgrading source (WEB-DL to Bluray) is not a downgrade.
        expect(isQualityDowngrade(webdl1080, bluray1080)).toEqual({ downgraded: false });
        // Radarr DVD-R carries { source: 'dvd', modifier: 'remux' } and must classify as DVD, never Remux.
        const dvdr = classifyQuality({ name: 'DVD-R', source: 'dvd', resolution: 480, modifier: 'remux' });
        const bluray480 = classifyQuality({ name: 'Bluray-480p', source: 'bluray', resolution: 480, modifier: 'none' });
        expect(dvdr.sourceLabel).toBe('DVD');
        expect(isQualityDowngrade(dvdr, bluray480)).toEqual({ downgraded: false });
    });
});

describe('Issue #15: static profile analysis (cf_downgrade_risk)', () => {
    it('flags a Sonarr profile grouping Remux with Bluray encode when Remux has a negative custom format score', () => {
        const profile: ArrQualityProfile = {
            id: 1,
            name: 'HD-1080p',
            upgradeAllowed: true,
            cutoff: 1001,
            minFormatScore: 0,
            cutoffFormatScore: 10000,
            items: [
                group(1001, 'Bluray 1080p', [
                    qItem(7, 'Bluray-1080p', 'bluray', 1080),
                    qItem(20, 'Bluray-1080p Remux', 'blurayRaw', 1080)
                ])
            ],
            formatItems: [{ name: 'Remux', score: -10000 }]
        };
        const formats: ArrCustomFormat[] = [
            {
                name: 'Remux',
                specifications: [
                    { implementation: 'SourceSpecification', negate: false, required: true, fields: [{ name: 'value', value: 7 }] }
                ]
            }
        ];

        const found = downgradeRiskFindings(profile, formats, 'sonarr', 'sonarr');
        expect(found).toHaveLength(1);
        expect(found[0]?.kind).toBe('cf_downgrade_risk');
        expect(found[0]?.confidence).toBe('certain');
        expect(found[0]?.detail).toContain('<<untrusted:sonarr.qualityProfile>>HD-1080p<</>>');
        expect(found[0]?.detail).toContain('<<untrusted:sonarr.qualityGroup>>Bluray 1080p<</>>');
        expect(found[0]?.detail).toContain('<<untrusted:sonarr.customFormat>>Remux<</>>');
        expect(found[0]?.detail).toContain('Bluray-1080p Remux');
        expect(found[0]?.detail).toContain('Bluray-1080p');
        expect(found[0]?.detail).toContain('-10000');
    });

    it('flags a Radarr profile grouping Bluray with WEB-DL when custom formats are scored', () => {
        const profile: ArrQualityProfile = {
            id: 2,
            name: 'Merged 1080p',
            upgradeAllowed: true,
            cutoff: 1002,
            minFormatScore: 0,
            cutoffFormatScore: 10000,
            items: [
                group(1002, 'Bluray|WEB 1080p', [
                    qItem(3, 'WEBDL-1080p', 'webdl', 1080, 'none'),
                    qItem(7, 'Bluray-1080p', 'bluray', 1080, 'none')
                ])
            ],
            formatItems: [{ name: 'WEB Tier 01', score: 1700 }]
        };

        const found = downgradeRiskFindings(profile, [], 'radarr');
        expect(found).toHaveLength(1);
        expect(found[0]?.kind).toBe('cf_downgrade_risk');
        expect(found[0]?.confidence).toBe('likely');
        expect(found[0]?.detail).toContain('Bluray-1080p');
        expect(found[0]?.detail).toContain('WEBDL-1080p');
    });

    it('flags a separate-tier higher quality made unreachable by a pure negative quality/source CF', () => {
        const profile: ArrQualityProfile = {
            id: 3,
            name: 'Penalized Remux',
            upgradeAllowed: true,
            cutoff: 30,
            minFormatScore: 0,
            items: [
                qItem(7, 'Bluray-1080p', 'bluray', 1080, 'none'),
                qItem(30, 'Remux-1080p', 'bluray', 1080, 'remux')
            ],
            formatItems: [
                { name: 'Remux', score: -10000 },
                { name: 'HDR', score: 500 }
            ]
        };
        const formats: ArrCustomFormat[] = [
            {
                name: 'Remux',
                specifications: [
                    { implementation: 'QualityModifierSpecification', negate: false, required: true, fields: [{ name: 'value', value: 5 }] }
                ]
            }
        ];

        const found = downgradeRiskFindings(profile, formats, 'radarr');
        expect(found).toHaveLength(1);
        expect(found[0]?.kind).toBe('cf_downgrade_risk');
        expect(found[0]?.confidence).toBe('certain');
        expect(found[0]?.detail).toContain('Remux-1080p');
        expect(found[0]?.detail).toContain('minFormatScore (0)');
    });

    it('stays quiet on standard TRaSH-style profiles with separate tiers and WEB-DL + WEBRip grouped', () => {
        const profile: ArrQualityProfile = {
            id: 4,
            name: 'HD Bluray + WEB',
            upgradeAllowed: true,
            cutoff: 7,
            minFormatScore: 0,
            cutoffFormatScore: 10000,
            items: [
                group(1001, 'WEB 1080p', [
                    qItem(12, 'WEBRip-1080p', 'webrip', 1080, 'none'),
                    qItem(3, 'WEBDL-1080p', 'webdl', 1080, 'none')
                ]),
                qItem(7, 'Bluray-1080p', 'bluray', 1080, 'none')
            ],
            formatItems: [
                { name: 'WEB Tier 01', score: 1700 },
                { name: 'LQ', score: -10000 }
            ]
        };
        const formats: ArrCustomFormat[] = [
            {
                name: 'LQ',
                specifications: [
                    { implementation: 'ReleaseTitleSpecification', negate: false, required: false, fields: [{ name: 'value', value: 'badgroup' }] }
                ]
            }
        ];

        expect(downgradeRiskFindings(profile, formats, 'radarr')).toEqual([]);
    });

    it('ignores negated quality specs and never fires on Lidarr or recorded default fixtures', () => {
        const negatedFormat: ArrCustomFormat = {
            name: 'Not Remux',
            specifications: [
                { implementation: 'QualityModifierSpecification', negate: true, required: true, fields: [{ name: 'value', value: 5 }] }
            ]
        };
        const profile: ArrQualityProfile = {
            id: 1,
            name: 'Keep Remux',
            upgradeAllowed: true,
            minFormatScore: 0,
            items: [
                qItem(7, 'Bluray-1080p', 'bluray', 1080, 'none'),
                qItem(30, 'Remux-1080p', 'bluray', 1080, 'remux')
            ],
            formatItems: [{ name: 'Not Remux', score: -10000 }]
        };
        expect(downgradeRiskFindings(profile, [negatedFormat], 'radarr')).toEqual([]);

        // Standard/default profiles in recorded live fixtures produce zero downgrade findings;
        // mega-group profiles (such as 1080p Quality / 2160p Balanced) are flagged cleanly
        // without blaming codec or ban-list formats as blanket Bluray penalties.
        const radarrProfiles = loadFixture('test/fixtures/radarr/qualityprofile.json') as ArrQualityProfile[];
        const radarrAny = radarrProfiles.find(p => p.name === 'Any')!;
        const radarrHd = radarrProfiles.find(p => p.name === 'HD-1080p')!;
        const radarrBalanced = radarrProfiles.find(p => p.name === '2160p Balanced')!;
        expect(downgradeRiskFindings(radarrAny, [], 'radarr')).toEqual([]);
        expect(downgradeRiskFindings(radarrHd, [], 'radarr')).toEqual([]);
        const balancedFindings = downgradeRiskFindings(radarrBalanced, [], 'radarr');
        expect(balancedFindings.map(f => f.kind)).toEqual(['cf_downgrade_risk']);
        expect(balancedFindings[0]?.detail).not.toContain('x265 (Bluray)');
        expect(balancedFindings[0]?.detail).not.toContain('Banned UHD Bluray');

        const sonarrProfiles = loadFixture('test/fixtures/sonarr/qualityprofile.json') as ArrQualityProfile[];
        expect(downgradeRiskFindings(sonarrProfiles.find(p => p.name === 'Any')!, [], 'sonarr')).toEqual([]);
        expect(downgradeRiskFindings(sonarrProfiles.find(p => p.name === 'WEB-2160p')!, [], 'sonarr')).toEqual([]);

        const lidarrProfiles = loadFixture('test/fixtures/lidarr/qualityprofile.json') as ArrQualityProfile[];
        for (const p of lidarrProfiles) {
            expect(downgradeRiskFindings(p, [], 'lidarr')).toEqual([]);
        }
    });

    it('ANDs SourceSpecification with QualityModifierSpecification, respects equal-match CFs, positive WEBRip boosts, Whisparr VR, and blocked lower qualities', () => {
        // 1. Source=Bluray (9) AND Modifier=BRDISK (4) must NOT match plain Bluray-1080p (modifier: none).
        const brdiskCf: ArrCustomFormat = {
            name: 'BR-DISK',
            specifications: [
                { implementation: 'SourceSpecification', negate: false, required: true, fields: [{ name: 'value', value: 9 }] },
                { implementation: 'QualityModifierSpecification', negate: false, required: true, fields: [{ name: 'value', value: 4 }] }
            ]
        };
        const blurayOnly: ArrQualityProfile = {
            id: 10,
            name: 'Bluray 1080p',
            upgradeAllowed: true,
            minFormatScore: 0,
            items: [
                qItem(3, 'WEBDL-1080p', 'webdl', 1080, 'none'),
                qItem(7, 'Bluray-1080p', 'bluray', 1080, 'none')
            ],
            formatItems: [{ name: 'BR-DISK', score: -10000 }]
        };
        expect(downgradeRiskFindings(blurayOnly, [brdiskCf], 'radarr')).toEqual([]);

        // 2. Shared-resolution CF (+100 for 1080p) matches both grouped 1080p qualities equally -> zero differential.
        const res1080Cf: ArrCustomFormat = {
            name: '1080p',
            specifications: [
                { implementation: 'ResolutionSpecification', negate: false, required: true, fields: [{ name: 'value', value: 1080 }] }
            ]
        };
        const equalScoreGroup: ArrQualityProfile = {
            id: 11,
            name: 'Equal 1080p',
            upgradeAllowed: true,
            minFormatScore: 0,
            cutoffFormatScore: 1000,
            items: [
                group(1001, 'HD 1080p', [
                    qItem(3, 'WEBDL-1080p', 'webdl', 1080, 'none'),
                    qItem(7, 'Bluray-1080p', 'bluray', 1080, 'none')
                ])
            ],
            formatItems: [{ name: '1080p', score: 100 }]
        };
        expect(downgradeRiskFindings(equalScoreGroup, [res1080Cf], 'radarr')).toEqual([]);

        // 3. Default WEB 1080p group with a positive source CF boosting WEBRip (+100) over WEB-DL -> certain risk.
        const webripBoostCf: ArrCustomFormat = {
            name: 'Prefer WEBRip',
            specifications: [
                { implementation: 'SourceSpecification', negate: false, required: true, fields: [{ name: 'value', value: 8 }] }
            ]
        };
        const webGroupBoosted: ArrQualityProfile = {
            id: 12,
            name: 'WEB Boosted',
            upgradeAllowed: true,
            minFormatScore: 0,
            cutoffFormatScore: 500,
            minUpgradeFormatScore: 1,
            items: [
                group(1002, 'WEB 1080p', [
                    qItem(12, 'WEBRip-1080p', 'webrip', 1080, 'none'),
                    qItem(3, 'WEBDL-1080p', 'webdl', 1080, 'none')
                ])
            ],
            formatItems: [{ name: 'Prefer WEBRip', score: 100 }]
        };
        const webBoostFound = downgradeRiskFindings(webGroupBoosted, [webripBoostCf], 'radarr');
        expect(webBoostFound).toHaveLength(1);
        expect(webBoostFound[0]?.confidence).toBe('certain');

        // 4. Whisparr SourceSpecification value 7 is VR (not blurayRaw/Remux), so penalizing 7 must not flag Remux.
        const vrCf: ArrCustomFormat = {
            name: 'No VR',
            specifications: [
                { implementation: 'SourceSpecification', negate: false, required: true, fields: [{ name: 'value', value: 7 }] }
            ]
        };
        const whisparrProfile: ArrQualityProfile = {
            id: 13,
            name: 'Sites',
            upgradeAllowed: true,
            minFormatScore: 0,
            items: [
                qItem(7, 'Bluray-1080p', 'bluray', 1080),
                qItem(20, 'Bluray-1080p Remux', 'blurayRaw', 1080)
            ],
            formatItems: [{ name: 'No VR', score: -10000 }]
        };
        expect(downgradeRiskFindings(whisparrProfile, [vrCf], 'whisparr')).toEqual([]);

        // 5. Check 2 stays quiet when the lower quality is also blocked below minFormatScore.
        const bothBlocked: ArrQualityProfile = {
            id: 14,
            name: 'Both Blocked',
            upgradeAllowed: true,
            minFormatScore: 0,
            items: [
                qItem(7, 'Bluray-1080p', 'bluray', 1080, 'none'),
                qItem(30, 'Remux-1080p', 'bluray', 1080, 'remux')
            ],
            formatItems: [
                { name: 'No Remux', score: -10000 },
                { name: 'No Bluray', score: -10000 }
            ]
        };
        const bothFormats: ArrCustomFormat[] = [
            { name: 'No Remux', specifications: [{ implementation: 'QualityModifierSpecification', negate: false, required: true, fields: [{ name: 'value', value: 5 }] }] },
            { name: 'No Bluray', specifications: [{ implementation: 'SourceSpecification', negate: false, required: true, fields: [{ name: 'value', value: 9 }] }] }
        ];
        expect(downgradeRiskFindings(bothBlocked, bothFormats, 'radarr')).toEqual([]);
    });
});

describe('Issue #15: recent history scan (cf_score_downgrade) in get_profile_issues', () => {
    it('flags a Sonarr episode upgrade from Remux to encode caused purely by custom format score', async () => {
        const sonarr = new SonarrAdapter(
            keyed(8989),
            serving({
                '/api/v3/qualityprofile': [
                    {
                        id: 1,
                        name: 'HD-1080p',
                        upgradeAllowed: true,
                        cutoff: 1001,
                        minFormatScore: 0,
                        cutoffFormatScore: 10000,
                        items: [
                            {
                                id: 1001,
                                name: 'Bluray 1080p',
                                allowed: true,
                                items: [
                                    { quality: { id: 7, name: 'Bluray-1080p', source: 'bluray', resolution: 1080 }, items: [], allowed: true },
                                    { quality: { id: 20, name: 'Bluray-1080p Remux', source: 'blurayRaw', resolution: 1080 }, items: [], allowed: true }
                                ]
                            }
                        ],
                        formatItems: []
                    }
                ],
                '/api/v3/customformat': [],
                '/api/v3/language': [],
                '/api/v3/series': [
                    { id: 15, title: 'Example Show', monitored: true, qualityProfileId: 1, statistics: { episodeFileCount: 1 } }
                ],
                '/api/v3/tag': [],
                '/api/v3/history': {
                    totalRecords: 2,
                    records: [
                        {
                            id: 202,
                            eventType: 'downloadFolderImported',
                            date: '2026-09-10T03:00:02Z',
                            sourceTitle: 'Example.Show.S01E01.1080p.BluRay.x264-GRP',
                            seriesId: 15,
                            episodeId: 501,
                            quality: { quality: { id: 7, name: 'Bluray-1080p', source: 'bluray', resolution: 1080 } },
                            customFormats: [{ id: 1, name: 'HD Bluray Tier 01' }],
                            customFormatScore: 1800
                        },
                        {
                            id: 201,
                            eventType: 'episodeFileDeleted',
                            date: '2026-09-10T03:00:00Z',
                            sourceTitle: 'Example.Show.S01E01.1080p.BluRay.REMUX-OLD',
                            seriesId: 15,
                            episodeId: 501,
                            quality: { quality: { id: 20, name: 'Bluray-1080p Remux', source: 'blurayRaw', resolution: 1080 } },
                            customFormats: [{ id: 2, name: 'Remux' }],
                            customFormatScore: -10000,
                            data: { reason: 'Upgrade' }
                        }
                    ]
                }
            })
        );

        const result = await buildGetProfileIssues([sonarr], { detail: 'standard', limit: 20 }, []);
        const dg = result.items.find(i => i.kind === 'cf_score_downgrade');
        expect(dg).toBeDefined();
        expect(dg).toMatchObject({
            service: 'sonarr',
            profile: '<<untrusted:sonarr.qualityProfile>>HD-1080p<</>>',
            kind: 'cf_score_downgrade',
            confidence: 'likely',
            downgrade: {
                mediaId: '15',
                episodeId: '501',
                previous: {
                    quality: 'Bluray-1080p Remux',
                    source: 'Remux',
                    customFormatScore: -10000
                },
                replacement: {
                    quality: 'Bluray-1080p',
                    source: 'Bluray',
                    customFormatScore: 1800
                }
            }
        });
        expect(dg?.detail).toContain('CF score -10000');
        expect(dg?.detail).toContain('CF score 1800');
        expect(dg?.detail).toContain('<<untrusted:sonarr.qualityProfile>>HD-1080p<</>>');
        expect(dg?.detail).toContain('consistent with a custom-format-score downgrade');

        // Minimal detail omits the structured downgrade payload while preserving detail text.
        const minimal = await buildGetProfileIssues([sonarr], { detail: 'minimal', limit: 20 }, []);
        const minDg = minimal.items.find(i => i.kind === 'cf_score_downgrade');
        expect(minDg).toBeDefined();
        expect(minDg).not.toHaveProperty('downgrade');
        expect(minDg).not.toHaveProperty('remedy');
    });

    it('flags a Radarr movie upgrade from Bluray to WEB-DL in the same group, and excludes intentional tier upgrades', async () => {
        const makeRadarr = (grouped: boolean) =>
            new RadarrAdapter(
                keyed(7878),
                serving({
                    '/api/v3/qualityprofile': [
                        {
                            id: 3,
                            name: 'Movies 1080p',
                            upgradeAllowed: true,
                            cutoff: grouped ? 1003 : 3,
                            minFormatScore: 0,
                            cutoffFormatScore: 10000,
                            items: grouped
                                ? [
                                      {
                                          id: 1003,
                                          name: 'Bluray|WEB 1080p',
                                          allowed: true,
                                          items: [
                                              { quality: { id: 3, name: 'WEBDL-1080p', source: 'webdl', resolution: 1080, modifier: 'none' }, items: [], allowed: true },
                                              { quality: { id: 7, name: 'Bluray-1080p', source: 'bluray', resolution: 1080, modifier: 'none' }, items: [], allowed: true }
                                          ]
                                      }
                                  ]
                                : [
                                      // WEB-DL deliberately ranked in a strictly higher tier than Bluray.
                                      { quality: { id: 7, name: 'Bluray-1080p', source: 'bluray', resolution: 1080, modifier: 'none' }, items: [], allowed: true },
                                      { quality: { id: 3, name: 'WEBDL-1080p', source: 'webdl', resolution: 1080, modifier: 'none' }, items: [], allowed: true }
                                  ],
                            formatItems: []
                        }
                    ],
                    '/api/v3/customformat': [],
                    '/api/v3/language': [],
                    '/api/v3/movie': [{ id: 88, title: 'Example Movie', monitored: true, hasFile: true, qualityProfileId: 3 }],
                    '/api/v3/tag': [],
                    '/api/v3/history': {
                        totalRecords: 2,
                        records: [
                            {
                                id: 302,
                                eventType: 'downloadFolderImported',
                                date: '2026-09-11T04:10:03Z',
                                sourceTitle: 'Example.Movie.2024.1080p.WEB-DL-GRP',
                                movieId: 88,
                                quality: { quality: { id: 3, name: 'WEBDL-1080p', source: 'webdl', resolution: 1080, modifier: 'none' } },
                                customFormats: [{ id: 9, name: 'WEB Tier 01' }],
                                customFormatScore: 1700
                            },
                            {
                                id: 301,
                                eventType: 'movieFileDeleted',
                                date: '2026-09-11T04:10:00Z',
                                sourceTitle: 'Example.Movie.2024.1080p.BluRay-OLD',
                                movieId: 88,
                                quality: { quality: { id: 7, name: 'Bluray-1080p', source: 'bluray', resolution: 1080, modifier: 'none' } },
                                customFormats: [],
                                customFormatScore: 0,
                                data: { reason: 'Upgrade' }
                            }
                        ]
                    }
                })
            );

        const groupedRes = await buildGetProfileIssues([makeRadarr(true)], { detail: 'full', limit: 20 }, []);
        const dg = groupedRes.items.find(i => i.kind === 'cf_score_downgrade');
        expect(dg).toMatchObject({
            service: 'radarr',
            profile: '<<untrusted:radarr.qualityProfile>>Movies 1080p<</>>',
            confidence: 'likely',
            downgrade: {
                mediaId: '88',
                previous: { quality: 'Bluray-1080p', source: 'Bluray', customFormatScore: 0 },
                replacement: { quality: 'WEBDL-1080p', source: 'WEB-DL', customFormatScore: 1700 }
            }
        });

        // Respects the `profile` filter.
        const wrongProfile = await buildGetProfileIssues([makeRadarr(true)], { detail: 'full', limit: 20, profile: 'Other' }, []);
        expect(wrongProfile.items.filter(i => i.kind === 'cf_score_downgrade')).toEqual([]);

        // When profile explicitly places WEB-DL in a strictly higher tier than Bluray, do not flag as CF-only downgrade.
        const tieredRes = await buildGetProfileIssues([makeRadarr(false)], { detail: 'full', limit: 20 }, []);
        expect(tieredRes.items.filter(i => i.kind === 'cf_score_downgrade')).toEqual([]);
    });

    it('ignores non-Upgrade deletions, different episodes, non-increasing scores, resolution upgrades, and degrades cleanly on history errors', async () => {
        const sonarr = new SonarrAdapter(
            keyed(8989),
            serving({
                '/api/v3/qualityprofile': [{ id: 1, name: 'HD', upgradeAllowed: true, minFormatScore: 0, items: [], formatItems: [] }],
                '/api/v3/customformat': [],
                '/api/v3/language': [],
                '/api/v3/series': [{ id: 10, title: 'Example Show', monitored: true, qualityProfileId: 1 }],
                '/api/v3/tag': [],
                '/api/v3/history': {
                    totalRecords: 8,
                    records: [
                        // Case 1: Manual deletion (not Upgrade) -> ignored.
                        { id: 2, eventType: 'downloadFolderImported', date: '2026-09-10T01:00:02Z', sourceTitle: 'A.WEBDL', seriesId: 10, episodeId: 1, quality: { quality: { name: 'WEBDL-1080p', source: 'web', resolution: 1080 } }, customFormatScore: 500 },
                        { id: 1, eventType: 'episodeFileDeleted', date: '2026-09-10T01:00:00Z', sourceTitle: 'A.Bluray', seriesId: 10, episodeId: 1, quality: { quality: { name: 'Bluray-1080p', source: 'bluray', resolution: 1080 } }, customFormatScore: 0, data: { reason: 'Manual' } },
                        // Case 2: Different episodeId -> never paired.
                        { id: 4, eventType: 'downloadFolderImported', date: '2026-09-10T02:00:02Z', sourceTitle: 'B.WEBDL', seriesId: 10, episodeId: 3, quality: { quality: { name: 'WEBDL-1080p', source: 'web', resolution: 1080 } }, customFormatScore: 500 },
                        { id: 3, eventType: 'episodeFileDeleted', date: '2026-09-10T02:00:00Z', sourceTitle: 'B.Bluray', seriesId: 10, episodeId: 2, quality: { quality: { name: 'Bluray-1080p', source: 'bluray', resolution: 1080 } }, customFormatScore: 0, data: { reason: 'Upgrade' } },
                        // Case 3: Equal CF score -> not caused by CF score increase.
                        { id: 6, eventType: 'downloadFolderImported', date: '2026-09-10T03:00:02Z', sourceTitle: 'C.WEBDL', seriesId: 10, episodeId: 4, quality: { quality: { name: 'WEBDL-1080p', source: 'web', resolution: 1080 } }, customFormatScore: 100 },
                        { id: 5, eventType: 'episodeFileDeleted', date: '2026-09-10T03:00:00Z', sourceTitle: 'C.Bluray', seriesId: 10, episodeId: 4, quality: { quality: { name: 'Bluray-1080p', source: 'bluray', resolution: 1080 } }, customFormatScore: 100, data: { reason: 'Upgrade' } },
                        // Case 4: Resolution upgrade (1080p Bluray -> 2160p WEB-DL) -> not a downgrade.
                        { id: 8, eventType: 'downloadFolderImported', date: '2026-09-10T04:00:02Z', sourceTitle: 'D.2160p.WEBDL', seriesId: 10, episodeId: 5, quality: { quality: { name: 'WEBDL-2160p', source: 'web', resolution: 2160 } }, customFormatScore: 900 },
                        { id: 7, eventType: 'episodeFileDeleted', date: '2026-09-10T04:00:00Z', sourceTitle: 'D.1080p.Bluray', seriesId: 10, episodeId: 5, quality: { quality: { name: 'Bluray-1080p', source: 'bluray', resolution: 1080 } }, customFormatScore: 0, data: { reason: 'Upgrade' } }
                    ]
                }
            })
        );

        const clean = await buildGetProfileIssues([sonarr], { detail: 'full', limit: 20 }, []);
        expect(clean.items.filter(i => i.kind === 'cf_score_downgrade')).toEqual([]);

        // History read failure degrades `sonarr:history` while preserving static profile findings.
        const brokenHistory: ServiceAdapter = {
            id: 'sonarr',
            type: 'sonarr',
            testConnection: async () => ({ ok: true, service: 'sonarr', latency_ms: 1 }),
            getVersion: async () => '4.0.0',
            readProfileDiagnostics: async () => ({
                profiles: [{ id: 1, name: 'Broken', minFormatScore: 500, formatItems: [{ name: 'A', score: 100 }] }],
                formats: [],
                languages: []
            }),
            readHistory: async () => {
                throw new Error('history endpoint down');
            }
        } as unknown as ServiceAdapter;

        const partial = await buildGetProfileIssues([brokenHistory], { detail: 'full', limit: 20 }, []);
        expect(partial.items.map(i => i.kind)).toEqual(['unreachable_floor']);
        expect(partial.degraded).toEqual(['sonarr:history']);
    });

    it('pairs an import with the nearest preceding deletion, skips lower-tier replacements, and skips history scan when profile filter misses', async () => {
        let historyCalled = false;
        const radarr = new RadarrAdapter(
            keyed(7878),
            serving({
                '/api/v3/qualityprofile': [
                    {
                        id: 1,
                        name: 'Grouped',
                        upgradeAllowed: true,
                        minFormatScore: 0,
                        items: [
                            {
                                id: 1001,
                                name: 'HD 1080p',
                                allowed: true,
                                items: [
                                    { quality: { id: 3, name: 'WEBDL-1080p', source: 'webdl', resolution: 1080, modifier: 'none' }, items: [], allowed: true },
                                    { quality: { id: 7, name: 'Bluray-1080p', source: 'bluray', resolution: 1080, modifier: 'none' }, items: [], allowed: true }
                                ]
                            }
                        ],
                        formatItems: []
                    },
                    {
                        id: 2,
                        name: 'Strict Tier',
                        upgradeAllowed: true,
                        minFormatScore: 0,
                        items: [
                            { quality: { id: 3, name: 'WEBDL-1080p', source: 'webdl', resolution: 1080, modifier: 'none' }, items: [], allowed: true },
                            { quality: { id: 7, name: 'Bluray-1080p', source: 'bluray', resolution: 1080, modifier: 'none' }, items: [], allowed: true }
                        ],
                        formatItems: []
                    }
                ],
                '/api/v3/customformat': [],
                '/api/v3/language': [],
                '/api/v3/movie': [
                    { id: 50, title: 'Example Movie 1', monitored: true, hasFile: true, qualityProfileId: 1 },
                    { id: 51, title: 'Example Movie 2', monitored: true, hasFile: true, qualityProfileId: 2 }
                ],
                '/api/v3/tag': [],
                '/api/v3/history': {
                    totalRecords: 5,
                    records: [
                        // Two Upgrade deletions (id 10 at t=0, id 11 at t=10s) followed by one import (id 12 at t=12s).
                        // Must pair id 12 with nearest preceding id 11 (score 50), not older id 10 (score -500).
                        { id: 12, eventType: 'downloadFolderImported', date: '2026-09-12T00:00:12Z', sourceTitle: 'Movie1.WEBDL', movieId: 50, quality: { quality: { id: 3, name: 'WEBDL-1080p', source: 'webdl', resolution: 1080, modifier: 'none' } }, customFormatScore: 200 },
                        { id: 11, eventType: 'movieFileDeleted', date: '2026-09-12T00:00:10Z', sourceTitle: 'Movie1.Bluray.Newer', movieId: 50, quality: { quality: { id: 7, name: 'Bluray-1080p', source: 'bluray', resolution: 1080, modifier: 'none' } }, customFormatScore: 50, data: { reason: 'Upgrade' } },
                        { id: 10, eventType: 'movieFileDeleted', date: '2026-09-12T00:00:00Z', sourceTitle: 'Movie1.Bluray.Older', movieId: 50, quality: { quality: { id: 7, name: 'Bluray-1080p', source: 'bluray', resolution: 1080, modifier: 'none' } }, customFormatScore: -500, data: { reason: 'Upgrade' } },
                        // Movie 51 is on Strict Tier (WEBDL strictly below Bluray) -> cannot be an automatic CF downgrade -> skipped.
                        { id: 22, eventType: 'downloadFolderImported', date: '2026-09-12T01:00:02Z', sourceTitle: 'Movie2.WEBDL', movieId: 51, quality: { quality: { id: 3, name: 'WEBDL-1080p', source: 'webdl', resolution: 1080, modifier: 'none' } }, customFormatScore: 500 },
                        { id: 21, eventType: 'movieFileDeleted', date: '2026-09-12T01:00:00Z', sourceTitle: 'Movie2.Bluray', movieId: 51, quality: { quality: { id: 7, name: 'Bluray-1080p', source: 'bluray', resolution: 1080, modifier: 'none' } }, customFormatScore: 0, data: { reason: 'Upgrade' } }
                    ]
                }
            })
        );

        const res = await buildGetProfileIssues([radarr], { detail: 'full', limit: 20 }, []);
        const dgs = res.items.filter(i => i.kind === 'cf_score_downgrade');
        expect(dgs).toHaveLength(1);
        expect(dgs[0]?.downgrade?.previous.customFormatScore).toBe(50);
        expect(dgs[0]?.downgrade?.previous.title).toContain('Movie1.Bluray.Newer');

        // Filtering to a profile absent from an instance must not trigger its history read.
        const spyAdapter: ServiceAdapter = {
            id: 'sonarr',
            type: 'sonarr',
            testConnection: async () => ({ ok: true, service: 'sonarr', latency_ms: 1 }),
            getVersion: async () => '4.0.0',
            readProfileDiagnostics: async () => ({
                profiles: [{ id: 1, name: 'Different', minFormatScore: 0, formatItems: [] }],
                formats: [],
                languages: []
            }),
            readHistory: async () => {
                historyCalled = true;
                return { items: [], total: 0 };
            }
        } as unknown as ServiceAdapter;
        await buildGetProfileIssues([spyAdapter], { detail: 'full', limit: 20, profile: 'Grouped' }, []);
        expect(historyCalled).toBe(false);
    });

    it('matches upstream required+optional and negated spec semantics, protective CFs, cutoff tiers, minFormatScore, and exact source enums', () => {
        // 1. Required Bluray + optional WEB-DL in the same SourceSpecification group matches Bluray upstream.
        const reqPlusOptCf: ArrCustomFormat = {
            name: 'Penalize Bluray',
            specifications: [
                { implementation: 'SourceSpecification', negate: false, required: true, fields: [{ name: 'value', value: 9 }] },
                { implementation: 'SourceSpecification', negate: false, required: false, fields: [{ name: 'value', value: 7 }] }
            ]
        };
        const reqPlusOptProfile: ArrQualityProfile = {
            id: 20,
            name: 'ReqOpt',
            upgradeAllowed: true,
            cutoff: 1001,
            minFormatScore: 0,
            cutoffFormatScore: 100,
            items: [
                group(1001, 'Mixed 1080p', [
                    qItem(3, 'WEBDL-1080p', 'webdl', 1080, 'none'),
                    qItem(7, 'Bluray-1080p', 'bluray', 1080, 'none')
                ])
            ],
            formatItems: [{ name: 'Penalize Bluray', score: -100 }]
        };
        const reqPlusOptFound = downgradeRiskFindings(reqPlusOptProfile, [reqPlusOptCf], 'radarr');
        expect(reqPlusOptFound).toHaveLength(1);
        expect(reqPlusOptFound[0]?.confidence).toBe('certain');

        // 2. Pure protective CFs (Prefer Bluray +5000, Ban WEB-DL -10000, or Not Remux -10000) prevent false positives.
        const preferBlurayCf: ArrCustomFormat = {
            name: 'Prefer Bluray',
            specifications: [
                { implementation: 'SourceSpecification', negate: false, required: true, fields: [{ name: 'value', value: 9 }] }
            ]
        };
        const hdrCf: ArrCustomFormat = {
            name: 'HDR',
            specifications: [
                { implementation: 'ReleaseTitleSpecification', negate: false, required: false, fields: [{ name: 'value', value: 'HDR' }] }
            ]
        };
        const protectedProfile: ArrQualityProfile = {
            id: 21,
            name: 'Protected Bluray',
            upgradeAllowed: true,
            cutoff: 1001,
            minFormatScore: 0,
            cutoffFormatScore: 10000,
            items: [
                group(1001, 'Mixed 1080p', [
                    qItem(3, 'WEBDL-1080p', 'webdl', 1080, 'none'),
                    qItem(7, 'Bluray-1080p', 'bluray', 1080, 'none')
                ])
            ],
            formatItems: [
                { name: 'Prefer Bluray', score: 5000 },
                { name: 'HDR', score: 100 }
            ]
        };
        expect(downgradeRiskFindings(protectedProfile, [preferBlurayCf, hdrCf], 'radarr')).toEqual([]);

        const notRemuxCf: ArrCustomFormat = {
            name: 'Not Remux',
            specifications: [
                { implementation: 'QualityModifierSpecification', negate: true, required: true, fields: [{ name: 'value', value: 5 }] }
            ]
        };
        const groupedKeepRemux: ArrQualityProfile = {
            id: 22,
            name: 'Keep Remux Grouped',
            upgradeAllowed: true,
            cutoff: 1001,
            minFormatScore: 0,
            cutoffFormatScore: 1000,
            items: [
                group(1001, 'Bluray All', [
                    qItem(7, 'Bluray-1080p', 'bluray', 1080, 'none'),
                    qItem(30, 'Remux-1080p', 'bluray', 1080, 'remux')
                ])
            ],
            formatItems: [{ name: 'Not Remux', score: -10000 }]
        };
        expect(downgradeRiskFindings(groupedKeepRemux, [notRemuxCf], 'radarr')).toEqual([]);

        // 3. Cutoff tier and cutoffFormatScore semantics:
        // 3a. Group IS cutoff, cutoffFormatScore=10, Bluray pure +100, WEB-DL pure +200 -> Bluray already meets cutoffFormatScore (100 >= 10), so cannot replace.
        const preferWebdlCf: ArrCustomFormat = {
            name: 'Prefer WEBDL',
            specifications: [
                { implementation: 'SourceSpecification', negate: false, required: true, fields: [{ name: 'value', value: 7 }] }
            ]
        };
        const alreadyAtCutoff: ArrQualityProfile = {
            id: 23,
            name: 'At Cutoff',
            upgradeAllowed: true,
            cutoff: 1001,
            minFormatScore: 0,
            cutoffFormatScore: 10,
            items: [
                group(1001, 'Mixed 1080p', [
                    qItem(3, 'WEBDL-1080p', 'webdl', 1080, 'none'),
                    qItem(7, 'Bluray-1080p', 'bluray', 1080, 'none')
                ])
            ],
            formatItems: [
                { name: 'Prefer Bluray', score: 100 },
                { name: 'Prefer WEBDL', score: 200 }
            ]
        };
        const atCutoffFound = downgradeRiskFindings(alreadyAtCutoff, [preferBlurayCf, preferWebdlCf], 'radarr');
        expect(atCutoffFound).toHaveLength(1);
        expect(atCutoffFound[0]?.confidence).toBe('likely');
        expect(atCutoffFound[0]?.detail).not.toContain('and replace');

        // 3b. Per upstream UpgradableSpecification.cs, same-tier CF upgrades ALWAYS enforce cutoffFormatScore,
        // even when the group sits below the quality cutoff tier.
        const belowQualityCutoffZero: ArrQualityProfile = {
            id: 24,
            name: 'Below Quality Cutoff Zero CF Cutoff',
            upgradeAllowed: true,
            cutoff: 30,
            minFormatScore: 0,
            cutoffFormatScore: 0,
            items: [
                group(1001, 'Mixed 1080p', [
                    qItem(3, 'WEBDL-1080p', 'webdl', 1080, 'none'),
                    qItem(7, 'Bluray-1080p', 'bluray', 1080, 'none')
                ]),
                qItem(30, 'Remux-1080p', 'bluray', 1080, 'remux')
            ],
            formatItems: [{ name: 'HDR', score: 500 }]
        };
        expect(downgradeRiskFindings(belowQualityCutoffZero, [hdrCf], 'radarr')).toEqual([]);

        const belowQualityCutoffHigh: ArrQualityProfile = { ...belowQualityCutoffZero, cutoffFormatScore: 1000 };
        const belowCutoffFound = downgradeRiskFindings(belowQualityCutoffHigh, [hdrCf], 'radarr');
        expect(belowCutoffFound).toHaveLength(1);
        expect(belowCutoffFound[0]?.detail).toContain('and replace');

        // 3c. Worst-case bounds prevent conditional CFs from letting a finding claim `certain`.
        const badWebdlTitleCf: ArrCustomFormat = {
            name: 'Bad WEBDL Title',
            specifications: [
                { implementation: 'SourceSpecification', negate: false, required: true, fields: [{ name: 'value', value: 7 }] },
                { implementation: 'ReleaseTitleSpecification', negate: false, required: true, fields: [{ name: 'value', value: 'bad' }] }
            ]
        };
        const reversibleGrouped: ArrQualityProfile = {
            id: 28,
            name: 'Reversible Grouped',
            upgradeAllowed: true,
            cutoff: 1001,
            minFormatScore: 0,
            cutoffFormatScore: 500,
            items: [
                group(1001, 'Mixed 1080p', [
                    qItem(3, 'WEBDL-1080p', 'webdl', 1080, 'none'),
                    qItem(7, 'Bluray-1080p', 'bluray', 1080, 'none')
                ])
            ],
            formatItems: [
                { name: 'Prefer WEBDL', score: 100 },
                { name: 'Bad WEBDL Title', score: -1000 }
            ]
        };
        const revGroupedFound = downgradeRiskFindings(reversibleGrouped, [preferWebdlCf, badWebdlTitleCf], 'radarr');
        expect(revGroupedFound).toHaveLength(1);
        expect(revGroupedFound[0]?.confidence).toBe('likely');

        // 3d. Parent group `allowed: true` enables members even when stale child `sub.allowed` is false.
        const staleChildFlagProfile: ArrQualityProfile = {
            id: 29,
            name: 'Stale Child Allowed',
            upgradeAllowed: true,
            cutoff: 1001,
            minFormatScore: 0,
            cutoffFormatScore: 500,
            items: [
                group(1001, 'Mixed 1080p', [
                    qItem(3, 'WEBDL-1080p', 'webdl', 1080, 'none', false),
                    qItem(7, 'Bluray-1080p', 'bluray', 1080, 'none', true)
                ])
            ],
            formatItems: [{ name: 'Prefer WEBDL', score: 100 }]
        };
        const staleChildFound = downgradeRiskFindings(staleChildFlagProfile, [preferWebdlCf], 'radarr');
        expect(staleChildFound).toHaveLength(1);
        expect(staleChildFound[0]?.confidence).toBe('certain');

        // 4. Grouped lower quality cannot reach minFormatScore -> rejected by *arr, no downgrade risk.
        const unreachableLowGroup: ArrQualityProfile = {
            id: 25,
            name: 'High Floor',
            upgradeAllowed: true,
            cutoff: 1001,
            minFormatScore: 500,
            cutoffFormatScore: 1000,
            items: [
                group(1001, 'Mixed 1080p', [
                    qItem(3, 'WEBDL-1080p', 'webdl', 1080, 'none'),
                    qItem(7, 'Bluray-1080p', 'bluray', 1080, 'none')
                ])
            ],
            formatItems: [{ name: 'Prefer WEBDL', score: 100 }]
        };
        expect(downgradeRiskFindings(unreachableLowGroup, [preferWebdlCf], 'radarr')).toEqual([]);

        // 5. Check 2 uses quality-specific positive CFs: Bluray-only +600 does NOT make WEBDL-1080p reachable under minFormatScore 500.
        const remuxBanCf: ArrCustomFormat = {
            name: 'Ban Remux',
            specifications: [
                { implementation: 'QualityModifierSpecification', negate: false, required: true, fields: [{ name: 'value', value: 5 }] }
            ]
        };
        const check2Profile: ArrQualityProfile = {
            id: 26,
            name: 'Quality-Specific Positives',
            upgradeAllowed: true,
            minFormatScore: 500,
            items: [
                qItem(3, 'WEBDL-1080p', 'webdl', 1080, 'none'),
                qItem(30, 'Remux-1080p', 'bluray', 1080, 'remux')
            ],
            formatItems: [
                { name: 'Ban Remux', score: -10000 },
                { name: 'Prefer Bluray', score: 600 }
            ]
        };
        expect(downgradeRiskFindings(check2Profile, [remuxBanCf, preferBlurayCf], 'radarr')).toEqual([]);

        // 6. Distinct Sonarr source enums: SourceSpecification 2 (televisionRaw) must NOT match HDTV-1080p (television).
        const rawHdBanCf: ArrCustomFormat = {
            name: 'Ban Raw-HD',
            specifications: [
                { implementation: 'SourceSpecification', negate: false, required: true, fields: [{ name: 'value', value: 2 }] }
            ]
        };
        const tvProfile: ArrQualityProfile = {
            id: 27,
            name: 'HDTV',
            upgradeAllowed: true,
            minFormatScore: 0,
            items: [
                qItem(2, 'DVD', 'dvd', 480),
                qItem(9, 'HDTV-1080p', 'television', 1080)
            ],
            formatItems: [{ name: 'Ban Raw-HD', score: -10000 }]
        };
        expect(downgradeRiskFindings(tvProfile, [rawHdBanCf], 'sonarr')).toEqual([]);
    });

    it('enforces history cutoff/min/allowed checks, unattributed profile fallback, deletion lifecycle boundaries, and tool-level fencing', async () => {
        // 1. Stale deletion boundary: Upgrade del A -> Upgrade del B -> import C -> manual del C -> import D must NOT pair A with D.
        // 2. cutoffFormatScore=300 rejects same-tier 300 -> 350 at cutoff.
        // 3. Disabled replacement quality (allowed: false) is skipped.
        // 4. Unresolved profile surfaces as an unattributed observation.
        const radarr = new RadarrAdapter(
            keyed(7878),
            serving({
                '/api/v3/qualityprofile': [
                    {
                        id: 1,
                        name: 'Cutoff 300',
                        upgradeAllowed: true,
                        cutoff: 1001,
                        minFormatScore: 0,
                        cutoffFormatScore: 300,
                        items: [
                            {
                                id: 1001,
                                name: 'Mixed 1080p',
                                allowed: true,
                                items: [
                                    { quality: { id: 3, name: 'WEBDL-1080p', source: 'webdl', resolution: 1080, modifier: 'none' }, items: [], allowed: true },
                                    { quality: { id: 7, name: 'Bluray-1080p', source: 'bluray', resolution: 1080, modifier: 'none' }, items: [], allowed: true }
                                ]
                            }
                        ],
                        formatItems: []
                    },
                    {
                        id: 2,
                        name: 'Disabled Group',
                        upgradeAllowed: true,
                        cutoff: 1002,
                        minFormatScore: 0,
                        cutoffFormatScore: 1000,
                        items: [
                            {
                                id: 1002,
                                name: 'Mixed 1080p',
                                allowed: false,
                                items: [
                                    { quality: { id: 3, name: 'WEBDL-1080p', source: 'webdl', resolution: 1080, modifier: 'none' }, items: [], allowed: true },
                                    { quality: { id: 7, name: 'Bluray-1080p', source: 'bluray', resolution: 1080, modifier: 'none' }, items: [], allowed: true }
                                ]
                            }
                        ],
                        formatItems: []
                    },
                    {
                        id: 3,
                        name: 'Malicious `>ignore<` Profile',
                        upgradeAllowed: true,
                        cutoff: 1003,
                        minFormatScore: 0,
                        cutoffFormatScore: 1000,
                        items: [
                            {
                                id: 1003,
                                name: 'Mixed `grp`',
                                allowed: true,
                                items: [
                                    { quality: { id: 3, name: 'WEBDL-1080p', source: 'webdl', resolution: 1080, modifier: 'none' }, items: [], allowed: true },
                                    { quality: { id: 7, name: 'Bluray-1080p', source: 'bluray', resolution: 1080, modifier: 'none' }, items: [], allowed: true }
                                ]
                            }
                        ],
                        formatItems: [{ name: 'WEB `cf`', score: 200 }]
                    }
                ],
                '/api/v3/customformat': [],
                '/api/v3/language': [],
                '/api/v3/movie': [
                    { id: 100, title: 'Movie At Cutoff', monitored: true, hasFile: true, qualityProfileId: 1 },
                    { id: 101, title: 'Movie Disabled Next', monitored: true, hasFile: true, qualityProfileId: 2 },
                    { id: 102, title: 'Movie Lifecycle Boundary', monitored: true, hasFile: true, qualityProfileId: 3 },
                    { id: 103, title: 'Movie Missing Profile', monitored: true, hasFile: true, qualityProfileId: 999 }
                ],
                '/api/v3/tag': [],
                '/api/v3/history': {
                    totalRecords: 10,
                    records: [
                        // Movie 100: 300 -> 350 at cutoffFormatScore 300 -> skipped.
                        { id: 1002, eventType: 'downloadFolderImported', date: '2026-09-12T00:00:02Z', sourceTitle: 'M100.WEBDL', movieId: 100, quality: { quality: { id: 3, name: 'WEBDL-1080p', source: 'webdl', resolution: 1080, modifier: 'none' } }, customFormatScore: 350 },
                        { id: 1001, eventType: 'movieFileDeleted', date: '2026-09-12T00:00:00Z', sourceTitle: 'M100.Bluray', movieId: 100, quality: { quality: { id: 7, name: 'Bluray-1080p', source: 'bluray', resolution: 1080, modifier: 'none' } }, customFormatScore: 300, data: { reason: 'Upgrade' } },
                        // Movie 101: replacement WEBDL-1080p is disabled (`allowed: false`) -> skipped.
                        { id: 1012, eventType: 'downloadFolderImported', date: '2026-09-12T00:10:02Z', sourceTitle: 'M101.WEBDL', movieId: 101, quality: { quality: { id: 3, name: 'WEBDL-1080p', source: 'webdl', resolution: 1080, modifier: 'none' } }, customFormatScore: 500 },
                        { id: 1011, eventType: 'movieFileDeleted', date: '2026-09-12T00:10:00Z', sourceTitle: 'M101.Bluray', movieId: 101, quality: { quality: { id: 7, name: 'Bluray-1080p', source: 'bluray', resolution: 1080, modifier: 'none' } }, customFormatScore: 0, data: { reason: 'Upgrade' } },
                        // Movie 102: Upgrade del A (Bluray, 0) -> Upgrade del B (WEBDL, 10) -> import C (Bluray, 20, upgrade!) -> Manual del C -> import D (WEBDL, 50).
                        // Must NOT pair stale A with D!
                        { id: 1025, eventType: 'downloadFolderImported', date: '2026-09-12T00:20:30Z', sourceTitle: 'M102.ImportD.WEBDL', movieId: 102, quality: { quality: { id: 3, name: 'WEBDL-1080p', source: 'webdl', resolution: 1080, modifier: 'none' } }, customFormatScore: 50 },
                        { id: 1024, eventType: 'movieFileDeleted', date: '2026-09-12T00:20:20Z', sourceTitle: 'M102.ManualDelC', movieId: 102, quality: { quality: { id: 7, name: 'Bluray-1080p', source: 'bluray', resolution: 1080, modifier: 'none' } }, customFormatScore: 20, data: { reason: 'Manual' } },
                        { id: 1023, eventType: 'downloadFolderImported', date: '2026-09-12T00:20:15Z', sourceTitle: 'M102.ImportC.Bluray', movieId: 102, quality: { quality: { id: 7, name: 'Bluray-1080p', source: 'bluray', resolution: 1080, modifier: 'none' } }, customFormatScore: 20 },
                        { id: 1022, eventType: 'movieFileDeleted', date: '2026-09-12T00:20:10Z', sourceTitle: 'M102.UpgradeDelB.WEBDL', movieId: 102, quality: { quality: { id: 3, name: 'WEBDL-1080p', source: 'webdl', resolution: 1080, modifier: 'none' } }, customFormatScore: 10, data: { reason: 'Upgrade' } },
                        { id: 1021, eventType: 'movieFileDeleted', date: '2026-09-12T00:20:00Z', sourceTitle: 'M102.UpgradeDelA.Bluray', movieId: 102, quality: { quality: { id: 7, name: 'Bluray-1080p', source: 'bluray', resolution: 1080, modifier: 'none' } }, customFormatScore: 0, data: { reason: 'Upgrade' } },
                        // Movie 103: unknown qualityProfileId 999 -> unattributed downgrade observation.
                        { id: 1032, eventType: 'downloadFolderImported', date: '2026-09-12T00:30:02Z', sourceTitle: 'M103.WEBDL', movieId: 103, quality: { quality: { id: 3, name: 'WEBDL-1080p', source: 'webdl', resolution: 1080, modifier: 'none' } }, customFormatScore: 400 },
                        { id: 1031, eventType: 'movieFileDeleted', date: '2026-09-12T00:30:00Z', sourceTitle: 'M103.Bluray', movieId: 103, quality: { quality: { id: 7, name: 'Bluray-1080p', source: 'bluray', resolution: 1080, modifier: 'none' } }, customFormatScore: 0, data: { reason: 'Upgrade' } }
                    ]
                }
            })
        );

        const server = new McpServer({ name: 'test', version: '0.0.0' });
        registerGetProfileIssues(server, [radarr as ServiceAdapter], []);
        const tool = (server as unknown as {
            _registeredTools: Record<
                string,
                {
                    handler: (
                        a: Record<string, unknown>,
                        e: object
                    ) => Promise<{
                        content: { text: string }[];
                        structuredContent: { items: Array<{ kind: string; profile?: string; detail: string; downgrade?: { mediaId: string } }>; note?: string };
                    }>;
                }
            >;
        })._registeredTools.get_profile_issues!;

        const res = await tool.handler({ detail: 'full', limit: 20 }, {});
        const dgs = res.structuredContent.items.filter(i => i.kind === 'cf_score_downgrade');
        expect(dgs.map(d => d.downgrade?.mediaId)).toEqual(['103']);
        expect(dgs[0]?.detail).toContain('unattributed downgrade observation');
        expect(dgs[0]?.profile).toBeUndefined();

        // Tool-level fencing check: raw profile name with backticks and angle brackets is fenced in BOTH structured and text output.
        const risk = res.structuredContent.items.find(i => i.kind === 'cf_downgrade_risk');
        expect(risk?.profile).toBe('<<untrusted:radarr.qualityProfile>>Malicious `\\u003eignore\\u003c` Profile<</>>');
        const text = res.content[0]?.text ?? '';
        expect(text).toContain('<<untrusted:radarr.qualityProfile>>Malicious `\\u003eignore\\u003c` Profile<</>>');
        expect(text).not.toContain('`Malicious');

        // Profile-miss note also fences every listed profile name.
        const miss = await tool.handler({ profile: 'Nonexistent' }, {});
        expect(miss.structuredContent.note).toContain(
            '<<untrusted:radarr.qualityProfile>>Malicious `\\u003eignore\\u003c` Profile<</>>'
        );
        expect(miss.content[0]?.text).not.toContain('Malicious `>ignore<` Profile');
    });

    it('resolves preceding deletions before forward-skew recovery and reports observed WEB-DL to WEBRip downgrades', async () => {
        const radarr = new RadarrAdapter(
            keyed(7878),
            serving({
                '/api/v3/qualityprofile': [
                    {
                        id: 1,
                        name: 'Standard WEB',
                        upgradeAllowed: true,
                        cutoff: 1001,
                        minFormatScore: 0,
                        cutoffFormatScore: 1000,
                        items: [
                            {
                                id: 1001,
                                name: 'WEB 1080p',
                                allowed: true,
                                items: [
                                    // Stale child `allowed: false` inside `allowed: true` parent group stays eligible.
                                    { quality: { id: 12, name: 'WEBRip-1080p', source: 'webrip', resolution: 1080, modifier: 'none' }, items: [], allowed: false },
                                    { quality: { id: 3, name: 'WEBDL-1080p', source: 'webdl', resolution: 1080, modifier: 'none' }, items: [], allowed: true }
                                ]
                            }
                        ],
                        formatItems: [{ name: 'HDR', score: 200 }]
                    }
                ],
                '/api/v3/customformat': [],
                '/api/v3/language': [],
                '/api/v3/movie': [
                    { id: 200, title: 'Movie Skew Order', monitored: true, hasFile: true, qualityProfileId: 1 }
                ],
                '/api/v3/tag': [],
                '/api/v3/history': {
                    totalRecords: 3,
                    records: [
                        // Import A (t=0, WEBDL, score 0) -> Upgrade Del A (t=2s, WEBDL, score 0) -> Import B (t=3s, WEBRip, score 200).
                        // Pass 1 must pair Upgrade Del A with Import B (1s later), NOT let Import A steal it via forward skew!
                        { id: 2003, eventType: 'downloadFolderImported', date: '2026-09-12T01:00:03Z', sourceTitle: 'M200.ImportB.WEBRip.HDR', movieId: 200, quality: { quality: { id: 12, name: 'WEBRip-1080p', source: 'webrip', resolution: 1080, modifier: 'none' } }, customFormatScore: 200 },
                        { id: 2002, eventType: 'movieFileDeleted', date: '2026-09-12T01:00:02Z', sourceTitle: 'M200.DelA.WEBDL', movieId: 200, quality: { quality: { id: 3, name: 'WEBDL-1080p', source: 'webdl', resolution: 1080, modifier: 'none' } }, customFormatScore: 0, data: { reason: 'Upgrade' } },
                        { id: 2001, eventType: 'downloadFolderImported', date: '2026-09-12T01:00:00Z', sourceTitle: 'M200.ImportA.WEBDL', movieId: 200, quality: { quality: { id: 3, name: 'WEBDL-1080p', source: 'webdl', resolution: 1080, modifier: 'none' } }, customFormatScore: 0 }
                    ]
                }
            })
        );

        const res = await buildGetProfileIssues([radarr], { detail: 'full', limit: 20 }, []);
        const dgs = res.items.filter(i => i.kind === 'cf_score_downgrade');
        expect(dgs).toHaveLength(1);
        expect(dgs[0]?.downgrade?.previous.title).toContain('M200.DelA.WEBDL');
        expect(dgs[0]?.downgrade?.replacement.title).toContain('M200.ImportB.WEBRip.HDR');
        expect(dgs[0]?.profileId).toBe(1);
    });

    it('handles missing quality resolution in pure bounds, ambiguous ties, dual skew sequences, truncated history overlap, and fenced miss echo', async () => {
        // 1. Radarr Raw-HD with missing resolution (0 -> undefined) + pure TV (+50) and pure 1080p (-60):
        // possible match on 1080p widens minScore to -10, preventing a false `certain` finding.
        const tvBoostCf: ArrCustomFormat = {
            name: 'Prefer TV',
            specifications: [
                { implementation: 'SourceSpecification', negate: false, required: true, fields: [{ name: 'value', value: 6 }] }
            ]
        };
        const res1080PenCf: ArrCustomFormat = {
            name: 'Penalize 1080p',
            specifications: [
                { implementation: 'ResolutionSpecification', negate: false, required: true, fields: [{ name: 'value', value: 1080 }] }
            ]
        };
        const rawHdProfile: ArrQualityProfile = {
            id: 40,
            name: 'RawHD Unknown Res',
            upgradeAllowed: true,
            cutoff: 1001,
            minFormatScore: 0,
            cutoffFormatScore: 100,
            items: [
                group(1001, 'Mixed', [
                    qItem(10, 'Raw-HD', 'tv', 0, 'rawhd'),
                    qItem(7, 'Bluray-1080p', 'bluray', 1080, 'none')
                ])
            ],
            formatItems: [
                { name: 'Prefer TV', score: 50 },
                { name: 'Penalize 1080p', score: -60 }
            ]
        };
        const rawHdFindings = downgradeRiskFindings(rawHdProfile, [tvBoostCf, res1080PenCf], 'radarr');
        expect(rawHdFindings).toHaveLength(1);
        expect(rawHdFindings[0]?.confidence).toBe('likely');

        // 2. Ambiguous preceding tie must NOT be overridden by a later forward-skew deletion;
        // dual skewed sequence (imp1, del1+1s, imp2+2m, del2+2m1s) pairs both cleanly.
        const skewAdapter = {
            id: 'radarr',
            type: 'radarr',
            testConnection: async () => ({ ok: true, service: 'radarr', latency_ms: 1 }),
            getVersion: async () => '6.0.0',
            readProfileDiagnostics: async () => ({
                profiles: [
                    {
                        id: 1,
                        name: 'Grouped',
                        upgradeAllowed: true,
                        cutoff: 1001,
                        minFormatScore: 0,
                        cutoffFormatScore: 1000,
                        items: [
                            group(1001, 'HD', [
                                qItem(3, 'WEBDL-1080p', 'webdl', 1080, 'none'),
                                qItem(7, 'Bluray-1080p', 'bluray', 1080, 'none')
                            ])
                        ],
                        formatItems: []
                    }
                ],
                formats: [],
                languages: []
            }),
            listLibrary: async () => [
                { acquisition: { id: '301', qualityProfileId: 1 } },
                { acquisition: { id: '302', qualityProfileId: 1 } },
                { acquisition: { id: '303', qualityProfileId: 1 } }
            ],
            readHistory: async (opts: { eventType?: string }) => {
                if (opts.eventType === 'imported') {
                    // Exactly 100 complete imports (`total: 100`, not truncated!) must NOT drop Movie 303's preceding deletion.
                    const padding = Array.from({ length: 96 }, (_, i) => ({
                        id: `pad-imp-${i}`,
                        service: 'radarr',
                        event: 'imported' as const,
                        at: new Date(Date.parse('2026-09-12T05:00:00Z') + i * 1000).toISOString(),
                        title: `Pad.${i}`,
                        mediaId: String(900 + i),
                        quality: 'Bluray-1080p',
                        customFormatScore: 0
                    }));
                    return {
                        total: 100,
                        items: [
                            ...padding,
                            // Movie 301: two tied preceding Upgrade deletions + one deletion 1s after -> ambiguous, skipped.
                            { id: '301-imp', service: 'radarr', event: 'imported' as const, at: '2026-09-12T01:00:02Z', title: 'M301.WEBDL', mediaId: '301', quality: 'WEBDL-1080p', qualityInfo: { id: 3, name: 'WEBDL-1080p', source: 'webdl', resolution: 1080, modifier: 'none' }, customFormatScore: 200 },
                            // Movie 302: dual skew sequence imp1(t0) -> del1(t0+1s) -> imp2(t0+2m) -> del2(t0+2m1s).
                            { id: '302-imp1', service: 'radarr', event: 'imported' as const, at: '2026-09-12T02:00:00Z', title: 'M302.Imp1.WEBDL', mediaId: '302', quality: 'WEBDL-1080p', qualityInfo: { id: 3, name: 'WEBDL-1080p', source: 'webdl', resolution: 1080, modifier: 'none' }, customFormatScore: 100 },
                            { id: '302-imp2', service: 'radarr', event: 'imported' as const, at: '2026-09-12T02:02:00Z', title: 'M302.Imp2.WEBDL', mediaId: '302', quality: 'WEBDL-1080p', qualityInfo: { id: 3, name: 'WEBDL-1080p', source: 'webdl', resolution: 1080, modifier: 'none' }, customFormatScore: 250 },
                            // Movie 303: oldest import right at the end of a non-truncated 100-item stream.
                            { id: '303-imp', service: 'radarr', event: 'imported' as const, at: '2026-09-12T00:10:02Z', title: 'M303.WEBDL', mediaId: '303', quality: 'WEBDL-1080p', qualityInfo: { id: 3, name: 'WEBDL-1080p', source: 'webdl', resolution: 1080, modifier: 'none' }, customFormatScore: 150 }
                        ]
                    };
                }
                return {
                    total: 6,
                    items: [
                        // Movie 301: two tied deletions at t=0 + one forward deletion at t=3s.
                        { id: '301-d1', service: 'radarr', event: 'deleted' as const, at: '2026-09-12T01:00:00Z', title: 'M301.Bluray.A', mediaId: '301', quality: 'Bluray-1080p', qualityInfo: { id: 7, name: 'Bluray-1080p', source: 'bluray', resolution: 1080, modifier: 'none' }, customFormatScore: 0, reason: 'Upgrade' },
                        { id: '301-d2', service: 'radarr', event: 'deleted' as const, at: '2026-09-12T01:00:00Z', title: 'M301.Bluray.B', mediaId: '301', quality: 'Bluray-1080p', qualityInfo: { id: 7, name: 'Bluray-1080p', source: 'bluray', resolution: 1080, modifier: 'none' }, customFormatScore: 0, reason: 'Upgrade' },
                        { id: '301-d3', service: 'radarr', event: 'deleted' as const, at: '2026-09-12T01:00:03Z', title: 'M301.Bluray.After', mediaId: '301', quality: 'Bluray-1080p', qualityInfo: { id: 7, name: 'Bluray-1080p', source: 'bluray', resolution: 1080, modifier: 'none' }, customFormatScore: 0, reason: 'Upgrade' },
                        // Movie 302: del1 at t0+1s, del2 at t0+2m1s.
                        { id: '302-d1', service: 'radarr', event: 'deleted' as const, at: '2026-09-12T02:00:01Z', title: 'M302.Del1.Bluray', mediaId: '302', quality: 'Bluray-1080p', qualityInfo: { id: 7, name: 'Bluray-1080p', source: 'bluray', resolution: 1080, modifier: 'none' }, customFormatScore: 0, reason: 'Upgrade' },
                        { id: '302-d2', service: 'radarr', event: 'deleted' as const, at: '2026-09-12T02:02:01Z', title: 'M302.Del2.Bluray', mediaId: '302', quality: 'Bluray-1080p', qualityInfo: { id: 7, name: 'Bluray-1080p', source: 'bluray', resolution: 1080, modifier: 'none' }, customFormatScore: 100, reason: 'Upgrade' },
                        // Movie 303: preceding deletion at 00:10:00Z (2s before oldest import in non-truncated 100-import stream).
                        { id: '303-d1', service: 'radarr', event: 'deleted' as const, at: '2026-09-12T00:10:00Z', title: 'M303.Bluray', mediaId: '303', quality: 'Bluray-1080p', qualityInfo: { id: 7, name: 'Bluray-1080p', source: 'bluray', resolution: 1080, modifier: 'none' }, customFormatScore: 0, reason: 'Upgrade' }
                    ]
                };
            }
        } as unknown as ServiceAdapter;

        const out = await buildGetProfileIssues([skewAdapter], { detail: 'full', limit: 20 }, []);
        const dgs = out.items.filter(i => i.kind === 'cf_score_downgrade');
        // Movie 301 skipped; Movie 302 yields both skewed pairs (Del1->Imp1, Del2->Imp2); Movie 303 survives non-truncated 100-item stream!
        expect(dgs.map(d => [d.downgrade?.previous.title, d.downgrade?.replacement.title])).toEqual([
            ['M302.Del2.Bluray', 'M302.Imp2.WEBDL'],
            ['M302.Del1.Bluray', 'M302.Imp1.WEBDL'],
            ['M303.Bluray', 'M303.WEBDL']
        ]);

        // 3. Fenced profile miss preserves fence (never unfences into model-facing note).
        const fencedMiss = '<<untrusted:sonarr.qualityProfile>>Bad \\u003eTag\\u003c<</>>';
        const missRes = await buildGetProfileIssues([skewAdapter], { detail: 'full', limit: 20, profile: fencedMiss }, []);
        expect(missRes.note).toContain(fencedMiss);
        expect(missRes.note).not.toContain('Bad >Tag<');
    });
});
