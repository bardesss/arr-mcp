import type { ConfigByService, ServiceId } from '../config/schema.ts';
import { apiKeyHeader } from '../core/auth.ts';
import { SHORT_READ_TTL_MS, cached } from '../core/cache.ts';
import { ServiceError } from '../core/errors.ts';
import { fenceText } from '../core/fence.ts';
import { ServiceHttp } from '../core/http.ts';
import { diagnoseConnection, type ConnectionDiagnosis, type HealthCheck, type HealthCheckCapable, type ServiceAdapter } from './types.ts';

const SERVERS_PATH = '/api/v2/public/servers';
const KEY_REMEDY = 'Tracearr refused the API key. Generate one in Tracearr under Settings → Data & API → API, signed in as the owner.';

type RawServer = { server_name?: string; status?: string; reason?: string | null; historical?: boolean };
type RawServers = { data?: RawServer[]; tracearr_version?: string };

/**
 * Tracearr's public `/api/v2`. Read only: the owner's key can also stop
 * streams through `/api/v1`, and arr-mcp sends only GETs with it.
 *
 * Single instance: one Tracearr records every media server of a household.
 */
export class TracearrAdapter implements ServiceAdapter, HealthCheckCapable {
    readonly type: ServiceId = 'tracearr';
    readonly id = 'tracearr';
    readonly #http: ServiceHttp;
    /** Carries the version and the health, so one read serves a whole get_stack_health pass. */
    readonly #servers = cached(SHORT_READ_TTL_MS, () => this.#http.get<RawServers>(SERVERS_PATH));

    constructor(config: ConfigByService['tracearr'], fetchImpl: typeof fetch = fetch) {
        this.#http = new ServiceHttp(this.id, config, { ...apiKeyHeader('Authorization', `Bearer ${config.api_key}`), remedy: KEY_REMEDY }, fetchImpl);
    }

    async getVersion(): Promise<string> {
        const version = (await this.#servers()).tracearr_version;
        if (!version) throw new ServiceError('UpstreamError', this.id, 'the servers list returned no tracearr_version');
        // It answers `v3.3.3`; every other service's version is bare.
        return version.replace(/^v/, '');
    }

    async testConnection(): Promise<ConnectionDiagnosis> {
        this.#servers.clear();
        return diagnoseConnection(this.id, this.type, () => this.getVersion());
    }

    /** A server Tracearr cannot reach plays on unrecorded, and nothing fills that gap in afterwards. */
    async getFailedHealthChecks(): Promise<HealthCheck[]> {
        const check = (type: string, message: string): HealthCheck => ({ service: this.id, source: 'servers', type, message });
        const servers = (await this.#servers()).data ?? [];
        if (servers.length === 0) return [check('warning', 'Tracearr has no media server connected, so it records no plays')];

        return servers
            .filter(s => s.historical !== true)
            .flatMap(s => {
                const name = fenceText(s.server_name ?? '', { service: this.id, field: 'server_name' });
                if (s.status === 'down') {
                    const why = s.reason === 'unauthorized' ? ': the server rejected the credentials Tracearr holds' : '';
                    return [check('error', `Tracearr cannot reach ${name}${why}. Its plays are not being recorded`)];
                }
                return s.status === 'unknown' ? [check('warning', `Tracearr has had no recent contact with ${name}, so its plays may not be recorded`)] : [];
            });
    }
}
