import { describe, expect, it } from 'vitest';
import { WriteAudit } from '../src/core/audit.ts';
import { maskedHost, scrubErrorStack, scrubErrorUrls, scrubUrls, shownValue } from '../src/core/pastedUrl.ts';
import type { ServiceAdapter } from '../src/services/types.ts';
import { selectAdapters } from '../src/tools/instanceOptions.ts';

const PASSKEY = 'd41d8cd98f00b204e9800998ecf8427e';

describe('shownValue', () => {
    it.each([
        `https://tracker.example/${PASSKEY}/announce`,
        ` https://tracker.example/${PASSKEY}/announce`,
        `<https://tracker.example/${PASSKEY}/announce>`,
        `udp://tracker.example:80/${PASSKEY}`,
        `magnet:?xt=urn:btih:abc&tr=${PASSKEY}`,
        `magnet://example.test/?token=${PASSKEY}`,
        `download-magnet:?xt=urn:btih:abc&tr=https%3A%2F%2Fexample.test%2F${PASSKEY}`,
        // #17: WHATWG special-scheme spellings without ://
        `https:/host/${PASSKEY}`,
        `https:\\\\host\\${PASSKEY}`,
        `https:host/${PASSKEY}`,
        `http:user:${PASSKEY}@tracker.example`,
        `ws:tracker.example?apikey=${PASSKEY}`,
        `wss:${PASSKEY}.tracker.example`,
        `ftp:/host/${PASSKEY}`,
        `https:/user:${PASSKEY}@[invalid`,
        `https:track\u00e9r.example/${PASSKEY}`,
        `https:b\u00fccher.example/announce?passkey=${PASSKEY}`,
        `https:tracker(example).test/${PASSKEY}`,
        `https:a+b.example/${PASSKEY}`,
        `http:0xc0.0.2.1/${PASSKEY}`,
        `http:192.0.2.1./${PASSKEY}`,
        `https:3221225985/announce?passkey=${PASSKEY}`,
        `https:192.0.513/announce?passkey=${PASSKEY}`,
        // #18: tabs and line breaks dropped by URL parsers
        `https\t://tracker.example/${PASSKEY}`,
        `ht\ttps://tracker.example/${PASSKEY}`,
        `https\n://tracker.example/${PASSKEY}`,
        `https://\ntracker.example/${PASSKEY}`,
        `https:\t/host/${PASSKEY}`,
        `https:host\t/${PASSKEY}`,
        `https:exa\nmple.test/${PASSKEY}`,
        `https://\ntracker\n.example/${PASSKEY}`,
        `https:\u2215${PASSKEY}`,
        `https:user:${'a'.repeat(2100)}@example.test/?token=${PASSKEY}`,
        `s\t3://tracker.example/${PASSKEY}`,
        `s\n3://tracker.example/${PASSKEY}`,
        `mag\tnet:?xt=urn:btih:abc&tr=${PASSKEY}`,
        `magnet:\t?xt=urn:btih:abc&tr=${PASSKEY}`
    ])('leaves out %j', value => {
        expect(shownValue(value)).toBe('(a URL, left out)');
        expect(shownValue(value)).not.toContain(PASSKEY);
    });

    it.each([
        'radarr/4k',
        'vpn',
        'torrent-direct',
        'Alien: Covenant',
        '42',
        // #17: ordinary text that a loose matcher must leave alone
        'HTTP:404',
        'http:8080',
        'FTP:Archive.mkv',
        'https:1.2/docs',
        'https:1.2.3/docs',
        'ws:connected',
        'http: ok',
        'http:/',
        'ratio 3\u22154'
    ])('repeats the ordinary value %s', value => {
        expect(shownValue(value)).toBe(value);
    });
});

describe('maskedHost', () => {
    it.each([
        [`${PASSKEY}.tracker.example`, '***.tracker.example'],
        // #19: passkey runs joined into a label with ;, - or &
        [`foo-${PASSKEY}.tracker.example`, 'foo-***.tracker.example'],
        [`foo;${PASSKEY}.tracker.example`, 'foo;***.tracker.example'],
        [`foo&${PASSKEY}.tracker.example`, 'foo&***.tracker.example'],
        [`${PASSKEY}-node.tracker.example`, '***-node.tracker.example']
    ])('masks %s to %s', (host, expected) => {
        expect(maskedHost(host)).toBe(expected);
    });

    it.each(['tracker.example', 'my-media-server-01.example.test', '[2001:db8::1]', '192.0.2.20'])(
        'leaves the ordinary host %s alone',
        host => {
            expect(maskedHost(host)).toBe(host);
        }
    );
});

describe('selectAdapters', () => {
    it('does not repeat a tracker URL passed as an instance', () => {
        const adapters = [{ id: 'radarr', type: 'radarr' }] as unknown as ServiceAdapter[];
        expect(() => selectAdapters(adapters, { instance: `https://tracker.example/${PASSKEY}/announce` })).toThrow(/left out/);
        expect(() => selectAdapters(adapters, { instance: `https://tracker.example/${PASSKEY}/announce` })).not.toThrow(PASSKEY);
    });
});

describe('scrubUrls', () => {
    it.each([
        [`no category "https://tracker.example/${PASSKEY}/announce".`, 'no category "https://tracker.example/...".'],
        [`see udp://tracker.example:6969/${PASSKEY}, then retry`, 'see udp://tracker.example:6969/..., then retry'],
        [`got https://user:${PASSKEY}@tracker.example`, 'got https://tracker.example/...'],
        [`got https://${PASSKEY}.tracker.example/announce`, 'got https://***.tracker.example/...'],
        [`magnet:?xt=urn:btih:abc&tr=${PASSKEY} was refused`, '(a magnet link, left out) was refused'],
        [`title https://tracker.example.org/owner's/${PASSKEY}/announce here`, 'title https://tracker.example.org/... here'],
        [`got https://${PASSKEY}.tracker.example`, 'got https://***.tracker.example/...'],
        [`quoted 'https://tracker.example/${PASSKEY}'`, "quoted 'https://tracker.example/...'"],
        // Paths the parser folds to `/`: judged as written, they still hold the key.
        [`got https://tracker.example/${PASSKEY}/%2e%2e`, 'got https://tracker.example/...'],
        [`got https://tracker.example/${PASSKEY}/..`, 'got https://tracker.example/...'],
        // A sentence's full stop after a cut URL is not doubled onto the placeholder.
        [`refused https://tracker.example/${PASSKEY}.`, 'refused https://tracker.example/...'],
        [`got http://[2001:db8::1]/${PASSKEY}]`, 'got http://[2001:db8::1]/...]'],
        [`got http://tracker.example\\${PASSKEY}`, 'got http://tracker.example/...'],
        // #17: WHATWG special-scheme spellings without ://
        [`got https:/host/${PASSKEY}`, 'got https://host/...'],
        [`got https:\\\\host\\${PASSKEY}`, 'got https://host/...'],
        [`got https:host/${PASSKEY}`, 'got https://host/...'],
        [`got https:host\\${PASSKEY}`, 'got https://host/...'],
        [`got http:user:${PASSKEY}@tracker.example`, 'got http://tracker.example/...'],
        [`got ws:tracker.example:8443/${PASSKEY}`, 'got ws://tracker.example:8443/...'],
        [`got wss:tracker.example?apikey=${PASSKEY}`, 'got wss://tracker.example/...'],
        [`got ftp:${PASSKEY}.tracker.example`, 'got ftp://***.tracker.example/...'],
        [`got https:/\\tracker.example/${PASSKEY}`, 'got https://tracker.example/...'],
        [`got https:track\u00e9r.example/${PASSKEY}`, 'got https://xn--trackr-fva.example/...'],
        [`got https:b\u00fccher.example/announce?passkey=${PASSKEY}`, 'got https://xn--bcher-kva.example/...'],
        [`got https:tracker(example).test/${PASSKEY}`, 'got https://tracker(example).test/...'],
        [`got https:a+b.example/${PASSKEY}`, 'got https://a+b.example/...'],
        [`got http:0xc0.0.2.1/${PASSKEY}`, 'got http://192.0.2.1/...'],
        [`got http:192.0.2.1./${PASSKEY}`, 'got http://192.0.2.1/...'],
        [`got http:0300.0.2.1./${PASSKEY}`, 'got http://192.0.2.1/...'],
        [`got https:3221225985/announce?passkey=${PASSKEY}`, 'got https://192.0.2.1/...'],
        [`got https:192.0.513/announce?passkey=${PASSKEY}`, 'got https://192.0.2.1/...'],
        // #18: tabs, CR and LF stripped by URL parsers
        [`got https://indexer.example/get\t?apikey=${PASSKEY}`, 'got https://indexer.example/...'],
        [`got https://indexer.example/get\n?apikey=${PASSKEY}`, 'got https://indexer.example/...'],
        [`got https://indexer.example/get\r\n?apikey=${PASSKEY}`, 'got https://indexer.example/...'],
        [`got https://indexer.example/get?a=1\t&apikey=${PASSKEY}`, 'got https://indexer.example/...'],
        [`got https://indexer.example/get?apikey=\n${PASSKEY}`, 'got https://indexer.example/...'],
        [`got https\t://indexer.example/${PASSKEY}`, 'got https://indexer.example/...'],
        [`got ht\ttps://indexer.example/${PASSKEY}`, 'got https://indexer.example/...'],
        [`got s\t3://indexer.example/${PASSKEY}`, 'got s3://indexer.example/...'],
        [`got s\n3://indexer.example/${PASSKEY}`, 'got s3://indexer.example/...'],
        [`got https:\r\n//indexer.example/${PASSKEY}`, 'got https://indexer.example/...'],
        [`got https://\nindexer.example/${PASSKEY}`, 'got https://indexer.example/...'],
        [`got https://\ntracker\n.example/${PASSKEY}`, 'got https://tracker.example/...'],
        [`got https:exa\nmple.test/${PASSKEY}`, 'got https://example.test/...'],
        [`got http://192.0.2.20:80\t81\t/${PASSKEY}`, 'got http://192.0.2.20:8081/...'],
        [`got https:user:${'a'.repeat(2100)}@example.test/?token=${PASSKEY}`, 'got (a URL, left out)'],
        [`got https:tracker.example\t/${PASSKEY}`, 'got https://tracker.example/...'],
        [`got https:tracker.example\n?apikey=${PASSKEY}`, 'got https://tracker.example/...'],
        [`got https://tracker.example/get\t-\t${PASSKEY}`, 'got https://tracker.example/...'],
        [`got https://tracker.example/get\t#\t${PASSKEY}`, 'got https://tracker.example/...'],
        [`got https://tracker.example/get\n#\n${PASSKEY}`, 'got https://tracker.example/...'],
        [`got https://tracker.example/get?apikey=\n-\t${PASSKEY}`, 'got https://tracker.example/...'],
        ['got https://tracker.example/?apikey=0123456789\nabcdef012345\n6789abcdef', 'got https://tracker.example/...'],
        ['got https://tracker.example/d41d8cd98f00\nb204e9800998\necf8427e', 'got https://tracker.example/...'],
        ['got https://tracker.example/d41d8cd\n98f00b2\n04e9800998ecf8427e', 'got https://tracker.example/...'],
        ['got https://tracker.example/announce/0123456789abcdef0123456789ab\nbcdef', 'got https://tracker.example/...'],
        ['got https://tracker.example/announce?passkey=0123456789abcdef0123\n456789abcdef', 'got https://tracker.example/...'],
        ['got https://tracker.example/\nannounce?apikey=mysecret', 'got https://tracker.example/...'],
        ['got https://tracker.example/an\nnounce.php?passkey=abc123xyz', 'got https://tracker.example/...'],
        ['got https://tracker.example/get?a=1&api\nkey=mysecret', 'got https://tracker.example/...'],
        ['got https://u\nser:mySuperSecretPass@tracker.example/', 'got https://tracker.example/...'],
        ['got https://user\n:mySuperSecretPass@tracker.example/', 'got https://tracker.example/...'],
        ['got magnet:?xt=urn:btih:abc&t\nr=https%3A%2F%2Ftracker.example%2Fmysecret', 'got (a magnet link, left out)'],
        ['got magnet:?xt=urn:btih:abc&tr=https%3A%2F%2Ftracker.example%2Fd41d8cd98f\n00b204e980\n0998ecf8427e', 'got (a magnet link, left out)'],
        [`got magnet:?xt=urn:btih:abc\t&tr=${PASSKEY}`, 'got (a magnet link, left out)'],
        [`got magnet:?xt=urn:btih:abc\n&tr=${PASSKEY}`, 'got (a magnet link, left out)'],
        [`got mag\tnet:?xt=urn:btih:abc&tr=${PASSKEY}`, 'got (a magnet link, left out)'],
        // Line break before ordinary text, bullets, headings or a second URL survives.
        [`see https://tracker.example/${PASSKEY}\n- next item`, 'see https://tracker.example/...\n- next item'],
        [`see https://tracker.example/${PASSKEY}\n## Next section`, 'see https://tracker.example/...\n## Next section'],
        [`see https://tracker.example/${PASSKEY}\n# Top heading`, 'see https://tracker.example/...\n# Top heading'],
        [`see https://tracker.example/${PASSKEY}\nNext line of prose.`, 'see https://tracker.example/...\nNext line of prose.'],
        [`see https://tracker.example/${PASSKEY}\nface the music`, 'see https://tracker.example/...\nface the music'],
        [`https://example.test/a\nNext? Yes`, 'https://example.test/...\nNext? Yes'],
        [`https://one.example/path\nhttps://two.example/${PASSKEY}`, 'https://one.example/...\nhttps://two.example/...'],
        [`https://one.example/path\nhttps:two.example/${PASSKEY}`, 'https://one.example/...\nhttps://two.example/...'],
        [`https://one.example/path\n"https://two.example/${PASSKEY}"`, 'https://one.example/...\n"https://two.example/..."'],
        [`see https://tracker.example/get\n?apikey=${PASSKEY}\n- next item`, 'see https://tracker.example/...\n- next item'],
        [`Error\nhttps://tracker.example/${PASSKEY}`, 'Error\nhttps://tracker.example/...'],
        [`item\thttps://tracker.example/${PASSKEY}`, 'item\thttps://tracker.example/...'],
        // #19: whitespace kept and percent-encoded by a URL parser (including mixed kept+dropped runs)
        [`got https://indexer.example/get\f?apikey=${PASSKEY}`, 'got https://indexer.example/...'],
        [`got https://indexer.example/get\v?apikey=${PASSKEY}`, 'got https://indexer.example/...'],
        [`got https://indexer.example/get\u00a0?apikey=${PASSKEY}`, 'got https://indexer.example/...'],
        [`got https://indexer.example/get\u2028?apikey=${PASSKEY}`, 'got https://indexer.example/...'],
        [`got https://indexer.example/a\f\n?apikey=${PASSKEY}`, 'got https://indexer.example/...'],
        [`got https://indexer.example/?apikey=abc\f\t${PASSKEY}`, 'got https://indexer.example/...'],
        [`got https://indexer.example/?passkey=abc\u2028${PASSKEY}`, 'got https://indexer.example/...'],
        ['See https://example.com/docs\u00a0for details', 'See https://example.com/...\u00a0for details'],
        [`got magnet:?xt=urn:btih:abc\f&tr=${PASSKEY}`, 'got (a magnet link, left out)'],
        [`got magnet:?xt=urn:btih:abc\v&tr=${PASSKEY}`, 'got (a magnet link, left out)'],
        [`got magnet:?xt=urn:btih:abc\u00a0&tr=${PASSKEY}`, 'got (a magnet link, left out)'],
        [`got magnet:?xt=urn:btih:abc\u2029&tr=${PASSKEY}`, 'got (a magnet link, left out)'],
        [`got magnet:?xt=urn:btih:abc\f\t&tr=${PASSKEY}`, 'got (a magnet link, left out)'],
        // #19: passkeys joined into host labels with ;, - or &, or percent-encoded in opaque hosts
        [`got https://foo;${PASSKEY}.tracker.example`, 'got https://foo;***.tracker.example/...'],
        [`got https://foo-${PASSKEY}.tracker.example`, 'got https://foo-***.tracker.example/...'],
        [`got https://foo&${PASSKEY}.tracker.example`, 'got https://foo&***.tracker.example/...'],
        ['got udp://d41d8cd98f00b2%304e9800998ecf8%3427e.tracker.example/announce', 'got udp://***.tracker.example/...'],
        // #19: percent-encoded hosts and zero-padded IPv4 hosts
        ['got https://tracker%2eexample', 'got https://tracker.example/...'],
        [`got https://${PASSKEY}%2etracker.example`, 'got https://***.tracker.example/...'],
        ['got http://0300.0.2.1', 'got http://192.0.2.1/...'],
        ['got http://000000000000000000000300.0.2.1', 'got http://192.0.2.1/...'],
        [`got http://0300.0.2.1/${PASSKEY}`, 'got http://192.0.2.1/...'],
        // #19: raw and percent-encoded Unicode slashes folded into the hostname (or rejected)
        [`got https://tracker.example\u2215${PASSKEY}`, 'got https://tracker.example/...'],
        [`got https://tracker.example\u2044${PASSKEY}/announce`, 'got https://tracker.example/...'],
        [`got https://tracker.example\uff0f${PASSKEY}`, 'got https://tracker.example/...'],
        [`got https://tracker.example%E2%88%95${PASSKEY}`, 'got https://tracker.example/...'],
        [`got https:\u2215${PASSKEY}`, 'got (a URL, left out)'],
        [`got https://user:1234\u2215key@tracker.example/${PASSKEY}`, 'got https://tracker.example/...'],
        // #19: URLs broken by quote characters or backticks
        [`got https://tracker.example/"${PASSKEY}"/announce here`, 'got https://tracker.example/... here'],
        [`got https://a"b.example/${PASSKEY} here`, 'got https://a"b.example/... here'],
        [`got https://tracker.example/get?k=a\`${PASSKEY} here`, 'got https://tracker.example/... here'],
        [`got magnet:?xt=urn:btih:abc"&tr=${PASSKEY} here`, 'got (a magnet link, left out) here'],
        [`no category "magnet:?xt=urn:btih:abc&tr=${PASSKEY}".`, 'no category "(a magnet link, left out)".'],
        // Additional special-scheme, wrapped-whitespace, and Unicode-slash URL forms (#17, #18, #19)
        [`got https:example.test:${'0'.repeat(250)}443/${PASSKEY} here`, 'got https://example.test/... here'],
        [`got https:u:p\fword@example.test/${PASSKEY} here`, 'got https://example.test/... here'],
        [`got https:user:pass\u00a0word@tracker.example/${PASSKEY} here`, 'got https://tracker.example/... here'],
        [`got wss:${PASSKEY}.tracker.example\u00a0/path here`, 'got wss://***.tracker.example/...\u00a0/path here'],
        [`got https:%E2%88%95${PASSKEY} here`, 'got (a URL, left out) here'],
        [`got https://tracker.example%40mySecretToken99\u2215x here`, 'got (a URL, left out) here'],
        [`got udp://tracker.example%FF%E2%88%95${PASSKEY} here`, 'got udp://tracker.example%ff/... here'],
        [`got https:3221225985/mySecretToken99 here`, 'got https://192.0.2.1/... here'],
        [`got u\tdp://tracker.example/${PASSKEY} here`, 'got udp://tracker.example/... here'],
        [`got https://example.test/a\nb/${PASSKEY} here`, 'got https://example.test/... here'],
        [`got https://example.test/?token=${PASSKEY.split('').join('\n')} here`, 'got https://example.test/... here'],
        [`got https://example.test/?token=first\u00a0\n${PASSKEY} here`, 'got https://example.test/... here'],
        [`see https://example.test/a\n##\tHeading details`, 'see https://example.test/...\n##\tHeading details'],
        [`see https://example.test/a\nhttps:${PASSKEY}.example.test`, 'see https://example.test/...\nhttps://***.example.test/...'],
        [
            'see https://example.test/page\nalpha\nbeta\ngamma\ndelta\nepsilon\nzeta',
            'see https://example.test/...\nalpha\nbeta\ngamma\ndelta\nepsilon\nzeta'
        ],
        // Quoted/bracketed loose URLs, multi-line hard wraps, kept whitespace in opaque hosts, and file:/// (#17, #18, #19)
        [`See "https:${PASSKEY}.example.test:443".`, 'See "https://***.example.test/...".'],
        [`[https:${PASSKEY}.tracker.example]`, '[https://***.tracker.example/...]'],
        [`(https:${PASSKEY}.tracker.example:443)`, '(https://***.tracker.example/...)'],
        [`[https:user:${PASSKEY}@[2001:db8::1]]`, '[https://[2001:db8::1]/...]'],
        [`https:192.513/${'x-'.repeat(1024)}?apikey=${PASSKEY}`, '(a URL, left out)'],
        ['https:192.513/d41d8cd98f00\tb204e9800998\tecf8427e', 'https://192.0.2.1/...'],
        ['https:192.513/d41d8cd98f00\nb204e9800998\necf8427e', 'https://192.0.2.1/...'],
        ['https:192.513/d41d8cd98f%30%30b204e9800998%65cf8427e', 'https://192.0.2.1/...'],
        [`https://example.test/announce?api\nk\ney=${PASSKEY}`, 'https://example.test/...'],
        [`magnet:?xt=urn:btih:example&t\nr\n=udp%3A%2F%2Fexample.test%2F${PASSKEY}`, '(a magnet link, left out)'],
        [
            `Grab this: magnet:?xt=urn:btih:0123456789abcdef&dn=S\nome.Movie.Title.2024.2160p.UHD.BluRay.REMUX.DV.HDR.HEVC.TrueHD.Atmos.7.1-GRO\nUP&tr=udp%3A%2F%2Ftracker.example%3A80%2F${PASSKEY}%2F\nannounce`,
            'Grab this: (a magnet link, left out)\nannounce'
        ],
        [
            `https://tracker.example/download.php?id=123&name=Some.Movie.\nTitle.2024.2160p.UHD.BluRay.REMUX.Atmos.7\n.1-GROUP.torrent&passkey=${PASSKEY}`,
            'https://tracker.example/...'
        ],
        [`http://user:12345\tpass\tword@example.test/${PASSKEY}`, 'http://example.test/...'],
        [`http://192.0.2.20:80\t81\n/${PASSKEY}`, 'http://192.0.2.20:8081/...'],
        ['got "https://tracker.example/d41d8cd\n98f00b2\n04e9800".', 'got "https://tracker.example/...".'],
        [`https://us\ner\n:pw@tracker.example/${PASSKEY}`, 'https://tracker.example/...'],
        [`https://tra\ncker\nexample.test/${PASSKEY}`, 'https://trackerexample.test/...'],
        [`https://tracker.\nex\nample/${PASSKEY}`, 'https://tracker.example/...'],
        [`https://tracker.example:\n443\n/${PASSKEY}`, 'https://tracker.example/...'],
        [`https://tracker.example/a\nb\nc/${PASSKEY}`, 'https://tracker.example/...'],
        [`magnet:\v?xt=urn:btih:example&tr=udp%3A%2F%2Fexample.test%2F${PASSKEY}`, '(a magnet link, left out)'],
        [`magnet:\n\f?xt=urn:btih:example&tr=udp%3A%2F%2Fexample.test%2F${PASSKEY}`, '(a magnet link, left out)'],
        [`https://example.test/announce\vfoo\v${PASSKEY}/announce`, 'https://example.test/...'],
        [`udp://tracker\f.example:80/announce?passkey=${PASSKEY}`, 'udp://tracker%0c.example:80/...'],
        [`udp://a\u00a0b.example/${PASSKEY}`, 'udp://a%c2%a0b.example/...'],
        ['See https://example.test/a\n#\tHeading? fine', 'See https://example.test/...\n#\tHeading? fine'],
        ['https://example.com/a\n#1 item', 'https://example.com/...\n#1 item'],
        ['https://example.com/a\n@user please check', 'https://example.com/...\n@user please check'],
        [`https://example.com/commit/${PASSKEY}01234567\n2025 release notes`, 'https://example.com/...\n2025 release notes'],
        ['https://example.com/x\tcolumn2\tcolumn3', 'https://example.com/...\tcolumn2\tcolumn3'],
        ['https://example.com/a?b=1\nNext=2 items', 'https://example.com/...\nNext=2 items'],
        ['Cannot load file:///app/x.js (missing)', 'Cannot load file:///... (missing)'],
        // Combined tab+newline splits, overlong loose authorities, kept+dropped whitespace, and embedded passkeys (#17, #18, #19)
        [`https://trac\tker.exam\nple/announce/${PASSKEY}`, 'https://tracker.example/...'],
        [`https:tra\tcker.ex\nample/announce?passkey=${PASSKEY}`, 'https://tracker.example/...'],
        [`https://tracker.example/an\tnounce\npasskey/${PASSKEY}`, 'https://tracker.example/...'],
        ['https://tracker.example/announce?passkey=d41\td8cd98f00\nb204e9800998ecf8427e&x=1', 'https://tracker.example/...'],
        ['https:192.513/01234567%3\t89abcdef', 'https://192.0.2.1/...'],
        ['https:00000000300.513/0123456789abcdef', 'https://192.0.2.1/...'],
        ['http:0300.513/secret', 'http://192.0.2.1/...'],
        [`https:\fuser:${PASSKEY}@example.test`, 'https://example.test/...'],
        [`https:\f\tuser:${PASSKEY}@example.test/`, 'https://example.test/...'],
        [`https:\f\nuser:${PASSKEY}@example.test`, 'https://example.test/...'],
        [`https://user:${'a\f'.repeat(1200)}@example.test/${PASSKEY}`, '(a URL, left out)'],
        [`https:user:${'a\f'.repeat(1200)}@example.test/${PASSKEY}`, '(a URL, left out)'],
        [`https://tracker.example/a\n${'b-'.repeat(1050)}?apikey=${PASSKEY}`, '(a URL, left out)'],
        [`https://tracker.example/a\n${'b-'.repeat(1050)}?apikey=short123 prose`, '(a URL, left out) prose'],
        [`https://user:\n${'b-'.repeat(1050)}@example.test prose`, '(a URL, left out) prose'],
        ['https://tracker.example/an\nnounce\nphp?apikey=short123 prose', 'https://tracker.example/... prose'],
        ['https://example.test/a?token=x%\n3\n8SECRET', 'https://example.test/...'],
        [`https://example.test/a?token=\n${'-'.repeat(2049)}SECRET`, '(a URL, left out)'],
        ['https://example.test\u2215\nsecret', 'https://example.test/...'],
        ['https://example.test%E2%88%95\nsecret', 'https://example.test/...'],
        [`https://example.test/announce?token=0123456789abcdef0123456789\tabcdef`, 'https://example.test/...'],
        ['https://h.example.test/dl/0123456789abcdef0123456789\nabcdef ok', 'https://h.example.test/... ok'],
        ['https://h.example.test/dl/0123456789abcdef0123456789\vabcdef', 'https://h.example.test/...'],
        ['https://tracker0123456789abcdef.example.test/announce', 'https://tracker***.example.test/...'],
        ['https://trackerabcdefabcdefabcd.example.test/announce', 'https://tracker***.example.test/...'],
        ['https://example.test/x?q=public\nstatus=500', 'https://example.test/...\nstatus=500'],
        ['https://example.test/x?q=public\nRADARR_PORT=7878', 'https://example.test/...\nRADARR_PORT=7878'],
        ['https://one.example.test/a?q=public\nstatus=500\n/media/file.log', 'https://one.example.test/...\nstatus=500\n/media/file.log'],
        [`https://one.example.test/a\nhttps:\t//example.com/${PASSKEY}`, 'https://one.example.test/...\nhttps://example.com/...'],
        ['https://one.example.test/a\nhttps:192.513/01234567\n89abcdef', 'https://one.example.test/...\nhttps://192.0.2.1/...'],
        ['https://one.example.test/a\nhttps:192.513/01234\n56789\nabcdef', 'https://one.example.test/...\nhttps://192.0.2.1/...'],
        ['https://one.example/path\nhttps:192.513/d41d8cd98f%30%30b204e9800998%65cf8427e', 'https://one.example/...\nhttps://192.0.2.1/...'],
        [`https://one.example/path\nmagnet:\v?xt=urn:btih:abc&tr=${PASSKEY}`, 'https://one.example/...\n(a magnet link, left out)'],
        ['https://tracker.example/get\n#token=myshortsecret item', 'https://tracker.example/... item'],
        ['https://tracker.example/d41d8cd%39\n8f00b204', 'https://tracker.example/...'],
        [`https:example.test:${'0'.repeat(2100)}443/${PASSKEY}`, '(a URL, left out)'],
        [`https:user:${PASSKEY}@example.test:${'0'.repeat(2100)}443/announce`, '(a URL, left out)'],
        [`https:example.test${'\t'.repeat(2100)}/${PASSKEY}`, '(a URL, left out)'],
        [`https:example.test${'\n'.repeat(2100)}/${PASSKEY}`, '(a URL, left out)'],
        [`http:${'0'.repeat(2100)}1/${PASSKEY}`, '(a URL, left out)'],
        [`https:${'a.'.repeat(1050)}example/${PASSKEY}`, '(a URL, left out)'],
        [`https:user:pw@\u2215${PASSKEY}`, '(a URL, left out)'],
        [`https:user:pw@%E2%88%95${PASSKEY}`, '(a URL, left out)'],
        [`https:%E2\t%88%95${PASSKEY}`, '(a URL, left out)'],
        [`https://tracker.example/announce\vfoo\t?apikey=${PASSKEY}`, 'https://tracker.example/...'],
        [`https://tracker.example/announce\u00a0foo\n?apikey=${PASSKEY}`, 'https://tracker.example/...'],
        [`udp://tracker\f.example\t/announce?passkey=${PASSKEY}`, 'udp://tracker%0c.example/...'],
        [`udp://tracker\f.example\n/announce?passkey=${PASSKEY}`, 'udp://tracker%0c.example/...'],
        ['https://tracker.example/announce/d41d8cd98f00b204e9\n800\n998ecf8427e', 'https://tracker.example/...'],
        [`https://example.test/${PASSKEY}\nDone`, 'https://example.test/...\nDone'],
        [`https://one.example/path\nhttps:192.513/${PASSKEY}`, 'https://one.example/...\nhttps://192.0.2.1/...'],
        ['See https://example.com/docs\nNotes\n/media/app.log is clean', 'See https://example.com/...\nNotes\n/media/app.log is clean'],
        ['https://example.test/a\nEverything\n/media/file.log', 'https://example.test/...\nEverything\n/media/file.log'],
        [`https://example.test/a?q=x\tz0123456789abcdef`, 'https://example.test/...'],
        [`https://example.test/a\vz0123456789abcdef`, 'https://example.test/...'],
        [`https://example.test/a\fz0123456789abcdef`, 'https://example.test/...'],
        [`https://example.test/a\u00a0z0123456789abcdef`, 'https://example.test/...'],
        ['https:user:s\nmyS3cr3t@tracker.example prose', 'https://tracker.example/... prose'],
        ['https://user:s\nmyS3cr3t@tracker.example prose', 'https://tracker.example/... prose'],
        ['https://u\ns\ner:myS3cr3t@tracker.example prose', 'https://tracker.example/... prose'],
        ['https:///u\nser:myS3cr3t@tracker.example/myS3cr3t prose', 'https://tracker.example/... prose'],
        ['https://tra\ncker\n.example/announce/myS3cr3t prose', 'https://tracker.example/... prose'],
        ['https:192.513:8080/myS3cr3t', 'https://192.0.2.1:8080/...'],
        ['https://tracker.example/a\fmyS3cr3t prose', 'https://tracker.example/... prose'],
        ['https://tracker.example/a\vmyS3cr3t prose', 'https://tracker.example/... prose'],
        ['https://example.test/announce/\u00a0example-key', 'https://example.test/...'],
        ['https://example.test/announce/\u00a0\texample-key', 'https://example.test/...'],
        ['https://example.test/announce/\f\texample-key prose', 'https://example.test/... prose'],
        ['https://example.test/announce/\v\texample-key prose', 'https://example.test/... prose'],
        ['https://example.test/announce/\u00a0\nexample-key', 'https://example.test/...'],
        ['Fetch failed for "https://example.test/\u00a0\texample-key" while processing', 'Fetch failed for "https://example.test/..." while processing'],
        ['Fetch failed for "https://example.test/\u00a0example-key" while processing', 'Fetch failed for "https://example.test/..." while processing'],
        [`magnet://example.test/?token=${PASSKEY}`, 'magnet://example.test/...'],
        [
            `download-magnet:?xt=urn:btih:abc&tr=https%3A%2F%2Fexample.test%2F${PASSKEY}`,
            'download-(a magnet link, left out)'
        ],
        ['https://tracker.example/d41d8cd\n98f00b2\n04e9800.torrent', 'https://tracker.example/...'],
        ['https://tracker.example/d41d8cd\t98f00b2\t04e9800-dl', 'https://tracker.example/...'],
        ['https://d41d8cd\t98f00b2\t04e9800.tracker.example', 'https://***.tracker.example/...'],
        ['https://d41d8cd\n98f00b2\n04e9800.tracker.example', 'https://***.tracker.example/...']
    ])('cuts %j down', (text, expected) => {
        expect(scrubUrls(text)).toBe(expected);
        expect(scrubUrls(text)).not.toContain(PASSKEY);
    });

    it.each([
        'HTTP 500 at /api/v2/torrents/start',
        'could not reach http://192.0.2.20:8081',
        'plain words: nothing to cut',
        'saved to smb://storage.example.test',
        'could not reach http://[2001:db8::1]',
        'redirected to (https://[2001:db8::1]:8443).',
        // #17: ordinary text preserved
        'status HTTP:404 from upstream',
        'listening on http:8080',
        'renamed FTP:Archive.mkv',
        'see https:1.2/docs for details',
        'https:1.2/docs\n'.repeat(200),
        'see https:1.2.3/docs for details',
        'see ws:999.999.999?a=1 for details',
        'check http: status',
        'a bare https:// and http:/ here',
        // #18: bare URLs followed by a line break or tab-delimited status columns
        'could not reach http://192.0.2.20:8081\n- retry later',
        'could not reach http://192.0.2.20:8081\n## Status\nAll quiet.',
        'could not reach http://192.0.2.20:8081/\nNext line of prose.',
        'could not reach http://192.0.2.20:8081\nretry\nstatus:500',
        'could not reach http://192.0.2.20:8081\nretry\nstatus=500',
        'RADARR_URL=https://radarr.example\nRADARR_PORT=7878',
        'Check http://example.com\n@user1 please check',
        'Check http://example.com\n@user.name please check',
        'could not reach https://example.test\nNote:\nfoo:bar',
        'Status:\thttp://192.0.2.20:8081\t200 OK',
        'Status:\thttps://radarr.example\t200 OK',
        'Status:\thttps://radarr.example/\t200 OK',
        'https://example.test/\t200 OK',
        'http://192.0.2.20:8081\tOK',
        'http://192.0.2.20:8081/\tOK',
        // #19: ordinary text with NBSP, hyphens, quotes, Unicode slashes
        'could not reach http://192.0.2.20:8081\u00a0today',
        'saved to smb://storage.example.test\u00a0today',
        'could not reach https://my-media-server.example.test',
        'ratio 3\u22154 and 1\u20442',
        'quoted "https://tracker.example" in prose'
    ])('leaves %j alone', text => {
        expect(scrubUrls(text)).toBe(text);
    });

    it('keeps scrubErrorUrls idempotent on its own placeholder and rejects spoofed placeholders', () => {
        const once = scrubErrorUrls(`refused https://tracker.example/${PASSKEY}/announce`);
        expect(once).toBe('refused https://tracker.example/...');
        expect(scrubErrorUrls(once)).toBe(once);

        // Spoofed `... at` or `...:` inside a raw undici message must not leak trailing keys.
        const spoof1 = scrubErrorUrls(
            `Request cannot be constructed from a URL that includes credentials: https://user:pw@example.test/... at ${PASSKEY}`
        );
        expect(spoof1).not.toContain(PASSKEY);
        expect(spoof1).not.toContain('pw');

        const spoof2 = scrubErrorUrls(`Failed to parse URL from http://example.test/...: apikey ${PASSKEY}`);
        expect(spoof2).not.toContain(PASSKEY);

        // Repeated placeholders must not overflow the call stack.
        const repeated = `${'Failed to parse URL from (a URL, left out): '.repeat(6_000)}Invalid URL`;
        expect(() => scrubErrorUrls(repeated)).not.toThrow();

        // Prefixed undici messages scrub the quoted URL while preserving already-scrubbed ` at <host>` suffixes.
        expect(scrubErrorUrls('radarr unreachable: Failed to parse URL from http://bad host/a?apikey=myS3cr3t')).toBe(
            'radarr unreachable: Failed to parse URL from (a URL, left out)'
        );
        // When both undici prefixes appear, select the earliest eligible prefix so the entire malformed URL is scrubbed.
        expect(
            scrubErrorUrls(
                'Failed to parse URL from http://bad host/a?apikey=myS3cr3t Request cannot be constructed from a URL that includes credentials: http://example.test'
            )
        ).toBe('Failed to parse URL from (a URL, left out)');
        expect(
            scrubErrorUrls(
                'Request cannot be constructed from a URL that includes credentials: http://192.0.2.1:1/... at 192.0.2.1:1'
            )
        ).toBe('Request cannot be constructed from a URL that includes credentials: http://192.0.2.1:1/... at 192.0.2.1:1');
    });
});

describe('a very long value', () => {
    it.each([
        // A regex for the tail would retry from every dot before the `x`.
        ['before more of the URL', `https://tracker.example/${'.'.repeat(200_000)}x`],
        // The walk back covers the whole run.
        ['at its end', `https://tracker.example/${'.'.repeat(200_000)}`],
        // #17: hostile repeated loose special-scheme prefixes (including @, [ and bad % escapes)
        ['repeated loose numeric hosts', 'http:1.2/'.repeat(50_000)],
        ['repeated loose filenames', 'FTP:Archive.mkv|'.repeat(50_000)],
        ['repeated loose non-hosts with trailing slash', `${'http:a,'.repeat(50_000)}/key`],
        ['repeated malformed percent hosts', 'http:bad%zz/'.repeat(10_000)],
        ['repeated http: before @x', `${'http:'.repeat(10_000)}@x`],
        ['repeated http:[ before /', `${'http:['.repeat(10_000)}/`],
        ['repeated http:x, before @', `${'http:x,'.repeat(10_000)}@`],
        ['repeated http:a: before @x/', `${'http:a:'.repeat(10_000)}@x/`],
        ['repeated http:a@ before bad%zz/', `${'http:a@'.repeat(10_000)}bad%zz/`],
        ['repeated ws: before @[1/ blocks', `${'ws:'.repeat(675)}@[1/`.repeat(200)],
        ['repeated ws:@1/ blocks', `${'ws:@1/'.repeat(340)} `.repeat(200)],
        ['repeated ws:256.0? blocks', `${'ws:256.0?'.repeat(220)} `.repeat(200)],
        ['repeated ws:hex+nbsp blocks', `${'ws:0123456789abcdef\u00a0'.repeat(100)} `.repeat(200)],
        // #18: hostile runs of tabs and line breaks
        ['many tabs before a query', `https://tracker.example/get${'\t'.repeat(200_000)}?apikey=${PASSKEY}`],
        ['many newlines before ordinary text', `https://tracker.example/get${'\n'.repeat(200_000)}Next line`],
        ['many short lines with URLs', 'https://tracker.example/get\n'.repeat(25_000)],
        ['many 1-char lines after a path', `https://example.test/a${'\nx'.repeat(50_000)}`],
        ['many newline words after a path', `https://example.test/a${'\nword'.repeat(50_000)}`],
        ['many tab columns after a path', `https://example.test/a${'\tcol'.repeat(50_000)}`],
        ['many nbsp words after a path', `https://example.test/a${'\u00a0word'.repeat(50_000)}`],
        ['repeated http: before trailing dots', `${'http:'.repeat(20_000)}${'.'.repeat(20_000)}`],
        ['repeated https: before trailing bracket', `${'https:'.repeat(16_000)}x]`],
        ['tabs and colons', 'https\t:'.repeat(50_000)]
    ])('handles %s in linear time', (_why, text) => {
        const started = Date.now();
        scrubUrls(text);
        shownValue(text);
        expect(Date.now() - started).toBeLessThan(2_000);
    });

    it('recognizes stack frames and header boundaries in strictly linear time', () => {
        const started = Date.now();
        scrubErrorStack(`Error: x\n    at fn${' '.repeat(80_000)}!`);
        scrubErrorStack(`    at a${' '.repeat(80_000)}(node:foo:1:1)x`);
        scrubErrorStack('a'.repeat(64_000), 'a'.repeat(32_000), 'abc');
        scrubErrorStack(`Error: ${'a: '.repeat(130_000)}`, 'zz', 'y');
        scrubErrorStack(': \n'.repeat(32_000), `${'\n: '.repeat(15_999)}\n:X`, 'y');
        expect(Date.now() - started).toBeLessThan(500);
    });

    it('is handled in linear time', () => {
        const long = 'a'.repeat(400_000);
        const started = Date.now();
        expect(shownValue(long)).toBe(long);
        expect(scrubUrls(long)).toBe(long);
        expect(Date.now() - started).toBeLessThan(2_000);
    });
});

describe('the audit log', () => {
    it('keeps no passkey from a refusal, whichever field the URL was pasted into', () => {
        const audit = WriteAudit.ephemeral();
        const id = audit.begin({ tool: 't', service: 's', operation: 'o', tier: 'safe', target: 'x', args: {}, caller: 'c' });
        audit.settle(id, 'denied', `nothing named "https://tracker.example/${PASSKEY}/announce"`);
        expect(JSON.stringify(audit.recent())).not.toContain(PASSKEY);
        expect(JSON.stringify(audit.recent())).toContain('https://tracker.example/...');
    });
});
