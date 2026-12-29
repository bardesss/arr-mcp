import Database from 'better-sqlite3';
import type { Database as Db, Statement } from 'better-sqlite3';
import { join } from 'node:path';
import type { HistoryEntry, HistoryQuery, Window } from '../services/types.ts';

/**
 * What the *arrs reported, kept where deleting a title cannot reach it.
 *
 * `delete_media` removes a title's history from the *arr along with the title, so
 * this is the only record that survives. A file of its own beside `audit.db` and
 * `logs.db`, for the same reasons as those. This one is a convenience rather than
 * a trail, so it does not pay for `synchronous = FULL`, and it prunes itself.
 */
const EVENTS_FILENAME = 'events.db';

/** A backstop under the retention: a noisy instance must not grow the file for ever. */
export const MAX_EVENT_ROWS = 50_000;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Before the row number in a stored event's `id`. A bare number would read as
 * one of the service's own history ids, and `retry_download` would mark the
 * release of an unrelated event as failed.
 */
export const STORED_EVENT_PREFIX = 'event-';

export type WebhookEntry = Omit<HistoryEntry, 'id'>;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS webhook_events (
    id       INTEGER PRIMARY KEY AUTOINCREMENT,
    at       TEXT NOT NULL,
    service  TEXT NOT NULL,
    event    TEXT NOT NULL,
    media_id TEXT,
    entry    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS webhook_events_at ON webhook_events (at DESC, id DESC);
`;

export class WebhookEvents {
    readonly #db: Db;
    readonly #now: () => number;
    readonly #maxRows: number;
    readonly #insert: Statement;
    readonly #pruneByAge: Statement;
    readonly #pruneByCount: Statement;

    private constructor(db: Db, now: () => number, maxRows: number) {
        this.#db = db;
        this.#now = now;
        this.#maxRows = maxRows;
        this.#insert = db.prepare('INSERT INTO webhook_events (at, service, event, media_id, entry) VALUES (?, ?, ?, ?, ?)');
        this.#pruneByAge = db.prepare('DELETE FROM webhook_events WHERE at < ?');
        this.#pruneByCount = db.prepare(
            'DELETE FROM webhook_events WHERE id IN (SELECT id FROM webhook_events ORDER BY at DESC, id DESC LIMIT -1 OFFSET ?)'
        );
    }

    static open(configDir: string): WebhookEvents {
        const db = new Database(join(configDir, EVENTS_FILENAME));
        db.pragma('journal_mode = WAL');
        db.exec(SCHEMA);
        return new WebhookEvents(db, Date.now, MAX_EVENT_ROWS);
    }

    /** In memory, for tests and for an app built without a store. */
    static ephemeral(now: () => number = Date.now, maxRows: number = MAX_EVENT_ROWS): WebhookEvents {
        const db = new Database(':memory:');
        db.exec(SCHEMA);
        return new WebhookEvents(db, now, maxRows);
    }

    /** Pruned here, so nothing has to run on a timer for an event log that may sit idle. */
    record(entry: WebhookEntry, retentionDays: number): void {
        this.#insert.run(entry.at, entry.service, entry.event, entry.mediaId ?? null, JSON.stringify(entry));

        const cutoff = new Date(this.#now() - retentionDays * DAY_MS).toISOString();
        this.#pruneByAge.run(cutoff);
        this.#pruneByCount.run(this.#maxRows);
    }

    /** Newest first, in the shape `HistoryCapable` reads: `total` counts every match. */
    read(query: EventQuery): Window<HistoryEntry> {
        const { condition, args } = whereOf(query);
        const { total } = this.#db.prepare(`SELECT COUNT(*) AS total FROM webhook_events ${condition}`).get(...args) as { total: number };
        const limit = query.want === undefined ? '' : `LIMIT ${Math.max(0, Math.floor(query.want))}`;
        const rows = this.#db
            .prepare(`SELECT id, entry FROM webhook_events ${condition} ORDER BY at DESC, id DESC ${limit}`)
            .all(...args) as { id: number; entry: string }[];

        return { total, items: rows.map(row => ({ ...(JSON.parse(row.entry) as WebhookEntry), id: `${STORED_EVENT_PREFIX}${row.id}` })) };
    }

    /** How many rows match per service, for `get_history`'s `counts`. */
    counts(query: EventQuery): Record<string, number> {
        const { condition, args } = whereOf(query);
        const rows = this.#db
            .prepare(`SELECT service, COUNT(*) AS n FROM webhook_events ${condition} GROUP BY service`)
            .all(...args) as { service: string; n: number }[];
        return Object.fromEntries(rows.map(row => [row.service, row.n]));
    }

    close(): void {
        this.#db.close();
    }
}

/** `service` is one instance's id, or several: every instance of a service a read fans out to. */
type EventQuery = HistoryQuery & { service?: string | readonly string[] };

function whereOf(query: EventQuery): { condition: string; args: string[] } {
    const where: string[] = [];
    const args: string[] = [];
    const filter = (clause: string, value: string | undefined) => {
        if (value === undefined) return;
        where.push(clause);
        args.push(value);
    };
    if (typeof query.service === 'string') filter('service = ?', query.service);
    else if (query.service !== undefined) {
        where.push(query.service.length === 0 ? '0' : `service IN (${query.service.map(() => '?').join(', ')})`);
        args.push(...query.service);
    }
    filter('media_id = ?', query.id);
    filter('event = ?', query.eventType);
    filter('at >= ?', normalisedSince(query.since));
    return { condition: where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`, args };
}

/** Rows hold `toISOString()` text, so a date compares only in that same form. */
function normalisedSince(since: string | undefined): string | undefined {
    if (since === undefined) return undefined;
    const parsed = Date.parse(since);
    return Number.isNaN(parsed) ? since : new Date(parsed).toISOString();
}
