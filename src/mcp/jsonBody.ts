/**
 * Reading the request body, so a failure to read it is still JSON.
 *
 * The request-side half of `plainJson.ts`. That one makes sure a client asking
 * for JSON is *answered* in JSON; this one makes sure it is *refused* in JSON,
 * which was the last path where it was not.
 *
 * A body that does not parse is answered with `-32700`, the code the JSON-RPC
 * spec reserves for exactly this. Plain text here would be the same failure as
 * the 406 that started #103: a caller that spoke JSON, was answered in
 * something else, and had no parser for the reason it was given.
 *
 * Only a POST is parsed. Plenty of HTTP clients set a default
 * `Content-Type: application/json` on every request they make, including the
 * one probing `GET /mcp` for a stream. Parsing that absent body would answer
 * 400 for a body that was never claimed to exist, hiding the 405 that actually
 * describes this endpoint.
 */

import { isJsonContentType } from '@modelcontextprotocol/server';
import type { Context, Next } from 'hono';

/**
 * The JSON-RPC parse error. `id` is null because there is no parsed body to
 * read one from, which is what the spec says to send when the request could
 * not be understood well enough to identify it.
 */
const PARSE_ERROR = {
    jsonrpc: '2.0',
    id: null,
    error: { code: -32700, message: 'Parse error: the request body is not valid JSON.' }
} as const;

/**
 * Parses a JSON body into `parsedBody`, which `/mcp` hands to the transport.
 *
 * A request that does not declare JSON is left completely alone: a POST with
 * `text/plain`, or with no content type at all, is the transport's to refuse
 * and it already answers 415 in JSON. Parsing it here would replace that with a
 * parse error, which names the wrong problem; the body is not the complaint,
 * the media type is.
 */
export async function claimJsonBody(c: Context, next: Next): Promise<Response | void> {
    if (!isJsonContentType(c.req.header('content-type'))) return next();

    // A GET or DELETE carries no body to parse; the transport answers it 405.
    if (c.req.method !== 'POST') return next();

    try {
        // Cloned, because the transport reads the request stream itself on any
        // path that does not hand it a body.
        c.set('parsedBody', await c.req.raw.clone().json());
    } catch {
        return c.json(PARSE_ERROR, 400);
    }

    return next();
}
