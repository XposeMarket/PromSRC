/**
 * Who is asking to use another computer. Only a chat the owner writes in counts
 * as a chat, and only when its id is one Prometheus gives to such chats. A
 * schedule is known by the run it is in, never by a chat it once used.
 */
import fs from 'fs';
import path from 'path';
import { getAgents, resolveAgentWorkspace } from '../../config/config';
import { workerParent } from '../chat/tool-dispatch-policy';
import { resolveTaskForSession } from '../agents-runtime/session-ownership';
import { getCronSchedulerInstance } from '../scheduling/cron-scheduler-instance';
import { currentScheduledRun, scheduleDigest, type ScheduledRun } from '../scheduling/scheduled-run';
import { isLiveRestartOwnerStatus } from '../tasks/restart-owner';
import { onTaskCreated } from '../tasks/task-start-hooks';
import { getSessionSummaryById } from '../session';
import { canonicalJson, sha256 } from './protocol';
import type { Caller } from './workflows';

type Job = Parameters<typeof scheduleDigest>[0] & { schedule?: string | null };
type Agent = { id: string; name?: string; [key: string]: unknown };
export type Workforce = {
  jobs: () => Job[]; agents: () => Agent[]; task: (sessionId: string) => any; run: () => ScheduledRun | null;
  /** Where a chat came from. A chat that another one started has the same origin. */
  channel?: (sessionId: string) => string;
  /** An agent's instruction files. */
  instructions: (agent: Agent) => string;
  /** What the agent was when this task was created. Unknown after a restart, and then it asks. */
  began: (taskId: string) => string | undefined;
};
export type WorkflowSubject = { kind: 'schedule' | 'agent'; id: string; label: string; digest: string; about: string;
  /** "Every day at 2:00 AM", when its timing is that simple. */
  when?: string };

const CHAT = /^(mobile_|prom_|chat_|side_|telegram_|discord_|whatsapp_|cli_|voice_room_)|^(default|main)$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Others may be able to write in these, so each asks for itself. */
const FROM_OUTSIDE = /^(telegram_|discord_|whatsapp_)/i;

/** Its instructions and settings, without counters that change as it works. */
export function agentDigest(agent: Agent, instructions: string): string {
  const { id, name, description, model, allowed_tools: tools, tools: moreTools, systemPrompt, system_prompt: prompt } = agent;
  return sha256(canonicalJson({ id, name, description, model, tools, moreTools, systemPrompt, prompt, instructions }));
}

const live: Workforce = {
  jobs: () => (getCronSchedulerInstance()?.getJobs() || []) as Job[],
  agents: () => getAgents() as unknown as Agent[],
  task: resolveTaskForSession,
  run: currentScheduledRun,
  channel: (sessionId) => String(getSessionSummaryById(sessionId)?.channel || ''),
  instructions: (agent) => {
    const dir = resolveAgentWorkspace(agent as any);
    return ['system_prompt.md', 'AGENTS.md', 'config.json'].map((name) => { try { return fs.readFileSync(path.join(dir, name), 'utf8'); } catch { return ''; } }).join('\0');
  },
  began: (taskId) => started.get(taskId),
};
/** In memory only, so nothing on disk can change what a running task began with. */
const started = new Map<string, string>();
onTaskCreated((task) => {
  const agent = live.agents().find((item) => item.id === String(task.teamSubagent?.agentId || task.subagentProfile || ''));
  if (!agent) return;
  started.set(task.id, agentDigest(agent, live.instructions(agent)));
  if (started.size > 2_000) started.delete(started.keys().next().value!);
});

/** Only the plain daily and weekday schedules; anything else is left unsaid instead of guessed. */
function dailyTime(schedule: unknown): string {
  const [, minute, hour, days] = /^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5)$/.exec(String(schedule || '').trim()) || [];
  if (!days) return '';
  return `Every ${days === '*' ? 'day' : 'weekday'} at ${Number(hour) % 12 || 12}:${minute.padStart(2, '0')} ${Number(hour) < 12 ? 'AM' : 'PM'}`;
}

export function subject(kind: 'schedule' | 'agent', id: string, from: Workforce = live): WorkflowSubject | null {
  const wanted = String(id || '').trim();
  if (!wanted) return null;
  if (kind === 'schedule') {
    const job = from.jobs().find((item) => item.id === wanted || item.name === wanted);
    return job ? { kind, id: job.id, label: job.name || job.id, digest: scheduleDigest(job), about: `It is told: ${String(job.command || job.prompt || job.systemEventText || '').replace(/\s+/g, ' ')}`, when: dailyTime(job.schedule) } : null;
  }
  const agent = from.agents().find((item) => item.id === wanted || item.name === wanted);
  return agent ? { kind, id: agent.id, label: String(agent.name || agent.id), digest: agentDigest(agent, from.instructions(agent)), about: String(agent.description || 'A saved agent.') } : null;
}

export function callerFor(sessionId: string, from: Workforce = live): Caller {
  const sid = String(sessionId || '');
  const own = !FROM_OUTSIDE.test(sid) && !FROM_OUTSIDE.test(`${from.channel?.(sid) || ''}_`);
  const base = { chatId: sid, again: () => callerFor(sessionId, from) };
  const found = from.task(sid);
  // A finished task keeps its chat id. Whatever happens in that chat later is not that task.
  const task = found && isLiveRestartOwnerStatus(found.status) ? found : null;

  const run = from.run();
  // Only the run's own turn. Helpers it starts have their own ids and ask for themselves.
  const itsOwn = run && (sid.includes(run.jobId) || (run.agentId && sid === `subagent_chat_${run.agentId}`) || (task && String(task.scheduleId || '') === run.jobId));
  if (run && itsOwn) {
    const now = from.jobs().find((job) => job.id === run.jobId);
    // What this run was told and what the schedule says now must both be what was approved.
    return { ...base, kind: 'schedule', id: run.jobId, label: `the schedule "${run.name}"`, digest: now && scheduleDigest(now) === run.digest ? run.digest : undefined };
  }
  if (task?.scheduleId || task?.taskKind === 'scheduled') return { ...base, kind: 'other', id: sid, label: `the schedule "${String(task.title || task.scheduleId)}"` };

  const named = String(task?.teamSubagent?.agentId || task?.subagentProfile || '');
  if (named || /^(subagent_|team_dispatch_)/.test(sid)) {
    // The longest matching id, so "scout" is never mistaken for "scout_two".
    const rest = sid.replace(/^(subagent_chat_|subagent_|team_dispatch_)/, '');
    const id = named || from.agents().map((agent) => agent.id).filter((item) => rest === item || rest.startsWith(`${item}_`)).sort((a, b) => b.length - a.length)[0] || '';
    const agent = from.agents().find((item) => item.id === id);
    if (!agent) return { ...base, kind: 'other', id: id || sid, label: `the agent "${id || 'unknown'}"` };
    // What it was when this task began and what it is now must both be what was approved.
    const now = task ? agentDigest(agent, from.instructions(agent)) : undefined;
    return { ...base, kind: 'agent', id, label: `the agent "${agent.name || id}"`, digest: now && from.began(String(task.id)) === now ? now : undefined };
  }
  // Share command/file approval only. A helper is not the owner chat for
  // settings, other jobs, interactive input, ports or screen control.
  const parent = !run && !task && workerParent(sid);
  if (parent && parent !== sid && CHAT.test(parent)) {
    const chat = callerFor(parent, from);
    if (chat.kind === 'chat' && chat.own) return { ...base, kind: 'helper', id: sid, own: true, label: 'a temporary chat helper' };
  }
  if (!run && !task && CHAT.test(sid)) return { ...base, kind: 'chat', id: sid, label: 'this chat', own };
  // A chat that hosts a live task of its own kind (a goal, a plan) is still that chat.
  if (!run && task && CHAT.test(sid) && !task.parentTaskId && task.taskKind !== 'run_once') return { ...base, kind: 'chat', id: sid, label: 'this chat', own };
  return { ...base, kind: 'other', id: sid, label: `background work${task?.title ? ` "${String(task.title).slice(0, 80)}"` : ''}` };
}
