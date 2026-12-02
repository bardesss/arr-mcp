import type { BaseServiceConfig } from '../config/schema.ts';
import { takeUserinfo, type AuthStrategy } from './auth.ts';
import { ServiceError, classifyFetchError, classifyHttpStatus, maskPathname, redirectedElsewhere } from './errors.ts';
import { fenceText } from './fence.ts';
import { logger } from './logger.ts';

const CIRCUIT_THRESHOLD = 5;
const CIRCUIT_COOLDOWN_MS = 60_000;

/**
 * Thrown when a caller's `beforeReplay` hook stands down after auth recovery
 * instead of resending the request (#36). The service answered and recovery
 * succeeded, so `ServiceHttp` counts it as a success rather than a failure.
 */
export class ReplayDeclinedError extends Error {
    constructor() {
        super('request replay declined after auth recovery');
        this.name = 'ReplayDeclinedError';
    }
}

/** JSON everywhere but qBittorrent, whose WebUI takes form fields. A file upload is multipart. */
type RequestBody = { readonly json: unknown } | { readonly form: Record<string, string> } | { readonly multipart: FormData };

/** `text` for qBittorrent's `/api/v2/app/version`, which answers `v5.0.4`;
 *  a bare string that is not valid JSON. */
type ReadAs = 'json' | 'text' | 'none';

/**
 * Release a response nobody will read.
 *
 * undici keeps the connection checked out until the body is consumed or
 * cancelled, so an unread error body pinned it until garbage collection. Never
 * throws: this is cleanup on a path that already has a real outcome to report.
 */
const discard = async (response: Response): Promise<void> => {
    try {
        await response.body?.cancel();
    } catch {
        // A body already consumed or already errored needs no releasing.
    }
};

/**
 * A *arr refuses a bad write with a 400 and a list of
 * `{ propertyName, errorMessage }`; the status alone ("HTTP 400") says nothing
 * about which rule the write broke. The messages are the service's own text,
 * so they arrive fenced like any other, and a body of any other shape leaves
 * the plain status error as it was.
 *
 * Only `errorMessage` is read. `attemptedValue` echoes what was submitted and
 * can be a key or password, so it never reaches the error. The message lands
 * in the audit log with the rest of the error text.
 */
async function withValidationMessages(error: ServiceError, response: Response): Promise<ServiceError> {
    try {
        const body: unknown = JSON.parse(await response.text());
        if (!Array.isArray(body)) return error;
        const messages = body
            .map(row => (row as { errorMessage?: unknown } | null)?.errorMessage)
            .filter((m): m is string => typeof m === 'string' && m !== '');
        if (messages.length === 0) return error;
        return new ServiceError(
            error.kind,
            error.service,
            `${error.detail}: ${fenceText(messages.join('; ').slice(0, 2000), { service: error.service, field: 'errorMessage' })}`,
            { ...(error.remedy === undefined ? {} : { remedy: error.remedy }), ...(error.status === undefined ? {} : { status: error.status }) }
        );
    } catch {
        return error;
    }
}

/** A refusal from a service that is up: any 4xx but a timeout (408) or a throttle (429). */
const answered = (err: ServiceError): boolean =>
    err.kind === 'NotFound' ||
    err.kind === 'AuthFailed' ||
    (err.status !== undefined && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429);

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

// Origin and path only, never the full URL: a query-parameter auth strategy
// puts the API key in the search string, and this value reaches the model
// inside an error message.
const safeUrl = (url: URL): string => `${url.origin}${url.pathname}`;

/** Same origin, or a proxy upgrading the same host to https on 443 or the same port. */
const followable = (from: URL, to: URL): boolean =>
    to.origin === from.origin ||
    (from.protocol === 'http:' &&
        to.protocol === 'https:' &&
        to.hostname === from.hostname &&
        (to.port === '' || to.port === from.port));

/** No content type for multipart: fetch writes it, because only fetch knows the boundary. */
const encodeBody = (body: RequestBody): { contentType?: string; payload: string | FormData } => {
    if ('multipart' in body) return { payload: body.multipart };
    return 'form' in body
        ? { contentType: 'application/x-www-form-urlencoded', payload: new URLSearchParams(body.form).toString() }
        : { contentType: 'application/json', payload: JSON.stringify(body.json) };
};

/**
 * The one implementation of the resilience policy. Every adapter sharing it is
 * what makes "the breaker opens after five failures" a checkable property of
 * the stack rather than a property of Radarr.
 */
export class ServiceHttp {
    readonly #id: string;
    readonly #baseUrl: string;
    readonly #basePath: string;
    readonly #timeoutMs: number;
    readonly #auth: AuthStrategy;
    readonly #fetch: typeof fetch;
    readonly #closeConnection: boolean;

    /**
     * The API version segment this service's resources live under, `/api/v3`
     * for Radarr, Sonarr and Whisparr and `/api/v1` for Lidarr and Prowlarr.
     *
     * It sits here rather than in `BaseServiceConfig` because it belongs to the
     * service, not to the operator: nobody chooses a different root for the
     * same product, and a config field would widen the user-facing schema for
     * something that is always wrong to set. Every shared `arr*.ts` helper
     * already receives an `http` instance, so the root travels with the
     * adapter instead of with each call site.
     *
     * The value means nothing to the other services: they each spell their
     * own prefix, and none of them should start reading this one.
     */
    readonly apiRoot: string;
    /** Normalized `origin + basePath` (no trailing slash or credentials), shared by adapters pointing at the same server. */
    readonly endpointKey: string;

    #consecutiveFailures = 0;
    #openedAt: number | undefined;
    #trialInFlight = false;

    /**
     * `opts.closeConnection` sends `Connection: close` on every request, for a
     * server that cannot be trusted with a reused socket. NZBGet's
     * WebServer.cpp answers a 401 before reading the POST body but keeps the
     * connection open, so the next request on that socket fails.
     *
     * `opts.apiRoot` overrides the API version segment above; see `apiRoot`.
     */
    constructor(
        id: string,
        config: BaseServiceConfig,
        auth: AuthStrategy,
        fetchImpl: typeof fetch = fetch,
        opts: { apiRoot?: string; closeConnection?: boolean } = {}
    ) {
        this.#id = id;
        this.#baseUrl = config.url;
        const parsed = new URL(config.url);
        this.#basePath = parsed.pathname.replace(/\/+$/, '');
        this.endpointKey = `${parsed.origin}${this.#basePath}`;
        this.#timeoutMs = config.timeout_ms;
        this.#auth = auth;
        this.#fetch = fetchImpl;
        this.apiRoot = opts.apiRoot ?? '/api/v3';
        this.#closeConnection = opts.closeConnection === true;
    }

    /**
     * Reads retry once on timeout, by default.
     *
     * `timeoutMs`, when given, overrides the configured default for this one
     * call; for a release search, whose upstream is tens of seconds even on
     * a healthy stack. It never touches `#timeoutMs`, so every other caller
     * is unaffected by one slow read.
     *
     * `retry: false` opts a read out of that one retry. It exists for a call
     * whose retry cost is not "wait a bit longer" but "do the expensive work
     * twice"; a release search polls every configured indexer synchronously,
     * so a timed-out first attempt retrying by default turned a 120s budget
     * into two full indexer sweeps stacked on top of each other, against
     * indexers with real rate limits and ban policies.
     *
     * `headers` are extra request headers for this one call. They are applied
     * after the defaults (`Accept`, `Connection`), so they can override those,
     * and before auth, so they can never override it. A retry or a recovery
     * re-attempt resends them.
     */
    async get<T>(
        path: string,
        opts?: { timeoutMs?: number; retry?: boolean; headers?: Record<string, string>; signal?: AbortSignal }
    ): Promise<T> {
        return this.#request<T>('GET', path, undefined, opts?.retry ?? true, 'json', opts?.timeoutMs, opts?.headers, undefined, opts?.signal);
    }

    /**
     * A read whose response must be a JSON list. A proxy error page, a wrapped
     * `{ records: [] }` body or a bare `null` would otherwise reach the caller
     * typed as an array and fail later, far from the cause.
     */
    async getArray<T>(path: string, opts?: { timeoutMs?: number; retry?: boolean }): Promise<T[]> {
        const body = await this.get<unknown>(path, opts);
        if (!Array.isArray(body)) {
            throw new ServiceError(
                'UpstreamError',
                this.#id,
                `expected a JSON array from ${maskPathname(path)}, got ${body === null ? 'null' : typeof body}`
            );
        }
        return body as T[];
    }

    /** A read whose response is a bare string rather than JSON. */
    async getText(path: string): Promise<string> {
        return this.#request<string>('GET', path, undefined, true, 'text');
    }

    /**
     * A GET that is not a read, and so must not be retried.
     *
     * The retry policy above is keyed on the verb, which holds for every
     * service but SABnzbd, whose entire API is GET, queue deletions included.
     * That one write inherited the read retry: a delete that timed out *after*
     * SABnzbd had processed it was sent again, and the second attempt answers
     * `{"status": false}` for an nzo_id that is already gone, which the
     * adapter reports as "the delete was refused". A successful deletion,
     * reported as a failure, with the item genuinely gone.
     *
     * `discardBody` for the same reason `post` carries it: Plex answers a
     * section refresh with a bare 200 (no body, no `Content-Type`) and
     * parsing that as JSON reports a scan that did start as a failure,
     * inviting a retry.
     */
    async getAsWrite<T>(path: string, discardBody = false): Promise<T> {
        return this.#request<T>('GET', path, undefined, false, discardBody ? 'none' : 'json');
    }

    /**
     * Writes never auto-retry: a retried add_media is a double-add.
     *
     * `discardBody` for the same reason `put` and `delete` carry it: Jellyfin
     * answers a started library scan with 204 and no body, and parsing that as
     * JSON turned a scan already underway into "response was not valid JSON",
     * a failure report for work that had succeeded, inviting a retry that
     * would start it a second time.
     */
    async post<T>(path: string, body: unknown, discardBody = false, opts?: { timeoutMs?: number }): Promise<T> {
        return this.#request<T>(
            'POST',
            path,
            body === undefined ? undefined : { json: body },
            false,
            discardBody ? 'none' : 'json',
            opts?.timeoutMs
        );
    }

    /** A POST with a JSON body whose response is not JSON, such as an event stream. Never retried. */
    async postText(path: string, body: unknown, opts?: { timeoutMs?: number }): Promise<string> {
        return this.#request<string>('POST', path, { json: body }, false, 'text', opts?.timeoutMs);
    }

    /**
     * qBittorrent's writes are form-encoded POSTs. Never auto-retried.
     *
     * `opts.beforeReplay`, when given, is asked after auth recovery succeeds
     * and before the request is replayed; returning false throws
     * `ReplayDeclinedError` without sending the replay.
     */
    async postForm<T>(
        path: string,
        fields: Record<string, string>,
        discardBody = false,
        opts?: { beforeReplay?: () => boolean }
    ): Promise<T> {
        return this.#request<T>(
            'POST',
            path,
            { form: fields },
            false,
            discardBody ? 'none' : 'json',
            undefined,
            undefined,
            opts?.beforeReplay
        );
    }

    /** A form POST whose verdict is in a text body, as qBittorrent's `Fails.`. Never auto-retried. */
    async postFormText(path: string, fields: Record<string, string>): Promise<string> {
        return this.#request<string>('POST', path, { form: fields }, false, 'text');
    }

    /** A file upload whose verdict is in a text body, as `torrents/add`. Never auto-retried. */
    async postMultipartText(path: string, form: FormData): Promise<string> {
        return this.#request<string>('POST', path, { multipart: form }, false, 'text');
    }

    /** A file upload answered with JSON, as SABnzbd's `addfile`. Never auto-retried. */
    async postMultipart<T>(path: string, form: FormData): Promise<T> {
        return this.#request<T>('POST', path, { multipart: form }, false, 'json');
    }

    /**
     * Like every write, never auto-retried. `discardBody` because Sonarr's
     * `/episode/monitor` answers with an empty 200; routing that through the
     * JSON parse would turn a successful write into "response was not valid
     * JSON", the same trap `delete` already documents.
     */
    async put<T>(path: string, body: unknown, discardBody = false, opts?: { timeoutMs?: number }): Promise<T> {
        return this.#request<T>(
            'PUT',
            path,
            body === undefined ? undefined : { json: body },
            false,
            discardBody ? 'none' : 'json',
            opts?.timeoutMs
        );
    }

    /**
     * Deletes return no body worth reading (Radarr and Sonarr answer 200 with
     * an empty one), so this discards it rather than parsing it. Typing it
     * `void` is the honest signature: a `delete<T>` would invite a caller to
     * read fields that are never there, and routing a delete through `post`'s
     * JSON parse turns every successful deletion into "response was not valid
     * JSON".
     *
     * Like every write, it never auto-retries.
     */
    async delete(path: string): Promise<void> {
        await this.#request<unknown>('DELETE', path, undefined, false, 'none');
    }

    /** Bazarr's subtitle actions are PATCH with everything in the query string,
     *  answered with an empty 204. Like every write, never auto-retried. */
    async patch(path: string): Promise<void> {
        await this.#request<unknown>('PATCH', path, undefined, false, 'none');
    }

    /** Sonarr's bulk episode-file delete is a DELETE *with* a body, which
     *  `delete` cannot express. Same no-retry, same discarded body. */
    async deleteWithBody(path: string, body: unknown): Promise<void> {
        await this.#request<unknown>('DELETE', path, { json: body }, false, 'none');
    }

    /** A DELETE whose JSON answer matters, such as Grimmory's list of what it did delete. Never retried. */
    async deleteForBody<T>(path: string): Promise<T> {
        return this.#request<T>('DELETE', path, undefined, false, 'json');
    }

    // --- internals ---

    async #request<T>(
        method: string,
        path: string,
        body: RequestBody | undefined,
        retryOnTimeout: boolean,
        read: ReadAs = 'json',
        timeoutMs?: number,
        extraHeaders?: Record<string, string>,
        beforeReplay?: () => boolean,
        callerSignal?: AbortSignal
    ): Promise<T> {
        const callerAborted = (): boolean => callerSignal?.aborted === true;
        if (callerAborted()) {
            throw new ServiceError('Timeout', this.#id, `request to ${maskPathname(path)} was cancelled before sending`, {
                cause: callerSignal?.reason,
                preflight: true
            });
        }
        const admission = this.#admit();
        const deadline = () => {
            const timeout = AbortSignal.timeout(timeoutMs ?? this.#timeoutMs);
            return callerSignal === undefined ? timeout : AbortSignal.any([timeout, callerSignal]);
        };
        try {
            const result = await this.#attempt<T>(method, path, body, true, read, deadline(), extraHeaders, beforeReplay);
            this.#recordSuccess();
            return result;
        } catch (err) {
            if (retryOnTimeout && !callerAborted() && err instanceof ServiceError && err.kind === 'Timeout') {
                try {
                    const result = await this.#attempt<T>(method, path, body, true, read, deadline(), extraHeaders, beforeReplay);
                    this.#recordSuccess();
                    return result;
                } catch (retryErr) {
                    if (!callerAborted()) this.#record(retryErr, admission);
                    throw retryErr;
                }
            }
            if (!callerAborted()) this.#record(err, admission);
            throw err;
        } finally {
            if (admission === 'trial') this.#trialInFlight = false;
        }
    }

    /**
     * Whether a failed call is evidence the *service* is unwell.
     *
     * A 404 is not. Looking up ids that do not exist is an ordinary
     * per-request outcome, and a service that answers one has plainly
     * answered, so it counts as a success here, which is what stops five
     * missing-id lookups in a row making a healthy Radarr unreachable for the
     * whole cooldown, calls that would have worked included.
     *
     * The same holds for every other 4xx but 408 and 429: a 400 on a refused
     * write or a 401 on a wrong key is the service answering, and a breaker
     * opened by them would hide the adapter's own, more useful message.
     *
     * A `ReplayDeclinedError` counts as a success too: the service answered
     * and auth recovery succeeded, and the caller chose not to resend.
     */
    #record(err: unknown, admission: 'closed' | 'trial'): void {
        if (err instanceof ReplayDeclinedError || (err instanceof ServiceError && answered(err))) this.#recordSuccess();
        else this.#recordFailure(admission);
    }

    /**
     * One logical attempt. An auth strategy may consume one transport-level
     * recovery inside it, Transmission's 409 handshake, which by construction
     * neither consumes the timeout retry above nor reaches the breaker.
     *
     * The one `signal` is the attempt's whole deadline: the request, any
     * redirects, the recovery and the replay all spend it.
     */
    async #attempt<T>(
        method: string,
        path: string,
        body: RequestBody | undefined,
        allowRecovery = true,
        read: ReadAs = 'json',
        signal: AbortSignal,
        extraHeaders?: Record<string, string>,
        beforeReplay?: () => boolean
    ): Promise<T> {
        // Prefixed, not resolved: every adapter path is absolute, and `new URL`
        // given an absolute path throws the base's own path away, which is how
        // a service behind a URL base got its requests sent to the host root.
        const url = new URL(this.#basePath + path, this.#baseUrl);
        const headers = new Headers({ Accept: read === 'text' ? '*/*' : 'application/json' });
        const encoded = body === undefined ? undefined : encodeBody(body);
        if (encoded?.contentType !== undefined) headers.set('content-type', encoded.contentType);
        if (this.#closeConnection) headers.set('Connection', 'close');
        for (const [name, value] of Object.entries(extraHeaders ?? {})) headers.set(name, value);

        // Before the strategy, so a service's own Authorization header wins.
        const basic = takeUserinfo(url);
        if (basic !== undefined) headers.set('Authorization', basic);
        this.#auth.apply({ url, headers, method });

        let target = url;
        let verb = method;
        let payload = encoded?.payload;
        let response: Response;
        for (let hop = 0; ; hop += 1) {
            try {
                response = await this.#fetch(target.toString(), {
                    method: verb,
                    headers,
                    signal,
                    // fetch keeps custom key headers on a cross-origin
                    // redirect, so redirects are followed here instead.
                    redirect: 'manual',
                    ...(payload === undefined ? {} : { body: payload })
                });
            } catch (err) {
                throw classifyFetchError(err, this.#id, safeUrl(target));
            }

            const location = REDIRECTS.has(response.status) ? response.headers.get('location') : null;
            if (location === null) break;
            await discard(response);

            let next: URL;
            try {
                next = new URL(location, target);
            } catch {
                throw new ServiceError('UpstreamError', this.#id, 'redirected to an invalid address');
            }
            // The configured credentials stay; a Location's own are dropped.
            next.username = '';
            next.password = '';
            if (!followable(target, next)) throw redirectedElsewhere(this.#id, next.origin);
            if (hop >= MAX_REDIRECTS) {
                throw new ServiceError('UpstreamError', this.#id, `too many redirects from ${maskPathname(url.pathname)}`);
            }
            // What fetch does: 303 turns anything but GET/HEAD into GET, 301/302 only POST.
            const toGet =
                response.status === 303 ? verb !== 'GET' && verb !== 'HEAD' : response.status < 303 && verb === 'POST';
            if (toGet) {
                verb = 'GET';
                payload = undefined;
                headers.delete('content-type');
            }
            target = next;
        }

        let recovered = false;
        if (allowRecovery) {
            try {
                recovered = (await this.#auth.recover?.(response, signal)) === true;
            } catch (err) {
                // A recover that throws leaves the original response unread on
                // every other path out of this function.
                await discard(response);
                if (signal.aborted) throw classifyFetchError(signal.reason, this.#id, safeUrl(target));
                throw err;
            }
        }

        if (recovered) {
            // Nothing will read this one (the retry below supersedes it), and
            // an unread body pins its keep-alive connection until GC. A burst
            // of Transmission 409s or qBittorrent 403s otherwise degraded
            // connection reuse for everything behind the same origin.
            await discard(response);
            if (beforeReplay?.() === false) throw new ReplayDeclinedError();
            return this.#attempt<T>(method, path, body, false, read, signal, extraHeaders);
        }

        const httpError = classifyHttpStatus(response.status, this.#id, safeUrl(target), this.#auth.remedy);
        if (httpError) {
            const refined = httpError.status === 400 ? await withValidationMessages(httpError, response) : httpError;
            await discard(response);
            throw refined;
        }

        // The status line already said it worked, and nothing reads what comes
        // back. Parsing it anyway is how a successful delete becomes an error.
        if (read === 'none') {
            await discard(response);
            return undefined as T;
        }
        if (read === 'text') {
            try {
                return (await response.text()).trim() as T;
            } catch (err) {
                if (signal.aborted) throw classifyFetchError(signal.reason, this.#id, safeUrl(target));
                throw new ServiceError('UpstreamError', this.#id, `could not read the response from ${maskPathname(target.pathname)}`, {
                    cause: err,
                    status: response.status,
                    ambiguous: true
                });
            }
        }

        try {
            return (await response.json()) as T;
        } catch (err) {
            if (signal.aborted) throw classifyFetchError(signal.reason, this.#id, safeUrl(target));
            throw new ServiceError('UpstreamError', this.#id, `response from ${maskPathname(target.pathname)} was not valid JSON`, {
                cause: err,
                status: response.status,
                ambiguous: true
            });
        }
    }

    /**
     * Half-open admits one trial at a time: after the cooldown the first caller
     * becomes the trial and everyone else is refused until it answers. A
     * success closes the circuit; a failure re-opens it for another cooldown.
     */
    #admit(): 'closed' | 'trial' {
        if (this.#openedAt === undefined) return 'closed';
        if (this.#trialInFlight || Date.now() - this.#openedAt < CIRCUIT_COOLDOWN_MS) {
            throw new ServiceError(
                'Unreachable',
                this.#id,
                `circuit breaker is open after ${CIRCUIT_THRESHOLD} consecutive failures`,
                {
                    remedy: this.#trialInFlight
                        ? 'A trial request is checking whether the service is back; try again shortly.'
                        : `Not retried for ${CIRCUIT_COOLDOWN_MS / 1000}s. Fix the service, then try again.`,
                    preflight: true
                }
            );
        }
        this.#trialInFlight = true;
        return 'trial';
    }

    #recordSuccess(): void {
        this.#consecutiveFailures = 0;
        this.#openedAt = undefined;
    }

    #recordFailure(admission: 'closed' | 'trial'): void {
        // A straggler may have closed the circuit while the trial ran; then
        // this failure is an ordinary one and counts like any other.
        if (admission === 'trial' && this.#openedAt !== undefined) {
            this.#openedAt = Date.now();
            logger.warn({ service: this.#id }, 'circuit breaker re-opened after a failed trial');
            return;
        }
        this.#consecutiveFailures += 1;
        if (this.#consecutiveFailures >= CIRCUIT_THRESHOLD && this.#openedAt === undefined) {
            this.#openedAt = Date.now();
            logger.warn({ service: this.#id }, 'circuit breaker opened after consecutive failures');
        }
    }
}
