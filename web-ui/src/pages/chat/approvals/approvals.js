// Approval cards: render, update and resolve.
import { renderContentReview } from '../../../components/ContentReview.js';
import { api } from '../../../api.js';
import { remoteComputerCard, sendApproval } from '../../../features/approvals/owner-approval.js';
import { escHtml, showToast } from '../../../utils.js';
import { wsEventBus } from '../../../ws.js';
import { loadProcessRunCards } from '../../../features/chat/optional/chat-detail-runtime.js';
import { normalizeQuestionRecord } from '../../../features/chat/questions/question-model.js';
import { encodeInlineJsString } from '../shared.js';
import { addProcessEntry, desktopChatRuntime, desktopQuestionController } from '../runtime.js';
import { renderInlinePrometheusQuestion } from './questions.js';
import { syncActiveChat } from '../session/session-switch.js';
import { getChatSessionById, persistSession, setAgentSessionId } from '../session/session-store.js';
import { newChatClientRequestId } from '../stream/active-runs.js';
import { applyStreamStateToWindow, getSessionStreamState, isSessionThinking } from '../stream/stream-state.js';
import { renderChatMessages } from '../messages/timeline.js';
import { sendChat } from '../composer/send.js';
import { closeRealtimeDictationConnection } from '../voice/realtime-dictation.js';
import { saveDesktopVoiceSettings } from '../voice/room.js';
import { closeRealtimeVoiceConnection } from '../voice/realtime-control.js';
import { stopVoiceAgentRealtimeSession } from '../voice/agent-session.js';

const SESSION_APPROVAL_RISK_COLORS = {
  low: { bg: '#eefbf3', border: '#a7e3be', badge: '#dbf4e5', text: '#1f7a47', strongText: '#14532d' },
  medium: { bg: '#eff5ff', border: '#bfd3f4', badge: '#dce9ff', text: '#335d99', strongText: '#1e3a5f' },
  high: { bg: '#fff4ec', border: '#fdc9a8', badge: '#ffe3d0', text: '#b35d14', strongText: '#7c2d12' },
};

function getApprovalRiskLevel(score) {
  if (score >= 7) return 'high';
  if (score >= 4) return 'medium';
  return 'low';
}

function getApprovalToolLabel(toolName = '') {
  const tool = String(toolName || '').trim();
  if (!tool) return 'action';
  if (tool === 'desktop_click') return 'desktop click';
  if (tool === 'desktop_press_key') return 'desktop keypress';
  if (tool === 'browser_click') return 'browser click';
  if (tool === 'browser_press_key' || tool === 'browser_key') return 'browser keypress';
  if (tool === 'run_command') return 'command';
  return tool.replace(/_/g, ' ');
}

function summarizeApprovalForHumans(record = {}, fallback = {}) {
  const toolName = String(record.toolName || fallback.toolName || '').trim();
  const approvalKind = String(record.approvalKind || fallback.approvalKind || '').trim();
  const status = String(record.status || fallback.status || 'pending').trim().toLowerCase();
  const args = record.toolArgs && typeof record.toolArgs === 'object' ? record.toolArgs : {};
  const finalAction = record.finalAction || fallback.finalAction || null;
  const devSourceEdit = record.devSourceEdit || fallback.devSourceEdit || null;
  const isFinalAction = approvalKind === 'final_action' || toolName === 'request_final_action_approval';
  const isDevSource = approvalKind === 'dev_source_edit' || toolName === 'request_dev_source_edit';

  const remote = remoteComputerCard(record) || remoteComputerCard(fallback);
  if (remote) return { title: remote.title, summary: remote.summary, detail: '' };

  if (approvalKind === 'elevated_command') {
    const command = String(args.command || record.command || '').trim();
    return {
      title: 'Administrator command',
      summary: 'Run this exact command with Windows administrator privileges after your one-shot approval.',
      detail: command,
    };
  }

  if (isFinalAction) {
    const target = String(finalAction?.targetLabel || args.target_label || 'final action').trim();
    const summary = String(finalAction?.summary || record.reason || fallback.summary || '').trim();
    return {
      title: status === 'pending' ? `Ready to ${String(finalAction?.actionKind || args.action_kind || 'continue')}` : 'Final action',
      summary: summary || `Approve ${target}.`,
      detail: target,
    };
  }

  if (isDevSource) {
    const files = Array.isArray(devSourceEdit?.allowedFiles) ? devSourceEdit.allowedFiles : [];
    return {
      title: 'Dev source edit',
      summary: String(record.reason || fallback.summary || 'Approve a scoped source edit.').trim(),
      detail: files.length ? `${files.length} file${files.length === 1 ? '' : 's'} requested` : '',
    };
  }

  if (toolName === 'run_command') {
    const command = String(args.command || record.command || '').trim();
    const boundary = record.commandBoundary || fallback.commandBoundary || null;
    const boundaryScope = String(boundary?.scope || '').trim();
    return {
      title: boundaryScope && boundaryScope !== 'workspace' ? 'Outside-workspace command' : 'Command approval',
      summary: boundaryScope && boundaryScope !== 'workspace'
        ? `Run a command that may change ${boundaryScope.replace(/_/g, ' ')} state.`
        : (command ? `Run command${args.cwd ? ` in ${args.cwd}` : ''}` : 'Run a command.'),
      detail: command,
    };
  }

  if (toolName.startsWith('desktop_')) {
    const windowLabel = String(args.window_name || args.app || '').trim();
    const target = args.element != null
      ? `element ${args.element}`
      : Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.y))
        ? `point ${Number(args.x)}, ${Number(args.y)}`
        : '';
    return {
      title: status === 'pending' ? 'Desktop action' : 'Desktop action',
      summary: `${status === 'pending' ? 'Approve' : 'Review'} ${getApprovalToolLabel(toolName)}${windowLabel ? ` in ${windowLabel}` : ''}.`,
      detail: target,
    };
  }

  if (toolName.startsWith('browser_')) {
    const target = args.element || args.selector || (args.ref != null ? `ref ${args.ref}` : '');
    return {
      title: status === 'pending' ? 'Browser action' : 'Browser action',
      summary: `${status === 'pending' ? 'Approve' : 'Review'} ${getApprovalToolLabel(toolName)}.`,
      detail: String(target || '').trim(),
    };
  }

  return {
    title: toolName ? approvalFriendlyTitle(toolName) : 'Approval required',
    summary: humanizeApprovalReason(record.reason || fallback.reason || record.summary || fallback.summary || record.action || ''),
    detail: '',
  };
}

const APPROVAL_FRIENDLY_TITLES = {
  write_note: 'Save a note',
  memory_write: 'Save to memory',
  write_file: 'Write a file',
  create_file: 'Create a file',
  append_file: 'Add to a file',
  find_replace: 'Edit a file',
  replace_lines: 'Edit a file',
  delete_file: 'Delete a file',
  timer: 'Set a timer',
  delivery_send: 'Send a message',
  background_spawn: 'Start a background agent',
  spawn_subagent: 'Start a subagent',
  generate_image: 'Generate an image',
  clone_repo: 'Download a repository',
  git_commit: 'Commit changes',
  git_push: 'Push to GitHub',
  update_heartbeat: 'Change heartbeat settings',
  set_current_model: 'Switch the chat model',
};

function approvalFriendlyTitle(toolName = '') {
  const tool = String(toolName || '').trim();
  if (APPROVAL_FRIENDLY_TITLES[tool]) return APPROVAL_FRIENDLY_TITLES[tool];
  const label = getApprovalToolLabel(tool);
  return `Use ${label}`;
}

// Older gateways sent developer policy text ("failing closed to COMMIT").
// Show the approver a plain sentence instead; the raw reason stays in
// Technical details.
function humanizeApprovalReason(reason = '') {
  const text = String(reason || '').trim();
  if (/no explicit capability metadata|failing closed/i.test(text)) {
    return "This tool hasn't declared what it can change, so Prometheus asks before running it.";
  }
  if (/explicit tool capabilities require COMMIT/i.test(text)) {
    return 'This can act outside this chat (send, post, delete or run programs), so it needs your OK.';
  }
  if (/explicit tool capabilities require PROPOSE/i.test(text)) {
    return 'This saves or changes something on this computer, so it needs your OK.';
  }
  return text;
}

/** Everything the owner is agreeing to, the same on every desktop card. */
function renderRemoteComputerDetails(remote) {
  return `<div class="chat-approval-scope"><span>${escHtml(remote.label)}</span></div><pre class="chat-approval-command">${escHtml(remote.detail)}</pre>
    <ul class="chat-approval-plan">${remote.facts.map((fact) => `<li>${escHtml(fact)}</li>`).join('')}</ul>
    ${remote.files.length ? `<details class="chat-approval-technical"><summary>Files sent</summary><pre class="chat-approval-command">${escHtml(remote.files.join('\n'))}</pre></details>` : ''}`;
}

function renderSessionApprovalCard(item) {
  const remote = remoteComputerCard(item);
  const risk = getApprovalRiskLevel(item.riskScore ?? 0);
  const palette = SESSION_APPROVAL_RISK_COLORS[risk] || SESSION_APPROVAL_RISK_COLORS.medium;
  const systems = Array.isArray(item.affectedSystems) ? item.affectedSystems : [];
  const status = String(item.status || 'pending').toLowerCase();
  const isProposal = item.approvalType === 'proposal';
  const isDevSource = item.approvalKind === 'dev_source_edit' || item.toolName === 'request_dev_source_edit';
  const isFinalAction = item.approvalKind === 'final_action' || item.toolName === 'request_final_action_approval';
  const isOneShot = item.oneShot === true || item.approvalKind === 'elevated_command' || isDevSource || isFinalAction;
  const pathAccessPaths = Array.from(new Set([
    item.pathAccess?.requestedPath,
    ...(Array.isArray(item.pathAccess?.requestedPaths) ? item.pathAccess.requestedPaths : []),
  ].map((value) => String(value || '').trim()).filter(Boolean)));
  const approveEndpoint = isProposal ? `/api/proposals/${item.id}/approve` : `/api/approvals/${item.id}/approve`;
  const denyEndpoint = isProposal ? `/api/proposals/${item.id}/deny` : `/api/approvals/${item.id}/deny`;
  return `<div class="approval-card" style="background:${palette.bg};border-color:${palette.border};padding:10px 12px">
    <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:8px;margin-bottom:6px">
      <div style="font-size:12px;font-weight:700;color:${palette.strongText || palette.text};flex:1;line-height:1.3">${escHtml(item.title || 'Action requires review')}</div>
      <div style="display:flex;gap:4px;flex-shrink:0">
        <span style="font-size:9px;font-weight:800;padding:2px 6px;border-radius:999px;background:${palette.badge};color:${palette.text};text-transform:uppercase;letter-spacing:0.05em">${escHtml(status)}</span>
        <span style="font-size:9px;font-weight:800;padding:2px 6px;border-radius:999px;background:${palette.badge};color:${palette.text};text-transform:uppercase;letter-spacing:0.05em">risk ${item.riskScore ?? '?'}</span>
      </div>
    </div>
    ${item.summary ? `<div style="font-size:11px;color:${palette.text};margin-bottom:6px;line-height:1.4;opacity:0.9">${escHtml(remote ? remote.summary : String(item.summary).slice(0, 180))}</div>` : ''}
    ${pathAccessPaths.length ? `<div style="font-size:10px;color:${palette.text};margin:-2px 0 7px;line-height:1.35"><strong>Path access:</strong><br>${pathAccessPaths.slice(0, 8).map((value) => escHtml(value)).join('<br>')}</div>` : ''}
    ${remote ? renderRemoteComputerDetails(remote) : ''}
    ${item.command ? `<pre style="margin:0 0 8px;background:rgba(255,255,255,0.82);border:1px solid ${palette.border};border-radius:8px;padding:8px;font-size:10px;color:${palette.strongText || palette.text};white-space:pre-wrap;word-break:break-word;font-family:'IBM Plex Mono',monospace">${escHtml(String(item.command).slice(0, 300))}</pre>` : ''}
    ${item.scopedTarget ? `<div style="font-size:10px;color:${palette.text};margin:-3px 0 7px;line-height:1.3">Scope: ${escHtml(String(item.scopedTarget).slice(0, 140))}</div>` : ''}
    ${Array.isArray(item.devSourceEdit?.allowedFiles) && item.devSourceEdit.allowedFiles.length ? `<div style="font-size:10px;color:${palette.text};margin:-3px 0 7px;line-height:1.35">Files: ${item.devSourceEdit.allowedFiles.map((file) => escHtml(String(file))).join('<br>')}</div>` : ''}
    ${systems.length ? `<div style="display:flex;flex-wrap:wrap;gap:3px;margin-bottom:7px">${systems.map((s) => `<span style="font-size:9px;background:rgba(255,255,255,0.74);color:${palette.strongText || palette.text};border:1px solid ${palette.border};border-radius:4px;padding:1px 5px;font-family:monospace">${escHtml(s)}</span>`).join('')}</div>` : ''}
    ${isProposal
      ? `<div style="display:flex;gap:6px">
          <button onclick="resolveSessionApproval('${item.id}','approve','${approveEndpoint}')" style="flex:1;border:none;background:#16a34a;color:#fff;border-radius:6px;padding:5px 8px;font-size:11px;font-weight:700;cursor:pointer">Approve</button>
          <button onclick="resolveSessionApproval('${item.id}','deny','${denyEndpoint}')" style="flex:1;border:1px solid ${palette.border};background:transparent;color:${palette.text};border-radius:6px;padding:5px 8px;font-size:11px;font-weight:700;cursor:pointer">Deny</button>
        </div>`
      : isOneShot
        ? `<div style="display:flex;gap:6px">
          <button onclick="resolveSessionApproval('${item.id}','approve','${approveEndpoint}')" style="flex:1;border:none;background:#16a34a;color:#fff;border-radius:6px;padding:5px 8px;font-size:11px;font-weight:700;cursor:pointer">Approve</button>
          <button onclick="resolveSessionApproval('${item.id}','deny','${denyEndpoint}')" style="flex:1;border:1px solid ${palette.border};background:transparent;color:${palette.text};border-radius:6px;padding:5px 8px;font-size:11px;font-weight:700;cursor:pointer">Reject</button>
        </div>`
        : `<div style="display:grid;grid-template-columns:1fr 1fr;gap:6px">
          <button onclick="resolveSessionApproval('${item.id}','approve','${approveEndpoint}')" style="border:none;background:#16a34a;color:#fff;border-radius:6px;padding:5px 8px;font-size:11px;font-weight:700;cursor:pointer">Approve Once</button>
          <button onclick="resolveSessionApproval('${item.id}','approve_session','${approveEndpoint}','session')" style="border:none;background:#0f766e;color:#fff;border-radius:6px;padding:5px 8px;font-size:11px;font-weight:700;cursor:pointer">This Session</button>
          <button onclick="resolveSessionApproval('${item.id}','approve_always','${approveEndpoint}','always')" style="border:none;background:#2563eb;color:#fff;border-radius:6px;padding:5px 8px;font-size:11px;font-weight:700;cursor:pointer">${pathAccessPaths.length ? 'Always allow path' : 'Always Allow'}</button>
          <button onclick="resolveSessionApproval('${item.id}','deny','${denyEndpoint}')" style="border:1px solid ${palette.border};background:transparent;color:${palette.text};border-radius:6px;padding:5px 8px;font-size:11px;font-weight:700;cursor:pointer">Deny</button>
        </div>`}
  </div>`;
}

function normalizeChatApprovalRecord(record = {}, fallback = {}) {
  const id = String(record.id || record.approvalId || fallback.id || fallback.approvalId || '').trim();
  const toolName = String(record.toolName || fallback.toolName || '').trim();
  const approvalKind = String(record.approvalKind || fallback.approvalKind || '').trim();
  const action = String(record.action || fallback.action || fallback.summary || record.summary || '').trim();
  const command = String(record.command || record.toolArgs?.command || fallback.command || '').trim();
  const status = String(record.status || fallback.status || 'pending').trim().toLowerCase();
  const sessionId = String(record.sourceSessionId || record.sessionId || fallback.sourceSessionId || fallback.sessionId || '').trim();
  const isDevSource = approvalKind === 'dev_source_edit' || toolName === 'request_dev_source_edit';
  const isFinalAction = approvalKind === 'final_action' || toolName === 'request_final_action_approval';
  const human = summarizeApprovalForHumans(record, fallback);
  const pathAccess = record.pathAccess || fallback.pathAccess || null;
  return {
    id,
    sessionId,
    toolName,
    approvalKind,
    title: isDevSource ? 'Dev source edit approval' : (isFinalAction ? 'Final action approval' : human.title),
    action,
    command,
    reason: String(record.reason || fallback.reason || record.summary || fallback.summary || '').trim(),
    summary: human.summary || String(record.summary || fallback.summary || action || '').trim(),
    humanDetail: human.detail || '',
    riskScore: Number.isFinite(Number(record.riskScore)) ? Number(record.riskScore) : Number(fallback.riskScore || 0),
    affectedSystems: Array.isArray(record.affectedSystems) ? record.affectedSystems : (Array.isArray(fallback.affectedSystems) ? fallback.affectedSystems : []),
    scopedAction: String(record.scopedAction || fallback.scopedAction || '').trim(),
    scopedTarget: String(record.scopedTarget || fallback.scopedTarget || '').trim(),
    commandBoundary: record.commandBoundary || fallback.commandBoundary || null,
    pathAccess,
    devSourceEdit: record.devSourceEdit || fallback.devSourceEdit || null,
    finalAction: record.finalAction || fallback.finalAction || null,
    remoteComputer: record.remoteComputer || fallback.remoteComputer || null,
    oneShot: record.oneShot === true || fallback.oneShot === true || approvalKind === 'elevated_command' || isDevSource || isFinalAction,
    status: status || 'pending',
    resolvedAt: String(record.resolvedAt || fallback.resolvedAt || '').trim(),
  };
}

// Resolved approvals behave like mobile: a short receipt that fades, then the
// card is gone from the conversation. Pending cards are never hidden.
const DESKTOP_APPROVAL_RESOLVED_LINGER_MS = 4000;
const DESKTOP_APPROVAL_RECEIPT_FADE_MS = 600;
const desktopApprovalResolvedAt = new Map();

function desktopApprovalResolvedTimestamp(approval = {}) {
  const id = String(approval.id || '').trim();
  const local = Number(desktopApprovalResolvedAt.get(id) || 0);
  if (local) return local;
  const server = Date.parse(String(approval.resolvedAt || ''));
  return Number.isFinite(server) ? server : 0;
}

function noteDesktopApprovalResolved(id) {
  const approvalId = String(id || '').trim();
  if (!approvalId || desktopApprovalResolvedAt.has(approvalId)) return;
  desktopApprovalResolvedAt.set(approvalId, Date.now());
  setTimeout(() => {
    // Flag the stored record so the row signature changes and the timeline
    // reconciler actually drops the faded receipt row.
    try {
      for (const sess of (window.chatSessions || [])) {
        for (const msg of (sess?.history || [])) {
          if (String(msg?.approvalRequest?.id || '') === approvalId) msg.approvalRequest.receiptDone = true;
        }
        const pendingLive = getSessionStreamState(sess?.id)?.pendingApprovals;
        if (Array.isArray(pendingLive)) {
          for (const item of pendingLive) if (String(item?.id || '') === approvalId) item.receiptDone = true;
        }
      }
    } catch {}
    try { if (typeof renderChatMessages === 'function') renderChatMessages(); } catch {}
  }, DESKTOP_APPROVAL_RESOLVED_LINGER_MS + 80);
}

function renderResolvedApprovalReceipt(approval, statusLabel) {
  const resolvedAt = desktopApprovalResolvedTimestamp(approval);
  const remaining = resolvedAt ? DESKTOP_APPROVAL_RESOLVED_LINGER_MS - (Date.now() - resolvedAt) : 0;
  if (remaining <= 0) return '';
  const verb = statusLabel === 'approved' ? 'Approved'
    : statusLabel === 'denied' ? 'Denied'
      : statusLabel === 'expired' ? 'Expired'
        : statusLabel === 'failed' ? 'Failed'
          : String(statusLabel || 'Done');
  const delay = Math.max(0, remaining - DESKTOP_APPROVAL_RECEIPT_FADE_MS);
  return `<div class="chat-approval-receipt chat-approval-receipt-${escHtml(statusLabel)}" data-approval-id="${escHtml(approval.id)}" style="animation-delay:${delay}ms" role="status">
    <span class="chat-approval-receipt-mark" aria-hidden="true">${statusLabel === 'approved' ? '&#10003;' : '&#10005;'}</span>
    <span>${escHtml(verb)}</span>
    <span class="chat-approval-receipt-title">${escHtml(approval.title || '')}</span>
  </div>`;
}
// Teams and Subagents chats reuse the same receipt so all desktop chats behave alike.
window.promApprovalResolvedReceipt = renderResolvedApprovalReceipt;

export function renderInlineApprovalRequest(item) {
  if (!item || !item.id) return '';
  if (item.receiptDone === true && String(item.status || 'pending').toLowerCase() !== 'pending') return '';
  const approval = normalizeChatApprovalRecord(item);
  const risk = getApprovalRiskLevel(approval.riskScore || 0);
  const systems = Array.isArray(approval.affectedSystems) ? approval.affectedSystems.filter(Boolean) : [];
  const pending = approval.status === 'pending';
  const statusLabel = approval.status === 'approved' ? 'approved' : approval.status === 'rejected' ? 'denied' : approval.status;
  if (!pending) return renderResolvedApprovalReceipt(approval, statusLabel);
  const idArg = encodeInlineJsString(approval.id);
  const approveEndpoint = encodeInlineJsString(`/api/approvals/${approval.id}/approve`);
  const denyEndpoint = encodeInlineJsString(`/api/approvals/${approval.id}/deny`);
  const technicalText = approval.command || approval.scopedAction || approval.action;
  const isDevSource = approval.approvalKind === 'dev_source_edit' || approval.toolName === 'request_dev_source_edit';
  const isFinalAction = approval.approvalKind === 'final_action' || approval.toolName === 'request_final_action_approval';
  const isOneShot = approval.oneShot === true || approval.approvalKind === 'elevated_command' || isDevSource || isFinalAction;
  const isCommandApproval = approval.toolName === 'run_command' && approval.approvalKind !== 'elevated_command';
  const sourceFiles = Array.isArray(approval.devSourceEdit?.allowedFiles) ? approval.devSourceEdit.allowedFiles : [];
  const sourceDirs = Array.isArray(approval.devSourceEdit?.allowedDirs) ? approval.devSourceEdit.allowedDirs : [];
  const verificationCommand = approval.devSourceEdit?.verificationCommand || '';
  const commandBoundary = approval.commandBoundary || null;
  const boundaryScope = String(commandBoundary?.scope || '').trim();
  const boundaryPaths = Array.isArray(commandBoundary?.externalPaths) ? commandBoundary.externalPaths.filter(Boolean) : [];
  const pathAccessPaths = Array.from(new Set([
    approval.pathAccess?.requestedPath,
    ...(Array.isArray(approval.pathAccess?.requestedPaths) ? approval.pathAccess.requestedPaths : []),
  ].map((value) => String(value || '').trim()).filter(Boolean)));
  const boundaryEnv = Array.isArray(commandBoundary?.environmentChanges) ? commandBoundary.environmentChanges.filter(Boolean) : [];
  const devPlan = approval.devSourceEdit?.plan || null;
  const devEvidence = Array.isArray(devPlan?.evidence) ? devPlan.evidence : [];
  const devSteps = Array.isArray(devPlan?.steps) ? devPlan.steps : [];
  const devExpectedWorkflow = Array.isArray(devPlan?.expectedWorkflow)
    ? devPlan.expectedWorkflow
    : (Array.isArray(devPlan?.expected_workflow) ? devPlan.expected_workflow : []);
  const remote = remoteComputerCard(approval);
  const showTechnicalDetails = !remote && Boolean(technicalText || approval.reason || systems.length || approval.scopedTarget);
  return `<div class="chat-approval-card chat-approval-card-${risk} chat-approval-card-${escHtml(statusLabel)} ${pending ? 'chat-approval-card-pending' : 'chat-approval-card-resolved'}" data-approval-id="${escHtml(approval.id)}">
    <div class="chat-approval-head">
      <div>
        <div class="chat-approval-kicker">${pending ? 'Approval needed' : 'Approval result'}</div>
        <div class="chat-approval-title">${escHtml(approval.title || 'Approval required')}</div>
      </div>
      <div class="chat-approval-badges">
        <span class="chat-approval-status chat-approval-status-${escHtml(statusLabel)}">${escHtml(statusLabel)}</span>
        ${pending ? `<span class="chat-approval-risk" title="Risk score ${escHtml(String(approval.riskScore ?? 0))} of 10">${escHtml(risk)} risk</span>` : ''}
      </div>
    </div>
    ${renderContentReview(approval)}
    ${approval.summary ? `<div class="chat-approval-detail">${escHtml(approval.summary)}</div>` : ''}
    ${approval.humanDetail ? `<div class="chat-approval-subdetail">${escHtml(approval.humanDetail)}</div>` : ''}
    ${remote ? renderRemoteComputerDetails(remote) : ''}
    ${pending && devPlan?.reasoning ? `<div class="chat-approval-scope"><span>Reasoning</span>${escHtml(String(devPlan.reasoning))}</div>` : ''}
    ${pending && (devPlan?.currentState || devPlan?.fix) ? `<div class="chat-approval-scope"><span>Fix</span>${[
      devPlan.currentState ? `Current: ${String(devPlan.currentState)}` : '',
      devPlan.fix ? `Fix: ${String(devPlan.fix)}` : '',
    ].filter(Boolean).map(escHtml).join('<br>')}</div>` : ''}
    ${pending && devEvidence.length ? `<details class="chat-approval-technical" open>
      <summary>Evidence</summary>
      ${devEvidence.slice(0, 5).map((item) => `<div class="chat-approval-reason"><span>${escHtml(String(item.file || 'file'))}${item.lines ? `:${escHtml(String(item.lines))}` : ''}</span>${escHtml(String(item.finding || ''))}</div>`).join('')}
    </details>` : ''}
    ${pending && devSteps.length ? `<details class="chat-approval-technical">
      <summary>Plan</summary>
      <ol class="chat-approval-plan">${devSteps.slice(0, 8).map((step) => `<li>${escHtml(String(step))}</li>`).join('')}</ol>
    </details>` : ''}
    ${pending && devExpectedWorkflow.length ? `<details class="chat-approval-technical" open>
      <summary>Expected workflow after edits</summary>
      <ol class="chat-approval-plan">${devExpectedWorkflow.slice(0, 8).map((step) => `<li>${escHtml(String(step))}</li>`).join('')}</ol>
    </details>` : ''}
    ${pending && boundaryScope && boundaryScope !== 'workspace' ? `<div class="chat-approval-scope"><span>Boundary</span>${escHtml(boundaryScope.replace(/_/g, ' '))}${commandBoundary?.reason ? `<br>${escHtml(String(commandBoundary.reason))}` : ''}</div>` : ''}
    ${pending && pathAccessPaths.length ? `<div class="chat-approval-scope"><span>Path access requested</span>${pathAccessPaths.slice(0, 8).map((item) => escHtml(String(item))).join('<br>')}</div>` : ''}
    ${pending && boundaryPaths.length ? `<div class="chat-approval-scope"><span>External paths</span>${boundaryPaths.slice(0, 8).map((item) => escHtml(String(item))).join('<br>')}</div>` : ''}
    ${pending && boundaryEnv.length ? `<div class="chat-approval-scope"><span>Environment</span>${boundaryEnv.slice(0, 8).map((item) => escHtml(String(item))).join('<br>')}</div>` : ''}
    ${pending && sourceFiles.length ? `<div class="chat-approval-scope"><span>Files</span>${sourceFiles.map((file) => escHtml(String(file))).join('<br>')}</div>` : ''}
    ${pending && sourceDirs.length ? `<div class="chat-approval-scope"><span>Workspace docs</span>${sourceDirs.map((dir) => escHtml(String(dir))).join('<br>')}</div>` : ''}
    ${pending && verificationCommand ? `<div class="chat-approval-scope"><span>Verify</span>${escHtml(verificationCommand)}</div>` : ''}
    ${pending && showTechnicalDetails ? `<details class="chat-approval-technical">
      <summary>Technical details</summary>
      ${approval.reason ? `<div class="chat-approval-reason"><span>Reason</span>${escHtml(approval.reason)}</div>` : ''}
      ${technicalText ? `<pre class="chat-approval-command">${escHtml(technicalText)}</pre>` : ''}
      ${approval.scopedTarget ? `<div class="chat-approval-scope"><span>Scope</span>${escHtml(approval.scopedTarget)}</div>` : ''}
      ${systems.length ? `<div class="chat-approval-systems">${systems.map((system) => `<span>${escHtml(String(system))}</span>`).join('')}</div>` : ''}
    </details>` : ''}
    ${pending && isCommandApproval ? `<div class="chat-approval-process" data-approval-process="${escHtml(approval.id)}">
      <button class="chat-approval-process-toggle" type="button" onclick="loadApprovalProcessRun(${idArg})">Open terminal</button>
      <div class="chat-approval-process-body" id="approval-process-${escHtml(approval.id)}"></div>
    </div>` : ''}
    ${pending
      ? `<div class="chat-approval-actions">
          <button class="chat-approval-btn chat-approval-approve" type="button" onclick="resolveInlineApproval(${idArg}, 'approve', ${approveEndpoint})">Approve</button>
          <button class="chat-approval-btn chat-approval-deny" type="button" onclick="resolveInlineApproval(${idArg}, 'deny', ${denyEndpoint})">Reject</button>
          ${isOneShot ? '' : `<button class="chat-approval-link" type="button" onclick="resolveInlineApproval(${idArg}, 'approve_session', ${approveEndpoint}, 'session')">Trust this session</button>
          <button class="chat-approval-link" type="button" onclick="resolveInlineApproval(${idArg}, 'approve_always', ${approveEndpoint}, 'always')">Always allow</button>`}
        </div>`
      : `<div class="chat-approval-resolved">This request was ${escHtml(statusLabel)}.</div>`}
  </div>`;
}

export async function loadApprovalProcessRun(id, options = {}) {
  const approvalId = String(id || '').trim();
  const body = document.getElementById(`approval-process-${approvalId}`);
  if (!approvalId || !body) return;
  const processWrap = body.closest('.chat-approval-process');
  const toggle = processWrap?.querySelector?.('.chat-approval-process-toggle');
  const forceOpen = options?.forceOpen === true || Number(options?.attempts || 1) > 1;
  if (!forceOpen && body.dataset.terminalOpen === '1') {
    body.innerHTML = '';
    body.dataset.terminalOpen = '0';
    if (toggle) toggle.textContent = 'Open terminal';
    return;
  }
  body.dataset.terminalOpen = '1';
  if (toggle) toggle.textContent = 'Close terminal';
  const attempts = Math.max(1, Math.min(8, Number(options?.attempts || 1)));
  const delayMs = Math.max(150, Math.min(2500, Number(options?.delayMs || 500)));
  body.innerHTML = '<div class="chat-approval-subdetail">Loading command run...</div>';
  try {
    let run = null;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const data = await api('/api/processes?limit=100');
      const runs = Array.isArray(data?.runs) ? data.runs : [];
      run = runs.find((item) => String(item?.approvalId || '') === approvalId);
      if (run) break;
      if (attempt < attempts - 1) await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    const processRunCards = run ? await loadProcessRunCards() : null;
    if (processRunCards) processRunCards.installProcessRunCardHandlers(document);
    body.innerHTML = run
      ? processRunCards.renderProcessRunCard(run)
      : '<div class="chat-approval-subdetail">No linked command run yet. It will appear here after execution starts.</div>';
  } catch (err) {
    body.innerHTML = `<div class="chat-approval-subdetail">Could not load command run: ${escHtml(err?.message || err)}</div>`;
  }
}

async function fetchApprovalDetailsById(id) {
  const approvalId = String(id || '').trim();
  if (!approvalId) return null;
  try {
    const data = await api('/api/approvals?status=all');
    const approval = (data.approvals || []).find((item) => String(item.id || '') === approvalId);
    return approval || null;
  } catch (err) {
    console.warn('[ChatPage] could not fetch approval details:', err);
    return null;
  }
}

function upsertInlineApprovalMessage(approvalInput, options = {}) {
  const approval = normalizeChatApprovalRecord(approvalInput);
  if (!approval.id) return false;
  const sessionId = approval.sessionId || String(window.activeChatSessionId || '').trim();
  if (!sessionId) return false;
  const sess = getChatSessionById(sessionId);
  if (!sess) return false;
  if (!Array.isArray(sess.history)) sess.history = [];
  const existing = sess.history.find((msg) => String(msg?.approvalRequest?.id || '') === approval.id);
  if (existing) {
    existing.approvalRequest = { ...(existing.approvalRequest || {}), ...approval };
    existing.timestamp = Number(existing.timestamp) || Date.now();
  } else if (options.create !== false) {
    sess.history.push({
      role: 'assistant',
      content: '',
      approvalRequest: approval,
      timestamp: Date.now(),
    });
  }
  if (window.activeChatSessionId === sessionId) {
    window.chatHistory = sess.history;
    renderChatMessages();
  } else {
    sess.unread = true;
  }
  persistSession(sessionId);
  return true;
}

function approvalFromEventPayload(event = {}, status = '') {
  const id = String(event.approvalId || event.id || event.approval?.id || '').trim();
  const base = event.approval && typeof event.approval === 'object' ? event.approval : {};
  const approval = normalizeChatApprovalRecord(base, {
    ...event,
    id,
    status: status || base.status || event.status || 'pending',
  });
  if (!approval.sessionId) approval.sessionId = String(event.sessionId || window.activeChatSessionId || '').trim();
  if (status) approval.status = status;
  return approval;
}

function upsertStreamingApproval(sessionId, approvalInput) {
  const approval = normalizeChatApprovalRecord(approvalInput);
  if (!sessionId || !approval.id) return false;
  const st = getSessionStreamState(sessionId);
  if (!st) return false;
  const list = Array.isArray(st.pendingApprovals) ? st.pendingApprovals : [];
  const idx = list.findIndex((item) => String(item?.id || '') === approval.id);
  if (idx >= 0) list[idx] = { ...list[idx], ...approval };
  else list.push(approval);
  st.pendingApprovals = list.filter((item, index) => item.status === 'pending' || index >= list.length - 6);
  try { desktopChatRuntime(sessionId)?.upsertApproval(approval); } catch {}
  if (window.activeChatSessionId === sessionId) {
    applyStreamStateToWindow(sessionId);
    renderChatMessages();
  }
  return true;
}

function updateStreamingApprovalStatus(sessionId, id, status = '', event = {}) {
  if (!id) return false;
  const st = getSessionStreamState(sessionId);
  if (!st || !Array.isArray(st.pendingApprovals)) return false;
  const idx = st.pendingApprovals.findIndex((item) => String(item?.id || '') === id);
  if (idx < 0) return false;
  st.pendingApprovals[idx] = normalizeChatApprovalRecord(st.pendingApprovals[idx], {
    ...event,
    id,
    status: status || st.pendingApprovals[idx].status || 'pending',
  });
  st.pendingApprovals[idx].status = status || st.pendingApprovals[idx].status || 'pending';
  try { desktopChatRuntime(sessionId)?.resolveApproval(id, st.pendingApprovals[idx].status, st.pendingApprovals[idx]); } catch {}
  if (window.activeChatSessionId === sessionId) {
    applyStreamStateToWindow(sessionId);
    renderChatMessages();
  }
  return true;
}

export function renderStreamingApprovals(items = []) {
  const visible = (Array.isArray(items) ? items : []).filter((item) => item && item.id);
  if (!visible.length) return '';
  const html = visible.map((item) => renderInlineApprovalRequest(item)).join('');
  return html ? `<div class="chat-live-approvals">${html}</div>` : '';
}

async function showInlineApprovalFromEvent(event = {}) {
  const id = String(event.approvalId || event.id || '').trim();
  const details = event.approval ? null : (id ? await fetchApprovalDetailsById(id) : null);
  const approval = event.approval
    ? approvalFromEventPayload(event, 'pending')
    : normalizeChatApprovalRecord(details || {}, {
      ...event,
      id,
      status: 'pending',
    });
  projectPendingApproval(approval);
}

function projectPendingApproval(approval) {
  const sid = approval.sessionId;
  if (!sid || !approval.id || approval.status !== 'pending' || desktopApprovalResolvedAt.has(approval.id)) return;
  const sess = getChatSessionById(sid);
  if (!sess) return;
  // Reuse the original row when a queued turn started after the card arrived.
  if (isSessionThinking(sid) && !sess.history?.some((msg) => msg.approvalRequest?.id === approval.id)) {
    upsertStreamingApproval(sid, approval);
  } else {
    upsertInlineApprovalMessage(approval);
  }
}

function updateInlineApprovalStatusFromEvent(event = {}, status = '') {
  const id = String(event.approvalId || event.id || event.approval?.id || '').trim();
  if (!id) return;
  if (status && status !== 'pending') noteDesktopApprovalResolved(id);
  const sessionId = String(event.sessionId || event.approval?.sessionId || event.approval?.sourceSessionId || window.activeChatSessionId || '').trim();
  updateStreamingApprovalStatus(sessionId, id, status, event.approval || event);
  const targetSessions = sessionId ? [getChatSessionById(sessionId)].filter(Boolean) : (window.chatSessions || []);
  targetSessions.forEach((sess) => {
    const msg = (sess.history || []).find((entry) => String(entry?.approvalRequest?.id || '') === id);
    if (!msg) return;
    msg.approvalRequest = normalizeChatApprovalRecord(msg.approvalRequest, {
      ...event,
      id,
      status,
      summary: event.summary,
    });
    msg.approvalRequest.status = status || msg.approvalRequest.status || 'pending';
    if (sess.id === window.activeChatSessionId) renderChatMessages();
    persistSession(sess.id);
  });
}

export async function resolveInlineApproval(id, action, endpoint, grantScope = '') {
  const result = await resolveSessionApproval(id, action, endpoint, grantScope);
  if (result?.ok) {
    const approved = action !== 'deny';
    updateInlineApprovalStatusFromEvent({ approvalId: id, sessionId: window.activeChatSessionId }, approved ? 'approved' : 'rejected');
    if (approved) setTimeout(() => loadApprovalProcessRun(id, { attempts: 6, delayMs: 500, forceOpen: true }), 100);
  }
}

export async function restorePendingInlineApprovalsForSession(sessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid) return;
  try {
    const sess = getChatSessionById(sid);
    if (!sess) return;
    const pending = () => [...(window._sessionStreamState?.[sid]?.pendingApprovals || []),
      ...(sess.history || []).map((msg) => msg.approvalRequest)].filter((item) => item?.status === 'pending');
    // Only retire records that predate this request. A newer WS event wins.
    const before = new Set(pending());
    const data = await api(`/api/approvals?status=pending&sessionId=${encodeURIComponent(sid)}`);
    if (!Array.isArray(data?.approvals) || getChatSessionById(sid) !== sess) return;
    const current = new Map(pending().map((item) => [item.id, item]));
    for (const record of data.approvals) {
      const approval = normalizeChatApprovalRecord(record);
      if (approval.sessionId !== sid) continue;
      if (!current.has(approval.id) || before.has(current.get(approval.id))) projectPendingApproval(approval);
      current.delete(approval.id);
    }
    for (const [approvalId, item] of current) {
      if (before.has(item)) updateInlineApprovalStatusFromEvent({ sessionId: sid, approvalId }, 'resolved');
    }
  } catch (err) {
    console.warn('[ChatPage] could not restore pending approvals:', err);
  }
}

// Opening a chat repaints twice (cached stub, then server history) and both
// paths ask for pending actions. Coalesce calls for the same chat that land
// within a short window instead of firing three extra requests each time.
let _sessionApprovalsInflight = null;
let _sessionApprovalsKey = '';
let _sessionApprovalsAt = 0;
export function loadSessionApprovals(options = {}) {
  const key = String(window.activeChatSessionId || '').trim();
  const now = Date.now();
  if (options?.force !== true && key === _sessionApprovalsKey && now - _sessionApprovalsAt < 1500 && _sessionApprovalsInflight) {
    return _sessionApprovalsInflight;
  }
  _sessionApprovalsKey = key;
  _sessionApprovalsAt = now;
  _sessionApprovalsInflight = _loadSessionApprovalsNow();
  return _sessionApprovalsInflight;
}

async function _loadSessionApprovalsNow() {
  const list = document.getElementById('session-approvals-list');
  const badge = document.getElementById('session-approvals-badge');
  const section = document.getElementById('session-approvals-section');
  if (!list || !badge) return;
  if (section) section.style.display = 'none';
  const currentSessionId = String(window.activeChatSessionId || '').trim();
  try {
    const [approvalData, proposalData, questionData] = await Promise.all([
      api('/api/approvals?status=pending').catch(() => ({ approvals: [] })),
      api(`/api/proposals?status=pending&sessionId=${encodeURIComponent(currentSessionId)}`).catch(() => ({ proposals: [] })),
      api(`/api/questions?status=pending&sessionId=${encodeURIComponent(currentSessionId)}`).catch(() => ({ questions: [] })),
    ]);
    const approvalItems = (approvalData.approvals || [])
      .filter((a) => String(a.sourceSessionId || a.sessionId || '').trim() === currentSessionId)
      .map((a) => ({
        id: a.id,
        title: a.remoteComputer ? a.remoteComputer.title : a.approvalKind === 'dev_source_edit' || a.toolName === 'request_dev_source_edit' ? 'Dev source edit approval' : (a.approvalKind === 'final_action' || a.toolName === 'request_final_action_approval' ? 'Final action approval' : (a.toolName === 'run_command' ? 'Command approval' : 'Tool approval')),
        summary: a.reason || a.summary || '',
        riskScore: a.riskScore ?? 0,
        affectedSystems: a.affectedSystems || [],
        command: a.command || a.scopedAction || '',
        remoteComputer: a.remoteComputer || null,
        scopedTarget: a.scopedTarget || '',
        commandBoundary: a.commandBoundary || null,
        pathAccess: a.pathAccess || null,
        oneShot: a.oneShot === true,
        status: a.status || 'pending',
        toolName: a.toolName || '',
        approvalKind: a.approvalKind || '',
        devSourceEdit: a.devSourceEdit || null,
        finalAction: a.finalAction || null,
        approvalType: 'command',
      }));
    const proposalItems = (proposalData.proposals || [])
      .filter((p) => String(p.sourceSessionId || p.sessionId || '').trim() === currentSessionId)
      .map((p) => ({
      id: p.id,
      title: p.title,
      summary: p.summary,
      riskScore: p.priority === 'critical' ? 10 : p.priority === 'high' ? 7 : p.priority === 'medium' ? 4 : 2,
      affectedSystems: (p.affectedFiles || []).map((f) => f.path?.split(/[\\/]/).pop() || f.path || '').filter(Boolean),
      status: p.status || 'pending',
      approvalType: 'proposal',
    }));
    const questionItems = (questionData.questions || [])
      .filter((q) => String(q.sourceSessionId || q.sessionId || '').trim() === currentSessionId)
      .map((q) => ({ ...normalizeQuestionRecord(q), approvalType: 'question' }));
    const all = [...questionItems, ...approvalItems, ...proposalItems];
    const runtime = desktopChatRuntime(currentSessionId);
    approvalItems.forEach((item) => { try { runtime?.upsertApproval(item); } catch {} });
    questionItems.forEach((item) => {
      try { desktopQuestionController.upsert(item, { projectLegacy: false }); } catch {}
    });
    const inlineStreamOwnsApprovals = Boolean(
      currentSessionId
      && window._sessionThinking?.[currentSessionId]
      && approvalItems.length
    );
    if (inlineStreamOwnsApprovals) {
      if (section) section.style.display = 'none';
      list.innerHTML = '';
      badge.style.display = 'inline-block';
      badge.textContent = String(all.length);
      return;
    }
    if (!all.length) {
      list.innerHTML = '<div style="font-size:11px;color:var(--muted);text-align:center;padding:12px 0;opacity:0.6">No pending actions</div>';
      badge.style.display = 'none';
      return;
    }
    list.innerHTML = all.map((item) => item.approvalType === 'question' ? renderInlinePrometheusQuestion(item) : renderSessionApprovalCard(item)).join('');
    badge.style.display = 'inline-block';
    badge.textContent = String(all.length);
  } catch (err) {
    list.innerHTML = `<div style="font-size:11px;color:var(--err);padding:8px 0">${escHtml(err.message || 'Load failed')}</div>`;
  }
}

export async function resolveSessionApproval(id, action, endpoint, grantScope = '') {
  try {
    const result = await sendApproval(endpoint, JSON.stringify(grantScope ? { grantScope } : {}));
    await loadSessionApprovals({ force: true });
    if (window.currentMode === 'proposals' && typeof window.loadProposals === 'function') window.loadProposals();
    if (window.currentMode === 'approvals' && typeof window.loadApprovals === 'function') window.loadApprovals();
    if (typeof window.checkPendingProposalsBadge === 'function') window.checkPendingProposalsBadge();
    const label = action === 'deny' ? 'Denied' : grantScope === 'always' ? 'Always allowed' : grantScope === 'session' ? 'Allowed this session' : 'Approved';
    addProcessEntry('info', `${label}: ${id}`);
    const resumePrompt = String(result?.resumePrompt || '').trim();
    if (resumePrompt && action !== 'deny') {
      const approvalSessionId = String(result?.approval?.sessionId || result?.approval?.sourceSessionId || window.activeChatSessionId || '').trim();
      if (approvalSessionId && approvalSessionId !== window.activeChatSessionId) {
        window.activeChatSessionId = approvalSessionId;
        setAgentSessionId(approvalSessionId);
        syncActiveChat();
      }
      setTimeout(() => {
        try {
          sendChat(resumePrompt, { clientRequestId: newChatClientRequestId(approvalSessionId || window.activeChatSessionId) });
        } catch (err) {
          showToast('Approval resume failed', String(err?.message || err), 'error');
        }
      }, 100);
    }
    return { ok: true, data: result, resumePrompt };
  } catch (err) {
    showToast('Error', err.message || 'Could not resolve action', 'error');
    return { ok: false, error: err };
  }
}
window.onXaiRealtimeToggleChanged = function onXaiRealtimeToggleChanged() {
  const checkbox = document.getElementById('xai-realtime-toggle');
  const enabled = checkbox?.checked === true;
  saveDesktopVoiceSettings({ voiceAgentXaiRealtime: enabled });
  // Tear down any live session so the next mic engage uses the chosen route
  // (xAI realtime speech-to-speech vs the default xAI STT/TTS split flow).
  stopVoiceAgentRealtimeSession();
  try { closeRealtimeDictationConnection?.(); } catch {}
  try { closeRealtimeVoiceConnection?.(); } catch {}
  showToast(enabled ? 'xAI Realtime enabled' : 'xAI Realtime disabled', enabled ? 'Re-engage mic for live Grok speech-to-speech.' : 'Falling back to the xAI STT/TTS flow.', 'info', 2400);
};

// ─── State sync: ensure window.* stays in sync ────────────────
// Wrap key functions to sync state before/after execution



['approval_created', 'approval_updated', 'approval_approved', 'approval_denied', 'approval_executing', 'approval_executed', 'approval_failed', 'approval_expired'].forEach((eventName) => {
  wsEventBus.on(eventName, (msg) => {
    const sessionId = String(msg.approval?.sourceSessionId || msg.approval?.sessionId || msg.sourceSessionId || msg.sessionId || '').trim();
    const matchesSession = sessionId && sessionId === window.activeChatSessionId;
    if (typeof window.loadApprovals === 'function') window.loadApprovals();
    if (matchesSession && typeof window.loadSessionApprovals === 'function') {
      window.loadSessionApprovals({ force: true });
    } else if (eventName === 'approval_created') {
      const badge = document.getElementById('approvals-badge');
      if (badge) {
        badge.style.display = 'inline-block';
        badge.textContent = '+';
      }
    }
    if (eventName === 'approval_created' || eventName === 'approval_updated') {
      if (sessionId) showInlineApprovalFromEvent({ ...msg, sessionId });
    } else if (sessionId) {
      const statusByEvent = {
        approval_approved: 'approved',
        approval_denied: 'rejected',
        approval_executing: 'approved',
        approval_executed: 'approved',
        approval_failed: 'failed',
        approval_expired: 'expired',
      };
      updateInlineApprovalStatusFromEvent({ ...msg, sessionId }, statusByEvent[eventName] || '');
    }
  });
});
