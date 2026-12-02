/**
 * Host redaction shared by the maintainer scripts that print a live error
 * message to the terminal (`capture-fixtures.ts`, `integration.ts`).
 *
 * `classifyFetchError` (`src/core/errors.ts`) deliberately embeds the
 * configured host in `ServiceError.message` for the Timeout/Unreachable
 * cases — the right choice for a model reading a tool result, which needs to
 * know *where* the connection failed. It is the wrong choice for these
 * scripts' own, stricter promise never to print a service URL to a
 * maintainer's terminal, so any raw error text they print is passed through
 * `redactHosts` first.
 */
import { listInstances } from '../../src/config/instances.ts';
import type { Config } from '../../src/config/schema.ts';

const PLACEHOLDER = '<configured-host>';

/**
 * Every host the user configured — hostname and host:port both, longest
 * first so `10.0.0.1:7878` is replaced before the bare `10.0.0.1` inside it.
 *
 * Through `listInstances` because bazarr, radarr and sonarr may each be a list
 * of named instances: reading `.url` off the raw value skipped every one of
 * them, and the catch below hid that it had.
 */
export function hostsOf(config: Config): string[] {
    const out = new Set<string>();
    for (const instance of listInstances(config)) {
        try {
            const url = new URL(instance.config.url);
            out.add(url.host);
            out.add(url.hostname);
        } catch {
            // A url that does not parse cannot appear in a message either.
        }
    }
    return [...out].sort((a, b) => b.length - a.length);
}

/** Every configured credential, so a post-write scan can look for them exactly. */
export function secretsOf(config: Config): string[] {
    const out: string[] = [];
    for (const instance of listInstances(config)) {
        const service = instance.config as { api_key?: string; password?: string };
        if (service.api_key) out.push(service.api_key);
        if (service.password) out.push(service.password);
    }
    return out;
}

/** Replaces every configured host with a placeholder, wherever it appears in `text`.
 *  Stays a blind substring replace on purpose: this feeds terminal error text
 *  (`classifyFetchError`'s messages), which embeds a bare `host:port` with no
 *  scheme to anchor on — the authority-position fix below doesn't apply here,
 *  and these fixed-template strings don't carry a `plex://`-style guid to
 *  collide with. */
export function redactHosts(text: string, hosts: readonly string[]): string {
    return hosts.reduce((acc, host) => acc.split(host).join(PLACEHOLDER), text);
}

/** Escapes regex metacharacters, so an unescaped host like `192.168.7.37`
 *  cannot also match a look-alike such as `192a168x7y37`. */
function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Builds the pattern matching a configured host only in authority position —
 * immediately after a scheme's `//` or an embedded-credential `@` — never as
 * a bare substring anywhere in the text. The one place "in authority
 * position" is defined, shared by `redactAuthorities` below (which replaces
 * a match) and `hostsInAuthorityPosition` (which only tests for one) — a
 * gate built on a second, hand-written check can drift from what this file
 * actually redacts; a gate built on this cannot. Undefined for an empty host
 * list, since `new RegExp('')` would match everywhere.
 *
 * The previous approach (`text.split(host).join(placeholder)`, same shape as
 * `redactHosts` above) is a blind substring replace, and a host named `plex`
 * — the common Docker service name — collided with two very different
 * things: a `plex://<guid>` URI, whose scheme merely spells the same word,
 * and any brand name containing "plex" (`Aniplex`). Measured on the tester's
 * server: 500 guids corrupted, `Aniplex` became `Aniservice.example.test`.
 * `\b` alone cannot fix the scheme case — `plex` in `plex://movie` sits
 * between two word boundaries the same as a real host would, since `:` is
 * already non-word — so the anchor is authority position, not a word edge.
 *
 * VCR has had the identical bug open since 2012 (vcr/vcr#204: filtering the
 * username `admin` mangled `administrator`) and stays a substring replace
 * because its filtering must round-trip on playback. This is a record-only
 * scrubber that never un-substitutes, so that constraint doesn't apply here.
 *
 * Known gap, deliberately not closed: a bare authority with no scheme (a
 * `Host: plex:32400` header, a percent-encoded nested URL) has no `//`/`@`
 * to anchor on and passes through unredacted. Azure's test-proxy closes this
 * with a separate header-scoped sanitiser; nothing here reaches for that.
 */
function authorityHostPattern(hosts: readonly string[]): RegExp | undefined {
    if (hosts.length === 0) return undefined;
    const alternation = hosts.map(escapeRegExp).join('|');
    return new RegExp(`(?<=\\/\\/|@)(?:${alternation})\\.?(?=[:/?#"'\\s]|$)`, 'gi');
}

/** Replaces a host `authorityHostPattern` matches with `placeholder`. */
function redactAuthorities(text: string, hosts: readonly string[], placeholder: string): string {
    const re = authorityHostPattern(hosts);
    return re === undefined ? text : text.replace(re, placeholder);
}

/**
 * True when a configured host still appears in authority position in `text`.
 * `capture-fixtures.ts`'s write-refusal gate calls this rather than its own
 * substring check — the previous gate (`serialised.includes(host)`) fired on
 * a host named `plex` sitting in ordinary text like `agent: "tv.plex.agents.
 * movie"`, because `redactAuthorities` above had already moved to
 * authority-position matching and the gate had not. See C1.
 *
 * Sharing this predicate with the gate means the two can no longer disagree
 * — but it also means the gate can no longer catch anything this misses. It
 * used to be an independent check; a blind substring gate would still have
 * caught the bare-authority and percent-encoded-URL cases
 * `authorityHostPattern`'s own doc above records as a known, deliberately
 * unclosed gap. That was a considered trade for C1, not an accident, but
 * worth stating outright rather than leaving implicit.
 */
export function hostsInAuthorityPosition(text: string, hosts: readonly string[]): boolean {
    const re = authorityHostPattern(hosts);
    return re !== undefined && re.test(text);
}

export const REDACTED = '__REDACTED__';
export const ANONYMOUS_HOST = 'service.example.test';

/**
 * `session[-_]id` is not a credential — Transmission hands one to any client
 * that asks, and that handshake is the whole point. It is redacted anyway for
 * two reasons: it rotates, so leaving it in produces a spurious diff on every
 * recapture, and it looks exactly like a secret to anyone reading the fixture.
 * The adapter reads the session id from the response *header*, never the body,
 * so nothing depends on the recorded value.
 */
export const SECRET_KEY =
    /^(api_?key|apikey|token|access_?token|auth_?token|password|passwd|secret|nzb_?key|session[-_]?id)$/i;

/**
 * Private and loopback IPv4 literals, for addresses a service reports about
 * *itself* rather than ones we configured. Restricted to RFC1918, loopback and
 * link-local on purpose: a blanket IPv4 pattern would rewrite version strings,
 * and scoping it to ranges that cannot be a version number keeps that
 * impossible. Replaced with TEST-NET-1, reserved for documentation.
 *
 * Anchored on digit-adjacency (`(?<!\d)`/`(?!\d)`), not `\b`: a Plex
 * transcode URL nests one address inside another via percent-encoding
 * (`%2F127.0.0.1%3A32400`), and the `F`/`1` boundary right before the
 * literal is word-to-word, so `\b` never fires there and the address
 * survives. Digit-adjacency still blocks matching mid-run inside a longer
 * number, which is the only thing `\b` was protecting against here. See I4.
 */
export const PRIVATE_IPV4 =
    /(?<!\d)(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})(?!\d)/g;

/**
 * Unique-local (`fc00::/7`), link-local (`fe80::/10`) and loopback (`::1`)
 * IPv6 literals — the same class of "who and where" a service can report
 * about itself as `PRIVATE_IPV4` catches, unproven against a live server (no
 * IPv6 was seen in the tester's captures) but cheap to cover regardless. A
 * global unicast address (`2001:...`) is left alone, same as a public IPv4.
 *
 * `\b` doesn't fire on a `:`-`:` or `"`-`:` boundary (both non-word), so the
 * match is anchored with lookaround instead of `\b` at the leading edge.
 *
 * `fe[89ab][0-9a-fA-F]` is the first hextet's actual range for a /10 —
 * `fe80` through `febf` — not the single literal `fe80`; `fe81`, `fe90`,
 * `fea0` and `febf` are all in range and were previously missed.
 *
 * The tail (`(?::[0-9a-fA-F]{0,4}){1,7}`) allows a zero-length hextet, so
 * `fc00:` or `fd00:::` also match. Harmless for redaction — a token that
 * isn't a well-formed address just gets rewritten too — but this is a token
 * matcher, not a validator, on purpose: rejecting malformed input isn't the
 * job here.
 */
export const PRIVATE_IPV6 =
    /(?<![0-9a-fA-F:])(?:::1|(?:fe[89ab][0-9a-fA-F]|f[cd][0-9a-fA-F]{2})(?::[0-9a-fA-F]{0,4}){1,7})(?![0-9a-fA-F:])/gi;

/** Secrets by exact value, configured hosts by authority position, then
 *  private IPv4 literals by shape — recursively, so a nested credential
 *  cannot survive. */
export function redact(node: unknown, secrets: string[], hosts: string[]): unknown {
    if (typeof node === 'string') {
        const withoutSecrets = secrets.reduce((acc, secret) => acc.split(secret).join(REDACTED), node);
        const withoutHosts = redactAuthorities(withoutSecrets, hosts, ANONYMOUS_HOST);
        return withoutHosts.replace(PRIVATE_IPV4, '192.0.2.10').replace(PRIVATE_IPV6, '2001:db8::a');
    }
    if (Array.isArray(node)) return node.map(v => redact(v, secrets, hosts));
    if (node !== null && typeof node === 'object') {
        return Object.fromEntries(
            Object.entries(node).map(([key, value]) => [
                key,
                SECRET_KEY.test(key) && value !== null && value !== '' ? REDACTED : redact(value, secrets, hosts)
            ])
        );
    }
    return node;
}

/** A plain JSON object — the shape every per-endpoint anonymiser in
 *  capture-fixtures.ts works with. */
export type Row = Record<string, unknown>;

/** A response row, as opposed to an array, a scalar, null, or undefined. */
export const isRow = (value: unknown): value is Row =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/** Keeps a field present and typed, but replaces a string value. Checks
 *  `typeof`, not truthiness, so an empty string is replaced too — Plex's
 *  `/accounts` can return rows with `name: ''`. */
export function replaceIfString(value: unknown, replacement: string): unknown {
    return typeof value === 'string' ? replacement : value;
}

/** One stand-in tracker host per real one, so a per-tracker grouping still groups (#531). */
export function fakeTrackerHosts(): (url: unknown) => string {
    const hosts = new Map<string, string>();
    return url => {
        let host = '';
        try {
            host = new URL(String(url)).hostname;
        } catch {
            /* an unparseable tracker still gets a host of its own */
        }
        if (!hosts.has(host)) hosts.set(host, `tracker-${hosts.size + 1}.example.test`);
        return hosts.get(host)!;
    };
}

/**
 * The placeholder a scrubbed URL becomes. A fixture must still show that the
 * field *is* a URL, so a bare empty string would lose the shape the contract
 * test reads.
 */
export const ANONYMOUS_URL = 'https://indexer.example.test/';

/**
 * Cover-art entries: the local `/MediaCover/…` path and the upstream CDN URL,
 * both of which embed a slug that resolves back to the real item.
 *
 * Shared because a nested `images[]` appears at several depths — an artist, an
 * album, and each entry of a band's `members[]` — and every one of them needs
 * the same two fields replaced.
 */
export function anonymiseImages(images: unknown): unknown {
    return Array.isArray(images)
        ? (images as Row[]).map(image => ({
              ...image,
              // Only where the entry carried the field: a key set to
              // `undefined` survives in memory and vanishes in JSON, so an
              // invented one would make a scrubber look like it had scrubbed
              // something the service never sent.
              ...(image.url === undefined ? {} : { url: replaceIfString(image.url, '/MediaCover/1/poster.jpg') }),
              ...(image.remoteUrl === undefined ? {} : { remoteUrl: replaceIfString(image.remoteUrl, ANONYMOUS_URL) })
          }))
        : images;
}

const ANONYMOUS_FIXTURE_URL = 'https://indexer.example.test/';

const NZBGET_IDENTITY_KEYS = new Set([
    'NZBFilename',
    'NZBName',
    'NZBNicename',
    'Filename',
    'FileName',
    'Path',
    'Directory',
    'Destination',
    'DestDir',
    'FinalDir',
    'TempDir',
    'DupeKey',
    'Text',
    'PostInfoText',
    'ErrorMessage',
    'Message',
    'URL',
    'Url',
    'url',
    'NZBURL',
    'NZBUrl',
    'Tracker',
    'Comment',
    'Username',
    'UserName',
    'Email',
    'Account',
    'Category',
    'Group',
    'Source'
]);

const isFixtureRow = (value: unknown): value is Row => value !== null && typeof value === 'object' && !Array.isArray(value);

const fixtureUrl = (value: string): string => value.replace(/https?:\/\/[^\s"',\]]+/gi, ANONYMOUS_FIXTURE_URL);

function fixtureIdentityValue(key: string, index: number, prefix: string): string {
    const n = index + 1;
    if (/url|uri|tracker/i.test(key)) return ANONYMOUS_FIXTURE_URL;
    if (/path|directory|destination|filename|dir$/i.test(key)) return `/media/${prefix}/Item ${n}/File ${n}.bin`;
    if (/message|error|reason|postinfo|comment|^text$/i.test(key)) return `Fixture message ${n}`;
    return `${prefix} item ${n}`;
}

function anonymiseFixtureIdentity(node: unknown, keys: Set<string>, index: number, prefix: string): unknown {
    if (Array.isArray(node)) return node.map(value => anonymiseFixtureIdentity(value, keys, index, prefix));
    if (node === null || typeof node !== 'object') return node;

    return Object.fromEntries(
        Object.entries(node as Row).map(([key, value]) => {
            if (typeof value === 'string' && keys.has(key)) return [key, fixtureIdentityValue(key, index, prefix)];
            // Any other string can still embed a URL, such as an indexer link
            // with account ids in it.
            if (typeof value === 'string') return [key, fixtureUrl(value)];
            return [key, anonymiseFixtureIdentity(value, keys, index, prefix)];
        })
    );
}

/**
 * NZBGet's `systemhealth` report. Section, option and alert source names are
 * config keys and stay; every `Message` can quote a configured path or news
 * server host, so each is replaced.
 */
export function anonymiseNzbgetHealth(body: unknown): unknown {
    let n = 0;
    const walk = (node: unknown): unknown => {
        if (Array.isArray(node)) return node.map(walk);
        if (!isFixtureRow(node)) return typeof node === 'string' ? fixtureUrl(node) : node;
        return Object.fromEntries(
            Object.entries(node).map(([key, value]) => [
                key,
                key === 'Message' && typeof value === 'string' ? `Fixture message ${++n}` : walk(value)
            ])
        );
    };
    return walk(body);
}

/**
 * One NZBGet queue/history row. `Name` is only identity at row level (the
 * history's display name); inside `Parameters` it is a post-processing
 * parameter name such as `drone`, which the adapter reads by name — so those
 * names are kept and only their values are anonymised.
 */
function anonymiseNzbgetRow(row: unknown, index: number): unknown {
    if (!isFixtureRow(row)) return anonymiseFixtureIdentity(row, NZBGET_IDENTITY_KEYS, index, 'nzbget');
    const { Parameters: parameters, ...rest } = row;
    const out = anonymiseFixtureIdentity(rest, NZBGET_IDENTITY_KEYS, index, 'nzbget') as Row;
    if (typeof out.Name === 'string') out.Name = `nzbget item ${index + 1}`;
    if (Array.isArray(parameters)) {
        out.Parameters = (parameters as unknown[]).map((p): unknown =>
            isFixtureRow(p) && typeof p.Value === 'string'
                ? { ...p, Value: p.Name === 'drone' ? `nzbget-download-${index + 1}` : `nzbget value ${index + 1}` }
                : p
        );
    }
    return out;
}

/**
 * NZBGet's refusal of "post-process again" keeps its wording, because
 * import_download's postprocess matches on it; only the release name and the
 * folder are replaced. Every other line is replaced whole.
 */
const NZBGET_REFUSAL = /^Could not post-process again (.+?): destination directory (.+) doesn't exist$/;
function anonymiseNzbgetLogText(text: string, n: number): string {
    return NZBGET_REFUSAL.test(text)
        ? `Could not post-process again nzbget item ${n}: destination directory /media/nzbget/Item ${n} doesn't exist`
        : `Fixture message ${n}`;
}

/**
 * NZBGet's message log (`log`). Every `Text` can name a release, a path or a
 * news server, so each is replaced (a refusal keeps its wording); ids and times are renumbered in order, so
 * nothing says how long the log is or when it ran. `Kind` (INFO, WARNING,
 * ERROR) stays: it is NZBGet's own vocabulary.
 */
export function anonymiseNzbgetLog(body: unknown): unknown {
    if (!isFixtureRow(body) || !Array.isArray(body.result)) return body;
    return {
        ...body,
        result: body.result.map((row: unknown, index) =>
            isFixtureRow(row)
                ? {
                      ...row,
                      ...(typeof row.ID === 'number' ? { ID: index + 1 } : {}),
                      ...(typeof row.Time === 'number' ? { Time: 1_700_000_000 + 60 * index } : {}),
                      ...(typeof row.Text === 'string' ? { Text: anonymiseNzbgetLogText(row.Text, index + 1) } : {})
                  }
                : row
        )
    };
}

/**
 * Radarr's and Sonarr's log (`/api/v3/log`), and Prowlarr's and Lidarr's
 * (`/api/v1/log`). A message or stack trace can name a host, an indexer, a
 * release or a path, so each is replaced. Identical lines get the same text,
 * because folding them is what the fixture is for. Ids, times and
 * `totalRecords` are synthetic, so nothing says how long the log is or when it
 * ran. `level`, `logger` and `exceptionType` stay: the service's own
 * vocabulary.
 */
export function anonymiseArrLog(body: unknown): unknown {
    if (!isFixtureRow(body) || !Array.isArray(body.records)) return body;
    const records = body.records as unknown[];
    const seen = new Map<string, number>();
    return {
        ...body,
        totalRecords: records.length + 100,
        records: records.map((row, index) => {
            if (!isFixtureRow(row)) return row;
            const key = JSON.stringify([row.level, row.logger, row.message]);
            const n = seen.get(key) ?? seen.size + 1;
            seen.set(key, n);
            const text = `Fixture message ${n}`;
            return {
                ...row,
                id: records.length - index,
                // Newest first, as the service sorted them.
                time: new Date(1_700_000_000_000 - 60_000 * index).toISOString().replace('.000Z', 'Z'),
                message: text,
                ...(typeof row.exception === 'string' ? { exception: `${String(row.exceptionType ?? 'Exception')}: ${text}` } : {})
            };
        })
    };
}

/**
 * Scrubs `*arr` tag labels on `/tag` and `/tag/detail` to deterministic
 * lowercase placeholders (`tag-<id>`) while preserving `id` and every `*Ids`
 * reference array intact for contract checks.
 */
export function anonymiseArrTagRows(body: unknown): unknown {
    if (!Array.isArray(body)) return body;
    return (body as unknown[]).map((row, index) => {
        if (!isFixtureRow(row)) return row;
        const suffix = typeof row.id === 'number' && Number.isInteger(row.id) && row.id > 0 ? row.id : index + 1;
        return {
            ...row,
            ...(row.label === undefined ? {} : { label: replaceIfString(row.label, `tag-${suffix}`) })
        };
    });
}

/**
 * Seerr's log (`/api/v1/settings/logs`). A row carries whatever the line was
 * logged with, whole library items included, so it is rebuilt from the fields the
 * adapter reads rather than scrubbed field by field. `label` and `level` stay: the
 * service's own vocabulary. Times and `pageInfo.results` are synthetic.
 */
export function anonymiseSeerrLog(body: unknown): unknown {
    if (!isFixtureRow(body) || !Array.isArray(body.results)) return body;
    const rows = body.results as unknown[];
    return {
        pageInfo: { ...(isFixtureRow(body.pageInfo) ? body.pageInfo : {}), results: rows.length + 100 },
        results: rows.filter(isFixtureRow).map((row, index) => ({
            label: row.label,
            level: row.level,
            message: `Fixture message ${index + 1}`,
            ...(typeof row.errorMessage === 'string' ? { errorMessage: `Fixture reason ${index + 1}` } : {}),
            // Newest first, as the service sorted them.
            timestamp: new Date(1_700_000_000_000 - 60_000 * index).toISOString()
        }))
    };
}

/**
 * Bazarr's log (`/api/system/logs`), every level of it. `type` stays; the text and
 * any traceback are replaced, and times are synthetic but keep Bazarr's own format,
 * local with no offset, because that format is what the adapter has to handle.
 */
export function anonymiseBazarrLog(body: unknown): unknown {
    if (!isFixtureRow(body) || !Array.isArray(body.data)) return body;
    return {
        data: (body.data as unknown[]).filter(isFixtureRow).map((row, index) => ({
            timestamp: new Date(1_700_000_000_000 - 60_000 * index).toISOString().slice(0, 19).replace('T', ' '),
            type: row.type,
            message: `Fixture message ${index + 1}`,
            exception: typeof row.exception === 'string' ? `Fixture exception ${index + 1}` : null
        }))
    };
}

/** Anonymises queue/history rows inside an NZBGet JSON-RPC response. */
export function anonymiseNzbgetRows(body: unknown): unknown {
    if (Array.isArray(body)) return syntheticNzbgetNumbers(body.map((row, index) => anonymiseNzbgetRow(row, index)));
    if (!isFixtureRow(body) || !Array.isArray(body.result)) return body;
    return {
        ...body,
        result: syntheticNzbgetNumbers(body.result.map((row, index) => anonymiseNzbgetRow(row, index)))
    };
}

/**
 * NZBGet's `status`. Every field is a number or flag, but the real ones
 * describe the operator's setup: disk sizes, monthly volume, average speed,
 * server clock and uptime. They are replaced with the same synthetic values
 * as queue and history rows. Flags and limits stay as captured.
 */
export function anonymiseNzbgetStatus(body: unknown): unknown {
    return syntheticNzbgetNumbers(body);
}

const MIB = 2 ** 20;
const NZBGET_TIME_KEYS = new Set(['ServerTime', 'MinPostTime', 'MaxPostTime', 'HistoryTime']);
const NZBGET_ARTICLE_KEYS = new Set(['TotalArticles', 'SuccessArticles', 'FailedArticles']);
const NZBGET_FILE_COUNT_KEYS = new Set(['FileCount', 'RemainingFileCount', 'RemainingParCount']);
const NZBGET_ID_KEYS = new Set(['NZBID', 'ID', 'FirstID', 'LastID']);

// Shared across one capture run, so a download keeps one synthetic id in
// both the queue and the history capture. Nothing of the real id survives.
const nzbgetIds = new Map<number, number>();

/** Clears the shared id map. Tests call it so each starts from id 101. */
export function resetNzbgetIds(): void {
    nzbgetIds.clear();
}

function nzbgetId(value: number): number {
    let mapped = nzbgetIds.get(value);
    if (mapped === undefined) {
        mapped = 101 + nzbgetIds.size;
        nzbgetIds.set(value, mapped);
    }
    return mapped;
}
const NZBGET_RATE_KEYS = ['DownloadRate', 'AverageDownloadRate'];
const FIXTURE_EPOCH = 1_700_000_000;

/** Rank of each distinct non-zero value, smallest first, from 1. */
export function ranks(values: number[]): Map<number, number> {
    const distinct = [...new Set(values.filter(v => v !== 0))].sort((a, b) => a - b);
    return new Map(distinct.map((v, i) => [v, i + 1]));
}

/**
 * Replaces NZBGet's real numbers with synthetic ones that keep the shape the
 * adapter reads: zero stays zero, equal values stay equal, order is kept, and
 * each `<x>Lo`/`<x>Hi`/`<x>MB` triple stays one consistent size. A Hi half
 * with its top bit set is NZBGet's "not measured" marker and is kept. Sizes,
 * post and history times, article and file counts can each fingerprint a
 * release or a setup; download ids (100 and up) are renumbered from 101 in the order first seen, so the same
 * download keeps the same id in queue and history captures.
 */
function syntheticNzbgetNumbers(node: unknown): unknown {
    const isNum = (row: Row, key: string): boolean => typeof row[key] === 'number';
    const sizeBasesOf = (row: Row): string[] =>
        Object.keys(row)
            .filter(key => key.endsWith('MB') && isNum(row, key))
            .map(key => key.slice(0, -2))
            .filter(base => isNum(row, `${base}Lo`) && isNum(row, `${base}Hi`) && (row[`${base}Hi`] as number) < 0x80000000);

    // Times and sizes are ranked across the whole response, so one row's
    // post time or size still compares the same way with another row's.
    const times: number[] = [];
    const sizes: number[] = [];
    const collect = (n: unknown): void => {
        if (Array.isArray(n)) return n.forEach(collect);
        if (!isFixtureRow(n)) return;
        for (const base of sizeBasesOf(n)) sizes.push(n[`${base}MB`] as number);
        for (const [key, value] of Object.entries(n)) {
            if (NZBGET_TIME_KEYS.has(key) && typeof value === 'number') times.push(value);
            else collect(value);
        }
    };
    collect(node);
    const timeRank = ranks(times);
    const sizeRank = ranks(sizes);

    const walk = (n: unknown): unknown => {
        if (Array.isArray(n)) return n.map(walk);
        if (!isFixtureRow(n)) return n;
        const out: Row = {};
        for (const [key, value] of Object.entries(n)) out[key] = walk(value);

        const num = (key: string): number | undefined => (typeof out[key] === 'number' ? (out[key]) : undefined);
        for (const base of sizeBasesOf(n)) {
            const mb = 1024 * (sizeRank.get(n[`${base}MB`] as number) ?? 0);
            const bytes = mb * MIB;
            out[`${base}MB`] = mb;
            out[`${base}Lo`] = bytes % 2 ** 32;
            out[`${base}Hi`] = Math.floor(bytes / 2 ** 32);
        }

        for (const base of NZBGET_RATE_KEYS) {
            if (num(base) === undefined || num(base) === 0) continue;
            out[base] = MIB;
            if (num(`${base}Lo`) !== undefined) out[`${base}Lo`] = MIB;
            if (num(`${base}Hi`) !== undefined) out[`${base}Hi`] = 0;
        }

        const groups: [Set<string>, number][] = [
            [NZBGET_ARTICLE_KEYS, 100],
            [NZBGET_FILE_COUNT_KEYS, 10]
        ];
        for (const [keys, step] of groups) {
            const present = [...keys].filter(key => num(key) !== undefined);
            const rank = ranks(present.map(key => num(key) as number));
            for (const key of present) out[key] = step * (rank.get(num(key) as number) ?? 0);
        }

        for (const key of Object.keys(out)) {
            const value = num(key);
            if (value === undefined) continue;
            if (NZBGET_TIME_KEYS.has(key)) out[key] = value === 0 ? 0 : FIXTURE_EPOCH + 3600 * (timeRank.get(value) ?? 0);
            else if (NZBGET_ID_KEYS.has(key) && value >= 100) out[key] = nzbgetId(value);
            else if (key === 'MessageCount' && value > 0) out[key] = 10;
            else if (key.endsWith('TimeSec') && value > 0) out[key] = 60;
            else if (key === 'CriticalHealth' && value > 0) out[key] = 900;
            else if (key === 'PostStageProgress' && value > 0) out[key] = 500;
        }
        return out;
    };
    return walk(node);
}

type MetadataContainer = { MediaContainer?: { Metadata?: Row[] } };

/**
 * Maps a real Plex account id to a synthetic one, stable for the lifetime of
 * one capture run — the same real id always returns the same synthetic id,
 * so an account still joins across `accounts` (`Account.id`), `sessions`
 * (`User.id`) and `history` (`accountID`), the three separate captures that
 * each carry it in a different field.
 *
 * The owner is always id 1 by Plex's own convention (`OWNER_ACCOUNT_ID` in
 * plex.ts) and stays 1: `PlexAdapter#listUsers`'s owner lookup matches on it
 * exactly, and "the owner is account 1" identifies nobody. See G2.
 *
 * Synthetic ids count down from -1 rather than up from 1001. Counting up
 * from a fixed offset meant the nth distinct non-owner id survived
 * unchanged whenever its real value was exactly 1000 + n — e.g. a first id
 * claims synthetic 1001, then a real second id of 1002 collides with its own
 * synthetic. Plex account ids are always positive, so negative synthetics
 * can never collide with a real one, fixed by construction rather than by
 * picking a less-likely offset. See N1.
 */
export function createAccountIdMapper(): (id: number) => number {
    const seen = new Map<number, number>();
    let next = -1;
    return (id: number): number => {
        if (id === 1) return 1;
        const existing = seen.get(id);
        if (existing !== undefined) return existing;
        const synthetic = next;
        next -= 1;
        seen.set(id, synthetic);
        return synthetic;
    };
}

/** A Plex account/session id as XML-derived JSON sends it — string or
 *  number depending on the row — mapped through `mapId` while preserving
 *  whichever shape it arrived in.
 *
 *  `Number()` has no safe-integer check, so two distinct digit strings above
 *  `Number.MAX_SAFE_INTEGER` would collapse onto one synthetic id. Left as
 *  is: no evidence a live Plex account id is that large, and guarding it
 *  would mean deciding what an oversized id should map to instead. See N3. */
function mappedId(value: unknown, mapId: (id: number) => number): unknown {
    if (typeof value === 'number') return mapId(value);
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) return String(mapId(Number(value.trim())));
    return value;
}

/**
 * A `sessions` row is a "currently watching" record, the same class of thing
 * `anonymisePlexHistory` treats `history`/`onDeck` rows as — so it goes
 * through the same `anonymiseNested` walk first, scrubbing the row's own
 * `title`/`grandparentTitle`/`summary`, `Media[].Part[].file`, cast/crew and
 * top-level `guid` the same way. `User`/`Player` then get their
 * session-specific treatment on top: who is watching (`User.title`, a
 * username, and `User.thumb`, whose URL can embed an account id) and where
 * from (`Player.remotePublicAddress`, the viewer's public IP, and
 * `Player.title`/`Player.machineIdentifier`, the device's name and stable id
 * — outside what the private-IP regex in `redact()` reaches, since a public
 * address is by definition not in one of the private ranges it matches).
 * `User.id` is left present — the adapter resolves the current session by
 * matching on it — but its value is remapped through `mapId` when one is
 * given, so a real plex.tv account id doesn't survive next to a scrubbed
 * `User.title`. See I1, G2.
 */
export function redactPlexSessions(body: unknown, mapId?: (id: number) => number): unknown {
    const container = (body as MetadataContainer).MediaContainer;
    if (!Array.isArray(container?.Metadata)) return body;
    const counter = { n: 0 };
    return {
        ...(body as Row),
        MediaContainer: {
            ...container,
            Metadata: container.Metadata.map(raw => {
                const m = anonymiseNested(raw, counter) as Row;
                const player = m.Player as Row | undefined;
                const user = m.User as Row | undefined;
                return {
                    ...m,
                    ...(player === undefined || !('remotePublicAddress' in player)
                        ? {}
                        : { Player: { ...player, remotePublicAddress: replaceIfString(player.remotePublicAddress, '203.0.113.10') } }),
                    ...(user === undefined
                        ? {}
                        : {
                              User: {
                                  ...user,
                                  ...('title' in user ? { title: replaceIfString(user.title, 'viewer') } : {}),
                                  ...('thumb' in user ? { thumb: replaceIfString(user.thumb, '') } : {}),
                                  ...(mapId !== undefined && 'id' in user ? { id: mappedId(user.id, mapId) } : {})
                              }
                          })
                };
            })
        }
    };
}

/**
 * Resume position, watch/play counts, last-watched time and per-show
 * episode progress — the Plex analogue of `neutraliseWatchState` in
 * capture-fixtures.ts, for the shapes that carry it: `onDeck`, `history`,
 * and any per-user library listing (`PlexAdapter#paged`, so `section-all`
 * and `metadata-detail` too — Plex embeds the requesting account's view
 * state in library rows, not only in the dedicated history endpoints).
 *
 * Unlike Jellyfin, the adapter reads all four fields directly
 * (`isResume`, `#watched`, `get_watch_history`), so each is kept present and
 * typed with a deterministic alternating value rather than stripped — a
 * fixture where nothing is ever watched would stop exercising half the
 * adapter's branches. `accountID` is left alone, same reason as `User.id`
 * above: it is what history filtering matches on.
 *
 * `viewedAt` and `deviceID` are handled unconditionally alongside the fields
 * above even though only `history` rows are documented to carry them: which
 * spelling (`viewedAt` vs `lastViewedAt`) a live server actually sends is
 * unconfirmed, and guessing wrong means a real timestamp reaches a public
 * fixture. Checking both costs nothing on the shapes that have neither.
 */
export function neutralisePlexWatchState(body: unknown): unknown {
    const container = (body as MetadataContainer).MediaContainer;
    if (!Array.isArray(container?.Metadata)) return body;
    return {
        ...(body as Row),
        MediaContainer: {
            ...container,
            Metadata: container.Metadata.map((item, i) => {
                const watched = i % 2 === 0;
                const leafCount = typeof item.leafCount === 'number' ? item.leafCount : 1;
                return {
                    ...item,
                    ...('viewOffset' in item ? { viewOffset: watched ? 0 : 120_000 } : {}),
                    ...('viewCount' in item ? { viewCount: watched ? 1 : 0 } : {}),
                    ...('lastViewedAt' in item ? { lastViewedAt: 1_700_000_000 + i } : {}),
                    ...('viewedAt' in item ? { viewedAt: 1_700_000_000 + i } : {}),
                    ...('viewedLeafCount' in item ? { viewedLeafCount: watched ? leafCount : 0 } : {}),
                    ...('deviceID' in item ? { deviceID: `fixture-device-${i}` } : {})
                };
            })
        }
    };
}

/** Deterministic per-row placeholder, so re-running capture on an unchanged
 *  shape produces an unchanged fixture rather than a spurious diff. */
const syntheticDisplayValue = (label: string, i: number): string => `Fixture ${label} ${i + 1}`;

/** Cast/crew containers whose `tag` (a person's name) and `thumb` (their
 *  avatar) are personal data — unlike `Genre`/`Country`, which are taxonomy
 *  and stay untouched. */
const PERSON_ARRAY_KEYS = new Set(['Role', 'Director', 'Writer', 'Producer']);

/** `Collection`/`Label` tags are user-authored names (a personal collection,
 *  a personal label), unlike `Genre`/`Country` — separate from
 *  `PERSON_ARRAY_KEYS` because a collection name isn't a person's name, so it
 *  gets its own placeholder label rather than borrowing "Person". */
const TAG_ARRAY_KEYS = new Set(['Collection', 'Label']);

/** Free-text fields that name the exact title, series or place, wherever
 *  they occur — replaced with a deterministic per-occurrence placeholder.
 *  `alt` is an `Image` entry's caption, which is the title again. */
const IDENTIFYING_TEXT_KEYS = new Set([
    'title',
    'grandparentTitle',
    'parentTitle',
    'originalTitle',
    'titleSort',
    'summary',
    'tagline',
    'studio',
    'alt',
    // A `CommonSenseMedia` entry's own descriptive sentence about the exact
    // item — on a sessions row whose title/summary/tagline are already
    // synthetic, this was the one thing still naming what was watched.
    'oneLiner'
]);

/** Slug/URL/on-disk-path fields that can carry a real identifier, wherever
 *  they occur — blanked, same treatment already given to top-level `thumb`.
 *  `url` is an `Image` entry's `/library/metadata/...` path. */
const IDENTIFYING_SLUG_KEYS = new Set([
    'thumb',
    'art',
    'key',
    'parentThumb',
    'grandparentThumb',
    'grandparentKey',
    'parentKey',
    'grandparentArt',
    'grandparentTheme',
    'grandparentSlug',
    'slug',
    'file',
    'url',
    // A Plex client's stable device id, carried on `Player` in a session row.
    'machineIdentifier',
    // A stable per-library identifier, carried on an onDeck/history/search
    // row. Not read anywhere in src/services/plex.ts.
    'librarySectionUUID'
]);

/** Scheme-prefixed identifier fields at a row's own level — `plex://<hash>`
 *  or the legacy `com.plexapp.agents.<agent>://<id>...` form — each of which
 *  names the exact episode/season/series the same way `Guid[].id` does. */
const GUID_STRING_KEYS = new Set(['guid', 'parentGuid', 'grandparentGuid']);

/**
 * Rewrites a scheme-prefixed identifier (`imdb://tt123`, `plex://<hash>`,
 * `com.plexapp.agents.thetvdb://121361/1/2?lang=en`), preserving the scheme
 * — needed both by `externalIds()`'s own parse and so the fixture still
 * proves it — while the identifier half, which names the exact title,
 * becomes synthetic. Shared by `Guid[].id` and the top-level
 * `guid`/`parentGuid`/`grandparentGuid` string fields (`GUID_STRING_KEYS`),
 * which carry the same shape. See C3.
 *
 * The synthetic id is numeric (`tmdb://9000001`), not the earlier
 * `tmdb://fixture-1`: `externalIds()` requires digits-only after the scheme
 * for `tmdb`/`tvdb` (`numericId`, src/services/plex.ts), so a non-numeric
 * placeholder silently stopped a fixture from exercising that parse path.
 */
function scrubSchemedId(value: string, counter: { n: number }): string {
    const match = /^([a-z0-9.]+):\/\//i.exec(value);
    if (match === null) return value;
    counter.n += 1;
    return `${match[1]}://${9_000_000 + counter.n}`;
}

/**
 * Recursively scrubs identifying data anywhere in a Plex metadata row, not
 * only at its top level. Plex nests the same kind of title/person/path data
 * inside `Media`/`Part`/`Role`/`Director`/`Writer`/`Producer`/`Guid`/`Image`
 * as often as it puts it at the row's own level — `Media[0].Part[0].file` is
 * the one that matters most, since a file path routinely encodes series,
 * season, episode title and release group in one string — so this walks the
 * whole row instead of naming each field once, which drifts the moment Plex
 * adds a nested one. Keys, array lengths and value types are preserved
 * throughout, so a fixture built from this still exercises the adapter's
 * parsing.
 *
 * `counter` threads through the whole walk (not reset per key, and not reset
 * per row by callers below) so two occurrences of the same field name — in
 * one row, or across every row in a fixture — still get distinguishable
 * placeholders.
 *
 * Recursion fixes the *depth* problem — a nested field is reached the same
 * as a top-level one — but at every node this is still an allowlist:
 * `IDENTIFYING_TEXT_KEYS`, `IDENTIFYING_SLUG_KEYS`, `GUID_STRING_KEYS`,
 * `PERSON_ARRAY_KEYS` and `TAG_ARRAY_KEYS` name what to blank, not a rule
 * that describes what "identifying" means. That is exactly how `tagKey`,
 * `filter` and `oneLiner` survived a real capture until someone listed them
 * here. A field Plex adds next year passes through the same way, until
 * someone lists it too.
 */
function anonymiseNested(node: unknown, counter: { n: number }, parentKey?: string): unknown {
    if (Array.isArray(node)) return node.map(v => anonymiseNested(v, counter, parentKey));
    if (node === null || typeof node !== 'object') return node;

    const isPersonEntry = parentKey !== undefined && PERSON_ARRAY_KEYS.has(parentKey);
    const isTagEntry = parentKey !== undefined && TAG_ARRAY_KEYS.has(parentKey);
    return Object.fromEntries(
        Object.entries(node as Row).map(([key, value]): [string, unknown] => {
            if (isPersonEntry && key === 'tag') return [key, replaceIfString(value, syntheticDisplayValue('Person', counter.n++))];
            if (isPersonEntry && key === 'thumb') return [key, replaceIfString(value, '')];
            // `tagKey` is the plex.tv person id, and `filter` embeds it again
            // (e.g. `writer=<tagKey>`) — scrubbing `tag` (the name) while
            // leaving either behind still resolves straight back to the real
            // person. Genre/Collection/Label carry the same two field names
            // for a taxonomy id, not a person, so this is scoped to person
            // entries only.
            if (isPersonEntry && (key === 'tagKey' || key === 'filter')) return [key, replaceIfString(value, '')];
            if (isTagEntry && key === 'tag') return [key, replaceIfString(value, syntheticDisplayValue('Tag', counter.n++))];
            if (key === 'Guid' && Array.isArray(value)) {
                return [
                    key,
                    value.map(g => {
                        const row = g as Row;
                        return typeof row.id === 'string' ? { ...row, id: scrubSchemedId(row.id, counter) } : row;
                    })
                ];
            }
            if (GUID_STRING_KEYS.has(key)) return [key, typeof value === 'string' ? scrubSchemedId(value, counter) : value];
            if (IDENTIFYING_TEXT_KEYS.has(key)) return [key, replaceIfString(value, syntheticDisplayValue(key, counter.n++))];
            if (IDENTIFYING_SLUG_KEYS.has(key)) return [key, replaceIfString(value, '')];
            return [key, anonymiseNested(value, counter, key)];
        })
    );
}

/**
 * `/status/sessions/history/all` and `/library/onDeck` are records, not
 * listings: a row exists only because someone watched, or is watching, that
 * title. `neutralisePlexWatchState` neutralises the numbers but leaves the
 * real title standing next to a fake timestamp — still the tester's complete
 * viewing record. This additionally severs the row from what it names:
 * display strings become deterministic placeholders and thumb/art/key-style
 * fields (which can carry a real slug) are blanked. Keys and types are
 * preserved throughout, so the fixture still proves the adapter parses the
 * shape.
 *
 * Deliberately not applied to `section-all`, `search` or `metadata-detail` —
 * those are library listings, where every title appears whether or not
 * anyone watched it, so a title there is not evidence of anything.
 *
 * `accountID` is kept present — `PlexAdapter#getWatchHistory` filters on it —
 * but its value is remapped through `mapId` when one is given, the same
 * reasoning as `redactPlexSessions`'s `User.id`. See G2.
 *
 * The per-field scrubbing itself is `anonymiseNested` (above) — a recursive
 * walk rather than a list of top-level key names, so a title/person/path
 * value nested inside `Media`/`Part`/`Role`/`Director`/`Writer`/`Producer`/
 * `Guid` is reached the same as one sitting directly on the row. See B2.
 *
 * One `counter` is shared across every row in the fixture, not reset per
 * row: a fresh `{ n: 0 }` per row made every row's title collapse onto the
 * same placeholder (`Fixture title 1`), so a fixture with several history
 * rows read as one indistinguishable row repeated.
 */
export function anonymisePlexHistory(body: unknown, mapId?: (id: number) => number): unknown {
    const neutralised = neutralisePlexWatchState(body) as MetadataContainer;
    const container = neutralised.MediaContainer;
    if (!Array.isArray(container?.Metadata)) return neutralised;
    const counter = { n: 0 };
    return {
        ...(neutralised as Row),
        MediaContainer: {
            ...container,
            Metadata: container.Metadata.map(item => {
                const scrubbed = anonymiseNested(item, counter) as Row;
                return {
                    ...scrubbed,
                    ...(mapId !== undefined && 'accountID' in item ? { accountID: mappedId(item.accountID, mapId) } : {})
                };
            })
        }
    };
}

/**
 * The token owner's account name — the same identity as Jellyfin's `users`
 * capture, anonymised for the same reason. `id` is present on every row and
 * is what `PlexAdapter#listUsers` matches the owner on, so it stays present
 * too, but its value is remapped through `mapId`: the tester's live
 * `/accounts` carried real plex.tv account ids on rows whose `name` this
 * already scrubbed. See G2.
 *
 * `key` and `thumb` are scrubbed too, not just `name`/`id`: `key` is
 * `/accounts/<real id>`, re-embedding the exact id `mapId` above just
 * remapped, and `thumb` is a `plex.tv/users/<uuid>/avatar` URL — a second,
 * stable plex.tv identifier for this account and every other row on the same
 * server. `redactPlexSessions` already blanks the equivalent `User.thumb`
 * for the same reason. See C2.
 */
export function anonymisePlexAccounts(body: unknown, mapId: (id: number) => number): unknown {
    const container = (body as { MediaContainer?: { Account?: Row[] } }).MediaContainer;
    if (!Array.isArray(container?.Account)) return body;
    return {
        ...(body as Row),
        MediaContainer: {
            ...container,
            Account: container.Account.map((a, i) => ({
                ...a,
                name: replaceIfString(a.name, `Account ${i + 1}`),
                // mappedId, not a bare `typeof a.id === 'number'` check: the
                // tester's ids were all JSON numbers, but `User.id`/`accountID`
                // elsewhere already accept a numeric string too, and a stricter
                // check here was the one place a string-valued id would have
                // survived unmapped. See N4.
                ...('id' in a ? { id: mappedId(a.id, mapId) } : {}),
                ...('key' in a ? { key: replaceIfString(a.key, '') } : {}),
                ...('thumb' in a ? { thumb: replaceIfString(a.thumb, '') } : {})
            }))
        }
    };
}

/**
 * `/identity` has no per-row `Metadata` to walk — it is a single object
 * naming the *server*, not an account, so it goes through none of the
 * per-row anonymisers above. `machineIdentifier` is the server's own stable
 * 40-hex id: `PlexAdapter#getVersion` reads only `version` from this
 * endpoint, and the fixture gate (`test/fixtures.test.ts`) refuses to commit
 * a long opaque value under a non-id-named key, which `machineIdentifier`
 * is not (see `ID_WORDS` there — `identifier` isn't in it). `size` and
 * `claimed` are a count and a flag, neither identifying.
 */
export function anonymisePlexIdentity(body: unknown): unknown {
    const container = (body as { MediaContainer?: Row }).MediaContainer;
    if (container === undefined) return body;
    return {
        ...(body as Row),
        MediaContainer: {
            ...container,
            ...('machineIdentifier' in container ? { machineIdentifier: replaceIfString(container.machineIdentifier, '') } : {})
        }
    };
}

/**
 * `/library/sections` publishes real library names and types by design (the
 * top-of-file comment in capture-fixtures.ts). Two fields on a section row
 * are not that kind of data even so: `uuid`, a stable per-library identifier
 * `#sections` (src/services/plex.ts) never reads — only `key`/`type`/
 * `refreshing`/`scannedAt` — and `Location[].path`, the tester's real mount
 * layout, which the same function also never reads. Each is replaced with a
 * per-row placeholder that keeps the same shape.
 */
export function anonymisePlexSections(body: unknown): unknown {
    const container = (body as { MediaContainer?: { Directory?: Row[] } }).MediaContainer;
    if (!Array.isArray(container?.Directory)) return body;
    return {
        ...(body as Row),
        MediaContainer: {
            ...container,
            Directory: container.Directory.map((dir, i) => ({
                ...dir,
                ...('uuid' in dir ? { uuid: replaceIfString(dir.uuid, '') } : {}),
                ...('Location' in dir && Array.isArray(dir.Location)
                    ? {
                          Location: (dir.Location as Row[]).map((loc, j) =>
                              'path' in loc ? { ...loc, path: replaceIfString(loc.path, `/media/library-${i + 1}-${j + 1}`) } : loc
                          )
                      }
                    : {})
            }))
        }
    };
}

/**
 * Sanitises a whole library-listing *response* — `search`, `section-all` and
 * `metadata-detail` all share this shape, of which search is only one —
 * title/summary/studio stay real by design (see `neutralisePlexWatchState`'s
 * doc). Two fields are not media data even so: `sourceTitle`, verified on the
 * tester's server as his own Plex `friendlyName` rather than a media title
 * and only ever sent per-row (not read by `PlexAdapter#search` either way),
 * and `librarySectionUUID`, the same stable per-library identifier
 * `IDENTIFYING_SLUG_KEYS` already blanks when it turns up on an onDeck/history
 * row.
 *
 * `librarySectionUUID` is scrubbed on the row *and* on `MediaContainer`
 * itself: `section-all`/`metadata-detail` both also send it at container
 * level (a listing scoped to one library, so the container names that
 * library), which a plain `...container` spread — the shape this function,
 * and several others in this file, build their return value with — lets ride
 * through unscrubbed. `search`'s container doesn't carry it (verified on the
 * tester's server), which is exactly why the container-level leak went
 * unnoticed here for as long as it did: this function used to run on search
 * alone, the one endpoint that happened not to have it.
 */
export function redactPlexLibraryListing(body: unknown): unknown {
    const container = (body as MetadataContainer).MediaContainer;
    if (!Array.isArray(container?.Metadata)) return body;
    const containerRow = container as Row;
    return {
        ...(body as Row),
        MediaContainer: {
            ...container,
            ...('librarySectionUUID' in containerRow
                ? { librarySectionUUID: replaceIfString(containerRow.librarySectionUUID, '') }
                : {}),
            Metadata: container.Metadata.map(item => ({
                ...item,
                ...('sourceTitle' in item ? { sourceTitle: replaceIfString(item.sourceTitle, '') } : {}),
                ...('librarySectionUUID' in item ? { librarySectionUUID: replaceIfString(item.librarySectionUUID, '') } : {})
            }))
        }
    };
}

/**
 * `search`, `section-all` and `metadata-detail` are library listings —
 * title/summary/studio stay real by design — but `Media[].Part[].file` is a
 * real on-disk path, not media data: the tester's directory scheme and 21
 * distinct release-group suffixes. Present is not the same as real:
 * `getMediaDetails` (src/services/plex.ts) only fences the string and reads
 * `.size` separately, so a synthetic path of the same shape contracts that
 * mapping identically to the real one. Built from the same "Fixture title N"
 * placeholder `anonymiseNested` already uses for an actual `title` field
 * elsewhere, purely to keep the path internally coherent — the row's own
 * `title` is untouched here, since these three endpoints publish it real.
 * `size` is left alone: `getMediaDetails` reads it too, and a byte count
 * carries nothing about the tester.
 */
const syntheticMoviePath = (item: Row, i: number): string => {
    const year = typeof item.year === 'number' ? ` (${item.year})` : '';
    const label = `${syntheticDisplayValue('title', i)}${year}`;
    return `/library/movies/${label}/${label}.mkv`;
};

/**
 * Undefined for anything that is not an episode, so the movie shape stays the
 * fallback and the three endpoints already capturing through here are
 * untouched.
 *
 * Season and episode numbers are carried through real rather than synthesised:
 * they are the fields `readEpisodeMetadata` reads, a number identifies nobody,
 * and a path whose numbers disagreed with the row's own `parentIndex`/`index`
 * would be a fixture contradicting itself. Everything a filename can leak —
 * the tester's directory scheme, the show, the release group — is replaced.
 *
 * The show placeholder is keyed on `grandparentRatingKey`, not the row index:
 * a section's episodes are mostly one show, and a directory per row would
 * disagree with the row's own `grandparentTitle`, which is published real.
 */
const PLEX_PART_EXT = /(\.(?:mkv|mp4|avi|mov|m4v|ts|wmv|flv|webm|flac|mp3|m4a|m4b|ogg|opus|wav|aac|alac|srt|ass|sub|idx|vtt))$/i;
const PLEX_EPISODE_CODE = /(?<![A-Za-z0-9])S(\d{1,4})E(\d{1,4})(?:(?:-[Ee]?|[Ee])(\d{1,4}))?(?!\d)/gi;
const PLEX_SEASON_FOLDER = /^season\s*(\d{1,3})$/i;
const PLEX_SPECIALS_FOLDER = /^specials?$/i;
const PLEX_EPISODE_WORD = /\bepisode\s*(\d{1,4})\b/i;

const extractPlexPartExt = (file: unknown): string =>
    typeof file === 'string' ? (PLEX_PART_EXT.exec(file)?.[1] ?? '.mkv') : '.mkv';

const PLEX_ALT_EPISODE_CODE = /(?:^|[\s._-])(\d{1,2})x(\d{2,3})(?:-(\d{2,3}))?(?=$|[\s._-])/gi;

const extractPlexCodeFromSegment = (segment: string): string | undefined => {
    const padAtLeast2 = (d: string): string => (d.length >= 2 ? d : d.padStart(2, '0'));
    let last: RegExpExecArray | null = null;
    PLEX_EPISODE_CODE.lastIndex = 0;
    for (let m = PLEX_EPISODE_CODE.exec(segment); m !== null; m = PLEX_EPISODE_CODE.exec(segment)) last = m;
    if (last !== null) {
        const s = padAtLeast2(last[1]!);
        const e = padAtLeast2(last[2]!);
        return last[3] !== undefined ? `S${s}E${e}-E${padAtLeast2(last[3])}` : `S${s}E${e}`;
    }
    let lastAlt: RegExpExecArray | null = null;
    PLEX_ALT_EPISODE_CODE.lastIndex = 0;
    for (let m = PLEX_ALT_EPISODE_CODE.exec(segment); m !== null; m = PLEX_ALT_EPISODE_CODE.exec(segment)) lastAlt = m;
    if (lastAlt !== null) {
        const base = `S${padAtLeast2(lastAlt[1]!)}E${padAtLeast2(lastAlt[2]!)}`;
        return lastAlt[3] !== undefined ? `${base}-E${padAtLeast2(lastAlt[3])}` : base;
    }
    return undefined;
};

const extractPlexEpisodeCode = (file: unknown): string | undefined => {
    if (typeof file !== 'string') return undefined;
    const padAtLeast2 = (d: string): string => (d.length >= 2 ? d : d.padStart(2, '0'));
    const parts = file.split(/[/\\]/).filter(p => p !== '');
    const base = (parts.at(-1) ?? '').replace(/\.[^./]+$/, '');
    const parent = (parts.at(-2) ?? '').trim();
    const fromBase = extractPlexCodeFromSegment(base);
    if (fromBase !== undefined) return fromBase;
    const worded = PLEX_EPISODE_WORD.exec(base);
    if (worded?.[1] !== undefined) {
        const seasonDigits = PLEX_SPECIALS_FOLDER.test(parent)
            ? '00'
            : PLEX_SEASON_FOLDER.exec(parent)?.[1] !== undefined
              ? padAtLeast2(PLEX_SEASON_FOLDER.exec(parent)![1]!)
              : undefined;
        if (seasonDigits !== undefined) return `S${seasonDigits}E${padAtLeast2(worded[1])}`;
    }
    return extractPlexCodeFromSegment(file);
};

const syntheticEpisodePath = (item: Row, showIndex: number, rawFile?: unknown): string | undefined => {
    const season = item.parentIndex;
    const episode = item.index;
    if (item.type !== 'episode' || typeof season !== 'number' || typeof episode !== 'number') return undefined;

    const pad = (n: number): string => String(n).padStart(2, '0');
    const show = syntheticDisplayValue('show', showIndex);
    const ext = extractPlexPartExt(rawFile);
    const code = extractPlexEpisodeCode(rawFile) ?? `S${pad(season)}E${pad(episode)}`;
    const seasonDigits = /^S(\d{2,4})/i.exec(code)?.[1] ?? pad(season);
    return `/library/tv/${show}/Season ${seasonDigits}/${show} - ${code}${ext}`;
};

export function synthesisePlexFilePaths(body: unknown): unknown {
    const container = (body as MetadataContainer).MediaContainer;
    if (!Array.isArray(container?.Metadata)) return body;
    const shows = new Map<string, number>();
    const showIndexOf = (item: Row, i: number): number => {
        const key = typeof item.grandparentRatingKey === 'string' ? `id:${item.grandparentRatingKey}` : `row:${i}`;
        const seen = shows.get(key);
        if (seen !== undefined) return seen;
        shows.set(key, shows.size);
        return shows.size - 1;
    };
    return {
        ...(body as Row),
        MediaContainer: {
            ...container,
            Metadata: container.Metadata.map((item, i) => {
                if (!Array.isArray(item.Media)) return item;
                const showIndex = item.type === 'episode' ? showIndexOf(item, i) : 0;
                return {
                    ...item,
                    Media: (item.Media as Row[]).map(m =>
                        Array.isArray(m.Part)
                            ? {
                                  ...m,
                                  Part: (m.Part as Row[]).map(p => {
                                      if (!('file' in p)) return p;
                                      const ext = extractPlexPartExt(p.file);
                                      const baseMovie = syntheticMoviePath(item, i).replace(/\.mkv$/i, ext);
                                      const synthetic =
                                          (item.type === 'episode' ? syntheticEpisodePath(item, showIndex, p.file) : undefined) ??
                                          baseMovie;
                                      return { ...p, file: synthetic };
                                  })
                              }
                            : m
                    )
                };
            })
        }
    };
}
