/**
 * claude's lock directories as happy takes them (proper-lockfile protocol), in
 * a temp config dir. tokenRefresh.test.ts covers waiting out a holder and
 * taking over a stale lock through the refresh.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, rmdirSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeLockBusyError, withClaudeRefreshLock, withClaudeStorageWriteLock } from './claudeLocks';

let root: string;
let dir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'happy-claude-locks-'));
  dir = join(root, 'team3');
  mkdirSync(dir);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('claude locks', () => {
  it('hold a lock as a fresh directory and remove it afterwards, also when the work throws', async () => {
    const lockDir = join(dir, '.storage-write.lock');
    const seen = await withClaudeStorageWriteLock(dir, async () => ({ held: existsSync(lockDir), ageMs: Date.now() - statSync(lockDir).mtimeMs }));
    expect(seen.held).toBe(true);
    expect(seen.ageMs).toBeLessThan(1000);
    expect(existsSync(lockDir)).toBe(false);
    await expect(withClaudeStorageWriteLock(dir, async () => { throw new Error('work failed'); })).rejects.toThrow('work failed');
    expect(existsSync(lockDir)).toBe(false);
  });

  it('take the current refresh lock, then the legacy one, and free the current one when the legacy one is busy', async () => {
    const seen = await withClaudeRefreshLock(dir, async () => [existsSync(join(dir, '.oauth_refresh.lock')), existsSync(`${dir}.lock`)]);
    expect(seen).toEqual([true, true]);

    mkdirSync(`${dir}.lock`);
    const timer = setInterval(() => utimesSync(`${dir}.lock`, new Date(), new Date()), 100);
    try {
      await expect(withClaudeRefreshLock(dir, async () => 'ran')).rejects.toBeInstanceOf(ClaudeLockBusyError);
    } finally {
      clearInterval(timer);
      rmdirSync(`${dir}.lock`);
    }
    expect(existsSync(join(dir, '.oauth_refresh.lock'))).toBe(false);
  });

  it('fail plainly, not as busy, when the config dir is gone', async () => {
    const promise = withClaudeStorageWriteLock(join(root, 'gone'), async () => 'ran');
    await expect(promise).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
