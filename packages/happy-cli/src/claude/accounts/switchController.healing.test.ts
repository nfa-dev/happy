/**
 * Spurious cooldowns heal under the balance strategy too.
 *
 * Under balance the switch threshold is the utilization gap between accounts
 * (5% here). The healing check used to read it as a 5h level, so a cooldown
 * healed only on an account below 5% of its 5h window: a poisoned one held the
 * account until its reset. These scenes run through the real controller.
 *
 * Hermetic like switchController.parking.test.ts: registry and usage cache in
 * a temp accounts root, account dir syncs stubbed, logins without a token,
 * every account (the machine default included) with fresh cached usage newer
 * than the cooldowns, so no poll comes due, and fetch stubbed to fail.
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
const HOUR = 3600_000;

let root: string;
let savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string>>;

type Usage = { fiveHour: number; sevenDay: number };

/**
 * The session runs on a. Each account in `cooledDown` got a cooldown a minute
 * ago, four hours long; the usage below was fetched after that.
 */
function writeFixture({ usage, cooledDown }: { usage: Record<'a' | 'b', Usage>; cooledDown: ('a' | 'b')[] }): void {
  const now = Date.now();
  const accounts = (['a', 'b'] as const).map(id => {
    const configDir = join(root, id);
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, '.credentials.json'), '{}'); // a login exists, but no token to poll with
    const cooled = cooledDown.includes(id);
    return { id, configDir, enabled: true, cooldownUntil: cooled ? now + 4 * HOUR : null, cooldownSetAt: cooled ? now - 60_000 : null };
  });
  writeFileSync(join(root, 'accounts.json'), JSON.stringify({
    enabled: true,
    strategy: 'balance',
    switchThreshold: 0.05,
    activeAccountId: 'a',
    lastUsedIndex: 0,
    guard: { noReturnWithinSec: 300, maxSwitchesPer24h: 0 },
    // The machine default's config dir is the real ~/.claude: keep it out
    accounts: [{ id: 'default', configDir: null, enabled: false, cooldownUntil: null, cooldownSetAt: null }, ...accounts],
  }));
  const cached = ({ fiveHour, sevenDay }: Usage) => ({
    fiveHour: { utilization: fiveHour, resetsAt: now + HOUR },
    sevenDay: { utilization: sevenDay, resetsAt: now + 24 * HOUR },
    fetchedAt: now - 5000,
  });
  writeFileSync(join(root, 'usage-cache.json'), JSON.stringify({
    accounts: { default: cached({ fiveHour: 0, sevenDay: 0 }), a: cached(usage.a), b: cached(usage.b) },
    backoff: {},
    switches: [],
  }));
  process.env.CLAUDE_CONFIG_DIR = join(root, 'a');
}

function cooldownOf(id: string): number | null {
  return JSON.parse(readFileSync(join(root, 'accounts.json'), 'utf8')).accounts.find((a: { id: string }) => a.id === id).cooldownUntil;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'happy-healing-'));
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

describe('spurious cooldowns under the balance strategy', () => {
  it("clear on the session's own account when newer usage shows room, and the session stays", async () => {
    writeFixture({ usage: { a: { fiveHour: 20, sevenDay: 60 }, b: { fiveHour: 10, sevenDay: 62 } }, cooledDown: ['a'] });
    const notify = vi.fn();
    const controller = createAccountSwitchController({ notify });
    expect(await controller.maybeSwitchAtTurnBoundary()).toBe(false);
    expect(notify).toHaveBeenCalledWith("Claude account 'a' cooldown cleared — live usage shows quota available.");
    expect(cooldownOf('a')).toBeNull();
    expect(process.env.CLAUDE_CONFIG_DIR).toBe(join(root, 'a'));
  });

  it('clear on a candidate, so a rejected session moves there instead of parking', async () => {
    writeFixture({ usage: { a: { fiveHour: 20, sevenDay: 60 }, b: { fiveHour: 10, sevenDay: 62 } }, cooledDown: ['b'] });
    const notify = vi.fn();
    const controller = createAccountSwitchController({ notify });
    expect(await controller.handleMidTurnRejection({ windowId: 'five_hour', resetsAt: Date.now() + HOUR })).toBe(true);
    expect(notify).toHaveBeenCalledWith('Account switch: a → b (rate limit hit mid-turn)');
    expect(cooldownOf('b')).toBeNull();
  });

  it('hold while the 5h window is near or at its cap, and while the weekly one is spent', async () => {
    for (const b of [{ fiveHour: 90, sevenDay: 62 }, { fiveHour: 100, sevenDay: 62 }, { fiveHour: 10, sevenDay: 100 }]) {
      writeFixture({ usage: { a: { fiveHour: 20, sevenDay: 60 }, b }, cooledDown: ['b'] });
      const notify = vi.fn();
      const controller = createAccountSwitchController({ notify });
      expect(await controller.handleMidTurnRejection({ windowId: 'five_hour', resetsAt: Date.now() + HOUR })).toBe(false);
      expect(notify.mock.calls.at(-1)?.[0]).toMatch(/^All Claude accounts are rate-limited\. Parking until /);
      expect(cooldownOf('b')).not.toBeNull();
    }
  });
});
