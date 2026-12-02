import { fenceText, unfence } from '../../core/fence.ts';
import { instantOf } from '../../core/instant.ts';
import type {
    ArrCustomFormat,
    ArrQualityProfile,
    ArrQualityProfileItem,
    ArrQualityRef,
    HistoryEntry
} from '../../services/types.ts';
import type { Confidence, Finding } from './rules.ts';

type DowngradeRelease = {
    title: string;
    quality?: string;
    source?: string;
    customFormatScore: number;
    customFormats?: string[];
    at: string;
};

export type DowngradeEvidence = {
    mediaId: string;
    episodeId?: string;
    previous: DowngradeRelease;
    replacement: DowngradeRelease;
};

type HistoryDowngradeFinding = Finding & {
    kind: 'cf_score_downgrade';
    /** Raw profile name for internal matching against `opts.profile`, never emitted directly. */
    rawProfile?: string;
    /** Fenced profile display value for `ProfileIssue.profile`, omitted when unavailable or empty. */
    profile?: string;
    profileId?: number;
    downgrade: DowngradeEvidence;
};

export type MediaProfileInfo = {
    profileId?: number;
    /** Fenced display name from `listLibrary()`. */
    profileName?: string;
};

/**
 * Coarse fidelity-ranking source buckets used strictly to decide whether one
 * quality is inherently higher fidelity than another (`isQualityDowngrade`)
 * and to render a human-readable source label. Never used for custom format
 * `SourceSpecification` matching, which uses `SpecSource` below.
 */
type NormalizedSource =
    | 'remux'
    | 'brdisk'
    | 'bluray'
    | 'webdl'
    | 'webrip'
    | 'tv'
    | 'dvd'
    | 'screener'
    | 'cam'
    | 'unknown';

/**
 * Exact service-level source values aligned 1-to-1 with the Radarr, Sonarr and
 * Whisparr `QualitySource` / `Source` enums so distinct values (such as
 * `television` vs `televisionRaw`, or `cam` vs `telesync`) never conflate
 * during `SourceSpecification` evaluation.
 */
type SpecSource =
    | 'cam'
    | 'telesync'
    | 'telecine'
    | 'workprint'
    | 'dvd'
    | 'tv'
    | 'tvraw'
    | 'webdl'
    | 'webrip'
    | 'bluray'
    | 'blurayraw'
    | 'vr'
    | 'unknown';

type NormalizedModifier = 'none' | 'regional' | 'screener' | 'rawhd' | 'brdisk' | 'remux' | 'unknown';

type ClassifiedQuality = {
    name?: string;
    /** Effective source bucket used for quality hierarchy ranking. */
    source: NormalizedSource;
    /** Exact base source matching Radarr/Sonarr/Whisparr `SourceSpecification`. */
    specSource: SpecSource;
    modifier: NormalizedModifier;
    sourceLabel: string;
    resolution?: number;
};

const SOURCE_RANK: Partial<Record<NormalizedSource, number>> = {
    remux: 70,
    brdisk: 65,
    bluray: 60,
    webdl: 50,
    webrip: 40,
    tv: 30,
    dvd: 20,
    screener: 10,
    cam: 5
};

const SOURCE_LABEL: Record<NormalizedSource, string> = {
    remux: 'Remux',
    brdisk: 'BR-DISK',
    bluray: 'Bluray',
    webdl: 'WEB-DL',
    webrip: 'WEBRip',
    tv: 'TV',
    dvd: 'DVD',
    screener: 'Screener',
    cam: 'CAM',
    unknown: 'unknown'
};

/**
 * Per-service numeric values for `SourceSpecification` in custom formats,
 * aligned 1-to-1 with `specs/radarr.json`, `specs/sonarr.json` and
 * `specs/whisparr.json`.
 */
const RADARR_SOURCE_SPEC: Readonly<Record<number, SpecSource>> = {
    1: 'cam',
    2: 'telesync',
    3: 'telecine',
    4: 'workprint',
    5: 'dvd',
    6: 'tv',
    7: 'webdl',
    8: 'webrip',
    9: 'bluray'
};

const SONARR_SOURCE_SPEC: Readonly<Record<number, SpecSource>> = {
    1: 'tv',
    2: 'tvraw',
    3: 'webdl',
    4: 'webrip',
    5: 'dvd',
    6: 'bluray',
    7: 'blurayraw'
};

/** Whisparr V2 inserts `vr` at 7 and places `blurayRaw` at 8 (`specs/whisparr.json`). */
const WHISPARR_SOURCE_SPEC: Readonly<Record<number, SpecSource>> = {
    1: 'tv',
    2: 'tvraw',
    3: 'webdl',
    4: 'webrip',
    5: 'dvd',
    6: 'bluray',
    7: 'vr',
    8: 'blurayraw'
};

/** Radarr `Modifier` enum: 0=none, 1=regional, 2=screener, 3=rawhd, 4=brdisk, 5=remux. */
const RADARR_MODIFIER_SPEC: Readonly<Record<number, NormalizedModifier>> = {
    0: 'none',
    1: 'regional',
    2: 'screener',
    3: 'rawhd',
    4: 'brdisk',
    5: 'remux'
};

function parseResolutionFromName(name: string | undefined): number | undefined {
    if (name === undefined) return undefined;
    const match = /\b(2160|1080|720|576|480)[pi]\b/i.exec(name);
    return match?.[1] === undefined ? undefined : Number(match[1]);
}

function normalizeModifier(modifier: string | undefined, source: string | undefined, name: string | undefined): NormalizedModifier {
    const mod = modifier?.toLowerCase();
    if (mod === 'none') return 'none';
    if (mod === 'regional') return 'regional';
    if (mod === 'screener') return 'screener';
    if (mod === 'rawhd') return 'rawhd';
    if (mod === 'brdisk') return 'brdisk';
    if (mod === 'remux') return 'remux';

    const src = source?.toLowerCase();
    const text = name ?? '';
    if (src === 'blurayraw' || /\bremux\b/i.test(text)) return 'remux';
    if (/\bbr-?disk\b/i.test(text)) return 'brdisk';
    if (/\braw-?hd\b/i.test(text)) return 'rawhd';
    if (/\b(?:dvdscr|screener)\b/i.test(text)) return 'screener';
    if (/\bregional\b/i.test(text)) return 'regional';
    return 'none';
}

function normalizeSpecSource(source: string | undefined, name: string | undefined, service?: string): SpecSource {
    const src = source?.toLowerCase();
    if (src === 'blurayraw') return 'blurayraw';
    if (src === 'bluray') return 'bluray';
    if (src === 'webdl' || src === 'web') return 'webdl';
    if (src === 'webrip') return 'webrip';
    if (src === 'televisionraw') return 'tvraw';
    if (src === 'tv' || src === 'television') return 'tv';
    if (src === 'dvd') return 'dvd';
    if (src === 'cam') return 'cam';
    if (src === 'telesync') return 'telesync';
    if (src === 'telecine') return 'telecine';
    if (src === 'workprint') return 'workprint';
    if (src === 'vr') return 'vr';

    const text = name ?? '';
    if (/\bremux\b/i.test(text)) return service === 'radarr' ? 'bluray' : 'blurayraw';
    if (/\bbr-?disk\b/i.test(text)) return 'bluray';
    if (/\bblu-?ray\b/i.test(text)) return 'bluray';
    if (/\bweb-?dl\b/i.test(text)) return 'webdl';
    if (/\bweb-?rip\b/i.test(text)) return 'webrip';
    if (/\braw-?hd\b/i.test(text)) return service === 'radarr' ? 'tv' : 'tvraw';
    if (/\b(?:hdtv|sdtv|pdtv)\b/i.test(text)) return 'tv';
    if (/\bdvd\b/i.test(text)) return 'dvd';
    if (/\btelesync\b/i.test(text)) return 'telesync';
    if (/\btelecine\b/i.test(text)) return 'telecine';
    if (/\bworkprint\b/i.test(text)) return 'workprint';
    if (/\bcam\b/i.test(text)) return 'cam';
    return 'unknown';
}

function normalizeEffectiveSource(
    source: string | undefined,
    modifier: NormalizedModifier,
    name: string | undefined
): NormalizedSource {
    const src = source?.toLowerCase();
    const text = name ?? '';

    // Radarr DVD-R carries `{ source: "dvd", modifier: "remux" }` and must stay DVD, never Bluray Remux.
    if (src === 'dvd') {
        if (modifier === 'screener' || modifier === 'regional') return 'screener';
        return 'dvd';
    }
    if (modifier === 'remux' && (src === undefined || src === 'bluray' || src === 'blurayraw')) return 'remux';
    if (src === 'blurayraw' || (src === undefined && /\bremux\b/i.test(text))) return 'remux';
    if (modifier === 'brdisk' || /\bbr-?disk\b/i.test(text)) return 'brdisk';
    if (modifier === 'screener' || modifier === 'regional' || /\b(?:dvdscr|screener|regional)\b/i.test(text)) {
        return 'screener';
    }
    if (modifier === 'rawhd') return 'tv';
    if (src === 'bluray' || /\bblu-?ray\b/i.test(text)) return 'bluray';
    if (src === 'webdl' || src === 'web' || /\bweb-?dl\b/i.test(text)) return 'webdl';
    if (src === 'webrip' || /\bweb-?rip\b/i.test(text)) return 'webrip';
    if (src === 'tv' || src === 'television' || src === 'televisionraw' || /\b(?:hdtv|sdtv|pdtv|raw-?hd)\b/i.test(text)) {
        return 'tv';
    }
    if (/\bdvd\b/i.test(text)) return 'dvd';
    if (
        src === 'cam' ||
        src === 'telesync' ||
        src === 'telecine' ||
        src === 'workprint' ||
        /\b(?:cam|telesync|telecine|workprint)\b/i.test(text)
    ) {
        return 'cam';
    }
    return 'unknown';
}

export function classifyQuality(
    input: {
        name?: string | undefined;
        source?: string | undefined;
        resolution?: number | undefined;
        modifier?: string | undefined;
    },
    service?: string
): ClassifiedQuality {
    const modifier = normalizeModifier(input.modifier, input.source, input.name);
    const source = normalizeEffectiveSource(input.source, modifier, input.name);
    const specSource = normalizeSpecSource(input.source, input.name, service);
    const resolution =
        typeof input.resolution === 'number' && input.resolution > 0
            ? input.resolution
            : parseResolutionFromName(input.name);
    return {
        ...(input.name === undefined ? {} : { name: input.name }),
        source,
        specSource,
        modifier,
        sourceLabel: SOURCE_LABEL[source],
        ...(resolution === undefined ? {} : { resolution })
    };
}

/**
 * True when `previous` has strictly better inherent video quality than
 * `replacement`: either a higher resolution, or the same resolution (or
 * unknown resolution) with a higher-fidelity source (e.g. Remux > Bluray >
 * WEB-DL > WEBRip > TV > DVD). A resolution upgrade (such as 1080p Bluray to
 * 2160p WEB-DL) is never treated as a downgrade.
 */
export function isQualityDowngrade(
    previous: ClassifiedQuality,
    replacement: ClassifiedQuality
): { downgraded: boolean; dimension?: 'resolution' | 'source' } {
    if (previous.resolution !== undefined && replacement.resolution !== undefined) {
        if (previous.resolution > replacement.resolution) return { downgraded: true, dimension: 'resolution' };
        if (previous.resolution < replacement.resolution) return { downgraded: false };
    }
    const prevRank = SOURCE_RANK[previous.source];
    const nextRank = SOURCE_RANK[replacement.source];
    if (prevRank !== undefined && nextRank !== undefined && prevRank > nextRank) {
        return { downgraded: true, dimension: 'source' };
    }
    return { downgraded: false };
}

type DimensionConstraint<T> = {
    required: Set<T>;
    excluded: Set<T>;
    optional: Set<T>;
    optionalNegated: Set<T>;
    hasUnknownSpec: boolean;
};

type FormatTarget = {
    /** True when every specification is a recognized quality/source/modifier/resolution rule and satisfiable. */
    pure: boolean;
    /** True when required specs within a single-valued dimension contradict each other. */
    unsatisfiable: boolean;
    sources: DimensionConstraint<SpecSource>;
    modifiers: DimensionConstraint<NormalizedModifier>;
    resolutions: DimensionConstraint<number>;
    heuristicSources: Set<NormalizedSource>;
};

function emptyDimension<T>(): DimensionConstraint<T> {
    return {
        required: new Set(),
        excluded: new Set(),
        optional: new Set(),
        optionalNegated: new Set(),
        hasUnknownSpec: false
    };
}

function decodeSourceSpec(value: unknown, service: string): SpecSource | undefined {
    if (typeof value === 'number') {
        const table =
            service === 'radarr'
                ? RADARR_SOURCE_SPEC
                : service === 'whisparr'
                  ? WHISPARR_SOURCE_SPEC
                  : SONARR_SOURCE_SPEC;
        return table[value];
    }
    if (typeof value === 'string') {
        const src = normalizeSpecSource(value, undefined, service);
        return src === 'unknown' ? undefined : src;
    }
    return undefined;
}

function decodeModifierSpec(value: unknown): NormalizedModifier | undefined {
    if (typeof value === 'number') return RADARR_MODIFIER_SPEC[value];
    if (typeof value === 'string') {
        const lower = value.toLowerCase();
        if (lower === 'none' || lower === 'regional' || lower === 'screener' || lower === 'rawhd' || lower === 'brdisk' || lower === 'remux') {
            return lower;
        }
    }
    return undefined;
}

function heuristicSourceFromName(name: string): NormalizedSource | undefined {
    const trimmed = name.trim().toLowerCase();
    // Only match clean source/modifier labels (e.g. "Remux", "1080p Remux",
    // "Bluray", "2160p Bluray", "BR-DISK", "WEB-DL", "WEBRip"), not codec/ban-list
    // CFs like "Banned UHD Bluray" or "x265 (Bluray)".
    if (/^(?:(?:2160p|1080p|720p|576p|480p|4k|uhd|hd)\s+)?remux(?:\s+(?:2160p|1080p|720p|4k|uhd|hd))?$/.test(trimmed)) {
        return 'remux';
    }
    if (/^(?:(?:2160p|1080p|720p|4k|uhd|hd)\s+)?br-?disk$/.test(trimmed)) return 'brdisk';
    if (/^(?:(?:2160p|1080p|720p|576p|480p|4k|uhd|hd)\s+)?blu-?ray$/.test(trimmed)) return 'bluray';
    if (/^(?:(?:2160p|1080p|720p|576p|480p|4k|uhd|hd)\s+)?web-?dl$/.test(trimmed)) return 'webdl';
    if (/^(?:(?:2160p|1080p|720p|576p|480p|4k|uhd|hd)\s+)?web-?rip$/.test(trimmed)) return 'webrip';
    return undefined;
}

function addConstraint<T>(dim: DimensionConstraint<T>, value: T, required: boolean, negate: boolean): void {
    if (required && !negate) dim.required.add(value);
    else if (required && negate) dim.excluded.add(value);
    else if (!required && !negate) dim.optional.add(value);
    else dim.optionalNegated.add(value);
}

function hasDimensionSpecs<T>(dim: DimensionConstraint<T>): boolean {
    return (
        dim.required.size > 0 ||
        dim.excluded.size > 0 ||
        dim.optional.size > 0 ||
        dim.optionalNegated.size > 0 ||
        dim.hasUnknownSpec
    );
}

function isDimensionUnsatisfiable<T>(dim: DimensionConstraint<T>): boolean {
    if (dim.required.size > 1) return true;
    for (const req of dim.required) {
        if (dim.excluded.has(req)) return true;
    }
    return false;
}

/**
 * Mirrors upstream Radarr/Sonarr `SpecificationMatchesGroup.Matches`:
 * `Matches.All(m => !m.Key.Required || m.Value) && Matches.Any(m => m.Value)`.
 *
 * When a required spec (positive or negated) passes, `Any(m => m.Value)` is
 * already satisfied even if optional siblings in the same implementation group
 * do not match. Optional specs only gate the group when there are no required
 * specs in that implementation group.
 */
function matchesDimension<T>(
    dim: DimensionConstraint<T>,
    actual: T | undefined,
    mode: 'exact' | 'possible'
): boolean {
    if (!hasDimensionSpecs(dim)) return true;
    if (isDimensionUnsatisfiable(dim)) return false;
    if (actual === undefined) return mode === 'possible';

    for (const req of dim.required) {
        if (actual !== req) return false;
    }
    if (dim.excluded.has(actual)) return false;

    if (dim.hasUnknownSpec) return mode === 'possible';
    if (dim.required.size > 0 || dim.excluded.size > 0) return true;

    if (dim.optional.has(actual)) return true;
    for (const neg of dim.optionalNegated) {
        if (actual !== neg) return true;
    }
    return false;
}

function hasAnyDimension(target: FormatTarget): boolean {
    return (
        hasDimensionSpecs(target.sources) ||
        hasDimensionSpecs(target.modifiers) ||
        hasDimensionSpecs(target.resolutions)
    );
}

function analyzeCustomFormatTarget(cf: ArrCustomFormat | undefined, name: string, service: string): FormatTarget {
    const sources = emptyDimension<SpecSource>();
    const modifiers = emptyDimension<NormalizedModifier>();
    const resolutions = emptyDimension<number>();
    const heuristicSources = new Set<NormalizedSource>();

    const specs = cf?.specifications ?? [];
    let pure = specs.length > 0;

    for (const spec of specs) {
        const raw = spec.fields.find(f => f.name === 'value')?.value;
        if (spec.implementation === 'QualityModifierSpecification') {
            const mod = decodeModifierSpec(raw);
            if (mod !== undefined) addConstraint(modifiers, mod, spec.required, spec.negate);
            else {
                modifiers.hasUnknownSpec = true;
                pure = false;
            }
        } else if (spec.implementation === 'SourceSpecification') {
            const src = decodeSourceSpec(raw, service);
            if (src !== undefined) addConstraint(sources, src, spec.required, spec.negate);
            else {
                sources.hasUnknownSpec = true;
                pure = false;
            }
        } else if (spec.implementation === 'ResolutionSpecification') {
            if (typeof raw === 'number' && raw > 0) addConstraint(resolutions, raw, spec.required, spec.negate);
            else {
                resolutions.hasUnknownSpec = true;
                pure = false;
            }
        } else {
            pure = false;
        }
    }

    const unsatisfiable =
        isDimensionUnsatisfiable(sources) ||
        isDimensionUnsatisfiable(modifiers) ||
        isDimensionUnsatisfiable(resolutions);
    if (unsatisfiable) pure = false;

    const target: FormatTarget = { pure, unsatisfiable, sources, modifiers, resolutions, heuristicSources };
    if (!hasAnyDimension(target) && specs.length === 0) {
        const guessed = heuristicSourceFromName(name);
        if (guessed !== undefined) heuristicSources.add(guessed);
    }

    return target;
}

/**
 * Evaluates structured source/modifier/resolution constraints with *arr's AND semantics
 * across different specification implementations.
 */
function matchesStructuredTarget(
    target: FormatTarget,
    quality: ClassifiedQuality,
    mode: 'exact' | 'possible' = 'exact'
): boolean {
    if (target.unsatisfiable || !hasAnyDimension(target)) return false;
    const actualSource = quality.specSource === 'unknown' ? undefined : quality.specSource;
    const actualModifier = quality.modifier === 'unknown' ? undefined : quality.modifier;
    const sourceOk = matchesDimension(target.sources, actualSource, mode);
    const modOk = matchesDimension(target.modifiers, actualModifier, mode);
    const resOk = matchesDimension(target.resolutions, quality.resolution, mode);
    return sourceOk && modOk && resOk;
}

/**
 * Returns `false` only when the format's structured quality dimensions provably
 * exclude `quality`. Formats with no structured dimensions return `true` (could match).
 */
function couldMatchQuality(target: FormatTarget, quality: ClassifiedQuality): boolean {
    if (target.unsatisfiable) return false;
    if (!hasAnyDimension(target)) return true;
    return matchesStructuredTarget(target, quality, 'possible');
}

/**
 * Built-in Sonarr/Radarr profiles ship with `WEB 1080p = [WEBRip-1080p, WEBDL-1080p]`
 * and `DVD = [DVD, Bluray-480p]`. Flagging `[WEBRip, WEBDL]` without an explicit
 * score differential favoring WEBRip over WEB-DL would warn on nearly every standard stack.
 */
function isSubstantialGroupMix(high: ClassifiedQuality, low: ClassifiedQuality): boolean {
    if (high.resolution !== undefined && low.resolution !== undefined && high.resolution > low.resolution) {
        return true;
    }
    if (high.source === 'remux' || high.source === 'brdisk') return true;
    if (high.source === 'bluray') {
        const hd = (high.resolution ?? 0) >= 720 || (low.resolution ?? 0) >= 720;
        return hd || low.source !== 'dvd';
    }
    if (high.source === 'webdl' && (low.source === 'tv' || low.source === 'dvd')) return true;
    return false;
}

type AnalyzedScoredFormat = {
    name: string;
    score: number;
    target: FormatTarget;
};

type QualityScoreBounds = {
    /** Deterministic score every release of this quality receives from pure quality-only CFs. */
    pureScore: number;
    /** Lowest possible CF score for this quality (pure + matching non-pure negatives). */
    minScore: number;
    /** Highest possible CF score for this quality (pure + matching non-pure positives). */
    maxScore: number;
};

function qualityScoreBounds(q: ClassifiedQuality, scored: readonly AnalyzedScoredFormat[]): QualityScoreBounds {
    let pureScore = 0;
    let minScore = 0;
    let maxScore = 0;

    for (const cf of scored) {
        if (cf.target.unsatisfiable) continue;
        if (cf.target.pure) {
            if (matchesStructuredTarget(cf.target, q, 'exact')) {
                pureScore += cf.score;
                minScore += cf.score;
                maxScore += cf.score;
            } else if (matchesStructuredTarget(cf.target, q, 'possible')) {
                // Missing quality metadata (such as resolution=0 on Raw-HD/DVD) cannot prove a miss;
                // include the possible match in the adverse bound so `certain` never overclaims.
                if (cf.score < 0) minScore += cf.score;
                else if (cf.score > 0) maxScore += cf.score;
            }
            continue;
        }
        if (cf.score < 0 && couldMatchQuality(cf.target, q)) {
            minScore += cf.score;
        } else if (cf.score > 0 && couldMatchQuality(cf.target, q)) {
            maxScore += cf.score;
        }
    }

    return { pureScore, minScore, maxScore };
}

type DirectDriver = { name: string; score: number; exact: boolean; pure: boolean };

type PairDifferential = {
    /** Score advantage `low` gains over `high` from pure/deterministic quality CFs alone. */
    pureDelta: number;
    /** Maximum score advantage `low` can gain over `high` from all non-zero CFs combined. */
    maxPotentialDelta: number;
    highBounds: QualityScoreBounds;
    lowBounds: QualityScoreBounds;
    /** Direct source/quality CFs penalizing `high` or boosting `low`. */
    drivers: DirectDriver[];
};

function evaluatePairDifferential(
    high: ClassifiedQuality,
    low: ClassifiedQuality,
    scored: readonly AnalyzedScoredFormat[]
): PairDifferential {
    const highBounds = qualityScoreBounds(high, scored);
    const lowBounds = qualityScoreBounds(low, scored);
    const pureDelta = lowBounds.pureScore - highBounds.pureScore;
    const maxPotentialDelta = lowBounds.maxScore - highBounds.minScore;
    const drivers: DirectDriver[] = [];

    for (const cf of scored) {
        if (cf.target.unsatisfiable) continue;

        if (cf.target.pure) {
            const matchHigh = matchesStructuredTarget(cf.target, high, 'exact');
            const matchLow = matchesStructuredTarget(cf.target, low, 'exact');
            if (matchHigh === matchLow) continue;

            if ((matchHigh && !matchLow && cf.score < 0) || (matchLow && !matchHigh && cf.score > 0)) {
                drivers.push({ name: cf.name, score: cf.score, exact: true, pure: true });
            }
            continue;
        }

        const structuredHigh = hasAnyDimension(cf.target) ? matchesStructuredTarget(cf.target, high, 'possible') : undefined;
        const structuredLow = hasAnyDimension(cf.target) ? matchesStructuredTarget(cf.target, low, 'possible') : undefined;
        const heurHigh = cf.target.heuristicSources.has(high.source);
        const heurLow = cf.target.heuristicSources.has(low.source);

        if (cf.score < 0 && couldMatchQuality(cf.target, high)) {
            if ((structuredHigh === true && structuredLow === false) || (heurHigh && !heurLow)) {
                drivers.push({
                    name: cf.name,
                    score: cf.score,
                    exact: structuredHigh === true && structuredLow === false,
                    pure: false
                });
            }
        } else if (cf.score > 0 && couldMatchQuality(cf.target, low)) {
            if ((structuredLow === true && structuredHigh === false) || (heurLow && !heurHigh)) {
                drivers.push({
                    name: cf.name,
                    score: cf.score,
                    exact: structuredLow === true && structuredHigh === false,
                    pure: false
                });
            }
        }
    }

    return { pureDelta, maxPotentialDelta, highBounds, lowBounds, drivers };
}

/**
 * Static profile analysis for Issue #15: detects quality profiles where quality
 * grouping or negative/differential custom format scores let a lower quality or
 * source outrank a higher one purely on custom format score.
 */
export function downgradeRiskFindings(
    profile: ArrQualityProfile,
    formats: readonly ArrCustomFormat[],
    service: 'radarr' | 'sonarr' | 'whisparr' | 'lidarr',
    adapterId: string = service
): Finding[] {
    if (service === 'lidarr' || profile.items === undefined || profile.items.length === 0) return [];

    const nonZero = profile.formatItems.filter(f => f.score !== 0);
    if (nonZero.length === 0) return [];

    const formatsByName = new Map(formats.map(f => [f.name, f]));
    const analyzed: AnalyzedScoredFormat[] = nonZero.map(f => ({
        name: f.name,
        score: f.score,
        target: analyzeCustomFormatTarget(formatsByName.get(f.name), f.name, service)
    }));

    const fenceProfile =
        profile.name === '' ? 'unnamed profile' : fenceText(profile.name, { service: adapterId, field: 'qualityProfile' });
    // *arr requires newScore > currentScore strictly, so even a 0 setting needs at least +1.
    const minUpgrade = Math.max(1, profile.minUpgradeFormatScore ?? 1);
    const upgradesEnabled = profile.upgradeAllowed !== false;

    const findings: Finding[] = [];
    const flaggedQualities = new Set<string>();

    // Check 1: Mixed quality groups where CF scores act as the tie-breaker.
    for (const item of profile.items) {
        if (!item.allowed || item.items.length < 2) continue;

        // In Radarr and Sonarr (`QualityAllowedByProfileSpecification`), the parent group's
        // `allowed` flag governs every member inside the group regardless of stale child flags.
        const members = item.items
            .filter((sub): sub is ArrQualityProfileItem & { quality: ArrQualityRef } => sub.quality !== undefined)
            .map(sub => ({
                ref: sub.quality,
                classified: classifyQuality(sub.quality, service)
            }));
        if (members.length < 2) continue;

        let bestMatch:
            | {
                  high: ClassifiedQuality;
                  low: ClassifiedQuality;
                  diff: PairDifferential;
                  canReplace: boolean;
                  deterministicDowngrade: boolean;
                  severity: number;
              }
            | undefined;

        for (const a of members) {
            for (const b of members) {
                if (a === b) continue;
                const cmp = isQualityDowngrade(a.classified, b.classified);
                if (!cmp.downgraded) continue;

                const diff = evaluatePairDifferential(a.classified, b.classified, analyzed);
                // If `low` can never satisfy `minFormatScore`, *arr rejects it and it cannot outrank `high`.
                if (diff.lowBounds.maxScore < profile.minFormatScore) continue;
                if (diff.maxPotentialDelta <= 0) continue;

                // Per upstream Radarr/Sonarr `UpgradableSpecification.cs`, same-tier custom format
                // upgrades always require `currentCustomFormatScore < cutoffFormatScore`, regardless
                // of whether the group sits below the quality cutoff.
                const highBelowCutoff =
                    profile.cutoffFormatScore === undefined ||
                    diff.highBounds.minScore < profile.cutoffFormatScore;
                const guaranteedHighBelowCutoff =
                    profile.cutoffFormatScore !== undefined &&
                    diff.highBounds.maxScore < profile.cutoffFormatScore;
                const canReplace = upgradesEnabled && highBelowCutoff && diff.maxPotentialDelta >= minUpgrade;

                const substantial = isSubstantialGroupMix(a.classified, b.classified);
                const hasDirectDriver = diff.drivers.length > 0;

                if (!hasDirectDriver && !(substantial && canReplace)) continue;
                if (hasDirectDriver && upgradesEnabled && !canReplace && diff.pureDelta <= 0) continue;

                const hasPureExactDriver = diff.drivers.some(d => d.exact && d.pure);
                // Worst-case bounds ensure conditional CFs or missing quality metadata cannot reverse a `certain` claim.
                const guaranteedDelta = diff.lowBounds.minScore - diff.highBounds.maxScore;
                const lowGuaranteedReachable = diff.lowBounds.minScore >= profile.minFormatScore;
                const deterministicDowngrade = upgradesEnabled
                    ? canReplace &&
                      guaranteedHighBelowCutoff &&
                      guaranteedDelta >= minUpgrade &&
                      lowGuaranteedReachable &&
                      hasPureExactDriver
                    : guaranteedDelta >= 1 && lowGuaranteedReachable && hasPureExactDriver;

                const severity =
                    (deterministicDowngrade ? 2000 : diff.pureDelta >= minUpgrade ? 1000 : hasDirectDriver ? 500 : 100) +
                    ((a.classified.resolution ?? 0) - (b.classified.resolution ?? 0)) +
                    ((SOURCE_RANK[a.classified.source] ?? 0) - (SOURCE_RANK[b.classified.source] ?? 0));

                if (bestMatch === undefined || severity > bestMatch.severity) {
                    bestMatch = {
                        high: a.classified,
                        low: b.classified,
                        diff,
                        canReplace,
                        deterministicDowngrade,
                        severity
                    };
                }
            }
        }

        if (bestMatch === undefined) continue;

        const groupLabel =
            item.name === undefined || item.name === ''
                ? 'unnamed quality group'
                : fenceText(item.name, { service: adapterId, field: 'qualityGroup' });
        const highLabel = bestMatch.high.name ?? bestMatch.high.sourceLabel;
        const lowLabel = bestMatch.low.name ?? bestMatch.low.sourceLabel;
        flaggedQualities.add(highLabel.toLowerCase());

        const confidence: Confidence = bestMatch.deterministicDowngrade ? 'certain' : 'likely';

        const driverText =
            bestMatch.diff.drivers.length > 0
                ? ` and scores ${bestMatch.diff.drivers
                      .map(d => `${fenceText(d.name, { service: adapterId, field: 'customFormat' })} at ${d.score}`)
                      .join(', ')}`
                : '';
        const actionText = bestMatch.canReplace
            ? `so ${lowLabel} (${bestMatch.low.sourceLabel}) can outrank and replace ${highLabel} (${bestMatch.high.sourceLabel}) purely on custom format score`
            : `so ${lowLabel} (${bestMatch.low.sourceLabel}) can outrank ${highLabel} (${bestMatch.high.sourceLabel}) on custom format score alone`;

        findings.push({
            kind: 'cf_downgrade_risk',
            confidence,
            detail: `${fenceProfile} groups ${highLabel} (${bestMatch.high.sourceLabel}) with ${lowLabel} (${bestMatch.low.sourceLabel}) in ${groupLabel}${driverText}, ${actionText}.`,
            remedy: `separate ${highLabel} and ${lowLabel} into distinct priority tiers, or adjust custom format scores so lower sources cannot outscore higher ones.`
        });
    }

    // Check 2: Enabled higher quality rendered unreachable by a pure negative quality/source CF
    // while a lower enabled quality remains reachable under quality-compatible positive CFs.
    const enabledQualities: ClassifiedQuality[] = [];
    for (const item of profile.items) {
        if (!item.allowed) continue;
        if (item.quality !== undefined) {
            enabledQualities.push(classifyQuality(item.quality, service));
        }
        for (const sub of item.items) {
            if (sub.quality !== undefined) enabledQualities.push(classifyQuality(sub.quality, service));
        }
    }

    const pureNegatives = analyzed.filter(f => f.score < 0 && f.target.pure);

    for (const high of enabledQualities) {
        const highLabel = high.name ?? high.sourceLabel;
        if (flaggedQualities.has(highLabel.toLowerCase())) continue;

        const matchingNegs = pureNegatives.filter(n => matchesStructuredTarget(n.target, high, 'exact'));
        if (matchingNegs.length === 0) continue;

        const highBounds = qualityScoreBounds(high, analyzed);
        if (highBounds.maxScore >= profile.minFormatScore) continue;

        let reachableLower: { quality: ClassifiedQuality; bounds: QualityScoreBounds } | undefined;
        for (const low of enabledQualities) {
            if (!isQualityDowngrade(high, low).downgraded) continue;
            const lowBounds = qualityScoreBounds(low, analyzed);
            if (lowBounds.maxScore < profile.minFormatScore) continue;
            // Prefer a lower quality whose worst-case score still meets minFormatScore.
            if (reachableLower === undefined || lowBounds.minScore > reachableLower.bounds.minScore) {
                reachableLower = { quality: low, bounds: lowBounds };
            }
        }
        if (reachableLower === undefined) continue;

        flaggedQualities.add(highLabel.toLowerCase());
        const lowLabel = reachableLower.quality.name ?? reachableLower.quality.sourceLabel;
        const cfText = matchingNegs
            .map(n => `${fenceText(n.name, { service: adapterId, field: 'customFormat' })} (${n.score})`)
            .join(', ');
        const confidence: Confidence = reachableLower.bounds.minScore >= profile.minFormatScore ? 'certain' : 'likely';
        findings.push({
            kind: 'cf_downgrade_risk',
            confidence,
            detail: `${fenceProfile} enables ${highLabel} (${high.sourceLabel}) but scores ${cfText}, leaving its maximum score (${highBounds.maxScore}) below minFormatScore (${profile.minFormatScore}) while ${lowLabel} (${reachableLower.quality.sourceLabel}) stays reachable.`,
            remedy: `raise the custom format score for ${highLabel}, disable ${highLabel} in this profile if it is unwanted, or lower minFormatScore.`
        });
    }

    return findings;
}

/**
 * Priority tier index and effective enabled status of a quality inside
 * `profile.items` (0 = lowest priority, higher index = higher priority).
 * All qualities inside one group share the same tier index and inherit the
 * parent group's `allowed` flag (matching Radarr and Sonarr).
 */
function qualityTierInfo(
    profile: ArrQualityProfile,
    info: { id?: number | undefined; name?: string | undefined }
): { index: number; allowed: boolean } | undefined {
    if (profile.items === undefined) return undefined;
    const lowerName = info.name?.toLowerCase();

    const matches = (q: ArrQualityRef | undefined): boolean => {
        if (q === undefined) return false;
        if (info.id !== undefined && q.id !== undefined && q.id === info.id) return true;
        return lowerName !== undefined && q.name.toLowerCase() === lowerName;
    };

    for (let i = 0; i < profile.items.length; i += 1) {
        const item = profile.items[i]!;
        if (matches(item.quality)) return { index: i, allowed: item.allowed };
        if (item.items.some(s => matches(s.quality))) return { index: i, allowed: item.allowed };
    }
    return undefined;
}

const UPGRADE_PAIR_FORWARD_MS = 5 * 60_000;
const UPGRADE_PAIR_SKEW_MS = 5_000;

function isUpgradeDeletion(entry: HistoryEntry): boolean {
    if (entry.event !== 'deleted' || entry.reason === undefined) return false;
    return unfence(entry.reason).trim().toLowerCase() === 'upgrade';
}

function itemKeyOf(entry: HistoryEntry, service: 'radarr' | 'sonarr'): string | undefined {
    if (entry.mediaId === undefined) return undefined;
    if (service === 'sonarr') {
        if (entry.episodeId === undefined) return undefined;
        return `${entry.mediaId}:${entry.episodeId}`;
    }
    return entry.mediaId;
}

function oldestFirst(a: HistoryEntry, b: HistoryEntry): number {
    const diff = instantOf(a.at) - instantOf(b.at);
    if (diff !== 0) return diff;
    const idA = Number(a.id);
    const idB = Number(b.id);
    if (Number.isFinite(idA) && Number.isFinite(idB) && idA !== idB) return idA - idB;
    return a.id.localeCompare(b.id);
}

/**
 * Pairs each `imported` row with its nearest preceding unmatched `deleted`
 * (`reason: "Upgrade"`) row for the same movie or episode (allowing up to 5s of
 * same-transaction timestamp skew), stopping at any intervening import or
 * non-upgrade deletion so stale deletions can never be reused across lifecycles.
 * Keeps only pairs where custom format score increased while inherent quality
 * or source went down.
 */
export function pairUpgradeDowngrades(
    entries: readonly HistoryEntry[],
    service: 'radarr' | 'sonarr'
): Array<{
    mediaId: string;
    episodeId?: string;
    previous: HistoryEntry;
    replacement: HistoryEntry;
    prevClassified: ClassifiedQuality;
    nextClassified: ClassifiedQuality;
}> {
    const byKey = new Map<string, HistoryEntry[]>();
    for (const entry of entries) {
        if (entry.event !== 'deleted' && entry.event !== 'imported') continue;
        const key = itemKeyOf(entry, service);
        if (key === undefined) continue;
        const bucket = byKey.get(key) ?? [];
        bucket.push(entry);
        byKey.set(key, bucket);
    }

    const pairs: Array<{
        mediaId: string;
        episodeId?: string;
        previous: HistoryEntry;
        replacement: HistoryEntry;
        prevClassified: ClassifiedQuality;
        nextClassified: ClassifiedQuality;
    }> = [];

    for (const timeline of byKey.values()) {
        timeline.sort(oldestFirst);
        const usedDeletionIds = new Set<string>();
        const matchedPairs = new Map<number, HistoryEntry>();
        const ambiguousImportIndices = new Set<number>();

        // Pass 1: resolve normal-order pairs (nearest preceding Upgrade deletion) first so
        // forward timestamp-skew recovery cannot steal a deletion that belongs to the next import.
        // Also avoid claiming a deletion that sits strictly closer (within 5s) after an earlier
        // unmatched import, reserving it for that import's skew recovery in Pass 2.
        for (let idx = 0; idx < timeline.length; idx += 1) {
            const imp = timeline[idx]!;
            if (imp.event !== 'imported' || imp.mediaId === undefined) continue;

            const impTime = instantOf(imp.at);
            let bestDel: HistoryEntry | undefined;
            let bestDelta = Number.POSITIVE_INFINITY;
            let ambiguousTie = false;

            for (let j = idx - 1; j >= 0; j -= 1) {
                const ev = timeline[j]!;
                if (ev.event === 'imported' || !isUpgradeDeletion(ev) || usedDeletionIds.has(ev.id)) break;
                const evTime = instantOf(ev.at);
                const delta = impTime - evTime;
                if (delta > UPGRADE_PAIR_FORWARD_MS) break;
                if (delta < 0) continue;

                // If the event immediately before `ev` (ignoring earlier Upgrade deletions) is an
                // unmatched import within 5s whose distance to `ev` is strictly smaller than `delta`,
                // leave `ev` for Pass 2 skew pairing with that earlier import.
                const prevIdx = j - 1;
                if (
                    prevIdx >= 0 &&
                    timeline[prevIdx]!.event === 'imported' &&
                    !matchedPairs.has(prevIdx) &&
                    !ambiguousImportIndices.has(prevIdx)
                ) {
                    const prevSkew = evTime - instantOf(timeline[prevIdx]!.at);
                    if (prevSkew >= 0 && prevSkew <= UPGRADE_PAIR_SKEW_MS && prevSkew < delta) {
                        continue;
                    }
                }

                if (delta < bestDelta) {
                    bestDelta = delta;
                    bestDel = ev;
                    ambiguousTie = false;
                } else if (delta === bestDelta) {
                    ambiguousTie = true;
                }
            }

            if (ambiguousTie) {
                ambiguousImportIndices.add(idx);
            } else if (bestDel !== undefined) {
                usedDeletionIds.add(bestDel.id);
                matchedPairs.set(idx, bestDel);
            }
        }

        // Pass 2: recover same-transaction forward skew (up to 5s) only for still-unmatched,
        // non-ambiguous imports and unclaimed deletions, stopping at any intervening import,
        // non-upgrade deletion, or used deletion.
        for (let idx = 0; idx < timeline.length; idx += 1) {
            if (matchedPairs.has(idx) || ambiguousImportIndices.has(idx)) continue;
            const imp = timeline[idx]!;
            if (imp.event !== 'imported' || imp.mediaId === undefined) continue;

            const impTime = instantOf(imp.at);
            let bestDel: HistoryEntry | undefined;
            let bestSkew = Number.POSITIVE_INFINITY;
            let ambiguousTie = false;

            for (let j = idx + 1; j < timeline.length; j += 1) {
                const ev = timeline[j]!;
                if (ev.event === 'imported' || !isUpgradeDeletion(ev) || usedDeletionIds.has(ev.id)) break;
                const skew = instantOf(ev.at) - impTime;
                if (skew > UPGRADE_PAIR_SKEW_MS) break;
                if (skew < 0) continue;
                if (skew < bestSkew) {
                    bestSkew = skew;
                    bestDel = ev;
                    ambiguousTie = false;
                } else if (skew === bestSkew) {
                    ambiguousTie = true;
                }
            }

            if (bestDel !== undefined && !ambiguousTie) {
                usedDeletionIds.add(bestDel.id);
                matchedPairs.set(idx, bestDel);
            }
        }

        for (let idx = 0; idx < timeline.length; idx += 1) {
            const bestDel = matchedPairs.get(idx);
            if (bestDel === undefined) continue;
            const imp = timeline[idx]!;
            if (imp.mediaId === undefined) continue;

            if (
                bestDel.customFormatScore === undefined ||
                imp.customFormatScore === undefined ||
                imp.customFormatScore <= bestDel.customFormatScore
            ) {
                continue;
            }

            const prevClassified = classifyQuality(
                {
                    name: bestDel.qualityInfo?.name ?? bestDel.quality,
                    source: bestDel.qualityInfo?.source,
                    resolution: bestDel.qualityInfo?.resolution,
                    modifier: bestDel.qualityInfo?.modifier
                },
                service
            );
            const nextClassified = classifyQuality(
                {
                    name: imp.qualityInfo?.name ?? imp.quality,
                    source: imp.qualityInfo?.source,
                    resolution: imp.qualityInfo?.resolution,
                    modifier: imp.qualityInfo?.modifier
                },
                service
            );

            if (!isQualityDowngrade(prevClassified, nextClassified).downgraded) continue;

            pairs.push({
                mediaId: imp.mediaId,
                ...(imp.episodeId === undefined ? {} : { episodeId: imp.episodeId }),
                previous: bestDel,
                replacement: imp,
                prevClassified,
                nextClassified
            });
        }
    }

    return pairs;
}

/**
 * Turns candidate history downgrade pairs into `cf_score_downgrade` findings,
 * consulting the item's current quality profile when known.
 *
 * Confidence is capped at `likely` because Radarr and Sonarr compute history
 * custom format scores against the current profile when read (not the score at
 * upgrade time), and revision (PROPER/REPACK) differences are not ruled out.
 */
export function historyDowngradeFindings(
    pairs: ReturnType<typeof pairUpgradeDowngrades>,
    profiles: readonly ArrQualityProfile[],
    profileByMediaId: ReadonlyMap<string, MediaProfileInfo>,
    service: 'radarr' | 'sonarr',
    adapterId: string = service
): HistoryDowngradeFinding[] {
    const profileById = new Map<number, ArrQualityProfile>();
    const profileByName = new Map<string, ArrQualityProfile>();
    for (const p of profiles) {
        if (p.id !== undefined) profileById.set(p.id, p);
        if (p.name !== '') profileByName.set(p.name.toLowerCase(), p);
    }

    const findings: HistoryDowngradeFinding[] = [];

    for (const pair of pairs) {
        const mediaProfile = profileByMediaId.get(pair.mediaId);
        // `unfence` is used solely for internal key lookup against `data.profiles`, never for output.
        const lookupName =
            mediaProfile?.profileName === undefined ? undefined : unfence(mediaProfile.profileName).toLowerCase();
        const profile =
            (mediaProfile?.profileId === undefined ? undefined : profileById.get(mediaProfile.profileId)) ??
            (lookupName === undefined ? undefined : profileByName.get(lookupName));

        const prevScore = pair.previous.customFormatScore!;
        const nextScore = pair.replacement.customFormatScore!;

        if (profile !== undefined) {
            if (profile.upgradeAllowed === false) continue;

            if (nextScore < profile.minFormatScore) continue;

            // Per upstream Radarr/Sonarr `UpgradableSpecification.cs`, same-tier CF score upgrades
            // always stop once `currentCustomFormatScore >= cutoffFormatScore`.
            if (profile.cutoffFormatScore !== undefined && prevScore >= profile.cutoffFormatScore) continue;

            // *arr requires newScore > currentScore strictly, so even a 0 setting needs at least +1.
            const minUpgrade = Math.max(1, profile.minUpgradeFormatScore ?? 1);
            if (nextScore - prevScore < minUpgrade) continue;

            if (profile.items !== undefined && profile.items.length > 0) {
                const prevTier = qualityTierInfo(profile, {
                    id: pair.previous.qualityInfo?.id,
                    name: pair.previous.qualityInfo?.name ?? pair.previous.quality
                });
                const nextTier = qualityTierInfo(profile, {
                    id: pair.replacement.qualityInfo?.id,
                    name: pair.replacement.qualityInfo?.name ?? pair.replacement.quality
                });
                // Automatic *arr upgrades only replace within the same quality tier (`nextTier === prevTier`)
                // when that tier is enabled (`nextTier.allowed`). A higher tier means quality order drove
                // the upgrade; a lower, disabled, or missing tier means a manual grab or later edit.
                if (
                    prevTier === undefined ||
                    nextTier === undefined ||
                    nextTier.index !== prevTier.index ||
                    !nextTier.allowed
                ) {
                    continue;
                }
            }
        }

        const rawFallbackName =
            mediaProfile?.profileName === undefined ? undefined : unfence(mediaProfile.profileName);
        const fencedProfile =
            profile !== undefined
                ? profile.name === ''
                    ? undefined
                    : fenceText(profile.name, { service: adapterId, field: 'qualityProfile' })
                : rawFallbackName === undefined || rawFallbackName === ''
                  ? undefined
                  : fenceText(rawFallbackName, { service: adapterId, field: 'qualityProfile' });
        const profileId = profile?.id;

        const prevQuality = pair.previous.quality ?? pair.prevClassified.name ?? pair.prevClassified.sourceLabel;
        const nextQuality = pair.replacement.quality ?? pair.nextClassified.name ?? pair.nextClassified.sourceLabel;

        const detail =
            profile !== undefined
                ? `Recent upgrade replaced ${pair.previous.title} (${prevQuality}, source: ${pair.prevClassified.sourceLabel}, CF score ${prevScore}) ` +
                  `with ${pair.replacement.title} (${nextQuality}, source: ${pair.nextClassified.sourceLabel}, CF score ${nextScore}) ` +
                  `under current profile ${fencedProfile ?? 'unnamed profile'}, consistent with a custom-format-score downgrade.`
                : `Recent upgrade replaced ${pair.previous.title} (${prevQuality}, source: ${pair.prevClassified.sourceLabel}, CF score ${prevScore}) ` +
                  `with ${pair.replacement.title} (${nextQuality}, source: ${pair.nextClassified.sourceLabel}, CF score ${nextScore})` +
                  (fencedProfile === undefined
                      ? ' (quality profile unavailable)'
                      : ` (reported profile ${fencedProfile} did not match current profile definitions)`) +
                  '; unattributed downgrade observation because current tier, cutoff and upgrade settings could not be verified.';

        const remedy =
            fencedProfile === undefined
                ? `verify the item's quality profile, then separate ${prevQuality} and ${nextQuality} into distinct priority tiers or adjust custom format scores so lower sources cannot outscore higher ones.`
                : `separate ${prevQuality} and ${nextQuality} into distinct priority tiers or adjust custom format scores in ${fencedProfile} so lower sources cannot outscore higher ones.`;

        findings.push({
            kind: 'cf_score_downgrade',
            confidence: 'likely',
            ...(profile !== undefined && profile.name !== '' ? { rawProfile: profile.name } : {}),
            ...(fencedProfile === undefined ? {} : { profile: fencedProfile }),
            ...(profileId === undefined ? {} : { profileId }),
            detail,
            remedy,
            downgrade: {
                mediaId: pair.mediaId,
                ...(pair.episodeId === undefined ? {} : { episodeId: pair.episodeId }),
                previous: {
                    title: pair.previous.title,
                    ...(pair.previous.quality === undefined ? {} : { quality: pair.previous.quality }),
                    source: pair.prevClassified.sourceLabel,
                    customFormatScore: prevScore,
                    ...(pair.previous.customFormats === undefined ? {} : { customFormats: pair.previous.customFormats }),
                    at: pair.previous.at
                },
                replacement: {
                    title: pair.replacement.title,
                    ...(pair.replacement.quality === undefined ? {} : { quality: pair.replacement.quality }),
                    source: pair.nextClassified.sourceLabel,
                    customFormatScore: nextScore,
                    ...(pair.replacement.customFormats === undefined ? {} : { customFormats: pair.replacement.customFormats }),
                    at: pair.replacement.at
                }
            }
        });
    }

    return findings.sort((a, b) => instantOf(b.downgrade.replacement.at) - instantOf(a.downgrade.replacement.at));
}
