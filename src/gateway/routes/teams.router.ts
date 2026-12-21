// src/gateway/routes/teams.router.ts
// Teams, Schedules, Team Workspace routes
import { Router } from 'express';
import { getBrainRunnerInstance } from '../brain/brain-runner';
import { getBrainDir } from '../brain/brain-state';
import { BRAIN_JOB_KINDS, getBrainUsageSnapshot, type BrainJobKind } from '../brain/brain-usage';
import { getConfig, getAgentById, ensureAgentWorkspace } from '../../config/config';
import { broadcastTeamEvent, addTeamSseClient, removeTeamSseClient } from '../comms/broadcaster';
import {
  listManagedTeams, getManagedTeam, saveManagedTeam, createManagedTeam,
  appendTeamChat, applyTeamChange, rejectTeamChange, addTeamNotificationTarget, enqueueTeamDirectThreadUserMessage, getOrCreateTeamDirectThread, queueAgentMessage,
  listTeamContextReferences, addTeamContextReference, updateTeamContextReference,
  deleteTeamContextReference, buildTeamContextRuntimeBlock,
  computeTeamHealth, getTeamRunHistory, getTeamRoomState,
  ensureManagedTeamManagerAgent, inspectManagedTeamRegistry,
} from '../teams/managed-teams';
import { createTask, listTaskSummaries, updateTaskStatus, mutatePlan, appendJournal } from '../tasks/task-store';
import { findRecoveryTaskForTeamChatTarget, handleTaskRecoveryMessage } from '../tasks/task-router';
import { recordAgentRun, getAgentRunHistory } from '../../scheduler';
import {
  triggerManagerReview,
  handleManagerConversation,
  handleManagerConversationDetailed,
  verifySubagentResult,
} from '../teams/team-manager-runner';
import { routeTeamEvent } from '../teams/team-event-router';
import { runTeamMemberRoomTurn, scheduleTeamMemberAutoWake, scheduleTeamMemberDirectWake } from '../teams/team-member-room';
import { dismissTeamSuggestion } from '../teams/team-detector';
import { claimAgentForTeamWorkspace, ensureTeamAgentIdentity } from '../teams/team-workspace';
import { AGENT_PROMPT_FILENAME, readAgentPromptFile, writeAgentPromptFile } from '../../agents/agent-prompt-file.js';
import { ensureScheduleRuntimeForAgent } from '../scheduling/schedule-agent';
import { normalizeScheduleSpec, parseSchedulePattern, scheduleSpecHasFields } from '../scheduling/schedule-pattern';
import { validateScheduleTimezone } from '../scheduling/cron-scheduler';
import { checkScheduleReasoning } from '../scheduling/schedule-reasoning';
import { normalizeSchedulePrecheck, type SchedulePrecheck } from '../scheduling/schedule-precheck';
import * as fs from 'fs';
import * as path from 'path';
import { appendManagerNote, getTeamMemberAgentIds } from '../teams/managed-teams';
import { type TaskStatus } from '../tasks/task-store';
import { recordRoomProse, roomProseFor } from '../chat/room-prose';
import { agentChatLiveTools } from './agent-chat-live-tools';
import { abortLiveRuntime, listLiveRuntimes } from '../live-runtime-registry';
import { deleteTeamCompletely } from '../agents-runtime/entity-delete';
import { teamExecutionQueue } from '../teams/team-execution-queue';
import { listTeamRunReceipts } from '../teams/team-run-receipts';
import { summarizeTeamForList, summarizeTeamControlResponse } from '../teams/team-list-summary';

export const router = Router();

function resolveTeamAgentIdentity(teamId: string, agentId: string): {
  team?: any;
  agent?: any;
  workspace?: string;
  error?: { status: number; message: string };
} {
  const team = getManagedTeam(teamId);
  if (!team) return { error: { status: 404, message: 'Team not found' } };

  const managerId = String(team.managerAgentId || `${team.id}_manager`).trim();
  const isManager = agentId === managerId;
  if (!isManager && !(team.subagentIds || []).includes(agentId)) {
    return { error: { status: 404, message: 'Agent is not a member of this team' } };
  }

  if (isManager) {
    const ensured = ensureManagedTeamManagerAgent(team);
    const agent = getAgentById(ensured.agentId) as any;
    if (!agent) return { error: { status: 404, message: 'Agent not found' } };
    return { team, agent, workspace: ensured.identityPath };
  }

  const agent = getAgentById(agentId) as any;
  if (!agent) return { error: { status: 404, message: 'Agent not found' } };
  const globalWorkspace = String(agent.workspace || ensureAgentWorkspace(agent) || '').trim();
  const workspace = ensureTeamAgentIdentity(teamId, agentId, globalWorkspace || undefined);
  return { team, agent, workspace };
}

router.get('/api/teams/:id/agents/:agentId/agent-md', (req, res) => {
  const teamId = String(req.params.id || '').trim();
  const agentId = String(req.params.agentId || '').trim();
  const resolved = resolveTeamAgentIdentity(teamId, agentId);
  if (resolved.error) return res.status(resolved.error.status).json({ success: false, error: resolved.error.message });
  const workspace = resolved.workspace as string;
  const prompt = readAgentPromptFile(workspace, { migrateLegacy: true });
  res.json({
    success: true,
    teamId,
    agentId,
    path: prompt?.path || path.join(workspace, AGENT_PROMPT_FILENAME),
    content: prompt?.content || '',
  });
});

router.put('/api/teams/:id/agents/:agentId/agent-md', (req, res) => {
  const teamId = String(req.params.id || '').trim();
  const agentId = String(req.params.agentId || '').trim();
  const resolved = resolveTeamAgentIdentity(teamId, agentId);
  if (resolved.error) return res.status(resolved.error.status).json({ success: false, error: resolved.error.message });
  const workspace = resolved.workspace as string;
  const filePath = writeAgentPromptFile(workspace, String(req.body?.content || ''));
  res.json({ success: true, teamId, agentId, path: filePath });
});

router.get('/api/teams/:id/agents/:agentId/memory-md', (req, res) => {
  const teamId = String(req.params.id || '').trim();
  const agentId = String(req.params.agentId || '').trim();
  const resolved = resolveTeamAgentIdentity(teamId, agentId);
  if (resolved.error) return res.status(resolved.error.status).json({ success: false, error: resolved.error.message });
  const filePath = path.join(resolved.workspace as string, 'MEMORY.md');
  const exists = fs.existsSync(filePath);
  let content = '';
  if (exists) {
    try { content = fs.readFileSync(filePath, 'utf-8'); } catch { content = ''; }
  }
  res.json({ success: true, teamId, agentId, path: filePath, exists, content });
});

const getAttachmentContext = () => require('../chat/attachment-context') as typeof import('../chat/attachment-context');
const getTeamDispatchRuntime = () => require('../teams/team-dispatch-runtime') as typeof import('../teams/team-dispatch-runtime');

export const runTeamAgentViaChat: typeof import('../teams/team-dispatch-runtime')['runTeamAgentViaChat'] = (...args) => {
  const { runTeamAgentViaChat } = getTeamDispatchRuntime();
  return runTeamAgentViaChat(...args);
};

let _cronScheduler: any;
let _handleChat: (...args: any[]) => Promise<any>;
let _telegramChannel: any;
let _sanitizeAgentId: (v: any) => string;
let _normalizeAgentsForSave: (a: any[]) => any[];
let _bindTeamNotificationTargetFromSession: (teamId: string, sessionId: string, source?: string) => void;

export function initTeamsRouter(deps: {
  cronScheduler: any;
  handleChat: (...args: any[]) => Promise<any>;
  telegramChannel: any;
  sanitizeAgentId: (v: any) => string;
  normalizeAgentsForSave: (a: any[]) => any[];
  bindTeamNotificationTargetFromSession: (teamId: string, sessionId: string, source?: string) => void;
}): void {
  _cronScheduler = deps.cronScheduler;
  _handleChat = deps.handleChat;
  _telegramChannel = deps.telegramChannel;
  _sanitizeAgentId = deps.sanitizeAgentId;
  _normalizeAgentsForSave = deps.normalizeAgentsForSave;
  _bindTeamNotificationTargetFromSession = deps.bindTeamNotificationTargetFromSession;
}

function createSSESender(res: any): (event: string, data: any) => void {
  return (type: string, data: any) => {
    try {
      res.write(`data: ${JSON.stringify({ type, ...data })}\n\n`);
    } catch {
      // Ignore writes after client disconnect.
    }
  };
}

type TeamChatStreamFrame = {
  seq: number;
  type: string;
  at: number;
  data: Record<string, any>;
};

type TeamChatStreamState = {
  teamId: string;
  streamId: string;
  startedAt: number;
  updatedAt: number;
  active: boolean;
  nextSeq: number;
  events: TeamChatStreamFrame[];
  completedAt?: number;
};

const teamChatStreams = new Map<string, TeamChatStreamState>();
const TEAM_CHAT_STREAM_MAX_EVENTS = 800;
const TEAM_CHAT_STREAM_TTL_MS = 45 * 60 * 1000;

function getTeamChatStream(teamId: string): TeamChatStreamState | null {
  const id = String(teamId || '').trim();
  if (!id) return null;
  return teamChatStreams.get(id) || null;
}

function pruneTeamChatStreams(): void {
  const cutoff = Date.now() - TEAM_CHAT_STREAM_TTL_MS;
  for (const [teamId, stream] of teamChatStreams.entries()) {
    if (!stream.active && Number(stream.completedAt || stream.updatedAt || 0) < cutoff) {
      teamChatStreams.delete(teamId);
    }
  }
}

function beginTeamChatStream(teamId: string): TeamChatStreamState {
  pruneTeamChatStreams();
  const id = String(teamId || '').trim();
  const stream: TeamChatStreamState = {
    teamId: id,
    streamId: crypto.randomUUID(),
    startedAt: Date.now(),
    updatedAt: Date.now(),
    active: true,
    nextSeq: 1,
    events: [],
  };
  teamChatStreams.set(id, stream);
  return stream;
}

function finishTeamChatStream(teamId: string, streamId: string): void {
  const stream = getTeamChatStream(teamId);
  if (!stream || stream.streamId !== streamId) return;
  stream.active = false;
  stream.completedAt = Date.now();
  stream.updatedAt = stream.completedAt;
}

function appendTeamChatStreamEvent(teamId: string, teamName: string, streamId: string, type: string, data: any): TeamChatStreamFrame | null {
  const stream = getTeamChatStream(teamId);
  if (!stream || stream.streamId !== streamId) return null;
  const frame: TeamChatStreamFrame = {
    seq: stream.nextSeq++,
    type: String(type || 'event'),
    at: Date.now(),
    data: data && typeof data === 'object' ? { ...data } : {},
  };
  const prose = roomProseFor(stream, streamId);
  if (recordRoomProse(prose, type, frame.data, frame.at)) prose.seq = frame.seq;
  stream.events.push(frame);
  if (stream.events.length > TEAM_CHAT_STREAM_MAX_EVENTS) {
    stream.events.splice(0, stream.events.length - TEAM_CHAT_STREAM_MAX_EVENTS);
  }
  stream.updatedAt = frame.at;
  try {
    broadcastTeamEvent({
      type: 'team_chat_stream_event',
      teamId: stream.teamId,
      teamName,
      streamId: stream.streamId,
      seq: frame.seq,
      event: frame.type,
      at: frame.at,
      data: frame.data,
    });
  } catch {}
  return frame;
}

type TeamChatRouteTarget = {
  type: 'room' | 'team' | 'manager' | 'member';
  targetId?: string;
  targetLabel?: string;
  routedMessage: string;
};

function normalizeTeamMentionKey(value: string): string {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[^a-z0-9 ]+/g, '')
    .trim();
}

function buildTeamMentionParticipants(team: any): Array<{
  type: 'team' | 'manager' | 'member';
  id: string;
  label: string;
  aliases: string[];
}> {
  const participants: Array<{ type: 'team' | 'manager' | 'member'; id: string; label: string; aliases: string[] }> = [
    { type: 'team', id: team.id, label: 'team', aliases: ['team'] },
    { type: 'manager', id: 'manager', label: 'manager', aliases: ['manager'] },
  ];
  for (const agentId of Array.isArray(team?.subagentIds) ? team.subagentIds : []) {
    const agent = getAgentById(agentId) as any;
    const label = String(agent?.name || agentId).trim() || String(agentId || '').trim();
    const aliases = Array.from(new Set([
      normalizeTeamMentionKey(label),
      normalizeTeamMentionKey(agentId),
      normalizeTeamMentionKey(label.replace(/\s+/g, '-')),
    ].filter(Boolean)));
    participants.push({ type: 'member', id: agentId, label, aliases });
  }
  return participants;
}

function findTeamChatRouteMention(team: any, rawMessage: string): {
  participant: ReturnType<typeof buildTeamMentionParticipants>[number];
  start: number;
  end: number;
} | null {
  const raw = String(rawMessage || '');
  if (!raw.includes('@')) return null;
  const participants = buildTeamMentionParticipants(team);
  const aliasEntries = participants
    .flatMap((participant) => participant.aliases.map((alias) => ({ participant, alias })))
    .sort((a, b) => b.alias.length - a.alias.length);
  const lowerRaw = raw.toLowerCase();

  for (let index = 0; index < raw.length; index += 1) {
    if (raw.charAt(index) !== '@') continue;
    const prev = index > 0 ? raw.charAt(index - 1) : '';
    if (prev && /[A-Za-z0-9_]/.test(prev)) continue;
    const afterAt = raw.slice(index + 1);
    const lowerAfter = lowerRaw.slice(index + 1);
    for (const entry of aliasEntries) {
      if (!entry.alias) continue;
      if (!lowerAfter.startsWith(entry.alias)) continue;
      const boundaryChar = afterAt.charAt(entry.alias.length);
      if (boundaryChar && !/[\s.,!?;:)\]}]/.test(boundaryChar)) continue;
      return { participant: entry.participant, start: index, end: index + 1 + entry.alias.length };
    }
  }

  return null;
}

function resolveTeamChatRouteTarget(team: any, rawMessage: string, body: any): TeamChatRouteTarget {
  const original = String(rawMessage || '').trim();
  const explicitType = String(body?.targetType || '').trim().toLowerCase();
  const explicitTargetId = String(body?.targetId || '').trim();
  const explicitTargetLabel = String(body?.targetLabel || '').trim();
  const routedMessage = String(body?.routedMessage || '').trim() || original;

  if (explicitType === 'room') {
    return { type: 'team', targetLabel: explicitTargetLabel || 'team', routedMessage };
  }
  if ((explicitType === 'team' || explicitType === 'manager') && !explicitTargetId) {
    return { type: explicitType, targetLabel: explicitTargetLabel || explicitType, routedMessage };
  }
  if (explicitType === 'member' && explicitTargetId && Array.isArray(team?.subagentIds) && team.subagentIds.includes(explicitTargetId)) {
    return {
      type: 'member',
      targetId: explicitTargetId,
      targetLabel: explicitTargetLabel || (getAgentById(explicitTargetId) as any)?.name || explicitTargetId,
      routedMessage,
    };
  }

  const mention = findTeamChatRouteMention(team, rawMessage);
  if (!mention) {
    return { type: 'team', targetLabel: 'team', routedMessage: original };
  }
  const before = String(rawMessage || '').slice(0, mention.start).trimEnd();
  const after = String(rawMessage || '').slice(mention.end).trimStart();
  const cleanedMessage = `${before}${before && after ? ' ' : ''}${after}`.trim();
  return {
    type: mention.participant.type,
    targetId: mention.participant.type === 'member' ? mention.participant.id : undefined,
    targetLabel: mention.participant.label,
    routedMessage: cleanedMessage || original,
  };
}

// ─── Teams API ───────────────────────────────────────────────────────────────────

function buildTeamBroadcastMemberPrompt(broadcastText: string): string {
  return [
    `[TEAM BROADCAST FROM OWNER]`,
    `The team owner addressed @team:`,
    broadcastText,
    ``,
    `Reply once in the shared room. Be conversational and useful.`,
    `Do not start execution work unless the owner explicitly asked for work to begin.`,
  ].join('\n');
}

async function deliverTeamBroadcastToMembers(
  teamId: string,
  team: any,
  broadcastText: string,
): Promise<{ deliveredCount: number; completedCount: number }> {
  const memberAgentIds: string[] = [];
  for (const memberAgentId of Array.isArray(team?.subagentIds) ? team.subagentIds : []) {
    if (!memberAgentId) continue;
    if (team.agentPauseStates?.[memberAgentId]?.paused === true) continue;
    queueAgentMessage(
      teamId,
      memberAgentId,
      `[From Team Owner to @team] ${broadcastText}`,
    );
    memberAgentIds.push(memberAgentId);
  }

  const prompt = buildTeamBroadcastMemberPrompt(broadcastText);
  const results = await Promise.allSettled(
    memberAgentIds.map((memberAgentId) =>
      runTeamMemberRoomTurn(teamId, memberAgentId, prompt, {
        autoWakeReason: 'The team owner addressed the whole team in the room.',
        autoWakeSource: 'manager_message',
      })
    ),
  );

  return {
    deliveredCount: memberAgentIds.length,
    completedCount: results.filter((result) => result.status === 'fulfilled').length,
  };
}

function buildPostTeamBroadcastManagerPrompt(broadcastText: string, deliveredCount: number, completedCount: number): string {
  return [
    `[TEAM BROADCAST MEMBERS RESPONDED]`,
    `The team owner addressed @team. The system delivered the message to ${deliveredCount} unpaused member(s), and ${completedCount} member room turn(s) have settled.`,
    `Review the current team room messages before replying. The members have already had their chance to answer, so do not call request_team_member_turn for this broadcast and do not re-ask members to weigh in.`,
    `Reply last as the manager with a concise synthesis or acknowledgement if useful.`,
    ``,
    `[OWNER MESSAGE]`,
    broadcastText,
  ].join('\n');
}

export function pauseManagedTeamInternal(teamId: string, reason?: string) { return _pauseManagedTeamInternal(teamId, reason); }
export function resumeManagedTeamInternal(teamId: string) { return _resumeManagedTeamInternal(teamId); }
export function buildTeamDispatchContext(team: any, ctx?: string) { return _buildTeamDispatchContext(team, ctx); }

export async function postTeamChatFromChannel(params: {
  teamId: string;
  message: string;
  fromName?: string;
  source?: string;
  targetType?: 'room' | 'team' | 'manager' | 'member';
  targetId?: string;
  targetLabel?: string;
  routedMessage?: string;
}): Promise<{ success: boolean; message: any; target: TeamChatRouteTarget }> {
  const teamId = String(params.teamId || '').trim();
  const team = getManagedTeam(teamId);
  if (!team) throw new Error('Team not found');
  const content = String(params.message || '').trim();
  if (!content) throw new Error('message is required');

  const body = {
    targetType: params.targetType,
    targetId: params.targetId,
    targetLabel: params.targetLabel,
    routedMessage: params.routedMessage,
  };
  const routeTarget = resolveTeamChatRouteTarget(team, content, body);
  if (routeTarget.type === 'member') {
    if (!routeTarget.targetId || !team.subagentIds.includes(routeTarget.targetId)) {
      throw new Error('Target subagent is not a member of this team');
    }
    if (team.agentPauseStates?.[routeTarget.targetId]?.paused === true) {
      throw new Error(`${routeTarget.targetLabel || routeTarget.targetId} is paused.`);
    }
  }

  const recoveryTask = findRecoveryTaskForTeamChatTarget(
    teamId,
    routeTarget.type,
    routeTarget.targetId,
  );
  if (recoveryTask) {
    await handleTaskRecoveryMessage(recoveryTask.id, routeTarget.routedMessage || content, {
      sourceSessionId: teamId,
      source: 'team_chat',
    });
    return { success: true, message: null, target: routeTarget };
  }

  const directThread = routeTarget.type === 'manager'
    ? getOrCreateTeamDirectThread(teamId, 'manager', 'manager', routeTarget.targetLabel || 'manager')
    : routeTarget.type === 'member' && routeTarget.targetId
      ? getOrCreateTeamDirectThread(teamId, 'member', routeTarget.targetId, routeTarget.targetLabel || routeTarget.targetId)
      : null;

  const userMsg = appendTeamChat(teamId, {
    from: 'user',
    fromName: String(params.fromName || 'Telegram').trim() || 'Telegram',
    content,
    threadId: String(directThread?.id || '').trim() || undefined,
    metadata: {
      source: String(params.source || 'external_team_chat').trim() || 'external_team_chat',
      targetType: routeTarget.type,
      targetId: routeTarget.targetId,
      targetLabel: routeTarget.targetLabel,
    },
  });
  broadcastTeamEvent({ type: 'team_chat_message', teamId, teamName: team.name, chatMessage: userMsg, text: userMsg?.content || '' });

  if (routeTarget.type === 'team') {
    void (async () => {
      const delivery = await deliverTeamBroadcastToMembers(teamId, team, routeTarget.routedMessage || content);
      await handleManagerConversation(
        teamId,
        buildPostTeamBroadcastManagerPrompt(routeTarget.routedMessage || content, delivery.deliveredCount, delivery.completedCount),
        broadcastTeamEvent,
        false,
      );
    })().catch(err => console.error('[Teams] External team broadcast flow failed:', err.message));
  } else if (routeTarget.type === 'manager') {
    handleManagerConversation(
      teamId,
      routeTarget.routedMessage || content,
      broadcastTeamEvent,
      false,
      {
        sessionIdOverride: String(directThread?.sessionId || '').trim() || undefined,
        threadId: String(directThread?.id || '').trim() || undefined,
        replyTargetType: 'user',
        replyTargetId: 'user',
        replyTargetLabel: params.fromName || 'Telegram',
      },
    ).catch(err => console.error('[Teams] External manager conversation failed:', err.message));
  } else if (routeTarget.type === 'member' && routeTarget.targetId) {
    if (directThread) {
      enqueueTeamDirectThreadUserMessage(
        teamId,
        'member',
        routeTarget.targetId,
        routeTarget.targetLabel || routeTarget.targetId,
        routeTarget.routedMessage || content,
        userMsg?.id,
      );
      scheduleTeamMemberDirectWake(teamId, routeTarget.targetId, String(directThread.id || '').trim(), {
        reason: 'The team owner sent you a direct message from Telegram.',
      });
    } else {
      queueAgentMessage(
        teamId,
        routeTarget.targetId,
        `[From Team Owner${routeTarget.targetLabel ? ` via @${routeTarget.targetLabel}` : ''}] ${routeTarget.routedMessage || content}`,
      );
      scheduleTeamMemberAutoWake(teamId, routeTarget.targetId, {
        reason: 'The team owner addressed you directly from Telegram.',
        source: 'manager_message',
      });
    }
  }

  return { success: true, message: userMsg, target: routeTarget };
}

function _pauseManagedTeamInternal(teamId: string, reason?: string): { success: boolean; team?: any; error?: string } {
  const team = getManagedTeam(teamId);
  if (!team) return { success: false, error: 'Team not found' };
  if (team.manager?.paused === true) return { success: true, team };

  const cm = getConfig();
  const current = cm.getConfig() as any;
  const explicitAgents = Array.isArray(current.agents) ? [...current.agents] : [];
  const savedSchedules: Record<string, string | null> = {};
  let changed = false;

  for (const agentId of team.subagentIds || []) {
    const idx = explicitAgents.findIndex((a: any) => _sanitizeAgentId(a.id) === _sanitizeAgentId(agentId));
    if (idx < 0) continue;
    const agent = { ...explicitAgents[idx] };
    const cron = String(agent.cronSchedule || '').trim();
    savedSchedules[agent.id] = cron || null;
    if (cron) {
      agent.cronSchedule = undefined;
      explicitAgents[idx] = agent;
      changed = true;
    }
  }

  if (changed) {
    cm.updateConfig({ agents: explicitAgents } as any);
  }

  team.manager = {
    ...team.manager,
    paused: true,
    pausedAt: Date.now(),
    pauseReason: reason ? String(reason).slice(0, 300) : undefined,
    savedSchedules,
  };
  saveManagedTeam(team);

  appendTeamChat(team.id, {
    from: 'manager',
    fromName: 'Manager',
    content: `Team paused${reason ? `: ${String(reason).slice(0, 220)}` : ''}`,
  });

  broadcastTeamEvent({
    type: 'team_paused',
    teamId: team.id,
    teamName: team.name,
    reason: team.manager.pauseReason,
  });

  return { success: true, team };
}

function _abortManagedTeamLiveRuntimes(teamId: string, reason?: string): { success: boolean; team?: any; aborted: number; requested: number; error?: string } {
  const team = getManagedTeam(teamId);
  if (!team) return { success: false, aborted: 0, requested: 0, error: 'Team not found' };

  const abortReason = reason ? String(reason).slice(0, 300) : 'Interrupted by user';
  const requestedAt = Date.now();
  team.manager = {
    ...(team.manager as any),
    runAbortRequestedAt: requestedAt,
    runAbortReason: abortReason,
  } as any;
  saveManagedTeam(team);

  const targets = listLiveRuntimes().filter((runtime) =>
    runtime.teamId === teamId
    && (runtime.kind === 'team_manager' || runtime.kind === 'team_member')
    && runtime.abortable
  );
  let aborted = 0;
  for (const runtime of targets) {
    const out = abortLiveRuntime(runtime.id);
    if (out.ok) aborted++;
  }

  appendTeamChat(team.id, {
    from: 'manager',
    fromName: 'System',
    content: `Team run interrupted by user.${aborted > 0 ? ` Abort requested for ${aborted} live call${aborted !== 1 ? 's' : ''}.` : ''}`,
  });

  broadcastTeamEvent({
    type: 'team_run_aborted',
    teamId: team.id,
    teamName: team.name,
    reason: abortReason,
    aborted,
    requested: targets.length,
    requestedAt,
  });

  return { success: true, team, aborted, requested: targets.length };
}

function _resumeManagedTeamInternal(teamId: string): { success: boolean; team?: any; error?: string } {
  const team = getManagedTeam(teamId);
  if (!team) return { success: false, error: 'Team not found' };
  if (team.manager?.paused !== true) return { success: true, team };

  const cm = getConfig();
  const current = cm.getConfig() as any;
  const explicitAgents = Array.isArray(current.agents) ? [...current.agents] : [];
  const saved = (team.manager?.savedSchedules || {}) as Record<string, string | null | undefined>;
  let changed = false;

  for (const agentId of team.subagentIds || []) {
    const idx = explicitAgents.findIndex((a: any) => _sanitizeAgentId(a.id) === _sanitizeAgentId(agentId));
    if (idx < 0) continue;
    const agent = { ...explicitAgents[idx] };
    if (Object.prototype.hasOwnProperty.call(saved, agent.id)) {
      const cron = String(saved[agent.id] || '').trim();
      agent.cronSchedule = cron || undefined;
      explicitAgents[idx] = agent;
      changed = true;
    }
  }

  if (changed) {
    cm.updateConfig({ agents: explicitAgents } as any);
  }

  team.manager = {
    ...team.manager,
    paused: false,
    pausedAt: undefined,
    pauseReason: undefined,
    savedSchedules: {},
  };
  saveManagedTeam(team);

  appendTeamChat(team.id, {
    from: 'manager',
    fromName: 'Manager',
    content: 'Team resumed.',
  });

  broadcastTeamEvent({
    type: 'team_resumed',
    teamId: team.id,
    teamName: team.name,
  });

  return { success: true, team };
}

/** Start time of the team's newest live run (0 when idle), same rule as the list route. */
function _liveTeamRunStartedAt(teamId: string): number {
  let startedAt = 0;
  for (const r of listLiveRuntimes()) {
    if (r.teamId === teamId && r.status === 'running' && !r.abortRequestedAt) startedAt = Math.max(startedAt, r.startedAt);
  }
  return startedAt;
}

router.get('/api/teams', (req, res) => {
  // List payload stays small; see summarizeTeamForList.
  try {
    const full = String(req.query.full || '') === '1';
    const running = new Map<string, number>();
    for (const r of listLiveRuntimes()) if (r.teamId && r.status === 'running' && !r.abortRequestedAt) running.set(r.teamId, Math.max(r.startedAt, running.get(r.teamId) || 0));
    const teams = listManagedTeams().map((t: any) => (full ? t : summarizeTeamForList(t, running.get(t.id))));
    const teamMemberIds = getTeamMemberAgentIds();
    res.json({ success: true, teams, teamMemberIds: Array.from(teamMemberIds) });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/api/teams/diagnostics', (_req, res) => {
  try {
    const teams = listManagedTeams();
    res.json({
      success: true,
      teams: teams.map((team: any) => ({
        id: team.id,
        name: team.name,
        managerAgentId: team.managerAgentId || `${team.id}_manager`,
        memberAgentIds: team.subagentIds || [],
        allowedWorkPaths: team.allowedWorkPaths || [],
        paused: team.manager?.paused === true,
      })),
      integrityIssues: inspectManagedTeamRegistry(),
      executionQueue: teamExecutionQueue.snapshot(),
      receipts: listTeamRunReceipts({ limit: 50 }),
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/api/teams/receipts', (req, res) => {
  try {
    res.json({
      success: true,
      receipts: listTeamRunReceipts({
        limit: Number(req.query.limit) || 100,
        teamId: String(req.query.teamId || '').trim() || undefined,
        agentId: String(req.query.agentId || '').trim() || undefined,
      }),
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/api/teams', (req, res) => {
  try {
    const {
      name,
      description,
      emoji,
      subagentIds,
      teamContext,
      managerSystemPrompt,
      managerModel,
      reviewTrigger,
      kickoffInitialReview,
      kickoffAfterSeconds,
      allowedWorkPaths,
    } = req.body;
    if (!name || !subagentIds || !teamContext) {
      return res.status(400).json({ success: false, error: 'name, subagentIds, and teamContext are required' });
    }
	    const team = createManagedTeam({
      name: String(name).slice(0, 80),
      description: String(description || '').slice(0, 300),
      emoji: String(emoji || '🏠').slice(0, 4),
      subagentIds: Array.isArray(subagentIds) ? subagentIds.map(String) : [],
      teamContext: String(teamContext).slice(0, 1000),
      managerSystemPrompt: String(managerSystemPrompt || `You are the manager of the "${name}" team. Your goal is: ${teamContext}`).slice(0, 2000),
      managerModel: managerModel ? String(managerModel) : undefined,
      allowedWorkPaths: Array.isArray(allowedWorkPaths) ? allowedWorkPaths.map(String).filter(Boolean) : [],
	      reviewTrigger: reviewTrigger || 'after_each_run',
	    });
	    for (const agentId of team.subagentIds || []) {
	      claimAgentForTeamWorkspace(team.id, agentId);
	    }
    const telegramChatIdRaw = Number(req.body?.telegramChatId || req.body?.notificationChatId || 0);
    if (Number.isFinite(telegramChatIdRaw) && telegramChatIdRaw > 0) {
      addTeamNotificationTarget(team.id, {
        channel: 'telegram',
        peerId: String(Math.floor(telegramChatIdRaw)),
        source: 'api_create_team',
      });
    }
    const kickoff = kickoffInitialReview === true;
    const kickoffSecondsRaw = Number(kickoffAfterSeconds);
    const kickoffSeconds = Number.isFinite(kickoffSecondsRaw)
      ? Math.max(5, Math.min(300, Math.floor(kickoffSecondsRaw)))
      : 30;
    const kickoffAt = kickoff ? Date.now() + (kickoffSeconds * 1000) : null;

    if (kickoff) {
      setTimeout(() => {
        triggerManagerReview(team.id, broadcastTeamEvent).catch(err =>
          console.error('[Teams] Initial manager review failed:', err?.message || err)
        );
      }, kickoffSeconds * 1000);
    }

    broadcastTeamEvent({
      type: 'team_created',
      teamId: team.id,
      teamName: team.name,
      teamEmoji: team.emoji,
      subagentIds: team.subagentIds,
      kickoffAt,
    });

    res.json({ success: true, team, kickoffScheduled: kickoff, kickoffAt });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/teams/suggestions/dismiss
// Called by the UI when the user dismisses a team suggestion ("No thanks").
// Registers the candidate group in the in-process dismissal Set so the same
// suggestion won't fire again for the rest of this gateway session.
router.post('/api/teams/suggestions/dismiss', (req, res) => {
  try {
    const ids = req.body?.candidateAgentIds;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ success: false, error: 'candidateAgentIds array is required' });
    }
    dismissTeamSuggestion(ids.map(String));
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/api/teams/:id', (req, res) => {
  try {
    const team = getManagedTeam(req.params.id);
    if (!team) return res.status(404).json({ success: false, error: 'Team not found' });
    if (req.body?.sessionId) {
      _bindTeamNotificationTargetFromSession(team.id, String(req.body.sessionId), 'api_team_chat');
    }
    const allowed = ['name', 'description', 'emoji', 'teamContext', 'contextNotes', 'contextReferences', 'subagentIds', 'allowedWorkPaths'];
	    for (const key of allowed) {
	      if (req.body[key] !== undefined) (team as any)[key] = req.body[key];
	    }
    if (req.body?.allowedWorkPaths !== undefined) {
      team.allowedWorkPaths = Array.isArray(req.body.allowedWorkPaths)
        ? req.body.allowedWorkPaths.map(String).filter(Boolean)
        : [];
    }
	    if (Array.isArray(req.body?.subagentIds)) {
	      for (const agentId of team.subagentIds || []) {
	        claimAgentForTeamWorkspace(team.id, agentId);
	      }
	    }
    if (req.body.manager) {
      team.manager = { ...team.manager, ...req.body.manager };
      const m = req.body.manager;
      if (m.model !== undefined || m.reasoningEffort !== undefined) {
        // Keep the manager agent record (source of truth) in sync with the team-level edit.
        const { setManagedTeamManagerRouting } = require('../teams/managed-teams');
        setManagedTeamManagerRouting(team, {
          ...(m.model !== undefined ? { model: String(m.model ?? '') } : {}),
          ...(m.reasoningEffort !== undefined ? { reasoningEffort: String(m.reasoningEffort ?? '') } : {}),
        });
      }
    }
    saveManagedTeam(team);
    res.json({ success: true, team });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/api/teams/:id/context-references', (req, res) => {
  try {
    const team = getManagedTeam(req.params.id);
    if (!team) return res.status(404).json({ success: false, error: 'Team not found' });
    const references = listTeamContextReferences(team.id);
    res.json({ success: true, references });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/api/teams/:id/context-references', (req, res) => {
  try {
    const team = getManagedTeam(req.params.id);
    if (!team) return res.status(404).json({ success: false, error: 'Team not found' });
    const title = String(req.body?.title || '').trim();
    const content = String(req.body?.content || '').trim();
    const actor = String(req.body?.actor || '').trim() || 'ui';
    if (!title || !content) {
      return res.status(400).json({ success: false, error: 'title and content are required' });
    }
    const created = addTeamContextReference(team.id, { title, content, actor });
    if (!created) return res.status(400).json({ success: false, error: 'Could not create context reference' });
    const refreshed = getManagedTeam(team.id);
    if (refreshed) broadcastTeamEvent({ type: 'team_updated', teamId: refreshed.id, teamName: refreshed.name });
    res.json({ success: true, reference: created });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/api/teams/:id/context-references/:refId', (req, res) => {
  try {
    const team = getManagedTeam(req.params.id);
    if (!team) return res.status(404).json({ success: false, error: 'Team not found' });
    const patch: any = {};
    if (req.body?.title !== undefined) patch.title = String(req.body.title);
    if (req.body?.content !== undefined) patch.content = String(req.body.content);
    patch.actor = String(req.body?.actor || '').trim() || 'ui';
    const updated = updateTeamContextReference(team.id, req.params.refId, patch);
    if (!updated) return res.status(404).json({ success: false, error: 'Context reference not found or invalid update' });
    const refreshed = getManagedTeam(team.id);
    if (refreshed) broadcastTeamEvent({ type: 'team_updated', teamId: refreshed.id, teamName: refreshed.name });
    res.json({ success: true, reference: updated });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/api/teams/:id/context-references/:refId', (req, res) => {
  try {
    const team = getManagedTeam(req.params.id);
    if (!team) return res.status(404).json({ success: false, error: 'Team not found' });
    const ok = deleteTeamContextReference(team.id, req.params.refId);
    if (!ok) return res.status(404).json({ success: false, error: 'Context reference not found' });
    const refreshed = getManagedTeam(team.id);
    if (refreshed) broadcastTeamEvent({ type: 'team_updated', teamId: refreshed.id, teamName: refreshed.name });
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/api/teams/:id', async (req, res) => {
  try {
    const result = await deleteTeamCompletely({
      teamId: req.params.id,
      cronScheduler: _cronScheduler,
      broadcastTeamEvent,
      deleteAgents: true,
    });
    if (!result.success) return res.status(404).json(result);
    res.json(result);
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/api/teams/:id/pause', (req, res) => {
  try {
    const reason = req.body?.reason ? String(req.body.reason) : undefined;
    if (req.body?.abortOnly === true) {
      const out = _abortManagedTeamLiveRuntimes(req.params.id, reason);
      if (!out.success) return res.status(404).json(out);
      return res.json(summarizeTeamControlResponse(out, _liveTeamRunStartedAt(req.params.id)));
    }
    const out = _pauseManagedTeamInternal(req.params.id, reason);
    if (!out.success) return res.status(404).json(out);
    res.json(summarizeTeamControlResponse(out, _liveTeamRunStartedAt(req.params.id)));
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/api/teams/:id/resume', (req, res) => {
  try {
    const out = _resumeManagedTeamInternal(req.params.id);
    if (!out.success) return res.status(404).json(out);
    res.json(summarizeTeamControlResponse(out, _liveTeamRunStartedAt(req.params.id)));
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/api/teams/:id/runs', (req, res) => {
  try {
    const team = getManagedTeam(req.params.id);
    if (!team) return res.status(404).json({ success: false, error: 'Team not found' });
    if (req.body?.sessionId) {
      _bindTeamNotificationTargetFromSession(team.id, String(req.body.sessionId), 'api_team_dispatch');
    }
    const limit = Math.min(200, Number(req.query.limit) || 50);
    // Collect run history from team-scoped storage (written by runTeamAgentViaChat)
    const allRuns: any[] = getTeamRunHistory(team.id, limit).map(r => ({ ...r }));
    // Include currently-running dispatched/cron team tasks so the Teams panel
    // can show live in-progress rows with expandable progress.
    const seenTaskIds = new Set(
      allRuns
        .map((r: any) => String(r?.taskId || '').trim())
        .filter(Boolean),
    );
    const activeTasks = listTaskSummaries({
      status: ['queued', 'running', 'paused', 'stalled', 'needs_assistance', 'awaiting_user_input', 'waiting_subagent'] as TaskStatus[],
    });
    for (const task of activeTasks) {
      const sessionId = String(task?.sessionId || '');
      if (!sessionId.startsWith('team_dispatch_')) continue;
      const suffix = sessionId.slice('team_dispatch_'.length);
      const splitAt = suffix.lastIndexOf('_');
      if (splitAt <= 0) continue;
      const agentId = suffix.slice(0, splitAt).trim();
      if (!agentId || !team.subagentIds.includes(agentId)) continue;
      if (seenTaskIds.has(task.id)) continue;
      seenTaskIds.add(task.id);
      const progressItems = Array.isArray(task.runtimeProgress?.items) ? task.runtimeProgress.items : [];
      allRuns.push({
        id: `live_${task.id}`,
        agentId,
        agentName: getAgentById(agentId)?.name || agentId,
        trigger: task.scheduleId ? 'cron' : 'team_dispatch',
        taskId: task.id,
        taskStatus: task.status,
        inProgress: task.status === 'running' || task.status === 'queued' || task.status === 'waiting_subagent',
        success: false,
        startedAt: Number(task.startedAt || Date.now()),
        finishedAt: null,
        durationMs: Math.max(0, Date.now() - Number(task.startedAt || Date.now())),
        stepCount: progressItems.length,
        taskSummary: progressItems.find((it: any) => String(it?.status || '') === 'in_progress')?.text
          || progressItems[0]?.text
          || String(task.title || task.prompt || ''),
      });
    }
    allRuns.sort((a, b) => b.startedAt - a.startedAt);
    const roomState = getTeamRoomState(team.id);
    res.json({ success: true, runs: allRuns.slice(0, limit), roomState: buildTeamRoomStateView(roomState) });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

function buildTeamRoomStateView(roomState: any): any {
  const messages = Array.isArray(roomState?.roomMessages) ? roomState.roomMessages : [];
  const dispatches = Array.isArray(roomState?.dispatches) ? roomState.dispatches : [];
  const blockers = Array.isArray(roomState?.blockers) ? roomState.blockers : [];
  return {
    memberStates: roomState?.memberStates || {},
    activeDispatches: dispatches.filter((entry: any) => ['queued', 'running'].includes(String(entry?.status || '').toLowerCase())).slice(-30),
    recentDispatches: dispatches.slice(-30),
    managerAutoWakeEvents: messages.filter((entry: any) => entry?.metadata?.source === 'team_manager_auto_wake').slice(-20),
    memberWakeEvents: messages.filter((entry: any) => entry?.metadata?.source === 'team_member_auto_wake_scheduled').slice(-20),
    artifacts: Array.isArray(roomState?.sharedArtifacts) ? roomState.sharedArtifacts.slice(-30) : [],
    blockers: blockers.filter((entry: any) => !entry?.resolvedAt).slice(-30),
    plan: Array.isArray(roomState?.plan) ? roomState.plan.slice(-80) : [],
    recentEvents: messages.slice(-80),
  };
}

router.get('/api/teams/:id/room-state', (req, res) => {
  try {
    const team = getManagedTeam(req.params.id);
    if (!team) return res.status(404).json({ success: false, error: 'Team not found' });
    res.json({ success: true, roomState: buildTeamRoomStateView(getTeamRoomState(team.id)) });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/api/teams/:id/chat', (req, res) => {
  try {
    const team = getManagedTeam(req.params.id);
    if (!team) return res.status(404).json({ success: false, error: 'Team not found' });
    if (req.body?.sessionId) {
      _bindTeamNotificationTargetFromSession(team.id, String(req.body.sessionId), 'api_team_trigger_review');
    }
    const limit = Math.min(500, Number(req.query.limit) || 100);
    res.json({ success: true, messages: (team.teamChat || []).slice(-limit) });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/api/teams/:id/chat', async (req, res) => {
  try {
    const team = getManagedTeam(req.params.id);
    if (!team) return res.status(404).json({ success: false, error: 'Team not found' });
    const content = String(req.body?.message || '').trim();
    if (!content) return res.status(400).json({ success: false, error: 'message is required' });
    const attachmentContext = await getAttachmentContext().buildAttachmentRuntimeContext(req.body?.attachmentPreviews);
    const routeTarget = resolveTeamChatRouteTarget(team, content, req.body || {});
    if (routeTarget.type === 'member') {
      if (!routeTarget.targetId || !team.subagentIds.includes(routeTarget.targetId)) {
        return res.status(400).json({ success: false, error: 'Target subagent is not a member of this team' });
      }
      if (team.agentPauseStates?.[routeTarget.targetId]?.paused === true) {
        return res.status(409).json({ success: false, error: `${routeTarget.targetLabel || routeTarget.targetId} is paused.` });
      }
    }
    const recoveryTask = findRecoveryTaskForTeamChatTarget(
      req.params.id,
      routeTarget.type,
      routeTarget.targetId,
    );
    if (recoveryTask) {
      const recovery = await handleTaskRecoveryMessage(
        recoveryTask.id,
        getAttachmentContext().appendAttachmentContextToMessage(routeTarget.routedMessage || content, attachmentContext.block),
        {
          sourceSessionId: req.params.id,
          source: 'team_chat',
        },
      );
      if (recovery.handled) {
        return res.json({
          success: true,
          recovery: true,
          taskId: recoveryTask.id,
          resumed: recovery.resumed,
          action: recovery.action,
          reply: recovery.reply,
          target: routeTarget,
        });
      }
    }
    const directThread = routeTarget.type === 'manager'
      ? getOrCreateTeamDirectThread(req.params.id, 'manager', 'manager', routeTarget.targetLabel || 'manager')
      : routeTarget.type === 'member' && routeTarget.targetId
        ? getOrCreateTeamDirectThread(req.params.id, 'member', routeTarget.targetId, routeTarget.targetLabel || routeTarget.targetId)
        : null;

    // Post user message to chat
    const userMsg = appendTeamChat(req.params.id, {
      from: 'user',
      fromName: 'You',
      content,
      threadId: String(directThread?.id || '').trim() || undefined,
      metadata: {
        targetType: routeTarget.type,
        targetId: routeTarget.targetId,
        targetLabel: routeTarget.targetLabel,
        attachmentPreviews: Array.isArray(req.body?.attachmentPreviews) ? req.body.attachmentPreviews : undefined,
      },
    });

    broadcastTeamEvent({ type: 'team_chat_message', teamId: req.params.id, teamName: team.name, chatMessage: userMsg, text: userMsg?.content || '' });
    res.json({ success: true, message: userMsg, target: routeTarget });

    if (routeTarget.type === 'team') {
      const broadcastText = getAttachmentContext().appendAttachmentContextToMessage(routeTarget.routedMessage || content, attachmentContext.block);
      void (async () => {
        const delivery = await deliverTeamBroadcastToMembers(req.params.id, team, broadcastText);
        const managerPrompt = buildPostTeamBroadcastManagerPrompt(
          broadcastText,
          delivery.deliveredCount,
          delivery.completedCount,
        );
        await handleManagerConversation(req.params.id, managerPrompt, broadcastTeamEvent, false, {
          attachments: attachmentContext.visionAttachments,
        });
      })().catch(err =>
        console.error('[Teams] Team broadcast flow failed:', err.message)
      );
      return;
    }

    if (routeTarget.type === 'manager') {
      handleManagerConversation(
        req.params.id,
        getAttachmentContext().appendAttachmentContextToMessage(routeTarget.routedMessage || content, attachmentContext.block),
        broadcastTeamEvent,
        false,
        {
          sessionIdOverride: String(directThread?.sessionId || '').trim() || undefined,
          threadId: String(directThread?.id || '').trim() || undefined,
          replyTargetType: 'user',
          replyTargetId: 'user',
          replyTargetLabel: 'You',
          attachments: attachmentContext.visionAttachments,
        },
      ).catch(err =>
        console.error('[Teams] Manager direct conversation failed:', err.message)
      );
      return;
    }

    if (routeTarget.type === 'member' && routeTarget.targetId) {
      if (directThread) {
        enqueueTeamDirectThreadUserMessage(
          req.params.id,
          'member',
          routeTarget.targetId,
          routeTarget.targetLabel || routeTarget.targetId,
          getAttachmentContext().appendAttachmentContextToMessage(routeTarget.routedMessage || content, attachmentContext.block),
          userMsg?.id,
        );
        scheduleTeamMemberDirectWake(req.params.id, routeTarget.targetId, String(directThread.id || '').trim(), {
          reason: 'The team owner sent you a direct message in the team chat.',
        });
      } else {
        queueAgentMessage(
          req.params.id,
          routeTarget.targetId,
          getAttachmentContext().appendAttachmentContextToMessage(
            `[From Team Owner${routeTarget.targetLabel ? ` via @${routeTarget.targetLabel}` : ''}] ${routeTarget.routedMessage || content}`,
            attachmentContext.block,
          ),
        );
        scheduleTeamMemberAutoWake(req.params.id, routeTarget.targetId, {
          reason: 'The team owner addressed you directly in the room.',
          source: 'manager_message',
        });
      }
    }
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

function _buildTeamDispatchContext(team: any, extraContext?: string): string {
  const parts: string[] = [];
  const extra = String(extraContext || '').trim();
  if (extra) parts.push(extra);
  const shared = team ? buildTeamContextRuntimeBlock(team) : '';
  if (shared) parts.push(shared);
  return parts.join('\n\n').trim();
}

function _buildTeamStartKickoffPrompt(team: any, requestedTask?: string): string {
  const purpose = String(
    team?.purpose
    || team?.mission
    || team?.teamContext
    || team?.description
    || '(no purpose set)',
  ).trim();
  const requested = String(requestedTask || '').trim();
  const runTask = (!requested || /^n\/?a$/i.test(requested)) ? 'N/A' : requested;

  return [
    `[TEAM SESSION STARTED by team owner]`,
    ``,
    `Read the team purpose and current task, then decide which subagents should run now and with what instructions.`,
    `Do NOT launch every subagent by default. Dispatch only the right agents for this run.`,
    ``,
    `Team purpose: ${purpose}`,
    `Current task: ${runTask}`,
    ``,
    `Review what has already been done (team chat + memory files), identify next steps,`,
    `and begin dispatching agents to make concrete progress.`,
    `Work autonomously - dispatch agents, review results, and continue until progress is made`,
    `or you need to ask the team owner a question.`,
  ].join('\n');
}

router.post('/api/teams/:id/dispatch', async (req, res) => {
  try {
    const team = getManagedTeam(req.params.id);
    if (!team) return res.status(404).json({ success: false, error: 'Team not found' });
    if (team.manager?.paused === true) {
      return res.status(409).json({ success: false, error: 'Team is paused. Resume the team before dispatching tasks.' });
    }
    const { agentId, task, context } = req.body;
    if (!agentId || !task) return res.status(400).json({ success: false, error: 'agentId and task are required' });
    if (String(team.managerAgentId || '').trim() === String(agentId).trim() || (getAgentById(agentId) as any)?.isTeamManager === true) {
      return res.status(409).json({
        success: false,
        error: 'This agent is the team manager. Use the manager trigger/start route instead of dispatching the manager as a member.',
      });
    }
    if (!team.subagentIds.includes(agentId)) return res.status(403).json({ success: false, error: 'Agent is not a member of this team' });

    // Log it in team chat
    const dispatchChatMsg = appendTeamChat(req.params.id, {
      from: 'manager',
      fromName: 'Manager',
      content: `Dispatched one-off task to ${agentId}: ${String(task)}`,
    });
    broadcastTeamEvent({
      type: 'team_chat_message',
      teamId: req.params.id,
      teamName: team.name,
      chatMessage: dispatchChatMsg,
      text: dispatchChatMsg?.content || '',
    });

    broadcastTeamEvent({ type: 'team_dispatch', teamId: req.params.id, teamName: team.name, agentId, task: String(task) });

    // Run the agent via handleChat — same pipeline as scheduled tasks (full context, all tools)
    (async () => {
      try {
        const mergedContext = _buildTeamDispatchContext(team, context ? String(context) : undefined);
        const { buildTeamDispatchTask } = getTeamDispatchRuntime();
        const dispatchPrompt = buildTeamDispatchTask({
          agentId: String(agentId),
          task: String(task),
          teamId: req.params.id,
          context: mergedContext || undefined,
        });
        const startedAt = Date.now();
        const result = await runTeamAgentViaChat(agentId, dispatchPrompt.effectiveTask, req.params.id);
        const finishedAt = Date.now();
        recordAgentRun({
          agentId, agentName: result.agentName, trigger: 'team_dispatch', taskId: result.taskId,
          success: result.success, startedAt, finishedAt,
          durationMs: result.durationMs, stepCount: result.stepCount,
          error: result.error, resultPreview: result.success ? String(result.result || '') : undefined,
        });
        const resultChatMsg = appendTeamChat(req.params.id, {
          from: 'subagent',
          fromName: result.agentName || agentId,
          fromAgentId: agentId,
          content: result.success
            ? `Task complete: ${String(result.result || '')}`
            : `Task failed: ${result.error || 'unknown error'}`,
          metadata: {
            agentId,
            runSuccess: result.success,
            taskId: result.taskId,
            stepCount: result.stepCount,
            durationMs: result.durationMs,
            thinking: result.thinking,
            processEntries: result.processEntries,
            liveTraceEntries: result.liveTraceEntries,
          },
        });
        broadcastTeamEvent({
          type: 'team_chat_message',
          teamId: req.params.id,
          teamName: team.name,
          chatMessage: resultChatMsg,
          text: resultChatMsg?.content || '',
        });
        routeTeamEvent({
          type: result.success ? 'member_completed_task' : 'member_failed_task',
          teamId: req.params.id,
          agentId,
          agentName: result.agentName,
          task: String(task),
          resultSummary: String(result.result || '').trim(),
          error: result.error,
          warning: result.warning,
          taskId: result.taskId,
          stepCount: result.stepCount,
          durationMs: result.durationMs,
          source: 'api_team_dispatch_background',
        });
        broadcastTeamEvent({
          type: 'team_dispatch_complete', teamId: req.params.id,
          teamName: team.name,
          agentId,
          agentName: result.agentName,
          taskId: result.taskId,
          success: result.success,
          durationMs: result.durationMs,
          stepCount: result.stepCount,
          resultPreview: String(result.result || result.error || ''),
        });
        await verifySubagentResult(
          req.params.id,
          String(agentId),
          String(task),
          result.success ? String(result.result || '') : `Task failed: ${result.error || 'unknown error'}`,
          broadcastTeamEvent,
        );
      } catch (err: any) {
        const failedChatMsg = appendTeamChat(req.params.id, {
          from: 'subagent', fromName: agentId, fromAgentId: agentId,
          content: `Dispatch failed: ${err.message}`,
        });
        broadcastTeamEvent({
          type: 'team_chat_message',
          teamId: req.params.id,
          teamName: team.name,
          chatMessage: failedChatMsg,
          text: failedChatMsg?.content || '',
        });
      }
    })();

    res.json({ success: true, message: 'Task dispatched - results will appear in team chat' });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/api/teams/:id/manager/trigger', async (req, res) => {
  try {
    const team = getManagedTeam(req.params.id);
    if (!team) return res.status(404).json({ success: false, error: 'Team not found' });
    if (team.manager?.paused === true) {
      return res.status(409).json({ success: false, error: 'Team is paused. Resume the team before triggering review.' });
    }
    const result = await triggerManagerReview(req.params.id, broadcastTeamEvent);
    res.json({ success: true, result });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/teams/:id/start
// Kicks off the coordinator for a team session. Auto-resumes if paused.
// The coordinator reviews team state and begins dispatching agents toward the goal.
router.post('/api/teams/:id/start', async (req, res) => {
  try {
    const teamId = req.params.id;
    const team = getManagedTeam(teamId);
    if (!team) return res.status(404).json({ success: false, error: 'Team not found' });
    const requestedTaskRaw = String(req.body?.task || '').trim().slice(0, 2000);
    const requestedTask = (!requestedTaskRaw || /^n\/?a$/i.test(requestedTaskRaw)) ? 'N/A' : requestedTaskRaw;

    // Auto-resume if paused
    if (team.manager?.paused === true) {
      _resumeManagedTeamInternal(teamId);
    }
    const startTeam = getManagedTeam(teamId);
    if (startTeam) {
      startTeam.manager = {
        ...(startTeam.manager as any),
        runAbortRequestedAt: undefined,
        runAbortReason: undefined,
      } as any;
      saveManagedTeam(startTeam);
    }

    res.json({ success: true });

    // Post session-start notice to team chat
    const chatMsg = appendTeamChat(teamId, {
      from: 'user',
      fromName: 'Team Owner',
      content: `Session started (task: ${requestedTask})`,
    });
    broadcastTeamEvent({ type: 'team_chat_message', teamId, teamName: team.name, chatMessage: chatMsg, text: chatMsg?.content || '' });

    // Build kickoff prompt for coordinator (purpose + optional task aware)
    const kickoffPrompt = _buildTeamStartKickoffPrompt(team, requestedTask);

    // Fire coordinator (async after response sent) - autoContinue=true for autonomous loop
    handleManagerConversation(teamId, kickoffPrompt, broadcastTeamEvent, true).catch((err: any) =>
      console.error('[Teams] Start coordinator failed:', err.message)
    );
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/teams/:id/run-all
// Legacy alias: preserved for older UI callers.
// Runs now go through manager/coordinator orchestration (purpose/task-aware), not fan-out.
router.post('/api/teams/:id/run-all', async (req, res) => {
  try {
    const teamId = req.params.id;
    const team = getManagedTeam(teamId);
    if (!team) return res.status(404).json({ success: false, error: 'Team not found' });
    const requestedTaskRaw = String(req.body?.task || '').trim().slice(0, 2000);
    const requestedTask = (!requestedTaskRaw || /^n\/?a$/i.test(requestedTaskRaw)) ? 'N/A' : requestedTaskRaw;

    // Auto-resume if paused (same behavior as /start)
    if (team.manager?.paused === true) {
      _resumeManagedTeamInternal(teamId);
    }
    const startTeam = getManagedTeam(teamId);
    if (startTeam) {
      startTeam.manager = {
        ...(startTeam.manager as any),
        runAbortRequestedAt: undefined,
        runAbortReason: undefined,
      } as any;
      saveManagedTeam(startTeam);
    }

    res.json({ success: true, message: 'Manager-coordinated run started' });

    const chatMsg = appendTeamChat(teamId, {
      from: 'user',
      fromName: 'Team Owner',
      content: `Run requested (task: ${requestedTask})`,
    });
    broadcastTeamEvent({ type: 'team_chat_message', teamId, teamName: team.name, chatMessage: chatMsg, text: chatMsg?.content || '' });

    const kickoffPrompt = _buildTeamStartKickoffPrompt(team, requestedTask);
    handleManagerConversation(teamId, kickoffPrompt, broadcastTeamEvent, true).catch((err: any) =>
      console.error('[Teams] Legacy run-all -> coordinator start failed:', err.message)
    );
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/teams/:id/events  — live SSE stream for a single team
// GET /api/teams/events       — global stream for all teams (teamId='*')
router.get('/api/teams/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  res.write(': connected\n\n');
  const heartbeat = setInterval(() => { try { res.write(':ping\n\n'); } catch {} }, 15000);
  const send = (data: object) => {
    try { res.write(`data: ${JSON.stringify(data)}\n\n`); } catch {}
  };
  addTeamSseClient('*', send);
  req.on('close', () => { clearInterval(heartbeat); removeTeamSseClient('*', send); });
});

router.get('/api/teams/:id/events', (req, res) => {
  const team = getManagedTeam(req.params.id);
  if (!team) { res.status(404).json({ success: false, error: 'Team not found' }); return; }
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  // Send initial state snapshot so the UI doesn't need a separate fetch
  res.write(`data: ${JSON.stringify({ type: 'team_snapshot', teamId: team.id, team })}\n\n`);
  const heartbeat = setInterval(() => { try { res.write(':ping\n\n'); } catch {} }, 15000);
  const send = (data: object) => {
    try { res.write(`data: ${JSON.stringify(data)}\n\n`); } catch {}
  };
  addTeamSseClient(req.params.id, send);
  req.on('close', () => { clearInterval(heartbeat); removeTeamSseClient(req.params.id, send); });
});

router.post('/api/teams/:id/changes/:changeId/apply', async (req, res) => {
  try {
    const team = getManagedTeam(req.params.id);
    if (!team) return res.status(404).json({ success: false, error: 'Team not found' });
    const pending = team.pendingChanges.find(c => c.id === req.params.changeId);
    if (!pending) return res.status(404).json({ success: false, error: 'Change not found' });
    if (pending.type === 'schedule_one_off') {
      const targetAgentId = String(pending.targetSubagentId || '').trim();
      if (!targetAgentId) {
        return res.status(400).json({ success: false, error: 'schedule_one_off requires targetSubagentId' });
      }
      if (!team.subagentIds.includes(targetAgentId)) {
        return res.status(403).json({ success: false, error: 'Target agent is not a member of this team' });
      }
      const after = pending?.diff?.after;
      const runAtRaw = typeof after === 'object' && after
        ? String((after as any).runAt || (after as any).run_at || '').trim()
        : String(after || '').trim();
      const taskText = typeof after === 'object' && after
        ? String((after as any).task || (after as any).prompt || pending.description || '').trim()
        : String(pending.description || '').trim();
      if (!runAtRaw) {
        return res.status(400).json({ success: false, error: 'schedule_one_off requires diff.after.runAt (ISO datetime)' });
      }
      if (!taskText) {
        return res.status(400).json({ success: false, error: 'schedule_one_off requires diff.after.task' });
      }
      const parsed = new Date(runAtRaw);
      if (!Number.isFinite(parsed.getTime())) {
        return res.status(400).json({ success: false, error: `Invalid runAt value: "${runAtRaw}"` });
      }
      if (parsed.getTime() <= Date.now()) {
        return res.status(400).json({ success: false, error: 'runAt must be in the future' });
      }
      const job = _cronScheduler.createJob({
        name: `Team one-off: ${targetAgentId}`,
        prompt: taskText,
        type: 'one-shot',
        runAt: parsed.toISOString(),
        sessionTarget: 'isolated',
        subagent_id: targetAgentId,
        assignmentTarget: 'team',
        deliverToMainChannel: false,
      } as any);
      appendTeamChat(req.params.id, {
        from: 'manager',
        fromName: 'Manager',
        content: `One-off run scheduled for ${targetAgentId} at ${new Date(job.runAt || parsed.toISOString()).toLocaleString()}.`,
      });
    } else {
      const targetAgentId = String(pending.targetSubagentId || '').trim();
      if (pending.type !== 'modify_context') {
        if (!targetAgentId) {
          return res.status(400).json({ success: false, error: 'Change requires targetSubagentId' });
        }
        if (!team.subagentIds.includes(targetAgentId)) {
          return res.status(403).json({ success: false, error: 'Target agent is not a member of this team' });
        }
      }
      const { applyChangeToAgent } = require('../teams/team-manager-runner');
      const applied = await applyChangeToAgent(pending, req.params.id);
      if (!applied) {
        return res.status(400).json({ success: false, error: 'Change could not be applied (invalid or unsafe)' });
      }
    }
    const change = applyTeamChange(req.params.id, req.params.changeId);
    if (change) {
      const targetAgentId = String(change.targetSubagentId || '').trim();
      const targetName = targetAgentId ? (getAgentById(targetAgentId)?.name || targetAgentId) : 'team';
      appendTeamChat(req.params.id, {
        from: 'user',
        fromName: 'Owner',
        content: `Approved and applied: ${change.description} (target: ${targetName})`,
      });
      appendManagerNote(req.params.id, {
        type: 'decision',
        content: `Owner approved and applied change ${change.id} (${change.type}) for ${targetName}: ${change.description}`,
      });
    }
    res.json({ success: true, change });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/api/teams/:id/changes/:changeId/reject', (req, res) => {
  try {
    const change = rejectTeamChange(req.params.id, req.params.changeId);
    if (!change) return res.status(404).json({ success: false, error: 'Change not found' });
    const targetAgentId = String(change.targetSubagentId || '').trim();
    const targetName = targetAgentId ? (getAgentById(targetAgentId)?.name || targetAgentId) : 'team';
    appendTeamChat(req.params.id, {
      from: 'user',
      fromName: 'Owner',
      content: `Rejected: ${change.description} (target: ${targetName})`,
    });
    appendManagerNote(req.params.id, {
      type: 'decision',
      content: `Owner rejected change ${change.id} (${change.type}) for ${targetName}: ${change.description}`,
    });
    res.json({ success: true, change });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── Scheduler API ────────────────────────────────────────────────────────────────

// ─── Team Workspace API ─────────────────────────────────────────────────────
// GET  /api/teams/:id/workspace         - list workspace files
// GET  /api/teams/:id/workspace/:file   - read a single file
// POST /api/teams/:id/workspace/:file   - write/create a file
// DELETE /api/teams/:id/workspace/:file - delete a file

router.get('/api/teams/:id/workspace', (req, res) => {
  try {
    const team = getManagedTeam(req.params.id);
    if (!team) return res.status(404).json({ success: false, error: 'Team not found' });
    const {
      listWorkspaceFiles,
      listWorkspaceTree,
      ensureTeamWorkspace,
      getTeamWorkspacePath,
    } = require('../teams/team-workspace');
    ensureTeamWorkspace(req.params.id);
    const files = listWorkspaceFiles(req.params.id);
    const tree = listWorkspaceTree(req.params.id);
    res.json({
      success: true,
      files,
      tree,
      workspacePath: getTeamWorkspacePath(req.params.id),
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Resolve a workspace-relative path safely, rejecting traversal outside the
// team workspace root. Returns { wsPath, target, filePath } on success or
// throws an Error.
function _resolveWorkspaceTarget(teamId: string, filenameParam: string, relpathQuery: unknown) {
  const { getTeamWorkspacePath } = require('../teams/team-workspace') as typeof import('../teams/team-workspace');
  const wsPath = getTeamWorkspacePath(teamId);
  const wsResolved = path.resolve(wsPath);
  const relpath = String(relpathQuery || '').trim();
  const target = relpath || path.basename(filenameParam);
  if (!target) throw new Error('Empty path');
  const filePath = path.resolve(wsPath, target);
  if (filePath !== wsResolved && !filePath.startsWith(wsResolved + path.sep)) {
    throw new Error('Path escapes workspace');
  }
  return { wsPath, target: target.replace(/\\/g, '/'), filePath };
}

router.get('/api/teams/:id/workspace/:filename', (req, res) => {
  try {
    const team = getManagedTeam(req.params.id);
    if (!team) return res.status(404).json({ success: false, error: 'Team not found' });
    const { recordFileRead } = require('../teams/team-workspace') as typeof import('../teams/team-workspace');
    const { target, filePath } = _resolveWorkspaceTarget(req.params.id, req.params.filename, req.query.relpath);
    if (!fs.existsSync(filePath)) return res.status(404).json({ success: false, error: 'File not found' });
    const stat = fs.statSync(filePath);
    if (stat.isDirectory()) return res.status(400).json({ success: false, error: 'Target is a directory' });
    if (stat.size > 2 * 1024 * 1024) {
      return res.status(413).json({ success: false, error: 'File too large to serve via API (>2MB)' });
    }
    const fileContent = fs.readFileSync(filePath, 'utf-8');
    const agentId = String(req.query.agentId || '').trim();
    if (agentId) recordFileRead(req.params.id, target, agentId);
    res.json({ success: true, filename: target, content: fileContent, size: stat.size, modifiedAt: stat.mtimeMs });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/api/teams/:id/workspace/:filename', (req, res) => {
  try {
    const team = getManagedTeam(req.params.id);
    if (!team) return res.status(404).json({ success: false, error: 'Team not found' });
    const fileContent = req.body?.content;
    if (fileContent === undefined || fileContent === null) {
      return res.status(400).json({ success: false, error: 'content is required' });
    }
    const { recordFileWrite, ensureTeamWorkspace } = require('../teams/team-workspace') as typeof import('../teams/team-workspace');
    ensureTeamWorkspace(req.params.id);
    const { target, filePath } = _resolveWorkspaceTarget(req.params.id, req.params.filename, req.body?.relpath || req.query.relpath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, String(fileContent), 'utf-8');
    const agentId = String(req.body?.agentId || req.query.agentId || '').trim() || undefined;
    if (agentId) recordFileWrite(req.params.id, target, agentId);
    broadcastTeamEvent({
      type: 'team_workspace_updated',
      teamId: req.params.id,
      teamName: team.name,
      filename: target,
      agentId,
    });
    res.json({ success: true, filename: target, path: filePath });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/api/teams/:id/workspace/:filename', (req, res) => {
  try {
    const team = getManagedTeam(req.params.id);
    if (!team) return res.status(404).json({ success: false, error: 'Team not found' });
    const { target, filePath } = _resolveWorkspaceTarget(req.params.id, req.params.filename, req.query.relpath);
    if (!fs.existsSync(filePath)) return res.status(404).json({ success: false, error: 'File not found' });
    fs.unlinkSync(filePath);
    const safe = target;
    const deleted = true;
    if (!deleted) return res.status(404).json({ success: false, error: 'File not found' });
    broadcastTeamEvent({
      type: 'team_workspace_updated',
      teamId: req.params.id,
      teamName: team.name,
      filename: safe,
      deleted: true,
    });
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/api/teams/:id/workspace/:filename/record-read', (req, res) => {
  try {
    const agentId = String(req.body?.agentId || '').trim();
    if (!agentId) return res.status(400).json({ success: false, error: 'agentId is required' });
    const { recordFileRead } = require('../teams/team-workspace');
    const safe = path.basename(req.params.filename);
    recordFileRead(req.params.id, safe, agentId);
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── Team Workspace API (duplicate block — kept in sync) ────────────────────
function normalizeScheduleSkillIds(value: any): string[] {
  return Array.from(new Set(
    (Array.isArray(value) ? value : [])
      .map((id: any) => String(id || '').trim())
      .filter(Boolean)
  ));
}

function normalizeScheduleContextRefs(value: any, existing: any[] = [], { sanitizeIds = false }: { sanitizeIds?: boolean } = {}): any[] {
  if (!Array.isArray(value)) return [];
  const existingById = new Map((Array.isArray(existing) ? existing : []).map((ref: any) => [String(ref?.id || ''), ref]));
  const now = Date.now();
  return value.map((raw: any) => {
    const title = String(raw?.title || '').trim().slice(0, 160);
    const content = String(raw?.content || '').trim().slice(0, 12000);
    if (!title || !content) return null;
    // Writes keep ids to a safe token (or mint one). Reads return stored ids unchanged so a legacy
    // id stays stable for the per-reference routes; the editors only render ids in escaped attributes.
    // Reads keep the stored id verbatim (no trim), so two ids that differ only by spaces never collide.
    // A write keeps an id that is already stored on this job exactly, so a legacy id is not reminted.
    const rawId = String(raw?.id ?? '');
    const safe = /^[A-Za-z0-9_.:-]{1,100}$/.test(rawId) || existingById.has(rawId);
    const id = rawId.trim() && (safe || !sanitizeIds) ? rawId : `ref_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const prior = existingById.get(id) || {};
    return {
      id,
      title,
      content,
      createdAt: Number(raw?.createdAt || raw?.created_at || prior?.createdAt || now) || now,
      updatedAt: Number(raw?.updatedAt || raw?.updated_at || now) || now,
    };
  }).filter(Boolean);
}

// The schedule_job tool stores prompts uncut. This route used to slice them to
// 2,000 chars, so saving a long job from the desktop or mobile editor silently
// truncated its prompt. Over-limit prompts are now refused, never cut.
const SCHEDULE_PROMPT_MAX_CHARS = 20000;

function scheduleInputError(message: string): Error & { status: number } {
  return Object.assign(new Error(message), { status: 400 });
}

function readSchedulePrompt(value: any): string {
  const text = String(value ?? '');
  if (text.length > SCHEDULE_PROMPT_MAX_CHARS) {
    throw scheduleInputError(`Prompt is ${text.length} characters; the limit is ${SCHEDULE_PROMPT_MAX_CHARS}.`);
  }
  return text;
}

// Over-long context references are refused, not silently cut (the store keeps 160 / 12,000 chars).
// Malformed input is refused too: a non-list used to become [] and erase every saved reference, and an
// entry without a title or text was silently dropped. [] stays the explicit way to clear them.
function checkScheduleContextRefs(value: any): void {
  if (!Array.isArray(value)) throw scheduleInputError('context_refs must be a list of { title, content }.');
  for (const ref of value) {
    if (!String(ref?.title ?? '').trim() || !String(ref?.content ?? '').trim()) throw scheduleInputError('Each context reference needs a title and some text.');
    if (String(ref?.title ?? '').trim().length > 160) throw scheduleInputError('Context reference titles are limited to 160 characters.');
    if (String(ref?.content ?? '').trim().length > 12000) throw scheduleInputError('Context references are limited to 12,000 characters each.');
  }
}

// The context_refs of a POST/PUT body, picked by property presence once (context_refs, else the
// contextReferences alias). A supplied value is validated as is, so null / false / "" are 400, never an
// erase. Not supplied = unchanged (PUT) / none (POST); [] is the explicit clear.
function readScheduleContextRefsInput(body: any): { supplied: boolean; value: any[] } {
  const has = (key: string) => !!body && typeof body === 'object' && Object.prototype.hasOwnProperty.call(body, key);
  const key = has('context_refs') ? 'context_refs' : has('contextReferences') ? 'contextReferences' : '';
  if (!key) return { supplied: false, value: [] };
  const value = body[key];
  checkScheduleContextRefs(value);
  return { supplied: true, value };
}

// The schedule part of a POST/PUT body, or null when none was sent. An empty one (`pattern: ""`,
// `schedule: {}`) is refused: only fields normalizeScheduleSpec reads count (scheduleSpecHasFields,
// shared with the schedule tools), so a typo such as `patern` is refused, not defaulted to 09:00.
function readScheduleSpecInput(body: any): any | null {
  const hasPattern = body?.pattern !== undefined;
  const hasSchedule = body?.schedule !== undefined;
  if (!hasPattern && !hasSchedule) return null;
  const spec = hasSchedule ? body.schedule : { pattern: body.pattern };
  if (!scheduleSpecHasFields(spec)) throw scheduleInputError('The schedule is empty. Send a cron pattern, plain-English text or a one-time run_at.');
  return spec;
}

// Parser failures (bad cron, ISO date as cron, unparseable text, bad run_at) are input errors: 400.
function normalizeScheduleInput(spec: any, timezone: string) {
  try {
    return normalizeScheduleSpec(spec, timezone);
  } catch (err: any) {
    throw scheduleInputError(String(err?.message || err));
  }
}

// A bad timezone is a 400 checked before any side effect (owner runtime creation), on POST and PUT.
function checkScheduleTimezone(timezone: any): void {
  if (timezone === undefined || timezone === null || timezone === '') return;
  const error = validateScheduleTimezone(String(timezone));
  if (error) throw scheduleInputError(error);
}

// A newly supplied one-time run must be in the future (the editors check too, but time can pass in transit).
function checkScheduleRunAt(normalized: { kind: string; runAt?: string } | null): void {
  if (normalized?.kind === 'one-shot' && Date.parse(String(normalized.runAt)) <= Date.now()) {
    throw scheduleInputError('Pick a run time in the future.');
  }
}

// Per-job model route ("provider/model"). Empty = the owner's normal model:
// main chat's model for main-owned jobs, the agent's model for agent jobs.
function readScheduleModel(value: any): string {
  const model = String(value ?? '').trim();
  if (!model) return '';
  if (model.length > 200 || !/^[a-z0-9][a-z0-9_.-]*\/\S+$/i.test(model)) {
    throw scheduleInputError('Model must look like provider/model, for example xai/grok-4.6.');
  }
  return model;
}

/** Run gate from a create/edit body. Absent = unchanged; null = remove; invalid = 400 before any side effect. */
function readSchedulePrecheck(body: any, kind = 'agent'): { supplied: boolean; value: SchedulePrecheck | undefined } {
  if (!Object.prototype.hasOwnProperty.call(body || {}, 'precheck')) return { supplied: false, value: undefined };
  try {
    return { supplied: true, value: normalizeSchedulePrecheck(body.precheck, kind) };
  } catch (err: any) {
    throw scheduleInputError(String(err?.message || err));
  }
}

function serializeSchedule(job: any): any {
  const isEnabled = job.enabled !== false;
  const isPaused  = job.status === 'paused';
  const isQueued  = job.status === 'queued';
  const contextRefs = normalizeScheduleContextRefs(job.context_refs || job.contextReferences);
  return {
    id: job.id,
    name: job.name,
    prompt: job.prompt,
    kind: job.kind === 'script' ? 'script' : 'agent',
    model: String(job.model || '').trim(),
    reasoning_effort: String(job.reasoningEffort || '').trim(),
    precheck: job.precheck || null,
    gate_stats: job.gateStats || null,
    cron: job.schedule,
    run_at: job.runAt,
    timezone: job.tz,
    enabled: isEnabled,
    status: !isEnabled ? 'disabled' : isPaused ? 'paused' : (job.status || 'scheduled'),
    queue_reason: isQueued ? String(job.queueReason || '').trim().slice(0, 200) : '',
    next_run: job.nextRun,
    last_run: job.lastRun,
    last_result: (job.lastResult || '').slice(0, 200),
    last_duration: job.lastDuration,
    last_error: /^\s*ERROR:/i.test(String(job.lastResult || '')) ? String(job.lastResult || '').replace(/^\s*ERROR:\s*/i, '').slice(0, 300) : '',
    consecutive_errors: Number(job.consecutiveErrors || 0),
    paused_reason: job.pausedReason || '',
    session_target: job.sessionTarget || 'isolated',
    last_output_session_id: job.lastOutputSessionId || '',
    delivery_channel: job.delivery || 'web',
    subagent_id: job.subagent_id || '',
    team_id: job.team_id || '',
    assignment_target: job.assignmentTarget || (job.team_id ? 'team' : (job.subagent_id ? 'subagent' : 'main')),
    deliver_to_main_channel: job.deliverToMainChannel === true,
    preview_only: job.previewOnly === true,
    skillIds: normalizeScheduleSkillIds(job.skillIds),
    context_refs: contextRefs,
    contextReferences: contextRefs,
  };
}

router.get('/api/schedules', (_req, res) => {
  const jobs = _cronScheduler.getJobs();
  res.json({
    success: true,
    schedules: jobs.map((job: any) => serializeSchedule(job)),
  });
});

router.post('/api/schedules', (req: any, res: any) => {
  const { name, pattern, prompt, timezone, delivery_channel, confirm, subagent_id, team_id } = req.body;
  
  // Require confirmation for create
  if (confirm !== true) {
    return res.json({
      success: false,
      needs_confirmation: true,
      error: 'This action requires explicit confirmation. Set confirm: true to proceed.',
    });
  }
  
  if (!name || !prompt) {
    return res.json({ success: false, error: 'name and prompt are required' });
  }
  
  try {
    const scheduleName = String(name).slice(0, 100);
    const promptText = readSchedulePrompt(prompt);
    const scheduleModel = readScheduleModel(req.body?.model);
    // A reasoning level is only kept together with a model it belongs to (400 otherwise).
    const scheduleReasoning = checkScheduleReasoning(req.body?.reasoning_effort, scheduleModel);
    checkScheduleTimezone(timezone);
    const selectedTeamId = String(team_id || '').trim();
    if (selectedTeamId && !getManagedTeam(selectedTeamId)) {
      return res.status(404).json({ success: false, error: `Team not found: ${selectedTeamId}` });
    }
    const selectedSubagentId = selectedTeamId ? '' : String(subagent_id || '').trim();
    // No silent default: a create without a schedule used to become daily at 09:00.
    const scheduleSpec = readScheduleSpecInput(req.body);
    if (!scheduleSpec) throw scheduleInputError('A schedule (pattern or schedule) is required.');
    const contextRefsInput = readScheduleContextRefsInput(req.body);

    const normalizedSchedule = normalizeScheduleInput(scheduleSpec, timezone || 'UTC');
    checkScheduleRunAt(normalizedSchedule);
    const schedulePrecheck = readSchedulePrecheck(req.body);

    const job = _cronScheduler.createJob({
      name: scheduleName,
      prompt: promptText,
      type: normalizedSchedule.kind === 'one-shot' ? 'one-shot' : 'recurring',
      schedule: normalizedSchedule.kind === 'recurring' ? normalizedSchedule.cron : null,
      runAt: normalizedSchedule.kind === 'one-shot' ? normalizedSchedule.runAt : null,
      tz: timezone || 'UTC',
      delivery: 'web',
      ...(scheduleModel ? { model: scheduleModel } : {}),
      ...(scheduleReasoning ? { reasoningEffort: scheduleReasoning } : {}),
      ...(selectedSubagentId ? { subagent_id: selectedSubagentId } : {}),
      ...(selectedTeamId ? { team_id: selectedTeamId } : {}),
      assignmentTarget: selectedTeamId ? 'team' : (selectedSubagentId ? 'subagent' : 'main'),
      deliverToMainChannel: !selectedTeamId && !selectedSubagentId,
      enabled: req.body?.enabled !== false,
      skillIds: normalizeScheduleSkillIds(req.body?.skillIds),
      context_refs: normalizeScheduleContextRefs(contextRefsInput.value, [], { sanitizeIds: true }),
      previewOnly: req.body?.previewOnly === true || req.body?.preview_only === true,
      ...(schedulePrecheck.value ? { precheck: schedulePrecheck.value } : {}),
    } as any);

    const ownerAgent = selectedTeamId
      ? { agentId: '', created: false }
      : selectedSubagentId
      ? { agentId: selectedSubagentId, created: false }
      : { agentId: 'main', created: false };
    if (selectedSubagentId) {
      ensureScheduleRuntimeForAgent(selectedSubagentId, {
        scheduleId: job.id,
        scheduleName,
        prompt: promptText,
      });
    }
    if (!selectedTeamId && !selectedSubagentId) {
      _cronScheduler.updateJob(job.id, {
        subagent_id: null,
        assignmentTarget: 'main',
        deliverToMainChannel: true,
      } as any);
      job.subagent_id = undefined;
      (job as any).assignmentTarget = 'main';
      (job as any).deliverToMainChannel = true;
    }
    
    res.json({
      success: true,
      job: {
        id: job.id,
        name: job.name,
        status: 'active',
        next_run: job.nextRun,
        subagent_id: job.subagent_id || '',
        team_id: job.team_id || '',
        skillIds: normalizeScheduleSkillIds((job as any).skillIds),
        context_refs: normalizeScheduleContextRefs((job as any).context_refs || (job as any).contextReferences),
        schedule_owner_created: ownerAgent.created,
      },
    });
  } catch (err: any) {
    res.status(err?.status === 400 ? 400 : 200).json({ success: false, error: err.message });
  }
});

router.put('/api/schedules/:id', (req: any, res: any) => {
  const { name, pattern, prompt, timezone, delivery_channel, confirm, subagent_id, team_id } = req.body;
  
  if (confirm !== true) {
    return res.json({
      success: false,
      needs_confirmation: true,
      error: 'This action requires explicit confirmation. Set confirm: true to proceed.',
    });
  }
  
	  try {
      const existing = _cronScheduler.getJobStatus(req.params.id)?.job;
      // An editor left open on a deleted job must not fall through to a create or a silent no-op.
      if (!existing) return res.status(404).json({ success: false, error: 'Schedule not found. It may have been deleted.' });
      // Validate before any side effect (owner runtime creation below).
      const promptText = prompt ? readSchedulePrompt(prompt) : '';
      const hasModel = Object.prototype.hasOwnProperty.call(req.body || {}, 'model');
      const scheduleModel = hasModel ? readScheduleModel(req.body.model) : '';
      // Checked against the model the job will have after this edit. Omitted = unchanged, except that
      // updateJob drops a stored level the new model does not offer.
      const hasReasoning = Object.prototype.hasOwnProperty.call(req.body || {}, 'reasoning_effort');
      const scheduleReasoning = hasReasoning
        ? checkScheduleReasoning(req.body.reasoning_effort, hasModel ? scheduleModel : existing.model)
        : '';
      checkScheduleTimezone(timezone);
      const contextRefsInput = readScheduleContextRefsInput(req.body);
      const schedulePrecheck = readSchedulePrecheck(req.body, existing.kind || 'agent');
      const scheduleSpec = readScheduleSpecInput(req.body);
      const hasPattern = scheduleSpec !== null;
      const normalizedSchedule = hasPattern
        ? normalizeScheduleInput(scheduleSpec, timezone || existing?.tz || 'UTC')
        : null;
      checkScheduleRunAt(normalizedSchedule);
      const hasIncomingTeam = Object.prototype.hasOwnProperty.call(req.body || {}, 'team_id');
      const incomingTeamId = hasIncomingTeam ? String(team_id || '').trim() : String(existing?.team_id || '').trim();
      if (incomingTeamId && !getManagedTeam(incomingTeamId)) {
        return res.status(404).json({ success: false, error: `Team not found: ${incomingTeamId}` });
      }
      const hasIncomingSubagent = Object.prototype.hasOwnProperty.call(req.body || {}, 'subagent_id');
      const incomingSubagentId = hasIncomingSubagent
        ? (incomingTeamId ? '' : String(subagent_id || '').trim())
        : String(existing?.subagent_id || '').trim();
      const assignmentTarget = incomingTeamId
        ? 'team'
        : hasIncomingSubagent
        ? (incomingSubagentId ? 'subagent' : 'main')
        : String(existing?.assignmentTarget || '').trim() || (existing?.deliverToMainChannel === true ? 'main' : (incomingSubagentId ? 'subagent' : 'main'));
      const deliverToMainChannel = incomingTeamId
        ? false
        : hasIncomingSubagent
        ? !incomingSubagentId
        : existing?.deliverToMainChannel === true;
      const effectivePrompt = promptText || String(existing?.prompt || '');
      const effectiveName = name ? String(name).slice(0, 100) : String(existing?.name || 'Scheduled Job');
      const ownerAgent = incomingTeamId
        ? { agentId: '', created: false }
        : incomingSubagentId
        ? { agentId: incomingSubagentId, created: false }
        : { agentId: 'main', created: false };
      if (incomingSubagentId) {
        ensureScheduleRuntimeForAgent(incomingSubagentId, {
          scheduleId: req.params.id,
          scheduleName: effectiveName,
          prompt: effectivePrompt,
        });
      }

      // Routing is only rewritten when the request names an owner; an edit that omits both keeps
      // subagent_id, team_id, assignmentTarget and deliverToMainChannel exactly as stored.
      const ownerSupplied = hasIncomingTeam || hasIncomingSubagent;
      const hasSkillIds = Object.prototype.hasOwnProperty.call(req.body || {}, 'skillIds');
      const hasPreviewOnly = Object.prototype.hasOwnProperty.call(req.body || {}, 'previewOnly')
        || Object.prototype.hasOwnProperty.call(req.body || {}, 'preview_only');

	    const updates: any = {
	      name: name ? String(name).slice(0, 100) : undefined,
	      prompt: promptText || undefined,
        type: normalizedSchedule ? (normalizedSchedule.kind === 'one-shot' ? 'one-shot' : 'recurring') : undefined,
	      // Only an actual pattern edit touches schedule/runAt; a switch clears the other kind explicitly.
	      schedule: hasPattern ? (normalizedSchedule?.kind === 'recurring' ? normalizedSchedule.cron : null) : undefined,
	      runAt: hasPattern ? (normalizedSchedule?.kind === 'one-shot' ? normalizedSchedule.runAt : null) : undefined,
        tz: timezone || undefined,
        // undefined = not supplied (scheduler ignores it, so ordinary edits never clear route fields).
        // null = explicit unassignment of the pointer.
        subagent_id: !ownerSupplied ? undefined : (incomingTeamId || !incomingSubagentId ? null : ownerAgent.agentId),
        team_id: !ownerSupplied ? undefined : (incomingTeamId || null),
        assignmentTarget: ownerSupplied ? assignmentTarget : undefined,
        deliverToMainChannel: ownerSupplied ? deliverToMainChannel : undefined,
        skillIds: hasSkillIds ? normalizeScheduleSkillIds(req.body.skillIds) : undefined,
        context_refs: contextRefsInput.supplied
          ? normalizeScheduleContextRefs(contextRefsInput.value, existing?.context_refs || existing?.contextReferences, { sanitizeIds: true })
          : undefined,
	      previewOnly: hasPreviewOnly ? (req.body.previewOnly === true || req.body.preview_only === true) : undefined,
	    };
	    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'enabled')) {
	      updates.enabled = req.body.enabled === true;
	      if (updates.enabled) updates.status = 'scheduled';
	    } else if (normalizedSchedule?.kind === 'one-shot' && existing.type === 'one-shot' && existing.status === 'completed') {
	      // A new future time on a finished one-time job means "run it again". updateJob only rearms a
	      // completed one-shot when the same update enables it together with the new runAt.
	      updates.enabled = true;
	    }
	    const partial: any = Object.fromEntries(Object.entries(updates).filter(([, value]) => value !== undefined));
	    // An explicit empty model clears the override (updateJob deletes keys set to undefined).
	    if (hasModel) partial.model = scheduleModel || undefined;
	    if (hasReasoning) partial.reasoningEffort = scheduleReasoning || undefined;
	    if (schedulePrecheck.supplied) partial.precheck = schedulePrecheck.value || null; // null removes the gate
	    const job = _cronScheduler.updateJob(req.params.id, partial);
    
    res.json({ success: true, job });
  } catch (err: any) {
    res.status(err?.status === 400 || /invalid (cron|timezone)|never fires/i.test(String(err?.message || '')) ? 400 : 200)
      .json({ success: false, error: err.message });
  }
});

router.delete('/api/schedules/:id', (req: any, res: any) => {
  const { confirm } = req.body;
  
  if (confirm !== true) {
    return res.json({
      success: false,
      needs_confirmation: true,
      error: 'This action requires explicit confirmation. Set confirm: true to proceed.',
    });
  }
  
  try {
    _cronScheduler.deleteJob(req.params.id);
    res.json({ success: true });
  } catch (err: any) {
    res.json({ success: false, error: err.message });
  }
});

router.patch('/api/schedules/:id', (req: any, res: any) => {
  const { status, enabled } = req.body;
  try {
    const updates: Record<string, any> = {};
    if (status   !== undefined) updates.status  = status;
    if (enabled  !== undefined) {
      updates.enabled = !!enabled;
      // When re-enabling, reset status to scheduled so it fires again
      if (enabled && status === undefined) updates.status = 'scheduled';
    }
    const job = _cronScheduler.updateJob(req.params.id, updates);
    res.json({ success: true, job });
  } catch (err: any) {
    res.json({ success: false, error: err.message });
  }
});

router.post('/api/schedules/:id/run', (req: any, res: any) => {
  try {
    const status = _cronScheduler.getJobStatus(req.params.id);
    const job = status?.job;
    if (!job) {
      return res.status(404).json({ success: false, error: 'Schedule not found' });
    }
    if (job.type === 'heartbeat') {
      return res.status(400).json({ success: false, error: 'Legacy heartbeat schedules cannot be run manually.' });
    }
    if (job.status === 'running') {
      return res.status(409).json({ success: false, error: 'Schedule is already running.' });
    }

    const runPromise = _cronScheduler.runJobNow(req.params.id);
    runPromise.catch((err: any) => {
      console.error(`[Schedules] Run-now failed for ${req.params.id}:`, err?.message || err);
    });
    // runJobNow queues or admits synchronously, so the projection read here reflects the call.
    const after = _cronScheduler.getJobStatus(req.params.id)?.job;
    if (after?.status === 'paused' && after.pausedReason === 'configuration_error') {
      return res.status(409).json({ success: false, error: 'Schedule owner could not be prepared; the schedule is paused for configuration review.', jobId: job.id, jobName: job.name, status: 'paused' });
    }
    const queued = after?.status === 'queued';
    const runStatus = queued ? 'queued' : after?.status === 'running' ? 'running' : 'requested';
    res.json({
      success: true,
      message: queued ? 'Schedule queued' : 'Schedule triggered',
      jobId: job.id,
      jobName: job.name,
      status: runStatus,
      queued,
      queueReason: queued ? String(after?.queueReason || '') : '',
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── Brain API ─────────────────────────────────────────────────────────────────

type BrainPulseCard = {
  title: string;
  body: string;
  prompt: string;
  kind: 'authored' | 'wonder' | 'opportunity' | 'improvement';
  source: string;
  sourcePath: string;
};

function cleanBrainPulseText(value: unknown, maxLength = 140): string {
  const text = String(value || '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length <= maxLength) return text;
  const clipped = text.slice(0, Math.max(0, maxLength - 3)).trimEnd();
  return `${clipped}...`;
}

function splitBrainMarkdownRow(line: string): string[] {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) return [];
  return trimmed
    .slice(1, -1)
    .split('|')
    .map((cell) => cleanBrainPulseText(cell, 220));
}

function extractBrainThoughtSection(markdown: string, headingPattern: RegExp): string {
  const heading = markdown.match(headingPattern);
  if (!heading || heading.index === undefined) return '';
  const start = heading.index + heading[0].length;
  const rest = markdown.slice(start);
  const next = rest.search(/\n##\s+/);
  return next >= 0 ? rest.slice(0, next) : rest;
}

function normalizeAuthoredBrainPulseCard(card: unknown, source: string, sourcePath: string): BrainPulseCard | null {
  if (!card || typeof card !== 'object') return null;
  const raw = card as Record<string, unknown>;
  const title = cleanBrainPulseText(raw.title, 52);
  const body = cleanBrainPulseText(raw.body, 90);
  const prompt = cleanBrainPulseText(raw.prompt, 520);
  if (!title || !body || !prompt) return null;
  return {
    title,
    body,
    prompt,
    kind: 'authored',
    source,
    sourcePath,
  };
}

function extractAuthoredBrainPulseCardsFromThought(file: string, markdown: string): BrainPulseCard[] {
  const { source, sourcePath } = makeBrainPulseSource(file);
  const section = extractBrainThoughtSection(markdown, /\n##\s+Pulse Cards\b[^\n]*\n/i);
  if (!section) return [];

  const fenced = section.match(/```json\s*([\s\S]*?)```/i) || section.match(/```\s*([\s\S]*?)```/i);
  const rawJson = fenced?.[1]?.trim() || section.trim();
  if (!rawJson) return [];

  try {
    const parsed = JSON.parse(rawJson);
    const values = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.cards) ? parsed.cards : [];
    return values
      .map((card: unknown) => normalizeAuthoredBrainPulseCard(card, source, sourcePath))
      .filter((card: BrainPulseCard | null): card is BrainPulseCard => !!card)
      .slice(0, 3);
  } catch {
    return [];
  }
}

function listRecentBrainThoughtFiles(limit = 8): string[] {
  const thoughtsDir = path.join(getBrainDir(), 'thoughts');
  if (!fs.existsSync(thoughtsDir)) return [];

  const files: Array<{ file: string; sortKey: string; mtimeMs: number }> = [];
  for (const dateEntry of fs.readdirSync(thoughtsDir, { withFileTypes: true })) {
    if (!dateEntry.isDirectory()) continue;
    const dateDir = path.join(thoughtsDir, dateEntry.name);
    for (const thoughtEntry of fs.readdirSync(dateDir, { withFileTypes: true })) {
      if (!thoughtEntry.isFile() || !thoughtEntry.name.endsWith('-thought.md')) continue;
      const file = path.join(dateDir, thoughtEntry.name);
      let mtimeMs = 0;
      try {
        mtimeMs = fs.statSync(file).mtimeMs;
      } catch {
        mtimeMs = 0;
      }
      files.push({ file, sortKey: `${dateEntry.name}/${thoughtEntry.name}`, mtimeMs });
    }
  }

  return files
    .sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.sortKey.localeCompare(a.sortKey))
    .slice(0, limit)
    .map((entry) => entry.file);
}

function makeBrainPulseSource(file: string): { source: string; sourcePath: string } {
  const brainDir = getBrainDir();
  const sourcePath = path.relative(brainDir, file).replace(/\\/g, '/');
  const source = sourcePath.replace(/^thoughts\//, '').replace(/-thought\.md$/, '');
  return { source, sourcePath };
}

function extractBrainPulseCardsFromThought(file: string, markdown: string): BrainPulseCard[] {
  const { source, sourcePath } = makeBrainPulseSource(file);
  const cards: BrainPulseCard[] = [];
  const joinPrompt = (prefix: string, detail: string): string => {
    const cleaned = cleanBrainPulseText(detail, 260);
    const separator = /[.!?]$/.test(prefix.trim()) ? ' ' : '. ';
    return `${prefix.trim()}${separator}${cleaned}`;
  };

  const opportunitySection = extractBrainThoughtSection(markdown, /\n##\s+F\.\s+Opportunity Seeds\b[^\n]*\n/i);
  for (const row of opportunitySection.split(/\r?\n/).map(splitBrainMarkdownRow)) {
    if (row.length < 2 || /^seed$/i.test(row[0]) || /^-+$/.test(row.join(''))) continue;
    const fullTitle = cleanBrainPulseText(row[0], 140);
    const title = cleanBrainPulseText(fullTitle, 46);
    const body = cleanBrainPulseText(row[1], 90);
    if (!title || !body) continue;
    cards.push({
      title,
      body,
      prompt: `${joinPrompt(`Let's revisit this recent Prometheus thread: ${fullTitle}`, row[1])} First verify what exists now, then suggest the smallest useful next step.`,
      kind: 'opportunity',
      source,
      sourcePath,
    });
  }

  const improvementSection = extractBrainThoughtSection(markdown, /\n##\s+G\.\s+Improvement Candidates\b[^\n]*\n/i);
  for (const row of improvementSection.split(/\r?\n/).map(splitBrainMarkdownRow)) {
    if (row.length < 3 || /^issue$/i.test(row[0]) || /^-+$/.test(row.join(''))) continue;
    const fullTitle = cleanBrainPulseText(row[0], 140);
    const title = cleanBrainPulseText(fullTitle, 46);
    const body = cleanBrainPulseText(`${row[1]} - ${row[2]}`, 90);
    if (!title || !body) continue;
    cards.push({
      title,
      body,
      prompt: `Let's take a closer look at ${fullTitle}${/[.!?]$/.test(fullTitle) ? '' : '.'} Check the current state, then propose the smallest useful next action.`,
      kind: 'improvement',
      source,
      sourcePath,
    });
  }

  const summary = extractBrainThoughtSection(markdown, /\n##\s+Summary\b[^\n]*\n/i);
  const wonderMatches = summary
    .split(/(?=I wonder\s+(?:if|whether|how|what|why|where|when)\s+)/i)
    .map((part) => part.trim())
    .filter((part) => /^I wonder\s+(?:if|whether|how|what|why|where|when)\s+/i.test(part))
    .map((part) => part.split(/\n\s*\n/)[0]);
  for (const match of wonderMatches) {
    const body = cleanBrainPulseText(match.replace(/^I wonder\s+/i, ''), 90);
    if (!body) continue;
    cards.push({
      title: 'Dig Into a Recent Thread',
      body,
      prompt: `Let's dig deeper into this recent Prometheus thread: ${cleanBrainPulseText(match.replace(/^I wonder\s+/i, ''), 260)} Start by checking the current project context, then suggest the best concrete next step.`,
      kind: 'wonder',
      source,
      sourcePath,
    });
  }

  return cards;
}

export function getBrainPulseCards(limit = 3): BrainPulseCard[] {
  const recentFiles = listRecentBrainThoughtFiles(8);
  const seen = new Set<string>();
  const cards: BrainPulseCard[] = [];

  for (const file of recentFiles) {
    let markdown = '';
    try {
      markdown = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const authoredCards = extractAuthoredBrainPulseCardsFromThought(file, markdown);
    if (authoredCards.length) {
      for (const card of authoredCards) {
        const key = `${card.title}:${card.body}:${card.prompt}`.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        cards.push(card);
        if (cards.length >= limit) return cards;
      }
    }
  }

  for (const file of recentFiles) {
    let markdown = '';
    try {
      markdown = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const card of extractBrainPulseCardsFromThought(file, markdown)) {
      const key = `${card.kind}:${card.title}:${card.body}`.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      cards.push(card);
      if (cards.length >= limit) return cards;
    }
  }
  return cards;
}

router.get('/api/brain/status', (_req: any, res: any) => {
  const runner = getBrainRunnerInstance();
  if (!runner) return res.json({ success: false, error: 'Brain runner not initialized' });
  const status = runner.getBrainStatus();
  res.json({
    success: true,
    ...status,
    thoughtModel: status.thoughtModel || '',
    dreamModel: status.dreamModel || '',
  });
});

router.get('/api/brain/usage', (req: any, res: any) => {
  try {
    const rawDays = String(req.query?.days || '').trim().toLowerCase();
    const days = rawDays && rawDays !== 'all'
      ? Math.max(1, Math.min(3650, Number(rawDays) || 30))
      : null;
    const rawJob = String(req.query?.job || '').trim() as BrainJobKind;
    const job = (BRAIN_JOB_KINDS as readonly string[]).includes(rawJob) ? rawJob : undefined;
    const rawLimit = Number(req.query?.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(500, Math.floor(rawLimit)) : 50;
    const snapshot = getBrainUsageSnapshot({
      job,
      sinceMs: days ? Date.now() - days * 24 * 60 * 60 * 1000 : undefined,
      limit,
    });
    res.json({ success: true, days, job: job || null, ...snapshot });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || 'Failed to load Brain usage history' });
  }
});

router.get('/api/brain/pulse-cards', (_req: any, res: any) => {
  try {
    res.json({ success: true, cards: getBrainPulseCards(3) });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || 'Failed to load Brain pulse cards' });
  }
});

router.patch('/api/brain/config', (req: any, res: any) => {
  const runner = getBrainRunnerInstance();
  if (!runner) return res.json({ success: false, error: 'Brain runner not initialized' });
  try {
    const { thoughtEnabled, dreamEnabled, cleanupEnabled, thoughtModel, dreamModel, thoughtReasoning, dreamReasoning } = req.body;
    runner.setConfig({ thoughtEnabled, dreamEnabled, cleanupEnabled, thoughtModel, dreamModel, thoughtReasoning, dreamReasoning });
    res.json({ success: true });
  } catch (err: any) {
    res.status(400).json({ success: false, error: err?.message || 'Invalid brain config' });
  }
});

router.get('/api/teams/:id/chat/stream', (req, res) => {
  const team = getManagedTeam(req.params.id);
  if (!team) return res.status(404).json({ success: false, error: 'Team not found' });
  try {
    pruneTeamChatStreams();
    const after = Math.max(0, Math.floor(Number(req.query.after || 0)) || 0);
    const stream = getTeamChatStream(req.params.id);
    if (req.query.view === 'live-tools') return res.json(agentChatLiveTools(stream, listLiveRuntimes(), r => r.teamId === team.id));
    const events = stream
      ? stream.events
        .filter((frame) => Number(frame.seq || 0) > after)
        .map((frame) => ({
          seq: frame.seq,
          type: frame.type,
          at: frame.at,
          streamId: stream.streamId,
          data: frame.data || {},
        }))
      : [];
    res.json({
      success: true,
      teamId: req.params.id,
      active: !!stream?.active,
      stream: stream ? {
        streamId: stream.streamId,
        active: stream.active,
        startedAt: stream.startedAt,
        updatedAt: stream.updatedAt,
        completedAt: stream.completedAt || null,
        nextSeq: stream.nextSeq,
        firstSeq: stream.events[0]?.seq || 0,
        lastSeq: stream.events[stream.events.length - 1]?.seq || 0,
      } : null,
      events,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: String(err?.message || err) });
  }
});

router.get('/api/schedules/:id/context-refs', (req: any, res: any) => {
  try {
    const job = _cronScheduler.getJobStatus(req.params.id)?.job;
    if (!job) return res.status(404).json({ success: false, error: 'Schedule not found' });
    res.json({ success: true, refs: normalizeScheduleContextRefs(job.context_refs || job.contextReferences) });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/api/schedules/:id/context-refs', (req: any, res: any) => {
  try {
    const job = _cronScheduler.getJobStatus(req.params.id)?.job;
    if (!job) return res.status(404).json({ success: false, error: 'Schedule not found' });
    const title = String(req.body?.title || '').trim();
    const content = String(req.body?.content || '').trim();
    if (!title || !content) return res.status(400).json({ success: false, error: 'title and content are required' });
    if (title.length > 160 || content.length > 12000) {
      return res.status(400).json({ success: false, error: 'Context references are limited to a 160-character title and 12,000 characters of text.' });
    }
    const refs = normalizeScheduleContextRefs(job.context_refs || job.contextReferences);
    const now = Date.now();
    const ref = { id: `ref_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`, title, content, createdAt: now, updatedAt: now };
    refs.push(ref);
    _cronScheduler.updateJob(req.params.id, { context_refs: refs });
    res.json({ success: true, ref });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/api/schedules/:id/context-refs/:refId', (req: any, res: any) => {
  try {
    const job = _cronScheduler.getJobStatus(req.params.id)?.job;
    if (!job) return res.status(404).json({ success: false, error: 'Schedule not found' });
    const refs = normalizeScheduleContextRefs(job.context_refs || job.contextReferences);
    const idx = refs.findIndex((ref: any) => ref.id === req.params.refId);
    if (idx < 0) return res.status(404).json({ success: false, error: 'Ref not found' });
    const nextTitle = req.body?.title !== undefined ? String(req.body.title).trim() : refs[idx].title;
    const nextContent = req.body?.content !== undefined ? String(req.body.content).trim() : refs[idx].content;
    if (!nextTitle || !nextContent) return res.status(400).json({ success: false, error: 'title and content cannot be empty' });
    if (nextTitle.length > 160 || nextContent.length > 12000) {
      return res.status(400).json({ success: false, error: 'Context references are limited to a 160-character title and 12,000 characters of text.' });
    }
    refs[idx].title = nextTitle;
    refs[idx].content = nextContent;
    refs[idx].updatedAt = Date.now();
    _cronScheduler.updateJob(req.params.id, { context_refs: refs });
    res.json({ success: true, ref: refs[idx] });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/api/schedules/:id/context-refs/:refId', (req: any, res: any) => {
  try {
    const job = _cronScheduler.getJobStatus(req.params.id)?.job;
    if (!job) return res.status(404).json({ success: false, error: 'Schedule not found' });
    const refs = normalizeScheduleContextRefs(job.context_refs || job.contextReferences);
    const filtered = refs.filter((ref: any) => ref.id !== req.params.refId);
    if (filtered.length === refs.length) return res.status(404).json({ success: false, error: 'Ref not found' });
    _cronScheduler.updateJob(req.params.id, { context_refs: filtered });
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/api/teams/:id/chat/stream', async (req, res) => {
  const team = getManagedTeam(req.params.id);
  if (!team) return res.status(404).json({ success: false, error: 'Team not found' });

  const content = String(req.body?.message || '').trim();
  if (!content) return res.status(400).json({ success: false, error: 'message is required' });
  const attachmentContext = await getAttachmentContext().buildAttachmentRuntimeContext(req.body?.attachmentPreviews);
  const routeTarget = resolveTeamChatRouteTarget(team, content, req.body || {});
  if (routeTarget.type === 'member') {
    if (!routeTarget.targetId || !team.subagentIds.includes(routeTarget.targetId)) {
      return res.status(400).json({ success: false, error: 'Target subagent is not a member of this team' });
    }
    if (team.agentPauseStates?.[routeTarget.targetId]?.paused === true) {
      return res.status(409).json({ success: false, error: `${routeTarget.targetLabel || routeTarget.targetId} is paused.` });
    }
  }
  const directThread = routeTarget.type === 'manager'
    ? getOrCreateTeamDirectThread(req.params.id, 'manager', 'manager', routeTarget.targetLabel || 'manager')
    : routeTarget.type === 'member' && routeTarget.targetId
      ? getOrCreateTeamDirectThread(req.params.id, 'member', routeTarget.targetId, routeTarget.targetLabel || routeTarget.targetId)
      : null;

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const retainedStream = beginTeamChatStream(req.params.id);
  const baseSendSSE = createSSESender(res);
  const sendSSE = (event: string, data: any) => {
    baseSendSSE(event, data);
    appendTeamChatStreamEvent(req.params.id, team.name, retainedStream.streamId, event, data);
  };
  sendSSE('progress_state', { source: 'none', reason: 'request_start', activeIndex: -1, total: 0, items: [] });
  const heartbeat = setInterval(() => sendSSE('heartbeat', { state: 'processing' }), 5000);
  const abortSignal = { aborted: false };
  const closeStream = () => {
    clearInterval(heartbeat);
    if (!res.writableEnded) {
      try { res.end(); } catch {}
    }
  };

  req.on('aborted', () => {
    abortSignal.aborted = true;
    clearInterval(heartbeat);
  });
  res.on('close', () => {
    if (!res.writableEnded) abortSignal.aborted = true;
    clearInterval(heartbeat);
  });

  const recoveryTask = findRecoveryTaskForTeamChatTarget(
    req.params.id,
    routeTarget.type,
    routeTarget.targetId,
  );
  if (recoveryTask) {
    try {
      sendSSE('ui_preflight', { message: 'Routing message to paused team task...' });
      const recovery = await handleTaskRecoveryMessage(
        recoveryTask.id,
        getAttachmentContext().appendAttachmentContextToMessage(routeTarget.routedMessage || content, attachmentContext.block),
        {
          sourceSessionId: req.params.id,
          source: 'team_chat',
        },
      );
      const reply = recovery.reply || '';
      if (!abortSignal.aborted) {
        sendSSE('final', { text: reply });
        sendSSE('done', {
          reply,
          recovery: true,
          taskId: recoveryTask.id,
          resumed: recovery.resumed,
          action: recovery.action,
          target: routeTarget,
        });
      }
    } catch (err: any) {
      if (!abortSignal.aborted) sendSSE('error', { message: err.message || 'Task recovery failed' });
    } finally {
      clearInterval(heartbeat);
      res.end();
    }
    return;
  }

  try {
    const userMsg = appendTeamChat(req.params.id, {
      from: 'user',
      fromName: 'You',
      content,
      threadId: String(directThread?.id || '').trim() || undefined,
      metadata: {
        targetType: routeTarget.type,
        targetId: routeTarget.targetId,
        targetLabel: routeTarget.targetLabel,
        attachmentPreviews: Array.isArray(req.body?.attachmentPreviews) ? req.body.attachmentPreviews : undefined,
      },
    });
    broadcastTeamEvent({
      type: 'team_chat_message',
      teamId: req.params.id,
      teamName: team.name,
      chatMessage: userMsg,
      text: userMsg?.content || '',
    });

    if (routeTarget.type === 'member' && routeTarget.targetId) {
      if (directThread) {
        enqueueTeamDirectThreadUserMessage(
          req.params.id,
          'member',
          routeTarget.targetId,
          routeTarget.targetLabel || routeTarget.targetId,
          getAttachmentContext().appendAttachmentContextToMessage(routeTarget.routedMessage || content, attachmentContext.block),
          userMsg?.id,
        );
        scheduleTeamMemberDirectWake(req.params.id, routeTarget.targetId, String(directThread.id || '').trim(), {
          reason: 'The team owner sent you a direct message in the team chat.',
        });
      } else {
        queueAgentMessage(
          req.params.id,
          routeTarget.targetId,
          getAttachmentContext().appendAttachmentContextToMessage(
            `[From Team Owner${routeTarget.targetLabel ? ` via @${routeTarget.targetLabel}` : ''}] ${routeTarget.routedMessage || content}`,
            attachmentContext.block,
          ),
        );
        scheduleTeamMemberAutoWake(req.params.id, routeTarget.targetId, {
          reason: 'The team owner addressed you directly in the room.',
          source: 'manager_message',
        });
      }
      sendSSE('final', { text: `Message queued for ${routeTarget.targetLabel || routeTarget.targetId}.` });
      sendSSE('done', {
        reply: `Message queued for ${routeTarget.targetLabel || routeTarget.targetId}.`,
        reason: 'member_message_queued',
        turns: 0,
      });
      return;
    }

    let teamBroadcastDelivery: { deliveredCount: number; completedCount: number } | null = null;
    const routedRuntimeMessage = getAttachmentContext().appendAttachmentContextToMessage(routeTarget.routedMessage || content, attachmentContext.block);
    if (routeTarget.type === 'team') {
      const broadcastText = routedRuntimeMessage;
      sendSSE('info', { message: 'Broadcasting to team members before manager reply...' });
      teamBroadcastDelivery = await deliverTeamBroadcastToMembers(req.params.id, team, broadcastText);
    }

    const managerInput = routeTarget.type === 'team'
      ? buildPostTeamBroadcastManagerPrompt(
          routedRuntimeMessage,
          teamBroadcastDelivery?.deliveredCount || 0,
          teamBroadcastDelivery?.completedCount || 0,
        )
      : routedRuntimeMessage;

    const result = await handleManagerConversationDetailed(
      req.params.id,
      managerInput,
      broadcastTeamEvent,
      false,
      {
        sendSSE,
        abortSignal,
        sessionIdOverride: String(directThread?.sessionId || '').trim() || undefined,
        threadId: String(directThread?.id || '').trim() || undefined,
        replyTargetType: routeTarget.type === 'manager' ? 'user' : undefined,
        replyTargetId: routeTarget.type === 'manager' ? 'user' : undefined,
        replyTargetLabel: routeTarget.type === 'manager' ? 'You' : undefined,
        attachments: attachmentContext.visionAttachments,
      },
    );

    if (!abortSignal.aborted) {
      sendSSE('final', { text: result?.managerMessage || '' });
      sendSSE('done', {
        reply: result?.managerMessage || '',
        reason: result?.reason || 'single_turn',
        turns: result?.turns || 0,
      });
    }
  } catch (err: any) {
    if (!abortSignal.aborted) {
      sendSSE('error', { message: err.message || 'Unknown error' });
    }
  } finally {
    finishTeamChatStream(req.params.id, retainedStream.streamId);
    closeStream();
  }
});

router.post('/api/brain/run', async (req: any, res: any) => {
  const runner = getBrainRunnerInstance();
  if (!runner) return res.json({ success: false, error: 'Brain runner not initialized' });
  const type = req.body?.type === 'dream' ? 'dream' : 'thought';
  try {
    await runner.runNow(type);
    res.json({ success: true, message: `Brain ${type} completed` });
  } catch (err: any) {
    console.error(`[BrainRunner] Manual ${type} run error:`, err?.message);
    res.json({ success: false, error: err?.message || `Brain ${type} failed` });
  }
});

// ─── Schedule pattern parser ────────────────────────────────────────────────────

// POST /api/teams/:id/context-files — upload a file to the team workspace
// Saves the file and adds a context reference entry so agents know it exists.
// Body: { filename, content (text or base64), encoding?: 'base64'|'text', title? }
router.post('/api/teams/:id/context-files', (req, res) => {
  try {
    const team = getManagedTeam(req.params.id);
    if (!team) return res.status(404).json({ success: false, error: 'Team not found' });
    const rawFilename = String(req.body?.filename || '').trim();
    if (!rawFilename) return res.status(400).json({ success: false, error: 'filename is required' });
    const safeFilename = path.basename(rawFilename).replace(/[^a-zA-Z0-9_\-\.]/g, '_').slice(0, 120);
    const content = String(req.body?.content || '');
    const encoding = String(req.body?.encoding || 'text');
    const title = String(req.body?.title || safeFilename).trim().slice(0, 120);

    const { getTeamWorkspacePath, ensureTeamWorkspace } = require('../teams/team-workspace') as typeof import('../teams/team-workspace');
    ensureTeamWorkspace(req.params.id);
    const wsPath = getTeamWorkspacePath(req.params.id);
    const filePath = path.join(wsPath, safeFilename);

    if (encoding === 'base64') {
      fs.writeFileSync(filePath, Buffer.from(content, 'base64'));
    } else {
      fs.writeFileSync(filePath, content, 'utf-8');
    }

    // Add a context reference so agents are notified
    const refContent = `File uploaded for context: ${safeFilename}\nThis file is in the team workspace. Read it before performing tasks that may relate to its content.`;
    const created = addTeamContextReference(req.params.id, { title, content: refContent, actor: 'upload' });

    broadcastTeamEvent({ type: 'team_workspace_updated', teamId: req.params.id, teamName: team.name, filename: safeFilename });
    res.json({ success: true, ref: created, filePath: safeFilename });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/api/schedules/parse', (req: any, res: any) => {
  const { text, timezone } = req.body;
  
  if (!text) {
    return res.json({ success: false, error: 'text is required' });
  }
  
  try {
    const normalized = parseSchedulePattern(text, timezone || 'UTC');
    res.json({
      success: true,
      kind: normalized.kind === 'one-shot' ? 'one_shot' : 'cron',
      cron: normalized.kind === 'recurring' ? normalized.cron : undefined,
      run_at: normalized.kind === 'one-shot' ? normalized.runAt : undefined,
      human_text: normalized.preview,
      preview: normalized.preview,
      timezone: timezone || 'UTC',
      confidence: 0.9,
    });
  } catch (err: any) {
    res.json({ success: false, error: err.message });
  }
});
