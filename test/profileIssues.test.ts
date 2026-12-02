import { describe, expect, it } from 'vitest';
import { floorFindings, positiveTotal, pureLanguageSet, subsetFindings, type CustomFormatInput, type ProfileInput } from '../src/tools/profileIssues/rules.ts';
import { dialectFindings, languagePreferenceFindings } from '../src/tools/profileIssues/rules.ts';
import { buildGetProfileIssues, matchArr, registerGetProfileIssues } from '../src/tools/profileIssues/index.ts';

const profile = (over: Partial<ProfileInput>): ProfileInput => ({ name: 'p', minFormatScore: 0, formatItems: [], ...over });

describe('floor rules', () => {
    it('sums only positive scores', () => {
        expect(positiveTotal(profile({ formatItems: [{ name: 'a', score: 500 }, { name: 'b', score: -10000 }] }))).toBe(500);
    });

    it('flags a floor no release can reach', () => {
        const found = floorFindings(profile({ minFormatScore: 1000, formatItems: [{ name: 'a', score: 500 }] }));
        expect(found.map(f => f.kind)).toEqual(['unreachable_floor']);
        expect(found[0]?.confidence).toBe('certain');
    });

    it('flags a floor exactly equal to the achievable total', () => {
        const found = floorFindings(profile({ minFormatScore: 500000, formatItems: [{ name: 'Dutch', score: 500000 }] }));
        expect(found.map(f => f.kind)).toEqual(['knife_edge_floor']);
    });

    it('is quiet when the floor leaves headroom', () => {
        expect(floorFindings(profile({ minFormatScore: 100, formatItems: [{ name: 'a', score: 500 }] }))).toEqual([]);
    });

    it('is quiet on a profile with no floor and no positive scores', () => {
        expect(floorFindings(profile({ minFormatScore: 0, formatItems: [{ name: 'a', score: -10000 }] }))).toEqual([]);
    });

    it('does not fire on mutually exclusive formats that share an upper bound', () => {
        // Two source formats that can never both match. positiveTotal is an upper
        // bound, so a floor below it must not be reported as knife-edge.
        const found = floorFindings(profile({ minFormatScore: 100, formatItems: [{ name: 'Bluray', score: 100 }, { name: 'WEB', score: 100 }] }));
        expect(found).toEqual([]);
    });
});

const lang = (name: string, values: number[]): CustomFormatInput => ({
    name,
    specifications: values.map(v => ({ implementation: 'LanguageSpecification', negate: false, required: false, fields: [{ name: 'value', value: v }] }))
});

describe('subset formats', () => {
    it('reads a pure language format as a value set', () => {
        expect([...(pureLanguageSet(lang('x', [7, 19])) ?? [])]).toEqual([7, 19]);
    });

    it('refuses to read a format with a release title condition', () => {
        expect(pureLanguageSet({ name: 'x', specifications: [{ implementation: 'ReleaseTitleSpecification', negate: false, required: false, fields: [{ name: 'value', value: 'NL' }] }] })).toBeUndefined();
    });

    it('refuses to read a negated language format', () => {
        expect(pureLanguageSet({ name: 'x', specifications: [{ implementation: 'LanguageSpecification', negate: true, required: false, fields: [{ name: 'value', value: 7 }] }] })).toBeUndefined();
    });

    it('refuses to read a required language format', () => {
        expect(pureLanguageSet({ name: 'x', specifications: [{ implementation: 'LanguageSpecification', negate: false, required: true, fields: [{ name: 'value', value: 7 }] }] })).toBeUndefined();
    });

    it('refuses to read a language format whose value is not a number', () => {
        expect(pureLanguageSet({ name: 'x', specifications: [{ implementation: 'LanguageSpecification', negate: false, required: false, fields: [{ name: 'value', value: 'dutch' }] }] })).toBeUndefined();
    });

    it('refuses to read a format with no conditions at all', () => {
        expect(pureLanguageSet({ name: 'x', specifications: [] })).toBeUndefined();
    });

    it('flags scoring the narrower of two language formats', () => {
        const formats = [lang('Dutch', [7]), lang('Language: Dutch', [7, 19])];
        const found = subsetFindings(profile({ name: 'HD-2160p', minFormatScore: 500000, formatItems: [{ name: 'Dutch', score: 500000 }, { name: 'Language: Dutch', score: 0 }] }), formats);
        expect(found.map(f => f.kind)).toEqual(['subset_format_scored']);
        expect(found[0]?.detail).toContain('Language: Dutch');
    });

    it('is quiet when the wider format is the one scored', () => {
        const formats = [lang('Dutch', [7]), lang('Language: Dutch', [7, 19])];
        expect(subsetFindings(profile({ formatItems: [{ name: 'Dutch', score: 0 }, { name: 'Language: Dutch', score: 500 }] }), formats)).toEqual([]);
    });

    it('is quiet when the two sets are equal', () => {
        const formats = [lang('A', [7]), lang('B', [7])];
        expect(subsetFindings(profile({ formatItems: [{ name: 'A', score: 500 }, { name: 'B', score: 0 }] }), formats)).toEqual([]);
    });
});

const NAMES = new Map([[7, 'Dutch'], [19, 'Flemish'], [1, 'English']]);

describe('likely rules', () => {
    it('flags a language scored but not required', () => {
        const found = languagePreferenceFindings(
            profile({ name: 'HD-2160p', minFormatScore: 0, formatItems: [{ name: 'Language: Dutch', score: 1000 }] }),
            [lang('Language: Dutch', [7, 19])]
        );
        expect(found.map(f => f.kind)).toEqual(['language_preferred_not_required']);
        expect(found[0]?.confidence).toBe('likely');
    });

    it('flags a language the other formats can reach the minimum without', () => {
        const found = languagePreferenceFindings(
            profile({
                name: '1080p Balanced',
                minFormatScore: 200000,
                formatItems: [{ name: 'English Audio', score: 10000 }, { name: 'WEB Tier 01', score: 5000000 }]
            }),
            [lang('English Audio', [1])]
        );
        expect(found.map(f => f.kind)).toEqual(['language_preferred_not_required']);
        expect(found[0]?.detail).toContain('200000');
    });

    it('is quiet when the language format is needed to reach the minimum', () => {
        expect(languagePreferenceFindings(
            profile({
                minFormatScore: 200000,
                formatItems: [{ name: 'English Audio', score: 200000 }, { name: 'WEB Tier 01', score: 50000 }]
            }),
            [lang('English Audio', [1])]
        )).toEqual([]);
    });

    it('is quiet when the language formats are only needed together', () => {
        // Either alone can go, but not both: a release must match at least one of them.
        expect(languagePreferenceFindings(
            profile({
                minFormatScore: 100,
                formatItems: [{ name: 'English', score: 100 }, { name: 'Dutch', score: 100 }, { name: 'WEB', score: 50 }]
            }),
            [lang('English', [1]), lang('Dutch', [7])]
        )).toEqual([]);
    });

    it('is quiet on a TRaSH-style preference profile with no language format', () => {
        expect(languagePreferenceFindings(
            profile({ name: 'WEB-2160p', minFormatScore: 0, formatItems: [{ name: 'Bluray Tier 01', score: 1000 }] }),
            [{ name: 'Bluray Tier 01', specifications: [{ implementation: 'ReleaseTitleSpecification', negate: false, required: false, fields: [{ name: 'value', value: 'x' }] }] }]
        )).toEqual([]);
    });

    it('is quiet when a language format is scored negatively', () => {
        // A profile that blocks a language at -10000 on purpose. Deliberate, not a fault.
        expect(languagePreferenceFindings(
            profile({ name: 'HD-1080p', minFormatScore: 0, formatItems: [{ name: 'Language: Dutch', score: -10000 }] }),
            [lang('Language: Dutch', [7, 19])]
        )).toEqual([]);
    });

    it('flags a load-bearing language gate missing its sibling', () => {
        const found = dialectFindings(
            profile({ name: 'HD-2160p', minFormatScore: 500000, formatItems: [{ name: 'Dutch', score: 500000 }] }),
            [lang('Dutch', [7])],
            NAMES
        );
        expect(found.map(f => f.kind)).toEqual(['dialect_sibling_missing']);
        expect(found[0]?.detail).toContain('Flemish');
    });

    it('is quiet when the sibling is present', () => {
        expect(dialectFindings(
            profile({ name: 'p', minFormatScore: 500000, formatItems: [{ name: 'Language: Dutch', score: 500000 }] }),
            [lang('Language: Dutch', [7, 19])],
            NAMES
        )).toEqual([]);
    });

    it('is quiet when the language format is not load-bearing', () => {
        // Floor is reachable without it, so it is a preference not a gate.
        expect(dialectFindings(
            profile({ name: 'p', minFormatScore: 100, formatItems: [{ name: 'Dutch', score: 100 }, { name: 'Other', score: 1000 }] }),
            [lang('Dutch', [7])],
            NAMES
        )).toEqual([]);
    });
});

const fake = (id: string, type: string, url: string) => ({ id, type, url }) as never;

describe('instance join', () => {
    it('matches on normalised url host and port', () => {
        const adapters = [fake('sonarr', 'sonarr', 'http://192.168.1.10:8989/')];
        expect(matchArr({ id: 1, name: 'Whatever', type: 'sonarr', url: 'http://192.168.1.10:8989' }, adapters)?.id).toBe('sonarr');
    });

    it('falls back to a case-insensitive name match', () => {
        const adapters = [fake('sonarr/4k', 'sonarr', 'http://sonarr-4k:8989')];
        expect(matchArr({ id: 1, name: 'Sonarr/4K', type: 'sonarr', url: 'http://different:8989' }, adapters)?.id).toBe('sonarr/4k');
    });

    it('returns undefined rather than guessing', () => {
        const adapters = [fake('sonarr', 'sonarr', 'http://192.168.1.10:8989')];
        expect(matchArr({ id: 1, name: 'Sonarr Anime', type: 'sonarr', url: 'http://sonarr-anime:8989' }, adapters)).toBeUndefined();
    });

    it('never matches across service types', () => {
        const adapters = [fake('radarr', 'radarr', 'http://box:8989')];
        expect(matchArr({ id: 1, name: 'radarr', type: 'sonarr', url: 'http://box:8989' }, adapters)).toBeUndefined();
    });

    it('resolves the url from the instance config when the adapter itself carries none', () => {
        // Real ServiceAdapters carry no url — this is the path they actually
        // take. Both names differ from Profilarr's, so only the host resolved
        // via `instances` can pick out the right one; this fails against a
        // name-only fallback.
        const bareAdapter = (id: string, type: string, instance?: string) => ({ id, type, instance }) as never;
        const instanceConfig = (id: string, type: string, url: string) => ({ id, type, config: { url } }) as never;

        const adapters = [bareAdapter('sonarr', 'sonarr'), bareAdapter('sonarr/4k', 'sonarr', 'sonarr/4k')];
        const instances = [
            instanceConfig('sonarr', 'sonarr', 'http://10.0.0.5:8989'),
            instanceConfig('sonarr/4k', 'sonarr', 'http://10.0.0.6:8989')
        ];

        const found = matchArr(
            { id: 1, name: 'Some Random Name', type: 'sonarr', url: 'http://10.0.0.6:8989' },
            adapters,
            instances
        );
        expect(found?.id).toBe('sonarr/4k');
    });
});

describe('remedy', () => {
    const sonarr = {
        id: 'sonarr',
        type: 'sonarr',
        testConnection: async () => ({ ok: true, service: 'sonarr', latency_ms: 1 }),
        getVersion: async () => '4.0.0',
        readProfileDiagnostics: async () => ({
            profiles: [{ name: 'Any', minFormatScore: 0, formatItems: [{ name: 'English Audio', score: 10000 }] }],
            formats: [lang('English Audio', [1])],
            languages: []
        })
    } as const;

    it('names the arr alongside Profilarr, since Profilarr may not sync the profile', async () => {
        const result = await buildGetProfileIssues([sonarr as never], { detail: 'full', limit: 10 }, []);
        const remedy = result.items.find(i => i.kind === 'language_preferred_not_required')?.remedy;
        expect(remedy).toMatch(/^In Profilarr if it syncs this profile, otherwise in Sonarr, /);
    });

    // Profilarr syncs only Radarr and Sonarr, so a Lidarr profile is Lidarr's own.
    it('checks Lidarr profiles and names only Lidarr in the remedy', async () => {
        const lidarr = {
            id: 'lidarr',
            type: 'lidarr',
            testConnection: async () => ({ ok: true, service: 'lidarr', latency_ms: 1 }),
            getVersion: async () => '3.1.6.5079',
            readProfileDiagnostics: async () => ({
                profiles: [{ id: 1, name: 'Lossless', minFormatScore: 200, formatItems: [{ name: 'FLAC', score: 100 }] }],
                formats: [],
                languages: []
            })
        } as const;
        const result = await buildGetProfileIssues([lidarr as never], { detail: 'full', limit: 10 }, []);
        expect(result.items).toMatchObject([
            { service: 'lidarr', profile: '<<untrusted:lidarr.qualityProfile>>Lossless<</>>', kind: 'unreachable_floor' }
        ]);
        expect(result.items[0]?.remedy).toMatch(/^In Lidarr, /);
    });
});

/**
 * Never called — its only job is to fail `npm run typecheck` if `instances`
 * ever becomes optional again. Omitting it silently reverts `matchArr` to
 * name-only matching, the bug this branch already had to fix once.
 */
function assertInstancesIsRequiredAtCompileTime(): void {
    // @ts-expect-error - `instances` must be required on buildGetProfileIssues
    void buildGetProfileIssues([], { detail: 'minimal', limit: 10 });
    // @ts-expect-error - `instances` must be required on registerGetProfileIssues
    registerGetProfileIssues({} as never, []);
}
void assertInstancesIsRequiredAtCompileTime;

describe('next_steps', () => {
    const arr = (profile: { name: string; minFormatScore: number; formatItems: { name: string; score: number }[] }, profileCount = 1) =>
        ({
            id: 'sonarr',
            type: 'sonarr',
            testConnection: async () => ({ ok: true, service: 'sonarr', latency_ms: 1 }),
            getVersion: async () => '4.0.0',
            readProfileDiagnostics: async () => ({
                profiles: [profile, ...Array.from({ length: profileCount - 1 }, (_, i) => ({ name: `Other ${i}`, minFormatScore: 0, formatItems: [] }))],
                formats: [],
                languages: []
            })
        }) as never;
    const unreachable = { name: 'HD', minFormatScore: 500, formatItems: [{ name: 'A', score: 100 }, { name: 'B', score: 50 }] };
    const profilarr = (count: number) =>
        ({
            id: 'profilarr',
            type: 'profilarr',
            status: async () => ({ version: '2.2.0', databases: [], arrs: [{ id: 1, name: 'sonarr', type: 'sonarr', enabled: true, syncedQualityProfiles: count, drift: null }] }),
            listArrs: async () => [{ id: 1, name: 'sonarr', type: 'sonarr', url: 'http://192.0.2.10:8989' }]
        }) as never;

    it('offers fix_profile for a floor it can fix', async () => {
        const result = await buildGetProfileIssues([arr(unreachable)], { detail: 'full', limit: 10 }, []);
        expect(result.next_steps).toEqual([
            {
                tool: 'fix_profile',
                arguments: { service: 'sonarr', profile: 'HD', finding: 'unreachable_floor' },
                why: 'Lowers the minimum custom format score to 100, so a release missing its cheapest format still passes.'
            }
        ]);
    });

    it('offers nothing for a floor with no proven fix', async () => {
        const one = { name: 'HD', minFormatScore: 500, formatItems: [{ name: 'A', score: 100 }] };
        const result = await buildGetProfileIssues([arr(one)], { detail: 'full', limit: 10 }, []);
        expect(result).not.toHaveProperty('next_steps');
    });

    it('offers nothing where Profilarr syncs every profile, which fix_profile refuses', async () => {
        const result = await buildGetProfileIssues([arr(unreachable), profilarr(1)], { detail: 'full', limit: 10 }, []);
        expect(result).not.toHaveProperty('next_steps');
    });

    it('asks an unreachable Profilarr once, and offers nothing', async () => {
        let reads = 0;
        const down = {
            id: 'profilarr',
            type: 'profilarr',
            status: async () => {
                reads += 1;
                throw new Error('profilarr is down');
            },
            listArrs: async () => []
        } as never;
        const result = await buildGetProfileIssues([arr(unreachable), down], { detail: 'full', limit: 10 }, []);
        expect(result).not.toHaveProperty('next_steps');
        expect(result.degraded).toContain('profilarr');
        expect(reads).toBe(1);
    });

    it('names the instance of a named arr', async () => {
        const named = { ...(arr(unreachable) as object), id: 'sonarr/anime', instance: 'anime' } as never;
        const result = await buildGetProfileIssues([named], { detail: 'full', limit: 10 }, []);
        expect(result.next_steps?.[0]?.arguments).toEqual({ service: 'sonarr', instance: 'anime', profile: 'HD', finding: 'unreachable_floor' });
    });

    it('still offers it where Profilarr syncs only some profiles', async () => {
        const result = await buildGetProfileIssues([arr(unreachable, 3), profilarr(1)], { detail: 'full', limit: 10 }, []);
        expect(result.next_steps).toHaveLength(1);
    });
});

describe('the profile filter', () => {
    const arr = {
        id: 'sonarr',
        type: 'sonarr',
        testConnection: async () => ({ ok: true, service: 'sonarr', latency_ms: 1 }),
        getVersion: async () => '4.0.0',
        readProfileDiagnostics: async () => ({
            profiles: [
                { name: 'HD-1080p', minFormatScore: 500, formatItems: [{ name: 'A', score: 100 }] },
                { name: 'Any', minFormatScore: 0, formatItems: [] }
            ],
            formats: [],
            languages: []
        })
    } as never;

    it('matches a profile name whatever its casing', async () => {
        const result = await buildGetProfileIssues([arr], { detail: 'full', limit: 10, profile: 'hd-1080P' }, []);
        expect(result.items).toMatchObject([
            { profile: '<<untrusted:sonarr.qualityProfile>>HD-1080p<</>>', kind: 'unreachable_floor' }
        ]);
    });

    it('says so when no instance has the profile, and names the ones there are', async () => {
        const result = await buildGetProfileIssues([arr], { detail: 'full', limit: 10, profile: 'Ultra' }, []);
        expect(result.items).toEqual([]);
        expect(result.note).toMatch(
            /no.*quality profile named "Ultra".*<<untrusted:sonarr\.qualityProfile>>Any<<\/>>, <<untrusted:sonarr\.qualityProfile>>HD-1080p<<\/>>/i
        );
    });
});
