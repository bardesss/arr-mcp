import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * On Windows another process (Defender, the search indexer) can hold the target
 * open for a moment after a write, and the next rename onto it fails with EPERM
 * (#774). These tests make the rename fail that way a set number of times.
 */

const failures = vi.hoisted(() => ({ left: 0, code: 'EPERM' }));
const busy = (): NodeJS.ErrnoException => Object.assign(new Error(`${failures.code}: rename`), { code: failures.code });

vi.mock('node:fs/promises', async importOriginal => {
    const real = await importOriginal<typeof import('node:fs/promises')>();
    return {
        ...real,
        rename: async (from: string, to: string) => {
            if (failures.left > 0) {
                failures.left--;
                throw busy();
            }
            return real.rename(from, to);
        }
    };
});

vi.mock('node:fs', async importOriginal => {
    const real = await importOriginal<typeof import('node:fs')>();
    return {
        ...real,
        renameSync: (from: string, to: string) => {
            if (failures.left > 0) {
                failures.left--;
                throw busy();
            }
            return real.renameSync(from, to);
        }
    };
});

const { writeFileAtomic, writeFileAtomicSync } = await import('../src/core/atomicFile.ts');

let dir: string;
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const onPlatform = (value: string) => Object.defineProperty(process, 'platform', { ...platform, value });

beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'arr-mcp-atomic-'));
    failures.code = 'EPERM';
    onPlatform('win32');
});

afterEach(async () => {
    failures.left = 0;
    Object.defineProperty(process, 'platform', platform);
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
});

describe('a rename Windows refuses for a moment', () => {
    it.each(['EPERM', 'EACCES', 'EBUSY'])('is retried on %s until it lands', async code => {
        failures.code = code;
        failures.left = 3;
        const path = join(dir, 'config.yaml');
        await writeFileAtomic(path, 'value\n');
        expect(await readFile(path, 'utf8')).toBe('value\n');
        expect(await readdir(dir)).toEqual(['config.yaml']);
    });

    it('is retried by the synchronous write too', async () => {
        failures.left = 3;
        const path = join(dir, 'sessions.json');
        writeFileAtomicSync(path, '{}');
        expect(await readFile(path, 'utf8')).toBe('{}');
        expect(await readdir(dir)).toEqual(['sessions.json']);
    });

    it('gives up after a bounded wait and removes its temp file', async () => {
        failures.left = Number.POSITIVE_INFINITY;
        const path = join(dir, 'config.yaml');
        await expect(writeFileAtomic(path, 'value\n')).rejects.toMatchObject({ code: 'EPERM' });
        expect(() => writeFileAtomicSync(path, 'value\n')).toThrow(expect.objectContaining({ code: 'EPERM' }));
        expect(await readdir(dir)).toEqual([]);
    });

    it('is not retried off Windows, where EPERM means no permission', async () => {
        onPlatform('linux');
        failures.left = 1;
        await expect(writeFileAtomic(join(dir, 'config.yaml'), 'value\n')).rejects.toMatchObject({ code: 'EPERM' });
        expect(failures.left).toBe(0);
    });

    it('is not retried for other errors', async () => {
        failures.code = 'ENOENT';
        failures.left = 1;
        await expect(writeFileAtomic(join(dir, 'config.yaml'), 'value\n')).rejects.toMatchObject({ code: 'ENOENT' });
        expect(await readdir(dir)).toEqual([]);
    });
});
