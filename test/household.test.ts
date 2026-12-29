import { describe, expect, it } from 'vitest';
import { IdentityResolver } from '../src/core/identity.ts';
import { fenceText } from '../src/core/fence.ts';
import type { MergedItem } from '../src/core/resolver.ts';
import { TracearrAdapter } from '../src/services/tracearr.ts';
import type { MediaServerAdapter } from '../src/services/types.ts';
import { HouseholdPlays, householdSentence } from '../src/tools/household.ts';

const SERVER = '00000000-0000-4000-8000-000000000001';
const PLEX = '00000000-0000-4000-8000-000000000002';
const permissions = { safe_write: false, destructive: false };

const movie = (over: Record<string, unknown> = {}) => ({
    server: SERVER, media_type: 'movie', title: 'Some Film', year: 2020, tmdb_id: 603, imdb_id: 'tt0133093', tvdb_id: null,
    watched_state: 'watched', plays: 2, last_watched_day: '2026-12-01', ...over
});
const episode = (n: number, over: Record<string, unknown> = {}) => ({
    server: SERVER, media_type: 'episode', title: `Episode ${n}`, year: 2024, tmdb_id: null, imdb_id: null, tvdb_id: 9000 + n,
    show_media_id: 'show-1', show_title: 'Some Show', show_tvdb_id: 121361, show_tmdb_id: 1399, show_imdb_id: null,
    season_number: 1, episode_number: n, watched_state: 'watched', plays: 1, last_watched_day: `2026-11-0${n}`, ...over
});

type Setup = { rows?: ReturnType<typeof movie | typeof episode>[]; first?: string | null; status?: number; endless?: boolean; known?: boolean; allow?: boolean[]; noTracearr?: boolean };

function household({ rows = [], first = '2026-10-08T19:17:37.862Z', status, endless = false, known = true, allow = [true], noTracearr = false }: Setup = {}) {
    const seen: URL[] = [];
    const json = (body: unknown, code = 200) => new Response(JSON.stringify(body), { status: code, headers: { 'Content-Type': 'application/json' } });
    const fetchImpl = (async (input: string | URL | Request) => {
        const url = new URL(String(input));
        seen.push(url);
        const q = url.searchParams;
        if (status !== undefined) return json({}, status);
        if (url.pathname.endsWith('/users')) {
            const account = (server_id: string, server_type: string) => ({ server_id, server_type, server_user_id: `a-${server_type}`, external_user_id: 'u1', username: 'sam' });
            return json({ data: known ? [{ id: 'i1', accounts: [account(SERVER, 'jellyfin'), account(PLEX, 'plex')] }] : [], meta: {} });
        }
        if (url.pathname.endsWith('/watched-media')) {
            const hit = q.get('min_state') === 'partial' ? rows : rows.filter(r => r.watched_state === 'watched');
            return json({ data: hit.filter(r => r.server === q.get('server_id') && r.media_type === q.get('media_type')), meta: { nextCursor: endless ? 'more' : null } });
        }
        if (url.pathname.endsWith('/history')) return json({ data: first !== null && first <= (q.get('until') ?? '') ? [{ started_at: first }] : [], meta: {} });
        return json({}, 404);
    }) as unknown as typeof fetch;

    const tracearr = new TracearrAdapter({ url: 'http://192.0.2.10:3000', api_key: 'k', timeout_ms: 5000, permissions }, fetchImpl);
    const servers = allow.map((allow_other_users, i) => {
        const type = i === 0 ? 'jellyfin' : 'plex';
        const adapter = { id: type, type, listUsers: async () => [{ id: 'u1', name: 'sam' }] } as unknown as MediaServerAdapter;
        return { adapter, identity: new IdentityResolver(adapter, { default_user: 'sam', allow_other_users }) };
    });
    const plays = HouseholdPlays.from(noTracearr ? undefined : tracearr, { primary: servers[0]!, ...(servers[1] === undefined ? {} : { secondary: servers[1] }) });
    return { plays, seen };
}
const film = (over: Partial<MergedItem> = {}): MergedItem => ({ kind: 'movie', title: 'Some Film', year: 2020, ids: { tmdb: 603 }, presence: 'both', ...over });
const show = (over: Partial<MergedItem> = {}): MergedItem => ({ kind: 'series', title: 'Some Show', ids: { tvdb: 121361 }, presence: 'both', ...over });
const read = async (setup: Setup) => (await household(setup).plays!.read());

describe('household plays: when they may be read', () => {
    it('exists only when every configured media server allows other users', () => {
        expect(household({ allow: [true] }).plays).toBeDefined();
        expect(household({ allow: [false] }).plays).toBeUndefined();
        // Someone on the closed server may have played it, so "nobody" could not be said.
        expect(household({ allow: [true, false] }).plays).toBeUndefined();
        expect(household({ allow: [true, true] }).plays).toBeDefined();
    });

    it('does not exist without Tracearr or without a media server', () => {
        expect(household({ noTracearr: true }).plays).toBeUndefined();
        expect(household({ allow: [] }).plays).toBeUndefined();
    });
});

describe('household plays: what was played', () => {
    it('finds a film by any shared id', async () => {
        const plays = await read({ rows: [movie()] });
        expect(plays.of(film())).toEqual({ plays: 2, lastPlayed: '2026-12-01', finished: true });
        expect(plays.of(film({ ids: { imdb: 'tt0133093' } }))).toBeDefined();
        expect(plays.of(film({ title: 'Other', ids: { tmdb: 1 } }))).toBeUndefined();
    });

    it('counts a film someone only started', async () => {
        const plays = await read({ rows: [movie({ watched_state: 'partial', plays: 1 })] });
        expect(plays.of(film())).toEqual({ plays: 1, lastPlayed: '2026-12-01', finished: false });
    });

    it('adds a series up from its episodes', async () => {
        // Tracearr's own series list leaves out every series whose files are gone, seen live on 3.3.3.
        const { plays: source, seen } = household({ rows: [episode(1), episode(3, { plays: 2 }), episode(2, { watched_state: 'partial' })] });
        expect((await source!.read()).of(show())).toEqual({ plays: 4, lastPlayed: '2026-11-03', episodesPlayed: 3, episodesFinished: 2 });
        expect(seen.some(u => u.searchParams.get('media_type') === 'show')).toBe(false);
    });

    it('never matches a film id to a series id', async () => {
        const plays = await read({ rows: [movie({ tmdb_id: 1399 })] });
        expect(plays.of(show({ ids: { tmdb: 1399 } }))).toBeUndefined();
    });

    it('matches a row without any id on title, so a play is not missed', async () => {
        const bare = movie({ tmdb_id: null, imdb_id: null });
        const plays = await read({ rows: [bare] });
        expect(plays.of(film({ title: fenceText('some film', { service: 'radarr', field: 'title' }) }))).toBeDefined();
        expect(plays.of(film({ year: 1990 }))).toBeUndefined();
    });

    it('adds two media servers together', async () => {
        const plays = await read({ allow: [true, true], rows: [movie(), movie({ server: PLEX, plays: 3, last_watched_day: '2026-12-10' })] });
        expect(plays.of(film())).toMatchObject({ plays: 5, lastPlayed: '2026-12-10' });
    });

    it('cannot judge an item without ids', async () => {
        const plays = await read({});
        expect(plays.canJudge(film())).toBe(true);
        expect(plays.canJudge(film({ ids: {} }))).toBe(false);
        expect(plays.canJudge(film({ kind: 'artist', ids: { mbid: 'x' } }))).toBe(false);
    });
});

describe('household plays: a play that may be this title under ids it does not share', () => {
    const onlyTvdb = { tmdb_id: null, imdb_id: null, tvdb_id: 5000 };

    it('does not judge a film whose namesake was played under other ids', async () => {
        const plays = await read({ rows: [movie(onlyTvdb)] });
        expect(plays.of(film())).toBeUndefined();
        expect(plays.canJudge(film())).toBe(false);
        expect(householdSentence('Some Film', film(), plays)).toBeUndefined();
    });

    it('does not judge a series whose namesake was played under other ids', async () => {
        const plays = await read({ rows: [episode(1, { show_tmdb_id: null })] });
        expect(plays.canJudge(show({ ids: { tmdb: 1399 } }))).toBe(false);
    });

    it('still judges every other title, so one odd row does not empty the list', async () => {
        const plays = await read({ rows: [movie(onlyTvdb)] });
        expect(plays.canJudge(film({ title: 'Other', ids: { tmdb: 1 } }))).toBe(true);
    });

    it('tells a remake apart by a shared id source or by its year', async () => {
        expect((await read({ rows: [movie()] })).canJudge(film({ ids: { tmdb: 1 } }))).toBe(true);
        expect((await read({ rows: [movie(onlyTvdb)] })).canJudge(film({ year: 1990 }))).toBe(true);
    });

    it('does not judge on title alone when either year is missing', async () => {
        const bare = { tmdb_id: null, imdb_id: null };
        expect((await read({ rows: [movie({ ...bare, year: null })] })).canJudge(film())).toBe(false);
        const { year: _, ...yearless } = film();
        expect((await read({ rows: [movie(bare)] })).canJudge(yearless)).toBe(false);
    });
});

describe('household plays: how far back, and failures', () => {
    it('finds the oldest play in few reads, and reads it once', async () => {
        const { plays, seen } = household({ rows: [movie()] });
        expect((await plays!.read()).since).toBe('2026-10-08');
        const searches = seen.filter(u => u.pathname.endsWith('/history')).length;
        expect(searches).toBeLessThanOrEqual(15);
        await plays!.read();
        expect(seen.filter(u => u.pathname.endsWith('/history'))).toHaveLength(searches);
    });

    it.each([
        ['an outage', { status: 503 }],
        ['a media server Tracearr does not know', { known: false }],
        ['a Tracearr with no plays at all', { first: null }],
        ['a list too long to read whole', { endless: true, rows: [movie()] }]
    ])('fails on %s, so it cannot read as nobody', async (_, setup) => {
        await expect(household(setup).plays!.read()).rejects.toThrow();
    });
});

describe('the delete preview sentence', () => {
    it('says who-free what the household did, and how far back it could see', async () => {
        const plays = await read({ rows: [movie({ watched_state: 'partial', plays: 1 }), episode(1), episode(2, { watched_state: 'partial' })] });
        expect(householdSentence('Some Film (2020)', film(), plays)).toBe('Some Film (2020) was started but not finished by someone in the household: 1 play, last on 2026-12-01.');
        expect(householdSentence('Some Show', show(), plays)).toBe('Some Show was played in the household: 2 plays of 2 episodes, 1 finished, last on 2026-11-02.');
        expect(householdSentence('Other', film({ title: 'Other', ids: { tmdb: 1 } }), plays)).toBe('No play of Other by anyone in the household is recorded since 2026-10-08, when Tracearr\'s history starts.');
        const watched = await read({ rows: [movie()] });
        expect(householdSentence('Some Film (2020)', film(), watched)).toBe('Some Film (2020) was played in the household: 2 plays, last on 2026-12-01.');
    });

    it('does not say nobody played what the media server marks watched', async () => {
        const plays = await read({});
        expect(householdSentence('Some Film', film({ playback: { user: 'sam', watched: true } }), plays)).toBeUndefined();
        expect(householdSentence('Some Film', film({ playback: { user: 'sam', watched: false, playCount: 1 } }), plays)).toBeUndefined();
    });
});
