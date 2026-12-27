// Approval cards: render, slide to confirm, resolve and reconcile.
import { renderContentReview } from '../../components/ContentReview.js';
import { escapeHtml } from '../mobile-shell.js';
import { pmToast } from '../mobile-feedback.js';
import { mobileApprovalCardCopy, mobileApprovalExpiryText, mobileApprovalRiskText, mobileApprovalSlideOutcome } from '../mobile-approval-copy.js';
import { pmHaptic } from '../mobile-model-badge.js';
import { MOBILE_CHAT_SESSION_ID, getDeviceToken, loadMobileApprovals, approveMobileApproval, denyMobileApproval } from '../mobile-api.js';
import { wsEventBus } from '../../ws.js';
import { __pmChat, _getMobileQueuedPrompts, _makeMobileQueuedPrompt, mobileChatRuntimeAdapter } from './state.js';
import { __pmVoice } from './voice/state.js';
import { PM_MOBILE_MAX_QUEUED_PROMPTS, _renderMobileQueuedPromptsPanel } from './steer.js';
import { _flushThreadRender, _mobileBackgroundSpawnId, _mobileBackgroundSpawnLanes, _renderMobileBackgroundSpawnDock } from './renderer-bridge.js';
import {
  _pmApprovalCanSave, _pmApprovalTechnicalText, _pmCssEscape, _pmHumanApproval, _pmLoadApprovalProcessRun,
  _pmRenderCommandRunLink, _wireMobileProcessRunActions,
} from './approval-copy.js';

export function _normalizeMobileApproval(input = {}, fallback = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const id = String(source.id || source.approvalId || fallback.id || fallback.approvalId || '').trim();
  const sessionId = String(source.sourceSessionId || source.sessionId || fallback.sourceSessionId || fallback.sessionId || '').trim();
  const toolArgs = source.toolArgs && typeof source.toolArgs === 'object' ? source.toolArgs : (fallback.toolArgs || {});
  return {
    ...fallback,
    ...source,
    id,
    sessionId,
    sourceSessionId: sessionId,
    toolArgs,
    toolName: String(source.toolName || fallback.toolName || '').trim(),
    approvalKind: String(source.approvalKind || fallback.approvalKind || '').trim(),
    action: String(source.action || source.summary || fallback.action || fallback.summary || '').trim(),
    reason: String(source.reason || fallback.reason || '').trim(),
    riskScore: Number.isFinite(Number(source.riskScore)) ? Number(source.riskScore) : Number(fallback.riskScore || 0),
    affectedSystems: Array.isArray(source.affectedSystems) ? source.affectedSystems : (Array.isArray(fallback.affectedSystems) ? fallback.affectedSystems : []),
    commandBoundary: source.commandBoundary || fallback.commandBoundary || null,
    devSourceEdit: source.devSourceEdit || fallback.devSourceEdit || null,
    devApplyLive: source.devApplyLive || fallback.devApplyLive || null,
    finalAction: source.finalAction || fallback.finalAction || null,
    pathAccess: source.pathAccess || fallback.pathAccess || null,
    status: String(source.status || fallback.status || 'pending').toLowerCase(),
  };
}

function _pmApprovalStatusCopy(status = 'pending') {
  const normalized = String(status || 'pending').toLowerCase();
  if (normalized === 'pending') return 'Approval required';
  if (normalized === 'approving') return 'Approving';
  if (normalized === 'approved') return 'Approved';
  if (normalized === 'rejected' || normalized === 'denied') return 'Denied';
  if (normalized === 'running' || normalized === 'executing') return 'Running';
  if (normalized === 'complete' || normalized === 'executed') return 'Completed';
  if (normalized === 'failed' || normalized === 'error') return 'Failed';
  if (normalized === 'expired') return 'Expired';
  return normalized || 'Approval required';
}

function _pmApprovalParameterHtml(label, value, { code = false, multiline = false } = {}) {
  const text = String(value ?? '').trim();
  if (!text) return '';
  const valueClass = ['pm-chat-approval-parameter-value', code ? 'code' : '', multiline ? 'multiline' : ''].filter(Boolean).join(' ');
  return `<div class="pm-chat-approval-parameter">
    <dt>${escapeHtml(label)}</dt>
    <dd class="${valueClass}">${escapeHtml(text)}</dd>
  </div>`;
}

function _pmApprovalParametersHtml(approval, human, technicalText, {
  risk = 0,
  boundaryScope = '',
  boundaryPaths = [],
  sourceDirs = [],
  devFiles = [],
  devPlan = null,
  evidence = [],
  steps = [],
  expectedWorkflow = [],
} = {}) {
  const args = approval?.toolArgs && typeof approval.toolArgs === 'object' ? approval.toolArgs : {};
  const rows = [];
  const command = String(args.command || '').trim();
  const directory = String(args.cwd || args.directory || args.workdir || '').trim();
  const path = String(approval?.pathAccess?.requestedPath || args.path || '').trim();
  const detail = String(human?.detail || '').trim();
  if (command) rows.push(_pmApprovalParameterHtml('Command', command, { code: true, multiline: true }));
  if (directory) rows.push(_pmApprovalParameterHtml('Directory', directory, { code: true }));
  if (path && path !== detail) rows.push(_pmApprovalParameterHtml('Path', path, { code: true, multiline: true }));
  if (detail && detail !== command && detail !== path) rows.push(_pmApprovalParameterHtml(
    human?.label || (approval?.approvalKind === 'path_access' ? 'Path' : command && detail === command ? 'Command' : 'Target'),
    detail,
    { code: true, multiline: true },
  ));
  if (human?.facts?.length) rows.push(_pmApprovalParameterHtml('What to know', human.facts.join('\n'), { multiline: true }));
  if (human?.files?.length) rows.push(_pmApprovalParameterHtml('Files sent', human.files.join('\n'), { code: true, multiline: true }));
  if (boundaryScope && boundaryScope !== 'workspace') {
    rows.push(_pmApprovalParameterHtml('Boundary', `${boundaryScope.replace(/_/g, ' ')}${approval?.commandBoundary?.reason ? ` — ${approval.commandBoundary.reason}` : ''}`));
  }
  if (boundaryPaths.length) rows.push(_pmApprovalParameterHtml('External paths', boundaryPaths.slice(0, 8).join('\n'), { code: true, multiline: true }));
  if (sourceDirs.length) rows.push(_pmApprovalParameterHtml('Workspace docs', sourceDirs.join(', '), { code: true, multiline: true }));
  if (devFiles.length) rows.push(_pmApprovalParameterHtml('Files', devFiles.slice(0, 12).join('\n'), { code: true, multiline: true }));
  if (devPlan?.reasoning) rows.push(_pmApprovalParameterHtml('Reasoning', devPlan.reasoning, { multiline: true }));
  if (evidence.length) rows.push(_pmApprovalParameterHtml(
    'Evidence',
    evidence.slice(0, 5).map((item) => `${item.file || 'file'}${item.lines ? `:${item.lines}` : ''} — ${item.finding || ''}`).join('\n'),
    { multiline: true },
  ));
  if (steps.length) rows.push(_pmApprovalParameterHtml('Plan', steps.slice(0, 8).map((step, idx) => `${idx + 1}. ${step}`).join('\n'), { multiline: true }));
  if (expectedWorkflow.length) rows.push(_pmApprovalParameterHtml('Expected workflow', expectedWorkflow.slice(0, 8).map((step, idx) => `${idx + 1}. ${step}`).join('\n'), { multiline: true }));
  const riskText = mobileApprovalRiskText(risk, approval?.policyTier);
  if (riskText) rows.push(_pmApprovalParameterHtml('Risk', riskText));
  if (!rows.length && technicalText) rows.push(_pmApprovalParameterHtml('Technical details', technicalText, { code: true, multiline: true }));
  return rows.filter(Boolean).join('');
}

export function _renderMobileApprovalCard(approvalInput = {}, { compact = false } = {}) {
  const approval = _normalizeMobileApproval(approvalInput);
  if (!approval.id) return '';
  const human = _pmHumanApproval(approval);
  const technicalText = _pmApprovalTechnicalText(approval);
  const status = String(approval.status || 'pending').toLowerCase();
  const pending = status === 'pending';
  const risk = Number(approval.riskScore || 0);
  const statusLabel = _pmApprovalStatusCopy(status);
  const copy = mobileApprovalCardCopy(approval, { resolvedTitle: human.title });
  const devPlan = approval?.devSourceEdit?.plan || null;
  const sourceDirs = Array.isArray(approval?.devSourceEdit?.allowedDirs) ? approval.devSourceEdit.allowedDirs : [];
  const devFiles = Array.isArray(approval?.devSourceEdit?.allowedFiles) ? approval.devSourceEdit.allowedFiles : [];
  const evidence = Array.isArray(devPlan?.evidence) ? devPlan.evidence : [];
  const steps = Array.isArray(devPlan?.steps) ? devPlan.steps : [];
  const boundary = approval.commandBoundary || null;
  const boundaryScope = String(boundary?.scope || '').trim();
  const boundaryPaths = Array.isArray(boundary?.externalPaths) ? boundary.externalPaths.filter(Boolean) : [];
  const expectedWorkflow = Array.isArray(devPlan?.expectedWorkflow)
    ? devPlan.expectedWorkflow
    : (Array.isArray(devPlan?.expected_workflow) ? devPlan.expected_workflow : []);
  const parametersHtml = _pmApprovalParametersHtml(approval, human, technicalText, {
    risk,
    boundaryScope,
    boundaryPaths,
    sourceDirs,
    devFiles,
    devPlan,
    evidence,
    steps,
    expectedWorkflow,
  });
  const { title, approveLabel, slideLabel, denyLabel, confirmMode, riskLevel, subtitle, eyebrow, detailsOpenByDefault, isFinalAction } = copy;
  const id = escapeHtml(approval.id);
  const expiresAt = Number(approval?.finalAction?.expiresAt || 0);
  const expiryText = pending && expiresAt > 0 ? mobileApprovalExpiryText(expiresAt) : '';
  const alwaysHtml = _pmApprovalCanSave(approval)
    ? `<div class="pm-approval-secondary">
        <button type="button" class="pm-chat-approval-btn always" data-pm-approval-action="approve_always" data-pm-approval-id="${id}">Always allow</button>
        <button type="button" class="pm-chat-approval-btn session" data-pm-approval-action="approve_session" data-pm-approval-id="${id}">This session</button>
      </div>`
    : '';
  let actionsHtml;
  if (!pending) {
    actionsHtml = `<div class="pm-chat-approval-done">${escapeHtml(statusLabel)}</div>`;
  } else if (confirmMode === 'slide') {
    actionsHtml = `<div class="pm-chat-approval-actions pm-approval-actions">
      <div class="pm-approval-slide" data-pm-approval-action="approve" data-pm-approval-id="${id}" data-pm-approval-slide="1">
        <div class="pm-approval-slide-fill" aria-hidden="true"></div>
        <span class="pm-approval-slide-label">${escapeHtml(slideLabel)}</span>
        <button type="button" class="pm-approval-slide-knob" aria-label="${escapeHtml(slideLabel)}. Drag to the end to confirm, or press Enter.">→</button>
      </div>
      <button type="button" class="pm-chat-approval-btn reject pm-approval-deny" data-pm-approval-action="reject" data-pm-approval-id="${id}">${escapeHtml(denyLabel)}</button>
    </div>`;
  } else {
    actionsHtml = `<div class="pm-chat-approval-actions pm-approval-actions">
      <button type="button" class="pm-chat-approval-btn approve pm-approval-primary" data-pm-approval-action="approve" data-pm-approval-id="${id}">${escapeHtml(approveLabel)}</button>
      ${alwaysHtml}
      <button type="button" class="pm-chat-approval-btn reject pm-approval-deny" data-pm-approval-action="reject" data-pm-approval-id="${id}">${escapeHtml(denyLabel)}</button>
    </div>`;
  }
  return `<div class="pm-chat-approval pm-approval-sheet ${pending ? 'pending' : 'resolved'} ${compact ? 'compact' : ''} risk-${riskLevel || 'none'} mode-${confirmMode}" data-pm-approval-id="${id}">
    <div class="pm-approval-meta">
      <span class="pm-approval-dot" aria-hidden="true"></span>
      <span class="pm-approval-eyebrow">${escapeHtml(pending ? eyebrow : statusLabel)}</span>
      ${expiryText ? `<span class="pm-approval-expiry" data-pm-approval-expires-at="${escapeHtml(String(expiresAt))}">${escapeHtml(expiryText)}</span>` : ''}
    </div>
    <strong class="pm-chat-approval-title">${escapeHtml(title)}</strong>
    ${subtitle ? `<div class="pm-approval-sub ${isFinalAction ? '' : 'mono'}">${escapeHtml(subtitle)}</div>` : ''}
    ${renderContentReview(approval)}
    ${human.summary ? `<blockquote class="pm-approval-quote">${escapeHtml(human.summary)}</blockquote>` : ''}
    ${pending ? _pmRenderCommandRunLink(approval) : ''}
    ${actionsHtml}
    ${parametersHtml ? `<details class="pm-approval-technical pm-chat-approval-details" ${detailsOpenByDefault ? 'open' : ''}>
      <summary>Details <span aria-hidden="true">›</span></summary>
      <dl class="pm-chat-approval-parameters">${parametersHtml}</dl>
    </details>` : ''}
  </div>`;

}

export function _mobileBackgroundSpawnIdFromSessionId(sessionId) {
  const sid = String(sessionId || '').trim();
  const match = sid.match(/^background_(bg_[A-Za-z0-9_.:-]+)$/);
  return match ? match[1] : '';
}

function _mobileBackgroundSpawnApprovalId(approvalInput = {}) {
  const source = approvalInput && typeof approvalInput === 'object' ? approvalInput : {};
  const nested = source.approval && typeof source.approval === 'object' ? source.approval : {};
  const taskId = String(source.taskId || nested.taskId || '').trim();
  return _mobileBackgroundSpawnId(source)
    || _mobileBackgroundSpawnId(nested)
    || (taskId.startsWith('bg_') ? taskId : '')
    || _mobileBackgroundSpawnIdFromSessionId(source.backgroundSessionId || source.bgSessionId || source.sourceSessionId || source.sessionId)
    || _mobileBackgroundSpawnIdFromSessionId(nested.backgroundSessionId || nested.bgSessionId || nested.sourceSessionId || nested.sessionId);
}

function _mobileBackgroundSpawnLaneForApproval(approvalInput = {}) {
  const bgId = _mobileBackgroundSpawnApprovalId(approvalInput);
  return bgId ? (_mobileBackgroundSpawnLanes()[bgId] || null) : null;
}

export function _mobileApprovalVisibleSessionId(approvalInput = {}) {
  const source = approvalInput && typeof approvalInput === 'object' ? approvalInput : {};
  const explicit = String(
    source.visibleSessionId
      || source.spawnerSessionId
      || source.parentSessionId
      || source.mainSessionId
      || source.browserSpawnerSessionId
      || ''
  ).trim();
  if (explicit) return explicit;
  const lane = _mobileBackgroundSpawnLaneForApproval(source);
  if (lane?.sessionId) return String(lane.sessionId).trim();
  const sid = String(source.sessionId || source.sourceSessionId || '').trim();
  return sid || String(__pmChat.activeSessionId || MOBILE_CHAT_SESSION_ID).trim();
}

export function _linkMobileApprovalToBackgroundLane(approvalInput = {}) {
  const bgId = _mobileBackgroundSpawnApprovalId(approvalInput);
  if (!bgId) return null;
  const lane = _mobileBackgroundSpawnLanes()[bgId] || null;
  if (!lane) return null;
  const approval = _normalizeMobileApproval({
    ...approvalInput,
    bgId,
    backgroundId: bgId,
    visibleSessionId: lane.sessionId || approvalInput.visibleSessionId,
    spawnerSessionId: lane.sessionId || approvalInput.spawnerSessionId,
    backgroundSessionId: approvalInput.backgroundSessionId || approvalInput.bgSessionId || approvalInput.sourceSessionId || approvalInput.sessionId,
  });
  const status = String(approval.status || 'pending').toLowerCase();
  lane.approvalRequest = approval;
  if (status === 'pending') {
    lane.status = 'approval_required';
    lane.expanded = true;
  } else if (lane.status === 'approval_required') {
    lane.status = 'running';
  }
  lane.updatedAt = Date.now();
  return lane;
}

export function _getPendingApprovalsForSession(sessionId) {
  const sid = String(sessionId || __pmChat.activeSessionId || MOBILE_CHAT_SESSION_ID).trim();
  const out = new Map();
  const add = (approval) => {
    if (!approval || !approval.id || String(approval.status || 'pending') !== 'pending') return;
    if (_mobileApprovalVisibleSessionId(approval) !== sid) return;
    out.set(String(approval.id), approval);
  };
  (Array.isArray(__pmChat.pendingApprovals?.[sid]) ? __pmChat.pendingApprovals[sid] : []).forEach(add);
  Object.entries(__pmChat.pendingApprovals || {}).forEach(([key, list]) => {
    if (key === sid || !Array.isArray(list)) return;
    list.forEach(add);
  });
  return [...out.values()];
}

function _mobileApprovalSurfaceSessionId() {
  const voiceRoute = String(window.location?.hash || '').startsWith('#mobile/voice');
  return String(
    (voiceRoute ? __pmVoice?.targetSessionId : __pmChat.activeSessionId)
    || __pmChat.activeSessionId
    || __pmVoice?.targetSessionId
    || MOBILE_CHAT_SESSION_ID,
  ).trim() || MOBILE_CHAT_SESSION_ID;
}

export function _upsertMobilePendingApproval(approvalInput = {}) {
  const approval = _normalizeMobileApproval(approvalInput);
  if (!approval.id || _mobileApprovalWasRecentlyResolved(approval.id)) return false;
  const lane = _linkMobileApprovalToBackgroundLane(approval);
  const storedApproval = lane?.approvalRequest || approval;
  const sid = _mobileApprovalVisibleSessionId(storedApproval) || storedApproval.sessionId || __pmChat.activeSessionId || MOBILE_CHAT_SESSION_ID;
  if (!__pmChat.pendingApprovals) __pmChat.pendingApprovals = {};
  const list = Array.isArray(__pmChat.pendingApprovals[sid]) ? __pmChat.pendingApprovals[sid] : [];
  const idx = list.findIndex((item) => String(item?.id || '') === storedApproval.id);
  if (idx >= 0) list[idx] = { ...list[idx], ...storedApproval };
  else list.push(storedApproval);
  __pmChat.pendingApprovals[sid] = list;
  mobileChatRuntimeAdapter.upsertApproval(sid, storedApproval);
  return true;
}

export function _updateMobilePendingApproval(id, patch = {}) {
  const approvalId = String(id || '').trim();
  if (!approvalId || !__pmChat.pendingApprovals) return null;
  for (const [sid, list] of Object.entries(__pmChat.pendingApprovals)) {
    const idx = Array.isArray(list) ? list.findIndex((item) => String(item?.id || '') === approvalId) : -1;
    if (idx < 0) continue;
    list[idx] = _normalizeMobileApproval({ ...list[idx], ...patch, id: approvalId });
    const lane = _linkMobileApprovalToBackgroundLane(list[idx]);
    if (lane?.approvalRequest) list[idx] = lane.approvalRequest;
    __pmChat.pendingApprovals[sid] = list;
    mobileChatRuntimeAdapter.upsertApproval(sid, list[idx]);
    return list[idx];
  }
  return null;
}

const MOBILE_APPROVAL_RECENT_RESOLUTION_MS = 15000;
const mobileApprovalActionsInFlight = new Map();
const mobileApprovalResolvedAt = new Map();

function _mobileApprovalWasRecentlyResolved(id) {
  const approvalId = String(id || '').trim();
  if (!approvalId) return false;
  const resolvedAt = Number(mobileApprovalResolvedAt.get(approvalId) || 0);
  if (!resolvedAt) return false;
  if (Date.now() - resolvedAt <= MOBILE_APPROVAL_RECENT_RESOLUTION_MS) return true;
  mobileApprovalResolvedAt.delete(approvalId);
  return false;
}

let _mobileApprovalExpiryTimer = null;

function _tickMobileApprovalExpiry() {
  const nodes = document.querySelectorAll('[data-pm-approval-expires-at]');
  if (!nodes.length) {
    clearInterval(_mobileApprovalExpiryTimer);
    _mobileApprovalExpiryTimer = null;
    return;
  }
  nodes.forEach((node) => {
    const text = mobileApprovalExpiryText(Number(node.getAttribute('data-pm-approval-expires-at')));
    node.textContent = text;
    node.classList.toggle('expired', text === 'Expired');
  });
}

export function _ensureMobileApprovalExpiryTicker() {
  if (_mobileApprovalExpiryTimer) return;
  if (!document.querySelector('[data-pm-approval-expires-at]')) return;
  _mobileApprovalExpiryTimer = setInterval(_tickMobileApprovalExpiry, 1000);
}

function _wireMobileApprovalSlide(track) {
  const knob = track.querySelector('.pm-approval-slide-knob');
  if (!knob) return;
  let startX = 0;
  let max = 0;
  let x = 0;
  let dragging = false;
  const setX = (value) => {
    x = value;
    knob.style.transform = `translateX(${value}px)`;
    track.style.setProperty('--pm-slide-p', String(max ? value / max : 0));
  };
  const confirmSlide = async () => {
    track.classList.add('done');
    knob.textContent = '✓';
    try { pmHaptic?.(18); } catch {}
    const ok = await _resolveMobileApprovalButton(track);
    if (ok) return;
    track.classList.remove('done');
    knob.textContent = '→';
    setX(0);
  };
  // Pure decision (mobileApprovalSlideOutcome): cancel and lost capture never approve.
  const decide = (type, detail = 1) => {
    const outcome = mobileApprovalSlideOutcome({ type, x, max, detail, done: track.classList.contains('done'), dragging });
    dragging = false;
    if (outcome === 'approve') {
      knob.style.transition = '';
      setX(max);
      confirmSlide();
    } else if (outcome === 'reset') {
      knob.style.transition = '';
      setX(0);
    }
  };
  knob.addEventListener('pointerdown', (event) => {
    if (track.classList.contains('done')) return;
    startX = event.clientX;
    max = Math.max(0, track.clientWidth - knob.offsetWidth - 8);
    dragging = true;
    try { knob.setPointerCapture(event.pointerId); } catch {}
    knob.style.transition = 'none';
  });
  knob.addEventListener('pointermove', (event) => {
    if (!dragging) return;
    setX(Math.min(max, Math.max(0, event.clientX - startX)));
  });
  knob.addEventListener('pointerup', (event) => decide('pointerup', event.detail));
  knob.addEventListener('pointercancel', () => decide('pointercancel'));
  knob.addEventListener('lostpointercapture', () => decide('lostpointercapture'));
  // Keyboard / assistive-tech clicks arrive with detail === 0. A finger or mouse tap (detail >= 1) never approves.
  knob.addEventListener('click', (event) => decide('click', event.detail));
}

export function _wireMobileApprovalActionButton(button) {
  if (!button || button.dataset?.pmApprovalWired === '1') return;
  button.dataset.pmApprovalWired = '1';
  _ensureMobileApprovalExpiryTicker();
  // Slide tracks carry data-pm-approval-action="approve": they must never get the plain click handler.
  if (button.dataset?.pmApprovalSlide === '1') {
    _wireMobileApprovalSlide(button);
    return;
  }
  button.addEventListener('click', () => _resolveMobileApprovalButton(button));
}

export function _renderMobileApprovalSheet() {
  const activeSessionId = _mobileApprovalSurfaceSessionId();
  const pending = _getPendingApprovalsForSession(activeSessionId)
    .filter((approval) => {
      const id = String(approval?.id || '').trim();
      if (!id) return false;
      const selector = `[data-pm-approval-id="${_pmCssEscape(id)}"]`;
      return ![...document.querySelectorAll(selector)].some((node) => !node.closest('#pm-global-approval-host'));
    });
  let host = document.getElementById('pm-global-approval-host');
  if (!pending.length) {
    host?.remove();
    return;
  }
  if (!host) {
    host = document.createElement('div');
    host.id = 'pm-global-approval-host';
    document.body.appendChild(host);
  }
  const openTerminals = {};
  const approvalDetails = _captureMobileApprovalDetailsState(host);
  try {
    host.querySelectorAll('[data-process-approval-host][data-terminal-open="1"]').forEach((terminalHost) => {
      const approvalId = String(terminalHost.getAttribute('data-process-approval-host') || '').trim();
      if (!approvalId || !terminalHost.parentElement) return;
      const toggle = terminalHost.parentElement.querySelector?.('[data-pm-process-action="load-approval"]') || null;
      openTerminals[approvalId] = {
        host: terminalHost,
        toggleText: toggle?.textContent || 'Close terminal',
      };
    });
  } catch {}
  host.innerHTML = `<div class="pm-global-approval-backdrop"></div>
    <div class="pm-global-approval-sheet" role="dialog" aria-live="polite" aria-label="Approval required">
      ${pending.map((approval) => _renderMobileApprovalCard(approval)).join('')}
    </div>`;
  try {
    _restoreMobileApprovalDetailsState(host, approvalDetails);
    Object.entries(openTerminals).forEach(([approvalId, snapshot]) => {
      const nextHost = host.querySelector(`[data-process-approval-host="${_pmCssEscape(approvalId)}"]`);
      if (!nextHost || !snapshot?.host) return;
      nextHost.replaceWith(snapshot.host);
      snapshot.host.dataset.terminalOpen = '1';
      const toggle = snapshot.host.parentElement?.querySelector?.('[data-pm-process-action="load-approval"]');
      if (toggle) toggle.textContent = snapshot.toggleText || 'Close terminal';
    });
  } catch {}
  host.querySelectorAll('[data-pm-approval-action][data-pm-approval-id]').forEach(_wireMobileApprovalActionButton);
  _wireMobileProcessRunActions(host);
}

export function _captureMobileApprovalDetailsState(root) {
  const out = {};
  try {
    root?.querySelectorAll?.('[data-approval-id], [data-pm-approval-id]').forEach((card) => {
      const approvalId = String(card.getAttribute('data-approval-id') || card.getAttribute('data-pm-approval-id') || '').trim();
      if (!approvalId) return;
      card.querySelectorAll('details.pm-approval-technical').forEach((details) => {
        const label = String(details.querySelector('summary')?.textContent || '').trim();
        if (!label) return;
        out[`${approvalId}::${label}`] = details.open === true;
      });
    });
  } catch {}
  return out;
}

export function _restoreMobileApprovalDetailsState(root, map) {
  if (!map) return;
  try {
    root?.querySelectorAll?.('[data-approval-id], [data-pm-approval-id]').forEach((card) => {
      const approvalId = String(card.getAttribute('data-approval-id') || card.getAttribute('data-pm-approval-id') || '').trim();
      if (!approvalId) return;
      card.querySelectorAll('details.pm-approval-technical').forEach((details) => {
        const label = String(details.querySelector('summary')?.textContent || '').trim();
        const key = `${approvalId}::${label}`;
        if (!Object.prototype.hasOwnProperty.call(map, key)) return;
        if (map[key]) details.setAttribute('open', '');
        else details.removeAttribute('open');
      });
    });
  } catch {}
}

export async function _resolveMobileApprovalButton(button) {
  const id = String(button?.getAttribute?.('data-pm-approval-id') || '').trim();
  const action = String(button?.getAttribute?.('data-pm-approval-action') || '').trim();
  if (!id || !action) return false;
  if (mobileApprovalActionsInFlight.has(id)) {
    console.debug('[mobile approvals] duplicate action ignored', { id, action, reason: 'in_flight' });
    // Share the in-flight outcome so a second surface's slide doesn't snap back while it's pending.
    return mobileApprovalActionsInFlight.get(id);
  }
  if (_mobileApprovalWasRecentlyResolved(id)) {
    console.debug('[mobile approvals] stale action ignored', { id, action, reason: 'recently_resolved' });
    return true;
  }
  const approved = action === 'approve' || action === 'approve_session' || action === 'approve_always';
  const grantScope = action === 'approve_session' ? 'session' : action === 'approve_always' ? 'always' : '';
  const scope = button.closest('.pm-chat-approval, .pm-global-approval-sheet');
  scope?.querySelectorAll('button')?.forEach((btn) => { btn.disabled = true; });
  const request = (async () => {
    try {
      const result = approved ? await approveMobileApproval(id, grantScope) : await denyMobileApproval(id);
      mobileApprovalResolvedAt.set(id, Date.now());
      const updated = _updateMobilePendingApproval(id, { status: approved ? 'approved' : 'rejected' });
      pmToast(approved ? (grantScope === 'always' ? 'Always allowed' : grantScope === 'session' ? 'Allowed this session' : 'Approved') : 'Rejected', approved ? 'success' : 'info');
      const sid = _mobileApprovalVisibleSessionId(updated || result?.approval || { id }) || updated?.sessionId || updated?.sourceSessionId || __pmChat.activeSessionId;
      _renderMobileBackgroundSpawnDock(document.getElementById('pm-background-spawn-dock'), sid || __pmChat.activeSessionId);
      if (String(sid || '') === String(__pmChat.activeSessionId || '')) {
        const threadEl = document.getElementById('pm-chat-thread');
        const bodyEl = document.getElementById('pm-chat-body');
        if (threadEl) _flushThreadRender(threadEl, bodyEl, sid || 'chat');
      }
      _renderMobileApprovalSheet();
      if (approved) {
        setTimeout(() => {
          const host = document.querySelector(`[data-process-approval-host="${_pmCssEscape(id)}"]`);
          if (host) _pmLoadApprovalProcessRun(id, host).then(() => _wireMobileProcessRunActions(host)).catch(() => {});
        }, 100);
        const resumePrompt = String(result?.resumePrompt || '').trim();
        if (resumePrompt) {
          const resumeSid = String(result?.approval?.sessionId || updated?.sessionId || updated?.sourceSessionId || __pmChat.activeSessionId || '').trim();
          if (resumeSid) __pmChat.activeSessionId = resumeSid;
          if (typeof window.__pmMobileSendMessage === 'function') {
            setTimeout(() => window.__pmMobileSendMessage(resumePrompt, { fromApprovalResume: true }), 100);
          } else {
            const queue = _getMobileQueuedPrompts(resumeSid);
            queue.push(_makeMobileQueuedPrompt(resumePrompt));
            if (queue.length > PM_MOBILE_MAX_QUEUED_PROMPTS) queue.splice(0, queue.length - PM_MOBILE_MAX_QUEUED_PROMPTS);
            _renderMobileQueuedPromptsPanel(resumeSid);
            pmToast('Approval queued a resume message', 'info');
          }
        }
      }
      return true;
    } catch (err) {
      const message = String(err?.message || err || '').trim();
      const alreadyHandled = /approval(?:\s+is)?\s+already\s+(?:approved|rejected|resolved)|approval\s+could\s+not\s+be\s+resolved/i.test(message);
      if (alreadyHandled) {
        mobileApprovalResolvedAt.set(id, Date.now());
        await _reconcileMobilePendingApprovals({ retry: false }).catch(() => {});
        return true;
      }
      scope?.querySelectorAll('button')?.forEach((btn) => { btn.disabled = false; });
      pmToast(`Approval failed: ${message}`, 'error');
      return false;
    }
  })();
  mobileApprovalActionsInFlight.set(id, request);
  try {
    return await request;
  } finally {
    if (mobileApprovalActionsInFlight.get(id) === request) mobileApprovalActionsInFlight.delete(id);
  }
}

let _mobileApprovalReconcileInFlight = null;
let _mobileApprovalReconcileRetryTimer = null;
let _mobileApprovalReconcileFailures = 0;
let _mobileApprovalReconcileWarned = false;

function _replaceMobilePendingApprovals(approvals = []) {
  const pendingIds = new Set(
    (Array.isArray(approvals) ? approvals : [])
      .filter((approval) => String(approval?.status || 'pending').toLowerCase() === 'pending')
      .map((approval) => String(approval?.id || '').trim())
      .filter(Boolean),
  );
  Object.values(__pmChat.threads || {}).forEach((thread) => {
    (Array.isArray(thread) ? thread : []).forEach((message) => {
      const id = String(message?.approvalRequest?.id || '').trim();
      if (id && String(message.approvalRequest.status || 'pending').toLowerCase() === 'pending' && !pendingIds.has(id)) {
        message.approvalRequest = _normalizeMobileApproval({ ...message.approvalRequest, status: 'resolved' });
      }
    });
  });
  Object.values(_mobileBackgroundSpawnLanes()).forEach((lane) => {
    const id = String(lane?.approvalRequest?.id || '').trim();
    if (!id || pendingIds.has(id) || String(lane.approvalRequest.status || 'pending').toLowerCase() !== 'pending') return;
    lane.approvalRequest = _normalizeMobileApproval({ ...lane.approvalRequest, status: 'resolved' });
    if (lane.status === 'approval_required') lane.status = 'running';
  });
  __pmChat.pendingApprovals = {};
  (Array.isArray(approvals) ? approvals : []).forEach((approval) => {
    if (String(approval?.status || 'pending').toLowerCase() !== 'pending') return;
    _upsertMobilePendingApproval(approval);
  });
}

function _syncMobileApprovalSurfaces() {
  const sid = _mobileApprovalSurfaceSessionId();
  _renderMobileBackgroundSpawnDock(document.getElementById('pm-background-spawn-dock'), sid);
  const threadEl = document.getElementById('pm-chat-thread');
  if (threadEl) _flushThreadRender(threadEl, document.getElementById('pm-chat-body'), sid);
  _renderMobileApprovalSheet();
}

export async function _reconcileMobilePendingApprovals({ retry = true } = {}) {
  if (_mobileApprovalReconcileInFlight) return _mobileApprovalReconcileInFlight;
  const request = (async () => {
    try {
      const approvals = await loadMobileApprovals('pending');
      _replaceMobilePendingApprovals(approvals);
      _mobileApprovalReconcileFailures = 0;
      _mobileApprovalReconcileWarned = false;
      if (_mobileApprovalReconcileRetryTimer) clearTimeout(_mobileApprovalReconcileRetryTimer);
      _mobileApprovalReconcileRetryTimer = null;
      _syncMobileApprovalSurfaces();
      return approvals;
    } catch (err) {
      _mobileApprovalReconcileFailures += 1;
      console.warn('[mobile approvals] reconciliation failed:', err?.message || err);
      if (retry && getDeviceToken() && _mobileApprovalReconcileFailures < 4 && !_mobileApprovalReconcileRetryTimer) {
        const delay = [400, 1200, 3000][_mobileApprovalReconcileFailures - 1] || 3000;
        _mobileApprovalReconcileRetryTimer = setTimeout(() => {
          _mobileApprovalReconcileRetryTimer = null;
          _reconcileMobilePendingApprovals({ retry: true }).catch(() => {});
        }, delay);
      } else if (getDeviceToken() && _mobileApprovalReconcileFailures >= 4 && !_mobileApprovalReconcileWarned) {
        _mobileApprovalReconcileWarned = true;
        pmToast('Could not restore pending approvals. Reconnecting will retry.', 'warn');
      }
      throw err;
    }
  })();
  _mobileApprovalReconcileInFlight = request;
  try {
    return await request;
  } finally {
    if (_mobileApprovalReconcileInFlight === request) _mobileApprovalReconcileInFlight = null;
  }
}

export async function _approvalFromMobileEvent(msg = {}) {
  if (msg.approval && typeof msg.approval === 'object') return _normalizeMobileApproval(msg.approval, msg);
  const id = String(msg.approvalId || msg.id || '').trim();
  try {
    const list = await loadMobileApprovals('pending');
    const found = (Array.isArray(list) ? list : []).find((item) => String(item.id || '') === id);
    return found ? _normalizeMobileApproval(found, msg) : null;
  } catch {
    return _normalizeMobileApproval(msg);
  }
}

export function _installMobileApprovalBridge() {
  if (window.__pmMobileApprovalBridgeInstalled) return;
  const bus = window.wsEventBus || wsEventBus;
  if (!bus) return;
  window.__pmMobileApprovalBridgeInstalled = true;
  const showPending = async (msg) => {
    const approval = await _approvalFromMobileEvent(msg);
    if (!approval?.id || !_upsertMobilePendingApproval(approval)) return;
    const sid = _mobileApprovalVisibleSessionId(approval);
    _renderMobileBackgroundSpawnDock(document.getElementById('pm-background-spawn-dock'), sid || __pmChat.activeSessionId);
    if (String(sid) === String(__pmChat.activeSessionId || '')) {
      const threadEl = document.getElementById('pm-chat-thread');
      const bodyEl = document.getElementById('pm-chat-body');
      if (threadEl) _flushThreadRender(threadEl, bodyEl, sid || 'chat');
    }
    _renderMobileApprovalSheet();
  };
  bus.on('approval_created', showPending);
  bus.on('approval_updated', showPending);
  ['approval_approved', 'approval_executing', 'approval_executed', 'approval_denied', 'approval_expired', 'approval_failed'].forEach((eventName) => {
    bus.on(eventName, (msg = {}) => {
      const id = String(msg.approvalId || msg.id || msg.approval?.id || '').trim();
      if (!id) return;
      mobileApprovalResolvedAt.set(id, Date.now());
      const status = ['approval_approved', 'approval_executing', 'approval_executed'].includes(eventName) ? 'approved'
        : eventName === 'approval_denied' ? 'rejected'
          : eventName === 'approval_expired' ? 'expired'
            : 'failed';
      const updated = _updateMobilePendingApproval(id, { ...(msg.approval || {}), status });
      const sid = _mobileApprovalVisibleSessionId(updated || msg.approval || msg) || updated?.sessionId || updated?.sourceSessionId || msg.sessionId || '';
      _renderMobileBackgroundSpawnDock(document.getElementById('pm-background-spawn-dock'), sid || __pmChat.activeSessionId);
      if (String(sid) === String(__pmChat.activeSessionId || '')) {
        const threadEl = document.getElementById('pm-chat-thread');
        const bodyEl = document.getElementById('pm-chat-body');
        if (threadEl) _flushThreadRender(threadEl, bodyEl, sid || 'chat');
      }
      _renderMobileApprovalSheet();
    });
  });
  const reconcile = () => {
    if (!getDeviceToken()) return;
    _reconcileMobilePendingApprovals({ retry: true }).catch(() => {});
  };
  const reconcileWhenVisible = () => {
    if (document.visibilityState === 'visible') reconcile();
  };
  bus.on('ws:open', reconcile);
  window.addEventListener('online', reconcile);
  window.addEventListener('pageshow', reconcile);
  window.addEventListener('focus', reconcile);
  document.addEventListener('visibilitychange', reconcileWhenVisible);
  queueMicrotask(reconcile);
}
