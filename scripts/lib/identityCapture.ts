/**
 * Which indexers, hosts and news servers a deployment uses, scrubbed per
 * endpoint for `capture-fixtures.ts` and split out so it can be unit tested
 * (`capture-fixtures.ts` runs `loadConfig()` on import).
 *
 * Every function here prefers an endpoint allowlist over pattern matching and
 * maps its own placeholders to themselves, so running it over a fixture it
 * already wrote changes nothing. `test/identityCapture.test.ts` holds the
 * committed fixtures to that: each is exactly what its anonymiser writes.
 */
import { isIP } from 'node:net';
import { ANONYMOUS_HOST, ANONYMOUS_URL, isRow, REDACTED, SECRET_KEY, type Row } from './redact.ts';

/** Minimal JSON reader so capture helpers can be unit tested without ServiceHttp or loadConfig(). */
export type JsonReader = { get<T>(path: string): Promise<T> };

/** A SABnzbd news server name paired with its current configured host and optional port/display name, held only in memory. */
export type SabnzbdServer = { name: string; host: string; port?: number | string; displayname?: string };

/** SABnzbd endpoints used when capturing warnings. `get_config` is read in memory only and never written to disk. */
export const SABNZBD_SERVERS_CONFIG_PATH = '/api?mode=get_config&section=servers&output=json';
export const SABNZBD_WARNINGS_PATH = '/api?mode=warnings&output=json';

/** The name an indexer gets in a fixture, and the suffix an *arr adds to one it syncs from Prowlarr. */
const PLACEHOLDER_INDEXER = /^Indexer ([1-9]\d*)$/;
const SYNCED = ' (Prowlarr)';

/**
 * Real indexer name to `Indexer N`, numbered by first appearance within one
 * response, so rows from one indexer still share a name. An *arr's ` (Prowlarr)`
 * suffix is kept: it says the indexer is synced, which the seeding checks read.
 * A placeholder keeps its number, and a new name never takes a number one
 * already holds anywhere in `names`, every name the response carries, or in
 * `reserved`, numbers another response already gave.
 */
export function indexerAliases(names: readonly unknown[] = [], reserved: Iterable<number> = []): (name: unknown) => unknown {
    const given = new Map<string, string>();
    const base = (name: string): string => (name.endsWith(SYNCED) ? name.slice(0, -SYNCED.length) : name);
    const taken = new Set<number>([
        ...reserved,
        ...names.flatMap(name => {
            const kept = typeof name === 'string' ? PLACEHOLDER_INDEXER.exec(base(name)) : null;
            return kept === null ? [] : [Number(kept[1])];
        })
    ]);
    let next = 1;
    const alias = (baseName: string): string => {
        const kept = PLACEHOLDER_INDEXER.exec(baseName);
        if (kept !== null) {
            taken.add(Number(kept[1]));
            return baseName;
        }
        const known = given.get(baseName);
        if (known !== undefined) return known;
        while (taken.has(next)) next++;
        taken.add(next);
        const placeholder = `Indexer ${next}`;
        given.set(baseName, placeholder);
        return placeholder;
    };
    return name => {
        if (typeof name !== 'string' || name === '') return name;
        return name.endsWith(SYNCED) ? `${alias(base(name))}${SYNCED}` : alias(name);
    };
}

const trimOuterUrlPunct = (match: string): { url: string; trailing: string } => {
    let end = match.length;
    while (end > 0) {
        const ch = match[end - 1]!;
        if (ch === ',' || ch === '.' || ch === ';' || ch === ')' || ch === ']' || ch === "'") {
            if (ch === ']' && match.slice(0, end).includes('[')) break;
            if (ch === ')' && match.slice(0, end).includes('(')) break;
            end--;
            continue;
        }
        break;
    }
    return { url: match.slice(0, end), trailing: match.slice(end) };
};

/** Every absolute URL (plain, mixed or percent-encoded) or magnet URI in a text becomes a placeholder. */
const scrubUrls = (value: string, keepUrl?: (url: string) => boolean): string =>
    value
        .replace(/magnet:\?[^\s"<>]*/gi, match => {
            const { trailing } = trimOuterUrlPunct(match);
            return `magnet:?xt=urn:btih:__REDACTED__${trailing}`;
        })
        .replace(/(?<![A-Za-z])[a-z][a-z0-9+.-]*:\/\/[^\s"<>]*/gi, match => {
            const { url, trailing } = trimOuterUrlPunct(match);
            return (keepUrl?.(url) === true ? url : ANONYMOUS_URL) + trailing;
        })
        .replace(/(?<![A-Za-z])[a-z][a-z0-9+.-]*(?::|%(?:25){0,2}3a)(?:\/|%(?:25){0,2}2f){2}[^\s"<>]*/gi, match => {
            const { url, trailing } = trimOuterUrlPunct(match);
            const decoded = decodeParamName(url);
            return (keepUrl?.(decoded) === true ? url : ANONYMOUS_URL) + trailing;
        });

/** Shared plain leading-delimiter pattern for query-parameter credentials (used by both scrubber and fixture guard). */
export const QUERY_PARAM_LEAD = `(^|[?&;#\\s('"/]|&amp;)`;

/** A credential's parameter name: the capture's secret-key rule plus tracker and hyphenated query tokens. */
export const isCredentialName = (name: string): boolean =>
    SECRET_KEY.test(name) ||
    /^(?:api|pass|auth|rss|nzb)[-_]?key$/i.test(name) ||
    /^(?:access|auth)[-_]?token$/i.test(name) ||
    /^torrent[-_]?pass$/i.test(name);

/** A setting or unseen key that holds a credential: Prowlarr marks its privacy, or its name says so. */
const SECRET_SETTING = /cookie|key|token|pass|secret|session|auth/i;

/** Decodes valid percent-encoded byte runs without failing on unrelated lone `%` characters (e.g. `50%`). */
export const safeDecodePercentOnce = (text: string): string =>
    text.replace(/(?:%[0-9a-f]{2})+/gi, run => {
        try {
            return decodeURIComponent(run);
        } catch {
            return run.replace(/%[0-7][0-9a-f]/gi, seq => String.fromCharCode(Number.parseInt(seq.slice(1), 16)));
        }
    });

const decodeParamName = (name: string): string => {
    let current = name;
    for (let i = 0; i < 3; i++) {
        const next = safeDecodePercentOnce(current);
        if (next === current) break;
        current = next;
    }
    return current;
};

/**
 * Every query parameter whose name, decoded, names a credential gets the
 * redaction placeholder as its value. Handles plain, mixed and up to
 * triple-percent-encoded separators (`?`, `&`, `&amp;`, `;`, `#`, whitespace,
 * quotes and parentheses) without letting a non-credential parameter swallow a
 * nested `?` or letting `)` truncate an unparenthesized credential value.
 */
const redactQueryCredentials = (query: string): string => {
    const scrubPlain = (text: string): string => {
        const paramStart =
            /(^|[?&;#\s('"/]|&amp;|%(?:25){0,2}(?:3f|26|3b|23|2f|20|09|0a|0d|28|27|22))((?:(?!%(?:25){0,2}(?:3f|26|3b|23|3d|2f|20|09|0a|0d|28|27|22))[^=&?;/#\s('"])+)=/gi;
        let out = '';
        let cursor = 0;
        for (let match = paramStart.exec(text); match !== null; match = paramStart.exec(text)) {
            const start = match.index;
            if (start < cursor) continue;
            const lead = match[1]!;
            const name = match[2]!;
            if (!isCredentialName(decodeParamName(name))) continue;
            const valStart = paramStart.lastIndex;
            const tail = text.slice(valStart);
            const isParenLead = lead === '(' || /^%(?:25){0,2}28$/i.test(lead);
            const isEncodedLead = lead.startsWith('%');
            const sepRe =
                isParenLead && isEncodedLead
                    ? /&amp;|[&;#)]|%(?:25){0,2}(?:26|3b|23|29)/i
                    : isParenLead
                      ? /&amp;|[&;#)]/i
                      : isEncodedLead
                        ? /&amp;|[&;#]|%(?:25){0,2}(?:26|3b|23)/i
                        : /&amp;|[&;#]/i;
            const sep = sepRe.exec(tail);
            const valEnd = sep === null ? text.length : valStart + sep.index;
            out += text.slice(cursor, start);
            out += `${lead}${name}=${REDACTED}`;
            cursor = valEnd;
            paramStart.lastIndex = valEnd;
        }
        out += text.slice(cursor);
        return out;
    };

    const scrubEncoded = (text: string): string => {
        const encodedStart =
            /(^|[?&;#\s('"/]|&amp;|%(?:25){0,2}(?:3f|26|3b|23|2f|20|09|0a|0d|28|27|22))((?:(?!%(?:25){0,2}(?:3f|26|3b|23|3d|2f|20|09|0a|0d|28|27|22))[^=&?;/#\s('"])+)(%(?:25){0,2}3d)/gi;
        const sepByDepth: readonly RegExp[] = [
            /&amp;|[&;#]|%(?:26|3b|23)/i,
            /&amp;|[&;#]|%(?:25)?(?:26|3b|23)/i,
            /&amp;|[&;#]|%(?:25){0,2}(?:26|3b|23)/i
        ];
        const parenSepByDepth: readonly RegExp[] = [
            /&amp;|[&;#)]|%(?:26|3b|23|29)/i,
            /&amp;|[&;#)]|%(?:25)?(?:26|3b|23|29)/i,
            /&amp;|[&;#)]|%(?:25){0,2}(?:26|3b|23|29)/i
        ];
        let out = '';
        let cursor = 0;
        for (let match = encodedStart.exec(text); match !== null; match = encodedStart.exec(text)) {
            const start = match.index;
            if (start < cursor) continue;
            const lead = match[1]!;
            const rawName = match[2]!;
            const eq = match[3]!;
            if (!isCredentialName(decodeParamName(rawName))) continue;
            const depth = Math.min(2, Math.floor((eq.length - 3) / 2));
            const isParenLead = lead === '(' || /^%(?:25){0,2}28$/i.test(lead);
            const valStart = encodedStart.lastIndex;
            const tail = text.slice(valStart);
            const sep = (isParenLead ? parenSepByDepth[depth]! : sepByDepth[depth]!).exec(tail);
            const valEnd = sep === null ? text.length : valStart + sep.index;
            out += text.slice(cursor, start);
            out += `${lead}${rawName}${eq}${REDACTED}`;
            cursor = valEnd;
            encodedStart.lastIndex = valEnd;
        }
        out += text.slice(cursor);
        return out;
    };

    return scrubEncoded(scrubPlain(query));
};

/**
 * Replaces every non-empty string inside an unallowlisted value and renames
 * unexpected object keys to `fieldN` so neither keys nor values can leak.
 */
const scrubUnknown = (value: unknown, key?: string): unknown => {
    if (typeof value === 'string') {
        if (value === '' || value === REDACTED || value === ANONYMOUS_URL) return value;
        if (key !== undefined && (isCredentialName(key) || SECRET_SETTING.test(key))) return REDACTED;
        if (key !== undefined && /url|uri/i.test(key)) return ANONYMOUS_URL;
        return 'Value';
    }
    if (Array.isArray(value)) return value.map(v => scrubUnknown(v, key));
    if (isRow(value)) {
        return Object.fromEntries(Object.entries(value).map(([k, v], idx) => [`field${idx + 1}`, scrubUnknown(v, k)]));
    }
    return value;
};

/** Keeps a non-string scalar or array of non-strings, scrubbing any unexpected string or object values. */
const keepNonStrings = (value: unknown, key?: string): unknown => {
    if (typeof value === 'string') return scrubUnknown(value, key);
    if (Array.isArray(value)) return value.map(v => keepNonStrings(v, key));
    if (isRow(value)) return scrubUnknown(value, key);
    return value;
};

type FieldHandler = (value: unknown, row: Row) => unknown;

/** Replaces a string value with `replacement`, and scrubs unexpected arrays or objects instead of passing them raw. */
const replaceStringOrScrub = (replacement: string, key?: string): FieldHandler => value =>
    typeof value === 'string' ? replacement : keepNonStrings(value, key);

/** Applies explicit per-key handlers and drops any unallowlisted keys. */
const mapRowWithAllowlist = (row: Row, handlers: Record<string, FieldHandler>): Row => {
    const out: Row = {};
    for (const [key, value] of Object.entries(row)) {
        if (!Object.hasOwn(handlers, key)) continue;
        out[key] = handlers[key]!(value, row);
    }
    return out;
};

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const BCP47_LANGUAGE = /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|\d{3}))?$/;
const KNOWN_ENCODING = /^(?:Unicode \(UTF-8\)|UTF-8|ISO-8859-\d+|Windows-\d+|ASCII)$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_32 = /^[0-9a-f]{32}$/i;
const VERSION_RE = /^\d+(?:\.\d+){1,3}(?:-(?:alpha|beta|rc|dev|preview)(?:\.\d+)?)?$/i;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const keepEnum = (allowed: ReadonlySet<string>, fallback: string): FieldHandler => value =>
    typeof value === 'string' ? (allowed.has(value) ? value : fallback) : keepNonStrings(value);

const keepPattern = (pattern: RegExp, fallback: string): FieldHandler => value =>
    typeof value === 'string' ? (pattern.test(value) ? value : fallback) : keepNonStrings(value);

type StandardSettingMeta = {
    labels: readonly string[];
    helpText?: string;
    unit?: string;
    providerAction?: string;
};

/**
 * Exact standard settings Prowlarr defines on Newznab, Torznab and Cardigann
 * indexers, with their fixed UI labels and help text. Any setting outside this
 * allowlist is treated as site-specific and neutralised completely.
 */
const STANDARD_SETTINGS: Record<string, StandardSettingMeta> = {
    definitionFile: { labels: ['Definition File'] },
    baseUrl: {
        labels: ['Base Url', 'Url'],
        helpText: 'Select which base url Prowlarr will use for requests to the site',
        providerAction: 'getUrls'
    },
    apiPath: {
        labels: ['API Path'],
        helpText: 'Path to the api, usually /api'
    },
    apiKey: {
        labels: ['API Key'],
        helpText: 'Site API Key'
    },
    additionalParameters: {
        labels: ['Additional Parameters'],
        helpText: 'Additional Newznab parameters'
    },
    vipExpiration: {
        labels: ['VIP Expiration'],
        helpText: 'Enter date (yyyy-mm-dd) for VIP Expiration or blank, Prowlarr will notify 1 week from expiration of VIP'
    },
    categories: {
        labels: ['Categories']
    },
    'baseSettings.queryLimit': {
        labels: ['Query Limit'],
        helpText: 'The number of max queries as specified by the respective unit that Prowlarr will allow to the site'
    },
    'baseSettings.grabLimit': {
        labels: ['Grab Limit'],
        helpText: 'The number of max grabs as specified by the respective unit that Prowlarr will allow to the site'
    },
    'baseSettings.limitsUnit': {
        labels: ['Limits Unit'],
        helpText: 'The unit of time for counting limits per indexer'
    },
    'torrentBaseSettings.appMinimumSeeders': {
        labels: ['Apps Minimum Seeders'],
        helpText: "Minimum seeders required by the Applications for the indexer to grab, empty is Sync profile's default"
    },
    'torrentBaseSettings.seedRatio': {
        labels: ['Seed Ratio'],
        helpText: "The ratio a torrent should reach before stopping, empty uses the download client's default. Ratio should be at least 1.0 and follow the indexers rules"
    },
    'torrentBaseSettings.seedTime': {
        labels: ['Seed Time'],
        helpText: "The time a torrent should be seeded before stopping, empty uses the download client's default",
        unit: 'minutes'
    },
    'torrentBaseSettings.packSeedTime': {
        labels: ['Pack Seed Time'],
        helpText: "The time a pack (season or discography) torrent should be seeded before stopping, empty is app's default",
        unit: 'minutes'
    },
    'torrentBaseSettings.preferMagnetUrl': {
        labels: ['Prefer Magnet URL'],
        helpText: 'When enabled, this indexer will prefer the use of magnet URLs for grabs with fallback to torrent links'
    }
};

const isStandardSetting = (name: string): boolean => Object.hasOwn(STANDARD_SETTINGS, name);

const LIMITS_UNIT_OPTIONS = new Map<number, { name: string; hint: string }>([
    [0, { name: 'Day', hint: '(0)' }],
    [1, { name: 'Hour', hint: '(1)' }]
]);

const FIELD_TYPES = new Set([
    'textbox',
    'password',
    'checkbox',
    'select',
    'number',
    'info',
    'tag',
    'captcha',
    'cardigannCaptcha',
    'path',
    'file',
    'action',
    'oauth'
]);
const FIELD_PRIVACY = new Set(['normal', 'password', 'apiKey', 'userName']);
const FIELD_HIDDEN = new Set(['visible', 'hidden', 'hiddenIfNotSet']);

/**
 * What the operator typed into a definition's own setting: a credential
 * becomes the redaction placeholder, any other text a neutral value. Numbers,
 * booleans, an info field's text and an empty value stay.
 */
const INFO_TEXT = 'Information this indexer shows in Prowlarr.';

const neutralOption = (option: unknown, index: number, urlMode = false): unknown => {
    if (!isRow(option)) return scrubUnknown(option);
    return mapRowWithAllowlist(option, {
        value: v => (typeof v === 'string' && v !== '' ? (urlMode ? ANONYMOUS_URL : `option-${index + 1}`) : keepNonStrings(v)),
        name: replaceStringOrScrub(urlMode ? ANONYMOUS_URL : `Option ${index + 1}`),
        order: v => keepNonStrings(v),
        hint: replaceStringOrScrub(''),
        dividerAfter: v => keepNonStrings(v)
    });
};

const neutralValue = (f: Row, k: number): unknown => {
    const origName = typeof f.name === 'string' ? f.name : '';
    const isInfo = f.type === 'info' || /^info/i.test(origName);
    if (typeof f.value === 'string') {
        if (f.value === '' || f.value === REDACTED) return f.value;
        if (isInfo || f.value === INFO_TEXT) return INFO_TEXT;
        const secret =
            (typeof f.privacy === 'string' && f.privacy !== 'normal') ||
            f.type === 'password' ||
            SECRET_SETTING.test(origName);
        if (secret) return REDACTED;
        if (/^Value \d+$/.test(f.value)) return f.value;
        return `Value ${k}`;
    }
    return keepNonStrings(f.value, origName);
};

/**
 * A definition's own setting (a site's filters, its category list, its sort
 * orders) names the site as surely as its name does. Every key on the field
 * object goes through the allowlist: known metadata keys become neutral
 * placeholders, typed strings become `Value k` or `__REDACTED__`, and any
 * unknown extra key is dropped.
 */
const neutralSetting = (f: Row, k: number): Row =>
    mapRowWithAllowlist(f, {
        order: v => keepNonStrings(v),
        name: () => `setting${k}`,
        label: replaceStringOrScrub(`Setting ${k}`),
        value: () => neutralValue(f, k),
        type: keepEnum(FIELD_TYPES, 'textbox'),
        advanced: v => keepNonStrings(v),
        privacy: keepEnum(FIELD_PRIVACY, 'normal'),
        isFloat: v => keepNonStrings(v),
        hidden: keepEnum(FIELD_HIDDEN, 'visible'),
        unit: replaceStringOrScrub(''),
        helpText: replaceStringOrScrub('A setting of this definition.'),
        helpTextWarning: replaceStringOrScrub('A warning about this setting.'),
        helpLink: replaceStringOrScrub(ANONYMOUS_URL),
        placeholder: replaceStringOrScrub(''),
        selectOptionsProviderAction: replaceStringOrScrub(''),
        selectOptions: v => (Array.isArray(v) ? (v as unknown[]).map((o, i) => neutralOption(o, i)) : scrubUnknown(v))
    });

const SITE_CATEGORY = 100_000;

const mapSiteCategoryId = (id: number, renumbered: Map<number, number>): number => {
    const existing = renumbered.get(id);
    if (existing !== undefined) return existing;
    const mapped = SITE_CATEGORY + renumbered.size + 1;
    renumbered.set(id, mapped);
    return mapped;
};

const standardFieldValue = (name: string, value: unknown, n: number, renumbered: Map<number, number>): unknown => {
    if (name === 'definitionFile') return replaceStringOrScrub(`indexer${n}`)(value, {});
    if (name === 'baseUrl') return typeof value === 'string' && value !== '' ? ANONYMOUS_URL : keepNonStrings(value);
    if (name === 'apiPath') return typeof value === 'string' && value !== '' ? '/api' : keepNonStrings(value);
    if (name === 'apiKey') {
        if (typeof value === 'string') return value === '' || value === '********' ? value : REDACTED;
        return keepNonStrings(value, name);
    }
    // Extra query parameters can carry credentials or site-specific flags in any encoding; replace whole.
    if (name === 'additionalParameters') return typeof value === 'string' && value !== '' ? REDACTED : keepNonStrings(value, name);
    if (name === 'vipExpiration') return typeof value === 'string' ? '' : keepNonStrings(value);
    if (name === 'categories' && Array.isArray(value)) {
        return (value as unknown[]).map(v => {
            if (typeof v === 'number') return v >= SITE_CATEGORY ? mapSiteCategoryId(v, renumbered) : v;
            return scrubUnknown(v);
        });
    }
    return keepNonStrings(value, name);
};

const standardSetting = (f: Row, name: string, n: number, renumbered: Map<number, number>): Row => {
    const meta = STANDARD_SETTINGS[name]!;
    const allowedLabels = new Set(meta.labels);
    return mapRowWithAllowlist(f, {
        order: v => keepNonStrings(v),
        name: () => name,
        label: keepEnum(allowedLabels, meta.labels[0]!),
        value: v => standardFieldValue(name, v, n, renumbered),
        type: keepEnum(FIELD_TYPES, 'textbox'),
        advanced: v => keepNonStrings(v),
        privacy: keepEnum(FIELD_PRIVACY, 'normal'),
        isFloat: v => keepNonStrings(v),
        hidden: keepEnum(FIELD_HIDDEN, 'visible'),
        unit: replaceStringOrScrub(meta.unit ?? ''),
        helpText: replaceStringOrScrub(meta.helpText ?? 'A setting of this indexer.'),
        helpTextWarning: replaceStringOrScrub('A warning about this setting.'),
        helpLink: replaceStringOrScrub(ANONYMOUS_URL),
        placeholder: replaceStringOrScrub(''),
        selectOptionsProviderAction:
            meta.providerAction === undefined
                ? replaceStringOrScrub('')
                : keepEnum(new Set([meta.providerAction, '']), ''),
        selectOptions: v => {
            if (!Array.isArray(v)) return scrubUnknown(v);
            if (name === 'baseUrl') return (v as unknown[]).map((o, i) => neutralOption(o, i, true));
            if (name === 'baseSettings.limitsUnit') {
                return (v as unknown[]).map((o, i) => {
                    if (!isRow(o)) return scrubUnknown(o);
                    const known = typeof o.value === 'number' ? LIMITS_UNIT_OPTIONS.get(o.value) : undefined;
                    return mapRowWithAllowlist(o, {
                        value: val => keepNonStrings(val),
                        name: replaceStringOrScrub(known?.name ?? `Option ${i + 1}`),
                        order: val => keepNonStrings(val),
                        hint: replaceStringOrScrub(known?.hint ?? ''),
                        dividerAfter: val => keepNonStrings(val)
                    });
                });
            }
            if (name === 'categories') {
                return (v as unknown[]).map((o, i) => {
                    if (!isRow(o)) return scrubUnknown(o);
                    const rawId = typeof o.value === 'number' ? o.value : undefined;
                    const mappedId = rawId !== undefined && rawId >= SITE_CATEGORY ? mapSiteCategoryId(rawId, renumbered) : rawId;
                    const stdNames = mappedId !== undefined ? STANDARD_CATEGORY_NAMES.get(mappedId) : undefined;
                    const defaultName =
                        mappedId !== undefined && mappedId >= SITE_CATEGORY
                            ? `Category ${mappedId}`
                            : (stdNames !== undefined ? [...stdNames][0]! : `Option ${i + 1}`);
                    return mapRowWithAllowlist(o, {
                        value: val => (typeof val === 'number' ? mappedId : scrubUnknown(val)),
                        name: val =>
                            typeof val === 'string'
                                ? (stdNames !== undefined && stdNames.has(val) ? val : defaultName)
                                : keepNonStrings(val),
                        order: val => keepNonStrings(val),
                        hint: replaceStringOrScrub(''),
                        dividerAfter: val => keepNonStrings(val)
                    });
                });
            }
            return (v as unknown[]).map((o, i) => neutralOption(o, i));
        }
    });
};

/**
 * Standard Newznab category names keyed by standard category ID (< 100000).
 * Any name outside this allowlist is replaced so a remote caps response cannot
 * smuggle site-specific text under a standard category ID.
 */
const STANDARD_CATEGORY_NAMES = new Map<number, ReadonlySet<string>>([
    [0, new Set(['Other'])],
    [10, new Set(['Misc'])],
    [20, new Set(['Hashed'])],
    [1000, new Set(['Console'])],
    [1010, new Set(['NDS', 'Console/NDS'])],
    [1020, new Set(['PSP', 'Console/PSP'])],
    [1030, new Set(['Wii', 'Console/Wii'])],
    [1035, new Set(['Switch', 'Console/Switch'])],
    [1040, new Set(['Xbox', 'Console/XBox', 'Console/Xbox'])],
    [1050, new Set(['Xbox 360', 'Console/XBox 360', 'Console/Xbox 360'])],
    [1060, new Set(['WiiWare/VC', 'Console/Wiiware'])],
    [1070, new Set(['XBOX 360 DLC', 'Console/XBox 360 DLC'])],
    [1080, new Set(['PS3', 'Console/PS3'])],
    [1090, new Set(['Xbox One', 'Console/Other'])],
    [1100, new Set(['PS4', 'Console/PS4'])],
    [1110, new Set(['3DS', 'Console/3DS'])],
    [1130, new Set(['WiiU', 'Console/WiiU'])],
    [1140, new Set(['Xbox One', 'Console/XBox One'])],
    [1180, new Set(['PS4', 'Console/PS4'])],
    [1999, new Set(['Other', 'Console/Other'])],
    [2000, new Set(['Movies'])],
    [2010, new Set(['Foreign', 'Movies/Foreign'])],
    [2020, new Set(['Other', 'Movies/Other'])],
    [2030, new Set(['SD', 'Movies/SD'])],
    [2040, new Set(['HD', 'Movies/HD'])],
    [2045, new Set(['UHD', 'Movies/UHD'])],
    [2050, new Set(['BluRay', '3D', 'Movies/BluRay'])],
    [2060, new Set(['3D', 'BluRay', 'Movies/3D'])],
    [2070, new Set(['DVD', 'Movies/DVD'])],
    [2999, new Set(['Other', 'Movies/Other'])],
    [3000, new Set(['Audio'])],
    [3010, new Set(['MP3', 'Audio/MP3'])],
    [3020, new Set(['Video', 'Audio/Video'])],
    [3030, new Set(['Audiobook', 'Audio/Audiobook'])],
    [3040, new Set(['Lossless', 'Audio/Lossless'])],
    [3050, new Set(['Other', 'Audio/Other'])],
    [3060, new Set(['Foreign', 'Audio/Foreign'])],
    [3999, new Set(['Other', 'Audio/Other'])],
    [4000, new Set(['PC'])],
    [4010, new Set(['0day', 'PC/0day'])],
    [4020, new Set(['ISO', 'PC/ISO'])],
    [4030, new Set(['Mac', 'PC/Mac'])],
    [4040, new Set(['Mobile-Other', 'PC/Mobile-Other'])],
    [4050, new Set(['Games', 'PC/Games'])],
    [4060, new Set(['Mobile-iOS', 'Phone-IOS', 'PC/Mobile-iOS'])],
    [4070, new Set(['Mobile-Android', 'Phone-Android', 'PC/Mobile-Android'])],
    [4999, new Set(['Phone-Other', 'PC/Other'])],
    [5000, new Set(['TV'])],
    [5020, new Set(['Foreign', 'TV/Foreign'])],
    [5030, new Set(['SD', 'TV/SD'])],
    [5040, new Set(['HD', 'TV/HD'])],
    [5045, new Set(['UHD', 'TV/UHD'])],
    [5050, new Set(['Other', 'TV/Other'])],
    [5060, new Set(['Sport', 'TV/Sport'])],
    [5070, new Set(['Anime', 'TV/Anime'])],
    [5080, new Set(['Documentary', 'TV/Documentary'])],
    [5999, new Set(['Other', 'TV/Other'])],
    [6000, new Set(['XXX'])],
    [6010, new Set(['DVD', 'XXX/DVD'])],
    [6020, new Set(['WMV', 'XXX/WMV'])],
    [6030, new Set(['XviD', 'XXX/XviD'])],
    [6040, new Set(['x264', 'XXX/x264'])],
    [6045, new Set(['UHD', 'XXX/UHD'])],
    [6050, new Set(['VR', 'XXX/Pack'])],
    [6060, new Set(['Imageset', 'XXX/ImageSet'])],
    [6070, new Set(['Packs', 'XXX/Other'])],
    [6080, new Set(['SD', 'XXX/SD'])],
    [6999, new Set(['Other', 'XXX/Other'])],
    [7000, new Set(['Books'])],
    [7010, new Set(['Mags', 'Magazines', 'Books/Mags'])],
    [7020, new Set(['Ebook', 'Books/EBook'])],
    [7030, new Set(['Comics', 'Books/Comics'])],
    [7040, new Set(['Technical', 'Books/Technical'])],
    [7050, new Set(['Other', 'Books/Other'])],
    [7060, new Set(['Foreign', 'Books/Foreign'])],
    [7999, new Set(['Other', 'Books/Other'])],
    [8000, new Set(['Other'])],
    [8010, new Set(['Other/Misc'])]
]);

const STANDARD_CATEGORY_DESCRIPTIONS = new Set(['', 'xVid']);

/**
 * A category a definition made up for its site (id 100000 and up). Its name
 * and description go, and so does its id: Prowlarr derives the id from the
 * site's own category list, so the set of ids would still say which site it is.
 * Ids are renumbered from 100001 in the order they first appear, one id keeping
 * one number wherever it repeats, so a second pass changes nothing. Standard
 * category IDs (< 100000) keep only allowlisted Newznab names and descriptions.
 */
const neutralCategories = (categories: unknown, renumbered: Map<number, number>): unknown => {
    if (!Array.isArray(categories)) return scrubUnknown(categories);
    return (categories as unknown[]).map(c => {
        if (!isRow(c)) return scrubUnknown(c);
        const site = typeof c.id !== 'number' || c.id >= SITE_CATEGORY;
        const id = typeof c.id === 'number' && c.id >= SITE_CATEGORY ? mapSiteCategoryId(c.id, renumbered) : c.id;
        const stdNames = typeof id === 'number' && !site ? STANDARD_CATEGORY_NAMES.get(id) : undefined;
        const fallbackName =
            typeof id === 'number'
                ? (stdNames !== undefined ? [...stdNames][0]! : `Category ${id}`)
                : `Category ${SITE_CATEGORY + 1}`;
        return mapRowWithAllowlist(c, {
            id: () => (typeof id === 'number' ? id : scrubUnknown(id)),
            name: v =>
                typeof v === 'string'
                    ? (!site && stdNames !== undefined && stdNames.has(v) ? v : fallbackName)
                    : keepNonStrings(v),
            description: v =>
                typeof v === 'string'
                    ? (!site && STANDARD_CATEGORY_DESCRIPTIONS.has(v) ? v : '')
                    : keepNonStrings(v),
            subCategories: v => neutralCategories(v, renumbered)
        });
    });
};

const KNOWN_SEARCH_PARAMS = new Set([
    'q',
    'season',
    'ep',
    'imdbId',
    'tvdbId',
    'tmdbId',
    'year',
    'rid',
    'tvmazeId',
    'traktId',
    'doubanId',
    'artist',
    'album',
    'label',
    'track',
    'genre',
    'author',
    'title',
    'publisher',
    'cat',
    't'
]);

const scrubSearchParams = (value: unknown): unknown =>
    Array.isArray(value)
        ? (value as unknown[]).map(v => (typeof v === 'string' ? (KNOWN_SEARCH_PARAMS.has(v) ? v : 'q') : keepNonStrings(v)))
        : scrubUnknown(value);

const anonymiseProwlarrCapabilities = (value: unknown, renumbered: Map<number, number>): unknown => {
    if (!isRow(value)) return scrubUnknown(value);
    return mapRowWithAllowlist(value, {
        limitsMax: v => keepNonStrings(v),
        limitsDefault: v => keepNonStrings(v),
        supportsRawSearch: v => keepNonStrings(v),
        categories: v => neutralCategories(v, renumbered),
        searchParams: scrubSearchParams,
        tvSearchParams: scrubSearchParams,
        movieSearchParams: scrubSearchParams,
        musicSearchParams: scrubSearchParams,
        bookSearchParams: scrubSearchParams
    });
};

/**
 * Implementations that are protocols or a definition engine, not a site. Any
 * other is one of Prowlarr's built-in indexers, named after its site in
 * `implementation`, `implementationName` and `configContract`.
 */
const GENERIC_IMPLEMENTATION = new Set(['Newznab', 'Torznab', 'Cardigann']);
const GENERIC_CONFIG_CONTRACT = new Set(['NewznabSettings', 'TorznabSettings', 'CardigannSettings', 'IndexerSettings']);
/** Mirrors generated `DownloadProtocol`, `IndexerPrivacy` and `HistoryEventType` schemas. */
const PROWLARR_PROTOCOLS = new Set(['unknown', 'usenet', 'torrent']);
const PROWLARR_PRIVACY = new Set(['public', 'private', 'semiPrivate']);

/**
 * A Prowlarr `IndexerResource`. Allowlists the structural fields adapters and
 * contract tests read, neutralises every site-specific setting and category,
 * and drops any unseen keys. `index` is zero-based; `n = index + 1` is the
 * indexer's placeholder number.
 */
export function anonymiseProwlarrIndexer(row: Row, index: number): Row {
    if (!isRow(row)) return scrubUnknown(row) as Row;
    const n = index + 1;
    const generic = typeof row.implementation === 'string' && GENERIC_IMPLEMENTATION.has(row.implementation);
    const implName = generic ? (row.implementation as string) : 'Indexer';
    const renumbered = new Map<number, number>();
    let k = 0;

    return mapRowWithAllowlist(row, {
        id: v => keepNonStrings(v),
        name: replaceStringOrScrub(`Indexer ${n}`),
        sortName: replaceStringOrScrub(`indexer ${n}`),
        description: replaceStringOrScrub('An indexer.'),
        definitionName: replaceStringOrScrub('Definition'),
        infoLink: replaceStringOrScrub(ANONYMOUS_URL, 'infoLink'),
        indexerUrls: v => (Array.isArray(v) ? [ANONYMOUS_URL] : scrubUnknown(v, 'indexerUrls')),
        legacyUrls: v => (Array.isArray(v) ? [] : scrubUnknown(v, 'legacyUrls')),
        implementation: replaceStringOrScrub(implName),
        implementationName: replaceStringOrScrub(implName),
        configContract: v =>
            typeof v === 'string'
                ? (generic && GENERIC_CONFIG_CONTRACT.has(v) ? v : 'IndexerSettings')
                : keepNonStrings(v),
        protocol: keepEnum(PROWLARR_PROTOCOLS, 'unknown'),
        privacy: keepEnum(PROWLARR_PRIVACY, 'private'),
        language: keepPattern(BCP47_LANGUAGE, 'en-US'),
        encoding: keepPattern(KNOWN_ENCODING, 'Unicode (UTF-8)'),
        added: keepPattern(ISO_TIMESTAMP, '2026-01-01T00:00:00Z'),
        enable: v => keepNonStrings(v),
        redirect: v => keepNonStrings(v),
        supportsRss: v => keepNonStrings(v),
        supportsSearch: v => keepNonStrings(v),
        supportsRedirect: v => keepNonStrings(v),
        supportsPagination: v => keepNonStrings(v),
        appProfileId: v => keepNonStrings(v),
        priority: v => keepNonStrings(v),
        downloadClientId: v => keepNonStrings(v),
        tags: v => keepNonStrings(v),
        capabilities: v => anonymiseProwlarrCapabilities(v, renumbered),
        fields: v =>
            Array.isArray(v)
                ? (v as unknown[]).map(entry => {
                      if (!isRow(entry)) return scrubUnknown(entry);
                      const name = typeof entry.name === 'string' ? entry.name : '';
                      if (isStandardSetting(name)) return standardSetting(entry, name, n, renumbered);
                      k += 1;
                      return neutralSetting(entry, k);
                  })
                : scrubUnknown(v)
    });
}

/** Prowlarr `/api/v1/indexer`: scrubs an array of indexers or any malformed non-array envelope. */
export function anonymiseProwlarrIndexers(body: unknown): unknown {
    return Array.isArray(body) ? (body as unknown[]).map((row, i) => (isRow(row) ? anonymiseProwlarrIndexer(row, i) : scrubUnknown(row))) : scrubUnknown(body);
}

/**
 * An IP literal, with or without a port (`192.0.2.10:9696`, `[2001:db8::1]:9696`)
 * or an IPv6 zone (`fe80::1%eth0`, `%25` inside brackets), split into the
 * address and a function that puts another address back in its place.
 */
const address = (value: string): { ip: string; rest: (ip: string) => string } | undefined => {
    const unzonedV6 = (ip: string): string | undefined => {
        const bare = ip.replace(/%(?:25)?[^%\]]*$/, '');
        return isIP(bare) === 6 ? bare : undefined;
    };
    const bracketed = /^\[([^\]]+)\](:\d+)?$/.exec(value);
    if (bracketed !== null) {
        const port = bracketed[2] ?? '';
        const inner = bracketed[1] ?? '';
        const v6 = unzonedV6(inner);
        if (v6 !== undefined) return { ip: v6, rest: other => `[${other}]${port}` };
        return isIP(inner) === 4 ? { ip: inner, rest: other => `[${other}]${port}` } : undefined;
    }
    const v6 = unzonedV6(value);
    if (v6 !== undefined) return { ip: v6, rest: other => other };
    if (isIP(value) === 4) return { ip: value, rest: other => other };
    const port = /:(\d+)$/.exec(value);
    const bare = value.replace(/:\d+$/, '');
    return port !== null && isIP(bare) === 4 ? { ip: bare, rest: other => `${other}:${port[1]}` } : undefined;
};

/** RFC 5737 documentation IPv4 ranges kept as-is; private and public addresses are rewritten directly. */
const DOC_V4 = /^(?:192\.0\.2\.|198\.51\.100\.|203\.0\.113\.)/;
const PRIVATE_V4 = /^(?:10\.|127\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/;
const DOC_V6 = /^2001:db8:/i;

/** A host name becomes the placeholder host; private and public IP literals become documentation addresses. */
const hostName = (value: unknown): unknown => {
    if (typeof value !== 'string') return keepNonStrings(value);
    if (value === '') return '';
    const found = address(value);
    if (found === undefined) return ANONYMOUS_HOST;
    const v6 = isIP(found.ip) === 6;
    if (v6) {
        // A dotted tail or zone inside the documentation prefix is replaced whole.
        if (DOC_V6.test(found.ip) && !found.ip.includes('.') && found.rest(found.ip) === value) return value;
        return found.rest('2001:db8::10');
    }
    if (DOC_V4.test(found.ip) && found.rest(found.ip) === value) return value;
    return found.rest(PRIVATE_V4.test(found.ip) ? '192.0.2.10' : '203.0.113.10');
};

const KNOWN_ARR_SOURCES = new Set([
    'Radarr',
    'Sonarr',
    'Lidarr',
    'Readarr',
    'Whisparr',
    'Prowlarr',
    'LazyLibrarian',
    'Mylar',
    'Other',
    'App'
]);
const PROWLARR_QUERY_TYPES = new Set(['search', 'tvsearch', 'movie', 'music', 'book', 'caps', 'rss']);
const PROWLARR_EVENT_TYPES = new Set(['unknown', 'releaseGrabbed', 'indexerQuery', 'indexerRss', 'indexerAuth', 'indexerInfo']);
const SORT_KEYS = new Set(['date', 'id', 'sourceTitle', 'indexer', 'eventType']);
const SORT_DIRECTIONS = new Set(['ascending', 'descending']);
const DIGITS = /^\d+$/;

const standardCategoryList = (value: unknown): unknown => {
    if (typeof value !== 'string') return keepNonStrings(value);
    if (value === '') return '';
    const parts = value.split(',');
    const kept = parts.filter(p => DIGITS.test(p) && Number(p) < SITE_CATEGORY);
    return kept.length === parts.length ? value : kept.join(',');
};

/**
 * Prowlarr `history`: allowlists the structural and telemetry fields the
 * adapter and fixtures use, replaces URLs, titles, queries and hosts, and
 * drops unseen keys. Malformed envelopes are scrubbed rather than passed raw.
 */
export function anonymiseProwlarrHistory(body: unknown): unknown {
    if (!isRow(body) || !Array.isArray(body.records)) return scrubUnknown(body);
    return mapRowWithAllowlist(body, {
        page: v => keepNonStrings(v),
        pageSize: v => keepNonStrings(v),
        sortKey: keepEnum(SORT_KEYS, 'date'),
        sortDirection: keepEnum(SORT_DIRECTIONS, 'descending'),
        totalRecords: v => keepNonStrings(v),
        records: v =>
            (v as unknown[]).map((entry, i) => {
                if (!isRow(entry)) return scrubUnknown(entry);
                return mapRowWithAllowlist(entry, {
                    id: val => keepNonStrings(val),
                    indexerId: val => keepNonStrings(val),
                    date: keepPattern(ISO_TIMESTAMP, '2026-01-01T00:00:00Z'),
                    successful: val => keepNonStrings(val),
                    eventType: keepEnum(PROWLARR_EVENT_TYPES, 'unknown'),
                    data: dataVal => {
                        if (!isRow(dataVal)) return scrubUnknown(dataVal);
                        return mapRowWithAllowlist(dataVal, {
                            url: replaceStringOrScrub(ANONYMOUS_URL, 'url'),
                            infoUrl: replaceStringOrScrub(ANONYMOUS_URL, 'infoUrl'),
                            query: q => (typeof q === 'string' && q !== '' ? `Title ${i + 1}` : keepNonStrings(q)),
                            grabTitle: replaceStringOrScrub(`Release.${i + 1}.1080p.WEB-DL.x264-GROUP`),
                            host: h => hostName(h),
                            limit: keepPattern(DIGITS, '0'),
                            offset: keepPattern(DIGITS, '0'),
                            elapsedTime: keepPattern(DIGITS, '0'),
                            queryResults: keepPattern(DIGITS, '0'),
                            cached: keepPattern(DIGITS, '0'),
                            categories: standardCategoryList,
                            queryType: keepEnum(PROWLARR_QUERY_TYPES, 'search'),
                            source: keepEnum(KNOWN_ARR_SOURCES, 'App')
                        });
                    }
                });
            })
    });
}

/**
 * Prowlarr `indexerstats`: each indexer by name, each standard client user
 * agent, and each host that queried it. `indexers` is the `indexer` response
 * from the same capture: an indexer it lists gets the name the indexer
 * anonymiser gave it there, by id, so one placeholder means one indexer in both
 * fixtures. Any other name is numbered after those, and any unseen keys are
 * dropped.
 */
export function anonymiseProwlarrIndexerStats(body: unknown, indexers?: unknown): unknown {
    if (!isRow(body)) return scrubUnknown(body);
    const listed = new Map<unknown, string>(
        Array.isArray(indexers) ? (indexers as unknown[]).flatMap((row, i) => (isRow(row) && row.id !== undefined ? [[row.id, `Indexer ${i + 1}`] as const] : [])) : []
    );
    const rows = Array.isArray(body.indexers) ? (body.indexers as unknown[]).filter(isRow) : [];
    const alias = indexerAliases(
        rows.filter(row => !listed.has(row.indexerId)).map(row => row.indexerName),
        Array.from({ length: Array.isArray(indexers) ? indexers.length : 0 }, (_, i) => i + 1)
    );
    return mapRowWithAllowlist(body, {
        indexers: v =>
            Array.isArray(v)
                ? (v as unknown[]).map(entry => {
                      if (!isRow(entry)) return scrubUnknown(entry);
                      return mapRowWithAllowlist(entry, {
                          indexerId: val => keepNonStrings(val),
                          indexerName: val => (typeof val === 'string' ? (listed.get(entry.indexerId) ?? alias(val)) : keepNonStrings(val)),
                          averageResponseTime: val => keepNonStrings(val),
                          averageGrabResponseTime: val => keepNonStrings(val),
                          numberOfQueries: val => keepNonStrings(val),
                          numberOfGrabs: val => keepNonStrings(val),
                          numberOfRssQueries: val => keepNonStrings(val),
                          numberOfAuthQueries: val => keepNonStrings(val),
                          numberOfFailedQueries: val => keepNonStrings(val),
                          numberOfFailedGrabs: val => keepNonStrings(val),
                          numberOfFailedRssQueries: val => keepNonStrings(val),
                          numberOfFailedAuthQueries: val => keepNonStrings(val),
                          numberOfRejectedQueries: val => keepNonStrings(val),
                          numberOfRejectedGrabs: val => keepNonStrings(val)
                      });
                  })
                : scrubUnknown(v),
        userAgents: v =>
            Array.isArray(v)
                ? (v as unknown[]).map(entry => {
                      if (!isRow(entry)) return scrubUnknown(entry);
                      return mapRowWithAllowlist(entry, {
                          userAgent: keepEnum(KNOWN_ARR_SOURCES, 'Other'),
                          numberOfQueries: val => keepNonStrings(val),
                          numberOfGrabs: val => keepNonStrings(val)
                      });
                  })
                : scrubUnknown(v),
        hosts: v =>
            Array.isArray(v)
                ? (v as unknown[]).map(entry => {
                      if (!isRow(entry)) return scrubUnknown(entry);
                      return mapRowWithAllowlist(entry, {
                          host: val => hostName(val),
                          numberOfQueries: val => keepNonStrings(val),
                          numberOfGrabs: val => keepNonStrings(val)
                      });
                  })
                : scrubUnknown(v)
    });
}

const escape = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Exact RFC 4291 IPv6 address grammar (shared with `test/fixtures.test.ts` so scrubber and guard never drift). */
const IPV6_HEX = '[0-9a-f]{1,4}';
const IPV6_V4 = '(?:\\d{1,3}\\.){3}\\d{1,3}';
const ipv6HexTail = (max: number): string => (max <= 0 ? '' : max === 1 ? IPV6_HEX : `(?:${IPV6_HEX}:){0,${max - 1}}${IPV6_HEX}`);
const ipv6V4Tail = (maxHex: number): string => (maxHex <= 0 ? IPV6_V4 : `(?:${IPV6_HEX}:){0,${maxHex}}${IPV6_V4}`);
export const IPV6_CORE_SOURCE = [
    `(?:${IPV6_HEX}:){7}${IPV6_HEX}`,
    `(?:${IPV6_HEX}:){6}${IPV6_V4}`,
    ...Array.from({ length: 7 }, (_, i) => {
        const left = 7 - i;
        const maxV4Hex = 5 - left;
        const maxHex = 7 - left;
        const parts: string[] = [];
        if (maxV4Hex >= 0) parts.push(`(?:${IPV6_HEX}:){${left}}:(?:${ipv6V4Tail(maxV4Hex)})`);
        if (maxHex > 0) parts.push(`(?:${IPV6_HEX}:){${left}}:(?:${ipv6HexTail(maxHex)})?`);
        else parts.push(`(?:${IPV6_HEX}:){${left}}:`);
        return parts.join('|');
    }),
    `::(?:${ipv6V4Tail(5)}|${ipv6HexTail(7)})?`
].join('|');

/** Matches IPv4 and IPv6 literals (including dotted IPv4 tails, zones and trailing `:port`) inside free-form text. */
const FREE_IPV4 = /(?<!\d|\d\.)(?:\d{1,3}\.){3}\d{1,3}(?![A-Za-z0-9]|\.[A-Za-z0-9])/g;
export const IPV6_LOOKBEHIND = '(?<![0-9a-z]|(?:^|[^0-9a-z])[0-9a-f]{1,4}:|::)';
const FREE_IPV6_LOOKAHEAD = '(?![0-9a-z]|::|:[0-9a-f]{1,4}(?![0-9a-z])|\\.[A-Za-z0-9])';
export const IPV6_FULL_END = '(?![0-9a-z]|\\.[A-Za-z0-9])';
const FREE_IPV6 = new RegExp(
    `${IPV6_LOOKBEHIND}(?:${IPV6_CORE_SOURCE})(?:%(?:25)?[A-Za-z0-9._-]+(?::\\d+)?(?![A-Za-z0-9._%-])|(?::\\d+)?${IPV6_FULL_END})`,
    'gi'
);

const scrubStrayIps = (text: string): string => {
    const withoutV6 = text.replace(FREE_IPV6, match => {
        let port = '';
        let withoutPort = match;
        let hadZone = false;
        const zonePort = /(%(?:25)?[A-Za-z0-9._-]+)(:\d+)?$/.exec(withoutPort);
        if (zonePort !== null) {
            hadZone = true;
            port = zonePort[2] ?? '';
            withoutPort = withoutPort.slice(0, zonePort.index);
        } else if (isIP(withoutPort) !== 6) {
            const portMatch = /:(\d+)$/.exec(withoutPort);
            const candidate = portMatch !== null ? withoutPort.slice(0, -portMatch[0].length) : '';
            if (portMatch === null || isIP(candidate) !== 6) return match;
            withoutPort = candidate;
            port = portMatch[0];
        }
        if (isIP(withoutPort) !== 6) return match;
        if (DOC_V6.test(withoutPort) && !withoutPort.includes('.') && !hadZone) return match;
        if (port === '') return '2001:db8::10';
        const portNum = Number(port.slice(1));
        return portNum <= 65535 ? `[2001:db8::10]${port}` : `2001:db8::10${port}`;
    });
    return withoutV6.replace(FREE_IPV4, match => {
        if (isIP(match) !== 4) return match;
        if (DOC_V4.test(match)) return match;
        return PRIVATE_V4.test(match) ? '192.0.2.10' : '203.0.113.10';
    });
};

/** Safe documentation URLs SABnzbd embeds in blocklist failure messages. */
const BLOCKLIST_SAFE_DOC_URL = /^https:\/\/sabnzbd\.org\/[A-Za-z0-9/_-]+$/i;

const keepString = (val: unknown): unknown => (typeof val === 'string' ? val : keepNonStrings(val));
const keepStringArray = (val: unknown): unknown => (Array.isArray(val) ? (val as unknown[]).map(keepString) : scrubUnknown(val));

const scrubNamedId = (entry: unknown): unknown =>
    isRow(entry) ? mapRowWithAllowlist(entry, { id: v => keepNonStrings(v), name: keepString }) : scrubUnknown(entry);

const scrubNamedIdArray = (val: unknown): unknown =>
    Array.isArray(val) ? (val as unknown[]).map(scrubNamedId) : scrubUnknown(val);

/** Scrubs URLs, credentials, stray IPs and domain-like hostnames from user-defined custom format names. */
const scrubCustomFormatName = (val: unknown): unknown => {
    if (typeof val !== 'string') return keepNonStrings(val);
    const cleaned = scrubStrayIps(redactQueryCredentials(scrubUrls(val)));
    return cleaned.replace(
        /\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}\b/gi,
        host => (host.toLowerCase() === ANONYMOUS_HOST ? host : ANONYMOUS_HOST)
    );
};

const scrubCustomFormatsArray = (val: unknown): unknown =>
    Array.isArray(val)
        ? (val as unknown[]).map(entry =>
              isRow(entry)
                  ? mapRowWithAllowlist(entry, { id: v => keepNonStrings(v), name: scrubCustomFormatName })
                  : scrubUnknown(entry)
          )
        : scrubUnknown(val);

/** Keeps clean public studio URLs (no userinfo, credentials, query, explicit port, IP or private/test TLD); replaces others. */
const scrubMovieWebsite = (val: unknown): unknown => {
    if (typeof val !== 'string') return keepNonStrings(val);
    if (val === '' || val === ANONYMOUS_URL) return val;
    if (/^https?:\/\/[^/?#]+:\d+/i.test(val)) return ANONYMOUS_URL;
    try {
        const parsed = new URL(val);
        const host = unbracket(parsed.hostname).replace(/\.+$/, '');
        if (
            (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
            parsed.username !== '' ||
            parsed.password !== '' ||
            parsed.search !== '' ||
            parsed.hash !== '' ||
            parsed.port !== '' ||
            isIP(host) !== 0 ||
            /(?:^|\.)(?:test|invalid|local|localdomain|lan|internal|home|home\.arpa|localhost|ts\.net|corp)$/i.test(host) ||
            !host.includes('.')
        ) {
            return ANONYMOUS_URL;
        }
        return val;
    } catch {
        return ANONYMOUS_URL;
    }
};

/** Allowlists only clean TMDB and TVDB artwork URLs in blocklist media metadata; any other URL is replaced. */
const PUBLIC_ARTWORK_URL = /^https:\/\/(?:image\.tmdb\.org|artworks\.thetvdb\.com)\/[A-Za-z0-9/_.-]+$/;
const scrubMediaImageUrl = (val: unknown): unknown => {
    if (typeof val !== 'string') return keepNonStrings(val);
    if (val === '' || val === ANONYMOUS_URL || PUBLIC_ARTWORK_URL.test(val)) return val;
    return ANONYMOUS_URL;
};

const scrubBlocklistQuality = (val: unknown): unknown => {
    if (!isRow(val)) return scrubUnknown(val);
    return mapRowWithAllowlist(val, {
        quality: q =>
            isRow(q)
                ? mapRowWithAllowlist(q, {
                      id: v => keepNonStrings(v),
                      name: keepString,
                      source: keepString,
                      resolution: v => keepNonStrings(v),
                      modifier: keepString
                  })
                : scrubUnknown(q),
        revision: r =>
            isRow(r)
                ? mapRowWithAllowlist(r, {
                      version: v => keepNonStrings(v),
                      real: v => keepNonStrings(v),
                      isRepack: v => keepNonStrings(v)
                  })
                : scrubUnknown(r)
    });
};

const scrubMediaImages = (val: unknown): unknown =>
    Array.isArray(val)
        ? (val as unknown[]).map(img =>
              isRow(img)
                  ? mapRowWithAllowlist(img, {
                        coverType: keepString,
                        url: scrubMediaImageUrl,
                        remoteUrl: scrubMediaImageUrl
                    })
                  : scrubUnknown(img)
          )
        : scrubUnknown(val);

const scrubRatingValue = (val: unknown): unknown =>
    isRow(val)
        ? mapRowWithAllowlist(val, {
              votes: v => keepNonStrings(v),
              value: v => keepNonStrings(v),
              type: keepString
          })
        : scrubUnknown(val);

const scrubMovieRatings = (val: unknown): unknown =>
    isRow(val)
        ? mapRowWithAllowlist(val, {
              imdb: scrubRatingValue,
              tmdb: scrubRatingValue,
              metacritic: scrubRatingValue,
              rottenTomatoes: scrubRatingValue,
              trakt: scrubRatingValue
          })
        : scrubUnknown(val);

/**
 * Allowlists the known Radarr `movie` keys inside a blocklist row so unseen
 * nested keys are dropped and unexpected non-string types are scrubbed.
 * Library titles and media paths remain intact here so committed fixtures stay
 * idempotent; library-title and path policy is tracked separately under #37.
 */
const scrubBlocklistMovie = (val: unknown): unknown => {
    if (!isRow(val)) return scrubUnknown(val);
    return mapRowWithAllowlist(val, {
        id: v => keepNonStrings(v),
        title: keepString,
        originalTitle: keepString,
        originalLanguage: scrubNamedId,
        alternateTitles: v => (Array.isArray(v) ? (v as unknown[]).map(item => scrubUnknown(item)) : scrubUnknown(v)),
        secondaryYearSourceId: v => keepNonStrings(v),
        sortTitle: keepString,
        status: keepString,
        overview: keepString,
        inCinemas: keepString,
        physicalRelease: keepString,
        digitalRelease: keepString,
        releaseDate: keepString,
        images: scrubMediaImages,
        website: scrubMovieWebsite,
        year: v => keepNonStrings(v),
        youTubeTrailerId: keepString,
        studio: keepString,
        path: keepString,
        qualityProfileId: v => keepNonStrings(v),
        movieFileId: v => keepNonStrings(v),
        monitored: v => keepNonStrings(v),
        minimumAvailability: keepString,
        isAvailable: v => keepNonStrings(v),
        folderName: keepString,
        runtime: v => keepNonStrings(v),
        cleanTitle: keepString,
        imdbId: keepString,
        tmdbId: v => keepNonStrings(v),
        titleSlug: keepString,
        certification: keepString,
        genres: keepStringArray,
        keywords: keepStringArray,
        tags: v => keepNonStrings(v),
        added: keepString,
        ratings: scrubMovieRatings,
        collection: c =>
            isRow(c) ? mapRowWithAllowlist(c, { title: keepString, tmdbId: v => keepNonStrings(v) }) : scrubUnknown(c),
        popularity: v => keepNonStrings(v),
        lastSearchTime: keepString
    });
};

/** Allowlists the known Sonarr `series` keys inside a blocklist row (library titles/paths tracked under #37). */
const scrubBlocklistSeries = (val: unknown): unknown => {
    if (!isRow(val)) return scrubUnknown(val);
    return mapRowWithAllowlist(val, {
        id: v => keepNonStrings(v),
        title: keepString,
        sortTitle: keepString,
        status: keepString,
        ended: v => keepNonStrings(v),
        overview: keepString,
        network: keepString,
        airTime: keepString,
        images: scrubMediaImages,
        originalLanguage: scrubNamedId,
        seasons: v =>
            Array.isArray(v)
                ? (v as unknown[]).map(s =>
                      isRow(s)
                          ? mapRowWithAllowlist(s, { seasonNumber: n => keepNonStrings(n), monitored: m => keepNonStrings(m) })
                          : scrubUnknown(s)
                  )
                : scrubUnknown(v),
        year: v => keepNonStrings(v),
        path: keepString,
        qualityProfileId: v => keepNonStrings(v),
        seasonFolder: v => keepNonStrings(v),
        monitored: v => keepNonStrings(v),
        monitorNewItems: keepString,
        useSceneNumbering: v => keepNonStrings(v),
        runtime: v => keepNonStrings(v),
        tvdbId: v => keepNonStrings(v),
        tvRageId: v => keepNonStrings(v),
        tvMazeId: v => keepNonStrings(v),
        tmdbId: v => keepNonStrings(v),
        firstAired: keepString,
        lastAired: keepString,
        seriesType: keepString,
        cleanTitle: keepString,
        imdbId: keepString,
        titleSlug: keepString,
        certification: keepString,
        genres: keepStringArray,
        tags: v => keepNonStrings(v),
        added: keepString,
        ratings: scrubRatingValue,
        languageProfileId: v => keepNonStrings(v)
    });
};

/**
 * A Radarr or Sonarr `blocklist` page: which indexer each release came from.
 * Allowlists the known paged record keys and nested shapes, scrubs URLs, query
 * credentials and stray IPs in `message` before aliasing indexer names in a
 * single pass, and drops unseen keys.
 */
export function anonymiseArrBlocklist(body: unknown): unknown {
    if (!isRow(body) || !Array.isArray(body.records)) return scrubUnknown(body);
    const rawRecords = body.records as unknown[];
    const indexerNames = rawRecords.filter(isRow).map(row => row.indexer);
    const alias = indexerAliases(indexerNames);
    const knownIndexers = new Map<string, string>();
    for (const raw of indexerNames) {
        if (typeof raw !== 'string' || raw === '') continue;
        const mapped = alias(raw);
        if (typeof mapped !== 'string' || mapped === raw) continue;
        knownIndexers.set(raw.toLowerCase(), mapped);
        if (raw.endsWith(SYNCED)) {
            const bare = raw.slice(0, -SYNCED.length);
            const bareMapped = mapped.endsWith(SYNCED) ? mapped.slice(0, -SYNCED.length) : mapped;
            if (bare !== '' && bare !== bareMapped && !knownIndexers.has(bare.toLowerCase())) {
                knownIndexers.set(bare.toLowerCase(), bareMapped);
            }
        }
    }
    const sortedKeys = [...knownIndexers.keys()].sort((a, b) => b.length - a.length);
    const protectedTokens = [
        escape(ANONYMOUS_URL),
        'https:\\/\\/sabnzbd\\.org\\/[A-Za-z0-9/_-]+',
        escape('magnet:?xt=urn:btih:__REDACTED__'),
        '(?:192\\.0\\.2|198\\.51\\.100|203\\.0\\.113)\\.\\d{1,3}',
        '2001:db8(?::[0-9a-f]{0,4})+',
        `(?:^|[?&;#\\s('"/]|&amp;|%(?:25){0,2}(?:3f|26|3b|23|2f|20|09|0a|0d|28|27|22))(?:(?!%(?:25){0,2}(?:3f|26|3b|23|3d|2f|20|09|0a|0d|28|27|22))[^=&?;/#\\s('"])+=${escape(REDACTED)}`,
        `(?:^|[?&;#\\s('"/]|&amp;|%(?:25){0,2}(?:3f|26|3b|23|2f|20|09|0a|0d|28|27|22))(?:(?!%(?:25){0,2}(?:3f|26|3b|23|3d|2f|20|09|0a|0d|28|27|22))[^=&?;/#\\s('"])+%(?:25){0,2}3d${escape(REDACTED)}`
    ].join('|');
    const indexerRe =
        sortedKeys.length === 0
            ? undefined
            : new RegExp(`${protectedTokens}|(?<![A-Za-z0-9])(?:${sortedKeys.map(escape).join('|')})(?![A-Za-z0-9])`, 'gi');

    const scrubMessage = (value: unknown): unknown => {
        if (typeof value !== 'string') return keepNonStrings(value);
        // Scrub URLs, query credentials and stray IPs FIRST so an indexer named
        // e.g. `apikey`, `sabnzbd` or `18` cannot corrupt credentials, docs URLs or IPs.
        const withoutUrls = scrubUrls(value, url => BLOCKLIST_SAFE_DOC_URL.test(url));
        const withoutCreds = redactQueryCredentials(withoutUrls);
        const withoutIps = scrubStrayIps(withoutCreds);
        return indexerRe === undefined
            ? withoutIps
            : withoutIps.replace(indexerRe, match => knownIndexers.get(match.toLowerCase()) ?? match);
    };

    return mapRowWithAllowlist(body, {
        page: v => keepNonStrings(v),
        pageSize: v => keepNonStrings(v),
        sortKey: keepEnum(SORT_KEYS, 'date'),
        sortDirection: keepEnum(SORT_DIRECTIONS, 'descending'),
        totalRecords: v => keepNonStrings(v),
        records: v =>
            (v as unknown[]).map(entry => {
                if (!isRow(entry)) return scrubUnknown(entry);
                return mapRowWithAllowlist(entry, {
                    id: val => keepNonStrings(val),
                    movieId: val => keepNonStrings(val),
                    seriesId: val => keepNonStrings(val),
                    episodeIds: val => keepNonStrings(val),
                    sourceTitle: keepString,
                    languages: scrubNamedIdArray,
                    quality: scrubBlocklistQuality,
                    customFormats: scrubCustomFormatsArray,
                    date: keepPattern(ISO_TIMESTAMP, '2026-01-01T00:00:00Z'),
                    protocol: keepEnum(PROWLARR_PROTOCOLS, 'unknown'),
                    indexer: val => (typeof val === 'string' ? alias(val) : keepNonStrings(val)),
                    message: scrubMessage,
                    movie: scrubBlocklistMovie,
                    series: scrubBlocklistSeries
                });
            })
    });
}

/** What a news server becomes: `news1.example.test`, `news2.example.test`. */
const PLACEHOLDER_SERVER = /^news[1-9]\d*\.example\.test$/i;

const scrubDailyStats = (value: unknown): unknown => {
    if (!isRow(value)) return scrubUnknown(value);
    const out: Row = {};
    for (const [k, v] of Object.entries(value)) {
        if (ISO_DATE.test(k)) out[k] = keepNonStrings(v);
    }
    return out;
};

const scrubSabnzbdServerEntry = (value: unknown): unknown => {
    if (!isRow(value)) return scrubUnknown(value);
    return mapRowWithAllowlist(value, {
        total: v => keepNonStrings(v),
        month: v => keepNonStrings(v),
        week: v => keepNonStrings(v),
        day: v => keepNonStrings(v),
        daily: scrubDailyStats,
        articles_tried: scrubDailyStats,
        articles_success: scrubDailyStats,
        articles_failed: scrubDailyStats
    });
};

/** SABnzbd `server_stats`: the `servers` object is keyed by the news server's name. */
export function anonymiseSabnzbdServerStats(body: unknown): unknown {
    if (!isRow(body) || !isRow(body.servers)) return scrubUnknown(body);
    const entries = Object.entries(body.servers);
    const taken = new Set(entries.map(([host]) => host.toLowerCase()).filter(host => PLACEHOLDER_SERVER.test(host)));
    let next = 1;
    const renamed = entries.map(([host, stats]): [string, unknown] => {
        const cleanStats = scrubSabnzbdServerEntry(stats);
        if (PLACEHOLDER_SERVER.test(host)) return [host, cleanStats];
        while (taken.has(`news${next}.example.test`)) next++;
        const placeholder = `news${next}.example.test`;
        taken.add(placeholder);
        return [placeholder, cleanStats];
    });
    return mapRowWithAllowlist(body, {
        total: v => keepNonStrings(v),
        month: v => keepNonStrings(v),
        week: v => keepNonStrings(v),
        day: v => keepNonStrings(v),
        servers: () => Object.fromEntries(renamed)
    });
}

/**
 * Extracts only each server's `name`, current `host` and optional `port` and
 * `displayname` from SABnzbd's `mode=get_config&section=servers` response,
 * discarding credentials immediately. Throws if the response or any server
 * entry is malformed or lacks a non-empty `host`, so capture skips `warnings`
 * rather than writing an under-scrubbed fixture.
 */
export function sabnzbdServerHosts(configBody: unknown): SabnzbdServer[] {
    if (!isRow(configBody) || !isRow(configBody.config)) {
        throw new Error('SABnzbd get_config&section=servers returned no config object');
    }
    const raw = configBody.config.servers;
    const parseEntry = (entry: unknown, fallbackName = ''): SabnzbdServer => {
        if (!isRow(entry)) throw new Error('SABnzbd get_config&section=servers returned a malformed server entry');
        const name = typeof entry.name === 'string' && entry.name.trim() !== '' ? entry.name.trim() : fallbackName;
        const host = typeof entry.host === 'string' ? entry.host.trim() : '';
        if (host === '') throw new Error('SABnzbd get_config&section=servers entry is missing a host');
        const rawPort = entry.port;
        const port =
            typeof rawPort === 'number' && Number.isInteger(rawPort) && rawPort > 0
                ? rawPort
                : typeof rawPort === 'string' && /^\d+$/.test(rawPort.trim())
                  ? rawPort.trim()
                  : undefined;
        const displayname = typeof entry.displayname === 'string' && entry.displayname.trim() !== '' ? entry.displayname.trim() : undefined;
        return {
            name,
            host,
            ...(port === undefined ? {} : { port }),
            ...(displayname === undefined ? {} : { displayname })
        };
    };
    if (Array.isArray(raw)) return raw.map(entry => parseEntry(entry));
    if (isRow(raw)) return Object.entries(raw).map(([key, entry]) => parseEntry(entry, key.trim()));
    throw new Error('SABnzbd get_config&section=servers returned no servers list');
}

/**
 * In-memory join between a capture run's `soFar` map and the `{ name, host, displayname }`
 * list extracted from `mode=get_config&section=servers`. Neither the config
 * response nor this join is ever written to disk or placed in `soFar`.
 */
const sabnzbdServersByCapture = new WeakMap<Map<string, unknown>, readonly SabnzbdServer[]>();

/**
 * Fetches `warnings` alongside `mode=get_config&section=servers` in memory so
 * `captureSabnzbdWarnings` can map each server's name and display name to its
 * current host even after the operator edited the server's address. Never
 * returns or persists the server config or credentials.
 */
export async function fetchSabnzbdWarnings(
    http: JsonReader,
    captured: Map<string, unknown>
): Promise<{ path: string; body: unknown }> {
    const [configBody, warningsBody] = await Promise.all([
        http.get<unknown>(SABNZBD_SERVERS_CONFIG_PATH),
        http.get<unknown>(SABNZBD_WARNINGS_PATH)
    ]);
    // Extract only { name, host, displayname } and drop credentials before returning.
    const servers = sabnzbdServerHosts(configBody);
    sabnzbdServersByCapture.set(captured, servers);
    return { path: SABNZBD_WARNINGS_PATH, body: warningsBody };
}

const WARNING_TYPES = new Set(['WARNING', 'ERROR', 'INFO']);
/** Matches SABnzbd's source location format (`newswrapper.py705`, `downloader.py:777`) or `unknown`. */
const WARNING_ORIGIN = /^(?:[a-z_][a-z0-9_]*\.py(?::?\d+)?|unknown)$/i;

const unbracket = (host: string): string => (host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host);

/** Splits `<host>:<port>` or `[<ipv6>]:<port>` into host and port, leaving bare IPv6 literals intact. */
const splitHostPort = (token: string): { host: string; port?: string } => {
    const bracketed = /^\[([^\]]+)\]:(\d+)$/.exec(token);
    if (bracketed !== null) return { host: bracketed[1]!, port: bracketed[2]! };
    if (isIP(unbracket(token)) === 6) return { host: unbracket(token) };
    const hostPort = /^([^:]+):(\d+)$/.exec(token);
    if (hostPort !== null) return { host: hostPort[1]!, port: hostPort[2]! };
    return { host: unbracket(token) };
};

const DOC_V6_PROTECTED = /^2001:db8(?::[0-9a-f]{0,4})+(?::\d+)?$/i;
const DOC_V4_PROTECTED = /^(?:192\.0\.2|198\.51\.100|203\.0\.113)\.\d{1,3}$/;

type HostAliasEntry = {
    token: string;
    replacement: string;
    exactCase: boolean;
    serverContextOnly: boolean;
};

const SERVER_CONTEXT_PREFIX = '(?<=(?<!\\p{L})(?:server|serveur|servidor|serwer\\p{L}*|сервер\\p{L}*)\\s+|服务器\\s*|@|\\()';

/**
 * Builds one alternation branch for a configured server token. IPv6 literals
 * strip optional zone suffixes and reject longer IPv6 tails while allowing
 * label prefixes (`host:2001:...`) and tight prose colons (`2001:2::1:failed`);
 * dotted hostnames match even when a localized SABnzbd template omits the space
 * before a verb (e.g. Dutch `Server %srapporteerde:`) while refusing to chop
 * longer domains; single-character or numeric names match only in server
 * contexts so they cannot rewrite ordinary prose words or durations.
 */
const hostTokenBranch = (token: string, serverContextOnly = false): string => {
    const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(token);
    if (bracketed !== null && isIP(bracketed[1]!) === 6) {
        const portSuffix = bracketed[2] !== undefined ? `:${bracketed[2]}` : '';
        return `\\[${escape(bracketed[1]!)}(?:%(?:25)?[A-Za-z0-9._-]+)?\\]${portSuffix}`;
    }
    if (isIP(token) === 6) {
        return `${IPV6_LOOKBEHIND}${escape(token)}(?:%(?:25)?[A-Za-z0-9._-]+(?![A-Za-z0-9._%-])|${FREE_IPV6_LOOKAHEAD})`;
    }
    if (token.includes('.')) {
        if (token.endsWith('.')) {
            return `(?<![A-Za-z0-9.-])${escape(token)}(?![A-Za-z0-9-])`;
        }
        if (isIP(token) === 4 || /:\d+$/.test(token)) {
            return `(?<![A-Za-z0-9.-])${escape(token)}(?![0-9A-Za-z-]|\\.[A-Za-z0-9])`;
        }
        return `(?<![A-Za-z0-9.-])${escape(token)}(?![0-9-]|\\.[A-Za-z0-9]|[A-Za-z0-9-]*\\.[A-Za-z0-9])`;
    }
    if (serverContextOnly) {
        return `${SERVER_CONTEXT_PREFIX}${escape(token)}(?=rapporteerde:|(?![0-9A-Za-z-]|\\.[A-Za-z0-9]|:[0-9A-Fa-f]*:))`;
    }
    if (token.length < 3 || /^[0-9a-f]{1,4}$/i.test(token)) {
        return `(?<![0-9A-Za-z.:-])${escape(token)}(?=rapporteerde:|(?![0-9A-Za-z-]|\\.[A-Za-z0-9]|:[0-9A-Fa-f]*:))`;
    }
    return `(?<![A-Za-z0-9.-])${escape(token)}(?=rapporteerde:|(?![A-Za-z0-9-]|\\.[A-Za-z0-9]))`;
};

/**
 * SABnzbd `warnings`: a warning can name a news server in any wording. Each
 * server `server_stats` listed (`serverStats`, its response from the same
 * capture) and each `{ name, host, port, displayname }` read in memory from
 * `mode=get_config&section=servers` (`servers`) becomes its `newsN.example.test`
 * placeholder wherever it appears in a single pass. Connection failures,
 * thread-host prefixes, unconfigured localized server hosts, provider-supplied
 * NNTP response text in brackets or after colons in any locale, article
 * message-ids, URLs, query credentials and stray non-documentation IP literals
 * are also scrubbed.
 */
export function anonymiseSabnzbdWarnings(
    body: unknown,
    serverStats?: unknown,
    servers: readonly SabnzbdServer[] = []
): unknown {
    if (!isRow(body) || !Array.isArray(body.warnings)) return scrubUnknown(body);

    const statsKeys = isRow(serverStats) && isRow(serverStats.servers) ? Object.keys(serverStats.servers) : [];
    const renamed = isRow(serverStats) ? anonymiseSabnzbdServerStats(serverStats) : undefined;
    const placeholders = isRow(renamed) && isRow(renamed.servers) ? Object.keys(renamed.servers) : [];

    const statsPlaceholders = new Set(placeholders.map(p => p.toLowerCase()).filter(p => PLACEHOLDER_SERVER.test(p)));
    const taken = new Set<string>([
        ...statsPlaceholders,
        ...servers
            .map(s => s.name.trim().toLowerCase())
            .filter(name => PLACEHOLDER_SERVER.test(name) && !statsPlaceholders.has(name))
    ]);
    const placeholderByName = new Map<string, string>();
    statsKeys.forEach((name, i) => {
        placeholderByName.set(name, placeholders[i] ?? 'news1.example.test');
    });

    let next = 1;
    const allocPlaceholder = (): string => {
        while (taken.has(`news${next}.example.test`)) next++;
        const made = `news${next}.example.test`;
        taken.add(made);
        return made;
    };

    // Map current configured hosts first so that if one server's edited current
    // host matches another server's old name, warnings resolve to the current host's placeholder.
    // Exact-case short tokens use a distinct map key so e.g. `EU` and `eu` can coexist.
    const aliasMap = new Map<string, HostAliasEntry>();
    const exactAliasMap = new Map<string, HostAliasEntry>();
    const registerToken = (
        token: string,
        replacement: string,
        overwrite: boolean,
        exactCase = false,
        serverContextOnly = false
    ): void => {
        const clean = token.trim();
        if (clean === '' || PLACEHOLDER_SERVER.test(clean) || clean.toLowerCase() === replacement.toLowerCase()) return;
        const entry: HostAliasEntry = { token: clean, replacement, exactCase, serverContextOnly };
        if (exactCase) {
            if (overwrite || !exactAliasMap.has(clean)) exactAliasMap.set(clean, entry);
        } else {
            const key = clean.toLowerCase();
            if (overwrite || !aliasMap.has(key)) aliasMap.set(key, entry);
        }
    };

    const addHostTokens = (
        rawToken: string,
        placeholder: string,
        overwrite: boolean,
        requireHostLike = false,
        configPort?: string
    ): void => {
        const clean = rawToken.trim();
        if (clean === '' || PLACEHOLDER_SERVER.test(clean)) return;
        const hasHostPunct = clean.includes('.') || clean.includes(':');
        const { host, port: parsedPort } = splitHostPort(clean);
        const unzonedHost = host.replace(/%(?:25)?[A-Za-z0-9._-]+$/, '');
        const canonicalHost = unzonedHost.endsWith('.') && unzonedHost.length > 1 ? unzonedHost.slice(0, -1) : unzonedHost;
        const effectivePort = parsedPort ?? configPort;
        const isPureNumericLabel = requireHostLike && !hasHostPunct && /^\d+$/.test(canonicalHost);
        const isSingleCharLabel = requireHostLike && !hasHostPunct && canonicalHost.length === 1;
        const isShortLabel = requireHostLike && !hasHostPunct && canonicalHost.length < 3;
        const serverContextOnly = isPureNumericLabel || isSingleCharLabel;

        if (effectivePort !== undefined && canonicalHost !== '') {
            const withPort = `${placeholder}:${effectivePort}`;
            if (parsedPort !== undefined) registerToken(clean, withPort, overwrite);
            registerToken(`${canonicalHost}:${effectivePort}`, withPort, overwrite);
            if (canonicalHost.includes('.') && isIP(canonicalHost) === 0) {
                registerToken(`${canonicalHost}.:${effectivePort}`, withPort, overwrite);
            }
            if (unzonedHost !== canonicalHost) registerToken(`${unzonedHost}:${effectivePort}`, withPort, overwrite);
            if (isIP(canonicalHost) === 6) registerToken(`[${canonicalHost}]:${effectivePort}`, withPort, overwrite);
        } else if (parsedPort === undefined) {
            registerToken(clean, placeholder, overwrite, isShortLabel, serverContextOnly);
        }

        if (canonicalHost !== '') {
            // When two configured servers share one host on different ports, keep the
            // first server's bare-host mapping while each `host:port` keeps its own alias.
            const bareOverwrite = configPort !== undefined ? false : overwrite;
            registerToken(host, placeholder, bareOverwrite, isShortLabel, serverContextOnly);
            if (canonicalHost !== host) {
                registerToken(canonicalHost, placeholder, bareOverwrite, isShortLabel, serverContextOnly);
                registerToken(`${canonicalHost}.`, placeholder, bareOverwrite);
            } else if (canonicalHost.includes('.') && isIP(canonicalHost) === 0) {
                registerToken(`${canonicalHost}.`, placeholder, bareOverwrite);
            }
            if (isIP(canonicalHost) === 6) registerToken(`[${canonicalHost}]`, placeholder, bareOverwrite);
        }
    };

    const assignedConfigPlaceholders = new Set<string>();
    const requiredHosts: string[] = [];
    for (const server of servers) {
        const name = server.name.trim();
        const host = server.host.trim();
        const configPort = server.port !== undefined ? String(server.port).trim() : undefined;
        let placeholder = name !== '' ? placeholderByName.get(name) : undefined;
        if (placeholder === undefined) {
            const lowerName = name.toLowerCase();
            if (
                name !== '' &&
                PLACEHOLDER_SERVER.test(name) &&
                !statsPlaceholders.has(lowerName) &&
                !assignedConfigPlaceholders.has(lowerName)
            ) {
                placeholder = lowerName;
                assignedConfigPlaceholders.add(lowerName);
            } else {
                placeholder = allocPlaceholder();
            }
            if (name !== '') placeholderByName.set(name, placeholder);
        }
        if (host !== '') {
            addHostTokens(host, placeholder, true, false, configPort);
            const { host: parsedHost } = splitHostPort(host);
            const canonical = parsedHost.replace(/%(?:25)?[A-Za-z0-9._-]+$/, '').replace(/\.$/, '');
            if (
                canonical.length >= 3 &&
                !PLACEHOLDER_SERVER.test(canonical) &&
                !DOC_V4_PROTECTED.test(canonical) &&
                !DOC_V6_PROTECTED.test(canonical)
            ) {
                requiredHosts.push(canonical);
            }
        }
        if (server.displayname !== undefined && server.displayname.trim() !== '') {
            addHostTokens(server.displayname, placeholder, false, true);
        }
    }

    for (const [name, placeholder] of placeholderByName) {
        addHostTokens(name, placeholder, false, true);
    }

    // Longest first, so a host that is a suffix of another does not cut it in two.
    const known = [...aliasMap.values(), ...exactAliasMap.values()].sort((a, b) => b.token.length - a.token.length);
    const protectedBranches = [
        escape(ANONYMOUS_URL),
        'https:\\/\\/sabnzbd\\.org\\/[A-Za-z0-9/_-]+',
        escape('magnet:?xt=urn:btih:__REDACTED__'),
        'news[1-9]\\d*\\.example\\.test(?::\\d+)?',
        '2001:db8(?::[0-9a-f]{0,4})+(?::\\d+)?',
        '(?:192\\.0\\.2|198\\.51\\.100|203\\.0\\.113)\\.\\d{1,3}',
        `(?:^|[?&;#\\s('"/]|&amp;|%(?:25){0,2}(?:3f|26|3b|23|2f|20|09|0a|0d|28|27|22))(?:(?!%(?:25){0,2}(?:3f|26|3b|23|3d|2f|20|09|0a|0d|28|27|22))[^=&?;/#\\s('"])+=${escape(REDACTED)}`,
        `(?:^|[?&;#\\s('"/]|&amp;|%(?:25){0,2}(?:3f|26|3b|23|2f|20|09|0a|0d|28|27|22))(?:(?!%(?:25){0,2}(?:3f|26|3b|23|3d|2f|20|09|0a|0d|28|27|22))[^=&?;/#\\s('"])+%(?:25){0,2}3d${escape(REDACTED)}`
    ];
    const protectedRe = new RegExp(`^(?:${protectedBranches.join('|')})$`, 'iu');
    const hostRe =
        known.length === 0
            ? undefined
            : new RegExp(
                  [...protectedBranches, ...known.map(entry => hostTokenBranch(entry.token, entry.serverContextOnly))].join('|'),
                  'giu'
              );

    const failClosedChecks = requiredHosts.map(host => ({
        host,
        pattern: new RegExp(hostTokenBranch(host), 'iu')
    }));

    const fallback = 'news1.example.test';
    const resolveAlias = (rawHost: string, port?: string): string | undefined => {
        const bare = unbracket(rawHost).replace(/%(?:25)?[A-Za-z0-9._-]+$/, '').replace(/\.$/, '');
        if (PLACEHOLDER_SERVER.test(bare)) return port !== undefined ? `${bare.toLowerCase()}:${port}` : bare.toLowerCase();
        if (port !== undefined) {
            const withPort = aliasMap.get(`${bare}:${port}`.toLowerCase());
            if (withPort !== undefined) return withPort.replacement;
        }
        const byBare = aliasMap.get(bare.toLowerCase()) ?? exactAliasMap.get(bare);
        if (byBare !== undefined) return port !== undefined ? `${byBare.replacement}:${port}` : byBare.replacement;
        return undefined;
    };
    const neutral = (host: string): string => resolveAlias(host) ?? fallback;

    const scrubText = (text: string): string => {
        const rewrittenHosts = new Set<string>();
        const rememberRewritten = (host: string): void => {
            const { host: parsed } = splitHostPort(host.trim());
            const cleaned = unbracket(parsed).replace(/%(?:25)?[A-Za-z0-9._-]+$/, '').replace(/\.$/, '');
            if (cleaned.length >= 3 && !PLACEHOLDER_SERVER.test(cleaned)) rewrittenHosts.add(cleaned);
        };

        // Scrub URLs and query credentials FIRST so a server named or displayed as e.g. `apikey`
        // can never rewrite a credential parameter name and hide its secret value.
        const withoutCreds = redactQueryCredentials(scrubUrls(text, url => BLOCKLIST_SAFE_DOC_URL.test(url)));
        // Next replace known configured server tokens in a single pass while protecting placeholders and redacted params.
        const withHosts =
            hostRe === undefined
                ? withoutCreds
                : withoutCreds.replace(hostRe, match => {
                      if (protectedRe.test(match)) return match;
                      const stripped = match.replace(/%(?:25)?[A-Za-z0-9._-]+(?=\]|$)/g, '');
                      const exact = exactAliasMap.get(stripped);
                      if (exact !== undefined) return exact.replacement;
                      const entry = aliasMap.get(stripped.toLowerCase());
                      if (entry !== undefined) return entry.replacement;
                      return match;
                  });
        // Catch connection failures for removed or unbracketed-IPv6 servers, allowing optional space before `(` and Unicode hosts (including combining marks).
        const withConn = withHosts.replace(
            /(?<![\p{L}\p{M}0-9._-])(\d+@)([\p{L}\p{M}\p{N}_.:[\]%-]+?):(\d+)(\s*\()([\p{L}\p{M}\p{N}_.:[\]%-]*)(\))/gu,
            (_all: string, at: string, first: string, portNum: string, sep: string, second: string, close: string) => {
                const resolvedPrimary = resolveAlias(first, portNum);
                if (resolvedPrimary === undefined) rememberRewritten(first);
                const primaryWithPort = resolvedPrimary ?? `${neutral(first)}:${portNum}`;
                const primaryHost = primaryWithPort.replace(/:\d+$/, '');
                let canon: string;
                if (second === '') {
                    canon = '';
                } else if (PLACEHOLDER_SERVER.test(unbracket(second))) {
                    canon = unbracket(second).toLowerCase();
                } else {
                    const resolvedSecond = resolveAlias(second);
                    if (resolvedSecond === undefined) rememberRewritten(second);
                    canon = resolvedSecond ?? primaryHost;
                }
                return `${at}${primaryWithPort}${sep}${canon}${close}`;
            }
        );
        // Catch `<thread>@<host>[:<port>]` forms without parenthesized canonnames, including unbracketed IPv6 (with dotted-IPv4 tails) and Unicode hosts.
        const withThreadHosts = withConn.replace(
            new RegExp(
                `(?<![\\p{L}\\p{M}0-9._-])(\\d+@)(\\[[^\\]]+\\](?::\\d{1,5})?|(?:${IPV6_CORE_SOURCE})(?:%(?:25)?[A-Za-z0-9._-]+)?(?::\\d{1,5})?|[\\p{L}\\p{M}\\p{N}_.-]+(?::\\d{1,5})?)(?=:|$|\\s|[),;])`,
                'giu'
            ),
            (_all: string, at: string, rawHostPort: string) => {
                const bracketed = /^\[([^\]]+)\](?::(\d{1,5}))?$/.exec(rawHostPort);
                if (bracketed !== null) {
                    const port = bracketed[2];
                    const resolved = resolveAlias(bracketed[1]!, port);
                    if (resolved === undefined) rememberRewritten(bracketed[1]!);
                    return `${at}${resolved ?? (port !== undefined ? `${fallback}:${port}` : fallback)}`;
                }
                const direct = resolveAlias(rawHostPort);
                if (direct !== undefined) return `${at}${direct}`;
                const portMatch = /^(.+):(\d{1,5})$/.exec(rawHostPort);
                if (portMatch !== null && Number(portMatch[2]) <= 65535) {
                    const hostPart = portMatch[1]!;
                    const port = portMatch[2]!;
                    const byHostPort = resolveAlias(hostPart, port);
                    if (byHostPort !== undefined) return `${at}${byHostPort}`;
                    const hostUnzoned = hostPart.replace(/%(?:25)?[A-Za-z0-9._-]+$/, '');
                    if (isIP(hostUnzoned) === 6 || isIP(rawHostPort.replace(/%(?:25)?[A-Za-z0-9._-]+$/, '')) !== 6) {
                        rememberRewritten(hostPart);
                        return `${at}${fallback}:${port}`;
                    }
                }
                rememberRewritten(rawHostPort);
                return `${at}${fallback}`;
            }
        );
        // Catch unconfigured server hosts in localized SABnzbd templates (en/nl/fr/es/pl/ru/zh/tr),
        // including IPv4, IPv6 (with `::` and dotted-IPv4 tails), trailing-dot FQDNs, non-ASCII hostnames,
        // and single-label hosts before known SABnzbd predicates.
        const isKeptServerHost = (host: string): boolean =>
            PLACEHOLDER_SERVER.test(host) || /^news[1-9]\d*\.example\.test(?::\d+)?[a-z]*\.?$/i.test(host);
        const UNICODE_FQDN = '(?:[\\p{L}\\p{M}0-9](?:[\\p{L}\\p{M}0-9-]*[\\p{L}\\p{M}0-9])?\\.)+[\\p{L}\\p{M}]{2,}\\.?(?![\\p{L}\\p{M}0-9-])';
        const withServerHosts = withThreadHosts
            .replace(
                new RegExp(
                    `((?<!\\p{L})(?:server|serveur|servidor|serwer\\p{L}*|сервер\\p{L}*)\\s+|服务器\\s*)(\\[[^\\]]+\\](?::\\d{1,5})?|(?:${IPV6_CORE_SOURCE})(?:%(?:25)?[A-Za-z0-9._-]+)?(?::\\d{1,5})?|(?:\\d{1,3}\\.){3}\\d{1,3}(?::\\d{1,5})?|${UNICODE_FQDN}(?::\\d{1,5})?)(?=$|[\\s:,;!?[\\])]|\\.(?![\\p{L}\\p{M}0-9])|[a-z]+:)`,
                    'giu'
                ),
                (_all: string, lead: string, host: string) => {
                    if (isKeptServerHost(host)) return `${lead}${host}`;
                    rememberRewritten(host);
                    return `${lead}${fallback}`;
                }
            )
            .replace(
                /(\b(?:server|serveur|servidor)\s+)([\p{L}\p{M}0-9][\p{L}\p{M}0-9_-]*)(?=rapporteerde:|\s+(?:reported:|\[|will be ignored\b|requires\b))/giu,
                (_all: string, lead: string, host: string) => {
                    if (isKeptServerHost(host)) return `${lead}${host}`;
                    const resolved = resolveAlias(host);
                    if (resolved !== undefined) return `${lead}${resolved}`;
                    rememberRewritten(host);
                    return `${lead}${fallback}`;
                }
            )
            .replace(
                new RegExp(
                    `(?<![\\p{L}\\p{M}0-9.-])(\\[[^\\]]+\\]|(?:${IPV6_CORE_SOURCE})|(?:\\d{1,3}\\.){3}\\d{1,3}|${UNICODE_FQDN})(\\s+sunucusu\\b)`,
                    'giu'
                ),
                (_all: string, host: string, suffix: string) => {
                    if (isKeptServerHost(host)) return `${host}${suffix}`;
                    rememberRewritten(host);
                    return `${fallback}${suffix}`;
                }
            );
        // Replace any repeated occurrence of a rewritten unconfigured host in the same warning
        // (for example, the hostname repeated inside an untrusted-certificate bracket).
        let withRepeatedHosts = withServerHosts;
        if (rewrittenHosts.size > 0) {
            const repeatBranches = [...rewrittenHosts]
                .sort((a, b) => b.length - a.length)
                .map(host => hostTokenBranch(host));
            const repeatRe = new RegExp([...protectedBranches, ...repeatBranches].join('|'), 'giu');
            withRepeatedHosts = withServerHosts.replace(repeatRe, match => (protectedRe.test(match) ? match : fallback));
        }
        // Replace provider-controlled NNTP response text in brackets (`[481 ...]`) or after colons in any locale,
        // and scrub NNTP article message-ids in any language.
        const withoutProviderText = withRepeatedHosts
            .replace(/\[\s*(\d{3})\b[^\]]*\]/g, '[$1 (provider response redacted)]')
            .replace(
                /(news[1-9]\d*\.example\.test(?::\d+)?)([\p{L}\s'-]{1,120}:)\s+(?:(\d{3})(?![0-9])[\s\S]*|[\s\S]+)$/iu,
                (_all: string, server: string, verb: string, code?: string) =>
                    code !== undefined
                        ? `${server}${verb} ${code} (provider response redacted)`
                        : `${server}${verb} (provider response redacted)`
            )
            .replace(
                /(news[1-9]\d*\.example\.test(?::\d+)?:)\s+(\d{3})(?![0-9])[\s\S]*$/i,
                '$1 $2 (provider response redacted)'
            )
            .replace(/<[^\s<>@]+@[^\s<>@]+>/g, '<message-id@example.test>')
            .replace(/(for article\s+)[^\s<>@]+@[^\s<>@]+/gi, '$1<message-id@example.test>');
        const scrubbed = scrubStrayIps(withoutProviderText);
        // Fail closed when config servers were supplied: never let a configured server host survive scrubbing.
        for (const { pattern } of failClosedChecks) {
            if (pattern.test(scrubbed)) {
                throw new Error('SABnzbd warnings scrubbing left a configured server host in the output');
            }
        }
        return scrubbed;
    };

    return mapRowWithAllowlist(body, {
        warnings: v =>
            (v as unknown[]).map(w => {
                if (typeof w === 'string') return scrubText(w);
                if (!isRow(w)) return scrubUnknown(w);
                return mapRowWithAllowlist(w, {
                    type: val =>
                        typeof val === 'string'
                            ? (WARNING_TYPES.has(val.toUpperCase()) ? val : 'WARNING')
                            : keepNonStrings(val),
                    text: val => (typeof val === 'string' ? scrubText(val) : scrubUnknown(val)),
                    time: val => keepNonStrings(val),
                    origin: val => (typeof val === 'string' ? (WARNING_ORIGIN.test(val) ? val : 'unknown') : keepNonStrings(val))
                });
            })
    });
}

/** The indexer stats endpoint as `capture-fixtures.ts` runs it, after the indexer list. */
export const captureProwlarrIndexerStats = (body: unknown, captured: Map<string, unknown>): unknown =>
    anonymiseProwlarrIndexerStats(body, captured.get('indexer'));

/**
 * The warnings endpoint as `capture-fixtures.ts` runs it: `server_stats` is
 * captured first, and `fetchSabnzbdWarnings` loads the server-name-to-host join
 * in memory from `mode=get_config&section=servers`.
 */
export const captureSabnzbdWarnings = (body: unknown, captured: Map<string, unknown>): unknown =>
    anonymiseSabnzbdWarnings(body, captured.get('server-stats'), sabnzbdServersByCapture.get(captured));

const KNOWN_ARR_TYPES = new Set(['Radarr', 'Sonarr', 'Lidarr', 'Readarr', 'Whisparr', 'Instance']);
const KNOWN_SEEKER_STRATEGIES = new Set(['BalancedWeighted', 'RoundRobin', 'Random', 'OldestFirst', 'NewestFirst']);

/**
 * Cleanuparr's seeker configuration names each *arr instance as the operator
 * did. Allowlists known seeker settings, maps unknown instance types to
 * `Instance`, numbers repeating types, scrubs user tag names, and drops unseen
 * keys.
 */
export function anonymiseCleanuparrSeeker(body: unknown): unknown {
    if (!isRow(body) || !Array.isArray(body.instances)) return scrubUnknown(body);
    const rawInstances = body.instances as unknown[];
    const typeOf = (row: Row): string =>
        typeof row.instanceType === 'string' && KNOWN_ARR_TYPES.has(row.instanceType) ? row.instanceType : 'Instance';
    const counts = new Map<string, number>();
    for (const entry of rawInstances) {
        if (!isRow(entry)) continue;
        const type = typeOf(entry);
        counts.set(type, (counts.get(type) ?? 0) + 1);
    }
    const seen = new Map<string, number>();
    return mapRowWithAllowlist(body, {
        searchEnabled: v => keepNonStrings(v),
        searchInterval: v => keepNonStrings(v),
        proactiveSearchEnabled: v => keepNonStrings(v),
        selectionStrategy: keepEnum(KNOWN_SEEKER_STRATEGIES, 'BalancedWeighted'),
        useRoundRobin: v => keepNonStrings(v),
        postReleaseGraceHours: v => keepNonStrings(v),
        instances: v =>
            (v as unknown[]).map((entry, idx) => {
                if (!isRow(entry)) return scrubUnknown(entry);
                const type = typeOf(entry);
                const k = (seen.get(type) ?? 0) + 1;
                seen.set(type, k);
                const instanceLabel = (counts.get(type) ?? 0) > 1 ? `${type} ${k}` : type;
                return mapRowWithAllowlist(entry, {
                    arrInstanceId: keepPattern(UUID_RE, `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`),
                    instanceName: replaceStringOrScrub(instanceLabel),
                    instanceType: replaceStringOrScrub(type),
                    enabled: val => keepNonStrings(val),
                    skipTags: val =>
                        Array.isArray(val)
                            ? (val as unknown[]).map((tag, j) => (typeof tag === 'string' ? `tag-${j + 1}` : scrubUnknown(tag)))
                            : scrubUnknown(val),
                    lastProcessedAt: val => (val === null ? null : keepPattern(ISO_TIMESTAMP, '2026-01-01T00:00:00Z')(val, entry)),
                    arrInstanceEnabled: val => keepNonStrings(val),
                    activeDownloadLimit: val => keepNonStrings(val),
                    ignoreStruckDownloads: val => keepNonStrings(val),
                    minCycleTimeDays: val => keepNonStrings(val),
                    monitoredOnly: val => keepNonStrings(val),
                    useCutoff: val => keepNonStrings(val),
                    useCustomFormatScore: val => keepNonStrings(val)
                });
            })
    });
}

const JELLYFIN_ARCHS = new Set(['X64', 'Arm64', 'Arm', 'X86']);
const BUILTIN_CAST_RECEIVERS = new Map([
    ['F007D354', 'Stable'],
    ['6F511C87', 'Unstable']
]);

/**
 * Jellyfin `System/Info`: allowlists standard fields, replaces `ServerName`,
 * `LocalAddress`, host paths and OS strings with fixed placeholders, and drops
 * any unseen keys.
 */
export function anonymiseJellyfinSystemInfo(body: unknown): unknown {
    if (!isRow(body)) return scrubUnknown(body);
    return mapRowWithAllowlist(body, {
        OperatingSystemDisplayName: replaceStringOrScrub(''),
        OperatingSystem: replaceStringOrScrub(''),
        HasPendingRestart: v => keepNonStrings(v),
        IsShuttingDown: v => keepNonStrings(v),
        SupportsLibraryMonitor: v => keepNonStrings(v),
        WebSocketPortNumber: v => keepNonStrings(v),
        CompletedInstallations: v => (Array.isArray(v) ? (v as unknown[]).map(item => scrubUnknown(item)) : scrubUnknown(v)),
        CanSelfRestart: v => keepNonStrings(v),
        CanLaunchWebBrowser: v => keepNonStrings(v),
        ProgramDataPath: replaceStringOrScrub('/config/data'),
        WebPath: replaceStringOrScrub('/usr/share/jellyfin/web'),
        ItemsByNamePath: replaceStringOrScrub('/config/data/metadata'),
        CachePath: replaceStringOrScrub('/config/cache'),
        LogPath: replaceStringOrScrub('/config/log'),
        InternalMetadataPath: replaceStringOrScrub('/config/data/metadata'),
        TranscodingTempPath: replaceStringOrScrub('/config/data/transcodes'),
        CastReceiverApplications: v =>
            Array.isArray(v)
                ? (v as unknown[]).map((app, i) => {
                      if (!isRow(app)) return scrubUnknown(app);
                      const knownName = typeof app.Id === 'string' ? BUILTIN_CAST_RECEIVERS.get(app.Id) : undefined;
                      const isBuiltin = knownName !== undefined && app.Name === knownName;
                      return mapRowWithAllowlist(app, {
                          Id: val => (isBuiltin ? val : replaceStringOrScrub(String(i + 1).padStart(8, '0'))(val, app)),
                          Name: val => (isBuiltin ? val : replaceStringOrScrub(`Receiver ${i + 1}`)(val, app))
                      });
                  })
                : scrubUnknown(v),
        HasUpdateAvailable: v => keepNonStrings(v),
        EncoderLocation: replaceStringOrScrub('System'),
        SystemArchitecture: keepEnum(JELLYFIN_ARCHS, 'X64'),
        LocalAddress: replaceStringOrScrub('http://192.0.2.10:8096'),
        ServerName: replaceStringOrScrub(ANONYMOUS_HOST),
        Version: keepPattern(VERSION_RE, '10.0.0'),
        ProductName: replaceStringOrScrub('Jellyfin Server'),
        Id: keepPattern(HEX_32, '00000000000000000000000000000000'),
        StartupWizardCompleted: v => keepNonStrings(v)
    });
}
