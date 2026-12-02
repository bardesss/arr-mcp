import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { ServiceError } from '../core/errors.ts';
import { fenceText } from '../core/fence.ts';
import { hasHistoryFail, type HistoryEntry, type RedownloadFailedConfig, type ServiceAdapter } from '../services/types.ts';
import { serviceTarget, targetInput } from './serviceTarget.ts';
import { registerWriteTool, type WriteContext, type WritePlan } from './write.ts';

/**
 * Mark a history event as failed (`POST /history/failed/{id}`), blocklisting
 * an already-imported release without deleting imported library files or
 * needing a queue row (#13).
 *
 * Destructive tier, aligned with `remove_queue_item` (`blocklist: true`) and
 * CONTRIBUTING.md: it durably adds the release to the blocklist and, when
 * Redownload Failed is enabled, triggers an automatic search for a replacement.
 */

const TARGET = serviceTarget({
    services: ['radarr', 'sonarr', 'whisparr', 'lidarr'],
    can: hasHistoryFail,
    cannot: 'cannot mark history events as failed',
    hint: 'Take `service` and `id` from get_history.'
});

const MarkHistoryFailedInput = z.object({
    ...targetInput(TARGET),
    id: z
        .string()
        .min(1)
        .describe(
            'The history event id from get_history (`source: "services"`: `grabbed`, or `imported` to resolve its matching `grabbed` event via `downloadId`).'
        )
});

type MarkHistoryFailedBound = {
    service: string;
    historyId: string;
    requestedId?: string;
    affectedGrabIds: string[];
    packScopeUnknown: boolean;
    alreadyFailed: boolean;
    redownloadFailed: boolean | 'unknown';
    redownloadFailedFromInteractiveSearch: boolean | 'unknown';
};

function candidateList(candidates: readonly HistoryEntry[]): string {
    const shown = candidates
        .slice(0, 5)
        .map(c => `#${c.id} (${c.title === '' ? 'unnamed release' : c.title})`)
        .join(', ');
    const more = candidates.length > 5 ? ` and ${candidates.length - 5} more` : '';
    return `${shown}${more}`;
}

function redownloadWarning(service: string, config: RedownloadFailedConfig): { warn: boolean; text: string } {
    if (config.autoRedownloadFailed === true) {
        if (config.autoRedownloadFailedFromInteractiveSearch === true) {
            return {
                warn: true,
                text: `Warning: Redownload Failed is on in ${service} (including for interactive searches), so marking this event failed will trigger an automatic search for a replacement release.`
            };
        }
        if (config.autoRedownloadFailedFromInteractiveSearch === false) {
            return {
                warn: true,
                text: `Warning: Redownload Failed is on in ${service} (off for interactive searches), so marking this event failed will trigger an automatic search for a replacement release unless the grab came from an interactive search.`
            };
        }
        return {
            warn: true,
            text: `Warning: Redownload Failed is on in ${service}, so marking this event failed will trigger an automatic search for a replacement release (unless the grab came from an interactive search and Redownload Failed from Interactive Search is off).`
        };
    }
    if (config.autoRedownloadFailed === false) {
        return {
            warn: false,
            text: `Redownload Failed is off in ${service}, so marking this event failed will not start an automatic replacement search.`
        };
    }
    return {
        warn: true,
        text: `Warning: could not determine ${service}'s Redownload Failed setting, so marking this event failed may also trigger an automatic search for a replacement release.`
    };
}

export function registerMarkHistoryFailed(
    server: McpServer,
    context: WriteContext,
    adapters: readonly ServiceAdapter[]
): void {
    registerWriteTool(server, context, {
        name: 'mark_history_failed',
        title: 'Mark a history event as failed',
        description:
            'Marks an *arr history event as failed, adding the release to its blocklist without deleting imported files or needing a queue item. Take `service` and `id` from get_history: pass a `grabbed` event id, or an `imported` event id to resolve its `grabbed` row via `downloadId`. Destructive tier: the blocklist entry persists and Redownload Failed may start a search (the preview warns when it is on or unknown). Previews first; confirm to apply.',
        inputSchema: MarkHistoryFailedInput,
        target: { adapters, to: TARGET },
        operation: 'mark_history_failed',
        tier: 'destructive',

        async plan({ id }, adapter): Promise<WritePlan<MarkHistoryFailedBound>> {
            const lookup = await adapter.findHistoryForFail(id);
            if (!lookup.found) {
                if (lookup.searched !== undefined) {
                    const scope =
                        lookup.total === undefined
                            ? `the newest ${lookup.searched} records`
                            : `the newest ${lookup.searched} of ${lookup.total} records`;
                    throw new ServiceError(
                        'NotFound',
                        adapter.id,
                        `history id "${id}" was not found in ${scope} on ${adapter.id}`,
                        {
                            remedy: `Older history records are not scanned automatically. Check get_history for a recent id, or mark this event failed directly in ${adapter.id}.`
                        }
                    );
                }
                throw new ServiceError('NotFound', adapter.id, `nothing in ${adapter.id}'s history has id "${id}"`, {
                    remedy: 'Call get_history for a current list of history event ids.'
                });
            }

            const rawEvent = lookup.requested.rawEvent;
            const requestedLabel =
                rawEvent === undefined || rawEvent === ''
                    ? lookup.requested.event
                    : lookup.requested.event === 'unknown'
                      ? fenceText(rawEvent, { service: adapter.id, field: 'eventType' })
                      : rawEvent;

            if (lookup.status === 'not_grabbed') {
                if (lookup.requested.rawEvent === 'downloadFailed') {
                    throw new ServiceError(
                        'InvalidRequest',
                        adapter.id,
                        `history event #${lookup.requested.id} is already a failed event (${requestedLabel}), not a grabbed event`,
                        {
                            remedy: 'To mark the original grab failed again, call get_history with `event_type: "grabbed"` and pass that event\'s `id`.'
                        }
                    );
                }
                throw new ServiceError(
                    'InvalidRequest',
                    adapter.id,
                    `history event #${lookup.requested.id} is ${requestedLabel}; mark_history_failed requires a grabbed event (or an imported event with a downloadId)`,
                    {
                        remedy: 'Call get_history with `event_type: "grabbed"` and pass that event\'s `id`.'
                    }
                );
            }

            if (lookup.status === 'no_download_id') {
                throw new ServiceError(
                    'InvalidRequest',
                    adapter.id,
                    `history event #${lookup.requested.id} (${requestedLabel}) has no downloadId, so its grabbed event cannot be resolved`,
                    {
                        remedy: 'Manually imported files have no grab record to mark failed. Call get_history with `event_type: "grabbed"` if a grab exists.'
                    }
                );
            }

            if (lookup.status === 'incomplete_download_scan') {
                const count =
                    lookup.total === undefined
                        ? `${lookup.searched} records`
                        : `${lookup.searched} of ${lookup.total} records`;
                throw new ServiceError(
                    'UpstreamError',
                    adapter.id,
                    `history scan for history event #${lookup.requested.id}'s downloadId was incomplete (${count} read), so the matching grabbed event could not be resolved safely`,
                    {
                        remedy: `Call get_history with \`event_type: "grabbed"\` and pass the exact grabbed event \`id\` directly, or mark it failed in ${adapter.id}.`
                    }
                );
            }

            if (lookup.status === 'no_grab') {
                throw new ServiceError(
                    'NotFound',
                    adapter.id,
                    `history event #${lookup.requested.id} (${requestedLabel}) has no matching grabbed event in ${adapter.id}'s history`,
                    {
                        remedy: 'The grab may have been added outside the service or pruned from history. Call get_history with `event_type: "grabbed"` to check whether a grab record exists.'
                    }
                );
            }

            if (lookup.status === 'media_mismatch') {
                throw new ServiceError(
                    'InvalidRequest',
                    adapter.id,
                    `history event #${lookup.requested.id} (${requestedLabel}) shares a downloadId only with grabbed event(s) for a different library item: ${candidateList(lookup.candidates)}`,
                    { remedy: 'Check the item and pass the exact `grabbed` event `id` from get_history if you want to mark it failed.' }
                );
            }

            if (lookup.status === 'part_mismatch') {
                const noun = adapter.type === 'lidarr' ? 'album' : 'episode';
                throw new ServiceError(
                    'InvalidRequest',
                    adapter.id,
                    `history event #${lookup.requested.id} (${requestedLabel}) shares a downloadId only with grabbed event(s) for a different ${noun}: ${candidateList(lookup.candidates)}`,
                    { remedy: 'Check the pack and pass the exact `grabbed` event `id` from get_history if you want to mark it failed.' }
                );
            }

            if (lookup.status === 'grab_after_import') {
                throw new ServiceError(
                    'InvalidRequest',
                    adapter.id,
                    `grabbed event(s) for history event #${lookup.requested.id}'s downloadId are newer than the import: ${candidateList(lookup.candidates)}`,
                    { remedy: 'Pass the exact `grabbed` event `id` from get_history if you intend to mark that grab failed.' }
                );
            }

            if (lookup.status === 'ambiguous') {
                throw new ServiceError(
                    'InvalidRequest',
                    adapter.id,
                    `history event #${lookup.requested.id} matched multiple distinct grabbed events for its downloadId: ${candidateList(lookup.candidates)}`,
                    { remedy: 'Pass the exact `grabbed` event `id` from get_history.' }
                );
            }

            const { requested, grab, alreadyFailed, affectedGrabIds, packScopeUnknown } = lookup;
            const redownload = await adapter.readRedownloadFailedConfig();
            const redownloadLine = redownloadWarning(adapter.id, redownload);
            const releaseLabel = grab.title === '' ? 'unnamed release' : grab.title;
            const resolved = requested.id !== grab.id;

            const summary = resolved
                ? `Mark grabbed history event #${grab.id} (${releaseLabel}, resolved from ${requestedLabel} event #${requested.id}) as failed on ${adapter.id} to blocklist the release.`
                : `Mark grabbed history event #${grab.id} (${releaseLabel}) as failed on ${adapter.id} to blocklist the release.`;

            const packSearchClause =
                redownload.autoRedownloadFailed === false
                    ? ''
                    : ' and Redownload Failed may search for every affected item';
            const packEffect =
                adapter.type !== 'radarr' && affectedGrabIds.length > 1
                    ? `This download spans ${packScopeUnknown ? 'at least ' : ''}${affectedGrabIds.length} grabbed history rows (${affectedGrabIds.slice(0, 5).map(x => `#${x}`).join(', ')}${affectedGrabIds.length > 5 ? `, and ${affectedGrabIds.length - 5} more` : ''}); marking #${grab.id} failed applies to the whole pack${packSearchClause}.${packScopeUnknown ? ' Warning: the full pack scope could not be verified.' : ''}`
                    : adapter.type !== 'radarr' && packScopeUnknown
                      ? `Warning: could not verify whether other grabbed history rows share this downloadId, so marking #${grab.id} failed may also apply to other items in the same pack.`
                      : undefined;

            const effects: string[] = [
                ...(redownloadLine.warn ? [redownloadLine.text] : []),
                ...(packEffect === undefined ? [] : [packEffect]),
                ...(resolved
                    ? [`Resolved from ${requestedLabel} history event #${requested.id} to matching grabbed event #${grab.id} via downloadId.`]
                    : []),
                `Adds this release to ${adapter.id}'s blocklist so it will not be grabbed again (remove_blocklist_item undoes the blocklist entry).`,
                'Leaves already-imported files on disk untouched and does not require a queue item.',
                ...(!redownloadLine.warn ? [redownloadLine.text] : []),
                ...(alreadyFailed
                    ? [
                          `Note: ${adapter.id} already has a downloadFailed event for this download; marking it failed again may log another failure${redownload.autoRedownloadFailed === false ? '' : ' or trigger another search'}.`
                      ]
                    : [])
            ];

            return {
                target: `${adapter.id}:${grab.id}`,
                summary,
                effects,
                args: {
                    service: adapter.id,
                    historyId: grab.id,
                    ...(resolved ? { requestedId: requested.id } : {}),
                    affectedGrabIds,
                    packScopeUnknown,
                    alreadyFailed,
                    redownloadFailed: redownload.autoRedownloadFailed ?? 'unknown',
                    redownloadFailedFromInteractiveSearch: redownload.autoRedownloadFailedFromInteractiveSearch ?? 'unknown'
                }
            };
        },

        async apply(plan, _args, adapter) {
            if (plan.args === undefined) throw new Error('mark_history_failed: the plan bound no history id to mark');
            const { historyId, requestedId } = plan.args;
            await adapter.markHistoryFailed(historyId);
            return {
                failed: `${adapter.id}:${historyId}`,
                ...(requestedId === undefined ? {} : { resolvedFrom: `${adapter.id}:${requestedId}` })
            };
        }
    });
}
