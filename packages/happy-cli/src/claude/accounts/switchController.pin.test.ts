/**
 * Accounts left out of automatic switching (enabled: false) and the pin
 * `accounts use` sets on one, through the whole controller.
 *
 * Hermetic like switchController.parking.test.ts: registry and usage cache in
 * a temp accounts root, account dir syncs stubbed, logins without a token,
 * every account (the machine default included) with fresh cached usage so no
 * poll comes due, and fetch stubbed to fail in case one does.
 *
 * a and b take part in automatic switching; p is left out of it. The machine
 * default is left out too: its config dir is the real ~/.claude.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('./dirs', () => ({
  syncMcpServersToAccountDir: vi.fn(),
  syncUserConfigToAccountDir: vi.fn(),
}));

import { applyBalanceStartAccount, createAccountSwitchController } from './switchController';
import { MODEL_SCOPED_WINDOW_ID } from '@/claude/utils/usageLimits';

const ENV_KEYS = ['HAPPY_CLAUDE_ACCOUNTS_DIR', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN'] as const;
const HOUR = 3600_000;

let root: string;
let savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string>>;

type Fixture = {
  /** activeAccountId: 'p' is a pin */
  active: string;
  /** The account the session runs on (its CLAUDE_CONFIG_DIR) */
  sessionOn: string;
  strategy?: string;
  switchThreshold?: number;
  /** Cooldowns recorded before the session's usage data was fetched (not spurious) */
  cooldowns?: Record<string, number>;
};

function writeFixture({ active, sessionOn, strategy = 'balance', switchThreshold = 0.05, cooldowns = {} }: Fixture): void {
  const now = Date.now();
  const accounts = ['a', 'b', 'p'].map(id => {
    const configDir = join(root, id);
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, '.credentials.json'), '{}'); // a login exists, but no token to poll with
    return {
      id,
      configDir,
      enabled: id !== 'p',
      cooldownUntil: cooldowns[id] ?? null,
      cooldownSetAt: cooldowns[id] != null ? now : null,
    };
  });
  writeFileSync(join(root, 'accounts.json'), JSON.stringify({
    enabled: true,
    strategy,
    switchThreshold,
    activeAccountId: active,
    lastUsedIndex: 0,
    guard: { noReturnWithinSec: 300, maxSwitchesPer24h: 0 },
    accounts: [{ id: 'default', configDir: null, enabled: false, cooldownUntil: null, cooldownSetAt: null }, ...accounts],
  }));
  // Fetched before any cooldown above was recorded, so none of them heals
  const usage = (utilization: number) => ({
    fiveHour: { utilization, resetsAt: now + HOUR },
    sevenDay: { utilization, resetsAt: now + 24 * HOUR },
    fetchedAt: now - 5000,
  });
  writeFileSync(join(root, 'usage-cache.json'), JSON.stringify({
    accounts: { default: usage(0), a: usage(40), b: usage(50), p: usage(90) },
    backoff: {},
    switches: [],
  }));
  process.env.CLAUDE_CONFIG_DIR = join(root, sessionOn);
}

function readRegistry(): { activeAccountId: string | null; accounts: { id: string; cooldownUntil: number | null }[] } {
  return JSON.parse(readFileSync(join(root, 'accounts.json'), 'utf8'));
}

function cooldownOf(id: string): number | null {
  return readRegistry().accounts.find(a => a.id === id)!.cooldownUntil;
}

/** What the SDK reports for the account the session runs on */
function liveUsage(utilization: number, status: 'allowed' | 'rejected' = 'allowed') {
  return {
    capturedAt: Date.now(),
    windows: [
      { id: 'five_hour', status, utilization, resetsAt: Date.now() + HOUR },
      { id: 'seven_day', utilization, resetsAt: Date.now() + 24 * HOUR },
    ],
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'happy-pin-'));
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

describe('a session on the pinned account', () => {
  it('is not rebalanced, however much room the other accounts have', async () => {
    writeFixture({ active: 'p', sessionOn: 'p' });
    const notify = vi.fn();
    const controller = createAccountSwitchController({ notify });
    controller.noteUsageLimits(liveUsage(90));
    expect(await controller.maybeSwitchAtTurnBoundary()).toBe(false);
    expect(notify).not.toHaveBeenCalled();
    expect(readRegistry().activeAccountId).toBe('p');
    expect(process.env.CLAUDE_CONFIG_DIR).toBe(join(root, 'p'));
  });

  it('is not moved by the 5h threshold of the threshold strategies either', async () => {
    writeFixture({ active: 'p', sessionOn: 'p', strategy: 'auto', switchThreshold: 0.85 });
    const notify = vi.fn();
    const controller = createAccountSwitchController({ notify });
    controller.noteUsageLimits(liveUsage(95));
    expect(await controller.maybeSwitchAtTurnBoundary()).toBe(false);
    expect(notify).not.toHaveBeenCalled();
  });

  it('leaves on a rejection, and that releases the pin', async () => {
    writeFixture({ active: 'p', sessionOn: 'p' });
    const notify = vi.fn();
    const controller = createAccountSwitchController({ notify });
    controller.noteUsageLimits(liveUsage(100, 'rejected'));
    expect(await controller.maybeSwitchAtTurnBoundary()).toBe(true);
    expect(notify).toHaveBeenCalledWith('Account switch: p → a (rate limit reached; pin released)');
    expect(readRegistry().activeAccountId).toBe('a');
    expect(cooldownOf('p')).not.toBeNull();
    expect(process.env.CLAUDE_CONFIG_DIR).toBe(join(root, 'a'));
  });

  it('leaves on a mid-turn rejection the same way', async () => {
    writeFixture({ active: 'p', sessionOn: 'p' });
    const notify = vi.fn();
    const controller = createAccountSwitchController({ notify });
    expect(await controller.handleMidTurnRejection({ windowId: 'five_hour', resetsAt: Date.now() + HOUR })).toBe(true);
    expect(notify).toHaveBeenCalledWith('Account switch: p → a (rate limit hit mid-turn; pin released)');
    expect(readRegistry().activeAccountId).toBe('a');
  });

  it('moves a Fable session whose Fable window is spent there, keeping the pin for the models that still run', async () => {
    writeFixture({ active: 'p', sessionOn: 'p' });
    const notify = vi.fn();
    const controller = createAccountSwitchController({ notify });
    controller.noteModel('claude-fable-5-1');
    controller.noteUsageLimits({
      capturedAt: Date.now(),
      windows: [{ id: MODEL_SCOPED_WINDOW_ID, status: 'rejected', utilization: 100, resetsAt: Date.now() + 24 * HOUR }],
    });
    expect(await controller.maybeSwitchAtTurnBoundary()).toBe(true);
    expect(notify).toHaveBeenCalledWith('Account switch: p → a (Fable limit reached)');
    expect(readRegistry().activeAccountId).toBe('p');
  });

  it('follows balance again once the pin is released, and leaves the account it may not return to', async () => {
    // `auto on` released the pin: activeAccountId moved on, the session is still on p
    writeFixture({ active: 'a', sessionOn: 'p' });
    const notify = vi.fn();
    const controller = createAccountSwitchController({ notify });
    controller.noteUsageLimits(liveUsage(90));
    expect(await controller.maybeSwitchAtTurnBoundary()).toBe(true);
    expect(notify).toHaveBeenCalledWith('Account switch: p → a (usage balancing)');
  });
});

describe('the pin and other sessions', () => {
  it("survives another session's switch", async () => {
    writeFixture({ active: 'p', sessionOn: 'a' });
    const notify = vi.fn();
    const controller = createAccountSwitchController({ notify });
    expect(await controller.handleMidTurnRejection({ windowId: 'five_hour', resetsAt: Date.now() + HOUR })).toBe(true);
    // p is never a candidate: the session goes to b, and new sessions still start on p
    expect(notify).toHaveBeenCalledWith('Account switch: a → b (rate limit hit mid-turn)');
    expect(readRegistry().activeAccountId).toBe('p');
  });

  it('wins over the least-used account when a balance session starts', async () => {
    writeFixture({ active: 'p', sessionOn: 'p' });
    await applyBalanceStartAccount();
    expect(readRegistry().activeAccountId).toBe('p');
  });

  it('without a pin, a balance session starts on the least-used account', async () => {
    writeFixture({ active: 'b', sessionOn: 'b' });
    await applyBalanceStartAccount();
    expect(readRegistry().activeAccountId).toBe('a');
  });
});

describe('the account a session runs on', () => {
  it('comes from its config dir, not from activeAccountId that others moved', async () => {
    // Another session (or `accounts use`) moved activeAccountId to b while this one stayed on a
    writeFixture({ active: 'b', sessionOn: 'a', strategy: 'auto', switchThreshold: 0.85 });
    const notify = vi.fn();
    const controller = createAccountSwitchController({ notify });
    expect(await controller.handleMidTurnRejection({ windowId: 'five_hour', resetsAt: Date.now() + HOUR })).toBe(true);
    expect(notify).toHaveBeenCalledWith('Account switch: a → b (rate limit hit mid-turn)');
    expect(cooldownOf('a')).not.toBeNull();
    expect(cooldownOf('b')).toBeNull();
  });
});

describe('parking', () => {
  it('does not end when an account left out of automatic switching frees up', async () => {
    const now = Date.now();
    writeFixture({ active: 'a', sessionOn: 'a', strategy: 'auto', switchThreshold: 0.85, cooldowns: { b: now + HOUR, p: now + 300 } });
    const notify = vi.fn();
    const controller = createAccountSwitchController({ notify });
    expect(await controller.handleMidTurnRejection({ windowId: 'five_hour', resetsAt: now + HOUR })).toBe(false);
    expect(notify.mock.calls.at(-1)?.[0]).toMatch(/^All Claude accounts are rate-limited\. Parking until /);
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 700);
    const started = Date.now();
    expect(await controller.waitIfParked(abort.signal)).toBe(true);
    // p's cooldown ended at 300 ms; the hold lasted until the abort
    expect(Date.now() - started).toBeGreaterThanOrEqual(650);
  });
});
