/**
 * managed-teams.ts — Managed Team Data Layer
 *
 * Extends the existing agent-teams.ts with the full management layer:
 * - ManagedTeam type (extends AgentTeam with manager config, chat, changes)
 * - TeamChatMessage, TeamChange types
 * - Storage: workspace/.prometheus/managed-teams.json
 * - CRUD helpers used by team-manager-runner.ts and server-v2.ts
 *
 * Design principle: subagents remain as AgentDefinition entries in config.agents[].
 * The team is a metadata/management overlay. The Tasks/Schedule page MUST filter
 * out any AgentDefinition with a teamId so team-owned agents don't show there.
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { getAgentById, getAgents, ensureAgentWorkspace, getConfig } from '../../config/config.js';
import { buildAgentIdentity, renderIdentityPrompt } from '../../agents/identity-generator.js';
import { ensureAgentPromptFile } from '../../agents/agent-prompt-file.js';
import { buildDurableCommentaryContext } from '../context/commentary-context.js';

// ─── Types ─────────────────────────────────────────────────────────────────────

export interface TeamChatMessage {
  id: string;
  timestamp: number;
  from: 'manager' | 'subagent' | 'user';
  fromName: string;
  fromAgentId?: string;
  content: string;
  threadId?: string;       // groups messages from a single manager review cycle
	  metadata?: {
    source?: string;
    proposalId?: string;
    scheduleId?: string;
    scheduleName?: string;
	    runId?: string;
    agentId?: string;
    runSuccess?: boolean;
    taskId?: string;
    targetType?: 'room' | 'team' | 'manager' | 'member' | 'user';
    targetId?: string;
    targetLabel?: string;
    messageType?: TeamRoomMessageCategory;
    stepCount?: number;
    durationMs?: number;
    admissionCode?: string;
    thinking?: string;
    /** Safe, bounded commentary capsule for the next manager/member turn. */
    commentaryContext?: string;
    visibleReasoningSummary?: string;
    attachmentPreviews?: Array<{
      kind?: string;
      name?: string;
      ext?: string;
      workspacePath?: string;
      dataUrl?: string;
      mimeType?: string;
      binary?: boolean;
    }>;
    processEntries?: Array<{
      ts?: string;
      type?: string;
      content?: string;
      actor?: string;
      [key: string]: any;
    }>;
    liveTraceEntries?: Array<Record<string, any>>;
  };
}

export interface TeamChange {
  id: string;
  proposedAt: number;
  appliedAt?: number;
  rejectedAt?: number;
  status: 'pending' | 'applied' | 'rejected' | 'auto_applied';
  type:
    | 'modify_prompt'
    | 'modify_schedule'
    | 'schedule_one_off'
    | 'modify_max_steps'
    | 'add_subagent'
    | 'remove_subagent'
    | 'modify_context'
    | 'modify_goal';
  targetSubagentId?: string;
  description: string;   // human-readable: "Change X Poster to run at 9am instead of 8am"
  riskLevel: 'low' | 'medium' | 'high';
  diff: {
    field: string;
    before: any;
    after: any;
  };
}

export interface ManagerNote {
  timestamp: number;
  content: string;
  type: 'analysis' | 'decision' | 'observation' | 'error_handled';
  threadId?: string;
}

export interface TeamContextReference {
  id: string;
  title: string;
  content: string;
  createdAt: number;
  updatedAt: number;
  createdBy?: string;
  updatedBy?: string;
}

// ─── Structured Goal Model ──────────────────────────────────────────────────────
// Replaces the flat `teamContext` string with a living mission/focus/milestones model.

export type TeamMode = 'project' | 'autonomous';

export interface TeamMilestone {
  id: string;
  description: string;
  status: 'pending' | 'active' | 'complete' | 'blocked';
  relevantAgentIds: string[];
  completedAt?: number;
  createdAt: number;
}

// ─── Main Agent ↔ Coordinator Thread ────────────────────────────────────────────
// Persistent 2-way conversation between the team coordinator and the main chat agent.
// Messages are visible in both the team chat page and the main chat page.

export interface MainAgentThreadMessage {
  id: string;
  from: 'coordinator' | 'main_agent';
  content: string;
  timestamp: number;
  read: boolean;
  type: 'planning' | 'error' | 'status' | 'reply';
  // Escalation fields (optional; legacy records omit them). See team-escalation-delivery.ts.
  level?: EscalationLevel;
  waitForReply?: boolean;
  status?: EscalationStatus;
  deliveredAt?: number;
  deliveryCount?: number;
  deliverySessionId?: string;
  answeredAt?: number;
  answeredBy?: string;
}

export type TeamRoomActorType = 'manager' | 'member' | 'user' | 'system' | 'main_agent';
export type TeamRoomMessageCategory =
  | 'chat'
  | 'feedback'
  | 'blocker'
  | 'plan'
  | 'result'
  | 'status'
  | 'goal_update'
  | 'artifact'
  | 'dispatch'
  | 'system';
export type TeamMemberPresenceState =
  | 'idle'
  | 'planning'
  | 'ready'
  | 'waiting_for_context'
  | 'running'
  | 'blocked'
  | 'reviewing';
export type TeamPlanPriority = 'high' | 'medium' | 'low';
export type TeamPlanStatus = 'pending' | 'active' | 'completed' | 'blocked' | 'dropped';
export type TeamDispatchStatus = 'queued' | 'running' | 'completed' | 'failed' | 'capacity_limited';

export interface TeamRoomMessage {
  id: string;
  timestamp: number;
  actorType: TeamRoomActorType;
  actorName: string;
  actorId?: string;
  content: string;
  category: TeamRoomMessageCategory;
  target?: string;
  threadId?: string;
  metadata?: {
    runId?: string;
    agentId?: string;
    dispatchId?: string;
    runSuccess?: boolean;
    admissionCode?: string;
    source?: string;
    stepCount?: number;
    durationMs?: number;
    commentaryContext?: string;
    visibleReasoningSummary?: string;
    processEntries?: Array<Record<string, any>>;
    liveTraceEntries?: Array<Record<string, any>>;
  };
}

export interface TeamMemberState {
  agentId: string;
  status: TeamMemberPresenceState;
  currentTask?: string;
  blockedReason?: string;
  lastResult?: string;
  lastUpdateAt: number;
  lastRoomEventSeenAt?: number;
}

export interface TeamPlanItem {
  id: string;
  description: string;
  priority: TeamPlanPriority;
  status: TeamPlanStatus;
  ownerAgentId?: string;
  reason?: string;
  createdBy?: string;
  createdAt: number;
  updatedAt: number;
}

export interface TeamDispatchRecord {
  id: string;
  agentId: string;
  agentName: string;
  taskSummary: string;
  status: TeamDispatchStatus;
  requestedBy?: string;
  taskId?: string;
  admissionCode?: string;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  resultPreview?: string;
}

export interface TeamSharedArtifact {
  id: string;
  name: string;
  type: string;
  description?: string;
  content?: string;
  path?: string;
  createdBy: string;
  createdAt: number;
}

export interface TeamRoomBlocker {
  id: string;
  content: string;
  fromAgentId?: string;
  createdAt: number;
  resolvedAt?: number;
}

export interface TeamManagerInboxEntry {
  id: string;
  fromAgentId?: string;
  fromName: string;
  content: string;
  createdAt: number;
  drainedAt?: number;
}

export interface TeamDirectThreadPendingMessage {
  id: string;
  content: string;
  createdAt: number;
  chatMessageId?: string;
}

export interface TeamDirectThread {
  id: string;
  participantType: 'manager' | 'member';
  participantId: string;
  participantLabel: string;
  sessionId: string;
  createdAt: number;
  lastMessageAt: number;
  lastParticipantReplyAt?: number;
  leaseExpiresAt: number;
  pendingUserMessages: TeamDirectThreadPendingMessage[];
}

export interface TeamRoomState {
  purpose: string;
  runGoal: string;
  plan: TeamPlanItem[];
  roomMessages: TeamRoomMessage[];
  memberStates: Record<string, TeamMemberState>;
  dispatches: TeamDispatchRecord[];
  sharedArtifacts: TeamSharedArtifact[];
  blockers: TeamRoomBlocker[];
  managerInbox: TeamManagerInboxEntry[];
  directThreads: Record<string, TeamDirectThread>;
}

// ─── Per-Agent Pause State ──────────────────────────────────────────────────────
// Coordinator can pause/unpause individual agents independently of team-level pause.

export interface AgentPauseState {
  paused: boolean;
  pausedAt?: number;
  pauseReason?: string;
}

// ─── Issue 9: Per-team run history ─────────────────────────────────────────────
// Each entry records one subagent run within the team.
// Capped at MAX_TEAM_RUN_HISTORY entries in managed-teams.json so it survives restarts.

export interface TeamRunEntry {
  id: string;
  receiptId?: string;
  agentId: string;
  agentName: string;
  trigger: 'cron' | 'team_dispatch' | 'manual';
  taskId?: string;
  success: boolean;
  startedAt: number;
  finishedAt: number;
  durationMs: number;
  stepCount?: number;
  zeroToolCalls?: boolean;   // true when agent returned 0 tool calls (Issue 12 signal)
  admissionCode?: string;
  error?: string;
  resultPreview?: string;
  processEntries?: Array<Record<string, any>>;
  liveTraceEntries?: Array<Record<string, any>>;
  quality?: {
    warning?: string;
    zeroToolCalls?: boolean;
    resultLength?: number;
    suspect?: boolean;
  };
  roomSnapshot?: TeamRunRoomSnapshot;
}

export interface TeamRunRoomSnapshot {
  capturedAt: number;
  memberStates: Record<string, TeamMemberState>;
  activeDispatches: TeamDispatchRecord[];
  recentDispatches: TeamDispatchRecord[];
  managerAutoWakeEvents: TeamRoomMessage[];
  memberWakeEvents: TeamRoomMessage[];
  artifacts: TeamSharedArtifact[];
  blockers: TeamRoomBlocker[];
  plan: TeamPlanItem[];
  relatedEvents: TeamRoomMessage[];
}

const MAX_TEAM_RUN_HISTORY = 200;
export const TEAM_DIRECT_THREAD_LEASE_MS = 24 * 60 * 60 * 1000;

export interface ManagedTeam {
  id: string;
  name: string;
  description: string;
  emoji: string;           // shown in UI and notifications, e.g. "🏠"

  // Manager configuration
  manager: {
    systemPrompt: string;     // What the manager is trying to achieve overall
    model?: string;           // e.g. "openai/gpt-4o" — uses global secondary if omitted
    reasoningEffort?: string; // mirror of the manager agent's reasoning_effort ('' / undefined = provider default)
    reviewTrigger: 'after_each_run' | 'after_all_runs' | 'daily' | 'manual';
    autoApplyLowRisk: boolean; // auto-apply low-risk changes without user approval
    lastReviewAt?: number;
    nextReviewAt?: number;
    paused?: boolean;
    pausedAt?: number;
    pauseReason?: string;
    savedSchedules?: Record<string, string | null | undefined>;
  };

  /** Canonical distinct manager agent for this team. */
  managerAgentId?: string;

  // Links to AgentDefinition IDs in config.agents[]
  subagentIds: string[];

  // Extra filesystem roots shared by every team member. The main workspace
  // and team workspace are always allowed at runtime.
  allowedWorkPaths?: string[];

  // Project working directory for every member + manager turn (file tools resolve
  // relative paths here). Must sit inside the main workspace or allowedWorkPaths.
  // Unset => the team workspace. The team workspace stays readable/writable for
  // memory.json / shared state either way.
  workDir?: string;

  // Key of the goal whose [GOAL_COMPLETE] review already ran (see claimTeamGoalCompletionReview).
  goalCompletionReviewKey?: string;
  // When that review was claimed. Work dispatched after it is new work, not a straggler.
  goalCompletedAt?: number;
  // When the current goal/focus was set; the completion gate only counts work after it.
  goalSetAt?: number;

  // ── Structured Goal Model ──────────────────────────────────────────────────
  // `teamContext` is retained for backward compatibility but is now secondary.
  // The structured fields below are the source of truth for goal tracking.
  teamContext: string;               // legacy flat goal string (still injected into context)
  teamMode: TeamMode;                // 'project' (has completion) or 'autonomous' (perpetual)
  mission: string;                   // permanent top-level purpose (rarely changes)
  purpose?: string;                  // v2 alias for mission — "why this team exists permanently"
  currentFocus: string;              // what the team is actively doing RIGHT NOW
  currentTask?: string;              // per-run task derived by coordinator from memory files
  completedWork: string[];           // accumulating log (compacted over time, capped at 50)
  milestones?: TeamMilestone[];      // optional — only for project-type teams

  // ── Main Agent ↔ Coordinator 2-way conversation thread ────────────────────
  mainAgentThread?: MainAgentThreadMessage[];

  // ── Per-agent pause states ────────────────────────────────────────────────
  agentPauseStates?: Record<string, AgentPauseState>;

  // Freeform user-supplied context: links, instructions, reference data, anything
  // Injected verbatim into every manager review and every subagent run
  contextNotes?: string;
  contextReferences?: TeamContextReference[];

  // Manager's running memory (persisted write_notes equivalent)
  managerNotes: ManagerNote[];

  // Inter-agent + user chat messages
  teamChat: TeamChatMessage[];

  // Canonical team-room coordination state.
  roomState?: TeamRoomState;

  // Changes proposed by manager
  pendingChanges: TeamChange[];
  changeHistory: TeamChange[];

  // Agent-to-agent message queues (persisted, survive restarts)
  // manager → subagent: pendingMessages[agentId] = string[]
  // subagent → manager: pendingManagerMessages = string[]
  pendingMessages?: Record<string, string[]>;
  pendingManagerMessages?: string[];

  // Issue 9: team-scoped run history — survives restarts, capped at MAX_TEAM_RUN_HISTORY
  runHistory?: TeamRunEntry[];

  // Session that triggered creation via ask_team_coordinator — team results route back here
  originatingSessionId?: string;

  // Stats
  totalRuns: number;          // total subagent runs across all members
  createdAt: number;
  updatedAt: number;
  lastActivityAt?: number;    // last time any subagent ran
  notificationTargets?: Array<{
    channel: 'telegram' | 'discord' | 'whatsapp';
    peerId: string;
    addedAt: number;
    source?: string;
  }>;
}

// ─── Issue 10: Team health computation ─────────────────────────────────────────
// Computed on-the-fly from runHistory — never persisted (would go stale).

export type TeamHealth = 'healthy' | 'degraded' | 'stalled';

export interface TeamHealthResult {
  status: TeamHealth;
  successRate: number;   // 0–1 over the last HEALTH_WINDOW_RUNS runs
  runsInWindow: number;
  capacityLimitedRuns?: number;
  lastRunAt?: number;
  stalledSince?: number; // set when no run in 24 h and team has a cron schedule
}

const HEALTH_WINDOW_RUNS = 20;          // look at last N runs
const STALLED_THRESHOLD_MS = 24 * 60 * 60 * 1000; // 24 hours

export function computeTeamHealth(team: ManagedTeam): TeamHealthResult {
  if (team.manager?.paused) {
    return { status: 'stalled', successRate: 0, runsInWindow: 0 };
  }

  const history = Array.isArray(team.runHistory) ? team.runHistory : [];
  const window = history.slice(-HEALTH_WINDOW_RUNS);
  const capacityLimitedRuns = window.filter(r => !!r.admissionCode).length;
  const qualityWindow = window.filter(r => !r.admissionCode);
  const runsInWindow = qualityWindow.length;
  const lastRunAt = history.length > 0 ? history[history.length - 1].startedAt : undefined;

  if (runsInWindow === 0) {
    // No runs ever — only stalled if there IS a scheduled subagent (expected to have run)
    return {
      status: capacityLimitedRuns > 0 ? 'degraded' : 'healthy',
      successRate: capacityLimitedRuns > 0 ? 0 : 1,
      runsInWindow: 0,
      capacityLimitedRuns,
      lastRunAt,
    };
  }

  const successCount = qualityWindow.filter(r => r.success).length;
  const successRate = successCount / runsInWindow;

  // Stalled: no activity in 24h (only meaningful when there's a cron schedule)
  const now = Date.now();
  const sinceLastRun = lastRunAt ? now - lastRunAt : Infinity;
  const stalledSince = sinceLastRun > STALLED_THRESHOLD_MS ? lastRunAt : undefined;

  let status: TeamHealth;
  if (successRate >= 0.8) {
    status = stalledSince ? 'stalled' : 'healthy';
  } else if (successRate >= 0.4) {
    status = 'degraded';
  } else {
    status = 'stalled';
  }

  return { status, successRate, runsInWindow, capacityLimitedRuns, lastRunAt, stalledSince };
}

export interface ManagedTeamStore {
  teams: ManagedTeam[];
  version: number;
  updatedAt: number;
}

const TEAM_CHANGE_TYPES: TeamChange['type'][] = [
  'modify_prompt',
  'modify_schedule',
  'schedule_one_off',
  'modify_max_steps',
  'add_subagent',
  'remove_subagent',
  'modify_context',
  'modify_goal',
];
const TEAM_CHANGE_TYPE_SET = new Set<TeamChange['type']>(TEAM_CHANGE_TYPES);
const TEAM_CHANGE_STATUS_SET = new Set<TeamChange['status']>(['pending', 'applied', 'rejected', 'auto_applied']);
const TEAM_CHANGE_RISK_SET = new Set<TeamChange['riskLevel']>(['low', 'medium', 'high']);

const TEAM_CHANGE_TYPE_ALIASES: Record<string, TeamChange['type']> = {
  modify_instruction: 'modify_prompt',
  modify_instructions: 'modify_prompt',
  modify_system_prompt: 'modify_prompt',
  modify_system_instructions: 'modify_prompt',
  modify_instruction_prompt: 'modify_prompt',
  update_prompt: 'modify_prompt',
  change_prompt: 'modify_prompt',
  change_instruction: 'modify_prompt',
  update_schedule: 'modify_schedule',
  change_schedule: 'modify_schedule',
  modify_cron: 'modify_schedule',
  modify_cron_schedule: 'modify_schedule',
  modify_max_step: 'modify_max_steps',
  change_max_steps: 'modify_max_steps',
  schedule_once: 'schedule_one_off',
  one_off_schedule: 'schedule_one_off',
  update_goal: 'modify_goal',
  change_goal: 'modify_goal',
  set_goal: 'modify_goal',
  modify_team_goal: 'modify_goal',
  update_team_goal: 'modify_goal',
  change_team_goal: 'modify_goal',
};

function pickString(obj: any, keys: string[]): string {
  if (!obj || typeof obj !== 'object') return '';
  for (const key of keys) {
    const value = obj[key];
    if (value === undefined || value === null) continue;
    const s = String(value).trim();
    if (s) return s;
  }
  return '';
}

function normalizeRiskLevel(raw: any): TeamChange['riskLevel'] {
  const risk = String(raw || '').trim().toLowerCase();
  if (TEAM_CHANGE_RISK_SET.has(risk as TeamChange['riskLevel'])) return risk as TeamChange['riskLevel'];
  return 'medium';
}

function normalizeStatus(raw: any): TeamChange['status'] {
  const status = String(raw || '').trim().toLowerCase();
  if (TEAM_CHANGE_STATUS_SET.has(status as TeamChange['status'])) return status as TeamChange['status'];
  return 'pending';
}

function normalizeDiff(type: TeamChange['type'], rawDiff: any): TeamChange['diff'] {
  const field = String(rawDiff?.field || '').trim();
  const before = rawDiff?.before ?? null;
  let after = rawDiff?.after ?? null;

  if (type === 'modify_prompt' && typeof after === 'object' && after) {
    const promptText = pickString(after, [
      'prompt',
      'instruction_prompt',
      'instructions',
      'system_prompt',
      'systemPrompt',
      'system_instructions',
      'value',
      'text',
      'after',
    ]);
    if (promptText) after = promptText;
  }

  if (type === 'modify_schedule' && typeof after === 'object' && after) {
    const schedule = pickString(after, [
      'cron',
      'cronSchedule',
      'cron_schedule',
      'schedule',
      'value',
      'after',
    ]);
    if (schedule) after = schedule;
  }

  if (type === 'modify_max_steps' && typeof after === 'object' && after) {
    const rawSteps = pickString(after, ['maxSteps', 'max_steps', 'steps', 'value', 'after']);
    const maxSteps = Number(rawSteps);
    if (Number.isFinite(maxSteps) && maxSteps > 0) after = maxSteps;
  }

  return { field, before, after };
}

function normalizeContextReference(raw: any): TeamContextReference | null {
  if (!raw || typeof raw !== 'object') return null;
  const title = String(raw.title || '').trim().slice(0, 120);
  const content = String(raw.content || '').trim().slice(0, 8000);
  if (!title || !content) return null;
  const createdAt = Number(raw.createdAt) || Date.now();
  const updatedAt = Number(raw.updatedAt) || createdAt;
  return {
    id: String(raw.id || `ctx_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`),
    title,
    content,
    createdAt,
    updatedAt,
    createdBy: String(raw.createdBy || '').trim() || undefined,
    updatedBy: String(raw.updatedBy || '').trim() || undefined,
  };
}

function normalizeContextReferenceList(raw: any): TeamContextReference[] {
  if (!Array.isArray(raw)) return [];
  const out = raw
    .map((item: any) => normalizeContextReference(item))
    .filter((item: TeamContextReference | null): item is TeamContextReference => !!item);
  return out.slice(-200);
}

function normalizeTeamRoomActorType(raw: any): TeamRoomActorType {
  const value = String(raw || '').trim().toLowerCase();
  if (value === 'manager' || value === 'member' || value === 'user' || value === 'system' || value === 'main_agent') {
    return value as TeamRoomActorType;
  }
  if (value === 'subagent') return 'member';
  if (value === 'coordinator') return 'manager';
  return 'system';
}

function normalizeTeamRoomMessageCategory(raw: any): TeamRoomMessageCategory {
  const value = String(raw || '').trim().toLowerCase();
  if (
    value === 'chat'
    || value === 'feedback'
    || value === 'blocker'
    || value === 'plan'
    || value === 'result'
    || value === 'status'
    || value === 'goal_update'
    || value === 'artifact'
    || value === 'dispatch'
    || value === 'system'
  ) {
    return value as TeamRoomMessageCategory;
  }
  return 'chat';
}

function normalizeTeamMemberPresenceState(raw: any): TeamMemberPresenceState {
  const value = String(raw || '').trim().toLowerCase();
  if (
    value === 'idle'
    || value === 'planning'
    || value === 'ready'
    || value === 'waiting_for_context'
    || value === 'running'
    || value === 'blocked'
    || value === 'reviewing'
  ) {
    return value as TeamMemberPresenceState;
  }
  if (value === 'executing') return 'running';
  if (value === 'done' || value === 'complete' || value === 'completed') return 'ready';
  return 'idle';
}

function normalizeTeamPlanPriority(raw: any): TeamPlanPriority {
  const value = String(raw || '').trim().toLowerCase();
  if (value === 'high' || value === 'medium' || value === 'low') return value as TeamPlanPriority;
  return 'medium';
}

function normalizeTeamPlanStatus(raw: any): TeamPlanStatus {
  const value = String(raw || '').trim().toLowerCase();
  if (value === 'pending' || value === 'active' || value === 'completed' || value === 'blocked' || value === 'dropped') {
    return value as TeamPlanStatus;
  }
  if (value === 'complete') return 'completed';
  return 'pending';
}

function normalizeTeamDispatchStatus(raw: any): TeamDispatchStatus {
  const value = String(raw || '').trim().toLowerCase();
  if (value === 'queued' || value === 'running' || value === 'completed' || value === 'failed' || value === 'capacity_limited') {
    return value as TeamDispatchStatus;
  }
  if (value === 'complete') return 'completed';
  return 'queued';
}

function inferRoomActorFromChatMessage(message: TeamChatMessage): TeamRoomActorType {
  if (message.from === 'manager') return 'manager';
  if (message.from === 'subagent') return 'member';
  if (message.fromName === 'Main Agent') return 'main_agent';
  return 'user';
}

function mapChatTargetToRoomTarget(message: TeamChatMessage): string | undefined {
  const targetType = String(message.metadata?.targetType || '').trim().toLowerCase();
  if (targetType === 'team' || targetType === 'room') return 'all';
  if (targetType === 'manager') return 'manager';
  if (targetType === 'member') return String(message.metadata?.targetId || '').trim() || undefined;
  if (targetType === 'user') return 'user';
  return undefined;
}

function mapRoomTargetToChatMetadata(target: string | undefined): {
  targetType?: NonNullable<TeamChatMessage['metadata']>['targetType'];
  targetId?: string;
} {
  const value = String(target || '').trim();
  if (!value) return {};
  if (value === 'all') return { targetType: 'team' };
  if (value === 'manager') return { targetType: 'manager', targetId: 'manager' };
  if (value === 'user') return { targetType: 'user', targetId: 'user' };
  return { targetType: 'member', targetId: value };
}

function mapChatMessageToRoomMessage(message: TeamChatMessage): TeamRoomMessage {
  const actorType = inferRoomActorFromChatMessage(message);
  return {
    id: String(message.id || `room_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`),
    timestamp: Number(message.timestamp) || Date.now(),
    actorType,
    actorName: String(message.fromName || (actorType === 'manager' ? 'Manager' : actorType === 'main_agent' ? 'Main Agent' : 'User')).trim(),
    actorId: String(message.fromAgentId || message.metadata?.agentId || '').trim() || undefined,
    content: String(message.content || '').trim(),
    category: normalizeTeamRoomMessageCategory(message.metadata?.messageType || 'chat'),
    target: mapChatTargetToRoomTarget(message),
    threadId: String(message.threadId || '').trim() || undefined,
    metadata: message.metadata ? {
      source: String(message.metadata.source || '').trim() || undefined,
      runId: String(message.metadata.runId || '').trim() || undefined,
      agentId: String(message.metadata.agentId || message.fromAgentId || '').trim() || undefined,
      runSuccess: typeof message.metadata.runSuccess === 'boolean' ? message.metadata.runSuccess : undefined,
      stepCount: Number.isFinite(Number(message.metadata.stepCount)) ? Number(message.metadata.stepCount) : undefined,
      durationMs: Number.isFinite(Number(message.metadata.durationMs)) ? Number(message.metadata.durationMs) : undefined,
      commentaryContext: String(message.metadata.commentaryContext || '').trim().slice(0, 6_000) || undefined,
      visibleReasoningSummary: String(message.metadata.visibleReasoningSummary || '').trim().slice(0, 2_400) || undefined,
      processEntries: Array.isArray(message.metadata.processEntries) ? message.metadata.processEntries.slice(-320) : undefined,
      liveTraceEntries: Array.isArray(message.metadata.liveTraceEntries) ? message.metadata.liveTraceEntries.slice(-320) : undefined,
    } : undefined,
  };
}

function mapRoomMessageToChatMessage(message: TeamRoomMessage): TeamChatMessage {
  const from = message.actorType === 'manager'
    ? 'manager'
    : message.actorType === 'member'
      ? 'subagent'
      : 'user';
  const fromName = String(message.actorName || (
    message.actorType === 'manager'
      ? 'Manager'
      : message.actorType === 'main_agent'
        ? 'Main Agent'
        : message.actorType === 'member'
          ? message.actorId || 'Subagent'
          : 'User'
  )).trim();
  return {
    id: message.id,
    timestamp: message.timestamp,
    from,
    fromName,
    fromAgentId: message.actorType === 'member'
      ? (String(message.actorId || '').trim() || undefined)
      : undefined,
    content: String(message.content || '').trim(),
    threadId: String(message.threadId || '').trim() || undefined,
    metadata: {
      ...(message.metadata ? {
        source: String(message.metadata.source || '').trim() || undefined,
        messageType: normalizeTeamRoomMessageCategory(message.category || 'chat'),
        runId: String(message.metadata.runId || '').trim() || undefined,
        agentId: String(message.metadata.agentId || message.actorId || '').trim() || undefined,
        runSuccess: typeof message.metadata.runSuccess === 'boolean' ? message.metadata.runSuccess : undefined,
        stepCount: Number.isFinite(Number(message.metadata.stepCount)) ? Number(message.metadata.stepCount) : undefined,
        durationMs: Number.isFinite(Number(message.metadata.durationMs)) ? Number(message.metadata.durationMs) : undefined,
        commentaryContext: String(message.metadata.commentaryContext || '').trim().slice(0, 6_000) || undefined,
        visibleReasoningSummary: String(message.metadata.visibleReasoningSummary || '').trim().slice(0, 2_400) || undefined,
        processEntries: Array.isArray(message.metadata.processEntries) ? message.metadata.processEntries.slice(-320) : undefined,
        liveTraceEntries: Array.isArray(message.metadata.liveTraceEntries) ? message.metadata.liveTraceEntries.slice(-320) : undefined,
      } : {}),
      ...mapRoomTargetToChatMetadata(message.target),
    },
  };
}

function normalizeTeamRoomMessage(raw: any): TeamRoomMessage | null {
  if (!raw || typeof raw !== 'object') return null;
  const content = String(raw.content || '').trim().slice(0, 8000);
  if (!content) return null;
  return {
    id: String(raw.id || `room_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`),
    timestamp: Number(raw.timestamp) || Date.now(),
    actorType: normalizeTeamRoomActorType(raw.actorType || raw.from),
    actorName: String(raw.actorName || raw.fromName || raw.actorId || 'System').trim().slice(0, 120),
    actorId: String(raw.actorId || raw.fromAgentId || raw.metadata?.agentId || '').trim() || undefined,
    content,
    category: normalizeTeamRoomMessageCategory(raw.category || raw.type),
    target: String(raw.target || raw.to || '').trim() || undefined,
    threadId: String(raw.threadId || '').trim() || undefined,
    metadata: raw.metadata && typeof raw.metadata === 'object' ? {
      runId: String(raw.metadata.runId || '').trim() || undefined,
      agentId: String(raw.metadata.agentId || '').trim() || undefined,
      dispatchId: String(raw.metadata.dispatchId || '').trim() || undefined,
      runSuccess: typeof raw.metadata.runSuccess === 'boolean' ? raw.metadata.runSuccess : undefined,
      source: String(raw.metadata.source || '').trim() || undefined,
      stepCount: Number.isFinite(Number(raw.metadata.stepCount)) ? Number(raw.metadata.stepCount) : undefined,
      durationMs: Number.isFinite(Number(raw.metadata.durationMs)) ? Number(raw.metadata.durationMs) : undefined,
      commentaryContext: String(raw.metadata.commentaryContext || '').trim().slice(0, 6_000) || undefined,
      visibleReasoningSummary: String(raw.metadata.visibleReasoningSummary || '').trim().slice(0, 2_400) || undefined,
      processEntries: Array.isArray(raw.metadata.processEntries) ? raw.metadata.processEntries.slice(-320) : undefined,
      liveTraceEntries: Array.isArray(raw.metadata.liveTraceEntries) ? raw.metadata.liveTraceEntries.slice(-320) : undefined,
    } : undefined,
  };
}

function normalizeTeamMemberStateRecord(raw: any, agentId: string): TeamMemberState {
  return {
    agentId,
    status: normalizeTeamMemberPresenceState(raw?.status || raw?.phase),
    currentTask: String(raw?.currentTask || raw?.current_task || '').trim().slice(0, 500) || undefined,
    blockedReason: String(raw?.blockedReason || raw?.blocked_reason || '').trim().slice(0, 500) || undefined,
    lastResult: String(raw?.lastResult || raw?.roundResult || raw?.result || '').trim().slice(0, 1000) || undefined,
    lastUpdateAt: Number(raw?.lastUpdateAt || raw?.updatedAt) || Date.now(),
    lastRoomEventSeenAt: Number(raw?.lastRoomEventSeenAt) || undefined,
  };
}

function normalizeTeamPlanItem(raw: any): TeamPlanItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const description = String(raw.description || raw.title || '').trim().slice(0, 500);
  if (!description) return null;
  const createdAt = Number(raw.createdAt) || Date.now();
  return {
    id: String(raw.id || `plan_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`),
    description,
    priority: normalizeTeamPlanPriority(raw.priority),
    status: normalizeTeamPlanStatus(raw.status),
    ownerAgentId: String(raw.ownerAgentId || raw.owner_agent_id || '').trim() || undefined,
    reason: String(raw.reason || '').trim().slice(0, 500) || undefined,
    createdBy: String(raw.createdBy || '').trim() || undefined,
    createdAt,
    updatedAt: Number(raw.updatedAt) || createdAt,
  };
}

function normalizeTeamDispatchRecord(raw: any): TeamDispatchRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const agentId = String(raw.agentId || '').trim();
  const taskSummary = String(raw.taskSummary || raw.task || '').trim().slice(0, 1000);
  if (!agentId || !taskSummary) return null;
  return {
    id: String(raw.id || `dispatch_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`),
    agentId,
    agentName: String(raw.agentName || agentId).trim().slice(0, 120),
    taskSummary,
    status: normalizeTeamDispatchStatus(raw.status),
    requestedBy: String(raw.requestedBy || '').trim() || undefined,
    taskId: String(raw.taskId || '').trim() || undefined,
    admissionCode: String(raw.admissionCode || raw.admission_code || '').trim() || undefined,
    createdAt: Number(raw.createdAt) || Date.now(),
    startedAt: Number(raw.startedAt) || undefined,
    finishedAt: Number(raw.finishedAt) || undefined,
    resultPreview: String(raw.resultPreview || '').trim().slice(0, 1500) || undefined,
  };
}

function normalizeTeamSharedArtifact(raw: any): TeamSharedArtifact | null {
  if (!raw || typeof raw !== 'object') return null;
  const name = String(raw.name || '').trim().slice(0, 200);
  if (!name) return null;
  return {
    id: String(raw.id || `artifact_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`),
    name,
    type: String(raw.type || 'data').trim().slice(0, 80),
    description: String(raw.description || '').trim().slice(0, 500) || undefined,
    content: String(raw.content || '').trim().slice(0, 4000) || undefined,
    path: String(raw.path || '').trim().slice(0, 500) || undefined,
    createdBy: String(raw.createdBy || 'system').trim().slice(0, 120),
    createdAt: Number(raw.createdAt) || Date.now(),
  };
}

function normalizeTeamBlocker(raw: any): TeamRoomBlocker | null {
  if (!raw || typeof raw !== 'object') return null;
  const content = String(raw.content || raw.message || '').trim().slice(0, 1000);
  if (!content) return null;
  return {
    id: String(raw.id || `blocker_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`),
    content,
    fromAgentId: String(raw.fromAgentId || '').trim() || undefined,
    createdAt: Number(raw.createdAt) || Date.now(),
    resolvedAt: Number(raw.resolvedAt) || undefined,
  };
}

function normalizeManagerInboxEntry(raw: any): TeamManagerInboxEntry | null {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const text = String(raw).trim().slice(0, 1500);
    if (!text) return null;
    const match = text.match(/^\[From ([^\]]+)\]:\s*(.*)$/);
    const fromAgentId = match?.[1]?.trim();
    const content = String(match?.[2] || text).trim().slice(0, 1500);
    return {
      id: `inbox_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
      fromAgentId: fromAgentId || undefined,
      fromName: fromAgentId || 'Subagent',
      content,
      createdAt: Date.now(),
    };
  }
  if (typeof raw !== 'object') return null;
  const content = String(raw.content || raw.message || '').trim().slice(0, 1500);
  if (!content) return null;
  const fromAgentId = String(raw.fromAgentId || '').trim() || undefined;
  return {
    id: String(raw.id || `inbox_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`),
    fromAgentId,
    fromName: String(raw.fromName || fromAgentId || 'Subagent').trim().slice(0, 120),
    content,
    createdAt: Number(raw.createdAt) || Date.now(),
    drainedAt: Number(raw.drainedAt) || undefined,
  };
}

function buildTeamDirectThreadKey(
  participantType: TeamDirectThread['participantType'],
  participantId: string,
): string {
  return `${participantType}:${String(participantId || '').trim() || participantType}`;
}

function buildTeamDirectThreadSessionId(
  teamId: string,
  participantType: TeamDirectThread['participantType'],
  participantId: string,
  threadId: string,
): string {
  const cleanTeamId = String(teamId || '').trim();
  const cleanParticipantId = String(participantId || participantType).trim();
  const cleanThreadId = String(threadId || '').trim();
  if (participantType === 'manager') {
    return `team_dm_manager_${cleanTeamId}___THREAD___${cleanThreadId}`;
  }
  return `team_dm_member_${cleanTeamId}___AGENT___${cleanParticipantId}___THREAD___${cleanThreadId}`;
}

function normalizeTeamDirectThread(
  raw: any,
  teamId: string,
  key: string,
): TeamDirectThread | null {
  if (!raw || typeof raw !== 'object') return null;
  const participantType = String(raw.participantType || '').trim().toLowerCase();
  const normalizedType = participantType === 'manager' ? 'manager' : participantType === 'member' ? 'member' : '';
  if (!normalizedType) return null;
  const participantId = String(raw.participantId || '').trim() || (normalizedType === 'manager' ? 'manager' : '');
  if (!participantId) return null;
  const createdAt = Number(raw.createdAt) || Date.now();
  const threadId = String(raw.id || `thread_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`).trim();
  const pendingUserMessages = Array.isArray(raw.pendingUserMessages)
    ? raw.pendingUserMessages
        .map((entry: any) => {
          const content = String(entry?.content || entry?.message || '').trim().slice(0, 4000);
          if (!content) return null;
          const normalized: TeamDirectThreadPendingMessage = {
            id: String(entry?.id || `thread_msg_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`),
            content,
            createdAt: Number(entry?.createdAt) || Date.now(),
            chatMessageId: String(entry?.chatMessageId || '').trim() || undefined,
          };
          return normalized;
        })
        .filter((entry: TeamDirectThreadPendingMessage | null): entry is TeamDirectThreadPendingMessage => !!entry)
        .slice(-20)
    : [];
  return {
    id: threadId,
    participantType: normalizedType as TeamDirectThread['participantType'],
    participantId,
    participantLabel: String(raw.participantLabel || participantId).trim().slice(0, 120) || participantId,
    sessionId: String(raw.sessionId || buildTeamDirectThreadSessionId(teamId, normalizedType as TeamDirectThread['participantType'], participantId, threadId)).trim(),
    createdAt,
    lastMessageAt: Number(raw.lastMessageAt) || createdAt,
    lastParticipantReplyAt: Number(raw.lastParticipantReplyAt) || undefined,
    leaseExpiresAt: Number(raw.leaseExpiresAt) || (createdAt + TEAM_DIRECT_THREAD_LEASE_MS),
    pendingUserMessages,
  };
}

function buildLegacyRoomMessages(team: any): TeamRoomMessage[] {
  const chat = Array.isArray(team?.teamChat) ? team.teamChat : [];
  return chat
    .map((message: any) => mapChatMessageToRoomMessage(message as TeamChatMessage))
    .slice(-500);
}

function buildLegacyManagerInbox(team: any): TeamManagerInboxEntry[] {
  const inbox = Array.isArray(team?.pendingManagerMessages) ? team.pendingManagerMessages : [];
  return inbox
    .map((entry: any) => normalizeManagerInboxEntry(entry))
    .filter((entry: TeamManagerInboxEntry | null): entry is TeamManagerInboxEntry => !!entry)
    .slice(-100);
}

function normalizeTeamRoomState(team: any): { state: TeamRoomState; changed: boolean } {
  const raw = team?.roomState && typeof team.roomState === 'object' ? team.roomState : null;
  let changed = !raw;

  const purpose = String(raw?.purpose || team?.purpose || team?.mission || team?.teamContext || team?.description || '').trim().slice(0, 2000);
  const runGoal = String(raw?.runGoal || team?.currentTask || team?.currentFocus || '').trim().slice(0, 2000);

  const rawMessages = Array.isArray(raw?.roomMessages) ? raw.roomMessages : buildLegacyRoomMessages(team);
  if (!Array.isArray(raw?.roomMessages)) changed = true;
  const roomMessages = rawMessages
    .map((message: any) => normalizeTeamRoomMessage(message))
    .filter((message: TeamRoomMessage | null): message is TeamRoomMessage => !!message)
    .slice(-500);

  const rawPlan = Array.isArray(raw?.plan)
    ? raw.plan
    : Array.isArray(team?.milestones)
      ? team.milestones.map((milestone: any) => ({
          id: milestone.id,
          description: milestone.description,
          status: milestone.status === 'complete' ? 'completed' : milestone.status,
          priority: 'medium',
          ownerAgentId: Array.isArray(milestone.relevantAgentIds) ? milestone.relevantAgentIds[0] : undefined,
          createdAt: milestone.createdAt,
          updatedAt: milestone.completedAt || milestone.createdAt,
        }))
      : [];
  if (!Array.isArray(raw?.plan)) changed = true;
  const plan = rawPlan
    .map((item: any) => normalizeTeamPlanItem(item))
    .filter((item: TeamPlanItem | null): item is TeamPlanItem => !!item)
    .slice(-100);

  const existingMemberStates = raw?.memberStates && typeof raw.memberStates === 'object' ? raw.memberStates : {};
  if (!raw?.memberStates || typeof raw.memberStates !== 'object') changed = true;
  const memberStates: Record<string, TeamMemberState> = {};
  const currentAgentIds = Array.isArray(team?.subagentIds) ? team.subagentIds : [];
  for (const [agentId, entry] of Object.entries(existingMemberStates)) {
    memberStates[agentId] = normalizeTeamMemberStateRecord(entry, agentId);
  }
  for (const agentId of currentAgentIds) {
    if (!memberStates[agentId]) {
      memberStates[agentId] = normalizeTeamMemberStateRecord({}, agentId);
      changed = true;
    }
  }

  const rawDispatches = Array.isArray(raw?.dispatches) ? raw.dispatches : [];
  if (!Array.isArray(raw?.dispatches)) changed = true;
  const dispatches = rawDispatches
    .map((entry: any) => normalizeTeamDispatchRecord(entry))
    .filter((entry: TeamDispatchRecord | null): entry is TeamDispatchRecord => !!entry)
    .slice(-200);

  const rawArtifacts = Array.isArray(raw?.sharedArtifacts) ? raw.sharedArtifacts : [];
  if (!Array.isArray(raw?.sharedArtifacts)) changed = true;
  const sharedArtifacts = rawArtifacts
    .map((entry: any) => normalizeTeamSharedArtifact(entry))
    .filter((entry: TeamSharedArtifact | null): entry is TeamSharedArtifact => !!entry)
    .slice(-100);

  const rawBlockers = Array.isArray(raw?.blockers) ? raw.blockers : [];
  if (!Array.isArray(raw?.blockers)) changed = true;
  const blockers = rawBlockers
    .map((entry: any) => normalizeTeamBlocker(entry))
    .filter((entry: TeamRoomBlocker | null): entry is TeamRoomBlocker => !!entry)
    .slice(-100);

  const rawInbox = Array.isArray(raw?.managerInbox) ? raw.managerInbox : buildLegacyManagerInbox(team);
  if (!Array.isArray(raw?.managerInbox)) changed = true;
  const managerInbox = rawInbox
    .map((entry: any) => normalizeManagerInboxEntry(entry))
    .filter((entry: TeamManagerInboxEntry | null): entry is TeamManagerInboxEntry => !!entry)
    .slice(-100);

  const rawDirectThreads = raw?.directThreads && typeof raw.directThreads === 'object' ? raw.directThreads : {};
  if (!raw?.directThreads || typeof raw.directThreads !== 'object') changed = true;
  const directThreads: Record<string, TeamDirectThread> = {};
  for (const [key, entry] of Object.entries(rawDirectThreads)) {
    const normalized = normalizeTeamDirectThread(entry, String(team?.id || '').trim(), key);
    if (!normalized) {
      changed = true;
      continue;
    }
    directThreads[key] = normalized;
  }

  return {
    state: {
      purpose,
      runGoal,
      plan,
      roomMessages,
      memberStates,
      dispatches,
      sharedArtifacts,
      blockers,
      managerInbox,
      directThreads,
    },
    changed,
  };
}

function syncLegacyTeamFields(team: ManagedTeam): void {
  if (!Array.isArray(team.allowedWorkPaths)) {
    team.allowedWorkPaths = [];
  }
  const roomState = team.roomState;
  if (!roomState) return;
  const purpose = String(roomState.purpose || team.purpose || team.mission || team.teamContext || team.description || '').trim().slice(0, 2000);
  const runGoal = String(roomState.runGoal || team.currentTask || team.currentFocus || '').trim().slice(0, 2000);
  roomState.purpose = purpose;
  roomState.runGoal = runGoal;
  team.purpose = purpose || undefined;
  team.mission = purpose;
  if (!String(team.teamContext || '').trim()) {
    team.teamContext = purpose;
  }
  team.currentFocus = runGoal;
}

function ensureTeamRoomState(team: ManagedTeam): TeamRoomState {
  const normalized = normalizeTeamRoomState(team);
  team.roomState = normalized.state;
  syncLegacyTeamFields(team);
  return team.roomState;
}

export function normalizeTeamChangeType(rawType: any, diffField?: any): TeamChange['type'] | null {
  const raw = String(rawType || '').trim().toLowerCase();
  if (raw) {
    if (TEAM_CHANGE_TYPE_SET.has(raw as TeamChange['type'])) return raw as TeamChange['type'];
    if (TEAM_CHANGE_TYPE_ALIASES[raw]) return TEAM_CHANGE_TYPE_ALIASES[raw];
  }

  const field = String(diffField || '').trim().toLowerCase();
  if (!field) return null;
  if (/(instruction|prompt|system_prompt|system_instructions|heartbeat)/.test(field)) return 'modify_prompt';
  if (/(schedule|cron|runat|run_at)/.test(field)) return 'modify_schedule';
  if (/(max[_\s-]*steps?)/.test(field)) return 'modify_max_steps';
  if (/(team_?goal|teamgoal|team_?context|teamcontext|goal)/.test(field)) return 'modify_goal';
  if (/context/.test(field)) return 'modify_context';
  return null;
}

function normalizeTeamChangeRecord(raw: any): TeamChange | null {
  if (!raw || typeof raw !== 'object') return null;
  const type = normalizeTeamChangeType(raw.type, raw?.diff?.field);
  if (!type) return null;
  return {
    id: String(raw.id || `chg_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`),
    proposedAt: Number(raw.proposedAt) || Date.now(),
    appliedAt: Number(raw.appliedAt) || undefined,
    rejectedAt: Number(raw.rejectedAt) || undefined,
    status: normalizeStatus(raw.status),
    type,
    targetSubagentId: String(raw.targetSubagentId || '').trim() || undefined,
    description: String(raw.description || '').trim() || `Change: ${type}`,
    riskLevel: normalizeRiskLevel(raw.riskLevel),
    diff: normalizeDiff(type, raw.diff),
  };
}

// ─── Storage ───────────────────────────────────────────────────────────────────

function getStorePath(): string {
  const base = getConfig().getConfigDir();
  fs.mkdirSync(base, { recursive: true });
  return path.join(base, 'managed-teams.json');
}

let _cache: ManagedTeamStore | null = null;
let _cacheTimestamp: number = 0;
let _cacheFileMtimeMs = 0;
let _cacheFileSize = -1;
const _cacheTTL = 5 * 60 * 1000;

export function loadManagedTeamStore(): ManagedTeamStore {
  const now = Date.now();
  const p = getStorePath();
  let fileMtimeMs = 0;
  let fileSize = -1;
  try { const st = fs.statSync(p); fileMtimeMs = st.mtimeMs; fileSize = st.size; } catch { /* missing store */ }
  // The file's mtime+size is authoritative: a store written by another
  // process/gateway instance always forces a re-parse, and an unchanged file
  // never does (invalidateCache is a no-op). TTL just bounds
  // how long an unchanged parse is reused.
  if (_cache && (now - _cacheTimestamp) < _cacheTTL && fileMtimeMs === _cacheFileMtimeMs && fileSize === _cacheFileSize) {
    return _cache;
  }
  if (!fs.existsSync(p)) {
    _cache = { teams: [], version: 1, updatedAt: Date.now() };
    _cacheTimestamp = now;
    _cacheFileMtimeMs = 0; _cacheFileSize = -1;
    return _cache;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf-8')) as any;
    const teams = Array.isArray(parsed?.teams) ? parsed.teams : [];
    let mutated = false;
    const normalizedTeams = teams.map((team: any) => {
      const pendingRaw = Array.isArray(team?.pendingChanges) ? team.pendingChanges : [];
      const historyRaw = Array.isArray(team?.changeHistory) ? team.changeHistory : [];
      const refsRaw = Array.isArray(team?.contextReferences) ? team.contextReferences : [];
      const pendingNormalized = pendingRaw
        .map((change: any) => normalizeTeamChangeRecord(change))
        .filter((change: TeamChange | null): change is TeamChange => !!change);
      const historyNormalized = historyRaw
        .map((change: any) => normalizeTeamChangeRecord(change))
        .filter((change: TeamChange | null): change is TeamChange => !!change);
      let refsNormalized = normalizeContextReferenceList(refsRaw);

      if (refsNormalized.length === 0 && String(team?.contextNotes || '').trim()) {
        const now = Date.now();
        refsNormalized = [{
          id: `ctx_${now.toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
          title: 'Legacy Team Context',
          content: String(team.contextNotes).trim().slice(0, 8000),
          createdAt: now,
          updatedAt: now,
          createdBy: 'migration',
          updatedBy: 'migration',
        }];
        mutated = true;
      }

      if (pendingNormalized.length !== pendingRaw.length || historyNormalized.length !== historyRaw.length || refsNormalized.length !== refsRaw.length) {
        mutated = true;
      } else {
        const pendingTypeChanged = pendingRaw.some((change: any, idx: number) => String(change?.type || '').trim() !== pendingNormalized[idx].type);
        const historyTypeChanged = historyRaw.some((change: any, idx: number) => String(change?.type || '').trim() !== historyNormalized[idx].type);
        if (pendingTypeChanged || historyTypeChanged) mutated = true;
      }

      const normalizedTeam = {
        ...team,
        managerAgentId: String(team.managerAgentId || `${team.id}_manager`),
        pendingChanges: pendingNormalized,
        changeHistory: historyNormalized,
        contextReferences: refsNormalized,
        allowedWorkPaths: Array.isArray(team.allowedWorkPaths) ? team.allowedWorkPaths.map(String).filter(Boolean) : [],
        workDir: typeof team.workDir === 'string' && team.workDir.trim() ? team.workDir.trim() : undefined,
        // Ensure runHistory is always an array (backwards-compat with older JSON)
        runHistory: Array.isArray(team.runHistory) ? team.runHistory : [],
      } as ManagedTeam;
      if (!team.managerAgentId) mutated = true;
      const roomNormalized = normalizeTeamRoomState(normalizedTeam);
      normalizedTeam.roomState = roomNormalized.state;
      syncLegacyTeamFields(normalizedTeam);
      if (roomNormalized.changed) mutated = true;
      return normalizedTeam;
    });

    _cache = {
      teams: normalizedTeams,
      version: Number(parsed?.version) || 1,
      updatedAt: Number(parsed?.updatedAt) || Date.now(),
    };
    _cacheTimestamp = now;
    _cacheFileMtimeMs = fileMtimeMs; _cacheFileSize = fileSize;
    if (mutated) saveManagedTeamStore(_cache);
    return _cache;
  } catch {
    _cache = { teams: [], version: 1, updatedAt: Date.now() };
    _cacheTimestamp = now;
    _cacheFileMtimeMs = fileMtimeMs; _cacheFileSize = fileSize;
    return _cache;
  }
}

// Per-message tool traces (processEntries/liveTraceEntries) were persisted for
// every team chat/room message and run, up to 320 entries each, so the store
// grew to 36-48MB and every team event rewrote it synchronously (2026-10-07: a
// 9s event-loop stall forced a recovery handoff). Keep full traces only on the
// most recent messages/runs, and cap entry count and entry size there.
const TRACE_FULL_RECENT_MESSAGES = 12;
const TRACE_FULL_RECENT_RUNS = 6;
const TRACE_MAX_ENTRIES_RECENT = 80;
const TRACE_MAX_ENTRY_CHARS = 1_500;
const TRACE_KEYS = ['processEntries', 'liveTraceEntries'] as const;

function clampTraceEntry(entry: any): any {
  if (!entry || typeof entry !== 'object') return entry;
  let json: string;
  try { json = JSON.stringify(entry); } catch { return undefined; }
  if (json.length <= TRACE_MAX_ENTRY_CHARS) return entry;
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(entry)) {
    if (typeof v === 'string') out[k] = v.length > 400 ? `${v.slice(0, 400)}...` : v;
    else if (typeof v === 'number' || typeof v === 'boolean' || v == null) out[k] = v;
    else {
      let sv = '';
      try { sv = JSON.stringify(v); } catch { sv = ''; }
      out[k] = sv.length > 400 ? `${sv.slice(0, 400)}...` : v;
    }
  }
  return out;
}

function compactTraceHolder(holder: any, keepFull: boolean): void {
  if (!holder || typeof holder !== 'object') return;
  for (const key of TRACE_KEYS) {
    const arr = holder[key];
    if (!Array.isArray(arr)) continue;
    if (!keepFull) { delete holder[key]; continue; }
    holder[key] = arr.slice(-TRACE_MAX_ENTRIES_RECENT).map(clampTraceEntry).filter((e: any) => e !== undefined);
  }
}

export function compactManagedTeamForStorage(team: any): void {
  if (!team || typeof team !== 'object') return;
  const list = (v: any) => (Array.isArray(v) ? v : []);
  const chat = list(team.teamChat);
  chat.forEach((m: any, i: number) => compactTraceHolder(m?.metadata, i >= chat.length - TRACE_FULL_RECENT_MESSAGES));
  const room = list(team.roomState?.roomMessages);
  room.forEach((m: any, i: number) => compactTraceHolder(m?.metadata, i >= room.length - TRACE_FULL_RECENT_MESSAGES));
  const runs = list(team.runHistory);
  runs.forEach((r: any, i: number) => {
    const recent = i >= runs.length - TRACE_FULL_RECENT_RUNS;
    compactTraceHolder(r, recent);
    if (!recent && r && typeof r === 'object' && r.roomSnapshot) delete r.roomSnapshot;
  });
}

export function saveManagedTeamStore(store: ManagedTeamStore): void {
  for (const team of Array.isArray(store?.teams) ? store.teams : []) {
    try { compactManagedTeamForStorage(team); } catch { /* never block a save */ }
  }
  _cache = { ...store, updatedAt: Date.now() };
  _cacheTimestamp = Date.now();  // Refresh TTL on save
  const p = getStorePath();
  const tmp = `${p}.tmp-${process.pid}-${Date.now()}`;
  // Compact JSON: this store reaches tens of MB and is rewritten synchronously
  // on every team event; pretty-printing added size and event-loop time (a 9s
  // stall here triggered the 2026-10-07 recovery handoff).
  fs.writeFileSync(tmp, JSON.stringify(_cache), 'utf-8');
  let lastErr: any;
  for (let attempt = 0; attempt < 8; attempt++) {
    try { fs.renameSync(tmp, p); lastErr = null; break; } catch (err: any) {
      lastErr = err;
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(String(err?.code))) break;
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1)); } catch { /* best effort */ }
    }
  }
  if (lastErr) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw lastErr;
  }
  try { const st = fs.statSync(p); _cacheFileMtimeMs = st.mtimeMs; _cacheFileSize = st.size; } catch { _cacheFileMtimeMs = 0; _cacheFileSize = -1; }
}

// Mutators call this before re-reading so they see writes from another gateway
// process (warm handoff). loadManagedTeamStore already compares the store
// file's mtime+size, so keep the parsed cache and let that check decide.
// Dropping the cache here made EVERY team event (room message, dispatch
// update, auto-wake) re-read and re-parse the whole store: 41MB / ~0.4s each
// on 2026-10-07, stacking into 9-18s event-loop stalls and recovery restarts.
function invalidateCache(): void {
  // Intentionally a no-op: see comment above.
}

/**
 * Claim the one completion review for a team's current goal. Returns a key the
 * first time, null afterwards until the goal changes. Persisted so restarts and
 * post-completion wakes (watch timeouts, scheduled checks, member chatter that
 * each re-emit [GOAL_COMPLETE]) don't spawn another review task.
 */
export function claimTeamGoalCompletionReview(teamId: string): string | null {
  invalidateCache();
  const team = getManagedTeam(teamId);
  if (!team) return null;
  const key = teamGoalKey(team);
  if (team.goalCompletionReviewKey === key) return null;
  team.goalCompletionReviewKey = key;
  team.goalCompletedAt = Date.now();
  saveManagedTeam(team);
  return key;
}

function teamGoalText(team: ManagedTeam): string {
  return String(team.roomState?.runGoal || team.currentFocus || team.purpose || '').trim();
}

function teamGoalKey(team: ManagedTeam): string {
  return `${team.id}:${crypto.createHash('sha1').update(teamGoalText(team)).digest('hex').slice(0, 16)}`;
}

/** True once the current goal's completion review has run (until the goal changes). */
export function isTeamGoalCompleted(teamId: string): boolean {
  const team = getManagedTeam(teamId);
  return !!team?.goalCompletionReviewKey && team.goalCompletionReviewKey === teamGoalKey(team);
}

/**
 * True when a dispatch was created at or after the current goal's completion review.
 * Standing teams (daily sprints) keep one goal for weeks, so those dispatches are new
 * work whose results must reach the manager, not late duplicates of the reviewed run.
 * Reviews claimed before goalCompletedAt existed count as time 0.
 */
export function isDispatchAfterGoalReview(teamId: string, dispatchId?: string): boolean {
  const id = String(dispatchId || '').trim();
  if (!id) return false;
  const team = getManagedTeam(teamId);
  const dispatch = team?.roomState?.dispatches?.find((d) => d?.id === id);
  if (!dispatch) return false;
  return Number(dispatch.createdAt || 0) >= Number(team?.goalCompletedAt || 0);
}

export interface TeamGoalCompletionGate {
  ok: boolean;
  /** Members whose dispatch for this goal is still running/queued. */
  waitForMembers: string[];
  /** Steps the manager still owes before [GOAL_COMPLETE] is accepted. */
  missing: string[];
}

const GOAL_ASKS_FOR_PROPOSAL = /\bproposals?\b|write_proposal/i;

/**
 * Server-side check behind [GOAL_COMPLETE]. The manager's marker used to be taken
 * on its word: on 2026-10-08 it declared case-cli complete while the goal's
 * proposal step (Soren -> manager write_proposal) had never run.
 */
export function evaluateTeamGoalCompletionGate(
  teamId: string,
  opts: { now?: number; listTeamProposals?: (teamId: string) => Array<{ createdAt?: number }> } = {},
): TeamGoalCompletionGate {
  const team = getManagedTeam(teamId);
  if (!team) return { ok: true, waitForMembers: [], missing: [] };
  const now = opts.now ?? Date.now();
  const since = Number(team.goalSetAt || 0);
  const goal = `${teamGoalText(team)}\n${String(team.purpose || '')}`;

  const waitForMembers: string[] = [];
  for (const d of team.roomState?.dispatches || []) {
    if (d.status !== 'running' && d.status !== 'queued') continue;
    const started = Number(d.startedAt || d.createdAt || 0);
    if (started < since || now - started > ACTIVE_DISPATCH_WINDOW_MS) continue;
    const label = String(d.agentName || d.agentId);
    if (!waitForMembers.includes(label)) waitForMembers.push(label);
  }

  const missing: string[] = [];
  const loggedThisGoal = (team.completedWork || []).some((entry) => {
    const m = /^\[([^\]]+)\]/.exec(String(entry));
    const at = m ? Date.parse(m[1]) : NaN;
    return Number.isFinite(at) ? at >= since : since === 0;
  });
  if (!loggedThisGoal) {
    missing.push('Log the outcome: team_ops_wrapper(action:"manage_goal", team_id, team_action:"log_completed", value:"<outcome + key file paths>").');
  }

  if (GOAL_ASKS_FOR_PROPOSAL.test(goal)) {
    let proposals: Array<{ createdAt?: number }> = [];
    try {
      proposals = opts.listTeamProposals
        ? opts.listTeamProposals(teamId)
        : (require('../proposals/proposal-store').listProposals() as any[]).filter((p) => p?.sourceTeamId === teamId);
    } catch { proposals = []; }
    if (!proposals.some((p) => Number(p?.createdAt || 0) >= since)) {
      missing.push('The goal asks for a proposal and none was submitted for it: get the proposal content from the member who owns it, then submit it yourself with write_proposal.');
    }
  }

  return { ok: waitForMembers.length === 0 && missing.length === 0, waitForMembers, missing };
}

/**
 * True when the current goal has every step done (outcome logged, any asked-for
 * proposal submitted, no member still running) but its completion review has not
 * run. Managers sometimes park on [WAITING_MAIN_AGENT] to report finished work,
 * which left the goal open forever.
 */
export function isTeamGoalReadyToClose(
  teamId: string,
  opts: { now?: number; listTeamProposals?: (teamId: string) => Array<{ createdAt?: number }> } = {},
): boolean {
  const team = getManagedTeam(teamId);
  if (!team || !Number(team.goalSetAt || 0)) return false;
  if (isTeamGoalCompleted(teamId)) return false;
  return evaluateTeamGoalCompletionGate(teamId, opts).ok;
}

const STALE_DISPATCH_NO_TASK_MS = 20 * 60 * 1000;
const STALE_DISPATCH_TASK_MISSING_MS = 2 * 60 * 60 * 1000;

/**
 * Settle dispatch records left "running"/"queued" after their task finished or
 * was lost (e.g. a gateway restart between dispatch and task creation left
 * dispatch_muy971wt_aa1d running with taskId null forever).
 */
export function reconcileStaleTeamDispatches(
  now: number = Date.now(),
  lookupTask?: (taskId: string) => { status?: string } | null,
): number {
  invalidateCache();
  const store = loadManagedTeamStore();
  let fixed = 0;
  for (const team of store.teams) {
    const dispatches = team.roomState?.dispatches;
    if (!Array.isArray(dispatches)) continue;
    let changed = false;
    for (let i = 0; i < dispatches.length; i++) {
      const d = dispatches[i];
      if (d.status !== 'running' && d.status !== 'queued') continue;
      const age = now - Number(d.startedAt || d.createdAt || now);
      let task: { status?: string } | null = null;
      if (d.taskId && lookupTask) {
        try { task = lookupTask(d.taskId); } catch { task = null; }
      }
      const taskStatus = String(task?.status || '');
      let next: TeamDispatchStatus | null = null;
      let note = '';
      if (taskStatus === 'complete') { next = 'completed'; note = 'Reconciled: task completed.'; }
      else if (taskStatus === 'failed') { next = 'failed'; note = 'Reconciled: task failed.'; }
      // team_bg_* handles live only in this process; one the lookup cannot see
      // was lost with a restart, so it settles on the short no-task clock.
      else if ((!d.taskId || (/^team_bg_/.test(d.taskId) && !task)) && age > STALE_DISPATCH_NO_TASK_MS) {
        next = 'failed';
        note = 'Orphaned: no task id was recorded (lost in a gateway restart).';
      } else if (d.taskId && lookupTask && !task && age > STALE_DISPATCH_TASK_MISSING_MS) {
        next = 'failed';
        note = 'Orphaned: task record not found.';
      }
      if (!next) continue;
      dispatches[i] = { ...d, status: next, finishedAt: now, resultPreview: d.resultPreview || note };
      changed = true;
      fixed++;
    }
    if (changed) team.updatedAt = now;
  }
  if (fixed > 0) saveManagedTeamStore(store);
  return fixed;
}

// ─── Pagination Support ────────────────────────────────────────────────────────

export interface PaginatedTeamList {
  teams: ManagedTeam[];
  total: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
}

/**
 * Get paginated list of managed teams. Useful for UI that loads teams progressively.
 * @param page - Page number (0-indexed), default 0
 * @param pageSize - Items per page, default 20
 */
export function listManagedTeamsPaginated(page: number = 0, pageSize: number = 20): PaginatedTeamList {
  const store = loadManagedTeamStore();
  const total = store.teams.length;
  const start = page * pageSize;
  const end = start + pageSize;
  const paginatedTeams = store.teams.slice(start, end);
  
  return {
    teams: paginatedTeams,
    total,
    page,
    pageSize,
    hasMore: end < total,
  };
}

/**
 * Get team metadata (without full chat history or context references).
 * Useful for listing teams without loading heavy data.
 */
export function getManagedTeamMetadata(id: string): Omit<ManagedTeam, 'teamChat' | 'contextReferences'> | null {
  const team = getManagedTeam(id);
  if (!team) return null;
  
  const { teamChat, contextReferences, ...metadata } = team;
  return metadata;
}

// ─── CRUD ──────────────────────────────────────────────────────────────────────

export function listManagedTeams(): ManagedTeam[] {
  return loadManagedTeamStore().teams;
}

export function getManagedTeam(id: string): ManagedTeam | null {
  return loadManagedTeamStore().teams.find(t => t.id === id) ?? null;
}

export function saveManagedTeam(team: ManagedTeam): void {
  invalidateCache();
  const store = loadManagedTeamStore();
  const idx = store.teams.findIndex(t => t.id === team.id);
  ensureTeamRoomState(team);
  team.updatedAt = Date.now();
  if (idx === -1) {
    store.teams.push(team);
  } else {
    store.teams[idx] = team;
  }
  saveManagedTeamStore(store);
}

export function deleteManagedTeam(id: string): boolean {
  invalidateCache();
  const store = loadManagedTeamStore();
  const before = store.teams.length;
  store.teams = store.teams.filter(t => t.id !== id);
  if (store.teams.length === before) return false;
  saveManagedTeamStore(store);
  managerInboxPictures.delete(id);
  return true;
}

function safeTeamPathId(value: string): string {
  return String(value || '').trim().replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 120);
}

export function getTeamManagerIdentityPath(teamId: string): string {
  return path.join(getConfig().getWorkspacePath(), 'teams', safeTeamPathId(teamId), 'manager');
}

export interface ManagedTeamIntegrityIssue {
  code: 'MISSING_WORKSPACE' | 'MISSING_MANAGER' | 'INVALID_MANAGER_LINK' | 'MISSING_MEMBER' | 'INVALID_MEMBER_LINK' | 'ORPHAN_WORKSPACE' | 'DUPLICATE_AGENT_LABEL';
  teamId?: string;
  agentId?: string;
  path?: string;
  message: string;
}

/**
 * Move unregistered team workspaces out of the live team namespace without
 * deleting them. The quarantine is deliberately recoverable and keeps the
 * original team directory name so an operator can restore it after repairing
 * or re-registering the team.
 */
export function quarantineOrphanedTeamWorkspaces(): string[] {
  const teamsRoot = path.join(getConfig().getWorkspacePath(), 'teams');
  const quarantineRoot = path.join(teamsRoot, '.orphaned');
  const liveTeamIds = new Set(listManagedTeams().map((team) => team.id));
  const moved: string[] = [];
  try {
    if (!fs.existsSync(teamsRoot)) return moved;
    for (const entry of fs.readdirSync(teamsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === '.orphaned' || liveTeamIds.has(entry.name)) continue;
      const infoPath = path.join(teamsRoot, entry.name, 'workspace', 'team_info.md');
      if (!fs.existsSync(infoPath)) continue;
      fs.mkdirSync(quarantineRoot, { recursive: true });
      let target = path.join(quarantineRoot, entry.name);
      if (fs.existsSync(target)) target = path.join(quarantineRoot, `${entry.name}-${Date.now().toString(36)}`);
      fs.renameSync(path.join(teamsRoot, entry.name), target);
      try {
        fs.writeFileSync(
          path.join(target, 'QUARANTINE.md'),
          `This unregistered managed-team workspace was quarantined by Prometheus on ${new Date().toISOString()}.\n` +
          `Original live path: ${path.join(teamsRoot, entry.name)}\n` +
          'No files were deleted. Restore or re-register the team before moving this directory back.\n',
          'utf-8',
        );
      } catch { /* the move itself is the important recoverable action */ }
      moved.push(`${entry.name} -> ${target}`);
    }
  } catch (error: any) {
    console.warn('[TeamRegistry] Could not quarantine orphaned workspaces:', error?.message || error);
  }
  return moved;
}

/** Read-only runtime inventory used by startup diagnostics and operators. */
export function inspectManagedTeamRegistry(): ManagedTeamIntegrityIssue[] {
  const issues: ManagedTeamIntegrityIssue[] = [];
  const teams = listManagedTeams();
  const liveTeamIds = new Set(teams.map((team) => team.id));
  const labelGroups = new Map<string, string[]>();

  for (const agent of getAgents()) {
    const label = String(agent?.name || '').trim().toLowerCase();
    if (!label) continue;
    const ids = labelGroups.get(label) || [];
    ids.push(agent.id);
    labelGroups.set(label, ids);
  }
  for (const [label, ids] of labelGroups) {
    if (ids.length < 2) continue;
    issues.push({
      code: 'DUPLICATE_AGENT_LABEL',
      message: `Agent label "${label}" is shared by ${ids.join(', ')}.`,
    });
  }

  for (const team of teams) {
    const teamRoot = path.join(getConfig().getWorkspacePath(), 'teams', safeTeamPathId(team.id));
    const workspacePath = path.join(teamRoot, 'workspace');
    const managerPath = path.join(teamRoot, 'manager');
    if (!fs.existsSync(workspacePath) || !fs.existsSync(managerPath)) {
      issues.push({
        code: 'MISSING_WORKSPACE',
        teamId: team.id,
        path: teamRoot,
        message: `Registered team "${team.name}" is missing its workspace or manager artifact.`,
      });
    }
    const managerId = String(team.managerAgentId || `${team.id}_manager`).trim();
    const manager = getAgentById(managerId) as any;
    if (!manager) {
      issues.push({ code: 'MISSING_MANAGER', teamId: team.id, agentId: managerId, message: `Registered team "${team.name}" has no manager agent ${managerId}.` });
    } else if (manager.isTeamManager !== true || String(manager.teamId || '').trim() !== team.id) {
      issues.push({ code: 'INVALID_MANAGER_LINK', teamId: team.id, agentId: managerId, message: `Manager ${managerId} is not linked back to team ${team.id}.` });
    }
    for (const memberId of team.subagentIds || []) {
      const member = getAgentById(memberId) as any;
      if (!member) {
        issues.push({ code: 'MISSING_MEMBER', teamId: team.id, agentId: memberId, message: `Team "${team.name}" references missing member ${memberId}.` });
      } else if (member.teamId && String(member.teamId).trim() !== team.id) {
        issues.push({ code: 'INVALID_MEMBER_LINK', teamId: team.id, agentId: memberId, message: `Member ${memberId} points at team ${member.teamId}, not ${team.id}.` });
      }
    }
  }

  const teamsRoot = path.join(getConfig().getWorkspacePath(), 'teams');
  try {
    for (const entry of fs.readdirSync(teamsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || liveTeamIds.has(entry.name)) continue;
      const infoPath = path.join(teamsRoot, entry.name, 'workspace', 'team_info.md');
      if (!fs.existsSync(infoPath)) continue;
      issues.push({ code: 'ORPHAN_WORKSPACE', path: path.join(teamsRoot, entry.name), message: `Workspace directory ${entry.name} contains team_info.md but is not in the live team registry.` });
    }
  } catch { /* workspace may not exist yet */ }
  return issues;
}

/** Ensure a managed team has a real, named manager agent with private identity and memory. */
export function ensureManagedTeamManagerAgent(team: ManagedTeam): { agentId: string; identityPath: string } {
  const agentId = String(team.managerAgentId || `${team.id}_manager`).trim();
  const identityPath = getTeamManagerIdentityPath(team.id);
  const managerName = `${team.name} Manager`;
  const identity = buildAgentIdentity({
    id: agentId,
    explicitName: managerName,
    description: `Manager agent for the ${team.name} managed team.`,
    roleType: 'manager',
    teamRole: 'Team Manager',
    teamAssignment: String(team.manager?.systemPrompt || team.mission || team.teamContext || '').trim(),
  });
  ensureAgentPromptFile(identityPath, [
    `# ${managerName}`,
    '',
    `Distinct manager agent for the ${team.name} managed team.`,
    '',
    renderIdentityPrompt(identity),
    '',
    '## Manager Role',
    'Coordinate this team, choose useful members, verify their work, maintain shared team memory, and escalate decisions to the main Prometheus agent.',
    '',
    '## Team Mandate',
    String(team.manager?.systemPrompt || team.mission || team.teamContext || 'Manage the team mandate.').trim(),
    '',
    '## Identity Boundary',
    'You are this team’s manager agent. You are not Prom and not the main user-facing Prometheus chat.',
  ].join('\n'));

  const memoryPath = path.join(identityPath, 'MEMORY.md');
  if (!fs.existsSync(memoryPath)) {
    const legacyNotes = Array.isArray(team.managerNotes) && team.managerNotes.length
      ? ['', '## Migrated Manager Notes', ...team.managerNotes.map((note) => `- ${new Date(note.timestamp).toISOString()}: ${note.content}`)]
      : [];
    fs.mkdirSync(identityPath, { recursive: true });
    fs.writeFileSync(memoryPath, [
      `# MEMORY.md - ${managerName}`,
      '',
      'Durable personal memory for this manager agent.',
      '',
      'Keep management lessons, verification preferences, recurring coordination decisions, and manager-owned open threads here.',
      'Shared accepted team truth lives in the team record: record finished work with team_ops_wrapper(action:"manage_goal", team_action:"log_completed").',
      ...legacyNotes,
    ].join('\n'), 'utf-8');
  }

  const cm = getConfig();
  const cfg = cm.getConfig() as any;
  const agents = Array.isArray(cfg.agents) ? [...cfg.agents] : [];
  const idx = agents.findIndex((agent: any) => String(agent?.id || '') === agentId);
  const entry = {
    ...(idx >= 0 ? agents[idx] : {}),
    id: agentId,
    name: managerName,
    description: `Manager agent for the ${team.name} managed team.`,
    identity,
    roleType: 'manager',
    teamRole: 'Team Manager',
    teamAssignment: String(team.manager?.systemPrompt || team.mission || team.teamContext || '').trim(),
    teamId: team.id,
    isTeamManager: true,
    workspace: identityPath,
    executionWorkspace: path.join(getConfig().getWorkspacePath(), 'teams', safeTeamPathId(team.id), 'workspace'),
    // Single source of truth: the manager agent record. team.manager.model/reasoningEffort only
    // seed a brand-new agent and are mirrored back below. Explicit team-level changes go through
    // setManagedTeamManagerRouting(), which writes both. (Previously team.manager.model won on
    // every turn, silently reverting agent_ops model changes, and effort was never stored.)
    model: (idx >= 0 ? agents[idx]?.model : undefined) || team.manager?.model,
  } as any;
  if (entry.reasoning_effort === undefined && team.manager?.reasoningEffort) entry.reasoning_effort = team.manager.reasoningEffort;
  if (!entry.model) delete entry.model;
  const changed = idx < 0 || JSON.stringify(agents[idx]) !== JSON.stringify(entry);
  if (idx >= 0) agents[idx] = entry;
  else agents.push(entry);
  if (changed) cm.updateConfig({ agents } as any);
  if (team.manager) {
    team.manager.model = entry.model || undefined;
    team.manager.reasoningEffort = entry.reasoning_effort || undefined;
  }
  team.managerAgentId = agentId;
  return { agentId, identityPath };
}

/**
 * Explicitly set the manager's model and/or reasoning effort from a team-level surface
 * (team_manage update manager_model, PUT /api/teams/:id manager.model). Writes the manager
 * agent record (source of truth) and the team.manager mirror together. Pass '' to clear.
 */
export function setManagedTeamManagerRouting(team: ManagedTeam, patch: { model?: string; reasoningEffort?: string }): void {
  team.manager = team.manager || ({} as any);
  if (patch.model !== undefined) team.manager.model = String(patch.model).trim() || undefined;
  if (patch.reasoningEffort !== undefined) team.manager.reasoningEffort = String(patch.reasoningEffort).trim() || undefined;
  const agentId = String(team.managerAgentId || `${team.id}_manager`).trim();
  const cm = getConfig();
  const cfg = cm.getConfig() as any;
  const agents = Array.isArray(cfg.agents) ? [...cfg.agents] : [];
  const idx = agents.findIndex((agent: any) => String(agent?.id || '') === agentId);
  if (idx >= 0) {
    const next = { ...agents[idx] };
    if (patch.model !== undefined) { if (team.manager.model) next.model = team.manager.model; else delete next.model; }
    if (patch.reasoningEffort !== undefined) { if (team.manager.reasoningEffort) next.reasoning_effort = team.manager.reasoningEffort; else delete next.reasoning_effort; }
    agents[idx] = next;
    cm.updateConfig({ agents } as any);
  }
  ensureManagedTeamManagerAgent(team);
}

/**
 * Detach manager records that point at a team no longer present in the
 * authoritative registry. Keep their identity/workspace for recovery, but
 * make them non-operational so they cannot be routed as live managers.
 */
export function reconcileOrphanedManagerAgents(): string[] {
  const liveTeamIds = new Set(listManagedTeams().map((team) => team.id));
  const cm = getConfig();
  const cfg = cm.getConfig() as any;
  const agents = Array.isArray(cfg.agents) ? [...cfg.agents] : [];
  const changed: string[] = [];
  for (const agent of agents) {
    const isAlreadyDetached = agent?.roleType === 'orphaned_manager';
    if (!isAlreadyDetached && agent?.isTeamManager !== true) continue;
    const teamId = String(agent?.orphanedFromTeamId || agent?.teamId || '').trim();
    if (!teamId || liveTeamIds.has(teamId)) continue;
    const agentId = String(agent?.id || '').trim();
    const originalName = String(agent?.name || agentId || 'Manager')
      .replace(/^Orphaned\s+/i, '')
      .split(' (', 1)[0]
      .split(' · ', 1)[0]
      .trim();
    const teamLabel = teamId.replace(/^team_/i, '') || agentId.replace(/_manager$/i, '').slice(-12);
    const desiredName = `Orphaned ${originalName || 'Manager'} · ${teamLabel}`;
    const identityDisplayName = String(agent?.identity?.displayName || '').trim();
    const needsUpdate = agent?.isTeamManager !== false
      || agent?.roleType !== 'orphaned_manager'
      || agent?.teamRole !== 'Orphaned manager (unassigned)'
      || String(agent?.orphanedFromTeamId || '').trim() !== teamId
      || String(agent?.name || '').trim() !== desiredName
      || identityDisplayName !== desiredName
      || (agent?.teamId !== undefined && agent?.teamId !== null)
      || (agent?.teamName !== undefined && agent?.teamName !== null);
    if (!needsUpdate) continue;
    agent.orphanedFromTeamId = teamId;
    agent.isTeamManager = false;
    agent.roleType = 'orphaned_manager';
    agent.teamRole = 'Orphaned manager (unassigned)';
    agent.teamId = undefined;
    agent.teamName = undefined;
    agent.name = desiredName;
    if (agent.identity && typeof agent.identity === 'object') {
      agent.identity = { ...agent.identity, displayName: agent.name };
    }
    changed.push(`${agentId}: detached from missing team ${teamId}`);
  }
  if (changed.length > 0) cm.updateConfig({ agents } as any);
  return changed;
}

export function createManagedTeam(input: {
  name: string;
  description: string;
  emoji?: string;
  subagentIds: string[];
  teamContext: string;
  purpose?: string;        // v2: static "why this team exists" — stored as both purpose and mission
  managerSystemPrompt: string;
  managerModel?: string;
  reviewTrigger?: ManagedTeam['manager']['reviewTrigger'];
  originatingSessionId?: string;
  allowedWorkPaths?: string[];
  workDir?: string;
}): ManagedTeam {
  const now = Date.now();
  const teamId = `team_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const purposeOrContext = input.purpose || input.teamContext || input.description || '';
  const team: ManagedTeam = {
    id: teamId,
    name: input.name,
    description: input.description,
    emoji: input.emoji || '🏠',
    manager: {
      systemPrompt: input.managerSystemPrompt,
      model: input.managerModel,
      reviewTrigger: input.reviewTrigger || 'after_each_run',
      autoApplyLowRisk: true,
      lastReviewAt: undefined,
      paused: false,
    },
    managerAgentId: `${teamId}_manager`,
    subagentIds: input.subagentIds,
    allowedWorkPaths: Array.isArray(input.allowedWorkPaths) ? input.allowedWorkPaths.map(String).filter(Boolean) : [],
    ...(input.workDir && String(input.workDir).trim() ? { workDir: String(input.workDir).trim() } : {}),
    teamContext: input.teamContext,
    teamMode: 'autonomous',
    purpose: purposeOrContext,
    mission: purposeOrContext,
    currentFocus: '',
    currentTask: undefined,
    completedWork: [],
    milestones: [],
    mainAgentThread: [],
    agentPauseStates: {},
    contextReferences: [],
    managerNotes: [],
    teamChat: [],
    roomState: {
      purpose: purposeOrContext,
      runGoal: '',
      plan: [],
      roomMessages: [],
      memberStates: Object.fromEntries(input.subagentIds.map((agentId) => [agentId, {
        agentId,
        status: 'idle' as TeamMemberPresenceState,
        lastUpdateAt: now,
      }])),
      dispatches: [],
      sharedArtifacts: [],
      blockers: [],
      managerInbox: [],
      directThreads: {},
    },
    pendingChanges: [],
    changeHistory: [],
    runHistory: [],
    totalRuns: 0,
    createdAt: now,
    updatedAt: now,
    notificationTargets: [],
    originatingSessionId: input.originatingSessionId,
  };
  syncLegacyTeamFields(team);
  ensureManagedTeamManagerAgent(team);
  // Provision the workspace before publishing the team to the authoritative
  // registry. A registered team with missing artifacts cannot execute safely.
  try {
    const { initTeamWorkspaceArtifacts } = require('../teams/team-workspace');
    initTeamWorkspaceArtifacts(team);
  } catch (error: any) {
    throw new Error(`Could not provision managed team workspace for ${team.id}: ${error?.message || error}`);
  }
  saveManagedTeam(team);

  return team;
}

// ─── Team Chat Helpers ─────────────────────────────────────────────────────────

import { wakeBusy, wakeSession } from '../session-wake';

// Only public conversation joins an active owner turn. Routine chatter must not
// start paid turns in an idle chat; decisions use the escalation path below.
function relayRoomReply(team: ManagedTeam, entry: TeamRoomMessage): void {
  const sid = team.originatingSessionId;
  if (!sid || !entry.content.trim() || (entry.actorType !== 'manager' && entry.actorType !== 'member')) return;
  if (entry.target ? entry.target !== 'all' : !entry.metadata?.runId || !!entry.threadId) return;
  if (!['chat', 'result', 'blocker', 'feedback'].includes(entry.category) || !wakeBusy(sid)) return;
  try {
    wakeSession(sid, `[Team room] ${team.name}: ${entry.actorName}`, {
      source: 'team_room', key: `${team.id}:${entry.id}`,
      context: `Team: ${team.id}. Public ${entry.actorType} message (no reply required).\n${entry.content.slice(0, 4000)}`,
    });
  } catch (err) { console.warn('[TeamRoom] Could not relay saved message:', err); }
}

export function appendTeamChat(
  teamId: string,
  message: Omit<TeamChatMessage, 'id' | 'timestamp'>,
): TeamChatMessage | null {
  invalidateCache();
  const team = getManagedTeam(teamId);
  if (!team) return null;

  const msg: TeamChatMessage = {
    ...message,
    id: `msg_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
    timestamp: Date.now(),
  };

  const roomState = ensureTeamRoomState(team);
  const entry = mapChatMessageToRoomMessage(msg);
  roomState.roomMessages = [...(roomState.roomMessages || []), entry].slice(-500);
  team.teamChat = [...(team.teamChat || []), msg].slice(-500);
  saveManagedTeam(team);
  relayRoomReply(team, entry);
  if (msg.from === 'manager' && msg.metadata?.source !== 'team_proposal_execution') {
    const content = String(msg.content || '').trim();
    if (content) {
      setImmediate(() => {
        import('../tasks/task-router.js')
          .then((mod) => mod.mirrorTeamManagerProposalResponse(teamId, content))
          .catch(() => {});
      });
    }
  }
	  return msg;
}

export function appendTeamRoomMessage(
  teamId: string,
  message: Omit<TeamRoomMessage, 'id' | 'timestamp'>,
  options?: { mirrorToChat?: boolean },
): TeamRoomMessage | null {
  invalidateCache();
  const team = getManagedTeam(teamId);
  if (!team) return null;

  const entry: TeamRoomMessage = {
    ...message,
    id: `room_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
    timestamp: Date.now(),
  };
  const roomState = ensureTeamRoomState(team);
  roomState.roomMessages = [...(roomState.roomMessages || []), entry].slice(-500);
  if (options?.mirrorToChat !== false) {
    team.teamChat = [...(team.teamChat || []), mapRoomMessageToChatMessage(entry)].slice(-500);
  }
  saveManagedTeam(team);
  if (options?.mirrorToChat !== false) relayRoomReply(team, entry);
  return entry;
}

export function getTeamDirectThread(
  teamId: string,
  participantType: TeamDirectThread['participantType'],
  participantId?: string,
): TeamDirectThread | null {
  const team = getManagedTeam(teamId);
  if (!team) return null;
  const roomState = ensureTeamRoomState(team);
  const effectiveParticipantId = String(participantId || (participantType === 'manager' ? 'manager' : '')).trim();
  if (!effectiveParticipantId) return null;
  return roomState.directThreads?.[buildTeamDirectThreadKey(participantType, effectiveParticipantId)] || null;
}

export function getTeamDirectThreadById(teamId: string, threadId: string): TeamDirectThread | null {
  const team = getManagedTeam(teamId);
  if (!team) return null;
  const roomState = ensureTeamRoomState(team);
  const match = Object.values(roomState.directThreads || {}).find((entry) => String(entry?.id || '').trim() === String(threadId || '').trim());
  return match || null;
}

export function getOrCreateTeamDirectThread(
  teamId: string,
  participantType: TeamDirectThread['participantType'],
  participantId: string,
  participantLabel: string,
): TeamDirectThread | null {
  invalidateCache();
  const team = getManagedTeam(teamId);
  if (!team) return null;
  const roomState = ensureTeamRoomState(team);
  const effectiveParticipantId = String(participantId || (participantType === 'manager' ? 'manager' : '')).trim();
  if (!effectiveParticipantId) return null;
  const key = buildTeamDirectThreadKey(participantType, effectiveParticipantId);
  const now = Date.now();
  const existing = roomState.directThreads?.[key];
  if (existing && Number(existing.leaseExpiresAt || 0) > now) {
    existing.participantLabel = String(participantLabel || existing.participantLabel || effectiveParticipantId).trim().slice(0, 120) || effectiveParticipantId;
    existing.lastMessageAt = now;
    existing.leaseExpiresAt = now + TEAM_DIRECT_THREAD_LEASE_MS;
    roomState.directThreads[key] = existing;
    saveManagedTeam(team);
    return existing;
  }
  const threadId = `thread_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
  const created: TeamDirectThread = {
    id: threadId,
    participantType,
    participantId: effectiveParticipantId,
    participantLabel: String(participantLabel || effectiveParticipantId).trim().slice(0, 120) || effectiveParticipantId,
    sessionId: buildTeamDirectThreadSessionId(teamId, participantType, effectiveParticipantId, threadId),
    createdAt: now,
    lastMessageAt: now,
    leaseExpiresAt: now + TEAM_DIRECT_THREAD_LEASE_MS,
    pendingUserMessages: [],
  };
  roomState.directThreads[key] = created;
  saveManagedTeam(team);
  return created;
}

export function enqueueTeamDirectThreadUserMessage(
  teamId: string,
  participantType: TeamDirectThread['participantType'],
  participantId: string,
  participantLabel: string,
  content: string,
  chatMessageId?: string,
): TeamDirectThread | null {
  const thread = getOrCreateTeamDirectThread(teamId, participantType, participantId, participantLabel);
  if (!thread) return null;
  invalidateCache();
  const team = getManagedTeam(teamId);
  if (!team) return null;
  const roomState = ensureTeamRoomState(team);
  const key = buildTeamDirectThreadKey(thread.participantType, thread.participantId);
  const current = roomState.directThreads[key];
  if (!current) return null;
  const text = String(content || '').trim().slice(0, 4000);
  if (!text) return current;
  current.pendingUserMessages = [
    ...(Array.isArray(current.pendingUserMessages) ? current.pendingUserMessages : []),
    {
      id: `thread_msg_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
      content: text,
      createdAt: Date.now(),
      chatMessageId: String(chatMessageId || '').trim() || undefined,
    },
  ].slice(-20);
  current.lastMessageAt = Date.now();
  current.leaseExpiresAt = current.lastMessageAt + TEAM_DIRECT_THREAD_LEASE_MS;
  roomState.directThreads[key] = current;
  saveManagedTeam(team);
  return current;
}

export function drainTeamDirectThreadUserMessages(teamId: string, threadId: string): TeamDirectThreadPendingMessage[] {
  invalidateCache();
  const team = getManagedTeam(teamId);
  if (!team) return [];
  const roomState = ensureTeamRoomState(team);
  const entry = Object.entries(roomState.directThreads || {})
    .find(([, thread]) => String(thread?.id || '').trim() === String(threadId || '').trim());
  if (!entry) return [];
  const [key, thread] = entry;
  const pending = Array.isArray(thread.pendingUserMessages) ? [...thread.pendingUserMessages] : [];
  thread.pendingUserMessages = [];
  roomState.directThreads[key] = thread;
  saveManagedTeam(team);
  return pending;
}

export function hasPendingTeamDirectThreadUserMessages(teamId: string, threadId: string): boolean {
  const thread = getTeamDirectThreadById(teamId, threadId);
  return !!thread && Array.isArray(thread.pendingUserMessages) && thread.pendingUserMessages.length > 0;
}

export function listPendingTeamDirectThreadsForParticipant(
  teamId: string,
  participantType: TeamDirectThread['participantType'],
  participantId: string,
): TeamDirectThread[] {
  const team = getManagedTeam(teamId);
  if (!team) return [];
  const roomState = ensureTeamRoomState(team);
  return Object.values(roomState.directThreads || {})
    .filter((thread) =>
      thread.participantType === participantType
      && String(thread.participantId || '').trim() === String(participantId || '').trim()
      && Array.isArray(thread.pendingUserMessages)
      && thread.pendingUserMessages.length > 0
    )
    .sort((a, b) => Number(a.lastMessageAt || 0) - Number(b.lastMessageAt || 0));
}

export function touchTeamDirectThreadParticipantReply(teamId: string, threadId: string): boolean {
  invalidateCache();
  const team = getManagedTeam(teamId);
  if (!team) return false;
  const roomState = ensureTeamRoomState(team);
  const entry = Object.entries(roomState.directThreads || {})
    .find(([, thread]) => String(thread?.id || '').trim() === String(threadId || '').trim());
  if (!entry) return false;
  const [key, thread] = entry;
  const now = Date.now();
  thread.lastParticipantReplyAt = now;
  thread.lastMessageAt = now;
  thread.leaseExpiresAt = now + TEAM_DIRECT_THREAD_LEASE_MS;
  roomState.directThreads[key] = thread;
  saveManagedTeam(team);
  return true;
}

export function getTeamRoomState(teamId: string): TeamRoomState | null {
  const team = getManagedTeam(teamId);
  if (!team) return null;
  return ensureTeamRoomState(team);
}

function cloneRoomValue<T>(value: T): T {
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return value;
  }
}

function isRoomMessageVisibleToAgent(message: TeamRoomMessage, agentId?: string): boolean {
  const target = String(message?.target || '').trim();
  if (!agentId || !target || target === 'all' || target === 'team') return true;
  const normalizedTarget = target.toLowerCase();
  return normalizedTarget === agentId.toLowerCase()
    || normalizedTarget === 'manager'
    || String(message?.actorId || '').trim().toLowerCase() === agentId.toLowerCase()
    || String(message?.metadata?.agentId || '').trim().toLowerCase() === agentId.toLowerCase();
}

export function getTeamRoomEventsSince(
  teamId: string,
  sinceAt = 0,
  options?: { agentId?: string; limit?: number },
): TeamRoomMessage[] {
  const roomState = getTeamRoomState(teamId);
  if (!roomState) return [];
  const limit = Math.max(1, Math.min(100, Number(options?.limit) || 20));
  return (roomState.roomMessages || [])
    .filter((message) => Number(message.timestamp || 0) > Number(sinceAt || 0))
    .filter((message) => isRoomMessageVisibleToAgent(message, options?.agentId))
    .slice(-limit)
    .map((message) => cloneRoomValue(message));
}

export function markTeamMemberRoomEventsSeen(teamId: string, agentId: string, seenAt = Date.now()): boolean {
  const cleanAgentId = String(agentId || '').trim();
  if (!cleanAgentId) return false;
  invalidateCache();
  const team = getManagedTeam(teamId);
  if (!team) return false;
  const roomState = ensureTeamRoomState(team);
  const current = roomState.memberStates?.[cleanAgentId];
  roomState.memberStates[cleanAgentId] = {
    ...(current || {
      agentId: cleanAgentId,
      status: 'idle' as TeamMemberPresenceState,
      lastUpdateAt: seenAt,
    }),
    agentId: cleanAgentId,
    lastRoomEventSeenAt: Math.max(Number(current?.lastRoomEventSeenAt || 0), Number(seenAt || Date.now())),
  };
  saveManagedTeam(team);
  return true;
}

export function buildTeamRunSnapshot(
  teamId: string,
  options?: { agentId?: string; sinceAt?: number; limitEvents?: number },
): TeamRunRoomSnapshot | null {
  const roomState = getTeamRoomState(teamId);
  if (!roomState) return null;
  const sinceAt = Number(options?.sinceAt || 0);
  const limitEvents = Math.max(5, Math.min(60, Number(options?.limitEvents) || 24));
  const messages = Array.isArray(roomState.roomMessages) ? roomState.roomMessages : [];
  const relatedEvents = messages
    .filter((message) => !sinceAt || Number(message.timestamp || 0) >= sinceAt)
    .filter((message) => isRoomMessageVisibleToAgent(message, options?.agentId))
    .slice(-limitEvents);
  const managerAutoWakeEvents = messages
    .filter((message) => message?.metadata?.source === 'team_manager_auto_wake')
    .slice(-12);
  const memberWakeEvents = messages
    .filter((message) => message?.metadata?.source === 'team_member_auto_wake_scheduled')
    .filter((message) => isRoomMessageVisibleToAgent(message, options?.agentId))
    .slice(-12);
  const activeDispatches = (roomState.dispatches || [])
    .filter((dispatch) => dispatch.status === 'queued' || dispatch.status === 'running')
    .slice(-20);
  const recentDispatches = (roomState.dispatches || []).slice(-20);
  const blockers = (roomState.blockers || [])
    .filter((blocker) => !blocker.resolvedAt)
    .slice(-20);

  return cloneRoomValue({
    capturedAt: Date.now(),
    memberStates: roomState.memberStates || {},
    activeDispatches,
    recentDispatches,
    managerAutoWakeEvents,
    memberWakeEvents,
    artifacts: (roomState.sharedArtifacts || []).slice(-20),
    blockers,
    plan: (roomState.plan || []).slice(-50),
    relatedEvents,
  });
}

export function appendManagerNote(
  teamId: string,
  note: Omit<ManagerNote, 'timestamp'>,
): void {
  invalidateCache();
  const team = getManagedTeam(teamId);
  if (!team) return;
  team.managerNotes = [
    ...(team.managerNotes || []),
    { ...note, timestamp: Date.now() },
  ].slice(-200); // keep last 200 notes
  saveManagedTeam(team);
}

// ─── Change Management ─────────────────────────────────────────────────────────

export function proposeTeamChange(teamId: string, change: Omit<TeamChange, 'id' | 'proposedAt' | 'status'>): TeamChange | null {
  invalidateCache();
  const team = getManagedTeam(teamId);
  if (!team) return null;
  const type = normalizeTeamChangeType((change as any).type, (change as any)?.diff?.field);
  if (!type) return null;

  const tc: TeamChange = {
    ...change,
    type,
    targetSubagentId: String((change as any)?.targetSubagentId || '').trim() || undefined,
    description: String((change as any)?.description || '').trim() || `Change: ${type}`,
    riskLevel: normalizeRiskLevel((change as any)?.riskLevel),
    diff: normalizeDiff(type, (change as any)?.diff),
    id: `chg_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
    proposedAt: Date.now(),
    status: 'pending',
  };

  team.pendingChanges = [...(team.pendingChanges || []), tc];
  saveManagedTeam(team);
  return tc;
}

export function applyTeamChange(teamId: string, changeId: string): TeamChange | null {
  invalidateCache();
  const team = getManagedTeam(teamId);
  if (!team) return null;

  const idx = team.pendingChanges.findIndex(c => c.id === changeId);
  if (idx === -1) return null;

  const change = { ...team.pendingChanges[idx], status: 'applied' as const, appliedAt: Date.now() };
  team.pendingChanges.splice(idx, 1);
  team.changeHistory = [...(team.changeHistory || []), change].slice(-100);
  saveManagedTeam(team);
  return change;
}

export function rejectTeamChange(teamId: string, changeId: string): TeamChange | null {
  invalidateCache();
  const team = getManagedTeam(teamId);
  if (!team) return null;

  const idx = team.pendingChanges.findIndex(c => c.id === changeId);
  if (idx === -1) return null;

  const change = { ...team.pendingChanges[idx], status: 'rejected' as const, rejectedAt: Date.now() };
  team.pendingChanges.splice(idx, 1);
  team.changeHistory = [...(team.changeHistory || []), change].slice(-100);
  saveManagedTeam(team);
  return change;
}

export function listTeamContextReferences(teamId: string): TeamContextReference[] {
  const team = getManagedTeam(teamId);
  if (!team) return [];
  const refs = normalizeContextReferenceList(team.contextReferences || []);
  return refs.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function addTeamContextReference(
  teamId: string,
  input: { title: string; content: string; actor?: string },
): TeamContextReference | null {
  invalidateCache();
  const team = getManagedTeam(teamId);
  if (!team) return null;
  const now = Date.now();
  const title = String(input?.title || '').trim().slice(0, 120);
  const content = String(input?.content || '').trim().slice(0, 8000);
  if (!title || !content) return null;
  const actor = String(input?.actor || '').trim() || undefined;
  const next: TeamContextReference = {
    id: `ctx_${now.toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
    title,
    content,
    createdAt: now,
    updatedAt: now,
    createdBy: actor,
    updatedBy: actor,
  };
  const refs = normalizeContextReferenceList(team.contextReferences || []);
  team.contextReferences = [...refs, next].slice(-200);
  saveManagedTeam(team);
  return next;
}

export function updateTeamContextReference(
  teamId: string,
  refId: string,
  patch: { title?: string; content?: string; actor?: string },
): TeamContextReference | null {
  invalidateCache();
  const team = getManagedTeam(teamId);
  if (!team) return null;
  const refs = normalizeContextReferenceList(team.contextReferences || []);
  const idx = refs.findIndex(r => r.id === refId);
  if (idx === -1) return null;
  const existing = refs[idx];
  const title = patch.title !== undefined ? String(patch.title || '').trim().slice(0, 120) : existing.title;
  const content = patch.content !== undefined ? String(patch.content || '').trim().slice(0, 8000) : existing.content;
  if (!title || !content) return null;
  refs[idx] = {
    ...existing,
    title,
    content,
    updatedAt: Date.now(),
    updatedBy: String(patch.actor || '').trim() || existing.updatedBy,
  };
  team.contextReferences = refs;
  saveManagedTeam(team);
  return refs[idx];
}

export function deleteTeamContextReference(teamId: string, refId: string): boolean {
  invalidateCache();
  const team = getManagedTeam(teamId);
  if (!team) return false;
  const refs = normalizeContextReferenceList(team.contextReferences || []);
  const next = refs.filter(r => r.id !== refId);
  if (next.length === refs.length) return false;
  team.contextReferences = next;
  saveManagedTeam(team);
  return true;
}

export function buildTeamContextRuntimeBlock(team: ManagedTeam): string {
  const refs = normalizeContextReferenceList(team.contextReferences || []);
  const parts: string[] = [];
  if (refs.length > 0) {
    parts.push(
      `[TEAM CONTEXT REFERENCES - TEAM ID: ${team.id}]`,
      'These references are shared context for the whole team.',
      'If you update them via tools, append or edit carefully and do not remove existing entries unless explicitly told.',
      ...refs.map((ref, idx) => {
        const updated = new Date(ref.updatedAt).toISOString();
        return `${idx + 1}. [${ref.id}] ${ref.title} (updated ${updated})\n${ref.content}`;
      }),
    );
  }
  const legacy = String(team.contextNotes || '').trim();
  if (legacy) {
    parts.push('[LEGACY TEAM CONTEXT NOTES]', legacy);
  }
  return parts.join('\n\n').trim();
}

// ─── Team Membership Helpers ───────────────────────────────────────────────────

/**
 * Returns the teamId for an agentId if it belongs to a managed team, else null.
 * Used by the schedule/tasks page to filter out team-owned agents.
 */
export function getAgentTeamId(agentId: string): string | null {
  const teams = listManagedTeams();
  for (const team of teams) {
    if (team.subagentIds.includes(agentId) || String(team.managerAgentId || '').trim() === String(agentId || '').trim()) return team.id;
  }
  return null;
}

/**
 * Returns all agentIds that are members of any managed team.
 * Used to filter the schedule page.
 */
export function getTeamMemberAgentIds(): Set<string> {
  const teams = listManagedTeams();
  const ids = new Set<string>();
  for (const team of teams) {
    for (const id of team.subagentIds) ids.add(id);
    if (team.managerAgentId) ids.add(team.managerAgentId);
  }
  return ids;
}

/**
 * Get the team that owns a given agentId.
 */
export function getTeamForAgent(agentId: string): ManagedTeam | null {
  const teams = listManagedTeams();
  return teams.find(t => t.subagentIds.includes(agentId) || String(t.managerAgentId || '').trim() === String(agentId || '').trim()) ?? null;
}

// ─── Issue 9: Run History (team-scoped, persisted) ─────────────────────────────

/**
 * Record a completed subagent run in the team's own run history.
 * This is the fix for Issue 9 — previously recordTeamRun only incremented
 * totalRuns and was never called. Now it writes a full TeamRunEntry that
 * survives restarts and enables health computation.
 */
export function recordTeamRun(
  teamId: string,
  entry: Omit<TeamRunEntry, 'id'>,
): TeamRunEntry | null {
  invalidateCache();
  const team = getManagedTeam(teamId);
  if (!team) return null;

  const saved: TeamRunEntry = {
    ...entry,
    id: `tr_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
  };

  team.runHistory = [...(team.runHistory || []), saved].slice(-MAX_TEAM_RUN_HISTORY);
  team.totalRuns = (team.totalRuns || 0) + 1;
  team.lastActivityAt = entry.finishedAt || Date.now();
  saveManagedTeam(team);
  return saved;
}

/**
 * Get the team's run history (newest last), optionally filtered by agentId.
 */
export function getTeamRunHistory(teamId: string, limit = 50, agentId?: string): TeamRunEntry[] {
  const team = getManagedTeam(teamId);
  if (!team) return [];
  let history = Array.isArray(team.runHistory) ? team.runHistory : [];
  if (agentId) history = history.filter(r => r.agentId === agentId);
  return history.slice(-limit);
}

export function addTeamNotificationTarget(
  teamId: string,
  target: { channel: 'telegram' | 'discord' | 'whatsapp'; peerId: string; source?: string },
): boolean {
  const peerId = String(target?.peerId || '').trim();
  if (!peerId) return false;
  invalidateCache();
  const team = getManagedTeam(teamId);
  if (!team) return false;
  const list = Array.isArray(team.notificationTargets) ? [...team.notificationTargets] : [];
  const exists = list.some(t => t.channel === target.channel && String(t.peerId) === peerId);
  if (!exists) {
    list.push({
      channel: target.channel,
      peerId,
      addedAt: Date.now(),
      source: target.source,
    });
    team.notificationTargets = list.slice(-50);
    saveManagedTeam(team);
  }
  return true;
}

export function getTeamNotificationTargets(
  teamId: string,
  channel?: 'telegram' | 'discord' | 'whatsapp',
): Array<{ channel: 'telegram' | 'discord' | 'whatsapp'; peerId: string; addedAt: number; source?: string }> {
  const team = getManagedTeam(teamId);
  if (!team) return [];
  const list = Array.isArray(team.notificationTargets) ? team.notificationTargets : [];
  if (!channel) return list;
  return list.filter(t => t.channel === channel);
}

// ── Agent-to-Agent Message Queues ─────────────────────────────────────────────────
// Messages persist in managed-teams.json so they survive gateway restarts.
// manager → subagent: queueAgentMessage / drainAgentMessages
// subagent → manager: queueManagerMessage / drainManagerMessages

// ─── HEARTBEAT.md one-off task helpers ───────────────────────────────────────
// One-off tasks queued by the manager are written into the agent's HEARTBEAT.md
// inside a clearly delimited block. When the scheduled cron fires and the agent
// reads HEARTBEAT.md, it sees and executes the task. After the run, the heartbeat
// runner calls pruneHeartbeatOneOffTasks() to strip the completed block so the
// task never repeats. Immediate dispatches also still inject the message via
// callerContext (drainAgentMessages), so both paths work correctly.

const ONE_OFF_SECTION_START = '## [ONE-OFF TASKS — auto-removed after run]';
const ONE_OFF_TASK_PREFIX = '<!-- one_off_task:';
const ONE_OFF_TASK_SUFFIX = ' -->';
const ONE_OFF_TASK_END = '<!-- /one_off_task -->';

/**
 * Append a one-off task block to the agent's HEARTBEAT.md.
 * The block is delimited so pruneHeartbeatOneOffTasks() can remove it cleanly.
 */
function appendOneOffTaskToHeartbeat(agentId: string, message: string): void {
  try {
    const agent = getAgentById(agentId);
    if (!agent) return;
    const workspace = ensureAgentWorkspace(agent as any);
    const heartbeatPath = path.join(workspace, 'HEARTBEAT.md');

    // Read existing content (or start fresh)
    let existing = '';
    try { existing = fs.readFileSync(heartbeatPath, 'utf-8'); } catch { existing = ''; }

    const taskId = `${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
    const timestamp = new Date().toISOString();

    // Build the one-off block
    const block = [
      '',
      ONE_OFF_SECTION_START,
      `${ONE_OFF_TASK_PREFIX}${taskId}${ONE_OFF_TASK_SUFFIX}`,
      `*Queued by manager at ${timestamp} — execute once, then this block is auto-removed.*`,
      '',
      String(message).trim(),
      '',
      ONE_OFF_TASK_END,
      '',
    ].join('\n');

    // Only add the section if it's not already present; otherwise append the block
    if (existing.includes(ONE_OFF_SECTION_START)) {
      // Insert before the last occurrence of the end tag so tasks stack cleanly
      const insertAt = existing.lastIndexOf(ONE_OFF_TASK_END);
      if (insertAt !== -1) {
        const newBlock = [
          '',
          `${ONE_OFF_TASK_PREFIX}${taskId}${ONE_OFF_TASK_SUFFIX}`,
          `*Queued by manager at ${timestamp} — execute once, then this block is auto-removed.*`,
          '',
          String(message).trim(),
          '',
          ONE_OFF_TASK_END,
        ].join('\n');
        existing = existing.slice(0, insertAt + ONE_OFF_TASK_END.length) + newBlock + existing.slice(insertAt + ONE_OFF_TASK_END.length);
        fs.writeFileSync(heartbeatPath, existing, 'utf-8');
      } else {
        fs.appendFileSync(heartbeatPath, block, 'utf-8');
      }
    } else {
      fs.appendFileSync(heartbeatPath, block, 'utf-8');
    }

    console.log(`[ManagedTeams] One-off task written to HEARTBEAT.md for agent "${agentId}" (task_id: ${taskId})`);
  } catch (err: any) {
    console.warn(`[ManagedTeams] Could not write one-off task to HEARTBEAT.md for "${agentId}": ${err?.message}`);
  }
}

/**
 * Remove all one-off task blocks from an agent's HEARTBEAT.md after a run.
 * Called by the heartbeat runner post-completion so tasks never repeat.
 * Safe to call even if no one-off blocks are present.
 */
export function pruneHeartbeatOneOffTasks(agentId: string): boolean {
  try {
    const agent = getAgentById(agentId);
    if (!agent) return false;
    const workspace = ensureAgentWorkspace(agent as any);
    const heartbeatPath = path.join(workspace, 'HEARTBEAT.md');
    if (!fs.existsSync(heartbeatPath)) return false;

    let content = fs.readFileSync(heartbeatPath, 'utf-8');
    if (!content.includes(ONE_OFF_SECTION_START)) return false; // nothing to prune

    // Strip every <!-- one_off_task:... --> ... <!-- /one_off_task --> block,
    // plus the section header line itself when no tasks remain.
    // We use a regex that matches across newlines.
    const taskBlockRe = /<!--\s*one_off_task:[^>]*-->([\s\S]*?)<!--\s*\/one_off_task\s*-->/g;
    const pruned = content.replace(taskBlockRe, '');

    // Remove the now-empty section header if no more task blocks exist
    if (!pruned.includes(ONE_OFF_TASK_PREFIX)) {
      const sectionHeaderRe = new RegExp(
        '\\n?' + ONE_OFF_SECTION_START.replace(/[[\]]/g, '\\$&') + '\\n?',
        'g',
      );
      const final = pruned.replace(sectionHeaderRe, '\n').replace(/\n{3,}/g, '\n\n').trimEnd();
      fs.writeFileSync(heartbeatPath, final + '\n', 'utf-8');
    } else {
      fs.writeFileSync(heartbeatPath, pruned.replace(/\n{3,}/g, '\n\n').trimEnd() + '\n', 'utf-8');
    }

    console.log(`[ManagedTeams] Pruned one-off tasks from HEARTBEAT.md for agent "${agentId}"`);
    return true;
  } catch (err: any) {
    console.warn(`[ManagedTeams] Could not prune HEARTBEAT.md for "${agentId}": ${err?.message}`);
    return false;
  }
}

/**
 * Queue a message from the manager (or main agent) to a specific subagent.
 *
 * Two-path delivery:
 *   1. Stored in managed-teams.json → drained at immediate dispatch time and
 *      injected into callerContext (existing behaviour, unchanged).
 *   2. Also written to the agent's HEARTBEAT.md as a one-off task block →
 *      the scheduled cron run picks it up automatically on next tick.
 *      After the heartbeat run completes, pruneHeartbeatOneOffTasks() strips
 *      the block so it never repeats.
 *
 * This means queued messages work for BOTH immediate dispatch AND scheduled runs.
 */
export function queueAgentMessage(teamId: string, agentId: string, message: string): boolean {
  invalidateCache();
  const team = getManagedTeam(teamId);
  if (!team) return false;
  if (!team.pendingMessages) team.pendingMessages = {};
  if (!team.pendingMessages[agentId]) team.pendingMessages[agentId] = [];
  team.pendingMessages[agentId].push(String(message).slice(0, 2000));
  // Cap at 10 queued messages per agent to prevent unbounded growth
  team.pendingMessages[agentId] = team.pendingMessages[agentId].slice(-10);
  saveManagedTeam(team);

  // Also write to HEARTBEAT.md so the next scheduled cron run sees it
  appendOneOffTaskToHeartbeat(agentId, String(message).slice(0, 2000));

  return true;
}

export function peekAgentMessages(teamId: string, agentId: string): string[] {
  const team = getManagedTeam(teamId);
  if (!team) return [];
  const messages = team.pendingMessages?.[agentId];
  return Array.isArray(messages) ? [...messages] : [];
}

export function hasPendingAgentMessages(teamId: string, agentId: string): boolean {
  return peekAgentMessages(teamId, agentId).length > 0;
}

/**
 * Drain all pending messages for a specific subagent.
 * Called at dispatch time — returns the messages and clears the queue.
 *
 * Also prunes any one-off task blocks from the agent's HEARTBEAT.md immediately.
 * This prevents a race where the manager queues a task, immediately dispatches it,
 * and then the next scheduled cron run finds the same task still in HEARTBEAT.md
 * and re-executes it.
 */
export function drainAgentMessages(teamId: string, agentId: string): string[] {
  invalidateCache();
  const team = getManagedTeam(teamId);
  if (!team || !team.pendingMessages?.[agentId]?.length) return [];
  const messages = [...team.pendingMessages[agentId]];
  team.pendingMessages[agentId] = [];
  saveManagedTeam(team);

  // Clear the one-off blocks from HEARTBEAT.md now that we're dispatching immediately.
  // The heartbeat runner would also do this post-run, but clearing here ensures the
  // cron tick can't pick up a task that's already being executed via direct dispatch.
  try {
    pruneHeartbeatOneOffTasks(agentId);
  } catch { /* non-fatal */ }

  return messages;
}

type ManagerPicture = { base64: string; mimeType: string; name: string };
const MANAGER_INBOX_LIMIT = 20;
/** One entry per inbox message queued by this process, in the same order. Pictures stay in memory; the saved team keeps only text. */
const managerInboxPictures = new Map<string, ManagerPicture[][]>();

/**
 * Queue a message from a subagent to the team manager.
 * The message, with any pictures sent with it, goes into the manager's next turn.
 */
export function queueManagerMessage(teamId: string, fromAgentId: string, message: string, pictures: ManagerPicture[] = []): boolean {
  invalidateCache();
  const team = getManagedTeam(teamId);
  if (!team) return false;
  const roomState = ensureTeamRoomState(team);
  if (!team.pendingManagerMessages) team.pendingManagerMessages = [];
  const entry = `[From ${fromAgentId}]: ${String(message).slice(0, 1500)}`;
  team.pendingManagerMessages.push(entry);
  // Capped to prevent unbounded growth. A dropped message takes its pictures with it.
  team.pendingManagerMessages = team.pendingManagerMessages.slice(-MANAGER_INBOX_LIMIT);
  managerInboxPictures.set(teamId, [...(managerInboxPictures.get(teamId) || []), pictures].slice(-MANAGER_INBOX_LIMIT));
  const fromAgent = getAgentById(fromAgentId) as any;
  roomState.managerInbox = [
    ...(roomState.managerInbox || []),
    {
      id: `inbox_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
      fromAgentId: String(fromAgentId || '').trim() || undefined,
      fromName: String(fromAgent?.name || fromAgentId || 'Subagent').trim().slice(0, 120),
      content: String(message).slice(0, 1500),
      createdAt: Date.now(),
    },
  ].slice(-100);
  saveManagedTeam(team);
  return true;
}

/**
 * Drain all pending messages to the manager.
 * Called at the start of each manager review — returns messages and clears the queue.
 */
export function drainManagerMessages(teamId: string): { messages: string[]; pictures: ManagerPicture[] } {
  invalidateCache();
  const team = getManagedTeam(teamId);
  const pictures = (managerInboxPictures.get(teamId) || []).flat();
  managerInboxPictures.delete(teamId);
  if (!team || !team.pendingManagerMessages?.length) return { messages: [], pictures: [] };
  const roomState = ensureTeamRoomState(team);
  const messages = [...team.pendingManagerMessages];
  team.pendingManagerMessages = [];
  roomState.managerInbox = (roomState.managerInbox || []).map((entry) =>
    entry.drainedAt ? entry : { ...entry, drainedAt: Date.now() }
  );
  saveManagedTeam(team);
  return { messages, pictures };
}

/**
 * Get pending message counts for a team (for UI display and health checks).
 */
export function getPendingMessageCounts(teamId: string): { toManager: number; toAgents: Record<string, number> } {
  const team = getManagedTeam(teamId);
  if (!team) return { toManager: 0, toAgents: {} };
  const toManager = team.pendingManagerMessages?.length ?? 0;
  const toAgents: Record<string, number> = {};
  for (const [agentId, msgs] of Object.entries(team.pendingMessages ?? {})) {
    if (msgs.length > 0) toAgents[agentId] = msgs.length;
  }
  return { toManager, toAgents };
}

export function updateTeamMemberState(
  teamId: string,
  agentId: string,
  patch: {
    status?: TeamMemberPresenceState | string;
    currentTask?: string;
    blockedReason?: string;
    lastResult?: string;
  },
): TeamMemberState | null {
  invalidateCache();
  const team = getManagedTeam(teamId);
  if (!team) return null;
  const roomState = ensureTeamRoomState(team);
  const current = roomState.memberStates[agentId] || normalizeTeamMemberStateRecord({}, agentId);
  const next: TeamMemberState = {
    ...current,
    status: normalizeTeamMemberPresenceState(patch.status || current.status),
    currentTask: patch.currentTask !== undefined
      ? (String(patch.currentTask || '').trim().slice(0, 500) || undefined)
      : current.currentTask,
    blockedReason: patch.blockedReason !== undefined
      ? (String(patch.blockedReason || '').trim().slice(0, 500) || undefined)
      : current.blockedReason,
    lastResult: patch.lastResult !== undefined
      ? (String(patch.lastResult || '').trim().slice(0, 1000) || undefined)
      : current.lastResult,
    lastUpdateAt: Date.now(),
  };
  roomState.memberStates[agentId] = next;
  saveManagedTeam(team);
  return next;
}

export function upsertTeamPlanItem(
  teamId: string,
  input: {
    goalId?: string;
    description: string;
    priority?: TeamPlanPriority | string;
    status?: TeamPlanStatus | string;
    ownerAgentId?: string;
    reason?: string;
    createdBy?: string;
  },
): TeamPlanItem | null {
  invalidateCache();
  const team = getManagedTeam(teamId);
  if (!team) return null;
  const roomState = ensureTeamRoomState(team);
  const description = String(input.description || '').trim().slice(0, 500);
  if (!description) return null;
  const goalId = String(input.goalId || '').trim();
  const now = Date.now();
  const idx = goalId ? roomState.plan.findIndex((item) => item.id === goalId) : -1;
  if (idx >= 0) {
    roomState.plan[idx] = {
      ...roomState.plan[idx],
      description,
      priority: normalizeTeamPlanPriority(input.priority || roomState.plan[idx].priority),
      status: normalizeTeamPlanStatus(input.status || roomState.plan[idx].status),
      ownerAgentId: input.ownerAgentId !== undefined
        ? (String(input.ownerAgentId || '').trim() || undefined)
        : roomState.plan[idx].ownerAgentId,
      reason: input.reason !== undefined
        ? (String(input.reason || '').trim().slice(0, 500) || undefined)
        : roomState.plan[idx].reason,
      updatedAt: now,
    };
    saveManagedTeam(team);
    return roomState.plan[idx];
  }
  const created: TeamPlanItem = {
    id: `plan_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
    description,
    priority: normalizeTeamPlanPriority(input.priority),
    status: normalizeTeamPlanStatus(input.status || 'active'),
    ownerAgentId: String(input.ownerAgentId || '').trim() || undefined,
    reason: String(input.reason || '').trim().slice(0, 500) || undefined,
    createdBy: String(input.createdBy || '').trim() || undefined,
    createdAt: now,
    updatedAt: now,
  };
  roomState.plan = [...(roomState.plan || []), created].slice(-100);
  saveManagedTeam(team);
  return created;
}

export function shareTeamArtifact(
  teamId: string,
  input: {
    name: string;
    type?: string;
    description?: string;
    content?: string;
    path?: string;
    createdBy: string;
  },
): TeamSharedArtifact | null {
  invalidateCache();
  const team = getManagedTeam(teamId);
  if (!team) return null;
  const roomState = ensureTeamRoomState(team);
  const name = String(input.name || '').trim().slice(0, 200);
  if (!name) return null;
  const artifact: TeamSharedArtifact = {
    id: `artifact_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
    name,
    type: String(input.type || 'data').trim().slice(0, 80),
    description: String(input.description || '').trim().slice(0, 500) || undefined,
    content: String(input.content || '').trim().slice(0, 4000) || undefined,
    path: String(input.path || '').trim().slice(0, 500) || undefined,
    createdBy: String(input.createdBy || 'system').trim().slice(0, 120),
    createdAt: Date.now(),
  };
  roomState.sharedArtifacts = [...(roomState.sharedArtifacts || []), artifact].slice(-100);
  saveManagedTeam(team);
  return artifact;
}

/** Live window for treating a running/queued dispatch as the member's active run. */
const ACTIVE_DISPATCH_WINDOW_MS = 2 * 60 * 60 * 1000;

/**
 * The member's current running/queued dispatch on this team, if any. Used to
 * refuse duplicate dispatches of the same member while a run is live.
 */
export function findActiveTeamDispatch(
  team: ManagedTeam | null | undefined,
  agentId: string,
  now: number = Date.now(),
): TeamDispatchRecord | null {
  const dispatches = team?.roomState?.dispatches;
  if (!Array.isArray(dispatches)) return null;
  for (let i = dispatches.length - 1; i >= 0; i--) {
    const d = dispatches[i];
    if (d.agentId !== agentId) continue;
    if (d.status !== 'running' && d.status !== 'queued') continue;
    if (now - Number(d.startedAt || d.createdAt || 0) > ACTIVE_DISPATCH_WINDOW_MS) continue;
    return d;
  }
  return null;
}

export function createTeamDispatchRecord(
  teamId: string,
  input: {
    agentId: string;
    agentName?: string;
    taskSummary: string;
    requestedBy?: string;
    taskId?: string;
    admissionCode?: string;
  },
): TeamDispatchRecord | null {
  invalidateCache();
  const team = getManagedTeam(teamId);
  if (!team) return null;
  const roomState = ensureTeamRoomState(team);
  const agentId = String(input.agentId || '').trim();
  const taskSummary = String(input.taskSummary || '').trim().slice(0, 1000);
  if (!agentId || !taskSummary) return null;
  const dispatch: TeamDispatchRecord = {
    id: `dispatch_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
    agentId,
    agentName: String(input.agentName || agentId).trim().slice(0, 120),
    taskSummary,
    status: 'queued',
    requestedBy: String(input.requestedBy || '').trim() || undefined,
    taskId: String(input.taskId || '').trim() || undefined,
    admissionCode: String(input.admissionCode || '').trim() || undefined,
    createdAt: Date.now(),
  };
  roomState.dispatches = [...(roomState.dispatches || []), dispatch].slice(-200);
  saveManagedTeam(team);
  return dispatch;
}

export function updateTeamDispatchRecord(
  teamId: string,
  dispatchId: string,
  patch: {
    status?: TeamDispatchStatus | string;
    taskId?: string;
    startedAt?: number;
    finishedAt?: number;
    resultPreview?: string;
    admissionCode?: string;
  },
): TeamDispatchRecord | null {
  invalidateCache();
  const team = getManagedTeam(teamId);
  if (!team) return null;
  const roomState = ensureTeamRoomState(team);
  const idx = roomState.dispatches.findIndex((entry) => entry.id === dispatchId);
  if (idx === -1) return null;
  roomState.dispatches[idx] = {
    ...roomState.dispatches[idx],
    status: patch.status ? normalizeTeamDispatchStatus(patch.status) : roomState.dispatches[idx].status,
    taskId: patch.taskId !== undefined ? (String(patch.taskId || '').trim() || undefined) : roomState.dispatches[idx].taskId,
    startedAt: patch.startedAt !== undefined ? patch.startedAt : roomState.dispatches[idx].startedAt,
    finishedAt: patch.finishedAt !== undefined ? patch.finishedAt : roomState.dispatches[idx].finishedAt,
    resultPreview: patch.resultPreview !== undefined
      ? (String(patch.resultPreview || '').trim().slice(0, 1500) || undefined)
      : roomState.dispatches[idx].resultPreview,
    admissionCode: patch.admissionCode !== undefined
      ? (String(patch.admissionCode || '').trim() || undefined)
      : roomState.dispatches[idx].admissionCode,
  };
  saveManagedTeam(team);
  return roomState.dispatches[idx];
}

export function setTeamRunGoal(teamId: string, runGoal: string): boolean {
  invalidateCache();
  const team = getManagedTeam(teamId);
  if (!team) return false;
  const roomState = ensureTeamRoomState(team);
  const next = String(runGoal || '').trim().slice(0, 2000);
  if (next !== roomState.runGoal) team.goalSetAt = Date.now();
  roomState.runGoal = next;
  team.currentFocus = roomState.runGoal;
  saveManagedTeam(team);
  return true;
}

export function setTeamPurpose(teamId: string, purpose: string): boolean {
  invalidateCache();
  const team = getManagedTeam(teamId);
  if (!team) return false;
  const roomState = ensureTeamRoomState(team);
  roomState.purpose = String(purpose || '').trim().slice(0, 2000);
  team.purpose = roomState.purpose || undefined;
  team.mission = roomState.purpose;
  if (!String(team.teamContext || '').trim()) {
    team.teamContext = roomState.purpose;
  }
  saveManagedTeam(team);
  return true;
}

export function buildTeamRoomSummary(
  teamOrId: ManagedTeam | string,
  options?: {
    limitMessages?: number;
    agentId?: string;
    includePlan?: boolean;
    includeArtifacts?: boolean;
  },
): string {
  const team = typeof teamOrId === 'string' ? getManagedTeam(teamOrId) : teamOrId;
  if (!team) return '';
  const roomState = ensureTeamRoomState(team);
  const viewer = String(options?.agentId || '').trim();
  const relevantMessages = (roomState.roomMessages || [])
    .filter((message) => {
      if (!viewer) return true;
      if (!message.target || message.target === 'all') return true;
      return message.target === viewer || (viewer === 'manager' && message.target === 'manager');
    })
    .slice(-(options?.limitMessages || 12));

  const memberLines = team.subagentIds.map((agentId) => {
    const member = roomState.memberStates?.[agentId] || normalizeTeamMemberStateRecord({}, agentId);
    const agent = getAgentById(agentId) as any;
    const parts = [`${agent?.name || agentId}: ${member.status}`];
    if (member.currentTask) parts.push(`task=${member.currentTask}`);
    if (member.blockedReason) parts.push(`blocked=${member.blockedReason}`);
    return `  - ${parts.join(' | ')}`;
  });

  const planLines = options?.includePlan === false
    ? []
    : (roomState.plan || []).slice(-8).map((item) =>
        `  - [${item.status.toUpperCase()}|${item.priority.toUpperCase()}] ${item.description}${item.ownerAgentId ? ` (owner: ${item.ownerAgentId})` : ''}`
      );

  const artifactLines = options?.includeArtifacts
    ? (roomState.sharedArtifacts || []).slice(-5).map((artifact) =>
        `  - ${artifact.name} (${artifact.type})${artifact.path ? ` @ ${artifact.path}` : ''}`
      )
    : [];

  const blockerLines = (roomState.blockers || [])
    .filter((item) => !item.resolvedAt)
    .slice(-5)
    .map((item) => `  - ${item.fromAgentId ? `${item.fromAgentId}: ` : ''}${item.content}`);

  const lines: string[] = [
    `[TEAM ROOM SNAPSHOT]`,
    `Purpose: ${roomState.purpose || 'Not specified'}`,
    `Run goal: ${roomState.runGoal || 'Not set'}`,
    `Member states:`,
    ...(memberLines.length > 0 ? memberLines : ['  - (no members)']),
  ];

  if (planLines.length > 0) {
    lines.push(`Plan:`, ...planLines);
  }
  if (blockerLines.length > 0) {
    lines.push(`Open blockers:`, ...blockerLines);
  }
  if (artifactLines.length > 0) {
    lines.push(`Recent artifacts:`, ...artifactLines);
  }
  lines.push(`Recent room messages:`);
  if (relevantMessages.length === 0) {
    lines.push(`  - (no recent room messages)`);
  } else {
    for (const message of relevantMessages) {
      const actor = message.actorName || message.actorId || message.actorType;
      const target = message.target ? ` -> ${message.target}` : '';
      const metaBits: string[] = [];
      if (Number(message.metadata?.stepCount || 0) > 0) metaBits.push(`${Number(message.metadata?.stepCount)} tools`);
      if (Number(message.metadata?.durationMs || 0) > 0) metaBits.push(`${Math.max(1, Math.round(Number(message.metadata?.durationMs) / 1000))}s`);
      if (typeof message.metadata?.runSuccess === 'boolean') metaBits.push(message.metadata.runSuccess ? 'success' : 'failed');
      const meta = metaBits.length ? ` (${metaBits.join(', ')})` : '';
      lines.push(`  - [${actor}${target}]${meta} ${message.content.slice(0, 300)}`);
      const commentary = buildDurableCommentaryContext(message.metadata || {}, 1_000);
      if (commentary) {
        lines.push(`    Durable turn continuity:`);
        for (const commentaryLine of commentary.split('\n').slice(0, 8)) {
          lines.push(`      ${commentaryLine.slice(0, 280)}`);
        }
      }
    }
  }

  return lines.join('\n');
}

// ─── Main Agent ↔ Coordinator Thread ─────────────────────────────────────────

const MAX_THREAD_MESSAGES = 100;

/**
 * Append a message to the main agent ↔ coordinator conversation thread.
 * Returns the created message, or null if team not found.
 */
export function appendMainAgentThread(
  teamId: string,
  msg: Omit<MainAgentThreadMessage, 'id' | 'timestamp'>,
): MainAgentThreadMessage | null {
  invalidateCache();
  const team = getManagedTeam(teamId);
  if (!team) return null;
  const entry: MainAgentThreadMessage = {
    ...msg,
    id: `mat_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
    timestamp: Date.now(),
  };
  if (!team.mainAgentThread) team.mainAgentThread = [];
  team.mainAgentThread = [...team.mainAgentThread, entry].slice(-MAX_THREAD_MESSAGES);
  saveManagedTeam(team);
  return entry;
}

/**
 * Get the main agent thread for a team.
 */
export function getMainAgentThread(teamId: string, limit = 20): MainAgentThreadMessage[] {
  const team = getManagedTeam(teamId);
  if (!team) return [];
  return (team.mainAgentThread || []).slice(-limit);
}

/**
 * Check if there are any unread messages from the coordinator waiting for main agent.
 */
export function markCoordinatorMessagesRead(teamId: string): void {
  resolveEscalation(teamId, 'all_open', 'answered', 'legacy');
}

// ─── Escalations (main-agent inbox over coordinator messages) ───────────────

export type EscalationLevel = 'manager' | 'main' | 'user';
export type EscalationStatus = 'open' | 'answered' | 'escalated_to_user' | 'dismissed';
export type EscalationOutcome = 'answered' | 'escalated_to_user' | 'dismissed';

export interface EscalationView {
  id: string;
  teamId: string;
  teamName: string;
  level: EscalationLevel;
  type: MainAgentThreadMessage['type'];
  status: EscalationStatus;
  createdAt: number;
  ageMs: number;
  waitForReply: boolean;
  deliveryCount: number;
  preview: string;
  content: string;
}

function escalationStatusOf(msg: MainAgentThreadMessage): EscalationStatus {
  if (msg.status) return msg.status;
  // Legacy records (no status field): only unread planning/error messages are open escalations.
  // Unread status/other types predate escalations and are treated as answered.
  const escalatable = msg.type === 'planning' || msg.type === 'error';
  return !msg.read && escalatable ? 'open' : 'answered';
}

function isOpenEscalationStatus(status: EscalationStatus): boolean {
  return status === 'open' || status === 'escalated_to_user';
}

/** Pure: open escalations from a team object (no store read). */
export function escalationViewsFromTeam(team: any, now: number = Date.now()): EscalationView[] {
  if (!team || !Array.isArray(team.mainAgentThread)) return [];
  const teamName = String(team.name || team.id || '');
  return (team.mainAgentThread as MainAgentThreadMessage[])
    .filter(m => m.from === 'coordinator' && isOpenEscalationStatus(escalationStatusOf(m)))
    .map(m => {
      const content = String(m.content || '');
      return {
        id: m.id,
        teamId: String(team.id),
        teamName,
        level: m.level || 'main',
        type: m.type,
        status: escalationStatusOf(m),
        createdAt: m.timestamp,
        ageMs: Math.max(0, now - m.timestamp),
        waitForReply: m.waitForReply !== false,
        deliveryCount: m.deliveryCount || 0,
        preview: content.replace(/\s+/g, ' ').slice(0, 160),
        content,
      };
    });
}

export function listOpenEscalations(teamId: string): EscalationView[] {
  return escalationViewsFromTeam(getManagedTeam(teamId));
}

export function summarizeEscalations(team: any, now: number = Date.now()): { open: number; escalatedToUser: number; oldestAgeMs: number | null } {
  const open = escalationViewsFromTeam(team, now);
  return {
    open: open.length,
    escalatedToUser: open.filter(v => v.status === 'escalated_to_user').length,
    oldestAgeMs: open.reduce<number | null>((max, v) => (max === null ? v.ageMs : Math.max(max, v.ageMs)), null),
  };
}

/**
 * Patch the matching thread messages on a freshly loaded team, then save that same fresh copy.
 * Callers never save a team object they captured earlier. Returns the patched messages.
 */
export function updateMainAgentThreadMessages(
  teamId: string,
  match: (msg: MainAgentThreadMessage) => boolean,
  patch: (msg: MainAgentThreadMessage) => Partial<MainAgentThreadMessage>,
): MainAgentThreadMessage[] {
  invalidateCache();
  const team = getManagedTeam(teamId);
  if (!team?.mainAgentThread?.length) return [];
  const updated: MainAgentThreadMessage[] = [];
  team.mainAgentThread = team.mainAgentThread.map(msg => {
    if (!match(msg)) return msg;
    const next = { ...msg, ...patch(msg) };
    updated.push(next);
    return next;
  });
  if (updated.length) saveManagedTeam(team);
  return updated;
}

/**
 * Resolve open escalations (one id, or 'all_open'). 'escalated_to_user' stays unread so it
 * keeps showing in the inbox; answered/dismissed mark read. Returns the number changed.
 */
export function resolveEscalation(
  teamId: string,
  messageId: string | 'all_open',
  outcome: EscalationOutcome,
  by: string,
): number {
  const now = Date.now();
  const changed = updateMainAgentThreadMessages(
    teamId,
    msg => msg.from === 'coordinator'
      && isOpenEscalationStatus(escalationStatusOf(msg))
      && (messageId === 'all_open' || msg.id === messageId),
    () => outcome === 'escalated_to_user'
      ? { status: outcome, read: false }
      : { status: outcome, read: true, answeredAt: now, answeredBy: by },
  );
  return changed.length;
}


// ─── Per-Agent Pause Management ──────────────────────────────────────────────

/**
 * Pause an individual agent on a team.
 * Different from team-level pause — only this agent stops running.
 */
export function pauseTeamAgent(teamId: string, agentId: string, reason?: string): boolean {
  invalidateCache();
  const team = getManagedTeam(teamId);
  if (!team) return false;
  if (!team.agentPauseStates) team.agentPauseStates = {};
  team.agentPauseStates[agentId] = {
    paused: true,
    pausedAt: Date.now(),
    pauseReason: reason,
  };
  saveManagedTeam(team);
  return true;
}

/**
 * Unpause an individual agent on a team.
 */
export function unpauseTeamAgent(teamId: string, agentId: string): boolean {
  invalidateCache();
  const team = getManagedTeam(teamId);
  if (!team) return false;
  if (!team.agentPauseStates) team.agentPauseStates = {};
  team.agentPauseStates[agentId] = { paused: false };
  saveManagedTeam(team);
  return true;
}

/**
 * Check if a specific agent is paused on a team.
 */
export function isAgentPaused(teamId: string, agentId: string): boolean {
  const team = getManagedTeam(teamId);
  if (!team) return false;
  return team.agentPauseStates?.[agentId]?.paused === true;
}

// ─── Structured Goal Helpers ──────────────────────────────────────────────────

/**
 * Update the team's current focus.
 */
export function updateTeamFocus(teamId: string, newFocus: string): boolean {
  invalidateCache();
  const team = getManagedTeam(teamId);
  if (!team) return false;
  const roomState = ensureTeamRoomState(team);
  const next = String(newFocus || '').trim().slice(0, 2000);
  if (next !== roomState.runGoal) team.goalSetAt = Date.now();
  roomState.runGoal = next;
  team.currentFocus = roomState.runGoal;
  saveManagedTeam(team);
  return true;
}

/**
 * Update the team's mission.
 */
export function updateTeamMission(teamId: string, newMission: string): boolean {
  invalidateCache();
  const team = getManagedTeam(teamId);
  if (!team) return false;
  const roomState = ensureTeamRoomState(team);
  roomState.purpose = String(newMission || '').trim().slice(0, 2000);
  team.purpose = roomState.purpose || undefined;
  team.mission = roomState.purpose;
  if (!String(team.teamContext || '').trim()) {
    team.teamContext = roomState.purpose;
  }
  saveManagedTeam(team);
  return true;
}

/**
 * Log completed work. Capped at 50 entries; oldest entries compacted.
 */
export function logCompletedWork(teamId: string, entry: string): boolean {
  invalidateCache();
  const team = getManagedTeam(teamId);
  if (!team) return false;
  if (!team.completedWork) team.completedWork = [];
  team.completedWork.push(`[${new Date().toISOString()}] ${String(entry).trim().slice(0, 500)}`);
  team.completedWork = team.completedWork.slice(-50);
  saveManagedTeam(team);
  return true;
}

/**
 * Add a milestone to the team (project mode).
 */
export function addTeamMilestone(
  teamId: string,
  milestone: Omit<TeamMilestone, 'id' | 'createdAt'>,
): TeamMilestone | null {
  invalidateCache();
  const team = getManagedTeam(teamId);
  if (!team) return null;
  const entry: TeamMilestone = {
    ...milestone,
    id: `ms_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
    createdAt: Date.now(),
  };
  if (!team.milestones) team.milestones = [];
  team.milestones.push(entry);
  saveManagedTeam(team);
  return entry;
}

/**
 * Update a milestone's status.
 */
export function updateTeamMilestone(
  teamId: string,
  milestoneId: string,
  updates: Partial<Pick<TeamMilestone, 'status' | 'description' | 'relevantAgentIds'>>,
): TeamMilestone | null {
  invalidateCache();
  const team = getManagedTeam(teamId);
  if (!team || !team.milestones) return null;
  const ms = team.milestones.find(m => m.id === milestoneId);
  if (!ms) return null;
  if (updates.status !== undefined) ms.status = updates.status;
  if (updates.description !== undefined) ms.description = updates.description;
  if (updates.relevantAgentIds !== undefined) ms.relevantAgentIds = updates.relevantAgentIds;
  if (updates.status === 'complete') ms.completedAt = Date.now();
  saveManagedTeam(team);
  return ms;
}
