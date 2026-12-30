// Approval cards: render, update and resolve.
import { api } from '../../../api.js';
import { sendApproval } from '../../../features/approvals/owner-approval.js';
import { approvalAsk, approvalReceipt } from '../../../features/approvals/approval-ask.js';
import { renderDesktopApproval } from '../../../features/approvals/desktop-approval.js';
import { escHtml, showToast } from '../../../utils.js';
import { wsEventBus } from '../../../ws.js';
import { normalizeQuestionRecord } from '../../../features/chat/questions/question-model.js';
import { addProcessEntry, desktopChatRuntime, desktopQuestionController } from '../runtime.js';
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
  const normalized = {
    id,
    sessionId,
    toolName,
    approvalKind,
    action,
    command,
    reason: String(record.reason || fallback.reason || record.summary || fallback.summary || '').trim(),
    toolArgs: record.toolArgs || fallback.toolArgs || null,
    summary: String(record.summary || fallback.summary || action || '').trim(),
    riskScore: Number.isFinite(Number(record.riskScore)) ? Number(record.riskScore) : Number(fallback.riskScore || 0),
    affectedSystems: Array.isArray(record.affectedSystems) ? record.affectedSystems : (Array.isArray(fallback.affectedSystems) ? fallback.affectedSystems : []),
    scopedAction: String(record.scopedAction || fallback.scopedAction || '').trim(),
    scopedTarget: String(record.scopedTarget || fallback.scopedTarget || '').trim(),
    commandBoundary: record.commandBoundary || fallback.commandBoundary || null,
    pathAccess: record.pathAccess || fallback.pathAccess || null,
    devSourceEdit: record.devSourceEdit || fallback.devSourceEdit || null,
    devApplyLive: record.devApplyLive || fallback.devApplyLive || null,
    finalAction: record.finalAction || fallback.finalAction || null,
    contentReview: record.contentReview || fallback.contentReview || null,
    remoteComputer: record.remoteComputer || fallback.remoteComputer || null,
    oneShot: record.oneShot === true || fallback.oneShot === true || approvalKind === 'elevated_command' || isDevSource || isFinalAction,
    status: status || 'pending',
    resolvedAt: String(record.resolvedAt || fallback.resolvedAt || '').trim(),
  };
  return { ...normalized, title: approvalAsk(normalized).title };
}

// Resolved approvals behave like mobile: a short receipt that fades, then the
// row is gone from the conversation.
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

function renderResolvedApprovalReceipt(approval) {
  const resolvedAt = desktopApprovalResolvedTimestamp(approval);
  const remaining = resolvedAt ? DESKTOP_APPROVAL_RESOLVED_LINGER_MS - (Date.now() - resolvedAt) : 0;
  const receipt = remaining > 0 && approvalReceipt(approval, approval.status);
  if (!receipt) return '';
  const delay = Math.max(0, remaining - DESKTOP_APPROVAL_RECEIPT_FADE_MS);
  return `<div class="ask-receipt" data-approval-id="${escHtml(approval.id)}" style="animation-delay:${delay}ms" role="status">${receipt}</div>`;
}

/** The approvals waiting in one chat, oldest first. */
export function pendingApprovalsForSession(sessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid) return [];
  const found = new Map();
  for (const item of [...(getChatSessionById(sid)?.history || []).map((msg) => msg?.approvalRequest), ...(getSessionStreamState(sid)?.pendingApprovals || [])]) {
    if (item?.id && String(item.status || 'pending').toLowerCase() === 'pending' && !desktopApprovalResolvedAt.has(item.id)) found.set(item.id, item);
  }
  return [...found.values()];
}

/** The waiting card. The active chat shows it above the message box; other places pass `boxed`. */
export function renderInlineApprovalRequest(item, options = {}) {
  return item?.id ? renderDesktopApproval(normalizeChatApprovalRecord(item), options) : '';
}

/** An approval inside a conversation: a receipt once answered, or a boxed card in a chat that has no message box dock. */
export function renderTimelineApproval(item, docked = true) {
  if (!item?.id) return '';
  const approval = normalizeChatApprovalRecord(item);
  if (approval.status === 'pending') return docked ? '' : renderInlineApprovalRequest(item, { boxed: true });
  return item.receiptDone === true ? '' : renderResolvedApprovalReceipt(approval);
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

export function renderStreamingApprovals(items = [], docked = true) {
  const visible = (Array.isArray(items) ? items : []).filter((item) => item && item.id);
  if (!visible.length) return '';
  const html = visible.map((item) => renderTimelineApproval(item, docked)).join('');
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
  const buttons = [...document.querySelectorAll('.ask-approval[data-approval-id]')].filter((card) => card.dataset.approvalId === String(id))
    .flatMap((card) => [...card.querySelectorAll('[onclick]')]);
  buttons.forEach((button) => { button.disabled = true; });
  const result = await resolveSessionApproval(id, action, endpoint, grantScope);
  buttons.forEach((button) => { button.disabled = false; });
  if (result?.ok) {
    const approved = action !== 'deny';
    updateInlineApprovalStatusFromEvent({ approvalId: id, sessionId: window.activeChatSessionId }, approved ? 'approved' : 'rejected');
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
  // The cards themselves live in the chat; this only keeps the count.
  const badge = document.getElementById('session-approvals-badge');
  if (!badge) return;
  const currentSessionId = String(window.activeChatSessionId || '').trim();
  try {
    const [approvalData, proposalData, questionData] = await Promise.all([
      api('/api/approvals?status=pending').catch(() => ({ approvals: [] })),
      api(`/api/proposals?status=pending&sessionId=${encodeURIComponent(currentSessionId)}`).catch(() => ({ proposals: [] })),
      api(`/api/questions?status=pending&sessionId=${encodeURIComponent(currentSessionId)}`).catch(() => ({ questions: [] })),
    ]);
    const approvalItems = (approvalData.approvals || [])
      .filter((a) => String(a.sourceSessionId || a.sessionId || '').trim() === currentSessionId)
      .map((a) => normalizeChatApprovalRecord(a));
    const proposalItems = (proposalData.proposals || [])
      .filter((p) => String(p.sourceSessionId || p.sessionId || '').trim() === currentSessionId);
    const questionItems = (questionData.questions || [])
      .filter((q) => String(q.sourceSessionId || q.sessionId || '').trim() === currentSessionId)
      .map((q) => normalizeQuestionRecord(q));
    const waiting = questionItems.length + approvalItems.length + proposalItems.length;
    const runtime = desktopChatRuntime(currentSessionId);
    approvalItems.forEach((item) => { try { runtime?.upsertApproval(item); } catch {} });
    questionItems.forEach((item) => {
      try { desktopQuestionController.upsert(item, { projectLegacy: false }); } catch {}
    });
    badge.style.display = waiting ? 'inline-block' : 'none';
    badge.textContent = String(waiting);
  } catch (err) {
    console.warn('[ChatPage] could not count pending actions:', err);
  }
}

export async function resolveSessionApproval(id, action, endpoint, grantScope = '') {
  try {
    const result = await sendApproval(endpoint, JSON.stringify(grantScope ? { grantScope } : {}));
    await loadSessionApprovals({ force: true });
    if (window.currentMode === 'proposals' && typeof window.loadProposals === 'function') window.loadProposals();
    if (window.currentMode === 'approvals' && typeof window.loadApprovals === 'function') window.loadApprovals();
    if (typeof window.checkPendingProposalsBadge === 'function') window.checkPendingProposalsBadge();
    const label = action === 'deny' ? 'Denied' : grantScope === 'always' ? 'Always allowed' : grantScope === 'session' ? 'Allowed in this chat' : 'Allowed';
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
