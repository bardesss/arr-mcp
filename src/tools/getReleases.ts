import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { INSTANCE_PARAM_DESCRIPTION, resolveInstance } from './resolveInstance.ts';
import type { ServiceId } from '../config/schema.ts';
import { serviceOf } from '../config/schema.ts';
import { ServiceError } from '../core/errors.ts';
import { guidForText, unfence } from '../core/fence.ts';
import { DetailSchema, LimitSchema, OffsetSchema, PagedOutputSchema, READ_ONLY, applyLimit, listText, toolInput, type DetailLevel } from '../core/shape.ts';
import { RELEASE_SEARCH_TIMEOUT_MS } from '../services/arrRelease.ts';
import { hasReleaseSearch, type ReleaseCandidate, type ReleaseScope, type ReleaseSearchCapable, type ServiceAdapter } from '../services/types.ts';
import { managedIdByTitle } from './byTitle.ts';
import type { LibraryLoader } from './library.ts';

type GetReleasesResult = {
    items: ReleaseCandidate[];
    total: number;
    returned: number;
    offset: number;
    truncated: boolean;
    degraded: string[];
    /** Everything the search found, before the filters; `total` is what matched them. */
    counts: Record<string, number>;
    /** Set when the rows come from an earlier search, or when no release matched the filters. */
    note?: string;
};

/**
 * How long one search answers the calls after it. A search takes 15 seconds or
 * more, and without this every page and every other filter ran it again (#860).
 * grab_release never reads this: it runs its own search before it grabs.
 */
const REUSE_MS = 5 * 60_000;

type Search = { key: string; items: Promise<ReleaseCandidate[]>; doneAt?: number };

/**
 * Only the last search per adapter, since one can hold over a thousand rows and
 * a caller pages or filters one item at a time. Keyed on the adapter itself, so
 * a config reload, which builds new ones, starts empty.
 */
const lastSearch = new WeakMap<ServiceAdapter, Search>();

async function searchOrReuse(
    adapter: ServiceAdapter & ReleaseSearchCapable,
    scope: ReleaseScope
): Promise<{ items: ReleaseCandidate[]; ageMs?: number }> {
    const key = JSON.stringify([scope.id, scope.season, scope.episode, scope.album]);
    const last = lastSearch.get(adapter);
    if (last?.key === key && (last.doneAt === undefined || Date.now() - last.doneAt < REUSE_MS)) {
        const items = await last.items;
        return { items, ageMs: Date.now() - (last.doneAt ?? Date.now()) };
    }

    const search: Search = { key, items: adapter.findReleases(scope) };
    lastSearch.set(adapter, search);
    const forget = () => {
        if (lastSearch.get(adapter) === search) lastSearch.delete(adapter);
    };
    try {
        const items = await search.items;
        search.doneAt = Date.now();
        // An empty answer can be an indexer that was down, so it is asked again.
        if (items.length === 0) forget();
        return { items };
    } catch (err) {
        forget();
        throw err;
    }
}

/** Lower case, without accents or apostrophes, and every separator a space: release names use dots where people type spaces. */
const words = (value: string): string =>
    value
        .normalize('NFD')
        .toLowerCase()
        .replace(/[\p{M}'’]/gu, '')
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();

function titleFilter(wanted: readonly string[]): (r: ReleaseCandidate) => boolean {
    const terms = wanted.map(words);
    if (terms.includes('')) throw new Error('Each `title_contains` entry needs a letter or digit: an empty one would match every release.');
    return r => {
        const name = words(unfence(r.title));
        return terms.some(t => name.includes(t));
    };
}

/**
 * A quality's whole name, or a resolution. Not a part of a name: `Bluray-1080p`
 * must not bring in Sonarr's `Bluray-1080p Remux`.
 */
function qualityFilter(wanted: readonly string[]): (r: ReleaseCandidate) => boolean {
    const asked = wanted.map(w => {
        const q = w.trim().toLowerCase();
        return q === '4k' ? '2160p' : q.replace(/^\d{3,4}$/, '$&p');
    });
    return r => {
        const quality = r.quality?.toLowerCase();
        if (quality === undefined) return false;
        const parts = quality.split(/[^a-z0-9]+/);
        return asked.some(a => a === quality || (/^\d{3,4}[pi]$/.test(a) && parts.includes(a)));
    };
}

/** `WEBDL-1080p (12), Bluray-1080p (3)`, most common first. */
function qualitiesOf(items: readonly ReleaseCandidate[]): string {
    const tally = new Map<string, number>();
    for (const { quality } of items) {
        const name = quality === undefined || quality === '' ? 'unknown' : quality;
        tally.set(name, (tally.get(name) ?? 0) + 1);
    }
    return [...tally]
        .sort((a, b) => b[1] - a[1])
        .map(([name, n]) => `${name} (${n})`)
        .join(', ');
}

/**
 * `guid` and `indexerId` are grab-plumbing, same as get_history's fields of
 * the same name, useful only to grab_release, not to reading. `516 of
 * 516 rejected` (a real capture) can also mean 516 rejection strings, which
 * is most of this response's weight, so `rejections` is trimmed alongside
 * them below `full`; `rejected` alone survives. `minimal` keeps only what a
 * quick scan needs: what it is, where it came from, and whether it was
 * rejected.
 */
const project = (r: ReleaseCandidate, detail: DetailLevel): ReleaseCandidate => {
    if (detail === 'minimal') {
        return {
            service: r.service,
            indexer: r.indexer,
            title: r.title,
            rejected: r.rejected,
            ...(r.quality === undefined ? {} : { quality: r.quality })
        };
    }
    if (detail === 'full') return r;
    const { guid: _guid, indexerId: _indexerId, rejections: _rejections, ...rest } = r;
    return rest;
};

/**
 * One candidate release as a line.
 *
 * The title is uploader-chosen and keeps its fence. `rejected` comes early and
 * always: a rejected release that reads like an available one is how a model
 * ends up telling someone to grab something the *arr has already refused.
 *
 * `indexer_id` and `guid` go in whenever the item still has them, which
 * `project` allows only at `detail: full`. They are what grab_release binds
 * to, and a client that drops `structuredContent` (#234) otherwise sees the
 * release it wants with no way to name it (#507). They sit next to the
 * indexer rather than at the end, where they would run on from the free-text
 * rejections. The guid goes through `guidForText`: bare when it is shaped
 * like an id, which grab_release compares verbatim, and fenced otherwise.
 */
export function releaseLine(release: ReleaseCandidate): string {
    const ids = [
        ...(release.indexerId === undefined ? [] : [`indexer_id ${release.indexerId}`]),
        ...(release.guid === undefined ? [] : [`guid ${guidForText(release.guid, release.service)}`])
    ];
    const indexer = ids.length === 0 ? release.indexer : `${release.indexer} [${ids.join(', ')}]`;
    const facts = [release.rejected ? 'REJECTED' : 'available', indexer];
    if (release.quality !== undefined && release.quality !== '') facts.push(release.quality);
    if (release.seeders !== undefined) facts.push(`${release.seeders} seeders`);
    if (release.downloads !== undefined) facts.push(`${release.downloads} downloads`);
    if (release.rejected && release.rejections !== undefined && release.rejections.length > 0) {
        facts.push(release.rejections.join('; '));
    }

    return `${release.title}: ${facts.join(', ')}`;
}

export async function buildGetReleases(
    adapters: readonly ServiceAdapter[],
    opts: {
        service: ServiceId;
        instance?: string;
        id: string;
        season?: number;
        episode?: string;
        album?: string;
        title_contains?: readonly string[];
        quality?: readonly string[];
        detail: DetailLevel;
        limit: number;
        offset?: number;
    }
): Promise<GetReleasesResult> {
    const adapter = resolveInstance(adapters, opts.service, opts.instance);
    // A valid, configured service with no release search (everything but the
    // *arrs) must refuse rather than answer empty; an empty list reads as
    // "nothing is out there", a different and more misleading claim than
    // "this service cannot answer that".
    if (!hasReleaseSearch(adapter)) {
        throw new ServiceError('NotFound', adapter.id, `${adapter.id} cannot search for releases`, {
            remedy: 'Only radarr, sonarr, whisparr, lidarr and shelfmark can answer get_releases.'
        });
    }
    // Built first, so a filter that is refused costs no search.
    const named = opts.title_contains === undefined ? () => true : titleFilter(opts.title_contains);
    const ofQuality = opts.quality === undefined ? () => true : qualityFilter(opts.quality);

    const { items, ageMs } = await searchOrReuse(adapter, {
        id: opts.id,
        ...(opts.season === undefined ? {} : { season: opts.season }),
        ...(opts.episode === undefined ? {} : { episode: opts.episode }),
        ...(opts.album === undefined ? {} : { album: opts.album })
    });

    const byName = items.filter(named);
    const matches = byName.filter(ofQuality);

    const notes: string[] = [];
    if (matches.length === 0 && items.length > 0) {
        // What there is instead, so an empty answer does not read as "nothing exists".
        notes.push(
            byName.length > 0 && opts.title_contains !== undefined
                ? `${byName.length} matched \`title_contains\`, in these qualities: ${qualitiesOf(byName)}.`
                : `Qualities found: ${qualitiesOf(items)}.`
        );
    }
    if (ageMs !== undefined) {
        const minutes = Math.round(ageMs / 60_000);
        notes.push(`Reuses the search from ${minutes === 0 ? 'less than a minute' : `${minutes} min`} ago.`);
    }

    const shaped = applyLimit(matches, opts.limit, opts.offset);
    return {
        ...shaped,
        items: shaped.items.map(i => project(i, opts.detail)),
        degraded: [],
        counts: { [adapter.id]: items.length },
        ...(notes.length === 0 ? {} : { note: notes.join(' ') })
    };
}

export function releasesSummary(result: GetReleasesResult, service: string, id: string, adapterId: string, filtered: boolean): string {
    const rejected = result.items.filter(r => r.rejected).length;
    const head = filtered
        ? `${result.total} of ${result.counts[adapterId] ?? result.total} releases match for ${service} ${id}` +
          (result.returned < result.total ? `, ${result.returned} returned` : '')
        : `${result.returned} of ${result.total} release${result.returned === 1 ? '' : 's'} for ${service} ${id}`;
    return (
        head +
        (rejected > 0 ? `; ${rejected} rejected (see each row's \`rejections\`).` : '.') +
        (result.note === undefined ? '' : ` ${result.note}`)
    );
}

const GetReleasesInput = toolInput({
    service: serviceOf(['radarr', 'sonarr', 'whisparr', 'lidarr', 'shelfmark']),
    instance: z.string().optional().describe(INSTANCE_PARAM_DESCRIPTION),
    title: z
        .string()
        .min(1)
        .optional()
        .describe('A film or series title in place of `id`. A title two items match equally is refused with both ids.'),
    id: z
        .string()
        .min(1)
        .optional()
        .describe(
            'The movie, series or artist id: `acquisition.id` on a get_library or get_media_details record. On shelfmark, the id of a search_media `source: "discover"` row whose kind is book.'
        ),
    season: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe(
            '[[sonarr|whisparr: {{and: sonarr=Sonarr; whisparr=Whisparr}} only: one season.]] [[whisparr: On Whisparr a season is a release year.]] [[radarr: Refused against Radarr.]]'
        ),
    episode: z
        .string()
        .min(1)
        .optional()
        .describe(
            '[[sonarr|whisparr: {{and: sonarr=Sonarr; whisparr=Whisparr}} only: one {{or: sonarr=episode; whisparr=scene}} id from get_media_details with episodes, as an integer string. Searches it alone, far faster than a season. Not with `season`.]]'
        ),
    album: z
        .string()
        .min(1)
        .optional()
        .describe(
            '[[lidarr: Lidarr only: one album id of the artist `id`, as an integer string (from get_media_details at `detail: "full"`). Searches that album alone. Refused elsewhere.]]'
        ),
    title_contains: z
        .array(z.string().min(1))
        .min(1)
        .optional()
        .describe('Only releases with any of these in the name, such as `extended`.'),
    quality: z
        .array(z.string().min(1))
        .min(1)
        .optional()
        .describe('Only these qualities: names such as `WEBDL-1080p`, or resolutions such as `1080p`.'),
    detail: DetailSchema,
    limit: LimitSchema,
    offset: OffsetSchema
});

export function registerGetReleases(
    server: McpServer,
    adapters: readonly ServiceAdapter[],
    /** Resolves `title`. Absent in tests that only ever pass an id. */
    loader?: LibraryLoader
): void {
    server.registerTool(
        'get_releases',
        {
            title: 'Interactive search results',
            annotations: READ_ONLY,
            description:
                `Runs the interactive search an *arr's own UI runs and returns every candidate, rejected ones included with their \`rejections\` (often because the library already holds an equal or better file). trigger_search cannot show what was found; this can, and its \`guid\` and \`indexerId\` (at \`detail: "full"\`) are what grab_release takes. **Slow**: every indexer is polled synchronously, 15 seconds or more is normal and the timeout is ${(RELEASE_SEARCH_TIMEOUT_MS / 1000).toFixed(0)}s. A long wait is not a hang: do not retry. The next page or another filter within 5 minutes reuses the search. [[sonarr|whisparr: Needs \`season\` or \`episode\`; \`episode\` is a single search.]] [[lidarr: On Lidarr \`id\` is the artist, so pass \`album\`, since a whole artist can return over a thousand rows.]] [[radarr: \`season\` is refused on Radarr.]] \`seeders\` is absent, not zero, on usenet. [[shelfmark: For a book, \`service: "shelfmark"\` with a book id from search_media \`source: "discover"\`.]] Field reference: arr://docs/get_releases.`,
            outputSchema: PagedOutputSchema,
            inputSchema: GetReleasesInput
        },
        async ({ service, instance, title, id: given, season, episode, album, title_contains, quality, detail, limit, offset }) => {
            if ((given === undefined) === (title === undefined)) throw new Error('Pass either `id` or `title`, not both.');
            let id: string;
            if (given !== undefined) id = given;
            else if (loader === undefined) throw new Error('`title` cannot be resolved here; pass `id`.');
            else id = await managedIdByTitle(adapters, loader, title as string, resolveInstance(adapters, service, instance).id);
            const result = await buildGetReleases(adapters, {
                service,
                ...(instance === undefined ? {} : { instance }),
                id,
                ...(season === undefined ? {} : { season }),
                ...(episode === undefined ? {} : { episode }),
                ...(album === undefined ? {} : { album }),
                ...(title_contains === undefined ? {} : { title_contains }),
                ...(quality === undefined ? {} : { quality }),
                detail,
                limit,
                offset
            });
            const summary = releasesSummary(
                result,
                service,
                id,
                resolveInstance(adapters, service, instance).id,
                title_contains !== undefined || quality !== undefined
            );

            return { content: [{ type: 'text', text: listText(summary, result.items, releaseLine) }], structuredContent: result };
        }
    );
}
