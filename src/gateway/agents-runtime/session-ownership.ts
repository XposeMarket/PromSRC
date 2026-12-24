/** Which agent, task and approval origin a tool call's session belongs to. */
import { loadTask, findTaskBySessionId } from '../tasks/task-store';

export function inferAgentIdFromSession(sessionId: string, args: any): string | undefined {
  const sid = String(sessionId || '');
  if (!sid) return undefined;
  if (sid.startsWith('team_dispatch_')) {
    const stripped = sid.replace(/^team_dispatch_/, '');
    const idx = stripped.lastIndexOf('_');
    return idx > 0 ? stripped.slice(0, idx) : stripped;
  }
  if (sid.startsWith('proposal_')) return 'proposal_executor';
  if (sid.startsWith('code_exec')) return 'code_executor';
  if (sid.startsWith('cron_job_') || sid.startsWith('schedule_')) return 'scheduled_task';
  if (sid.startsWith('task_') || sid.startsWith('bg_')) return 'background_task';
  if (sid.startsWith('meta_coordinator_')) return 'meta_coordinator';
  if (sid.startsWith('team_coord_')) return 'team_coordinator';
  const argAgentId = String(args?.agent_id || args?.agentId || '').trim();
  if (argAgentId) return argAgentId;
  return sid === 'default' ? undefined : sid;
}

export function inferApprovalOrigin(sessionId: string, task: any, args: any): {
  originType: 'main_chat' | 'subagent' | 'background_task' | 'scheduled_task' | 'proposal' | 'unknown';
  originLabel: string;
} {
  const sid = String(sessionId || '');
  const argAgentId = String(args?.agent_id || args?.agentId || '').trim();
  if (sid.startsWith('proposal_') || sid.startsWith('code_exec') || isProposalExecutionSession(sid)) {
    return { originType: 'proposal', originLabel: 'Proposal' };
  }
  if (sid.startsWith('cron_job_') || sid.startsWith('schedule_') || task?.taskKind === 'scheduled' || task?.scheduleId) {
    const title = String(task?.title || task?.scheduleId || '').trim();
    return {
      originType: 'scheduled_task',
      originLabel: title ? `Scheduled Task (${title})` : 'Scheduled Task',
    };
  }
  const teamAgentName = String(task?.teamSubagent?.agentName || task?.teamSubagent?.agentId || '').trim();
  const subagentName = teamAgentName || String(task?.subagentProfile || argAgentId || '').trim();
  if (sid.startsWith('team_dispatch_') || task?.teamSubagent || task?.subagentProfile || task?.parentTaskId || sid.startsWith('subagent_')) {
    return {
      originType: 'subagent',
      originLabel: subagentName ? `Subagent (${subagentName})` : 'Subagent',
    };
  }
  if (sid.startsWith('task_') || sid.startsWith('bg_') || sid.startsWith('background_') || task?.taskKind === 'run_once') {
    const title = String(task?.title || '').trim();
    return {
      originType: 'background_task',
      originLabel: title ? `Background Task (${title})` : 'Background Task',
    };
  }
  if (sid === 'default' || sid.startsWith('telegram_') || sid.startsWith('chat_') || sid) {
    return { originType: 'main_chat', originLabel: 'Main Chat' };
  }
  return { originType: 'unknown', originLabel: 'Unknown' };
}

export function isProposalLikeSourceSessionId(sessionId: string): boolean {
  const sid = String(sessionId || '');
  return sid.startsWith('proposal_') || sid.startsWith('code_exec');
}

export function isProposalExecutionSession(sessionId: string): boolean {
  const sid = String(sessionId || '');
  if (!sid) return false;
  if (isProposalLikeSourceSessionId(sid)) return true;
  if (!sid.startsWith('task_')) return false;
  try {
    const taskId = sid.replace(/^task_/, '');
    const t = loadTask(taskId);
    return isProposalLikeSourceSessionId(String(t?.sessionId || ''));
  } catch {
    return false;
  }
}

export function resolveTaskForSession(sessionId: string) {
  const sid = String(sessionId || '').trim();
  if (!sid) return null;
  if (sid.startsWith('task_')) {
    try {
      return loadTask(sid.replace(/^task_/, ''));
    } catch {
      return null;
    }
  }
  try {
    return findTaskBySessionId(sid);
  } catch {
    return null;
  }
}

/**
 * The task that owns a restart requested from this session, if any.
 *
 * A main chat that once hosted a scheduled task run (e.g. an X Editor job bound
 * to the chat) keeps that task's sessionId forever. Treating a COMPLETE/FAILED
 * task as the restart owner made BOOT skip the chat (`suppressStandaloneRestartMessage`)
 * while task recovery had nothing to relaunch, so the user's turn was never
 * resumed and no reply ever arrived after the restart. Only a live task owns it.
 */
export function resolveRestartOwningTask(sessionId: string) {
  const task = resolveTaskForSession(sessionId);
  if (!task) return null;
  const { isLiveRestartOwnerStatus } = require('../tasks/restart-owner') as typeof import('../tasks/restart-owner');
  return isLiveRestartOwnerStatus((task as any).status) ? task : null;
}
