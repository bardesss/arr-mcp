import * as z from 'zod/v4';
import { KINDS_KEY } from '../config/schema.ts';
import type { LibraryKind } from '../core/resolver.ts';
import type { QueueCapable, ServiceAdapter } from '../services/types.ts';

/**
 * The `kind` a read can be narrowed to, worded once for every tool that takes
 * it: get_library already did, and a model that asked about Radarr had no way
 * to say so to the discover search, so it got Lidarr's artists and Shelfmark's books
 * ranked above the film (one "Paranormal Activity" lookup, three follow-up
 * calls to find the film itself).
 */
export const MediaKindSchema = z
    .enum(['movie', 'series', 'artist', 'book'])
    .meta({ [KINDS_KEY]: true })
    .optional()
    .describe(
        'What the title is, which is also the service that holds it. [[radarr: `movie`: Radarr.]] [[sonarr|whisparr: `series`: {{and: sonarr=Sonarr; whisparr=Whisparr}}.]] [[lidarr: `artist`: Lidarr.]] [[shelfmark|grimmory: `book`: {{and: shelfmark=Shelfmark; grimmory=Grimmory}}.]] Pass it when the request names one of those services. Services holding another kind are not asked. Omit for all.'
    );

/**
 * What `search_media` can narrow to: the library kinds plus `album`, which is
 * not one of them. An album is held by Lidarr, under an artist, and the other
 * reads (get_library, get_queue, get_calendar) have no album row to filter, so
 * the kind is not added to `LibraryKind` or to `MediaKindSchema`.
 */
export type SearchKind = LibraryKind | 'album';

export const SearchKindSchema = z
    .enum(['movie', 'series', 'artist', 'album', 'book'])
    .meta({ [KINDS_KEY]: true })
    .optional()
    .describe(
        'What the title is, which is also the service that holds it. [[radarr: `movie`: Radarr.]] [[sonarr|whisparr: `series`: {{and: sonarr=Sonarr; whisparr=Whisparr}}.]] [[lidarr: `artist`: Lidarr, by artist name. `album`: Lidarr, by album title. A library hit\'s `id` is the album id that set_monitoring, trigger_search and get_releases take; a discover hit is keyed by MusicBrainz id, which they do not.]] [[shelfmark|grimmory: `book`: {{and: shelfmark=Shelfmark; grimmory=Grimmory}}.]] Pass it when the request names one of those services. Services holding another kind are not asked. Omit for all, except that albums are only searched for `album`.'
    );

/**
 * What a service holds, when it says. The *arrs, Shelfmark and Grimmory
 * declare it as `queueKind`; Seerr, the media servers, Prowlarr and the
 * download clients hold more than one kind, or none, and answer `undefined`.
 */
export const heldKind = (a: ServiceAdapter): LibraryKind | undefined => (a as Partial<QueueCapable>).queueKind;

/**
 * The services worth asking about `kind`: every one, without a kind; with one,
 * those that hold it plus those that do not say. A service that holds a
 * different kind is left out before the call, not filtered after it, so
 * narrowing also saves the request.
 */
export const mayHold = (a: ServiceAdapter, kind: SearchKind | undefined): boolean => {
    if (kind === undefined) return true;
    const held = heldKind(a);
    // Lidarr declares `artist` as its queue kind and also holds the albums under it.
    return held === undefined || held === (kind === 'album' ? 'artist' : kind);
};

/**
 * As `mayHold`, but a service that does not say is left out too. For the
 * queue: a download client's rows are the same downloads the *arr already
 * lists, so asking about films drops them rather than mixing in music.
 */
export const holds = (a: ServiceAdapter, kind: LibraryKind | undefined): boolean => kind === undefined || heldKind(a) === kind;
