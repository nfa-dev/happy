/**
 * Instructions the API rejected with a rate limit are run again once the
 * session can run them, and parking ends with a fresh account decision.
 *
 * Replays 2026-12-04 (a headless long-running session): at 19:26 every account was
 * limited, the turn ended "completed" on a 429 and happy parked until 22:30,
 * when default freed. It then sent the instruction to team2 — the session's
 * account, blocked until 22:40 — got another 429, switched to default
 * mid-turn and dropped the instruction because a result had arrived.
 *
 * The account switch controller is scripted; claudeRemote is a stand-in that
 * drives the launcher's callbacks the way the SDK loop does.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { claudeRemote } from './claudeRemote';
import { claudeRemoteLauncher } from './claudeRemoteLauncher';
import { closeClaudeTurnWithStatus, mapClaudeLogMessageToSessionEnvelopes, type ClaudeSessionProtocolState } from './utils/sessionProtocolMapper';

const mocks = vi.hoisted(() => ({ ctl: null as any }));

vi.mock('./claudeRemote', () => ({ claudeRemote: vi.fn() }));
vi.mock('./accounts/switchController', () => ({ createAccountSwitchController: () => mocks.ctl }));
vi.mock('ink', () => ({ render: vi.fn() }));
vi.mock('@/ui/ink/RemoteModeDisplay', () => ({ RemoteModeDisplay: vi.fn() }));
vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn() } }));
vi.mock('@/ui/messageFormatterInk', () => ({ formatClaudeMessageForInk: vi.fn() }));
vi.mock('@/utils/terminalStdinCleanup', () => ({ cleanupStdinAfterInk: vi.fn() }));
vi.mock('node:child_process', () => ({ execSync: () => 'fixture-branch' }));
vi.mock('./utils/permissionHandler', () => ({
    PermissionHandler: class {
        reset = vi.fn();
        setOnPermissionRequest = vi.fn();
        getResponseLookup = () => new Map();
        handleToolCall = vi.fn();
        handleModeChange = vi.fn();
        isAborted = () => false;
        setPermissionModeUpdater = vi.fn();
    },
}));

const MODE = { permissionMode: 'default', model: 'claude-opus-5-5' };
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** The same queue item on another model */
const onSonnet = (message: string) => ({ message, mode: { ...MODE, model: 'claude-sonnet-5-5' }, hash: 'sonnet' });

function controller() {
    return {
        epoch: () => 0,
        noteUsageLimits: vi.fn(),
        noteModel: vi.fn(() => false),
        maybeSwitchAtTurnBoundary: vi.fn(async () => false),
        handleMidTurnRejection: vi.fn(async () => false),
        waitIfParked: vi.fn(async () => false),
    };
}

function fixture(sent: Array<string | { message: string; mode?: typeof MODE; hash?: string; attachments?: unknown[] }>) {
    const handlers = new Map<string, () => Promise<void>>();
    const state: ClaudeSessionProtocolState = { currentTurnId: null };
    const items = sent.map(item => ({ mode: MODE, hash: 'mode', isolate: false, ...(typeof item === 'string' ? { message: item } : item) }));
    const notification = vi.fn();
    const session = {
        sessionId: 'fixture-session', path: '/fixture/project', hookSettingsPath: '/fixture/settings.json',
        queue: {
            size: () => items.length,
            waitForMessagesAndGetAsString: vi.fn(async (signal: AbortSignal) => {
                if (items.length > 0) return items.shift();
                return await new Promise(resolve => {
                    if (signal.aborted) return resolve(null);
                    signal.addEventListener('abort', () => resolve(null), { once: true });
                });
            }),
        },
        consumeOneTimeFlags: vi.fn(),
        api: { push: () => ({ sendSessionNotification: notification }) },
        client: {
            sessionId: 'fixture-happy-session',
            rpcHandlerManager: { registerHandler: (name: string, handler: () => Promise<void>) => handlers.set(name, handler) },
            getMetadata: () => ({}),
            sendSessionEvent: vi.fn(),
            sendClaudeSessionMessage: vi.fn((message) => {
                state.currentTurnId = mapClaudeLogMessageToSessionEnvelopes(message, state).currentTurnId;
            }),
            closeClaudeSessionTurn: vi.fn((status) => {
                state.currentTurnId = closeClaudeTurnWithStatus(state, status).currentTurnId;
            }),
        },
    };
    const stop = () => { void handlers.get('switch')!(); };
    const events = () => session.client.sendSessionEvent.mock.calls.map(([e]) => e.message as string);
    return { session, notification, stop, events };
}

const aborted = (signal: AbortSignal) => new Promise<void>(resolve => {
    if (signal.aborted) return resolve();
    signal.addEventListener('abort', () => resolve(), { once: true });
});

/** One SDK query that dispatches an instruction and gets the 429 rejection; switches mid-turn if the controller does */
function rateLimitedQuery(dispatched: unknown[], { midTurnSwitch }: { midTurnSwitch: boolean }) {
    return async (opts: any) => {
        const next = await opts.nextMessage();
        dispatched.push(next?.message ?? null);
        if (midTurnSwitch) opts.onAccountRateLimited({ windowId: 'five_hour', resetsAt: Date.now() + 600_000 });
        await opts.onReady(undefined, { rateLimited: true }); // the 429 result lands before our abort
        if (midTurnSwitch) await aborted(opts.signal);
    };
}

describe('claudeRemoteLauncher rate-limited instructions', () => {
    beforeEach(() => {
        vi.mocked(claudeRemote).mockReset();
        mocks.ctl = controller();
    });

    it('re-runs a 429-rejected instruction under the account a mid-turn switch moved to (12-04 22:30)', async () => {
        const { session, stop, events, notification } = fixture(['X', 'Y']);
        mocks.ctl.handleMidTurnRejection.mockResolvedValue(true);
        const dispatched: unknown[] = [];
        vi.mocked(claudeRemote)
            .mockImplementationOnce(rateLimitedQuery(dispatched, { midTurnSwitch: true }))
            .mockImplementationOnce(async (opts: any) => {
                dispatched.push((await opts.nextMessage())?.message ?? null);
                stop();
            });
        await claudeRemoteLauncher(session as any);
        expect(dispatched).toEqual(['X', 'X']);
        expect(events()).toContain('Retrying the rate-limited instruction (account switched).');
        expect(notification).not.toHaveBeenCalled(); // a rejected turn is not "done"
    });

    it('after parking, decides the account again and re-runs the instruction there (12-04 19:26 → 22:30)', async () => {
        const { session, stop, events } = fixture(['X', 'Y']);
        // dispatch X: no switch, not parked. After the 429: no switch (all limited), parked once,
        // then the decision after the hold moves the session.
        mocks.ctl.maybeSwitchAtTurnBoundary
            .mockResolvedValueOnce(false)
            .mockResolvedValueOnce(false)
            .mockResolvedValueOnce(true)
            .mockResolvedValue(false);
        mocks.ctl.waitIfParked
            .mockResolvedValueOnce(false)
            .mockResolvedValueOnce(true)
            .mockResolvedValue(false);
        const dispatched: unknown[] = [];
        let afterRejection: unknown = 'not asked';
        vi.mocked(claudeRemote)
            .mockImplementationOnce(async (opts: any) => {
                await rateLimitedQuery(dispatched, { midTurnSwitch: false })(opts);
                afterRejection = await opts.nextMessage(); // the SDK loop asks right after the result
            })
            .mockImplementationOnce(async (opts: any) => {
                dispatched.push((await opts.nextMessage())?.message ?? null);
                stop();
            });
        await claudeRemoteLauncher(session as any);
        expect(afterRejection).toBeNull(); // the query restarts under the account that freed
        expect(mocks.ctl.maybeSwitchAtTurnBoundary).toHaveBeenCalledTimes(4);
        expect(dispatched).toEqual(['X', 'X']);
        expect(events()).toContain('Retrying the rate-limited instruction (account switched after parking).');
    });

    it('when parking ends on the session\'s own account, re-runs the instruction there', async () => {
        const { session, stop, events } = fixture(['X', 'Y']);
        mocks.ctl.waitIfParked
            .mockResolvedValueOnce(false)
            .mockResolvedValueOnce(true)
            .mockResolvedValue(false);
        const dispatched: unknown[] = [];
        vi.mocked(claudeRemote).mockImplementationOnce(async (opts: any) => {
            await rateLimitedQuery(dispatched, { midTurnSwitch: false })(opts);
            dispatched.push((await opts.nextMessage())?.message ?? null);
            stop();
        });
        await claudeRemoteLauncher(session as any);
        expect(dispatched).toEqual(['X', 'X']);
        expect(events()).toContain('Retrying the rate-limited instruction (rate limit lifted).');
    });

    it('with nowhere else to run it (one account, no parking), does not repeat it on the account that rejected it', async () => {
        const { session, stop, events } = fixture(['X', 'Y']);
        const dispatched: unknown[] = [];
        vi.mocked(claudeRemote).mockImplementationOnce(async (opts: any) => {
            await rateLimitedQuery(dispatched, { midTurnSwitch: false })(opts);
            dispatched.push((await opts.nextMessage())?.message ?? null);
            stop();
        });
        await claudeRemoteLauncher(session as any);
        expect(dispatched).toEqual(['X', 'Y']);
        expect(events().some(e => e.startsWith('Retrying'))).toBe(false);
    });

    it('re-runs it when the switch happens at the turn boundary right after the 429', async () => {
        const { session, stop, events } = fixture(['X', 'Y']);
        mocks.ctl.maybeSwitchAtTurnBoundary
            .mockResolvedValueOnce(false) // dispatching X
            .mockResolvedValueOnce(true)  // the boundary after the 429 sees the rejected window
            .mockResolvedValue(false);
        const dispatched: unknown[] = [];
        let afterRejection: unknown = 'not asked';
        vi.mocked(claudeRemote)
            .mockImplementationOnce(async (opts: any) => {
                await rateLimitedQuery(dispatched, { midTurnSwitch: false })(opts);
                afterRejection = await opts.nextMessage();
            })
            .mockImplementationOnce(async (opts: any) => {
                dispatched.push((await opts.nextMessage())?.message ?? null);
                stop();
            });
        await claudeRemoteLauncher(session as any);
        expect(afterRejection).toBeNull();
        expect(dispatched).toEqual(['X', 'X']);
        expect(events()).toContain('Retrying the rate-limited instruction (account switched).');
    });

    it('does not push "done" for a rejected turn', async () => {
        const { session, stop, notification } = fixture(['X']);
        vi.mocked(claudeRemote).mockImplementationOnce(async (opts: any) => {
            await rateLimitedQuery([], { midTurnSwitch: false })(opts);
            stop();
        });
        await claudeRemoteLauncher(session as any);
        expect(notification).not.toHaveBeenCalled();

        const normal = fixture(['X']);
        vi.mocked(claudeRemote).mockImplementationOnce(async (opts: any) => {
            await opts.nextMessage();
            await opts.onReady();
            normal.stop();
        });
        await claudeRemoteLauncher(normal.session as any);
        expect(normal.notification).toHaveBeenCalledOnce();
    });

    it('forgets the rejected instruction once the user moves on to a new one', async () => {
        const { session, stop, events } = fixture(['X', 'Y', 'Z']);
        mocks.ctl.maybeSwitchAtTurnBoundary
            .mockResolvedValueOnce(false) // dispatching X
            .mockResolvedValueOnce(false) // after X's 429: nowhere to go, Y is dispatched
            .mockResolvedValueOnce(true)  // later the account changes for another reason
            .mockResolvedValue(false);
        const dispatched: unknown[] = [];
        vi.mocked(claudeRemote)
            .mockImplementationOnce(async (opts: any) => {
                await rateLimitedQuery(dispatched, { midTurnSwitch: false })(opts);
                dispatched.push((await opts.nextMessage())?.message ?? null); // Y; its turn ends without a result
            })
            .mockImplementationOnce(async (opts: any) => {
                dispatched.push(await opts.nextMessage()); // the switch: null
            })
            .mockImplementationOnce(async (opts: any) => {
                dispatched.push((await opts.nextMessage())?.message ?? null);
                stop();
            });
        await claudeRemoteLauncher(session as any);
        expect(dispatched).toEqual(['X', 'Y', null, 'Z']);
        expect(events().some(e => e.startsWith('Retrying'))).toBe(false);
    });

    it('keeps the old rule for a turn that produced a real result before the mid-turn switch', async () => {
        const { session, stop } = fixture(['X', 'Y']);
        mocks.ctl.handleMidTurnRejection.mockResolvedValue(true);
        const dispatched: unknown[] = [];
        vi.mocked(claudeRemote)
            .mockImplementationOnce(async (opts: any) => {
                dispatched.push((await opts.nextMessage())?.message ?? null);
                opts.onAccountRateLimited({ windowId: 'five_hour', resetsAt: Date.now() + 600_000 });
                await opts.onReady(); // a completed turn, not a 429
                await aborted(opts.signal);
            })
            .mockImplementationOnce(async (opts: any) => {
                dispatched.push((await opts.nextMessage())?.message ?? null);
                stop();
            });
        await claudeRemoteLauncher(session as any);
        expect(dispatched).toEqual(['X', 'Y']);
    });

    it('stops retrying after three rate-limited runs of the same instruction', async () => {
        const { session, stop, events } = fixture(['X', 'Y']);
        mocks.ctl.handleMidTurnRejection.mockResolvedValue(true);
        const dispatched: unknown[] = [];
        let runs = 0;
        vi.mocked(claudeRemote).mockImplementation(async (opts: any) => {
            if (++runs <= 4) {
                await rateLimitedQuery(dispatched, { midTurnSwitch: true })(opts);
                return;
            }
            dispatched.push((await opts.nextMessage())?.message ?? null);
            stop();
        });
        await claudeRemoteLauncher(session as any);
        expect(dispatched).toEqual(['X', 'X', 'X', 'X', 'Y']);
        expect(events()).toContain('Instruction was rate-limited 3 times across accounts — automatic retry stopped. Send it again to retry.');
    });

    it('re-runs an instruction with its images', async () => {
        const { session, stop } = fixture([{ message: 'X', attachments: [{ name: 'image.png', mimeType: 'image/png', data: PNG }] }]);
        mocks.ctl.handleMidTurnRejection.mockResolvedValue(true);
        const dispatched: unknown[] = [];
        vi.mocked(claudeRemote)
            .mockImplementationOnce(rateLimitedQuery(dispatched, { midTurnSwitch: true }))
            .mockImplementationOnce(async (opts: any) => {
                dispatched.push((await opts.nextMessage())?.message ?? null);
                stop();
            });
        await claudeRemoteLauncher(session as any);
        const blocks = [
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG.toString('base64') } },
            { type: 'text', text: 'X' },
        ];
        expect(dispatched).toEqual([blocks, blocks]);
    });

    it('starts a new query for a model switch right after a re-run instruction', async () => {
        const { session, stop } = fixture(['X', onSonnet('Y')]);
        mocks.ctl.handleMidTurnRejection.mockResolvedValue(true);
        const dispatched: unknown[] = [];
        vi.mocked(claudeRemote)
            .mockImplementationOnce(rateLimitedQuery(dispatched, { midTurnSwitch: true }))
            .mockImplementationOnce(async (opts: any) => {
                dispatched.push((await opts.nextMessage())?.message ?? null); // X, under the new account
                await opts.onReady();
                dispatched.push(await opts.nextMessage()); // Y needs another model: end this query
            })
            .mockImplementationOnce(async (opts: any) => {
                const next = await opts.nextMessage();
                dispatched.push(next?.message ?? null, next?.mode.model);
                stop();
            });
        await claudeRemoteLauncher(session as any);
        expect(dispatched).toEqual(['X', 'X', null, 'Y', 'claude-sonnet-5-5']);
    });

    it('forgets the rejected instruction once the user moves on to another model', async () => {
        const { session, stop, events } = fixture(['X', onSonnet('Y'), onSonnet('Z')]);
        mocks.ctl.maybeSwitchAtTurnBoundary
            .mockResolvedValueOnce(false) // dispatching X
            .mockResolvedValueOnce(false) // after X's 429: nowhere to go, Y ends the query
            .mockResolvedValueOnce(false) // dispatching Y
            .mockResolvedValueOnce(true)  // later the account changes for another reason
            .mockResolvedValue(false);
        const dispatched: unknown[] = [];
        vi.mocked(claudeRemote)
            .mockImplementationOnce(async (opts: any) => {
                await rateLimitedQuery(dispatched, { midTurnSwitch: false })(opts);
                dispatched.push(await opts.nextMessage()); // the model switch: null
            })
            .mockImplementationOnce(async (opts: any) => {
                dispatched.push((await opts.nextMessage())?.message ?? null); // Y; its turn ends without a result
            })
            .mockImplementationOnce(async (opts: any) => {
                dispatched.push(await opts.nextMessage()); // the account switch: null
            })
            .mockImplementationOnce(async (opts: any) => {
                dispatched.push((await opts.nextMessage())?.message ?? null);
                stop();
            });
        await claudeRemoteLauncher(session as any);
        expect(dispatched).toEqual(['X', null, 'Y', null, 'Z']);
        expect(events().some(e => e.startsWith('Retrying'))).toBe(false);
    });

    it('gives an instruction held for a model switch its own retry budget', async () => {
        const { session, stop, events } = fixture(['X', onSonnet('Y')]);
        mocks.ctl.handleMidTurnRejection.mockResolvedValue(true);
        const dispatched: unknown[] = [];
        let runs = 0;
        vi.mocked(claudeRemote).mockImplementation(async (opts: any) => {
            runs++;
            if (runs === 4) { // X uses up its three retries, then completes
                dispatched.push((await opts.nextMessage())?.message ?? null);
                await opts.onReady();
                dispatched.push(await opts.nextMessage()); // the model switch: null
            } else if (runs <= 5) { // X rejected three times, later Y rejected once
                await rateLimitedQuery(dispatched, { midTurnSwitch: true })(opts);
            } else {
                dispatched.push((await opts.nextMessage())?.message ?? null);
                stop();
            }
        });
        await claudeRemoteLauncher(session as any);
        expect(dispatched).toEqual(['X', 'X', 'X', 'X', null, 'Y', 'Y']);
        expect(events().some(e => e.includes('automatic retry stopped'))).toBe(false);
    });
});
