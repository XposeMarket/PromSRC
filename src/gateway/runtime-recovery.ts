import {
  isInterruptedByRestart,
  isPlannedRestartCheckpointAwaitingBoot,
  getRestartInterruptEpoch,
  listDurableRuntimes,
  listInterruptedRuntimes,
  markActiveRuntimesInterrupted,
  markLocalRuntimesInterruptedForHandoff,
  markDurableRuntimeRecovered,
  type LiveRuntimeSnapshot,
} from './live-runtime-registry';
import {
  appendJournal,
  loadTask,
  saveTask,
  updateResumeContext,
  updateTaskStatus,
  type TaskRecord,
} from './tasks/task-store';
import { collectTurnFileChangesFromProcessEntries } from './file-change-summary';
import { buildDurableChatTraceFromProcessEntries } from './durable-chat-trace';
import { buildDurableCommentaryContext } from './context/commentary-context.js';
import { addMessage, flushSession, getHistory, getWorkspace } from './session';
import {
  finalizeMainChatGoalCrashRecovery,
  recordMainChatGoalInterruptedForRestart,
} from './main-chat-goals';
import { buildTaskContinuitySnapshot } from './tasks/task-continuity';
import { appendSubagentChatMessage } from './agents-runtime/subagent-chat-store';
import { broadcastWS } from './comms/broadcaster';
import { getPrometheusQuestionQueue } from './prometheus-questions';
import { formatBackgroundSpawnContinuity } from './tasks/background-spawn-continuity';

const TASK_RUNTIME_KINDS = new Set([
  'background_task',
  'subagent',
  'team_subagent',
  'proposal_execution',
]);
const CONTINUITY_SESSION_RUNTIME_KINDS = new Set(['subagent', 'team_manager', 'team_member']);
/** An interrupted manager turn older than this is left to the team's next schedule/event. */
const TEAM_MANAGER_REWAKE_MAX_AGE_MS = 24 * 60 * 60_000;

/**
 * Team managers are event-driven: a manager turn that dies with the gateway is never
 * replayed, so the team idles until its next schedule. Re-wake it once. A turn that was
 * itself a restart re-wake is not re-woken again, so a crashing turn cannot loop.
 */
function shouldRewakeTeamManager(runtime: LiveRuntimeSnapshot, now = Date.now()): boolean {
  if (runtime.kind !== 'team_manager' || !String(runtime.teamId || '').trim()) return false;
  if (runtime.recoveryData?.restartRecoveryWake === true) return false;
  const lastSeenAt = Math.max(
    Number(runtime.updatedAt || 0),
    Number(runtime.interruptedAt || 0),
    Number(runtime.startedAt || 0),
  );
  return lastSeenAt > 0 && now - lastSeenAt <= TEAM_MANAGER_REWAKE_MAX_AGE_MS;
}

export interface HotRestartMainChatRecovery {
  sessionId: string;
  runtimeIds: string[];
  source?: string;
  chatId?: number;
  userId?: number;
  interruptedAt: number;
  plannedRestartTool?: string;
  summary: string;
}

const crashRecoveredMainChatGoalSessionIds = new Set<string>();
const MAX_AUTOMATIC_MAIN_CHAT_RECOVERY_ATTEMPTS = 2;

function automaticMainChatRecoveryAttempts(runtime: Pick<LiveRuntimeSnapshot, 'recoveryData'>): number {
  const raw = Number(runtime.recoveryData?.restartRecoveryAttempts || 0);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

/**
 * A crash-interrupted main-chat turn gets a short first retry when it is the
 * only turn waiting to recover and has not been auto-recovered before. Repeat
 * attempts and multi-turn backlogs keep the long cool-down, and the hard
 * MAX_AUTOMATIC_MAIN_CHAT_RECOVERY_ATTEMPTS cap still prevents crash loops.
 */
export function isFirstLoneCrashRetry(
  runtime: Pick<LiveRuntimeSnapshot, 'kind' | 'recoveryData'>,
  queuedTurns: number,
): boolean {
  return runtime?.kind === 'main_chat'
    && queuedTurns <= 1
    && automaticMainChatRecoveryAttempts(runtime) === 0;
}

function pauseAutomaticMainChatRecovery(runtime: LiveRuntimeSnapshot, reason = 'recovery_attempt_limit'): void {
  const sessionId = String(runtime.sessionId || '').trim();
  const attempts = automaticMainChatRecoveryAttempts(runtime);
  const toolName = String(runtime.checkpoint?.toolName || '').trim();
  if (sessionId) {
    const content = [
      `Automatic recovery paused after ${attempts} repeated gateway restart attempt${attempts === 1 ? '' : 's'} for this turn.`,
      toolName ? `The last checkpointed tool was ${toolName}.` : '',
      'The checkpoint is preserved. Retry this turn manually after the gateway is stable.',
    ].filter(Boolean).join(' ');
    const recent = getHistory(sessionId, 12);
    const alreadyPresent = recent.some((message) =>
      message.role === 'assistant'
      && message.messageKind === 'restart_status'
      && String(message.content || '').includes('Automatic recovery paused after')
    );
    if (!alreadyPresent) {
      addMessage(sessionId, {
        role: 'assistant',
        messageKind: 'restart_status',
        content,
        timestamp: Date.now(),
        channel: runtime.source as any,
        channelLabel: 'Runtime Recovery',
      } as any, {
        disableCompactionCheck: true,
        disableMemoryFlushCheck: true,
      });
      flushSession(sessionId);
    }
  }
  markDurableRuntimeRecovered(runtime.id, 'interrupted', {
    recovery: 'chat_recovery_paused',
    recoveryAttempts: attempts,
    reason,
    sessionId: runtime.sessionId,
    pausedAt: Date.now(),
  });
  console.warn(`[RuntimeRecovery] Paused automatic recovery for ${sessionId || runtime.id} after ${attempts} attempt(s).`);
}

export function consumeCrashRecoveredMainChatGoalSessionIds(): string[] {
  const sessionIds = Array.from(crashRecoveredMainChatGoalSessionIds);
  crashRecoveredMainChatGoalSessionIds.clear();
  return sessionIds;
}

function isTaskRuntime(runtime: LiveRuntimeSnapshot): boolean {
  // background_agent runtimes carry a bg_* taskId for steering identity only; they are not formal tasks.
  if (String(runtime.kind || '') === 'background_agent') return false;
  return !!runtime.taskId || TASK_RUNTIME_KINDS.has(String(runtime.kind || ''));
}

function isContinuitySessionRuntime(runtime: LiveRuntimeSnapshot): boolean {
  return CONTINUITY_SESSION_RUNTIME_KINDS.has(String(runtime.kind || ''))
    && !!String(runtime.sessionId || '').trim();
}

function mirrorSessionCheckpointToAgentChat(runtime: LiveRuntimeSnapshot): void {
  const agentId = String(runtime.agentId || '').trim();
  const sessionId = String(runtime.sessionId || '').trim();
  if (!agentId || !sessionId) return;
  const checkpoint = getHistory(sessionId, 1).find((message: any) => message.role === 'assistant');
  if (!checkpoint) return;
  appendSubagentChatMessage(agentId, {
    id: `runtime_recovery_${runtime.id}`,
    role: 'agent',
    content: String(checkpoint.content || '').trim() || '[Interrupted runtime checkpoint preserved.]',
    commentaryContext: checkpoint.commentaryContext,
    visibleReasoningSummary: checkpoint.visibleReasoningSummary,
    processEntries: checkpoint.processEntries,
    liveTraceEntries: checkpoint.liveTraceEntries,
    metadata: {
      source: 'runtime_recovery',
      runtimeId: runtime.id,
      interrupted: true,
      commentaryContext: checkpoint.commentaryContext,
      visibleReasoningSummary: checkpoint.visibleReasoningSummary,
      processEntries: checkpoint.processEntries,
      liveTraceEntries: checkpoint.liveTraceEntries,
    },
  });
}

// True only for a main-chat turn that EXPLICITLY owns its restart, i.e. the turn
// itself called gateway_restart / prom_apply_dev_changes.
//
// This must use the same ownership test as deferred-queue admission. The broader
// `plannedRestartToolName()` also accepts a bare `interruptReason`, but startup
// recovery defaults that field to 'gateway_restart' for ANY runtime it finds
// interrupted - including supervisor crash recovery, where nothing was planned.
// Classifying those as planned would hand crash recovery the short planned-restart
// cooldown, which exists precisely to avoid recreating a CPU-bound backlog.
export function isPlannedMainChatRestartRuntime(runtime: LiveRuntimeSnapshot): boolean {
  return runtime?.kind === 'main_chat' && !!explicitlyOwnedMainChatRestartToolName(runtime);
}


function plannedRestartToolName(runtime: LiveRuntimeSnapshot): string | undefined {
  const candidates = [
    runtime.checkpoint?.toolName,
    runtime.interruptReason,
    runtime.recoveryData?.interruptReason,
    runtime.recoveryData?.restartTrigger,
    runtime.recoveryData?.plannedRestartTool,
  ].map((value) => String(value || '').trim()).filter(Boolean);
  for (const toolName of candidates) {
    if (toolName === 'gateway_restart') return toolName;
    if (toolName === 'prom_apply_dev_changes') return toolName;
    if (/^(prom_)?dev_.*apply/i.test(toolName)) return toolName;
    if (/^(apply_)?dev_source_(changes|edit|patch)$/i.test(toolName)) return toolName;
  }
  return undefined;
}

function explicitlyOwnedMainChatRestartToolName(runtime: LiveRuntimeSnapshot): string | undefined {
  const candidates = [
    runtime.checkpoint?.toolName,
    runtime.recoveryData?.restartTrigger,
    runtime.recoveryData?.plannedRestartTool,
  ].map((value) => String(value || '').trim()).filter(Boolean);
  for (const toolName of candidates) {
    if (toolName === 'gateway_restart' || toolName === 'prom_apply_dev_changes') return toolName;
    if (/^(prom_)?dev_.*apply/i.test(toolName)) return toolName;
    if (/^(apply_)?dev_source_(changes|edit|patch)$/i.test(toolName)) return toolName;
  }
  return undefined;
}

function taskOwnedRestartToolName(runtime: LiveRuntimeSnapshot): string | undefined {
  const checkpointTool = String(runtime.checkpoint?.toolName || '').trim();
  if (checkpointTool === 'gateway_restart' || checkpointTool === 'prom_apply_dev_changes') {
    return checkpointTool;
  }
  return undefined;
}

function isPlainGatewayRestartTask(task: TaskRecord): boolean {
  const text = `${task.title || ''} ${task.prompt || ''}`.toLowerCase().replace(/\s+/g, ' ').trim();
  if (!/\b(restart|reboot)\b.*\b(gateway|prometheus|server)\b|\b(gateway|prometheus|server)\b.*\b(restart|reboot)\b/.test(text)) return false;
  return !/\b(build|compile|update|upgrade|apply|edit|change|fix|install|deploy|then|afterwards?|after that|and then|verify files?|run tests?)\b/.test(text);
}

/**
 * Bridge used by the chat router to mirror a restart suspension/resumption into
 * the durable main-chat stream. It is registered at startup so this module does
 * not need a circular import of the router.
 */
type RestartContinuityEmitter = (payload: Record<string, any>) => void;
let _emitRestartContinuity: RestartContinuityEmitter | undefined;

export function registerRestartContinuityEmitter(emitter: RestartContinuityEmitter | undefined): void {
  _emitRestartContinuity = emitter;
}

/**
 * A planned mid-turn restart must not look like a dropped connection. Emitting
 * the suspension before shutdown lets attached clients keep the assistant turn,
 * its activity stream, and the busy composer open across the process swap.
 */
function announceRestartContinuitySuspended(runtime: LiveRuntimeSnapshot, reason: string): void {
  const sessionId = String(runtime.sessionId || '').trim();
  if (!sessionId) return;
  // Only a self-triggered restart is a true suspension. A crash keeps the old
  // explicit-interruption treatment so the user still learns something broke.
  if (!plannedRestartToolName(runtime)) return;
  const payload = {
    sessionId,
    phase: 'suspended' as const,
    reason,
    priorRuntimeId: runtime.id,
    clientRequestId: String(runtime.clientRequestId || runtime.recoveryData?.clientRequestId || '').trim() || undefined,
    plannedRestartTool: plannedRestartToolName(runtime),
    at: Date.now(),
  };
  try { _emitRestartContinuity?.(payload); } catch {}
  try {
    broadcastWS({ type: 'restart_continuity', ...payload });
  } catch {}
}

type RestartCheckpointPhase = 'initiated' | 'recovered';
type RestartCheckpointTextOptions = {
  includeProcessPacket?: boolean;
};

function compactCheckpointValue(value: unknown, max = 700): string {
  const text = typeof value === 'string'
    ? value
    : value && typeof value === 'object'
      ? JSON.stringify(value)
      : String(value ?? '');
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, Math.max(0, max - 3))}...` : clean;
}

function formatCheckpointProcessPacket(runtime: LiveRuntimeSnapshot): string[] {
  const checkpoint = runtime.checkpoint || {};
  const rawProcessEntries = Array.isArray(checkpoint.processEntries) ? checkpoint.processEntries : [];
  const entries = rawProcessEntries
    .filter((entry) => entry && typeof entry === 'object')
    .slice(-18);
  const lines: string[] = [];
  if (checkpoint.args) lines.push(`Last tool args: ${compactCheckpointValue(checkpoint.args, 900)}`);
  if (checkpoint.result) lines.push(`Last tool result: ${compactCheckpointValue(checkpoint.result, 1100)}`);
  if (checkpoint.thinkingTail) {
    lines.push('Recent reasoning/thinking tail:');
    lines.push(compactCheckpointValue(checkpoint.thinkingTail, 1400));
  }
  if (checkpoint.narrationTail) {
    lines.push('Recent visible commentary tail:');
    lines.push(compactCheckpointValue(checkpoint.narrationTail, 2400));
  }
  if (entries.length) {
    lines.push('Recent runtime process/tool log:');
    for (const entry of entries) {
      const type = String(entry.type || entry.event || 'info').toUpperCase();
      const toolName = compactCheckpointValue(entry.extra?.toolName || entry.toolName || '', 80);
      const content = compactCheckpointValue(entry.content || entry.text || entry.message || entry.result || '', 500);
      if (!content && !toolName) continue;
      lines.push(`- [${type}]${toolName ? ` ${toolName}:` : ''} ${content}`.trim());
    }
  }
  return lines.slice(0, 28);
}

function buildCheckpointText(
  runtime: LiveRuntimeSnapshot,
  reason: string,
  phase: RestartCheckpointPhase = 'initiated',
  opts: RestartCheckpointTextOptions = {},
): string {
  const plannedTool = plannedRestartToolName(runtime);
  const includeProcessPacket = opts.includeProcessPacket !== false;
  const processPacket = includeProcessPacket ? formatCheckpointProcessPacket(runtime) : [];
  const backgroundContinuity = formatBackgroundSpawnContinuity(runtime.sessionId || '', Number(runtime.recoveryData?.rootStartedAt || runtime.startedAt || 0) - 60_000);
  if (plannedTool) {
    if (phase === 'recovered') {
      // "Back online" used to be asserted as soon as the process booted, even
      // with zero app windows reconnected. Report what is actually known.
      let clients = -1;
      try {
        clients = (require('./comms/broadcaster') as typeof import('./comms/broadcaster')).getWebSocketClientCount();
      } catch {}
      const clientLine = clients > 0
        ? `Gateway restart successful. Prometheus is back online (${clients} app client${clients === 1 ? '' : 's'} connected).`
        : 'Gateway process restarted. App clients had not reconnected yet when this turn resumed; they receive a history replay when they reconnect. Verify the UI/health yourself before telling the user it is back.';
      return [
        '[Hot restart checkpoint: planned by this chat]',
        clientLine,
        'This is a continuation of the same in-flight turn, not a fresh user request.',
        'Use the preserved process/tool context below as authoritative progress. Do not repeat steps already recorded as completed or successful.',
        'The gateway restart that resumed this turn is already complete. Do not call gateway_restart or repeat the original restart step unless new post-recovery work genuinely requires another restart.',
        backgroundContinuity,
        '',
        ...processPacket,
      ].join('\n');
    }
    return [
      '[Hot restart checkpoint: planned by this chat]',
      'Gateway Restart Initiated',
      '',
      `Restart trigger: ${plannedTool}`,
      'Prometheus called this restart tool from this chat.',
      backgroundContinuity,
      includeProcessPacket ? '' : 'Detailed recovery context was saved internally.',
      '',
      ...processPacket,
    ].join('\n');
  }

  const lines = [
    '[Interrupted by gateway restart]',
    `Runtime: ${runtime.label || runtime.kind}`,
    runtime.detail ? `Work: ${runtime.detail}` : '',
    `Reason: ${reason}`,
    runtime.checkpoint?.event ? `Last event: ${runtime.checkpoint.event}` : '',
    runtime.checkpoint?.message ? `Last progress: ${String(runtime.checkpoint.message).slice(0, 1000)}` : '',
    runtime.checkpoint?.toolName ? `Last tool: ${runtime.checkpoint.toolName}` : '',
    backgroundContinuity,
    ...processPacket,
    '',
    includeProcessPacket
      ? 'Prometheus saved this checkpoint before shutdown. Continue from the latest known progress instead of restarting completed work.'
      : 'Prometheus saved a checkpoint before shutdown. The replacement gateway will automatically continue this turn from the latest known progress.',
  ].filter(Boolean);
  return lines.join('\n');
}

function addCheckpointMessageToSession(runtime: LiveRuntimeSnapshot, reason: string, phase: RestartCheckpointPhase = 'initiated'): void {
  if (!runtime.sessionId) return;
  const content = buildCheckpointText(runtime, reason, phase, { includeProcessPacket: false });
  const recoveryPacket = buildCheckpointText(runtime, reason, phase, { includeProcessPacket: true });
  const recent = getHistory(runtime.sessionId, 8);
  const alreadyPresent = recent.some((msg) =>
    msg.role === 'assistant' && String(msg.content || '').trim() === content.trim()
  );
  if (alreadyPresent) return;
  const rawProcessEntries = Array.isArray(runtime.checkpoint?.processEntries)
    ? runtime.checkpoint.processEntries
    : [];
  const workStartedAt = Number(runtime.startedAt || 0) || Date.now();
  const workEndedAt = Number(runtime.interruptedAt || runtime.updatedAt || Date.now()) || Date.now();
  const processEntries = rawProcessEntries
    .filter((entry) => entry && typeof entry === 'object')
    .slice(-250);
  if (String(runtime.checkpoint?.narrationTail || '').trim()) {
    processEntries.push({
      ts: new Date(workEndedAt).toLocaleTimeString(),
      type: 'think',
      actor: 'Prom',
      content: String(runtime.checkpoint?.narrationTail || '').slice(-12_000),
      extra: {
        source: 'agent_thought',
        event: 'token_narration_boundary',
        visibility: 'user',
        reasoningKind: 'full_thought',
      },
    });
  }
  const processToolLog = processEntries.length
    ? processEntries.map((entry: any) => {
      const type = String(entry.type || 'info').toUpperCase();
      const text = String(entry.content || entry.text || entry.message || entry.result || '').trim();
      const toolName = String(entry.extra?.toolName || entry.toolName || '').trim();
      return `[${type}]${toolName ? ` ${toolName}:` : ''} ${text}`.trim();
    }).join('\n')
    : undefined;
  const toolLog = [recoveryPacket, processToolLog].filter(Boolean).join('\n\n');
  const liveTraceEntries = Array.isArray(runtime.checkpoint?.liveTraceEntries) && runtime.checkpoint.liveTraceEntries.length > 0
    ? runtime.checkpoint.liveTraceEntries.slice(-320)
    : buildDurableChatTraceFromProcessEntries(processEntries);
  const commentaryContext = buildDurableCommentaryContext({
    processEntries,
    liveTraceEntries,
    visibleReasoningSummary: runtime.checkpoint?.narrationTail,
  });
  const workspacePath = getWorkspace(runtime.sessionId) || process.cwd();
  const fileChanges = collectTurnFileChangesFromProcessEntries(processEntries, workspacePath, {
    sinceMs: Number(runtime.recoveryData?.rootStartedAt || runtime.startedAt || 0) || undefined,
  });
  // A self-triggered mid-turn restart is a suspension of the SAME turn, so the
  // checkpoint exists for durable recovery evidence only. Tagging it lets every
  // client fold it into the turn it belongs to instead of rendering a bubble.
  const plannedContinuityCheckpoint = runtime.kind === 'main_chat' && !!plannedRestartToolName(runtime);
  addMessage(runtime.sessionId, {
    role: 'assistant',
    messageKind: runtime.kind === 'main_chat_goal'
      ? 'goal_restart_checkpoint'
      : plannedContinuityCheckpoint ? 'restart_checkpoint' : undefined,
    restartContinuity: plannedContinuityCheckpoint
      ? { phase: 'suspended', priorRuntimeId: runtime.id, reason }
      : undefined,
    activeRunKind: runtime.kind === 'main_chat_goal' ? 'main_chat_goal' : undefined,
    goalId: runtime.checkpoint?.goalId,
    goalTurnNumber: runtime.checkpoint?.goalTurnNumber,
    goalIterationNumber: runtime.checkpoint?.goalIterationNumber,
    goalTurnId: runtime.checkpoint?.goalTurnId,
    content,
    timestamp: workEndedAt,
    workStartedAt,
    workEndedAt,
    workDurationMs: Math.max(0, workEndedAt - workStartedAt),
    channel: runtime.source as any,
    channelLabel: runtime.source || 'system',
    processEntries: processEntries.length ? processEntries : undefined,
    liveTraceEntries,
    commentaryContext: commentaryContext || undefined,
    visibleReasoningSummary: String(runtime.checkpoint?.narrationTail || '').trim().slice(-4_000) || undefined,
    toolLog: toolLog || undefined,
    fileChanges: fileChanges || undefined,
  }, {
    disableCompactionCheck: true,
    disableMemoryFlushCheck: true,
  });
  flushSession(runtime.sessionId);
}

function addCrashRecoveryMessageToSession(runtime: LiveRuntimeSnapshot, reason: string): boolean {
  const sessionId = String(runtime.sessionId || '').trim();
  if (!sessionId) return false;
  const goal = finalizeMainChatGoalCrashRecovery(sessionId, {
    reason,
    recoveredAt: Date.now(),
  });
  if (!goal || goal.restartCheckpoint?.phase !== 'crash_recovered') return false;

  const touchedFiles = goal.restartCheckpoint.touchedFiles || [];
  const checkpointFiles = goal.restartCheckpoint.affectedFiles || [];
  const devEditId = goal.restartCheckpoint.devEditId;
  const content = [
    'The gateway restarted unexpectedly while this goal was still editing.',
    'The partial work was preserved, but the changes were not yet verified, applied, or confirmed live.',
    devEditId ? `Prometheus will resume the existing dev edit (${devEditId}) instead of creating a duplicate.` : '',
    touchedFiles.length
      ? `Before editing further, Prometheus will reread the files known to have been touched: ${touchedFiles.join(', ')}.`
      : checkpointFiles.length
        ? `Partial edits may exist. Before any further mutation, Prometheus will reread the checkpoint file list: ${checkpointFiles.join(', ')}.`
        : 'Partial edits may exist. Before any further mutation, Prometheus will reread the relevant source and persisted work state.',
    'Resuming the same goal from its crash-recovery checkpoint.',
  ].filter(Boolean).join('\n');
  const recent = getHistory(sessionId, 12);
  const alreadyPresent = recent.some((message) =>
    message.role === 'assistant'
    && message.messageKind === 'restart_status'
    && String(message.content || '').trim() === content
  );
  if (!alreadyPresent) {
    addMessage(sessionId, {
      role: 'assistant',
      messageKind: 'restart_status',
      activeRunKind: 'main_chat_goal',
      goalId: goal.id,
      goalTurnNumber: goal.restartCheckpoint.turnNumber,
      content,
      timestamp: Date.now(),
      channel: runtime.source as any,
      channelLabel: runtime.source || 'system',
      processEntries: [{
        ts: new Date().toLocaleTimeString(),
        type: 'warning',
        actor: 'Runtime Recovery',
        content,
        extra: {
          packetType: 'main_chat_goal_crash_recovery',
          restartReason: reason,
          devEditId,
          touchedFiles,
          checkpointFiles,
        },
      }],
    }, {
      disableCompactionCheck: true,
      disableMemoryFlushCheck: true,
    });
  }
  flushSession(sessionId);
  crashRecoveredMainChatGoalSessionIds.add(sessionId);
  return true;
}

function pauseMainChatGoalRuntimeForRestart(runtime: LiveRuntimeSnapshot, reason: string): void {
  if (runtime.kind !== 'main_chat' && runtime.kind !== 'main_chat_goal') return;
  if (!runtime.sessionId) return;
  if (runtime.kind !== 'main_chat_goal' && String(runtime.source || '') !== 'goal' && !/main chat goal/i.test(String(runtime.label || ''))) return;
  recordMainChatGoalInterruptedForRestart(runtime.sessionId, reason, Number(runtime.startedAt || 0));
}

function pauseTaskForRestart(task: TaskRecord, runtime: LiveRuntimeSnapshot, reason: string): void {
  const current = loadTask(task.id) || task;
  if (current.status === 'complete' || current.status === 'failed') return;
  const checkpoint = buildCheckpointText(runtime, reason);
  const checkpointProcessEntries = [
    ...(Array.isArray(current.resumeContext?.processEntries) ? current.resumeContext.processEntries : []),
    ...(Array.isArray(runtime.checkpoint?.processEntries) ? runtime.checkpoint.processEntries : []),
  ].slice(-320);
  const checkpointLiveTraceEntries = [
    ...(Array.isArray(current.resumeContext?.liveTraceEntries) ? current.resumeContext.liveTraceEntries : []),
    ...(Array.isArray(runtime.checkpoint?.liveTraceEntries) ? runtime.checkpoint.liveTraceEntries : []),
  ].slice(-320);
  const narrationTail = String(runtime.checkpoint?.narrationTail || '').trim();
  if (narrationTail) {
    checkpointProcessEntries.push({
      type: 'preamble',
      text: narrationTail.slice(-4_000),
      content: narrationTail.slice(-4_000),
      extra: { source: 'agent_thought', visibility: 'user', event: 'token_narration_boundary' },
    });
  }
  const continuity = buildTaskContinuitySnapshot({
    task: current,
    sessionId: `task_${current.id}`,
    status: 'aborted',
    processEntries: checkpointProcessEntries,
    liveTraceEntries: checkpointLiveTraceEntries,
    visibleReasoningSummary: narrationTail || current.resumeContext?.visibleReasoningSummary,
    resultText: runtime.checkpoint?.result || runtime.checkpoint?.message,
    abortReason: reason,
  });
  updateResumeContext(current.id, {
    commentaryContext: continuity.commentaryContext || current.resumeContext?.commentaryContext,
    visibleReasoningSummary: continuity.visibleReasoningSummary,
    processEntries: continuity.processEntries,
    liveTraceEntries: continuity.liveTraceEntries,
    lastTurnPacket: continuity.packet,
    onResumeInstruction: [
      current.resumeContext?.onResumeInstruction,
      checkpoint,
      'Resume from the persisted task journal and resumeContext. Do not repeat completed steps unless verification requires it.',
    ].filter(Boolean).join('\n\n'),
  });
  updateTaskStatus(current.id, 'paused', {
    pauseReason: 'gateway_restart',
    pausedAt: Date.now(),
    pausedAtStepIndex: current.currentStepIndex,
  });
  appendJournal(current.id, {
    type: 'pause',
    content: `Paused for gateway restart. Runtime ${runtime.id} was interrupted and context was preserved.`,
    detail: JSON.stringify({ runtimeId: runtime.id, kind: runtime.kind, checkpoint: runtime.checkpoint || null }).slice(0, 6000),
  });
}

export function prepareActiveRuntimesForGatewayShutdown(reason = 'gateway_shutdown'): LiveRuntimeSnapshot[] {
  return finalizeInterruptedRuntimesForRestart(markActiveRuntimesInterrupted(reason), reason);
}

/**
 * Warm handoff: interrupt only the runtimes that asked for this restart (they
 * must resume on the replacement's new code) and leave every other runtime
 * running in this process until it finishes on its own.
 */
export function prepareInitiatingRuntimesForGatewayHandoff(
  reason: string,
  isInitiating: (runtime: LiveRuntimeSnapshot) => boolean,
): LiveRuntimeSnapshot[] {
  return finalizeInterruptedRuntimesForRestart(markLocalRuntimesInterruptedForHandoff(reason, isInitiating), reason);
}

function finalizeInterruptedRuntimesForRestart(interrupted: LiveRuntimeSnapshot[], reason: string): LiveRuntimeSnapshot[] {
  for (const runtime of interrupted) {
    try {
      if (isTaskRuntime(runtime) && runtime.taskId) {
        const task = loadTask(runtime.taskId);
        if (task) pauseTaskForRestart(task, runtime, reason);
        continue;
      }

      if (isContinuitySessionRuntime(runtime)) {
        addCheckpointMessageToSession(runtime, reason);
        mirrorSessionCheckpointToAgentChat(runtime);
        continue;
      }

      if ((runtime.kind === 'main_chat' || runtime.kind === 'main_chat_goal') && runtime.sessionId) {
        pauseMainChatGoalRuntimeForRestart(runtime, reason);
        // A planned mid-turn restart is a suspension, not an ending. Tell every
        // attached client to hold the streaming turn open before this process
        // exits, so the socket drop reads as a pause instead of a failure.
        if (runtime.kind === 'main_chat') announceRestartContinuitySuspended(runtime, reason);
        if (runtime.kind === 'main_chat') addCheckpointMessageToSession(runtime, reason);
      }
    } catch (err: any) {
      console.warn('[runtime-recovery] Failed to prepare runtime for shutdown:', runtime.id, err?.message || err);
    }
  }
  return interrupted;
}

/**
 * Crash-loop guard for task auto-resume. Main chat caps automatic replays at
 * two; formal tasks had no cap, so a task that itself kills the gateway (OOM,
 * native crash) was auto-resumed on every boot forever. Planned restarts the
 * task asked for (gateway_restart / prom_apply_dev_changes) are expected
 * boundaries and do not count; only unplanned interruptions do.
 */
export const MAX_TASK_CRASH_AUTO_RESUMES = 2;

export function countTaskCrashAutoResumes(task: Pick<TaskRecord, 'journal'>): number {
  const journal = Array.isArray((task as any)?.journal) ? (task as any).journal : [];
  return journal.filter((entry: any) => entry?.type === 'resume'
    && /^Auto-resumed after gateway (crash|interruption)/.test(String(entry?.content || ''))).length;
}

export function isUnplannedTaskInterruption(runtime: LiveRuntimeSnapshot): boolean {
  if (taskOwnedRestartToolName(runtime)) return false;
  const reason = String(runtime.interruptReason || runtime.recoveryData?.interruptReason || '').toLowerCase();
  // Signal shutdowns, planned restarts and handoffs are deliberate; anything
  // else (or no recorded reason at all) means the process died under the task.
  return !/^(gateway_restart|gateway_shutdown|signal_|handoff|planned)/.test(reason);
}

function shouldAutoResumeTask(task: TaskRecord, runtime: LiveRuntimeSnapshot): boolean {
  if (task.status !== 'paused') return false;
  if (task.pauseReason !== 'gateway_restart') return false;
  if (task.pendingClarificationQuestion) return false;
  if (isUnplannedTaskInterruption(runtime) && countTaskCrashAutoResumes(task) >= MAX_TASK_CRASH_AUTO_RESUMES) {
    console.warn(`[RuntimeRecovery] Task ${task.id} was interrupted by ${MAX_TASK_CRASH_AUTO_RESUMES}+ unplanned gateway exits; leaving it paused for manual resume (possible crash loop).`);
    return false;
  }
  // A task that intentionally crossed a restart boundary or explicitly carries
  // the normal restart-safe "resume" policy must continue on the replacement
  // gateway. Pending clarification and do_not_resume remain hard stops.
  return !!taskOwnedRestartToolName(runtime)
    || runtime.recoveryPolicy === 'resume'
    || process.env.PROMETHEUS_AUTO_RESUME_INTERRUPTED_TASKS === '1';
}

function runtimeTimestamp(runtime: LiveRuntimeSnapshot): number {
  return Number(runtime.interruptedAt || runtime.updatedAt || runtime.startedAt || 0);
}

function runtimeRestartEpoch(runtime: LiveRuntimeSnapshot): number {
  return Number(runtime.recoveryData?.restartEpoch || 0);
}

// Resolve the epoch of the restart we're recovering from. In the process that did
// the shutdown, getRestartInterruptEpoch() holds it. In a freshly-launched process
// (normal restart), that's 0, so we derive it from the durable ledger: the most
// recent restartEpoch stamped on any not-yet-recovered runtime IS this restart.
// This is what lets us exclude runtimes that were paused/failed before the restart
// (no restartEpoch stamp) and stale records from older crashes (lower epoch).
function resolveActiveRestartEpoch(): number {
  const live = getRestartInterruptEpoch();
  if (live > 0) return live;
  let max = 0;
  for (const runtime of listDurableRuntimes()) {
    const rd = runtime.recoveryData || {};
    // A planned-restart checkpoint is marked 'chat_checkpointed' by startup
    // runtime-recovery BEFORE BOOT runs, precisely because BOOT owns resuming it.
    // Skipping it here would make this scan return 0 for the exact restart we are
    // recovering from, and `isMainChatHotRestartRecoveryCandidate()` would then
    // reject every candidate on `sinceEpoch <= 0` - silently dropping the turn.
    if ((rd.recoveredAt || rd.recovery) && !isPlannedRestartCheckpointAwaitingBoot(runtime)) continue;
    const epoch = runtimeRestartEpoch(runtime);
    if (epoch > max) max = epoch;
  }
  return max;
}

function isMainChatHotRestartRecoveryCandidate(runtime: LiveRuntimeSnapshot, sinceEpoch = 0): boolean {
  if ((runtime.kind !== 'main_chat' && runtime.kind !== 'main_chat_goal') || !runtime.sessionId) return false;
  // Only main-chat runtimes this restart actually interrupted.
  if (isInterruptedByRestart(runtime, sinceEpoch)) return true;
  // The explicit shutdown-marked checkpoint path also counts, but only when it
  // belongs to this restart epoch (else it's a stale/older checkpoint).
  const recovery = String(runtime.recoveryData?.recovery || '').trim();
  if (recovery !== 'chat_checkpointed') return false;
  // No interrupted runtime from this shutdown means there is no restart
  // recovery epoch. An older checkpoint must not manufacture BOOT work.
  if (sinceEpoch <= 0) return false;
  return runtimeRestartEpoch(runtime) >= sinceEpoch;
}

function numberOrUndefined(value: unknown): number | undefined {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function stringOrUndefined(value: unknown): string | undefined {
  const s = String(value || '').trim();
  return s || undefined;
}

function formatRuntimeLastProgress(runtime: LiveRuntimeSnapshot, maxLen = 180): string {
  if (runtime.checkpoint?.toolName) return `last tool: ${runtime.checkpoint.toolName}`;
  if (runtime.checkpoint?.message) return `last progress: ${String(runtime.checkpoint.message).slice(0, maxLen)}`;
  if (runtime.detail) return `work: ${String(runtime.detail).slice(0, maxLen)}`;
  return '';
}

export function listHotRestartMainChatRecoveries(maxAgeMs = 30 * 60_000, sinceMs = 0): HotRestartMainChatRecovery[] {
  const cutoff = Math.max(Date.now() - Math.max(60_000, maxAgeMs), Number(sinceMs || 0));
  const restartEpoch = resolveActiveRestartEpoch();
  const runtimes = listDurableRuntimes()
    .filter((runtime) => isMainChatHotRestartRecoveryCandidate(runtime, restartEpoch))
    .filter((runtime) => runtimeTimestamp(runtime) >= cutoff)
    .sort((a, b) => runtimeTimestamp(b) - runtimeTimestamp(a));

  const bySession = new Map<string, { runtimes: LiveRuntimeSnapshot[] }>();
  for (const runtime of runtimes) {
    const sessionId = String(runtime.sessionId || '').trim();
    if (!sessionId) continue;
    const entry = bySession.get(sessionId) || { runtimes: [] };
    entry.runtimes.push(runtime);
    bySession.set(sessionId, entry);
  }

  return Array.from(bySession.entries())
    .map(([sessionId, entry]) => {
      const ordered = entry.runtimes.sort((a, b) => runtimeTimestamp(b) - runtimeTimestamp(a));
      const latest = ordered[0];
      const latestRecovery = latest?.recoveryData || {};
      const latestOrigin = latestRecovery.origin || {};
      const source = stringOrUndefined(latest?.source || latestOrigin.channel || latestOrigin.source);
      const chatId = numberOrUndefined(latest?.chatId ?? latestRecovery.chatId ?? latestOrigin.chatId);
      const userId = numberOrUndefined(latestRecovery.userId ?? latestOrigin.userId);
      const plannedRestartTool = ordered.map(plannedRestartToolName).find(Boolean);
      const lines = ordered.slice(0, 4).map((runtime) => {
        const last = formatRuntimeLastProgress(runtime);
        const recovery = String(runtime.recoveryData?.recovery || '').trim();
        const plannedTool = plannedRestartToolName(runtime);
        const status = plannedTool
          ? `planned restart boundary from ${plannedTool}`
          : (recovery ? `recovery=${recovery}` : 'checkpoint saved');
        return `- main_chat runtime ${runtime.id} (${status})${last ? `; ${last}` : ''}`;
      });
      if (ordered.length > 4) lines.push(`- ${ordered.length - 4} more interrupted main-chat runtime(s) for this session.`);
      if (plannedRestartTool) {
        lines.push('Treat this as the expected result of the chat-triggered restart/apply tool, not as work that needs a resume question.');
      }
      return {
        sessionId,
        runtimeIds: ordered.map((runtime) => runtime.id),
        source,
        chatId,
        userId,
        interruptedAt: runtimeTimestamp(latest),
        plannedRestartTool,
        summary: lines.join('\n'),
      };
    })
    .sort((a, b) => b.interruptedAt - a.interruptedAt);
}

export function buildHotRestartRecoverySummary(maxAgeMs = 30 * 60_000, sinceMs = 0, opts: { currentSessionId?: string } = {}): string {
  const cutoff = Math.max(Date.now() - Math.max(60_000, maxAgeMs), Number(sinceMs || 0));
  const restartEpoch = resolveActiveRestartEpoch();
  const currentSessionId = String(opts.currentSessionId || '').trim();

  // Only runtimes THIS restart actually interrupted. Pre-paused/failed work and
  // stale records from older crashes (no matching restartEpoch stamp) are excluded.
  const runtimes = listDurableRuntimes()
    .filter((runtime) => isInterruptedByRestart(runtime, restartEpoch) || isMainChatHotRestartRecoveryCandidate(runtime, restartEpoch))
    .filter((runtime) => runtimeTimestamp(runtime) >= cutoff)
    .sort((a, b) => runtimeTimestamp(b) - runtimeTimestamp(a));

  if (!runtimes.length) return '(No work was interrupted by this restart.)';

  // Split task jobs (resume candidates) from interrupted chat threads.
  const taskLines: string[] = [];
  const otherChatThreads = new Map<string, { label: string; last: string; planned?: string }>();

  for (const runtime of runtimes) {
    const recovery = String(runtime.recoveryData?.recovery || '').trim();
    const label = String(runtime.label || runtime.kind || 'runtime').trim();
    const kind = String(runtime.kind || 'runtime');
    const last = formatRuntimeLastProgress(runtime, 140);
    if (runtime.taskId && kind !== 'background_agent') {
      const task = loadTask(runtime.taskId);
      const status = task ? `${task.status}${task.pauseReason ? `/${task.pauseReason}` : ''}` : 'missing_task';
      const team = task?.teamSubagent ? ` team=${task.teamSubagent.teamId} agent=${task.teamSubagent.agentId}` : '';
      const resumeHint = recovery === 'task_auto_resumed'
        ? 'auto-resumed'
        : `paused by this restart; ask before resuming. Resume command: task_control(action:"resume", task_id:"${runtime.taskId}")`;
      taskLines.push(`- ${kind}: ${label} (${runtime.taskId})${team}; status=${status}; ${resumeHint}${last ? `; ${last}` : ''}`);
    } else if ((runtime.kind === 'main_chat' || runtime.kind === 'main_chat_goal') && runtime.sessionId) {
      const sessionId = String(runtime.sessionId).trim();
      // The chat we're currently restarting INTO is handled by the live restart
      // confirmation, not listed as an "other thread to go back to".
      if (sessionId && sessionId !== currentSessionId && !otherChatThreads.has(sessionId)) {
        otherChatThreads.set(sessionId, { label, last, planned: plannedRestartToolName(runtime) || undefined });
      }
    }
  }

  const sections: string[] = [];

  if (taskLines.length) {
    sections.push('Tasks interrupted by this restart:');
    sections.push(...taskLines.slice(0, 12));
    if (taskLines.length > 12) sections.push(`- ${taskLines.length - 12} more interrupted task(s) recorded.`);
  }

  if (otherChatThreads.size) {
    if (sections.length) sections.push('');
    sections.push('Other chat threads you had open (interrupted by this restart — you can jump back to them):');
    let count = 0;
    for (const [sessionId, info] of otherChatThreads) {
      if (count >= 8) break;
      const note = info.planned
        ? `planned restart boundary from ${info.planned}`
        : 'checkpoint saved; pick up where you left off';
      sections.push(`- ${info.label} (session ${sessionId}); ${note}${info.last ? `; ${info.last}` : ''}`);
      count++;
    }
    if (otherChatThreads.size > 8) sections.push(`- ${otherChatThreads.size - 8} more interrupted chat thread(s).`);
  }

  if (!sections.length) return '(No work was interrupted by this restart.)';
  return sections.join('\n');
}

/**
 * Planned restart/apply turns are deliberately not replayed during the first
 * recovery pass: BOOT must first reconcile the completed apply boundary and
 * durable dev-edit continuation.  Once that is done, this launches the same
 * foreground turn with its original checkpoint, but without re-running the
 * restart tool that caused the boundary.
 *
 * Runtime records are kept in the durable ledger after `recoverInterruptedRuntimes`
 * marks them checkpointed, so callers pass the exact runtime ids from the
 * current restart window rather than scanning historical checkpoints.
 */
export function resumePlannedRestartMainChats(
  runtimeIds: string[],
  retrigger: (runtime: LiveRuntimeSnapshot) => boolean,
): string[] {
  const requested = new Set((runtimeIds || []).map((id) => String(id || '').trim()).filter(Boolean));
  if (!requested.size) return [];

  const resumed: string[] = [];
  const runtimes = listDurableRuntimes()
    .filter((runtime) => requested.has(String(runtime.id || '').trim()))
    .sort((a, b) => runtimeTimestamp(a) - runtimeTimestamp(b));

  for (const runtime of runtimes) {
    if (runtime.kind !== 'main_chat' || !runtime.sessionId) continue;
    if (!explicitlyOwnedMainChatRestartToolName(runtime)) continue;
    if (String(runtime.recoveryData?.recovery || '') !== 'chat_checkpointed') continue;
    try {
      if (!retrigger(runtime)) continue;
      resumed.push(runtime.sessionId);
      markDurableRuntimeRecovered(runtime.id, 'interrupted', {
        recovery: 'chat_planned_restart_retriggered',
        sessionId: runtime.sessionId,
        resumedAt: Date.now(),
      });
    } catch (err: any) {
      console.warn('[runtime-recovery] Planned foreground restart continuation failed:', runtime.id, err?.message || err);
    }
  }
  return Array.from(new Set(resumed));
}

/**
 * Consume planned-restart checkpoints that BOOT resolved WITHOUT resuming a
 * foreground turn.
 *
 * A plain "restart the gateway" request is already complete once the replacement
 * gateway is up: BOOT answers it deterministically and deliberately does not
 * replay the original turn, because that turn's only intended action was the
 * restart itself. That outcome still has to dispose of the checkpoint. Otherwise
 * the record keeps `recovery: 'chat_checkpointed'` forever, and retention - which
 * must treat an unclaimed planned checkpoint as live work so BOOT can find it -
 * would pin that entry in the durable ledger indefinitely.
 *
 * Every BOOT outcome therefore has an explicit disposition: resumed turns are
 * stamped 'chat_planned_restart_retriggered' by resumePlannedRestartMainChats(),
 * and acknowledgement-only restarts are stamped here.
 */
export function acknowledgePlannedRestartMainChats(runtimeIds: string[]): string[] {
  const requested = new Set((runtimeIds || []).map((id) => String(id || '').trim()).filter(Boolean));
  if (!requested.size) return [];

  const acknowledged: string[] = [];
  for (const runtime of listDurableRuntimes()) {
    if (!requested.has(String(runtime.id || '').trim())) continue;
    if (runtime.kind !== 'main_chat' && runtime.kind !== 'main_chat_goal') continue;
    if (String(runtime.recoveryData?.recovery || '') !== 'chat_checkpointed') continue;
    try {
      markDurableRuntimeRecovered(runtime.id, 'interrupted', {
        recovery: 'chat_planned_restart_acknowledged',
        sessionId: runtime.sessionId,
        recoveredAt: Date.now(),
      });
      acknowledged.push(String(runtime.id));
    } catch (err: any) {
      console.warn('[runtime-recovery] Planned restart acknowledgement failed:', runtime.id, err?.message || err);
    }
  }
  return acknowledged;
}

/**
 * Start one foreground recovery that was held back during gateway startup.
 * The original durable runtime remains recoverable until the replacement
 * execution owner has actually been admitted.
 */
export function retriggerDeferredMainChatRuntime(
  runtime: LiveRuntimeSnapshot,
  retrigger: (runtime: LiveRuntimeSnapshot) => boolean,
): boolean {
  return retriggerDeferredMainChatRuntimeImpl(runtime, retrigger);
}

/**
 * A foreground turn that was suspended on ask_prometheus_questions is waiting for
 * the user, not doing work. Replaying it from its original request re-runs every
 * tool and re-asks the question while the old card is still pending. Keep the
 * card instead: answering it with no live owner yields a resumePrompt that
 * continues the work with the answers (web, mobile and Telegram all send it).
 */
export function mainChatRuntimeAwaitingQuestion(runtime: Pick<LiveRuntimeSnapshot, 'sessionId' | 'checkpoint'>): boolean {
  const sessionId = String(runtime.sessionId || '').trim();
  if (!sessionId || String(runtime.checkpoint?.toolName || '') !== 'ask_prometheus_questions') return false;
  try {
    return getPrometheusQuestionQueue().listPending().some((question) => question.sessionId === sessionId);
  } catch {
    return false;
  }
}

function retriggerDeferredMainChatRuntimeImpl(
  runtime: LiveRuntimeSnapshot,
  retrigger: (runtime: LiveRuntimeSnapshot) => boolean,
): boolean {
  if (automaticMainChatRecoveryAttempts(runtime) >= MAX_AUTOMATIC_MAIN_CHAT_RECOVERY_ATTEMPTS) {
    pauseAutomaticMainChatRecovery(runtime);
    return true;
  }
  let started = false;
  try {
    started = retrigger(runtime) === true;
  } catch (err: any) {
    console.warn('[runtime-recovery] Deferred main-chat retrigger failed:', runtime.id, err?.message || err);
  }
  if (!started) return false;
  markDurableRuntimeRecovered(runtime.id, 'interrupted', {
    recovery: 'chat_auto_retriggered',
    sessionId: runtime.sessionId,
    recoveredAt: Date.now(),
  });
  return true;
}

/** Time-based so the 400ms planned cadence and the 4-10s crash cadence get the same window. */
export const MAX_DEFERRED_MAIN_CHAT_DRAIN_MS = 5 * 60_000;

function deferredMainChatRecoveryPending(runtimeId: string): boolean {
  return listInterruptedRuntimes().some((runtime) => runtime.id === runtimeId);
}

/**
 * The post-listener drain re-checks ownership right before it starts a turn:
 * a previous gateway that answered since boot now runs it, and starting it
 * here as well would run it twice.
 */
export function deferredMainChatRecoveryOwnedHere(
  runtimeId: string,
  isHostedElsewhere?: (runtime: LiveRuntimeSnapshot) => boolean,
): boolean {
  const current = listInterruptedRuntimes().find((runtime) => runtime.id === runtimeId);
  return !!current && !(isHostedElsewhere?.(current) === true);
}

/**
 * One step of the post-listener deferred main-chat recovery drain.
 *
 * The drain used to re-queue every failed attempt forever. A stale recovery
 * claim (or a record already retired by a newer user message or the
 * background wake) then produced a skip every few seconds for the life of the
 * gateway. The queue also holds the same object the ledger mutates, so a
 * retired record could even pass the replay guard again. Only retry while the
 * durable record still awaits recovery, and stop after MAX_DEFERRED_MAIN_CHAT_DRAIN_MS
 * of failed admissions; the checkpoint stays in the chat either way.
 */
export function stepDeferredMainChatRecovery(
  runtime: LiveRuntimeSnapshot,
  retrigger: (runtime: LiveRuntimeSnapshot) => boolean,
  firstFailureAt: Map<string, number>,
  isPending: (runtimeId: string) => boolean = deferredMainChatRecoveryPending,
  now: number = Date.now(),
): 'started' | 'retry' | 'dropped' {
  if (!isPending(runtime.id)) return 'dropped';
  if (retriggerDeferredMainChatRuntimeImpl(runtime, retrigger)) return 'started';
  const since = firstFailureAt.get(runtime.id) ?? now;
  firstFailureAt.set(runtime.id, since);
  if (now - since < MAX_DEFERRED_MAIN_CHAT_DRAIN_MS && isPending(runtime.id)) return 'retry';
  console.warn(`[RuntimeRecovery] Stopped deferred recovery of ${runtime.sessionId || runtime.id} (old=${runtime.id}) after ${Math.round((now - since) / 1000)}s of failed admissions; the checkpoint stays in the chat.`);
  return 'dropped';
}

export function recoverInterruptedRuntimes(opts: {
  launchBackgroundTaskRunner?: (taskId: string) => void;
  completePlainGatewayRestartTask?: (taskId: string) => boolean;
  retriggerInterruptedMainChat?: (runtime: LiveRuntimeSnapshot) => boolean;
  /** Keep foreground model turns out of the pre-listener startup window. */
  deferMainChatRetrigger?: boolean;
  /** Warm handoff: a live previous gateway still runs this runtime; do not recover it. */
  isHostedElsewhere?: (runtime: LiveRuntimeSnapshot) => boolean;
  /** Late passes: recover only these runtimes (the ones a previous gateway released). */
  onlyRuntimeIds?: ReadonlySet<string>;
  notify?: (message: string) => void;
} = {}): {
  inspected: number;
  resumedTasks: string[];
  retriggeredChats: string[];
  interruptedChats: string[];
  deferredMainChatRuntimes: LiveRuntimeSnapshot[];
  crashRecoveredGoalSessionIds: string[];
  /** Interrupted team-manager turns (one per team) to re-wake once team deps are wired. */
  interruptedTeamManagerRuntimes: LiveRuntimeSnapshot[];
} {
  const runtimes = listInterruptedRuntimes()
    .filter((runtime) => Number(runtime.pid || 0) !== process.pid)
    .filter((runtime) => !opts.onlyRuntimeIds || opts.onlyRuntimeIds.has(runtime.id))
    .filter((runtime) => !(opts.isHostedElsewhere?.(runtime) === true));
  const resumedTasks: string[] = [];
  const retriggeredChats: string[] = [];
  const interruptedChats: string[] = [];
  const deferredMainChatRuntimes: LiveRuntimeSnapshot[] = [];
  const crashRecoveredGoalSessionIds = new Set<string>();
  const interruptedTeamManagerRuntimes: LiveRuntimeSnapshot[] = [];

  for (const runtime of runtimes) {
    try {
      if (isTaskRuntime(runtime) && runtime.taskId) {
        const task = loadTask(runtime.taskId);
        if (!task) {
          markDurableRuntimeRecovered(runtime.id, 'interrupted', { recovery: 'missing_task' });
          continue;
        }
        if (task.status === 'running') {
          pauseTaskForRestart(task, runtime, runtime.interruptReason || 'gateway_crash');
        }
        const latest = loadTask(task.id) || task;
        if (
          taskOwnedRestartToolName(runtime) === 'gateway_restart'
          && isPlainGatewayRestartTask(latest)
          && opts.completePlainGatewayRestartTask?.(latest.id)
        ) {
          resumedTasks.push(latest.id);
          markDurableRuntimeRecovered(runtime.id, 'interrupted', { recovery: 'task_restart_completed', taskId: latest.id });
          continue;
        }
        if (shouldAutoResumeTask(latest, runtime) && opts.launchBackgroundTaskRunner) {
          const ownedRestartTool = taskOwnedRestartToolName(runtime);
          const restartArgs = compactCheckpointValue(runtime.checkpoint?.args || {}, 1200);
          const restartResult = compactCheckpointValue(runtime.checkpoint?.result || '', 1200);
          latest.status = 'queued';
          latest.pauseReason = undefined;
          latest.lastProgressAt = Date.now();
          latest.resumeContext = {
            ...(latest.resumeContext || {}),
            onResumeInstruction: [
              latest.resumeContext?.onResumeInstruction,
              ownedRestartTool === 'prom_apply_dev_changes'
                ? [
                    'Startup recovery: prom_apply_dev_changes completed its build/apply phase and the replacement gateway is now running.',
                    restartArgs ? `Persisted apply arguments: ${restartArgs}` : '',
                    restartResult ? `Persisted apply result: ${restartResult}` : '',
                    'Continue immediately after the successful apply/restart boundary. Do not call prom_apply_dev_changes or gateway_restart again for these same changes.',
                    'Perform only the remaining post-restart verification and required completion write_note, then complete the task and deliver its final result.',
                  ].filter(Boolean).join('\n')
                : ownedRestartTool
                  ? 'Startup recovery: the gateway restart requested by this task succeeded. Continue immediately after the restart tool boundary, verify the gateway is healthy if relevant, and finish the remaining task steps. Do not call gateway_restart again unless a new restart is genuinely required.'
                : 'Startup recovery: this task was interrupted by a gateway restart and has been automatically resumed. Continue from the latest journal/resumeContext.',
            ].filter(Boolean).join('\n\n'),
          };
          saveTask(latest);
          if (ownedRestartTool === 'prom_apply_dev_changes') {
            appendJournal(latest.id, {
              type: 'tool_result',
              content: 'prom_apply_dev_changes: build/apply succeeded and gateway restart completed; continuing with post-restart verification.',
              detail: [restartArgs, restartResult].filter(Boolean).join('\n').slice(0, 2400) || undefined,
            });
          }
          appendJournal(latest.id, {
            type: 'resume',
            // The wording is load-bearing: countTaskCrashAutoResumes() counts
            // unplanned resumes to stop crash loops.
            content: isUnplannedTaskInterruption(runtime)
              ? 'Auto-resumed after gateway crash.'
              : 'Auto-resumed after gateway restart.',
          });
          opts.launchBackgroundTaskRunner(latest.id);
          resumedTasks.push(latest.id);
          markDurableRuntimeRecovered(runtime.id, 'interrupted', { recovery: 'task_auto_resumed', taskId: latest.id });
        } else {
          markDurableRuntimeRecovered(runtime.id, 'interrupted', { recovery: 'task_left_paused', taskId: latest.id });
        }
        continue;
      }

      if (isContinuitySessionRuntime(runtime)) {
        // Team managers and room/direct subagents may not own a TaskRecord,
        // but their dedicated session still needs the interrupted turn packet.
        addCheckpointMessageToSession(runtime, runtime.interruptReason || 'gateway_restart');
        mirrorSessionCheckpointToAgentChat(runtime);
        interruptedChats.push(String(runtime.sessionId || '').trim());
        const rewakeTeamManager = shouldRewakeTeamManager(runtime)
          && !interruptedTeamManagerRuntimes.some((other) => other.teamId === runtime.teamId);
        markDurableRuntimeRecovered(runtime.id, 'interrupted', {
          recovery: 'session_checkpointed',
          sessionId: runtime.sessionId,
          ...(rewakeTeamManager ? { teamManagerRewake: true } : {}),
        });
        if (rewakeTeamManager) interruptedTeamManagerRuntimes.push(runtime);
        continue;
      }

      if ((runtime.kind === 'main_chat' || runtime.kind === 'main_chat_goal') && runtime.sessionId) {
        const reason = runtime.interruptReason || 'gateway_restart';
        // A generic interruptReason such as "gateway_restart" is also used for
        // supervisor crash recovery, so only explicit tool/checkpoint ownership
        // may route a main-chat goal into BOOT's planned-restart path.
        const plannedRestartTool = explicitlyOwnedMainChatRestartToolName(runtime);
        let crashRecoveryFinalized = false;
        pauseMainChatGoalRuntimeForRestart(runtime, reason);
        if (runtime.kind === 'main_chat') {
          addCheckpointMessageToSession(runtime, reason, 'recovered');
        } else if (!plannedRestartTool) {
          const sessionId = String(runtime.sessionId).trim();
          if (!crashRecoveredGoalSessionIds.has(sessionId) && addCrashRecoveryMessageToSession(runtime, reason)) {
            crashRecoveredGoalSessionIds.add(sessionId);
            crashRecoveryFinalized = true;
          }
        }
        interruptedChats.push(runtime.sessionId);
        const recoveryAttemptLimitReached = runtime.kind === 'main_chat'
          && !plannedRestartTool
          && automaticMainChatRecoveryAttempts(runtime) >= MAX_AUTOMATIC_MAIN_CHAT_RECOVERY_ATTEMPTS;
        if (recoveryAttemptLimitReached) {
          pauseAutomaticMainChatRecovery(runtime);
          continue;
        }
        if (runtime.kind === 'main_chat' && !plannedRestartTool && mainChatRuntimeAwaitingQuestion(runtime)) {
          const questions = getPrometheusQuestionQueue();
          const candidates = questions.listPending().filter(q => q.sessionId === runtime.sessionId
            && q.originType === 'main_chat' && !q.taskId && !q.kind && !q.loginHandoff
            && Date.parse(q.createdAt) >= runtime.startedAt && !questions.hasResolveCallback(q.id));
          if (candidates.length === 1) questions.park(candidates[0].id, runtime.id);
          markDurableRuntimeRecovered(runtime.id, 'interrupted', {
            recovery: 'chat_awaiting_question',
            sessionId: runtime.sessionId,
            recoveredAt: Date.now(),
          });
          continue;
        }
        // Unexpected foreground turns are safe to retrigger from their durable
        // request/checkpoint. Planned restart/apply boundaries are excluded: the
        // BOOT owner handles those, and replaying the tool-owning turn could create
        // a restart loop. Main-chat goals likewise retain their dedicated runner.
        const deferMainChatRetrigger = opts.deferMainChatRetrigger === true
          && runtime.kind === 'main_chat'
          && !plannedRestartTool;
        if (deferMainChatRetrigger) deferredMainChatRuntimes.push(runtime);
        const autoRetriggered = !deferMainChatRetrigger
          && runtime.kind === 'main_chat'
          && !plannedRestartTool
          && opts.retriggerInterruptedMainChat?.(runtime) === true;
        if (autoRetriggered) retriggeredChats.push(runtime.sessionId);
        // A deferred recovery intentionally remains unrecovered in the
        // durable ledger until the replacement owner actually starts. If the
        // process exits again before the post-listener drain, the next gateway
        // can safely pick up the same checkpoint.
        if (!deferMainChatRetrigger) {
          const recovery = crashRecoveryFinalized
            ? 'main_chat_goal_crash_recovered'
            : autoRetriggered
              ? 'chat_auto_retriggered'
              : 'chat_checkpointed';
          // BOOT only resumes a 'chat_checkpointed' planned restart when the
          // record carries a restartEpoch (isPlannedRestartCheckpointAwaitingBoot /
          // resolveActiveRestartEpoch). The shutdown-side stamp is persisted
          // asynchronously and can be lost when the old process exits first; the
          // ledger then holds a still-'running' record with no epoch, and the
          // continuation turn is silently dropped. Guarantee the stamp here.
          const existingEpoch = Number(runtime.recoveryData?.restartEpoch || 0);
          const restartEpoch = existingEpoch > 0
            ? existingEpoch
            : Number(runtime.interruptedAt || 0) > 0 ? Number(runtime.interruptedAt) : Date.now();
          markDurableRuntimeRecovered(runtime.id, 'interrupted', {
            recovery,
            sessionId: runtime.sessionId,
            ...(recovery === 'chat_checkpointed' ? { restartEpoch } : {}),
          });
        }
        continue;
      }

      markDurableRuntimeRecovered(runtime.id, 'interrupted', { recovery: 'marked_interrupted' });
    } catch (err: any) {
      console.warn('[runtime-recovery] Recovery failed for runtime:', runtime.id, err?.message || err);
    }
  }

  for (const sessionId of interruptedChats) rememberRecoveredSession(sessionId);
  if (resumedTasks.length || interruptedChats.length) {
    opts.notify?.(
      `Recovered interrupted work: ${resumedTasks.length} task(s) resumed, ${retriggeredChats.length} chat turn(s) retriggered, ${interruptedChats.length - retriggeredChats.length} chat checkpoint(s) preserved.`,
    );
  }

  return {
    inspected: runtimes.length,
    resumedTasks,
    retriggeredChats,
    interruptedChats,
    deferredMainChatRuntimes,
    crashRecoveredGoalSessionIds: Array.from(crashRecoveredGoalSessionIds),
    interruptedTeamManagerRuntimes,
  };
}

// ── Recovery replay for late clients ─────────────────────────────────────
// The "resumed after restart" history change is broadcast once, while phones
// and the desktop window are usually still reconnecting. A client that missed
// it kept showing the pre-restart state (or a lone "restart initiated" row)
// until a manual reload. Keep a short-lived list of recovered sessions and
// replay a session_history_changed to every socket that connects afterward.
const RECOVERY_REPLAY_TTL_MS = 3 * 60_000;
const recentlyRecoveredSessions = new Map<string, number>();

export function rememberRecoveredSession(sessionId: string): void {
  const sid = String(sessionId || '').trim();
  if (sid) recentlyRecoveredSessions.set(sid, Date.now());
}

export function listRecoveryReplayEvents(now = Date.now()): Array<Record<string, any>> {
  const events: Array<Record<string, any>> = [];
  for (const [sessionId, at] of Array.from(recentlyRecoveredSessions.entries())) {
    if (now - at > RECOVERY_REPLAY_TTL_MS) {
      recentlyRecoveredSessions.delete(sessionId);
      continue;
    }
    let historyCount: number | undefined;
    try { historyCount = getHistory(sessionId, 100_000).length; } catch {}
    events.push({ type: 'session_history_changed', sessionId, timestamp: now, historyCount, source: 'restart_recovery_replay' });
  }
  return events;
}
