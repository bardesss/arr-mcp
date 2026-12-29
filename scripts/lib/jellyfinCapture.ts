/**
 * What `capture-fixtures.ts` does to Jellyfin's `/Sessions`, split out so it can
 * be unit tested: the script itself runs a top-level `loadConfig()` on import.
 */
import { isRow, replaceIfString, type Row } from './redact.ts';

/**
 * A session names the person signed in and the device in their hand. Users are
 * numbered by `UserId`, so one person on two devices stays one user. `UserId`
 * itself stays, because it joins the session to the users fixture. The session
 * id goes: Jellyfin derives it from the device.
 */
export function anonymiseSessions(body: unknown): unknown {
    if (!Array.isArray(body)) return body;
    const users = new Map<unknown, string>();
    const withUser = (row: Row): Row => {
        if (typeof row.UserName !== 'string') return row;
        const key = row.UserId ?? row.UserName;
        if (!users.has(key)) users.set(key, `user${users.size + 1}`);
        return { ...row, UserName: users.get(key) };
    };
    return body.map((session: unknown, i) => {
        if (!isRow(session)) return session;
        const n = i + 1;
        const out = { ...withUser(session) };
        if ('Id' in out) out.Id = replaceIfString(out.Id, String(n).padStart(32, '0'));
        if ('DeviceName' in out) out.DeviceName = replaceIfString(out.DeviceName, `Device ${n}`);
        if ('DeviceId' in out) out.DeviceId = replaceIfString(out.DeviceId, `device-${n}`);
        if (Array.isArray(out.AdditionalUsers)) out.AdditionalUsers = out.AdditionalUsers.map((u: unknown) => (isRow(u) ? withUser(u) : u));
        return out;
    });
}
