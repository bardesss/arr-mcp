import type { CredentialServiceConfig, KeyedServiceConfig } from '../src/config/schema.ts';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { hashToken } from '../src/core/secrets.ts';
import { ConfigSchema } from '../src/config/schema.ts';
import { appResource } from '../src/api/resources.ts';
import { listInstances } from '../src/config/instances.ts';
import { loadConfig } from '../src/config/load.ts';
import { writeFileAtomic, writeFileAtomicSync } from '../src/core/atomicFile.ts';
import { saveConfig } from '../src/config/save.ts';

/** The list form makes each service key a union; every assertion here is
 *  about the single form, so this narrows once rather than at each call. */
const single = (value: unknown): KeyedServiceConfig | undefined => value as KeyedServiceConfig | undefined;
const singleCredential = (value: unknown): CredentialServiceConfig | undefined =>
    value as CredentialServiceConfig | undefined;

const dirs: string[] = [];
const freshDir = async () => {
    const dir = await mkdtemp(join(tmpdir(), 'arr-mcp-cfg-'));
    dirs.push(dir);
    return dir;
};

afterEach(async () => {
    await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true, maxRetries: 3 })));
});
/**
 * A literal hash rather than `hashPassword('…')`: scrypt is deliberately slow
 * (~50ms), and paying that in every schema test would add seconds to the suite
 * to prove something `session.test.ts` already proves properly.
 */
const AUTH = { bearer_token: 'a'.repeat(64), password_hash: 'scrypt$00$11' };

describe('reading without writing', () => {
    /**
     * The maintainer scripts load this file only to reach the services it
     * names. A read must not have side effects on the user's credentials.
     *
     * Before `persist: false` existed, `npm run integration` against a config
     * predating the config UI silently backfilled a `password_hash` into it —
     * generating a password the script never printed, so nobody could ever
     * know it. It happened to a real config.
     */
    it('leaves a config missing the new credentials completely untouched', async () => {
        const dir = await freshDir();
        const path = join(dir, 'config.yaml');
        const original = `auth:\n  bearer_token: ${'c'.repeat(64)}\nservices:\n  radarr:\n    url: http://192.0.2.10:7878\n    api_key: k\n`;
        await writeFile(path, original, 'utf8');

        const { config } = await loadConfig(dir, { persist: false });

        // Unclaimed in memory, because inventing a password is precisely the
        // side effect this test exists to prevent…
        expect(config.auth.password_hash).toBeUndefined();
        // …and on disk nothing moved.
        expect(await readFile(path, 'utf8')).toBe(original);
    });

    /**
     * The inverse of what this test used to assert. Backfilling a generated
     * password was how a missing hash got repaired; now a missing hash is a
     * state — unclaimed — and repairing it would claim the instance on the
     * user's behalf with a password only the log ever saw.
     */
    it('never invents a password, even when persisting', async () => {
        const dir = await freshDir();
        const path = join(dir, 'config.yaml');
        await writeFile(path, `auth:\n  bearer_token: ${'d'.repeat(64)}\nservices: {}\n`, 'utf8');

        const { config } = await loadConfig(dir);

        expect(config.auth.password_hash).toBeUndefined();
        expect(await readFile(path, 'utf8')).not.toContain('password_hash');
    });

    it('seeds no token for an auth block that lacks one', async () => {
        const dir = await freshDir();
        const path = join(dir, 'config.yaml');
        await writeFile(path, 'auth: {}\nservices: {}\n', 'utf8');

        const { config } = await loadConfig(dir);

        expect(config.auth.tokens).toEqual([]);
        expect(await readFile(path, 'utf8')).toBe('auth: {}\nservices: {}\n');
    });

    // `auth: "abc"` reached `auth.bearer_token = ...`, which in strict mode is
    // assigning a property to a string primitive — a raw TypeError instead of
    // the schema message the user can act on.
    it('reports a non-object auth block through the schema, not as a TypeError', async () => {
        const dir = await freshDir();
        await writeFile(join(dir, 'config.yaml'), `auth: "abc"
services: {}
`, 'utf8');

        await expect(loadConfig(dir)).rejects.toThrow(/config\.yaml is invalid/i);
    });

    it('reports a list-shaped auth block the same way', async () => {
        const dir = await freshDir();
        await writeFile(join(dir, 'config.yaml'), `auth:
  - bearer_token: x
services: {}
`, 'utf8');

        await expect(loadConfig(dir)).rejects.toThrow(/config\.yaml is invalid/i);
    });

    // A script pointed at the wrong directory should say so, not create one.
    it('refuses to invent a config directory when reading only', async () => {
        const dir = await freshDir();
        await expect(loadConfig(join(dir, 'nope'), { persist: false })).rejects.toThrow(/no config\.yaml/);
    });
});

describe('ConfigSchema', () => {
    it('defaults both permission tiers to off for a newly added service', () => {
        const parsed = ConfigSchema.parse({
            auth: AUTH,
            services: { radarr: { url: 'http://192.168.1.20:7878', api_key: 'k' } }
        });
        expect(single(parsed.services.radarr)?.permissions).toEqual({ safe_write: false, destructive: false });
    });

    it('defaults the per-service timeout to 10 seconds', () => {
        const parsed = ConfigSchema.parse({
            auth: AUTH,
            services: { radarr: { url: 'http://h:7878', api_key: 'k' } }
        });
        expect(single(parsed.services.radarr)?.timeout_ms).toBe(10_000);
    });

    it('caps the timeout where AbortSignal.timeout still accepts it', () => {
        const radarr = (timeout_ms: number) => ({ auth: AUTH, services: { radarr: { url: 'http://h:7878', api_key: 'k', timeout_ms } } });
        expect(ConfigSchema.safeParse(radarr(2_147_483_647)).success).toBe(true);
        expect(ConfigSchema.safeParse(radarr(2_147_483_648)).success).toBe(false);
        expect(ConfigSchema.safeParse(radarr(4_294_967_296)).success).toBe(false);
    });

    it('defaults allowed_hosts to an empty list', () => {
        const parsed = ConfigSchema.parse({ auth: AUTH, services: {} });
        expect(parsed.auth.allowed_hosts).toEqual([]);
    });

    it('rejects a service url that is not http(s)', () => {
        const result = ConfigSchema.safeParse({
            auth: AUTH,
            services: { radarr: { url: 'ftp://h:7878', api_key: 'k' } }
        });
        expect(result.success).toBe(false);
    });

    it('rejects an empty api key rather than silently accepting it', () => {
        const result = ConfigSchema.safeParse({
            auth: AUTH,
            services: { radarr: { url: 'http://h:7878', api_key: '' } }
        });
        expect(result.success).toBe(false);
    });

    it('rejects a config whose auth block was deleted by hand', () => {
        expect(ConfigSchema.safeParse({ services: {} }).success).toBe(false);
    });

    it('rejects an unknown service id', () => {
        const result = ConfigSchema.safeParse({
            auth: AUTH,
            services: { unknown: { url: 'http://h:9999', api_key: 'k' } }
        });
        expect(result.success).toBe(false);
    });
});

const OAUTH = {
    issuer: 'https://auth.example.com',
    audience: 'arr-mcp',
    jwks_uri: 'https://auth.example.com/.well-known/jwks.json'
};

describe('auth.oauth', () => {
    it('is absent by default, exactly like a service nobody configured', () => {
        const config = ConfigSchema.parse({ auth: AUTH, services: {} });
        expect(config.auth.oauth).toBeUndefined();
    });

    it('defaults all three scope names when the block omits them', () => {
        const config = ConfigSchema.parse({ auth: { ...AUTH, oauth: OAUTH }, services: {} });
        expect(config.auth.oauth?.scopes).toEqual({
            read: 'arr-mcp:read',
            write: 'arr-mcp:write',
            destructive: 'arr-mcp:destructive'
        });
    });

    it('lets one scope name be overridden without losing the other two', () => {
        const oauth = { ...OAUTH, scopes: { read: 'media:read' } };
        const config = ConfigSchema.parse({ auth: { ...AUTH, oauth }, services: {} });
        expect(config.auth.oauth?.scopes).toEqual({
            read: 'media:read',
            write: 'arr-mcp:write',
            destructive: 'arr-mcp:destructive'
        });
    });

    // `audience` is not optional: without it, every token that issuer ever
    // minted for any of its clients is accepted here.
    it.each(['issuer', 'audience', 'jwks_uri'])('refuses a block missing %s', key => {
        const oauth: Record<string, unknown> = { ...OAUTH };
        delete oauth[key];
        const result = ConfigSchema.safeParse({ auth: { ...AUTH, oauth }, services: {} });
        expect(result.success).toBe(false);
    });

    // The failure this guards against: a misspelled key leaves the endpoint
    // quietly on the old path while the operator believes OAuth is in force.
    it('refuses a misspelled key inside the block rather than stripping it', () => {
        const oauth = { ...OAUTH, jwks_url: 'https://auth.example.com/jwks' };
        const result = ConfigSchema.safeParse({ auth: { ...AUTH, oauth }, services: {} });
        expect(result.success).toBe(false);
    });

    it('refuses a misspelled block name under auth, which is the same failure one level up', () => {
        const result = ConfigSchema.safeParse({ auth: { ...AUTH, oauht: OAUTH }, services: {} });
        expect(result.success).toBe(false);
    });

    it('refuses an http issuer, because the metadata document must not advertise one', () => {
        const oauth = { ...OAUTH, issuer: 'http://auth.example.com' };
        const result = ConfigSchema.safeParse({ auth: { ...AUTH, oauth }, services: {} });
        expect(result.success).toBe(false);
    });

    it('allows an http issuer on localhost, for testing against a local provider', () => {
        const oauth = { ...OAUTH, issuer: 'http://localhost:8080' };
        const result = ConfigSchema.safeParse({ auth: { ...AUTH, oauth }, services: {} });
        expect(result.success).toBe(true);
    });

    // A loopback hostname does not excuse every scheme — only http on it.
    it('refuses a non-http(s) issuer even on localhost', () => {
        const oauth = { ...OAUTH, issuer: 'ftp://localhost/x' };
        const result = ConfigSchema.safeParse({ auth: { ...AUTH, oauth }, services: {} });
        expect(result.success).toBe(false);
    });

    // PR 2 fetches signing keys from here; the same rule as `issuer` applies.
    it('refuses a plaintext jwks_uri off localhost', () => {
        const oauth = { ...OAUTH, jwks_uri: 'http://auth.example.com/.well-known/jwks.json' };
        const result = ConfigSchema.safeParse({ auth: { ...AUTH, oauth }, services: {} });
        expect(result.success).toBe(false);
    });

    it('allows a plaintext jwks_uri on localhost', () => {
        const oauth = { ...OAUTH, jwks_uri: 'http://localhost:8080/jwks' };
        const result = ConfigSchema.safeParse({ auth: { ...AUTH, oauth }, services: {} });
        expect(result.success).toBe(true);
    });

    // The config page's OAuth card sends whatever was typed; a non-URL used
    // to throw from inside the refinement instead of failing the parse.
    it.each(['issuer', 'jwks_uri'])('refuses a %s that is not a URL rather than throwing', key => {
        const oauth = { ...OAUTH, [key]: 'not a url' };
        const result = ConfigSchema.safeParse({ auth: { ...AUTH, oauth }, services: {} });
        expect(result.success).toBe(false);
        expect(result.error?.issues.map(i => i.path.join('.'))).toContain(`auth.oauth.${key}`);
    });

    // Otherwise a read-scoped token would carry every tier once PR 2 checks
    // scopes against it.
    it('refuses scope names that collide', () => {
        const oauth = { ...OAUTH, scopes: { read: 'x', write: 'x', destructive: 'x' } };
        const result = ConfigSchema.safeParse({ auth: { ...AUTH, oauth }, services: {} });
        expect(result.success).toBe(false);
    });

    // A query-parameter JWT in proxy logs is worse than the static token that
    // flag was written for.
    it('refuses oauth and allow_token_in_url together', () => {
        const result = ConfigSchema.safeParse({
            auth: { ...AUTH, oauth: OAUTH, allow_token_in_url: true },
            services: {}
        });
        expect(result.success).toBe(false);
    });

    it('allows oauth with the flag explicitly off', () => {
        const result = ConfigSchema.safeParse({
            auth: { ...AUTH, oauth: OAUTH, allow_token_in_url: false },
            services: {}
        });
        expect(result.success).toBe(true);
    });
});

describe('auth.allow_token_in_url', () => {
    it('defaults to false, so an existing config gains nothing by being reparsed', () => {
        const config = ConfigSchema.parse({
            auth: { bearer_token: 'a'.repeat(64) },
            services: {}
        });
        expect(config.auth.allow_token_in_url).toBe(false);
    });

    it('is honoured when set', () => {
        const config = ConfigSchema.parse({
            auth: { bearer_token: 'a'.repeat(64), allow_token_in_url: true },
            services: {}
        });
        expect(config.auth.allow_token_in_url).toBe(true);
    });
});

describe('an unclaimed config', () => {
    it('parses a config with no password_hash', () => {
        const parsed = ConfigSchema.parse({
            auth: { bearer_token: 'a'.repeat(64) },
            services: {}
        });
        expect(parsed.auth.password_hash).toBeUndefined();
    });

    /**
     * `setIn` with `undefined` writes a null-valued key, which reads back as a
     * *claimed* instance holding an empty hash — one nobody can sign in to and
     * that the setup page will not rescue, because it no longer looks
     * unclaimed. The only step in the unclaimed change the types do not catch.
     */
    it('omits password_hash from the file rather than writing a null', async () => {
        const dir = await freshDir();
        const path = join(dir, 'config.yaml');
        await writeFile(path, `auth:\n  bearer_token: ${'e'.repeat(64)}\nservices: {}\n`, 'utf8');

        await saveConfig(
            dir,
            ConfigSchema.parse({ auth: { bearer_token: 'e'.repeat(64) }, services: {} })
        );

        const written = await readFile(path, 'utf8');
        expect(written).not.toContain('password_hash');
        expect(written).not.toContain('null');
    });

    // The drift check has to read the file the way the loader did, or a file
    // with no `auth` block always counts as changed and can never be saved.
    it('saves over a file with no auth block when nothing changed since it loaded', async () => {
        const dir = await freshDir();
        await writeFile(join(dir, 'config.yaml'), 'services: {}\n', 'utf8');
        const { config: expected } = await loadConfig(dir);

        await saveConfig(dir, { ...expected, auth: { ...expected.auth, password_hash: 'scrypt$00$11' } }, { expected });

        expect(await readFile(join(dir, 'config.yaml'), 'utf8')).toContain('password_hash: scrypt$00$11');
    });
});

describe('the top level', () => {
    it('refuses a key the schema does not know', () => {
        const result = ConfigSchema.safeParse({ auth: AUTH, services: {}, webhook: { enabled: true } });
        expect(result.success).toBe(false);
        expect(result.error?.issues[0]?.message).toContain('"webhook" (did you mean webhooks?)');
    });
});

describe('plex', () => {
    const AUTH2 = { bearer_token: 'a'.repeat(64), username: 'admin', allowed_hosts: [] };
    const media = (url: string) => ({ url, api_key: 'k' });

    it('accepts plex on its own', () => {
        const c = ConfigSchema.parse({ auth: AUTH2, services: { plex: media('http://192.0.2.10:32400') } });
        expect(c.services.plex?.url).toBe('http://192.0.2.10:32400');
    });

    it('defaults allow_metadata_repair to true', () => {
        const c = ConfigSchema.parse({ auth: AUTH2, services: { plex: media('http://192.0.2.10:32400') } });
        expect(c.services.plex?.allow_metadata_repair).toBe(true);
    });

    it('accepts allow_metadata_repair: true', () => {
        const c = ConfigSchema.parse({
            auth: AUTH2,
            services: { plex: { ...media('http://192.0.2.10:32400'), allow_metadata_repair: true } }
        });
        expect(c.services.plex?.allow_metadata_repair).toBe(true);
    });

    it('refuses allow_metadata_repair on jellyfin, which repairs without it', () => {
        expect(() =>
            ConfigSchema.parse({
                auth: AUTH2,
                services: { jellyfin: { ...media('http://192.0.2.10:8096'), allow_metadata_repair: true } }
            })
        ).toThrow(/allow_metadata_repair/);
    });

    describe('primary_media_server', () => {
        const both = { jellyfin: media('http://192.0.2.10:8096'), plex: media('http://192.0.2.10:32400') };

        it('accepts jellyfin and plex together with a primary', () => {
            const c = ConfigSchema.parse({ auth: AUTH2, services: both, primary_media_server: 'plex' });
            expect(c.primary_media_server).toBe('plex');
        });

        it('requires a primary when both are configured, naming the setting', () => {
            const run = () => ConfigSchema.parse({ auth: AUTH2, services: both });
            expect(run).toThrow(/primary_media_server/);
        });

        it('refuses a primary that is not configured', () => {
            const run = () =>
                ConfigSchema.parse({ auth: AUTH2, services: { jellyfin: media('http://192.0.2.10:8096') }, primary_media_server: 'plex' });
            expect(run).toThrow(/primary_media_server/);
        });

        it('refuses a primary when no media server is configured', () => {
            const run = () => ConfigSchema.parse({ auth: AUTH2, services: {}, primary_media_server: 'jellyfin' });
            expect(run).toThrow(/primary_media_server/);
        });

        it('accepts a matching primary on a single server', () => {
            const c = ConfigSchema.parse({ auth: AUTH2, services: { plex: media('http://192.0.2.10:32400') }, primary_media_server: 'plex' });
            expect(c.primary_media_server).toBe('plex');
        });

        it('leaves a single-server config without the key', () => {
            const c = ConfigSchema.parse({ auth: AUTH2, services: { jellyfin: media('http://192.0.2.10:8096') } });
            expect('primary_media_server' in c).toBe(false);
        });

        it('refuses an unknown value', () => {
            const result = ConfigSchema.safeParse({ auth: AUTH2, services: both, primary_media_server: 'kodi' });
            expect(result.success).toBe(false);
            expect(result.error?.issues.map(i => [i.path.join('.'), i.code])).toEqual([['primary_media_server', 'invalid_value']]);
        });

        it('accepts emby beside jellyfin, with either as the primary', () => {
            const pair = { jellyfin: media('http://192.0.2.10:8096'), emby: media('http://192.0.2.11:8096') };
            expect(ConfigSchema.parse({ auth: AUTH2, services: pair, primary_media_server: 'emby' }).primary_media_server).toBe('emby');
            expect(ConfigSchema.parse({ auth: AUTH2, services: pair, primary_media_server: 'jellyfin' }).primary_media_server).toBe('jellyfin');
        });

        it('names the two configured servers when the primary is missing', () => {
            const result = ConfigSchema.safeParse({ auth: AUTH2, services: { emby: media('http://192.0.2.11:8096'), plex: media('http://192.0.2.10:32400') } });
            expect(result.error?.issues.map(i => i.message)).toEqual([
                'set to emby or plex: both are configured, so arr-mcp needs to know which one the tools default to'
            ]);
        });

        it('refuses all three media servers, which the tools cannot hold', () => {
            const three = { ...both, emby: media('http://192.0.2.11:8096') };
            const result = ConfigSchema.safeParse({ auth: AUTH2, services: three, primary_media_server: 'jellyfin' });
            expect(result.error?.issues.map(i => [i.path.join('.'), i.message])).toEqual([
                ['services', 'at most two of jellyfin, emby, plex can be configured together: remove one']
            ]);
        });
    });

    it('accepts allow_other_users: true on plex when Tracearr is configured, which has the plays of every user', () => {
        const c = ConfigSchema.parse({
            auth: AUTH2,
            services: { plex: { ...media('http://192.0.2.10:32400'), allow_other_users: true }, tracearr: media('http://192.0.2.10:3000') }
        });
        expect(c.services.plex?.allow_other_users).toBe(true);
    });

    it('refuses allow_other_users: true on plex without Tracearr', () => {
        // A Plex X-Plex-Token names exactly one account, so on its own there is
        // no second user to permit and the setting would do nothing.
        const run = () =>
            ConfigSchema.parse({
                auth: AUTH2,
                services: { plex: { ...media('http://192.0.2.10:32400'), allow_other_users: true } }
            });
        expect(run).toThrow(/needs Tracearr/);
    });

    it('still accepts allow_other_users: false on plex, which is the default', () => {
        const c = ConfigSchema.parse({
            auth: AUTH2,
            services: { plex: { ...media('http://192.0.2.10:32400'), allow_other_users: false } }
        });
        expect(c.services.plex?.allow_other_users).toBe(false);
    });

    it('refuses plex as a list, like every other single-instance service', () => {
        expect(() =>
            ConfigSchema.parse({
                auth: AUTH2,
                services: { plex: [{ name: 'a', ...media('http://192.0.2.10:32400') }] }
            })
        ).toThrow(/list of instances/);
    });
});

describe('profilarr', () => {
    it('accepts a single profilarr block', () => {
        const parsed = ConfigSchema.parse({
            auth: AUTH,
            services: { profilarr: { url: 'http://profilarr:6868', api_key: 'k' } }
        });
        expect(parsed.services.profilarr?.url).toBe('http://profilarr:6868');
    });

    it('refuses a list of profilarr instances', () => {
        expect(() =>
            ConfigSchema.parse({
                auth: AUTH,
                services: { profilarr: [{ url: 'http://a:6868', api_key: 'k' }] }
            })
        ).toThrow(/single block/);
    });
});

describe('lidarr', () => {
    it('accepts a single lidarr block', () => {
        const parsed = ConfigSchema.parse({
            auth: AUTH,
            services: { lidarr: { url: 'http://lidarr:8686', api_key: 'k' } }
        });
        expect(parsed.services.lidarr).toMatchObject({ url: 'http://lidarr:8686' });
    });

    it('accepts a list of named lidarr instances', () => {
        const parsed = ConfigSchema.parse({
            auth: AUTH,
            services: {
                lidarr: [
                    { name: 'flac', url: 'http://lidarr-flac:8686', api_key: 'k' },
                    { name: 'mp3', url: 'http://lidarr-mp3:8686', api_key: 'k' }
                ]
            }
        });
        expect(Array.isArray(parsed.services.lidarr)).toBe(true);
    });

    it('refuses an unnamed entry in a list of lidarr instances, for its missing name', () => {
        const result = ConfigSchema.safeParse({
            auth: AUTH,
            services: { lidarr: [{ url: 'http://a:8686', api_key: 'k' }] }
        });

        expect(result.success).toBe(false);
        // The failure is the entry's missing name, and the only one.
        expect(result.error?.issues.map(i => [i.path.join('.'), i.message])).toEqual([
            ['services.lidarr.0.name', 'Invalid input: expected string, received undefined']
        ]);
    });
});

describe('cleanuparr', () => {
    it('reads write permissions on cleanuparr as off, since nothing writes to it', () => {
        const parsed = ConfigSchema.parse({
            auth: AUTH,
            services: { cleanuparr: { url: 'http://cleanuparr:11011', api_key: 'k', permissions: { safe_write: true, destructive: true } } }
        });
        expect(parsed.services.cleanuparr?.permissions).toEqual({ safe_write: false, destructive: false });
    });

    it('accepts a single cleanuparr block', () => {
        const parsed = ConfigSchema.parse({
            auth: AUTH,
            services: { cleanuparr: { url: 'http://cleanuparr:11011', api_key: 'k' } }
        });
        expect(parsed.services.cleanuparr?.url).toBe('http://cleanuparr:11011');
    });

    it('refuses a list of cleanuparr instances', () => {
        expect(() =>
            ConfigSchema.parse({
                auth: AUTH,
                services: { cleanuparr: [{ url: 'http://a:11011', api_key: 'k' }] }
            })
        ).toThrow(/single block/);
    });
});

describe('shelfmark', () => {
    it('needs no api_key, since Shelfmark has no authentication until it is set up', () => {
        const parsed = ConfigSchema.parse({ auth: AUTH, services: { shelfmark: { url: 'http://shelfmark:8084' } } });
        expect(parsed.services.shelfmark?.api_key).toBeUndefined();
    });

    it('still refuses an empty api_key', () => {
        expect(() => ConfigSchema.parse({ auth: AUTH, services: { shelfmark: { url: 'http://shelfmark:8084', api_key: '' } } })).toThrow(/api_key must not be empty/);
    });

    it('keeps the write permission it is given, since grab_release queues books', () => {
        const parsed = ConfigSchema.parse({
            auth: AUTH,
            services: { shelfmark: { url: 'http://shelfmark:8084', permissions: { safe_write: true } } }
        });
        expect(parsed.services.shelfmark?.permissions.safe_write).toBe(true);
    });

    it('refuses a list of shelfmark instances', () => {
        expect(() => ConfigSchema.parse({ auth: AUTH, services: { shelfmark: [{ url: 'http://a:8084' }] } })).toThrow(/single block/);
    });
});

describe('grimmory', () => {
    const url = 'http://grimmory:6060';

    it('accepts url, username and password', () => {
        const parsed = ConfigSchema.parse({ auth: AUTH, services: { grimmory: { url, username: 'reader', password: 'pw' } } });
        expect(parsed.services.grimmory?.username).toBe('reader');
        expect(parsed.services.grimmory?.password).toBe('pw');
    });

    it('refuses a grimmory block without a password', () => {
        const result = ConfigSchema.safeParse({ auth: AUTH, services: { grimmory: { url, username: 'reader' } } });
        expect(result.success).toBe(false);
        expect(result.error?.issues.some(i => i.path.includes('password'))).toBe(true);
    });

    it('refuses a list of grimmory instances', () => {
        expect(() => ConfigSchema.parse({ auth: AUTH, services: { grimmory: [{ url, username: 'u', password: 'p' }] } })).toThrow(/single block/);
    });

    it('keeps the password out of the redacted config', () => {
        const parsed = ConfigSchema.parse({ auth: AUTH, services: { grimmory: { url, username: 'reader', password: 'hunter2' } } });
        const resource = appResource(listInstances(parsed).find(i => i.type === 'grimmory')!);
        expect(resource).toMatchObject({ username: 'reader', passwordSet: true });
        expect(JSON.stringify(resource)).not.toContain('hunter2');
    });
});

describe('deluge', () => {
    const url = 'http://192.0.2.10:8112';

    it('takes the Web UI password alone', () => {
        const parsed = ConfigSchema.parse({ auth: AUTH, services: { deluge: { url, password: 'pw' } } });
        expect(parsed.services.deluge).toMatchObject({ url, password: 'pw' });
    });

    it('refuses a deluge block without a password', () => {
        const result = ConfigSchema.safeParse({ auth: AUTH, services: { deluge: { url } } });
        expect(result.error?.issues.map(i => `${i.path.join('.')}: ${i.message}`)).toEqual([
            'services.deluge.password: is required (or name a file with password_file)'
        ]);
    });

    it('refuses a username, which its Web UI has no use for', () => {
        const result = ConfigSchema.safeParse({ auth: AUTH, services: { deluge: { url, username: 'u', password: 'pw' } } });
        expect(result.error?.issues.map(i => i.message)).toEqual(['Unrecognized key: "username"']);
    });

    it('reports passwordSet and no username, and never the password', () => {
        const parsed = ConfigSchema.parse({ auth: AUTH, services: { deluge: { url, password: 'hunter2' } } });
        const resource = appResource(listInstances(parsed).find(i => i.type === 'deluge')!);
        expect(resource).toMatchObject({ passwordSet: true });
        expect(resource).not.toHaveProperty('username');
        expect(JSON.stringify(resource)).not.toContain('hunter2');
    });
});

describe('dispatcharr', () => {
    it('reads write permissions on dispatcharr as off, since nothing writes to it', () => {
        const parsed = ConfigSchema.parse({
            auth: AUTH,
            services: { dispatcharr: { url: 'http://dispatcharr:9191', api_key: 'k', permissions: { safe_write: true, destructive: true } } }
        });
        expect(parsed.services.dispatcharr?.permissions).toEqual({ safe_write: false, destructive: false });
    });

    it('refuses a list of dispatcharr instances', () => {
        expect(() =>
            ConfigSchema.parse({
                auth: AUTH,
                services: { dispatcharr: [{ url: 'http://a:9191', api_key: 'k' }] }
            })
        ).toThrow(/single block/);
    });
});

describe('reclaimerr', () => {
    it('reads write permissions on reclaimerr as off, since nothing writes to it', () => {
        const parsed = ConfigSchema.parse({
            auth: AUTH,
            services: { reclaimerr: { url: 'http://reclaimerr:8000', api_key: 'rcl_a_b', permissions: { safe_write: true, destructive: true } } }
        });
        expect(parsed.services.reclaimerr?.permissions).toEqual({ safe_write: false, destructive: false });
    });

    it('refuses a list of reclaimerr instances', () => {
        expect(() =>
            ConfigSchema.parse({
                auth: AUTH,
                services: { reclaimerr: [{ url: 'http://a:8000', api_key: 'k' }] }
            })
        ).toThrow(/single block/);
    });
});

describe('maintainerr', () => {
    it('takes a url alone, since Maintainerr has no authentication, and reads write permissions as off', () => {
        const parsed = ConfigSchema.parse({
            auth: AUTH,
            services: { maintainerr: { url: 'http://maintainerr:6246', permissions: { safe_write: true, destructive: true } } }
        });
        expect(parsed.services.maintainerr?.api_key).toBeUndefined();
        expect(parsed.services.maintainerr?.permissions).toEqual({ safe_write: false, destructive: false });
    });

    it('takes an optional api_key for a proxy in front of it, and refuses a list', () => {
        const parsed = ConfigSchema.parse({ auth: AUTH, services: { maintainerr: { url: 'http://maintainerr:6246', api_key: 'k' } } });
        expect(parsed.services.maintainerr?.api_key).toBe('k');
        expect(() => ConfigSchema.parse({ auth: AUTH, services: { maintainerr: [{ url: 'http://a:6246' }] } })).toThrow(/single block/);
    });
});

describe('per-service config shapes', () => {
    it('accepts transmission with username and password and no api_key', () => {
        const parsed = ConfigSchema.parse({
            auth: AUTH,
            services: { transmission: { url: 'http://h:9091', username: 'u', password: 'p' } }
        });
        expect(singleCredential(parsed.services.transmission)?.username).toBe('u');
    });

    it('accepts transmission with no credentials at all — LAN RPC is often unauthenticated', () => {
        const result = ConfigSchema.safeParse({
            auth: AUTH,
            services: { transmission: { url: 'http://h:9091' } }
        });
        expect(result.success).toBe(true);
    });

    it('rejects an api_key on transmission rather than silently ignoring it', () => {
        const result = ConfigSchema.safeParse({
            auth: AUTH,
            services: { transmission: { url: 'http://h:9091', api_key: 'k' } }
        });
        expect(result.success).toBe(false);
    });

    it('still requires an api_key on radarr', () => {
        const result = ConfigSchema.safeParse({
            auth: AUTH,
            services: { radarr: { url: 'http://h:7878' } }
        });
        expect(result.success).toBe(false);
    });

    it('defaults allow_other_users to false on jellyfin', () => {
        const parsed = ConfigSchema.parse({
            auth: AUTH,
            services: { jellyfin: { url: 'http://h:8096', api_key: 'k' } }
        });
        expect(parsed.services.jellyfin?.allow_other_users).toBe(false);
    });

    it('leaves default_user unset when it is not configured', () => {
        const parsed = ConfigSchema.parse({
            auth: AUTH,
            services: { jellyfin: { url: 'http://h:8096', api_key: 'k' } }
        });
        expect(parsed.services.jellyfin?.default_user).toBeUndefined();
    });

    it('carries default_user through when configured', () => {
        const parsed = ConfigSchema.parse({
            auth: AUTH,
            services: { seerr: { url: 'http://h:5055', api_key: 'k', default_user: 'bartus' } }
        });
        expect(parsed.services.seerr?.default_user).toBe('bartus');
    });

    it('rejects default_user on a single-tenant service, which has no users', () => {
        const result = ConfigSchema.safeParse({
            auth: AUTH,
            services: { radarr: { url: 'http://h:7878', api_key: 'k', default_user: 'bartus' } }
        });
        expect(result.success).toBe(false);
    });

    it('rejects a misspelled key rather than dropping it silently', () => {
        const result = ConfigSchema.safeParse({
            auth: AUTH,
            services: { radarr: { url: 'http://h:7878', api_key: 'k', timout_ms: 500 } }
        });
        expect(result.success).toBe(false);
    });

    it('keeps an existing Phase 1 radarr-only config valid', () => {
        const parsed = ConfigSchema.parse({
            auth: AUTH,
            services: { radarr: { url: 'http://192.168.1.20:7878', api_key: 'k' } }
        });
        expect(single(parsed.services.radarr)?.timeout_ms).toBe(10_000);
        expect(single(parsed.services.radarr)?.permissions).toEqual({ safe_write: false, destructive: false });
    });

    it('accepts all eight services configured at once', () => {
        const keyed = (port: number) => ({ url: `http://h:${port}`, api_key: 'k' });
        const parsed = ConfigSchema.parse({
            auth: AUTH,
            services: {
                radarr: keyed(7878),
                sonarr: keyed(8989),
                prowlarr: keyed(9696),
                bazarr: keyed(6767),
                sabnzbd: keyed(8080),
                jellyfin: { ...keyed(8096), default_user: 'Bartus' },
                seerr: { ...keyed(5055), default_user: 'bartus', allow_other_users: true },
                transmission: { url: 'http://h:9091', username: 'u', password: 'p' }
            }
        });

        expect(Object.keys(parsed.services).sort()).toEqual([
            'bazarr',
            'jellyfin',
            'prowlarr',
            'radarr',
            'sabnzbd',
            'seerr',
            'sonarr',
            'transmission'
        ]);
        expect(parsed.services.seerr?.allow_other_users).toBe(true);
    });
});

describe('loadConfig', () => {
    it('is stable across restarts', async () => {
        const dir = await freshDir();
        const first = await loadConfig(dir);
        const second = await loadConfig(dir);

        expect(second.created).toBe(false);
        expect(second.config).toEqual(first.config);
    });

    it('throws an actionable error when config.yaml is malformed', async () => {
        const dir = await freshDir();
        await writeFile(join(dir, 'config.yaml'), 'services: [this is not a map]', 'utf8');

        await expect(loadConfig(dir)).rejects.toThrow(/config\.yaml/);
    });

    it('throws an actionable error when config.yaml is not valid YAML at all', async () => {
        const dir = await freshDir();
        await writeFile(join(dir, 'config.yaml'), 'auth: {unclosed', 'utf8');

        await expect(loadConfig(dir)).rejects.toThrow(/not valid YAML/);
    });

    it('starts on a file with no auth block, with no tokens', async () => {
        const dir = await freshDir();
        await writeFile(join(dir, 'config.yaml'), 'services: {}\n', 'utf8');

        const { config } = await loadConfig(dir);
        expect(config.auth.tokens).toEqual([]);
    });

    it('names the offending field when a service is misconfigured', async () => {
        const dir = await freshDir();
        await writeFile(
            join(dir, 'config.yaml'),
            `auth:\n  bearer_token: ${'a'.repeat(64)}\nservices:\n  radarr:\n    url: not-a-url\n    api_key: k\n`,
            'utf8'
        );

        await expect(loadConfig(dir)).rejects.toThrow(/url/);
    });

    it('reads a valid hand-written config', async () => {
        const dir = await freshDir();
        await writeFile(
            join(dir, 'config.yaml'),
            `auth:\n  bearer_token: ${'b'.repeat(64)}\n  allowed_hosts:\n    - arr.example.com\nservices:\n  radarr:\n    url: http://192.168.1.20:7878\n    api_key: abc\n    permissions:\n      safe_write: true\n      destructive: false\n`,
            'utf8'
        );

        const { config, created } = await loadConfig(dir);
        expect(created).toBe(false);
        expect(config.auth.allowed_hosts).toEqual(['arr.example.com']);
        expect(single(config.services.radarr)?.permissions.safe_write).toBe(true);
        expect(single(config.services.radarr)?.permissions.destructive).toBe(false);
    });
});

/**
 * The IMDb dataset's config block (0.8 spec §3).
 *
 * It holds no credential, which is why there is nothing here about secrets
 * being echoed back — the rule the rest of the config page is shaped by does
 * not apply to a boolean.
 */
describe('the metadata block', () => {
    it('is absent by default, the same as any service nobody configured', () => {
        const parsed = ConfigSchema.parse({ auth: AUTH, services: {} });
        expect(parsed.metadata).toBeUndefined();
    });

    it('accepts the dataset being switched on', () => {
        const parsed = ConfigSchema.parse({ auth: AUTH, services: {}, metadata: { imdb: { enabled: true } } });
        expect(parsed.metadata?.imdb?.enabled).toBe(true);
    });

    it('defaults enabled to false, so a bare block does not start a download', () => {
        const parsed = ConfigSchema.parse({ auth: AUTH, services: {}, metadata: { imdb: {} } });
        expect(parsed.metadata?.imdb?.enabled).toBe(false);
    });

    /**
     * There is no interval a user could choose that would serve them better
     * than the weekly one — see `REFRESH_INTERVAL_MS`, which explains why the
     * publish cadence is not the useful cadence. The setting a user is most
     * likely to invent is therefore one that cannot help them, and silently
     * ignoring it is worse than refusing it, because a user who sets it
     * believes it took effect.
     */
    it('refuses a refresh interval, which is not a setting', () => {
        expect(() =>
            ConfigSchema.parse({
                auth: AUTH,
                services: {},
                metadata: { imdb: { enabled: true, refresh: 'hourly' } }
            })
        ).toThrow();
    });

    it('refuses an unknown provider rather than ignoring it', () => {
        expect(() =>
            ConfigSchema.parse({ auth: AUTH, services: {}, metadata: { tmdb: { api_key: 'k' } } })
        ).toThrow();
    });
});

/**
 * `saveConfig` walks the schema's top-level keys, so a block added to the
 * schema cannot be left unwritten. It could once: `ui` was, and the theme
 * switcher saved nothing while reporting that it had.
 */
describe('every top-level block', () => {
    const FULL = ConfigSchema.parse({
        auth: { bearer_token: 'f'.repeat(64), password_hash: 'scrypt$00$11', allowed_hosts: ['arr.lan'] },
        services: {
            radarr: { url: 'http://192.0.2.10:7878', api_key: 'k' },
            jellyfin: { url: 'http://192.0.2.10:8096', api_key: 'k' },
            plex: { url: 'http://192.0.2.10:32400', api_key: 'k' }
        },
        primary_media_server: 'plex',
        metadata: { imdb: { enabled: true } },
        ui: { theme: 'dark' },
        webhooks: { enabled: true, secret: 's'.repeat(40), retention_days: 14 },
        tools: { hide_unusable: true }
    });

    // Fails the moment a block joins the schema, which is the point: the round
    // trip below can only cover what this fixture carries.
    it('appears in the fixture below', () => {
        expect(Object.keys(FULL).sort()).toEqual(Object.keys(ConfigSchema.shape).sort());
    });

    it('reaches a file that had none of them', async () => {
        const dir = await freshDir();
        await writeFile(join(dir, 'config.yaml'), `auth:\n  bearer_token: ${'f'.repeat(64)}\nservices: {}\n`, 'utf8');

        await saveConfig(dir, FULL);

        expect((await loadConfig(dir)).config).toEqual(FULL);
    });

    it('goes away again when the config no longer carries it', async () => {
        const dir = await freshDir();
        await writeFile(join(dir, 'config.yaml'), `auth:\n  bearer_token: ${'f'.repeat(64)}\nservices: {}\n`, 'utf8');
        await saveConfig(dir, FULL);

        // One media server left, so the primary goes with the second one.
        const { metadata: _m, ui: _u, webhooks: _w, primary_media_server: _p, ...rest } = FULL;
        const bare = { ...rest, services: { radarr: rest.services.radarr } };
        await saveConfig(dir, bare);

        const { config } = await loadConfig(dir);
        expect(config.metadata).toBeUndefined();
        expect(config.ui).toBeUndefined();
        expect(config.webhooks).toBeUndefined();
        expect(config.primary_media_server).toBeUndefined();
    });
});

/**
 * `saveConfig` edits an existing YAML document in place rather than
 * re-serialising the parsed config, so a key it does not know about is
 * preserved by omission rather than by design. That is worth a test: the
 * config UI rewrites this file on every save, and a `metadata` block that
 * vanished the first time someone changed a timeout would be a silent
 * downgrade nobody would connect to the save that caused it.
 */
describe('the metadata block through a save', () => {
    it('survives a save that was about something else entirely', async () => {
        const dir = await freshDir();
        const path = join(dir, 'config.yaml');
        await writeFile(
            path,
            `auth:\n  bearer_token: ${'d'.repeat(64)}\n  password_hash: scrypt$00$11\nservices:\n  radarr:\n    url: http://192.0.2.10:7878\n    api_key: k\nmetadata:\n  imdb:\n    enabled: true\n`,
            'utf8'
        );

        const { config } = await loadConfig(dir);
        expect(config.metadata?.imdb?.enabled).toBe(true);

        await saveConfig(dir, config);

        const reloaded = await loadConfig(dir);
        expect(reloaded.config.metadata?.imdb?.enabled).toBe(true);
        expect(await readFile(path, 'utf8')).toContain('metadata:');
    });
});

describe('comments through a save', () => {
    it('keeps the annotations people wrote inside the services block', async () => {
        // The module's first stated property is that comments survive, and the
        // README told people to hand-edit this file for five releases — so the
        // annotations they wrote are exactly the ones a save must not eat.
        // `setIn(['services'], …)` replaced the whole node with plain values
        // and took every comment inside it along with it.
        const dir = await freshDir();
        const path = join(dir, 'config.yaml');
        await writeFile(
            path,
            `# the whole stack lives here\n` +
                `auth:\n  bearer_token: ${'d'.repeat(64)}\n  password_hash: scrypt$00$11\n` +
                `services:\n` +
                `  # the HD stack, not the 4K one\n` +
                `  radarr:\n` +
                `    url: http://192.0.2.10:7878 # LAN only\n` +
                `    api_key: k\n`,
            'utf8'
        );

        const { config } = await loadConfig(dir);
        await saveConfig(dir, config);

        const written = await readFile(path, 'utf8');
        expect(written).toContain('# the whole stack lives here');
        expect(written).toContain('# the HD stack, not the 4K one');
        expect(written).toContain('# LAN only');
    });

    it('refuses rather than deleting a service added on disk since the page was loaded', async () => {
        // The config UI assembles its save from the snapshot it rendered. A
        // service hand-added after that render is absent from the snapshot, so
        // a wholesale write deleted it — and answered "Saved. Applied
        // immediately; no restart needed."
        const dir = await freshDir();
        const path = join(dir, 'config.yaml');
        const base =
            `auth:\n  bearer_token: ${'d'.repeat(64)}\n  password_hash: scrypt$00$11\n` +
            `services:\n  radarr:\n    url: http://192.0.2.10:7878\n    api_key: k\n`;
        await writeFile(path, base, 'utf8');

        const { config } = await loadConfig(dir);

        // Someone edits the file directly while the page is open.
        await writeFile(path, `${base}  sonarr:\n    url: http://192.0.2.10:8989\n    api_key: k2\n`, 'utf8');

        await expect(saveConfig(dir, config, { expected: config })).rejects.toThrow(/changed on disk/i);
        expect(await readFile(path, 'utf8')).toContain('sonarr');
    });

    // The check compared service *names*, so every edit that left the key set
    // intact — a rotated key, anything under auth — passed it and was then
    // overwritten under a "Saved." message.
    it('refuses when a service field was hand-edited, not just when a service was added', async () => {
        const dir = await freshDir();
        const path = join(dir, 'config.yaml');
        const base =
            `auth:\n  bearer_token: ${'d'.repeat(64)}\n  password_hash: scrypt$00$11\n` +
            `services:\n  radarr:\n    url: http://192.0.2.10:7878\n    api_key: k\n`;
        await writeFile(path, base, 'utf8');
        const { config } = await loadConfig(dir);

        await writeFile(path, base.replace('api_key: k', 'api_key: rotated-by-hand'), 'utf8');

        await expect(saveConfig(dir, config, { expected: config })).rejects.toThrow(/changed on disk/i);
        expect(await readFile(path, 'utf8')).toContain('rotated-by-hand');
    });

    it('refuses when auth was hand-edited', async () => {
        const dir = await freshDir();
        const path = join(dir, 'config.yaml');
        const base =
            `auth:\n  bearer_token: ${'d'.repeat(64)}\n  password_hash: scrypt$00$11\n  username: admin\n` +
            `services:\n  radarr:\n    url: http://192.0.2.10:7878\n    api_key: k\n`;
        await writeFile(path, base, 'utf8');
        const { config } = await loadConfig(dir);

        await writeFile(path, base.replace('username: admin', 'username: someone-else'), 'utf8');

        await expect(saveConfig(dir, config, { expected: config })).rejects.toThrow(/changed on disk/i);
    });

    it('refuses when the file on disk no longer parses under the schema', async () => {
        const dir = await freshDir();
        const path = join(dir, 'config.yaml');
        await writeFile(
            path,
            `auth:\n  bearer_token: ${'d'.repeat(64)}\n  password_hash: scrypt$00$11\nservices: {}\n`,
            'utf8'
        );
        const { config } = await loadConfig(dir);

        await writeFile(path, `auth:\n  bearer_token: too-short\nservices: {}\n`, 'utf8');

        await expect(saveConfig(dir, config, { expected: config })).rejects.toThrow(/changed on disk/i);
    });

    // The loader's rewrite goes through the same document and atomic write
    // saveConfig uses, so it keeps comments too.
    it('keeps comments and key order when hashing a legacy bearer token', async () => {
        const dir = await freshDir();
        const path = join(dir, 'config.yaml');
        const legacy = 'e'.repeat(64);
        await writeFile(
            path,
            `# my stack, hand-written
auth:
  password_hash: scrypt$00$11
  bearer_token: ${legacy}
` +
                `services:
  radarr:
    url: http://192.0.2.10:7878 # LAN only
    api_key: k
`,
            'utf8'
        );

        await loadConfig(dir);

        const written = await readFile(path, 'utf8');
        expect(written).toContain('# my stack, hand-written');
        expect(written).toContain('# LAN only');
        expect(written).not.toContain(legacy);
        expect(written).toContain(hashToken(legacy));
        expect(written.indexOf('password_hash')).toBeLessThan(written.indexOf('tokens'));
    });

    // The other half of the property: a stricter check must not start refusing
    // saves over comments or key order, neither of which is data.
    it('still saves when nothing changed on disk, including comments and key order', async () => {
        const dir = await freshDir();
        const path = join(dir, 'config.yaml');
        await writeFile(
            path,
            `# my stack\nauth:\n  password_hash: scrypt$00$11\n  bearer_token: ${'d'.repeat(64)}\n` +
                `services:\n  radarr:\n    api_key: k # LAN only\n    url: http://192.0.2.10:7878\n`,
            'utf8'
        );
        const { config } = await loadConfig(dir);

        await expect(saveConfig(dir, config, { expected: config })).resolves.toBeUndefined();
        expect(await readFile(path, 'utf8')).toContain('# my stack');
    });
});

describe('writeFileAtomic', () => {
    it('removes its temp file when the rename fails', async () => {
        const dir = await freshDir();
        const path = join(dir, 'config.yaml');
        await mkdir(path); // a directory where the file goes: rename fails (EISDIR on Linux, EPERM on Windows)
        await expect(writeFileAtomic(path, 'api_key: secret\n')).rejects.toThrow();
        expect(await readdir(dir)).toEqual(['config.yaml']);
    });
    it('removes its temp file when a synchronous rename fails', async () => {
        const dir = await freshDir();
        const path = join(dir, 'sessions.json');
        await mkdir(path);
        expect(() => writeFileAtomicSync(path, '{}')).toThrow();
        expect(await readdir(dir)).toEqual(['sessions.json']);
    });
    // `saveConfig` serialises its writes through a queue; callers that reach
    // `writeFileAtomic` directly — the repair page and the bearer-token
    // backfill — did not, so two of them raced the rename. On Windows that
    // rename fails outright (measured at ~7% per call); on Linux it silently
    // last-write-wins, which is the thing the queue exists to prevent.
    it('serialises concurrent writes to the same path', async () => {
        const dir = await freshDir();
        const path = join(dir, 'config.yaml');
        await writeFile(path, 'seed\n', 'utf8');

        const writes = Array.from({ length: 100 }, (_unused, i) => writeFileAtomic(path, `value ${i}\n`));
        await expect(Promise.all(writes)).resolves.toHaveLength(100);

        expect(await readFile(path, 'utf8')).toMatch(/^value \d+\n$/);
    });
});

describe('token rewrite on load', () => {
    const LEGACY = 'a'.repeat(64);
    const HAND = 'h'.repeat(40);

    it('seeds a fresh install with no tokens', async () => {
        const dir = await freshDir();
        const { config, created } = await loadConfig(dir);
        expect(created).toBe(true);
        expect(config.auth.tokens).toEqual([]);
        expect(await readFile(join(dir, 'config.yaml'), 'utf8')).toContain('tokens: []');
    });

    it('migrates a legacy bearer_token into a hashed default, keeping comments', async () => {
        const dir = await freshDir();
        await writeFile(join(dir, 'config.yaml'), `# mine\nauth:\n  bearer_token: ${LEGACY} # old\nservices: {}\n`);
        const { config, plaintextOnDisk } = await loadConfig(dir);
        const onDisk = await readFile(join(dir, 'config.yaml'), 'utf8');
        expect(config.auth.tokens).toEqual([{ name: 'default', tier: 'destructive', hash: hashToken(LEGACY) }]);
        expect(onDisk).not.toContain(LEGACY);
        expect(onDisk).toContain(hashToken(LEGACY));
        expect(onDisk).toContain('# mine');
        expect(plaintextOnDisk).toEqual([]);
    });

    it('hashes a hand-written token in place', async () => {
        const dir = await freshDir();
        await writeFile(
            join(dir, 'config.yaml'),
            `auth:\n  tokens:\n    - name: ci\n      tier: read\n      token: ${HAND}\nservices: {}\n`
        );
        await loadConfig(dir);
        const onDisk = await readFile(join(dir, 'config.yaml'), 'utf8');
        expect(onDisk).not.toContain(HAND);
        expect(onDisk).toContain(hashToken(HAND));
    });

    it('reads without writing when persist is false', async () => {
        const dir = await freshDir();
        const text = `auth:\n  bearer_token: ${LEGACY}\nservices: {}\n`;
        await writeFile(join(dir, 'config.yaml'), text);
        const { plaintextOnDisk } = await loadConfig(dir, { persist: false });
        expect(await readFile(join(dir, 'config.yaml'), 'utf8')).toBe(text);
        expect(plaintextOnDisk).toEqual(['default']);
    });

    it('keeps working and reports the names when the file cannot be rewritten', async () => {
        const dir = await freshDir();
        await writeFile(
            join(dir, 'config.yaml'),
            `auth:\n  tokens:\n    - name: ci\n      tier: read\n      token: ${HAND}\nservices: {}\n`
        );
        const write = () => Promise.reject(Object.assign(new Error('read-only'), { code: 'EROFS' }));
        const { config, plaintextOnDisk } = await loadConfig(dir, { write });
        expect(config.auth.tokens[0]?.hash).toBe(hashToken(HAND));
        expect(plaintextOnDisk).toEqual(['ci']);
    });
});

describe('saving over a file that is still plaintext', () => {
    const LEGACY = 'b'.repeat(64);

    it('replaces bearer_token with tokens', async () => {
        const dir = await freshDir();
        const path = join(dir, 'config.yaml');
        await writeFile(path, `auth:\n  bearer_token: ${LEGACY}\nservices: {}\n`);
        const { config } = await loadConfig(dir, { persist: false });

        await saveConfig(dir, config);

        const onDisk = await readFile(path, 'utf8');
        expect(onDisk).not.toContain('bearer_token');
        expect(onDisk).toContain(hashToken(LEGACY));
        expect((await loadConfig(dir)).config).toEqual(config);
    });

    it('does not count a plaintext file as drift from its normalised config', async () => {
        const dir = await freshDir();
        const path = join(dir, 'config.yaml');
        await writeFile(
            path,
            `auth:\n  tokens:\n    - name: ci\n      tier: read\n      token: ${'h'.repeat(40)}\nservices: {}\n`
        );
        const { config } = await loadConfig(dir, { persist: false });

        await expect(saveConfig(dir, config, { expected: config })).resolves.toBeUndefined();
        expect(await readFile(path, 'utf8')).not.toContain('h'.repeat(40));
    });
});

// Every caller prefixes the issue path, so a message that repeats it reads twice.
describe('schema refinement messages', () => {
    const oauth = { issuer: 'https://auth.example.com', audience: 'arr-mcp', jwks_uri: 'https://auth.example.com/jwks' };
    const cases: Record<string, unknown> = {
        plex: { auth: {}, services: { plex: { url: 'http://plex:32400', api_key: 'k', allow_other_users: true } } },
        tokenInUrl: { auth: { oauth, allow_token_in_url: true }, services: {} },
        scopes: { auth: { oauth: { ...oauth, scopes: { read: 'x', write: 'x', destructive: 'y' } } }, services: {} },
        issuer: { auth: { oauth: { ...oauth, issuer: 'http://auth.example.com/?a=1' } }, services: {} },
        jwks: { auth: { oauth: { ...oauth, jwks_uri: 'http://auth.example.com/jwks' } }, services: {} }
    };

    for (const [name, input] of Object.entries(cases)) {
        it(`does not repeat the path in the ${name} refusal`, () => {
            const result = ConfigSchema.safeParse(input);
            expect(result.success).toBe(false);
            for (const issue of result.error?.issues ?? []) {
                const last = String(issue.path.at(-1));
                expect(issue.message.startsWith(last), issue.message).toBe(false);
                expect(issue.message, issue.message).not.toContain(issue.path.join('.'));
            }
        });
    }
});
