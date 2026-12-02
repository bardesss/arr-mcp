/**
 * External title denylist loader and matcher for the fork's fixture privacy
 * policy (issue #37).
 *
 * The denylist file must always live outside the repository so private library
 * titles are never committed. Diagnostics report only the fixture path and
 * 1-based denylist line number, never echoing a matched title, dynamic key,
 * or local filesystem path back into test or capture logs.
 */
import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export const TITLE_DENYLIST_ENV = 'ARR_MCP_FIXTURE_TITLE_DENYLIST';

export type DenylistEntry = {
    lineNumber: number;
    tokens: readonly string[];
    elidedTokens: readonly string[] | undefined;
    articleDroppedTokens: readonly string[] | undefined;
    compact: string;
    stopwordCompacts: readonly string[];
    rawFolded: string;
    patterns: readonly RegExp[];
};

export type DenylistMatch = {
    lineNumber: number;
};

export type ValueLeaf = {
    key?: string;
    value: string;
    isObjectKey?: boolean;
};

const COMBINING_MARKS = /\p{M}+/gu;
const FORMAT_CHARS = /\p{Cf}+/gu;
const WORD_TOKEN = /[\p{L}\p{N}]+/gu;
const NON_ALNUM = /[^\p{L}\p{N}]+/gu;
const APOSTROPHES = /['\u2018\u2019\u02BC`]/g;
const CLEAN_OR_SORT_KEY = /(?:clean(?:title|name)|sort(?:title|name)|titleslug)$/i;
const PATH_LIKE_KEY = /(?:path|file|folder|scene|source|nzb)/i;
const ARR_STOPWORDS = new Set(['the', 'of', 'and', 'a', 'an']);
const LEADING_ARTICLES = new Set(['the', 'a', 'an']);
const MAX_JSON_DEPTH = 8;
const MAX_PERCENT_PASSES = 8;
const MAX_HTML_ENTITY_PASSES = 3;

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const HTML_NAMED_ENTITIES: Record<string, string> = {
    amp: '&',
    apos: "'",
    quot: '"',
    nbsp: ' ',
    lt: '<',
    gt: '>'
};

const decodeHtmlEntitiesOnce = (value: string): string =>
    value.replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|([a-zA-Z]+));/g, (full, dec?: string, hex?: string, named?: string) => {
        if (dec !== undefined) {
            const cp = Number.parseInt(dec, 10);
            return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
        }
        if (hex !== undefined) {
            const cp = Number.parseInt(hex, 16);
            return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
        }
        if (named !== undefined) {
            return HTML_NAMED_ENTITIES[named.toLowerCase()] ?? full;
        }
        return full;
    });

const decodeHtmlEntities = (value: string): string => {
    if (!value.includes('&')) return value;
    let current = value;
    for (let pass = 0; pass < MAX_HTML_ENTITY_PASSES; pass++) {
        const next = decodeHtmlEntitiesOnce(current);
        if (next === current) break;
        current = next;
    }
    return current;
};

/**
 * Full Unicode folding: HTML entity decoding, NFKD diacritic stripping,
 * format-character removal (soft hyphens, zero-width spaces), NFKC, lowercase,
 * and sharp-s (`ß` -> `ss`).
 */
export const foldForTitleMatch = (value: string): string =>
    decodeHtmlEntities(value)
        .normalize('NFKD')
        .replace(COMBINING_MARKS, '')
        .replace(FORMAT_CHARS, '')
        .normalize('NFKC')
        .toLowerCase()
        .replace(/ß/g, 'ss');

const tokenize = (folded: string): string[] => folded.match(WORD_TOKEN) ?? [];

const tokenSequenceRegex = (tokens: readonly string[]): RegExp =>
    new RegExp(`(?<![\\p{L}\\p{N}])${tokens.map(escapeRegExp).join('[^\\p{L}\\p{N}]+')}(?![\\p{L}\\p{N}])`, 'iu');

const ampSequenceRegex = (tokens: readonly string[]): RegExp =>
    new RegExp(
        `(?<![\\p{L}\\p{N}])${tokens
            .map(tok => (tok === 'and' ? '(?:and|&)' : escapeRegExp(tok)))
            .join('[^\\p{L}\\p{N}]*')}(?![\\p{L}\\p{N}])`,
        'iu'
    );

/** Single percent-decoding pass that leaves malformed `%` runs untouched. */
const safeDecodePercentOnce = (text: string): string =>
    text.replace(/(?:%[0-9a-fA-F]{2})+/g, run => {
        try {
            return decodeURIComponent(run);
        } catch {
            return run;
        }
    });

/**
 * Parses a newline-delimited denylist file and pre-compiles every entry's
 * regex patterns once. Blank lines and `#` comments are ignored; duplicate
 * normalized entries keep their first line number.
 */
export function parseTitleDenylist(text: string): DenylistEntry[] {
    const cleanText = text.startsWith('\uFEFF') ? text.slice(1) : text;
    const lines = cleanText.split(/\r?\n/);
    const seen = new Set<string>();
    const entries: DenylistEntry[] = [];

    for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i]!.trim();
        if (trimmed === '' || trimmed.startsWith('#')) continue;
        const rawFolded = foldForTitleMatch(trimmed);
        const tokens = tokenize(rawFolded);
        const elidedFolded = rawFolded.replace(APOSTROPHES, '');
        const elidedRaw = tokenize(elidedFolded);
        const elidedTokens =
            elidedRaw.length > 0 && elidedRaw.join(' ') !== tokens.join(' ') ? elidedRaw : undefined;
        const compact = elidedFolded.replace(NON_ALNUM, '');
        const dedupeKey = tokens.length > 0 ? tokens.join(' ') : rawFolded;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);

        const patterns: RegExp[] = [];
        const patternSources = new Set<string>();
        const pushPattern = (re: RegExp): void => {
            if (!patternSources.has(re.source)) {
                patternSources.add(re.source);
                patterns.push(re);
            }
        };

        if (tokens.length > 0) pushPattern(tokenSequenceRegex(tokens));
        if (elidedTokens !== undefined) pushPattern(tokenSequenceRegex(elidedTokens));

        // `&` <-> `and` equivalence (`Fast & Furious` <-> `Fast and Furious` <-> `fast-and-furious`).
        if (rawFolded.includes('&')) {
            const ampTokens = tokenize(rawFolded.replace(/&/g, ' and '));
            if (ampTokens.length > 0) pushPattern(tokenSequenceRegex(ampTokens));
        }
        if (tokens.length >= 3 && tokens.includes('and')) {
            pushPattern(ampSequenceRegex(tokens));
        }

        // Leading-article-dropped variant (`The Lord of the Rings` -> `Lord of the Rings`, `lordoftherings`).
        const baseTokens = elidedTokens ?? tokens;
        let articleDroppedTokens: readonly string[] | undefined;
        if (baseTokens.length >= 3 && LEADING_ARTICLES.has(baseTokens[0]!)) {
            const rest = baseTokens.slice(1);
            if (rest.join('').length >= 6) {
                articleDroppedTokens = rest;
                pushPattern(tokenSequenceRegex(rest));
            }
        }

        // Arr `cleanTitle` stop-word stripping (`The Lord of the Rings` -> `thelordrings`, `lordrings`, `lordoftherings`).
        const stopwordCompacts: string[] = [];
        if (baseTokens.length >= 3) {
            const dropInner = baseTokens.filter((tok, idx) => idx === 0 || !ARR_STOPWORDS.has(tok));
            const dropAll = baseTokens.filter(tok => !ARR_STOPWORDS.has(tok));
            const candidates = [dropInner, dropAll, ...(articleDroppedTokens !== undefined ? [articleDroppedTokens] : [])];
            for (const candidate of candidates) {
                if (candidate.length >= 2 && candidate.length < baseTokens.length) {
                    const joined = candidate.join('');
                    if (joined.length >= 6 && joined !== compact && !stopwordCompacts.includes(joined)) {
                        stopwordCompacts.push(joined);
                    }
                }
            }
        }

        entries.push({
            lineNumber: i + 1,
            tokens,
            elidedTokens,
            articleDroppedTokens,
            compact,
            stopwordCompacts,
            rawFolded,
            patterns
        });
    }

    return entries;
}

const isOutsideDirectory = (candidate: string, root: string): boolean => {
    const rel = relative(root, candidate);
    return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
};

const isInsideDirectory = (candidate: string, root: string): boolean => !isOutsideDirectory(candidate, root);

/**
 * Loads an external denylist file, refusing empty values, in-repo paths
 * (including basenames starting with `..`), symlinks resolving into the
 * repository, non-regular files, unreadable files, and empty/comment-only files.
 */
export async function loadExternalTitleDenylist(rawPath: string, repoRoot: string): Promise<DenylistEntry[]> {
    const trimmed = rawPath.trim();
    if (trimmed === '') {
        throw new Error(`${TITLE_DENYLIST_ENV} is set but empty; pass a file path outside the repository.`);
    }

    const resolvedRoot = resolve(repoRoot);
    const realRoot = await realpath(resolvedRoot);
    const resolvedInput = resolve(trimmed);

    if (isInsideDirectory(resolvedInput, resolvedRoot) || isInsideDirectory(resolvedInput, realRoot)) {
        throw new Error(`${TITLE_DENYLIST_ENV} must point outside the repository so private titles are never committed.`);
    }

    let realFile: string | undefined;
    let resolveErrCode: string | undefined;
    try {
        realFile = await realpath(resolvedInput);
    } catch (err) {
        resolveErrCode = (err as NodeJS.ErrnoException).code ?? 'unreadable';
    }
    if (realFile === undefined) {
        throw new Error(`${TITLE_DENYLIST_ENV} could not be resolved (${resolveErrCode ?? 'unreadable'}).`);
    }

    if (isInsideDirectory(realFile, resolvedRoot) || isInsideDirectory(realFile, realRoot)) {
        throw new Error(`${TITLE_DENYLIST_ENV} resolves inside the repository and is refused.`);
    }

    let isRegularFile = false;
    let statErrCode: string | undefined;
    try {
        isRegularFile = (await stat(realFile)).isFile();
    } catch (err) {
        statErrCode = (err as NodeJS.ErrnoException).code ?? 'unreadable';
    }
    if (statErrCode !== undefined) {
        throw new Error(`${TITLE_DENYLIST_ENV} could not be inspected (${statErrCode}).`);
    }
    if (!isRegularFile) {
        throw new Error(`${TITLE_DENYLIST_ENV} must point to a regular file.`);
    }

    let content: string | undefined;
    let readErrCode: string | undefined;
    try {
        content = await readFile(realFile, 'utf8');
    } catch (err) {
        readErrCode = (err as NodeJS.ErrnoException).code ?? 'unreadable';
    }
    if (content === undefined) {
        throw new Error(`${TITLE_DENYLIST_ENV} could not be read (${readErrCode ?? 'unreadable'}).`);
    }
    const entries = parseTitleDenylist(content);
    if (entries.length === 0) {
        throw new Error(`${TITLE_DENYLIST_ENV} contains no denylist entries.`);
    }
    return entries;
}

const PLAIN_SCHEMA_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const KEBAB_SCHEMA_KEY = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/;
const YEAR_IN_KEY = /(?:19|20)\d{2}/;

/**
 * Fixed API schema keys are plain ASCII identifiers (e.g. `speed`, `slots`,
 * `MediaStreams`, `download_speed`), lowercase kebab-case schema fields
 * (e.g. Transmission's `alt-speed-down`, `speed-limit-down`), or HTTP response
 * headers under `headers`. Dynamic keys that can carry titles either contain
 * non-schema punctuation/spaces, a 4-digit year (e.g. `vela2021`, `speed-1994`),
 * or a multi-word slug (e.g. `cobalt-horizon`).
 */
const isDynamicObjectKey = (propKey: string, parentKey: string | undefined): boolean => {
    if (parentKey !== undefined && parentKey.toLowerCase() === 'headers') return false;
    return !PLAIN_SCHEMA_KEY.test(propKey) || YEAR_IN_KEY.test(propKey);
};

const shouldMatchObjectKey = (propKey: string, entry: DenylistEntry): boolean => {
    if (entry.tokens.length < 2 && entry.compact.length < 4) return false;
    // Lowercase kebab-case keys like `alt-speed-down` are fixed schema keys in APIs
    // such as Transmission; only match multi-word titles or year-tagged keys there.
    if (entry.tokens.length < 2 && KEBAB_SCHEMA_KEY.test(propKey) && !YEAR_IN_KEY.test(propKey)) {
        return false;
    }
    return true;
};

/**
 * Lightweight JSON token scanner that extracts every string value WITH its
 * enclosing object key, including values shadowed by duplicate object keys,
 * recurses into nested JSON-encoded strings up to `MAX_JSON_DEPTH`, and
 * emits dynamic (non-schema) object keys.
 */
function scanJsonTokens(rawJson: string, inheritedKey: string | undefined, out: ValueLeaf[], depth: number): boolean {
    if (depth > MAX_JSON_DEPTH) return false;
    const len = rawJson.length;
    let i = 0;

    const skipWs = (): void => {
        while (i < len) {
            const c = rawJson.charCodeAt(i);
            if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) i += 1;
            else break;
        }
    };

    const readString = (): string | undefined => {
        if (rawJson.charCodeAt(i) !== 0x22) return undefined;
        const start = i;
        i += 1;
        while (i < len) {
            const c = rawJson.charCodeAt(i);
            if (c === 0x5c) {
                i += 2;
                continue;
            }
            if (c === 0x22) {
                i += 1;
                try {
                    const decoded: unknown = JSON.parse(rawJson.slice(start, i));
                    return typeof decoded === 'string' ? decoded : undefined;
                } catch {
                    return undefined;
                }
            }
            i += 1;
        }
        return undefined;
    };

    const emitString = (value: string, key: string | undefined): void => {
        const trimmed = value.trim();
        if (
            depth < MAX_JSON_DEPTH &&
            (trimmed.startsWith('{') || trimmed.startsWith('[') || (trimmed.startsWith('"') && trimmed.endsWith('"')))
        ) {
            const nestedOut: ValueLeaf[] = [];
            if (scanJsonTokens(value, key, nestedOut, depth + 1)) {
                out.push(...nestedOut);
            }
        }
        out.push(key === undefined ? { value } : { key, value });
    };

    const readValue = (key: string | undefined): boolean => {
        skipWs();
        if (i >= len) return false;
        const ch = rawJson.charCodeAt(i);
        if (ch === 0x22) {
            const str = readString();
            if (str === undefined) return false;
            emitString(str, key);
            return true;
        }
        if (ch === 0x7b) {
            // '{'
            i += 1;
            skipWs();
            if (rawJson.charCodeAt(i) === 0x7d) {
                i += 1;
                return true;
            }
            while (i < len) {
                skipWs();
                const propKey = readString();
                if (propKey === undefined) return false;
                if (isDynamicObjectKey(propKey, key)) {
                    out.push({ value: propKey, isObjectKey: true });
                }
                skipWs();
                if (rawJson.charCodeAt(i) !== 0x3a) return false; // ':'
                i += 1;
                if (!readValue(propKey)) return false;
                skipWs();
                const sepCh = rawJson.charCodeAt(i);
                if (sepCh === 0x2c) {
                    i += 1;
                    continue;
                }
                if (sepCh === 0x7d) {
                    i += 1;
                    return true;
                }
                return false;
            }
            return false;
        }
        if (ch === 0x5b) {
            // '['
            i += 1;
            skipWs();
            if (rawJson.charCodeAt(i) === 0x5d) {
                i += 1;
                return true;
            }
            while (i < len) {
                if (!readValue(key)) return false;
                skipWs();
                const sepCh = rawJson.charCodeAt(i);
                if (sepCh === 0x2c) {
                    i += 1;
                    continue;
                }
                if (sepCh === 0x5d) {
                    i += 1;
                    return true;
                }
                return false;
            }
            return false;
        }
        // Primitive literal (number, true, false, null).
        const start = i;
        while (i < len) {
            const c = rawJson.charCodeAt(i);
            if (c === 0x2c || c === 0x7d || c === 0x5d || c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) break;
            i += 1;
        }
        if (i === start) return false;
        const lit = rawJson.slice(start, i);
        return lit === 'true' || lit === 'false' || lit === 'null' || /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(lit);
    };

    const ok = readValue(inheritedKey);
    skipWs();
    return ok && i === len;
}

/**
 * Extracts all string values from JSON text (retaining exact keys even on
 * duplicate keys and recursing into nested JSON strings) plus non-identifier
 * dynamic object keys.
 */
export function jsonStringValues(text: string): ValueLeaf[] {
    const out: ValueLeaf[] = [];
    if (scanJsonTokens(text, undefined, out, 0)) return out;
    return [{ value: text }];
}

function candidateVariants(value: string): string[] {
    const variants = [value];
    if (value.includes('%')) {
        let current = value;
        for (let pass = 0; pass < MAX_PERCENT_PASSES; pass++) {
            const next = safeDecodePercentOnce(current);
            if (next === current) break;
            variants.push(next);
            current = next;
        }
    }
    return variants;
}

const COMPACT_SEGMENTS = /[\s/\\]+/;
const GLUED_YEAR_SUFFIX = /^(?:19|20)\d{2}$/;

function matchesCompactSegment(leaf: ValueLeaf, segCompact: string, entry: DenylistEntry): boolean {
    if (segCompact === '') return false;
    // Multi-word titles collapsed into `cleanTitle`, `cleanName`, slugs or path segments.
    if (entry.compact.length >= 6 && entry.tokens.length >= 2 && segCompact.includes(entry.compact)) {
        return true;
    }
    // Arr stop-word-stripped `cleanTitle` (`The Lord of the Rings` -> `thelordrings`).
    if (entry.stopwordCompacts.some(sc => segCompact === sc || (sc.length >= 8 && segCompact.includes(sc)))) {
        return true;
    }
    // Single-word titles (>=4 chars) glued to a 4-digit year (`Dune2021`, `Arcadia2024`) anywhere,
    // or to suffixes in clean/sort/path keys.
    if (entry.compact.length >= 4 && segCompact.startsWith(entry.compact)) {
        const tail = segCompact.slice(entry.compact.length);
        if (tail === '' || GLUED_YEAR_SUFFIX.test(tail)) return true;
        if (leaf.key !== undefined && CLEAN_OR_SORT_KEY.test(leaf.key) && entry.compact.length >= 5) return true;
    }
    if (
        entry.compact.length >= 4 &&
        leaf.key !== undefined &&
        PATH_LIKE_KEY.test(leaf.key) &&
        (segCompact === entry.compact ||
            (segCompact.startsWith(entry.compact) && GLUED_YEAR_SUFFIX.test(segCompact.slice(entry.compact.length))) ||
            (entry.compact.length >= 6 && segCompact.includes(entry.compact)))
    ) {
        return true;
    }
    return false;
}

type PreparedVariant = {
    folded: string;
    foldedElided: string;
    tokens: Set<string>;
    compactSegments: string[];
};

type DenylistIndex = {
    byToken: Map<string, DenylistEntry[]>;
    compactEntries: DenylistEntry[];
    symbolEntries: DenylistEntry[];
};

const INDEX_CACHE = new WeakMap<readonly DenylistEntry[], DenylistIndex>();

function getDenylistIndex(entries: readonly DenylistEntry[]): DenylistIndex {
    const cached = INDEX_CACHE.get(entries);
    if (cached !== undefined) return cached;
    const byToken = new Map<string, DenylistEntry[]>();
    const compactEntries: DenylistEntry[] = [];
    const symbolEntries: DenylistEntry[] = [];

    const addToken = (tok: string, entry: DenylistEntry): void => {
        let list = byToken.get(tok);
        if (list === undefined) {
            list = [];
            byToken.set(tok, list);
        }
        if (list[list.length - 1] !== entry) list.push(entry);
    };

    for (const entry of entries) {
        if (entry.patterns.length === 0) {
            symbolEntries.push(entry);
            continue;
        }
        if (entry.tokens[0] !== undefined) addToken(entry.tokens[0], entry);
        if (entry.elidedTokens?.[0] !== undefined) addToken(entry.elidedTokens[0], entry);
        if (entry.articleDroppedTokens?.[0] !== undefined) addToken(entry.articleDroppedTokens[0], entry);
        if (entry.compact.length >= 4 || entry.stopwordCompacts.length > 0) {
            compactEntries.push(entry);
        }
    }

    const index: DenylistIndex = { byToken, compactEntries, symbolEntries };
    INDEX_CACHE.set(entries, index);
    return index;
}

function prepareVariants(value: string): PreparedVariant[] {
    return candidateVariants(value).map(rawVariant => {
        const folded = foldForTitleMatch(rawVariant);
        const foldedElided = folded.replace(APOSTROPHES, '');
        const tokens = new Set<string>(tokenize(folded));
        if (foldedElided !== folded) {
            for (const tok of tokenize(foldedElided)) tokens.add(tok);
        }
        const compactSegments: string[] = [];
        for (const seg of foldedElided.split(COMPACT_SEGMENTS)) {
            const c = seg.replace(NON_ALNUM, '');
            if (c.length >= 4) compactSegments.push(c);
            const stem = seg.replace(/\.[a-z0-9]{2,5}$/i, '').replace(NON_ALNUM, '');
            if (stem.length >= 4 && stem !== c) compactSegments.push(stem);
        }
        return { folded, foldedElided, tokens, compactSegments };
    });
}

function matchesPreparedVariant(leaf: ValueLeaf, variant: PreparedVariant, entry: DenylistEntry): boolean {
    if (entry.patterns.length === 0) {
        return entry.rawFolded !== '' && variant.folded.includes(entry.rawFolded);
    }
    if (entry.patterns.some(re => re.test(variant.folded))) return true;
    if (variant.foldedElided !== variant.folded && entry.patterns.some(re => re.test(variant.foldedElided))) {
        return true;
    }
    for (const segCompact of variant.compactSegments) {
        if (matchesCompactSegment(leaf, segCompact, entry)) return true;
    }
    return false;
}

/**
 * Matches pre-compiled denylist entries against extracted leaves.
 * Deduplicates by `lineNumber` so each matched entry is reported once per file,
 * without ever echoing the matched text or key name.
 */
export function matchDenylistedLeaves(leaves: readonly ValueLeaf[], entries: readonly DenylistEntry[]): DenylistMatch[] {
    if (entries.length === 0 || leaves.length === 0) return [];
    const index = getDenylistIndex(entries);
    const matches: DenylistMatch[] = [];
    const seen = new Set<number>();
    const hasCompact = index.compactEntries.length > 0;

    const recordIfMatch = (leaf: ValueLeaf, variants: readonly PreparedVariant[], entry: DenylistEntry): void => {
        if (seen.has(entry.lineNumber)) return;
        if (leaf.isObjectKey === true && !shouldMatchObjectKey(leaf.value, entry)) return;
        if (variants.some(v => matchesPreparedVariant(leaf, v, entry))) {
            seen.add(entry.lineNumber);
            matches.push({ lineNumber: entry.lineNumber });
        }
    };

    for (const leaf of leaves) {
        if (leaf.value === '') continue;
        const variants = prepareVariants(leaf.value);

        // 1. Symbol-only entries (rare).
        for (const entry of index.symbolEntries) {
            recordIfMatch(leaf, variants, entry);
        }

        // 2. Token-indexed entries: only test entries whose first token appears in the leaf.
        const tested = new Set<number>();
        for (const v of variants) {
            for (const tok of v.tokens) {
                const bucket = index.byToken.get(tok);
                if (bucket === undefined) continue;
                for (const entry of bucket) {
                    if (seen.has(entry.lineNumber) || tested.has(entry.lineNumber)) continue;
                    tested.add(entry.lineNumber);
                    recordIfMatch(leaf, variants, entry);
                }
            }
        }

        // 3. Compact-segment checks (cleanTitle, glued year, compact path segments).
        if (hasCompact) {
            const isCleanOrPath =
                leaf.key !== undefined && (CLEAN_OR_SORT_KEY.test(leaf.key) || PATH_LIKE_KEY.test(leaf.key));
            for (const v of variants) {
                if (v.compactSegments.length === 0) continue;
                for (const segCompact of v.compactSegments) {
                    // Skip plain numeric/hex IDs that cannot contain alphabetic titles.
                    if (/^\d+$/.test(segCompact)) continue;
                    const segHasDigit = /\d/.test(segCompact);
                    for (const entry of index.compactEntries) {
                        if (seen.has(entry.lineNumber) || tested.has(entry.lineNumber)) continue;
                        if (leaf.isObjectKey === true && !shouldMatchObjectKey(leaf.value, entry)) continue;
                        // Single-token compact check only applies when glued to a year/suffix or on clean/path keys.
                        if (entry.tokens.length === 1 && !isCleanOrPath && !segHasDigit) continue;
                        if (segCompact.length < Math.min(entry.compact.length, 4)) continue;
                        if (matchesCompactSegment(leaf, segCompact, entry)) {
                            seen.add(entry.lineNumber);
                            matches.push({ lineNumber: entry.lineNumber });
                        }
                    }
                }
            }
        }
    }

    return matches;
}

/** Scans raw JSON fixture text for any title present in `entries`. */
export function findDenylistedTitles(text: string, entries: readonly DenylistEntry[]): DenylistMatch[] {
    if (entries.length === 0) return [];
    return matchDenylistedLeaves(jsonStringValues(text), entries);
}
