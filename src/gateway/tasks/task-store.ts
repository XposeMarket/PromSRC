/**
 * task-store.ts — Persistent background task storage
 *
 * Tasks are stored as individual JSON files in .prometheus/tasks/
 * plus an index file for fast listing.
 *
 * This is the data layer only — no execution logic.
 */

import { taskCreated } from './task-start-hooks';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { getConfig } from '../../config/config';
import { listLiveRuntimes, listRemoteHandoffHostPids } from '../live-runtime-registry';
import { LIVE_WAIT_PROGRESS_MS } from '../process/bounded-wait';
import type { ProposalRepairContext } from '../proposals/repair-context.js';
import type { ProposalTeamExecution } from '../proposals/proposal-store.js';
import {
  assertSafeStorageId,
  isSafeStorageId,
  resolveConfinedStoragePath,
  storageFilePath,
} from '../storage/storage-paths.js';

// ─── Evidence Bus Types ────────────────────────────────────────────────────────

export type EvidenceCategory =
  | 'finding'    // a discovered fact or piece of information
  | 'decision'   // a choice the manager/worker made
  | 'artifact'   // file path, URL, or output reference
  | 'error'      // something that failed (useful for retry context)
  | 'dedup_key'  // a key to prevent duplicate actions
  | 'delivery';  // an update the run sent to the user with delivery_send

export interface EvidenceEntry {
  id: string;                  // uuid
  agentId?: string;            // which agent wrote this (null = main task runner)
  stepIndex: number;           // which step this was written during
  t: number;                   // timestamp
  category: EvidenceCategory;
  key?: string;                // dedup/lookup key (e.g. "posted_tweet_ids")
  value: string;               // the actual finding, max 1000 chars
  confidence?: number;         // 0-1, how sure the agent was
}

export interface EvidenceBus {
  taskId: string;
  createdAt: number;
  updatedAt: number;
  entries: EvidenceEntry[];
}

export type EvidenceBusSnapshot = EvidenceBus;

// ─── Types ─────────────────────────────────────────────────────────────────────

export type TaskStatus =
  | 'queued'
  | 'running'
  | 'paused'
  | 'stalled'
  | 'needs_assistance'
  | 'awaiting_user_input'  // task asked a clarification question and is waiting for user reply
  | 'complete'
  | 'failed'
  | 'waiting_subagent';   // parent is blocked waiting for child sub-agents to finish

export type BrainTaskJob = 'thought' | 'dream' | 'dream_cleanup';

export type PauseReason =
  | 'preempted_by_chat'
  | 'heartbeat_cycle'
  | 'user_pause'
  | 'error'
  | 'max_steps'
  | 'interrupted_by_schedule'
  | 'gateway_restart'
  | 'awaiting_user_input'  // task paused because it needs clarification from the user
  | 'awaiting_approval'  // task is waiting on a non-command approval card
  | 'awaiting_command_approval'  // task is waiting on a run_command approval card
  | 'awaiting_final_action_approval'  // task is waiting before an irreversible UI action
  | 'awaiting_prometheus_question_response'  // task is waiting on a Prometheus question card
  | 'recovering_from_build_error'  // agent is recovering from a build error
  | 'blocked_on_repair';  // waiting for a linked repair proposal/task to finish

export type JournalEntryType =
  | 'tool_call'
  | 'tool_result'
  | 'reasoning'
  | 'advisor_decision'
  | 'status_push'
  | 'pause'
  | 'resume'
  | 'error'
  | 'plan_mutation'
  | 'heartbeat'
  | 'write_note';

export interface TaskPlanStep {
  index: number;
  description: string;
  status: 'pending' | 'running' | 'done' | 'failed' | 'skipped';
  completedAt?: number;
  notes?: string;
}

export type TaskProgressStatus = 'pending' | 'in_progress' | 'done' | 'failed' | 'skipped';

export interface TaskRuntimeProgressItem {
  id: string;
  text: string;
  status: TaskProgressStatus;
}

export interface TaskRuntimeProgressState {
  source: 'none' | 'preflight' | 'tool_sequence';
  activeIndex: number;
  items: TaskRuntimeProgressItem[];
  updatedAt: number;
}

export interface TaskJournalEntry {
  t: number;
  type: JournalEntryType;
  content: string;      // compact one-liner
  detail?: string;      // full data if needed
}

export interface TaskRecoveryConversationTurn {
  role: 'user' | 'assistant';
  content: string;
  timestamp: number;
  source?: 'pause_analysis' | 'chat' | 'task_panel' | 'subagent_chat' | 'team_chat' | 'team_manager' | 'system';
  attachmentPreviews?: any[];
}

export interface TaskPauseSnapshotStep {
  index: number;
  description: string;
  status: TaskPlanStep['status'];
  notes?: string;
}

export interface TaskPauseSnapshot {
  createdAt: number;
  taskId: string;
  taskTitle: string;
  taskStatus: TaskStatus;
  pauseReason?: PauseReason;
  originalRequest: string;
  currentStepIndex: number;
  currentStepDescription?: string;
  completedSteps: number;
  totalSteps: number;
  pendingClarificationQuestion?: string;
  lastToolCall?: string;
  lastToolCallAt?: number;
  planState: TaskPauseSnapshotStep[];
  journalLog: TaskJournalEntry[];
  executionTranscript: Array<{
    role: 'user' | 'assistant';
    content: string;
    timestamp: number;
  }>;
}

export interface TaskPauseAnalysis {
  createdAt: number;
  message: string;
}

export interface TaskResumeBrief {
  createdAt: number;
  content: string;
  approvedAction?: 'resume' | 'rerun';
}

export interface TaskResumeContext {
  messages: any[];                   // full messages[] array compressed
  browserSessionActive: boolean;
  browserUrl?: string;
  round: number;
  orchestrationLog: string[];
  /** Rolling compaction handoff for everything before the active transcript. */
  latestContextSummary?: string;
  contextSummaryUpdatedAt?: number;
  /** Visible commentary/activity retained from the current or interrupted turn. */
  commentaryContext?: string;
  visibleReasoningSummary?: string;
  processEntries?: Array<Record<string, any>>;
  liveTraceEntries?: Array<Record<string, any>>;
  /** Structured recovery contract consumed by the next task/subagent turn. */
  lastTurnPacket?: import('../context/turn-context-packet').TurnContextPacket;
  fileOpState?: {
    type: string;
    owner: 'primary' | 'secondary';
    touchedFiles: string[];
  };
  onResumeInstruction?: string;      // injected into parent context when all children complete
}

export type SubagentProfile = 'file_editor' | 'researcher' | 'shell_runner' | 'reader_only';

export interface TaskMutationScope {
  allowedFiles: string[];
  allowedDirs?: string[];
}

export type ProposalExecutionMode =
  | 'standard'
  | 'code_change'
  | 'action'
  | 'general'
  | 'review' // legacy — folds into 'general'; retained for back-compat on persisted tasks
  | 'task_trigger'
  | 'verification'
  | 'artifact_run'
  | 'dev_src_self_edit'
  | 'dev_src_self_edit_repair';

export interface ProposalExecutionPromotionState {
  status: 'pending' | 'promoted' | 'failed';
  promotedAt?: number;
  promotedFiles?: string[];
  deletedFiles?: string[];
  error?: string;
}

export interface ProposalFileBaseline {
  exists: boolean;
  sha256?: string;
}

export interface ProposalExecutionState {
  proposalId?: string;
  mode?: ProposalExecutionMode;
  projectRoot?: string;
  liveProjectRoot?: string;
  buildRequired?: boolean;
  canonicalBuildCommand?: string;
  buildVerifiedAt?: number;
  buildVerifiedCommand?: string;
  liveFileBaselines?: Record<string, ProposalFileBaseline>;
  promotion?: ProposalExecutionPromotionState;
  mutationScope?: TaskMutationScope;
  repairContext?: ProposalRepairContext;
  teamExecution?: ProposalTeamExecution;
  buildFailure?: {
    status?: 'blocked' | 'repairing' | 'resolved';
    failedAt: number;
    command: string;
    output: string;
    repairProposalId?: string;
    repairTaskId?: string;
    allowWriteProposal?: boolean;
    blockedAtStepIndex?: number;
    blockedStepDescription?: string;
    resolutionSummary?: string;
    resolvedAt?: number;
    resolvedByProposalId?: string;
    resolvedByTaskId?: string;
  };
}

export interface TaskRecord {
  id: string;
  title: string;
  prompt: string;                    // canonical immutable assignment envelope
  originalAssignment?: string;       // verbatim standalone/team assignment, preserved across every round
  resolvedToolManifest?: string[];   // launch-time resolved tool names for diagnostics/restart consistency
  sessionId: string;                 // originating chat session
  channel: 'web' | 'telegram';
  telegramChatId?: number;

  // ── Sub-agent fields ─────────────────────────────────────────────────────
  parentTaskId?: string;             // set if this task was spawned by a parent
  pendingSubagentIds?: string[];     // child task IDs the parent is waiting on
  subagentProfile?: SubagentProfile; // restricts tool access for this child task
  agentWorkspace?: string;           // absolute workspace path — scopes ALL file tool access for this task
  agentAllowedWorkPaths?: string[];  // absolute workspace roots allowed for this task

  teamSubagent?: {
    teamId: string;
    agentId: string;
    agentName?: string;
    callerContext?: string;
  };

  status: TaskStatus;
  pauseReason?: PauseReason;

  // ── Schedule interruption context ────────────────────────────────────────
  pausedByScheduleId?: string;       // Which schedule caused the pause
  pausedAt?: number;                 // When task was paused
  pausedAtStepIndex?: number;        // Plan step index when paused
  shouldResumeAfterSchedule?: boolean; // Resume when schedule completes

  plan: TaskPlanStep[];
  currentStepIndex: number;
  maxPlanDepth: number;              // default 20
  runtimeProgress?: TaskRuntimeProgressState;

  journal: TaskJournalEntry[];
  lastToolCall?: string;
  lastToolCallAt?: number;
  lastProgressAt: number;

  startedAt: number;
  completedAt?: number;

  resumeContext: TaskResumeContext;
  finalSummary?: string;
  /** Immutable snapshots preserved when a completed task is extended with scoped follow-up work. */
  continuationHistory?: Array<{
    continuedAt: number;
    finalSummary?: string;
    completedAt?: number;
    currentStepIndex: number;
    plan: TaskPlanStep[];
    evidence?: EvidenceBusSnapshot;
    note: string;
  }>;

  /** Number of times the self-healer has intervened on this task. Resets on manual resume. */
  selfHealAttempts?: number;
  /** Number of completion-verifier resynth attempts. */
  resynthAttempts?: number;
  /**
   * When status=awaiting_user_input: the question the AI asked that needs a user reply.
   * Cleared when the user replies and the task resumes.
   */
  pendingClarificationQuestion?: string;
  pauseSnapshot?: TaskPauseSnapshot;
  pauseAnalysis?: TaskPauseAnalysis;
  recoveryConversation?: TaskRecoveryConversationTurn[];
  resumeBrief?: TaskResumeBrief;
  activitySendReceipts?: ActivitySendReceipt[]; // last 50 Activity reply send ids

  // ── Schedule linkage ──────────────────────────────────────────────────────────────
  /** Set when this task was spawned by a scheduled job. Used for schedule memory. */
  scheduleId?: string;
  /** Run log ID for tracking this execution in schedule-memory run-log.json */
  scheduleRunId?: string;

  // ── run_task_now fields ────────────────────────────────────────────────────
  /** 'run_once' = spawned via run_task_now tool; 'scheduled' = cron/scheduled job */
  taskKind?: 'scheduled' | 'run_once';
  /** Set when this task mirrors an autonomous Brain run. */
  brainJob?: BrainTaskJob;
  brainRunId?: string;
  brainDate?: string;
  brainArtifact?: string;
  /** Session that called run_task_now — verification result is delivered here */
  originatingSessionId?: string;
  /** If true, keep completion/results out of originating chat and only update task UI. */
  suppressOriginDelivery?: boolean;
  /** Tracks the silent verification phase for run_once tasks */
  verificationStatus?: 'pending' | 'running' | 'complete' | 'failed' | 'skipped';
  /** Set when this task was launched by the realtime voice worker-dispatch batch path. */
  voiceDispatch?: {
    workgroupId: string;
    workerIndex: number;
    workerTotal: number;
    sourceTranscript?: string;
    delivery?: 'report_each' | 'grouped_summary' | 'task_panel_only';
    mode?: 'parallel' | 'sequential';
  };

  // ── Multi-agent architecture fields ───────────────────────────────────────
  /** true = use manager/worker split; false or undefined = legacy handleChat() mode */
  managerEnabled?: boolean;
  /** Which provider/model to use for worker execution, e.g. "openai_codex/gpt-4o" */
  executorSource?: string;
  executorProvider?: string;
  /** Explicit reasoning effort paired with executorProvider. */
  executorReasoningEffort?: string;
  /** Last ExecutionBrief produced by the manager (stored for retry use) */
  lastBrief?: {
    exact_objective: string;
    stop_condition: string;
    tool_budget: number;
    forbidden_actions: string[];
    success_signals: string[];
    forward_context?: string;
  };
  /** Extra state used by approved proposal execution tasks. */
  proposalExecution?: ProposalExecutionState;
}

export interface TaskSummary {
  id: string;
  title: string;
  prompt: string;
  originalAssignment?: string;
  resolvedToolManifest?: string[];
  sessionId: string;
  channel: 'web' | 'telegram';
  telegramChatId?: number;
  teamSubagent?: TaskRecord['teamSubagent'];
  status: TaskStatus;
  pauseReason?: PauseReason;
  pausedByScheduleId?: string;
  shouldResumeAfterSchedule?: boolean;
  plan: TaskPlanStep[];
  currentStepIndex: number;
  runtimeProgress?: TaskRuntimeProgressState;
  lastProgressAt: number;
  startedAt: number;
  completedAt?: number;
  finalSummary?: string;
  pendingClarificationQuestion?: string;
  scheduleId?: string;
  taskKind?: 'scheduled' | 'run_once';
  brainJob?: BrainTaskJob;
  brainRunId?: string;
  brainDate?: string;
  brainArtifact?: string;
  verificationStatus?: 'pending' | 'running' | 'complete' | 'failed' | 'skipped';
  voiceDispatch?: TaskRecord['voiceDispatch'];
  managerEnabled?: boolean;
  executorSource?: string;
  executorProvider?: string;
  executorReasoningEffort?: string;
  /** Compact routing fields used to avoid deserializing historical tasks on chat admission. */
  replyLookupVersion?: 1;
  /** Compact Tasks-card attention fields (capped). Old index rows simply lack them. */
  pauseAnalysisMessage?: string;
  recoveryAssistantTail?: string;
  originatingSessionId?: string;
  parentTaskId?: string;
  subagentProfile?: string;
  proposalTeamId?: string;
  proposalManagerSessionId?: string;
  proposalExecutorAgentId?: string;
  proposalExecutorAgentName?: string;
}

export interface TaskIndexLookupStats {
  kind: 'owner_session' | 'reply_session';
  indexEntries: number;
  candidateCount: number;
  loadedCount: number;
}

// ─── Index ─────────────────────────────────────────────────────────────────────

interface TaskIndex {
  ids: string[];
  summaries: Record<string, TaskSummary>;
  updatedAt: number;
}

// ─── Store ─────────────────────────────────────────────────────────────────────

const TASKS_DIR_NAME = 'tasks';
const STALE_RUNNING_TASK_MS = 10 * 60 * 1000;
let taskIndexCache: TaskIndex | null = null;
let taskIndexWriteCounter = 0;
let taskSessionIndexCache: Map<string, string> | null = null;
let taskSessionLookupRevision = 0;

// The index holds every task (10.7 MB for 3,700 of them), and a running task
// saves on each tool step only to move its own lastProgressAt. That change is
// in memory at once and in the task's own file, so its index write can wait
// and be shared; every other change is still written immediately.
const TASK_INDEX_PROGRESS_WRITE_MS = 5_000;
let taskIndexProgressTimer: NodeJS.Timeout | null = null;
// Identity of the index file this process last loaded or wrote. '' = unknown.
let taskIndexFileStamp = '';
/** Tasks this process changed since its last index write. Their own files already have the change. */
const unwrittenTaskIds = new Set<string>();
/** File identity of each task a previous gateway still runs, as last read into the cache. */
const previousGatewayTaskStamps = new Map<string, string>();
/** Windows sharing errors that pass when retried. */
const TRANSIENT_FILE_ERRORS = ['EBUSY', 'EPERM', 'EACCES', 'UNKNOWN'];

function readFileStamp(target: string): string {
  try {
    const stat = fs.statSync(target, { bigint: true });
    return [target, stat.ino, stat.size, stat.mtimeNs].join('|');
  } catch {
    return '';
  }
}

function cancelTaskIndexProgressWrite(): void {
  if (taskIndexProgressTimer) clearTimeout(taskIndexProgressTimer);
  taskIndexProgressTimer = null;
}

function scheduleTaskIndexProgressWrite(): void {
  if (taskIndexProgressTimer) return;
  taskIndexProgressTimer = setTimeout(() => {
    taskIndexProgressTimer = null;
    try {
      // Another gateway wrote the index since (warm handoff): a late progress
      // time must not replace its changes. The next real change writes as before.
      if (!taskIndexCache || !taskIndexFileStamp || readFileStamp(indexFilePath()) !== taskIndexFileStamp) return;
      writeIndexFile(taskIndexCache);
    } catch (error: any) {
      console.warn('[Tasks] Progress time not saved to the task index yet:', error?.code || error?.message || error);
    }
  }, TASK_INDEX_PROGRESS_WRITE_MS);
  taskIndexProgressTimer.unref?.();
}

/**
 * Forget the cached index so the next read reloads from disk. A draining
 * previous gateway (warm handoff) keeps writing task files and the index for
 * the tasks it still runs; once it reports a task finished this process must
 * not serve or rewrite a stale copy.
 */
export function invalidateTaskIndexCaches(): void {
  cancelTaskIndexProgressWrite();
  taskIndexCache = null;
  taskIndexFileStamp = '';
  taskSessionIndexCache = null;
  taskSessionLookupRevision += 1;
}
let lastTaskIndexLookupStats: TaskIndexLookupStats = {
  kind: 'owner_session', indexEntries: 0, candidateCount: 0, loadedCount: 0,
};

function getStateBaseDir(): string {
  try {
    return getConfig().getConfigDir();
  } catch {
    return path.join(process.cwd(), '.prometheus');
  }
}

function getTasksDir(): string {
  const base = resolveConfinedStoragePath(getStateBaseDir(), TASKS_DIR_NAME, { label: 'tasks directory' });
  fs.mkdirSync(base, { recursive: true });
  return base;
}

function taskFilePath(id: string): string {
  return storageFilePath(getTasksDir(), id, '.json', 'task id');
}

/**
 * Read-only callers: a task record's file path without creating the tasks
 * directory (null when the directory is missing or the id is unusable).
 */
export function peekTaskFilePath(id: string): string | null {
  try {
    if (!isSafeStorageId(id)) return null;
    const dir = resolveConfinedStoragePath(getStateBaseDir(), TASKS_DIR_NAME, { createRoot: false, label: 'tasks directory' });
    return resolveConfinedStoragePath(dir, `${id}.json`, { createRoot: false, label: 'task id file' });
  } catch {
    return null;
  }
}

function indexFilePath(): string {
  return resolveConfinedStoragePath(getTasksDir(), '_index.json', { label: 'task index' });
}

function defaultTaskIndex(): TaskIndex {
  return { ids: [], summaries: {}, updatedAt: Date.now() };
}

function normalizeTaskPlanStep(step: any, fallbackIndex: number): TaskPlanStep {
  const rawStatus = String(step?.status || 'pending').toLowerCase();
  const status: TaskPlanStep['status'] =
    rawStatus === 'running' || rawStatus === 'done' || rawStatus === 'failed' || rawStatus === 'skipped'
      ? rawStatus
      : 'pending';
  return {
    index: Number.isFinite(Number(step?.index)) ? Math.max(0, Math.floor(Number(step.index))) : fallbackIndex,
    description: String(step?.description || `Step ${fallbackIndex + 1}`).slice(0, 240),
    status,
    completedAt: Number.isFinite(Number(step?.completedAt)) ? Number(step.completedAt) : undefined,
    notes: typeof step?.notes === 'string' && step.notes.trim() ? step.notes.slice(0, 500) : undefined,
  };
}

function normalizeTaskRuntimeProgress(input: any): TaskRuntimeProgressState | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const rawSource = String(input?.source || '').toLowerCase();
  const source: TaskRuntimeProgressState['source'] =
    rawSource === 'preflight' || rawSource === 'tool_sequence'
      ? rawSource
      : 'none';
  const items = Array.isArray(input?.items)
    ? input.items.slice(0, 12).map((item: any, idx: number) => {
        const rawStatus = String(item?.status || 'pending').toLowerCase();
        const status: TaskProgressStatus =
          rawStatus === 'in_progress' || rawStatus === 'done' || rawStatus === 'failed' || rawStatus === 'skipped'
            ? rawStatus
            : 'pending';
        return {
          id: String(item?.id || `p${idx + 1}`),
          text: String(item?.text || `Step ${idx + 1}`).slice(0, 160),
          status,
        };
      })
    : [];
  return {
    source,
    activeIndex: Number.isFinite(Number(input?.activeIndex)) ? Number(input.activeIndex) : -1,
    items,
    updatedAt: Number.isFinite(Number(input?.updatedAt)) ? Number(input.updatedAt) : Date.now(),
  };
}

function normalizeTaskSummary(input: any): TaskSummary | null {
  const id = String(input?.id || '').trim();
  if (!isSafeStorageId(id)) return null;
  const rawStatus = String(input?.status || '').toLowerCase();
  const status: TaskStatus =
    rawStatus === 'queued'
      || rawStatus === 'running'
      || rawStatus === 'paused'
      || rawStatus === 'stalled'
      || rawStatus === 'needs_assistance'
      || rawStatus === 'awaiting_user_input'
      || rawStatus === 'complete'
      || rawStatus === 'failed'
      || rawStatus === 'waiting_subagent'
      ? rawStatus
      : 'queued';
  const plan = Array.isArray(input?.plan)
    ? input.plan.slice(0, 20).map((step: any, idx: number) => normalizeTaskPlanStep(step, idx))
    : [];
  return {
    id,
    title: String(input?.title || 'Untitled Task').slice(0, 200),
    prompt: String(input?.prompt || '').slice(0, 500),
    sessionId: String(input?.sessionId || '').trim(),
    channel: input?.channel === 'telegram' ? 'telegram' : 'web',
    telegramChatId: Number.isFinite(Number(input?.telegramChatId)) ? Number(input.telegramChatId) : undefined,
    teamSubagent: input?.teamSubagent && typeof input.teamSubagent === 'object'
      ? {
          teamId: String(input.teamSubagent.teamId || '').trim(),
          agentId: String(input.teamSubagent.agentId || '').trim(),
          agentName: typeof input.teamSubagent.agentName === 'string' ? input.teamSubagent.agentName.slice(0, 120) : undefined,
          callerContext: typeof input.teamSubagent.callerContext === 'string' ? input.teamSubagent.callerContext.slice(0, 500) : undefined,
        }
      : undefined,
    status,
    pauseReason: input?.pauseReason,
    pausedByScheduleId: typeof input?.pausedByScheduleId === 'string' && input.pausedByScheduleId.trim()
      ? input.pausedByScheduleId
      : undefined,
    shouldResumeAfterSchedule: input?.shouldResumeAfterSchedule === true,
    plan,
    currentStepIndex: Number.isFinite(Number(input?.currentStepIndex)) ? Number(input.currentStepIndex) : 0,
    runtimeProgress: normalizeTaskRuntimeProgress(input?.runtimeProgress),
    lastProgressAt: Number.isFinite(Number(input?.lastProgressAt)) ? Number(input.lastProgressAt) : Date.now(),
    startedAt: Number.isFinite(Number(input?.startedAt)) ? Number(input.startedAt) : Date.now(),
    completedAt: Number.isFinite(Number(input?.completedAt)) ? Number(input.completedAt) : undefined,
    finalSummary: typeof input?.finalSummary === 'string' && input.finalSummary.trim()
      ? input.finalSummary.slice(0, 2000)
      : undefined,
    pendingClarificationQuestion: typeof input?.pendingClarificationQuestion === 'string' && input.pendingClarificationQuestion.trim()
      ? input.pendingClarificationQuestion.slice(0, 500)
      : undefined,
    scheduleId: typeof input?.scheduleId === 'string' && input.scheduleId.trim()
      ? input.scheduleId
      : undefined,
    taskKind: input?.taskKind === 'run_once' ? 'run_once' : input?.taskKind === 'scheduled' ? 'scheduled' : undefined,
    brainJob: ['thought', 'dream', 'dream_cleanup'].includes(String(input?.brainJob || '').trim())
      ? String(input.brainJob).trim() as BrainTaskJob
      : undefined,
    brainRunId: typeof input?.brainRunId === 'string' && input.brainRunId.trim()
      ? input.brainRunId.trim().slice(0, 160)
      : undefined,
    brainDate: typeof input?.brainDate === 'string' && input.brainDate.trim()
      ? input.brainDate.trim().slice(0, 32)
      : undefined,
    brainArtifact: typeof input?.brainArtifact === 'string' && input.brainArtifact.trim()
      ? input.brainArtifact.trim().slice(0, 500)
      : undefined,
    verificationStatus: input?.verificationStatus === 'pending'
      || input?.verificationStatus === 'running'
      || input?.verificationStatus === 'complete'
      || input?.verificationStatus === 'failed'
      || input?.verificationStatus === 'skipped'
      ? input.verificationStatus
      : undefined,
    voiceDispatch: input?.voiceDispatch && typeof input.voiceDispatch === 'object'
      ? {
          workgroupId: String(input.voiceDispatch.workgroupId || '').trim(),
          workerIndex: Number.isFinite(Number(input.voiceDispatch.workerIndex)) ? Number(input.voiceDispatch.workerIndex) : 0,
          workerTotal: Number.isFinite(Number(input.voiceDispatch.workerTotal)) ? Number(input.voiceDispatch.workerTotal) : 1,
          sourceTranscript: typeof input.voiceDispatch.sourceTranscript === 'string' && input.voiceDispatch.sourceTranscript.trim()
            ? input.voiceDispatch.sourceTranscript.slice(0, 500)
            : undefined,
          delivery: input.voiceDispatch.delivery === 'grouped_summary' || input.voiceDispatch.delivery === 'task_panel_only'
            ? input.voiceDispatch.delivery
            : input.voiceDispatch.delivery === 'report_each'
              ? 'report_each'
              : undefined,
          mode: input.voiceDispatch.mode === 'sequential'
            ? 'sequential'
            : input.voiceDispatch.mode === 'parallel'
              ? 'parallel'
              : undefined,
        }
      : undefined,
    managerEnabled: input?.managerEnabled === true,
    executorSource: typeof input?.executorSource === 'string' ? input.executorSource.slice(0, 80) : undefined,
    executorProvider: typeof input?.executorProvider === 'string' && input.executorProvider.trim()
      ? input.executorProvider.slice(0, 200)
      : undefined,
    executorReasoningEffort: typeof input?.executorReasoningEffort === 'string' && input.executorReasoningEffort.trim()
      ? input.executorReasoningEffort.slice(0, 32)
      : undefined,
    replyLookupVersion: input?.replyLookupVersion === 1 ? 1 : undefined,
    originalAssignment: typeof input?.originalAssignment === 'string' && input.originalAssignment.trim()
      ? input.originalAssignment.slice(0, 280)
      : undefined,
    pauseAnalysisMessage: typeof input?.pauseAnalysisMessage === 'string' && input.pauseAnalysisMessage.trim()
      ? input.pauseAnalysisMessage.slice(0, 320)
      : undefined,
    recoveryAssistantTail: typeof input?.recoveryAssistantTail === 'string' && input.recoveryAssistantTail.trim()
      ? input.recoveryAssistantTail.slice(0, 320)
      : undefined,
    originatingSessionId: typeof input?.originatingSessionId === 'string' && input.originatingSessionId.trim()
      ? input.originatingSessionId.trim()
      : undefined,
    parentTaskId: typeof input?.parentTaskId === 'string' && input.parentTaskId.trim()
      ? input.parentTaskId.trim()
      : undefined,
    subagentProfile: typeof input?.subagentProfile === 'string' && input.subagentProfile.trim()
      ? input.subagentProfile.trim().slice(0, 160)
      : undefined,
    proposalTeamId: typeof input?.proposalTeamId === 'string' && input.proposalTeamId.trim()
      ? input.proposalTeamId.trim()
      : undefined,
    proposalManagerSessionId: typeof input?.proposalManagerSessionId === 'string' && input.proposalManagerSessionId.trim()
      ? input.proposalManagerSessionId.trim()
      : undefined,
    proposalExecutorAgentId: typeof input?.proposalExecutorAgentId === 'string' && input.proposalExecutorAgentId.trim()
      ? input.proposalExecutorAgentId.trim()
      : undefined,
    proposalExecutorAgentName: typeof input?.proposalExecutorAgentName === 'string' && input.proposalExecutorAgentName.trim()
      ? input.proposalExecutorAgentName.trim().slice(0, 200)
      : undefined,
  };
}

function loadIndex(): TaskIndex {
  if (!taskIndexCache) cacheIndex(readIndexFile() || indexFromTaskFiles());
  return taskIndexCache!;
}

/**
 * The index to change and save. During a warm handoff two gateways write this
 * file, so start from the other one's newer version instead of replacing it.
 */
function loadIndexForWrite(): TaskIndex {
  if (taskIndexCache) {
    const stamp = readFileStamp(indexFilePath());
    if (stamp && stamp !== taskIndexFileStamp) cacheIndex(readIndexFile() || indexFromTaskFiles());
  }
  return loadIndex();
}

function cacheIndex(index: TaskIndex): void {
  for (const id of unwrittenTaskIds) {
    const summary = buildTaskSummaryFromFile(id);
    if (summary) putSummary(index, summary);
    else if (isTaskDeleted(id)) dropSummary(index, id);
  }
  previousGatewayTaskStamps.clear();
  taskIndexCache = index;
}

function putSummary(index: TaskIndex, summary: TaskSummary): void {
  if (!index.ids.includes(summary.id)) index.ids.push(summary.id);
  index.summaries[summary.id] = summary;
}

function dropSummary(index: TaskIndex, id: string): void {
  index.ids = index.ids.filter((known) => known !== id);
  delete index.summaries[id];
}

/** Null when the file is missing or unreadable: the task files then rebuild it. */
function readIndexFile(): TaskIndex | null {
  const p = indexFilePath();
  try {
    // Stamp before reading: a write in between only makes the stamp stale.
    const stamp = readFileStamp(p);
    if (!stamp) return null;
    let text = '';
    for (let attempt = 1; !text; attempt++) {
      try { text = fs.readFileSync(p, 'utf-8') || 'null'; } catch (err: any) {
        if (attempt >= 5 || !TRANSIENT_FILE_ERRORS.includes(String(err?.code || ''))) throw err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * attempt);
      }
    }
    const parsed = JSON.parse(text) as unknown;
    taskIndexFileStamp = stamp;

    // Backward compatibility: older builds persisted the index as string[].
    if (Array.isArray(parsed)) {
      const ids = parsed.filter((v): v is string => typeof v === 'string' && isSafeStorageId(v));
      return { ids: Array.from(new Set(ids)), summaries: {}, updatedAt: Date.now() };
    }

    if (parsed && typeof parsed === 'object') {
      const record = parsed as { ids?: unknown; summaries?: unknown; updatedAt?: unknown };
      const ids = Array.isArray(record.ids)
        ? record.ids.filter((v): v is string => typeof v === 'string' && isSafeStorageId(v))
        : [];
      const summaries: Record<string, TaskSummary> = {};
      if (record.summaries && typeof record.summaries === 'object') {
        for (const [id, raw] of Object.entries(record.summaries)) {
          const normalized = normalizeTaskSummary({ ...(raw as any), id });
          if (normalized) summaries[normalized.id] = normalized;
        }
      }
      const updatedAt = typeof record.updatedAt === 'number' ? record.updatedAt : Date.now();
      return {
        ids: Array.from(new Set([...ids, ...Object.keys(summaries)])),
        summaries,
        updatedAt,
      };
    }
  } catch { /* unreadable */ }
  return null;
}

function saveIndex(index: TaskIndex): void {
  taskIndexCache = index;
  taskSessionIndexCache = null;
  taskSessionLookupRevision += 1;
  writeIndexFile(index);
}

function writeIndexFile(index: TaskIndex): void {
  index.updatedAt = Date.now();
  const target = indexFilePath();
  const dir = path.dirname(target);
  const payload = JSON.stringify(index, null, 2);
  let lastError: any;
  for (let attempt = 0; attempt < 5; attempt++) {
    const tmp = path.join(
      dir,
      `._index.${process.pid}.${Date.now()}.${taskIndexWriteCounter++}.tmp`,
    );
    try {
      fs.writeFileSync(tmp, payload, 'utf-8');
      // Stamp our own temp file: rename keeps its identity, and a stat of the
      // target afterwards could describe another gateway's newer file.
      const stamp = readFileStamp(tmp);
      fs.renameSync(tmp, target);
      taskIndexFileStamp = stamp && `${target}${stamp.slice(tmp.length)}`;
      cancelTaskIndexProgressWrite(); // this write already carries it
      unwrittenTaskIds.clear();
      return;
    } catch (err: any) {
      lastError = err;
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch {
        // best effort cleanup only
      }
      if (!TRANSIENT_FILE_ERRORS.includes(String(err?.code || ''))) {
        throw err;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
    }
  }
  throw lastError;
}

/**
 * Crash-safe file write: write a sibling temp file, then rename over the
 * target. A crash mid-write can no longer leave a truncated task record.
 * Retries transient Windows sharing errors like saveIndex does.
 */
function writeFileAtomic(target: string, payload: string): void {
  const dir = path.dirname(target);
  let lastError: any;
  for (let attempt = 0; attempt < 5; attempt++) {
    const tmp = path.join(dir, `.${path.basename(target)}.${process.pid}.${Date.now()}.${taskIndexWriteCounter++}.tmp`);
    try {
      fs.writeFileSync(tmp, payload, 'utf-8');
      fs.renameSync(tmp, target);
      return;
    } catch (err: any) {
      lastError = err;
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* best effort */ }
      if (!TRANSIENT_FILE_ERRORS.includes(String(err?.code || ''))) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
    }
  }
  throw lastError;
}

function addToIndex(id: string): void {
  id = assertSafeStorageId(id, 'task id');
  const idx = loadIndexForWrite();
  if (!idx.ids.includes(id)) {
    idx.ids.push(id);
    saveIndex(idx);
  }
}

function removeFromIndex(id: string): void {
  id = assertSafeStorageId(id, 'task id');
  const idx = loadIndexForWrite();
  dropSummary(idx, id);
  unwrittenTaskIds.add(id);
  saveIndex(idx);
}

function buildTaskSummary(task: TaskRecord): TaskSummary {
  return {
    id: task.id,
    title: String(task.title || 'Untitled Task').slice(0, 200),
    prompt: String(task.prompt || '').slice(0, 500),
    sessionId: task.sessionId,
    channel: task.channel,
    telegramChatId: task.telegramChatId,
    teamSubagent: task.teamSubagent ? { ...task.teamSubagent } : undefined,
    status: task.status,
    pauseReason: task.pauseReason,
    pausedByScheduleId: task.pausedByScheduleId,
    shouldResumeAfterSchedule: task.shouldResumeAfterSchedule === true,
    plan: Array.isArray(task.plan)
      ? task.plan.slice(0, 20).map((step, idx) => normalizeTaskPlanStep(step, idx))
      : [],
    currentStepIndex: Number.isFinite(Number(task.currentStepIndex)) ? Number(task.currentStepIndex) : 0,
    runtimeProgress: normalizeTaskRuntimeProgress(task.runtimeProgress),
    lastProgressAt: Number.isFinite(Number(task.lastProgressAt)) ? Number(task.lastProgressAt) : Date.now(),
    startedAt: Number.isFinite(Number(task.startedAt)) ? Number(task.startedAt) : Date.now(),
    completedAt: Number.isFinite(Number(task.completedAt)) ? Number(task.completedAt) : undefined,
    finalSummary: typeof task.finalSummary === 'string' && task.finalSummary.trim()
      ? task.finalSummary.slice(0, 2000)
      : undefined,
    pendingClarificationQuestion: typeof task.pendingClarificationQuestion === 'string' && task.pendingClarificationQuestion.trim()
      ? task.pendingClarificationQuestion.slice(0, 500)
      : undefined,
    scheduleId: typeof task.scheduleId === 'string' && task.scheduleId.trim()
      ? task.scheduleId
      : undefined,
    taskKind: task.taskKind,
    brainJob: task.brainJob,
    brainRunId: typeof task.brainRunId === 'string' && task.brainRunId.trim()
      ? task.brainRunId.trim().slice(0, 160)
      : undefined,
    brainDate: typeof task.brainDate === 'string' && task.brainDate.trim()
      ? task.brainDate.trim().slice(0, 32)
      : undefined,
    brainArtifact: typeof task.brainArtifact === 'string' && task.brainArtifact.trim()
      ? task.brainArtifact.trim().slice(0, 500)
      : undefined,
    verificationStatus: task.verificationStatus,
    voiceDispatch: task.voiceDispatch ? { ...task.voiceDispatch } : undefined,
    managerEnabled: task.managerEnabled === true,
    executorSource: task.executorSource,
    executorProvider: typeof task.executorProvider === 'string' && task.executorProvider.trim()
      ? task.executorProvider.slice(0, 200)
      : undefined,
    executorReasoningEffort: typeof task.executorReasoningEffort === 'string' && task.executorReasoningEffort.trim()
      ? task.executorReasoningEffort.slice(0, 32)
      : undefined,
    replyLookupVersion: 1,
    originalAssignment: typeof task.originalAssignment === 'string' && task.originalAssignment.trim()
      ? task.originalAssignment.trim().slice(0, 280)
      : undefined,
    pauseAnalysisMessage: typeof task.pauseAnalysis?.message === 'string' && task.pauseAnalysis.message.trim()
      ? task.pauseAnalysis.message.trim().slice(0, 320)
      : undefined,
    recoveryAssistantTail: (() => {
      const turns = Array.isArray(task.recoveryConversation) ? task.recoveryConversation : [];
      for (let i = turns.length - 1; i >= 0; i--) {
        const turn = turns[i];
        if (turn?.role === 'assistant' && typeof turn.content === 'string' && turn.content.trim()) return turn.content.trim().slice(0, 320);
      }
      return undefined;
    })(),
    originatingSessionId: typeof task.originatingSessionId === 'string' && task.originatingSessionId.trim()
      ? task.originatingSessionId.trim()
      : undefined,
    parentTaskId: typeof task.parentTaskId === 'string' && task.parentTaskId.trim()
      ? task.parentTaskId.trim()
      : undefined,
    subagentProfile: typeof task.subagentProfile === 'string' && task.subagentProfile.trim()
      ? task.subagentProfile.trim().slice(0, 160)
      : undefined,
    proposalTeamId: typeof task.proposalExecution?.teamExecution?.teamId === 'string'
      && task.proposalExecution.teamExecution.teamId.trim()
      ? task.proposalExecution.teamExecution.teamId.trim()
      : undefined,
    proposalManagerSessionId: typeof task.proposalExecution?.teamExecution?.managerSessionId === 'string'
      && task.proposalExecution.teamExecution.managerSessionId.trim()
      ? task.proposalExecution.teamExecution.managerSessionId.trim()
      : undefined,
    proposalExecutorAgentId: typeof task.proposalExecution?.teamExecution?.executorAgentId === 'string'
      && task.proposalExecution.teamExecution.executorAgentId.trim()
      ? task.proposalExecution.teamExecution.executorAgentId.trim()
      : undefined,
    proposalExecutorAgentName: typeof task.proposalExecution?.teamExecution?.executorAgentName === 'string'
      && task.proposalExecution.teamExecution.executorAgentName.trim()
      ? task.proposalExecution.teamExecution.executorAgentName.trim().slice(0, 200)
      : undefined,
  };
}

function upsertTaskSummary(task: TaskRecord): void {
  const cached = loadIndex();
  const known = cached.ids.includes(task.id);
  const previous = cached.summaries[task.id];
  const next = buildTaskSummary(task);
  unwrittenTaskIds.add(task.id);
  if (known && previous && taskIndexFileStamp && next.status === 'running'
    && JSON.stringify({ ...previous, lastProgressAt: 0 }) === JSON.stringify({ ...next, lastProgressAt: 0 })) {
    cached.summaries[task.id] = next;
    taskSessionIndexCache = null;
    taskSessionLookupRevision += 1;
    scheduleTaskIndexProgressWrite();
    return;
  }
  const idx = loadIndexForWrite();
  putSummary(idx, next);
  saveIndex(idx);
}

function buildTaskSummaryFromFile(id: string): TaskSummary | null {
  const task = loadTask(id);
  return task ? buildTaskSummary(task) : null;
}

/**
 * A previous gateway records the progress of the tasks it still runs in their
 * own files. Read only those that changed: the index holds every task ever run.
 */
function refreshPreviousGatewayTasks(idx: TaskIndex): void {
  if (!listRemoteHandoffHostPids().length) return;
  for (const runtime of listLiveRuntimes()) {
    const id = runtime.taskId;
    if (!runtime.remoteHostPid || runtime.status !== 'running' || !id || !isSafeStorageId(id)) continue;
    const stamp = readFileStamp(taskFilePath(id));
    if (!stamp || stamp === previousGatewayTaskStamps.get(id)) continue;
    const summary = buildTaskSummaryFromFile(id);
    if (!summary) continue;
    if (!idx.summaries[id]) {
      taskSessionIndexCache = null;
      taskSessionLookupRevision += 1;
    }
    putSummary(idx, summary);
    previousGatewayTaskStamps.set(id, stamp);
  }
}

function hasLiveRuntimeForTask(summary: TaskSummary): boolean {
  return listLiveRuntimes().some((runtime) => {
    if (runtime.taskId && runtime.taskId === summary.id) return true;
    if (runtime.scheduleId && summary.scheduleId && runtime.scheduleId === summary.scheduleId) return true;
    return false;
  });
}

function maybeRepairStaleRunningTaskSummary(summary: TaskSummary): TaskSummary {
  if (summary.status !== 'running') return summary;
  const lastProgressAt = Number.isFinite(Number(summary.lastProgressAt))
    ? Number(summary.lastProgressAt)
    : 0;
  if (Date.now() - lastProgressAt < STALE_RUNNING_TASK_MS) return summary;
  if (hasLiveRuntimeForTask(summary)) return summary;

  const task = loadTask(summary.id);
  if (!task || task.status !== 'running') return summary;
  const now = Date.now();
  task.status = 'stalled';
  task.pauseReason = 'error';
  task.lastProgressAt = now;
  task.journal.push({
    t: now,
    type: 'status_push',
    content: 'Marked stalled: task was still recorded as running, but no active runtime is registered.',
  });
  saveTask(task);
  return buildTaskSummary(task);
}

function indexFromTaskFiles(): TaskIndex {
  const idx = defaultTaskIndex();
  const files = fs.readdirSync(getTasksDir())
    .filter((f) => f.endsWith('.json') && f !== '_index.json' && !f.endsWith('.bus.json'));
  for (const file of files) {
    const id = file.slice(0, -5);
    if (!isSafeStorageId(id)) continue;
    const summary = buildTaskSummaryFromFile(id);
    if (!summary) continue;
    idx.ids.push(summary.id);
    idx.summaries[summary.id] = summary;
  }
  idx.ids = Array.from(new Set(idx.ids));
  return idx;
}

function rebuildTaskIndex(): TaskIndex {
  const idx = indexFromTaskFiles();
  saveIndex(idx);
  return idx;
}

export function listTaskSummaries(filter?: { status?: TaskStatus[]; limit?: number }): TaskSummary[] {
  let idx = loadIndex();
  const summaryIds = Object.keys(idx.summaries);
  let hasTaskFiles = false;
  if ((idx.ids.length === 0 && summaryIds.length === 0) || (idx.ids.length > 0 && summaryIds.length === 0)) {
    hasTaskFiles = fs.readdirSync(getTasksDir())
      .some((f) => f.endsWith('.json') && f !== '_index.json' && !f.endsWith('.bus.json'));
  }
  const needsRebuild = (
    (idx.ids.length > 0 && summaryIds.length === 0)
    || idx.ids.some((id) => !idx.summaries[id])
    || (idx.ids.length === 0 && summaryIds.length === 0 && hasTaskFiles)
  );
  if (needsRebuild) {
    idx = rebuildTaskIndex();
  }
  refreshPreviousGatewayTasks(idx);
  const requestedLimit = Number(filter?.limit || 0);
  const limit = Number.isFinite(requestedLimit) && requestedLimit > 0 ? Math.max(1, Math.floor(requestedLimit)) : 0;
  const summaries = Object.values(idx.summaries)
    .filter((task) => !filter?.status || filter.status.includes(task.status))
    .sort((a, b) => b.startedAt - a.startedAt);
  return (limit ? summaries.slice(0, limit) : summaries).map(maybeRepairStaleRunningTaskSummary);
}

/**
 * Resolve the newest task for a session from the compact task index.  This is
 * deliberately separate from listTasks(): callers on a hot path must never
 * deserialize every historical task just to prove a session is not a task.
 */
export function findTaskSummaryBySessionId(sessionId: string): TaskSummary | null {
  const sid = String(sessionId || '').trim();
  if (!sid) return null;
  if (!taskSessionIndexCache) {
    const bySession = new Map<string, TaskSummary>();
    for (const summary of Object.values(loadIndex().summaries)) {
      const summarySessionId = String(summary?.sessionId || '').trim();
      if (!summarySessionId) continue;
      const prior = bySession.get(summarySessionId);
      if (!prior || Number(summary.startedAt || 0) > Number(prior.startedAt || 0)) {
        bySession.set(summarySessionId, summary);
      }
    }
    taskSessionIndexCache = new Map(Array.from(bySession.entries()).map(([key, summary]) => [key, summary.id]));
  }
  const id = taskSessionIndexCache.get(sid);
  return id ? loadIndex().summaries[id] ?? null : null;
}

export function findTaskBySessionId(sessionId: string): TaskRecord | null {
  const summary = findTaskSummaryBySessionId(sessionId);
  return summary ? loadTask(summary.id) : null;
}

function normalizedSubagentReplySessionId(profile: string | undefined): string {
  const id = String(profile || '').trim().replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 120);
  return id ? `subagent_chat_${id}` : '';
}

function summaryMayMatchReplySession(summary: TaskSummary, sessionId: string): boolean {
  const sid = String(sessionId || '').trim();
  if (!sid) return false;
  if (summary.sessionId === sid || summary.originatingSessionId === sid) return true;
  if (normalizedSubagentReplySessionId(summary.subagentProfile) === sid) return true;

  const teamId = String(summary.teamSubagent?.teamId || '').trim();
  const teamAgentId = String(summary.teamSubagent?.agentId || '').trim();
  if (teamId && (teamId === sid || (teamAgentId && `team_member_room_${teamId}___AGENT___${teamAgentId}` === sid))) return true;

  const proposalTeamId = String(summary.proposalTeamId || '').trim();
  if (proposalTeamId && (
    proposalTeamId === sid
    || summary.proposalManagerSessionId === sid
    || `team_coord_${proposalTeamId}` === sid
  )) return true;

  // Direct-thread session IDs are allocated by managed-teams and are not
  // derivable from the stable room naming convention. Resolve only the small
  // set of team summaries so the subsequent exact recovery matcher retains
  // its existing member/manager semantics without opening unrelated task files.
  if (teamId && teamAgentId) {
    try {
      const { getTeamDirectThread } = require('../teams/managed-teams.js') as typeof import('../teams/managed-teams.js');
      if (getTeamDirectThread(teamId, 'member', teamAgentId)?.sessionId === sid) return true;
    } catch {
      // Optional route metadata; stable owner/room routes remain available.
    }
  }
  if (proposalTeamId) {
    try {
      const { getTeamDirectThread } = require('../teams/managed-teams.js') as typeof import('../teams/managed-teams.js');
      if (getTeamDirectThread(proposalTeamId, 'manager', 'manager')?.sessionId === sid) return true;
    } catch {
      // Optional route metadata; stable owner/room routes remain available.
    }
  }

  // A pre-v1 summary lacks originating/subagent/proposal route fields. Keep a
  // conservative compatibility path until startup upgrades that compact index.
  return summary.replyLookupVersion !== 1;
}

/**
 * Rewrites only the compact index when an older build did not persist reply
 * routes. This is intentionally explicit so the main-chat hot path never pays
 * a historical full-task scan after gateway startup has completed.
 */
export function prepareTaskReplyLookupIndex(): { rebuilt: boolean; taskCount: number } {
  const idx = loadIndex();
  const summaries = Object.values(idx.summaries);
  if (!summaries.some((summary) => summary.replyLookupVersion !== 1)) {
    return { rebuilt: false, taskCount: summaries.length };
  }
  const rebuilt = rebuildTaskIndex();
  return { rebuilt: true, taskCount: rebuilt.ids.length };
}

/** Compact-index candidate lookup for reply/recovery routes. */
export function findTaskCandidatesForReplySession(
  sessionId: string,
  filter?: { status?: TaskStatus[] },
): TaskRecord[] {
  const sid = String(sessionId || '').trim();
  const summaries = listTaskSummaries(filter);
  const candidates = sid ? summaries.filter((summary) => summaryMayMatchReplySession(summary, sid)) : [];
  const tasks = candidates.map((summary) => loadTask(summary.id)).filter((task): task is TaskRecord => !!task);
  lastTaskIndexLookupStats = {
    kind: 'reply_session', indexEntries: summaries.length, candidateCount: candidates.length, loadedCount: tasks.length,
  };
  return tasks;
}

/** Compact-index candidate lookup for owner-session task routes. */
export function findTaskCandidatesForOwnerSession(
  sessionId: string,
  filter?: { status?: TaskStatus[] },
): TaskRecord[] {
  const sid = String(sessionId || '').trim();
  const summaries = listTaskSummaries(filter);
  const candidates = sid ? summaries.filter((summary) => summary.sessionId === sid) : [];
  const tasks = candidates.map((summary) => loadTask(summary.id)).filter((task): task is TaskRecord => !!task);
  lastTaskIndexLookupStats = {
    kind: 'owner_session', indexEntries: summaries.length, candidateCount: candidates.length, loadedCount: tasks.length,
  };
  return tasks;
}

/** Read-count evidence for the most recent compact task lookup (primarily diagnostics/tests). */
export function getLastTaskIndexLookupStats(): TaskIndexLookupStats {
  return { ...lastTaskIndexLookupStats };
}

/** Monotonic in-process invalidation token for caches derived from task sessions. */
export function getTaskSessionLookupRevision(): number {
  return taskSessionLookupRevision;
}

function normalizeContinuationHistory(input: any): TaskRecord['continuationHistory'] {
  if (!Array.isArray(input)) return undefined;
  const entries = input.slice(-12).flatMap((entry: any) => {
    if (!entry || typeof entry !== 'object') return [];
    const plan = Array.isArray(entry.plan)
      ? entry.plan.slice(0, 50).map((step: any, idx: number) => normalizeTaskPlanStep(step, idx))
      : [];
    const evidence = entry.evidence && typeof entry.evidence === 'object' && Array.isArray(entry.evidence.entries)
      ? {
          taskId: String(entry.evidence.taskId || '').slice(0, 160),
          createdAt: Number.isFinite(Number(entry.evidence.createdAt)) ? Number(entry.evidence.createdAt) : Date.now(),
          updatedAt: Number.isFinite(Number(entry.evidence.updatedAt)) ? Number(entry.evidence.updatedAt) : Date.now(),
          entries: entry.evidence.entries.slice(-100).map((item: any) => ({
            id: String(item?.id || ''),
            agentId: item?.agentId ? String(item.agentId).slice(0, 160) : undefined,
            stepIndex: Number.isFinite(Number(item?.stepIndex)) ? Number(item.stepIndex) : 0,
            t: Number.isFinite(Number(item?.t)) ? Number(item.t) : Date.now(),
            category: ['finding', 'decision', 'artifact', 'error', 'dedup_key', 'delivery'].includes(String(item?.category)) ? item.category : 'finding',
            key: item?.key ? String(item.key).slice(0, 200) : undefined,
            value: String(item?.value || '').slice(0, 1000),
            confidence: Number.isFinite(Number(item?.confidence)) ? Number(item.confidence) : undefined,
          })),
        } as EvidenceBusSnapshot
      : undefined;
    return [{
      continuedAt: Number.isFinite(Number(entry.continuedAt)) ? Number(entry.continuedAt) : Date.now(),
      finalSummary: typeof entry.finalSummary === 'string' ? entry.finalSummary.slice(0, 2_000) : undefined,
      completedAt: Number.isFinite(Number(entry.completedAt)) ? Number(entry.completedAt) : undefined,
      currentStepIndex: Number.isFinite(Number(entry.currentStepIndex)) ? Math.max(0, Number(entry.currentStepIndex)) : 0,
      plan,
      evidence,
      note: String(entry.note || '').slice(0, 2_000),
    }];
  });
  return entries.length ? entries : undefined;
}

// ─── CRUD ──────────────────────────────────────────────────────────────────────

export function createTask(params: {
  title: string;
  prompt: string;
  originalAssignment?: string;
  resolvedToolManifest?: string[];
  sessionId: string;
  channel: 'web' | 'telegram';
  telegramChatId?: number;
  plan: TaskPlanStep[];
  // Sub-agent fields
  parentTaskId?: string;
  subagentProfile?: string;
  agentWorkspace?: string;   // locks file tools to this path for the task's lifetime
  agentAllowedWorkPaths?: string[];
  teamSubagent?: {
    teamId: string;
    agentId: string;
    agentName?: string;
    callerContext?: string;
  };
  onResumeInstruction?: string;
  // Schedule fields
  scheduleId?: string;
  /** Executor model assignment: "providerId/model", e.g. "anthropic/claude-haiku-4-5-20251001". Set by proposal dispatch for risk_tier-aware execution. */
  executorSource?: string;
  executorProvider?: string;
  executorReasoningEffort?: string;
  proposalExecution?: ProposalExecutionState;
  // run_task_now fields
  taskKind?: 'scheduled' | 'run_once';
  brainJob?: BrainTaskJob;
  brainRunId?: string;
  brainDate?: string;
  brainArtifact?: string;
  originatingSessionId?: string;
  suppressOriginDelivery?: boolean;
  voiceDispatch?: TaskRecord['voiceDispatch'];
}): TaskRecord {
  const id = crypto.randomUUID();
  const now = Date.now();

  const task: TaskRecord = {
    id,
    title: params.title,
    prompt: params.prompt,
    originalAssignment: params.originalAssignment,
    resolvedToolManifest: params.resolvedToolManifest,
    sessionId: params.sessionId,
    channel: params.channel,
    telegramChatId: params.telegramChatId,

    status: 'queued',

    // Sub-agent wiring
    parentTaskId: params.parentTaskId,
    pendingSubagentIds: [],
    subagentProfile: params.subagentProfile as SubagentProfile | undefined,
    agentWorkspace: params.agentWorkspace,
    agentAllowedWorkPaths: params.agentAllowedWorkPaths,
    teamSubagent: params.teamSubagent,
    // Schedule linkage
    scheduleId: params.scheduleId,
    // Executor model override
    executorSource: params.executorSource,
    executorProvider: params.executorProvider,
    executorReasoningEffort: params.executorReasoningEffort,
    proposalExecution: params.proposalExecution,
    // run_task_now linkage
    taskKind: params.taskKind,
    brainJob: params.brainJob,
    brainRunId: params.brainRunId,
    brainDate: params.brainDate,
    brainArtifact: params.brainArtifact,
    originatingSessionId: params.originatingSessionId,
    suppressOriginDelivery: params.suppressOriginDelivery,
    voiceDispatch: params.voiceDispatch,
    verificationStatus: params.taskKind === 'run_once' ? 'pending' : undefined,

    plan: params.plan,
    currentStepIndex: 0,
    maxPlanDepth: 20,

    journal: [{
      t: now,
      type: 'status_push',
      content: `Task created: ${params.title}`,
    }],
    lastProgressAt: now,
    startedAt: now,

    resumeContext: {
      messages: [],
      browserSessionActive: false,
      round: 0,
      orchestrationLog: [],
      onResumeInstruction: params.onResumeInstruction,
    },
  };

  saveTask(task);
  addToIndex(id);
  taskCreated(task);
  return task;
}

// Activity reply receipts (tasks/activity-target.ts) are the durable once-only guard for a send.
// Task records are saved as whole snapshots, so a writer that loaded the task before a receipt was
// recorded (e.g. the runner across an awaited step) would erase it and allow a second dispatch.
// Every saved receipt is kept here per task (never evicted; at most ACTIVITY_RECEIPT_LIMIT each) and
// merged into every load and save, newest version per send id winning.
export type ActivitySendReceipt = { id: string; hash: string; status: 'pending' | 'done'; at: number; seq?: number; code?: number; result?: Record<string, unknown> };
export const ACTIVITY_RECEIPT_LIMIT = 50;
const activityReceiptsByTask = new Map<string, ActivitySendReceipt[]>();

function mergeActivityReceipts(...lists: Array<ActivitySendReceipt[] | undefined>): ActivitySendReceipt[] {
  const byId = new Map<string, ActivitySendReceipt>();
  for (const list of lists) {
    // Legacy arrays are already in retention order. Preserve that order on first read.
    if (!Array.isArray(list)) continue;
    for (const [index, r] of list.entries()) {
      if (!r || typeof r.id !== 'string' || !Number.isFinite(r.at)) continue;
      const seq = r.seq && Number.isSafeInteger(r.seq) && r.seq > 0 ? r.seq : index + 1;
      const prior = byId.get(r.id);
      if (!prior || seq > prior.seq! || (seq === prior.seq && prior.hash === r.hash && r.status === 'done')) {
        byId.set(r.id, { ...r, seq });
      }
    }
  }
  return [...byId.values()].sort((a, b) => a.seq! - b.seq!).slice(-ACTIVITY_RECEIPT_LIMIT);
}

/** Test hook: forget in-process receipts, as after a gateway restart. */
export function resetActivityReceiptCacheForTests(): void { activityReceiptsByTask.clear(); }

export function loadTask(id: string): TaskRecord | null {
  const taskId = assertSafeStorageId(id, 'task id');
  const p = taskFilePath(taskId);
  if (!fs.existsSync(p)) return null;
  try {
    const task = JSON.parse(fs.readFileSync(p, 'utf-8')) as TaskRecord;
    const loaded: TaskRecord = { ...task, id: taskId, continuationHistory: normalizeContinuationHistory(task.continuationHistory) };
    const receipts = mergeActivityReceipts(activityReceiptsByTask.get(taskId), task.activitySendReceipts);
    if (receipts.length) { activityReceiptsByTask.set(taskId, receipts); loaded.activitySendReceipts = receipts; }
    return loaded;
  } catch {
    return null;
  }
}

/** True only when the record is really gone. loadTask also returns null for a locked or half-written file. */
export function isTaskDeleted(id: string): boolean {
  const file = taskFilePath(assertSafeStorageId(id, 'task id'));
  try {
    fs.statSync(file);
    return false;
  } catch (error: any) {
    return error?.code === 'ENOENT' && fs.existsSync(path.dirname(file));
  }
}

export function saveTask(task: TaskRecord): void {
  // Trim journal to last 500 entries to prevent unbounded growth
  if (task.journal.length > 500) {
    task.journal = task.journal.slice(-500);
  }
  task.continuationHistory = normalizeContinuationHistory(task.continuationHistory);
  const receipts = mergeActivityReceipts(activityReceiptsByTask.get(task.id), task.activitySendReceipts);
  if (receipts.length) task.activitySendReceipts = receipts;
  writeFileAtomic(taskFilePath(task.id), JSON.stringify(task, null, 2));
  // Reclaimed pending IDs may already be cached after a failed read-back.
  // Only the file proves that this write retained the reservation.
  const reservations = receipts.filter(r => r.status === 'pending');
  if (reservations.length) {
    const disk = JSON.parse(fs.readFileSync(taskFilePath(task.id), 'utf8')) as TaskRecord;
    if (disk.id !== task.id || !reservations.every(r => disk.activitySendReceipts?.some(c =>
      c.id === r.id && c.seq === r.seq && c.hash === r.hash && c.status === 'pending' && c.at === r.at))) {
      throw new Error('Activity reservation not retained');
    }
  }
  // Only a receipt that reached disk counts; a failed write leaves the previous set.
  if (receipts.length) activityReceiptsByTask.set(task.id, receipts);
  upsertTaskSummary(task);
  // Keep the durable journal searchable from the task's originating chat. A
  // dynamic import avoids coupling the task persistence module to the chat
  // runtime and makes a resource-store failure non-fatal to task execution.
  try {
    const { syncTaskJournalResource } = require('../resources/resource-store') as typeof import('../resources/resource-store');
    syncTaskJournalResource({
      id: task.id,
      title: task.title,
      assignment: task.originalAssignment || task.prompt,
      sessionId: task.sessionId,
      originatingSessionId: task.originatingSessionId,
      parentTaskId: task.parentTaskId,
      journal: task.journal as any,
      scheduleIds: task.scheduleId ? [task.scheduleId] : [],
      status: task.status,
      updatedAt: new Date(task.lastProgressAt || Date.now()).toISOString(),
      createdAt: new Date(task.startedAt || Date.now()).toISOString(),
      workspacePath: task.agentWorkspace,
      metadata: {
        taskKind: task.taskKind,
        scheduleRunId: task.scheduleRunId,
        agentWorkspace: task.agentWorkspace,
      },
    });
  } catch (error: any) {
    let safeError = String(error?.message || error);
    try {
      const { redactResourceText } = require('../resources/resource-store') as typeof import('../resources/resource-store');
      safeError = redactResourceText(safeError);
    } catch { /* preserve task persistence even if optional resource diagnostics cannot load */ }
    console.warn('[Resources] Task journal resource sync failed:', safeError);
  }
}

export function updateTaskStatus(
  id: string,
  status: TaskStatus,
  opts?: {
    pauseReason?: PauseReason;
    finalSummary?: string;
    pausedByScheduleId?: string | undefined;
    pausedAt?: number | undefined;
    pausedAtStepIndex?: number | undefined;
    shouldResumeAfterSchedule?: boolean | undefined;
  },
): TaskRecord | null {
  const task = loadTask(id);
  if (!task) return null;
  task.status = status;
  if (opts?.pauseReason !== undefined) task.pauseReason = opts.pauseReason;
  if (opts?.finalSummary !== undefined) task.finalSummary = opts.finalSummary;
  if (opts?.pausedByScheduleId !== undefined) task.pausedByScheduleId = opts.pausedByScheduleId;
  if (opts?.pausedAt !== undefined) task.pausedAt = opts.pausedAt;
  if (opts?.pausedAtStepIndex !== undefined) task.pausedAtStepIndex = opts.pausedAtStepIndex;
  if (opts?.shouldResumeAfterSchedule !== undefined) task.shouldResumeAfterSchedule = opts.shouldResumeAfterSchedule;
  if (status === 'complete' || status === 'failed') task.completedAt = Date.now();
  task.lastProgressAt = Date.now();
  saveTask(task);
  if (status === 'failed') {
    const proposalId = String(task.proposalExecution?.proposalId || '').trim();
    if (proposalId) {
      try {
        const { markProposalFailed } = require('../proposals/proposal-store.js') as typeof import('../proposals/proposal-store.js');
        markProposalFailed(proposalId, task.finalSummary || 'Proposal executor failed.');
      } catch {
        // Proposal persistence is best-effort here; the proposal runner also
        // records terminal failures at its own boundary.
      }
    }
  }
  return task;
}

export function appendJournal(id: string, entry: Omit<TaskJournalEntry, 't'>): void {
  const task = loadTask(id);
  if (!task) return;
  task.journal.push({ t: Date.now(), ...entry });
  task.lastProgressAt = Date.now();
  if (entry.type === 'tool_call') {
    task.lastToolCall = entry.content;
    task.lastToolCallAt = Date.now();
  }
  saveTask(task);
}

/** Waiting on a command that is still running counts as progress. True when the time was saved. */
export function recordTaskLiveWait(id: string): boolean {
  const summary = loadIndex().summaries[id];
  if (summary && Date.now() - summary.lastProgressAt < LIVE_WAIT_PROGRESS_MS) return false;
  const task = loadTask(id);
  if (task?.status !== 'running') return false;
  task.lastProgressAt = Date.now();
  saveTask(task);
  return true;
}

export function updateResumeContext(id: string, ctx: Partial<TaskResumeContext>): void {
  const task = loadTask(id);
  if (!task) return;
  task.resumeContext = { ...task.resumeContext, ...ctx };
  saveTask(task);
}

export function setTaskStepRunning(id: string, stepIndex: number): TaskRecord | null {
  const task = loadTask(id);
  if (!task) return null;
  if (!Number.isInteger(stepIndex) || stepIndex < 0 || stepIndex >= task.plan.length) return task;

  let changed = false;
  for (let i = 0; i < task.plan.length; i++) {
    const step = task.plan[i];
    if (!step) continue;
    if (i === stepIndex) {
      if (step.status === 'pending' || step.status === 'running') {
        if (step.status !== 'running') {
          step.status = 'running';
          changed = true;
        }
      }
    } else if (step.status === 'running') {
      step.status = 'pending';
      changed = true;
    }
  }

  if (task.currentStepIndex !== stepIndex) {
    task.currentStepIndex = stepIndex;
    changed = true;
  }
  if (!changed) return task;

  task.lastProgressAt = Date.now();
  saveTask(task);
  return task;
}

export function updateTaskRuntimeProgress(
  id: string,
  progress: {
    source?: 'none' | 'preflight' | 'tool_sequence';
    activeIndex?: number;
    items?: Array<{ id?: string; text?: string; status?: TaskProgressStatus }>;
  },
): TaskRecord | null {
  const task = loadTask(id);
  if (!task) return null;

  const source = progress?.source === 'preflight' || progress?.source === 'tool_sequence'
    ? progress.source
    : 'none';
  const activeIndex = Number.isFinite(Number(progress?.activeIndex)) ? Number(progress?.activeIndex) : -1;
  const toProgressStatus = (raw: any): TaskProgressStatus => {
    const v = String(raw || '').toLowerCase();
    if (v === 'in_progress') return 'in_progress';
    if (v === 'done') return 'done';
    if (v === 'failed') return 'failed';
    if (v === 'skipped') return 'skipped';
    return 'pending';
  };
  const items = Array.isArray(progress?.items)
    ? progress.items.slice(0, 12).map((item, idx) => ({
      id: String(item?.id || `p${idx + 1}`),
      text: String(item?.text || '').slice(0, 160),
      status: toProgressStatus(item?.status),
    }))
    : [];

  task.runtimeProgress = {
    source,
    activeIndex,
    items,
    updatedAt: Date.now(),
  };
  task.lastProgressAt = Date.now();
  saveTask(task);
  return task;
}

export function mutatePlan(
  id: string,
  mutations: Array<
    | { op: 'complete'; step_index: number; notes?: string }
    | { op: 'add'; after_index: number; description: string; notes?: string }
    | { op: 'modify'; step_index: number; description: string }
  >,
): TaskRecord | null {
  const task = loadTask(id);
  if (!task) return null;

  for (const m of mutations) {
    if (m.op === 'complete') {
      const step = task.plan[m.step_index];
      if (step) {
        step.status = 'done';
        step.completedAt = Date.now();
        if (m.notes) step.notes = m.notes;
      }
    } else if (m.op === 'add') {
      // Guard max plan depth
      if (task.plan.length >= task.maxPlanDepth) continue;
      const insertAt = m.after_index + 1;
      const newStep: TaskPlanStep = {
        index: insertAt,
        description: m.description,
        status: 'pending',
        notes: m.notes,
      };
      task.plan.splice(insertAt, 0, newStep);
      // Re-index
      task.plan.forEach((s, i) => { s.index = i; });
    } else if (m.op === 'modify') {
      const step = task.plan[m.step_index];
      if (step && step.status === 'pending') {
        step.description = m.description;
      }
    }
  }

  task.journal.push({
    t: Date.now(),
    type: 'plan_mutation',
    content: `Plan mutated: ${mutations.map(m => m.op).join(', ')}`,
    detail: JSON.stringify(mutations),
  });

  saveTask(task);
  return task;
}

// ── Sub-Agent Completion ────────────────────────────────────────────────────────────

/**
 * Called when a child task completes. Removes it from the parent's pending
 * list and, if all children are done, re-queues the parent to resume.
 * Returns the parent task (if found) and whether all children finished.
 */
export function resolveSubagentCompletion(
  childTaskId: string,
  childSummary: string,
): { parentTask: TaskRecord | null; allChildrenDone: boolean } {
  const child = loadTask(childTaskId);
  if (!child?.parentTaskId) return { parentTask: null, allChildrenDone: false };

  const parent = loadTask(child.parentTaskId);
  if (!parent) return { parentTask: null, allChildrenDone: false };

  // Remove this child from pending list
  parent.pendingSubagentIds = (parent.pendingSubagentIds || [])
    .filter(id => id !== childTaskId);

  // Inject sub-agent result into parent's resume messages
  const resultMessage = {
    role: 'user',
    content: `[SUBAGENT RESULT: ${child.title}]\n${childSummary.slice(0, 800)}\n[/SUBAGENT RESULT]`,
    timestamp: Date.now(),
  };
  parent.resumeContext.messages = [
    ...(parent.resumeContext.messages || []),
    resultMessage,
  ].slice(-10); // respect MAX_RESUME_MESSAGES

  // Write structured result to the shared parent evidence bus
  try {
    writeToEvidenceBus(parent.id, {
      agentId: child.id,
      stepIndex: child.currentStepIndex,
      category: 'finding',
      key: `subagent_result_${child.id.slice(0, 8)}`,
      value: `[${child.title}] ${childSummary.slice(0, 500)}`,
    });
  } catch {
    // best effort — never block parent resumption
  }

  const allChildrenDone = (parent.pendingSubagentIds || []).length === 0;

  if (allChildrenDone) {
    parent.status = 'queued'; // ready to resume — runner will set to 'running'
    parent.lastProgressAt = Date.now();
    parent.journal.push({
      t: Date.now(),
      type: 'resume',
      content: `All sub-agents complete. Re-queuing parent task.`,
    });
  } else {
    parent.journal.push({
      t: Date.now(),
      type: 'status_push',
      content: `Sub-agent "${child.title}" finished. Still waiting on ${parent.pendingSubagentIds!.length} child(ren).`,
    });
  }

  saveTask(parent);
  return { parentTask: parent, allChildrenDone };
}

export function listTasks(filter?: { status?: TaskStatus[] }): TaskRecord[] {
  const idx = loadIndex();
  const tasks: TaskRecord[] = [];
  for (const id of idx.ids) {
    const task = loadTask(id);
    if (!task) continue;
    if (filter?.status && !filter.status.includes(task.status)) continue;
    tasks.push(task);
  }
  return tasks.sort((a, b) => b.startedAt - a.startedAt);
}

export function deleteTask(id: string): boolean {
  const taskId = assertSafeStorageId(id, 'task id');
  const p = taskFilePath(taskId);
  // Unwritten: an earlier delete whose index write failed is finished here.
  const inIndex = loadIndexForWrite().ids.includes(taskId) || unwrittenTaskIds.has(taskId);
  let removedAny = false;

  if (fs.existsSync(p)) {
    try {
      fs.unlinkSync(p);
      removedAny = true;
    } catch {
      // best effort; continue cleanup of related artifacts
    }
  }

  // Always remove from index to prevent stale list entries.
  if (inIndex) {
    removeFromIndex(taskId);
    removedAny = true;
  }

  // Remove evidence bus for this task.
  deleteEvidenceBus(taskId);

  // Remove related task artifacts created by background execution.
  const base = getStateBaseDir();
  const taskSessionsDir = resolveConfinedStoragePath(base, 'sessions', { label: 'task session directory' });
  const fileOpDir = resolveConfinedStoragePath(base, path.join('jobs', 'file-op-v2'), { label: 'task checkpoint directory' });
  const relatedFiles = [
    resolveConfinedStoragePath(taskSessionsDir, `task_${taskId}.json`, { label: 'task session file' }),
    resolveConfinedStoragePath(fileOpDir, `task_${taskId}.json`, { label: 'task checkpoint file' }),
    // Backward-compat for older/alternate checkpoint naming.
    storageFilePath(fileOpDir, taskId, '.json', 'task checkpoint id'),
  ];
  for (const file of relatedFiles) {
    if (!fs.existsSync(file)) continue;
    try {
      fs.unlinkSync(file);
      removedAny = true;
    } catch {
      // best effort only
    }
  }

  return removedAny;
}



// ─── Evidence Bus Store ──────────────────────────────────────────────────────

function busFilePath(taskId: string): string {
  return storageFilePath(getTasksDir(), taskId, '.bus.json', 'task id');
}

export function loadEvidenceBus(taskId: string): EvidenceBus | null {
  const safeTaskId = assertSafeStorageId(taskId, 'task id');
  const p = busFilePath(safeTaskId);
  if (!fs.existsSync(p)) return null;
  try {
    const bus = JSON.parse(fs.readFileSync(p, 'utf-8')) as EvidenceBus;
    return { ...bus, taskId: safeTaskId };
  } catch {
    return null;
  }
}

function saveEvidenceBus(bus: EvidenceBus): void {
  writeFileAtomic(busFilePath(bus.taskId), JSON.stringify(bus, null, 2));
}

export function getOrCreateEvidenceBus(taskId: string): EvidenceBus {
  const existing = loadEvidenceBus(taskId);
  if (existing) return existing;
  const bus: EvidenceBus = {
    taskId,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    entries: [],
  };
  saveEvidenceBus(bus);
  return bus;
}

export function writeToEvidenceBus(
  taskId: string,
  entry: Omit<EvidenceEntry, 'id' | 't'>,
): EvidenceEntry {
  const bus = getOrCreateEvidenceBus(taskId);
  const newEntry: EvidenceEntry = {
    id: crypto.randomUUID(),
    t: Date.now(),
    ...entry,
    value: String(entry.value || '').slice(0, 1000),
  };
  bus.entries.push(newEntry);
  bus.updatedAt = Date.now();
  saveEvidenceBus(bus);
  return newEntry;
}

/**
 * Replace the value of the entry with this category + key, or append a new
 * one. Lets one logical event (a multi-file delivery batch) stay one row.
 */
export function upsertEvidenceByKey(
  taskId: string,
  entry: Omit<EvidenceEntry, 'id' | 't'> & { key: string },
): EvidenceEntry {
  const bus = getOrCreateEvidenceBus(taskId);
  const existing = bus.entries.find((e) => e.category === entry.category && e.key === entry.key);
  if (!existing) return writeToEvidenceBus(taskId, entry);
  existing.value = String(entry.value || '').slice(0, 1000);
  bus.updatedAt = Date.now();
  saveEvidenceBus(bus);
  return existing;
}

export function getEvidenceBusSnapshot(taskId: string): EvidenceBusSnapshot | null {
  return loadEvidenceBus(taskId);
}

/**
 * Fast dedup check: returns true if a dedup_key entry with the given key
 * already contains the given value.
 */
export function isDedupKeyPresent(taskId: string, key: string, value: string): boolean {
  const bus = loadEvidenceBus(taskId);
  if (!bus) return false;
  return bus.entries.some(
    e => e.category === 'dedup_key' && e.key === key && e.value === value,
  );
}

/**
 * Delete the evidence bus file for a task (called on task deletion / cleanup).
 */
export function deleteEvidenceBus(taskId: string): void {
  const p = busFilePath(taskId);
  if (fs.existsSync(p)) {
    try { fs.unlinkSync(p); } catch { /* best effort */ }
  }
}

/**
 * Format the evidence bus as a human-readable string for injection into
 * Manager prompts.
 */
export function formatEvidenceBusForPrompt(bus: EvidenceBusSnapshot | null): string {
  if (!bus || bus.entries.length === 0) return 'EVIDENCE BUS: (empty)';
  const lines = bus.entries.slice(-50).map(e => {
    const who = e.agentId ? ` by agent=${e.agentId}` : '';
    const keyPart = e.key ? ` key=${e.key}` : '';
    return `[${e.category}]${who} step=${e.stepIndex}${keyPart}: "${e.value.slice(0, 200)}"`;
  });
  return `EVIDENCE BUS (what agents have found so far):\n${lines.join('\n')}`;
}

