import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { ServiceError } from '../core/errors.ts';
import { fenceText } from '../core/fence.ts';
import { shownValue } from '../core/pastedUrl.ts';
import {
    assertValidTagLabel,
    createArrTagsInOrder,
    formatTagUsage,
    isUncertainArrWriteError,
    isValidTagLabel
} from '../services/arrTags.ts';
import {
    hasTagManagement,
    type ServiceAdapter,
    type Tag,
    type TagDetail,
    type TagManageCapable,
    type TagUsage
} from '../services/types.ts';
import { serviceTarget, targetInput } from './serviceTarget.ts';
import { registerWriteTool, type WriteContext, type WritePlan } from './write.ts';

/**
 * Tag lifecycle management (create, rename, delete) for Radarr, Sonarr and
 * Lidarr (#51).
 *
 * Tier boundary:
 * - `create` is safe: adds new tag definitions without touching any item or rule.
 * - `rename` is safe for labels matching `^[a-z0-9-]+$`: updates the label on an
 *   existing tag id while keeping all referencing items and rules attached, and
 *   is reversible by renaming it back. Renaming a legacy label outside
 *   `^[a-z0-9-]+$` escalates the plan's tier to `destructive` so the harness
 *   enforces `destructive` permission (while keeping `dry_run` ungated) and
 *   records the escalated tier in the token and audit log.
 * - `delete` is destructive: permanently removes the tag id (recreating the same
 *   label allocates a new id). Upstream `TagService.Delete` refuses tags still
 *   in use with HTTP 409, so `plan` refuses whenever `/tag/detail` reports
 *   references and `deleteArrTag` translates any upstream 409 conflict (such as
 *   Lidarr root-folder defaults or concurrent assignments) into a clear remedy.
 */

type TagManageable = ServiceAdapter & TagManageCapable;

const TARGET = serviceTarget({
    services: ['radarr', 'sonarr', 'lidarr'],
    can: hasTagManagement,
    cannot: 'cannot manage tags',
    hint: 'Radarr, Sonarr and Lidarr support tag management.'
});

const ManageTagInput = z.object({
    ...targetInput(TARGET, '{{or: radarr=radarr; sonarr=sonarr; lidarr=lidarr}}.'),
    action: z
        .enum(['create', 'rename', 'delete'])
        .describe('create (safe), rename (safe), or delete (destructive).'),
    id: z.coerce
        .number()
        .int()
        .positive()
        .optional()
        .describe('rename or delete: existing tag id (alternative to `label`).'),
    label: z
        .string()
        .min(1)
        .optional()
        .describe('Tag label: label to create, or current label to rename or delete.'),
    labels: z
        .array(z.string().min(1))
        .min(1)
        .optional()
        .describe('create only: list of tag labels to create in one call.'),
    new_label: z
        .string()
        .min(1)
        .optional()
        .describe('rename only: new tag label matching ^[a-z0-9-]+$.')
});

type CreateBound = {
    action: 'create';
    labels: string[];
    skipped: Array<{ id: number; label: string }>;
};

type RenameBound = {
    action: 'rename';
    tagId: number;
    currentLabel: string;
    newLabel: string;
    usage: TagUsage;
};

type DeleteBound = {
    action: 'delete';
    tagId: number;
    label: string;
    usage: TagUsage;
};

type ManageTagBound = CreateBound | RenameBound | DeleteBound;

function availableTagsRemedy(tags: readonly Tag[]): string {
    if (tags.length === 0) return 'This instance has no tags configured.';
    return `Available: ${tags.map(t => `${t.display} (id ${t.id})`).join('; ')}.`;
}

function resolveExistingTag(
    details: readonly TagDetail[],
    serviceId: string,
    id: number | undefined,
    label: string | undefined
): TagDetail {
    if (id !== undefined) {
        const found = details.find(t => t.id === id);
        if (found === undefined) {
            throw new ServiceError('NotFound', serviceId, `no tag on ${serviceId} has id ${id}`, {
                remedy: availableTagsRemedy(details)
            });
        }
        if (label !== undefined && found.label.toLowerCase() !== label.toLowerCase()) {
            throw new ServiceError(
                'InvalidRequest',
                serviceId,
                `tag #${id} on ${serviceId} has label ${found.display}, not "${shownValue(label)}"`,
                { remedy: 'Pass either `id` or `label`, or make sure both identify the same tag.' }
            );
        }
        return found;
    }

    if (label === undefined) {
        throw new ServiceError('InvalidRequest', serviceId, 'specify `id` or `label` to identify the tag', {
            remedy: availableTagsRemedy(details)
        });
    }

    const matches = details.filter(t => t.label.toLowerCase() === label.toLowerCase());
    if (matches.length === 0) {
        throw new ServiceError('NotFound', serviceId, `no tag on ${serviceId} matches "${shownValue(label)}"`, {
            remedy: availableTagsRemedy(details)
        });
    }
    if (matches.length > 1) {
        throw new ServiceError(
            'InvalidRequest',
            serviceId,
            `multiple tags on ${serviceId} match "${shownValue(label)}": ${matches.map(t => `${t.display} (id ${t.id})`).join(', ')}`,
            { remedy: 'Pass `id` to select one tag unambiguously.' }
        );
    }
    return matches[0]!;
}

async function planCreate(
    adapter: TagManageable,
    args: { id?: number | undefined; label?: string | undefined; labels?: string[] | undefined; new_label?: string | undefined }
): Promise<WritePlan<CreateBound>> {
    if (args.id !== undefined) {
        throw new ServiceError('InvalidRequest', adapter.id, 'create takes `label` or `labels`, not `id`', {
            remedy: 'Pass `label` for one tag or `labels` for several. Use `rename` or `delete` with `id`.'
        });
    }
    if (args.new_label !== undefined) {
        throw new ServiceError('InvalidRequest', adapter.id, 'create takes `label` or `labels`, not `new_label`', {
            remedy: 'Drop `new_label`; it only applies to `action: "rename"`.'
        });
    }
    if (args.label !== undefined && args.labels !== undefined) {
        throw new ServiceError('InvalidRequest', adapter.id, 'pass either `label` or `labels` for create, not both', {
            remedy: 'Use `label` for a single tag or `labels` for a list.'
        });
    }
    const rawRequested = args.labels ?? (args.label === undefined ? undefined : [args.label]);
    if (rawRequested === undefined || rawRequested.length === 0) {
        throw new ServiceError('InvalidRequest', adapter.id, 'create requires `label` or `labels`', {
            remedy: 'Pass `label` (for example "keep") or `labels` (for example ["keep", "prefer-4k"]).'
        });
    }

    const uniqueRequested = [...new Set(rawRequested)];
    for (const item of uniqueRequested) {
        assertValidTagLabel(adapter.id, item);
    }

    const existingTags = await adapter.listTags();
    const byLower = new Map(existingTags.map(t => [t.label.toLowerCase(), t]));
    const skipped: Tag[] = [];
    const toCreate: string[] = [];

    for (const item of uniqueRequested) {
        const hit = byLower.get(item.toLowerCase());
        if (hit !== undefined) skipped.push(hit);
        else toCreate.push(item);
    }

    if (toCreate.length === 0) {
        const single = skipped.length === 1 ? skipped[0] : undefined;
        return {
            target: single !== undefined ? `${adapter.id}:${single.id}` : `${adapter.id}:create:${uniqueRequested.join(',')}`,
            summary:
                single !== undefined
                    ? `Tag ${single.display} (id ${single.id}) already exists on ${adapter.id}.`
                    : `All requested tags already exist on ${adapter.id}: ${skipped.map(t => `${t.display} (id ${t.id})`).join(', ')}.`,
            effects: [],
            noop: true
        };
    }

    const summary =
        toCreate.length === 1
            ? `Create tag "${toCreate[0]}" on ${adapter.id}.`
            : `Create ${toCreate.length} tags on ${adapter.id}: ${toCreate.join(', ')}.`;

    const effects: string[] = [
        toCreate.length === 1
            ? `Creates tag "${toCreate[0]}" on ${adapter.id}.`
            : `Creates ${toCreate.length} tags on ${adapter.id}: ${toCreate.join(', ')}.`,
        ...(skipped.length === 0
            ? []
            : [
                  `Skips ${skipped.length} already existing tag${skipped.length === 1 ? '' : 's'}: ${skipped.map(t => `${t.display} (id ${t.id})`).join(', ')}.`
              ]),
        `Non-destructive: creates the tag definition${toCreate.length === 1 ? '' : 's'} without assigning ${toCreate.length === 1 ? 'it' : 'them'} to any item or rule.`
    ];

    return {
        target: `${adapter.id}:create:${toCreate.join(',')}`,
        summary,
        effects,
        args: {
            action: 'create',
            labels: toCreate,
            skipped: skipped.map(t => ({ id: t.id, label: t.label }))
        }
    };
}

async function planRename(
    adapter: TagManageable,
    args: { id?: number | undefined; label?: string | undefined; labels?: string[] | undefined; new_label?: string | undefined }
): Promise<WritePlan<RenameBound>> {
    if (args.labels !== undefined) {
        throw new ServiceError('InvalidRequest', adapter.id, 'rename takes a single tag via `id` or `label`, not `labels`', {
            remedy: 'Pass `id` or `label` along with `new_label`.'
        });
    }
    if (args.new_label === undefined) {
        throw new ServiceError('InvalidRequest', adapter.id, 'rename requires `new_label`', {
            remedy: 'Pass `new_label` matching ^[a-z0-9-]+$.'
        });
    }
    if (args.id === undefined && args.label === undefined) {
        throw new ServiceError('InvalidRequest', adapter.id, 'rename requires `id` or `label` to identify the tag', {
            remedy: 'Pass the current tag `label` or `id` along with `new_label`.'
        });
    }
    assertValidTagLabel(adapter.id, args.new_label, 'new_label');

    const details = await adapter.listTagDetails();
    const existing = resolveExistingTag(details, adapter.id, args.id, args.label);
    const target = `${adapter.id}:${existing.id}`;

    if (existing.label === args.new_label) {
        return {
            target,
            summary: `Tag ${existing.display} (id ${existing.id}) already has label "${args.new_label}" on ${adapter.id}.`,
            effects: [],
            noop: true
        };
    }

    const conflict = details.find(t => t.id !== existing.id && t.label.toLowerCase() === args.new_label!.toLowerCase());
    if (conflict !== undefined) {
        throw new ServiceError(
            'InvalidRequest',
            adapter.id,
            `tag "${args.new_label}" already exists on ${adapter.id} (id ${conflict.id})`,
            { remedy: 'Choose a different `new_label`, or delete the conflicting tag first.' }
        );
    }

    const legacyLabel = !isValidTagLabel(existing.label);

    const usageLine =
        existing.usage.total === 0
            ? 'Reported by /tag/detail as referenced by no items or rules.'
            : `Reported by /tag/detail as referenced by ${formatTagUsage(existing.usage)} (${existing.usage.total} total). All existing references stay attached to tag #${existing.id} under the new label.`;

    const reversibilityLine = !legacyLabel
        ? `Reversible by renaming tag #${existing.id} back to ${existing.display}.`
        : `Note: the current label ${existing.display} does not match ^[a-z0-9-]+$, so it may not be restorable after the rename (manage_tag cannot set it, and current service versions may reject it too).`;

    return {
        target,
        ...(legacyLabel ? { tier: 'destructive' as const } : {}),
        summary: `Rename tag ${existing.display} (id ${existing.id}) to "${args.new_label}" on ${adapter.id}.`,
        effects: [
            `Renames tag #${existing.id} from ${existing.display} to "${args.new_label}" on ${adapter.id}.`,
            usageLine,
            reversibilityLine
        ],
        args: {
            action: 'rename',
            tagId: existing.id,
            currentLabel: existing.label,
            newLabel: args.new_label,
            usage: existing.usage
        }
    };
}

async function planDelete(
    adapter: TagManageable,
    args: { id?: number | undefined; label?: string | undefined; labels?: string[] | undefined; new_label?: string | undefined }
): Promise<WritePlan<DeleteBound>> {
    if (args.labels !== undefined) {
        throw new ServiceError('InvalidRequest', adapter.id, 'delete takes a single tag via `id` or `label`, not `labels`', {
            remedy: 'Delete one tag at a time by passing `id` or `label`.'
        });
    }
    if (args.new_label !== undefined) {
        throw new ServiceError('InvalidRequest', adapter.id, 'delete does not take `new_label`', {
            remedy: 'Drop `new_label`, or use `action: "rename"` to rename the tag instead.'
        });
    }
    if (args.id === undefined && args.label === undefined) {
        throw new ServiceError('InvalidRequest', adapter.id, 'delete requires `id` or `label` to identify the tag', {
            remedy: 'Pass the tag `id` or `label` to delete.'
        });
    }

    const details = await adapter.listTagDetails();
    const existing = resolveExistingTag(details, adapter.id, args.id, args.label);

    if (existing.usage.total > 0) {
        throw new ServiceError(
            'InvalidRequest',
            adapter.id,
            `tag ${existing.display} (id ${existing.id}) is still referenced by ${formatTagUsage(existing.usage)} (${existing.usage.total} total) and cannot be deleted while in use`,
            {
                remedy: 'Remove this tag from every referencing item and rule first (use update_media for library items, or the service UI for indexers, notifications and profiles), then delete it.'
            }
        );
    }

    const target = `${adapter.id}:${existing.id}`;
    const lidarrNote =
        adapter.type === 'lidarr'
            ? ' Note: Lidarr omits root-folder default tags from /tag/detail and will still refuse deletion if a root folder uses this tag.'
            : '';

    return {
        target,
        summary: `Delete unused tag ${existing.display} (id ${existing.id}) from ${adapter.id}.`,
        effects: [
            `Reported by /tag/detail as referenced by no items or rules.${lidarrNote}`,
            `Permanently deletes tag #${existing.id} (${existing.display}) from ${adapter.id}. Recreating the label later allocates a new id.`
        ],
        args: {
            action: 'delete',
            tagId: existing.id,
            label: existing.label,
            usage: existing.usage
        }
    };
}

export function registerManageTag(
    server: McpServer,
    context: WriteContext,
    adapters: readonly ServiceAdapter[]
): void {
    registerWriteTool(server, context, {
        name: 'manage_tag',
        title: 'Create, rename or delete a tag',
        description:
            'Creates, renames or deletes tags in {{and: radarr=Radarr; sonarr=Sonarr; lidarr=Lidarr}}. `create` (safe) validates `^[a-z0-9-]+$` and skips existing tags. `rename` (safe) keeps references attached and reports usage. `delete` (destructive) deletes an unused tag and refuses tags still in use. Previews first; confirm to apply.',
        inputSchema: ManageTagInput,
        target: { adapters, to: TARGET },
        operation: 'manage_tag',
        tier: ({ action }) => (action === 'delete' ? 'destructive' : 'safe'),

        async plan(args, adapter): Promise<WritePlan<ManageTagBound>> {
            if (args.action === 'create') return planCreate(adapter, args);
            if (args.action === 'rename') return planRename(adapter, args);
            return planDelete(adapter, args);
        },

        async apply(plan, _args, adapter) {
            const bound = plan.args;
            if (bound === undefined) throw new Error('manage_tag: the plan bound no tag action');

            if (bound.action === 'create') {
                let created: Tag[];
                try {
                    created = await createArrTagsInOrder(
                        adapter,
                        bound.labels,
                        'Already-created tags remain on the service. Call manage_tag again to create only the remaining labels.'
                    );
                } catch (err) {
                    context.library.invalidate();
                    throw err;
                }
                return {
                    service: adapter.id,
                    created: created.map(t => ({ id: t.id, label: t.display })),
                    ...(bound.skipped.length === 0
                        ? {}
                        : {
                              skipped: bound.skipped.map(t => ({
                                  id: t.id,
                                  label: fenceText(t.label, { service: adapter.id, field: 'label' })
                              }))
                          })
                };
            }

            if (bound.action === 'rename') {
                try {
                    const renamed = await adapter.renameTag(bound.tagId, bound.newLabel);
                    return {
                        renamed: {
                            id: renamed.id,
                            from: fenceText(bound.currentLabel, { service: adapter.id, field: 'label' }),
                            to: renamed.display
                        }
                    };
                } catch (err) {
                    if (!isUncertainArrWriteError(err)) throw err;
                    context.library.invalidate();
                    const kind = err instanceof ServiceError ? err.kind : 'UpstreamError';
                    const detail = err instanceof ServiceError ? err.detail : err instanceof Error ? err.message : String(err);
                    throw new ServiceError(
                        kind,
                        adapter.id,
                        `renaming tag #${bound.tagId} to "${bound.newLabel}" ended with an uncertain outcome: ${detail}`,
                        {
                            remedy: 'The rename may already have been applied. Check get_instance_options before retrying.',
                            ...(err instanceof ServiceError && err.status !== undefined ? { status: err.status } : {}),
                            ambiguous: true,
                            cause: err
                        }
                    );
                }
            }

            try {
                await adapter.deleteTag(bound.tagId);
            } catch (err) {
                if (!isUncertainArrWriteError(err)) throw err;
                context.library.invalidate();
                const kind = err instanceof ServiceError ? err.kind : 'UpstreamError';
                const detail = err instanceof ServiceError ? err.detail : err instanceof Error ? err.message : String(err);
                throw new ServiceError(
                    kind,
                    adapter.id,
                    `deleting tag #${bound.tagId} ended with an uncertain outcome: ${detail}`,
                    {
                        remedy: 'The deletion may already have been applied. Check get_instance_options before retrying.',
                        ...(err instanceof ServiceError && err.status !== undefined ? { status: err.status } : {}),
                        ambiguous: true,
                        cause: err
                    }
                );
            }
            return {
                deleted: `${adapter.id}:${bound.tagId}`,
                label: fenceText(bound.label, { service: adapter.id, field: 'label' })
            };
        },

        applied(outcome, plan) {
            const res = outcome as { service?: string; created?: Array<{ id: number; label: string }> } | undefined;
            if (plan.args?.action === 'create' && Array.isArray(res?.created) && res.created.length > 0) {
                const list = res.created.map(t => `${t.label} (id ${t.id})`).join(', ');
                return `Applied. Created ${res.created.length === 1 ? 'tag' : `${res.created.length} tags`} on ${res.service ?? plan.target}: ${list}.`;
            }
            return undefined;
        }
    });
}
