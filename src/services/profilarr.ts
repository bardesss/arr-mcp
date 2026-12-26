import type { ConfigByService, ServiceId } from '../config/schema.ts';
import { apiKeyHeader } from '../core/auth.ts';
import { ServiceError } from '../core/errors.ts';
import { ServiceHttp } from '../core/http.ts';
import type { components } from './generated/profilarr.ts';
import { diagnoseConnection, type ConnectionDiagnosis, type ServiceAdapter } from './types.ts';

const KEY_REMEDY = 'The API key is wrong. Create one in Profilarr under Settings → Security.';

type RawStatus = components['schemas']['StatusResponse'];
type RawArrInstance = components['schemas']['ArrInstance'];
type RawJob = components['schemas']['JobResponse'];
type RawSyncTrigger = components['schemas']['SyncTriggerResponse'];

export type ProfilarrArrEntry = { id: number; name: string; type: 'radarr' | 'sonarr'; url: string };
export type ProfilarrDrift = {
    lastCheckedAt: string;
    drifted: boolean;
    details: { qualityProfiles: number; delayProfiles: number; mediaManagement: number };
};
export type ProfilarrArrStatus = {
    id: number;
    name: string;
    type: 'radarr' | 'sonarr';
    enabled: boolean;
    /** How many quality profiles Profilarr syncs to this arr. It does not say which. */
    syncedQualityProfiles: number;
    drift: ProfilarrDrift | null;
};
export type ProfilarrDatabase = {
    id: number;
    name: string;
    enabled: boolean;
    lastSyncedAt: string | null;
    counts: { customFormats: number; qualityProfiles: number; regularExpressions: number; delayProfiles: number };
};

export type JobStatus = 'queued' | 'running' | 'success' | 'failed' | 'cancelled';

/** The handler's own outcome for the latest run: a different thing from the
 *  queue `status` above. A queue `success` only means the job ran to
 *  completion; `result.status` says what it actually did, and can be
 *  `skipped` (nothing to pull) even when the queue says success. */
type ResultStatus = components['schemas']['JobRunResult']['status'];

/** `detail` is Profilarr's own error (or, failing that, output) for a
 *  finished job: absent when it supplied neither. `result` is undefined
 *  while the job has not executed yet (Profilarr returns `result: null`). */
export type JobOutcome = { status: JobStatus; result?: ResultStatus; detail?: string };

const API = '/api/v1';

/**
 * Profilarr owns quality profile config for Radarr/Sonarr; arr-mcp never
 * writes profiles itself. `drift` is reserved-but-live in the spec, always
 * null on 2.2.0, and null means "not checked yet", never "clean". This
 * adapter passes it through unchanged rather than defaulting it.
 */
export class ProfilarrAdapter implements ServiceAdapter {
    readonly type: ServiceId = 'profilarr';
    readonly id = 'profilarr';
    readonly #http: ServiceHttp;

    constructor(config: ConfigByService['profilarr'], fetchImpl: typeof fetch = fetch) {
        this.#http = new ServiceHttp(this.id, config, { ...apiKeyHeader('X-Api-Key', config.api_key), remedy: KEY_REMEDY }, fetchImpl);
    }

    async getVersion(): Promise<string> {
        const status = await this.#http.get<RawStatus>(`${API}/status`);
        if (!status.version) {
            throw new ServiceError('UpstreamError', this.id, 'status returned no version field');
        }
        return status.version;
    }

    async testConnection(): Promise<ConnectionDiagnosis> {
        return diagnoseConnection(this.id, this.type, () => this.getVersion());
    }

    async listArrs(): Promise<ProfilarrArrEntry[]> {
        const arrs = await this.#http.get<RawArrInstance[]>(`${API}/arr`);
        return arrs.map(a => ({ id: a.id, name: a.name, type: a.type, url: a.url }));
    }

    async status(): Promise<{ version: string; databases: ProfilarrDatabase[]; arrs: ProfilarrArrStatus[] }> {
        const raw = await this.#http.get<RawStatus>(`${API}/status`);
        return {
            version: raw.version,
            databases: raw.databases.map(d => ({
                id: d.id,
                name: d.name,
                enabled: d.enabled,
                lastSyncedAt: d.lastSyncedAt,
                counts: d.counts
            })),
            arrs: raw.arrs.map(a => ({
                id: a.id,
                name: a.name,
                type: a.type,
                enabled: a.enabled,
                syncedQualityProfiles: a.sync.qualityProfiles.count,
                drift: a.drift
            }))
        };
    }

    async triggerSync(databaseId: number): Promise<number> {
        const result = await this.#http.post<RawSyncTrigger>(`${API}/databases/${databaseId}/sync`, undefined);
        return result.jobId;
    }

    async jobStatus(jobId: number): Promise<JobOutcome> {
        const job = await this.#http.get<RawJob>(`${API}/jobs/${jobId}`);
        const detail = job.result?.error ?? job.result?.output ?? undefined;
        return {
            status: job.status,
            ...(job.result ? { result: job.result.status } : {}),
            ...(detail === undefined ? {} : { detail })
        };
    }
}
