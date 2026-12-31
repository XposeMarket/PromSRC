// src/gateway/task-router.ts
// Task intent detection, task control, blocked-task follow-up — extracted from server-v2.ts (Step 16.1).
// Exports: TaskRouterDeps, latestTaskForSession, findBlockedTaskForSession, findClarificationWaitingTask,
//          isResumeIntent, isRerunIntent, isCancelIntent, isStatusQuestion, isTaskListIntent,
//          isAdjustmentIntent, getLatestPauseContext, summarizeTaskRecord, buildBlockedTaskStatusMessage,
//          parseTaskStatusFilter, getTaskScopeBuckets, parseTaskIdFromText, launchBackgroundTaskRunner,
//          handleTaskControlAction, renderTaskCandidatesForHuman, tryHandleBlockedTaskFollowup

import path from 'path';
import { loadProposal, reopenFailedProposal } from '../proposals/proposal-store';
import { describeTaskRoute, proposalRoute } from './task-route';
import {
  loadTask, saveTask, updateTaskStatus, setTaskStepRunning, appendJournal,
  updateResumeContext, listTasks, listTaskSummaries, deleteTask, mutatePlan, getEvidenceBusSnapshot,
  findTaskCandidatesForOwnerSession, findTaskCandidatesForReplySession,
  createTask, type TaskRecord, type TaskStatus,
} from './task-store';
import { addMessage, clearHistory } from '../session';
import { broadcastTeamEvent, broadcastWS } from '../comms/broadcaster';
import { appendTeamChat, getManagedTeam } from '../teams/managed-teams';
import { BackgroundTaskRunner } from './background-task-runner';
import { updateVoiceWorkgroupWorkerStatus } from '../voice/voice-workgroup-store';
import { type TaskControlResponse } from '../tool-builder';
import { addPendingRuntimeSteerForTask } from '../live-runtime-registry';
import { evaluateInternalWatchTaskControlPolicy, getCurrentInternalWatchTurnContext } from '../internal-watch/internal-watch-policy';
import { resolveApprovalDecision } from '../approval-actions';
import { getApprovalQueue, serializeApprovalForClient } from '../verification-flow';
import {
  buildTaskPauseSnapshot,
  formatTaskPauseSnapshot,
  formatTaskRecoveryConversation,
  getTaskRecoveryNoToolsFilter,
  getTaskRecoverySessionId,
  getTaskReplySessionIds,
  getTaskResumeBriefSessionId,
  isTaskRecoveryEligible,
  matchesTaskReplySession,
  syncTaskRecoverySession,
} from './task-recovery';
import { ACTIVE_TASK_STATUSES } from './task-status-groups';
import { splitExecutorProviderRef } from './executor-provider-ref';

type RecoveryTurnSource =
  | 'pause_analysis'
  | 'chat'
  | 'task_panel'
  | 'subagent_chat'
  | 'team_chat'
  | 'team_manager'
  | 'system';

function inferTaskChannelFromSession(sessionId: string): 'web' | 'telegram' {
  return String(sessionId || '').startsWith('telegram_') ? 'telegram' : 'web';
}

// ─── Dep-injection interface ───────────────────────────────────────────────────
export interface TaskRouterDeps {
  handleChat: (...args: any[]) => Promise<any>;
  telegramChannel: any;
  makeBroadcastForTask: (taskId: string) => (data: object) => void;
  cronScheduler: any;
}

let _deps: TaskRouterDeps | null = null;
export function initTaskRouter(deps: TaskRouterDeps): void { _deps = deps; }
export function isTaskRouterInitialized(): boolean { return _deps !== null; }

function getDeps(): TaskRouterDeps {
  if (!_deps) {
    const error = new Error('[task-router] Not initialized — recovery runtime is not ready');
    (error as any).code = 'task_router_not_ready';
    throw error;
  }
  return _deps;
}

const RECOVERY_BLOCKED_STATUSES: TaskStatus[] = [
  'needs_assistance',
  'stalled',
  'paused',
  'failed',
  'awaiting_user_input',
];

const SUBAGENT_CHAT_RECOVERY_STATUSES: TaskStatus[] = [
  'needs_assistance',
  'stalled',
  'paused',
  'awaiting_user_input',
];

function isRecoveryBlockedTask(task: TaskRecord | null | undefined): boolean {
  if (!task || !isTaskRecoveryEligible(task)) return false;
  if (!RECOVERY_BLOCKED_STATUSES.includes(task.status)) return false;
  return task.status !== 'paused' || task.pauseReason !== 'user_pause';
}

function buildPreviousFailureResumeMessage(task: TaskRecord, action: 'resume' | 'rerun', note?: string): any | null {
  if (task.status !== 'failed') return null;
  const latestError = [...(task.journal || [])].reverse()
    .find((entry) => entry.type === 'error' || /failed|error/i.test(String(entry.content || '')));
  const summary = String(task.finalSummary || latestError?.content || task.pauseAnalysis?.message || '').trim();
  const detail = String(latestError?.detail || '').trim();
  return {
    role: 'user',
    content: [
      `[PREVIOUS TASK FAILURE]`,
      `This task is being ${action === 'rerun' ? 'rerun from the start' : 'resumed'} after a failed assigned job.`,
      summary ? `Failure summary: ${summary.slice(0, 1200)}` : '',
      detail ? `Failure detail: ${detail.slice(0, 1800)}` : '',
      note ? `User follow-up for this run: ${note.slice(0, 1200)}` : '',
      `Use this failure context for this run, then continue from the current task state and verify whether it fails again or completes.`,
      `[/PREVIOUS TASK FAILURE]`,
    ].filter(Boolean).join('\n'),
    timestamp: Date.now(),
  };
}

function findRecoveryTaskForReplySession(sessionId: string, message: string): TaskRecord | null {
  const blocked = findTaskCandidatesForReplySession(sessionId, { status: RECOVERY_BLOCKED_STATUSES })
    .filter((task) => isRecoveryBlockedTask(task))
    .filter((task) => matchesTaskReplySession(task, sessionId))
    .sort((a, b) => b.lastProgressAt - a.lastProgressAt);
  const named = parseTaskIdFromText(message)?.toLowerCase();
  return blocked.find((task) => task.id.toLowerCase() === named) || blocked[0] || null;
}

export function findBlockedRecoveryTaskForSubagentChat(agentId: string): TaskRecord | null {
  const cleanAgentId = String(agentId || '').trim();
  if (!cleanAgentId) return null;
  const candidates = listTaskSummaries({ status: SUBAGENT_CHAT_RECOVERY_STATUSES })
    .filter((task) => !task.teamSubagent && String(task.subagentProfile || '').trim() === cleanAgentId)
    .sort((a, b) => b.lastProgressAt - a.lastProgressAt)
    .map((summary) => loadTask(summary.id))
    .filter((task): task is TaskRecord => !!task)
    .filter((task) => isRecoveryBlockedTask(task));
  return candidates[0] || null;
}

export function findRecoveryTaskForSubagentChat(agentId: string, statuses?: TaskStatus[]): TaskRecord | null {
  if (!statuses) return findBlockedRecoveryTaskForSubagentChat(agentId);
  const cleanAgentId = String(agentId || '').trim();
  if (!cleanAgentId) return null;
  const candidates = listTaskSummaries({ status: statuses })
    .filter((task) => !task.teamSubagent && String(task.subagentProfile || '').trim() === cleanAgentId)
    .sort((a, b) => b.lastProgressAt - a.lastProgressAt)
    .map((summary) => loadTask(summary.id))
    .filter((task): task is TaskRecord => !!task)
    .filter((task) => isRecoveryBlockedTask(task));
  return candidates[0] || null;
}

export function findRecoveryTaskForTeamChatTarget(
  teamId: string,
  targetType?: 'room' | 'team' | 'manager' | 'member',
  targetId?: string,
  statuses?: TaskStatus[],
): TaskRecord | null {
  const cleanTeamId = String(teamId || '').trim();
  const cleanTargetId = String(targetId || '').trim();
  if (!cleanTeamId) return null;
  const candidates = listTaskSummaries({ status: statuses || RECOVERY_BLOCKED_STATUSES })
    .filter((summary) => String(summary.teamSubagent?.teamId || summary.proposalTeamId || '').trim() === cleanTeamId)
    .sort((a, b) => b.lastProgressAt - a.lastProgressAt)
    .map((summary) => loadTask(summary.id))
    .filter((task): task is TaskRecord => !!task)
    .filter((task) => isRecoveryBlockedTask(task))
    .filter((task) => {
      const taskTeamId = String(task.teamSubagent?.teamId || task.proposalExecution?.teamExecution?.teamId || '').trim();
      if (taskTeamId !== cleanTeamId) return false;
      if (targetType === 'member') {
        return !!cleanTargetId && String(task.teamSubagent?.agentId || '').trim() === cleanTargetId;
      }
      if (targetType === 'manager') return !!task.proposalExecution?.teamExecution || !!task.teamSubagent;
      return true;
    });
  return candidates[0] || null;
}

function buildTaskRecoveryCallerContext(task: TaskRecord, objective: 'conversation' | 'resume_brief'): string {
  const liveTask = loadTask(task.id) || task;
  const snapshot = liveTask.pauseSnapshot || buildTaskPauseSnapshot(liveTask);
  const latestAnalysis = String(liveTask.pauseAnalysis?.message || '').trim();
  const latestConversation = formatTaskRecoveryConversation(liveTask.recoveryConversation, { maxTurns: 14 });
  const standaloneSubagent = String(liveTask.subagentProfile || '').trim();
  const teamSubagent = liveTask.teamSubagent;
  const teamExecution = liveTask.proposalExecution?.teamExecution;
  const ownershipContext = teamSubagent?.teamId && teamSubagent?.agentId
    ? `Task owner: team subagent ${teamSubagent.agentName || teamSubagent.agentId} on team ${teamSubagent.teamId}. This recovery chat is only for this task; pass actionable guidance to that team/subagent and resume only when the user approves.`
    : standaloneSubagent
      ? `Task owner: standalone subagent ${standaloneSubagent}. This recovery chat is only for this subagent task; do not start unrelated work in this session.`
      : teamExecution?.teamId
        ? `Task owner: team manager/executor for team ${teamExecution.teamId}. This recovery chat is only for this team task; route guidance to the manager context and resume only when appropriate.`
        : 'Task owner: main background task.';
  return [
    objective === 'resume_brief'
      ? 'TASK RECOVERY MODE: resume brief synthesis.'
      : 'TASK RECOVERY MODE: paused-task conversation.',
    'This is a task-attached recovery conversation for a paused background task.',
    ownershipContext,
    'Do not use tools.',
    objective === 'resume_brief'
      ? 'Write only the compact execution brief the task runner should receive next. Do not include pleasantries.'
      : 'Answer the user using the paused-task context below. Explain what happened, what is known, and the safest next step.',
    '',
    formatTaskPauseSnapshot(snapshot, { maxChars: objective === 'resume_brief' ? 60_000 : 80_000 }),
    '',
    '[LATEST PAUSE ANALYSIS]',
    latestAnalysis || '(none)',
    '',
    '[RECOVERY DISCUSSION SO FAR]',
    latestConversation,
    '',
    objective === 'resume_brief'
      ? 'The output must be a compact recovery plan for the worker. Include what failed, agreed fix, what to avoid repeating, and the exact next step.'
      : 'Stay in discussion mode unless the outer system has already chosen to resume the task.',
  ].filter(Boolean).join('\n');
}

async function generateTaskRecoveryReply(task: TaskRecord, userMessage: string, visionAttachments?: any[]): Promise<string> {
  const liveTask = loadTask(task.id) || task;
  if (!liveTask.pauseSnapshot) {
    liveTask.pauseSnapshot = buildTaskPauseSnapshot(liveTask);
    saveTask(liveTask);
  }
  syncTaskRecoverySession(liveTask);
  const { handleChat } = getDeps();
  const executorRouting = splitExecutorProviderRef(liveTask.executorProvider);
  const result = await handleChat(
    userMessage,
    getTaskRecoverySessionId(liveTask.id),
    () => {},
    undefined,
    undefined,
    buildTaskRecoveryCallerContext(liveTask, 'conversation'),
    executorRouting.modelOverride,
    undefined,
    getTaskRecoveryNoToolsFilter(),
    Array.isArray(visionAttachments) && visionAttachments.length > 0 ? visionAttachments : undefined,
    undefined,
    executorRouting.providerOverride,
  );
  return String(result?.text || '').trim();
}

async function synthesizeTaskResumeBrief(task: TaskRecord, latestUserMessage: string, action: 'resume' | 'rerun'): Promise<string> {
  const liveTask = loadTask(task.id) || task;
  if (!liveTask.pauseSnapshot) {
    liveTask.pauseSnapshot = buildTaskPauseSnapshot(liveTask);
    saveTask(liveTask);
  }
  const briefSessionId = getTaskResumeBriefSessionId(liveTask.id);
  try {
    clearHistory(briefSessionId);
  } catch {}
  const prompt = [
    `User approval mode: ${action}.`,
    `Latest user instruction: ${latestUserMessage}`,
    '',
    'Write the compact resume brief for the task runner.',
    'Keep it focused on:',
    '- where the task stopped',
    '- what failed or was missing',
    '- the agreed fix or guidance from the recovery discussion',
    '- what to do next',
    '- what not to repeat',
    '',
    'Output plain text only.',
  ].join('\n');
  const { handleChat } = getDeps();
  const executorRouting = splitExecutorProviderRef(liveTask.executorProvider);
  const result = await handleChat(
    prompt,
    briefSessionId,
    () => {},
    undefined,
    undefined,
    buildTaskRecoveryCallerContext(liveTask, 'resume_brief'),
    executorRouting.modelOverride,
    undefined,
    getTaskRecoveryNoToolsFilter(),
    undefined,
    undefined,
    executorRouting.providerOverride,
  );
  const text = String(result?.text || '').trim();
  if (text) return text;
  const currentStep = Math.min((liveTask.currentStepIndex || 0) + 1, Math.max(1, liveTask.plan.length));
  return [
    `Resume task "${liveTask.title}" from step ${currentStep}/${Math.max(1, liveTask.plan.length)}.`,
    liveTask.pauseAnalysis?.message ? `Pause analysis: ${liveTask.pauseAnalysis.message}` : '',
    `Latest user instruction: ${latestUserMessage}`,
    'Continue from the blocked step using the agreed recovery guidance. Do not restart completed work unless it is explicitly required.',
  ].filter(Boolean).join('\n');
}

function mirrorTaskRecoveryTurnsToOwnerChats(
  task: TaskRecord,
  turns: Array<{ role: 'user' | 'assistant'; content: string; timestamp?: number; source?: RecoveryTurnSource }>,
): void {
  const cleanTurns = turns
    .filter((turn) => turn && (turn.role === 'user' || turn.role === 'assistant') && String(turn.content || '').trim())
    .map((turn) => ({
      ...turn,
      content: String(turn.content || '').trim(),
      timestamp: Number.isFinite(Number(turn.timestamp)) ? Number(turn.timestamp) : Date.now(),
    }));
  if (cleanTurns.length === 0) return;

  const standaloneSubagent = String(task.subagentProfile || '').trim();
  if (standaloneSubagent && !task.teamSubagent) {
    broadcastWS({
      type: 'subagent_run_updated',
      agentId: standaloneSubagent,
      taskId: task.id,
      status: task.status,
      recoveryTurns: cleanTurns.length,
    });
  }

  const teamId = String(task.teamSubagent?.teamId || task.proposalExecution?.teamExecution?.teamId || '').trim();
  if (!teamId) return;
  const team = getManagedTeam(teamId);
  const agentId = String(task.teamSubagent?.agentId || task.proposalExecution?.teamExecution?.executorAgentId || '').trim();
  const agentName = String(task.teamSubagent?.agentName || task.proposalExecution?.teamExecution?.executorAgentName || agentId || 'Team Agent').trim();
  const isManagerTask = !task.teamSubagent && !!task.proposalExecution?.teamExecution;

  for (const turn of cleanTurns) {
    try {
      const chatMessage = appendTeamChat(teamId, turn.role === 'user'
        ? {
            from: 'user',
            fromName: turn.source === 'team_chat' ? 'You' : 'Task Recovery',
            content: turn.content,
            metadata: {
              source: 'task_recovery',
              taskId: task.id,
              targetType: isManagerTask ? 'manager' : agentId ? 'member' : 'team',
              targetId: isManagerTask ? 'manager' : agentId || undefined,
              targetLabel: isManagerTask ? 'Manager' : agentName,
            },
          }
        : {
            from: isManagerTask ? 'manager' : 'subagent',
            fromName: isManagerTask ? 'Manager' : agentName,
            fromAgentId: isManagerTask ? undefined : agentId || undefined,
            content: turn.content,
            metadata: {
              source: 'task_recovery',
              taskId: task.id,
            },
          });
      broadcastTeamEvent({
        type: 'team_chat_message',
        teamId,
        teamName: team?.name,
        chatMessage,
        text: String(chatMessage?.content || ''),
      });
    } catch (err: any) {
      console.warn(`[TaskRecovery] Failed to mirror task ${task.id} turn to team ${teamId}:`, err?.message || err);
    }
  }
}

function persistRecoveryConversationUpdate(
  taskId: string,
  turns: Array<{ role: 'user' | 'assistant'; content: string; timestamp?: number; source?: RecoveryTurnSource; attachmentPreviews?: any[] }>,
  opts?: { resumeBrief?: string; approvedAction?: 'resume' | 'rerun'; clearPendingClarification?: boolean },
): TaskRecord | null {
  const liveTask = loadTask(taskId);
  if (!liveTask) return null;
  const existing = Array.isArray(liveTask.recoveryConversation) ? liveTask.recoveryConversation.slice(-30) : [];
  const appended = turns
    .filter((turn) => turn && (turn.role === 'user' || turn.role === 'assistant') && String(turn.content || '').trim())
    .map((turn, idx) => ({
      role: turn.role,
      content: String(turn.content || '').trim(),
      timestamp: Number(turn.timestamp) || (Date.now() + idx),
      source: turn.source,
      attachmentPreviews: Array.isArray(turn.attachmentPreviews) ? turn.attachmentPreviews.slice(0, 8) : undefined,
    }));
  liveTask.recoveryConversation = [...existing, ...appended].slice(-40);
  if (opts?.resumeBrief) {
    liveTask.resumeBrief = {
      createdAt: Date.now(),
      content: opts.resumeBrief,
      approvedAction: opts.approvedAction,
    };
    liveTask.resumeContext = {
      ...(liveTask.resumeContext || {
        messages: [],
        browserSessionActive: false,
        round: 0,
        orchestrationLog: [],
      }),
      onResumeInstruction: [
        '[TASK RECOVERY BRIEF]',
        opts.resumeBrief,
        'Continue from the current blocked step. Use the recovery brief above instead of replaying the failure chat log.',
        '[/TASK RECOVERY BRIEF]',
      ].join('\n'),
    };
  }
  if (opts?.clearPendingClarification && liveTask.pendingClarificationQuestion) {
    delete liveTask.pendingClarificationQuestion;
  }
  saveTask(liveTask);
  mirrorTaskRecoveryTurnsToOwnerChats(liveTask, appended);
  try {
    syncTaskRecoverySession(liveTask);
  } catch {}
  return liveTask;
}

export function latestTaskForSession(sessionId: string, statuses: TaskStatus[]): TaskRecord | null {
  const tasks = findTaskCandidatesForOwnerSession(sessionId, { status: statuses })
    .sort((a, b) => b.lastProgressAt - a.lastProgressAt);
  return tasks[0] || null;
}

export function findBlockedTaskForSession(sessionId: string): TaskRecord | null {
  const blocked = findTaskCandidatesForOwnerSession(sessionId, { status: ['needs_assistance', 'stalled', 'paused', 'failed', 'awaiting_user_input'] })
    .filter(t =>
      t.status === 'needs_assistance'
      || t.status === 'stalled'
      || t.status === 'failed'
      || t.status === 'awaiting_user_input'
      || (t.status === 'paused' && t.pauseReason !== 'user_pause'),
    )
    .sort((a, b) => b.lastProgressAt - a.lastProgressAt);
  return blocked[0] || null;
}

/**
 * Find the most recent task for this session that is awaiting user input
 * (i.e. the AI asked a clarification question and needs a reply to proceed).
 */
export function findClarificationWaitingTask(sessionId: string): TaskRecord | null {
  const tasks = findTaskCandidatesForOwnerSession(sessionId, { status: ['awaiting_user_input'] })
    .sort((a, b) => b.lastProgressAt - a.lastProgressAt);
  return tasks[0] || null;
}

export function isResumeIntent(message: string): boolean {
  const text = message.trim();
  // Must explicitly reference resuming/continuing a task — not just a casual "go ahead"
  // which people often say when starting a NEW task ("go ahead and open chatgpt").
  // Require task context, or an explicit resume/rerun keyword standalone.
  if (/\b(resume|rerun|re-run|run again|retry|restart)\b/i.test(text)) return true;
  if (/\b(continue|proceed)\b.*\b(task|it|that|this)\b/i.test(text)) return true;
  if (/\b(go ahead|do it|apply)\b.*\b(task|resume|rerun)\b/i.test(text)) return true;
  return false;
}

export function isRerunIntent(message: string): boolean {
  return /\b(rerun|re-run|run again|retry|restart|start again)\b/i.test(message);
}

export function isCancelIntent(message: string): boolean {
  return /\b(cancel|abort|stop( task)?|do not continue|don't continue)\b/i.test(message);
}

/**
 * Task-control commands (stop, cancel, resume, retry, restart) act on a task only
 * when a person actually issues one: a clause that STARTS with the command verb
 * (after fillers such as "ok", "please", "can you"), in a short message or in the
 * first short sentence of a long one. Questions ("will it restart?"), reported
 * speech (it says “stop the task”), descriptions ("it failed after the restart")
 * and pasted plans ("I'll stop any orphaned preview") are not commands; they go
 * to the conversational path instead of pausing, resuming or rerunning the task.
 */
export const MAX_TASK_CONTROL_DIRECTIVE_CHARS = 280;
const MAX_LEADING_COMMAND_CHARS = 120;
const QUOTED_SEGMENT = /"[^"\n]*"|“[^”\n]*”|`[^`\n]*`/g;
const POLITE_REQUEST = /^\s*(?:please|pls|plz|kindly|can you|could you|would you|will you|can u|could u)\b/i;
const QUESTION_OPENER = /^\s*(?:what|why|how|when|where|who|which|whose|did|does|do (?:you|we|i|they)|is|are|was|were|will|would|should|shall|could|can|may|might|has|have|had)\b/i;
const SENTENCE_SPLIT = /(?<=[.!?])\s+|\n+/;
const CLAUSE_SPLIT = /[.;!?]+|,\s*|\s+(?:and|then|but|so)\s+/i;
// A conditional ("if the tests fail, restart it") is an instruction for later, not a command now.
const CONDITIONAL = /\b(?:if|unless|in case|whenever|once|when)\b/i;
// An explicit hold ("okay, wait for my approval") cancels a broad acknowledgement.
const HOLD = /\b(?:wait|hold (?:on|off|it)|not yet|pause|(?:don't|do not) (?:start|continue|proceed|resume|do anything)|before (?:doing|you do|starting|continuing))\b/i;
const LEADING_FILLER = /^(?:(?:ok(?:ay)?|yes|yeah|yep|sure|alright|no|nah|so|then|now|just|please|pls|plz|kindly|go ahead and|can you|could you|would you|will you|can u|could u)\b[\s,!:-]*)+/i;
// A bare verb means this task only when its whole object is the task ("restart this server" and
// "continue with the explanation" do not): an optional task noun, then only adverbs like "now".
const TASK_NOUN = /^(?:the (?:task|run|job|work|agent|subagent|review|plan|process|whole thing)|(?:this|that) (?:task|run|job)|it|this|that|them|everything|all|task)\b/i;
const TRAILING_WORDS = /^(?:(?:now|right now|for now|again|over|from scratch|please|pls|asap|immediately|anyway|here|then|too)\b[\s!.]*)*$/i;
const CANCEL_VERB = /^(?:cancel|abort|stop|halt|kill)\b/i;
const CANCEL_PHRASE = /^(?:do not|don't|dont) (?:continue|proceed|resume|keep going|go on)\b/i;
const RERUN_VERB = /^(?:rerun|re-run|restart|redo)\b/i;
const RERUN_PHRASE = /^(?:start (?:(?:it|this|that|the task|the run|everything) )?(?:again|over|from scratch)|run (?:(?:it|this|that|the task) )?again)\b/i;
const RESUME_VERB = /^(?:resume|retry|unpause)\b/i;
const RESUME_PHRASE = /^try (?:(?:it|that|this) )?again\b/i;
const CONTINUE_VERB = /^(?:continue|proceed|keep going|carry on|go ahead)\b/i;
const GO_AHEAD = /^(?:go ahead|proceed|continue|keep going|carry on|do it|do that|apply|use that plan)\b/i;
const STANDALONE_APPROVAL = /^\s*(?:ok(?:ay)?|yes|yep|sure|go ahead|proceed|continue|keep going|carry on|do it|do that|apply|sounds good|ready|use that plan)[\s.!]*$/i;

export type TaskControlCommand = 'cancel' | 'rerun' | 'resume';

function taskControlCandidate(message: string): string {
  const raw = String(message || '').trim();
  if (!raw || raw.length <= MAX_TASK_CONTROL_DIRECTIVE_CHARS) return raw;
  const first = raw.split(/(?<=[.!?])\s+|\n/)[0]?.trim() || '';
  return first.length <= MAX_LEADING_COMMAND_CHARS ? first : '';
}

function verbAimedAtTask(command: string, verb: RegExp, allowWith = false, requireNoun = false): boolean {
  const match = command.match(verb);
  if (!match) return false;
  let tail = command.slice(match[0].length).replace(/^[\s,!:-]+/, '').trim();
  // continue/go ahead may say "with the task" or "the task with shorter waits"; "with X" alone is not the task.
  if (allowWith && /^with\s+/i.test(tail)) {
    tail = tail.replace(/^with\s+/i, '');
    if (!TASK_NOUN.test(tail)) return false;
  }
  const noun = tail.match(TASK_NOUN);
  if (requireNoun && !noun) return false;
  if (noun) tail = tail.slice(noun[0].length).trim();
  if (TRAILING_WORDS.test(tail)) return true;
  return allowWith && !!noun && /^with\b/i.test(tail);
}

/** The task-control command a person's message issues, or null when it issues none. */
export function classifyTaskControlCommand(message: string, opts?: { allowBroadApproval?: boolean }): TaskControlCommand | null {
  const candidate = taskControlCandidate(message).replace(QUOTED_SEGMENT, ' ').trim();
  if (!candidate) return null;
  // Questions (unless phrased as a polite request) and conditionals drop out sentence by sentence,
  // so "Stop the task. Why did it fail?" still stops while "Will it restart?" never reruns.
  const sentences = candidate
    .split(SENTENCE_SPLIT)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence && (POLITE_REQUEST.test(sentence) || !(QUESTION_OPENER.test(sentence) || /\?\s*$/.test(sentence))))
    .filter((sentence) => !CONDITIONAL.test(sentence));
  const hold = HOLD.test(candidate);
  let rerun = false;
  let resume = false;
  let broad = !hold && STANDALONE_APPROVAL.test(candidate);
  for (const sentence of sentences) {
    for (const part of sentence.split(CLAUSE_SPLIT)) {
      const command = String(part || '').trim().replace(LEADING_FILLER, '').trim();
      if (!command) continue;
      if (CANCEL_PHRASE.test(command) || verbAimedAtTask(command, CANCEL_VERB)) return 'cancel';
      if (RERUN_PHRASE.test(command) || verbAimedAtTask(command, RERUN_VERB)) rerun = true;
      else if (RESUME_PHRASE.test(command) || verbAimedAtTask(command, RESUME_VERB) || verbAimedAtTask(command, CONTINUE_VERB, true, true)) resume = true;
      if (!hold && verbAimedAtTask(command, GO_AHEAD, true)) broad = true;
    }
  }
  if (rerun) return 'rerun';
  return resume || (opts?.allowBroadApproval && broad) ? 'resume' : null;
}

export type RecoveryMessageIntent = TaskControlCommand | 'conversation';

/**
 * What a message sent to a blocked task's recovery conversation asks for.
 * Team-manager guidance is composed by the runtime as an explicit instruction
 * and keeps its keyword routing; a person's message must issue a command.
 */
export function classifyRecoveryMessageIntent(message: string, source: string): RecoveryMessageIntent {
  const text = String(message || '').trim();
  if (!text) return 'conversation';
  if (source === 'team_manager') {
    if (isCancelIntent(text)) return 'cancel';
    if (/\b(rerun|re-run|restart|start again|from scratch)\b/i.test(text)) return 'rerun';
    return isResumeIntent(text) ? 'resume' : 'conversation';
  }
  return classifyTaskControlCommand(text, { allowBroadApproval: source === 'task_panel' }) || 'conversation';
}

export function isStatusQuestion(message: string): boolean {
  return /\?|^\s*(what|why|how|status|did|where|when)\b/i.test(message)
    || /\b(what happened|why did|status|stuck|failed|error|progress|what went wrong)\b/i.test(message);
}

export function isTaskListIntent(message: string): boolean {
  return /\b(what|which|show|list)\b.*\b(background\s+)?tasks?\b/i.test(message)
    || /\b(background\s+)?tasks?\b.*\b(do we have|running|active|current)\b/i.test(message);
}

export function isAdjustmentIntent(message: string): boolean {
  return /\b(instead|change|adjust|update|only|skip|don't|do not|use|delete|remove|clear|keep|retry|try again)\b/i.test(message);
}

export function getLatestPauseContext(task: TaskRecord): { reason: string; detail: string } {
  const journal = [...(task.journal || [])].reverse();
  if (task.status === 'failed') {
    // Failed tasks must report the real failure (e.g. a provider 429), not
    // the generic "paused" fallback that used to hide every Brain failure.
    const latestError = journal.find((j) => j.type === 'error');
    const summary = String(task.finalSummary || '').trim();
    if (latestError) {
      return {
        reason: String(latestError.content || summary || 'failed').slice(0, 220),
        detail: String(latestError.detail || (latestError.content ? summary : '') || '').slice(0, 420),
      };
    }
    return { reason: (summary || 'failed').slice(0, 220), detail: summary.length > 220 ? summary.slice(0, 420) : '' };
  }
  const latestPause = journal.find((j) => j.type === 'pause');
  if (latestPause) {
    return {
      reason: String(latestPause.content || '').replace(/^Task paused for assistance:\s*/i, '').slice(0, 220),
      detail: String(latestPause.detail || '').slice(0, 420),
    };
  }
  if (task.pauseReason) return { reason: task.pauseReason, detail: '' };
  if (task.status === 'paused') return { reason: 'paused', detail: '' };
  return { reason: '', detail: '' };
}

export function summarizeTaskRecord(task: TaskRecord): Record<string, any> {
  const total = Array.isArray(task.plan) ? task.plan.length : 0;
  const step = Math.min((task.currentStepIndex || 0) + 1, Math.max(1, total));
  const done = (task.plan || []).filter((s) => s.status === 'done' || s.status === 'skipped').length;
  const latestPause = getLatestPauseContext(task);
  return {
    task_id: task.id,
    ...describeTaskRoute(task),
    title: task.title,
    status: task.status,
    pause_reason: task.pauseReason || null,
    step,
    total_steps: Math.max(1, total),
    completed_steps: done,
    last_issue: latestPause.reason || null,
    last_issue_detail: latestPause.detail || null,
    channel: task.channel,
    session_id: task.sessionId,
    last_progress_at: task.lastProgressAt,
    last_progress_iso: new Date(task.lastProgressAt).toISOString(),
    started_at: task.startedAt,
    started_at_iso: new Date(task.startedAt).toISOString(),
    completed_at: task.completedAt || null,
    completed_at_iso: task.completedAt ? new Date(task.completedAt).toISOString() : null,
  };
}

export function buildBlockedTaskStatusMessage(task: TaskRecord): string {
  const summary = summarizeTaskRecord(task);
  const lines = [
    `Task status: ${summary.title}`,
    `Status: ${summary.status}`,
    `Step: ${summary.step}/${summary.total_steps} (${summary.completed_steps} completed)`,
    summary.last_issue ? `Last issue: ${summary.last_issue}` : '',
    summary.last_issue_detail ? `Details: ${summary.last_issue_detail}` : '',
    `Task ID: ${summary.task_id}`,
    `You can say: "resume task ${summary.task_id}" or "rerun task ${summary.task_id}".`,
  ];
  return lines.filter(Boolean).join('\n');
}

export function parseTaskStatusFilter(raw: any): TaskStatus[] | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const valid = new Set<TaskStatus>([
    'queued',
    'running',
    'paused',
    'stalled',
    'needs_assistance',
    'failed',
    'complete',
    'waiting_subagent',
  ]);
  const values = String(raw)
    .split(/[,\s]+/)
    .map(v => v.trim())
    .filter(Boolean) as TaskStatus[];
  const filtered = values.filter(v => valid.has(v));
  return filtered.length > 0 ? filtered : undefined;
}

export function getTaskScopeBuckets(sessionId: string, statuses?: TaskStatus[]) {
  const all = listTasks(statuses ? { status: statuses } : undefined).sort((a, b) => b.lastProgressAt - a.lastProgressAt);
  const sessionTasks = all.filter(t => t.sessionId === sessionId);
  const channel = inferTaskChannelFromSession(sessionId);
  const channelTasks = all.filter(t => t.channel === channel && t.sessionId !== sessionId);
  return { all, sessionTasks, channelTasks, channel };
}

/**
 * Read-only task scope lookup. Keep list/latest and candidate discovery on the
 * compact index; mutation paths load only the selected full task record.
 */
export function getTaskScopeSummaryBuckets(sessionId: string, statuses?: TaskStatus[]) {
  const all = listTaskSummaries(statuses ? { status: statuses } : undefined)
    .sort((a, b) => b.lastProgressAt - a.lastProgressAt);
  const sessionTasks = all.filter((task) => task.sessionId === sessionId);
  const channel = inferTaskChannelFromSession(sessionId);
  const channelTasks = all.filter((task) => task.channel === channel && task.sessionId !== sessionId);
  return { all, sessionTasks, channelTasks, channel };
}

export function parseTaskIdFromText(text: string): string | null {
  const m = String(text || '').match(/\b([a-f0-9]{8}-[a-f0-9-]{27,})\b/i);
  return m ? m[1] : null;
}

export function launchBackgroundTaskRunner(taskId: string): void {
  const { handleChat, telegramChannel, makeBroadcastForTask } = getDeps();
  const runner = new BackgroundTaskRunner(taskId, handleChat, makeBroadcastForTask(taskId), telegramChannel);
  runner.start().catch(err => console.error(`[BackgroundTaskRunner] task_control start ${taskId} error:`, err.message));
}

export function steerTask(
  taskId: string,
  rawMessage: string,
  opts?: { source?: string; resumeAfterMessage?: boolean },
): TaskControlResponse {
  const task = loadTask(taskId);
  const message = String(rawMessage || '').trim();
  if (!task) return { success: false, action: 'steer', code: 'not_found', message: `Task not found: ${taskId}` };
  if (!message) return { success: false, action: 'steer', code: 'missing_message', message: 'A steer message is required.' };
  if (task.status === 'complete' || task.status === 'failed') {
    const completedAgentTask = isImmutableCompletedAgentTask(task);
    return {
      success: false,
      action: 'steer',
      code: completedAgentTask ? 'completed_agent_task_immutable' : 'terminal',
      message: completedAgentTask
        ? completedAgentTaskFollowUpMessage(task)
        : `Task "${task.title}" is ${task.status}; create a new task for additional work.`,
    };
  }

  const source = String(opts?.source || 'task_control').trim() || 'task_control';
  const instruction = [
    '[TASK USER STEER — HIGHEST PRIORITY]',
    message,
    '',
    'Apply this guidance to the CURRENT task and current plan. Do not create or dispatch a second task.',
    'Preserve completed work unless this guidance explicitly replaces it.',
    '[/TASK USER STEER]',
  ].join('\n');
  const existing = Array.isArray(task.resumeContext?.messages) ? task.resumeContext.messages : [];
  updateResumeContext(task.id, {
    onResumeInstruction: instruction,
    messages: [...existing, { role: 'user', content: instruction, timestamp: Date.now() }].slice(-80),
  });
  appendJournal(task.id, { type: 'status_push', content: `Task steer from ${source}: ${message.slice(0, 220)}` });

  const liveSteer = addPendingRuntimeSteerForTask(task.id, {
    message: instruction,
    source,
    kind: 'correction',
    requiresWorkerResponse: true,
  });

  let resumed = false;
  if (!liveSteer.ok && opts?.resumeAfterMessage === true && ['paused', 'stalled', 'needs_assistance', 'awaiting_user_input', 'queued'].includes(task.status)) {
    updateTaskStatus(task.id, 'queued', { pauseReason: undefined });
    launchBackgroundTaskRunner(task.id);
    resumed = true;
  }

  const refreshed = loadTask(task.id) || task;
  return {
    success: true,
    action: 'steer',
    task: summarizeTaskRecord(refreshed),
    steered: liveSteer.ok,
    queued: !liveSteer.ok,
    resumed,
    event_id: liveSteer.event?.id,
    message: liveSteer.ok
      ? `Steered the active task "${task.title}". The guidance will join its current model loop.`
      : resumed
        ? `Added guidance to "${task.title}" and resumed the same task.`
        : `Added guidance to "${task.title}" for its next task round. No new task was created.`,
  } as TaskControlResponse;
}

export function completePlainGatewayRestartTask(taskId: string): boolean {
  const task = loadTask(taskId);
  if (!task || task.status === 'complete' || task.status === 'failed') return false;
  const { makeBroadcastForTask } = getDeps();
  const broadcast = makeBroadcastForTask(task.id);
  const finalSummary = 'Gateway restarted successfully using the quick restart path. No npm build was run.';
  task.status = 'complete';
  task.pauseReason = undefined;
  task.pausedAt = undefined;
  task.pausedAtStepIndex = undefined;
  task.completedAt = Date.now();
  task.lastProgressAt = Date.now();
  task.finalSummary = finalSummary;
  task.verificationStatus = task.taskKind === 'run_once' ? 'complete' : task.verificationStatus;
  task.plan = (Array.isArray(task.plan) ? task.plan : []).map((step) => ({ ...step, status: 'done', completedAt: step.completedAt || Date.now() }));
  task.currentStepIndex = task.plan.length;
  saveTask(task);
  appendJournal(task.id, { type: 'status_push', content: 'Quick gateway restart succeeded; task completed at the persisted restart boundary.' });
  if (task.voiceDispatch?.workgroupId) {
    updateVoiceWorkgroupWorkerStatus(task.voiceDispatch.workgroupId, task.id, 'complete', {
      completedSteps: task.plan.map((step) => step.description).filter(Boolean),
      finalResult: finalSummary,
      updatedAt: Date.now(),
    });
  }
  if (task.originatingSessionId && task.suppressOriginDelivery !== true) {
    addMessage(task.originatingSessionId, { role: 'assistant', content: finalSummary, timestamp: Date.now() } as any, {
      disableMemoryFlushCheck: true,
      disableCompactionCheck: true,
    } as any);
  }
  broadcast({ type: 'task_complete', taskId: task.id, summary: finalSummary });
  broadcast({ type: 'task_notification', taskId: task.id, sessionId: task.originatingSessionId || task.sessionId, channel: task.channel, message: finalSummary });
  if (task.voiceDispatch?.workgroupId && task.originatingSessionId) {
    broadcast({
      type: 'voice_worker_update',
      id: `voice_worker_${task.id}_restart_complete_${Date.now()}`,
      sessionId: task.originatingSessionId,
      workgroupId: task.voiceDispatch.workgroupId,
      taskId: task.id,
      title: task.title,
      kind: 'complete',
      critical: true,
      status: 'complete',
      text: `${task.title} completed. ${finalSummary}`,
      currentStep: '',
      completedSteps: task.plan.map((step) => step.description).filter(Boolean),
      recentActivity: task.journal.slice(-6).map((entry) => ({ at: entry.t, type: entry.type, detail: entry.content })),
      finalResult: finalSummary,
      timestamp: Date.now(),
    });
  }
  return true;
}

export function isImmutableCompletedAgentTask(task: TaskRecord | null | undefined): boolean {
  return !!task && task.status === 'complete' && (!!task.subagentProfile || !!task.teamSubagent);
}

function completedAgentTaskFollowUpMessage(task: TaskRecord): string {
  return `Completed subagent task "${task.title}" is immutable and cannot be reopened. Delegate the next milestone or follow-up as a new task (for example with message_subagent / agent_chat_ops(action="delegate")) and reference task ${task.id} in its context when useful.`;
}

/** Reopens an eligible completed non-agent task for one explicit follow-up. */
export function appendScopedTaskContinuation(task: TaskRecord, followUp: string): TaskRecord {
  const note = String(followUp || '').trim();
  if (task.status !== 'complete') throw new Error('only complete tasks can be continued');
  if (isImmutableCompletedAgentTask(task)) throw new Error(completedAgentTaskFollowUpMessage(task));
  if (!note) throw new Error('scoped continuation requires new work');
  const evidence = getEvidenceBusSnapshot(task.id);
  task.continuationHistory = [
    ...(task.continuationHistory || []),
    {
      continuedAt: Date.now(),
      finalSummary: task.finalSummary,
      completedAt: task.completedAt,
      currentStepIndex: task.currentStepIndex,
      plan: (task.plan || []).map((step) => ({ ...step })),
      evidence: evidence || undefined,
      note: note.slice(0, 2_000),
    },
  ].slice(-12);
  const nextIndex = task.plan.length;
  task.plan = [...task.plan, { index: nextIndex, description: note.slice(0, 1_000), status: 'pending' }];
  task.currentStepIndex = nextIndex;
  task.status = 'queued';
  task.pauseReason = undefined;
  task.completedAt = undefined;
  task.finalSummary = undefined;
  const resumeMessages = Array.isArray(task.resumeContext?.messages) ? task.resumeContext.messages : [];
  task.resumeContext = {
    ...(task.resumeContext || { messages: [], browserSessionActive: false, round: 0, orchestrationLog: [] }),
    messages: [...resumeMessages, {
      role: 'user',
      content: `[SCOPED TASK CONTINUATION]\nThe prior completed work, plan, final summary, and evidence are preserved in continuation history. Do only this additional requirement: ${note}`,
      timestamp: Date.now(),
    }].slice(-80),
  };
  saveTask(task);
  appendJournal(task.id, { type: 'plan_mutation', content: `task_control continue appended scoped follow-up step ${nextIndex + 1}: ${note.slice(0, 180)}` });
  return loadTask(task.id) || task;
}

export async function handleTaskControlAction(sessionId: string, args: any): Promise<TaskControlResponse> {
  const action = String(args?.action || '').trim().toLowerCase();
  const taskId = String(args?.task_id || args?.id || '').trim();
  const includeAllSessions = args?.include_all_sessions === true;
  const note = String(args?.note || '').trim();
  const limitRaw = Number(args?.limit);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(100, Math.floor(limitRaw)) : 20;
  const statusFilter = parseTaskStatusFilter(args?.status);

  if (!action) {
    return { success: false, action: 'unknown', code: 'invalid_action', message: 'task_control requires action.' };
  }

  if (action === 'list' || action === 'latest') {
    const statuses = statusFilter || (action === 'list' ? ACTIVE_TASK_STATUSES : undefined);
    const scope = getTaskScopeSummaryBuckets(sessionId, statuses);
    const tasks = includeAllSessions
      ? scope.all
      : [...scope.sessionTasks, ...scope.channelTasks];
    if (action === 'latest') {
      const latest = tasks[0] || null;
      return {
        success: true,
        action,
        scope: includeAllSessions ? 'all_sessions' : `session+${scope.channel}`,
        task: latest ? summarizeTaskRecord(latest as unknown as TaskRecord) : null,
        message: latest ? `Latest task is "${latest.title}" (${latest.status}).` : 'No tasks found.',
      };
    }
    const summarized = tasks.slice(0, limit).map((task) => summarizeTaskRecord(task as unknown as TaskRecord));

    // Also include scheduled (cron) jobs so the agent can answer questions like
    // "what scheduled tasks do we have" without needing a separate schedule_job(list) call
    const { cronScheduler: _cs } = getDeps();
    const scheduledJobs = args?.include_scheduled === true ? _cs.getJobs().slice(0, limit).map((j: any) => ({
      id: j.id,
      kind: 'scheduled_job',
      name: j.name,
      schedule: j.schedule || null,
      team_id: j.team_id || null,
      subagent_id: j.subagent_id || null,
      type: j.type,
      status: j.status,
      enabled: j.enabled,
      nextRun: j.nextRun || null,
      lastRun: j.lastRun || null,
      lastResult: j.lastResult ? String(j.lastResult).slice(0, 120) : null,
    })) : [];

    const totalMsg = [
      summarized.length > 0 ? `${summarized.length} background task(s)` : null,
      scheduledJobs.length > 0 ? `${scheduledJobs.length} scheduled job(s)` : null,
    ].filter(Boolean).join(', ');

    return {
      success: true,
      action,
      scope: includeAllSessions ? 'all_sessions' : `session+${scope.channel}`,
      tasks: summarized,
      scheduled_jobs: scheduledJobs,
      message: totalMsg ? `Found ${totalMsg}.` : 'No background tasks or scheduled jobs found.',
    };
  }
  const watchPolicyDenial = evaluateInternalWatchTaskControlPolicy(getCurrentInternalWatchTurnContext(), args);
  if (watchPolicyDenial) return watchPolicyDenial;

  if (action === 'list_approvals') {
    if (!taskId) return { success: false, action, code: 'missing_task_id', message: 'task_control(list_approvals) requires task_id.' };
    const task = loadTask(taskId);
    if (!task) return { success: false, action, code: 'not_found', message: `Task not found: ${taskId}` };
    const approvals = getApprovalQueue().listPending()
      .filter((approval) => String(approval.taskId || '') === task.id)
      .map(serializeApprovalForClient);
    return {
      success: true,
      action,
      task: summarizeTaskRecord(task),
      approvals,
      message: approvals.length === 1
        ? `Task "${task.title}" has 1 pending approval.`
        : `Task "${task.title}" has ${approvals.length} pending approvals.`,
    };
  }

  if (action === 'resolve_approval') {
    if (!taskId) return { success: false, action, code: 'missing_task_id', message: 'task_control(resolve_approval) requires task_id.' };
    const approvalId = String(args?.approval_id || args?.approvalId || '').trim();
    if (!approvalId) return { success: false, action, code: 'missing_approval_id', message: 'task_control(resolve_approval) requires approval_id.' };
    if (args?.user_authorized !== true) {
      return {
        success: false,
        action,
        code: 'explicit_user_authorization_required',
        message: 'Set user_authorized=true only after the user explicitly told Prometheus to approve or reject this task approval in the current conversation.',
      };
    }
    if (/^(task_|task_recovery_|task_resume_brief_|subagent_|run_once_|cron_|schedule_|auto_|team_dispatch_|team_member_room_|team_coord_|proposal_|code_exec|background_)/i.test(String(sessionId || ''))) {
      return { success: false, action, code: 'task_cannot_self_approve', message: 'A task/subagent session cannot resolve task approvals. The user-facing Prometheus session must do it.' };
    }
    const task = loadTask(taskId);
    if (!task) return { success: false, action, code: 'not_found', message: `Task not found: ${taskId}` };
    const approval = getApprovalQueue().get(approvalId);
    if (!approval || String(approval.taskId || '') !== task.id) {
      return { success: false, action, code: 'approval_not_linked', message: `Approval ${approvalId} is not linked to task ${task.id}.` };
    }
    const rawDecision = String(args?.decision || '').trim().toLowerCase();
    const decision = rawDecision === 'approve' || rawDecision === 'approved'
      ? 'approved'
      : rawDecision === 'reject' || rawDecision === 'rejected' || rawDecision === 'deny' || rawDecision === 'denied'
        ? 'rejected'
        : '';
    if (!decision) return { success: false, action, code: 'invalid_decision', message: 'decision must be approve or reject.' };
    const rawScope = String(args?.grant_scope || args?.grantScope || 'once').trim().toLowerCase();
    if (!['once', 'session', 'always'].includes(rawScope)) {
      return { success: false, action, code: 'invalid_grant_scope', message: 'grant_scope must be once, session, or always.' };
    }
    const resolved = resolveApprovalDecision({
      approvalId,
      decision,
      resolvedBy: `prometheus:${sessionId}`,
      grantScope: rawScope === 'once' ? '' : rawScope as 'session' | 'always',
    });
    if (!resolved.success) {
      return { success: false, action, code: 'approval_resolution_failed', message: resolved.error || 'Could not resolve approval.' };
    }
    appendJournal(task.id, {
      type: decision === 'approved' ? 'resume' : 'status_push',
      content: `Task approval ${approvalId} ${decision} by Prometheus after explicit user authorization.`,
    });
    broadcastWS({ type: 'task_panel_update', taskId: task.id });
    return {
      success: true,
      action,
      decision,
      approval: resolved.approval ? serializeApprovalForClient(resolved.approval) : null,
      task: summarizeTaskRecord(loadTask(task.id) || task),
      message: `${decision === 'approved' ? 'Approved' : 'Rejected'} task approval ${approvalId}.`,
    };
  }

  if (action === 'get') {
    if (!taskId) return { success: false, action, code: 'missing_task_id', message: 'task_control(get) requires task_id.' };
    const task = loadTask(taskId);
    if (!task && /^team_bg_/i.test(taskId)) {
      // Background team dispatches live in the team dispatch runtime, not the task store.
      const { observeTeamBackgroundDispatch } = require('../internal-watch/internal-watch-runner');
      const obs = observeTeamBackgroundDispatch(taskId);
      if (obs?.exists) {
        return {
          success: true,
          action,
          task: obs as any,
          message: `Team background dispatch ${taskId} (${obs.agentId}) is ${obs.status}.`,
        } as any;
      }
      return { success: false, action, code: 'not_found', message: `Team background dispatch not found: ${taskId}. It may have been lost in a gateway restart (team_bg results are in-memory); check team_manage(status) dispatches.` };
    }
    if (!task) return { success: false, action, code: 'not_found', message: `Task not found: ${taskId}` };
    return { success: true, action, task: summarizeTaskRecord(task), message: `Loaded task "${task.title}".` };
  }

  const resolveCandidateForAction = (candidateAction: 'resume' | 'rerun' | 'continue' | 'pause' | 'cancel' | 'delete' | 'steer') => {
    if (taskId) {
      const exact = loadTask(taskId);
      if (!exact) return { task: null as TaskRecord | null, err: `Task not found: ${taskId}` };
      return { task: exact, err: '' };
    }

    const preferredStatuses: TaskStatus[] =
      candidateAction === 'rerun' || candidateAction === 'continue'
        ? ['needs_assistance', 'stalled', 'paused', 'awaiting_user_input', 'failed', 'complete']
        : candidateAction === 'delete'
          ? ['needs_assistance', 'stalled', 'paused', 'awaiting_user_input', 'failed', 'queued', 'complete', 'waiting_subagent']
          // 'running' included so tasks stuck in running state (dead runner) can be resumed
          : ['needs_assistance', 'stalled', 'paused', 'awaiting_user_input', 'failed', 'queued', 'running'];
    const scope = getTaskScopeSummaryBuckets(sessionId, preferredStatuses);
    let preferred = [...scope.sessionTasks, ...scope.channelTasks];
    if (preferred.length === 0) {
      preferred = scope.all;
    }
    if (preferred.length === 0) {
      return { task: null as TaskRecord | null, err: 'No matching task found in current scope.' };
    }
    if (preferred.length === 1) {
      const task = loadTask(preferred[0].id);
      return task ? { task, err: '' } : { task: null as TaskRecord | null, err: 'Task could not be loaded.' };
    }
    return {
      task: null as TaskRecord | null,
      err: 'AMBIGUOUS',
      candidates: preferred.slice(0, 3)
        .map((summary) => loadTask(summary.id))
        .filter((task): task is TaskRecord => !!task),
    };
  };

  if (action === 'steer' || action === 'message') {
    const resolved = resolveCandidateForAction('steer');
    if (!resolved.task) {
      if (resolved.err === 'AMBIGUOUS') {
        return {
          success: false,
          action: 'steer',
          code: 'ambiguous',
          message: 'Multiple active tasks match. Provide task_id so guidance is not sent to the wrong task.',
          candidates: (resolved.candidates || []).map(summarizeTaskRecord),
        };
      }
      return { success: false, action: 'steer', code: 'no_candidate', message: resolved.err };
    }
    return steerTask(
      resolved.task.id,
      String(args?.message || args?.instruction || args?.guidance || args?.note || ''),
      {
        source: String(args?.source || 'task_control'),
        resumeAfterMessage: args?.resume_after_message === true || args?.resumeAfterMessage === true,
      },
    );
  }

  if (action === 'continue') {
    const resolved = resolveCandidateForAction('continue');
    if (!resolved.task) {
      return { success: false, action, code: resolved.err === 'AMBIGUOUS' ? 'ambiguous' : 'no_candidate', message: resolved.err };
    }
    const task = loadTask(resolved.task.id);
    if (!task) return { success: false, action, code: 'not_found', message: `Task not found: ${resolved.task.id}` };
    if (task.status !== 'complete') {
      return { success: false, action, code: 'not_complete', task: summarizeTaskRecord(task), message: `Task "${task.title}" is ${task.status}; use resume or steer for the existing run.` };
    }
    if (isImmutableCompletedAgentTask(task)) {
      return { success: false, action, code: 'completed_agent_task_immutable', task: summarizeTaskRecord(task), message: completedAgentTaskFollowUpMessage(task) };
    }
    const followUp = String(args?.new_work || args?.newWork || args?.note || args?.message || '').trim();
    if (!followUp) {
      return { success: false, action, code: 'missing_new_work', message: 'task_control(continue) requires new_work describing the scoped missing requirement.' };
    }
    const refreshedForContinuation = appendScopedTaskContinuation(task, followUp);
    launchBackgroundTaskRunner(task.id);
    const refreshed = loadTask(task.id) || refreshedForContinuation;
    return { success: true, action, task: summarizeTaskRecord(refreshed), message: `Continued task "${refreshed.title}" with one scoped follow-up step; completed work and evidence were preserved.` };
  }

  if (action === 'resume' || action === 'rerun') {
    const resolved = resolveCandidateForAction(action);
    if (!resolved.task) {
      if (resolved.err === 'AMBIGUOUS') {
        return {
          success: false,
          action,
          code: 'ambiguous',
          message: 'Multiple tasks match. Provide task_id.',
          candidates: (resolved.candidates || []).map(summarizeTaskRecord),
        };
      }
      return { success: false, action, code: 'no_candidate', message: resolved.err };
    }
    const task = loadTask(resolved.task.id);
    if (!task) return { success: false, action, code: 'not_found', message: `Task not found: ${resolved.task.id}` };
    if (isImmutableCompletedAgentTask(task)) {
      return { success: false, action, code: 'completed_agent_task_immutable', task: summarizeTaskRecord(task), message: completedAgentTaskFollowUpMessage(task) };
    }
    if (BackgroundTaskRunner.isRunning(task.id)) {
      return {
        success: true,
        action,
        task: summarizeTaskRecord(task),
        message: `Task "${task.title}" is already actively running (runner is live).`,
      };
    }

    // Status is 'running' but no active runner found — runner died without cleanup.
    // Auto-correct the stale status so the resume proceeds normally.
	    if (task.status === 'running') {
	      appendJournal(task.id, { type: 'status_push', content: 'Stale running status detected (no active runner). Auto-correcting to paused for resume.' });
	      BackgroundTaskRunner.forceRelease(task.id); // clear any ghost activeRunners entry
	      updateTaskStatus(task.id, 'paused', { pauseReason: 'error' });
	      task.status = 'paused'; // keep local ref in sync
	    }

	    const activeBuildRepair = task.proposalExecution?.buildFailure;
	    const activeRepairProposalId = String(activeBuildRepair?.repairProposalId || '').trim();
	    const activeRepairTaskId = String(activeBuildRepair?.repairTaskId || '').trim();
	    const isBlockedOnRepair = !!activeBuildRepair
	      && activeBuildRepair.status !== 'resolved'
	      && (task.pauseReason === 'blocked_on_repair' || !!activeRepairProposalId || !!activeRepairTaskId);
	    if (isBlockedOnRepair) {
	      return {
	        success: false,
	        action,
	        code: 'blocked_on_repair',
	        task: summarizeTaskRecord(task),
	        message: `Task "${task.title}" is blocked on a linked repair${activeRepairProposalId ? ` proposal ${activeRepairProposalId}` : ''}${activeRepairTaskId ? ` (task ${activeRepairTaskId})` : ''}. Approve or finish that repair flow before resuming or rerunning the original task.`,
	      };
	    }

    const execution = task.proposalExecution;
    if (execution?.proposalId && !execution.teamExecution && !task.teamSubagent && !task.subagentProfile && task.executorSource !== 'task_pin') {
      const proposal = loadProposal(execution.proposalId);
      const approved = proposal?.approvalSnapshot?.snapshot || proposal;
      if (approved && !approved.teamExecution && !approved.executorProviderId && !approved.executorModel) {
        Object.assign(task, proposalRoute(approved));
      }
    }
    if (action === 'resume') {
      if (task.status === 'complete') {
        return { success: false, action, code: 'already_complete', message: `Task "${task.title}" is complete. Create a new task for additional work.` };
      }
      const previousFailureMessage = buildPreviousFailureResumeMessage(task, 'resume', note);
      if (previousFailureMessage) {
        const resumeMessages = Array.isArray(task.resumeContext?.messages) ? task.resumeContext.messages : [];
        task.resumeContext = {
          ...(task.resumeContext || {
            messages: [],
            browserSessionActive: false,
            round: 0,
            orchestrationLog: [],
          }),
          messages: [...resumeMessages, previousFailureMessage].slice(-80),
        };
      }
      // Persist the recovered route before queueing. Saving the old record
      // afterwards would restore the paused status and erase the resume entry.
      task.selfHealAttempts = 0;
      task.resynthAttempts = 0;
      task.pendingClarificationQuestion = undefined;
      if (task.status === 'failed') {
        task.completedAt = undefined;
        task.finalSummary = undefined;
      }
      saveTask(task);
      reopenFailedProposal(execution?.proposalId, task.id);
      updateTaskStatus(task.id, 'queued');
      appendJournal(task.id, { type: 'resume', content: `task_control resume${note ? `: ${note.slice(0, 220)}` : ''}` });
      if (note) {
        const refreshedTaskForNote = loadTask(task.id) || task;
        const resumeMessages = Array.isArray(refreshedTaskForNote.resumeContext?.messages) ? refreshedTaskForNote.resumeContext.messages : [];
        updateResumeContext(task.id, {
          messages: [
            ...resumeMessages,
            { role: 'user', content: `[TASK USER FOLLOW-UP]\n${note}`, timestamp: Date.now() },
          ].slice(-80),
        });
      }
      launchBackgroundTaskRunner(task.id);
      const refreshed = loadTask(task.id) || task;
      return {
        success: true,
        action,
        task: summarizeTaskRecord(refreshed),
        message: `Resumed task "${refreshed.title}" at step ${refreshed.currentStepIndex + 1}/${Math.max(1, refreshed.plan.length)}.`,
      };
    }

    // rerun
    const previousFailureMessage = buildPreviousFailureResumeMessage(task, 'rerun', note);
    task.status = 'queued';
    task.pauseReason = undefined;
    task.currentStepIndex = 0;
    task.completedAt = undefined;
    task.finalSummary = undefined;
    task.lastToolCall = undefined;
    task.lastToolCallAt = undefined;
    task.lastProgressAt = Date.now();
    task.plan = (task.plan || []).map((step, idx) => ({
      ...step,
      index: idx,
      status: 'pending',
      completedAt: undefined,
      notes: undefined,
    }));
    task.resumeContext = {
      ...(task.resumeContext || {
        messages: [],
        browserSessionActive: false,
        round: 0,
        orchestrationLog: [],
      }),
      messages: [],
      browserSessionActive: false,
      browserUrl: undefined,
      round: 0,
      orchestrationLog: [],
      fileOpState: undefined,
    };
    if (previousFailureMessage) {
      task.resumeContext.messages = [previousFailureMessage];
    }
    saveTask(task);
    reopenFailedProposal(execution?.proposalId, task.id);
    appendJournal(task.id, { type: 'status_push', content: `task_control rerun${note ? `: ${note.slice(0, 220)}` : ''}` });
    launchBackgroundTaskRunner(task.id);
    const refreshed = loadTask(task.id) || task;
    return {
      success: true,
      action,
      task: summarizeTaskRecord(refreshed),
      message: `Rerunning task "${refreshed.title}" from step 1/${Math.max(1, refreshed.plan.length)}.`,
    };
  }

  if (action === 'pause' || action === 'cancel') {
    const resolved = resolveCandidateForAction(action as any);
    if (!resolved.task) {
      if (resolved.err === 'AMBIGUOUS') {
        return {
          success: false,
          action,
          code: 'ambiguous',
          message: 'Multiple tasks match. Provide task_id.',
          candidates: (resolved.candidates || []).map(summarizeTaskRecord),
        };
      }
      return { success: false, action, code: 'no_candidate', message: resolved.err };
    }
    if (action === 'cancel' && args?.confirm !== true) {
      return { success: false, action, code: 'needs_confirmation', message: 'cancel requires confirm=true.' };
    }
    const task = loadTask(resolved.task.id);
    if (!task) return { success: false, action, code: 'not_found', message: `Task not found: ${resolved.task.id}` };
    if (isImmutableCompletedAgentTask(task)) {
      return { success: false, action, code: 'completed_agent_task_immutable', task: summarizeTaskRecord(task), message: completedAgentTaskFollowUpMessage(task) };
    }
    if (action === 'cancel') {
      // Cancel is terminal: route through the existing structured lifecycle (status failed,
      // no auto-retry), never a resumable paused/user_pause.
      if (task.status === 'complete' || task.status === 'failed') {
        return { success: false, action, code: 'already_terminal', task: summarizeTaskRecord(task), message: `Task "${task.title}" is already ${task.status}; nothing to cancel.` };
      }
      BackgroundTaskRunner.cancelTask(task.id, note ? `Cancelled via task_control: ${note.slice(0, 220)}` : 'Cancelled via task_control.');
      const cancelled = loadTask(task.id) || task;
      return { success: true, action, task: summarizeTaskRecord(cancelled), message: `Cancelled task "${cancelled.title}".` };
    }
    if (BackgroundTaskRunner.isRunning(task.id)) {
      BackgroundTaskRunner.requestPause(task.id);
    }
    // A task that pauses itself with a note is waiting on the user, so show it under Needs you.
    const asksUser = sessionId === `task_${task.id}` && !!note;
    if (asksUser) {
      task.pendingClarificationQuestion = note.slice(0, 2000);
      saveTask(task);
    }
    updateTaskStatus(task.id, 'paused', { pauseReason: asksUser ? 'awaiting_user_input' : 'user_pause' });
    appendJournal(task.id, { type: 'pause', content: `task_control ${action}${note ? `: ${note.slice(0, 220)}` : ''}` });
    const refreshed = loadTask(task.id) || task;
    return {
      success: true,
      action,
      task: summarizeTaskRecord(refreshed),
      message: `Paused task "${refreshed.title}".`,
    };
  }

  if (action === 'delete') {
    if (args?.confirm !== true) {
      return { success: false, action, code: 'needs_confirmation', message: 'delete requires confirm=true.' };
    }
    const resolved = resolveCandidateForAction('delete');
    if (!resolved.task) {
      if (resolved.err === 'AMBIGUOUS') {
        return {
          success: false,
          action,
          code: 'ambiguous',
          message: 'Multiple tasks match. Provide task_id.',
          candidates: (resolved.candidates || []).map(summarizeTaskRecord),
        };
      }
      return { success: false, action, code: 'no_candidate', message: resolved.err };
    }
    if (BackgroundTaskRunner.isRunning(resolved.task.id)) {
      return { success: false, action, code: 'running', message: `Task "${resolved.task.title}" is running. Pause it before delete.` };
    }
    const ok = deleteTask(resolved.task.id);
    if (!ok) return { success: false, action, code: 'not_found', message: `Task not found: ${resolved.task.id}` };
    return { success: true, action, message: `Deleted task "${resolved.task.title}" (${resolved.task.id}).` };
  }

  return { success: false, action, code: 'invalid_action', message: `Unsupported task_control action: ${action}` };
}

export function renderTaskCandidatesForHuman(candidates: Array<Record<string, any>>): string {
  if (!Array.isArray(candidates) || candidates.length === 0) return 'No candidates found.';
  return candidates
    .slice(0, 3)
    .map((c, i) => `${i + 1}. ${c.title} [${c.status}] — Task ID: ${c.task_id}`)
    .join('\n');
}

export async function handleTaskRecoveryMessage(
  taskId: string,
  rawMessage: string,
  opts?: {
    sourceSessionId?: string;
    source?: 'chat' | 'task_panel' | 'subagent_chat' | 'team_chat' | 'team_manager';
    visibleMessage?: string;
    attachmentPreviews?: any[];
    visionAttachments?: any[];
  },
): Promise<{ handled: boolean; resumed: boolean; reply: string | null; action?: 'conversation' | 'resume' | 'rerun' | 'cancel' }> {
  const task = loadTask(taskId);
  const message = String(rawMessage || '').trim();
  if (!task || !message || !isRecoveryBlockedTask(task)) {
    return { handled: false, resumed: false, reply: null };
  }

  const source = opts?.source === 'task_panel'
    ? 'task_panel'
    : opts?.source === 'subagent_chat'
      ? 'subagent_chat'
      : opts?.source === 'team_chat'
        ? 'team_chat'
        : opts?.source === 'team_manager'
          ? 'team_manager'
          : 'chat';
  const sourceSessionId = String(opts?.sourceSessionId || task.sessionId || getTaskReplySessionIds(task)[0] || '').trim();
  const visibleMessage = String(opts?.visibleMessage || message).trim();
  const attachmentPreviews = Array.isArray(opts?.attachmentPreviews) ? opts.attachmentPreviews.slice(0, 8) : undefined;
  const intent = classifyRecoveryMessageIntent(message, source);

  if (intent === 'cancel') {
    const ctl = await handleTaskControlAction(sourceSessionId, { action: 'pause', task_id: task.id, note: message });
    const reply = ctl.success ? (ctl.message || `Paused task "${task.title}".`) : `Could not pause task "${task.title}".`;
    persistRecoveryConversationUpdate(task.id, [
      { role: 'user', content: visibleMessage, source, attachmentPreviews },
      { role: 'assistant', content: reply, source: 'system' },
    ]);
    appendJournal(task.id, { type: 'status_push', content: `Recovery conversation cancelled task: ${message.slice(0, 200)}` });
    return { handled: true, resumed: false, reply, action: 'cancel' };
  }

  if (intent === 'rerun' || intent === 'resume') {
    const approvedAction: 'resume' | 'rerun' = intent;
    const resumeBrief = await synthesizeTaskResumeBrief(task, message, approvedAction);
    const summaryReply = approvedAction === 'rerun'
      ? `Rerunning task "${task.title}" from the start with the recovery brief below.\n\n${resumeBrief}`
      : `Resuming task "${task.title}" with the recovery brief below.\n\n${resumeBrief}`;
    persistRecoveryConversationUpdate(
      task.id,
      [
        { role: 'user', content: visibleMessage, source, attachmentPreviews },
        { role: 'assistant', content: summaryReply, source: 'system' },
      ],
      {
        resumeBrief,
        approvedAction,
        clearPendingClarification: true,
      },
    );
    const ctl = await handleTaskControlAction(sourceSessionId, { action: approvedAction, task_id: task.id });
    const reply = ctl.success
      ? summaryReply
      : `${summaryReply}\n\nI prepared the recovery brief, but I could not ${approvedAction} the task automatically: ${ctl.message || 'unknown error'}`;
    appendJournal(task.id, {
      type: 'resume',
      content: `Recovery discussion approved ${approvedAction}: ${message.slice(0, 220)}`,
    });
    return { handled: true, resumed: !!ctl.success, reply, action: approvedAction };
  }

  let reply = '';
  try {
    reply = await generateTaskRecoveryReply(task, message, opts?.visionAttachments);
  } catch (err: any) {
    console.warn(`[TaskRecovery] Conversation reply failed for task ${task.id}:`, err?.message || err);
  }
  if (!reply) {
    reply = task.pauseAnalysis?.message || buildBlockedTaskStatusMessage(task);
  }
  persistRecoveryConversationUpdate(task.id, [
    { role: 'user', content: visibleMessage, source, attachmentPreviews },
    { role: 'assistant', content: reply, source: 'system' },
  ]);
  appendJournal(task.id, {
    type: 'status_push',
    content: `Recovery conversation updated via ${source}: ${message.slice(0, 200)}`,
  });
  return { handled: true, resumed: false, reply, action: 'conversation' };
}

export async function mirrorTeamManagerProposalResponse(teamId: string, managerMessage: string): Promise<{ handled: boolean; taskId?: string; resumed?: boolean }> {
  const cleanTeamId = String(teamId || '').trim();
  const message = String(managerMessage || '').trim();
  if (!cleanTeamId || !message) return { handled: false };
  const candidates = listTaskSummaries({ status: ['needs_assistance', 'awaiting_user_input', 'paused', 'stalled', 'failed'] })
    .filter((summary) => String(summary.proposalTeamId || '') === cleanTeamId)
    .sort((a, b) => Number(b.lastProgressAt || b.startedAt || 0) - Number(a.lastProgressAt || a.startedAt || 0))
    .map((summary) => loadTask(summary.id))
    .filter((task): task is TaskRecord => !!task)
    .filter((task) => String(task.proposalExecution?.teamExecution?.teamId || '') === cleanTeamId);
  const task = candidates[0];
  if (!task) return { handled: false };
  const proposalId = String(task.proposalExecution?.proposalId || '').trim();
  const labeledMessage = [
    `Manager response to proposal executor:`,
    proposalId ? `Proposal: ${proposalId}` : '',
    `Task: ${task.id}`,
    '',
    message,
  ].filter(Boolean).join('\n');
  const recoveryInstruction = `${labeledMessage}\n\nContinue the proposal task using this manager guidance.`;
  const recovery = await handleTaskRecoveryMessage(task.id, recoveryInstruction, {
    sourceSessionId: String(task.proposalExecution?.teamExecution?.managerSessionId || `team_coord_${cleanTeamId}`),
    source: 'team_manager',
  });
  if (recovery.handled) {
    appendJournal(task.id, {
      type: recovery.resumed ? 'resume' : 'status_push',
      content: `Manager response mirrored from team chat: ${message.slice(0, 180)}`,
    });
    try {
      const { getConfig } = await import('../../config/config.js');
      const { notifyMainAgent } = await import('../teams/notify-bridge.js');
      notifyMainAgent(
        getConfig().getWorkspacePath(),
        cleanTeamId,
        recovery.resumed ? 'team_report_ready' : 'team_error',
        {
          proposalId,
          taskId: task.id,
          task: task.title,
          summary: 'Manager responded to paused proposal executor and resumed/recovery-handled the task.',
          error: recovery.resumed ? undefined : labeledMessage.slice(0, 500),
          event: recovery.resumed ? 'manager_resumed_team_proposal' : 'manager_replied_to_team_proposal',
          message: labeledMessage.slice(0, 2000),
        },
        undefined,
        task.proposalExecution?.teamExecution?.originatingSessionId,
      );
    } catch {}
  }
  return { handled: recovery.handled, taskId: task.id, resumed: recovery.resumed };
}

/**
 * The recovery conversation has no tools, so it must not take over the chat that
 * only started the task. There, a message is for the task when it is a command,
 * names the task, or the task asked a question. The task's own chats keep all of theirs.
 * Which messages get here at all is decided before, by shouldCheckBlockedTaskFollowup.
 */
export function isReplyToRecoveryTask(task: TaskRecord, sessionId: string, message: string): boolean {
  if (sessionId !== task.originatingSessionId || sessionId === task.sessionId) return true;
  const named = parseTaskIdFromText(message);
  if (named) return named.toLowerCase() === task.id.toLowerCase();
  return task.status === 'awaiting_user_input' || classifyTaskControlCommand(message) !== null;
}

export async function tryHandleBlockedTaskFollowup(sessionId: string, rawMessage: string, visionAttachments?: any[]): Promise<string | null> {
  if (String(sessionId || '').startsWith('task_')) return null;
  const message = String(rawMessage || '').trim();
  if (!message) return null;

  const recoveryTask = findRecoveryTaskForReplySession(sessionId, message);
  if (recoveryTask && isReplyToRecoveryTask(recoveryTask, sessionId, message)) {
    const recovery = await handleTaskRecoveryMessage(recoveryTask.id, message, { sourceSessionId: sessionId, source: 'chat', visionAttachments });
    if (recovery.handled) return recovery.reply;
  }

  // ── Path 0: Task awaiting clarification — user's reply is the answer ─────────
  // When the AI asked a question mid-task and paused for user input, ANY message
  // (unless it's a cancel) should be treated as the user's answer and injected
  // into the task session so it can resume with that context.
  const clarificationTask = findClarificationWaitingTask(sessionId);
  if (clarificationTask) {
    // If the user wants to cancel, honour that. An answer that merely
    // mentions stopping is still the answer.
    if (classifyTaskControlCommand(message) === 'cancel') {
      const ctl = await handleTaskControlAction(sessionId, { action: 'pause', task_id: clarificationTask.id, note: message });
      return ctl.success ? `Cancelled task "${clarificationTask.title}".` : null;
    }

    // Otherwise, treat the message as the clarification answer.
    // Inject it into the task session and clear the pending question.
    const taskSessionId = `task_${clarificationTask.id}`;
    addMessage(taskSessionId, {
      role: 'user',
      content: `[USER CLARIFICATION] ${message}`,
      timestamp: Date.now(),
    });
    appendJournal(clarificationTask.id, {
      type: 'status_push',
      content: `User answered clarification question: ${message.slice(0, 200)}`,
    });

    // Update resume context so the answer survives into the next runner round
    updateResumeContext(clarificationTask.id, {
      onResumeInstruction: `The user answered your clarification question. Their answer: "${message}". Use this to complete the current step now — do NOT ask again.`,
    });

    // Clear pending question and resume the task
    const freshTask = loadTask(clarificationTask.id);
    if (freshTask) {
      delete (freshTask as any).pendingClarificationQuestion;
      saveTask(freshTask);
    }

    updateTaskStatus(clarificationTask.id, 'queued');
    const { handleChat: _hc, makeBroadcastForTask: _mbft, telegramChannel: _tc } = getDeps();
    const runner = new BackgroundTaskRunner(
      clarificationTask.id,
      _hc,
      _mbft(clarificationTask.id),
      _tc,
    );
    runner.start().catch((err: any) =>
      console.error(`[ClarificationResume] Task ${clarificationTask.id} resume error:`, err.message),
    );

    console.log(`[ClarificationResume] User answered clarification for task ${clarificationTask.id}: "${message.slice(0, 80)}". Resuming.`);
    return `Got it — resuming task "${clarificationTask.title}" with your answer.`;
  }

  // ── Path A: Explicit task UUID in the message (original behavior) ───────────
  const explicitTaskId = parseTaskIdFromText(message);
  if (explicitTaskId) {
    const command = classifyTaskControlCommand(message);
    const rerunRequested = command === 'rerun';
    const resumeRequested = command === 'resume';
    const cancelRequested = command === 'cancel';
    if (!rerunRequested && !resumeRequested && !cancelRequested) return null;
    const action = rerunRequested ? 'rerun' : cancelRequested ? 'pause' : 'resume';
    const ctl = await handleTaskControlAction(sessionId, { action, task_id: explicitTaskId, note: message });
    return ctl.success ? (ctl.message || null) : null;
  }

  // ── Path B: No UUID — look for a blocked/escalated task on this session ─────
  // Handles user messages like "proceed", "I logged in", "go ahead", "fixed it", etc.
  // where the task ID is implicit from context.
  const blockedTask = findBlockedTaskForSession(sessionId);
  if (!blockedTask) return null;

  // Only an actual command acts on the blocked task (see classifyTaskControlCommand).
  const command = classifyTaskControlCommand(message);
  const cancelRequested = command === 'cancel';
  const rerunRequested = command === 'rerun';

  // Main-chat followups should not auto-resume paused/failed tasks from broad
  // acknowledgements. Let the model see/ask about the task unless the user
  // explicitly asks to resume/rerun/cancel.
  const resumeRequestedBroad = command === 'resume';

  if (!resumeRequestedBroad && !cancelRequested && !rerunRequested) return null;

  // Safety: if the message is long and contains strong new-task language, let it
  // fall through to the AI rather than hijacking it as a resume.
  const hasNewTaskLanguage =
    message.length > 80 &&
    /\b(open|go to|navigate|search for|create a|make a|write a|post a|send a|find me|check the)\b/i.test(message);
  if (hasNewTaskLanguage) return null;

  const action = rerunRequested ? 'rerun' : cancelRequested ? 'pause' : 'resume';
  const ctl = await handleTaskControlAction(sessionId, {
    action,
    task_id: blockedTask.id,
    note: message,
  });

  if (!ctl.success) return null;

  const verb = action === 'resume' ? 'Resuming' : action === 'rerun' ? 'Rerunning' : 'Cancelling';
  const taskLabel = `"${blockedTask.title}"`;
  return `${verb} task ${taskLabel}. ${ctl.message || ''}`.trim();
}
