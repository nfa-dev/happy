import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { request } from 'node:http';
import { join } from 'node:path';
import { Script } from 'node:vm';
import type { ClaudeAccount } from './types';

// Sandbox the home dir, the happy home and the accounts root before registry.ts
// is imported (dynamically, inside the tests), like registry.test.ts does.
// The keychain, claude and the network are fakes: no real login is touched.
const home = mkdtempSync(join(tmpdir(), 'happy-renew-'));
const root = join(home, '.claude-accounts');
const sandboxEnv = {
  HOME: home,
  USERPROFILE: home,
  HAPPY_HOME_DIR: join(home, '.happy'),
  HAPPY_CLAUDE_ACCOUNTS_DIR: root,
};
const savedEnv = Object.fromEntries([...Object.keys(sandboxEnv), 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN'].map(key => [key, process.env[key]]));
Object.assign(process.env, sandboxEnv);
delete process.env.CLAUDE_CONFIG_DIR;
process.env.CLAUDE_CODE_OAUTH_TOKEN = 'inherited-token-must-not-reach-the-login';

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(home, { recursive: true, force: true });
});

const DAY = 24 * 3600_000;
const NOW = new Date(2026, 11, 16, 10, 0).getTime(); // a Wednesday, 10:00 local
const ORG_ALPHA = { uuid: 'org-alpha', name: 'TEAM_ALPHA' };
const ORG_BETA = { uuid: 'org-beta', name: 'TEAM_BETA' };
const EMAIL = 'me@example.com';

const defaultAccount: ClaudeAccount = { id: 'default', configDir: null, enabled: true, cooldownUntil: null, cooldownSetAt: null };
const team2: ClaudeAccount = { id: 'team2', configDir: join(root, 'team2'), enabled: true, cooldownUntil: null, cooldownSetAt: null };

function login(token: string, deadline: number, extra: Record<string, unknown> = {}) {
  return {
    claudeAiOauth: { accessToken: `at-${token}`, refreshToken: `rt-${token}`, expiresAt: NOW + 3600_000, refreshTokenExpiresAt: deadline, scopes: ['user:inference'], subscriptionType: 'team' },
    ...extra,
  };
}

function writeClaudeJson(path: string, org: { uuid: string; name: string } | null) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(org ? { oauthAccount: { organizationUuid: org.uuid, organizationName: org.name, emailAddress: EMAIL } } : {}));
}

function fakeKeychain() {
  const items = new Map<string, string>();
  return {
    items,
    ops: {
      read: async (service: string) => items.get(service) ?? null,
      write: async (service: string, value: string) => { items.set(service, value); },
      remove: async (service: string) => { items.delete(service); },
    },
  };
}

type Approval = { org: { uuid: string; name: string }; token: string; deadline: number; exitCode?: number };

/**
 * Fake claude + Anthropic: `claude auth login` writes the approved login where
 * claude would (file, or the temp dir's keychain item on macOS); the profile
 * endpoint answers by access token; revocations are recorded.
 */
async function harness({ platform, approval, url, hang }: {
  platform: NodeJS.Platform;
  approval: Approval | null;
  url?: string;
  hang?: boolean;
}) {
  const { keychainService } = await import('./loginStore');
  const keychain = fakeKeychain();
  const profiles = new Map<string, { uuid: string; name: string }>([['at-old15', ORG_ALPHA], ['at-old49', ORG_BETA]]);
  const calls = { spawned: [] as { args: string[]; env: NodeJS.ProcessEnv }[], opened: [] as string[], revoked: [] as string[], killed: 0 };
  let release: (code: number | null) => void = () => {};
  const current = { approval };
  let timeoutGate: (() => void) | null = null;
  const deps = {
    platform,
    keychain: keychain.ops,
    spawnLogin(args: string[], env: NodeJS.ProcessEnv) {
      calls.spawned.push({ args, env });
      const exited = new Promise<number | null>((resolve) => { release = resolve; });
      const approve = () => {
        const approval = current.approval;
        if (!approval) return release(1);
        const fresh = login(approval.token, approval.deadline);
        profiles.set(`at-${approval.token}`, approval.org);
        if (platform === 'darwin') keychain.items.set(keychainService(env.CLAUDE_CONFIG_DIR!), JSON.stringify(fresh));
        else writeFileSync(join(env.CLAUDE_CONFIG_DIR!, '.credentials.json'), JSON.stringify(fresh));
        release(approval.exitCode ?? 0);
      };
      // claude hands its login page to BROWSER; approving it ends the process
      writeFileSync(env.HAPPY_RENEW_URL_FILE!, (url ?? 'https://claude.com/cai/oauth/authorize?code=true&redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback') + '\n');
      if (!hang) queueMicrotask(approve);
      return { exited, kill: () => { calls.killed++; release(null); } };
    },
    fetch: (async (input: string, init?: RequestInit) => {
      if (input.endsWith('/revoke')) {
        calls.revoked.push(JSON.parse(String(init?.body)).token);
        return new Response('{}', { status: 200 });
      }
      const token = String((init?.headers as Record<string, string>).Authorization).replace('Bearer ', '');
      const org = profiles.get(token);
      if (!org) return new Response('{}', { status: 401 });
      return new Response(JSON.stringify({ organization: { uuid: org.uuid, name: org.name }, account: { email: EMAIL } }), { status: 200 });
    }) as unknown as typeof fetch,
    openUrl: async (u: string) => { calls.opened.push(u); },
    // Polls (500 ms) run at once; the guide's wait for the page to see the result
    // (10 s) takes 200 ms; the approval and retry waits only end on fireTimeout().
    sleep: (ms: number) => ms >= 60_000
      ? new Promise<void>((resolve) => { timeoutGate = resolve; })
      : ms >= 1000 ? new Promise<void>((resolve) => setTimeout(resolve, 200)) : Promise.resolve(),
    currentToken: async () => 'at-old49',
  };
  return { deps, keychain, calls, fireTimeout: () => timeoutGate?.(), setApproval: (a: Approval | null) => { current.approval = a; } };
}

function leftoverRenewDirs(): string[] {
  return existsSync(root) ? readdirSync(root).filter((name) => name.startsWith('.renew-')) : [];
}

beforeEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(join(home, '.claude'), { recursive: true, force: true });
  mkdirSync(join(root, 'team2'), { recursive: true });
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeClaudeJson(join(home, '.claude.json'), ORG_ALPHA);
  writeClaudeJson(join(root, 'team2', '.claude.json'), ORG_BETA);
});

describe('pure helpers', () => {
  it('picks logins inside the lead window or ended less than a day ago, nearest first', async () => {
    const { pickRenewalDue } = await import('./loginRenewal');
    const entries = [
      { id: 'far', deadline: NOW + 10 * DAY },
      { id: 'soon', deadline: NOW + 2 * DAY },
      { id: 'sooner', deadline: NOW + 5 * 3600_000 },
      { id: 'ended', deadline: NOW - 3600_000 },
      { id: 'long-gone', deadline: NOW - 2 * DAY },
      { id: 'unknown', deadline: null },
    ];
    expect(pickRenewalDue(entries, NOW, 3).map((e) => e.id)).toEqual(['ended', 'sooner', 'soon']);
    expect(pickRenewalDue(entries, NOW, 14).map((e) => e.id)).toEqual(['ended', 'sooner', 'soon', 'far']);
  });

  it('opens the browser only on weekdays 09:00-19:00 local time', async () => {
    const { withinWorkHours } = await import('./loginRenewal');
    expect(withinWorkHours(new Date(2026, 11, 16, 9, 0))).toBe(true);
    expect(withinWorkHours(new Date(2026, 11, 16, 8, 59))).toBe(false);
    expect(withinWorkHours(new Date(2026, 11, 16, 19, 0))).toBe(false);
    expect(withinWorkHours(new Date(2026, 11, 19, 10, 0))).toBe(false); // Saturday
    expect(withinWorkHours(new Date(2026, 11, 20, 10, 0))).toBe(false); // Sunday
  });

  it('accepts only a claude.com/claude.ai login page whose callback stays on this machine', async () => {
    const { validLoginUrl } = await import('./loginRenewal');
    const cb = 'redirect_uri=http%3A%2F%2Flocalhost%3A54545%2Fcallback';
    expect(validLoginUrl(`https://claude.com/cai/oauth/authorize?${cb}`)).toBe(true);
    expect(validLoginUrl(`https://claude.ai/oauth/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A1%2Fcallback`)).toBe(true);
    expect(validLoginUrl(`https://claude.com.evil.example/x?${cb}`)).toBe(false);
    expect(validLoginUrl(`http://claude.com/x?${cb}`)).toBe(false);
    expect(validLoginUrl(`https://user@claude.com/x?${cb}`)).toBe(false);
    expect(validLoginUrl('https://claude.com/x?redirect_uri=https%3A%2F%2Fevil.example%2Fcallback')).toBe(false);
    expect(validLoginUrl('https://claude.com/x')).toBe(false);
    expect(validLoginUrl('not a url')).toBe(false);
  });

  it('compares the organization uuid, and the email when both are known (case-insensitive)', async () => {
    const { sameIdentity } = await import('./loginRenewal');
    const expected = { orgUuid: 'org-beta', orgName: 'TEAM_BETA', email: 'Me@Example.com' };
    expect(sameIdentity(expected, { orgUuid: 'org-beta', orgName: 'x', email: 'me@example.com' })).toBe(true);
    expect(sameIdentity(expected, { orgUuid: 'org-alpha', orgName: 'TEAM_ALPHA', email: 'me@example.com' })).toBe(false);
    expect(sameIdentity(expected, { orgUuid: 'org-beta', orgName: null, email: 'other@example.com' })).toBe(false);
    expect(sameIdentity({ orgUuid: null, orgName: null, email: null }, { orgUuid: 'any', orgName: null, email: null })).toBe(true);
  });
});

describe('loginStore', () => {
  it('reads the file first, then the dir keychain item, and the plain item only for the machine default', async () => {
    const { readLoginAt, PLAIN_KEYCHAIN_SERVICE } = await import('./loginStore');
    const { keychainService } = await import('./loginStore');
    const keychain = fakeKeychain();
    const deps = { platform: 'darwin' as const, keychain: keychain.ops };
    const dir = join(root, 'team2');
    keychain.items.set(PLAIN_KEYCHAIN_SERVICE, JSON.stringify(login('plain', NOW)));
    expect(await readLoginAt(dir, { includePlain: false }, deps)).toBeNull();
    expect((await readLoginAt(dir, { includePlain: true }, deps))?.location).toEqual({ kind: 'keychain', service: PLAIN_KEYCHAIN_SERVICE });
    keychain.items.set(keychainService(dir), JSON.stringify(login('hashed', NOW)));
    expect((await readLoginAt(dir, { includePlain: true }, deps))?.raw.claudeAiOauth.accessToken).toBe('at-hashed');
    writeFileSync(join(dir, '.credentials.json'), JSON.stringify(login('file', NOW)));
    expect((await readLoginAt(dir, { includePlain: true }, deps))?.location).toEqual({ kind: 'file', path: join(dir, '.credentials.json') });
    expect(await readLoginAt(join(root, 'nobody'), { includePlain: false }, { ...deps, platform: 'linux' })).toBeNull();
  });
});

describe('keychain writes', () => {
  it('passes a long login as arguments instead of a security -i line that would be cut at 4096 bytes', async () => {
    const { keychainWriteCommand, SECURITY_STDIN_LINE_LIMIT } = await import('./loginStore');
    const short = keychainWriteCommand('svc', JSON.stringify({ a: 1 }), 'me');
    expect(short.mode).toBe('stdin');
    expect(short.mode === 'stdin' && Buffer.byteLength(short.input)).toBeLessThanOrEqual(SECURITY_STDIN_LINE_LIMIT);
    // The 2026-12-15 login: ~2 KB, so ~4 KB of hex plus the command
    const value = JSON.stringify({ claudeAiOauth: { accessToken: 'x'.repeat(1200) }, mcpOAuth: { s: 'y'.repeat(800) } });
    const long = keychainWriteCommand('Claude Code-credentials', value, 'me');
    expect(long.mode).toBe('argv');
    expect(long.mode === 'argv' && long.args).toEqual(['add-generic-password', '-U', '-a', 'me', '-s', 'Claude Code-credentials', '-X', Buffer.from(value).toString('hex')]);
  });

  it('decodes a value security printed as hex', async () => {
    const { decodeKeychainValue } = await import('./loginStore');
    const json = '{"claudeAiOauth":{}}';
    expect(decodeKeychainValue(Buffer.from(json).toString('hex') + '\n')).toBe(json);
    expect(decodeKeychainValue(json + '\n')).toBe(json);
    expect(decodeKeychainValue('abc')).toBe('abc');
  });
});

describe('renewAccountLogin', () => {
  it('replaces a file login with one approved for the same organization, keeping its siblings', async () => {
    const { renewAccountLogin } = await import('./loginRenewal');
    const credentials = join(root, 'team2', '.credentials.json');
    writeFileSync(credentials, JSON.stringify(login('old49', NOW + 2 * DAY, { mcpOAuth: { keep: true } })));
    const h = await harness({ platform: 'linux', approval: { org: ORG_BETA, token: 'new49', deadline: NOW + 28 * DAY } });
    const outcome = await renewAccountLogin(team2, {}, h.deps);
    expect(outcome).toMatchObject({ result: 'renewed', deadlineBefore: NOW + 2 * DAY, deadlineAfter: NOW + 28 * DAY });
    expect(outcome.expected).toEqual({ orgUuid: 'org-beta', orgName: 'TEAM_BETA', email: EMAIL });
    expect(h.calls.opened).toHaveLength(1);
    const stored = JSON.parse(readFileSync(credentials, 'utf8'));
    expect(stored.claudeAiOauth.accessToken).toBe('at-new49');
    expect(stored.mcpOAuth).toEqual({ keep: true });
    expect(statSync(credentials).mode & 0o777).toBe(0o600);
    const spawned = h.calls.spawned[0];
    expect(spawned.args).toEqual(['auth', 'login', '--email', EMAIL]);
    expect(spawned.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(spawned.env.CLAUDE_CONFIG_DIR).not.toBe(team2.configDir);
    expect(spawned.env.BROWSER).toMatch(/browser\.sh$/);
    expect(h.calls.revoked).toEqual([]);
    expect(leftoverRenewDirs()).toEqual([]);
  });

  it('on macOS moves the approved login into the account keychain item and drops the temporary one', async () => {
    const { renewAccountLogin } = await import('./loginRenewal');
    const { keychainService } = await import('./loginStore');
    const h = await harness({ platform: 'darwin', approval: { org: ORG_BETA, token: 'new49', deadline: NOW + 28 * DAY } });
    const service = keychainService(team2.configDir!);
    h.keychain.items.set(service, JSON.stringify(login('old49', NOW + DAY, { mcpOAuth: { keep: 1 } })));
    h.keychain.items.set('Claude Code-credentials', JSON.stringify(login('old15', NOW + 2 * DAY)));
    const outcome = await renewAccountLogin(team2, {}, h.deps);
    expect(outcome.result).toBe('renewed');
    const stored = JSON.parse(h.keychain.items.get(service)!);
    expect(stored.claudeAiOauth.refreshTokenExpiresAt).toBe(NOW + 28 * DAY);
    expect(stored.mcpOAuth).toEqual({ keep: 1 });
    expect(JSON.parse(h.keychain.items.get('Claude Code-credentials')!).claudeAiOauth.accessToken).toBe('at-old15');
    expect([...h.keychain.items.keys()].sort()).toEqual(['Claude Code-credentials', service].sort());
  });

  it('renews the machine default through the plain keychain item', async () => {
    const { renewAccountLogin } = await import('./loginRenewal');
    const h = await harness({ platform: 'darwin', approval: { org: ORG_ALPHA, token: 'new15', deadline: NOW + 28 * DAY } });
    h.keychain.items.set('Claude Code-credentials', JSON.stringify(login('old15', NOW + DAY)));
    expect((await renewAccountLogin(defaultAccount, {}, h.deps)).result).toBe('renewed');
    expect(JSON.parse(h.keychain.items.get('Claude Code-credentials')!).claudeAiOauth.accessToken).toBe('at-new15');
  });

  it('revokes a login approved for another organization and keeps the current one', async () => {
    const { renewAccountLogin, outcomeMessage } = await import('./loginRenewal');
    const credentials = join(root, 'team2', '.credentials.json');
    const before = JSON.stringify(login('old49', NOW + DAY));
    writeFileSync(credentials, before);
    const h = await harness({ platform: 'linux', approval: { org: ORG_ALPHA, token: 'wrong', deadline: NOW + 28 * DAY } });
    const outcome = await renewAccountLogin(team2, {}, h.deps);
    expect(outcome).toMatchObject({ result: 'org_mismatch', approved: { orgName: 'TEAM_ALPHA' }, expected: { orgName: 'TEAM_BETA' } });
    expect(h.calls.revoked).toEqual(['rt-wrong']);
    expect(readFileSync(credentials, 'utf8')).toBe(before);
    expect(outcomeMessage('team2', outcome).body).toContain('approved for TEAM_ALPHA, not TEAM_BETA');
    expect(leftoverRenewDirs()).toEqual([]);
  });

  it('puts the current login back and revokes the new one when the keychain stores a cut-off value', async () => {
    const { renewAccountLogin, outcomeMessage } = await import('./loginRenewal');
    const { keychainService } = await import('./loginStore');
    const h = await harness({ platform: 'darwin', approval: { org: ORG_BETA, token: 'new49' + 'x'.repeat(400), deadline: NOW + 28 * DAY } });
    const service = keychainService(team2.configDir!);
    const before = JSON.stringify(login('old49', NOW + DAY, { mcpOAuth: { keep: 1 } }));
    h.keychain.items.set(service, before);
    // What happened on 2026-12-15: the write went through, cut short
    const write = h.deps.keychain.write;
    h.deps.keychain = { ...h.deps.keychain, write: async (svc: string, value: string) => write(svc, svc === service ? value.slice(0, before.length + 50) : value) };
    const outcome = await renewAccountLogin(team2, {}, h.deps);
    expect(outcome).toMatchObject({ result: 'write_failed', error: expect.stringContaining('the current login was put back') });
    expect(h.keychain.items.get(service)).toBe(before);
    expect(h.calls.revoked).toEqual(['rt-new49' + 'x'.repeat(400)]);
    expect(outcomeMessage('team2', outcome).title).toBe('Claude login renewal failed: team2');
    expect([...h.keychain.items.keys()]).toEqual([service]);

    // A write that throws is handled the same way
    const h2 = await harness({ platform: 'darwin', approval: { org: ORG_BETA, token: 'new49b', deadline: NOW + 28 * DAY } });
    h2.keychain.items.set(service, before);
    let first = true;
    h2.deps.keychain = { ...h2.deps.keychain, write: async (svc: string, value: string) => {
      if (svc === service && first) { first = false; throw new Error('security add-generic-password failed (exit 1)'); }
      h2.keychain.items.set(svc, value);
    } };
    expect((await renewAccountLogin(team2, {}, h2.deps)).result).toBe('write_failed');
    expect(h2.keychain.items.get(service)).toBe(before);
    expect(h2.calls.revoked).toEqual(['rt-new49b']);
  });

  it('revokes a login whose profile cannot be read', async () => {
    const { renewAccountLogin } = await import('./loginRenewal');
    writeFileSync(join(root, 'team2', '.credentials.json'), JSON.stringify(login('old49', NOW + DAY)));
    const h = await harness({ platform: 'linux', approval: { org: ORG_BETA, token: 'new49', deadline: NOW + 28 * DAY } });
    h.deps.fetch = (async (input: string, init?: RequestInit) => {
      if (input.endsWith('/revoke')) { h.calls.revoked.push(JSON.parse(String(init?.body)).token); return new Response('{}'); }
      return new Response('{}', { status: 500 });
    }) as unknown as typeof fetch;
    expect((await renewAccountLogin(team2, {}, h.deps)).result).toBe('verify_failed');
    expect(h.calls.revoked).toEqual(['rt-new49']);
  });

  it('asks the current login for its organization when .claude.json has none', async () => {
    const { renewAccountLogin } = await import('./loginRenewal');
    writeClaudeJson(join(root, 'team2', '.claude.json'), null);
    writeFileSync(join(root, 'team2', '.credentials.json'), JSON.stringify(login('old49', NOW + DAY)));
    const h = await harness({ platform: 'linux', approval: { org: ORG_ALPHA, token: 'wrong', deadline: NOW + 28 * DAY } });
    expect((await renewAccountLogin(team2, {}, h.deps)).result).toBe('org_mismatch');
  });

  it('reports a failed claude run and an account without a login, writing nothing', async () => {
    const { renewAccountLogin } = await import('./loginRenewal');
    const h = await harness({ platform: 'linux', approval: null });
    expect((await renewAccountLogin(team2, {}, h.deps)).result).toBe('no_login');
    expect(h.calls.spawned).toEqual([]);
    const before = JSON.stringify(login('old49', NOW + DAY));
    writeFileSync(join(root, 'team2', '.credentials.json'), before);
    expect((await renewAccountLogin(team2, {}, h.deps)).result).toBe('cli_failed');
    expect(readFileSync(join(root, 'team2', '.credentials.json'), 'utf8')).toBe(before);
    expect(leftoverRenewDirs()).toEqual([]);
  });

  it('presents only a checked login page and gives up after the wait', async () => {
    const { renewAccountLogin } = await import('./loginRenewal');
    writeFileSync(join(root, 'team2', '.credentials.json'), JSON.stringify(login('old49', NOW + DAY)));
    const ok = await harness({ platform: 'linux', approval: { org: ORG_BETA, token: 'new49', deadline: NOW + 28 * DAY } });
    expect((await renewAccountLogin(team2, {}, ok.deps)).result).toBe('renewed');
    expect(ok.calls.opened).toHaveLength(1);

    const evil = await harness({ platform: 'linux', approval: { org: ORG_BETA, token: 'x', deadline: NOW }, url: 'https://evil.example/?redirect_uri=http%3A%2F%2Flocalhost%3A1%2Fcallback', hang: true });
    const refused = await renewAccountLogin(team2, {}, evil.deps);
    expect(refused).toMatchObject({ result: 'cli_failed', error: 'unexpected login page address' });
    expect(evil.calls.opened).toEqual([]);
    expect(evil.calls.killed).toBe(1);

    const slow = await harness({ platform: 'linux', approval: { org: ORG_BETA, token: 'late', deadline: NOW }, hang: true });
    const pending = renewAccountLogin(team2, {}, slow.deps);
    for (let i = 0; i < 20 && slow.calls.opened.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    slow.fireTimeout();
    expect((await pending).result).toBe('timeout');
    expect(slow.calls.killed).toBe(1);
    expect(JSON.parse(readFileSync(join(root, 'team2', '.credentials.json'), 'utf8')).claudeAiOauth.accessToken).toBe('at-new49');
    expect(leftoverRenewDirs()).toEqual([]);
  });
});

describe('daemon watch', () => {
  async function setup({ registry, deadlines }: { registry?: Record<string, unknown>; deadlines: Record<string, number> }) {
    writeFileSync(join(root, 'accounts.json'), JSON.stringify({
      enabled: true,
      strategy: 'balance',
      accounts: [
        { id: 'default', configDir: null },
        { id: 'team2', configDir: team2.configDir },
      ],
      ...registry,
    }));
    const notes: { title: string; body: string }[] = [];
    const renewed: string[] = [];
    const nexts: string[][] = [];
    let now = NOW;
    const deps = {
      now: () => now,
      notify: (title: string, body: string) => { notes.push({ title, body }); },
      renew: async (account: ClaudeAccount, upNext: string[]) => {
        renewed.push(account.id);
        nexts.push(upNext);
        return { result: 'renewed' as const, expected: null, deadlineBefore: deadlines[account.id], deadlineAfter: now + 28 * DAY };
      },
      // 'ent' was removed from the registry: its login would be due, but it is never asked about
      readLogin: async (account: ClaudeAccount) => (account.id in deadlines ? { raw: login(account.id, deadlines[account.id]) } : null),
    };
    return { deps, notes, renewed, nexts, setNow: (t: number) => { now = t; } };
  }

  it('notifies every 12 hours, opens one guide a day on weekday work hours naming the next account, and records the result', async () => {
    const { renewalTick } = await import('./loginRenewalWatch');
    const { readRenewalState } = await import('./loginRenewal');
    const w = await setup({ deadlines: { default: NOW + 2.5 * DAY, team2: NOW + 2 * DAY, ent: NOW + DAY } });
    const started = await renewalTick(w.deps, false);
    await started?.done;
    expect(w.renewed).toEqual(['team2']);
    expect(w.nexts).toEqual([['default']]);
    expect(w.notes.map((n) => n.title)).toEqual([
      expect.stringMatching(/^Claude login ends .*: team2$/),
      expect.stringMatching(/^Claude login ends .*: default$/),
      'Claude login renewed: team2',
    ]);
    expect(w.notes[0].body).toContain('Pick TEAM_BETA');
    expect(w.notes[1].body).toContain('Pick TEAM_ALPHA');
    expect((await readRenewalState()).accounts.team2).toMatchObject({ lastNotifiedAt: NOW, lastOpenedAt: NOW, lastResult: 'renewed' });

    // An hour later: no new notification; default's guide opens now that team2's is done
    w.setNow(NOW + 3600_000);
    await (await renewalTick(w.deps, false))?.done;
    expect(w.renewed).toEqual(['team2', 'default']);
    expect(w.notes).toHaveLength(4);
    // 12 hours later (22:00): notified again, but no guide outside work hours
    w.setNow(NOW + 12 * 3600_000);
    expect(await renewalTick(w.deps, false)).toBeNull();
    expect(w.notes).toHaveLength(6);
    // Next day 10:00: the window opens again
    w.setNow(NOW + DAY);
    const again = await renewalTick(w.deps, false);
    await again?.done;
    expect(w.renewed).toEqual(['team2', 'default', 'team2']);
  });

  it('does not open a second guide while one is running, or when auto-open or renewal is off', async () => {
    const { renewalTick } = await import('./loginRenewalWatch');
    const running = await setup({ deadlines: { team2: NOW + DAY } });
    expect(await renewalTick(running.deps, true)).toBeNull();
    expect(running.renewed).toEqual([]);
    expect(running.notes).toHaveLength(1);

    const noOpen = await setup({ deadlines: { team2: NOW + DAY }, registry: { loginRenewal: { enabled: true, leadDays: 3, autoOpen: false } } });
    rmSync(join(root, 'login-renewal.json'), { force: true });
    expect(await renewalTick(noOpen.deps, false)).toBeNull();
    expect(noOpen.notes).toHaveLength(1);
    expect(noOpen.renewed).toEqual([]);

    const off = await setup({ deadlines: { team2: NOW + DAY }, registry: { loginRenewal: { enabled: false, leadDays: 3, autoOpen: true } } });
    rmSync(join(root, 'login-renewal.json'), { force: true });
    expect(await renewalTick(off.deps, false)).toBeNull();
    expect(off.notes).toEqual([]);
  });

  it('keeps watching an account left out of automatic switching: it stays logged in for manual use', async () => {
    const { renewalTick } = await import('./loginRenewalWatch');
    const w = await setup({
      deadlines: { team2: NOW + DAY },
      registry: { accounts: [{ id: 'default', configDir: null }, { id: 'team2', configDir: team2.configDir, enabled: false }] },
    });
    rmSync(join(root, 'login-renewal.json'), { force: true });
    expect(await renewalTick(w.deps, true)).toBeNull();
    expect(w.notes.map((n) => n.title)).toEqual([expect.stringMatching(/^Claude login ends .*: team2$/)]);
  });

  it('watches only on a desktop', async () => {
    const { renewalWatchSupported } = await import('./loginRenewalWatch');
    expect(renewalWatchSupported({}, 'darwin')).toBe(true);
    expect(renewalWatchSupported({ CLAUDE_CODE_OAUTH_TOKEN: 'x' }, 'darwin')).toBe(false);
    expect(renewalWatchSupported({ HAPPY_LOGIN_RENEWAL: '0' }, 'darwin')).toBe(false);
    expect(renewalWatchSupported({}, 'linux')).toBe(false);
    expect(renewalWatchSupported({ DISPLAY: ':0' }, 'linux')).toBe(true);
    expect(renewalWatchSupported({}, 'win32')).toBe(false);
  });
});

describe('guide page', () => {
  const guideFetch = (url: string, init: RequestInit = {}) => fetch(url, { ...init, headers: { 'X-Happy-Guide': '1', ...(init.headers as Record<string, string> ?? {}) } });
  const pressStart = (url: string) => guideFetch(`${url}start`, { method: 'POST' });
  type Status = { phase: string; attempt: number; retryable: boolean; openUntil: number; [key: string]: unknown };
  /** Poll the page's status until it shows `phase` for login number `attempt` */
  const waitForGuide = async (getUrl: () => string, phase: string, attempt: number): Promise<Status> => {
    for (let i = 0; i < 400; i++) {
      const url = getUrl();
      if (url) {
        const st = await (await guideFetch(`${url}status`)).json() as Status;
        if (st.phase === phase && st.attempt === attempt) return st;
      }
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`guide never reached ${phase}/${attempt}`);
  };

  it('serves the page and its status only under its random path on 127.0.0.1, to callers sending the guide header', async () => {
    const { startGuideServer } = await import('./renewGuide');
    const guide = await startGuideServer({ accountId: 'team2', expected: { orgUuid: 'org-beta', orgName: 'TEAM_BETA', email: EMAIL }, deadlineBefore: NOW + DAY, upNext: ['default'], openUntil: NOW + DAY });
    try {
      expect(guide.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/$/);
      const page = await fetch(guide.url);
      expect(page.status).toBe(200);
      expect(page.headers.get('x-frame-options')).toBe('DENY');
      expect(page.headers.get('content-security-policy')).toMatch(/script-src 'nonce-[^']+'; .*connect-src 'self'/);
      const html = await page.text();
      expect(html).not.toContain('TEAM_BETA'); // data only arrives through /status and is set as text
      const origin = new URL(guide.url).origin;
      expect((await fetch(`${origin}/wrong/status`, { headers: { 'X-Happy-Guide': '1' } })).status).toBe(404);
      expect((await fetch(`${guide.url}status`)).status).toBe(403);
      expect((await fetch(`${guide.url}start`, { method: 'POST' })).status).toBe(403);
      // fetch cannot set Host: a DNS-rebound page reaches the server under another name
      const rebound = await new Promise<number>((resolve, reject) => {
        const u = new URL(`${guide.url}status`);
        request({ host: '127.0.0.1', port: u.port, path: u.pathname, headers: { Host: `evil.example:${u.port}`, 'X-Happy-Guide': '1' } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); })
          .on('error', reject).end();
      });
      expect(rebound).toBe(421);
      let status = await (await guideFetch(`${guide.url}status`)).json();
      expect(status).toMatchObject({ accountId: 'team2', orgName: 'TEAM_BETA', upNext: ['default'], phase: 'idle', attempt: 0, loginUrl: null, openUntil: NOW + DAY });
      // Nothing waits for the button on a bare server, so a press is refused
      expect((await pressStart(guide.url)).status).toBe(409);
      guide.setLoginUrl('https://claude.com/login');
      status = await (await guideFetch(`${guide.url}status`)).json();
      expect(status).toMatchObject({ phase: 'ready', loginUrl: 'https://claude.com/login' });
      // A wait that runs out tells the page it is closing, before the server goes
      expect(await guide.waitStart(0, async () => {})).toBe(false);
      status = await (await guideFetch(`${guide.url}status`)).json();
      expect(status).toMatchObject({ phase: 'closed', loginUrl: null, retryable: false });
    } finally {
      await guide.close();
    }
    await expect(fetch(guide.url)).rejects.toThrow();
  });

  it('serves a page whose script parses', async () => {
    const { guidePage } = await import('./renewGuide');
    const html = guidePage('n0nce');
    const open = '<script nonce="n0nce">';
    const script = html.slice(html.indexOf(open) + open.length, html.indexOf('</script>'));
    expect(script).toContain("call('start', 'POST')");
    expect(() => new Script(script)).not.toThrow();
  });

  it('starts no login before the button, runs one per press, and closes after the result', async () => {
    const { renewWithGuide } = await import('./renewGuide');
    const credentials = join(root, 'team2', '.credentials.json');
    writeFileSync(credentials, JSON.stringify(login('old49', NOW + DAY)));
    const h = await harness({ platform: 'linux', approval: { org: ORG_ALPHA, token: 'wrong', deadline: NOW + 28 * DAY } });
    let guideUrl = '';
    const pending = renewWithGuide(team2, { upNext: ['default'], openPage: async (u) => { guideUrl = u; } }, h.deps);
    const idle = await waitForGuide(() => guideUrl, 'idle', 0);
    expect(idle).toMatchObject({ retryable: false, loginUrl: null, upNext: ['default'] });
    expect(h.calls.spawned).toHaveLength(0); // claude only starts when the button is pressed
    expect((await pressStart(guideUrl)).status).toBe(200);
    const first = await waitForGuide(() => guideUrl, 'done', 1);
    expect(first).toMatchObject({ retryable: true, outcome: { result: 'org_mismatch', approvedOrg: 'TEAM_ALPHA' } });
    expect(h.calls.revoked).toEqual(['rt-wrong']);
    expect(h.calls.opened).toEqual([]); // the login page is never opened by happy: the guide's button does
    h.setApproval({ org: ORG_BETA, token: 'new49', deadline: NOW + 28 * DAY });
    expect((await pressStart(guideUrl)).status).toBe(200);
    const second = await waitForGuide(() => guideUrl, 'done', 2);
    expect(second).toMatchObject({ retryable: false, outcome: { result: 'renewed', deadlineAfter: NOW + 28 * DAY } });
    const outcome = await pending;
    expect(outcome.result).toBe('renewed');
    expect(JSON.parse(readFileSync(credentials, 'utf8')).claudeAiOauth.accessToken).toBe('at-new49');
    expect(h.calls.spawned).toHaveLength(2);
    await expect(fetch(guideUrl)).rejects.toThrow();
    expect(leftoverRenewDirs()).toEqual([]);
  });

  it('keeps taking the button after a login timed out, until the page itself runs out of time', async () => {
    const { renewWithGuide } = await import('./renewGuide');
    writeFileSync(join(root, 'team2', '.credentials.json'), JSON.stringify(login('old49', NOW + DAY)));
    const h = await harness({ platform: 'linux', approval: { org: ORG_BETA, token: 'new49', deadline: NOW + 28 * DAY }, hang: true });
    let guideUrl = '';
    const pending = renewWithGuide(team2, { openPage: async (u) => { guideUrl = u; } }, h.deps);
    await waitForGuide(() => guideUrl, 'idle', 0);
    expect((await pressStart(guideUrl)).status).toBe(200);
    await waitForGuide(() => guideUrl, 'ready', 1);
    expect((await pressStart(guideUrl)).status).toBe(409); // a login already waits for its approval
    h.fireTimeout(); // nobody approved within the login's wait
    const first = await waitForGuide(() => guideUrl, 'done', 1);
    expect(first).toMatchObject({ retryable: true, outcome: { result: 'timeout' } });
    // Still served and still taking the button: no short retry window closes the page meanwhile
    expect((await pressStart(guideUrl)).status).toBe(200);
    await waitForGuide(() => guideUrl, 'ready', 2);
    h.fireTimeout();
    await waitForGuide(() => guideUrl, 'done', 2);
    h.fireTimeout(); // the page's own wait runs out
    expect((await pending).result).toBe('timeout');
    expect(h.calls.spawned).toHaveLength(2);
    expect(h.calls.killed).toBe(2);
    await expect(fetch(guideUrl)).rejects.toThrow();
    expect(leftoverRenewDirs()).toEqual([]);
  });

  it('starts nothing and ends as not approved in time when the button is never pressed', async () => {
    const { renewWithGuide } = await import('./renewGuide');
    writeFileSync(join(root, 'team2', '.credentials.json'), JSON.stringify(login('old49', NOW + DAY)));
    const h = await harness({ platform: 'linux', approval: { org: ORG_BETA, token: 'new49', deadline: NOW + 28 * DAY } });
    let guideUrl = '';
    const pending = renewWithGuide(team2, { openPage: async (u) => { guideUrl = u; } }, h.deps);
    const idle = await waitForGuide(() => guideUrl, 'idle', 0);
    expect(idle.openUntil).toBeGreaterThan(Date.now() + 11 * 3600_000); // waits a working day
    h.fireTimeout();
    expect(await pending).toMatchObject({ result: 'timeout', deadlineBefore: NOW + DAY });
    expect(h.calls.spawned).toHaveLength(0);
    await expect(fetch(guideUrl)).rejects.toThrow();
  });

  it('does not open a page for an account without a login', async () => {
    const { renewWithGuide } = await import('./renewGuide');
    const h = await harness({ platform: 'linux', approval: null });
    let opened = false;
    expect((await renewWithGuide(team2, { openPage: async () => { opened = true; } }, h.deps)).result).toBe('no_login');
    expect(opened).toBe(false);
  });
});
