import { describe, expect, it } from 'vitest';
import { ConfirmTokens, CONFIRM_TTL_MS, type WriteIntent } from '../src/core/confirm.ts';

const intent = (over: Partial<WriteIntent> = {}): WriteIntent => ({
    tool: 'delete_media',
    service: 'radarr',
    tier: 'destructive',
    operation: 'delete_movie',
    target: '5',
    args: { deleteFiles: true },
    ...over
});

/** A clock the test drives, so expiry is asserted rather than waited for. */
const stoppedClock = (start = 1_700_000_000_000) => {
    let now = start;
    return { now: () => now, advance: (ms: number) => (now += ms) };
};

describe('confirmation tokens', () => {
    it('accepts a token for the operation it was issued for', () => {
        const tokens = new ConfirmTokens();
        const token = tokens.issue(intent());
        expect(tokens.verifyAndConsume(token, intent()).ok).toBe(true);
    });

    // The property that makes the handshake worth having: previewing something
    // harmless must not yield a token that authorises something else.
    it('refuses a token issued for a different target', () => {
        const tokens = new ConfirmTokens();
        const token = tokens.issue(intent({ target: '5' }));

        const result = tokens.verifyAndConsume(token, intent({ target: '9' }));
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.failure).toBe('mismatch');
    });

    it('refuses a token when an effect-bearing argument changed', () => {
        const tokens = new ConfirmTokens();
        const token = tokens.issue(intent({ args: { deleteFiles: false } }));

        const result = tokens.verifyAndConsume(token, intent({ args: { deleteFiles: true } }));
        expect(result.ok).toBe(false);
    });

    it('refuses a token issued for a different tool or operation', () => {
        const tokens = new ConfirmTokens();
        const token = tokens.issue(intent());

        expect(tokens.verifyAndConsume(token, intent({ tool: 'other_tool' })).ok).toBe(false);
        expect(tokens.verifyAndConsume(token, intent({ operation: 'unmonitor_movie' })).ok).toBe(false);
    });

    // Key order is an accident of how the object was built; failing on it would
    // be maddening to diagnose and would train callers to distrust the handshake.
    it('does not care about argument key order', () => {
        const tokens = new ConfirmTokens();
        const token = tokens.issue(intent({ args: { a: 1, b: 2 } }));
        expect(tokens.verifyAndConsume(token, intent({ args: { b: 2, a: 1 } })).ok).toBe(true);
    });

    it('is single-use, so one preview cannot be applied twice', () => {
        const tokens = new ConfirmTokens();
        const token = tokens.issue(intent());

        expect(tokens.verifyAndConsume(token, intent()).ok).toBe(true);
        const second = tokens.verifyAndConsume(token, intent());
        expect(second.ok).toBe(false);
        if (second.ok) return;
        expect(second.failure).toBe('used');
    });

    it('still remembers a spent token in the last millisecond it is valid', () => {
        const clock = stoppedClock();
        const tokens = new ConfirmTokens({ clock: clock.now });
        const token = tokens.issue(intent());
        expect(tokens.verifyAndConsume(token, intent()).ok).toBe(true);

        clock.advance(CONFIRM_TTL_MS);
        expect(tokens.verifyAndConsume(token, intent())).toMatchObject({ ok: false, failure: 'used' });
    });

    it('gives two previews made in the same millisecond a token each', () => {
        const tokens = new ConfirmTokens({ clock: stoppedClock().now });
        const [first, second] = [tokens.issue(intent()), tokens.issue(intent())];

        expect(tokens.verifyAndConsume(first, intent()).ok).toBe(true);
        expect(tokens.verifyAndConsume(second, intent()).ok).toBe(true);
    });

    it('expires', () => {
        const clock = stoppedClock();
        const tokens = new ConfirmTokens({ clock: clock.now });
        const token = tokens.issue(intent());

        clock.advance(CONFIRM_TTL_MS + 1);
        const result = tokens.verifyAndConsume(token, intent());
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.failure).toBe('expired');
    });

    // Reported as expired rather than mismatched, so the remedy tells the caller
    // to re-preview rather than to go hunting for an argument that differs.
    it('reports an expired token as expired even when the operation still matches', () => {
        const clock = stoppedClock();
        const tokens = new ConfirmTokens({ clock: clock.now });
        const token = tokens.issue(intent());

        clock.advance(CONFIRM_TTL_MS * 2);
        const result = tokens.verifyAndConsume(token, intent());
        if (result.ok) throw new Error('expected a rejection');
        expect(result.failure).toBe('expired');
    });

    // An NTP step backwards must not make a token valid forever.
    it('refuses a token that claims to be from the future', () => {
        const clock = stoppedClock();
        const tokens = new ConfirmTokens({ clock: clock.now });
        const token = tokens.issue(intent());

        clock.advance(-60_000);
        const result = tokens.verifyAndConsume(token, intent());
        expect(result.ok).toBe(false);
    });

    it('rejects a forged token rather than trusting its timestamp', () => {
        const tokens = new ConfirmTokens();
        const [version, keyId] = tokens.issue(intent()).split('.');
        const forged = `${version}.${keyId}.${Date.now().toString(36)}.not-a-real-signature`;

        const result = tokens.verifyAndConsume(forged, intent());
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.failure).toBe('mismatch');
    });

    // The preview names the token inside backticks and ends the sentence with a
    // period, so a caller lifting it out of the text often carries one or both
    // along. Refusing those costs a round trip and reissues a token presented
    // exactly the same way, which is a loop rather than a recovery.
    it('accepts a token copied out of the preview prose with its punctuation', () => {
        const clock = stoppedClock();
        const tokens = new ConfirmTokens({ clock: clock.now });
        const wrappings: ((token: string) => string)[] = [
            token => `\`${token}\``,
            token => `${token}.`,
            token => `\`${token}\`.`,
            token => ` ${token}`,
            token => `${token}\n`,
            token => `"${token}"`,
            token => `'${token}',`
        ];

        for (const wrap of wrappings) {
            // A fresh millisecond each time: same intent in the same
            // millisecond signs identically, and the previous loop already
            // spent that signature.
            clock.advance(1);
            const presented = wrap(tokens.issue(intent()));
            expect(tokens.verifyAndConsume(presented, intent()).ok, presented).toBe(true);
        }
    });

    // Stripping punctuation must not become a way to launder a token that is
    // genuinely for something else.
    it('still refuses a wrapped token issued for a different target', () => {
        const tokens = new ConfirmTokens();
        const token = tokens.issue(intent({ target: '5' }));
        expect(tokens.verifyAndConsume(`\`${token}\`.`, intent({ target: '9' })).ok).toBe(false);
    });

    // The signature it consumed is the stripped one, so the same token cannot
    // be replayed by presenting it with different punctuation.
    it('counts a wrapped token as spent when the bare one is replayed', () => {
        const tokens = new ConfirmTokens();
        const token = tokens.issue(intent());

        expect(tokens.verifyAndConsume(`\`${token}\`.`, intent()).ok).toBe(true);
        const second = tokens.verifyAndConsume(token, intent());
        if (second.ok) throw new Error('expected a rejection');
        expect(second.failure).toBe('used');
    });

    it('rejects malformed tokens', () => {
        const tokens = new ConfirmTokens();
        for (const bad of ['', 'nonsense', 'v2.abc.def', 'v1.abc']) {
            const result = tokens.verifyAndConsume(bad, intent());
            expect(result.ok, bad).toBe(false);
        }
    });

    // Two servers, or one server restarted, must not honour each other's tokens.
    it('does not honour a token from a different instance', () => {
        const a = new ConfirmTokens();
        const b = new ConfirmTokens();
        expect(b.verifyAndConsume(a.issue(intent()), intent()).ok).toBe(false);
    });

    // #312: a token from another process was reported as "a different
    // operation or different arguments", which sent the reader the wrong way.
    it('says when a token comes from another process or before a restart', () => {
        const a = new ConfirmTokens();
        const b = new ConfirmTokens();
        const result = b.verifyAndConsume(a.issue(intent()), intent());
        if (result.ok) throw new Error('expected a rejection');
        expect(result.failure).toBe('foreign');
        expect(result.remedy).toMatch(/another arr-mcp process|restart/);
        expect(result.remedy).not.toMatch(/different arguments/);
    });

    it('still reports a mismatch for a token from this process with other arguments', () => {
        const tokens = new ConfirmTokens();
        const result = tokens.verifyAndConsume(tokens.issue(intent({ target: '5' })), intent({ target: '9' }));
        if (result.ok) throw new Error('expected a rejection');
        expect(result.failure).toBe('mismatch');
    });

    it('every rejection carries a remedy saying what to do next', () => {
        const tokens = new ConfirmTokens();
        const result = tokens.verifyAndConsume('nonsense', intent());
        if (result.ok) throw new Error('expected a rejection');
        expect(result.remedy.length).toBeGreaterThan(20);
    });
});
