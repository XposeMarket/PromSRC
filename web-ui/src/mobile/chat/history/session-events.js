// Gateway events that refresh or append to a session.
import { isMobileLocalDeliveryTarget, orderMobileTurnDeliveries } from '../../mobile-thread-order.js';
import { invalidateMobileDrawerSessions } from '../../mobile-shell.js';
import { pmToast } from '../../mobile-feedback.js';
import {
  MOBILE_CHAT_SESSION_ID, loadMobileChatSession, invalidateMobileChatSessionCache, markMobileChatSessionRead, loadMobileApprovals,
} from '../../mobile-api.js';
import { wsEventBus, wsSend } from '../../../ws.js';
import { __pmChat, _activeMobileThread, _nowTime } from '../state.js';
import { __pmRealtimeAgent, __pmVoice } from '../voice/state.js';
import { _rememberMobileSessionGoal } from '../goals.js';
import { _refreshMobileSourcesForSession } from '../sources.js';
import { _isMobileChatSessionVisibleToUser } from '../session-drafts.js';
import { _flushMobileThreadCacheSave } from '../thread-cache.js';
import { _readMobileActiveRun } from '../active-run.js';
import { _mobileHistoryHasGatewayRestartContinuity } from './server-mapping.js';
import { _mobileMessageCopyText } from '../messages/markdown.js';
import { _clearMobileLiveRunForSession, _mergeMobileSessionThreadWithLocal, _mobileHistoryPageIsPartial } from './merge.js';
import { _collectMessageMedia, _mergeMobileMediaIntoMessage, _mobileMediaKind, _normalizeMobileMedia } from '../messages/media.js';
import { _normalizeMobileApproval, _upsertMobilePendingApproval } from '../approvals.js';
import { _flushThreadRender, _renderMobileChatSessionNow } from '../renderer-bridge.js';
import { _mobileMediaKey, _requestMobileRealtimeAgentFinalSummary, _setOrbState } from '../voice/runtime-bridge.js';

async function _applyMobileHotRestartNotification(msg = {}) {
  const sid = String(msg.previousSessionId || msg.sessionId || '').trim();
  if (!sid) return;
  // `mobile_default` is an unsaved client-side draft slot, not a durable
  // conversation. Older clients used it as a restart target, which left a
  // server-side history full of restart confirmations. Never hydrate that
  // legacy history back into a fresh draft during reconnect.
  if (sid === MOBILE_CHAT_SESSION_ID) {
    if (msg.notificationId) {
      try { wsSend({ type: 'startup_notification_ack', notificationId: String(msg.notificationId), surface: 'mobile', sessionId: sid }); } catch {}
    }
    return;
  }
  const restartText = String(msg.text || '').trim();
  const isDevApply = String(msg.source || '').trim() === 'dev_apply';
  const localBeforeRefresh = Array.isArray(__pmChat.threads?.[sid]) ? __pmChat.threads[sid].slice() : [];
  const hasActiveTurn = localBeforeRefresh.some((item) => item?.role === 'ai' && item?.streaming === true)
    || !!__pmChat.activeRuns?.[sid]?.busy
    || !!_readMobileActiveRun(sid);
  // A coordinated dev_apply can publish its status while the same Prometheus
  // turn continues using tools. It is not a restart/turn-completion boundary.
  // Preserve that live turn so the durable status message is followed by the
  // still-streaming tool trace, like a second Prometheus message.
  const preserveActiveTurn = isDevApply && hasActiveTurn;
  if (!preserveActiveTurn) _clearMobileLiveRunForSession(sid);
  const session = await loadMobileChatSession(sid).catch(() => null);
  _rememberMobileSessionGoal(session, sid);
  try { window.__pmMobileGoalChanged?.(); } catch {}
  const history = Array.isArray(session?.history) ? session.history : [];
  const preserveRestartContinuity = !isDevApply
    && hasActiveTurn
    && _mobileHistoryHasGatewayRestartContinuity(history);
  const localThread = (preserveActiveTurn || preserveRestartContinuity)
    ? localBeforeRefresh
    : (__pmChat.threads?.[sid] || []);
  __pmChat.threads[sid] = _mergeMobileSessionThreadWithLocal(sid, history, localThread, {
    preserveLocalHistory: _mobileHistoryPageIsPartial(session, history) || preserveRestartContinuity,
  });
  const pendingApprovals = await loadMobileApprovals('pending').catch(() => []);
  for (const approval of Array.isArray(pendingApprovals) ? pendingApprovals : []) {
    const approvalSid = String(approval?.sessionId || approval?.sourceSessionId || '').trim();
    if (approvalSid && approvalSid !== sid) continue;
    _upsertMobilePendingApproval(approval);
    const exists = __pmChat.threads[sid].some((item) => String(item?.approvalRequest?.id || '') === String(approval.id || ''));
    if (!exists) {
      __pmChat.threads[sid].push({
        role: 'ai',
        timestamp: Date.now(),
        time: _nowTime(),
        body: { sender: 'Prometheus', text: '' },
        content: '',
        approvalRequest: _normalizeMobileApproval(approval),
      });
    }
  }
  const restartTextAlreadyVisible = restartText && __pmChat.threads[sid].some((item) => {
    const itemText = _mobileMessageCopyText(item);
    return itemText === restartText || itemText.includes(restartText);
  });
  if (!restartTextAlreadyVisible && restartText) {
    const statusMessage = {
      role: 'ai',
      timestamp: Date.now(),
      time: _nowTime(),
      body: { sender: 'Prometheus', text: restartText },
      content: restartText,
      _isRestartNotification: true,
    };
    const liveIndex = preserveActiveTurn
      ? __pmChat.threads[sid].findIndex((item) => item?.role === 'ai' && item?.streaming === true)
      : -1;
    if (liveIndex >= 0) __pmChat.threads[sid].splice(liveIndex, 0, statusMessage);
    else __pmChat.threads[sid].push(statusMessage);
  }
  // Only take over the chat view if the user is currently viewing that session
  // or a real (non-draft) session. Never override an intentional new-chat state —
  // the user pressed New Chat and shouldn't be yanked back to an old session.
  const _restartActiveSid = String(__pmChat.activeSessionId || '').trim();
  if (_restartActiveSid === sid) {
    __pmChat.activeSessionId = sid;
    _activeMobileThread();
    const threadEl = document.getElementById('pm-chat-thread');
    const bodyEl = document.getElementById('pm-chat-body');
    if (threadEl) _flushThreadRender(threadEl, bodyEl, sid);
    // A dev_apply status can arrive while the worker is still live even when
    // this tab lost its local run marker. The notification itself carries no
    // trace frames, so always reconcile the visible session after it.
    if (isDevApply) {
      try { window.__pmMobileRecoverActiveChatRun?.(sid, { source: 'dev_apply' }); } catch {}
    }
  }
  if (_isMobileChatSessionVisibleToUser(sid)) {
    markMobileChatSessionRead(sid, Date.now()).catch(() => {});
  }
  if (restartText && !preserveActiveTurn && __pmRealtimeAgent?.conn?.dc?.readyState === 'open') {
    const realtimeSid = String(__pmRealtimeAgent.conn.sessionId || __pmVoice?.targetSessionId || __pmChat.activeSessionId || '').trim();
    const shouldSpeakForSession = realtimeSid === sid || String(__pmVoice?.targetSessionId || '').trim() === sid;
    const notificationKey = String(msg.notificationId || `${sid}:${restartText.length}:${restartText.slice(0, 120)}`);
    if (shouldSpeakForSession && __pmRealtimeAgent.lastHotRestartSummaryKey !== notificationKey) {
      const spoke = _requestMobileRealtimeAgentFinalSummary(restartText);
      if (spoke) {
        __pmRealtimeAgent.lastHotRestartSummaryKey = notificationKey;
        _setOrbState('speaking');
        __pmVoice.setStatus?.('Speaking response', 'Realtime agent is summarizing the restart result');
      }
    }
  }
  if (msg.notificationId) {
    try { wsSend({ type: 'startup_notification_ack', notificationId: String(msg.notificationId), surface: 'mobile', sessionId: sid }); } catch {}
  }
}

// Live-update an open scheduled-task ("Automated: …") thread when a new run
// completes. Scheduled jobs now use one stable session per job (auto_<jobId>),
// so each run appends to the same thread. If the user is currently viewing that
// thread we refresh it in place; otherwise the list re-fetch on drawer open
// picks it up. We deliberately do NOT yank the user into the thread.
async function _applyMobileScheduledNotification(msg = {}) {
  const sid = String(msg.sessionId || '').trim();
  if (!sid || !/^auto_/i.test(sid)) return;
  invalidateMobileDrawerSessions('mobile');
  const session = await loadMobileChatSession(sid, { force: true }).catch(() => null);
  if (!session) return;
  const history = Array.isArray(session.history) ? session.history : [];
  const localThread = __pmChat.threads?.[sid] || [];
  __pmChat.threads[sid] = _mergeMobileSessionThreadWithLocal(sid, history, localThread, {
    preserveLocalHistory: _mobileHistoryPageIsPartial(session, history),
  });
  if (String(__pmChat.activeSessionId || '').trim() === sid) {
    _activeMobileThread();
    const threadEl = document.getElementById('pm-chat-thread');
    const bodyEl = document.getElementById('pm-chat-body');
    if (threadEl) _flushThreadRender(threadEl, bodyEl, sid);
    _refreshMobileSourcesForSession(sid);
    markMobileChatSessionRead(sid, Date.now()).catch(() => {});
  }
}

if (!window.__pmMobileSessionNotificationBridgeInstalled) {
  window.__pmMobileSessionNotificationBridgeInstalled = true;
  wsEventBus.on('session_notification', (msg = {}) => {
    if (['hot_restart', 'dev_apply'].includes(String(msg.source || ''))) {
      _applyMobileHotRestartNotification(msg).catch((err) => {
        pmToast(`Dev apply message sync failed: ${err?.message || err}`, 'error');
      });
    } else if (String(msg.source || '') === 'schedule') {
      _applyMobileScheduledNotification(msg).catch((err) => {
        console.warn('[mobile] scheduled notification sync failed:', err?.message || err);
      });
    }
  });
}

const _mobileSessionFreshnessTimers = new Map();

export function _scheduleMobileSessionFreshnessRefresh(sessionId, { delayMs = 180, attempt = 0 } = {}) {
  const sid = String(sessionId || '').trim();
  if (!sid || sid === MOBILE_CHAT_SESSION_ID) return;
  invalidateMobileChatSessionCache(sid);
  const prior = _mobileSessionFreshnessTimers.get(sid);
  if (prior) clearTimeout(prior);
  const timer = setTimeout(async () => {
    _mobileSessionFreshnessTimers.delete(sid);
    if (String(__pmChat.activeSessionId || '').trim() !== sid) return;
    const busy = !!(__pmChat.activeRuns?.[sid]?.busy || __pmChat.drawerRunSessionIds?.has?.(sid));
    const hasStreamingTurn = (__pmChat.threads?.[sid] || []).some((msg) => msg?.streaming === true);
    if (busy || hasStreamingTurn) {
      if (attempt < 30) {
        _scheduleMobileSessionFreshnessRefresh(sid, { delayMs: 1500, attempt: attempt + 1 });
      }
      return;
    }
    const session = await loadMobileChatSession(sid, { force: true }).catch(() => null);
    if (!session || String(__pmChat.activeSessionId || '').trim() !== sid) return;
    const history = Array.isArray(session.history) ? session.history : [];
    const localThread = Array.isArray(__pmChat.threads?.[sid]) ? __pmChat.threads[sid] : [];
    __pmChat.threads[sid] = _mergeMobileSessionThreadWithLocal(sid, history, localThread, {
      preserveLocalHistory: _mobileHistoryPageIsPartial(session, history),
    });
    __pmChat.thread = __pmChat.threads[sid];
    _renderMobileChatSessionNow(sid);
    _flushMobileThreadCacheSave(sid);
  }, Math.max(60, Number(delayMs) || 180));
  _mobileSessionFreshnessTimers.set(sid, timer);
}

if (typeof window !== 'undefined' && !window.__pmMobileSessionHistoryBridgeInstalled) {
  window.__pmMobileSessionHistoryBridgeInstalled = true;
  wsEventBus.on('session_history_changed', (msg = {}) => {
    const sid = String(msg.sessionId || '').trim();
    if (!sid) return;
    invalidateMobileChatSessionCache(sid);
    // The visual iframe already owns the latest local state. Its debounced
    // history persistence is acknowledged by the gateway, but must not cause
    // this client to fetch and rebuild the entire chat thread while the user
    // is dragging a control or interacting with the visual.
    if (String(msg.source || '').toLowerCase() === 'mobile_visual_state') return;
    if (String(__pmChat.activeSessionId || '').trim() === sid) {
      _scheduleMobileSessionFreshnessRefresh(sid);
    }
  });
}

if (typeof window !== 'undefined' && !window.__pmMobileSessionStateBridgeInstalled) {
  window.__pmMobileSessionStateBridgeInstalled = true;
  wsEventBus.on('session_state_changed', (msg = {}) => {
    const sid = String(msg.sessionId || msg.session?.id || '').trim();
    if (!sid) return;
    invalidateMobileDrawerSessions();
    invalidateMobileChatSessionCache(sid);
  });
  // Read/unread changed on another device: the drawer re-lists the shared marker.
  wsEventBus.on('session_read', () => invalidateMobileDrawerSessions());
  wsEventBus.on('auto_settle_run', (summary = {}) => {
    if (summary?.dryRun === true || summary?.reason !== 'scheduled') return;
    const settled = Number(summary?.settled || 0);
    if (settled <= 0) return;
    pmToast(`${settled} untouched chat${settled === 1 ? '' : 's'} moved to Settled Chats. You can reopen them there.`, 'info');
  });
}

export function _deliveryNotificationToMobileMedia(msg = {}) {
  const imageDataUrl = String(msg.imageDataUrl || '').trim();
  const attachmentPath = String(msg.attachmentPath || '').trim();
  if (!imageDataUrl && !attachmentPath) return null;
  const kind = imageDataUrl ? 'image' : _mobileMediaKind({ path: attachmentPath, name: msg.fileName });
  return _normalizeMobileMedia({
    kind,
    dataUrl: imageDataUrl,
    path: attachmentPath,
    name: String(msg.fileName || msg.caption || (imageDataUrl ? 'Delivered image.png' : attachmentPath.split(/[\\/]/).pop()) || 'Delivered file').trim(),
    mimeType: msg.mimeType || (imageDataUrl.match(/^data:([^;]+);/i)?.[1] || ''),
    gallery: kind === 'image' && Number(msg.batchCount || 0) > 1,
    deliveryBatchId: msg.batchId,
    deliveryBatchIndex: msg.batchIndex,
  });
}

function _refreshMobileDeliveryThread(sid) {
  if (String(__pmChat.activeSessionId || '') !== sid) return;
  _activeMobileThread();
  const threadEl = document.getElementById('pm-chat-thread');
  const bodyEl = document.getElementById('pm-chat-body');
  if (threadEl) _flushThreadRender(threadEl, bodyEl, sid);
}

function _appendMobileDeliveryNotification(msg = {}) {
  const sid = String(msg.sessionId || '').trim();
  // Unknown threads load from durable history; a partial cache suppresses loading and retry.
  if (!sid || !Object.hasOwn(__pmChat.threads, sid) || !Array.isArray(__pmChat.threads[sid])) return;
  const text = String(msg.text || msg.caption || '').trim();
  const media = _deliveryNotificationToMobileMedia(msg);
  const key = media ? _mobileMediaKey(media) : '';
  const batchId = String(msg.batchId || media?.deliveryBatchId || '').trim();
  if (batchId) {
    const batchTurn = __pmChat.threads[sid].find((item) => String(item?.deliveryBatchId || '').trim() === batchId);
    if (batchTurn) {
      const mediaExists = key && _collectMessageMedia(batchTurn).some((candidate) => _mobileMediaKey(candidate) === key);
      if (!mediaExists && media) _mergeMobileMediaIntoMessage(batchTurn, [media]);
      if (!_mobileMessageCopyText(batchTurn) && text) {
        batchTurn.body.text = text;
        batchTurn.content = text;
      }
      batchTurn.deliveryBatchCount = Math.max(Number(batchTurn.deliveryBatchCount || 0), Number(msg.batchCount || 0));
      _refreshMobileDeliveryThread(sid);
      return;
    }
  }
  const exists = __pmChat.threads[sid].some((item) => {
    if (key) return _collectMessageMedia(item).some((candidate) => _mobileMediaKey(candidate) === key);
    return !!text && _mobileMessageCopyText(item) === text;
  });
  if (exists) return;
  const turn = {
    role: 'ai',
    timestamp: Number(msg.timestamp || Date.now()),
    time: _nowTime(),
    body: { sender: 'Prometheus', text },
    content: text,
    source: String(msg.source || 'delivery'),
    channel: String(msg.target || 'mobile'),
    channelLabel: 'delivery',
    messageKind: 'delivery',
    // Same id the gateway writes to history, so a refresh merges, not dupes.
    messageId: batchId ? `delivery_${batchId}` : undefined,
    deliveryBatchId: batchId,
    deliveryBatchCount: Number(msg.batchCount || 0),
  };
  if (media) _mergeMobileMediaIntoMessage(turn, [media]);
  __pmChat.threads[sid].push(turn);
  orderMobileTurnDeliveries(__pmChat.threads[sid]);
  // Delivery notifications are session-scoped background updates. They may
  // refresh the thread already on screen, but must never select their session.
  // A tool finishing in chat A can emit a delivery while the user is composing
  // a new chat B; selecting A here would discard the user's navigation intent.
  _refreshMobileDeliveryThread(sid);
}

if (!window.__pmMobileDeliveryBridgeInstalled) {
  window.__pmMobileDeliveryBridgeInstalled = true;
  wsEventBus.on('delivery_notification', (msg = {}) => {
    // Session-scoped: a 'web'-labelled origin delivery still belongs in this
    // session's thread on the phone (the toast alone is not the delivery).
    if (!isMobileLocalDeliveryTarget(msg.target)) return;
    _appendMobileDeliveryNotification(msg);
  });
}
