import { describe, expect, it } from 'vitest';
import { anonymiseArrHistory, pickHistory } from '../scripts/lib/arrHistoryCapture.ts';

const grab = (id: number, more: Record<string, unknown> = {}, data: Record<string, unknown> = {}) => ({
    id,
    eventType: 'grabbed',
    date: '2026-12-01T10:00:00Z',
    seriesId: 77,
    episodeId: 900 + id,
    sourceTitle: 'A.Real.Show.S01.1080p-REAL',
    downloadId: 'SABnzbd_nzo_real',
    customFormats: [{ id: 5, name: 'Real format', includeCustomFormatWhenRenaming: false }],
    customFormatScore: 20,
    data: { customFormatScore: '10', ...data },
    ...more
});

type Out = { totalRecords: number; records: (Record<string, unknown> & { date: string; data: Record<string, unknown> })[] };
const scrub = (rows: unknown[]) => anonymiseArrHistory({ page: 1, totalRecords: 9999, records: rows }, name => `stand-in for ${name.length}`) as Out;

describe('pickHistory', () => {
    it('takes a whole-season grab first, then a grab whose two scores differ', () => {
        const pack = [grab(1, { downloadId: 'pack' }), grab(2, { downloadId: 'pack' }), grab(3, { downloadId: 'pack' }), grab(4, { downloadId: 'pack' })];
        const same = grab(5, { downloadId: 'a', customFormatScore: 10 });
        const differs = grab(6, { downloadId: 'b' });
        expect(pickHistory([[same, differs, ...pack], []]).map(r => r.id)).toEqual([1, 2, 3, 6]);
    });

    it('takes two rows of every other type', () => {
        const failed = [1, 2, 3].map(id => ({ id, eventType: 'downloadFailed' }));
        expect(pickHistory([[], failed]).map(r => r.id)).toEqual([1, 2]);
    });
});

describe('anonymiseArrHistory', () => {
    it('replaces everything that names a title, a release, an indexer or a path', () => {
        const out = scrub([
            grab(1, {}, {
                indexer: 'Real Site', guid: 'https://real.site/1?apikey=k', downloadUrl: 'https://real.site/dl', nzbInfoUrl: 'https://real.site/i',
                downloadClientName: 'real box', downloadClient: 'SABnzbd', releaseGroup: 'REAL', tvdbId: '4242', tvRageId: '4242', imdbId: 'tt4242', size: '4242',
                droppedPath: '/real/drop', importedPath: '/real/import', message: 'real text', torrentInfoHash: 'REAL', publishedDate: '2026-11-30T00:00:00Z', fileId: '4242'
            })
        ]);
        expect(JSON.stringify(out)).not.toMatch(/real|4242|SABnzbd_nzo|9999|2026-1/i);
        expect(out.records[0]?.data).toMatchObject({ indexer: 'stand-in for 9', downloadClient: 'SABnzbd', customFormatScore: '10' });
        expect(out.totalRecords).toBe(1);
    });

    it('drops a field nobody has looked at', () => {
        const [row] = scrub([grab(1, { series: { title: 'A Real Show' } }, { somethingNew: 'real' })]).records;
        expect(row).not.toHaveProperty('series');
        expect(row?.data).not.toHaveProperty('somethingNew');
    });

    it('keeps rows of one download, and of one series, together', () => {
        const rows = scrub([grab(1), grab(2), grab(3, { downloadId: 'other', seriesId: 78 })]).records;
        expect(rows[0]?.downloadId).toBe(rows[1]?.downloadId);
        expect(rows[2]?.downloadId).not.toBe(rows[0]?.downloadId);
        expect(rows.map(r => r.seriesId)).toEqual([1, 1, 2]);
        expect(rows[0]?.sourceTitle).toBe(rows[1]?.sourceTitle);
    });

    it('keeps the two scores, newest row first, and leaves an absent or null field alone', () => {
        const [first, second] = scrub([grab(1, { downloadId: undefined }, { releaseGroup: null }), grab(2)]).records;
        expect([first?.customFormatScore, first?.data.customFormatScore]).toEqual([20, '10']);
        expect(first?.data.releaseGroup).toBeNull();
        expect(first).not.toHaveProperty('downloadId');
        expect((first?.date ?? '') > (second?.date ?? '')).toBe(true);
    });
});
