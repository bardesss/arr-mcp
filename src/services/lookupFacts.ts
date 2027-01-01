import { fenceText } from '../core/fence.ts';
import type { SearchHit } from './types.ts';

/** The fields of a Radarr or Sonarr lookup row that say what kind of title it is. */
type LookupFacts = {
    genres?: string[] | null;
    originalLanguage?: { name?: string | null } | null;
    /** Radarr's only. */
    keywords?: string[] | null;
};

/**
 * TMDB's film genres and TheTVDB's series genres. A genre on this list is a
 * known word and goes out bare: a fence on each would cost more than the
 * genres themselves, on every row. Anything else is provider text and fenced.
 */
const KNOWN_GENRES: ReadonlySet<string> = new Set([
    'Action', 'Adventure', 'Animation', 'Anime', 'Awards Show', 'Children', 'Comedy', 'Crime', 'Documentary', 'Drama',
    'Family', 'Fantasy', 'Food', 'Game Show', 'History', 'Home and Garden', 'Horror', 'Indie', 'Martial Arts', 'Mini-Series',
    'Music', 'Musical', 'Mystery', 'News', 'Podcast', 'Reality', 'Romance', 'Science Fiction', 'Soap', 'Sport',
    'Suspense', 'TV Movie', 'Talk Show', 'Thriller', 'Travel', 'War', 'Western'
]);

const isAnime = (value: string): boolean => value.trim().toLowerCase() === 'anime';

/**
 * What a title is, for a caller choosing between an anime instance and an
 * ordinary one before it adds anything (#861). Sonarr has a genre for anime;
 * Radarr has only TMDB's keyword. `anime` is set or absent, never false: a
 * title nobody tagged can still be one.
 */
export function lookupFacts(service: string, raw: LookupFacts): Pick<SearchHit, 'genres' | 'originalLanguage' | 'anime'> {
    const genres = raw.genres ?? [];
    const language = raw.originalLanguage?.name ?? '';
    return {
        ...(genres.length === 0
            ? {}
            : { genres: genres.map(g => (KNOWN_GENRES.has(g) ? g : fenceText(g, { service, field: 'genre' }))) }),
        // One of the *arr's own fixed language names, not provider text.
        ...(language === '' || language === 'Unknown' ? {} : { originalLanguage: language }),
        ...(genres.some(isAnime) || (raw.keywords ?? []).some(isAnime) ? { anime: true as const } : {})
    };
}
