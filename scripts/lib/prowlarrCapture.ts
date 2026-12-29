/**
 * Which indexers the operator uses, and which machines ask them, taken out of
 * a Prowlarr capture and out of the *arr rows that name the same indexers.
 *
 * Split out of `capture-fixtures.ts` so it can be unit tested: that script runs
 * a top-level `loadConfig()` on import.
 */
import { ANONYMOUS_URL, isRow, replaceIfString, type Row } from './redact.ts';

/** What Prowlarr appends to the name of an indexer it syncs to an *arr. */
const SYNCED = /\s\(Prowlarr\)$/;

/** One spelling per indexer: a `sortName` is lower case, without punctuation or a leading article. */
const keyOf = (name: string): string =>
    name
        .replace(SYNCED, '')
        .toLowerCase()
        .replace(/^(?:the|an?)\s+/, '')
        .replace(/[^\p{L}\p{N}]+/gu, '');

const isUrl = (value: unknown): boolean => typeof value === 'string' && /^(?:https?:\/\/|magnet:)/i.test(value);

/** Setting values that are the same for every site: unset, masked by Prowlarr, or the default API path. */
const GENERIC_SETTING = /^(?:|\*+|\/api)$/;

/** A text setting can come from the site's own definition and name it: its id, its API host, its help text. */
function settingValue(field: Row): unknown {
    const { name, value } = field;
    if (typeof value !== 'string' || GENERIC_SETTING.test(value)) return value;
    if (isUrl(value)) return ANONYMOUS_URL;
    return name === 'definitionFile' ? 'Definition' : 'Value';
}

const mapList = (value: unknown, fn: (row: Row) => Row): unknown =>
    Array.isArray(value) ? value.map((row: unknown) => (isRow(row) ? fn(row) : row)) : value;

/** Every URL-valued field of a row, replaced whole: the path and query can name the site as well as the host does. */
const withoutUrls = (row: Row): Row => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, isUrl(v) ? ANONYMOUS_URL : v]));

/** One instance per run, so an indexer or a client keeps its stand-in in every fixture that names it. */
export class IndexerScrubber {
    readonly #numbers = new Map<string, number>();
    readonly #clients = new Map<string, string>();
    #count = 0;

    /** The number of the indexer any of `names` or `id` belongs to, a new one at first sight. */
    #number(names: unknown[], id?: unknown): number {
        const keys = names.filter(n => typeof n === 'string').map(n => `name:${keyOf(n)}`);
        if (typeof id === 'number') keys.unshift(`id:${id}`);
        const known = keys.map(k => this.#numbers.get(k)).find(n => n !== undefined);
        const n = known ?? ++this.#count;
        for (const k of keys) if (!this.#numbers.has(k)) this.#numbers.set(k, n);
        return n;
    }

    #client(name: string): string {
        if (!this.#clients.has(name)) this.#clients.set(name, `Client ${this.#clients.size + 1}`);
        return this.#clients.get(name)!;
    }

    #withClient(row: Row): Row {
        return typeof row.host === 'string' ? { ...row, host: this.#client(row.host) } : row;
    }

    /** Prowlarr's `/indexer`. */
    indexers(body: unknown): unknown {
        return mapList(body, row => {
            const n = this.#number([row.sortName, row.name], row.id);
            const out: Row = {
                ...row,
                name: replaceIfString(row.name, `Indexer ${n}`),
                sortName: replaceIfString(row.sortName, `indexer ${n}`),
                description: replaceIfString(row.description, 'An indexer.'),
                definitionName: replaceIfString(row.definitionName, 'Definition'),
                indexerUrls: Array.isArray(row.indexerUrls) ? [ANONYMOUS_URL] : row.indexerUrls,
                legacyUrls: Array.isArray(row.legacyUrls) ? [] : row.legacyUrls,
                infoLink: replaceIfString(row.infoLink, ANONYMOUS_URL),
                fields: mapList(row.fields, field => ('value' in field ? { ...field, value: settingValue(field) } : field))
            };
            return out;
        });
    }

    /** Prowlarr's `/indexerstats`: its indexers, and the machines that queried them. */
    stats(body: unknown): unknown {
        if (!isRow(body)) return body;
        return {
            ...body,
            indexers: mapList(body.indexers, row => ({
                ...row,
                indexerName: replaceIfString(row.indexerName, `Indexer ${this.#number([row.indexerName], row.indexerId)}`)
            })),
            hosts: mapList(body.hosts, row => this.#withClient(row))
        };
    }

    /** Prowlarr's `/history`: `data` names the client and holds the URL that was asked. */
    history(body: unknown): unknown {
        if (!isRow(body)) return body;
        return {
            ...body,
            records: mapList(body.records, row => (isRow(row.data) ? { ...row, data: this.#withClient(withoutUrls(row.data)) } : row))
        };
    }

    /** Prowlarr's `/search`. */
    search(body: unknown): unknown {
        return mapList(body, row => this.#named(withoutUrls(row), row.indexerId));
    }

    /** A paged *arr answer (queue, blocklist) whose records name the indexer a release came from. */
    arrRecords(body: unknown): unknown {
        return isRow(body) ? { ...body, records: mapList(body.records, row => this.#named(row)) } : body;
    }

    /** The stand-in for one indexer name. */
    name(name: string, id?: unknown): string {
        return `Indexer ${this.#number([name], id)}${SYNCED.exec(name)?.[0] ?? ''}`;
    }

    #named(row: Row, id?: unknown): Row {
        return typeof row.indexer === 'string' ? { ...row, indexer: this.name(row.indexer, id) } : row;
    }
}
