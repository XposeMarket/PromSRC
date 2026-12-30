// Approval cards: render, resolve and reconcile.
import { approvalReceipt, renderApprovalAsk } from '../../features/approvals/approval-ask.js';
import { askEsc } from '../../features/approvals/ask-card.js';
import { pmToast } from '../mobile-feedback.js';
import { MOBILE_CHAT_SESSION_ID, getDeviceToken, loadMobileApprovals, approveMobileApproval, denyMobileApproval } from '../mobile-api.js';
import { wsEventBus } from '../../ws.js';
import { __pmChat, _getMobileQueuedPrompts, _makeMobileQueuedPrompt, mobileChatRuntimeAdapter } from './state.js';
import { __pmVoice } from './voice/state.js';
import { PM_MOBILE_MAX_QUEUED_PROMPTS, _renderMobileQueuedPromptsPanel } from './steer.js';
import { _flushThreadRender, _mobileBackgroundSpawnId, _mobileBackgroundSpawnLanes, _renderMobileBackgroundSpawnDock } from './renderer-bridge.js';
import { _pmCssEscape } from './approval-copy.js';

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
    status: String(source.status || fallback.status || 'pending').toLowerCase(),
  };
}

/** One quiet line once it is answered; nothing while it still waits. */
export function _renderMobileApprovalReceipt(approvalInput = {}) {
  const approval = _normalizeMobileApproval(approvalInput);
  const receipt = approval.id && approval.status !== 'pending' && approvalReceipt(approval, approval.status);
  return receipt ? `<div class="ask-receipt" role="status" data-pm-approval-id="${askEsc(approval.id)}">${receipt}</div>` : '';
}

/** The waiting card. `boxed` is for places that are not the chat's message box. */
export function _renderMobileApprovalCard(approvalInput = {}, { boxed = false, count = '' } = {}) {
  const approval = _normalizeMobileApproval(approvalInput);
  if (!approval.id || approval.status !== 'pending') return _renderMobileApprovalReceipt(approvalInput);
  const mark = `data-pm-approval-id="${askEsc(approval.id)}"`;
  const card = renderApprovalAsk(approval, (action) => `data-pm-approval-action="${action === 'deny' ? 'reject' : action}" ${mark}`, { count, attrs: mark });
  return boxed ? `<div class="ask-box">${card}</div>` : card;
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

export function _wireMobileApprovalActionButton(button) {
  if (!button || button.dataset?.pmApprovalWired === '1') return;
  button.dataset.pmApprovalWired = '1';
  button.addEventListener('click', () => _resolveMobileApprovalButton(button));
}

/** For screens without a message box to take the place of, such as the voice page. */
export function _renderMobileApprovalSheet() {
  const docked = document.querySelector('#pm-mobile-question-popover:not([hidden]) .ask-approval');
  const pending = docked ? [] : _getPendingApprovalsForSession(_mobileApprovalSurfaceSessionId())
    .filter((approval) => ![...document.querySelectorAll(`[data-pm-approval-id="${_pmCssEscape(String(approval?.id || ''))}"]`)]
      .some((node) => !node.closest('#pm-global-approval-host')));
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
  const markup = `<div class="pm-global-approval-backdrop"></div>
    <div class="pm-global-approval-sheet" role="dialog" aria-live="polite" aria-label="Approval required">
      ${pending.map((approval) => _renderMobileApprovalCard(approval, { boxed: true })).join('')}
    </div>`;
  if (host.__askMarkup === markup) return;
  host.__askMarkup = markup;
  host.innerHTML = markup;
  host.querySelectorAll('[data-pm-approval-action][data-pm-approval-id]').forEach(_wireMobileApprovalActionButton);
}

export async function _resolveMobileApprovalButton(button) {
  const id = String(button?.getAttribute?.('data-pm-approval-id') || '').trim();
  const action = String(button?.getAttribute?.('data-pm-approval-action') || '').trim();
  if (!id || !action) return false;
  if (mobileApprovalActionsInFlight.has(id)) {
    console.debug('[mobile approvals] duplicate action ignored', { id, action, reason: 'in_flight' });
    return mobileApprovalActionsInFlight.get(id);
  }
  if (_mobileApprovalWasRecentlyResolved(id)) {
    console.debug('[mobile approvals] stale action ignored', { id, action, reason: 'recently_resolved' });
    return true;
  }
  const approved = action === 'approve' || action === 'approve_session' || action === 'approve_always';
  const grantScope = action === 'approve_session' ? 'session' : action === 'approve_always' ? 'always' : '';
  const scope = button.closest('.ask-card');
  scope?.querySelectorAll('button')?.forEach((btn) => { btn.disabled = true; });
  const request = (async () => {
    try {
      const result = approved ? await approveMobileApproval(id, grantScope) : await denyMobileApproval(id);
      mobileApprovalResolvedAt.set(id, Date.now());
      const updated = _updateMobilePendingApproval(id, { status: approved ? 'approved' : 'rejected' });
      pmToast(approved ? (grantScope === 'always' ? 'Always allowed' : grantScope === 'session' ? 'Allowed in this chat' : 'Allowed') : 'Denied', approved ? 'success' : 'info');
      const sid = _mobileApprovalVisibleSessionId(updated || result?.approval || { id }) || updated?.sessionId || updated?.sourceSessionId || __pmChat.activeSessionId;
      _renderMobileBackgroundSpawnDock(document.getElementById('pm-background-spawn-dock'), sid || __pmChat.activeSessionId);
      if (String(sid || '') === String(__pmChat.activeSessionId || '')) {
        const threadEl = document.getElementById('pm-chat-thread');
        const bodyEl = document.getElementById('pm-chat-body');
        if (threadEl) _flushThreadRender(threadEl, bodyEl, sid || 'chat');
      }
      _renderMobileApprovalSheet();
      if (approved) {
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
