/**
 * What `capture-fixtures.ts` does to Jellyfin's `/Sessions`, split out so it can
 * be unit tested: the script itself runs a top-level `loadConfig()` on import.
 */
import { isRow, replaceIfString, type Row } from './redact.ts';

/** What a session keeps. A field Jellyfin adds later stays out until someone has looked at it. */
const SESSION_FIELDS = new Set([
    'PlayState',
    'AdditionalUsers',
    'Capabilities',
    'RemoteEndPoint',
    'PlayableMediaTypes',
    'Id',
    'UserId',
    'UserName',
    'Client',
    'LastActivityDate',
    'LastPlaybackCheckIn',
    'DeviceName',
    'DeviceId',
    'ApplicationVersion',
    'IsActive',
    'SupportsMediaControl',
    'SupportsRemoteControl',
    'NowPlayingItem',
    'NowPlayingQueue',
    'NowPlayingQueueFullItems',
    'TranscodingInfo',
    'HasCustomDeviceName',
    'ServerId',
    'UserPrimaryImageTag',
    'SupportedCommands'
]);

const pick = (row: Row, keep: (key: string) => boolean): Row => Object.fromEntries(Object.entries(row).filter(([k]) => keep(k)));

/** The item being played, without what it is: only its kind and the format fields the adapter reads. */
function anonymiseItem(item: Row, n: number): Row {
    const kept = new Set(['Type', 'MediaType', 'Container', 'RunTimeTicks', 'MediaStreams']);
    return {
        ...pick(item, k => kept.has(k)),
        Id: String(n).padStart(32, '0'),
        Name: `Title ${n}`,
        ...(typeof item.RunTimeTicks === 'number' ? { RunTimeTicks: 60_000_000_000 } : {}),
        ...(Array.isArray(item.MediaStreams)
            ? { MediaStreams: item.MediaStreams.map((s: unknown) => (isRow(s) ? pick(s, k => ['Type', 'Codec', 'Index'].includes(k)) : s)) }
            : {})
    };
}

/** How it plays, without which file and how far in. */
const anonymisePlayState = (state: Row): Row => ({
    ...pick(state, k => k !== 'MediaSourceId' && k !== 'LiveStreamId'),
    ...(typeof state.PositionTicks === 'number' ? { PositionTicks: 6_000_000_000 } : {})
});

/**
 * A session names the person signed in and the device in their hand. Users are
 * numbered by `UserId`, so one person on two devices stays one user. `UserId`
 * itself stays, because it joins the session to the users fixture. The session
 * id goes: Jellyfin derives it from the device. What is playing goes too, since
 * who watches what is personal.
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
        const out = pick(withUser(session), k => SESSION_FIELDS.has(k));
        if ('Id' in out) out.Id = replaceIfString(out.Id, String(n).padStart(32, '0'));
        if ('DeviceName' in out) out.DeviceName = replaceIfString(out.DeviceName, `Device ${n}`);
        if ('DeviceId' in out) out.DeviceId = replaceIfString(out.DeviceId, `device-${n}`);
        if ('RemoteEndPoint' in out) out.RemoteEndPoint = replaceIfString(out.RemoteEndPoint, '192.0.2.10');
        if (isRow(out.PlayState)) out.PlayState = anonymisePlayState(out.PlayState);
        if (isRow(out.NowPlayingItem)) out.NowPlayingItem = anonymiseItem(out.NowPlayingItem, n);
        for (const queue of ['NowPlayingQueue', 'NowPlayingQueueFullItems']) if (queue in out) out[queue] = [];
        if (Array.isArray(out.AdditionalUsers)) out.AdditionalUsers = out.AdditionalUsers.map((u: unknown) => (isRow(u) ? withUser(u) : u));
        return out;
    });
}
