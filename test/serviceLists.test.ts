import { readdirSync, readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { ServiceIdSchema, type ServiceId } from '../src/config/schema.js';
import { TOOL_NAMES } from '../src/tools/register.js';

const DISPLAY: Record<ServiceId, string> = {
  radarr: 'Radarr',
  sonarr: 'Sonarr',
  whisparr: 'Whisparr',
  lidarr: 'Lidarr',
  prowlarr: 'Prowlarr',
  bazarr: 'Bazarr',
  jellyfin: 'Jellyfin',
  emby: 'Emby',
  seerr: 'Seerr',
  sabnzbd: 'SABnzbd',
  nzbget: 'NZBGet',
  transmission: 'Transmission',
  qbittorrent: 'qBittorrent',
  deluge: 'Deluge',
  plex: 'Plex',
  profilarr: 'Profilarr',
  cleanuparr: 'Cleanuparr',
  reclaimerr: 'Reclaimerr',
  maintainerr: 'Maintainerr',
  dispatcharr: 'Dispatcharr',
  shelfmark: 'Shelfmark',
  grimmory: 'Grimmory',
  suggestarr: 'SuggestArr',
  tracearr: 'Tracearr',
  tdarr: 'Tdarr',
};
const NAMES = Object.values(DISPLAY);

const read = (p: string): string => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

const pkg = JSON.parse(read('package.json')) as { description: string; overrides?: Record<string, string> };
const unraidOverview = /<Overview>([\s\S]*?)<\/Overview>/.exec(read('unraid/arr-mcp.xml'))?.[1] ?? '';
const proxmox = JSON.parse(read('proxmox/json/arr-mcp.json')) as { description: string };
// Found by its shape, not by index, so a reordered README header still finds it.
const readmeServices = read('README.md').split('\n').find(line => line.startsWith('**Radarr · ')) ?? '';

interface Body {
  type: string;
  id?: string;
  attributes?: { options?: unknown[]; label?: string };
}
interface Option {
  label: string;
}
const template = (file: string): Body[] =>
  (parse(read(`.github/ISSUE_TEMPLATE/${file}`)) as { body: Body[] }).body;

describe('service lists', () => {
  it('names a display name for every service id', () => {
    expect(Object.keys(DISPLAY).sort()).toEqual([...ServiceIdSchema.options].sort());
  });

  it.each([
    ['package.json description', pkg.description],
    ['unraid Overview', unraidOverview],
    ['proxmox json description', proxmox.description],
    ['README service line', readmeServices],
  ])('%s names every service', (_where, text) => {
    for (const name of NAMES) expect(text).toMatch(new RegExp(`\\b${name}\\b`));
  });

  it('CONTRIBUTING says once for every service who tests it, and the README counts the contributors', () => {
    const table = /### Who tests which service\r?\n([\s\S]*?)\r?\n### /.exec(read('CONTRIBUTING.md'))?.[1] ?? '';
    const rows = [...table.matchAll(/^\| ([^|]+) \| (maintainer|contributors) \| [^|]+ \|\r?$/gm)];
    expect(rows.map(r => r[1]).sort()).toEqual([...NAMES].sort());
    const words: Record<number, string> = { 8: 'Eight', 9: 'Nine', 10: 'Ten', 11: 'Eleven', 12: 'Twelve' };
    const contributed = rows.filter(r => r[2] === 'contributors').length;
    expect(read('README.md')).toContain(`**${words[contributed] ?? contributed} of the twenty-five services depend on contributors`);
  });

  it('server.json gives the current tool count', () => {
    const { description } = JSON.parse(read('server.json')) as { description: string };
    expect(description).toContain(`${TOOL_NAMES.length} tools`);
  });

  it('docs/configuration.md names every environment variable the server reads', () => {
    const files = (readdirSync(new URL('../src', import.meta.url), { recursive: true }) as string[]).filter((f) => f.endsWith('.ts'));
    const names = new Set(files.flatMap((f) => [...read(`src/${f.replaceAll('\\', '/')}`).matchAll(/process\.env\.([A-Z_]+)/g)].map((m) => m[1]!)));
    // Set by the image build, not by whoever runs it.
    names.delete('ARR_MCP_VERSION');
    const doc = read('docs/configuration.md');
    expect([...names].filter((name) => !doc.includes(`\`${name}\``))).toEqual([]);
  });

  it.each(['bug_report.yml', 'feature_request.yml'])('%s offers a checkbox per service', (file) => {
    const item = template(file).find((b) => b.type === 'checkboxes' && b.id === 'services');
    const labels = ((item?.attributes?.options ?? []) as Option[]).map((o) => o.label);
    expect([...labels].sort()).toEqual([...NAMES].sort());
  });

  it('the bug template describes the current access model', () => {
    const t = read('.github/ISSUE_TEMPLATE/bug_report.yml');
    expect(t).not.toMatch(/bearer/i);
    expect(t).not.toMatch(/talks to \w+ services/);
    const body = template('bug_report.yml');
    const deployment = body.find((b) => b.id === 'deployment');
    const options = (deployment?.attributes?.options ?? []) as string[];
    expect(options.some((o) => /Unraid/.test(o))).toBe(true);
    expect(options.some((o) => /Proxmox/.test(o))).toBe(true);
    const redaction = body.find((b) => b.id === 'redaction');
    const label = ((redaction?.attributes?.options ?? []) as Option[])[0]?.label ?? '';
    expect(label).toMatch(/MCP token/);
  });

  it('says why every npm override exists and when it goes', () => {
    const doc = read('CONTRIBUTING.md');
    const start = doc.indexOf('## Dependencies');
    expect(start).toBeGreaterThan(-1);
    const rest = doc.slice(start + 3);
    const next = rest.indexOf('\n## ');
    const section = next === -1 ? rest : rest.slice(0, next);
    const pinned = Object.keys(pkg.overrides ?? {});
    for (const key of pinned) {
      expect(section).toContain(key);
    }
    // With nothing pinned the section has no override to describe, and a
    // paragraph about one that is gone sends a contributor looking for it.
    if (pinned.length === 0) expect(section).not.toMatch(/override/i);
    else expect(section).toContain('Remove');
  });
});
