import { evictSessionFromCache, flushSession, getSession, getSessionExternalAgent } from '../../../session';
import { isInternalBackgroundResult } from '../../../history-reconciliation';
import { mainChatTurnCoordinator } from '../../../chat/turn-coordinator';
import { getPrometheusQuestionQueue } from '../../../prometheus-questions';
import { getApprovalQueue } from '../../../verification-flow';
import { type TurnFileTouch } from '../../../file-change-summary';
import { pauseMainChatGoalForUsageLimit, buildMainChatGoalContinuationPrompt, getAllMainChatGoalRecords, handleMainChatGoalCommand, stopMainChatGoalByUser, canAutomaticallyResumeMainChatGoal, canReviveInterruptedMainChatGoal, mayAutoResumeAfterRestart, maybeSummarizeMainChatGoal, recordMainChatGoalRuntimeFailure, recordMainChatGoalContinuationBoundary, recordMainChatGoalInterruptedForRestart, resolveMainChatGoalPolicy, snapshotMainChatGoal, type MainChatGoalCommandResult } from '../../../main-chat-goals';
import { broadcastWS, isGatewayDraining, setModelBusy } from '../../../comms/broadcaster';
import { confirmRemoteChatControl, registerLiveRuntime, finishLiveRuntime, updateLiveRuntimeCheckpoint } from '../../../live-runtime-registry';
import { type HandleChatResult } from '../../../chat/chat-helpers';


interface GoalRunnerDependencies {
  activeMainChatGoalRuns: typeof import('./text-guards').activeMainChatGoalRuns;
  broadcastMainChatGoalState: typeof import('./text-guards').broadcastMainChatGoalState;
  runInteractiveTurn: typeof import('./interactive-turn').runInteractiveTurn;
  appendRuntimeNarrationBoundary: typeof import('../../chat.router').appendRuntimeNarrationBoundary;
  runtimeProcessEntryFromSseEvent: typeof import('../../chat.router').runtimeProcessEntryFromSseEvent;
  appendRuntimeFileTouch: typeof import('../../chat.router').appendRuntimeFileTouch;
  attachRuntimeProcessEntriesToLatestAssistant: typeof import('./stream').attachRuntimeProcessEntriesToLatestAssistant;
  delayMs: typeof import('./text-guards').delayMs;
}
let activeMainChatGoalRuns: GoalRunnerDependencies['activeMainChatGoalRuns'];
let broadcastMainChatGoalState: GoalRunnerDependencies['broadcastMainChatGoalState'];
let runInteractiveTurn: GoalRunnerDependencies['runInteractiveTurn'];
let appendRuntimeNarrationBoundary: GoalRunnerDependencies['appendRuntimeNarrationBoundary'];
let runtimeProcessEntryFromSseEvent: GoalRunnerDependencies['runtimeProcessEntryFromSseEvent'];
let appendRuntimeFileTouch: GoalRunnerDependencies['appendRuntimeFileTouch'];
let attachRuntimeProcessEntriesToLatestAssistant: GoalRunnerDependencies['attachRuntimeProcessEntriesToLatestAssistant'];
let delayMs: GoalRunnerDependencies['delayMs'];
export function configureGoalRunnerDependencies(deps: GoalRunnerDependencies): void {
  ({ activeMainChatGoalRuns, broadcastMainChatGoalState, runInteractiveTurn, appendRuntimeNarrationBoundary, runtimeProcessEntryFromSseEvent, appendRuntimeFileTouch, attachRuntimeProcessEntriesToLatestAssistant, delayMs } = deps);
}


function hasHumanWait(sid: string): boolean {
  return getPrometheusQuestionQueue().listPending().some(q => q.sessionId === sid)
    || getApprovalQueue().listPending().some(a => a.sessionId === sid);
}


/**
 * This gateway only finishes its running turns after a restart. Save the Goal
 * and leave its next turn to the gateway that replaced this one. False when no
 * replacement answers (the Goal then goes on here) or the owner stopped it.
 */
async function handOverMainChatGoal(sid: string, finishTurn: () => void): Promise<boolean> {
  const { getActiveHandoffHost } = require('../../../runtime/gateway-handoff-bridge') as typeof import('../../../runtime/gateway-handoff-bridge');
  const host = getActiveHandoffHost();
  if (!host) return false;
  // Registered, so this process stays until the Goal is over, the replacement
  // knows about it, and Stop still reaches it.
  const abortSignal: { aborted: boolean; reason?: string } = { aborted: false };
  const runtimeId = registerLiveRuntime({
    kind: 'main_chat_goal', label: 'Main chat goal', sessionId: sid, source: 'goal', detail: 'Moving to the restarted gateway', abortSignal,
    onAbort: () => { if (abortSignal.reason === 'operator_abort') stopMainChatGoalByUser(sid); },
  });
  // Only now: at no moment may this chat look free while its Goal is still here.
  finishTurn();
  try {
    if (!await host.waitForClient(Number(process.env.PROMETHEUS_GATEWAY_HANDOFF_GOAL_WAIT_MS) || 120_000)) return false;
    if (snapshotMainChatGoal(sid)?.status !== 'active') return false;
    recordMainChatGoalInterruptedForRestart(sid, 'gateway_restart');
    if (!flushSession(sid)) {
      handleMainChatGoalCommand(sid, '/goal resume', 'startup');
      return false;
    }
  } finally {
    finishLiveRuntime(runtimeId);
  }
  broadcastMainChatGoalState(sid, 'handed_over', { fromPid: process.pid });
  return true;
}

/** Stops waiting once this gateway drains: the Goal has to change hands before this process may exit. */
async function unlessDraining<T>(work: Promise<T>): Promise<T | null> {
  let watch: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<null>((resolve) => {
      watch = setInterval(() => { if (isGatewayDraining()) resolve(null); }, 250);
    })]);
  } finally {
    clearInterval(watch);
  }
}

/**
 * A Goal command from the owner. While a previous gateway still runs this
 * chat's turn, that process holds the Goal's current copy and would save it
 * over a change made here, so the command is carried out there.
 */
export async function runMainChatGoalCommand(sessionId: string, command: string, source: string): Promise<MainChatGoalCommandResult> {
  const remote = await confirmRemoteChatControl(sessionId, 'goal_command', { sessionId, command });
  if (!remote) {
    const result = handleMainChatGoalCommand(sessionId, command);
    if (result.shouldStartRunner) startMainChatGoalRunner(sessionId, source);
    return result;
  }
  if (!remote.ok) {
    throw new Error(`This chat's turn is still finishing in the Prometheus process from before the restart, and the Goal could not be changed there (${remote.error || 'no answer'}). Press Stop to end the turn and its Goal.`);
  }
  return { handled: true, message: String(remote.result?.message || ''), shouldStartRunner: false, goal: snapshotMainChatGoal(sessionId) };
}

/** The draining side of runMainChatGoalCommand. */
export function runForwardedMainChatGoalCommand(sessionId: string, command: string): MainChatGoalCommandResult {
  const result = handleMainChatGoalCommand(sessionId, command);
  // A running Goal turn picks this up when it ends. A user turn starts the Goal when that ends.
  if (result.shouldStartRunner && activeMainChatGoalRuns.has(sessionId)) startMainChatGoalRunner(sessionId, 'goal_action:forwarded');
  if (!flushSession(sessionId)) throw new Error('the change could not be saved');
  return result;
}

const pendingWake = new Map<string, { id: string; source: string }>();
export function startMainChatGoalRunner(sessionId: string, source = 'goal_command'): void {
  const sid = String(sessionId || '').trim();
  if (!sid) return;
  if (activeMainChatGoalRuns.has(sid)) {
    if (source === 'post_user_turn' || source === 'goal_command' || source.startsWith('goal_action:')) {
      const goal = snapshotMainChatGoal(sid);
      if (goal?.status === 'active') pendingWake.set(sid, { id: goal.id, source });
    }
    return;
  }
  // Goal mode is a native Prometheus loop; a chat run by a connected agent never starts it.
  if (getSessionExternalAgent(sid)) {
    console.warn(`[ExternalAgent] Goal runner skipped for session ${sid}: bound to a connected agent.`);
    return;
  }
  const initial = snapshotMainChatGoal(sid);
  if (!initial || initial.status !== 'active') return;
  activeMainChatGoalRuns.add(sid);
  broadcastMainChatGoalState(sid, 'runner_started', { source });

  void (async () => {
    let handedOver = false;
    // While draining, a finished turn keeps its runtime until the Goal has moved.
    let heldRuntimeId = '';
    const finishHeldRuntime = () => {
      if (heldRuntimeId) finishLiveRuntime(heldRuntimeId);
      heldRuntimeId = '';
    };
    try {
      while (true) {
        const current = snapshotMainChatGoal(sid);
        if (!current || current.id !== initial.id || current.status !== 'active' || !canAutomaticallyResumeMainChatGoal(current)
          || hasHumanWait(sid) || !resolveMainChatGoalPolicy().enabled || getSessionExternalAgent(sid)) {
          broadcastMainChatGoalState(sid, 'runner_stopped', { reason: current?.status || 'no_goal' });
          return;
        }

        if (isGatewayDraining()) {
          handedOver = await handOverMainChatGoal(sid, finishHeldRuntime);
          if (handedOver) return;
          if (snapshotMainChatGoal(sid)?.status !== 'active') continue;
        }

        // A normal next iteration already services a wake for this goal.
        if (pendingWake.get(sid)?.id === current.id) pendingWake.delete(sid);
        // Admission is visible immediately. Context/model preparation can take
        // seconds, but it is still part of the active Goal turn rather than a
        // silent gap after the command acknowledgement.
        const turnPreparingAt = Date.now();
        broadcastMainChatGoalState(sid, 'turn_preparing', {
          source,
          message: 'Goal accepted. Preparing the first action.',
          preparingAt: turnPreparingAt,
        });
        if (current.persistentDeadlineAt !== undefined && current.persistentDeadlineAt <= Date.now()) {
          handleMainChatGoalCommand(sid, '/goal pause Persistent time limit reached. Start a new goal to continue.');
          broadcastMainChatGoalState(sid, 'runner_stopped', { reason: 'persistent_deadline' });
          return;
        }
        const prompt = buildMainChatGoalContinuationPrompt(current);
        const abortController = new AbortController();
        const abortSignal = { aborted: false, signal: abortController.signal, reason: '' };
        (abortSignal as any).abort = (reason?: string) => {
          const normalizedReason = String(reason || 'operator_abort').slice(0, 160);
          const owner = snapshotMainChatGoal(sid);
          if (owner?.id === current.id && owner.goal === current.goal && owner.status === 'active') {
            if (normalizedReason === 'operator_abort') stopMainChatGoalByUser(sid);
            if (normalizedReason === 'persistent_deadline') {
              stopMainChatGoalByUser(sid, 'Persistent time limit reached. Start a new goal to continue.');
              broadcastMainChatGoalState(sid, 'runner_stopped', { reason: normalizedReason });
            }
          }
          abortSignal.aborted = true;
          if (!abortSignal.signal.aborted) abortController.abort(normalizedReason);
        };
        const runtimeId = registerLiveRuntime({
          kind: 'main_chat_goal',
          label: 'Main chat goal',
          sessionId: sid,
          source: 'goal',
          detail: current.goal.slice(0, 160),
          abortSignal,
          deferTerminalCleanup: true,
          onAbort: () => (abortSignal as any).abort?.(abortSignal.reason || 'operator_abort'),
        });
        const runtimeGoalTurnNumber = Math.max(1, Number(current.restartCheckpoint?.turnNumber || current.turnsUsed + 1));
        const runtimeGoalIterationNumber = Math.max(1, Number(current.currentIteration || 1));
        updateLiveRuntimeCheckpoint(runtimeId, {
          event: 'goal_turn_preparing',
          at: turnPreparingAt,
          message: 'Goal accepted. Preparing the first action.',
          activeRunKind: 'main_chat_goal',
          goalId: current.id,
        });
        updateLiveRuntimeCheckpoint(runtimeId, {
          event: 'goal_turn_identity',
          at: Date.now(),
          activeRunKind: 'main_chat_goal',
          goalId: current.id,
          goalTurnNumber: runtimeGoalTurnNumber,
          goalIterationNumber: runtimeGoalIterationNumber,
          goalTurnId: `${current.id}:turn:${runtimeGoalTurnNumber}:iteration:${runtimeGoalIterationNumber}`,
        });
        setModelBusy(true);
        const turnStartedAt = Date.now();
        broadcastMainChatGoalState(sid, 'turn_started', { turnsUsed: current.turnsUsed });
        const runtimeProcessEntries: Record<string, any>[] = [];
        // Durable path-only list of files this turn changed; survives restarts.
        const runtimeFileTouches: TurnFileTouch[] = [];
        let runtimeThinkingTail = '';
        let runtimeNarrationTail = '';
        let lastRuntimeNarrationCheckpointAt = 0;

        const watchdogAbort = () => abortSignal.aborted && ['semantic_progress_stall', 'max_age_exceeded'].includes(abortSignal.reason);
        let result: HandleChatResult | null = null;
        try {
          result = await runInteractiveTurn(
            prompt,
            sid,
            (event, data) => {
              const checkpoint: Record<string, any> = { event, at: Date.now() };
              if (event === 'token') {
                const token = String(data?.text || '').trim();
                if (token) runtimeNarrationTail = `${runtimeNarrationTail}${data?.text || ''}`.slice(-12_000);
                const now = Date.now();
                const persistNarrationCheckpoint = !!runtimeNarrationTail
                  && now - lastRuntimeNarrationCheckpointAt >= 2_000;
                if (persistNarrationCheckpoint) lastRuntimeNarrationCheckpointAt = now;
                updateLiveRuntimeCheckpoint(runtimeId, {
                  event,
                  at: now,
                  narrationTail: runtimeNarrationTail,
                  ...(runtimeThinkingTail ? { thinkingTail: runtimeThinkingTail } : {}),
                  ...(runtimeProcessEntries.length ? { processEntries: [...runtimeProcessEntries] } : {}),
                }, { persist: persistNarrationCheckpoint });
                return;
              }
              if (event === 'tool_call' && runtimeNarrationTail.trim()) {
                appendRuntimeNarrationBoundary(runtimeProcessEntries, runtimeNarrationTail);
                runtimeNarrationTail = '';
              }
              if (data?.message) checkpoint.message = String(data.message).slice(0, 1000);
              if (data?.action || data?.name) checkpoint.toolName = String(data.action || data.name);
              if (data?.args && typeof data.args === 'object') checkpoint.args = data.args;
              if (data?.result) checkpoint.result = String(data.result).slice(0, 1000);
              if (event === 'thinking_delta') {
                const delta = String(data?.thinking || data?.text || '').trim();
                if (delta) runtimeThinkingTail = `${runtimeThinkingTail}${delta}`.slice(-4000);
                checkpoint.thinkingTail = runtimeThinkingTail;
              } else {
                const processEntry = runtimeProcessEntryFromSseEvent(event, data);
                if (processEntry) {
                  runtimeProcessEntries.push(processEntry);
                  if (runtimeProcessEntries.length > 12_000) {
                    runtimeProcessEntries.splice(0, runtimeProcessEntries.length - 12_000);
                  }
                  checkpoint.processEntries = [...runtimeProcessEntries];
                  if (appendRuntimeFileTouch(runtimeFileTouches, event, data, processEntry)) {
                    checkpoint.fileTouches = [...runtimeFileTouches];
                  }
                }
                if (event === 'thinking') {
                  const thinking = String(data?.thinking || data?.text || '').trim();
                  if (thinking) runtimeThinkingTail = `${runtimeThinkingTail}\n${thinking}`.trim().slice(-4000);
                }
                if (runtimeThinkingTail) checkpoint.thinkingTail = runtimeThinkingTail;
                checkpoint.narrationTail = runtimeNarrationTail;
              }
              updateLiveRuntimeCheckpoint(runtimeId, checkpoint);
              try {
                broadcastWS({ type: 'main_chat_goal_sse', sessionId: sid, event, ...data });
              } catch {}
            },
            undefined,
            abortSignal,
            'CONTEXT: Synthetic continuation turn for active main-chat goal mode.',
            undefined,
            undefined,
            undefined,
            undefined,
            { syntheticGoalContinuation: true, goalOwner: { id: current.id, goal: current.goal }, runtimeId, mainChatUsageNotice: true },
          ).catch((error): HandleChatResult => {
            if (!watchdogAbort()) throw error;
            return { type: 'execute', text: '' };
          });
          const goalTurnNumber = Math.max(1, Number(current.restartCheckpoint?.turnNumber || current.turnsUsed + 1));
          const goalIterationNumber = Math.max(1, Number(current.currentIteration || 1));
          attachRuntimeProcessEntriesToLatestAssistant(sid, runtimeProcessEntries, {
            goalId: current.id,
            goalTurnNumber,
            goalTurnId: `${current.id}:turn:${goalTurnNumber}:iteration:${goalIterationNumber}`,
          });
          if (hasHumanWait(sid) || snapshotMainChatGoal(sid)?.goal !== current.goal) return;
          if (result.usageLimitPaused && !abortSignal.aborted) {
            const paused = pauseMainChatGoalForUsageLimit(sid, current.id, result.text);
            broadcastMainChatGoalState(sid, 'continuation_suppressed', { reason: 'usage_limit', goal: paused });
            return;
          }
          const watchdog = watchdogAbort();
          if (abortSignal.aborted && !watchdog) return;
          const failureKind = watchdog ? 'watchdog' : result.terminalFailure === 'provider_failure' ? 'provider_failure'
            : result.terminalFailure === 'missing_final' && result.emptyResponseExhausted ? 'empty_response' : null;
          if (failureKind) {
            // Stay inside this runtime and the single runner claim through backoff.
            // Restart recovery can therefore see the owner even while asleep.
            const ownsRetry = () => {
              const state = snapshotMainChatGoal(sid);
              return state?.id === current.id && state.status === 'active' && canAutomaticallyResumeMainChatGoal(state)
                && state.goal === current.goal && (!abortSignal.aborted || (watchdog && watchdogAbort()))
                && !mainChatTurnCoordinator.isActive(sid) && !hasHumanWait(sid)
                && !hasNewInput(sid, turnStartedAt) && !getSessionExternalAgent(sid);
            };
            if (!ownsRetry()) return;
            const detail = watchdog ? `Goal runtime interrupted by watchdog: ${abortSignal.reason}`
              : failureKind === 'provider_failure' ? 'Provider request failed before a final answer' : 'Model returned no answer after retries';
            const failure = recordMainChatGoalRuntimeFailure(sid, current.id, detail, failureKind);
            if (!failure || failure.id !== current.id) return;
            const durable = flushSession(sid);
            const retryMs = Math.min(30_000, 1500 * 2 ** (failure.consecutiveRuntimeFailures - 1));
            const retry = durable && failure.status === 'active';
            const message = !durable ? 'Could not save the Goal checkpoint. Automatic recovery stopped.'
              : retry ? `${failure.lastReason} Continuing from saved progress in ${retryMs / 1000}s.` : failure.failureReason;
            broadcastMainChatGoalState(sid, retry ? 'continuation_scheduled' : 'runtime_failure', { goal: failure, message, reason: failureKind });
            broadcastWS({ type: 'main_chat_goal_sse', sessionId: sid, event: 'info', message });
            if (!retry) return;
            if (!isGatewayDraining()) await delayMs(retryMs);
            if (!ownsRetry() || snapshotMainChatGoal(sid)?.consecutiveRuntimeFailures !== failure.consecutiveRuntimeFailures) return;
            continue;
          }
        } catch (err: any) {
          if (abortSignal.aborted || hasHumanWait(sid) || hasNewInput(sid, turnStartedAt) || mainChatTurnCoordinator.isActive(sid) || snapshotMainChatGoal(sid)?.goal !== current.goal) return;
          const failed = recordMainChatGoalRuntimeFailure(sid, current.id, err?.message || String(err));
          broadcastMainChatGoalState(sid, 'runtime_failure', { error: err?.message || String(err), goal: failed });
          if (!failed || failed.status !== 'active') return;
          await delayMs(750);
          if (abortSignal.aborted || hasNewInput(sid, turnStartedAt) || mainChatTurnCoordinator.isActive(sid)) return;
          continue;
        } finally {
          setModelBusy(false);
          if (isGatewayDraining()) heldRuntimeId = runtimeId;
          else finishLiveRuntime(runtimeId);
        }

        const latest = snapshotMainChatGoal(sid);
        if (!latest || latest.id !== current.id || latest.status !== 'active') {
          broadcastMainChatGoalState(sid, 'runner_stopped', { reason: latest?.status || 'goal_changed' });
          return;
        }

        const toolResults = Array.isArray(result?.toolResults) ? result.toolResults : [];
        const lifecycleOnlyTools = new Set([
          'declare_plan', 'complete_plan_step', 'step_complete',
          'request_tool_category', 'switch_model', 'set_current_model',
          'tool_loop_continue', 'complete_goal', 'block_goal',
        ]);
        const successfulToolCalls = toolResults.filter((entry: any) => entry && entry.error !== true).length;
        const failedToolCalls = toolResults.filter((entry: any) => entry?.error === true).length;
        const meaningfulToolCalls = toolResults.filter((entry: any) => {
          const name = String(entry?.name || '').trim();
          return !!name && entry?.error !== true && !lifecycleOnlyTools.has(name);
        }).length;
        // Steers are mirrored into durable chat history for the normal workflow
        // UI, but they were already injected into this runtime. Only a genuinely
        // separate user turn should suppress the next autonomous goal iteration.
        const queuedUserInput = hasNewInput(sid, turnStartedAt) || mainChatTurnCoordinator.isActive(sid);
        if (queuedUserInput) {
          broadcastMainChatGoalState(sid, 'continuation_suppressed', { reason: 'user_input_queued' });
          return;
        }

        // Accepted closeouts already left the active state. Tool prose is not lifecycle authority.
        const toolStats = { successfulToolCalls, meaningfulToolCalls, failedToolCalls };
        const boundary = recordMainChatGoalContinuationBoundary(sid, latest.id, {
          ...toolStats, responseText: String(result?.text || ''),
        });
        broadcastMainChatGoalState(sid, boundary.shouldContinue ? 'continuation_scheduled' : 'continuation_suppressed', {
          reason: boundary.reason, toolStats, goal: boundary.goal,
        });
        if (!boundary.shouldContinue) return;

        if (isGatewayDraining()) continue;
        const summarized = await unlessDraining(maybeSummarizeMainChatGoal(sid, isGatewayDraining));
        if (summarized?.lastSummaryAt && summarized.goalSummaryTurn === summarized.turnsUsed) {
          broadcastMainChatGoalState(sid, 'summarized', { goal: summarized });
        }
        if (!isGatewayDraining()) await delayMs(350);
        if (hasNewInput(sid, turnStartedAt) || mainChatTurnCoordinator.isActive(sid)) return;
      }
    } finally {
      finishHeldRuntime();
      activeMainChatGoalRuns.delete(sid);
      const wake = pendingWake.get(sid);
      pendingWake.delete(sid);
      // Late work of the finished turn must not save this copy over the new owner's.
      if (handedOver) evictSessionFromCache(sid);
      const goal = wake && !handedOver && snapshotMainChatGoal(sid);
      if (wake && goal && goal.id === wake.id && goal.status === 'active' && canAutomaticallyResumeMainChatGoal(goal)
        && !hasHumanWait(sid) && !mainChatTurnCoordinator.isActive(sid) && !getSessionExternalAgent(sid) && resolveMainChatGoalPolicy().enabled) {
        startMainChatGoalRunner(sid, wake.source);
      } else if (!handedOver) broadcastMainChatGoalState(sid, 'runner_idle');
    }
  })();
}

/**
 * A user turn just ended: let the Goal carry on. A restart can leave a Goal in
 * `restarting` because the user wrote first, and nothing else would pick it up.
 */
export function continueMainChatGoalAfterUserTurn(sessionId: string): void {
  const wake = setTimeout(() => {
    if (canReviveInterruptedMainChatGoal(snapshotMainChatGoal(sessionId))
      && !activeMainChatGoalRuns.has(sessionId) && !mainChatTurnCoordinator.isActive(sessionId) && !hasHumanWait(sessionId)) {
      const { goal } = handleMainChatGoalCommand(sessionId, '/goal resume', 'startup');
      broadcastMainChatGoalState(sessionId, 'post_user_turn_resume', { goal });
    }
    if (snapshotMainChatGoal(sessionId)?.status === 'active') startMainChatGoalRunner(sessionId, 'post_user_turn');
  }, 450);
  wake.unref?.();
}

function hasNewInput(sid: string, since: number): boolean {
  // A worker receipt is model context, not another human turn. Never infer
  // this from text: a user can paste a worker transcript verbatim.
  return getSession(sid).history.some(message => message.role === 'user'
    && Number(message.timestamp || 0) > since && !isInternalBackgroundResult(message)
    && String(message.channel || '') !== 'system'
    && String(message.channelLabel || '').trim().toLowerCase() !== 'steer'
    && String((message as any).workflowPart || '').trim().toLowerCase() !== 'interruption');
}

export function resumeMainChatGoalsInterruptedForRestart(targetSessionIds?: string[]): string[] {
  const policy = resolveMainChatGoalPolicy();
  if (!policy.enabled || !policy.autoResumeOnRestart) return [];
  const resumed: string[] = [];
  const hasExplicitTargets = targetSessionIds !== undefined;
  const requested = new Set((targetSessionIds || []).map((id) => String(id || '').trim()).filter(Boolean));
  const records = hasExplicitTargets
    ? Array.from(requested).map((sessionId) => ({
        sessionId,
        current: true,
        goal: snapshotMainChatGoal(sessionId),
      }))
    : getAllMainChatGoalRecords();
  for (const record of records) {
    const goal = (record as any)?.goal || record;
    if ((record as any)?.current === false) continue;
    const sessionId = String((record as any)?.sessionId || goal?.sessionId || '').trim();
    if (requested.size > 0 && !requested.has(sessionId)) continue;
    if (!mayAutoResumeAfterRestart(goal)) continue;
    if (!sessionId || !['restarting', 'paused'].includes(String(goal?.status || ''))) continue;
    const pausedReason = String(goal?.pausedReason || goal?.paused_reason || '').toLowerCase();
    const checkpointReason = String(goal?.restartCheckpoint?.reason || '').toLowerCase();
    const checkpointPhase = String(goal?.restartCheckpoint?.phase || '').toLowerCase();
    const bootFinalized = checkpointPhase === 'boot_finalized' || checkpointPhase === 'resuming';
    if (!bootFinalized && !/gateway_restart|gateway_crash|restart|prom_apply_dev_changes/.test(`${pausedReason} ${checkpointReason}`)) continue;
    if (checkpointPhase === 'crash_recovered') {
      broadcastMainChatGoalState(sessionId, 'startup_crash_recovered', { goal });
    }
    if (activeMainChatGoalRuns.has(sessionId) || mainChatTurnCoordinator.isActive(sessionId)
      || hasHumanWait(sessionId) || getSessionExternalAgent(sessionId)) continue;
    // A previous restart checkpoint can outlive a later deliberate wait.
    if (goal.status === 'paused' && pausedReason && !/^(gateway_restart|gateway_crash|restart|prom_apply_dev_changes)\b/.test(pausedReason)) continue;
    const interruptedAt = Number(goal.restartCheckpoint?.runtimeStartedAt || goal.restartCheckpoint?.createdAt || 0);
    if (interruptedAt && hasNewInput(sessionId, interruptedAt)) continue;
    const result = handleMainChatGoalCommand(sessionId, '/goal resume', 'startup');
    if (result.goal?.status === 'active') {
      startMainChatGoalRunner(sessionId, 'startup_auto_resume');
      broadcastMainChatGoalState(sessionId, 'startup_auto_resume', { goal: result.goal });
      resumed.push(sessionId);
    }
  }
  return Array.from(new Set(resumed));
}
