/**
 * `happy accounts` — manage multiple Claude logins for account switching
 *
 * Each account is an isolated Claude Code config directory
 * (~/.claude-accounts/<id>) whose projects dir links to the default login's,
 * so sessions can be resumed across accounts. Logging in is delegated to
 * `claude auth login` running against the account's CLAUDE_CONFIG_DIR —
 * claude owns and refreshes the credentials, happy never writes them.
 */

import chalk from 'chalk';
import { spawn as crossSpawn } from 'cross-spawn';
import {
  DEFAULT_ACCOUNT_ID,
  accountConfigDir,
  accountConfigDirFor,
  accountsRootDir,
  autoStartAccountId,
  defaultClaudeConfigDir,
  findAccount,
  getActiveAccount,
  hasClaudeCredentials,
  pinnedAccount,
  readAccountRegistry,
  sharedProjectsDir,
  updateAccountRegistry,
} from '@/claude/accounts/registry';
import { ensureAccountDir, verifyAccountLinks } from '@/claude/accounts/dirs';
import { migrateLegacyAccountLayout } from '@/claude/accounts/migrate';
import { clearAccountUsageState, modelScopeLabel, readUsageCache, type CachedAccountUsage } from '@/claude/accounts/usageCache';
import type { ClaudeAccount } from '@/claude/accounts/types';
import { loginDeadline, readAccountLogin } from '@/claude/accounts/loginStore';
import { DAY_MS, formatDeadline, orgLabel, outcomeMessage, readExpectedIdentity, updateRenewalState } from '@/claude/accounts/loginRenewal';
import { renewWithGuide } from '@/claude/accounts/renewGuide';

const ACCOUNT_ID_PATTERN = /^[a-z0-9][a-z0-9-_]{0,63}$/;

export async function handleAccountsCommand(args: string[]): Promise<void> {
  const subcommand = args[0];

  if (!subcommand || subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
    showAccountsHelp();
    return;
  }

  // Installs from before the move keep accounts inside the happy home, where
  // `happy auth logout` deletes them: move them out before touching anything
  const migration = await migrateLegacyAccountLayout();
  for (const line of migration.moved) {
    console.log(chalk.gray(`✓ Moved out of the happy home: ${line}`));
  }
  if (migration.pending.length > 0) {
    console.log(chalk.yellow('⚠️  Claude account data not moved out of the happy home yet (retried on every run):'));
    for (const line of migration.pending) {
      console.log(chalk.yellow(`   - ${line}`));
    }
  }

  switch (subcommand) {
    case 'add':
      await handleAdd(args.slice(1));
      break;
    case 'list':
    case 'ls':
      await handleList();
      break;
    case 'remove':
    case 'rm':
      await handleRemove(args.slice(1));
      break;
    case 'login':
      await handleLogin(args.slice(1));
      break;
    case 'use':
      await handleUse(args.slice(1));
      break;
    case 'exclude':
      await handleAutoSwitchMembership(args.slice(1), false);
      break;
    case 'include':
      await handleAutoSwitchMembership(args.slice(1), true);
      break;
    case 'auto':
      await handleAuto(args.slice(1));
      break;
    case 'renew':
      await handleRenew(args.slice(1));
      break;
    case 'renewal':
      await handleRenewal(args.slice(1));
      break;
    default:
      console.error(chalk.red(`Unknown accounts subcommand: ${subcommand}`));
      showAccountsHelp();
      process.exit(1);
  }
}

function showAccountsHelp(): void {
  console.log(`
${chalk.bold('happy accounts')} - Manage multiple Claude logins

${chalk.bold('Usage:')}
  happy accounts add <id> [--label <text>]   Register an account and log in via claude
       [--exclude]                           Leave it out of automatic switching from the start
  happy accounts list                        Show accounts and which one is active
  happy accounts use <id>                    Make new sessions run under this account. One left out
                                             of automatic switching is pinned: new sessions start
                                             on it until \`happy accounts auto on\`, or until it hits
                                             a usage limit and its sessions move on
  happy accounts exclude <id>                Leave an account out of automatic switching: it is never
                                             switched to or started on automatically, while its
                                             login is still renewed and its usage tracked
  happy accounts include <id>                Let automatic switching use the account again
  happy accounts login <id>                  (Re-)login an existing account
  happy accounts renew <id>                  Renew a login before it ends: a local guide page names
                                             the organization to pick and opens the Claude login
                                             beside it; the new login is kept only if it is for
                                             the same organization as the current one
  happy accounts renewal [on|off]            Show or toggle login renewal reminders (daemon)
       [--lead-days <1..14>]                 Remind this many days before a login ends (default 3)
       [--auto-open on|off]                  Also open the guide page, once a day on weekdays
                                             09:00-19:00 (default on)
  happy accounts remove <id>                 Unregister an account (files are kept)
  happy accounts auto [on|off]               Show or toggle automatic switching. \`on\` also releases
                                             a pin set by \`use\`
       [--threshold <0..1>]                  Default 0.85. auto/round-robin/dynamic: 5h utilization
                                             that triggers a switch. balance: utilization gap
                                             between accounts that triggers a rebalance.
       [--strategy auto|round-robin|dynamic|balance]
                                             auto/round-robin/dynamic: how to pick the candidate
                                             once the threshold (or a rate limit) triggers a switch.
                                             balance: rebalance every turn — move to the other
                                             account when its usage (max of 5h/7d) is lower than
                                             the current account's by at least the threshold.
                                             Sessions running Fable, which has its own weekly
                                             limit, apply all of this to that limit instead of 5h/7d.
       [--max-switches <n>]                  Max auto-switches per 24h; 0 = unlimited (default)

${chalk.gray('Accounts are separate Claude Code logins in isolated config directories.')}
${chalk.gray('Session history is shared between them, so a conversation started under')}
${chalk.gray('one account can be resumed under another.')}
${chalk.gray(`Account logins and the account list live in ${accountsRootDir()}`)}
${chalk.gray('(override with HAPPY_CLAUDE_ACCOUNTS_DIR), outside the happy home, so')}
${chalk.gray('`happy auth logout` leaves them alone.')}
`);
}

async function handleAdd(args: string[]): Promise<void> {
  const id = args[0];
  if (!id || !ACCOUNT_ID_PATTERN.test(id)) {
    console.error(chalk.red('Usage: happy accounts add <id> [--label <text>] [--exclude]'));
    console.error(chalk.gray('  <id> must be lowercase letters, digits, - or _ (max 64 chars)'));
    process.exit(1);
  }
  const labelIndex = args.indexOf('--label');
  const label = labelIndex >= 0 ? args[labelIndex + 1] : undefined;
  const excluded = args.includes('--exclude');

  const registry = await readAccountRegistry();
  if (findAccount(registry, id)) {
    console.error(chalk.red(`Account '${id}' already exists`));
    process.exit(1);
  }

  const configDir = accountConfigDirFor(id);
  ensureAccountDir(configDir);
  await updateAccountRegistry((r) => ({
    ...r,
    accounts: [...r.accounts, { id, label, configDir, enabled: !excluded, cooldownUntil: null, cooldownSetAt: null }],
  }));
  // A previously removed account with the same id may have left usage/backoff
  // state behind — it describes a different login, so start clean.
  await clearAccountUsageState(id);
  console.log(chalk.green(`✓ Registered account '${id}'`));
  console.log(chalk.gray(`  Config dir: ${configDir}`));
  console.log(chalk.gray(`  Session history: ${sharedProjectsDir()} (shared with every account)`));
  if (excluded) {
    console.log(chalk.gray('  Left out of automatic switching (happy accounts include to change that)'));
  }

  console.log(chalk.blue('\nLogging in with claude (browser window will open)...\n'));
  const loggedIn = await runClaudeAuthLogin(configDir);
  if (loggedIn) {
    console.log(chalk.green(`\n✓ Account '${id}' is ready`));
    console.log(chalk.gray(`  Switch to it with: happy accounts use ${id}`));
  } else {
    console.log(chalk.yellow(`\n⚠️  Login did not complete. Retry with: happy accounts login ${id}`));
  }
}

function formatUsage(usage: CachedAccountUsage | undefined): string {
  if (!usage) return '';
  const parts: string[] = [];
  if (usage.fiveHour) parts.push(`5h ${Math.round(usage.fiveHour.utilization)}%`);
  if (usage.sevenDay) parts.push(`7d ${Math.round(usage.sevenDay.utilization)}%`);
  for (const window of Object.values(usage.modelScoped ?? {})) {
    parts.push(`${window.label} ${Math.round(window.utilization)}%`);
  }
  if (parts.length === 0) return '';
  const ageMin = Math.round((Date.now() - usage.fetchedAt) / 60_000);
  return chalk.gray(` · ${parts.join(' ')} (${ageMin < 1 ? 'just now' : `${ageMin}m ago`})`);
}

/** " · login ends 12/26 02:09 (in 10d)": gray, yellow inside the renewal lead window, red once ended */
export function formatLoginEnds(deadline: number | null, leadDays: number, now = Date.now()): string {
  if (deadline === null) return '';
  const left = deadline - now;
  if (left <= 0) return chalk.red(` · login ended ${formatDeadline(deadline)}`);
  const inText = left >= DAY_MS ? `${Math.floor(left / DAY_MS)}d` : `${Math.max(1, Math.floor(left / 3600_000))}h`;
  const text = ` · login ends ${formatDeadline(deadline)} (in ${inText})`;
  return left <= leadDays * DAY_MS ? chalk.yellow(text) : chalk.gray(text);
}

async function handleList(): Promise<void> {
  const registry = await readAccountRegistry();
  const active = getActiveAccount(registry);
  const pinned = pinnedAccount(registry);
  const linkProblems = verifyAccountLinks(registry.accounts);
  const usageCache = await readUsageCache();

  console.log(chalk.bold('\nClaude accounts\n'));
  for (const account of registry.accounts) {
    const isActive = account.id === active.id;
    const marker = isActive ? chalk.green('●') : chalk.gray('○');
    const name = isActive ? chalk.bold(account.id) : account.id;
    const label = account.label ? chalk.gray(` (${account.label})`) : '';
    const credentials = hasClaudeCredentials(account)
      ? chalk.green('logged in')
      : chalk.red('no login') + chalk.gray(` — happy accounts login ${account.id}`);
    const cooldown = account.cooldownUntil && account.cooldownUntil > Date.now()
      ? chalk.yellow(` · rate-limited until ${new Date(account.cooldownUntil).toLocaleString()}`)
      : '';
    const modelCooldowns = Object.entries(account.modelCooldowns ?? {})
      .filter(([, c]) => c.until > Date.now())
      .map(([scope, c]) => chalk.yellow(` · ${modelScopeLabel(scope, usageCache)} limit until ${new Date(c.until).toLocaleString()}`))
      .join('');
    const excluded = account.enabled
      ? ''
      : chalk.gray(' · excluded from auto-switch') + (pinned?.id === account.id ? chalk.cyan(' · pinned') : '');
    const usage = formatUsage(usageCache.accounts[account.id]);
    const ends = formatLoginEnds(loginDeadline((await readAccountLogin(account).catch(() => null))?.raw), registry.loginRenewal.leadDays);
    console.log(`  ${marker} ${name}${label} — ${credentials}${ends}${cooldown}${modelCooldowns}${excluded}${usage}`);
    console.log(chalk.gray(`      ${accountConfigDir(account) ?? defaultClaudeConfigDir() + ' (machine default)'}`));
  }
  if (linkProblems.length > 0) {
    console.log(chalk.yellow('\n⚠️  Shared history link problems:'));
    for (const problem of linkProblems) {
      console.log(chalk.yellow(`  - ${problem}`));
    }
  }
  const auto = registry.enabled
    ? chalk.green(`on (strategy: ${registry.strategy}, threshold: ${Math.round(registry.switchThreshold * 100)}%)`)
    : chalk.gray('off — enable with: happy accounts auto on');
  console.log(`\n  Auto-switch: ${auto}`);
  if (registry.enabled && pinned) {
    console.log(chalk.cyan(`  New sessions are pinned to '${pinned.id}' until it hits a usage limit (release with: happy accounts auto on)`));
  }
  console.log('');
}

async function handleAuto(args: string[]): Promise<void> {
  const mode = args[0] && !args[0].startsWith('--') ? args[0] : undefined;
  if (mode && mode !== 'on' && mode !== 'off') {
    console.error(chalk.red('Usage: happy accounts auto [on|off] [--threshold <0..1>] [--strategy auto|round-robin|dynamic|balance] [--max-switches <n>]'));
    process.exit(1);
  }
  const thresholdIndex = args.indexOf('--threshold');
  const threshold = thresholdIndex >= 0 ? Number(args[thresholdIndex + 1]) : undefined;
  if (threshold !== undefined && !(threshold > 0 && threshold <= 1)) {
    console.error(chalk.red('--threshold must be a number in (0, 1], e.g. 0.85'));
    process.exit(1);
  }
  const strategyIndex = args.indexOf('--strategy');
  const strategy = strategyIndex >= 0 ? args[strategyIndex + 1] : undefined;
  if (strategy !== undefined && !['auto', 'round-robin', 'dynamic', 'balance'].includes(strategy)) {
    console.error(chalk.red('--strategy must be one of: auto, round-robin, dynamic, balance'));
    process.exit(1);
  }
  const maxSwitchesIndex = args.indexOf('--max-switches');
  const maxSwitches = maxSwitchesIndex >= 0 ? Number(args[maxSwitchesIndex + 1]) : undefined;
  if (maxSwitches !== undefined && !(Number.isInteger(maxSwitches) && maxSwitches >= 0)) {
    console.error(chalk.red('--max-switches must be a non-negative integer (0 = unlimited)'));
    process.exit(1);
  }

  // `auto on` is the way back from `use`: an account left out of automatic
  // switching that new sessions start on (a pin, or the excluded default login
  // by absence) gives way to automatic selection
  let released: string | null = null;
  const registry = await updateAccountRegistry((r) => {
    const updated = {
      ...r,
      enabled: mode ? mode === 'on' : r.enabled,
      switchThreshold: threshold ?? r.switchThreshold,
      strategy: (strategy as 'auto' | 'round-robin' | 'dynamic' | 'balance' | undefined) ?? r.strategy,
      guard: maxSwitches !== undefined ? { ...r.guard, maxSwitchesPer24h: maxSwitches } : r.guard,
    };
    const startsOn = getActiveAccount(updated);
    released = mode === 'on' && !startsOn.enabled ? startsOn.id : null;
    return released ? { ...updated, activeAccountId: autoStartAccountId(updated) } : updated;
  });

  const state = registry.enabled ? chalk.green('on') : chalk.gray('off');
  const thresholdMeaning = registry.strategy === 'balance' ? 'utilization gap between accounts' : 'of the 5h window';
  console.log(`Auto-switch: ${state} · strategy: ${registry.strategy} · threshold: ${Math.round(registry.switchThreshold * 100)}% ${thresholdMeaning}`);
  console.log(chalk.gray('  Sessions running Fable apply the threshold to the Fable weekly limit instead of 5h/7d.'));
  const switchCap = registry.guard.maxSwitchesPer24h > 0 ? `max ${registry.guard.maxSwitchesPer24h} switches/24h` : 'no switch cap';
  console.log(chalk.gray(`  Guards: no return within ${registry.guard.noReturnWithinSec}s, ${switchCap}`));
  if (registry.enabled && registry.accounts.length < 2) {
    console.log(chalk.yellow('  ⚠️  Only one account is registered — add more with: happy accounts add <id>'));
  }
  if (released) {
    console.log(chalk.gray(`  Released the pin on '${released}': new sessions start where automatic switching puts them.`));
    console.log(chalk.gray(`  Sessions still on '${released}' follow automatic switching from their next turn and never come back to it.`));
  }
  if (mode) {
    console.log(chalk.gray('  Applies to newly started sessions (running sessions pick it up at the next turn).'));
  }
}

async function handleUse(args: string[]): Promise<void> {
  const id = args[0];
  if (!id) {
    console.error(chalk.red('Usage: happy accounts use <id>'));
    process.exit(1);
  }
  const registry = await readAccountRegistry();
  const account = findAccount(registry, id);
  if (!account) {
    console.error(chalk.red(`Unknown account '${id}'. See: happy accounts list`));
    process.exit(1);
  }
  if (!hasClaudeCredentials(account)) {
    console.log(chalk.yellow(`⚠️  Account '${id}' has no Claude login yet — run: happy accounts login ${id}`));
  }
  // Explicitly choosing an account is a user override — drop any recorded
  // cooldown so a stale/spurious rate-limit mark can't immediately park it.
  // An account left out of automatic switching becomes a pin, stored by id
  // even for the default login: a null activeAccountId is never a pin.
  const pin = !account.enabled;
  await updateAccountRegistry((r) => ({
    ...r,
    activeAccountId: id === DEFAULT_ACCOUNT_ID && !pin ? null : id,
    accounts: r.accounts.map(a => a.id === id ? { ...a, cooldownUntil: null, cooldownSetAt: null, modelCooldowns: undefined } : a),
  }));
  console.log(chalk.green(`✓ Active account: ${id}`));
  if (pin) {
    console.log(chalk.gray(`  '${id}' is left out of automatic switching, so new sessions are pinned to it until it hits a`));
    console.log(chalk.gray('  usage limit, which moves its sessions on, or until: happy accounts auto on'));
    console.log(chalk.gray('  Running sessions keep their account.'));
  } else {
    console.log(chalk.gray('  Applies to newly started sessions. Running sessions keep their account.'));
  }
}

/** `exclude` / `include`: whether automatic switching may use the account (its `enabled` flag) */
async function handleAutoSwitchMembership(args: string[], include: boolean): Promise<void> {
  const id = args[0];
  const command = include ? 'include' : 'exclude';
  if (!id) {
    console.error(chalk.red(`Usage: happy accounts ${command} <id>`));
    process.exit(1);
  }
  const registry = await readAccountRegistry();
  if (!findAccount(registry, id)) {
    console.error(chalk.red(`Unknown account '${id}'. See: happy accounts list`));
    process.exit(1);
  }
  // Leaving out the account new sessions follow now (an automatic switch put
  // them there, or an earlier `use`) must not turn it into a pin: they go back
  // to automatic selection
  let movedOff = false;
  await updateAccountRegistry((r) => {
    const updated = { ...r, accounts: r.accounts.map(a => a.id === id ? { ...a, enabled: include } : a) };
    movedOff = !include && findAccount(r, id)?.enabled !== false && getActiveAccount(r).id === id;
    return movedOff ? { ...updated, activeAccountId: autoStartAccountId(updated) } : updated;
  });
  if (include) {
    console.log(chalk.green(`✓ Automatic switching may use '${id}' again`));
    return;
  }
  console.log(chalk.green(`✓ Left '${id}' out of automatic switching`));
  console.log(chalk.gray('  Its login is still renewed and its usage tracked. Sessions are never switched to it or'));
  console.log(chalk.gray(`  started on it automatically. To run new sessions on it: happy accounts use ${id}`));
  if (movedOff) {
    console.log(chalk.gray(`  New sessions no longer start on '${id}'. Running sessions keep their account.`));
  }
}

async function handleLogin(args: string[]): Promise<void> {
  const id = args[0];
  if (!id) {
    console.error(chalk.red('Usage: happy accounts login <id>'));
    process.exit(1);
  }
  const registry = await readAccountRegistry();
  const account = findAccount(registry, id);
  if (!account) {
    console.error(chalk.red(`Unknown account '${id}'. See: happy accounts list`));
    process.exit(1);
  }
  const configDir = accountConfigDir(account);
  if (configDir) {
    ensureAccountDir(configDir);
  }
  const loggedIn = await runClaudeAuthLogin(configDir);
  if (loggedIn) {
    // The id may now hold a DIFFERENT Claude login: cached usage, fetch
    // backoff and any recorded cooldown all described the previous one.
    await clearAccountUsageState(id);
    await updateAccountRegistry((r) => ({
      ...r,
      accounts: r.accounts.map(a => a.id === id ? { ...a, cooldownUntil: null, cooldownSetAt: null, modelCooldowns: undefined } : a),
    }));
  }
  console.log(loggedIn ? chalk.green(`\n✓ Account '${id}' logged in`) : chalk.yellow('\n⚠️  Login did not complete'));
}

async function handleRenew(args: string[]): Promise<void> {
  const id = args[0];
  if (!id) {
    console.error(chalk.red('Usage: happy accounts renew <id>'));
    process.exit(1);
  }
  const registry = await readAccountRegistry();
  const account = findAccount(registry, id);
  if (!account) {
    console.error(chalk.red(`Unknown account '${id}'. See: happy accounts list`));
    process.exit(1);
  }
  const expected = readExpectedIdentity(account);
  console.log(chalk.blue(`\nRenewing the Claude login of '${id}'...`));
  console.log(expected?.orgName || expected?.orgUuid
    ? chalk.bold(`  On the login page, pick: ${orgLabel(expected)}`)
    : chalk.yellow('  The organization of the current login is unknown: whichever you pick is kept.'));
  const outcome = await renewWithGuide(account, {
    onGuideUrl: (url) => {
      console.log(chalk.gray(`  A guide page opens in the browser (${url}).`));
      console.log(chalk.gray('  Press its button to open the Claude login beside it. The current login stays in place until the new one is checked.\n'));
    },
  });
  await updateRenewalState(id, { lastResult: outcome.result, lastFinishedAt: Date.now(), deadlineAfter: outcome.deadlineAfter ?? null });
  const message = outcomeMessage(id, outcome);
  const color = outcome.result === 'renewed' ? chalk.green : chalk.yellow;
  console.log(color(`\n${outcome.result === 'renewed' ? '✓' : '⚠️ '} ${message.title}`));
  console.log(chalk.gray(`  ${message.body}`));
  if (outcome.result === 'renewed' && outcome.deadlineBefore) {
    console.log(chalk.gray(`  Was ending ${formatDeadline(outcome.deadlineBefore)}.`));
  }
  if (outcome.result !== 'renewed') process.exitCode = 1;
}

async function handleRenewal(args: string[]): Promise<void> {
  const mode = args[0] && !args[0].startsWith('--') ? args[0] : undefined;
  if (mode && mode !== 'on' && mode !== 'off') {
    console.error(chalk.red('Usage: happy accounts renewal [on|off] [--lead-days <1..14>] [--auto-open on|off]'));
    process.exit(1);
  }
  const leadIndex = args.indexOf('--lead-days');
  const leadDays = leadIndex >= 0 ? Number(args[leadIndex + 1]) : undefined;
  if (leadDays !== undefined && !(Number.isInteger(leadDays) && leadDays >= 1 && leadDays <= 14)) {
    console.error(chalk.red('--lead-days must be an integer from 1 to 14'));
    process.exit(1);
  }
  const openIndex = args.indexOf('--auto-open');
  const autoOpen = openIndex >= 0 ? args[openIndex + 1] : undefined;
  if (autoOpen !== undefined && autoOpen !== 'on' && autoOpen !== 'off') {
    console.error(chalk.red('--auto-open must be on or off'));
    process.exit(1);
  }
  const registry = await updateAccountRegistry((r) => ({
    ...r,
    loginRenewal: {
      enabled: mode ? mode === 'on' : r.loginRenewal.enabled,
      leadDays: leadDays ?? r.loginRenewal.leadDays,
      autoOpen: autoOpen ? autoOpen === 'on' : r.loginRenewal.autoOpen,
    },
  }));
  const s = registry.loginRenewal;
  console.log(`Login renewal: ${s.enabled ? chalk.green('on') : chalk.gray('off')} · remind ${s.leadDays} day(s) before a login ends · auto-open: ${s.autoOpen ? 'on' : 'off'}`);
  console.log(chalk.gray('  The daemon shows a desktop notification every 12 hours inside that window and, with'));
  console.log(chalk.gray('  auto-open, opens the guide page once a day on weekdays 09:00-19:00. Machines without a'));
  console.log(chalk.gray('  desktop do not watch.'));
  console.log(chalk.gray('  Renew any time with: happy accounts renew <id>'));
}

async function handleRemove(args: string[]): Promise<void> {
  const id = args[0];
  if (!id) {
    console.error(chalk.red('Usage: happy accounts remove <id>'));
    process.exit(1);
  }
  if (id === DEFAULT_ACCOUNT_ID) {
    console.error(chalk.red('The default account cannot be removed'));
    process.exit(1);
  }
  const registry = await readAccountRegistry();
  const account = findAccount(registry, id);
  if (!account) {
    console.error(chalk.red(`Unknown account '${id}'`));
    process.exit(1);
  }
  await updateAccountRegistry((r) => {
    const remaining = { ...r, accounts: r.accounts.filter(a => a.id !== id) };
    return { ...remaining, activeAccountId: r.activeAccountId === id ? autoStartAccountId(remaining) : r.activeAccountId };
  });
  await clearAccountUsageState(id);
  console.log(chalk.green(`✓ Removed account '${id}' from the registry`));
  const configDir = accountConfigDir(account);
  if (configDir) {
    console.log(chalk.gray(`  Login data kept at ${configDir} — delete it manually if no longer needed.`));
  }
}

/**
 * Run `claude auth login` interactively against the given config dir
 * (null = machine default). Resolves to whether the login left credentials.
 */
function runClaudeAuthLogin(configDir: string | null): Promise<boolean> {
  return new Promise((resolve) => {
    const env = { ...process.env };
    delete env.CLAUDE_CODE_OAUTH_TOKEN;
    if (configDir) {
      env.CLAUDE_CONFIG_DIR = configDir;
    }
    const child = crossSpawn('claude', ['auth', 'login'], { stdio: 'inherit', env });
    child.on('error', (error) => {
      console.error(chalk.red(`Failed to run claude: ${error.message}`));
      console.error(chalk.gray('Is Claude Code installed and on PATH?'));
      resolve(false);
    });
    child.on('exit', (code) => resolve(code === 0));
  });
}
