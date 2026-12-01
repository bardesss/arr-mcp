import { McpServer } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import * as z from 'zod/v4';
import { serviceOf, type ServiceId } from '../src/config/schema.ts';
import type { IndexInput } from '../src/core/resolver.ts';
import { leanJsonSchema, leanSchema, scopeText, shapeToolSurface, type SurfaceOptions } from '../src/mcp/toolSurface.ts';
import type { ServiceAdapter } from '../src/services/types.ts';
import { MediaKindSchema } from '../src/tools/mediaKind.ts';
import { buildGetLibrary } from '../src/tools/getLibrary.ts';
import { LibraryLoader } from '../src/tools/library.ts';

// #518: what tools/list sends, trimmed and tailored to the configured stack.

const on = (...types: ServiceId[]): SurfaceOptions => ({ configured: new Set(types), hideUnusable: false });
const nothing = on();

describe('the JSON a schema sends', () => {
    it('drops $schema and the 2^53 bounds a bare int carries', () => {
        const json = leanJsonSchema(
            {
                $schema: 'https://json-schema.org/draft/2020-12/schema',
                type: 'object',
                properties: {
                    season: { type: 'integer', minimum: -Number.MAX_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER },
                    limit: { type: 'integer', minimum: 1, maximum: 500 }
                }
            },
            'input',
            nothing
        ) as { properties: Record<string, Record<string, unknown>> };
        expect(json).not.toHaveProperty('$schema');
        expect(json.properties['season']).toEqual({ type: 'integer' });
        expect(json.properties['limit']).toEqual({ type: 'integer', minimum: 1, maximum: 500 });
    });

    it('drops field descriptions from an output schema, but not a field called description', () => {
        const json = leanJsonSchema(
            {
                type: 'object',
                description: 'the result',
                properties: { description: { type: 'string', description: 'the book blurb' }, items: { type: 'array', items: { type: 'object', description: 'a row' } } }
            },
            'output',
            nothing
        ) as { description?: string; properties: Record<string, Record<string, unknown>> };
        expect(json.description).toBe('the result');
        expect(json.properties['description']).toEqual({ type: 'string' });
        expect(json.properties['items']).toEqual({ type: 'array', items: { type: 'object' } });
    });

    it('keeps input field descriptions', () => {
        const json = leanJsonSchema({ type: 'object', properties: { id: { type: 'string', description: 'The id.' } } }, 'input', nothing) as {
            properties: Record<string, { description?: string }>;
        };
        expect(json.properties['id']?.description).toBe('The id.');
    });

    const scoped = (opts: SurfaceOptions) =>
        leanJsonSchema(
            {
                type: 'object',
                required: ['id', 'title'],
                properties: {
                    id: { type: 'string', description: 'The id.' },
                    title: { type: 'string', description: '[[grimmory: The new title.]]' },
                    monitored: { type: 'boolean', description: 'Monitor it[[lidarr: , the artist flag]].' }
                }
            },
            'input',
            opts
        ) as { required: string[]; properties: Record<string, { description?: string }> };

    it('keeps a field a call must pass whose description is wholly scoped, dropping only the text', () => {
        const json = scoped(on('radarr'));
        expect(Object.keys(json.properties)).toEqual(['id', 'title', 'monitored']);
        expect(json.required).toEqual(['id', 'title']);
        expect(json.properties['title']).not.toHaveProperty('description');
        expect(json.properties['monitored']?.description).toBe('Monitor it.');
    });

    it('keeps it when the service is configured, or nothing is', () => {
        for (const opts of [on('grimmory'), nothing]) {
            const json = scoped(opts);
            expect(Object.keys(json.properties)).toEqual(['id', 'title', 'monitored']);
            expect(json.required).toEqual(['id', 'title']);
            expect(json.properties['title']?.description).toBe('The new title.');
        }
    });

    it('drops a scoped field that is not required, and adds no required list where there was none', () => {
        const json = leanJsonSchema(
            {
                type: 'object',
                properties: {
                    id: { type: 'string', description: 'The id.' },
                    album: { type: 'string', description: '[[lidarr: The album id.]]' }
                }
            },
            'input',
            on('radarr')
        ) as { required?: string[]; properties: Record<string, unknown> };
        expect(Object.keys(json.properties)).toEqual(['id']);
        expect(json.required).toBeUndefined();
    });

    it('leaves the required list alone when the dropped field was not in it', () => {
        const json = leanJsonSchema(
            {
                type: 'object',
                required: ['id'],
                properties: {
                    id: { type: 'string', description: 'The id.' },
                    album: { type: 'string', description: '[[lidarr: The album id.]]' }
                }
            },
            'input',
            on('radarr')
        ) as { required: string[]; properties: Record<string, unknown> };
        expect(Object.keys(json.properties)).toEqual(['id']);
        expect(json.required).toEqual(['id']);
    });
});

describe('a service field', () => {
    const shape = () => z.object({ service: serviceOf(['radarr', 'sonarr', 'lidarr']) });
    const advertised = (opts: SurfaceOptions): unknown => {
        const view = leanSchema(shape(), opts) as unknown as { '~standard': { jsonSchema: { input: (o: unknown) => { properties: { service: { enum: unknown } } } } } };
        return view['~standard'].jsonSchema.input({ target: 'draft-2020-12' }).properties.service.enum;
    };

    it('lists only the services the tool takes', () => {
        expect(advertised(nothing)).toEqual(['radarr', 'sonarr', 'lidarr']);
    });

    it('lists only the configured ones among those', () => {
        expect(advertised(on('radarr', 'jellyfin'))).toEqual(['radarr']);
    });

    it('still lists the tool’s own services when none is configured, so a call stays writable', () => {
        expect(advertised(on('jellyfin'))).toEqual(['radarr', 'sonarr', 'lidarr']);
    });

    it('still accepts every service id, so the tool can refuse with its own remedy', () => {
        const view = leanSchema(shape(), on('radarr'));
        expect(view.safeParse({ service: 'bazarr' }).success).toBe(true);
    });

    describe('with a default', () => {
        type Listed = { required?: string[]; properties: { service: { enum: unknown; default?: unknown } } };
        const listed = (opts: SurfaceOptions): Listed => {
            const schema = z.object({ service: serviceOf(['seerr', 'radarr', 'sonarr']).default('seerr') });
            const view = leanSchema(schema, opts) as unknown as { '~standard': { jsonSchema: { input: (o: unknown) => Listed } } };
            return view['~standard'].jsonSchema.input({ target: 'draft-2020-12' });
        };

        it('keeps the default while the enum still holds it', () => {
            const json = listed(on('seerr', 'radarr'));
            expect(json.properties.service.default).toBe('seerr');
            expect(json.required ?? []).not.toContain('service');
        });

        it('drops a default the narrowed enum no longer holds, and asks for the field instead', () => {
            const json = listed(on('radarr', 'sonarr'));
            expect(json.properties.service.enum).toEqual(['radarr', 'sonarr']);
            expect(json.properties.service).not.toHaveProperty('default');
            expect(json.required).toContain('service');
        });
    });

    it('leaves the shared schema itself alone', () => {
        const schema = shape();
        leanSchema(schema, on('radarr'));
        const own = (schema as unknown as { '~standard': { jsonSchema: { input: (o: unknown) => Record<string, unknown> } } })['~standard'].jsonSchema.input({
            target: 'draft-2020-12'
        });
        expect(own).toHaveProperty('$schema');
    });
});

describe('a kind field', () => {
    type Kind = { enum: unknown; description?: string };
    const kindOf = (opts: SurfaceOptions): Kind => {
        const view = leanSchema(z.object({ kind: MediaKindSchema }), opts) as unknown as {
            '~standard': { jsonSchema: { input: (o: unknown) => { properties: { kind: Kind } } } };
        };
        return view['~standard'].jsonSchema.input({ target: 'draft-2020-12' }).properties.kind;
    };

    it('lists only the kinds the configured services hold', () => {
        const kind = kindOf(on('radarr', 'sonarr', 'sabnzbd', 'jellyfin'));
        expect(kind.enum).toEqual(['movie', 'series']);
        expect(kind.description).not.toMatch(/Lidarr|Shelfmark|Grimmory/);
        expect(kind.description).toContain('Radarr');
    });

    it('lists every kind before anything is configured', () => {
        expect(kindOf(nothing).enum).toEqual(['movie', 'series', 'artist', 'book']);
    });

    it('lists every kind when no configured service holds one, rather than none', () => {
        expect(kindOf(on('sabnzbd', 'seerr')).enum).toEqual(['movie', 'series', 'artist', 'book']);
    });

    it('still accepts every kind', () => {
        expect(leanSchema(z.object({ kind: MediaKindSchema }), on('radarr')).safeParse({ kind: 'artist' }).success).toBe(true);
    });
});

describe('scoped lists', () => {
    const text = 'Merged across {{and: radarr=Radarr; sonarr|whisparr=Sonarr; sabnzbd=SABnzbd}}. Picks {{or: radarr=a film; lidarr=an artist}}.';

    it('joins the configured items as an English list', () => {
        expect(scopeText(text, on('radarr', 'sonarr', 'sabnzbd'))).toBe('Merged across Radarr, Sonarr and SABnzbd. Picks a film.');
    });

    it('joins two items without a comma, and with or', () => {
        expect(scopeText(text, on('whisparr', 'sabnzbd', 'radarr', 'lidarr'))).toBe('Merged across Radarr, Sonarr and SABnzbd. Picks a film or an artist.');
        expect(scopeText(text, on('sabnzbd', 'lidarr'))).toBe('Merged across SABnzbd. Picks an artist.');
    });

    it('keeps every item before anything is configured', () => {
        expect(scopeText(text, nothing)).toBe('Merged across Radarr, Sonarr and SABnzbd. Picks a film or an artist.');
    });

    it('always keeps a `*` item, and falls back to `else` when nothing else applies', () => {
        const list = 'Looked up in {{and: cleanuparr=Cleanuparr; sabnzbd=client history; *=the event log}}. Merged across {{and: radarr=Radarr; else=every service}}.';
        expect(scopeText(list, on('cleanuparr', 'sabnzbd'))).toBe('Looked up in Cleanuparr, client history and the event log. Merged across every service.');
        expect(scopeText(list, on('radarr'))).toBe('Looked up in the event log. Merged across Radarr.');
        expect(scopeText(list, nothing)).toBe('Looked up in Cleanuparr, client history and the event log. Merged across Radarr.');
    });

    it('leaves nothing when no item applies', () => {
        expect(scopeText('Picks {{or: lidarr=an artist}} here.', on('radarr'))).toBe('Picks here.');
    });
});

describe('description scopes', () => {
    const text = 'Reads the queue. [[lidarr: An artist row has albums.]] [[transmission|qbittorrent: A torrent carries `seeding`.]] Done.';

    it('keeps a scope when one of its services is configured', () => {
        expect(scopeText(text, on('qbittorrent'))).toBe('Reads the queue. A torrent carries `seeding`. Done.');
    });

    it('keeps every scope before anything is configured', () => {
        expect(scopeText(text, nothing)).toBe('Reads the queue. An artist row has albums. A torrent carries `seeding`. Done.');
    });

    it('drops a scope inside a sentence without leaving a gap before punctuation', () => {
        expect(scopeText('`downloadId` links a row to its grab[[nzbget: ; on NZBGet it reruns post-processing]].', on('radarr'))).toBe(
            '`downloadId` links a row to its grab.'
        );
    });
});

describe('the tool list', () => {
    const tools = (opts: SurfaceOptions) => {
        const server = shapeToolSurface(new McpServer({ name: 't', version: '0' }), opts);
        for (const name of ['get_queue', 'get_subtitles', 'sync_database']) {
            server.registerTool(name, { description: `${name}. [[bazarr: Bazarr text.]]`, inputSchema: z.object({}) }, async () => ({ content: [] }));
        }
        return (server as unknown as { _registeredTools: Record<string, { description?: string }> })._registeredTools;
    };

    /** The same, with `sync_database` as a write and the other two as reads. */
    const mixed = (opts: SurfaceOptions) => {
        const server = shapeToolSurface(new McpServer({ name: 't', version: '0' }), opts);
        const add = (name: string, annotations: Record<string, boolean>) =>
            server.registerTool(name, { description: name, inputSchema: z.object({}), annotations }, async () => ({ content: [] }));
        add('sync_database', { readOnlyHint: false, destructiveHint: false });
        add('get_subtitles', { readOnlyHint: true });
        add('get_queue', { readOnlyHint: true });
        return (server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools;
    };

    it('keeps every tool unless hide_unusable is on', () => {
        expect(Object.keys(tools(on('radarr')))).toEqual(['get_queue', 'get_subtitles', 'sync_database']);
    });

    it('hides tools none of whose services is configured, with hide_unusable', () => {
        expect(Object.keys(tools({ configured: new Set(['radarr', 'bazarr']), hideUnusable: true }))).toEqual(['get_queue', 'get_subtitles']);
    });

    it('hides nothing before anything is configured', () => {
        expect(Object.keys(tools({ configured: new Set(), hideUnusable: true }))).toHaveLength(3);
    });

    it('hides a write tool none of whose services is configured, without hide_unusable', () => {
        expect(Object.keys(mixed(on('radarr'))).sort()).toEqual(['get_queue', 'get_subtitles']);
    });

    it('keeps that write tool before anything is configured', () => {
        expect(Object.keys(mixed(nothing))).toHaveLength(3);
    });

    it('keeps a write tool whose service is configured', () => {
        expect(Object.keys(mixed(on('profilarr')))).toContain('sync_database');
    });

    it('resolves description scopes', () => {
        expect(tools(on('radarr'))['get_queue']?.description).toBe('get_queue.');
        expect(tools(on('bazarr'))['get_queue']?.description).toBe('get_queue. Bazarr text.');
    });
});

describe('get_library folder paths', () => {
    const film: IndexInput = {
        kind: 'movie',
        title: 'Some Film',
        ids: { tmdb: 1 },
        acquisition: { service: 'radarr', monitored: true, hasFile: true, path: '/movies/Some Film (2026)' }
    };
    const loader = new LibraryLoader(
        [{ id: 'radarr', type: 'radarr', testConnection: async () => ({ ok: true }), getVersion: async () => '1', listLibrary: async () => [film] } as unknown as ServiceAdapter],
        undefined
    );

    it('leaves the path out at standard', async () => {
        const { items } = await buildGetLibrary(loader, { detail: 'standard', limit: 50 });
        expect(items[0]?.acquisition).not.toHaveProperty('path');
        expect(items[0]?.acquisition?.monitored).toBe(true);
    });

    it('keeps it at full', async () => {
        const { items } = await buildGetLibrary(loader, { detail: 'full', limit: 50 });
        expect(items[0]?.acquisition?.path).toBe('/movies/Some Film (2026)');
    });
});
