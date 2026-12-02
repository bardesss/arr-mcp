export type Confidence = 'certain' | 'likely';

export type FindingKind =
    | 'unreachable_floor'
    | 'knife_edge_floor'
    | 'subset_format_scored'
    | 'language_preferred_not_required'
    | 'dialect_sibling_missing'
    | 'cf_downgrade_risk'
    | 'cf_score_downgrade'
    | 'profilarr_drift';

/** The one edit `fix_profile` can make for a finding, as data rather than the prose in `remedy`. */
type ProfileChange = { minFormatScore: number };

export type Finding = {
    kind: FindingKind;
    confidence: Confidence;
    detail: string;
    remedy: string;
    /** Only on a `certain` floor finding, whose fix the arithmetic proves. Never sent to a client. */
    change?: ProfileChange;
};

type FormatItem = { name: string; score: number };
export type ProfileInput = { name: string; minFormatScore: number; formatItems: FormatItem[] };

/**
 * An upper bound, not an achievable score: two custom formats may be mutually
 * exclusive. Every rule below only fires when even the bound fails, so the
 * approximation can never produce a false positive.
 */
export function positiveTotal(profile: ProfileInput): number {
    return profile.formatItems.reduce((sum, f) => (f.score > 0 ? sum + f.score : sum), 0);
}

/**
 * The floor `fix_profile` sets: the total less the cheapest positive format.
 * A release lacking only that format still passes, so the floor is reachable
 * with room to spare, and it is under the floor it replaces, which is at or
 * over the total.
 *
 * Undefined with fewer than two positive formats: the result would be 0, which
 * drops the only requirement the profile has, and which format to stop
 * requiring is a person's call.
 */
function headroomFloor(profile: ProfileInput): number | undefined {
    const positives = profile.formatItems.filter(f => f.score > 0).map(f => f.score);
    return positives.length < 2 ? undefined : positiveTotal(profile) - Math.min(...positives);
}

export function floorFindings(profile: ProfileInput): Finding[] {
    const total = positiveTotal(profile);
    // One value feeds both the remedy's number and `change`, so they cannot drift.
    const n = headroomFloor(profile);
    const change = n === undefined ? {} : { change: { minFormatScore: n } };
    if (profile.minFormatScore > total) {
        return [{
            kind: 'unreachable_floor',
            confidence: 'certain',
            detail: `\`${profile.name}\` requires a score of ${profile.minFormatScore}, but every custom format it scores adds up to at most ${total}. Nothing can satisfy it.`,
            remedy:
                (n !== undefined
                    ? `lower this profile's minimum custom format score to ${n}, the total less its cheapest format (anything below ${total} is reachable)`
                    : total > 0
                      ? `lower this profile's minimum custom format score below ${total}`
                      : `lower this profile's minimum custom format score to 0 or less`) +
                ', or score the formats that would supply the difference.',
            ...change
        }];
    }
    if (total > 0 && profile.minFormatScore === total) {
        return [{
            kind: 'knife_edge_floor',
            confidence: 'certain',
            detail: `\`${profile.name}\` requires ${profile.minFormatScore}, which is exactly the total of every positive custom format. Each one must match, and a single negative match rejects the release.`,
            remedy:
                n !== undefined
                    ? `lower this profile's minimum custom format score to ${n}, so a release missing its cheapest format still passes.`
                    : `lower this profile's minimum custom format score so it has headroom above the formats you actually require.`,
            ...change
        }];
    }
    return [];
}

type Specification = { implementation: string; negate: boolean; required: boolean; fields: Array<{ name: string; value: unknown }> };
export type CustomFormatInput = { name: string; specifications: Specification[] };

/**
 * The language values of a format that is a pure OR over languages, or
 * undefined for anything else. `required` and `negate` change what the *arr
 * matcher does with a condition, so a format carrying either is not comparable
 * by set inclusion and is left alone.
 */
export function pureLanguageSet(cf: CustomFormatInput): Set<number> | undefined {
    if (cf.specifications.length === 0) return undefined;
    const values = new Set<number>();
    for (const spec of cf.specifications) {
        if (spec.implementation !== 'LanguageSpecification') return undefined;
        if (spec.negate || spec.required) return undefined;
        const raw = spec.fields.find(f => f.name === 'value')?.value;
        if (typeof raw !== 'number') return undefined;
        values.add(raw);
    }
    return values;
}

const isStrictSubset = (a: Set<number>, b: Set<number>): boolean =>
    a.size < b.size && [...a].every(v => b.has(v));

export function subsetFindings(profile: ProfileInput, formats: readonly CustomFormatInput[]): Finding[] {
    const byName = new Map(formats.map(f => [f.name, f]));
    const scored = profile.formatItems.filter(f => f.score > 0);
    const unscored = profile.formatItems.filter(f => f.score === 0);
    const findings: Finding[] = [];
    for (const narrow of scored) {
        const narrowSet = pureLanguageSet(byName.get(narrow.name) ?? { name: narrow.name, specifications: [] });
        if (!narrowSet) continue;
        for (const wide of unscored) {
            const wideSet = pureLanguageSet(byName.get(wide.name) ?? { name: wide.name, specifications: [] });
            if (!wideSet || !isStrictSubset(narrowSet, wideSet)) continue;
            findings.push({
                kind: 'subset_format_scored',
                confidence: 'certain',
                detail: `\`${profile.name}\` scores \`${narrow.name}\`, which matches fewer languages than \`${wide.name}\`. \`${wide.name}\` is scored 0, so releases it would have matched score nothing.`,
                remedy: `score \`${wide.name}\` in this profile instead of \`${narrow.name}\`.`
            });
        }
    }
    return findings;
}

export type LanguageNames = ReadonlyMap<number, string>;

/** Keyed on names, resolved per instance: the id spaces of Radarr and Sonarr
 *  are not guaranteed to align. Confirmed against a live /api/v3/language. */
const DIALECT_SIBLINGS: ReadonlyArray<readonly [string, string]> = [
    ['Dutch', 'Flemish'],
    ['Portuguese', 'Portuguese (Brazil)'],
    ['Spanish', 'Spanish (Latino)']
];

const hasLanguageCondition = (cf: CustomFormatInput | undefined): boolean =>
    (cf?.specifications ?? []).some(s => s.implementation === 'LanguageSpecification');

export function languagePreferenceFindings(profile: ProfileInput, formats: readonly CustomFormatInput[]): Finding[] {
    const byName = new Map(formats.map(f => [f.name, f]));
    const scored = profile.formatItems.filter(f => f.score > 0 && hasLanguageCondition(byName.get(f.name)));
    if (scored.length === 0) return [];
    const withoutLanguage = positiveTotal(profile) - scored.reduce((sum, f) => sum + f.score, 0);
    if (withoutLanguage < profile.minFormatScore) return [];
    const names = scored.map(f => `\`${f.name}\``).join(', ');
    const min = profile.minFormatScore;
    const why =
        min <= 0
            ? 'has no minimum custom format score'
            : `its other formats can reach the minimum of ${min} without them`;
    return [{
        kind: 'language_preferred_not_required',
        confidence: 'likely',
        detail: `\`${profile.name}\` scores ${names}, but ${why}, so a release in any language is still acceptable. It prefers the language rather than requiring it.`,
        remedy: `if the language is meant to be a requirement, raise this profile's minimum custom format score above ${Math.max(withoutLanguage, 0)}, or score a format that matches the other languages negatively.`
    }];
}

export function dialectFindings(profile: ProfileInput, formats: readonly CustomFormatInput[], languages: LanguageNames): Finding[] {
    if (profile.minFormatScore <= 0) return [];
    const byName = new Map(formats.map(f => [f.name, f]));
    const total = positiveTotal(profile);
    const findings: Finding[] = [];
    for (const item of profile.formatItems) {
        if (item.score <= 0) continue;
        // Load-bearing: without it the floor is out of reach, so it gates.
        if (total - item.score >= profile.minFormatScore) continue;
        const values = pureLanguageSet(byName.get(item.name) ?? { name: item.name, specifications: [] });
        if (!values) continue;
        const present = new Set([...values].map(v => languages.get(v)).filter((n): n is string => n !== undefined));
        for (const [a, b] of DIALECT_SIBLINGS) {
            for (const [have, missing] of [[a, b], [b, a]] as const) {
                if (!present.has(have) || present.has(missing)) continue;
                findings.push({
                    kind: 'dialect_sibling_missing',
                    confidence: 'likely',
                    detail: `\`${profile.name}\` requires \`${item.name}\` to reach its minimum score, and that format matches ${have} but not ${missing}. ${missing} releases are rejected outright.`,
                    remedy: `add ${missing} to \`${item.name}\`, or score a format that covers both.`
                });
            }
        }
    }
    return findings;
}
