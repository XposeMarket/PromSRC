import { assertWritable } from './computers/ownership-fence';
import { isResumeChannel, persistedResumeChannel, type ResumeChannel } from './session-resume-channel';
import { normalizeSessionSnooze, type SessionSnooze } from './session-snooze';
/**
 * session.ts - Simple session state for Prometheus v2
 *
 * Conversation history plus bounded runtime continuity metadata. Durable
 * working-context packets are safe handoffs, not raw model thinking or a
 * replacement for transcript/tool-observation audit data.
 */

import fs from 'fs';
import { cancelMainChatGoalTimers } from './timers/timer-store';
import { quarantineCorruptStateFile, writeFileAtomicSync } from './state-file-quarantine';
import { buildSessionSnapshot, forgetSessionSnapshot, runSessionSnapshot, type SessionSnapshot } from './session-snapshot';
import { getLastAssistantModel, normalizeSessionModelRef, SESSION_LAST_MODEL_VERSION, type SessionModelRef } from './session-last-model';
import path from 'path';
import { getConfig } from '../config/config';
import { stripInternalToolNotes } from './comms/reply-processor';
import { buildContextBudget, resolveCompactionThreshold, resolveActiveModelContextProfile } from './context/model-context';
import { getUsageCalibration } from '../providers/model-usage';
import { normalizeSpeed } from '../providers/reasoning-capabilities';
import { clearToolObservationSnapshotCache, getRecentToolStateSummaryForContext as readRecentToolStateSummaryForContext } from './tool-observations';
import { hookBus } from './hooks';
import { repairReappendedAssistantRows, verifiedLegacyDeliveryCopies } from './history-reconciliation';
import { appendContinuityEvent, appendContinuityMessage } from './audit/continuity';
import { listLiveRuntimes } from './live-runtime-registry';
import { AUTOMATION_WORKFLOW_PACK_IDS } from '../runtime/tool-category-manifest';
import {
  DEFAULT_WARM_TOOL_CATEGORIES, loadWarmToolCategories, normalizeScopedToolCategoryActivations, normalizeSessionToolCategory,
  normalizeToolCategoryActivationScope, pruneScopedToolCategoryActivations, refreshLoadedWarmToolCategories, restoreWarmToolCategories,
  type ToolCategoryActivationScope, type ScopedToolCategoryActivation, type ToolCategoryActivationSnapshot,
} from './session-tool-categories';
import { getExternalAgentEntry } from './external-agents/store';
import {
  formatTurnContextPacketsForPrompt,
  mergeTurnContextPackets,
  normalizeTurnContextPacket,
  WORKING_CONTEXT_PACKET_LIMIT,
  type TurnContextPacket,
  type TurnContextPacketInput,
} from './context/turn-context-packet';
import {
  appendDurableCommentaryContext,
  buildDurableCommentaryContext,
  DURABLE_COMMENTARY_CONTEXT_MAX_CHARS,
} from './context/commentary-context';
import {
  planRestartCheckpointTreatment,
  RESTART_CHECKPOINT_STUB_COMMENTARY_CHARS,
  stripBackgroundReceipts,
} from './context/restart-checkpoint-compaction';
import {
  assertSafeStorageId,
  isSafeStorageId,
  resolveConfinedStoragePath,
  storageFilePath,
} from './storage/storage-paths';
import type { ExternalImportBinding, ImportedHistoricalEvent } from './imports/import-types';
import { normalizeExternalImport, normalizeExternalImportSummary, normalizeOptionalIndexField } from './session-external-import';
import {
  isExternalAgentId,
  normalizeExternalAgentBinding,
  summarizeExternalAgentBinding,
  type ExternalAgentBinding,
  type ExternalAgentSummary,
} from './external-agents/types';
import {
  isPromptCacheCold,
  pruneWarmToolCategories,
  touchWarmToolCategory,
  type WarmToolCategory,
} from './tool-category-retention';

import { isCompactRow, captureManualCompactionRollback, healOrphanedManualCompactions, getLastAssistantTimestamp, type CompactStatus } from './chat/manual-compact-state';

export interface ChatMessage {
  usagePause?: import('./chat/usage-pause').UsagePause;
  compactStatus?: CompactStatus;
  messageId?: string;
  messageKind?: 'goal_command_ack' | 'goal_turn' | 'goal_restart_checkpoint' | 'restart_status' | 'restart_checkpoint' | string;
  /**
   * Present only on a self-triggered mid-turn restart boundary. The turn is
   * suspended rather than finished, so clients fold this row into the turn it
   * belongs to instead of rendering it as its own message.
   */
  restartContinuity?: { phase: 'suspended' | 'resumed'; priorRuntimeId?: string; runtimeId?: string; reason?: string };
  activeRunKind?: string;
  goalId?: string;
  goalTurnNumber?: number;
  goalIterationNumber?: number;
  goalTurnId?: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: number;
  workStartedAt?: number;
  workEndedAt?: number;
  workDurationMs?: number;
  goalCompletionReport?: MainChatGoalCompletionReport;
  channel?: 'terminal' | 'telegram' | 'web' | 'mobile' | 'voice_room' | 'discord' | 'whatsapp' | 'system';
  channelLabel?: string;
  origin?: TurnOrigin;
  artifacts?: any[];
  generatedImages?: any[];
  generatedVideos?: any[];
  attachmentPreviews?: any[];
  canvasFiles?: string[];
  fileChanges?: any;
  processEntries?: any[];
  toolLog?: string; // full tool call log for this turn (injected by chat.router after turn completes)
  /** Bounded provider reasoning summary retained for background supervision. */
  reasoningSummary?: string;
  /** Explicitly user-visible reasoning summary; never a private provider trace. */
  visibleReasoningSummary?: string;
  /** Bounded model-safe commentary capsule derived from the durable activity trace. */
  commentaryContext?: string;
  turnProviderUsage?: any;
  toolResultBudget?: any;
  liveTraceEntries?: any[];
  productCarousel?: { title: string; source?: string; items: Array<{
    title: string; price?: string; description?: string; rating?: number;
    reviews?: number; reviewCount?: number; tag?: string; badge?: string; imageUrl?: string; imagePath?: string;
    productUrl: string; merchant?: string; listPrice?: string; availability?: string;
    seller?: string; sku?: string; asin?: string; confidence?: number;
  }> };
  richArtifacts?: import('./rich-artifacts').RichArtifact[];
  voiceWorkgroup?: any;
  source?: string;
  files?: any[];
  deliveryBatchId?: string;
  deliveryBatchIndex?: number;
  deliveryBatchCount?: number;
  /** Display identity for durable multi-speaker voice-room transcripts. */
  voiceSpeaker?: string;
  voiceTargetKey?: string;
  /** Historical source events imported as data; never dispatched by the runtime. */
  historicalEvents?: ImportedHistoricalEvent[];
}

// Process/live-trace entries are delivery and continuity metadata, not model
// context. Older sessions can contain thousands of them on one assistant
// message; keeping a bounded recent tail prevents session loads and snapshot
// serialization from becoming an event-loop hotspot.
const MAX_PERSISTED_PROCESS_ENTRIES = 300;
const MAX_PERSISTED_LIVE_TRACE_ENTRIES = 300;
const MAX_PERSISTED_COMMENTARY_CONTEXT_CHARS = DURABLE_COMMENTARY_CONTEXT_MAX_CHARS;

function boundHistoryRuntimeMetadata(history: any[]): any[] {
  return (Array.isArray(history) ? history : []).map((message: any) => {
    const processEntries = Array.isArray(message?.processEntries) ? message.processEntries : null;
    const liveTraceEntries = Array.isArray(message?.liveTraceEntries) ? message.liveTraceEntries : null;
    const boundedProcessEntries = processEntries && processEntries.length > MAX_PERSISTED_PROCESS_ENTRIES
      ? processEntries.slice(-MAX_PERSISTED_PROCESS_ENTRIES)
      : processEntries;
    const boundedLiveTraceEntries = liveTraceEntries && liveTraceEntries.length > MAX_PERSISTED_LIVE_TRACE_ENTRIES
      ? liveTraceEntries.slice(-MAX_PERSISTED_LIVE_TRACE_ENTRIES)
      : liveTraceEntries;
    const commentaryContext = typeof message?.commentaryContext === 'string'
      ? message.commentaryContext.slice(0, MAX_PERSISTED_COMMENTARY_CONTEXT_CHARS)
      : message?.commentaryContext;
    if (boundedProcessEntries === processEntries
      && boundedLiveTraceEntries === liveTraceEntries
      && commentaryContext === message?.commentaryContext) return message;
    return {
      ...message,
      ...(boundedProcessEntries ? { processEntries: boundedProcessEntries } : {}),
      ...(boundedLiveTraceEntries ? { liveTraceEntries: boundedLiveTraceEntries } : {}),
      ...(commentaryContext ? { commentaryContext } : {}),
    };
  });
}

export interface VoiceRoomParticipant {
  key: string;
  kind: 'main' | 'subagent';
  agentId?: string;
  label: string;
}

export interface VoiceRoomMetadata {
  version: 1;
  rosterKey: string;
  participants: VoiceRoomParticipant[];
  createdAt: number;
  updatedAt: number;
}

export interface MainChatGoalCompletionReport {
  goalId: string;
  elapsedMs: number;
  totalTokens: number;
  totalCostMicros: number;
  startedAt: number;
  completedAt: number;
}

export interface TurnOrigin {
  channel: 'terminal' | 'telegram' | 'web' | 'mobile' | 'voice_room' | 'discord' | 'whatsapp' | 'system';
  surface?: 'desktop_app' | 'mobile_app' | 'public_web' | 'terminal' | 'bot' | 'automation' | string;
  device?: 'computer' | 'phone' | 'tablet' | 'server' | 'unknown' | string;
  chatId?: string;
  userId?: string;
  label?: string;
  source?: string;
}

/**
 * Presentation-safe origin metadata for a chat session. External contact IDs
 * remain on the durable message-level TurnOrigin and are never copied into a
 * session list response.
 */
export interface SessionOriginSummary {
  channel: TurnOrigin['channel'];
  surface?: TurnOrigin['surface'];
  device?: TurnOrigin['device'];
  label?: string;
}

export type MainChatGoalStatus = 'active' | 'restarting' | 'paused' | 'blocked' | 'done' | 'cleared' | 'failed';

export interface MainChatGoalRestartCheckpoint {
  id: string;
  reason: string;
  phase: 'interrupted' | 'crash_recovered' | 'boot_finalized' | 'resuming' | 'complete';
  recoveryKind?: 'planned' | 'crash';
  turnNumber: number;
  planId?: string;
  activeStepIndex?: number;
  runtimeStartedAt?: number;
  devEditId?: string;
  affectedFiles?: string[];
  touchedFiles?: string[];
  changedSurfaces?: string[];
  verificationSummary?: string;
  createdAt: number;
  recoveredAt?: number;
  completedAt?: number;
}

export interface MainChatGoalIteration {
  iterationNumber: number;
  turnNumber: number;
  status: 'running' | 'restarting' | 'continued' | 'judged' | 'blocked' | 'done' | 'failed';
  startedAt: number;
  updatedAt: number;
  completedAt?: number;
  restartCount: number;
  qualityGrade?: string;
  verdict?: 'done' | 'continue' | 'blocked' | 'failed';
  reason?: string;
  directive?: string;
  evidence?: string[];
  unresolvedIssues?: string[];
  verificationGaps?: string[];
}

export type MainChatGoalPlanStepStatus = 'pending' | 'in_progress' | 'done' | 'failed' | 'skipped';

export interface MainChatGoalPlanStep {
  id: string;
  text: string;
  status: MainChatGoalPlanStepStatus;
  note?: string;
  updatedAt?: number;
}

export interface MainChatGoalTurnPlan {
  id: string;
  turnNumber: number;
  status: 'planned' | 'in_progress' | 'complete' | 'incomplete' | 'blocked' | 'failed';
  source: 'declared' | 'tool_sequence' | 'preflight' | 'judge' | 'unknown';
  activeIndex: number;
  startedAt: number;
  updatedAt: number;
  completedAt?: number;
  judgeReason?: string;
  judgeDirective?: string;
  steps: MainChatGoalPlanStep[];
}

export interface MainChatGoalState {
  id: string;
  sessionId: string;
  goal: string;
  /** Fixed at explicit goal acceptance; zero denotes an invalid/expired saved budget. */
  persistentDeadlineAt?: number;
  status: MainChatGoalStatus;
  turnsUsed: number;
  goalSummaryTurn: number;
  createdAt: number;
  updatedAt: number;
  lastTurnAt?: number;
  completedAt?: number;
  lastVerdict?: 'done' | 'stopped' | 'continue' | 'blocked' | 'failed';
  lastReason?: string;
  nextStepDirective?: string;
  lastQualityGrade?: string;
  lastUnresolvedIssues?: string[];
  lastMissingAcceptanceCriteria?: string[];
  /** How often the independent check refused complete_goal for this objective. */
  completionRejections?: number;
  lastVerificationGaps?: string[];
  lastEvidence?: string[];
  blockedReason?: string;
  pausedReason?: string;
  /** Durable owner stop; only an explicit goal resume/revision may clear it. */
  userStoppedAt?: number;
  failureReason?: string;
  progressSummary?: string;
  /** Durable user-owned acceptance criteria/amendments; never rely on compacted chat alone. */
  requirementsLedger?: Array<{ id: string; text: string; at: number; source?: string }>;
  pauseStartedAt?: number;
  pausedMs?: number;
  turnPlans?: MainChatGoalTurnPlan[];
  restartCheckpoint?: MainChatGoalRestartCheckpoint;
  iterations?: MainChatGoalIteration[];
  currentIteration?: number;
  consecutiveNoProgressTurns?: number;
  deniedActions?: Array<{
    at: number;
    toolName: string;
    category: string;
    reason: string;
    safeAlternative: string;
  }>;
  lastSummaryAt?: number;
  lastSummaryMessageIndex?: number;
  consecutiveJudgeFailures: number;
  consecutiveRuntimeFailures: number;
}

export type CreativeMode = 'design' | 'image' | 'canvas' | 'video';

export type CreativeReferenceAuthority = 'primary' | 'supporting' | 'secondary' | 'low' | 'unknown';
export type CreativeReferenceIntent = 'style' | 'pacing' | 'structure' | 'content' | 'audio' | 'mixed';

export interface CreativeReferenceRecord {
  id: string;
  sourceUrl: string | null;
  sourceType: 'x_post' | 'web_fetch' | 'manual' | 'unknown';
  sourceTweetId?: string | null;
  sourceTweetLink?: string | null;
  authority: CreativeReferenceAuthority;
  intent: CreativeReferenceIntent;
  kind: 'image' | 'video' | 'audio' | 'other';
  path: string | null;
  absPath: string | null;
  selectedFrames: string[];
  contactSheetPath?: string | null;
  analysis?: string | null;
  transcript?: string | null;
  note?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type { ToolCategoryActivationScope, ScopedToolCategoryActivation, ToolCategoryActivationSnapshot } from './session-tool-categories';

export interface CanvasProjectLink {
  rootPath?: string | null;
  github?: {
    repoFullName?: string | null;
    remoteUrl?: string | null;
    branch?: string | null;
    defaultBranch?: string | null;
  } | null;
  vercel?: {
    projectId?: string | null;
    projectName?: string | null;
    teamId?: string | null;
    orgId?: string | null;
    deploymentUrl?: string | null;
    dashboardUrl?: string | null;
  } | null;
}

export interface ChatModelRoute {
  version: 1;
  providerId: string;
  model: string;
  reasoningEffort?: string;
  speed?: 'standard' | 'fast';
  accountId?: string;
  updatedAt: number;
}

export interface Session {
  id: string;
  history: ChatMessage[];
  workspace: string;
  title?: string;
  autoTitleLocked?: boolean;
  channel?: 'terminal' | 'telegram' | 'web' | 'mobile' | 'voice_room' | 'discord' | 'whatsapp' | 'system'; // Inferred from sessionId prefix
  createdAt: number;
  lastActiveAt: number;
  lastAssistantAt?: number;
  pinnedAt?: number;
  /** Higher values appear earlier in the manual sidebar order. */
  sidebarOrder?: number;
  /** Manual visibility state. Settling never removes or transforms history. */
  settledAt?: number;
  mobileLastReadAt?: number; // shared read marker for every surface
  snooze?: SessionSnooze;
  pendingMemoryFlush?: boolean;
  pendingCompaction?: boolean;
  contextTokenEstimate?: number;
  latestContextSummary?: string;
  contextStartIndex?: number;
  /** Stable identity of the first message retained after the rolling summary. */
  contextStartMessageId?: string;
  contextSummaryUpdatedAt?: number;
  /** Bounded safe handoffs from recent tool-using or interrupted turns. */
  compactionTail?: Array<{ role: string; content: string; tool_calls?: unknown[]; tool_name?: string; tool_call_id?: string }>;
  workingContextPackets?: TurnContextPacket[];
  tags?: string[];
  userTurnCounter?: number;
  activatedToolCategories?: string[];
  /** Categories kept loaded because they were used recently; see tool-category-retention.ts. */
  warmToolCategories?: WarmToolCategory[];
  scopedToolCategoryActivations?: ScopedToolCategoryActivation[];
  activatedSkillIds?: string[];
  activatedSkillResources?: Record<string, string[]>;
  businessContextEnabled?: boolean;
  creativeMode?: CreativeMode | null;
  creativeReferences?: CreativeReferenceRecord[];
  canvasProjectRoot?: string | null;
  canvasProjectLabel?: string | null;
  canvasProjectLink?: CanvasProjectLink | null;
  mainChatGoal?: MainChatGoalState | null;
  mainChatGoalHistory?: MainChatGoalState[];
  chatModelRoute?: ChatModelRoute;
  voiceRoom?: VoiceRoomMetadata | null;
  externalImport?: ExternalImportBinding;
  /**
   * Live connected agent that runs this chat (stage 3: Codex). Set once on the
   * first message, immutable after. Never coexists with externalImport.
   */
  externalAgent?: ExternalAgentBinding;
  /** Set when this chat works on another computer. A project it is in goes before this. */
  computer?: SessionComputer;
}

/** Another computer the owner joined, and the folder a chat works in there. */
export interface SessionComputer { id: string; folder: string }
const normalizeSessionComputer = (value: any): SessionComputer | undefined => (typeof value?.id === 'string' && value.id && typeof value.folder === 'string' && value.folder ? { id: value.id, folder: value.folder } : undefined);

export interface SessionMutationScope {
  allowedFiles?: string[];
  allowedDirs?: string[];
}

export interface SessionSummary {
  id: string;
  channel: 'terminal' | 'telegram' | 'web' | 'mobile' | 'voice_room' | 'discord' | 'whatsapp' | 'system';
  createdAt: number;
  lastActiveAt: number;
  lastMessageAt?: number;
  lastAssistantAt?: number;
  pinnedAt?: number;
  /** Higher values appear earlier in the manual sidebar order. */
  sidebarOrder?: number;
  settledAt?: number;
  settled?: boolean;
  mobileLastReadAt?: number;
  mobileUnread?: boolean;
  snooze?: SessionSnooze;
  activeRun?: boolean;
  messageCount: number;
  title: string;
  preview: string;
  /** Origin of the most recent user-facing turn, for inline session lists. */
  lastOrigin?: SessionOriginSummary;
  resumeChannel?: ResumeChannel | null; // undefined = legacy row, null = no picker channel
  creativeMode?: CreativeMode | null;
  canvasProjectRoot?: string | null;
  canvasProjectLabel?: string | null;
  canvasProjectLink?: CanvasProjectLink | null;
  mainChatGoal?: MainChatGoalState | null;
  chatModelRoute?: ChatModelRoute;
  /** Model that produced the latest assistant reply (sidebar logo). null = none on record. */
  lastModel?: SessionModelRef | null;
  /** Derivation version of lastModel; older rows are recomputed once. */
  lastModelVersion?: number;
  voiceRoom?: VoiceRoomMetadata | null;
  externalImport?: Pick<ExternalImportBinding, 'version' | 'source' | 'continuation' | 'sourceResume' | 'importedAt'>;
  /** Live connected agent (Codex, ...). Never carries anything from the agent's auth. */
  externalAgent?: ExternalAgentSummary;
  computer?: SessionComputer;
}

export interface SessionSearchResult extends SessionSummary {
  matchedRole: ChatMessage['role'] | 'title';
  matchedContent: string;
  matchedIndex: number;
}

export interface SessionListOptions {
  channel?: Session['channel'];
  /** A single user-facing timeline across every interactive transport. */
  scope?: 'all';
  limit?: number;
  offset?: number;
  /** Defaults to active so existing callers keep the normal sidebar behavior. */
  state?: 'active' | 'settled' | 'all';
  /** Return only sessions that are currently pinned. */
  pinnedOnly?: boolean;
  /** Return only these sessions. */
  only?: Set<string>;
  // When true and a first-party chat channel is requested, also include
  // automated scheduled-task sessions (auto_*, stored under 'system'). This
  // lets each client surface those shared threads in its primary chat list.
  includeAutomated?: boolean;
}

export interface SessionListPage {
  sessions: SessionSummary[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

interface SessionIndex {
  summaries: Record<string, SessionSummary>;
  updatedAt: number;
}

const sessions = new Map<string, Session>();
// Session histories are durable on disk, but the old cache retained every
// session ever touched by the process. Long-lived gateways can therefore grow
// toward the full on-disk transcript corpus. Keep a bounded hot cache and
// protect sessions that are actively running or awaiting persistence.
const SESSION_CACHE_MAX_ENTRIES = 256;
const SESSION_CACHE_IDLE_MS = 30 * 60 * 1000;
// Cache weights are deliberately approximate. Do not make every cache hit or
// status poll recursively walk a retained transcript; a dirty estimate may be
// refreshed once per interval, or immediately when the last estimate already
// shows count/byte pressure.
const SESSION_CACHE_REMEASURE_MIN_INTERVAL_MS = 5_000;
function envSessionCacheBytes(): number {
  const parsed = Number(process.env.PROMETHEUS_SESSION_CACHE_MAX_BYTES);
  const fallback = 256 * 1024 * 1024;
  return Number.isFinite(parsed)
    ? Math.max(16 * 1024 * 1024, Math.min(4 * 1024 * 1024 * 1024, Math.floor(parsed)))
    : fallback;
}
const SESSION_CACHE_MAX_BYTES = envSessionCacheBytes();
const sessionCacheAccessAt = new Map<string, number>();
const sessionCacheWeights = new Map<string, number>();
const sessionCacheDirty = new Set<string>();
let sessionCacheEstimatedBytes = 0;
let sessionCacheLastMeasuredAt = 0;
const MEMORY_FLUSH_OPENING = 'SYSTEM: Context is getting long. Before we continue, do this NOW (be quick):';
/** Matches by opening line, so prompts saved in older sessions are still recognised after a wording change. */
export function isMemoryFlushPrompt(content: unknown): boolean {
  return String(content || '').trim().startsWith(MEMORY_FLUSH_OPENING);
}
export const PRE_COMPACTION_MEMORY_FLUSH_PROMPT = [
  MEMORY_FLUSH_OPENING,
  '1. memory — save only new lasting facts, updating an existing entry when there is one. file="user": about the user, or rules for most chats. file="memory": decisions, outcomes and lessons. file="soul": only a lasting change the user asked for in how you behave',
  '2. Rules or status for one project go in its folder\'s AGENTS.md or the project notes, never in USER.md',
  '3. write_note — log a 1-2 line session note (progress, open items)',
  'After writing, reply with just: NO_REPLY (the user does not need to see this turn)',
  'Only send a real reply if there is something critical to tell the user right now.',
].join('\n');
export const PRE_COMPACTION_SUMMARY_PROMPT = 'Before continuing: produce a faithful, meaningfully shortened continuity handoff merging the full previous summary and conversation. Preserve pending tasks, decisions, constraints, artifacts and latest work. Length is adaptive to source and model output capacity, not a fixed word cap. Use these exact plain-text numbered headings with meaningful bodies: 1. Primary Request and Intent:; 2. Key Technical Concepts:; 3. Files and Code Sections:; 4. Errors, Fixes, and Test Results:; 5. Problem Solving and Decisions:; 6. Recent User Messages:; 7. Pending Tasks:; 8. Current Work:; 9. Recovery Artifacts:; 10. Continue From Here:. Put each heading on its own line. Resume directly from Current Work in Continue From Here. Do not output a truncated or incomplete handoff.';
const API_HISTORY_PRUNE_THRESHOLD_CHARS = 3000;
const API_HISTORY_PRUNE_KEEP_CHARS = 2500;
const SESSION_CLEANUP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const AUTO_SESSION_ID_RE = /^(task_|cron_|brain_|auto_)/i;
const INTERNAL_SESSION_ID_RE = /^(background_|trigger_|brain_thought_|brain_dream_|brain_dream_cleanup_|subagent_chat_|task_recovery_|task_resume_brief_|prom_supervision_)/i;
const SESSION_SAVE_DEBOUNCE_MS = 500;
const sessionSaveTimers = new Map<string, NodeJS.Timeout>();
const sessionSaveRevisions = new Map<string, number>();
// Highest revision known to be on disk per session. A cached session whose save
// revision is not ahead of this has nothing unsaved, so shutdown can skip it.
const sessionPersistedRevisions = new Map<string, number>();
const pendingSessionSnapshots = new Map<string, number>();
const sessionPersistenceIdleWaiters = new Set<() => void>();
let sessionSnapshotDrainScheduled = false;
let sessionSnapshotDrainActive = false;
let sessionIndexRevision = 0;
const sessionMutationScopes = new Map<string, SessionMutationScope>();
let sessionIndexCache: SessionIndex | null = null;
// A legacy-format repair is allowed once per process. Rechecking every sidebar
// poll made one stale summary turn into a full transcript-corpus rebuild on
// every request/restart, which is catastrophic on large workspaces.
let sessionIndexRepairCheckAttempted = false;
// mtime of _index.json when it was last loaded from disk. Transcripts written
// after it may have missed their index commit (crash between the two renames).
let sessionIndexDiskMtimeMs = 0;
let sidebarOrderSequence = 0;
export { sessionSidebarRank } from './session-sidebar-rank';
import { pickStoredSidebarOrder, sessionSidebarRank, sidebarReorderBase } from './session-sidebar-rank';

function allocateSidebarOrder(): number {
  sidebarOrderSequence = (sidebarOrderSequence + 1) % 1000;
  return Date.now() * 1000 + sidebarOrderSequence;
}

function touchSessionCache(sessionId: string): void {
  sessionCacheAccessAt.set(sessionId, Date.now());
}

function estimateSessionCacheBytes(session: Session): number {
  try {
    // Walk the retained value without JSON.stringify: the cache retains the
    // complete raw history, tool logs, and artifact metadata, so counting
    // entries alone materially understates its resident footprint, while a
    // full serialization here would briefly duplicate the largest session.
    const seen = new WeakSet<object>();
    const estimate = (value: unknown, depth = 0): number => {
      if (value == null || typeof value === 'boolean') return 4;
      if (typeof value === 'number') return 8;
      if (typeof value === 'string') return Buffer.byteLength(value, 'utf8');
      if (typeof value !== 'object' || depth > 24) return 16;
      if (seen.has(value as object)) return 0;
      seen.add(value as object);
      if (Array.isArray(value)) return 16 + value.reduce((total, item) => total + estimate(item, depth + 1), 0);
      return 32 + Object.entries(value as Record<string, unknown>)
        .reduce((total, [key, entry]) => total + Buffer.byteLength(key, 'utf8') + estimate(entry, depth + 1), 0);
    };
    return Math.max(1, estimate(session));
  } catch {
    return Math.max(1, String(session?.id || '').length + (session?.history?.length || 0) * 512);
  }
}

function setSessionCacheWeight(sessionId: string, session: Session, known?: number): void {
  const next = known ?? estimateSessionCacheBytes(session);
  const previous = sessionCacheWeights.get(sessionId) || 0;
  sessionCacheWeights.set(sessionId, next);
  sessionCacheEstimatedBytes += next - previous;
  sessionCacheDirty.delete(sessionId);
}

function markSessionCacheWeightDirty(sessionId: string): void {
  if (sessions.has(sessionId)) sessionCacheDirty.add(sessionId);
}

function refreshDirtySessionCacheWeights(force = false): void {
  const now = Date.now();
  if (!force && now - sessionCacheLastMeasuredAt < SESSION_CACHE_REMEASURE_MIN_INTERVAL_MS) return;
  for (const sessionId of sessionCacheDirty) {
    const session = sessions.get(sessionId);
    // A queued save weighs the session as it writes it. Walking a 20 MB chat
    // here as well, on a cache hit, held the gateway for another 70 ms.
    if (session && sessionCacheWeights.has(sessionId) && (sessionSaveTimers.has(sessionId) || pendingSessionSnapshots.has(sessionId))) continue;
    if (session) setSessionCacheWeight(sessionId, session);
    else sessionCacheDirty.delete(sessionId);
  }
  sessionCacheLastMeasuredAt = now;
}

function deleteCachedSession(sessionId: string): void {
  sessions.delete(sessionId);
  sessionCacheAccessAt.delete(sessionId);
  sessionCacheDirty.delete(sessionId);
  sessionCacheEstimatedBytes -= sessionCacheWeights.get(sessionId) || 0;
  sessionCacheWeights.delete(sessionId);
  if (sessionCacheEstimatedBytes < 0) sessionCacheEstimatedBytes = 0;
  forgetSessionSnapshot(sessionId);
}

/** A background save that is already being written must not land after its session was deleted or handed over. */
function discardInFlightSave(sessionId: string): void {
  pendingSessionSnapshots.delete(sessionId);
  const revision = Number(sessionSaveRevisions.get(sessionId) || 0) + 1;
  sessionSaveRevisions.set(sessionId, revision);
  sessionPersistedRevisions.set(sessionId, revision);
}

/**
 * Drop a session from the in-memory cache without writing it. Used when a
 * draining previous gateway (warm handoff) owned the session's turn and has
 * just flushed its newer copy to disk: any debounced save this process still
 * held for it would clobber that copy, so the pending save is discarded too.
 */
export function evictSessionFromCache(id: string): boolean {
  const sessionId = String(id || '').trim();
  if (!sessionId) return false;
  const timer = sessionSaveTimers.get(sessionId);
  if (timer) {
    clearTimeout(timer);
    sessionSaveTimers.delete(sessionId);
  }
  discardInFlightSave(sessionId);
  const existed = sessions.has(sessionId);
  deleteCachedSession(sessionId);
  return existed;
}

function pruneSessionCache(): void {
  const countPressure = sessions.size > SESSION_CACHE_MAX_ENTRIES;
  const bytePressure = sessionCacheEstimatedBytes > SESSION_CACHE_MAX_BYTES;
  const remeasureDue = sessionCacheDirty.size > 0
    && Date.now() - sessionCacheLastMeasuredAt >= SESSION_CACHE_REMEASURE_MIN_INTERVAL_MS;
  if (!countPressure && !bytePressure && !remeasureDue) return;
  refreshDirtySessionCacheWeights(countPressure || bytePressure);
  if (sessions.size <= SESSION_CACHE_MAX_ENTRIES && sessionCacheEstimatedBytes <= SESSION_CACHE_MAX_BYTES) return;
  const now = Date.now();
  const liveSessionIds = new Set(
    listLiveRuntimes()
      .map((runtime) => String(runtime.sessionId || '').trim())
      .filter(Boolean),
  );
  const candidates = [...sessions.entries()]
    .filter(([id, session]) => (
      !liveSessionIds.has(id)
      && !sessionSaveTimers.has(id)
      && !pendingSessionSnapshots.has(id)
      && !sessionMutationScopes.has(id)
      && now - Number(session.lastActiveAt || 0) >= SESSION_CACHE_IDLE_MS
    ))
    .sort((a, b) => Number(sessionCacheAccessAt.get(a[0]) || 0) - Number(sessionCacheAccessAt.get(b[0]) || 0));
  const targetEntries = Math.floor(SESSION_CACHE_MAX_ENTRIES * 0.9);
  const targetBytes = Math.floor(SESSION_CACHE_MAX_BYTES * 0.9);
  for (const [id] of candidates) {
    if (sessions.size <= targetEntries && sessionCacheEstimatedBytes <= targetBytes) break;
    deleteCachedSession(id);
  }
}

export function getSessionCacheStatus(): {
  loaded: number;
  maxEntries: number;
  idleMs: number;
  estimatedBytes: number;
  maxBytes: number;
  byteBudgetExceeded: boolean;
  estimateStale: boolean;
} {
  return {
    loaded: sessions.size,
    maxEntries: SESSION_CACHE_MAX_ENTRIES,
    idleMs: SESSION_CACHE_IDLE_MS,
    estimatedBytes: sessionCacheEstimatedBytes,
    maxBytes: SESSION_CACHE_MAX_BYTES,
    byteBudgetExceeded: sessionCacheEstimatedBytes > SESSION_CACHE_MAX_BYTES,
    estimateStale: sessionCacheDirty.size > 0,
  };
}

const SESSION_DIR = (() => {
  try {
    return path.join(getConfig().getConfigDir(), 'sessions');
  } catch {
    return path.join(process.cwd(), '.prometheus', 'sessions');
  }
})();

function ensureSessionDir(): void {
  if (!fs.existsSync(SESSION_DIR)) {
    fs.mkdirSync(SESSION_DIR, { recursive: true });
  }
}

/**
 * Return the durable session directory without exposing the mutable session
 * cache. Isolated read-only workers use this path to scan histories outside
 * the gateway event loop.
 */
export function getSessionStorageDirectory(): string {
  ensureSessionDir();
  return SESSION_DIR;
}

function sessionIndexPath(): string {
  return resolveConfinedStoragePath(SESSION_DIR, '_index.json', { label: 'session index' });
}

let scrubSecretsOnce: ((text: string) => string) | null = null;

function scrubPersistedText(value: string | undefined | null): string {
  const text = String(value || '');
  try {
    // Called for every trace row of every save: look the module up once.
    scrubSecretsOnce ??= require('../security/vault').scrubSecrets as (text: string) => string;
    return scrubSecretsOnce(text);
  } catch {
    return text;
  }
}

function scrubPersistedData(value: any): any {
  if (typeof value === 'string') return scrubPersistedText(value);
  if (Array.isArray(value)) return value.map((item) => scrubPersistedData(item));
  if (value && typeof value === 'object') {
    const out: Record<string, any> = {};
    for (const [key, entry] of Object.entries(value)) {
      out[key] = scrubPersistedData(entry);
    }
    return out;
  }
  return value;
}

function scrubMainChatGoal(goal: MainChatGoalState | null | undefined): MainChatGoalState | null | undefined {
  if (!goal) return goal;
  return {
    ...goal,
    goal: scrubPersistedText(goal.goal),
    lastReason: goal.lastReason ? scrubPersistedText(goal.lastReason) : goal.lastReason,
    nextStepDirective: goal.nextStepDirective ? scrubPersistedText(goal.nextStepDirective) : goal.nextStepDirective,
    lastQualityGrade: goal.lastQualityGrade ? scrubPersistedText(goal.lastQualityGrade) : goal.lastQualityGrade,
    lastUnresolvedIssues: Array.isArray(goal.lastUnresolvedIssues) ? goal.lastUnresolvedIssues.map(scrubPersistedText) : goal.lastUnresolvedIssues,
    lastMissingAcceptanceCriteria: Array.isArray(goal.lastMissingAcceptanceCriteria) ? goal.lastMissingAcceptanceCriteria.map(scrubPersistedText) : goal.lastMissingAcceptanceCriteria,
    lastVerificationGaps: Array.isArray(goal.lastVerificationGaps) ? goal.lastVerificationGaps.map(scrubPersistedText) : goal.lastVerificationGaps,
    lastEvidence: Array.isArray(goal.lastEvidence) ? goal.lastEvidence.map(scrubPersistedText) : goal.lastEvidence,
    blockedReason: goal.blockedReason ? scrubPersistedText(goal.blockedReason) : goal.blockedReason,
    pausedReason: goal.pausedReason ? scrubPersistedText(goal.pausedReason) : goal.pausedReason,
    failureReason: goal.failureReason ? scrubPersistedText(goal.failureReason) : goal.failureReason,
    progressSummary: goal.progressSummary ? scrubPersistedText(goal.progressSummary) : goal.progressSummary,
    requirementsLedger: Array.isArray(goal.requirementsLedger)
      ? goal.requirementsLedger.map((item) => ({ ...item, text: scrubPersistedText(item.text) }))
      : goal.requirementsLedger,
    pauseStartedAt: Number.isFinite(Number(goal.pauseStartedAt)) ? Number(goal.pauseStartedAt) : undefined,
    pausedMs: Number.isFinite(Number(goal.pausedMs)) ? Math.max(0, Math.floor(Number(goal.pausedMs))) : undefined,
    turnPlans: Array.isArray(goal.turnPlans)
      ? goal.turnPlans.map((plan) => ({
          ...plan,
          judgeReason: plan.judgeReason ? scrubPersistedText(plan.judgeReason) : plan.judgeReason,
          judgeDirective: plan.judgeDirective ? scrubPersistedText(plan.judgeDirective) : plan.judgeDirective,
          steps: Array.isArray(plan.steps)
            ? plan.steps.map((step) => ({
                ...step,
                text: scrubPersistedText(step.text),
                note: step.note ? scrubPersistedText(step.note) : step.note,
              }))
            : plan.steps,
        }))
      : goal.turnPlans,
    restartCheckpoint: goal.restartCheckpoint ? scrubPersistedData(goal.restartCheckpoint) : goal.restartCheckpoint,
    iterations: Array.isArray(goal.iterations) ? scrubPersistedData(goal.iterations) : goal.iterations,
    deniedActions: Array.isArray(goal.deniedActions)
      ? goal.deniedActions.map((item) => ({
          ...item,
          toolName: scrubPersistedText(item.toolName),
          category: scrubPersistedText(item.category),
          reason: scrubPersistedText(item.reason),
          safeAlternative: scrubPersistedText(item.safeAlternative),
        }))
      : goal.deniedActions,
  };
}

export function normalizeCreativeMode(input: any): CreativeMode | null {
  const mode = String(input || '').trim().toLowerCase();
  if (mode === 'design' || mode === 'image' || mode === 'canvas' || mode === 'video') {
    return mode as CreativeMode;
  }
  return null;
}

function normalizeCreativeReferenceAuthority(input: any): CreativeReferenceAuthority {
  const value = String(input || '').trim().toLowerCase();
  if (value === 'primary' || value === 'supporting' || value === 'secondary' || value === 'low' || value === 'unknown') {
    return value as CreativeReferenceAuthority;
  }
  return 'unknown';
}

function normalizeCreativeReferenceIntent(input: any): CreativeReferenceIntent {
  const value = String(input || '').trim().toLowerCase();
  if (value === 'style' || value === 'pacing' || value === 'structure' || value === 'content' || value === 'audio' || value === 'mixed') {
    return value as CreativeReferenceIntent;
  }
  return 'mixed';
}

function normalizeCreativeReferenceKind(input: any): CreativeReferenceRecord['kind'] {
  const value = String(input || '').trim().toLowerCase();
  if (value === 'image' || value === 'video' || value === 'audio' || value === 'other') return value;
  return 'other';
}

function normalizeCreativeReferenceRecord(input: any): CreativeReferenceRecord | null {
  const pathValue = typeof input?.path === 'string' && input.path.trim() ? input.path.trim() : null;
  const absPathValue = typeof input?.absPath === 'string' && input.absPath.trim()
    ? input.absPath.trim()
    : (typeof input?.abs_path === 'string' && input.abs_path.trim() ? input.abs_path.trim() : null);
  const sourceUrl = typeof input?.sourceUrl === 'string' && input.sourceUrl.trim()
    ? input.sourceUrl.trim()
    : (typeof input?.source_url === 'string' && input.source_url.trim() ? input.source_url.trim() : null);
  const seed = [
    pathValue,
    absPathValue,
    sourceUrl,
    input?.sourceTweetId || input?.source_tweet_id || '',
    Date.now(),
  ].filter(Boolean).join(':');
  const id = String(input?.id || `cref_${Buffer.from(seed || Math.random().toString()).toString('base64url').slice(0, 16)}`);
  const now = new Date().toISOString();
  const selectedFramesRaw = Array.isArray(input?.selectedFrames)
    ? input.selectedFrames
    : (Array.isArray(input?.selected_frames) ? input.selected_frames : []);
  return {
    id,
    sourceUrl,
    sourceType: (['x_post', 'web_fetch', 'manual', 'unknown'].includes(String(input?.sourceType || input?.source_type || ''))
      ? String(input?.sourceType || input?.source_type)
      : 'unknown') as CreativeReferenceRecord['sourceType'],
    sourceTweetId: input?.sourceTweetId || input?.source_tweet_id ? String(input?.sourceTweetId || input?.source_tweet_id) : null,
    sourceTweetLink: input?.sourceTweetLink || input?.source_tweet_link ? String(input?.sourceTweetLink || input?.source_tweet_link) : null,
    authority: normalizeCreativeReferenceAuthority(input?.authority),
    intent: normalizeCreativeReferenceIntent(input?.intent),
    kind: normalizeCreativeReferenceKind(input?.kind),
    path: pathValue,
    absPath: absPathValue,
    selectedFrames: selectedFramesRaw.map((value: any) => String(value || '').trim()).filter(Boolean).slice(0, 16),
    contactSheetPath: input?.contactSheetPath || input?.contact_sheet_path ? String(input?.contactSheetPath || input?.contact_sheet_path) : null,
    analysis: typeof input?.analysis === 'string' && input.analysis.trim() ? input.analysis.trim().slice(0, 2800) : null,
    transcript: typeof input?.transcript === 'string' && input.transcript.trim() ? input.transcript.trim().slice(0, 4000) : null,
    note: typeof input?.note === 'string' && input.note.trim() ? input.note.trim().slice(0, 1200) : null,
    createdAt: String(input?.createdAt || input?.created_at || now),
    updatedAt: String(input?.updatedAt || input?.updated_at || now),
  };
}

function normalizeCreativeReferences(input: any): CreativeReferenceRecord[] {
  if (!Array.isArray(input)) return [];
  return input
    .map(normalizeCreativeReferenceRecord)
    .filter((item): item is CreativeReferenceRecord => !!item)
    .slice(0, 120);
}

function normalizeTextArray(input: any, maxItems = 12, maxChars = 500): string[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const values = input
    .map((item) => String(item || '').replace(/\s+/g, ' ').trim().slice(0, maxChars))
    .filter(Boolean)
    .slice(0, maxItems);
  return values.length ? values : undefined;
}

function normalizeGoalPlanStepStatus(input: any): MainChatGoalPlanStepStatus {
  const value = String(input || '').trim().toLowerCase();
  if (value === 'in_progress' || value === 'done' || value === 'failed' || value === 'skipped') return value;
  return 'pending';
}

function normalizeGoalTurnPlanStatus(input: any): MainChatGoalTurnPlan['status'] {
  const value = String(input || '').trim().toLowerCase();
  if (value === 'planned' || value === 'in_progress' || value === 'complete' || value === 'incomplete' || value === 'blocked' || value === 'failed') {
    return value;
  }
  return 'planned';
}

function normalizeGoalTurnPlanSource(input: any): MainChatGoalTurnPlan['source'] {
  const value = String(input || '').trim().toLowerCase();
  if (value === 'declared' || value === 'tool_sequence' || value === 'preflight' || value === 'judge') return value;
  return 'unknown';
}

function normalizeMainChatGoalTurnPlans(input: any, now: number): MainChatGoalTurnPlan[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const plans = input
    .map((plan: any, planIndex: number): MainChatGoalTurnPlan | null => {
      if (!plan || typeof plan !== 'object') return null;
      const turnNumber = Math.max(1, Math.floor(Number(plan.turnNumber ?? plan.turn_number ?? planIndex + 1) || planIndex + 1));
      const steps = Array.isArray(plan.steps)
        ? plan.steps.map((step: any, stepIndex: number): MainChatGoalPlanStep | null => {
            const text = String(step?.text || step?.description || '').replace(/\s+/g, ' ').trim().slice(0, 240);
            if (!text) return null;
            return {
              id: String(step?.id || `g${turnNumber}_s${stepIndex + 1}`),
              text,
              status: normalizeGoalPlanStepStatus(step?.status),
              note: typeof step?.note === 'string' ? step.note.slice(0, 700) : undefined,
              updatedAt: Number.isFinite(Number(step?.updatedAt ?? step?.updated_at)) ? Number(step?.updatedAt ?? step?.updated_at) : undefined,
            };
          }).filter(Boolean) as MainChatGoalPlanStep[]
        : [];
      return {
        id: String(plan.id || `goal_turn_${turnNumber}`),
        turnNumber,
        status: normalizeGoalTurnPlanStatus(plan.status),
        source: normalizeGoalTurnPlanSource(plan.source),
        activeIndex: Number.isFinite(Number(plan.activeIndex ?? plan.active_index)) ? Number(plan.activeIndex ?? plan.active_index) : -1,
        startedAt: Number.isFinite(Number(plan.startedAt ?? plan.started_at)) ? Number(plan.startedAt ?? plan.started_at) : now,
        updatedAt: Number.isFinite(Number(plan.updatedAt ?? plan.updated_at)) ? Number(plan.updatedAt ?? plan.updated_at) : now,
        completedAt: Number.isFinite(Number(plan.completedAt ?? plan.completed_at)) ? Number(plan.completedAt ?? plan.completed_at) : undefined,
        judgeReason: typeof plan.judgeReason === 'string' ? plan.judgeReason : (typeof plan.judge_reason === 'string' ? plan.judge_reason : undefined),
        judgeDirective: typeof plan.judgeDirective === 'string' ? plan.judgeDirective : (typeof plan.judge_directive === 'string' ? plan.judge_directive : undefined),
        steps: steps.slice(0, 12),
      };
    })
    .filter(Boolean) as MainChatGoalTurnPlan[];
  return plans.length ? plans.slice(-50) : undefined;
}

function normalizeMainChatGoalRestartCheckpoint(input: any, now: number): MainChatGoalRestartCheckpoint | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const rawPhase = String(input.phase || 'interrupted').trim().toLowerCase();
  const phase: MainChatGoalRestartCheckpoint['phase'] = ['interrupted', 'crash_recovered', 'boot_finalized', 'resuming', 'complete'].includes(rawPhase)
    ? rawPhase as MainChatGoalRestartCheckpoint['phase']
    : 'interrupted';
  const list = (value: any) => Array.isArray(value)
    ? value.map((item) => String(item || '').trim()).filter(Boolean).slice(0, 50)
    : undefined;
  return {
    id: String(input.id || `goal_restart_${now}`),
    reason: String(input.reason || 'gateway_restart').slice(0, 240),
    phase,
    recoveryKind: input.recoveryKind === 'crash' || input.recovery_kind === 'crash'
      ? 'crash'
      : input.recoveryKind === 'planned' || input.recovery_kind === 'planned'
        ? 'planned'
        : undefined,
    turnNumber: Math.max(1, Math.floor(Number(input.turnNumber ?? input.turn_number ?? 1) || 1)),
    planId: String(input.planId || input.plan_id || '').trim() || undefined,
    activeStepIndex: Number.isFinite(Number(input.activeStepIndex ?? input.active_step_index)) ? Number(input.activeStepIndex ?? input.active_step_index) : undefined,
    runtimeStartedAt: Number.isFinite(Number(input.runtimeStartedAt ?? input.runtime_started_at)) ? Number(input.runtimeStartedAt ?? input.runtime_started_at) : undefined,
    devEditId: String(input.devEditId || input.dev_edit_id || '').trim() || undefined,
    affectedFiles: list(input.affectedFiles ?? input.affected_files),
    touchedFiles: list(input.touchedFiles ?? input.touched_files),
    changedSurfaces: list(input.changedSurfaces ?? input.changed_surfaces),
    verificationSummary: String(input.verificationSummary || input.verification_summary || '').trim().slice(0, 4000) || undefined,
    createdAt: Number.isFinite(Number(input.createdAt ?? input.created_at)) ? Number(input.createdAt ?? input.created_at) : now,
    recoveredAt: Number.isFinite(Number(input.recoveredAt ?? input.recovered_at)) ? Number(input.recoveredAt ?? input.recovered_at) : undefined,
    completedAt: Number.isFinite(Number(input.completedAt ?? input.completed_at)) ? Number(input.completedAt ?? input.completed_at) : undefined,
  };
}

function normalizeMainChatGoalIterations(input: any, now: number): MainChatGoalIteration[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const rows = input.map((item: any, index: number) => {
    if (!item || typeof item !== 'object') return null;
    const rawStatus = String(item.status || 'running').trim().toLowerCase();
    const status: MainChatGoalIteration['status'] = ['running', 'restarting', 'continued', 'judged', 'blocked', 'done', 'failed'].includes(rawStatus)
      ? rawStatus as MainChatGoalIteration['status']
      : 'running';
    const rawVerdict = String(item.verdict || '').trim().toLowerCase();
    const verdict = ['done', 'continue', 'blocked', 'failed'].includes(rawVerdict)
      ? rawVerdict as MainChatGoalIteration['verdict']
      : undefined;
    return {
      iterationNumber: Math.max(1, Math.floor(Number(item.iterationNumber ?? item.iteration_number ?? index + 1) || index + 1)),
      turnNumber: Math.max(1, Math.floor(Number(item.turnNumber ?? item.turn_number ?? index + 1) || index + 1)),
      status,
      startedAt: Number.isFinite(Number(item.startedAt ?? item.started_at)) ? Number(item.startedAt ?? item.started_at) : now,
      updatedAt: Number.isFinite(Number(item.updatedAt ?? item.updated_at)) ? Number(item.updatedAt ?? item.updated_at) : now,
      completedAt: Number.isFinite(Number(item.completedAt ?? item.completed_at)) ? Number(item.completedAt ?? item.completed_at) : undefined,
      restartCount: Math.max(0, Math.floor(Number(item.restartCount ?? item.restart_count ?? 0) || 0)),
      qualityGrade: String(item.qualityGrade || item.quality_grade || '').trim().slice(0, 12) || undefined,
      verdict,
      reason: String(item.reason || '').trim().slice(0, 1200) || undefined,
      directive: String(item.directive || '').trim().slice(0, 1200) || undefined,
      evidence: normalizeTextArray(item.evidence),
      unresolvedIssues: normalizeTextArray(item.unresolvedIssues ?? item.unresolved_issues),
      verificationGaps: normalizeTextArray(item.verificationGaps ?? item.verification_gaps),
    } as MainChatGoalIteration;
  }).filter(Boolean) as MainChatGoalIteration[];
  return rows.length ? rows.slice(-100) : undefined;
}

function normalizeMainChatGoal(input: any, sessionId: string): MainChatGoalState | null {
  if (!input || typeof input !== 'object') return null;
  const goal = String(input.goal || '').trim();
  if (!goal) return null;
  const rawStatus = String(input.status || 'active').trim().toLowerCase();
  const status: MainChatGoalStatus = (
    rawStatus === 'active'
    || rawStatus === 'restarting'
    || rawStatus === 'paused'
    || rawStatus === 'blocked'
    || rawStatus === 'done'
    || rawStatus === 'cleared'
    || rawStatus === 'failed'
  ) ? rawStatus : 'active';
  const now = Date.now();
  const deniedActionsRaw = Array.isArray(input.deniedActions)
    ? input.deniedActions
    : (Array.isArray(input.denied_actions) ? input.denied_actions : []);
  const deniedActions = deniedActionsRaw
    .map((item: any) => ({
      at: Number.isFinite(Number(item?.at)) ? Number(item.at) : now,
      toolName: String(item?.toolName || item?.tool_name || '').trim().slice(0, 120),
      category: String(item?.category || '').trim().slice(0, 120),
      reason: String(item?.reason || '').trim().slice(0, 600),
      safeAlternative: String(item?.safeAlternative || item?.safe_alternative || '').trim().slice(0, 600),
    }))
    .filter((item: any) => item.toolName || item.category || item.reason)
    .slice(-20);
  return {
    id: String(input.id || `goal_${now}_${Math.random().toString(16).slice(2, 8)}`),
    sessionId: String(input.sessionId || input.session_id || sessionId),
    goal,
    status,
    turnsUsed: Math.max(0, Math.floor(Number(input.turnsUsed ?? input.turns_used ?? 0) || 0)),
    goalSummaryTurn: Math.max(0, Math.floor(Number(input.goalSummaryTurn ?? input.goal_summary_turn ?? 0) || 0)),
    createdAt: Number.isFinite(Number(input.createdAt ?? input.created_at)) ? Number(input.createdAt ?? input.created_at) : now,
    updatedAt: Number.isFinite(Number(input.updatedAt ?? input.updated_at)) ? Number(input.updatedAt ?? input.updated_at) : now,
    lastTurnAt: Number.isFinite(Number(input.lastTurnAt ?? input.last_turn_at)) ? Number(input.lastTurnAt ?? input.last_turn_at) : undefined,
    completedAt: Number.isFinite(Number(input.completedAt ?? input.completed_at)) ? Number(input.completedAt ?? input.completed_at) : undefined,
    lastVerdict: ['done', 'stopped', 'continue', 'blocked', 'failed'].includes(String(input.lastVerdict || input.last_verdict || ''))
      ? String(input.lastVerdict || input.last_verdict) as MainChatGoalState['lastVerdict']
      : undefined,
    lastReason: typeof input.lastReason === 'string' ? input.lastReason : (typeof input.last_reason === 'string' ? input.last_reason : undefined),
    nextStepDirective: typeof input.nextStepDirective === 'string' ? input.nextStepDirective : (typeof input.next_step_directive === 'string' ? input.next_step_directive : undefined),
    lastQualityGrade: typeof input.lastQualityGrade === 'string' ? input.lastQualityGrade : (typeof input.last_quality_grade === 'string' ? input.last_quality_grade : undefined),
    lastUnresolvedIssues: normalizeTextArray(input.lastUnresolvedIssues ?? input.last_unresolved_issues),
    lastMissingAcceptanceCriteria: normalizeTextArray(input.lastMissingAcceptanceCriteria ?? input.last_missing_acceptance_criteria),
    lastVerificationGaps: normalizeTextArray(input.lastVerificationGaps ?? input.last_verification_gaps),
    completionRejections: Math.max(0, Math.floor(Number(input.completionRejections) || 0)),
    lastEvidence: normalizeTextArray(input.lastEvidence ?? input.last_evidence),
    blockedReason: typeof input.blockedReason === 'string' ? input.blockedReason : (typeof input.blocked_reason === 'string' ? input.blocked_reason : undefined),
    userStoppedAt: Number(input.userStoppedAt || input.user_stopped_at) || undefined,
    pausedReason: typeof input.pausedReason === 'string' ? input.pausedReason : (typeof input.paused_reason === 'string' ? input.paused_reason : undefined),
    failureReason: typeof input.failureReason === 'string' ? input.failureReason : (typeof input.failure_reason === 'string' ? input.failure_reason : undefined),
    progressSummary: typeof input.progressSummary === 'string' ? input.progressSummary : (typeof input.progress_summary === 'string' ? input.progress_summary : undefined),
    requirementsLedger: (Array.isArray(input.requirementsLedger) ? input.requirementsLedger : Array.isArray(input.requirements_ledger) ? input.requirements_ledger : [])
      .map((item: any, index: number) => ({
        id: String(item?.id || `requirement_${index}`).slice(0, 120),
        text: String(item?.text || item?.requirement || '').trim().slice(0, 2400),
        at: Number.isFinite(Number(item?.at)) ? Number(item.at) : now,
        source: String(item?.source || 'user').slice(0, 80) || undefined,
      })).filter((item: any) => item.text).slice(-80),
    pauseStartedAt: Number.isFinite(Number(input.pauseStartedAt ?? input.pause_started_at)) ? Number(input.pauseStartedAt ?? input.pause_started_at) : undefined,
    pausedMs: Number.isFinite(Number(input.pausedMs ?? input.paused_ms)) ? Math.max(0, Math.floor(Number(input.pausedMs ?? input.paused_ms))) : undefined,
    ...(input.persistentDeadlineAt !== undefined ? { persistentDeadlineAt: Number.isSafeInteger(input.persistentDeadlineAt) ? input.persistentDeadlineAt : 0 } : {}),
    turnPlans: normalizeMainChatGoalTurnPlans(input.turnPlans ?? input.turn_plans, now),
    restartCheckpoint: normalizeMainChatGoalRestartCheckpoint(input.restartCheckpoint ?? input.restart_checkpoint, now),
    iterations: normalizeMainChatGoalIterations(input.iterations, now),
    currentIteration: Math.max(0, Math.floor(Number(input.currentIteration ?? input.current_iteration ?? 0) || 0)),
    consecutiveNoProgressTurns: Math.max(0, Math.floor(Number(input.consecutiveNoProgressTurns ?? input.consecutive_no_progress_turns ?? 0) || 0)),
    deniedActions,
    lastSummaryAt: Number.isFinite(Number(input.lastSummaryAt ?? input.last_summary_at)) ? Number(input.lastSummaryAt ?? input.last_summary_at) : undefined,
    lastSummaryMessageIndex: Number.isFinite(Number(input.lastSummaryMessageIndex ?? input.last_summary_message_index))
      ? Math.max(0, Math.floor(Number(input.lastSummaryMessageIndex ?? input.last_summary_message_index)))
      : undefined,
    consecutiveJudgeFailures: Math.max(0, Math.floor(Number(input.consecutiveJudgeFailures ?? input.consecutive_judge_failures ?? 0) || 0)),
    consecutiveRuntimeFailures: Math.max(0, Math.floor(Number(input.consecutiveRuntimeFailures ?? input.consecutive_runtime_failures ?? 0) || 0)),
  };
}

export function normalizeMainChatGoalHistory(input: any, sessionId: string): MainChatGoalState[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  return input
    .map((item) => normalizeMainChatGoal(item, sessionId))
    .filter((item): item is MainChatGoalState => !!item)
    .filter((item) => {
      if (seen.has(item.id)) return false;
      seen.add(item.id);
      return true;
    })
    .slice(-200);
}

export function getSessionPath(id: string): string {
  return storageFilePath(SESSION_DIR, id, '.json', 'session id');
}

function defaultSessionIndex(): SessionIndex {
  return { summaries: {}, updatedAt: Date.now() };
}

function normalizeSessionOriginSummary(input: any, fallbackChannel?: Session['channel']): SessionOriginSummary | undefined {
  const raw = input && typeof input === 'object' ? input : {};
  const rawChannel = String(raw.channel || fallbackChannel || '').trim().toLowerCase();
  const channel = rawChannel === 'terminal' || rawChannel === 'telegram' || rawChannel === 'web'
    || rawChannel === 'mobile' || rawChannel === 'voice_room' || rawChannel === 'discord'
    || rawChannel === 'whatsapp' || rawChannel === 'system'
    ? rawChannel as TurnOrigin['channel']
    : undefined;
  if (!channel) return undefined;
  const optional = (value: unknown, max = 120): string | undefined => {
    const text = String(value ?? '').replace(/\s+/g, ' ').trim();
    return text ? text.slice(0, max) : undefined;
  };
  return {
    channel,
    surface: optional(raw.surface),
    device: optional(raw.device),
    label: optional(raw.label),
  };
}

function getLatestSessionOrigin(history: any[], fallbackChannel?: Session['channel']): SessionOriginSummary | undefined {
  const source = Array.isArray(history) ? history : [];
  // The latest user turn describes the person/surface currently talking to
  // Prometheus. Fall back to an assistant/delivery turn only for old history.
  for (const role of ['user', 'assistant']) {
    for (let i = source.length - 1; i >= 0; i--) {
      const message = source[i];
      if (!message || message.role !== role || !isSummaryTimelineMessage(message)) continue;
      const origin = normalizeSessionOriginSummary(message.origin || { channel: message.channel });
      if (origin) return origin;
    }
  }
  return normalizeSessionOriginSummary(undefined, fallbackChannel);
}

function normalizeSessionSummary(input: any): SessionSummary | null {
  const id = String(input?.id || '').trim();
  if (!isSafeStorageId(id)) return null;
  if (INTERNAL_SESSION_ID_RE.test(id)) return null;
  const createdAt = Number(input?.createdAt);
  const lastActiveAt = Number(input?.lastActiveAt);
  const messageCount = Number(input?.messageCount);
  const channel = input?.channel === 'terminal'
    || input?.channel === 'telegram'
    || input?.channel === 'mobile'
    || input?.channel === 'voice_room'
    || input?.channel === 'discord'
    || input?.channel === 'whatsapp'
    || input?.channel === 'system'
    ? input.channel
    : inferChannelFromSessionId(id);
  return {
    id,
    channel,
    createdAt: Number.isFinite(createdAt) ? createdAt : Date.now(),
    lastActiveAt: Number.isFinite(lastActiveAt) ? lastActiveAt : Date.now(),
    lastMessageAt: Number.isFinite(Number(input?.lastMessageAt)) ? Number(input.lastMessageAt) : undefined,
    lastAssistantAt: Number.isFinite(Number(input?.lastAssistantAt)) ? Number(input.lastAssistantAt) : undefined,
    pinnedAt: Number.isFinite(Number(input?.pinnedAt)) && Number(input.pinnedAt) > 0 ? Number(input.pinnedAt) : undefined,
    sidebarOrder: normalizeSidebarOrder(input?.sidebarOrder),
    settledAt: Number.isFinite(Number(input?.settledAt)) && Number(input.settledAt) > 0 ? Number(input.settledAt) : undefined,
    settled: input?.settled === true || (Number.isFinite(Number(input?.settledAt)) && Number(input.settledAt) > 0),
    mobileLastReadAt: Number.isFinite(Number(input?.mobileLastReadAt)) ? Number(input.mobileLastReadAt) : undefined,
    mobileUnread: input?.mobileUnread === true,
    snooze: normalizeSessionSnooze(input?.snooze),
    activeRun: input?.activeRun === true,
    messageCount: Number.isFinite(messageCount) ? Math.max(0, Math.floor(messageCount)) : 0,
    title: String(input?.title || '(empty)').slice(0, 60) || '(empty)',
    preview: String(input?.preview || input?.title || '(empty)').slice(0, 60) || '(empty)',
    // Older indexes did not persist origin metadata. Preserve the compact
    // index fast path by falling back to the known session channel instead of
    // forcing a full transcript-corpus rebuild during the first list request.
    lastOrigin: normalizeSessionOriginSummary(input?.lastOrigin, channel),
    resumeChannel: input.resumeChannel === null || isResumeChannel(input.resumeChannel) ? input.resumeChannel : undefined,
    creativeMode: normalizeCreativeMode(input?.creativeMode),
    canvasProjectRoot: typeof input?.canvasProjectRoot === 'string' && input.canvasProjectRoot.trim()
      ? input.canvasProjectRoot
      : null,
    canvasProjectLabel: typeof input?.canvasProjectLabel === 'string' && input.canvasProjectLabel.trim()
      ? input.canvasProjectLabel
      : null,
    canvasProjectLink: normalizeCanvasProjectLink(input?.canvasProjectLink),
    // The index writers emit the goal and import provenance; dropping them here
    // erased both from every row on the next whole-index save.
    mainChatGoal: normalizeOptionalIndexField(() => normalizeMainChatGoal(input?.mainChatGoal, id), null),
    chatModelRoute: normalizeChatModelRoute(input?.chatModelRoute),
    // Rows from an older derivation read as not computed so the index rehydrates them once.
    lastModel: Number(input?.lastModelVersion) === SESSION_LAST_MODEL_VERSION ? normalizeSessionModelRef(input?.lastModel) : undefined,
    lastModelVersion: SESSION_LAST_MODEL_VERSION,
    voiceRoom: input?.voiceRoom && typeof input.voiceRoom === 'object' ? input.voiceRoom as VoiceRoomMetadata : null,
    externalImport: normalizeOptionalIndexField(() => normalizeExternalImportSummary(input?.externalImport), undefined),
    externalAgent: normalizeExternalAgentSummary(input?.externalAgent),
    computer: normalizeSessionComputer(input?.computer),
  };
}

function loadSessionIndex(): SessionIndex {
  if (sessionIndexCache) return sessionIndexCache;
  const p = sessionIndexPath();
  if (!fs.existsSync(p)) {
    sessionIndexCache = defaultSessionIndex();
    return sessionIndexCache;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf-8')) as any;
    const summaries: Record<string, SessionSummary> = {};
    if (parsed?.summaries && typeof parsed.summaries === 'object') {
      for (const [id, raw] of Object.entries(parsed.summaries)) {
        const normalized = normalizeSessionSummary({ ...(raw as any), id });
        if (normalized) summaries[normalized.id] = normalized;
      }
    }
    try {
      sessionIndexDiskMtimeMs = fs.statSync(p).mtimeMs;
    } catch {
      sessionIndexDiskMtimeMs = 0;
    }
    sessionIndexCache = {
      summaries,
      updatedAt: Number.isFinite(Number(parsed?.updatedAt)) ? Number(parsed.updatedAt) : Date.now(),
    };
    return sessionIndexCache;
  } catch (err) {
    // A torn index used to be replaced in memory and then overwritten on the
    // next save, silently dropping every session summary. Keep a copy.
    quarantineCorruptStateFile(p, 'session-index', err);
    sessionIndexCache = defaultSessionIndex();
    return sessionIndexCache;
  }
}

function saveSessionIndex(index: SessionIndex): void {
  ensureSessionDir();
  index.updatedAt = Date.now();
  sessionIndexCache = index;
  sessionIndexRevision += 1;
  // Atomic: a crash mid-write must not truncate the index.
  writeFileAtomicSync(sessionIndexPath(), JSON.stringify(index, null, 2));
}

function normalizeChatModelRoute(input: any): ChatModelRoute | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const providerId = String(input.providerId || input.provider || '').trim();
  const model = String(input.model || '').trim();
  if (!providerId || !model) return undefined;
  const reasoningEffort = String(input.reasoningEffort || input.reasoning_effort || '').trim();
  const hasSpeed = Object.prototype.hasOwnProperty.call(input, 'speed');
  const speed = hasSpeed ? normalizeSpeed(providerId, model, input.speed) : undefined;
  const accountId = String(input.accountId || input.account_id || '').trim();
  return {
    version: 1,
    providerId,
    model,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(speed ? { speed } : {}),
    ...(accountId ? { accountId } : {}),
    updatedAt: Number.isFinite(Number(input.updatedAt)) ? Number(input.updatedAt) : Date.now(),
  };
}

function normalizeSidebarOrder(input: any): number | undefined {
  const value = Number(input);
  if (!Number.isFinite(value)) return undefined;
  return Math.max(Number.MIN_SAFE_INTEGER, Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(value)));
}

function normalizeExternalAgentSummary(input: any): ExternalAgentSummary | undefined {
  if (!input || typeof input !== 'object' || !isExternalAgentId(input.agentId)) return undefined;
  const cwd = String(input.cwd || '').trim().slice(0, 1000);
  const last = String(input.lastTurnStatus || '');
  return {
    agentId: input.agentId,
    cwd,
    hasUpstream: input.hasUpstream === true,
    ...(['completed', 'interrupted', 'failed'].includes(last) ? { lastTurnStatus: last as 'completed' | 'interrupted' | 'failed' } : {}),
  };
}


function isCommandTitleText(value: any): boolean {
  const text = String(value || '').trim();
  return /^\/[a-z][\w-]*(?:@\w+)?(?:\s|$)/i.test(text);
}

function isSessionTitleCommandMessage(msg: any): boolean {
  if (!msg || msg.role !== 'user') return false;
  return isCommandTitleText(msg.content);
}

function normalizeSessionTitleText(value: any): string {
  return String(value || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[#*_~>[\]()"']/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isGreetingOnlySessionMessage(text: string): boolean {
  const t = String(text || '').trim().toLowerCase();
  if (!t) return true;
  return /^(?:hey|hi|hello|yo|sup|gm|good\s+(?:morning|afternoon|evening)|howdy|hiya|heya|thanks|thank you|ok|okay|cool|nice|great|test|testing|new chat|greeting)[\s!.,-]*(?:prom|prometheus)?[\s!.,-]*(?:how(?:'|’)s it going\??|what(?:'|’)s up\??)?$/i.test(t);
}

function titleCaseSessionWord(word: string, index: number): string {
  const lower = String(word || '').toLowerCase();
  const keepLower = new Set(['a', 'an', 'and', 'as', 'at', 'by', 'for', 'from', 'in', 'into', 'of', 'on', 'or', 'the', 'to', 'via', 'with']);
  const upper = new Set(['ai', 'api', 'ci', 'css', 'html', 'ui', 'ux', 'llm', 'mcp', 'pwa', 'qr', 'sms', 'seo']);
  if (upper.has(lower)) return lower.toUpperCase();
  if (index > 0 && keepLower.has(lower)) return lower;
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

function polishSessionTitle(raw: string): string {
  let text = normalizeSessionTitleText(raw)
    .replace(/^(?:please\s+)?(?:can|could|would)\s+you\s+/i, '')
    .replace(/^(?:please\s+)?(?:can|could|would)\s+we\s+/i, '')
    .replace(/^(?:please\s+)?(?:help\s+me\s+|help\s+us\s+|help\s+)/i, '')
    .replace(/^(?:please\s+)?(?:look\s+into|check\s+out|take\s+a\s+look\s+at|investigate|review|fix|update|add|create|make|build|implement|debug)\s+/i, (match) => {
      const verb = match.replace(/please\s+/i, '').trim();
      return `${verb.replace(/\s+/g, ' ')} `;
    })
    .replace(/\b(?:please|pls|thanks|thank you)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  text = text
    .replace(/\b(?:i think|maybe|kind of|sort of|basically|actually)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const words = text.split(/\s+/).filter(Boolean);
  const stopAt = words.findIndex((word, index) => index >= 3 && /^(?:because|where|while|when|after|before|so|and|but|however)$/i.test(word));
  const kept = (stopAt > 0 ? words.slice(0, stopAt) : words).slice(0, 7);
  const title = kept.map(titleCaseSessionWord).join(' ').replace(/[.,:;!?-]+$/g, '').trim();
  return title.length > 56 ? `${title.slice(0, 53).trim()}...` : title;
}

export function getSessionTitleFromHistory(history: any[]): string {
  const earlyUsers = (Array.isArray(history) ? history : [])
    .filter((msg) => msg?.role === 'user' && !isSessionTitleCommandMessage(msg))
    .slice(0, 3);
  const candidate = earlyUsers
    .map((msg) => normalizeSessionTitleText(msg?.content))
    .find((text) => text.length >= 8 && !isGreetingOnlySessionMessage(text));
  return candidate ? polishSessionTitle(candidate) || 'New chat' : 'New chat';
}

function shouldLockExistingSessionTitle(title: any): boolean {
  const current = String(title || '').trim();
  return !!current && current !== 'New chat' && !isCommandTitleText(current) && !isGreetingOnlySessionMessage(current);
}

function applyAutoSessionTitleOnce(session: Session): void {
  if (!session || session.autoTitleLocked === true) return;
  if (shouldLockExistingSessionTitle(session.title)) return;
  const nextTitle = getSessionTitleFromHistory(session.history);
  if (!nextTitle || nextTitle === 'New chat') return;
  session.title = nextTitle;
}

export function getSessionDisplayTitle(session: Pick<Session, 'title' | 'history'>): string {
  const current = String(session?.title || '').trim();
  return current || getSessionTitleFromHistory(session?.history || []);
}

function isSummaryTimelineMessage(msg: any): boolean {
  if (msg && isCompactRow(msg)) return false;
  const content = String(msg?.content || '').trim();
  if (!content) return false;
  if (content === PRE_COMPACTION_SUMMARY_PROMPT) return false;
  if (isMemoryFlushPrompt(content)) return false;
  if (/^\[(?:Rolling context summary|Compacted context summary|Active goal progress summary)\]/i.test(content)) return false;
  return msg?.role === 'user' || msg?.role === 'assistant';
}

function getLastMessageTimestamp(history: any[]): number | undefined {
  if (!Array.isArray(history)) return undefined;
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i];
    if (!isSummaryTimelineMessage(msg)) continue;
    const ts = Number(msg.timestamp || 0);
    return Number.isFinite(ts) && ts > 0 ? ts : Date.now();
  }
  return undefined;
}

function getLastMessagePreview(history: any[], max = 220): string {
  if (!Array.isArray(history)) return '';
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const msg = history[i];
    if (!isSummaryTimelineMessage(msg)) continue;
    const raw = typeof msg?.content === 'string'
      ? msg.content
      : (msg?.content == null ? '' : JSON.stringify(msg.content));
    const text = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    return text.length > max ? `${text.slice(0, Math.max(1, max - 3))}...` : text;
  }
  return '';
}

function getMobileUnreadState(lastAssistantAt: number | undefined, mobileLastReadAt: number | undefined): boolean {
  const assistantAt = Number(lastAssistantAt || 0);
  if (!Number.isFinite(assistantAt) || assistantAt <= 0) return false;
  const readAt = Number(mobileLastReadAt || 0);
  return !Number.isFinite(readAt) || readAt < assistantAt;
}

function buildSessionSummary(session: Session): SessionSummary {
  if (INTERNAL_SESSION_ID_RE.test(session.id)) {
    return {
      id: session.id,
      channel: 'system',
      createdAt: Number(session.createdAt || Date.now()),
      lastActiveAt: Number(session.lastActiveAt || Date.now()),
      lastAssistantAt: undefined,
      pinnedAt: undefined,
      settledAt: undefined,
      settled: false,
      mobileLastReadAt: undefined,
      mobileUnread: false,
      activeRun: false,
      messageCount: 0,
      title: '(internal)',
      preview: '(internal)',
      creativeMode: null,
      canvasProjectRoot: null,
      canvasProjectLabel: null,
      canvasProjectLink: null,
      mainChatGoal: null,
    };
  }
  const title = getSessionDisplayTitle(session);
  const lastMessageAt = getLastMessageTimestamp(session.history);
  const lastAssistantAt = getLastAssistantTimestamp(session.history);
  const preview = getLastMessagePreview(session.history) || title;
  const channel = session.channel || inferChannelFromSessionId(session.id);
  const mobileLastReadAt = Number.isFinite(Number(session.mobileLastReadAt)) ? Number(session.mobileLastReadAt) : undefined;
  return {
    id: session.id,
    channel,
    createdAt: Number(session.createdAt || Date.now()),
    lastActiveAt: Number(session.lastActiveAt || Date.now()),
    lastMessageAt,
    lastAssistantAt,
    pinnedAt: Number.isFinite(Number(session.pinnedAt)) && Number(session.pinnedAt) > 0 ? Number(session.pinnedAt) : undefined,
    sidebarOrder: normalizeSidebarOrder(session.sidebarOrder),
    settledAt: Number.isFinite(Number(session.settledAt)) && Number(session.settledAt) > 0 ? Number(session.settledAt) : undefined,
    settled: Number.isFinite(Number(session.settledAt)) && Number(session.settledAt) > 0,
    mobileLastReadAt,
    mobileUnread: getMobileUnreadState(lastAssistantAt, mobileLastReadAt),
    snooze: normalizeSessionSnooze(session.snooze),
    activeRun: false,
    messageCount: Array.isArray(session.history) ? session.history.length : 0,
    title,
    preview,
    lastOrigin: getLatestSessionOrigin(session.history, channel),
    resumeChannel: persistedResumeChannel(session.id, session.channel, session.history),
    creativeMode: session.creativeMode || null,
    canvasProjectRoot: session.canvasProjectRoot || null,
    canvasProjectLabel: session.canvasProjectLabel || null,
    canvasProjectLink: normalizeCanvasProjectLink(session.canvasProjectLink),
    mainChatGoal: session.mainChatGoal || null,
    chatModelRoute: normalizeChatModelRoute(session.chatModelRoute),
    lastModel: getLastAssistantModel(session.history),
    lastModelVersion: SESSION_LAST_MODEL_VERSION,
    voiceRoom: session.voiceRoom || null,
    externalImport: session.externalImport
      ? {
          version: 1,
          source: session.externalImport.source,
          continuation: 'prometheus',
          sourceResume: 'unsupported',
          importedAt: session.externalImport.importedAt,
        }
      : undefined,
    externalAgent: session.externalImport ? undefined : summarizeExternalAgentBinding(session.externalAgent),
    computer: normalizeSessionComputer(session.computer),
  };
}

function updateSessionSummaryInMemory(session: Session): SessionIndex {
  const index = loadSessionIndex();
  const summary = buildSessionSummary(session);
  const shouldIndex = summary.messageCount > 0 || !!summary.pinnedAt || !!summary.voiceRoom;
  if (shouldIndex) {
    index.summaries[summary.id] = summary;
  } else {
    delete index.summaries[summary.id];
  }
  index.updatedAt = Date.now();
  sessionIndexCache = index;
  return index;
}

export function indexTransferredChats(ids: string[]): void {
  for (const id of ids) {
    if (!sessionExists(id)) throw new Error('Missing transferred chat');
    updateSessionSummaryInMemory(getSession(id));
  }
  if (ids.length) saveSessionIndex(loadSessionIndex());
}

function upsertSessionSummary(session: Session): void {
  const index = updateSessionSummaryInMemory(session);
  saveSessionIndex(index);
}

function removeSessionSummary(id: string): boolean {
  const index = loadSessionIndex();
  if (!index.summaries[id]) return false;
  delete index.summaries[id];
  saveSessionIndex(index);
  return true;
}

function buildSessionSummaryFromFile(sessionId: string): SessionSummary | null {
  if (!isSafeStorageId(sessionId)) return null;
  if (INTERNAL_SESSION_ID_RE.test(sessionId)) return null;
  const filePath = getSessionPath(sessionId);
  if (!fs.existsSync(filePath)) return null;
  try {
    return buildSessionSummaryFromData(sessionId, JSON.parse(fs.readFileSync(filePath, 'utf-8')));
  } catch {
    return null;
  }
}

function buildSessionSummaryFromData(sessionId: string, data: any): SessionSummary | null {
  if (!isSafeStorageId(sessionId)) return null;
  if (INTERNAL_SESSION_ID_RE.test(sessionId)) return null;
  try {
    const history = Array.isArray(data?.history) ? data.history : [];
    const title = String(data?.title || '').trim() || getSessionTitleFromHistory(history);
    const lastMessageAt = getLastMessageTimestamp(history);
    const lastAssistantAt = getLastAssistantTimestamp(history);
    const preview = getLastMessagePreview(history) || title;
    const mobileLastReadAt = Number.isFinite(Number(data?.mobileLastReadAt)) ? Number(data.mobileLastReadAt) : undefined;
    const settledAt = Number.isFinite(Number(data?.settledAt)) && Number(data.settledAt) > 0 ? Number(data.settledAt) : undefined;
    const channel = data?.channel === 'terminal'
      || data?.channel === 'telegram'
      || data?.channel === 'mobile'
      || data?.channel === 'voice_room'
      || data?.channel === 'discord'
      || data?.channel === 'whatsapp'
      || data?.channel === 'system'
      ? data.channel
      : inferChannelFromSessionId(sessionId);
    return {
      id: sessionId,
      channel,
      createdAt: Number.isFinite(Number(data?.createdAt)) ? Number(data.createdAt) : Date.now(),
      lastActiveAt: Number.isFinite(Number(data?.lastActiveAt)) ? Number(data.lastActiveAt) : Date.now(),
      lastMessageAt,
      lastAssistantAt,
      pinnedAt: Number.isFinite(Number(data?.pinnedAt)) && Number(data.pinnedAt) > 0 ? Number(data.pinnedAt) : undefined,
      sidebarOrder: pickStoredSidebarOrder(loadSessionIndex().summaries[sessionId]?.sidebarOrder, data?.sidebarOrder),
      settledAt,
      settled: !!settledAt,
      mobileLastReadAt,
      mobileUnread: getMobileUnreadState(lastAssistantAt, mobileLastReadAt),
      snooze: normalizeSessionSnooze(data?.snooze),
      activeRun: false,
      messageCount: history.length,
      title,
      preview,
      lastOrigin: getLatestSessionOrigin(history, channel),
      resumeChannel: persistedResumeChannel(sessionId, data?.channel || channel, history),
      creativeMode: normalizeCreativeMode(data?.creativeMode),
      canvasProjectRoot: typeof data?.canvasProjectRoot === 'string' && data.canvasProjectRoot.trim()
        ? data.canvasProjectRoot
        : null,
      canvasProjectLabel: typeof data?.canvasProjectLabel === 'string' && data.canvasProjectLabel.trim()
        ? data.canvasProjectLabel
        : null,
      canvasProjectLink: normalizeCanvasProjectLink(data?.canvasProjectLink),
      mainChatGoal: normalizeMainChatGoal(data?.mainChatGoal, sessionId),
      chatModelRoute: normalizeChatModelRoute(data?.chatModelRoute),
      lastModel: getLastAssistantModel(history),
      lastModelVersion: SESSION_LAST_MODEL_VERSION,
      voiceRoom: data?.voiceRoom && typeof data.voiceRoom === 'object' ? data.voiceRoom as VoiceRoomMetadata : null,
      externalImport: normalizeExternalImport(data?.externalImport),
      externalAgent: data?.externalImport ? undefined : summarizeExternalAgentBinding(normalizeExternalAgentBinding(data?.externalAgent)),
      computer: normalizeSessionComputer(data?.computer),
    };
  } catch {
    return null;
  }
}

function rebuildSessionIndex(): SessionIndex {
  ensureSessionDir();
  const index = defaultSessionIndex();
  const files = fs.readdirSync(SESSION_DIR).filter((f) => f.endsWith('.json') && f !== '_index.json');
  for (const file of files) {
    const sessionId = file.slice(0, -5);
    if (!isSafeStorageId(sessionId)) continue;
    const summary = buildSessionSummaryFromFile(sessionId);
    if (summary && (summary.messageCount > 0 || !!summary.pinnedAt || !!summary.voiceRoom)) {
      index.summaries[summary.id] = summary;
    }
  }
  saveSessionIndex(index);
  return index;
}

let sessionIndexRepairPromise: Promise<void> | null = null;

function isStaleIndexedSummary(summary: SessionSummary): boolean {
  if (isCommandTitleText(summary.title)) return true;
  if (!(summary.messageCount > 0)) return false;
  const preview = String(summary.preview || '').trim();
  return summary.resumeChannel === undefined || summary.lastModel === undefined
    || !summary.lastMessageAt
    || !preview
    // Legacy rows copied the title into the preview. A one-message chat
    // legitimately matches once both are cut to 60 chars on load, so that
    // alone must not count as stale (it used to force a rebuild every boot).
    || (summary.messageCount > 1 && preview === String(summary.title || '').trim());
}

function shouldIndexSummary(summary: SessionSummary): boolean {
  return summary.messageCount > 0 || !!summary.pinnedAt || !!summary.voiceRoom;
}

function scheduleSessionIndexReconcile(index: SessionIndex): void {
  if (sessionIndexRepairPromise) return;
  const staleIds = Object.values(index.summaries).filter(isStaleIndexedSummary).map((summary) => summary.id);
  sessionIndexRepairPromise = reconcileSessionIndex(staleIds, sessionIndexDiskMtimeMs)
    .catch((err) => {
      console.warn('[Session] Background session index reconcile failed:', err);
    })
    .finally(() => {
      sessionIndexRepairPromise = null;
    });
}

const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Summary for one chat without blocking: in-memory session first, else an async file read. */
async function readSessionSummaryAsync(id: string): Promise<SessionSummary | null> {
  const cached = sessions.get(id);
  if (cached) return buildSessionSummary(cached);
  let raw: string;
  try {
    raw = await fs.promises.readFile(getSessionPath(id), 'utf-8');
  } catch {
    return null;
  }
  try {
    return buildSessionSummaryFromData(id, JSON.parse(raw));
  } catch {
    return null;
  }
}

/**
 * Background index reconcile, one transcript at a time with event-loop yields:
 * 1. Rehydrate only the stale rows. A row rewritten by a live save while its
 *    file was being read is left alone (that write is newer). Rows whose
 *    transcript is missing or unreadable are kept as-is.
 * 2. Re-add chats whose transcript is newer than the index we loaded but have
 *    no row (a crash between the transcript and index renames). Older
 *    unindexed files (empty chats) are skipped by mtime, never read.
 * The final index write waits until the snapshot drain is idle, then saves
 * synchronously, so no in-flight async index rename can overwrite it.
 */
async function reconcileSessionIndex(staleIds: string[], indexMtimeMs: number): Promise<void> {
  let changed = false;
  for (const id of staleIds) {
    await yieldToEventLoop();
    const before = loadSessionIndex().summaries[id];
    if (!before) continue;
    const summary = await readSessionSummaryAsync(id);
    if (!summary) continue;
    const current = loadSessionIndex();
    if (current.summaries[id] !== before) continue;
    if (shouldIndexSummary(summary)) {
      current.summaries[id] = { ...summary, sidebarOrder: summary.sidebarOrder ?? before.sidebarOrder };
    } else {
      delete current.summaries[id];
    }
    changed = true;
  }

  if (indexMtimeMs > 0) {
    let names: string[] = [];
    try {
      names = await fs.promises.readdir(SESSION_DIR);
    } catch {
      names = [];
    }
    for (const name of names) {
      if (!name.endsWith('.json') || name === '_index.json') continue;
      const id = name.slice(0, -5);
      if (!isSafeStorageId(id) || INTERNAL_SESSION_ID_RE.test(id)) continue;
      if (loadSessionIndex().summaries[id]) continue;
      let mtimeMs = 0;
      try {
        // One stat per file. The confined-path check costs eight synchronous
        // calls, for hundreds of files that are almost all skipped below; the
        // few that changed still go through it when they are read.
        const stat = await fs.promises.lstat(path.join(SESSION_DIR, name));
        if (!stat.isFile()) continue;
        mtimeMs = stat.mtimeMs;
      } catch {
        continue;
      }
      if (mtimeMs <= indexMtimeMs) continue;
      const summary = await readSessionSummaryAsync(id);
      if (!summary || !shouldIndexSummary(summary)) continue;
      const current = loadSessionIndex();
      if (current.summaries[id]) continue; // a live save indexed it meanwhile
      current.summaries[id] = summary;
      changed = true;
    }
  }

  if (!changed) return;
  while (sessionSnapshotDrainActive || sessionSnapshotDrainScheduled || pendingSessionSnapshots.size) {
    await new Promise<void>((resolve) => sessionPersistenceIdleWaiters.add(resolve));
  }
  saveSessionIndex(loadSessionIndex());
}

/** Resolves once any in-flight background index repair has finished. */
export function waitForSessionIndexRepair(): Promise<void> {
  return sessionIndexRepairPromise || Promise.resolve();
}

const DOT_SESSION_ID_RE = /^dot_[A-Za-z0-9]+$/;

function getSortedSessionSummaries(
  channel?: Session['channel'],
  includeAutomated?: boolean,
  scope?: SessionListOptions['scope'],
  state: SessionListOptions['state'] = 'active',
  pinnedOnly = false,
  scheduleRepair = true,
): SessionSummary[] {
  ensureSessionDir();
  let index = loadSessionIndex();
  // Callers that only need the in-memory index (sidebar reorder) pass
  // scheduleRepair=false so they never start the transcript-wide repair.
  if (!sessionIndexRepairCheckAttempted && scheduleRepair) {
    const hasSessionFiles = fs.readdirSync(SESSION_DIR).some((f) => f.endsWith('.json') && f !== '_index.json');
    if (hasSessionFiles) {
      sessionIndexRepairCheckAttempted = true;
      if (Object.keys(index.summaries).length === 0) {
        // No usable index at all (missing/corrupt): a synchronous rebuild is
        // the only way this request can return any chats.
        index = rebuildSessionIndex();
      } else {
        // Never rebuild the whole transcript corpus on the request path for a
        // handful of stale rows. On large installs that is a 20s+ synchronous
        // read that stalls boot past the supervisor health probe; a row whose
        // preview legitimately starts with its title used to retrigger it on
        // every boot. Stale rows are rehydrated individually in the background.
        scheduleSessionIndexReconcile(index);
      }
    }
  }
  // Automated sessions remain system-owned on disk. Callers can opt into
  // projecting them into either first-party main-chat list without mutating
  // their durable channel or affecting connector/CLI channel lists.
  const unifiedScope = scope === 'all';
  const admitAutomated = includeAutomated === true && (unifiedScope || channel === 'web' || channel === 'mobile');
  // A dot's chat (dot_<room>) is listed only while OpenAI Dots is on. Turning it off keeps
  // the chat on disk; turning it back on lists it again. Read lazily: most lists have none.
  let dotsListed: boolean | undefined;
  const listDot = (id: string) => {
    if (!DOT_SESSION_ID_RE.test(id)) return true;
    if (dotsListed === undefined) dotsListed = getExternalAgentEntry('openai-dots').enabled === true;
    return dotsListed;
  };
  return Object.values(index.summaries)
    .filter((summary) => !INTERNAL_SESSION_ID_RE.test(summary.id))
    .filter((summary) => listDot(summary.id))
    .filter((summary) => {
      if (unifiedScope) {
        return summary.channel !== 'system' || (admitAutomated && /^auto_/i.test(summary.id));
      }
      if (!channel) return true;
      if (summary.channel === channel) return true;
      return admitAutomated && summary.channel === 'system' && /^auto_/i.test(summary.id);
    })
    .filter((summary) => state === 'all' || (state === 'settled' ? summary.settled === true : summary.settled !== true))
    .filter((summary) => !pinnedOnly || Number(summary.pinnedAt || 0) > 0)
    .filter((summary) => summary.messageCount > 0 || !!summary.pinnedAt)
    .sort((a, b) => {
      const rankDelta = sessionSidebarRank(b) - sessionSidebarRank(a);
      if (rankDelta) return rankDelta;
      const aPinned = Number(a.pinnedAt || 0);
      const bPinned = Number(b.pinnedAt || 0);
      if (!!aPinned !== !!bPinned) return bPinned ? 1 : -1;
      if (aPinned && bPinned && aPinned !== bPinned) return bPinned - aPinned;
      return Number(b.lastMessageAt || b.lastActiveAt || b.createdAt || 0)
        - Number(a.lastMessageAt || a.lastActiveAt || a.createdAt || 0);
    });
}

/** Cheap index lookup: model a chat last answered with, else its pinned route. */
export function getIndexedSessionModelRef(id: string): SessionModelRef | null {
  const summary = loadSessionIndex().summaries[String(id || '')];
  if (summary?.lastModel) return summary.lastModel;
  return summary?.chatModelRoute ? { providerId: summary.chatModelRoute.providerId, model: summary.chatModelRoute.model } : null;
}

export function listSessionSummaries(channel?: Session['channel']): SessionSummary[];
export function listSessionSummaries(options: SessionListOptions): SessionListPage;
export function listSessionSummaries(input?: Session['channel'] | SessionListOptions): SessionSummary[] | SessionListPage {
  const options = typeof input === 'object' && input !== null ? input : { channel: input };
  const all = getSortedSessionSummaries(options.channel, options.includeAutomated, options.scope, options.state, options.pinnedOnly === true);
  const sorted = options.only ? all.filter((summary) => options.only!.has(summary.id)) : all;
  if (typeof input !== 'object' || input === null) return sorted;

  const limit = Number.isFinite(Number(options.limit))
    ? Math.max(1, Math.min(200, Math.floor(Number(options.limit))))
    : 20;
  const offset = Number.isFinite(Number(options.offset))
    ? Math.max(0, Math.floor(Number(options.offset)))
    : 0;
  const sessions = sorted.slice(offset, offset + limit);
  return {
    sessions,
    total: sorted.length,
    limit,
    offset,
    hasMore: offset + sessions.length < sorted.length,
  };
}

function readSessionFileForSearch(sessionId: string): Session | null {
  if (!isSafeStorageId(sessionId)) return null;
  const cached = sessions.get(sessionId);
  if (cached) return cached;
  const filePath = getSessionPath(sessionId);
  if (!fs.existsSync(filePath)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    return {
      id: sessionId,
      history: boundHistoryRuntimeMetadata(Array.isArray(data?.history) ? data.history : []),
      workspace: typeof data?.workspace === 'string' ? data.workspace : getConfig().getWorkspacePath(),
      channel: data?.channel || inferChannelFromSessionId(sessionId),
      createdAt: Number.isFinite(Number(data?.createdAt)) ? Number(data.createdAt) : Date.now(),
      lastActiveAt: Number.isFinite(Number(data?.lastActiveAt)) ? Number(data.lastActiveAt) : Date.now(),
      lastAssistantAt: Number.isFinite(Number(data?.lastAssistantAt)) ? Number(data.lastAssistantAt) : undefined,
      pinnedAt: Number.isFinite(Number(data?.pinnedAt)) && Number(data.pinnedAt) > 0 ? Number(data.pinnedAt) : undefined,
      sidebarOrder: pickStoredSidebarOrder(loadSessionIndex().summaries[sessionId]?.sidebarOrder, data?.sidebarOrder),
      settledAt: Number.isFinite(Number(data?.settledAt)) && Number(data.settledAt) > 0 ? Number(data.settledAt) : undefined,
      mobileLastReadAt: Number.isFinite(Number(data?.mobileLastReadAt)) ? Number(data.mobileLastReadAt) : undefined,
      snooze: normalizeSessionSnooze(data?.snooze),
      pendingMemoryFlush: data?.pendingMemoryFlush === true,
      pendingCompaction: data?.pendingCompaction === true,
      contextTokenEstimate: Number.isFinite(Number(data?.contextTokenEstimate)) ? Number(data.contextTokenEstimate) : undefined,
      latestContextSummary: typeof data?.latestContextSummary === 'string' ? data.latestContextSummary : undefined,
      contextStartIndex: Number.isFinite(Number(data?.contextStartIndex)) ? Math.max(0, Math.floor(Number(data.contextStartIndex))) : undefined,
      contextStartMessageId: typeof data?.contextStartMessageId === 'string' ? data.contextStartMessageId : undefined,
      contextSummaryUpdatedAt: Number.isFinite(Number(data?.contextSummaryUpdatedAt)) ? Number(data.contextSummaryUpdatedAt) : undefined,
      userTurnCounter: Number.isFinite(Number(data?.userTurnCounter))
        ? Math.max(0, Math.floor(Number(data.userTurnCounter)))
        : Array.isArray(data?.history)
          ? data.history.filter((msg: any) => msg?.role === 'user').length
          : 0,
      warmToolCategories: loadWarmToolCategories(data),
      activatedToolCategories: Array.isArray(data?.activatedToolCategories) ? data.activatedToolCategories : [],
      scopedToolCategoryActivations: normalizeScopedToolCategoryActivations(data?.scopedToolCategoryActivations, Number(data?.userTurnCounter)),
      activatedSkillIds: Array.isArray(data?.activatedSkillIds) ? data.activatedSkillIds : [],
      activatedSkillResources: normalizeActivatedSkillResources(data?.activatedSkillResources),
      businessContextEnabled: data?.businessContextEnabled === true,
      creativeMode: normalizeCreativeMode(data?.creativeMode),
      creativeReferences: normalizeCreativeReferences(data?.creativeReferences),
      canvasProjectRoot: typeof data?.canvasProjectRoot === 'string' && data.canvasProjectRoot.trim() ? data.canvasProjectRoot : null,
      canvasProjectLabel: typeof data?.canvasProjectLabel === 'string' && data.canvasProjectLabel.trim() ? data.canvasProjectLabel : null,
      canvasProjectLink: normalizeCanvasProjectLink(data?.canvasProjectLink),
      mainChatGoal: normalizeMainChatGoal(data?.mainChatGoal, sessionId),
      mainChatGoalHistory: normalizeMainChatGoalHistory(data?.mainChatGoalHistory, sessionId),
      chatModelRoute: normalizeChatModelRoute(data?.chatModelRoute),
      externalImport: normalizeExternalImport(data?.externalImport),
      externalAgent: data?.externalImport ? undefined : normalizeExternalAgentBinding(data?.externalAgent),
    };
  } catch {
    return null;
  }
}

export function searchSessionSummaries(
  query: string,
  options: {
    channel?: Session['channel'];
    scope?: SessionListOptions['scope'];
    state?: SessionListOptions['state'];
    includeAutomated?: boolean;
    limit?: number;
    includeContent?: boolean;
    /** Search only these sessions. */
    only?: Set<string>;
    maxContentScanFiles?: number;
    maxContentScanBytes?: number;
    maxContentFileBytes?: number;
    maxContentScanMs?: number;
  } = {},
): SessionSearchResult[] {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];
  const limit = Number.isFinite(Number(options.limit))
    ? Math.max(1, Math.min(200, Math.floor(Number(options.limit))))
    : 80;
  const summaries = getSortedSessionSummaries(options.channel, options.includeAutomated, options.scope, options.state)
    .filter((summary) => !options.only || options.only.has(summary.id));
  const results: SessionSearchResult[] = [];
  const titleMatchedIds = new Set<string>();

  // Titles are already in the compact session index. Search them first so a
  // mobile type-ahead never has to open every history file before returning
  // the obvious matches.
  for (const summary of summaries) {
    const title = String(summary.title || 'New chat');
    const titleIndex = title.toLowerCase().indexOf(q);
    if (titleIndex < 0) continue;
    titleMatchedIds.add(summary.id);
    results.push({
      ...summary,
      matchedRole: 'title',
      matchedContent: title,
      matchedIndex: titleIndex,
    });
    if (results.length >= limit) return results;
  }

  if (options.includeContent === false) return results;

  // Full-message matching is intentionally the second phase. It can involve
  // large persisted histories, while title matches should remain instant. This
  // synchronous compatibility path is deliberately bounded; heavy callers
  // such as prometheus_thread_ops use the isolated session-search worker.
  const maxContentScanFiles = Number.isFinite(Number(options.maxContentScanFiles))
    ? Math.max(1, Math.min(1000, Math.floor(Number(options.maxContentScanFiles))))
    : 100;
  const maxContentScanBytes = Number.isFinite(Number(options.maxContentScanBytes))
    ? Math.max(1 * 1024 * 1024, Math.min(256 * 1024 * 1024, Math.floor(Number(options.maxContentScanBytes))))
    : 32 * 1024 * 1024;
  const maxContentFileBytes = Number.isFinite(Number(options.maxContentFileBytes))
    ? Math.max(64 * 1024, Math.min(32 * 1024 * 1024, Math.floor(Number(options.maxContentFileBytes))))
    : 8 * 1024 * 1024;
  const maxContentScanMs = Number.isFinite(Number(options.maxContentScanMs))
    ? Math.max(100, Math.min(5000, Math.floor(Number(options.maxContentScanMs))))
    : 1500;
  const contentScanStartedAt = Date.now();
  let contentScanFiles = 0;
  let contentScanBytes = 0;
  const contentSearchSummaries = [...summaries].sort((a, b) => (
    Number(b.lastMessageAt || b.lastActiveAt || b.createdAt || 0)
    - Number(a.lastMessageAt || a.lastActiveAt || a.createdAt || 0)
  ));

  for (const summary of contentSearchSummaries) {
    if (titleMatchedIds.has(summary.id)) continue;
    if (contentScanFiles >= maxContentScanFiles || contentScanBytes >= maxContentScanBytes) break;
    if (Date.now() - contentScanStartedAt >= maxContentScanMs) break;

    let fileBytes = 0;
    try {
      const filePath = getSessionPath(summary.id);
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) continue;
      fileBytes = stat.size;
    } catch {
      continue;
    }
    if (fileBytes > maxContentFileBytes) continue;
    if (contentScanBytes + fileBytes > maxContentScanBytes) break;
    contentScanFiles++;
    contentScanBytes += fileBytes;

    const session = readSessionFileForSearch(summary.id);
    const history = Array.isArray(session?.history) ? session.history : [];
    const matchedMessage = history.find((msg) => {
      const content = String(msg?.content || '');
      return content.toLowerCase().includes(q);
    });
    if (matchedMessage) {
      const content = String(matchedMessage.content || '');
      results.push({
        ...summary,
        matchedRole: matchedMessage.role === 'assistant' ? 'assistant' : 'user',
        matchedContent: content,
        matchedIndex: content.toLowerCase().indexOf(q),
      });
    } else {
      continue;
    }
    if (results.length >= limit) break;
  }

  return results;
}

/**
 * Indexed summary for one chat, without loading its history. Null when the
 * index does not carry it (no messages yet, or an unknown id).
 */
export function getSessionSummaryById(id: string): SessionSummary | null {
  const sessionId = String(id || '').trim();
  if (!sessionId) return null;
  const summaries = loadSessionIndex().summaries;
  return Object.prototype.hasOwnProperty.call(summaries, sessionId) ? summaries[sessionId] : null;
}

export function sessionExists(id: string): boolean {
  const sessionId = String(id || '').trim();
  return isSafeStorageId(sessionId) && fs.existsSync(getSessionPath(sessionId));
}

/** Whether a chat is saved on disk, without holding up the caller. False can also mean the disk could not answer. */
export async function sessionFileExists(id: string): Promise<boolean> {
  const sessionId = String(id || '').trim();
  if (!isSafeStorageId(sessionId)) return false;
  return fs.promises.lstat(path.join(SESSION_DIR, `${sessionId}.json`)).then((stat) => stat.isFile(), () => false);
}

/** A chat that is already in memory, or undefined. Never reads disk or fills the cache. */
export function getLoadedSession(id: string): Session | undefined {
  return sessions.get(String(id || '').trim());
}

export function touchSession(id: string, options: { channel?: Session['channel']; title?: string; voiceRoom?: VoiceRoomMetadata | null } = {}): Session {
  const session = getSession(id);
  if (options.channel) session.channel = options.channel;
  if (options.voiceRoom !== undefined) session.voiceRoom = options.voiceRoom;
  session.lastActiveAt = Date.now();

  const title = String(options.title || '').trim();
  if (title && !session.history.length && !shouldLockExistingSessionTitle(session.title)) {
    session.title = title.slice(0, 80);
  }

  saveSession(id);
  return session;
}


function inferChannelFromSessionId(sessionId: string): NonNullable<Session['channel']> {
  if (sessionId.startsWith('cli_')) return 'terminal';
  if (sessionId.startsWith('telegram_')) return 'telegram';
  if (sessionId.startsWith('mobile_')) return 'mobile';
  if (sessionId.startsWith('voice_room_')) return 'voice_room';
  if (sessionId.startsWith('discord_')) return 'discord';
  if (sessionId.startsWith('whatsapp_')) return 'whatsapp';
  if (sessionId.startsWith('task_') || sessionId.startsWith('cron_') || sessionId.startsWith('trigger_')) return 'system';
  if (sessionId.startsWith('brain_')) return 'system';
  if (sessionId.startsWith('auto_')) return 'system';
  return 'web'; // default for custom/web sessions
}

function resolveNumCtx(): number {
  // Explicit overrides win (used to pin a local Ollama num_ctx regardless of model).
  const envCandidates = [
    process.env.PROMETHEUS_SESSION_NUM_CTX,
    process.env.PROMETHEUS_CHAT_NUM_CTX,
  ];
  for (const raw of envCandidates) {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 512) return Math.floor(n);
  }
  try {
    const cfg: any = getConfig().getConfig();
    const candidate = Number(cfg?.llm?.num_ctx);
    if (Number.isFinite(candidate) && candidate > 512) return Math.floor(candidate);
  } catch {
    // fall through to provider-aware detection
  }
  // No explicit override: use the real context window for the active provider+model
  // instead of a provider-blind 8192 default (which compacted huge-window models
  // ~70x too early).
  try {
    const win = Number(resolveActiveModelContextProfile().contextWindowTokens);
    if (Number.isFinite(win) && win > 512) return Math.floor(win);
  } catch {
    // fall through
  }
  return 8192;
}

function estimateMessageTokens(msg: ChatMessage): number {
  if (isCompactRow(msg)) return 0;
  const content = appendDurableCommentaryContext(msg.content, msg);
  const contentTokens = Math.max(1, Math.ceil(content.length / 3.5));
  // Per-message framing overhead
  return contentTokens + 6;
}

function estimateHistoryTokens(history: ChatMessage[]): number {
  let total = 0;
  for (const msg of history) total += estimateMessageTokens(msg);
  return total;
}

function getCompactedContextHistoryForTokenEstimate(session: Session): ChatMessage[] {
  const rawMessages = Array.isArray(session.history) ? session.history : [];
  // Verified legacy delivery copies (~150 KB of base64 each) never reach the
  // model, so they must not count toward compaction either.
  const copies = verifiedLegacyDeliveryCopies(rawMessages);
  const summary = String(session.latestContextSummary || '').trim();
  if (!summary) return copies.size ? rawMessages.filter((m) => !copies.has(m)) : rawMessages;

  const base = resolveCompactionStartIndex(session, rawMessages);
  const summaryMsg: ChatMessage = {
    role: 'assistant',
    content: `[Rolling context summary]\n${summary}`,
    timestamp: Number(session.contextSummaryUpdatedAt || Date.now()),
    channel: 'system',
  };
  const since = base < rawMessages.length ? rawMessages.slice(base).filter((m) => !copies.has(m)) : [];
  return [summaryMsg, ...since];
}

function estimateActiveContextTokens(session: Session): number {
  return estimateHistoryTokens(getCompactedContextHistoryForTokenEstimate(session));
}

function activeUsageCalibrationFactor(): number {
  // Scale raw char-based estimates toward what the active provider+model actually
  // counts as input tokens, using recent provider-reported usage. Falls back to
  // 1.0 (no correction) until enough provider samples exist. Clamped inside
  // getUsageCalibration so a noisy ratio can never wildly distort the budget.
  try {
    const profile = resolveActiveModelContextProfile();
    return getUsageCalibration(profile.providerId, profile.model).factor || 1;
  } catch {
    return 1;
  }
}

function resolveSessionPolicy(): {
  maxMessages: number;
  compactionThreshold: number | 'auto';
  memoryFlushThreshold: number;
  compactionMinMessages: number;
} {
  const defaults = {
    maxMessages: 120,
    compactionThreshold: 'auto' as const,
    memoryFlushThreshold: 0.75,
    compactionMinMessages: 20,
  };
  try {
    const cfg: any = getConfig().getConfig();
    const maxMessagesRaw = Number(cfg?.session?.maxMessages);
    const compactionThresholdRaw = cfg?.session?.compactionThreshold;
    const memoryFlushThresholdRaw = Number(cfg?.session?.memoryFlushThreshold);
    const rollingMessageCountRaw = Number(cfg?.session?.rollingCompactionMessageCount);
    const compactionMinMessagesRaw = Number(cfg?.session?.compactionMinMessages);
    const maxMessages = Number.isFinite(maxMessagesRaw) && maxMessagesRaw >= 20
      ? Math.floor(maxMessagesRaw)
      : defaults.maxMessages;
    const compactionThreshold = resolveCompactionThreshold(compactionThresholdRaw, cfg?.session?.compactionThresholdMode);
    const memoryFlushThreshold = Number.isFinite(memoryFlushThresholdRaw) && memoryFlushThresholdRaw >= 0.5 && memoryFlushThresholdRaw <= 0.98
      ? memoryFlushThresholdRaw
      : defaults.memoryFlushThreshold;
    const fallbackMinMessages = Number.isFinite(rollingMessageCountRaw)
      ? Math.max(2, Math.min(120, Math.floor(rollingMessageCountRaw)))
      : defaults.compactionMinMessages;
    const compactionMinMessages = Number.isFinite(compactionMinMessagesRaw)
      ? Math.max(2, Math.min(120, Math.floor(compactionMinMessagesRaw)))
      : fallbackMinMessages;
    return { maxMessages, compactionThreshold, memoryFlushThreshold, compactionMinMessages };
  } catch {
    return defaults;
  }
}

function isRealContextMessage(msg: ChatMessage): boolean {
  const content = String(msg?.content || '').trim();
  if (!content) return false;
  if (content === PRE_COMPACTION_SUMMARY_PROMPT) return false;
  if (isMemoryFlushPrompt(content)) return false;
  if (/^\[(?:Rolling context summary|Compacted context summary|Active goal progress summary)\]/i.test(content)) return false;
  return msg.role === 'user' || msg.role === 'assistant';
}

function trimHistory(session: Session, maxMessages: number): void {
  // Preserve full raw history for auditability.
  // API-call context is compacted separately via getHistoryForApiCall().
  void session;
  void maxMessages;
}

function stableMessageIdentity(msg: ChatMessage): string {
  const explicit = String(msg?.messageId || '').trim();
  if (explicit) return explicit;
  const role = String(msg?.role || '');
  const timestamp = Number(msg?.timestamp || 0);
  const content = String(msg?.content || '').replace(/\s+/g, ' ').trim().slice(0, 800);
  return `legacy:${role}:${timestamp}:${Buffer.from(content).toString('base64').slice(0, 240)}`;
}

function resolveCompactionStartIndex(session: Session, history: ChatMessage[]): number {
  const marker = String(session.contextStartMessageId || '').trim();
  if (marker) {
    const after = marker.startsWith('after:');
    const identity = after ? marker.slice('after:'.length) : marker;
    const match = history.findIndex((msg) => stableMessageIdentity(msg) === identity);
    if (match >= 0) return after ? match + 1 : match;
    // A replacement/merge removed the anchor.  Never retain a stale positional
    // checkpoint that can hide newly inserted user messages.
    return 0;
  }
  return Number.isFinite(Number(session.contextStartIndex))
    ? Math.max(0, Math.min(Math.floor(Number(session.contextStartIndex)), history.length))
    : 0;
}

interface PendingChatAuditBatch {
  jsonlPath: string;
  markdownPath: string;
  jsonl: string[];
  markdown: string[];
  bytes: number;
  records: number;
  attempts: number;
  jsonlWritten: boolean;
}

const MAX_PENDING_CHAT_AUDIT_RECORDS = 4096;
const MAX_PENDING_CHAT_AUDIT_BYTES = 8 * 1024 * 1024;
const MAX_CHAT_AUDIT_ATTEMPTS = 3;
const pendingChatAuditBatches = new Map<string, PendingChatAuditBatch>();
const chatAuditQueue: string[] = [];
const chatAuditIdleWaiters = new Set<() => void>();
let chatAuditDrainActive = false;
let chatAuditDrainScheduled = false;
let chatAuditCompleted = 0;
let chatAuditFailed = 0;
let chatAuditDropped = 0;
let chatAuditMarkdownDropped = 0;
let chatAuditHighWater = 0;
let chatAuditPendingRecords = 0;
let chatAuditRetainedBytes = 0;

function resolveChatAuditIdleWaiters(): void {
  if (chatAuditDrainActive || chatAuditDrainScheduled || chatAuditQueue.length || pendingChatAuditBatches.size) return;
  for (const resolve of chatAuditIdleWaiters) resolve();
  chatAuditIdleWaiters.clear();
}

function scheduleChatAuditDrain(): void {
  if (chatAuditDrainActive || chatAuditDrainScheduled) return;
  chatAuditDrainScheduled = true;
  setImmediate(() => {
    chatAuditDrainScheduled = false;
    void drainChatAuditQueue();
  });
}

function enqueueChatAuditArtifacts(
  key: string,
  jsonlPath: string,
  markdownPath: string,
  jsonl: string,
  markdown: string,
): void {
  const recordBytes = Buffer.byteLength(jsonl, 'utf-8') + Buffer.byteLength(markdown, 'utf-8');
  if (
    chatAuditPendingRecords >= MAX_PENDING_CHAT_AUDIT_RECORDS
    || chatAuditRetainedBytes + recordBytes > MAX_PENDING_CHAT_AUDIT_BYTES
  ) {
    // Chat history remains canonical in the session snapshot. Audit artifacts
    // are explicitly best-effort, so overload drops are counted rather than
    // retaining unlimited user message bodies in gateway memory.
    chatAuditDropped += 1;
    return;
  }
  let batch = pendingChatAuditBatches.get(key);
  if (!batch) {
    batch = { jsonlPath, markdownPath, jsonl: [], markdown: [], bytes: 0, records: 0, attempts: 0, jsonlWritten: false };
    pendingChatAuditBatches.set(key, batch);
    chatAuditQueue.push(key);
    chatAuditHighWater = Math.max(chatAuditHighWater, chatAuditQueue.length);
  }
  batch.jsonl.push(jsonl);
  batch.markdown.push(markdown);
  batch.bytes += recordBytes;
  batch.records += 1;
  chatAuditRetainedBytes += recordBytes;
  chatAuditPendingRecords += 1;
  scheduleChatAuditDrain();
}

async function drainChatAuditQueue(): Promise<void> {
  if (chatAuditDrainActive) return;
  chatAuditDrainActive = true;
  try {
    while (chatAuditQueue.length) {
      const key = chatAuditQueue.shift()!;
      const batch = pendingChatAuditBatches.get(key);
      if (!batch) continue;
      pendingChatAuditBatches.delete(key);
      try {
        await fs.promises.mkdir(path.dirname(batch.jsonlPath), { recursive: true });
        // JSONL is written first as the recovery-friendly journal. Markdown is
        // a coalesced human-readable twin written by the same async queue.
        if (!batch.jsonlWritten) {
          await fs.promises.appendFile(batch.jsonlPath, batch.jsonl.join(''), 'utf-8');
          batch.jsonlWritten = true;
        }
        await fs.promises.appendFile(batch.markdownPath, batch.markdown.join(''), 'utf-8');
        chatAuditCompleted += batch.records;
        chatAuditPendingRecords -= batch.records;
        chatAuditRetainedBytes -= batch.bytes;
      } catch (err) {
        batch.attempts += 1;
        chatAuditFailed += batch.records;
        if (batch.jsonlWritten) {
          // The durable journal made it to disk; do not duplicate it merely
          // because the derived Markdown twin failed.
          chatAuditCompleted += batch.records;
          chatAuditMarkdownDropped += batch.records;
          chatAuditPendingRecords -= batch.records;
          chatAuditRetainedBytes -= batch.bytes;
          console.warn(`[session] JSONL persisted but Markdown audit batch ${key} failed:`, err);
        } else if (batch.attempts < MAX_CHAT_AUDIT_ATTEMPTS) {
          const newer = pendingChatAuditBatches.get(key);
          if (newer) {
            batch.jsonl.push(...newer.jsonl);
            batch.markdown.push(...newer.markdown);
            batch.bytes += newer.bytes;
            batch.records += newer.records;
            batch.attempts = Math.max(batch.attempts, newer.attempts);
            pendingChatAuditBatches.delete(key);
            const queuedIndex = chatAuditQueue.indexOf(key);
            if (queuedIndex >= 0) chatAuditQueue.splice(queuedIndex, 1);
          }
          pendingChatAuditBatches.set(key, batch);
          chatAuditQueue.unshift(key);
        } else {
          chatAuditDropped += batch.records;
          chatAuditPendingRecords -= batch.records;
          chatAuditRetainedBytes -= batch.bytes;
          console.warn(`[session] Dropped chat audit batch ${key} after ${batch.attempts} attempts:`, err);
        }
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  } finally {
    chatAuditDrainActive = false;
    if (chatAuditQueue.length) scheduleChatAuditDrain();
    resolveChatAuditIdleWaiters();
  }
}

function appendCompactionArtifacts(
  sessionId: string,
  kind: 'legacy' | 'rolling',
  summaryText: string,
  baseMessageCount: number,
  extra?: Record<string, any>,
): void {
  try {
    const cfg = getConfig();
    const workspacePath = cfg.getWorkspacePath();
    const compactionDir = path.join(workspacePath, 'audit', 'chats', 'compactions');

    const ts = new Date().toISOString();
    const cleanSummary = scrubPersistedText(String(summaryText || ''));
    const cleanExtra = extra ? scrubPersistedData(extra) : undefined;
    const payload = {
      timestamp: ts,
      sessionId,
      kind,
      baseMessageCount,
      summary: cleanSummary,
      ...(cleanExtra || {}),
    };

    const jsonlPath = storageFilePath(compactionDir, sessionId, '.jsonl', 'session id');
    const mdPath = storageFilePath(compactionDir, sessionId, '.md', 'session id');
    const mdLines = [
      `### [${kind.toUpperCase()}_COMPACTION] ${ts}`,
      `- Base message count: ${baseMessageCount}`,
      ...(cleanExtra ? Object.entries(cleanExtra).map(([k, v]) => `- ${k}: ${String(v)}`) : []),
      '',
      cleanSummary.trim() || '(No summary generated.)',
      '',
    ];
    enqueueChatAuditArtifacts(
      `compaction:${sessionId}`,
      jsonlPath,
      mdPath,
      `${JSON.stringify(payload)}\n`,
      mdLines.join('\n'),
    );
  } catch {
    // Compaction artifacts are best-effort only.
  }
}

function appendTranscriptArtifacts(
  sessionId: string,
  msg: ChatMessage,
  opts?: { synthetic?: boolean },
): void {
  try {
    appendContinuityMessage(sessionId, msg, opts?.synthetic === true);
    const cfg = getConfig();
    const workspacePath = cfg.getWorkspacePath();
    const transcriptDir = path.join(workspacePath, 'audit', 'chats', 'transcripts');

    const ts = Number.isFinite(Number(msg.timestamp)) ? Number(msg.timestamp) : Date.now();
    const iso = new Date(ts).toISOString();
    const cleanContent = scrubPersistedText(msg.content);
    const cleanToolLog = msg.toolLog ? scrubPersistedText(msg.toolLog) : undefined;
    const payload = {
      timestamp: ts,
      timestampIso: iso,
      sessionId,
      role: msg.role,
      channel: msg.channel || undefined,
      channelLabel: msg.channelLabel || undefined,
      origin: msg.origin || undefined,
      toolLog: cleanToolLog,
      synthetic: opts?.synthetic === true,
      content: cleanContent,
    };

    const jsonlPath = storageFilePath(transcriptDir, sessionId, '.jsonl', 'session id');
    const mdPath = storageFilePath(transcriptDir, sessionId, '.md', 'session id');
    const mdLines = [
      `### [${iso}] ${msg.role}${opts?.synthetic ? ' [synthetic]' : ''}`,
      '',
      cleanContent.trim() || '(empty)',
      '',
    ];
    enqueueChatAuditArtifacts(
      `transcript:${sessionId}`,
      jsonlPath,
      mdPath,
      `${JSON.stringify(payload)}\n`,
      mdLines.join('\n'),
    );
    // Recall index picks up the new line a few seconds after the async write.
    try { require('./memory-index/recall-index').markRecallDirty(workspacePath, jsonlPath, 4000); } catch { /* best-effort */ }
  } catch {
    // Transcript logging is best-effort only.
  }
}

export function recordSessionCompaction(
  sessionId: string,
  kind: 'legacy' | 'rolling',
  summaryText: string,
  baseMessageCount: number,
  extra?: Record<string, any>,
  coveredPackets?: TurnContextPacket[],
  tail: NonNullable<Session['compactionTail']> = [],
): void {
  const session = getSession(sessionId);
  const cleanSummary = String(summaryText || '').trim();
  if (!cleanSummary) return;
  const rollback = extra?.manualStatusId ? captureManualCompactionRollback(session) : null;
  if (rollback) session.pendingCompaction = false;
  session.latestContextSummary = cleanSummary;
  session.contextStartIndex = Math.max(0, Math.floor(Number(baseMessageCount) || 0));
  session.contextStartMessageId = session.contextStartIndex < session.history.length
    ? stableMessageIdentity(session.history[session.contextStartIndex])
    : session.history.length
      ? `after:${stableMessageIdentity(session.history[session.history.length - 1])}`
      : undefined;
  session.contextSummaryUpdatedAt = Date.now();
  // The rolling summary is now the handoff for everything before the
  // checkpoint. Do not replay working packets from the pre-compaction era
  // alongside the new active transcript.
  session.workingContextPackets = coveredPackets
    ? session.workingContextPackets?.filter(packet => !coveredPackets.includes(packet)) : [];
  // Keep only model-visible fields for interrupted-turn recovery, never private thinking or provider replay.
  session.compactionTail = tail.length ? tail.map(({ role, content, tool_calls, tool_name, tool_call_id }) =>
    scrubPersistedData({ role, content, tool_calls, tool_name, tool_call_id })) : undefined;
  // Reconcile persisted pressure immediately after compaction so diagnostics
  // and the next preflight reflect the new active context rather than the old peak.
  session.contextTokenEstimate = estimateActiveContextTokens(session);
  // Flush the manual checkpoint and its success card in the SAME atomic session snapshot.
  if (rollback && !flushSession(sessionId)) {
    Object.assign(session, rollback);
    throw new Error('Could not save the manual checkpoint.');
  }
  appendCompactionArtifacts(sessionId, kind, session.latestContextSummary, session.contextStartIndex, extra);
  appendContinuityEvent(sessionId, 'compaction', {
    kind,
    baseMessageCount: session.contextStartIndex,
    summary: session.latestContextSummary,
    ...extra,
  });
  saveSession(sessionId);
}

function cancelEndedGoalTimers(sessionId: string, previous: MainChatGoalState | null | undefined, next: MainChatGoalState | null): void {
  if (!previous) return;
  if (!next || next.id !== previous.id || ['done', 'cleared', 'failed'].includes(next.status) || next.userStoppedAt) {
    const reason = !next || next.id !== previous.id ? 'goal cleared' : next.status === 'done' ? 'goal completed' : next.userStoppedAt ? 'goal stopped' : `goal ${next.status}`;
    cancelMainChatGoalTimers(sessionId, previous.id, reason);
  }
}

export function getMainChatGoal(sessionId: string): MainChatGoalState | null {
  return getSession(sessionId).mainChatGoal || null;
}

export function setMainChatGoal(sessionId: string, goal: MainChatGoalState | null): MainChatGoalState | null {
  const session = getSession(sessionId);
  const previous = session.mainChatGoal;
  session.mainChatGoal = goal ? normalizeMainChatGoal({ ...goal, sessionId }, sessionId) : null;
  cancelEndedGoalTimers(sessionId, previous, session.mainChatGoal);
  session.lastActiveAt = Date.now();
  saveSession(sessionId);
  appendContinuityEvent(sessionId, 'goal_state', {
    goalId: session.mainChatGoal?.id,
    status: session.mainChatGoal?.status || 'cleared',
    goal: session.mainChatGoal?.goal,
    currentIteration: session.mainChatGoal?.currentIteration,
    restartCheckpoint: session.mainChatGoal?.restartCheckpoint,
    turnPlans: session.mainChatGoal?.turnPlans?.slice(-2),
  });
  return session.mainChatGoal || null;
}

export function updateMainChatGoal(
  sessionId: string,
  updater: (goal: MainChatGoalState | null, session: Session) => MainChatGoalState | null,
): MainChatGoalState | null {
  const session = getSession(sessionId);
  const previous = session.mainChatGoal ? { ...session.mainChatGoal } : null;
  const next = updater(session.mainChatGoal || null, session);
  session.mainChatGoal = next ? normalizeMainChatGoal({ ...next, sessionId }, sessionId) : null;
  cancelEndedGoalTimers(sessionId, previous, session.mainChatGoal);
  session.lastActiveAt = Date.now();
  saveSession(sessionId);
  appendContinuityEvent(sessionId, 'goal_state', {
    goalId: session.mainChatGoal?.id,
    status: session.mainChatGoal?.status || 'cleared',
    goal: session.mainChatGoal?.goal,
    currentIteration: session.mainChatGoal?.currentIteration,
    restartCheckpoint: session.mainChatGoal?.restartCheckpoint,
    turnPlans: session.mainChatGoal?.turnPlans?.slice(-2),
  });
  return session.mainChatGoal || null;
}

export function archiveMainChatGoal(sessionId: string, goal: MainChatGoalState | null | undefined): void {
  if (!goal) return;
  const session = getSession(sessionId);
  const normalized = normalizeMainChatGoal(goal, sessionId);
  if (!normalized) return;
  const history = Array.isArray(session.mainChatGoalHistory) ? session.mainChatGoalHistory : [];
  const filtered = history.filter((item) => item.id !== normalized.id);
  filtered.push({ ...normalized, updatedAt: Date.now() });
  session.mainChatGoalHistory = filtered.slice(-200);
  saveSession(sessionId);
}

export function listMainChatGoalRecords(options: {
  includeHistory?: boolean;
  /** Hub supplies an isolated projection; never fall back to synchronous disk reads on misses. */
  projection?: { summaries: SessionSummary[]; rows: Map<string, Pick<Session, 'mainChatGoal' | 'mainChatGoalHistory'>> };
} = {}): Array<MainChatGoalState & {
  current: boolean;
  sessionTitle: string;
  sessionLastActiveAt: number;
}> {
  const summaries = options.projection?.summaries ?? listSessionSummaries();
  const out: Array<MainChatGoalState & { current: boolean; sessionTitle: string; sessionLastActiveAt: number }> = [];
  const globalSeen = new Set<string>();
  const pushGoalForSummary = (summary: SessionSummary, goal: MainChatGoalState | null | undefined, current: boolean) => {
    const normalized = normalizeMainChatGoal(goal, summary.id);
    if (!normalized || globalSeen.has(normalized.id)) return;
    globalSeen.add(normalized.id);
    out.push({
      ...normalized,
      current,
      sessionTitle: summary.title,
      sessionLastActiveAt: summary.lastActiveAt,
    });
  };

  for (const summary of summaries) {
    pushGoalForSummary(summary, summary.mainChatGoal, true);
  }

  if (options.includeHistory !== false) {
    // Historical goals are useful context, but loading every session file can
    // stall the Hub on long-lived installs. Scan the recent sessions only.
    for (const summary of summaries.slice(0, 250)) {
      const session = options.projection ? options.projection.rows.get(summary.id) : readSessionFileForSearch(summary.id);
      if (!session) continue;
      pushGoalForSummary(summary, session.mainChatGoal, true);
      for (const goal of session.mainChatGoalHistory || []) {
        pushGoalForSummary(summary, goal, false);
      }
    }
  }
  return out.sort((a, b) => Number(b.updatedAt || b.createdAt || 0) - Number(a.updatedAt || a.createdAt || 0));
}

/**
 * Replaces session history with a single summary message after rolling compaction.
 * This is the critical step that actually resets the message count so compaction
 * doesn't re-trigger on the very next turn.
 */
export function applyRollingCompactionToHistory(
  sessionId: string,
  summaryText: string,
  summaryPrefix: string,
): void {
  const session = getSession(sessionId);
  const cleanSummary = String(summaryText || '').trim();
  const { isUsableCompactionSummary } = require('./context/compaction-safety') as typeof import('./context/compaction-safety');
  if (!isUsableCompactionSummary(cleanSummary)) return;
  const summaryMsg: ChatMessage = {
    role: 'assistant',
    content: `${summaryPrefix}\n${cleanSummary}`,
    timestamp: Date.now(),
  };
  session.history = [summaryMsg];
  session.workingContextPackets = [];
  session.contextTokenEstimate = estimateActiveContextTokens(session);
  saveSession(sessionId);
}

function compactHistoryWithSummary(sessionId: string, session: Session, summaryText: string, maxMessages: number): boolean {
  const promptIndex = session.history
    .map((m, i) => ({ m, i }))
    .reverse()
    .find((x) => x.m.role === 'user' && x.m.content === PRE_COMPACTION_SUMMARY_PROMPT)?.i ?? -1;
  if (promptIndex <= 0) return false;

  const beforePromptCount = promptIndex;
  const { normalizeCompactionSummary, isUsableCompactionSummary } = require('./context/compaction-safety') as typeof import('./context/compaction-safety');
  const cleanSummary = normalizeCompactionSummary(summaryText);
  const profile = resolveActiveModelContextProfile();
  const previousSummary = String(session.latestContextSummary || '');
  const { estimateTextTokensForModel } = require('./context/model-context') as typeof import('./context/model-context');
  const sourceTokens = estimateTextTokensForModel(session.history.slice(session.contextStartIndex || 0, promptIndex).map((message) => message.content).join('\n') + '\n' + previousSummary, profile.tokenizer);
  if (cleanSummary === previousSummary || !isUsableCompactionSummary(cleanSummary, 0, { sourceTokens, outputBudgetTokens: profile.maxOutputTokens, tokenizer: profile.tokenizer })) return false;
  if (cleanSummary) {
    recordSessionCompaction(sessionId, 'legacy', cleanSummary, beforePromptCount, {
      strategy: 'pre_compaction_prompt',
      maxMessages,
    });
  }

  // Persist compaction summary to intraday notes so restart does not lose condensed context.
  try {
    const { getConfig: _getCfg } = require('../config/config');
    const _workspacePath = _getCfg().getWorkspacePath();
    const _today = new Date().toISOString().slice(0, 10);
    const _notesPath = require('path').join(_workspacePath, 'memory', `${_today}-intraday-notes.md`);
    const _fs = require('fs');
    _fs.mkdirSync(require('path').dirname(_notesPath), { recursive: true });
    const _ts = new Date().toISOString();
    const _cleanSummary = scrubPersistedText(String(cleanSummary || ''));
    _fs.appendFileSync(_notesPath, `### [COMPACTION_SUMMARY] ${_ts}\n${_cleanSummary}\n\n`, 'utf-8');
  } catch {
    // Memory persistence must not break chat flow.
  }

  // Keep raw user/assistant messages intact, but strip internal compaction prompt
  // and its assistant summary response from persisted history.
  // This preserves real thread data while removing synthetic control turns.
  const removeCount = Math.min(2, Math.max(0, session.history.length - promptIndex));
  if (removeCount > 0) {
    session.history.splice(promptIndex, removeCount);
  }
  trimHistory(session, maxMessages);
  return true;
}

export function normalizeCanvasProjectLink(input: any): CanvasProjectLink | null {
  if (!input || typeof input !== 'object') return null;
  const rootPath = typeof input.rootPath === 'string' && input.rootPath.trim()
    ? input.rootPath.trim()
    : null;
  const github = input.github && typeof input.github === 'object'
    ? {
        repoFullName: typeof input.github.repoFullName === 'string' && input.github.repoFullName.trim() ? input.github.repoFullName.trim() : null,
        remoteUrl: typeof input.github.remoteUrl === 'string' && input.github.remoteUrl.trim() ? input.github.remoteUrl.trim() : null,
        branch: typeof input.github.branch === 'string' && input.github.branch.trim() ? input.github.branch.trim() : null,
        defaultBranch: typeof input.github.defaultBranch === 'string' && input.github.defaultBranch.trim() ? input.github.defaultBranch.trim() : null,
      }
    : null;
  const vercel = input.vercel && typeof input.vercel === 'object'
    ? {
        projectId: typeof input.vercel.projectId === 'string' && input.vercel.projectId.trim() ? input.vercel.projectId.trim() : null,
        projectName: typeof input.vercel.projectName === 'string' && input.vercel.projectName.trim() ? input.vercel.projectName.trim() : null,
        teamId: typeof input.vercel.teamId === 'string' && input.vercel.teamId.trim() ? input.vercel.teamId.trim() : null,
        orgId: typeof input.vercel.orgId === 'string' && input.vercel.orgId.trim() ? input.vercel.orgId.trim() : null,
        deploymentUrl: typeof input.vercel.deploymentUrl === 'string' && input.vercel.deploymentUrl.trim() ? input.vercel.deploymentUrl.trim() : null,
        dashboardUrl: typeof input.vercel.dashboardUrl === 'string' && input.vercel.dashboardUrl.trim() ? input.vercel.dashboardUrl.trim() : null,
      }
    : null;
  return { rootPath, github, vercel };
}

export interface AddMessageOptions {
  deferOnMemoryFlush?: boolean;
  deferOnCompaction?: boolean;
  disableMemoryFlushCheck?: boolean;
  disableCompactionCheck?: boolean;
  disableAutoSave?: boolean;
  maxMessages?: number;
  /** Keep an in-flight compaction/memory-flush request for the real model reply. */
  preservePendingMaintenance?: boolean;
}

export interface AddMessageResult {
  added: boolean;
  compactionInjected: boolean;
  deferredForCompaction: boolean;
  compactionPrompt?: string;
  compactionApplied?: boolean;
  memoryFlushInjected: boolean;
  deferredForMemoryFlush: boolean;
  memoryFlushPrompt?: string;
  estimatedTokens: number;
  contextLimitTokens: number;
  thresholdTokens: number;
}

export function getSession(id: string): Session {
  const sessionId = assertSafeStorageId(id, 'session id');
  assertWritable('chat', sessionId);
  if (sessions.has(sessionId)) {
    const cached = sessions.get(sessionId)!;
    touchSessionCache(sessionId);
    pruneSessionCache();
    return cached;
  }

  ensureSessionDir();
  const filePath = getSessionPath(sessionId);

  if (fs.existsSync(filePath)) {
    try {
      const raw = fs.readFileSync(filePath, 'utf-8');
      const data = JSON.parse(raw);
      // One-time heal for chats damaged by the old desktop re-append bug:
      // replies duplicated/moved after later turns. The merge path only heals
      // on the next desktop save, so untouched chats stayed broken on disk.
      const rawHistory = Array.isArray(data.history) ? data.history : [];
      let healedHistory = rawHistory;
      try { healedHistory = repairReappendedAssistantRows(rawHistory); } catch { healedHistory = rawHistory; }
      const historyWasHealed = healedHistory !== rawHistory;
      const session: Session = {
        id: sessionId,
        history: boundHistoryRuntimeMetadata(healedHistory),
        workspace: data.workspace || getConfig().getWorkspacePath(),
        title: typeof data.title === 'string' ? data.title : undefined,
        autoTitleLocked: data.autoTitleLocked === true,
        channel: data.channel || inferChannelFromSessionId(sessionId),
        createdAt: data.createdAt || Date.now(),
        lastActiveAt: data.lastActiveAt || Date.now(),
        lastAssistantAt: Number.isFinite(Number(data.lastAssistantAt)) ? Number(data.lastAssistantAt) : undefined,
        pinnedAt: Number.isFinite(Number(data.pinnedAt)) && Number(data.pinnedAt) > 0 ? Number(data.pinnedAt) : undefined,
        sidebarOrder: pickStoredSidebarOrder(loadSessionIndex().summaries[sessionId]?.sidebarOrder, data.sidebarOrder),
        settledAt: Number.isFinite(Number(data.settledAt)) && Number(data.settledAt) > 0 ? Number(data.settledAt) : undefined,
        mobileLastReadAt: Number.isFinite(Number(data.mobileLastReadAt)) ? Number(data.mobileLastReadAt) : undefined,
        snooze: normalizeSessionSnooze(data.snooze),
        pendingMemoryFlush: data.pendingMemoryFlush === true,
        pendingCompaction: data.pendingCompaction === true,
        contextTokenEstimate: Number.isFinite(Number(data.contextTokenEstimate))
          ? Number(data.contextTokenEstimate)
          : undefined,
        compactionTail: Array.isArray(data.compactionTail) && data.compactionTail.every((row: ChatMessage) =>
          ['assistant', 'tool', 'user'].includes(row?.role) && typeof row.content === 'string') ? data.compactionTail : undefined,
        latestContextSummary: typeof data.latestContextSummary === 'string'
          ? data.latestContextSummary
          : undefined,
        contextStartIndex: Number.isFinite(Number(data.contextStartIndex))
          ? Math.max(0, Math.floor(Number(data.contextStartIndex)))
          : undefined,
        contextStartMessageId: typeof data.contextStartMessageId === 'string' ? data.contextStartMessageId : undefined,
        contextSummaryUpdatedAt: Number.isFinite(Number(data.contextSummaryUpdatedAt))
          ? Number(data.contextSummaryUpdatedAt)
          : undefined,
        workingContextPackets: Array.isArray(data.workingContextPackets)
          ? data.workingContextPackets
              .map((packet: any) => normalizeTurnContextPacket(packet))
              .filter((packet: TurnContextPacket | null): packet is TurnContextPacket => !!packet)
              .slice(-WORKING_CONTEXT_PACKET_LIMIT)
          : [],
        userTurnCounter: Number.isFinite(Number(data.userTurnCounter))
          ? Math.max(0, Math.floor(Number(data.userTurnCounter)))
          : Array.isArray(data.history)
            ? data.history.filter((msg: any) => msg?.role === 'user').length
            : 0,
        warmToolCategories: loadWarmToolCategories(data),
        activatedToolCategories: Array.isArray(data.activatedToolCategories) ? data.activatedToolCategories : [],
        scopedToolCategoryActivations: normalizeScopedToolCategoryActivations(data.scopedToolCategoryActivations, Number(data.userTurnCounter)),
        activatedSkillIds: Array.isArray(data.activatedSkillIds) ? data.activatedSkillIds : [],
        activatedSkillResources: normalizeActivatedSkillResources(data.activatedSkillResources),
        businessContextEnabled: data.businessContextEnabled === true,
        creativeMode: normalizeCreativeMode(data.creativeMode),
        creativeReferences: normalizeCreativeReferences(data.creativeReferences),
        canvasProjectRoot: typeof data.canvasProjectRoot === 'string' && data.canvasProjectRoot.trim()
          ? data.canvasProjectRoot
          : null,
        canvasProjectLabel: typeof data.canvasProjectLabel === 'string' && data.canvasProjectLabel.trim()
          ? data.canvasProjectLabel
          : null,
        canvasProjectLink: normalizeCanvasProjectLink(data.canvasProjectLink),
        mainChatGoal: normalizeMainChatGoal(data.mainChatGoal, sessionId),
        mainChatGoalHistory: normalizeMainChatGoalHistory(data.mainChatGoalHistory, sessionId),
        chatModelRoute: normalizeChatModelRoute(data.chatModelRoute),
        externalImport: normalizeExternalImport(data.externalImport),
        externalAgent: data.externalImport ? undefined : normalizeExternalAgentBinding(data.externalAgent),
        computer: normalizeSessionComputer(data.computer),
      };
      sessions.set(sessionId, session);
      setSessionCacheWeight(sessionId, session, raw.length);
      touchSessionCache(sessionId);
      pruneSessionCache();
      healOrphanedManualCompactions(sessionId, session.history, () => saveSession(sessionId));
      if (historyWasHealed) {
        console.log(`[session] healed re-appended assistant rows in ${sessionId}: ${rawHistory.length} -> ${healedHistory.length}`);
        saveSession(sessionId);
      }
      return session;
    } catch {
      // Corrupted file, create new session
    }
  }

  const session: Session = {
    id: sessionId,
    history: [],
    workspace: getConfig().getWorkspacePath(),
    title: undefined,
    autoTitleLocked: false,
    channel: inferChannelFromSessionId(sessionId),
    createdAt: Date.now(),
    lastActiveAt: Date.now(),
    lastAssistantAt: undefined,
    pinnedAt: undefined,
    sidebarOrder: allocateSidebarOrder(),
    settledAt: undefined,
    mobileLastReadAt: undefined,
    pendingMemoryFlush: false,
    pendingCompaction: false,
    contextTokenEstimate: 0,
    latestContextSummary: undefined,
    contextStartIndex: 0,
    contextSummaryUpdatedAt: undefined,
    workingContextPackets: [],
    userTurnCounter: 0,
    warmToolCategories: [],
    activatedToolCategories: [],
    scopedToolCategoryActivations: [],
    activatedSkillIds: [],
    activatedSkillResources: {},
    businessContextEnabled: false,
    creativeMode: null,
    creativeReferences: [],
    canvasProjectRoot: null,
    canvasProjectLabel: null,
    canvasProjectLink: null,
    mainChatGoal: null,
    mainChatGoalHistory: [],
    externalImport: undefined,
    externalAgent: undefined,
  };
  sessions.set(sessionId, session);
  setSessionCacheWeight(sessionId, session);
  touchSessionCache(sessionId);
  pruneSessionCache();
  saveSession(sessionId);
  return session;
}

export function getSessionsByChannel(channel: Session['channel']): Session[] {
  const result: Session[] = [];

  // Get all sessions from disk
  if (!fs.existsSync(SESSION_DIR)) {
    return result;
  }

  const files = fs.readdirSync(SESSION_DIR).filter(f => f.endsWith('.json') && f !== '_index.json');
  for (const file of files) {
    const sessionId = file.slice(0, -5); // remove .json
    if (!isSafeStorageId(sessionId)) continue;
    try {
      const session = getSession(sessionId);
      if (session.channel === channel) {
        result.push(session);
      }
    } catch {
      // Skip corrupted sessions
    }
  }

  return result;
}

export function addMessage(id: string, msg: ChatMessage, options: AddMessageOptions = {}): AddMessageResult {
  const session = getSession(id);
  // A newly received user turn makes a settled conversation active again so
  // live connector traffic cannot remain hidden in the normal sidebar. This
  // is the inverse of manual settling, not an auto-settle policy.
  if (msg.role === 'user' && session.settledAt) session.settledAt = undefined;
  if (msg.role === 'user' && session.snooze) session.snooze = undefined; // replying wakes a snoozed chat
  const sessionPolicy = resolveSessionPolicy();
  const maxMessages = Number.isFinite(Number(options.maxMessages)) && Number(options.maxMessages) >= 10
    ? Math.floor(Number(options.maxMessages))
    : sessionPolicy.maxMessages;
  const contextLimitTokens = resolveNumCtx();
  const thresholdTokens = Math.floor(contextLimitTokens * sessionPolicy.memoryFlushThreshold);
  const compactionThresholdTokens = buildContextBudget(resolveActiveModelContextProfile(), { ...sessionPolicy, compactionThresholdMode: sessionPolicy.compactionThreshold === 'auto' ? 'auto' : 'manual' }).compactionTriggerTokens;
  // Correct raw estimates toward real provider input-token counts before
  // comparing against the (now provider-aware) window thresholds.
  const usageCalibrationFactor = activeUsageCalibrationFactor();
  const beforeTokens = Math.round(estimateActiveContextTokens(session) * usageCalibrationFactor);
  let compactionInjected = false;
  let deferredForCompaction = false;
  let compactionApplied = false;
  let memoryFlushInjected = false;
  let deferredForMemoryFlush = false;

  if (
    msg.role === 'user'
    && !options.disableCompactionCheck
    && !session.pendingCompaction
  ) {
    const projectedTokens = beforeTokens + Math.round(estimateMessageTokens(msg) * usageCalibrationFactor);

    const recentlyCompacted = session.history
      .slice(-8)
      .some((h) => h.role === 'user' && h.content === PRE_COMPACTION_SUMMARY_PROMPT);
    const shouldCompact = projectedTokens >= compactionThresholdTokens
      && !recentlyCompacted;
    if (shouldCompact) {
      const injectedMsg: ChatMessage = {
        role: 'user',
        content: PRE_COMPACTION_SUMMARY_PROMPT,
        timestamp: Math.max(0, msg.timestamp - 1),
      };
      session.history.push(injectedMsg);
      appendTranscriptArtifacts(id, injectedMsg, { synthetic: true });
      session.pendingCompaction = true;
      compactionInjected = true;
      deferredForCompaction = options.deferOnCompaction === true;
    }
  }

  if (
    !deferredForCompaction
    && msg.role === 'user'
    && !options.disableMemoryFlushCheck
    && !session.pendingMemoryFlush
  ) {
    const projectedTokens = beforeTokens + Math.round(estimateMessageTokens(msg) * usageCalibrationFactor);

    const recentlyPrompted = session.history
      .slice(-6)
      .some((h) => h.role === 'user' && isMemoryFlushPrompt(h.content));
    const shouldInject = projectedTokens >= thresholdTokens
      && !recentlyPrompted;
    if (shouldInject) {
      const injectedMsg: ChatMessage = {
        role: 'user',
        content: PRE_COMPACTION_MEMORY_FLUSH_PROMPT,
        timestamp: Math.max(0, msg.timestamp - 1),
      };
      session.history.push(injectedMsg);
      appendTranscriptArtifacts(id, injectedMsg, { synthetic: true });
      session.pendingMemoryFlush = true;
      memoryFlushInjected = true;
      deferredForMemoryFlush = options.deferOnMemoryFlush === true;
    }
  }

  const storedCommentaryContext = msg.role === 'assistant'
    ? buildDurableCommentaryContext(msg)
    : '';
  const storedMsg: ChatMessage = {
    ...msg,
    content: msg.role === 'assistant'
      ? stripInternalToolNotes(msg.content) || '[Internal tool observation omitted.]'
      : msg.content,
    ...(storedCommentaryContext ? { commentaryContext: storedCommentaryContext } : {}),
  };

  if (!deferredForCompaction && !deferredForMemoryFlush) {
    session.history.push(storedMsg);
    if (storedMsg.role === 'assistant' && storedMsg.workEndedAt && !('interruptionCheckpoint' in storedMsg && storedMsg.interruptionCheckpoint)) session.compactionTail = undefined;
    if (storedMsg.role === 'user') {
      const nextTurn = Math.max(0, Math.floor(Number(session.userTurnCounter) || 0)) + 1;
      session.userTurnCounter = nextTurn;
      // New user turn: unload categories that stopped being used, but only when
      // the provider prompt cache has expired anyway. lastActiveAt still holds the
      // previous activity here; it is refreshed below.
      session.warmToolCategories = pruneWarmToolCategories(
        session.warmToolCategories,
        nextTurn,
        isPromptCacheCold(session.lastAssistantAt || session.lastActiveAt),
      );
    }
    if (storedMsg.role === 'assistant') {
      const assistantAt = Number(storedMsg.timestamp || Date.now());
      session.lastAssistantAt = Number.isFinite(assistantAt) && assistantAt > 0 ? assistantAt : Date.now();
    }
    appendTranscriptArtifacts(id, storedMsg, { synthetic: false });
  }

  if (storedMsg.role === 'assistant' && session.pendingCompaction && !options.preservePendingMaintenance) {
    compactionApplied = compactHistoryWithSummary(id, session, storedMsg.content, maxMessages);
    session.pendingCompaction = false;
  }

  if (storedMsg.role === 'assistant' && session.pendingMemoryFlush && !options.preservePendingMaintenance) {
    session.pendingMemoryFlush = false;
  }

  trimHistory(session, maxMessages);
  session.contextTokenEstimate = estimateActiveContextTokens(session);
  session.lastActiveAt = Date.now();
  if (!options.disableAutoSave) {
    saveSession(id);
  }
  if (!options.disableAutoSave && (compactionInjected || memoryFlushInjected || (!deferredForCompaction && !deferredForMemoryFlush))) {
    void hookBus.fire({
      type: 'session:history_changed',
      sessionId: id,
      timestamp: session.lastActiveAt,
      historyCount: session.history.length,
      source: 'add_message',
    });
  }

  return {
    added: !deferredForCompaction && !deferredForMemoryFlush,
    compactionInjected,
    deferredForCompaction,
    compactionPrompt: compactionInjected ? PRE_COMPACTION_SUMMARY_PROMPT : undefined,
    compactionApplied,
    memoryFlushInjected,
    deferredForMemoryFlush,
    memoryFlushPrompt: memoryFlushInjected ? PRE_COMPACTION_MEMORY_FLUSH_PROMPT : undefined,
    estimatedTokens: session.contextTokenEstimate,
    contextLimitTokens,
    thresholdTokens,
  };
}

/**
 * Return a bounded, state-aware auto-settle candidate batch without using
 * offset pagination. The caller re-reads each session and re-checks all
 * authoritative runtime/task/protection state before changing anything.
 * `lastActiveAt` is the durable activity clock: it is updated by message and
 * other user-facing session mutations and is intentionally independent of
 * message count, title text, summaries, memory, or resource associations.
 */
export function listAutoSettleCandidates(options: {
  cutoffAt: number;
  activationAt?: number;
  limit?: number;
}): SessionSummary[] {
  const cutoffAt = Number(options.cutoffAt);
  if (!Number.isFinite(cutoffAt)) return [];
  const activationAt = Number(options.activationAt || 0);
  const limit = Math.max(1, Math.min(5000, Math.floor(Number(options.limit) || 50)));
  return getSortedSessionSummaries(undefined, false, 'all', 'active')
    .filter((summary) => {
      const activityAt = Number(summary.lastActiveAt || summary.createdAt || 0);
      if (!Number.isFinite(activityAt) || activityAt <= 0) return false;
      return Math.max(activityAt, activationAt) <= cutoffAt;
    })
    .slice(0, limit);
}

/**
 * Persist a delivery bubble, folding multi-file delivery batches into the same
 * durable message that the live mobile UI presents.
 */
export function addOrMergeDeliveryMessage(id: string, msg: ChatMessage): void {
  const batchId = String(msg.deliveryBatchId || '').trim();
  if (batchId) {
    const session = getSession(id);
    const existing = [...session.history]
      .reverse()
      .find((item) => item.messageKind === 'delivery' && String(item.deliveryBatchId || '').trim() === batchId);
    if (existing) {
      const fileKey = (file: any): string => String(file?.path || file?.absPath || file?.workspacePath || file?.name || file || '').trim();
      const mergedFiles = [...(Array.isArray(existing.files) ? existing.files : []), ...(Array.isArray(msg.files) ? msg.files : [])];
      const seenFiles = new Set<string>();
      existing.files = mergedFiles.filter((file) => {
        const key = fileKey(file);
        if (!key || seenFiles.has(key)) return false;
        seenFiles.add(key);
        return true;
      });
      const mergedCanvasFiles = [...(Array.isArray(existing.canvasFiles) ? existing.canvasFiles : []), ...(Array.isArray(msg.canvasFiles) ? msg.canvasFiles : [])];
      existing.canvasFiles = Array.from(new Set(mergedCanvasFiles.map((file) => String(file || '').trim()).filter(Boolean)));
      if (!String(existing.content || '').trim() && String(msg.content || '').trim()) existing.content = msg.content;
      existing.deliveryBatchCount = Math.max(Number(existing.deliveryBatchCount || 0), Number(msg.deliveryBatchCount || 0));
      session.contextTokenEstimate = estimateActiveContextTokens(session);
      session.lastActiveAt = Date.now();
      saveSession(id);
      void hookBus.fire({
        type: 'session:history_changed',
        sessionId: id,
        timestamp: session.lastActiveAt,
        historyCount: session.history.length,
        source: 'add_message',
      });
      return;
    }
  }

  addMessage(id, msg, {
    disableCompactionCheck: true,
    disableMemoryFlushCheck: true,
    preservePendingMaintenance: true,
  });
}

/** Commit a full background result before acknowledging it to the executor.
 * Stable message identity closes crash-after-insert/before-ACK without duplicating
 * model context. The executor remains the retry outbox until this write succeeds.
 */
export function persistBackgroundResultMessage(id: string, backgroundId: string, content: string): { inserted: boolean } {
  const key = `background_agent_result:${backgroundId}`;
  const existing = getSession(id).history.find((entry) => entry.messageKind === 'background_agent_result'
    && entry.deliveryBatchId === key);
  if (!existing) addMessage(id, {
    role: 'user', content, timestamp: Date.now(), messageKind: 'background_agent_result', deliveryBatchId: key,
  }, { disableCompactionCheck: true, disableMemoryFlushCheck: true, preservePendingMaintenance: true });
  if (!flushSession(id)) throw new Error('Background result history could not be persisted; delivery remains unacknowledged.');
  return { inserted: !existing };
}


export function getHistory(id: string, maxTurns: number = 10): ChatMessage[] {
  const session = getSession(id);
  // Return last N messages (2 messages per turn = user + assistant)
  const maxMessages = maxTurns * 2;
  return session.history.slice(-maxMessages);
}

/**
 * Return only the raw transcript that is still active after the latest
 * rolling-compaction boundary.  Durable task/agent stores use this instead
 * of getHistory(), because getHistory() intentionally exposes the complete
 * audit transcript and would otherwise replay pre-compaction messages next to
 * the retained summary after a worker is rebuilt.
 */
export function getActiveHistoryForPersistence(id: string, maxMessages = 60): ChatMessage[] {
  const session = getSession(id);
  const rawMessages = Array.isArray(session.history) ? session.history : [];
  const summary = String(session.latestContextSummary || '').trim();
  const base = summary ? resolveCompactionStartIndex(session, rawMessages) : 0;
  const active = (summary ? rawMessages.slice(base) : rawMessages).filter(m => !isCompactRow(m));
  const max = Number.isFinite(Number(maxMessages))
    ? Math.max(1, Math.floor(Number(maxMessages)))
    : active.length;
  return active.slice(-max);
}

/**
 * Store or update the bounded, safe handoff for a runtime turn. A later
 * normal completion replaces the earlier abort snapshot by turnId, so abort
 * persistence can be immediate without creating duplicate context entries.
 */
export function recordWorkingContextPacket(
  id: string,
  input: TurnContextPacketInput,
  options: { flush?: boolean } = {},
): TurnContextPacket | null {
  const session = getSession(id);
  const packet = normalizeTurnContextPacket({ ...input, sessionId: id });
  if (!packet) return null;
  const packets = Array.isArray(session.workingContextPackets) ? session.workingContextPackets : [];
  const existingIndex = packets.findIndex((entry) => entry.turnId === packet.turnId);
  if (existingIndex >= 0) {
    packets[existingIndex] = mergeTurnContextPackets(packets[existingIndex], packet);
  } else {
    packets.push(packet);
  }
  session.workingContextPackets = packets
    .map(normalizeTurnContextPacket)
    .filter((entry): entry is TurnContextPacket => !!entry)
    .slice(-WORKING_CONTEXT_PACKET_LIMIT);
  session.lastActiveAt = Date.now();
  saveSession(id);
  if (options.flush) flushSession(id);
  return session.workingContextPackets.find((entry) => entry.turnId === packet.turnId) || packet;
}

export function getWorkingContextPackets(id: string, limit = WORKING_CONTEXT_PACKET_LIMIT): TurnContextPacket[] {
  const session = getSession(id);
  const max = Math.max(1, Math.min(WORKING_CONTEXT_PACKET_LIMIT, Math.floor(Number(limit) || WORKING_CONTEXT_PACKET_LIMIT)));
  return (Array.isArray(session.workingContextPackets) ? session.workingContextPackets : [])
    .map(normalizeTurnContextPacket)
    .filter((entry): entry is TurnContextPacket => !!entry)
    .slice(-max);
}

export function getWorkingContextForContext(id: string, maxChars?: number): string {
  return formatTurnContextPacketsForPrompt(
    getWorkingContextPackets(id),
    Number.isFinite(Number(maxChars)) && Number(maxChars) > 0 ? Number(maxChars) : undefined,
  );
}

function buildActiveGoalSummaryMessage(session: Session): ChatMessage | null {
  const goal = session.mainChatGoal && ['active', 'paused', 'blocked'].includes(session.mainChatGoal.status)
    ? session.mainChatGoal
    : null;
  const progress = String(goal?.progressSummary || '').trim();
  if (!goal || !progress) return null;
  return {
    role: 'assistant',
    content: [
      '[Active goal progress summary]',
      `Goal: ${goal.goal}`,
      `Status: ${goal.status}`,
      `Turns used: ${goal.turnsUsed}`,
      goal.lastReason ? `Last reason: ${goal.lastReason}` : '',
      '',
      progress,
    ].filter(Boolean).join('\n'),
    timestamp: Number(goal.lastSummaryAt || goal.updatedAt || Date.now()),
    channel: 'system',
  };
}

function isSyntheticRecoveryOrProviderMessage(msg: ChatMessage): boolean {
  if (msg?.role !== 'assistant') return false;
  const text = String(msg.content || '').trim();
  if (!text) return true;
  // These records are continuity/control data. They may be persisted for the
  // UI and audit trail, but replaying them as assistant prose makes provider
  // safety classifiers treat a recovery packet as a request to expose private
  // reasoning or follow embedded control text.
  if (/^(?:Restart Context Packet\b|\[HOT RESTART CONTEXT\]|\[(?:TURN_CONTEXT|WORKING_CONTEXT_PACKETS|TOOL_STATE_SUMMARY|RECENT_TOOL_OBSERVATIONS)\b)/i.test(text)) return true;
  // Provider refusal notices describe a previous provider decision; they are
  // not task context and can themselves contain sensitive safety categories.
  if (/^Claude declined this request for safety reasons\./i.test(text)) return true;
  if (/\b(?:reasoning[_ -]?extraction|chain[_ -]?of[_ -]?thought|private reasoning)\b/i.test(text)
    && /\b(?:refusal|declined|safety|provider|internal)\b/i.test(text)) return true;
  return false;
}

export function getHistoryForApiCall(
  id: string,
  maxTurns: number = 60,
  options?: { maxMessages?: number; fullActiveHistory?: boolean; includeCommentaryContext?: boolean },
): ChatMessage[] {
  const session = getSession(id);
  const maxMessages = options?.fullActiveHistory === true
    ? Number.POSITIVE_INFINITY
    : Number.isFinite(Number(options?.maxMessages))
      ? Math.max(1, Math.floor(Number(options?.maxMessages)))
      : maxTurns * 2;
  const rawMessages = Array.isArray(session.history) ? session.history : [];
  // Drop verified legacy delivery copies before message budgeting so they do
  // not take message slots. A sole legacy copy is the only record and stays.
  const legacyCopies = verifiedLegacyDeliveryCopies(rawMessages);

  let messages: ChatMessage[];
  const summary = String(session.latestContextSummary || '').trim();
  const base = resolveCompactionStartIndex(session, rawMessages);

  const goalSummaryMsg = buildActiveGoalSummaryMessage(session);

  if (summary) {
    const summaryMsg: ChatMessage = {
      role: 'assistant',
      content: `[Rolling context summary]\n${summary}`,
      timestamp: Number(session.contextSummaryUpdatedAt || Date.now()),
      channel: 'system',
    };
    const since = rawMessages.slice(base).filter(m => !isCompactRow(m) && !legacyCopies.has(m));
    messages = goalSummaryMsg ? [summaryMsg, goalSummaryMsg, ...since] : [summaryMsg, ...since];
    if (Number.isFinite(maxMessages) && messages.length > maxMessages) {
      const preserved = goalSummaryMsg ? [summaryMsg, goalSummaryMsg] : [summaryMsg];
      messages = [...preserved, ...since.slice(-maxMessages)];
    }
  } else {
    const eligible = rawMessages.filter(m => !isCompactRow(m) && !legacyCopies.has(m));
    messages = goalSummaryMsg
      ? [goalSummaryMsg, ...eligible.slice(-(maxMessages - 1))]
      : eligible.slice(-maxMessages);
  }

  const includeCommentaryContext = options?.includeCommentaryContext !== false;
  // Restart checkpoints repeat background receipts + commentary on every
  // restart; only the in-flight turn's newest one is replayed in full.
  const checkpointPlan = planRestartCheckpointTreatment(messages);
  return messages.map((msg, index) => {
    const checkpointTreatment = checkpointPlan.get(index);
    if (checkpointTreatment === 'stub') {
      const header = stripBackgroundReceipts(stripInternalToolNotes(msg.content) || String(msg.content || ''))
        .split('\n').filter((line) => line.trim()).slice(0, 3).join('\n');
      const stubContent = includeCommentaryContext
        ? appendDurableCommentaryContext(header, msg, RESTART_CHECKPOINT_STUB_COMMENTARY_CHARS)
        : header;
      if (!stubContent.trim()) return null;
      const stub = { ...msg } as any;
      for (const key of ['processEntries', 'liveTraceEntries', 'toolLog', 'historicalEvents', 'commentaryContext', 'visibleReasoningSummary']) delete stub[key];
      return { ...stub, content: stubContent };
    }
    // These are transport/recovery records, not assistant conversation. The
    // interrupted-turn checkpoint may carry a long prior model summary; replaying
    // it as an assistant utterance can make a harmless follow-up look like a
    // request for another model's internal reasoning. Refusal notices likewise
    // describe a prior provider decision rather than useful task context.
    if (isSyntheticRecoveryOrProviderMessage(msg)) return null;
    const cleaned = msg.role === 'assistant'
      ? stripInternalToolNotes(msg.content)
      : String(msg.content || '');
    const content = cleaned || (/\[tool-note:[^\]]+\]/i.test(String(msg.content || '')) ? '' : String(msg.content || ''));
    // Keep the raw UI/audit traces out of the model payload, but replay the
    // bounded user-visible commentary capsule. This is the continuity layer
    // between turns; it is intentionally cut at the rolling-compaction
    // checkpoint because the retained summary becomes the new starting point.
    const contextMessage = { ...msg } as any;
    const modelContent = includeCommentaryContext
      ? appendDurableCommentaryContext(content, msg)
      : content;
    // A recovered/interrupted turn may have no final prose yet but can still
    // carry a durable visible commentary capsule. Keep that evidence in the
    // next model call instead of dropping the whole assistant message.
    if (!content.trim() && !modelContent.trim()) return null;
    delete contextMessage.processEntries;
    delete contextMessage.liveTraceEntries;
    delete contextMessage.toolLog;
    delete contextMessage.historicalEvents;
    delete contextMessage.commentaryContext;
    delete contextMessage.visibleReasoningSummary;
    return { ...contextMessage, content: modelContent };
  }).filter((msg): msg is ChatMessage => !!msg);
}

export function getActiveHistoryForApiCall(id: string): ChatMessage[] {
  return getHistoryForApiCall(id, 60, { fullActiveHistory: true });
}

/**
 * Builds a legacy [RECENT_TOOL_LOG] block from toolLog fields stored on the
 * last `lookbackTurns` assistant messages. Returns empty string if no tool
 * log data exists. If maxChars is omitted, no application-level cap is applied.
 *
 * Populated by chat.router after each turn completes via persistToolLog().
 */
export function getRecentToolLog(
  id: string,
  lookbackTurns: number = 5,
  maxChars?: number,
): string {
  const session = getSession(id);
  const recentAssistant = session.history
    .filter((m) => m.role === 'assistant' && m.toolLog)
    .slice(-lookbackTurns);

  if (recentAssistant.length === 0) return '';

  const lines: string[] = [];
  for (const msg of recentAssistant) {
    const log = String(msg.toolLog || '').trim();
    if (log) lines.push(log);
  }

  if (lines.length === 0) return '';

  const block = `[RECENT_TOOL_LOG]\n${lines.join('\n')}`;
  if (!Number.isFinite(Number(maxChars)) || Number(maxChars) <= 0) return block;
  return block.length <= Number(maxChars) ? block : block.slice(0, Number(maxChars)) + '\n[...truncated]';
}

export function getRecentToolObservationsForContext(
  id: string,
  lookbackTurns: number = 5,
  maxChars?: number,
  includeTelemetry = false,
): string {
  const observations = readRecentToolStateSummaryForContext(id, {
    lookbackTurns,
    maxChars,
    includeHeader: true,
    includeTelemetry,
  });
  if (observations) return observations;
  const legacy = getRecentToolLog(id, lookbackTurns, Math.min(1200, Math.max(400, Number(maxChars || 1200))));
  return legacy
    ? `[TOOL_STATE_SUMMARY]\nlegacy_tool_log_available: true\nfull_raw_observations: unavailable for this legacy turn\npreview:\n${legacy.replace(/^\[RECENT_TOOL_LOG\]\n?/, '')}`
    : '';
}

/**
 * Persists a compact tool state summary onto the most recent assistant message
 * in session history. Called by chat.router after allToolResults are finalized.
 * Full raw tool observations are stored out-of-band in tool-observation JSONL.
 */
export function persistToolLog(id: string, toolLog: string): void {
  const session = getSession(id);
  for (let i = session.history.length - 1; i >= 0; i--) {
    if (session.history[i].role === 'assistant') {
      session.history[i].toolLog = toolLog;
      saveSession(id);
      return;
    }
  }
}

export function clearHistory(id: string): void {
  const session = getSession(id);
  session.history = [];
  session.pendingCompaction = false;
  session.pendingMemoryFlush = false;
  session.contextTokenEstimate = 0;
  session.compactionTail = undefined;
  session.latestContextSummary = undefined;
  session.contextStartIndex = 0;
  session.contextStartMessageId = undefined;
  session.contextSummaryUpdatedAt = undefined;
  session.workingContextPackets = [];
  session.lastActiveAt = Date.now();
  saveSession(id);
  void hookBus.fire({
    type: 'session:history_changed',
    sessionId: id,
    timestamp: session.lastActiveAt,
    historyCount: 0,
    source: 'clear_history',
  });
}

/**
 * Restore the non-transcript continuity boundary after a worker/session is
 * rebuilt from a durable subagent or task store. The caller has already
 * restored the active messages; this only restores the rolling summary and
 * bounded working packets that sit before/alongside that transcript.
 */
export function restoreSessionContextState(
  id: string,
  state: {
    latestContextSummary?: string;
    contextSummaryUpdatedAt?: number;
    contextStartIndex?: number;
    workingContextPackets?: TurnContextPacket[];
  },
): void {
  const session = getSession(id);
  session.latestContextSummary = String(state.latestContextSummary || '').trim() || undefined;
  session.contextSummaryUpdatedAt = Number(state.contextSummaryUpdatedAt || 0) || undefined;
  session.contextStartIndex = Math.max(0, Math.min(
    Number.isFinite(Number(state.contextStartIndex)) ? Math.floor(Number(state.contextStartIndex)) : 0,
    session.history.length,
  ));
  session.contextStartMessageId = undefined;
  session.workingContextPackets = Array.isArray(state.workingContextPackets)
    ? state.workingContextPackets.slice(-WORKING_CONTEXT_PACKET_LIMIT)
    : [];
  session.contextTokenEstimate = estimateActiveContextTokens(session);
  saveSession(id);
}

export function replaceHistory(
  id: string,
  history: ChatMessage[],
  options: { resetCompaction?: boolean; historyChangeSource?: 'replace_history' | 'mobile_visual_state' } = {},
): void {
  const session = getSession(id);
  const previousSummary = session.latestContextSummary;
  const previousContextStartIndex = resolveCompactionStartIndex(session, session.history || []);
  const previousContextStartMessageId = session.contextStartMessageId;
  const previousSummaryUpdatedAt = session.contextSummaryUpdatedAt;
  session.history = (Array.isArray(history) ? history : [])
    .map((msg: any) => {
      const role = msg?.role === 'assistant' || msg?.role === 'ai' ? 'assistant' : 'user';
      return {
        ...msg,
        role,
        content: String(msg?.content || ''),
        timestamp: Number.isFinite(Number(msg?.timestamp)) ? Number(msg.timestamp) : Date.now(),
      } as ChatMessage;
    })
    .filter((msg) => msg.content.trim().length > 0);
  session.pendingCompaction = false;
  session.pendingMemoryFlush = false;
  const remapIdentity = String(previousContextStartMessageId || '').replace(/^after:/, '');
  const remapMatch = previousContextStartMessageId
    ? session.history.findIndex((msg) => stableMessageIdentity(msg) === remapIdentity)
    : -1;
  const remappedContextStartIndex = remapMatch >= 0
    ? remapMatch + (String(previousContextStartMessageId).startsWith('after:') ? 1 : 0)
    : -1;
  const shouldPreserveCompaction = options.resetCompaction !== true
    && !!String(previousSummary || '').trim()
    && (remappedContextStartIndex >= 0 || (!previousContextStartMessageId && previousContextStartIndex > 0 && session.history.length >= previousContextStartIndex));
  if (shouldPreserveCompaction) {
    session.latestContextSummary = previousSummary;
    session.contextStartIndex = remappedContextStartIndex >= 0 ? remappedContextStartIndex : previousContextStartIndex;
    session.contextStartMessageId = previousContextStartMessageId;
    session.contextSummaryUpdatedAt = previousSummaryUpdatedAt;
  } else {
    session.compactionTail = undefined;
    session.latestContextSummary = undefined;
    session.contextStartIndex = 0;
    session.contextStartMessageId = undefined;
    session.contextSummaryUpdatedAt = undefined;
  }
  session.contextTokenEstimate = estimateActiveContextTokens(session);
  session.lastActiveAt = Date.now();
  saveSession(id);
  void hookBus.fire({
    type: 'session:history_changed',
    sessionId: id,
    timestamp: session.lastActiveAt,
    historyCount: session.history.length,
    source: options.historyChangeSource || 'replace_history',
  });
}

export function getCreativeMode(id: string): CreativeMode | null {
  const session = getSession(id);
  return session.creativeMode || null;
}

export function getCreativeReferences(id: string): CreativeReferenceRecord[] {
  const session = getSession(id);
  const normalized = normalizeCreativeReferences(session.creativeReferences);
  if (normalized.length !== (session.creativeReferences || []).length) {
    session.creativeReferences = normalized;
    saveSession(id);
  }
  return normalized;
}

export function addCreativeReferences(id: string, references: Array<Partial<CreativeReferenceRecord>>): CreativeReferenceRecord[] {
  const session = getSession(id);
  const existing = normalizeCreativeReferences(session.creativeReferences);
  const now = new Date().toISOString();
  const next = [...existing];
  for (const raw of references || []) {
    const normalized = normalizeCreativeReferenceRecord({
      ...raw,
      updatedAt: now,
      createdAt: raw?.createdAt || now,
    });
    if (!normalized) continue;
    const duplicateIndex = next.findIndex((item) =>
      (!!normalized.path && item.path === normalized.path)
      || (!!normalized.absPath && item.absPath === normalized.absPath)
      || (!!normalized.sourceUrl && item.sourceUrl === normalized.sourceUrl && item.kind === normalized.kind && item.sourceTweetId === normalized.sourceTweetId));
    if (duplicateIndex >= 0) {
      next[duplicateIndex] = {
        ...next[duplicateIndex],
        ...normalized,
        id: next[duplicateIndex].id,
        createdAt: next[duplicateIndex].createdAt || normalized.createdAt,
        selectedFrames: Array.from(new Set([
          ...(next[duplicateIndex].selectedFrames || []),
          ...(normalized.selectedFrames || []),
        ])).slice(0, 16),
        analysis: normalized.analysis || next[duplicateIndex].analysis || null,
        transcript: normalized.transcript || next[duplicateIndex].transcript || null,
        updatedAt: now,
      };
    } else {
      next.unshift(normalized);
    }
  }
  session.creativeReferences = next.slice(0, 120);
  session.lastActiveAt = Date.now();
  saveSession(id);
  return session.creativeReferences;
}

export function clearCreativeReferences(id: string): void {
  const session = getSession(id);
  session.creativeReferences = [];
  session.lastActiveAt = Date.now();
  saveSession(id);
}

export function formatCreativeReferencesForPrompt(id: string, limit: number = 12): string {
  const refs = getCreativeReferences(id).slice(0, Math.max(1, Math.min(40, Math.floor(limit))));
  if (!refs.length) return '';
  const lines = refs.map((ref, index) => {
    const frameText = ref.selectedFrames.length > 0
      ? ` frames=[${ref.selectedFrames.slice(0, 8).join(', ')}]`
      : '';
    const analysisText = ref.analysis
      ? `\n  notes: ${ref.analysis.replace(/\s+/g, ' ').slice(0, 420)}`
      : '';
    return `${index + 1}. ${ref.kind} authority=${ref.authority} intent=${ref.intent} path=${ref.path || ref.absPath || '(no local path)'}${frameText}\n  source=${ref.sourceTweetLink || ref.sourceUrl || 'unknown'}${analysisText}`;
  });
  return [
    '[CREATIVE_REFERENCES]',
    `This session has ${getCreativeReferences(id).length} saved creative reference item(s) from fetched/downloaded media.`,
    'When Creative mode is active, treat these as visual style, pacing, composition, UI, and audio references. Use the listed image paths and selected frame paths as actual media evidence; inspect them again with analyze_image/analyze_video or reference-aware creative tools before final direction decisions.',
    ...lines,
  ].join('\n');
}

export function setCreativeMode(id: string, mode: CreativeMode | null): CreativeMode | null {
  const session = getSession(id);
  session.creativeMode = normalizeCreativeMode(mode);
  session.lastActiveAt = Date.now();
  saveSession(id);
  return session.creativeMode || null;
}

export function getCanvasProjectRoot(id: string): string | null {
  const session = getSession(id);
  return typeof session.canvasProjectRoot === 'string' && session.canvasProjectRoot.trim()
    ? session.canvasProjectRoot
    : null;
}

export function getCanvasProjectLabel(id: string): string | null {
  const session = getSession(id);
  return typeof session.canvasProjectLabel === 'string' && session.canvasProjectLabel.trim()
    ? session.canvasProjectLabel
    : null;
}

export function getCanvasProjectLink(id: string): CanvasProjectLink | null {
  const session = getSession(id);
  return normalizeCanvasProjectLink(session.canvasProjectLink);
}

export function setCanvasProject(id: string, rootPath: string | null, label?: string | null): { rootPath: string | null; label: string | null } {
  const session = getSession(id);
  const prevRoot = typeof session.canvasProjectRoot === 'string' && session.canvasProjectRoot.trim()
    ? session.canvasProjectRoot.trim()
    : null;
  session.canvasProjectRoot = typeof rootPath === 'string' && rootPath.trim() ? rootPath.trim() : null;
  session.canvasProjectLabel = typeof label === 'string' && label.trim()
    ? label.trim()
    : (session.canvasProjectRoot ? path.basename(session.canvasProjectRoot) : null);
  if (session.canvasProjectRoot !== prevRoot) {
    session.canvasProjectLink = session.canvasProjectRoot
      ? { rootPath: session.canvasProjectRoot, github: null, vercel: null }
      : null;
  }
  session.lastActiveAt = Date.now();
  saveSession(id);
  return {
    rootPath: session.canvasProjectRoot || null,
    label: session.canvasProjectLabel || null,
  };
}

export function setCanvasProjectLink(id: string, nextLink: CanvasProjectLink | null): CanvasProjectLink | null {
  const session = getSession(id);
  const normalized = normalizeCanvasProjectLink(nextLink);
  session.canvasProjectLink = normalized;
  session.lastActiveAt = Date.now();
  saveSession(id);
  return normalizeCanvasProjectLink(session.canvasProjectLink);
}

export function markSessionReadForMobile(id: string, readAt: number = Date.now()): SessionSummary | null {
  const sessionId = String(id || '').trim();
  if (!sessionId) return null;
  const session = getSession(sessionId);
  const timestamp = Number.isFinite(Number(readAt)) ? Number(readAt) : Date.now();
  session.mobileLastReadAt = Math.min(Date.now(), getLastMessageTimestamp(session.history) || 0, Math.max(Number(session.mobileLastReadAt || 0) || 0, timestamp));
  saveSession(sessionId);
  // Session lists read the index; don't make them wait for the debounced save.
  updateSessionSummaryInMemory(session);
  return buildSessionSummary(session);
}

/** WS frame for any change to the shared read marker, so every open device updates live. */
export function sessionReadEvent(sessionId: string, summary: SessionSummary) {
  return { type: 'session_read', sessionId, mobileLastReadAt: summary.mobileLastReadAt || 0, lastAssistantAt: summary.lastAssistantAt || 0, mobileUnread: summary.mobileUnread === true };
}


type SessionDeletedListener = (sessionId: string) => void;
const sessionDeletedListeners = new Set<SessionDeletedListener>();

/**
 * Observe successful chat deletion. Owners of chat-scoped durable state (for
 * example background worker conversations retained for follow-ups) use this
 * to remove that state together with the parent chat.
 */
export function onSessionDeleted(listener: SessionDeletedListener): () => void {
  sessionDeletedListeners.add(listener);
  return () => { sessionDeletedListeners.delete(listener); };
}

export function deleteSession(id: string): boolean {
  const deleted = deleteSessionStorage(id);
  if (deleted) {
    const sessionId = String(id);
    for (const listener of Array.from(sessionDeletedListeners)) {
      try { listener(sessionId); } catch (error) { console.warn('[session] deletion listener failed:', error); }
    }
  }
  return deleted;
}

function deleteSessionStorage(id: string): boolean {
  assertWritable('chat', id);
  const sessionId = assertSafeStorageId(id, 'session id');
  deleteCachedSession(sessionId);
  clearToolObservationSnapshotCache(sessionId);
  const existing = sessionSaveTimers.get(sessionId);
  if (existing) {
    clearTimeout(existing);
    sessionSaveTimers.delete(sessionId);
  }
  discardInFlightSave(sessionId);
  const filePath = getSessionPath(sessionId);
  if (fs.existsSync(filePath)) {
    try {
      fs.unlinkSync(filePath);
    } catch {
      return false;
    }
  }
  // Rollbacks and external cleanup can remove the transcript before a
  // long-lived gateway reloads its in-memory/index summary. Treat removal of
  // that orphaned summary as a successful deletion so stale sidebar rows do
  // not survive a restart.
  const removedSummary = removeSessionSummary(sessionId);
  return removedSummary || !fs.existsSync(filePath);
}

/**
 * One-time migration: fold legacy per-run automated sessions
 * (`auto_<jobId>_<timestamp>`) into the stable per-job thread (`auto_<jobId>`),
 * preserving chronological history, then delete the per-run files.
 *
 * Scheduled jobs originally spawned a fresh session every run, producing one
 * "Automated Task" chat per run. They now use a single stable session per job.
 * This consolidates the historical clutter so the UI shows one thread per job.
 *
 * Returns the number of legacy per-run sessions consolidated.
 */
export function consolidateLegacyAutomatedSessions(): number {
  ensureSessionDir();
  let files: string[];
  try {
    files = fs.readdirSync(SESSION_DIR).filter((f) => f.endsWith('.json') && f !== '_index.json');
  } catch {
    return 0;
  }

  // Group legacy per-run files by jobId. Legacy id shape: auto_<jobId>_<digits>.
  // The stable id is auto_<jobId> (no trailing _<digits>). jobId itself may
  // contain underscores, so we strip a trailing _<digits> run suffix.
  const legacyByJob = new Map<string, Array<{ id: string; ts: number }>>();
  for (const file of files) {
    const id = file.slice(0, -5);
    if (!isSafeStorageId(id)) continue;
    // Legacy heartbeat runs (heartbeat_<agentId>_<ms>) fold into the agent's
    // single heartbeat thread auto_heartbeat_<agentId>.
    const m = /^auto_(.+)_(\d{10,})$/i.exec(id) || /^(heartbeat_.+)_(\d{10,})$/i.exec(id);
    if (!m) continue;
    const jobId = m[1];
    const ts = Number(m[2]) || 0;
    if (!legacyByJob.has(jobId)) legacyByJob.set(jobId, []);
    legacyByJob.get(jobId)!.push({ id, ts });
  }

  let consolidated = 0;
  for (const [jobId, runs] of legacyByJob) {
    runs.sort((a, b) => a.ts - b.ts);
    const stableId = `auto_${jobId}`;
    const heartbeatAgent = /^heartbeat_(.+)$/i.exec(jobId)?.[1];
    const stable = getSession(stableId);
    if (!Array.isArray(stable.history)) stable.history = [];
    const seen = new Set(
      stable.history.map((m) => `${m.role}\0${m.timestamp || ''}\0${String(m.content || '').slice(0, 200)}`),
    );

    for (const run of runs) {
      if (run.id === stableId) continue;
      let legacyHistory: ChatMessage[] = [];
      try {
        const data = JSON.parse(fs.readFileSync(getSessionPath(run.id), 'utf-8'));
        legacyHistory = Array.isArray(data?.history) ? data.history : [];
      } catch {
        legacyHistory = [];
      }
      for (const msg of legacyHistory) {
        const key = `${msg.role}\0${msg.timestamp || ''}\0${String(msg.content || '').slice(0, 200)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        stable.history.push(msg);
      }
      if (deleteSession(run.id)) consolidated++;
    }

    if (consolidated > 0 || runs.length > 0) {
      // Sort merged history chronologically and persist the stable thread.
      stable.history.sort((a, b) => Number(a.timestamp || 0) - Number(b.timestamp || 0));
      stable.channel = stable.channel || inferChannelFromSessionId(stableId);
      if (heartbeatAgent && !String(stable.title || '').trim()) stable.title = `💓 ${heartbeatAgent} heartbeat`;
      stable.autoTitleLocked = true;
      flushSession(stableId);
    }
  }

  if (consolidated > 0) {
    console.log(`[session] Consolidated ${consolidated} legacy automated session(s) into stable per-job threads`);
  }
  return consolidated;
}

export function renameSession(id: string, title: string): SessionSummary | null {
  const sessionId = String(id || '').trim();
  const nextTitle = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!sessionId || !nextTitle) return null;
  const session = getSession(sessionId);
  session.title = nextTitle;
  session.autoTitleLocked = true;
  session.lastActiveAt = Date.now();
  flushSession(sessionId);
  return buildSessionSummary(session);
}

export function autoNameSession(id: string, title: string, owner?: Session): SessionSummary | null {
  const sessionId = String(id || '').trim();
  const nextTitle = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!sessionId || !nextTitle) return null;
  const session = owner ? getLoadedSession(sessionId) : getSession(sessionId);
  if (!session || (owner && (session !== owner || owner.externalAgent || owner.externalImport)) || session.autoTitleLocked) return null;
  const oldTitle = session.title, oldLock = session.autoTitleLocked, oldActive = session.lastActiveAt;
  session.title = nextTitle;
  session.autoTitleLocked = true;
  if (!owner) session.lastActiveAt = Date.now(); // keep connected-agent behavior; native reply already advanced it
  try { if (flushSession(sessionId)) return buildSessionSummary(session); } catch { /* directory may be unavailable */ }
  session.title = oldTitle;
  session.autoTitleLocked = oldLock;
  session.lastActiveAt = oldActive;
  saveSession(sessionId); // flush consumed the normal reply's pending save; restore it on failure
  return null;
}

/**
 * Live connected-agent binding for a session, without creating a session that
 * does not exist. Native-turn entry points use this to refuse bound chats.
 */
export function getSessionExternalAgent(id: string): ExternalAgentBinding | undefined {
  const sessionId = String(id || '').trim();
  if (!sessionId) return undefined;
  const cached = sessions.get(sessionId);
  if (cached) return cached.externalImport ? undefined : cached.externalAgent;
  if (!sessionExists(sessionId)) return undefined;
  const session = getSession(sessionId);
  return session.externalImport ? undefined : session.externalAgent;
}

/** Write the binding (or clear it with null in tests). Never set alongside externalImport. */
export function setSessionExternalAgent(id: string, binding: ExternalAgentBinding | null): ExternalAgentBinding | undefined {
  const session = getSession(id);
  if (binding && session.externalImport) throw new Error('An imported chat cannot be bound to a live agent.');
  session.externalAgent = binding ? normalizeExternalAgentBinding(binding) : undefined;
  flushSession(id);
  return session.externalAgent;
}

/** Where a chat works when that is another computer. Never creates a chat that does not exist. */
export function getSessionComputer(id: string): SessionComputer | undefined {
  const sessionId = String(id || '').trim();
  if (!sessionId) return undefined;
  const cached = sessions.get(sessionId);
  if (cached) return cached.computer;
  return sessionExists(sessionId) ? getSession(sessionId).computer : undefined;
}

export function setSessionComputer(id: string, computer: SessionComputer | null): void {
  getSession(id).computer = normalizeSessionComputer(computer);
  flushSession(id);
}

/** Every listed chat that has a computer of its own. */
export const sessionsWithComputer = (): SessionSummary[] => Object.values(loadSessionIndex().summaries).filter((summary) => summary.computer);

export function cleanupSessions(nowMs: number = Date.now()): { deleted: number; scanned: number } {
  ensureSessionDir();
  let deleted = 0;
  let scanned = 0;
  try {
    const files = fs.readdirSync(SESSION_DIR).filter((f) => f.endsWith('.json') && f !== '_index.json');
    for (const file of files) {
      const id = file.replace(/\.json$/i, '');
      if (!isSafeStorageId(id)) continue;
      scanned++;
      if (!AUTO_SESSION_ID_RE.test(id)) continue;
      let filePath: string;
      try {
        filePath = getSessionPath(id);
      } catch {
        continue;
      }
      let st: fs.Stats;
      try {
        st = fs.statSync(filePath);
      } catch {
        continue;
      }
      const ageMs = nowMs - Number(st.mtimeMs || 0);
      if (ageMs < SESSION_CLEANUP_MAX_AGE_MS) continue;
      try {
        fs.unlinkSync(filePath);
        deleteCachedSession(id);
        clearToolObservationSnapshotCache(id);
        removeSessionSummary(id);
        deleted++;
      } catch {
        // ignore unlink failures; next startup can retry
      }
    }
  } catch {
    return { deleted: 0, scanned: 0 };
  }
  return { deleted, scanned };
}

/** Everything but the history, which is scrubbed message by message as it is written. */
function scrubSession(session: Session): Session {
  return {
    ...session,
    latestContextSummary: session.latestContextSummary
      ? scrubPersistedText(session.latestContextSummary)
      : session.latestContextSummary,
    workingContextPackets: Array.isArray(session.workingContextPackets)
      ? session.workingContextPackets.map((packet) => scrubPersistedData(packet)).slice(-WORKING_CONTEXT_PACKET_LIMIT)
      : [],
    mainChatGoal: scrubMainChatGoal(session.mainChatGoal),
    mainChatGoalHistory: Array.isArray(session.mainChatGoalHistory)
      ? session.mainChatGoalHistory.map((goal) => scrubMainChatGoal(goal)).filter(Boolean) as MainChatGoalState[]
      : session.mainChatGoalHistory,
    externalImport: session.externalImport ? scrubPersistedData(session.externalImport) : session.externalImport,
    // Live connected-agent binding: agent id, folder, upstream session id and last turn status only.
    externalAgent: normalizeExternalAgentBinding(session.externalAgent),
  };
}

function scrubHistoryMessage(msg: ChatMessage): ChatMessage {
  return {
    ...msg,
    content: scrubPersistedText(msg.content),
    toolLog: msg.toolLog ? scrubPersistedText(msg.toolLog) : msg.toolLog,
    visibleReasoningSummary: msg.visibleReasoningSummary
      ? scrubPersistedText(msg.visibleReasoningSummary)
      : msg.visibleReasoningSummary,
    commentaryContext: msg.commentaryContext
      ? scrubPersistedText(msg.commentaryContext).slice(0, MAX_PERSISTED_COMMENTARY_CONTEXT_CHARS)
      : msg.commentaryContext,
    historicalEvents: Array.isArray(msg.historicalEvents)
      ? scrubPersistedData(msg.historicalEvents).slice(0, 500)
      : msg.historicalEvents,
    processEntries: Array.isArray(msg.processEntries)
      ? msg.processEntries.slice(-MAX_PERSISTED_PROCESS_ENTRIES).map((entry) => ({
          ...entry,
          content: entry?.content ? scrubPersistedText(String(entry.content)) : entry?.content,
        }))
      : msg.processEntries,
    liveTraceEntries: Array.isArray(msg.liveTraceEntries)
      ? msg.liveTraceEntries.slice(-MAX_PERSISTED_LIVE_TRACE_ENTRIES)
      : msg.liveTraceEntries,
  };
}

function sessionSnapshotSteps(id: string, session: Session): Generator<void, SessionSnapshot, void> {
  return buildSessionSnapshot(id, scrubSession(session) as unknown as Record<string, unknown>, session.history, scrubHistoryMessage);
}

/** Longest stretch a background save works before it lets the gateway answer. */
const SESSION_SNAPSHOT_SLICE_MS = 12;

/** Null when a newer save, a flush or a deletion overtook this one. */
async function buildSessionSnapshotInSlices(id: string, session: Session, revision: number): Promise<SessionSnapshot | null> {
  const steps = sessionSnapshotSteps(id, session);
  let sliceStartedAt = performance.now();
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
    if (performance.now() - sliceStartedAt < SESSION_SNAPSHOT_SLICE_MS) continue;
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (Number(sessionSaveRevisions.get(id) || 0) !== revision) return null;
    sliceStartedAt = performance.now();
  }
}

function resolveSessionPersistenceIdleWaiters(): void {
  if (sessionSnapshotDrainActive || sessionSnapshotDrainScheduled || pendingSessionSnapshots.size) return;
  for (const resolve of sessionPersistenceIdleWaiters) resolve();
  sessionPersistenceIdleWaiters.clear();
}

function scheduleSessionSnapshotDrain(): void {
  if (sessionSnapshotDrainScheduled || sessionSnapshotDrainActive) return;
  sessionSnapshotDrainScheduled = true;
  setImmediate(() => {
    sessionSnapshotDrainScheduled = false;
    void drainSessionSnapshots();
  });
}

function enqueueSessionSnapshot(id: string, revision: number): void {
  const existing = pendingSessionSnapshots.get(id) || 0;
  if (revision > existing) pendingSessionSnapshots.set(id, revision);
  scheduleSessionSnapshotDrain();
}

async function drainSessionSnapshots(): Promise<void> {
  if (sessionSnapshotDrainActive) return;
  sessionSnapshotDrainActive = true;
  try {
    while (pendingSessionSnapshots.size) {
      const next = pendingSessionSnapshots.entries().next().value as [string, number] | undefined;
      if (!next) break;
      const [id, revision] = next;
      pendingSessionSnapshots.delete(id);
      const latest = sessions.get(id);
      if (!latest || Number(sessionSaveRevisions.get(id) || 0) !== revision) continue;

      latest.lastAssistantAt = getLastAssistantTimestamp(latest.history);
      applyAutoSessionTitleOnce(latest);
      ensureSessionDir();
      const snapshot = await buildSessionSnapshotInSlices(id, latest, revision);
      if (!snapshot) continue;
      if (sessions.get(id) === latest) setSessionCacheWeight(id, latest, snapshot.weight);
      const index = updateSessionSummaryInMemory(latest);
      const indexWriteRevision = ++sessionIndexRevision;
      const indexJson = JSON.stringify(index);
      const sessionPath = getSessionPath(id);
      const indexPath = sessionIndexPath();
      const sessionTempPath = `${sessionPath}.${process.pid}.${revision}.tmp`;
      const indexTempPath = `${indexPath}.${process.pid}.${indexWriteRevision}.tmp`;
      try {
        await Promise.all([
          fs.promises.writeFile(sessionTempPath, snapshot.chunks),
          fs.promises.writeFile(indexTempPath, indexJson, 'utf-8'),
        ]);
        if (Number(sessionSaveRevisions.get(id) || 0) !== revision) continue;
        assertWritable('chat', id);
        await fs.promises.rename(sessionTempPath, sessionPath);
        sessionPersistedRevisions.set(id, Math.max(revision, Number(sessionPersistedRevisions.get(id) || 0)));
        if (sessionIndexRevision === indexWriteRevision) {
          await fs.promises.rename(indexTempPath, indexPath);
        }
        notifySessionWritten(id);
      } catch (err) {
        console.warn(`[session] Failed to save session ${id}:`, err);
      } finally {
        await Promise.all([
          fs.promises.rm(sessionTempPath, { force: true }).catch(() => undefined),
          fs.promises.rm(indexTempPath, { force: true }).catch(() => undefined),
        ]);
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  } finally {
    sessionSnapshotDrainActive = false;
    if (pendingSessionSnapshots.size) scheduleSessionSnapshotDrain();
    resolveSessionPersistenceIdleWaiters();
  }
}

export function saveSession(id: string): void {
  assertWritable('chat', id);
  const session = sessions.get(id);
  if (!session) return;
  markSessionCacheWeightDirty(id);
  const revision = Number(sessionSaveRevisions.get(id) || 0) + 1;
  sessionSaveRevisions.set(id, revision);

  const existing = sessionSaveTimers.get(id);
  if (existing) clearTimeout(existing);

  const timer = setTimeout(() => {
    sessionSaveTimers.delete(id);
    enqueueSessionSnapshot(id, revision);
  }, SESSION_SAVE_DEBOUNCE_MS);
  if (typeof (timer as any).unref === 'function') {
    (timer as any).unref();
  }
  sessionSaveTimers.set(id, timer);
}

export function flushSession(id: string): boolean {
  assertWritable('chat', id);
  const existing = sessionSaveTimers.get(id);
  if (existing) {
    clearTimeout(existing);
    sessionSaveTimers.delete(id);
  }
  pendingSessionSnapshots.delete(id);
  const revision = Number(sessionSaveRevisions.get(id) || 0) + 1;
  sessionSaveRevisions.set(id, revision);
  const session = sessions.get(id);
  if (!session) return false;
  session.lastAssistantAt = getLastAssistantTimestamp(session.history);
  applyAutoSessionTitleOnce(session);
  ensureSessionDir();
  try {
    // Compact JSON, matching the async snapshot path. Pretty-printing a 20 MB
    // thread roughly doubles serialize + write time on the shutdown path.
    const snapshot = runSessionSnapshot(sessionSnapshotSteps(id, session));
    setSessionCacheWeight(id, session, snapshot.weight);
    writeFileAtomicSync(getSessionPath(id), snapshot.chunks);
  } catch (err) {
    console.warn(`[session] Failed to flush session ${id}:`, err);
    return false;
  }
  sessionPersistedRevisions.set(id, revision);
  try { upsertSessionSummary(session); } catch (err) {
    console.warn(`[session] Saved ${id}; retrying session index:`, err);
    try { upsertSessionSummary(session); } catch (retryErr) { console.warn('[session] Index retry failed:', retryErr); }
  }
  notifySessionWritten(id);
  return true;
}

// Warm handoff: a draining gateway tells the replacement which session files
// it just rewrote so the replacement drops any cached copy of them.
let sessionWriteObserver: ((sessionId: string) => void) | null = null;

export function setSessionWriteObserver(observer: ((sessionId: string) => void) | null): void {
  sessionWriteObserver = observer;
}

function notifySessionWritten(id: string): void {
  if (!sessionWriteObserver) return;
  try { sessionWriteObserver(id); } catch {}
}

export function getWorkspace(id: string): string {
  return getSession(id).workspace;
}

export function setWorkspace(id: string, workspacePath: string): void {
  const session = getSession(id);
  session.workspace = workspacePath;
  session.lastActiveAt = Date.now();
  saveSession(id);
}

function normalizeScopePath(input: string): string {
  return String(input || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.?\//, '')
    .replace(/\/{2,}/g, '/')
    .replace(/\/$/, '');
}

export function setSessionMutationScope(id: string, scope: SessionMutationScope | null): void {
  if (!scope) {
    sessionMutationScopes.delete(id);
    return;
  }
  const allowedFiles = Array.from(new Set((scope.allowedFiles || []).map(normalizeScopePath).filter(Boolean)));
  const allowedDirs = Array.from(new Set((scope.allowedDirs || []).map(normalizeScopePath).filter(Boolean)));
  sessionMutationScopes.set(id, { allowedFiles, allowedDirs });
}

export function clearSessionMutationScope(id: string): void {
  sessionMutationScopes.delete(id);
}

export function getSessionMutationScope(id: string): SessionMutationScope | null {
  return sessionMutationScopes.get(id) || null;
}

function getSessionUserTurnCounter(session: Session): number {
  if (Number.isFinite(Number(session.userTurnCounter))) {
    return Math.max(0, Math.floor(Number(session.userTurnCounter)));
  }
  const derived = (session.history || []).filter((msg) => msg.role === 'user').length;
  session.userTurnCounter = derived;
  return derived;
}

export function setSessionPinned(id: string, pinned: boolean): SessionSummary | null {
  const sessionId = String(id || '').trim();
  if (!sessionId) return null;
  const session = getSession(sessionId);
  session.pinnedAt = pinned ? (Number(session.pinnedAt) || Date.now()) : undefined;
  flushSession(sessionId);
  return buildSessionSummary(session);
}

/**
 * Persist the order of the visible sidebar thread set. The caller may send
 * only the cards currently rendered; omitted sessions retain their current
 * relative order and remain below the supplied cards. This keeps drag/drop
 * useful even when the sidebar is virtualized or showing only its first page.
 */
export function reorderSessionSidebar(
  sessionIds: string[],
  options: { channel?: Session['channel']; state?: SessionListOptions['state'] } = {},
): SessionSummary[] {
  const requestedIds = [...new Set((Array.isArray(sessionIds) ? sessionIds : [])
    .map((id) => String(id || '').trim())
    .filter((id) => isSafeStorageId(id)))];
  if (!requestedIds.length) return [];

  // Index-only listing: a reorder must not start the transcript-wide repair.
  const available = getSortedSessionSummaries(options.channel || 'web', true, 'all', options.state || 'all', false, false);
  const availableIds = available.map((summary) => summary.id);
  const availableSet = new Set(availableIds);
  // Only known rows move: unknown ids change nothing, omitted rows keep their stored ranks.
  const movedIds = requestedIds.filter((id) => availableSet.has(id));
  if (!movedIds.length) return [];
  const orderedIds = [...movedIds, ...availableIds.filter((id) => !movedIds.includes(id))];

  const index = loadSessionIndex();
  // Effective-rank base; only moved rows may push it into the future (see sidebarReorderBase).
  const base = sidebarReorderBase(available, movedIds, Date.now());
  movedIds.forEach((id, position) => {
    const order = base + movedIds.length - position;
    const summary = index.summaries[id];
    // Rows indexed before import provenance existed lack externalImport: restore it from the
    // moved transcript even if the row already has an order (order is not provenance).
    const hydrated = summary.externalImport ? null : buildSessionSummaryFromFile(id);
    index.summaries[id] = { ...summary, ...(hydrated || {}), sidebarOrder: order };
    const cached = sessions.get(id);
    if (cached) cached.sidebarOrder = order;
  });
  saveSessionIndex(index);
  return orderedIds
    .map((id) => index.summaries[id])
    .filter((summary): summary is SessionSummary => !!summary);
}

/**
 * Manual settling changes only sidebar visibility. The full session object,
 * transcript, memory links, resources, pins, unread state, and runtime state
 * remain intact and are persisted exactly as before.
 */
export function settleSession(id: string, settled = true): SessionSummary | null {
  const sessionId = String(id || '').trim();
  if (!sessionId) return null;
  const session = getSession(sessionId);
  session.settledAt = settled ? (Number(session.settledAt) || Date.now()) : undefined;
  flushSession(sessionId);
  return buildSessionSummary(session);
}

export function unsettleSession(id: string): SessionSummary | null {
  return settleSession(id, false);
}

/** Snooze (`until` null = until needed) or clear it with `until` false. */
export function setSessionSnooze(id: string, until: number | null | false, ackKey?: string, ackKeys?: string[]): SessionSummary | null {
  const session = String(id || '').trim() ? getSession(String(id).trim()) : null;
  if (!session) return null;
  const prior = session.snooze;
  session.snooze = until === false ? undefined : normalizeSessionSnooze({ at: Date.now(), until, ackKey, ackKeys });
  try {
    if (!flushSession(session.id)) throw new Error('Could not persist session snooze');
  } catch (error) { session.snooze = prior; throw error; }
  updateSessionSummaryInMemory(session);
  return buildSessionSummary(session);
}

/**
 * Explicitly restores the unread state for a chat in the mobile inbox. This is
 * intentionally separate from `markSessionReadForMobile`: read timestamps are
 * normally monotonic, while a user action must be able to put a chat back into
 * the unread state after it has been opened.
 */
export function markSessionUnreadForMobile(id: string): SessionSummary | null {
  const sessionId = String(id || '').trim();
  if (!sessionId) return null;
  const session = getSession(sessionId);
  session.mobileLastReadAt = 0;
  saveSession(sessionId);
  // Without this the drawer's immediate re-list read the stale index summary
  // (still read), cached it, and "Mark as unread" looked like it did nothing.
  updateSessionSummaryInMemory(session);
  return buildSessionSummary(session);
}

export function getChatModelRoute(id: string): ChatModelRoute | undefined {
  return normalizeChatModelRoute(getSession(id).chatModelRoute);
}

export function setChatModelRoute(id: string, route: Omit<ChatModelRoute, 'version' | 'updatedAt'>): ChatModelRoute {
  const session = getSession(id);
  const next = normalizeChatModelRoute({ ...route, version: 1, updatedAt: Date.now() });
  if (!next) throw new Error('A provider and model are required for this chat route.');
  persistChatRoute(session, id, next);
  return next;
}

export function clearChatModelRoute(id: string): void {
  const session = getSession(id);
  if (session.chatModelRoute) persistChatRoute(session, id, undefined);
}

function persistChatRoute(session: Session, id: string, route: ChatModelRoute | undefined): void {
  const previous = session.chatModelRoute;
  const at = session.lastActiveAt;
  session.chatModelRoute = route;
  session.lastActiveAt = Date.now();
  try {
    if (!flushSession(id)) throw new Error('Could not save the chat model route.');
  } catch (error) {
    session.chatModelRoute = previous;
    session.lastActiveAt = at;
    throw error;
  }
}

export function activateToolCategory(
  id: string,
  category: string,
  options: { scope?: ToolCategoryActivationScope; turns?: number } = {},
): void {
  const session = getSession(id);
  const cleanCategory = normalizeSessionToolCategory(category);
  if (!cleanCategory) return;
  const scope = normalizeToolCategoryActivationScope(options.scope);
  const currentTurn = getSessionUserTurnCounter(session);
  pruneScopedToolCategoryActivations(session, getSessionUserTurnCounter(session));

  if (scope === 'session') {
    if (!session.activatedToolCategories) session.activatedToolCategories = [];
    const scopedBefore = (session.scopedToolCategoryActivations || []).length;
    session.scopedToolCategoryActivations = (session.scopedToolCategoryActivations || [])
      .filter((entry) => entry.category !== cleanCategory);
    if (!session.activatedToolCategories.includes(cleanCategory)) {
      session.activatedToolCategories.push(cleanCategory);
      saveSession(id);
    } else if ((session.scopedToolCategoryActivations || []).length !== scopedBefore) {
      saveSession(id);
    }
    return;
  }

  const ttlTurns = scope === 'ttl'
    ? Math.max(1, Math.floor(Number(options.turns) || 1))
    : scope === 'next_turn'
      ? 2
      : 1;
  const expiresAfterTurn = currentTurn + ttlTurns - 1;
  const nextEntry: ScopedToolCategoryActivation = {
    category: cleanCategory,
    scope: scope === 'ttl' ? 'ttl' : scope,
    activatedAtTurn: currentTurn,
    expiresAfterTurn,
    turns: ttlTurns,
    activatedAt: Date.now(),
  };
  const scoped = (session.scopedToolCategoryActivations || [])
    .filter((entry) => entry.category !== cleanCategory);
  scoped.push(nextEntry);
  session.scopedToolCategoryActivations = scoped.slice(-64);
  // The scope above is the guaranteed minimum. The warm entry keeps the category
  // loaded past it for as long as its tools keep being called.
  session.warmToolCategories = touchWarmToolCategory(session.warmToolCategories, cleanCategory, currentTurn, false);
  saveSession(id);
}

export { DEFAULT_WARM_TOOL_CATEGORIES } from './session-tool-categories';

export function seedDefaultWarmToolCategories(id: string): void {
  const session = getSession(id);
  const turn = getSessionUserTurnCounter(session);
  if (turn > 1 || (session.warmToolCategories || []).length > 0) return;
  let warm = session.warmToolCategories || [];
  for (const category of DEFAULT_WARM_TOOL_CATEGORIES) {
    warm = touchWarmToolCategory(warm, normalizeSessionToolCategory(category), turn, true);
  }
  if (warm.length === 0) return;
  session.warmToolCategories = warm;
  saveSession(id);
}

function isWarmToolCategoryRetentionEnabled(session: Session): boolean {
  try {
    const cfg = getConfig().getConfig() as any;
    const provider = session.chatModelRoute?.providerId || cfg.llm?.provider;
    // The existing Anthropic opt-out keeps working; there is no other switch.
    return !(provider === 'anthropic' && cfg.llm?.providers?.anthropic?.sticky_tool_categories === false);
  } catch {
    return true;
  }
}

/**
 * Called after a tool runs. Refreshes the warm entry of the tool's category so
 * it stays loaded for the next turns. It only refreshes a category this session
 * already has loaded; it never loads one and never creates a session.
 */
export function noteToolCategoryUse(id: string, category: string | null | undefined): void {
  const session = sessions.get(String(id || ''));
  if (!session) return;
  const cleanCategory = normalizeSessionToolCategory(category);
  if (!cleanCategory) return;
  const before = session.warmToolCategories || [];
  const warm = refreshLoadedWarmToolCategories(before, session.scopedToolCategoryActivations || [], cleanCategory, getSessionUserTurnCounter(session));
  if (warm === before) return;
  session.warmToolCategories = warm;
  saveSession(id);
}

export function captureToolCategoryActivationState(
  id: string,
  category: string,
): ToolCategoryActivationSnapshot {
  const session = getSession(id);
  const cleanCategory = normalizeSessionToolCategory(category);
  const changed = pruneScopedToolCategoryActivations(session, getSessionUserTurnCounter(session));
  if (changed) saveSession(id);
  return {
    category: cleanCategory,
    persistent: Array.isArray(session.activatedToolCategories)
      && session.activatedToolCategories.includes(cleanCategory),
    scoped: (Array.isArray(session.scopedToolCategoryActivations)
      ? session.scopedToolCategoryActivations
      : [])
      .filter((entry) => entry.category === cleanCategory)
      .map((entry) => ({ ...entry })),
    warm: (session.warmToolCategories || []).map((entry) => ({ ...entry })),
  };
}

/**
 * Restore only the snapshotted category.  Do not call deactivateToolCategory
 * here: that helper intentionally removes every activation for a category,
 * which would also erase a valid session activation that predated the failed
 * provisioning attempt.
 */
export function restoreToolCategoryActivationState(
  id: string,
  snapshot: ToolCategoryActivationSnapshot,
): void {
  const session = getSession(id);
  const cleanCategory = normalizeSessionToolCategory(snapshot?.category);
  if (!cleanCategory) return;

  const activeCategories = Array.isArray(session.activatedToolCategories)
    ? session.activatedToolCategories
    : [];
  const nextCategories = activeCategories.filter((entry) => entry !== cleanCategory);
  if (snapshot.persistent) nextCategories.push(cleanCategory);

  const scoped = Array.isArray(session.scopedToolCategoryActivations)
    ? session.scopedToolCategoryActivations
    : [];
  const nextScoped = scoped
    .filter((entry) => entry.category !== cleanCategory)
    .concat(snapshot.scoped.map((entry) => ({ ...entry })));

  session.activatedToolCategories = nextCategories;
  // A category whose provider surface could not be built must not stay advertised.
  session.warmToolCategories = restoreWarmToolCategories(session.warmToolCategories || [], snapshot, cleanCategory);
  session.scopedToolCategoryActivations = nextScoped;
  saveSession(id);
}

/**
 * Roll back a category activation when the provider-facing surface could not
 * be rebuilt. Activation is deliberately transactional at the chat boundary:
 * a category that is stored here but absent from the next provider request is
 * not callable and must not remain advertised as active.
 */
export function deactivateToolCategory(id: string, category: string): void {
  const session = getSession(id);
  const cleanCategory = String(category || '').trim();
  if (!cleanCategory) return;
  let changed = false;
  const retained = session.warmToolCategories || [];
  const nextRetained = retained.filter((entry) => entry.category !== cleanCategory);
  if (nextRetained.length !== retained.length) {
    session.warmToolCategories = nextRetained;
    changed = true;
  }
  const activeCategories = Array.isArray(session.activatedToolCategories)
    ? session.activatedToolCategories
    : [];
  const nextCategories = activeCategories.filter((entry) => entry !== cleanCategory);
  if (nextCategories.length !== activeCategories.length) {
    session.activatedToolCategories = nextCategories;
    changed = true;
  }
  const scoped = Array.isArray(session.scopedToolCategoryActivations)
    ? session.scopedToolCategoryActivations
    : [];
  const nextScoped = scoped.filter((entry) => entry.category !== cleanCategory);
  if (nextScoped.length !== scoped.length) {
    session.scopedToolCategoryActivations = nextScoped;
    changed = true;
  }
  if (changed) saveSession(id);
}

export function expireScopedToolCategoryActivations(id: string): void {
  const session = getSession(id);
  if (pruneScopedToolCategoryActivations(session, getSessionUserTurnCounter(session))) {
    saveSession(id);
  }
}

export function sessionHasUnsavedChanges(id: string): boolean {
  if (sessionSaveTimers.has(id) || pendingSessionSnapshots.has(id)) return true;
  return Number(sessionSaveRevisions.get(id) || 0) > Number(sessionPersistedRevisions.get(id) || 0);
}

/**
 * Write every cached session that has unsaved changes. Sessions that were only
 * loaded for reading (thread opens, history pages, sidebar previews) are already
 * identical on disk; rewriting them made shutdown cost ~2s with large threads.
 */
export function flushAllSessions(): { flushed: number; skipped: number } {
  let flushed = 0;
  let skipped = 0;
  for (const id of Array.from(sessions.keys())) {
    if (!sessionHasUnsavedChanges(id)) { skipped++; continue; }
    flushSession(id);
    flushed++;
  }
  return { flushed, skipped };
}

export function flushPendingSessionWrites(): Promise<void> {
  for (const [id, timer] of sessionSaveTimers) {
    clearTimeout(timer);
    sessionSaveTimers.delete(id);
    enqueueSessionSnapshot(id, Number(sessionSaveRevisions.get(id) || 0));
  }
  if (!sessionSnapshotDrainActive && !sessionSnapshotDrainScheduled && pendingSessionSnapshots.size === 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    sessionPersistenceIdleWaiters.add(resolve);
    scheduleSessionSnapshotDrain();
  });
}

export function flushPendingChatAuditWrites(): Promise<void> {
  if (!chatAuditDrainActive && !chatAuditDrainScheduled && chatAuditQueue.length === 0 && pendingChatAuditBatches.size === 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    chatAuditIdleWaiters.add(resolve);
    scheduleChatAuditDrain();
  });
}

export function getChatAuditPersistenceStatus(): {
  pendingBatches: number;
  pendingRecords: number;
  active: boolean;
  scheduled: boolean;
  completed: number;
  failed: number;
  dropped: number;
  markdownDropped: number;
  highWater: number;
  retainedBytes: number;
  maxPendingRecords: number;
  maxRetainedBytes: number;
} {
  return {
    pendingBatches: chatAuditQueue.length,
    pendingRecords: chatAuditPendingRecords,
    active: chatAuditDrainActive,
    scheduled: chatAuditDrainScheduled,
    completed: chatAuditCompleted,
    failed: chatAuditFailed,
    dropped: chatAuditDropped,
    markdownDropped: chatAuditMarkdownDropped,
    highWater: chatAuditHighWater,
    retainedBytes: chatAuditRetainedBytes,
    maxPendingRecords: MAX_PENDING_CHAT_AUDIT_RECORDS,
    maxRetainedBytes: MAX_PENDING_CHAT_AUDIT_BYTES,
  };
}

export function getSessionPersistenceStatus(): {
  pending: number;
  active: boolean;
  scheduled: boolean;
} {
  return {
    pending: pendingSessionSnapshots.size + sessionSaveTimers.size,
    active: sessionSnapshotDrainActive,
    scheduled: sessionSnapshotDrainScheduled,
  };
}

export function setActivatedToolCategories(id: string, categories: string[]): void {
  const session = getSession(id);
  const next = Array.from(new Set(
    (categories || [])
      .map((category) => normalizeSessionToolCategory(category))
      .filter(Boolean),
  ));
  session.activatedToolCategories = next;
  session.warmToolCategories = [];
  session.scopedToolCategoryActivations = [];
  saveSession(id);
}

export function getActivatedToolCategories(id: string): Set<string> {
  const session = getSession(id);
  const changed = pruneScopedToolCategoryActivations(session, getSessionUserTurnCounter(session));
  const persistent = Array.from(new Set(
    (session.activatedToolCategories || [])
      .map((category) => normalizeSessionToolCategory(category))
      .filter(Boolean),
  ));
  const scoped = normalizeScopedToolCategoryActivations(session.scopedToolCategoryActivations, getSessionUserTurnCounter(session));
  const categoriesChanged = JSON.stringify(persistent) !== JSON.stringify(session.activatedToolCategories || [])
    || JSON.stringify(scoped) !== JSON.stringify(session.scopedToolCategoryActivations || []);
  if (categoriesChanged) {
    session.activatedToolCategories = persistent;
    session.scopedToolCategoryActivations = scoped;
  }
  // Set order is the model-facing tool order. Keep it stable across turns:
  // session categories, then warm categories in the order they were first
  // loaded, then anything scoped that cannot be kept warm.
  const active = new Set(persistent);
  let retentionChanged = false;
  const warm = session.warmToolCategories || [];
  if (isWarmToolCategoryRetentionEnabled(session)) {
    for (const entry of warm) active.add(entry.category);
  } else if (warm.length) {
    session.warmToolCategories = [];
    retentionChanged = true;
  }
  for (const entry of scoped) {
    active.add(entry.category);
  }
  if (changed || categoriesChanged || retentionChanged) saveSession(id);
  return active;
}

function normalizeSessionSkillId(input: string): string {
  return String(input || '').trim();
}

function normalizeActivatedSkillResources(input: any): Record<string, string[]> {
  if (!input || typeof input !== 'object') return {};
  const out: Record<string, string[]> = {};
  for (const [rawSkillId, rawPaths] of Object.entries(input)) {
    const skillId = normalizeSessionSkillId(String(rawSkillId || ''));
    if (!skillId || !Array.isArray(rawPaths)) continue;
    const paths = Array.from(new Set(
      rawPaths
        .map((path) => String(path || '').trim())
        .filter(Boolean),
    ));
    if (paths.length) out[skillId] = paths;
  }
  return out;
}

export function activateSkillForSession(id: string, skillId: string): void {
  const normalized = normalizeSessionSkillId(skillId);
  if (!normalized) return;
  const session = getSession(id);
  if (!session.activatedSkillIds) session.activatedSkillIds = [];
  if (!session.activatedSkillIds.includes(normalized)) {
    session.activatedSkillIds.push(normalized);
    saveSession(id);
  }
}

export function setActivatedSkillIds(id: string, skillIds: string[]): void {
  const session = getSession(id);
  const next = Array.from(new Set(
    (skillIds || [])
      .map(normalizeSessionSkillId)
      .filter(Boolean),
  ));
  session.activatedSkillIds = next;
  saveSession(id);
}

export function getActivatedSkillIds(id: string): Set<string> {
  const session = getSession(id);
  return new Set(session.activatedSkillIds || []);
}

export function activateSkillResourceForSession(sessionId: string, skillId: string, resourcePath: string): void {
  const nSkill = normalizeSessionSkillId(skillId);
  const nPath = String(resourcePath || '').trim();
  if (!nSkill || !nPath) return;
  const session = getSession(sessionId);
  if (!session.activatedSkillResources) session.activatedSkillResources = {};
  const existing = session.activatedSkillResources[nSkill] || [];
  if (!existing.includes(nPath)) {
    session.activatedSkillResources[nSkill] = [...existing, nPath];
    saveSession(sessionId);
  }
}

export function getActivatedSkillResources(sessionId: string, skillId: string): string[] {
  const session = getSession(sessionId);
  return (session.activatedSkillResources || {})[normalizeSessionSkillId(skillId)] || [];
}

export function setBusinessContextEnabled(id: string, enabled: boolean): boolean {
  const session = getSession(id);
  const normalized = enabled === true;
  session.businessContextEnabled = normalized;
  session.lastActiveAt = Date.now();
  saveSession(id);
  return normalized;
}

export function isBusinessContextEnabled(id: string): boolean {
  return getSession(id).businessContextEnabled === true;
}
