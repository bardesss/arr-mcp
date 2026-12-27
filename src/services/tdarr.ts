import type { ConfigByService, ServiceId } from '../config/schema.ts';
import { apiKeyHeader, noAuth } from '../core/auth.ts';
import { SHORT_READ_TTL_MS, cached } from '../core/cache.ts';
import { ServiceError } from '../core/errors.ts';
import { fenceText } from '../core/fence.ts';
import { ServiceHttp } from '../core/http.ts';
import {
    diagnoseConnection,
    type ConnectionDiagnosis,
    type HealthCheck,
    type HealthCheckCapable,
    type ServiceAdapter,
    type TranscodeCapable,
    type TranscodeOverview,
    type TranscodeState
} from './types.ts';

const STATUS_PATH = '/api/v2/status';
const NODES_PATH = '/api/v2/get-nodes';
const CRUDDB_PATH = '/api/v2/cruddb';
const KEY_REMEDY = 'Tdarr asks for an API key. Create one in Tdarr under Tools → API Keys and set it as api_key.';

type RawStatus = { version?: string };
/** `get-nodes` also returns each node's whole config, its API key included. Only these fields are read. */
type RawNode = {
    nodeName?: string;
    nodePaused?: boolean;
    workers?: Record<string, { idle?: boolean } | null> | null;
    workerLimits?: { transcodecpu?: number; transcodegpu?: number } | null;
};
type RawStatistics = { totalFileCount?: number; table1Count?: number; table2Count?: number; table3Count?: number };
type RawFile = { _id?: string; TranscodeDecisionMaker?: string };

/**
 * `cruddb` is one POST route that reads, writes and deletes, chosen by `mode`.
 * The mode is not a parameter anywhere in this adapter: `#getById` is the only
 * caller of the route and always sends this one. The collections it may name
 * are these two, so no settings are read.
 */
const READ_MODE = 'getById';
type ReadableCollection = 'FileJSONDB' | 'StatisticsJSONDB';

/**
 * `TranscodeDecisionMaker` as Tdarr stores it, all six values its plugin types
 * list (`IFileObject.ts` in Tdarr_Plugins). Any other value reads as `unknown`.
 */
const STATES = new Map<string, TranscodeState>([
    // Not processed yet. Tdarr may still decide the file needs no transcode.
    ['Queued', 'waiting'],
    // Kept out of the queue until its library's hold time has passed.
    ['Hold', 'waiting'],
    ['Transcode success', 'done'],
    ['Not required', 'done'],
    ['Transcode error', 'failed'],
    ['Transcode cancelled', 'cancelled']
]);

/**
 * Tdarr, read only.
 *
 * What its API does not say out loud, seen live on 2.86.01:
 * - an unknown file id answers 200 with an empty body, not a 404;
 * - a file's id is its full path as Tdarr sees it;
 * - outside a library's schedule its files leave the queue count
 *   (`table1Count` reads 0) while every one of them is still `Queued`;
 * - `table3Count` is the tab its web UI calls "Transcode: Error/Cancelled", so
 *   it counts both, and the statistics do not tell them apart;
 * - its web UI reads `idle` on each entry in a node's `workers`, so an entry
 *   there is not proof of a busy worker.
 *
 * Single instance: one Tdarr server owns the file database and every node.
 */
export class TdarrAdapter implements ServiceAdapter, HealthCheckCapable, TranscodeCapable {
    readonly type: ServiceId = 'tdarr';
    readonly id = 'tdarr';
    readonly #http: ServiceHttp;
    readonly #nodes = cached(SHORT_READ_TTL_MS, () => this.#readNodes());
    readonly #statistics = cached(SHORT_READ_TTL_MS, () => this.#readStatistics());

    constructor(config: ConfigByService['tdarr'], fetchImpl: typeof fetch = fetch) {
        const auth = config.api_key === undefined ? noAuth : apiKeyHeader('x-api-key', config.api_key);
        this.#http = new ServiceHttp(this.id, config, { ...auth, remedy: KEY_REMEDY }, fetchImpl);
    }

    async getVersion(): Promise<string> {
        const { version } = await this.#http.get<RawStatus>(STATUS_PATH);
        if (!version) throw new ServiceError('UpstreamError', this.id, 'the status returned no version');
        return version;
    }

    /** The nodes are read too: nothing says the status route checks the key. */
    async testConnection(): Promise<ConnectionDiagnosis> {
        this.#nodes.clear();
        this.#statistics.clear();
        return diagnoseConnection(this.id, this.type, async () => {
            const version = await this.getVersion();
            await this.#nodes();
            return version;
        });
    }

    async getFailedHealthChecks(): Promise<HealthCheck[]> {
        const [nodes, { files }] = await Promise.all([this.#nodes(), this.readTranscodeOverview()]);
        const found = (source: string, type: string, message: string): HealthCheck => ({ service: this.id, source, type, message });
        const findings: HealthCheck[] = [];
        if (nodes.length === 0) findings.push(found('nodes', 'warning', 'No node is connected, so nothing is transcoded.'));
        else if (nodes.every(n => n.paused)) findings.push(found('nodes', 'warning', 'Every node is paused, so nothing is transcoded.'));
        if (files.failed > 0) {
            findings.push(found('transcodes', 'notice', `${files.failed} transcode(s) failed or were cancelled. The report Tdarr keeps for each file says why.`));
        }
        return findings;
    }

    async readTranscodeOverview(): Promise<TranscodeOverview> {
        const [nodes, s] = await Promise.all([this.#nodes(), this.#statistics()]);
        return {
            service: this.id,
            nodes,
            files: {
                total: s.total,
                queued: s.queued,
                done: s.done,
                failed: s.failed,
                // In none of the three tables: outside its library's schedule, or in a library set not to process.
                heldBack: Math.max(0, s.total - s.queued - s.done - s.failed)
            }
        };
    }

    async readTranscodeState(path: string): Promise<TranscodeState | undefined> {
        const file = await this.#getById<RawFile>('FileJSONDB', path);
        if (file?._id !== path) return undefined;
        return STATES.get(file.TranscodeDecisionMaker ?? '') ?? 'unknown';
    }

    async #readNodes(): Promise<TranscodeOverview['nodes']> {
        const raw = await this.#http.get<Record<string, RawNode> | null>(NODES_PATH);
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
            throw new ServiceError('UpstreamError', this.id, 'the node list was not an object');
        }
        return Object.values(raw).map(n => ({
            name: fenceText(n.nodeName ?? '', { service: this.id, field: 'nodeName' }),
            paused: n.nodePaused === true,
            busyWorkers: Object.values(n.workers ?? {}).filter(w => w?.idle !== true).length,
            transcodeWorkers: (n.workerLimits?.transcodecpu ?? 0) + (n.workerLimits?.transcodegpu ?? 0)
        }));
    }

    async #readStatistics(): Promise<{ total: number; queued: number; done: number; failed: number }> {
        const s = await this.#getById<RawStatistics>('StatisticsJSONDB', 'statistics');
        const { totalFileCount: total, table1Count: queued, table2Count: done, table3Count: failed } = s ?? {};
        // A missing count must not read as an empty queue.
        if (total === undefined || queued === undefined || done === undefined || failed === undefined) {
            throw new ServiceError('UpstreamError', this.id, 'the statistics returned no file counts');
        }
        return { total, queued, done, failed };
    }

    /** One document, or `undefined` when Tdarr has none by that id, which it answers with an empty 200. */
    async #getById<T>(collection: ReadableCollection, docID: string): Promise<T | undefined> {
        const text = await this.#http.postText(CRUDDB_PATH, { data: { collection, mode: READ_MODE, docID } });
        if (text === '') return undefined;
        try {
            return (JSON.parse(text) as T | null) ?? undefined;
        } catch (err) {
            throw new ServiceError('UpstreamError', this.id, `response from ${CRUDDB_PATH} was not valid JSON`, { cause: err });
        }
    }
}
