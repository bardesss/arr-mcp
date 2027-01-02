import { ServiceError } from '../core/errors.ts';
import { fenceText } from '../core/fence.ts';
import type { ServiceHttp } from '../core/http.ts';
import { postArrCommand } from './arrCommands.ts';
import { LOG_LINES, foldLogLines } from './logLines.ts';
import type { CommandHandle, DiskSpace, HealthCheck, RecentLogs, ScanState } from './types.ts';

/**
 * Radarr, Sonarr, Whisparr and Lidarr share a framework, so their system
 * endpoints are identical but for the command name and the API root. One
 * implementation for all four: the same reason `arrQueue.ts` exists, and the
 * drift it prevents had already started: the two copies of the health mapper
 * disagreed about coercing `type` to a string.
 */

type RawStatus = { version?: string };
type RawDiskSpace = { path?: string | null; label?: string | null; freeSpace?: number | null; totalSpace?: number | null };
type RawHealthCheck = { source?: string; type?: unknown; message?: string };
type RawTask = { taskName?: string; lastExecution?: string };

export async function arrVersion(http: ServiceHttp, id: string): Promise<string> {
    const status = await http.get<RawStatus>(`${http.apiRoot}/system/status`);
    if (!status.version) {
        throw new ServiceError('UpstreamError', id, 'system/status returned no version field');
    }
    return status.version;
}

export async function arrDiskSpace(http: ServiceHttp, id: string): Promise<DiskSpace[]> {
    const rows = await http.getArray<RawDiskSpace>(`${http.apiRoot}/diskspace`);
    // The vendored spec marks these nullable, not merely optional: the spec
    // really does allow nulls. Narrowing on the value rather than on
    // `!== undefined` is what keeps a null out of a `string` field.
    return rows.map(r => ({
        service: id,
        ...(typeof r.path === 'string' ? { path: r.path } : {}),
        label: r.label ?? '',
        freeSpace: r.freeSpace ?? 0,
        ...(typeof r.totalSpace === 'number' ? { totalSpace: r.totalSpace } : {})
    }));
}

/** `HealthCheckResult` by its enum value (Lidarr's `HealthCheck.cs`, and the other *arrs'). */
const HEALTH_RESULTS = ['ok', 'notice', 'warning', 'error'];

/**
 * A health check's `type` as a name. Coerced: upstream has been seen sending
 * a non-string here, and `HealthCheck.type` is declared `string`. A number is
 * read as the enum value it stands for, so it is filtered or ranked like that
 * name.
 */
const healthCheckType = (raw: unknown): string =>
    typeof raw === 'number' ? (HEALTH_RESULTS[raw] ?? String(raw)) : String(raw ?? 'warning');

export async function arrFailedHealthChecks(http: ServiceHttp, id: string): Promise<HealthCheck[]> {
    const all = await http.getArray<RawHealthCheck>(`${http.apiRoot}/health`);
    // These services generally return only entries worth surfacing, but some
    // versions include `ok` rows: filter rather than trust.
    return all
        .map(c => ({ ...c, type: healthCheckType(c.type) }))
        .filter(c => c.type !== 'ok')
        .map(c => ({
            service: id,
            source: c.source ?? 'unknown',
            type: c.type,
            // Health text quotes indexer, list and client names, and their errors.
            message: fenceText(c.message ?? '', { service: id, field: 'message' })
        }));
}

type RawLogPage = {
    pageSize?: number | null;
    totalRecords?: number | null;
    records?: { time?: string; level?: string | null; logger?: string | null; message?: string | null; exception?: string | null; exceptionType?: string | null }[] | null;
};

/**
 * The innermost exception as `Type: message`. .NET writes each inner exception
 * on a line starting with `--->`, outermost first, and the stack frames after
 * the last one. Left out when `message` already says it, which an *arr's often
 * does because it ends with the outer exception's own message.
 */
function innerCause(message: string, exception: string): string | undefined {
    const lines = exception.split(/\r?\n/);
    const start = lines.findLastIndex(line => line.trimStart().startsWith('--->'));
    if (start === -1) return undefined;
    const frame = lines.findIndex((line, i) => i > start && /^\s*(?:at |--- )/.test(line));
    const cause = lines
        .slice(start, frame === -1 ? undefined : frame)
        .join('\n')
        .trim()
        // An AggregateException numbers its causes and closes each with `<---`.
        .replace(/^--->\s*(?:\(Inner Exception #\d+\)\s*)?/, '')
        .replace(/<---$/, '');
    const text = cause.replace(/^[\w.+`]+(?: \([^)]*\))?: /, '');
    return message.includes(text) ? undefined : cause;
}

/**
 * Warnings and errors, newest first, lines differing only in a date-time folded
 * into one with a count. With its log database turned off (`LogDbEnabled`), an
 * *arr's `LogController` answers `new PagingResource<LogResource>()`, with no
 * records and a `pageSize` of 0, while a read with the database on echoes the
 * `pageSize` asked for. That page is reported as `logDbEnabled: false`, not as
 * a log with no warnings.
 */
export async function arrRecentLogs(http: ServiceHttp, id: string): Promise<RecentLogs> {
    const page = await http.get<RawLogPage>(
        `${http.apiRoot}/log?page=1&pageSize=${LOG_LINES}&sortKey=time&sortDirection=descending&level=warn`
    );
    if (page.pageSize === 0) return { entries: [], read: 0, total: 0, logDbEnabled: false };
    const records = page.records ?? [];
    const lines = records.flatMap(r => {
        if (typeof r.time !== 'string') return [];
        const message = r.message ?? '';
        const cause = r.exception ? innerCause(message, r.exception) : undefined;
        return [{ time: r.time, level: r.level ?? 'warn', logger: r.logger ?? 'unknown', message, exceptionType: r.exceptionType, cause }];
    });
    return { entries: foldLogLines(lines, id), read: records.length, total: page.totalRecords ?? records.length };
}

/**
 * Queues the library scan whose time `arrScanState` reports. Radarr, Sonarr and
 * Whisparr pass the same name to both, so what this starts and what that
 * reports cannot drift apart. Lidarr starts `RefreshArtist`, which queues the
 * `RescanFolders` its scan state reads unless "rescan artist folder after
 * refresh" is Never (`LIBRARY_SCAN_TASK` in `lidarr.ts`).
 */
export async function arrStartLibraryScan(http: ServiceHttp, id: string, command: string): Promise<CommandHandle> {
    return postArrCommand(http, id, { name: command });
}

export async function arrScanState(http: ServiceHttp, id: string, taskName: string): Promise<ScanState> {
    const tasks = await http.getArray<RawTask>(`${http.apiRoot}/system/task`);
    const lastCompleted = tasks.find(t => t.taskName === taskName)?.lastExecution;
    return {
        service: id,
        ...(typeof lastCompleted === 'string' ? { lastCompleted } : {})
    };
}
