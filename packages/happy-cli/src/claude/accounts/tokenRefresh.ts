/**
 * Keeping an account's OAuth access token usable while nobody runs it.
 *
 * claude refreshes the token only of the account it runs as, so the usage of
 * an account nobody runs (usageCache.ts polls it) stops being known once its
 * token expires: within hours on macOS, where every login lives in the
 * keychain, and that is the fate of an account left out of automatic
 * switching. Here an expired token is refreshed with the stored refresh token
 * and saved back where claude keeps the login (loginStore.ts), the way claude
 * (2.1.3xx) refreshes, so that happy and a claude process running as the
 * account at the same moment never both send one refresh token:
 *
 * 1. claude's OAuth refresh locks of the config dir (claudeLocks.ts), held to the end
 * 2. the login read again: a token someone refreshed meanwhile is used as is
 * 3. a keychain item proven writable, its current value written back and read
 *    back, before the refresh token leaves: a rotated refresh token that cannot
 *    be saved would end the login
 * 4. claude's token request, with the stored scopes and client id
 * 5. the answer merged as claude merges it (siblings such as mcpOAuth kept,
 *    refreshTokenExpiresAt never moved later), written under claude's
 *    credential store lock and read back
 *
 * A file login also takes the lock happy took around a file refresh before
 * keychain logins were refreshed, so a happy process started before an
 * upgrade is excluded as well.
 */

import { rename, writeFile } from 'node:fs/promises';
import { logger } from '@/ui/logger';
import { withFileLock } from '@/utils/fileLock';
import { accountConfigDir, defaultClaudeConfigDir } from './registry';
import { withClaudeRefreshLock, withClaudeStorageWriteLock } from './claudeLocks';
import {
  defaultLoginStoreDeps,
  readAccountLogin,
  readLoginText,
  writeLogin,
  type LoginLocation,
  type LoginStoreDeps,
  type StoredLogin,
} from './loginStore';
import type { ClaudeAccount } from './types';

/** The token endpoint claude (2.1.3xx) refreshes against */
const OAUTH_TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
/** Claude Code's public OAuth client id (PKCE flow — not a secret) */
export const OAUTH_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
/** Refresh this far before expiresAt so an in-flight usage fetch never races expiry */
const TOKEN_EXPIRY_MARGIN_MS = 60_000;
const FETCH_TIMEOUT_MS = 8_000;
const SAVE_ATTEMPTS = 3;

export type RefreshedTokens = {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number | null;
  refreshTokenExpiresAt: number | null;
  scopes: string[] | null;
};

/** The stored access token while it is usable, else null */
function usableToken(raw: Record<string, any>, now: number): string | null {
  const { accessToken, expiresAt } = raw.claudeAiOauth;
  return typeof expiresAt !== 'number' || expiresAt - TOKEN_EXPIRY_MARGIN_MS > now ? accessToken : null;
}

/**
 * A usable OAuth access token for an account: the stored one while it lives,
 * else a refreshed one. Null without a login or a refresh token, or when the
 * refresh cannot happen now (the caller's backoff paces the next try).
 */
export async function readOAuthAccessToken(account: ClaudeAccount, deps: LoginStoreDeps = defaultLoginStoreDeps): Promise<string | null> {
  const stored = await readAccountLogin(account, deps);
  if (!stored) {
    return null;
  }
  const token = usableToken(stored.raw, Date.now());
  if (token) {
    return token;
  }
  const claudeDir = accountConfigDir(account) ?? defaultClaudeConfigDir();
  const refresh = () => withClaudeRefreshLock(claudeDir, () => refreshLocked(account.id, claudeDir, stored, deps));
  try {
    return stored.location.kind === 'file'
      ? await withFileLock(stored.location.path + '.happy-refresh.lock', refresh)
      : await refresh();
  } catch (e) {
    logger.debug(`[tokenRefresh] '${account.id}' token not refreshed`, e);
    return null;
  }
}

async function refreshLocked(accountId: string, claudeDir: string, before: StoredLogin, deps: LoginStoreDeps): Promise<string | null> {
  const current = await readLoginText(before.location, deps);
  if (!current) {
    return null;
  }
  const oauth = current.raw.claudeAiOauth;
  if (oauth.accessToken !== before.raw.claudeAiOauth.accessToken) {
    // claude, or another happy process, refreshed it while this one waited for the locks
    return usableToken(current.raw, Date.now());
  }
  if (typeof oauth.refreshToken !== 'string' || oauth.refreshToken.length === 0) {
    logger.debug(`[tokenRefresh] '${accountId}' token expired and no refresh token is stored: log in again`);
    return null;
  }
  const location = before.location;
  if (location.kind === 'keychain') {
    await withClaudeStorageWriteLock(claudeDir, () => proveKeychainWrite(location.service, deps));
  }
  const refreshed = await requestRefresh(oauth);
  logger.debug(`[tokenRefresh] refreshed the expired OAuth token of '${accountId}'`);
  return await withClaudeStorageWriteLock(claudeDir, () => saveRefreshed(accountId, location, oauth.refreshToken, refreshed, deps));
}

/** The keychain takes a write now: its current value written back reads back unchanged */
async function proveKeychainWrite(service: string, deps: LoginStoreDeps): Promise<void> {
  const value = await deps.keychain.read(service);
  if (value === null) {
    throw new Error('the keychain item is gone');
  }
  await deps.keychain.write(service, value);
  if ((await deps.keychain.read(service)) !== value) {
    throw new Error('the keychain item does not hold what was written back');
  }
}

/** claude's token request: grant the stored refresh token, for the stored scopes and client id */
async function requestRefresh(oauth: Record<string, any>): Promise<RefreshedTokens> {
  const scopes: string[] = Array.isArray(oauth.scopes) ? oauth.scopes.filter((s: unknown) => typeof s === 'string') : [];
  const response = await fetch(OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'refresh_token',
      refresh_token: oauth.refreshToken,
      client_id: typeof oauth.clientId === 'string' && oauth.clientId.length > 0 ? oauth.clientId : OAUTH_CLIENT_ID,
      ...(scopes.length > 0 && { scope: scopes.join(' ') }),
    }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`token refresh failed: HTTP ${response.status}`);
  }
  const answer = await response.json() as Record<string, unknown>;
  if (typeof answer.access_token !== 'string' || answer.access_token.length === 0) {
    throw new Error('token refresh returned no access_token');
  }
  const now = Date.now();
  return {
    accessToken: answer.access_token,
    refreshToken: typeof answer.refresh_token === 'string' && answer.refresh_token.length > 0 ? answer.refresh_token : null,
    expiresAt: typeof answer.expires_in === 'number' ? now + answer.expires_in * 1000 : null,
    refreshTokenExpiresAt: typeof answer.refresh_token_expires_in === 'number' ? now + answer.refresh_token_expires_in * 1000 : null,
    scopes: typeof answer.scope === 'string' && answer.scope.trim().length > 0 ? answer.scope.trim().split(/\s+/) : null,
  };
}

/**
 * The refreshed tokens merged into a stored login the way claude merges them:
 * siblings and the rest of the OAuth block kept, and the login's end
 * (refreshTokenExpiresAt) never moved later, as a refresh does not extend it.
 */
export function mergeRefreshed(raw: Record<string, any>, refreshed: RefreshedTokens): Record<string, any> {
  const oauth = raw.claudeAiOauth;
  const deadline = typeof oauth.refreshTokenExpiresAt === 'number' && Number.isFinite(oauth.refreshTokenExpiresAt)
    ? oauth.refreshTokenExpiresAt
    : undefined;
  return {
    ...raw,
    claudeAiOauth: {
      ...oauth,
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken ?? oauth.refreshToken,
      expiresAt: refreshed.expiresAt ?? oauth.expiresAt,
      refreshTokenExpiresAt: deadline === undefined ? undefined : Math.min(deadline, refreshed.refreshTokenExpiresAt ?? deadline),
      ...(refreshed.scopes && { scopes: refreshed.scopes }),
    },
  };
}

/**
 * Save the refreshed tokens into the login as it is now. A login replaced
 * meanwhile (a renewal swapped in another one) is left alone. A failed write
 * is tried again, as the refresh token sent may be spent already.
 */
async function saveRefreshed(
  accountId: string,
  location: LoginLocation,
  postedRefreshToken: string,
  refreshed: RefreshedTokens,
  deps: LoginStoreDeps,
): Promise<string | null> {
  for (let attempt = 1; ; attempt++) {
    const latest = await readLoginText(location, deps);
    if (!latest || latest.raw.claudeAiOauth.refreshToken !== postedRefreshToken) {
      return latest ? usableToken(latest.raw, Date.now()) : null;
    }
    const merged = mergeRefreshed(latest.raw, refreshed);
    try {
      if (location.kind === 'keychain') {
        await writeLogin(location, merged, deps);
      } else {
        // The happy lock writeLogin takes for a file is already held around the whole refresh
        const tmpFile = location.path + '.happy-refresh.tmp';
        await writeFile(tmpFile, JSON.stringify(merged, null, 2), { mode: 0o600 });
        await rename(tmpFile, location.path);
      }
      return refreshed.accessToken;
    } catch (e) {
      if (attempt >= SAVE_ATTEMPTS) {
        logger.debug(`[tokenRefresh] '${accountId}' refreshed tokens could not be saved; if claude asks to log in again: happy accounts login ${accountId}`, e);
        throw e;
      }
    }
  }
}
