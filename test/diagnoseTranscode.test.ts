import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IndexInput } from '../src/core/resolver.ts';
import { RadarrAdapter } from '../src/services/radarr.ts';
import { SonarrAdapter } from '../src/services/sonarr.ts';
import type { ServiceAdapter, TranscodeState } from '../src/services/types.ts';
import type { Diagnosis } from '../src/tools/diagnose/chain.ts';
import { DIAGNOSE_BUDGET_MS, TRANSCODE_FILE_LIMIT, TRANSCODE_READ_MS } from '../src/tools/diagnose/evidence.ts';
import { buildDiagnose } from '../src/tools/diagnose/index.ts';
import { LibraryLoader } from '../src/tools/library.ts';

const stub = (id: string, extra: Record<string, unknown>): ServiceAdapter =>
    ({
        id,
        type: id.split('/')[0],
        testConnection: async () => ({ ok: true, service: id, latency_ms: 1 }),
        getVersion: async () => '1.0.0',
        ...extra
    }) as unknown as ServiceAdapter;

type Setup = {
    kind?: 'movie' | 'series';
    hasFile?: boolean;
    /** `null` for an *arr that lists no paths, as Whisparr does not; 'never' for one that does not answer. */
    paths?: string[] | Error | 'never' | null;
    /** By path; an Error stands for a Tdarr that is down, 'never' for one that does not answer, `null` for a stack without one. */
    states?: Record<string, TranscodeState> | Error | 'never' | null;
    asked?: string[];
    arr?: string;
    more?: ServiceAdapter[];
};

function diagnose({ kind = 'movie', hasFile = true, paths = ['/m/a.mkv'], states = {}, asked = [], arr = kind === 'movie' ? 'radarr' : 'sonarr', more = [] }: Setup): Promise<Diagnosis> {
    const row: IndexInput = {
        kind,
        title: 'Some Title',
        year: 2026,
        ids: kind === 'movie' ? { tmdb: 550 } : { tvdb: 550 },
        acquisition: { service: arr, id: '7', monitored: true, hasFile }
    };
    const adapters = [
        stub(arr, {
            listLibrary: async () => [row],
            getQueue: async () => [],
            ...(paths === null
                ? {}
                : {
                      listFilePaths: async (id: string) => {
                          expect(id).toBe('7');
                          if (paths === 'never') return new Promise(() => {});
                          if (paths instanceof Error) throw paths;
                          return paths;
                      }
                  })
        }),
        ...more,
        ...(states === null
            ? []
            : [
                  stub('tdarr', {
                      readTranscodeState: async (p: string) => {
                          asked.push(p);
                          if (states === 'never') return new Promise(() => {});
                          if (states instanceof Error) throw states;
                          return states[p];
                      }
                  })
              ])
    ];
    return buildDiagnose({ adapters, library: new LibraryLoader(adapters, undefined) }, { query: 'Some Title' });
}
const step = (d: Diagnosis) => d.steps.find(s => s.stage === 'transcode');

describe('diagnose_media with Tdarr', () => {
    it.each([
        ['waiting', 'warning', 'has not processed it yet'],
        ['failed', 'warning', 'failed to transcode'],
        ['cancelled', 'warning', 'was cancelled'],
        ['unknown', 'unknown', 'does not know']
    ] as const)('mentions a %s file and keeps the verdict it had without Tdarr', async (state, status, says) => {
        const before = await diagnose({ states: null });
        const d = await diagnose({ states: { '/m/a.mkv': state } });
        expect(step(d)).toMatchObject({ service: 'tdarr', status, detail: expect.stringContaining(says) });
        expect(d.verdict).toEqual({ ...before.verdict, summary: `${before.verdict.summary} ${step(d)?.detail}` });
        expect(d.verdict.stage).toBe('playable');
    });

    it('says nothing in the summary about a file Tdarr is done with', async () => {
        const d = await diagnose({ states: { '/m/a.mkv': 'done' } });
        expect(step(d)?.status).toBe('ok');
        expect(d.verdict).toEqual((await diagnose({ states: null })).verdict);
    });

    it('says a file at another path could not be matched, never that nothing is waiting', async () => {
        const d = await diagnose({ states: { '/other/a.mkv': 'waiting' } });
        expect(step(d)?.status).toBe('unknown');
        expect(d.verdict.summary).toContain('could not be matched in tdarr');
        expect(d.degraded).toEqual([]);
    });

    it('never puts the path itself in the answer', async () => {
        const d = await diagnose({ paths: ['/secret/dir/a.mkv'], states: {} });
        expect(JSON.stringify(d)).not.toContain('/secret');
    });

    it('has no transcode step without Tdarr', async () => {
        expect(step(await diagnose({ states: null }))).toBeUndefined();
    });

    it('skips a title with no file, and asks Tdarr nothing', async () => {
        const asked: string[] = [];
        const d = await diagnose({ hasFile: false, asked });
        expect(step(d)?.status).toBe('skipped');
        expect(asked).toEqual([]);
    });

    it('skips a title whose *arr gives no paths, as Whisparr does not, and says so', async () => {
        const asked: string[] = [];
        const d = await diagnose({ kind: 'series', arr: 'whisparr', paths: null, asked });
        expect(step(d)).toEqual({ stage: 'transcode', status: 'skipped', detail: 'A title in whisparr is not looked up in tdarr.' });
        expect(asked).toEqual([]);
        expect(d.degraded).toEqual([]);
    });

    it('is unknown and names the service when Tdarr or the *arr cannot be read, with the verdict still certain', async () => {
        const down = await diagnose({ states: new Error('down') });
        expect(step(down)?.status).toBe('unknown');
        expect(down.degraded).toEqual(['tdarr']);
        expect(down.verdict.certain).toBe(true);

        const noPaths = await diagnose({ paths: new Error('down') });
        expect(step(noPaths)?.status).toBe('unknown');
        expect(noPaths.degraded).toEqual(['radarr:files']);
    });

    it('counts the files of a series by state', async () => {
        const d = await diagnose({ kind: 'series', paths: ['/1', '/2', '/3', '/4'], states: { '/1': 'waiting', '/2': 'failed', '/3': 'done' } });
        expect(step(d)).toMatchObject({ status: 'warning', detail: expect.stringMatching(/^Of its 4 file\(s\), in tdarr: 1 failed to transcode, 1 waiting to be processed, 1 could not be matched/) });
    });

    it('looks up only the newest files of a long series, and says so', async () => {
        const paths = Array.from({ length: 50 }, (_, i) => `/${i}`);
        const asked: string[] = [];
        const d = await diagnose({ kind: 'series', paths, asked, states: Object.fromEntries(paths.map(p => [p, 'done' as const])) });
        expect(asked).toHaveLength(TRANSCODE_FILE_LIMIT);
        expect(asked).toContain('/0');
        expect(step(d)?.detail).toBe(`tdarr is done with the newest ${TRANSCODE_FILE_LIMIT} of its 50 files.`);
    });
});

describe('a transcode lookup that never answers', () => {
    afterEach(() => {
        vi.useRealTimers();
    });
    const at = new Date(Date.now() + 3 * 86_400_000).toISOString();
    const reclaimerr = (reads: string[]) =>
        stub('reclaimerr', {
            readCleanupStatus: async () => {
                reads.push('reclaimerr');
                return { service: 'reclaimerr', candidates: [{ id: '1', kind: 'movie', scope: 'movie', title: 'Some Title', tmdbId: 550, rules: ['old'], operation: 'delete', state: 'scheduled', eligibleAt: at }], protections: [], removals: [] };
            }
        });

    it.each([
        ['Tdarr', { states: 'never' }, 'tdarr'],
        ['the file paths', { paths: 'never' }, 'radarr:files']
    ] as const)('gives up on %s early, and the cleanup service is still asked', async (_, setup, id) => {
        vi.useFakeTimers();
        const reads: string[] = [];
        let done: Diagnosis | undefined;
        const pending = diagnose({ ...setup, more: [reclaimerr(reads)] }).then(d => (done = d));
        await vi.advanceTimersByTimeAsync(TRANSCODE_READ_MS);
        expect(done).toBeDefined();
        const d = await pending;
        expect(reads).toEqual(['reclaimerr']);
        expect(d.degraded).toEqual([id]);
        expect(step(d)?.status).toBe('unknown');
        expect(d.verdict.summary).toContain('old');
        expect(d.verdict).toEqual((await diagnose({ states: null, more: [reclaimerr([])] })).verdict);
    });

    it('leaves time for the reads that follow, even with both of its own at their limit', () => {
        expect(2 * TRANSCODE_READ_MS).toBeLessThan(DIAGNOSE_BUDGET_MS);
    });
});

describe('the file paths Radarr and Sonarr give', () => {
    const config = { url: 'http://192.0.2.10', api_key: 'k', timeout_ms: 5000, permissions: { safe_write: false, destructive: false } };
    const answering = (body: unknown) => (async () => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
    const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));

    it('reads the path of the film file from a captured movie, unfenced', async () => {
        const movie = (fixture('radarr/movie') as { movieFile?: { path?: string } }[]).find(m => m.movieFile?.path !== undefined);
        expect(movie).toBeDefined();
        const [path] = await new RadarrAdapter(config, answering(movie)).listFilePaths('1');
        expect(path).toBe(movie?.movieFile?.path);
        expect(path).not.toContain('<<');
        expect(await new RadarrAdapter(config, answering({ id: 1, hasFile: false })).listFilePaths('1')).toEqual([]);
    });

    it('lists every captured episode file, newest first', async () => {
        const files = fixture('sonarr/episodefile') as { path: string; dateAdded: string }[];
        const paths = await new SonarrAdapter(config, answering(files)).listFilePaths('15');
        expect([...paths].sort()).toEqual(files.map(f => f.path).sort());
        const dates = paths.map(p => files.find(f => f.path === p)!.dateAdded);
        expect(dates).toEqual([...dates].sort().reverse());
    });
});
