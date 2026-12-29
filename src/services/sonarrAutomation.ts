import { createHash } from 'node:crypto';
import type { ServiceHttp } from '../core/http.ts';
import type { components } from './generated/sonarr.ts';

type Schema = components['schemas'];
type Profile = Schema['QualityProfileResource'];
type Format = Schema['CustomFormatResource'];
type Indexer = Schema['IndexerResource'];
type Series = Schema['SeriesResource'];
type QualityItem = Schema['QualityProfileQualityItemResource'];
type Episode = Pick<Schema['EpisodeResource'], 'id' | 'seasonNumber' | 'airDateUtc' | 'monitored'>;

export type SonarrAutomationRequest = {
    base_profile: string;
    qualities: string[];
    release_group?: string | undefined;
    release_group_mode?: 'prefer' | 'require' | undefined;
    keep_downloaded_group?: boolean | undefined;
    group_score: number;
    indexer_ids: number[];
    allow_shared_indexers: boolean;
};

/** Only these indexer fields leave the adapter. Provider fields can contain credentials. */
type AutomationIndexer = {
    id: number;
    name: string;
    enableRss: boolean;
    enableAutomaticSearch: boolean;
    enableInteractiveSearch: boolean;
    supportsRss: boolean;
    fingerprint: string;
};

type SonarrAutomationState = {
    series: Series;
    profiles: Profile[];
    formats: Format[];
    indexers: AutomationIndexer[];
    monitoredSeries: { id: number; title: string }[];
    episodes: Episode[];
    episodeFiles: Pick<Schema['EpisodeFileResource'], 'id' | 'seasonNumber' | 'releaseGroup'>[];
};

interface SonarrAutomationCapable {
    readAutomationOptions(): Promise<{ profiles: Profile[]; indexers: AutomationIndexer[] }>;
    readAutomationState(id: string): Promise<SonarrAutomationState>;
    applyAutomation(id: string, request: SonarrAutomationRequest, state: string): Promise<unknown>;
}

export const hasSonarrAutomation = (a: object): a is SonarrAutomationCapable =>
    'readAutomationOptions' in a && typeof a.readAutomationOptions === 'function' &&
    'readAutomationState' in a && typeof a.readAutomationState === 'function' &&
    'applyAutomation' in a && typeof a.applyAutomation === 'function';

export const automationStateHash = (state: SonarrAutomationState): string =>
    createHash('sha256').update(JSON.stringify(state)).digest('hex');

const hash = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const formatShape = (f: Format) => JSON.stringify({
    includeCustomFormatWhenRenaming: f.includeCustomFormatWhenRenaming ?? false,
    specifications: (f.specifications ?? []).map(s => ({
        implementation: s.implementation, negate: s.negate ?? false, required: s.required ?? false,
        fields: (s.fields ?? []).map(field => ({ name: field.name, value: field.value }))
    }))
});
const positiveId = (id: number | undefined): number => {
    if (id === undefined || !Number.isSafeInteger(id) || id <= 0) throw new Error('Sonarr returned a resource without a positive id.');
    return id;
};

export async function readSonarrAutomation(http: ServiceHttp, id: number): Promise<SonarrAutomationState> {
    const [series, profiles, formats, indexers, library, episodes, files] = await Promise.all([
        http.get<Series>(`${http.apiRoot}/series/${id}`),
        http.get<Profile[]>(`${http.apiRoot}/qualityprofile`),
        http.get<Format[]>(`${http.apiRoot}/customformat`),
        http.get<Indexer[]>(`${http.apiRoot}/indexer`),
        http.get<Series[]>(`${http.apiRoot}/series`),
        http.get<Episode[]>(`${http.apiRoot}/episode?seriesId=${id}`),
        http.get<Schema['EpisodeFileResource'][]>(`${http.apiRoot}/episodefile?seriesId=${id}`)
    ]);
    if (series.id !== id || series.monitorNewItems === undefined) {
        throw new Error('Automation needs a Sonarr 4 or later series with monitorNewItems.');
    }
    return {
        series, profiles, formats,
        indexers: indexers.map(i => ({
            id: positiveId(i.id), name: i.name ?? '', enableRss: i.enableRss === true, enableAutomaticSearch: i.enableAutomaticSearch === true,
            enableInteractiveSearch: i.enableInteractiveSearch === true, supportsRss: i.supportsRss === true, fingerprint: hash(i)
        })),
        monitoredSeries: library.filter(s => s.monitored === true).map(s => ({ id: positiveId(s.id), title: s.title ?? '' })),
        episodes,
        episodeFiles: files.map(f => ({
            ...(f.id === undefined ? {} : { id: f.id }),
            ...(f.seasonNumber === undefined ? {} : { seasonNumber: f.seasonNumber }),
            ...(f.releaseGroup === undefined ? {} : { releaseGroup: f.releaseGroup })
        }))
    };
}

export function automationQualities(items: QualityItem[]): string[] {
    return items.flatMap(i => (i.items?.length ?? 0) > 0 ? automationQualities(i.items ?? []) : [i.quality?.name ?? '']);
}

/** Keep the upstream quality ordering, but do not allow an unrequested sibling in a group. */
function restrictQualities(items: QualityItem[], selected: Set<string>): QualityItem[] {
    return items.flatMap(i => {
        const children = i.items ?? [];
        if (children.length > 0) {
            const restricted = restrictQualities(children, selected);
            const enabled = restricted.filter(c => c.allowed);
            const disabled = restricted.filter(c => !c.allowed);
            return enabled.length < 2 ? [...enabled, ...disabled] :
                [{ ...i, items: enabled, allowed: true }, ...disabled];
        }
        return [{ ...i, allowed: selected.has(i.quality?.name ?? '') }];
    });
}

function cutoffOf(items: QualityItem[]): number {
    const allowed = items.find(i => i.allowed);
    if (allowed === undefined) throw new Error('No allowed quality remains.');
    return positiveId(allowed.quality?.id ?? allowed.id);
}

export function buildSonarrAutomation(state: SonarrAutomationState, request: SonarrAutomationRequest) {
    if (request.keep_downloaded_group && request.release_group !== undefined) {
        throw new Error('Choose keep_downloaded_group or an explicit release_group, not both.');
    }
    let group = request.release_group;
    if (request.keep_downloaded_group) {
        const files = state.episodeFiles.filter(f => f.seasonNumber !== 0);
        const groups = new Map(files.map(f => {
            const value = f.releaseGroup?.trim() ?? '';
            return [value.toLowerCase(), value];
        }));
        if (files.length === 0 || groups.has('') || groups.size !== 1) {
            throw new Error('Downloaded episodes have mixed, unknown or missing release groups. Ask the user to choose an explicit release_group; no group was selected.');
        }
        group = [...groups.values()][0];
    }
    if (group !== undefined && (group.trim().length === 0 || group.length > 100)) {
        throw new Error('The release group must be a literal name of 1 to 100 characters.');
    }
    const strict = group !== undefined && (request.keep_downloaded_group === true || request.release_group_mode === 'require');
    if (group === undefined && request.release_group_mode === 'require') {
        throw new Error('Requiring a group needs release_group or keep_downloaded_group.');
    }
    const matches = state.profiles.filter(p => String(p.id) === request.base_profile || p.name === request.base_profile);
    if (matches.length > 1) throw new Error('Ambiguous base_profile. Use a unique quality profile id.');
    const base = matches[0];
    if (base === undefined) throw new Error('Unknown base_profile. Read get_instance_options first.');
    const selected = new Set(request.qualities);
    const known = automationQualities(base.items ?? []);
    if (selected.size === 0 || [...selected].some(q => !known.includes(q))) {
        throw new Error('Unknown or empty qualities. Read the exact quality names from get_instance_options with automation: true.');
    }
    const indexers = [...new Set(request.indexer_ids)].map(id => {
        const found = state.indexers.find(i => i.id === id);
        if (found === undefined) throw new Error(`Unknown Sonarr indexer id ${id}. Read get_instance_options with automation: true.`);
        if (found.supportsRss !== true) throw new Error(`Sonarr indexer ${id} does not report RSS support.`);
        return found;
    });
    if (indexers.length === 0) throw new Error('At least one Sonarr indexer is required.');
    const enabling = indexers.filter(i => i.enableRss !== true);
    if (enabling.length > 0 && !request.allow_shared_indexers) {
        throw new Error('Enabling RSS affects every monitored series on this instance. Preview with dry_run and allow_shared_indexers: true only after approving that shared effect.');
    }
    // A nonmatching group must fail even if it earns every positive score in
    // the base profile. Keep the existing minimum and all other format scores.
    const minimum = base.minFormatScore ?? 0;
    const positiveScores = (base.formatItems ?? []).reduce((sum, f) => sum + Math.max(0, f.score ?? 0), 0);
    const groupScore = strict ? -(positiveScores + Math.max(0, -minimum) + 1) : request.group_score;
    if (!Number.isSafeInteger(minimum) || !Number.isSafeInteger(groupScore) || Math.abs(groupScore) > 1000000) {
        throw new Error('Cannot safely enforce the group within the supported score budget. Review the base profile scores.');
    }
    const suffix = hash([state.series.id, base.id, [...selected].sort(), group ?? '', groupScore, strict]).slice(0, 16);
    const name = `arr-mcp series ${state.series.id} ${suffix}`;
    const format: Format | undefined = group === undefined ? undefined : {
        name: `${name} group`,
        includeCustomFormatWhenRenaming: false,
        specifications: [{
            name: 'Release group',
            implementation: 'ReleaseGroupSpecification',
            negate: strict,
            required: true,
            fields: [{ name: 'value', value: `^${group.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$` }]
        }]
    };
    const existingFormat = format === undefined ? undefined : state.formats.find(f => f.name === format.name);
    if (existingFormat !== undefined && formatShape(existingFormat) !== formatShape(format ?? {})) {
        // Do not take over an object solely because its name looks like ours.
        throw new Error('The generated custom format name is already in use. It was not changed.');
    }
    const items = restrictQualities(base.items ?? [], selected);
    const retainedCutoff = items.find(i => i.allowed && (i.id === base.cutoff || i.quality?.id === base.cutoff));
    const profile: Profile = { ...base, name, items, cutoff: retainedCutoff === undefined ? cutoffOf(items) : positiveId(base.cutoff) };
    delete profile.id;
    return { base, profile, format, existingFormat, indexers, enabling, group, strict, groupScore };
}

/**
 * No transaction spans these Sonarr endpoints. Create rules before assigning them,
 * enable RSS last, never claim rollback, and name completed steps on a failure.
 * Provider credential fields are read privately and sent back unchanged.
 */
export async function applySonarrAutomation(
    http: ServiceHttp, id: number, request: SonarrAutomationRequest, expected: string
): Promise<unknown> {
    const state = await readSonarrAutomation(http, id);
    if (automationStateHash(state) !== expected) throw new Error('Sonarr changed since the preview. Preview again before confirming.');
    const plan = buildSonarrAutomation(state, request);
    const completed: string[] = [];
    let step = 'create custom format';
    try {
        let format = plan.existingFormat;
        if (plan.format !== undefined && format === undefined) {
            format = await http.post<Format>(`${http.apiRoot}/customformat`, plan.format);
            positiveId(format.id);
            completed.push(`created custom format ${format.id}`);
        }
        const desired: Profile = {
            ...plan.profile,
            formatItems: [
                ...(plan.profile.formatItems ?? []).filter(f => f.format !== format?.id),
                ...(format === undefined ? [] : [{ format: positiveId(format.id), name: format.name ?? '', score: plan.groupScore }])
            ]
        };
        const verifyGroupRule = (current: SonarrAutomationState, profileId: number) => {
            if (format === undefined) return;
            const actualFormat = current.formats.find(f => f.id === format.id);
            const actualProfile = current.profiles.find(p => p.id === profileId);
            const scores = actualProfile?.formatItems ?? [];
            if (actualFormat === undefined || formatShape(actualFormat) !== formatShape(plan.format ?? {}) ||
                actualProfile === undefined || (actualProfile.minFormatScore ?? 0) !== (desired.minFormatScore ?? 0) ||
                scores.find(f => f.format === format.id)?.score !== plan.groupScore ||
                scores.some(f => f.format !== format.id &&
                    f.score !== (desired.formatItems?.find(d => d.format === f.format)?.score ?? 0)) ||
                desired.formatItems?.some(f => !scores.some(s => s.format === f.format && s.score === f.score))) {
                throw new Error('Release-group rule read-back mismatch.');
            }
        };
        step = 'create or validate quality profile';
        let profile = state.profiles.find(p => p.name === desired.name);
        if (profile !== undefined) {
            // A name is not ownership: do not edit or assign a different rule.
            const shape = (p: Profile) => JSON.stringify({
                ...p, id: undefined,
                formatItems: (p.formatItems ?? []).map(f => ({ format: f.format, score: f.score }))
            });
            if (shape(profile) !== shape(desired)) throw new Error('The generated quality profile name is already in use with different settings.');
        } else {
            profile = await http.post<Profile>(`${http.apiRoot}/qualityprofile`, desired);
            positiveId(profile.id);
            completed.push(`created quality profile ${profile.id}`);
        }
        step = 'assign series settings';
        await http.put(`${http.apiRoot}/series/editor`, {
            seriesIds: [id], qualityProfileId: positiveId(profile.id), monitored: true, monitorNewItems: 'all'
        }, true);
        completed.push(`assigned quality profile ${profile.id} and enabled series monitoring`);
        // Sonarr's own future-only policy, not an arr-mcp timer or a search command.
        step = 'set future-only monitoring';
        const monitoringStarted = Date.now();
        await http.post(`${http.apiRoot}/seasonpass`, {
            series: [{ id, monitored: true }], monitoringOptions: { monitor: 'future' }
        }, true);
        const monitoringFinished = Date.now();
        completed.push('set future-only episode monitoring');
        // Verify episode monitoring before activating shared RSS. Ignore only
        // air dates that crossed "now" during the native monitoring request.
        const monitored = await readSonarrAutomation(http, id);
        verifyGroupRule(monitored, positiveId(profile.id));
        const episodeMismatch = monitored.episodes.some(e => {
            const airDate = e.airDateUtc == null ? null : Date.parse(e.airDateUtc);
            if (airDate !== null && airDate >= monitoringStarted && airDate <= monitoringFinished) return false;
            const expectedMonitored = (e.seasonNumber ?? 0) > 0 && (airDate === null || airDate >= monitoringFinished);
            return e.monitored !== expectedMonitored;
        });
        if (episodeMismatch || monitored.series.qualityProfileId !== profile.id ||
            monitored.series.monitored !== true || monitored.series.monitorNewItems !== 'all') {
            throw new Error('Monitoring read-back mismatch.');
        }
        step = 'enable selected indexer RSS';
        for (const indexer of plan.enabling) {
            const current = await http.get<Indexer>(`${http.apiRoot}/indexer/${positiveId(indexer.id)}`);
            if (hash(current) !== indexer.fingerprint) throw new Error('An indexer changed after the preview.');
            await http.put(`${http.apiRoot}/indexer/${current.id}`, { ...current, enableRss: true }, true);
            completed.push(`enabled RSS on indexer ${current.id}`);
        }
        step = 'verify final configuration';
        const after = await readSonarrAutomation(http, id);
        verifyGroupRule(after, positiveId(profile.id));
        if (after.series.qualityProfileId !== profile.id || after.series.monitored !== true ||
            after.series.monitorNewItems !== 'all' ||
            plan.indexers.some(i => after.indexers.find(a => a.id === i.id)?.enableRss !== true)) {
            throw new Error('Sonarr read-back did not match the requested automation.');
        }
        return { seriesId: id, qualityProfileId: profile.id, customFormatId: format?.id, verified: true, completed };
    } catch {
        // Upstream validation errors may echo provider details. Keep this compound
        // operation's error limited to known step descriptions and resource ids.
        throw new Error(`Automation did not finish at step: ${step}. Completed: ${completed.join('; ') || 'no confirmed steps'}. A failed request may still have reached Sonarr. No rollback was attempted; inspect Sonarr before retrying.`);
    }
}
