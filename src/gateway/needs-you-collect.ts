import { buildNeedsYouItems, buildTaskDecisions, type TaskDecision, type NeedsYouItem } from './needs-you';
import { getPrometheusQuestionQueue, serializePrometheusQuestionForClient } from './prometheus-questions';
import { approvalScope, getApprovalQueue } from './verification-flow';
import { listProposals } from './proposals/proposal-store';
import { listThreadSupervisions } from './threads/thread-supervision';
import { listTaskSummaries } from './tasks/task-store';
import { listManagedTeams } from './teams/managed-teams';
import { listVideoApprovalsAcrossWorkspaces } from './video-pending-approvals';
import { getConfig } from '../config/config';

function safeWorkspace(): string[] {
  try { return [getConfig().getWorkspacePath()]; } catch { return []; }
}

/** Reads the same live stores the chat/approval/proposal endpoints use, then normalizes them. */
export function collectNeedsYouItems(decisions?: TaskDecision[]): NeedsYouItem[] {
  const safe = <T>(fn: () => T, fallback: T): T => {
    try { return fn(); } catch { return fallback; }
  };
  const questions = safe(() => getPrometheusQuestionQueue().listAll().map((record: any) => ({
    ...serializePrometheusQuestionForClient(record),
    id: record.id,
    status: record.status,
    sessionId: record.sessionId,
    createdAt: record.createdAt,
    originLabel: record.originLabel,
    originType: record.originType,
    loginHandoff: record.loginHandoff,
  })), [] as any[]);
  const approvals = safe(() => getApprovalQueue().listAll().map((record: any) => ({
    ...record,
    ...approvalScope(record),
    sourceSessionId: record.sessionId,
  })), [] as any[]);
  if (decisions) decisions.push(...buildTaskDecisions(approvals, questions));
  const proposals = safe(() => listProposals('pending') as any[], [] as any[]);
  const supervisions = safe(() => listThreadSupervisions({ status: 'blocked', includeTerminal: false, limit: 200 }) as any[], [] as any[]);
  const teams = safe(() => listManagedTeams() as any[], [] as any[]);
  // This runs every five seconds. Use the in-memory summary index rather than
  // synchronously reading every historical task (including completed tasks).
  const tasks = safe(() => listTaskSummaries({ status: ['paused', 'stalled', 'needs_assistance', 'awaiting_user_input'] as any }) as any[], [] as any[]);
  const videoApprovals = safe(() => listVideoApprovalsAcrossWorkspaces(safeWorkspace()), [] as any[]);
  return buildNeedsYouItems({
    questions,
    videoApprovals,
    approvals: approvals.filter((record) => record.status === 'pending'),
    proposals,
    supervisions,
    teams,
    tasks,
  });
}
