import { domainToUnicode } from 'node:url';

/**
 * URL and magnet scrubbing for pasted caller values, write-tool replies, audit
 * rows, transport errors and logs.
 *
 * One linear colon-anchored scanner handles standard `scheme://` URLs, magnet
 * links, WHATWG special-scheme spellings without `://` (#17), ASCII tab/CR/LF
 * that a URL parser strips (#18), and hosts or characters a parser normalises
 * (#19). Every character is scanned a bounded number of times on any input.
 */

/** Special network schemes a WHATWG URL parser accepts without `://`. */
const SPECIAL_SCHEMES: ReadonlySet<string> = new Set(['http', 'https', 'ws', 'wss', 'ftp']);

/** Schemes reassembled when split across tab/CR/LF (`ht\ttps://`, `mag\tnet:?`, `u\tdp://`). */
const SPLIT_SCHEMES: ReadonlySet<string> = new Set(['http', 'https', 'ws', 'wss', 'ftp', 'magnet', 'udp', 'smb']);

/** Longest scheme in `SPLIT_SCHEMES` (`magnet`). */
const MAX_SPLIT_SCHEME_LENGTH = 6;

/** Far past any address a service or tracker uses. A parser's time grows faster than its input. */
const MAX_URL_LENGTH = 2048;

/** A run of hex, or of letters and digits, long enough to be a passkey rather than a name. */
const PASSKEY_RUN = /^(?:[0-9a-f]{16,}|[0-9a-z]{28,})$/i;

/** A passkey-like run anywhere inside a string (used for continuation checks), including embedded 16+ hex runs. */
const HAS_PASSKEY_RUN = /(?:[0-9a-f]{16,}|(?:^|[^0-9a-z])[0-9a-z]{28,}(?=$|[^0-9a-z]))/i;

/**
 * Shorthand decimal/version hosts (`404`, `8080`, `1.2`, `1.2.3`) that a parser
 * turns into IPv4. Excludes leading-zero octal octets (`0300.1`, `010.1`) and
 * caps dotless numbers at 5 digits so octal IPv4 and 32-bit decimal IPv4
 * (`3221225985`) with a path are still caught.
 */
const SHORTHAND_NUMERIC_HOST = /^(?:(?:0|[1-9]\d{0,4})|(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){1,2})$/;

/**
 * A scheme and an authority with nothing after them but one slash, judged as
 * written, in printable ASCII characters a parser keeps as they are.
 * Excludes `%`, `@`, quotes (`'`, `"`), parens, backticks and control characters.
 */
const BARE_URL = /^[a-z][a-z0-9+.-]*:\/\/([!$&*+,;\-=0-9:[\]_a-z.~]*)\/?$/i;

/** Punctuation that can close a sentence or a quotation around a URL. */
const TRAILING = new Set(['.', ',', ';', ':', ')', ']', "'", '"', '`']);

/** Raw Unicode slashes that a WHATWG parser folds into the hostname (or rejects). */
const UNICODE_SLASH = /[\u2044\u2215\u2216\u29f5\u29f8\u29f9\ufe68\uff0f\uff3c]/;

/**
 * Raw or UTF-8 percent-encoded Unicode slashes. Matching the exact UTF-8 byte
 * sequences avoids decoding ASCII bytes such as `%40` (`@`) and stays immune to
 * adjacent invalid UTF-8 bytes such as `%FF`.
 */
const UNICODE_SLASH_OR_ENCODED =
    /[\u2044\u2215\u2216\u29f5\u29f8\u29f9\ufe68\uff0f\uff3c]|%e2%81%84|%e2%88%9[56]|%e2%a7%b[589]|%ef%b9%a8|%ef%bc%(?:8f|bc)/i;

/** Sticky version of `UNICODE_SLASH_OR_ENCODED` for O(1) prefix checks at an index. */
const UNICODE_SLASH_OR_ENCODED_AT =
    /[\u2044\u2215\u2216\u29f5\u29f8\u29f9\ufe68\uff0f\uff3c]|%e2%81%84|%e2%88%9[56]|%e2%a7%b[589]|%ef%b9%a8|%ef%bc%(?:8f|bc)/iy;

/** Undici prefixes that quote an entire raw URL input (which may contain spaces, newlines or invalid hosts). */
const UNDICI_QUOTED_URL_PREFIXES = [
    'Request cannot be constructed from a URL that includes credentials: ',
    'Failed to parse URL from '
] as const;

const isDroppedWs = (ch: string): boolean => ch === '\t' || ch === '\r' || ch === '\n';

/**
 * Whitespace a WHATWG URL parser keeps and percent-encodes in paths, queries,
 * fragments and magnets (including FF, VT, NBSP, U+2028 and U+2029).
 */
const isKeptWs = (ch: string): boolean =>
    ch === '\f' ||
    ch === '\v' ||
    ch === '\u00a0' ||
    ch === '\u1680' ||
    (ch >= '\u2000' && ch <= '\u200a') ||
    ch === '\u2028' ||
    ch === '\u2029' ||
    ch === '\u202f' ||
    ch === '\u205f' ||
    ch === '\u3000';

/** Characters that always end a URL in free text. */
const isHardUrlEnd = (ch: string): boolean => ch === ' ' || ch === '<' || ch === '>';

const isAlpha = (ch: string): boolean => (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');

const isDigit = (ch: string): boolean => ch >= '0' && ch <= '9';

const isHexDigit = (ch: string): boolean =>
    isDigit(ch) || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F');

const isAlnum = (ch: string): boolean => isAlpha(ch) || isDigit(ch);

const isSchemeChar = (ch: string): boolean =>
    isAlpha(ch) || isDigit(ch) || ch === '+' || ch === '.' || ch === '-';

const isForbiddenLooseHostChar = (ch: string): boolean => {
    const code = ch.charCodeAt(0);
    return code <= 0x1f || code === 0x7f || ch === ' ' || ch === '<' || ch === '>' || ch === '^' || ch === '|';
};

const isUnicodeSlashAt = (text: string, index: number): boolean => {
    UNICODE_SLASH_OR_ENCODED_AT.lastIndex = index;
    if (UNICODE_SLASH_OR_ENCODED_AT.test(text)) return true;
    // Also catch tab/CR/LF-split UTF-8 percent-encoded Unicode slashes (`%E2\t%88%95`).
    if (text[index] === '%') {
        let compact = '';
        let i = index;
        let steps = 0;
        while (i < text.length && compact.length < 9 && steps < 64) {
            const c = text[i]!;
            if (!isDroppedWs(c)) compact += c;
            i += 1;
            steps += 1;
        }
        UNICODE_SLASH_OR_ENCODED_AT.lastIndex = 0;
        return UNICODE_SLASH_OR_ENCODED_AT.test(compact);
    }
    return false;
};

/** Checks O(1) IPv4 octet bounds for shorthand numeric hosts (`1.2`, `00000000001.1`, `256.0`). */
function isValidShorthandIpv4(host: string): boolean {
    const parts = host.split('.');
    if (parts.length === 0 || parts.length > 4) return false;
    for (let i = 0; i < parts.length; i += 1) {
        const part = parts[i]!;
        if (!/^\d+$/.test(part)) return false;
        const trimmed = part.replace(/^0+/, '') || '0';
        if (trimmed.length > 10) return false;
        let n: number;
        if (part.startsWith('0') && part.length > 1) {
            if (/[^0-7]/.test(trimmed)) return false;
            n = Number.parseInt(trimmed, 8);
        } else {
            n = Number(trimmed);
        }
        const max = i === parts.length - 1 ? 256 ** (5 - parts.length) - 1 : 255;
        if (!Number.isSafeInteger(n) || n > max) return false;
    }
    return true;
}

/** An embedded 16+ hex passkey inside a prefixed label (`tracker0123456789abcdef`, `trackerabcdefabcdefabcd`). */
const EMBEDDED_HEX_PASSKEY = /[0-9a-f]{16,}/gi;

/** Masks any alphanumeric run long enough to be a passkey, or a 16+ hex key glued to a word prefix. */
function maskPasskeyRuns(text: string): string {
    return text.replace(/[0-9a-z]+/gi, run => {
        if (PASSKEY_RUN.test(run)) return '***';
        return run.replace(EMBEDDED_HEX_PASSKEY, '***');
    });
}

/**
 * Masks passkey-like alphanumeric runs even when individual ASCII bytes are
 * percent-encoded (`%30`, `%62`), without decoding unrelated escapes (such as
 * `%0A` or `%C3%A9`) and without letting malformed escapes (`%zz`) either mask
 * or join with adjacent passkeys.
 */
export function maskPasskeyRunsAcrossPercent(text: string): string {
    if (!text.includes('%')) return maskPasskeyRuns(text);

    const units: { ch: string; start: number; end: number }[] = [];
    for (let i = 0; i < text.length; ) {
        if (text[i] === '%') {
            if (i + 2 < text.length && isHexDigit(text[i + 1]!) && isHexDigit(text[i + 2]!)) {
                const byte = Number.parseInt(text.slice(i + 1, i + 3), 16);
                // Consume every valid `%HH` atomically: ASCII bytes expose their
                // decoded character for passkey detection, while non-ASCII UTF-8
                // bytes (`>= 0x80`) stay an opaque non-alphanumeric separator.
                units.push({ ch: byte < 0x80 ? String.fromCharCode(byte) : '\u0080', start: i, end: i + 3 });
                i += 3;
                continue;
            }
            // Malformed escape (e.g. `%zz`, `%g0`, `%0z`): consume `%` and any
            // non-hex alphanumeric characters belonging to the malformed escape
            // without eating a leading hex digit of an adjacent 16-hex passkey
            // (`%g0123456789abcdef` -> `%g***`, `%zz0123456789abcdef` -> `%zz***`).
            let end = i + 1;
            if (end < text.length && isAlnum(text[end]!)) {
                const firstIsHex = isHexDigit(text[end]!);
                if (!firstIsHex) {
                    end += 1;
                    if (end < text.length && isAlnum(text[end]!) && !isHexDigit(text[end]!)) end += 1;
                } else if (end + 1 < text.length && isAlnum(text[end + 1]!) && !isHexDigit(text[end + 1]!)) {
                    end += 2;
                }
            }
            units.push({ ch: '%', start: i, end });
            i = end;
            continue;
        }
        units.push({ ch: text[i]!, start: i, end: i + 1 });
        i += 1;
    }

    let out = '';
    let copied = 0;
    let i = 0;
    while (i < units.length) {
        if (!isAlnum(units[i]!.ch)) {
            i += 1;
            continue;
        }
        const runStart = i;
        let decoded = '';
        while (i < units.length && isAlnum(units[i]!.ch)) {
            decoded += units[i]!.ch;
            i += 1;
        }
        if (PASSKEY_RUN.test(decoded)) {
            const rawStart = units[runStart]!.start;
            const rawEnd = units[i - 1]!.end;
            out += `${text.slice(copied, rawStart)}***`;
            copied = rawEnd;
        } else {
            EMBEDDED_HEX_PASSKEY.lastIndex = 0;
            let match: RegExpExecArray | null;
            while ((match = EMBEDDED_HEX_PASSKEY.exec(decoded)) !== null) {
                const rawStart = units[runStart + match.index]!.start;
                const rawEnd = units[runStart + match.index + match[0].length - 1]!.end;
                out += `${text.slice(copied, rawStart)}***`;
                copied = rawEnd;
            }
        }
    }
    return copied === 0 ? text : out + text.slice(copied);
}

/**
 * A hostname with any passkey-like run masked. Runs rather than dot-separated
 * labels: a passkey can sit beside `-`, `;`, `&`, quotes, backticks or
 * percent-encoded characters inside a label (including non-special opaque hosts
 * such as `udp://`), and Punycode `xn--` labels are decoded so Unicode slashes
 * or passkeys folded by IDNA normalisation (`tracker.xn--test<key>-...`) are
 * cut or masked even when seen raw in DNS `ENOTFOUND` errors.
 */
export function maskedHost(hostname: string): string {
    const lower = hostname.toLowerCase();
    // Separate optional `:port` (ignoring IPv6 `[...]`) so `domainToUnicode`
    // can decode `xn--` hostnames from `host` metadata like `xn--...:8443`.
    let hostPart = lower;
    let portSuffix = '';
    if (!lower.startsWith('[')) {
        const portMatch = /^(.*)(:\d+)$/.exec(lower);
        if (portMatch !== null) {
            hostPart = portMatch[1]!;
            portSuffix = portMatch[2]!;
        }
    }
    const rawSlashIdx = hostPart.search(UNICODE_SLASH_OR_ENCODED);
    if (rawSlashIdx !== -1) {
        const beforeSlash = hostPart.slice(0, rawSlashIdx);
        const clean = beforeSlash === '' ? '***' : maskPasskeyRunsAcrossPercent(beforeSlash);
        return `${clean}${portSuffix}`;
    }
    if (hostPart.includes('xn--')) {
        const unicode = domainToUnicode(hostPart);
        if (unicode !== '' && unicode !== hostPart) {
            const slashIdx = unicode.search(UNICODE_SLASH);
            if (slashIdx !== -1) {
                const beforeSlash = unicode.slice(0, slashIdx);
                const clean = beforeSlash === '' ? '***' : maskPasskeyRunsAcrossPercent(beforeSlash);
                return `${clean}${portSuffix}`;
            }
            const maskedUnicode = maskPasskeyRunsAcrossPercent(unicode);
            if (maskedUnicode !== unicode) return `${maskedUnicode}${portSuffix}`;
        }
    }
    return `${maskPasskeyRunsAcrossPercent(hostPart)}${portSuffix}`;
}

/** Extracts the hostname (without userinfo or `:port`) from an authority string. */
function authorityHostname(authority: string): string {
    const at = authority.lastIndexOf('@');
    const hostPort = at === -1 ? authority : authority.slice(at + 1);
    if (hostPort.startsWith('[')) {
        const close = hostPort.indexOf(']');
        return close === -1 ? hostPort : hostPort.slice(0, close + 1);
    }
    const colon = hostPort.indexOf(':');
    return colon === -1 ? hostPort : hostPort.slice(0, colon);
}

/**
 * Finds the end of the authority inside a compact (no tab/CR/LF) URL string,
 * starting at `authStart` (immediately after `scheme:` and any leading `/` or `\`).
 */
function findAuthorityEnd(compact: string, authStart: number): number {
    for (let i = authStart; i < compact.length; i += 1) {
        const ch = compact[i]!;
        if (ch === '/' || ch === '\\' || ch === '?' || ch === '#') return i;
    }
    return compact.length;
}

/**
 * Parses a compact URL string and returns `{ url, hasUnicodeSlash, writtenAuthority, writtenHost }`
 * while preventing a raw or UTF-8 percent-encoded Unicode slash in the host
 * from folding a secret into a punycode or opaque hostname. Never decodes ASCII
 * percent escapes such as `%40` before slicing, so `%40secret\u2215x` cannot
 * promote `secret` into a hostname.
 */
function parseSafeUrl(compact: string): {
    url: URL;
    hasUnicodeSlash: boolean;
    writtenAuthority: string;
    writtenHost: string;
} | null {
    const colon = compact.indexOf(':');
    if (colon === -1) return null;
    let authStart = colon + 1;
    while (authStart < compact.length && (compact[authStart] === '/' || compact[authStart] === '\\')) {
        authStart += 1;
    }
    const authEnd = findAuthorityEnd(compact, authStart);
    const writtenAuthority = compact.slice(authStart, authEnd);
    const at = writtenAuthority.lastIndexOf('@');
    const hostPort = at === -1 ? writtenAuthority : writtenAuthority.slice(at + 1);
    const slashMatch = UNICODE_SLASH_OR_ENCODED.exec(hostPort);
    if (slashMatch !== null) {
        // Slice the raw `hostPort` before the Unicode slash (never decoding
        // `%40` or adjacent `%FF`) so nothing after the slash survives.
        const beforeSlash = hostPort.slice(0, slashMatch.index);
        if (beforeSlash === '') return null;
        const prefix = `${compact.slice(0, authStart)}${beforeSlash}`;
        const url = URL.parse(prefix);
        if (url === null || url.hostname === '') return null;
        return {
            url,
            hasUnicodeSlash: true,
            writtenAuthority,
            writtenHost: authorityHostname(beforeSlash)
        };
    }
    const url = URL.parse(compact);
    if (url === null) return null;
    return {
        url,
        hasUnicodeSlash: false,
        writtenAuthority,
        writtenHost: authorityHostname(writtenAuthority)
    };
}

/**
 * Masked `host[:port]` for a URL string, or `undefined` when it cannot be
 * parsed safely. Handles passkey runs inside labels and raw or percent-encoded
 * Unicode slashes folded into the authority.
 */
export function safeUrlHost(raw: string): string | undefined {
    const compact = raw.replace(/[\t\r\n]+/g, '');
    if (compact.length > MAX_URL_LENGTH) return undefined;
    const parsed = parseSafeUrl(compact);
    if (parsed === null || parsed.url.hostname === '') return undefined;
    const host = maskedHost(parsed.url.hostname);
    return parsed.url.port === '' ? host : `${host}:${parsed.url.port}`;
}

/**
 * Scrubs a value known to be a single raw URL (such as an undici `Failed to
 * parse URL from <input>` suffix or `ERR_INVALID_URL`'s `input` field), where
 * spaces, newlines or malformed hosts must never let the remainder survive.
 */
export function scrubWholeUrlValue(rawValue: string): string {
    const trimmed = rawValue.trim();
    if (trimmed === '') return rawValue;
    let openQuote = '';
    let inner = trimmed;
    if (inner.startsWith("'") || inner.startsWith('"') || inner.startsWith('`')) {
        openQuote = inner[0]!;
        inner = inner.slice(1);
    }
    let end = inner.length;
    while (end > 0 && TRAILING.has(inner[end - 1]!)) {
        if (inner[end - 1] === ']') break;
        end -= 1;
    }
    const compact = inner.slice(0, end).replace(/[\t\r\n]+/g, '');
    if (compact.length === 0 || compact.length > MAX_URL_LENGTH) {
        return `${openQuote}(a URL, left out)`;
    }
    if (/^magnet:[\f\v\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]*\?/i.test(compact)) {
        return `${openQuote}(a magnet link, left out)`;
    }
    const parsed = parseSafeUrl(compact);
    if (parsed === null || parsed.url.hostname === '') {
        return `${openQuote}(a URL, left out)`;
    }
    const host = maskedHost(parsed.url.hostname);
    const port = parsed.url.port === '' ? '' : `:${parsed.url.port}`;
    return `${openQuote}${parsed.url.protocol}//${host}${port}/...`;
}

type CandidateKind = 'magnet' | 'standard' | 'loose-slash' | 'loose-bare';

/**
 * Finds the start of the scheme immediately before `colon`. Handles tab/CR/LF
 * inserted inside known schemes (`ht\ttps://`, `mag\tnet:?`, `u\tdp://`),
 * before the colon (`https\t://`), and split non-special schemes whose suffix
 * has no leading letter (`s\t3://`, `s\n3://`), without crossing whitespace
 * into a preceding unrelated word (`Error\nhttps://...`, `item\thttps://...`).
 */
function findSchemeBeforeColon(
    text: string,
    colon: number,
    floor: number,
    isStandardSeparator: boolean
): { start: number; scheme: string } | null {
    let schemeEnd = colon;
    while (schemeEnd > floor && isDroppedWs(text[schemeEnd - 1]!)) schemeEnd -= 1;

    let start = schemeEnd;
    while (start > floor && isSchemeChar(text[start - 1]!)) start -= 1;

    // Check if a known scheme (`http`, `https`, `ws`, `wss`, `ftp`, `magnet`,
    // `udp`, `smb`) was split across dropped whitespace.
    const contiguousLen = schemeEnd - start;
    if (contiguousLen > 0 && contiguousLen < MAX_SPLIT_SCHEME_LENGTH) {
        let letters = text.slice(start, schemeEnd).toLowerCase();
        if (/^[a-z]+$/.test(letters)) {
            let p = start;
            let bestStart = -1;
            let bestScheme = '';
            while (p > floor && letters.length < MAX_SPLIT_SCHEME_LENGTH) {
                let ws = p;
                while (ws > floor && isDroppedWs(text[ws - 1]!)) ws -= 1;
                if (ws === p || ws === floor) break;
                let wordStart = ws;
                while (wordStart > floor && isSchemeChar(text[wordStart - 1]!)) wordStart -= 1;
                const chunk = text.slice(wordStart, ws).toLowerCase();
                if (!/^[a-z]+$/.test(chunk)) break;
                const combined = chunk + letters;
                if (combined.length > MAX_SPLIT_SCHEME_LENGTH) break;
                letters = combined;
                p = wordStart;
                if (SPLIT_SCHEMES.has(letters) && (isStandardSeparator || letters === 'magnet' || SPECIAL_SCHEMES.has(letters))) {
                    bestStart = p;
                    bestScheme = letters;
                }
            }
            if (bestStart !== -1) {
                return { start: bestStart, scheme: bestScheme };
            }
        }
    }

    // For a standard `://` URL whose trailing chunk has no letter (e.g. `s\t3://`
    // or `s\n3://`), reassemble across dropped whitespace until a leading letter
    // is found.
    if (isStandardSeparator && contiguousLen > 0 && !/[a-z]/i.test(text.slice(start, schemeEnd))) {
        let p = start;
        let combined = text.slice(start, schemeEnd);
        while (p > floor && combined.length < 32) {
            let ws = p;
            while (ws > floor && isDroppedWs(text[ws - 1]!)) ws -= 1;
            if (ws === p || ws === floor) break;
            let wordStart = ws;
            while (wordStart > floor && isSchemeChar(text[wordStart - 1]!)) wordStart -= 1;
            if (wordStart === ws) break;
            combined = text.slice(wordStart, ws) + combined;
            p = wordStart;
            if (/[a-z]/i.test(text.slice(wordStart, ws))) {
                while (p < ws && !isAlpha(text[p]!)) p += 1;
                const stripped = text.slice(p, schemeEnd).replace(/[\t\r\n]+/g, '').toLowerCase();
                return { start: p, scheme: stripped };
            }
        }
    }

    // A scheme starts with a letter; digits or punctuation before the first
    // letter belong to the surrounding text (e.g. `1.5http://host:1/key`).
    while (start < schemeEnd && !isAlpha(text[start]!)) start += 1;
    if (start === schemeEnd) return null;
    const scheme = text.slice(start, schemeEnd).toLowerCase();
    // Preserve unanchored `magnet:?` detection when adjacent to scheme characters
    // (e.g. `download-magnet:?xt=...`, `link+magnet:?xt=...`).
    if (!isStandardSeparator && scheme.length > 6 && scheme.endsWith('magnet')) {
        return { start: schemeEnd - 6, scheme: 'magnet' };
    }
    return { start, scheme };
}

/**
 * True when `text` at `index` starts a Markdown ATX heading (`# Heading`,
 * `##\tHeading details`, or `#` at end of string). Rejects `#\t<PASSKEY>` and
 * `#\n<PASSKEY>` so fragment smuggling cannot masquerade as a heading.
 */
function isMarkdownHeadingAt(text: string, index: number): boolean {
    if (text[index] !== '#') return false;
    let i = index;
    while (i < text.length && text[i] === '#') i += 1;
    if (i === text.length) return true;
    if (text[i] === ' ') return true;
    if (text[i] === '\t') {
        let p = i;
        while (p < text.length && text[p] === '\t') p += 1;
        if (p === text.length) return true;
        if (isDroppedWs(text[p]!)) return false;
        let tokEnd = p;
        const limit = Math.min(text.length, p + 128);
        while (tokEnd < limit && !isHardUrlEnd(text[tokEnd]!) && !isDroppedWs(text[tokEnd]!) && !isKeptWs(text[tokEnd]!)) {
            tokEnd += 1;
        }
        const word = text.slice(p, tokEnd);
        if (word === '' || /[/#\\@=&%]/.test(word) || /\?[^ \t\r\n]/.test(word) || HAS_PASSKEY_RUN.test(word)) return false;
        // Require a following prose space (e.g. `##\tHeading details`) or end of line/string.
        return tokEnd === text.length || text[tokEnd] === ' ' || text[tokEnd] === '\r' || text[tokEnd] === '\n';
    }
    return false;
}

/**
 * True when `text` at `index` starts a Markdown list bullet (`- `, `* `, `+ `).
 * Requires an ASCII space so `\t-\t<PASSKEY>` and `\n-\t<PASSKEY>` are not
 * mistaken for bullets.
 */
function isMarkdownBulletAt(text: string, index: number): boolean {
    const ch = text[index];
    if (ch !== '-' && ch !== '*' && ch !== '+') return false;
    return text[index + 1] === ' ';
}

/** True when `token` begins a fresh URL (`scheme://`, `magnet:?`, or loose special scheme), even if quoted/bracketed. */
function startsFreshUrl(token: string, text?: string, tokenEnd?: number): boolean {
    const compact = token.replace(/\t+/g, '').replace(/^["'`([{<]+/, '');
    if (/^(?:[a-z][a-z0-9+.-]*:\/\/|magnet:[\f\v\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]*\?|(?:https?|wss?|ftp):[/\\])/i.test(compact)) {
        return true;
    }
    if (text !== undefined && tokenEnd !== undefined) {
        if (/^magnet:$/i.test(compact)) {
            let p = tokenEnd;
            while (p < text.length && (isDroppedWs(text[p]!) || isKeptWs(text[p]!))) p += 1;
            if (p < text.length && text[p] === '?') return true;
        }
        // Tab/CR/LF after `scheme:` before `//` or `/` (e.g. `https:\t//example.com/...`).
        if (/^[a-z][a-z0-9+.-]*:$/i.test(compact)) {
            let p = tokenEnd;
            while (p < text.length && isDroppedWs(text[p]!)) p += 1;
            if (p < text.length && text[p] === '/') {
                let q = p + 1;
                while (q < text.length && isDroppedWs(text[q]!)) q += 1;
                if (q < text.length && text[q] === '/') return true;
                if (SPECIAL_SCHEMES.has(compact.slice(0, -1).toLowerCase()) && q < text.length && !isHardUrlEnd(text[q]!)) {
                    return true;
                }
            }
        }
    }
    const loose = /^(?:https?|wss?|ftp):([^\s/?#\\]+)([/\\?#]?)/i.exec(compact);
    if (loose !== null) {
        const host = loose[1]!;
        const delim = loose[2]!;
        if (delim !== '') {
            if (
                !SHORTHAND_NUMERIC_HOST.test(host) ||
                PASSKEY_RUN.test(host) ||
                delim !== '/' ||
                HAS_PASSKEY_RUN.test(compact) ||
                maskPasskeyRunsAcrossPercent(compact) !== compact ||
                /[?#]/.test(compact)
            ) {
                return true;
            }
            // Handle a wrapped shorthand numeric URL whose key continues across 1-2 line breaks
            // (e.g. `https:1.2/01234567\n89abcdef` or `https:1.2/01234\n56789\nabcdef`).
            if (text !== undefined && tokenEnd !== undefined && tokenEnd < text.length && isDroppedWs(text[tokenEnd]!)) {
                let p = tokenEnd;
                let joined = trailingAlnumRun(compact, compact.length, 0);
                for (let step = 0; step < 3 && p < text.length && isDroppedWs(text[p]!); step += 1) {
                    while (p < text.length && isDroppedWs(text[p]!)) p += 1;
                    const seg = leadingAlnumRun(text, p);
                    if (seg === '') break;
                    if (looksLikeSplitKeyTail(joined, seg, true)) return true;
                    joined += seg;
                    p += seg.length;
                }
            }
        } else if (
            HAS_PASSKEY_RUN.test(host) ||
            maskPasskeyRunsAcrossPercent(host) !== host ||
            host.includes('@') ||
            UNICODE_SLASH_OR_ENCODED.test(host)
        ) {
            return true;
        }
    }
    return false;
}

/**
 * True when a token on the next line looks like the second half of a passkey or
 * secret split across a line break (not an ordinary English word such as `Next`
 * or `face`, and not a 4-digit year starting prose like `2025 release notes`
 * after an already-complete commit SHA).
 */
function looksLikeSplitKeyTail(prevRun: string, nextRun: string, isSingleTokenLine: boolean): boolean {
    if (prevRun.length === 0 || nextRun.length === 0) return false;
    if (!PASSKEY_RUN.test(prevRun + nextRun)) return false;
    if (PASSKEY_RUN.test(nextRun)) return true;
    const prevIsComplete = PASSKEY_RUN.test(prevRun);
    if (!isSingleTokenLine && prevIsComplete && /^\d{1,4}$/.test(nextRun)) return false;
    // Hex fragment with a digit or >=6 hex chars rules out short English words
    // like `face` or `dead` while catching split tails (`...\nabcdef ok`).
    if (/^[0-9a-f]{4,}$/i.test(nextRun) && (/\d/.test(nextRun) || nextRun.length >= 6)) return true;
    // Mixed letters+digits (>= 4 chars) rules out plain words (`Next`) and plain list numbers (`1`, `2026`).
    if (nextRun.length >= 4 && /\d/.test(nextRun) && /[a-z]/i.test(nextRun)) return true;
    return false;
}

/** Extracts up to 32 trailing `[0-9a-z]` characters before `pos`, skipping dropped whitespace and decoding ASCII `%HH`. */
function trailingAlnumRun(text: string, pos: number, floor: number): string {
    let i = pos;
    let steps = 0;
    let chars = '';
    while (i > floor && chars.length < 32 && steps < 96) {
        steps += 1;
        if (i - 3 >= floor && text[i - 3] === '%' && isHexDigit(text[i - 2]!) && isHexDigit(text[i - 1]!)) {
            const byte = Number.parseInt(text.slice(i - 2, i), 16);
            const decoded = byte < 0x80 ? String.fromCharCode(byte) : '';
            if (decoded !== '' && isAlnum(decoded)) {
                chars = decoded + chars;
                i -= 3;
                continue;
            }
            break;
        }
        const c = text[i - 1]!;
        if (isAlnum(c)) {
            chars = c + chars;
            i -= 1;
        } else if (isDroppedWs(c)) {
            i -= 1;
        } else {
            break;
        }
    }
    return chars;
}

/** Extracts the leading `[0-9a-z]` run starting at `pos` (at most 32 chars). */
function leadingAlnumRun(text: string, pos: number): string {
    const max = Math.min(text.length, pos + 32);
    let i = pos;
    while (i < max && isAlnum(text[i]!)) i += 1;
    return text.slice(pos, i);
}

type SplitLookaheadCache = {
    noKeyUntil: number;
    keyEnd: number;
};

type AtLookaheadCache = {
    start: number;
    end: number;
    foundAt: number;
};

type ContinuationCache = {
    start: number;
    end: number;
    continueUntil: number;
};

type ScanCaches = {
    split: SplitLookaheadCache;
    at: AtLookaheadCache;
    line: ContinuationCache;
    tab: ContinuationCache;
    kept: ContinuationCache;
};

const makeScanCaches = (): ScanCaches => ({
    split: { noKeyUntil: -1, keyEnd: -1 },
    at: { start: -1, end: -1, foundAt: -1 },
    line: { start: -1, end: -1, continueUntil: -1 },
    tab: { start: -1, end: -1, continueUntil: -1 },
    kept: { start: -1, end: -1, continueUntil: -1 }
});

/**
 * Checks whether consecutive single-token lines starting at `wsEnd` combine with
 * `prevRun` into a wrapped passkey (containing digits, so pure-letter English
 * words across lines such as `alpha\nbeta\ngamma\ndelta\nepsilon\nzeta` never
 * false-positive). Tracks length, digit presence and hex purity incrementally
 * in O(n) with a monotonic cache, and trims trailing closing punctuation on the
 * final line (`got "https://tracker.example/d41d8cd\n98f00b2\n04e9800".`).
 */
function hasWrappedSplitKey(
    text: string,
    prevRun: string,
    wsEnd: number,
    hasLineBreak: boolean,
    cache: SplitLookaheadCache
): boolean {
    if (wsEnd < cache.keyEnd) return true;
    if (wsEnd < cache.noKeyUntil) return false;

    const limit = Math.min(text.length, wsEnd + MAX_URL_LENGTH);
    let cur = wsEnd;
    let joinedLen = prevRun.length;
    let hexOnly = true;
    let hasDigit = false;
    for (let k = 0; k < prevRun.length; k += 1) {
        const c = prevRun[k]!;
        if (!isHexDigit(c)) hexOnly = false;
        if (isDigit(c)) hasDigit = true;
    }
    const prevAlreadyComplete = PASSKEY_RUN.test(prevRun);
    let addedLen = 0;
    let addedHexOnly = true;
    let addedHasDigit = false;
    let matchedEnd = -1;

    while (cur < limit) {
        let tokEnd = cur;
        while (tokEnd < limit && !isHardUrlEnd(text[tokEnd]!) && !isDroppedWs(text[tokEnd]!) && !isKeptWs(text[tokEnd]!)) {
            tokEnd += 1;
        }
        let cleanEnd = tokEnd;
        while (cleanEnd > cur && TRAILING.has(text[cleanEnd - 1]!)) cleanEnd -= 1;
        const hadTrailingPunct = cleanEnd < tokEnd;
        const seg = text.slice(cur, cleanEnd);
        if (seg.length === 0 || startsFreshUrl(seg, text, tokEnd)) break;
        // Allow a terminating chunk whose leading alphanumerics complete the passkey
        // before a non-alphanumeric suffix (`.torrent`, `.tracker.example`, `-dl`, `.bin`).
        const suffixed = /^([0-9a-z]+)([^0-9a-z][\s\S]*)$/i.exec(seg);
        const alnumPart = suffixed !== null ? suffixed[1]! : seg;
        const isFinalChunk = suffixed !== null;
        if (!isFinalChunk && !/^[0-9a-z]+$/i.test(seg)) break;
        const isSingleToken =
            !hadTrailingPunct && (tokEnd === text.length || isDroppedWs(text[tokEnd]!) || isKeptWs(text[tokEnd]!));
        if (!isSingleToken && matchedEnd === -1 && joinedLen + alnumPart.length < 16) break;

        joinedLen += alnumPart.length;
        addedLen += alnumPart.length;
        for (let k = 0; k < alnumPart.length; k += 1) {
            const c = alnumPart[k]!;
            if (hexOnly && !isHexDigit(c)) hexOnly = false;
            if (!hasDigit && isDigit(c)) hasDigit = true;
            if (addedHexOnly && !isHexDigit(c)) addedHexOnly = false;
            if (!addedHasDigit && isDigit(c)) addedHasDigit = true;
        }
        // When `prevRun` is already a complete passkey (e.g. a 32-hex path segment),
        // require the continuation to be digits or hex (`\tabcdef` on the same
        // line, or >=6 hex chars across a line break) so ordinary words like `\nDone`
        // are not swallowed.
        const tailLooksLikeKey =
            !prevAlreadyComplete || addedHasDigit || (addedHexOnly && (!hasLineBreak || addedLen >= 6));
        const isPasskey = tailLooksLikeKey && ((hexOnly && joinedLen >= 16) || (hasDigit && joinedLen >= 28));
        if (isPasskey) {
            matchedEnd = cleanEnd;
        }
        if (isFinalChunk || !isSingleToken) break;

        cur = tokEnd;
        while (cur < limit && (isDroppedWs(text[cur]!) || isKeptWs(text[cur]!))) cur += 1;
        if (cur >= limit || isHardUrlEnd(text[cur]!)) break;
        if (isMarkdownHeadingAt(text, cur) || isMarkdownBulletAt(text, cur)) break;
    }

    if (matchedEnd !== -1) {
        cache.keyEnd = matchedEnd;
        return true;
    }
    cache.noKeyUntil = cur;
    return false;
}

/** Inspects a single token `[start, end)` for URL continuation structure. */
function inspectToken(
    text: string,
    start: number,
    end: number
): { sawAt: boolean; sawQuery: boolean; sawAssign: boolean; sawPathSlash: boolean; sawPercentHex: boolean; sawDot: boolean } {
    let sawAt = false;
    let sawQuery = false;
    let sawAssign = false;
    let sawPathSlash = false;
    let sawPercentHex = false;
    let sawDot = false;
    for (let i = start; i < end; i += 1) {
        const c = text[i]!;
        if (c === '@') {
            sawAt = true;
        } else if (c === '&') {
            sawQuery = true;
        } else if (c === '=') {
            sawAssign = true;
        } else if (c === '?') {
            const afterQ = i + 1 < end ? text[i + 1] : undefined;
            if (afterQ !== undefined) sawQuery = true;
        } else if (c === '/' || c === '\\') {
            sawPathSlash = true;
        } else if (c === '.') {
            sawDot = true;
        } else if (c === '%' && i + 2 < end && isHexDigit(text[i + 1]!) && isHexDigit(text[i + 2]!)) {
            sawPercentHex = true;
        }
    }
    return { sawAt, sawQuery, sawAssign, sawPathSlash, sawPercentHex, sawDot };
}

/**
 * Monotonic O(n) lookahead across consecutive single-token lines after a line
 * break, catching hard-wrapped magnets (`&dn=...\n...&tr=...`), query parameter
 * names (`?api\nk\ney=K`), multi-line paths (`/a\nb\nc/<KEY>`), and multi-line
 * authorities (`https://us\ner\n:pw@host/<KEY>`, `https://host:\n443\n/<KEY>`)
 * while leaving plain wrapped prose (`retry\nstatus=500`, `RADARR_PORT=7878`,
 * `Notes\n/media/app.log is clean`, `alpha\nbeta\ngamma`) intact.
 */
function hasMultiLineUrlContinuation(
    text: string,
    wsEnd: number,
    hasPathOrQuery: boolean,
    inQueryOrMagnet: boolean,
    inQueryParamName: boolean,
    cache: ContinuationCache
): boolean {
    if (wsEnd >= cache.start && wsEnd < cache.end) {
        return wsEnd < cache.continueUntil;
    }

    let cur = wsEnd;
    let crossedLines = 0;
    while (cur < text.length) {
        if (isMarkdownHeadingAt(text, cur) || isMarkdownBulletAt(text, cur)) break;
        let tokEnd = cur;
        while (tokEnd < text.length && !isHardUrlEnd(text[tokEnd]!) && !isDroppedWs(text[tokEnd]!) && !isKeptWs(text[tokEnd]!)) {
            tokEnd += 1;
        }
        if (tokEnd === cur) break;
        const seg = text.slice(cur, tokEnd);
        if (startsFreshUrl(seg, text, tokEnd)) break;

        const isSingleToken = tokEnd === text.length || isDroppedWs(text[tokEnd]!) || isKeptWs(text[tokEnd]!);
        const info = inspectToken(text, cur, tokEnd);
        const firstCh = seg[0]!;

        // Do not cross a standalone logfmt / .env line (`status=500`, `RADARR_PORT=7878`)
        // when not inside a split query parameter name.
        if (
            !inQueryParamName &&
            info.sawAssign &&
            !info.sawQuery &&
            !info.sawPathSlash &&
            !info.sawPercentHex &&
            !HAS_PASSKEY_RUN.test(seg) &&
            firstCh !== '#'
        ) {
            break;
        }

        const hasEvidence = isSingleToken
            ? info.sawQuery ||
              (inQueryParamName && info.sawAssign) ||
              info.sawAt ||
              (info.sawPathSlash && (crossedLines === 0 || !hasPathOrQuery || firstCh !== '/')) ||
              info.sawPercentHex ||
              firstCh === '.' ||
              (firstCh === ':' && seg.length > 1 && (isDigit(seg[1]!) || info.sawAt)) ||
              HAS_PASSKEY_RUN.test(seg)
            : info.sawQuery ||
              (inQueryParamName && firstCh === '=') ||
              (firstCh === '#' && (info.sawAssign || info.sawPathSlash)) ||
              info.sawPercentHex ||
              (!hasPathOrQuery && firstCh === '.' && info.sawPathSlash) ||
              (!hasPathOrQuery && info.sawAt && (info.sawDot || info.sawPathSlash || info.sawQuery || HAS_PASSKEY_RUN.test(seg))) ||
              HAS_PASSKEY_RUN.test(seg) ||
              (info.sawPathSlash && (info.sawQuery || (inQueryOrMagnet && info.sawAssign) || info.sawPercentHex)) ||
              (inQueryParamName &&
                  info.sawAssign &&
                  (crossedLines > 0 || /^[a-z0-9_.-]+=(?:https?%3a|[0-9a-z_-]{6,})/i.test(seg)));

        if (hasEvidence) {
            cache.start = wsEnd;
            cache.end = tokEnd;
            cache.continueUntil = tokEnd;
            return true;
        }
        if (!isSingleToken) break;

        cur = tokEnd;
        crossedLines += 1;
        while (cur < text.length && (isDroppedWs(text[cur]!) || isKeptWs(text[cur]!))) cur += 1;
        if (cur >= text.length || isHardUrlEnd(text[cur]!)) break;
    }

    cache.start = wsEnd;
    cache.end = Math.max(cur, wsEnd + 1);
    cache.continueUntil = -1;
    return false;
}

/**
 * Monotonic O(n) lookahead across tab-separated tokens (and into any subsequent
 * line breaks via `hasMultiLineUrlContinuation`), so tab-delimited status tables
 * (`https://radarr.example/\t200 OK`, `https://example.com/x\tcolumn2\tcolumn3`)
 * stay intact while tab+newline URLs (`https://trac\tker.exam\nple/announce/K`,
 * `user:12345\tpass\tword@host/KEY`, `http://192.0.2.20:80\t81\n/<KEY>`) are
 * scrubbed completely.
 */
function hasTabUrlContinuation(
    text: string,
    bodyStart: number,
    wsStart: number,
    wsEnd: number,
    hasPathOrQuery: boolean,
    inQueryOrMagnet: boolean,
    inQueryParamName: boolean,
    caches: ScanCaches
): boolean {
    const cache = caches.tab;
    if (wsEnd >= cache.start && wsEnd < cache.end) {
        return wsEnd < cache.continueUntil;
    }

    const prevRun = trailingAlnumRun(text, wsStart, bodyStart);
    let cur = wsEnd;
    let firstSeg = true;
    while (cur < text.length) {
        let tokEnd = cur;
        while (tokEnd < text.length && !isHardUrlEnd(text[tokEnd]!) && !isDroppedWs(text[tokEnd]!) && !isKeptWs(text[tokEnd]!)) {
            tokEnd += 1;
        }
        if (tokEnd === cur) break;
        const seg = text.slice(cur, tokEnd);
        if (startsFreshUrl(seg, text, tokEnd)) break;

        const isSingleToken = tokEnd === text.length || isDroppedWs(text[tokEnd]!) || isKeptWs(text[tokEnd]!);
        const info = inspectToken(text, cur, tokEnd);
        const firstCh = seg[0]!;
        const hasEvidence =
            info.sawQuery ||
            (inQueryParamName && info.sawAssign) ||
            info.sawAt ||
            info.sawPathSlash ||
            info.sawPercentHex ||
            firstCh === '#' ||
            (!hasPathOrQuery && firstCh === '.') ||
            (firstCh === ':' && seg.length > 1 && (isDigit(seg[1]!) || info.sawAt)) ||
            HAS_PASSKEY_RUN.test(seg) ||
            (firstSeg && looksLikeSplitKeyTail(prevRun, leadingAlnumRun(text, cur), isSingleToken));

        if (hasEvidence) {
            cache.start = wsEnd;
            cache.end = tokEnd;
            cache.continueUntil = tokEnd;
            return true;
        }
        firstSeg = false;
        if (!isSingleToken) break;

        let sawLineBreak = false;
        const wsPos = tokEnd;
        cur = tokEnd;
        while (cur < text.length && (isDroppedWs(text[cur]!) || isKeptWs(text[cur]!))) {
            if (text[cur] === '\r' || text[cur] === '\n') sawLineBreak = true;
            cur += 1;
        }
        if (cur >= text.length || isHardUrlEnd(text[cur]!)) break;
        if (sawLineBreak) {
            if (
                hasMultiLineUrlContinuation(text, cur, hasPathOrQuery, inQueryOrMagnet, inQueryParamName, caches.line) ||
                hasWrappedSplitKey(text, trailingAlnumRun(text, wsPos, bodyStart), cur, true, caches.split)
            ) {
                const reach = Math.max(caches.line.continueUntil, caches.split.keyEnd, cur + 1);
                cache.start = wsEnd;
                cache.end = reach;
                cache.continueUntil = reach;
                return true;
            }
            cur = wsPos;
            break;
        }
    }

    cache.start = wsEnd;
    cache.end = Math.max(cur, wsEnd + 1);
    cache.continueUntil = -1;
    return false;
}

/**
 * Checks whether a URL scan should continue across a whitespace run
 * (`[wsStart, wsEnd)`) that contains dropped whitespace (`\t`, `\r`, `\n`),
 * possibly adjacent to kept whitespace (`\f`, `\v`, `\u00a0`). Strictly O(n)
 * amortized via monotonic caches.
 */
function hasMixedKeptPathContinuation(
    text: string,
    bodyStart: number,
    wsStart: number,
    wsEnd: number,
    tokenEnd: number,
    isSingleToken: boolean,
    hasDeeperPath: boolean
): boolean {
    if (isMarkdownHeadingAt(text, wsEnd) || isMarkdownBulletAt(text, wsEnd)) return false;
    for (let p = wsStart; p < wsEnd; p += 1) {
        if (text[p] === '\f' || text[p] === '\v') return true;
    }
    const prev = wsStart > bodyStart ? text[wsStart - 1]! : '';
    const afterSlash = prev === '/' || prev === '\\' || UNICODE_SLASH.test(prev);
    const closedByPunct = tokenEnd > wsEnd && TRAILING.has(text[tokenEnd - 1]!);
    return afterSlash && (isSingleToken || closedByPunct || hasDeeperPath);
}

function shouldContinueAcrossDroppedWs(
    text: string,
    bodyStart: number,
    authBegin: number,
    wsStart: number,
    wsEnd: number,
    hasLineBreak: boolean,
    hasKept: boolean,
    hasPathOrQuery: boolean,
    hasDeeperPath: boolean,
    inQueryOrMagnet: boolean,
    inQueryParamName: boolean,
    kind: CandidateKind,
    caches: ScanCaches
): boolean {
    if (wsEnd >= text.length) return false;
    const next = text[wsEnd]!;
    if (isHardUrlEnd(next)) return false;

    const limit = Math.min(text.length, wsEnd + MAX_URL_LENGTH);
    let tokenEnd = wsEnd;
    while (tokenEnd < limit) {
        const c = text[tokenEnd]!;
        if (isHardUrlEnd(c) || isDroppedWs(c) || isKeptWs(c)) break;
        tokenEnd += 1;
    }
    const truncatedAtLimit = tokenEnd === limit && limit < text.length && !isHardUrlEnd(text[tokenEnd]!) && !isDroppedWs(text[tokenEnd]!) && !isKeptWs(text[tokenEnd]!);
    const nextToken = text.slice(wsEnd, tokenEnd);

    // Never merge a fresh URL into the previous URL.
    if (startsFreshUrl(nextToken, text, tokenEnd)) return false;

    const info = inspectToken(text, wsEnd, tokenEnd);
    const isSingleTokenLine = tokenEnd === text.length || isDroppedWs(text[tokenEnd]!) || isKeptWs(text[tokenEnd]!);
    const prevRun = trailingAlnumRun(text, wsStart, bodyStart);
    const nextRun = leadingAlnumRun(text, wsEnd);

    // A percent escape split across tab/CR/LF (`%3\t8`, `%\t38`, `%\n3\n8`) must always continue.
    if (wsStart > bodyStart && isHexDigit(next)) {
        let p = wsStart - 1;
        while (p >= bodyStart && isDroppedWs(text[p]!)) p -= 1;
        if (p >= bodyStart) {
            const prev1 = text[p]!;
            if (prev1 === '%') return true;
            if (isHexDigit(prev1)) {
                p -= 1;
                while (p >= bodyStart && isDroppedWs(text[p]!)) p -= 1;
                if (p >= bodyStart && text[p] === '%') return true;
            }
        }
    }

    // Tabs on the same line: continue when right after `://`, an unfinished URL
    // delimiter, a split passkey, or any tab-chained token carrying URL structure
    // (preserving tab-delimited status tables like `https://host/\t200 OK` and
    // `https://example.com/x\tcolumn2\tcolumn3`).
    if (!hasLineBreak) {
        if (wsStart <= authBegin) return true;
        if (wsStart > bodyStart) {
            const prev = text[wsStart - 1]!;
            if (prev === '?' || prev === '&' || prev === '=' || prev === '@' || UNICODE_SLASH.test(prev)) return true;
            if (wsStart >= bodyStart + 9 && UNICODE_SLASH_OR_ENCODED.test(text.slice(wsStart - 9, wsStart))) return true;
        }
        if (inQueryOrMagnet && (info.sawQuery || (inQueryParamName && info.sawAssign) || info.sawPercentHex || HAS_PASSKEY_RUN.test(nextToken))) {
            return true;
        }
        if (hasKept && hasPathOrQuery && hasMixedKeptPathContinuation(text, bodyStart, wsStart, wsEnd, tokenEnd, isSingleTokenLine, hasDeeperPath)) {
            return true;
        }
        if (hasWrappedSplitKey(text, prevRun, wsEnd, false, caches.split)) return true;
        return hasTabUrlContinuation(text, bodyStart, wsStart, wsEnd, hasPathOrQuery, inQueryOrMagnet, inQueryParamName, caches);
    }

    // Across a line break, Markdown headings (`# Heading`, `##\tHeading details`,
    // `#\tHeading? fine`) and bullets (`- item`) always terminate the URL.
    if (isMarkdownHeadingAt(text, wsEnd) || isMarkdownBulletAt(text, wsEnd)) return false;

    if (hasKept && hasPathOrQuery && hasMixedKeptPathContinuation(text, bodyStart, wsStart, wsEnd, tokenEnd, isSingleTokenLine, hasDeeperPath)) {
        return true;
    }

    // Unfinished URL delimiters or Unicode slashes immediately before the line break
    // (checked BEFORE `truncatedAtLimit` so `?token=\n` + 2049 chars + `SECRET` is caught).
    if (wsStart > bodyStart) {
        const prev = text[wsStart - 1]!;
        if (prev === '?' || prev === '&' || prev === '=' || prev === '@' || UNICODE_SLASH.test(prev)) return true;
        if (wsStart >= bodyStart + 9 && UNICODE_SLASH_OR_ENCODED.test(text.slice(wsStart - 9, wsStart))) return true;
        if (prev === ':' && kind !== 'magnet' && info.sawAt) return true;
    }

    // An overlong (>2048-char) token after a line break delegates to the unbounded
    // monotonic lookahead so trailing `?apikey=`, `/<KEY>`, or `@host` are not missed.
    if (truncatedAtLimit) {
        return hasMultiLineUrlContinuation(text, wsEnd, hasPathOrQuery, inQueryOrMagnet, inQueryParamName, caches.line);
    }

    // Right after `://`, `:/`, `:\` or `magnet:?` (`https://\ntracker.example/KEY`),
    // or while still scanning a split hostname (`https:exa\nmple.test/secret`).
    if (wsStart <= authBegin || !hasPathOrQuery) {
        if (
            info.sawPathSlash ||
            info.sawQuery ||
            (inQueryParamName && info.sawAssign) ||
            info.sawPercentHex ||
            HAS_PASSKEY_RUN.test(nextToken)
        ) {
            return true;
        }
        if (info.sawAt && (isSingleTokenLine || info.sawPathSlash || info.sawQuery || (info.sawDot && next !== '@'))) {
            return true;
        }
        if (wsStart <= authBegin && info.sawDot) return true;
    }

    // Immediate URL structural starters on the next line.
    if (next === '?' || next === '&') return true;
    if (next === '=' && inQueryParamName) return true;
    if (next === '@' && (isSingleTokenLine || (!hasPathOrQuery && (info.sawPathSlash || info.sawQuery)))) return true;
    if ((next === '/' || next === '\\') && wsEnd + 1 < text.length && !isHardUrlEnd(text[wsEnd + 1]!)) {
        if (isSingleTokenLine || info.sawQuery || (inQueryOrMagnet && info.sawAssign) || info.sawPercentHex || HAS_PASSKEY_RUN.test(nextToken)) {
            return true;
        }
    }
    if (
        next === '#' &&
        wsEnd + 1 < text.length &&
        !isHardUrlEnd(text[wsEnd + 1]!) &&
        (isSingleTokenLine || info.sawQuery || info.sawAssign || info.sawPathSlash || HAS_PASSKEY_RUN.test(nextToken))
    ) {
        return true;
    }
    if (next === ':' && wsEnd + 1 < text.length && (isDigit(text[wsEnd + 1]!) || info.sawAt)) return true;

    // URL query/userinfo/percent structure inside the next token.
    if (info.sawQuery || info.sawPercentHex) return true;
    if (info.sawAt && isSingleTokenLine) return true;
    if (
        inQueryParamName &&
        info.sawAssign &&
        (isSingleTokenLine || /^[a-z0-9_.-]+=(?:https?%3a|[0-9a-z_-]{6,})/i.test(nextToken))
    ) {
        return true;
    }

    // A single-token path continuation (`https://example.test/a\nb/EXAMPLE_TOKEN`)
    // or mixed kept+dropped whitespace inside a query/magnet (`?token=first\u00a0\nEXAMPLE_TOKEN`).
    if (isSingleTokenLine && nextToken.length > 0) {
        if (hasPathOrQuery && info.sawPathSlash) return true;
        if (inQueryOrMagnet && hasKept) return true;
    }

    // Passkey on the next line, or split across line breaks.
    if (HAS_PASSKEY_RUN.test(nextToken)) return true;
    if (looksLikeSplitKeyTail(prevRun, nextRun, isSingleTokenLine)) return true;
    if (wsEnd < caches.split.keyEnd) return true;

    if (isSingleTokenLine && nextToken.length > 0) {
        if (
            hasPathOrQuery &&
            prevRun.length > 0 &&
            nextRun === nextToken &&
            /^[0-9a-f]+$/i.test(prevRun) &&
            /^[0-9a-f]+$/i.test(nextRun) &&
            prevRun.length + nextRun.length >= 16
        ) {
            return true;
        }
        if (hasWrappedSplitKey(text, prevRun, wsEnd, true, caches.split)) {
            return true;
        }
        if (hasMultiLineUrlContinuation(text, wsEnd, hasPathOrQuery, inQueryOrMagnet, inQueryParamName, caches.line)) {
            return true;
        }
    }

    return false;
}

/**
 * Monotonic O(n) lookahead across consecutive kept-whitespace-separated tokens
 * (`\f`, `\v`, `\u00a0`, etc.), also following any subsequent dropped whitespace
 * (`\t`, `\r`, `\n`), catching paths like `/announce\vfoo\vKEY/announce`,
 * `/announce\u00a0foo\n?apikey=KEY`, and non-special opaque hosts like
 * `udp://tracker\f.example\n/announce?passkey=KEY` while preserving
 * `See https://example.com/docs\u00a0for details` and `saved to smb://storage.example.test\u00a0today`.
 */
function hasKeptUrlContinuation(
    text: string,
    bodyStart: number,
    wsStart: number,
    wsEnd: number,
    hasPathOrQuery: boolean,
    inQueryOrMagnet: boolean,
    inQueryParamName: boolean,
    caches: ScanCaches
): boolean {
    const cache = caches.kept;
    if (wsEnd >= cache.start && wsEnd < cache.end) {
        return wsEnd < cache.continueUntil;
    }

    const prevRun = trailingAlnumRun(text, wsStart, bodyStart);
    let cur = wsEnd;
    let firstSeg = true;
    while (cur < text.length) {
        let tokEnd = cur;
        while (tokEnd < text.length && !isHardUrlEnd(text[tokEnd]!) && !isDroppedWs(text[tokEnd]!) && !isKeptWs(text[tokEnd]!)) {
            tokEnd += 1;
        }
        if (tokEnd === cur) break;
        const seg = text.slice(cur, tokEnd);
        if (startsFreshUrl(seg, text, tokEnd)) break;

        const isSingleToken = tokEnd === text.length || isDroppedWs(text[tokEnd]!) || isKeptWs(text[tokEnd]!);
        const info = inspectToken(text, cur, tokEnd);
        const firstCh = seg[0]!;
        const hasEvidence =
            info.sawQuery ||
            (inQueryParamName && info.sawAssign) ||
            info.sawAt ||
            info.sawPathSlash ||
            info.sawPercentHex ||
            firstCh === '#' ||
            (firstCh === ':' && seg.length > 1 && isDigit(seg[1]!)) ||
            HAS_PASSKEY_RUN.test(seg) ||
            (firstSeg && looksLikeSplitKeyTail(prevRun, leadingAlnumRun(text, cur), isSingleToken));

        if (hasEvidence) {
            cache.start = wsEnd;
            cache.end = tokEnd;
            cache.continueUntil = tokEnd;
            return true;
        }
        firstSeg = false;
        if (tokEnd >= text.length || (!isKeptWs(text[tokEnd]!) && !isDroppedWs(text[tokEnd]!))) break;
        let sawLineBreak = false;
        const wsPos = tokEnd;
        cur = tokEnd;
        while (cur < text.length && (isKeptWs(text[cur]!) || isDroppedWs(text[cur]!))) {
            if (text[cur] === '\r' || text[cur] === '\n') sawLineBreak = true;
            cur += 1;
        }
        if (cur >= text.length || isHardUrlEnd(text[cur]!)) break;
        if (sawLineBreak) {
            if (
                hasMultiLineUrlContinuation(text, cur, hasPathOrQuery, inQueryOrMagnet, inQueryParamName, caches.line) ||
                hasWrappedSplitKey(text, trailingAlnumRun(text, wsPos, bodyStart), cur, true, caches.split)
            ) {
                const reach = Math.max(caches.line.continueUntil, caches.split.keyEnd, cur + 1);
                cache.start = wsEnd;
                cache.end = reach;
                cache.continueUntil = reach;
                return true;
            }
            cur = wsPos;
            break;
        }
    }

    cache.start = wsEnd;
    cache.end = Math.max(cur, wsEnd + 1);
    cache.continueUntil = -1;
    return false;
}

/**
 * Checks whether a URL scan should continue across kept-only whitespace
 * (`\f`, `\v`, `\u00a0`, `\u2028`, `\u2029`, etc.).
 *
 * - Inside a special-scheme authority (`!hasPathOrQuery && isSpecialScheme`):
 *   WHATWG forbids kept whitespace in special domain hostnames, so only
 *   continue when an `@` follows before the next authority delimiter (valid
 *   userinfo such as `https:u:p\fword@example.test/KEY`), using a monotonic
 *   cache so repeated kept whitespace stays strictly linear (even when
 *   userinfo exceeds `MAX_URL_LENGTH`, handing off to the overlong safeguard).
 * - Inside a non-special opaque authority (`udp://tracker\f.example/KEY`) or
 *   inside a path (`/announce\vfoo\vKEY/announce`): continue when kept-ws
 *   chained tokens carry URL structure or a passkey.
 * - Inside a query, fragment or magnet: always continue (except stop before
 *   multi-word prose after visual line separators `\u2028`/`\u2029` when it
 *   has no URL structure).
 */
function shouldContinueAcrossKeptWs(
    text: string,
    bodyStart: number,
    wsStart: number,
    wsEnd: number,
    hasPathOrQuery: boolean,
    hasDeeperPath: boolean,
    inQueryOrMagnet: boolean,
    inQueryParamName: boolean,
    isSpecialScheme: boolean,
    caches: ScanCaches
): boolean {
    if (wsEnd >= text.length) return false;
    const next = text[wsEnd]!;
    if (isHardUrlEnd(next) || isDroppedWs(next)) return false;

    const limit = Math.min(text.length, wsEnd + MAX_URL_LENGTH);

    if (!hasPathOrQuery && isSpecialScheme) {
        const atCache = caches.at;
        if (wsEnd < atCache.start || wsEnd >= atCache.end) {
            let p = wsEnd;
            let foundAt = -1;
            while (p < text.length) {
                const c = text[p]!;
                if (isHardUrlEnd(c) || c === '/' || c === '\\' || c === '?' || c === '#' || UNICODE_SLASH.test(c)) {
                    break;
                }
                if (c === '@') {
                    foundAt = p;
                    break;
                }
                p += 1;
            }
            atCache.start = wsEnd;
            atCache.end = p + 1;
            atCache.foundAt = foundAt;
        }
        return atCache.foundAt >= wsEnd;
    }

    if (inQueryOrMagnet) {
        const isLineSep = text[wsStart] === '\u2028' || text[wsStart] === '\u2029';
        if (!isLineSep) return true;
        let tokenEnd = wsEnd;
        let sawUrl = false;
        while (tokenEnd < limit) {
            const c = text[tokenEnd]!;
            if (isHardUrlEnd(c) || isDroppedWs(c) || isKeptWs(c)) break;
            if (c === '?' || c === '&' || c === '=' || c === '@' || c === '/' || c === '\\' || c === '%') sawUrl = true;
            tokenEnd += 1;
        }
        if (sawUrl) return true;
        const tok = text.slice(wsEnd, tokenEnd);
        if (HAS_PASSKEY_RUN.test(tok)) return true;
        const isSingleToken = tokenEnd === text.length || text[tokenEnd] !== ' ';
        if (looksLikeSplitKeyTail(trailingAlnumRun(text, wsStart, bodyStart), leadingAlnumRun(text, wsEnd), isSingleToken)) {
            return true;
        }
        return isSingleToken;
    }

    // C0 form feed / vertical tab inside a path never separates prose words, while
    // WHATWG URL parsing percent-encodes them (%0C / %0B) and keeps what follows.
    // Similarly, kept whitespace immediately after a path separator (`.../announce/\u00a0key`)
    // continues into the next path segment when followed by a path token rather than prose.
    if (hasPathOrQuery) {
        let hasC0Kept = false;
        for (let p = wsStart; p < wsEnd; p += 1) {
            if (text[p] === '\f' || text[p] === '\v') {
                hasC0Kept = true;
                break;
            }
        }
        const prevChar = wsStart > bodyStart ? text[wsStart - 1]! : '';
        const afterSlash = prevChar === '/' || prevChar === '\\' || UNICODE_SLASH.test(prevChar);
        if ((hasC0Kept || afterSlash) && !isMarkdownHeadingAt(text, wsEnd) && !isMarkdownBulletAt(text, wsEnd)) {
            let tokEnd = wsEnd;
            while (tokEnd < limit && !isHardUrlEnd(text[tokEnd]!) && !isDroppedWs(text[tokEnd]!) && !isKeptWs(text[tokEnd]!)) {
                tokEnd += 1;
            }
            if (tokEnd > wsEnd && !startsFreshUrl(text.slice(wsEnd, tokEnd), text, tokEnd)) {
                if (hasC0Kept) return true;
                const isSingleToken = tokEnd === text.length || text[tokEnd] !== ' ';
                const closedByPunct = TRAILING.has(text[tokEnd - 1]!);
                if (isSingleToken || closedByPunct || hasDeeperPath) return true;
            }
        }
    }

    return hasKeptUrlContinuation(text, bodyStart, wsStart, wsEnd, hasPathOrQuery, inQueryOrMagnet, inQueryParamName, caches);
}

/**
 * Checks whether a no-slash special-scheme candidate (`https:host/key`) has
 * enough evidence to be treated as a URL rather than ordinary text (`HTTP:404`,
 * `http:8080`, `FTP:Archive.mkv`, `https:1.2/docs`, `https:1.2.3/docs`).
 */
function hasLooseBareEvidence(
    compact: string,
    parsed: NonNullable<ReturnType<typeof parseSafeUrl>>
): boolean {
    const { url, hasUnicodeSlash, writtenHost } = parsed;
    if (url.hostname === '') return false;

    const colon = compact.indexOf(':');
    const rest = compact.slice(colon + 1);
    const writtenLower = writtenHost.toLowerCase();
    const parsedLower = url.hostname.toLowerCase();

    const hasStrongEvidence =
        url.username !== '' ||
        url.password !== '' ||
        hasUnicodeSlash ||
        /[?#]/.test(rest) ||
        maskedHost(url.hostname) !== parsedLower ||
        maskPasskeyRunsAcrossPercent(writtenHost) !== writtenHost ||
        HAS_PASSKEY_RUN.test(rest) ||
        maskPasskeyRunsAcrossPercent(rest) !== rest;
    if (hasStrongEvidence) return true;

    // With only a path (`/docs`, `\key`), reject shorthand numeric/version hosts
    // such as `https:1.2/docs` and `https:1.2.3/docs`, while keeping ordinary
    // hostnames, IDN hosts, hex/4-part/32-bit decimal IPv4 and IPv6 literals.
    if (!/[/\\]/.test(rest)) return false;
    if (SHORTHAND_NUMERIC_HOST.test(writtenLower) && !PASSKEY_RUN.test(writtenLower) && url.port === '') return false;
    return true;
}

/**
 * Validates a `loose-bare` candidate's authority in bounded time BEFORE any
 * unbounded forward scan of the path/query, preventing quadratic re-scans or
 * CPU amplification on hostile inputs (`'http:bad%zz/'.repeat(n)`,
 * `('ws:'.repeat(675) + '@[1/').repeat(200)`, `'ws:@1/'.repeat(340)`).
 */
function validateLooseBareAuthority(
    text: string,
    scheme: string,
    bodyStart: number,
    tokenEnd: number,
    nonTrailingEnd: number,
    hasUserinfoBeforeDelim: boolean,
    atHostValid: boolean,
    nextAuthDelim: number,
    hasShorthandTailEvidence: (start: number) => boolean
): boolean {
    const authLimit = Math.min(tokenEnd, nextAuthDelim);
    if (hasUserinfoBeforeDelim) {
        // Non-empty userinfo before `@`, and the host after the last `@` was
        // already validated once monotonically (`atHostValid`).
        return atHostValid;
    }

    const trailingStartsAt = authLimit >= tokenEnd ? nonTrailingEnd : authLimit;

    // Fast syntactic scan of the authority prefix before invoking URL.parse.
    // Because at most one `:` is allowed outside `[...]`, every character in
    // `text` is visited at most twice across all `loose-bare` candidates even
    // for overlong authorities (`https:example.test:000...443/KEY`), and stopping
    // when `!inBracket && i >= trailingStartsAt && TRAILING.has(ch)` avoids any
    // quadratic trailing-punctuation rescan on `'http:'.repeat(n) + ']'` or `.`.
    let i = text[bodyStart] === '@' ? bodyStart + 1 : bodyStart;
    let inBracket = false;
    let closedBracket = false;
    let sawColon = false;
    let rawAuth = '';
    let nonWsCount = 0;

    while (i < authLimit) {
        const ch = text[i]!;
        if (!inBracket && i >= trailingStartsAt && (TRAILING.has(ch) || isDroppedWs(ch))) {
            break;
        }
        if (isDroppedWs(ch)) {
            i += 1;
            continue;
        }
        if (isHardUrlEnd(ch) || isKeptWs(ch)) break;
        if (ch === '/' || ch === '\\' || ch === '?' || ch === '#' || UNICODE_SLASH.test(ch)) break;

        if (inBracket) {
            if (ch === ']') {
                inBracket = false;
                closedBracket = true;
            } else if (!isHexDigit(ch) && ch !== ':' && ch !== '.') {
                return false;
            }
        } else if (ch === '[') {
            if (nonWsCount > 0 || closedBracket) return false;
            inBracket = true;
        } else if (ch === ']') {
            return false;
        } else if (ch === ':') {
            if (sawColon) return false;
            sawColon = true;
        } else if (sawColon) {
            if (!isDigit(ch)) return false;
        } else if (isForbiddenLooseHostChar(ch)) {
            return false;
        }
        nonWsCount += 1;
        if (rawAuth.length <= MAX_URL_LENGTH) rawAuth += ch;
        i += 1;
    }

    if (inBracket) return false;
    if (nonWsCount === 0) return false;

    // An overlong syntactically valid authority (`https:example.test:000...443/KEY`,
    // `https:example.test\t\t.../KEY`, `https:a.a....example/KEY`) hands off to
    // the main loop's overlong `(a URL, left out)` safeguard.
    if (authLimit - bodyStart > MAX_URL_LENGTH) {
        return i < tokenEnd || nonWsCount > MAX_URL_LENGTH;
    }

    const authClean = rawAuth;

    // Fast O(1) path for shorthand numeric hosts (`1.2`, `1.2.3`, `404`, `256.0`)
    // before invoking URL.parse.
    if (SHORTHAND_NUMERIC_HOST.test(authClean) && !PASSKEY_RUN.test(authClean)) {
        if (!isValidShorthandIpv4(authClean)) return false;
        if (i >= tokenEnd || (authLimit >= tokenEnd && i >= trailingStartsAt)) return false;
        const delim = text[i]!;
        if (delim === '?' || delim === '#' || UNICODE_SLASH.test(delim)) return true;
        if (delim === '/' || delim === '\\') return hasShorthandTailEvidence(i);
        return false;
    }

    // Validate the authority itself via parseSafeUrl (bounded to <= MAX_URL_LENGTH).
    const authParsed = parseSafeUrl(`${scheme}://${authClean}`);
    if (authParsed === null || authParsed.url.hostname === '') return false;

    if (
        authParsed.hasUnicodeSlash ||
        authParsed.url.username !== '' ||
        authParsed.url.password !== '' ||
        maskedHost(authParsed.url.hostname) !== authParsed.url.hostname.toLowerCase() ||
        maskPasskeyRunsAcrossPercent(authParsed.writtenHost) !== authParsed.writtenHost
    ) {
        return true;
    }

    // No delimiter after authority -> cannot satisfy loose-bare (e.g. `FTP:Archive.mkv`, `HTTP:404`).
    if (i >= tokenEnd || (authLimit >= tokenEnd && i >= trailingStartsAt)) return false;
    const delim = text[i]!;
    if (delim === '?' || delim === '#' || UNICODE_SLASH.test(delim)) return true;
    if (delim === '/' || delim === '\\') {
        const hostLower = authParsed.writtenHost.toLowerCase();
        if (SHORTHAND_NUMERIC_HOST.test(hostLower) && !PASSKEY_RUN.test(hostLower) && authParsed.url.port === '') {
            return hasShorthandTailEvidence(i);
        }
        return true;
    }
    return false;
}

/**
 * Formats one matched non-magnet URL as its scheme and masked host, or returns
 * `undefined` when it is already bare and unchanged (so the caller keeps the
 * original text).
 */
function formatUrl(raw: string, kind: Exclude<CandidateKind, 'magnet'>, keepTrailing: boolean, tail: string): string | undefined {
    const compact = raw.replace(/[\t\r\n]+/g, '');
    const parsed = parseSafeUrl(compact);
    if (parsed === null) {
        if (kind === 'loose-bare') {
            if (UNICODE_SLASH_OR_ENCODED.test(compact) && URL.parse(compact) !== null) {
                return keepTrailing ? `(a URL, left out)${tail}` : '(a URL, left out)';
            }
            return undefined;
        }
        return keepTrailing ? `(a URL, left out)${tail}` : '(a URL, left out)';
    }

    if (kind === 'loose-bare' && !hasLooseBareEvidence(compact, parsed)) {
        return undefined;
    }

    const { url, hasUnicodeSlash, writtenHost } = parsed;
    if (url.hostname === '') {
        if (kind === 'loose-bare' || kind === 'loose-slash') return undefined;
        if (url.protocol === 'file:') {
            const suffix = keepTrailing ? tail.replace(/^\.+/, '') : '';
            return `file:///...${suffix}`;
        }
        return keepTrailing ? `(a URL, left out)${tail}` : '(a URL, left out)';
    }

    const host = maskedHost(url.hostname);
    // Left as written only when it is a standard `scheme://` URL with nothing
    // beyond the authority and an optional slash, no credentials, no Unicode
    // slash, no host normalisation (such as percent-encoding or zero-padded IPv4),
    // and no passkey-like runs in the authority or parsed host.
    const authority = kind === 'standard' ? BARE_URL.exec(raw)?.[1] : undefined;
    if (
        authority !== undefined &&
        !hasUnicodeSlash &&
        url.username === '' &&
        url.password === '' &&
        writtenHost.toLowerCase() === url.hostname.toLowerCase() &&
        maskPasskeyRunsAcrossPercent(authority) === authority &&
        host === url.hostname.toLowerCase()
    ) {
        if (keepTrailing) return undefined;
        // Keep `scrubErrorUrls` idempotent on its own `scheme://host/...` placeholder.
        if (raw.endsWith('/') && tail === '...') return `${raw}...`;
        return raw;
    }

    const port = url.port === '' ? '' : `:${url.port}`;
    // In prose mode, the placeholder already ends in dots, so a sentence's own
    // full stop is not doubled onto them.
    const suffix = keepTrailing ? tail.replace(/^\.+/, '') : '';
    return `${url.protocol}//${host}${port}/...${suffix}`;
}

/**
 * Core linear scanner shared by `scrubUrls`, `scrubErrorUrls` and `shownValue`.
 * When `detectOnly` is true, returns `'1'` as soon as a URL or magnet is found
 * and `''` otherwise.
 */
function scanText(text: string, opts: { keepTrailing: boolean; detectOnly: boolean }): string {
    const { keepTrailing, detectOnly } = opts;
    let out = '';
    let copied = 0;
    let searchFrom = 0;

    // Monotonic cursors for O(1) loose-bare authority checks and wrapped-key lookahead.
    let cachedTokenEnd = -1;
    let cachedNonTrailingEnd = -1;
    let cachedNextAuthDelim = -1;
    let cachedLastAtBeforeDelim = -1;
    let cachedAtHostValid = false;
    let cachedNoShorthandTailUntil = -1;
    const tokenCaches = makeScanCaches();
    const mainCaches = makeScanCaches();

    const hasShorthandTailEvidence = (from: number, candidateStart: number): boolean => {
        if (cachedTokenEnd - candidateStart > MAX_URL_LENGTH) return true;
        const tailEnd = Math.min(cachedTokenEnd, from + MAX_URL_LENGTH);
        if (tailEnd <= cachedNoShorthandTailUntil) return false;
        const scanStart = Math.max(from, cachedNoShorthandTailUntil - 64);
        const sample = text.slice(scanStart, tailEnd).replace(/[\t\r\n]+/g, '');
        if (/[?#]/.test(sample) || HAS_PASSKEY_RUN.test(sample) || maskPasskeyRunsAcrossPercent(sample) !== sample) {
            return true;
        }
        cachedNoShorthandTailUntil = tailEnd;
        return false;
    };

    while (searchFrom < text.length) {
        const colon = text.indexOf(':', searchFrom);
        if (colon === -1) break;

        // Peek past dropped whitespace after `:` first so scheme recovery knows
        // whether `://` follows.
        let sepStart = colon + 1;
        while (sepStart < text.length && isDroppedWs(text[sepStart]!)) sepStart += 1;
        if (sepStart >= text.length) {
            searchFrom = colon + 1;
            continue;
        }

        let afterFirstSlash = -1;
        if (text[sepStart] === '/') {
            let p = sepStart + 1;
            while (p < text.length && isDroppedWs(text[p]!)) p += 1;
            if (p < text.length && text[p] === '/') afterFirstSlash = p;
        }

        const foundScheme = findSchemeBeforeColon(text, colon, copied, afterFirstSlash !== -1);
        if (foundScheme === null) {
            searchFrom = colon + 1;
            continue;
        }
        const { start, scheme } = foundScheme;

        let kind: CandidateKind | null = null;
        let bodyStart = sepStart;

        if (scheme === 'magnet') {
            // WHATWG accepts kept whitespace (`\v`, `\f`, `\u00a0`) in a magnet's
            // opaque path before `?xt=...` (e.g. `magnet:\v?xt=...`, `magnet:\n\f?xt=...`).
            let mq = sepStart;
            while (mq < text.length && (isDroppedWs(text[mq]!) || isKeptWs(text[mq]!))) mq += 1;
            if (mq < text.length && text[mq] === '?') {
                kind = 'magnet';
                bodyStart = mq + 1;
            }
        }
        if (kind === null && afterFirstSlash !== -1) {
            kind = 'standard';
            bodyStart = afterFirstSlash + 1;
        } else if (
            kind === null &&
            SPECIAL_SCHEMES.has(scheme) &&
            (text[sepStart] === '/' || text[sepStart] === '\\' || isUnicodeSlashAt(text, sepStart))
        ) {
            kind = 'loose-slash';
            bodyStart = sepStart + 1;
        } else if (kind === null && SPECIAL_SCHEMES.has(scheme) && !isHardUrlEnd(text[sepStart]!)) {
            if (!isKeptWs(text[sepStart]!)) {
                kind = 'loose-bare';
                bodyStart = sepStart;
            } else {
                // WHATWG accepts kept and dropped whitespace inside userinfo immediately after `:`
                // (e.g. `https:\f\tuser:KEY@example.test`), when `@` follows before a delimiter.
                let afterKept = sepStart;
                while (afterKept < text.length && (isKeptWs(text[afterKept]!) || isDroppedWs(text[afterKept]!))) {
                    afterKept += 1;
                }
                if (shouldContinueAcrossKeptWs(text, sepStart, sepStart, afterKept, false, false, false, false, true, tokenCaches)) {
                    kind = 'loose-bare';
                    bodyStart = sepStart;
                }
            }
        }

        if (kind === null) {
            searchFrom = colon + 1;
            continue;
        }

        const isSpecialScheme = SPECIAL_SCHEMES.has(scheme);

        // For loose-bare candidates, validate the authority in bounded time using
        // monotonic cursors BEFORE any unbounded forward scan.
        if (kind === 'loose-bare') {
            if (colon >= cachedTokenEnd) {
                let te = bodyStart;
                let tokHasPath = false;
                let tokFirstPathSlash = -1;
                let tokInQuery = false;
                let tokInQueryParamName = false;
                while (te < text.length) {
                    const c = text[te]!;
                    if (isHardUrlEnd(c)) break;
                    if (isDroppedWs(c) || isKeptWs(c)) {
                        const wsStart = te;
                        let hasDropped = false;
                        let hasKept = false;
                        let hasLineBreak = false;
                        while (te < text.length && (isDroppedWs(text[te]!) || isKeptWs(text[te]!))) {
                            if (isDroppedWs(text[te]!)) {
                                hasDropped = true;
                                if (text[te] === '\r' || text[te] === '\n') hasLineBreak = true;
                            } else {
                                hasKept = true;
                            }
                            te += 1;
                        }
                        if (hasLineBreak && /^(?:https?|wss?|ftp):/i.test(text.slice(te, te + 6))) {
                            te = wsStart;
                            break;
                        }
                        const cont = hasDropped
                            ? shouldContinueAcrossDroppedWs(text, bodyStart, bodyStart, wsStart, te, hasLineBreak, hasKept, tokHasPath, tokFirstPathSlash !== -1 && wsStart - 1 > tokFirstPathSlash, tokInQuery, tokInQueryParamName, kind, tokenCaches)
                            : shouldContinueAcrossKeptWs(text, bodyStart, wsStart, te, tokHasPath, tokFirstPathSlash !== -1 && wsStart - 1 > tokFirstPathSlash, tokInQuery, tokInQueryParamName, isSpecialScheme, tokenCaches);
                        if (!cont) {
                            te = wsStart;
                            break;
                        }
                        continue;
                    }
                    if (c === '?' || c === '#') {
                        tokHasPath = true;
                        tokInQuery = true;
                        tokInQueryParamName = c === '?';
                    } else if (tokInQuery && c === '&') {
                        tokInQueryParamName = true;
                    } else if (tokInQuery && c === '=') {
                        tokInQueryParamName = false;
                    } else if (c === '/' || c === '\\' || UNICODE_SLASH.test(c)) {
                        tokHasPath = true;
                        if (tokFirstPathSlash === -1) tokFirstPathSlash = te;
                    }
                    te += 1;
                }
                cachedTokenEnd = te;
                // Precompute the start of trailing punctuation/dropped-ws ONCE per token
                // so `validateLooseBareAuthority` never rescans `.repeat(n)` or `]`.
                let nt = te;
                while (nt > bodyStart && (TRAILING.has(text[nt - 1]!) || isDroppedWs(text[nt - 1]!))) {
                    nt -= 1;
                }
                cachedNonTrailingEnd = nt;
            }

            if (cachedNextAuthDelim < bodyStart) {
                // Do not stop at kept whitespace: kept whitespace is valid inside
                // userinfo before `@` (`https:u:p\fword@example.test/KEY`).
                let d = bodyStart;
                let lastAt = -1;
                while (d < cachedTokenEnd) {
                    const c = text[d]!;
                    if (c === '/' || c === '\\' || c === '?' || c === '#' || UNICODE_SLASH.test(c)) break;
                    if (c === '@') lastAt = d;
                    d += 1;
                }
                cachedNextAuthDelim = d;
                cachedLastAtBeforeDelim = lastAt;
                if (lastAt !== -1) {
                    let hostPart = text.slice(lastAt + 1, d).replace(/[\t\r\n]+/g, '');
                    if (d >= cachedTokenEnd) {
                        let opens = 0;
                        let closes = 0;
                        for (let k = 0; k < hostPart.length; k += 1) {
                            if (hostPart[k] === '[') opens += 1;
                            else if (hostPart[k] === ']') closes += 1;
                        }
                        while (hostPart.length > 0 && TRAILING.has(hostPart[hostPart.length - 1]!)) {
                            if (hostPart[hostPart.length - 1] === ']') {
                                if (closes <= opens) break;
                                closes -= 1;
                            }
                            hostPart = hostPart.slice(0, -1);
                        }
                    }
                    if (hostPart.length === 0) {
                        // A raw Unicode slash right after `@` (`https:user:pw@\u2215KEY`)
                        // is still a valid WHATWG URL carrying credentials.
                        cachedAtHostValid = d < cachedTokenEnd && (UNICODE_SLASH.test(text[d]!) || isUnicodeSlashAt(text, d));
                    } else if (hostPart.length > MAX_URL_LENGTH) {
                        // Syntactically valid overlong host/port after `@` hands off to
                        // the main loop's overlong safeguard (`(a URL, left out)`).
                        let ok = true;
                        let inBr = false;
                        let closedBr = false;
                        let sawCol = false;
                        for (let k = 0; k < hostPart.length; k += 1) {
                            const hc = hostPart[k]!;
                            if (inBr) {
                                if (hc === ']') {
                                    inBr = false;
                                    closedBr = true;
                                } else if (!isHexDigit(hc) && hc !== ':' && hc !== '.') {
                                    ok = false;
                                    break;
                                }
                            } else if (hc === '[') {
                                if (k > 0 || closedBr) {
                                    ok = false;
                                    break;
                                }
                                inBr = true;
                            } else if (hc === ']') {
                                ok = false;
                                break;
                            } else if (hc === ':') {
                                if (sawCol) {
                                    ok = false;
                                    break;
                                }
                                sawCol = true;
                            } else if (sawCol) {
                                if (!isDigit(hc)) {
                                    ok = false;
                                    break;
                                }
                            } else if (isForbiddenLooseHostChar(hc)) {
                                ok = false;
                                break;
                            }
                        }
                        cachedAtHostValid = ok && !inBr;
                    } else if (UNICODE_SLASH_OR_ENCODED.test(hostPart)) {
                        cachedAtHostValid = URL.parse(`http://${hostPart}`) !== null;
                    } else {
                        const hostParsed = parseSafeUrl(`http://${hostPart}`);
                        cachedAtHostValid = hostParsed !== null && hostParsed.url.hostname !== '';
                    }
                } else {
                    cachedAtHostValid = false;
                }
            }

            // Require non-empty userinfo before `@` (`cachedLastAtBeforeDelim > bodyStart`)
            // so `ws:@1/` goes through the normal host evidence check.
            const hasUserinfoBeforeDelim =
                cachedLastAtBeforeDelim > bodyStart && cachedLastAtBeforeDelim < cachedNextAuthDelim;
            if (
                !validateLooseBareAuthority(
                    text,
                    scheme,
                    bodyStart,
                    cachedTokenEnd,
                    cachedNonTrailingEnd,
                    hasUserinfoBeforeDelim,
                    cachedAtHostValid,
                    cachedNextAuthDelim,
                    from => hasShorthandTailEvidence(from, start)
                )
            ) {
                searchFrom = colon + 1;
                continue;
            }
        }

        // Locate where the authority begins (WHATWG ignores any number of leading
        // `/` and `\` for special schemes such as `https:///user:pw@host/`).
        let authBegin = bodyStart;
        if (kind === 'loose-slash' || (kind === 'standard' && isSpecialScheme)) {
            while (authBegin < text.length && (text[authBegin] === '/' || text[authBegin] === '\\')) {
                authBegin += 1;
            }
        }

        // Forward scan to end of URL / magnet.
        let end = bodyStart;
        let hasPathOrQuery = kind === 'magnet';
        let firstPathSlash = -1;
        let inQueryOrMagnet = kind === 'magnet';
        let inQueryParamName = kind === 'magnet';
        let seenAuthorityChar = !isSpecialScheme || kind === 'magnet';
        let opens = 0;
        let closes = 0;

        while (end < text.length) {
            const ch = text[end]!;
            if (isHardUrlEnd(ch)) break;
            if (isDroppedWs(ch) || isKeptWs(ch)) {
                const wsStart = end;
                let hasDropped = false;
                let hasKept = false;
                let hasLineBreak = false;
                while (end < text.length && (isDroppedWs(text[end]!) || isKeptWs(text[end]!))) {
                    if (isDroppedWs(text[end]!)) {
                        hasDropped = true;
                        if (text[end] === '\r' || text[end] === '\n') hasLineBreak = true;
                    } else {
                        hasKept = true;
                    }
                    end += 1;
                }
                const cont = hasDropped
                    ? shouldContinueAcrossDroppedWs(text, bodyStart, authBegin, wsStart, end, hasLineBreak, hasKept, hasPathOrQuery, firstPathSlash !== -1 && wsStart - 1 > firstPathSlash, inQueryOrMagnet, inQueryParamName, kind, mainCaches)
                    : shouldContinueAcrossKeptWs(text, bodyStart, wsStart, end, hasPathOrQuery, firstPathSlash !== -1 && wsStart - 1 > firstPathSlash, inQueryOrMagnet, inQueryParamName, isSpecialScheme, mainCaches);
                if (!cont) {
                    end = wsStart;
                    break;
                }
                continue;
            }
            if (end >= authBegin) {
                if (ch === '?' || ch === '#') {
                    hasPathOrQuery = true;
                    inQueryOrMagnet = true;
                    inQueryParamName = ch === '?';
                    seenAuthorityChar = true;
                } else if (inQueryOrMagnet && ch === '&') {
                    inQueryParamName = true;
                } else if (inQueryOrMagnet && ch === '=') {
                    inQueryParamName = false;
                } else if (ch === '/' || ch === '\\') {
                    if (seenAuthorityChar) {
                        hasPathOrQuery = true;
                        if (firstPathSlash === -1) firstPathSlash = end;
                    } else {
                        authBegin = end + 1;
                    }
                } else if (UNICODE_SLASH.test(ch)) {
                    hasPathOrQuery = true;
                    if (firstPathSlash === -1) firstPathSlash = end;
                    seenAuthorityChar = true;
                } else {
                    seenAuthorityChar = true;
                }
            }
            if (ch === '[') opens += 1;
            else if (ch === ']') closes += 1;
            end += 1;
        }

        // Walk back trailing sentence or quote punctuation. A `]` that closes an
        // IPv6 host (`http://[2001:db8::1]`) is the URL's own, so one is taken
        // off only while there are more of them than `[`.
        let cut = end;
        while (cut > bodyStart && TRAILING.has(text[cut - 1]!)) {
            if (text[cut - 1] === ']') {
                if (closes <= opens) break;
                closes -= 1;
            }
            cut -= 1;
        }
        // Also trim any trailing dropped whitespace exposed by walking back.
        while (cut > bodyStart && isDroppedWs(text[cut - 1]!)) cut -= 1;

        const overlong = end - start > MAX_URL_LENGTH;

        // A bare `scheme://`, `https:/`, or `magnet:?` with nothing after it
        // names no address, unless what follows is too long to be one.
        if (cut <= authBegin && !overlong) {
            searchFrom = Math.max(colon + 1, end);
            continue;
        }

        if (kind === 'magnet') {
            if (detectOnly) return '1';
            const tail = keepTrailing ? text.slice(cut, end) : '';
            out += `${text.slice(copied, start)}(a magnet link, left out)${tail}`;
            copied = end;
            searchFrom = end;
            continue;
        }

        const tail = text.slice(cut, end);
        const raw = text.slice(start, cut);

        if (overlong) {
            if (detectOnly) return '1';
            out += `${text.slice(copied, start)}(a URL, left out)${keepTrailing ? tail : ''}`;
            copied = end;
            searchFrom = end;
            continue;
        }

        if (detectOnly) {
            // `standard` (`scheme://...`) and non-empty `loose-slash` (`https:/...`)
            // are unconditionally treated as URLs; `loose-bare` requires evidence.
            if (kind === 'standard' || kind === 'loose-slash') return '1';
            const compact = raw.replace(/[\t\r\n]+/g, '');
            const parsed = parseSafeUrl(compact);
            if (
                (parsed !== null && hasLooseBareEvidence(compact, parsed)) ||
                (parsed === null && UNICODE_SLASH_OR_ENCODED.test(compact) && URL.parse(compact) !== null)
            ) {
                return '1';
            }
            searchFrom = colon + 1;
            continue;
        }

        const formatted = formatUrl(raw, kind, keepTrailing, tail);
        if (formatted === undefined) {
            if (kind === 'loose-bare' || kind === 'loose-slash') {
                searchFrom = colon + 1;
                continue;
            }
            // Bare standard URL in `keepTrailing` mode: leave verbatim, advance past it.
            out += text.slice(copied, end);
            copied = end;
            searchFrom = end;
            continue;
        }

        out += text.slice(copied, start) + formatted;
        copied = end;
        searchFrom = end;
    }

    if (detectOnly) return '';
    return copied === 0 ? text : out + text.slice(copied);
}

/** The value as a refusal or an audit row may repeat it. */
export const shownValue = (value: string): string =>
    scanText(value, { keepTrailing: true, detectOnly: true }) !== '' ? '(a URL, left out)' : value;

/**
 * Free text with every URL cut down to its scheme and host, and every magnet
 * link removed. A tracker URL keeps its passkey in the path, the query or the
 * userinfo, so those never reach the audit log, whichever field of whichever
 * tool the URL was pasted into.
 */
export function scrubUrls(text: string): string {
    return scanText(text, { keepTrailing: true, detectOnly: false });
}

const SAFE_AT_HOST_SUFFIX = /^([^\s/?#@:]+(?::\d{1,5})?|\[[0-9a-f:.]+\](?::\d{1,5})?)$/i;

/** Scrubs the trailing argument of an undici whole-URL rejection prefix while preserving an already-scrubbed ` at <safeHost>` suffix. */
function scrubUndiciArgument(arg: string): string {
    const atIdx = arg.lastIndexOf(' at ');
    if (atIdx > 0) {
        const before = arg.slice(0, atIdx);
        const hostSuffix = arg.slice(atIdx + 4);
        if (
            (before === '(a URL, left out)' || (/^[a-z][a-z0-9+.-]*:\/\/[^\s]+\/\.\.\.$/i.test(before) && scrubWholeUrlValue(before) === before)) &&
            SAFE_AT_HOST_SUFFIX.test(hostSuffix) &&
            maskedHost(hostSuffix) === hostSuffix.toLowerCase()
        ) {
            return arg;
        }
    }
    return scrubWholeUrlValue(arg);
}

/**
 * Cuts every URL in a single transport error message or log line down to its
 * scheme and host. Undici messages carrying a whole-URL rejection prefix
 * (`Failed to parse URL from ...`, `Request cannot be constructed ...: ...`,
 * at index 0, after `<prefix>: `, or at the start of a later line) are scrubbed
 * as one raw URL value (consuming spaces, newlines and forged suffixes in O(n)),
 * and `getaddrinfo` DNS hostnames have passkeys masked.
 */
function scrubFreeErrorText(text: string): string {
    const dnsScrubbed = text.replace(
        /(getaddrinfo\s+[A-Z0-9_]+\s+)(\S+)/g,
        (_m, pfx: string, host: string) => `${pfx}${maskedHost(host)}`
    );
    return scanText(dnsScrubbed, { keepTrailing: false, detectOnly: false });
}

function hasColonSpaceBefore(text: string, idx: number): boolean {
    let p = idx - 1;
    if (p < 0 || !/\s/.test(text[p]!)) return false;
    while (p >= 0 && /\s/.test(text[p]!)) p -= 1;
    return p >= 0 && text[p] === ':';
}

export function scrubErrorUrls(text: string): string {
    let bestIdx = -1;
    let bestPrefix = '';
    for (const prefix of UNDICI_QUOTED_URL_PREFIXES) {
        let searchFrom = 0;
        while (searchFrom < text.length) {
            const idx = text.indexOf(prefix, searchFrom);
            if (idx === -1) break;
            if (bestIdx !== -1 && idx >= bestIdx) break;
            if (idx === 0 || text[idx - 1] === '\n' || hasColonSpaceBefore(text, idx)) {
                bestIdx = idx;
                bestPrefix = prefix;
                break;
            }
            searchFrom = idx + 1;
        }
    }
    if (bestIdx !== -1) {
        const before = bestIdx === 0 ? '' : scrubFreeErrorText(text.slice(0, bestIdx));
        return `${before}${bestPrefix}${scrubUndiciArgument(text.slice(bestIdx + bestPrefix.length))}`;
    }
    return scrubFreeErrorText(text);
}

const STACK_SIMPLE_SOURCE =
    /^(?:(?:file:\/\/\/(?:[A-Za-z]:)?|\/|[A-Za-z]:\\)[^?\s:=&]+:\d+:\d+|node:[^?\s()=:@&]+:\d+:\d+|\[eval\d*\]:\d+:\d+|<anonymous>(?::\d+:\d+)?|native)$/;

const STACK_FN_FORBIDDEN = /[=?&():]/;

function isValidStackFnName(fn: string): boolean {
    return fn !== '' && !STACK_FN_FORBIDDEN.test(fn);
}

function isValidStackSource(src: string, depth = 0): boolean {
    if (STACK_SIMPLE_SOURCE.test(src)) return true;
    if (depth >= 8 || !src.startsWith('eval at ')) return false;
    const comma = src.lastIndexOf(', ');
    if (comma === -1) return false;
    const tail = src.slice(comma + 2);
    if (!STACK_SIMPLE_SOURCE.test(tail)) return false;
    const head = src.slice('eval at '.length, comma);
    const open = head.indexOf(' (');
    if (open === -1 || !head.endsWith(')')) return false;
    const fn = head.slice(0, open);
    if (!isValidStackFnName(fn)) return false;
    return isValidStackSource(head.slice(open + 2, -1), depth + 1);
}

/**
 * Strictly linear-time V8 stack-frame recognizer (no backtracking regexes):
 * - `    at [async ]<fn> (<source>)`
 * - `    at [async ]<source>`
 * Supports `file:///...` (including `@scope/pkg` and parenthesised directory
 * names like `a(b)`), `node:...`, absolute paths, `[eval]` / nested
 * `eval at ...`, `<anonymous>`, and `native`, and CRLF line endings, while
 * rejecting any embedded non-`file:///` URLs (`file:///x/https://...`),
 * query/auth syntax, or forged frames.
 */
function isStackFrameLine(rawLine: string): boolean {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    let i = 0;
    while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i += 1;
    if (i === 0 || !line.startsWith('at ', i)) return false;
    i += 3;
    if (line.startsWith('async ', i)) i += 6;
    const rest = line.slice(i);
    if (rest === '') return false;

    const open = rest.indexOf(' (');
    if (open === -1) {
        return isValidStackSource(rest);
    }
    if (!rest.endsWith(')')) return false;
    const fn = rest.slice(0, open);
    if (!isValidStackFnName(fn)) return false;
    return isValidStackSource(rest.slice(open + 2, -1));
}

/**
 * Scrubs URLs from an error stack trace without altering genuine V8 stack frame
 * lines (`    at fn (file:///...:line:col)`). When the caller passes the error's
 * known `rawMessage` and `scrubbedMessage`, the exact message header is
 * replaced first in strictly linear time (only where `rawMessage` sits at
 * index 0 or after `: ` and ends at `\n`, `\r\n`, or EOF, with no stack frame
 * lines before it).
 */
export function scrubErrorStack(stack: string, rawMessage?: string, scrubbedMessage?: string): string {
    let body = stack;
    let prefix = '';

    if (rawMessage !== undefined && scrubbedMessage !== undefined && rawMessage !== '') {
        // Locate `rawMessage` at the header boundary using at most two linear-time
        // `indexOf` calls (never scanning overlapping retries), then verify only
        // that the prefix BEFORE `matchIdx` (not inside `rawMessage`, which may
        // carry a forged `    at ...` line) contains no real V8 stack frame.
        let matchIdx: number;
        const afterZero = rawMessage.length;
        if (
            stack.startsWith(rawMessage) &&
            (afterZero === stack.length ||
                stack[afterZero] === '\n' ||
                (stack[afterZero] === '\r' && stack[afterZero + 1] === '\n'))
        ) {
            matchIdx = 0;
        } else {
            const lfIdx = stack.indexOf(`: ${rawMessage}\n`);
            const crlfIdx = stack.indexOf(`: ${rawMessage}\r\n`);
            let best = -1;
            if (lfIdx !== -1) best = lfIdx + 2;
            if (crlfIdx !== -1 && (best === -1 || crlfIdx + 2 < best)) best = crlfIdx + 2;
            if (best === -1 && stack.endsWith(`: ${rawMessage}`)) {
                best = stack.length - rawMessage.length;
            }
            matchIdx = best;
        }

        if (matchIdx !== -1) {
            const before = stack.slice(0, matchIdx);
            if (!before.split('\n').some(isStackFrameLine)) {
                prefix = `${scrubErrorUrls(before)}${scrubbedMessage}`;
                body = stack.slice(matchIdx + rawMessage.length);
            }
        }
    }

    const lines = body.split('\n');
    const out: string[] = [];
    let pending: string[] = [];

    const flush = (): void => {
        if (pending.length === 0) return;
        out.push(scrubErrorUrls(pending.join('\n')));
        pending = [];
    };

    for (const line of lines) {
        if (isStackFrameLine(line)) {
            flush();
            out.push(line);
        } else {
            pending.push(line);
        }
    }
    flush();
    return prefix + out.join('\n');
}
