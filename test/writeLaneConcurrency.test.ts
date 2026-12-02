import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as z from 'zod/v4';
import { listInstances } from '../src/config/instances.ts';
import type { AnyServiceConfig, KeyedServiceConfig, ServiceId } from '../src/config/schema.ts';
import { WriteAudit } from '../src/core/audit.ts';
import { ConfirmTokens } from '../src/core/confirm.ts';
import { ServiceError } from '../src/core/errors.ts';
import type { IdentityResolver } from '../src/core/identity.ts';
import { permissionSourceFrom } from '../src/core/permissions.ts';
import { AMBIGUOUS_POST_GRACE_MS } from '../src/services/arrCommandGuard.ts';
import { COMMAND_WAIT_MS } from '../src/services/arrCommands.ts';
import { AMBIGUOUS_SEARCH_COOLDOWN_MS, arrReleaseScopeKey, RELEASE_SEARCH_TIMEOUT_MS } from '../src/services/arrRelease.ts';
import { RENAME_MARKER } from '../src/services/arrRename.ts';
import { DelugeAdapter } from '../src/services/deluge.ts';
import { EmbyAdapter } from '../src/services/emby.ts';
import { JellyfinAdapter } from '../src/services/jellyfin.ts';
import { LidarrAdapter } from '../src/services/lidarr.ts';
import { METADATA_REPAIR_TIMEOUT_MS } from '../src/services/mediaBrowser.ts';
import { PlexAdapter } from '../src/services/plex.ts';
import { QbittorrentAdapter } from '../src/services/qbittorrent.ts';
import { RadarrAdapter } from '../src/services/radarr.ts';
import { SonarrAdapter } from '../src/services/sonarr.ts';
import { WhisparrAdapter } from '../src/services/whisparr.ts';
import type { ServiceAdapter } from '../src/services/types.ts';
import { registerDeleteEpisodeFiles } from '../src/tools/deleteEpisodeFiles.ts';
import { registerDeleteMedia } from '../src/tools/deleteMedia.ts';
import { registerFixMetadata, type RepairTiming } from '../src/tools/fixMetadata.ts';
import { registerGetReleases } from '../src/tools/getReleases.ts';
import { registerGrabRelease } from '../src/tools/grabRelease.ts';
import { registerImportDownload } from '../src/tools/importDownload.ts';
import type { LibraryLoader } from '../src/tools/library.ts';
import { registerSetMonitoring } from '../src/tools/setMonitoring.ts';
import { registerTriggerScan } from '../src/tools/triggerScan.ts';
import { registerUpdateMedia } from '../src/tools/updateMedia.ts';
import type { WriteContext, WriteToolResult } from '../src/tools/write.ts';
import { instancesOf } from './helpers/instances.ts';
import { jsonResponse } from './helpers/serve.ts';

/**
 * End-to-end concurrency and race tests for #30 and #32:
 * - #30: releasing the instance write lane during *arr command waits
 *   (`RenameFiles` including the second pass of a rotated rename, and Lidarr
 *   `RetagFiles`) while blocking conflicting writes to the same series/artist.
 * - #32: releasing the instance write lane during `grab_release` indexer
 *   searches (guarding *arr release cache overwrites and keeping magnet adds
 *   serialised) and during `fix_metadata` read-back waits on Jellyfin, Emby
 *   and Plex (blocking overlapping repairs on the same item).
 */

type Handler = (args: Record<string, unknown>, ctx?: unknown) => Promise<{
    content: { type: 'text'; text: string }[];
    structuredContent: WriteToolResult;
}>;

function fakeServer() {
    const tools = new Map<string, { schema: z.ZodObject; handler: Handler }>();
    const server = {
        registerTool(name: string, config: { inputSchema: z.ZodObject }, handler: Handler) {
            tools.set(name, { schema: config.inputSchema, handler });
        }
    };
    const call = async (name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) => {
        const tool = tools.get(name);
        if (tool === undefined) throw new Error(`no such tool: ${name}`);
        return tool.handler(
            tool.schema.parse(args) as Record<string, unknown>,
            signal === undefined ? undefined : { mcpReq: { signal } }
        );
    };
    return { server: server as never, call };
}

function gate() {
    let open = () => {};
    const opened = new Promise<void>(resolve => {
        open = resolve;
    });
    return { opened, open };
}

const flush = async (): Promise<void> => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
};

const fullPerms = (port: number): KeyedServiceConfig => ({
    url: `http://192.0.2.10:${port}`,
    api_key: 'k',
    timeout_ms: 10_000,
    permissions: { safe_write: true, destructive: true }
});

const writeContext = (perms: Partial<Record<ServiceId, AnyServiceConfig>>): WriteContext => ({
    permissions: permissionSourceFrom(instancesOf(perms)),
    confirm: new ConfirmTokens(),
    audit: WriteAudit.ephemeral(),
    library: { invalidate: vi.fn(), load: async () => ({ index: { search: () => [], all: () => [] }, degraded: [] }) } as unknown as LibraryLoader
});

const RETAG_FIXTURE = JSON.parse(
    readFileSync(join(import.meta.dirname, 'fixtures/lidarr/retag.json'), 'utf8')
) as Record<string, unknown>[];
const LIDARR_SETTINGS = JSON.parse(
    readFileSync(join(import.meta.dirname, 'fixtures/lidarr/config-metadataprovider.json'), 'utf8')
) as Record<string, unknown>;

describe('#30: Sonarr RenameFiles releases write lane while blocking same-series conflicts', () => {
    afterEach(() => vi.useRealTimers());

    function sonarrHarness(opts: { rotated?: boolean } = {}) {
        const renameGate = gate();
        const pass1Gate = gate();
        const pass2Gate = gate();
        let renamePosts = 0;
        let namingFormat = '{Series Title} - S{season:00}E{episode:00}';
        const formatHistory: string[] = [];
        const deletedFiles: number[][] = [];
        const deletedSeries: string[] = [];
        const updatedSeries: string[] = [];
        const scannedCommands: Record<string, unknown>[] = [];
        let renameStatus = 'queued';

        const series5Episodes = [
            { id: 101, seasonNumber: 1, episodeNumber: 1, episodeFileId: 11, monitored: false },
            { id: 102, seasonNumber: 1, episodeNumber: 2, episodeFileId: 12, monitored: false },
            { id: 103, seasonNumber: 1, episodeNumber: 3, episodeFileId: 0, monitored: false }
        ];
        const series5Files = [
            {
                path: '/media/Show 1/Season 01/Show 1 - S01E01.mkv',
                relativePath: 'Season 01/Show 1 - S01E01.mkv',
                episodeFileId: 11,
                series: { id: 5, title: 'Show 1' },
                seasonNumber: 1,
                episodes: [{ id: 101 }],
                quality: { quality: { id: 7, name: 'Bluray-1080p' } },
                languages: [{ id: 1, name: 'English' }],
                rejections: []
            },
            {
                path: '/media/Show 1/Season 01/Show 1 - S01E02.mkv',
                relativePath: 'Season 01/Show 1 - S01E02.mkv',
                episodeFileId: 12,
                series: { id: 5, title: 'Show 1' },
                seasonNumber: 1,
                episodes: [{ id: 102 }],
                quality: { quality: { id: 7, name: 'Bluray-1080p' } },
                languages: [{ id: 1, name: 'English' }],
                rejections: []
            }
        ];

        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const method = init?.method ?? 'GET';
            const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;

            if (url.pathname === '/api/v3/series/5' && method === 'GET') {
                return jsonResponse({
                    id: 5,
                    title: 'Show 1',
                    year: 2020,
                    seriesType: 'standard',
                    monitored: true,
                    qualityProfileId: 1,
                    path: '/media/Show 1',
                    tags: [],
                    seasons: [{ seasonNumber: 1, monitored: false }]
                });
            }
            if (url.pathname === '/api/v3/series/5' && method === 'PUT') {
                updatedSeries.push('5');
                return jsonResponse(body);
            }
            if (url.pathname === '/api/v3/series/5' && method === 'DELETE') {
                deletedSeries.push('5');
                return new Response('', { status: 200 });
            }
            if (url.pathname === '/api/v3/series/6' && method === 'GET') {
                return jsonResponse({
                    id: 6,
                    title: 'Show 2',
                    year: 2021,
                    seriesType: 'standard',
                    monitored: false,
                    qualityProfileId: 1,
                    path: '/media/Show 2',
                    tags: [],
                    seasons: [{ seasonNumber: 1, monitored: false }]
                });
            }
            if (url.pathname === '/api/v3/episode' && url.searchParams.get('seriesId') === '5') {
                return jsonResponse(series5Episodes);
            }
            if (url.pathname === '/api/v3/episode' && url.searchParams.get('seriesId') === '6') {
                return jsonResponse([{ id: 201, seasonNumber: 1, episodeNumber: 1, episodeFileId: 21, monitored: false }]);
            }
            if (url.pathname === '/api/v3/episodefile' && url.searchParams.get('seriesId') === '5') {
                return jsonResponse([
                    { id: 11, seasonNumber: 1, size: 1_000_000 },
                    { id: 12, seasonNumber: 1, size: 1_000_000 }
                ]);
            }
            if (url.pathname === '/api/v3/episodefile' && url.searchParams.get('seriesId') === '6') {
                return jsonResponse([{ id: 21, seasonNumber: 1, size: 1_000_000 }]);
            }
            if (url.pathname === '/api/v3/episodefile/bulk' && method === 'DELETE') {
                deletedFiles.push((body?.episodeFileIds as number[]) ?? []);
                return new Response('', { status: 200 });
            }
            if (url.pathname === '/api/v3/manualimport' && url.searchParams.get('seriesId') === '5') {
                return jsonResponse(series5Files);
            }
            if (url.pathname === '/api/v3/rename' && url.searchParams.get('seriesId') === '5') {
                if (opts.rotated === true) {
                    if (renamePosts >= 2) return jsonResponse([]);
                    return jsonResponse([
                        { episodeFileId: 11, existingPath: 'Season 01/Show 1 - S01E01.mkv', newPath: 'Season 01/Show 1 - S01E02.mkv' },
                        { episodeFileId: 12, existingPath: 'Season 01/Show 1 - S01E02.mkv', newPath: 'Season 01/Show 1 - S01E01.mkv' }
                    ]);
                }
                return jsonResponse([
                    { episodeFileId: 11, existingPath: 'Season 01/Show 1 - S01E01.mkv', newPath: 'Season 01/Show 1 - S01E03.mkv' }
                ]);
            }
            if (url.pathname === '/api/v3/config/naming' && method === 'GET') {
                return jsonResponse({ id: 1, standardEpisodeFormat: namingFormat });
            }
            if (url.pathname === '/api/v3/config/naming' && method === 'PUT') {
                namingFormat = String(body?.standardEpisodeFormat ?? namingFormat);
                formatHistory.push(namingFormat);
                return jsonResponse(body);
            }
            if (url.pathname === '/api/v3/history') {
                return jsonResponse({ records: [] });
            }
            if (url.pathname === '/api/v3/command' && method === 'GET') {
                return jsonResponse([]);
            }
            if (url.pathname === '/api/v3/command' && method === 'POST') {
                const name = String(body?.name ?? '');
                if (name === 'ManualImport') {
                    const files = (body?.files as { path?: string; episodeIds?: number[] }[]) ?? [];
                    for (const f of files) {
                        const file = series5Files.find(x => x.path === f.path);
                        for (const epId of f.episodeIds ?? []) {
                            const ep = series5Episodes.find(e => e.id === epId);
                            if (ep !== undefined && file !== undefined) ep.episodeFileId = file.episodeFileId;
                        }
                    }
                    return jsonResponse({ id: 10, name: 'ManualImport', status: 'queued' });
                }
                if (name === 'RenameFiles') {
                    renamePosts += 1;
                    return jsonResponse({ id: 40 + renamePosts, name: 'RenameFiles', status: 'queued' });
                }
                scannedCommands.push(body ?? {});
                return jsonResponse({ id: 90, name, status: 'queued' });
            }
            if (url.pathname === '/api/v3/command/10') {
                return jsonResponse({ id: 10, name: 'ManualImport', status: 'completed' });
            }
            if (url.pathname === '/api/v3/command/41') {
                if (opts.rotated === true) {
                    await pass1Gate.opened;
                    return jsonResponse({ id: 41, name: 'RenameFiles', status: 'completed', message: '2 selected episode files renamed for Show 1' });
                }
                await renameGate.opened;
                return jsonResponse({ id: 41, name: 'RenameFiles', status: renameStatus, message: '1 selected episode files renamed for Show 1' });
            }
            if (url.pathname === '/api/v3/command/42') {
                await pass2Gate.opened;
                return jsonResponse({ id: 42, name: 'RenameFiles', status: 'completed', message: '2 selected episode files renamed for Show 1' });
            }
            return jsonResponse({ message: `unmocked ${method} ${url.pathname}` }, 404);
        }) as unknown as typeof fetch;

        const sonarr = new SonarrAdapter(fullPerms(8989), impl);
        const { server, call } = fakeServer();
        const ctx = writeContext({ sonarr: fullPerms(8989) });
        const adapters: ServiceAdapter[] = [sonarr];
        registerImportDownload(server, ctx, adapters);
        registerDeleteEpisodeFiles(server, ctx, adapters);
        registerDeleteMedia(server, ctx, adapters);
        registerUpdateMedia(server, ctx, adapters);
        registerTriggerScan(server, ctx, adapters);

        return {
            call,
            renameGate,
            pass1Gate,
            pass2Gate,
            formatHistory,
            deletedFiles,
            deletedSeries,
            updatedSeries,
            scannedCommands,
            setRenameStatus: (s: string) => {
                renameStatus = s;
            },
            getRenamePosts: () => renamePosts,
            getNamingFormat: () => namingFormat
        };
    }

    it('releases the Sonarr lane while RenameFiles waits past 30s, allows writes to another series, and blocks same-series direct REST writes', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const h = sonarrHarness();

        // Preview both the remap on series 5 and a delete_episode_files on series 5 BEFORE remap starts.
        const remapArgs = {
            service: 'sonarr',
            action: 'remap',
            id: '5',
            reassignments: [{ path: 'Season 01/Show 1 - S01E01.mkv', season: 1, episode: 3 }]
        };
        const remapPreview = await h.call('import_download', remapArgs);
        const deleteSamePreview = await h.call('delete_episode_files', { service: 'sonarr', id: '5', season: 1 });
        const deleteOtherPreview = await h.call('delete_episode_files', { service: 'sonarr', id: '6', season: 1 });

        // Start remap confirm: ManualImport completes immediately and RenameFiles (id 41) blocks on renameGate.
        const remapRun = h.call('import_download', { ...remapArgs, confirm: remapPreview.structuredContent.confirm_token });
        await vi.waitFor(() => expect(h.getRenamePosts()).toBe(1));

        // Even past 30s, the Sonarr lane is free: deleting files on a DIFFERENT series (6) applies immediately.
        await vi.advanceTimersByTimeAsync(31_000);
        const otherDone = await h.call('delete_episode_files', {
            service: 'sonarr',
            id: '6',
            season: 1,
            confirm: deleteOtherPreview.structuredContent.confirm_token
        });
        expect(otherDone.structuredContent.applied).toBe(true);
        expect(h.deletedFiles).toEqual([[21]]);

        // Confirming the earlier delete_episode_files token for the SAME series (5) is refused without spending its token.
        await expect(
            h.call('delete_episode_files', {
                service: 'sonarr',
                id: '5',
                season: 1,
                confirm: deleteSamePreview.structuredContent.confirm_token
            })
        ).rejects.toThrow(/RenameFiles command \(command 41\) queued or running for series 5/);
        expect(h.deletedFiles).toEqual([[21]]);

        // Fresh previews on series 5 for delete_episode_files, delete_media, update_media, remap, and trigger_scan are also refused.
        await expect(h.call('delete_episode_files', { service: 'sonarr', id: '5', season: 1 })).rejects.toThrow(/RenameFiles/);
        await expect(h.call('delete_media', { service: 'sonarr', id: '5', delete_files: true })).rejects.toThrow(/RenameFiles/);
        await expect(h.call('update_media', { service: 'sonarr', id: '5', monitored: false })).rejects.toThrow(/RenameFiles/);
        await expect(h.call('import_download', remapArgs)).rejects.toThrow(/RenameFiles/);
        await expect(h.call('trigger_scan', { service: 'sonarr', id: '5', action: 'rename' })).rejects.toThrow(/RenameFiles/);

        // Once RenameFiles settles, remap finishes and the unspent delete_episode_files token on series 5 applies cleanly.
        h.setRenameStatus('completed');
        h.renameGate.open();
        const remapDone = await remapRun;
        expect(remapDone.structuredContent.applied).toBe(true);

        const sameAfter = await h.call('delete_episode_files', {
            service: 'sonarr',
            id: '5',
            season: 1,
            confirm: deleteSamePreview.structuredContent.confirm_token
        });
        expect(sameAfter.structuredContent.applied).toBe(true);
        expect(h.deletedFiles).toEqual([[21], [11, 12]]);
    });

    it('holds the lane during pass 1 of a rotated rename while the marker format is live, then releases the lane for pass 2 while guarding series 5', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const h = sonarrHarness({ rotated: true });

        const remapArgs = {
            service: 'sonarr',
            action: 'remap',
            id: '5',
            reassignments: [
                { path: 'Season 01/Show 1 - S01E01.mkv', season: 1, episode: 2 },
                { path: 'Season 01/Show 1 - S01E02.mkv', season: 1, episode: 1 }
            ]
        };
        const remapPreview = await h.call('import_download', remapArgs);
        const deleteOtherPreview = await h.call('delete_episode_files', { service: 'sonarr', id: '6', season: 1 });

        // Start rotated remap: pauses inside pass 1 (marker format is active!).
        const remapRun = h.call('import_download', { ...remapArgs, confirm: remapPreview.structuredContent.confirm_token });
        await vi.waitFor(() => expect(h.getRenamePosts()).toBe(1));
        expect(h.getNamingFormat().endsWith(RENAME_MARKER)).toBe(true);

        // Start a write on series 6 while pass 1 is still active: it MUST wait in the lane while the temporary format is live.
        let otherSettled = false;
        const otherRun = h
            .call('delete_episode_files', {
                service: 'sonarr',
                id: '6',
                season: 1,
                confirm: deleteOtherPreview.structuredContent.confirm_token
            })
            .then(res => {
                otherSettled = true;
                return res;
            });
        await flush();
        expect(otherSettled).toBe(false);

        // Let pass 1 finish: format is restored, pass 2 (id 42) is posted, and the lane is released while pass 2 waits!
        h.pass1Gate.open();
        await vi.waitFor(() => expect(h.getRenamePosts()).toBe(2));
        expect(h.getNamingFormat().endsWith(RENAME_MARKER)).toBe(false);

        // Even past 30s with pass 2 still waiting, series 6's write completes immediately.
        await vi.advanceTimersByTimeAsync(31_000);
        const otherDone = await otherRun;
        expect(otherDone.structuredContent.applied).toBe(true);
        expect(h.deletedFiles).toEqual([[21]]);

        // Same-series delete_episode_files is still refused while pass 2 is waiting.
        await expect(h.call('delete_episode_files', { service: 'sonarr', id: '5', season: 1 })).rejects.toThrow(
            /RenameFiles command \(command 42\) queued or running for series 5/
        );

        // Let pass 2 finish: remap completes and same-series preview succeeds again.
        h.pass2Gate.open();
        const remapDone = await remapRun;
        expect(remapDone.structuredContent.applied).toBe(true);
        const samePreview = await h.call('delete_episode_files', { service: 'sonarr', id: '5', season: 1 });
        expect(samePreview.structuredContent.confirm_token).toBeDefined();
    });
});

describe('#30: Lidarr RetagFiles releases write lane while blocking a second retag on the same artist', () => {
    afterEach(() => vi.useRealTimers());

    function lidarrHarness(opts: { omitCommandId?: boolean } = {}) {
        const retag101Gate = gate();
        let command41Status = 'queued';
        let command41Fail = false;
        let commandList: unknown[] = [{ id: 99, name: 'RetagFiles', status: 'queued', body: { artistId: 101 } }];
        let commandListFail = false;
        let retagPosts = 0;
        const postedArtists: number[] = [];
        let retag101Done = false;

        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const method = init?.method ?? 'GET';
            const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;

            if (url.pathname === '/api/v1/artist/101') {
                return jsonResponse({ id: 101, artistName: 'Artist 1', monitored: true, qualityProfileId: 1, metadataProfileId: 1, tags: [] });
            }
            if (url.pathname === '/api/v1/artist/202') {
                return jsonResponse({ id: 202, artistName: 'Artist 2', monitored: true, qualityProfileId: 1, metadataProfileId: 1, tags: [] });
            }
            if (url.pathname === '/api/v1/config/metadataprovider') {
                return jsonResponse({ ...LIDARR_SETTINGS, scrubAudioTags: true });
            }
            if (url.pathname === '/api/v1/retag') {
                const artistId = url.searchParams.get('artistId');
                const albumId = url.searchParams.get('albumId');
                if (artistId === '101') return jsonResponse(retag101Done ? [] : RETAG_FIXTURE);
                if (artistId === '202') return jsonResponse(albumId !== null ? [] : RETAG_FIXTURE.map(r => ({ ...r, trackFileId: Number(r.trackFileId) + 1000, albumId: 202 })));
                return jsonResponse([]);
            }
            if (url.pathname === '/api/v1/command' && method === 'POST') {
                retagPosts += 1;
                const artistId = Number(body?.artistId ?? 0);
                postedArtists.push(artistId);
                if (artistId === 101 && opts.omitCommandId === true) {
                    return jsonResponse({ name: 'RetagFiles', status: 'queued' });
                }
                return jsonResponse({ id: artistId === 101 ? 41 : 42, name: 'RetagFiles', status: 'queued' });
            }
            if (url.pathname === '/api/v1/command' && method === 'GET') {
                if (commandListFail) return jsonResponse({ message: 'unavailable' }, 500);
                return jsonResponse(commandList);
            }
            if (url.pathname === '/api/v1/command/41') {
                await retag101Gate.opened;
                if (command41Fail) return jsonResponse({ message: 'boom' }, 500);
                if (command41Status === '404') return jsonResponse({ message: 'not found' }, 404);
                return jsonResponse({ id: 41, name: 'RetagFiles', status: command41Status });
            }
            if (url.pathname === '/api/v1/command/42') {
                return jsonResponse({ id: 42, name: 'RetagFiles', status: 'completed' });
            }
            if (url.pathname.startsWith('/api/v1/command/') && method === 'GET') {
                if (commandListFail) return jsonResponse({ message: 'unavailable' }, 500);
                const id = Number(url.pathname.slice('/api/v1/command/'.length));
                const match = (commandList as { id?: number }[]).find(c => c.id === id);
                if (match !== undefined) return jsonResponse(match);
            }
            return jsonResponse({ message: `unmocked ${method} ${url.pathname}` }, 404);
        }) as unknown as typeof fetch;

        const adapter = new LidarrAdapter(fullPerms(8686), impl);
        const { server, call } = fakeServer();
        const ctx = writeContext({ lidarr: fullPerms(8686) });
        const instant: RepairTiming = { pollMs: 0, waitMs: 0, sleep: async () => {} };
        registerFixMetadata(server, ctx, {}, ctx.library, instant, undefined, [adapter]);
        registerDeleteMedia(server, ctx, [adapter]);
        registerUpdateMedia(server, ctx, [adapter]);
        registerTriggerScan(server, ctx, [adapter]);

        return {
            call,
            retag101Gate,
            postedArtists,
            getRetagPosts: () => retagPosts,
            setCommand41Status: (s: string) => {
                command41Status = s;
            },
            setCommand41Fail: (v: boolean) => {
                command41Fail = v;
            },
            setCommandList: (rows: unknown[]) => {
                commandList = rows;
            },
            setCommandListFail: (v: boolean) => {
                commandListFail = v;
            },
            setRetag101Done: (v: boolean) => {
                retag101Done = v;
            }
        };
    }

    it('releases the Lidarr lane for other artists while refusing a second retag or destructive REST write on the same artist', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const h = lidarrHarness();

        // Two separate previews for artist 101 BEFORE the first confirm runs, plus one for artist 202.
        const preview101A = await h.call('fix_metadata', { id: 'lidarr:101' });
        const preview101B = await h.call('fix_metadata', { id: 'lidarr:101' });
        const preview202 = await h.call('fix_metadata', { id: 'lidarr:202' });

        // Confirm first retag on artist 101: posts RetagFiles (41) and pauses while polling.
        const firstRun = h.call('fix_metadata', { id: 'lidarr:101', confirm: preview101A.structuredContent.confirm_token });
        await vi.waitFor(() => expect(h.getRetagPosts()).toBe(1));

        // Past 30s, artist 202's retag applies immediately without waiting for artist 101.
        await vi.advanceTimersByTimeAsync(31_000);
        const otherDone = await h.call('fix_metadata', { id: 'lidarr:202', confirm: preview202.structuredContent.confirm_token });
        expect(otherDone.structuredContent.applied).toBe(true);
        expect(h.postedArtists).toEqual([101, 202]);

        // Confirming the second token for artist 101 is refused, leaves token B unspent, and NEVER posts a second RetagFiles for 101!
        await expect(
            h.call('fix_metadata', { id: 'lidarr:101', confirm: preview101B.structuredContent.confirm_token })
        ).rejects.toThrow(/RetagFiles command \(command 41\) queued or running for artist 101/);
        expect(h.postedArtists).toEqual([101, 202]);

        // Fresh previews on artist 101 for fix_metadata, delete_media, update_media, and trigger_scan are also refused.
        await expect(h.call('fix_metadata', { id: 'lidarr:101' })).rejects.toThrow(/RetagFiles/);
        await expect(h.call('delete_media', { service: 'lidarr', id: '101', delete_files: true })).rejects.toThrow(/RetagFiles/);
        await expect(h.call('update_media', { service: 'lidarr', id: '101', monitored: false })).rejects.toThrow(/RetagFiles/);
        await expect(h.call('trigger_scan', { service: 'lidarr', id: '101', action: 'rename' })).rejects.toThrow(/RetagFiles/);

        // Once command 41 settles, artist 101 finishes and a subsequent preview sees nothing left to retag.
        h.setCommand41Status('completed');
        h.setRetag101Done(true);
        h.retag101Gate.open();
        const firstDone = await firstRun;
        expect(firstDone.structuredContent.applied).toBe(true);
        expect(firstDone.structuredContent.result).toMatchObject({ verified: true });

        const after = await h.call('fix_metadata', { id: 'lidarr:101' });
        expect(after.structuredContent.noop).toBe(true);
    });

    it('keeps blocking a second retag after a polling timeout while Lidarr still reports queued/started, then clears once settled', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
        const h = lidarrHarness();
        h.retag101Gate.open();

        const preview = await h.call('fix_metadata', { id: 'lidarr:101' });
        const run = h.call('fix_metadata', { id: 'lidarr:101', confirm: preview.structuredContent.confirm_token });

        // Advance past COMMAND_WAIT_MS while command 41 remains queued so wait() settles as unsettled.
        await vi.advanceTimersByTimeAsync(COMMAND_WAIT_MS + 2_000);
        const timedOut = await run;
        expect(timedOut.structuredContent.result).toMatchObject({ verified: false, status: 'unknown', commandId: 41 });

        // Still queued -> refused.
        await expect(h.call('fix_metadata', { id: 'lidarr:101' })).rejects.toThrow(/RetagFiles command \(command 41\) queued or running/);

        // Started -> still refused.
        h.setCommand41Status('started');
        await expect(h.call('fix_metadata', { id: 'lidarr:101' })).rejects.toThrow(/RetagFiles command \(command 41\) queued or running/);

        // Status endpoint fails -> fail closed.
        h.setCommand41Fail(true);
        await expect(h.call('fix_metadata', { id: 'lidarr:101' })).rejects.toThrow(/could not confirm whether it has finished/);
        h.setCommand41Fail(false);

        // Command pruned (404) or completed -> guard clears and preview proceeds!
        h.setCommand41Status('404');
        h.setRetag101Done(true);
        const cleared = await h.call('fix_metadata', { id: 'lidarr:101' });
        expect(cleared.structuredContent.noop).toBe(true);
    });

    it('guards an unsettled RetagFiles with no commandId via live /command listing until grace passes and no matching command is active', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
        const h = lidarrHarness({ omitCommandId: true });
        const preview = await h.call('fix_metadata', { id: 'lidarr:101' });
        const unsettled = await h.call('fix_metadata', { id: 'lidarr:101', confirm: preview.structuredContent.confirm_token });
        expect(unsettled.structuredContent.result).toMatchObject({ verified: false, status: 'unknown' });

        // Live /command still lists RetagFiles queued for artist 101 -> refuses naming command 99.
        await expect(h.call('fix_metadata', { id: 'lidarr:101' })).rejects.toThrow(/RetagFiles command \(command 99\) queued or running for artist 101/);

        // Live /command fails -> fail closed.
        h.setCommandListFail(true);
        await expect(h.call('fix_metadata', { id: 'lidarr:101' })).rejects.toThrow(/could not confirm whether it has finished/);
        h.setCommandListFail(false);

        // Even if command 99 completes during the grace window, the id-less ambiguous POST guard stays up until grace expires.
        h.setCommandList([{ id: 99, name: 'RetagFiles', status: 'completed', body: { artistId: 101 } }]);
        h.setRetag101Done(true);
        await expect(h.call('fix_metadata', { id: 'lidarr:101' })).rejects.toThrow(/could not confirm whether it has finished/);

        // Once grace expires and no matching command is active or unknown, guard clears.
        await vi.advanceTimersByTimeAsync(AMBIGUOUS_POST_GRACE_MS + 1_000);
        const cleared = await h.call('fix_metadata', { id: 'lidarr:101' });
        expect(cleared.structuredContent.noop).toBe(true);
    });
});

describe('#32: grab_release releases write lane during slow searches while guarding *arr cache overwrites and magnet duplicates', () => {
    afterEach(() => vi.useRealTimers());

    function radarrGrabHarness() {
        // Simulates Radarr's own ReleaseCache: key = `${indexerId}:${guid}` -> movieId of the search that populated it.
        const arrCache = new Map<string, string>();
        const grabbedMappings: { guid: string; indexerId: number; cachedForMovie: string | undefined }[] = [];
        const searchLog: string[] = [];
        const deletedMovies: string[] = [];

        type SearchBehavior = (movieId: string) => Promise<Response>;
        let onSearch: SearchBehavior = async movieId =>
            jsonResponse([
                {
                    guid: `guid-movie-${movieId}`,
                    indexerId: 3,
                    indexer: 'Indexer 1',
                    title: `Movie.${movieId}.1080p-GROUP`,
                    protocol: 'usenet',
                    rejected: false,
                    rejections: []
                }
            ]);

        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const method = init?.method ?? 'GET';
            const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;

            if (url.pathname === '/api/v3/release' && method === 'GET') {
                const movieId = url.searchParams.get('movieId') ?? '';
                searchLog.push(movieId);
                const res = await onSearch(movieId);
                if (res.ok) {
                    const rows = (await res.clone().json()) as { guid?: string; indexerId?: number }[];
                    for (const row of rows) {
                        if (typeof row.guid === 'string' && typeof row.indexerId === 'number') {
                            arrCache.set(`${row.indexerId}:${row.guid}`, movieId);
                        }
                    }
                }
                return res;
            }
            if (url.pathname === '/api/v3/release' && method === 'POST') {
                const guid = String(body?.guid ?? '');
                const indexerId = Number(body?.indexerId ?? 0);
                grabbedMappings.push({ guid, indexerId, cachedForMovie: arrCache.get(`${indexerId}:${guid}`) });
                return new Response('', { status: 200 });
            }
            if (url.pathname.startsWith('/api/v3/movie/') && method === 'GET') {
                const id = url.pathname.split('/').at(-1) ?? '1';
                return jsonResponse({ id: Number(id), title: `Movie ${id}`, year: 2020, sizeOnDisk: 1_000_000, monitored: true });
            }
            if (url.pathname.startsWith('/api/v3/movie/') && method === 'DELETE') {
                const id = url.pathname.split('/').at(-1) ?? '1';
                deletedMovies.push(id);
                return new Response('', { status: 200 });
            }
            return jsonResponse({ message: 'not found' }, 404);
        }) as unknown as typeof fetch;

        const radarr = new RadarrAdapter(fullPerms(7878), impl);
        const { server, call } = fakeServer();
        const ctx = writeContext({ radarr: fullPerms(7878) });
        registerGrabRelease(server, ctx, [radarr]);
        registerDeleteMedia(server, ctx, [radarr]);
        registerGetReleases(server, [radarr]);

        return {
            call,
            grabbedMappings,
            searchLog,
            deletedMovies,
            arrCache,
            setOnSearch: (fn: SearchBehavior) => {
                onSearch = fn;
            }
        };
    }

    it('lets another write and a disjoint concurrent grab proceed past 30s without unnecessary re-searches', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const h = radarrGrabHarness();

        // Preview two disjoint grabs and an unrelated delete_media on the same Radarr.
        const p1 = await h.call('grab_release', { service: 'radarr', id: '1', guid: 'guid-movie-1', indexer_id: 3 });
        const p2 = await h.call('grab_release', { service: 'radarr', id: '2', guid: 'guid-movie-2', indexer_id: 3 });
        const pDel = await h.call('delete_media', { service: 'radarr', id: '9', delete_files: false });
        h.searchLog.length = 0;

        const g1 = gate();
        const g2 = gate();
        h.setOnSearch(async movieId => {
            if (movieId === '1') await g1.opened;
            if (movieId === '2') await g2.opened;
            return jsonResponse([
                { guid: `guid-movie-${movieId}`, indexerId: 3, indexer: 'Indexer 1', title: `Movie.${movieId}.1080p`, protocol: 'usenet', rejected: false, rejections: [] }
            ]);
        });

        // Start both slow grab confirms concurrently.
        const run1 = h.call('grab_release', { service: 'radarr', id: '1', guid: 'guid-movie-1', indexer_id: 3, confirm: p1.structuredContent.confirm_token });
        const run2 = h.call('grab_release', { service: 'radarr', id: '2', guid: 'guid-movie-2', indexer_id: 3, confirm: p2.structuredContent.confirm_token });
        await vi.waitFor(() => expect(h.searchLog).toEqual(['1', '2']));

        // Past 30s, delete_media on movie 9 applies immediately because neither grab holds the write lane.
        await vi.advanceTimersByTimeAsync(31_000);
        const delDone = await h.call('delete_media', { service: 'radarr', id: '9', delete_files: false, confirm: pDel.structuredContent.confirm_token });
        expect(delDone.structuredContent.applied).toBe(true);
        expect(h.deletedMovies).toEqual(['9']);

        // Release both searches: neither returned the other's guid, so neither re-searches.
        g1.open();
        g2.open();
        const [r1, r2] = await Promise.all([run1, run2]);
        expect(r1.structuredContent.applied).toBe(true);
        expect(r2.structuredContent.applied).toBe(true);
        expect(h.searchLog).toEqual(['1', '2']);
        expect(h.grabbedMappings).toEqual([
            { guid: 'guid-movie-1', indexerId: 3, cachedForMovie: '1' },
            { guid: 'guid-movie-2', indexerId: 3, cachedForMovie: '2' }
        ]);
    });

    it('detects *arr cache overwrite when two concurrent grabs for different items share a release and re-searches exclusively before POST', async () => {
        const h = radarrGrabHarness();
        const sharedRelease = [
            { guid: 'shared-pack-guid', indexerId: 3, indexer: 'Indexer 1', title: 'Shared.Pack.1080p', protocol: 'usenet', rejected: false, rejections: [] }
        ];
        h.setOnSearch(async () => jsonResponse(sharedRelease));

        const p1 = await h.call('grab_release', { service: 'radarr', id: '1', guid: 'shared-pack-guid', indexer_id: 3 });
        const p2 = await h.call('grab_release', { service: 'radarr', id: '2', guid: 'shared-pack-guid', indexer_id: 3 });
        h.searchLog.length = 0;

        // First search for movie 1 returns first, then movie 2 overwrites Radarr's cache with movie 2!
        const g1 = gate();
        const g2 = gate();
        let m1Calls = 0;
        let m2Calls = 0;
        h.setOnSearch(async movieId => {
            if (movieId === '1' && ++m1Calls === 1) await g1.opened;
            if (movieId === '2' && ++m2Calls === 1) await g2.opened;
            return jsonResponse(sharedRelease);
        });

        const run1 = h.call('grab_release', { service: 'radarr', id: '1', guid: 'shared-pack-guid', indexer_id: 3, confirm: p1.structuredContent.confirm_token });
        const run2 = h.call('grab_release', { service: 'radarr', id: '2', guid: 'shared-pack-guid', indexer_id: 3, confirm: p2.structuredContent.confirm_token });
        await vi.waitFor(() => expect(h.searchLog).toEqual(['1', '2']));

        // Movie 1 finishes its initial search first, then Movie 2 finishes and overwrites arrCache with '2'.
        g1.open();
        await flush();
        g2.open();

        const [r1, r2] = await Promise.all([run1, run2]);
        expect(r1.structuredContent.applied).toBe(true);
        expect(r2.structuredContent.applied).toBe(true);

        // Both grabs MUST have landed against their OWN movie's mapping in Radarr's cache!
        expect(h.grabbedMappings).toEqual([
            { guid: 'shared-pack-guid', indexerId: 3, cachedForMovie: '1' },
            { guid: 'shared-pack-guid', indexerId: 3, cachedForMovie: '2' }
        ]);
        // Each grab re-searched exclusively before its POST.
        expect(m1Calls).toBe(2);
        expect(m2Calls).toBe(2);
    });

    it('detects cache overwrite from a concurrent get_releases even when that search arrives back first, and also on a failed concurrent search', async () => {
        const h = radarrGrabHarness();
        const sharedRelease = [
            { guid: 'shared-guid', indexerId: 3, indexer: 'Indexer 1', title: 'Shared.1080p', protocol: 'usenet', rejected: false, rejections: [] }
        ];
        h.setOnSearch(async () => jsonResponse(sharedRelease));

        // Case A: get_releases for movie 2 starts after movie 1's confirm search starts,
        // and arrives back BEFORE movie 1's response (reverse arrival order!).
        const p1 = await h.call('grab_release', { service: 'radarr', id: '1', guid: 'shared-guid', indexer_id: 3 });
        h.searchLog.length = 0;

        const m1Gate = gate();
        const m2Gate = gate();
        let m1Calls = 0;
        h.setOnSearch(async movieId => {
            if (movieId === '1' && ++m1Calls === 1) {
                await m1Gate.opened;
                // Simulate server-side race: movie 2 actually wrote Radarr's cache AFTER movie 1 on the server,
                // even though movie 2's HTTP response reached arr-mcp first.
                const res = jsonResponse(sharedRelease);
                return res;
            }
            if (movieId === '2') await m2Gate.opened;
            return jsonResponse(sharedRelease);
        });

        const grabRun = h.call('grab_release', { service: 'radarr', id: '1', guid: 'shared-guid', indexer_id: 3, confirm: p1.structuredContent.confirm_token });
        await vi.waitFor(() => expect(h.searchLog).toEqual(['1']));

        const readRun = h.call('get_releases', { service: 'radarr', id: '2' });
        await vi.waitFor(() => expect(h.searchLog).toEqual(['1', '2']));

        // Movie 2 returns BEFORE movie 1!
        m2Gate.open();
        await readRun;
        m1Gate.open();

        const doneA = await grabRun;
        expect(doneA.structuredContent.applied).toBe(true);
        // Must have re-searched movie 1 exclusively despite movie 1 returning last!
        expect(m1Calls).toBe(2);
        expect(h.grabbedMappings[0]).toEqual({ guid: 'shared-guid', indexerId: 3, cachedForMovie: '1' });

        // Case B: a concurrent different-scope search fails after starting (unknown cache impact) -> forces exclusive re-search!
        const p1b = await h.call('grab_release', { service: 'radarr', id: '1', guid: 'shared-guid', indexer_id: 3 });
        h.searchLog.length = 0;
        const m1GateB = gate();
        let m1CallsB = 0;
        h.setOnSearch(async movieId => {
            if (movieId === '1' && ++m1CallsB === 1) await m1GateB.opened;
            if (movieId === '2') return jsonResponse({ message: 'indexer blew up' }, 500);
            return jsonResponse(sharedRelease);
        });

        const grabRunB = h.call('grab_release', { service: 'radarr', id: '1', guid: 'shared-guid', indexer_id: 3, confirm: p1b.structuredContent.confirm_token });
        await vi.waitFor(() => expect(h.searchLog).toEqual(['1']));

        await expect(h.call('get_releases', { service: 'radarr', id: '2' })).rejects.toThrow();
        m1GateB.open();

        const doneB = await grabRunB;
        expect(doneB.structuredContent.applied).toBe(true);
        expect(m1CallsB).toBe(2);
    });

    it('cancelling a grab_release confirm during its slow search leaves the token unspent and posts nothing', async () => {
        const h = radarrGrabHarness();
        const p1 = await h.call('grab_release', { service: 'radarr', id: '1', guid: 'guid-movie-1', indexer_id: 3 });

        const searchGate = gate();
        let firstConfirmSearch = true;
        h.setOnSearch(async movieId => {
            if (firstConfirmSearch) {
                firstConfirmSearch = false;
                await searchGate.opened;
            }
            return jsonResponse([
                { guid: `guid-movie-${movieId}`, indexerId: 3, indexer: 'Indexer 1', title: `Movie.${movieId}.1080p`, protocol: 'usenet', rejected: false, rejections: [] }
            ]);
        });

        const abort = new AbortController();
        const cancelled = h.call(
            'grab_release',
            { service: 'radarr', id: '1', guid: 'guid-movie-1', indexer_id: 3, confirm: p1.structuredContent.confirm_token },
            abort.signal
        );
        await flush();
        abort.abort();
        searchGate.open();

        await expect(cancelled).rejects.toThrow(/Not applied: the request was cancelled while searching for releases/);
        expect(h.grabbedMappings).toHaveLength(0);

        // Token is still unspent and succeeds on retry.
        const retry = await h.call('grab_release', { service: 'radarr', id: '1', guid: 'guid-movie-1', indexer_id: 3, confirm: p1.structuredContent.confirm_token });
        expect(retry.structuredContent.applied).toBe(true);
        expect(h.grabbedMappings).toHaveLength(1);
    });

    it('keeps concurrent magnet grabs serialized in the client lane so duplicate checks do not race (qBittorrent and Deluge)', async () => {
        const hash = '0123456789abcdef0123456789abcdef01234567';
        const magnet = `magnet:?xt=urn:btih:${hash}&dn=Example`;

        // qBittorrent: first add blocks between torrents/info (duplicate check) and torrents/add!
        let qbHasTorrent = false;
        let qbAdds = 0;
        const qbAddGate = gate();
        const qbFetch = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            if (url.pathname === '/api/v2/auth/login') {
                return new Response('Ok.', { status: 200, headers: { 'set-cookie': 'SID=abc; Path=/' } });
            }
            if (url.pathname === '/api/v2/torrents/info') {
                return jsonResponse(qbHasTorrent ? [{ hash, name: 'Example' }] : []);
            }
            if (url.pathname === '/api/v2/torrents/add' && init?.method === 'POST') {
                qbAdds += 1;
                if (qbAdds === 1) await qbAddGate.opened;
                qbHasTorrent = true;
                return new Response('Ok.', { status: 200 });
            }
            return new Response('not found', { status: 404 });
        }) as unknown as typeof fetch;

        const qbConfig = {
            url: 'http://192.0.2.10:8080',
            username: 'u',
            password: 'p',
            timeout_ms: 10_000,
            permissions: { safe_write: true, destructive: false }
        } as unknown as AnyServiceConfig;
        const qb = new QbittorrentAdapter(qbConfig as never, qbFetch);
        const { server: qbServer, call: qbCall } = fakeServer();
        registerGrabRelease(qbServer, writeContext({ qbittorrent: qbConfig }), [qb]);

        const qbP1 = await qbCall('grab_release', { service: 'qbittorrent', magnet });
        const qbP2 = await qbCall('grab_release', { service: 'qbittorrent', magnet });
        const qbR1 = qbCall('grab_release', { service: 'qbittorrent', magnet, confirm: qbP1.structuredContent.confirm_token });
        const qbR2 = qbCall('grab_release', { service: 'qbittorrent', magnet, confirm: qbP2.structuredContent.confirm_token });

        // Second confirm must wait in the lane while first add is in flight.
        await vi.waitFor(() => expect(qbAdds).toBe(1));
        await flush();
        expect(qbAdds).toBe(1);

        qbAddGate.open();
        const [qbDone1, qbDone2] = await Promise.all([qbR1, qbR2]);
        expect(qbDone1.structuredContent.applied).toBe(true);
        expect(qbDone2.structuredContent.applied).toBe(false);
        expect(qbDone2.structuredContent.noop).toBe(true);

        // Deluge: same serialization guarantee for duplicate check before core.add_torrent_magnet.
        let delugeHasTorrent = false;
        let delugeAdds = 0;
        const delugeGate = gate();
        const delugeFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
            const body = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string };
            if (body.method === 'auth.login') {
                return new Response(JSON.stringify({ id: body.id, result: true, error: null }), {
                    headers: { 'content-type': 'application/json', 'set-cookie': '_session_id=xyz; Path=/' }
                });
            }
            if (body.method === 'web.connected') return jsonResponse({ id: body.id, result: true, error: null });
            if (body.method === 'core.get_torrent_status') {
                return jsonResponse({ id: body.id, result: delugeHasTorrent ? { name: 'Example' } : {}, error: null });
            }
            if (body.method === 'core.add_torrent_magnet') {
                delugeAdds += 1;
                if (delugeAdds === 1) await delugeGate.opened;
                delugeHasTorrent = true;
                return jsonResponse({ id: body.id, result: hash, error: null });
            }
            return jsonResponse({ id: body.id, result: null, error: null });
        }) as unknown as typeof fetch;

        const delugeConfig = {
            url: 'http://192.0.2.10:8112',
            password: 'p',
            timeout_ms: 10_000,
            permissions: { safe_write: true, destructive: false }
        } as unknown as AnyServiceConfig;
        const deluge = new DelugeAdapter(delugeConfig as never, delugeFetch);
        const { server: dServer, call: dCall } = fakeServer();
        registerGrabRelease(dServer, writeContext({ deluge: delugeConfig }), [deluge]);

        const dP1 = await dCall('grab_release', { service: 'deluge', magnet });
        const dP2 = await dCall('grab_release', { service: 'deluge', magnet });
        const dR1 = dCall('grab_release', { service: 'deluge', magnet, confirm: dP1.structuredContent.confirm_token });
        const dR2 = dCall('grab_release', { service: 'deluge', magnet, confirm: dP2.structuredContent.confirm_token });

        await vi.waitFor(() => expect(delugeAdds).toBe(1));
        await flush();
        expect(delugeAdds).toBe(1);

        delugeGate.open();
        const [dDone1, dDone2] = await Promise.all([dR1, dR2]);
        expect(dDone1.structuredContent.applied).toBe(true);
        expect(dDone2.structuredContent.applied).toBe(false);
        expect(dDone2.structuredContent.noop).toBe(true);
        // Deluge's second confirm saw the torrent in core.get_torrents_status and never called core.add_torrent_magnet a second time.
        expect(delugeAdds).toBe(1);
    });
});

describe('#32: fix_metadata read-back releases media-server write lane while blocking overlapping repairs of the same item', () => {
    afterEach(() => vi.useRealTimers());

    function plexHarness() {
        const readBackGate = gate();
        let repairCount10 = 0;
        let repairCount20 = 0;
        let item10Fixed = false;
        let item20Fixed = false;
        let watchedMarked = 0;

        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const method = init?.method ?? 'GET';

            if (url.pathname === '/library/metadata/10/allLeaves') {
                if (repairCount10 > 0 && !item10Fixed) await readBackGate.opened;
                return jsonResponse({
                    MediaContainer: {
                        Metadata: [
                            {
                                type: 'episode',
                                ratingKey: '101',
                                parentIndex: 1,
                                index: item10Fixed ? 2 : 1,
                                title: item10Fixed ? 'Episode Two' : 'Wrong Title',
                                Media: [{ Part: [{ file: '/media/Show 1/Season 01/Show 1 - S01E02 - Episode Two.mkv' }] }]
                            }
                        ]
                    }
                });
            }
            if (url.pathname === '/library/metadata/20/allLeaves') {
                return jsonResponse({
                    MediaContainer: {
                        Metadata: [
                            {
                                type: 'episode',
                                ratingKey: '201',
                                parentIndex: 1,
                                index: item20Fixed ? 3 : 1,
                                title: item20Fixed ? 'Episode Three' : 'Wrong Title',
                                Media: [{ Part: [{ file: '/media/Show 2/Season 01/Show 2 - S01E03 - Episode Three.mkv' }] }]
                            }
                        ]
                    }
                });
            }
            if (url.pathname === '/library/metadata/10/refresh' && method === 'PUT') {
                repairCount10 += 1;
                return new Response('', { status: 200 });
            }
            if (url.pathname === '/library/metadata/20/refresh' && method === 'PUT') {
                repairCount20 += 1;
                item20Fixed = true;
                return new Response('', { status: 200 });
            }
            if (url.pathname === '/:/scrobble') {
                watchedMarked += 1;
                return new Response('', { status: 200 });
            }
            return jsonResponse({ message: `unmocked ${method} ${url.pathname}` }, 404);
        }) as unknown as typeof fetch;

        const plexConfig = {
            url: 'http://192.0.2.10:32400',
            token: 't',
            timeout_ms: 10_000,
            allow_metadata_repair: true,
            permissions: { safe_write: true, destructive: true }
        } as unknown as AnyServiceConfig;
        const plex = new PlexAdapter(plexConfig as never, impl);
        const mergedItems = [
            { kind: 'series', title: 'Show 1', ids: {}, media_servers: { plex: { itemId: '10' } }, playback: { service: 'plex', itemId: '10' } },
            { kind: 'series', title: 'Show 2', ids: {}, media_servers: { plex: { itemId: '20' } }, playback: { service: 'plex', itemId: '20' } }
        ];
        const loader = {
            load: async () => ({
                index: {
                    all: () => mergedItems,
                    search: (q: string) => mergedItems.filter(m => m.title.toLowerCase().includes(q.toLowerCase())),
                    searchRanked: (q: string) =>
                        mergedItems
                            .filter(m => m.title.toLowerCase().includes(q.toLowerCase()))
                            .map(item => ({ item, score: 1 }))
                },
                degraded: []
            }),
            invalidate: vi.fn()
        } as unknown as LibraryLoader;

        const ctx: WriteContext = {
            permissions: permissionSourceFrom(instancesOf({ plex: plexConfig })),
            confirm: new ConfirmTokens(),
            audit: WriteAudit.ephemeral(),
            library: loader
        };
        const identity = { resolve: async () => ({ id: '1', name: 'user1' }) } as unknown as IdentityResolver;
        const servers = { primary: { adapter: plex, identity } };
        const { server, call } = fakeServer();
        const timing: RepairTiming = { pollMs: 5_000, waitMs: 30_000, sleep: ms => new Promise(r => setTimeout(r, ms)) };
        registerFixMetadata(server, ctx, servers, loader, timing);

        return {
            call,
            readBackGate,
            setItem10Fixed: (v: boolean) => {
                item10Fixed = v;
            },
            getRepairCount10: () => repairCount10,
            getRepairCount20: () => repairCount20,
            getWatchedMarked: () => watchedMarked
        };
    }

    it('releases the Plex lane during read-back past 30s while refusing overlapping repairs of the same item by id or query', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const h = plexHarness();

        // Preview two tokens for Show 1 (item 10) and one for Show 2 (item 20) BEFORE repair starts.
        const p10A = await h.call('fix_metadata', { id: 'plex:10' });
        const p10B = await h.call('fix_metadata', { id: 'plex:10' });
        const p20 = await h.call('fix_metadata', { id: 'plex:20' });

        // Start Show 1 repair: PUT /refresh runs in the lane, then read-back blocks on readBackGate in afterWrite.
        const run10 = h.call('fix_metadata', { id: 'plex:10', confirm: p10A.structuredContent.confirm_token });
        await vi.waitFor(() => expect(h.getRepairCount10()).toBe(1));

        // Past 30s, a repair on a DIFFERENT item (Show 2) enters the lane and succeeds immediately!
        await vi.advanceTimersByTimeAsync(31_000);
        const run20 = h.call('fix_metadata', { id: 'plex:20', confirm: p20.structuredContent.confirm_token });
        await vi.advanceTimersByTimeAsync(6_000);
        const done20 = await run20;
        expect(done20.structuredContent.applied).toBe(true);
        expect(done20.structuredContent.result).toMatchObject({ verified: true });
        expect(h.getRepairCount20()).toBe(1);

        // A second confirm on Show 1 (by id) is REFUSED without spending token B or sending a second refresh!
        await expect(
            h.call('fix_metadata', { id: 'plex:10', confirm: p10B.structuredContent.confirm_token })
        ).rejects.toThrow(/still settling a fix_metadata repair/);
        expect(h.getRepairCount10()).toBe(1);

        // Fresh previews on Show 1 by id AND by query are also refused while read-back is settling.
        await expect(h.call('fix_metadata', { id: 'plex:10' })).rejects.toThrow(/still settling a fix_metadata repair/);
        await expect(h.call('fix_metadata', { query: 'Show 1' })).rejects.toThrow(/still settling a fix_metadata repair/);

        // Let Show 1's read-back finish: improvement holds across two reads, guard clears.
        h.setItem10Fixed(true);
        h.readBackGate.open();
        await vi.advanceTimersByTimeAsync(6_000);
        const done10 = await run10;
        expect(done10.structuredContent.applied).toBe(true);
        expect(done10.structuredContent.result).toMatchObject({ verified: true });

        // Now Show 1 is no longer guarded and a subsequent preview sees nothing left to repair (no-op).
        const after10 = await h.call('fix_metadata', { id: 'plex:10' });
        expect(after10.structuredContent.noop).toBe(true);
    });

    it('guards Emby and Jellyfin read-back the same way while allowing independent servers to repair concurrently', async () => {
        const jfId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
        const embyGate = gate();
        const jfGate = gate();
        let embyRefreshes = 0;
        let jfRefreshes = 0;
        let embyFixed = false;
        let jfFixed = false;

        const embyFetch = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const method = init?.method ?? 'GET';
            if (url.pathname === '/Shows/10/Episodes') {
                if (embyRefreshes > 0 && !embyFixed) await embyGate.opened;
                return jsonResponse({
                    Items: [
                        {
                            Id: 'e1',
                            Name: embyFixed ? 'Episode Two' : 'Wrong Title',
                            ParentIndexNumber: 1,
                            IndexNumber: embyFixed ? 2 : 1,
                            Path: '/media/Show 1/Season 01/Show 1 - S01E02 - Episode Two.mkv',
                            LockData: false,
                            LockedFields: []
                        }
                    ]
                });
            }
            if (url.pathname === '/Items/10/Refresh' && method === 'POST') {
                embyRefreshes += 1;
                return new Response(null, { status: 204 });
            }
            return jsonResponse({ message: `unmocked ${method} ${url.pathname}` }, 404);
        }) as unknown as typeof fetch;

        const jfFetch = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const method = init?.method ?? 'GET';
            if (url.pathname === `/Shows/${jfId}/Episodes`) {
                if (jfRefreshes > 0 && !jfFixed) await jfGate.opened;
                return jsonResponse({
                    Items: [
                        {
                            Id: 'e1',
                            Name: jfFixed ? 'Episode Two' : 'Wrong Title',
                            ParentIndexNumber: 1,
                            IndexNumber: jfFixed ? 2 : 1,
                            Path: '/media/Show 1/Season 01/Show 1 - S01E02 - Episode Two.mkv',
                            LockData: false,
                            LockedFields: []
                        }
                    ]
                });
            }
            if (url.pathname === `/Items/${jfId}/Refresh` && method === 'POST') {
                jfRefreshes += 1;
                return new Response(null, { status: 204 });
            }
            return jsonResponse({ message: `unmocked ${method} ${url.pathname}` }, 404);
        }) as unknown as typeof fetch;

        const embyCfg = { ...fullPerms(8097), allow_other_users: false } as unknown as AnyServiceConfig;
        const jfCfg = { ...fullPerms(8096), allow_other_users: false } as unknown as AnyServiceConfig;
        const emby = new EmbyAdapter(embyCfg as never, embyFetch);
        const jf = new JellyfinAdapter(jfCfg as never, jfFetch);
        const merged = [
            {
                kind: 'series',
                title: 'Show 1',
                ids: {},
                media_servers: { emby: { itemId: '10' }, jellyfin: { itemId: jfId } },
                playback: { service: 'emby', itemId: '10' }
            }
        ];
        const loader = {
            load: async () => ({ index: { all: () => merged, search: () => merged }, degraded: [] }),
            invalidate: vi.fn()
        } as unknown as LibraryLoader;
        const ctx: WriteContext = {
            permissions: permissionSourceFrom(instancesOf({ emby: embyCfg, jellyfin: jfCfg })),
            confirm: new ConfirmTokens(),
            audit: WriteAudit.ephemeral(),
            library: loader
        };
        const identity = { resolve: async () => ({ id: 'u1', name: 'user1' }) } as unknown as IdentityResolver;
        const servers = { primary: { adapter: emby, identity }, secondary: { adapter: jf, identity } };
        const { server, call } = fakeServer();
        const instant: RepairTiming = { pollMs: 0, waitMs: 0, sleep: async () => {} };
        registerFixMetadata(server, ctx, servers, loader, instant);

        const pEmby = await call('fix_metadata', { id: 'emby:10' });
        const pJf = await call('fix_metadata', { id: `jellyfin:${jfId}` });

        // Start Emby repair: pauses in read-back.
        const runEmby = call('fix_metadata', { id: 'emby:10', confirm: pEmby.structuredContent.confirm_token });
        await vi.waitFor(() => expect(embyRefreshes).toBe(1));

        // Overlapping Emby repair for item 10 is refused.
        await expect(call('fix_metadata', { id: 'emby:10' })).rejects.toThrow(/still settling a fix_metadata repair/);

        // Jellyfin repair proceeds concurrently without being blocked by Emby!
        const runJf = call('fix_metadata', { id: `jellyfin:${jfId}`, confirm: pJf.structuredContent.confirm_token });
        await vi.waitFor(() => expect(jfRefreshes).toBe(1));
        await expect(call('fix_metadata', { id: `jellyfin:${jfId.toUpperCase()}` })).rejects.toThrow(/still settling a fix_metadata repair/);

        embyFixed = true;
        jfFixed = true;
        embyGate.open();
        jfGate.open();

        const [doneEmby, doneJf] = await Promise.all([runEmby, runJf]);
        expect(doneEmby.structuredContent.applied).toBe(true);
        expect(doneJf.structuredContent.applied).toBe(true);

        // Both guards cleared cleanly.
        expect((await call('fix_metadata', { id: 'emby:10' })).structuredContent.noop).toBe(true);
        expect((await call('fix_metadata', { id: `jellyfin:${jfId}` })).structuredContent.noop).toBe(true);
    });
});

describe('#30 and #32: reload survival, ambiguous failures, remaining write guards, and lock fairness', () => {
    afterEach(() => vi.useRealTimers());

    it('preserves Sonarr RenameFiles guard across adapter reload, blocks set_monitoring, import_download, and cross-series rotated remap, and clears on orphaned status', async () => {
        const renameGate = gate();
        let commandStatus = 'queued';
        let commandPollFail = false;
        let activeApiKey = 'key-v1';
        let manualImportPosts = 0;

        const series5Files = [
            {
                path: '/media/Show 1/Season 01/Show 1 - S01E01.mkv',
                relativePath: 'Season 01/Show 1 - S01E01.mkv',
                episodeFileId: 11,
                series: { id: 5, title: 'Show 1' },
                seasonNumber: 1,
                episodes: [{ id: 101 }],
                quality: { quality: { id: 7, name: 'Bluray-1080p' } },
                languages: [{ id: 1, name: 'English' }],
                rejections: []
            }
        ];
        const series9Files = [
            {
                path: '/media/Show 9/Season 01/Show 9 - S01E01.mkv',
                relativePath: 'Season 01/Show 9 - S01E01.mkv',
                episodeFileId: 91,
                series: { id: 9, title: 'Show 9' },
                seasonNumber: 1,
                episodes: [{ id: 901 }],
                quality: { quality: { id: 7, name: 'Bluray-1080p' } },
                languages: [{ id: 1, name: 'English' }],
                rejections: []
            },
            {
                path: '/media/Show 9/Season 01/Show 9 - S01E02.mkv',
                relativePath: 'Season 01/Show 9 - S01E02.mkv',
                episodeFileId: 92,
                series: { id: 9, title: 'Show 9' },
                seasonNumber: 1,
                episodes: [{ id: 902 }],
                quality: { quality: { id: 7, name: 'Bluray-1080p' } },
                languages: [{ id: 1, name: 'English' }],
                rejections: []
            }
        ];
        const series5Episodes = [
            { id: 101, seasonNumber: 1, episodeNumber: 1, episodeFileId: 11, monitored: true },
            { id: 102, seasonNumber: 1, episodeNumber: 2, episodeFileId: 0, monitored: true }
        ];
        const series9Episodes = [
            { id: 901, seasonNumber: 1, episodeNumber: 1, episodeFileId: 91, monitored: true },
            { id: 902, seasonNumber: 1, episodeNumber: 2, episodeFileId: 92, monitored: true }
        ];

        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const method = init?.method ?? 'GET';
            const headers = new Headers(init?.headers);
            if (headers.get('X-Api-Key') !== activeApiKey) {
                return jsonResponse({ message: 'unauthorized' }, 401);
            }
            const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;

            if (url.pathname === '/api/v3/series/5' && method === 'GET') {
                return jsonResponse({ id: 5, title: 'Show 1', year: 2020, seriesType: 'standard', monitored: true, qualityProfileId: 1, path: '/media/Show 1', tags: [], seasons: [{ seasonNumber: 1, monitored: true }] });
            }
            if (url.pathname === '/api/v3/series/9' && method === 'GET') {
                return jsonResponse({ id: 9, title: 'Show 9', year: 2021, seriesType: 'standard', monitored: true, qualityProfileId: 1, path: '/media/Show 9', tags: [], seasons: [{ seasonNumber: 1, monitored: true }] });
            }
            if (url.pathname === '/api/v3/episode' && url.searchParams.get('seriesId') === '5') return jsonResponse(series5Episodes);
            if (url.pathname === '/api/v3/episode' && url.searchParams.get('seriesId') === '9') return jsonResponse(series9Episodes);
            if (url.pathname === '/api/v3/manualimport' && url.searchParams.get('seriesId') === '5') return jsonResponse(series5Files);
            if (url.pathname === '/api/v3/manualimport' && url.searchParams.get('seriesId') === '9') return jsonResponse(series9Files);
            if (url.pathname === '/api/v3/manualimport' && url.searchParams.get('downloadId') === 'dl-5') {
                return jsonResponse([
                    {
                        path: '/media/downloads/Show.1.S01E02.mkv',
                        relativePath: 'Show.1.S01E02.mkv',
                        series: { id: 5, title: 'Show 1' },
                        seasonNumber: 1,
                        episodes: [{ id: 102, seasonNumber: 1, episodeNumber: 2 }],
                        quality: { quality: { id: 7, name: 'Bluray-1080p' } },
                        languages: [{ id: 1, name: 'English' }],
                        rejections: []
                    }
                ]);
            }
            if (url.pathname === '/api/v3/rename' && url.searchParams.get('seriesId') === '5') {
                return jsonResponse([{ episodeFileId: 11, existingPath: 'Season 01/Show 1 - S01E01.mkv', newPath: 'Season 01/Show 1 - S01E02.mkv' }]);
            }
            if (url.pathname === '/api/v3/command' && method === 'POST') {
                if (body?.name === 'ManualImport') {
                    manualImportPosts += 1;
                    series5Episodes[0]!.episodeFileId = 0;
                    series5Episodes[1]!.episodeFileId = 11;
                    return jsonResponse({ id: 10, name: 'ManualImport', status: 'queued' });
                }
                if (body?.name === 'RenameFiles') {
                    return jsonResponse({ id: 41, name: 'RenameFiles', status: 'queued' });
                }
            }
            if (url.pathname === '/api/v3/command/10') return jsonResponse({ id: 10, name: 'ManualImport', status: 'completed' });
            if (url.pathname === '/api/v3/command/41') {
                if (commandPollFail) return jsonResponse({ message: 'poll boom' }, 500);
                await renameGate.opened;
                return jsonResponse({ id: 41, name: 'RenameFiles', status: commandStatus, message: '1 selected episode files renamed' });
            }
            if (url.pathname === '/api/v3/command' && method === 'GET') {
                return jsonResponse([{ id: 41, name: 'RenameFiles', commandName: 'RenameFiles', status: commandStatus, queued: new Date().toISOString() }]);
            }
            return jsonResponse({ message: `unmocked ${method} ${url.pathname}` }, 404);
        }) as unknown as typeof fetch;

        // Shared ConfirmTokens survives Runtime.reload() while adapters are rebuilt.
        const confirm = new ConfirmTokens();
        const cfgV1: KeyedServiceConfig = { url: 'http://192.0.2.21:8989', api_key: 'key-v1', timeout_ms: 10_000, permissions: { safe_write: true, destructive: true } };
        const sonarrV1 = new SonarrAdapter(cfgV1, impl);
        const makeCtx = (cfg: KeyedServiceConfig): WriteContext => ({
            permissions: permissionSourceFrom(instancesOf({ sonarr: cfg })),
            confirm,
            audit: WriteAudit.ephemeral(),
            library: { invalidate: vi.fn(), load: async () => ({ index: { search: () => [], all: () => [] }, degraded: [] }) } as unknown as LibraryLoader
        });

        const s1 = fakeServer();
        const ctx1 = makeCtx(cfgV1);
        registerImportDownload(s1.server, ctx1, [sonarrV1]);
        registerSetMonitoring(s1.server, ctx1, [sonarrV1], ctx1.library);

        // Verify RenameFiles appears in readArrCommands (get_stack_health commands).
        const commands = await sonarrV1.listCommands();
        expect(commands.some(c => c.name === 'RenameFiles')).toBe(true);

        const remapArgs = { service: 'sonarr', action: 'remap', id: '5', reassignments: [{ path: 'Season 01/Show 1 - S01E01.mkv', season: 1, episode: 2 }] };
        const preview = await s1.call('import_download', remapArgs);
        const remapRun = s1.call('import_download', { ...remapArgs, confirm: preview.structuredContent.confirm_token });
        await vi.waitFor(() => expect(manualImportPosts).toBe(1));

        // Simulate Runtime.reload() with a rotated API key and a brand-new SonarrAdapter for the same URL!
        activeApiKey = 'key-v2';
        const cfgV2: KeyedServiceConfig = { ...cfgV1, api_key: 'key-v2' };
        const sonarrV2 = new SonarrAdapter(cfgV2, impl);
        const s2 = fakeServer();
        const ctx2 = makeCtx(cfgV2);
        registerImportDownload(s2.server, ctx2, [sonarrV2]);
        registerSetMonitoring(s2.server, ctx2, [sonarrV2], ctx2.library);

        // After reload, conflicting writes on series 5 (set_monitoring and import_download import) are STILL blocked!
        await expect(s2.call('set_monitoring', { service: 'sonarr', id: '5', monitored: false })).rejects.toThrow(/RenameFiles command \(command 41\)/);
        await expect(s2.call('import_download', { service: 'sonarr', action: 'import', download_id: 'dl-5' })).rejects.toThrow(/RenameFiles command \(command 41\)/);

        // A rotated remap on a DIFFERENT series (series 9) is refused in plan before ManualImport can half-apply!
        const beforeRotated = manualImportPosts;
        await expect(
            s2.call('import_download', {
                service: 'sonarr',
                action: 'remap',
                id: '9',
                reassignments: [
                    { path: 'Season 01/Show 9 - S01E01.mkv', season: 1, episode: 2 },
                    { path: 'Season 01/Show 9 - S01E02.mkv', season: 1, episode: 1 }
                ]
            })
        ).rejects.toThrow(/RenameFiles command \(command 41\)/);
        expect(manualImportPosts).toBe(beforeRotated);

        // Force poll failure on the v1 adapter so the guard transitions to `unsettled`.
        commandPollFail = true;
        renameGate.open();
        await expect(remapRun).rejects.toThrow();

        // Now live probe runs via the reloaded v2 adapter (using key-v2!).
        // While orphaned was previously treated as active forever, it must now clear the unsettled guard!
        commandPollFail = false;
        commandStatus = 'orphaned';
        const allowed = await s2.call('set_monitoring', { service: 'sonarr', id: '5', monitored: false });
        expect(allowed.structuredContent.confirm_token).toBeDefined();
    });

    it('blocks Lidarr album set_monitoring and bulk artist update_media while RetagFiles is pending, and guards ambiguous POST failures', async () => {
        const retagGate = gate();
        let retagPostMode: 'ok' | 'drop' = 'ok';
        let commandList: Record<string, unknown>[] = [];
        let retagPosts = 0;

        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const method = init?.method ?? 'GET';
            if (url.pathname === '/api/v1/artist/101') return jsonResponse({ id: 101, artistName: 'Artist One', monitored: true, monitorNewItems: 'all' });
            if (url.pathname === '/api/v1/artist/102') return jsonResponse({ id: 102, artistName: 'Artist Two', monitored: true, monitorNewItems: 'all', qualityProfileId: 1, metadataProfileId: 1, path: '/media/Artist Two', tags: [] });
            if (url.pathname === '/api/v1/artist') {
                return jsonResponse([
                    { id: 101, artistName: 'Artist One', monitored: true, monitorNewItems: 'all' },
                    { id: 102, artistName: 'Artist Two', monitored: true, monitorNewItems: 'all' }
                ]);
            }
            if (url.pathname === '/api/v1/album/501') {
                return jsonResponse({ id: 501, artistId: 101, title: 'Album One', monitored: true, artist: { id: 101, artistName: 'Artist One' } });
            }
            if (url.pathname === '/api/v1/retag') return jsonResponse(RETAG_FIXTURE);
            if (url.pathname === '/api/v1/config/metadataprovider') return jsonResponse(LIDARR_SETTINGS);
            if (url.pathname === '/api/v1/command' && method === 'POST') {
                retagPosts += 1;
                if (retagPostMode === 'drop') {
                    throw new TypeError('fetch failed');
                }
                return jsonResponse({ id: 88, name: 'RetagFiles', status: 'queued' });
            }
            if (url.pathname === '/api/v1/command/88') {
                await retagGate.opened;
                return jsonResponse({ id: 88, name: 'RetagFiles', status: 'completed' });
            }
            if (url.pathname === '/api/v1/command' && method === 'GET') {
                return jsonResponse(commandList);
            }
            if (url.pathname.startsWith('/api/v1/command/') && method === 'GET') {
                const id = Number(url.pathname.slice('/api/v1/command/'.length));
                const match = (commandList as { id?: number }[]).find(c => c.id === id);
                if (match !== undefined) return jsonResponse(match);
            }
            return jsonResponse({ message: `unmocked ${method} ${url.pathname}` }, 404);
        }) as unknown as typeof fetch;

        const cfg = fullPerms(8687);
        const lidarr = new LidarrAdapter(cfg, impl);
        const ctx = writeContext({ lidarr: cfg });
        const { server, call } = fakeServer();
        registerFixMetadata(server, ctx, {}, ctx.library, undefined, undefined, [lidarr]);
        registerSetMonitoring(server, ctx, [lidarr], ctx.library);
        registerUpdateMedia(server, ctx, [lidarr]);

        const preview = await call('fix_metadata', { id: 'lidarr:101' });
        const retagRun = call('fix_metadata', { id: 'lidarr:101', confirm: preview.structuredContent.confirm_token });
        await vi.waitFor(() => expect(retagPosts).toBe(1));

        // Album set_monitoring on album 501 (belongs to artist 101) is refused!
        await expect(call('set_monitoring', { service: 'lidarr', level: 'album', id: '501', monitored: false })).rejects.toThrow(/RetagFiles command \(command 88\)/);
        // Bulk artist policy update_media touching artist 101 is refused!
        await expect(call('update_media', { service: 'lidarr', monitored: false })).rejects.toThrow(/RetagFiles command \(command 88\)/);
        // Single-artist update_media targeting artist 102 succeeds!
        const artist102Preview = await call('update_media', { service: 'lidarr', id: '102', monitored: false });
        expect(artist102Preview.structuredContent.confirm_token).toBeDefined();

        retagGate.open();
        await retagRun;

        // Now test ambiguous POST drop (network error with no HTTP status):
        // registers an ambiguous_post RetagFiles guard that probes /command and holds grace.
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
        retagPostMode = 'drop';
        commandList = [{ id: 89, name: 'RetagFiles', status: 'started', body: { artistId: 101 } }];
        const pDrop = await call('fix_metadata', { id: 'lidarr:101' });
        await expect(call('fix_metadata', { id: 'lidarr:101', confirm: pDrop.structuredContent.confirm_token })).rejects.toThrow();

        // While /command reports RetagFiles started for artist 101, conflicting writes are refused.
        await expect(call('set_monitoring', { service: 'lidarr', level: 'album', id: '501', monitored: false })).rejects.toThrow(/RetagFiles command/);

        // Even once command 89 completes, the guard stays up until the ambiguous-POST grace window passes.
        commandList = [{ id: 89, name: 'RetagFiles', status: 'completed', body: { artistId: 101 } }];
        await expect(call('set_monitoring', { service: 'lidarr', level: 'album', id: '501', monitored: false })).rejects.toThrow(/could not confirm/);
        await vi.advanceTimersByTimeAsync(AMBIGUOUS_POST_GRACE_MS + 1_000);
        const afterClear = await call('set_monitoring', { service: 'lidarr', level: 'album', id: '501', monitored: false });
        expect(afterClear.structuredContent.confirm_token).toBeDefined();
    });

    it('refuses grab_release unspent after an ambiguous search timeout on another item even if that timed-out search writes the cache late, then allows after window expires', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
        const arrCache = new Map<string, string>();
        const grabbedMappings: { guid: string; indexerId: number; cachedForMovie: string | undefined }[] = [];
        const sharedRelease = [
            { guid: 'timeout-shared-guid', indexerId: 3, indexer: 'Indexer 1', title: 'Shared.1080p', protocol: 'usenet', rejected: false, rejections: [] }
        ];
        let failMovie2Ambiguously = false;
        let movie1Searches = 0;

        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const method = init?.method ?? 'GET';
            const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
            if (url.pathname === '/api/v3/release' && method === 'GET') {
                const movieId = url.searchParams.get('movieId') ?? '';
                if (movieId === '1') movie1Searches += 1;
                if (movieId === '2' && failMovie2Ambiguously) {
                    // Simulate server still executing Search 2 long after client timeout
                    // and writing movieId=2 into Radarr's cache past the old 120s window.
                    setTimeout(() => arrCache.set('3:timeout-shared-guid', '2'), RELEASE_SEARCH_TIMEOUT_MS + 5_000);
                    throw new DOMException('timed out', 'TimeoutError');
                }
                arrCache.set('3:timeout-shared-guid', movieId);
                return jsonResponse(sharedRelease);
            }
            if (url.pathname === '/api/v3/release' && method === 'POST') {
                const guid = String(body?.guid ?? '');
                const indexerId = Number(body?.indexerId ?? 0);
                grabbedMappings.push({ guid, indexerId, cachedForMovie: arrCache.get(`${indexerId}:${guid}`) });
                return new Response('', { status: 200 });
            }
            return jsonResponse({ message: 'not found' }, 404);
        }) as unknown as typeof fetch;

        const cfg: KeyedServiceConfig = { url: 'http://192.0.2.31:7878', api_key: 'k', timeout_ms: 10_000, permissions: { safe_write: true, destructive: true } };
        const radarr = new RadarrAdapter(cfg, impl);
        const ctx = writeContext({ radarr: cfg });
        const { server, call } = fakeServer();
        registerGrabRelease(server, ctx, [radarr]);
        registerGetReleases(server, [radarr]);

        const p1 = await call('grab_release', { service: 'radarr', id: '1', guid: 'timeout-shared-guid', indexer_id: 3 });
        movie1Searches = 0;

        // Search on movie 2 times out ambiguously (no HTTP status).
        failMovie2Ambiguously = true;
        await expect(call('get_releases', { service: 'radarr', id: '2' })).rejects.toThrow();

        // Confirming grab for movie 1 MUST refuse unspent BEFORE even firing a pre-lane search, with ZERO POSTs!
        await expect(
            call('grab_release', { service: 'radarr', id: '1', guid: 'timeout-shared-guid', indexer_id: 3, confirm: p1.structuredContent.confirm_token })
        ).rejects.toThrow(/Not applied: another release search on radarr ended without a definitive response/);
        expect(movie1Searches).toBe(0);
        expect(grabbedMappings).toHaveLength(0);

        // Even past 125s (after the old 120s window and after movie 2's late write), the 240s cooldown still refuses with ZERO POSTs!
        await vi.advanceTimersByTimeAsync(RELEASE_SEARCH_TIMEOUT_MS + 10_000);
        expect(arrCache.get('3:timeout-shared-guid')).toBe('2');
        await expect(
            call('grab_release', { service: 'radarr', id: '1', guid: 'timeout-shared-guid', indexer_id: 3, confirm: p1.structuredContent.confirm_token })
        ).rejects.toThrow(/Not applied: another release search on radarr ended without a definitive response/);
        expect(movie1Searches).toBe(0);
        expect(grabbedMappings).toHaveLength(0);

        // Once the full AMBIGUOUS_SEARCH_COOLDOWN_MS (240s) window expires (still within the 5-minute token TTL),
        // the SAME unspent token succeeds cleanly against movie 1!
        await vi.advanceTimersByTimeAsync(AMBIGUOUS_SEARCH_COOLDOWN_MS - RELEASE_SEARCH_TIMEOUT_MS);
        const retried = await call('grab_release', { service: 'radarr', id: '1', guid: 'timeout-shared-guid', indexer_id: 3, confirm: p1.structuredContent.confirm_token });
        expect(retried.structuredContent.applied).toBe(true);
        expect(grabbedMappings).toEqual([{ guid: 'timeout-shared-guid', indexerId: 3, cachedForMovie: '1' }]);
    });

    it('binds grab_release confirm tokens to item id and scope, keeps get_releases unblocked during write-lane waits, respects get_releases abort, and shares cache across duplicate instances', async () => {
        const arrCache = new Map<string, string>();
        const grabbedMappings: { guid: string; indexerId: number; cachedForMovie: string | undefined }[] = [];
        const deleteGate = gate();
        const postGate = gate();
        let holdPost = false;
        let postInFlight = false;
        const sharedRelease = [
            { guid: 'bound-guid', indexerId: 3, indexer: 'Indexer 1', title: 'Shared.1080p', protocol: 'usenet', rejected: false, rejections: [] }
        ];

        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const method = init?.method ?? 'GET';
            const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
            if (url.pathname === '/api/v3/release' && method === 'GET') {
                const movieId = url.searchParams.get('movieId') ?? '';
                arrCache.set('3:bound-guid', movieId);
                return jsonResponse(sharedRelease);
            }
            if (url.pathname === '/api/v3/release' && method === 'POST') {
                if (holdPost) {
                    postInFlight = true;
                    await postGate.opened;
                }
                const guid = String(body?.guid ?? '');
                const indexerId = Number(body?.indexerId ?? 0);
                grabbedMappings.push({ guid, indexerId, cachedForMovie: arrCache.get(`${indexerId}:${guid}`) });
                return new Response('', { status: 200 });
            }
            if (url.pathname.startsWith('/api/v3/movie/') && method === 'GET') {
                return jsonResponse({ id: 9, title: 'Movie 9', year: 2020, sizeOnDisk: 1_000_000, monitored: true });
            }
            if (url.pathname.startsWith('/api/v3/movie/') && method === 'DELETE') {
                await deleteGate.opened;
                return new Response('', { status: 200 });
            }
            return jsonResponse({ message: 'not found' }, 404);
        }) as unknown as typeof fetch;

        const cfgA = { url: 'http://192.0.2.32:7878', api_key: 'k', name: 'a', timeout_ms: 10_000, permissions: { safe_write: true, destructive: true } };
        const cfgB = { url: 'http://192.0.2.32:7878/', api_key: 'k', name: 'b', timeout_ms: 10_000, permissions: { safe_write: true, destructive: true } };
        const radarrA = new RadarrAdapter(cfgA, impl);
        const radarrB = new RadarrAdapter(cfgB, impl);
        expect(radarrA.backendKey).toBe(radarrB.backendKey);

        const ctx: WriteContext = {
            permissions: permissionSourceFrom(listInstances({ services: { radarr: [cfgA, cfgB] } } as never)),
            confirm: new ConfirmTokens(),
            audit: WriteAudit.ephemeral(),
            library: { invalidate: vi.fn(), load: async () => ({ index: { search: () => [], all: () => [] }, degraded: [] }) } as unknown as LibraryLoader
        };
        const { server, call } = fakeServer();
        registerGrabRelease(server, ctx, [radarrA, radarrB]);
        registerDeleteMedia(server, ctx, [radarrA, radarrB]);
        registerGetReleases(server, [radarrA, radarrB]);

        // 1. Token issued for movie 1 is rejected when presented for movie 2 with the same (guid, indexer_id).
        const p1 = await call('grab_release', { service: 'radarr', instance: 'a', id: '1', guid: 'bound-guid', indexer_id: 3 });
        const swapped = await call('grab_release', {
            service: 'radarr',
            instance: 'a',
            id: '2',
            guid: 'bound-guid',
            indexer_id: 3,
            confirm: p1.structuredContent.confirm_token
        });
        expect(swapped.structuredContent.applied).toBe(false);
        expect(swapped.structuredContent.confirm_error).toBeDefined();
        expect(grabbedMappings).toHaveLength(0);

        // 2. get_releases is NOT blocked while grab_release waits for writeLane behind delete_media!
        const pDel = await call('delete_media', { service: 'radarr', instance: 'a', id: '9', delete_files: false });
        const delRun = call('delete_media', { service: 'radarr', instance: 'a', id: '9', delete_files: false, confirm: pDel.structuredContent.confirm_token });
        await flush();

        // Start grab for movie 1 on radarr/a: search runs immediately, then waits in radarr/a's write lane behind delete_media.
        arrCache.delete('3:bound-guid');
        const grabRun = call('grab_release', { service: 'radarr', instance: 'a', id: '1', guid: 'bound-guid', indexer_id: 3, confirm: p1.structuredContent.confirm_token });
        await vi.waitFor(() => expect(arrCache.get('3:bound-guid')).toBe('1'));
        await flush();

        // While grabRun is queued behind delete_media, get_releases on radarr/b (same backend URL!) finishes immediately
        // and overwrites Radarr's cache with movie 2!
        const readDuringLaneWait = await call('get_releases', { service: 'radarr', instance: 'b', id: '2' });
        expect(readDuringLaneWait.structuredContent).toBeDefined();
        expect(arrCache.get('3:bound-guid')).toBe('2');

        // Hold POST to also verify get_releases cancellation while waiting behind exclusive POST.
        holdPost = true;
        deleteGate.open();
        await delRun;
        await vi.waitFor(() => expect(postInFlight).toBe(true));

        const abort = new AbortController();
        const waitingRead = call('get_releases', { service: 'radarr', instance: 'b', id: '2' }, abort.signal);
        await flush();
        abort.abort();
        await expect(waitingRead).rejects.toThrow(/cancelled while waiting to search for releases/);

        holdPost = false;
        postGate.open();
        const grabDone = await grabRun;
        expect(grabDone.structuredContent.applied).toBe(true);
        // Because radarr/a and radarr/b share backendKey, grabRun detected radarr/b's overwrite and re-searched movie 1!
        expect(grabbedMappings).toEqual([{ guid: 'bound-guid', indexerId: 3, cachedForMovie: '1' }]);
    });

    it('matches arrReleaseScopeKey with exact query strings across Sonarr, Whisparr, and Lidarr', async () => {
        const queries: string[] = [];
        const impl = (async (input: string | URL | Request) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            if (url.pathname === '/api/v1/album/99') {
                return jsonResponse({ id: 99, artistId: 10, title: 'Album 99' });
            }
            if (url.pathname.endsWith('/release')) {
                queries.push(url.search.slice(1));
            }
            return jsonResponse([]);
        }) as unknown as typeof fetch;

        const sonarr = new SonarrAdapter({ url: 'http://192.0.2.33:8989', api_key: 'k', timeout_ms: 10_000, permissions: { safe_write: true, destructive: true } }, impl);
        const whisparr = new WhisparrAdapter({ url: 'http://192.0.2.34:6969', api_key: 'k', timeout_ms: 10_000, permissions: { safe_write: true, destructive: true } }, impl);
        const lidarr = new LidarrAdapter({ url: 'http://192.0.2.35:8686', api_key: 'k', timeout_ms: 10_000, permissions: { safe_write: true, destructive: true } }, impl);

        await sonarr.findReleases({ id: '5', season: 2 });
        await sonarr.findReleases({ id: '5', episode: '42' });
        await whisparr.findReleases({ id: '7', season: 2024 });
        await lidarr.findReleases({ id: '10' });
        await lidarr.findReleases({ id: '10', album: '99' });

        expect(queries).toEqual([
            arrReleaseScopeKey('sonarr', { id: '5', season: 2 }),
            arrReleaseScopeKey('sonarr', { id: '5', episode: '42' }),
            arrReleaseScopeKey('whisparr', { id: '7', season: 2024 }),
            arrReleaseScopeKey('lidarr', { id: '10' }),
            arrReleaseScopeKey('lidarr', { id: '10', album: '99' })
        ]);
    });

    it('preserves Plex fix_metadata guard across reload, clears on definitive repair errors, and holds cooldown on ambiguous timeout and NOT VERIFIED', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
        let refreshMode: 'ok' | 'http500' | 'timeout' = 'http500';
        const readBackGate = gate();
        let pauseReadBack = false;
        let refreshCalls = 0;

        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const method = init?.method ?? 'GET';
            if (url.pathname === '/library/metadata/10/allLeaves') {
                if (pauseReadBack && refreshCalls >= 3) await readBackGate.opened;
                return jsonResponse({
                    MediaContainer: {
                        Metadata: [
                            {
                                type: 'episode',
                                ratingKey: '101',
                                parentIndex: 1,
                                index: 1,
                                title: 'Wrong Title',
                                Media: [{ Part: [{ file: '/media/Show 1/Season 01/Show 1 - S01E02 - Episode Two.mkv' }] }]
                            }
                        ]
                    }
                });
            }
            if (url.pathname === '/library/metadata/10/refresh' && method === 'PUT') {
                refreshCalls += 1;
                if (refreshMode === 'http500') return jsonResponse({ message: 'bad' }, 500);
                if (refreshMode === 'timeout') throw new DOMException('timed out', 'TimeoutError');
                return new Response('', { status: 200 });
            }
            return jsonResponse({ message: `unmocked ${method} ${url.pathname}` }, 404);
        }) as unknown as typeof fetch;

        const confirm = new ConfirmTokens();
        const plexCfg = {
            url: 'http://192.0.2.40:32400',
            token: 't',
            timeout_ms: 10_000,
            allow_metadata_repair: true,
            permissions: { safe_write: true, destructive: true }
        } as unknown as AnyServiceConfig;
        const merged = [{ kind: 'series', title: 'Show 1', ids: {}, media_servers: { plex: { itemId: '10' } }, playback: { service: 'plex', itemId: '10' } }];
        const loader = {
            load: async () => ({ index: { all: () => merged, search: () => merged, searchRanked: () => [{ item: merged[0], score: 1 }] }, degraded: [] }),
            invalidate: vi.fn()
        } as unknown as LibraryLoader;
        const identity = { resolve: async () => ({ id: '1', name: 'user1' }) } as unknown as IdentityResolver;
        const timing: RepairTiming = { pollMs: 5_000, waitMs: 10_000, sleep: ms => new Promise(r => setTimeout(r, ms)) };

        const makeServer = () => {
            const plex = new PlexAdapter(plexCfg as never, impl);
            const ctx: WriteContext = {
                permissions: permissionSourceFrom(instancesOf({ plex: plexCfg })),
                confirm,
                audit: WriteAudit.ephemeral(),
                library: loader
            };
            const { server, call } = fakeServer();
            registerFixMetadata(server, ctx, { primary: { adapter: plex, identity } }, loader, timing);
            return call;
        };

        const call1 = makeServer();

        // 1. Definitive HTTP 500 on repairMetadata clears the guard immediately.
        const pErr = await call1('fix_metadata', { id: 'plex:10' });
        await expect(call1('fix_metadata', { id: 'plex:10', confirm: pErr.structuredContent.confirm_token })).rejects.toThrow(ServiceError);
        const pAfterDefinitive = await call1('fix_metadata', { id: 'plex:10' });
        expect(pAfterDefinitive.structuredContent.confirm_token).toBeDefined();

        // 2. Ambiguous Timeout on repairMetadata enters 120s cooldown (METADATA_REPAIR_TIMEOUT_MS),
        // so immediate retry AND retry at 31s are refused, even after adapter reload!
        refreshMode = 'timeout';
        await expect(call1('fix_metadata', { id: 'plex:10', confirm: pAfterDefinitive.structuredContent.confirm_token })).rejects.toThrow(ServiceError);
        const call2 = makeServer();
        await expect(call2('fix_metadata', { id: 'plex:10' })).rejects.toThrow(/recently started a fix_metadata repair/);
        await vi.advanceTimersByTimeAsync(31_000);
        await expect(call2('fix_metadata', { id: 'plex:10' })).rejects.toThrow(/recently started a fix_metadata repair/);

        // After full METADATA_REPAIR_TIMEOUT_MS cooldown expires, preview succeeds again.
        await vi.advanceTimersByTimeAsync(METADATA_REPAIR_TIMEOUT_MS);
        refreshMode = 'ok';
        pauseReadBack = true;
        const pOk = await call2('fix_metadata', { id: 'plex:10' });

        // 3. Reload while read-back is active: a brand-new PlexAdapter on call3 STILL sees the active guard!
        const runOk = call2('fix_metadata', { id: 'plex:10', confirm: pOk.structuredContent.confirm_token });
        await vi.waitFor(() => expect(refreshCalls).toBe(3));
        const call3 = makeServer();
        await expect(call3('fix_metadata', { id: 'plex:10' })).rejects.toThrow(/still settling a fix_metadata repair/);

        // 4. Let read-back finish as NOT VERIFIED (mismatches remain after waitMs=10s): guard stays in cooldown for waitMs!
        pauseReadBack = false;
        readBackGate.open();
        await vi.advanceTimersByTimeAsync(11_000);
        const unverified = await runOk;
        expect(unverified.structuredContent.result).toMatchObject({ verified: false });
        await expect(call3('fix_metadata', { id: 'plex:10' })).rejects.toThrow(/recently started a fix_metadata repair/);

        // Once cooldown expires, preview succeeds again.
        await vi.advanceTimersByTimeAsync(11_000);
        const afterCooldown = await call3('fix_metadata', { id: 'plex:10' });
        expect(afterCooldown.structuredContent.confirm_token).toBeDefined();
    });

    it('separates server-side cache write from HTTP response delivery so reverse write-vs-response order still triggers exclusive re-search', async () => {
        const arrCache = new Map<string, string>();
        const grabbedMappings: { guid: string; indexerId: number; cachedForMovie: string | undefined }[] = [];
        const sharedRelease = [
            { guid: 'reverse-order-guid', indexerId: 3, indexer: 'Indexer 1', title: 'Shared.1080p', protocol: 'usenet', rejected: false, rejections: [] }
        ];
        const m1RespGate = gate();
        const m2WriteGate = gate();
        let confirmActive = false;
        let m1Calls = 0;

        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const method = init?.method ?? 'GET';
            const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
            if (url.pathname === '/api/v3/release' && method === 'GET') {
                const movieId = url.searchParams.get('movieId') ?? '';
                if (confirmActive && movieId === '1' && ++m1Calls === 1) {
                    // Server writes movie 1 to cache FIRST, then response is delayed in flight!
                    arrCache.set('3:reverse-order-guid', '1');
                    m2WriteGate.open();
                    await m1RespGate.opened;
                    return jsonResponse(sharedRelease);
                }
                if (confirmActive && movieId === '2') {
                    // Server writes movie 2 to cache AFTER movie 1 wrote it, and responds immediately!
                    await m2WriteGate.opened;
                    arrCache.set('3:reverse-order-guid', '2');
                    return jsonResponse(sharedRelease);
                }
                // Exclusive re-search for movie 1 refreshes cache back to movie 1.
                arrCache.set('3:reverse-order-guid', movieId);
                return jsonResponse(sharedRelease);
            }
            if (url.pathname === '/api/v3/release' && method === 'POST') {
                const guid = String(body?.guid ?? '');
                const indexerId = Number(body?.indexerId ?? 0);
                grabbedMappings.push({ guid, indexerId, cachedForMovie: arrCache.get(`${indexerId}:${guid}`) });
                return new Response('', { status: 200 });
            }
            return jsonResponse({ message: 'not found' }, 404);
        }) as unknown as typeof fetch;

        const cfg: KeyedServiceConfig = { url: 'http://192.0.2.36:7878', api_key: 'k', timeout_ms: 10_000, permissions: { safe_write: true, destructive: true } };
        const radarr = new RadarrAdapter(cfg, impl);
        const ctx = writeContext({ radarr: cfg });
        const { server, call } = fakeServer();
        registerGrabRelease(server, ctx, [radarr]);
        registerGetReleases(server, [radarr]);

        const p1 = await call('grab_release', { service: 'radarr', id: '1', guid: 'reverse-order-guid', indexer_id: 3 });
        confirmActive = true;

        // Start Grab 1 confirm: writes movie 1 to server cache, then pauses response delivery.
        const grabRun = call('grab_release', { service: 'radarr', id: '1', guid: 'reverse-order-guid', indexer_id: 3, confirm: p1.structuredContent.confirm_token });
        await flush();

        // Search 2 runs, overwrites server cache with '2' AFTER movie 1 wrote '1', and returns BEFORE movie 1's response!
        await call('get_releases', { service: 'radarr', id: '2' });
        expect(arrCache.get('3:reverse-order-guid')).toBe('2');

        // Deliver movie 1's stale HTTP response: grab MUST detect overwrite and re-search exclusively!
        m1RespGate.open();
        const done = await grabRun;
        expect(done.structuredContent.applied).toBe(true);
        expect(m1Calls).toBe(2);
        expect(grabbedMappings).toEqual([{ guid: 'reverse-order-guid', indexerId: 3, cachedForMovie: '1' }]);
    });

    it('registers an unsettled guard if an in-lane ManualImport poll times out and clears it once Sonarr settles', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
        let manualImportStatus = 'queued';
        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const method = init?.method ?? 'GET';
            const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
            if (url.pathname === '/api/v3/series/5') {
                return jsonResponse({ id: 5, title: 'Show 1', year: 2020, seriesType: 'standard', monitored: true, qualityProfileId: 1, path: '/media/Show 1', tags: [], seasons: [{ seasonNumber: 1, monitored: true }] });
            }
            if (url.pathname === '/api/v3/episode') {
                return jsonResponse([
                    { id: 101, seasonNumber: 1, episodeNumber: 1, episodeFileId: 11, monitored: true },
                    { id: 102, seasonNumber: 1, episodeNumber: 2, episodeFileId: 0, monitored: true }
                ]);
            }
            if (url.pathname === '/api/v3/manualimport') {
                return jsonResponse([
                    {
                        path: '/media/Show 1/Season 01/Show 1 - S01E01.mkv',
                        relativePath: 'Season 01/Show 1 - S01E01.mkv',
                        episodeFileId: 11,
                        series: { id: 5, title: 'Show 1' },
                        seasonNumber: 1,
                        episodes: [{ id: 101 }],
                        quality: { quality: { id: 7, name: 'Bluray-1080p' } },
                        languages: [{ id: 1, name: 'English' }],
                        rejections: []
                    }
                ]);
            }
            if (url.pathname === '/api/v3/command' && method === 'POST' && body?.name === 'ManualImport') {
                return jsonResponse({ id: 77, name: 'ManualImport', status: 'queued' });
            }
            if (url.pathname === '/api/v3/command/77') {
                return jsonResponse({ id: 77, name: 'ManualImport', status: manualImportStatus });
            }
            return jsonResponse({ message: `unmocked ${method} ${url.pathname}` }, 404);
        }) as unknown as typeof fetch;

        const cfg: KeyedServiceConfig = { url: 'http://192.0.2.37:8989', api_key: 'k', timeout_ms: 10_000, permissions: { safe_write: true, destructive: true } };
        const sonarr = new SonarrAdapter(cfg, impl);
        const ctx = writeContext({ sonarr: cfg });
        const { server, call } = fakeServer();
        registerImportDownload(server, ctx, [sonarr]);
        registerSetMonitoring(server, ctx, [sonarr], ctx.library);

        const args = { service: 'sonarr', action: 'remap', id: '5', reassignments: [{ path: 'Season 01/Show 1 - S01E01.mkv', season: 1, episode: 2 }] };
        const p = await call('import_download', args);
        const run = call('import_download', { ...args, confirm: p.structuredContent.confirm_token });
        const timedOut = expect(run).rejects.toThrow(/still queued after/);
        await vi.advanceTimersByTimeAsync(COMMAND_WAIT_MS + 2_000);
        await timedOut;

        // While ManualImport 77 is still queued on Sonarr, set_monitoring on series 5 is refused!
        await expect(call('set_monitoring', { service: 'sonarr', id: '5', monitored: false })).rejects.toThrow(/ManualImport command \(command 77\)/);

        // Once ManualImport 77 completes, the guard clears.
        manualImportStatus = 'completed';
        const allowed = await call('set_monitoring', { service: 'sonarr', id: '5', monitored: false });
        expect(allowed.structuredContent.confirm_token).toBeDefined();
    });

    it('serializes same-backend Lidarr aliases across an in-flight RetagFiles POST response so no duplicate POST is sent', async () => {
        const postGate = gate();
        const pollGate = gate();
        let retagPosts = 0;

        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const method = init?.method ?? 'GET';
            if (url.pathname === '/api/v1/artist/101') return jsonResponse({ id: 101, artistName: 'Artist One', monitored: true });
            if (url.pathname === '/api/v1/retag') return jsonResponse(RETAG_FIXTURE);
            if (url.pathname === '/api/v1/config/metadataprovider') return jsonResponse(LIDARR_SETTINGS);
            if (url.pathname === '/api/v1/command' && method === 'POST') {
                retagPosts += 1;
                await postGate.opened;
                return jsonResponse({ id: 91, name: 'RetagFiles', status: 'queued' });
            }
            if (url.pathname === '/api/v1/command/91') {
                await pollGate.opened;
                return jsonResponse({ id: 91, name: 'RetagFiles', status: 'completed' });
            }
            return jsonResponse({ message: `unmocked ${method} ${url.pathname}` }, 404);
        }) as unknown as typeof fetch;

        const cfgA = { url: 'http://192.0.2.41:8686', api_key: 'k', name: 'a', timeout_ms: 10_000, permissions: { safe_write: true, destructive: true } };
        const cfgB = { url: 'http://192.0.2.41:8686/', api_key: 'k', name: 'b', timeout_ms: 10_000, permissions: { safe_write: true, destructive: true } };
        const lidarrA = new LidarrAdapter(cfgA, impl);
        const lidarrB = new LidarrAdapter(cfgB, impl);

        const ctx: WriteContext = {
            permissions: permissionSourceFrom(listInstances({ services: { lidarr: [cfgA, cfgB] } } as never)),
            confirm: new ConfirmTokens(),
            audit: WriteAudit.ephemeral(),
            library: { invalidate: vi.fn(), load: async () => ({ index: { search: () => [], all: () => [] }, degraded: [] }) } as unknown as LibraryLoader
        };
        const { server, call } = fakeServer();
        registerFixMetadata(server, ctx, {}, ctx.library, undefined, undefined, [lidarrA, lidarrB]);

        const pA = await call('fix_metadata', { id: 'lidarr/a:101' });
        const pB = await call('fix_metadata', { id: 'lidarr/b:101' });

        // Hold lidarr/a's POST /command response mid-flight while confirming lidarr/b for the same artist.
        const runA = call('fix_metadata', { id: 'lidarr/a:101', confirm: pA.structuredContent.confirm_token });
        await vi.waitFor(() => expect(retagPosts).toBe(1));

        const runB = call('fix_metadata', { id: 'lidarr/b:101', confirm: pB.structuredContent.confirm_token });
        await flush();
        // lidarr/b is queued behind lidarr/a's shared backend lane and has NOT posted a second RetagFiles!
        expect(retagPosts).toBe(1);

        postGate.open();
        // Once lidarr/a finishes POST and releases the lane with command 91 active, lidarr/b's plan is refused!
        await expect(runB).rejects.toThrow(/RetagFiles command \(command 91\)/);
        expect(retagPosts).toBe(1);

        pollGate.open();
        const doneA = await runA;
        expect(doneA.structuredContent.applied).toBe(true);
    });

    it('retains an ambiguous POST guard across empty /command, does not adopt an older command id to drop grace, rejects unknown statuses, and clears after grace and completion', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
        let commandList: Record<string, unknown>[] = [];

        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const method = init?.method ?? 'GET';
            if (url.pathname === '/api/v1/artist/101') return jsonResponse({ id: 101, artistName: 'Artist One', monitored: true });
            if (url.pathname === '/api/v1/album/501') {
                return jsonResponse({ id: 501, artistId: 101, title: 'Album One', monitored: true, artist: { id: 101, artistName: 'Artist One' } });
            }
            if (url.pathname === '/api/v1/retag') return jsonResponse(RETAG_FIXTURE);
            if (url.pathname === '/api/v1/config/metadataprovider') return jsonResponse(LIDARR_SETTINGS);
            if (url.pathname === '/api/v1/command' && method === 'POST') {
                return jsonResponse({ message: 'gateway timeout' }, 504);
            }
            if (url.pathname === '/api/v1/command' && method === 'GET') {
                return jsonResponse(commandList);
            }
            return jsonResponse({ message: `unmocked ${method} ${url.pathname}` }, 404);
        }) as unknown as typeof fetch;

        const cfg: KeyedServiceConfig = { url: 'http://192.0.2.42:8686', api_key: 'k', timeout_ms: 10_000, permissions: { safe_write: true, destructive: true } };
        const lidarr = new LidarrAdapter(cfg, impl);
        const ctx = writeContext({ lidarr: cfg });
        const { server, call } = fakeServer();
        registerFixMetadata(server, ctx, {}, ctx.library, undefined, undefined, [lidarr]);
        registerSetMonitoring(server, ctx, [lidarr], ctx.library);

        // 1. RetagFiles POST hits 504 Gateway Timeout -> registers ambiguous_post guard.
        const p1 = await call('fix_metadata', { id: 'lidarr:101' });
        await expect(call('fix_metadata', { id: 'lidarr:101', confirm: p1.structuredContent.confirm_token })).rejects.toThrow();

        // 2. First /command probe returns [] within grace period -> MUST NOT delete guard!
        commandList = [];
        await expect(call('set_monitoring', { service: 'lidarr', level: 'album', id: '501', monitored: false })).rejects.toThrow(/could not confirm whether it has finished/);

        // 3. Second /command probe sees an older command 90 queued -> refuses naming command 90 WITHOUT dropping grace!
        commandList = [{ id: 90, name: 'RetagFiles', status: 'queued', body: { artistId: 101 } }];
        await expect(call('set_monitoring', { service: 'lidarr', level: 'album', id: '501', monitored: false })).rejects.toThrow(/RetagFiles command \(command 90\)/);

        // 4. Older command 90 completes 5s later (still inside 30s grace!) -> guard MUST NOT clear early!
        await vi.advanceTimersByTimeAsync(5_000);
        commandList = [{ id: 90, name: 'RetagFiles', status: 'completed', body: { artistId: 101 } }];
        await expect(call('set_monitoring', { service: 'lidarr', level: 'album', id: '501', monitored: false })).rejects.toThrow(/could not confirm whether it has finished/);

        // 5. After grace elapses, a delayed command 91 in unrecognized status ('retrying') STILL refuses!
        await vi.advanceTimersByTimeAsync(AMBIGUOUS_POST_GRACE_MS);
        commandList = [{ id: 91, name: 'RetagFiles', status: 'retrying', body: { artistId: 101 } }];
        await expect(call('set_monitoring', { service: 'lidarr', level: 'album', id: '501', monitored: false })).rejects.toThrow(/could not confirm whether it has finished/);

        // 6. Explicit terminal status ('completed') after grace clears the guard!
        commandList = [{ id: 91, name: 'RetagFiles', status: 'completed', body: { artistId: 101 } }];
        const cleared = await call('set_monitoring', { service: 'lidarr', level: 'album', id: '501', monitored: false });
        expect(cleared.structuredContent.confirm_token).toBeDefined();
    });

    it('treats 504 gateway timeout and mid-flight abort as ambiguous search failures while preflight ECONNREFUSED does not block grabs', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
        const arrCache = new Map<string, string>();
        const grabbedMappings: { guid: string; indexerId: number; cachedForMovie: string | undefined }[] = [];
        const sharedRelease = [
            { guid: 'gw-guid', indexerId: 3, indexer: 'Indexer 1', title: 'Shared.1080p', protocol: 'usenet', rejected: false, rejections: [] }
        ];
        let movie2Mode: 'ok' | 'econnrefused' | 'http504' | 'hang' = 'econnrefused';
        let abortedFetchCount = 0;

        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const method = init?.method ?? 'GET';
            const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
            if (url.pathname === '/api/v3/release' && method === 'GET') {
                const movieId = url.searchParams.get('movieId') ?? '';
                if (movieId === '2') {
                    if (movie2Mode === 'econnrefused') {
                        const cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
                        throw Object.assign(new TypeError('fetch failed'), { cause });
                    }
                    if (movie2Mode === 'http504') {
                        return jsonResponse({ message: 'gateway timeout' }, 504);
                    }
                    if (movie2Mode === 'hang') {
                        return new Promise<Response>((_resolve, reject) => {
                            init?.signal?.addEventListener('abort', () => {
                                abortedFetchCount += 1;
                                reject(new DOMException('aborted', 'AbortError'));
                            }, { once: true });
                        });
                    }
                }
                arrCache.set('3:gw-guid', movieId);
                return jsonResponse(sharedRelease);
            }
            if (url.pathname === '/api/v3/release' && method === 'POST') {
                const guid = String(body?.guid ?? '');
                const indexerId = Number(body?.indexerId ?? 0);
                grabbedMappings.push({ guid, indexerId, cachedForMovie: arrCache.get(`${indexerId}:${guid}`) });
                return new Response('', { status: 200 });
            }
            return jsonResponse({ message: 'not found' }, 404);
        }) as unknown as typeof fetch;

        const cfg: KeyedServiceConfig = { url: 'http://192.0.2.43:7878', api_key: 'k', timeout_ms: 10_000, permissions: { safe_write: true, destructive: true } };
        const radarr = new RadarrAdapter(cfg, impl);
        const ctx = writeContext({ radarr: cfg });
        const { server, call } = fakeServer();
        registerGrabRelease(server, ctx, [radarr]);
        registerGetReleases(server, [radarr]);

        const p1 = await call('grab_release', { service: 'radarr', id: '1', guid: 'gw-guid', indexer_id: 3 });

        // 1. Preflight ECONNREFUSED on movie 2 MUST NOT arm the ambiguity window: movie 1 grabs cleanly!
        movie2Mode = 'econnrefused';
        await expect(call('get_releases', { service: 'radarr', id: '2' })).rejects.toThrow(/connection refused/);
        const okAfterPreflight = await call('grab_release', { service: 'radarr', id: '1', guid: 'gw-guid', indexer_id: 3, confirm: p1.structuredContent.confirm_token });
        expect(okAfterPreflight.structuredContent.applied).toBe(true);
        expect(grabbedMappings).toHaveLength(1);

        // 2. Gateway 504 on movie 2 arms the ambiguity window -> grab for movie 1 refuses unspent with ZERO POSTs!
        const p2 = await call('grab_release', { service: 'radarr', id: '1', guid: 'gw-guid', indexer_id: 3 });
        movie2Mode = 'http504';
        await expect(call('get_releases', { service: 'radarr', id: '2' })).rejects.toThrow(/HTTP 504/);
        await expect(
            call('grab_release', { service: 'radarr', id: '1', guid: 'gw-guid', indexer_id: 3, confirm: p2.structuredContent.confirm_token })
        ).rejects.toThrow(/ended without a definitive response/);
        expect(grabbedMappings).toHaveLength(1);

        // Advance past cooldown and test mid-flight cancellation of get_releases:
        await vi.advanceTimersByTimeAsync(AMBIGUOUS_SEARCH_COOLDOWN_MS + 1_000);
        movie2Mode = 'hang';
        const abort = new AbortController();
        const cancelledRead = call('get_releases', { service: 'radarr', id: '2' }, abort.signal);
        await flush();
        abort.abort();
        await expect(cancelledRead).rejects.toThrow();
        // The underlying HTTP GET was aborted immediately (releasing the shared slot), AND the ambiguity window is armed!
        expect(abortedFetchCount).toBe(1);
        await expect(
            call('grab_release', { service: 'radarr', id: '1', guid: 'gw-guid', indexer_id: 3, confirm: p2.structuredContent.confirm_token })
        ).rejects.toThrow(/ended without a definitive response/);
    });

    it('keeps writeLane free while grab_release waits for a slow 90s get_releases to drain and during its exclusive overwrite re-search', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
        const arrCache = new Map<string, string>();
        const grabbedMappings: { guid: string; indexerId: number; cachedForMovie: string | undefined }[] = [];
        const deletedMovies: string[] = [];
        const read2Gate = gate();
        const reSearch1Gate = gate();
        let movie1ConfirmSearches = 0;
        let confirmPhase = false;
        const sharedRelease = [
            { guid: 'drain-guid', indexerId: 3, indexer: 'Indexer 1', title: 'Shared.1080p', protocol: 'usenet', rejected: false, rejections: [] }
        ];

        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const method = init?.method ?? 'GET';
            const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
            if (url.pathname === '/api/v3/release' && method === 'GET') {
                const movieId = url.searchParams.get('movieId') ?? '';
                if (confirmPhase && movieId === '2') {
                    await read2Gate.opened;
                }
                if (confirmPhase && movieId === '1') {
                    movie1ConfirmSearches += 1;
                    if (movie1ConfirmSearches === 2) await reSearch1Gate.opened;
                }
                arrCache.set('3:drain-guid', movieId);
                return jsonResponse(sharedRelease);
            }
            if (url.pathname === '/api/v3/release' && method === 'POST') {
                const guid = String(body?.guid ?? '');
                const indexerId = Number(body?.indexerId ?? 0);
                grabbedMappings.push({ guid, indexerId, cachedForMovie: arrCache.get(`${indexerId}:${guid}`) });
                return new Response('', { status: 200 });
            }
            if (url.pathname.startsWith('/api/v3/movie/') && method === 'GET') {
                const id = url.pathname.split('/').at(-1) ?? '9';
                return jsonResponse({ id: Number(id), title: `Movie ${id}`, year: 2020, sizeOnDisk: 1_000_000, monitored: true });
            }
            if (url.pathname.startsWith('/api/v3/movie/') && method === 'DELETE') {
                deletedMovies.push(url.pathname.split('/').at(-1) ?? '');
                return new Response('', { status: 200 });
            }
            return jsonResponse({ message: 'not found' }, 404);
        }) as unknown as typeof fetch;

        const cfg: KeyedServiceConfig = { url: 'http://192.0.2.44:7878', api_key: 'k', timeout_ms: 10_000, permissions: { safe_write: true, destructive: true } };
        const radarr = new RadarrAdapter(cfg, impl);
        const ctx = writeContext({ radarr: cfg });
        const { server, call } = fakeServer();
        registerGrabRelease(server, ctx, [radarr]);
        registerDeleteMedia(server, ctx, [radarr]);
        registerGetReleases(server, [radarr]);

        const p1 = await call('grab_release', { service: 'radarr', id: '1', guid: 'drain-guid', indexer_id: 3 });
        const pDel1 = await call('delete_media', { service: 'radarr', id: '9', delete_files: false });
        const pDel2 = await call('delete_media', { service: 'radarr', id: '10', delete_files: false });
        confirmPhase = true;

        // 1. Start a slow 90s get_releases on movie 2.
        const slowRead = call('get_releases', { service: 'radarr', id: '2' });
        await flush();

        // 2. Start grab_release confirm on movie 1: its initial search returns immediately, then it waits to drain movie 2 OUTSIDE writeLane!
        const grabRun = call('grab_release', { service: 'radarr', id: '1', guid: 'drain-guid', indexer_id: 3, confirm: p1.structuredContent.confirm_token });
        await vi.waitFor(() => expect(movie1ConfirmSearches).toBe(1));

        // 3. Advance past 30s (LANE_WAIT_MS) while grab is waiting to drain slowRead -> delete_media on movie 9 applies immediately!
        await vi.advanceTimersByTimeAsync(35_000);
        const del1Done = await call('delete_media', { service: 'radarr', id: '9', delete_files: false, confirm: pDel1.structuredContent.confirm_token });
        expect(del1Done.structuredContent.applied).toBe(true);

        // 4. Finish slowRead (overwriting cache with movie 2) -> grab enters its exclusive overwrite re-search (paused on reSearch1Gate), STILL OUTSIDE writeLane!
        read2Gate.open();
        await slowRead;
        await vi.waitFor(() => expect(movie1ConfirmSearches).toBe(2));

        // 5. Advance another 35s while grab is in its exclusive re-search -> delete_media on movie 10 ALSO applies immediately!
        await vi.advanceTimersByTimeAsync(35_000);
        const del2Done = await call('delete_media', { service: 'radarr', id: '10', delete_files: false, confirm: pDel2.structuredContent.confirm_token });
        expect(del2Done.structuredContent.applied).toBe(true);
        expect(deletedMovies).toEqual(['9', '10']);

        // 6. Finish exclusive re-search -> grab enters writeLane and POSTs cleanly against movie 1!
        reSearch1Gate.open();
        const grabDone = await grabRun;
        expect(grabDone.structuredContent.applied).toBe(true);
        expect(grabbedMappings).toEqual([{ guid: 'drain-guid', indexerId: 3, cachedForMovie: '1' }]);
    });

    it('guards non-cycle remaps against cross-series pending renames, rejects import target drift, and tracks download ManualImport commands', async () => {
        let importTargetSeries = 6;
        let importCmdStatus = 'queued';
        let manualImportPosts = 0;

        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const method = init?.method ?? 'GET';
            const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;

            if (url.pathname === '/api/v3/series/6') {
                return jsonResponse({ id: 6, title: 'Show 6', year: 2021, seriesType: 'standard', monitored: true, qualityProfileId: 1, path: '/media/Show 6', tags: [], seasons: [{ seasonNumber: 1, monitored: true }] });
            }
            if (url.pathname === '/api/v3/episode' && url.searchParams.get('seriesId') === '6') {
                return jsonResponse([{ id: 601, seasonNumber: 1, episodeNumber: 1, episodeFileId: 61, monitored: true }]);
            }
            if (url.pathname === '/api/v3/episodefile' && url.searchParams.get('seriesId') === '6') {
                return jsonResponse([{ id: 61, seasonNumber: 1, size: 1_000_000 }]);
            }
            if (url.pathname === '/api/v3/manualimport' && url.searchParams.get('downloadId') === 'dl-drift') {
                return jsonResponse([
                    {
                        path: '/media/downloads/Show.S01E01.mkv',
                        relativePath: 'Show.S01E01.mkv',
                        series: { id: importTargetSeries, title: `Show ${importTargetSeries}` },
                        seasonNumber: 1,
                        episodes: [{ id: importTargetSeries * 100 + 1, seasonNumber: 1, episodeNumber: 1 }],
                        quality: { quality: { id: 7, name: 'Bluray-1080p' } },
                        languages: [{ id: 1, name: 'English' }],
                        rejections: []
                    }
                ]);
            }
            if (url.pathname === '/api/v3/command' && method === 'POST' && body?.name === 'ManualImport') {
                manualImportPosts += 1;
                return jsonResponse({ id: 95, name: 'ManualImport', status: 'queued' });
            }
            if (url.pathname === '/api/v3/command/95') {
                return jsonResponse({ id: 95, name: 'ManualImport', status: importCmdStatus });
            }
            return jsonResponse({ message: `unmocked ${method} ${url.pathname}` }, 404);
        }) as unknown as typeof fetch;

        const cfg: KeyedServiceConfig = { url: 'http://192.0.2.45:8989', api_key: 'k', timeout_ms: 10_000, permissions: { safe_write: true, destructive: true } };
        const sonarr = new SonarrAdapter(cfg, impl);
        const ctx = writeContext({ sonarr: cfg });
        const { server, call } = fakeServer();
        registerImportDownload(server, ctx, [sonarr]);
        registerDeleteEpisodeFiles(server, ctx, [sonarr]);

        // 1. Preview import matched to series 6, then change matcher to series 5 before confirm -> rejected!
        const pDrift = await call('import_download', { service: 'sonarr', action: 'import', download_id: 'dl-drift' });
        importTargetSeries = 5;
        const driftReply = await call('import_download', { service: 'sonarr', action: 'import', download_id: 'dl-drift', confirm: pDrift.structuredContent.confirm_token });
        expect(driftReply.structuredContent.applied).toBe(false);
        expect(driftReply.structuredContent.confirm_error).toBeDefined();
        expect(manualImportPosts).toBe(0);

        // 2. Confirm import for series 6: posts ManualImport command 95 and registers it as guarded!
        importTargetSeries = 6;
        const pOk = await call('import_download', { service: 'sonarr', action: 'import', download_id: 'dl-drift' });
        const applied = await call('import_download', { service: 'sonarr', action: 'import', download_id: 'dl-drift', confirm: pOk.structuredContent.confirm_token });
        expect(applied.structuredContent.applied).toBe(true);
        expect(manualImportPosts).toBe(1);

        // While ManualImport 95 is queued on Sonarr, delete_episode_files on series 6 is refused!
        await expect(call('delete_episode_files', { service: 'sonarr', id: '6', season: 1 })).rejects.toThrow(/ManualImport command \(command 95\)/);

        // Once ManualImport 95 completes, delete_episode_files on series 6 proceeds cleanly.
        importCmdStatus = 'completed';
        const delPreview = await call('delete_episode_files', { service: 'sonarr', id: '6', season: 1 });
        expect(delPreview.structuredContent.confirm_token).toBeDefined();
    });

    it('holds fix_metadata cooldown after a synchronous Jellyfin identify whose read-back sees fewer compared episodes (still rebuilding)', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
        const jfId = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
        let identifyCalls = 0;
        let stillRebuilding = true;

        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : String(input));
            const method = init?.method ?? 'GET';
            if (url.pathname === `/Shows/${jfId}/Episodes`) {
                if (identifyCalls > 0 && stillRebuilding) {
                    // Simulate Jellyfin still rebuilding episodes after synchronous RemoteSearch/Apply.
                    return jsonResponse({ Items: [] });
                }
                return jsonResponse({
                    Items: [
                        {
                            Id: 'e1',
                            Name: 'Wrong Title',
                            ParentIndexNumber: 1,
                            IndexNumber: 1,
                            Path: '/media/Show 1/Season 01/Show 1 - S01E02 - Episode Two.mkv',
                            LockData: false,
                            LockedFields: []
                        }
                    ]
                });
            }
            if (url.pathname === `/Items/RemoteSearch/Apply/${jfId}` && method === 'POST') {
                identifyCalls += 1;
                return new Response(null, { status: 204 });
            }
            return jsonResponse({ message: `unmocked ${method} ${url.pathname}` }, 404);
        }) as unknown as typeof fetch;

        const jfCfg = { ...fullPerms(8098), allow_other_users: false } as unknown as AnyServiceConfig;
        const jf = new JellyfinAdapter(jfCfg as never, impl);
        const merged = [
            { kind: 'series', title: 'Show 1', ids: { tvdb: 12345 }, media_servers: { jellyfin: { itemId: jfId } }, playback: { service: 'jellyfin', itemId: jfId } }
        ];
        const loader = {
            load: async () => ({ index: { all: () => merged, search: () => merged }, degraded: [] }),
            invalidate: vi.fn()
        } as unknown as LibraryLoader;
        const ctx: WriteContext = {
            permissions: permissionSourceFrom(instancesOf({ jellyfin: jfCfg })),
            confirm: new ConfirmTokens(),
            audit: WriteAudit.ephemeral(),
            library: loader
        };
        const identity = { resolve: async () => ({ id: 'u1', name: 'user1' }) } as unknown as IdentityResolver;
        const { server, call } = fakeServer();
        const timing: RepairTiming = { pollMs: 5_000, waitMs: 10_000, sleep: ms => new Promise(r => setTimeout(r, ms)) };
        registerFixMetadata(server, ctx, { primary: { adapter: jf, identity } }, loader, timing);

        const p = await call('fix_metadata', { id: `jellyfin:${jfId}` });
        const done = await call('fix_metadata', { id: `jellyfin:${jfId}`, confirm: p.structuredContent.confirm_token });
        expect(done.structuredContent.applied).toBe(true);
        expect(done.structuredContent.result).toMatchObject({ verified: false });

        // Even though Jellyfin identify returned `settled: true`, the short read keeps the full 120s cooldown active!
        await expect(call('fix_metadata', { id: `jellyfin:${jfId}` })).rejects.toThrow(/recently started a fix_metadata repair/);
        await vi.advanceTimersByTimeAsync(20_000);
        await expect(call('fix_metadata', { id: `jellyfin:${jfId}` })).rejects.toThrow(/recently started a fix_metadata repair/);
        stillRebuilding = false;
        await vi.advanceTimersByTimeAsync(METADATA_REPAIR_TIMEOUT_MS);
        const afterCooldown = await call('fix_metadata', { id: `jellyfin:${jfId}` });
        expect(afterCooldown.structuredContent.confirm_token).toBeDefined();
    });

    it('keeps legacy retagFiles fallback inside apply (holding the write lane) when an adapter does not implement startRetagFiles', async () => {
        const retagGate = gate();
        let retagStarted = false;
        let secondWriteEntered = false;

        const fakeLidarr: ServiceAdapter & {
            getMediaDetails: () => Promise<unknown>;
            previewRetag: () => Promise<unknown>;
            readTagSettings: () => Promise<unknown>;
            retagFiles: () => Promise<unknown>;
            deleteMedia: () => Promise<void>;
        } = {
            id: 'lidarr',
            type: 'lidarr',
            backendKey: 'http://192.0.2.46:8686',
            testConnection: async () => ({ ok: true, service: 'lidarr', latency_ms: 1 }),
            getVersion: async () => '3.1.0',
            getMediaDetails: async () => ({ service: 'lidarr', kind: 'artist', id: '101', title: 'Artist One', monitored: true, hasFile: true, ids: {} }),
            previewRetag: async () => [
                { trackFileId: 1, albumId: 10, path: '/media/Artist One/01.flac', changes: [{ field: 'Title', oldValue: 'Old', newValue: 'New' }] }
            ],
            readTagSettings: async () => ({ scrubAudioTags: false, writeAudioTags: 'sync' }),
            retagFiles: async () => {
                retagStarted = true;
                await retagGate.opened;
                return { settled: true, status: 'completed' };
            },
            deleteMedia: async () => {
                secondWriteEntered = true;
            }
        };

        const cfg: KeyedServiceConfig = { url: 'http://192.0.2.46:8686', api_key: 'k', timeout_ms: 10_000, permissions: { safe_write: true, destructive: true } };
        const ctx = writeContext({ lidarr: cfg });
        const { server, call } = fakeServer();
        registerFixMetadata(server, ctx, {}, ctx.library, undefined, undefined, [fakeLidarr]);
        registerDeleteMedia(server, ctx, [fakeLidarr]);

        const pRetag = await call('fix_metadata', { id: 'lidarr:101' });
        const pDel = await call('delete_media', { service: 'lidarr', id: '202', delete_files: false });

        const runRetag = call('fix_metadata', { id: 'lidarr:101', confirm: pRetag.structuredContent.confirm_token });
        await vi.waitFor(() => expect(retagStarted).toBe(true));

        // Legacy fallback holds the write lane inside apply, so delete_media waits until retagFiles returns!
        const runDel = call('delete_media', { service: 'lidarr', id: '202', delete_files: false, confirm: pDel.structuredContent.confirm_token });
        await flush();
        expect(secondWriteEntered).toBe(false);

        retagGate.open();
        await Promise.all([runRetag, runDel]);
        expect(secondWriteEntered).toBe(true);
    });

    it('retains ambiguous_post grace window on unreadable 201 command JSON and on missing commandId', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
        let postMode: 'malformed201' | 'missingId' = 'malformed201';
        let commandList: unknown[] = [];

        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
            const method = init?.method ?? 'GET';
            if (url.pathname === '/api/v1/artist/101') return jsonResponse({ id: 101, artistName: 'Artist One', monitored: true });
            if (url.pathname === '/api/v1/retag') return jsonResponse(RETAG_FIXTURE);
            if (url.pathname === '/api/v1/config/metadataprovider') return jsonResponse(LIDARR_SETTINGS);
            if (url.pathname === '/api/v1/command' && method === 'POST') {
                if (postMode === 'malformed201') {
                    return new Response('{truncated-json', { status: 201, headers: { 'content-type': 'application/json' } });
                }
                return jsonResponse({ name: 'RetagFiles', status: 'queued' }, 201);
            }
            if (url.pathname === '/api/v1/command' && method === 'GET') return jsonResponse(commandList);
            return jsonResponse({ message: `unmocked ${method} ${url.pathname}` }, 404);
        }) as unknown as typeof fetch;

        const cfg = fullPerms(8691);
        const lidarr = new LidarrAdapter(cfg, impl);
        const ctx = writeContext({ lidarr: cfg });
        const { server, call } = fakeServer();
        registerFixMetadata(server, ctx, {}, ctx.library, undefined, undefined, [lidarr]);

        // 1. Malformed 201 JSON on POST /command keeps ambiguous_post guard even when /command returns [].
        const p1 = await call('fix_metadata', { id: 'lidarr:101' });
        await expect(call('fix_metadata', { id: 'lidarr:101', confirm: p1.structuredContent.confirm_token })).rejects.toThrow(ServiceError);
        await expect(call('fix_metadata', { id: 'lidarr:101' })).rejects.toThrow(/could not confirm whether it has finished/);

        await vi.advanceTimersByTimeAsync(AMBIGUOUS_POST_GRACE_MS + 1_000);
        const p2 = await call('fix_metadata', { id: 'lidarr:101' });
        expect(p2.structuredContent.confirm_token).toBeDefined();

        // 2. Valid 201 JSON with no commandId also honors the grace window when /command is initially [].
        postMode = 'missingId';
        const res = await call('fix_metadata', { id: 'lidarr:101', confirm: p2.structuredContent.confirm_token });
        expect(res.structuredContent.result).toMatchObject({ verified: false, status: 'unknown' });
        await expect(call('fix_metadata', { id: 'lidarr:101' })).rejects.toThrow(/could not confirm whether it has finished/);

        await vi.advanceTimersByTimeAsync(AMBIGUOUS_POST_GRACE_MS + 1_000);
        commandList = [];
        const p3 = await call('fix_metadata', { id: 'lidarr:101' });
        expect(p3.structuredContent.confirm_token).toBeDefined();
    });

    it('blocks other-scope release searches and grabs after an ambiguous grab POST until its window clears, while ETIMEDOUT does not arm search ambiguity', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
        let grabMode: 'gateway504' | 'ok' = 'gateway504';
        let movie2Mode: 'ok' | 'connect_etimedout' | 'read_etimedout' = 'connect_etimedout';
        let movie2Searches = 0;
        let grabPosts = 0;
        const releaseRow = [
            { guid: 'ambig-grab-guid', indexerId: 3, indexer: 'Indexer 1', title: 'Shared.1080p', protocol: 'usenet', rejected: false, rejections: [] }
        ];

        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
            const method = init?.method ?? 'GET';
            if (url.pathname === '/api/v3/movie/1') return jsonResponse({ id: 1, title: 'Film 1', year: 2020 });
            if (url.pathname === '/api/v3/movie/2') return jsonResponse({ id: 2, title: 'Film 2', year: 2021 });
            if (url.pathname === '/api/v3/release' && method === 'GET') {
                const movieId = url.searchParams.get('movieId');
                if (movieId === '2') {
                    movie2Searches += 1;
                    if (movie2Mode === 'connect_etimedout') {
                        const err = new TypeError('fetch failed');
                        (err as { cause?: unknown }).cause = Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT', syscall: 'connect' });
                        throw err;
                    }
                    if (movie2Mode === 'read_etimedout') {
                        const err = new TypeError('fetch failed');
                        (err as { cause?: unknown }).cause = Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT', syscall: 'read' });
                        throw err;
                    }
                }
                return jsonResponse(releaseRow);
            }
            if (url.pathname === '/api/v3/release' && method === 'POST') {
                grabPosts += 1;
                if (grabMode === 'gateway504') return jsonResponse({ message: 'gateway timeout' }, 504);
                return jsonResponse({});
            }
            return jsonResponse({ message: `unmocked ${method} ${url.pathname}` }, 404);
        }) as unknown as typeof fetch;

        const cfg = fullPerms(7887);
        const radarr = new RadarrAdapter(cfg, impl);
        const ctx = writeContext({ radarr: cfg });
        const { server, call } = fakeServer();
        registerGetReleases(server, [radarr]);
        registerGrabRelease(server, ctx, [radarr]);

        // 1. Connect-phase ETIMEDOUT (`syscall: 'connect'`) on movie 2 is preflight and MUST NOT block movie 1's grab!
        await expect(call('get_releases', { service: 'radarr', id: '2' })).rejects.toThrow();
        movie2Mode = 'ok';
        const p1 = await call('grab_release', { service: 'radarr', id: '1', guid: 'ambig-grab-guid', indexer_id: 3 });

        // 2. Movie 1's grab POST hits 504 (ambiguous): movie 2's get_releases MUST be refused for the full 240s window!
        const beforeSearches = movie2Searches;
        await expect(
            call('grab_release', { service: 'radarr', id: '1', guid: 'ambig-grab-guid', indexer_id: 3, confirm: p1.structuredContent.confirm_token })
        ).rejects.toThrow(ServiceError);
        expect(grabPosts).toBe(1);

        await expect(call('get_releases', { service: 'radarr', id: '2' })).rejects.toThrow(/release grab on radarr ended without a definitive response/);
        expect(movie2Searches).toBe(beforeSearches);

        // Even past 125s, the 240s grab window still blocks other-scope searches.
        await vi.advanceTimersByTimeAsync(RELEASE_SEARCH_TIMEOUT_MS + 5_000);
        await expect(call('get_releases', { service: 'radarr', id: '2' })).rejects.toThrow(/release grab on radarr ended without a definitive response/);
        expect(movie2Searches).toBe(beforeSearches);

        // Same-scope search (movie 1) is still allowed during movie 1's own grab window.
        const sameScope = await call('get_releases', { service: 'radarr', id: '1' });
        expect(sameScope).toBeDefined();

        // Once the full 240s grab ambiguity window expires, movie 2 searches and grabs work normally.
        await vi.advanceTimersByTimeAsync(RELEASE_SEARCH_TIMEOUT_MS);
        grabMode = 'ok';
        const p2 = await call('grab_release', { service: 'radarr', id: '2', guid: 'ambig-grab-guid', indexer_id: 3 });
        const g2 = await call('grab_release', { service: 'radarr', id: '2', guid: 'ambig-grab-guid', indexer_id: 3, confirm: p2.structuredContent.confirm_token });
        expect(g2.structuredContent.applied).toBe(true);
        expect(movie2Searches).toBeGreaterThan(beforeSearches);

        // 3. Post-connect ETIMEDOUT (`syscall: 'read'`) DOES arm search ambiguity and refuses movie 1 grab unspent!
        const p1b = await call('grab_release', { service: 'radarr', id: '1', guid: 'ambig-grab-guid', indexer_id: 3 });
        movie2Mode = 'read_etimedout';
        await expect(call('get_releases', { service: 'radarr', id: '2' })).rejects.toThrow();
        await expect(
            call('grab_release', { service: 'radarr', id: '1', guid: 'ambig-grab-guid', indexer_id: 3, confirm: p1b.structuredContent.confirm_token })
        ).rejects.toThrow(/ended without a definitive response/);
    });

    it('preserves status and preflight across PlexAdapter #step so 504 holds 120s cooldown while ECONNREFUSED clears immediately', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
        let refreshMode: 'econnrefused' | 'gateway504' = 'econnrefused';

        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
            const method = init?.method ?? 'GET';
            if (url.pathname === '/library/metadata/10/allLeaves') {
                return jsonResponse({
                    MediaContainer: {
                        Metadata: [
                            { type: 'episode', ratingKey: '101', title: 'Wrong', parentIndex: 1, index: 1, Media: [{ Part: [{ file: '/media/Show 1/S01E02.mkv' }] }] }
                        ]
                    }
                });
            }
            if (url.pathname === '/library/metadata/10/matches') {
                return jsonResponse({ MediaContainer: { SearchResult: [{ guid: 'plex://show/abc', name: 'Show 1', year: 2020 }] } });
            }
            if (url.pathname === '/library/metadata/10/match' && method === 'PUT') return new Response('', { status: 200 });
            if (url.pathname === '/library/metadata/10/refresh' && method === 'PUT') {
                if (refreshMode === 'econnrefused') {
                    const err = new TypeError('fetch failed');
                    (err as { cause?: unknown }).cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
                    throw err;
                }
                return jsonResponse({ message: 'gateway timeout' }, 504);
            }
            return jsonResponse({ message: `unmocked ${method} ${url.pathname}` }, 404);
        }) as unknown as typeof fetch;

        const plexCfg = {
            url: 'http://192.0.2.47:32400',
            token: 't',
            timeout_ms: 10_000,
            allow_metadata_repair: true,
            permissions: { safe_write: true, destructive: true }
        } as unknown as AnyServiceConfig;
        const plex = new PlexAdapter(plexCfg as never, impl);
        const merged = [
            { kind: 'series', title: 'Show 1', ids: {}, media_servers: { plex: { itemId: '10' } }, playback: { service: 'plex', itemId: '10' } }
        ];
        const loader = {
            load: async () => ({ index: { all: () => merged, search: () => merged }, degraded: [] }),
            invalidate: vi.fn()
        } as unknown as LibraryLoader;
        const ctx: WriteContext = {
            permissions: permissionSourceFrom(instancesOf({ plex: plexCfg })),
            confirm: new ConfirmTokens(),
            audit: WriteAudit.ephemeral(),
            library: loader
        };
        const identity = { resolve: async () => ({ id: '1', name: 'user1' }) } as unknown as IdentityResolver;
        const timing: RepairTiming = { pollMs: 5_000, waitMs: 10_000, sleep: ms => new Promise(r => setTimeout(r, ms)) };
        const { server, call } = fakeServer();
        registerFixMetadata(server, ctx, { primary: { adapter: plex, identity } }, loader, timing);

        // 1. Preflight ECONNREFUSED on Plex refresh clears the guard immediately.
        const p1 = await call('fix_metadata', { id: 'plex:10' });
        await expect(call('fix_metadata', { id: 'plex:10', confirm: p1.structuredContent.confirm_token })).rejects.toThrow(ServiceError);
        const p2 = await call('fix_metadata', { id: 'plex:10' });
        expect(p2.structuredContent.confirm_token).toBeDefined();

        // 2. Gateway 504 on Plex refresh retains the 120s cooldown (METADATA_REPAIR_TIMEOUT_MS).
        refreshMode = 'gateway504';
        await expect(call('fix_metadata', { id: 'plex:10', confirm: p2.structuredContent.confirm_token })).rejects.toThrow(ServiceError);
        await expect(call('fix_metadata', { id: 'plex:10' })).rejects.toThrow(/recently started a fix_metadata repair/);
        await vi.advanceTimersByTimeAsync(30_000);
        await expect(call('fix_metadata', { id: 'plex:10' })).rejects.toThrow(/recently started a fix_metadata repair/);
        await vi.advanceTimersByTimeAsync(METADATA_REPAIR_TIMEOUT_MS);
        const p3 = await call('fix_metadata', { id: 'plex:10' });
        expect(p3.structuredContent.confirm_token).toBeDefined();
    });

    it('serializes magnet duplicate checks across two qBittorrent aliases sharing one backend URL', async () => {
        const hash = 'b'.repeat(40);
        const magnet = `magnet:?xt=urn:btih:${hash}`;
        const addGate = gate();
        const stored = new Set<string>();
        let addCalls = 0;

        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
            const method = init?.method ?? 'GET';
            if (url.pathname === '/api/v2/auth/login') {
                return new Response('Ok.', { status: 200, headers: { 'set-cookie': 'SID=abc; Path=/' } });
            }
            if (url.pathname === '/api/v2/torrents/info') {
                const requested = (url.searchParams.get('hashes') ?? '').toLowerCase();
                if (requested !== '' && stored.has(requested)) {
                    return jsonResponse([{ hash: requested, name: 'Test Torrent' }]);
                }
                return jsonResponse([]);
            }
            if (url.pathname === '/api/v2/torrents/add' && method === 'POST') {
                addCalls += 1;
                await addGate.opened;
                stored.add(hash);
                return new Response('Ok.', { status: 200 });
            }
            return jsonResponse({ message: `unmocked ${method} ${url.pathname}` }, 404);
        }) as unknown as typeof fetch;

        const cfgA = { name: 'a', url: 'http://192.0.2.48:8080', username: 'u', password: 'p', timeout_ms: 10_000, permissions: { safe_write: true, destructive: true } } as unknown as AnyServiceConfig;
        const cfgB = { name: 'b', url: 'http://192.0.2.48:8080/', username: 'u', password: 'p', timeout_ms: 10_000, permissions: { safe_write: true, destructive: true } } as unknown as AnyServiceConfig;
        const qbitA = new QbittorrentAdapter(cfgA as never, impl);
        const qbitB = new QbittorrentAdapter(cfgB as never, impl);
        expect(qbitA.backendKey).toBe(qbitB.backendKey);

        const ctx: WriteContext = {
            permissions: permissionSourceFrom(listInstances({ services: { qbittorrent: [cfgA, cfgB] } } as never)),
            confirm: new ConfirmTokens(),
            audit: WriteAudit.ephemeral(),
            library: { load: async () => ({ index: { all: () => [] }, degraded: [] }), invalidate: vi.fn() } as unknown as LibraryLoader
        };
        const { server, call } = fakeServer();
        registerGrabRelease(server, ctx, [qbitA, qbitB]);

        const pA = await call('grab_release', { service: 'qbittorrent', instance: 'a', magnet });
        const pB = await call('grab_release', { service: 'qbittorrent', instance: 'b', magnet });

        const runA = call('grab_release', { service: 'qbittorrent', instance: 'a', magnet, confirm: pA.structuredContent.confirm_token });
        await vi.waitFor(() => expect(addCalls).toBe(1));
        const runB = call('grab_release', { service: 'qbittorrent', instance: 'b', magnet, confirm: pB.structuredContent.confirm_token });
        await flush();
        expect(addCalls).toBe(1);

        addGate.open();
        const [resA, resB] = await Promise.all([runA, runB]);
        expect(resA.structuredContent.result).toMatchObject({ added: `qbittorrent/a:${hash}` });
        expect(resB.structuredContent.result).toMatchObject({ alreadyPresent: `qbittorrent/b:${hash}` });
    });

    it('guards already-matching artists in bulk Lidarr artist-policy writes when another artist changes', async () => {
        const retagGate = gate();
        let retagPosts = 0;

        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
            const method = init?.method ?? 'GET';
            if (url.pathname === '/api/v1/artist/101') return jsonResponse({ id: 101, artistName: 'Artist One', monitored: false, monitorNewItems: 'none' });
            if (url.pathname === '/api/v1/artist') {
                return jsonResponse([
                    // Artist 101 already matches `monitored: false`, while Artist 102 will change.
                    { id: 101, artistName: 'Artist One', monitored: false, monitorNewItems: 'none' },
                    { id: 102, artistName: 'Artist Two', monitored: true, monitorNewItems: 'all' }
                ]);
            }
            if (url.pathname === '/api/v1/retag') return jsonResponse(RETAG_FIXTURE);
            if (url.pathname === '/api/v1/config/metadataprovider') return jsonResponse(LIDARR_SETTINGS);
            if (url.pathname === '/api/v1/command' && method === 'POST') {
                retagPosts += 1;
                return jsonResponse({ id: 88, name: 'RetagFiles', status: 'queued' });
            }
            if (url.pathname === '/api/v1/command/88') {
                await retagGate.opened;
                return jsonResponse({ id: 88, name: 'RetagFiles', status: 'completed' });
            }
            return jsonResponse({ message: `unmocked ${method} ${url.pathname}` }, 404);
        }) as unknown as typeof fetch;

        const cfg = fullPerms(8692);
        const lidarr = new LidarrAdapter(cfg, impl);
        const ctx = writeContext({ lidarr: cfg });
        const { server, call } = fakeServer();
        registerFixMetadata(server, ctx, {}, ctx.library, undefined, undefined, [lidarr]);
        registerUpdateMedia(server, ctx, [lidarr]);

        const pRetag = await call('fix_metadata', { id: 'lidarr:101' });
        const runRetag = call('fix_metadata', { id: 'lidarr:101', confirm: pRetag.structuredContent.confirm_token });
        await vi.waitFor(() => expect(retagPosts).toBe(1));

        // Even though artist 101 already has monitored=false, bulk artist editor still saves artist 101, so it MUST refuse!
        await expect(call('update_media', { service: 'lidarr', monitored: false })).rejects.toThrow(/RetagFiles command \(command 88\)/);

        retagGate.open();
        await runRetag;
    });

    it('catches rotated rename imports named with the temporary marker whose history row arrives during pass 2', async () => {
        const pass2Gate = gate();
        let manualImportApplied = false;
        let formatRestored = false;
        let pass2Posted = false;
        const historyRecords: { id: number; data: { importedPath: string } }[] = [];

        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
            const method = init?.method ?? 'GET';
            const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
            if (url.pathname === '/api/v3/series/6') return jsonResponse({ id: 6, title: 'Show 1', path: '/media/Show 1', seriesType: 'standard' });
            if (url.pathname === '/api/v3/episode') {
                return jsonResponse([
                    { id: 101, seriesId: 6, seasonNumber: 1, episodeNumber: 1, episodeFileId: manualImportApplied ? 502 : 501, hasFile: true, monitored: true },
                    { id: 102, seriesId: 6, seasonNumber: 1, episodeNumber: 2, episodeFileId: manualImportApplied ? 501 : 502, hasFile: true, monitored: true }
                ]);
            }
            if (url.pathname === '/api/v3/episodefile') {
                return jsonResponse([
                    { id: 501, seriesId: 6, seasonNumber: 1, relativePath: 'Season 01/Show 1 - S01E01.mkv', path: '/media/Show 1/Season 01/Show 1 - S01E01.mkv', quality: { quality: { id: 1, name: 'HDTV-1080p' } }, languages: [{ id: 1, name: 'English' }] },
                    { id: 502, seriesId: 6, seasonNumber: 1, relativePath: 'Season 01/Show 1 - S01E02.mkv', path: '/media/Show 1/Season 01/Show 1 - S01E02.mkv', quality: { quality: { id: 1, name: 'HDTV-1080p' } }, languages: [{ id: 1, name: 'English' }] }
                ]);
            }
            if (url.pathname === '/api/v3/manualimport' && method === 'GET') {
                return jsonResponse([
                    { path: '/media/Show 1/Season 01/Show 1 - S01E01.mkv', relativePath: 'Season 01/Show 1 - S01E01.mkv', name: 'Show 1 - S01E01.mkv', series: { id: 6 }, seasonNumber: 1, episodes: [{ id: manualImportApplied ? 102 : 101 }], episodeFileId: 501, quality: { quality: { id: 1, name: 'HDTV-1080p' } }, languages: [{ id: 1, name: 'English' }], rejections: [] },
                    { path: '/media/Show 1/Season 01/Show 1 - S01E02.mkv', relativePath: 'Season 01/Show 1 - S01E02.mkv', name: 'Show 1 - S01E02.mkv', series: { id: 6 }, seasonNumber: 1, episodes: [{ id: manualImportApplied ? 101 : 102 }], episodeFileId: 502, quality: { quality: { id: 1, name: 'HDTV-1080p' } }, languages: [{ id: 1, name: 'English' }], rejections: [] }
                ]);
            }
            if (url.pathname === '/api/v3/config/naming' && method === 'GET') {
                return jsonResponse({ id: 1, standardEpisodeFormat: '{Series Title} - S{season:00}E{episode:00}' });
            }
            if (url.pathname === '/api/v3/config/naming' && method === 'PUT') {
                if (typeof body?.standardEpisodeFormat === 'string' && !body.standardEpisodeFormat.endsWith(RENAME_MARKER)) {
                    formatRestored = true;
                }
                return jsonResponse(body);
            }
            if (url.pathname === '/api/v3/history') {
                return jsonResponse({ records: historyRecords });
            }
            if (url.pathname === '/api/v3/rename') {
                return jsonResponse(
                    pass2Posted
                        ? []
                        : [
                              { episodeFileId: 501, existingPath: 'Season 01/Show 1 - S01E01.mkv', newPath: 'Season 01/Show 1 - S01E02.mkv' },
                              { episodeFileId: 502, existingPath: 'Season 01/Show 1 - S01E02.mkv', newPath: 'Season 01/Show 1 - S01E01.mkv' }
                          ]
                );
            }
            if (url.pathname === '/api/v3/command' && method === 'GET') return jsonResponse([]);
            if (url.pathname === '/api/v3/command' && method === 'POST') {
                if (body?.name === 'ManualImport') {
                    manualImportApplied = true;
                    return jsonResponse({ id: 10, name: 'ManualImport', status: 'queued' });
                }
                if (body?.name === 'RenameFiles' && !formatRestored) return jsonResponse({ id: 41, name: 'RenameFiles', status: 'queued' });
                pass2Posted = true;
                return jsonResponse({ id: 42, name: 'RenameFiles', status: 'queued' });
            }
            if (url.pathname === '/api/v3/command/10') return jsonResponse({ id: 10, name: 'ManualImport', status: 'completed' });
            if (url.pathname === '/api/v3/command/41') return jsonResponse({ id: 41, name: 'RenameFiles', status: 'completed', message: 'Renamed 2 files' });
            if (url.pathname === '/api/v3/command/42') {
                await pass2Gate.opened;
                return jsonResponse({ id: 42, name: 'RenameFiles', status: 'completed', message: 'Renamed 2 files' });
            }
            return jsonResponse({ message: `unmocked ${method} ${url.pathname}` }, 404);
        }) as unknown as typeof fetch;

        const cfg = fullPerms(8998);
        const sonarr = new SonarrAdapter(cfg, impl);
        const ctx = writeContext({ sonarr: cfg });
        const { server, call } = fakeServer();
        registerImportDownload(server, ctx, [sonarr]);

        const remapArgs = {
            service: 'sonarr',
            action: 'remap',
            id: '6',
            reassignments: [
                { path: 'Season 01/Show 1 - S01E01.mkv', season: 1, episode: 2 },
                { path: 'Season 01/Show 1 - S01E02.mkv', season: 1, episode: 1 }
            ]
        };
        const preview = await call('import_download', remapArgs);

        const remapRun = call('import_download', {
            ...remapArgs,
            confirm: preview.structuredContent.confirm_token
        });

        await vi.waitFor(() => expect(pass2Posted).toBe(true));
        // An import that picked up the temporary format before restore and recorded its history row during pass 2 is reported.
        historyRecords.push({ id: 99, data: { importedPath: `/media/Other Show/S01E01${RENAME_MARKER}.mkv` } });
        pass2Gate.open();

        const res = await remapRun;
        expect(res.structuredContent.applied).toBe(true);
        expect(res.content[0]?.text).toContain('while the temporary naming format was live');
        expect(res.content[0]?.text).toContain(RENAME_MARKER.trim());
    });

    it('batches multiple unsettled ManualImport command checks into a single GET /command call during backend-wide remap checks', async () => {
        let nextCmdId = 200;
        let commandListGets = 0;
        let perIdCommandGets = 0;

        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
            const method = init?.method ?? 'GET';
            const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
            if (url.pathname === '/api/v3/queue') {
                return jsonResponse({
                    records: [
                        { id: 1, downloadId: 'dl-a', seriesId: 10, title: 'Download A', trackedDownloadState: 'importPending', outputPath: '/media/downloads/a' },
                        { id: 2, downloadId: 'dl-b', seriesId: 11, title: 'Download B', trackedDownloadState: 'importPending', outputPath: '/media/downloads/b' },
                        { id: 3, downloadId: 'dl-c', seriesId: 12, title: 'Download C', trackedDownloadState: 'importPending', outputPath: '/media/downloads/c' }
                    ]
                });
            }
            if (url.pathname === '/api/v3/manualimport' && method === 'GET') {
                const dl = url.searchParams.get('downloadId');
                if (dl !== null) {
                    const seriesId = dl === 'dl-a' ? 10 : dl === 'dl-b' ? 11 : 12;
                    return jsonResponse([{ path: `/media/downloads/${dl}/ep.mkv`, name: 'ep.mkv', series: { id: seriesId }, seasonNumber: 1, episodes: [{ id: seriesId * 10 }], quality: { quality: { id: 1, name: 'HDTV-1080p' } }, languages: [{ id: 1, name: 'English' }], rejections: [] }]);
                }
                if (url.searchParams.get('seriesId') === '6') {
                    return jsonResponse([
                        { path: '/media/Show 1/Season 01/Show 1 - S01E01.mkv', relativePath: 'Season 01/Show 1 - S01E01.mkv', name: 'Show 1 - S01E01.mkv', series: { id: 6 }, seasonNumber: 1, episodes: [{ id: 101 }], episodeFileId: 501, quality: { quality: { id: 1, name: 'HDTV-1080p' } }, languages: [{ id: 1, name: 'English' }], rejections: [] }
                    ]);
                }
                return jsonResponse([]);
            }
            if (url.pathname === '/api/v3/command' && method === 'POST' && body?.name === 'ManualImport') {
                return jsonResponse({ id: nextCmdId++, name: 'ManualImport', status: 'queued' });
            }
            if (url.pathname === '/api/v3/command' && method === 'GET') {
                commandListGets += 1;
                return jsonResponse([]);
            }
            if (url.pathname.startsWith('/api/v3/command/') && method === 'GET') {
                perIdCommandGets += 1;
                return jsonResponse({ id: 999, name: 'ManualImport', status: 'completed' });
            }
            if (url.pathname === '/api/v3/series/6') return jsonResponse({ id: 6, title: 'Show 1', path: '/media/Show 1', seriesType: 'standard' });
            if (url.pathname === '/api/v3/episode') {
                return jsonResponse([
                    { id: 101, seriesId: 6, seasonNumber: 1, episodeNumber: 1, episodeFileId: 501, hasFile: true, monitored: true },
                    { id: 102, seriesId: 6, seasonNumber: 1, episodeNumber: 2, episodeFileId: 0, hasFile: false, monitored: true }
                ]);
            }
            if (url.pathname === '/api/v3/episodefile') {
                return jsonResponse([
                    { id: 501, seriesId: 6, seasonNumber: 1, relativePath: 'Season 01/Show 1 - S01E01.mkv', path: '/media/Show 1/Season 01/Show 1 - S01E01.mkv', quality: { quality: { id: 1, name: 'HDTV-1080p' } }, languages: [{ id: 1, name: 'English' }] }
                ]);
            }
            return jsonResponse({ message: `unmocked ${method} ${url.pathname}` }, 404);
        }) as unknown as typeof fetch;

        const cfg = fullPerms(8999);
        const sonarr = new SonarrAdapter(cfg, impl);
        const ctx = writeContext({ sonarr: cfg });
        const { server, call } = fakeServer();
        registerImportDownload(server, ctx, [sonarr]);

        // Queue three fire-and-forget ManualImport commands across three different series.
        for (const download_id of ['dl-a', 'dl-b', 'dl-c']) {
            const p = await call('import_download', { service: 'sonarr', action: 'import', download_id });
            await call('import_download', { service: 'sonarr', action: 'import', download_id, confirm: p.structuredContent.confirm_token });
        }

        // Backend-wide check for a remap on series 6 should clear all 3 unsettled entries in ONE GET /command!
        const remapPreview = await call('import_download', {
            service: 'sonarr',
            action: 'remap',
            id: '6',
            reassignments: [{ path: 'Season 01/Show 1 - S01E01.mkv', season: 1, episode: 2 }]
        });
        expect(remapPreview.structuredContent.confirm_token).toBeDefined();
        expect(commandListGets).toBe(1);
        expect(perIdCommandGets).toBe(0);
    });

    it('refuses grab_release without posting /release when delete_media removes the same movie during the pre-lane search', async () => {
        const searchGate = gate();
        let confirmSearchStarted = false;
        let movieDeleted = false;
        let grabPosts = 0;

        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
            const method = init?.method ?? 'GET';
            if (url.pathname === '/api/v3/movie/1' && method === 'GET') {
                if (movieDeleted) return jsonResponse({ message: 'NotFound' }, 404);
                return jsonResponse({ id: 1, title: 'Film 1', year: 2020, hasFile: false, sizeOnDisk: 0, path: '/media/Film 1' });
            }
            if (url.pathname === '/api/v3/movie/1' && method === 'DELETE') {
                movieDeleted = true;
                return new Response('', { status: 200 });
            }
            if (url.pathname === '/api/v3/tag') return jsonResponse([]);
            if (url.pathname === '/api/v3/release' && method === 'GET') {
                if (confirmSearchStarted) await searchGate.opened;
                return jsonResponse([
                    { guid: 'del-race-guid', indexerId: 3, indexer: 'Indexer 1', title: 'Film.1.1080p', protocol: 'usenet', rejected: false, rejections: [] }
                ]);
            }
            if (url.pathname === '/api/v3/release' && method === 'POST') {
                grabPosts += 1;
                return jsonResponse({});
            }
            return jsonResponse({ message: `unmocked ${method} ${url.pathname}` }, 404);
        }) as unknown as typeof fetch;

        const cfg = fullPerms(7888);
        const radarr = new RadarrAdapter(cfg, impl);
        const ctx = writeContext({ radarr: cfg });
        const { server, call } = fakeServer();
        registerGrabRelease(server, ctx, [radarr]);
        registerDeleteMedia(server, ctx, [radarr]);

        const pGrab = await call('grab_release', { service: 'radarr', id: '1', guid: 'del-race-guid', indexer_id: 3 });
        const pDel = await call('delete_media', { service: 'radarr', id: '1', delete_files: false });

        // Hold grab_release's confirm re-search outside the write lane while delete_media removes movie 1.
        confirmSearchStarted = true;
        const grabRun = call('grab_release', {
            service: 'radarr',
            id: '1',
            guid: 'del-race-guid',
            indexer_id: 3,
            confirm: pGrab.structuredContent.confirm_token
        });
        await flush();

        const delRes = await call('delete_media', { service: 'radarr', id: '1', delete_files: false, confirm: pDel.structuredContent.confirm_token });
        expect(delRes.structuredContent.applied).toBe(true);
        expect(movieDeleted).toBe(true);

        // Once grab_release enters the write lane, it detects the write generation bump, checks movie 1, gets 404, and NEVER posts /release!
        searchGate.open();
        await expect(grabRun).rejects.toThrow(ServiceError);
        expect(grabPosts).toBe(0);
    });

    it('routes HTTP 201 JSON null command responses through the missing-id ambiguous_post grace path', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });

        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
            const method = init?.method ?? 'GET';
            if (url.pathname === '/api/v1/artist/101') return jsonResponse({ id: 101, artistName: 'Artist One', monitored: true });
            if (url.pathname === '/api/v1/retag') return jsonResponse(RETAG_FIXTURE);
            if (url.pathname === '/api/v1/config/metadataprovider') return jsonResponse(LIDARR_SETTINGS);
            if (url.pathname === '/api/v1/command' && method === 'POST') {
                return new Response('null', { status: 201, headers: { 'content-type': 'application/json' } });
            }
            if (url.pathname === '/api/v1/command' && method === 'GET') return jsonResponse([]);
            return jsonResponse({ message: `unmocked ${method} ${url.pathname}` }, 404);
        }) as unknown as typeof fetch;

        const cfg = fullPerms(8693);
        const lidarr = new LidarrAdapter(cfg, impl);
        const ctx = writeContext({ lidarr: cfg });
        const { server, call } = fakeServer();
        registerFixMetadata(server, ctx, {}, ctx.library, undefined, undefined, [lidarr]);

        const p1 = await call('fix_metadata', { id: 'lidarr:101' });
        const res = await call('fix_metadata', { id: 'lidarr:101', confirm: p1.structuredContent.confirm_token });
        expect(res.structuredContent.result).toMatchObject({ verified: false, status: 'unknown' });

        // Guard MUST stay up during AMBIGUOUS_POST_GRACE_MS even when /command returns [].
        await expect(call('fix_metadata', { id: 'lidarr:101' })).rejects.toThrow(/could not confirm whether it has finished/);
        await vi.advanceTimersByTimeAsync(AMBIGUOUS_POST_GRACE_MS + 1_000);
        const p2 = await call('fix_metadata', { id: 'lidarr:101' });
        expect(p2.structuredContent.confirm_token).toBeDefined();
    });

    it('holds the Lidarr artist guard through finishRetag verification read so delete_media cannot land before previewRetag', async () => {
        const verifyReadGate = gate();
        let retagReadCount = 0;
        let artistDeleted = false;

        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
            const method = init?.method ?? 'GET';
            if (url.pathname === '/api/v1/artist/101' && method === 'GET') {
                return jsonResponse({ id: 101, artistName: 'Artist One', monitored: true, statistics: { sizeOnDisk: 0 } });
            }
            if (url.pathname === '/api/v1/artist/101' && method === 'DELETE') {
                artistDeleted = true;
                return new Response('', { status: 200 });
            }
            if (url.pathname === '/api/v1/retag') {
                retagReadCount += 1;
                if (retagReadCount >= 3) {
                    // Verification read inside finishRetag (after RetagFiles completed).
                    await verifyReadGate.opened;
                    return jsonResponse([]);
                }
                return jsonResponse(RETAG_FIXTURE);
            }
            if (url.pathname === '/api/v1/config/metadataprovider') return jsonResponse(LIDARR_SETTINGS);
            if (url.pathname === '/api/v1/command' && method === 'POST') {
                return jsonResponse({ id: 93, name: 'RetagFiles', status: 'queued' });
            }
            if (url.pathname === '/api/v1/command/93') {
                return jsonResponse({ id: 93, name: 'RetagFiles', status: 'completed' });
            }
            return jsonResponse({ message: `unmocked ${method} ${url.pathname}` }, 404);
        }) as unknown as typeof fetch;

        const cfg = fullPerms(8694);
        const lidarr = new LidarrAdapter(cfg, impl);
        const ctx = writeContext({ lidarr: cfg });
        const { server, call } = fakeServer();
        registerFixMetadata(server, ctx, {}, ctx.library, undefined, undefined, [lidarr]);
        registerDeleteMedia(server, ctx, [lidarr]);

        const pRetag = await call('fix_metadata', { id: 'lidarr:101' });
        const runRetag = call('fix_metadata', { id: 'lidarr:101', confirm: pRetag.structuredContent.confirm_token });
        await vi.waitFor(() => expect(retagReadCount).toBe(3));

        // While finishRetag is paused in previewRetag, delete_media on artist 101 MUST still be refused!
        await expect(call('delete_media', { service: 'lidarr', id: '101', delete_files: false })).rejects.toThrow(/RetagFiles command \(command 93\)/);
        expect(artistDeleted).toBe(false);

        verifyReadGate.open();
        const done = await runRetag;
        expect(done.structuredContent.result).toMatchObject({ verified: true });

        // Once finishRetag finishes, the guard is released.
        const pDel = await call('delete_media', { service: 'lidarr', id: '101', delete_files: false });
        expect(pDel.structuredContent.confirm_token).toBeDefined();
    });

    it('keeps the full 120s metadata repair cooldown when an initial read succeeds but the final read-back poll fails with 503', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
        let allLeavesCalls = 0;
        let failRebuildingPolls = true;

        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
            const method = init?.method ?? 'GET';
            if (url.pathname === '/library/metadata/10/allLeaves') {
                allLeavesCalls += 1;
                // Call 1: preview; Call 2: confirm plan; Call 3: before; Call 4: initial readAfter succeeds; Calls 5+: 503 while rebuilding!
                if (failRebuildingPolls && allLeavesCalls >= 5) {
                    return jsonResponse({ message: 'rebuilding' }, 503);
                }
                return jsonResponse({
                    MediaContainer: {
                        Metadata: [
                            { type: 'episode', ratingKey: '101', title: 'Wrong', parentIndex: 1, index: 1, Media: [{ Part: [{ file: '/media/Show 1/S01E02.mkv' }] }] }
                        ]
                    }
                });
            }
            if (url.pathname === '/library/metadata/10/refresh' && method === 'PUT') return new Response('', { status: 200 });
            return jsonResponse({ message: `unmocked ${method} ${url.pathname}` }, 404);
        }) as unknown as typeof fetch;

        const plexCfg = {
            url: 'http://192.0.2.49:32400',
            token: 't',
            timeout_ms: 10_000,
            allow_metadata_repair: true,
            permissions: { safe_write: true, destructive: true }
        } as unknown as AnyServiceConfig;
        const plex = new PlexAdapter(plexCfg as never, impl);
        const merged = [
            { kind: 'series', title: 'Show 1', ids: {}, media_servers: { plex: { itemId: '10' } }, playback: { service: 'plex', itemId: '10' } }
        ];
        const loader = {
            load: async () => ({ index: { all: () => merged, search: () => merged }, degraded: [] }),
            invalidate: vi.fn()
        } as unknown as LibraryLoader;
        const ctx: WriteContext = {
            permissions: permissionSourceFrom(instancesOf({ plex: plexCfg })),
            confirm: new ConfirmTokens(),
            audit: WriteAudit.ephemeral(),
            library: loader
        };
        const identity = { resolve: async () => ({ id: '1', name: 'user1' }) } as unknown as IdentityResolver;
        const timing: RepairTiming = { pollMs: 5_000, waitMs: 10_000, sleep: ms => new Promise(r => setTimeout(r, ms)) };
        const { server, call } = fakeServer();
        registerFixMetadata(server, ctx, { primary: { adapter: plex, identity } }, loader, timing);

        const p1 = await call('fix_metadata', { id: 'plex:10' });
        const run1 = call('fix_metadata', { id: 'plex:10', confirm: p1.structuredContent.confirm_token });
        await vi.advanceTimersByTimeAsync(11_000);
        const res1 = await run1;
        expect(res1.structuredContent.result).toMatchObject({ verified: false });

        // Past waitMs (10s) and past 30s, the full 120s cooldown MUST still refuse because the final poll failed!
        await vi.advanceTimersByTimeAsync(35_000);
        await expect(call('fix_metadata', { id: 'plex:10' })).rejects.toThrow(/recently started a fix_metadata repair/);

        // Once full 120s cooldown passes, preview succeeds again.
        failRebuildingPolls = false;
        await vi.advanceTimersByTimeAsync(METADATA_REPAIR_TIMEOUT_MS);
        const p2 = await call('fix_metadata', { id: 'plex:10' });
        expect(p2.structuredContent.confirm_token).toBeDefined();
    });

    it('snapshots entries before the background unsettled-command sweep GET so newer queued commands are never pruned', async () => {
        const sweepGate = gate();
        let sweepGetStarted = false;
        let nextCmdId = 300;
        let newestSeriesId = 0;
        let newestCmdId = 0;

        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
            const method = init?.method ?? 'GET';
            const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
            if (url.pathname === '/api/v3/manualimport' && method === 'GET') {
                const dl = url.searchParams.get('downloadId') ?? 'dl-1';
                const seriesId = Number(dl.replace('dl-', ''));
                return jsonResponse([
                    { path: `/media/downloads/${dl}/ep.mkv`, name: 'ep.mkv', series: { id: seriesId }, seasonNumber: 1, episodes: [{ id: seriesId * 10 }], quality: { quality: { id: 1, name: 'HDTV-1080p' } }, languages: [{ id: 1, name: 'English' }], rejections: [] }
                ]);
            }
            if (url.pathname === '/api/v3/command' && method === 'POST' && body?.name === 'ManualImport') {
                const id = nextCmdId++;
                return jsonResponse({ id, name: 'ManualImport', status: 'queued' });
            }
            if (url.pathname === '/api/v3/command' && method === 'GET') {
                sweepGetStarted = true;
                await sweepGate.opened;
                // Stale snapshot taken before newestCmdId was queued: returns empty!
                return jsonResponse([]);
            }
            if (url.pathname === `/api/v3/command/${newestCmdId}` && method === 'GET') {
                return jsonResponse({ id: newestCmdId, name: 'ManualImport', status: 'started' });
            }
            if (url.pathname === `/api/v3/series/${newestSeriesId}`) {
                return jsonResponse({ id: newestSeriesId, title: `Show ${newestSeriesId}`, seriesType: 'standard', monitored: true });
            }
            return jsonResponse({ message: `unmocked ${method} ${url.pathname}` }, 404);
        }) as unknown as typeof fetch;

        const cfg = fullPerms(8997);
        const sonarr = new SonarrAdapter(cfg, impl);
        const ctx = writeContext({ sonarr: cfg });
        const { server, call } = fakeServer();
        registerImportDownload(server, ctx, [sonarr]);
        registerDeleteMedia(server, ctx, [sonarr]);

        // Register 65 unsettled ManualImport commands to trigger the background sweep (> 64 threshold).
        for (let i = 1; i <= 65; i += 1) {
            const download_id = `dl-${i}`;
            const p = await call('import_download', { service: 'sonarr', action: 'import', download_id });
            await call('import_download', { service: 'sonarr', action: 'import', download_id, confirm: p.structuredContent.confirm_token });
        }
        await vi.waitFor(() => expect(sweepGetStarted).toBe(true));

        // While the sweep's GET /command is still in flight, queue a 66th ManualImport for series 66.
        newestSeriesId = 66;
        newestCmdId = nextCmdId;
        const p66 = await call('import_download', { service: 'sonarr', action: 'import', download_id: 'dl-66' });
        await call('import_download', { service: 'sonarr', action: 'import', download_id: 'dl-66', confirm: p66.structuredContent.confirm_token });

        // Complete the stale sweep response ([]). Series 66's guard MUST NOT be pruned!
        sweepGate.open();
        await flush();
        await flush();

        await expect(call('delete_media', { service: 'sonarr', id: '66', delete_files: false })).rejects.toThrow(
            new RegExp(`ManualImport command \\(command ${newestCmdId}\\)`)
        );
    });

    it('requires a /command probe started AFTER grace expiry before clearing an ambiguous_post guard on absence', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
        const getGate = gate();
        let getStarted = false;
        let delayFirstGet = true;

        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
            const method = init?.method ?? 'GET';
            if (url.pathname === '/api/v1/artist/101') return jsonResponse({ id: 101, artistName: 'Artist One', monitored: true });
            if (url.pathname === '/api/v1/retag') return jsonResponse(RETAG_FIXTURE);
            if (url.pathname === '/api/v1/config/metadataprovider') return jsonResponse(LIDARR_SETTINGS);
            if (url.pathname === '/api/v1/command' && method === 'POST') {
                return jsonResponse({ message: 'gateway timeout' }, 504);
            }
            if (url.pathname === '/api/v1/command' && method === 'GET') {
                if (delayFirstGet) {
                    delayFirstGet = false;
                    getStarted = true;
                    await getGate.opened;
                }
                return jsonResponse([]);
            }
            return jsonResponse({ message: `unmocked ${method} ${url.pathname}` }, 404);
        }) as unknown as typeof fetch;

        const cfg = fullPerms(8695);
        const lidarr = new LidarrAdapter(cfg, impl);
        const ctx = writeContext({ lidarr: cfg });
        const { server, call } = fakeServer();
        registerFixMetadata(server, ctx, {}, ctx.library, undefined, undefined, [lidarr]);

        const p1 = await call('fix_metadata', { id: 'lidarr:101' });
        await expect(call('fix_metadata', { id: 'lidarr:101', confirm: p1.structuredContent.confirm_token })).rejects.toThrow();

        // Advance to 1s before grace expiry and start GET /command while still inside grace.
        await vi.advanceTimersByTimeAsync(AMBIGUOUS_POST_GRACE_MS - 1_000);
        const staleProbe = call('fix_metadata', { id: 'lidarr:101' });
        await vi.waitFor(() => expect(getStarted).toBe(true));

        // Now advance past grace expiry BEFORE the stale GET returns []: it MUST still refuse and keep the guard!
        await vi.advanceTimersByTimeAsync(2_000);
        getGate.open();
        await expect(staleProbe).rejects.toThrow(/could not confirm whether it has finished/);

        // A fresh GET started AFTER grace expiry clears the guard cleanly.
        const fresh = await call('fix_metadata', { id: 'lidarr:101' });
        expect(fresh.structuredContent.confirm_token).toBeDefined();
    });

    it('does not treat improved -> 503 -> improved read-back polls as held across two consecutive reads', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
        let allLeavesCalls = 0;

        const impl = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
            const method = init?.method ?? 'GET';
            if (url.pathname === '/library/metadata/10/allLeaves') {
                allLeavesCalls += 1;
                // Calls 1-3: preview, confirm plan, before (1 mismatch).
                if (allLeavesCalls <= 3) {
                    return jsonResponse({
                        MediaContainer: {
                            Metadata: [
                                { type: 'episode', ratingKey: '101', title: 'Wrong', parentIndex: 1, index: 1, Media: [{ Part: [{ file: '/media/Show 1/S01E02.mkv' }] }] }
                            ]
                        }
                    });
                }
                // Call 5 (middle poll): 503 while rebuilding!
                if (allLeavesCalls === 5) {
                    return jsonResponse({ message: 'rebuilding' }, 503);
                }
                // Calls 4 and 6: improved (0 mismatches), separated by the 503 on call 5!
                return jsonResponse({
                    MediaContainer: {
                        Metadata: [
                            { type: 'episode', ratingKey: '101', title: 'Episode Two', parentIndex: 1, index: 2, Media: [{ Part: [{ file: '/media/Show 1/S01E02.mkv' }] }] }
                        ]
                    }
                });
            }
            if (url.pathname === '/library/metadata/10/refresh' && method === 'PUT') return new Response('', { status: 200 });
            return jsonResponse({ message: `unmocked ${method} ${url.pathname}` }, 404);
        }) as unknown as typeof fetch;

        const plexCfg = {
            url: 'http://192.0.2.50:32400',
            token: 't',
            timeout_ms: 10_000,
            allow_metadata_repair: true,
            permissions: { safe_write: true, destructive: true }
        } as unknown as AnyServiceConfig;
        const plex = new PlexAdapter(plexCfg as never, impl);
        const merged = [
            { kind: 'series', title: 'Show 1', ids: {}, media_servers: { plex: { itemId: '10' } }, playback: { service: 'plex', itemId: '10' } }
        ];
        const loader = {
            load: async () => ({ index: { all: () => merged, search: () => merged }, degraded: [] }),
            invalidate: vi.fn()
        } as unknown as LibraryLoader;
        const ctx: WriteContext = {
            permissions: permissionSourceFrom(instancesOf({ plex: plexCfg })),
            confirm: new ConfirmTokens(),
            audit: WriteAudit.ephemeral(),
            library: loader
        };
        const identity = { resolve: async () => ({ id: '1', name: 'user1' }) } as unknown as IdentityResolver;
        const timing: RepairTiming = { pollMs: 5_000, waitMs: 10_000, sleep: ms => new Promise(r => setTimeout(r, ms)) };
        const { server, call } = fakeServer();
        registerFixMetadata(server, ctx, { primary: { adapter: plex, identity } }, loader, timing);

        const p1 = await call('fix_metadata', { id: 'plex:10' });
        const run1 = call('fix_metadata', { id: 'plex:10', confirm: p1.structuredContent.confirm_token });
        await vi.advanceTimersByTimeAsync(11_000);
        const res1 = await run1;
        expect(res1.structuredContent.result).toMatchObject({ verified: false });

        // Because it did not hold across two consecutive reads, the cooldown guard remains active.
        await expect(call('fix_metadata', { id: 'plex:10' })).rejects.toThrow(/recently started a fix_metadata repair/);
    });
});
