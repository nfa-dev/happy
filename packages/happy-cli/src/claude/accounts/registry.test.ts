import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeAccountSwitchSchema, type ClaudeAccount, type ClaudeAccountSwitchSettings } from './types';

// The machine-default login is resolved from the home dir and from the
// CLAUDE_CONFIG_DIR seen at module load: point the home dir into a sandbox and
// clear CLAUDE_CONFIG_DIR before registry.ts is imported (dynamically, inside
// the tests).
const home = mkdtempSync(join(tmpdir(), 'happy-registry-'));
const sandboxEnv = {
  HOME: home,
  USERPROFILE: home,
  HAPPY_HOME_DIR: join(home, '.happy'),
  HAPPY_CLAUDE_ACCOUNTS_DIR: join(home, '.claude-accounts'),
};
const savedEnv = Object.fromEntries([...Object.keys(sandboxEnv), 'CLAUDE_CONFIG_DIR'].map(key => [key, process.env[key]]));
Object.assign(process.env, sandboxEnv);
delete process.env.CLAUDE_CONFIG_DIR;

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

const defaultAccount: ClaudeAccount = { id: 'default', configDir: null, enabled: true, cooldownUntil: null, cooldownSetAt: null };

describe('hasClaudeCredentials', () => {
  it('finds a keychain-only default login through ~/.claude.json at the home root', async () => {
    const { hasClaudeCredentials } = await import('./registry');
    // macOS keeps the token in the keychain: ~/.claude holds no .credentials.json
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, oauthAccount: { emailAddress: 'default@x' } }));
    expect(hasClaudeCredentials(defaultAccount)).toBe(true);
  });

  it('reports the default login as missing when ~/.claude.json has no oauthAccount', async () => {
    const { hasClaudeCredentials } = await import('./registry');
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true }));
    expect(hasClaudeCredentials(defaultAccount)).toBe(false);
  });

  it('reads an account login from the .claude.json inside its own config dir', async () => {
    const { hasClaudeCredentials } = await import('./registry');
    const configDir = join(home, '.claude-accounts', 'team2');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'team2@x' } }));
    expect(hasClaudeCredentials({ ...defaultAccount, id: 'team2', configDir })).toBe(true);
  });
});

/** default (taking part in automatic switching unless said otherwise), team3 with no login, team4 and the excluded team5 logged in */
function pinRegistry(overrides: { defaultEnabled?: boolean; activeAccountId?: string | null } = {}): ClaudeAccountSwitchSettings {
  const account = (id: string, enabled: boolean, loggedIn: boolean): ClaudeAccount => {
    const configDir = join(home, '.claude-accounts', id);
    mkdirSync(configDir, { recursive: true });
    if (loggedIn) {
      writeFileSync(join(configDir, '.credentials.json'), '{}');
    }
    return { ...defaultAccount, id, configDir, enabled };
  };
  return {
    ...ClaudeAccountSwitchSchema.parse({}),
    activeAccountId: overrides.activeAccountId ?? null,
    accounts: [
      { ...defaultAccount, enabled: overrides.defaultEnabled ?? true },
      account('team3', true, false),
      account('team4', true, true),
      account('team5', false, true),
    ],
  };
}

describe('pinnedAccount', () => {
  it('is the account left out of automatic switching that activeAccountId names', async () => {
    const { pinnedAccount } = await import('./registry');
    expect(pinnedAccount(pinRegistry({ activeAccountId: 'team5' }))?.id).toBe('team5');
    expect(pinnedAccount(pinRegistry({ activeAccountId: 'team4' }))).toBeNull();
    expect(pinnedAccount(pinRegistry({ activeAccountId: 'gone' }))).toBeNull();
  });

  it('is never the default login by absence, only by id', async () => {
    const { pinnedAccount } = await import('./registry');
    expect(pinnedAccount(pinRegistry({ defaultEnabled: false, activeAccountId: null }))).toBeNull();
    expect(pinnedAccount(pinRegistry({ defaultEnabled: false, activeAccountId: 'default' }))?.id).toBe('default');
  });
});

describe('autoStartAccountId', () => {
  it('is the default login while it takes part in automatic switching', async () => {
    const { autoStartAccountId } = await import('./registry');
    expect(autoStartAccountId(pinRegistry())).toBeNull();
  });

  it('is otherwise the first account that takes part and has a login', async () => {
    const { autoStartAccountId } = await import('./registry');
    expect(autoStartAccountId(pinRegistry({ defaultEnabled: false }))).toBe('team4');
  });
});

describe('accountRunningInEnv', () => {
  afterEach(() => {
    delete process.env.CLAUDE_CONFIG_DIR;
  });

  it('is the account whose config dir the process runs under, whatever activeAccountId says', async () => {
    const { accountRunningInEnv } = await import('./registry');
    process.env.CLAUDE_CONFIG_DIR = join(home, '.claude-accounts', 'team4') + '/';
    expect(accountRunningInEnv(pinRegistry({ activeAccountId: 'team5' }))?.id).toBe('team4');
  });

  it('is the default login with no override, or one the user provided', async () => {
    const { accountRunningInEnv } = await import('./registry');
    expect(accountRunningInEnv(pinRegistry({ activeAccountId: 'team4' }))?.id).toBe('default');
    process.env.CLAUDE_CONFIG_DIR = join(home, 'my-claude');
    expect(accountRunningInEnv(pinRegistry({ activeAccountId: 'team4' }))?.id).toBe('default');
  });

  it('is unknown for an account dir that is no longer registered', async () => {
    const { accountRunningInEnv } = await import('./registry');
    process.env.CLAUDE_CONFIG_DIR = join(home, '.claude-accounts', 'removed');
    expect(accountRunningInEnv(pinRegistry())).toBeUndefined();
  });
});
