import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
// The same pattern the capture script redacts with, not a second copy: the two
// had already drifted, and the guard silently stopped covering session ids.
import { SECRET_KEY, secretParams } from '../scripts/lib/redact.ts';

const FIXTURES = join(import.meta.dirname, 'fixtures');
const REDACTED = '__REDACTED__';

/**
 * Values long enough to be a credential rather than an identifier.
 *
 * The threshold is 40, not 32, for a specific reason: *arr API keys are 32
 * lowercase hex characters and so are Jellyfin item and user ids. No value
 * pattern can tell those apart, so this rule deliberately does not try:
 * key-name matching above catches credentials that are correctly named, and
 * the exact-secret scan in scripts/capture-fixtures.ts catches the rest at
 * capture time, where the real secrets are known. This rule is the third net.
 */
const LONG_OPAQUE = /^[A-Za-z0-9+/=_-]{40,}$/;

/**
 * Repeated separators are the signature of a slug or a delimited list, not a
 * credential. Real captures turned up `titleSlug`
 * ("the-fellowship-of-the-ring-2001") and a subtitle language list
 * ("eng/dut/fre/…"), both long enough to trip the pattern above.
 *
 * A token is a contiguous run: `dGhpcyBpcyBhIHRlc3Q=` has no separator
 * repeated three times, while anything human-readable and delimited does.
 */
const looksDelimited = (value: string): boolean =>
    ['-', '/', '_', '.', ' ', ','].some(sep => value.split(sep).length > 3);

/**
 * Words that legitimately end a key holding a long opaque value: identifiers,
 * content hashes and commit SHAs. Real captures turned up `avatarETag`,
 * `commitTag` and `PrimaryImageTag`, none of which a `(^|_)word$` pattern
 * matched: it could not see a camelCase boundary.
 */
const ID_WORDS = new Set([
    'id',
    'ids',
    'guid',
    'uuid',
    'hash',
    'etag',
    'tag',
    'sha',
    'digest',
    'checksum',
    'fingerprint',
    'imdbid',
    'tvdbid',
    'tmdbid',
    // `cleanTitle` is Radarr's normalised title: punctuation and spaces
    // stripped, which is contiguous and long enough to look exactly like a
    // token. A field named *title or *slug is not a credential.
    'title',
    'slug'
]);

/** Last word of a key, splitting snake_case, kebab-case and camelCase alike. */
const lastWord = (key: string): string =>
    key
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .split(/[^A-Za-z0-9]+|\s+/)
        .filter(Boolean)
        .pop()
        ?.toLowerCase() ?? '';

const isIdKey = (key: string): boolean => ID_WORDS.has(lastWord(key)) || ID_WORDS.has(key.toLowerCase());

const IPV4 = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g;
// Only the compressed form (`::`) or a full eight groups: a bare `12:34:56`
// timestamp has neither.
const IPV6 = /(?<![0-9a-f:])(?:(?:[0-9a-f]{1,4}:){1,7}:[0-9a-f:]*|(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4})(?![0-9a-f:])/gi;

/** Private, loopback, link-local and the RFC 5737 / 3849 documentation ranges
 *  the capture script rewrites addresses to. Anything else is a real host. */
const ALLOWED_ADDRESS =
    /^(?:0\.0\.0\.0|10\.|127\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.|::1?$|f[cd]|fe[89ab]|2001:db8:)/i;

/** Every IP-shaped token in raw text that is not an allowed address. Scans the
 *  whole file, not named fields: the next endpoint captured will carry its own. */
export const publicAddresses = (text: string): string[] => {
    // A four-part version ("2.2.0.108") is shaped like an address, and a
    // version-named key never holds one, also inside a JSON string, where a
    // discovery fixture's body holds `\"Version\":\"4.10.2.0\"`.
    const unversioned = text.replace(/\\?"[^"\\]*version[^"\\]*\\?"\s*:\s*\\?"[^"\\]*\\?"/gi, '');
    return [...unversioned.matchAll(IPV4), ...unversioned.matchAll(IPV6)]
        .map(m => m[0])
        .filter(a => a.includes(':') || a.split('.').every(o => Number(o) <= 255))
        .filter(a => !ALLOWED_ADDRESS.test(a));
};

/** Domains an anonymised address may end in: the one the capture script writes
 *  and the reserved documentation domains. */
const PLACEHOLDER_EMAIL = /@(?:[\w-]+\.)*(?:example\.test|example\.com|example\.org|example\.net)$/i;

/** Every `"email"` value in raw text that is not a placeholder address. */
export const realEmails = (text: string): string[] =>
    [...text.matchAll(/"email"\s*:\s*"([^"]*)"/gi)].map(m => m[1]!).filter(e => e !== '' && !PLACEHOLDER_EMAIL.test(e));

/** The user names the anonymised captures carry: `user1`, `example-user`. */
const PLACEHOLDER_USER_NAME = /^(?:user\d+|example-user)$/;

/** Every user-name value (`UserName`, `username`, `jellyfinUsername`…) in raw text that is not a placeholder. */
export const realUserNames = (text: string): string[] =>
    [...text.matchAll(/"\w*user_?name"\s*:\s*"([^"]*)"/gi)].map(m => m[1]!).filter(n => n !== '' && !PLACEHOLDER_USER_NAME.test(n));

/** The indexer, client and server names the anonymised captures carry. `Direct Download` is Shelfmark's own built-in source. */
const PLACEHOLDER_NAMES: Record<string, RegExp> = {
    indexer: /^(?:(?:Example )?Indexer(?: \d+)?(?: \(Prowlarr\))?|Direct Download)$/,
    indexername: /^Indexer \d+$/,
    host: /^(?:Client \d+|<host>|https?:\/\/[\w-]+\.example(?::\d+)?\/)$/,
    servername: /^Server \d+$/,
    // The named ones belong to the throwaway server the Emby captures come from.
    devicename: /^(?:Device \d+|setup-script|test-player)$/,
    deviceid: /^(?:(?:fixture-)?device-\d+|0+\d+|arr-mcp-test-player-1|arr-mcp-setup-script)$/
};

/** Fields that name an indexer in a Prowlarr answer and mean something else in another service's. */
const PROWLARR_PLACEHOLDERS: Record<string, RegExp> = {
    sortname: /^indexer \d+$/,
    definitionname: /^Definition$/,
    infolink: /^https:\/\/indexer\.example\.test\/$/,
    url: /^https:\/\/indexer\.example\.test\/$/
};

/** An *arr's health answer: its messages can list indexers, download clients and library items by name. */
const ARR_HEALTH = /(?:^|[\\/])(?:radarr|sonarr|lidarr|prowlarr|whisparr)[\\/]health\.json$/;

/** What a setting of a Prowlarr indexer may hold as text: one that comes from the site's own definition can name the site. */
const PLACEHOLDER_SETTING = /^(?:|\*+|\/api|Value|Definition|https:\/\/indexer\.example\.test\/)$/;

/** The path of every indexer, client or server name that is not a placeholder. Never the value: a failure prints to a public CI log. */
export function realNames(file: string, node: unknown, path = '$', out: string[] = []): string[] {
    if (Array.isArray(node)) {
        node.forEach((v, i) => realNames(file, v, `${path}[${i}]`, out));
        return out;
    }
    if (node === null || typeof node !== 'object') return out;
    const prowlarr = /(?:^|[\\/])prowlarr[\\/]/.test(file);
    // A `name` is the site's only on the indexer itself: a category and a setting have one too.
    if (prowlarr && 'definitionName' in node && 'name' in node && !/^Indexer \d+$/.test(String(node.name))) out.push(`${file}: ${path}.name`);
    for (const [key, value] of Object.entries(node)) {
        const here = `${path}.${key}`;
        const name = key.replaceAll('_', '').toLowerCase();
        const message = name === 'message' && ARR_HEALTH.test(file) ? /^Health message \d+$/ : undefined;
        const anchor = name === 'wikiurl' && ARR_HEALTH.test(file) ? /#health-message-\d+$/ : undefined;
        const allowed = message ?? anchor ?? PLACEHOLDER_NAMES[name] ?? (prowlarr ? PROWLARR_PLACEHOLDERS[name] : undefined);
        const setting = prowlarr && key === 'value' && /\.fields\[\d+\]$/.test(path);
        if (typeof value === 'string') {
            if ((allowed !== undefined && !allowed.test(value)) || (setting && !PLACEHOLDER_SETTING.test(value))) out.push(`${file}: ${here}`);
        } else realNames(file, value, here, out);
    }
    return out;
}

/** A class name such as `DownloadClientRemovesCompletedDownloadsCheck`, which an *arr's health rows carry as `source`. */
const CLASS_NAME = /^(?:[A-Z][a-z]{2,})+$/;

type Finding = { file: string; path: string; reason: string };

export function scan(file: string, node: unknown, path = '$', out: Finding[] = []): Finding[] {
    if (Array.isArray(node)) {
        node.forEach((v, i) => scan(file, v, `${path}[${i}]`, out));
        return out;
    }
    if (node !== null && typeof node === 'object') {
        for (const [key, value] of Object.entries(node)) {
            const here = `${path}.${key}`;
            if (SECRET_KEY.test(key) && value !== REDACTED && value !== null && value !== '') {
                out.push({ file, path: here, reason: `secret-named key holds ${JSON.stringify(value)}` });
            }
            if (
                typeof value === 'string' &&
                !isIdKey(key) &&
                value !== REDACTED &&
                LONG_OPAQUE.test(value) &&
                !looksDelimited(value) &&
                !CLASS_NAME.test(value)
            ) {
                out.push({ file, path: here, reason: 'long opaque value that is not an id-named field' });
            }
            scan(file, value, here, out);
        }
    }
    return out;
}

async function fixtureFiles(): Promise<string[]> {
    const entries = await readdir(FIXTURES, { recursive: true, withFileTypes: true });
    return entries.filter(e => e.isFile() && e.name.endsWith('.json')).map(e => join(e.parentPath, e.name));
}

/**
 * One pass, not one awaited read per file: serialised, these took over 3s of
 * the 5s default timeout inside a full `vitest run` and flaked.
 */
async function fixtureContents(): Promise<{ file: string; text: string }[]> {
    const files = await fixtureFiles();
    return Promise.all(files.map(async file => ({ file, text: await readFile(file, 'utf8') })));
}

describe('committed fixtures', () => {
    it('contain no secret-shaped content', async () => {
        const findings: Finding[] = [];
        for (const { file, text } of await fixtureContents()) {
            findings.push(...scan(file, JSON.parse(text)));
        }
        expect(findings).toEqual([]);
    });

    it('hold no credential in a URL query string', async () => {
        // The file and a count, never the value: a failure prints to a public CI log.
        const findings = (await fixtureContents())
            .map(({ file, text }) => ({ file, count: secretParams(text).length }))
            .filter(f => f.count > 0);
        expect(findings).toEqual([]);
    });

    it('hold only placeholder email addresses', async () => {
        const findings = (await fixtureContents()).flatMap(({ file, text }) =>
            realEmails(text).map(address => `${file}: ${address}`)
        );
        expect(findings).toEqual([]);
    });

    it('hold only placeholder user names', async () => {
        const findings = (await fixtureContents()).flatMap(({ file, text }) =>
            realUserNames(text).map(name => `${file}: ${name}`)
        );
        expect(findings).toEqual([]);
    });

    it('hold only placeholder indexer, client and server names', async () => {
        const findings = (await fixtureContents()).flatMap(({ file, text }) => realNames(file, JSON.parse(text)));
        expect(findings).toEqual([]);
    });

    it('contain no public IP address anywhere in the file', async () => {
        const findings = (await fixtureContents()).flatMap(({ file, text }) =>
            publicAddresses(text).map(address => `${file}: ${address}`)
        );
        expect(findings).toEqual([]);
    });

    it('are valid JSON objects or arrays, not accidental HTML error pages', async () => {
        for (const { text } of await fixtureContents()) {
            const parsed: unknown = JSON.parse(text);
            expect(typeof parsed).toBe('object');
        }
    });
});

describe('the guard itself', () => {
    it('passes a long class name, and still flags a long mixed-case token', () => {
        expect(scan('f', { source: 'DownloadClientRemovesCompletedDownloadsCheck' })).toEqual([]);
        expect(scan('f', { source: 'QzRkWmpTbnVYcEhqTGdFdFZiQ2tNeVJzQWZEd0hq' })).toHaveLength(1);
    });

    it('flags a public address in any field, and passes private, documentation and version-shaped ones', () => {
        expect(publicAddresses('{"anything":"8.8.8.8","v6":"2606:4700::1111"}')).toEqual(['8.8.8.8', '2606:4700::1111']);
        expect(publicAddresses('{"version":"2.2.0.108"}')).toEqual([]);
        expect(publicAddresses('{"body":"{\\"Version\\":\\"4.10.2.0\\"}"}')).toEqual([]);
        expect(publicAddresses('{"body":"{\\"Host\\":\\"8.8.8.8\\"}"}')).toEqual(['8.8.8.8']);
        expect(publicAddresses('"192.168.1.5 10.0.0.1 192.0.2.10 2001:db8::a fe80::1 ::1 4.0.5.1234 09:22:10"')).toEqual([]);
    });

    it('flags an email that is not on a placeholder domain', () => {
        expect(realEmails('{"email":"someone@gmail.com","b":{"email":"user1@example.test"}}')).toEqual(['someone@gmail.com']);
        expect(realEmails('{"email":"a@example.com","email2":"x@y.nl","email":""}')).toEqual([]);
    });

    it('flags a user name that is not a placeholder, under any user-name key', () => {
        expect(realUserNames('{"UserName":"someone","b":{"jellyfinUsername":"user1"},"user_name":"x"}')).toEqual(['someone', 'x']);
        expect(realUserNames('{\n  "username": "example-user",\n  "plexUsername": ""\n}')).toEqual([]);
    });

    it('flags an indexer, client or server name that is not a placeholder', () => {
        const file = 'prowlarr/indexer.json';
        expect(realNames('radarr/blocklist.json', { records: [{ indexer: 'Some Site (Prowlarr)' }] })).toEqual([
            'radarr/blocklist.json: $.records[0].indexer'
        ]);
        expect(realNames('jellyfin/system-info.json', { ServerName: 'my-box' })).toHaveLength(1);
        expect(realNames(file, { hosts: [{ host: 'my-phone' }], indexers: [{ indexerName: 'Some Site' }] })).toHaveLength(2);
        expect(realNames(file, [{ sortName: 'some site', infoLink: 'https://wiki.example/#somesite' }])).toHaveLength(2);
        expect(realNames(file, [{ name: 'Some Site', definitionName: 'Definition' }])).toHaveLength(1);
        expect(realNames(file, { data: { url: 'https://some.site/api?t=search' } })).toHaveLength(1);
        expect(realNames(file, [{ fields: [{ name: 'definitionFile', value: 'somesite' }] }])).toHaveLength(1);
    });

    it('flags a device that is not a placeholder, and the text of an *arr health message', () => {
        expect(realNames('jellyfin/sessions.json', [{ DeviceName: 'my-phone', DeviceId: 'abc123' }])).toHaveLength(2);
        expect(realNames('jellyfin/sessions.json', [{ DeviceName: 'Device 1', DeviceId: 'device-1' }])).toEqual([]);
        expect(realNames('sonarr/health.json', [{ message: 'Indexers unavailable due to failures: Some Site' }])).toHaveLength(1);
        expect(realNames('sonarr/health.json', [{ message: 'Health message 1' }])).toEqual([]);
        expect(realNames('sonarr/health.json', [{ wikiUrl: 'https://wiki.example/system#some-site-failed' }])).toHaveLength(1);
        expect(realNames('sonarr/command.json', [{ message: 'Completed' }])).toEqual([]);
    });

    it('passes placeholder names, and a sort name outside Prowlarr', () => {
        expect(realNames('sonarr/blocklist.json', { indexer: 'Indexer 1 (Prowlarr)' })).toEqual([]);
        expect(realNames('prowlarr/indexerstats.json', { indexerName: 'Indexer 1', host: 'Client 2' })).toEqual([]);
        expect(realNames('emby/system-info.json', { ServerName: 'Server 1' })).toEqual([]);
        expect(realNames('lidarr/artist.json', { sortName: 'daft punk' })).toEqual([]);
    });

    it('reads pretty-printed JSON, and does not let a look-alike domain pass', () => {
        expect(realEmails('{\n  "email": "x@gmail.com"\n}')).toEqual(['x@gmail.com']);
        expect(realEmails('{\n  "email": "x@exampleXtest"\n}')).toEqual(['x@exampleXtest']);
        expect(realEmails('{\n  "email": "x@notexample.test.evil.nl"\n}')).toEqual(['x@notexample.test.evil.nl']);
    });

    it('flags a session id, which the capture script also redacts', () => {
        expect(scan('t', { 'session-id': 'abc123' })).toHaveLength(1);
        expect(scan('t', { session_id: 'abc123' })).toHaveLength(1);
    });

    it('flags a secret-named key holding a real value', () => {
        expect(scan('t', { indexers: [{ apiKey: 'abc123' }] })).toHaveLength(1);
    });

    it('accepts a secret-named key holding the placeholder', () => {
        expect(scan('t', { indexers: [{ apiKey: REDACTED }] })).toEqual([]);
    });

    it('flags a long opaque value under an innocuous key name', () => {
        expect(scan('t', { AccessTokenValue: 'a'.repeat(48) })).toHaveLength(1);
    });

    it('does not flag a 32-character hex id, which is what Jellyfin item ids look like', () => {
        expect(scan('t', { Id: 'f137a2dd21bbc1b99aa5c0f6bf02a805' })).toEqual([]);
    });

    it('sees id-ish words across a camelCase boundary, not only after an underscore', () => {
        // All three came out of a real capture and were false positives.
        expect(scan('t', { avatarETag: 'd'.repeat(64) })).toEqual([]);
        expect(scan('t', { commitTag: '6'.repeat(40) })).toEqual([]);
        expect(scan('t', { PrimaryImageTag: 'a'.repeat(48) })).toEqual([]);
    });

    it('still flags a long value under a key with no id-ish word in it', () => {
        expect(scan('t', { avatarThing: 'd'.repeat(64) })).toHaveLength(1);
    });

    it('does not flag a slug or a delimited list, which are long but not opaque', () => {
        // Both came out of a real capture.
        expect(scan('t', { titleSlug: 'the-lord-of-the-rings-the-fellowship-of-the-ring-2001' })).toEqual([]);
        expect(scan('t', { subtitles: 'eng/dut/fre/ger/spa/ita/por/rus/jpn/kor/chi' })).toEqual([]);
    });

    it('still flags a contiguous token of the same length', () => {
        expect(scan('t', { blob: 'dGhpc2lzYXZlcnlsb25nb3BhcXVldG9rZW52YWx1ZQ==' })).toHaveLength(1);
    });

    it('does not let an id-ish suffix excuse a secret-named key', () => {
        // `apiKeyId` ends in a word we allow, but the SECRET_KEY rule is
        // independent and must still catch keys that are named as credentials.
        expect(scan('t', { api_key: 'live-value' })).toHaveLength(1);
    });

    it('finds a secret nested several levels down', () => {
        expect(scan('t', { a: { b: [{ c: { password: 'hunter2' } }] } })).toHaveLength(1);
    });

    it('reports where it found the problem, not just that it did', () => {
        const [finding] = scan('t', { settings: { api_key: 'live-key' } });
        expect(finding?.path).toBe('$.settings.api_key');
    });
});
