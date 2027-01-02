/** How agent runs are found, summarized and started from the agent tools (agent_run_ops, chat_with_subagent). */
import { getAgentById } from '../../config/config';
import { type TaskStatus, type TaskRecord, type TaskSummary, getEvidenceBusSnapshot, loadTask } from '../tasks/task-store';
import { listManagedTeams } from '../teams/managed-teams';
import { getBgAgentResults } from './team-tool-support';

export function clampAgentChatTimeoutMs(value: any, fallback = 300000): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(1000, Math.min(1800000, Math.floor(n)));
}

export function getStandaloneSubagentChatSessionId(agentId: string): string {
  return `subagent_chat_${String(agentId || '').trim()}`;
}

export function getStandaloneSubagentForChat(agentId: string): { agent?: any; error?: string } {
  const cleanAgentId = String(agentId || '').trim();
  if (!cleanAgentId) return { error: 'agent_id is required' };
  const agent = getAgentById(cleanAgentId) as any;
  if (!agent) return { error: `Unknown subagent: ${cleanAgentId}. Call agent_list first.` };
  if (agent.default === true || cleanAgentId === 'main') {
    return { error: 'This tool is for standalone subagents, not the main/default agent.' };
  }
  const team = listManagedTeams().find((t: any) => Array.isArray(t.subagentIds) && t.subagentIds.includes(cleanAgentId));
  if (team) {
    return { error: `Agent "${cleanAgentId}" belongs to team "${team.name}" (${team.id}). Use agent_chat_ops action "send_mailbox" with target_type="team_member", team_id="${team.id}" and request_turn=true, or team dispatch.` };
  }
  return { agent };
}

const AGENT_RUN_VALID_STATUSES: TaskStatus[] = [
  'queued',
  'running',
  'paused',
  'stalled',
  'needs_assistance',
  'awaiting_user_input',
  'complete',
  'failed',
  'waiting_subagent',
];

const AGENT_RUN_RECOVERY_STATUSES: TaskStatus[] = [
  'needs_assistance',
  'stalled',
  'paused',
  'awaiting_user_input',
  'failed',
];

export function parseAgentRunStatusFilter(raw: any): TaskStatus[] | undefined {
  const text = String(raw || '').trim().toLowerCase();
  if (!text || text === 'all' || text === '*') return undefined;
  if (/\b(recoverable|blocked|paused_or_failed)\b/.test(text)) return AGENT_RUN_RECOVERY_STATUSES;
  const valid = new Set<TaskStatus>(AGENT_RUN_VALID_STATUSES);
  const parsed = text
    .split(/[,\s]+/)
    .map((part) => part.trim())
    .filter(Boolean)
    .filter((part): part is TaskStatus => valid.has(part as TaskStatus));
  return parsed.length > 0 ? Array.from(new Set(parsed)) : undefined;
}

export function inferAgentRunOwner(task: TaskRecord | TaskSummary | null | undefined): { agentId: string; ownerKind: 'standalone' | 'team_member' | 'team_manager'; teamId?: string; agentName?: string } | null {
  if (!task) return null;
  const standalone = String(task.subagentProfile || '').trim();
  if (standalone) {
    const agent = getAgentById(standalone) as any;
    return {
      agentId: standalone,
      ownerKind: 'standalone',
      agentName: String(agent?.name || standalone).trim(),
    };
  }
  const teamMember = String(task.teamSubagent?.agentId || '').trim();
  if (teamMember) {
    const agent = getAgentById(teamMember) as any;
    return {
      agentId: teamMember,
      ownerKind: 'team_member',
      teamId: String(task.teamSubagent?.teamId || '').trim() || undefined,
      agentName: String(task.teamSubagent?.agentName || agent?.name || teamMember).trim(),
    };
  }
  const proposalExecution = (task as any).proposalExecution?.teamExecution;
  const proposalExecutor = String((task as any).proposalExecutorAgentId || proposalExecution?.executorAgentId || '').trim();
  if (proposalExecutor) {
    const agent = getAgentById(proposalExecutor) as any;
    return {
      agentId: proposalExecutor,
      ownerKind: 'team_manager',
      teamId: String((task as any).proposalTeamId || proposalExecution?.teamId || '').trim() || undefined,
      agentName: String((task as any).proposalExecutorAgentName || proposalExecution?.executorAgentName || agent?.name || proposalExecutor).trim(),
    };
  }
  return null;
}

export function agentOwnsRunTask(agentId: string, task: TaskRecord | TaskSummary | null | undefined): boolean {
  const owner = inferAgentRunOwner(task);
  return !!owner && String(owner.agentId || '').trim() === String(agentId || '').trim();
}

export function agentRunCanRecover(task: TaskRecord | TaskSummary): boolean {
  const status = String(task.status || '').trim();
  if (!['needs_assistance', 'stalled', 'paused', 'awaiting_user_input', 'failed'].includes(status)) return false;
  return status !== 'paused' || task.pauseReason !== 'user_pause';
}

function normalizeAgentRunStep(step: any): Record<string, any> | null {
  if (!step || typeof step !== 'object') return null;
  return {
    index: Number.isFinite(Number(step.index)) ? Number(step.index) : undefined,
    description: String(step.description || '').slice(0, 500),
    status: step.status || null,
    completed_at: step.completedAt || null,
    completed_at_iso: step.completedAt ? new Date(step.completedAt).toISOString() : null,
    notes: step.notes ? String(step.notes).slice(0, 500) : undefined,
  };
}

function isTaskRunnerLive(taskId: string): boolean {
  try {
    const { BackgroundTaskRunner } = require('../tasks/background-task-runner') as typeof import('../tasks/background-task-runner');
    return BackgroundTaskRunner.isRunning(taskId);
  } catch {
    return false;
  }
}

function inferAgentRunRunnerState(task: TaskRecord | TaskSummary, liveRunnerActive: boolean): string {
  const status = String(task.status || '').trim();
  if (liveRunnerActive) return 'live_runner_active';
  if (status === 'running') return 'stale_running_no_live_runner';
  if (status === 'queued') return 'queued_waiting_for_runner';
  if (status === 'waiting_subagent') return 'waiting_on_child_subagent';
  if (agentRunCanRecover(task)) return 'blocked_recovery_available';
  if (status === 'complete') return 'complete';
  if (status === 'failed') return 'failed';
  return status || 'unknown';
}

export function summarizeAgentRunForTool(task: TaskRecord, agentIdHint?: string): Record<string, any> {
  const owner = inferAgentRunOwner(task);
  const agentId = String(agentIdHint || owner?.agentId || '').trim();
  const plan = Array.isArray(task.plan) ? task.plan : [];
  const done = plan.filter((step: any) => step?.status === 'done' || step?.status === 'skipped').length;
  const pendingSteps = plan.filter((step: any) => step?.status !== 'done' && step?.status !== 'skipped');
  const failedSteps = plan.filter((step: any) => step?.status === 'failed');
  const runningSteps = plan.filter((step: any) => step?.status === 'running');
  const currentStepIndex = Number.isFinite(Number(task.currentStepIndex)) ? Number(task.currentStepIndex) : 0;
  const activeStep = plan.find((step: any) => Number(step?.index) === currentStepIndex) || plan[currentStepIndex] || pendingSteps[0] || null;
  const latestJournal = Array.isArray(task.journal) ? task.journal[task.journal.length - 1] : null;
  const recoveryConversation = Array.isArray(task.recoveryConversation) ? task.recoveryConversation : [];
  const liveRunnerActive = isTaskRunnerLive(task.id);
  const lastToolCallAt = Number.isFinite(Number(task.lastToolCallAt)) ? Number(task.lastToolCallAt) : null;
  const now = Date.now();
  return {
    id: task.id,
    task_id: task.id,
    taskId: task.id,
    agent_id: agentId || owner?.agentId || null,
    agent_name: owner?.agentName || agentId || null,
    owner_kind: owner?.ownerKind || null,
    team_id: owner?.teamId || null,
    title: task.title || task.prompt || 'Task',
    prompt_preview: String(task.prompt || '').slice(0, 800),
    status: task.status,
    pause_reason: task.pauseReason || null,
    started_at: task.startedAt,
    started_at_iso: new Date(task.startedAt).toISOString(),
    completed_at: task.completedAt || null,
    completed_at_iso: task.completedAt ? new Date(task.completedAt).toISOString() : null,
    last_progress_at: task.lastProgressAt,
    last_progress_iso: new Date(task.lastProgressAt).toISOString(),
    last_progress_age_ms: Number.isFinite(Number(task.lastProgressAt)) ? Math.max(0, now - Number(task.lastProgressAt)) : null,
    current_step_index: currentStepIndex,
    step: Math.min(currentStepIndex + 1, Math.max(1, plan.length)),
    total_steps: Math.max(1, plan.length),
    completed_steps: done,
    pending_step_count: pendingSteps.length,
    failed_step_count: failedSteps.length,
    running_step_count: runningSteps.length,
    active_step: normalizeAgentRunStep(activeStep),
    unfinished_steps: pendingSteps.slice(0, 20).map(normalizeAgentRunStep).filter(Boolean),
    failed_steps: failedSteps.slice(0, 10).map(normalizeAgentRunStep).filter(Boolean),
    plan: plan.slice(0, 20),
    runtime_progress: task.runtimeProgress || null,
    last_tool_call: typeof task.lastToolCall === 'string' && task.lastToolCall.trim() ? task.lastToolCall : null,
    last_tool_call_at: lastToolCallAt,
    last_tool_call_at_iso: lastToolCallAt ? new Date(lastToolCallAt).toISOString() : null,
    last_tool_call_age_ms: lastToolCallAt ? Math.max(0, now - lastToolCallAt) : null,
    last_journal_event: latestJournal || null,
    live_runner_active: liveRunnerActive,
    runner_state: inferAgentRunRunnerState(task, liveRunnerActive),
    final_summary: task.finalSummary || '',
    result_preview: task.finalSummary || task.pauseAnalysis?.message || latestJournal?.content || '',
    pending_clarification_question: task.pendingClarificationQuestion || '',
    pause_analysis: task.pauseAnalysis || null,
    recovery_conversation_count: recoveryConversation.length,
    latest_recovery_at: recoveryConversation[recoveryConversation.length - 1]?.timestamp || null,
    can_recover: agentRunCanRecover(task),
    in_progress: ['queued', 'running', 'waiting_subagent'].includes(String(task.status || '')),
    source: task.taskKind || task.scheduleId ? 'schedule' : task.originatingSessionId ? 'handoff' : 'manual',
    session_id: task.sessionId,
    originating_session_id: task.originatingSessionId || null,
    executor_provider: task.executorProvider || null,
    executor_reasoning_effort: task.executorReasoningEffort || null,
    manager_enabled: task.managerEnabled === true,
  };
}

export function summarizeAgentRunCompact(task: TaskRecord, agentIdHint?: string): Record<string, any> {
  const full = summarizeAgentRunForTool(task, agentIdHint);
  const started = Number(task.startedAt || 0);
  const ended = Number(task.completedAt || Date.now());
  return {
    id: task.id,
    agent_id: full.agent_id,
    agent_name: full.agent_name,
    title: task.title || 'Task',
    status: task.status,
    elapsed_ms: started ? Math.max(0, ended - started) : null,
    current_step: full.active_step ? { index: full.current_step_index, title: full.active_step.title || full.active_step.description || String(full.active_step).slice(0, 160) } : null,
    progress: { completed: full.completed_steps, total: full.total_steps },
    last_issue: String(task.pauseAnalysis?.message || full.last_journal_event?.content || task.pauseReason || '').replace(/\s+/g, ' ').trim().slice(0, 240) || null,
    runner_state: full.runner_state,
    executor_provider: task.executorProvider || null,
    executor_reasoning_effort: task.executorReasoningEffort || null,
    can_recover: full.can_recover,
  };
}

export function buildAgentRunToolSnapshot(task: TaskRecord, agentIdHint?: string, opts?: { includeTask?: boolean; includeEvidence?: boolean }): Record<string, any> {
  const recoveryConversation = Array.isArray(task.recoveryConversation) ? task.recoveryConversation.slice(-20) : [];
  const journalTail = Array.isArray(task.journal) ? task.journal.slice(-20) : [];
  const evidence = opts?.includeEvidence === false ? null : getEvidenceBusSnapshot(task.id);
  const evidenceEntries = Array.isArray(evidence?.entries) ? evidence!.entries.slice(-40) : [];
  return {
    run: summarizeAgentRunForTool(task, agentIdHint),
    recovery_conversation: recoveryConversation,
    journal_tail: journalTail,
    evidence_bus: evidence
      ? {
          taskId: evidence.taskId,
          createdAt: evidence.createdAt,
          updatedAt: evidence.updatedAt,
          total_entries: Array.isArray(evidence.entries) ? evidence.entries.length : 0,
          entries: evidenceEntries,
        }
      : null,
    task: opts?.includeTask === true ? task : undefined,
  };
}

export function resolveAgentRunTaskForTool(agentIdRaw: any, taskIdRaw: any): { task?: TaskRecord; agentId?: string; error?: string; code?: string } {
  const agentId = String(agentIdRaw || '').trim();
  const taskId = String(taskIdRaw || '').trim();
  if (!taskId) return { error: 'task_id is required for this agent_run_ops action.', code: 'missing_task_id' };
  const task = loadTask(taskId);
  if (!task) return { error: `Task not found: ${taskId}`, code: 'not_found' };
  const owner = inferAgentRunOwner(task);
  if (!owner) {
    return {
      error: `Task "${taskId}" is not assigned to an agent. Use task_control for non-agent background tasks.`,
      code: 'not_agent_run',
    };
  }
  if (agentId && !agentOwnsRunTask(agentId, task)) {
    return {
      error: `Task "${taskId}" belongs to agent "${owner.agentId}", not "${agentId}".`,
      code: 'wrong_agent',
    };
  }
  return { task, agentId: agentId || owner.agentId };
}

export async function runStandaloneSubagentChatFromTool(params: {
  agentId: string;
  message: string;
  source: string;
  parentSessionId: string;
  timeoutMs?: number;
  userLabel?: string;
}): Promise<{ result: { type: string; text: string; thinking?: string }; historyEntry: any; messages: any[] }> {
  const { runSubagentChatTurnFromChannel } = require('../routes/channels.router') as typeof import('../routes/channels.router');
  return runSubagentChatTurnFromChannel({
    agentId: params.agentId,
    message: params.message,
    source: params.source,
    accountId: 'prometheus',
    peerId: params.parentSessionId,
    userLabel: params.userLabel || 'Main Agent',
    timeoutMs: params.timeoutMs,
    sessionId: getStandaloneSubagentChatSessionId(params.agentId),
    seedFromSharedChatStore: true,
  });
}

function normalizeAgentConversationBackgroundResult(result: any, agentId?: string, teamId?: string): any {
  if (result && typeof result === 'object' && typeof result.durationMs === 'number' && typeof result.agentName === 'string') {
    return result;
  }
  const text = String(
    (typeof result?.reply === 'string' ? result.reply || '(no text reply)' : undefined)
    || result?.result
    || result?.message
    || (result ? JSON.stringify(result) : '')
  );
  return {
    success: result?.success !== false,
    result: text,
    error: result?.error,
    thinking: result?.thinking,
    durationMs: Number(result?.duration_ms || result?.durationMs || 0) || 0,
    stepCount: Number(result?.step_count || result?.stepCount || 0) || undefined,
    agentName: String(result?.agent_name || result?.agent_id || agentId || teamId || 'agent'),
    taskId: result?.task_id || result?.taskId,
    warning: result?.warning,
    admissionCode: result?.admissionCode || result?.admission_code,
  };
}

import { wakeSession } from '../session-wake';

export function startAgentConversationBackground(params: {
  prefix: string;
  parentSessionId?: string;
  agentId?: string;
  teamId?: string;
  promiseFactory: () => Promise<any>;
}): string {
  const taskId = `${params.prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const promise = params.promiseFactory()
    .then((result) => {
      const normalized = normalizeAgentConversationBackgroundResult(result, params.agentId, params.teamId);
      const entry = getBgAgentResults().get(taskId);
      if (entry) {
        entry.status = normalized?.admissionCode
          ? 'capacity_limited'
          : normalized?.success === false ? 'failed' : 'complete';
        entry.result = normalized;
      }
      return normalized;
    })
    .catch((err: any) => {
      const result = {
        success: false,
        result: '',
        error: String(err?.message || err),
        durationMs: 0,
        agentName: String(params.agentId || params.teamId || 'agent'),
      };
      const entry = getBgAgentResults().get(taskId);
      if (entry) {
        entry.status = 'failed';
        entry.result = result;
      }
      return result;
    });
  const parent = params.parentSessionId;
  if (parent) void promise.then(result => {
    // Never forward the raw conversation, tool traces or private thinking.
    const detail = result.success === false ? result.error : result.result;
    wakeSession(parent, `[Agent reply] ${result.agentName} ${result.success === false ? 'failed' : 'finished'}.`, {
      source: 'agent_reply', key: taskId,
      context: `Task: ${taskId}\n${String(detail || '(no text reply)').slice(0, 4000)}`,
    });
  }).catch(err => console.warn('[Agent reply] delivery failed:', err));
  getBgAgentResults().set(taskId, {
    status: 'running',
    agentId: String(params.agentId || params.teamId || 'agent'),
    teamId: String(params.teamId || params.agentId || 'standalone'),
    startedAt: Date.now(),
    promise,
  });
  return taskId;
}
