import type { Context, Hono } from 'hono';
import { sameUrl } from '../api/bodies.ts';
import { commitConfig } from '../config/commit.ts';
import { configEtag } from '../config/etag.ts';
import { listInstances } from '../config/instances.ts';
import { addManagementKey, revokeManagementKey, setImdb, setMcpEndpoint, setPrimaryMediaServer } from '../config/edits.ts';
import { ConfigDriftError, ConfigUnloadableError, saveConfig } from '../config/save.ts';
import { OAuthSchema, ServiceIdSchema, ThemeSchema, type Config, type OAuthConfig, type ServiceId, type Theme } from '../config/schema.ts';
import type { WriteAudit } from '../core/audit.ts';
import { unfence } from '../core/fence.ts';
import type { Discovery, RunState } from '../discovery/run.ts';
import { logger } from '../core/logger.ts';
import { LoginThrottle } from '../core/loginThrottle.ts';
import { managementKeyField } from '../core/managementKey.ts';
import type { LogStore } from '../core/logs.ts';
import type { Runtime } from '../core/runtime.ts';
import { clientAddress } from '../core/trustedProxies.ts';
import {
    clearedSessionCookie,
    hashPassword,
    readCookie,
    sessionCookie,
    SESSION_COOKIE,
    SESSION_TTL_MS,
    verifyPassword
} from '../core/session.ts';
import { randomBytes } from 'node:crypto';
import { buildAdapters } from '../services/registry.ts';
import { groupDisks } from '../core/disks.ts';
import { hasDiskSpace, hasUserDirectory } from '../services/types.ts';
import { buildStackHealth } from '../tools/stackHealth.ts';
import { CSS, JS } from './assets.ts';
import { MARK_SVG } from './icons.ts';
import {
    addCandidate,
    addToken,
    ConfigEditError,
    CredentialWouldMoveError,
    removeInstance,
    revokeToken,
    updateInstance,
    type InstanceFields
} from '../config/mutate.ts';
import type { ExpiryChoice, TokenTier } from '../core/mcpTokens.ts';
import {
    configPage,
    configTabForPost,
    configTabNamed,
    defaultUserNote,
    offerableTypes,
    type AddDraft,
    type OAuthDraft
} from './configPage.ts';
import { isLoopbackHost, probeJwks } from './jwksProbe.ts';
import { apiEndpoint, forwardedProtoOf, mcpEndpoint, peerAddress, requestIsHttps, sameOrigin } from './origin.ts';
import type { WebhookEvents } from '../core/webhookEvents.ts';
import type { PlayHistory, PlayRecord, PlaySummary } from '../core/playHistory.ts';
import type { ConnectionDiagnosis, DiskSpace, HistoryEntry, Window } from '../services/types.ts';
import {
    auditPage,
    dashboardPage,
    diskRowsView,
    eventLogPage,
    healthRowView,
    loginPage,
    logRowView,
    logsPage,
    playsPage,
    setupPage,
    LOG_STREAMS,
    type LogStreamKey
} from './pages.ts';
import { TIMED_OUT, withTimeout } from '../core/timeout.ts';

/** Same as the log tabs. */
const EVENT_ROWS_SHOWN = 300;

/** Length only, no character-class rules: the classes push people towards
 *  `Password1!` and buy nothing a longer passphrase does not. */
const MIN_PASSWORD = 12;

/** What the config page needs of a discovery run; tests hand in a stub. */
export type DiscoveryService = Pick<Discovery, 'quick' | 'startSweep' | 'view' | 'clear'>;

type WebDeps = {
    runtime: Runtime;
    audit: WriteAudit;
    logs: LogStore;
    events: WebhookEvents;
    /** Absent in tests that build the app without one; the Plays tab then says it could not be read. */
    plays?: PlayHistory;
    version: string;
    discovery: DiscoveryService;
};

/**
 * The config UI: a dashboard, connection tests that diagnose
 * rather than pass/fail, log streams, the write audit, and configuration
 * editing that applies without a restart.
 *
 * Server rendered, no build step. The only client JavaScript polls the log
 * stream and copies a freshly created token.
 */
export function registerWebRoutes(app: Hono, deps: WebDeps): void {
    const { runtime, audit, logs, events, plays, version, discovery } = deps;

    // --- assets ---------------------------------------------------------
    //
    // Unauthenticated on purpose: they are constants compiled into the binary
    // and reveal nothing. Requiring a session for the stylesheet would make
    // the login page render unstyled, which looks broken.
    // First, because Hono runs middleware in the order it is registered.
    //
    // Pages only, by what was actually sent: an open Logs tab polls JSON every few
    // seconds, and counting that as coming back would keep a forgotten browser
    // signed in for good. A response that set the cookie itself (sign-out, a
    // password change) has already decided, and this must not overwrite it.
    app.use('/ui/*', async (c: Context, next) => {
        await next();
        if (c.req.method !== 'GET' || runtime.config.auth.password_hash === undefined) return;
        if (c.res.headers.has('set-cookie') || !c.res.headers.get('content-type')?.startsWith('text/html')) return;
        const renewed = runtime.sessions.renew(readCookie(c.req.header('cookie'), SESSION_COOKIE));
        if (renewed !== undefined) c.header('set-cookie', sessionCookie(renewed, Math.floor(SESSION_TTL_MS / 1000), secureFor(c, runtime)));
    });

    app.get('/ui/app.css', c => c.body(CSS, 200, { 'content-type': 'text/css; charset=utf-8', ...CACHE }));
    app.get('/ui/app.js', c => c.body(JS, 200, { 'content-type': 'text/javascript; charset=utf-8', ...CACHE }));
    app.get('/ui/icon.svg', c => c.body(MARK_SVG, 200, { 'content-type': 'image/svg+xml; charset=utf-8', ...CACHE }));

    // --- setup ----------------------------------------------------------
    //
    // An instance with no `password_hash` is *unclaimed*: nothing has been set
    // up yet, so there is no password any sign-in could satisfy. Every UI route
    // funnels here until someone claims it.

    const unclaimed = (): boolean => runtime.config.auth.password_hash === undefined;
    const entry = (): string => (unclaimed() ? '/ui/setup' : '/ui/login');

    // Read per render rather than captured: `runtime.config` is replaced on
    // reload, and saving the theme is itself a reload, so a captured value
    // would leave the page that just saved showing the previous theme.
    const theme = (): Theme => runtime.config.ui?.theme ?? 'system';

    app.get('/ui/setup', c => {
        if (!unclaimed()) return c.redirect('/ui/login', 302);
        return c.html(setupPage({ version, theme: theme() }));
    });

    /**
     * No CSRF token on this form: there is no session yet to bind one to. The
     * request's origin is the binding that does exist, so it is checked
     * instead. Every other form in this file carries a token, because every
     * other form acts on an instance someone already owns.
     */
    app.post('/ui/setup', async c => {
        if (!unclaimed()) return c.redirect('/ui/login', 302);
        if (!sameOrigin(c)) return c.text('cross-origin setup request refused', 403);

        const body = await c.req.parseBody();
        const username = str(body.username).trim();
        const password = str(body.password);

        const reject = (text: string) => c.html(setupPage({ version, error: text, theme: theme() }), 400);
        if (username === '') return reject('Choose a username.');
        if (password.length < MIN_PASSWORD) return reject(`Use a password of at least ${MIN_PASSWORD} characters.`);
        if (password !== str(body.confirm)) return reject('Those two passwords do not match.');

        // Re-checked, and with the compare-and-swap every other config mutation
        // uses: `parseBody` and `saveConfig` both yield, so the check at the top
        // of this handler is not still true by the time the write lands.
        if (!unclaimed()) return c.redirect('/ui/login', 302);
        // Captured before hashPassword yields, so a concurrent reload cannot
        // make `expected` newer than the config this write was built from.
        const expected = runtime.config;
        try {
            await saveConfig(
                runtime.configDir,
                {
                    ...expected,
                    auth: { ...expected.auth, username, password_hash: await hashPassword(password) }
                },
                { expected }
            );
        } catch (err) {
            // Someone else claimed it while this request was in flight.
            if (err instanceof ConfigDriftError) return c.redirect('/ui/login', 302);
            // Anything else left the file unclaimed, and redirecting sent the
            // operator from login straight back to this page with no reason.
            // The reason goes to the log, not to a visitor who has no session.
            logger.error({ err }, 'could not save the claim to config.yaml');
            return reject('config.yaml could not be saved, so this instance is still unclaimed. The server log has the reason.');
        }
        await runtime.reload();

        const token = runtime.sessions.issue();
        c.header('set-cookie', sessionCookie(token, Math.floor(SESSION_TTL_MS / 1000), secureFor(c, runtime)));
        logger.info({ ...originOf(c), username }, 'config UI claimed');
        return c.redirect('/ui', 302);
    });

    // --- login ----------------------------------------------------------

    // Per app, not per module: tests build many apps and must not share a
    // counter, and a real deployment builds exactly one.
    const loginThrottle = new LoginThrottle();

    app.get('/ui/login', c => {
        if (unclaimed()) return c.redirect('/ui/setup', 302);
        if (sessionOf(c, runtime) !== undefined) return c.redirect('/ui', 302);
        return c.html(loginPage({ version, theme: theme() }));
    });

    app.post('/ui/login', async c => {
        if (unclaimed()) return c.redirect('/ui/setup', 302);

        const key = throttleKey(c, runtime.config.auth.trusted_proxies ?? []);
        const waitMs = loginThrottle.blockedFor(key);
        if (waitMs > 0) {
            const seconds = Math.ceil(waitMs / 1000);
            c.header('retry-after', String(seconds));
            return c.html(
                loginPage({
                    version,
                    error: `Too many failed attempts. Try again in ${seconds}s.`,
                    theme: theme()
                }),
                429
            );
        }

        // Reserved before the first await, not after verifying: a burst of
        // concurrent posts all read `blockedFor() === 0` before any of them
        // resolves `verifyPassword`, so without this every one of them would
        // reach the scrypt hash regardless of FREE_ATTEMPTS. A real login
        // clears the reservation below, via `recordSuccess`.
        const justBlocked = loginThrottle.recordFailure(key);
        if (justBlocked) {
            const seconds = Math.ceil(loginThrottle.blockedFor(key) / 1000);
            logger.warn({ ...originOf(c), seconds }, 'throttled config UI sign-in');
        }

        const form = await c.req.parseBody();
        const username = str(form.username);
        const password = str(form.password);
        const auth = runtime.config.auth;

        // One message for both wrong username and wrong password, and the hash
        // check runs either way, a form that answers faster for an unknown
        // user tells an attacker which names exist. A missing hash must never
        // read as a valid login.
        const nameOk = username === auth.username;
        const passOk = auth.password_hash !== undefined && (await verifyPassword(password, auth.password_hash));

        if (!nameOk || !passOk) {
            // No username: this field routinely catches a password typed into
            // the wrong box, and the record is rendered at /ui/logs.
            logger.warn({ ...originOf(c) }, 'rejected config UI sign-in');
            return c.html(loginPage({ version, error: 'Wrong username or password.', theme: theme() }), 401);
        }

        loginThrottle.recordSuccess(key);
        const token = runtime.sessions.issue();
        c.header('set-cookie', sessionCookie(token, Math.floor(SESSION_TTL_MS / 1000), secureFor(c, runtime)));
        logger.info({ ...originOf(c), username }, 'config UI sign-in');
        return c.redirect('/ui', 302);
    });

    app.post('/ui/logout', async c => {
        const session = sessionOf(c, runtime);
        const form = await c.req.parseBody();
        if (session === undefined || !runtime.sessions.csrfValid(session, str(form.csrf))) {
            return c.redirect(entry(), 302);
        }
        // Clearing the cookie only ends the session for the browser holding it.
        // Anyone with a copy of the token kept access until it expired.
        runtime.sessions.revoke(session);
        c.header('set-cookie', clearedSessionCookie(secureFor(c, runtime)));
        return c.redirect('/ui/login', 302);
    });

    // --- everything below requires a session ----------------------------

    // Unclaimed counts as "no session" regardless of what cookie was presented:
    // a session predating a credential reset must not outlive it.
    const guard = (c: Context): string | undefined => (unclaimed() ? undefined : sessionOf(c, runtime));

    // Every page behind `guard` sends `cache-control: no-store`. The dashboard
    // renders no token, but the config page reveals a new one once, and a
    // cached copy would outlive that.

    app.get('/', c => c.redirect(guard(c) === undefined ? entry() : '/ui', 302));

    app.get('/ui', async c => {
        const session = guard(c);
        if (session === undefined) return c.redirect(entry(), 302);
        c.header('cache-control', 'no-store');

        const snapshot = runtime.current;

        /**
         * The page does not wait on the stack: each row asks
         * `/ui/health.json` for itself once the page is up, so one service at
         * an address that answers nothing costs that row its cap instead of
         * costing the whole page.
         *
         * `?health=blocking` is the same page built the other way, for a
         * reader with no scripting, which the `<noscript>` in the dashboard
         * sends them to. It goes through `buildStackHealth`, the function
         * `get_stack_health` answers from, so the page and the tool cannot
         * come to disagree about what healthy means. It is live, not cached:
         * a dashboard showing cached status is one that tells you a dead
         * service is fine.
         */
        const blocking = c.req.query('health') === 'blocking';
        const health = blocking ? await buildStackHealth(snapshot.adapters, { detail: 'standard', limit: 50 }) : undefined;

        return c.html(
            dashboardPage({
                csrf: runtime.sessions.csrfFor(session),
                theme: theme(),
                version,
                pending: !blocking,
                diagnoses: health?.services ?? [],
                configured: snapshot.adapters.map(a => a.id),
                tiers: Object.fromEntries(
                    listInstances(snapshot.config).map(i => [
                        i.id,
                        i.config.permissions.destructive ? 'destructive' : i.config.permissions.safe_write ? 'safe' : 'read'
                    ] as const)
                ),
                recentWrites: audit.recent(3),
                tokens: snapshot.config.auth.tokens,
                plaintextOnDisk: runtime.plaintextOnDisk,
                now: new Date(),
                mcpUrl: mcpEndpoint(c.req.url, forwardedProtoOf(c, runtime.config.auth.trusted_proxies ?? [])),
                ...(runtime.dataset === undefined ? {} : { imdb: runtime.dataset.status() }),
                disks: health?.disks.items ?? [],
                failures: health?.failures.items ?? [],
                scans: health?.scans ?? [],
                writeCounts: audit.counts()
            })
        );
    });

    /**
     * One dashboard row's health, so the page can render before any service
     * has answered and settle each row as its own probe comes back.
     *
     * Capped at that instance's own `timeout_ms` plus a margin, rather than at
     * that budget doubled by the retry in `ServiceHttp.get`: an address with
     * nothing behind it drops packets instead of refusing, so the row would
     * otherwise sit for twice the configured timeout. The margin leaves the
     * service's own deadline to fire first, so a slow service reports what went
     * wrong rather than being cut off here; a service given a longer timeout
     * because it is known to be slow keeps it, and is not shown as timed out
     * while `get_stack_health` calls it up.
     */
    const HEALTH_MARGIN_MS = 1_000;
    const healthCapFor = (instance: string): number => {
        const found = listInstances(runtime.config).find(i => i.id === instance);
        return (found?.config.timeout_ms ?? 10_000) + HEALTH_MARGIN_MS;
    };

    app.get('/ui/health.json', async c => {
        if (guard(c) === undefined) return c.json({ error: 'unauthorized' }, 401, NO_STORE);

        const instance = c.req.query('instance') ?? '';
        const adapters = runtime.current.adapters;
        // Matched on the id the page rendered, exactly. `selectAdapters` also
        // accepts an instance name, which would let two services answer one
        // row.
        // A 404 is heuristically cacheable, so it carries no-store like the
        // answers do: a row for an instance that is added back must not keep
        // reading Unknown out of something in between.
        if (!adapters.some(a => a.id === instance)) return c.json({ error: 'unknown instance' }, 404, NO_STORE);

        const capMs = healthCapFor(instance);
        const health = await withTimeout(buildStackHealth(adapters, { detail: 'standard', limit: 50, instance }), capMs);
        if (health === TIMED_OUT) {
            const diagnosis: ConnectionDiagnosis = {
                ok: false,
                service: instance,
                latency_ms: capMs,
                error: { kind: 'Timeout', detail: `the probe did not answer within ${capMs / 1000}s` }
            };
            const timedOut = { diagnosis, disks: [], failures: [], scans: [] };
            return c.json({ ...timedOut, view: healthRowView(timedOut) }, 200, NO_STORE);
        }

        // Found by id rather than taken as the first row: `selectAdapters`
        // also matches an instance name, so a config where one adapter's name
        // equals another's id could otherwise answer a row with the wrong
        // service's health.
        const diagnosis = health.services.find(s => s.service === instance);
        if (diagnosis === undefined) return c.json({ error: 'unknown instance' }, 404, NO_STORE);

        const row = { diagnosis, disks: health.disks.items, failures: health.failures.items, scans: health.scans };
        return c.json({ ...row, view: healthRowView(row) }, 200, NO_STORE);
    });

    /**
     * The whole stack's disk space, in one answer.
     *
     * The one panel that cannot be filled a row at a time: several services
     * report the same host filesystem, and `groupDisks` folds those together
     * with a tolerance rather than an equality, because SABnzbd's rounded
     * gigabytes land a few megabytes from the byte count an *arr gives for the
     * same disk. Asked for once, after the rows have settled, so the page is
     * already usable by the time it runs.
     *
     * `up` names the instances that answered, so a service already known to be
     * unreachable is not waited on a second time. An id that is not configured
     * is skipped rather than refused: the page may have been rendered before
     * someone removed it.
     */
    app.get('/ui/disks.json', async c => {
        if (guard(c) === undefined) return c.json({ error: 'unauthorized' }, 401, NO_STORE);

        const up = c.req.query('up');
        const wanted = up === undefined || up === '' ? undefined : new Set(up.split(','));
        const reading = runtime.current.adapters.filter(hasDiskSpace).filter(a => wanted === undefined || wanted.has(a.id));

        const mounts: DiskSpace[] = [];
        await Promise.all(
            reading.map(async adapter => {
                try {
                    const read = await withTimeout(adapter.getDiskSpace(), healthCapFor(adapter.id));
                    if (read !== TIMED_OUT) mounts.push(...read);
                } catch (err) {
                    logger.warn({ service: adapter.id, err }, 'diskspace read failed for the dashboard panel');
                }
            })
        );

        // Paths are dropped: which mount is `/storage` is a container-mapping
        // question, and the panel names the services rather than the paths.
        return c.json({ disks: diskRowsView(groupDisks(mounts.map(({ path: _path, ...rest }) => rest))) }, 200, NO_STORE);
    });

    // --- logs -----------------------------------------------------------

    const PLAY_ROWS_SHOWN = 50;

    const renderPlays = (session: string, extra: { confirming?: boolean; message?: { kind: 'ok' | 'err'; text: string } }) => {
        let read: { summary: PlaySummary[]; syncs: Record<string, string>; recent: PlayRecord[] } | undefined;
        try {
            read = plays === undefined ? undefined : { summary: plays.summary(), syncs: plays.syncs(), recent: plays.recent(PLAY_ROWS_SHOWN) };
        } catch (err) {
            logger.warn({ err }, 'could not read the play store');
        }
        const { primary, secondary } = runtime.current.tools.mediaServers;
        return playsPage({
            csrf: runtime.sessions.csrfFor(session),
            theme: theme(),
            version,
            read,
            mediaServers: [primary, secondary].flatMap(m => (m === undefined ? [] : [m.adapter.id])),
            ...extra
        });
    };

    app.post('/ui/logs/plays/clear', async c => {
        const session = guard(c);
        if (session === undefined) return c.redirect(entry(), 302);
        c.header('cache-control', 'no-store');
        const form = await c.req.parseBody();
        if (!runtime.sessions.csrfValid(session, str(form.csrf))) {
            logger.warn({ ...originOf(c) }, 'rejected clearing the play store with a bad CSRF token');
            return c.html(renderPlays(session, { message: { kind: 'err', text: 'That form was stale. Reload the page and try again.' } }), 403);
        }
        if (str(form.confirm) !== 'yes') return c.html(renderPlays(session, { confirming: true }));
        try {
            plays?.clear();
        } catch (err) {
            logger.error({ err }, 'could not clear the play store');
            return c.html(renderPlays(session, { message: { kind: 'err', text: 'The play store could not be cleared. The Problems tab has the error.' } }), 500);
        }
        logger.info({ ...originOf(c) }, 'play store cleared from the config UI');
        return c.html(renderPlays(session, { message: { kind: 'ok', text: 'Cleared. The next sync starts filling it again.' } }));
    });

    app.get('/ui/logs', c => {
        const session = guard(c);
        if (session === undefined) return c.redirect(entry(), 302);
        c.header('cache-control', 'no-store');

        if (c.req.query('stream') === 'plays') return c.html(renderPlays(session, {}));

        if (c.req.query('stream') === 'events') {
            let read: Window<HistoryEntry> | undefined;
            try {
                read = events.read({ want: EVENT_ROWS_SHOWN });
            } catch (err) {
                logger.warn({ err }, 'could not read the library event log');
            }
            return c.html(
                eventLogPage({
                    csrf: runtime.sessions.csrfFor(session),
                    theme: theme(),
                    version,
                    enabled: runtime.config.webhooks?.enabled === true,
                    retentionDays: runtime.config.webhooks?.retention_days,
                    read
                })
            );
        }

        const { stream, minLevel, service } = logQuery(c, logs);
        const url = `/ui/logs.json?stream=${stream}&service=${encodeURIComponent(service ?? '')}`;

        return c.html(
            logsPage({
                csrf: runtime.sessions.csrfFor(session),
                theme: theme(),
                version,
                services: logs.services(),
                selectedService: service ?? '',
                stream,
                streamUrl: url,
                rows: logs.recent({ minLevel, service, limit: 300 })
            })
        );
    });

    /** JSON, not HTML: the client builds rows with textContent, because log
     *  lines carry release names from public indexers. See web/assets.ts. */
    app.get('/ui/logs.json', c => {
        if (guard(c) === undefined) return c.json({ error: 'unauthorized' }, 401);

        const { minLevel, service } = logQuery(c, logs);
        // Prepared here rather than in the browser so the polled table and the
        // server-rendered one cannot disagree about what a row says.
        const rows = logs.recent({ minLevel, service, limit: 300 }).map(logRowView);
        return c.json({ rows }, 200, NO_STORE);
    });

    // --- write audit ----------------------------------------------------

    app.get('/ui/audit', c => {
        const session = guard(c);
        if (session === undefined) return c.redirect(entry(), 302);
        c.header('cache-control', 'no-store');
        // Matched exactly against the stored caller, which the token table on
        // the Access page builds from the same two fields it renders. An
        // unknown value simply matches nothing, which is the honest answer for
        // a token that has never written.
        const caller = c.req.query('caller');
        return c.html(
            auditPage({
                csrf: runtime.sessions.csrfFor(session),
                version,
                rows: audit.recent(300, caller === '' ? undefined : caller),
                ...(caller === undefined || caller === '' ? {} : { caller }),
                theme: theme()
            })
        );
    });

    // --- configuration --------------------------------------------------

    /**
     * Who each user-aware service says its users are, to suggest in the
     * default-user field.
     *
     * Capped well below the services' own timeouts: this is the page you open
     * *because* something is unreachable, so a dead Jellyfin must cost a
     * moment, not ten seconds. A service that misses the cap is absent from the
     * result and the card says so, never an empty dropdown, which reads as
     * "this service has no users".
     */
    const USER_LOOKUP_MS = 2500;

    const usersByInstance = async (): Promise<Record<string, readonly string[]>> => {
        const found: Record<string, readonly string[]> = {};

        await Promise.all(
            runtime.current.adapters.filter(hasUserDirectory).map(async adapter => {
                try {
                    const users = await withTimeout(adapter.listUsers(), USER_LOOKUP_MS);
                    if (users === TIMED_OUT) throw new Error('timed out');
                    found[adapter.id] = users.map(u => u.name);
                } catch (err) {
                    logger.warn({ service: adapter.id, err }, 'could not list users for the configuration page');
                }
            })
        );

        return found;
    };

    /**
     * The page no longer waits on this: it is fetched after the page loads, and
     * a scan's two-second reloads would otherwise ask again each time. So the
     * answer is kept for a short while, and for as long as the config is the one
     * it was asked about; a save swaps `runtime.config`, which is the refresh.
     */
    const USERS_TTL_MS = 30_000;
    let usersCache: { config: Config; at: number; users: Promise<Record<string, readonly string[]>> } | undefined;
    const usersCached = (): Promise<Record<string, readonly string[]>> => {
        if (usersCache?.config !== runtime.config || Date.now() - usersCache.at >= USERS_TTL_MS) {
            usersCache = { config: runtime.config, at: Date.now(), users: usersByInstance() };
        }
        return usersCache.users;
    };

    app.get('/ui/config/users.json', async c => {
        if (guard(c) === undefined) return c.json({ error: 'unauthorized' }, 401);

        const found = await usersCached();
        const users: Record<string, { names?: string[]; note: string }> = {};
        for (const adapter of runtime.current.adapters.filter(hasUserDirectory)) {
            const names = found[adapter.id];
            users[adapter.id] = {
                ...(names === undefined ? {} : { names: [...names] }),
                note: defaultUserNote(adapter.type, names)
            };
        }
        return c.json({ users }, 200, NO_STORE);
    });

    /**
     * A found row that is a configured instance, but answered without a
     * version (an *arr says none without its key), shows the version that
     * instance's own adapter reads: from its configured url, with its key.
     * Nothing is sent to the found address. A read is kept like the users
     * above, so a sweep's reloads ask once; one that fails or misses the cap
     * leaves the cell empty, and is kept as empty, so a hung instance costs
     * the cap once, not on every reload.
     */
    const VERSION_LOOKUP_MS = 1500;
    let versionsCache: { config: Config; at: number; versions: Map<string, Promise<string | undefined>> } | undefined;
    const versionOf = (instanceId: string): Promise<string | undefined> => {
        if (versionsCache?.config !== runtime.config || Date.now() - versionsCache.at >= USERS_TTL_MS) {
            versionsCache = { config: runtime.config, at: Date.now(), versions: new Map() };
        }
        let read = versionsCache.versions.get(instanceId);
        if (read === undefined) {
            const adapter = runtime.current.adapters.find(a => a.id === instanceId);
            read =
                adapter === undefined
                    ? Promise.resolve(undefined)
                    : withTimeout(adapter.getVersion(), VERSION_LOOKUP_MS).then(
                          v => (v === TIMED_OUT ? undefined : v),
                          () => undefined
                      );
            versionsCache.versions.set(instanceId, read);
        }
        return read;
    };
    const withVersions = async (run: RunState | undefined): Promise<RunState | undefined> => {
        if (run === undefined) return undefined;
        const rows = await Promise.all(
            run.rows.map(async row => {
                if (row.version !== undefined || row.instanceId === undefined) return row;
                const version = await versionOf(row.instanceId);
                return typeof version === 'string' && version !== '' ? { ...row, version } : row;
            })
        );
        return { ...run, rows };
    };
    const viewRun = async (): Promise<RunState | undefined> => withVersions(await discovery.view(runtime.config));

    /**
     * The two addresses the Access tab hands out, derived from the request that
     * asked for the page. Passed on every config render rather than only on the
     * one that reveals a token, because the card shows them whether or not
     * anything was just created.
     */
    const endpoints = (c: Context): { mcpUrl?: string; apiUrl?: string } => {
        const proto = forwardedProtoOf(c, runtime.config.auth.trusted_proxies ?? []);
        const mcpUrl = mcpEndpoint(c.req.url, proto);
        const apiUrl = apiEndpoint(c.req.url, proto);
        return { ...(mcpUrl === undefined ? {} : { mcpUrl }), ...(apiUrl === undefined ? {} : { apiUrl }) };
    };

    app.get('/ui/config', async c => {
        const session = guard(c);
        if (session === undefined) return c.redirect(entry(), 302);
        c.header('cache-control', 'no-store');
        const tab = configTabNamed(c.req.query('tab'));
        // Matched against the config as it is now, so a service added from a
        // row since the run started is not offered again.
        const run = tab === 'services' ? await viewRun() : undefined;
        const prefill = tab === 'services' ? addPrefillFrom(c.req.query('add_type'), c.req.query('add_url'), runtime.config, run) : undefined;
        return c.html(
            configPage({
                tab,
                version,
                config: runtime.config,
                csrf: runtime.sessions.csrfFor(session),
                plaintextOnDisk: runtime.plaintextOnDisk,
                ...endpoints(c),
                ...discoveryOpts(run),
                ...(prefill === undefined ? {} : { addPrefill: prefill, openAdd: true })
            })
        );
    });

    /**
     * Find services. Same gate as the config saves: a session, then the CSRF
     * token bound to it. Neither saves anything, so there is no etag to check.
     *
     * The quick scan answers within the request; the sweep runs in the
     * background and the page reloads itself until it ends.
     */
    const discoverPost =
        (start: (form: Record<string, unknown>) => Promise<{ refused: string } | undefined>) =>
        async (c: Context): Promise<Response> => {
            const session = guard(c);
            if (session === undefined) return c.redirect(entry(), 302);
            c.header('cache-control', 'no-store');

            const form = await c.req.parseBody();
            const render = async (message: { kind: 'ok' | 'err'; text: string }, status: 400 | 403) =>
                c.html(
                    configPage({
                        tab: 'services',
                        version,
                        config: runtime.config,
                        csrf: runtime.sessions.csrfFor(session),
                        plaintextOnDisk: runtime.plaintextOnDisk,
                        ...discoveryOpts(await viewRun()),
                        message
                    }),
                    status
                );

            if (!runtime.sessions.csrfValid(session, str(form.csrf))) {
                logger.warn({ ...originOf(c) }, 'rejected a service scan with a bad CSRF token');
                return render({ kind: 'err', text: 'That form was stale. Reload the page and try again.' }, 403);
            }

            const refused = await start(form);
            if (refused !== undefined) return render({ kind: 'err', text: refused.refused }, 400);
            return c.redirect('/ui/config?tab=services', 303);
        };

    app.post(
        '/ui/config/discover',
        c =>
            discoverPost(async () => {
                logger.info({ ...originOf(c), scan: 'quick' }, 'service scan started from the config UI');
                await discovery.quick(c.req.header('host'), runtime.config);
                return undefined;
            })(c)
    );

    app.post('/ui/config/discover/sweep', c =>
        discoverPost(async form => {
            const range = str(form.range).trim();
            logger.info({ ...originOf(c), scan: 'sweep', range }, 'service scan started from the config UI');
            const started = discovery.startSweep(range, runtime.config);
            return 'refused' in started ? started : undefined;
        })(c)
    );

    app.post('/ui/config/discover/clear', c => discoverPost(async () => discovery.clear())(c));

    /**
     * The config mutations share everything except the one line that
     * decides what the next config is, so they share a handler.
     *
     * `render` carries the `confirmingRemoval` id through, which is what makes
     * the two-step remove work without JavaScript: the first post returns the
     * page with that card asking, and the second carries `confirm`. Revoking a
     * token does the same with `confirmingRevoke`.
     */
    const configMutation =
        (
            what: string,
            next: (form: Record<string, unknown>, c: Context) => MutationResult | Promise<MutationResult>,
            opts: {
                /** The add form is a dialog, so a refusal has to bring it back:
                 *  a message about a form nobody can see explains nothing. */
                reopensAdd?: boolean;
                /** Whether this save changed the credentials, and so has to end
                 *  sessions signed with the old key. */
                endsSessions?: (form: Record<string, unknown>) => boolean;
                /** The outcome belongs under the OAuth card, which the post
                 *  scrolls to, and a refusal keeps what was typed. */
                oauthCard?: boolean;
                /** The same, for the management key card: it is anchored too,
                 *  and a refusal from it used to render in a banner the
                 *  fragment had already scrolled past. */
                keyCard?: boolean;
            } = {}
        ): ((c: Context) => Promise<Response>) =>
        async (c: Context) => {
            const session = guard(c);
            if (session === undefined) return c.redirect(entry(), 302);

            // Reassigned when the credentials change: the page rendered below
            // has to carry a CSRF token bound to the *new* session, or the next
            // form post from it is rejected.
            let activeSession = session;

            const form = await c.req.parseBody();

            // Captured before `next(form)` yields (`buildAccountConfig` awaits
            // `hashPassword`), so a concurrent reload cannot make this newer
            // than the config the form below was built from.
            const expected = runtime.config;

            // Cards collapse by default, so the one you just submitted has to be
            // named or the page swallows the outcome of what you did. Absent on
            // an add, whose form carries no instance id; there is no card yet.
            const touched = str(form.instance) === '' ? undefined : str(form.instance);

            // What a refused add had typed in it, so the dialog comes back
            // filled rather than blank (#757). The credential is left out:
            // configPage does not echo secrets.
            const addDraft = opts.reopensAdd === true ? addDraftFrom(form) : undefined;

            const render = async (
                message: { kind: 'ok' | 'err'; text: string } | undefined,
                status: 200 | 400 | 403 | 409,
                extra: Partial<Parameters<typeof configPage>[0]> = {}
            ) => {
                c.header('cache-control', 'no-store');
                const tab = configTabForPost(c.req.path);
                return c.html(
                    configPage({
                        tab,
                        version,
                        config: runtime.config,
                        csrf: runtime.sessions.csrfFor(activeSession),
                        plaintextOnDisk: runtime.plaintextOnDisk,
                        ...endpoints(c),
                        ...(touched === undefined ? {} : { openInstance: touched }),
                        ...(opts.reopensAdd === true && status !== 200
                            ? { openAdd: true, ...(addDraft === undefined ? {} : { addPrefill: addDraft }) }
                            : {}),
                        ...(opts.oauthCard === true
                            ? {
                                  oauth: {
                                      ...(message === undefined ? {} : { message }),
                                      // A stale page's draft is what the 409 refused to apply.
                                      ...(status === 200 || status === 409 ? {} : { draft: oauthDraftFrom(form) })
                                  }
                              }
                            : message === undefined
                              ? {}
                              : opts.keyCard === true
                                ? { keyMessage: message }
                                : { message }),
                        ...extra
                    }),
                    status
                );
            };

            if (!runtime.sessions.csrfValid(session, str(form.csrf))) {
                logger.warn({ ...originOf(c) }, 'rejected config save with a bad CSRF token');
                return render({ kind: 'err', text: 'That form was stale. Reload the page and try again.' }, 403);
            }

            // Each card posts its whole form, so a save built on an older page
            // would quietly undo whatever changed since. No etag keeps the old
            // behaviour for a hand-built post.
            const etag = str(form.etag);
            if (etag !== '' && etag !== configEtag(expected)) {
                return render(
                    {
                        kind: 'err',
                        text: 'This page is out of date: the configuration changed after it loaded. Your edit was not saved. Review the page and make it again.'
                    },
                    409
                );
            }

            let updated: Config;
            let reveal: { name: string; token: string } | undefined;
            let revealKey: string | undefined;
            try {
                const result = await next(form, c);
                // Not an error: the removal is waiting for a second click.
                if ('ask' in result) return render(undefined, 200, { confirmingRemoval: result.ask });
                if ('askRevoke' in result) return render(undefined, 200, { confirmingRevoke: result.askRevoke });
                if ('askOAuthRemoval' in result) return render(undefined, 200, { oauth: { confirmingRemoval: true } });
                if ('askKeyRevoke' in result) return render(undefined, 200, { confirmingKeyRevoke: result.askKeyRevoke });
                if ('askNewSecret' in result) return render(undefined, 200, { confirmingNewSecret: true });
                if ('revealKey' in result) {
                    updated = result.config;
                    revealKey = result.revealKey;
                } else if ('reveal' in result) {
                    updated = result.config;
                    reveal = { name: result.revealName, token: result.reveal };
                } else {
                    updated = result;
                }
            } catch (err) {
                warnIfCredentialMove(c, err);
                return render({ kind: 'err', text: (err as Error).message }, 400);
            }

            try {
                // `expected` is the snapshot this page's form was built from,
                // so a service hand-added to config.yaml since then is a
                // refusal rather than a silent deletion under a "Saved" banner.
                await commitConfig(runtime, expected, updated);

                if (opts.endsSessions?.(form) === true) {
                    // Sessions signed with the old key must not outlive the
                    // credentials they were issued under. The editor gets a
                    // fresh one so changing your own password does not sign
                    // you out of the page you changed it on.
                    runtime.sessions.rotateKey();
                    activeSession = runtime.sessions.issue();
                    c.header('set-cookie', sessionCookie(activeSession, Math.floor(SESSION_TTL_MS / 1000), secureFor(c, runtime)));
                }
            } catch (err) {
                // The file is written atomically and validated first, so
                // reaching here means the config on disk is still the working
                // one.
                // commitConfig already warned about an unloadable hand edit.
                if (!(err instanceof ConfigUnloadableError)) logger.error({ err }, 'config save failed');
                return render({ kind: 'err', text: (err as Error).message }, 400);
            }

            logger.info({ ...originOf(c), what }, 'configuration saved from the config UI');
            return render(
                { kind: 'ok', text: `${what} Applied immediately; no restart needed.` },
                200,
                {
                    // The endpoint and the base URL come from `endpoints`
                    // above, on every render rather than only on this one.
                    ...(reveal === undefined ? {} : { revealed: reveal }),
                    ...(revealKey === undefined ? {} : { revealedKey: revealKey })
                }
            );
        };

    app.post(
        '/ui/config/add',
        configMutation('Added.', form => addCandidateFrom(runtime.config, form).candidate, { reopensAdd: true })
    );

    app.post(
        '/ui/config/save',
        configMutation('Saved.', form =>
            updateInstance(runtime.config, str(form.instance), instanceFieldsFrom(form, storedUrl(runtime.config, str(form.instance))))
        )
    );

    app.post(
        '/ui/config/remove',
        configMutation('Removed.', form => {
            const instance = str(form.instance);
            // Server-side rather than a `confirm()` call: with scripting
            // unavailable a JS confirmation would delete silently on the first
            // click, which is the failure a confirmation exists to prevent.
            if (str(form.confirm) !== 'yes') return { ask: instance };
            return removeInstance(runtime.config, instance);
        })
    );

    /**
     * The current password, countersigning a new one.
     *
     * On the same throttle and the same key as `/ui/login`, because it is the
     * same question asked from inside a session. Without it, someone holding a
     * stolen cookie could guess the password here at full speed while the front
     * door counted every attempt. Reserved before the hash for the reason the
     * sign-in reserves: a burst of concurrent posts all read a clear bucket
     * before any of them resolves `verifyPassword`.
     */
    const confirmCurrentPassword = async (c: Context, password: string): Promise<void> => {
        const key = throttleKey(c, runtime.config.auth.trusted_proxies ?? []);
        const waitMs = loginThrottle.blockedFor(key);
        if (waitMs > 0) {
            throw new ConfigEditError(
                `Too many failed attempts. Try again in ${Math.ceil(waitMs / 1000)}s. The password was not changed.`
            );
        }

        if (loginThrottle.recordFailure(key)) {
            const seconds = Math.ceil(loginThrottle.blockedFor(key) / 1000);
            logger.warn({ ...originOf(c), seconds }, 'throttled config UI password change');
        }

        const hash = runtime.config.auth.password_hash;
        if (hash === undefined || !(await verifyPassword(password, hash))) {
            logger.warn({ ...originOf(c) }, 'rejected a config UI password change: wrong current password');
            throw new ConfigEditError('The current password is wrong. The password was not changed.');
        }

        // Proving the password clears the bucket, exactly as signing in does.
        loginThrottle.recordSuccess(key);
    };

    // One route per card, matching one form per card. A single `/access` route
    // taking all three was what let the page grow a button that looked global.
    app.post(
        '/ui/config/account',
        configMutation(
            'Config UI sign-in saved.',
            async (form, c) => {
                if (str(form['auth.password']) !== '') {
                    await confirmCurrentPassword(c, str(form['auth.current_password']));
                }
                return buildAccountConfig(runtime.config, form);
            },
            {
                // Only when the password field was actually filled in: a username
                // edit is not a credential change.
                endsSessions: form => str(form['auth.password']) !== ''
            }
        )
    );

    app.post(
        '/ui/config/media-servers',
        configMutation('Primary media server saved.', form => buildMediaServerConfig(runtime.config, form))
    );

    app.post(
        '/ui/config/appearance',
        configMutation('Appearance saved.', form => buildAppearanceConfig(runtime.config, form))
    );

    app.post(
        '/ui/config/imdb',
        configMutation('IMDb dataset settings saved.', form => buildImdbConfig(runtime.config, form))
    );

    app.post(
        '/ui/config/webhooks',
        configMutation('Library event log settings saved.', form => {
            // A new password cuts off every connected service, so it asks like a removal does.
            if (str(form['webhooks.new_secret']) !== '' && str(form.confirm) !== 'yes') return { askNewSecret: true };
            return buildWebhooksConfig(runtime.config, form);
        })
    );

    app.post(
        '/ui/config/mcp',
        configMutation('MCP endpoint settings saved.', form => buildMcpConfig(runtime.config, form))
    );

    app.post(
        '/ui/config/tokens/add',
        configMutation('Token created.', form => {
            const tier = str(form['token.tier']);
            const expiry = str(form['token.expiry']);
            if (!['read', 'write', 'destructive'].includes(tier)) throw new ConfigEditError('Pick a tier.');
            if (!['30', '90', 'never'].includes(expiry)) throw new ConfigEditError('Pick an expiry.');
            const name = str(form['token.name']).trim();
            const { config, plaintext } = addToken(
                runtime.config,
                { name, tier: tier as TokenTier, expiry: expiry as ExpiryChoice },
                new Date()
            );
            return { config, reveal: plaintext, revealName: name };
        })
    );

    app.post(
        '/ui/config/tokens/revoke',
        configMutation('Token revoked.', form => {
            const name = str(form.token);
            if (str(form.confirm) !== 'yes') return { askRevoke: name };
            return revokeToken(runtime.config, name);
        })
    );

    app.post(
        '/ui/config/api-keys/add',
        configMutation(
            'Management API key created.',
            form => {
            const tier = str(form['api-key.tier']);
            if (tier !== 'read' && tier !== 'admin') throw new ConfigEditError('Pick a tier.');
            const name = str(form['api-key.name']).trim();
                const { config, plaintext } = addManagementKey(runtime.config, { name, tier }, new Date());
                return { config, revealKey: plaintext };
            },
            { keyCard: true }
        )
    );

    app.post(
        '/ui/config/api-keys/revoke',
        configMutation(
            'Management API key revoked.',
            form => {
                const name = str(form.key);
                if (str(form.confirm) !== 'yes') return { askKeyRevoke: name };
                return revokeManagementKey(runtime.config, name);
            },
            { keyCard: true }
        )
    );

    app.post(
        '/ui/config/oauth',
        configMutation('OAuth settings saved.', form => buildOAuthConfig(runtime.config, form), { oauthCard: true })
    );

    app.post(
        '/ui/config/oauth/remove',
        configMutation(
            'OAuth removed.',
            form => {
                if (str(form.confirm) !== 'yes') return { askOAuthRemoval: true };
                const { oauth: _dropped, ...auth } = runtime.config.auth;
                return { ...runtime.config, auth };
            },
            { oauthCard: true }
        )
    );

    /**
     * Fetches `jwks_uri` as typed and reports what the verifier would find
     * there. Like `/ui/config/test`, never saves.
     */
    app.post('/ui/config/oauth/test', async c => {
        const session = guard(c);
        if (session === undefined) return c.redirect(entry(), 302);
        c.header('cache-control', 'no-store');

        const form = await c.req.parseBody();
        const draft = oauthDraftFrom(form);

        const render = async (status: 200 | 400 | 403, oauth: NonNullable<Parameters<typeof configPage>[0]['oauth']>) =>
            c.html(
                configPage({
                    tab: 'access',
                    version,
                    config: runtime.config,
                    csrf: runtime.sessions.csrfFor(session),
                    plaintextOnDisk: runtime.plaintextOnDisk,
                    oauth: { draft, ...oauth }
                }),
                status
            );

        if (!runtime.sessions.csrfValid(session, str(form.csrf))) {
            logger.warn({ ...originOf(c) }, 'rejected an OAuth test with a bad CSRF token');
            return render(403, { message: { kind: 'err', text: 'That form was stale. Reload the page and try again.' } });
        }

        // Not `buildOAuthConfig`: its URL-token refusal is about saving, and
        // a test saves nothing.
        let jwksUri: string;
        try {
            jwksUri = parseOAuthDraft(form).jwks_uri;
        } catch (err) {
            return render(400, { message: { kind: 'err', text: (err as Error).message } });
        }

        if (isLoopbackHost(new URL(jwksUri).hostname)) {
            return render(400, {
                message: {
                    kind: 'err',
                    text: 'arr-mcp will not test a key set on this machine, because the answer would describe local ports. Saving it is still allowed.'
                }
            });
        }

        const probe = await probeJwks(jwksUri);
        // The outcome word only, never the issuer's own text.
        logger.info({ host: new URL(jwksUri).host, outcome: probe.outcome }, 'OAuth key set tested from the config UI');
        return render(200, {
            tested: probe,
            ...(probe.ok && runtime.config.auth.allow_token_in_url
                ? { testedNote: "Saving will be refused until 'Accept the token in the URL' is off." }
                : {})
        });
    });

    /**
     * Test one instance against the fields as they stand, not as they are
     * saved, replacing "save it and see if the dashboard goes green", which
     * writes a URL you already suspect is wrong and answers on another page.
     * The candidate is built exactly as a save would build it and thrown away.
     *
     * The add dialog posts here too, with no `instance`. That candidate comes
     * from `addInstance`, the same call Add makes, so a passing test is one Add
     * will accept, and it inherits Add's validation, so an unnamed second
     * radarr answers "name it" rather than a latency.
     *
     * Not a `configMutation`, despite the shape: that helper ends in
     * `saveConfig`.
     */
    app.post('/ui/config/test', async c => {
        const session = guard(c);
        if (session === undefined) return c.redirect(entry(), 302);
        c.header('cache-control', 'no-store');

        const form = await c.req.parseBody();
        const id = str(form.instance);
        const isAdd = id === '';

        // The dialog's Test is fetched, not posted, so the result lands in a
        // dialog that still holds what you typed, the key included. A
        // re-render refills everything but the key, which `configPage` never
        // writes into HTML. Unscripted falls through to that render.
        const wantsJson = c.req.header('accept')?.includes('application/json') === true;
        const draft = isAdd ? addDraftFrom(form) : undefined;

        const render = async (status: 200 | 400 | 403, extra: Partial<Parameters<typeof configPage>[0]>) =>
            c.html(
                configPage({
                    tab: 'services',
                    version,
                    config: runtime.config,
                    csrf: runtime.sessions.csrfFor(session),
                    plaintextOnDisk: runtime.plaintextOnDisk,
                    ...(isAdd ? { openAdd: true, ...(draft === undefined ? {} : { addPrefill: draft }) } : {}),
                    ...extra
                }),
                status
            );

        const fail = async (status: 400 | 403, text: string) =>
            wantsJson ? c.json({ ok: false, detail: text }, status) : render(status, { message: { kind: 'err', text } });

        if (!runtime.sessions.csrfValid(session, str(form.csrf))) {
            logger.warn({ ...originOf(c) }, 'rejected a connection test with a bad CSRF token');
            return fail(403, 'That form was stale. Reload the page and try again.');
        }

        try {
            const { candidate, target } = isAdd
                ? addCandidateFrom(runtime.config, form)
                : {
                      candidate: updateInstance(runtime.config, id, instanceFieldsFrom(form, storedUrl(runtime.config, id))),
                      target: id
                  };

            const adapter = buildAdapters(candidate).find(a => a.id === target);
            if (adapter === undefined) throw new Error(`${target} is not configured.`);

            const diagnosis = await adapter.testConnection();
            logger.info({ ...originOf(c), service: target, ok: diagnosis.ok }, 'connection tested from the config UI');

            if (wantsJson) {
                return c.json(
                    diagnosis.error === undefined
                        ? diagnosis
                        : {
                              ...diagnosis,
                              error: {
                                  ...diagnosis.error,
                                  detail: unfence(diagnosis.error.detail),
                                  ...(diagnosis.error.remedy === undefined ? {} : { remedy: unfence(diagnosis.error.remedy) })
                              }
                          },
                    200
                );
            }
            return render(200, isAdd ? { testedAdd: diagnosis } : { tested: { instance: target, diagnosis } });
        } catch (err) {
            // A config that will not even build, a URL that is not a URL, a
            // timeout that is not a number. testConnection never gets to run,
            // so the message is the validation one, which names the field.
            warnIfCredentialMove(c, err);
            if (!wantsJson && !isAdd) {
                return render(400, { message: { kind: 'err', text: (err as Error).message }, openInstance: id });
            }
            return fail(400, (err as Error).message);
        }
    });
}

/** What a config mutation decided: a config to save, a second click to ask
 *  for, or a new token whose plaintext is shown once after the save. */
type MutationResult =
    | Config
    | { ask: string }
    | { askRevoke: string }
    | { askOAuthRemoval: true }
    | { config: Config; reveal: string; revealName: string }
    | { config: Config; revealKey: string }
    | { askKeyRevoke: string }
    | { askNewSecret: true };

const CACHE = { 'cache-control': 'public, max-age=3600' };
const NO_STORE = { 'cache-control': 'no-store' };

const discoveryOpts = (run: RunState | undefined): { discovery?: RunState } => (run === undefined ? {} : { discovery: run });

/**
 * The Add link's type and address, or nothing. Only a type the add dialog
 * offers, at an address the current scan found, is honoured; the rest of the
 * page renders as if the link had not been followed. No credential is ever
 * prefilled.
 */
function addPrefillFrom(
    type: string | undefined,
    url: string | undefined,
    config: Config,
    run: RunState | undefined
): { type: ServiceId; url: string } | undefined {
    const id = ServiceIdSchema.safeParse(type);
    if (!id.success || url === undefined || !offerableTypes(config).includes(id.data)) return undefined;
    // Matches a found row on purpose, not DNS: a name with a private and a public address would pass a lookup, and the saved name is not pinned.
    const found = run?.rows.some(r => r.type === id.data && (r.url === url || r.alsoAt === url)) === true;
    return found ? { type: id.data, url } : undefined;
}

/**
 * The add dialog's own fields, back out of the form that was refused.
 *
 * Only the ones the page is willing to render: the API key and the password are
 * read by `instanceFieldsFrom` and never echoed, so a refused add still costs
 * retyping the credential and nothing else.
 */
function addDraftFrom(form: Record<string, unknown>): AddDraft | undefined {
    const type = ServiceIdSchema.safeParse(str(form.type));
    if (!type.success) return undefined;

    const keep = (value: unknown): string | undefined => (str(value).trim() === '' ? undefined : str(value).trim());
    return {
        type: type.data,
        ...(keep(form.url) === undefined ? {} : { url: keep(form.url) }),
        ...(keep(form.name) === undefined ? {} : { name: keep(form.name) }),
        ...(keep(form.rename_existing_to) === undefined ? {} : { renameExistingTo: keep(form.rename_existing_to) }),
        ...(keep(form.username) === undefined ? {} : { username: keep(form.username) })
    };
}

const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const on = (value: unknown): boolean => value === 'on' || value === 'true';
/**
 * Who connected, for a log line: the peer address, plus what they claimed.
 *
 * `ip` used to be `X-Forwarded-For` alone, which recorded a literal "unknown"
 * for every request on a direct LAN deployment: no proxy sets the header, and
 * that is the common install. A refused sign-in or a refused `/mcp` call named
 * nobody, which is the one thing those lines exist to do.
 *
 * The peer address is the socket fact and cannot be forged; the header is
 * caller-supplied and can. So the header is recorded *beside* the peer under
 * its own name rather than in place of it: behind a real proxy both are
 * wanted anyway, and a client inventing a header can no longer overwrite the
 * only identifying field on the line.
 */
export const originOf = (c: Context): { ip: string; forwardedFor?: string } => {
    const claimed = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
    return {
        ip: peerAddress(c),
        ...(claimed === undefined || claimed === '' ? {} : { forwardedFor: claimed })
    };
};

const secureFor = (c: Context, runtime: Runtime): boolean =>
    requestIsHttps(c.req.url, forwardedProtoOf(c, runtime.config.auth.trusted_proxies ?? []));

/**
 * What the sign-in throttle counts a request against: the socket peer, which
 * cannot be forged. `X-Forwarded-For` counts only when that peer is listed in
 * `auth.trusted_proxies`, so each client behind the proxy gets its own bucket.
 *
 * Any other peer's header is ignored. Honouring it let a client rotate the
 * header to reset its counter, and sharing one bucket among every request that
 * carried one let a direct client join that bucket and hold it blocked against
 * everyone signing in through the proxy.
 */
export const throttleKey = (c: Context, trusted: readonly string[] = []): string =>
    `peer:${clientAddress(peerAddress(c), c.req.header('x-forwarded-for'), trusted, c.req.header('forwarded'))}`;

export const warnIfCredentialMove = (c: Context, err: unknown): void => {
    if (err instanceof CredentialWouldMoveError) {
        logger.warn({ ...originOf(c), ...managementKeyField(c), target: err.target }, 'refused to send a stored credential to a new host');
    }
};

function sessionOf(c: Context, runtime: Runtime): string | undefined {
    const token = readCookie(c.req.header('cookie'), SESSION_COOKIE);
    return runtime.sessions.verify(token).valid ? token : undefined;
}

/**
 * Which of the three streams was asked for, as a query.
 *
 * The service filter goes through `ServiceIdSchema`, so an unknown value
 * becomes "no filter" rather than reaching the store. "By service" with none
 * chosen defaults to the first that has actually logged, so the tab is never a
 * blank page with a dropdown.
 */
function logQuery(
    c: Context,
    logs: LogStore
): { stream: LogStreamKey; minLevel: number; service: string | undefined } {
    const requested = c.req.query('stream') ?? 'all';
    const stream = LOG_STREAMS.find(s => s.key === requested) ?? LOG_STREAMS[0];

    // Validated against what has actually been logged, not against the
    // eight-name service enum. The column holds instance ids (`radarr/4k`) and
    // source ids (`jellyfin:seasons`), and `services()` builds the dropdown
    // from those same values, so parsing the choice as a bare ServiceId threw
    // away every selection the dropdown offered on a multi-instance install,
    // returned every line from every service, and looked like "nothing logged".
    const known = logs.services();
    const requestedService = c.req.query('service');
    let service = requestedService !== undefined && known.includes(requestedService) ? requestedService : undefined;

    if (stream.key === 'service' && service === undefined) service = known[0];
    // Only the by-service stream filters by service; picking one and then
    // switching to Problems must not silently keep filtering.
    if (stream.key !== 'service') service = undefined;

    return { stream: stream.key, minLevel: stream.minLevel, service };
}

/**
 * The instance fields a card's form carries, under bare names: each card is
 * its own form, and an id containing a `/` has no sensible prefix anyway.
 *
 * A blank credential means "unchanged", never "clear". The page never renders a
 * secret back, so blank is what an untouched field always looks like; clearing
 * is expressed by removing the instance, which is confirmed.
 */
const storedUrl = (config: Config, id: string): string | undefined =>
    (listInstances(config).find(i => i.id === id)?.config as { url?: string } | undefined)?.url;

/**
 * The page shows a URL without its `user:pass@`, so getting that URL back
 * means unchanged, not "drop the credentials". The API does the same.
 */
function instanceFieldsFrom(form: Record<string, unknown>, stored?: string): InstanceFields {
    const timeout = Number(str(form.timeout_ms));
    const url = str(form.url).trim();

    return {
        url: stored !== undefined && sameUrl(url, stored) ? '' : url,
        api_key: str(form.api_key).trim(),
        username: str(form.username).trim(),
        password: str(form.password),
        default_user: str(form.default_user).trim(),
        allow_other_users: on(form.allow_other_users),
        ...(Number.isFinite(timeout) && timeout > 0 ? { timeout_ms: Math.trunc(timeout) } : {}),
        safe_write: on(form.safe_write),
        destructive: on(form.destructive),
        allow_metadata_repair: on(form.allow_metadata_repair),
        public_url: str(form.public_url).trim()
    };
}

/**
 * What the add dialog describes: the config it would produce, and the id the
 * new instance would take.
 *
 * Shared by `/ui/config/add` and the dialog's Test so the two cannot drift.
 * A Test that builds its candidate any other way is a Test that can pass
 * against something Add would then refuse.
 */
function addCandidateFrom(
    config: Config,
    form: Record<string, unknown>
): { candidate: Config; target: string } {
    const type = ServiceIdSchema.parse(str(form.type));
    const name = str(form.name).trim();
    const renameExistingTo = str(form.rename_existing_to).trim();

    return addCandidate(config, {
        type,
        name: name === '' ? undefined : name,
        renameExistingTo: renameExistingTo === '' ? undefined : renameExistingTo,
        fields: instanceFieldsFrom(form)
    });
}

/**
 * The three cards below the services, one builder each.
 *
 * They were a single `buildAuthConfig` behind a single button, which is what
 * made the page have two save models at once: every service card saved
 * itself, and then one button at the bottom of the page saved three unrelated
 * things together while looking, by position, like it saved everything.
 *
 * Splitting them makes the rule uniform: **the card you edited is the card you
 * save.** It also creates the one hazard worth naming, which is why each of
 * these carries forward every field it does not own rather than rebuilding the
 * config from its own form. A form that never contained `auth.allowed_hosts`
 * submits nothing for it, and "nothing" is indistinguishable from "the user
 * cleared the box" unless the builder knows which fields are its business.
 * `test/configUi.test.ts` holds one test per way of getting that wrong.
 */

/**
 * The Config UI's own credentials. Owns `username` and `password_hash`.
 *
 * A new password is countersigned with the current one before this runs, in
 * `confirmCurrentPassword`, which lives in the route because the check belongs
 * on the sign-in throttle.
 */
async function buildAccountConfig(current: Config, form: Record<string, unknown>): Promise<Config> {
    const username = str(form['auth.username']).trim();
    const password = str(form['auth.password']);

    // Refused rather than carried forward as `undefined`. Since `password_hash`
    // became optional this assignment type-checks either way, so nothing but
    // this guard stops a blank password field on a config save from writing a
    // config with no hash, silently un-claiming a live instance and handing it
    // to whoever loads /ui/setup next.
    const carriedHash = password === '' ? current.auth.password_hash : await hashPassword(password);
    if (carriedHash === undefined) {
        throw new Error('This instance has no password set yet. Reload the page and set one up.');
    }

    return {
        ...current,
        auth: {
            ...current.auth,
            username: username === '' ? current.auth.username : username,
            password_hash: carriedHash
        }
    };
}

/**
 * The IMDb dataset. Owns `metadata` and nothing else.
 *
 * Its checkbox is authoritative because an unchecked box submits nothing, and
 * this is the only form that carries it, so absent genuinely means off here,
 * where on any other card it would mean "not mine to touch".
 */
function buildImdbConfig(current: Config, form: Record<string, unknown>): Config {
    return setImdb(current, on(form['metadata.imdb']));
}

/**
 * The library event log. Owns `webhooks` and nothing else.
 *
 * Turning it off keeps the secret, so turning it back on does not mean pasting a
 * new one into every service. Off on an instance that never used it writes
 * nothing, the same rule the IMDb card follows.
 */
function buildWebhooksConfig(current: Config, form: Record<string, unknown>): Config {
    const { webhooks: existing, ...rest } = current;
    const enabled = on(form['webhooks.enabled']);
    if (!enabled && existing === undefined) return rest;

    const retention = Number(str(form['webhooks.retention_days']));
    if (!Number.isInteger(retention) || retention < 1 || retention > 3650) {
        throw new Error('Keep events for must be a whole number of days, from 1 to 3650.');
    }

    const replace = str(form['webhooks.new_secret']) !== '';
    const secret =
        replace || (enabled && existing?.secret === undefined) ? randomBytes(32).toString('base64url') : existing?.secret;

    return { ...rest, webhooks: { enabled, retention_days: retention, ...(secret === undefined ? {} : { secret }) } };
}

/**
 * The theme. Owns `ui` and nothing else.
 *
 * `system` drops the block rather than writing `theme: system`, so choosing the
 * default leaves the file as clean as it was, the same rule the IMDb card
 * follows. An unparseable value falls back to `system` instead of being written
 * through: this comes from a form, and the schema would refuse the file on the
 * next load, which turns a bad select into a server that will not start.
 */
export function buildAppearanceConfig(current: Config, form: Record<string, unknown>): Config {
    const { ui: _dropped, ...rest } = current;
    const parsed = ThemeSchema.safeParse(str(form['ui.theme']));
    const theme = parsed.success ? parsed.data : 'system';

    return { ...rest, ...(theme === 'system' ? {} : { ui: { theme } }) };
}

/** The primary media server. Owns `primary_media_server` and nothing else. */
export function buildMediaServerConfig(current: Config, form: Record<string, unknown>): Config {
    return setPrimaryMediaServer(current, str(form.primary_media_server));
}

function oauthDraftFrom(form: Record<string, unknown>): OAuthDraft {
    const f = (name: string) => str(form[`auth.oauth.${name}`]).trim();
    return {
        issuer: f('issuer'),
        audience: f('audience'),
        jwks_uri: f('jwks_uri'),
        read: f('scopes.read'),
        write: f('scopes.write'),
        destructive: f('scopes.destructive')
    };
}

const OAUTH_LABELS: Record<string, string> = {
    issuer: 'Issuer',
    audience: 'Audience',
    jwks_uri: 'JWKS URI',
    'scopes.read': 'Read scope',
    'scopes.write': 'Write scope',
    'scopes.destructive': 'Destructive scope',
    scopes: 'Scopes'
};

/**
 * The OAuth card's fields as an `auth.oauth` block, shared by Save and Test.
 *
 * Validated against the block's own schema so a refusal names the field in a
 * sentence, rather than arriving as `saveConfig`'s whole-config dump.
 */
function parseOAuthDraft(form: Record<string, unknown>): OAuthConfig {
    const d = oauthDraftFrom(form);
    const parsed = OAuthSchema.safeParse({
        issuer: d.issuer,
        audience: d.audience,
        jwks_uri: d.jwks_uri,
        scopes: { read: d.read, write: d.write, destructive: d.destructive }
    });
    if (!parsed.success) {
        const lines = parsed.error.issues.map(issue => {
            const label = OAUTH_LABELS[issue.path.join('.')] ?? 'OAuth';
            return issue.code === 'too_small' ? `${label} is required.` : `${label}: ${issue.message}.`;
        });
        throw new Error([...new Set(lines)].join('\n'));
    }
    return parsed.data;
}

/** The OAuth card. Owns `auth.oauth` and nothing else. */
function buildOAuthConfig(current: Config, form: Record<string, unknown>): Config {
    if (current.auth.allow_token_in_url) {
        throw new Error(
            "Turn off 'Accept the token in the URL' on the Host and proxy card first. A JWT in the URL reaches every proxy log."
        );
    }
    return { ...current, auth: { ...current.auth, oauth: parseOAuthDraft(form) } };
}

/** The MCP endpoint. Owns `allowed_hosts`, `allow_token_in_url` and `trusted_proxies`. */
export function buildMcpConfig(current: Config, form: Record<string, unknown>): Config {
    return setMcpEndpoint(current, {
        allowedHosts: str(form['auth.allowed_hosts']).split(','),
        allowTokenInUrl: on(form['auth.allow_token_in_url']),
        trustedProxies: str(form['auth.trusted_proxies']).split(',')
    });
}
