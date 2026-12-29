import { describe, expect, it } from 'vitest';
import { IndexerScrubber } from '../scripts/lib/prowlarrCapture.ts';

const row = (id: number, name: string, sortName: string, more = {}) => ({ id, name, sortName, ...more });

describe('IndexerScrubber', () => {
    it('replaces every field that names the indexer, and leaves the rest', () => {
        const [out] = new IndexerScrubber().indexers([
            row(8, 'The Some Site', 'some site', {
                definitionName: 'somesite',
                description: 'Some Site is a site',
                indexerUrls: ['https://some.site/'],
                legacyUrls: ['https://old.site/'],
                infoLink: 'https://wiki.example/#somesite',
                privacy: 'public',
                fields: [
                    { name: 'definitionFile', value: 'somesite' },
                    { name: 'baseUrl', value: 'https://some.site/' },
                    { name: 'apiurl', value: 'some.site' },
                    { name: 'apiPath', value: '/api' },
                    { name: 'apiKey', value: '********' },
                    { name: 'vipExpiration', value: '' },
                    { name: 'sort', value: 1 }
                ]
            })
        ]) as Record<string, unknown>[];
        expect(out).toEqual({
            id: 8,
            name: 'Indexer 1',
            sortName: 'indexer 1',
            definitionName: 'Definition',
            description: 'An indexer.',
            indexerUrls: ['https://indexer.example.test/'],
            legacyUrls: [],
            infoLink: 'https://indexer.example.test/',
            privacy: 'public',
            fields: [
                { name: 'definitionFile', value: 'Definition' },
                { name: 'baseUrl', value: 'https://indexer.example.test/' },
                { name: 'apiurl', value: 'Value' },
                { name: 'apiPath', value: '/api' },
                { name: 'apiKey', value: '********' },
                { name: 'vipExpiration', value: '' },
                { name: 'sort', value: 1 }
            ]
        });
    });

    it('gives one indexer the same name in the list, the statistics and an *arr blocklist', () => {
        const s = new IndexerScrubber();
        s.indexers([row(8, 'First', 'first'), row(20, 'The Second Site', 'second site')]);
        expect(s.stats({ indexers: [{ indexerId: 20, indexerName: 'The Second Site' }, { indexerId: 8, indexerName: 'First' }] })).toEqual({
            indexers: [{ indexerId: 20, indexerName: 'Indexer 2' }, { indexerId: 8, indexerName: 'Indexer 1' }]
        });
        expect(s.arrRecords({ page: 1, records: [{ id: 1, indexer: 'Second Site (Prowlarr)' }, { id: 2, indexer: 'Third' }, { id: 3 }] })).toEqual({
            page: 1,
            records: [{ id: 1, indexer: 'Indexer 2 (Prowlarr)' }, { id: 2, indexer: 'Indexer 3' }, { id: 3 }]
        });
    });

    it('gives one client the same name in the statistics and the history, and drops the indexer URL', () => {
        const s = new IndexerScrubber();
        expect(s.stats({ hosts: [{ host: 'box', numberOfGrabs: 1 }, { host: 'phone' }] })).toEqual({
            hosts: [{ host: 'Client 1', numberOfGrabs: 1 }, { host: 'Client 2' }]
        });
        expect(s.history({ records: [{ id: 1, data: { host: 'phone', source: 'Radarr', url: 'https://some.site/api?cat=1,2' } }] })).toEqual({
            records: [{ id: 1, data: { host: 'Client 2', source: 'Radarr', url: 'https://indexer.example.test/' } }]
        });
    });

    it('replaces the indexer and its links on a search result', () => {
        const s = new IndexerScrubber();
        s.indexers([row(8, 'First', 'first')]);
        expect(s.search([{ indexerId: 8, indexer: 'First', title: 'A film', guid: 'https://some.site/1', infoUrl: 'https://some.site/1' }])).toEqual([
            { indexerId: 8, indexer: 'Indexer 1', title: 'A film', guid: 'https://indexer.example.test/', infoUrl: 'https://indexer.example.test/' }
        ]);
    });

    it('leaves an already anonymised body as it is', () => {
        const once = new IndexerScrubber().indexers([row(8, 'First', 'first'), row(9, 'Second', 'second')]);
        expect(new IndexerScrubber().indexers(once)).toEqual(once);
    });
});
