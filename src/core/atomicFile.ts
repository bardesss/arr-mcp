import { randomUUID } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { rename, rm, writeFile } from 'node:fs/promises';
import { serial } from './serial.ts';

/**
 * A unique temp name per write: a fixed `<file>.tmp` meant two overlapping
 * writes shared one file and both renamed it into place, so one could rename a
 * half-written copy of the other. 0o600 on the temp file too: it holds the same
 * secrets for the moment it exists.
 */
const tempFor = (path: string): string => `${path}.${process.pid}.${randomUUID()}.tmp`;

/**
 * Overlapping renames onto one path fail outright on Windows with EPERM, and
 * everywhere else the last write wins.
 */
const queue = serial();

/**
 * On Windows another process (Defender, the search indexer) can still hold the
 * target open from the last write, and the rename fails with EPERM, EACCES or
 * EBUSY until it lets go (#774). Retry those for about half a second, as
 * graceful-fs does. Elsewhere those codes mean a real permission problem.
 */
const RETRY_DELAYS_MS = [10, 20, 40, 80, 100, 100, 100, 100];
const isTransient = (error: unknown): boolean =>
    process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '');

async function renameWithRetry(from: string, to: string): Promise<void> {
    for (const delay of RETRY_DELAYS_MS) {
        try {
            return await rename(from, to);
        } catch (error) {
            if (!isTransient(error)) throw error;
            await new Promise(resolve => setTimeout(resolve, delay));
        }
    }
    await rename(from, to);
}

const pause = new Int32Array(new SharedArrayBuffer(4));
function renameWithRetrySync(from: string, to: string): void {
    for (const delay of RETRY_DELAYS_MS) {
        try {
            return renameSync(from, to);
        } catch (error) {
            if (!isTransient(error)) throw error;
            Atomics.wait(pause, 0, 0, delay);
        }
    }
    renameSync(from, to);
}

/** Replaces `path` atomically, 0o600. */
export const writeFileAtomic = (path: string, text: string): Promise<void> =>
    queue(async () => {
        const tmp = tempFor(path);
        try {
            await writeFile(tmp, text, { mode: 0o600 });
            await renameWithRetry(tmp, path);
        } catch (error) {
            // The temp file holds every key; a failed write must not leave it behind.
            try {
                await rm(tmp, { force: true });
            } catch {
                // the original error is the one worth seeing
            }
            throw error;
        }
    });

export function writeFileAtomicSync(path: string, text: string): void {
    const tmp = tempFor(path);
    try {
        writeFileSync(tmp, text, { mode: 0o600 });
        renameWithRetrySync(tmp, path);
    } catch (error) {
        try {
            rmSync(tmp, { force: true });
        } catch {
            // the original error is the one worth seeing
        }
        throw error;
    }
}
