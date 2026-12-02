import type { ServiceHttp } from '../core/http.ts';
import type { components as LidarrSchemas } from './generated/lidarr.ts';
import type { components as RadarrSchemas } from './generated/radarr.ts';
import type { components as SonarrSchemas } from './generated/sonarr.ts';
import type { components as WhisparrSchemas } from './generated/whisparr.ts';
import type {
    ArrQualityProfileItem,
    ArrQualityProfileRecord,
    ArrQualityRef,
    ProfileDiagnosticsData
} from './types.ts';

type RawQuality = {
    id?: number;
    name?: string | null;
    source?: string | null;
    resolution?: number | null;
    modifier?: string | null;
};
type RawQualityItem = {
    id?: number;
    name?: string | null;
    quality?: RawQuality | null;
    items?: RawQualityItem[] | null;
    allowed?: boolean;
};
type RawFormatItem = { name?: string | null; score?: number };
type RawProfile = {
    id?: number;
    name?: string | null;
    upgradeAllowed?: boolean;
    cutoff?: number;
    minFormatScore?: number;
    cutoffFormatScore?: number;
    minUpgradeFormatScore?: number;
    items?: RawQualityItem[] | null;
    formatItems?: RawFormatItem[] | null;
};
type RawField = { name?: string | null; value?: unknown };
type RawSpecification = {
    name?: string | null;
    implementation?: string | null;
    negate?: boolean;
    required?: boolean;
    fields?: RawField[] | null;
};
type RawCustomFormat = { name?: string | null; specifications?: RawSpecification[] | null };
type RawLanguage = { id?: number; name?: string | null };

// Compile-time checks that generated OpenAPI resources fit the raw mapper shapes without casts.
type _CheckProfileResources = [
    RadarrSchemas['schemas']['QualityProfileResource'],
    SonarrSchemas['schemas']['QualityProfileResource'],
    WhisparrSchemas['schemas']['QualityProfileResource'],
    LidarrSchemas['schemas']['QualityProfileResource']
] extends RawProfile[]
    ? true
    : never;
type _CheckCustomFormatResources = [
    RadarrSchemas['schemas']['CustomFormatResource'],
    SonarrSchemas['schemas']['CustomFormatResource'],
    WhisparrSchemas['schemas']['CustomFormatResource'],
    LidarrSchemas['schemas']['CustomFormatResource']
] extends RawCustomFormat[]
    ? true
    : never;
const _checkProfiles: _CheckProfileResources = true;
const _checkFormats: _CheckCustomFormatResources = true;
void _checkProfiles;
void _checkFormats;

function mapQualityRef(q: RawQuality | null | undefined): ArrQualityRef | undefined {
    if (q === null || q === undefined) return undefined;
    const name = typeof q.name === 'string' ? q.name : '';
    return {
        ...(typeof q.id === 'number' ? { id: q.id } : {}),
        name,
        ...(typeof q.source === 'string' && q.source !== '' ? { source: q.source } : {}),
        ...(typeof q.resolution === 'number' ? { resolution: q.resolution } : {}),
        ...(typeof q.modifier === 'string' && q.modifier !== '' ? { modifier: q.modifier } : {})
    };
}

function mapQualityItem(item: RawQualityItem): ArrQualityProfileItem {
    const quality = mapQualityRef(item.quality);
    return {
        ...(typeof item.id === 'number' ? { id: item.id } : {}),
        ...(typeof item.name === 'string' && item.name !== '' ? { name: item.name } : {}),
        allowed: item.allowed === true,
        ...(quality === undefined ? {} : { quality }),
        items: (item.items ?? []).map(mapQualityItem)
    };
}

/**
 * The three reads `get_profile_issues` and `get_instance_options` (`detail: "full"`)
 * need from one Radarr, Sonarr, Whisparr or Lidarr: shared because they answer
 * these endpoints identically. GET only; the one profile write is
 * `updateArrQualityProfile` below.
 */
export async function readArrProfileDiagnostics(http: ServiceHttp): Promise<ProfileDiagnosticsData> {
    const [profiles, formats, languages] = await Promise.all([
        http.get<RawProfile[]>(`${http.apiRoot}/qualityprofile`),
        http.get<RawCustomFormat[]>(`${http.apiRoot}/customformat`),
        http.get<RawLanguage[]>(`${http.apiRoot}/language`)
    ]);

    return {
        profiles: profiles.map(p => ({
            ...(typeof p.id === 'number' ? { id: p.id } : {}),
            name: p.name ?? '',
            ...(typeof p.upgradeAllowed === 'boolean' ? { upgradeAllowed: p.upgradeAllowed } : {}),
            ...(typeof p.cutoff === 'number' ? { cutoff: p.cutoff } : {}),
            minFormatScore: p.minFormatScore ?? 0,
            ...(typeof p.cutoffFormatScore === 'number' ? { cutoffFormatScore: p.cutoffFormatScore } : {}),
            ...(typeof p.minUpgradeFormatScore === 'number' ? { minUpgradeFormatScore: p.minUpgradeFormatScore } : {}),
            ...(Array.isArray(p.items) ? { items: p.items.map(mapQualityItem) } : {}),
            formatItems: (p.formatItems ?? [])
                .filter((f): f is RawFormatItem & { name: string } => typeof f.name === 'string')
                .map(f => ({ name: f.name, score: f.score ?? 0 }))
        })),
        formats: formats.map(cf => ({
            name: cf.name ?? '',
            specifications: (cf.specifications ?? []).map(s => ({
                ...(typeof s.name === 'string' && s.name !== '' ? { name: s.name } : {}),
                implementation: s.implementation ?? '',
                negate: s.negate ?? false,
                required: s.required ?? false,
                fields: (s.fields ?? [])
                    .filter((f): f is RawField & { name: string } => typeof f.name === 'string')
                    .map(f => ({ name: f.name, value: f.value }))
            }))
        })),
        languages: languages
            .filter((l): l is RawLanguage & { id: number; name: string } => typeof l.id === 'number' && typeof l.name === 'string')
            .map(l => ({ id: l.id, name: l.name }))
    };
}

/** One quality profile, whole, as the *arr sends it. */
export async function readArrQualityProfile(http: ServiceHttp, id: number): Promise<ArrQualityProfileRecord> {
    return http.get<ArrQualityProfileRecord>(`${http.apiRoot}/qualityprofile/${id}`);
}

/**
 * Sends a profile back to `PUT /qualityprofile/{id}`. Radarr answers 202 with
 * the profile, which nothing here reads; a refusal is a 400 whose
 * `errorMessage` the transport puts in the thrown error.
 */
export async function updateArrQualityProfile(http: ServiceHttp, profile: ArrQualityProfileRecord): Promise<void> {
    await http.put(`${http.apiRoot}/qualityprofile/${profile.id}`, profile, true);
}