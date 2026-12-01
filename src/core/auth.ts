import { createHash } from 'node:crypto';
import { ServiceError } from './errors.ts';
import { fenceText } from './fence.ts';

/**
 * Per-service request shaping, and nothing else. Resilience policy lives in
 * ServiceHttp; keeping the two apart is what stops Transmission's session
 * handshake leaking into the adapter contract.
 */
interface AuthContext {
    url: URL;
    headers: Headers;
    method: string;
}

export interface AuthStrategy {
    readonly id: string;
    /** What to tell the operator when the service answers 401 or 403. Defaults to the API key remedy. */
    readonly remedy?: string;
    apply(ctx: AuthContext): void;
    /**
     * Given a failed response, mutate internal state and return true when the
     * request is worth re-attempting immediately. Transmission, qBittorrent and
     * Deluge use this.
     *
     * A recovery attempt is transport-level: it must not consume the timeout
     * retry budget and must not count toward the circuit breaker.
     *
     * Async is allowed because qBittorrent's recovery is a login round trip,
     * not a header read. `signal` is the request's deadline; a strategy that
     * ignores it stays valid.
     */
    recover?(response: Response, signal?: AbortSignal): boolean | Promise<boolean>;
}

/**
 * Waits for a shared promise, but only until *this* caller's signal aborts.
 * The promise keeps running for whoever else is waiting on it.
 */
function untilAborted<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal === undefined) return p;
    if (signal.aborted) {
        p.catch(() => undefined);
        return Promise.reject(signal.reason as Error);
    }
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(signal.reason as Error);
        signal.addEventListener('abort', onAbort, { once: true });
        p.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
}

/** A `%` not followed by two hex digits is sent as typed. */
export function decodeOrRaw(part: string): string {
    try {
        return decodeURIComponent(part);
    } catch {
        return part;
    }
}

/**
 * Strips `user:pass@` from `url` and returns it as a Basic header value.
 * fetch refuses a URL that carries credentials, and a reverse proxy in front
 * of a service is the usual reason one does.
 */
export function takeUserinfo(url: URL): string | undefined {
    if (url.username === '' && url.password === '') return undefined;
    const pair = `${decodeOrRaw(url.username)}:${decodeOrRaw(url.password)}`;
    url.username = '';
    url.password = '';
    return `Basic ${Buffer.from(pair).toString('base64')}`;
}

/** Radarr, Sonarr, Prowlarr and Seerr use `X-Api-Key`; Bazarr uses `X-API-KEY`. */
export function apiKeyHeader(header: string, key: string): AuthStrategy {
    return {
        id: `header:${header}`,
        apply(ctx) {
            ctx.headers.set(header, key);
        }
    };
}

/** A route or a service that takes no credential. Shelfmark's `/api/health`, and all of it until auth is set up. */
export const noAuth: AuthStrategy = {
    id: 'none',
    remedy: 'This route asked for a credential arr-mcp does not send. Check the service authentication settings.',
    apply() {}
};

export const LOGIN_REMEDY = 'The username or password is wrong.';

/** HTTP Basic authentication for services that do not have a session login. */
export function basicAuth(
    creds: { username?: string | undefined; password?: string | undefined },
    remedy: string = LOGIN_REMEDY
): AuthStrategy {
    return {
        id: 'basic-auth',
        remedy,
        apply(ctx) {
            if (creds.username === undefined) return;
            const basic = Buffer.from(`${creds.username}:${creds.password ?? ''}`).toString('base64');
            ctx.headers.set('Authorization', `Basic ${basic}`);
        }
    };
}

/**
 * Jellyfin and Emby. The quoted form is what the server parses; bare tokens
 * are rejected. `keys` is where the server's own UI issues one.
 */
export function embyToken(key: string, keys: string): AuthStrategy {
    return {
        id: 'emby-token',
        remedy: `The API key is wrong. Create one under ${keys}.`,
        apply(ctx) {
            ctx.headers.set('Authorization', `MediaBrowser Token="${key}"`);
        }
    };
}

/**
 * Plex. The token is an operator-supplied `X-Plex-Token` for their own server,
 * never a plex.tv credential, and never a query parameter, which is where
 * SABnzbd's key has to live and why `ServiceHttp` keeps full URLs out of error
 * messages.
 */
export function plexToken(token: string): AuthStrategy {
    return {
        id: 'plex-token',
        remedy: 'The Plex token is wrong or expired. Set a current X-Plex-Token as api_key.',
        apply(ctx) {
            ctx.headers.set('X-Plex-Token', token);
        }
    };
}

/**
 * SABnzbd, whose API is entirely query-parameter driven. The key therefore
 * appears in the URL, which is why ServiceHttp never puts a full URL into an
 * error message. It uses the origin and path only.
 */
export function queryParamKey(param: string, key: string): AuthStrategy {
    return {
        id: `query:${param}`,
        remedy: 'The API key is wrong. Copy it from SABnzbd’s Config → General page.',
        apply(ctx) {
            ctx.url.searchParams.set(param, key);
        }
    };
}

/**
 * Transmission RPC. The server answers an unrecognised session with 409 and a
 * fresh `X-Transmission-Session-Id`; the client stores it and repeats the call.
 *
 * A cold start therefore always costs one 409, which is exactly why `recover`
 * exists rather than letting the breaker count it as a failure; a working
 * Transmission would otherwise trip its own breaker on startup.
 */
export function transmissionRpc(creds: { username?: string; password?: string }): AuthStrategy {
    let sessionId: string | undefined;
    const basic = basicAuth(creds);

    return {
        id: 'transmission-rpc',
        remedy:
            'The username or password is wrong, or this address is not in Transmission’s rpc-whitelist. Check rpc-username, rpc-password and rpc-whitelist in settings.json.',
        apply(ctx) {
            basic.apply(ctx);
            if (sessionId !== undefined) {
                ctx.headers.set('X-Transmission-Session-Id', sessionId);
            }
        },
        recover(response) {
            if (response.status !== 409) return false;
            const offered = response.headers.get('X-Transmission-Session-Id');
            if (!offered) return false;
            sessionId = offered;
            return true;
        }
    };
}


const QB_LOGIN_PATH = '/api/v2/auth/login';

/** Printable ASCII with no spaces: all a bearer token can be. */
const HEADER_VALUE = /^[\x21-\x7e]+$/;

/**
 * qBittorrent's WebUI: POST the credentials to `/api/v2/auth/login`, keep the
 * session cookie, send it back on every call.
 *
 * The cookie is `SID` up to 5.1 and `QBT_SID_<webui-port>` from 5.2, where the
 * port is the one qBittorrent itself is configured with (a container port
 * mapping or a reverse proxy detaches that from the port we dialled), so the
 * name is stored as offered rather than rebuilt.
 *
 * Nothing logs in ahead of time. There is no cheap way to ask whether a
 * session is still valid, so this lets the 403 happen and recovers from it, the
 * same shape as Transmission's 409. An instance with "bypass authentication for
 * clients on localhost" enabled therefore never logs in at all.
 *
 * `apiKey` is the WebUI API key of qBittorrent 5.2 and later, sent as
 * `Authorization: Bearer`. It goes first when configured. A server that refuses
 * it (an older qBittorrent, or a rotated key) answers 403, and with a username
 * configured this falls back to the cookie login for the life of the adapter.
 */
export function qbittorrentSession(creds: {
    id: string;
    url: string;
    username?: string;
    password?: string;
    apiKey?: string;
    timeoutMs: number;
    fetchImpl?: typeof fetch;
}): AuthStrategy {
    const doFetch = creds.fetchImpl ?? fetch;
    return cookieSession({
        id: 'qbittorrent-session',
        remedy: `Check ${creds.apiKey === undefined ? 'username and password' : 'webui_api_key, username and password'} against Options → Web UI in qBittorrent, and that its Host header validation accepts this url.`,
        ...(creds.apiKey === undefined ? {} : { bearer: { token: creds.apiKey, serviceId: creds.id, field: 'webui_api_key' } }),
        // With no username there is nothing to retry with; the 403 stands as AuthFailed.
        expired: response => response.status === 403 && creds.username !== undefined,
        login: () => qbittorrentLogin(creds, doFetch)
    });
}

/**
 * A session held in a cookie: sent on every call once there is one, and a
 * login run when an answer says the session is missing or gone, after which
 * the call is made once more. qBittorrent's and Deluge's.
 *
 * The login in flight is shared. N concurrent requests that all hit a dead
 * session each started their own login. Beyond the wasted round trips,
 * qBittorrent's WebUI bans a client after repeated auth attempts (the very
 * remedy text its strategy's failure points at), so a burst against
 * briefly-wrong credentials accelerated the ban it warns about. Same
 * single-flight shape as IdentityResolver's list.
 */
function cookieSession(opts: {
    id: string;
    remedy: string;
    /** Optional Bearer token tried ahead of cookie login; dropped on first recovery. */
    bearer?: { token: string; serviceId: string; field: string };
    /** Whether this failed answer means the session is missing or gone. */
    expired: (response: Response) => boolean | Promise<boolean>;
    login: () => Promise<SessionCookie>;
}): AuthStrategy {
    let cookie: SessionCookie | undefined;
    let bearer = opts.bearer?.token;
    let inFlight: Promise<SessionCookie> | undefined;

    return {
        id: opts.id,
        remedy: opts.remedy,
        apply(ctx) {
            if (bearer !== undefined) {
                // Checked here because `Headers` quotes a value it refuses in its own error.
                if (!HEADER_VALUE.test(bearer)) {
                    throw new ServiceError('AuthFailed', opts.bearer!.serviceId, `${opts.bearer!.field} holds characters an HTTP header cannot carry`);
                }
                ctx.headers.set('Authorization', `Bearer ${bearer}`);
            } else if (cookie !== undefined) ctx.headers.set('Cookie', `${cookie.name}=${cookie.value}`);
        },
        async recover(response, signal) {
            if (!(await opts.expired(response))) return false;
            bearer = undefined;

            // The cookie is stored inside the shared chain, not by the waiting
            // caller: a login that outlives every caller's deadline still
            // leaves a session for the next call.
            inFlight ??= opts
                .login()
                .then((c) => (cookie = c))
                .finally(() => {
                    inFlight = undefined;
                });

            await untilAborted(inFlight, signal);
            return true;
        }
    };
}

interface SessionCookie {
    name: string;
    value: string;
}

/**
 * POSTs a login form outside ServiceHttp, which cannot send it: its auth
 * strategy is the thing being set up. Returns the answer with its body read,
 * because an unread body pins the connection, and a banned client reads a 403
 * on every attempt.
 */
async function postLogin(
    creds: { id: string; url: string; timeoutMs: number },
    login: { path: string; product: string; sameOriginRemedy: string; keepUserinfo: boolean; headers: Record<string, string>; body: string },
    doFetch: typeof fetch
): Promise<{ response: Response; text: string }> {
    const base = new URL(creds.url);
    const url = new URL(base.pathname.replace(/\/+$/, '') + login.path, base);
    // fetch refuses a URL with credentials and its error would carry them.
    const basic = takeUserinfo(url);

    let response: Response;
    try {
        response = await doFetch(url.toString(), {
            method: 'POST',
            headers: {
                ...login.headers,
                ...(login.keepUserinfo && basic !== undefined ? { authorization: basic } : {})
            },
            body: login.body,
            signal: AbortSignal.timeout(creds.timeoutMs),
            // The body carries the password: never follow a redirect with it.
            redirect: 'manual'
        });
    } catch (err) {
        throw new ServiceError('AuthFailed', creds.id, 'the login request failed', { cause: err });
    }

    const text = await response.text();

    const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
    if (location !== null) {
        let origin: string | undefined;
        try {
            origin = new URL(location, url).origin;
        } catch {
            // Unparseable: name no address at all.
        }
        // Naming our own origin back as the fix would send the user in a circle.
        const elsewhere = origin !== undefined && origin !== url.origin;
        throw new ServiceError('AuthFailed', creds.id, elsewhere ? `login redirected to ${origin}` : 'login was redirected', {
            remedy: elsewhere ? `Set its url in the config to the address ${login.product} redirects the login to.` : login.sameOriginRemedy
        });
    }

    return { response, text };
}

async function qbittorrentLogin(
    creds: { id: string; url: string; username?: string; password?: string; timeoutMs: number },
    doFetch: typeof fetch
): Promise<SessionCookie> {
    const { response, text } = await postLogin(
        creds,
        {
            path: QB_LOGIN_PATH,
            product: 'qBittorrent',
            sameOriginRemedy:
                'Check the qBittorrent url: its login page redirected instead of answering. A reverse proxy or a URL base is the usual cause.',
            keepUserinfo: true,
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ username: creds.username ?? '', password: creds.password ?? '' }).toString()
        },
        doFetch
    );
    const body = text.trim();

    if (response.status === 403) {
        throw new ServiceError('AuthFailed', creds.id, 'login refused', {
            remedy: 'qBittorrent bans a client after repeated failed logins. Wait, or clear the ban in Options → Web UI.'
        });
    }

    // Two shapes of success: 5.2 answers 204 with an empty body, earlier
    // versions 200 "Ok.". Neither status line is enough on its own; up to 5.1
    // a wrong password is also a 200, with the body "Fails." (5.2 uses 401).
    const accepted = response.status === 204 ? body === '' : response.status === 200 && body === 'Ok.';
    if (!accepted) {
        throw new ServiceError('AuthFailed', creds.id, `login returned ${body === '' ? response.status : fenceText(body, { service: creds.id, field: 'login' })}`, {
            remedy: 'Check username and password against Options → Web UI in qBittorrent.'
        });
    }

    const offered = readSessionCookie(response, QB_SESSION_COOKIE);
    if (offered === undefined) {
        throw new ServiceError('AuthFailed', creds.id, 'login succeeded but set no session cookie');
    }
    return offered;
}

export const DELUGE_RPC_PATH = '/json';

/** What to say when Deluge refuses the password: the Web UI's, not a daemon login. */
export const DELUGE_LOGIN_REMEDY =
    "Use the Deluge Web UI's password (Preferences > Interface > WebUI Password), not a login from the daemon's auth file.";

/**
 * Deluge's Web UI: `auth.login` with its password over the JSON-RPC endpoint,
 * then the `_session_id` cookie on every call.
 *
 * Deluge answers every call with HTTP 200, a missing or expired session
 * included: that one is `error.code` 1, "Not authenticated", in the body. So
 * this lets the call fail and recovers from the body, the same shape as
 * qBittorrent's 403, and nothing logs in ahead of time. That relies on
 * `ServiceHttp` asking `recover` about every answer, a 200 included: its
 * recovery comes after the redirects and before `classifyHttpStatus`, which
 * passes anything below 400 (`#attempt` in `http.ts`).
 */
export function delugeSession(creds: {
    id: string;
    url: string;
    password: string;
    timeoutMs: number;
    fetchImpl?: typeof fetch;
}): AuthStrategy {
    const doFetch = creds.fetchImpl ?? fetch;
    return cookieSession({
        id: 'deluge-session',
        // Deluge itself answers every call with HTTP 200, so a 401 or 403 is
        // from something in front of it.
        remedy: 'Deluge answers every call with HTTP 200, so this refusal came from something in front of it, such as a reverse proxy. Check its authentication.',
        expired: delugeNotAuthenticated,
        login: () => delugeLogin(creds, doFetch)
    });
}

/** "Not authenticated" is about 80 bytes: `result` is null in every error answer. */
const DELUGE_ERROR_MAX_BYTES = 512;

/**
 * Whether a Deluge answer is `error.code` 1, read from a clone so the body
 * stays whole for ServiceHttp. Reading stops past a few hundred bytes: an
 * error carries a null result, so a longer answer is a result, not read twice.
 */
async function delugeNotAuthenticated(response: Response): Promise<boolean> {
    if (response.status !== 200 || response.body === null) return false;
    const reader: ReadableStreamDefaultReader<Uint8Array> | undefined = response.clone().body?.getReader();
    if (reader === undefined) return false;
    const decoder = new TextDecoder();
    let text = '';
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            text += decoder.decode(value, { stream: true });
            if (text.length > DELUGE_ERROR_MAX_BYTES) return false;
        }
    } catch {
        // An answer that breaks off part-way is ServiceHttp's to report, as it
        // reads its own branch of the clone.
        return false;
    } finally {
        // Not awaited: cancelling one branch of a clone settles only once the
        // other branch is read or cancelled too, and ServiceHttp reads that
        // one after this returns. Awaited, a long answer hung here for good.
        reader.cancel().catch(() => undefined);
    }
    try {
        return (JSON.parse(text) as { error?: { code?: unknown } | null } | null)?.error?.code === 1;
    } catch {
        return false;
    }
}

/**
 * A wrong password is `result: false` with no `error`, so the result itself
 * is what says the login worked.
 */
async function delugeLogin(
    creds: { id: string; url: string; password: string; timeoutMs: number },
    doFetch: typeof fetch
): Promise<SessionCookie> {
    const { response, text } = await postLogin(
        creds,
        {
            path: DELUGE_RPC_PATH,
            product: 'Deluge',
            sameOriginRemedy:
                'Check the Deluge url: its Web UI redirected instead of answering. A reverse proxy or a Web UI base path is the usual cause.',
            keepUserinfo: true,
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ method: 'auth.login', params: [creds.password], id: 1 })
        },
        doFetch
    );

    let body: { result?: unknown; error?: { message?: unknown } | null } | null;
    try {
        body = JSON.parse(text) as typeof body;
    } catch {
        throw new ServiceError('AuthFailed', creds.id, `login returned HTTP ${response.status} that was not JSON-RPC`, {
            remedy: 'Check the url points at the Deluge Web UI, whose JSON-RPC endpoint is /json.'
        });
    }
    if (body?.error != null) {
        const message = typeof body.error.message === 'string' ? body.error.message : 'no message';
        throw new ServiceError('AuthFailed', creds.id, `login failed: ${fenceText(message, { service: creds.id, field: 'error' })}`);
    }
    if (body?.result !== true) {
        throw new ServiceError('AuthFailed', creds.id, 'the Web UI refused the password', { remedy: DELUGE_LOGIN_REMEDY });
    }
    const offered = readSessionCookie(response, DELUGE_SESSION_COOKIE);
    if (offered === undefined) {
        throw new ServiceError('AuthFailed', creds.id, 'login succeeded but set no session cookie');
    }
    return offered;
}

export const GRIMMORY_LOGIN_PATH = '/api/v1/auth/login';

/**
 * Grimmory locks an account after 5 failed attempts in 15 minutes, so after a
 * rejected login nothing tries again for that long.
 */
export const LOGIN_LOCKOUT_MS = 15 * 60_000;

/** Renew this long before the token's stated expiry. */
const GRIMMORY_EXPIRY_MARGIN_S = 60;

/** The server answered the login and said no; distinct from a transport failure. */
class GrimmoryRejected extends Error {}

/**
 * Lockout deadlines for Grimmory logins, shared by every session instance.
 * The config page's Test button, the management API test and a config reload
 * all build a fresh adapter, and each would otherwise get its own login
 * attempt against a password Grimmory already refused. Keyed by origin,
 * username and a hash of the password, so a changed password still gets its
 * one attempt.
 */
const grimmoryLockouts = new Map<string, number>();

/** Test-only: forget every Grimmory lockout. */
export function resetGrimmoryLockouts(): void {
    grimmoryLockouts.clear();
}

function grimmoryLockKey(url: string, username: string, password: string): string {
    const origin = new URL(url).origin;
    const digest = createHash('sha256').update(password).digest('hex');
    return `${origin}
${username}
${digest}`;
}

/**
 * Grimmory's JWT login. The token goes out as a Bearer header; nothing logs in
 * ahead of time, a 401 triggers it (same shape as qbittorrentSession).
 *
 * `/api/v1/auth/refresh` is never called: it is broken on v3.5.0, and its
 * failures would count toward the same lockout. An expired token is replaced
 * by logging in again.
 */
export function grimmorySession(creds: {
    id: string;
    url: string;
    username: string;
    password: string;
    timeoutMs: number;
    fetchImpl?: typeof fetch;
    now?: () => number;
}): AuthStrategy {
    const doFetch = creds.fetchImpl ?? fetch;
    const now = creds.now ?? Date.now;
    let session: { token: string; validUntil: number } | undefined;
    const lockKey = grimmoryLockKey(creds.url, creds.username, creds.password);
    const lockedUntil = (): number => grimmoryLockouts.get(lockKey) ?? 0;
    let inFlight: Promise<{ token: string; validUntil: number }> | undefined;

    const locked = (): ServiceError => {
        const at = new Date(lockedUntil());
        const hhmm = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
        return new ServiceError('AuthFailed', creds.id, 'login refused', {
            remedy: `Grimmory rejected the username or password. arr-mcp will not try again until ${hhmm}, so a wrong password cannot lock you out of Grimmory.`
        });
    };

    const login = async (): Promise<{ token: string; validUntil: number }> => {
        const started = now();
        try {
            const result = await grimmoryLogin(creds, doFetch);
            return { token: result.token, validUntil: started + (result.expiresS - GRIMMORY_EXPIRY_MARGIN_S) * 1000 };
        } catch (err) {
            if (err instanceof GrimmoryRejected) {
                grimmoryLockouts.set(lockKey, now() + LOGIN_LOCKOUT_MS);
                throw locked();
            }
            throw err;
        }
    };

    return {
        id: 'grimmory-session',
        remedy: 'Grimmory turned the login user away. Check the username and password, and that the user has the permission this call needs.',
        apply(ctx) {
            if (session !== undefined && now() < session.validUntil) ctx.headers.set('Authorization', `Bearer ${session.token}`);
        },
        async recover(response, signal) {
            // A 403 is a permission answer, not a stale token.
            if (response.status !== 401) return false;
            if (inFlight === undefined && now() < lockedUntil()) throw locked();

            // Stored inside the shared chain, so a login every caller gave up on still lands.
            inFlight ??= login()
                .then((s) => (session = s))
                .finally(() => {
                    inFlight = undefined;
                });
            await untilAborted(inFlight, signal);
            return true;
        }
    };
}

async function grimmoryLogin(
    creds: { id: string; url: string; username: string; password: string; timeoutMs: number },
    doFetch: typeof fetch
): Promise<{ token: string; expiresS: number }> {
    // The bearer token owns the Authorization header, so proxy Basic auth in the url is dropped.
    const { response, text } = await postLogin(
        creds,
        {
            path: GRIMMORY_LOGIN_PATH,
            product: 'Grimmory',
            sameOriginRemedy:
                'Check the Grimmory url: its login redirected instead of answering. A reverse proxy or a path prefix is the usual cause.',
            keepUserinfo: false,
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ username: creds.username, password: creds.password })
        },
        doFetch
    );

    if (response.status === 401 || response.status === 403 || response.status === 429) throw new GrimmoryRejected();

    if (response.status !== 200) {
        throw new ServiceError('AuthFailed', creds.id, `login returned HTTP ${response.status}`, {
            remedy: 'Grimmory or its reverse proxy answered the login with an error. Check that Grimmory is up and the url is right; arr-mcp will try again on the next request.'
        });
    }

    try {
        const parsed: unknown = JSON.parse(text);
        const token = (parsed as { accessToken?: unknown } | null)?.accessToken;
        const expires = (parsed as { expires?: unknown } | null)?.expires;
        if (typeof token === 'string' && token !== '') {
            return { token, expiresS: typeof expires === 'number' && Number.isFinite(expires) ? expires : 3600 };
        }
    } catch {
        // Not JSON: treated as a rejection below.
    }
    throw new GrimmoryRejected();
}

/** `SID` up to 5.1, `QBT_SID_<webui-port>` from 5.2. */
const QB_SESSION_COOKIE = /(?:^|,\s*)(QBT_SID(?:_\d+)?|SID)=([^;,\s]+)/;

/** Deluge's Web UI session. */
const DELUGE_SESSION_COOKIE = /(?:^|,\s*)(_session_id)=([^;,\s]+)/;

function readSessionCookie(response: Response, pattern: RegExp): SessionCookie | undefined {
    const multi = response.headers.getSetCookie?.() ?? [];
    const single = response.headers.get('set-cookie');
    const all = multi.length > 0 ? multi : single === null ? [] : [single];

    for (const cookie of all) {
        const match = pattern.exec(cookie);
        if (match?.[1] !== undefined && match[2] !== undefined) return { name: match[1], value: match[2] };
    }
    return undefined;
}
