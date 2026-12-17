/**
 * Refreshing the expired OAuth token of an account nobody runs, the way claude
 * does it: against a fake keychain, a stubbed token endpoint and real lock
 * directories in a temp config dir. "claude" below is the test acting as a
 * claude process: holding its locks, saving its own refresh. No real login or
 * keychain item is touched.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keychainService, type LoginStoreDeps } from './loginStore';
import { OAUTH_CLIENT_ID, mergeRefreshed, readOAuthAccessToken } from './tokenRefresh';
import type { ClaudeAccount } from './types';

const HOUR = 3600_000;
const DAY = 24 * HOUR;

let root: string;
let dir: string;
let account: ClaudeAccount;

function login(name: string, { expiresAt = Date.now() - HOUR, deadline = Date.now() + 10 * DAY, oauth = {} }: {
  expiresAt?: number;
  deadline?: number;
  oauth?: Record<string, unknown>;
} = {}) {
  return {
    claudeAiOauth: {
      accessToken: `at-${name}`,
      refreshToken: `rt-${name}`,
      expiresAt,
      refreshTokenExpiresAt: deadline,
      scopes: ['user:inference', 'user:profile'],
      subscriptionType: 'team',
      ...oauth,
    },
    mcpOAuth: { 'server|1': { accessToken: 'mcp-token' } },
  };
}

/** A keychain holding claude's items; `failWrites` lists the write calls (1-based) that fail */
function fakeKeychain(failWrites: number[] = []) {
  const items = new Map<string, string>();
  let writes = 0;
  const deps: LoginStoreDeps = {
    platform: 'darwin',
    keychain: {
      read: async (service) => items.get(service) ?? null,
      write: async (service, value) => {
        writes++;
        if (failWrites.includes(writes)) throw new Error('security add-generic-password failed (exit 1)');
        items.set(service, value);
      },
      remove: async (service) => { items.delete(service); },
    },
  };
  const service = keychainService(dir);
  return {
    deps,
    writes: () => writes,
    stored: () => JSON.parse(items.get(service)!),
    store: (raw: unknown) => items.set(service, JSON.stringify(raw)),
  };
}

type TokenCall = { url: string; body: Record<string, unknown> };

/** The token endpoint: answers with fresh tokens, after `beforeAnswer` runs */
function stubTokenEndpoint(beforeAnswer: () => void = () => {}): TokenCall[] {
  const calls: TokenCall[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)) });
    beforeAnswer();
    return new Response(JSON.stringify({
      access_token: 'at-new',
      refresh_token: 'rt-new',
      expires_in: 8 * 3600,
      refresh_token_expires_in: 30 * 86400,
      scope: 'user:inference user:profile',
    }), { status: 200 });
  }));
  return calls;
}

/** Lock directories claude and happy leave behind, which must be none */
function leftoverLocks(): string[] {
  return [join(dir, '.oauth_refresh.lock'), `${dir}.lock`, join(dir, '.storage-write.lock'), join(dir, '.credentials.json.happy-refresh.lock')]
    .filter((path) => existsSync(path));
}

/** claude holding a lock and keeping it fresh until the returned release */
function claudeHolds(lockDir: string): () => void {
  mkdirSync(lockDir);
  const timer = setInterval(() => utimesSync(lockDir, new Date(), new Date()), 100);
  return () => {
    clearInterval(timer);
    rmdirSync(lockDir);
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'happy-token-refresh-'));
  dir = join(root, 'team3');
  mkdirSync(dir);
  account = { id: 'team3', configDir: dir, enabled: false, cooldownUntil: null, cooldownSetAt: null };
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});

describe('a keychain login', () => {
  it('keeps a token that still lives, asking nothing', async () => {
    const keychain = fakeKeychain();
    keychain.store(login('old', { expiresAt: Date.now() + HOUR }));
    const calls = stubTokenEndpoint();
    expect(await readOAuthAccessToken(account, keychain.deps)).toBe('at-old');
    expect(calls).toEqual([]);
    expect(keychain.writes()).toBe(0);
  });

  it('gets an expired token refreshed the way claude refreshes, and saved back into the item', async () => {
    const deadline = Date.now() + 10 * DAY;
    const keychain = fakeKeychain();
    keychain.store(login('old', { deadline }));
    const calls = stubTokenEndpoint();
    expect(await readOAuthAccessToken(account, keychain.deps)).toBe('at-new');
    expect(calls).toEqual([{
      url: 'https://platform.claude.com/v1/oauth/token',
      body: { grant_type: 'refresh_token', refresh_token: 'rt-old', client_id: OAUTH_CLIENT_ID, scope: 'user:inference user:profile' },
    }]);
    const stored = keychain.stored();
    expect(stored.claudeAiOauth).toMatchObject({ accessToken: 'at-new', refreshToken: 'rt-new', subscriptionType: 'team' });
    expect(stored.claudeAiOauth.expiresAt).toBeGreaterThan(Date.now() + 7 * HOUR);
    // A refresh never extends the login: the later end the answer names is not taken
    expect(stored.claudeAiOauth.refreshTokenExpiresAt).toBe(deadline);
    expect(stored.mcpOAuth).toEqual({ 'server|1': { accessToken: 'mcp-token' } });
    // The proof that the keychain takes a write, then the save
    expect(keychain.writes()).toBe(2);
    expect(leftoverLocks()).toEqual([]);
  });

  it('sends the client id the login was made with', async () => {
    const keychain = fakeKeychain();
    keychain.store(login('old', { oauth: { clientId: 'other-client' } }));
    const calls = stubTokenEndpoint();
    await readOAuthAccessToken(account, keychain.deps);
    expect(calls[0].body.client_id).toBe('other-client');
  });

  it('takes the token claude saved while it held the refresh lock, sending nothing', async () => {
    const keychain = fakeKeychain();
    keychain.store(login('old'));
    const calls = stubTokenEndpoint();
    const release = claudeHolds(join(dir, '.oauth_refresh.lock'));
    setTimeout(() => {
      keychain.store(login('claude', { expiresAt: Date.now() + 8 * HOUR }));
      release();
    }, 150);
    expect(await readOAuthAccessToken(account, keychain.deps)).toBe('at-claude');
    expect(calls).toEqual([]);
  });

  it('gives up while claude keeps either refresh lock, sending nothing and leaving no lock of its own', async () => {
    for (const lockDir of [join(dir, '.oauth_refresh.lock'), `${dir}.lock`]) {
      const keychain = fakeKeychain();
      keychain.store(login('old'));
      const calls = stubTokenEndpoint();
      const release = claudeHolds(lockDir);
      try {
        expect(await readOAuthAccessToken(account, keychain.deps)).toBeNull();
      } finally {
        release();
      }
      expect(calls).toEqual([]);
      expect(keychain.stored().claudeAiOauth.accessToken).toBe('at-old');
      expect(leftoverLocks()).toEqual([]);
    }
  });

  it('takes over a refresh lock its holder left stale', async () => {
    const keychain = fakeKeychain();
    keychain.store(login('old'));
    stubTokenEndpoint();
    const lockDir = join(dir, '.oauth_refresh.lock');
    mkdirSync(lockDir);
    const twoMinutesAgo = new Date(Date.now() - 2 * 60_000);
    utimesSync(lockDir, twoMinutesAgo, twoMinutesAgo);
    expect(await readOAuthAccessToken(account, keychain.deps)).toBe('at-new');
    expect(leftoverLocks()).toEqual([]);
  });

  it('sends nothing when the keychain does not take a write', async () => {
    const keychain = fakeKeychain([1]);
    keychain.store(login('old'));
    const calls = stubTokenEndpoint();
    expect(await readOAuthAccessToken(account, keychain.deps)).toBeNull();
    expect(calls).toEqual([]);
    expect(keychain.stored().claudeAiOauth.refreshToken).toBe('rt-old');
  });

  it('tries the save again when a write fails after the request', async () => {
    const keychain = fakeKeychain([2]);
    keychain.store(login('old'));
    stubTokenEndpoint();
    expect(await readOAuthAccessToken(account, keychain.deps)).toBe('at-new');
    expect(keychain.stored().claudeAiOauth.refreshToken).toBe('rt-new');
  });

  it('leaves alone a login replaced during the request (a renewal)', async () => {
    const keychain = fakeKeychain();
    keychain.store(login('old'));
    stubTokenEndpoint(() => keychain.store(login('renewed', { expiresAt: Date.now() + 8 * HOUR })));
    expect(await readOAuthAccessToken(account, keychain.deps)).toBe('at-renewed');
    expect(keychain.stored().claudeAiOauth.refreshToken).toBe('rt-renewed');
  });

  it('answers nothing for an expired login without a refresh token', async () => {
    const keychain = fakeKeychain();
    keychain.store(login('old', { oauth: { refreshToken: undefined } }));
    const calls = stubTokenEndpoint();
    expect(await readOAuthAccessToken(account, keychain.deps)).toBeNull();
    expect(calls).toEqual([]);
  });
});

describe('a file login', () => {
  it('gets refreshed under the locks happy and claude take, and stays private', async () => {
    const path = join(dir, '.credentials.json');
    writeFileSync(path, JSON.stringify(login('old')), { mode: 0o600 });
    const calls = stubTokenEndpoint();
    const deps: LoginStoreDeps = { platform: 'linux', keychain: { read: async () => null, write: async () => {}, remove: async () => {} } };
    expect(await readOAuthAccessToken(account, deps)).toBe('at-new');
    expect(calls).toHaveLength(1);
    const stored = JSON.parse(readFileSync(path, 'utf8'));
    expect(stored.claudeAiOauth).toMatchObject({ accessToken: 'at-new', refreshToken: 'rt-new' });
    expect(stored.mcpOAuth).toEqual({ 'server|1': { accessToken: 'mcp-token' } });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(leftoverLocks()).toEqual([]);
  });
});

describe('mergeRefreshed', () => {
  const refreshed = { accessToken: 'at-new', refreshToken: 'rt-new', expiresAt: 2_000, refreshTokenExpiresAt: null, scopes: null };

  it('moves the end of the login earlier, never later', () => {
    const raw = login('old', { deadline: 5_000 });
    expect(mergeRefreshed(raw, { ...refreshed, refreshTokenExpiresAt: 9_000 }).claudeAiOauth.refreshTokenExpiresAt).toBe(5_000);
    expect(mergeRefreshed(raw, { ...refreshed, refreshTokenExpiresAt: 4_000 }).claudeAiOauth.refreshTokenExpiresAt).toBe(4_000);
    expect(mergeRefreshed(raw, refreshed).claudeAiOauth.refreshTokenExpiresAt).toBe(5_000);
  });

  it('adds no end to a login that had none, keeps the refresh token the answer left out, and the scopes it did not name', () => {
    const raw = login('old', { oauth: { refreshTokenExpiresAt: undefined } });
    const merged = mergeRefreshed(raw, { ...refreshed, refreshToken: null });
    expect(JSON.parse(JSON.stringify(merged)).claudeAiOauth).not.toHaveProperty('refreshTokenExpiresAt');
    expect(merged.claudeAiOauth.refreshToken).toBe('rt-old');
    expect(merged.claudeAiOauth.scopes).toEqual(['user:inference', 'user:profile']);
    expect(mergeRefreshed(raw, { ...refreshed, scopes: ['user:inference'] }).claudeAiOauth.scopes).toEqual(['user:inference']);
  });
});
