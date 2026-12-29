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

    it('adds no field to a session without a user', () => {
        expect(anonymiseSessions([{ DeviceName: 'phone', DeviceId: 'serial' }])).toEqual([{ DeviceName: 'Device 1', DeviceId: 'device-1' }]);
    });
});
