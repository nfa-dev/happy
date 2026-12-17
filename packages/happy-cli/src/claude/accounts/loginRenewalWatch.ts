/**
 * The daemon's watch over Claude login deadlines.
 *
 * Every 30 minutes the daemon reads each registered account's login deadline.
 * Inside the lead window it shows a desktop notification every 12 hours
 * (macOS Notification Center, notify-send: the text is on screen, unlike a
 * push to the phone app) and, on weekdays 09:00-19:00 local time, opens the
 * renewal guide page (renewGuide.ts) once a day, one account at a time, the
 * page naming the next one. The login page itself only opens when the user
 * presses the guide's button.
 *
 * Every registered account is watched, those left out of automatic switching
 * (enabled: false) included: they stay logged in for manual use. Removed
 * accounts are not in the registry and are never touched. Machines without a
 * desktop (pods, CLAUDE_CODE_OAUTH_TOKEN sessions) do not watch.
 */

import { logger } from '@/ui/logger';
import { readAccountRegistry } from './registry';
import { loginDeadline, readAccountLogin } from './loginStore';
import {
  NOTIFY_EVERY_MS,
  OPEN_EVERY_MS,
  formatDeadline,
  orgLabel,
  outcomeMessage,
  pickRenewalDue,
  readExpectedIdentity,
  readRenewalState,
  updateRenewalState,
  withinWorkHours,
  type RenewOutcome,
} from './loginRenewal';
import { desktopNotify, renewWithGuide } from './renewGuide';
import type { ClaudeAccount } from './types';

const CHECK_EVERY_MS = 30 * 60_000;
const FIRST_CHECK_MS = 2 * 60_000;

export type WatchDeps = {
  now(): number;
  notify(title: string, body: string): void;
  /** Run the guided renewal of one account; `upNext` are the others due */
  renew(account: ClaudeAccount, upNext: string[]): Promise<RenewOutcome>;
  readLogin(account: ClaudeAccount): Promise<{ raw: Record<string, any> } | null>;
};

/** Whether this machine should watch at all: a desktop session, not a pod or a token-scoped run */
export function renewalWatchSupported(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): boolean {
  if (env.CLAUDE_CODE_OAUTH_TOKEN || env.HAPPY_LOGIN_RENEWAL === '0') return false;
  if (platform === 'darwin') return true;
  return platform === 'linux' && !!(env.DISPLAY || env.WAYLAND_DISPLAY);
}

/**
 * One pass of the watch. Returns the renewal it started, if any (wrapped: an
 * async function returning the promise itself would have it awaited), so the
 * caller does not start a second one while it runs.
 */
export async function renewalTick(deps: WatchDeps, running: boolean): Promise<{ done: Promise<void> } | null> {
  const registry = await readAccountRegistry();
  const settings = registry.loginRenewal;
  if (!settings.enabled) return null;
  const now = deps.now();
  const entries: { account: ClaudeAccount; deadline: number | null }[] = [];
  for (const account of registry.accounts) {
    const login = await deps.readLogin(account).catch(() => null);
    entries.push({ account, deadline: loginDeadline(login?.raw) });
  }
  const due = pickRenewalDue(entries, now, settings.leadDays);
  if (due.length === 0) return null;
  const state = await readRenewalState();
  for (const { account, deadline } of due) {
    if (now - (state.accounts[account.id]?.lastNotifiedAt ?? 0) < NOTIFY_EVERY_MS) continue;
    const expected = readExpectedIdentity(account);
    deps.notify(
      deadline <= now ? `Claude login ended: ${account.id}` : `Claude login ends ${formatDeadline(deadline)}: ${account.id}`,
      `Pick ${orgLabel(expected)} when renewing. Run: happy accounts renew ${account.id}`,
    );
    await updateRenewalState(account.id, { lastNotifiedAt: now });
  }
  if (running || !settings.autoOpen || !withinWorkHours(new Date(now))) return null;
  const next = due.find(({ account }) => now - (state.accounts[account.id]?.lastOpenedAt ?? 0) >= OPEN_EVERY_MS);
  if (!next) return null;
  await updateRenewalState(next.account.id, { lastOpenedAt: now });
  const upNext = due.filter((d) => d.account.id !== next.account.id).map((d) => d.account.id);
  const done = deps.renew(next.account, upNext).then(async (outcome) => {
    await updateRenewalState(next.account.id, { lastResult: outcome.result, lastFinishedAt: deps.now(), deadlineAfter: outcome.deadlineAfter ?? null });
    const message = outcomeMessage(next.account.id, outcome);
    deps.notify(message.title, message.body);
    logger.debug(`[loginRenewal] '${next.account.id}': ${outcome.result}`);
  }, (e) => {
    logger.debug(`[loginRenewal] '${next.account.id}' renewal errored`, e);
  });
  return { done };
}

/** Start the daemon watch; returns a stop function */
export function startLoginRenewalWatch(): () => void {
  if (!renewalWatchSupported()) {
    logger.debug('[loginRenewal] no desktop on this machine — not watching Claude login deadlines');
    return () => {};
  }
  let running: Promise<void> | null = null;
  let checking = false;
  const deps: WatchDeps = {
    now: () => Date.now(),
    notify: desktopNotify,
    renew: (account, upNext) => renewWithGuide(account, { upNext }),
    readLogin: (account) => readAccountLogin(account),
  };
  const check = async () => {
    if (checking) return;
    checking = true;
    try {
      const started = await renewalTick(deps, running !== null);
      if (started) running = started.done.finally(() => { running = null; });
    } catch (e) {
      logger.debug('[loginRenewal] check failed', e);
    } finally {
      checking = false;
    }
  };
  const first = setTimeout(check, FIRST_CHECK_MS);
  const timer = setInterval(check, CHECK_EVERY_MS);
  first.unref?.();
  timer.unref?.();
  return () => { clearTimeout(first); clearInterval(timer); };
}
