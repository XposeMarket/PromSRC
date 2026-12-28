import { appendAuditEntry } from './audit-log';
import {
  addCommandPermissionGrant,
  type CommandPermissionScope,
} from './command-permissions';
import {
  createDevSourceEditApprovalScope,
  grantDevSourceEditApproval,
} from './dev-source-approvals';
import { addPersistentAllowedPaths, addSessionAllowedPaths } from './path-permissions';
import { getApprovalQueue, registerApprovalResolutionListener, type ApprovalRecord } from './verification-flow';
import { markCoordinatedDevApplyBatch } from './dev-edit-coordinator';
import { getDevSourceEditContinuation, upsertDevSourceEditContinuation } from './dev-source-approvals';
import { processSingleton } from './runtime/process-singleton';
import { appendJournal, loadTask, updateResumeContext, updateTaskStatus } from './tasks/task-store';

export interface ResolveApprovalDecisionInput {
  approvalId: string;
  decision: 'approved' | 'rejected';
  resolvedBy?: string;
  grantScope?: CommandPermissionScope | '';
  /** The request carried owner proof (owner phone, or the desktop's native approval window). */
  ownerVerified?: boolean;
}

export interface ResolveApprovalDecisionResult {
  success: boolean;
  statusCode: number;
  error?: string;
  code?: string;
  decision?: 'approved' | 'rejected';
  approval?: ApprovalRecord;
  permissionGrant?: any;
  resumePrompt?: string;
  requiresChatResume?: boolean;
}

const ownerVerifiedApprovals = processSingleton('owner-verified-approvals', () => new Set<string>());
/** True once, for an approval that was granted with owner proof. Other ways of resolving a card never count. */
export function takeOwnerVerification(approvalId: string): boolean {
  return ownerVerifiedApprovals.delete(approvalId);
}

function isOneShotApproval(approval: ApprovalRecord): boolean {
  return approval.approvalKind === 'elevated_command'
    || approval.approvalKind === 'remote_computer'
    || approval.approvalKind === 'dev_source_edit'
    || approval.approvalKind === 'dev_apply_live'
    || approval.toolName === 'request_dev_source_edit'
    || approval.approvalKind === 'final_action'
    || approval.toolName === 'request_final_action_approval';
}

function requestedPathAccessPaths(approval: ApprovalRecord): string[] {
  const requestedPath = approval.pathAccess?.requestedPath;
  const requestedPaths = Array.isArray(approval.pathAccess?.requestedPaths)
    ? approval.pathAccess.requestedPaths
    : [];
  return Array.from(new Set(
    [requestedPath, ...requestedPaths]
      .map((value) => String(value || '').trim())
      .filter(Boolean),
  ));
}

export function resolveApprovalDecision(input: ResolveApprovalDecisionInput): ResolveApprovalDecisionResult {
  const approvalId = String(input.approvalId || '').trim();
  const decision = input.decision;
  const resolvedBy = String(input.resolvedBy || 'user').trim() || 'user';
  const grantScope = input.grantScope === 'session' || input.grantScope === 'always' ? input.grantScope : '';

  if (!approvalId) {
    return { success: false, statusCode: 400, error: 'Approval id is required' };
  }
  if (decision !== 'approved' && decision !== 'rejected') {
    return { success: false, statusCode: 400, error: 'decision must be one of: approved, rejected' };
  }
  if (input.grantScope && !grantScope) {
    return { success: false, statusCode: 400, error: 'grantScope must be one of: session, always' };
  }

  const queue = getApprovalQueue();
  const approval = queue.get(approvalId);
  if (!approval) {
    return { success: false, statusCode: 404, error: 'Approval not found' };
  }
  if (approval.status !== 'pending') {
    return { success: false, statusCode: 409, error: `Approval already ${approval.status}` };
  }
  if (decision === 'approved' && grantScope && isOneShotApproval(approval)) {
    return {
      success: false,
      statusCode: 400,
      error: 'One-shot approvals cannot be saved as session or always permissions.',
    };
  }

  if (decision === 'approved' && approval.approvalKind === 'remote_computer' && input.ownerVerified !== true) {
    return {
      success: false,
      statusCode: 403,
      code: 'OWNER_APPROVAL_REQUIRED',
      error: 'Approve this in the Prometheus desktop app, or on a phone allowed to give owner approvals (Settings > Connections on the desktop).',
    };
  }

  const pathAccessPaths = decision === 'approved' ? requestedPathAccessPaths(approval) : [];
  if (pathAccessPaths.length) {
    try {
      if (grantScope === 'always') {
        addPersistentAllowedPaths(pathAccessPaths);
      } else if (grantScope === 'session' || approval.approvalKind === 'path_access') {
        // Legacy path_access approvals must add a session allowance even when
        // the caller only sends the basic approve action, because the waiting
        // tool retries immediately after the approval resolves.
        addSessionAllowedPaths(approval.sessionId, pathAccessPaths);
      }
    } catch (err: any) {
      console.warn('[approvals] Could not add allowed path:', err?.message || err);
      if (grantScope === 'always') {
        return {
          success: false,
          statusCode: 500,
          error: `Approval was not resolved because the allowed path could not be saved: ${err?.message || err}`,
        };
      }
    }
  }

  const hadLiveWaiter = typeof (queue as any).hasResolveCallback === 'function'
    ? (queue as any).hasResolveCallback(approvalId)
    : false;
  const ownerApproved = decision === 'approved' && approval.approvalKind === 'remote_computer' && hadLiveWaiter;
  if (ownerApproved) ownerVerifiedApprovals.add(approvalId);
  const resolved = queue.resolve(approvalId, decision === 'approved', resolvedBy);
  if (ownerApproved) ownerVerifiedApprovals.delete(approvalId);
  if (!resolved) {
    return { success: false, statusCode: 409, error: 'Approval could not be resolved' };
  }

  let permissionGrant: any = null;
  let resumePrompt = approval.contentReviewFeedback && decision === 'rejected'
    ? `Content changes requested. No action authorized. Feedback: ${approval.contentReviewFeedback}\nPrepare a new request for review; do not execute the rejected action.`
    : '';

  if (
    decision === 'approved'
    && !hadLiveWaiter
    && approval.commandPermissionCandidate
    && !isOneShotApproval(approval)
  ) {
    try {
      permissionGrant = addCommandPermissionGrant(
        approval.commandPermissionCandidate,
        'session',
        `${resolvedBy}:restart_recovery`,
      );
      const command = String(approval.toolArgs?.command || '').trim();
      resumePrompt = [
        `The pending command approval "${approval.id}" was approved after a gateway restart.`,
        command ? `Approved command: ${command}` : `Approved tool: ${approval.toolName}`,
        'Continue the interrupted work from the gateway checkpoint and process log already saved in this chat.',
        'Do not recreate the approval. Re-run only the approved command/action if it is still needed, then continue the original plan.',
      ].join('\n');
    } catch (err: any) {
      resumePrompt = `The command approval "${approval.id}" was approved after restart, but Prometheus could not restore the command permission automatically: ${String(err?.message || err)}. Continue from the checkpoint and request a fresh approval only if needed.`;
    }
  }

  if (decision === 'approved' && !hadLiveWaiter && approval.approvalKind === 'remote_computer') {
    resumePrompt = `The approval "${approval.id}" for another computer was answered after a gateway restart, so nothing was run. If it is still needed, ask again with computer_ops.`;
  }

  if (decision === 'approved' && !hadLiveWaiter && approval.approvalKind === 'elevated_command') {
    resumePrompt = [
      `The one-shot elevated command approval "${approval.id}" was approved after a gateway restart.`,
      'For safety, elevated approvals are never restored, saved, or replayed after a restart.',
      'If the administrator command is still needed, request a fresh elevated command approval so the user can review the exact command again.',
    ].join('\n');
  }

  if (decision === 'approved' && !hadLiveWaiter && (
    approval.approvalKind === 'dev_source_edit'
    || approval.toolName === 'request_dev_source_edit'
  )) {
    try {
      const dev: any = approval.devSourceEdit || {};
      const scope = createDevSourceEditApprovalScope({
        sessionId: approval.sessionId,
        files: dev.allowedFiles || approval.toolArgs?.files || [],
        allowedDirs: dev.allowedDirs || approval.toolArgs?.allowed_dirs || approval.toolArgs?.allowedDirs,
        verificationCommand: dev.verificationCommand || approval.toolArgs?.verification_command,
        verificationProfile: dev.verificationProfile || approval.toolArgs?.verification_profile,
        verificationProfiles: dev.verificationProfiles || approval.toolArgs?.verification_profiles,
        reason: dev.reason || approval.reason,
        plan: dev.plan || approval.toolArgs?.plan,
        approvalId: approval.id,
        devEditId: dev.devEditId || approval.toolArgs?.dev_edit_id,
      });
      grantDevSourceEditApproval(approval.sessionId, scope, resolvedBy);
      resumePrompt = [
        `The pending dev source edit approval "${approval.id}" was approved after a gateway restart.`,
        `Dev edit id: ${scope.devEditId}.`,
        `Approved files: ${scope.allowedFiles.join(', ')}.`,
        `Approved workspace self-doc dirs: ${scope.allowedDirs.join(', ')}.`,
        'Continue the interrupted dev-edit plan from the gateway checkpoint and process log already saved in this chat.',
        `Do not recreate the approval. Proceed as if await_dev_source_edit_approval(approval_id:"${approval.id}") just returned approved.`,
        'Reread changed areas if needed, apply the scoped edits, run approved verification, then finalize with prom_apply_dev_changes and the completion note.',
      ].join('\n');
    } catch (err: any) {
      resumePrompt = `The dev source edit approval "${approval.id}" was approved after restart, but Prometheus could not restore the edit grant automatically: ${String(err?.message || err)}. Inspect the approval and request a repaired dev source edit if needed.`;
    }
  }

  if (decision === 'approved' && grantScope && approval.commandPermissionCandidate) {
    try {
      permissionGrant = addCommandPermissionGrant(approval.commandPermissionCandidate, grantScope, resolvedBy);
      appendAuditEntry({
        sessionId: approval.sessionId,
        agentId: approval.agentId,
        actionType: 'approval_resolved',
        toolName: approval.toolName,
        toolArgs: approval.toolArgs,
        policyTier: approval.policyTier,
        approvalStatus: 'auto_allowed' as any,
        resultSummary: `Created ${grantScope} scoped tool permission ${permissionGrant.id}`,
      });
    } catch (err: any) {
      return {
        success: false,
        statusCode: 500,
        error: `Approval resolved, but command permission could not be saved: ${err?.message || err}`,
      };
    }
  }

  if (approval.taskId && !hadLiveWaiter) {
    const task = loadTask(approval.taskId);
    if (task && !['complete', 'failed'].includes(String(task.status || ''))) {
      const taskResumePrompt = resumePrompt || (decision === 'approved'
        ? `Task approval "${approval.id}" was approved. Continue the interrupted task from its saved checkpoint without recreating the approval.`
        : `Task approval "${approval.id}" was rejected. Continue the interrupted task from its saved checkpoint, do not perform the rejected action, and choose a safe alternative or explain the blocker.`);
      const messages = Array.isArray(task.resumeContext?.messages) ? task.resumeContext.messages : [];
      updateResumeContext(task.id, {
        messages: [
          ...messages,
          { role: 'user', content: `[TASK APPROVAL RESOLVED]\n${taskResumePrompt}`, timestamp: Date.now() },
        ].slice(-80),
      });
      updateTaskStatus(task.id, 'queued', { pauseReason: undefined });
      appendJournal(task.id, {
        type: decision === 'approved' ? 'resume' : 'status_push',
        content: `Detached task approval ${approval.id} ${decision}; queued the same task from its checkpoint.`,
      });
      import('./tasks/task-router').then(({ launchBackgroundTaskRunner }) => {
        launchBackgroundTaskRunner(task.id);
      }).catch((err: any) => {
        console.warn('[approvals] Could not relaunch task after detached approval:', err?.message || err);
      });
    }
  }

  import('../security/log-scrubber').then(({ log }) => {
    log.security('[approvals]', decision.toUpperCase(), 'approval-id:', approvalId, 'action:', approval.action);
  }).catch(() => {});

  try {
    const { broadcastWS } = require('./comms/broadcaster');
    broadcastWS({
      type: decision === 'approved' ? 'approval_approved' : 'approval_denied',
      sessionId: approval.sessionId,
      taskId: approval.taskId,
      approvalId: approval.id,
      approval: resolved,
      resumePrompt: resumePrompt || undefined,
      requiresChatResume: !!resumePrompt,
    });
  } catch {}

  return {
    success: true,
    statusCode: 200,
    decision,
    approval: resolved,
    permissionGrant,
    resumePrompt,
    requiresChatResume: !!resumePrompt,
  };
}

// The queue also invokes this on a durable 30-minute timeout, so a gateway
// restart cannot turn a missing answer into an implicit live apply.
registerApprovalResolutionListener((approval, approved) => {
  if (approval.approvalKind !== 'dev_apply_live' || approved) return;
  const batchId = String(approval.devApplyLive?.batchId || '').trim();
  if (!batchId) return;
  markCoordinatedDevApplyBatch(batchId, 'not_live');
  for (const id of approval.devApplyLive?.memberIds || []) {
    const continuation = getDevSourceEditContinuation(id);
    if (continuation && !['complete', 'abandoned'].includes(continuation.status)) {
      upsertDevSourceEditContinuation({ ...continuation, status: 'verified_not_live', updatedAt: Date.now() });
    }
  }
});
