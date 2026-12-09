/**
 * proposals.router.ts — Phase 5
 *
 * REST endpoints for the proposal store.
 * These are what the web UI calls — both the Proposals page AND
 * the right-column approval panel.
 *
 * GET   /api/proposals              — list proposals (filter: ?status=pending|approved|denied|executed|all)
 * GET   /api/proposals/:id          — get single proposal
 * PATCH /api/proposals/:id          — update a pending proposal (with validation + revision tracking)
 * POST  /api/proposals/:id/approve  — approve a proposal (triggers executor if executorPrompt set)
 * POST  /api/proposals/:id/deny     — deny a proposal
 * When a proposal is created anywhere in the system, call broadcastProposalCreated()
 * exported from this file — it sends a WS event so the right column updates live.
 */

import { Router, Request, Response } from 'express';
import {
  listProposals,
  loadProposal,
  updatePendingProposal,
  approveProposal,
  denyProposal,
  setProposalStoreBroadcast,
  type ProposalExecutionMode as ApprovedProposalExecutionMode,
  type ProposalStatus,
} from '../proposals/proposal-store.js';
import { isPublicDistributionBuild } from '../../runtime/distribution.js';
import { appendAuditEntry } from '../audit-log.js';
import { loadTask, saveTask, type TaskStatus } from '../tasks/task-store.js';
import {
  DEV_SRC_SELF_EDIT_MODE,
  DEV_SRC_SELF_EDIT_REPAIR_MODE,
  prepareDevSrcSelfEditWorkspace,
  prepareDevSrcRepairWorkspace,
  proposalUsesDevSrcSelfEditMode,
} from '../proposals/dev-src-self-edit.js';
import { compactProposalError } from '../proposals/proposal-execution.js';

const router = Router();
const PROPOSAL_ACTIVE_TASK_STATUSES = new Set<TaskStatus>(['queued', 'running', 'waiting_subagent']);
const PROPOSAL_PAUSED_TASK_STATUSES = new Set<TaskStatus>(['paused', 'stalled', 'needs_assistance', 'awaiting_user_input']);

function proposalTouchesInternalCode(proposal: any): boolean {
  const affectedFiles = Array.isArray(proposal?.affectedFiles) ? proposal.affectedFiles : [];
  const touchesSrc = affectedFiles.some((f: any) => {
    const p = String(f?.path || '').replace(/\\/g, '/').trim();
    return p.startsWith('src/') || p.startsWith('./src/') || p.includes('/src/');
  });
  const touchesWebUi = affectedFiles.some((f: any) => {
    const p = String(f?.path || '').replace(/\\/g, '/').trim();
    return p.startsWith('web-ui/') || p.startsWith('./web-ui/') || p.includes('/web-ui/');
  });
  const touchesPromRoot = affectedFiles.some((f: any) => isPromRootAffectedPath(f?.path));
  return Boolean(
    proposal?.type === 'src_edit'
    || proposal?.requiresSrcEdit
    || proposal?.requiresBuild
    || touchesSrc
    || touchesWebUi
    || touchesPromRoot
  );
}

function isPromRootAffectedPath(rawPath: unknown): boolean {
  const p = String(rawPath || '').replace(/\\/g, '/').replace(/^\.?\//, '').trim();
  if (!p) return false;
  if (p.startsWith('src/') || p.startsWith('web-ui/')) return false;
  const top = p.split('/')[0] || '';
  return [
    '.prometheus',
    'scripts',
    'electron',
    'build',
    'dist',
  ].includes(top) || [
    'package.json',
    'package-lock.json',
    'tsconfig.json',
    'README.md',
    'CHANGELOG.md',
    'SELF.md',
    'AGENTS.md',
  ].includes(p);
}

function isAbsoluteScopePath(p: string): boolean {
  // POSIX absolute (/Users/...) or Windows drive absolute (C:/...). These are
  // user projects opened from a configured allowed_path outside the workspace.
  return p.startsWith('/') || /^[A-Za-z]:\//.test(p);
}

function normalizeProposalScopePath(rawPath: unknown): string {
  const cleaned = String(rawPath || '')
    .replace(/\\/g, '/')
    .trim()
    .replace(/\/{2,}/g, '/')
    .replace(/\/$/, '');
  // Preserve absolute (allowed-path) targets verbatim — only workspace-relative
  // paths get the leading ./ or / stripped. Stripping it from an absolute path
  // would silently corrupt the mutation scope and block legitimate writes.
  if (isAbsoluteScopePath(cleaned)) return cleaned;
  return cleaned.replace(/^\.?\//, '');
}

function buildProposalMutationScope(proposal: any): { allowedFiles: string[]; allowedDirs: string[] } | undefined {
  const allowedFiles: string[] = [];
  const allowedDirs: string[] = [];
  for (const file of (Array.isArray(proposal?.affectedFiles) ? proposal.affectedFiles : [])) {
    const normalized = normalizeProposalScopePath(file?.path);
    if (!normalized) continue;
    const rawPath = String(file?.path || '').replace(/\\/g, '/').trim();
    if (rawPath.endsWith('/')) {
      allowedDirs.push(normalized);
    } else {
      allowedFiles.push(normalized);
    }
  }
  const uniqueFiles = Array.from(new Set(allowedFiles));
  const uniqueDirs = Array.from(new Set(allowedDirs));
  if (uniqueFiles.length === 0 && uniqueDirs.length === 0) return undefined;
  return { allowedFiles: uniqueFiles, allowedDirs: uniqueDirs };
}

type ProposalExecutionLane = ApprovedProposalExecutionMode;

export interface ApproveProposalActionOptions {
  notes?: string;
  dispatch?: {
    channel?: 'web' | 'telegram';
    telegramChatId?: number;
  };
}

export interface ApproveProposalActionResult {
  proposal: any;
  dispatched: boolean;
  taskId?: string;
  sessionId?: string;
  idempotent?: boolean;
}

const IDEMPOTENT_APPROVAL_STATUSES = new Set<ProposalStatus>(['approved', 'executing', 'repairing', 'executed']);
const proposalApprovalInFlight = new Map<string, Promise<ApproveProposalActionResult>>();

export function proposalHasExecutionPlan(proposal: any): boolean {
  // Approved execution_steps are the executor's checklist (dispatchApprovedProposal requires two).
  // Steps-only proposals (no executor_prompt, no affected_files) used to be approved without any
  // task starting, and the approved-without-task recovery path could not pick them up either.
  return !!(
    proposal?.executorPrompt
    || (proposal?.affectedFiles?.length && proposal?.details)
    || getApprovedExecutionSteps(proposal).length >= 2
  );
}

function proposalExpectsExecution(proposal: any): boolean {
  const lane = normalizeProposalExecutionLane(proposal?.executionMode || proposal?.execution_mode);
  return lane === 'action' || lane === 'code_change';
}

function compactProposalState(proposal: any): Record<string, any> | undefined {
  if (!proposal) return undefined;
  return {
    id: proposal.id,
    title: proposal.title,
    status: proposal.status,
    updatedAt: proposal.updatedAt,
    decidedAt: proposal.decidedAt,
    executedAt: proposal.executedAt,
    executorTaskId: proposal.executorTaskId,
    executionResult: proposal.executionResult,
  };
}

function proposalActionError(statusCode: number, message: string, proposal?: any): Error & { statusCode: number; proposal?: any } {
  const error: any = new Error(compactProposalError(message, 'Proposal approval failed.'));
  error.statusCode = statusCode;
  if (proposal) error.proposal = compactProposalState(proposal);
  return error;
}

function proposalLifecycleAuditArgs(proposal: any, extra: Record<string, any> = {}): Record<string, any> {
  return {
    proposalId: proposal?.id,
    type: proposal?.type,
    executionMode: proposal?.executionMode || proposal?.execution_mode,
    priority: proposal?.priority,
    title: proposal?.title,
    summary: proposal?.summary,
    details: proposal?.details,
    affectedFiles: proposal?.affectedFiles,
    executionSteps: proposal?.executionSteps,
    diffPreview: proposal?.diffPreview,
    estimatedImpact: proposal?.estimatedImpact,
    requiresBuild: proposal?.requiresBuild,
    requiresSrcEdit: proposal?.requiresSrcEdit,
    sourceAgentId: proposal?.sourceAgentId,
    sourceTeamId: proposal?.sourceTeamId,
    sourcePipeline: proposal?.sourcePipeline,
    sourceSessionId: proposal?.sourceSessionId,
    executorAgentId: proposal?.executorAgentId,
    riskTier: proposal?.riskTier,
    ...extra,
  };
}

export function denyProposalAction(proposalId: string, notes?: string): any {
  const existing = loadProposal(proposalId);
  // Repeated deny clicks/callbacks are idempotent and do not re-audit.
  if (existing?.status === 'denied') return existing;
  const proposal = existing ? denyProposal(proposalId, notes) : null;
  if (!proposal) {
    const err: any = new Error('Proposal not found');
    err.statusCode = 404;
    throw err;
  }
  if (proposal.status !== 'denied') {
    // The store refuses to deny work that already started or finished.
    throw proposalActionError(409, `Proposal is ${proposal.status} and can no longer be denied.`, proposal);
  }
  appendAuditEntry({
    sessionId: `proposal_${proposal.id}`,
    agentId: proposal.sourceAgentId || 'proposal_author',
    actionType: 'approval_resolved',
    toolName: 'proposal_lifecycle',
    toolArgs: proposalLifecycleAuditArgs(proposal, { notes }),
    policyTier: 'propose',
    approvalStatus: 'rejected',
    resultSummary: `Rejected proposal "${proposal.title}" (${proposal.id})`,
  });
  _broadcastFn?.({ type: 'proposal_denied', proposalId: proposal.id, title: proposal.title });
  return proposal;
}

function legacyInferProposalExecutionLane(proposal: any, opts: { touchesInternalCode: boolean; needsBuild: boolean }): ProposalExecutionLane {
  if (opts.touchesInternalCode || opts.needsBuild) return 'code_change';
  const type = String(proposal?.type || 'general').trim().toLowerCase();
  const text = `${proposal?.title || ''}\n${proposal?.summary || ''}\n${proposal?.details || ''}\n${proposal?.executorPrompt || ''}`.toLowerCase();
  // No affected files to mutate and read-mostly / internal-orchestration intent
  // → general. Anything that implies real work in the user's world → action.
  const noAffectedFiles = !(Array.isArray(proposal?.affectedFiles) && proposal.affectedFiles.length > 0);
  const hasReadOnlyIntent = /\b(verify|verification|confirm|check|inspect|audit|review|research|investigate|report|summari[sz]e)\b/.test(text);
  if (noAffectedFiles && hasReadOnlyIntent && type !== 'task_trigger') return 'general';
  return 'action';
}

function normalizeProposalExecutionLane(raw: any): ProposalExecutionLane | null {
  const value = String(raw || '').trim().toLowerCase();
  // Legacy 'review' lane folds into 'general'.
  if (value === 'review') return 'general';
  if (value === 'code_change' || value === 'action' || value === 'general') return value as ProposalExecutionLane;
  return null;
}

function resolveProposalExecutionLane(proposal: any, opts: { touchesInternalCode: boolean; needsBuild: boolean }): ProposalExecutionLane {
  if (opts.touchesInternalCode || opts.needsBuild) return 'code_change';
  return normalizeProposalExecutionLane(proposal?.executionMode || proposal?.execution_mode)
    || legacyInferProposalExecutionLane(proposal, opts);
}

function buildAffectedResourcesBlock(proposal: any): string {
  const affectedFiles = Array.isArray(proposal?.affectedFiles) ? proposal.affectedFiles : [];
  if (affectedFiles.length === 0) return '';
  return `\n\nAFFECTED RESOURCES / EXPECTED TOUCHPOINTS:\n${affectedFiles.map((f: any) => `  - ${f.path || '?'}${f.description ? `: ${f.description}` : ''}`).join('\n')}`;
}

function parseExecutorPromptSteps(executorPrompt: string): string[] {
  const lines = String(executorPrompt || '').split('\n');
  const steps: string[] = [];
  for (const line of lines) {
    const m = line.match(/^\s*(?:Step\s*)?(\d+)[.):]\s+(.+)/i);
    if (m) steps.push(m[2].trim());
  }
  return steps;
}

function getApprovedExecutionSteps(proposal: any): Array<{ index: number; description: string; status: 'pending' }> {
  const steps = Array.isArray(proposal?.executionSteps) ? proposal.executionSteps : [];
  return steps
    .map((step: any, index: number) => {
      const title = String(step?.title || step?.description || '').trim();
      if (!title) return null;
      const parts = [
        title,
        step?.description ? String(step.description).trim() : '',
        step?.successCriteria ? `Success: ${String(step.successCriteria).trim()}` : '',
      ].filter(Boolean);
      return {
        index,
        description: parts.join(' - ').slice(0, 300),
        status: 'pending' as const,
      };
    })
    .filter(Boolean) as Array<{ index: number; description: string; status: 'pending' }>;
}

function buildExecutionStepsBlock(proposal: any): string {
  const steps = Array.isArray(proposal?.executionSteps) ? proposal.executionSteps : [];
  const lines = steps
    .map((step: any, index: number) => {
      const title = String(step?.title || step?.description || '').trim();
      if (!title) return '';
      const kind = String(step?.kind || '').trim();
      const criteria = String(step?.successCriteria || step?.success_criteria || '').trim();
      return [
        `${index + 1}. ${title}${kind ? ` [${kind}]` : ''}`,
        step?.description ? `   - ${String(step.description).trim()}` : '',
        criteria ? `   - Success: ${criteria}` : '',
      ].filter(Boolean).join('\n');
    })
    .filter(Boolean);
  return lines.length > 0
    ? `\n\nAPPROVED EXECUTION STEPS:\n${lines.join('\n')}`
    : '';
}

function buildOperationalProposalPrompt(opts: {
  proposal: any;
  proposalId: string;
  executorPrompt: string;
  lane: Exclude<ProposalExecutionLane, 'code_change'>;
  affectedResourcesBlock: string;
  diffBlock: string;
}): string {
  const { proposal, proposalId, executorPrompt, lane, affectedResourcesBlock, diffBlock } = opts;
  const isGeneral = lane === 'general';

  const header = isGeneral
    ? [
        `[PROPOSAL — GENERAL] Executing an approved general proposal (research / audit / internal Prometheus orchestration).`,
        ``,
        `This lane is read + internal-orchestration. You MAY read anything, research, and perform bounded internal Prometheus operations: start or dispatch a team, message a subagent, update a team/subagent, run an investigation, or surface a finding. You MUST NOT mutate the user's project files or take irreversible external-world actions (sending email, posting, payments) unless the approved steps explicitly say so.`,
        `If you discover real implementation work is needed, do not perform it here — report it and recommend a follow-up action proposal.`,
      ].join('\n')
    : [
        `[PROPOSAL — ACTION] Executing an approved action proposal (get the approved work done).`,
        ``,
        `This lane is build-capable. You MAY edit files in the workspace and in configured allowed paths, create artifacts, and take the approved external action (e.g. send the drafted reply, hit the approved endpoint). Stay within the approved scope and affected files.`,
        ``,
        `CURRENT-STATE CHECK FIRST (mandatory): before doing the work, re-read the actual target file/tool/page/thread NOW and confirm the gap, bug, or trigger this proposal addresses still exists and is still unhandled. The world may have moved since this proposal was written (the user may have fixed it via another tool, or already replied). If current state shows it is already done/resolved, do NOT redo it — write a note saying it was already handled and complete the task without changes.`,
      ].join('\n');

  const teamHint = lane === 'action'
    ? [
        ``,
        `TEAM / TASK HINT: If this proposal asks you to start or dispatch a team, request the team_ops tool category, call the appropriate team tool once, capture the returned run/task/team identifiers, then verify and note.`,
      ].join('\n')
    : '';

  return [
    header,
    teamHint,
    ``,
    `TITLE: ${proposal.title || 'Untitled'}`,
    `PRIORITY: ${proposal.priority || 'medium'}`,
    `TYPE: ${proposal.type || 'general'}`,
    `EXECUTION LANE: ${lane}`,
    ``,
    `SUMMARY: ${proposal.summary || ''}`,
    ``,
    `APPROVED PLAN:`,
    proposal.details || proposal.summary || executorPrompt,
    buildExecutionStepsBlock(proposal),
    affectedResourcesBlock,
    diffBlock,
    proposal.estimatedImpact ? `\nEXPECTED OUTCOME: ${proposal.estimatedImpact}` : '',
    ``,
    `GLOBAL RULES:`,
    `- Execute only the approved proposal scope and approved steps.`,
    `- Do not call declare_plan; the approved execution_steps are already the task plan.`,
    `- Call step_complete after each approved step.`,
    `- If blocked, pause with a concise blocker instead of improvising or broadening scope.`,
    `- Write exactly one final write_note with tag "task_complete"; that note completes the task, so do not call step_complete afterward.`,
    ``,
    isGeneral
      ? `LANE RULES: Prefer read-only and internal-orchestration tools. Do not mutate the user's project files or external systems unless the proposal explicitly approves that exact mutation. Internal Prometheus operations (team/subagent ops, scheduling a follow-up, surfacing findings) are allowed.`
      : `LANE RULES: After the current-state check confirms the work is still needed, do the approved work within scope. Edit only approved files (workspace or allowed paths). Capture IDs, paths, URLs, statuses, or artifacts. Run build/dev commands only if the approved steps require them.`,
    ``,
    `INSTRUCTIONS:`,
    isGeneral
      ? `1. Inspect only the state needed to carry out the approved research/audit/orchestration.`
      : `1. CURRENT-STATE CHECK: open and read the actual target now; confirm the problem/gap/trigger still exists and is unhandled. If already resolved, note it and finish without changes.`,
    `   After this step, call step_complete.`,
    isGeneral
      ? `2. Perform the approved read/orchestration work without expanding into user-facing implementation.`
      : `2. Perform the approved work exactly once, within the approved affected files/scope.`,
    `   After this step, call step_complete.`,
    isGeneral
      ? `3. Record findings, identifiers, and any recommended follow-up proposal.`
      : `3. Verify the change/action produced the expected result; capture identifiers, paths, or status.`,
    `   After this step, call step_complete.`,
    `4. Write a concise note with identifiers, artifacts, blockers, and next steps, then complete the task.`,
    ``,
    executorPrompt ? `ADDITIONAL EXECUTOR INSTRUCTIONS:\n${executorPrompt}` : '',
    ``,
    `Proposal ID: ${proposalId}`,
  ].filter(Boolean).join('\n');
}

function buildOperationalPlanSteps(
  lane: Exclude<ProposalExecutionLane, 'code_change'>,
  executorPrompt: string,
  details?: string,
): Array<{ index: number; description: string; status: 'pending' }> {
  const parsedSteps = parseExecutorPromptSteps(executorPrompt);
  const detailSteps = parsedSteps.length >= 2 ? [] : parseExecutorPromptSteps(String(details || ''));
  const approvedSteps = parsedSteps.length >= 2 ? parsedSteps : detailSteps;
  if (approvedSteps.length >= 2 && approvedSteps.length <= 10) {
    return approvedSteps.map((desc, index) => ({
      index,
      description: desc.slice(0, 300),
      status: 'pending',
    }));
  }

  const descriptions = lane === 'general'
    ? [
        'Inspect the approved evidence, resources, and current state needed for this research/audit/orchestration.',
        'Perform the approved read or internal-orchestration work without expanding into user-facing implementation.',
        'Record findings, identifiers, and any recommended follow-up.',
        'Write a concise completion note and finish the proposal task.',
      ]
    : [
        'Current-state check: re-read the actual target and confirm the problem/gap/trigger still exists and is unhandled.',
        'Perform the approved work exactly once, within the approved affected files/scope.',
        'Verify the result and capture identifiers, statuses, or artifact paths.',
        'Write a concise completion note and finish the proposal task.',
      ];

  return descriptions.map((description, index) => ({ index, description, status: 'pending' }));
}

function proposalTouchesUnsupportedInternalCode(proposal: any): boolean {
  return proposalTouchesInternalCode(proposal)
    && !proposalUsesDevSrcSelfEditMode(proposal)
    && !proposalUsesDevSrcSelfEditRepairMode(proposal);
}

function proposalUsesDevSrcSelfEditRepairMode(proposal: any): boolean {
  return Boolean(proposal?.repairContext?.repairOnly) && proposalUsesDevSrcSelfEditMode(proposal);
}

function getProposalExecutorTaskStatus(proposal: any): TaskStatus | '' {
  const taskId = String(proposal?.executorTaskId || '').trim();
  if (!taskId) return '';
  const task = loadTask(taskId);
  return task?.status || '';
}

function enrichProposalExecutionState(proposal: any): any {
  if (String(proposal?.status || '').trim().toLowerCase() !== 'executing') return proposal;
  const taskStatus = getProposalExecutorTaskStatus(proposal);
  if (!taskStatus) return proposal;
  return {
    ...proposal,
    taskStatus,
    taskActive: PROPOSAL_ACTIVE_TASK_STATUSES.has(taskStatus),
    taskPaused: PROPOSAL_PAUSED_TASK_STATUSES.has(taskStatus),
  };
}

// ── GET /api/proposals ────────────────────────────────────────────────────────
router.get('/api/proposals', (req: Request, res: Response) => {
  try {
    const status = String(req.query.status || '').trim();
    const sessionId = String(req.query.sessionId || '').trim();
    let proposals;

    if (!status || status === 'all') {
      proposals = listProposals();
    } else if (status === 'pending') {
      proposals = listProposals('pending');
    } else if (status === 'approved') {
      proposals = listProposals('approved');
    } else if (status === 'in_progress' || status === 'executing') {
      proposals = listProposals('executing').filter((proposal) => {
        const taskStatus = getProposalExecutorTaskStatus(proposal);
        if (!taskStatus) return true;
        return PROPOSAL_ACTIVE_TASK_STATUSES.has(taskStatus);
      });
    } else if (status === 'paused') {
      proposals = listProposals('executing').filter((proposal) => {
        const taskStatus = getProposalExecutorTaskStatus(proposal);
        return !!taskStatus && PROPOSAL_PAUSED_TASK_STATUSES.has(taskStatus);
      });
    } else if (status === 'denied') {
      proposals = listProposals('denied');
    } else if (status === 'executed') {
      proposals = listProposals(['executed', 'failed', 'expired']);
    } else {
      // Try as a direct status filter
      proposals = listProposals(status as ProposalStatus);
    }

    // If a sessionId filter is provided, only return proposals originating from
    // that session (or proposals with no session — e.g. background/team proposals
    // which should not appear in any specific session's right column)
    if (sessionId) {
      proposals = proposals.filter(p => p.sourceSessionId === sessionId);
    }

    proposals = proposals.map((proposal) => enrichProposalExecutionState(proposal));

    res.json({ success: true, proposals });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || 'Failed to list proposals' });
  }
});

// ── GET /api/proposals/:id ────────────────────────────────────────────────────
router.get('/api/proposals/:id', (req: Request, res: Response) => {
  try {
    const proposal = loadProposal(req.params.id);
    if (!proposal) return res.status(404).json({ success: false, error: 'Proposal not found' });
    res.json({ success: true, proposal });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || 'Failed to get proposal' });
  }
});

// ── PATCH /api/proposals/:id ──────────────────────────────────────────────────
router.patch('/api/proposals/:id', (req: Request, res: Response) => {
  try {
    const body = (req.body && typeof req.body === 'object') ? req.body : {};
    const updates = (body.updates && typeof body.updates === 'object') ? body.updates : body;
    const editedBy = String((body as any).editedBy || '').trim() || undefined;
    const note = String((body as any).note || '').trim() || undefined;

    const result = updatePendingProposal(req.params.id, updates, { editedBy, note });
    if (!result.ok) {
      if (result.error === 'not_found') {
        return res.status(404).json({ success: false, error: 'Proposal not found' });
      }
      if (result.error === 'not_pending') {
        return res.status(409).json({ success: false, error: 'Proposal is not pending and can no longer be edited' });
      }
      if (result.error === 'validation_failed') {
        return res.status(400).json({
          success: false,
          error: 'Proposal details missing required src-edit sections',
          missingSections: result.missingSections || [],
        });
      }
      return res.status(500).json({ success: false, error: 'Failed to update proposal' });
    }

    if (result.changed) {
      _broadcastFn?.({
        type: 'proposal_updated',
        proposalId: result.proposal.id,
        title: result.proposal.title,
        version: result.proposal.version,
      });
    }

    return res.json({ success: true, proposal: result.proposal, changed: result.changed });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err?.message || 'Failed to update proposal' });
  }
});


// ── POST /api/proposals/:id/approve ──────────────────────────────────────────
router.post('/api/proposals/:id/approve', async (req: Request, res: Response) => {
  try {
    const notes = String(req.body?.notes || '').trim() || undefined;
    const result = await approveProposalAction(req.params.id, { notes });

    res.json({
      success: true,
      proposal: result.proposal,
      dispatched: result.dispatched,
      taskId: result.taskId,
      sessionId: result.sessionId,
    });
  } catch (err: any) {
    res.status(err?.statusCode || 500).json({
      success: false,
      error: compactProposalError(err, 'Failed to approve proposal'),
      proposal: compactProposalState(err?.proposal),
    });
  }
});

export async function approveProposalAction(
  proposalId: string,
  opts: ApproveProposalActionOptions = {},
): Promise<ApproveProposalActionResult> {
  const existingRequest = proposalApprovalInFlight.get(proposalId);
  if (existingRequest) return existingRequest;

  const request = approveProposalActionOnce(proposalId, opts);
  proposalApprovalInFlight.set(proposalId, request);
  request.then(
    () => { if (proposalApprovalInFlight.get(proposalId) === request) proposalApprovalInFlight.delete(proposalId); },
    () => { if (proposalApprovalInFlight.get(proposalId) === request) proposalApprovalInFlight.delete(proposalId); },
  );
  return request;
}

async function approveProposalActionOnce(
  proposalId: string,
  opts: ApproveProposalActionOptions = {},
): Promise<ApproveProposalActionResult> {
  const existing = loadProposal(proposalId);
  if (!existing) {
    throw proposalActionError(404, 'Proposal not found');
  }
  if (isPublicDistributionBuild() && proposalTouchesInternalCode(existing)) {
    throw proposalActionError(403, 'Internal code proposals are not available in the public distribution build.', existing);
  }

  // A repeated click/callback is successful but must never dispatch a second
  // executor for an already-running or terminal proposal. The one recoverable
  // state is approved-without-task, which can happen if the process stopped
  // between persistence and handoff; retrying that handoff is safe.
  if (existing.status !== 'pending') {
    if (!IDEMPOTENT_APPROVAL_STATUSES.has(existing.status)) {
      throw proposalActionError(409, `Proposal is ${existing.status} and cannot be approved again.`, existing);
    }

    const canRecoverHandoff = existing.status === 'approved'
      && !existing.executorTaskId
      && proposalHasExecutionPlan(existing);
    if (!canRecoverHandoff) {
      return {
        proposal: existing,
        dispatched: existing.status === 'executing' || existing.status === 'repairing' || !!existing.executorTaskId,
        taskId: existing.executorTaskId,
        sessionId: existing.executorTaskId ? `proposal_${existing.id}` : undefined,
        idempotent: true,
      };
    }

    try {
      const dispatchResult = await dispatchApprovedProposal(existing, opts.dispatch);
      return {
        proposal: loadProposal(existing.id) || existing,
        dispatched: true,
        taskId: dispatchResult.taskId,
        sessionId: dispatchResult.sessionId,
        idempotent: true,
      };
    } catch (err: any) {
      throw proposalActionError(
        err?.statusCode === 409 ? 409 : 502,
        `Proposal was already approved, but executor handoff failed: ${compactProposalError(err, 'executor handoff failed')}`,
        loadProposal(existing.id) || existing,
      );
    }
  }

  // An action/code_change proposal exists to run something. If it has no runnable plan, refuse
  // the approval and leave it pending instead of recording an approval that starts nothing.
  if (proposalExpectsExecution(existing) && !existing?.repairContext && getApprovedExecutionSteps(existing).length < 2) {
    throw proposalActionError(
      422,
      'No runnable plan: action proposals need at least two execution_steps, so approval could not start a task. Left pending; revise it with steps or deny it.',
      existing,
    );
  }

  const proposal = approveProposal(proposalId, opts.notes);
  if (!proposal) {
    const latest = loadProposal(proposalId);
    if (latest && IDEMPOTENT_APPROVAL_STATUSES.has(latest.status)) {
      return {
        proposal: latest,
        dispatched: latest.status === 'executing' || latest.status === 'repairing' || !!latest.executorTaskId,
        taskId: latest.executorTaskId,
        sessionId: latest.executorTaskId ? `proposal_${latest.id}` : undefined,
        idempotent: true,
      };
    }
    throw proposalActionError(409, 'Proposal is no longer pending.', latest || existing);
  }

  appendAuditEntry({
    sessionId: `proposal_${proposal.id}`,
    agentId: proposal.sourceAgentId || 'proposal_author',
    actionType: 'approval_resolved',
    toolName: 'proposal_lifecycle',
    toolArgs: proposalLifecycleAuditArgs(proposal, { notes: opts.notes }),
    policyTier: 'propose',
    approvalStatus: 'approved',
    resultSummary: `Approved proposal "${proposal.title}" (${proposal.id})`,
  });

  _broadcastFn?.({ type: 'proposal_approved', proposalId: proposal.id, title: proposal.title });
  let dispatchResult: { taskId: string; sessionId: string } | null = null;

  // Trigger if executorPrompt is set OR if proposal has affectedFiles + details (AI-generated proposals
  // put the full implementation plan in `details` and don't set executorPrompt explicitly). Wait only
  // until the executor task is created, so approval clicks cannot silently succeed without a real task.
  const hasExecutionPlan = proposalHasExecutionPlan(proposal);
  if (hasExecutionPlan) {
    try {
      dispatchResult = await dispatchApprovedProposal(proposal, opts.dispatch);
    } catch (err: any) {
      const reason = compactProposalError(err, 'Unknown executor handoff error');
      console.error(`[Proposals] Dispatch failed for ${proposal.id}:`, reason);
      _broadcastFn?.({ type: 'proposal_dispatch_error', proposalId: proposal.id, error: reason });
      throw proposalActionError(
        err?.statusCode === 409 ? 409 : 502,
        `Proposal approved, but executor dispatch failed: ${reason}`,
        loadProposal(proposal.id) || proposal,
      );
    }
  }

  return {
    proposal: loadProposal(proposal.id) || proposal,
    dispatched: Boolean(dispatchResult),
    taskId: dispatchResult?.taskId,
    sessionId: dispatchResult?.sessionId,
    idempotent: false,
  };
}

/**
 * dispatchApprovedProposal — single canonical dispatch function.
 *
 * Called by BOTH the HTTP approval route AND the Telegram pr:ap callback.
 * Always sets sessionId = `proposal_${id}` so proposal results stay linked to the
 * original approval record. Source self-edit rights are now controlled by explicit
 * task metadata, not by the session prefix alone.
 * Exported so telegram-channel.ts can import and call it directly.
 */
export async function dispatchApprovedProposal(
  proposal: any,
  opts?: { channel?: 'web' | 'telegram'; telegramChatId?: number },
): Promise<{ taskId: string; sessionId: string }> {
  if (isPublicDistributionBuild() && proposalTouchesInternalCode(proposal)) {
    throw new Error('Internal code proposal execution is disabled in the public distribution build.');
  }
	  if (proposalTouchesUnsupportedInternalCode(proposal)) {
	    throw new Error('Automatic internal-code proposal execution is limited to approved dev self-edit proposals touching only src/ and/or web-ui/ files.');
	  }
  if (proposal?.teamExecution && proposalTouchesInternalCode(proposal)) {
    throw new Error('Team manager proposals cannot execute Prometheus internal source-code changes. Create dev src proposals from the main/dev agent path instead.');
  }

  const { launchBackgroundTaskRunner } = await import('../tasks/task-router');
  const { createTask } = await import('../tasks/task-store.js');
  const {
    markProposalExecuting,
    markProposalFailed,
    markProposalRepairing,
    hasSrcAffectedFiles,
  } = await import('../proposals/proposal-store.js');

  const proposalId = proposal.id;
  const executorPrompt = String(proposal.executorPrompt || '');
  const proposalMutationScope = buildProposalMutationScope(proposal);
  const repairContext = proposal?.repairContext && typeof proposal.repairContext === 'object'
    ? proposal.repairContext
    : undefined;
  const usesDevSrcSelfEditRepair = proposalUsesDevSrcSelfEditRepairMode(proposal);
  const usesDevSrcSelfEdit = !usesDevSrcSelfEditRepair && proposalUsesDevSrcSelfEditMode(proposal);
  const hasWebUiAffectedFiles = Array.isArray(proposal.affectedFiles) && proposal.affectedFiles.some((f: any) => {
    const p = String(f?.path || '').replace(/\\/g, '/').trim();
    return p.startsWith('web-ui/') || p.startsWith('./web-ui/') || p.includes('/web-ui/');
  });
  if ((usesDevSrcSelfEdit || usesDevSrcSelfEditRepair) && (!proposalMutationScope || proposalMutationScope.allowedFiles.length === 0)) {
    throw new Error('Dev self-edit proposals require at least one approved src/ or web-ui/ file in affectedFiles.');
  }
  const needsBuild = Boolean(proposal.requiresBuild) || hasSrcAffectedFiles(proposal.affectedFiles || []) || hasWebUiAffectedFiles;
		  const needsSrcEdit = Boolean(proposal.requiresSrcEdit) || hasSrcAffectedFiles(proposal.affectedFiles || []);
		  const needsWebUiEdit = hasWebUiAffectedFiles;
		  const needsPromRootEdit = (proposal.affectedFiles || []).some((f: any) => isPromRootAffectedPath(f?.path));
	  const sessionId = `proposal_${proposalId}`;
  const teamExecution = proposal?.teamExecution && typeof proposal.teamExecution === 'object'
    ? proposal.teamExecution
    : undefined;
  const executionLane = resolveProposalExecutionLane(proposal, {
    touchesInternalCode: proposalTouchesInternalCode(proposal),
    needsBuild,
  });
  const usesOperationalExecutionMode = !usesDevSrcSelfEdit && !usesDevSrcSelfEditRepair && executionLane !== 'code_change';
  if (executionLane === 'code_change' && !usesDevSrcSelfEdit && !usesDevSrcSelfEditRepair) {
    throw new Error('code_change proposals must touch only approved dev self-edit files under src/ and/or web-ui/. Use action or general for non-code approvals.');
  }
  const defaultBuildCommand = usesDevSrcSelfEditRepair || usesDevSrcSelfEdit
    ? (hasWebUiAffectedFiles ? 'npm run sync:web-ui && npm run build:backend' : 'npm run build:backend')
    : 'npm run build';
  const canonicalBuildCommand = String(repairContext?.canonicalBuildCommand || defaultBuildCommand).trim() || defaultBuildCommand;
  const devSrcSandboxBlock = usesDevSrcSelfEditRepair ? [
    ``,
    `SANDBOX MODE: Dev src build repair.`,
    `You are editing an isolated repair copy of a failed proposal sandbox, not the live repo.`,
    `Fix only the captured build failure. Do NOT continue implementing the original proposal in this repair task.`,
    `Only approved src/ and web-ui/ files are writable. After a successful repair build, finish with a concise repair summary; Prometheus will automatically hand the repaired sandbox back to the blocked original task.`,
  ].join('\n') : usesDevSrcSelfEdit ? [
    ``,
    `SANDBOX MODE: Dev src self-edit.`,
    `You are editing an isolated copy of Prometheus source code, not the live repo.`,
    `Only approved src/ and web-ui/ files are writable, and only scoped approved files will be promoted back after a successful build.`,
    `Do not create or edit files outside the approved code_change scope.`,
  ].join('\n') : '';

  const devSrcWorkspace = usesDevSrcSelfEditRepair
    ? prepareDevSrcRepairWorkspace(
      proposalId,
      String(repairContext?.failedWorkspaceRoot || '').trim(),
      proposalMutationScope?.allowedFiles || [],
    )
    : usesDevSrcSelfEdit
      ? prepareDevSrcSelfEditWorkspace(proposalId, proposalMutationScope?.allowedFiles || [])
      : undefined;

  // Build execution prompt with explicit src-tool instructions when needed
  const affectedFilesBlock = (proposal.affectedFiles || []).length > 0
    ? `\n\nAFFECTED FILES:\n${(proposal.affectedFiles || []).map((f: any) => `  - [${f.action || 'edit'}] ${f.path || '?'}: ${f.description || ''}`).join('\n')}`
    : '';
  const affectedResourcesBlock = buildAffectedResourcesBlock(proposal);
  const diffBlock = proposal.diffPreview
    ? `\n\nDIFF PREVIEW / REFERENCE:\n\`\`\`\n${proposal.diffPreview}\n\`\`\``
    : '';

  const srcToolBlock = needsSrcEdit ? [
    ``,
    `⚠️ CRITICAL — SRC EDIT TOOLS: You MUST use src-specific tools for ALL src/ edits.`,
    `Do NOT use find_replace, replace_lines, create_file, or write_file for src/ paths — those`,
    `resolve to workspace, not src/, and will FAIL with "file not found". Use ONLY:`,
    `  • source_stats(file)                                     — src/ file metadata`,
    `  • read_source(file, start_line?, num_lines?)               — read src/ file`,
    `  • list_source(path?)                                       — list src/ dir`,
    `  • grep_source(pattern, path?)                              — search src/`,
    `  • find_replace_source(file, find, replace)                 — text swap`,
    `  • replace_lines_source(file, start_line, end_line, new_content) — line edit`,
    `  • insert_after_source(file, after_line, content)           — insert lines`,
    `  • delete_lines_source(file, start_line, end_line)          — delete lines`,
    `  • write_source(file, content, overwrite?)                  — create/overwrite src file`,
    `Prefer find_replace_source with a complete exact anchor, or write_source for full-file rewrites.`,
    `Avoid fragile line-number edits after prior insertions/deletions. If you use line tools, re-read the exact surrounding lines immediately before each edit.`,
    `Source write tools reject syntactically invalid TypeScript/JavaScript before writing. Treat that as a correction signal and retry with a structurally complete edit.`,
	  ].join('\n') : '';
	  const promToolBlock = needsPromRootEdit ? [
	    ``,
	    `CRITICAL - PROM-ROOT EDIT TOOLS: You MUST use prom-root-specific tools for allowlisted project-root edits outside src/ and web-ui/.`,
	    `Do NOT use find_replace, replace_lines, create_file, write_file, or delete_file for these paths.`,
	    `Use ONLY:`,
	    `  - list_prom(path?)                                               - list allowlisted project-root dirs`,
	    `  - prom_file_stats(file)                                          - prom-root file metadata`,
	    `  - read_prom_file(file, start_line?, num_lines?, head?, tail?)     - read prom-root file`,
	    `  - grep_prom(pattern, path?, glob?, case_insensitive?)             - search prom-root`,
	    `  - find_replace_prom(file, find, replace)                         - text swap`,
	    `  - replace_lines_prom(file, start_line, end_line, new_content)     - line edit`,
	    `  - insert_after_prom(file, after_line, content)                   - insert lines`,
	    `  - delete_lines_prom(file, start_line, end_line)                  - delete lines`,
	    `  - write_prom_file(file, content, overwrite?)                     - create/overwrite prom-root file`,
	    `  - delete_prom_file(file)                                         - delete prom-root file`,
	  ].join('\n') : '';
  const webUiToolBlock = needsWebUiEdit ? [
    ``,
    `⚠️ CRITICAL — WEB-UI EDIT TOOLS: You MUST use web-ui-specific tools for ALL web-ui/ edits.`,
    `Do NOT use find_replace, replace_lines, create_file, or write_file for web-ui/ paths.`,
    `Use ONLY:`,
    `  • webui_source_stats(file)                                       — web-ui file metadata`,
    `  • read_webui_source(file, head?, tail?)                           — read web-ui file`,
    `  • list_webui_source(path?)                                         — list web-ui dir`,
    `  • grep_webui_source(pattern, path?, glob?, case_insensitive?)     — search web-ui`,
    `  • find_replace_webui_source(file, find, replace)                  — text swap`,
    `  • replace_lines_webui_source(file, start_line, end_line, new_content) — line edit`,
    `  • insert_after_webui_source(file, after_line, content)            — insert lines`,
    `  • delete_lines_webui_source(file, start_line, end_line)           — delete lines`,
    `  • write_webui_source(file, content, overwrite?)                   — create/overwrite web-ui file`,
  ].join('\n') : '';

  const approvedExecutionSteps = getApprovedExecutionSteps(proposal);
  const parsedSteps = parseExecutorPromptSteps(executorPrompt);
  if (!usesDevSrcSelfEditRepair && approvedExecutionSteps.length < 2) {
    throw new Error('Executable proposals must include at least two approved execution_steps. Revise the proposal with explicit inspect/action-or-edit/verify/complete steps before approval.');
  }

  const fullPrompt = usesOperationalExecutionMode
    ? buildOperationalProposalPrompt({
        proposal,
        proposalId,
        executorPrompt,
        lane: executionLane,
        affectedResourcesBlock,
        diffBlock,
      })
    : [
		    `[APPROVED PROPOSAL EXECUTION]`,
        `LANE: code_change`,
        `Proposal ID: ${proposalId}`,
        devSrcSandboxBlock,
		    srcToolBlock,
		    webUiToolBlock,
		    promToolBlock,
    ``,
    `TITLE: ${proposal.title || 'Untitled'}`,
    `PRIORITY: ${proposal.priority || 'medium'}`,
    `TYPE: ${proposal.type || 'general'}`,
    ``,
    `SUMMARY: ${proposal.summary || ''}`,
    ``,
    `FULL IMPLEMENTATION PLAN:`,
    proposal.details || proposal.summary || executorPrompt,
    buildExecutionStepsBlock(proposal),
    affectedFilesBlock,
    diffBlock,
    proposal.estimatedImpact ? `\nEXPECTED IMPACT: ${proposal.estimatedImpact}` : '',
    needsBuild ? `\nSANDBOX VERIFICATION REQUIRED: Yes — run ${canonicalBuildCommand} after edits inside this isolated proposal workspace. MANDATORY. Stop if build fails — task will pause for assistance.` : '',
    ``,
    `GLOBAL RULES:`,
    `- Execute only the approved proposal scope and approved steps.`,
    `- Do not call declare_plan; execution_steps are already the task plan.`,
    `- Call step_complete after each approved step.`,
    `- If blocked or if an unapproved file is required, pause clearly instead of broadening scope.`,
    `- Write exactly one final write_note with tag "task_complete"; that note completes the task, so do not call step_complete afterward.`,
    ``,
    `CODE_CHANGE RULES:`,
    `- Use only source-specific tools for src/ and web-ui/ edits.`,
    `- Generic workspace write tools are disabled in this lane.`,
    `- Re-read before fragile line-number edits.`,
    `- Run the canonical sandbox verification command before completion.`,
    `- Do not call prom_apply_dev_changes inside this isolated proposal workspace; any live sync/build/restart must happen from the live repo after verified promotion, not from the sandbox.`,
    `- If verification fails, stop source edits and follow the repair-proposal flow only when explicitly allowed.`,
    ``,
    `INSTRUCTIONS:`,
	    `1. Read affected files with ${needsSrcEdit || needsWebUiEdit || needsPromRootEdit ? 'the correct source read tool first (read_source for src/, read_webui_source for web-ui/, read_prom_file for allowlisted prom-root files)' : 'read_file first'} to understand current state.`,
	    `2. Apply edits using ${needsSrcEdit || needsWebUiEdit || needsPromRootEdit ? 'the source tool matching the target path and edit operation (src/*_source for src/, webui/*_webui_source for web-ui/, *_prom for allowlisted prom-root files)' : 'find_replace or replace_lines'}.`,
    `3. For one-time parallel side work, use additive background primitives: background_spawn, background_status/background_progress, background_join.`,
    `4. ${needsBuild ? `Run sandbox verification: run_command({command:"${canonicalBuildCommand}", shell:true}). If it fails, STOP — do not retry.` : 'Verify your changes are correct.'}`,
    `5. Report exactly what was changed and any issues encountered.`,
    ``,
    executorPrompt ? `ADDITIONAL EXECUTOR INSTRUCTIONS:\n${executorPrompt}` : '',
    ``,
    `Proposal ID: ${proposalId}`,
  ].filter(Boolean).join('\n');

  // Build plan steps from executorPrompt numbered steps, or fall back to per-file steps
  const planSteps: Array<{ index: number; description: string; status: 'pending' }> = [];
  if (approvedExecutionSteps.length > 0) {
    planSteps.push(...approvedExecutionSteps);
    const lastDesc = (approvedExecutionSteps[approvedExecutionSteps.length - 1]?.description || '').toLowerCase();
    if (needsBuild && !/build|compile|restart/i.test(lastDesc)) {
      planSteps.push({ index: planSteps.length, description: `Run ${canonicalBuildCommand} to compile and verify. Stop immediately if build fails and hand off to a repair proposal.`, status: 'pending' });
    }
  } else if (usesOperationalExecutionMode) {
    planSteps.push(...buildOperationalPlanSteps(executionLane, executorPrompt, proposal.details));
  } else if (usesDevSrcSelfEditRepair) {
    planSteps.push(
      { index: 0, description: 'Inspect the captured build failure and failed sandbox state.', status: 'pending' },
      { index: 1, description: 'Apply the minimum repair to the approved src/web-ui files only.', status: 'pending' },
      { index: 2, description: `Run ${canonicalBuildCommand} in the repair sandbox and stop if it fails again.`, status: 'pending' },
    );
  } else if (parsedSteps.length >= 2) {
    parsedSteps.forEach((desc, i) => planSteps.push({ index: i, description: desc.slice(0, 300), status: 'pending' }));
    const lastDesc = (parsedSteps[parsedSteps.length - 1] || '').toLowerCase();
    if (needsBuild && !/build|compile|restart/i.test(lastDesc)) {
      planSteps.push({ index: planSteps.length, description: `Run ${canonicalBuildCommand} to compile and verify. Stop immediately if build fails and hand off to a repair proposal.`, status: 'pending' });
    }
  } else {
    let stepIdx = 0;
    planSteps.push({ index: stepIdx++, description: 'Read all affected source files to understand current state.', status: 'pending' });
    for (const af of (proposal.affectedFiles || [])) {
      const verb = af.action === 'create' ? 'Create' : af.action === 'delete' ? 'Delete' : 'Edit';
      planSteps.push({ index: stepIdx++, description: `${verb} ${af.path || '?'}${af.description ? ': ' + af.description : ''}`, status: 'pending' });
    }
    if (needsBuild) planSteps.push({ index: stepIdx++, description: `Run ${canonicalBuildCommand} to compile and verify. Stop if build fails — task will pause for assistance.`, status: 'pending' });
    planSteps.push({ index: stepIdx++, description: 'Verify all changes and report summary.', status: 'pending' });
  }

  console.log(`[Proposals] Dispatching: "${proposal.title}" (${proposalId}) — sessionId: ${sessionId}`);

	  try {
	    const taskChannel: 'web' | 'telegram' = opts?.channel === 'telegram' ? 'telegram' : 'web';
    let teamTaskContext: { callerContext: string; teamWorkspacePath?: string; agentName: string } | undefined;
    let teamExecutorProviderStr: string | undefined;
    if (teamExecution) {
      const { getManagedTeam } = await import('../teams/managed-teams.js');
      const {
        buildTeamSubagentCallerContext,
        resolveTeamSubagentModelRouting,
      } = await import('../teams/team-dispatch-runtime.js');
      const team = getManagedTeam(String(teamExecution.teamId || ''));
      const executorAgentId = String(teamExecution.executorAgentId || '').trim();
      if (!team) throw new Error(`Team not found for team proposal: ${teamExecution.teamId}`);
      if (!executorAgentId || !Array.isArray(team.subagentIds) || !team.subagentIds.includes(executorAgentId)) {
        throw new Error(`Assigned proposal executor "${executorAgentId || '(missing)'}" is not a member of team "${team.name || team.id}".`);
      }
      // The full proposal prompt is already the task's canonical assignment
      // (first user message, re-sent every round), so the caller context
      // carries only identity, paths, room state and pending messages.
      teamTaskContext = buildTeamSubagentCallerContext(
        team.id,
        executorAgentId,
        '',
        { sourceLabel: 'TEAM PROPOSAL EXECUTION' },
      );
      teamExecutorProviderStr = resolveTeamSubagentModelRouting(executorAgentId).executorProvider;
    }
	    // Resolve executor model: explicit executorProviderId/Model takes priority,
    // then fall back to riskTier → agent_model_defaults config key.
	    let executorProviderStr: string | undefined = teamExecution
        ? teamExecutorProviderStr
        : proposal.executorProviderId && proposal.executorModel
          ? `${proposal.executorProviderId}/${proposal.executorModel}`
          : undefined;
	    if (!teamExecution && !executorProviderStr && proposal.riskTier) {
      try {
        const { getConfig } = await import('../../config/config.js');
        const cfgDefaults = (getConfig().getConfig() as any)?.agent_model_defaults || {};
        const configKey = proposal.riskTier === 'low' ? 'proposal_executor_low_risk' : 'proposal_executor_high_risk';
        const fromConfig: string | undefined = cfgDefaults[configKey];
        if (fromConfig) executorProviderStr = fromConfig;
      } catch { /* non-fatal — fall through to default */ }
    }
	    // Re-read the durable status right before the executor exists: a deny or expiry
	    // that landed during the awaits above must not start a task.
	    const storedStatus = loadProposal(proposalId)?.status;
	    if (storedStatus !== 'approved') {
	      const statusErr: any = proposalActionError(409, `Proposal is ${storedStatus || 'missing'}, so no executor task was started.`);
	      statusErr.proposalStatusGuard = true;
	      throw statusErr;
	    }
	    const task = createTask({
		      sessionId,
		      title: `[Proposal] ${proposal.title || 'Untitled'}`,
		      prompt: fullPrompt,
		      channel: teamExecution ? 'web' : taskChannel,
		      telegramChatId: !teamExecution && taskChannel === 'telegram' ? opts?.telegramChatId : undefined,
		      plan: planSteps,
		      executorProvider: executorProviderStr,
          agentWorkspace: devSrcWorkspace?.projectRoot || teamTaskContext?.teamWorkspacePath,
          originatingSessionId: teamExecution?.originatingSessionId,
          suppressOriginDelivery: Boolean(teamExecution),
          teamSubagent: teamExecution ? {
            teamId: String(teamExecution.teamId),
            agentId: String(teamExecution.executorAgentId),
            agentName: teamTaskContext?.agentName || teamExecution.executorAgentName,
            callerContext: teamTaskContext?.callerContext,
          } : undefined,
		      proposalExecution: {
	        proposalId,
            mode: usesDevSrcSelfEditRepair
              ? DEV_SRC_SELF_EDIT_REPAIR_MODE
              : usesDevSrcSelfEdit
                ? DEV_SRC_SELF_EDIT_MODE
                : executionLane,
            projectRoot: devSrcWorkspace?.projectRoot,
            liveProjectRoot: devSrcWorkspace?.liveProjectRoot,
            buildRequired: needsBuild,
            canonicalBuildCommand,
            liveFileBaselines: usesDevSrcSelfEdit ? devSrcWorkspace?.liveFileBaselines : undefined,
            promotion: usesDevSrcSelfEdit ? { status: 'pending' } : undefined,
		        mutationScope: proposalMutationScope,
	            repairContext: repairContext ? { ...repairContext } : undefined,
            teamExecution: teamExecution ? { ...teamExecution } : undefined,
		      },
		    });
		    if (!task || !String(task.id || '').trim()) {
		      throw new Error('Executor task was not created.');
		    }
	    // Mark proposal as executing with the REAL background task id.
	    markProposalExecuting(proposalId, task.id);
      appendAuditEntry({
        sessionId,
        agentId: proposal.executorAgentId || proposal.sourceAgentId || 'proposal_executor',
        actionType: 'approval_resolved',
        toolName: 'proposal_dispatch',
        toolArgs: proposalLifecycleAuditArgs(proposal, {
          taskId: task.id,
          sessionId,
          executionLane,
          usesDevSrcSelfEdit,
          usesDevSrcSelfEditRepair,
          planSteps,
          canonicalBuildCommand,
        }),
        policyTier: 'commit',
        approvalStatus: 'approved',
        resultSummary: `Started proposal executor task ${task.id}`,
      });
      if (usesDevSrcSelfEditRepair && repairContext?.resumeOriginalTaskId) {
        const originalTask = loadTask(String(repairContext.resumeOriginalTaskId));
        if (originalTask?.proposalExecution?.buildFailure) {
          originalTask.proposalExecution = {
            ...(originalTask.proposalExecution || {}),
            buildFailure: {
              ...originalTask.proposalExecution.buildFailure,
              status: 'repairing',
              repairProposalId: proposalId,
              repairTaskId: task.id,
            },
          };
          saveTask(originalTask);
          _broadcastFn?.({ type: 'task_panel_update', taskId: originalTask.id });
        }
      }
		    _broadcastFn?.({
          type: 'proposal_executing',
          proposalId,
          title: proposal.title,
          sessionId,
          taskId: task.id,
          channel: teamExecution ? 'team_chat' : taskChannel,
          teamId: teamExecution?.teamId,
          agentId: teamExecution?.executorAgentId,
        });
	    _broadcastFn?.({ type: 'bg_task_created', taskId: task.id, title: task.title });
	    launchBackgroundTaskRunner(task.id);
	    return { taskId: task.id, sessionId };
	  } catch (taskErr: any) {
	    // A status-guard refusal created nothing, so there is nothing to fail or repair.
	    if (taskErr?.proposalStatusGuard) throw taskErr;
	    console.error(`[Proposals] Task launch failed for ${proposalId}:`, taskErr?.message);
	    markProposalFailed(proposalId, taskErr?.message || 'Task launch failed');
      appendAuditEntry({
        sessionId,
        agentId: proposal.executorAgentId || proposal.sourceAgentId || 'proposal_executor',
        actionType: 'approval_resolved',
        toolName: 'proposal_dispatch',
        toolArgs: proposalLifecycleAuditArgs(proposal, {
          sessionId,
          executionLane,
          canonicalBuildCommand,
        }),
        policyTier: 'commit',
        approvalStatus: 'rejected',
        resultSummary: `Proposal executor dispatch failed: ${taskErr?.message || 'Unknown error'}`,
        error: taskErr?.message || 'Task launch failed',
      });
      if (repairContext?.rootProposalId) {
        markProposalRepairing(
          String(repairContext.rootProposalId),
          `Repair proposal ${proposalId} could not be launched: ${taskErr?.message || 'Task launch failed'}.`,
        );
      }
	    throw taskErr;
	  }
}

// ── POST /api/proposals/:id/deny ─────────────────────────────────────────────
router.post('/api/proposals/:id/deny', (req: Request, res: Response) => {
  try {
    const notes = String(req.body?.notes || '').trim() || undefined;
    const proposal = denyProposalAction(req.params.id, notes);

    res.json({ success: true, proposal });
  } catch (err: any) {
    res.status(err?.statusCode || 500).json({ success: false, error: err?.message || 'Failed to deny proposal' });
  }
});

// ── WS broadcast helper ───────────────────────────────────────────────────────
// server-v2 calls setBroadcastFn() once on startup to inject broadcastWS.
// This lets proposals anywhere in the system push live updates to the UI.

type BroadcastFn = (msg: Record<string, any>) => void;
let _broadcastFn: BroadcastFn | null = null;

export function setProposalsBroadcast(fn: BroadcastFn): void {
  _broadcastFn = fn;
  // Also wire the proposal-store so createProposal() anywhere auto-broadcasts
  setProposalStoreBroadcast(fn);
}

/**
 * Call this whenever a proposal is created anywhere in the system
 * (policy engine, team manager, nightly consolidator, etc.)
 * It sends a WS event so the right-column approval panel refreshes live.
 */
export function broadcastProposalCreated(proposal: {
  id: string;
  title: string;
  priority: string;
  sourceAgentId?: string;
  sourceTeamId?: string;
  sessionId?: string;
}): void {
  _broadcastFn?.({
    type: 'proposal_created',
    proposalId: proposal.id,
    title: proposal.title,
    priority: proposal.priority,
    sourceAgentId: proposal.sourceAgentId,
    sourceTeamId: proposal.sourceTeamId,
    // sessionId is present when created from a specific chat session
    // (right column shows it); absent for team/background proposals
    // (shows on Proposals page only)
    sessionId: proposal.sessionId,
  });
}

export { router };
