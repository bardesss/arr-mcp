import type { McpServer } from '@modelcontextprotocol/server';
import { DOWNLOAD_CLIENTS, KINDS_KEY, SERVICES_KEY, VALUES_KEY, type ServiceId } from '../config/schema.ts';
import type { LibraryKind } from '../core/resolver.ts';

/**
 * Shapes what `tools/list` sends, at registration time (#518).
 *
 * Every byte of every tool's name, description and schemas sits in the
 * client's context on every session, so this trims what tells a model
 * nothing and what does not apply to this stack:
 *
 * - `$schema`, the same dialect URL on every schema;
 * - the ±2^53 bounds zod writes on a bare `.int()`, which read like real limits;
 * - on output schemas, field descriptions: `arr://docs/<tool>` and the results
 *   carry those, and Claude Code does not show output schemas to the model;
 * - on a `kind` field, every kind no configured service holds (`KIND_SERVICES`);
 * - on an enum marked with `VALUES_KEY`, each value none of its services is configured for;
 * - on a `service` field built with `serviceOf`, every service the tool does
 *   not take and, when anything is configured, every service that is not;
 * - in a description, `{{and: lidarr=Lidarr; …}}` items whose service is not
 *   configured, and text wrapped in `[[lidarr|whisparr: …]]` when none of
 *   the services it names is configured;
 * - the write tools in `TOOL_SERVICES` none of whose services is configured,
 *   and with `tools.hide_unusable` the reads too.
 *
 * Only what a client reads changes. Validation still accepts every service id,
 * so a wrong one gets the tool's own refusal with its remedy, and the zod
 * objects the tools hold are untouched.
 *
 * With nothing configured (a fresh install, most tests) every service counts
 * as present: there is no stack to tailor to yet.
 */

export type SurfaceOptions = {
    /** The service types this config has at least one instance of. */
    configured: ReadonlySet<ServiceId>;
    /** `tools.hide_unusable`. */
    hideUnusable: boolean;
};

/**
 * Tools that do nothing without one of these services. A write is hidden when
 * none is configured, a read only with `tools.hide_unusable`. A tool that is
 * not listed always shows: the merged reads, the lookups and `diagnose_media`
 * answer something on any stack.
 */
export const TOOL_SERVICES: Readonly<Record<string, readonly ServiceId[]>> = {
    get_subtitles: ['bazarr'],
    trigger_subtitle_search: ['bazarr'],
    get_indexers: ['prowlarr'],
    manage_indexer: ['prowlarr'],
    delete_indexer: ['prowlarr'],
    update_book: ['grimmory'],
    import_download: ['radarr', 'sonarr', 'lidarr', 'nzbget', 'grimmory'],
    sync_database: ['profilarr'],
    get_requests: ['seerr'],
    respond_to_request: ['seerr'],
    delete_request: ['seerr'],
    blocklist_media: ['seerr', 'radarr', 'sonarr', 'lidarr'],
    request_media: ['seerr'],
    pause_downloads: DOWNLOAD_CLIENTS,
    retry_download: ['sabnzbd', 'nzbget', 'shelfmark'],
    get_playback: ['jellyfin', 'emby', 'plex'],
    set_watched: ['jellyfin', 'emby', 'grimmory'],
    get_metadata_issues: ['jellyfin', 'emby', 'plex', 'grimmory'],
    fix_metadata: ['jellyfin', 'emby', 'plex', 'grimmory', 'lidarr'],
    get_profile_issues: ['radarr', 'sonarr', 'whisparr'],
    fix_profile: ['radarr', 'sonarr', 'whisparr'],
    get_instance_options: ['radarr', 'sonarr', 'whisparr', 'lidarr'],
    get_wanted: ['radarr', 'sonarr', 'lidarr'],
    get_calendar: ['radarr', 'sonarr', 'whisparr', 'lidarr'],
    get_blocklist: ['radarr', 'sonarr', 'whisparr', 'lidarr'],
    remove_blocklist_item: ['radarr', 'sonarr', 'whisparr', 'lidarr'],
    mark_history_failed: ['radarr', 'sonarr', 'whisparr', 'lidarr'],
    manage_tag: ['radarr', 'sonarr', 'lidarr'],
    trigger_search: ['radarr', 'sonarr', 'whisparr', 'lidarr'],
    add_media: ['radarr', 'sonarr', 'whisparr', 'lidarr', 'shelfmark'],
    trigger_scan: ['radarr', 'sonarr', 'whisparr', 'lidarr', 'jellyfin', 'emby', 'plex', 'grimmory', 'prowlarr'],
    remove_queue_item: ['radarr', 'sonarr', 'whisparr', 'lidarr', 'sabnzbd', 'nzbget', 'transmission', 'qbittorrent', 'deluge', 'shelfmark', 'grimmory'],
    set_monitoring: ['sonarr', 'whisparr', 'lidarr'],
    delete_episode_files: ['sonarr', 'whisparr'],
    update_media: ['radarr', 'sonarr', 'lidarr'],
    delete_media: ['radarr', 'sonarr', 'whisparr', 'lidarr', 'grimmory'],
    get_releases: ['radarr', 'sonarr', 'whisparr', 'lidarr', 'shelfmark'],
    grab_release: ['radarr', 'sonarr', 'whisparr', 'lidarr', 'shelfmark', 'transmission', 'qbittorrent', 'deluge'],
    recheck_torrents: ['qbittorrent'],
    add_torrent: ['qbittorrent'],
    set_torrent_location: ['qbittorrent'],
    rename_torrent_file: ['qbittorrent'],
    set_torrent_category: ['qbittorrent'],
    reannounce_torrent: ['qbittorrent'],
    add_nzb: ['sabnzbd'],
    get_client_settings: ['sabnzbd'],
    update_client_settings: ['sabnzbd']
};

/** The services that hold each kind. A `kind` field lists only the kinds a configured service holds. */
export const KIND_SERVICES: Readonly<Record<LibraryKind, readonly ServiceId[]>> = {
    movie: ['radarr'],
    series: ['sonarr', 'whisparr'],
    artist: ['lidarr'],
    book: ['shelfmark', 'grimmory']
};

const SAFE_INT = Number.MAX_SAFE_INTEGER;

/** `[[lidarr|whisparr: text]]`: the text applies only with one of those services. */
const SCOPED = /\[\[([a-z|]+): ((?:[^\]]|\](?!\]))*)\]\]/g;

const present = (services: readonly string[], opts: SurfaceOptions): boolean =>
    opts.configured.size === 0 || services.some(s => opts.configured.has(s as ServiceId));

/** Whether a tool is listed to the client: false when none of its services is configured and it is a write or `hide_unusable` is on. */
export function toolUsable(name: string, opts: SurfaceOptions, write = false): boolean {
    const needs = TOOL_SERVICES[name];
    return !((write || opts.hideUnusable) && opts.configured.size > 0 && needs !== undefined && !present(needs, opts));
}

/**
 * `{{and: radarr=Radarr; sonarr|whisparr=Sonarr}}`: a list whose items each
 * apply only with their services, joined as English ("A, B and C"; `or` for
 * "A, B or C"). An item keyed `*` is always kept, and one keyed `else` stands
 * in when no scoped item applies. An item's text holds no `;`, `=` or `}}`.
 */
const SCOPED_LIST = /\{\{(and|or): ([^}]*)\}\}/g;

function scopeList(word: string, items: string, opts: SurfaceOptions): string {
    const pairs = items.split(';').map(item => {
        const [services = '', label = ''] = item.trim().split('=');
        return { services, label: label.trim() };
    });
    // `*` is kept on every stack; `else` stands in when nothing else applies.
    const fallback = pairs.find(p => p.services === 'else')?.label;
    const scoped = pairs.filter(p => p.services !== 'else' && p.services !== '*' && present(p.services.split('|'), opts));
    const always = pairs.filter(p => p.services === '*');
    const kept = [...(scoped.length === 0 && fallback !== undefined ? [fallback] : scoped.map(p => p.label)), ...always.map(p => p.label)];
    return kept.length < 2 ? (kept[0] ?? '') : `${kept.slice(0, -1).join(', ')} ${word} ${kept.at(-1)}`;
}

/** Resolves the `[[…]]` scopes and `{{and|or: …}}` lists in one piece of text. */
export function scopeText(text: string, opts: SurfaceOptions): string {
    return text
        .replace(SCOPED_LIST, (_, word: string, items: string) => scopeList(word, items, opts))
        .replace(SCOPED, (_, list: string, body: string) => (present(list.split('|'), opts) ? body : ''))
        .replace(/ {2,}/g, ' ')
        .replace(/ +([.,;:])/g, '$1')
        .trim();
}

type Node = Record<string, unknown>;
const isNode = (v: unknown): v is Node => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Keywords whose value is one schema. */
const ONE = ['items', 'additionalProperties', 'not', 'contains', 'propertyNames', 'unevaluatedProperties', 'if', 'then', 'else'];
/** Keywords whose value is a list of schemas. */
const LIST = ['anyOf', 'oneOf', 'allOf', 'prefixItems'];
/** Keywords whose value maps names to schemas. */
const MAP = ['properties', 'patternProperties', '$defs', 'definitions'];

/** True when a schema's description is nothing but `[[…]]` scopes, and none of them applies. */
function whollyScoped(schema: unknown, opts: SurfaceOptions): boolean {
    if (!isNode(schema) || typeof schema['description'] !== 'string') return false;
    const text = schema['description'];
    return text.replace(SCOPED, '').trim() === '' && scopeText(text, opts) === '';
}

/**
 * A narrowed enum can lose the field's default (blocklist_media defaults to
 * seerr on a stack without Seerr). Advertising it would have a client omit the
 * field and be refused, so the field is asked for instead.
 */
function unsetLostDefaults(object: Node): void {
    const props = object['properties'] as Record<string, unknown>;
    for (const [name, prop] of Object.entries(props)) {
        if (!isNode(prop) || !('default' in prop) || !Array.isArray(prop['enum']) || prop['enum'].includes(prop['default'])) continue;
        const { default: _lost, ...rest } = prop;
        props[name] = rest;
        const required = Array.isArray(object['required']) ? (object['required'] as unknown[]) : [];
        if (!required.includes(name)) object['required'] = [...required, name];
    }
}

export function leanJsonSchema(schema: unknown, io: 'input' | 'output', opts: SurfaceOptions, root = true): unknown {
    if (!isNode(schema)) return schema;
    const out: Node = { ...schema };

    if (root) delete out['$schema'];
    if (io === 'output' && !root) delete out['description'];
    if (typeof out['description'] === 'string') {
        const text = scopeText(out['description'], opts);
        if (text === '') delete out['description'];
        else out['description'] = text;
    }
    if (out['maximum'] === SAFE_INT) delete out['maximum'];
    if (out['minimum'] === -SAFE_INT) delete out['minimum'];

    const services = out[SERVICES_KEY];
    if (Array.isArray(services)) {
        if (Array.isArray(out['enum'])) {
            const taken = (out['enum'] as unknown[]).filter(v => services.includes(v));
            const here = taken.filter(v => opts.configured.has(v as ServiceId));
            // A tool none of whose services is configured still names them:
            // an empty enum would make every call unwritable.
            out['enum'] = opts.configured.size === 0 || here.length === 0 ? taken : here;
        }
        delete out[SERVICES_KEY];
    }
    if (out[KINDS_KEY] === true) {
        if (Array.isArray(out['enum'])) {
            const held = (out['enum'] as unknown[]).filter(k => present(KIND_SERVICES[k as LibraryKind] ?? [], opts));
            // A stack whose services hold no kind (download clients, Seerr)
            // keeps them all: an empty enum would make the field unwritable.
            if (held.length > 0) out['enum'] = held;
        }
        delete out[KINDS_KEY];
    }
    const values = out[VALUES_KEY];
    if (isNode(values)) {
        if (Array.isArray(out['enum'])) {
            // A value with no entry applies on every stack, so the enum never empties.
            out['enum'] = (out['enum'] as unknown[]).filter(v => {
                const needs = values[String(v)];
                return !Array.isArray(needs) || present(needs as string[], opts);
            });
        }
        delete out[VALUES_KEY];
    }

    for (const key of ONE) if (isNode(out[key])) out[key] = leanJsonSchema(out[key], io, opts, false);
    for (const key of LIST) {
        if (Array.isArray(out[key])) out[key] = (out[key] as unknown[]).map(s => leanJsonSchema(s, io, opts, false));
    }
    for (const key of MAP) {
        const map = out[key];
        if (!isNode(map)) continue;
        // A property whose whole description is scoped to a service this stack
        // does not run is left out, unless the call has to pass it: a field a
        // client cannot see is a field it omits, and the zod object still
        // requires it, so the call is refused for a field it was never offered
        // (#733). Validation is unchanged either way: the zod object is
        // untouched, so a call that names a left-out field is still checked.
        const needed = Array.isArray(out['required']) ? (out['required'] as unknown[]) : [];
        const gone = key === 'properties' ? Object.keys(map).filter(k => !needed.includes(k) && whollyScoped(map[k], opts)) : [];
        out[key] = Object.fromEntries(
            Object.entries(map)
                .filter(([k]) => !gone.includes(k))
                .map(([k, s]) => [k, leanJsonSchema(s, io, opts, false)])
        );
        if (key === 'properties' && io === 'input') unsetLostDefaults(out);
    }
    return out;
}

type JsonSchemaHook = Record<'input' | 'output', (o: unknown) => unknown>;
type Standard = { jsonSchema?: JsonSchemaHook } & Record<string, unknown>;

/**
 * A view of `schema` whose JSON form is trimmed. Built per registration on top
 * of the shared schema object rather than by changing it: the server is built
 * per request from the current config, and many tools share one schema.
 * Everything but the JSON hook is inherited, so parsing and validation are the
 * schema's own.
 */
export function leanSchema<T>(schema: T, opts: SurfaceOptions): T {
    if (!isNode(schema)) return schema;
    const std = schema['~standard'] as Standard | undefined;
    const hook = std?.jsonSchema;
    if (std === undefined || hook === undefined) return schema;
    const view = Object.create(schema) as Node;
    Object.defineProperty(view, '~standard', {
        enumerable: false,
        value: {
            ...std,
            jsonSchema: {
                input: (o: unknown) => leanJsonSchema(hook.input(o), 'input', opts),
                output: (o: unknown) => leanJsonSchema(hook.output(o), 'output', opts)
            }
        }
    });
    return view as T;
}

/** Applies all of the above to every tool this server registers from here on. */
export function shapeToolSurface(server: McpServer, opts: SurfaceOptions): McpServer {
    const register = server.registerTool.bind(server) as (name: string, config: Record<string, unknown>, cb: unknown) => unknown;
    (server as unknown as { registerTool: typeof register }).registerTool = (name, config, cb) => {
        const write = (config['annotations'] as { readOnlyHint?: boolean } | undefined)?.readOnlyHint === false;
        if (!toolUsable(name, opts, write)) return undefined;
        const description = config['description'];
        return register(
            name,
            {
                ...config,
                ...(typeof description === 'string' ? { description: scopeText(description, opts) } : {}),
                ...(config['inputSchema'] === undefined ? {} : { inputSchema: leanSchema(config['inputSchema'], opts) }),
                ...(config['outputSchema'] === undefined ? {} : { outputSchema: leanSchema(config['outputSchema'], opts) })
            },
            cb
        );
    };
    return server;
}
