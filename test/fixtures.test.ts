import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
// The same patterns the capture script redacts with, not second copies: the
// two had already drifted, and the guard silently stopped covering session ids.
import {
    IPV6_CORE_SOURCE,
    IPV6_FULL_END,
    IPV6_LOOKBEHIND,
    isCredentialName,
    QUERY_PARAM_LEAD,
    safeDecodePercentOnce
} from '../scripts/lib/identityCapture.ts';
import { SECRET_KEY } from '../scripts/lib/redact.ts';
import {
    findDenylistedTitles,
    loadExternalTitleDenylist,
    parseTitleDenylist,
    TITLE_DENYLIST_ENV
} from '../scripts/lib/titleDenylist.ts';

const REPO_ROOT = join(import.meta.dirname, '..');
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

// Allow a sentence-ending period after the fourth octet, while rejecting
// five-part runs (`1.2.3.4.5`) and dotted filenames (`v1.2.3.4.zip`).
const IPV4 = /(?<!\d|\d\.)(?:\d{1,3}\.){3}\d{1,3}(?![A-Za-z0-9]|\.[A-Za-z0-9])/g;
// Exact RFC 4291 IPv6 grammar shared with `scripts/lib/identityCapture.ts`, with optional `:port`.
const IPV6 = new RegExp(`${IPV6_LOOKBEHIND}(?:${IPV6_CORE_SOURCE})(?::\\d+)?${IPV6_FULL_END}`, 'gi');

/** Private, loopback, link-local and the RFC 5737 documentation IPv4 ranges
 *  the capture script rewrites addresses to. Anything else is a real host. */
const ALLOWED_IPV4 =
    /^(?:0\.0\.0\.0|10\.|127\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.)/;

const FULL_VERSION_VALUE = /^\d+(?:\.\d+){1,3}$/;
const JSON_STRING_LITERAL = /"(?:\\.|[^"\\])*"/g;

type ParsedLeaf = { key?: string; value: string };

const bumpCount = (counts: Map<string, number>, value: string): void => {
    counts.set(value, (counts.get(value) ?? 0) + 1);
};

/**
 * Emits any JSON string literal inside `rawJson` whose decoded value occurred
 * more often in the raw JSON text than in the parsed value tree (for instance,
 * shadowed by a duplicate object key, even when another key like `version`
 * holds the same value), recursing into nested JSON if that shadowed value is
 * itself JSON.
 */
function collectShadowedJsonStrings(rawJson: string, out: ParsedLeaf[], parsedCounts: Map<string, number>): void {
    const rawCounts = new Map<string, number>();
    for (const match of rawJson.matchAll(JSON_STRING_LITERAL)) {
        try {
            const decoded: unknown = JSON.parse(match[0]);
            if (typeof decoded === 'string') bumpCount(rawCounts, decoded);
        } catch {
            // Malformed literal; ignore.
        }
    }
    for (const [decoded, rawCount] of rawCounts) {
        const parsedCount = parsedCounts.get(decoded) ?? 0;
        if (rawCount > parsedCount) {
            parsedLeaves(decoded, undefined, out);
        }
    }
}

/**
 * Walks parsed JSON values (recursing into nested JSON-encoded objects, arrays
 * and quoted string literals, and recovering strings shadowed by duplicate
 * keys) so JSON Unicode escapes and duplicate keys cannot hide separators,
 * names or IP literals.
 */
function parsedLeaves(
    node: unknown,
    key?: string,
    out: ParsedLeaf[] = [],
    counts?: Map<string, number>
): ParsedLeaf[] {
    if (typeof node === 'string') {
        if (counts !== undefined) bumpCount(counts, node);
        const trimmed = node.trim();
        if (trimmed.startsWith('{') || trimmed.startsWith('[') || (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
            try {
                const nested: unknown = JSON.parse(node);
                if (typeof nested === 'string' || (nested !== null && typeof nested === 'object')) {
                    const nestedCounts = new Map<string, number>();
                    parsedLeaves(nested, key, out, nestedCounts);
                    collectShadowedJsonStrings(node, out, nestedCounts);
                    return out;
                }
            } catch {
                // Not valid nested JSON; fall through and inspect the string itself.
            }
        }
        out.push(key === undefined ? { value: node } : { key, value: node });
        return out;
    }
    if (Array.isArray(node)) {
        for (const item of node) parsedLeaves(item, key, out, counts);
        return out;
    }
    if (node !== null && typeof node === 'object') {
        for (const [k, value] of Object.entries(node)) {
            if (counts !== undefined) bumpCount(counts, k);
            out.push({ value: k });
            parsedLeaves(value, k, out, counts);
        }
    }
    return out;
}

function leavesOf(text: string): ParsedLeaf[] {
    try {
        const out: ParsedLeaf[] = [];
        const rootCounts = new Map<string, number>();
        parsedLeaves(JSON.parse(text), undefined, out, rootCounts);
        collectShadowedJsonStrings(text, out, rootCounts);
        return out;
    } catch {
        return [{ value: text }];
    }
}

function stripTrailingPort(candidate: string): string {
    if (isIP(candidate) === 6) return candidate;
    const match = /:(\d+)$/.exec(candidate);
    if (match === null) return candidate;
    const withoutPort = candidate.slice(0, -match[0].length);
    return isIP(withoutPort) === 6 ? withoutPort : candidate;
}

function expandIpv6(addr: string): number[] | undefined {
    if (isIP(addr) !== 6) return undefined;
    const dotted = addr.toLowerCase().replace(/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/, (_, a, b, c, d) => {
        const hi = (Number(a) << 8) | Number(b);
        const lo = (Number(c) << 8) | Number(d);
        return `${hi.toString(16)}:${lo.toString(16)}`;
    });
    const halves = dotted.split('::');
    if (halves.length > 2) return undefined;
    const left = halves[0] === '' ? [] : halves[0]!.split(':');
    const right = halves.length === 2 && halves[1] !== '' ? halves[1]!.split(':') : [];
    const fill = 8 - left.length - right.length;
    if (halves.length === 1 ? fill !== 0 : fill < 0) return undefined;
    const groups = [...left, ...Array<string>(fill).fill('0'), ...right].map(g => Number.parseInt(g, 16));
    return groups.length === 8 && groups.every(n => Number.isInteger(n) && n >= 0 && n <= 0xffff) ? groups : undefined;
}

function isAllowedIpv6(addr: string): boolean {
    const g = expandIpv6(addr);
    if (g === undefined) return false;
    const zeroPrefix = (count: number): boolean => g.slice(0, count).every(v => v === 0);
    // Unspecified (::) and loopback (::1).
    if (zeroPrefix(7) && (g[7] === 0 || g[7] === 1)) return true;
    // Unique-local (fc00::/7), link-local (fe80::/10) and RFC 3849 documentation prefix (2001:db8::/32);
    // any dotted IPv4 tail must itself be an allowed IPv4 address.
    if ((g[0]! & 0xfe00) === 0xfc00 || (g[0]! & 0xffc0) === 0xfe80 || (g[0] === 0x2001 && g[1] === 0x0db8)) {
        if (!addr.includes('.')) return true;
        const tail = `${g[6]! >> 8}.${g[6]! & 0xff}.${g[7]! >> 8}.${g[7]! & 0xff}`;
        return ALLOWED_IPV4.test(tail);
    }
    // IPv4-mapped (::ffff:0:0/96) and IPv4-translated (::ffff:0:0:0/96): judge by the embedded IPv4,
    // whether written in dotted-quad or hexadecimal form.
    if ((zeroPrefix(5) && g[5] === 0xffff) || (zeroPrefix(4) && g[4] === 0xffff && g[5] === 0)) {
        const mapped = `${g[6]! >> 8}.${g[6]! & 0xff}.${g[7]! >> 8}.${g[7]! & 0xff}`;
        return ALLOWED_IPV4.test(mapped);
    }
    return false;
}

/**
 * Every IP-shaped token in parsed JSON strings (or raw text if unparseable)
 * that is not an allowed address. Exempts only complete version numbers under
 * keys whose last word is `version`.
 */
export const publicAddresses = (text: string): string[] => {
    const v4Public: string[] = [];
    const v6Public: string[] = [];
    for (const { key, value } of leavesOf(text)) {
        if (key !== undefined && lastWord(key) === 'version' && FULL_VERSION_VALUE.test(value.trim())) continue;
        const v6Matches: { addr: string; start: number; end: number }[] = [];
        for (const m of value.matchAll(IPV6)) {
            const addr = stripTrailingPort(m[0]);
            if (isIP(addr) !== 6) continue;
            v6Matches.push({ addr, start: m.index, end: m.index + m[0].length });
        }
        let cursor = 0;
        for (const m of value.matchAll(IPV4)) {
            const start = m.index;
            const end = start + m[0].length;
            while (cursor < v6Matches.length && v6Matches[cursor]!.end <= start) cursor++;
            const overlapsV6 = cursor < v6Matches.length && v6Matches[cursor]!.start <= start && end <= v6Matches[cursor]!.end;
            if (overlapsV6) continue;
            if (m[0].split('.').every(o => Number(o) <= 255) && !ALLOWED_IPV4.test(m[0])) v4Public.push(m[0]);
        }
        for (const { addr } of v6Matches) {
            if (!isAllowedIpv6(addr)) v6Public.push(addr);
        }
    }
    return [...v4Public, ...v6Public];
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

/** A credential-named query parameter in a parsed string, such as an indexer search link's `apikey`. */
// Uses a lookahead for the value so a non-credential parameter cannot consume a
// nested `?` or second URL in the same string.
const QUERY_PARAMETER = new RegExp(`${QUERY_PARAM_LEAD}([^=&?;/#\\s('"]+)=(?=([^&;#]*))`, 'gi');

/** A parameter name as the service reads it: repeated percent-encoding does not hide a credential. */
const decodedName = (name: string): string => {
    let current = name;
    for (let i = 0; i < 3; i++) {
        const next = safeDecodePercentOnce(current);
        if (next === current) break;
        current = next;
    }
    return current;
};

/** Raw, HTML-entity-normalised and iteratively percent-decoded forms of a leaf string. */
function queryVariants(value: string): string[] {
    const out = [value];
    const htmlNormalized = value.replace(/&amp;/gi, '&');
    if (htmlNormalized !== value) out.push(htmlNormalized);
    let current = htmlNormalized;
    for (let i = 0; i < 3; i++) {
        const next = safeDecodePercentOnce(current);
        if (next === current) break;
        out.push(next);
        current = next;
    }
    return out;
}

/** Every credential-named URL query parameter in parsed JSON strings whose value is not the placeholder. */
export const querySecrets = (text: string): string[] =>
    leavesOf(text).flatMap(({ value }) => {
        const seen = new Set<string>();
        const found: string[] = [];
        for (const variant of queryVariants(value)) {
            for (const m of variant.matchAll(QUERY_PARAMETER)) {
                const lead = m[1]!;
                const rawName = m[2]!;
                let paramValue = m[3]!;
                if (lead === '(') {
                    const closeIdx = paramValue.indexOf(')');
                    if (closeIdx !== -1) paramValue = paramValue.slice(0, closeIdx);
                }
                const normalizedName = decodedName(rawName);
                if (!isCredentialName(normalizedName) || paramValue === REDACTED || paramValue === '') continue;
                const dedupeKey = `${normalizedName.toLowerCase()}=${paramValue}`;
                if (seen.has(dedupeKey)) continue;
                seen.add(dedupeKey);
                found.push(`${m[0]}${paramValue}`);
            }
        }
        return found;
    });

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

async function allFixtureFiles(): Promise<string[]> {
    const entries = await readdir(FIXTURES, { recursive: true, withFileTypes: true });
    return entries.filter(e => e.isFile() && !e.name.startsWith('.')).map(e => join(e.parentPath, e.name));
}

async function allFixtureContents(): Promise<{ file: string; text: string }[]> {
    const files = await allFixtureFiles();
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

    // #37: optional fork-only guard against a private library title denylist stored
    // outside the repository. Passes in CI only when the environment variable is unset;
    // a defined-but-empty value or empty file fails closed.
    it('contain no title from the external denylist when configured', async () => {
        const rawPath = process.env[TITLE_DENYLIST_ENV];
        if (rawPath === undefined) return;
        const entries = await loadExternalTitleDenylist(rawPath, REPO_ROOT);
        const findings = (await allFixtureContents()).flatMap(({ file, text }) =>
            findDenylistedTitles(text, entries).map(match => `${relative(REPO_ROOT, file)}: denylist line ${match.lineNumber}`)
        );
        expect(findings).toEqual([]);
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

    it('flags an IPv4 address followed by a sentence-ending period while rejecting five-part runs and filenames', () => {
        expect(publicAddresses('{"msg":"Failed to connect to 198.18.0.1."}')).toEqual(['198.18.0.1']);
        expect(publicAddresses('{"msg":"Failed to connect to 198.18.0.2. Retrying."}')).toEqual(['198.18.0.2']);
        expect(publicAddresses('{"msg":"OID 1.2.3.4.5, v1.2.3.4.zip and 192.0.2.10."}')).toEqual([]);
    });

    it('flags hexadecimal, dotted, escaped and port-suffixed IPv6 public addresses without false positives on :: identifiers', () => {
        expect(publicAddresses('{"a":"::ffff:c612:0001","b":"::ffff:c612:1"}')).toEqual(['::ffff:c612:0001', '::ffff:c612:1']);
        expect(publicAddresses('{"a":"0:0:0:0:0:ffff:c612:0001","b":"::ffff:0:c612:0001"}')).toEqual([
            '0:0:0:0:0:ffff:c612:0001',
            '::ffff:0:c612:0001'
        ]);
        expect(publicAddresses('{"a":"0:0:0:0:0:ffff:c612:0001:563","b":"2001:2:1:2:3:4:5:6:563"}')).toEqual([
            '0:0:0:0:0:ffff:c612:0001',
            '2001:2:1:2:3:4:5:6'
        ]);
        expect(publicAddresses('{"a":"::ffff:198.18.0.1.","b":"2001:db8::198.18.0.1"}')).toEqual([
            '::ffff:198.18.0.1',
            '2001:db8::198.18.0.1'
        ]);
        expect(publicAddresses('{"ip":"\\u003a\\u003affff\\u003ac612\\u003a0001","v4":"198\\u002e18.0.1"}')).toEqual([
            '198.18.0.1',
            '::ffff:c612:0001'
        ]);
        expect(publicAddresses('{"conversionNote":"[::ffff:c612:0001]","version":"198.18.0.1 is down"}')).toEqual([
            '198.18.0.1',
            '::ffff:c612:0001'
        ]);
        expect(publicAddresses('{"msg":"std::bad_alloc Foo::beef foo::1234"}')).toEqual([]);
        expect(publicAddresses('{"a":"::ffff:c0a8:0105","b":"::ffff:c000:020a","c":"::ffff:192.168.1.5","d":"0:0:0:0:0:0:0:1"}')).toEqual([]);
        // Prose colon, dotted-IPv4 tail with port, ULA/link-local dotted public IPv4 tail, and duplicate-key nested JSON.
        expect(publicAddresses('{"a":"Peer 2001:2::1: connection refused","b":"Peer ::ffff:c612:0001: refused"}')).toEqual([
            '2001:2::1',
            '::ffff:c612:0001'
        ]);
        expect(publicAddresses('{"a":"Peer 2001:2::198.18.0.1:563 failed","b":"Peer 2001:2::203.0.113.10:563 failed"}')).toEqual([
            '2001:2::198.18.0.1',
            '2001:2::203.0.113.10'
        ]);
        expect(publicAddresses('{"a":"fe80::198.18.0.1","b":"fd00::198.18.0.1"}')).toEqual([
            'fe80::198.18.0.1',
            'fd00::198.18.0.1'
        ]);
        expect(
            publicAddresses(
                JSON.stringify({
                    payload: '{"peer":"198.18.0.1","peer":""}'
                })
            )
        ).toEqual(['198.18.0.1']);
        // 5-digit port on compressed mapped IPv6, label-colon prefixes, tight `:word` colons, and shadowed value matching `version`.
        expect(
            publicAddresses(
                '{"a":"Peer ::ffff:c612:102:65535.","b":"host:2001:2::1","c":"Peer 2001:2::1:connection refused","d":"Peer ::ffff:c612:0001:denied"}'
            )
        ).toEqual(['::ffff:c612:102', '2001:2::1', '2001:2::1', '::ffff:c612:0001']);
        expect(publicAddresses('{"peer":"\\u003198.18.0.1","peer":"ok","version":"198.18.0.1"}')).toEqual(['198.18.0.1']);
        expect(publicAddresses('{"version":"198.18.0.1","other":"198.18.0.1","other":"safe"}')).toEqual(['198.18.0.1']);
        // 8-group and compressed IPv6 with `:port:word` and numeric suffixes > 65535 / >= 6 digits.
        expect(
            publicAddresses(
                '{"a":"socket=2001:2:0:1:0:2:0:3:563:bad","b":"Peer 2001:2::1:99999","c":"::ffff:c612:0001:99999","d":"2001:2:1:2:3:4:5:6:123456","e":"Peer 0:0:0::0:ffff:c612:1:563:bad","f":"Peer 2001:2::198.18.0.1:563:bad"}'
            )
        ).toEqual([
            '2001:2:0:1:0:2:0:3',
            '2001:2::1',
            '::ffff:c612:0001',
            '2001:2:1:2:3:4:5:6',
            '0:0:0::0:ffff:c612:1',
            '2001:2::198.18.0.1'
        ]);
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
        expect(querySecrets(JSON.stringify({ a: '&secret=__REDACTED__"tail&q=e' }))).toEqual(['&secret=__REDACTED__"tail']);
        expect(querySecrets(JSON.stringify({ additionalParameters: 'apikey=0123&q=e' }))).toEqual(['apikey=0123']);
    });

    it('flags a credential in a query string across Unicode escapes, HTML entities, nested URLs, percent-encoding and tracker tokens', () => {
        expect(querySecrets('{"url":"https://indexer.example.test/api?t=search\\u0026apikey=0123abcd"}')).toEqual(['&apikey=0123abcd']);
        expect(querySecrets('{"url":"https://indexer.example.test/api\\u003fpasskey=secret"}')).toEqual(['?passkey=secret']);
        expect(querySecrets('{"url":"https://indexer.example.test/api?api\\u006bey\\u003d0123abcd"}')).toEqual(['?apikey=0123abcd']);
        expect(querySecrets('{"body":"{\\"url\\":\\"https://indexer.example.test/api?t=1\\\\u0026apikey=0123abcd\\"}"}')).toEqual([
            '&apikey=0123abcd'
        ]);
        expect(querySecrets('{"body":"\\"https://indexer.example.test/api?\\\\u0061pikey=0123abcd\\""}')).toEqual(['?apikey=0123abcd']);
        expect(querySecrets('{"body":"{\\"url\\":\\"https://indexer.example.test/api?apikey=__REDACTED__\\"}"}')).toEqual([]);
        expect(querySecrets('{"a":"https://one.example.test/?q=ok https://two.example.test/?apikey=0123abcd"}')).toEqual(['?apikey=0123abcd']);
        expect(querySecrets('{"a":"url=https://indexer.example.test/api?apikey=0123abcd"}')).toEqual(['?apikey=0123abcd']);
        expect(querySecrets('{"a":"https://indexer.example.test/api?t=search&amp;apikey=0123abcd"}')).toEqual(['&amp;apikey=0123abcd']);
        expect(querySecrets('{"a":"https://indexer.example.test/api?t=1;apikey=0123abcd#access_token=tok1"}')).toEqual([
            ';apikey=0123abcd',
            '#access_token=tok1'
        ]);
        expect(
            querySecrets(
                JSON.stringify({
                    m: 'magnet:?xt=urn:btih:abc&tr=https%3A%2F%2Ftracker.example.test%2Fannounce%3Fpasskey%3DSECRET',
                    g: 'https://tracker.example.test/torrents.php?action=download&authkey=AK&torrent_pass=TP'
                })
            )
        ).toEqual(['?passkey=SECRET', '&authkey=AK', '&torrent_pass=TP']);
        // Stray `%` must not blind percent-decoding; duplicate-key nested JSON, parentheses and hyphenated keys are caught.
        expect(
            querySecrets(
                JSON.stringify({
                    a: 'Download 50% failed for magnet:?xt=urn:btih:abc&tr=https%3A%2F%2Ftracker.example.test%2Fannounce%3Fpasskey%3DSECRET123',
                    b: 'redirect=https%3A%2F%2Fexample.test%2Fa%3Fapi%6Bey%3Ddemo-value malformed%',
                    c: '(api-key=SECRET456)',
                    d: '{"url":"https://example.test/?apikey=demo-marker","url":""}',
                    e: '?api-key=__REDACTED__)secret-tail',
                    f: 'access-token=SECRET3&auth-token=SECRET4&nzb-key=SECRET5'
                })
            )
        ).toEqual([
            '?passkey=SECRET123',
            '?apikey=demo-value malformed%',
            '(api-key=SECRET456',
            '?apikey=demo-marker',
            '?api-key=__REDACTED__)secret-tail',
            'access-token=SECRET3',
            '&auth-token=SECRET4',
            '&nzb-key=SECRET5'
        ]);
        expect(querySecrets('{"a":"(api-key=__REDACTED__)","b":"Auth failed (api-key=__REDACTED__) on server"}')).toEqual([]);
        expect(querySecrets('{"url":"https://indexer.example.test/apikey=SECRET123"}')).toEqual(['/apikey=SECRET123']);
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

    it('flags denylisted titles across casing, slugs, mixed alnum, percent-encoding, sharp-s, soft hyphens, cleanTitle, Unicode escapes, dynamic keys and shadowed keys', () => {
        const entries = parseTitleDenylist(
            [
                '\uFEFF# comment line',
                '',
                'Sample Silver Horizon',
                "Sample Café's River",
                'Arc',
                'X2 Beta',
                'Ab3cd',
                'Sample Straße',
                'Arcadia',
                'Cobalt Horizon',
                'Vela',
                'Swift & Bold',
                'The Beacon of the Peaks',
                'Bakers Eleven',
                'Speed'
            ].join('\n')
        );
        expect(entries.map(e => e.lineNumber)).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);

        expect(
            findDenylistedTitles(
                JSON.stringify({
                    title: 'sample silver horizon',
                    titleSlug: 'sample-silver-horizon-2024',
                    sourceTitle: 'Sample.Silver.Horizon.S01E02.1080p.WEB-DL-GROUP',
                    cleanTitle: 'samplesilverhorizon',
                    nested: JSON.stringify({ note: 'Added "Sample Cafes River" to library' })
                }),
                entries
            )
        ).toEqual([{ lineNumber: 3 }, { lineNumber: 4 }]);

        // Mixed letter+digit tokens, percent-encoding (up to 4 passes), sharp-s (`ß` <-> `ss`), soft hyphen & ZWSP.
        expect(findDenylistedTitles('{"title":"X2 Beta"}', entries)).toEqual([{ lineNumber: 6 }]);
        expect(findDenylistedTitles('{"title":"Ab3cd"}', entries)).toEqual([{ lineNumber: 7 }]);
        expect(findDenylistedTitles('{"url":"https://example.test/Sample%20Silver%20Horizon"}', entries)).toEqual([{ lineNumber: 3 }]);
        expect(findDenylistedTitles('{"url":"https://example.test/Sample%2520Silver%2520Horizon"}', entries)).toEqual([{ lineNumber: 3 }]);
        expect(findDenylistedTitles('{"url":"https://example.test/Sample%252520Silver%252520Horizon"}', entries)).toEqual([{ lineNumber: 3 }]);
        expect(findDenylistedTitles('{"title":"SAMPLE STRASSE"}', entries)).toEqual([{ lineNumber: 8 }]);
        expect(findDenylistedTitles('{"title":"Sam\\u00adple Sil\\u200bver Horizon"}', entries)).toEqual([{ lineNumber: 3 }]);

        // JSON Unicode escape, shadowed duplicate-key values (preserving cleanTitle context), dynamic keys & slugs.
        expect(findDenylistedTitles('{"title":"Sample \\u0053ilver Horizon"}', entries)).toEqual([{ lineNumber: 3 }]);
        expect(findDenylistedTitles('{"title":"Sample Silver Horizon","title":"Title 1"}', entries)).toEqual([{ lineNumber: 3 }]);
        expect(findDenylistedTitles('{"cleanTitle":"arcadia2024","cleanTitle":"title1"}', entries)).toEqual([{ lineNumber: 9 }]);
        expect(findDenylistedTitles('{"Sample Silver Horizon":{"id":1}}', entries)).toEqual([{ lineNumber: 3 }]);
        expect(findDenylistedTitles('{"cobalt-horizon":1}', entries)).toEqual([{ lineNumber: 10 }]);
        expect(findDenylistedTitles('{"Speed (1994)":{"id":1}}', entries)).toEqual([{ lineNumber: 15 }]);
        expect(findDenylistedTitles('{"blob":"{\\"Vela (2021)\\":1}"}', entries)).toEqual([{ lineNumber: 11 }]);

        // Compact titles inside paths with spaces, glued years in free text (including 4-char titles like Vela),
        // leading-article-dropped forms, Arr stop-word cleanTitle, multi-pass HTML entities & percent-encoding, &/and, apostrophes, and .form payloads.
        expect(findDenylistedTitles('{"path":"/media/CobaltHorizon (2024).mkv"}', entries)).toEqual([{ lineNumber: 10 }]);
        expect(findDenylistedTitles('{"note":"Imported Arcadia2024 successfully"}', entries)).toEqual([{ lineNumber: 9 }]);
        expect(findDenylistedTitles('{"cleanTitle":"vela2021"}', entries)).toEqual([{ lineNumber: 11 }]);
        expect(findDenylistedTitles('{"path":"/media/Vela2021.mkv"}', entries)).toEqual([{ lineNumber: 11 }]);
        expect(findDenylistedTitles('{"vela2021":1}', entries)).toEqual([{ lineNumber: 11 }]);
        expect(findDenylistedTitles('{"cleanTitle":"thebeaconpeaks"}', entries)).toEqual([{ lineNumber: 13 }]);
        expect(findDenylistedTitles('{"title":"Beacon of the Peaks"}', entries)).toEqual([{ lineNumber: 13 }]);
        expect(findDenylistedTitles('{"slug":"beacon-of-the-peaks"}', entries)).toEqual([{ lineNumber: 13 }]);
        expect(findDenylistedTitles('{"cleanTitle":"beaconofthepeaks"}', entries)).toEqual([{ lineNumber: 13 }]);
        expect(findDenylistedTitles('{"sourceTitle":"Beacon.of.the.Peaks.2024.1080p"}', entries)).toEqual([{ lineNumber: 13 }]);
        expect(findDenylistedTitles('{"title":"Cobalt&#32;Horizon"}', entries)).toEqual([{ lineNumber: 10 }]);
        expect(findDenylistedTitles('{"title":"Swift &amp; Bold"}', entries)).toEqual([{ lineNumber: 12 }]);
        expect(findDenylistedTitles('{"title":"Swift &amp;amp; Bold"}', entries)).toEqual([{ lineNumber: 12 }]);
        expect(findDenylistedTitles('{"url":"https://example.test/Cobalt%2525252520Horizon"}', entries)).toEqual([{ lineNumber: 10 }]);
        expect(findDenylistedTitles('{"title":"Swift and Bold"}', entries)).toEqual([{ lineNumber: 12 }]);
        expect(findDenylistedTitles('{"slug":"swift-and-bold"}', entries)).toEqual([{ lineNumber: 12 }]);
        expect(findDenylistedTitles('{"title":"Baker\'s Eleven"}', entries)).toEqual([{ lineNumber: 14 }]);
        expect(findDenylistedTitles('payload=Cobalt+Horizon&event=PlaybackStop', entries)).toEqual([{ lineNumber: 10 }]);

        // Fixed schema keys (including single-word keys like `speed` in sabnzbd/queue.json,
        // Transmission kebab-case keys like `alt-speed-down`, and HTTP headers) are not flagged
        // by single-word titles, while dynamic year-tagged keys and values carrying those titles are caught.
        expect(
            findDenylistedTitles(
                '{"arc":"archive","search":"searching","speed":"0","alt-speed-down":50,"slots":[],"headers":{"content-type":"application/json"},"title":"Title 1"}',
                entries
            )
        ).toEqual([]);
        expect(findDenylistedTitles('{"speed-1994":1}', entries)).toEqual([{ lineNumber: 15 }]);
        expect(findDenylistedTitles('{"title":"Arc"}', entries)).toEqual([{ lineNumber: 5 }]);
        expect(findDenylistedTitles('{"title":"Speed"}', entries)).toEqual([{ lineNumber: 15 }]);
    });

    it('loads an external denylist file outside the repo and refuses in-repo paths (including ..name), symlinks into the repo, empty values, empty files, and missing files', async () => {
        const externalDir = await mkdtemp(join(tmpdir(), 'arr-mcp-denylist-'));
        const externalFile = join(externalDir, 'titles.txt');
        const emptyExternalFile = join(externalDir, 'empty.txt');
        const symlinkToRepo = join(externalDir, 'in-repo-link.txt');
        try {
            await writeFile(externalFile, '# Private titles\nSample Silver Horizon\n', 'utf8');
            await writeFile(emptyExternalFile, '# only comments\n\n', 'utf8');
            const entries = await loadExternalTitleDenylist(externalFile, REPO_ROOT);
            expect(entries).toHaveLength(1);
            expect(entries[0]?.lineNumber).toBe(2);

            await expect(loadExternalTitleDenylist('', REPO_ROOT)).rejects.toThrow(/empty/i);
            await expect(loadExternalTitleDenylist('   ', REPO_ROOT)).rejects.toThrow(/empty/i);
            await expect(loadExternalTitleDenylist(emptyExternalFile, REPO_ROOT)).rejects.toThrow(/no denylist entries/i);

            await expect(loadExternalTitleDenylist(join(REPO_ROOT, 'README.md'), REPO_ROOT)).rejects.toThrow(/outside the repository/i);
            await expect(loadExternalTitleDenylist(join(REPO_ROOT, '..titles.txt'), REPO_ROOT)).rejects.toThrow(/outside the repository/i);
            await expect(loadExternalTitleDenylist(join(REPO_ROOT, 'nonexistent-denylist.txt'), REPO_ROOT)).rejects.toThrow(/outside the repository/i);

            await symlink(join(REPO_ROOT, 'README.md'), symlinkToRepo);
            await expect(loadExternalTitleDenylist(symlinkToRepo, REPO_ROOT)).rejects.toThrow(/inside the repository/i);

            await expect(loadExternalTitleDenylist(externalDir, REPO_ROOT)).rejects.toThrow(/regular file/i);
            let missingErr: unknown;
            try {
                await loadExternalTitleDenylist(join(externalDir, 'missing.txt'), REPO_ROOT);
            } catch (err) {
                missingErr = err;
            }
            expect(missingErr).toBeInstanceOf(Error);
            expect((missingErr as Error).message).toMatch(/could not be resolved/i);
            expect((missingErr as Error).cause).toBeUndefined();
            expect((missingErr as Error).message).not.toContain(externalDir);
            expect(inspect(missingErr)).not.toContain(externalDir);
        } finally {
            await rm(externalDir, { recursive: true, force: true });
        }
    });
});
