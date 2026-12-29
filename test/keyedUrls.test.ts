import { describe, expect, it } from 'vitest';
import { apiKeyHeader } from '../src/core/auth.ts';
import { scrubUrls } from '../src/core/errors.ts';
import { fenceText, guidForText } from '../src/core/fence.ts';
import { ServiceHttp } from '../src/core/http.ts';
import { DelugeAdapter } from '../src/services/deluge.ts';
import { NzbgetAdapter } from '../src/services/nzbget.ts';
import { QbittorrentAdapter } from '../src/services/qbittorrent.ts';
import { RadarrAdapter } from '../src/services/radarr.ts';
import { SabnzbdAdapter } from '../src/services/sabnzbd.ts';
import { TransmissionAdapter } from '../src/services/transmission.ts';
import { jsonResponse, serving, servingModes, textResponse } from './helpers/serve.ts';

/** A service quoting an indexer URL in its own text must not hand its key to the model (#821). */
const KEY = 'MADEUPKEY123';
const BARE = 'https://indexer.example.test/getnzb/abc.nzb';
const TEXT = `Fetching ${BARE}?i=1&r=${KEY} failed`;

const base = { url: 'http://192.0.2.10:8080', timeout_ms: 10_000, permissions: { safe_write: true, destructive: true } };
const keyed = { ...base, api_key: 'k' };
const login = { ...base, username: 'u', password: 'p' };

/** The host and path stay, so the message still says what failed. */
const expectScrubbed = (shown: string | undefined): void => {
    expect(shown).toContain(BARE);
    expect(shown).toContain('failed');
    expect(shown).not.toContain(KEY);
};

const messageOf = async (call: Promise<unknown>): Promise<string> =>
    call.then(
        () => { throw new Error('expected a refusal'); },
        (err: unknown) => (err as Error).message
    );

/** One JSON-RPC answer for every method but a login. */
const rpc = (answer: unknown): typeof fetch =>
    (async (_input: string, init?: RequestInit) => {
        const { method } = JSON.parse(String(init?.body)) as { method: string };
        if (method !== 'auth.login') return jsonResponse(answer);
        return new Response(JSON.stringify({ result: true, error: null, id: 1 }), {
            headers: { 'content-type': 'application/json', 'set-cookie': '_session_id=s; Path=/' }
        });
    }) as unknown as typeof fetch;

describe('a keyed URL in a service message', () => {
    it('is scrubbed from the SABnzbd queue title', async () => {
        const sab = new SabnzbdAdapter(keyed, servingModes({ queue: { queue: { slots: [{ nzo_id: 'n1', filename: TEXT, status: 'Grabbing' }] } } }));
        expectScrubbed((await sab.getQueue())[0]?.title);
    });

    it('is scrubbed from the SABnzbd history title and reason', async () => {
        const slot = { nzo_id: 'n1', name: TEXT, status: 'Failed', completed: 1_700_000_000, fail_message: TEXT };
        const [row] = await new SabnzbdAdapter(keyed, servingModes({ history: { history: { slots: [slot] } } })).readHistory({});
        expectScrubbed(row?.title);
        expectScrubbed(row?.reason);
    });

    it('is scrubbed from a Radarr queue errorMessage', async () => {
        const record = { id: 1, title: 'Some.Release', status: 'warning', errorMessage: TEXT };
        const radarr = new RadarrAdapter(keyed, serving({ '/api/v3/queue': { page: 1, pageSize: 50, totalRecords: 1, records: [record] } }));
        expectScrubbed((await radarr.getQueue())[0]?.errorMessage);
    });

    it('is scrubbed from the errorMessage of an HTTP 400', async () => {
        const http = new ServiceHttp('radarr', base, apiKeyHeader('X-Api-Key', 'k'), (async () => jsonResponse([{ errorMessage: TEXT }], 400)) as unknown as typeof fetch);
        expectScrubbed(await messageOf(http.post('/api/v3/release', {})));
    });

    it('is scrubbed from an NZBGet queue title and RPC error', async () => {
        const queue = new NzbgetAdapter(login, rpc({ result: [{ NZBID: 1, NZBName: TEXT, Status: 'FETCHING' }] }));
        expectScrubbed((await queue.getQueue())[0]?.title);
        expectScrubbed(await messageOf(new NzbgetAdapter(login, rpc({ error: { code: 1, message: TEXT } })).getVersion()));
    });

    it('is scrubbed from a Transmission RPC refusal and torrent error', async () => {
        expectScrubbed(await messageOf(new TransmissionAdapter(login, rpc({ result: TEXT })).getQueue()));
        const torrents = [{ id: 1, hashString: 'a'.repeat(40), name: 'x', status: 0, error: 3, errorString: TEXT }];
        const rows = await new TransmissionAdapter(login, rpc({ result: 'success', arguments: { torrents } })).getQueue();
        expectScrubbed(rows[0]?.errorMessage);
    });

    it('is scrubbed from a qBittorrent add refusal', async () => {
        const fetchImpl = (async (input: string) => {
            const path = new URL(String(input)).pathname;
            if (path.endsWith('/auth/login')) return new Response('Ok.', { headers: { 'set-cookie': 'SID=s; path=/' } });
            return path.endsWith('/torrents/add') ? textResponse(TEXT) : jsonResponse([]);
        }) as unknown as typeof fetch;
        expectScrubbed(await messageOf(new QbittorrentAdapter(login, fetchImpl).addMagnet(`magnet:?xt=urn:btih:${'a'.repeat(40)}`)));
    });

    it('is scrubbed from a Deluge RPC error', async () => {
        const deluge = new DelugeAdapter({ ...base, password: 'p' }, rpc({ result: null, error: { message: TEXT, code: 4 }, id: 1 }));
        expectScrubbed(await messageOf(deluge.getQueue()));
    });
});

describe('what the fence scrubs and what it leaves', () => {
    const fenced = (value: string) => fenceText(value, { service: 's', field: 'f' });

    it.each([
        ['a key joined to the path with no question mark', `${BARE}&i=1&r=${KEY}`, BARE],
        ['a key after a quote in the query', `${BARE}?q=it's&apikey=${KEY}`, BARE],
        ['a login', `https://me:${KEY}@indexer.example.test/a`, 'https://indexer.example.test/a']
    ])('cuts %s', (_what, value, bare) => {
        expect(fenced(value)).toBe(`<<untrusted:s.f>>${bare}<</>>`);
        expect(scrubUrls(value)).toBe(bare);
    });

    it('does not let a stripped character hide a URL', () => {
        expect(fenced(`https:/${String.fromCodePoint(0x200b)}/indexer.example.test/a?r=${KEY}`)).not.toContain(KEY);
    });

    // Paths are compared with other paths once unfenced, so one with nothing to cut must not be re-encoded.
    it.each(['smb://nas/Films/Amélie & Co (2001)/Amélie.mkv', 'See https://example.test.', 'Who? What #1 & r=2'])('leaves %s as it is', value => {
        expect(fenced(value)).toBe(`<<untrusted:s.f>>${value}<</>>`);
    });

    it('leaves a guid as it is, fenced or not', () => {
        const guid = `${BARE}?i=1&r=${KEY}`;
        expect(guidForText(guid, 'radarr')).toBe(guid);
        expect(guidForText(`${guid} x`, 'radarr')).toBe(`<<untrusted:radarr.guid>>${guid} x<</>>`);
    });

    it.each([
        ['letters', 'a'.repeat(200_000)],
        ['ampersands', `https://a.test/?q=${'& '.repeat(100_000)}`],
        ['parameter names with no value', `https://a.test/?q=x ${'&abc'.repeat(50_000)}`],
        ['one long parameter name', `https://a.test/?q=x &${'a'.repeat(200_000)}`],
        ['parameters outside a query', '&a='.repeat(60_000)],
        ['one long name after a URL with no query', `https://a.test/x y&${'a'.repeat(200_000)}=1`],
        ['key words after a URL with no query', `https://a.test/x y&${'key'.repeat(60_000)}=1`],
        ['quoted values', `https://a.test/?q=${'="'.repeat(100_000)}`],
        ['URLs', 'https://a.test/?q=x y '.repeat(10_000)]
    ])('stays fast on a long run of %s', (_what, value) => {
        const started = performance.now();
        scrubUrls(value);
        expect(performance.now() - started).toBeLessThan(1000);
    });
});

describe('a passkey in the path of a tracker URL (#832)', () => {
    const PASSKEY = 'madeuppasskey0123456789';
    const ERROR = `Could not reach https://tracker.example.test/${PASSKEY}/announce (timed out)`;

    /** Host and announce word stay, so the message still says which tracker failed. */
    const expectNoPasskey = (shown: string | undefined): void => {
        expect(shown).toContain('https://tracker.example.test/announce (timed out)');
        expect(shown).not.toContain(PASSKEY);
    };

    it('is gone from a Transmission queue row and RPC error', async () => {
        const torrents = [{ id: 1, hashString: 'a'.repeat(40), name: 'x', status: 0, error: 3, errorString: ERROR }];
        const rows = await new TransmissionAdapter(login, rpc({ result: 'success', arguments: { torrents } })).getQueue();
        expectNoPasskey(rows[0]?.errorMessage);
        expectNoPasskey(await messageOf(new TransmissionAdapter(login, rpc({ result: ERROR })).getQueue()));
    });

    it('is gone from a Deluge RPC error', async () => {
        const deluge = new DelugeAdapter({ ...base, password: 'p' }, rpc({ result: null, error: { message: ERROR, code: 4 }, id: 1 }));
        expectNoPasskey(await messageOf(deluge.getQueue()));
    });

    it.each([
        [`https://t.example.test/${PASSKEY}/announce`, 'https://t.example.test/announce'],
        [`http://t.example.test:2710/${PASSKEY}/scrape`, 'http://t.example.test:2710/scrape'],
        [`udp://t.example.test:6969/${PASSKEY}/announce`, 'udp://t.example.test:6969/announce'],
        [`https://t.example.test/tracker/${PASSKEY}/announce.php`, 'https://t.example.test/announce.php'],
        [`https://t.example.test/announce/${PASSKEY}`, 'https://t.example.test/announce'],
        [`https://t.example.test/announce.php/${PASSKEY}`, 'https://t.example.test/announce.php'],
        [`https://t.example.test/a/${PASSKEY}/ANNOUNCE?x=1`, 'https://t.example.test/ANNOUNCE'],
        [`'https://t.example.test/${PASSKEY}/announce': refused`, "'https://t.example.test/announce refused"],
        [`udp://t.example.test:99999/${PASSKEY}/announce`, 'udp://t.example.test:99999/announce']
    ])('cuts %s', (value, shown) => {
        expect(scrubUrls(value)).toBe(shown);
    });

    it.each([
        'https://t.example.test/announce',
        'udp://t.example.test:6969/announce',
        'https://site.example.test/announcements/2026/a1b2c3d4e5f6',
        'https://site.example.test/details/a1b2c3d4e5f6a7b8',
        'smb://nas/Films/announce/Film.mkv',
        '/downloads/announce/Film.mkv'
    ])('leaves %s as it is', value => {
        expect(scrubUrls(value)).toBe(value);
    });

    it('leaves a guid with an announce path whole', () => {
        const guid = `https://t.example.test/${PASSKEY}/announce`;
        expect(guidForText(guid, 'radarr')).toBe(guid);
    });

    it('is gone from an HTTP 400 whose text is cut off inside the URL', async () => {
        const long = `${'x'.repeat(1950)} https://t.example.test/${PASSKEY}/announce`;
        const http = new ServiceHttp('radarr', base, apiKeyHeader('X-Api-Key', 'k'), (async () => jsonResponse([{ errorMessage: long }], 400)) as unknown as typeof fetch);
        expect(await messageOf(http.post('/api/v3/release', {}))).not.toContain(PASSKEY);
    });
});

describe('a key after an escaped separator, a space or a quote (#839)', () => {
    const API = 'https://indexer.example.test/api';

    it.each([
        ['&amp; in the path', `${BARE}&amp;r=${KEY} failed`, `${BARE} failed`],
        ['%26 and %3D in the path', `${BARE}%26r%3D${KEY} failed`, `${BARE} failed`],
        ['%26 and %3d in lower case, after another parameter', `${BARE}%26i%3d1%26r%3d${KEY} failed`, `${BARE} failed`],
        ['a JSON-escaped & in the path', `${BARE}\\u0026r=${KEY} failed`, `${BARE} failed`],
        ['an escaped question mark', `${API}%3Fapikey%3D${KEY} failed`, `${API} failed`],
        // The words of the search stay: nothing tells them from the sentence after the URL.
        ['a space in the query', `${API}?q=some title&apikey=${KEY} failed`, `${API} title failed`],
        ['several spaces, and parameters on both sides', `${API}?t=search&q=a long title&cat=2000&apikey=${KEY} failed`, `${API} long title failed`],
        ['a space and an escaped &', `${API}?q=some title&amp;apikey=${KEY} failed`, `${API} title failed`],
        ['a space in a query with no question mark', `${BARE}&q=some title&r=${KEY} failed`, `${BARE} title failed`],
        ['a quoted search', `${API}?q="some title"&apikey=${KEY} failed`, `${API} title" failed`],
        ['a quoted key', `${API}?apikey="${KEY}" failed`, `${API} failed`],
        ['a URL as the value of a lone parameter', `sent a=1&u=${API}?apikey=${KEY} failed`, `sent a=1&u=${API} failed`],
        ['a URL as a value after a space', `${API}?q=some title&u=${BARE}?r=${KEY} failed`, `${API} title${BARE} failed`],
        ['a space in the path before the query', `https://a.example.test/getnzb/Some Title.nzb?i=1&r=${KEY} failed`, 'https://a.example.test/getnzb/Some Title.nzb failed'],
        ['a space in the path and no question mark', `https://a.example.test/getnzb/Some Title.nzb&i=1&apikey=${KEY} failed`, 'https://a.example.test/getnzb/Some Title.nzb failed'],
        ['a passkey name after a space in the path', `https://a.example.test/dl/Some Title?torrent_pass=${KEY} failed`, 'https://a.example.test/dl/Some Title failed'],
        ['a quoted key after a space', `${API}?q=some title&apikey="${KEY}" failed`, `${API} title failed`]
    ])('is cut with %s', (_what, value, shown) => {
        expect(scrubUrls(value)).toBe(shown);
    });

    it.each(['r', 'apikey', 'api_key', 'X-Plex-Token', 'accessToken', 'torrentpass', 'rsskey', 'authkey', 'passwd', 'client_secret'])(
        'is cut after a space in the path when named %s',
        name => {
            expect(scrubUrls(`https://a.example.test/dl/Some Title?id=1&${name}=${KEY} failed`)).toBe('https://a.example.test/dl/Some Title failed');
        }
    );

    it('is gone from a Radarr queue errorMessage', async () => {
        const record = { id: 1, title: 'x', status: 'warning', errorMessage: `Search ${API}?q=some title&apikey=${KEY} failed` };
        const radarr = new RadarrAdapter(keyed, serving({ '/api/v3/queue': { page: 1, pageSize: 50, totalRecords: 1, records: [record] } }));
        const shown = (await radarr.getQueue())[0]?.errorMessage;
        expect(shown).toContain('failed');
        expect(shown).not.toContain(KEY);
    });

    it.each([
        [`${API}?i=1 was refused for Tom & Jerry, R&D and x = 2.`, `${API} was refused for Tom & Jerry, R&D and x = 2.`],
        [`${API} was refused, set a=1&b=2`, `${API} was refused, set a=1&b=2`],
        [`${API}?i=1 was refused\nset a=1&b=2`, `${API} was refused\nset a=1&b=2`],
        [`"${API}?i=1" and "https://b.example.test/x" with a=1&b=2`, `"${API}" and "https://b.example.test/x" with a=1&b=2`],
        [`${API} was refused, try ?page=2&sort=asc`, `${API} was refused, try ?page=2&sort=asc`],
        ['No URL here, only ?i=1&r=2', 'No URL here, only ?i=1&r=2'],
        ['smb://nas/Films/Tom%26Jerry/a.mkv', 'smb://nas/Films/Tom%26Jerry/a.mkv']
    ])('keeps the text around the URL in %s', (value, shown) => {
        expect(scrubUrls(value)).toBe(shown);
    });

    it('leaves a guid in each form whole', () => {
        for (const guid of [`${BARE}&amp;r=${KEY}`, `${BARE}%26r%3D${KEY}`]) expect(guidForText(guid, 'radarr')).toBe(guid);
        const spaced = `${API}?q=some title&apikey=${KEY}`;
        expect(guidForText(spaced, 'radarr')).toBe(`<<untrusted:radarr.guid>>${spaced}<</>>`);
    });
});
