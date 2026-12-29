import { expiresIn, generateMcpToken, type ExpiryChoice, type TokenTier } from '../core/mcpTokens.ts';
import { hashToken } from '../core/secrets.ts';
import { instanceId, isMultiInstance } from './instances.ts';
import { describeSource, isEnvReference, secretSource, type SecretField, type SecretSource } from './secretSources.ts';
import {
    ConfigSchema,
    INSTANCE_NAME_RULE,
    instanceNameIsValid,
    MediaServerIdSchema,
    mediaServersIn,
    MULTI_INSTANCE,
    secretFieldOf,
    serviceTraits,
    type AnyServiceConfig,
    type Config,
    type Instanced,
    type ServiceId
} from './schema.ts';

/**
 * Adding, editing and removing one instance, as config algebra.
 *
 * Kept out of the page so it can be tested without a browser or a session, and
 * because these are the operations that must not go wrong: every one of them
 * ends by parsing the result through `ConfigSchema`, so an edit that would
 * produce an invalid config fails in the handler with a message rather than
 * reaching disk.
 */

type Entry = Instanced<AnyServiceConfig>;

/** What a card's form can set. Blank credentials mean *unchanged*, which is why
 *  they are optional here rather than defaulted to empty. */
export type InstanceFields = {
    url?: string;
    api_key?: string;
    username?: string;
    password?: string;
    default_user?: string;
    allow_other_users?: boolean;
    timeout_ms?: number;
    safe_write?: boolean;
    destructive?: boolean;
    allow_metadata_repair?: boolean;
    public_url?: string;
};

export class ConfigEditError extends Error {}

/** Logged where it is caught: an attempt to aim a stored secret at a new host. */
export class CredentialWouldMoveError extends ConfigEditError {
    readonly target: string;

    constructor(target: string, secret: SecretField, source?: SecretSource) {
        super(
            source === undefined
                ? `The URL points somewhere new, so enter the ${secret} again.`
                : `The URL points somewhere new, and the ${secret} is ${describeSource(source, secret)}. ` +
                      'Change the URL in config.yaml, together with that reference, if it really moved.'
        );
        this.target = target;
    }
}

const entriesOf = (services: Record<string, unknown>, type: ServiceId): Entry[] => {
    const value = services[type];
    if (value === undefined) return [];
    return Array.isArray(value) ? [...(value as Entry[])] : [value as Entry];
};

/**
 * One unnamed entry is written as a bare block; anything else is a list.
 *
 * A single *named* entry stays a list on purpose. Collapsing it back to
 * `services.radarr` would rename `radarr/hd` to `radarr`; a second silent
 * rename, undoing the one the user was explicitly asked to approve when the
 * name was introduced.
 */
function writeBack(services: Record<string, unknown>, type: ServiceId, entries: Entry[]): void {
    if (entries.length === 0) {
        delete services[type];
        return;
    }
    const only = entries[0];
    if (entries.length === 1 && only !== undefined && only.name === undefined) {
        services[type] = only;
        return;
    }
    services[type] = entries;
}

/** Deep enough: every value below `services` is a plain object or array of them. */
const cloneServices = (config: Config): Record<string, unknown> =>
    JSON.parse(JSON.stringify(config.services)) as Record<string, unknown>;

/**
 * Re-parses the whole config with `services` swapped in.
 *
 * Spread rather than assembled key by key. Listing the keys it meant to keep is
 * how this silently switched the IMDb dataset off: `metadata` was not in the
 * list, `saveConfig` deletes an absent `metadata` block, and so editing a
 * timeout on any card wiped a setting that card has nothing to do with. The
 * same rule the `build*Config` builders follow in `src/web/routes.ts`, carry
 * forward every field you do not own, and the spread keeps it true for keys
 * added later.
 */
const validate = (config: Config, services: Record<string, unknown>): Config => {
    const result = ConfigSchema.safeParse({ ...config, services });
    if (!result.success) {
        throw new ConfigEditError(result.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; '));
    }
    return result.data;
};

const isMediaServer = (type: ServiceId): boolean => (MediaServerIdSchema.options as readonly string[]).includes(type);

/** Keeps primary_media_server valid across an add or remove: the first server stays primary, and one server needs no setting. */
const withPrimary = (config: Config, services: Record<string, unknown>): Config => {
    const configured = mediaServersIn(services);
    const { primary_media_server: current, ...rest } = config;
    if (configured.length < 2) return rest;
    if (current !== undefined && configured.includes(current)) return config;
    const existing = mediaServersIn(config.services)[0];
    return { ...rest, primary_media_server: existing ?? configured[0] };
};

/**
 * Applies form fields to an entry, leaving a blank credential as it was.
 *
 * Gated by the fields the service's schema has rather than by which fields the form happened to send.
 * Every card posts the same field names; an unchecked checkbox is simply
 * absent, so the form cannot distinguish "off" from "this service has no such
 * field", and the service schemas are **strict**: one stray
 * `allow_other_users` on a Radarr makes the whole config invalid.
 */
function applyFields(type: ServiceId, base: Entry, fields: InstanceFields): Entry {
    const next = { ...base } as Record<string, unknown>;
    const has = (field: string) => serviceTraits(type).fields.has(field);

    // A blank credential keeps the stored one, which must not follow the
    // instance to a different host.
    const secret = secretFieldOf(type);
    const stored = (base as Record<string, unknown>)[secret];
    const given = fields[secret];
    // A file or environment reference is the operator's, set in config.yaml
    // (#636). Typing over it here would put a plain secret beside the
    // reference, which the schema refuses, or replace the reference, which
    // the operator chose against. So the form says where to change it.
    const source = secretSource(base, secret);
    if (source !== undefined && given !== undefined && given !== '') {
        throw new ConfigEditError(
            `The ${secret === 'password' ? 'password' : 'API key'} is ${describeSource(source, secret)}, so change it there rather than here.`
        );
    }
    // A reference is written in config.yaml only. From a form or the API it
    // would read any environment variable the process has (an MCP token, a
    // cloud key) and, with a URL of the sender's choosing, Test would send it
    // to them as the key.
    if (given !== undefined && isEnvReference(given)) {
        throw new ConfigEditError('A ${NAME} reference can only be written in config.yaml. Enter the credential itself here.');
    }
    const hasStored = source !== undefined || (typeof stored === 'string' && stored !== '');
    // An unparseable url is left for the schema to name.
    if (
        hasStored &&
        (given === undefined || given === '') &&
        fields.url !== undefined &&
        URL.canParse(fields.url) &&
        new URL(fields.url).origin !== new URL((base as { url: string }).url).origin
    ) {
        throw new CredentialWouldMoveError(new URL(fields.url).origin, secret, source);
    }

    if (fields.url !== undefined && fields.url !== '') next.url = fields.url;
    if (fields.timeout_ms !== undefined) next.timeout_ms = fields.timeout_ms;

    // Blank means unchanged, which is what keeps a saved page or a screenshot
    // from being able to carry a secret back in.
    if (secret === 'password') {
        if (fields.password !== undefined && fields.password !== '') next.password = fields.password;
        // Not a credential, so blank means "cleared" rather than "unchanged".
        // Only for a type that has one: Deluge takes a password alone, and a
        // username the form kept from another type would fail its schema.
        if (has('username') && fields.username !== undefined) {
            if (fields.username === '') delete next.username;
            else next.username = fields.username;
        }
    } else if (fields.api_key !== undefined && fields.api_key !== '') {
        next.api_key = fields.api_key;
    }

    if (has('default_user')) {
        if (fields.default_user !== undefined) {
            if (fields.default_user === '') delete next.default_user;
            else next.default_user = fields.default_user;
        }
        if (fields.allow_other_users !== undefined) next.allow_other_users = fields.allow_other_users;
    }

    // Not a credential, so blank clears it, as with `default_user`.
    if (has('public_url') && fields.public_url !== undefined) {
        if (fields.public_url === '') delete next.public_url;
        else next.public_url = fields.public_url;
    }

    if (has('allow_metadata_repair') && fields.allow_metadata_repair !== undefined) next.allow_metadata_repair = fields.allow_metadata_repair;

    if (fields.safe_write !== undefined || fields.destructive !== undefined) {
        next.permissions = {
            safe_write: fields.safe_write ?? false,
            destructive: fields.destructive ?? false
        };
    }

    return next as Entry;
}

export function addInstance(
    config: Config,
    opts: { type: ServiceId; name?: string | undefined; renameExistingTo?: string | undefined; fields: InstanceFields }
): Config {
    const services = cloneServices(config);
    const entries = entriesOf(services, opts.type);
    const multi = isMultiInstance(opts.type);

    if (entries.length > 0 && !multi) {
        throw new ConfigEditError(
            `${opts.type} is already configured, and only ${MULTI_INSTANCE.join(', ')} can have more than one instance.`
        );
    }

    if (entries.length > 0 && opts.name === undefined) {
        throw new ConfigEditError(`Name the new ${opts.type} instance: several cannot share one name.`);
    }

    // Checked here, by name, rather than left to `validate` below: that reports
    // a zod issue against its path, so a space in a name arrived as
    // "services.sonarr.1.name: ..." in a dialog with no paths on it (#757).
    // Both names first, so a bad one is not hidden behind the rename guard.
    if (opts.name !== undefined && !instanceNameIsValid(opts.name)) {
        throw new ConfigEditError(`The instance name "${opts.name}" ${INSTANCE_NAME_RULE}.`);
    }
    if (opts.renameExistingTo !== undefined && opts.renameExistingTo !== '' && !instanceNameIsValid(opts.renameExistingTo)) {
        throw new ConfigEditError(`The name for the existing instance, "${opts.renameExistingTo}", ${INSTANCE_NAME_RULE}.`);
    }

    // The rename this can force, made explicit. The existing instance's id is
    // its permission key and its audit column, so it is never renamed without
    // the caller having said what to rename it to.
    const existing = entries[0];
    if (entries.length === 1 && existing !== undefined && existing.name === undefined) {
        if (opts.renameExistingTo === undefined || opts.renameExistingTo === '') {
            throw new ConfigEditError(
                `Adding a second ${opts.type} means naming the one you already have. It is currently "${opts.type}".`
            );
        }
        entries[0] = { ...existing, name: opts.renameExistingTo };
    }

    if (opts.name !== undefined && entries.some(e => e.name?.toLowerCase() === opts.name?.toLowerCase())) {
        throw new ConfigEditError(`${opts.type} already has an instance named "${opts.name}".`);
    }

    const created = applyFields(
        opts.type,
        { permissions: { safe_write: false, destructive: false } } as unknown as Entry,
        opts.fields
    );
    entries.push(opts.name === undefined ? created : { ...created, name: opts.name });

    writeBack(services, opts.type, entries);
    return validate(isMediaServer(opts.type) ? withPrimary(config, services) : config, services);
}

/** What an add would produce and the id it would take; Add and Test share it. */
export function addCandidate(
    config: Config,
    opts: { type: ServiceId; name?: string | undefined; renameExistingTo?: string | undefined; fields: InstanceFields }
): { candidate: Config; target: string } {
    return { candidate: addInstance(config, opts), target: instanceId(opts.type, opts.name) };
}

export function updateInstance(config: Config, id: string, fields: InstanceFields): Config {
    const services = cloneServices(config);
    const { type, entries, index } = locate(services, id);

    entries[index] = applyFields(type, entries[index] as Entry, fields);
    writeBack(services, type, entries);
    return validate(config, services);
}

export function removeInstance(config: Config, id: string): Config {
    const services = cloneServices(config);
    const { type, entries, index } = locate(services, id);

    entries.splice(index, 1);
    writeBack(services, type, entries);
    return validate(isMediaServer(type) ? withPrimary(config, services) : config, services);
}

function locate(
    services: Record<string, unknown>,
    id: string
): { type: ServiceId; entries: Entry[]; index: number } {
    const slash = id.indexOf('/');
    const type = (slash === -1 ? id : id.slice(0, slash)) as ServiceId;
    const name = slash === -1 ? undefined : id.slice(slash + 1);

    const entries = entriesOf(services, type);
    const index = entries.findIndex(e => instanceId(type, e.name) === instanceId(type, name));

    if (index === -1) throw new ConfigEditError(`${id} is not configured.`);
    return { type, entries, index };
}

export function addToken(
    config: Config,
    opts: { name: string; tier: TokenTier; expiry: ExpiryChoice },
    now: Date
): { config: Config; plaintext: string } {
    if (config.auth.tokens.some(t => t.name.toLowerCase() === opts.name.toLowerCase())) {
        throw new ConfigEditError(`There is already a token named "${opts.name}".`);
    }
    const plaintext = generateMcpToken();
    const expires = expiresIn(opts.expiry, now);
    const token = {
        name: opts.name,
        tier: opts.tier,
        hash: hashToken(plaintext),
        created: now.toISOString().slice(0, 10),
        ...(expires === undefined ? {} : { expires })
    };
    const parsed = ConfigSchema.safeParse({ ...config, auth: { ...config.auth, tokens: [...config.auth.tokens, token] } });
    if (!parsed.success) {
        throw new ConfigEditError('Token names must be letters, digits, dashes or underscores, starting with one.');
    }
    return { config: parsed.data, plaintext };
}

/** Names are unique regardless of case (see addToken), so this matches that way too. */
export function revokeToken(config: Config, name: string): Config {
    const same = (t: { name: string }) => t.name.toLowerCase() === name.toLowerCase();
    if (!config.auth.tokens.some(same)) throw new ConfigEditError(`No token named "${name}".`);
    return { ...config, auth: { ...config.auth, tokens: config.auth.tokens.filter(t => !same(t)) } };
}
