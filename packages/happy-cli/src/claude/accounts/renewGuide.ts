/**
 * The guide page of a login renewal.
 *
 * The Claude login page cannot be framed (X-Frame-Options: SAMEORIGIN, and its
 * Cloudflare challenge refuses frames), so the renewal opens a local page
 * first: which account is being renewed and, in large type, which organization
 * to pick on the login page. Its button starts `claude auth login` and opens
 * the login page in a popup window beside it (a top-level window, so the
 * challenge works), and the page turns into the result once claude returns:
 * renewed, or approved for another organization with a button to try again.
 * Several accounts due at once go one after another, the page naming the next
 * one.
 *
 * Nothing runs before the button is pressed, and the page keeps waiting for it
 * for GUIDE_OPEN_MS. The daemon opens the page on its own, often while nobody
 * is at the screen; a login started right then would have timed out, and its
 * page closed, long before anyone came back. The press opens the popup blank
 * (a popup blocker lets through only a window the press opens itself), and the
 * page sends it to the login page once claude hands that over. When the page
 * server is gone (its time ran out, the daemon restarted), the page says so
 * and names the command to run instead.
 *
 * The page is served on 127.0.0.1 under a random path, and answers only
 * requests addressed to that host and port. Its status and start calls carry
 * a custom header, which a page of another origin cannot send without a
 * preflight this server never grants.
 */

import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { logger } from '@/ui/logger';
import { loginDeadline, readAccountLogin } from './loginStore';
import {
  defaultRenewDeps,
  outcomeMessage,
  renewAccountLogin,
  resolveExpectedIdentity,
  BACKGROUND_LOGIN_TIMEOUT_MS,
  type Identity,
  type RenewDeps,
  type RenewOutcome,
} from './loginRenewal';
import type { ClaudeAccount } from './types';

/** How long the page waits for its button, from when it opened: a working day */
export const GUIDE_OPEN_MS = 12 * 3600_000;
const SEEN_WAIT_MS = 10_000;
const GUIDE_HEADER = 'x-happy-guide';

export type GuideStatus = {
  accountId: string;
  label: string | null;
  orgName: string | null;
  email: string | null;
  deadlineBefore: number | null;
  upNext: string[];
  /** Logins started so far */
  attempt: number;
  /**
   * idle: waiting for the button; starting: claude is preparing the login page;
   * ready: the login page waits for the approval; done: the result is shown;
   * closed: the page stopped waiting and its server is going away
   */
  phase: 'idle' | 'starting' | 'ready' | 'done' | 'closed';
  loginUrl: string | null;
  outcome: null | {
    result: RenewOutcome['result'];
    title: string;
    body: string;
    approvedOrg: string | null;
    deadlineAfter: number | null;
    /** Detail of a failure other than another organization or no approval in time */
    error: string | null;
  };
  retryable: boolean;
  /** Until when the page waits for its button */
  openUntil: number;
};

export type GuideServer = {
  url: string;
  status(): GuideStatus;
  setLoginUrl(loginUrl: string): void;
  setOutcome(outcome: RenewOutcome, retryable: boolean): void;
  /**
   * Resolves true once the page's button starts a login (the first one, or
   * "Try again" after a result that allows it), false once `ms` pass (via `sleep`)
   */
  waitStart(ms: number, sleep: (ms: number) => Promise<void>): Promise<boolean>;
  /** Resolves once the page has fetched the current outcome, or after `ms` */
  waitSeen(ms: number, sleep: (ms: number) => Promise<void>): Promise<void>;
  close(): Promise<void>;
};

export async function startGuideServer(init: {
  accountId: string;
  label?: string | null;
  expected: Identity | null;
  deadlineBefore: number | null;
  upNext?: string[];
  openUntil: number;
}): Promise<GuideServer> {
  const token = randomBytes(16).toString('hex');
  const nonce = randomBytes(16).toString('base64');
  const status: GuideStatus = {
    accountId: init.accountId,
    label: init.label ?? null,
    orgName: init.expected?.orgName ?? init.expected?.orgUuid ?? null,
    email: init.expected?.email ?? null,
    deadlineBefore: init.deadlineBefore,
    upNext: init.upNext ?? [],
    attempt: 0,
    phase: 'idle',
    loginUrl: null,
    outcome: null,
    retryable: false,
    openUntil: init.openUntil,
  };
  let startWaiter: ((start: boolean) => void) | null = null;
  let seenWaiter: (() => void) | null = null;
  let outcomeVersion = 0;
  let seenVersion = 0;

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const port = (server.address() as AddressInfo).port;
    const send = (code: number, type: string, body: string, extra: Record<string, string> = {}) => {
      res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', ...extra });
      res.end(body);
    };
    if (req.headers.host !== `127.0.0.1:${port}`) return send(421, 'text/plain', 'wrong host');
    const path = (req.url ?? '').split('?')[0];
    const base = `/${token}/`;
    if (!path.startsWith(base)) return send(404, 'text/plain', 'not found');
    const route = path.slice(base.length);
    if (req.method === 'GET' && route === '') {
      return send(200, 'text/html; charset=utf-8', guidePage(nonce), {
        'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
        'X-Frame-Options': 'DENY',
      });
    }
    if (req.headers[GUIDE_HEADER] !== '1') return send(403, 'text/plain', 'forbidden');
    if (req.method === 'GET' && route === 'status') {
      if (status.phase === 'done') {
        seenVersion = outcomeVersion;
        seenWaiter?.();
      }
      return send(200, 'application/json', JSON.stringify(status));
    }
    if (req.method === 'POST' && route === 'start') {
      // Only while waiting for the button: not during a login, nor after the result that ends it
      if (!startWaiter) return send(409, 'application/json', '{"ok":false}');
      startWaiter(true);
      return send(200, 'application/json', '{"ok":true}');
    }
    return send(404, 'text/plain', 'not found');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;

  const setStarting = () => {
    status.phase = 'starting';
    status.loginUrl = null;
    status.outcome = null;
    status.retryable = false;
  };

  return {
    url: `http://127.0.0.1:${port}/${token}/`,
    status: () => status,
    setLoginUrl(loginUrl) {
      status.phase = 'ready';
      status.loginUrl = loginUrl;
    },
    setOutcome(outcome, retryable) {
      const message = outcomeMessage(status.accountId, outcome);
      status.phase = 'done';
      status.loginUrl = null;
      status.retryable = retryable;
      status.outcome = {
        result: outcome.result,
        title: message.title,
        body: message.body,
        approvedOrg: outcome.approved?.orgName ?? outcome.approved?.orgUuid ?? null,
        deadlineAfter: outcome.deadlineAfter ?? null,
        error: outcome.error ?? null,
      };
      outcomeVersion++;
    },
    waitStart(ms, sleep) {
      return new Promise<boolean>((resolve) => {
        let settled = false;
        const settle = (start: boolean) => {
          if (settled) return;
          settled = true;
          startWaiter = null;
          if (start) {
            status.attempt++;
            setStarting();
          } else {
            status.phase = 'closed';
            status.loginUrl = null;
            status.retryable = false;
          }
          resolve(start);
        };
        startWaiter = settle;
        void sleep(ms).then(() => settle(false));
      });
    },
    waitSeen(ms, sleep) {
      if (seenVersion === outcomeVersion) return Promise.resolve();
      return new Promise<void>((resolve) => {
        seenWaiter = () => { seenWaiter = null; resolve(); };
        void sleep(ms).then(() => { seenWaiter = null; resolve(); });
      });
    },
    close() {
      startWaiter?.(false);
      return new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

/**
 * Renew an account through the guide page: open the page, run a login each
 * time its button asks for one (the first, then "Try again"), and close the
 * page once it has shown a result that ends the renewal, or once it has waited
 * `openMs` for the button.
 */
export async function renewWithGuide(
  account: ClaudeAccount,
  {
    upNext = [],
    openPage = openInBrowser,
    onGuideUrl,
    timeoutMs = BACKGROUND_LOGIN_TIMEOUT_MS,
    openMs = GUIDE_OPEN_MS,
  }: {
    upNext?: string[];
    openPage?: (url: string) => Promise<void>;
    onGuideUrl?: (url: string) => void;
    timeoutMs?: number;
    openMs?: number;
  } = {},
  deps: RenewDeps = defaultRenewDeps,
): Promise<RenewOutcome> {
  const live = await readAccountLogin(account, deps);
  if (!live) return { result: 'no_login', expected: null, deadlineBefore: null };
  const expected = await resolveExpectedIdentity(account, deps);
  const deadlineBefore = loginDeadline(live.raw);
  const openUntil = Date.now() + openMs;
  const guide = await startGuideServer({ accountId: account.id, label: account.label, expected, deadlineBefore, upNext, openUntil });
  onGuideUrl?.(guide.url);
  await openPage(guide.url).catch((e) => logger.debug('[renewGuide] could not open the guide page', e));
  // What the renewal ends with if the button is never pressed: nothing approved in time
  let outcome: RenewOutcome = { result: 'timeout', expected, deadlineBefore };
  try {
    while (await guide.waitStart(Math.max(0, openUntil - Date.now()), deps.sleep)) {
      outcome = await renewAccountLogin(account, { expected, timeoutMs, present: (loginUrl) => guide.setLoginUrl(loginUrl) }, deps);
      const retryable = outcome.result !== 'renewed' && outcome.result !== 'no_login';
      guide.setOutcome(outcome, retryable);
      if (!retryable) {
        await guide.waitSeen(SEEN_WAIT_MS, deps.sleep);
        break;
      }
    }
    return outcome;
  } finally {
    await guide.close();
  }
}

export function openInBrowser(url: string): Promise<void> {
  const command = process.platform === 'darwin' ? 'open' : 'xdg-open';
  return new Promise((resolve, reject) => {
    execFile(command, [url], { timeout: 10_000 }, (error) => (error ? reject(error) : resolve()));
  });
}

/** A desktop notification whose text shows on screen (macOS Notification Center, notify-send) */
export function desktopNotify(title: string, body: string): void {
  const done = (error: Error | null) => { if (error) logger.debug('[renewGuide] desktop notification failed', error); };
  if (process.platform === 'darwin') {
    // Title and body travel as argv: no AppleScript quoting
    execFile('osascript', ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', title, body], { timeout: 10_000 }, done);
  } else if (process.platform === 'linux') {
    execFile('notify-send', [title, body], { timeout: 10_000 }, done);
  }
}

/** The page; everything it shows comes from /status and is set as text, never as markup */
export function guidePage(nonce: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Claude login renewal</title>
<style>
  :root { color-scheme: light dark; --bg: #f6f5f1; --card: #fff; --fg: #1f1e1c; --muted: #6b6862; --line: #e4e1da;
          --accent: hsl(var(--hue) 62% 42%); --accent-soft: hsl(var(--hue) 70% 94%); --ok: #1f7a43; --bad: #b3261e; }
  @media (prefers-color-scheme: dark) { :root { --bg: #1b1a18; --card: #24231f; --fg: #ece9e2; --muted: #a29e95; --line: #3a3833; --accent-soft: hsl(var(--hue) 35% 22%); } }
  * { box-sizing: border-box; }
  body { margin: 0; font: 16px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: var(--bg); color: var(--fg); }
  main { max-width: 640px; margin: 48px auto; padding: 0 16px; }
  .card { background: var(--card); border: 1px solid var(--line); border-top: 6px solid var(--accent); border-radius: 12px; padding: 28px; }
  .eyebrow { color: var(--muted); font-size: 14px; margin: 0 0 4px; }
  h1 { font-size: 28px; margin: 0 0 20px; }
  .pick { background: var(--accent-soft); border-radius: 10px; padding: 18px 20px; margin: 0 0 20px; }
  .pick .label { color: var(--muted); font-size: 14px; }
  .pick .org { font-size: 34px; font-weight: 700; color: var(--accent); word-break: break-word; }
  dl { display: grid; grid-template-columns: max-content 1fr; gap: 6px 16px; margin: 0 0 24px; color: var(--muted); font-size: 14px; }
  dd { margin: 0; color: var(--fg); word-break: break-all; }
  button { font: inherit; font-weight: 600; border: 0; border-radius: 8px; padding: 12px 20px; background: var(--accent); color: #fff; cursor: pointer; }
  button[disabled] { opacity: .5; cursor: default; }
  .note { color: var(--muted); font-size: 14px; margin: 12px 0 0; }
  .result { border-radius: 10px; padding: 16px 20px; margin: 0 0 16px; }
  .result.ok { background: color-mix(in srgb, var(--ok) 14%, transparent); }
  .result.bad { background: color-mix(in srgb, var(--bad) 14%, transparent); }
  .result h2 { font-size: 20px; margin: 0 0 4px; }
  code { display: block; margin: 10px 0 0; padding: 8px 10px; border-radius: 6px; background: var(--card); font: 14px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; user-select: all; }
  .hidden { display: none; }
  a { color: var(--accent); }
</style>
</head>
<body>
<main>
  <div class="card">
    <p class="eyebrow" id="eyebrow"></p>
    <h1 id="title"></h1>
    <div class="pick"><div class="label" id="pick-label"></div><div class="org" id="org"></div></div>
    <dl>
      <dt id="email-label"></dt><dd id="email"></dd>
      <dt id="ends-label"></dt><dd id="ends"></dd>
      <dt id="next-label" class="hidden"></dt><dd id="next" class="hidden"></dd>
    </dl>
    <div id="result" class="result hidden"><h2 id="result-title"></h2><div id="result-body"></div><code id="command" class="hidden"></code></div>
    <button id="open" disabled></button>
    <button id="retry" class="hidden"></button>
    <p class="note" id="note"></p>
    <p class="note hidden" id="fallback"><span id="blocked"></span><a id="fallback-link" target="_blank" rel="noopener"></a></p>
    <p class="note hidden" id="until"></p>
  </div>
</main>
<script nonce="${nonce}">
(() => {
  const ko = (navigator.language || '').toLowerCase().startsWith('ko');
  const T = ko ? {
    eyebrow: 'Claude 로그인 연장', title: (id) => id + ' 계정', pick: '로그인 화면에서 이 조직을 고르세요',
    email: '메일', ends: '지금 로그인 마감', next: '다음 차례', open: 'Claude 로그인 열기', retry: '다시 시도',
    idle: '버튼을 누르면 옆에 로그인 창이 뜹니다. 캡차가 나오면 풀고, 위 조직을 고른 뒤 승인하세요.',
    starting: '로그인 화면을 준비하는 중입니다…',
    waiting: '로그인 창에서 승인하면 여기에 결과가 나옵니다. 창을 닫았으면 버튼을 다시 누르세요.',
    blocked: '팝업이 막혔습니다. 이 링크로 여세요: ',
    link: 'Claude 로그인 화면', closed: '이 창은 닫아도 됩니다.', unknownOrg: '알 수 없음 (고른 조직이 그대로 쓰입니다)',
    until: (d) => '이 페이지는 ' + d + ' 까지 기다립니다.',
    renewed: '연장됐습니다', newEnds: (d) => '새 마감: ' + d,
    mismatch: '다른 조직으로 승인됐습니다',
    mismatchBody: (got, want) => got + ' 로 승인돼서 그 로그인은 버리고 기존 로그인을 그대로 두었습니다. 다시 시도를 누르고 ' + want + ' 를 고르세요.',
    timeout: '시간 안에 승인되지 않았습니다', timeoutBody: '다시 시도를 누르면 로그인 창을 새로 엽니다. 기존 로그인은 그대로입니다.',
    failed: '연장하지 못했습니다', failedBody: '기존 로그인은 그대로입니다. 다시 시도할 수 있습니다.',
    gone: '안내 페이지가 닫혔습니다', goneBody: '기다리는 시간이 지났거나 happy daemon 이 다시 시작됐습니다. 기존 로그인은 그대로이고, 연장하려면 터미널에서 실행하세요.',
  } : {
    eyebrow: 'Claude login renewal', title: (id) => 'Account ' + id, pick: 'On the login page, pick this organization',
    email: 'Email', ends: 'Current login ends', next: 'Up next', open: 'Open the Claude login', retry: 'Try again',
    idle: 'The button opens the login in a window beside this one. Solve the check if one shows up, pick the organization above, then approve.',
    starting: 'Preparing the login page…',
    waiting: 'Approve in the login window; the result shows up here. If you closed the window, press the button again.',
    blocked: 'The popup was blocked. Open it here: ',
    link: 'Claude login page', closed: 'You can close this tab.', unknownOrg: 'unknown (whichever you pick is kept)',
    until: (d) => 'This page waits until ' + d + '.',
    renewed: 'Renewed', newEnds: (d) => 'Now ends ' + d,
    mismatch: 'Approved for another organization',
    mismatchBody: (got, want) => 'It was approved for ' + got + ', so that login was discarded and the current one stays. Press Try again and pick ' + want + '.',
    timeout: 'Not approved in time', timeoutBody: 'Try again opens a new login window. The current login stays.',
    failed: 'Could not renew', failedBody: 'The current login stays. You can try again.',
    gone: 'This guide page has closed', goneBody: 'Its wait ran out or the happy daemon restarted. The current login stays; to renew, run in a terminal:',
  };
  const $ = (id) => document.getElementById(id);
  const show = (id, on) => $(id).classList.toggle('hidden', !on);
  const fmt = (ms) => ms ? new Date(ms).toLocaleString(ko ? 'ko-KR' : undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '–';
  const call = (path, method) => fetch(path, { method: method || 'GET', headers: { 'X-Happy-Guide': '1' }, cache: 'no-store' });
  // popup: the login window this page opened; sent: whether it went to the current login page
  let last = null, popup = null, sent = false, stopped = false, timer = null, busy = false, again = false;
  $('eyebrow').textContent = T.eyebrow; $('pick-label').textContent = T.pick;
  $('email-label').textContent = T.email; $('ends-label').textContent = T.ends; $('next-label').textContent = T.next;
  $('open').textContent = T.open; $('retry').textContent = T.retry;
  function openPopup(url) {
    const w = 520, h = 760;
    const left = Math.max(0, (screen.availLeft || 0) + screen.availWidth - w - 24);
    const top = (screen.availTop || 0) + 40;
    return window.open(url, 'claude-login', 'popup=yes,width=' + w + ',height=' + h + ',left=' + left + ',top=' + top);
  }
  function offerLink(url) {
    show('fallback', true);
    $('blocked').textContent = T.blocked;
    $('fallback-link').href = url; $('fallback-link').textContent = T.link;
  }
  function gone() {
    stopped = true;
    clearTimeout(timer);
    // A window opened blank for a login that is not coming
    if (popup && !sent) { try { popup.close(); } catch { /* already gone */ } }
    show('open', false); show('retry', false); show('fallback', false); show('until', false);
    $('result').className = 'result bad';
    $('result-title').textContent = T.gone;
    $('result-body').textContent = T.goneBody;
    $('command').textContent = 'happy accounts renew ' + (last ? last.accountId : '<id>');
    show('command', true);
    $('note').textContent = '';
  }
  function render(s) {
    last = s;
    let hue = 0; for (const c of s.accountId) hue = (hue * 31 + c.charCodeAt(0)) % 360;
    document.documentElement.style.setProperty('--hue', String(hue));
    document.title = s.accountId + ' → ' + (s.orgName || '?');
    $('title').textContent = T.title(s.accountId) + (s.label ? ' (' + s.label + ')' : '');
    $('org').textContent = s.orgName || T.unknownOrg;
    $('email').textContent = s.email || '–';
    $('ends').textContent = fmt(s.deadlineBefore);
    const hasNext = s.upNext && s.upNext.length > 0;
    show('next-label', hasNext); show('next', hasNext);
    $('next').textContent = hasNext ? s.upNext.join(', ') : '';
    if (s.phase === 'closed') return gone();
    show('open', s.phase !== 'done');
    $('open').disabled = s.phase === 'starting';
    show('retry', s.phase === 'done' && s.retryable);
    $('retry').disabled = false;
    show('result', s.phase === 'done');
    show('command', false);
    if (s.phase !== 'ready') { show('fallback', false); sent = false; }
    if (s.phase === 'idle') $('note').textContent = T.idle;
    if (s.phase === 'starting') $('note').textContent = T.starting;
    if (s.phase === 'ready') {
      // The press opened the window blank: send it to the login page now that claude handed it over
      if (!sent && popup && !popup.closed) { try { popup.location.replace(s.loginUrl); sent = true; } catch { /* the window went elsewhere */ } }
      if (!sent) offerLink(s.loginUrl);
      $('note').textContent = sent ? T.waiting : T.idle;
    }
    if (s.phase === 'done' && s.outcome) {
      const ok = s.outcome.result === 'renewed';
      $('result').className = 'result ' + (ok ? 'ok' : 'bad');
      const r = s.outcome.result;
      $('result-title').textContent = ok ? T.renewed : r === 'org_mismatch' ? T.mismatch : r === 'timeout' ? T.timeout : T.failed;
      $('result-body').textContent = ok ? T.newEnds(fmt(s.outcome.deadlineAfter))
        : r === 'org_mismatch' ? T.mismatchBody(s.outcome.approvedOrg || '?', s.orgName || '?')
        : r === 'timeout' ? T.timeoutBody
        : T.failedBody + (s.outcome.error ? ' (' + s.outcome.error + ')' : '');
      $('note').textContent = s.retryable ? '' : T.closed;
    }
    const waiting = s.phase === 'idle' || (s.phase === 'done' && s.retryable);
    show('until', waiting);
    $('until').textContent = waiting ? T.until(fmt(s.openUntil)) : '';
  }
  async function tick() {
    if (busy) { again = true; return; }
    busy = true;
    clearTimeout(timer);
    try {
      const r = await call('status');
      if (!r.ok) throw new Error('status ' + r.status);
      render(await r.json());
    } catch {
      // After a result that ends the renewal the server closes on purpose; otherwise it is gone
      if (last && last.phase === 'done' && !last.retryable) stopped = true;
      else gone();
    }
    busy = false;
    if (last && last.phase === 'done' && !last.retryable) stopped = true;
    if (stopped) return;
    const soon = again;
    again = false;
    timer = setTimeout(tick, soon ? 0 : 1000);
  }
  async function start() {
    // Open the window on the press itself: a popup blocker lets only that through
    popup = openPopup('');
    sent = false;
    try { popup.document.title = T.starting; popup.document.body.textContent = T.starting; } catch { /* blocked, or a window left on another site */ }
    $('open').disabled = true; $('retry').disabled = true;
    try {
      // 409 means the page moved on meanwhile; the status read next shows where
      await call('start', 'POST');
    } catch {
      return gone();
    }
    tick();
  }
  $('open').addEventListener('click', () => {
    if (!last) return;
    if (last.phase === 'ready' && last.loginUrl) {
      // A login waits for its approval: open (or bring back) its window
      popup = openPopup(last.loginUrl);
      sent = !!popup;
      if (sent) show('fallback', false); else offerLink(last.loginUrl);
      return render(last);
    }
    if (last.phase === 'idle') start();
  });
  $('retry').addEventListener('click', () => { if (last && last.phase === 'done' && last.retryable) start(); });
  // Back on a tab left for hours: show where things stand at once
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && !stopped) tick(); });
  tick();
})();
</script>
</body>
</html>`;
}
