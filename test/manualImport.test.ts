import { describe, expect, it } from 'vitest';
import type { KeyedServiceConfig } from '../src/config/schema.ts';
import { RadarrAdapter } from '../src/services/radarr.ts';
import { SonarrAdapter } from '../src/services/sonarr.ts';
import { jsonResponse } from './helpers/serve.ts';

/**
 * "It is in SABnzbd and Jellyfin still cannot see it" — the download finished
 * and the *arr never took it. A library scan does not help: the file is still
 * in the client's folder.
 */
const keyed = (port: number): KeyedServiceConfig => ({
    url: `http://192.0.2.10:${port}`,
    api_key: 'k',
    timeout_ms: 10_000,
    permissions: { safe_write: false, destructive: false }
});

const CANDIDATES = [
    {
        path: '/downloads/Heat.1995.mkv',
        relativePath: 'Heat.1995.mkv',
        size: 8_000_000_000,
        movie: { id: 15, title: 'Heat' },
        quality: { quality: { id: 7, name: 'Bluray-1080p' } },
        languages: [{ id: 1, name: 'English' }],
        releaseGroup: 'GROUP',
        rejections: []
    },
    {
        path: '/downloads/sample.mkv',
        relativePath: 'sample.mkv',
        size: 2_000_000,
        rejections: [{ reason: 'Unknown movie' }]
    }
];

function stack(candidates: unknown = CANDIDATES, queue: unknown[] = []) {
    const sent: { path: string; search: string; method: string; body: Record<string, unknown> | undefined }[] = [];

    const impl = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        const method = init?.method ?? 'GET';
        sent.push({
            path: url.pathname,
            search: url.search,
            method,
            body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined
        });

        if (url.pathname === '/api/v3/manualimport') {
            // A number stands for the status the service answers with, which is
            // how the 500 cases below are written.
            return typeof candidates === 'number'
                ? jsonResponse({ message: 'Object reference not set to an instance of an object.' }, candidates)
                : jsonResponse(candidates);
        }
        if (url.pathname === '/api/v3/queue') return jsonResponse({ records: queue, totalRecords: queue.length });
        if (url.pathname === '/api/v3/command') return jsonResponse({ id: 91, name: 'ManualImport', status: 'queued' });
        return jsonResponse({ message: 'not found' }, 404);
    }) as unknown as typeof fetch;

    return { impl, sent };
}

/**
 * Radarr and Sonarr answer HTTP 500 for a download that has not finished — see
 * the note on `explainUnfinishedDownload`. These rows are what `/queue` says
 * about such a download, taken from a live Radarr 6.3.0.10514.
 */
const RUNNING_ROW = {
    id: 1,
    title: 'Heat.1995.mkv',
    downloadId: 'nzo_abc',
    status: 'queued',
    trackedDownloadState: 'downloading',
    movieId: 15
};

describe('manual import candidates', () => {
    it('reports what the service matched and what it will not take', async () => {
        const rows = await new RadarrAdapter(keyed(7878), stack().impl).listImportCandidates('nzo_abc');

        expect(rows).toHaveLength(2);
        expect(rows[0]?.matchedTitle).toContain('Heat');
        expect(rows[0]?.rejections).toEqual([]);
        expect(rows[1]?.rejections.join(' ')).toContain('Unknown movie');
    });

    it('fences the rejection reason and the file name, which are upstream text', async () => {
        const rows = await new RadarrAdapter(keyed(7878), stack().impl).listImportCandidates('nzo_abc');
        expect(rows[1]?.rejections[0]).toMatch(/untrusted/);
        expect(rows[0]?.display).toMatch(/untrusted/);
    });

    it('asks by download id', async () => {
        const s = stack();
        await new RadarrAdapter(keyed(7878), s.impl).listImportCandidates('nzo_abc');
        expect(s.sent[0]?.search).toContain('downloadId=nzo_abc');
    });
});

describe('running a manual import', () => {
    it('imports only the files the service is willing to take', async () => {
        const s = stack();
        await new RadarrAdapter(keyed(7878), s.impl).runManualImport('nzo_abc');

        const command = s.sent.find(x => x.method === 'POST')?.body as {
            name: string;
            importMode: string;
            files: { path: string; movieId: number; quality: unknown }[];
        };
        expect(command.name).toBe('ManualImport');
        expect(command.importMode).toBe('auto');
        expect(command.files).toHaveLength(1);
        expect(command.files[0]).toMatchObject({ path: '/downloads/Heat.1995.mkv', movieId: 15 });
    });

    const TWO = [
        CANDIDATES[0],
        { ...CANDIDATES[0], path: '/downloads/Heat.1995.part2.mkv', relativePath: 'Heat.1995.part2.mkv' }
    ];

    it('imports only the files the preview listed', async () => {
        const s = stack(TWO);
        await new RadarrAdapter(keyed(7878), s.impl).runManualImport('nzo_abc', undefined, ['/downloads/Heat.1995.mkv']);
        const files = (s.sent.find(x => x.method === 'POST')?.body as { files: { path: string }[] }).files;
        expect(files.map(f => f.path)).toEqual(['/downloads/Heat.1995.mkv']);
    });

    it('refuses when a previewed file is no longer importable, and posts nothing', async () => {
        const s = stack(TWO);
        await expect(
            new RadarrAdapter(keyed(7878), s.impl).runManualImport('nzo_abc', undefined, ['/downloads/Gone.mkv'])
        ).rejects.toThrow(/changed since the preview/);
        expect(s.sent.some(x => x.method === 'POST')).toBe(false);
    });

    /**
     * A row with no path is dropped from the candidates, so the candidate list
     * is shorter than the rows. Pairing them by position put each verdict on
     * the row before its own: here the clean film's verdict landed on the
     * pathless row, and the rejected sample's on the film.
     */
    it('pairs each file with its own verdict when a row before it has no path', async () => {
        const s = stack([{ relativePath: 'no path here', rejections: [] }, ...CANDIDATES]);
        await new RadarrAdapter(keyed(7878), s.impl).runManualImport('nzo_abc');

        const command = s.sent.find(x => x.method === 'POST')?.body as { files: { path?: string; movieId?: number }[] };
        expect(command.files).toEqual([expect.objectContaining({ path: '/downloads/Heat.1995.mkv', movieId: 15 })]);
    });

    /** The harmful shape: by position, the rejected sample took the film's clean verdict and was posted. */
    it('never posts a file the service rejected because a pathless row shifted the pairing', async () => {
        const [film, sample] = CANDIDATES;
        const s = stack([{ relativePath: 'no path here', rejections: [] }, sample, film]);
        await new RadarrAdapter(keyed(7878), s.impl).runManualImport('nzo_abc');

        const command = s.sent.find(x => x.method === 'POST')?.body as { files: { path?: string }[] };
        expect(command.files.map(f => f.path)).toEqual(['/downloads/Heat.1995.mkv']);
    });

    it('echoes the quality the service reported rather than inventing one', async () => {
        const s = stack();
        await new RadarrAdapter(keyed(7878), s.impl).runManualImport('nzo_abc');
        const files = (s.sent.find(x => x.method === 'POST')?.body as { files: { quality: unknown }[] }).files;
        expect(files[0]?.quality).toEqual({ quality: { id: 7, name: 'Bluray-1080p' } });
    });

    it('posts the raw path, never the fenced display form', async () => {
        const s = stack();
        await new RadarrAdapter(keyed(7878), s.impl).runManualImport('nzo_abc');
        expect(JSON.stringify(s.sent.find(x => x.method === 'POST')?.body)).not.toContain('untrusted');
    });

    it('refuses when every file is rejected, naming the reasons', async () => {
        const s = stack([CANDIDATES[1]]);
        await expect(new RadarrAdapter(keyed(7878), s.impl).runManualImport('nzo_bad')).rejects.toThrow(
            /Unknown movie/
        );
        expect(s.sent.some(x => x.method === 'POST')).toBe(false);
    });

    it('refuses when the service knows nothing about that download id', async () => {
        const s = stack([]);
        await expect(new RadarrAdapter(keyed(7878), s.impl).runManualImport('gone')).rejects.toThrow(/get_queue/);
    });

    it('sends the episode ids Sonarr placed the file in', async () => {
        const s = stack([
            {
                path: '/downloads/Taboo.S01E01.mkv',
                relativePath: 'Taboo.S01E01.mkv',
                series: { id: 7, title: 'Taboo' },
                seasonNumber: 1,
                episodes: [{ id: 101 }],
                quality: { quality: { id: 4 } },
                rejections: []
            }
        ]);
        await new SonarrAdapter(keyed(8989), s.impl).runManualImport('nzo_taboo');

        const files = (s.sent.find(x => x.method === 'POST')?.body as { files: Record<string, unknown>[] }).files;
        expect(files[0]).toMatchObject({ seriesId: 7, seasonNumber: 1, episodeIds: [101] });
    });

    /** `ManualImport` with no episode ids is accepted and imports nothing. */
    it('treats a Sonarr file matched to no episode as not importable', async () => {
        const s = stack([
            { path: '/downloads/x.mkv', series: { id: 7, title: 'Taboo' }, episodes: [], rejections: [] }
        ]);
        await expect(new SonarrAdapter(keyed(8989), s.impl).runManualImport('nzo_x')).rejects.toThrow(
            /no episode matched/
        );
    });
});

/**
 * The live integration run caught this: previewing an import for a download
 * that is still running answers HTTP 500, because both services dereference a
 * null `ImportItem`. `UpstreamError: HTTP 500 at /api/v3/manualimport` tells a
 * model nothing it can act on; "it has not finished downloading" does.
 */
describe('a download that has not finished', () => {
    it('says so, rather than reporting a bare upstream error', async () => {
        const s = stack(500, [RUNNING_ROW]);
        await expect(new RadarrAdapter(keyed(7878), s.impl).listImportCandidates('nzo_abc')).rejects.toThrow(
            /has not finished downloading/
        );
    });

    it('names the state get_queue reports, so the model can say what to wait for', async () => {
        const s = stack(500, [RUNNING_ROW]);
        await expect(new RadarrAdapter(keyed(7878), s.impl).runManualImport('nzo_abc')).rejects.toThrow(
            /queued\/downloading/
        );
        expect(s.sent.some(x => x.method === 'POST')).toBe(false);
    });

    it('explains Sonarr the same way — its copy of the method has the same hole', async () => {
        const s = stack(500, [{ ...RUNNING_ROW, movieId: undefined, seriesId: 7 }]);
        await expect(new SonarrAdapter(keyed(8989), s.impl).listImportCandidates('nzo_abc')).rejects.toThrow(
            /has not finished downloading/
        );
    });

    // The *arrs read a usenet download as paused when the client or its whole queue paused it, SABnzbd's
    // wait for post-processing included, and while NZBGet's paused extra repair files are all it has left,
    // into post-processing (`Nzbget`), where waiting is the remedy. A torrent pauses only in its client; a
    // row with no protocol gets the usenet wording.
    const USENET =
        /^get_queue reports it as paused\/downloading: the client or its whole queue paused it, or it is post-processing; diagnose_media on it says which\. There is nothing to import until the download client says the item is complete: .*\. Resume it with pause_downloads, or wait for the post-processing, then try again\.$/;
    it.each<[string, string | undefined, RegExp]>([
        ['usenet', 'usenet', USENET],
        ['protocol-less', undefined, USENET],
        [
            'torrent',
            'torrent',
            /^get_queue reports it as paused\/downloading: the client paused it\. There is nothing to import until the download client says the item is complete: .*\. Resume it with pause_downloads, then try again\.$/
        ]
    ])('says a paused %s download is resumed, or waited for while it post-processes', async (_case, protocol, remedy) => {
        const s = stack(500, [{ ...RUNNING_ROW, status: 'paused', ...(protocol === undefined ? {} : { protocol }) }]);
        const err = (await new RadarrAdapter(keyed(7878), s.impl).runManualImport('nzo_abc').catch((e: unknown) => e)) as { message: string; remedy: string };
        expect(err.message).toMatch(/has not finished downloading/);
        expect(err.remedy).toMatch(remedy);
        expect(err.remedy).not.toMatch(/Wait for it to finish/);
        expect(s.sent.some(x => x.method === 'POST')).toBe(false);
    });

    /** A download that has failed is not going to finish, so "wait for it" would be the wrong remedy. */
    it('names a failed download as failed, rather than as unfinished', async () => {
        const s = stack(500, [{ ...RUNNING_ROW, status: 'failed', trackedDownloadState: 'downloading' }]);
        await expect(new RadarrAdapter(keyed(7878), s.impl).runManualImport('nzo_abc')).rejects.toMatchObject({
            message: expect.stringMatching(/is failed in the download client/),
            remedy: expect.stringMatching(/remove_queue_item/)
        });
        expect(s.sent.some(x => x.method === 'POST')).toBe(false);
    });

    // Until the service's next queue refresh (about a minute) a failed row with a
    // grab record is still listed, and blocklisting it is right; without a record
    // remove_queue_item's preview says it blocklists nothing. So the hint stays,
    // without promising a replacement.
    it('offers a blocklist for a bad release without promising another one', async () => {
        const s = stack(500, [{ ...RUNNING_ROW, status: 'failed' }]);
        const err = (await new RadarrAdapter(keyed(7878), s.impl).runManualImport('nzo_abc').catch((e: unknown) => e)) as { remedy?: string };
        expect(err.remedy).toContain('remove_queue_item removes it, with `blocklist: true` if the release itself is bad; or fix it in the download client and try again.');
    });

    /** `warning` is usually a stalled torrent, which often finishes later: stuck, not stopped. */
    it('names a warning as a warning, points at the row\'s own reasons, and does not say it will not finish', async () => {
        const s = stack(500, [{ ...RUNNING_ROW, status: 'warning', trackedDownloadState: 'downloading' }]);
        const err = await new RadarrAdapter(keyed(7878), s.impl).runManualImport('nzo_abc').catch((e: unknown) => e);
        expect(err).toMatchObject({
            message: expect.stringMatching(/has a warning in the download client/),
            remedy: expect.stringMatching(/get_queue at `detail: "full"` shows that row's `errorMessage`, and any `statusMessages`, which say why.*often finishes later/)
        });
        expect((err as { remedy: string }).remedy).not.toMatch(/remove_queue_item/);
        expect(s.sent.some(x => x.method === 'POST')).toBe(false);
    });

    // `Sabnzbd`: a failed unpack is a warning from SABnzbd's history, with every
    // byte downloaded. Waiting does not clear it, so the stall advice is left out.
    it('names the call that runs a finished usenet download with a warning again, instead of saying to wait', async () => {
        const s = stack(500, [{ ...RUNNING_ROW, downloadId: 'SABnzbd_nzo_abc', status: 'warning', protocol: 'usenet', size: 1000, sizeleft: 0 }]);
        const err = (await new RadarrAdapter(keyed(7878), s.impl).runManualImport('SABnzbd_nzo_abc').catch((e: unknown) => e)) as { message: string; remedy: string };
        expect(err.message).toMatch(/SABnzbd_nzo_abc has a warning in the download client/);
        expect(err.remedy).toBe(
            'get_queue reports it as warning/downloading: the client finished with it but reports a problem, which waiting does not clear, so there is nothing to import. SABnzbd could not unpack it (a write error or a full disk): fix that, then retry it in SABnzbd, or with retry_download and `id` "SABnzbd_nzo_abc" on the SABnzbd that holds it.'
        );
        expect(s.sent.some(x => x.method === 'POST')).toBe(false);
    });

    // The row is found whatever case the id was given in, and SABnzbd only knows its own spelling.
    it('names the id as the *arr reports it, not as it was typed', async () => {
        const s = stack(500, [{ ...RUNNING_ROW, downloadId: 'SABnzbd_nzo_abc', status: 'warning', protocol: 'usenet', size: 1000, sizeleft: 0 }]);
        const err = (await new RadarrAdapter(keyed(7878), s.impl).runManualImport('sabnzbd_nzo_abc').catch((e: unknown) => e)) as { remedy: string };
        expect(err.remedy).toContain('with retry_download and `id` "SABnzbd_nzo_abc" on the SABnzbd that holds it.');
    });

    // `QBittorrent`: a torrent can be a warning with nothing left too, and may still clear.
    it('keeps the general warning remedy for a torrent with nothing left', async () => {
        const s = stack(500, [{ ...RUNNING_ROW, downloadId: 'ABC123', status: 'warning', protocol: 'torrent', size: 1000, sizeleft: 0 }]);
        const err = (await new RadarrAdapter(keyed(7878), s.impl).runManualImport('ABC123').catch((e: unknown) => e)) as { remedy: string };
        expect(err.remedy).toMatch(/A stalled torrent often finishes later/);
    });

    it.each([
        ['bytes still to come', 1000, 400],
        ['no size', 0, 0]
    ])('keeps the general warning remedy for a usenet download with %s', async (_case, size, sizeleft) => {
        const s = stack(500, [{ ...RUNNING_ROW, downloadId: 'SABnzbd_nzo_abc', status: 'warning', protocol: 'usenet', size, sizeleft }]);
        const err = (await new RadarrAdapter(keyed(7878), s.impl).runManualImport('SABnzbd_nzo_abc').catch((e: unknown) => e)) as { remedy: string };
        expect(err.remedy).toMatch(/shows that row's `errorMessage`/);
        expect(err.remedy).not.toMatch(/retry_download/);
    });

    // A tracked download's status is one of the client's six, and a held
    // release has no download id, so this is only the fallback for anything
    // else, such as `unknown`.
    it('says only that it is not completed for a status it does not know', async () => {
        const s = stack(500, [{ ...RUNNING_ROW, status: 'unknown' }]);
        await expect(new RadarrAdapter(keyed(7878), s.impl).listImportCandidates('nzo_abc')).rejects.toMatchObject({
            message: expect.stringMatching(/nzo_abc is not completed./),
            remedy: expect.stringMatching(/reports it as unknown/)
        });
    });

    it('matches the queue row whatever case the download id was given in', async () => {
        const s = stack(500, [{ ...RUNNING_ROW, downloadId: 'ABC123' }]);
        await expect(new RadarrAdapter(keyed(7878), s.impl).listImportCandidates('abc123')).rejects.toThrow(
            /has not finished downloading/
        );
    });

    /**
     * The guard that keeps this from becoming a catch-all: a 500 on a download
     * the client has finished is a real fault, and calling it "still
     * downloading" would send someone looking in the wrong place.
     */
    it('leaves a 500 on a completed download as the upstream error it is', async () => {
        const s = stack(500, [{ ...RUNNING_ROW, status: 'completed', trackedDownloadState: 'importBlocked' }]);
        await expect(new RadarrAdapter(keyed(7878), s.impl).listImportCandidates('nzo_abc')).rejects.toThrow(
            /HTTP 500/
        );
    });

    it('leaves a 500 the queue says nothing about alone', async () => {
        const s = stack(500, []);
        await expect(new RadarrAdapter(keyed(7878), s.impl).listImportCandidates('nzo_abc')).rejects.toThrow(
            /HTTP 500/
        );
    });

    /** An unknown id is a 200 and an empty list upstream, not a 500. */
    it('still refuses an unknown download id on its own terms', async () => {
        const s = stack([], [RUNNING_ROW]);
        await expect(new RadarrAdapter(keyed(7878), s.impl).runManualImport('nzo_abc')).rejects.toThrow(/get_queue/);
    });
});

/**
 * The mislabel every signal agrees with: the file named E03 is the Pilot, and
 * each other file is one episode late. Sonarr's `/manualimport?seriesId=`
 * reports the association it already has, which is what these rows are.
 */
const EPISODES = [
    { id: 101, seasonNumber: 1, episodeNumber: 1, episodeFileId: 11 },
    { id: 102, seasonNumber: 1, episodeNumber: 2, episodeFileId: 12 },
    { id: 103, seasonNumber: 1, episodeNumber: 3, episodeFileId: 13 },
    { id: 104, seasonNumber: 1, episodeNumber: 4, episodeFileId: 0 }
];
const SERIES_FILES = [1, 2, 3].map(n => ({
    path: `/tv/Show/Season 01/Show - S01E0${n}.mkv`,
    relativePath: `Season 01/Show - S01E0${n}.mkv`,
    episodeFileId: 10 + n,
    series: { id: 5, title: 'Show' },
    seasonNumber: 1,
    episodes: [{ id: 100 + n }],
    quality: { quality: { id: 7, name: 'Bluray-1080p' } },
    languages: [{ id: 1, name: 'English' }],
    releaseGroup: 'GROUP',
    rejections: []
}));

/**
 * What `/api/v3/rename?seriesId=` reports after the rotation has been applied:
 * every file's wanted name is the name another file in the same set is still
 * using. Series-relative, the shape a live Sonarr returns (#264).
 */
const PENDING_RENAMES = [
    { episodeFileId: 11, existingPath: 'Season 01/Show - S01E01.mkv', newPath: 'Season 01/Show - S01E02.mkv' },
    { episodeFileId: 12, existingPath: 'Season 01/Show - S01E02.mkv', newPath: 'Season 01/Show - S01E03.mkv' },
    { episodeFileId: 13, existingPath: 'Season 01/Show - S01E03.mkv', newPath: 'Season 01/Show - S01E01.mkv' }
];

/**
 * A Sonarr that applies what it is told: the `ManualImport` command moves each
 * path onto the episode ids it was given, and `/api/v3/episode` answers with
 * the association that results. Modelled rather than stubbed flat, because the
 * remap now checks that what it asked for is what landed — a stub that always
 * replays the old association would fail that check for the right reason and
 * prove nothing (#264).
 *
 * `halfApplies` is the failure seen live: Sonarr reports the command
 * `completed` and `successful` while one file never moves.
 */
function seriesStack(
    opts: { renames?: unknown[]; message?: string; omitMessage?: boolean; halfApplies?: boolean; renameStatus?: string } = {}
) {
    const sent: { path: string; method: string; body: Record<string, unknown> | undefined }[] = [];
    let lastCommand = 'ManualImport';
    const episodes = EPISODES.map(e => ({ ...e }));

    const apply = (files: { path?: string; episodeIds?: number[] }[]) => {
        const fileIdOf = (path: string) => SERIES_FILES.find(f => f.path === path)?.episodeFileId;
        const moves = opts.halfApplies === true ? files.slice(0, -1) : files;
        for (const f of moves) {
            const fileId = fileIdOf(f.path ?? '');
            for (const id of f.episodeIds ?? []) {
                const episode = episodes.find(e => e.id === id);
                if (episode !== undefined && fileId !== undefined) episode.episodeFileId = fileId;
            }
        }
    };

    const impl = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
        sent.push({ path: url.pathname + url.search, method, body });

        if (url.pathname === '/api/v3/manualimport') return jsonResponse(SERIES_FILES);
        if (url.pathname === '/api/v3/episode') return jsonResponse(episodes);
        // Sonarr lists what still wants renaming, so once the second rename has
        // run the answer is empty — or the remap would rightly report it undone.
        if (url.pathname === '/api/v3/rename') {
            return jsonResponse(sent.filter(x => x.body?.name === 'RenameFiles').length >= 2 ? [] : (opts.renames ?? []));
        }
        if (url.pathname === '/api/v3/series/5') return jsonResponse({ id: 5, seriesType: 'standard' });
        if (url.pathname === '/api/v3/config/naming') {
            if (method === 'PUT') return new Response(null, { status: 202 });
            return jsonResponse({ id: 1, standardEpisodeFormat: '{Series Title} - S{season:00}E{episode:00}' });
        }
        if (url.pathname === '/api/v3/history') return jsonResponse({ records: [] });
        // The two-pass rename refuses to start behind a busy queue.
        if (url.pathname === '/api/v3/command' && method === 'GET') return jsonResponse([]);
        if (url.pathname === '/api/v3/command' && method === 'POST') {
            lastCommand = String(body?.name ?? 'ManualImport');
            if (lastCommand === 'ManualImport') {
                apply((body?.files ?? []) as { path?: string; episodeIds?: number[] }[]);
            }
            return jsonResponse({ id: 92, name: lastCommand, status: 'queued' });
        }
        // Settles immediately — the wait itself is covered in
        // test/arrCommands.test.ts rather than re-asserted per caller.
        if (url.pathname === '/api/v3/command/92') {
            return jsonResponse({
                id: 92,
                name: lastCommand,
                status: lastCommand === 'RenameFiles' ? (opts.renameStatus ?? 'completed') : 'completed',
                result: 'successful',
                ...(lastCommand === 'RenameFiles' && opts.omitMessage !== true
                    ? { message: opts.message ?? '1 selected episode files renamed for Show' }
                    : {})
            });
        }
        return jsonResponse({ message: 'not found' }, 404);
    }) as unknown as typeof fetch;
    return { sonarr: new SonarrAdapter(keyed(8989), impl), sent };
}

const ROTATION = [
    { path: 'Season 01/Show - S01E03.mkv', season: 1, episode: 1 },
    { path: 'Season 01/Show - S01E01.mkv', season: 1, episode: 2 },
    { path: '/tv/Show/Season 01/Show - S01E02.mkv', season: 1, episode: 3 }
];

describe('remapping episodes', () => {
    /** Reported on #275: `rotation` drives what the preview promises, so it has
     *  to describe the moves that will be sent, and only a true cycle is a
     *  deadlock. */
    describe('predicting which renames can go through', () => {
        const plan = async (reassignments: { path: string; season: number; episode: number }[]) => {
            const { rotation, chain, moves } = await seriesStack().sonarr.planEpisodeRemap('5', reassignments);
            return { rotation, chain, moves: moves.length };
        };

        it('is not a rotation when the only held target belongs to a file already in place', async () => {
            expect(
                await plan([
                    { path: 'Season 01/Show - S01E01.mkv', season: 1, episode: 1 },
                    { path: 'Season 01/Show - S01E03.mkv', season: 1, episode: 4 }
                ])
            ).toEqual({ rotation: false, chain: false, moves: 1 });
        });

        it('calls a chain a chain: the tail renames and another pass finishes the head', async () => {
            expect(
                await plan([
                    { path: 'Season 01/Show - S01E01.mkv', season: 1, episode: 2 },
                    { path: 'Season 01/Show - S01E02.mkv', season: 1, episode: 4 }
                ])
            ).toEqual({ rotation: false, chain: true, moves: 2 });
        });

        it('calls a true cycle a rotation', async () => {
            expect(await plan(ROTATION)).toEqual({ rotation: true, chain: false, moves: 3 });
        });
    });

    it('applies the whole rotation as one command, with the episodes the caller gave', async () => {
        const s = seriesStack();
        await s.sonarr.runEpisodeRemap('5', ROTATION);

        const posts = s.sent.filter(x => x.method === 'POST');
        const command = posts[0]?.body as { name: string; importMode?: string; files: Record<string, unknown>[] };
        expect(command.name).toBe('ManualImport');
        expect(command.importMode).toBeUndefined();
        expect(command.files).toEqual([
            expect.objectContaining({ path: '/tv/Show/Season 01/Show - S01E03.mkv', seriesId: 5, episodeIds: [101] }),
            expect.objectContaining({ path: '/tv/Show/Season 01/Show - S01E01.mkv', episodeIds: [102] }),
            expect.objectContaining({ path: '/tv/Show/Season 01/Show - S01E02.mkv', episodeIds: [103] })
        ]);
        expect(command.files[0]).toMatchObject({ quality: SERIES_FILES[0]?.quality, releaseGroup: 'GROUP' });
        expect(command.files[0]).not.toHaveProperty('downloadId');
    });

    it('reads the association Sonarr has, not a folder to parse', async () => {
        const s = seriesStack();
        await s.sonarr.planEpisodeRemap('5', ROTATION);
        expect(s.sent.map(x => x.path)).toContain('/api/v3/manualimport?seriesId=5');
    });

    /** The half-applied rotation from #264: the displaced file becomes a row
     *  no episode points at. */
    it('refuses a move that would orphan the file already on the target, and sends nothing', async () => {
        const s = seriesStack();
        await expect(s.sonarr.runEpisodeRemap('5', [ROTATION[0]!])).rejects.toThrow(/S01E01.*not in reassignments/);
        expect(s.sent.filter(x => x.method === 'POST')).toHaveLength(0);
    });

    it('leaves out files already on the episode asked for', async () => {
        const s = seriesStack();
        await s.sonarr.runEpisodeRemap('5', [
            { path: 'Season 01/Show - S01E01.mkv', season: 1, episode: 2 },
            { path: 'Season 01/Show - S01E02.mkv', season: 1, episode: 1 },
            { path: 'Season 01/Show - S01E03.mkv', season: 1, episode: 3 }
        ]);

        const command = s.sent.find(x => x.method === 'POST' && (x.body as { name?: string })?.name === 'ManualImport')
            ?.body as { files: { path: string }[] };
        expect(command.files.map(f => f.path)).not.toContain('/tv/Show/Season 01/Show - S01E03.mkv');
        expect(command.files).toHaveLength(2);
    });

    /**
     * The rename is part of the remap: it needs the ids Sonarr assigns while
     * reassigning, and `RenameSeries` — what `action: "rename"` sends — would
     * rename the whole series instead of the files that moved (#264).
     */
    it('renames only the files it moved, by the ids Sonarr assigned', async () => {
        const s = seriesStack({
            renames: [
                { episodeFileId: 11, existingPath: 'Season 01/Show - S01E01.mkv', newPath: 'Season 01/Show - S01E09.mkv' }
            ],
            message: '1 selected episode files renamed for Show'
        });
        const out = await s.sonarr.runEpisodeRemap('5', ROTATION);

        const rename = s.sent.find(x => x.method === 'POST' && (x.body as { name?: string })?.name === 'RenameFiles');
        expect(rename?.body).toMatchObject({ seriesId: 5, files: [11] });
        expect(out.renamed).toBe(1);
        expect(out.blocked).toEqual([]);
    });

    /**
     * The rotation from the issue: every new name is another moved file's
     * current name, so nothing has a free destination and one `RenameFiles`
     * would answer `completed` having renamed nothing. It goes through two
     * passes under a temporary naming format instead — arrRename.test.ts
     * covers what that does and what bounds it.
     */
    it('renames a rotation through two passes rather than leaving the names wrong', async () => {
        const s = seriesStack({ renames: PENDING_RENAMES, message: '3 selected episode files renamed for Show' });
        const out = await s.sonarr.runEpisodeRemap('5', ROTATION);

        const passes = s.sent.filter(x => (x.body as { name?: string })?.name === 'RenameFiles');
        expect(passes).toHaveLength(2);
        expect(s.sent.filter(x => x.path === '/api/v3/config/naming' && x.method === 'PUT')).toHaveLength(2);
        expect(out.renamed).toBe(3);
        expect(out.blocked).toEqual([]);
    });

    /** The mixed case: a destination held by a file this remap did not move is
     *  not a rotation, and no format change is warranted for it. */
    it('renames what it can and names a destination held by a file it did not move', async () => {
        const s = seriesStack({
            renames: [
                { episodeFileId: 11, existingPath: 'Season 01/Show - S01E01.mkv', newPath: 'Season 01/Show - S01E09.mkv' },
                { episodeFileId: 12, existingPath: 'Season 01/Show - S01E02.mkv', newPath: 'Season 01/Show - S01E03.mkv' }
            ],
            message: '1 selected episode files renamed for Show'
        });
        const out = await s.sonarr.runEpisodeRemap('5', ROTATION);

        expect(s.sent.filter(x => x.path === '/api/v3/config/naming' && x.method === 'PUT')).toHaveLength(0);
        expect(out.renamed).toBe(1);
        expect(out.blocked).toHaveLength(1);
        // Fenced before a model reads it, like `display`.
        expect(out.blocked[0]?.path).toContain('Season 01/Show - S01E02.mkv');
        expect(out.blocked[0]?.path).toMatch(/untrusted/);
    });

    /**
     * `completed` is not the signal. A blocked rename reports exactly that
     * status with a count of zero, so the count is what decides.
     */
    it('refuses to report success when Sonarr renamed fewer files than it was given', async () => {
        const s = seriesStack({
            renames: [
                { episodeFileId: 11, existingPath: 'Season 01/Show - S01E01.mkv', newPath: 'Season 01/Show - S01E09.mkv' },
                { episodeFileId: 12, existingPath: 'Season 01/Show - S01E02.mkv', newPath: 'Season 01/Show - S01E08.mkv' }
            ],
            message: '0 selected episode files renamed for Show'
        });

        await expect(s.sonarr.runEpisodeRemap('5', ROTATION)).rejects.toThrow(/renamed only 0 of 2/);
        // The message names the series, so it is fenced like the title.
        await expect(s.sonarr.runEpisodeRemap('5', ROTATION)).rejects.toThrow(
            /<<untrusted:sonarr\.message>>0 selected episode files renamed for Show<<\/>>/
        );
    });

    /** A build that stops sending the message is not a build that renamed
     *  nothing — the two must not read the same. Sonarr accepted the command
     *  and reported no fault, so the files it was given count as renamed. */
    it('does not read a missing message as nothing renamed', async () => {
        const s = seriesStack({
            renames: [
                { episodeFileId: 11, existingPath: 'Season 01/Show - S01E01.mkv', newPath: 'Season 01/Show - S01E09.mkv' }
            ],
            omitMessage: true
        });
        const out = await s.sonarr.runEpisodeRemap('5', ROTATION);
        expect(out.renamed).toBe(1);
    });

    /** A rename that failed (permission denied, a read-only disk) sends no
     *  count either, and must not read as every file renamed. */
    it('fails when the rename command itself failed', async () => {
        const s = seriesStack({
            renames: [
                { episodeFileId: 11, existingPath: 'Season 01/Show - S01E01.mkv', newPath: 'Season 01/Show - S01E09.mkv' }
            ],
            omitMessage: true,
            renameStatus: 'failed'
        });
        await expect(s.sonarr.runEpisodeRemap('5', ROTATION)).rejects.toThrow(/RenameFiles command ended failed/);
    });

    /**
     * Found on a live Sonarr 4.0.19, not imagined: a rotation sent seconds
     * after two earlier remaps of the same series left one episode pointing at
     * a duplicate row for another file's path, while the file that should have
     * moved there ended up attached to nothing. Every command in that sequence
     * reported `completed` and `successful`.
     */
    it('fails when Sonarr reports success but a file did not land on its episode', async () => {
        const s = seriesStack({ halfApplies: true });
        await expect(s.sonarr.runEpisodeRemap('5', ROTATION)).rejects.toThrow(/did not land on the episode asked for/);
    });

    it('does not rename anything when the reassignment did not land', async () => {
        const s = seriesStack({ halfApplies: true });
        await expect(s.sonarr.runEpisodeRemap('5', ROTATION)).rejects.toThrow();
        expect(s.sent.filter(x => (x.body as { name?: string })?.name === 'RenameFiles')).toHaveLength(0);
    });

    /** Nothing is lost when it happens, so the refusal has to say so — and
     *  say which episode is wrong, because that is what a repair needs. */
    it('says what is still on disk and which episode is wrong', async () => {
        const s = seriesStack({ halfApplies: true });
        await expect(s.sonarr.runEpisodeRemap('5', ROTATION)).rejects.toThrow(/still on disk/);
        await expect(s.sonarr.runEpisodeRemap('5', ROTATION)).rejects.toThrow(/S01E03 should hold/);
    });

    it('names the episode a move leaves without a file', async () => {
        const s = seriesStack();
        const plan = await s.sonarr.planEpisodeRemap('5', [{ path: 'Season 01/Show - S01E03.mkv', season: 1, episode: 4 }]);
        expect(plan.moves[0]).toMatchObject({ from: 'S01E03', to: 'S01E04' });
        expect(plan.emptied).toEqual(['S01E03']);
    });

    it('refuses a path Sonarr has not imported, an episode it does not have, and two files on one episode', async () => {
        const s = seriesStack();
        await expect(s.sonarr.planEpisodeRemap('5', [{ path: 'nope.mkv', season: 1, episode: 1 }])).rejects.toThrow(
            /no imported file/
        );
        await expect(
            s.sonarr.planEpisodeRemap('5', [{ path: 'Season 01/Show - S01E01.mkv', season: 9, episode: 1 }])
        ).rejects.toThrow(/no episode S09E01/);
        await expect(
            s.sonarr.planEpisodeRemap('5', [
                { path: 'Season 01/Show - S01E01.mkv', season: 1, episode: 4 },
                { path: 'Season 01/Show - S01E02.mkv', season: 1, episode: 4 }
            ])
        ).rejects.toThrow(/one file per episode/);
    });
});

/**
 * bardesss/arr-mcp#352: a download blocked on ambiguity fails the same way on
 * every retry. A person says what each file is, the service re-judges it with
 * that answer (the reprocess endpoint the web UI's Manual Import dialog uses),
 * and only what it then accepts is imported.
 */
describe('importing with a mapping', () => {
    const BLOCKED = [
        {
            path: '/downloads/Good.Boy.2025/Good.Boy.2025.mkv',
            relativePath: 'Good.Boy.2025.mkv',
            quality: { quality: { id: 7, name: 'Bluray-1080p' } },
            languages: [{ id: 1, name: 'English' }],
            rejections: [{ reason: 'Unknown Movie' }]
        },
        CANDIDATES[0]
    ];

    const SHOW_FILE = {
        path: '/downloads/Show.S02/Show.S02E03E04.mkv',
        relativePath: 'Show.S02E03E04.mkv',
        rejections: [{ reason: 'Unknown Series' }]
    };

    const EPISODES = [3, 4, 5].map(n => ({ id: 200 + n, seasonNumber: 2, episodeNumber: n }));

    type Sent = { path: string; method: string; body: unknown }[];

    function mappingStack(candidates: unknown[], reprocessRejections: string[] = []) {
        const sent: Sent = [];
        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const method = init?.method ?? 'GET';
            const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
            sent.push({ path: url.pathname, method, body });

            if (url.pathname === '/api/v3/manualimport' && method === 'POST') {
                return jsonResponse(
                    (body as Record<string, unknown>[]).map(item => ({
                        ...item,
                        ...(item.movieId === undefined ? {} : { movie: { id: item.movieId, title: 'Good Boy' } }),
                        ...(item.episodeIds === undefined
                            ? {}
                            : {
                                  episodeIds: null,
                                  episodes: EPISODES.filter(e => (item.episodeIds as number[]).includes(e.id))
                              }),
                        rejections: reprocessRejections.map(reason => ({ reason }))
                    }))
                );
            }
            if (url.pathname === '/api/v3/manualimport') return jsonResponse(candidates);
            if (url.pathname === '/api/v3/episode') return jsonResponse(EPISODES);
            if (url.pathname === '/api/v3/series/7') return jsonResponse({ id: 7, title: 'Show' });
            if (url.pathname === '/api/v3/movie/42') return jsonResponse({ id: 42, title: 'Good Boy' });
            if (url.pathname === '/api/v3/command') return jsonResponse({ id: 92, name: 'ManualImport', status: 'queued' });
            return jsonResponse({ message: 'NotFound' }, 404);
        }) as unknown as typeof fetch;
        return { impl, sent };
    }

    const reprocessBody = (sent: Sent) =>
        sent.find(x => x.path === '/api/v3/manualimport' && x.method === 'POST')?.body as
            | Record<string, unknown>[]
            | undefined;
    const commandBody = (sent: Sent) =>
        sent.find(x => x.path === '/api/v3/command')?.body as { files: Record<string, unknown>[] } | undefined;

    it('re-judges a mapped file with the movie a person named', async () => {
        const s = mappingStack(BLOCKED);
        const rows = await new RadarrAdapter(keyed(7878), s.impl).listImportCandidates('nzo_gb', [
            { path: 'Good.Boy.2025.mkv', movieId: 42 }
        ]);

        expect(rows[0]).toMatchObject({ matchedId: 42, rejections: [], mapped: true });
        expect(rows[0]?.matchedTitle).toContain('Good Boy');
        expect(reprocessBody(s.sent)).toEqual([
            {
                path: '/downloads/Good.Boy.2025/Good.Boy.2025.mkv',
                downloadId: 'nzo_gb',
                movieId: 42,
                quality: { quality: { id: 7, name: 'Bluray-1080p' } },
                languages: [{ id: 1, name: 'English' }]
            }
        ]);
    });

    // Merged by position: a short answer or a row without its verdict would
    // otherwise pass the mapped file as importable, never judged.
    it.each([
        ['answers fewer rows than were sent', []],
        ['answers a row without rejections', [{ path: '/downloads/Good.Boy.2025/Good.Boy.2025.mkv' }]],
        ['answers something other than a list', { message: 'error' }]
    ])('refuses the mapping when the reprocess %s', async (_case, answer) => {
        const s = mappingStack(BLOCKED);
        const impl = (async (input: string | URL | Request, init?: RequestInit) =>
            new URL(String(input)).pathname === '/api/v3/manualimport' && init?.method === 'POST'
                ? jsonResponse(answer)
                : s.impl(input, init)) as unknown as typeof fetch;
        await expect(
            new RadarrAdapter(keyed(7878), impl).listImportCandidates('nzo_gb', [{ path: 'Good.Boy.2025.mkv', movieId: 42 }])
        ).rejects.toThrow(/did not judge every mapped file/);
    });

    it('leaves a file the mapping does not name on the service match', async () => {
        const s = mappingStack(BLOCKED);
        const rows = await new RadarrAdapter(keyed(7878), s.impl).listImportCandidates('nzo_gb', [
            { path: 'Good.Boy.2025.mkv', movieId: 42 }
        ]);
        expect(rows[1]).toMatchObject({ matchedId: 15 });
        expect(rows[1]?.mapped).toBeUndefined();
        expect(reprocessBody(s.sent)).toHaveLength(1);
    });

    it('imports the mapped file into the movie named', async () => {
        const s = mappingStack(BLOCKED);
        await new RadarrAdapter(keyed(7878), s.impl).runManualImport('nzo_gb', [
            { path: '/downloads/Good.Boy.2025/Good.Boy.2025.mkv', movieId: 42 }
        ]);
        expect(commandBody(s.sent)?.files.map(f => [f.path, f.movieId])).toEqual([
            ['/downloads/Good.Boy.2025/Good.Boy.2025.mkv', 42],
            ['/downloads/Heat.1995.mkv', 15]
        ]);
    });

    it('still refuses a file the service rejects with the mapping applied', async () => {
        const s = mappingStack([BLOCKED[0]], ['Not an upgrade for existing movie file']);
        await expect(
            new RadarrAdapter(keyed(7878), s.impl).runManualImport('nzo_gb', [{ path: 'Good.Boy.2025.mkv', movieId: 42 }])
        ).rejects.toThrow(/Not an upgrade/);
        expect(commandBody(s.sent)).toBeUndefined();
    });

    it('refuses a path that is not in the download, before anything is re-judged', async () => {
        const s = mappingStack(BLOCKED);
        await expect(
            new RadarrAdapter(keyed(7878), s.impl).listImportCandidates('nzo_gb', [{ path: 'Other.mkv', movieId: 42 }])
        ).rejects.toThrow(/Other\.mkv/);
        expect(reprocessBody(s.sent)).toBeUndefined();
    });

    it('refuses the same file mapped twice', async () => {
        const s = mappingStack(BLOCKED);
        await expect(
            new RadarrAdapter(keyed(7878), s.impl).listImportCandidates('nzo_gb', [
                { path: 'Good.Boy.2025.mkv', movieId: 42 },
                { path: '/downloads/Good.Boy.2025/Good.Boy.2025.mkv', movieId: 43 }
            ])
        ).rejects.toThrow(/more than once/);
    });

    it('names a movie that does not exist', async () => {
        const s = mappingStack(BLOCKED);
        await expect(
            new RadarrAdapter(keyed(7878), s.impl).listImportCandidates('nzo_gb', [{ path: 'Good.Boy.2025.mkv', movieId: 99 }])
        ).rejects.toThrow(/movie 99/);
        expect(reprocessBody(s.sent)).toBeUndefined();
    });

    it('wants a movie id on Radarr, not episodes', async () => {
        const s = mappingStack(BLOCKED);
        await expect(
            new RadarrAdapter(keyed(7878), s.impl).listImportCandidates('nzo_gb', [
                { path: 'Good.Boy.2025.mkv', seriesId: 7, season: 1, episodes: [1] }
            ])
        ).rejects.toThrow(/movie_id/);
        await expect(
            new RadarrAdapter(keyed(7878), s.impl).listImportCandidates('nzo_gb', [{ path: 'Good.Boy.2025.mkv', movieId: 42, albumId: 3 }])
        ).rejects.toThrow(/movie_id/);
    });

    it('turns season and episode numbers into the episode ids Sonarr wants', async () => {
        const s = mappingStack([SHOW_FILE]);
        const rows = await new SonarrAdapter(keyed(8989), s.impl).listImportCandidates('nzo_show', [
            { path: 'Show.S02E03E04.mkv', seriesId: 7, season: 2, episodes: [3, 4] }
        ]);

        expect(reprocessBody(s.sent)?.[0]).toMatchObject({ seriesId: 7, seasonNumber: 2, episodeIds: [203, 204] });
        expect(rows[0]).toMatchObject({ matchedId: 7, episodeIds: [203, 204], rejections: [], mapped: true });
        expect(rows[0]?.matchedTitle).toContain('Show');
        expect(rows[0]?.episodeLabels).toEqual(['S02E03', 'S02E04']);
    });

    // Sonarr reads both without a null check, so leaving either out is a 500.
    it('always sends Sonarr a quality and languages, Unknown when the file had none', async () => {
        const s = mappingStack([SHOW_FILE]);
        await new SonarrAdapter(keyed(8989), s.impl).listImportCandidates('nzo_show', [
            { path: 'Show.S02E03E04.mkv', seriesId: 7, season: 2, episodes: [3] }
        ]);
        const sent = reprocessBody(s.sent)?.[0];
        expect(sent?.languages).toEqual([{ id: 0, name: 'Unknown' }]);
        expect((sent?.quality as { quality: { id: number } }).quality.id).toBe(0);
    });

    it('imports into the episodes resolved, not whatever Sonarr guessed', async () => {
        const s = mappingStack([SHOW_FILE]);
        await new SonarrAdapter(keyed(8989), s.impl).runManualImport('nzo_show', [
            { path: 'Show.S02E03E04.mkv', seriesId: 7, season: 2, episodes: [3, 4] }
        ]);
        expect(commandBody(s.sent)?.files[0]).toMatchObject({ seriesId: 7, seasonNumber: 2, episodeIds: [203, 204] });
    });

    it('names an episode the series does not have', async () => {
        const s = mappingStack([SHOW_FILE]);
        await expect(
            new SonarrAdapter(keyed(8989), s.impl).listImportCandidates('nzo_show', [
                { path: 'Show.S02E03E04.mkv', seriesId: 7, season: 2, episodes: [9] }
            ])
        ).rejects.toThrow(/S02E09/);
        expect(reprocessBody(s.sent)).toBeUndefined();
    });

    it('names a series that does not exist', async () => {
        const s = mappingStack([SHOW_FILE]);
        await expect(
            new SonarrAdapter(keyed(8989), s.impl).listImportCandidates('nzo_show', [
                { path: 'Show.S02E03E04.mkv', seriesId: 8, season: 2, episodes: [3] }
            ])
        ).rejects.toThrow(/series 8/);
    });

    it('wants series, season and episodes on Sonarr', async () => {
        const s = mappingStack([SHOW_FILE]);
        await expect(
            new SonarrAdapter(keyed(8989), s.impl).listImportCandidates('nzo_show', [
                { path: 'Show.S02E03E04.mkv', movieId: 42 }
            ])
        ).rejects.toThrow(/series_id/);
    });
});

/**
 * bardesss/arr-mcp#743: the release's file name has no year, so the reprocess
 * call parses the path, fails, and answers 500 before it ever reads the movie
 * id the mapping gave it (`AggregationService.Augment` raises
 * `AugmentingFailedException` whatever `movieId` the body named, Radarr
 * 7.0.3). The `ManualImport` command it posts next parses the same path with a
 * fallback and imports on the ids and quality it is handed, so the mapping
 * still stands: the preview says it was never re-judged, and the import goes
 * ahead on it alone.
 */
describe('a mapping the service could not re-judge', () => {
    const NO_YEAR = {
        path: '/downloads/complete/radarr/Mon Beau pere (1) Et Moi  1080p Fr En x264 AC3.mkv',
        relativePath: 'Mon Beau pere (1) Et Moi  1080p Fr En x264 AC3.mkv',
        size: 7_000_000_000,
        rejections: [{ reason: 'Unable to parse file' }]
    };
    const GRABBED = {
        id: 4,
        downloadId: 'tor_mb',
        quality: { quality: { id: 3, name: 'WEBDL-1080p' } },
        languages: [{ id: 2, name: 'French' }]
    };
    const NO_NUMBERS = {
        path: '/downloads/complete/sonarr/pilot episode 1080p.mkv',
        relativePath: 'pilot episode 1080p.mkv',
        rejections: [{ reason: 'Unable to parse file' }]
    };

    type Sent = { path: string; method: string; body: unknown }[];

    function failing(opts: { candidates?: unknown[]; queue?: unknown[]; status?: number } = {}) {
        const sent: Sent = [];
        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const method = init?.method ?? 'GET';
            const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
            sent.push({ path: url.pathname, method, body });

            if (url.pathname === '/api/v3/manualimport' && method === 'POST') {
                return jsonResponse({ message: 'Unable to parse movie info from path' }, opts.status ?? 500);
            }
            if (url.pathname === '/api/v3/manualimport') return jsonResponse(opts.candidates ?? [NO_YEAR]);
            if (url.pathname === '/api/v3/queue') {
                const queue = opts.queue ?? [];
                return jsonResponse({ records: queue, totalRecords: queue.length });
            }
            if (url.pathname === '/api/v3/movie/313') return jsonResponse({ id: 313, title: 'Meet the Parents' });
            if (url.pathname === '/api/v3/series/7') return jsonResponse({ id: 7, title: 'Show' });
            if (url.pathname === '/api/v3/episode') return jsonResponse([{ id: 203, seasonNumber: 2, episodeNumber: 3 }]);
            if (url.pathname === '/api/v3/command') return jsonResponse({ id: 93, name: 'ManualImport', status: 'queued' });
            return jsonResponse({ message: 'NotFound' }, 404);
        }) as unknown as typeof fetch;
        return { impl, sent };
    }

    const files = (sent: Sent): Record<string, unknown>[] | undefined =>
        (sent.find(x => x.path === '/api/v3/command')?.body as { files: Record<string, unknown>[] } | undefined)?.files;

    const MAPPED = [{ path: 'Mon Beau pere (1) Et Moi  1080p Fr En x264 AC3.mkv', movieId: 313 }];

    it('stands on the mapping when the reprocess call fails outright', async () => {
        const s = failing({ queue: [GRABBED] });
        const rows = await new RadarrAdapter(keyed(7878), s.impl).listImportCandidates('tor_mb', MAPPED);

        expect(rows[0]).toMatchObject({ matchedId: 313, rejections: [], mapped: true, unjudged: true });
        expect(rows[0]?.matchedTitle).toContain('Meet the Parents');
    });

    it('imports it with the quality the service recorded when it grabbed the release', async () => {
        const s = failing({ queue: [GRABBED] });
        await new RadarrAdapter(keyed(7878), s.impl).runManualImport('tor_mb', MAPPED);

        expect(files(s.sent)?.[0]).toMatchObject({
            movieId: 313,
            quality: GRABBED.quality,
            languages: GRABBED.languages,
            downloadId: 'tor_mb'
        });
    });

    it('keeps the quality the candidate read gave over the queue row', async () => {
        const read = {
            ...NO_YEAR,
            quality: { quality: { id: 7, name: 'Bluray-1080p' } },
            languages: [{ id: 1, name: 'English' }]
        };
        const s = failing({ candidates: [read], queue: [GRABBED] });
        await new RadarrAdapter(keyed(7878), s.impl).runManualImport('tor_mb', MAPPED);

        expect(files(s.sent)?.[0]).toMatchObject({ quality: read.quality, languages: read.languages });
    });

    it('imports at Unknown when neither the read nor the queue knows the quality', async () => {
        const s = failing();
        await new RadarrAdapter(keyed(7878), s.impl).runManualImport('tor_mb', MAPPED);

        expect(files(s.sent)?.[0]).toMatchObject({
            quality: { quality: { id: 0, name: 'Unknown' } },
            languages: [{ id: 0, name: 'Unknown' }]
        });
    });

    // A 4xx is this tool's own body being wrong. Importing past it would hide
    // the bug and force a file on the caller's say-so alone.
    it('does not stand on the mapping when the reprocess call answers a 4xx', async () => {
        const s = failing({ status: 400, queue: [GRABBED] });

        await expect(new RadarrAdapter(keyed(7878), s.impl).runManualImport('tor_mb', MAPPED)).rejects.toThrow(/HTTP 400/);
        expect(files(s.sent)).toBeUndefined();
    });

    // The mapping answers "which movie is this", so it clears the rejections of
    // a file the service placed nowhere. One it did place and still refused is
    // refused for a reason the mapping does not answer.
    it('keeps a rejection the service made about a file it had matched itself', async () => {
        const matched = { ...NO_YEAR, movie: { id: 313, title: 'Meet the Parents' }, rejections: [{ reason: 'Sample' }] };
        const s = failing({ candidates: [matched], queue: [GRABBED] });
        const rows = await new RadarrAdapter(keyed(7878), s.impl).listImportCandidates('tor_mb', MAPPED);

        expect(rows[0]?.rejections.join(' ')).toContain('Sample');
        await expect(new RadarrAdapter(keyed(7878), s.impl).runManualImport('tor_mb', MAPPED)).rejects.toThrow(
            /will not import anything/
        );
    });

    it('stands on a Sonarr mapping the same way, episode ids and all', async () => {
        const s = failing({ candidates: [NO_NUMBERS] });
        const rows = await new SonarrAdapter(keyed(8989), s.impl).listImportCandidates('tor_show', [
            { path: 'pilot episode 1080p.mkv', seriesId: 7, season: 2, episodes: [3] }
        ]);

        expect(rows[0]).toMatchObject({
            matchedId: 7,
            episodeIds: [203],
            rejections: [],
            mapped: true,
            unjudged: true
        });
    });
});
