import { ServiceError } from '../core/errors.ts';
import {
    hasMarkFailed,
    hasRetry,
    hasTorrentCheck,
    type FailTarget,
    type MarkFailedCapable,
    type RetryCapable,
    type ServiceAdapter,
    type TorrentCheckCapable
} from '../services/types.ts';
import type { WritePlan } from './write.ts';

/**
 * What retry_download does besides a retry: mark an *arr's grab as failed, and
 * recheck a torrent or announce it again. All safe tier: a failed mark deletes
 * no file and its blocklist entry can be removed, and the torrent actions at
 * most download pieces that are damaged.
 */

export const RETRY_ACTIONS = ['retry', 'mark_failed', 'recheck', 'reannounce'] as const;
type RetryAction = (typeof RETRY_ACTIONS)[number];
type TorrentAction = 'recheck' | 'reannounce';

type RetryActionCapable = RetryCapable | MarkFailedCapable | TorrentCheckCapable;
export const hasRetryAction = (a: ServiceAdapter): a is ServiceAdapter & RetryActionCapable => hasRetry(a) || hasMarkFailed(a) || hasTorrentCheck(a);

/** The refusal of an action this service has no part in, naming the one it has. */
export function wrongAction(adapter: ServiceAdapter, action: RetryAction): ServiceError {
    const works = hasMarkFailed(adapter) ? '`action: "mark_failed"`' : hasTorrentCheck(adapter) ? '`action: "recheck"` or `"reannounce"`' : '`action: "retry"`';
    return new ServiceError('NotFound', adapter.id, `${adapter.id} has no ${action} action`, { remedy: `On ${adapter.id} use ${works}.` });
}

type Asked = { service: string; instance?: string | undefined; id: string };

const bound = ({ service, instance, id }: Asked, action: RetryAction) => ({ service, id, action, ...(instance === undefined ? {} : { instance }) });

const SEARCHES: Readonly<Record<FailTarget['searchesAgain'], (arr: string) => string>> = {
    yes: arr => `${arr} then searches for a replacement, as its Redownload Failed setting is on.`,
    no: arr => `${arr} does not search for a replacement, as its Redownload Failed setting is off for this grab. trigger_search does.`,
    unknown: arr => `Could not tell whether ${arr} then searches for a replacement: that depends on its Redownload Failed setting.`
};

const NAMES_SHOWN = 10;

function coversLine(parts: FailTarget['parts']): string[] {
    if (parts === undefined || parts.count < 2) return [];
    const shown = parts.names.slice(0, NAMES_SHOWN).join(', ');
    const more = parts.names.length > NAMES_SHOWN ? ` and ${parts.names.length - NAMES_SHOWN} more` : '';
    return [`This one download covers ${parts.count} ${parts.noun}s${shown === '' ? '' : ` (${shown}${more})`}, and they fail together.`];
}

export async function planMarkFailed(adapter: ServiceAdapter & MarkFailedCapable, asked: Asked): Promise<WritePlan> {
    const found = await adapter.findFailTarget(asked.id);
    const target = `${adapter.id}:mark_failed/${found.historyId}`;
    if (found.alreadyFailed) {
        return { target, summary: `${adapter.id} already marked ${found.title} as failed.`, effects: [], noop: true };
    }
    return {
        target,
        summary: `Mark ${found.title} as failed on ${adapter.id}.`,
        effects: [
            `Puts the release on ${adapter.id}'s blocklist, so it is not grabbed again. remove_blocklist_item undoes it.`,
            ...coversLine(found.parts),
            SEARCHES[found.searchesAgain](adapter.id),
            found.imported
                ? 'The imported file stays until a better one replaces it. The download client is not touched.'
                : 'No import is recorded, and the download client is not touched. For a download still in the queue, remove_queue_item with `blocklist` also removes it there.'
        ],
        args: { ...bound(asked, 'mark_failed'), history_id: found.historyId, searches_again: found.searchesAgain }
    };
}

const CHECKING = new Set(['verifying', 'checking', 'queued to verify']);
const HALTED = new Set(['stopped', 'paused']);

const TORRENT_TEXT: Readonly<Record<TorrentAction, { summary: (title: string, client: string) => string; effects: (client: string) => string[]; halted: string }>> = {
    recheck: {
        summary: (title, client) => `Recheck the data of ${title} on ${client}.`,
        effects: client => [`${client} reads all of its data from disk and downloads any that are damaged or missing again. It neither downloads nor seeds while it checks.`],
        halted: 'nothing is downloaded again until it is resumed'
    },
    reannounce: {
        summary: (title, client) => `Announce ${title} to its trackers again on ${client}.`,
        effects: client => [`${client} asks the trackers for peers now rather than at the next interval. A tracker may limit how often it is asked.`],
        halted: 'its trackers are not asked until it is resumed'
    }
};

export async function planTorrentAction(adapter: ServiceAdapter & TorrentCheckCapable, action: TorrentAction, asked: Asked): Promise<WritePlan> {
    const wanted = asked.id.toLowerCase();
    const torrent = (await adapter.getQueue()).find(t => t.id.toLowerCase() === wanted);
    if (torrent === undefined) {
        throw new ServiceError('NotFound', adapter.id, `${adapter.id} has no torrent with id "${asked.id}"`, {
            remedy: `Take \`id\` from a get_queue row of ${adapter.id}.`
        });
    }
    const target = `${adapter.id}:${action}/${wanted}`;
    if (action === 'recheck' && CHECKING.has(torrent.status)) {
        return { target, summary: `${adapter.id} is already checking ${torrent.title}.`, effects: [], noop: true };
    }
    const text = TORRENT_TEXT[action];
    return {
        target,
        summary: text.summary(torrent.title, adapter.id),
        effects: [...text.effects(adapter.id), ...(HALTED.has(torrent.status) ? [`It is ${torrent.status}, so ${text.halted}.`] : [])],
        args: bound(asked, action)
    };
}

/** Sends what the plan bound. Each client only says it took the request, so the result claims no more. */
export async function applyRetryAction(adapter: ServiceAdapter, action: Exclude<RetryAction, 'retry'>, id: string, plan: WritePlan): Promise<unknown> {
    if (action === 'mark_failed') {
        if (!hasMarkFailed(adapter)) throw wrongAction(adapter, action);
        const historyId = plan.args?.history_id as number;
        await adapter.markFailed(historyId);
        return { service: adapter.id, action, history_id: historyId, searches_again: plan.args?.searches_again };
    }
    if (!hasTorrentCheck(adapter)) throw wrongAction(adapter, action);
    await (action === 'recheck' ? adapter.recheckTorrent(id) : adapter.reannounceTorrent(id));
    return { service: adapter.id, action, id };
}

/** The applied sentence. A recheck and an announce run on after the answer. */
export function appliedRetryAction(plan: WritePlan): string {
    const action = plan.args?.action as Exclude<RetryAction, 'retry'>;
    const service = plan.target.split(':')[0] ?? '';
    const after: Readonly<Record<typeof action, string>> = {
        mark_failed: SEARCHES[plan.args?.searches_again as FailTarget['searchesAgain']]?.(service) ?? '',
        recheck: `${service} took the request; get_queue shows how far the check is.`,
        reannounce: `${service} took the request; whether a tracker answered is not known here.`
    };
    return `Applied. ${plan.summary} ${after[action]}`;
}
