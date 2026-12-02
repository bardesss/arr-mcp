import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
    anonymiseArrBlocklist,
    anonymiseCleanuparrSeeker,
    anonymiseJellyfinSystemInfo,
    anonymiseProwlarrHistory,
    anonymiseProwlarrIndexer,
    anonymiseProwlarrIndexers,
    anonymiseProwlarrIndexerStats,
    anonymiseSabnzbdServerStats,
    anonymiseSabnzbdWarnings,
    captureProwlarrIndexerStats,
    captureSabnzbdWarnings,
    fetchSabnzbdWarnings,
    indexerAliases,
    SABNZBD_SERVERS_CONFIG_PATH,
    SABNZBD_WARNINGS_PATH,
    sabnzbdServerHosts
} from '../scripts/lib/identityCapture.ts';

/**
 * #31 and #35: which indexers, hosts and news servers a deployment uses,
 * scrubbed by the capture script per endpoint. The inputs below are made up;
 * "Some Real Site" stands for a real indexer name.
 */

const fixture = (path: string): unknown => JSON.parse(readFileSync(new URL(`./fixtures/${path}`, import.meta.url), 'utf8'));

describe('indexerAliases', () => {
    it('numbers names by first appearance and gives one name one number', () => {
        const alias = indexerAliases();
        expect(['Some Real Site', 'Other Site', 'Some Real Site'].map(alias)).toEqual(['Indexer 1', 'Indexer 2', 'Indexer 1']);
    });

    it('keeps the suffix an *arr adds to an indexer synced from Prowlarr, under the same number', () => {
        const alias = indexerAliases();
        expect(alias('Some Real Site (Prowlarr)')).toBe('Indexer 1 (Prowlarr)');
        expect(alias('Some Real Site')).toBe('Indexer 1');
    });

    it('leaves a placeholder as it is and never gives its number to a new name', () => {
        const names = ['Indexer 1 (Prowlarr)', 'Some Real Site', 'Indexer 2'];
        expect(names.map(indexerAliases(names))).toEqual(['Indexer 1 (Prowlarr)', 'Indexer 3', 'Indexer 2']);
    });

    it('passes through what is not a name', () => {
        const alias = indexerAliases();
        expect([undefined, null, '', 7].map(alias)).toEqual([undefined, null, '', 7]);
    });
});

describe('the Prowlarr anonymisers', () => {
    it('replace every field of an indexer that names the site and neutralise non-standard settings', () => {
        const row = anonymiseProwlarrIndexer(
            {
                id: 21,
                name: 'Some Real Site',
                sortName: 'some real site',
                infoLink: 'https://wiki.example.org/indexers#somerealsite',
                fields: [
                    { name: 'definitionFile', value: 'somerealsite' },
                    { name: 'apiurl', value: 'api.some-real-site.example' },
                    { name: 'baseUrl', value: 'https://some-real-site.example/', selectOptions: [{ value: 'https://mirror.some-real-site.example/', name: 'Mirror', order: 0, hint: 'mirror' }] },
                    { name: 'mirrorUrl', value: 'https://[2001:db8:5::9]:8443/some-site/path?key=x' },
                    { name: 'cdnUrl', value: '//cdn.some-real-site.example/x' },
                    { name: 'notice', type: 'info', value: 'Some Real Site asks for an invite.' },
                    { name: 'apiPath', value: '/custom-site/api' },
                    { name: 'apiKey', value: 'live-indexer-key' },
                    { name: 'vipExpiration', value: '2027-05-01' },
                    { name: 'info_uploader', value: 'Some Real Site lists uploaders by name.' },
                    { name: 'sort', value: 2 }
                ]
            },
            2
        );
        expect(row).toMatchObject({ id: 21, name: 'Indexer 3', sortName: 'indexer 3', infoLink: 'https://indexer.example.test/' });
        expect(row.fields).toEqual([
            { name: 'definitionFile', value: 'indexer3' },
            { name: 'setting1', value: 'Value 1' },
            { name: 'baseUrl', value: 'https://indexer.example.test/', selectOptions: [{ value: 'https://indexer.example.test/', name: 'https://indexer.example.test/', order: 0, hint: '' }] },
            { name: 'setting2', value: 'Value 2' },
            { name: 'setting3', value: 'Value 3' },
            { name: 'setting4', type: 'info', value: 'Information this indexer shows in Prowlarr.' },
            { name: 'apiPath', value: '/api' },
            { name: 'apiKey', value: '__REDACTED__' },
            { name: 'vipExpiration', value: '' },
            { name: 'setting5', value: 'Information this indexer shows in Prowlarr.' },
            { name: 'setting6', value: 2 }
        ]);
    });

    it('make a Cardigann definition own settings and site categories neutral, keeping the common ones', () => {
        const row = anonymiseProwlarrIndexer(
            {
                implementation: 'Cardigann',
                name: 'Some Real Site',
                capabilities: { categories: [{ id: 5000, name: 'TV', subCategories: [{ id: 123456, name: 'Some Real Site Anime' }] }, { id: 100100, name: 'Site Movies' }, { id: 2000, name: 'Movies', subCategories: [{ id: 123456, name: 'Some Real Site Anime' }] }] },
                fields: [
                    { name: 'baseSettings.queryLimit', label: 'Query Limit', helpText: 'The number of max queries as specified by the respective unit that Prowlarr will allow to the site' },
                    { name: 'site-filter', label: 'Filter on the site', value: 0, selectOptions: [{ value: 0, name: 'trusted only', order: 0, hint: 'site words' }] },
                    { name: 'uploader', label: 'Uploader on the site', helpText: 'Some help', value: 'someone' },
                    { name: 'site-sort', label: 'Sort', helpTextWarning: 'Some Real Site sorts by age', helpLink: 'https://some-real-site.example/help', value: 1 }
                ]
            },
            0
        );
        expect(row.capabilities).toEqual({
            categories: [{ id: 5000, name: 'TV', subCategories: [{ id: 100001, name: 'Category 100001' }] }, { id: 100002, name: 'Category 100002' }, { id: 2000, name: 'Movies', subCategories: [{ id: 100001, name: 'Category 100001' }] }]
        });
        expect(row.fields).toEqual([
            { name: 'baseSettings.queryLimit', label: 'Query Limit', helpText: 'The number of max queries as specified by the respective unit that Prowlarr will allow to the site' },
            { name: 'setting1', label: 'Setting 1', value: 0, selectOptions: [{ value: 0, name: 'Option 1', order: 0, hint: '' }] },
            { name: 'setting2', label: 'Setting 2', helpText: 'A setting of this definition.', value: 'Value 2' },
            { name: 'setting3', label: 'Setting 3', helpTextWarning: 'A warning about this setting.', helpLink: 'https://indexer.example.test/', value: 1 }
        ]);
    });

    it('leave a Newznab indexer settings and standard categories as they are, and its own categories neutral', () => {
        const fields = [{ name: 'apiPath', label: 'API Path', value: '/api' }, { name: 'categories', label: 'Categories', value: [2000] }];
        const row = anonymiseProwlarrIndexer(
            {
                implementation: 'Newznab',
                name: 'x',
                fields,
                capabilities: { categories: [{ id: 2000, name: 'Movies', subCategories: [{ id: 2040, name: 'Movies/HD' }] }, { id: 102040, name: 'Site HD Movies' }] }
            },
            0
        );
        expect(row.fields).toEqual(fields);
        expect(row.capabilities).toEqual({
            categories: [{ id: 2000, name: 'Movies', subCategories: [{ id: 2040, name: 'Movies/HD' }] }, { id: 100001, name: 'Category 100001' }]
        });
    });

    it('replace host names and private IPv4 addresses directly while keeping documentation IP literals', () => {
        const hosts = ['my-server:9696', '192.0.2.10:9696', '[2001:db8::1]:9696', '2001:db8::1', '192.0.2.10', '10.0.0.4', '192.168.1.5:9696'];
        const body = anonymiseProwlarrIndexerStats({ hosts: hosts.map(host => ({ host })) }) as { hosts: { host: string }[] };
        expect(body.hosts.map(h => h.host)).toEqual([
            'service.example.test',
            '192.0.2.10:9696',
            '[2001:db8::1]:9696',
            '2001:db8::1',
            '192.0.2.10',
            '192.0.2.10',
            '192.0.2.10:9696'
        ]);
    });

    // A public address is a real machine: the capture's redaction only rewrites private ones.
    it('replace a public address in either Prowlarr host field with a documentation one, port kept', () => {
        const stats = anonymiseProwlarrIndexerStats({ hosts: [{ host: '8.8.4.4' }, { host: '8.8.4.4:9696' }, { host: '[2606:4700::1111]:9696' }] }) as { hosts: { host: string }[] };
        expect(stats.hosts.map(h => h.host)).toEqual(['203.0.113.10', '203.0.113.10:9696', '[2001:db8::10]:9696']);
        const history = anonymiseProwlarrHistory({ records: [{ data: { host: '2606:4700::1111' } }] });
        expect(history).toEqual({ records: [{ data: { host: '2001:db8::10' } }] });
    });

    it('replace every IPv6 host outside the documentation range whole, zone and embedded IPv4 included', () => {
        const hosts = ['fe80::1%eth0', '[fe80::1%25eth0]:9696', '::ffff:192.168.1.5', 'fd00::5', '::1', '2001:db8::7', '2001:db8::7%eth0', '2001:db8::198.51.100.9'];
        const stats = anonymiseProwlarrIndexerStats({ hosts: hosts.map(host => ({ host })) }) as { hosts: { host: string }[] };
        expect(stats.hosts.map(h => h.host)).toEqual(['2001:db8::10', '[2001:db8::10]:9696', '2001:db8::10', '2001:db8::10', '2001:db8::10', '2001:db8::7', '2001:db8::10', '2001:db8::10']);
    });

    it('neutralise what was typed into a definition own settings, credentials as the redaction placeholder, and keep it on a second pass', () => {
        const once = anonymiseProwlarrIndexer(
            {
                implementation: 'Cardigann',
                name: 'x',
                fields: [
                    { name: 'cookie', type: 'textbox', value: 'session=abc123' },
                    { name: 'siteKey', type: 'password', privacy: 'password', value: 'k' },
                    { name: 'apiHost', type: 'textbox', value: 'api.some-real-site.example' },
                    { name: 'freeleech', type: 'checkbox', value: true },
                    { name: 'notice', type: 'info', value: 'Some Real Site help' },
                    { name: 'empty', type: 'textbox', value: '' }
                ]
            },
            0
        );
        const values = ['__REDACTED__', '__REDACTED__', 'Value 3', true, 'Information this indexer shows in Prowlarr.', ''];
        expect((once.fields as { value: unknown }[]).map(f => f.value)).toEqual(values);
        // A recapture checked against its own output: the names that told these apart are gone by now.
        expect(anonymiseProwlarrIndexer(once, 0)).toEqual(once);
        const named = anonymiseProwlarrIndexer({ implementation: 'Cardigann', name: 'x', fields: [{ name: 'info_extra', type: 'textbox', value: 'Some Real Site help' }] }, 0);
        expect(anonymiseProwlarrIndexer(named, 0)).toEqual(named);
    });

    it('replace any non-empty additionalParameters string whole rather than parsing query spellings', () => {
        for (const value of [
            '?apikey=0123abcd&q=keep',
            'foo?passkey=zz',
            '&extended=1&apikey=0123abcd&passkey=zz&api%6Bey=enc&passwd=p&secret=two words&accessToken=t"x&q=keep'
        ]) {
            const row = anonymiseProwlarrIndexer({ implementation: 'Newznab', name: 'x', fields: [{ name: 'additionalParameters', value }] }, 0);
            expect(row.fields).toEqual([{ name: 'additionalParameters', value: '__REDACTED__' }]);
            expect(anonymiseProwlarrIndexer(row, 0)).toEqual(row);
        }
        const empty = anonymiseProwlarrIndexer({ implementation: 'Newznab', name: 'x', fields: [{ name: 'additionalParameters', value: '' }] }, 0);
        expect(empty.fields).toEqual([{ name: 'additionalParameters', value: '' }]);
    });

    it('name a built-in indexer implementation generically, and leave the generic ones', () => {
        const row = anonymiseProwlarrIndexer({ implementation: 'SomeRealSite', implementationName: 'Some Real Site', configContract: 'SomeRealSiteSettings', name: 'x', fields: [] }, 0);
        expect(row).toMatchObject({ implementation: 'Indexer', implementationName: 'Indexer', configContract: 'IndexerSettings' });
        expect(anonymiseProwlarrIndexer(row, 0)).toEqual(row);
        for (const implementation of ['Newznab', 'Torznab', 'Cardigann']) {
            const generic = { implementation, implementationName: implementation, configContract: `${implementation}Settings`, name: 'x', fields: [] };
            expect(anonymiseProwlarrIndexer(generic, 0)).toMatchObject({ implementation, implementationName: implementation, configContract: `${implementation}Settings` });
        }
    });

    it('give an indexer in the stats the name the indexer list gave it, by id, and number the rest after them', () => {
        const list = [{ id: 21 }, { id: 8 }];
        const body = captureProwlarrIndexerStats(
            { indexers: [{ indexerId: 8, indexerName: 'Some Real Site' }, { indexerId: 99, indexerName: 'Gone Site' }, { indexerId: 21, indexerName: 'Other Site' }] },
            new Map<string, unknown>([['indexer', list]])
        );
        expect(body).toEqual({
            indexers: [{ indexerId: 8, indexerName: 'Indexer 2' }, { indexerId: 99, indexerName: 'Indexer 3' }, { indexerId: 21, indexerName: 'Indexer 1' }]
        });
    });

    it('replace a history row search link whole, key and all, and the host that asked', () => {
        const body = anonymiseProwlarrHistory({
            page: 1,
            records: [
                { id: 1, data: { url: 'https://some-real-site.example/api?t=search&apikey=0123abcd', host: 'my-server', query: 'Some Library Title 2024' } },
                { id: 2, data: { host: '192.0.2.10' } },
                { id: 3 },
                { id: 4, eventType: 'releaseGrabbed', data: { grabTitle: 'Some.Library.Title.2024.1080p-GRP', infoUrl: 'https://some-real-site.example/details/1' } }
            ]
        });
        expect(body).toEqual({
            page: 1,
            records: [
                { id: 1, data: { url: 'https://indexer.example.test/', host: 'service.example.test', query: 'Title 1' } },
                { id: 2, data: { host: '192.0.2.10' } },
                { id: 3 },
                { id: 4, eventType: 'releaseGrabbed', data: { grabTitle: 'Release.4.1080p.WEB-DL.x264-GROUP', infoUrl: 'https://indexer.example.test/' } }
            ]
        });
    });

    it('replace the indexer names and host names in indexer stats', () => {
        expect(
            anonymiseProwlarrIndexerStats({
                indexers: [{ indexerId: 20, indexerName: 'Some Real Site' }, { indexerId: 8, indexerName: 'Other Site' }],
                userAgents: [{ userAgent: 'Radarr' }],
                hosts: [{ host: 'my-server' }, { host: '192.0.2.10' }]
            })
        ).toEqual({
            indexers: [{ indexerId: 20, indexerName: 'Indexer 1' }, { indexerId: 8, indexerName: 'Indexer 2' }],
            userAgents: [{ userAgent: 'Radarr' }],
            hosts: [{ host: 'service.example.test' }, { host: '192.0.2.10' }]
        });
    });
});

describe('the other anonymisers', () => {
    it('name a blocklist row indexer by placeholder, rows from one indexer alike', () => {
        const body = anonymiseArrBlocklist({
            records: [{ indexer: 'Some Real Site (Prowlarr)' }, { indexer: 'Other Site (Prowlarr)' }, { indexer: 'Some Real Site (Prowlarr)' }, { id: 4 }]
        });
        expect(body).toEqual({
            records: [{ indexer: 'Indexer 1 (Prowlarr)' }, { indexer: 'Indexer 2 (Prowlarr)' }, { indexer: 'Indexer 1 (Prowlarr)' }, { id: 4 }]
        });
    });

    it('rename each SABnzbd news server and the host a connection warning quotes', () => {
        expect(anonymiseSabnzbdServerStats({ total: 1, servers: { 'news.some-provider.example': { total: 1 }, 'news2.example.test': { total: 2 } } })).toEqual({
            total: 1,
            servers: { 'news1.example.test': { total: 1 }, 'news2.example.test': { total: 2 } }
        });
        expect(
            anonymiseSabnzbdWarnings({
                warnings: [{ text: 'Connection refused 22@news.some-provider.example:563 (news.some-provider.example)' }, { text: 'Import of Some.Release.mkv failed' }]
            })
        ).toEqual({
            warnings: [{ text: 'Connection refused 22@news1.example.test:563 (news1.example.test)' }, { text: 'Import of Some.Release.mkv failed' }]
        });
    });

    it('rename a news server in any wording a warning uses, as server_stats numbered it', () => {
        const stats = { servers: { 'news.first-provider.example': {}, 'eu.news.second-provider.example': {} } };
        expect(
            anonymiseSabnzbdWarnings(
                {
                    warnings: [
                        { text: 'Login failed for eu.news.second-provider.example' },
                        { text: 'Server news.first-provider.example will be ignored for 10 minutes' },
                        { text: 'Cannot connect to server news.first-provider.example [Failed to resolve news.first-provider.example]' },
                        { text: 'Connection refused 3@news.gone-provider.example:563 (news.gone-provider.example)' },
                        { text: 'Connection refused 4@old.news.first-provider.example:563 (old.news.first-provider.example)' },
                        { text: 'Connection refused 5@news.first-provider.example:563 (news.gone-provider.example)' },
                        { text: 'Login failed for old.news.first-provider.example' }
                    ]
                },
                stats
            )
        ).toEqual({
            warnings: [
                { text: 'Login failed for news2.example.test' },
                { text: 'Server news1.example.test will be ignored for 10 minutes' },
                { text: 'Cannot connect to server news1.example.test [Failed to resolve news1.example.test]' },
                { text: 'Connection refused 3@news1.example.test:563 (news1.example.test)' },
                { text: 'Connection refused 4@news1.example.test:563 (news1.example.test)' },
                { text: 'Connection refused 5@news1.example.test:563 (news1.example.test)' },
                // A server no longer in server_stats is unknown outside the connection-failure
                // wording, and is left whole rather than cut down to a placeholder with a label on.
                { text: 'Login failed for old.news.first-provider.example' }
            ]
        });
    });

    it('rename an IP literal in a connection failure for a server server_stats does not list', () => {
        const body = anonymiseSabnzbdWarnings(
            { warnings: [{ text: 'Connection refused 22@2001:db8:77::5:563 (2001:db8:77::5)' }, { text: 'Connection refused 23@198.51.100.9:119 (198.51.100.9)' }, { text: 'Connection refused 24@fe80::1%eth0:563 (fe80::1%eth0)' }, { text: 'Connection refused 25@fe80::1%my_nic:563 (fe80::1%my_nic)' }] },
            { servers: {} }
        );
        expect(body).toEqual({
            warnings: [{ text: 'Connection refused 22@news1.example.test:563 (news1.example.test)' }, { text: 'Connection refused 23@news1.example.test:119 (news1.example.test)' }, { text: 'Connection refused 24@news1.example.test:563 (news1.example.test)' }, { text: 'Connection refused 25@news1.example.test:563 (news1.example.test)' }]
        });
    });

    it('give the warnings the aliases server_stats got, as the capture runs them', () => {
        const rawStats = { servers: { 'news.first-provider.example': {}, 'eu.news.second-provider.example': {} } };
        const stats = anonymiseSabnzbdServerStats(rawStats) as { servers: Record<string, unknown> };
        const warnings = captureSabnzbdWarnings(
            { warnings: [{ text: 'Login failed for eu.news.second-provider.example' }] },
            new Map<string, unknown>([['server-stats', rawStats]])
        );
        expect(Object.keys(stats.servers)).toEqual(['news1.example.test', 'news2.example.test']);
        expect(warnings).toEqual({ warnings: [{ text: 'Login failed for news2.example.test' }] });
    });

    // capture-fixtures.ts cannot be imported (it loads the config), so this reads it:
    // each endpoint these anonymisers exist for is registered with its anonymiser.
    it('register every endpoint with its anonymiser in the capture script', () => {
        const source = readFileSync(join(import.meta.dirname, '..', 'scripts', 'capture-fixtures.ts'), 'utf8');
        const registered = (line: string): number => source.split(line).length - 1;
        expect(registered("{ name: 'blocklist', path: '/api/v3/blocklist?page=1&pageSize=10', anonymise: anonymiseArrBlocklist },")).toBe(2);
        expect(registered("{ name: 'indexerstats', path: '/api/v1/indexerstats', anonymise: captureProwlarrIndexerStats },")).toBe(1);
        expect(registered("{ name: 'history', path: '/api/v1/history?pageSize=20', anonymise: anonymiseProwlarrHistory },")).toBe(1);
        expect(registered("{ name: 'indexer', path: '/api/v1/indexer', anonymise: anonymiseProwlarrIndexers },")).toBe(1);
        expect(registered("{ name: 'system-info', path: '/System/Info', anonymise: anonymiseJellyfinSystemInfo },")).toBe(1);
        expect(registered("emby: scrubbed([\n        { name: 'system-info', path: '/System/Info' },")).toBe(1);
        expect(registered("{ name: 'configuration-seeker', path: '/api/configuration/seeker', anonymise: anonymiseCleanuparrSeeker },")).toBe(1);
        // No other capture of these endpoints goes around them.
        expect(source.match(/\{ name: '(?:indexerstats|system-info|configuration-seeker|server-stats|warnings)'/g)).toHaveLength(6);
        expect(source.match(/path: '\/api\/v1\/history/g)).toHaveLength(1);
    });

    // capture-fixtures.ts cannot be imported (it loads the config), so this reads it:
    // the warnings must go through fetchSabnzbdWarnings + captureSabnzbdWarnings after server_stats,
    // and get_config must never be registered as a fixture-writing endpoint.
    it('wire the SABnzbd warnings to server_stats and in-memory server config without writing config to disk', () => {
        const source = readFileSync(join(import.meta.dirname, '..', 'scripts', 'capture-fixtures.ts'), 'utf8');
        const stats = source.indexOf("{ name: 'server-stats', path: '/api?mode=server_stats&output=json', anonymise: anonymiseSabnzbdServerStats }");
        const warnings = source.indexOf("{ name: 'warnings', fetch: fetchSabnzbdWarnings, anonymise: captureSabnzbdWarnings }");
        expect(stats).toBeGreaterThan(-1);
        expect(warnings).toBeGreaterThan(stats);
        expect(source).not.toContain('mode=get_config');
        // The loop keeps each raw response before it anonymises the next, and hands them on.
        const kept = source.indexOf('soFar.set(endpoint.name, raw);');
        const handed = source.indexOf('endpoint.anonymise(raw, soFar)');
        expect(kept).toBeGreaterThan(-1);
        expect(handed).toBeGreaterThan(kept);
        expect(source.match(/endpoint\.anonymise\(/g)).toHaveLength(1);
    });

    it('name a Cleanuparr instance by its type, numbered only when a type repeats', () => {
        expect(
            anonymiseCleanuparrSeeker({
                instances: [
                    { instanceName: '[my-prefix] Sonarr', instanceType: 'Sonarr' },
                    { instanceName: 'Movies HD', instanceType: 'Radarr' },
                    { instanceName: 'Movies 4K', instanceType: 'Radarr' }
                ]
            })
        ).toEqual({
            instances: [
                { instanceName: 'Sonarr', instanceType: 'Sonarr' },
                { instanceName: 'Radarr 1', instanceType: 'Radarr' },
                { instanceName: 'Radarr 2', instanceType: 'Radarr' }
            ]
        });
    });

    it('replace the Jellyfin server name', () => {
        expect(anonymiseJellyfinSystemInfo({ ServerName: 'my-server', Version: '10.10.0' })).toEqual({ ServerName: 'service.example.test', Version: '10.10.0' });
    });
});

// One placeholder is one indexer: the stats and the list agree by id.
describe('the committed Prowlarr fixtures', () => {
    it('name each indexer the same in the list and the stats', () => {
        const list = fixture('prowlarr/indexer.json') as { id: number; name: string }[];
        const stats = fixture('prowlarr/indexerstats.json') as { indexers: { indexerId: number; indexerName: string }[] };
        const byId = new Map(list.map(row => [row.id, row.name]));
        for (const row of stats.indexers) {
            if (byId.has(row.indexerId)) expect(row.indexerName, String(row.indexerId)).toBe(byId.get(row.indexerId));
        }
        expect(stats.indexers.some(row => byId.has(row.indexerId))).toBe(true);
    });
});

/**
 * Each committed fixture is exactly what its anonymiser writes: running it
 * again changes nothing. A value the capture would have replaced fails here.
 */
describe('the committed fixtures', () => {
    it.each([
        ['prowlarr/indexer.json', anonymiseProwlarrIndexers],
        ['prowlarr/indexerstats.json', (b: unknown) => anonymiseProwlarrIndexerStats(b, fixture('prowlarr/indexer.json'))],
        ['prowlarr/history.json', anonymiseProwlarrHistory],
        ['radarr/blocklist.json', anonymiseArrBlocklist],
        ['sonarr/blocklist.json', anonymiseArrBlocklist],
        ['sabnzbd/server-stats.json', anonymiseSabnzbdServerStats],
        ['sabnzbd/warnings.json', (b: unknown) => anonymiseSabnzbdWarnings(b, fixture('sabnzbd/server-stats.json'))],
        ['cleanuparr/2.10.12/configuration-seeker.json', anonymiseCleanuparrSeeker],
        ['jellyfin/system-info.json', anonymiseJellyfinSystemInfo]
    ] as const)('%s is what the capture writes', (path, anonymise) => {
        const body = fixture(path);
        expect(anonymise(body)).toEqual(body);
    });
});

describe('SABnzbd server config join in memory (#39)', () => {
    it('extracts only server names, hosts, ports and displaynames from get_config&section=servers, dropping credentials', () => {
        const servers = sabnzbdServerHosts({
            config: {
                servers: [
                    { name: 'news.old-one.example', displayname: 'My Provider EU', host: 'eu.edited-one.example', username: 'user1', password: 'secret-password', port: 563 },
                    { name: 'news.old-two.example', host: '[2001:2::1111]', username: 'user2', password: 'other-password' }
                ]
            }
        });
        expect(servers).toEqual([
            { name: 'news.old-one.example', host: 'eu.edited-one.example', port: 563, displayname: 'My Provider EU' },
            { name: 'news.old-two.example', host: '[2001:2::1111]' }
        ]);
        expect(JSON.stringify(servers)).not.toContain('user1');
        expect(JSON.stringify(servers)).not.toContain('secret-password');
    });

    it('supports object-keyed config.servers and rejects missing, malformed or hostless config entries', () => {
        expect(
            sabnzbdServerHosts({
                config: {
                    servers: {
                        'news.old.example': { host: 'news.current.example', password: 'secret' }
                    }
                }
            })
        ).toEqual([{ name: 'news.old.example', host: 'news.current.example' }]);
        expect(() => sabnzbdServerHosts({ status: false, error: 'not allowed' })).toThrow(/no config object/);
        expect(() => sabnzbdServerHosts({ config: {} })).toThrow(/no servers list/);
        expect(() => sabnzbdServerHosts({ config: { servers: [{ name: 'backup', address: 'news.current.example.test' }] } })).toThrow(/missing a host/);
        expect(() => sabnzbdServerHosts({ config: { servers: ['bad-entry'] } })).toThrow(/malformed server entry/);
    });

    it('scrubs warnings using the edited current host and displayname under the server_stats placeholder, and never stores config in captured', async () => {
        const rawStats = {
            servers: {
                'news.first-old.example': { total: 10 },
                'news.second-old.example': { total: 20 }
            }
        };
        const rawConfig = {
            config: {
                servers: [
                    { name: 'news.first-old.example', displayname: 'My Provider EU', host: 'eu.first-current.example.', username: 'u1', password: 'pw1' },
                    { name: 'news.second-old.example', displayname: 'Second Brand', host: 'us.second-current.example', username: 'u2', password: 'pw2' },
                    { name: 'backup-unused', host: 'backup.third-current.example', username: 'u3', password: 'pw3' }
                ]
            }
        };
        const rawWarnings = {
            warnings: [
                { type: 'WARNING', text: 'Login failed for us.second-current.example', time: 1700000001, origin: 'newswrapper.py10' },
                {
                    type: 'WARNING',
                    text: 'Connection refused 7@us.second-current.example:563 (us.second-current.example)',
                    time: 1700000002,
                    origin: 'newswrapper.py705'
                },
                { type: 'ERROR', text: 'Timeout on eu.first-current.example and news.first-old.example', time: 1700000003, origin: 'newswrapper.py20' },
                { type: 'WARNING', text: 'Server My Provider EU is expiring in 5 day(s)', time: 1700000004, origin: 'downloader.py:777' },
                { type: 'WARNING', text: 'Server Second Brand has used the specified quota', time: 1700000005, origin: 'downloader.py:780' },
                { type: 'WARNING', text: 'Server us.second-current.example reported: 481 account CANARY_USER rejected', time: 1700000006, origin: 'downloader.py:777' },
                { type: 'WARNING', text: 'Certificate mismatch on backup.third-current.example', time: 1700000007, origin: 'host.example.test' }
            ]
        };

        const requested: string[] = [];
        const http = {
            async get<T>(path: string): Promise<T> {
                requested.push(path);
                if (path === SABNZBD_SERVERS_CONFIG_PATH) return rawConfig as T;
                if (path === SABNZBD_WARNINGS_PATH) return rawWarnings as T;
                throw new Error(`unexpected path: ${path}`);
            }
        };

        const captured = new Map<string, unknown>([['server-stats', rawStats]]);
        const fetched = await fetchSabnzbdWarnings(http, captured);
        expect(requested).toEqual([SABNZBD_SERVERS_CONFIG_PATH, SABNZBD_WARNINGS_PATH]);
        expect(fetched).toEqual({ path: SABNZBD_WARNINGS_PATH, body: rawWarnings });
        // Neither the server config nor credentials are stored in the captured map.
        expect([...captured.keys()]).toEqual(['server-stats']);
        expect(JSON.stringify([...captured.values()])).not.toContain('pw1');

        captured.set('warnings', fetched.body);
        const scrubbed = captureSabnzbdWarnings(fetched.body, captured);
        expect(scrubbed).toEqual({
            warnings: [
                { type: 'WARNING', text: 'Login failed for news2.example.test', time: 1700000001, origin: 'newswrapper.py10' },
                {
                    type: 'WARNING',
                    text: 'Connection refused 7@news2.example.test:563 (news2.example.test)',
                    time: 1700000002,
                    origin: 'newswrapper.py705'
                },
                { type: 'ERROR', text: 'Timeout on news1.example.test and news1.example.test', time: 1700000003, origin: 'newswrapper.py20' },
                { type: 'WARNING', text: 'Server news1.example.test is expiring in 5 day(s)', time: 1700000004, origin: 'downloader.py:777' },
                { type: 'WARNING', text: 'Server news2.example.test has used the specified quota', time: 1700000005, origin: 'downloader.py:780' },
                { type: 'WARNING', text: 'Server news2.example.test reported: 481 (provider response redacted)', time: 1700000006, origin: 'downloader.py:777' },
                { type: 'WARNING', text: 'Certificate mismatch on news3.example.test', time: 1700000007, origin: 'unknown' }
            ]
        });
    });

    it('handles host:port server names, placeholder pre-reservation, IPv6 hosts, alias collisions, and stray IPv6 with embedded IPv4', () => {
        const stats = { servers: { 'news.old-provider.example:563': { total: 10 }, '2001': { total: 5 } } };
        const servers = [
            { name: 'news.old-provider.example:563', host: 'eu.new-provider.example' },
            { name: '2001', host: '[2001:2::1111]' },
            { name: 'unused', host: 'a.unused.example' },
            { name: 'news3.example.test', host: 'b.reserved.example' }
        ];
        const out = anonymiseSabnzbdWarnings(
            {
                warnings: [
                    { text: 'Connection refused 7@news.old-provider.example:563 (news.old-provider.example)' },
                    { text: 'Login failed for news.old-provider.example' },
                    { text: 'Timeout on sub.news.old-provider.example:563' },
                    { text: 'Peer [2001:2::9999] and 2001:2::1:198.18.0.1 and ::ffff:198.18.0.1%my_secret_nic' },
                    { text: 'Error in std::bad_alloc or Foo::beef on a.unused.example and b.reserved.example' }
                ]
            },
            stats,
            servers
        );
        expect(out).toEqual({
            warnings: [
                // In JS objects, integer-like key `2001` iterates before string keys, so `news.old-provider.example:563` is news2.
                { text: 'Connection refused 7@news2.example.test:563 (news2.example.test)' },
                { text: 'Login failed for news2.example.test' },
                { text: 'Timeout on sub.news.old-provider.example:563' },
                { text: 'Peer [2001:db8::10] and 2001:db8::10 and 2001:db8::10' },
                { text: 'Error in std::bad_alloc or Foo::beef on news4.example.test and news3.example.test' }
            ]
        });
        // Second pass with server named `2001` does not corrupt `2001:db8::10`.
        expect(anonymiseSabnzbdWarnings(out, stats, servers)).toEqual(out);
    });

    it('lets a server current host take precedence when it matches another server old name, and scrubs IPv6 hosts', () => {
        const stats = { servers: { 'a.old.example': {}, 'b.shared.example': {} } };
        const servers = [
            { name: 'a.old.example', host: 'b.shared.example' },
            { name: 'b.shared.example', host: '[2001:2::1111]' }
        ];
        const out = anonymiseSabnzbdWarnings(
            {
                warnings: [
                    { text: 'Auth failed for b.shared.example' },
                    { text: 'Timeout on 2001:2::1111 and [2001:2::1111]' },
                    { text: 'Old notice for a.old.example' }
                ]
            },
            stats,
            servers
        );
        expect(out).toEqual({
            warnings: [
                { text: 'Auth failed for news1.example.test' },
                { text: 'Timeout on news2.example.test and news2.example.test' },
                { text: 'Old notice for news1.example.test' }
            ]
        });
    });

    it('fails fetchSabnzbdWarnings if get_config&section=servers fails so capture skips rather than leaking', async () => {
        const http = {
            async get<T>(path: string): Promise<T> {
                if (path === SABNZBD_SERVERS_CONFIG_PATH) throw new Error('HTTP 403');
                return { warnings: [] } as T;
            }
        };
        await expect(fetchSabnzbdWarnings(http, new Map())).rejects.toThrow('HTTP 403');
    });

    it('scrubs thread-colon, localized provider text, short displaynames, IPv6 zones/ports, numeric server collisions and unconfigured hosts', () => {
        const stats = { servers: { 'old.example.test': { total: 10 }, '563': { total: 5 }, '10': { total: 2 } } };
        const servers = [
            { name: 'old.example.test', host: 'new.example.test', displayname: 'EU' },
            { name: '563', host: '2001:2::1' },
            { name: '10', host: 'third.example.test' },
            { name: 'news1.example.test', host: 'fourth.example.test' }
        ];
        const out = anonymiseSabnzbdWarnings(
            {
                warnings: [
                    { text: 'Thread 3@new.example.test:119: login failed' },
                    { text: 'Server new.example.testrapporteerde: 481 Authentication failed for user1' },
                    { text: 'Le serveur new.example.test a indiqué : 481 Authentication failed for user1' },
                    { text: 'Server new.example.test reported: 502-user1-fixture' },
                    { text: 'Server new.example.test reported: Account user1 suspended' },
                    { text: 'Server EU has used the specified quota' },
                    { text: 'Connect failed [2001:2::1%fixture_iface]:563 and 2001:2::1:c612' },
                    { text: 'Peer 2001:2::abcd and 2001:2::1: connection refused and 2001:2:1:2:3:4:5:6:563 failed and 2001:2::198.18.0.1:563' },
                    { text: 'Connection refused 2@gone.provider.example:563 () and 5@gone.provider.example: Onbekende statuscode' },
                    { text: 'Server gone.provider.example wordt gedurende 15 minuten genegeerd' },
                    { text: 'Connection refused 7@old.example.test:563 (canon.provider.example)' },
                    { text: 'Alias check: old.example.test vs fourth.example.test' }
                ]
            },
            stats,
            servers
        ) as { warnings: Array<{ text: string }> };

        const texts = out.warnings.map(w => w.text);
        const joined = texts.join('\n');
        for (const leaked of [
            'new.example.test',
            'old.example.test',
            'fourth.example.test',
            'gone.provider.example',
            'canon.provider.example',
            'user1',
            'fixture_iface',
            '2001:2::',
            '198.18.0.1',
            'c612',
            'Server EU'
        ]) {
            expect(joined).not.toContain(leaked);
        }
        // In JS objects, numeric keys `10` and `563` iterate before string key `old.example.test`,
        // so `10` -> news1, `563` -> news2, `old.example.test` -> news3, config-only `news1.example.test` -> news4.
        expect(texts[0]).toBe('Thread 3@news3.example.test:119: login failed');
        expect(texts[1]).toBe('Server news3.example.testrapporteerde: 481 (provider response redacted)');
        expect(texts[2]).toBe('Le serveur news3.example.test a indiqué : 481 (provider response redacted)');
        expect(texts[3]).toBe('Server news3.example.test reported: 502 (provider response redacted)');
        expect(texts[4]).toBe('Server news3.example.test reported: (provider response redacted)');
        expect(texts[5]).toBe('Server news3.example.test has used the specified quota');
        expect(texts[6]).toBe('Connect failed news2.example.test:563 and 2001:db8::10');
        expect(texts[7]).toBe('Peer 2001:db8::10 and news2.example.test: connection refused and [2001:db8::10]:563 failed and [2001:db8::10]:563');
        expect(texts[8]).toBe('Connection refused 2@news1.example.test:563 () and 5@news1.example.test: Onbekende statuscode');
        expect(texts[9]).toBe('Server news1.example.test wordt gedurende 15 minuten genegeerd');
        expect(texts[10]).toBe('Connection refused 7@news3.example.test:563 (news3.example.test)');
        expect(texts[11]).toBe('Alias check: news3.example.test vs news4.example.test');
        // Second pass with numeric server names `10` and `563` must be strictly idempotent.
        expect(anonymiseSabnzbdWarnings(out, stats, servers)).toEqual(out);

        // Configured host token `10` must not rewrite `2001:db8::10` on a second pass.
        const tenHost = [{ name: 'ten-host', host: '10' }];
        const tenOnce = anonymiseSabnzbdWarnings({ warnings: [{ text: 'Peer 2001:2::abcd' }] }, { servers: {} }, tenHost);
        expect(tenOnce).toEqual({ warnings: [{ text: 'Peer 2001:db8::10' }] });
        expect(anonymiseSabnzbdWarnings(tenOnce, { servers: {} }, tenHost)).toEqual(tenOnce);
    });

    it('scrubs bracketed login errors, multi-port shared hosts, unbracketed IPv6 threads, localized old hosts, zones and short displaynames', () => {
        const stats = { servers: { first: { total: 10 }, second: { total: 20 }, v6srv: { total: 5 }, '10': { total: 1 } } };
        const servers = [
            { name: 'first', host: 'edge.example.test', port: 119, displayname: 'EU' },
            { name: 'second', host: 'edge.example.test', port: 563, displayname: 'eu' },
            { name: 'v6srv', host: '2001:2::1', displayname: 'A' },
            { name: '10', host: 'other.example.test' },
            { name: 'upper-placeholder', host: 'NEWS9.EXAMPLE.TEST' }
        ];
        const out = anonymiseSabnzbdWarnings(
            {
                warnings: [
                    { text: 'Failed login for server edge.example.test [481 Authentication failed for user1]' },
                    { text: 'Connection refused 3@edge.example.test:119 () and 4@edge.example.test:563 ()' },
                    { text: 'Connection refused 3@2001:2::1:65535 (2001:2::1)' },
                    { text: 'Connection refused 3@2001:2::1:563: timeout' },
                    { text: 'Thread 3@2001:2::9999:563: login failed' },
                    { text: 'Peer 2001:2::1:failed and host:2001:2::1 and fe80::1%my_secret_nic:563 and ::ffff:c612:102:65535.' },
                    { text: 'Thread 3@edge.example.test:563: 481 Authentication failed for user1' },
                    { text: 'Server edge.example.test:563 reported: 481 Authentication failed for user1' },
                    { text: 'Server edge.example.test hat folgende Meldung des Anbieters zurückgegeben: 481 user1' },
                    { text: 'Server A has used the specified quota; Server EU vs Server eu; ignored for 10 minutes' },
                    { text: 'Server 198.18.7.7 reported: 481 Authentication failed for user1' },
                    { text: 'Server oldnntp reported: 481 Authentication failed for user1' },
                    { text: 'Error en inicio de conexion a servidor gone.old-provider.example [481 user1]' },
                    { text: 'Blad z serwerem gone.old-provider.example i серверу gone.old-provider.example 服务器 gone.old-provider.example' },
                    { text: 'gone.old-provider.example sunucusu şunu bildirdi: 481 user1' },
                    { text: '5@edge.example.test: Received unknown status code 430 for article part1of9.AbC@ngPost.realposter.example' },
                    { text: 'See https://sabnzbd.org/certificate-errors' }
                ]
            },
            stats,
            servers
        ) as { warnings: Array<{ text: string }> };

        const texts = out.warnings.map(w => w.text);
        const joined = texts.join('\n');
        for (const leaked of [
            'edge.example.test',
            'user1',
            '2001:2::',
            'my_secret_nic',
            'c612:102',
            '198.18.7.7',
            'oldnntp',
            'gone.old-provider.example',
            'realposter.example',
            'Server A ',
            'Server EU',
            'Server eu'
        ]) {
            expect(joined).not.toContain(leaked);
        }
        // In JS objects, numeric key `10` iterates first -> news1, `first` -> news2, `second` -> news3, `v6srv` -> news4.
        expect(texts[0]).toBe('Failed login for server news2.example.test [481 (provider response redacted)]');
        expect(texts[1]).toBe('Connection refused 3@news2.example.test:119 () and 4@news3.example.test:563 ()');
        expect(texts[2]).toBe('Connection refused 3@news4.example.test:65535 (news4.example.test)');
        expect(texts[3]).toBe('Connection refused 3@news4.example.test:563: timeout');
        expect(texts[4]).toBe('Thread 3@news1.example.test:563: login failed');
        expect(texts[5]).toBe('Peer news4.example.test:failed and host:news4.example.test and [2001:db8::10]:563 and [2001:db8::10]:65535.');
        expect(texts[6]).toBe('Thread 3@news3.example.test:563: 481 (provider response redacted)');
        expect(texts[7]).toBe('Server news3.example.test:563 reported: 481 (provider response redacted)');
        expect(texts[8]).toBe('Server news2.example.test hat folgende Meldung des Anbieters zurückgegeben: 481 (provider response redacted)');
        expect(texts[9]).toBe('Server news4.example.test has used the specified quota; Server news2.example.test vs Server news3.example.test; ignored for 10 minutes');
        expect(texts[10]).toBe('Server news1.example.test reported: 481 (provider response redacted)');
        expect(texts[11]).toBe('Server news1.example.test reported: 481 (provider response redacted)');
        expect(texts[12]).toBe('Error en inicio de conexion a servidor news1.example.test [481 (provider response redacted)]');
        expect(texts[14]).toBe('news1.example.test sunucusu şunu bildirdi: 481 (provider response redacted)');
        expect(texts[15]).toBe('5@news2.example.test: Received unknown status code 430 for article <message-id@example.test>');
        expect(texts[16]).toBe('See https://sabnzbd.org/certificate-errors');
        expect(anonymiseSabnzbdWarnings(out, stats, servers)).toEqual(out);

        // R4 regressions: German no-space parens, Dutch angle-bracket message-id, trailing-dot shared-host port,
        // repeated untrusted-cert host, IPv6 `::` tail, Turkish IPv6, Unicode hostname, and trailing-dot boundary.
        const r4 = anonymiseSabnzbdWarnings(
            {
                warnings: [
                    { text: 'Verbindung fehlgeschlagen: timeout 3@edge.example.test:563(canonical.example.test)' },
                    { text: 'Onbekende statuscode 430 voor artikel <part123@poster.example.test>' },
                    { text: 'Connection refused 3@edge.example.test.:563 (edge.example.test.)' },
                    { text: "Server news.midprov.example uses an untrusted certificate [certificate verify failed: Hostname mismatch, certificate is not valid for 'news.midprov.example'. (_ssl.c:1006)]" },
                    { text: 'Server 2001:2:: reported: 481 Authentication failed for user1' },
                    { text: '2001:2::1 sunucusu şunu bildirdi: 481 user1' },
                    { text: 'Server ñews.provider.example falló' },
                    { text: 'Peer edge.example.test.invalid and socket=2001:2:0:1:0:2:0:3:563:bad and 2001:2::9:99999' },
                    { text: 'Failed to connect: timeout 3@edge.example.test:563 (ñews.example.test)' },
                    { text: 'Peer 0:0:0::0:ffff:c612:1:563:bad and 2001:2::198.18.0.1:563:bad' },
                    { text: "Server news.midprov.example:563 uses an untrusted certificate [certificate verify failed: Hostname mismatch, certificate is not valid for 'news.midprov.example'. (_ssl.c:1006)]" },
                    { text: 'Server news.provider.example. reported: 481 Authentication failed for user1' },
                    { text: 'Server ::ffff:198.18.0.1 reported: 481 Authentication failed for user1' },
                    { text: '2001:2::198.18.0.1 sunucusu şunu bildirdi: 481 user1' },
                    { text: '3@::ffff:198.18.0.1:563: 481 Authentication failed for user1' },
                    { text: 'Server mynas will be ignored for 10 minutes' },
                    { text: 'Failed to connect: timeout 3@edge.example.test:563 (n\u0303ews.example.test)' },
                    { text: 'Cannot reach server 2001:2::1.' },
                    { text: 'Encoded https%3A%2F%2Fuser1%3Aexample-password%40tracker.example.test%2Fannounce%3Fpasskey%3Ddemo-secret' }
                ]
            },
            stats,
            servers
        ) as { warnings: Array<{ text: string }> };
        const r4Texts = r4.warnings.map(w => w.text);
        const r4Joined = r4Texts.join('\n');
        for (const leaked of [
            'canonical.example.test',
            'part123@poster.example.test',
            'edge.example.test.:',
            'news.midprov.example',
            'news.provider.example',
            'user1',
            'example-password',
            'tracker.example.test',
            'demo-secret',
            '2001:2::',
            '2001:2:0:1',
            'c612:1',
            '198.18.0.1',
            '.18.0.1',
            'ñews.provider.example',
            'ñews.example.test',
            'n\u0303ews.example.test',
            'mynas'
        ]) {
            expect(r4Joined).not.toContain(leaked);
        }
        expect(r4Texts[0]).toBe('Verbindung fehlgeschlagen: timeout 3@news3.example.test:563(news3.example.test)');
        expect(r4Texts[1]).toBe('Onbekende statuscode 430 voor artikel <message-id@example.test>');
        expect(r4Texts[2]).toContain('3@news3.example.test:563 ');
        expect(r4Texts[2]).not.toContain('edge.example.test');
        expect(r4Texts[3]).toContain("not valid for 'news1.example.test'");
        expect(r4Texts[4]).toBe('Server news1.example.test reported: 481 (provider response redacted)');
        expect(r4Texts[5]).toBe('news4.example.test sunucusu şunu bildirdi: 481 (provider response redacted)');
        expect(r4Texts[6]).toBe('Server news1.example.test falló');
        // Trailing-dot alias `edge.example.test.` must not chop `edge.example.test.invalid`.
        expect(r4Texts[7]).toBe('Peer edge.example.test.invalid and socket=[2001:db8::10]:563:bad and 2001:db8::10:99999');
        expect(r4Texts[8]).toBe('Failed to connect: timeout 3@news3.example.test:563 (news3.example.test)');
        expect(r4Texts[9]).toBe('Peer [2001:db8::10]:563:bad and [2001:db8::10]:563:bad');
        expect(r4Texts[10]).toContain("not valid for 'news1.example.test'");
        expect(r4Texts[11]).toBe('Server news1.example.test reported: 481 (provider response redacted)');
        expect(r4Texts[12]).toBe('Server news1.example.test reported: 481 (provider response redacted)');
        expect(r4Texts[13]).toBe('news1.example.test sunucusu şunu bildirdi: 481 (provider response redacted)');
        expect(r4Texts[14]).toBe('3@news1.example.test:563: 481 (provider response redacted)');
        expect(r4Texts[15]).toBe('Server news1.example.test will be ignored for 10 minutes');
        expect(r4Texts[16]).toBe('Failed to connect: timeout 3@news3.example.test:563 (news3.example.test)');
        expect(r4Texts[17]).toBe('Cannot reach server news4.example.test.');
        expect(r4Texts[18]).toBe('Encoded https://indexer.example.test/');
        expect(anonymiseSabnzbdWarnings(r4, stats, servers)).toEqual(r4);

        // Single-label configured hosts (case-insensitive DNS, hex-like 4-char host `feed`, and Dutch `rapporteerde:`) preserve per-server aliases.
        const singleHostServers = [
            { name: 'old.example.test', host: 'edited', port: 563, displayname: 'apikey' },
            { name: 'second.example.test', host: 'feed', port: 563 },
            { name: 'third.example.test', host: 'eu', port: 563 }
        ];
        const singleHostStats = {
            servers: {
                'old.example.test': { total: 1 },
                'second.example.test': { total: 1 },
                'third.example.test': { total: 1 }
            }
        };
        const singleHostOut = anonymiseSabnzbdWarnings(
            {
                warnings: [
                    { text: 'Failed to connect to edited.' },
                    { text: 'Server editedrapporteerde: 481 Authentication failed for user1' },
                    { text: 'Server feedrapporteerde: 481 Authentication failed for user1' },
                    { text: 'TLS certificate rejected for EU.' },
                    { text: 'Authentication failed (apikey=demo-value)' }
                ]
            },
            singleHostStats,
            singleHostServers
        );
        expect(singleHostOut).toEqual({
            warnings: [
                { text: 'Failed to connect to news1.example.test.' },
                { text: 'Server news1.example.testrapporteerde: 481 (provider response redacted)' },
                { text: 'Server news2.example.testrapporteerde: 481 (provider response redacted)' },
                { text: 'TLS certificate rejected for news3.example.test.' },
                { text: 'Authentication failed (apikey=__REDACTED__)' }
            ]
        });
        expect(anonymiseSabnzbdWarnings(singleHostOut, singleHostStats, singleHostServers)).toEqual(singleHostOut);

        // server_stats preserves `articles_failed` and avoids case-insensitive slot collision.
        expect(
            anonymiseSabnzbdServerStats({
                total: 3,
                servers: {
                    'NEWS1.EXAMPLE.TEST': { total: 1, articles_failed: { '2026-01-01': 5 } },
                    'real.provider.example': { total: 2 }
                }
            })
        ).toEqual({
            total: 3,
            servers: {
                'NEWS1.EXAMPLE.TEST': { total: 1, articles_failed: { '2026-01-01': 5 } },
                'news2.example.test': { total: 2 }
            }
        });
    });
});

describe('allowlist hardening against unseen fields (#40)', () => {
    it('scrubs unseen Prowlarr indexer fields, custom standard-prefix names, category caps, shared renumbering, and non-string traps', () => {
        const out = anonymiseProwlarrIndexer(
            {
                implementation: 'Newznab',
                implementationName: 'LeakedSiteName',
                configContract: 'LeakedSiteSettings',
                protocol: 'custom-proto',
                privacy: 'secret-tier',
                language: 'en-myhost-privsite-1234',
                encoding: 'MyCustomEncoding',
                added: 'yesterday',
                unseenTopLevel: 'leaked-top-value',
                unseenSecretToken: 'live-token-xyz',
                capabilities: {
                    searchParams: ['q', 'leakedParam'],
                    unseenCap: 'leaked-cap',
                    categories: [
                        { id: 2000, name: 'CANARY_CATEGORY', description: 'Private site desc', subCategories: [] },
                        { id: 100555, name: 'Private Tracker HD', description: 'Private Tracker exclusive section', extra: 'leaked-cat' }
                    ]
                },
                fields: [
                    {
                        name: 'baseSettings.CANARY_NAME',
                        label: 'CANARY_LABEL',
                        helpText: 'CANARY_HELP'
                    },
                    {
                        name: 'categories',
                        label: 'PrivateTracker Categories',
                        helpText: 'Pick categories on PrivateTracker',
                        value: [2000, 100555, 100555],
                        selectOptions: [{ value: 100555, name: 'PrivateTracker VIP', hint: 'Invite only' }]
                    },
                    {
                        name: 'password',
                        type: 'password',
                        privacy: 'password',
                        value: 'Value 1'
                    },
                    {
                        name: 'customSelect',
                        type: 'select',
                        value: ['leaked-item-1', 'leaked-item-2'],
                        selectOptions: [{ value: 'tracker-slug', name: 'Tracker Label', hint: 'tracker hint', extra: 'leaked-opt' }],
                        unseenFieldKey: 'leaked-field-meta'
                    }
                ]
            },
            0
        );
        const text = JSON.stringify(out);
        for (const leaked of [
            'LeakedSite',
            'leaked-top',
            'live-token',
            'en-myhost',
            'leakedParam',
            'leaked-cap',
            'CANARY_',
            'Private Tracker',
            'PrivateTracker',
            'Invite only',
            'leaked-cat',
            'leaked-item',
            'tracker-slug',
            'leaked-opt',
            'leaked-field',
            'unseenTopLevel',
            'unseenSecretToken'
        ]) {
            expect(text).not.toContain(leaked);
        }
        expect(out).toMatchObject({
            implementation: 'Newznab',
            implementationName: 'Newznab',
            configContract: 'IndexerSettings',
            protocol: 'unknown',
            privacy: 'private',
            language: 'en-US'
        });
        const fields = out.fields as Array<{ name: string; value?: unknown }>;
        expect(fields.find(f => f.name === 'categories')?.value).toEqual([2000, 100001, 100001]);
        expect(fields.find(f => f.name === 'setting2')?.value).toBe('__REDACTED__');
        expect(anonymiseProwlarrIndexer(out, 0)).toEqual(out);

        // Documented enum values stay intact.
        expect(anonymiseProwlarrIndexer({ implementation: 'Newznab', protocol: 'unknown', name: 'x', fields: [] }, 0)).toMatchObject({
            protocol: 'unknown'
        });
    });

    it('scrubs unseen Prowlarr history data keys, malformed envelopes, non-string values, and preserves indexerInfo', () => {
        const out = anonymiseProwlarrHistory({
            page: 1,
            unseenPageNote: 'leaked-page',
            records: [
                {
                    id: 1,
                    eventType: 'indexerInfo',
                    unseenRecordField: 'leaked-rec',
                    data: {
                        source: 'MyPrivateRadarr',
                        queryType: 'weirdType',
                        categories: '2000,100456',
                        downloadUrl: 'https://private.tracker.example/dl?passkey=abc',
                        reason: 'Error talking to private.tracker.example',
                        apikey: 'raw-key',
                        url: ['https://leak.example/?apikey=1'],
                        host: { name: 'leakhost' }
                    }
                }
            ]
        });
        const text = JSON.stringify(out);
        for (const leaked of ['leaked-page', 'leaked-rec', 'MyPrivateRadarr', 'weirdType', '100456', 'private.tracker', 'raw-key', 'leak.example', 'leakhost']) {
            expect(text).not.toContain(leaked);
        }
        expect(out).toMatchObject({ records: [{ eventType: 'indexerInfo' }] });
        expect(anonymiseProwlarrHistory(out)).toEqual(out);

        const malformed = anonymiseProwlarrHistory({ records: { items: [{ data: { host: 'canary.example.test' } }] } });
        expect(JSON.stringify(malformed)).not.toContain('canary.example.test');
        expect(anonymiseProwlarrHistory(malformed)).toEqual(malformed);
    });

    it('scrubs blocklist credential/alias ordering, magnet/Gazelle URLs, sequential collisions, host IPv4 zones, seeker and Jellyfin traps', () => {
        const stats = anonymiseProwlarrIndexerStats({
            userAgents: [{ userAgent: 'MyPersonalBot/1.0 (nas.home)', numberOfQueries: 5 }],
            hosts: [{ host: '192.0.2.10%my_secret_nic' }, { host: '[192.0.2.10%my_secret_nic]:9696' }],
            unseen: 'leaked-stats'
        });
        expect(JSON.stringify(stats)).not.toContain('MyPersonalBot');
        expect(JSON.stringify(stats)).not.toContain('my_secret_nic');
        expect(JSON.stringify(stats)).not.toContain('leaked-stats');

        const blocklist = anonymiseArrBlocklist({
            records: [
                {
                    indexer: 'apikey',
                    message: 'GET https://indexer.example.test/api?apikey=CANARY_TOKEN'
                },
                {
                    indexer: 'OtherSite',
                    message:
                        'Failed on OtherSite magnet:?xt=urn:btih:abc&tr=https%3A%2F%2Ftracker.example.test%2Fannounce%3Fpasskey%3DSECRET https://t.example.test/torrents.php?action=download&authkey=AK&torrent_pass=TP ?t=1&amp;apikey=AAA ;apikey=DDD #access_token=CCC 198.18.0.1'
                },
                {
                    indexer: 'Indexer',
                    message: 'Failed on Indexer'
                }
            ]
        }) as { records: Array<{ indexer: string; message: string }> };
        const blocklistText = JSON.stringify(blocklist);
        for (const leaked of ['CANARY_TOKEN', 'OtherSite', 'tracker.example.test', 'SECRET', 'authkey=AK', 'torrent_pass=TP', 'AAA', 'DDD', 'CCC', '198.18.0.1']) {
            expect(blocklistText).not.toContain(leaked);
        }
        // Single-pass aliasing must not turn `OtherSite` into `Indexer 3 2`.
        expect(blocklist.records[1]?.message).toContain('Failed on Indexer 2 ');
        expect(blocklist.records[2]?.message).toBe('Failed on Indexer 3');
        expect(anonymiseArrBlocklist(blocklist)).toEqual(blocklist);

        const seeker = anonymiseCleanuparrSeeker({
            selectionStrategy: { leaked: 'PersonalStrategy' },
            unseen: 'leaked-seeker',
            instances: [
                {
                    arrInstanceId: ['not-a-uuid-host'],
                    instanceName: { a: 'My Personal Instance' },
                    instanceType: 'CustomPrivateArr',
                    skipTags: ['personal-tag-a', { name: 'private-tracker-b' }],
                    unseen: 'leaked-inst'
                }
            ]
        });
        const seekerText = JSON.stringify(seeker);
        for (const leaked of ['PersonalStrategy', 'leaked-seeker', 'not-a-uuid', 'My Personal', 'CustomPrivateArr', 'personal-tag', 'private-tracker', 'leaked-inst']) {
            expect(seekerText).not.toContain(leaked);
        }
        expect(anonymiseCleanuparrSeeker(seeker)).toEqual(seeker);

        const jellyfin = anonymiseJellyfinSystemInfo({
            ServerName: { name: 'my-home-nas' },
            LocalAddress: ['https://jellyfin.my-private-domain.example:8920'],
            ProgramDataPath: ['/media/private/jellyfin'],
            OperatingSystemDisplayName: 'Debian host-nas',
            Version: '10.9.0-canary-builder.example.test',
            WanAddress: '198.18.0.1',
            CastReceiverApplications: Array.from({ length: 11 }, (_, idx) => ({ Id: `CUSTOM${idx}`, Name: `TV ${idx}` })),
            CompletedInstallations: [{ Name: 'PrivatePlugin' }]
        }) as { Version: string; CastReceiverApplications: Array<{ Id: string }> };
        const jellyfinText = JSON.stringify(jellyfin);
        for (const leaked of ['my-home-nas', 'my-private-domain', 'private/jellyfin', 'host-nas', 'canary-builder', '198.18.0.1', 'CUSTOM', 'PrivatePlugin']) {
            expect(jellyfinText).not.toContain(leaked);
        }
        expect(jellyfin.Version).toBe('10.0.0');
        expect(jellyfin.CastReceiverApplications[10]?.Id).toBe('00000011');
        expect(anonymiseJellyfinSystemInfo(jellyfin)).toEqual(jellyfin);

        // Non-array Prowlarr /indexer envelope and blocklist nested allowlists / encoded credentials / magnets / URLs.
        const badIndexers = anonymiseProwlarrIndexers({ unexpectedHost: 'news.example.test', path: '/media/fixture-marker' });
        expect(JSON.stringify(badIndexers)).not.toContain('news.example.test');
        expect(JSON.stringify(badIndexers)).not.toContain('fixture-marker');
        expect(anonymiseProwlarrIndexers(badIndexers)).toEqual(badIndexers);

        const hardenedBlocklist = anonymiseArrBlocklist({
            records: [
                {
                    id: 1,
                    indexer: 'SiteOne',
                    sourceTitle: { leaked: 'object-title-marker' },
                    quality: { quality: { id: 1, name: 'WEBDL-1080p', extra: 'leaked-q' }, details: { path: '/media/fixture-marker' } },
                    customFormats: [{ id: 1, name: 'Provider private.example.test' }],
                    movie: { id: 10, title: 'Movie', website: 'https://user1:demo-secret@private.example.test/', extra: 'leaked-movie-extra' },
                    message:
                        'redirect=https%3A%2F%2Fexample.test%2Fa%3Fapi%6Bey%3Ddemo-value malformed% redirect=%3Fpasskey%3Dsynth%2Dsecret tr=https%3A%2F%2Fexample.test%2Fannounce%3Fpasskey%3Dabc%2BSECRET_TAIL%26t%3D1 Auth failed apikey=SECRET123 api-key=prefix)secret-tail https://example.test/?passkey=prefix,comma-tail https://user:pa,ss@tracker.example.test/ https://private.tracker.invalid/download/[Group]Show/secret-token-xyz?uid=999 sftp://user:pw@seedbox.example.test/dl ws://socket.example.test/x redirect=https%3A%2F%2Fexample.test%2Fa%3Fapikey=MIXED123 foo=1%26passkey=MIXED456 udp://tracker.example.test:1337/announce https://user:pw@[2001:2::1]:443/a magnet:?xt=urn:btih:abc&dn=[Group]Show&tr=https%3A%2F%2Fprivate.tracker.invalid%2Fannounce%3Fpasskey%3Dabc%2BSECRET'
                },
                {
                    id: 2,
                    indexer: 'sabnzbd',
                    message: 'See https://sabnzbd.org/certificate-errors'
                },
                {
                    id: 3,
                    indexer: '18',
                    message:
                        "Connect failed to 198.18.0.1 Connecting to https://user1:pass'fixture-secret@example.test/api 1.https://private.example.test/x -https://private.example.test/y redirect=%28apikey=SECRET_P28%29%20next (apikey=SECRET_P2) target=%09apikey%3DDEMO_TAB encoded=https%3A%2F%2Fuser1%3Aexample-password%40tracker.example.test%2Fannounce%3Fpasskey%3Ddemo-secret magnet:?xt=urn:btih:abc&dn=John's&tr=https%3A%2F%2Fprivate.example.test%2Fannounce%3Fpasskey%3DSECRET_MAG socket=2001:2:0:1:0:2:0:3:563:bad 2001:2::1:99999",
                    movie: { id: 11, title: 'Movie 2', website: 'https://foo.local./index' }
                },
                {
                    id: 4,
                    indexer: 'SiteTwo',
                    message: 'mixed=https:%2F%2Fuser1:p&w;x@tracker.example.test/a https%3A%2F%2Fuser1:a&b;c@tracker.example.test/b',
                    movie: {
                        id: 12,
                        title: 'Movie 3',
                        website: 'https://home.arpa/website',
                        images: [
                            { coverType: 'poster', remoteUrl: 'https://user1:img-secret@private.example.test/p.jpg' },
                            { coverType: 'fanart', url: 'https://tracker.example.com/announce/synthetic-path-passkey', remoteUrl: 'https://studio.example.com:443/poster.jpg' }
                        ]
                    }
                }
            ]
        }) as { records: Array<{ message: string; customFormats?: Array<{ name: string }>; movie?: { website?: string } }> };
        const hardenedText = JSON.stringify(hardenedBlocklist);
        for (const leaked of [
            'object-title-marker',
            'leaked-q',
            'fixture-marker',
            'private.example.test',
            'demo-secret',
            'leaked-movie-extra',
            'demo-value',
            'synth%2Dsecret',
            'SECRET_TAIL',
            'SECRET123',
            'secret-tail',
            'comma-tail',
            'pa,ss',
            'secret-token-xyz',
            'seedbox.example.test',
            'socket.example.test',
            'MIXED123',
            'MIXED456',
            'tracker.example.test',
            'user:pw',
            '2001:2::1',
            '2001:2:0:1',
            'fixture-secret',
            'SECRET_P28',
            'SECRET_P2',
            'DEMO_TAB',
            'example-password',
            'demo-secret',
            'SECRET_MAG',
            'foo.local',
            'home.arpa',
            'img-secret',
            'synthetic-path-passkey',
            'studio.example.com',
            'p&w;x',
            'a&b;c',
            'private.tracker.invalid',
            'abc%2BSECRET',
            '198.18.0.1'
        ]) {
            expect(hardenedText).not.toContain(leaked);
        }
        expect(hardenedBlocklist.records[0]?.customFormats?.[0]?.name).toBe('Provider service.example.test');
        expect(hardenedBlocklist.records[0]?.movie?.website).toBe('https://indexer.example.test/');
        expect(hardenedBlocklist.records[1]?.message).toBe('See https://sabnzbd.org/certificate-errors');
        expect(hardenedBlocklist.records[2]?.message).toContain('Connect failed to 203.0.113.10');
        expect(hardenedBlocklist.records[2]?.movie?.website).toBe('https://indexer.example.test/');
        expect(hardenedBlocklist.records[3]?.movie?.website).toBe('https://indexer.example.test/');
        expect(anonymiseArrBlocklist(hardenedBlocklist)).toEqual(hardenedBlocklist);
    });
});

/**
 * Deterministic seeded property tests (#40): for each anonymiser, verify across
 * generated inputs that (1) a second pass changes nothing (idempotence) and
 * (2) no substring of length >= 6 from any injected sensitive input survives in
 * the scrubbed output.
 */
describe('property tests for every identity anonymiser (#40)', () => {
    const createRng = (seed: number): (() => number) => {
        let state = seed >>> 0;
        return () => {
            state = (state + 0x6d2b79f5) >>> 0;
            let t = Math.imul(state ^ (state >>> 15), 1 | state);
            t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
    };

    const ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    const tokenOf = (rng: () => number, prefix: string, len = 10): string => {
        let out = prefix;
        for (let i = 0; i < len; i++) out += ALPHABET[Math.floor(rng() * ALPHABET.length)];
        return out;
    };

    const pick = <T>(rng: () => number, items: readonly T[]): T => items[Math.floor(rng() * items.length)]!;

    const varyShape = (rng: () => number, text: string, keyTok: string): unknown =>
        pick(rng, [text, [text], { [keyTok]: text }]);

    const assertNoSubstringsSurvive = (output: unknown, tokens: readonly string[], minLen = 6): void => {
        const haystack = JSON.stringify(output).toLowerCase();
        for (const token of tokens) {
            const lower = token.toLowerCase();
            for (let i = 0; i + minLen <= lower.length; i++) {
                const slice = lower.slice(i, i + minLen);
                expect(haystack, `substring "${slice}" from "${token}" survived`).not.toContain(slice);
            }
        }
    };

    const randomHostCase = (rng: () => number, token: string): { value: string; needle: string } => {
        const octet2 = 1 + Math.floor(rng() * 250);
        const octet3 = 1 + Math.floor(rng() * 250);
        const octet4 = 1 + Math.floor(rng() * 250);
        const port = 1024 + Math.floor(rng() * 50000);
        const benchV4 = `198.18.${octet3}.${octet4}`;
        const privV4 = `10.${octet2}.${octet3}.${octet4}`;
        const hexHi = ((198 << 8) | 18).toString(16).padStart(4, '0');
        const hexLo = ((octet3 << 8) | octet4).toString(16).padStart(4, '0');
        const benchV6 = `2001:2:${octet2.toString(16)}::${octet3.toString(16)}`;
        return pick(rng, [
            { value: `${token}.private.invalid`, needle: token },
            { value: `${token}.private.invalid:${port}`, needle: token },
            { value: benchV4, needle: benchV4 },
            { value: `${benchV4}:${port}`, needle: benchV4 },
            { value: `${privV4}:${port}`, needle: privV4 },
            { value: `[${benchV6}]:${port}`, needle: benchV6 },
            { value: `fe80::${octet2.toString(16)}%${token}`, needle: token },
            { value: `::ffff:${hexHi}:${hexLo}`, needle: `${hexHi}:${hexLo}` },
            { value: `192.0.2.10%${token}`, needle: token }
        ]);
    };

    const RUNS = 40;

    it('anonymiseProwlarrIndexer is idempotent and leaks no 6-char substring from sensitive inputs', () => {
        const rng = createRng(0x1001);
        for (let i = 0; i < RUNS; i++) {
            const site = tokenOf(rng, 'zqSite');
            const secret = tokenOf(rng, 'zqSec');
            const extra = tokenOf(rng, 'zqExt');
            const catName = tokenOf(rng, 'zqCat');
            const optVal = tokenOf(rng, 'zqOpt');
            const impl = pick(rng, ['Newznab', 'Torznab', 'Cardigann', site]);
            const input = {
                id: i + 1,
                name: varyShape(rng, `Real ${site}`, extra),
                sortName: `real ${site}`,
                description: varyShape(rng, `About ${site}`, extra),
                definitionName: site,
                infoLink: varyShape(rng, `https://${site}.invalid/wiki#${site}`, extra),
                indexerUrls: [`https://${site}.invalid/`],
                legacyUrls: [`https://old.${site}.invalid/`],
                implementation: impl,
                implementationName: impl === site ? site : pick(rng, [impl, site]),
                configContract: `${site}Settings`,
                protocol: pick(rng, ['unknown', 'usenet', 'torrent', site]),
                privacy: pick(rng, ['public', 'private', site]),
                language: pick(rng, ['en-US', `en-${site}`]),
                encoding: pick(rng, ['Unicode (UTF-8)', site]),
                added: pick(rng, ['2026-01-02T03:04:05Z', site]),
                [extra]: `https://${extra}.invalid/?apikey=${secret}`,
                capabilities: {
                    limitsMax: 100,
                    searchParams: ['q', extra],
                    [extra]: extra,
                    categories: [
                        { id: 2000, name: pick(rng, ['Movies', catName]), description: extra, subCategories: [{ id: 100050 + i, name: catName, description: `Desc ${catName}`, [extra]: extra }] }
                    ]
                },
                fields: [
                    { name: 'definitionFile', value: site },
                    { name: 'baseUrl', label: site, helpText: extra, value: `https://${site}.invalid/`, selectOptions: [{ value: `https://m.${site}.invalid/`, name: site, hint: extra }] },
                    { name: 'apiPath', value: `/${site}/api`, helpText: extra },
                    { name: 'apiKey', value: secret },
                    { name: 'additionalParameters', value: `?apikey=${secret}&passkey=${extra}&site=${site}` },
                    { name: 'vipExpiration', value: `2029-01-01-${extra}` },
                    { name: `baseSettings.${extra}`, label: extra, helpText: site, value: secret },
                    { name: extra, label: varyShape(rng, `Label ${extra}`, extra), helpText: `Help ${site}`, helpLink: `https://${site}.invalid/h`, value: pick(rng, [secret, [extra, site], { [extra]: extra }]), selectOptions: [{ value: optVal, name: optVal, hint: extra }] }
                ]
            };
            const once = anonymiseProwlarrIndexer(input, i);
            expect(anonymiseProwlarrIndexer(once, i)).toEqual(once);
            assertNoSubstringsSurvive(once, [site, secret, extra, catName, optVal]);
        }
    });

    it('anonymiseProwlarrHistory is idempotent and leaks no 6-char substring from sensitive inputs', () => {
        const rng = createRng(0x2002);
        for (let i = 0; i < RUNS; i++) {
            const hostTok = tokenOf(rng, 'zqHost');
            const titleTok = tokenOf(rng, 'zqTtl');
            const urlTok = tokenOf(rng, 'zqUrl');
            const secret = tokenOf(rng, 'zqSec');
            const extra = tokenOf(rng, 'zqExt');
            const hostCase = randomHostCase(rng, hostTok);
            const input = {
                page: 1,
                [extra]: extra,
                records: [
                    {
                        id: i + 1,
                        indexerId: 10,
                        date: '2026-08-05T15:42:31Z',
                        successful: true,
                        eventType: pick(rng, ['indexerRss', 'indexerInfo', 'releaseGrabbed', extra]),
                        [extra]: extra,
                        data: {
                            url: varyShape(rng, `https://${urlTok}.invalid/api?apikey=${secret}`, extra),
                            infoUrl: `https://${urlTok}.invalid/details/${titleTok}`,
                            downloadUrl: `https://${urlTok}.invalid/dl?passkey=${secret}`,
                            query: `Movie ${titleTok}`,
                            grabTitle: varyShape(rng, `${titleTok}.1080p-GRP`, extra),
                            host: varyShape(rng, hostCase.value, extra),
                            source: pick(rng, ['Radarr', 'Sonarr', `Custom-${extra}`]),
                            queryType: pick(rng, ['movie', 'search', extra]),
                            categories: `2000,${100100 + i}`,
                            limit: pick(rng, ['100', extra]),
                            [extra]: `detail-${extra}-${secret}`
                        }
                    }
                ]
            };
            const once = anonymiseProwlarrHistory(input);
            expect(anonymiseProwlarrHistory(once)).toEqual(once);
            assertNoSubstringsSurvive(once, [hostCase.needle, titleTok, urlTok, secret, extra]);
        }
    });

    it('anonymiseProwlarrIndexerStats is idempotent and leaks no 6-char substring from sensitive inputs', () => {
        const rng = createRng(0x3003);
        for (let i = 0; i < RUNS; i++) {
            const idxTok = tokenOf(rng, 'zqIdx');
            const hostTok = tokenOf(rng, 'zqHost');
            const uaTok = tokenOf(rng, 'zqUa');
            const extra = tokenOf(rng, 'zqExt');
            const hostCase = randomHostCase(rng, hostTok);
            const indexers = [{ id: 10 }, { id: 20 }];
            const input = {
                [extra]: extra,
                indexers: [
                    { indexerId: 20, indexerName: idxTok, numberOfQueries: i, [extra]: extra },
                    { indexerId: 99, indexerName: `${idxTok}-gone`, numberOfQueries: 1 }
                ],
                userAgents: [{ userAgent: varyShape(rng, `Bot-${uaTok}`, extra), numberOfQueries: 3, [extra]: extra }],
                hosts: [{ host: varyShape(rng, hostCase.value, extra), numberOfQueries: 2, [extra]: extra }]
            };
            const once = anonymiseProwlarrIndexerStats(input, indexers);
            expect(anonymiseProwlarrIndexerStats(once, indexers)).toEqual(once);
            assertNoSubstringsSurvive(once, [idxTok, hostCase.needle, uaTok, extra]);
        }
    });

    it('anonymiseArrBlocklist is idempotent and leaks no 6-char substring from scrubbed inputs', () => {
        const rng = createRng(0x4004);
        for (let i = 0; i < RUNS; i++) {
            const idxTok = tokenOf(rng, 'zqIdx');
            const secret = tokenOf(rng, 'zqSec');
            const extra = tokenOf(rng, 'zqExt');
            const input = {
                page: 1,
                [extra]: extra,
                records: [
                    {
                        id: i + 1,
                        indexer: `${idxTok} (Prowlarr)`,
                        sourceTitle: i % 2 === 0 ? 'Release.Title' : { [extra]: extra },
                        quality: { quality: { id: 1, name: 'HD', [extra]: extra }, details: { path: `/media/${extra}` } },
                        languages: [{ id: 1, name: 'English', [extra]: extra }],
                        customFormats: [{ id: 1, name: 'HDR', [extra]: extra }],
                        movie: { id: i + 1, title: 'Movie', [extra]: extra },
                        message: pick(rng, [
                            `Rejected by ${idxTok} url=https://${extra}.invalid/dl?t=1&amp;apikey=${secret}&authkey=${secret} magnet:?xt=urn:btih:0&dn=[Group]Show&tr=https%3A%2F%2F${extra}.invalid%2F%3Fpasskey%3D${secret}%2BTAIL`,
                            `redirect=https%3A%2F%2Fexample.test%2Fa%3Fapi%6Bey%3D${secret}%2Dtail malformed% udp://${extra}.invalid:1337/a`,
                            `Auth failed api-key=${secret} (${extra})`
                        ]),
                        [extra]: extra
                    }
                ]
            };
            const once = anonymiseArrBlocklist(input);
            expect(anonymiseArrBlocklist(once)).toEqual(once);
            assertNoSubstringsSurvive(once, [idxTok, secret, extra]);
        }
    });

    it('anonymiseSabnzbdServerStats is idempotent and leaks no 6-char substring from sensitive inputs', () => {
        const rng = createRng(0x5005);
        for (let i = 0; i < RUNS; i++) {
            const srv1 = tokenOf(rng, 'zqSrv');
            const srv2 = tokenOf(rng, 'zqAlt');
            const extra = tokenOf(rng, 'zqExt');
            const input = {
                total: 100,
                [extra]: extra,
                servers: {
                    [`${srv1}.news.invalid`]: { total: 60, daily: { '2026-01-01': 10, [extra]: 5 }, [extra]: extra },
                    [`${srv2}.news.invalid:563`]: { total: 40 }
                }
            };
            const once = anonymiseSabnzbdServerStats(input);
            expect(anonymiseSabnzbdServerStats(once)).toEqual(once);
            assertNoSubstringsSurvive(once, [srv1, srv2, extra]);
        }
    });

    it('anonymiseSabnzbdWarnings is idempotent and leaks no 6-char substring from configured hosts, names, displaynames, URLs or extra keys', () => {
        const rng = createRng(0x6006);
        for (let i = 0; i < RUNS; i++) {
            const oldName = tokenOf(rng, 'zqOld');
            const newHost = tokenOf(rng, 'zqNew');
            const display = tokenOf(rng, 'zqDisp');
            const extraHost = tokenOf(rng, 'zqBak');
            const secret = tokenOf(rng, 'zqSec');
            const extra = tokenOf(rng, 'zqExt');
            const stats = { servers: { [`${oldName}.invalid:563`]: { total: 1 }, '2001': { total: 1 }, '10': { total: 1 } } };
            const servers = [
                { name: `${oldName}.invalid:563`, host: `${newHost}.invalid.`, displayname: `Brand ${display}` },
                { name: '2001', host: '2001:2::1111' },
                { name: '10', host: `${extraHost}.invalid` }
            ];
            const wording = pick(rng, [
                `Login failed for ${newHost}.invalid (was ${oldName}.invalid) Brand ${display} reported: 481 account ${secret} rejected`,
                `Server ${newHost}.invalidrapporteerde: 481 Authentication failed for ${secret}`,
                `Le serveur ${newHost}.invalid a indiqué : 502-${secret}`,
                `Thread 3@${newHost}.invalid:119: login failed`
            ]);
            const input = {
                [extra]: extra,
                warnings: [
                    {
                        type: 'WARNING',
                        text: wording,
                        time: 1700000000 + i,
                        origin: pick(rng, ['newswrapper.py10', `${extra}.home.invalid`]),
                        [extra]: extra
                    },
                    {
                        type: 'ERROR',
                        text: `Connection refused 4@${oldName}.invalid:563 (${oldName}.invalid) peer [2001:2::1111%${extra}]:563 and 2001:2::1:198.18.0.1:563 https://${extra}.invalid/x?apikey=${secret}`,
                        time: 1700000001 + i,
                        origin: `${newHost}.invalid`
                    }
                ]
            };
            const once = anonymiseSabnzbdWarnings(input, stats, servers);
            const cleanStats = anonymiseSabnzbdServerStats(stats);
            expect(anonymiseSabnzbdWarnings(once, cleanStats)).toEqual(once);
            expect(anonymiseSabnzbdWarnings(once, stats, servers)).toEqual(once);
            assertNoSubstringsSurvive(once, [oldName, newHost, display, extraHost, secret, extra, '198.18.0.1']);
        }
    });

    it('anonymiseCleanuparrSeeker is idempotent and leaks no 6-char substring from sensitive inputs', () => {
        const rng = createRng(0x7007);
        for (let i = 0; i < RUNS; i++) {
            const nameTok = tokenOf(rng, 'zqName');
            const typeTok = tokenOf(rng, 'zqType');
            const tagTok = tokenOf(rng, 'zqTag');
            const extra = tokenOf(rng, 'zqExt');
            const input = {
                searchEnabled: false,
                selectionStrategy: varyShape(rng, `strat-${extra}`, extra),
                [extra]: extra,
                instances: [
                    {
                        arrInstanceId: varyShape(rng, `id-${extra}`, extra),
                        instanceName: varyShape(rng, `Instance ${nameTok}`, extra),
                        instanceType: pick(rng, ['Radarr', 'Sonarr', typeTok]),
                        skipTags: [tagTok, { [extra]: `${tagTok}-2` }],
                        lastProcessedAt: extra,
                        [extra]: extra
                    }
                ]
            };
            const once = anonymiseCleanuparrSeeker(input);
            expect(anonymiseCleanuparrSeeker(once)).toEqual(once);
            assertNoSubstringsSurvive(once, [nameTok, typeTok, tagTok, extra]);
        }
    });

    it('anonymiseJellyfinSystemInfo is idempotent and leaks no 6-char substring from sensitive inputs', () => {
        const rng = createRng(0x8008);
        for (let i = 0; i < RUNS; i++) {
            const hostTok = tokenOf(rng, 'zqHost');
            const userTok = tokenOf(rng, 'zqUser');
            const osTok = tokenOf(rng, 'zqOs');
            const extra = tokenOf(rng, 'zqExt');
            const input = {
                ServerName: varyShape(rng, hostTok, extra),
                LocalAddress: varyShape(rng, `https://${hostTok}.invalid:8920`, extra),
                ProgramDataPath: varyShape(rng, `/media/${userTok}/jellyfin`, extra),
                WebPath: `/media/${userTok}/web`,
                ItemsByNamePath: `/media/${userTok}/meta`,
                CachePath: `/media/${userTok}/cache`,
                LogPath: `/media/${userTok}/log`,
                InternalMetadataPath: `/media/${userTok}/internal`,
                TranscodingTempPath: `/media/${userTok}/tmp`,
                OperatingSystemDisplayName: `Linux ${osTok}`,
                OperatingSystem: osTok,
                Version: pick(rng, ['10.11.11', `10.11.11-${extra}`]),
                ProductName: `Fork ${extra}`,
                EncoderLocation: `Custom ${extra}`,
                SystemArchitecture: pick(rng, ['X64', extra]),
                Id: `not-hex-${extra}`,
                CastReceiverApplications: [{ Id: extra, Name: `TV ${hostTok}` }],
                CompletedInstallations: [{ Name: extra }],
                [extra]: extra
            };
            const once = anonymiseJellyfinSystemInfo(input);
            expect(anonymiseJellyfinSystemInfo(once)).toEqual(once);
            assertNoSubstringsSurvive(once, [hostTok, userTok, osTok, extra]);
        }
    });
});
