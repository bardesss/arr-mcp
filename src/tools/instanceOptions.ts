import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { serviceOf, type ServiceId } from '../config/schema.ts';
import { ServiceError } from '../core/errors.ts';
import { logger } from '../core/logger.ts';
import { humanBytes } from '../core/disks.ts';
import { READ_ONLY, listText, toolInput } from '../core/shape.ts';
import { hasMediaAdd, type ServiceAdapter } from '../services/types.ts';
import { INSTANCE_PARAM_DESCRIPTION } from './resolveInstance.ts';
import { automationQualities, hasSonarrAutomation } from '../services/sonarrAutomation.ts';
import { fenceText } from '../core/fence.ts';

/**
 * The values `add_media` and `update_media` refuse to guess at. Paths and tag
 * labels are the **fenced** display forms: these are for reading, and the raw
 * path is only ever posted back inside the write tools, which resolve it
 * themselves.
 */
type InstanceOptions = {
    instance: string;
    qualityProfiles: { id: number; name: string }[];
    /**
     * `unmappedFolders` names folders under this root that the instance
     * associates with no item. Reported here because the root folder read
     * already returns it and dropping it hid the only API-visible trace of a
     * mapping the service has lost. It is a fact, not a fault: a hand-dropped
     * folder and a delete that kept its files look identical from here.
     */
    rootFolders: { path: string; freeSpaceBytes?: number; unmappedFolders?: string[] }[];
    tags: string[];
    automation?: {
        profiles: { id: number | undefined; name: string; qualities: string[]; upgradeAllowed: boolean | undefined; minFormatScore: number | undefined }[];
        indexers: { id: number; name: string; enableRss: boolean; enableAutomaticSearch: boolean; enableInteractiveSearch: boolean; supportsRss: boolean }[];
    };
};

type AdapterFilter = { service?: ServiceId | undefined; instance?: string | undefined };

/**
 * The adapters one `service`/`instance` pair names. `instance` is the bare
 * name (`4k`, as `resolveInstance` takes it) or the full id `permissions` lists
 * (`radarr/4k`). One that matches nothing, or that belongs to another service
 * than `service`, is refused with the ids that exist, so the next call is not
 * a second guess.
 */
export function selectAdapters<T extends ServiceAdapter>(adapters: readonly T[], filter: AdapterFilter): T[] {
    const { service, instance } = filter;
    if (instance !== undefined && instance !== '') {
        const wanted = instance.toLowerCase();
        const named = adapters.filter(a => a.id.toLowerCase() === wanted || (a.instance ?? '').toLowerCase() === wanted);
        if (named.length === 0) {
            throw new ServiceError('NotFound', 'arr-mcp', `no instance "${instance}"`, {
                remedy: `Configured: ${adapters.map(a => a.id).join(', ') || 'none'}.`
            });
        }
        const picked = service === undefined ? named : named.filter(a => a.type === service);
        if (picked.length === 0) {
            throw new ServiceError('NotFound', 'arr-mcp', `no instance "${instance}" under ${service}`, {
                remedy: `"${instance}" is ${named.map(a => a.id).join(', ')}. Drop service or change it.`
            });
        }
        return picked;
    }
    return service === undefined ? [...adapters] : adapters.filter(a => a.type === service);
}

/**
 * Settled per instance, never awaited bare: an instance whose profile list is
 * down is marked degraded and left out, and the others still answer.
 */
export async function buildInstanceOptions(
    adapters: readonly ServiceAdapter[],
    filter: AdapterFilter,
    markDegraded: (id: string) => void,
    automation = false
): Promise<InstanceOptions[]> {
    const rows = await Promise.all(
        selectAdapters(adapters, filter).filter(hasMediaAdd).map(async adapter => {
            try {
                const [profiles, folders, tags] = await Promise.all([
                    adapter.listQualityProfiles(),
                    adapter.listRootFolders(),
                    adapter.listTags()
                ]);
                const options = automation && adapter.type === 'sonarr' && hasSonarrAutomation(adapter) ?
                    await adapter.readAutomationOptions() : undefined;
                const safe = (text: string) => fenceText(text, { service: adapter.id, field: 'automation' });
                return [
                    {
                        instance: adapter.id,
                        ...(options === undefined ? {} : { automation: {
                            profiles: options.profiles.map(p => ({
                                id: p.id, name: safe(p.name ?? ''), qualities: automationQualities(p.items ?? []).map(safe),
                                upgradeAllowed: p.upgradeAllowed, minFormatScore: p.minFormatScore
                            })),
                            indexers: options.indexers.map(i => ({
                                id: i.id, name: safe(i.name ?? ''), enableRss: i.enableRss,
                                enableAutomaticSearch: i.enableAutomaticSearch, enableInteractiveSearch: i.enableInteractiveSearch,
                                supportsRss: i.supportsRss
                            }))
                        } }),
                        qualityProfiles: profiles.map(p => ({ id: p.id, name: p.display })),
                        rootFolders: folders.map(f => ({
                            path: f.display,
                            ...(f.freeSpaceBytes === undefined ? {} : { freeSpaceBytes: f.freeSpaceBytes }),
                            ...(f.unmappedFolders === undefined ? {} : { unmappedFolders: f.unmappedFolders })
                        })),
                        tags: tags.map(t => t.display)
                    }
                ];
            } catch (err) {
                logger.warn({ service: adapter.id, err }, 'add options unavailable; omitting');
                markDegraded(adapter.id);
                return [];
            }
        })
    );
    return rows.flat().sort((a, b) => a.instance.localeCompare(b.instance));
}

const GetInstanceOptionsInput = toolInput({
    service: serviceOf(['radarr', 'sonarr', 'whisparr', 'lidarr']).optional(),
    instance: z.string().optional().describe(INSTANCE_PARAM_DESCRIPTION),
    automation: z.boolean().default(false).describe('[[sonarr: Include Sonarr quality names and safe indexer ids/RSS flags for update_media automation.]]')
});

const GetInstanceOptionsOutput = z.looseObject({
    items: z.array(z.unknown()),
    degraded: z.array(z.string())
});

const folderText = (f: InstanceOptions['rootFolders'][number]): string => {
    const notes = [
        ...(f.freeSpaceBytes === undefined ? [] : [`${humanBytes(f.freeSpaceBytes)} free`]),
        ...(f.unmappedFolders === undefined ? [] : [`${f.unmappedFolders.length} unmapped`])
    ];
    return notes.length === 0 ? f.path : `${f.path} (${notes.join(', ')})`;
};

const optionsLine = (o: InstanceOptions): string =>
    `${o.instance} (profiles: ${o.qualityProfiles.map(p => `${p.name} (${p.id})`).join(', ') || 'none'}; root folders: ${o.rootFolders.map(folderText).join(', ') || 'none'}; tags: ${o.tags.join(', ') || 'none'})` +
    (o.automation === undefined ? '' : `; automation qualities: ${o.automation.profiles.map(p => `${p.name} (${p.id}): ${p.qualities.join(', ')}`).join('; ')}; indexers: ${o.automation.indexers.map(i => `${i.name} (${i.id}), RSS ${i.enableRss ? 'on' : 'off'}, RSS supported ${i.supportsRss}`).join('; ')}`);

export function registerGetInstanceOptions(server: McpServer, adapters: readonly ServiceAdapter[]): void {
    server.registerTool(
        'get_instance_options',
        {
            title: 'Instance options',
            annotations: READ_ONLY,
            description:
                'Quality profiles, root folders and tags of each {{and: radarr=Radarr; sonarr=Sonarr; whisparr=Whisparr; lidarr=Lidarr}} instance: the values add_media and update_media need, so read them here, never guess. For health use get_stack_health. One row per instance: profiles with ids, root folders with free space and `unmappedFolders`, tags. An instance whose read fails is in `degraded`; an unknown `instance` is refused with the valid ones.',
            inputSchema: GetInstanceOptionsInput,
            outputSchema: GetInstanceOptionsOutput
        },
        async ({ service, instance, automation }) => {
            const degraded: string[] = [];
            const items = await buildInstanceOptions(adapters, { service, instance }, id => {
                if (!degraded.includes(id)) degraded.push(id);
            }, automation);
            const summary = `${items.length} instance(s)${degraded.length === 0 ? '' : `; unavailable: ${degraded.join(', ')}`}.`;
            return {
                content: [{ type: 'text', text: listText(summary, items.map(optionsLine), line => line) }],
                structuredContent: { items, degraded }
            };
        }
    );
}
