import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { VALUES_KEY } from '../config/schema.ts';
import { ServiceError } from '../core/errors.ts';
import {
    hasDownloadTrace,
    hasMarkFailed,
    hasRetry,
    hasTorrentCheck,
    NZBGET_POST_HOLDS,
    RESUME_HELD_QUEUE,
    sabWaits,
    withHold,
    type DownloadTrace,
    type QueueHold,
    type RetryMethod,
    type RetryOutcome,
    type RetryTarget,
    type ServiceAdapter
} from '../services/types.ts';
import { registerWriteTool, type WriteContext, type WritePlan } from './write.ts';
import { targetInput, serviceTarget } from './serviceTarget.ts';
import { appliedRetryAction, applyRetryAction, hasRetryAction, planMarkFailed, planTorrentAction, RETRY_ACTIONS, wrongAction } from './retryActions.ts';

/**
 * "The download failed, try it again", on the usenet client itself, which is
 * where the files and the failure are. Safe tier: a retry only downloads or
 * unpacks again, and the worst case is a second copy, which the preview warns
 * about when an *arr has already moved on.
 *
 * The preview decides the method and binds it into the token, so a job that
 * changed state in between is refused by the adapter rather than sent a verb
 * the preview never showed. The password rides only in `args.password`, which
 * the audit log scrubs; it never reaches the summary, effects or result.
 *
 * The other actions are in `retryActions.ts`.
 */

const TARGET = serviceTarget({
    services: ['sabnzbd', 'nzbget', 'shelfmark', 'radarr', 'sonarr', 'whisparr', 'lidarr', 'transmission', 'qbittorrent', 'deluge'],
    can: hasRetryAction,
    cannot: 'cannot retry a download'
});

/** What each method does, in the words a person would use for it. */
const METHOD_TEXT: Record<RetryMethod, (client: string) => string> = {
    unlock: client => `Gives ${client} the password, so the paused encrypted job carries on downloading.`,
    retry: client => `Asks ${client} to retry the failed job: it fetches what is missing, then repairs and unpacks again.`,
    postprocess: client => `Runs ${client}'s post-processing again (repair, unpack and scripts) on the files it already has.`,
    'retry-failed': client => `Asks ${client} to download the missing articles again, then repair and unpack.`,
    requeue: client => `Puts it back at the front of ${client}'s queue to download again.`
};

/** What the *arrs said about this download, kept from the plan so the result
 *  can repeat it without asking them a second time. */
type ArrView = {
    traces: DownloadTrace[];
    /** *arrs that could not be asked, so their silence proves nothing. */
    unreachable: string[];
};

/**
 * Whether an *arr recorded this download and whether it already replaced it.
 * Every tracing adapter is asked at once; one that cannot be reached is
 * named, rather than failing the preview or passing for "no replacement".
 */
async function askArrs(adapters: readonly ServiceAdapter[], downloadId: string): Promise<ArrView> {
    const answers = await Promise.all(
        adapters.filter(hasDownloadTrace).map(async adapter => {
            try {
                return { trace: await adapter.traceDownload(downloadId) };
            } catch {
                return { unreachable: adapter.id };
            }
        })
    );
    return {
        traces: answers.flatMap(a => (a.trace === undefined ? [] : [a.trace])),
        unreachable: answers.flatMap(a => (a.unreachable === undefined ? [] : [a.unreachable]))
    };
}

/** The preview's lines about replacements. */
function movedOnLines(view: ArrView): string[] {
    const replaced = view.traces.flatMap(trace => {
        const next = trace.replacement;
        if (next === undefined) return [];
        return [
            `${trace.service} has already grabbed ${next.title} (${next.grabbedAt}) for the same media, and ${next.imported ? 'imported it' : 'has not imported it yet'}. Retrying this one may leave two copies.`
        ];
    });
    const unreachable = view.unreachable.map(id => `Could not check ${id} for a replacement, so one it grabbed would not show here.`);
    return [...replaced, ...unreachable];
}

/** The result's lines about the *arrs: who is tracking it, and the
 *  two-copies warning again, since the model may not pass the preview on.
 *  `renewed` is a SABnzbd retry's new nzo_id: the *arr only ever saw the old
 *  one, so it is not tracking the retried job. */
function arrLines(view: ArrView, renewed: boolean): string[] {
    const tracking = view.traces.map(t => t.service);
    const tracked = `${tracking.join(' and ')} ${tracking.length === 1 ? 'is' : 'are'} tracking this download.`;
    const original = `${tracking.join(' and ')} recorded the original grab; the retried job has a new id ${tracking.length === 1 ? 'it does' : 'they do'} not know.`;
    const lines =
        tracking.length > 0
            ? [renewed ? original : tracked]
            : view.unreachable.length > 0
              ? [`No *arr that could be checked recorded this download; could not check ${view.unreachable.join(' or ')}.`]
              : ['No *arr recorded this download, so none will import it on its own.'];
    for (const trace of view.traces) {
        if (trace.replacement !== undefined) {
            lines.push(`${trace.service} had already grabbed ${trace.replacement.title} for the same media, so two copies may now be coming.`);
        }
    }
    return lines;
}

/** Worth importing by hand: still on its way, or finished well. A failure or
 *  a job already gone from the client leaves nothing to import. */
const importable = (outcome: Pick<RetryOutcome, 'state' | 'event'>) =>
    outcome.state === 'downloading' || outcome.state === 'processing' || outcome.event === 'imported';

const describeTarget = (target: RetryTarget, client: string) =>
    `${target.title} is ${target.status} in ${client}'s ${target.where}${target.reason === undefined ? '' : `: ${target.reason}`}.`;

/**
 * A job back in the queue that something still holds: the client paused it
 * itself, its whole queue, or both; or SABnzbd's wait for another download's
 * post-processing, which ends by itself, with or without its own pause.
 */
function heldText(outcome: Pick<RetryOutcome, 'id' | 'status' | 'heldBy' | 'pausedItself'>, client: string): string | undefined {
    const resumeIt = `pause_downloads (\`action: "resume"\` and \`id\` "${outcome.id}")`;
    if (outcome.pausedItself === true && outcome.heldBy === 'queue') {
        return `It is in ${client}'s queue (${outcome.status}), but paused itself, and the whole queue is paused too: resume it with ${resumeIt}, and ${RESUME_HELD_QUEUE}`;
    }
    if (outcome.pausedItself === true && outcome.heldBy === 'postProcessing') {
        return `It is in ${client}'s queue (${outcome.status}), but paused itself, and ${sabWaits(client)}: resume it with ${resumeIt}, and it starts once that ends; ${RESUME_HELD_QUEUE}`;
    }
    if (outcome.pausedItself === true) return `It is in ${client}'s queue (${outcome.status}), but paused itself: resume it with ${resumeIt}.`;
    if (outcome.heldBy === 'queue') return `It is in ${client}'s queue (${outcome.status}), but the whole queue is paused, so it waits there: ${RESUME_HELD_QUEUE}`;
    if (outcome.heldBy === 'postProcessing') return `It is in ${client}'s queue (${outcome.status}), and ${sabWaits(client)}, so the job starts once that ends; ${RESUME_HELD_QUEUE}`;
    return undefined;
}

/**
 * A job in post-processing: where it is, and what holds it there, which only
 * NZBGet says: a paused queue holding the repair files it asked for, paused
 * post-processing, or both, worded as pause_downloads words them.
 */
function processingText(outcome: Pick<RetryOutcome, 'status' | 'stage' | 'heldBy'>, client: string): string {
    const where = outcome.stage === undefined ? `It is being processed (${outcome.status}).` : `It is ${outcome.stage}.`;
    const queue = NZBGET_POST_HOLDS.queue(client, 'with pause_downloads (`action: "resume"` without an `id`)');
    const post = NZBGET_POST_HOLDS.postPaused(client);
    const holds: Readonly<Record<QueueHold, readonly string[]>> = { queue: [queue], postPaused: [post], queueAndPostPaused: [queue, post], postProcessing: [] };
    return [where, ...(outcome.heldBy === undefined ? [] : holds[outcome.heldBy])].join(' ');
}

/** The holds the outcome text reads in each state, the only ones its result carries. */
const HOLDS_READ: Readonly<Record<'downloading' | 'processing', ReadonlySet<QueueHold>>> = {
    downloading: new Set(['queue', 'postProcessing']),
    processing: new Set(['queue', 'postPaused', 'queueAndPostPaused'])
};

/** The result fields that say what holds a job, which `applied` reads back. */
const HOLD_FIELDS: Readonly<Record<QueueHold, readonly HoldFlag[]>> = {
    queue: ['queue_paused'],
    postProcessing: ['post_processing_wait'],
    postPaused: ['post_processing_paused'],
    queueAndPostPaused: ['queue_paused', 'post_processing_paused']
};
const HOLD_FLAGS = ['queue_paused', 'post_processing_wait', 'post_processing_paused'] as const;
type HoldFlag = (typeof HOLD_FLAGS)[number];

/** The hold whose fields are exactly the flags set, whatever their order: how `applied` reads a result's hold back. */
export const holdOf = (flags: Partial<Record<HoldFlag, true>>): QueueHold | undefined =>
    (Object.keys(HOLD_FIELDS) as QueueHold[]).find(hold =>
        HOLD_FLAGS.every(flag => (flags[flag] === true) === HOLD_FIELDS[hold].includes(flag))
    );

/** Where it ended up, in words. A finished rerun with no event is one an *arr
 *  already took out of the client's history, not a failure. */
const describeOutcome = (outcome: Pick<RetryOutcome, 'id' | 'state' | 'status' | 'stage' | 'event' | 'heldBy' | 'pausedItself'>, client: string) => {
    if (outcome.state === 'downloading') return heldText(outcome, client) ?? `It is downloading again (${outcome.status}).`;
    if (outcome.state === 'processing') return processingText(outcome, client);
    if (outcome.event === undefined) {
        return `It ran and is no longer in ${client}'s history; an *arr usually imported it and removed it there.`;
    }
    return `It finished: ${outcome.event} (${outcome.status}).`;
};

const RetryDownloadInput = z.object({
    ...targetInput(TARGET),
    action: z
        .enum(RETRY_ACTIONS)
        .meta({
            [VALUES_KEY]: {
                mark_failed: ['radarr', 'sonarr', 'whisparr', 'lidarr'],
                recheck: ['transmission', 'qbittorrent', 'deluge'],
                reannounce: ['transmission', 'qbittorrent', 'deluge']
            }
        })
        .default('retry'),
    id: z.string().min(1).describe("from that service's get_history or get_queue row"),
    password: z.string().min(1).optional().describe('the archive password, from the site the NZB came from')
});

export function registerRetryDownload(server: McpServer, context: WriteContext, adapters: readonly ServiceAdapter[]): void {
    // Keyed by the plan object, which the harness hands back to `apply` and
    // `applied`. Not in `args`: those bind the token, and an *arr that came
    // back online between preview and confirm would void it.
    const views = new WeakMap<WritePlan, ArrView>();

    registerWriteTool(server, context, {
        name: 'retry_download',
        title: 'Retry a failed download',
        description:
            'For a download that went wrong. [[sabnzbd|nzbget|shelfmark: retry runs {{or: sabnzbd|nzbget=a failed usenet download; shelfmark=a failed or cancelled Shelfmark book}} again. ]][[sabnzbd|nzbget: Give `password` for an encrypted archive; it is never shown back. The preview says if an *arr already grabbed a replacement, since retrying then can leave two copies. ]][[radarr|sonarr|whisparr|lidarr: mark_failed blocklists the bad release behind a get_history row; the preview says whether the *arr searches again and what else that download covers. For one still in the queue use remove_queue_item. ]][[transmission|qbittorrent|deluge: recheck verifies a torrent\'s data and fetches what is damaged; reannounce asks its trackers for peers. ]]Safe tier. Previews first; confirm to apply it.',
        inputSchema: RetryDownloadInput,
        // The resolved instance id, not the bare type: permissions are
        // granted per instance.
        target: { adapters, to: TARGET },
        operation: 'retry_download',
        tier: 'safe',

        async plan({ service, instance, action, id, password }, adapter): Promise<WritePlan> {
            if (action !== 'retry' && password !== undefined) {
                throw new ServiceError('NotFound', adapter.id, `\`password\` does nothing with action "${action}"`, { remedy: 'Leave out `password`.' });
            }
            if (action === 'mark_failed' && hasMarkFailed(adapter)) return planMarkFailed(adapter, { service, instance, id });
            if ((action === 'recheck' || action === 'reannounce') && hasTorrentCheck(adapter)) {
                return planTorrentAction(adapter, action, { service, instance, id });
            }
            if (action !== 'retry' || !hasRetry(adapter)) throw wrongAction(adapter, action);

            const target = await adapter.findRetryTarget(id, { hasPassword: password !== undefined });

            const effects = [METHOD_TEXT[target.method](adapter.id), describeTarget(target, adapter.id)];
            const view = target.downloadId === undefined ? undefined : await askArrs(adapters, target.downloadId);
            if (view !== undefined) effects.push(...movedOnLines(view));
            if (password !== undefined) effects.push('A password will be used.');
            if (password !== undefined && target.method === 'retry' && adapter.type === 'sabnzbd') {
                effects.push(
                    'If this job was added from a URL, SABnzbd fetches the NZB again and may not keep the password.'
                );
            }
            if (password === undefined && target.method === 'postprocess') {
                effects.push(
                    'No password will be supplied, so if it failed for want of one it needs a password, here or set in NZBGet itself.'
                );
            }

            const plan: WritePlan = {
                target: `${adapter.id}:retry/${target.id}`,
                summary: `Retry ${target.title} on ${adapter.id}.`,
                effects,
                args: {
                    service,
                    id,
                    method: target.method,
                    ...(instance === undefined ? {} : { instance }),
                    ...(password === undefined ? {} : { password })
                }
            };
            if (view !== undefined) views.set(plan, view);
            return plan;
        },

        async apply(plan, { action, id, password }, adapter) {
            if (action !== 'retry') return applyRetryAction(adapter, action, id, plan);
            if (!hasRetry(adapter)) throw wrongAction(adapter, action);
            const outcome = await adapter.runRetry(id, {
                method: plan.args?.method as RetryMethod,
                ...(password === undefined ? {} : { password })
            });
            // What an *arr knows the job by: a SABnzbd retry's new nzo_id, or
            // else the id the target carried (NZBGet's `drone`, not its NZBID).
            const downloadId = outcome.id === id ? (outcome.target.downloadId ?? outcome.id) : outcome.id;
            const view = views.get(plan);
            return {
                service: adapter.id,
                id: outcome.id,
                ...(outcome.id === id ? {} : { previous_id: id }),
                download_id: downloadId,
                state: outcome.state,
                status: outcome.status,
                ...(outcome.event === undefined ? {} : { event: outcome.event }),
                ...(outcome.state === 'processing' && outcome.stage !== undefined ? { stage: outcome.stage } : {}),
                // Only the holds the outcome text reads in this state.
                ...(outcome.state !== 'finished' && outcome.heldBy !== undefined && HOLDS_READ[outcome.state].has(outcome.heldBy)
                    ? Object.fromEntries(HOLD_FIELDS[outcome.heldBy].map(flag => [flag, true]))
                    : {}),
                ...(outcome.state === 'downloading' && outcome.pausedItself === true ? { paused_itself: true } : {}),
                ...(view === undefined ? {} : { tracked_by: view.traces.map(t => t.service) })
            };
        },

        applied(result, plan) {
            if (plan.args?.action !== undefined) return appliedRetryAction(plan);
            const r = result as Pick<RetryOutcome, 'id' | 'state' | 'status' | 'stage' | 'event'> &
                Partial<Record<HoldFlag, true>> & {
                    service: string;
                    previous_id?: string;
                    download_id: string;
                    paused_itself?: true;
                };
            const view = views.get(plan);
            const lines = [`Applied. ${plan.summary}`];
            if (r.previous_id !== undefined) lines.push(`Its id is now ${r.id}.`);
            lines.push(
                describeOutcome(
                    {
                        ...r,
                        ...withHold(holdOf(r)),
                        ...(r.paused_itself === true ? { pausedItself: true } : {})
                    },
                    r.service
                )
            );
            if (view !== undefined) lines.push(...arrLines(view, r.previous_id !== undefined));
            // No view means no *arr knows this download's id, as on Shelfmark, so no import to offer.
            if (view !== undefined && importable(r)) {
                lines.push(`If Radarr, Sonarr or Lidarr does not import it, import_download with download_id: "${r.download_id}" does.`);
            }
            return lines.join(' ');
        }
    });
}
