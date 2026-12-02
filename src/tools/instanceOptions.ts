import { shownValue } from '../core/pastedUrl.ts';
import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { serviceOf, type ServiceId } from '../config/schema.ts';
import { ServiceError } from '../core/errors.ts';
import { fenceText, unfence } from '../core/fence.ts';
import { logger } from '../core/logger.ts';
import { humanBytes } from '../core/disks.ts';
import { DetailSchema, READ_ONLY, listText, toolInput, type DetailLevel } from '../core/shape.ts';
import {
    hasMediaAdd,
    hasProfileDiagnostics,
    type ArrCustomFormat,
    type ArrLanguage,
    type ArrQualityProfile,
    type ArrQualityProfileItem,
    type ArrQualityRef,
    type ServiceAdapter
} from '../services/types.ts';
import { INSTANCE_PARAM_DESCRIPTION } from './resolveInstance.ts';

type ProfileQualityMember = {
    id?: number;
    name: string;
    source?: string;
    resolution?: number;
    modifier?: string;
};

type ProfileQualityTier = {
    id?: number;
    name: string;
    group?: true;
    qualities?: ProfileQualityMember[];
    source?: string;
    resolution?: number;
    modifier?: string;
};

type CustomFormatCondition = {
    name?: string;
    implementation: string;
    negate: boolean;
    required: boolean;
    fields: Array<{ name: string; value: unknown }>;
};

type ScoredCustomFormat = {
    name: string;
    score: number;
    conditions?: CustomFormatCondition[];
};

type QualityProfileOption = {
    id?: number;
    name: string;
    upgradeAllowed?: boolean;
    cutoff?: number;
    cutoffName?: string;
    minFormatScore?: number;
    cutoffFormatScore?: number;
    minUpgradeFormatScore?: number;
    /** Enabled quality tiers ordered highest priority first. */
    qualities?: ProfileQualityTier[];
    /** Non-zero custom format scores in this profile, strongest first. */
    customFormatScores?: ScoredCustomFormat[];
};

/**
 * The values `add_media` and `update_media` refuse to guess at, plus full
 * quality profile settings when asked with `detail: "full"` or `profile`.
 * Paths, profile names, custom format names and tag labels are the **fenced**
 * display forms: these are for reading, and the raw path is only ever posted
 * back inside the write tools, which resolve it themselves.
 */
type InstanceOptions = {
    instance: string;
    qualityProfiles: QualityProfileOption[];
    /**
     * `unmappedFolders` names folders under this root that the instance
     * associates with no item. Reported here because the root folder read
     * already returns it and dropping it hid the only API-visible trace of a
     * mapping the service has lost. It is a fact, not a fault: a hand-dropped
     * folder and a delete that kept its files look identical from here.
     */
    rootFolders: { path: string; freeSpaceBytes?: number; unmappedFolders?: string[] }[];
    tags: string[];
};

type AdapterFilter = { service?: ServiceId | undefined; instance?: string | undefined };

type InstanceOptionsFilter = AdapterFilter & {
    detail?: DetailLevel | undefined;
    profile?: string | undefined;
    includeConditions?: boolean | undefined;
};

/**
 * The adapters one `service`/`instance` pair names. `instance` is the bare
 * name (`4k`, as `resolveInstance` takes it) or the full id `permissions` lists
 * (`radarr/4k`). One that matches nothing, or that belongs to another service
 * than `service`, is refused with the ids that exist, so the next call is not
 * a second guess.
 */
export function selectAdapters<T extends ServiceAdapter>(adapters: readonly T[], filter: AdapterFilter): T[] {
    const { service, instance } = filter;
    if (instance !== undefined && instance !== '') {
        const wanted = instance.toLowerCase();
        const named = adapters.filter(a => a.id.toLowerCase() === wanted || (a.instance ?? '').toLowerCase() === wanted);
        if (named.length === 0) {
            throw new ServiceError('NotFound', 'arr-mcp', `no instance "${shownValue(instance)}"`, {
                remedy: `Configured: ${adapters.map(a => a.id).join(', ') || 'none'}.`
            });
        }
        const picked = service === undefined ? named : named.filter(a => a.type === service);
        if (picked.length === 0) {
            throw new ServiceError('NotFound', 'arr-mcp', `no instance "${shownValue(instance)}" under ${service}`, {
                remedy: `"${shownValue(instance)}" is ${named.map(a => a.id).join(', ')}. Drop service or change it.`
            });
        }
        return picked;
    }
    return service === undefined ? [...adapters] : adapters.filter(a => a.type === service);
}

function mapQualityMember(q: ArrQualityRef): ProfileQualityMember {
    return {
        ...(q.id === undefined ? {} : { id: q.id }),
        name: q.name,
        ...(q.source === undefined ? {} : { source: q.source }),
        ...(q.resolution === undefined ? {} : { resolution: q.resolution }),
        ...(q.modifier === undefined ? {} : { modifier: q.modifier })
    };
}

/**
 * Enabled qualities and groups from an *arr profile, reversed from the API's
 * lowest-first order to highest-priority-first (matching the *arr UI).
 */
function enabledQualityTiers(items: readonly ArrQualityProfileItem[] | undefined, service: string): ProfileQualityTier[] | undefined {
    if (items === undefined) return undefined;
    const tiers: ProfileQualityTier[] = [];
    for (const item of items) {
        if (!item.allowed) continue;
        if (item.quality !== undefined) {
            tiers.push(mapQualityMember(item.quality));
            continue;
        }
        // In Radarr and Sonarr, the parent group's `allowed` flag governs all members inside it.
        const members = item.items
            .filter(sub => sub.quality !== undefined)
            .map(sub => mapQualityMember(sub.quality!));
        const rawName = item.name ?? (item.id === undefined ? 'group' : `group ${item.id}`);
        tiers.push({
            ...(item.id === undefined ? {} : { id: item.id }),
            name: fenceText(rawName, { service, field: 'qualityGroup' }),
            group: true,
            qualities: members
        });
    }
    return tiers.reverse();
}

/** Resolves a numeric cutoff id against both top-level groups and individual qualities. */
function resolveCutoffName(
    cutoff: number | undefined,
    items: readonly ArrQualityProfileItem[] | undefined,
    service: string
): string | undefined {
    if (cutoff === undefined || items === undefined) return undefined;
    for (const item of items) {
        if (item.quality !== undefined && item.quality.id === cutoff) return item.quality.name;
        if (item.id === cutoff && item.name !== undefined) {
            return fenceText(item.name, { service, field: 'qualityGroup' });
        }
        for (const sub of item.items) {
            if (sub.quality !== undefined && sub.quality.id === cutoff) return sub.quality.name;
        }
    }
    return undefined;
}

function fenceConditionValue(value: unknown, service: string): unknown {
    if (typeof value === 'string') {
        return value === '' ? value : fenceText(value, { service, field: 'conditionField' });
    }
    if (Array.isArray(value)) {
        return value.map(item => fenceConditionValue(item, service));
    }
    if (value !== null && typeof value === 'object') {
        const out = Object.create(null) as Record<string, unknown>;
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
            const fencedKey = k === '' ? k : fenceText(k, { service, field: 'conditionFieldKey' });
            Object.defineProperty(out, fencedKey, {
                value: fenceConditionValue(v, service),
                enumerable: true,
                configurable: true,
                writable: true
            });
        }
        return out;
    }
    return value;
}

function mapFormatConditions(
    cf: ArrCustomFormat | undefined,
    languages: ReadonlyMap<number, string>,
    service: string
): CustomFormatCondition[] | undefined {
    if (cf === undefined) return undefined;
    return cf.specifications.map(s => ({
        ...(s.name === undefined ? {} : { name: fenceText(s.name, { service, field: 'condition' }) }),
        implementation: s.implementation,
        negate: s.negate,
        required: s.required,
        fields: s.fields.map(f => {
            if (s.implementation === 'LanguageSpecification' && f.name === 'value' && typeof f.value === 'number') {
                const lang = languages.get(f.value);
                if (lang !== undefined) return { name: f.name, value: lang };
            }
            return { name: f.name, value: fenceConditionValue(f.value, service) };
        })
    }));
}

function matchesProfileFilter(name: string, id: number | undefined, wanted: string | undefined): boolean {
    if (wanted === undefined) return true;
    if (name.toLowerCase() === wanted) return true;
    return id !== undefined && String(id) === wanted;
}

function toFullProfileOption(
    profile: ArrQualityProfile,
    formatsByName: ReadonlyMap<string, ArrCustomFormat>,
    languages: ReadonlyMap<number, string>,
    service: string,
    includeConditions: boolean
): QualityProfileOption {
    const cutoffName = resolveCutoffName(profile.cutoff, profile.items, service);
    const qualities = enabledQualityTiers(profile.items, service);
    const customFormatScores: ScoredCustomFormat[] = profile.formatItems
        .filter(f => f.score !== 0)
        .sort((a, b) => Math.abs(b.score) - Math.abs(a.score) || a.name.localeCompare(b.name))
        .map(f => {
            const conditions = includeConditions
                ? mapFormatConditions(formatsByName.get(f.name), languages, service)
                : undefined;
            return {
                name: fenceText(f.name, { service, field: 'customFormat' }),
                score: f.score,
                ...(conditions === undefined ? {} : { conditions })
            };
        });

    const displayName =
        profile.name !== ''
            ? fenceText(profile.name, { service, field: 'name' })
            : profile.id !== undefined
              ? `profile ${profile.id}`
              : 'unnamed profile';

    return {
        ...(profile.id === undefined ? {} : { id: profile.id }),
        name: displayName,
        ...(profile.upgradeAllowed === undefined ? {} : { upgradeAllowed: profile.upgradeAllowed }),
        ...(profile.cutoff === undefined ? {} : { cutoff: profile.cutoff }),
        ...(cutoffName === undefined ? {} : { cutoffName }),
        minFormatScore: profile.minFormatScore,
        ...(profile.cutoffFormatScore === undefined ? {} : { cutoffFormatScore: profile.cutoffFormatScore }),
        ...(profile.minUpgradeFormatScore === undefined ? {} : { minUpgradeFormatScore: profile.minUpgradeFormatScore }),
        ...(qualities === undefined ? {} : { qualities }),
        customFormatScores
    };
}

/**
 * Settled per instance, never awaited bare: an instance whose profile list is
 * down is marked degraded and left out, and the others still answer.
 */
export async function buildInstanceOptions(
    adapters: readonly ServiceAdapter[],
    filter: InstanceOptionsFilter,
    markDegraded: (id: string) => void,
    onProfileSeen?: (rawName: string, display: string) => void
): Promise<InstanceOptions[]> {
    const wantFull = filter.detail === 'full' || filter.profile !== undefined;
    const wantedProfile = filter.profile === undefined ? undefined : unfence(filter.profile).trim().toLowerCase();
    const includeConditions = filter.includeConditions === true;

    const rows = await Promise.all(
        selectAdapters(adapters, filter).filter(hasMediaAdd).map(async adapter => {
            try {
                if (wantFull && hasProfileDiagnostics(adapter)) {
                    const [diag, folders, tags] = await Promise.all([
                        adapter.readProfileDiagnostics(),
                        adapter.listRootFolders(),
                        adapter.listTags()
                    ]);
                    for (const p of diag.profiles) {
                        if (p.name !== '') onProfileSeen?.(p.name, fenceText(p.name, { service: adapter.id, field: 'name' }));
                    }
                    const formatsByName = new Map<string, ArrCustomFormat>(diag.formats.map(f => [f.name, f]));
                    const languages = new Map<number, string>(diag.languages.map((l: ArrLanguage) => [l.id, l.name]));
                    const qualityProfiles = diag.profiles
                        .filter(p => matchesProfileFilter(p.name, p.id, wantedProfile))
                        .map(p => toFullProfileOption(p, formatsByName, languages, adapter.id, includeConditions));
                    return [
                        {
                            instance: adapter.id,
                            qualityProfiles,
                            rootFolders: folders.map(f => ({
                                path: f.display,
                                ...(f.freeSpaceBytes === undefined ? {} : { freeSpaceBytes: f.freeSpaceBytes }),
                                ...(f.unmappedFolders === undefined ? {} : { unmappedFolders: f.unmappedFolders })
                            })),
                            tags: tags.map(t => t.display)
                        }
                    ];
                }

                const [profiles, folders, tags] = await Promise.all([
                    adapter.listQualityProfiles(),
                    adapter.listRootFolders(),
                    adapter.listTags()
                ]);
                for (const p of profiles) {
                    if (p.name !== '') onProfileSeen?.(p.name, p.display);
                }
                return [
                    {
                        instance: adapter.id,
                        qualityProfiles: profiles
                            .filter(p => matchesProfileFilter(p.name, p.id, wantedProfile))
                            .map(p => ({ id: p.id, name: p.display })),
                        rootFolders: folders.map(f => ({
                            path: f.display,
                            ...(f.freeSpaceBytes === undefined ? {} : { freeSpaceBytes: f.freeSpaceBytes }),
                            ...(f.unmappedFolders === undefined ? {} : { unmappedFolders: f.unmappedFolders })
                        })),
                        tags: tags.map(t => t.display)
                    }
                ];
            } catch (err) {
                logger.warn({ service: adapter.id, err }, 'add options unavailable; omitting');
                markDegraded(adapter.id);
                return [];
            }
        })
    );
    return rows.flat().sort((a, b) => a.instance.localeCompare(b.instance));
}

const GetInstanceOptionsInput = toolInput({
    service: serviceOf(['radarr', 'sonarr', 'whisparr', 'lidarr']).optional(),
    instance: z.string().optional().describe(INSTANCE_PARAM_DESCRIPTION),
    detail: DetailSchema,
    profile: z.string().trim().min(1).optional().describe('Filter quality profiles by name or id; implies full profile details.'),
    include_conditions: z.boolean().optional().describe('With `detail: "full"` or `profile`, include custom format conditions.')
});

const GetInstanceOptionsOutput = z.looseObject({
    items: z.array(z.unknown()),
    degraded: z.array(z.string()),
    note: z.string().optional()
});

const folderText = (f: InstanceOptions['rootFolders'][number]): string => {
    const notes = [
        ...(f.freeSpaceBytes === undefined ? [] : [`${humanBytes(f.freeSpaceBytes)} free`]),
        ...(f.unmappedFolders === undefined ? [] : [`${f.unmappedFolders.length} unmapped`])
    ];
    return notes.length === 0 ? f.path : `${f.path} (${notes.join(', ')})`;
};

const profileText = (p: QualityProfileOption): string => {
    const parts: string[] = [];
    if (p.upgradeAllowed !== undefined) parts.push(p.upgradeAllowed ? 'upgrades on' : 'upgrades off');
    if (p.cutoffName !== undefined) parts.push(`cutoff ${p.cutoffName}`);
    else if (p.cutoff !== undefined) parts.push(`cutoff #${p.cutoff}`);
    if (p.minFormatScore !== undefined) parts.push(`min CF ${p.minFormatScore}`);
    if (p.cutoffFormatScore !== undefined) parts.push(`cutoff CF ${p.cutoffFormatScore}`);
    if (p.minUpgradeFormatScore !== undefined) parts.push(`min upgrade CF ${p.minUpgradeFormatScore}`);
    if (p.qualities !== undefined) parts.push(`${p.qualities.length} quality tier(s)`);
    if (p.customFormatScores !== undefined && p.customFormatScores.length > 0) {
        parts.push(`${p.customFormatScores.length} scored CF(s)`);
    }
    const idLabel = p.id === undefined ? undefined : String(p.id);
    if (parts.length === 0) return idLabel === undefined ? p.name : `${p.name} (${idLabel})`;
    return idLabel === undefined ? `${p.name} (${parts.join(', ')})` : `${p.name} (${idLabel}: ${parts.join(', ')})`;
};

const optionsLine = (o: InstanceOptions): string =>
    `${o.instance} (profiles: ${o.qualityProfiles.map(profileText).join(', ') || 'none'}; root folders: ${o.rootFolders.map(folderText).join(', ') || 'none'}; tags: ${o.tags.join(', ') || 'none'})`;

export function registerGetInstanceOptions(server: McpServer, adapters: readonly ServiceAdapter[]): void {
    server.registerTool(
        'get_instance_options',
        {
            title: 'Instance options',
            annotations: READ_ONLY,
            description:
                'Quality profiles, root folders and tags of each {{and: radarr=Radarr; sonarr=Sonarr; whisparr=Whisparr; lidarr=Lidarr}} instance: the values add_media and update_media need, so read them here, never guess. For health use get_stack_health. At `detail: "full"` or with `profile`, each quality profile also carries enabled qualities in priority order, upgrade/cutoff settings, custom format score thresholds, non-zero custom format scores, and (with `include_conditions: true`) format conditions. Field reference: arr://docs/get_instance_options.',
            inputSchema: GetInstanceOptionsInput,
            outputSchema: GetInstanceOptionsOutput
        },
        async ({ service, instance, detail, profile, include_conditions }) => {
            const degraded: string[] = [];
            const seenProfiles = new Map<string, string>();
            const items = await buildInstanceOptions(
                adapters,
                {
                    service,
                    instance,
                    detail: detail ?? 'standard',
                    profile,
                    includeConditions: include_conditions
                },
                id => {
                    if (!degraded.includes(id)) degraded.push(id);
                },
                (rawName, display) => {
                    const key = rawName.toLowerCase();
                    if (!seenProfiles.has(key)) seenProfiles.set(key, display);
                }
            );
            const matchedAny = items.some(i => i.qualityProfiles.length > 0);
            const availableList = [...seenProfiles.entries()]
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([, display]) => display)
                .join(', ');
            const note =
                profile !== undefined && !matchedAny && seenProfiles.size > 0
                    ? `No instance checked has a quality profile matching "${shownValue(profile)}". Available: ${availableList}.`
                    : undefined;
            const summary =
                `${items.length} instance(s)${degraded.length === 0 ? '' : `; unavailable: ${degraded.join(', ')}`}.` +
                (note === undefined ? '' : ` ${note}`);
            return {
                content: [{ type: 'text', text: listText(summary, items.map(optionsLine), line => line) }],
                structuredContent: { items, degraded, ...(note === undefined ? {} : { note }) }
            };
        }
    );
}
