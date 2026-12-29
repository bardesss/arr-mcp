import { LIBRARY_TTL_MS, type TtlCache } from '../core/cache.ts';
import { ServiceError } from '../core/errors.ts';
import { fenceText } from '../core/fence.ts';
import type { ServiceHttp } from '../core/http.ts';
import type { AddCandidate, AddMediaOptions, QualityProfile, QualityProfileLimits, RootFolder, Tag } from './types.ts';

/**
 * Adding to Radarr, Sonarr and Whisparr, shared for the same reason the queue
 * read is: they differ only in which noun and which external id they use. The
 * differences are the four values in `ArrAddShape`; everything else (the
 * profile and root-folder lookups, the "is it already there" check, the
 * argument validation) is identical, and writing it twice is how they drift
 * into disagreeing about what adding means. Lidarr adds an artist by its
 * MusicBrainz id with its own lookup and body (`LidarrAdapter.addMedia`), and
 * reads its profiles, root folders and tags here.
 */

type ArrAddShape = {
    /** `movie` or `series`: the REST noun. */
    resource: 'movie' | 'series';
    /** `tmdbId` or `tvdbId`: the field the add posts back. */
    idField: 'tmdbId' | 'tvdbId';
    /** For error prose: which provider's id this service speaks. */
    idLabel: 'tmdb' | 'tvdb';
    /**
     * The lookup URL, built in full. This is the one path in this file that
     * spells out its own `/api/v3` rather than reading `http.apiRoot`: a shape
     * is a module-level constant, so no `http` instance exists to read from.
     * A service on a different root brings its own shape and its own root.
     */
    lookupPath: (id: number) => string;
    /**
     * Radarr's by-id lookup answers a single object; Sonarr's term search
     * answers an array. Not cosmetic: reading one as the other yields
     * undefined and reports a real film as "matched nothing".
     */
    lookupReturnsArray: boolean;
    /** Radarr searches for a movie, Sonarr for missing episodes. */
    searchOption: 'searchForMovie' | 'searchForMissingEpisodes';
};

/**
 * Both services use the term search, and Radarr's dedicated
 * `/movie/lookup/tmdb?tmdbId=` is deliberately **not** used, despite existing
 * and being the more obvious choice.
 *
 * Probed against a live Radarr 6.3.0:
 *
 *   /movie/lookup/tmdb?tmdbId=603 200, one MovieResource
 *   /movie/lookup/tmdb?tmdbId=999999999 500, MovieNotFoundException
 *   /movie/lookup?term=tmdb:603 200, a one-element array
 *   /movie/lookup?term=tmdb:999999999 200, []
 *
 * An unknown id is a **500** on the dedicated endpoint, which `classifyHttpStatus`
 * turns into `UpstreamError`, telling the user Radarr is broken when in fact
 * their id is wrong. The term form answers an empty array, which becomes a
 * clean `NotFound` naming the id. Symmetry with Sonarr, which has no by-id
 * endpoint at all, is a bonus rather than the reason.
 */
export const RADARR_ADD: ArrAddShape = {
    resource: 'movie',
    idField: 'tmdbId',
    idLabel: 'tmdb',
    lookupPath: id => `/api/v3/movie/lookup?term=tmdb:${id}`,
    lookupReturnsArray: true,
    searchOption: 'searchForMovie'
};

export const SONARR_ADD: ArrAddShape = {
    resource: 'series',
    idField: 'tvdbId',
    idLabel: 'tvdb',
    lookupPath: id => `/api/v3/series/lookup?term=tvdb:${id}`,
    lookupReturnsArray: true,
    searchOption: 'searchForMissingEpisodes'
};

/**
 * Sonarr's shape, except the lookup term: probed against a live Whisparr V2
 * instance, `term=tvdb:<id>` (Sonarr's own form) answers `[]` every time.
 * Whisparr V2 renamed the prefix rather than dropping the id path:
 * `SkyHookProxy.SearchForNewSeries` matches on `tpdb:`/`tpdbid:`, not
 * `tvdb:`. That branch is the only one that resolves by exact id: anything
 * else, a bare number included, falls through to a ranked text search
 * against Whisparr's own metadata service, which is under no obligation to
 * rank the right site first.
 */
export const WHISPARR_ADD: ArrAddShape = {
    resource: 'series',
    idField: 'tvdbId',
    idLabel: 'tvdb',
    lookupPath: id => `/api/v3/series/lookup?term=tpdb:${id}`,
    lookupReturnsArray: true,
    searchOption: 'searchForMissingEpisodes'
};

type RawProfile = {
    id?: number;
    name?: string;
    items?: { id?: number; name?: string | null; quality?: { id?: number; name?: string } | null }[] | null;
} & Omit<QualityProfileLimits, 'cutoff'> & { cutoff?: number };
type RawRootFolder = {
    path?: string;
    freeSpace?: number;
    unmappedFolders?: { name?: string }[];
    /** Lidarr only. */
    defaultMetadataProfileId?: number;
};
type RawLookup = { id?: number; title?: string; year?: number; tmdbId?: number; tvdbId?: number };

export async function readQualityProfiles(http: ServiceHttp, service: string): Promise<QualityProfile[]> {
    return readProfiles(http, service, 'qualityprofile');
}

/** Lidarr's second profile type, in the same id-and-name shape. */
export async function readMetadataProfiles(http: ServiceHttp, service: string): Promise<QualityProfile[]> {
    return readProfiles(http, service, 'metadataprofile');
}

async function readProfiles(http: ServiceHttp, service: string, resource: string): Promise<QualityProfile[]> {
    const rows = await http.getArray<RawProfile>(`${http.apiRoot}/${resource}`);
    return rows
        .filter((p): p is RawProfile & { id: number } => typeof p.id === 'number')
        .map(p => {
            const name = p.name ?? `profile ${p.id}`;
            // Raw for matching, fenced for prose: see QualityProfile.
            const limits = limitsOf(p, service);
            return { id: p.id, name, display: fenceText(name, { service, field: 'name' }), ...(limits === undefined ? {} : { limits }) };
        });
}

/** A metadata profile, which has no upgrade rules, answers `undefined`. */
function limitsOf(p: RawProfile, service: string): QualityProfileLimits | undefined {
    if (p.upgradeAllowed === undefined) return undefined;
    // `cutoff` is the id of a quality group or of a single quality. Groups are
    // numbered from 1000, so the two never share an id.
    const item = (p.items ?? []).find(i => (i.id ?? i.quality?.id) === p.cutoff);
    const cutoff = item?.name ?? item?.quality?.name;
    return {
        upgradeAllowed: p.upgradeAllowed,
        ...(cutoff === undefined ? {} : { cutoff: fenceText(cutoff, { service, field: 'cutoff' }) }),
        ...(p.minFormatScore === undefined ? {} : { minFormatScore: p.minFormatScore }),
        ...(p.cutoffFormatScore === undefined ? {} : { cutoffFormatScore: p.cutoffFormatScore }),
        ...(p.minUpgradeFormatScore === undefined ? {} : { minUpgradeFormatScore: p.minUpgradeFormatScore })
    };
}

/**
 * Profile id → fenced name, cached beside the library read so a build costs one
 * extra call rather than one per item. An empty map on failure: a profile list
 * that times out must not take the whole library with it, and the id alone is
 * still worth reporting which profile an item grabs against.
 */
export async function readProfileNames(
    http: ServiceHttp,
    service: string,
    cache: TtlCache
): Promise<Map<number, string>> {
    try {
        const profiles = await cache.get('profiles', LIBRARY_TTL_MS, () => readQualityProfiles(http, service));
        return new Map(profiles.map(p => [p.id, p.display]));
    } catch {
        return new Map();
    }
}

/**
 * Tag id → fenced label, cached beside the library read as the profile names
 * are. `undefined` on failure rather than an empty map: an empty map would
 * read every item as carrying no tags, and `tag: "!keep"` would then list
 * titles that are protected as unprotected (#727). Absent tags are unread.
 */
export async function readTagNames(http: ServiceHttp, service: string, cache: TtlCache): Promise<Map<number, string> | undefined> {
    try {
        const tags = await cache.get('tags', LIBRARY_TTL_MS, () => readTags(http, service));
        return new Map(tags.map(t => [t.id, t.display]));
    } catch {
        return undefined;
    }
}

/** An item's tag ids as labels, in the service's own order. An id the list no longer names is left out. */
export const tagLabels = (ids: readonly number[] | null | undefined, names: ReadonlyMap<number, string>): string[] =>
    (ids ?? []).flatMap(id => {
        const name = names.get(id);
        return name === undefined ? [] : [name];
    });

export async function readRootFolders(http: ServiceHttp, service: string): Promise<RootFolder[]> {
    const rows = await http.getArray<RawRootFolder>(`${http.apiRoot}/rootfolder`);
    return rows
        .filter((r): r is RawRootFolder & { path: string } => typeof r.path === 'string' && r.path !== '')
        .map(r => {
            // The service reports each unmapped folder three ways: `name`,
            // `relativePath` and an absolute `path`. `name` is the one that is
            // not already implied by the root's own path beside it.
            const unmapped = (r.unmappedFolders ?? [])
                .map(u => u.name)
                .filter((n): n is string => typeof n === 'string' && n !== '')
                .map(n => fenceText(n, { service, field: 'unmappedFolder' }));

            return {
                // Raw, because this is what gets posted back as a directory.
                path: r.path,
                // Fenced, because this is what reaches model context as prose.
                display: fenceText(r.path, { service, field: 'path' }),
                ...(typeof r.freeSpace === 'number' ? { freeSpaceBytes: r.freeSpace } : {}),
                ...(unmapped.length === 0 ? {} : { unmappedFolders: unmapped }),
                // An id of 0 names no profile.
                ...(typeof r.defaultMetadataProfileId === 'number' && r.defaultMetadataProfileId > 0
                    ? { defaultMetadataProfileId: r.defaultMetadataProfileId }
                    : {})
            };
        });
}

export async function readTags(http: ServiceHttp, service: string): Promise<Tag[]> {
    const rows = await http.getArray<{ id?: number; label?: string }>(`${http.apiRoot}/tag`);
    return rows
        .filter((t): t is { id: number; label: string } => typeof t.id === 'number' && typeof t.label === 'string')
        .map(t => ({ id: t.id, label: t.label, display: fenceText(t.label, { service, field: 'label' }) }));
}

/**
 * The *arr stores the label in lower case and answers the existing tag when it
 * already has one by that name (`TagService.Add`), so a tag made since the
 * preview is reused rather than doubled.
 */
export async function createTag(http: ServiceHttp, service: string, label: string): Promise<Tag> {
    const made = await http.post<{ id?: number; label?: string } | null>(`${http.apiRoot}/tag`, { label });
    if (typeof made?.id !== 'number') {
        throw new ServiceError('UpstreamError', service, `answered the new tag "${label}" without an id`, {
            remedy: 'It may exist now: get_instance_options lists the tags.'
        });
    }
    const stored = made.label ?? label;
    return { id: made.id, label: stored, display: fenceText(stored, { service, field: 'label' }) };
}

/**
 * The single lookup both the preview and the write are built from. Returns the
 * service's own raw payload alongside the fenced summary, because the add has
 * to post the former back and the preview has to show the latter, and doing
 * the lookup twice to get both would be two chances for them to disagree about
 * what is being added.
 */
async function lookupRaw(
    http: ServiceHttp,
    service: string,
    shape: ArrAddShape,
    externalId: string
): Promise<{ raw: RawLookup; candidate: AddCandidate }> {
    const numeric = Number(externalId);
    if (!Number.isInteger(numeric) || numeric <= 0) {
        throw new ServiceError('NotFound', service, `"${externalId}" is not a ${shape.idLabel} id`, {
            remedy: `${service} adds by ${shape.idLabel} id, which is a positive integer. search_media \`source: "discover"\` returns one under \`ids.${shape.idLabel}\`.`
        });
    }

    const notFound = new ServiceError('NotFound', service, `${shape.idLabel} id ${numeric} matched nothing`, {
        remedy: `Check the id with search_media \`source: "discover"\`. ${service} resolves this against its own metadata provider, so an id that is right for the other service will not match here: Radarr takes TMDB, Sonarr takes TVDB.`
    });

    const path = shape.lookupPath(numeric);
    const first = shape.lookupReturnsArray ? (await http.getArray<RawLookup>(path))[0] : await http.get<RawLookup>(path);
    // A term search ranks by title, not by id: the top hit is not
    // guaranteed to be the id that was asked for. Trusting it anyway is how
    // Whisparr's ranked-text fallback (see WHISPARR_ADD) could have stored a
    // different site's title, images and folder under the requested id.
    if (first === undefined || first.title === undefined || first[shape.idField] !== numeric) throw notFound;

    return {
        raw: first,
        candidate: {
            title: fenceText(first.title, { service, field: 'title' }),
            ...(first.year === undefined || first.year === 0 ? {} : { year: first.year }),
            ids: {
                ...(typeof first.tmdbId === 'number' && first.tmdbId > 0 ? { tmdb: first.tmdbId } : {}),
                ...(typeof first.tvdbId === 'number' && first.tvdbId > 0 ? { tvdb: first.tvdbId } : {})
            },
            // A lookup for something not in the library carries no `id` at all
            // (verified live against Radarr and Sonarr, and matching the
            // recorded fixtures), so an id here means it is already added: a
            // no-op, not an error. The `> 0` also rules out a zero, which some
            // builds are reported to send instead of omitting the field.
            ...(typeof first.id === 'number' && first.id > 0 ? { existingId: first.id } : {})
        }
    };
}

export async function lookupArrForAdd(
    http: ServiceHttp,
    service: string,
    shape: ArrAddShape,
    externalId: string
): Promise<AddCandidate> {
    return (await lookupRaw(http, service, shape, externalId)).candidate;
}

export async function addArrMedia(
    http: ServiceHttp,
    service: string,
    shape: ArrAddShape,
    opts: AddMediaOptions
): Promise<{ id: number; title: string }> {
    const { raw, candidate } = await lookupRaw(http, service, shape, opts.externalId);

    if (candidate.existingId !== undefined) {
        // Reached only when something was added between the preview and the
        // confirmation. Posting anyway creates a duplicate entry, so it fails.
        throw new ServiceError('UpstreamError', service, `that ${shape.resource} is already in ${service}`, {
            remedy: 'It was added between the preview and the confirmation, so nothing was changed here.'
        });
    }

    // Built from the service's own raw lookup payload, not from the fenced
    // candidate: the fence exists for model context, and a title carrying
    // escaped angle brackets is not what anyone wants stored in their library.
    const body: Record<string, unknown> = {
        ...raw,
        [shape.idField]: Number(opts.externalId),
        qualityProfileId: opts.qualityProfileId,
        rootFolderPath: opts.rootFolderPath,
        monitored: opts.monitored,
        addOptions: {
            [shape.searchOption]: opts.searchNow,
            // Sonarr works out the per-season flags from this itself, which is
            // why the mode is passed through rather than expanded here.
            ...(opts.monitor === undefined ? {} : { monitor: opts.monitor })
        }
    };

    // Sonarr stores each series in its own folder by default, and omitting
    // this drops every episode of every series into the root together.
    if (shape.resource === 'series') {
        body.seasonFolder = true;
        if (opts.seriesType !== undefined) body.seriesType = opts.seriesType;
        if (opts.monitorNewItems !== undefined) body.monitorNewItems = opts.monitorNewItems;
    }
    // Radarr's own UI defaults to "Released", which is what stops a brand-new
    // film grabbing a cinema recording the day it is announced.
    if (shape.resource === 'movie') body.minimumAvailability = opts.minimumAvailability ?? 'released';
    if (opts.tagIds !== undefined && opts.tagIds.length > 0) body.tags = opts.tagIds;
    // Radarr and Sonarr build the folder from the root only when `path` is
    // empty, and scan a given one on add, so its files count as on disk.
    if (opts.path !== undefined) body.path = opts.path;

    const created = await http.post<RawLookup>(`${http.apiRoot}/${shape.resource}`, body);
    if (typeof created.id !== 'number' || created.id <= 0) {
        throw new ServiceError('UpstreamError', service, `${service} returned no id for the added ${shape.resource}`, {
            remedy: 'It may still have been added. Check with get_media_details before trying again.'
        });
    }

    return { id: created.id, title: fenceText(created.title ?? '', { service, field: 'title' }) };
}
