import * as z from 'zod/v4';
import { fenceText } from '../core/fence.ts';
import {
    automationStateHash, buildSonarrAutomation, hasSonarrAutomation,
    type SonarrAutomationRequest
} from '../services/sonarrAutomation.ts';
import type { ServiceAdapter } from '../services/types.ts';
import type { WritePlan } from './write.ts';

export const AutomationInput = z.object({
    base_profile: z.string().min(1).describe('Existing profile name/id to copy.'),
    qualities: z.array(z.string().min(1)).min(1).describe('Exact allowed quality names from get_instance_options.'),
    release_group: z.string().trim().min(1).max(100).optional().describe('Literal parsed group to prefer, not require.'),
    group_score: z.number().int().min(1).max(1000000).default(1000).describe('Group score; quality ranks first.'),
    indexer_ids: z.array(z.number().int().positive()).min(1).describe('Instance indexer ids, not manager ids.'),
    allow_shared_indexers: z.boolean().default(false).describe('Consent to enable shared RSS for ALL monitored series.')
}).strict();

export async function planSonarrAutomation(
    adapter: ServiceAdapter, id: string, request: SonarrAutomationRequest
): Promise<WritePlan> {
    if (adapter.type !== 'sonarr' || !hasSonarrAutomation(adapter)) throw new Error('automation is a Sonarr 4 or later option.');
    const state = await adapter.readAutomationState(id);
    const plan = buildSonarrAutomation(state, request);
    const safe = (text: string) => fenceText(text, { service: adapter.id, field: 'automation' });
    return {
        target: `${adapter.id}:${id}`,
        summary: `Configure Sonarr RSS automation for ${safe(state.series.title ?? id)}.`,
        effects: [
            ...(plan.enabling.length === 0 ? [] : [
                `SHARED EFFECT: enables RSS on Sonarr indexers ${plan.enabling.map(i => i.id).join(', ')}. All ${state.monitoredSeries.length} currently monitored series can then grab or upgrade, not just this show.`,
                `Currently monitored: ${state.monitoredSeries.map(s => `${s.id}: ${safe(s.title)}`).join(', ') || 'none'}.`
            ]),
            `Creates or reuses a dedicated quality profile copied from ${safe(plan.base.name ?? request.base_profile)}. Only ${request.qualities.map(safe).join(', ')} are allowed. Shared quality profiles are not edited.`,
            `Retains the copied profile's custom format scores, minimum and upgrade flag. Keeps its cutoff if still allowed; otherwise uses the lowest allowed quality/group. Other restrictions, delay profiles and download clients still apply.`,
            ...(request.release_group === undefined ? [] : [
                `Creates a custom format matching the literal parsed release group ${safe(request.release_group)} and scores it +${request.group_score} in this show's profile only. Other groups remain eligible; score and quality rules can outweigh this preference.`
            ]),
            'Sets this series monitored, monitors new seasons, and applies Sonarr future-only monitoring. This replaces existing episode monitoring: aired episodes become unmonitored. Existing files are not deleted or moved.',
            'Starts no search or timer. Sonarr RSS sync handles new feed entries, not historical releases. Search flags are unchanged. Prowlarr full sync may restore indexer settings.',
            'Multiple Sonarr writes are not transactional. A failure reports completed steps; it does not promise a rollback. Downloads already started are not undone.'
        ],
        args: { automation: request, state: automationStateHash(state) }
    };
}
