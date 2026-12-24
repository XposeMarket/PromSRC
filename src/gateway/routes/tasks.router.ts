import { readTaskNoteEvidence, taskJournalNoteEvidence } from '../tasks/task-note-evidence';
import { taskDeliveryBackfill } from '../tasks/task-delivery-evidence';
import { getLoadedSession, getSessionPath, getSession as getDeliverySession, sessionExists as deliverySessionExists } from '../session';
import { isSafeStorageId } from '../storage/storage-paths.js';
import { projectTaskTurn, turnPage } from '../tasks/task-turn-public';
import { listPlannedChatRuns, getPlannedChatRunDetail, readActivityRun } from '../tasks/planned-chat-runs';
import { parseBgTaskListWindow, windowBgTaskList } from '../tasks/bg-task-list-window';
import { continuePlannedChat } from '../tasks/planned-chat-resume';
import { activityTarget, matchesActivityTarget, ACTIVITY_SEND_ID, activitySendHash, findActivitySend, recordActivitySend,
  markActivitySendUndispatched, isActivitySendUndispatched, beginActivitySendDispatch } from '../tasks/activity-target';
import { listLiveRuntimes } from '../live-runtime-registry';

function currentActivityTarget(task:NonNullable<ReturnType<typeof loadTask>>) {
  return isImmutableCompletedAgentTask(task) ? null : activityTarget(task, listLiveRuntimes(), BackgroundTaskRunner.isRunning(task.id));
}

// src/gateway/routes/tasks.router.ts
// Tasks, Background Tasks, Schedules, Error Response routes
import { Router } from 'express';
// Proposal imports removed — all /api/proposals* routes live in proposals.router.ts
import { ensureAgentWorkspace, getAgentById, getAgents, getConfig } from '../../config/config';
import { addMessage } from '../session';
import { broadcastWS } from '../comms/broadcaster';
import {
  loadTask, listTaskSummaries, deleteTask, updateTaskStatus, saveTask,
  getEvidenceBusSnapshot, appendJournal,
} from '../tasks/task-store';
import { loadScheduleMemory, loadRunLog } from '../scheduling/schedule-memory';
import { normalizeSchedulePrecheck, RunGateConfigError } from '../scheduling/schedule-precheck';
import { BackgroundTaskRunner } from '../tasks/background-task-runner';
import { getCredentialHandler } from '../../security/credential-handler';
// setupErrorResponseEndpoint import removed (unused)
import * as fs from 'fs';
import * as path from 'path';
import { getWorkspace } from '../session';
import { hookBus } from '../hooks';
import { updateResumeContext, type TaskStatus } from '../tasks/task-store';
import { reopenFailedProposal } from '../proposals/proposal-store';
import { getErrorAudit } from '../../security/error-audit';
import { handleTaskRecoveryMessage, isImmutableCompletedAgentTask, steerTask } from '../tasks/task-router';
import { buildTaskPauseSnapshot, formatTaskPauseSnapshot } from '../tasks/task-recovery';
import { isStorageBoundaryError } from '../storage/storage-paths';
import type { TaskDecision } from '../needs-you';
import { collectNeedsYouItems } from '../needs-you-collect';
import { notifyNeedsYouChanged } from '../comms/broadcaster';
import { getIndexedSessionModelRef } from '../session';
import { resolveTaskModelRef, type TaskModelRef, type TaskModelRefDeps } from '../tasks/task-model-ref';
import { getPrimaryModelRef, resolveConfiguredAgentModel } from '../../agents/model-routing.js';

/** Live deps for task card provider logos (index/config lookups only, no transcript reads). */
function taskModelRefDeps(): TaskModelRefDeps {
  const cfg = getConfig().getConfig() as any;
  const jobs = new Map<string, any>();
  try { for (const job of (_cronScheduler?.getJobs?.() || [])) jobs.set(String(job.id), job); } catch { /* scheduler not ready */ }
  return {
    sessionModel: (sessionId) => getIndexedSessionModelRef(sessionId),
    scheduleModel: (scheduleId) => jobs.get(scheduleId)?.model,
    agentModel: (agentId) => resolveConfiguredAgentModel(cfg, getAgentById(agentId) || { id: agentId }, { agentType: 'subagent', fallbackToPrimary: false }).model || undefined,
    primaryModel: () => getPrimaryModelRef(cfg),
    defaultProvider: () => String(cfg?.llm?.provider || ''),
  };
}
function withModelRef<T extends Record<string, any>>(task: T, deps: TaskModelRefDeps): T & { modelRef?: TaskModelRef } {
  const ref = resolveTaskModelRef(task, deps);
  return ref ? { ...task, modelRef: ref } : task;
}

// Server push: fingerprint the needs-you set every 5s and broadcast needs_you_changed on change.
// The desktop Tasks page debounces this into a re-fetch of /api/needs-you.
const needsYouWatch = setInterval(() => {
  try {
    const items = collectNeedsYouItems();
    notifyNeedsYouChanged(items.map((item) => item.id).sort().join('|'));
  } catch { /* best-effort push */ }
}, 5_000);
(needsYouWatch as any).unref?.();


export const router = Router();

const getTaskRunnerRuntime = () => require('../tasks/task-runner') as typeof import('../tasks/task-runner');

// Server-v2 singletons injected at registration
let _cronScheduler: any;
let _telegramChannel: any;
let _handleChat: (...args: any[]) => Promise<any>;
let _heartbeatRunner: any;
let _CONFIG_DIR_PATH: string;

export function initTasksRouter(deps: {
  cronScheduler: any;
  telegramChannel: any;
  handleChat: (...args: any[]) => Promise<any>;
  heartbeatRunner: any;
  configDirPath: string;
}): void {
  _cronScheduler = deps.cronScheduler;
  _telegramChannel = deps.telegramChannel;
  _handleChat = deps.handleChat;
  _heartbeatRunner = deps.heartbeatRunner;
  _CONFIG_DIR_PATH = deps.configDirPath;
}

// ─── Tasks / Cron API ──────────────────────────────────────────────────────────

router.get('/api/tasks', (_req, res) => {
  res.json({ success: true, jobs: _cronScheduler.getJobs(), config: _cronScheduler.getConfig() });
});

router.post('/api/tasks', (req, res) => {
  const { name, prompt, type, schedule, tz, runAt, priority, sessionTarget, payloadKind, systemEventText, model, subagent_id } = req.body;
  if (!name || !prompt) { res.status(400).json({ success: false, error: 'name and prompt required' }); return; }
  if (type === 'heartbeat') {
    res.status(400).json({ success: false, error: 'Heartbeat is no longer a CronJob. Configure it in Settings > Heartbeat (/api/settings/heartbeat).' });
    return;
  }
  const job = _cronScheduler.createJob({
    name,
    prompt,
    type,
    schedule,
    tz,
    runAt,
    priority,
    sessionTarget,
    payloadKind,
    systemEventText,
    model,
    subagent_id,
    precheck: req.body.precheck,
    assignmentTarget: subagent_id ? 'subagent' : 'main',
    deliverToMainChannel: !subagent_id,
  });
  res.json({ success: true, job });
});

router.put('/api/tasks/:id', (req, res) => {
  const job = _cronScheduler.updateJob(req.params.id, req.body);
  if (!job) { res.status(404).json({ success: false, error: 'Job not found' }); return; }
  res.json({ success: true, job });
});

router.delete('/api/tasks/:id', (req, res) => {
  const ok = _cronScheduler.deleteJob(req.params.id);
  if (!ok) { res.status(404).json({ success: false, error: 'Job not found' }); return; }
  res.json({ success: true });
});

router.post('/api/tasks/reorder', (req, res) => {
  const { orderedIds } = req.body;
  if (!Array.isArray(orderedIds)) { res.status(400).json({ success: false, error: 'orderedIds array required' }); return; }
  _cronScheduler.reorderJobs(orderedIds);
  res.json({ success: true });
});

router.post('/api/tasks/:id/run', async (req, res) => {
  const jobs = _cronScheduler.getJobs();
  const job = jobs.find((j: any) => j.id === req.params.id);
  if (!job) { res.status(404).json({ success: false, error: 'Job not found' }); return; }
  if (job.status === 'running') { res.status(409).json({ success: false, error: 'Job is already running.' }); return; }
  res.json({ success: true, message: 'Job queued for immediate run' });
  _cronScheduler.runJobNow(req.params.id, { respectActiveHours: false }).catch(console.error);
});

router.get('/api/tasks/config', (_req, res) => {
  res.json({ success: true, config: _cronScheduler.getConfig() });
});

router.put('/api/tasks/config', (req, res) => {
  _cronScheduler.updateConfig(req.body);
  res.json({ success: true, config: _cronScheduler.getConfig() });
});

function getHeartbeatFilePath(): string {
  const workspacePath = getConfig().getWorkspacePath();
  return path.join(workspacePath, 'HEARTBEAT.md');
}

function readHeartbeatInstructions(): string {
  const heartbeatPath = getHeartbeatFilePath();
  try {
    if (!fs.existsSync(heartbeatPath)) return '';
    return fs.readFileSync(heartbeatPath, 'utf-8');
  } catch {
    return '';
  }
}

const HEARTBEAT_SILENCE_RULE = [
  '- If no action was taken or nothing applies, reply exactly HEARTBEAT_OK and nothing else. This is the silence token and must not notify the user.',
  '- When creating or editing any HEARTBEAT.md for yourself or another agent, always keep this HEARTBEAT_OK silence rule in that file.',
].join('\n');

function ensureHeartbeatSilenceRule(content: string): string {
  const raw = String(content || '').trimEnd();
  const base = raw || '# HEARTBEAT.md';
  if (/heartbeat[\s_-]*ok/i.test(base) && /silence token|nothing else|must not notify/i.test(base)) {
    return `${base}\n`;
  }
  return `${base}\n\n## Silence Rule\n${HEARTBEAT_SILENCE_RULE}\n`;
}

function writeHeartbeatInstructions(content: string): string {
  const heartbeatPath = getHeartbeatFilePath();
  fs.mkdirSync(path.dirname(heartbeatPath), { recursive: true });
  fs.writeFileSync(heartbeatPath, ensureHeartbeatSilenceRule(content), 'utf-8');
  return heartbeatPath;
}

function getAgentHeartbeatFilePath(agentId: string): string {
  const normalized = String(agentId || 'main').trim() || 'main';
  const workspacePath = getConfig().getWorkspacePath();
  if (normalized === 'main' || normalized === 'default') return path.join(workspacePath, 'HEARTBEAT.md');

  const subagentPath = path.join(workspacePath, '.prometheus', 'subagents', normalized);
  if (fs.existsSync(subagentPath)) return path.join(subagentPath, 'HEARTBEAT.md');

  const agent = getAgentById(normalized);
  if (agent) return path.join(ensureAgentWorkspace(agent), 'HEARTBEAT.md');

  return path.join(subagentPath, 'HEARTBEAT.md');
}

function writeAgentHeartbeatInstructions(agentId: string, content: string): string {
  const heartbeatPath = getAgentHeartbeatFilePath(agentId);
  fs.mkdirSync(path.dirname(heartbeatPath), { recursive: true });
  fs.writeFileSync(heartbeatPath, ensureHeartbeatSilenceRule(content), 'utf-8');
  return heartbeatPath;
}

function normalizeHeartbeatUpdate(body: any): {
  enabled?: boolean;
  intervalMinutes?: number;
  model?: string;
  reviewTeamsAfterRun?: boolean;
} {
  const next: {
    enabled?: boolean;
    intervalMinutes?: number;
    model?: string;
    reviewTeamsAfterRun?: boolean;
  } = {};
  if (typeof body?.enabled === 'boolean') next.enabled = body.enabled;

  const rawInterval = Number(body?.interval_minutes ?? body?.intervalMinutes);
  if (Number.isFinite(rawInterval)) {
    next.intervalMinutes = Math.max(1, Math.min(1440, Math.floor(rawInterval)));
  }

  if (typeof body?.model === 'string') next.model = body.model.trim();

  const reviewFlag = body?.review_teams_after_run ?? body?.reviewTeamsAfterRun;
  if (typeof reviewFlag === 'boolean') next.reviewTeamsAfterRun = reviewFlag;

  return next;
}

function buildHeartbeatSettingsPayload(): {
  enabled: boolean;
  interval_minutes: number;
  model: string;
  review_teams_after_run: boolean;
  instructions: string;
  path: string;
  precheck: any;
  last_result: string | null;
  last_gate: any;
  gate_stats: any;
} {
  const cfg = _heartbeatRunner.getConfig();
  const instructions = readHeartbeatInstructions();
  const gateStatus = _heartbeatRunner.getAgentGateStatus?.('main') || null;
  return {
    enabled: cfg.enabled,
    interval_minutes: cfg.intervalMinutes,
    model: cfg.model || '',
    review_teams_after_run: cfg.reviewTeamsAfterRun === true,
    instructions,
    path: getHeartbeatFilePath(),
    precheck: _heartbeatRunner.getAgentConfig('main').precheck || null,
    last_result: gateStatus?.lastResult ?? null,
    last_gate: gateStatus?.lastGate ?? null,
    gate_stats: gateStatus?.gateStats ?? null,
  };
}

/** A bad run gate is the caller's input error (400), not a server fault. */
function runGateErrorStatus(err: any): number {
  return err instanceof RunGateConfigError ? 400 : 500;
}

router.get('/api/settings/heartbeat', (_req, res) => {
  res.json({ success: true, heartbeat: buildHeartbeatSettingsPayload() });
});

router.post('/api/settings/heartbeat', (req, res) => {
  try {
    const update = normalizeHeartbeatUpdate(req.body || {});
    // The gate is validated first (an invalid gate saves nothing, 400) and applied last, after the other settings.
    const hasGate = Object.prototype.hasOwnProperty.call(req.body || {}, 'precheck');
    const gate = hasGate ? normalizeSchedulePrecheck(req.body.precheck, 'agent') : undefined;
    _heartbeatRunner.updateConfig(update);
    if (typeof req.body?.instructions === 'string') {
      writeHeartbeatInstructions(req.body.instructions);
    }
    if (hasGate) _heartbeatRunner.updateAgentConfig('main', { precheck: gate ?? null });
    res.json({ success: true, heartbeat: buildHeartbeatSettingsPayload() });
  } catch (err: any) {
    res.status(runGateErrorStatus(err)).json({ success: false, error: err?.message || 'Failed to save heartbeat settings' });
  }
});

router.get('/api/heartbeat/config', (_req, res) => {
  res.json({ success: true, config: _heartbeatRunner.getConfig() });
});

router.put('/api/heartbeat/config', (req, res) => {
  const cfg = _heartbeatRunner.updateConfig(normalizeHeartbeatUpdate(req.body || {}));
  res.json({ success: true, config: cfg });
});

// ─── Background Task Kanban API ─────────────────────────────────────────────────

function buildHeartbeatCompatConfig(): {
  enabled: boolean;
  interval_minutes: number;
  model: string;
  review_teams_after_run: boolean;
} {
  const cfg = _heartbeatRunner.getConfig();
  return {
    enabled: cfg.enabled,
    interval_minutes: cfg.intervalMinutes,
    model: cfg.model || '',
    review_teams_after_run: cfg.reviewTeamsAfterRun === true,
  };
}

router.get('/api/bg-tasks/heartbeat/config', (_req, res) => {
  res.json({ success: true, config: buildHeartbeatCompatConfig() });
});

router.put('/api/bg-tasks/heartbeat/config', (req, res) => {
  const update = normalizeHeartbeatUpdate(req.body || {});
  const cfg = _heartbeatRunner.updateConfig(update);
  if (typeof req.body?.instructions === 'string') {
    writeHeartbeatInstructions(req.body.instructions);
  }
  res.json({
    success: true,
    config: {
      enabled: cfg.enabled,
      interval_minutes: cfg.intervalMinutes,
      model: cfg.model || '',
      review_teams_after_run: cfg.reviewTeamsAfterRun === true,
    },
    heartbeat: buildHeartbeatSettingsPayload(),
  });
});

// ─── Per-Agent Heartbeat API ─────────────────────────────────────────────────

router.get('/api/heartbeat/agents', (_req, res) => {
  try {
    // The configured agent registry is authoritative.  Register newly-created
    // agents on demand, and never return a runner entry for a deleted agent or
    // an old workspace directory.
    const configured = getAgents().filter((agent: any) => agent && agent.id !== 'main' && agent.default !== true);
    const configuredIds = new Set(configured.map((agent: any) => String(agent.id)));
    for (const agent of configured) {
      _heartbeatRunner.registerAgent(agent.id, ensureAgentWorkspace(agent));
    }
    const agents = _heartbeatRunner.listAgentConfigs().filter((agent: any) => configuredIds.has(String(agent.agentId)));
    res.json({ success: true, agents });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message });
  }
});

router.get('/api/heartbeat/agents/:agentId', (req, res) => {
	try {
	    const agentId = String(req.params.agentId || '').trim();
	    if (!agentId) { res.status(400).json({ success: false, error: 'agentId required' }); return; }
	    const config = _heartbeatRunner.getAgentConfig(agentId);
	    const gateStatus = _heartbeatRunner.getAgentGateStatus?.(agentId) || null;
	    res.json({ success: true, agentId, config, lastResult: gateStatus?.lastResult ?? null, lastRunAt: gateStatus?.lastRunAt ?? null, lastGate: gateStatus?.lastGate ?? null, gateStats: gateStatus?.gateStats ?? null });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message });
  }
});

router.put('/api/heartbeat/agents/:agentId', (req, res) => {
	try {
	    const agentId = String(req.params.agentId || '').trim();
	    if (!agentId) { res.status(400).json({ success: false, error: 'agentId required' }); return; }
	    const body = req.body || {};
    const partial: Record<string, any> = {};
    if (typeof body.enabled === 'boolean') partial.enabled = body.enabled;
    const rawInterval = Number(body.interval_minutes ?? body.intervalMinutes);
    if (Number.isFinite(rawInterval)) partial.intervalMinutes = Math.max(1, Math.min(1440, Math.floor(rawInterval)));
    if (typeof body.model === 'string') partial.model = body.model.trim();
    if (Object.prototype.hasOwnProperty.call(body, 'precheck')) partial.precheck = body.precheck; // null removes it
    const config = _heartbeatRunner.updateAgentConfig(agentId, partial);
    const heartbeatPath = typeof body.instructions === 'string'
      ? writeAgentHeartbeatInstructions(agentId, body.instructions)
      : undefined;

    // Optionally also register the agent if not already registered
    // (handles UI enabling an agent that wasn't registered at startup)
    const workspacePath = (() => {
      try {
        const subagentPath = path.join(getConfig().getWorkspacePath(), '.prometheus', 'subagents', agentId);
        if (fs.existsSync(subagentPath)) return subagentPath;
        return getConfig().getWorkspacePath();
      } catch { return getConfig().getWorkspacePath(); }
    })();
    _heartbeatRunner.registerAgent(agentId, workspacePath);

    broadcastWS({ type: 'heartbeat_agent_config_updated', agentId, config });
    res.json({ success: true, agentId, config, path: heartbeatPath });
  } catch (err: any) {
    res.status(runGateErrorStatus(err)).json({ success: false, error: err?.message });
  }
});

router.post('/api/heartbeat/agents/:agentId/tick', async (req, res) => {
	try {
	    const agentId = String(req.params.agentId || '').trim();
	    if (!agentId) { res.status(400).json({ success: false, error: 'agentId required' }); return; }
	    const force = req.body?.force === true; // "Run anyway": skip the run gate for this one tick
	    res.json({ success: true, message: `Heartbeat tick queued for "${agentId}"${force ? ' (run gate skipped)' : ''}` });
    _heartbeatRunner.tick(agentId, { force }).catch((err: any) =>
      console.warn(`[HeartbeatRunner] Manual tick failed for "${agentId}":`, err?.message)
    );
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message });
  }
});
// Needs-you inbox: every pending record that is blocked on Raul, normalized for the Tasks page.
router.get('/api/needs-you', (req, res) => {
  try {
    const decisions: TaskDecision[] | undefined = req.query.history === '1' ? [] : undefined;
    const items = collectNeedsYouItems(decisions);
    notifyNeedsYouChanged(items.map((item) => item.id).sort().join('|'));
    res.json({ success: true, items, decisions, count: items.length, generatedAt: new Date().toISOString() });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || 'Failed to load needs-you items' });
  }
});

const ATTENTION_STATUSES = new Set(['paused', 'stalled', 'needs_assistance', 'awaiting_user_input', 'failed']);
/** Compact (<=320 chars) attention text for list cards. Priority: pending question > pause analysis > last assistant recovery turn > failure summary. */
export function buildTaskAttentionMessage(task: any): string | undefined {
  if (!task || !ATTENTION_STATUSES.has(String(task.status || ''))) return undefined;
  const pick = (value: unknown) => (typeof value === 'string' && value.trim() ? value.replace(/\s+/g, ' ').trim().slice(0, 320) : '');
  const recoveryTail = (() => {
    if (typeof task.recoveryAssistantTail === 'string') return task.recoveryAssistantTail;
    const turns = Array.isArray(task.recoveryConversation) ? task.recoveryConversation : [];
    for (let i = turns.length - 1; i >= 0; i--) if (turns[i]?.role === 'assistant' && turns[i]?.content) return turns[i].content;
    return '';
  })();
  return pick(task.pendingClarificationQuestion)
    || pick(task.pauseAnalysisMessage ?? task.pauseAnalysis?.message)
    || pick(recoveryTail)
    || (task.status === 'failed' ? pick(task.finalSummary) : '')
    || undefined;
}

router.get('/api/bg-tasks', (req, res) => {
  const requestedLimit = Number(req.query.limit || 0);
  const limit = Number.isFinite(requestedLimit) && requestedLimit > 0 ? Math.max(1, Math.min(500, Math.floor(requestedLimit))) : undefined;
  const compact = String(req.query.mobile || '') === '1' || String(req.query.compact || '') === '1';
  // ?finished=N (+ optional q) opts into the windowed list: all unfinished work plus the newest N finished
  // rows and exact finished totals. Sort and window the raw summaries first so only shipped rows pay for
  // projection and model-ref lookups. Stable sort over the same input order keeps the legacy row order.
  const listWindow = parseBgTaskListWindow(req.query as Record<string, unknown>);
  const entries = [
    ...listTaskSummaries({ limit }).map((task: any) => ({ task, planned: false })),
    ...listPlannedChatRuns(collectNeedsYouItems()).map((task: any) => ({ task, planned: true })),
  ].sort((a, b) => Number(b.task.startedAt || 0) - Number(a.task.startedAt || 0));
  const windowed = listWindow ? windowBgTaskList(entries, listWindow, (entry) => entry.task) : null;
  const modelDeps = taskModelRefDeps();
  const tasks = (windowed ? windowed.items : entries)
    .map(({ task, planned }) => withModelRef(planned ? task : projectBgTaskRow(task, compact), modelDeps));
  res.json({ success: true, tasks: limit ? tasks.slice(0, limit) : tasks, ...(windowed ? windowed.meta : {}) });
});

// New-chat landing (F2): running work, needs-you count and plan usage in one small payload.
router.get('/api/new-chat/glance', async (_req, res) => {
  try {
    const { buildNewChatGlance, readGlanceName, readGlanceUsage } = require('../new-chat-glance');
    const needsYou = collectNeedsYouItems();
    const modelDeps = taskModelRefDeps();
    const tasks = [...listTaskSummaries({ status: ['running'] }), ...listPlannedChatRuns(needsYou)]
      .map((task: any) => withModelRef(task, modelDeps));
    let usage: any[] = [];
    try {
      // Cached rows answer at once; a stale entry refreshes in the background (see readGlanceUsage).
      usage = await readGlanceUsage(async () => {
        const { listCredentialedModelProviderIds } = require('../../providers/usage-awareness');
        const { getProviderUsageLimits } = require('../../providers/provider-usage-limits');
        const data: any = await getProviderUsageLimits(listCredentialedModelProviderIds());
        return Array.isArray(data?.providers) ? data.providers : [];
      });
    } catch { /* usage is optional on the landing */ }
    let projects: any[] = [];
    try { projects = require('../projects/project-store').listProjects(); } catch { /* projects are optional on the landing */ }
    // Current indexed goals only; never scan historical transcripts on the landing path.
    const { listMainChatGoalRecords } = require('../session') as typeof import('../session');
    const goals = listMainChatGoalRecords({ includeHistory: false });
    const glance = buildNewChatGlance({ name: readGlanceName(getConfig().getWorkspacePath()), tasks, needsYou, usage, projects, goals });
    res.json({ success: true, ...glance });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || 'Failed to build the new-chat glance' });
  }
});

/** delivery_send updates saved in a task_<id> session before they became evidence rows. */
function taskHistoryDeliveries(taskId: string): any[] {
  try {
    const sid = `task_${taskId}`;
    if (!deliverySessionExists(sid)) return [];
    return taskDeliveryBackfill(taskId, getDeliverySession(sid)?.history || []);
  } catch {
    return [];
  }
}

/** Oldest first: the Evidence renderer shows newest on top by reversing. */
function chronologicalEvidence(entries: any[]): any[] {
  return entries
    .map((entry, index) => ({ entry, index, t: Number(entry?.t || entry?.timestamp || 0) }))
    .sort((a, b) => (a.t && b.t ? a.t - b.t : 0) || a.index - b.index)
    .map(({ entry }) => entry);
}

// Never create, repair or touch a chat as a side effect of opening Activity.
async function activityHistory(id: string) {
  if (!isSafeStorageId(id) || id.trim() !== id) return [];
  const warm = getLoadedSession(id);
  if (warm) return warm.id === id ? warm.history : [];
  try {
    const file = getSessionPath(id);
    if ((await fs.promises.stat(file)).size > 16 * 1024 * 1024) return [];
    const saved = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    return saved.id === id && Array.isArray(saved.history) ? saved.history : [];
  } catch { return []; }
}

router.get('/api/bg-tasks/:id/turn', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const { id } = req.params;
  const cursor = req.query.cursor;
  if (Object.keys(req.query).some(key => key !== 'cursor') || (cursor !== undefined && typeof cursor !== 'string')) {
    res.status(400).json({ error: 'Expected only a page cursor' }); return;
  }
  try {
    const planned = id.startsWith('chat-plan:') ? readActivityRun(id.slice('chat-plan:'.length)) : undefined;
    const task = planned || (isSafeStorageId(id) ? loadTask(id) : undefined);
    if (!task || task.id !== id) { res.status(404).json({ error: 'Task not found' }); return; }
    const history = planned ? await activityHistory(planned.sessionId) : [];
    const view = projectTaskTurn(task, history, readActivityRun);
    const page = turnPage(view, typeof cursor === 'string' ? cursor : undefined);
    if (!page) { res.status(409).json({ error: 'Activity changed. Reload this turn.' }); return; }
    if (!cursor && req.get('If-None-Match') === `"${page.revision}"`) { res.status(304).end(); return; }
    res.set('ETag', `"${page.revision}"`).json(page);
  } catch { res.status(503).json({ error: 'Activity unavailable' }); }
});

router.get('/api/bg-tasks/:id', async (req, res) => {
  if (String(req.params.id || '').startsWith('chat-plan:')) {
    const planned = getPlannedChatRunDetail(req.params.id, collectNeedsYouItems());
    if (!planned) { res.status(404).json({ success: false, error: 'Task not found' }); return; }
    const entries = await readTaskNoteEvidence(path.join(getConfig().getWorkspacePath(), 'memory'), planned, listPlannedChatRuns());
    res.json({ success: true, task: { ...planned, evidenceBus: { entries } }, evidenceBus: { entries } });
    return;
  }
  const task = loadTask(req.params.id);
  if (!task) { res.status(404).json({ success: false, error: 'Task not found' }); return; }
  // Include evidence bus snapshot if available
  const bus = getEvidenceBusSnapshot(req.params.id);
  const evidenceBus = { ...bus, entries: chronologicalEvidence([...(bus?.entries || []), ...taskJournalNoteEvidence(task), ...taskHistoryDeliveries(task.id)]) };
  res.json({ success: true, task: { ...task, activityTarget: currentActivityTarget(task) }, evidenceBus });
});

// Evidence bus endpoint — returns the live bus for a task
router.get('/api/bg-tasks/:id/evidence', async (req, res) => {
  if (String(req.params.id || '').startsWith('chat-plan:')) {
    const planned = getPlannedChatRunDetail(req.params.id);
    const entries = planned ? await readTaskNoteEvidence(path.join(getConfig().getWorkspacePath(), 'memory'), planned, listPlannedChatRuns()) : [];
    res.json({ success: true, taskId: req.params.id, entries });
    return;
  }
  const bus = getEvidenceBusSnapshot(req.params.id);
  const task = loadTask(req.params.id);
  res.json({ success: true, taskId: req.params.id, entries: chronologicalEvidence([...(bus?.entries || []), ...taskJournalNoteEvidence(task || {}), ...(task ? taskHistoryDeliveries(task.id) : [])]), updatedAt: bus?.updatedAt });
});

function skillSlugFromTitle(title: string): string {
  return String(title || 'task-skill')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'task-skill';
}

function yamlString(value: string): string {
  return JSON.stringify(String(value || ''));
}

function buildSkillProposalContent(task: any): string {
  const title = String(task?.title || task?.prompt || 'Task skill').slice(0, 120);
  const slug = skillSlugFromTitle(title);
  const usefulJournal = Array.isArray(task?.journal)
    ? task.journal
      .filter((entry: any) => ['tool_call', 'tool_result', 'status_push', 'plan_mutation', 'resume'].includes(String(entry?.type || '')))
      .slice(-24)
      .map((entry: any, idx: number) => {
        const stamp = Number.isFinite(Number(entry?.t)) ? new Date(Number(entry.t)).toISOString() : 'unknown-time';
        return `${idx + 1}. ${stamp} ${entry?.type || 'status'}: ${String(entry?.content || '').slice(0, 900)}`;
      })
      .join('\n')
    : '';
  const plan = Array.isArray(task?.plan)
    ? task.plan.map((step: any, idx: number) => `${idx + 1}. ${step?.title || step?.text || step?.description || `Step ${idx + 1}`} [${step?.status || 'unknown'}]`).join('\n')
    : '';

  return [
    '---',
    `name: ${yamlString(slug)}`,
    `description: ${yamlString(`Draft skill distilled from task: ${title}`)}`,
    'category: coding',
    'risk: medium',
    'status: draft',
    `source_task_id: ${yamlString(String(task?.id || ''))}`,
    '---',
    '',
    `# ${title}`,
    '',
    'Use this skill when a future task resembles the workflow, tools, or failure modes captured from the source background task.',
    '',
    '## Trigger',
    '',
    `- Similar request: ${String(task?.prompt || task?.title || '').slice(0, 1000)}`,
    '- The task benefits from Prometheus running a repeatable coding/workspace procedure rather than improvising every step.',
    '',
    '## Workflow',
    '',
    plan || '- Inspect the current workspace state before acting.\n- Reuse the validated command and file-editing flow from the journal below.\n- Verify with the smallest meaningful test/build command.',
    '',
    '## Verified Outcome',
    '',
    task?.finalSummary ? String(task.finalSummary).slice(0, 2000) : '- Fill this in after reviewing the completed task outcome.',
    '',
    '## Operational Notes',
    '',
    '- Keep edits scoped to files relevant to the request.',
    '- Prefer supervised process runs for commands so output, exit state, and cancellation remain visible in the task panel.',
    '- Do not install this draft until a human reviews and trims the captured journal into durable instructions.',
    '',
    '## Source Journal',
    '',
    usefulJournal || '- No useful journal snippets were captured.',
    '',
  ].join('\n');
}

router.post('/api/bg-tasks/:id/skill-proposal', (req, res) => {
  try {
    const task = loadTask(req.params.id);
    if (!task) { res.status(404).json({ success: false, error: 'Task not found' }); return; }
    const content = buildSkillProposalContent(task);
    const slug = skillSlugFromTitle(task.title || task.prompt || task.id);
    const dir = path.join(_CONFIG_DIR_PATH || getConfig().getConfigDir(), 'skills', 'proposals', `${slug}-${Date.now()}`);
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, 'SKILL.md');
    fs.writeFileSync(filePath, content, 'utf-8');
    appendJournal(task.id, { type: 'status_push' as any, content: `Draft skill proposal created: ${filePath}` });
    broadcastWS({ type: 'skill_proposal_created', taskId: task.id, path: filePath, title: task.title || slug });
    res.json({ success: true, path: filePath, content });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || 'Failed to create skill proposal' });
  }
});

// Schedule memory endpoint — returns persistent memory for a schedule
router.get('/api/schedules/:scheduleId/memory', (req, res) => {
  const mem = loadScheduleMemory(req.params.scheduleId);
  if (!mem) { res.json({ success: true, memory: null, scheduleId: req.params.scheduleId }); return; }
  res.json({ success: true, memory: mem });
});

// Schedule run log endpoint
router.get('/api/schedules/:scheduleId/run-log', (req, res) => {
  const log = loadRunLog(req.params.scheduleId);
  res.json({ success: true, scheduleId: req.params.scheduleId, runs: log.runs });
});

// Ephemeral one-shot background executions (additive)
router.get('/api/background', (req, res) => {
  const { listBackgroundStatuses } = getTaskRunnerRuntime();
  const spawnerSessionId = String(req.query.sessionId || req.query.spawnerSessionId || '').trim();
  let statuses = listBackgroundStatuses();
  if (spawnerSessionId) {
    statuses = statuses.filter((status: any) => String(status?.spawnerSessionId || '').trim() === spawnerSessionId);
  }
  res.json({ success: true, statuses });
});

router.get('/api/background/:id/status', (req, res) => {
  // The agent sheet renders the assignment, so this UI route carries the full
  // prompt; model tool polls use backgroundStatus (preview only).
  const { backgroundUiStatus } = getTaskRunnerRuntime();
  const status = backgroundUiStatus(String(req.params.id || ''));
  if (!status) { res.status(404).json({ success: false, error: 'Background task not found' }); return; }
  res.json({ success: true, status });
});

router.get('/api/background/:id/progress', (req, res) => {
  const { backgroundProgress } = getTaskRunnerRuntime();
  const status = backgroundProgress(String(req.params.id || ''));
  if (!status) { res.status(404).json({ success: false, error: 'Background task not found' }); return; }
  res.json({ success: true, status });
});

router.get('/api/background/:id/stream', (req, res) => {
  const { backgroundAgentStreamReplay } = getTaskRunnerRuntime();
  const after = Math.max(0, Math.floor(Number(req.query.after || 0)) || 0);
  const replay = backgroundAgentStreamReplay(String(req.params.id || ''), after);
  if (!replay) { res.status(404).json({ success: false, error: 'Background task not found' }); return; }
  res.json({ success: true, ...replay });
});

router.post('/api/background/:id/join', async (req, res) => {
  const { backgroundJoin } = getTaskRunnerRuntime();
  const joinPolicy = String(req.body?.join_policy || req.body?.joinPolicy || '').trim();
  const timeoutRaw = Number(req.body?.timeout_ms ?? req.body?.timeoutMs);
  const joined = await backgroundJoin({
    backgroundId: String(req.params.id || ''),
    joinPolicy: (joinPolicy === 'wait_all' || joinPolicy === 'wait_until_timeout' || joinPolicy === 'best_effort_merge')
      ? (joinPolicy as any)
      : undefined,
    timeoutMs: Number.isFinite(timeoutRaw) ? timeoutRaw : undefined,
  });
  if (!joined) { res.status(404).json({ success: false, error: 'Background task not found' }); return; }
  res.json({ success: true, joined });
});

router.delete('/api/bg-tasks/:id', (req, res) => {
  const ok = deleteTask(req.params.id);
  if (!ok) { res.status(404).json({ success: false, error: 'Task not found' }); return; }
  res.json({ success: true });
});

router.post('/api/bg-tasks/:id/cancel', (req, res) => {
  const task = loadTask(req.params.id);
  if (!task) { res.status(404).json({ success: false, error: 'Task not found' }); return; }
  if (isImmutableCompletedAgentTask(task)) {
    res.status(409).json({ success: false, code: 'completed_agent_task_immutable', error: `Completed subagent task "${task.title}" is immutable.` });
    return;
  }
  if (['complete', 'completed', 'succeeded', 'failed', 'cancelled'].includes(String(task.status || '').toLowerCase())) {
    res.status(409).json({ success: false, error: `Task is already ${task.status}.` });
    return;
  }
  const reason = String(req.body?.reason || 'Cancelled from Mobile V2.').trim().slice(0, 300) || 'Cancelled from Mobile V2.';
  if (!BackgroundTaskRunner.cancelTask(task.id, reason)) {
    res.status(404).json({ success: false, error: 'Task not found' });
    return;
  }
  res.json({ success: true, task: loadTask(task.id) });
});

function buildTaskResumeInstruction(task: any, mode: 'resume' | 'restart'): string {
  const snapshot = task.pauseSnapshot || buildTaskPauseSnapshot(task);
  const totalSteps = Math.max(1, Number(snapshot.totalSteps || task.plan?.length || 1));
  const currentStep = Math.min(Number(snapshot.currentStepIndex || 0) + 1, totalSteps);
  const recentJournal = Array.isArray(task.journal)
    ? task.journal.slice(-16).map((entry: any, idx: number) => {
      const stamp = Number.isFinite(Number(entry?.t)) ? new Date(Number(entry.t)).toISOString() : 'unknown-time';
      return `${idx + 1}. [${entry?.type || 'status'}] (${stamp}) ${String(entry?.content || '').slice(0, 500)}`;
    }).join('\n')
    : '(none)';
  const runContext = [
    task.finalSummary ? `Previous final summary/error: ${String(task.finalSummary).slice(0, 1600)}` : '',
    task.pauseReason ? `Pause/failure reason: ${task.pauseReason}` : '',
    task.lastToolCall ? `Last tool call before interruption/failure: ${task.lastToolCall}` : '',
  ].filter(Boolean).join('\n');

  if (mode === 'restart') {
    return [
      '[TASK RESTARTED AFTER FAILED RUN]',
      `Original task: ${task.prompt || task.title || '(none)'}`,
      '',
      'The previous run failed or was stopped before completion. You are starting a fresh attempt, but you must use the prior run as context.',
      runContext ? `\nWhat happened last run:\n${runContext}` : '',
      '',
      'Prior progress snapshot:',
      formatTaskPauseSnapshot(snapshot, { maxChars: 24_000 }),
      '',
      'Recent task journal:',
      recentJournal,
      '',
      'Restart instructions:',
      '- Start again from step 1 with awareness of what happened last run.',
      '- Do not blindly repeat the same failing action; adjust based on the prior error, last tool call, and journal.',
      '- If the task requires current browser/file/system state, inspect it fresh before acting.',
      '- Continue through the plan and call step_complete after each completed step.',
      '[/TASK RESTARTED AFTER FAILED RUN]',
    ].filter(Boolean).join('\n');
  }

  return [
    '[TASK RESUMED AFTER INTERRUPTION]',
    `Original task: ${task.prompt || task.title || '(none)'}`,
    '',
    `The task was interrupted and is now being resumed at step ${currentStep}/${totalSteps}.`,
    runContext ? `\nInterruption context:\n${runContext}` : '',
    '',
    'Progress snapshot:',
    formatTaskPauseSnapshot(snapshot, { maxChars: 24_000 }),
    '',
    'Recent task journal:',
    recentJournal,
    '',
    'Resume instructions:',
    '- Continue from the current step; do not restart completed work.',
    '- Use the completed plan steps, journal, and transcript to understand what was already done.',
    '- If the task requires current browser/file/system state, inspect it fresh before acting.',
    '- If the interruption happened mid-tool or mid-page action, re-check state before retrying that action.',
    '- Continue through the plan and call step_complete after each completed step.',
    '[/TASK RESUMED AFTER INTERRUPTION]',
  ].filter(Boolean).join('\n');
}

function persistTaskPauseSnapshot(taskId: string, reason: string): void {
  const task = loadTask(taskId);
  if (!task) return;
  task.pauseSnapshot = buildTaskPauseSnapshot(task);
  task.resumeBrief = undefined;
  saveTask(task);
  appendJournal(taskId, {
    type: 'pause',
    content: `Task interrupted by pause: ${reason}`,
  });
}

function launchTaskRunner(taskId: string): void {
  const runner = new BackgroundTaskRunner(taskId, _handleChat, _makeBroadcastForTask(taskId), _telegramChannel);
  runner.start().catch(err => console.error(`[BackgroundTaskRunner] Resume ${taskId} error:`, err.message));
}

router.post('/api/bg-tasks/:id/pause', (req, res) => {
  const existingTask = loadTask(req.params.id);
  if (!existingTask) { res.status(404).json({ success: false, error: 'Task not found' }); return; }
  if (isImmutableCompletedAgentTask(existingTask)) {
    res.status(409).json({ success: false, code: 'completed_agent_task_immutable', error: `Completed subagent task "${existingTask.title}" is immutable.` });
    return;
  }
  const task = updateTaskStatus(req.params.id, 'paused', { pauseReason: 'user_pause' });
  if (!task) { res.status(404).json({ success: false, error: 'Task not found' }); return; }
  persistTaskPauseSnapshot(req.params.id, 'user_pause');
  BackgroundTaskRunner.requestPause(req.params.id);
  const sid = task.sessionId || 'default';
  const ws = getWorkspace(sid) || (getConfig().getConfig() as any).workspace?.path || '';
  if (ws) {
    hookBus.fire({
      type: 'command:stop',
      sessionId: sid,
      workspacePath: ws,
      timestamp: Date.now(),
    }).catch((err: any) => console.warn('[hooks] command:stop error:', err?.message || err));
  }
  res.json({ success: true });
});

router.post('/api/bg-tasks/:id/resume', async (req, res) => {
  if (String(req.params.id).startsWith('chat-plan:')) {
    const result = await continuePlannedChat(req.params.id);
    res.status(result.success ? 202 : 409).json(result);
    return;
  }
  const task = loadTask(req.params.id);
  if (!task) { res.status(404).json({ success: false, error: 'Task not found' }); return; }
  const resumableStatuses: TaskStatus[] = ['paused', 'queued', 'stalled', 'needs_assistance', 'awaiting_user_input', 'running'];
  if (resumableStatuses.includes(task.status as TaskStatus)) {
    // If status is 'running' but no active runner exists, the runner died without cleanup.
    // Treat it as resumable — reset to queued and start a fresh runner.
    if (task.status === 'running' && BackgroundTaskRunner.isRunning(task.id)) {
      res.json({ success: false, error: 'Task is already actively running.' });
      return;
    }
    // Status is 'running' but runner is dead — clear any ghost activeRunners entry before relaunching
    if (task.status === 'running') {
      BackgroundTaskRunner.forceRelease(task.id);
    }
    task.pauseSnapshot = task.pauseSnapshot || buildTaskPauseSnapshot(task);
    const resumeInstruction = buildTaskResumeInstruction(task, 'resume');
    task.resumeContext = {
      ...(task.resumeContext || { messages: [], browserSessionActive: false, round: 0, orchestrationLog: [] }),
      onResumeInstruction: resumeInstruction,
    };
    task.resumeBrief = {
      createdAt: Date.now(),
      content: resumeInstruction,
      approvedAction: 'resume',
    };
    task.selfHealAttempts = 0;
    task.resynthAttempts = 0;
    saveTask(task);
    appendJournal(task.id, {
      type: 'resume',
      content: `Task resumed with interruption context at step ${task.currentStepIndex + 1}/${Math.max(1, task.plan.length)}.`,
    });
    updateTaskStatus(task.id, 'queued');
    launchTaskRunner(task.id);
    res.json({ success: true });
  } else {
    res.json({ success: false, error: task.status === 'failed' ? 'Failed tasks must be restarted.' : `Task status is ${task.status}, cannot resume` });
  }
});

router.post('/api/bg-tasks/:id/restart', (req, res) => {
  const task = loadTask(req.params.id);
  if (!task) { res.status(404).json({ success: false, error: 'Task not found' }); return; }
  if (isImmutableCompletedAgentTask(task)) {
    res.status(409).json({
      success: false,
      code: 'completed_agent_task_immutable',
      error: `Completed subagent task "${task.title}" cannot be restarted. Delegate the next milestone or follow-up as a new task.`,
    });
    return;
  }
  if (task.status === 'running' && BackgroundTaskRunner.isRunning(task.id)) {
    res.json({ success: false, error: 'Task is already actively running.' });
    return;
  }
  if (task.status === 'running') BackgroundTaskRunner.forceRelease(task.id);

  task.pauseSnapshot = task.pauseSnapshot || buildTaskPauseSnapshot(task);
  const restartInstruction = buildTaskResumeInstruction(task, 'restart');
  task.status = 'queued';
  task.pauseReason = undefined;
  task.currentStepIndex = 0;
  task.completedAt = undefined;
  task.finalSummary = undefined;
  task.lastToolCall = undefined;
  task.lastToolCallAt = undefined;
  task.lastProgressAt = Date.now();
  task.selfHealAttempts = 0;
  task.resynthAttempts = 0;
  task.plan = (task.plan || []).map((step: any, idx: number) => ({
    ...step,
    index: idx,
    status: 'pending',
    completedAt: undefined,
  }));
  task.resumeContext = {
    ...(task.resumeContext || { messages: [], browserSessionActive: false, round: 0, orchestrationLog: [] }),
    messages: [],
    browserSessionActive: false,
    browserUrl: undefined,
    round: 0,
    orchestrationLog: [],
    fileOpState: undefined,
    onResumeInstruction: restartInstruction,
  };
  task.resumeBrief = {
    createdAt: Date.now(),
    content: restartInstruction,
    approvedAction: 'rerun',
  };
  saveTask(task);
  reopenFailedProposal(task.proposalExecution?.proposalId, task.id);
  appendJournal(task.id, { type: 'resume', content: 'Failed task restarted with previous-run context.' });
  launchTaskRunner(task.id);
  res.json({ success: true });
});

// ─── Error Response Endpoint ────────────────────────────────────────────────
// Receives structured user response to a task error, injects it as a resume
// instruction, and relaunches the task runner so the agent acts on it.
router.post('/api/bg-tasks/:id/error-response', async (req: any, res: any) => {
  const task = loadTask(req.params.id);
  if (!task) { res.status(404).json({ success: false, error: 'Task not found' }); return; }
  if (isImmutableCompletedAgentTask(task)) {
    res.status(409).json({ success: false, code: 'completed_agent_task_immutable', error: `Completed subagent task "${task.title}" cannot accept recovery actions. Delegate a new follow-up task.` });
    return;
  }

  const { action, category, inputs } = req.body || {};
  if (!action) { res.status(400).json({ success: false, error: 'action is required' }); return; }

  // Build a clear natural-language injection the agent will see on its next round
  let instruction = '';

  if (action === 'cancel') {
    // User wants to stop — mark failed and return
    updateTaskStatus(task.id, 'failed', { pauseReason: undefined });
    appendJournal(task.id, { type: 'status_push', content: 'User cancelled task via error response.' });
    res.json({ success: true, resumed: false });
    return;
  }

  if (action === 'credentials' && inputs?.email) {
    instruction = [
      `CRITICAL INSTRUCTION (from user — error response):`,
      `The user has provided login credentials to resolve the authentication error.`,
      `Email: ${inputs.email}`,
      `Password: [PROVIDED — use the credential ID to retrieve it]`,
      ``,
      `Your next steps:`,
      `1. Return to the login form on the page`,
      `2. Fill the email field with: ${inputs.email}`,
      `3. Fill the password field with the provided password`,
      `4. Click the login/submit button`,
      `5. If a 2FA/verification code is requested next, pause and ask the user`,
      `6. Do NOT retry with the same credentials if login fails — pause and ask user instead`,
    ].join('\n');

    // Store credentials securely if credential handler is available
    try {
      const credHandler = getCredentialHandler();
      const credId = credHandler.store(task.id, 'auth', { email: inputs.email, password: inputs.password || '' });
      instruction += `\nCredential ID (for secure retrieval): ${credId}`;
      getErrorAudit(path.join(_CONFIG_DIR_PATH, 'logs', 'audit.log')).logCredentialProvided(task.id, 'auth');
    } catch {}

  } else if (action === 'verification_code' && inputs?.code) {
    instruction = [
      `CRITICAL INSTRUCTION (from user — error response):`,
      `The user has provided the verification/2FA code: ${inputs.code}`,
      ``,
      `Your next steps:`,
      `1. Find the verification code input field on the page`,
      `2. Fill it with: ${inputs.code}`,
      `3. Submit/confirm the code`,
      `4. Continue the original task after successful verification`,
    ].join('\n');

  } else if (action === 'manual_complete') {
    instruction = [
      `CRITICAL INSTRUCTION (from user — error response):`,
      `The user has manually completed the CAPTCHA or challenge.`,
      `The page should now be accessible. Continue from where you left off.`,
      `Take a fresh browser_observe(action:"snapshot") to see the current page state before proceeding.`,
    ].join('\n');

  } else if (action === 'retry_now' || action === 'retry_delay') {
    const delayMs = action === 'retry_delay' ? 30000 : 0;
    if (delayMs > 0) await new Promise(r => setTimeout(r, delayMs));
    instruction = [
      `CRITICAL INSTRUCTION (from user — error response):`,
      `The user has requested a retry after the network/service error.`,
      `Retry the last failed operation. If it fails again, pause for assistance.`,
    ].join('\n');

  } else if (action === 'skip_content' || action === 'skip_step' || action === 'skip') {
    instruction = [
      `CRITICAL INSTRUCTION (from user — error response):`,
      `The user has chosen to skip this step/content.`,
      `Do not attempt this step again. Move on to the next task step.`,
      `Mark this step as skipped and continue.`,
    ].join('\n');

  } else if (action === 'grant_permission') {
    instruction = [
      `CRITICAL INSTRUCTION (from user — error response):`,
      `The user has granted permission or resolved the access issue.`,
      `Retry the operation that was blocked. If still denied, skip and continue.`,
    ].join('\n');

  } else if (action === 'google' || action === 'oauth') {
    const provider = inputs?.provider || 'Google';
    instruction = [
      `CRITICAL INSTRUCTION (from user — error response):`,
      `The user wants to use ${provider} OAuth sign-in.`,
      `Find and click the "Sign in with ${provider}" button on the page.`,
      `The browser will handle the OAuth redirect. Wait for it to complete and return to the original page.`,
      `If a verification code or additional step is needed after OAuth, pause and ask the user.`,
    ].join('\n');

  } else {
    // Generic fallback — pass raw action as instruction
    instruction = [
      `CRITICAL INSTRUCTION (from user — error response):`,
      `User action: ${action}`,
      inputs ? `Additional context: ${JSON.stringify(inputs)}` : '',
      `Proceed accordingly. If unsure, take a fresh browser_observe(action:"snapshot") and reassess.`,
    ].filter(Boolean).join('\n');
  }

  // Inject instruction into resume context so the runner sees it immediately
  updateResumeContext(task.id, { onResumeInstruction: instruction });
  appendJournal(task.id, {
    type: 'status_push',
    content: `Error response received: action=${action} category=${category || 'unknown'}. Resuming task.`,
  });

  // Requeue and relaunch
  reopenFailedProposal(task.proposalExecution?.proposalId, task.id);
  updateTaskStatus(task.id, 'queued', { pauseReason: undefined });
  const runner = new BackgroundTaskRunner(task.id, _handleChat, _makeBroadcastForTask(task.id), _telegramChannel);
  runner.start().catch((err: any) => console.error(`[ErrorResponse] Task ${task.id} resume error:`, err.message));

  res.json({ success: true, resumed: true, action });
});

// Inject a user message into the task's session — lets the web UI chat directly with the task agent.
// If the task is paused/needs_assistance, it also resumes it so the agent sees and responds to the message.
router.post(['/api/bg-tasks/:id/message','/api/bg-tasks/:id/turn/message'], async (req: any, res: any) => {
  const task = loadTask(req.params.id);
  if (!task) { res.status(404).json({ success: false, error: 'Task not found' }); return; }
  if (/\/turn\/message\/?$/i.test(req.path) || Object.prototype.hasOwnProperty.call(req.body || {}, 'expectedActivity')) {
    // Activity reply: one dispatch per clientSendId. Everything below is synchronous (no await) so a
    // concurrent retry sees the receipt written before steerTask runs.
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const text = typeof body.message === 'string' ? body.message.trim() : '';
    const sendId = body.clientSendId;
    if (!text || text.length > 32000 || typeof sendId !== 'string' || !ACTIVITY_SEND_ID.test(sendId)
        || !body.expectedActivity || typeof body.expectedActivity !== 'object'
        || Object.keys(body).some(k => !['message','expectedActivity','clientSendId'].includes(k))) {
      res.status(400).json({ success:false, error:'Expected a text reply, task target and send id.' }); return;
    }
    const hash = activitySendHash(text, body.expectedActivity);
    const prior = findActivitySend(task, sendId);
    // A pending receipt from a send whose recording failed in this process was never dispatched,
    // so the promised identical retry may reserve it again. Any other pending receipt is uncertain.
    const reclaim = !!prior && prior.status === 'pending' && prior.hash === hash && isActivitySendUndispatched(task.id, sendId, hash);
    if (prior && !reclaim) {
      if (prior.hash !== hash) { res.status(409).json({ success:false, code:'send_id_conflict', error:'This send id was already used for a different reply.' }); return; }
      if (prior.status !== 'done') { res.status(409).json({ success:false, code:'delivery_uncertain', error:'This reply may already have been delivered. Check Activity before sending again.' }); return; }
      res.status(prior.code || 200).json({ ...(prior.result || {}), duplicate:true }); return;
    }
    const current = currentActivityTarget(task);
    if (!current || task.id !== req.params.id || !matchesActivityTarget(current,body.expectedActivity)) {
      res.status(409).json({ success:false, error:'Task execution changed. Check Activity before sending.' }); return;
    }
    if (!recordActivitySend(task.id, { id:sendId, hash, status:'pending', at:Date.now() }, loadTask, saveTask, reclaim)) {
      // Without a durable receipt a retry could dispatch twice, so nothing is sent. The write may still
      // have landed (e.g. a failed read-back), so remember that this send was never dispatched.
      markActivitySendUndispatched(task.id, sendId, hash);
      res.status(503).json({ success:false, code:'send_not_recorded', error:'Could not record this reply, so it was not sent. Try again.' }); return;
    }
    beginActivitySendDispatch(task.id, sendId);
    let steered;
    try { steered = steerTask(task.id,text,{source:'task_panel',resumeAfterMessage:current.action==='resume'}); }
    catch { // Partly applied: keep the receipt pending so retries report uncertainty instead of resending.
      res.status(409).json({ success:false, code:'delivery_uncertain', error:'This reply may already have been delivered. Check Activity before sending again.' }); return;
    }
    const code = steered.success ? 200 : 409, result = { success:steered.success, action:current.action };
    // If this write fails the pending receipt stays, so a retry reports delivery_uncertain, never resends.
    recordActivitySend(task.id, { id:sendId, hash, status:'done', at:Date.now(), code, result }, loadTask, saveTask);
    res.status(code).json(result); return;
  }
  if (isImmutableCompletedAgentTask(task)) {
    res.status(409).json({ success: false, code: 'completed_agent_task_immutable', error: `Completed subagent task "${task.title}" cannot accept more work. Delegate the next milestone or follow-up as a new task.` });
    return;
  }
  const userMessage = String(req.body?.message || '').trim();
  if (!userMessage) { res.status(400).json({ success: false, error: 'message is required' }); return; }

  const recoveryResult = await handleTaskRecoveryMessage(task.id, userMessage, {
    sourceSessionId: task.sessionId || task.originatingSessionId,
    source: 'task_panel',
  });
  if (recoveryResult.handled) {
    res.json({
      success: true,
      resumed: recoveryResult.resumed,
      reply: recoveryResult.reply,
      action: recoveryResult.action,
    });
    return;
  }

  const steer = steerTask(task.id, userMessage, { source: 'task_panel', resumeAfterMessage: true });
  res.json(steer);
});

// SSE stream for live task updates
router.get('/api/bg-tasks/:id/stream', (req, res) => {
  const taskId = req.params.id;
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');

  const send = (data: any) => {
    try { res.write(`data: ${JSON.stringify(data)}\n\n`); } catch {}
  };

  // Send current state immediately
  const task = loadTask(taskId);
  if (task) send({ type: 'snapshot', task });

  // Poll task file every 2s for updates
  let lastJournalLen = task?.journal?.length || 0;
  const poll = setInterval(() => {
    const t = loadTask(taskId);
    if (!t) { clearInterval(poll); send({ type: 'error', message: 'Task not found' }); res.end(); return; }
    if (t.journal.length !== lastJournalLen) {
      lastJournalLen = t.journal.length;
      send({ type: 'update', task: t });
    }
    if (t.status === 'complete' || t.status === 'failed') {
      send({ type: 'final', task: t });
      clearInterval(poll);
      res.end();
    }
  }, 2000);

  req.on('close', () => clearInterval(poll));
});

// Per-task followup timers fired when a step completes to resume quickly
// instead of waiting the full heartbeat interval.
const taskFollowupTimers = new Map<string, ReturnType<typeof setTimeout>>();

function scheduleTaskFollowup(taskId: string, delayMs: number): void {
  // Cancel any existing followup for this task
  const existing = taskFollowupTimers.get(taskId);
  if (existing) clearTimeout(existing);
  console.log(`[TaskFollowup] Scheduling quick resume for task ${taskId} in ${Math.round(delayMs / 1000)}s`);
  const t = setTimeout(async () => {
    taskFollowupTimers.delete(taskId);
    const task = loadTask(taskId);
    if (!task || task.status === 'complete' || task.status === 'failed' || task.status === 'running') return;
    console.log(`[TaskFollowup] Quick-resuming task ${taskId}: ${task.title}`);
    updateTaskStatus(taskId, 'queued');
    appendJournal(taskId, { type: 'heartbeat', content: 'Quick follow-up resume triggered after step completion.' });
    const runner = new BackgroundTaskRunner(taskId, _handleChat, _makeBroadcastForTask(taskId), _telegramChannel);
    runner.start().catch(err => console.error(`[TaskFollowup] Runner error:`, err.message));
    broadcastWS({ type: 'task_heartbeat_resumed', taskId, rationale: 'Quick step follow-up' });
  }, delayMs);
  if (t && typeof (t as any).unref === 'function') (t as any).unref();
  taskFollowupTimers.set(taskId, t);
}

// Broadcast interceptor for BackgroundTaskRunner — catches internal signals
// that need server-side action (like scheduling a quick step follow-up)
// while still forwarding all events to WS clients.
export function makeBroadcastForTask(taskId: string): (data: object) => void { return _makeBroadcastForTask(taskId); }

function _makeBroadcastForTask(taskId: string): (data: object) => void {
  return (data: object) => {
    const d = data as any;
    if (d.type === 'task_step_followup_needed' && d.taskId === taskId) {
      scheduleTaskFollowup(taskId, d.delayMs || 120_000);
      return;
    }
    broadcastWS(data);
  };
}

// ─── Proposals API removed from this router ──────────────────────────────────
// All /api/proposals* routes are handled exclusively by proposals.router.ts.
// Having them here too caused duplicate route registration where the first
// router registered in Express would silently shadow the other, creating
// inconsistent approval/dispatch behavior depending on Express mount order.

router.use((err: any, _req: any, res: any, next: any) => {
  if (!isStorageBoundaryError(err)) {
    next(err);
    return;
  }
  res.status(400).json({ success: false, error: err.message });
});

// Pure projection of one /api/bg-tasks row. The route uses this exact function, and the task-model
// regression imports it, so the regression exercises production mapping. executorReasoningEffort must
// survive; a null/absent effort stays absent (never the string 'undefined').
export function projectBgTaskRow(task: any, compact: boolean): any {
  return {
    id: task.id,
    title: task.title,
    sessionId: task.sessionId,
    channel: task.channel,
    telegramChatId: task.telegramChatId,
    teamSubagent: compact && task.teamSubagent ? {
      teamId: task.teamSubagent.teamId,
      agentId: task.teamSubagent.agentId,
      agentName: task.teamSubagent.agentName,
    } : task.teamSubagent,
    status: task.status,
    pauseReason: task.pauseReason,
    // Failed cards show the real failure reason without opening the task.
    lastError: task.status === 'failed' && task.finalSummary ? String(task.finalSummary).slice(0, 240) : undefined,
    // Why a paused/stalled/needs-you/failed task stopped, as Prometheus explained it.
    attentionMessage: buildTaskAttentionMessage(task),
    originalAssignment: task.originalAssignment ? String(task.originalAssignment).slice(0, 280) : undefined,
    pausedByScheduleId: task.pausedByScheduleId,
    shouldResumeAfterSchedule: task.shouldResumeAfterSchedule,
    plan: Array.isArray(task.plan) ? task.plan.slice(0, compact ? 10 : 20).map((step: any) => compact ? {
      index: step.index,
      description: String(step.description || step.text || '').slice(0, 280),
      status: step.status,
    } : step) : [],
    currentStepIndex: task.currentStepIndex,
    runtimeProgress: compact && task.runtimeProgress ? {
      source: task.runtimeProgress.source,
      activeIndex: task.runtimeProgress.activeIndex,
      updatedAt: task.runtimeProgress.updatedAt,
      items: (Array.isArray(task.runtimeProgress.items) ? task.runtimeProgress.items : []).slice(0, 12).map((item: any) => ({
        text: String(item?.text || item?.description || '').slice(0, 280),
        status: item?.status,
      })),
    } : task.runtimeProgress,
    lastProgressAt: task.lastProgressAt,
    startedAt: task.startedAt,
    completedAt: task.completedAt,
    pendingClarificationQuestion: compact ? String(task.pendingClarificationQuestion || '').slice(0, 320) || undefined : task.pendingClarificationQuestion,
    scheduleId: task.scheduleId,
    taskKind: task.taskKind,
    brainJob: task.brainJob,
    brainRunId: task.brainRunId,
    brainDate: task.brainDate,
    brainArtifact: task.brainArtifact,
    verificationStatus: task.verificationStatus,
    voiceDispatch: task.voiceDispatch,
    managerEnabled: task.managerEnabled,
    executorProvider: task.executorProvider,
    // Keep the stored effort so withModelRef can surface it on task cards.
    executorReasoningEffort: task.executorReasoningEffort,
  };
}
