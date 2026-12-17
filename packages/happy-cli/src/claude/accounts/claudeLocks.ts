/**
 * claude's own cross-process locks, taken the way claude takes them, so that a
 * happy process and a claude process exclude each other.
 *
 * claude (2.1.3xx) locks with proper-lockfile: a lock is a directory created
 * with mkdir, its holder touches its mtime while it holds it, and a lock whose
 * mtime has gone stale may be taken over. Before an OAuth token refresh claude
 * takes <claudeDir>/.oauth_refresh.lock, then <realpath(claudeDir)>.lock, the
 * one older releases take (stale after 60 s, touched every 5 s), and holds both
 * through the token request and the save. Every write to its credential store
 * takes <claudeDir>/.storage-write.lock (stale after 15 s). happy's own
 * withFileLock (an O_EXCL file) would not exclude claude, hence this module.
 *
 * happy never takes over a lock its holder keeps fresh. It waits less than
 * claude does and then gives up: its callers poll again later anyway.
 */

import { mkdir, realpath, rmdir, stat, utimes } from 'node:fs/promises';
import { join } from 'node:path';

type LockSpec = {
  /** A lock untouched for longer belongs to a holder that is gone */
  staleMs: number;
  /** How often the holder touches the lock */
  touchMs: number;
  /** Waits between attempts while a live holder keeps the lock */
  waitsMs: number[];
};

const REFRESH_LOCK: LockSpec = { staleMs: 60_000, touchMs: 5_000, waitsMs: [300, 700] };
const STORAGE_WRITE_LOCK: LockSpec = { staleMs: 15_000, touchMs: 5_000, waitsMs: [100, 200, 400, 800] };

/** A live holder kept the lock through every wait */
export class ClaudeLockBusyError extends Error {
  constructor(lockDir: string) {
    super(`another process holds ${lockDir}`);
    this.name = 'ClaudeLockBusyError';
  }
}

/** Take one lock directory and keep it fresh until the returned release runs */
async function acquire(lockDir: string, spec: LockSpec): Promise<() => Promise<void>> {
  for (let attempt = 0; ; attempt++) {
    try {
      await mkdir(lockDir);
      break;
    } catch (error: any) {
      if (error?.code !== 'EEXIST' || attempt > spec.waitsMs.length) {
        throw error?.code === 'EEXIST' ? new ClaudeLockBusyError(lockDir) : error;
      }
      const held = await stat(lockDir).then((s) => Date.now() - s.mtimeMs <= spec.staleMs, () => false);
      if (!held) {
        // Gone stale (or released since mkdir): take it, as proper-lockfile does
        await rmdir(lockDir).catch(() => {});
        continue;
      }
      if (attempt === spec.waitsMs.length) {
        throw new ClaudeLockBusyError(lockDir);
      }
      await new Promise((resolve) => setTimeout(resolve, spec.waitsMs[attempt]));
    }
  }
  const touch = () => {
    const now = new Date();
    return utimes(lockDir, now, now).catch(() => {});
  };
  await touch();
  const timer = setInterval(touch, spec.touchMs);
  timer.unref?.();
  return async () => {
    clearInterval(timer);
    await rmdir(lockDir).catch(() => {});
  };
}

async function withLock<T>(lockDir: string, spec: LockSpec, run: () => Promise<T>): Promise<T> {
  const release = await acquire(lockDir, spec);
  try {
    return await run();
  } finally {
    await release();
  }
}

/** Run under claude's OAuth refresh locks of a config dir: its current lock, then the legacy one */
export function withClaudeRefreshLock<T>(claudeDir: string, run: () => Promise<T>): Promise<T> {
  return withLock(join(claudeDir, '.oauth_refresh.lock'), REFRESH_LOCK, async () => {
    const legacyLockDir = `${await realpath(claudeDir).catch(() => claudeDir)}.lock`;
    return await withLock(legacyLockDir, REFRESH_LOCK, run);
  });
}

/** Run under claude's credential store write lock of a config dir */
export function withClaudeStorageWriteLock<T>(claudeDir: string, run: () => Promise<T>): Promise<T> {
  return withLock(join(claudeDir, '.storage-write.lock'), STORAGE_WRITE_LOCK, run);
}
