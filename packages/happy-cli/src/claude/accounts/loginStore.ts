/**
 * Where an account's Claude login is stored, and how to read or replace it.
 *
 * claude keeps a login (the `claudeAiOauth` block plus siblings such as
 * `mcpOAuth`) in <configDir>/.credentials.json, or on macOS in a keychain item
 * named after the config dir (keychainService), the plain
 * "Claude Code-credentials" item for the machine default.
 *
 * Two parts of happy write through this module, both keeping the siblings:
 * login renewal (loginRenewal.ts) swaps in a login the user has just approved
 * for the same organization, and the token refresh (tokenRefresh.ts) saves
 * the tokens of an account nobody runs. Everything else only reads.
 */

import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withFileLock } from '@/utils/fileLock';
import { accountConfigDir, defaultClaudeConfigDir } from './registry';
import type { ClaudeAccount } from './types';

/** Keychain item of the machine-default login when no CLAUDE_CONFIG_DIR is set */
export const PLAIN_KEYCHAIN_SERVICE = 'Claude Code-credentials';

/**
 * Keychain service claude stores a non-default config dir's login under on
 * macOS. Derived from the config dir path, so moving an account dir orphans
 * the login unless the item is copied to the new path's service (migrate.ts).
 */
export function keychainService(configDir: string): string {
  const digest = createHash('sha256').update(configDir).digest('hex');
  return `Claude Code-credentials-${digest.slice(0, 8)}`;
}

/** Account attribute of claude's keychain items */
export const KEYCHAIN_ACCOUNT = process.env.USER ?? 'claude-code-user';

export type LoginLocation =
  | { kind: 'file'; path: string }
  | { kind: 'keychain'; service: string };

export type StoredLogin = { location: LoginLocation; raw: Record<string, any> };

export type KeychainOps = {
  read(service: string): Promise<string | null>;
  write(service: string, value: string): Promise<void>;
  remove(service: string): Promise<void>;
};

export type LoginStoreDeps = {
  platform: NodeJS.Platform;
  keychain: KeychainOps;
};

/** Quote a value for the `security -i` command line parser */
function securityQuote(value: string): string {
  return `"${value.replace(/(["\\])/g, '\\$1')}"`;
}

/**
 * `security -i` reads one command line of at most 4096 bytes and runs a longer
 * one cut short: the cut-off add-generic-password stores a truncated login
 * and the rest fails as an "unknown command" (2026-12-15, a 2 KB login with
 * mcpOAuth entries became 2010 bytes of broken JSON). Stay well below it.
 */
export const SECURITY_STDIN_LINE_LIMIT = 4000;

/**
 * How to run `security add-generic-password` for a value: through `security -i`
 * on stdin when the command line fits, so the login never shows up in a
 * process list (what claude does too), otherwise as arguments.
 */
export function keychainWriteCommand(service: string, value: string, account = KEYCHAIN_ACCOUNT):
  { mode: 'stdin'; input: string } | { mode: 'argv'; args: string[] } {
  const hex = Buffer.from(value, 'utf8').toString('hex');
  const line = `add-generic-password -U -a ${securityQuote(account)} -s ${securityQuote(service)} -X ${hex}\n`;
  if (Buffer.byteLength(line) <= SECURITY_STDIN_LINE_LIMIT) return { mode: 'stdin', input: line };
  return { mode: 'argv', args: ['add-generic-password', '-U', '-a', account, '-s', service, '-X', hex] };
}

/** `security find-generic-password -w` prints a value with non-printable bytes as hex */
export function decodeKeychainValue(out: string): string {
  const trimmed = out.trim();
  if (trimmed.length > 0 && trimmed.length % 2 === 0 && /^[0-9a-f]+$/i.test(trimmed)) {
    const decoded = Buffer.from(trimmed, 'hex').toString('utf8');
    if (decoded.startsWith('{')) return decoded;
  }
  return trimmed;
}

/** The `security` CLI, the same tool claude uses for its keychain items */
export const securityKeychain: KeychainOps = {
  read(service) {
    return new Promise((resolve) => {
      execFile('security', ['find-generic-password', '-a', KEYCHAIN_ACCOUNT, '-w', '-s', service], { timeout: 5000 }, (error, stdout) => {
        resolve(error ? null : decodeKeychainValue(stdout));
      });
    });
  },
  write(service, value) {
    const command = keychainWriteCommand(service, value);
    return new Promise((resolve, reject) => {
      const child = spawn('security', command.mode === 'stdin' ? ['-i'] : command.args, { stdio: ['pipe', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.on('error', reject);
      child.on('exit', (code) => {
        if (code === 0 && !stderr.trim()) resolve();
        else reject(new Error(`security add-generic-password failed (exit ${code})`));
      });
      child.stdin.end(command.mode === 'stdin' ? command.input : undefined);
    });
  },
  remove(service) {
    return new Promise((resolve) => {
      execFile('security', ['delete-generic-password', '-a', KEYCHAIN_ACCOUNT, '-s', service], { timeout: 5000 }, () => resolve());
    });
  },
};

export const defaultLoginStoreDeps: LoginStoreDeps = { platform: process.platform, keychain: securityKeychain };

function parseLogin(text: string | null): Record<string, any> | null {
  if (!text) return null;
  try {
    const raw = JSON.parse(text);
    const token = raw?.claudeAiOauth?.accessToken;
    return typeof token === 'string' && token.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

/**
 * The login claude stored for a config dir: the file first, then on macOS the
 * dir's keychain item, then (only when `includePlain`, i.e. the machine
 * default) the plain item, so one login is never taken for another's. The
 * token for usage polling is read through it too (tokenRefresh.ts).
 */
export async function readLoginAt(
  configDir: string,
  { includePlain }: { includePlain: boolean },
  deps: LoginStoreDeps = defaultLoginStoreDeps,
): Promise<StoredLogin | null> {
  const path = join(configDir, '.credentials.json');
  if (existsSync(path)) {
    const raw = parseLogin(await readFile(path, 'utf8').catch(() => null));
    if (raw) return { location: { kind: 'file', path }, raw };
  }
  if (deps.platform !== 'darwin') return null;
  const services = [keychainService(configDir), ...(includePlain ? [PLAIN_KEYCHAIN_SERVICE] : [])];
  for (const service of services) {
    const raw = parseLogin(await deps.keychain.read(service));
    if (raw) return { location: { kind: 'keychain', service }, raw };
  }
  return null;
}

export function readAccountLogin(account: ClaudeAccount, deps: LoginStoreDeps = defaultLoginStoreDeps): Promise<StoredLogin | null> {
  const dir = accountConfigDir(account);
  return readLoginAt(dir ?? defaultClaudeConfigDir(), { includePlain: dir === null }, deps);
}

/** The login at a known location with its text as stored, or null when the location holds none */
export async function readLoginText(
  location: LoginLocation,
  deps: LoginStoreDeps = defaultLoginStoreDeps,
): Promise<{ text: string; raw: Record<string, any> } | null> {
  const text = location.kind === 'file'
    ? await readFile(location.path, 'utf8').catch(() => null)
    : await deps.keychain.read(location.service);
  const raw = parseLogin(text);
  return text !== null && raw ? { text, raw } : null;
}

/** Epoch ms the login's refresh token stops working (claude 2.1.3xx stores it), or null */
export function loginDeadline(raw: Record<string, any> | null | undefined): number | null {
  const value = raw?.claudeAiOauth?.refreshTokenExpiresAt;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** The stored login with its OAuth block replaced by the new one; siblings (mcpOAuth, …) stay */
export function mergeLogin(live: Record<string, any>, fresh: Record<string, any>): Record<string, any> {
  return { ...live, claudeAiOauth: { ...(live.claudeAiOauth ?? {}), ...fresh.claudeAiOauth } };
}

/**
 * Replace a stored login. The file goes through temp file + rename (0600)
 * under the same lock tokenRefresh's file refresh takes, so the two never
 * interleave.
 */
export async function writeLogin(location: LoginLocation, raw: Record<string, any>, deps: LoginStoreDeps = defaultLoginStoreDeps): Promise<void> {
  const text = JSON.stringify(raw, null, 2);
  if (location.kind === 'keychain') {
    const value = JSON.stringify(raw);
    await deps.keychain.write(location.service, value);
    // Read it back: a write that "succeeds" with a different value must not pass for one
    if ((await deps.keychain.read(location.service)) !== value) {
      throw new Error('the keychain item does not hold what was written');
    }
    return;
  }
  await withFileLock(location.path + '.happy-refresh.lock', async () => {
    const tmpFile = location.path + '.happy-renew.tmp';
    await writeFile(tmpFile, text, { mode: 0o600 });
    await rename(tmpFile, location.path);
  });
}
