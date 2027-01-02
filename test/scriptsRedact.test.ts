import { describe, expect, it } from 'vitest';
import { ConfigSchema } from '../src/config/schema.ts';
import { classifyFetchError } from '../src/core/errors.ts';
import {
    anonymiseArrHealth,
    anonymiseArrLog,
    anonymiseBazarrLog,
    anonymiseSeerrLog,
    anonymiseNzbgetHealth,
    anonymiseNzbgetLog,
    anonymiseNzbgetRows,
    anonymiseNzbgetStatus,
    resetNzbgetIds,
    anonymisePlexAccounts,
    anonymisePlexHistory,
    anonymisePlexIdentity,
    anonymisePlexSections,
    createAccountIdMapper,
    hostsInAuthorityPosition,
    hostsOf,
    neutralisePlexWatchState,
    redact,
    secretParams,
    SECRET_KEY,
    redactHosts,
    redactPlexLibraryListing,
    redactPlexSessions,
    replaceIfString,
    secretsOf,
    synthesisePlexFilePaths
} from '../scripts/lib/redact.ts';

const TOKEN = 'a'.repeat(64);

const configWith = (url: string) =>
    ConfigSchema.parse({
        auth: { bearer_token: TOKEN, password_hash: 'scrypt$00$11' },
        services: { radarr: { url, api_key: 'k' } }
    });

/**
 * The shape the flat `(service as { url: string }).url` cast could not see:
 * radarr as a *list* of named instances. Every host and key below was invisible
 * to redaction, so the refuse-to-write gate had nothing to match on.
 */
const multiInstanceConfig = () =>
    ConfigSchema.parse({
        auth: { bearer_token: TOKEN, password_hash: 'scrypt$00$11' },
        services: {
            radarr: [
                { name: 'hd', url: 'http://192.168.1.20:7878', api_key: 'hdkey' },
                { name: '4k', url: 'http://192.168.1.21:7878', api_key: 'fourkkey' }
            ],
            sabnzbd: { url: 'http://192.168.1.30:8080', api_key: 'sabkey' }
        }
    });

describe('NZBGet fixture anonymisers', () => {
    it('scrubs NZBGet filenames, titles, post-processing text, and URLs', () => {
        const input = {
            jsonrpc: '2.0',
            id: 3,
            result: [
                {
                    NZBID: 7,
                    NZBFilename: '/home/alice/downloads/private.nzb',
                    NZBName: 'Real Release Name',
                    NZBNicename: 'Real.Release.Name',
                    Status: 'DOWNLOADING',
                    PostInfoText: 'post-processing failed for alice',
                    URL: 'https://private-tracker.example/user/42'
                }
            ]
        };

        const output = anonymiseNzbgetRows(input) as { result: Record<string, unknown>[] };
        expect(output.result[0]).toMatchObject({
            NZBID: 7,
            NZBFilename: '/media/nzbget/Item 1/File 1.bin',
            NZBName: 'nzbget item 1',
            NZBNicename: 'nzbget item 1',
            Status: 'DOWNLOADING',
            PostInfoText: 'Fixture message 1',
            URL: 'https://indexer.example.test/'
        });
        expect(JSON.stringify(output)).not.toContain('alice');
        expect(JSON.stringify(output)).not.toContain('private-tracker');
    });

    // A live NZBGet 26.3 capture leaked the release name through `DestDir`,
    // which no key in the allowlist covered.
    it('scrubs NZBGet directories, dupe keys and log text, keeping the keys', () => {
        const input = {
            version: '1.1',
            result: [
                {
                    NZBID: 5001,
                    DestDir: '/downloads/incomplete/Real.Release.2017.REMUX-GRP.#5001',
                    FinalDir: '',
                    DupeKey: 'imdb=tt0000001',
                    Log: [{ ID: 1, Kind: 'INFO', Text: 'Downloading Real.Release.2017.REMUX-GRP' }]
                }
            ]
        };

        resetNzbgetIds();
        const output = anonymiseNzbgetRows(input) as { result: Record<string, unknown>[] };
        expect(output.result[0]).toMatchObject({
            NZBID: 101,
            DestDir: '/media/nzbget/Item 1/File 1.bin',
            FinalDir: '/media/nzbget/Item 1/File 1.bin',
            DupeKey: 'nzbget item 1',
            Log: [{ ID: 1, Kind: 'INFO', Text: 'Fixture message 1' }]
        });
        expect(JSON.stringify(output)).not.toMatch(/Real\.Release|tt0000001|\/data\//);
    });

    type NzbgetNumbers = {
        NZBID: number;
        FileSizeLo: number;
        FileSizeHi: number;
        FileSizeMB: number;
        RemainingSizeMB: number;
        DownloadedSizeMB: number;
        MinPostTime: number;
        TotalArticles: number;
        SuccessArticles: number;
        FailedArticles: number;
    };

    // Sizes, post times and article counts together fingerprint a release,
    // and status numbers describe the operator's disks and usage.
    it('replaces NZBGet numbers with synthetic ones that keep their shape', () => {
        const big = 6543 * 2 ** 20 + 12345;
        resetNzbgetIds();
        const output = anonymiseNzbgetRows({
            result: [
                {
                    NZBID: 5002,
                    FileSizeLo: big % 2 ** 32,
                    FileSizeHi: Math.floor(big / 2 ** 32),
                    FileSizeMB: 6543,
                    RemainingSizeLo: big % 2 ** 32,
                    RemainingSizeHi: Math.floor(big / 2 ** 32),
                    RemainingSizeMB: 6543,
                    DownloadedSizeLo: 0,
                    DownloadedSizeHi: 0,
                    DownloadedSizeMB: 0,
                    MinPostTime: 1786000000,
                    TotalArticles: 11111,
                    SuccessArticles: 9876,
                    FailedArticles: 0,
                    Status: 'QUEUED'
                },
                { NZBID: 5003, FileSizeLo: 5, FileSizeHi: 0, FileSizeMB: 0, MinPostTime: 1785000000, Status: 'PAUSED' }
            ]
        }) as { result: [NzbgetNumbers, NzbgetNumbers] };
        const [first, second] = output.result;
        const bytes = (row: NzbgetNumbers): number => row.FileSizeHi * 2 ** 32 + row.FileSizeLo;

        expect(first.NZBID).toBe(101);
        expect(second.NZBID).toBe(102);
        expect(first.FileSizeMB).toBe(first.RemainingSizeMB);
        expect(bytes(first)).toBe(first.FileSizeMB * 2 ** 20);
        expect(first.DownloadedSizeMB).toBe(0);
        expect(first.MinPostTime).toBeGreaterThan(second.MinPostTime);
        expect(first.SuccessArticles).toBeLessThan(first.TotalArticles);
        expect(first.FailedArticles).toBe(0);
        expect(JSON.stringify(output)).not.toMatch(/6543|1786000000|11111|9876/);

        const status = anonymiseNzbgetStatus({
            result: {
                FreeDiskSpaceLo: 0,
                FreeDiskSpaceHi: 1000,
                FreeDiskSpaceMB: 4096000,
                FreeInterDiskSpaceLo: 4294967295,
                FreeInterDiskSpaceHi: 4294967295,
                FreeInterDiskSpaceMB: -1,
                AverageDownloadRate: 5555555,
                ServerTime: 1786000100,
                UpTimeSec: 4321,
                DownloadPaused: true,
                DownloadLimit: 5120000,
                NewsServers: [{ ID: 1, Active: true }]
            }
        }) as { result: Record<string, unknown> };
        expect(status.result).toMatchObject({
            FreeInterDiskSpaceHi: 4294967295,
            DownloadPaused: true,
            DownloadLimit: 5120000,
            NewsServers: [{ ID: 1, Active: true }]
        });
        expect(JSON.stringify(status)).not.toMatch(/4096000|5555555|1786000100|4321/);
    });

    // A log line can name a release, a download folder or a news server.
    it('replaces NZBGet log text, keeping only the post-process refusal\'s wording, and renumbers ids and times', () => {
        const output = anonymiseNzbgetLog({
            result: [
                { ID: 1001, Kind: 'INFO', Time: 1_786_000_200, Text: 'Collection Real.Release.2017 added to history' },
                { ID: 1002, Kind: 'ERROR', Time: 1_786_000_260, Text: "Could not post-process again Real.Release: destination directory /downloads/Real.Release doesn't exist" }
            ]
        });

        expect(output).toEqual({
            result: [
                { ID: 1, Kind: 'INFO', Time: 1_700_000_000, Text: 'Fixture message 1' },
                // trigger_scan's postprocess matches this wording, so it stays;
                // only the release name and the folder are replaced.
                {
                    ID: 2,
                    Kind: 'ERROR',
                    Time: 1_700_000_060,
                    Text: "Could not post-process again nzbget item 2: destination directory /media/nzbget/Item 2 doesn't exist"
                }
            ]
        });
        expect(JSON.stringify(output)).not.toMatch(/Real\.Release|\/downloads\//);
    });

    it('keeps the types of inner exceptions in an arr log, and replaces their text', () => {
        const exception = 'HttpRequestException: Aborted (real-host:443)\r\n ---> System.IO.IOException: real-host closed\r\n ---> System.Net.Sockets.SocketException (104): real-host reset\r\n   at Real.Frame()';
        const output = anonymiseArrLog({ records: [{ level: 'error', logger: 'X', message: 'real-host', exception, exceptionType: 'HttpRequestException' }] }) as {
            records: { exception: string }[];
        };
        expect(output.records[0]?.exception).toBe(
            'HttpRequestException: Fixture message 1\n ---> System.IO.IOException: Fixture cause 1\n ---> System.Net.Sockets.SocketException: Fixture cause 1'
        );
    });

    it('replaces arr log text and stack traces, keeping identical lines identical', () => {
        const failure = {
            level: 'error',
            logger: 'Transmission',
            message: 'Failed to test: Name does not resolve (real-host:9091)',
            exception: 'HttpRequestException: Name does not resolve (real-host:9091)\n   at Real.Frame()',
            exceptionType: 'HttpRequestException'
        };
        const output = anonymiseArrLog({
            totalRecords: 4321,
            records: [
                { ...failure, id: 900, time: '2026-11-01T15:25:12Z' },
                { level: 'warn', logger: 'Torznab', message: 'RealIndexer is unavailable', id: 899, time: '2026-11-01T15:25:11Z' },
                { ...failure, id: 898, time: '2026-11-01T15:25:10Z' }
            ]
        }) as { totalRecords: number; records: { id: number; time: string; message: string; exception?: string; exceptionType?: string }[] };

        expect(JSON.stringify(output)).not.toMatch(/real-host|RealIndexer|Real\.Frame|4321|2026/);
        expect(output.records.map(r => r.message)).toEqual(['Fixture message 1', 'Fixture message 2', 'Fixture message 1']);
        expect(output.records[0]?.exception).toBe('HttpRequestException: Fixture message 1');
        expect(output.records[0]?.exceptionType).toBe('HttpRequestException');
        expect(output.records.map(r => r.id)).toEqual([3, 2, 1]);
        expect(output.records[0]!.time > output.records[2]!.time).toBe(true);
        expect(output.totalRecords).toBeGreaterThan(output.records.length);
    });

    it('rebuilds Seerr log rows from the fields the adapter reads, dropping what else they carried', () => {
        const output = anonymiseSeerrLog({
            pageInfo: { pages: 1, pageSize: 20, results: 4321, page: 1 },
            results: [
                {
                    timestamp: '2026-11-05T05:55:01.123Z',
                    level: 'error',
                    label: 'Jellyfin Sync',
                    message: 'Failed on A Real Title',
                    errorMessage: 'real-host refused',
                    jellyfinitem: { Name: 'A Real Title', Id: 'abc' },
                    data: { errorMessage: 'real-host refused' }
                }
            ]
        }) as { pageInfo: { results: number }; results: Record<string, unknown>[] };

        expect(JSON.stringify(output)).not.toMatch(/Real Title|real-host|4321|2026|jellyfinitem|"data"/);
        expect(Object.keys(output.results[0]!).sort()).toEqual(['errorMessage', 'label', 'level', 'message', 'timestamp']);
        expect(output.results[0]?.label).toBe('Jellyfin Sync');
        expect(output.pageInfo.results).toBeGreaterThan(output.results.length);
    });

    it('replaces Bazarr log text and tracebacks, keeping levels and the time format', () => {
        const output = anonymiseBazarrLog({
            data: [
                { timestamp: '2026-11-05 05:55:01', type: 'ERROR', message: 'real-host refused', exception: 'Traceback real-host' },
                { timestamp: '2026-11-05 05:54:01', type: 'INFO', message: 'A Real Title', exception: null }
            ]
        }) as { data: { timestamp: string; type: string; exception: string | null }[] };

        expect(JSON.stringify(output)).not.toMatch(/real-host|Real Title|2026/);
        expect(output.data.map(r => r.type)).toEqual(['ERROR', 'INFO']);
        expect(output.data[0]?.timestamp).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
        expect(output.data[0]?.exception).toBe('Fixture exception 1');
        expect(output.data[1]?.exception).toBeNull();
        expect(output.data[0]!.timestamp > output.data[1]!.timestamp).toBe(true);
    });

    it('scrubs every NZBGet systemhealth message, keeping names and severities', () => {
        const output = anonymiseNzbgetHealth({
            result: {
                Alerts: [{ Category: 'Section', Source: 'Paths', Severity: 'Error', Message: 'MainDir /home/alice missing' }],
                Sections: [
                    {
                        Name: 'News-Servers',
                        Issues: [],
                        Options: [],
                        Subsections: [
                            {
                                Name: 'Server1',
                                Options: [{ Name: 'Host', Severity: 'Warning', Message: 'news.private.example unreachable' }]
                            }
                        ]
                    }
                ]
            }
        });

        expect(output).toEqual({
            result: {
                Alerts: [{ Category: 'Section', Source: 'Paths', Severity: 'Error', Message: 'Fixture message 1' }],
                Sections: [
                    {
                        Name: 'News-Servers',
                        Issues: [],
                        Options: [],
                        Subsections: [{ Name: 'Server1', Options: [{ Name: 'Host', Severity: 'Warning', Message: 'Fixture message 2' }] }]
                    }
                ]
            }
        });
    });
});

describe('hostsOf', () => {
    it('extracts both the host and the bare hostname of every configured service', () => {
        const config = configWith('http://192.168.1.20:7878');
        expect(hostsOf(config)).toEqual(expect.arrayContaining(['192.168.1.20:7878', '192.168.1.20']));
    });

    it('sorts longest first, so a host:port match wins before the bare hostname inside it', () => {
        const hosts = hostsOf(configWith('http://192.168.1.20:7878'));
        expect(hosts.indexOf('192.168.1.20:7878')).toBeLessThan(hosts.indexOf('192.168.1.20'));
    });

    it('extracts the host of every instance of a multi-instance service', () => {
        expect(hostsOf(multiInstanceConfig())).toEqual(
            expect.arrayContaining(['192.168.1.20:7878', '192.168.1.21:7878'])
        );
    });

    it('still extracts hosts of single-block services alongside them', () => {
        expect(hostsOf(multiInstanceConfig())).toEqual(expect.arrayContaining(['192.168.1.30:8080']));
    });

    it('redacts a message naming the second instance, which the flat cast missed entirely', () => {
        expect(redactHosts('reached 192.168.1.21:7878', hostsOf(multiInstanceConfig()))).not.toContain('192.168.1.21');
    });
});

describe('secretsOf', () => {
    it('collects the api_key of every instance of a multi-instance service', () => {
        expect(secretsOf(multiInstanceConfig())).toEqual(expect.arrayContaining(['hdkey', 'fourkkey']));
    });

    it('collects credentials of single-block services alongside them', () => {
        expect(secretsOf(multiInstanceConfig())).toContain('sabkey');
    });

    it('collects a password as well as an api_key', () => {
        const config = ConfigSchema.parse({
            auth: { bearer_token: TOKEN, password_hash: 'scrypt$00$11' },
            services: { transmission: { url: 'http://10.0.0.5:9091', username: 'u', password: 'pw' } }
        });
        expect(secretsOf(config)).toContain('pw');
    });
});

describe('redactHosts', () => {
    it('replaces every occurrence of a configured host', () => {
        const hosts = ['192.168.1.20:7878', '192.168.1.20'];
        expect(redactHosts('reached 192.168.1.20:7878 twice: 192.168.1.20:7878', hosts)).not.toContain('192.168.1.20');
    });

    it('leaves text with no configured host untouched', () => {
        expect(redactHosts('5 of 5 indexer(s).', ['192.168.1.20:7878'])).toBe('5 of 5 indexer(s).');
    });

    /**
     * The exact scenario the review flagged: `classifyFetchError` deliberately
     * embeds the host in `ServiceError.message` for a live connectivity
     * failure (`src/core/errors.ts`), the case scripts/integration.ts never
     * exercised in its first live run, because every configured service was
     * reachable. Reproduced here with the same ECONNREFUSED shape
     * `test/errors.test.ts` uses, so the host-in-message premise is not
     * assumed: it is the same fixture the errors suite already trusts.
     */
    it('strips the host classifyFetchError deliberately embeds in a live connectivity failure', () => {
        const config = configWith('http://192.168.1.20:7878');
        const cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
        const err = classifyFetchError(cause, 'radarr', 'http://192.168.1.20:7878');

        expect(err.message).toContain('192.168.1.20:7878'); // the premise: it really is embedded
        expect(redactHosts(err.message, hostsOf(config))).not.toContain('192.168.1.20');
    });
});

/**
 * The pipeline that stands between a live credential and a public repository.
 * It had no test at all: the review found the multi-instance hole above only
 * by reading it, and nothing here would have caught a regression.
 */
describe('redact', () => {
    const secrets = ['hdkey'];
    const hosts = ['192.168.1.20:7878', '192.168.1.20'];

    it('replaces an exact secret wherever it appears in a string', () => {
        expect(redact('key=hdkey', secrets, hosts)).toBe('key=__REDACTED__');
    });

    it('replaces a value by key name even when the value was never in the config', () => {
        expect(redact({ api_key: 'somethingelse' }, secrets, hosts)).toEqual({ api_key: '__REDACTED__' });
    });

    it.each([
        ['https://i.example/api?t=search&apikey=0123456789abcdef0123456789abcdef&q=x', 'https://i.example/api?t=search&apikey=__REDACTED__&q=x'],
        ['https://i.example/dl/1?passkey=abc123', 'https://i.example/dl/1?passkey=__REDACTED__'],
        ['https://i.example/rss?i=1&r=0123456789abcdef0123456789abcdef', 'https://i.example/rss?i=1&r=__REDACTED__'],
        ['http://p.example/dl?jackett_apikey=abc123&path=x', 'http://p.example/dl?jackett_apikey=__REDACTED__&path=x'],
        ['http://p.example/?u=https%3A%2F%2Fi.example%2F%3Fapikey%3Dabc123%26q%3Dx', 'http://p.example/?u=https%3A%2F%2Fi.example%2F%3Fapikey%3D__REDACTED__%26q%3Dx']
    ])('replaces a credential in a query string that no config names: %s', (url, expected) => {
        expect(redact({ url }, [], [])).toEqual({ url: expected });
        expect(secretParams(url)).toHaveLength(1);
        expect(secretParams(expected)).toEqual([]);
    });

    it.each([
        'api_key', 'apikey', 'apiKey', 'token', 'access_token', 'accessToken', 'auth_token', 'authToken', 'password',
        'passwd', 'secret', 'nzb_key', 'nzbkey', 'session-id', 'session_id', 'sessionId', 'X-Plex-Token'
    ])('covers %s in a query string, plain, encoded and double-encoded', name => {
        if (name !== 'X-Plex-Token') expect(name).toMatch(SECRET_KEY);
        for (const [open, eq, end] of [['?', '=', '&'], ['%3F', '%3D', '%26'], ['%253F', '%253D', '%2526']] as const) {
            const url = (value: string) => `http://h.example/${open}${name}${eq}${value}${end}q${eq}x`;
            expect(redact({ url: url('abc123') }, [], [])).toEqual({ url: url('__REDACTED__') });
            expect(secretParams(url('abc123'))).toEqual(['abc123']);
        }
    });

    it('leaves an ordinary query string alone', () => {
        const url = 'https://i.example/api?t=search&r=2&tokens=5&q=password';
        expect(redact({ url }, [], [])).toEqual({ url });
    });

    it('redacts a session id, which rotates and looks exactly like a credential', () => {
        expect(redact({ 'session-id': 'abc' }, secrets, hosts)).toEqual({ 'session-id': '__REDACTED__' });
    });

    it('recurses into nested objects and arrays', () => {
        expect(redact({ outer: [{ inner: { api_key: 'x' } }] }, secrets, hosts)).toEqual({
            outer: [{ inner: { api_key: '__REDACTED__' } }]
        });
    });

    it('rewrites a private IPv4 address that was never a configured host', () => {
        expect(redact('seeded from 10.1.2.3', secrets, hosts)).toBe('seeded from 192.0.2.10');
    });

    it('leaves a version-shaped number alone, which a blanket IPv4 pattern would have eaten', () => {
        expect(redact('version 4.0.14.2939', secrets, hosts)).toBe('version 4.0.14.2939');
    });

    /**
     * I4: a Plex transcode URL nests one address inside another via
     * percent-encoding (`%2F127.0.0.1%3A32400`). The old pattern anchored on
     * `\b`, and the `F`/`1` boundary right before the literal is word-to-word
     * (both `\w`), so `\b` never fired there and the address survived intact.
     */
    it('rewrites a private IPv4 literal immediately after a percent-encoded slash, where \\b does not fire', () => {
        const out = redact('url=http%3A%2F%2F127.0.0.1%3A32400%2Fphoto', secrets, hosts) as string;
        expect(out).not.toContain('127.0.0.1');
    });

    // PRIVATE_IPV4 is IPv4-only. Unproven against a live server (nobody who
    // ran capture had IPv6 anywhere in a response), but a ULA, link-local or
    // loopback literal reaching a public fixture is the failure this exists
    // to prevent, so it is covered here anyway. See G4.
    it('rewrites a unique-local IPv6 address (fc00::/7)', () => {
        expect(redact('seeded from fd12:3456:789a:1::1', secrets, hosts)).not.toContain('fd12:3456:789a:1::1');
    });

    it('rewrites a link-local IPv6 address (fe80::/10)', () => {
        expect(redact('seeded from fe80::abcd:1234:5678:9abc', secrets, hosts)).not.toContain('fe80::abcd:1234:5678:9abc');
    });

    /**
     * N2: fe80::/10 runs from fe80 through febf. The old pattern hardcoded
     * the literal `fe80` first hextet, so fe81/fe90/fea0/febf (any other
     * value in the same /10) sailed straight through unredacted.
     */
    it('rewrites every first-hextet value in the fe80::/10 range, not only the literal fe80', () => {
        expect(redact('seeded from fe81::1', secrets, hosts)).not.toContain('fe81::1');
        expect(redact('seeded from fe90::1', secrets, hosts)).not.toContain('fe90::1');
        expect(redact('seeded from fea0::1', secrets, hosts)).not.toContain('fea0::1');
        expect(redact('seeded from febf::1', secrets, hosts)).not.toContain('febf::1');
    });

    it('leaves fe70:: and fec0:: alone: just outside the fe80::/10 range', () => {
        expect(redact('seeded from fe70::1', secrets, hosts)).toBe('seeded from fe70::1');
        expect(redact('seeded from fec0::1', secrets, hosts)).toBe('seeded from fec0::1');
    });

    it('rewrites the IPv6 loopback literal', () => {
        expect(redact('seeded from ::1', secrets, hosts)).not.toContain('::1');
    });

    it('leaves a global unicast IPv6 address alone, same treatment as a public IPv4', () => {
        expect(redact('seeded from 2001:db8:85a3::8a2e:370:7334', secrets, hosts)).toBe('seeded from 2001:db8:85a3::8a2e:370:7334');
    });

    it('replaces a configured host with the anonymous host', () => {
        expect(redact('http://192.168.1.20:7878/api', secrets, hosts)).toContain('service.example.test');
    });

    /**
     * B1: a Docker service named `plex` (the common name for the container)
     * makes the old blind substring replace rewrite every `plex://` guid and
     * every brand name containing "plex": measured on the tester's server as
     * 500 guids corrupted plus `Aniplex` becoming `Aniservice.example.test`.
     * The fix anchors on authority position (`(?<=\/\/|@)` + a delimiter
     * lookahead) instead of matching the host anywhere in the string.
     */
    describe('a configured host that collides with a Plex guid scheme (B1)', () => {
        const plexHosts = ['plex'];

        it('redacts the host only when it sits in authority position, leaving a same-named guid scheme alone', () => {
            const payload = {
                guid: 'plex://movie/5d776b8e96b655001fe14e31',
                configured: 'http://plex:32400/library/sections',
                studio: 'Aniplex'
            };
            const out = redact(payload, [], plexHosts) as typeof payload;
            expect(out.guid).toBe('plex://movie/5d776b8e96b655001fe14e31');
            expect(out.configured).not.toContain('plex:32400');
            expect(out.configured).toContain('service.example.test');
            expect(out.studio).toBe('Aniplex');
        });

        it('redacts a host that appears after an embedded-credential @, not only after //', () => {
            expect(redact('scheme://user@plex:32400/x', [], plexHosts)).not.toContain('@plex:32400');
        });

        it('does not redact the host when it is not in authority position at all', () => {
            expect(redact('the word plex appears here', [], plexHosts)).toBe('the word plex appears here');
        });
    });

    it('escapes regex metacharacters in a host, so a dotted IP does not also match a look-alike', () => {
        const ipHosts = ['192.168.7.37'];
        expect(redact('http://192a168x7y37/api', [], ipHosts)).toBe('http://192a168x7y37/api');
        expect(redact('http://192.168.7.37/api', [], ipHosts)).toContain('service.example.test');
    });

    it('leaves an empty or null value at a secret key alone, so shape is preserved', () => {
        expect(redact({ api_key: '' }, secrets, hosts)).toEqual({ api_key: '' });
        expect(redact({ api_key: null }, secrets, hosts)).toEqual({ api_key: null });
    });

    it('leaves ordinary values untouched', () => {
        expect(redact({ title: 'The Fellowship of the Ring', year: 2001 }, secrets, hosts)).toEqual({
            title: 'The Fellowship of the Ring',
            year: 2001
        });
    });
});

/**
 * C1: `capture-fixtures.ts`'s write-refusal gate used to be a blind substring
 * check (`serialised.includes(host)`) while `redact()` above had already
 * moved to authority-position matching, so a host named `plex` tripped the
 * gate on ordinary text like `agent: "tv.plex.agents.movie"` or
 * `scanner: "Plex Movie"`, refusing to write every endpoint after the first.
 * `hostsInAuthorityPosition` is what the gate calls instead, built from the
 * exact pattern `redactAuthorities` replaces on, so the two cannot disagree.
 */
describe('hostsInAuthorityPosition (C1: gate and scrubber share one predicate)', () => {
    it('is false for a host appearing only as a Plex agent identifier, not in authority position', () => {
        const serialised = JSON.stringify({ agent: 'tv.plex.agents.movie', scanner: 'Plex Movie', studio: 'Aniplex' });
        expect(hostsInAuthorityPosition(serialised, ['plex'])).toBe(false);
    });

    it('is true for a host that survived in authority position', () => {
        expect(hostsInAuthorityPosition('http://plex:32400/x', ['plex'])).toBe(true);
    });

    it('is false when there are no configured hosts', () => {
        expect(hostsInAuthorityPosition('http://plex:32400/x', [])).toBe(false);
    });

    it('never fires on what redact() itself leaves behind, for the exact payload that broke the old gate', () => {
        const payload = {
            agent: 'tv.plex.agents.movie',
            scanner: 'Plex Movie',
            studio: 'Aniplex',
            configured: 'http://plex:32400/library/sections'
        };
        const out = JSON.stringify(redact(payload, [], ['plex']));
        expect(hostsInAuthorityPosition(out, ['plex'])).toBe(false);
    });
});

/**
 * `ondeck` (resume list) and `history` (complete watch history) were captured
 * with no anonymiser at all before this fix: a stranger's viewing habits
 * would have gone straight into a public repository. Both shapes are
 * `MediaContainer.Metadata`, same as `PlexAdapter#paged` and `/status/sessions`.
 */
describe('neutralisePlexWatchState', () => {
    const onDeck = (rows: Record<string, unknown>[]) => ({ MediaContainer: { size: rows.length, Metadata: rows } });

    it('replaces viewOffset, viewCount and lastViewedAt rather than leaving the real values', () => {
        const body = onDeck([{ ratingKey: '1', viewOffset: 842_193, viewCount: 4, lastViewedAt: 1_735_689_600 }]);
        const [row] = (neutralisePlexWatchState(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        expect(row?.viewOffset).not.toBe(842_193);
        expect(row?.viewCount).not.toBe(4);
        expect(row?.lastViewedAt).not.toBe(1_735_689_600);
    });

    it('replaces viewedLeafCount, which is a per-account episode-progress counter', () => {
        const body = onDeck([{ ratingKey: '1', viewedLeafCount: 7, leafCount: 10 }]);
        const [row] = (neutralisePlexWatchState(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        expect(row?.viewedLeafCount).not.toBe(7);
    });

    it('keeps every neutralised key present with its original type, not stripped', () => {
        const body = onDeck([{ ratingKey: '1', viewOffset: 1, viewCount: 1, lastViewedAt: 1, viewedLeafCount: 1 }]);
        const [row] = (neutralisePlexWatchState(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        expect(typeof row?.viewOffset).toBe('number');
        expect(typeof row?.viewCount).toBe('number');
        expect(typeof row?.lastViewedAt).toBe('number');
        expect(typeof row?.viewedLeafCount).toBe('number');
    });

    it('leaves a key absent when the real row never had it, preserving shape', () => {
        const body = onDeck([{ ratingKey: '1', title: 'A Film' }]);
        const [row] = (neutralisePlexWatchState(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        expect('viewOffset' in (row as object)).toBe(false);
        expect('lastViewedAt' in (row as object)).toBe(false);
    });

    it('leaves ratingKey, title and accountID untouched: the adapter filters history on accountID', () => {
        const body = onDeck([{ ratingKey: '1', title: 'A Film', accountID: 7, viewCount: 1 }]);
        const [row] = (neutralisePlexWatchState(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        expect(row?.ratingKey).toBe('1');
        expect(row?.title).toBe('A Film');
        expect(row?.accountID).toBe(7);
    });

    it('is a no-op on a body with no Metadata array, like /identity or /activities', () => {
        const body = { MediaContainer: { version: '1.32.0' } };
        expect(neutralisePlexWatchState(body)).toEqual(body);
    });

    // History rows are documented and widely observed to carry `viewedAt`,
    // not `lastViewedAt`: if the anonymiser only checked the latter, a real
    // watch timestamp would sail straight into a public fixture. Both
    // spellings are handled so the anonymiser does not depend on a guess.
    it('replaces viewedAt as well as lastViewedAt, since a live server may send either', () => {
        const body = onDeck([{ ratingKey: '1', viewedAt: 1_735_689_600 }]);
        const [row] = (neutralisePlexWatchState(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        expect(row?.viewedAt).not.toBe(1_735_689_600);
        expect(typeof row?.viewedAt).toBe('number');
    });

    it('replaces deviceID, which names the real playback device', () => {
        const body = onDeck([{ ratingKey: '1', deviceID: 'a1b2c3d4-real-device' }]);
        const [row] = (neutralisePlexWatchState(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        expect(row?.deviceID).not.toBe('a1b2c3d4-real-device');
    });
});

/**
 * `/status/sessions/history/all` and `/library/onDeck` are records, not
 * listings: a row exists only because someone watched or is watching that
 * title. `neutralisePlexWatchState` alone leaves the real title standing next
 * to a fake timestamp, which is still the tester's complete viewing record.
 * `anonymisePlexHistory` additionally breaks the row-to-title association.
 */
describe('anonymisePlexHistory', () => {
    const history = (rows: Record<string, unknown>[]) => ({ MediaContainer: { Metadata: rows } });

    it('does not let a real title survive into the anonymised output', () => {
        const body = history([{ ratingKey: '1', title: 'The Real Movie Title', accountID: 1, viewedAt: 1_735_689_600 }]);
        const out = JSON.stringify(anonymisePlexHistory(body));
        expect(out).not.toContain('The Real Movie Title');
    });

    it('replaces title, grandparentTitle and parentTitle with deterministic synthetic values', () => {
        const body = history([
            { ratingKey: '1', title: 'Episode Title', grandparentTitle: 'Series Title', parentTitle: 'Season Title' }
        ]);
        const [row] = (anonymisePlexHistory(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        expect(row?.title).not.toBe('Episode Title');
        expect(row?.grandparentTitle).not.toBe('Series Title');
        expect(row?.parentTitle).not.toBe('Season Title');
        expect(typeof row?.title).toBe('string');
    });

    it('scrubs thumb, art and key, which can carry a real slug', () => {
        const body = history([
            { ratingKey: '1', thumb: '/library/metadata/1/thumb/123', art: '/library/metadata/1/art/123', key: '/library/metadata/1' }
        ]);
        const [row] = (anonymisePlexHistory(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        expect(row?.thumb).not.toBe('/library/metadata/1/thumb/123');
        expect(row?.art).not.toBe('/library/metadata/1/art/123');
        expect(row?.key).not.toBe('/library/metadata/1');
    });

    it('still neutralises watch-state numbers, same as neutralisePlexWatchState', () => {
        const body = history([{ ratingKey: '1', viewOffset: 842_193, viewCount: 4 }]);
        const [row] = (anonymisePlexHistory(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        expect(row?.viewOffset).not.toBe(842_193);
        expect(row?.viewCount).not.toBe(4);
    });

    it('keeps ratingKey and accountID untouched: the adapter filters and joins on them', () => {
        const body = history([{ ratingKey: '1', title: 'A Film', accountID: 7 }]);
        const [row] = (anonymisePlexHistory(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        expect(row?.ratingKey).toBe('1');
        expect(row?.accountID).toBe(7);
    });

    it('keeps every scrubbed key present with its original type, not stripped', () => {
        const body = history([{ ratingKey: '1', title: 'A Film', thumb: '/x' }]);
        const [row] = (anonymisePlexHistory(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        expect('title' in (row as object)).toBe(true);
        expect('thumb' in (row as object)).toBe(true);
    });

    it('leaves a key absent when the real row never had it, preserving shape', () => {
        const body = history([{ ratingKey: '1' }]);
        const [row] = (anonymisePlexHistory(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        expect('title' in (row as object)).toBe(false);
        expect('grandparentTitle' in (row as object)).toBe(false);
    });

    it('is a no-op on a body with no Metadata array', () => {
        const body = { MediaContainer: { version: '1.32.0' } };
        expect(anonymisePlexHistory(body)).toEqual(body);
    });

    /**
     * B2: the tester's server carried real values in every one of these on
     * top of the four title fields already handled: a fixed top-level key
     * list drifts the moment Plex adds a field, so these are reached by
     * recursing into the row rather than by naming each one again.
     */
    describe('fields beyond the original top-level four (B2)', () => {
        it('scrubs titleSort, grandparentSlug, summary and studio', () => {
            const body = history([
                {
                    ratingKey: '1',
                    titleSort: 'Real Sort Title',
                    grandparentSlug: 'real-series-slug',
                    summary: 'A real plot summary that names the show.',
                    studio: 'Real Studio Name'
                }
            ]);
            const [row] = (anonymisePlexHistory(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
                .MediaContainer.Metadata;
            expect(row?.titleSort).not.toBe('Real Sort Title');
            expect(row?.grandparentSlug).not.toBe('real-series-slug');
            expect(row?.summary).not.toBe('A real plot summary that names the show.');
            expect(row?.studio).not.toBe('Real Studio Name');
            expect(typeof row?.summary).toBe('string');
        });

        it('scrubs grandparentArt and grandparentTheme, thumb-like fields beyond the ones already named', () => {
            const body = history([
                { ratingKey: '1', grandparentArt: '/library/metadata/9/art/1', grandparentTheme: '/library/metadata/9/theme/1' }
            ]);
            const [row] = (anonymisePlexHistory(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
                .MediaContainer.Metadata;
            expect(row?.grandparentArt).not.toBe('/library/metadata/9/art/1');
            expect(row?.grandparentTheme).not.toBe('/library/metadata/9/theme/1');
        });

        it('scrubs Media[].Part[].file, which routinely encodes series, season, episode title and release group', () => {
            const realPath = '/tv/Real Show Name/Season 01/Real Show Name - S01E02 - Real Episode Title [RLSGRP].mkv';
            const body = history([{ ratingKey: '1', Media: [{ Part: [{ file: realPath, size: 123 }] }] }]);
            const [row] = (anonymisePlexHistory(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
                .MediaContainer.Metadata;
            const media = row?.Media as { Part: { file?: unknown; size?: unknown }[] }[];
            expect(media).toHaveLength(1);
            expect(media[0]?.Part).toHaveLength(1);
            expect(media[0]?.Part[0]?.file).not.toBe(realPath);
            // size is not identifying: preserved so the fixture still contracts getMediaDetails' sizeBytes mapping.
            expect(media[0]?.Part[0]?.size).toBe(123);
        });

        it('scrubs cast and crew names nested in Role, Director, Writer and Producer', () => {
            const body = history([
                {
                    ratingKey: '1',
                    Role: [{ tag: 'Real Actor Name', thumb: 'https://example/real-actor.jpg', role: 'Character Name' }],
                    Director: [{ tag: 'Real Director Name' }],
                    Writer: [{ tag: 'Real Writer Name' }],
                    Producer: [{ tag: 'Real Producer Name' }]
                }
            ]);
            const [row] = (anonymisePlexHistory(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
                .MediaContainer.Metadata;
            const role = (row?.Role as Record<string, unknown>[])[0];
            expect(role?.tag).not.toBe('Real Actor Name');
            expect(role?.thumb).not.toBe('https://example/real-actor.jpg');
            expect((row?.Director as Record<string, unknown>[])[0]?.tag).not.toBe('Real Director Name');
            expect((row?.Writer as Record<string, unknown>[])[0]?.tag).not.toBe('Real Writer Name');
            expect((row?.Producer as Record<string, unknown>[])[0]?.tag).not.toBe('Real Producer Name');
        });

        it('leaves Genre tags alone: a category name, not personal data', () => {
            const body = history([{ ratingKey: '1', Genre: [{ tag: 'Action' }, { tag: 'Comedy' }] }]);
            const [row] = (anonymisePlexHistory(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
                .MediaContainer.Metadata;
            expect((row?.Genre as Record<string, unknown>[]).map(g => g.tag)).toEqual(['Action', 'Comedy']);
        });

        it('scrubs Guid ids while preserving the scheme, so a real tmdb/imdb/tvdb id does not survive', () => {
            const body = history([{ ratingKey: '1', Guid: [{ id: 'imdb://tt1234567' }, { id: 'tmdb://98765' }] }]);
            const [row] = (anonymisePlexHistory(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
                .MediaContainer.Metadata;
            const guids = row?.Guid as Record<string, unknown>[];
            expect(guids[0]?.id).not.toBe('imdb://tt1234567');
            expect(guids[0]?.id).toMatch(/^imdb:\/\//);
            expect(guids[1]?.id).not.toBe('tmdb://98765');
            expect(guids[1]?.id).toMatch(/^tmdb:\/\//);
        });

        it('preserves array length and other fields on a Media/Part row untouched by the walk', () => {
            const body = history([
                { ratingKey: '1', Media: [{ container: 'mkv', videoResolution: '1080', Part: [{ file: '/x.mkv', size: 1, duration: 5000 }] }] }
            ]);
            const [row] = (anonymisePlexHistory(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
                .MediaContainer.Metadata;
            const media = (row?.Media as Record<string, unknown>[])[0];
            expect(media?.container).toBe('mkv');
            expect(media?.videoResolution).toBe('1080');
            expect(((media?.Part as Record<string, unknown>[])[0] as Record<string, unknown>).duration).toBe(5000);
        });
    });
});

/**
 * C3: `anonymiseNested` rewrote `Guid[].id` but not the top-level lowercase
 * `guid`/`parentGuid`/`grandparentGuid`: a `plex://` guid resolves to a
 * title through plex.tv, and the legacy `com.plexapp.agents.*` form names an
 * external id directly, so either re-links a row `anonymisePlexHistory`
 * exists to sever from what it names.
 */
describe('anonymisePlexHistory scrubs top-level guid fields (C3)', () => {
    const history = (rows: Record<string, unknown>[]) => ({ MediaContainer: { Metadata: rows } });

    it('does not let a real plex:// guid survive, while keeping the scheme', () => {
        const body = history([{ ratingKey: '1', guid: 'plex://episode/5d9c0863bd2f6a001f6a3fa0' }]);
        const [row] = (anonymisePlexHistory(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        expect(row?.guid).not.toBe('plex://episode/5d9c0863bd2f6a001f6a3fa0');
        expect(row?.guid).toMatch(/^plex:\/\//);
    });

    it('does not let a real legacy-agent guid survive', () => {
        const body = history([{ ratingKey: '1', guid: 'com.plexapp.agents.thetvdb://121361/1/2?lang=en' }]);
        const [row] = (anonymisePlexHistory(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        expect(row?.guid).not.toBe('com.plexapp.agents.thetvdb://121361/1/2?lang=en');
    });

    it('scrubs parentGuid and grandparentGuid the same way', () => {
        const body = history([{ ratingKey: '1', parentGuid: 'plex://season/abc123', grandparentGuid: 'plex://show/def456' }]);
        const [row] = (anonymisePlexHistory(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        expect(row?.parentGuid).not.toBe('plex://season/abc123');
        expect(row?.grandparentGuid).not.toBe('plex://show/def456');
    });

    it('leaves a key absent when the real row never had it, preserving shape', () => {
        const body = history([{ ratingKey: '1' }]);
        const [row] = (anonymisePlexHistory(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        expect('guid' in (row as object)).toBe(false);
    });
});

/**
 * I2: `Image` entries (`{alt: <title>, type, url: /library/metadata/...}`)
 * were not reached at all: `alt` is the title again, and `url` is a slug
 * that can carry a real id, the same class of leak `thumb`/`art`/`key`
 * already get.
 */
describe('anonymisePlexHistory scrubs Image alt/url (I2)', () => {
    const history = (rows: Record<string, unknown>[]) => ({ MediaContainer: { Metadata: rows } });

    it('scrubs Image[].alt and Image[].url', () => {
        const body = history([
            { ratingKey: '1', Image: [{ alt: 'The Real Movie Title', type: 'coverPoster', url: '/library/metadata/1/thumb/123' }] }
        ]);
        const [row] = (anonymisePlexHistory(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        const image = (row?.Image as Record<string, unknown>[])[0];
        expect(image?.alt).not.toBe('The Real Movie Title');
        expect(image?.url).not.toBe('/library/metadata/1/thumb/123');
        expect(image?.type).toBe('coverPoster');
    });
});

/**
 * Minor: `Collection[].tag` and `Label[].tag` are user-authored names, the
 * same class of thing `Role[].tag` already gets scrubbed as, unlike
 * `Genre[].tag`, which is taxonomy and stays untouched.
 */
describe('anonymisePlexHistory scrubs Collection and Label tags', () => {
    const history = (rows: Record<string, unknown>[]) => ({ MediaContainer: { Metadata: rows } });

    it('scrubs Collection[].tag and Label[].tag while leaving Genre[].tag alone', () => {
        const body = history([
            {
                ratingKey: '1',
                Collection: [{ tag: 'My Personal Collection' }],
                Label: [{ tag: 'My Personal Label' }],
                Genre: [{ tag: 'Action' }]
            }
        ]);
        const [row] = (anonymisePlexHistory(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        expect((row?.Collection as Record<string, unknown>[])[0]?.tag).not.toBe('My Personal Collection');
        expect((row?.Label as Record<string, unknown>[])[0]?.tag).not.toBe('My Personal Label');
        expect((row?.Genre as Record<string, unknown>[])[0]?.tag).toBe('Action');
    });
});

/**
 * Minor: the Guid synthetic id used to be `tmdb://fixture-1`, a non-numeric
 * suffix that made `externalIds()` (src/services/plex.ts) return `{}` for
 * that row, since it requires digits-only after a `tmdb`/`tvdb` scheme.
 */
describe('anonymisePlexHistory produces a numeric synthetic Guid id', () => {
    const history = (rows: Record<string, unknown>[]) => ({ MediaContainer: { Metadata: rows } });

    it('replaces a tmdb Guid id with a purely numeric synthetic value', () => {
        const body = history([{ ratingKey: '1', Guid: [{ id: 'tmdb://98765' }] }]);
        const [row] = (anonymisePlexHistory(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        const guid = (row?.Guid as Record<string, unknown>[])[0];
        expect(guid?.id).toMatch(/^tmdb:\/\/\d+$/);
    });
});

/**
 * Minor: `anonymiseNested`'s counter used to be reset to `{ n: 0 }` per row,
 * so every row's title collapsed onto the same placeholder: a fixture with
 * several history rows read as one indistinguishable row repeated.
 */
describe('anonymisePlexHistory gives distinguishable placeholders across rows', () => {
    const history = (rows: Record<string, unknown>[]) => ({ MediaContainer: { Metadata: rows } });

    it('does not give two different rows the same synthetic title', () => {
        const body = history([
            { ratingKey: '1', title: 'Real Title One' },
            { ratingKey: '2', title: 'Real Title Two' }
        ]);
        const rows = (anonymisePlexHistory(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        expect(rows[0]?.title).not.toBe(rows[1]?.title);
    });
});

describe('redactPlexSessions', () => {
    const sessions = (rows: Record<string, unknown>[]) => ({ MediaContainer: { Metadata: rows } });

    it('replaces User.title, a viewer username, alongside the IP it already redacted', () => {
        const body = sessions([
            { ratingKey: '1', User: { id: '7', title: 'realname99' }, Player: { remotePublicAddress: '81.4.2.10' } }
        ]);
        const [row] = (redactPlexSessions(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        const user = row?.User as Record<string, unknown>;
        expect(user.title).not.toBe('realname99');
        expect((row?.Player as Record<string, unknown>).remotePublicAddress).not.toBe('81.4.2.10');
    });

    it('replaces User.thumb, which can embed an account identifier in a Plex avatar URL', () => {
        const body = sessions([{ ratingKey: '1', User: { id: '7', thumb: 'https://plex.tv/users/abc123/avatar' } }]);
        const [row] = (redactPlexSessions(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        expect((row?.User as Record<string, unknown>).thumb).not.toBe('https://plex.tv/users/abc123/avatar');
    });

    it('leaves User.id untouched: the adapter resolves the current session by matching on it', () => {
        const body = sessions([{ ratingKey: '1', User: { id: '7', title: 'realname99' } }]);
        const [row] = (redactPlexSessions(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        expect((row?.User as Record<string, unknown>).id).toBe('7');
    });

    it('still redacts a row with only a Player, no User, as before', () => {
        const body = sessions([{ ratingKey: '1', Player: { remotePublicAddress: '81.4.2.10' } }]);
        const [row] = (redactPlexSessions(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        expect((row?.Player as Record<string, unknown>).remotePublicAddress).not.toBe('81.4.2.10');
    });

    /**
     * I1: a session is a "currently watching" record, the same class of thing
     * `anonymisePlexHistory` treats a history/onDeck row as, but
     * `redactPlexSessions` scrubbed only `User`/`Player.remotePublicAddress`,
     * leaving the row's own title, file path and cast, plus the device's
     * name and stable id, to pass straight through untouched.
     */
    it('scrubs the row itself: title, grandparentTitle and summary', () => {
        const body = sessions([{ ratingKey: '1', title: 'Real Episode', grandparentTitle: 'Real Show', summary: 'A real plot.' }]);
        const [row] = (redactPlexSessions(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        expect(row?.title).not.toBe('Real Episode');
        expect(row?.grandparentTitle).not.toBe('Real Show');
        expect(row?.summary).not.toBe('A real plot.');
    });

    it('scrubs Media[].Part[].file on a session row', () => {
        const realPath = '/tv/Real Show/Season 01/Real Show - S01E01.mkv';
        const body = sessions([{ ratingKey: '1', Media: [{ Part: [{ file: realPath, size: 123 }] }] }]);
        const [row] = (redactPlexSessions(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        const media = row?.Media as { Part: { file?: unknown; size?: unknown }[] }[];
        expect(media[0]?.Part[0]?.file).not.toBe(realPath);
        expect(media[0]?.Part[0]?.size).toBe(123);
    });

    it('scrubs Role cast names on a session row', () => {
        const body = sessions([{ ratingKey: '1', Role: [{ tag: 'Real Actor Name' }] }]);
        const [row] = (redactPlexSessions(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        expect((row?.Role as Record<string, unknown>[])[0]?.tag).not.toBe('Real Actor Name');
    });

    it("scrubs Player.title, typically the viewer's device name", () => {
        const body = sessions([{ ratingKey: '1', Player: { title: "Firstname's iPhone" } }]);
        const [row] = (redactPlexSessions(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        expect((row?.Player as Record<string, unknown>).title).not.toBe("Firstname's iPhone");
    });

    it('scrubs Player.machineIdentifier, a stable device id', () => {
        const body = sessions([{ ratingKey: '1', Player: { machineIdentifier: 'abc-real-device-uuid' } }]);
        const [row] = (redactPlexSessions(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        expect((row?.Player as Record<string, unknown>).machineIdentifier).not.toBe('abc-real-device-uuid');
    });
});

/**
 * The tester's live `/accounts` returned 103 accounts, 102 with `name: ''`.
 * `replaceIfString` checks `typeof value === 'string'`, not truthiness, so an
 * empty string is still replaced: an implementation that checked `a.name ?`
 * instead would leave every one of those 102 blank and call it anonymised.
 */
describe('an anonymiser handling a blank name (regression for the /accounts edge case)', () => {
    it('replaces an empty string the same as any other string value', () => {
        expect(replaceIfString('', 'Account 1')).toBe('Account 1');
    });
});

/**
 * The tester's live `/accounts` carried three rows with real plex.tv account
 * ids next to names that `anonymisePlexAccounts` already replaced: `name`
 * was never the whole problem. `User.id` (sessions) and `accountID` (history)
 * are deliberately left as-is by `redactPlexSessions`/`anonymisePlexHistory`
 * because the adapter's tests join on them, but the *values* backing that
 * join don't have to be the tester's real ids: a stable mapping keeps every
 * join working while a random per-occurrence one would break it. See G2.
 */
describe('createAccountIdMapper', () => {
    it('keeps the owner at id 1: PlexAdapter#listUsers matches on it exactly', () => {
        const mapId = createAccountIdMapper();
        expect(mapId(1)).toBe(1);
    });

    it('maps a real id to something other than itself', () => {
        const mapId = createAccountIdMapper();
        expect(mapId(78901234)).not.toBe(78901234);
    });

    it('maps the same real id to the same synthetic id on repeated calls', () => {
        const mapId = createAccountIdMapper();
        const first = mapId(78901234);
        expect(mapId(78901234)).toBe(first);
        expect(mapId(78901234)).toBe(first);
    });

    it('maps two different real ids to two different synthetic ids', () => {
        const mapId = createAccountIdMapper();
        expect(mapId(78901234)).not.toBe(mapId(55555555));
    });

    /**
     * N1: the counter started at 1001 and incremented once per distinct
     * non-owner id, so the nth distinct non-owner id survived unchanged
     * whenever its real value was exactly 1000 + n. Reproduced with the
     * tester's own example: a first id (any value) claims synthetic 1001,
     * then a second real id of exactly 1002 collided with its own synthetic.
     */
    it('never produces a synthetic id equal to the real id it was given', () => {
        const mapId = createAccountIdMapper();
        mapId(4000); // 1st distinct non-owner id
        const second = mapId(1002); // 2nd distinct non-owner id; old code: 1000+2 = 1002
        expect(second).not.toBe(1002);
    });

    it('maps every real (positive) id to a negative synthetic id, which can never collide with one', () => {
        const mapId = createAccountIdMapper();
        expect(mapId(4000)).toBeLessThan(0);
        expect(mapId(1002)).toBeLessThan(0);
        expect(mapId(999999999)).toBeLessThan(0);
    });
});

describe('anonymisePlexAccounts', () => {
    const accounts = (rows: Record<string, unknown>[]) => ({ MediaContainer: { Account: rows } });

    it('replaces a real account id with the mapped synthetic one', () => {
        const mapId = createAccountIdMapper();
        const body = accounts([{ id: 78901234, name: 'A Real Name' }]);
        const [row] = (anonymisePlexAccounts(body, mapId) as { MediaContainer: { Account: Record<string, unknown>[] } })
            .MediaContainer.Account;
        expect(row?.id).toBe(mapId(78901234));
        expect(row?.id).not.toBe(78901234);
    });

    it('still replaces name, as before', () => {
        const mapId = createAccountIdMapper();
        const body = accounts([{ id: 2, name: 'Guest' }]);
        const [row] = (anonymisePlexAccounts(body, mapId) as { MediaContainer: { Account: Record<string, unknown>[] } })
            .MediaContainer.Account;
        expect(row?.name).not.toBe('Guest');
    });

    it('leaves the owner row (id 1) mapped to itself', () => {
        const mapId = createAccountIdMapper();
        const body = accounts([{ id: 1, name: 'Bartus' }]);
        const [row] = (anonymisePlexAccounts(body, mapId) as { MediaContainer: { Account: Record<string, unknown>[] } })
            .MediaContainer.Account;
        expect(row?.id).toBe(1);
    });

    // N4: a stricter `typeof a.id === 'number'` check than `mappedId` (which
    // also accepts a numeric string) meant a string-valued id survived here
    // unmapped, while User.id/accountID elsewhere already handled either shape.
    it('maps a string-valued id the same as a numeric one', () => {
        const mapId = createAccountIdMapper();
        const body = accounts([{ id: '78901234', name: 'A Real Name' }]);
        const [row] = (anonymisePlexAccounts(body, mapId) as { MediaContainer: { Account: Record<string, unknown>[] } })
            .MediaContainer.Account;
        expect(row?.id).not.toBe('78901234');
        expect(row?.id).toBe(String(mapId(78901234)));
    });

    /**
     * C2: `key`/`thumb` carried real plex.tv identities the mapper/name scrub
     * never touched: `key` re-embeds the exact real id `id` above just
     * remapped, and `thumb` is a stable `plex.tv/users/<uuid>/avatar` URL,
     * for this account and every other shared user on the server.
     */
    it('blanks key, which re-embeds the real account id as /accounts/<id>', () => {
        const mapId = createAccountIdMapper();
        const body = accounts([{ id: 78901234, name: 'A Real Name', key: '/accounts/78901234' }]);
        const [row] = (anonymisePlexAccounts(body, mapId) as { MediaContainer: { Account: Record<string, unknown>[] } })
            .MediaContainer.Account;
        expect(row?.key).not.toBe('/accounts/78901234');
    });

    it('blanks thumb, a stable plex.tv account avatar URL', () => {
        const mapId = createAccountIdMapper();
        const body = accounts([{ id: 2, name: 'Guest', thumb: 'https://plex.tv/users/abc123-uuid/avatar?c=1700000000' }]);
        const [row] = (anonymisePlexAccounts(body, mapId) as { MediaContainer: { Account: Record<string, unknown>[] } })
            .MediaContainer.Account;
        expect(row?.thumb).not.toBe('https://plex.tv/users/abc123-uuid/avatar?c=1700000000');
    });
});

describe('redactPlexSessions with an id mapper', () => {
    const sessions = (rows: Record<string, unknown>[]) => ({ MediaContainer: { Metadata: rows } });

    it('replaces User.id with the mapped synthetic id when a mapper is given', () => {
        const mapId = createAccountIdMapper();
        const body = sessions([{ ratingKey: '1', User: { id: '78901234', title: 'realname99' } }]);
        const [row] = (redactPlexSessions(body, mapId) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        expect((row?.User as Record<string, unknown>).id).toBe(String(mapId(78901234)));
    });

    it('leaves User.id untouched when no mapper is given, as before', () => {
        const body = sessions([{ ratingKey: '1', User: { id: '7', title: 'realname99' } }]);
        const [row] = (redactPlexSessions(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        expect((row?.User as Record<string, unknown>).id).toBe('7');
    });
});

describe('anonymisePlexHistory with an id mapper', () => {
    const history = (rows: Record<string, unknown>[]) => ({ MediaContainer: { Metadata: rows } });

    it('replaces accountID with the mapped synthetic id when a mapper is given', () => {
        const mapId = createAccountIdMapper();
        const body = history([{ ratingKey: '1', title: 'A Film', accountID: 78901234 }]);
        const [row] = (anonymisePlexHistory(body, mapId) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        expect(row?.accountID).toBe(mapId(78901234));
    });

    it('leaves accountID untouched when no mapper is given, as before', () => {
        const body = history([{ ratingKey: '1', title: 'A Film', accountID: 7 }]);
        const [row] = (anonymisePlexHistory(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        expect(row?.accountID).toBe(7);
    });
});

/**
 * `/identity` has no anonymiser at all before this fix: the server's real
 * 40-hex `machineIdentifier` was written verbatim, and the fixture gate
 * (`test/fixtures.test.ts`) refuses to commit it as a "long opaque value
 * that is not an id-named field". `PlexAdapter#getVersion` reads only
 * `version` from this endpoint.
 */
describe('anonymisePlexIdentity', () => {
    it('does not let the real machineIdentifier survive', () => {
        const body = { MediaContainer: { size: 0, claimed: true, machineIdentifier: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2', version: '1.43.3.10896' } };
        const out = anonymisePlexIdentity(body) as { MediaContainer: Record<string, unknown> };
        expect(out.MediaContainer.machineIdentifier).not.toBe('a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2');
    });

    it('leaves version untouched: the only field the adapter reads', () => {
        const body = { MediaContainer: { machineIdentifier: 'x', version: '1.43.3.10896' } };
        const out = anonymisePlexIdentity(body) as { MediaContainer: Record<string, unknown> };
        expect(out.MediaContainer.version).toBe('1.43.3.10896');
    });

    it('is a no-op on a body with no MediaContainer', () => {
        expect(anonymisePlexIdentity({})).toEqual({});
    });
});

/**
 * `/library/sections` names the tester's libraries by design (real names and
 * types are published, per the top-of-file design decision), but `uuid` (a
 * stable per-library identifier `#sections` never reads) and
 * `Location[].path` (the tester's real mount layout: his directory scheme
 * and 21 distinct release-group suffixes, surfaced through the section
 * roots) are not media data.
 */
describe('anonymisePlexSections', () => {
    const sections = (rows: Record<string, unknown>[]) => ({ MediaContainer: { Directory: rows } });

    it('blanks uuid on a section row', () => {
        const body = sections([{ key: '1', type: 'movie', uuid: 'a1b2c3d4-real-library-uuid' }]);
        const [row] = (anonymisePlexSections(body) as { MediaContainer: { Directory: Record<string, unknown>[] } })
            .MediaContainer.Directory;
        expect(row?.uuid).not.toBe('a1b2c3d4-real-library-uuid');
    });

    it('synthesises Location[].path while preserving the array shape', () => {
        const body = sections([{ key: '1', type: 'movie', Location: [{ id: 1, path: '/mnt/user/media/Movies' }] }]);
        const [row] = (anonymisePlexSections(body) as { MediaContainer: { Directory: Record<string, unknown>[] } })
            .MediaContainer.Directory;
        const locations = row?.Location as Record<string, unknown>[];
        expect(locations).toHaveLength(1);
        expect(locations[0]?.path).not.toBe('/mnt/user/media/Movies');
        expect(locations[0]?.id).toBe(1);
    });

    it('leaves key and type untouched: #sections filters and joins on them', () => {
        const body = sections([{ key: '1', type: 'movie' }]);
        const [row] = (anonymisePlexSections(body) as { MediaContainer: { Directory: Record<string, unknown>[] } })
            .MediaContainer.Directory;
        expect(row?.key).toBe('1');
        expect(row?.type).toBe('movie');
    });

    it('is a no-op on a body with no Directory array', () => {
        const body = { MediaContainer: { size: 0 } };
        expect(anonymisePlexSections(body)).toEqual(body);
    });
});

/**
 * `search`, `section-all` and `metadata-detail` rows keep title/summary/
 * studio real, by design: a library listing, not a watch record.
 * `sourceTitle` (verified on the tester's server as his own Plex
 * `friendlyName`, not a media title) and `librarySectionUUID` (a stable
 * per-library identifier) are not, on the row *and* on the container itself,
 * since `section-all`/`metadata-detail` both send `librarySectionUUID` at
 * `MediaContainer` level, not only per-row.
 */
describe('redactPlexLibraryListing', () => {
    const search = (rows: Record<string, unknown>[]) => ({ MediaContainer: { Metadata: rows } });

    it('blanks sourceTitle, the server friendly name, not a media title', () => {
        const body = search([{ ratingKey: '1', title: 'A Film', sourceTitle: "Bartus's Plex Server" }]);
        const [row] = (redactPlexLibraryListing(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        expect(row?.sourceTitle).not.toBe("Bartus's Plex Server");
    });

    it('blanks librarySectionUUID on a row', () => {
        const body = search([{ ratingKey: '1', librarySectionUUID: 'a1b2c3d4-real-library-uuid' }]);
        const [row] = (redactPlexLibraryListing(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        expect(row?.librarySectionUUID).not.toBe('a1b2c3d4-real-library-uuid');
    });

    // section-all/metadata-detail send librarySectionUUID on the
    // MediaContainer itself, not only per-row: a plain container spread
    // (the shape every other anonymiser here uses) lets it ride through
    // unchanged. The row-only `search` helper above cannot exercise this: its
    // container only ever holds Metadata, so both copies have to be built by
    // hand here.
    it('blanks librarySectionUUID on the container itself, not only per-row', () => {
        const body = {
            MediaContainer: {
                librarySectionUUID: 'a1b2c3d4-real-library-uuid',
                Metadata: [{ ratingKey: '1', librarySectionUUID: 'a1b2c3d4-real-library-uuid' }]
            }
        };
        const result = redactPlexLibraryListing(body) as {
            MediaContainer: { librarySectionUUID: unknown; Metadata: Record<string, unknown>[] };
        };
        expect(result.MediaContainer.librarySectionUUID).not.toBe('a1b2c3d4-real-library-uuid');
        expect(result.MediaContainer.Metadata[0]?.librarySectionUUID).not.toBe('a1b2c3d4-real-library-uuid');
    });

    it('leaves title untouched: search/section-all/metadata-detail are library listings, real by design', () => {
        const body = search([{ ratingKey: '1', title: 'A Film' }]);
        const [row] = (redactPlexLibraryListing(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        expect(row?.title).toBe('A Film');
    });

    it('is a no-op on a body with no Metadata array', () => {
        const body = { MediaContainer: { version: '1.32.0' } };
        expect(redactPlexLibraryListing(body)).toEqual(body);
    });
});

/**
 * `search`, `section-all` and `metadata-detail` are library listings, so
 * their title/summary/studio stay real by design, but `Media[].Part[].file`
 * is a real on-disk path, not media data: the tester's directory scheme and
 * release-group naming. `getMediaDetails` (src/services/plex.ts) only fences
 * the string and reads `.size` separately, so present is not the same as
 * real: a synthetic path of the same shape contracts that mapping
 * identically.
 */
describe('synthesisePlexFilePaths', () => {
    const listing = (rows: Record<string, unknown>[]) => ({ MediaContainer: { Metadata: rows } });

    it('does not let a real file path survive, though the row title itself stays real by design', () => {
        const realPath = '/mnt/user/media/Movies/Real Movie Title (2016)/Real Movie Title (2016) [RLSGRP].mkv';
        const body = listing([{ ratingKey: '1', title: 'Real Movie Title', year: 2016, Media: [{ Part: [{ file: realPath, size: 123 }] }] }]);
        const [row] = (synthesisePlexFilePaths(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        const file = ((row?.Media as Record<string, unknown>[])[0]?.Part as Record<string, unknown>[])[0]?.file;
        expect(file).not.toBe(realPath);
        expect(file).not.toContain('RLSGRP');
        expect(file).not.toContain('/mnt/user/media');
    });

    it('keeps size untouched: getMediaDetails reads it too', () => {
        const body = listing([{ ratingKey: '1', Media: [{ Part: [{ file: '/real/path.mkv', size: 987654321 }] }] }]);
        const [row] = (synthesisePlexFilePaths(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        const part = ((row?.Media as Record<string, unknown>[])[0]?.Part as Record<string, unknown>[])[0];
        expect(part?.size).toBe(987654321);
    });

    it('keeps a realistic path shape: getMediaDetails only fences the string, never parses it', () => {
        const body = listing([{ ratingKey: '1', Media: [{ Part: [{ file: '/real/path.mkv', size: 1 }] }] }]);
        const [row] = (synthesisePlexFilePaths(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        const part = ((row?.Media as Record<string, unknown>[])[0]?.Part as Record<string, unknown>[])[0];
        expect(part?.file).toMatch(/^\/library\/movies\/.+\/.+\.mkv$/);
    });

    it('leaves the row title field itself untouched: search/section-all are library listings, real by design', () => {
        const body = listing([{ ratingKey: '1', title: 'Real Movie Title', Media: [{ Part: [{ file: '/x.mkv' }] }] }]);
        const [row] = (synthesisePlexFilePaths(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        expect(row?.title).toBe('Real Movie Title');
    });

    it('gives different rows different synthetic paths, not one placeholder repeated', () => {
        const body = listing([
            { ratingKey: '1', Media: [{ Part: [{ file: '/a.mkv' }] }] },
            { ratingKey: '2', Media: [{ Part: [{ file: '/b.mkv' }] }] }
        ]);
        const rows = (synthesisePlexFilePaths(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        const fileOf = (row: Record<string, unknown>) => ((row.Media as Record<string, unknown>[])[0]?.Part as Record<string, unknown>[])[0]?.file;
        expect(fileOf(rows[0]!)).not.toBe(fileOf(rows[1]!));
    });

    it('leaves a row with no Media untouched, preserving shape', () => {
        const body = listing([{ ratingKey: '1', type: 'show' }]);
        const [row] = (synthesisePlexFilePaths(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        expect('Media' in (row as object)).toBe(false);
    });

    it('is a no-op on a body with no Metadata array', () => {
        const body = { MediaContainer: { version: '1.32.0' } };
        expect(synthesisePlexFilePaths(body)).toEqual(body);
    });

    /**
     * An episode capture needs a path that looks like where an episode
     * actually lives. The movie shape would contract `readEpisodeMetadata`
     * against a layout Plex never produces for TV, and the season and episode
     * numbers are the part that mapping reads.
     */
    it('gives an episode row a season-and-episode path rather than the movie shape', () => {
        const body = listing([
            {
                ratingKey: '1',
                type: 'episode',
                parentIndex: 2,
                index: 7,
                Media: [{ Part: [{ file: '/mnt/user/tv/Real Show/Season 02/Real Show - S02E07 [RLSGRP].mkv' }] }]
            }
        ]);
        const [row] = (synthesisePlexFilePaths(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        const part = ((row?.Media as Record<string, unknown>[])[0]?.Part as Record<string, unknown>[])[0];

        expect(part?.file).toMatch(/^\/library\/tv\/.+\/Season 02\/.+ - S02E07\.mkv$/);
    });

    it('does not leak the real episode filename, release group and all', () => {
        const realPath = '/mnt/user/tv/Real Show/Season 02/Real Show - S02E07 [RLSGRP].mkv';
        const body = listing([
            { ratingKey: '1', type: 'episode', parentIndex: 2, index: 7, Media: [{ Part: [{ file: realPath }] }] }
        ]);
        const serialised = JSON.stringify(synthesisePlexFilePaths(body));

        expect(serialised).not.toContain('RLSGRP');
        expect(serialised).not.toContain('/mnt/user');
        expect(serialised).not.toContain('Real Show');
    });

    /**
     * One show's episodes have to share a show directory. Keying the
     * placeholder on the row index gave a single show an episode per
     * directory, so a detector comparing the filename's show against the
     * row's own `grandparentTitle` (published real) would read a mismatch
     * per row in a fixture holding none.
     */
    it('puts two episodes of one show under the same show directory', () => {
        const body = listing([
            { ratingKey: '1', type: 'episode', grandparentRatingKey: '90', parentIndex: 1, index: 1, Media: [{ Part: [{ file: '/a.mkv' }] }] },
            { ratingKey: '2', type: 'episode', grandparentRatingKey: '90', parentIndex: 1, index: 2, Media: [{ Part: [{ file: '/b.mkv' }] }] }
        ]);
        const rows = (synthesisePlexFilePaths(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        const showDirOf = (row: Record<string, unknown>) =>
            String(((row.Media as Record<string, unknown>[])[0]?.Part as Record<string, unknown>[])[0]?.file).split('/')[3];

        expect(showDirOf(rows[0]!)).toBe(showDirOf(rows[1]!));
    });

    it('still separates episodes of two different shows', () => {
        const body = listing([
            { ratingKey: '1', type: 'episode', grandparentRatingKey: '90', parentIndex: 1, index: 1, Media: [{ Part: [{ file: '/a.mkv' }] }] },
            { ratingKey: '2', type: 'episode', grandparentRatingKey: '91', parentIndex: 1, index: 1, Media: [{ Part: [{ file: '/b.mkv' }] }] }
        ]);
        const rows = (synthesisePlexFilePaths(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        const showDirOf = (row: Record<string, unknown>) =>
            String(((row.Media as Record<string, unknown>[])[0]?.Part as Record<string, unknown>[])[0]?.file).split('/')[3];

        expect(showDirOf(rows[0]!)).not.toBe(showDirOf(rows[1]!));
    });

    /**
     * A row carrying no `grandparentRatingKey` still needs a directory of its
     * own, and Plex rating keys are small integers, so a keyless row falling
     * back to its row index lands on another show's key as soon as the two
     * numbers meet, putting two unrelated shows in one directory. That is the
     * same self-contradiction the other way round.
     */
    it('does not let an episode with no grandparentRatingKey collide with a rating key of the same number', () => {
        const body = listing([
            { ratingKey: '1', type: 'episode', grandparentRatingKey: '1', parentIndex: 1, index: 1, Media: [{ Part: [{ file: '/a.mkv' }] }] },
            { ratingKey: '2', type: 'episode', parentIndex: 1, index: 1, Media: [{ Part: [{ file: '/b.mkv' }] }] }
        ]);
        const rows = (synthesisePlexFilePaths(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        const showDirOf = (row: Record<string, unknown>) =>
            String(((row.Media as Record<string, unknown>[])[0]?.Part as Record<string, unknown>[])[0]?.file).split('/')[3];

        expect(showDirOf(rows[0]!)).not.toBe(showDirOf(rows[1]!));
    });

    /** The movie half must not move: three endpoints already capture through
     *  this function, and changing their output would rewrite committed
     *  fixtures for a reason unrelated to the service. */
    it('leaves a movie row on the movie shape', () => {
        const body = listing([{ ratingKey: '1', type: 'movie', year: 2016, Media: [{ Part: [{ file: '/real/path.mkv' }] }] }]);
        const [row] = (synthesisePlexFilePaths(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        const part = ((row?.Media as Record<string, unknown>[])[0]?.Part as Record<string, unknown>[])[0];

        expect(part?.file).toBe('/library/movies/Fixture title 1 (2016)/Fixture title 1 (2016).mkv');
    });
});

/**
 * A session's `Writer`/`Director`/`Producer`/`Role` entries already have
 * `tag` (the person's name) scrubbed by `anonymiseNested`, but `tagKey` (the
 * plex.tv person id) and `filter` (which embeds it again) survived and
 * resolve straight back to the real person. Scrubbing the name while leaving
 * the id that identifies them is worse than useless.
 */
describe('redactPlexSessions scrubs person tagKey and filter', () => {
    const sessions = (rows: Record<string, unknown>[]) => ({ MediaContainer: { Metadata: rows } });

    it('blanks tagKey and filter on a Writer entry, alongside the already-scrubbed tag', () => {
        const body = sessions([
            { ratingKey: '1', Writer: [{ tag: 'Real Writer Name', tagKey: '5d776b8e96b655001fe14e82', filter: 'writer=5d776b8e96b655001fe14e82' }] }
        ]);
        const [row] = (redactPlexSessions(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        const writer = (row?.Writer as Record<string, unknown>[])[0];
        expect(writer?.tag).not.toBe('Real Writer Name');
        expect(writer?.tagKey).not.toBe('5d776b8e96b655001fe14e82');
        expect(writer?.filter).not.toBe('writer=5d776b8e96b655001fe14e82');
    });

    it('blanks tagKey and filter on Director, Producer and Role entries the same way', () => {
        const body = sessions([
            {
                ratingKey: '1',
                Director: [{ tag: 'A', tagKey: 'realdirid', filter: 'director=realdirid' }],
                Producer: [{ tag: 'B', tagKey: 'realprodid', filter: 'producer=realprodid' }],
                Role: [{ tag: 'C', tagKey: 'realroleid', filter: 'actor=realroleid' }]
            }
        ]);
        const [row] = (redactPlexSessions(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        expect((row?.Director as Record<string, unknown>[])[0]?.tagKey).not.toBe('realdirid');
        expect((row?.Producer as Record<string, unknown>[])[0]?.tagKey).not.toBe('realprodid');
        expect((row?.Role as Record<string, unknown>[])[0]?.tagKey).not.toBe('realroleid');
    });
});

/**
 * `CommonSenseMedia[].oneLiner` is a unique sentence describing the item:
 * on a sessions row whose title/summary/tagline are already synthetic, this
 * was the one thing still naming what was actually being watched.
 */
describe('redactPlexSessions scrubs CommonSenseMedia oneLiner', () => {
    const sessions = (rows: Record<string, unknown>[]) => ({ MediaContainer: { Metadata: rows } });

    it('blanks oneLiner', () => {
        const body = sessions([
            { ratingKey: '1', CommonSenseMedia: [{ oneLiner: 'A very specific sentence about this exact film.' }] }
        ]);
        const [row] = (redactPlexSessions(body) as { MediaContainer: { Metadata: Record<string, unknown>[] } })
            .MediaContainer.Metadata;
        const csm = (row?.CommonSenseMedia as Record<string, unknown>[])[0];
        expect(csm?.oneLiner).not.toBe('A very specific sentence about this exact film.');
    });
});

describe('one mapper shared across accounts, sessions and history: the join the tester flagged', () => {
    it('maps the same real account id to the same synthetic id in all three fixtures', () => {
        const mapId = createAccountIdMapper();
        const REAL = 78901234;

        const accountsOut = anonymisePlexAccounts({ MediaContainer: { Account: [{ id: REAL, name: 'Real' }] } }, mapId) as {
            MediaContainer: { Account: Record<string, unknown>[] };
        };
        const sessionsOut = redactPlexSessions(
            { MediaContainer: { Metadata: [{ ratingKey: '1', User: { id: REAL, title: 'realname99' } }] } },
            mapId
        ) as { MediaContainer: { Metadata: Record<string, unknown>[] } };
        const historyOut = anonymisePlexHistory(
            { MediaContainer: { Metadata: [{ ratingKey: '1', title: 'A Film', accountID: REAL }] } },
            mapId
        ) as { MediaContainer: { Metadata: Record<string, unknown>[] } };

        const fromAccounts = accountsOut.MediaContainer.Account[0]?.id;
        const fromSessions = (sessionsOut.MediaContainer.Metadata[0]?.User as Record<string, unknown>).id;
        const fromHistory = historyOut.MediaContainer.Metadata[0]?.accountID;

        expect(String(fromAccounts)).toBe(String(fromSessions));
        expect(String(fromAccounts)).toBe(String(fromHistory));
        expect(String(fromAccounts)).not.toBe(String(REAL));
    });
});

describe('anonymiseArrHealth', () => {
    it('replaces the message, which can name an indexer, and keeps the service vocabulary', () => {
        const wikiUrl = 'https://wiki.servarr.com/sonarr/system#indexers-are-unavailable-due-to-failures';
        const row = { source: 'IndexerStatusCheck', type: 'warning', message: 'Indexers unavailable due to failures: Some Site', wikiUrl };
        expect(anonymiseArrHealth([row, { ...row, message: 'Other' }])).toEqual([
            { ...row, message: 'Health message 1', wikiUrl: 'https://wiki.servarr.com/sonarr/system#health-message-1' },
            { ...row, message: 'Health message 2', wikiUrl: 'https://wiki.servarr.com/sonarr/system#health-message-2' }
        ]);
    });

    it('replaces a wiki anchor the service made out of the message, digits dropped', () => {
        const row = { message: 'Indexer Some Site 4K (Prowlarr) failed', wikiUrl: 'https://wiki.servarr.com/lidarr/system#indexer-some-site-k-prowlarr-failed' };
        expect(anonymiseArrHealth([row])).toEqual([
            { message: 'Health message 1', wikiUrl: 'https://wiki.servarr.com/lidarr/system#health-message-1' }
        ]);
    });
});
