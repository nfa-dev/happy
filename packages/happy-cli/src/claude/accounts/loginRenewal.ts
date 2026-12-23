/**
 * Renew Claude logins before they end.
 *
 * A Claude login (OAuth grant) ends about 28 days after it was approved,
 * however often its token is refreshed; only a new login moves the deadline.
 * claude stores the deadline as claudeAiOauth.refreshTokenExpiresAt.
 *
 * `happy accounts renew <id>` runs `claude auth login` against a temporary
 * config dir, so the account's current login stays untouched until the new
 * one is verified: the organization the user approved must be the one the
 * account was logged in to (.claude.json oauthAccount). The same email can
 * belong to several organizations (team plans, enterprise), and the login page
 * asks which one; a login approved for another organization is revoked and
 * the account keeps its current login. Only then is the account's stored
 * login replaced (loginStore.ts).
 *
 * The user meets the login through a local guide page (renewGuide.ts) that
 * names the organization to pick; the daemon reminds and opens that page
 * (loginRenewalWatch.ts).
 */

import { spawn as crossSpawn } from 'cross-spawn';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { logger } from '@/ui/logger';
import { withFileLock } from '@/utils/fileLock';
import {
  accountConfigDir,
  accountsRootDir,
  machineDefaultClaudeJsonPath,
} from './registry';
import {
  defaultLoginStoreDeps,
  keychainService,
  loginDeadline,
  mergeLogin,
  readAccountLogin,
  readLoginAt,
  writeLogin,
  type LoginStoreDeps,
} from './loginStore';
import { OAUTH_CLIENT_ID, readOAuthAccessToken } from './tokenRefresh';
import type { ClaudeAccount } from './types';

export const DAY_MS = 24 * 3600_000;
const PROFILE_URL = 'https://api.anthropic.com/api/oauth/profile';
const REVOKE_URL = 'https://platform.claude.com/v1/oauth/token/revoke';
const FETCH_TIMEOUT_MS = 10_000;
const URL_WAIT_MS = 30_000;
/** How long a started login waits for the approval (the guide starts one when its button is pressed) */
export const BACKGROUND_LOGIN_TIMEOUT_MS = 30 * 60_000;
/** A login that has already ended can still be renewed for a day (a new login is the fix) */
export const AFTER_DEADLINE_MS = DAY_MS;
export const NOTIFY_EVERY_MS = 12 * 3600_000;
export const OPEN_EVERY_MS = DAY_MS;
export const WORK_HOURS = { from: 9, to: 19 };

export type Identity = { orgUuid: string | null; orgName: string | null; email: string | null };

export type RenewResult =
  | 'renewed'
  | 'org_mismatch'
  | 'verify_failed'
  | 'cli_failed'
  | 'timeout'
  | 'write_failed'
  | 'no_login';

export type RenewOutcome = {
  result: RenewResult;
  expected: Identity | null;
  approved?: Identity | null;
  deadlineBefore: number | null;
  deadlineAfter?: number | null;
  error?: string;
};

export type LoginProcess = { exited: Promise<number | null>; kill(): void };

export type RenewDeps = LoginStoreDeps & {
  spawnLogin(args: string[], env: NodeJS.ProcessEnv): LoginProcess;
  fetch: typeof fetch;
  openUrl(url: string): Promise<void>;
  sleep(ms: number): Promise<void>;
  /** Access token of the account's current login, for the profile fallback */
  currentToken(account: ClaudeAccount): Promise<string | null>;
};

// ─── Pure helpers ───────────────────────────────────────────────────────────

/** The login page claude hands its BROWSER: https on claude.com/claude.ai, callback on this machine */
export function validLoginUrl(value: string): boolean {
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  if (url.protocol !== 'https:' || url.username || url.password) return false;
  const host = url.hostname;
  if (!['claude.com', 'claude.ai'].some((d) => host === d || host.endsWith(`.${d}`))) return false;
  const redirect = url.searchParams.get('redirect_uri');
  if (!redirect) return false;
  let r: URL;
  try { r = new URL(redirect); } catch { return false; }
  return r.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(r.hostname) && r.pathname === '/callback';
}

/** Accounts inside the lead window (or ended less than a day ago), nearest deadline first */
export function pickRenewalDue<T extends { deadline: number | null }>(entries: T[], now: number, leadDays: number): (T & { deadline: number })[] {
  return entries
    .filter((e): e is T & { deadline: number } => typeof e.deadline === 'number')
    .filter((e) => e.deadline - now <= leadDays * DAY_MS && e.deadline - now > -AFTER_DEADLINE_MS)
    .sort((a, b) => a.deadline - b.deadline);
}

/** Weekdays 09:00-19:00 local time: when a browser window opening on its own is welcome */
export function withinWorkHours(date: Date): boolean {
  const day = date.getDay();
  const hour = date.getHours();
  return day >= 1 && day <= 5 && hour >= WORK_HOURS.from && hour < WORK_HOURS.to;
}

export function sameIdentity(expected: Identity, approved: Identity): boolean {
  if (expected.orgUuid && approved.orgUuid !== expected.orgUuid) return false;
  if (expected.email && approved.email && approved.email.toLowerCase() !== expected.email.toLowerCase()) return false;
  return true;
}

export function formatDeadline(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// ─── Identity ───────────────────────────────────────────────────────────────

/** The organization and email the account is logged in to, as claude recorded them at login */
export function readExpectedIdentity(account: ClaudeAccount): Identity | null {
  const dir = accountConfigDir(account);
  try {
    const json = JSON.parse(readFileSync(dir ? join(dir, '.claude.json') : machineDefaultClaudeJsonPath(), 'utf8'));
    const o = json?.oauthAccount;
    if (!o) return null;
    return { orgUuid: o.organizationUuid ?? null, orgName: o.organizationName ?? null, email: o.emailAddress ?? null };
  } catch {
    return null;
  }
}

async function fetchProfile(token: string, fetchFn: typeof fetch): Promise<Identity | null> {
  try {
    const response = await fetchFn(PROFILE_URL, {
      headers: { 'Authorization': `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20', 'Accept': 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const body = await response.json() as any;
    return {
      orgUuid: body?.organization?.uuid ?? null,
      orgName: body?.organization?.name ?? null,
      email: body?.account?.email ?? null,
    };
  } catch {
    return null;
  }
}

async function revoke(refreshToken: string | undefined, fetchFn: typeof fetch): Promise<void> {
  if (!refreshToken) return;
  try {
    await fetchFn(REVOKE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: refreshToken, token_type_hint: 'refresh_token', client_id: OAUTH_CLIENT_ID }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (e) {
    logger.debug('[loginRenewal] revoke failed (the unused login ends on its own)', e);
  }
}

// ─── Renewal ────────────────────────────────────────────────────────────────

const BROWSER_SCRIPT = '#!/bin/sh\n# happy login renewal: hand the login page to the daemon instead of opening it here\nprintf \'%s\\n\' "$1" > "$HAPPY_RENEW_URL_FILE"\n';

function loginEnv(tmpDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_CONFIG_DIR: tmpDir };
  for (const key of ['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) {
    delete env[key];
  }
  return env;
}

/**
 * The organization and email the account must be logged in to: .claude.json,
 * or the current login's profile when .claude.json does not say.
 */
export async function resolveExpectedIdentity(account: ClaudeAccount, deps: Pick<RenewDeps, 'currentToken' | 'fetch'> = defaultRenewDeps): Promise<Identity | null> {
  const recorded = readExpectedIdentity(account);
  if (recorded?.orgUuid) return recorded;
  const token = await deps.currentToken(account);
  return (token && await fetchProfile(token, deps.fetch)) || recorded;
}

/**
 * Log the account in again and keep the new login only when it belongs to the
 * same organization. claude hands its login page to a BROWSER script instead
 * of opening it; the page is checked and handed to `present` (the guide page,
 * renewGuide.ts), and the wait for the approval is bounded.
 */
export async function renewAccountLogin(
  account: ClaudeAccount,
  { present, timeoutMs = BACKGROUND_LOGIN_TIMEOUT_MS, expected: known }: {
    /** Show the checked login page to the user */
    present?: (loginUrl: string) => void | Promise<void>;
    timeoutMs?: number;
    /** The identity to require, when the caller already resolved it */
    expected?: Identity | null;
  } = {},
  deps: RenewDeps = defaultRenewDeps,
): Promise<RenewOutcome> {
  const live = await readAccountLogin(account, deps);
  if (!live) return { result: 'no_login', expected: null, deadlineBefore: null };
  const deadlineBefore = loginDeadline(live.raw);
  const expected = known !== undefined ? known : await resolveExpectedIdentity(account, deps);

  // Under the accounts root, named as created: claude names a dir's keychain
  // item after the CLAUDE_CONFIG_DIR string, so it must not differ by a symlink.
  await mkdir(accountsRootDir(), { recursive: true });
  const tmpDir = await mkdtemp(join(accountsRootDir(), '.renew-'));
  try {
    const env = loginEnv(tmpDir);
    const urlFile = join(tmpDir, 'login-url');
    const script = join(tmpDir, 'browser.sh');
    await writeFile(script, BROWSER_SCRIPT, { mode: 0o700 });
    await chmod(script, 0o700);
    env.BROWSER = script;
    env.HAPPY_RENEW_URL_FILE = urlFile;
    const args = ['auth', 'login', ...(expected?.email ? ['--email', expected.email] : [])];
    const child = deps.spawnLogin(args, env);
    let url: string | null = null;
    let exitedEarly = false;
    void child.exited.then(() => { exitedEarly = true; });
    for (let waited = 0; waited < URL_WAIT_MS && !url && !exitedEarly; waited += 500) {
      url = existsSync(urlFile) ? (await readFile(urlFile, 'utf8')).trim() || null : null;
      if (!url) await deps.sleep(500);
    }
    if (!url || !validLoginUrl(url)) {
      child.kill();
      await child.exited;
      return { result: 'cli_failed', expected, deadlineBefore, error: url ? 'unexpected login page address' : 'claude did not hand over a login page' };
    }
    await (present ?? deps.openUrl)(url);
    const exitCode = await Promise.race([child.exited, deps.sleep(timeoutMs).then(() => 'timeout' as const)]);
    if (exitCode === 'timeout') {
      child.kill();
      await child.exited;
      return { result: 'timeout', expected, deadlineBefore };
    }
    if (exitCode !== 0) return { result: 'cli_failed', expected, deadlineBefore, error: `claude auth login exited with ${exitCode}` };

    const fresh = await readLoginAt(tmpDir, { includePlain: false }, deps);
    if (!fresh) return { result: 'cli_failed', expected, deadlineBefore, error: 'claude left no login behind' };
    const approved = await fetchProfile(fresh.raw.claudeAiOauth.accessToken, deps.fetch);
    if (!approved) {
      await revoke(fresh.raw.claudeAiOauth.refreshToken, deps.fetch);
      return { result: 'verify_failed', expected, deadlineBefore, error: 'could not read the new login\'s profile' };
    }
    if (expected && !sameIdentity(expected, approved)) {
      await revoke(fresh.raw.claudeAiOauth.refreshToken, deps.fetch);
      return { result: 'org_mismatch', expected, approved, deadlineBefore };
    }
    // Re-read right before writing: claude may have refreshed the old login meanwhile
    const current = (await readAccountLogin(account, deps)) ?? live;
    try {
      await writeLogin(current.location, mergeLogin(current.raw, fresh.raw), deps);
    } catch (e) {
      // Put the current login back (a failed write may have left the item broken) and drop the new one
      const restored = await writeLogin(current.location, current.raw, deps).then(() => true, () => false);
      await revoke(fresh.raw.claudeAiOauth.refreshToken, deps.fetch);
      const reason = e instanceof Error ? e.message : String(e);
      return {
        result: 'write_failed', expected, approved, deadlineBefore,
        error: restored ? `${reason}; the current login was put back` : `${reason}; putting the current login back failed too, log in again with: happy accounts login ${account.id}`,
      };
    }
    return { result: 'renewed', expected, approved, deadlineBefore, deadlineAfter: loginDeadline(fresh.raw) };
  } finally {
    if (deps.platform === 'darwin') await deps.keychain.remove(keychainService(tmpDir)).catch(() => {});
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

function openWithSystem(url: string): Promise<void> {
  const command = process.platform === 'darwin' ? 'open' : 'xdg-open';
  return new Promise((resolve, reject) => {
    execFile(command, [url], { timeout: 10_000 }, (error) => (error ? reject(error) : resolve()));
  });
}

export const defaultRenewDeps: RenewDeps = {
  ...defaultLoginStoreDeps,
  spawnLogin(args, env) {
    // stdin stays open: claude waits for the callback (or a pasted code) on it
    const child = crossSpawn('claude', args, { stdio: ['pipe', 'ignore', 'ignore'], env });
    const exited = new Promise<number | null>((resolve) => {
      child.on('error', () => resolve(-1));
      child.on('exit', (code) => resolve(code));
    });
    return { exited, kill: () => { try { child.kill('SIGTERM'); } catch { /* gone */ } } };
  },
  fetch: (...args) => fetch(...args),
  openUrl: openWithSystem,
  sleep: (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); }),
  currentToken: (account) => readOAuthAccessToken(account),
};

// ─── State and messages ─────────────────────────────────────────────────────

export type RenewalState = {
  accounts: Record<string, {
    lastNotifiedAt?: number;
    lastOpenedAt?: number;
    lastResult?: RenewResult;
    lastFinishedAt?: number;
    deadlineAfter?: number | null;
  }>;
};

export function renewalStatePath(): string {
  return join(accountsRootDir(), 'login-renewal.json');
}

export async function readRenewalState(): Promise<RenewalState> {
  try {
    const parsed = JSON.parse(await readFile(renewalStatePath(), 'utf8'));
    return { accounts: parsed?.accounts && typeof parsed.accounts === 'object' ? parsed.accounts : {} };
  } catch {
    return { accounts: {} };
  }
}

export async function updateRenewalState(accountId: string, patch: RenewalState['accounts'][string]): Promise<void> {
  const file = renewalStatePath();
  await mkdir(accountsRootDir(), { recursive: true });
  await withFileLock(`${file}.lock`, async () => {
    const state = await readRenewalState();
    state.accounts[accountId] = { ...state.accounts[accountId], ...patch };
    await writeFile(`${file}.tmp`, JSON.stringify(state, null, 2));
    await rename(`${file}.tmp`, file);
  });
}

export function orgLabel(identity: Identity | null | undefined): string {
  return identity?.orgName || identity?.orgUuid || 'the organization this account uses';
}

export function outcomeMessage(accountId: string, outcome: RenewOutcome): { title: string; body: string } {
  switch (outcome.result) {
    case 'renewed':
      return {
        title: `Claude login renewed: ${accountId}`,
        body: outcome.deadlineAfter ? `Now ends ${formatDeadline(outcome.deadlineAfter)}.` : 'The new login is in place.',
      };
    case 'org_mismatch':
      return {
        title: `Claude login not renewed: ${accountId}`,
        body: `It was approved for ${orgLabel(outcome.approved)}, not ${orgLabel(outcome.expected)}. That login was discarded; the current one stays. Retry with: happy accounts renew ${accountId}`,
      };
    case 'timeout':
      return { title: `Claude login renewal waiting: ${accountId}`, body: `Not approved in time. Retry with: happy accounts renew ${accountId}` };
    case 'no_login':
      return { title: `No Claude login: ${accountId}`, body: `Log in with: happy accounts login ${accountId}` };
    default:
      return { title: `Claude login renewal failed: ${accountId}`, body: `${outcome.error ?? outcome.result}. Retry with: happy accounts renew ${accountId}` };
  }
}
