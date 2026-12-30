import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
    findMismatches,
    findMovieMismatches,
    guessLanguage,
    parseFileNumbering,
    extractFileTitle,
    movieRemedy,
    parseMovieFile,
    managedSeriesOf,
    summariseSeries,
    type EpisodeRecord,
    type ManagedFilm
} from '../src/core/episodeMismatch.ts';
import { fenceText } from '../src/core/fence.ts';

const ep = (over: Partial<EpisodeRecord> & Pick<EpisodeRecord, 'id'>): EpisodeRecord => ({
    name: '',
    ...over
});

describe('parseFileNumbering', () => {
    it('reads SxxExx out of a release filename', () => {
        const got = parseFileNumbering(
            '/storage/tv/Attack on Titan/Season 01/Attack on Titan (2013) - S01E02 - 002 - That Day [Bluray-2160p]-Moozzi2.mkv'
        );
        expect(got.season).toBe(1);
        expect(got.episode).toBe(2);
    });

    it('reads the 1x02 form', () => {
        expect(parseFileNumbering('/tv/Show/Season 1/Show 1x02 Something.mkv')).toMatchObject({ season: 1, episode: 2 });
    });

    /**
     * The Dragon Ball Kai case from #199. A Specials folder pins the season to
     * 0 even though the filename itself carries no SxxExx, which is the only
     * signal that catches this shape.
     */
    it('treats a Specials folder as season 0', () => {
        const got = parseFileNumbering("/storage/tv/Dragon Ball Kai (2009)/Specials/Episode 101 Videl's Crisis.mkv");
        expect(got.season).toBe(0);
        expect(got.episode).toBe(101);
    });

    it('treats Season 00 as season 0, not as a missing season', () => {
        expect(parseFileNumbering('/tv/Show/Season 00/Episode 3.mkv').season).toBe(0);
    });

    /**
     * A season folder alone is not episode numbering. Returning a season with
     * no episode must not read as "episode undefined disagrees with 1".
     */
    it('reports a season with no episode when the filename carries no number', () => {
        const got = parseFileNumbering('/tv/Show/Season 03/somefile.mkv');
        expect(got.season).toBe(3);
        expect(got.episode).toBeUndefined();
    });

    it('finds nothing in a path with no numbering at all', () => {
        expect(parseFileNumbering('/tv/Show/movie.mkv')).toEqual({});
    });

    /**
     * 2160p and x265 are resolution and codec, not season 21 episode 60. A
     * greedy digit match reads them as numbering and flags a correct library.
     */
    it('does not read resolution or codec tags as numbering', () => {
        const got = parseFileNumbering('/tv/Show/Season 01/Show - S01E01 - Title [Bluray-2160p][x265 10bit].mkv');
        expect(got.season).toBe(1);
        expect(got.episode).toBe(1);
    });
});

describe('findMismatches', () => {
    it('is silent on a library whose filenames agree with its metadata', () => {
        const items: EpisodeRecord[] = [
            ep({
                id: 'a',
                name: 'To You, in 2,000 Years: The Fall of Shiganshina (1)',
                season: 1,
                episode: 1,
                path: '/storage/tv/Attack on Titan/Season 01/Attack on Titan (2013) - S01E01 - 001 - To You in 2,000 Years The Fall of Shiganshina 1 [Bluray-2160p][FLAC 5.1][JA][x265 10bit]-Moozzi2.mkv'
            })
        ];
        expect(findMismatches(items)).toEqual([]);
    });

    /** The acceptance case: file is a special, Jellyfin calls it S1E1. */
    it('flags a special that the server numbered into season 1', () => {
        const items: EpisodeRecord[] = [
            ep({
                id: 'k',
                name: 'Prologue to Battle! The Return of Goku!',
                season: 1,
                episode: 1,
                path: "/storage/tv/Dragon Ball Kai (2009) [tvdbid-88031]/Specials/Episode 101 Videl's Crisis Gohan's Urgent Call-out!.mkv"
            })
        ];

        const [found, ...rest] = findMismatches(items);
        expect(rest).toEqual([]);
        expect(found?.id).toBe('k');
        expect(found?.reasons).toContain('numbering');
        expect(found?.fileSeason).toBe(0);
        expect(found?.serverSeason).toBe(1);
    });

    it('flags a title that shares no words with the filename', () => {
        const items: EpisodeRecord[] = [
            ep({
                id: 't',
                name: 'Prologue to Battle! The Return of Goku!',
                season: 0,
                episode: 101,
                path: "/tv/Dragon Ball Kai/Specials/Episode 101 Videl's Crisis Gohan's Urgent Call-out!.mkv"
            })
        ];

        const [found] = findMismatches(items);
        expect(found?.reasons).toEqual(['title']);
    });

    /**
     * Stopwords are the trap here. "to", "the" and "of" appear in most English
     * episode titles, so counting them as shared words makes two unrelated
     * titles look related and the check never fires.
     */
    it('does not count stopwords as agreement between two unrelated titles', () => {
        const items: EpisodeRecord[] = [
            ep({
                id: 's',
                name: 'The Return of the King',
                season: 1,
                episode: 1,
                path: '/tv/Show/Season 01/Show - S01E01 - To the End of the Line.mkv'
            })
        ];
        expect(findMismatches(items)[0]?.reasons).toEqual(['title']);
    });

    /**
     * Precision over recall: this tool overwrites metadata irreversibly, so a
     * filename that carries no usable title must produce no finding rather
     * than a guess.
     */
    it('says nothing when the filename has no title to compare', () => {
        const items: EpisodeRecord[] = [
            ep({ id: 'n', name: 'Some Real Title', season: 1, episode: 1, path: '/tv/Show/Season 01/S01E01.mkv' })
        ];
        expect(findMismatches(items)).toEqual([]);
    });

    it('says nothing about an episode with no path, rather than guessing', () => {
        const items: EpisodeRecord[] = [ep({ id: 'p', name: 'Whatever', season: 4, episode: 2 })];
        expect(findMismatches(items)).toEqual([]);
    });

    /** Names arrive fenced from the adapter; comparing the fence marker itself
     *  would make every title look different from its filename. */
    it('compares through the untrusted-data fence', () => {
        const items: EpisodeRecord[] = [
            ep({
                id: 'f',
                name: fenceText('That Day', { service: 'jellyfin', field: 'Name' }),
                season: 1,
                episode: 2,
                path: '/tv/Attack on Titan/Season 01/Attack on Titan - S01E02 - That Day [Bluray-2160p]-Moozzi2.mkv'
            })
        ];
        expect(findMismatches(items)).toEqual([]);
    });

    it('reports both reasons when numbering and title disagree together', () => {
        const items: EpisodeRecord[] = [
            ep({
                id: 'b',
                name: 'Prologue to Battle! The Return of Goku!',
                season: 1,
                episode: 1,
                path: "/tv/Dragon Ball Kai/Specials/Episode 101 Videl's Crisis Gohan's Urgent Call-out!.mkv"
            })
        ];
        expect(findMismatches(items)[0]?.reasons).toEqual(['numbering', 'title']);
    });
});

/**
 * The false-positive guard, and the reason it uses the real capture rather
 * than hand-written rows: `fix_metadata` overwrites metadata irreversibly, so
 * the heuristic firing on a healthy library is the expensive failure. These 25
 * episodes are a correctly matched season straight off a live Jellyfin,
 * release tags and all. Every one of them must come back clean.
 */
describe('findMismatches against the captured library', () => {
    type RawEpisode = {
        Id?: string;
        Name?: string;
        ParentIndexNumber?: number;
        IndexNumber?: number;
        Path?: string;
    };

    const raw = JSON.parse(readFileSync('test/fixtures/jellyfin/show-episodes.json', 'utf8')) as { Items?: RawEpisode[] };
    const items: EpisodeRecord[] = (raw.Items ?? []).map(e => ({
        id: e.Id ?? '',
        name: e.Name ?? '',
        ...(e.ParentIndexNumber === undefined ? {} : { season: e.ParentIndexNumber }),
        ...(e.IndexNumber === undefined ? {} : { episode: e.IndexNumber }),
        ...(e.Path === undefined ? {} : { path: e.Path })
    }));

    it('has paths to compare, or the guard below proves nothing', () => {
        expect(items.length).toBeGreaterThan(0);
        expect(items.every(i => i.path !== undefined)).toBe(true);
    });

    it('reports nothing on a correctly matched season', () => {
        expect(findMismatches(items)).toEqual([]);
    });
});

describe('fenced paths', () => {
    /** The adapter fences `Path` like every other server-supplied string, so
     *  the parser has to see through it or the last segment carries a closing
     *  marker and the extension strip never matches. */
    it('parses numbering out of a fenced path', () => {
        const fenced = fenceText('/tv/Show/Season 02/Show - S02E05 - Some Title.mkv', {
            service: 'jellyfin',
            field: 'Path'
        });
        expect(parseFileNumbering(fenced)).toMatchObject({ season: 2, episode: 5 });
    });

    it('finds no mismatch on a fenced path that agrees with its metadata', () => {
        const items: EpisodeRecord[] = [
            ep({
                id: 'z',
                name: fenceText('Some Title', { service: 'jellyfin', field: 'Name' }),
                season: 2,
                episode: 5,
                path: fenceText('/tv/Show/Season 02/Show - S02E05 - Some Title.mkv', { service: 'jellyfin', field: 'Path' })
            })
        ];
        expect(findMismatches(items)).toEqual([]);
    });
});

/**
 * Found by sweeping a real 101-series library rather than by imagination: a
 * scene release carries no episode title at all, and without a release-tag
 * filter the extractor reads the tags as the title and flags a correct episode.
 * This was the only false positive in that sweep, and it produced three of the
 * five findings in it.
 */
describe('scene releases that carry no episode title', () => {
    it('does not flag Rick and Morty S03E07, whose server title is correct', () => {
        const items: EpisodeRecord[] = [
            ep({
                id: 'rm',
                name: 'The Ricklantis Mixup',
                season: 3,
                episode: 7,
                path: '/tv/Rick and Morty/Season 03/Rick.and.Morty.S03E07.1080p.BluRay.x264-YELLOWBiRD English.mkv'
            })
        ];
        expect(findMismatches(items)).toEqual([]);
    });

    it('reads dots as separators, not as part of one long token', () => {
        expect(parseFileNumbering('/tv/Show/Season 03/Show.Name.S03E07.1080p.WEB-DL.mkv')).toMatchObject({
            season: 3,
            episode: 7
        });
    });

    /**
     * The cost of the rule, stated as a test so it is a decision rather than a
     * surprise: an undelimited scene name is never title-checked, even when it
     * happens to contain a real title. Recall is given up for precision here
     * because the repair this feeds is irreversible.
     */
    it('does not title-check an undelimited name even when it carries a title', () => {
        const items: EpisodeRecord[] = [
            ep({
                id: 'sc',
                name: 'Something Else Entirely',
                season: 3,
                episode: 7,
                path: '/tv/Show/Season 03/Show.Name.S03E07.The.Ricklantis.Mixup.1080p.BluRay.x264-GROUP.mkv'
            })
        ];
        expect(findMismatches(items)).toEqual([]);
    });

    /** A delimited name is still trusted: this is the library-manager shape. */
    it('title-checks a delimited name with a single field', () => {
        const items: EpisodeRecord[] = [
            ep({
                id: 'd',
                name: 'Something Else Entirely',
                season: 3,
                episode: 7,
                path: '/tv/Show/Season 03/Show - S03E07 - The Ricklantis Mixup.mkv'
            })
        ];
        expect(findMismatches(items)[0]?.reasons).toEqual(['title']);
    });
});

/**
 * The remedy rule, and the three real series behind it. A title mismatch says
 * the file and the server disagree; it does not say which is wrong. Whether the
 * server ever matched the episode is what separates the two directions.
 */
describe('summariseSeries', () => {
    const withIds = (over: Partial<EpisodeRecord> & Pick<EpisodeRecord, 'id'>): EpisodeRecord =>
        ep({ providerIds: { Tvdb: '123' }, ...over });

    it('says nothing about a series whose files all agree', () => {
        expect(
            summariseSeries([
                ep({ id: 'a', name: 'Real Title', season: 1, episode: 1, path: '/tv/S/Season 01/S - S01E01 - Real Title.mkv' })
            ])
        ).toBeUndefined();
    });

    /** The DTF St. Louis shape: the server never matched these, so it holds no
     *  episode metadata and a refresh can fill it in. */
    it('sends an unmatched title mismatch to a metadata refresh', () => {
        const verdict = summariseSeries([
            ep({ id: 'u', name: 'DTF St. Louis', season: 1, episode: 4, path: '/tv/D/Season 01/D - S01E04 - Missouri Mutual Life.mkv' })
        ]);
        expect(verdict).toMatchObject({ mismatches: 1, numbering: 0, titleOnly: 1, pinned: 0, remedy: 'refresh_metadata' });
    });

    /**
     * The Furious shape. This used to be sent to a rename on the strength of one
     * series where the filenames were the outlier, but the identical finding is
     * produced by a server holding correct titles in another language, and
     * nothing here separates the two. It says "look" rather than naming a fix.
     */
    it('refuses to name a fix for a matched title mismatch', () => {
        const verdict = summariseSeries([
            withIds({ id: 'p', name: 'My Life Had Stood a Loaded Gun', season: 1, episode: 2, path: '/tv/F/Season 01/F - S01E02 - Flash Flood.mkv' })
        ]);
        expect(verdict).toMatchObject({ mismatches: 1, titleOnly: 1, pinned: 1, remedy: 'inspect' });
    });

    /** The Dragon Ball Kai shape. Numbering is stored at scan time and no
     *  refresh re-derives it, matched or not. */
    it('sends any numbering mismatch to a rename', () => {
        const verdict = summariseSeries([
            ep({ id: 'n', name: 'Prologue to Battle!', season: 1, episode: 1, path: '/tv/K/Specials/Episode 101 Videls Crisis.mkv' })
        ]);
        expect(verdict).toMatchObject({ numbering: 1, remedy: 'rename_files' });
    });

    /** A mixed series still goes to the refresh: it is the tool that can help
     *  the unmatched half, and it refuses to pretend about the rest. */
    it('sends a partly matched series to the refresh, which can help half of it', () => {
        const verdict = summariseSeries([
            // Two content words on each side, or the comparison declines to
            // fire at all and this stops testing the mixed case.
            withIds({ id: 'p', name: 'Completely Different Title', season: 1, episode: 2, path: '/tv/F/Season 01/F - S01E02 - Flash Flood Warning.mkv' }),
            ep({ id: 'u', name: 'Series Name', season: 1, episode: 3, path: '/tv/F/Season 01/F - S01E03 - Real Episode Title.mkv' })
        ]);
        expect(verdict).toMatchObject({ mismatches: 2, pinned: 1, remedy: 'refresh_metadata' });
    });

    it('sends an all-locked title mismatch to an unlock', () => {
        const verdict = summariseSeries([
            ep({ id: 'u', name: 'DTF St. Louis', season: 1, episode: 4, path: '/tv/D/Season 01/D - S01E04 - Missouri Mutual Life.mkv', lockedFields: ['title'] })
        ]);
        expect(verdict).toMatchObject({ locked: 1, remedy: 'unlock_fields' });
    });

    /** A lock does not move a file, so numbering still wants the rename. */
    it('still sends a locked numbering mismatch to a rename', () => {
        const verdict = summariseSeries([
            ep({ id: 'n', name: 'Prologue to Battle!', season: 1, episode: 1, path: '/tv/K/Specials/Episode 101 Videls Crisis.mkv', lockedFields: ['title'] })
        ]);
        expect(verdict?.remedy).toBe('rename_files');
    });

    it('counts what it could compare, not what it was handed', () => {
        const verdict = summariseSeries([
            ep({ id: 'n', name: 'X', season: 1, episode: 1, path: '/tv/K/Specials/Episode 101 Videls Crisis.mkv' }),
            ep({ id: 'nopath', name: 'Y', season: 1, episode: 2 })
        ]);
        expect(verdict?.compared).toBe(1);
    });
});

/**
 * The film parser, and the false positive that shaped it. A bare four-digit
 * token is not a year, it is a number that looks like one, and several real
 * films are named after years.
 */
describe('parseMovieFile', () => {
    it('reads the parenthesised year and the title before it', () => {
        expect(parseMovieFile('/movies/Alien (1979)/Alien (1979) [Bluray-1080p].mkv')).toEqual({
            title: 'Alien',
            year: 1979
        });
    });

    it('does not read a year out of a title that is a number', () => {
        // Caught by a test rather than by a library: stripping brackets first
        // removed (2017) and left 2049 looking like the year.
        expect(parseMovieFile('/movies/Blade Runner 2049 (2017)/Blade Runner 2049 (2017) [Bluray-2160p].mkv')).toEqual({
            title: 'Blade Runner 2049',
            year: 2017
        });
    });

    it('claims nothing when there is no parenthesised year', () => {
        expect(parseMovieFile('/movies/The.Matrix.1999.1080p.BluRay.x264-GROUP.mkv')).toEqual({});
    });
});

describe('findMovieMismatches', () => {
    const film = (over: Partial<import('../src/core/episodeMismatch.ts').MovieRecord> & { id: string }) => ({
        name: '',
        ...over
    });

    it('is silent on a film whose file agrees with it', () => {
        expect(
            findMovieMismatches([
                film({ id: 'a', name: 'Alien', year: 1979, path: '/movies/Alien (1979)/Alien (1979) [Bluray-1080p].mkv' })
            ])
        ).toEqual([]);
    });

    it('flags a year that disagrees, which means a different film was matched', () => {
        const [found] = findMovieMismatches([
            film({ id: 'y', name: 'The Thing', year: 2011, path: '/movies/The Thing (1982)/The Thing (1982).mkv' })
        ]);
        expect(found?.reasons).toEqual(['year']);
        expect(found?.fileYear).toBe(1982);
        expect(found?.serverYear).toBe(2011);
    });

    it('says nothing about a film with no file', () => {
        expect(findMovieMismatches([film({ id: 'n', name: 'Alien', year: 1979 })])).toEqual([]);
    });
});

/**
 * Every one of these was a false positive found by review rather than by the
 * suite, on a library shaped unlike the one this was developed against. The
 * detector feeds an irreversible write, so each gets a test.
 */
describe('false positives found by review', () => {
    it('reads a four-digit episode number, rather than dropping the fourth digit', () => {
        // Sonarr's default {episode:00} emits E1000 past 999. Read as episode
        // 100, every long-running anime got a confident numbering finding.
        expect(parseFileNumbering('/tv/One Piece/Season 21/One Piece - S21E1000 - Overwhelming Strength.mkv')).toMatchObject({
            season: 21,
            episode: 1000
        });
    });

    it('does not read a series title as numbering', () => {
        // 2x2 Shinobuden is a real series; 4x4 Adventures stands for the shape.
        expect(parseFileNumbering('/tv/2x2 Shinobuden/Season 01/2x2 Shinobuden - Episode 1 - Ninja Nonsense.mkv')).toMatchObject({
            season: 1,
            episode: 1
        });
    });

    it('does not read a resolution tag as numbering', () => {
        expect(parseFileNumbering('/tv/Old Show/Season 01/Old Show - Episode 3 - The Pilot 640x480.avi')).toMatchObject({
            season: 1,
            episode: 3
        });
    });

    it('takes the last numbering in the name, so a title containing one is not a decoy', () => {
        expect(parseFileNumbering('/tv/The S1E1 Podcast/Season 02/The S1E1 Podcast - S02E03 - Title.mkv')).toMatchObject({
            season: 2,
            episode: 3
        });
    });

    it('takes the first title field, not the longest, so release tags do not win', () => {
        expect(extractFileTitle('/tv/S/Season 01/Show - S01E01 - Pilot - AMZN WEB-DL DDP5.1 H.264-NTb.mkv')).toBe('Pilot');
    });

    /** Sonarr and Radarr name files in English; a server set to another
     *  metadata language disagrees on every title while both are correct. */
    it('does not compare titles across scripts', () => {
        const items: EpisodeRecord[] = [
            ep({
                id: 'ja',
                name: '進撃の巨人 第一話',
                season: 1,
                episode: 1,
                path: '/tv/AoT/Season 01/AoT - S01E01 - Shingeki no Kyojin.mkv'
            })
        ];
        expect(findMismatches(items)).toEqual([]);
    });

    /** Radarr names a file with the year it held at import; TMDB moves festival
     *  and limited dates across a year boundary afterwards. */
    it('tolerates a one-year drift on a film', () => {
        expect(
            findMovieMismatches([
                { id: 'd', name: 'Some Film', year: 2024, path: '/movies/Some Film (2023)/Some Film (2023) [Bluray-1080p].mkv' }
            ])
        ).toEqual([]);
    });

    it('still flags a film that is decades out', () => {
        expect(
            findMovieMismatches([
                { id: 'w', name: 'The Thing', year: 2011, path: '/movies/The Thing (1982)/The Thing (1982).mkv' }
            ])[0]?.reasons
        ).toEqual(['year']);
    });

    it('takes the last parenthesised year', () => {
        expect(parseMovieFile('/movies/Death Race 2000 (2008)/Death Race 2000 (2008).mkv')).toMatchObject({ year: 2008 });
    });
});

/** From a sweep of a real Plex library of 5,988 items in #312. */
describe('false positives on a real Plex library', () => {
    const plexFilm = (name: string, year: number, file: string) => ({
        id: name,
        name,
        year,
        path: `/movies/${file}/${file}.mkv`,
        providerIds: { Tmdb: '1' }
    });

    it('tolerates a two-year drift on a film', () => {
        expect(findMovieMismatches([plexFilm('The Evil Dead', 1981, 'The Evil Dead (1983)')])).toEqual([]);
        expect(findMovieMismatches([plexFilm('Our Friend', 2019, 'Our Friend (2021)')])).toEqual([]);
    });

    /** Plex showed 2001 for a 1998 file because a hand-edited date was locked. */
    it('still flags a film three years out', () => {
        expect(findMovieMismatches([plexFilm('Zombie Island Fixture', 2001, 'Zombie Island Fixture (1998)')])[0]?.reasons).toEqual(['year']);
    });

    it('is silent on a matched film under an alternate title', () => {
        expect(findMovieMismatches([plexFilm('The Road Warrior', 1981, 'Mad Max 2 (1981)')])).toEqual([]);
        expect(findMovieMismatches([plexFilm('I Spit on Your Grave', 1978, 'Day of the Woman (1978)')])).toEqual([]);
    });

    it('still flags an unmatched film whose title disagrees', () => {
        const { providerIds: _p, ...unmatched } = plexFilm('The Road Warrior', 1981, 'Mad Max 2 (1981)');
        expect(findMovieMismatches([unmatched])[0]?.reasons).toEqual(['title']);
    });

    it('still flags a matched film whose year and title both disagree', () => {
        expect(findMovieMismatches([plexFilm('Something Else Entirely', 2015, 'Mad Max 2 (1981)')])[0]?.reasons).toEqual(['year', 'title']);
    });

    /** #844: Plex matched the file of Control (2022) to Under Her Control (2022). */
    describe('a film Radarr knows by another TMDB id', () => {
        const wrong = { ...plexFilm('Under Her Control', 2022, 'Control (2022)'), providerIds: { Tmdb: '946703', Imdb: 'tt0000002' } };
        const radarr = (over: Partial<ManagedFilm> = {}): ManagedFilm => ({
            key: 'tmdb:986088',
            title: 'Control',
            path: '/data/media/movies/Control (2022)',
            tmdbId: 986088,
            year: 2022,
            imdbId: 'tt0000001',
            ...over
        });

        it('is flagged on the id, with both sides named', () => {
            expect(findMovieMismatches([wrong], [radarr()])).toMatchObject([
                { id: 'Under Her Control', reasons: ['id'], managed: { title: 'Control', tmdbId: 986088 }, serverTmdbId: 946703 }
            ]);
        });

        it('is flagged when the title and year both agree', () => {
            const remake = { ...plexFilm('Control', 2022, 'Control (2022)'), providerIds: { Tmdb: '946703' } };
            expect(findMovieMismatches([remake], [radarr()])[0]?.reasons).toEqual(['id']);
        });

        it('stays quiet on another title for the same film', () => {
            const film = { ...plexFilm('The Road Warrior', 1981, 'Mad Max 2 (1981)'), providerIds: { Tmdb: '8810' } };
            expect(findMovieMismatches([film], [radarr({ title: 'Mad Max 2', path: '/movies/Mad Max 2 (1981)', tmdbId: 8810, year: 1981 })])).toEqual([]);
        });

        it.each([
            ['Radarr does not manage it', wrong, []],
            ['two films share the folder', wrong, [radarr(), radarr({ key: 'tmdb:5', tmdbId: 5 })]],
            ['the server holds no TMDB id', { ...wrong, providerIds: { Imdb: 'tt0000002' } }, [radarr()]],
            ['both sides hold the same IMDb id', { ...wrong, providerIds: { Tmdb: '946703', Imdb: 'tt0000001' } }, [radarr()]],
            ['the file names another year than Radarr', wrong, [radarr({ year: 1998 })]],
            ['the file sits below a film folder of its own', { ...wrong, path: '/movies/Control (2022)/Other Film (2022)/Other Film (2022).mkv', name: 'Other Film' }, [radarr()]],
            ['only a folder name without a year agrees', { ...wrong, name: 'Control', path: '/old/Control/control.mkv' }, [radarr({ path: '/movies/Control' })]]
        ])('makes no claim when %s', (_why, film, films) => {
            expect(findMovieMismatches([film], films)).toEqual([]);
        });

        it('is held by a locked title, which would keep the wrong name', () => {
            expect(findMovieMismatches([{ ...wrong, lockedFields: ['title'] }], [radarr()])[0]?.locked).toBe(true);
        });
    });

    const episode = (name: string, file: string): EpisodeRecord =>
        ep({ id: file, name, season: 1, episode: 1, path: `/tv/Show/Season 01/Show - S01E01 - ${file}.mkv` });

    it('reads every title field, not just the first', () => {
        expect(
            findMismatches([
                episode('The Boy in the Iceberg', 'Chapter One - The Boy in the Iceberg'),
                episode('The Duck Who Would Be King (2)', 'Time is Money (2) - The Duck Who Would Be King'),
                episode('Fry Bread, Fry', 'Flat Is Beautiful VI - Fry Bread, Fry'),
                episode('Winter Wonderland', 'Christmas Special - Winter Wonderland')
            ])
        ).toEqual([]);
    });

    it('reads a title in parentheses', () => {
        expect(findMismatches([episode('King Mario of Cramalot', 'Day of the Orphan (King Mario of Cramalot)')])).toEqual([]);
    });

    it('still reports the first field as the file title', () => {
        expect(extractFileTitle('/tv/Show/Season 01/Show - S01E01 - Chapter One - The Boy in the Iceberg.mkv')).toBe('Chapter One');
    });

    it('folds accents before comparing', () => {
        expect(findMismatches([episode('Sensô Kôi', 'Sensō Kōi')])).toEqual([]);
    });

    /** Cowboy Bebop: every episode showed the next one's title. */
    it('still flags a title that shares nothing with the file', () => {
        expect(findMismatches([episode('Stray Dog Strut', 'Asteroid Blues')])[0]?.reasons).toEqual(['title']);
    });
});

describe('movieRemedy', () => {
    /** The episode rule does not carry over. A film's year comes from the
     *  provider match, not from a scan-time index, so re-identifying re-derives
     *  it, and every matched film is pinned, so the episode rule would have
     *  sent every single film finding to a pointless rename. */
    it('sends a wrong year to a re-identify, even though the film is matched', () => {
        expect(movieRemedy(['year'], true)).toBe('refresh_metadata');
    });

    /** #312: the Plex Movie agent keeps its own year, and a repair re-pins the
     *  id Plex already holds, so a matched film's year did not move. */
    it('sends a matched Plex film whose year alone disagrees to inspect', () => {
        expect(movieRemedy(['year'], true, false, { keepsOwnYear: true })).toBe('inspect');
    });

    it('still re-identifies an unmatched Plex film, or one whose title disagrees too', () => {
        expect(movieRemedy(['year'], false, false, { keepsOwnYear: true })).toBe('refresh_metadata');
        expect(movieRemedy(['year', 'title'], true, false, { keepsOwnYear: true })).toBe('refresh_metadata');
    });

    it('refuses to name a fix for a matched title-only disagreement', () => {
        expect(movieRemedy(['title'], true)).toBe('inspect');
    });

    it('fills in an unmatched film', () => {
        expect(movieRemedy(['title'], false)).toBe('refresh_metadata');
    });
});

/** The #312 rerun on 1.39.1: still flagged, but nothing a rematch fixes. */
describe('advisory findings from a real Plex library', () => {
    const at = (season: number, n: number, name: string, file: string): EpisodeRecord =>
        ep({ id: `${season}x${n}`, name, season, episode: n, path: `/tv/Show/Season ${season}/Show - S0${season}E${String(n).padStart(2, '0')} - ${file}.mkv` });

    /** Cowboy Bebop: every episode shows the next one's title. */
    const bebop = [
        at(1, 1, 'Stray Dog Strut', 'Asteroid Blues'),
        at(1, 2, 'Honky Tonk Women', 'Stray Dog Strut'),
        at(1, 3, 'Gateway Shuffle', 'Honky Tonk Women')
    ];

    it('marks a title the neighbouring episode carries as shifted', () => {
        const found = findMismatches(bebop);
        expect(found.map(m => m.advisory)).toEqual(['shifted', 'shifted', 'shifted']);
    });

    it('sends an all-shifted series to inspect, not a repair', () => {
        expect(summariseSeries(bebop)).toMatchObject({ mismatches: 3, shifted: 3, remedy: 'inspect' });
    });

    it('still sends a series with one ordinary mismatch to the repair', () => {
        const verdict = summariseSeries([...bebop, at(1, 9, 'The Fixture Show', 'Completely Unrelated Words')]);
        expect(verdict).toMatchObject({ shifted: 3, remedy: 'refresh_metadata' });
    });

    it('does not call a title shifted when no neighbour carries it', () => {
        expect(findMismatches([at(1, 1, 'Stray Dog Strut', 'Asteroid Blues')])[0]?.advisory).toBeUndefined();
    });

    /** #312 on 1.44.1: Super Mario Bros. Super Show! files name both segments,
     *  and the server titles each episode after the second one. */
    it('finds a shifted title in the second half of a two-part file name', () => {
        const found = findMismatches([
            at(1, 7, 'Plumber Picnic Panic', 'Bats in the Basement (Fixture and the Beanstalk)'),
            at(1, 8, 'Fixture and the Beanstalk', 'Lighthouse Rescue (Love Them and Leave Them)'),
            at(1, 9, 'Love Them and Leave Them', 'Volcano Rumble (Koopa Kitchen)')
        ]);
        expect(found.map(m => m.advisory)).toEqual(['shifted', 'shifted', 'shifted']);
    });

    it('does not call a one-word second half a shift', () => {
        const found = findMismatches([
            at(1, 1, 'Plumber Picnic Panic', 'Bats in the Basement (Fixture)'),
            at(1, 2, 'Fixture Goes Fishing', 'Fixture Goes Fishing')
        ]);
        expect(found[0]?.advisory).toBeUndefined();
    });

    /** #312 on 1.44.0: shifts further than one place still went to a refresh. */
    it('marks a file whose title is two episodes away as shifted', () => {
        const found = findMismatches([
            at(1, 1, 'Lighthouse Keeper', 'Volcano Picnic'),
            at(1, 2, 'Marble Staircase', 'Harbour Ghost'),
            at(1, 3, 'Volcano Picnic', 'Lighthouse Keeper')
        ]);
        expect(found.map(m => m.advisory)).toEqual(['shifted', undefined, 'shifted']);
    });

    it('marks episodes in a different order as shifted', () => {
        const found = findMismatches([
            at(1, 1, 'Copper Kettle', 'Silver Spoon'),
            at(1, 2, 'Paper Lantern', 'Copper Kettle'),
            at(1, 5, 'Silver Spoon', 'Velvet Curtain'),
            at(1, 8, 'Velvet Curtain', 'Paper Lantern')
        ]);
        expect(found.map(m => m.advisory)).toEqual(['shifted', 'shifted', 'shifted', 'shifted']);
        expect(summariseSeries([
            at(1, 1, 'Copper Kettle', 'Silver Spoon'),
            at(1, 2, 'Paper Lantern', 'Copper Kettle')
        ])).toMatchObject({ shifted: 2, remedy: 'inspect' });
    });

    it('does not look for the title in another season', () => {
        const found = findMismatches([
            at(1, 1, 'Lighthouse Keeper', 'Volcano Picnic'),
            at(2, 4, 'Volcano Picnic', 'Harbour Ghost')
        ]);
        expect(found[0]?.advisory).toBeUndefined();
    });

    it('reads a multi-episode file as a range', () => {
        expect(parseFileNumbering('/tv/12 Monkeys/Season 04/12 Monkeys - S04E10-E11 - The Beginning.mkv')).toEqual({ season: 4, episode: 10, episodeEnd: 11 });
        expect(parseFileNumbering('/tv/S/Season 01/S - S01E01E02 - Pilot.mkv')).toMatchObject({ episode: 1, episodeEnd: 2 });
        expect(parseFileNumbering('/tv/S/Season 01/S - S01E01-02 - Pilot.mkv')).toMatchObject({ episode: 1, episodeEnd: 2 });
    });

    /** 12 Monkeys: the second half of a two-episode file got `rename_files`. */
    it('does not flag the second episode of a multi-episode file', () => {
        const second = ep({
            id: 'b',
            name: 'The Beginning (2)',
            season: 4,
            episode: 11,
            path: '/tv/12 Monkeys/Season 04/12 Monkeys - S04E10-E11 - The Beginning.mkv'
        });
        expect(findMismatches([second])).toEqual([]);
    });

    it('still flags an episode outside the range', () => {
        const outside = ep({ id: 'c', name: 'Something', season: 4, episode: 12, path: '/tv/12 Monkeys/Season 04/12 Monkeys - S04E10-E11 - The Beginning.mkv' });
        expect(findMismatches([outside])[0]?.reasons).toContain('numbering');
    });

    it('reads the title after a range, not the range', () => {
        expect(extractFileTitle('/tv/12 Monkeys/Season 04/12 Monkeys - S04E10-E11 - The Beginning.mkv')).toBe('The Beginning');
    });

    it('does not flag a special numbered differently', () => {
        const special = ep({ id: 's', name: 'The Fixture Special', season: 0, episode: 7, path: '/tv/Show/Specials/Show - S00E03 - The Fixture Special.mkv' });
        expect(findMismatches([special])).toEqual([]);
    });

    it('keeps a special whose title disagrees, as advisory', () => {
        const special = ep({ id: 's', name: 'Totally Different Words', season: 0, episode: 3, path: '/tv/Show/Specials/Show - S00E03 - The Fixture Special.mkv' });
        const [found] = findMismatches([special]);
        expect(found).toMatchObject({ reasons: ['title'], advisory: 'special' });
        expect(summariseSeries([special])).toMatchObject({ specials: 1, remedy: 'inspect' });
    });

    /** Dragon Ball Kai: a season 1 episode filed under Specials is still numbering. */
    it('still flags an episode the server puts in a different season from Specials', () => {
        const found = findMismatches([
            ep({ id: 'k', name: 'Prologue to Battle!', season: 1, episode: 1, path: '/tv/K/Specials/Episode 101 Videls Crisis.mkv' })
        ]);
        expect(found[0]?.reasons).toContain('numbering');
        expect(found[0]?.advisory).toBeUndefined();
    });
});

/** #312: Los Espookys, Bones S09E03, The House of Flowers. Both sides can be right. */
describe('titles in different languages', () => {
    const at = (n: number, name: string, file: string): EpisodeRecord =>
        ep({ id: `l${n}`, name, season: 1, episode: n, path: `/tv/Show/Season 01/Show - S01E0${n} - ${file}.mkv` });

    it('guesses a language from function words', () => {
        expect(guessLanguage('El monstruo del mar')).toBe('es');
        expect(guessLanguage('The Monster of the Sea')).toBe('en');
        expect(guessLanguage('El Carnicero en el Coche')).toBe('es');
        expect(guessLanguage('Het huis van de familie')).toBe('nl');
        expect(guessLanguage('Le chat dans la maison')).toBe('fr');
        expect(guessLanguage('Der Hund und die Katze')).toBe('de');
    });

    it('stays undecided without function words or on a tie', () => {
        expect(guessLanguage('Carnicero')).toBeUndefined();
        expect(guessLanguage('Sensō Kōi')).toBeUndefined();
        // "in" is English, "los" Spanish: a tie, so no claim.
        expect(guessLanguage('Death in Los Angeles')).toBeUndefined();
    });

    /** #312: Skeleton Crew read "of" as English and "as" as Portuguese. */
    it('needs two function words before a guess counts', () => {
        expect(guessLanguage('El monstruo marino')).toBeUndefined();
        expect(guessLanguage('Coming of Age')).toBeUndefined();
        expect([undefined, 'en']).toContain(guessLanguage('Very Interesting, as an Orbital Problem'));
        expect(findMismatches([at(3, 'Coming of Age', 'Very Interesting, as an Orbital Problem')])[0]?.advisory).toBeUndefined();
    });

    /** #312 on 1.44.1: Bleach read "as" and "a" as Portuguese. Both are English too. */
    it('does not count words other languages share with English', () => {
        expect(guessLanguage('Wrath as a Lightning')).toBeUndefined();
        expect(guessLanguage('Do No Harm')).toBeUndefined();
        expect(findMismatches([at(5, 'Wrath as a Lightning', 'Penetrate the Center with an Enormous Bombshell')])[0]?.advisory).toBeUndefined();
    });

    /** #312 on 1.44.1: Los Espookys' titles are too short to place one by one. */
    it('places short titles by the language of the whole series', () => {
        const found = findMismatches([
            at(1, 'The Sea Monster', 'El monstruo marino'),
            at(2, 'The Haunted Fixture', 'La casa embrujada'),
            at(3, 'The Ghosts of the Night', 'Los fantasmas de las sombras'),
            at(4, 'The Fixture Parade', 'Un desfile en el pueblo')
        ]);
        expect(found.map(m => m.advisory)).toEqual(['language', 'language', 'language', 'language']);
    });

    /** #312 on 1.44.4: Los Espookys S02E04, "One Man's Many Faces", has no
     *  function words for the series fallback to go on. */
    it('places a title with no function words when the other side is clearly the other language', () => {
        const found = findMismatches([
            at(1, 'The Sea Monster', 'El monstruo marino'),
            at(2, 'The Haunted Fixture', 'La casa embrujada'),
            at(3, "One Fixture's Many Faces", 'Las muchas caras de un hombre')
        ]);
        expect(found.map(m => m.advisory)).toEqual(['language', 'language', 'language']);
    });

    it('does not place a title with no function words against one that is only placed by its series', () => {
        const found = findMismatches([
            at(1, 'The Sea Monster of the Deep', 'El monstruo marino'),
            at(2, 'Fixture Parade Night', 'Noche del desfile')
        ]);
        expect(found[1]?.advisory).toBeUndefined();
    });

    it('does not mark short titles in a series whose two sides share a language', () => {
        const found = findMismatches([
            at(1, 'The Sea Monster', 'Asteroid Blues'),
            at(2, 'The Haunted Fixture', 'Stray Dog Strut'),
            at(3, 'The Ghosts of the Night', 'Death of the Party')
        ]);
        expect(found.map(m => m.advisory)).toEqual([undefined, undefined, undefined]);
    });

    it('does not read short English titles as another language', () => {
        for (const title of ['A Fixture Day at the Beach', 'Fixture Night in Town', 'O Fixture Captain', 'Fixture Kings as Thieves', 'Fixture Day of Days']) {
            expect([undefined, 'en'], title).toContain(guessLanguage(title));
        }
    });

    it('marks a filename and a server title in different languages', () => {
        const [found] = findMismatches([at(1, 'The Monster of the Sea', 'El monstruo del mar')]);
        expect(found).toMatchObject({ reasons: ['title'], advisory: 'language' });
    });

    it('sends a series of only those to inspect', () => {
        const verdict = summariseSeries([at(1, 'The Monster of the Sea', 'El monstruo del mar'), at(2, 'The Butcher in the Car', 'El Carnicero en el Coche')]);
        expect(verdict).toMatchObject({ mismatches: 2, languages: 2, remedy: 'inspect' });
    });

    it('still sends a series with an ordinary mismatch to the repair', () => {
        const verdict = summariseSeries([at(1, 'The Monster of the Sea', 'El monstruo del mar'), at(2, 'The Fixture Show', 'Completely Unrelated Words')]);
        expect(verdict).toMatchObject({ languages: 1, remedy: 'refresh_metadata' });
    });

    it('does not mark two English titles', () => {
        expect(findMismatches([at(1, 'Stray Dog Strut', 'Asteroid Blues')])[0]?.advisory).toBeUndefined();
        expect(findMismatches([at(1, 'The Butcher in the Car', 'Death of the Party')])[0]?.advisory).toBeUndefined();
    });

    it('does not mark a title it cannot place', () => {
        expect(findMismatches([at(1, 'The Butcher in the Car', 'Carnicero Coche')])[0]?.advisory).toBeUndefined();
    });

    it('leaves numbering findings alone', () => {
        const found = findMismatches([ep({ id: 'n', name: 'The Sea Monster', season: 1, episode: 2, path: '/tv/Show/Season 01/Show - S01E05 - El monstruo marino.mkv' })]);
        expect(found[0]?.reasons).toContain('numbering');
        expect(found[0]?.advisory).toBeUndefined();
    });
});

/** #312: Plex merged two Sonarr series' folders into one item. */
describe('managedSeriesOf', () => {
    const older = { key: 'tvdb:1001', title: 'Some Show', path: '/tv/Some Show' };
    const newer = { key: 'tvdb:1002', title: 'Some Show (2026)', path: '/tv/Some Show (2026)' };
    const at = (id: string, folder: string, title: string) =>
        ep({ id, name: title, season: 1, episode: 1, path: `/volume1/tv/${folder}/Season 01/Show - S01E01 - ${title}.mkv` });

    it('names every managed series whose folder holds a file, across a different mount', () => {
        const owners = managedSeriesOf([at('a', 'Some Show', 'Pilot Episode'), at('b', 'Some Show (2026)', 'Return Episode')], [older, newer]);
        expect(owners.map(o => o.key)).toEqual(['tvdb:1001', 'tvdb:1002']);
    });

    it('prefers the folder whose parents also match when two share a name', () => {
        const elsewhere = { key: 'tvdb:1003', title: 'Some Show', path: '/kids/Some Show' };
        expect(managedSeriesOf([at('a', 'Some Show', 'Pilot Episode')], [elsewhere, older]).map(o => o.key)).toEqual(['tvdb:1001']);
    });

    it('sends a series spanning two managed folders to inspect', () => {
        const verdict = summariseSeries(
            [
                at('a', 'Some Show', 'Pilot Episode'),
                ep({ id: 'b', name: 'Some Show', season: 1, episode: 2, path: '/volume1/tv/Some Show (2026)/Season 01/Show - S01E02 - Missouri Mutual Life.mkv' })
            ],
            [older, newer]
        );
        expect(verdict).toMatchObject({ remedy: 'inspect', mergedFrom: ['Some Show', 'Some Show (2026)'] });
    });

    it('keeps the old remedy with no managed folders', () => {
        const verdict = summariseSeries([
            ep({ id: 'b', name: 'Some Show', season: 1, episode: 2, path: '/volume1/tv/Some Show (2026)/Season 01/Show - S01E02 - Missouri Mutual Life.mkv' })
        ]);
        expect(verdict?.remedy).toBe('refresh_metadata');
        expect(verdict?.mergedFrom).toBeUndefined();
    });
});
