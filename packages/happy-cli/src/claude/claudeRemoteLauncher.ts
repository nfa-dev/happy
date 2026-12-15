import { render } from "ink";
import { Session } from "./session";
import { MessageBuffer } from "@/ui/ink/messageBuffer";
import { RemoteModeDisplay } from "@/ui/ink/RemoteModeDisplay";
import React from "react";
import { claudeRemote } from "./claudeRemote";
import { claudeProviderAuthErrorMessage } from './utils/providerAuth';
import { PermissionHandler } from "./utils/permissionHandler";
import { createAccountSwitchController } from "./accounts/switchController";
import { mergeUsageLimits } from "./utils/usageLimits";
import { Future } from "@/utils/future";
import { SDKAssistantMessage, SDKMessage, SDKSystemMessage, SDKUserMessage } from "./sdk";
import { formatClaudeMessageForInk } from "@/ui/messageFormatterInk";
import { logger } from "@/ui/logger";
import { SDKToLogConverter } from "./utils/sdkToLogConverter";
import { EnhancedMode } from "./loop";
import { RawJSONLines } from "@/claude/types";
import { OutgoingMessageQueue } from "./utils/OutgoingMessageQueue";
import { getToolName } from "./utils/getToolName";
import { getAskUserQuestionToolCallIds } from "./utils/questionNotification";
import { launchFailureMessage } from "./utils/launchFailureMessage";
import { cleanupStdinAfterInk } from "@/utils/terminalStdinCleanup";
import { parseSpecialCommand } from "@/parsers/specialCommands";
import type { MessageParam, ContentBlockParam } from '@anthropic-ai/sdk/resources';
import type { SessionTurnEndStatus } from '@slopus/happy-wire';

interface PermissionsField {
    date: number;
    result: 'approved' | 'denied';
    mode?: 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan';
    allowedTools?: string[];
}

export async function claudeRemoteLauncher(session: Session): Promise<'switch' | 'exit'> {
    logger.debug('[claudeRemoteLauncher] Starting remote launcher');

    // Check if we have a TTY for UI rendering
    const hasTTY = process.stdout.isTTY && process.stdin.isTTY;
    logger.debug(`[claudeRemoteLauncher] TTY available: ${hasTTY}`);

    // Configure terminal
    let messageBuffer = new MessageBuffer();
    let inkInstance: any = null;

    if (hasTTY) {
        console.clear();
        inkInstance = render(React.createElement(RemoteModeDisplay, {
            messageBuffer,
            logPath: process.env.DEBUG ? session.logPath : undefined,
            onExit: async () => {
                // Exit the entire client
                logger.debug('[remote]: Exiting client via Ctrl-C');
                if (!exitReason) {
                    exitReason = 'exit';
                }
                await abort();
            },
            onSwitchToLocal: () => {
                // Switch to local mode
                logger.debug('[remote]: Switching to local mode via double space');
                doSwitch();
            }
        }), {
            exitOnCtrlC: false,
            patchConsole: false
        });
    }

    if (hasTTY) {
        process.stdin.resume();
        if (process.stdin.isTTY) {
            process.stdin.setRawMode(true);
        }
        process.stdin.setEncoding("utf8");
    }

    // Handle abort
    let exitReason: 'switch' | 'exit' | null = null;
    let abortController: AbortController | null = null;
    let abortFuture: Future<void> | null = null;

    async function abort() {
        if (abortController && !abortController.signal.aborted) {
            abortController.abort();
        }
        await abortFuture?.promise;
    }

    async function doAbort() {
        logger.debug('[remote]: doAbort');
        session.onAbort();
        await abort();
    }

    async function doSwitch() {
        logger.debug('[remote]: doSwitch');
        if (!exitReason) {
            exitReason = 'switch';
        }
        await abort();
    }

    // When to abort
    session.client.rpcHandlerManager.registerHandler('abort', doAbort); // When abort clicked
    session.client.rpcHandlerManager.registerHandler('switch', doSwitch); // When switch clicked
    // Removed catch-all stdin handler - now handled by RemoteModeDisplay keyboard handlers

    // Create permission handler
    const permissionHandler = new PermissionHandler(session);

    // Account auto-switch (Phase 2): consumes Layer 1 usage data and decides
    // at turn boundaries whether to resume the session under another account.
    const accountSwitch = createAccountSwitchController({
        notify: (message) => {
            messageBuffer.addMessage(message, 'status');
            session.client.sendSessionEvent({ type: 'message', message });
        },
    });

    // Session cron restore (sessionCronRestore.ts): every query restart this
    // launcher triggers kills the claude process together with its pending
    // /loop wakeups and session cron jobs. A snapshot left by a previous
    // launcher describes a process that is long gone — start clean.
    session.cronRestorer?.discard('remote launcher start');
    const restoreSessionCrons = (reason: string, label: string) => {
        const restored = session.cronRestorer?.restoreAfterRestart(reason);
        if (!restored || restored.armed === 0) {
            return;
        }
        const next = restored.nextFireAt !== null
            ? new Date(restored.nextFireAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
            : null;
        const when = restored.immediate > 0
            ? (next ? `${restored.immediate} due now, next at ${next}` : 'due now')
            : `next at ${next}`;
        const message = `${label} restarts Claude, which drops its scheduled wakeups — happy re-armed ${restored.armed} (${when}).`;
        messageBuffer.addMessage(message, 'status');
        session.client.sendSessionEvent({ type: 'message', message });
    };

    // Drop any permission requests left over in agent state from a
    // previous CLI process that died while a tool prompt was open. The
    // in-memory pendingRequests map is fresh and empty, but the server
    // still has `requests: { [id]: {...} }` and the app shows a spinner
    // + "Permission required" banner that no click can clear — the
    // previous process is gone and the new one has no record of the id.
    // reset() moves any stale entries to completedRequests with status
    // 'canceled' so the UI reflects what actually happened.
    permissionHandler.reset('Previous CLI process exited before responding');

    // Create outgoing message queue
    const messageQueue = new OutgoingMessageQueue(
        (logMessage) => session.client.sendClaudeSessionMessage(logMessage)
    );

    // A turn-end must never overtake the messages of its own turn. SDK
    // assistant/user messages travel through messageQueue (async, and
    // top-level tool calls are held up to 250ms), so a turn-end handed
    // straight to the client can reach the server before the turn's final
    // assistant text. The protocol mapper then opens a fresh turn for that
    // late text — a turn-start with no user prompt that nothing ever closes.
    // Consumers deriving busy/idle from turn events (happy-bridge) see a
    // session that is "busy" forever. Route every turn-end through the same
    // queue as an ordered control item instead. closeClaudeSessionTurn is a
    // no-op when no turn is open, so redundant calls emit nothing.
    const closeTurnOrdered = (status: SessionTurnEndStatus, reason: string) => {
        messageQueue.enqueueControl(() => {
            if (session.client.closeClaudeSessionTurn(status)) {
                logger.debug(`[remote]: turn-end(${status}) sent — ${reason}`);
            }
        });
    };

    // Set up callback to release delayed messages when permission is requested
    permissionHandler.setOnPermissionRequest((toolCallId: string) => {
        messageQueue.releaseToolCall(toolCallId);
    });

    // Create SDK to Log converter (pass responses from permissions)
    const sdkToLogConverter = new SDKToLogConverter({
        sessionId: session.sessionId || 'unknown',
        cwd: session.path,
        version: process.env.npm_package_version
    }, permissionHandler.getResponseLookup());


    // Handle messages
    let ongoingToolCalls = new Map<string, { parentToolCallId: string | null }>();
    let notifiedQuestionToolCalls = new Set<string>();

    function onMessage(message: SDKMessage) {

        // The model this query resolved to (the app may leave it to Claude's
        // default): a model capped on its own weekly window (Fable) switches
        // accounts on that window.
        if (message.type === 'system' && message.subtype === 'init') {
            accountSwitch.noteModel((message as SDKSystemMessage).model);
        }

        // Write to message log
        formatClaudeMessageForInk(message, messageBuffer);

        // Track active tool calls
        if (message.type === 'assistant') {
            let umessage = message as SDKAssistantMessage;
            if (umessage.message.content && Array.isArray(umessage.message.content)) {
                for (let c of umessage.message.content) {
                    if (c.type === 'tool_use') {
                        logger.debug('[remote]: detected tool use ' + c.id! + ' parent: ' + umessage.parent_tool_use_id);
                        ongoingToolCalls.set(c.id!, { parentToolCallId: umessage.parent_tool_use_id ?? null });
                        // Full prompts of ScheduleWakeup / CronCreate (the Stop hook
                        // clips them) and ScheduleWakeup({stop:true}) for restored loops
                        session.cronRestorer?.noteToolUse(c.name, c.input);
                    }
                }
            }
        }

        // Notify once when Claude asks the user a native clarifying question
        for (const toolCallId of getAskUserQuestionToolCallIds(message)) {
            if (notifiedQuestionToolCalls.has(toolCallId)) {
                continue;
            }
            notifiedQuestionToolCalls.add(toolCallId);
            session.api.push().sendSessionNotification({
                kind: 'question',
                metadata: session.client.getMetadata(),
                data: {
                    sessionId: session.client.sessionId,
                    tool: 'AskUserQuestion',
                    toolCallId,
                    type: 'question_request',
                    provider: 'claude',
                }
            });
        }

        if (message.type === 'user') {
            let umessage = message as SDKUserMessage;
            if (umessage.message.content && Array.isArray(umessage.message.content)) {
                for (let c of umessage.message.content) {
                    if (c.type === 'tool_result' && c.tool_use_id) {
                        ongoingToolCalls.delete(c.tool_use_id);

                        // When tool result received, release any delayed messages for this tool call
                        messageQueue.releaseToolCall(c.tool_use_id);
                    }
                }
            }
        }

        // Convert SDK message to log format and send to client
        const logMessage = sdkToLogConverter.convert(message);
        if (logMessage) {
            // Add permissions field to tool result content
            if (logMessage.type === 'user' && logMessage.message?.content) {
                const content = Array.isArray(logMessage.message.content)
                    ? logMessage.message.content
                    : [];

                // Modify the content array to add permissions to each tool_result
                for (let i = 0; i < content.length; i++) {
                    const c = content[i];
                    if (c.type === 'tool_result' && c.tool_use_id) {
                        const response = permissionHandler.getResponseForToolUseId(c.tool_use_id);

                        if (response) {
                            const permissions: PermissionsField = {
                                date: response.receivedAt || Date.now(),
                                result: response.approved ? 'approved' : 'denied'
                            };

                            // Add optional fields if they exist
                            if (response.mode) {
                                permissions.mode = response.mode;
                            }

                            if (response.allowTools && response.allowTools.length > 0) {
                                permissions.allowedTools = response.allowTools;
                            }

                            // Add permissions directly to the tool_result content object
                            content[i] = {
                                ...c,
                                permissions
                            };
                        }
                    }
                }
            }

            // Queue message with optional delay for tool calls
            if (logMessage.type === 'assistant' && message.type === 'assistant') {
                const assistantMsg = message as SDKAssistantMessage;
                const toolCallIds: string[] = [];

                if (assistantMsg.message.content && Array.isArray(assistantMsg.message.content)) {
                    for (const block of assistantMsg.message.content) {
                        if (block.type === 'tool_use' && block.id) {
                            toolCallIds.push(block.id);
                        }
                    }
                }

                if (toolCallIds.length > 0) {
                    // Check if this is a sidechain tool call (has parent_tool_use_id)
                    const isSidechain = assistantMsg.parent_tool_use_id !== undefined;

                    if (!isSidechain) {
                        // Top-level tool call - queue with delay
                        messageQueue.enqueue(logMessage, {
                            delay: 250,
                            toolCallIds
                        });
                        return; // Don't queue again below
                    }
                }
            }

            // Queue all other messages immediately (no delay)
            messageQueue.enqueue(logMessage);
        }

        // Insert a fake message to start the sidechain
        if (message.type === 'assistant') {
            let umessage = message as SDKAssistantMessage;
            if (umessage.message.content && Array.isArray(umessage.message.content)) {
                for (let c of umessage.message.content) {
                    if (c.type === 'tool_use' && c.name === 'Task' && c.input && typeof (c.input as any).prompt === 'string') {
                        const logMessage2 = sdkToLogConverter.convertSidechainUserMessage(c.id!, (c.input as any).prompt);
                        if (logMessage2) {
                            messageQueue.enqueue(logMessage2);
                        }
                    }
                }
            }
        }
    }

    try {
        let pending: {
            message: MessageParam['content'];
            mode: EnhancedMode;
        } | null = null;

        // Reactive account switch (Phase 3): when an account-level rate limit
        // (or, in a Fable session, the Fable limit) rejects the turn in
        // progress, the controller switches accounts, this
        // flag aborts the query, and the interrupted instruction is re-injected
        // via `pending` so the restarted query re-runs it under the new account.
        let accountSwitchRestart = false;
        let lastDispatched: { message: MessageParam['content']; mode: EnhancedMode } | null = null;
        let reinjectCount = 0;
        const MAX_REINJECTIONS_PER_INSTRUCTION = 3;
        // Re-inject only turns that never produced a result: if the (rejected)
        // result landed before our abort, the instruction already ran to some
        // conclusion and re-running it could duplicate side effects.
        let resultReceivedSinceDispatch = true;
        // ...except a result that is itself the rate-limit rejection (429). That
        // turn ran nothing to a conclusion, yet its result used to stop the
        // re-injection and the instruction was lost (2026-12-04 22:30: sent to
        // team2, still cooling down, switched to default after the 429 result).
        // It is dispatched again once the session can run it: after an account
        // switch, or when parking ends. Without either it is not repeated on the
        // account that just rejected it.
        let rateLimitedInstruction: { message: MessageParam['content']; mode: EnhancedMode } | null = null;
        const queueRateLimitedRetry = (why: string): boolean => {
            const retry = rateLimitedInstruction;
            rateLimitedInstruction = null;
            if (!retry || pending) {
                return false;
            }
            if (reinjectCount >= MAX_REINJECTIONS_PER_INSTRUCTION) {
                session.client.sendSessionEvent({ type: 'message', message: `Instruction was rate-limited ${MAX_REINJECTIONS_PER_INSTRUCTION} times across accounts — automatic retry stopped. Send it again to retry.` });
                return false;
            }
            reinjectCount++;
            pending = retry;
            messageBuffer.addMessage(`Retrying the rate-limited instruction (${why})...`, 'status');
            session.client.sendSessionEvent({ type: 'message', message: `Retrying the rate-limited instruction (${why}).` });
            return true;
        };

        // Track session ID to detect when it actually changes
        // This prevents context loss when mode changes (permission mode, model, etc.)
        // without starting a new session. Only reset parent chain when session ID
        // actually changes (e.g., new session started or /clear command used).
        // See: https://github.com/anthropics/happy-cli/issues/143
        let previousSessionId: string | null = null;
        while (!exitReason) {
            logger.debug('[remote]: launch');
            messageBuffer.addMessage('═'.repeat(40), 'status');

            // Only reset parent chain and show "new session" message when session ID actually changes
            const isNewSession = session.sessionId !== previousSessionId;
            if (isNewSession) {
                messageBuffer.addMessage('Starting new Claude session...', 'status');
                permissionHandler.reset(); // Reset permissions before starting new session
                sdkToLogConverter.resetParentChain(); // Reset parent chain for new conversation
                logger.debug(`[remote]: New session detected (previous: ${previousSessionId}, current: ${session.sessionId})`);
            } else {
                messageBuffer.addMessage('Continuing Claude session...', 'status');
                logger.debug(`[remote]: Continuing existing session: ${session.sessionId}`);
            }

            previousSessionId = session.sessionId;
            const controller = new AbortController();
            abortController = controller;
            abortFuture = new Future<void>();
            // Layer 1 events from this query belong to the account it launched
            // under. After a switch the aborted query can still flush a final
            // (rejected) rate-limit patch — feeding that to the controller
            // would poison the NEW account's window state and cascade into a
            // spurious cooldown that parks a healthy account.
            const queryEpoch = accountSwitch.epoch();
            let modeHash: string | null = null;
            let mode: EnhancedMode | null = null;
            // Abnormal turn end decided by the branches below; emitted in
            // `finally` after the interrupted tool results so the order on the
            // wire is: queued turn messages → tool-call-end → turn-end.
            let closeStatus: SessionTurnEndStatus | null = null;
            try {
                const remoteResult = await claudeRemote({
                    sessionId: session.sessionId,
                    path: session.path,
                    allowedTools: session.allowedTools ?? [],
                    mcpServers: session.mcpServers,
                    hookSettingsPath: session.hookSettingsPath,
                    jsRuntime: session.jsRuntime,
                    canCallTool: permissionHandler.handleToolCall,
                    isAborted: (toolCallId: string) => {
                        return permissionHandler.isAborted(toolCallId);
                    },
                    nextMessage: async () => {
                        // Turn boundary: decide account switch before waiting
                        // for the next instruction. Returning null ends the
                        // current query; the while loop resumes the same
                        // session under the repointed CLAUDE_CONFIG_DIR. A
                        // pending instruction (mode change, retry) is judged
                        // on the model it is about to run.
                        if (pending) {
                            accountSwitch.noteModel(pending.mode.model);
                        }
                        if (await accountSwitch.maybeSwitchAtTurnBoundary()) {
                            queueRateLimitedRetry('account switched');
                            restoreSessionCrons('account switch', 'The account switch');
                            return null;
                        }
                        // Every account exhausted: hold dispatch (instructions
                        // keep queueing) until the earliest reset or an abort.
                        // That reset may be another account's: decide the
                        // account again after each hold, or the instruction goes
                        // to the account still cooling down (2026-12-04: parked
                        // until default freed at 22:30, team2 blocked to 22:40).
                        let held = false;
                        while (await accountSwitch.waitIfParked(controller.signal)) {
                            held = true;
                            if (controller.signal.aborted) {
                                break;
                            }
                            if (await accountSwitch.maybeSwitchAtTurnBoundary()) {
                                queueRateLimitedRetry('account switched after parking');
                                restoreSessionCrons('account switch', 'The account switch');
                                return null;
                            }
                        }
                        if (held && !controller.signal.aborted) {
                            queueRateLimitedRetry('rate limit lifted');
                        }
                        if (pending) {
                            let p = pending;
                            pending = null;
                            permissionHandler.handleModeChange(p.mode.permissionMode);
                            lastDispatched = p;
                            resultReceivedSinceDispatch = false;
                            return p;
                        }

                        let msg = await session.queue.waitForMessagesAndGetAsString(controller.signal);

                        // Check if mode has changed
                        if (msg) {
                            if ((modeHash && msg.hash !== modeHash) || msg.isolate) {
                                logger.debug('[remote]: mode has changed, pending message');
                                pending = msg;
                                // The restart drops the process's scheduled wakeups:
                                // carry them over, unless the session is being reset.
                                if (parseSpecialCommand(msg.message).type === 'clear') {
                                    session.cronRestorer?.discard('/clear');
                                } else {
                                    restoreSessionCrons('mode change', 'The mode change');
                                }
                                return null;
                            }
                            modeHash = msg.hash;
                            mode = msg.mode;
                            permissionHandler.handleModeChange(mode.permissionMode);
                            // A fresh instruction resets the reactive-retry budget
                            // (re-injections replay through `pending`, not here).
                            reinjectCount = 0;
                            // Self-heal: a fresh instruction always begins a new turn.
                            // If a previous turn is somehow still open (a path that
                            // missed its turn-end), close it now — ordered ahead of
                            // the new turn's first message. No-op after a normal end.
                            // Not applied to `pending` replays above: a mid-turn
                            // account-switch retry deliberately continues its turn.
                            closeTurnOrdered('completed', 'dangling turn closed before dispatch');

                            // Per-message attachments are already claimed by the message
                            // when it was pushed onto the queue, so there is no race window
                            // to wait out here — just consume what travelled with the batch.
                            let content: MessageParam['content'] = msg.message;
                            const attachments = msg.attachments ?? [];
                            if (attachments.length > 0) {
                                const contentBlocks: ContentBlockParam[] = [];
                                for (const att of attachments) {
                                    // Detect media type from the decrypted bytes' magic header
                                    // rather than trusting the wire-supplied mimeType. iOS image
                                    // pickers happily report things like "image/heic" or no
                                    // mimeType at all, which the Anthropic API rejects with a
                                    // strict enum validation error. If the bytes look like one
                                    // of the four formats Claude accepts, send that label —
                                    // otherwise skip the attachment with a debug log.
                                    const detected = detectClaudeImageMime(att.data);
                                    if (!detected) {
                                        logger.debug(`[remote] Skipping unsupported attachment (no magic-byte match): ${att.name}, claimed mimeType=${att.mimeType}`);
                                        continue;
                                    }
                                    contentBlocks.push({
                                        type: 'image' as const,
                                        source: {
                                            type: 'base64' as const,
                                            media_type: detected,
                                            data: Buffer.from(att.data).toString('base64'),
                                        },
                                    });
                                }
                                contentBlocks.push({ type: 'text' as const, text: msg.message });
                                logger.debug(`[remote] Combined ${contentBlocks.length - 1} image(s) with text message`);
                                content = contentBlocks;
                            }
                            const dispatch = { message: content, mode: msg.mode };

                            // The boundary check above ran before this instruction's
                            // model was known. When it moves the session onto a model
                            // capped on its own weekly window (a first Fable
                            // instruction), check again rather than dispatch into a
                            // window that is already spent.
                            if (accountSwitch.noteModel(msg.mode.model) && await accountSwitch.maybeSwitchAtTurnBoundary()) {
                                pending = dispatch;
                                restoreSessionCrons('account switch', 'The account switch');
                                return null;
                            }

                            lastDispatched = dispatch;
                            resultReceivedSinceDispatch = false;
                            rateLimitedInstruction = null; // a new instruction supersedes the rejected one
                            return lastDispatched;
                        }

                        // Exit
                        return null;
                    },
                    onSessionFound: (sessionId) => {
                        // Update converter's session ID when new session is found
                        sdkToLogConverter.updateSessionId(sessionId);
                        session.onSessionFound(sessionId);
                    },
                    onSDKMetadata: (metadata) => {
                        logger.debug('[remote] SDK metadata received, updating session:', metadata);
                        session.client.updateMetadata((currentMetadata) => ({
                            ...currentMetadata,
                            tools: metadata.tools,
                            slashCommands: metadata.slashCommands,
                            mcpServers: metadata.mcpServers,
                            skills: metadata.skills,
                        }));
                    },
                    onAccountRateLimited: (info) => {
                        // Reactive path: decide off the SDK message loop, then cut
                        // the turn short. If no other account is usable the turn is
                        // left to end on its own (parking engages at the boundary).
                        void (async () => {
                            try {
                                if (accountSwitch.epoch() !== queryEpoch) {
                                    return; // stale query — the rejection belongs to a previous account
                                }
                                if (accountSwitchRestart || controller.signal.aborted) {
                                    return;
                                }
                                if (!(await accountSwitch.handleMidTurnRejection(info))) {
                                    return;
                                }
                                if (accountSwitchRestart || controller.signal.aborted) {
                                    return; // a user abort raced the switch — don't restart
                                }
                                accountSwitchRestart = true;
                                controller.abort();
                            } catch (e) {
                                logger.debug('[remote]: mid-turn account switch failed', e);
                            }
                        })();
                    },
                    onUsageLimits: (patch) => {
                        if (accountSwitch.epoch() !== queryEpoch) {
                            return; // stale query — data from the pre-switch account
                        }
                        accountSwitch.noteUsageLimits(patch);
                        // Merging against currentAgentState re-hydrates window
                        // state across claudeRemote re-entries (mode switches).
                        session.client.updateAgentState((currentAgentState) => ({
                            ...currentAgentState,
                            usageLimits: mergeUsageLimits(currentAgentState.usageLimits, patch),
                        }));
                    },
                    onQueryReady: (q) => {
                        permissionHandler.setPermissionModeUpdater(async (mode) => {
                            await q.setPermissionMode(mode);
                        });
                    },
                    onThinkingChange: session.onThinkingChange,
                    claudeEnvVars: session.claudeEnvVars,
                    claudeArgs: session.claudeArgs,
                    onMessage,
                    onCompletionEvent: (message: string) => {
                        logger.debug(`[remote]: Completion event: ${message}`);
                        session.client.sendSessionEvent({ type: 'message', message });
                    },
                    onSessionReset: () => {
                        logger.debug('[remote]: Session reset');
                        session.clearSessionId();
                    },
                    onReady: async (status, info) => {
                        resultReceivedSinceDispatch = true;
                        rateLimitedInstruction = info?.rateLimited && lastDispatched ? lastDispatched : null;
                        // Enqueued, not sent: the turn-end lands behind the turn's
                        // own messages rather than overtaking them. The flush below
                        // then delivers both before an auth-failed turn is handed
                        // back, so the failure is on the wire in order.
                        closeTurnOrdered(status ?? 'completed', 'result');
                        if (status === 'failed') await messageQueue.flush();
                        if (status !== 'failed' && !info?.rateLimited && !pending && session.queue.size() === 0) {
                            session.api.push().sendSessionNotification({
                                kind: 'done',
                                metadata: session.client.getMetadata(),
                                data: {
                                    sessionId: session.client.sessionId,
                                    type: 'ready',
                                    provider: 'claude',
                                }
                            });
                        }
                    },
                    signal: abortController.signal,
                });
                
                // Consume one-time Claude flags after spawn
                session.consumeOneTimeFlags();

                if (accountSwitchRestart) {
                    // The abort was ours, not the user's: re-run the interrupted
                    // instruction under the new account via the pending replay
                    // path. The turn is deliberately left open — the retry is its
                    // continuation, and the eventual result closes it as usual.
                    accountSwitchRestart = false;
                    // The interrupted turn never reached its Stop hook, so the
                    // snapshot is the previous turn's: the wakeups that were
                    // pending when this turn started.
                    restoreSessionCrons('rate-limit account switch', 'The rate-limit account switch');
                    if (resultReceivedSinceDispatch) {
                        // The rejected turn still delivered its result before the
                        // abort landed — the account is switched, but re-running
                        // the instruction could duplicate completed side effects.
                        // A result that was the 429 itself ran nothing: retry it.
                        if (!queueRateLimitedRetry('account switched')) {
                            logger.debug('[remote]: account switch restart without re-injection (turn already produced a result)');
                        }
                    } else if (lastDispatched && reinjectCount < MAX_REINJECTIONS_PER_INSTRUCTION) {
                        reinjectCount++;
                        pending = lastDispatched;
                        messageBuffer.addMessage('Retrying interrupted instruction under the new account...', 'status');
                        session.client.sendSessionEvent({ type: 'message', message: 'Retrying the interrupted instruction under the new account.' });
                    } else if (lastDispatched) {
                        closeStatus = 'failed';
                        session.client.sendSessionEvent({ type: 'message', message: `Instruction was rate-limited ${MAX_REINJECTIONS_PER_INSTRUCTION} times across accounts — automatic retry stopped. Send it again to retry.` });
                    }
                } else if (!exitReason && abortController.signal.aborted) {
                    closeStatus = 'cancelled';
                    // The user stopped the session on purpose: its wakeups die
                    // with the process, as they always did.
                    session.cronRestorer?.discard('user abort');
                    session.client.sendSessionEvent({ type: 'message', message: 'Aborted by user' });
                }
            } catch (e) {
                logger.debug('[remote]: launch error', e);
                if (!exitReason) {
                    // `finally` closes the turn through the outgoing queue, so
                    // this message still precedes the turn-end.
                    closeStatus = 'failed';
                    // Re-issuing wakeups into a launch that keeps failing would
                    // only repeat the failure.
                    session.cronRestorer?.discard('launch failure');
                    const authMessage = claudeProviderAuthErrorMessage(e);
                    session.client.sendSessionEvent({ type: 'message', message: authMessage ?? launchFailureMessage(e) });
                    continue;
                }
            } finally {

                logger.debug('[remote]: launch finally');

                // Terminate all ongoing tool calls — through the queue, so the
                // synthetic tool results land after the tool-call-start messages
                // still waiting in it and before the turn-end below.
                for (let [toolCallId, { parentToolCallId }] of ongoingToolCalls) {
                    const converted = sdkToLogConverter.generateInterruptedToolResult(toolCallId, parentToolCallId);
                    if (converted) {
                        logger.debug('[remote]: terminating tool call ' + toolCallId + ' parent: ' + parentToolCallId);
                        messageQueue.enqueue(converted);
                    }
                }
                ongoingToolCalls.clear();

                // Abnormal end of the turn (abort / failure): emit it last.
                if (closeStatus) {
                    closeTurnOrdered(closeStatus, 'launch ended');
                }

                // Flush any remaining messages in the queue
                logger.debug('[remote]: flushing message queue');
                await messageQueue.flush();
                messageQueue.destroy();
                logger.debug('[remote]: message queue flushed');

                // Reset abort controller and future
                abortController = null;
                abortFuture?.resolve(undefined);
                abortFuture = null;
                logger.debug('[remote]: launch done');
                permissionHandler.reset();
                modeHash = null;
                mode = null;
            }
        }
    } finally {

        // Clean up permission handler
        permissionHandler.reset();

        // Leaving remote mode: nothing here will dispatch a restored wakeup
        session.cronRestorer?.cancelAll();

        // Reset Terminal
        const t0 = Date.now();
        logger.debug(`[remote]: cleanup begin exitReason=${exitReason} hasInk=${!!inkInstance} rawMode=${(process.stdin as any).isRaw}`);
        if (inkInstance) {
            inkInstance.unmount();
        }
        logger.debug(`[remote]: ink.unmount() done +${Date.now() - t0}ms rawMode=${(process.stdin as any).isRaw}`);

        // Drain any keystrokes that landed in stdin while Ink owned it (e.g.
        // extra spaces from the double-space switch confirmation, or anything
        // typed before the user perceives that the switch has completed) so
        // they don't leak into the next interactive child process when local
        // mode takes stdin back via stdio: 'inherit'. Raw mode stays on for
        // the whole window so the kernel does not echo any in-flight bytes
        // at whatever screen position Ink last left the cursor.
        await cleanupStdinAfterInk({
            stdin: process.stdin,
            drainMs: 150,
            onDebug: (event) => {
                logger.debug(`[remote]: stdin drain ${event.bytes}B / ${event.chunks} chunk(s) +${Date.now() - t0}ms`);
            },
        });
        logger.debug(`[remote]: cleanup done +${Date.now() - t0}ms rawMode=${(process.stdin as any).isRaw}`);
        messageBuffer.clear();

        // Resolve abort future
        if (abortFuture) { // Just in case of error
            abortFuture.resolve(undefined);
        }
    }

    return exitReason || 'exit';
}

/**
 * Detect the image media type Claude accepts from the decrypted blob's
 * magic-byte header. The wire-supplied mimeType is unreliable (iOS picker
 * reports things like "image/heic" or no value at all), and the Anthropic
 * API enforces a strict enum on `image.source.base64.media_type`. Returning
 * null when the bytes don't match a supported format causes the caller to
 * drop the attachment instead of shipping an invalid request that the API
 * rejects with HTTP 400.
 */
function detectClaudeImageMime(bytes: Uint8Array): 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp' | null {
    if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47) {
        return 'image/png';
    }
    if (bytes.length >= 3 && bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) {
        return 'image/jpeg';
    }
    if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
        return 'image/gif';
    }
    if (
        bytes.length >= 12 &&
        bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
        bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
    ) {
        return 'image/webp';
    }
    return null;
}
