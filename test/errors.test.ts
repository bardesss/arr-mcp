import { describe, expect, it } from 'vitest';
import { ServiceError, classifyFetchError, classifyHttpStatus } from '../src/core/errors.ts';

describe('ServiceError.message', () => {
    it('produces actionable text naming the service, cause, and target', () => {
        const err = new ServiceError('Unreachable', 'bazarr', 'connection refused at 192.168.1.20:6767');
        expect(err.message).toBe('bazarr unreachable: connection refused at 192.168.1.20:6767');
    });

    it('appends the remedy when one is known', () => {
        const err = new ServiceError('AuthFailed', 'radarr', 'HTTP 401 at /api/v3/system/status', {
            remedy: 'The API key is wrong. Radarr → Settings → General.'
        });
        expect(err.message).toBe(
            'radarr auth failed: HTTP 401 at /api/v3/system/status. The API key is wrong. Radarr → Settings → General.'
        );
    });

    it('never leaks a stack trace into model-facing text', () => {
        const err = new ServiceError('UpstreamError', 'radarr', 'boom');
        expect(err.message).not.toContain('at ');
        expect(err.message).not.toContain(import.meta.url);
    });

    it('preserves the original error as cause for logs without exposing it to the model', () => {
        const original = new Error('socket hang up');
        const err = new ServiceError('Timeout', 'sonarr', 'no response', { cause: original });
        expect(err.cause).toBe(original);
        expect(err.message).not.toContain('socket hang up');
    });

    // The MCP SDK's own catch around a tool handler reads `error.message` and
    // nothing else, so a remedy that lived anywhere else would never reach a
    // caller.
    it('includes the remedy, since .message is what a thrown error is caught as', () => {
        const err = new ServiceError('AuthFailed', 'radarr', 'HTTP 401 at /api/v3/system/status', {
            remedy: 'The API key is wrong. Radarr → Settings → General.'
        });
        expect(err.message).toBe(
            'radarr auth failed: HTTP 401 at /api/v3/system/status. The API key is wrong. Radarr → Settings → General.'
        );
    });

    it('omits the trailing dash when there is no remedy', () => {
        const err = new ServiceError('UpstreamError', 'radarr', 'boom');
        expect(err.message).toBe('radarr upstream error: boom');
    });
});

describe('classifyHttpStatus', () => {
    it.each([
        [401, 'AuthFailed'],
        [403, 'AuthFailed'],
        [404, 'NotFound'],
        [429, 'RateLimited'],
        [500, 'UpstreamError'],
        [502, 'UpstreamError']
    ])('maps HTTP %i to %s', (status, kind) => {
        expect(classifyHttpStatus(status, 'radarr', 'http://h/api')?.kind).toBe(kind);
    });

    it('returns undefined for a success status', () => {
        expect(classifyHttpStatus(200, 'radarr', 'http://h/api')).toBeUndefined();
    });

    it('returns undefined for a 3xx redirect', () => {
        expect(classifyHttpStatus(302, 'radarr', 'http://h/api')).toBeUndefined();
    });

    it('gives a 404 the wrong-base-path remedy, not a generic message', () => {
        expect(classifyHttpStatus(404, 'radarr', 'http://h/api/v3/system/status')?.remedy).toMatch(/base path/i);
    });

    it('gives a 404 on Radarr’s real get-by-id path a missing-item remedy, not the base-path one', () => {
        // The reported bug, live: GET /api/v3/movie/{id} for an id that does
        // not exist. Nothing about the base URL is wrong here. The id is the
        // *last* path segment.
        const remedy = classifyHttpStatus(404, 'radarr', 'http://h/api/v3/movie/999999')?.remedy;
        expect(remedy).not.toMatch(/base path/i);
        expect(remedy).toMatch(/id/i);
    });

    it('gives a 404 on Sonarr’s real get-by-id path the same missing-item remedy', () => {
        const remedy = classifyHttpStatus(404, 'sonarr', 'http://h/api/v3/series/42')?.remedy;
        expect(remedy).not.toMatch(/base path/i);
        expect(remedy).toMatch(/id/i);
    });

    it('gives the missing-item remedy when the id is in the middle of the path, not just the end', () => {
        // Real media-server path used by get_playback (Emby's, in emby.ts):
        // `/Users/${userId}/Items/Resume` — the id sits between two words, and
        // the trailing segment ("Resume") looks exactly like a collection.
        // Classifying on the last segment alone would blame the base URL for
        // what is far more likely a stale or wrong user id.
        const remedy = classifyHttpStatus(
            404,
            'jellyfin',
            'http://h/Users/8a1e21b1a1b04c1b8a1e21b1a1b04c1b/Items/Resume'
        )?.remedy;
        expect(remedy).not.toMatch(/base path/i);
        expect(remedy).toMatch(/id/i);
    });

    it('keeps the base-path remedy for a 404 on a collection endpoint with no id anywhere in the path', () => {
        // GET /api/v3/movie (the collection itself, no id segment at all)
        // 404ing means the base path is wrong — that route always exists.
        // Also exercises a version segment ("v3") staying endpoint-vocabulary
        // rather than being read as an opaque id-shaped token.
        expect(classifyHttpStatus(404, 'radarr', 'http://h/api/v3/movie')?.remedy).toMatch(/base path/i);
    });

    it('keeps the base-path remedy for SABnzbd’s single fixed endpoint', () => {
        // SABnzbd never puts an id in the path — ids travel as query
        // parameters (?name=...) — so a 404 here is unambiguously the base
        // path, and that must not change.
        expect(classifyHttpStatus(404, 'sabnzbd', 'http://h/api')?.remedy).toMatch(/base path/i);
    });

    it('keeps the base-path remedy for Transmission’s single fixed RPC endpoint', () => {
        expect(classifyHttpStatus(404, 'transmission', 'http://h/transmission/rpc')?.remedy).toMatch(/base path/i);
    });

    it('hedges rather than guessing when a path segment is neither an id nor endpoint vocabulary', () => {
        // A hyphenated slug is not a plain word (collection-shaped) and not a
        // number or GUID (id-shaped) — genuinely unclear from the path alone.
        const remedy = classifyHttpStatus(404, 'radarr', 'http://h/api/v3/movie/the-matrix-1999')?.remedy;
        expect(remedy).toMatch(/id/i);
        expect(remedy).toMatch(/base path|url/i);
    });

    it('names the path but not the host in the detail, so keys in query strings cannot leak', () => {
        const err = classifyHttpStatus(401, 'radarr', 'http://h:7878/api/v3/system/status?apikey=secret');
        expect(err?.detail).toContain('/api/v3/system/status');
        expect(err?.detail).not.toContain('secret');
    });

    // #28: secret path segments are masked without losing 404 classification.
    it('masks key-like path segments in HTTP errors while keeping 404 classification intact', () => {
        const key = 'd41d8cd98f00b204e9800998ecf8427e';
        const authErr = classifyHttpStatus(401, 'radarr', `http://example.test:7878/${key}/api/v3/system/status`);
        expect(authErr?.detail).toBe('HTTP 401 at /***/api/v3/system/status');
        expect(authErr?.message).not.toContain(key);

        const joinedErr = classifyHttpStatus(401, 'radarr', `http://example.test:7878/prefix-${key}/api/v3/movie`);
        expect(joinedErr?.detail).toBe('HTTP 401 at /prefix-***/api/v3/movie');

        const encodedKey = 'd41d8cd98f00%62204e9800998ecf8427e';
        const encodedErr = classifyHttpStatus(401, 'radarr', `http://example.test:7878/${encodedKey}/api/v3/movie`);
        expect(encodedErr?.detail).toBe('HTTP 401 at /***/api/v3/movie');

        // Malformed %zz in the same segment neither defeats masking nor gets corrupted,
        // non-ASCII UTF-8 %C3%A9 stays intact without false-positive masking, and %0A stays escaped.
        const malformedErr = classifyHttpStatus(404, 'radarr', `http://example.test:7878/api/%0A${encodedKey}%zz/items`);
        expect(malformedErr?.detail).toBe('HTTP 404 at /api/%0A***%zz/items');
        expect(malformedErr?.detail).not.toContain('\n');

        expect(classifyHttpStatus(404, 'radarr', 'http://example.test:7878/%zz0123456789abcdef')?.detail).toBe(
            'HTTP 404 at /%zz***'
        );
        expect(classifyHttpStatus(401, 'radarr', 'http://example.test:7878/%g0123456789abcdef')?.detail).toBe(
            'HTTP 401 at /%g***'
        );
        expect(classifyHttpStatus(404, 'radarr', `http://example.test:7878/%zz${key}`)?.detail).toBe(
            'HTTP 404 at /%zz***'
        );
        expect(classifyHttpStatus(404, 'radarr', `http://example.test:7878/api/%C3%A9${key}`)?.detail).toBe(
            'HTTP 404 at /api/%C3%A9***'
        );
        expect(classifyHttpStatus(404, 'radarr', 'http://example.test:7878/api/%C3%A90123456789abcd')?.detail).toBe(
            'HTTP 404 at /api/%C3%A90123456789abcd'
        );
        expect(classifyHttpStatus(401, 'radarr', 'http://bad host:7878/api/v3/movie?apikey=short_secret')?.detail).toBe(
            'HTTP 401 at (a URL, left out)'
        );

        // A 32-hex Jellyfin user id still classifies as a missing item even though the segment is masked.
        const notFound = classifyHttpStatus(404, 'jellyfin', `http://example.test/Users/${key}/Items/Resume`);
        expect(notFound?.detail).toBe('HTTP 404 at /Users/***/Items/Resume');
        expect(notFound?.remedy).toMatch(/id/i);
        expect(notFound?.remedy).not.toMatch(/base path/i);

        // Ordinary numeric ids and collection words stay untouched, and relative paths strip query strings.
        expect(classifyHttpStatus(404, 'radarr', 'http://example.test/api/v3/movie/999999')?.detail).toBe(
            'HTTP 404 at /api/v3/movie/999999'
        );
        expect(classifyHttpStatus(404, 'radarr', '/api/v3?apikey=sh0rt')?.detail).toBe('HTTP 404 at /api/v3');
        // Embedded URLs inside a parsed pathname are scrubbed too.
        const embedded = classifyHttpStatus(
            500,
            'radarr',
            'http://example.test/proxy/https://user:myS3cr3t@tracker.example/myS3cr3t'
        );
        expect(embedded?.detail).not.toContain('myS3cr3t');
    });
});

describe('classifyFetchError', () => {
    it('maps DNS failure to Unreachable with a DNS remedy', () => {
        const e = Object.assign(new Error('getaddrinfo ENOTFOUND nope'), { code: 'ENOTFOUND' });
        const out = classifyFetchError(e, 'radarr', 'http://nope:7878');
        expect(out.kind).toBe('Unreachable');
        expect(out.remedy).toMatch(/hostname/i);
    });

    it('maps connection refused to Unreachable', () => {
        const e = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
        expect(classifyFetchError(e, 'radarr', 'http://h:7878').kind).toBe('Unreachable');
    });

    it('maps an AbortError to Timeout', () => {
        const e = Object.assign(new Error('aborted'), { name: 'AbortError' });
        expect(classifyFetchError(e, 'radarr', 'http://h:7878').kind).toBe('Timeout');
    });

    it('maps a TimeoutError to Timeout', () => {
        const e = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
        expect(classifyFetchError(e, 'radarr', 'http://h:7878').kind).toBe('Timeout');
    });

    it('maps a firewall-blocked connection to a remedy that names the firewall', () => {
        // Windows reports this as EACCES on connect, which reads like a
        // permission problem and sends people looking in the wrong place.
        const e = Object.assign(new TypeError('fetch failed'), {
            cause: { code: 'EACCES', message: 'connect EACCES 192.168.1.20:7878' }
        });
        const out = classifyFetchError(e, 'radarr', 'http://192.168.1.20:7878');

        expect(out.kind).toBe('Unreachable');
        expect(out.remedy).toMatch(/firewall/i);
    });

    it('maps an unroutable address to Unreachable with a routing remedy', () => {
        const e = Object.assign(new TypeError('fetch failed'), { cause: { code: 'EHOSTUNREACH' } });
        const out = classifyFetchError(e, 'radarr', 'http://10.9.9.9:7878');

        expect(out.kind).toBe('Unreachable');
        expect(out.remedy).toMatch(/not reachable|network/i);
    });

    it('maps a connect timeout to Unreachable, not Timeout, so reads do not retry a dead address', () => {
        const e = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ETIMEDOUT' } });
        expect(classifyFetchError(e, 'radarr', 'http://10.9.9.9:7878').kind).toBe('Unreachable');
    });

    it('surfaces the underlying cause rather than undici’s opaque "fetch failed"', () => {
        const e = Object.assign(new TypeError('fetch failed'), {
            cause: { code: 'ESOMETHINGNEW', message: 'connect ESOMETHINGNEW 192.168.1.20:7878' }
        });
        const out = classifyFetchError(e, 'radarr', 'http://192.168.1.20:7878');

        expect(out.detail).toContain('ESOMETHINGNEW');
        expect(out.detail).not.toBe('fetch failed at 192.168.1.20:7878');
    });

    it('maps a TLS certificate failure to Unreachable with a TLS remedy', () => {
        const e = Object.assign(new Error('self-signed'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
        expect(classifyFetchError(e, 'radarr', 'https://h:7878').remedy).toMatch(/certificate/i);
    });

    it('reads the error code from a nested cause, as undici reports it', () => {
        const e = Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
        expect(classifyFetchError(e, 'radarr', 'http://h:7878').remedy).toMatch(/listening/i);
    });

    it('falls back to Unreachable for an unrecognised failure without throwing', () => {
        const out = classifyFetchError({ weird: true }, 'radarr', 'http://h:7878');
        expect(out.kind).toBe('Unreachable');
        expect(out.message).toContain('radarr');
    });

    it('keeps credentials and query strings out of the detail', () => {
        const e = new TypeError(
            'Request cannot be constructed from a URL that includes credentials: http://user:s3cret@host:1/api?mode=version&apikey=abc'
        );
        const text = classifyFetchError(e, 'sabnzbd', 'http://host:1').message;
        expect(text).not.toContain('s3cret');
        expect(text).not.toContain('abc');
        expect(text).toContain('includes credentials: http://host:1/...');
    });

    // #20: this scrub kept the path, so a key in it reached a read tool's error.
    it('keeps a key in the path out of the detail', () => {
        const key = 'd41d8cd98f00b204e9800998ecf8427e';
        const e = Object.assign(new TypeError('fetch failed'), {
            cause: { code: 'ESOMETHINGNEW', message: `bad response from http://host:1/${key}/api?x=1#frag` }
        });
        const out = classifyFetchError(e, 'sabnzbd', 'http://host:1');
        expect(out.message).not.toContain(key);
        expect(out.detail).toBe('bad response from http://host:1/... at host:1');
    });

    it('cuts every URL down to scheme and host', () => {
        const cases: [string, string][] = [
            ['refused http://user:pw@host:1/key/path?apikey=abc', 'refused http://host:1/...'],
            ['refused https://0123456789abcdef0123.example.org/announce', 'refused https://***.example.org/...'],
            ['refused http://host:1 and http://host:2/.', 'refused http://host:1 and http://host:2/'],
            // Punctuation after a bare origin can be its path, so it goes too, and counts toward the length.
            ['refused http://host:1/);,:..', 'refused http://host:1/'],
            [`refused http://host:1/${')'.repeat(3000)}`, 'refused (a URL, left out)'],
            [`refused http://${'.'.repeat(3000)}`, 'refused (a URL, left out)'],
            ["Failed to parse URL from 'http://host:1/key?apikey=abc'.", "Failed to parse URL from 'http://host:1/..."],
            // Folded to `/` by the parser, but the key is in the text as written.
            ['refused http://host:1/abc/%2e%2e', 'refused http://host:1/...'],
            // A serialiser leaves a backtick raw in a query and in a host, so neither ends the URL.
            ['refused http://host:1/?apikey=ab`cdef', 'refused http://host:1/...'],
            ['refused http://a`b.example/api?apikey=abc', 'refused http://a`b.example/...'],
            [
                'Request cannot be constructed from a URL that includes credentials: http://user:s3cret@a`b.example/api?apikey=abc',
                'Request cannot be constructed from a URL that includes credentials: http://a`b.example/...'
            ],
            ['refused http://user:s3c`ret@example.com/path?apikey=abc', 'refused http://example.com/...'],
            ['refused https://0123456789abcdef0123`x.example/', 'refused https://***`x.example/...'],
            // A long scheme is still a scheme, and digits before its first letter are the sentence's.
            [`refused a${'0'.repeat(40)}://user:pw@host:1/?apikey=abc`, `refused a${'0'.repeat(40)}://host:1/...`],
            ['version 1.5http://host:1/key', 'version 1.5http://host:1/...'],
            // A parser keeps a quote raw in a host, so a quote does not end the URL either.
            ['refused http://a"b.example/key?apikey=abc', 'refused http://a"b.example/...'],
            ['Failed to parse URL from "http://host:1/key?apikey=abc".', 'Failed to parse URL from "http://host:1/...'],
            // A passkey-like run is masked whatever sits beside it in the host.
            ["refused https://0123456789abcdef0123's.example/", "refused https://***'s.example/..."],
            ['refused https://0123456789abcdef0123)y.example/', 'refused https://***)y.example/...'],
            ['refused https://0123456789abcdef0123.', 'refused https://***/...'],
            // Punctuation after a cut URL may end its query, and nothing says where the URL stops, so it goes with it.
            ['includes credentials: http://user:pw@host:1/?password=);,:..', 'includes credentials: http://host:1/...'],
            ['see (http://host:1/?password=);,:..).', 'see (http://host:1/...'],
            ['try (http://host:1/?password=);,:.. first)', 'try (http://host:1/... first)'],
            ['[http://host:1/key]', '[http://host:1/...'],
            ['refused http://[2001:db8::1]/key', 'refused http://[2001:db8::1]/...'],
            // Only normalised, so nothing to cut.
            ['refused HTTP://Host:1/ and http://host:80/', 'refused HTTP://Host:1/ and http://host:80/'],
            ['refused http://[2001:db8::1]', 'refused http://[2001:db8::1]'],
            // Left as written only when the text as written needs nothing masked or dropped.
            ['refused http://0000000000000000000000000001/', 'refused http://0.0.0.1/...'],
            ['refused http://host:1\u001b', 'refused http://host:1/...'],
            // Nothing a URL parser refuses is left whole, and nor is a URL far longer than any address.
            ['refused http://[2001:db8::1/key?apikey=abc', 'refused (a URL, left out)'],
            [`refused http://host:1/${'a'.repeat(3000)}`, 'refused (a URL, left out)'],
            // Not addresses.
            ['a bare https:// here, and ://abc', 'a bare https:// here, and ://abc']
        ];
        for (const [message, expected] of cases) {
            expect(classifyFetchError(new Error(message), 'radarr', 'http://h:7878').detail).toBe(`${expected} at h:7878`);
        }
    });

    it('cuts the URL Node quotes when it refuses one with credentials', () => {
        const refusal = (() => {
            try {
                return new Request('http://user:pw@host.example/?password=);,:..');
            } catch (err) {
                return err;
            }
        })();
        const detail = classifyFetchError(refusal, 'radarr', 'http://h:7878').detail;
        expect(detail).toBe('Request cannot be constructed from a URL that includes credentials: http://host.example/... at h:7878');
    });

    it('reads a long message quickly', () => {
        const started = Date.now();
        for (const message of ['a'.repeat(400_000), `${'a'.repeat(400_000)}://`, 'a://'.repeat(100_000), '0://'.repeat(100_000), 'a:// '.repeat(80_000), `http://h/${"'.".repeat(200_000)}x`]) {
            classifyFetchError(new Error(message), 'radarr', 'http://h:7878');
        }
        expect(Date.now() - started).toBeLessThan(2_000);
    });

    it('leaves a URL with nothing but scheme and host as it is', () => {
        const out = classifyFetchError(new Error('nothing at http://host:1/'), 'radarr', 'http://host:1');
        expect(out.detail).toBe('nothing at http://host:1/ at host:1');
    });

    it('does not throw when the url is unparseable', () => {
        const e = Object.assign(new Error('nope'), { code: 'ECONNREFUSED' });
        expect(() => classifyFetchError(e, 'radarr', 'not a url')).not.toThrow();
    });

    // #28: passkey-like host labels in the appended request host are masked to match the message scrub.
    it('masks passkey-like host labels in the appended request host', () => {
        const key = 'd41d8cd98f00b204e9800998ecf8427e';
        const connRefused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
        const out = classifyFetchError(connRefused, 'radarr', `https://${key}.service.example:8443/api`);
        expect(out.detail).toBe('connection refused at ***.service.example:8443');
        expect(out.message).not.toContain(key);

        const joined = classifyFetchError(
            new Error(`refused https://node-${key}.service.example/${key}`),
            'radarr',
            `https://node-${key}.service.example/api`
        );
        expect(joined.detail).toBe('refused https://node-***.service.example/... at node-***.service.example');
        expect(joined.message).not.toContain(key);
    });

    // #28: stored causes from real undici/fetch errors are scrubbed so serialising cause never leaks secrets.
    it('scrubs the stored cause on real undici errors while keeping stack frames and error codes', async () => {
        const key = 'd41d8cd98f00b204e9800998ecf8427e';

        const credErr = await fetch(`http://user:${key}@192.0.2.1:1/${key}/api?apikey=${key}`).catch((e: unknown) => e);
        const credOut = classifyFetchError(credErr, 'radarr', 'http://192.0.2.1:1');
        const credCause = credOut.cause as Error;
        expect(credCause).toBeInstanceOf(Error);
        expect(credCause.message).not.toContain(key);
        expect(credCause.message).toContain('http://192.0.2.1:1/...');
        expect(credCause.stack).not.toContain(key);

        const invalidErr = await fetch(`http://[invalid/${key}?apikey=${key}`).catch((e: unknown) => e);
        const invalidOut = classifyFetchError(invalidErr, 'radarr', 'http://example.test:7878');
        const invalidCause = invalidOut.cause as Error & { cause?: Error & { code?: string; input?: string } };
        expect(invalidCause.message).not.toContain(key);
        expect(invalidCause.stack).not.toContain(key);
        expect(invalidCause.cause?.code).toBe('ERR_INVALID_URL');
        expect(invalidCause.cause?.input).not.toContain(key);
        expect(invalidCause.cause?.input).toBe('(a URL, left out)');

        // Spaces and malformed loose URLs in real undici rejections must not leak anything after the space.
        const spaceCredErr = await fetch(`http://user:s3cret@example.test/a b?apikey=${key}`).catch((e: unknown) => e);
        const spaceCredOut = classifyFetchError(spaceCredErr, 'radarr', 'http://example.test');
        expect(spaceCredOut.message).not.toContain(key);
        expect(spaceCredOut.message).not.toContain('s3cret');
        expect((spaceCredOut.cause as Error).message).not.toContain(key);
        expect((spaceCredOut.cause as Error).stack).not.toContain(key);

        const badHostSpaceErr = await fetch(`http://user:${key}@bad host/api?apikey=${key}`).catch((e: unknown) => e);
        const badHostSpaceOut = classifyFetchError(badHostSpaceErr, 'radarr', `http://bad host/api?apikey=${key}`);
        expect(badHostSpaceOut.message).not.toContain(key);
        expect(badHostSpaceOut.detail).toContain('at (a URL, left out)');
        expect((badHostSpaceOut.cause as Error).message).not.toContain(key);
        expect(((badHostSpaceOut.cause as { cause?: { input?: string } }).cause)?.input).toBe('(a URL, left out)');

        const badLooseErr = await fetch(`http:bad%zz.test/?apikey=${key}`).catch((e: unknown) => e);
        const badLooseOut = classifyFetchError(badLooseErr, 'radarr', 'http://example.test');
        expect(badLooseOut.message).not.toContain(key);
        expect((badLooseOut.cause as Error).message).not.toContain(key);
        expect(((badLooseOut.cause as { cause?: { input?: string } }).cause)?.input).toBe('(a URL, left out)');

        // Multi-line undici rejections and spoofed `... at` URLs must not leak lines or credentials.
        const multiLineErr = await fetch(`https://bad host/a\nb?token=${key}`).catch((e: unknown) => e);
        const multiLineOut = classifyFetchError(multiLineErr, 'radarr', 'https://example.test');
        expect(multiLineOut.message).not.toContain(key);
        expect((multiLineOut.cause as Error).message).not.toContain(key);
        expect((multiLineOut.cause as Error).stack).not.toContain(key);

        const spoofAtErr = await fetch(`https://user:s3cret@example.test/... at ${key}`).catch((e: unknown) => e);
        const spoofAtOut = classifyFetchError(spoofAtErr, 'radarr', 'https://example.test');
        expect(spoofAtOut.message).not.toContain(key);
        expect(spoofAtOut.message).not.toContain('s3cret');
        expect(spoofAtOut.cause).toBeInstanceOf(TypeError);

        // Unclassified transport errors naming a passkey host must mask it in detail as well as cause,
        // including hosts with `$&` metacharacters or percent-encoded characters.
        const passHost = `foo-${key}.example.test`;
        const certMismatch = classifyFetchError(
            new Error(`Hostname does not match: ${passHost} is not in cert`),
            'radarr',
            `https://${passHost}/api`
        );
        expect(certMismatch.detail).toBe('Hostname does not match: foo-***.example.test is not in cert at foo-***.example.test');
        expect(certMismatch.message).not.toContain(key);

        const dollarHost = `$&${key}.example.test`;
        const dollarOut = classifyFetchError(new Error(`bad ${dollarHost}`), 'radarr', `https://${dollarHost}/api`);
        expect(dollarOut.detail).toBe('bad $&***.example.test at $&***.example.test');
        expect(dollarOut.message).not.toContain(key);

        const pctHost = 'foo-%30123456789abcdef0123456789abcdef.example.test';
        const pctOut = classifyFetchError(new Error(`cert mismatch for ${pctHost}`), 'radarr', `https://${pctHost}/api`);
        expect(pctOut.detail).toBe('cert mismatch for foo-***.example.test at foo-***.example.test');
        expect(pctOut.message).not.toContain('123456789abcdef');

        // Undici rejections containing forged cause separators or forged V8 frame lines must not leak.
        for (const forgedUrl of [
            `https://bad host/a\ncaused by: token=${key}`,
            `http://example.test:99999/...: Invalid URL: apikey=${key}`,
            `https://bad host/a\n    at note (node:example/${key}:1:1)`,
            `https://bad host/a\n    at node: apikey=${key}`,
            `https://bad host/a\n    at apikey=${key}:1:2`
        ]) {
            const forgedErr = await fetch(forgedUrl).catch((e: unknown) => e);
            const forgedOut = classifyFetchError(forgedErr, 'radarr', 'https://example.test');
            expect(forgedOut.message).not.toContain(key);
            expect((forgedOut.cause as Error).message).not.toContain(key);
            expect((forgedOut.cause as Error).stack).not.toContain(key);
        }

        // Plain non-URL `input` metadata on custom errors is left intact.
        const customInput = Object.assign(new Error('validation failed'), { input: 'foo: bar' });
        const customOut = classifyFetchError(customInput, 'radarr', 'https://example.test');
        expect((customOut.cause as { input?: string }).input).toBe('foo: bar');

        // Real undici DNS ENOTFOUND on a Unicode-slash host must not leak the Punycode-merged key.
        const shortKey = '0123456789abcdef';
        const unicodeSlashUrl = `https://tracker.test\u2215${shortKey}.invalid/`;
        const unicodeDnsErr = await fetch(unicodeSlashUrl).catch((e: unknown) => e);
        const unicodeDnsOut = classifyFetchError(unicodeDnsErr, 'radarr', unicodeSlashUrl);
        expect(unicodeDnsOut.detail).toBe('DNS lookup failed for tracker.test');
        expect(unicodeDnsOut.message).not.toContain(shortKey);
        expect(JSON.stringify(unicodeDnsOut.cause)).not.toContain(shortKey);
        expect((unicodeDnsOut.cause as { cause?: { message?: string; hostname?: string } }).cause?.message).not.toContain(
            shortKey
        );
        expect((unicodeDnsOut.cause as { cause?: { hostname?: string } }).cause?.hostname).toBe('tracker.test');
    });

    it('masks passkey hostnames in DNS causes and preserves AggregateError and URL-bearing causes', () => {
        const key = 'd41d8cd98f00b204e9800998ecf8427e';
        const dnsHost = `foo-${key}.example.test`;
        const dnsErr = Object.assign(new Error(`getaddrinfo ENOTFOUND ${dnsHost}`), {
            code: 'ENOTFOUND',
            hostname: dnsHost
        });
        const dnsOut = classifyFetchError(dnsErr, 'radarr', `https://${dnsHost}/api`);
        const dnsCause = dnsOut.cause as Error & { code?: string; hostname?: string };
        expect(dnsOut.detail).toBe('DNS lookup failed for foo-***.example.test');
        expect(dnsCause.code).toBe('ENOTFOUND');
        expect(dnsCause.hostname).toBe('foo-***.example.test');
        expect(dnsCause.message).toBe('getaddrinfo ENOTFOUND foo-***.example.test');
        expect(dnsCause.stack).not.toContain(key);

        const agg = new AggregateError(
            [new Error(`failed https://example.test/${key}/api`)],
            `all failed https://example.test/${key}`
        );
        const aggOut = classifyFetchError(agg, 'radarr', 'https://example.test');
        expect(aggOut.cause).toBeInstanceOf(AggregateError);
        const aggCause = aggOut.cause as AggregateError;
        expect(aggCause.message).toBe('all failed https://example.test/...');
        expect((aggCause.errors[0] as Error).message).toBe('failed https://example.test/...');
        expect(Object.keys(aggCause)).not.toContain('errors');

        const urlCarrier = Object.assign(new Error('bad target'), {
            url: new URL(`https://example.test/${key}?apikey=${key}`)
        });
        const urlOut = classifyFetchError(urlCarrier, 'radarr', 'https://example.test');
        expect(JSON.stringify(urlOut.cause)).not.toContain(key);
    });

    it('keeps a clean cause unchanged and handles cyclic causes without looping', () => {
        const clean = Object.assign(new Error('connect ECONNREFUSED 192.0.2.1:7878'), { code: 'ECONNREFUSED' });
        expect(classifyFetchError(clean, 'radarr', 'http://192.0.2.1:7878').cause).toBe(clean);

        const key = 'd41d8cd98f00b204e9800998ecf8427e';
        const cyclic = new Error(`failed at https://example.test/${key}`) as Error & { cause?: unknown };
        cyclic.cause = cyclic;
        const out = classifyFetchError(cyclic, 'radarr', 'https://example.test');
        const cause = out.cause as Error & { cause?: unknown };
        expect(cause.message).toBe('failed at https://example.test/...');
        expect(cause.cause).toBe(cause);

        // Non-string URL message or throwing cause getter on a fetch rejection must not throw or leak.
        const urlMsgErr = { message: new URL(`https://user:${key}@example.test/secret`) };
        const urlMsgOut = classifyFetchError(urlMsgErr, 'radarr', 'https://example.test');
        expect(urlMsgOut.message).not.toContain(key);

        const throwingCauseGetter = {};
        Object.defineProperty(throwingCauseGetter, 'cause', {
            get() {
                throw new Error('getter threw');
            }
        });
        expect(() => classifyFetchError(throwingCauseGetter, 'radarr', 'https://example.test')).not.toThrow();
    });
});
