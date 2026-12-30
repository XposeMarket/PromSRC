/**
 * team-manager-runner.ts - Team Coordinator Facade
 *
 * The manager AI loop has been replaced by the main Prometheus agent acting
 * as coordinator (see team-coordinator.ts). This file now:
 *   - Exports the public API consumed by teams.router.ts and server-v2.ts
 *   - Delegates triggerManagerReview / handleManagerConversation to the coordinator
 *   - Retains applyChangeToAgent for manual / UI-driven changes
 */

import fs from 'fs';
import path from 'path';
import {
  getManagedTeam,
  saveManagedTeam,
  applyTeamChange,
  getTeamForAgent,
  addTeamContextReference,
  queueManagerMessage,
  normalizeTeamChangeType,
  type TeamChange,
} from './managed-teams';
import { getAgentById, ensureAgentWorkspace, getConfig } from '../../config/config';
import { runTeamAgentViaChat } from './team-dispatch-runtime';
import { writeAgentPromptFile } from '../../agents/agent-prompt-file.js';
import {
  runCoordinatorReview,
  runCoordinatorConversation,
  runCoordinatorConversationDetailed,
  runSubagentResultVerification,
  type CoordinatorConversationOptions,
  type CoordinatorConversationResult,
} from './team-coordinator';
import { getCronSchedulerInstance } from '../scheduling/cron-scheduler-instance';
import { claimAgentForTeamWorkspace } from './team-workspace';

// Backward-compat no-op (server-v2.ts calls this)
export function setTeamRunAgentFn(_fn: any): void { /* no-op */ }

type ManagerAttachments = CoordinatorConversationOptions['attachments'];

type ActiveManagerRun = {
  startedAt: number;
  kind: 'conversation' | 'review';
  queuedCount: number;
  /** Pictures from the queued messages. The inbox keeps only text, so the follow-up run gets them from here. */
  queuedAttachments: NonNullable<ManagerAttachments>;
  promise: Promise<any>;
  released: Promise<void>;
};

const activeManagerRuns = new Map<string, ActiveManagerRun>();

function queueForActiveManager(teamId: string, from: string, message: string, attachments: ManagerAttachments): boolean {
  const text = String(message || '').trim();
  if (!text) return false;
  const active = activeManagerRuns.get(teamId);
  if (active) {
    active.queuedCount += 1;
    active.queuedAttachments.push(...(attachments || []));
  }
  return queueManagerMessage(
    teamId,
    from,
    [
      '[QUEUED WHILE MANAGER WAS ALREADY RUNNING]',
      text,
      '',
      'Treat this as new user/system context for the current run. Do not restart or duplicate work that is already in progress; update, supersede, or acknowledge only if it changes the active objective.',
    ].join('\n'),
  );
}

export async function runWithManagerSingleFlight<T>(
  teamId: string,
  kind: ActiveManagerRun['kind'],
  queuedMessage: string,
  run: () => Promise<T>,
  onQueuedMessages?: (attachments: ManagerAttachments) => Promise<void>,
  exclusive?: { waiting(): void; acquired(): void },
  attachments?: ManagerAttachments,
): Promise<{ queued: true } | { queued: false; value: T }> {
  let active = activeManagerRuns.get(teamId);
  if (exclusive && active) {
    exclusive.waiting();
    do { await active.released; active = activeManagerRuns.get(teamId); } while (active);
  }
  exclusive?.acquired();
  if (active) {
    queueForActiveManager(teamId, kind === 'review' ? 'system' : 'team_owner', queuedMessage, attachments);
    return { queued: true };
  }

  let release!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  const promise = Promise.resolve().then(run);
  activeManagerRuns.set(teamId, {
    startedAt: Date.now(),
    kind,
    queuedCount: 0,
    queuedAttachments: [],
    promise, released,
  });
  try {
    const value = await promise;
    const activeRun = activeManagerRuns.get(teamId);
    while (activeRun && activeRun.promise === promise && activeRun.queuedCount > 0 && onQueuedMessages) {
      activeRun.queuedCount = 0;
      await onQueuedMessages(activeRun.queuedAttachments.splice(0));
    }
    return { queued: false, value };
  } finally {
    if (activeManagerRuns.get(teamId)?.promise === promise) {
      activeManagerRuns.delete(teamId);
    }
    release();
  }
}

// applyChangeToAgent helpers

/**
 * Convert a natural-language or cron schedule string to intervalMinutes.
 * Returns null if the input can't be mapped.
 */
function scheduleToIntervalMinutes(raw: string): number | null {
  const v = String(raw || '').trim();
  if (!v) return null;
  const lower = v.toLowerCase();

  // Natural language
  if (lower === 'daily' || lower === 'every day' || lower === 'once daily') return 1440;
  if (lower === 'hourly' || lower === 'every hour') return 60;
  if (lower === 'twice daily' || lower === 'twice a day') return 720;
  if (lower === 'weekly') return 10080;
  if (lower === 'every 2 hours') return 120;
  if (lower === 'every 3 hours') return 180;
  if (lower === 'every 4 hours') return 240;
  if (lower === 'every 6 hours') return 360;
  const everyMinMatch = lower.match(/^every\s+(\d+)\s+min/);
  if (everyMinMatch) return parseInt(everyMinMatch[1], 10);
  const everyHourMatch = lower.match(/^every\s+(\d+)\s+hour/);
  if (everyHourMatch) return parseInt(everyHourMatch[1], 10) * 60;

  // Cron expression heuristics (convert simple patterns to interval)
  const minuteInterval = v.match(/^\*\/(\d+)\s+\*\s+\*\s+\*\s+\*$/);
  if (minuteInterval) return parseInt(minuteInterval[1], 10);
  const hourInterval = v.match(/^0\s+\*\/(\d+)\s+\*\s+\*\s+\*$/);
  if (hourInterval) return parseInt(hourInterval[1], 10) * 60;
  if (/^0\s+\*\s+\*\s+\*\s+\*$/.test(v)) return 60;
  if (/^0\s+\d+\s+\*\s+\*\s+[*\d,]+$/.test(v)) return 1440;

  // Plain number = minutes
  const n = Number(v);
  if (Number.isFinite(n) && n >= 1 && n <= 1440) return Math.floor(n);

  return null;
}

// Kept for back-compat (resolveScheduleAfter uses it indirectly)
function normalizeScheduleValue(raw: string): string {
  const v = String(raw || '').trim();
  if (!v) return '';
  const lower = v.toLowerCase();
  if (lower === 'daily' || lower === 'every day' || lower === 'once daily') return '0 9 * * *';
  if (lower === 'hourly' || lower === 'every hour') return '0 * * * *';
  if (lower === 'twice daily' || lower === 'twice a day') return '0 9,17 * * *';
  if (lower === 'weekly') return '0 9 * * 1';
  if (lower === 'every 2 hours') return '0 */2 * * *';
  if (lower === 'every 3 hours') return '0 */3 * * *';
  if (lower === 'every 4 hours') return '0 */4 * * *';
  if (lower === 'every 6 hours') return '0 */6 * * *';
  return v;
}

function intervalMinutesToCron(intervalMinutes: number): string | null {
  if (!Number.isFinite(intervalMinutes) || intervalMinutes < 1) return null;
  const mins = Math.floor(intervalMinutes);
  if (mins < 60) return `*/${mins} * * * *`;
  if (mins === 60) return '0 * * * *';
  if (mins % 1440 === 0) return '0 9 * * *';
  if (mins % 60 === 0) return `0 */${Math.max(1, Math.floor(mins / 60))} * * *`;
  return null;
}

function resolveCronSchedule(raw: string): string | null {
  const normalized = normalizeScheduleValue(raw);
  if (/^\S+\s+\S+\s+\S+\s+\S+\s+\S+(\s+\S+)?$/.test(normalized)) return normalized;
  const intervalMinutes = scheduleToIntervalMinutes(raw);
  return intervalMinutes ? intervalMinutesToCron(intervalMinutes) : null;
}

function buildSchedulePromptForAgent(agent: any): string {
  const role = [
    String(agent?.teamRole || agent?.name || agent?.id || 'Subagent').trim(),
    String(agent?.teamAssignment || agent?.description || '').trim(),
  ].filter(Boolean).join('\n');
  return [
    role || `You are ${agent?.id || 'the assigned subagent'}.`,
    '',
    'This is a recurring scheduled team task. Follow your AGENT.md role, check the team workspace for pending task context, do the useful scheduled work for your role, and return a concise result. The scheduler will post your result into team chat for the manager to continue the workflow.',
  ].join('\n');
}

function pickChangeString(obj: any, keys: string[]): string {
  if (!obj || typeof obj !== 'object') return '';
  for (const key of keys) {
    const value = obj[key];
    if (value === undefined || value === null) continue;
    const s = String(value).trim();
    if (s) return s;
  }
  return '';
}

function resolveScheduleAfter(rawAfter: any): string {
  if (typeof rawAfter === 'string' || typeof rawAfter === 'number') return String(rawAfter).trim();
  return pickChangeString(rawAfter, ['cron', 'cronSchedule', 'cron_schedule', 'schedule', 'value', 'after']);
}

function resolveMaxStepsAfter(rawAfter: any): number | null {
  if (typeof rawAfter === 'number') return Number.isFinite(rawAfter) && rawAfter > 0 ? rawAfter : null;
  const raw = typeof rawAfter === 'string'
    ? rawAfter
    : pickChangeString(rawAfter, ['maxSteps', 'max_steps', 'steps', 'value', 'after']);
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return parsed;
}

function resolvePromptAfter(rawAfter: any): string {
  if (typeof rawAfter === 'string' || typeof rawAfter === 'number') return String(rawAfter).trim();
  return pickChangeString(rawAfter, [
    'prompt', 'instruction_prompt', 'instructions', 'system_prompt',
    'systemPrompt', 'system_instructions', 'value', 'text', 'after',
  ]);
}

function resolveContextAfter(rawAfter: any): { title: string; content: string } | null {
  if (typeof rawAfter === 'string' || typeof rawAfter === 'number') {
    const text = String(rawAfter).trim();
    if (!text) return null;
    return { title: 'Manager Context Update', content: text };
  }
  if (!rawAfter || typeof rawAfter !== 'object') return null;
  const title = pickChangeString(rawAfter, ['title', 'name', 'label']) || 'Manager Context Update';
  const content = pickChangeString(rawAfter, ['content', 'context', 'value', 'after', 'text']);
  if (!content) return null;
  return { title: title.slice(0, 120), content };
}

// Change Application

export async function applyChangeToAgent(change: TeamChange, teamId?: string): Promise<boolean> {
  try {
    const { getConfig: gc } = await import('../../config/config');
    const effectiveType = normalizeTeamChangeType((change as any).type, (change as any)?.diff?.field);
    if (!effectiveType) return false;

    if (effectiveType === 'modify_goal') {
      const resolvedTeamId = String(teamId || '').trim()
        || (change.targetSubagentId ? (getTeamForAgent(change.targetSubagentId)?.id || '') : '');
      if (!resolvedTeamId) return false;
      const newGoal = String(change?.diff?.after || '').trim();
      if (!newGoal) return false;
      const goalTeam = getManagedTeam(resolvedTeamId);
      if (!goalTeam) return false;
      const prevGoal = goalTeam.teamContext;
      goalTeam.teamContext = newGoal.slice(0, 2000);
      if (goalTeam.manager.systemPrompt?.includes(prevGoal)) {
        goalTeam.manager.systemPrompt = goalTeam.manager.systemPrompt.replace(prevGoal, newGoal.slice(0, 2000));
      }
      saveManagedTeam(goalTeam);
      if (change?.diff) {
        change.diff.before = prevGoal;
        change.diff.after = newGoal.slice(0, 2000);
      }
      return true;
    }

    if (effectiveType === 'modify_context') {
      const resolvedTeamId = String(teamId || '').trim()
        || (change.targetSubagentId ? (getTeamForAgent(change.targetSubagentId)?.id || '') : '');
      if (!resolvedTeamId) return false;
      const contextAfter = resolveContextAfter(change?.diff?.after);
      if (!contextAfter) return false;
      const created = addTeamContextReference(resolvedTeamId, {
        title: contextAfter.title,
        content: contextAfter.content,
        actor: 'manager_change',
      });
      if (!created) return false;
      if (change?.diff) {
        change.diff.after = { id: created.id, title: created.title, content: created.content };
      }
      return true;
    }

    if (!change.targetSubagentId) return false;
    const cm = gc();
    const current = cm.getConfig() as any;
    const agents = Array.isArray(current.agents) ? [...current.agents] : [];
    const idx = agents.findIndex((a: any) => a.id === change.targetSubagentId);
    if (idx === -1) return false;
    const agent = { ...agents[idx] };

    switch (effectiveType) {
      case 'modify_schedule': {
        {
          const rawSchedule = resolveScheduleAfter(change?.diff?.after);
          const schedule = resolveCronSchedule(rawSchedule);
          if (!schedule) {
            console.warn('[TeamCoordinator] Could not resolve schedule:', rawSchedule);
            return false;
          }
          const scheduler = getCronSchedulerInstance();
          if (!scheduler) {
            console.warn('[TeamCoordinator] Cron scheduler not available - schedule not applied.');
            return false;
          }
          const jobName = `${agent.name || agent.id}: scheduled team run`;
          const existing = scheduler.getJobs().find((job: any) =>
            String(job.subagent_id || '') === String(change.targetSubagentId || '') &&
            (String(job.name || '') === jobName || String(job.name || '').startsWith(`${agent.name || agent.id}:`))
          );
          const prompt = buildSchedulePromptForAgent(agent);
          if (existing) {
            scheduler.updateJob(existing.id, {
              name: jobName,
              prompt,
              schedule,
              type: 'recurring',
              status: 'scheduled',
              enabled: true,
              subagent_id: change.targetSubagentId,
              assignmentTarget: 'team',
              deliverToMainChannel: false,
            } as any);
          } else {
            scheduler.createJob({
              name: jobName,
              prompt,
              type: 'recurring',
              schedule,
              tz: String((getConfig().getConfig() as any)?.timezone || 'America/New_York'),
              sessionTarget: 'isolated',
              subagent_id: change.targetSubagentId,
              assignmentTarget: 'team',
              deliverToMainChannel: false,
            } as any);
          }
          if (change?.diff) change.diff.after = schedule;
          return true;
        }
      }
      case 'modify_max_steps': {
        const maxSteps = resolveMaxStepsAfter(change?.diff?.after);
        if (maxSteps === null) return false;
        agent.maxSteps = maxSteps;
        break;
      }
      case 'modify_prompt': {
        const prompt = resolvePromptAfter(change?.diff?.after);
        if (!prompt) return false;
        const ws = ensureAgentWorkspace(agent);
        writeAgentPromptFile(ws, prompt);
        if (change?.diff) change.diff.after = prompt;
        break;
      }
      case 'add_subagent': {
        const resolvedTeamId = String(teamId || '').trim()
          || (change.targetSubagentId ? (getTeamForAgent(change.targetSubagentId)?.id || '') : '');
        if (!resolvedTeamId) return false;
        const agentToAdd = String(change?.diff?.after || change?.targetSubagentId || '').trim();
        if (!agentToAdd) return false;
        const agentDef = getAgentById(agentToAdd);
        if (!agentDef) return false;
        const addTeam = getManagedTeam(resolvedTeamId);
        if (!addTeam) return false;
	        if (addTeam.subagentIds.includes(agentToAdd)) return true;
	        addTeam.subagentIds = [...addTeam.subagentIds, agentToAdd];
	        saveManagedTeam(addTeam);
	        claimAgentForTeamWorkspace(resolvedTeamId, agentToAdd);
	        return true;
	      }
      case 'remove_subagent': {
        const resolvedTeamId = String(teamId || '').trim()
          || (change.targetSubagentId ? (getTeamForAgent(change.targetSubagentId)?.id || '') : '');
        if (!resolvedTeamId) return false;
        const agentToRemove = String(change?.diff?.before || change?.targetSubagentId || '').trim();
        if (!agentToRemove) return false;
        const removeTeam = getManagedTeam(resolvedTeamId);
        if (!removeTeam) return false;
        const before = removeTeam.subagentIds.length;
        removeTeam.subagentIds = removeTeam.subagentIds.filter(id => id !== agentToRemove);
        if (removeTeam.subagentIds.length === before) return false;
        saveManagedTeam(removeTeam);
        return true;
      }
      default:
        return false;
    }

    agents[idx] = agent;
    cm.updateConfig({ agents } as any);
    return true;
  } catch (err: any) {
    console.error('[TeamCoordinator] Failed to apply change:', err.message);
    return false;
  }
}

// Public API

export interface ManagerReviewResult {
  teamId: string;
  analysisPreview: string;
  changesProposed: number;
  changesAutoApplied: number;
  chatMessagePosted: boolean;
  managerToolsExecuted: number;
}

/**
 * Trigger a coordinator review for the team that owns agentId.
 * Called from scheduler.ts after recordAgentRun().
 */
export async function triggerManagerReviewForAgent(
  agentId: string,
  broadcastFn?: (data: object) => void,
): Promise<ManagerReviewResult | null> {
  const team = getTeamForAgent(agentId);
  if (!team) return null;
  if (team.manager?.paused === true) return null;
  if (team.manager.reviewTrigger === 'manual') return null;
  return triggerManagerReview(team.id, broadcastFn);
}

/**
 * Trigger a coordinator review for the given team.
 * Called from teams.router.ts and server-v2.ts.
 */
export async function triggerManagerReview(
  teamId: string,
  broadcastFn?: (data: object) => void,
): Promise<ManagerReviewResult | null> {
  const team = getManagedTeam(teamId);
  if (!team) return null;
  if (team.manager?.paused === true) {
    console.log(`[TeamCoordinator] Skipping review for paused team "${team.name}" (${team.id})`);
    return null;
  }

  console.log(`[TeamCoordinator] Running coordinator review for team "${team.name}" (${team.id})`);
  const singleFlight = await runWithManagerSingleFlight(
    teamId,
    'review',
    'A coordinator review was requested while the manager was already running. Review any newly completed team/member work at the next safe checkpoint.',
    () => runCoordinatorReview(teamId, broadcastFn),
    () => runCoordinatorReview(teamId, broadcastFn),
  );
  if (singleFlight.queued) {
    return {
      teamId,
      analysisPreview: 'Manager already running; review request queued.',
      changesProposed: 0,
      changesAutoApplied: 0,
      chatMessagePosted: false,
      managerToolsExecuted: 0,
    };
  }

  return {
    teamId,
    analysisPreview: '',
    changesProposed: 0,
    changesAutoApplied: 0,
    chatMessagePosted: false,
    managerToolsExecuted: 0,
  };
}

/**
 * Handle a user message sent in the team chat.
 * Called from teams.router.ts.
 *
 * @param autoContinue - when true, coordinator auto-loops until goal complete (used by Start button)
 */
export async function handleManagerConversation(
  teamId: string,
  userMessage: string,
  broadcastFn?: (data: object) => void,
  autoContinue: boolean = false,
  options: CoordinatorConversationOptions = {},
): Promise<void> {
  const team = getManagedTeam(teamId);
  if (!team) return;
  await runWithManagerSingleFlight(
    teamId,
    'conversation',
    userMessage,
    () => runCoordinatorConversation(teamId, userMessage, broadcastFn, autoContinue, options),
    (attachments) => runCoordinatorConversation(
      teamId,
      '[PROCESS QUEUED MANAGER INBOX]\nProcess the user/system messages that arrived while you were already running. They are in your injected manager inbox. Do not duplicate dispatches already completed or running; only adjust, continue, or respond to the new context.',
      broadcastFn,
      false,
      { ...options, attachments },
    ),
    undefined,
    options.attachments,
  );
}

export async function handleManagerConversationDetailed(
  teamId: string,
  userMessage: string,
  broadcastFn?: (data: object) => void,
  autoContinue: boolean = false,
  options: CoordinatorConversationOptions = {},
  exclusive?: { waiting(): void; acquired(): void },
): Promise<CoordinatorConversationResult | null> {
  const team = getManagedTeam(teamId);
  if (!team) return null;
  const singleFlight = await runWithManagerSingleFlight(
    teamId,
    'conversation',
    userMessage,
    () => runCoordinatorConversationDetailed(teamId, userMessage, broadcastFn, autoContinue, options),
    (attachments) => runCoordinatorConversationDetailed(
      teamId,
      '[PROCESS QUEUED MANAGER INBOX]\nProcess the user/system messages that arrived while you were already running. They are in your injected manager inbox. Do not duplicate dispatches already completed or running; only adjust, continue, or respond to the new context.',
      broadcastFn,
      false,
      { ...options, attachments },
    ).then(() => undefined),
    exclusive,
    options.attachments,
  );
  if (singleFlight.queued) {
    return {
      teamId,
      reason: 'manager_busy_queued',
      turns: 0,
      managerMessage: 'Manager is already working, so I queued this into the active manager run instead of starting a second one.',
    };
  }
  return singleFlight.value;
}

export async function verifySubagentResult(
  teamId: string,
  agentId: string,
  dispatchPrompt: string,
  agentResult: string,
  broadcastFn?: (data: object) => void,
): Promise<void> {
  const team = getManagedTeam(teamId);
  if (!team || team.manager?.paused === true) return;
  await runSubagentResultVerification(teamId, agentId, dispatchPrompt, agentResult, broadcastFn);
}
