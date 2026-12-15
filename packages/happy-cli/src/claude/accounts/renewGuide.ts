/**
 * The guide page of a login renewal.
 *
 * The Claude login page cannot be framed (X-Frame-Options: SAMEORIGIN, and its
 * Cloudflare challenge refuses frames), so the renewal opens a local page
 * first: which account is being renewed and, in large type, which organization
 * to pick on the login page. A button opens the login page in a popup window
 * beside it (a top-level window, so the challenge works), and the page turns
 * into the result once claude returns: renewed, or approved for another
 * organization with a button to try again. Several accounts due at once go
 * one after another, the page naming the next one.
 *
 * The page is served on 127.0.0.1 under a random path, and answers only
 * requests addressed to that host and port. Its status and retry calls carry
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

/** How long a page showing a failed attempt waits for "Try again" */
export const RETRY_WAIT_MS = 15 * 60_000;
const SEEN_WAIT_MS = 10_000;
const GUIDE_HEADER = 'x-happy-guide';

export type GuideStatus = {
  accountId: string;
  label: string | null;
  orgName: string | null;
  email: string | null;
  deadlineBefore: number | null;
  upNext: string[];
  attempt: number;
  phase: 'starting' | 'ready' | 'done';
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
};

export type GuideServer = {
  url: string;
  status(): GuideStatus;
  setStarting(): void;
  setLoginUrl(loginUrl: string): void;
  setOutcome(outcome: RenewOutcome, retryable: boolean): void;
  /** Resolves true on "Try again", false once `ms` pass (via `sleep`) */
  waitRetry(ms: number, sleep: (ms: number) => Promise<void>): Promise<boolean>;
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
    attempt: 1,
    phase: 'starting',
    loginUrl: null,
    outcome: null,
    retryable: false,
  };
  let retryWaiter: ((again: boolean) => void) | null = null;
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
    if (req.method === 'POST' && route === 'retry') {
      if (!status.retryable || !retryWaiter) return send(409, 'application/json', '{"ok":false}');
      retryWaiter(true);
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
    setStarting,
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
    waitRetry(ms, sleep) {
      return new Promise<boolean>((resolve) => {
        let settled = false;
        const settle = (again: boolean) => {
          if (settled) return;
          settled = true;
          retryWaiter = null;
          if (again) {
            status.attempt++;
            setStarting();
          } else {
            status.retryable = false;
          }
          resolve(again);
        };
        retryWaiter = settle;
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
      retryWaiter?.(false);
      return new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

/**
 * Renew an account through the guide page: open the page, run the login as
 * many times as the user asks for ("Try again"), and close the page once it
 * has shown the result.
 */
export async function renewWithGuide(
  account: ClaudeAccount,
  {
    upNext = [],
    openPage = openInBrowser,
    onGuideUrl,
    timeoutMs = BACKGROUND_LOGIN_TIMEOUT_MS,
    retryWaitMs = RETRY_WAIT_MS,
  }: {
    upNext?: string[];
    openPage?: (url: string) => Promise<void>;
    onGuideUrl?: (url: string) => void;
    timeoutMs?: number;
    retryWaitMs?: number;
  } = {},
  deps: RenewDeps = defaultRenewDeps,
): Promise<RenewOutcome> {
  const live = await readAccountLogin(account, deps);
  if (!live) return { result: 'no_login', expected: null, deadlineBefore: null };
  const expected = await resolveExpectedIdentity(account, deps);
  const guide = await startGuideServer({ accountId: account.id, label: account.label, expected, deadlineBefore: loginDeadline(live.raw), upNext });
  onGuideUrl?.(guide.url);
  await openPage(guide.url).catch((e) => logger.debug('[renewGuide] could not open the guide page', e));
  try {
    for (;;) {
      const outcome = await renewAccountLogin(account, { expected, timeoutMs, present: (loginUrl) => guide.setLoginUrl(loginUrl) }, deps);
      const retryable = outcome.result !== 'renewed' && outcome.result !== 'no_login';
      guide.setOutcome(outcome, retryable);
      if (!retryable) {
        await guide.waitSeen(SEEN_WAIT_MS, deps.sleep);
        return outcome;
      }
      if (!(await guide.waitRetry(retryWaitMs, deps.sleep))) return outcome;
    }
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
    <div id="result" class="result hidden"><h2 id="result-title"></h2><div id="result-body"></div></div>
    <button id="open" disabled></button>
    <button id="retry" class="hidden"></button>
    <p class="note" id="note"></p>
    <p class="note hidden" id="fallback"><span id="blocked"></span><a id="fallback-link" target="_blank" rel="noopener"></a></p>
  </div>
</main>
<script nonce="${nonce}">
(() => {
  const ko = (navigator.language || '').toLowerCase().startsWith('ko');
  const T = ko ? {
    eyebrow: 'Claude 로그인 연장', title: (id) => id + ' 계정', pick: '로그인 화면에서 이 조직을 고르세요',
    email: '메일', ends: '지금 로그인 마감', next: '다음 차례', open: 'Claude 로그인 열기', retry: '다시 시도',
    starting: '로그인 화면을 준비하는 중입니다…', ready: '단추를 누르면 옆에 로그인 창이 뜹니다. 캡차가 나오면 풀고, 위 조직을 고른 뒤 승인하세요.',
    waiting: '로그인 창에서 승인하면 여기에 결과가 나옵니다.', blocked: '팝업이 막혔습니다. 이 링크로 여세요: ',
    link: 'Claude 로그인 화면', closed: '이 창은 닫아도 됩니다.', unknownOrg: '알 수 없음 (고른 조직이 그대로 쓰입니다)',
    renewed: '연장됐습니다', newEnds: (d) => '새 마감: ' + d,
    mismatch: '다른 조직으로 승인됐습니다',
    mismatchBody: (got, want) => got + ' 로 승인돼서 그 로그인은 버리고 기존 로그인을 그대로 두었습니다. 다시 시도를 누르고 ' + want + ' 를 고르세요.',
    timeout: '시간 안에 승인되지 않았습니다', timeoutBody: '다시 시도를 누르면 로그인 창을 다시 준비합니다. 기존 로그인은 그대로입니다.',
    failed: '연장하지 못했습니다', failedBody: '기존 로그인은 그대로입니다. 다시 시도할 수 있습니다.',
  } : {
    eyebrow: 'Claude login renewal', title: (id) => 'Account ' + id, pick: 'On the login page, pick this organization',
    email: 'Email', ends: 'Current login ends', next: 'Up next', open: 'Open the Claude login', retry: 'Try again',
    starting: 'Preparing the login page…', ready: 'The button opens the login in a window beside this one. Solve the check if one shows up, pick the organization above, then approve.',
    waiting: 'Approve in the login window; the result shows up here.', blocked: 'The popup was blocked. Open it here: ',
    link: 'Claude login page', closed: 'You can close this tab.', unknownOrg: 'unknown (whichever you pick is kept)',
    renewed: 'Renewed', newEnds: (d) => 'Now ends ' + d,
    mismatch: 'Approved for another organization',
    mismatchBody: (got, want) => 'It was approved for ' + got + ', so that login was discarded and the current one stays. Press Try again and pick ' + want + '.',
    timeout: 'Not approved in time', timeoutBody: 'Try again prepares the login window again. The current login stays.',
    failed: 'Could not renew', failedBody: 'The current login stays. You can try again.',
  };
  const $ = (id) => document.getElementById(id);
  const fmt = (ms) => ms ? new Date(ms).toLocaleString(ko ? 'ko-KR' : undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '–';
  const call = (path, method) => fetch(path, { method: method || 'GET', headers: { 'X-Happy-Guide': '1' }, cache: 'no-store' });
  let last = null, opened = false, stopped = false;
  $('eyebrow').textContent = T.eyebrow; $('pick-label').textContent = T.pick;
  $('email-label').textContent = T.email; $('ends-label').textContent = T.ends; $('next-label').textContent = T.next;
  $('open').textContent = T.open; $('retry').textContent = T.retry;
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
    $('next-label').classList.toggle('hidden', !hasNext); $('next').classList.toggle('hidden', !hasNext);
    $('next').textContent = hasNext ? s.upNext.join(', ') : '';
    $('open').disabled = s.phase !== 'ready';
    $('open').classList.toggle('hidden', s.phase === 'done');
    $('retry').classList.toggle('hidden', !(s.phase === 'done' && s.retryable));
    $('result').classList.toggle('hidden', s.phase !== 'done');
    if (s.phase !== 'ready') { $('fallback').classList.add('hidden'); opened = false; }
    if (s.phase === 'starting') $('note').textContent = T.starting;
    if (s.phase === 'ready') $('note').textContent = opened ? T.waiting : T.ready;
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
  }
  async function poll() {
    if (stopped) return;
    try {
      const r = await call('status');
      if (r.ok) render(await r.json());
      if (last && last.phase === 'done' && !last.retryable) { stopped = true; return; }
    } catch { /* the renewal ended and closed the page server */ if (last && last.phase === 'done') { stopped = true; return; } }
    setTimeout(poll, 1000);
  }
  $('open').addEventListener('click', () => {
    if (!last || !last.loginUrl) return;
    const w = 520, h = 760;
    const left = Math.max(0, (screen.availLeft || 0) + screen.availWidth - w - 24);
    const top = (screen.availTop || 0) + 40;
    const popup = window.open(last.loginUrl, 'claude-login', 'popup=yes,width=' + w + ',height=' + h + ',left=' + left + ',top=' + top);
    opened = true;
    if (!popup) {
      $('fallback').classList.remove('hidden');
      $('blocked').textContent = T.blocked;
      $('fallback-link').href = last.loginUrl; $('fallback-link').textContent = T.link;
    }
    render(last);
  });
  $('retry').addEventListener('click', async () => {
    $('retry').disabled = true;
    try { await call('retry', 'POST'); } finally { $('retry').disabled = false; }
    stopped = false; poll();
  });
  poll();
})();
</script>
</body>
</html>`;
}
