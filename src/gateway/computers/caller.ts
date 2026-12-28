/**
 * Who is asking to use another computer. Only a chat the owner writes in counts
 * as a chat. Everything that can run without the owner is something else, and an
 * unknown kind of session is never treated as a chat.
 */
import fs from 'fs';
import path from 'path';
import { getAgents, resolveAgentWorkspace } from '../../config/config';
import { resolveTaskForSession } from '../agents-runtime/session-ownership';
import { getCronSchedulerInstance } from '../scheduling/cron-scheduler-instance';
import { canonicalJson, sha256 } from './protocol';
import type { Caller } from './workflows';

type Job = { id: string; name: string; prompt?: string; kind?: string; command?: string; payloadKind?: string; systemEventText?: string; subagent_id?: string; team_id?: string; skillIds?: string[]; context_refs?: Array<{ title: string; content: string }>; precheck?: unknown };
type Agent = { id: string; name?: string; [key: string]: unknown };
export type Workforce = { jobs: () => Job[]; agents: () => Agent[]; task: (sessionId: string) => any; instructions: (agent: Agent) => string };
export type WorkflowSubject = { kind: 'schedule' | 'agent'; id: string; label: string; digest: string; about: string };

const UNATTENDED = /^(auto_|cron_|schedule_|task_|bg_|background_|proposal_|code_exec|subagent_|team_|meta_coordinator|brain_|heartbeat|audit_|probe_|eval_|supervis)/;

/** What makes a schedule itself. When it runs can change without a new approval. What it does cannot. */
export function scheduleDigest(job: Job): string {
  return sha256(canonicalJson({
    prompt: job.prompt, kind: job.kind, command: job.command, payload: job.payloadKind, event: job.systemEventText, agent: job.subagent_id, team: job.team_id,
    skills: job.skillIds, context: job.context_refs?.map(({ title, content }) => ({ title, content })), precheck: job.precheck,
  }));
}

/** Its instructions and settings, without counters that change as it works. */
export function agentDigest(agent: Agent, instructions: string): string {
  const { id, name, description, model, allowed_tools: tools, tools: moreTools, systemPrompt, system_prompt: prompt } = agent;
  return sha256(canonicalJson({ id, name, description, model, tools, moreTools, systemPrompt, prompt, instructions }));
}

const live: Workforce = {
  jobs: () => (getCronSchedulerInstance()?.getJobs() || []) as Job[],
  agents: () => getAgents() as unknown as Agent[],
  task: resolveTaskForSession,
  instructions: (agent) => {
    const dir = resolveAgentWorkspace(agent as any);
    return ['system_prompt.md', 'AGENTS.md', 'config.json'].map((name) => { try { return fs.readFileSync(path.join(dir, name), 'utf8'); } catch { return ''; } }).join('\0');
  },
};

export function subject(kind: 'schedule' | 'agent', id: string, from: Workforce = live): WorkflowSubject | null {
  const wanted = String(id || '').trim();
  if (!wanted) return null;
  if (kind === 'schedule') {
    const job = from.jobs().find((item) => item.id === wanted || item.name === wanted);
    return job ? { kind, id: job.id, label: job.name, digest: scheduleDigest(job), about: `It is told: ${String(job.command || job.prompt || job.systemEventText || '').replace(/\s+/g, ' ').slice(0, 240)}` } : null;
  }
  const agent = from.agents().find((item) => item.id === wanted || item.name === wanted);
  return agent ? { kind, id: agent.id, label: String(agent.name || agent.id), digest: agentDigest(agent, from.instructions(agent)), about: String(agent.description || 'A saved agent.') } : null;
}

export function callerFor(sessionId: string, from: Workforce = live): Caller {
  const sid = String(sessionId || '');
  const task = from.task(sid);
  const base = { chatId: sid };
  const jobId = String(task?.scheduleId || (/^(?:auto|cron|schedule)_/.test(sid) ? /job_[a-z0-9_]+/i.exec(sid)?.[0] || '' : ''));
  if (jobId || task?.taskKind === 'scheduled') {
    const found = subject('schedule', jobId, from);
    return { ...base, kind: 'schedule', id: jobId || sid, label: `the schedule "${found?.label || String(task?.title || jobId || 'unknown')}"`, digest: found?.digest };
  }
  const named = String(task?.teamSubagent?.agentId || task?.subagentProfile || '');
  if (named || /^(subagent_|team_dispatch_)/.test(sid)) {
    // The longest matching id, so "scout" is never mistaken for "scout_two".
    const rest = sid.replace(/^(subagent_chat_|subagent_|team_dispatch_)/, '');
    const id = named || from.agents().map((agent) => agent.id).filter((item) => rest === item || rest.startsWith(`${item}_`)).sort((a, b) => b.length - a.length)[0] || '';
    const found = subject('agent', id, from);
    return { ...base, kind: found ? 'agent' : 'other', id: id || sid, label: `the agent "${found?.label || id || 'unknown'}"`, digest: found?.digest };
  }
  if (!sid || UNATTENDED.test(sid) || task?.parentTaskId || task?.taskKind === 'run_once') return { ...base, kind: 'other', id: sid, label: `background work${task?.title ? ` "${String(task.title).slice(0, 80)}"` : ''}` };
  return { ...base, kind: 'chat', id: sid, label: 'this chat' };
}
