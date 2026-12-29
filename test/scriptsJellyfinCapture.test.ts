import { describe, expect, it } from 'vitest';
import { anonymiseSessions } from '../scripts/lib/jellyfinCapture.ts';

const session = (n: number, more = {}) => ({
    Id: `${n}`.repeat(32),
    UserId: 'aa',
    UserName: 'someone',
    Client: 'Some App',
    DeviceName: `phone ${n}`,
    DeviceId: `serial-${n}`,
    ...more
});

describe('anonymiseSessions', () => {
    it('replaces the user, the device and their ids, and leaves the rest', () => {
        expect(anonymiseSessions([session(1, { IsActive: true })])).toEqual([
            {
                Id: '00000000000000000000000000000001',
                UserId: 'aa',
                UserName: 'user1',
                Client: 'Some App',
                DeviceName: 'Device 1',
                DeviceId: 'device-1',
                IsActive: true
            }
        ]);
    });

    it('keeps one user on two devices one user, and two users apart, also as an additional user', () => {
        const other = { UserId: 'bb', UserName: 'someone else' };
        const out = anonymiseSessions([session(1), session(2), session(3, other), session(4, { AdditionalUsers: [other] })]) as Record<string, unknown>[];
        expect(out.map(s => s.UserName)).toEqual(['user1', 'user1', 'user2', 'user1']);
        expect(out.map(s => s.DeviceName)).toEqual(['Device 1', 'Device 2', 'Device 3', 'Device 4']);
        expect(out[3]?.AdditionalUsers).toEqual([{ UserId: 'bb', UserName: 'user2' }]);
    });

    it('says nothing about what is playing, and keeps what the adapter reads of the stream', () => {
        const playing = {
            RemoteEndPoint: '8.8.8.8',
            PlayState: { IsPaused: false, PlayMethod: 'Transcode', AudioStreamIndex: 1, PositionTicks: 123, MediaSourceId: 'real', LiveStreamId: 'real' },
            NowPlayingItem: {
                Id: 'real',
                Name: 'A Real Film',
                SeriesName: 'A Real Show',
                Path: '/home/someone/film.mkv',
                ProviderIds: { Imdb: 'tt1' },
                Type: 'Movie',
                Container: 'mkv',
                RunTimeTicks: 99,
                MediaStreams: [{ Type: 'Audio', Codec: 'aac', Index: 1, Title: 'real', Path: '/home/someone/film.srt' }]
            },
            NowViewingItem: { Name: 'A Real Film' },
            NowPlayingQueue: [{ Id: 'real' }],
            NowPlayingQueueFullItems: [{ Name: 'A Real Film' }],
            TranscodingInfo: { VideoCodec: 'h264' }
        };
        const [out] = anonymiseSessions([session(1, playing)]) as Record<string, unknown>[];
        expect(out).toMatchObject({ RemoteEndPoint: '192.0.2.10', NowPlayingQueue: [], NowPlayingQueueFullItems: [], TranscodingInfo: { VideoCodec: 'h264' } });
        expect(out?.PlayState).toEqual({ IsPaused: false, PlayMethod: 'Transcode', AudioStreamIndex: 1, PositionTicks: 6_000_000_000 });
        expect(out?.NowPlayingItem).toEqual({
            Id: '00000000000000000000000000000001',
            Name: 'Title 1',
            Type: 'Movie',
            Container: 'mkv',
            RunTimeTicks: 60_000_000_000,
            MediaStreams: [{ Type: 'Audio', Codec: 'aac', Index: 1 }]
        });
        expect(JSON.stringify(out)).not.toMatch(/real|someone/i);
    });

    it('adds no field to a session without a user', () => {
        expect(anonymiseSessions([{ DeviceName: 'phone', DeviceId: 'serial' }])).toEqual([{ DeviceName: 'Device 1', DeviceId: 'device-1' }]);
    });
});
