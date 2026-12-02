import { ServiceError } from '../core/errors.ts';
import { fenceText } from '../core/fence.ts';
import type { ServiceHttp } from '../core/http.ts';
import { shownValue } from '../core/pastedUrl.ts';
import { isAmbiguousTransportError } from './arrCommandGuard.ts';
import type { components as LidarrSchemas } from './generated/lidarr.ts';
import type { components as RadarrSchemas } from './generated/radarr.ts';
import type { components as SonarrSchemas } from './generated/sonarr.ts';
import type { Tag, TagDetail, TagManageCapable, TagUsage } from './types.ts';

/**
 * Shared tag lifecycle helpers for Radarr (`/api/v3`), Sonarr (`/api/v3`) and
 * Lidarr (`/api/v1`): reading reference counts via `GET /tag/detail`, creating
 * via `POST /tag`, renaming via `PUT /tag/{id}` and deleting via `DELETE /tag/{id}`.
 */

/** Radarr, Sonarr and Lidarr tag label format: lowercase ASCII letters, digits and hyphens. */
const TAG_LABEL_PATTERN = /^[a-z0-9-]+$/;

type RawTag = {
    id?: number;
    label?: string | null;
};

type RawTagDetails = {
    id?: number;
    label?: string | null;
    delayProfileIds?: number[] | null;
    importListIds?: number[] | null;
    notificationIds?: number[] | null;
    releaseProfileIds?: number[] | null;
    restrictionIds?: number[] | null;
    excludedReleaseProfileIds?: number[] | null;
    indexerIds?: number[] | null;
    downloadClientIds?: number[] | null;
    autoTagIds?: number[] | null;
    movieIds?: number[] | null;
    seriesIds?: number[] | null;
    artistIds?: number[] | null;
};

// Compile-time checks that generated OpenAPI resources fit the raw mapper shapes without casts.
type _CheckTagResources = [
    RadarrSchemas['schemas']['TagResource'],
    SonarrSchemas['schemas']['TagResource'],
    LidarrSchemas['schemas']['TagResource']
] extends RawTag[]
    ? true
    : never;

type _CheckTagDetailsResources = [
    RadarrSchemas['schemas']['TagDetailsResource'],
    SonarrSchemas['schemas']['TagDetailsResource'],
    LidarrSchemas['schemas']['TagDetailsResource']
] extends RawTagDetails[]
    ? true
    : never;

const _checkTags: _CheckTagResources = true;
const _checkTagDetails: _CheckTagDetailsResources = true;
void _checkTags;
void _checkTagDetails;

type UsageBucket = Exclude<keyof TagUsage, 'total'>;

/**
 * Single source of truth for tag usage buckets, raw API keys and display nouns.
 * Sonarr and Lidarr still name release profiles `restrictionIds` on the wire,
 * so both `releaseProfileIds` and `restrictionIds` fold into `releaseProfiles`.
 */
const USAGE_SPECS: ReadonlyArray<{
    readonly key: UsageBucket;
    readonly rawKeys: readonly (keyof RawTagDetails)[];
    readonly singular: string;
    readonly plural: string;
}> = [
    { key: 'movies', rawKeys: ['movieIds'], singular: 'movie', plural: 'movies' },
    { key: 'series', rawKeys: ['seriesIds'], singular: 'series', plural: 'series' },
    { key: 'artists', rawKeys: ['artistIds'], singular: 'artist', plural: 'artists' },
    { key: 'indexers', rawKeys: ['indexerIds'], singular: 'indexer', plural: 'indexers' },
    { key: 'notifications', rawKeys: ['notificationIds'], singular: 'notification', plural: 'notifications' },
    { key: 'delayProfiles', rawKeys: ['delayProfileIds'], singular: 'delay profile', plural: 'delay profiles' },
    { key: 'importLists', rawKeys: ['importListIds'], singular: 'import list', plural: 'import lists' },
    { key: 'releaseProfiles', rawKeys: ['releaseProfileIds', 'restrictionIds'], singular: 'release profile', plural: 'release profiles' },
    { key: 'excludedReleaseProfiles', rawKeys: ['excludedReleaseProfileIds'], singular: 'excluded release profile', plural: 'excluded release profiles' },
    { key: 'downloadClients', rawKeys: ['downloadClientIds'], singular: 'download client', plural: 'download clients' },
    { key: 'autoTags', rawKeys: ['autoTagIds'], singular: 'auto-tag', plural: 'auto-tags' },
    { key: 'other', rawKeys: [], singular: 'other reference', plural: 'other references' }
];

const KNOWN_DETAIL_KEYS = new Set<string>(['id', 'label', ...USAGE_SPECS.flatMap(spec => spec.rawKeys)]);

const countIds = (ids: unknown): number => (Array.isArray(ids) ? ids.length : 0);

/** True when `label` matches the *arr tag format (`^[a-z0-9-]+$`). */
export const isValidTagLabel = (label: string): boolean => TAG_LABEL_PATTERN.test(label);

/** Validates a tag label against the *arr tag format (`^[a-z0-9-]+$`). */
export function assertValidTagLabel(service: string, label: string, field = 'label'): string {
    if (!isValidTagLabel(label)) {
        throw new ServiceError(
            'InvalidRequest',
            service,
            `invalid tag ${field} "${shownValue(label)}": tags must match ^[a-z0-9-]+$`,
            {
                remedy: 'Use only lowercase letters (a-z), digits (0-9) and hyphens (-), for example "keep" or "prefer-4k".'
            }
        );
    }
    return label;
}

function mapTagUsage(row: RawTagDetails): TagUsage {
    const counts: Record<UsageBucket, number> = {
        movies: 0,
        series: 0,
        artists: 0,
        indexers: 0,
        notifications: 0,
        delayProfiles: 0,
        importLists: 0,
        releaseProfiles: 0,
        excludedReleaseProfiles: 0,
        downloadClients: 0,
        autoTags: 0,
        other: 0
    };

    for (const spec of USAGE_SPECS) {
        let sum = 0;
        for (const rawKey of spec.rawKeys) {
            sum += countIds(row[rawKey]);
        }
        counts[spec.key] = sum;
    }

    for (const [key, value] of Object.entries(row as Record<string, unknown>)) {
        if (KNOWN_DETAIL_KEYS.has(key) || !key.endsWith('Ids')) continue;
        counts.other += countIds(value);
    }

    const total = USAGE_SPECS.reduce((sum, spec) => sum + counts[spec.key], 0);
    return { ...counts, total };
}

/** Human-readable breakdown of tag usage counts for previews and conflict refusals. */
export function formatTagUsage(usage: TagUsage): string {
    const parts = USAGE_SPECS.flatMap(spec => {
        const count = usage[spec.key];
        return count > 0 ? [`${count} ${count === 1 ? spec.singular : spec.plural}`] : [];
    });
    return parts.length === 0 ? 'no items or rules' : parts.join(', ');
}

export async function readArrTagDetails(http: ServiceHttp, service: string): Promise<TagDetail[]> {
    const rows = await http.getArray<RawTagDetails>(`${http.apiRoot}/tag/detail`);
    return rows
        .filter((row): row is RawTagDetails & { id: number; label: string } => typeof row.id === 'number' && typeof row.label === 'string')
        .map(row => ({
            id: row.id,
            label: row.label,
            display: fenceText(row.label, { service, field: 'label' }),
            usage: mapTagUsage(row)
        }));
}

/**
 * True when an error from a mutating *arr request leaves the remote outcome
 * uncertain (ambiguous transport errors such as timeout, dropped connection,
 * unreadable 2xx or 408/502/504/522/524, plus HTTP 503).
 */
export function isUncertainArrWriteError(err: unknown): boolean {
    return isAmbiguousTransportError(err) || (err instanceof ServiceError && err.status === 503);
}

async function runTagMutation<T>(fn: () => Promise<T>, onMutated?: () => void): Promise<T> {
    try {
        const res = await fn();
        onMutated?.();
        return res;
    } catch (err) {
        if (isUncertainArrWriteError(err)) onMutated?.();
        throw err;
    }
}

export async function createArrTag(
    http: ServiceHttp,
    service: string,
    label: string,
    onMutated?: () => void
): Promise<Tag> {
    assertValidTagLabel(service, label);
    return runTagMutation(async () => {
        const created = await http.post<RawTag>(`${http.apiRoot}/tag`, { label });
        if (typeof created?.id !== 'number' || !Number.isInteger(created.id) || created.id <= 0) {
            throw new ServiceError('UpstreamError', service, `${service} returned no id for the created tag "${label}"`, {
                remedy: 'It may still have been created. Check get_instance_options before trying again.',
                ambiguous: true
            });
        }
        const actualLabel = typeof created.label === 'string' && created.label !== '' ? created.label : label;
        return {
            id: created.id,
            label: actualLabel,
            display: fenceText(actualLabel, { service, field: 'label' })
        };
    }, onMutated);
}

/**
 * Creates tags sequentially, preserving `ServiceError.kind`, `detail`, `status`,
 * `ambiguous` and `cause` if any tag fails or ends with an uncertain outcome
 * while naming every tag already created.
 */
export async function createArrTagsInOrder(
    adapter: TagManageCapable & { readonly id: string },
    labels: readonly string[],
    partialRemedy: string
): Promise<Tag[]> {
    const created: Tag[] = [];
    for (const label of labels) {
        try {
            created.push(await adapter.createTag(label));
        } catch (err) {
            const uncertain = isUncertainArrWriteError(err);
            if (created.length === 0 && !uncertain) throw err;
            const kind = err instanceof ServiceError ? err.kind : 'UpstreamError';
            const detail = err instanceof ServiceError ? err.detail : err instanceof Error ? err.message : String(err);
            if (created.length === 0) {
                throw new ServiceError(
                    kind,
                    adapter.id,
                    `creating tag "${label}" ended with an uncertain outcome: ${detail}`,
                    {
                        remedy: `Tag "${label}" may still have been created; check get_instance_options before retrying.`,
                        ...(err instanceof ServiceError && err.status !== undefined ? { status: err.status } : {}),
                        ambiguous: true,
                        cause: err
                    }
                );
            }
            const done = created.map(t => `${t.display} (id ${t.id})`).join(', ');
            throw new ServiceError(
                kind,
                adapter.id,
                uncertain
                    ? `created ${done}, then creating tag "${label}" ended with an uncertain outcome: ${detail}`
                    : `created ${done}, then failed creating tag "${label}": ${detail}`,
                {
                    remedy: uncertain
                        ? `Tag "${label}" may still have been created; check get_instance_options before retrying. ${partialRemedy}`
                        : partialRemedy,
                    ...(err instanceof ServiceError && err.status !== undefined ? { status: err.status } : {}),
                    ...(uncertain ? { ambiguous: true } : {}),
                    cause: err
                }
            );
        }
    }
    return created;
}

export async function renameArrTag(
    http: ServiceHttp,
    service: string,
    id: number,
    label: string,
    onMutated?: () => void
): Promise<Tag> {
    assertValidTagLabel(service, label, 'new_label');
    if (!Number.isInteger(id) || id <= 0) {
        throw new ServiceError('InvalidRequest', service, `"${id}" is not a valid tag id`, {
            remedy: 'Pass a positive integer tag id.'
        });
    }
    return runTagMutation(async () => {
        const updated = await http.put<RawTag>(`${http.apiRoot}/tag/${id}`, { id, label });
        const actualId = typeof updated?.id === 'number' && Number.isInteger(updated.id) && updated.id > 0 ? updated.id : id;
        const actualLabel = typeof updated?.label === 'string' && updated.label !== '' ? updated.label : label;
        return {
            id: actualId,
            label: actualLabel,
            display: fenceText(actualLabel, { service, field: 'label' })
        };
    }, onMutated);
}

/**
 * Radarr, Sonarr and Lidarr (`TagService.Delete`) refuse deleting any tag still
 * referenced by items, rules or (on Lidarr) root-folder defaults with HTTP 409.
 */
export async function deleteArrTag(
    http: ServiceHttp,
    service: string,
    id: number,
    onMutated?: () => void
): Promise<void> {
    if (!Number.isInteger(id) || id <= 0) {
        throw new ServiceError('InvalidRequest', service, `"${id}" is not a valid tag id`, {
            remedy: 'Pass a positive integer tag id.'
        });
    }
    return runTagMutation(async () => {
        try {
            await http.delete(`${http.apiRoot}/tag/${id}`);
        } catch (err) {
            if (err instanceof ServiceError && err.status === 409) {
                throw new ServiceError('InvalidRequest', service, `cannot delete tag #${id}: ${service} reports it is still in use`, {
                    status: err.status,
                    cause: err,
                    remedy: 'Remove this tag from every referencing item, rule or root-folder default first (use update_media for library items), then delete it.'
                });
            }
            throw err;
        }
    }, onMutated);
}
