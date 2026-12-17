/**
 * Parking ends at the earliest reset of ANY account, which may be another
 * account than the one the session is on (2026-12-04: parked until default
 * freed at 22:30 while team2, the session's account, stayed blocked to 22:40).
 * waitIfParked reports that it held, and the turn-boundary decision made
 * right after moves the session to the account that freed.
 *
 * Hermetic like switchController.modelScope.test.ts: registry and usage cache
 * in a temp accounts root, account dir syncs stubbed, logins without a token,
 * fetch stubbed to fail.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('./dirs', () => ({
  syncMcpServersToAccountDir: vi.fn(),
  syncUserConfigToAccountDir: vi.fn(),
}));

import { createAccountSwitchController } from './switchController';

const ENV_KEYS = ['HAPPY_CLAUDE_ACCOUNTS_DIR', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN'] as const;
const B_FREES_IN_MS = 400;

let root: string;
let savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string>>;

/** a: the session's account. b: blocked for a moment, its cooldown older than any usage data (not spurious). */
function writeFixture(): void {
  const now = Date.now();
  const accounts = ['a', 'b'].map(id => {
    const configDir = join(root, id);
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, '.credentials.json'), '{}');
    return {
      id, configDir, enabled: true,
      cooldownUntil: id === 'b' ? now + B_FREES_IN_MS : null,
      cooldownSetAt: id === 'b' ? now : null,
    };
  });
  writeFileSync(join(root, 'accounts.json'), JSON.stringify({
    enabled: true,
    strategy: 'auto',
    switchThreshold: 0.85,
    activeAccountId: 'a',
    lastUsedIndex: 0,
    guard: { noReturnWithinSec: 0, maxSwitchesPer24h: 0 },
    accounts: [{ id: 'default', configDir: null, enabled: false, cooldownUntil: null, cooldownSetAt: null }, ...accounts],
  }));
  const usage = (fiveHour: number) => ({
    fiveHour: { utilization: fiveHour, resetsAt: now + 3600_000 },
    sevenDay: { utilization: 40, resetsAt: now + 86400_000 },
    fetchedAt: now - 5000,
  });
  writeFileSync(join(root, 'usage-cache.json'), JSON.stringify({
    accounts: { default: usage(0), a: usage(100), b: usage(10) },
    backoff: {},
    switches: [],
  }));
  // The session runs on a, as applyActiveAccountToEnv leaves it at session start
  process.env.CLAUDE_CONFIG_DIR = join(root, 'a');
}

function activeAccountId(): string | null {
  return JSON.parse(readFileSync(join(root, 'accounts.json'), 'utf8')).activeAccountId;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'happy-parking-'));
  savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  process.env.HAPPY_CLAUDE_ACCOUNTS_DIR = root;
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  vi.stubGlobal('fetch', vi.fn(async () => {
    throw new Error('network is off in this test');
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = savedEnv[key];
    }
  }
  rmSync(root, { recursive: true, force: true });
});

describe('parking', () => {
  it('does not hold, and says so, when no account is exhausted', async () => {
    writeFixture();
    const controller = createAccountSwitchController({ notify: vi.fn() });
    const started = Date.now();
    expect(await controller.waitIfParked(new AbortController().signal)).toBe(false);
    expect(Date.now() - started).toBeLessThan(200);
  });

  it('holds until the earliest reset, then the boundary decision moves the session to the account that freed', async () => {
    writeFixture();
    const notify = vi.fn();
    const controller = createAccountSwitchController({ notify });
    // a is rejected for an hour while b is still cooling down: nowhere to go
    expect(await controller.handleMidTurnRejection({ windowId: 'five_hour', resetsAt: Date.now() + 3600_000 })).toBe(false);
    expect(notify.mock.calls.at(-1)?.[0]).toMatch(/^All Claude accounts are rate-limited\. Parking until /);
    expect(activeAccountId()).toBe('a');

    const bFreesAt = JSON.parse(readFileSync(join(root, 'accounts.json'), 'utf8'))
      .accounts.find((a: { id: string }) => a.id === 'b').cooldownUntil;
    expect(await controller.waitIfParked(new AbortController().signal)).toBe(true);
    // The hold lasts until b's reset, however long the rejection handling above took
    expect(Date.now()).toBeGreaterThanOrEqual(bFreesAt);
    // Parking ended on b's reset; the session is still on a, blocked for an hour
    expect(activeAccountId()).toBe('a');
    expect(await controller.maybeSwitchAtTurnBoundary()).toBe(true);
    expect(notify).toHaveBeenLastCalledWith('Account switch: a → b (account in cooldown)');
    expect(activeAccountId()).toBe('b');
    expect(await controller.waitIfParked(new AbortController().signal)).toBe(false);
  });

  it('an abort ends the hold early', async () => {
    writeFixture();
    const controller = createAccountSwitchController({ notify: vi.fn() });
    await controller.handleMidTurnRejection({ windowId: 'five_hour', resetsAt: Date.now() + 3600_000 });
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 50);
    const started = Date.now();
    expect(await controller.waitIfParked(abort.signal)).toBe(true);
    expect(Date.now() - started).toBeLessThan(B_FREES_IN_MS - 100);
  });
});
