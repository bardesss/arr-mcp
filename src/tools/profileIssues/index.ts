import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { SERVICES_KEY } from '../../config/schema.ts';
import type { ServiceInstance } from '../../config/instances.ts';
import { shownValue } from '../../core/pastedUrl.ts';
import { fenceText, unfence } from '../../core/fence.ts';
import { instantOf } from '../../core/instant.ts';
import { logger } from '../../core/logger.ts';
import { nextStepLine, stepsField, type NextStep } from '../../core/nextStep.ts';
import { ARR_NAMES } from '../../core/resolver.ts';
import { fixableOn } from '../fixProfile.ts';
import { instanceArgs } from '../resolveInstance.ts';
import {
    DetailSchema,
    LimitSchema,
    OffsetSchema,
    PagedOutputSchema,
    READ_ONLY,
    applyLimit,
    listText,
    toolInput,
    type DetailLevel
} from '../../core/shape.ts';
import type { ProfilarrArrEntry, ProfilarrArrStatus, ProfilarrDrift } from '../../services/profilarr.ts';
import {
    hasHistory,
    hasLibrary,
    hasProfileDiagnostics,
    type ProfileDiagnosticsCapable,
    type ServiceAdapter
} from '../../services/types.ts';
import {
    downgradeRiskFindings,
    historyDowngradeFindings,
    pairUpgradeDowngrades,
    type DowngradeEvidence,
    type MediaProfileInfo
} from './downgrades.ts';
import {
    dialectFindings,
    floorFindings,
    languagePreferenceFindings,
    subsetFindings,
    type Confidence,
    type FindingKind,
    type LanguageNames
} from './rules.ts';

type ArrServiceType = 'radarr' | 'sonarr' | 'whisparr' | 'lidarr';

/** Newest imports and deletions read per Radarr/Sonarr instance for downgrade detection. */
const HISTORY_SCAN_LIMIT = 100;

type ProfileIssue = {
    service: ArrServiceType;
    instance?: string;
    /** Absent for `profilarr_drift`, and for a history downgrade whose item's profile could not be resolved. */
    profile?: string;
    /** Numeric profile id when known; accepted verbatim by `fix_profile` and `get_instance_options`. */
    profileId?: number;
    kind: FindingKind;
    confidence: Confidence;
    detail: string;
    remedy?: string;
    /** Present on `cf_score_downgrade` findings: previous and replacement releases, qualities, sources and CF scores. */
    downgrade?: DowngradeEvidence;
};

type GetProfileIssuesResult = {
    items: ProfileIssue[];
    total: number;
    returned: number;
    offset: number;
    truncated: boolean;
    degraded: string[];
    /** A fact about the stack's config, not this call; see the two notes below. */
    note?: string;
    /** A fix_profile call per floor it can fix, on an instance Profilarr does not wholly sync. */
    next_steps?: NextStep[];
};

const NO_ARR_NOTE =
    'No Radarr, Sonarr, Whisparr or Lidarr is configured, so there are no quality profiles to check. This is a blind ' +
    'spot, not a clean bill of health. Add one of those services in config.yaml.';

const DRIFT_NOT_CHECKED_NOTE =
    'No `profilarr` service is configured, so drift between its saved profiles and what Radarr/Sonarr actually ' +
    'hold was not checked.';

export const DRIFT_PENDING_NOTE =
    'Profilarr has not checked for drift on at least one instance yet. That is "not checked", never "clean", ' +
    'so its absence from the findings below is not a clean bill of health.';

export const NO_MATCHING_INSTANCE_NOTE =
    'The `service`/`instance` filter matched no configured instance, so this empty result is the filter excluding ' +
    'everything, not a clean bill of health.';

/** `remedy` and `downgrade` are dropped at `minimal`; the concise `detail` line keeps the summary. */
const project = (issue: ProfileIssue, detail: DetailLevel): ProfileIssue => {
    if (detail !== 'minimal') return issue;
    const { remedy: _r, downgrade: _d, ...rest } = issue;
    return rest;
};

function profileIssueLine(issue: ProfileIssue): string {
    const where = [issue.service, issue.instance].filter((s): s is string => s !== undefined).join('/');
    const profile = issue.profile === undefined ? '' : ` ${issue.profile}`;
    return `${where}${profile}: ${issue.kind} (${issue.confidence}): ${issue.detail}`;
}

/** Profilarr's API reports how many profiles it syncs per arr, not which, so
 *  a remedy cannot tell a synced profile from one made in the arr. It syncs
 *  no Lidarr, so a Lidarr profile is always Lidarr's own. */
const profileOwner = (service: ArrServiceType): string =>
    service === 'lidarr' ? 'In Lidarr' : `In Profilarr if it syncs this profile, otherwise in ${ARR_NAMES[service] ?? service}`;

const isArrAdapter =(a: ServiceAdapter): a is ServiceAdapter & ProfileDiagnosticsCapable =>
    (a.type === 'radarr' || a.type === 'sonarr' || a.type === 'whisparr' || a.type === 'lidarr') && hasProfileDiagnostics(a);

type ProfilarrStatusCapable = {
    status(): Promise<{ arrs: ProfilarrArrStatus[] }>;
    listArrs(): Promise<ProfilarrArrEntry[]>;
};

const hasProfilarrStatus = (a: ServiceAdapter): a is ServiceAdapter & ProfilarrStatusCapable =>
    a.type === 'profilarr' &&
    typeof (a as Partial<ProfilarrStatusCapable>).status === 'function' &&
    typeof (a as Partial<ProfilarrStatusCapable>).listArrs === 'function';

const safeHost = (url: string | undefined): string | undefined => {
    if (url === undefined) return undefined;
    try {
        return new URL(url).host;
    } catch {
        return undefined;
    }
};

/**
 * Joins one Profilarr arr entry to the arr-mcp instance it describes: URL
 * host+port first, then a case-insensitive name match against the instance
 * name (or bare id). Never across service types, and undefined rather than a
 * guess.
 *
 * `ServiceAdapter` carries no URL of its own in production; `instances` is
 * the config-level source (`ServiceInstance.config.url`), keyed by the same
 * id an adapter reports. `(a as { url?: string }).url` is dead there; it
 * exists only for tests that pass a bare adapter double with its own `url`
 * and no matching instance.
 */
export function matchArr(
    entry: ProfilarrArrEntry,
    adapters: readonly ServiceAdapter[],
    instances: readonly ServiceInstance[] = []
): ServiceAdapter | undefined {
    const sameType = adapters.filter(a => a.type === entry.type);
    const entryHost = safeHost(entry.url);
    if (entryHost !== undefined) {
        const urlOf = (a: ServiceAdapter): string | undefined =>
            instances.find(i => i.id === a.id)?.config.url ?? (a as { url?: string }).url;
        const byUrl = sameType.find(a => safeHost(urlOf(a)) === entryHost);
        if (byUrl !== undefined) return byUrl;
    }
    return sameType.find(a => (a.instance ?? a.id).toLowerCase() === entry.name.toLowerCase());
}

const driftCounts = (d: ProfilarrDrift['details']): string =>
    `${d.qualityProfiles} quality profile(s), ${d.delayProfiles} delay profile(s), ${d.mediaManagement} media management setting(s)`;

/**
 * `drift: null` means Profilarr has not checked yet, never rendered as
 * clean. Only `drifted: true` produces a finding; `drifted: false` is
 * genuinely clean and stays quiet.
 */
async function collectDriftFindings(
    profilarr: ServiceAdapter & ProfilarrStatusCapable,
    targeted: readonly ServiceAdapter[],
    opts: { service?: ArrServiceType; instance?: string },
    instances: readonly ServiceInstance[]
): Promise<{ items: ProfileIssue[]; note?: string }> {
    const [status, arrEntries] = await Promise.all([profilarr.status(), profilarr.listArrs()]);
    const entryById = new Map(arrEntries.map(e => [e.id, e]));

    const items: ProfileIssue[] = [];
    let pending = false;

    for (const arrStatus of status.arrs) {
        if (opts.service !== undefined && arrStatus.type !== opts.service) continue;
        // Profilarr is not managing this arr, so its drift status, checked
        // or not, describes a relationship that is switched off, not a
        // live fact worth surfacing.
        if (!arrStatus.enabled) continue;
        const entry = entryById.get(arrStatus.id);
        const matched = entry === undefined ? undefined : matchArr(entry, targeted, instances);

        // Set before the `instance` filter can drop this row: a pending
        // check must never disappear just because it failed to match a
        // requested instance, or "not checked yet" silently reads as clean.
        const drift = arrStatus.drift;
        if (drift === null) pending = true;

        if (opts.instance !== undefined && matched?.instance !== opts.instance) continue;
        if (drift === null) continue;
        if (!drift.drifted) continue;

        const name = entry?.name ?? arrStatus.name;
        const counts = driftCounts(drift.details);
        items.push({
            service: arrStatus.type,
            ...(matched?.instance === undefined ? {} : { instance: matched.instance }),
            kind: 'profilarr_drift',
            confidence: 'certain',
            detail:
                matched === undefined
                    ? `Profilarr's \`${name}\` ${arrStatus.type} entry has drifted from what it last synced, but does not match any configured instance, so it is listed as unattributed: ${counts} differ.`
                    : `Profilarr's saved profiles have drifted from what this ${arrStatus.type} instance currently holds: ${counts} differ.`,
            remedy: 'In Profilarr, review the drift and re-sync this arr to reconcile it.'
        });
    }

    return { items, ...(pending ? { note: DRIFT_PENDING_NOTE } : {}) };
}

export async function buildGetProfileIssues(
    adapters: readonly ServiceAdapter[],
    opts: { detail: DetailLevel; limit: number; offset?: number; service?: ArrServiceType; instance?: string; profile?: string },
    instances: readonly ServiceInstance[]
): Promise<GetProfileIssuesResult> {
    const arrAdapters = adapters.filter(isArrAdapter);
    const profilarr = adapters.find(hasProfilarrStatus);

    if (arrAdapters.length === 0) {
        return { items: [], total: 0, returned: 0, offset: 0, truncated: false, degraded: [], note: NO_ARR_NOTE };
    }

    const targeted = arrAdapters.filter(
        a =>
            (opts.service === undefined || a.type === opts.service) &&
            (opts.instance === undefined || a.instance === opts.instance)
    );

    const items: ProfileIssue[] = [];
    const fixable: Fixable[] = [];
    const degraded: string[] = [];
    const notes: string[] = [];

    if (targeted.length === 0) notes.push(NO_MATCHING_INSTANCE_NOTE);
    // Unfence so a model can copy `items[].profile` or a miss-note entry directly into `profile`.
    const wanted = opts.profile === undefined ? undefined : unfence(opts.profile).trim().toLowerCase();
    // Keyed by lowercased raw name so identical profile names across instances appear once in the miss note.
    const seenNames = new Map<string, string>();
    let profileFound = false;

    await Promise.all(
        targeted.map(async adapter => {
            let data;
            try {
                data = await adapter.readProfileDiagnostics();
            } catch (err) {
                logger.warn({ service: adapter.id, err }, 'profile diagnostics read failed; degrading');
                degraded.push(adapter.id);
                return;
            }

            // Built per instance, never shared: Radarr and Sonarr do not agree
            // on language ids.
            const languages: LanguageNames = new Map(data.languages.map(l => [l.id, l.name]));
            // A name typed with other casing must not read as a clean profile; numeric ids also match.
            const profiles =
                wanted === undefined
                    ? data.profiles
                    : data.profiles.filter(
                          p => p.name.toLowerCase() === wanted || (p.id !== undefined && String(p.id) === wanted)
                      );
            for (const p of data.profiles) {
                if (p.name === '') continue;
                const key = p.name.toLowerCase();
                if (!seenNames.has(key)) {
                    seenNames.set(key, fenceText(p.name, { service: adapter.id, field: 'qualityProfile' }));
                }
            }
            if (profiles.length > 0) profileFound = true;

            const service = adapter.type as ArrServiceType;
            for (const profile of profiles) {
                const fencedProfile =
                    profile.name === '' ? undefined : fenceText(profile.name, { service: adapter.id, field: 'qualityProfile' });
                const findings = [
                    ...floorFindings(profile),
                    ...subsetFindings(profile, data.formats),
                    ...languagePreferenceFindings(profile, data.formats),
                    ...dialectFindings(profile, data.formats, languages),
                    ...downgradeRiskFindings(profile, data.formats, service, adapter.id)
                ];
                for (const { change, ...f } of findings) {
                    if (change !== undefined && (f.kind === 'unreachable_floor' || f.kind === 'knife_edge_floor')) {
                        fixable.push({ adapter, profileCount: data.profiles.length, profile: profile.name, finding: f.kind, floor: change.minFormatScore });
                    }
                    items.push({
                        ...f,
                        remedy: `${profileOwner(service)}, ${f.remedy}`,
                        service,
                        ...(adapter.instance === undefined ? {} : { instance: adapter.instance }),
                        ...(fencedProfile === undefined ? {} : { profile: fencedProfile }),
                        ...(profile.id === undefined ? {} : { profileId: profile.id })
                    });
                }
            }

            if ((service === 'radarr' || service === 'sonarr') && hasHistory(adapter) && (wanted === undefined || profiles.length > 0)) {
                try {
                    // Fetch imports and deletions separately so grabs/failures cannot evict upgrade pairs
                    // from the recent window, then align their overlap when either window is full.
                    const [importedRead, deletedRead] = await Promise.all([
                        adapter.readHistory({ eventType: 'imported', want: HISTORY_SCAN_LIMIT }),
                        adapter.readHistory({ eventType: 'deleted', want: HISTORY_SCAN_LIMIT })
                    ]);
                    const importedItems = Array.isArray(importedRead) ? importedRead : importedRead.items;
                    const deletedItems = Array.isArray(deletedRead) ? deletedRead : deletedRead.items;
                    const importedTruncated = Array.isArray(importedRead)
                        ? importedItems.length >= HISTORY_SCAN_LIMIT
                        : importedRead.atMost === true || importedItems.length < importedRead.total;
                    const deletedTruncated = Array.isArray(deletedRead)
                        ? deletedItems.length >= HISTORY_SCAN_LIMIT
                        : deletedRead.atMost === true || deletedItems.length < deletedRead.total;
                    const importedFloor =
                        importedTruncated && importedItems.length > 0
                            ? Math.min(...importedItems.map(e => instantOf(e.at)))
                            : undefined;
                    const deletedFloor =
                        deletedTruncated && deletedItems.length > 0
                            ? Math.min(...deletedItems.map(e => instantOf(e.at)))
                            : undefined;
                    const windowFloor =
                        importedFloor !== undefined && deletedFloor !== undefined
                            ? Math.max(importedFloor, deletedFloor)
                            : (importedFloor ?? deletedFloor);
                    const seenEvents = new Set<string>();
                    const entries = [...importedItems, ...deletedItems].filter(e => {
                        if (windowFloor !== undefined && instantOf(e.at) < windowFloor) return false;
                        const key = `${e.event}:${e.id}`;
                        if (seenEvents.has(key)) return false;
                        seenEvents.add(key);
                        return true;
                    });
                    const pairs = pairUpgradeDowngrades(entries, service);
                    if (pairs.length > 0) {
                        const profileByMediaId = new Map<string, MediaProfileInfo>();
                        if (hasLibrary(adapter)) {
                            try {
                                const library = await adapter.listLibrary();
                                for (const row of library) {
                                    const id = row.acquisition?.id;
                                    if (id === undefined) continue;
                                    profileByMediaId.set(id, {
                                        ...(row.acquisition?.qualityProfileId === undefined
                                            ? {}
                                            : { profileId: row.acquisition.qualityProfileId }),
                                        ...(row.acquisition?.qualityProfile === undefined
                                            ? {}
                                            : { profileName: row.acquisition.qualityProfile })
                                    });
                                }
                            } catch (err) {
                                logger.warn({ service: adapter.id, err }, 'library read failed during downgrade check; continuing without item profiles');
                            }
                        }
                        const downgrades = historyDowngradeFindings(
                            pairs,
                            data.profiles,
                            profileByMediaId,
                            service,
                            adapter.id
                        );
                        for (const dg of downgrades) {
                            if (
                                wanted !== undefined &&
                                dg.rawProfile?.toLowerCase() !== wanted &&
                                (dg.profileId === undefined || String(dg.profileId) !== wanted)
                            ) {
                                continue;
                            }
                            items.push({
                                service,
                                ...(adapter.instance === undefined ? {} : { instance: adapter.instance }),
                                ...(dg.profile === undefined ? {} : { profile: dg.profile }),
                                ...(dg.profileId === undefined ? {} : { profileId: dg.profileId }),
                                kind: dg.kind,
                                confidence: dg.confidence,
                                detail: dg.detail,
                                remedy: `${profileOwner(service)}, ${dg.remedy}`,
                                downgrade: dg.downgrade
                            });
                        }
                    }
                } catch (err) {
                    logger.warn({ service: adapter.id, err }, 'history read failed during downgrade check; degrading');
                    degraded.push(`${adapter.id}:history`);
                }
            }
        })
    );

    if (opts.profile !== undefined && seenNames.size > 0 && !profileFound) {
        const listed = [...seenNames.entries()]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([, fenced]) => fenced)
            .join(', ');
        notes.push(`No instance checked has a quality profile named "${shownValue(opts.profile.trim())}", so this empty result says nothing about it. The profiles are: ${listed}.`);
    }

    if (profilarr === undefined) {
        notes.push(DRIFT_NOT_CHECKED_NOTE);
    } else {
        try {
            const drift = await collectDriftFindings(
                profilarr,
                targeted,
                {
                    ...(opts.service === undefined ? {} : { service: opts.service }),
                    ...(opts.instance === undefined ? {} : { instance: opts.instance })
                },
                instances
            );
            items.push(...drift.items);
            if (drift.note !== undefined) notes.push(drift.note);
        } catch (err) {
            logger.warn({ service: profilarr.id, err }, 'profilarr status read failed; degrading');
            degraded.push(profilarr.id);
        }
    }

    const shaped = applyLimit(items, opts.limit, opts.offset);
    return {
        ...shaped,
        items: shaped.items.map(i => project(i, opts.detail)),
        degraded: degraded.sort(),
        ...stepsField(profilarr !== undefined && degraded.includes(profilarr.id) ? [] : await fixSteps(fixable, adapters, instances)),
        ...(notes.length > 0 ? { note: notes.join(' ') } : {})
    };
}

/** A floor finding fix_profile can apply, before Profilarr has been asked whether the instance is its. */
type Fixable = { adapter: ServiceAdapter; profileCount: number; profile: string; finding: 'unreachable_floor' | 'knife_edge_floor'; floor: number };

/**
 * The fix_profile calls to offer: one per fixable floor, on an instance
 * fix_profile would not refuse as Profilarr's. Each instance is checked once,
 * all at the same time; the caller skips this when Profilarr already failed.
 */
async function fixSteps(fixable: readonly Fixable[], adapters: readonly ServiceAdapter[], instances: readonly ServiceInstance[]): Promise<NextStep[]> {
    const byAdapter = new Map(fixable.map(f => [f.adapter.id, f]));
    const open = new Map(
        await Promise.all([...byAdapter.values()].map(async f => [f.adapter.id, await fixableOn(adapters, f.adapter, instances, f.profileCount)] as const))
    );
    return [...fixable]
        .sort((a, b) => a.adapter.id.localeCompare(b.adapter.id) || a.profile.localeCompare(b.profile))
        .filter(f => open.get(f.adapter.id) === true)
        .map(f => ({
            tool: 'fix_profile',
            arguments: { ...instanceArgs(f.adapter.id), profile: f.profile, finding: f.finding },
            why: `Lowers the minimum custom format score to ${f.floor}, so a release missing its cheapest format still passes.`
        }));
}

const summarizeProfileIssues = (result: GetProfileIssuesResult, arrInstanceCount: number): string => {
    if (arrInstanceCount === 0) return result.note ?? '';
    const withNote = (text: string): string => (result.note === undefined ? text : `${text} ${result.note}`);
    // Profilarr and scoped sub-reads (like `sonarr:history`) can degrade alongside
    // the arr adapters; only an all-arr outage means no profile diagnostics at all.
    const arrDegraded = result.degraded.filter(id => id !== 'profilarr' && !id.includes(':'));
    if (arrDegraded.length > 0 && arrDegraded.length === arrInstanceCount)
        return withNote(`${arrDegraded.join(', ')} could not be reached; no profile diagnostics available.`);
    const unreachable = result.degraded.filter(id => !id.endsWith(':history'));
    const historyDegraded = result.degraded
        .filter(id => id.endsWith(':history'))
        .map(id => id.slice(0, -':history'.length));
    const tails: string[] = [];
    if (unreachable.length > 0) tails.push(`${unreachable.join(', ')} could not be reached`);
    if (historyDegraded.length > 0) tails.push(`recent history could not be read for ${historyDegraded.join(', ')}`);
    const counts = `${result.returned} of ${result.total} issue(s) found${tails.length > 0 ? `. ${tails.join('; ')}` : ''}.`;
    return withNote(counts);
};

const GetProfileIssuesInput = toolInput({
    detail: DetailSchema,
    limit: LimitSchema,
    offset: OffsetSchema,
    service: z.enum(['radarr', 'sonarr', 'whisparr', 'lidarr']).meta({ [SERVICES_KEY]: ['radarr', 'sonarr', 'whisparr', 'lidarr'] }).optional().describe('Only report on this service.'),
    instance: z.string().optional().describe('Only report on this named instance.'),
    profile: z.string().optional().describe('Only report on this quality profile, by name.')
});

const GetProfileIssuesOutput = PagedOutputSchema.extend({
    note: z
        .string()
        .optional()
        .describe(
            "Present when a fact about the stack's config, not this call, needs stating: no arr " +
                'service configured at all, or no `profilarr` to check drift against.'
        )
});

export function registerGetProfileIssues(
    server: McpServer,
    adapters: readonly ServiceAdapter[],
    instances: readonly ServiceInstance[]
): void {
    server.registerTool(
        'get_profile_issues',
        {
            title: 'Profile issues',
            annotations: READ_ONLY,
            description:
                'Faults in {{and: radarr=Radarr; sonarr=Sonarr; whisparr=Whisparr; lidarr=Lidarr}} quality profiles: ' +
                'unreachable or knife-edge minimum scores, narrow language formats scored over wider ones, unscored ' +
                'dialect siblings, quality grouping or negative scores that let lower sources outrank higher ones' +
                '[[radarr|sonarr: , recent {{and: radarr=Radarr; sonarr=Sonarr}} upgrades that downgraded quality purely on custom format score]]' +
                '[[profilarr: , and Profilarr-reported drift]]. ' +
                'Read-only: `remedy` names what to change in [[profilarr: Profilarr when synced, or ]]the arr; ' +
                'fixable floors also return a fix_profile step in `next_steps`. Use when a profile grabs wrong ' +
                'releases, downgrades on score, or never upgrades; missing titles are diagnose_media. Field reference: arr://docs/get_profile_issues.',
            outputSchema: GetProfileIssuesOutput,
            inputSchema: GetProfileIssuesInput
        },
        async ({ detail, limit, offset, service, instance, profile }) => {
            const result = await buildGetProfileIssues(
                adapters,
                {
                    detail,
                    limit,
                    offset,
                    ...(service === undefined ? {} : { service }),
                    ...(instance === undefined ? {} : { instance }),
                    ...(profile === undefined ? {} : { profile })
                },
                instances
            );
            const arrInstanceCount = adapters.filter(isArrAdapter).length;
            const summary = summarizeProfileIssues(result, arrInstanceCount);

            const steps = (result.next_steps ?? []).map(step => `
${nextStepLine(step)}`).join('');
            return {
                content: [{ type: 'text', text: listText(summary, result.items, profileIssueLine) + steps }],
                structuredContent: result
            };
        }
    );
}
