import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseTitleDenylist } from '../scripts/lib/titleDenylist.ts';
import { anonymiseWebhook, createDownloadIdMapper, startCaptureServer, type CaptureServer } from '../scripts/lib/webhookCapture.ts';

const PASSWORD = 'one-run-password';
const basic = (user: string, password: string) => `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
const GOOD = basic('capture', PASSWORD);

type Scrubbed = Record<string, Record<string, unknown> | undefined>;

describe('anonymiseWebhook', () => {
    const anonymise = (body: unknown) => anonymiseWebhook(body, createDownloadIdMapper()) as Scrubbed;

    it('keeps what the parser will read: event, title, ids', () => {
        const out = anonymise({ eventType: 'Grab', movie: { id: 7, title: 'The Matrix', year: 1999, tmdbId: 603, imdbId: 'tt0133093' } });
        expect(out).toEqual({ eventType: 'Grab', movie: { id: 7, title: 'The Matrix', year: 1999, tmdbId: 603, imdbId: 'tt0133093' } });
    });

    it('replaces where the library lives, whatever the key is called', () => {
        const out = anonymise({
            movie: { folderPath: 'D:\\Films\\The Matrix (1999)' },
            movieFile: { path: '/mnt/user/films/matrix.mkv', relativePath: 'matrix.mkv' },
            renamedMovieFiles: [{ previousPath: '/mnt/user/old.mkv', previousRelativePath: 'old.mkv' }],
            somethingNew: '/home/someone/private',
            alsoNew: '\\\\nas\\share\\films'
        });
        const text = JSON.stringify(out);
        for (const leak of ['Films', 'mnt', 'matrix.mkv', 'old.mkv', 'someone', 'nas']) expect(text).not.toContain(leak);
        expect(typeof out.movieFile?.path).toBe('string');
    });

    it('replaces release names, indexers, clients and the instance name', () => {
        const out = anonymise({
            instanceName: 'My Radarr',
            downloadClient: 'Seedbox',
            release: { releaseTitle: 'The.Matrix.1999.x264-REAL', indexer: 'PrivateTracker', releaseGroup: 'REAL', size: 5 },
            movieFile: { sceneName: 'The.Matrix.1999.x264-REAL' }
        });
        const text = JSON.stringify(out);
        for (const leak of ['My Radarr', 'Seedbox', 'REAL', 'PrivateTracker']) expect(text).not.toContain(leak);
        expect(out.release?.size).toBe(5);
    });

    it('treats a title as a release name only inside download status rows', () => {
        const out = anonymise({
            movie: { title: 'The Matrix' },
            downloadInfo: { title: 'The.Matrix.1999.x264-REAL' },
            downloadStatusMessages: [{ title: 'The.Matrix.1999.x264-REAL', messages: ['/mnt/user/bad file'] }]
        });
        expect(out.movie?.title).toBe('The Matrix');
        expect(JSON.stringify(out)).not.toContain('REAL');
        expect(JSON.stringify(out)).not.toContain('bad file');
    });

    it('removes a free-text message, which can quote a path or a host', () => {
        const out = anonymise({ eventType: 'Health', message: 'Cannot reach seedbox', level: 'warning' });
        expect(JSON.stringify(out)).not.toContain('seedbox');
        expect(out.level).toBe('warning');
    });

    it('replaces every absolute URL, in any field', () => {
        const out = anonymise({ applicationUrl: 'https://radarr.example.org/?apikey=abc', movie: { images: [{ remoteUrl: 'https://cdn.example.org/a.jpg' }] } });
        expect(JSON.stringify(out)).not.toContain('example.org');
    });

    it('gives one download id one placeholder, in upper case, so grab and import still link', () => {
        const map = createDownloadIdMapper();
        const grab = anonymiseWebhook({ downloadId: 'ABCDEF123' }, map) as { downloadId: string };
        const imported = anonymiseWebhook({ downloadId: 'ABCDEF123' }, map) as { downloadId: string };
        const other = anonymiseWebhook({ downloadId: 'ZZZ' }, map) as { downloadId: string };
        expect(imported.downloadId).toBe(grab.downloadId);
        expect(other.downloadId).not.toBe(grab.downloadId);
        expect(grab.downloadId).not.toContain('ABCDEF123');
        expect(grab.downloadId).toBe(grab.downloadId.toUpperCase());
    });

    it('leaves null and empty values alone, so the shape survives', () => {
        expect(anonymise({ movieFile: { sceneName: null, path: '' } })).toEqual({ movieFile: { sceneName: null, path: '' } });
    });
});

describe('capture server', () => {
    let dir: string;
    let server: CaptureServer;
    let logs: string[];
    let url: string;

    beforeEach(async () => {
        dir = await mkdtemp(join(tmpdir(), 'webhook-capture-'));
        logs = [];
        server = await startCaptureServer({
            port: 0,
            host: '127.0.0.1',
            outDir: dir,
            username: 'capture',
            password: PASSWORD,
            secrets: ['service-api-key'],
            hosts: ['radarr.lan'],
            log: line => logs.push(line)
        });
        url = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        await server.close();
        await rm(dir, { recursive: true, force: true });
    });

    const post = (path: string, body: unknown, authorization: string | null = GOOD) =>
        fetch(`${url}${path}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...(authorization === null ? {} : { authorization }) },
            body: typeof body === 'string' ? body : JSON.stringify(body)
        });

    const written = async () => (await readdir(dir, { recursive: true })).map(String).sort();

    it('writes one scrubbed file per service and event, keeping one placeholder title across events for the same id', async () => {
        const grab = await post('/radarr', {
            eventType: 'Grab',
            instanceName: 'My Radarr',
            movie: { id: 42, tmdbId: 603, title: 'Sample Film Alpha', overview: 'Private synopsis' },
            remoteMovie: { tmdbId: 603, title: 'Sample Film Alpha' }
        });
        expect(grab.status).toBe(200);
        const downloaded = await post('/radarr', {
            eventType: 'Download',
            instanceName: 'My Radarr',
            movie: { id: 42, tmdbId: 603, title: 'Sample Film Alpha' }
        });
        expect(downloaded.status).toBe(200);
        const savedGrab = JSON.parse(await readFile(join(dir, 'radarr', 'Grab.json'), 'utf8')) as Scrubbed;
        const savedDownload = JSON.parse(await readFile(join(dir, 'radarr', 'Download.json'), 'utf8')) as Scrubbed;
        expect(savedGrab.movie?.id).toBe(42);
        expect(savedGrab.movie?.tmdbId).toBe(603);
        expect(savedGrab.movie?.title).toBe('Title 1');
        expect(savedGrab.movie?.overview).toBe('A movie.');
        expect(savedGrab.remoteMovie?.title).toBe('Title 1');
        expect(savedDownload.movie?.title).toBe('Title 1');
        expect(savedGrab.instanceName).not.toBe('My Radarr');
        expect(logs.join('\n')).toContain('radarr/Grab');
    });

    it('refuses to write when a denylisted title survives webhook scrubbing', async () => {
        await server.close();
        server = await startCaptureServer({
            port: 0,
            host: '127.0.0.1',
            outDir: dir,
            username: 'capture',
            password: PASSWORD,
            secrets: ['service-api-key'],
            hosts: ['radarr.lan'],
            titleDenylist: parseTitleDenylist('Sample Denylisted Canary'),
            log: line => logs.push(line)
        });
        url = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;

        const res = await post('/radarr', {
            eventType: 'Grab',
            unscrubbedNote: 'Contains Sample Denylisted Canary in an unexpected field'
        });
        expect(res.status).toBe(500);
        expect(await written()).toEqual([]);
        expect(logs.join('\n')).toContain('denylisted title');
        expect(logs.join('\n')).not.toContain('Sample Denylisted Canary');
    });

    it('preserves discordant episodeFile numbering ranges through anonymiseWebhook + scrubWebhook', async () => {
        const res = await post('/sonarr', {
            eventType: 'Download',
            series: { id: 77, tvdbId: 7700, title: 'Sample Range Show' },
            episodes: [{ id: 1, seasonNumber: 1, episodeNumber: 3, title: 'Wrong Metadata Ep' }],
            episodeFile: {
                relativePath: 'Season 01/Sample.Range.Show.S01E04-E06.1080p.WEB-DL.mkv',
                sceneName: 'Sample.Range.Show.S01E04-E06.1080p.WEB-DL-GROUP'
            }
        });
        expect(res.status).toBe(200);
        const saved = JSON.parse(await readFile(join(dir, 'sonarr', 'Download.json'), 'utf8')) as {
            series: { title: string };
            episodeFile: { sceneName: string; relativePath: string };
        };
        expect(saved.series.title).toBe('Title 1');
        expect(saved.episodeFile.sceneName).toBe('Title.1.S01E04-E06.1080p.WEB-DL.x264-GROUP');
        expect(saved.episodeFile.relativePath).toContain('S01E04-E06');
        expect(JSON.stringify(saved)).not.toContain('Sample Range Show');
        expect(JSON.stringify(saved)).not.toContain('Wrong Metadata Ep');

        // Also when the range exists only in relativePath/path (no sceneName).
        const resNoScene = await post('/sonarr', {
            eventType: 'EpisodeFileDelete',
            series: { id: 77, tvdbId: 7700, title: 'Sample Range Show' },
            episodes: [{ id: 1, seasonNumber: 1, episodeNumber: 3, title: 'Wrong Metadata Ep' }],
            episodeFile: {
                relativePath: 'Season 01/Sample.Range.Show.S01E04-E06.1080p.WEB-DL.mkv',
                path: '/media/tv/Sample Range Show/Season 01/Sample.Range.Show.S01E04-E06.1080p.WEB-DL.mkv'
            }
        });
        expect(resNoScene.status).toBe(200);
        const savedNoScene = JSON.parse(await readFile(join(dir, 'sonarr', 'EpisodeFileDelete.json'), 'utf8')) as {
            episodeFile: { relativePath: string; path: string };
        };
        expect(savedNoScene.episodeFile.relativePath).toContain('S01E04-E06');
        expect(savedNoScene.episodeFile.path).toContain('S01E04-E06');
    });

    it('refuses to write when an observed multi-word library title survives in an unexpected field without an external denylist', async () => {
        const res = await post('/radarr', {
            eventType: 'Grab',
            movie: { id: 5, tmdbId: 500, title: 'Example Cobalt Horizon' },
            customUnexpectedNote: 'Leaked Example Cobalt Horizon here'
        });
        expect(res.status).toBe(500);
        expect(await written()).toEqual([]);
        expect(logs.join('\n')).toContain('observed library title');
        expect(logs.join('\n')).not.toContain('Example Cobalt Horizon');
    });

    it('refuses to write when an observed multi-word episode title leaks into a secondary field, keeps shared downloadId unified when unlinked arrives first, and recovers range behind a code-less sceneName', async () => {
        // 1. Multi-word episode title leaked in unexpected secondary field is caught by observed-title gate.
        const epLeak = await post('/sonarr', {
            eventType: 'Download',
            series: { id: 90, tvdbId: 9000, title: 'Sample Series' },
            episodes: [{ id: 1, seasonNumber: 1, episodeNumber: 1, title: 'The Winter of Our Discontent' }],
            extraNote: 'Repeated The Winter of Our Discontent'
        });
        expect(epLeak.status).toBe(500);

        // 2. Unlinked failure -> linked grab -> unlinked download sharing downloadId all emit the same Title N.
        const e1 = await post('/radarr', {
            eventType: 'DownloadFailure',
            downloadId: 'ORDER-SHARED-99',
            release: { releaseTitle: 'Sample.Order.Film.1080p' }
        });
        const e2 = await post('/radarr', {
            eventType: 'Grab',
            downloadId: 'ORDER-SHARED-99',
            movie: { id: 55, tmdbId: 5500, title: 'Sample Order Film' },
            release: { releaseTitle: 'Sample.Order.Film.1080p' }
        });
        const e3 = await post('/radarr', {
            eventType: 'Download',
            downloadId: 'ORDER-SHARED-99',
            release: { releaseTitle: 'Sample.Order.Film.1080p' }
        });
        expect([e1.status, e2.status, e3.status]).toEqual([200, 200, 200]);
        const j1 = JSON.parse(await readFile(join(dir, 'radarr', 'DownloadFailure.json'), 'utf8')) as { release: { releaseTitle: string } };
        const j2 = JSON.parse(await readFile(join(dir, 'radarr', 'Grab.json'), 'utf8')) as { release: { releaseTitle: string } };
        const j3 = JSON.parse(await readFile(join(dir, 'radarr', 'Download.json'), 'utf8')) as { release: { releaseTitle: string } };
        expect(j1.release.releaseTitle).toBe(j2.release.releaseTitle);
        expect(j3.release.releaseTitle).toBe(j2.release.releaseTitle);

        // 3. Non-empty code-less sceneName does not mask S03E04-E06 in relativePath.
        const rangeRes = await post('/sonarr', {
            eventType: 'Rename',
            series: { id: 91, tvdbId: 9100, title: 'Sample Masked Range' },
            episodes: [{ id: 2, seasonNumber: 1, episodeNumber: 1, title: 'Metadata Ep' }],
            episodeFile: {
                sceneName: 'Sample.Masked.Range.1080p.WEB-DL',
                relativePath: 'Season 03/Sample.Masked.Range.S03E04-E06.1080p.mkv',
                path: '/media/tv/Sample Masked Range/Season 03/Sample.Masked.Range.S03E04-E06.1080p.mkv'
            }
        });
        expect(rangeRes.status).toBe(200);
        const savedRange = JSON.parse(await readFile(join(dir, 'sonarr', 'Rename.json'), 'utf8')) as {
            episodeFile: { sceneName: string; relativePath: string };
        };
        expect(savedRange.episodeFile.sceneName).toContain('S03E04-E06');
        expect(savedRange.episodeFile.relativePath).toContain('S03E04-E06');

        // 4. Series linked to download A, then unlinked failure B -> Grab B (with series) -> unlinked Download B all share one placeholder.
        const gA = await post('/sonarr', {
            eventType: 'Grab',
            downloadId: 'DL-MULTI-A',
            series: { id: 300, tvdbId: 3000, title: 'Sample Multi Download Show' },
            release: { releaseTitle: 'Sample.Multi.Download.Show.S01E01' }
        });
        const fB = await post('/sonarr', {
            eventType: 'DownloadFailure',
            downloadId: 'DL-MULTI-B',
            release: { releaseTitle: 'Sample.Multi.Download.Show.S01E02' }
        });
        const gB = await post('/sonarr', {
            eventType: 'Grab',
            downloadId: 'DL-MULTI-B',
            series: { id: 300, tvdbId: 3000, title: 'Sample Multi Download Show' },
            release: { releaseTitle: 'Sample.Multi.Download.Show.S01E02' }
        });
        const dB = await post('/sonarr', {
            eventType: 'Download',
            downloadId: 'DL-MULTI-B',
            release: { releaseTitle: 'Sample.Multi.Download.Show.S01E02' }
        });
        expect([gA.status, fB.status, gB.status, dB.status]).toEqual([200, 200, 200, 200]);
        const fBJson = JSON.parse(await readFile(join(dir, 'sonarr', 'DownloadFailure.json'), 'utf8')) as {
            release: { releaseTitle: string };
        };
        const gBJson = JSON.parse(await readFile(join(dir, 'sonarr', 'Grab.json'), 'utf8')) as {
            series: { title: string };
            release: { releaseTitle: string };
        };
        const dBJson = JSON.parse(await readFile(join(dir, 'sonarr', 'Download.json'), 'utf8')) as {
            release: { releaseTitle: string };
        };
        const seriesNum = /^Title (\d+)$/.exec(gBJson.series.title)?.[1];
        expect(seriesNum).toBeDefined();
        expect(fBJson.release.releaseTitle).toMatch(new RegExp(`^Title\\.${seriesNum}\\.`));
        expect(gBJson.release.releaseTitle).toMatch(new RegExp(`^Title\\.${seriesNum}\\.`));
        expect(dBJson.release.releaseTitle).toMatch(new RegExp(`^Title\\.${seriesNum}\\.`));

        // 5. A rejected (500) bridge webhook followed by a clean Download still reconciles prior DownloadFailure.json.
        const gC = await post('/radarr', {
            eventType: 'Grab',
            downloadId: 'DL-RETRY-A',
            movie: { id: 400, tmdbId: 4000, title: 'Sample Retry Movie' },
            release: { releaseTitle: 'Sample.Retry.Movie.2024.1080p' }
        });
        const fC = await post('/radarr', {
            eventType: 'DownloadFailure',
            downloadId: 'DL-RETRY-B',
            release: { releaseTitle: 'Sample.Retry.Movie.2024.2160p' }
        });
        // Rejected because a secret survives in a key name, even though it bridges DL-RETRY-B to movie 400.
        const leakyBridge = await post('/radarr', {
            eventType: 'Grab',
            downloadId: 'DL-RETRY-B',
            'service-api-key': 1,
            movie: { id: 400, tmdbId: 4000, title: 'Sample Retry Movie' },
            release: { releaseTitle: 'Sample.Retry.Movie.2024.2160p' }
        });
        const cleanFollowup = await post('/radarr', {
            eventType: 'Download',
            downloadId: 'DL-RETRY-B',
            release: { releaseTitle: 'Sample.Retry.Movie.2024.2160p' }
        });
        expect([gC.status, fC.status, leakyBridge.status, cleanFollowup.status]).toEqual([200, 200, 500, 200]);
        const fCJson = JSON.parse(await readFile(join(dir, 'radarr', 'DownloadFailure.json'), 'utf8')) as {
            release: { releaseTitle: string };
        };
        const cleanJson = JSON.parse(await readFile(join(dir, 'radarr', 'Download.json'), 'utf8')) as {
            release: { releaseTitle: string };
        };
        expect(fCJson.release.releaseTitle).toBe(cleanJson.release.releaseTitle);
    });

    it('refuses a request with no Basic header, says so, and asks for it', async () => {
        const res = await post('/radarr', { eventType: 'Grab' }, null);
        expect(res.status).toBe(401);
        expect(res.headers.get('www-authenticate')).toContain('Basic');
        expect(await written()).toEqual([]);
        expect(logs.join('\n')).toContain('no Basic');
    });

    it('refuses the wrong password and never logs a credential', async () => {
        const res = await post('/radarr', { eventType: 'Grab' }, basic('capture', 'guess-one'));
        expect(res.status).toBe(401);
        expect(await written()).toEqual([]);
        expect(logs.join('\n')).not.toContain('guess-one');
        expect(logs.join('\n')).not.toContain(PASSWORD);
    });

    it('takes the service from a fixed list, so a path cannot leave the fixture folder', async () => {
        for (const path of ['/whisparr', '/prowlarr', '/..', '/radarr/extra', '/', '/%2e%2e%2fescape']) {
            const res = await post(path, { eventType: 'Grab' });
            expect(res.status, path).toBe(404);
        }
        expect(await written()).toEqual([]);
    });

    it('takes the file name only from a plain event name', async () => {
        for (const eventType of ['../../evil', 'a/b', 'a\\b', '', 'Grab.json', 7, undefined]) {
            const res = await post('/radarr', { eventType });
            expect(res.status, String(eventType)).toBe(400);
        }
        expect(await written()).toEqual([]);
    });

    it('answers 400 for malformed JSON and 405 for anything but POST', async () => {
        expect((await post('/radarr', '{nope')).status).toBe(400);
        expect((await fetch(`${url}/radarr`, { headers: { authorization: GOOD } })).status).toBe(405);
        expect(await written()).toEqual([]);
    });

    it('answers 413 past 256 KiB and writes nothing', async () => {
        const res = await post('/radarr', { eventType: 'Grab', padding: 'x'.repeat(256 * 1024) });
        expect(res.status).toBe(413);
        expect(await written()).toEqual([]);
    });

    it('refuses to write when a configured credential survives scrubbing', async () => {
        // Redaction rewrites values, so a key is the one place one can survive.
        const res = await post('/radarr', { eventType: 'Grab', 'service-api-key': 1 });
        expect(res.status).toBe(500);
        expect(await written()).toEqual([]);
        expect(logs.join('\n')).toContain('REFUSING');
        expect(logs.join('\n')).not.toContain('service-api-key');
    });

    it('redacts credentials, secret-named fields and configured hosts on the way through', async () => {
        const res = await post('/radarr', { eventType: 'Grab', apiKey: 'other-key', note: 'see //radarr.lan:7878/x', other: 'has service-api-key inside' });
        expect(res.status).toBe(200);
        const text = await readFile(join(dir, 'radarr', 'Grab.json'), 'utf8');
        for (const leak of ['other-key', 'radarr.lan', 'service-api-key']) expect(text).not.toContain(leak);
    });
});
