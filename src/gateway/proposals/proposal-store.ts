import { normalizeContentReview, type ContentReview } from '../content-review.js';

/**
 * proposal-store.ts
 *
 * Persistent store for agent-generated proposals that require human approval
 * before execution. Used by the nightly consolidator, feature scout pipeline,
 * and any agent that wants to propose src/ changes or large actions.
 *
 * Storage: workspace/proposals/
 *   pending/   — awaiting human decision
 *   approved/  — approved, awaiting or in execution
 *   denied/    — rejected
 *   archive/   — completed (executed or expired)
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { getConfig } from '../../config/config';
import { appendAuditEntry } from '../audit-log.js';
import {
  type ProposalRepairContext,
  normalizeProposalRepairContext,
} from './repair-context.js';
import { compactProposalError } from './proposal-execution.js';

// ─── Optional broadcast hook ──────────────────────────────────────────────────
// Set by proposals.router.ts after the WS server is up.
// Allows createProposal() anywhere in the system to push a live WS event.
type BroadcastFn = (msg: Record<string, any>) => void;
let _broadcast: BroadcastFn | null = null;
export function setProposalStoreBroadcast(fn: BroadcastFn): void { _broadcast = fn; }

// ─── Types ─────────────────────────────────────────────────────────────────────

export type ProposalType =
  | 'feature_addition'
  | 'src_edit'
  | 'config_change'
  | 'task_trigger'
  | 'memory_update'
  | 'skill_evolution'
  | 'prompt_mutation'
  | 'general';

export type ProposalStatus = 'pending' | 'approved' | 'denied' | 'executing' | 'repairing' | 'executed' | 'failed' | 'expired';
export type ProposalPriority = 'critical' | 'high' | 'medium' | 'low';
// Execution lanes (the contract that actually drives executor behavior):
//   general    — read, research, audit, and internal Prometheus orchestration
//                (start/dispatch a team, message a subagent, update team/subagent,
//                surface config/prompt/memory suggestions). No user-file writes
//                or external-world side effects.
//   action     — substantive agency in the user's world: build/fix in the
//                workspace + allowed paths, respond to an incoming email/webhook/
//                notification. Carries the hardened + current-state contract.
//   code_change — Prometheus's own src/ + web-ui/ self-edits (sandboxed, private
//                builds only).
// Legacy 'review' proposals normalize to 'general' on read (see
// normalizeProposalExecutionMode).
export type ProposalExecutionMode = 'code_change' | 'action' | 'general';

export interface ProposalAffectedFile {
  path: string;
  action: 'create' | 'edit' | 'delete';
  description: string;
}

export type ProposalExecutionStepKind =
  | 'inspect'
  | 'edit'
  | 'write_artifact'
  | 'trigger'
  | 'verify'
  | 'build'
  | 'complete'
  | 'other';

export interface ProposalExecutionStep {
  title: string;
  kind?: ProposalExecutionStepKind;
  description?: string;
  successCriteria?: string;
}

export interface ProposalContentSnapshot {
  contentReview?: ContentReview;
  executionMode?: ProposalExecutionMode;
  type: ProposalType;
  priority: ProposalPriority;
  title: string;
  summary: string;
  details: string;
  affectedFiles: ProposalAffectedFile[];
  executionSteps?: ProposalExecutionStep[];
  diffPreview?: string;
  estimatedImpact?: string;
  requiresBuild: boolean;
  requiresSrcEdit?: boolean;
  executorAgentId?: string;
  executorPrompt?: string;
  /** Risk tier set by the proposal author. Determines which model runs the execution task. */
  riskTier?: 'low' | 'high';
  /** Provider to use for the execution task (e.g. 'anthropic' for low-risk/Haiku). */
  executorProviderId?: string;
  /** Model to use for the execution task (e.g. 'claude-haiku-4-5-20251001'). */
  executorModel?: string;
  teamExecution?: ProposalTeamExecution;
}

export interface ProposalTeamExecution {
  teamId: string;
  managerSessionId: string;
  executorAgentId: string;
  executorAgentName?: string;
  returnTarget: 'team_chat';
  originatingSessionId?: string;
  notifyMainAgentOnError?: boolean;
}

export interface ProposalRevision {
  version: number;
  editedAt: number;
  editedBy?: string;
  note?: string;
  snapshot: ProposalContentSnapshot;
}

export interface ProposalApprovalSnapshot {
  approvedAt: number;
  approvedVersion: number;
  snapshot: ProposalContentSnapshot;
}

export interface Proposal {
  contentReview?: ContentReview;
  id: string;
  executionMode?: ProposalExecutionMode;
  type: ProposalType;
  priority: ProposalPriority;
  title: string;
  summary: string;
  details: string;
  sourceAgentId: string;
  sourceTeamId?: string;
  sourcePipeline?: string;
  affectedFiles: ProposalAffectedFile[];
  executionSteps?: ProposalExecutionStep[];
  diffPreview?: string;
  estimatedImpact?: string;
  requiresBuild: boolean;
  requiresSrcEdit?: boolean;   // true = execution session gets src-edit tools (find_replace_source etc.)
  executorAgentId?: string;
  executorPrompt?: string;
  riskTier?: 'low' | 'high';
  executorProviderId?: string;
  executorModel?: string;
  teamExecution?: ProposalTeamExecution;
  status: ProposalStatus;
  version: number;
  revisionHistory: ProposalRevision[];
  approvalSnapshot?: ProposalApprovalSnapshot;
  createdAt: number;
  updatedAt: number;
  decidedAt?: number;
  executedAt?: number;
  executorTaskId?: string;
  executionResult?: string;
  notes?: string;
  sourceSessionId?: string;
  repairContext?: ProposalRepairContext;
}

export interface ProposalUpdateInput {
  contentReview?: ContentReview;
  executionMode?: ProposalExecutionMode;
  type?: ProposalType;
  priority?: ProposalPriority;
  title?: string;
  summary?: string;
  details?: string;
  affectedFiles?: ProposalAffectedFile[];
  executionSteps?: ProposalExecutionStep[];
  diffPreview?: string;
  estimatedImpact?: string;
  requiresBuild?: boolean;
  requiresSrcEdit?: boolean;
  executorAgentId?: string;
  executorPrompt?: string;
  teamExecution?: ProposalTeamExecution;
}

export type UpdatePendingProposalError = 'not_found' | 'not_pending' | 'validation_failed';

export type UpdatePendingProposalResult =
  | { ok: true; proposal: Proposal; changed: boolean }
  | { ok: false; error: UpdatePendingProposalError; proposal?: Proposal; missingSections?: string[] };

// ─── Paths ─────────────────────────────────────────────────────────────────────

function getProposalsRoot(): string {
  const ws = getConfig().getWorkspacePath();
  const root = path.join(ws, 'proposals');
  ['pending', 'approved', 'denied', 'archive'].forEach(d =>
    fs.mkdirSync(path.join(root, d), { recursive: true })
  );
  return root;
}

function statusToBucket(status: ProposalStatus): string {
  if (status === 'pending') return 'pending';
  if (status === 'approved' || status === 'executing' || status === 'repairing') return 'approved';
  if (status === 'denied') return 'denied';
  return 'archive';
}

function proposalPath(status: ProposalStatus, id: string): string {
  return path.join(getProposalsRoot(), statusToBucket(status), `${id}.json`);
}

function findProposalFile(id: string): string | null {
  const root = getProposalsRoot();
  for (const bucket of ['pending', 'approved', 'denied', 'archive']) {
    const p = path.join(root, bucket, `${id}.json`);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

// ─── Src proposal validation ───────────────────────────────────────────────────
// Proposals that touch src/ MUST include these exact sections in details/plan.
export const SRC_PROPOSAL_REQUIRED_SECTIONS = [
  'Why this change',
  'Exact source edits',
  'Deterministic behavior after patch',
  'Acceptance tests',
  'Risks and compatibility',
] as const;

function isSrcPath(filePath: string): boolean {
  const normalized = String(filePath || '').replace(/\\/g, '/').trim();
  return normalized.startsWith('src/') || normalized.startsWith('./src/') || normalized.includes('/src/');
}

export function hasSrcAffectedFiles(affectedFiles: ProposalAffectedFile[]): boolean {
  if (!Array.isArray(affectedFiles)) return false;
  return affectedFiles.some(f => isSrcPath(typeof f === 'object' ? (f as any).path : String(f)));
}

/** Returns missing section names if details does not include all required sections. */
export function validateSrcProposalDetails(details: string, affectedFiles: ProposalAffectedFile[]): string[] {
  if (!hasSrcAffectedFiles(affectedFiles)) return [];
  const text = (details || '').toLowerCase();
  const missing: string[] = [];
  for (const section of SRC_PROPOSAL_REQUIRED_SECTIONS) {
    if (!text.includes(section.toLowerCase())) missing.push(section);
  }
  return missing;
}

function hasSourceReadEvidence(text: string): boolean {
  return (
    /\b(read_source|grep_source|source_stats|validate_source|read_webui_source|grep_webui_source|webui_source_stats|validate_webui_source|read_prom_file|grep_prom|prom_file_stats|validate_prom_file|workspace_read|read_files_batch|search_files|workspace_code_nav)\b/.test(text)
    || /\bsource[-\s]?read evidence\b/.test(text)
  );
}

function validateSrcProposalReadiness(partial: Pick<Proposal, 'type' | 'executionMode' | 'details' | 'affectedFiles' | 'executorPrompt' | 'riskTier' | 'sourcePipeline'>): string[] {
  const affectedFiles = partial.affectedFiles || [];
  if (!hasSrcAffectedFiles(affectedFiles)) return [];

  const missing: string[] = validateSrcProposalDetails(partial.details || '', affectedFiles);
  const sourcePipeline = String(partial.sourcePipeline || '');
  const isBuildRepair = sourcePipeline.startsWith('proposal_build_failure');
  const detailsText = String(partial.details || '').toLowerCase();
  const executorText = String(partial.executorPrompt || '').toLowerCase();

  // The strict src contract is keyed to the code_change lane, not the type label.
  // Accept the legacy 'src_edit' type as an implicit code_change for back-compat.
  const lane = normalizeProposalExecutionMode(partial.executionMode);
  if (lane !== 'code_change' && partial.type !== 'src_edit') {
    missing.push('execution_mode must be code_change for src/ or web-ui/ edits');
  }
  if (partial.riskTier !== 'low' && partial.riskTier !== 'high') {
    missing.push('riskTier must be low or high');
  }
  if (!String(partial.executorPrompt || '').trim()) {
    missing.push('executorPrompt');
  }

  // Build-failure repair proposals are generated from compiler output after an
  // approved task is already blocked, so they may not have a fresh read_source
  // citation. Normal src proposals must prove the plan came from current code.
  if (!isBuildRepair && !hasSourceReadEvidence(`${detailsText}\n${executorText}`)) {
    missing.push('source-read evidence');
  }

  const affectedSrcPaths = affectedFiles
    .map(f => String((f as any)?.path || '').replace(/\\/g, '/').replace(/^\.?\//, '').trim())
    .filter(p => p.startsWith('src/'));
  for (const filePath of affectedSrcPaths) {
    if (!detailsText.includes(filePath.toLowerCase()) && !executorText.includes(filePath.toLowerCase())) {
      missing.push(`affected file plan for ${filePath}`);
    }
  }

  return Array.from(new Set(missing));
}

// ─── CRUD helpers ──────────────────────────────────────────────────────────────

function cloneAffectedFiles(files: ProposalAffectedFile[] | undefined): ProposalAffectedFile[] {
  if (!Array.isArray(files)) return [];
  return files.map(f => ({
    path: String((f as any)?.path || ''),
    action: ((f as any)?.action === 'create' || (f as any)?.action === 'delete') ? (f as any).action : 'edit',
    description: String((f as any)?.description || ''),
  }));
}

function normalizeExecutionStepKind(raw: any): ProposalExecutionStepKind | undefined {
  const value = String(raw || '').trim().toLowerCase();
  if ([
    'inspect',
    'edit',
    'write_artifact',
    'trigger',
    'verify',
    'build',
    'complete',
    'other',
  ].includes(value)) {
    return value as ProposalExecutionStepKind;
  }
  return undefined;
}

function normalizeProposalExecutionMode(raw: any): ProposalExecutionMode | undefined {
  const value = String(raw || '').trim().toLowerCase();
  // Legacy 'review' lane folds into 'general' (read-mostly is now a posture of
  // general, not its own lane).
  if (value === 'review') return 'general';
  if (value === 'code_change' || value === 'action' || value === 'general') {
    return value as ProposalExecutionMode;
  }
  return undefined;
}

function cloneExecutionSteps(steps: ProposalExecutionStep[] | undefined): ProposalExecutionStep[] | undefined {
  if (!Array.isArray(steps)) return undefined;
  const normalized = steps
    .map((step: any) => {
      const title = String(step?.title || step?.description || '').trim().slice(0, 240);
      if (!title) return null;
      const kind = normalizeExecutionStepKind(step?.kind);
      const description = String(step?.description || '').trim().slice(0, 1000);
      const successCriteria = String(step?.successCriteria || step?.success_criteria || '').trim().slice(0, 1000);
      return {
        title,
        kind,
        description: description || undefined,
        successCriteria: successCriteria || undefined,
      } as ProposalExecutionStep;
    })
    .filter(Boolean) as ProposalExecutionStep[];
  return normalized.length > 0 ? normalized.slice(0, 12) : undefined;
}

function normalizeProposalTeamExecution(raw: any): ProposalTeamExecution | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const teamId = String(raw.teamId || '').trim();
  const executorAgentId = String(raw.executorAgentId || '').trim();
  if (!teamId || !executorAgentId) return undefined;
  const managerSessionId = String(raw.managerSessionId || `team_coord_${teamId}`).trim();
  return {
    teamId,
    managerSessionId,
    executorAgentId,
    executorAgentName: raw.executorAgentName == null ? undefined : String(raw.executorAgentName).slice(0, 120),
    returnTarget: 'team_chat',
    originatingSessionId: raw.originatingSessionId == null ? undefined : String(raw.originatingSessionId),
    notifyMainAgentOnError: raw.notifyMainAgentOnError !== false,
  };
}

function buildProposalContentSnapshot(proposal: Pick<Proposal, keyof ProposalContentSnapshot>): ProposalContentSnapshot {
  return {
    contentReview: normalizeContentReview(proposal.contentReview),
    executionMode: normalizeProposalExecutionMode((proposal as any).executionMode),
    type: proposal.type,
    priority: proposal.priority,
    title: proposal.title,
    summary: proposal.summary,
    details: proposal.details,
    affectedFiles: cloneAffectedFiles(proposal.affectedFiles),
    executionSteps: cloneExecutionSteps((proposal as any).executionSteps),
    diffPreview: proposal.diffPreview,
    estimatedImpact: proposal.estimatedImpact,
    requiresBuild: proposal.requiresBuild,
    requiresSrcEdit: proposal.requiresSrcEdit,
    executorAgentId: proposal.executorAgentId,
    executorPrompt: proposal.executorPrompt,
    riskTier: proposal.riskTier,
    executorProviderId: proposal.executorProviderId,
    executorModel: proposal.executorModel,
    teamExecution: normalizeProposalTeamExecution((proposal as any).teamExecution),
  };
}

function normalizeRevision(raw: any): ProposalRevision {
  const snapshotRaw = (raw && typeof raw.snapshot === 'object') ? raw.snapshot : {};
  const snapshot: ProposalContentSnapshot = {
    contentReview: normalizeContentReview(snapshotRaw.contentReview),
    executionMode: normalizeProposalExecutionMode(snapshotRaw.executionMode || snapshotRaw.execution_mode),
    type: (snapshotRaw.type || 'general') as ProposalType,
    priority: (snapshotRaw.priority || 'medium') as ProposalPriority,
    title: String(snapshotRaw.title || ''),
    summary: String(snapshotRaw.summary || ''),
    details: String(snapshotRaw.details || ''),
    affectedFiles: cloneAffectedFiles(snapshotRaw.affectedFiles),
    executionSteps: cloneExecutionSteps(snapshotRaw.executionSteps),
    diffPreview: snapshotRaw.diffPreview == null ? undefined : String(snapshotRaw.diffPreview),
    estimatedImpact: snapshotRaw.estimatedImpact == null ? undefined : String(snapshotRaw.estimatedImpact),
    requiresBuild: snapshotRaw.requiresBuild === true,
    requiresSrcEdit: snapshotRaw.requiresSrcEdit === true ? true : undefined,
    executorAgentId: snapshotRaw.executorAgentId == null ? undefined : String(snapshotRaw.executorAgentId),
    executorPrompt: snapshotRaw.executorPrompt == null ? undefined : String(snapshotRaw.executorPrompt),
    riskTier: snapshotRaw.riskTier === 'low' ? 'low' : snapshotRaw.riskTier === 'high' ? 'high' : undefined,
    executorProviderId: snapshotRaw.executorProviderId == null ? undefined : String(snapshotRaw.executorProviderId),
    executorModel: snapshotRaw.executorModel == null ? undefined : String(snapshotRaw.executorModel),
    teamExecution: normalizeProposalTeamExecution(snapshotRaw.teamExecution),
  };
  return {
    version: Math.max(1, Math.floor(Number(raw?.version) || 1)),
    editedAt: Math.floor(Number(raw?.editedAt) || Date.now()),
    editedBy: raw?.editedBy == null ? undefined : String(raw.editedBy),
    note: raw?.note == null ? undefined : String(raw.note),
    snapshot,
  };
}

function normalizeProposal(raw: Proposal): Proposal {
  const normalized: Proposal = {
    ...raw,
    contentReview: normalizeContentReview(raw.contentReview),
    executionMode: normalizeProposalExecutionMode((raw as any).executionMode || (raw as any).execution_mode),
    type: (raw.type || 'general') as ProposalType,
    priority: (raw.priority || 'medium') as ProposalPriority,
    title: String(raw.title || ''),
    summary: String(raw.summary || ''),
    details: String(raw.details || ''),
    affectedFiles: cloneAffectedFiles(raw.affectedFiles),
    executionSteps: cloneExecutionSteps((raw as any).executionSteps),
    requiresBuild: raw.requiresBuild === true,
    teamExecution: normalizeProposalTeamExecution((raw as any).teamExecution),
    version: Number.isFinite(Number((raw as any).version)) && Number((raw as any).version) > 0
      ? Math.floor(Number((raw as any).version))
      : 1,
    repairContext: normalizeProposalRepairContext((raw as any).repairContext),
    revisionHistory: Array.isArray((raw as any).revisionHistory)
      ? (raw as any).revisionHistory.map((r: any) => normalizeRevision(r))
      : [],
    approvalSnapshot: undefined,
  };

  if ((raw as any).approvalSnapshot && typeof (raw as any).approvalSnapshot === 'object') {
    const approval = (raw as any).approvalSnapshot;
    normalized.approvalSnapshot = {
      approvedAt: Math.floor(Number(approval.approvedAt) || Date.now()),
      approvedVersion: Math.max(1, Math.floor(Number(approval.approvedVersion) || normalized.version)),
      snapshot: normalizeRevision({ version: normalized.version, editedAt: Date.now(), snapshot: approval.snapshot }).snapshot,
    };
  }

  if (normalized.revisionHistory.length === 0) {
    normalized.revisionHistory = [{
      version: normalized.version,
      editedAt: Number(normalized.createdAt || Date.now()),
      editedBy: normalized.sourceAgentId || 'system',
      note: 'Initial proposal content',
      snapshot: buildProposalContentSnapshot(normalized),
    }];
  }

  return normalized;
}

function proposalAuditArgs(proposal: Proposal): Record<string, any> {
  return {
    proposalId: proposal.id,
    type: proposal.type,
    executionMode: proposal.executionMode,
    priority: proposal.priority,
    title: proposal.title,
    summary: proposal.summary,
    details: proposal.details,
    affectedFiles: proposal.affectedFiles,
    executionSteps: proposal.executionSteps,
    diffPreview: proposal.diffPreview,
    estimatedImpact: proposal.estimatedImpact,
    requiresBuild: proposal.requiresBuild,
    requiresSrcEdit: proposal.requiresSrcEdit,
    sourceAgentId: proposal.sourceAgentId,
    sourceTeamId: proposal.sourceTeamId,
    sourcePipeline: proposal.sourcePipeline,
    sourceSessionId: proposal.sourceSessionId,
    executorAgentId: proposal.executorAgentId,
    riskTier: proposal.riskTier,
  };
}

function appendProposalStatusAudit(
  proposal: Proposal,
  summary: string,
  extra: Record<string, any> = {},
): void {
  const status = String(proposal.status || '').toLowerCase();
  appendAuditEntry({
    sessionId: `proposal_${proposal.id}`,
    agentId: proposal.executorAgentId || proposal.sourceAgentId || 'proposal_executor',
    actionType: 'approval_resolved',
    toolName: 'proposal_status',
    toolArgs: {
      ...proposalAuditArgs(proposal),
      status: proposal.status,
      executorTaskId: proposal.executorTaskId,
      executedAt: proposal.executedAt,
      executionResult: proposal.executionResult,
      ...extra,
    },
    policyTier: status === 'executed' || status === 'failed' || status === 'expired' ? 'commit' : 'propose',
    approvalStatus: status === 'failed' || status === 'expired' ? 'rejected' : 'approved',
    resultSummary: summary,
    error: status === 'failed' ? proposal.executionResult : undefined,
  });
}

function boundedProposalResult(value: unknown, fallback: string, maxChars = 1000): string {
  const result = String(value ?? '').trim();
  if (!result) return fallback;
  return result.slice(0, maxChars);
}

// ─── CRUD ──────────────────────────────────────────────────────────────────────

export function createProposal(
  partial: Omit<Proposal, 'id' | 'status' | 'version' | 'revisionHistory' | 'approvalSnapshot' | 'createdAt' | 'updatedAt'>
): Proposal {
  const missing = validateSrcProposalReadiness(partial);
  if (missing.length > 0) {
    throw new Error(
      `[ProposalStore] Proposals that edit src/ must be approval-ready implementation plans. ` +
      `Required details sections: ${SRC_PROPOSAL_REQUIRED_SECTIONS.join(', ')}. ` +
      `Missing: ${missing.join(', ')}. ` +
      `Read the current source, include exact affected src/ paths and an executorPrompt, then resubmit.`,
    );
  }

  enforceAutomatedProposalGate(partial);

  const id = `prop_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const proposalBase: Proposal = {
    ...partial,
    id,
    status: 'pending',
    version: 1,
    revisionHistory: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  const proposal = normalizeProposal(proposalBase);

  const filePath = proposalPath('pending', id);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(proposal, null, 2), 'utf-8');
  console.log(`[ProposalStore] Created "${proposal.title}" (${id})`);

  appendAuditEntry({
    sessionId: `proposal_${proposal.id}`,
    agentId: proposal.sourceAgentId || 'proposal_author',
    actionType: 'approval_requested',
    toolName: 'proposal_created',
    toolArgs: proposalAuditArgs(proposal),
    policyTier: 'propose',
    approvalStatus: 'pending',
    resultSummary: `Created proposal "${proposal.title}" (${proposal.id})`,
  });

  // Broadcast live event so UI right-column + Proposals page update instantly
  try {
    _broadcast?.({
      type: 'proposal_created',
      proposalId: proposal.id,
      title: proposal.title,
      priority: proposal.priority,
      sourceAgentId: proposal.sourceAgentId,
      sourceTeamId: proposal.sourceTeamId || proposal.teamExecution?.teamId,
      sessionId: proposal.sourceSessionId,
    });
  } catch { /* broadcast is best-effort */ }

  return proposal;
}

export function loadProposal(id: string): Proposal | null {
  const filePath = findProposalFile(id);
  if (!filePath) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Proposal;
    return normalizeProposal(parsed);
  } catch {
    return null;
  }
}

export function saveProposal(proposal: Proposal): void {
  const normalized = normalizeProposal(proposal);
  normalized.updatedAt = Date.now();
  const currentFile = findProposalFile(normalized.id);
  const targetFile = proposalPath(normalized.status, normalized.id);
  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  fs.writeFileSync(targetFile, JSON.stringify(normalized, null, 2), 'utf-8');
  if (currentFile && currentFile !== targetFile) {
    try { fs.unlinkSync(currentFile); } catch { /* ok */ }
  }
}

export function listProposals(statusFilter?: ProposalStatus | ProposalStatus[]): Proposal[] {
  const root = getProposalsRoot();
  const statuses = statusFilter
    ? (Array.isArray(statusFilter) ? statusFilter : [statusFilter])
    : ['pending', 'approved', 'denied', 'executing', 'repairing', 'executed', 'failed', 'expired'];
  const buckets = [...new Set((statuses as ProposalStatus[]).map(statusToBucket))];
  const results: Proposal[] = [];
  const seen = new Set<string>();
  for (const bucket of buckets) {
    const dir = path.join(root, bucket);
    if (!fs.existsSync(dir)) continue;
    for (const file of fs.readdirSync(dir)) {
      if (!file.endsWith('.json')) continue;
      try {
        const p = readProposalFileCached(path.join(dir, file));
        if (!p) continue;
        if (!seen.has(p.id)) { seen.add(p.id); results.push(p); }
      } catch { /* skip */ }
    }
  }
  return results.sort((a, b) => b.createdAt - a.createdAt);
}

// Needs-You polls listProposals('pending') every few seconds; re-reading and
// re-parsing every proposal file each time showed up as ~1s main-thread stalls.
// A stat is far cheaper than read+parse, so reuse the parsed record until the
// file's mtime/size changes. Callers get a fresh clone so they can mutate it.
const proposalFileCache = new Map<string, { mtimeMs: number; size: number; proposal: Proposal }>();
function readProposalFileCached(filePath: string): Proposal | null {
  const st = fs.statSync(filePath);
  const hit = proposalFileCache.get(filePath);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return structuredClone(hit.proposal);
  const proposal = normalizeProposal(JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Proposal);
  if (proposalFileCache.size > 2_000) proposalFileCache.clear();
  proposalFileCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, proposal });
  return structuredClone(proposal);
}

export function updatePendingProposal(
  id: string,
  updates: ProposalUpdateInput,
  options?: { editedBy?: string; note?: string },
): UpdatePendingProposalResult {
  const proposal = loadProposal(id);
  if (!proposal) return { ok: false, error: 'not_found' };
  if (proposal.status !== 'pending') return { ok: false, error: 'not_pending', proposal };

  const before = buildProposalContentSnapshot(proposal);
  const next: Proposal = { ...proposal };

  if (updates.contentReview !== undefined) next.contentReview = normalizeContentReview(updates.contentReview);
  if (updates.type !== undefined) next.type = updates.type;
  if (updates.executionMode !== undefined || (updates as any).execution_mode !== undefined) {
    next.executionMode = normalizeProposalExecutionMode(updates.executionMode || (updates as any).execution_mode);
  }
  if (updates.priority !== undefined) next.priority = updates.priority;
  if (updates.title !== undefined) next.title = updates.title;
  if (updates.summary !== undefined) next.summary = updates.summary;
  if (updates.details !== undefined) next.details = updates.details;
  if (updates.affectedFiles !== undefined) next.affectedFiles = cloneAffectedFiles(updates.affectedFiles);
  if (updates.executionSteps !== undefined) next.executionSteps = cloneExecutionSteps(updates.executionSteps);
  if (updates.diffPreview !== undefined) next.diffPreview = updates.diffPreview || undefined;
  if (updates.estimatedImpact !== undefined) next.estimatedImpact = updates.estimatedImpact || undefined;
  if (updates.requiresBuild !== undefined) next.requiresBuild = updates.requiresBuild === true;
  if (updates.requiresSrcEdit !== undefined) next.requiresSrcEdit = updates.requiresSrcEdit === true ? true : undefined;
  if (updates.executorAgentId !== undefined) next.executorAgentId = updates.executorAgentId || undefined;
  if (updates.executorPrompt !== undefined) next.executorPrompt = updates.executorPrompt || undefined;
  if (updates.teamExecution !== undefined) next.teamExecution = normalizeProposalTeamExecution(updates.teamExecution);

  const missing = validateSrcProposalReadiness(next);
  if (missing.length > 0) {
    return { ok: false, error: 'validation_failed', missingSections: missing, proposal };
  }

  const after = buildProposalContentSnapshot(next);
  const changed = JSON.stringify(before) !== JSON.stringify(after);

  if (!changed) {
    return { ok: true, proposal, changed: false };
  }

  next.version = Math.max(1, Math.floor(Number(next.version) || 1)) + 1;
  next.revisionHistory = [
    ...(Array.isArray(next.revisionHistory) ? next.revisionHistory : []),
    {
      version: next.version,
      editedAt: Date.now(),
      editedBy: options?.editedBy,
      note: options?.note,
      snapshot: after,
    },
  ];

  saveProposal(next);
  return { ok: true, proposal: next, changed: true };
}

// ─── Lifecycle transitions ─────────────────────────────────────────────────────
// Explicit proposal state machine (same pattern as CONNECTION_STATE_TRANSITIONS in
// src/connections/schema.ts). Every store setter checks this table; an illegal move
// is refused: nothing is saved and the proposal is returned unchanged.
export const PROPOSAL_STATUS_TRANSITIONS: Readonly<Record<ProposalStatus, readonly ProposalStatus[]>> = {
  pending: ['approved', 'denied', 'expired'],
  // denied = revoke before an executor starts (denyProposal checks executorTaskId).
  approved: ['executing', 'executed', 'failed', 'denied'],
  executing: ['repairing', 'executed', 'failed'],
  repairing: ['executing', 'executed', 'failed'],
  // Terminal states only move to the archive bucket (archiveOldProposals).
  executed: ['expired'],
  failed: ['expired'],
  denied: ['expired'],
  expired: [],
};

export function canTransitionProposal(from: ProposalStatus, to: ProposalStatus): boolean {
  return from === to || (PROPOSAL_STATUS_TRANSITIONS[from] || []).includes(to);
}

/** True when the move is illegal; logs it so a refused path is visible in gateway logs. */
function refuseProposalTransition(p: Proposal, to: ProposalStatus): boolean {
  if (canTransitionProposal(p.status, to)) return false;
  console.warn(`[ProposalStore] Refused proposal transition ${p.status} -> ${to} for ${p.id}`);
  return true;
}

export function approveProposal(id: string, notes?: string): Proposal | null {
  const p = loadProposal(id);
  if (!p) return null;

  // Approval is a one-way decision. Replaying the same request must not reset
  // timestamps/snapshots or create another execution handoff.
  if (p.status !== 'pending') {
    return ['approved', 'executing', 'repairing', 'executed'].includes(p.status) ? p : null;
  }

  const approvedAt = Date.now();
  p.status = 'approved';
  p.decidedAt = approvedAt;
  p.approvalSnapshot = {
    approvedAt,
    approvedVersion: Math.max(1, Math.floor(Number(p.version) || 1)),
    snapshot: buildProposalContentSnapshot(p),
  };
  if (notes) p.notes = notes;
  saveProposal(p);
  return p;
}

export function denyProposal(id: string, notes?: string): Proposal | null {
  const p = loadProposal(id);
  if (!p) return null;
  if (p.status === 'denied') return p;
  // Revoking an approval is only possible before its executor has started.
  if (p.status === 'approved' && p.executorTaskId) {
    console.warn(`[ProposalStore] Refused proposal transition approved -> denied for ${p.id}: executor task ${p.executorTaskId} already started`);
    return p;
  }
  if (refuseProposalTransition(p, 'denied')) return p;
  p.status = 'denied';
  p.decidedAt = Date.now();
  if (notes) p.notes = notes;
  saveProposal(p);
  return p;
}

export function markProposalExecuting(id: string, taskId: string): Proposal | null {
  const p = loadProposal(id);
  if (!p) return null;
  if (refuseProposalTransition(p, 'executing')) return p;
  p.status = 'executing';
  p.executorTaskId = taskId;
  saveProposal(p);
  appendProposalStatusAudit(p, `Proposal executor started task ${taskId}`, { taskId });
  return p;
}

export function markProposalRepairing(id: string, reason: string, taskId?: string): Proposal | null {
  const p = loadProposal(id);
  if (!p) return null;
  if (refuseProposalTransition(p, 'repairing')) return p;
  p.status = 'repairing';
  if (taskId) p.executorTaskId = taskId;
  p.executionResult = reason.slice(0, 1000);
  saveProposal(p);
  appendProposalStatusAudit(p, `Proposal moved to repair: ${p.executionResult}`, { taskId, reason: p.executionResult });
  return p;
}

export function markProposalExecuted(id: string, result: string): Proposal | null {
  const p = loadProposal(id);
  if (!p) return null;
  if (p.status === 'executed' || p.status === 'failed') return p;
  if (refuseProposalTransition(p, 'executed')) return p;
  p.status = 'executed';
  p.executedAt = Date.now();
  p.executionResult = boundedProposalResult(result, 'Proposal execution completed.');
  saveProposal(p);
  appendProposalStatusAudit(p, `Proposal executed: ${p.executionResult}`, { result: p.executionResult });
  try {
    _broadcast?.({
      type: 'proposal_executed',
      proposalId: p.id,
      title: p.title,
      executionResult: p.executionResult,
    });
  } catch { /* broadcast is best-effort */ }
  return p;
}

export function markProposalFailed(id: string, reason: string): Proposal | null {
  const p = loadProposal(id);
  if (!p) return null;
  if (p.status === 'executed' || p.status === 'failed') return p;
  if (refuseProposalTransition(p, 'failed')) return p;
  p.status = 'failed';
  p.executionResult = compactProposalError(reason, 'Proposal executor failed.');
  saveProposal(p);
  appendProposalStatusAudit(p, `Proposal failed: ${p.executionResult}`, { reason: p.executionResult });
  try {
    _broadcast?.({
      type: 'proposal_failed',
      proposalId: p.id,
      title: p.title,
      executionResult: p.executionResult,
    });
  } catch { /* broadcast is best-effort */ }
  return p;
}

/** The owner restarted a failed proposal's own task, so the proposal is running again. */
export function reopenFailedProposal(id: string | undefined, taskId: string): void {
  const p = id ? loadProposal(id) : null;
  if (!p || p.status !== 'failed' || p.executorTaskId !== taskId) return;
  p.status = 'executing';
  p.executionResult = undefined;
  saveProposal(p);
  appendProposalStatusAudit(p, `Proposal reopened with task ${taskId}`, { taskId });
}

/**
 * Close proposals whose work already ended. The runner normally does this, but a crash,
 * a deleted task or a handoff that never started left them "in progress" forever.
 * `startsTask` tells an abandoned handoff from an approval that never runs anything.
 */
export function reconcileFinishedProposals(startsTask: (proposal: Proposal) => boolean, now = Date.now()): number {
  const { loadTask, isTaskDeleted } = require('../tasks/task-store.js') as typeof import('../tasks/task-store.js');
  let closed = 0;
  for (const p of listProposals(['approved', 'executing', 'repairing'])) {
    // Leave fresh handoffs alone; the runner may be about to write the same change.
    if (now - p.updatedAt < 60 * 60 * 1000) continue;
    let after: Proposal | null = p;
    if (p.executorTaskId) {
      const task = loadTask(p.executorTaskId);
      if (!task) {
        // An unreadable record may belong to a running task; the next sweep looks again.
        if (isTaskDeleted(p.executorTaskId)) after = markProposalFailed(p.id, 'Closed automatically: its task no longer exists.');
      }
      else if (task.status === 'complete') after = markProposalExecuted(p.id, task.finalSummary || 'Task complete.');
      else if (task.status === 'failed') after = markProposalFailed(p.id, task.finalSummary || 'Task failed.');
    } else if (startsTask(p) && now - (p.decidedAt || p.updatedAt) > AUTOMATED_PROPOSAL_MAX_AGE_DAYS * 86_400_000) {
      after = markProposalFailed(p.id, 'Closed automatically: approved, but no task ever started.');
    }
    if (after && after.status !== p.status) closed++;
  }
  return closed;
}

// ─── Automated-source gate (learning loop) ─────────────────────────────────────
// Brain/background sources filed 115 of 119 pending proposals and almost none
// were ever acted on. Automated sources now get: a daily cap, title dedupe
// against pending, and a 14-day expiry of their own stale pending items.
export const AUTOMATED_PROPOSAL_DAILY_CAP = 3;
export const AUTOMATED_PROPOSAL_MAX_AGE_DAYS = 14;

export function isAutomatedProposalSource(p: { sourceSessionId?: string; sourceAgentId?: string }): boolean {
  const s = String(p.sourceSessionId || '').toLowerCase();
  const a = String(p.sourceAgentId || '').toLowerCase();
  return s.startsWith('brain_') || a.startsWith('brain') || a === 'thoughts' || a === 'dreams';
}

function normalizeTitle(t: string): string {
  return String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/** Move automated pending proposals older than maxAgeDays to expired (archive bucket; reversible). */
export function expireStaleAutomatedProposals(maxAgeDays = AUTOMATED_PROPOSAL_MAX_AGE_DAYS, now = Date.now()): number {
  const cutoff = now - maxAgeDays * 86_400_000;
  const stale = listProposals('pending').filter((p) => isAutomatedProposalSource(p) && p.createdAt < cutoff);
  for (const p of stale) { p.status = 'expired'; saveProposal(p); }
  return stale.length;
}

function enforceAutomatedProposalGate(partial: { title?: string; sourceSessionId?: string; sourceAgentId?: string }): void {
  if (!isAutomatedProposalSource(partial)) return;
  try { expireStaleAutomatedProposals(); } catch { /* best-effort */ }
  const pending = listProposals('pending').filter((p) => isAutomatedProposalSource(p));
  const title = normalizeTitle(String(partial.title || ''));
  if (title && pending.some((p) => normalizeTitle(p.title) === title)) {
    throw new Error(`[ProposalStore] An automated proposal with this title is already pending: "${partial.title}". Update it instead of filing a duplicate.`);
  }
  const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
  const today = listProposals().filter((p) => isAutomatedProposalSource(p) && p.createdAt >= dayStart.getTime()).length;
  if (today >= AUTOMATED_PROPOSAL_DAILY_CAP) {
    throw new Error(`[ProposalStore] Daily cap reached: automated sources may file at most ${AUTOMATED_PROPOSAL_DAILY_CAP} proposals per day. Keep only the highest-value, execution-ready change.`);
  }
}

export function archiveOldProposals(maxAgeDays = 7): number {
  const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
  const terminal: ProposalStatus[] = ['executed', 'failed', 'expired', 'denied'];
  const old = listProposals(terminal).filter(p => p.updatedAt < cutoff);
  for (const p of old) { p.status = 'expired'; saveProposal(p); }
  return old.length;
}

/** Import a JSON file dropped by an agent into proposals/pending/ */
export function importProposalFromFile(filePath: string): Proposal | null {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    if (!raw.title || !raw.summary) return null;
    const proposal = createProposal({
      type: raw.type || 'general',
      executionMode: normalizeProposalExecutionMode(raw.executionMode || raw.execution_mode),
      priority: raw.priority || 'medium',
      title: String(raw.title).slice(0, 120),
      summary: String(raw.summary).slice(0, 500),
      details: String(raw.details || ''),
      sourceAgentId: String(raw.sourceAgentId || 'unknown'),
      sourcePipeline: raw.sourcePipeline,
      affectedFiles: Array.isArray(raw.affectedFiles) ? raw.affectedFiles : [],
      executionSteps: Array.isArray(raw.executionSteps) ? raw.executionSteps : undefined,
      diffPreview: raw.diffPreview,
      estimatedImpact: raw.estimatedImpact,
      requiresBuild: raw.requiresBuild === true,
      requiresSrcEdit: raw.requiresSrcEdit === true,
      executorAgentId: raw.executorAgentId,
      executorPrompt: raw.executorPrompt,
      teamExecution: normalizeProposalTeamExecution(raw.teamExecution),
    });
    try { fs.unlinkSync(filePath); } catch { /* ok */ }
    return proposal;
  } catch {
    return null;
  }
}

/** Scan proposals/pending/ for raw JSON files dropped by agents and import them */
export function scanAndImportAgentProposals(): number {
  const ws = getConfig().getWorkspacePath();
  const watchDir = path.join(ws, 'proposals', 'pending');
  if (!fs.existsSync(watchDir)) return 0;
  let imported = 0;
  for (const file of fs.readdirSync(watchDir)) {
    if (!file.endsWith('.json') || file.startsWith('prop_')) continue;
    const p = importProposalFromFile(path.join(watchDir, file));
    if (p) imported++;
  }
  return imported;
}

/** Execution steps the executor can actually run: objects with a non-empty title or description. */
export function countExecutableProposalSteps(steps: unknown): number {
  if (!Array.isArray(steps)) return 0;
  return steps.filter((step: any) => !!step && typeof step === 'object'
    && String(step.title || step.description || '').trim().length > 0).length;
}

/**
 * Action/code_change proposals exist to run something after approval. Without at least two
 * executable steps the approval is recorded but no executor task can start
 * (dispatchApprovedProposal requires two). Returns an error message, or null when fine.
 */
export function actionProposalPlanError(input: { executionMode?: unknown; executionSteps?: unknown; repair?: boolean }): string | null {
  const lane = String(input.executionMode || '').trim().toLowerCase();
  if (input.repair || (lane !== 'action' && lane !== 'code_change')) return null;
  if (countExecutableProposalSteps(input.executionSteps) >= 2) return null;
  return `${lane} proposals must include at least two execution_steps as objects, e.g. execution_steps: [{"title":"Re-check current state"},{"title":"Do the approved action"},{"title":"Verify and report"}]. Without them, approval cannot start an executor task.`;
}
