/**
 * team-coordinator.ts — Distinct Managed-Team Coordinator Agent
 *
 * Each team has its own manager agent:
 *   - Runs in dedicated session `team_coord_{teamId}` (isolated from main chat)
 *   - Has access to dispatch_team_agent tool to run subagents
 *   - Posts its responses to team chat as 'manager'
 *   - Never writes to the main user chat session
 *   - Can message the main agent via message_main_agent for 2-way planning
 *   - Fixes small defects in member work itself (workspace_write preloaded); re-dispatches real rework
 *   - Escalates errors/blockers it cannot resolve to main agent BEFORE pausing
 */

import {
  getManagedTeam,
  saveManagedTeam,
  appendTeamChat,
  buildTeamContextRuntimeBlock,
  buildTeamRoomSummary,
  getMainAgentThread,
  drainManagerMessages,
  ensureManagedTeamManagerAgent,
  evaluateTeamGoalCompletionGate,
  isTeamGoalCompleted,
  isTeamGoalReadyToClose,
} from './managed-teams';
import { notifyMainAgent } from './notify-bridge';
import { sweepTeamEscalations } from './team-escalation-delivery';
import { getAgentById, getConfig } from '../../config/config';
import { setWorkspace } from '../session';
import { getTeamWorkspacePath } from './team-workspace';
import { captureRoomRuntimeProse, registerLiveRuntime, finishLiveRuntime, updateLiveRuntimeCheckpoint } from '../live-runtime-registry';
import { readAgentPromptFile, stripLegacyGeneratedAgentPromptLines } from '../../agents/agent-prompt-file.js';
import { parseProviderModelRef } from '../../agents/model-routing.js';
import { setRuntimeActorContext } from '../runtime-actor.js';
import { appendBackgroundSseTrace } from '../tasks/background-agent-trace.js';
import { buildDurableCommentaryContext } from '../context/commentary-context.js';
import { TEAM_MANAGER_REVIEW_PROMPT, TEAM_MANAGER_VERIFY_INSTRUCTION, buildTeamManagerContinuation, buildTeamManagerRules } from '../../runtime/role-instructions';

type HandleChatFn = (
  message: string,
  sessionId: string,
  sendSSE: (event: string, data: any) => void,
  pinnedMessages?: Array<{ role: string; content: string }>,
  abortSignal?: { aborted: boolean },
  callerContext?: string,
  modelOverride?: string,
  executionMode?: 'interactive' | 'background_task' | 'heartbeat' | 'cron' | 'team_manager' | 'team_subagent',
  toolFilter?: string[],
  attachments?: Array<{ base64: string; mimeType: string; name: string }>,
  reasoningOptions?: undefined,
  providerOverride?: string,
  callerOnToken?: (token: string) => void,
  runtimeOptions?: { toolCategoryDetectionText?: string },
) => Promise<{ type: string; text: string; thinking?: string }>;

const TEAM_MANAGER_TOOL_FILTER: string[] | undefined = undefined;
const LEGACY_TEAM_MANAGER_TOOL_FILTER = [
  'list_files', 'read_file', 'create_file', 'replace_lines', 'find_replace',
  'mkdir', 'list_directory',
  'memory',
  'write_note', 'send_telegram',
  'declare_plan', 'complete_plan_step', 'step_complete',
  'write_proposal',
  'agent_list', 'agent_info', 'talk_to_subagent',
  'message_subagent', 'talk_to_teammate', 'update_team_goal',
  'dispatch_team_agent', 'request_team_member_turn', 'get_agent_result',
  'post_to_team_chat', 'message_main_agent', 'reply_to_team', 'manage_team_goal',
];

interface CoordinatorDeps {
  handleChat: HandleChatFn;
  broadcastTeamEvent: (data: object) => void;
  onCoordinatorDone?: (event: { teamId: string; reason: string; turns: number; managerMessage: string }) => Promise<void> | void;
}

export interface CoordinatorConversationOptions {
  /** Clean task text for skill/memory/tool-category matching; falls back to the message. */
  toolCategoryDetectionText?: string;
  sendSSE?: (event: string, data: any) => void;
  abortSignal?: { aborted: boolean };
  sessionIdOverride?: string;
  threadId?: string;
  replyTargetType?: 'room' | 'team' | 'manager' | 'member' | 'user';
  replyTargetId?: string;
  replyTargetLabel?: string;
  attachments?: Array<{ base64: string; mimeType: string; name: string }>;
  suppressOriginatingSessionProgress?: boolean;
  /** Optional allowlist used by preview/read-only scheduled runs. */
  toolFilter?: string[];
}

export interface CoordinatorConversationResult {
  teamId: string;
  reason: string;
  turns: number;
  managerMessage: string;
}

type TeamManagerProcessEntry = {
  ts?: string;
  type?: string;
  content?: string;
  actor?: string;
  [key: string]: any;
};

interface TeamManagerTurnTracker {
  streamId: string;
  startedAt: number;
  stepCount: number;
  thinking: string;
  replyText: string;
  processEntries: TeamManagerProcessEntry[];
  liveTraceEntries: Array<Record<string, any>>;
  traceSeq: number;
  visibleReasoningSummary: string;
}

function broadcastTeamChatMessage(
  broadcastFn: (data: object) => void,
  teamId: string,
  teamName: string,
  chatMessage: any,
): void {
  if (!chatMessage) return;
  broadcastFn({
    type: 'team_chat_message',
    teamId,
    teamName,
    chatMessage,
    text: String(chatMessage.content || ''),
  });
}

function safeManagerPreview(value: any, max = 400): string {
  if (value == null) return '';
  if (typeof value === 'string') return value.slice(0, max);
  try {
    return JSON.stringify(value).slice(0, max);
  } catch {
    return String(value).slice(0, max);
  }
}

function createTeamManagerTurnTracker(teamId: string, turn: number): TeamManagerTurnTracker {
  return {
    streamId: `team_manager_${teamId}_${Date.now()}_${turn}`,
    startedAt: Date.now(),
    stepCount: 0,
    thinking: '',
    replyText: '',
    processEntries: [],
    liveTraceEntries: [],
    traceSeq: 0,
    visibleReasoningSummary: '',
  };
}

function getTeamManagerTerminalMarker(text: string): 'goal_complete' | 'needs_input' | 'waiting_main_agent' | null {
  const upper = String(text || '').toUpperCase();
  const markers = [
    upper.includes('[GOAL_COMPLETE]') ? 'goal_complete' : null,
    upper.includes('[NEEDS_INPUT]') ? 'needs_input' : null,
    upper.includes('[WAITING_MAIN_AGENT]') ? 'waiting_main_agent' : null,
  ].filter(Boolean) as Array<'goal_complete' | 'needs_input' | 'waiting_main_agent'>;
  if (markers.length === 0) return null;
  if (markers.length > 1) {
    // Blocked/waiting states are safer than accidentally declaring a blocked run complete.
    if (markers.includes('waiting_main_agent')) return 'waiting_main_agent';
    if (markers.includes('needs_input')) return 'needs_input';
  }
  return markers[0];
}

type GoalCompleteDecision =
  | { action: 'accept'; note: string }
  | { action: 'already_done' }
  | { action: 'wait'; message: string }
  | { action: 'retry'; message: string };

const WAITING_BUT_DONE_NUDGE = [
  'Every step of this goal checks out: the outcome is logged, any requested proposal is submitted, and no member is still running.',
  'If the goal is finished, end with [GOAL_COMPLETE] now (that triggers the completion review; do not report finished work with [WAITING_MAIN_AGENT]).',
  'Only if you genuinely need a decision from the main agent, restate that one question and end with [WAITING_MAIN_AGENT].',
].join('\n');

/** Rejections per manager run before [GOAL_COMPLETE] is let through (with the gaps attached for the review). */
const GOAL_GATE_MAX_REJECTIONS = 2;

/**
 * Check a manager's [GOAL_COMPLETE] against team state instead of taking it on
 * its word. Repeats after the review already ran are swallowed quietly.
 */
export function decideTeamGoalComplete(teamId: string, rejectionsSoFar: number): GoalCompleteDecision {
  if (isTeamGoalCompleted(teamId)) return { action: 'already_done' };
  const gate = evaluateTeamGoalCompletionGate(teamId);
  if (gate.ok) return { action: 'accept', note: '' };
  if (gate.waitForMembers.length > 0) {
    return {
      action: 'wait',
      message: `[GOAL_COMPLETE] not accepted yet: ${gate.waitForMembers.join(', ')} still running for this goal. You will be woken with the result; decide then.`,
    };
  }
  if (rejectionsSoFar < GOAL_GATE_MAX_REJECTIONS) {
    return {
      action: 'retry',
      message: [
        '[GOAL_COMPLETE] was not accepted. The goal still has unfinished steps:',
        ...gate.missing.map((m) => `- ${m}`),
        'Do these now (dispatch the owning member if needed), then end with [GOAL_COMPLETE]. If one is genuinely impossible, say why and end with [NEEDS_INPUT].',
      ].join('\n'),
    };
  }
  return { action: 'accept', note: `\n\n[Completion gate] Accepted after ${rejectionsSoFar} rejection(s) with gaps still open:\n${gate.missing.map((m) => `- ${m}`).join('\n')}` };
}

function pushTeamManagerProcessEntry(
  tracker: TeamManagerTurnTracker,
  type: string,
  content: string,
  extra: Record<string, any> = {},
): void {
  const text = String(content || '').trim();
  if (!text) return;
  tracker.processEntries.push({
    ts: new Date().toLocaleTimeString(),
    type,
    content: text,
    ...extra,
  });
  if (tracker.processEntries.length > 12_000) {
    tracker.processEntries.splice(0, tracker.processEntries.length - 12_000);
  }
}

function captureTeamManagerStreamEvent(
  tracker: TeamManagerTurnTracker,
  event: string,
  data: any,
): void {
  appendBackgroundSseTrace([], tracker.liveTraceEntries, event, data, {
    seq: ++tracker.traceSeq,
    type: event,
    at: Date.now(),
    streamId: tracker.streamId,
    data: data && typeof data === 'object' ? data : { message: String(data ?? '') },
  });
  if (event === 'token') {
    const chunk = String(data?.text || '');
    if (chunk) tracker.replyText = `${tracker.replyText}${chunk}`;
    return;
  }
  if (event === 'thinking_delta') {
    const chunk = String(data?.thinking || data?.text || '');
    if (chunk) tracker.thinking = `${tracker.thinking}${chunk}`;
    return;
  }
  if (event === 'reasoning_summary_delta' || event === 'reasoning_summary') return;
  if (event === 'token_narration_boundary') {
    const thought = String(data?.text || data?.message || data?.narration || '').trim();
    if (thought) {
      tracker.visibleReasoningSummary = `${tracker.visibleReasoningSummary}\n${thought}`.trim().slice(-4_000);
      pushTeamManagerProcessEntry(tracker, 'preamble', thought, { source: 'agent_thought', visibility: 'user' });
    }
    return;
  }
  if (event === 'thinking' || event === 'agent_thought') {
    const thought = String(data?.thinking || data?.text || '').trim();
    if (!thought) return;
    tracker.thinking = tracker.thinking ? `${tracker.thinking}\n\n${thought}` : thought;
    const visibility = String(data?.visibility || data?.extra?.visibility || '').trim().toLowerCase();
    const source = String(data?.source || data?.extra?.source || '').trim().toLowerCase();
    const isVisible = visibility === 'user' || visibility === 'summary' || visibility === 'visible'
      || source === 'agent_thought' || source === 'agent_progress';
    if (isVisible) {
      tracker.visibleReasoningSummary = `${tracker.visibleReasoningSummary}\n${thought}`.trim().slice(-4_000);
      pushTeamManagerProcessEntry(tracker, 'think', thought, {
        source: data?.source || 'agent_thought',
        visibility: visibility || 'user',
        event: data?.event || event,
        ...(data?.actor ? { actor: data.actor } : {}),
      });
    }
    return;
  }
  if (event === 'info') {
    const info = String(data?.message || '').trim();
    if (!info) return;
    pushTeamManagerProcessEntry(tracker, 'info', info, data?.actor ? { actor: data.actor } : {});
    return;
  }
  if (event === 'progress_state') {
    const items = Array.isArray(data?.items) ? data.items : [];
    const activeIndex = Number(data?.activeIndex ?? -1);
    const activeItem = activeIndex >= 0 ? items[activeIndex] : null;
    const activeText = String(activeItem?.text || '').trim();
    if (activeText) pushTeamManagerProcessEntry(tracker, 'info', activeText);
    return;
  }
  if (event === 'tool_call') {
    tracker.stepCount += 1;
    const toolName = String(data?.action || data?.tool || data?.name || '?').trim() || '?';
    const argsPreview = safeManagerPreview(data?.args || data?.input || {}, 220);
    pushTeamManagerProcessEntry(
      tracker,
      'tool',
      `${toolName}${argsPreview ? ` ${argsPreview}` : ''}`,
      (data?.args && typeof data.args === 'object')
        ? { args: data.args, ...(data?.actor ? { actor: data.actor } : {}) }
        : (data?.actor ? { actor: data.actor } : {}),
    );
    return;
  }
  if (event === 'tool_result') {
    const toolName = String(data?.action || data?.tool || data?.name || '?').trim() || '?';
    const resultText = safeManagerPreview(data?.result ?? data?.output ?? data?.content ?? '', 500);
    pushTeamManagerProcessEntry(
      tracker,
      data?.error === true ? 'error' : 'result',
      `${toolName} => ${resultText || '(no output)'}`,
      data?.actor ? { actor: data.actor } : {},
    );
    return;
  }
  if (event === 'tool_progress') {
    const toolName = String(data?.action || data?.tool || data?.name || '?').trim() || '?';
    const progressMsg = String(data?.message || '').trim();
    if (!progressMsg) return;
    pushTeamManagerProcessEntry(tracker, 'info', `${toolName}: ${progressMsg}`, data?.actor ? { actor: data.actor } : {});
  }
}

function buildTeamManagerTurnMetadata(
  tracker: TeamManagerTurnTracker,
  finalText: string,
  extra: {
    targetType?: 'room' | 'team' | 'manager' | 'member' | 'user';
    targetId?: string;
    targetLabel?: string;
  } = {},
): {
  runId?: string;
  stepCount?: number;
  durationMs?: number;
  thinking?: string;
  processEntries?: TeamManagerProcessEntry[];
  liveTraceEntries?: Array<Record<string, any>>;
  commentaryContext?: string;
  visibleReasoningSummary?: string;
  targetType?: 'room' | 'team' | 'manager' | 'member' | 'user';
  targetId?: string;
  targetLabel?: string;
} {
  const reply = String(finalText || tracker.replyText || '').trim();
  const processEntries = Array.isArray(tracker.processEntries) ? [...tracker.processEntries] : [];
  if (reply && !processEntries.some((entry) => entry?.type === 'final' && String(entry?.content || '').trim() === reply)) {
    processEntries.push({
      ts: new Date().toLocaleTimeString(),
      type: 'final',
      content: reply,
    });
  }
  return {
    runId: tracker.streamId,
    stepCount: tracker.stepCount || undefined,
    durationMs: Math.max(0, Date.now() - tracker.startedAt),
    thinking: String(tracker.thinking || '').trim() || undefined,
    processEntries: processEntries.length > 0 ? processEntries : undefined,
    liveTraceEntries: tracker.liveTraceEntries.length > 0 ? [...tracker.liveTraceEntries].slice(-320) : undefined,
    commentaryContext: buildDurableCommentaryContext({
      processEntries,
      liveTraceEntries: tracker.liveTraceEntries,
      visibleReasoningSummary: tracker.visibleReasoningSummary,
    }) || undefined,
    visibleReasoningSummary: tracker.visibleReasoningSummary.trim() || undefined,
    targetType: extra.targetType,
    targetId: extra.targetId,
    targetLabel: extra.targetLabel,
  };
}

/**
 * Keep the manager's in-flight commentary and tool boundary durable while a
 * team turn is running. A gateway restart can then recover the same packet
 * instead of only seeing the manager's last completed room message.
 */
function persistTeamManagerRuntimeCheckpoint(
  runtimeId: string | undefined,
  tracker: TeamManagerTurnTracker,
  event: string,
  data?: any,
  force = false,
): void {
  if (!runtimeId) return;
  captureRoomRuntimeProse(runtimeId, tracker.streamId, event, data);
  const processEntries = tracker.processEntries.slice(-320);
  const liveTraceEntries = tracker.liveTraceEntries.slice(-320);
  updateLiveRuntimeCheckpoint(runtimeId, {
    event,
    ...(data?.action || data?.tool || data?.name ? { toolName: String(data.action || data.tool || data.name) } : {}),
    ...(data?.result ? { result: String(data.result).slice(0, 1_200) } : {}),
    processEntries,
    liveTraceEntries,
    commentaryContext: buildDurableCommentaryContext({
      processEntries,
      liveTraceEntries,
      visibleReasoningSummary: tracker.visibleReasoningSummary,
    }),
    visibleReasoningSummary: tracker.visibleReasoningSummary.slice(-4_000),
  }, { persist: force });
}

function broadcastTeamManagerStreamStart(
  broadcastFn: (data: object) => void,
  team: any,
  tracker: TeamManagerTurnTracker,
  turn: number,
  source: 'conversation' | 'review',
  autoContinue: boolean,
): void {
  broadcastFn({
    type: 'team_manager_stream_start',
    teamId: team.id,
    teamName: team.name,
    streamId: tracker.streamId,
    turn,
    source,
    autoContinue,
    startedAt: tracker.startedAt,
  });
}

function broadcastTeamManagerStreamEvent(
  broadcastFn: (data: object) => void,
  team: any,
  tracker: TeamManagerTurnTracker,
  turn: number,
  source: 'conversation' | 'review',
  autoContinue: boolean,
  eventType: string,
  data: any,
): void {
  broadcastFn({
    type: 'team_manager_stream_event',
    teamId: team.id,
    teamName: team.name,
    streamId: tracker.streamId,
    turn,
    source,
    autoContinue,
    eventType,
    data,
  });
}

function broadcastTeamManagerStreamDone(
  broadcastFn: (data: object) => void,
  team: any,
  tracker: TeamManagerTurnTracker,
  turn: number,
  source: 'conversation' | 'review',
  autoContinue: boolean,
  reason: string,
): void {
  broadcastFn({
    type: 'team_manager_stream_done',
    teamId: team.id,
    teamName: team.name,
    streamId: tracker.streamId,
    turn,
    source,
    autoContinue,
    reason,
    durationMs: Math.max(0, Date.now() - tracker.startedAt),
    completedAt: Date.now(),
  });
}

let _deps: CoordinatorDeps | null = null;

export function setCoordinatorDeps(deps: CoordinatorDeps): void {
  _deps = deps;
}

function getCoordSessionId(teamId: string): string {
  return `team_coord_${teamId}`;
}

/**
 * Tool categories preloaded (session scope) on every manager turn so a manager can fix
 * small defects itself without first calling request_tool_category. Kept small on
 * purpose: managers wake often, and every other category (browser, desktop, media...)
 * is still one request_tool_category call away.
 */
// agents_and_teams carries team_ops_wrapper, the manager's dispatch/room/goal tool.
// Before it was preloaded, every manager dispatch was refused as "not offered"
// until the manager spent a round on request_tool_category.
export const TEAM_MANAGER_PRELOADED_CATEGORIES: readonly string[] = ['workspace_write', 'agents_and_teams'];

export function prepareTeamManagerToolScope(sessionId: string): void {
  if (!sessionId) return;
  // Lazy require (same pattern as team-agent-executor's activateToolCategory call).
  // The session store is a module-level singleton. Under tsx (regression tests) a
  // static import here resolved to a different session module instance than the
  // caller's, so the activation landed in a store nobody read. Requiring at call
  // time always hits the CommonJS instance the gateway and tests share.
  const { activateToolCategory } = require('../session') as typeof import('../session');
  for (const category of TEAM_MANAGER_PRELOADED_CATEGORIES) {
    try {
      activateToolCategory(sessionId, category, { scope: 'session' });
    } catch (err: any) {
      console.warn(`[TeamCoordinator] Could not preload ${category} for ${sessionId}: ${err?.message || err}`);
    }
  }
}

const TEAM_MANAGER_DISPATCH_TOOLS = new Set(['dispatch_team_agent', 'request_team_member_turn']);
const TEAM_MANAGER_WRAPPER_DISPATCH_ACTIONS = new Set(['dispatch', 'dispatch_team_agent', 'request_member_turn', 'request_team_member_turn']);
const TEAM_MANAGER_RUN_ACTIONS = new Set(['run', 'start', 'submit', 'test', 'lint', 'format', 'typecheck']);
const TEAM_MANAGER_GIT_WRITE_ACTIONS = new Set(['commit', 'push', 'open_pr']);
const TEAM_MANAGER_LEGACY_HANDS_ON_TOOLS = new Set([
  'create_file', 'write_file', 'edit_file', 'replace_lines', 'find_replace', 'insert_after',
  'delete_lines', 'delete_file', 'mkdir', 'apply_patch', 'run_command',
]);

/**
 * True when a manager tool call counts as real team work for idle detection:
 * dispatching or asking a member, or the manager itself changing files / running
 * commands (the "fix it yourself" rung). Reads, status checks, memory and chat posts
 * do not count, so a manager that only talks still idle-stops.
 */
export function isTeamManagerActivityTool(toolName: string, args?: any): boolean {
  const name = String(toolName || '').trim();
  if (!name) return false;
  if (TEAM_MANAGER_DISPATCH_TOOLS.has(name)) return true;
  const action = String(args?.action || '').trim().toLowerCase();
  if (name === 'team_ops_wrapper') return TEAM_MANAGER_WRAPPER_DISPATCH_ACTIONS.has(action);
  if (name === 'workspace_edit') return action !== 'preview_patch' && args?.dry_run !== true && args?.check !== true;
  if (name === 'workspace_run') return TEAM_MANAGER_RUN_ACTIONS.has(action);
  if (name === 'workspace_git') return TEAM_MANAGER_GIT_WRITE_ACTIONS.has(action);
  return TEAM_MANAGER_LEGACY_HANDS_ON_TOOLS.has(name);
}

function prepareTeamManagerRuntime(team: any, sessionId: string): { modelOverride?: string; providerOverride?: string } {
  const manager = ensureManagedTeamManagerAgent(team);
  const managerAgent = getAgentById(manager.agentId) as any;
  const teamWorkspace = getTeamWorkspacePath(team.id);
  setRuntimeActorContext(sessionId, {
    kind: 'manager',
    surface: 'team_room',
    agentId: manager.agentId,
    displayName: managerAgent?.identity?.displayName || managerAgent?.name || `${team.name} Manager`,
    teamId: team.id,
    teamName: team.name,
    identityRoot: manager.identityPath,
    memoryRoot: manager.identityPath,
    executionRoot: resolveManagerExecutionRoot(team.id) || teamWorkspace,
    allowedWorkPaths: (() => {
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { resolveTeamAgentAllowedWorkPaths } = require('./team-dispatch-runtime');
        return [getConfig().getWorkspacePath(), ...resolveTeamAgentAllowedWorkPaths(team, teamWorkspace)];
      } catch { return [getConfig().getWorkspacePath(), teamWorkspace]; }
    })(),
  });
  const rawModel = String(managerAgent?.model || team.manager?.model || '').trim();
  const parsed = rawModel ? parseProviderModelRef(rawModel) : null;
  return parsed
    ? { providerOverride: parsed.providerId, modelOverride: parsed.model }
    : (rawModel ? { modelOverride: rawModel } : {});
}

function buildTeamCallerContext(teamId: string): string {
  const team = getManagedTeam(teamId);
  if (!team) return '';

  const agentList = team.subagentIds
    .map(id => {
      const a = getAgentById(id) as any;
      const pauseState = team.agentPauseStates?.[id];
      const pauseTag = pauseState?.paused ? ' [PAUSED]' : '';
      if (!a) return `  - ${id}${pauseTag}`;

      const lines = [
        `  - ${a.name} (id: ${id})${pauseTag}: ${a.description || 'no description'}`,
        `    Base preset: ${a.roleType || 'not recorded'}`,
        `    Team role: ${a.teamRole || a.name || 'not recorded'}`,
        `    Team assignment: ${a.teamAssignment || a.description || 'not recorded'}`,
        `    Personality: ${a.identity?.personality?.archetype || 'not recorded'}`,
      ];
      return lines.join('\n');
    })
    .join('\n');

  const teamRoomSummary = buildTeamRoomSummary(team, {
    limitMessages: 20,
    includePlan: true,
    includeArtifacts: true,
  }) || '  (no recent room state)';

  const pendingManagerMessages = drainManagerMessages(teamId);
  const managerInbox = pendingManagerMessages.length > 0
    ? pendingManagerMessages.map((m, i) => `  ${i + 1}. ${m}`).join('\n')
    : '';

  const teamContext = buildTeamContextRuntimeBlock(team);

  // Build purpose/task context
  const purposeStr = (team as any).purpose || team.mission || team.teamContext || (team as any).description || 'Not specified';
  const goalLines: string[] = [];
  goalLines.push(`Purpose: ${purposeStr}`);
  if ((team as any).currentTask) goalLines.push(`Current task (this run): ${(team as any).currentTask}`);
  if (team.currentFocus) goalLines.push(`Current focus: ${team.currentFocus}`);
  if (team.teamMode) goalLines.push(`Team mode: ${team.teamMode}`);
  if (team.completedWork?.length) {
    goalLines.push(`Recent completed work:`);
    for (const w of team.completedWork.slice(-5)) {
      goalLines.push(`  - ${w}`);
    }
  }
  const goalContext = goalLines.join('\n');


  // Main agent thread context (last 5 messages)
  const threadMsgs = getMainAgentThread(teamId, 5);
  const threadContext = threadMsgs.length > 0
    ? `\n[MAIN AGENT CONVERSATION THREAD — last ${threadMsgs.length} messages]\n` +
      threadMsgs.map(m => `  [${m.from === 'coordinator' ? 'You' : 'Main Agent'}] (${m.type}): ${m.content.slice(0, 400)}`).join('\n')
    : '';

  const teamWsPath = getTeamWorkspacePath(team.id);
  const manager = ensureManagedTeamManagerAgent(team);
  const managerPrompt = stripLegacyGeneratedAgentPromptLines(String(readAgentPromptFile(manager.identityPath, { migrateLegacy: true })?.content || '')).trim();

  return [
    `=== MANAGER MODE ===`,
    `You are the distinct manager agent for the team: "${team.name}" (ID: ${team.id}). You are not Prom or the main user chat.`,
    managerPrompt ? `\n[MANAGER AGENT IDENTITY]\n${managerPrompt}` : '',
    `Team workspace: ${teamWsPath}`,
    ``,
    `Team Purpose:`,
    goalContext,
    ``,
    `Team members (use these agent ids):`,
    agentList,
    ``,
    `Recent team room state:`,
    teamRoomSummary,
    managerInbox ? `\n[SUBAGENT MESSAGES WAITING FOR MANAGER]\n${managerInbox}` : '',
    teamContext ? `\nAdditional team context:\n${teamContext}` : '',
    threadContext,
    ``,
    // Static manager rules (tools, run state, workflow, validation, fix ladder,
    // terminal markers, routing, main-agent bridge, proposals) live in the role
    // instruction registry so they are linted against the manager tool surface.
    buildTeamManagerRules(team.id),
  ].filter(Boolean).join('\n');
}

// Safety cap: absolute max turns to prevent runaway (high enough to not interfere normally)
const SAFETY_MAX_TURNS = 25;
// Idle detection: if coordinator goes this many turns without engaging members or dispatching any agent, stop
const IDLE_TURNS_THRESHOLD = 3;

/**
 * Run a coordinator turn in response to a user message in the team chat.
 * Called when someone types in the team chat UI or when the Start button is pressed.
 *
 * When autoContinue=true (Start button), the coordinator automatically gets
 * follow-up turns until it signals [GOAL_COMPLETE], [NEEDS_INPUT], [WAITING_MAIN_AGENT],
 * or idles (no dispatches for IDLE_TURNS_THRESHOLD turns).
 */
export async function runCoordinatorConversation(
  teamId: string,
  userMessage: string,
  broadcastFn?: (data: object) => void,
  autoContinue: boolean = false,
  options: CoordinatorConversationOptions = {},
): Promise<void> {
  if (!_deps) {
    console.warn('[TeamCoordinator] deps not wired — coordinator conversation skipped.');
    return;
  }
  const team = getManagedTeam(teamId);
  if (!team) return;

  const sessionId = getCoordSessionId(teamId);
  // Lazy escalation redelivery: each coordinator turn start re-queues stale open escalations for this team.
  sweepTeamEscalations(teamId).catch((err: any) => console.warn(`[TeamCoordinator] escalation sweep failed for ${teamId}: ${err?.message || err}`));
  const bfn = broadcastFn || _deps.broadcastTeamEvent;
  const workspacePath = getConfig().getWorkspacePath();
  let currentMessage = userMessage;
  const maxTurns = autoContinue ? SAFETY_MAX_TURNS : 1;
  const runStartedAt = Date.now();
  let consecutiveIdleTurns = 0; // turns without any member-room or dispatch activity
  let goalGateRejections = 0;
  let waitingDoneNudged = false;
  const abortSignal = { aborted: false };
  const runtimeId = registerLiveRuntime({
    kind: 'team_manager',
    label: `Team manager - ${team.name}`,
    sessionId,
    teamId,
    agentId: team.managerAgentId,
    source: 'system',
    detail: String(userMessage || '').slice(0, 160),
    abortSignal,
    recoveryData: teamManagerRuntimeRecoveryData(userMessage),
  });

  try {
	  for (let turn = 0; turn < maxTurns; turn++) {
	    if (abortSignal.aborted) break;
    // Check if team was paused (user clicked Stop)
    const freshTeam = getManagedTeam(teamId);
    if (Number((freshTeam as any)?.manager?.runAbortRequestedAt || 0) >= runStartedAt) {
      abortSignal.aborted = true;
      break;
    }
    if (!freshTeam || freshTeam.manager?.paused === true) {
      console.log(`[TeamCoordinator] Team "${teamId}" paused — stopping continuation.`);
      break;
    }

    // Rebuild caller context each turn (picks up latest team chat, goal state, thread)
    const callerContext = buildTeamCallerContext(teamId);
    try { setWorkspace(sessionId, resolveManagerExecutionRoot(teamId)); } catch { /* non-fatal */ }

    // Preload the manager's hands-on tool categories (workspace_write) in the coordinator session every turn
    // (category activation is per-session but must be re-applied after restarts)
    prepareTeamManagerToolScope(sessionId);

	    let responseText = '';
	    let hadTeamActivity = false;
	    let hadToolCalls = false;
	    const streamTracker = createTeamManagerTurnTracker(teamId, turn + 1);
	    let streamClosed = false;
	    const closeStream = (reason: string) => {
	      if (streamClosed) return;
	      streamClosed = true;
	      broadcastTeamManagerStreamDone(bfn, team, streamTracker, turn + 1, 'conversation', autoContinue, reason);
	    };
	    broadcastTeamManagerStreamStart(bfn, team, streamTracker, turn + 1, 'conversation', autoContinue);
	    try {
      // Track dispatch calls and forward coordinator activity to the originating chat
      // session's process log via WS so the main chat doesn't appear to hang silently.
      const originatingSession = (freshTeam as any)?.originatingSessionId || '';
	      const trackingSse = (event: string, data: any) => {
	        captureTeamManagerStreamEvent(streamTracker, event, data);
	        persistTeamManagerRuntimeCheckpoint(runtimeId, streamTracker, event, data);
	        broadcastTeamManagerStreamEvent(bfn, team, streamTracker, turn + 1, 'conversation', autoContinue, event, data);
	        if (event === 'tool_call') {
	          const toolName = String(data?.action || data?.tool || data?.name || '');
          hadToolCalls = true;
          if (isTeamManagerActivityTool(toolName, data?.args)) {
            hadTeamActivity = true;
          }
          // Forward to the originating chat only for foreground team-manager work.
          if (!options.suppressOriginatingSessionProgress && toolName) {
            const argsPreview = data.args ? ' ' + JSON.stringify(data.args).slice(0, 100) : '';
            bfn({ type: 'coordinator_progress', sessionId: originatingSession, teamId, message: `${toolName}${argsPreview}` });
          }
        } else if (!options.suppressOriginatingSessionProgress && event === 'tool_result' && data?.action) {
          const ok = !data.error;
          const preview = String(data.result || '').slice(0, 120);
          bfn({ type: 'coordinator_progress', sessionId: originatingSession, teamId, message: `${data.action} ${ok ? '✓' : '✗'}${preview ? ' — ' + preview : ''}` });
        } else if (!options.suppressOriginatingSessionProgress && event === 'info' && data?.message) {
          bfn({ type: 'coordinator_progress', sessionId: originatingSession, teamId, message: String(data.message).slice(0, 150) });
        }
      };

	      const managerRouting = prepareTeamManagerRuntime(freshTeam, sessionId);
	      const result = await withTeamManagerWorkspaceScope(teamId, () => _deps!.handleChat(
	        currentMessage,
	        sessionId,
	        trackingSse,
	        undefined,
	        abortSignal,
        callerContext,
        managerRouting.modelOverride,
        'team_manager',
        options.toolFilter || TEAM_MANAGER_TOOL_FILTER,
	        turn === 0 && Array.isArray(options.attachments) && options.attachments.length > 0 ? options.attachments : undefined,
	        undefined,
	        managerRouting.providerOverride,
	        undefined,
	        { toolCategoryDetectionText: options.toolCategoryDetectionText },
	      ));

	      responseText = String(result.text || '').trim();
	      const resultThinking = String(result.thinking || '').trim();
	      if (resultThinking) {
	        streamTracker.thinking = streamTracker.thinking
	          ? `${streamTracker.thinking}\n\n${resultThinking}`
	          : resultThinking;
	      }
      const teamAfterManagerTurn = getManagedTeam(teamId);
      if (!teamAfterManagerTurn || teamAfterManagerTurn.manager?.paused === true) {
        console.log(`[TeamCoordinator] Team "${teamId}" paused during manager turn — suppressing manager continuation.`);
        closeStream('paused');
        break;
      }
	      if (responseText) {
	        captureTeamManagerStreamEvent(streamTracker, 'final', { text: responseText });
	        persistTeamManagerRuntimeCheckpoint(runtimeId, streamTracker, 'final', { text: responseText }, true);
	        broadcastTeamManagerStreamEvent(bfn, team, streamTracker, turn + 1, 'conversation', autoContinue, 'final', { text: responseText });
	      }
	      broadcastTeamManagerStreamEvent(bfn, team, streamTracker, turn + 1, 'conversation', autoContinue, 'done', {
	        reply: responseText,
	        thinking: resultThinking,
	      });
	      if (abortSignal.aborted) {
	        closeStream('aborted');
	        break;
	      }
	      if (responseText) {
	        const chatMsg = appendTeamChat(teamId, {
	          from: 'manager',
	          fromName: 'Manager',
	          content: responseText,
	          threadId: String(options.threadId || '').trim() || undefined,
	          metadata: buildTeamManagerTurnMetadata(streamTracker, responseText, {
              targetType: options.replyTargetType,
              targetId: options.replyTargetId,
              targetLabel: options.replyTargetLabel,
            }),
	        });
	        broadcastTeamChatMessage(bfn, teamId, team.name, chatMsg);
	      }
	      closeStream('turn_complete');
	    } catch (err: any) {
	      if (abortSignal.aborted) {
	        closeStream('aborted');
	        break;
	      }
	      console.error('[TeamCoordinator] conversation error:', err.message);
	      pushTeamManagerProcessEntry(streamTracker, 'error', String(err.message || err));
	      persistTeamManagerRuntimeCheckpoint(runtimeId, streamTracker, 'error', { result: String(err.message || err) }, true);
	      const chatMsg = appendTeamChat(teamId, {
	        from: 'manager',
	        fromName: 'Manager',
	        content: `Error processing your request: ${err.message}`,
	        threadId: String(options.threadId || '').trim() || undefined,
	        metadata: buildTeamManagerTurnMetadata(streamTracker, `Error processing your request: ${err.message}`, {
            targetType: options.replyTargetType,
            targetId: options.replyTargetId,
            targetLabel: options.replyTargetLabel,
          }),
	      });
	      broadcastTeamChatMessage(bfn, teamId, team.name, chatMsg);
	      closeStream('error');
	      break; // don't continue on error
	    }

    // ── Continuation logic (only when autoContinue=true) ──────────────────
    if (!autoContinue) break;
    if (abortSignal.aborted) break;

    // Check for explicit stop signals from the coordinator
    const terminalMarker = getTeamManagerTerminalMarker(responseText);
    if (terminalMarker === 'goal_complete') {
      const decision = decideTeamGoalComplete(teamId, goalGateRejections);
      if (decision.action === 'already_done') {
        console.log(`[TeamCoordinator] Goal already reviewed for team ${teamId}; repeat [GOAL_COMPLETE] ignored.`);
        bfn({ type: 'team_coordinator_done', teamId, teamName: team.name, reason: 'already_complete', turns: turn + 1 });
        break;
      }
      if (decision.action === 'wait') {
        const chatMsg = appendTeamChat(teamId, { from: 'manager', fromName: 'System', content: decision.message });
        broadcastTeamChatMessage(bfn, teamId, team.name, chatMsg);
        bfn({ type: 'team_coordinator_done', teamId, teamName: team.name, reason: 'waiting_members', turns: turn + 1 });
        break;
      }
      if (decision.action === 'retry' && turn < maxTurns - 1) {
        goalGateRejections++;
        console.log(`[TeamCoordinator] [GOAL_COMPLETE] rejected by completion gate (${goalGateRejections}) for team ${teamId}.`);
        const chatMsg = appendTeamChat(teamId, { from: 'manager', fromName: 'System', content: decision.message });
        broadcastTeamChatMessage(bfn, teamId, team.name, chatMsg);
        currentMessage = decision.message;
        continue;
      }
      console.log(`[TeamCoordinator] Goal complete signal — stopping. (${turn + 1} turn(s))`);
      const doneEvent = {
        teamId,
        reason: 'goal_complete',
        turns: turn + 1,
        managerMessage: responseText + (decision.action === 'accept' ? decision.note : ''),
      } as const;
      bfn({ type: 'team_coordinator_done', teamId, teamName: team.name, reason: 'goal_complete', turns: turn + 1 });
      notifyMainAgent(workspacePath, teamId, 'team_task_complete', {
        reason: 'goal_complete',
        managerMessage: responseText,
        turns: turn + 1,
        marker: 'GOAL_COMPLETE',
      }, team.name, team.originatingSessionId);
      try {
        await _deps.onCoordinatorDone?.(doneEvent);
      } catch (err: any) {
        console.warn(`[TeamCoordinator] onCoordinatorDone handler failed: ${err?.message || err}`);
      }
      break;
    }
    if (terminalMarker === 'needs_input') {
      console.log(`[TeamCoordinator] Needs input signal — pausing. (${turn + 1} turn(s))`);
      bfn({ type: 'team_coordinator_done', teamId, teamName: team.name, reason: 'needs_input', turns: turn + 1 });
      try {
        await _deps.onCoordinatorDone?.({ teamId, reason: 'needs_input', turns: turn + 1, managerMessage: responseText });
      } catch (err: any) {
        console.warn(`[TeamCoordinator] onCoordinatorDone (needs_input) handler failed: ${err?.message || err}`);
      }
      break;
    }
    if (terminalMarker === 'waiting_main_agent') {
      if (!waitingDoneNudged && turn < maxTurns - 1 && isTeamGoalReadyToClose(teamId)) {
        waitingDoneNudged = true;
        console.log(`[TeamCoordinator] Goal steps done but manager parked on [WAITING_MAIN_AGENT]; nudging to close (team ${teamId}).`);
        currentMessage = WAITING_BUT_DONE_NUDGE;
        continue;
      }
      console.log(`[TeamCoordinator] Waiting for main agent reply — suspending. (${turn + 1} turn(s))`);
      bfn({ type: 'team_coordinator_done', teamId, teamName: team.name, reason: 'waiting_main_agent', turns: turn + 1 });
      break;
    }

    // If this is the last allowed turn (safety cap), stop
    if (turn >= maxTurns - 1) {
      console.log(`[TeamCoordinator] Safety cap reached (${maxTurns} turns).`);
      const chatMsg = appendTeamChat(teamId, {
        from: 'manager',
        fromName: 'System',
        content: `Coordinator paused after ${maxTurns} turns (safety limit). Click Start to continue.`,
      });
      broadcastTeamChatMessage(bfn, teamId, team.name, chatMsg);
      bfn({ type: 'team_coordinator_done', teamId, teamName: team.name, reason: 'safety_cap', turns: maxTurns });
      break;
    }

    // Idle detection: if coordinator hasn't engaged members or dispatched any agent, count it
    if (hadTeamActivity || hadToolCalls) {
      consecutiveIdleTurns = 0;
    } else {
      consecutiveIdleTurns++;
    }

    // If coordinator gave a very short response with no substance and no team activity, assume done
    if (!hadTeamActivity && !hadToolCalls) {
      console.log(`[TeamCoordinator] Turn ${turn + 1} had no tool calls or team activity — stopping (no_action).`);
      bfn({ type: 'team_coordinator_done', teamId, teamName: team.name, reason: 'no_action', turns: turn + 1 });
      break;
    }

    // If N turns without any team activity, the coordinator is probably done
    if (consecutiveIdleTurns >= IDLE_TURNS_THRESHOLD) {
      console.log(`[TeamCoordinator] ${IDLE_TURNS_THRESHOLD} turns without team activity — idle stop. (${turn + 1} turn(s))`);
      bfn({ type: 'team_coordinator_done', teamId, teamName: team.name, reason: 'idle', turns: turn + 1 });
      break;
    }

    // ── Fire continuation turn ────────────────────────────────────────────
    console.log(`[TeamCoordinator] Continuation turn ${turn + 2}/${maxTurns} for team "${teamId}"`);

    currentMessage = buildTeamManagerContinuation(turn + 2);
  }
  } finally {
    finishLiveRuntime(runtimeId);
  }
}

export async function runCoordinatorConversationDetailed(
  teamId: string,
  userMessage: string,
  broadcastFn?: (data: object) => void,
  autoContinue: boolean = false,
  options: CoordinatorConversationOptions = {},
): Promise<CoordinatorConversationResult> {
  const nullSse = (_e: string, _d: any) => {};
  const emitSSE = options.sendSSE || nullSse;
  const abortSignal = options.abortSignal || { aborted: false };

  if (!_deps) {
    console.warn('[TeamCoordinator] deps not wired - coordinator conversation skipped.');
    return { teamId, reason: 'deps_not_ready', turns: 0, managerMessage: '' };
  }
  const team = getManagedTeam(teamId);
  if (!team) return { teamId, reason: 'team_not_found', turns: 0, managerMessage: '' };

  const sessionId = String(options.sessionIdOverride || getCoordSessionId(teamId)).trim();
  const bfn = broadcastFn || _deps.broadcastTeamEvent;
  const workspacePath = getConfig().getWorkspacePath();
  let currentMessage = userMessage;
  const maxTurns = autoContinue ? SAFETY_MAX_TURNS : 1;
  let consecutiveIdleTurns = 0;
  let goalGateRejections = 0;
  let waitingDoneNudged = false;
  let turnsCompleted = 0;
  let finalReason = autoContinue ? 'natural_stop' : 'single_turn';
  let lastManagerMessage = '';
  const runStartedAt = Date.now();
  const runtimeId = registerLiveRuntime({
    kind: 'team_manager',
    label: `Team manager - ${team.name}`,
    sessionId,
    teamId,
    agentId: team.managerAgentId,
    source: 'system',
    detail: String(userMessage || '').slice(0, 160),
    abortSignal,
    recoveryData: teamManagerRuntimeRecoveryData(userMessage),
  });

  try {
    for (let turn = 0; turn < maxTurns; turn++) {
      if (abortSignal.aborted) {
        finalReason = 'aborted';
        break;
      }

      const freshTeam = getManagedTeam(teamId);
      if (Number((freshTeam as any)?.manager?.runAbortRequestedAt || 0) >= runStartedAt) {
        abortSignal.aborted = true;
        finalReason = 'aborted';
        break;
      }
      if (!freshTeam || freshTeam.manager?.paused === true) {
        console.log(`[TeamCoordinator] Team "${teamId}" paused - stopping continuation.`);
        finalReason = 'paused';
        break;
      }

      const callerContext = buildTeamCallerContext(teamId);
      try { setWorkspace(sessionId, resolveManagerExecutionRoot(teamId)); } catch { /* non-fatal */ }

      prepareTeamManagerToolScope(sessionId);

	      let responseText = '';
	      let hadTeamActivity = false;
	      let hadToolCalls = false;

	      const streamTracker = createTeamManagerTurnTracker(teamId, turn + 1);
	      try {
	        const originatingSession = (freshTeam as any)?.originatingSessionId || '';
	        const trackingSse = (event: string, data: any) => {
	          emitSSE(event, data);
	          captureTeamManagerStreamEvent(streamTracker, event, data);
	          persistTeamManagerRuntimeCheckpoint(runtimeId, streamTracker, event, data);
	          if (event === 'tool_call') {
	            const toolName = String(data?.action || data?.tool || data?.name || '');
            hadToolCalls = true;
            if (isTeamManagerActivityTool(toolName, data?.args)) {
              hadTeamActivity = true;
            }
            if (!options.suppressOriginatingSessionProgress && toolName) {
              const argsPreview = data.args ? ' ' + JSON.stringify(data.args).slice(0, 100) : '';
              bfn({ type: 'coordinator_progress', sessionId: originatingSession, teamId, message: `${toolName}${argsPreview}` });
            }
          } else if (!options.suppressOriginatingSessionProgress && event === 'tool_result' && data?.action) {
            const ok = !data.error;
            const preview = String(data.result || '').slice(0, 120);
            bfn({ type: 'coordinator_progress', sessionId: originatingSession, teamId, message: `${data.action} ${ok ? '[ok]' : '[x]'}${preview ? ' - ' + preview : ''}` });
          } else if (!options.suppressOriginatingSessionProgress && event === 'info' && data?.message) {
            bfn({ type: 'coordinator_progress', sessionId: originatingSession, teamId, message: String(data.message).slice(0, 150) });
          }
        };

        const managerRouting = prepareTeamManagerRuntime(freshTeam, sessionId);
        const result = await withTeamManagerWorkspaceScope(teamId, () => _deps!.handleChat(
          currentMessage,
          sessionId,
          trackingSse,
          undefined,
          abortSignal,
          callerContext,
          managerRouting.modelOverride,
          'team_manager',
          options.toolFilter || TEAM_MANAGER_TOOL_FILTER,
          turn === 0 && Array.isArray(options.attachments) && options.attachments.length > 0 ? options.attachments : undefined,
	          undefined,
	          managerRouting.providerOverride,
	          undefined,
          { toolCategoryDetectionText: options.toolCategoryDetectionText },
	        ));

	        responseText = String(result.text || '').trim();
	        const resultThinking = String(result.thinking || '').trim();
	        if (resultThinking) {
	          streamTracker.thinking = streamTracker.thinking
	            ? `${streamTracker.thinking}\n\n${resultThinking}`
	            : resultThinking;
	        }
        const teamAfterManagerTurn = getManagedTeam(teamId);
        if (!teamAfterManagerTurn || teamAfterManagerTurn.manager?.paused === true) {
          console.log(`[TeamCoordinator] Team "${teamId}" paused during manager turn - suppressing manager continuation.`);
          finalReason = 'paused';
          break;
        }
	        if (responseText) {
	          captureTeamManagerStreamEvent(streamTracker, 'final', { text: responseText });
	          persistTeamManagerRuntimeCheckpoint(runtimeId, streamTracker, 'final', { text: responseText }, true);
	        }
	        turnsCompleted = turn + 1;
	        if (abortSignal.aborted) {
	          finalReason = 'aborted';
	          const interruptedText = String(responseText || '').trim();
	          if (interruptedText) {
	            lastManagerMessage = `[Interrupted by user]\n\n${interruptedText}\n\nThe coordinator state and process log were preserved for continuation.`;
	            const chatMsg = appendTeamChat(teamId, {
	              from: 'manager',
	              fromName: 'Manager',
	              content: lastManagerMessage,
	              threadId: String(options.threadId || '').trim() || undefined,
	              metadata: buildTeamManagerTurnMetadata(streamTracker, lastManagerMessage, {
	                targetType: options.replyTargetType,
	                targetId: options.replyTargetId,
	                targetLabel: options.replyTargetLabel,
	              }),
	            });
	            broadcastTeamChatMessage(bfn, teamId, team.name, chatMsg);
	          }
	          break;
	        }
	        if (responseText) {
	          lastManagerMessage = responseText;
	          const chatMsg = appendTeamChat(teamId, {
	            from: 'manager',
	            fromName: 'Manager',
	            content: responseText,
	            threadId: String(options.threadId || '').trim() || undefined,
	            metadata: buildTeamManagerTurnMetadata(streamTracker, responseText, {
                targetType: options.replyTargetType,
                targetId: options.replyTargetId,
                targetLabel: options.replyTargetLabel,
              }),
	          });
	          broadcastTeamChatMessage(bfn, teamId, team.name, chatMsg);
	        }
	      } catch (err: any) {
        if (abortSignal.aborted) {
          finalReason = 'aborted';
          break;
        }
	        console.error('[TeamCoordinator] conversation error:', err.message);
	        finalReason = 'error';
	        lastManagerMessage = `Error processing your request: ${err.message}`;
	        pushTeamManagerProcessEntry(streamTracker, 'error', String(err.message || err));
	        persistTeamManagerRuntimeCheckpoint(runtimeId, streamTracker, 'error', { result: String(err.message || err) }, true);
        const chatMsg = appendTeamChat(teamId, {
	          from: 'manager',
	          fromName: 'Manager',
	          content: lastManagerMessage,
	          threadId: String(options.threadId || '').trim() || undefined,
	          metadata: buildTeamManagerTurnMetadata(streamTracker, lastManagerMessage, {
              targetType: options.replyTargetType,
              targetId: options.replyTargetId,
              targetLabel: options.replyTargetLabel,
            }),
	        });
	        broadcastTeamChatMessage(bfn, teamId, team.name, chatMsg);
	        break;
      }

      if (!autoContinue) {
        finalReason = 'single_turn';
        break;
      }
      if (abortSignal.aborted) {
        finalReason = 'aborted';
        break;
      }

      const terminalMarker = getTeamManagerTerminalMarker(responseText);
      if (terminalMarker === 'goal_complete') {
        const decision = decideTeamGoalComplete(teamId, goalGateRejections);
        if (decision.action === 'already_done') {
          console.log(`[TeamCoordinator] Goal already reviewed for team ${teamId}; repeat [GOAL_COMPLETE] ignored.`);
          finalReason = 'already_complete';
          bfn({ type: 'team_coordinator_done', teamId, teamName: team.name, reason: 'already_complete', turns: turn + 1 });
          break;
        }
        if (decision.action === 'wait') {
          finalReason = 'waiting_members';
          const chatMsg = appendTeamChat(teamId, { from: 'manager', fromName: 'System', content: decision.message });
          broadcastTeamChatMessage(bfn, teamId, team.name, chatMsg);
          bfn({ type: 'team_coordinator_done', teamId, teamName: team.name, reason: 'waiting_members', turns: turn + 1 });
          break;
        }
        if (decision.action === 'retry' && turn < maxTurns - 1) {
          goalGateRejections++;
          console.log(`[TeamCoordinator] [GOAL_COMPLETE] rejected by completion gate (${goalGateRejections}) for team ${teamId}.`);
          const chatMsg = appendTeamChat(teamId, { from: 'manager', fromName: 'System', content: decision.message });
          broadcastTeamChatMessage(bfn, teamId, team.name, chatMsg);
          currentMessage = decision.message;
          continue;
        }
        console.log(`[TeamCoordinator] Goal complete signal - stopping. (${turn + 1} turn(s))`);
        finalReason = 'goal_complete';
        const doneEvent = {
          teamId,
          reason: 'goal_complete',
          turns: turn + 1,
          managerMessage: responseText + (decision.action === 'accept' ? decision.note : ''),
        } as const;
        bfn({ type: 'team_coordinator_done', teamId, teamName: team.name, reason: 'goal_complete', turns: turn + 1 });
        notifyMainAgent(workspacePath, teamId, 'team_task_complete', {
          reason: 'goal_complete',
          managerMessage: responseText,
          turns: turn + 1,
          marker: 'GOAL_COMPLETE',
        }, team.name, team.originatingSessionId);
        try {
          await _deps.onCoordinatorDone?.(doneEvent);
        } catch (err: any) {
          console.warn(`[TeamCoordinator] onCoordinatorDone handler failed: ${err?.message || err}`);
        }
        break;
      }
      if (terminalMarker === 'needs_input') {
        console.log(`[TeamCoordinator] Needs input signal - pausing. (${turn + 1} turn(s))`);
        finalReason = 'needs_input';
        bfn({ type: 'team_coordinator_done', teamId, teamName: team.name, reason: 'needs_input', turns: turn + 1 });
        try {
          await _deps.onCoordinatorDone?.({ teamId, reason: 'needs_input', turns: turn + 1, managerMessage: responseText });
        } catch (err: any) {
          console.warn(`[TeamCoordinator] onCoordinatorDone (needs_input) handler failed: ${err?.message || err}`);
        }
        break;
      }
      if (terminalMarker === 'waiting_main_agent') {
        if (!waitingDoneNudged && turn < maxTurns - 1 && isTeamGoalReadyToClose(teamId)) {
          waitingDoneNudged = true;
          console.log(`[TeamCoordinator] Goal steps done but manager parked on [WAITING_MAIN_AGENT]; nudging to close (team ${teamId}).`);
          currentMessage = WAITING_BUT_DONE_NUDGE;
          continue;
        }
        console.log(`[TeamCoordinator] Waiting for main agent reply - suspending. (${turn + 1} turn(s))`);
        finalReason = 'waiting_main_agent';
        bfn({ type: 'team_coordinator_done', teamId, teamName: team.name, reason: 'waiting_main_agent', turns: turn + 1 });
        break;
      }

      if (turn >= maxTurns - 1) {
        console.log(`[TeamCoordinator] Safety cap reached (${maxTurns} turns).`);
        finalReason = 'safety_cap';
        const chatMsg = appendTeamChat(teamId, {
          from: 'manager',
          fromName: 'System',
          content: `Coordinator paused after ${maxTurns} turns (safety limit). Click Start to continue.`,
        });
        if (chatMsg?.content) lastManagerMessage = chatMsg.content;
        broadcastTeamChatMessage(bfn, teamId, team.name, chatMsg);
        bfn({ type: 'team_coordinator_done', teamId, teamName: team.name, reason: 'safety_cap', turns: maxTurns });
        break;
      }

      if (hadTeamActivity || hadToolCalls) {
        consecutiveIdleTurns = 0;
      } else {
        consecutiveIdleTurns++;
      }
      // Structural stop: a continuation turn with no tool calls and no team activity made no progress.
      if (!hadTeamActivity && !hadToolCalls) {
        console.log(`[TeamCoordinator] Turn ${turn + 1} had no tool calls or team activity - stopping (no_action).`);
        finalReason = 'no_action';
        bfn({ type: 'team_coordinator_done', teamId, teamName: team.name, reason: 'no_action', turns: turn + 1 });
        break;
      }



      if (consecutiveIdleTurns >= IDLE_TURNS_THRESHOLD) {
        console.log(`[TeamCoordinator] ${IDLE_TURNS_THRESHOLD} turns without team activity - idle stop. (${turn + 1} turn(s))`);
        finalReason = 'idle';
        bfn({ type: 'team_coordinator_done', teamId, teamName: team.name, reason: 'idle', turns: turn + 1 });
        break;
      }

      console.log(`[TeamCoordinator] Continuation turn ${turn + 2}/${maxTurns} for team "${teamId}"`);
      currentMessage = buildTeamManagerContinuation(turn + 2);
    }

    return {
      teamId,
      reason: finalReason,
      turns: turnsCompleted,
      managerMessage: lastManagerMessage,
    };
  } finally {
    finishLiveRuntime(runtimeId);
  }
}

/**
 * Run a coordinator review after a subagent completes a scheduled run.
 * Called from the scheduler post-run hook.
 */
export async function runCoordinatorReview(
  teamId: string,
  broadcastFn?: (data: object) => void,
): Promise<void> {
  if (!_deps) {
    console.warn('[TeamCoordinator] deps not wired — coordinator review skipped.');
    return;
  }
  const team = getManagedTeam(teamId);
  if (!team || team.manager?.paused === true) return;

  const sessionId = getCoordSessionId(teamId);
  const callerContext = buildTeamCallerContext(teamId);
  const bfn = broadcastFn || _deps.broadcastTeamEvent;
  const runtimeId = registerLiveRuntime({
    kind: 'team_manager',
    label: `Team manager review - ${team.name}`,
    sessionId,
    teamId,
    agentId: team.managerAgentId,
    source: 'system',
    detail: 'Scheduled team-state review',
  });
  try { setWorkspace(sessionId, resolveManagerExecutionRoot(teamId)); } catch { /* non-fatal */ }

  // Preload the manager's hands-on tool categories (workspace_write) in the coordinator session
  prepareTeamManagerToolScope(sessionId);

  const reviewPrompt = TEAM_MANAGER_REVIEW_PROMPT;

  const streamTracker = createTeamManagerTurnTracker(teamId, 1);
  let streamClosed = false;
  const closeStream = (reason: string) => {
    if (streamClosed) return;
    streamClosed = true;
    broadcastTeamManagerStreamDone(bfn, team, streamTracker, 1, 'review', false, reason);
  };

  try {
    broadcastTeamManagerStreamStart(bfn, team, streamTracker, 1, 'review', false);
    const trackingSse = (event: string, data: any) => {
      captureTeamManagerStreamEvent(streamTracker, event, data);
      persistTeamManagerRuntimeCheckpoint(runtimeId, streamTracker, event, data);
      broadcastTeamManagerStreamEvent(bfn, team, streamTracker, 1, 'review', false, event, data);
    };
    const managerRouting = prepareTeamManagerRuntime(team, sessionId);
    const result = await withTeamManagerWorkspaceScope(teamId, () => _deps!.handleChat(
      reviewPrompt,
      sessionId,
      trackingSse,
      undefined,
      undefined,
      callerContext,
      managerRouting.modelOverride,
      'team_manager',
      TEAM_MANAGER_TOOL_FILTER,
      undefined,
      undefined,
      managerRouting.providerOverride,
      undefined,
      { toolCategoryDetectionText: String(team.currentFocus || team.currentTask || team.purpose || '').trim().slice(0, 4000) || undefined },
    ));

    const responseText = String(result.text || '').trim();
    const resultThinking = String(result.thinking || '').trim();
    if (resultThinking) {
      streamTracker.thinking = streamTracker.thinking
        ? `${streamTracker.thinking}\n\n${resultThinking}`
        : resultThinking;
    }
    if (responseText) {
      captureTeamManagerStreamEvent(streamTracker, 'final', { text: responseText });
      persistTeamManagerRuntimeCheckpoint(runtimeId, streamTracker, 'final', { text: responseText }, true);
      broadcastTeamManagerStreamEvent(bfn, team, streamTracker, 1, 'review', false, 'final', { text: responseText });
    }
    broadcastTeamManagerStreamEvent(bfn, team, streamTracker, 1, 'review', false, 'done', {
      reply: responseText,
      thinking: resultThinking,
    });
    if (responseText && responseText.length > 20) {
      const chatMsg = appendTeamChat(teamId, {
        from: 'manager',
        fromName: 'Manager',
        content: responseText,
        metadata: buildTeamManagerTurnMetadata(streamTracker, responseText),
      });
      broadcastTeamChatMessage(bfn, teamId, team.name, chatMsg);
    }
    closeStream('turn_complete');
  } catch (err: any) {
    console.error('[TeamCoordinator] review error:', err.message);
    pushTeamManagerProcessEntry(streamTracker, 'error', String(err.message || err));
    persistTeamManagerRuntimeCheckpoint(runtimeId, streamTracker, 'error', { result: String(err.message || err) }, true);
    const chatMsg = appendTeamChat(teamId, {
      from: 'manager',
      fromName: 'Manager',
      content: `Review error: ${err.message}`,
      metadata: buildTeamManagerTurnMetadata(streamTracker, `Review error: ${err.message}`),
    });
    broadcastTeamChatMessage(bfn, teamId, team.name, chatMsg);
    closeStream('error');
  }

  finishLiveRuntime(runtimeId);

  // Update lastReviewAt
  const freshTeam = getManagedTeam(teamId);
  if (freshTeam) {
    freshTeam.manager.lastReviewAt = Date.now();
    saveManagedTeam(freshTeam);
  }

  bfn({
    type: 'team_manager_review_done',
    teamId,
    teamName: team.name,
    iterations: 1,
    changesProposed: 0,
    changesAutoApplied: 0,
    managerToolsExecuted: 0,
  });
}

export async function runSubagentResultVerification(
  teamId: string,
  agentId: string,
  dispatchPrompt: string,
  agentResult: string,
  broadcastFn?: (data: object) => void,
): Promise<void> {
  const prompt = [
    `[SUBAGENT RESULT TO VERIFY]`,
    `You dispatched ${agentId} for:`,
    dispatchPrompt,
    ``,
    `The agent returned:`,
    agentResult,
    ``,
    TEAM_MANAGER_VERIFY_INSTRUCTION,
  ].join('\n');
  await runCoordinatorConversation(teamId, prompt, broadcastFn, false);
}

/**
 * Bind the async workspace scope for manager turns: team workspace root plus the
 * team's allowed_work_paths. setWorkspace() alone only sets the root, so file tools
 * denied the manager every configured allowed path (Teams Gauntlet v2 finding).
 */
function withTeamManagerWorkspaceScope<T>(teamId: string, fn: () => Promise<T>): Promise<T> {
  try {
    const team = getManagedTeam(teamId);
    const teamWs = getTeamWorkspacePath(teamId);
    if (!team || !teamWs) return fn();
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { resolveTeamAgentAllowedWorkPaths } = require('./team-dispatch-runtime');
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { runWithWorkspace } = require('../../tools/workspace-context');
    return runWithWorkspace(resolveManagerExecutionRoot(teamId) || teamWs, fn, resolveTeamAgentAllowedWorkPaths(team, teamWs));
  } catch {
    return fn();
  }
}

/** Manager execution root: team.workDir when valid, else the team workspace. */
function resolveManagerExecutionRoot(teamId: string): string {
  const teamWs = getTeamWorkspacePath(teamId);
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { resolveTeamExecutionRoot } = require('./team-dispatch-runtime');
    return resolveTeamExecutionRoot(getManagedTeam(teamId), teamWs) || teamWs;
  } catch {
    return teamWs;
  }
}

// ── Restart re-wake (runtime-recovery hands interrupted manager turns back) ──

/** Marks a manager wake that replays a turn lost to a gateway crash/restart (runtime-recovery). */
export const TEAM_MANAGER_RESTART_WAKE_MARKER = '[restart-recovery]';

/** Runtime recoveryData for a manager turn. A restart re-wake is flagged so recovery never re-wakes it again. */
export function teamManagerRuntimeRecoveryData(userMessage: string): Record<string, any> | undefined {
  return String(userMessage || '').includes(TEAM_MANAGER_RESTART_WAKE_MARKER)
    ? { restartRecoveryWake: true }
    : undefined;
}

/** Auto-wake reason for a manager whose previous turn died with the gateway. */
export function buildTeamManagerRestartWakeReason(runtime: {
  detail?: string;
  interruptedAt?: number;
  updatedAt?: number;
  startedAt?: number;
}): string {
  const at = Number(runtime.interruptedAt || runtime.updatedAt || runtime.startedAt || 0);
  const handling = String(runtime.detail || '')
    .replace(/^\[TEAM EVENT AUTO-WAKE\]\s*Important team-room events occurred while the team was working\.\s*(Events:\s*)?/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 220);
  return [
    `${TEAM_MANAGER_RESTART_WAKE_MARKER} Your previous manager turn was cut off by a gateway restart or crash${at > 0 ? ` at ${new Date(at).toISOString()}` : ''} and never finished.`,
    handling ? `It was handling: ${handling}.` : '',
    'Reconcile before acting: read the team room, dispatch records and member results since then. Do not re-dispatch work that already completed or is still running; continue from the next unfinished step.',
  ].filter(Boolean).join(' ');
}
