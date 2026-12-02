import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { BEARER_CALLER, type WriteAudit } from '../core/audit.ts';
import { CONFIRM_REASON, type ConfirmTokens, type WriteIntent } from '../core/confirm.ts';
import { ServiceError } from '../core/errors.ts';
import { nextStepLine, type NextStep } from '../core/nextStep.ts';
import { checkPermission, type PermissionSource, type WriteTier } from '../core/permissions.ts';
import { toolInput } from '../core/shape.ts';
import { logger } from '../core/logger.ts';
import { scrubUrls, shownValue } from '../core/pastedUrl.ts';
import type { CrossCheckProfile, CrossCheckSubject, CrossChecker } from './crossChecks.ts';
import type { LibraryLoader } from './library.ts';
import { resolveTarget, type ServiceTarget } from './serviceTarget.ts';
import type { ServiceId } from '../config/schema.ts';
import { runWithWriteGuardScope } from '../services/arrCommandGuard.ts';
import type { ServiceAdapter } from '../services/types.ts';

/**
 * The four properties every write must have (permission tier, `dry_run`, an
 * audit record, per-call confirmation) are this function, not four things each
 * tool remembers. A tool supplies only what is specific to it: `plan`, which
 * describes an effect without touching anything, and `apply`, reached only once
 * all four gates pass.
 *
 * That split is the design. A tool physically cannot mutate during preview,
 * because preview only calls `plan`; the mutating code sits in a callback the
 * harness declines to invoke. So reviewing a write tool means reading its
 * `plan`/`apply` pair, not auditing whether it checked permissions.
 */

/** What `plan` resolved the request into: a concrete target and a description
 *  of the effect, in the model's words rather than the service's. */
export type WritePlan<Bound extends Record<string, unknown> = Record<string, unknown>> = {
    /** The resolved id the write will act on. The confirmation token binds to
     *  this, so a token cannot survive re-resolving a title to a different film. */
    target: string;
    /** One sentence, safe to show a human: "Delete Alien (1979) from radarr/4k, leaving its files on disk." */
    summary: string;
    /** Itemised consequences, most severe first. Empty is legitimate for a
     *  no-op; see the `noop` field. */
    effects: string[];
    /** Effect-bearing arguments, folded into the token binding. Anything that
     *  changes what `apply` does belongs here or the token would not commit to it. */
    args?: Bound;
    /**
     * Set when the plan resolved successfully but there is nothing to do; the
     * film is already monitored, the request is already approved. The harness
     * short-circuits: no token, no confirmation, no write, and the audit
     * records it as a dry run. A confirmation prompt for a no-op trains a
     * model to confirm reflexively.
     */
    noop?: boolean;
    /**
     * On a no-op that only lists (`remove_queue_item` with `orphaned: true`):
     * the calls to make for what it lists. The text then carries the effects
     * and these, since the listing is the answer.
     */
    next?: NextStep[];
    /**
     * Optional upward-only tier escalation when fetched state makes a `safe`
     * write irreversible (for example renaming a legacy tag outside
     * `^[a-z0-9-]+$`). The harness re-checks permissions, binds the escalated
     * tier into the token and audit record, and keeps `dry_run` ungated. Never
     * downgrades a `destructive` write.
     */
    tier?: WriteTier;
    /**
     * The title this write touches, for the cross-checks. Only read when the
     * tool sets `crossCheck`, so a plan can always fill it in. A function is
     * for a subject that costs an upstream read to name: the harness calls it
     * only when it asks for advice, so a confirm never pays for it.
     */
    subject?: CrossCheckSubject | (() => Promise<CrossCheckSubject>);
};

/** For a tool whose `apply` returns the sentence to show: use it as the applied text. */
export const outcomeText = (outcome: unknown): string | undefined => (typeof outcome === 'string' ? outcome : undefined);

/**
 * Which service's permissions govern a call: either worked out from the
 * arguments, or the adapter a `target` resolves them to, which `plan` and
 * `apply` then receive rather than looking it up again.
 */
type Routing<Schema extends z.ZodObject, Adapter> =
    | {
          /**
           * A fixed id for a single-service tool, or a function of the
           * arguments for one that spans several.
           *
           * It must be derived from the arguments and nothing else. Resolving it from
           * the *plan* would let a tool that had already done a read decide its own
           * permission scope, and a fixed id on a multi-service tool is worse still:
           * it would check Sonarr writes against Radarr's `permissions` block, so
           * enabling one service would quietly enable the other.
           */
          service: string | ((args: z.infer<Schema>) => string);
          /**
           * Optional concurrency-lane key (such as an adapter's normalized
           * backend URL) when two instance ids may point at the same server.
           * Permissions, tokens and audit rows stay keyed by `service`.
           */
          laneKey?: (args: z.infer<Schema>) => string;
          target?: never;
      }
    | {
          /**
           * The instance the `service` and `instance` arguments name, refused unless
           * it can do this write. Its id is the permission key, not the bare type:
           * checking `radarr` against a config that only grants `radarr/hd` would
           * deny a permitted write, or worse, the reverse.
           */
          target: { adapters: readonly ServiceAdapter[]; to: ServiceTarget<Adapter & ServiceAdapter> };
          service?: never;
      };

const LANE_ENTERED: unique symbol = Symbol('laneEntered');

/** Opaque proof that `prepareConfirm` entered the instance's write lane via `enter`. */
export type LaneEntered = { readonly [LANE_ENTERED]: ToolReply | (() => Promise<ToolReply>) };

type InLaneGuardVerdict =
    | { ok: true; release?: () => void }
    | { ok: false; retry: true }
    | { ok: false; error: Error };

/** Context handed to `prepareConfirm` before a confirmed write enters its instance's lane. */
export type PrepareConfirmContext<Prepared> = {
    /** The request's cancellation signal, when the transport provides one. */
    signal: AbortSignal | undefined;
    /**
     * Enters the instance's write lane, runs `plan` with `prepared`, checks the
     * token and runs `apply`. With a non-blocking `guard`, that check runs
     * inside the lane before `plan`: `{ ok: false, retry: true }` releases the
     * lane without spending the token so `prepareConfirm` can re-prepare and
     * call `enter` again, while `{ ok: true, release }` holds the guard across
     * `plan`, token check and `apply` and releases it before `afterWrite`.
     */
    enter: {
        (prepared: Prepared): Promise<LaneEntered>;
        (prepared: Prepared, guard: () => InLaneGuardVerdict): Promise<LaneEntered | undefined>;
    };
    /** Builds the standard unspent-token refusal and logs it as denied, for cancellation or wait timeouts before `enter`. */
    unspent: (detail: string, when?: string) => Error;
    /** Monotonic counter bumped whenever any confirmed write on this backend lane runs `apply`. */
    writeGeneration: () => number;
};

/** Internal marker so `handle` does not log a second `denied` row for an unspent refusal. */
class UnspentError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'Error';
    }
}

type WriteToolSpec<
    Schema extends z.ZodObject,
    Adapter = undefined,
    Bound extends Record<string, unknown> = Record<string, unknown>,
    Prepared = unknown
> = Routing<Schema, Adapter> & {
    name: string;
    /** What a client shows a person in place of `delete_episode_files`. */
    title: string;
    description: string;
    /** Tool-specific arguments. `dry_run` and `confirm` are added here, so no
     *  write tool can accidentally omit or redefine them. */
    inputSchema: Schema;
    /** The adapter-level verb, e.g. `delete_movie`; one tool may reach several. */
    operation: string;
    /**
     * Fixed for most tools. A function for one whose actions differ in kind
     * (`blocklist_media` adds or removes), derived from the arguments for
     * the same reason `service` is. Such a tool is advertised as destructive,
     * since it can be.
     */
    tier: WriteTier | ((args: z.infer<Schema>) => WriteTier);
    /**
     * Optional pre-lane phase for a confirmed write whose slow read-only
     * preparation (such as `grab_release`'s indexer search) should not hold
     * the instance's write lane (#32). Must be read-only and must call `enter`
     * with the prepared value to verify the token and apply inside the lane.
     */
    prepareConfirm?(
        args: z.infer<Schema>,
        adapter: Adapter & ServiceAdapter,
        ctx: PrepareConfirmContext<Prepared>
    ): Promise<LaneEntered>;
    /** `adapter` is the one `target` resolved; a tool routed by `service` has none. */
    plan(args: z.infer<Schema>, adapter: Adapter & ServiceAdapter, prepared?: Prepared): Promise<WritePlan<Bound>>;
    /**
     * The calls that change something. Where it returns is where the write
     * ends: a confirmed write holds its instance's lane until then and no
     * longer, so anything that only waits on what was sent belongs in
     * `afterWrite`, not here.
     */
    apply(plan: WritePlan<Bound>, args: z.infer<Schema>, adapter: Adapter & ServiceAdapter): Promise<unknown>;
    /**
     * What a write does once its last change has been made, such as watching
     * a recheck. It receives what `apply` returned, and its result is the
     * outcome that `applied`, `landed`, `followUps` and the reply read.
     *
     * Run after the harness has released the instance, so a confirmation sent
     * to it meanwhile waits for the write, not for minutes of polling (#12).
     * It must only wait and read: a call that changes something goes through
     * `then.write`, which runs it in the instance's lane again. Where a wait
     * leaves queued work or an unsettled refresh that another write to the
     * same item could overtake or repeat (an *arr `RenameFiles` or `RetagFiles`
     * command in #30, or a media-server `fix_metadata` read-back in #32), the
     * tool registers its own per-item guard before `apply` returns so
     * conflicting plans refuse while unrelated writes proceed. A wait where
     * the whole instance is single-job (`sync_database` on Profilarr) or
     * holds a server-wide setting (a rotated rename's first pass) stays in
     * `apply`. The library cache is dropped when `apply` returns and again
     * when this ends; the audit row is settled once it returns, so a throw
     * here records the write as failed, as a throw from `apply` does.
     */
    afterWrite?(sent: unknown, then: AfterWrite): Promise<unknown>;
    /**
     * Optional override for the sentence shown after a successful apply.
     * Most tools need none; `plan.summary` describes the effect and the
     * effect happened, so `Applied. ${plan.summary}` is always true. A tool
     * whose apply can turn out to have done nothing (a sync that found
     * nothing to pull) supplies this to say so; returning `undefined` falls
     * back to the default sentence. A sentence returned here is also the
     * applied result's `summary`.
     */
    applied?(outcome: unknown, plan: WritePlan<Bound>): string | undefined;
    /** False when apply found its change already made (a torrent the client
     *  already had): the result then reads `applied: false` and `noop: true`. */
    landed?(outcome: unknown): boolean;
    /**
     * Calls worth offering now that the write has landed, as data for a client
     * to put to the person. Never run here. Called after the write only: a
     * throw is logged and the write is still reported, since it already happened.
     */
    followUps?(outcome: unknown, args: z.infer<Schema>, plan: WritePlan<Bound>): NextStep[];
    /**
     * Which questions to ask the rest of the stack when this write is
     * previewed. Run by the harness, not by `plan`: `plan` runs again on the
     * confirm call, and reads there would make an apply slow or fail on a
     * service that is down. Previews only, so the invariant above holds: the
     * preview path cannot mutate, and a valid token applies whatever the
     * warnings say now.
     */
    crossCheck?: CrossCheckProfile;
};

/** One non-dry-run no-op accepted on an instance while a `then.write` ran. */
export type AcceptedNoop = {
    readonly tool: string;
    readonly target: string;
    readonly args: Readonly<Record<string, unknown>>;
};

/** What `afterWrite` is handed besides what `apply` returned. */
export type AfterWrite = {
    /**
     * Runs `call`, which changes something, in the instance's lane, as `apply`
     * ran: once every confirmed write queued ahead of it has finished, and
     * drops the library cache before handing the lane on. `call` is told
     * whether another confirmation to the instance was accepted since this
     * one (`overtaken`), so a change that only made sense against the state
     * then (starting what a recheck found whole) can stand down rather than
     * undo a later request. A call that found nothing to do counts, confirmed
     * or not (only a dry run does not), since a pause of a torrent already
     * stopped is still a request to leave it so, and without a confirmation is
     * how it usually arrives; one whose token was refused, or whose plan
     * failed, does not. `overtaken` reads the count as it is when called: a
     * call without a token never waits for the lane, so one can be answered
     * while `call` is reading, and is seen by asking again just before the
     * change. `acceptedNoops` returns the non-dry-run no-ops accepted on this
     * instance since `call` began; passing `{ seal: true }` (or
     * `{ seal: { started } }` for items left started or unconfirmed) also
     * advances the instance's write generation synchronously, so any concurrent
     * no-op plan that finishes afterwards re-plans against the post-write state
     * and cannot answer as a stale pause no-op (#36).
     * `cancelled` reads the request's signal as it is when called, for a check
     * just before the change. Throws without running `call` when the instance
     * is still busy after the same 30 seconds a confirmation waits, or when the
     * request is cancelled first.
     */
    write: <T>(
        call: (since: {
            overtaken: () => boolean;
            cancelled: () => boolean;
            acceptedNoops: (opts?: { seal?: boolean | { started?: readonly string[] } }) => readonly AcceptedNoop[];
        }) => Promise<T>
    ) => Promise<T>;
};

export type WriteContext = {
    permissions: PermissionSource;
    confirm: ConfirmTokens;
    audit: WriteAudit;
    /** Invalidated after a successful write. */
    library: LibraryLoader;
    /**
     * Which credential this request arrived on, for the audit row.
     *
     * Every `/mcp` request sets it, in `cappedTools` (`app.ts`). The
     * `BEARER_CALLER` fallback only serves contexts built outside `/mcp`.
     */
    caller?: string;
    /** Absent in a context built without one; a tool that sets `crossCheck` then previews as it always did. */
    crossChecks?: CrossChecker;
};

const DryRunSchema = z
    .boolean()
    .default(false)
    .describe('Preview only, no token issued: for "what if" questions, not the first step of a change.');

const ConfirmSchema = z
    .string()
    .optional()
    .describe('The token from this tool\'s preview; pass it back to apply.');

/**
 * What every write answers with, declared for the same reason the read
 * envelope is (#103): a client that gates `structuredContent` on a declared
 * schema shows the caller nothing without one.
 *
 * It matters more here than on a read. `applied` is the difference between "I
 * deleted it" and "I would delete it, confirm first", and a model that cannot
 * see the structured half has to infer which happened from a sentence. Getting
 * that wrong in the reassuring direction (reporting a preview as done) is the
 * failure the whole confirm handshake exists to prevent.
 *
 * Loose, like the read envelope: a validation failure here would fail the call
 * *after* the write had already landed, reporting a completed deletion as an
 * error.
 *
 * Only the fields every write result carries are declared. This schema goes
 * to the client with each of the twenty-odd write tools on every session, and
 * the conditional ones (`confirm_token`, `warnings`, `next_steps`, ...) still
 * arrive in `structuredContent`, which a loose object lets through; the text
 * says the same, and `WriteToolResult` below documents them.
 */
const WriteOutputSchema = z.looseObject({
    applied: z.boolean().describe('Whether the change actually happened. False on every preview, refusal and no-op.'),
    dry_run: z.boolean(),
    tool: z.string(),
    service: z.string(),
    operation: z.string(),
    tier: z.enum(['safe', 'destructive']),
    target: z.string(),
    summary: z.string(),
    effects: z.array(z.string()),
    noop: z.boolean(),
    permission: z.looseObject({ allowed: z.boolean() })
});

export type WriteToolResult = {
    applied: boolean;
    dry_run: boolean;
    tool: string;
    service: string;
    operation: string;
    tier: WriteTier;
    target: string;
    summary: string;
    effects: string[];
    noop: boolean;
    permission: { allowed: boolean; reason?: string; remedy?: string };
    /** On a preview awaiting confirmation: single-use, expiring, bound to this operation and its arguments. */
    confirm_token?: string;
    /** Why a presented token was rejected. Present only when one was presented. */
    confirm_error?: string;
    /** Whatever `apply` returned, on a real write. */
    result?: unknown;
    /** The audit row this call wrote. Absent on a dry run above the token's tier. */
    audit_id?: number;
    /** Other services' findings, on a preview. Omitted when there are none. */
    warnings?: string[];
    /** Services the cross-checks could not read. Omitted when there are none. */
    unchecked?: string[];
    /** Calls worth offering after an applied write. Omitted when there are none. */
    next_steps?: NextStep[];
};

/** What a write tool call answers with. */
type ToolReply = { content: { type: 'text'; text: string }[]; structuredContent: WriteToolResult };

/** Every string in a value scrubbed, through plain objects and arrays. */
function scrubbedDeep(value: unknown): unknown {
    if (typeof value === 'string') return scrubUrls(value);
    if (Array.isArray(value)) return value.map(scrubbedDeep);
    if (typeof value !== 'object' || value === null) return value;
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, scrubbedDeep(inner)]));
}

/**
 * A reply with every URL the caller reads cut down (#6), applied across dry
 * runs, previews, rejected tokens, no-ops and confirmed writes that ran. A
 * preview or rejected token can repeat an attacker-controlled title or pasted
 * value, and a write that ran can report an upstream error beside what it did,
 * under whatever name its tool gives it, so every string in `result` is
 * scrubbed. The target is cut down the same way in every reply so a receipt
 * still names what its preview named; a tool whose target is a
 * credential-bearing URL names it by a digest instead, as add_torrent, add_nzb
 * and grab_release do, so two of them stay apart. Next steps are not passed
 * through here, being calls to make.
 */
const scrubbedReply = ({ content, structuredContent: result }: ToolReply): ToolReply => ({
    content: content.map(part => ({ ...part, text: scrubUrls(part.text) })),
    structuredContent: {
        ...result,
        target: scrubUrls(result.target),
        summary: scrubUrls(result.summary),
        effects: result.effects.map(scrubUrls),
        ...(result.warnings === undefined ? {} : { warnings: result.warnings.map(scrubUrls) }),
        ...('result' in result ? { result: scrubbedDeep(result.result) } : {})
    }
});

const TARGET_KEYS = [
    'id',
    'item_id',
    'download_id',
    'external_id',
    'media_id',
    'library',
    'title',
    'definition',
    'query',
    'database'
] as const;

/** The identifying argument as the caller gave it, for a refusal that never resolved the plan. */
export function rawTarget(args: Record<string, unknown>): string {
    for (const key of TARGET_KEYS) {
        const value = args[key];
        // A tracker URL or magnet pasted by mistake would carry its passkey into the audit log.
        if (typeof value === 'string') return shownValue(value);
        if (typeof value === 'number') return String(value);
    }
    return '';
}

/**
 * A write tool's full input, built once per tool schema and reused by every
 * request's server (#573). Keyed on the spec's own schema, which is a module
 * constant (or, for the media-server tools, shared per server pair).
 */
const writeInputs = new WeakMap<z.ZodObject, z.ZodObject>();
function writeInput(schema: z.ZodObject): z.ZodObject {
    let full = writeInputs.get(schema);
    if (full === undefined) {
        // Rebuilt through `toolInput` rather than extended; see the note where it is registered.
        full = toolInput({ ...schema.shape, dry_run: DryRunSchema, confirm: ConfirmSchema });
        writeInputs.set(schema, full);
    }
    return full;
}

/**
 * How long a confirmed write waits for its instance. A write that only reads
 * after its last change does so outside the lane (`afterWrite`), and slow
 * release re-searches run before entering it (`prepareConfirm`), but some
 * writes still take minutes inside it (an *arr `ManualImport` or rotated-rename
 * first pass, a Jellyfin identify, a Profilarr sync), and a client stops
 * waiting long before that, so a write queued behind one is refused rather than
 * landing after its caller was told it failed.
 */
const LANE_WAIT_MS = 30_000;

/** The confirmed writes waiting for an instance, oldest first. Present only while one runs. */
type Lane = { waiting: Set<() => void> };

/**
 * One lane per instance id, shared by every request's server: a confirmed
 * write runs its plan, its token check and its apply in that lane, so two
 * confirmations racing on one instance cannot interleave their writes and
 * leave a mix of both (#7). Previews and dry runs only read, so they never
 * wait, and neither does an `afterWrite` until it has a change to make
 * through `then.write`, which queues in the same lane.
 */
const writeLanes = new Map<string, Lane>();

/**
 * How many confirmations each instance has accepted, counted in its lane: a
 * valid token about to apply, or one whose plan found nothing to do. A call
 * without a token whose plan found nothing to do counts as well, where its
 * plan ends, since it never waits for the lane: it answers "no confirmation is
 * needed", so it is the whole request (#33). A dry run never counts. An
 * `afterWrite` compares it to the count its own confirmation took, to learn
 * whether another came in between. A `then.write` is not counted, being part
 * of a confirmation already counted. One number per configured instance.
 */
const confirmations = new Map<string, number>();
const countConfirmation = (service: string): number => {
    const count = (confirmations.get(service) ?? 0) + 1;
    confirmations.set(service, count);
    return count;
};

/**
 * Incremented whenever a confirmed write (`apply`) or `then.write` finishes
 * (or seals a write in flight) on an instance. A non-dry-run call without
 * `confirm` snapshots this before `plan`; if it moved while `plan` ran and
 * `plan` came back as a no-op, `plan` re-plans in a bounded loop against the
 * post-write state so a stale read cannot answer as a no-op (#36).
 */
const writeGenerations = new Map<string, number>();
const bumpWriteGeneration = (service: string): number => {
    const next = (writeGenerations.get(service) ?? 0) + 1;
    writeGenerations.set(service, next);
    return next;
};

/**
 * Latest `then.write` seal generation per started item on an instance (bounded).
 * If a concurrent non-dry-run pause without `confirm` overlapped a seal for any
 * targeted item and its re-plan still reads a cached stopped state as a no-op,
 * the harness refuses to answer as a definitive no-op instead of contradicting
 * the start (#36). Tracking per item ensures a later seal for another item
 * cannot hide an earlier overlapping start.
 */
const MAX_STARTED_TRACKED = 256;
const startedGenerations = new Map<string, { map: Map<string, number>; evictedGen: number }>();
const recordStartedSeal = (service: string, gen: number, started: readonly string[]): void => {
    if (started.length === 0) return;
    let entry = startedGenerations.get(service);
    if (entry === undefined) {
        entry = { map: new Map(), evictedGen: 0 };
        startedGenerations.set(service, entry);
    }
    for (const raw of started) {
        const id = raw.trim().toLowerCase();
        entry.map.delete(id);
        entry.map.set(id, gen);
    }
    while (entry.map.size > MAX_STARTED_TRACKED) {
        const oldest = entry.map.entries().next().value;
        if (oldest === undefined) break;
        const [oldId, oldGen] = oldest;
        entry.map.delete(oldId);
        if (oldGen > entry.evictedGen) entry.evictedGen = oldGen;
    }
};

const overlapsStartedSeal = (
    service: string,
    initialGen: number,
    tool: string,
    args: Readonly<Record<string, unknown>>
): boolean => {
    if (tool !== 'pause_downloads' || args.action !== 'pause') return false;
    const entry = startedGenerations.get(service);
    if (entry === undefined) return false;
    if (entry.evictedGen > initialGen) return true;
    if (typeof args.id === 'string') {
        const gen = entry.map.get(args.id.trim().toLowerCase());
        return gen !== undefined && gen > initialGen;
    }
    for (const gen of entry.map.values()) {
        if (gen > initialGen) return true;
    }
    return false;
};

/** Active `then.write` callbacks observing non-dry-run no-ops on an instance. */
const noopListeners = new Map<string, Set<(noop: AcceptedNoop) => void>>();

/** Hands the instance to the oldest write still waiting, or frees it. */
function release(service: string, lane: Lane): void {
    // A Set keeps insertion order, so the first entry is the oldest waiter, and
    // one that gives up leaves it without a scan of the rest.
    const next = lane.waiting.values().next().value;
    if (next === undefined) {
        writeLanes.delete(service);
        return;
    }
    lane.waiting.delete(next);
    next();
}

type Turn<T> = { ran: true; value: T } | { ran: false; why: 'busy' | 'cancelled' };

/**
 * Runs `task` once every confirmed write queued ahead of it on `service` has
 * finished. Gives up without running it after `LANE_WAIT_MS`, or as soon as
 * the request is cancelled, so the token it would have spent stays unused. A
 * write that gives up leaves the queue at once, holding nothing.
 */
async function inLane<T>(service: string, signal: AbortSignal | undefined, task: () => Promise<T>): Promise<Turn<T>> {
    // A function, so the check after the wait reads the signal as it is then. The
    // harness refuses a request already cancelled before it calls this.
    const aborted = (): boolean => signal?.aborted === true;
    let lane = writeLanes.get(service);
    if (lane === undefined) {
        lane = { waiting: new Set() };
        writeLanes.set(service, lane);
    } else {
        const queue = lane.waiting;
        // Checked again at the hand-off: a timer the event loop ran late must not let an overdue write in.
        const deadline = performance.now() + LANE_WAIT_MS;
        const turn = await new Promise<'go' | 'busy' | 'cancelled'>(resolve => {
            const settle = (outcome: 'go' | 'busy' | 'cancelled'): void => {
                clearTimeout(timer);
                signal?.removeEventListener('abort', cancelled);
                queue.delete(go);
                resolve(outcome);
            };
            const go = (): void => settle('go');
            const cancelled = (): void => settle('cancelled');
            const timer = setTimeout(() => settle('busy'), LANE_WAIT_MS);
            signal?.addEventListener('abort', cancelled, { once: true });
            queue.add(go);
        });
        if (turn !== 'go') return { ran: false, why: turn };
        if (performance.now() >= deadline) {
            release(service, lane);
            return { ran: false, why: 'busy' };
        }
    }
    // The instance is this write's now, until `release` hands it on.
    if (aborted()) {
        release(service, lane);
        return { ran: false, why: 'cancelled' };
    }
    try {
        return { ran: true, value: await task() };
    } finally {
        release(service, lane);
    }
}

/**
 * A stack with its first lines, which repeat the message, rewritten. The
 * frames are kept as they are: `file:///` frames name where it was thrown.
 */
function restacked(stack: string | undefined, from: string, to: string): string | undefined {
    if (stack === undefined) return undefined;
    if (stack.includes(from)) return stack.replace(from, () => to);
    const frames = stack.indexOf('\n    at ');
    return frames === -1 ? scrubUrls(stack) : scrubUrls(stack.slice(0, frames)) + stack.slice(frames);
}

/**
 * The error a write tool throws, with every URL in its message cut down the
 * way the audit detail is (#6). A refusal can quote what the caller passed, and
 * a URL there can carry a tracker passkey. A `ServiceError` is rebuilt rather
 * than edited, so its `detail` and `remedy` agree with its message; any other
 * error keeps its class and fields.
 */
function scrubbedError(err: unknown): unknown {
    if (err instanceof ServiceError) {
        const detail = scrubUrls(err.detail);
        const remedy = err.remedy === undefined ? undefined : scrubUrls(err.remedy);
        if (detail === err.detail && remedy === err.remedy) return err;
        const rebuilt = new ServiceError(err.kind, err.service, detail, {
            ...(remedy === undefined ? {} : { remedy }),
            ...(err.cause === undefined ? {} : { cause: err.cause }),
            ...(err.reason === undefined ? {} : { reason: err.reason }),
            ...(err.status === undefined ? {} : { status: err.status }),
            ...(err.preflight === undefined ? {} : { preflight: err.preflight }),
            ...(err.ambiguous === undefined ? {} : { ambiguous: err.ambiguous })
        });
        // The original's frames, so a log still shows where it was thrown.
        const stack = restacked(err.stack, err.message, rebuilt.message);
        if (stack !== undefined) rebuilt.stack = stack;
        return rebuilt;
    }
    if (err instanceof Error) {
        const message = scrubUrls(err.message);
        if (message === err.message) return err;
        const stack = restacked(err.stack, err.message, message);
        // The thrown object itself is changed, on purpose: a copy would lose its class and fields.
        try {
            // Defined rather than assigned: a DOMException's `message` is a getter with no setter.
            Object.defineProperty(err, 'message', { value: message, writable: true, configurable: true });
            if (stack !== undefined) Object.defineProperty(err, 'stack', { value: stack, writable: true, configurable: true });
            return err;
        } catch {
            // A frozen error: nothing on it can change, so the caller gets a copy
            // of its text and the original stays the cause, for the logs.
            return new Error(message, { cause: err });
        }
    }
    return typeof err === 'string' ? scrubUrls(err) : err;
}

/**
 * The one place a write tool is turned into an MCP tool. Every branch below
 * either records an audit row or is a pure preview that records one as
 * `dry_run`; there is no path from arguments to `apply` that skips the tier
 * check, the confirmation, or the trail. Refusals above the caller's own
 * credential are counted into one row a minute rather than one each.
 */
export function registerWriteTool<
    Schema extends z.ZodObject,
    Adapter = undefined,
    Bound extends Record<string, unknown> = Record<string, unknown>,
    Prepared = unknown
>(server: McpServer, context: WriteContext, spec: WriteToolSpec<Schema, Adapter, Bound, Prepared>): void {
    const { permissions, confirm, audit, library } = context;
    // Resolved once per registration, not per call: the context is rebuilt per
    // request, so a tool registered from it already belongs to one credential.
    const caller = context.caller ?? BEARER_CALLER;

    server.registerTool(
        spec.name,
        {
            title: spec.title,
            /**
             * The permission tier, said out loud to the client.
             *
             * Read from `spec.tier` rather than declared a second time, because
             * a tool gated as destructive and advertised as safe is worse than
             * one that says nothing at all; a client auto-approving on the
             * annotation would be reading a claim the gate itself contradicts.
             *
             * `idempotentHint` is deliberately omitted, which the spec reads as
             * false. It would be a lie in either direction here: the confirm
             * token is single-use, so an identical repeated call does not
             * repeat the write; it fails the token check. Nothing a client
             * would do with the hint is right for that.
             */
            annotations: { readOnlyHint: false, destructiveHint: spec.tier !== 'safe' },
            description: spec.description,
            // Rebuilt through `toolInput` rather than extended, and the
            // difference is the error text: strictness carried over from the
            // spec's own schema would list only the tool's half, so a caller
            // that mistyped one argument would be told `dry_run` and `confirm`
            // (the two parameters the write protocol itself runs on) are not
            // parameters of this tool.
            inputSchema: writeInput(spec.inputSchema),
            outputSchema: WriteOutputSchema
        },
        // Every refusal and failure leaves through here, so one scrub covers all of them.
        async (raw: Record<string, unknown>, ctx?: unknown) => {
            try {
                return await runWithWriteGuardScope(confirm, () =>
                    handle(raw, (ctx as { mcpReq?: { signal?: AbortSignal } } | undefined)?.mcpReq?.signal)
                );
            } catch (err) {
                throw scrubbedError(err);
            }
        }
    );

    async function handle(raw: Record<string, unknown>, signal: AbortSignal | undefined) {
        const { dry_run: dryRun, confirm: presented, ...rest } = raw as {
            dry_run: boolean;
            confirm?: string;
        };
        const args = rest as z.infer<Schema>;

        // Resolved from the arguments alone, before anything else runs, so
        // the service whose permissions are checked is the service the
        // audit names and the token binds to. Deriving it later, from the
        // plan, say, would let the three disagree.
        const tier = typeof spec.tier === 'function' ? spec.tier(args) : spec.tier;
        // A refusal of a live call, and one row for it. A call the caller's
        // own credential could never make is rate-limited per caller and
        // tool (`refusedAboveCeiling`): a row each would let a read token
        // grow the permanent audit table as fast as it can ask.
        const deny = (named: string, target: string, detail: string): void => {
            const record = { tool: spec.name, service: named, operation: spec.operation, tier, target, args: {}, caller };
            if (permissions.permits?.(tier, named) === false) {
                audit.refusedAboveCeiling(record, detail);
                return;
            }
            audit.settle(audit.begin(record), 'denied', detail);
        };
        // An argument the plan or router refused, or a title it could not
        // find. A dry run records nothing for it, whichever refused it.
        const refused = (named: string, err: unknown): void => {
            if (dryRun) return;
            deny(named, rawTarget(args), err instanceof Error ? err.message : String(err));
        };
        let service: string;
        let lane: string;
        let adapter: Adapter & ServiceAdapter;
        if (spec.target !== undefined) {
            const { service: type, instance } = args as { service: ServiceId; instance?: string };
            try {
                adapter = resolveTarget(spec.target.adapters, spec.target.to, type, instance);
            } catch (err) {
                // Refused before anything else ran, and recorded like any other refusal.
                refused(type, err);
                throw err;
            }
            service = adapter.id;
            lane = adapter.backendKey ?? service;
        } else {
            try {
                service = typeof spec.service === 'function' ? spec.service(args) : spec.service;
                lane = spec.laneKey?.(args) ?? service;
            } catch (err) {
                // A router resolves the instance, so its refusal is the
                // `target` refusal above by another route.
                refused(String((args as { service?: unknown }).service ?? ''), err);
                throw err;
            }
            adapter = undefined as unknown as Adapter & ServiceAdapter;
        }

        // A refusal costs no upstream read, so it names the argument as
        // given rather than the resolved title. A dry run still resolves
        // the plan, because that is how "what would I need to enable?"
        // gets answered.
        const verdict = checkPermission(permissions, service, tier);
        // A preview from a credential whose tier refuses this write writes no
        // audit row. It changes nothing and the token can never apply it, so
        // a row per call would only let a read token grow the permanent
        // audit table as fast as it can ask.
        const quiet = permissions.permits?.(tier, service) === false;

        if (!verdict.allowed && !dryRun) {
            const given = rawTarget(args);
            deny(service, given, verdict.reason);
            throw new ServiceError(
                'PermissionDenied',
                service,
                `${verdict.reason} (${tier} write ${spec.operation} on ${given === '' ? service : `${service}:${given}`})`,
                { remedy: verdict.remedy }
            );
        }

        // This confirmation's place in its backend's count, taken in the lane once it is accepted.
        let counted = 0;
        const accepted = (): void => {
            if (presented !== undefined && !dryRun) counted = countConfirmation(lane);
        };
        // A no-op needs no token, so without one it is the request as made and
        // counts too. Not a dry run, which asked only what would happen, and
        // not a request its caller cancelled while it was being planned.
        const acceptedNoop = (noopRecord: AcceptedNoop): void => {
            if (dryRun || signal?.aborted === true) return;
            counted = countConfirmation(lane);
            const listeners = noopListeners.get(lane);
            if (listeners !== undefined) {
                for (const notify of listeners) notify(noopRecord);
            }
        };

        // A later change an `afterWrite` makes, back in the lane the apply held.
        const then: AfterWrite = {
            write: async <T>(
                call: (since: {
                    overtaken: () => boolean;
                    cancelled: () => boolean;
                    acceptedNoops: (opts?: { seal?: boolean | { started?: readonly string[] } }) => readonly AcceptedNoop[];
                }) => Promise<T>
            ): Promise<T> => {
                if (signal?.aborted === true) throw new Error('the request was cancelled before this change was sent');
                const turn = await inLane(lane, signal, async () => {
                    const seenNoops: AcceptedNoop[] = [];
                    let sealed = false;
                    const listener = (noop: AcceptedNoop): void => {
                        seenNoops.push(noop);
                    };
                    let set = noopListeners.get(lane);
                    if (set === undefined) {
                        set = new Set();
                        noopListeners.set(lane, set);
                    }
                    set.add(listener);
                    try {
                        return await call({
                            overtaken: () => confirmations.get(lane) !== counted,
                            cancelled: () => signal?.aborted === true,
                            acceptedNoops: opts => {
                                if (opts?.seal !== undefined && opts.seal !== false && !sealed) {
                                    sealed = true;
                                    const gen = bumpWriteGeneration(lane);
                                    if (typeof opts.seal === 'object' && opts.seal.started !== undefined) {
                                        recordStartedSeal(lane, gen, opts.seal.started);
                                    }
                                }
                                return seenNoops;
                            }
                        });
                    } finally {
                        set.delete(listener);
                        if (set.size === 0) noopListeners.delete(lane);
                        if (!sealed) bumpWriteGeneration(lane);
                        // Before the lane is handed on, as after `apply`.
                        library.invalidate();
                    }
                });
                if (turn.ran) return turn.value;
                throw new Error(
                    turn.why === 'busy'
                        ? `another confirmed write to ${service} was still running after ${LANE_WAIT_MS / 1000} seconds`
                        : 'the request was cancelled while this write waited for its instance'
                );
            }
        };

        /**
         * A confirm refused before its token was checked, recorded as denied.
         * Not a ServiceError: no kind fits, since the service was never asked to write.
         */
        const unspent = (target: string, detail: string, when = ''): Error => {
            // The audit cuts every target down too; this one is cut here as well so the
            // row names the host whichever way it reaches the audit. A refusal before
            // the plan has only the arguments, so it records `rawTarget` instead.
            deny(service, scrubUrls(target), detail);
            return new UnspentError(
                `Not applied: ${detail}. This request did not use its confirmation token: call ${spec.name} again with the same arguments and token${when}. ` +
                    'The call plans again against the state then: if another write has made the change, it can find nothing to do or nothing left to act on; if another request used the same token, it is refused as already used; otherwise it applies, or comes back as a fresh preview with a new token if this one has expired or no longer matches what the plan finds.'
            );
        };

        const proceed = async (prepared?: Prepared): Promise<ToolReply | (() => Promise<ToolReply>)> => {
            const initialGen = presented === undefined && !dryRun ? (writeGenerations.get(lane) ?? 0) : undefined;
            let genBefore = initialGen;
            let plan: WritePlan<Bound>;
            try {
                plan = await spec.plan(args, adapter, prepared);
                // A non-dry-run call without `confirm` does not wait for the lane. If a
                // write in the lane completed or sealed while `plan` was reading and
                // `plan` returned a no-op, re-plan against the post-write state (#36).
                // Re-check after each re-plan (bounded) so an earlier bump cannot spend
                // the check before a later start seals.
                for (let tries = 0; tries < 3 && genBefore !== undefined && plan.noop === true && signal?.aborted !== true; tries += 1) {
                    const genNow = writeGenerations.get(lane) ?? 0;
                    if (genNow === genBefore) break;
                    genBefore = genNow;
                    plan = await spec.plan(args, adapter, prepared);
                }
                if (genBefore !== undefined && initialGen !== undefined && plan.noop === true && signal?.aborted !== true) {
                    if ((writeGenerations.get(lane) ?? 0) !== genBefore) {
                        throw new Error(
                            `${service} was still changing while this request was being planned. Call ${spec.name} again once the other writes to ${service} finish.`
                        );
                    }
                    if (overlapsStartedSeal(lane, initialGen, spec.name, plan.args ?? {})) {
                        throw new Error(
                            `Cannot confirm whether this is already paused: a start on ${service} just finished while this request was being planned and ${service} may not have refreshed its state yet. Call ${spec.name} again shortly.`
                        );
                    }
                }
            } catch (err) {
                refused(service, err);
                throw err;
            }
            // The plan's reads take time, and a confirm whose caller has gone
            // meanwhile is refused here, before any outcome is recorded, so its
            // token is not spent on a write nobody will hear about.
            if (presented !== undefined && !dryRun && signal?.aborted === true) {
                throw unspent(plan.target, 'the request was cancelled while this write was being planned');
            }

            const effectiveTier: WriteTier = tier === 'destructive' || plan.tier === 'destructive' ? 'destructive' : tier;
            const effectiveVerdict = effectiveTier === tier ? verdict : checkPermission(permissions, service, effectiveTier);
            const effectivePermission: WriteToolResult['permission'] = effectiveVerdict.allowed
                ? { allowed: true }
                : { allowed: false, reason: effectiveVerdict.reason, remedy: effectiveVerdict.remedy };
            const effectiveQuiet = effectiveTier === tier ? quiet : permissions.permits?.(effectiveTier, service) === false;

            const record = {
                tool: spec.name,
                service,
                operation: spec.operation,
                tier: effectiveTier,
                target: plan.target,
                args: plan.args ?? {},
                caller
            };

            const preview = (extra: Partial<WriteToolResult>): WriteToolResult => ({
                applied: false,
                dry_run: dryRun,
                tool: spec.name,
                service,
                operation: spec.operation,
                tier: effectiveTier,
                // Cut down in every reply alike, so a receipt names what its preview named.
                target: scrubUrls(plan.target),
                summary: plan.summary,
                effects: plan.effects,
                noop: plan.noop === true,
                permission: effectivePermission,
                ...extra
            });

            const respond = (result: WriteToolResult, text: string): ToolReply => ({
                content: [{ type: 'text' as const, text }],
                structuredContent: result
            });

            // Asked on the preview paths only, never for a no-op, a refusal or
            // an applied write. Reads are not permission-gated, and they write no
            // audit row.
            const advise = async (): Promise<{ fields: Partial<WriteToolResult>; block: string }> => {
                if (spec.crossCheck === undefined || plan.subject === undefined || context.crossChecks === undefined) {
                    return { fields: {}, block: '' };
                }
                let advice: { warnings: string[]; unchecked: string[] };
                try {
                    const subject = typeof plan.subject === 'function' ? await plan.subject() : plan.subject;
                    advice = await context.crossChecks(subject, spec.crossCheck);
                } catch (err) {
                    logger.warn({ tool: spec.name, err }, 'cross-checks threw; previewing without them');
                    advice = { warnings: [], unchecked: ['cross-service checks'] };
                }
                const parts = [
                    advice.warnings.length === 0 ? '' : `Worth checking first:\n${advice.warnings.map(w => `- ${w}`).join('\n')}`,
                    advice.unchecked.length === 0 ? '' : `Could not check: ${advice.unchecked.join(', ')}.`
                ].filter(p => p !== '');
                return {
                    fields: {
                        ...(advice.warnings.length === 0 ? {} : { warnings: advice.warnings }),
                        ...(advice.unchecked.length === 0 ? {} : { unchecked: advice.unchecked })
                    },
                    block: parts.join('\n\n')
                };
            };

            // --- 1. Nothing to do -------------------------------------------------
            if (plan.noop === true) {
                acceptedNoop({ tool: spec.name, target: plan.target, args: plan.args ?? {} });
                const id = effectiveQuiet ? undefined : audit.begin(record);
                const next = plan.next ?? [];
                if (id !== undefined) audit.settle(id, 'dry_run', next.length > 0 ? 'no-op: listed only' : 'no-op: already in the requested state');
                if (next.length > 0) {
                    // The listing is scrubbed and the calls added after, as on an
                    // applied write, so the text and the field carry the same calls.
                    const listed = scrubbedReply(
                        respond(preview(id === undefined ? {} : { audit_id: id }), `${plan.summary}\n\n${plan.effects.map(e => `- ${e}`).join('\n')}`)
                    );
                    return respond(
                        { ...listed.structuredContent, next_steps: next },
                        `${listed.content[0]?.text ?? ''}\n\n${next.map(nextStepLine).join('\n')}\n\nNo change was made and no confirmation is needed.`
                    );
                }
                return scrubbedReply(respond(
                    preview(id === undefined ? {} : { audit_id: id }),
                    `Nothing to do: ${plan.summary} No change was made and no confirmation is needed.`
                ));
            }

            // --- 2. dry_run: terminal preview, never gated ------------------------
            //
            // A dry run is deliberately *not* refused when the tier is off. It
            // performs no mutation, and everything it reveals is already
            // reachable through the read tools, so refusing it would withhold
            // nothing while making "what would I need to enable to do this?"
            // unanswerable. The verdict rides along in `permission` instead, so
            // the model learns the write would be refused and can say so.
            if (dryRun) {
                const id = effectiveQuiet ? undefined : audit.begin(record);
                if (id !== undefined) audit.settle(id, 'dry_run', effectiveVerdict.allowed ? undefined : effectiveVerdict.reason);
                const advice = await advise();
                return scrubbedReply(respond(
                    preview({ ...(id === undefined ? {} : { audit_id: id }), ...advice.fields }),
                    `Dry run: nothing was changed. ${plan.summary}` +
                        (advice.block === '' ? '' : `\n\n${advice.block}`) +
                        (plan.effects.length === 0 ? '' : `\n\n${plan.effects.map(e => `- ${e}`).join('\n')}`) +
                        (advice.block === '' && plan.effects.length === 0 ? ' ' : '\n\n') +
                        (effectiveVerdict.allowed
                            ? 'Omit `dry_run` to preview it for real and receive a confirmation token.'
                            : `Note that this write would currently be refused: ${effectiveVerdict.reason}. ${effectiveVerdict.remedy}`)
                ));
            }

            // --- 3. Post-plan permission gate (for escalated tiers) ---------------
            //
            // When `plan` escalated a `safe` tool to `destructive`, enforce the
            // escalated tier here so `dry_run` stays ungated while live previews
            // and confirmations are refused and audited under the escalated tier.
            if (!effectiveVerdict.allowed) {
                if (effectiveQuiet) {
                    audit.refusedAboveCeiling(record, effectiveVerdict.reason);
                } else {
                    audit.settle(audit.begin(record), 'denied', effectiveVerdict.reason);
                }
                throw new ServiceError(
                    'PermissionDenied',
                    service,
                    `${effectiveVerdict.reason} (${effectiveTier} write ${spec.operation} on ${plan.target})`,
                    { remedy: effectiveVerdict.remedy }
                );
            }

            const intent: WriteIntent = {
                tool: spec.name,
                service,
                tier: effectiveTier,
                operation: spec.operation,
                target: plan.target,
                ...(plan.args === undefined ? {} : { args: plan.args })
            };

            // --- 4. Confirmation --------------------------------------------------
            if (presented !== undefined) {
                const check = confirm.verifyAndConsume(presented, intent);
                if (!check.ok) {
                    // An already-spent token is the one rejection that does not
                    // get a fresh one. The write it authorised may well have
                    // happened, and handing back a new token invites a model
                    // that lost track to apply it twice; the exact duplicate
                    // single-use exists to prevent. Every other rejection is a
                    // caller mistake with no such risk, so it degrades to a
                    // normal preview carrying the reason.
                    if (check.failure === 'used') {
                        const id = audit.begin(record);
                        audit.settle(id, 'denied', 'confirmation token already used');
                        throw new ServiceError('PermissionDenied', service, 'confirmation token already used', {
                            remedy: check.remedy
                        });
                    }

                    const id = audit.begin(record);
                    audit.settle(id, 'unconfirmed', `confirmation ${check.failure}`);
                    const fresh = confirm.issue(intent);
                    // Finished outside the lane: the cross-checks read other services,
                    // and nothing from here on writes, so no confirm should wait for them.
                    return async () => {
                        const advice = await advise();
                        return scrubbedReply(respond(
                            preview({
                                audit_id: id,
                                ...advice.fields,
                                confirm_error: CONFIRM_REASON[check.failure],
                                confirm_token: fresh
                            }),
                            // `check.remedy` says to call again *without* `confirm`, which is
                            // right when no token comes back and wrong here, because one does,
                            // so both fields carry the reason alone (#312). The text gives the
                            // single next action, worded as the plain preview words it. The
                            // token goes last in both: a reader clipping the trailing word or
                            // the final backticked span gets it, and prose after it would not.
                            // The fresh preview is in the text too, as in a plain preview: a
                            // client that drops structuredContent (#234) would otherwise apply
                            // the new token without seeing what changed since the old one.
                            `Not applied: the confirmation token was rejected. ${CONFIRM_REASON[check.failure]} ${plan.summary}\n\n` +
                                (advice.block === '' ? '' : `${advice.block}\n\n`) +
                                (plan.effects.length === 0 ? '' : `${plan.effects.map(e => `- ${e}`).join('\n')}\n\n`) +
                                `Do not resend the rejected one. To apply this, call ${spec.name} again with ` +
                                `the same arguments plus \`confirm\` set to \`${fresh}\`.`
                        ));
                    };
                }
                accepted();
            } else {
                const id = audit.begin(record);
                audit.settle(id, 'unconfirmed');
                // The token goes in the text as well as in `confirm_token`: not
                // every client forwards structuredContent to the model (#234), and
                // a preview whose text names a field the model cannot see is a
                // handshake it can never complete.
                const token = confirm.issue(intent);
                const advice = await advise();
                return scrubbedReply(respond(
                    preview({ audit_id: id, confirm_token: token, ...advice.fields }),
                    `Not applied yet. ${plan.summary}\n\n` +
                        (advice.block === '' ? '' : `${advice.block}\n\n`) +
                        `${plan.effects.map(e => `- ${e}`).join('\n')}\n\n` +
                        `To apply this, call ${spec.name} again with the same arguments plus \`confirm\` set to \`${token}\`.`
                ));
            }

            // --- 5. Apply ---------------------------------------------------------
            const id = audit.begin(record);
            const failed = (err: unknown): void => audit.settle(id, 'failed', err instanceof Error ? err.message : String(err));
            let sent: unknown;
            try {
                sent = await spec.apply(plan, args, adapter);
            } catch (err) {
                failed(err);
                throw err;
            } finally {
                bumpWriteGeneration(lane);
            }
            // The change has been made, so a write let in while `afterWrite`
            // runs must not plan against a snapshot from before it.
            if (spec.afterWrite !== undefined) library.invalidate();

            const report = async (): Promise<ToolReply> => {
                let outcome = sent;
                if (spec.afterWrite !== undefined) {
                    try {
                        outcome = await spec.afterWrite(sent, then);
                    } catch (err) {
                        failed(err);
                        throw err;
                    } finally {
                        // Again, however it ended: the change was made, so a
                        // snapshot read while this waited must not outlive it.
                        library.invalidate();
                    }
                } else {
                    // Only after a write that actually landed: a failed write changed
                    // nothing, and dropping the cache for it would cost every cached
                    // library snapshot for no reason.
                    library.invalidate();
                }
                audit.settle(id, 'applied');

                // After the write, and guarded: the write has happened, so a follow-up
                // that fails to build must not turn a landed change into an error.
                let nextSteps: NextStep[] = [];
                try {
                    nextSteps = spec.followUps?.(outcome, args, plan) ?? [];
                } catch (err) {
                    logger.warn({ tool: spec.name, err }, 'followUps threw; reporting the write without next steps');
                }

                // A tool's own sentence is what happened, where the plan's summary
                // is what was asked: a partial or empty result says so in
                // `summary` too, not only in the text.
                const said = spec.applied?.(outcome, plan);
                const landed = spec.landed?.(outcome) ?? true;
                const reply = scrubbedReply(
                    respond(
                        {
                            ...preview({ audit_id: id }),
                            applied: landed,
                            ...(landed ? {} : { noop: true }),
                            ...(said === undefined ? {} : { summary: said }),
                            ...(outcome === undefined ? {} : { result: outcome })
                        },
                        said ?? `Applied. ${plan.summary}`
                    )
                );
                if (nextSteps.length === 0) return reply;
                // Added after the scrub, so the text and the field carry the same calls (#234).
                return respond(
                    { ...reply.structuredContent, next_steps: nextSteps },
                    (reply.content[0]?.text ?? '') + nextSteps.map(step => `\n${nextStepLine(step)}`).join('')
                );
            };
            // The write ends where `apply` returned: what is left only waits and
            // reads, so it runs once the lane has been handed on.
            return spec.afterWrite === undefined ? report() : report;
        };

        const finish = async (reply: ToolReply | (() => Promise<ToolReply>)): Promise<ToolReply> => (typeof reply === 'function' ? reply() : reply);
        if (presented === undefined || dryRun) return finish(await proceed());
        if (signal?.aborted === true) throw unspent(rawTarget(args), 'the request was cancelled before this write started');
        const enterInLane = async (prepared?: Prepared): Promise<ToolReply | (() => Promise<ToolReply>)> => {
            // A confirm call holds its backend's lane from the plan's reads to the
            // end of its apply, so the state its token is checked against is still
            // the state it writes over. Everything else runs at once.
            const turn = await inLane(lane, signal, () => proceed(prepared));
            if (turn.ran) return turn.value;
            throw unspent(
                rawTarget(args),
                turn.why === 'busy'
                    ? `another confirmed write to ${service} was still running after ${LANE_WAIT_MS / 1000} seconds`
                    : `the request was cancelled while it waited for another confirmed write to ${service} to finish`,
                ' once that write has finished'
            );
        };
        if (spec.prepareConfirm !== undefined) {
            let entered = false;
            let ranProceed = false;
            let enteredReply: ToolReply | (() => Promise<ToolReply>) | undefined;
            const enter = (async (
                prepared: Prepared,
                guard?: () => InLaneGuardVerdict
            ): Promise<LaneEntered | undefined> => {
                if (entered) throw new Error(`${spec.name} prepareConfirm called enter more than once`);
                if (signal?.aborted === true) {
                    throw unspent(rawTarget(args), 'the request was cancelled while this write was being prepared');
                }
                const turn = await inLane(lane, signal, async () => {
                    let releaseGuard: (() => void) | undefined;
                    if (guard !== undefined) {
                        const verdict = guard();
                        if (!verdict.ok) {
                            if ('retry' in verdict) return { retry: true as const };
                            throw verdict.error;
                        }
                        releaseGuard = verdict.release;
                    }
                    ranProceed = true;
                    try {
                        return { retry: false as const, reply: await proceed(prepared) };
                    } finally {
                        releaseGuard?.();
                    }
                });
                if (!turn.ran) {
                    throw unspent(
                        rawTarget(args),
                        turn.why === 'busy'
                            ? `another confirmed write to ${service} was still running after ${LANE_WAIT_MS / 1000} seconds`
                            : `the request was cancelled while it waited for another confirmed write to ${service} to finish`,
                        ' once that write has finished'
                    );
                }
                if (turn.value.retry) return undefined;
                entered = true;
                enteredReply = turn.value.reply;
                return { [LANE_ENTERED]: turn.value.reply };
            }) as PrepareConfirmContext<Prepared>['enter'];
            let result: LaneEntered;
            try {
                result = await spec.prepareConfirm(args, adapter, {
                    signal,
                    enter,
                    unspent: (detail, when) => unspent(rawTarget(args), detail, when),
                    writeGeneration: () => writeGenerations.get(lane) ?? 0
                });
            } catch (err) {
                if (enteredReply !== undefined) {
                    // `apply` already landed in the lane; settle `afterWrite` and the
                    // audit row even though `prepareConfirm` threw while unwinding.
                    try {
                        await finish(enteredReply);
                    } catch (finishErr) {
                        logger.warn({ tool: spec.name, err: finishErr }, 'afterWrite failed while unwinding prepareConfirm error');
                    }
                    throw err;
                }
                if (!ranProceed && !(err instanceof UnspentError)) refused(service, err);
                throw err;
            }
            return finish(result[LANE_ENTERED]);
        }
        return finish(await enterInLane());
    }
}
