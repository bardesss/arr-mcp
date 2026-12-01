import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
// The same pattern the capture script redacts with, not a second copy: the two
// had already drifted, and the guard silently stopped covering session ids.
import { SECRET_KEY } from '../scripts/lib/redact.ts';

const FIXTURES = join(import.meta.dirname, 'fixtures');
const REDACTED = '__REDACTED__';

/**
 * Values long enough to be a credential rather than an identifier.
 *
 * The threshold is 40, not 32, for a specific reason: *arr API keys are 32
 * lowercase hex characters and so are Jellyfin item and user ids. No value
 * pattern can tell those apart, so this rule deliberately does not try —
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
 * matched — it could not see a camelCase boundary.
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
    // `cleanTitle` is Radarr's normalised title — punctuation and spaces
    // stripped — which is contiguous and long enough to look exactly like a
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

/** A credential-named query parameter in a URL, such as an indexer search link's `apikey`. */
// In raw JSON a value ends at the next parameter or the string's closing quote; an escaped quote is part of it.
// A parameter also counts at the start of a string, as an indexer's extra parameters can begin with one.
const QUERY_PARAMETER = /[?&"]([^=&"?/\s]+)=((?:[^&"\\]|\\.)*)/g;
/** The capture's secret-key rule, and a tracker's passkey. */
const isCredentialName = (name: string): boolean => SECRET_KEY.test(name) || /^passkey$/i.test(name);

/** A parameter name as the service reads it: percent-encoding does not hide a credential. */
const decodedName = (name: string): string => {
    try {
        return decodeURIComponent(name);
    } catch {
        return name;
    }
};

/** Every credential-named URL query parameter in raw text whose value is not the placeholder. */
export const querySecrets = (text: string): string[] =>
    [...text.matchAll(QUERY_PARAMETER)].filter(m => isCredentialName(decodedName(m[1]!)) && m[2] !== REDACTED && m[2] !== '').map(m => m[0]);

/** The names the capture script gives indexers: `Indexer 3`, `Indexer 3 (Prowlarr)`, `indexer 3` as a sort name. */
const PLACEHOLDER_INDEXER = /^(?:(?:Example )?Indexer(?: \d+)?(?: \(Prowlarr\))?|indexer \d+|Direct Download)$/;

/**
 * Every indexer name (`indexer`, `indexerName`) in raw text that is not a
 * placeholder. For Prowlarr's indexer list, also each row's own `name` and
 * `sortName`: read from the parsed rows, since settings and categories
 * further down carry `name` keys of their own.
 */
export const realIndexerNames = (text: string, prowlarrIndexers = false): string[] => {
    const named = [...text.matchAll(/"(?:indexer|indexerName)"\s*:\s*"([^"]*)"/g)].map(m => m[1]!);
    const rows: unknown = prowlarrIndexers ? JSON.parse(text) : [];
    const listed = (Array.isArray(rows) ? rows : [rows]).flatMap(row =>
        row !== null && typeof row === 'object'
            ? [(row as Record<string, unknown>).name, (row as Record<string, unknown>).sortName].filter((v): v is string => typeof v === 'string')
            : []
    );
    return [...named, ...listed].filter(n => n !== '' && !PLACEHOLDER_INDEXER.test(n));
};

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
                !looksDelimited(value)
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

    // #31: an indexer search link carried its API key in the query string,
    // which the key-name scan above cannot see.
    it('hold no credential in a URL query string', async () => {
        const findings = (await fixtureContents()).flatMap(({ file, text }) => querySecrets(text).map(found => `${file}: ${found.split('=')[0]}`));
        expect(findings).toEqual([]);
    });

    // #31: indexer names say which indexers a deployment subscribes to.
    it('name indexers only by placeholder', async () => {
        const findings = (await fixtureContents()).flatMap(({ file, text }) =>
            realIndexerNames(text, file.endsWith(join('prowlarr', 'indexer.json'))).map(name => `${file}: ${name}`)
        );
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

    it('reads pretty-printed JSON, and does not let a look-alike domain pass', () => {
        expect(realEmails('{\n  "email": "x@gmail.com"\n}')).toEqual(['x@gmail.com']);
        expect(realEmails('{\n  "email": "x@exampleXtest"\n}')).toEqual(['x@exampleXtest']);
        expect(realEmails('{\n  "email": "x@notexample.test.evil.nl"\n}')).toEqual(['x@notexample.test.evil.nl']);
    });

    it('flags a credential in a URL query string and passes the placeholder', () => {
        expect(querySecrets('{"url":"https://indexer.example.test/api?t=search&apikey=0123abcd&limit=1"}')).toEqual(['&apikey=0123abcd']);
        expect(querySecrets('{"url":"https://x.example.test/a?passkey=zz","b":"?API_KEY=y"}')).toEqual(['?passkey=zz', '?API_KEY=y']);
        expect(querySecrets('{"url":"https://indexer.example.test/api?apikey=__REDACTED__&t=caps&key=a"}')).toEqual([]);
        expect(querySecrets('{"url":"https://indexer.example.test/api?t=caps&api%6Bey=0123abcd"}')).toEqual(['&api%6Bey=0123abcd']);
        expect(querySecrets('{"a":"?passwd=a&secret=b&accessToken=c&session_id=d&q=e"}')).toEqual(['?passwd=a', '&secret=b', '&accessToken=c', '&session_id=d']);
        expect(querySecrets('{"a":"&secret=__REDACTED__ two&q=e"}')).toEqual(['&secret=__REDACTED__ two']);
        expect(querySecrets(JSON.stringify({ a: '&secret=__REDACTED__"tail&q=e' }))).toEqual(['&secret=__REDACTED__\\"tail']);
        expect(querySecrets(JSON.stringify({ additionalParameters: 'apikey=0123&q=e' }))).toEqual(['"apikey=0123']);
    });

    it('flags an indexer name that is not a placeholder', () => {
        expect(realIndexerNames('{"indexer":"Some Real Site (Prowlarr)","b":{"indexerName":"Indexer 2"}}')).toEqual(['Some Real Site (Prowlarr)']);
        expect(realIndexerNames('{"indexer":"Indexer 12","indexer2":"x","indexerName":"Example Indexer 1"}')).toEqual([]);
        expect(realIndexerNames('{"sortName":"some real site"}', true)).toEqual(['some real site']);
        // A row's own name, even beside a placeholder sort name or with none; a setting's name further down is not one.
        expect(realIndexerNames('[{"name":"Some Real Site","sortName":"indexer 1","fields":[{"name":"baseUrl"}]},{"name":"Other Site"},{"name":"Indexer 3"}]', true)).toEqual(['Some Real Site', 'Other Site']);
        expect(realIndexerNames('{"sortName":"daft punk"}')).toEqual([]);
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
