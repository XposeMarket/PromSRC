// Gateway events for sessions, goals, notifications and coordination.
import { applyServerReadState } from '../../../features/chat/thread-attention.js';
import { showToast, bgtToast } from '../../../utils.js';
import { wsEventBus, wsSend } from '../../../ws.js';
import { upsertDesktopDeliveryRow } from '../../../features/chat/runtime/desktop-delivery-row.js';
import { addProcessEntry } from '../runtime.js';
import { restorePendingInlineQuestionsForSession } from '../approvals/questions.js';
import { syncActiveChat } from './session-switch.js';
import { createEmptyChatSession, getChatSessionById, setAgentSessionId } from './session-store.js';
import { clearLiveTurnStateForSession, getSessionStreamState, syncActiveSessionRunState } from '../stream/stream-state.js';
import { _loadSessionFromServer, mergeServerSessionSummaries } from './session-loading.js';
import { saveChatSessions } from './session-storage.js';
import { syncAssistantWorkTimer } from '../messages/work-timer.js';
import { renderChatMessages } from '../messages/timeline.js';
import { renderMainGoalStrip } from '../goals.js';
import { formatForwardedToolMessageForLog, renderProcessLog } from '../stream/process-log.js';
import { buildRestartProcessPacketMessage, reconcileChatHistoryAfterMerge } from './history-merge.js';
import { requestVoiceAgentRealtimeFinalSummaryWithRetry, voiceAgentRealtimeLastHotRestartSummaryKey } from '../voice/agent-session.js';
import { restorePendingInlineApprovalsForSession } from '../approvals/approvals.js';
import { _isMobileShellActive, _showChannelActivityToast, handleMainChatStreamEvent } from '../stream/main-stream.js';

// ─── WS Event Handlers (F5) ────────────────────────────────────

wsEventBus.on('boot_greeting', (msg) => {
  if (msg?.automatedSession && typeof window.upsertAutomatedSession === 'function') {
    window.upsertAutomatedSession(msg.automatedSession, { markUnread: true });
    showToast('Startup update available in a new chat');
    return;
  }
  // Backward-compatible fallback for older payloads without automatedSession.
  if (msg?.sessionId && msg?.text && typeof window.upsertAutomatedSession === 'function') {
    window.upsertAutomatedSession({
      id: msg.sessionId,
      title: msg.title || '🌅 Startup',
      history: [{ role: 'assistant', content: msg.text }],
      createdAt: Date.now(),
      automated: true,
    }, { markUnread: true });
    showToast('Startup update available in a new chat');
    return;
  }

  const bootSess = (window.chatSessions || []).find(s => s.id === window.activeChatSessionId);
  if (bootSess && (!bootSess.history || bootSess.history.length === 0)) {
    bootSess.history = [{ role: 'assistant', content: msg.text }];
    bootSess.updatedAt = Date.now();
    saveChatSessions();
    syncActiveChat();
    renderChatMessages();
  }
});


// Manual and automatic settling both change visibility only. Keep the local
// sidebar projection in sync without navigating away from an open chat.
wsEventBus.on('session_state_changed', (msg = {}) => {
  const session = msg?.session;
  if (!session?.id) return;
  mergeServerSessionSummaries([session]);
  saveChatSessions();
  if (typeof window.renderSessionsList === 'function') window.renderSessionsList();
});

wsEventBus.on('auto_settle_run', (summary = {}) => {
  if (summary?.dryRun === true || summary?.reason !== 'scheduled') return;
  const settled = Number(summary?.settled || 0);
  if (settled <= 0 || typeof showToast !== 'function') return;
  showToast('Chats auto-settled', `${settled} untouched chat${settled === 1 ? '' : 's'} moved to Settled Chats. You can reopen them there.`, 'info', 6500);
});

wsEventBus.on('main_chat_goal_updated', async (msg) => {
  const sid = String(msg?.sessionId || '').trim();
  if (!sid) return;
  const event = String(msg?.event || '');
  let sess = window.chatSessions.find(s => s.id === sid);
  if (!sess) {
    sess = createEmptyChatSession(sid);
    window.chatSessions.unshift(sess);
  }
  sess.mainChatGoal = msg.goal || null;
  sess.updatedAt = Date.now();
  if (sid === window.activeChatSessionId) {
    if (['runner_started', 'launch_accepted', 'turn_preparing', 'turn_started'].includes(event)) {
      window._sessionThinking[sid] = true;
      getSessionStreamState(sid).turnStartedAt = Date.now();
      syncActiveSessionRunState();
      if (typeof window.setButtonState === 'function') window.setButtonState(true);
      syncAssistantWorkTimer();
    }
    renderMainGoalStrip();
    if (['runner_stopped', 'runner_idle', 'runtime_failure', 'action:pause', 'action:clear', 'action:done'].includes(event)) {
      delete window._sessionThinking[sid];
      if (window._sessionAbortControllers) delete window._sessionAbortControllers[sid];
      syncActiveSessionRunState();
      if (typeof window.setButtonState === 'function') window.setButtonState(false);
      syncAssistantWorkTimer();
    }
    if (['judged', 'summarized', 'runner_idle', 'runner_stopped', 'runtime_failure'].includes(event)) {
      sess._needsServerLoad = true;
      await _loadSessionFromServer(sid);
      syncActiveChat();
    }
  } else {
    const becameUnread = !sess.unread;
    sess.unread = true;
    if (becameUnread) window.scheduleSessionListRefresh?.();
  }
  saveChatSessions();
});

wsEventBus.on('session_notification', async (msg) => {
  if (!msg) return;
  const appendToPreviousSession = async () => {
    const prevId = String(msg.previousSessionId || '').trim();
    const text = String(msg.text || '');
    if (!prevId || !text) return null;
    window.chatSessions = Array.isArray(window.chatSessions) ? window.chatSessions : [];
    let prev = window.chatSessions.find((s) => s.id === prevId);
    if (!prev) {
      prev = {
        id: prevId,
        title: msg.title || 'Restarted chat',
        history: [],
        processLog: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
        automated: false,
        source: String(msg.source || 'hot_restart'),
        unread: true,
      };
      window.chatSessions.unshift(prev);
    }
    if (['hot_restart', 'dev_apply'].includes(String(msg.source || ''))) {
      clearLiveTurnStateForSession(prevId);
      prev._needsServerLoad = true;
      await _loadSessionFromServer(prevId, { force: true });
      prev = window.chatSessions.find((s) => s.id === prevId) || prev;
      prev.history = reconcileChatHistoryAfterMerge(prev.history || []);
      clearLiveTurnStateForSession(prevId);
      await restorePendingInlineApprovalsForSession(prevId);
      await restorePendingInlineQuestionsForSession(prevId);
      prev = window.chatSessions.find((s) => s.id === prevId) || prev;
    }
    prev.history = Array.isArray(prev.history) ? prev.history : [];
    const packet = buildRestartProcessPacketMessage(prev);
    if (packet) {
      prev.history.push(packet);
    }
    const last = prev.history.length > 0 ? prev.history[prev.history.length - 1] : null;
    const alreadyHasText = prev.history.some((entry) => (
      String(entry?.role || '') === 'assistant'
      && String(entry?.content || '') === text
    ));
    if (!alreadyHasText && (!last || String(last.role || '') !== 'assistant' || String(last.content || '') !== text)) {
      prev.history.push({ role: 'assistant', content: text });
    }
    prev.updatedAt = Date.now();
    prev.unread = true;
    saveChatSessions();
    if (typeof window.renderSessionsList === 'function') window.renderSessionsList();
    if (window.activeChatSessionId === prevId) renderChatMessages();
    return prev;
  };
  const ack = () => {
    if (msg.notificationId) {
      wsSend({ type: 'startup_notification_ack', notificationId: String(msg.notificationId), surface: 'web', sessionId: String(msg.previousSessionId || msg.sessionId || '') });
    }
  };
  if (String(msg.source || '') === 'hot_restart') {
    const targetSessionId = String(msg.previousSessionId || msg.sessionId || '').trim();
    if (targetSessionId.startsWith('mobile_') || targetSessionId === 'mobile_default') return;
    const restored = await appendToPreviousSession();
    if (restored?.id) {
      const activeBeforeRestartNotice = String(window.activeChatSessionId || '').trim();
      const viewingRecoveredThread = activeBeforeRestartNotice === restored.id;
      restored.unread = !viewingRecoveredThread;
      saveChatSessions();
      if (typeof window.renderSessionsList === 'function') window.renderSessionsList();
      if (viewingRecoveredThread) {
        setAgentSessionId(restored.id);
        syncActiveChat();
        renderChatMessages();
      }
    }
    const restartText = String(msg.text || '').trim();
    const notificationKey = String(msg.notificationId || `${restored?.id || msg.previousSessionId || ''}:${restartText.length}:${restartText.slice(0, 120)}`);
    if (restartText && notificationKey !== voiceAgentRealtimeLastHotRestartSummaryKey) {
      requestVoiceAgentRealtimeFinalSummaryWithRetry(restartText, {
        key: notificationKey,
        sessionId: restored?.id || msg.previousSessionId || msg.sessionId,
      });
    }
    ack();
    return;
  }
  if (String(msg.source || '') === 'dev_apply') {
    const restored = await appendToPreviousSession();
    if (restored?.id) {
      const viewingAppliedThread = String(window.activeChatSessionId || '').trim() === restored.id;
      restored.unread = !viewingAppliedThread;
      saveChatSessions();
      if (typeof window.renderSessionsList === 'function') window.renderSessionsList();
      if (viewingAppliedThread) renderChatMessages();
    }
    bgtToast('Coordinated dev changes applied', String(msg.text || 'The shared web UI is live.').slice(0, 180));
    ack();
    return;
  }
  if (msg.automatedSession && typeof window.upsertAutomatedSession === 'function') {
    window.upsertAutomatedSession(msg.automatedSession, { markUnread: true });
    await appendToPreviousSession();
    const title = msg.automatedSession.title || msg.title || 'Automated session';
    bgtToast('💬 New automated session', String(title).slice(0, 100));
    ack();
    return;
  }

  // Backward-compatible fallback for additive session_notification payload.
  if (msg.sessionId && msg.text && typeof window.upsertAutomatedSession === 'function') {
    window.upsertAutomatedSession({
      id: msg.sessionId,
      title: msg.title || 'Automated session',
      history: [{ role: 'assistant', content: msg.text }],
      createdAt: Date.now(),
      automated: true,
      source: String(msg.source || ''),
    }, { markUnread: true });
    await appendToPreviousSession();
    ack();
  }
});

wsEventBus.on('delivery_notification', (msg) => {
  if (!msg) return;
  const sid = String(msg.sessionId || window.activeChatSessionId || '').trim();
  const text = String(msg.text || msg.caption || '').trim();
  const attachmentPath = String(msg.attachmentPath || '').trim();
  const fileName = String(msg.fileName || '').trim();
  if (!text && !attachmentPath) return;
  let sess = (window.chatSessions || []).find((s) => s.id === sid);
  const taskId = String(msg.taskId || '').trim();
  if (!sess && taskId) {
    // A task run's update lives in that task's Evidence tab (Tasks page), not
    // in an invented chat that nobody can trace back to the task.
    const taskTitle = String(msg.taskTitle || '').trim();
    if (typeof bgtToast === 'function') bgtToast(taskTitle ? `Update · ${taskTitle.slice(0, 60)}` : 'Task update', text || fileName || 'Saved to the task\'s Evidence tab');
    return;
  }
  if (!sess) {
    const firstLine = text.split('\n').map((line) => line.replace(/[#*_`>]/g, '').trim()).find(Boolean) || '';
    sess = {
      id: sid || `delivery_${Date.now()}`,
      title: String(msg.sessionTitle || '').trim() || (firstLine ? firstLine.slice(0, 60) : 'Delivered update'),
      history: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      source: String(msg.target || 'delivery'),
      automated: true,
    };
    window.chatSessions = window.chatSessions || [];
    window.chatSessions.unshift(sess);
  }
  // Paint the row the gateway already saved (same id, text and file path), and
  // fold batch items into one row. Never inline the image as a data URL: that
  // row could not merge with the durable one and was synced back to the server.
  if (!Array.isArray(sess.history)) sess.history = [];
  if (!upsertDesktopDeliveryRow(sess.history, msg)) return;
  sess.updatedAt = Date.now();
  if (sess.id !== window.activeChatSessionId) sess.unread = true;
  saveChatSessions();
  if (typeof window.renderSessionsList === 'function') window.renderSessionsList();
  if (sess.id === window.activeChatSessionId) renderChatMessages();
  if (typeof bgtToast === 'function') bgtToast('Delivered update', text || fileName || 'Screenshot delivered');
});
wsEventBus.on('session_activity', ({ sessionId, state } = {}) => {
  const sid = String(sessionId || '').trim();
  if (!sid || sid === window.activeChatSessionId) return;
  const sess = getChatSessionById(sid);
  if (!sess) return;
  const nextActiveRun = state !== 'done' && state !== 'error';
  if (sess.activeRun === nextActiveRun) return;
  sess.activeRun = nextActiveRun;
  if (typeof window.renderSessionsList === 'function') window.renderSessionsList();
});
// Read/unread from any device (phone, another window, this one's menu) updates the row live.
window.applySessionReadState = (sessionId, summary) => {
  if (!applyServerReadState(getChatSessionById(String(sessionId || '')), summary)) return;
  saveChatSessions();
  window.scheduleSessionListRefresh?.();
};
wsEventBus.on('session_read', (msg = {}) => window.applySessionReadState(msg.sessionId, msg));


// Internal-watch turns are server-originated and also carry a dedicated
// envelope. Consuming it as a normal stream frame makes progress visible even
// if a websocket client missed the parallel main_chat_stream_event broadcast.
wsEventBus.on('internal_watch_sse', (msg = {}) => {
  const event = String(msg.eventType || msg.event || '').trim();
  if (!event) return;
  handleMainChatStreamEvent({
    sessionId: msg.sessionId,
    streamId: msg.streamId,
    seq: msg.seq,
    at: msg.at,
    event,
    data: { ...msg, type: event, event },
  });
});

wsEventBus.on('dev_edit_coordination_updated', (msg = {}) => {
  const sid = String(msg.sessionId || '').trim();
  const session = Array.isArray(window.chatSessions)
    ? window.chatSessions.find((item) => String(item?.id || '') === sid)
    : null;
  if (session) {
    session.devEditCoordination = {
      phase: String(msg.phase || ''),
      role: String(msg.role || ''),
      batchId: String(msg.batchId || ''),
      blockers: Array.isArray(msg.blockers) ? msg.blockers : [],
      awakened: Array.isArray(msg.awakened) ? msg.awakened : [],
      updatedAt: Date.now(),
    };
    session.updatedAt = Date.now();
    saveChatSessions();
    if (typeof window.renderSessionsList === 'function') window.renderSessionsList();
  }
  const blockers = Array.isArray(msg.blockers) ? msg.blockers.length : 0;
  if (msg.role === 'waiting') {
    bgtToast('Dev edit verified', `Waiting for ${blockers || 'other'} coordinated edit${blockers === 1 ? '' : 's'} before one shared apply.`);
  } else if (msg.role === 'leader' && msg.batchId) {
    bgtToast('Applying coordinated dev edits', `Batch ${String(msg.batchId).slice(-12)} is building once for all ready threads.`);
  }
});

wsEventBus.on('task_notification', (msg) => {
  if (!msg.sessionId) return;
  const notifMessage = msg.message || '';
  const notifSessionId = msg.sessionId;
  const needsInput = ['needs_assistance', 'awaiting_user_input'].includes(msg.status);
  const notificationState = needsInput || /failed|error|needs[_\s-]?assistance/i.test(`${msg.status || ''} ${notifMessage}`) ? 'failed' : 'complete';
  if (notifSessionId !== window.activeChatSessionId && !_isMobileShellActive()) {
    _showChannelActivityToast(notifSessionId, 'Task', notifMessage || msg.taskTitle || 'A task finished.', {
      state: notificationState,
      title: notificationState === 'failed' ? 'Task needs attention' : 'Task complete',
    });
  }

  const sess = (window.chatSessions || []).find(s => s.id === notifSessionId);
  if (sess) {
    if (msg.taskTitle && (!sess.title || sess.title === 'New chat')) sess.title = msg.taskTitle;
    if (needsInput && !sess.needsYou) Object.assign(sess, { needsYou: true, attentionReason: 'task' });
    sess.history = sess.history || [];
    sess.history.push({ role: 'assistant', content: notifMessage });
    sess.updatedAt = Date.now();
    sess.unread = notifSessionId !== window.activeChatSessionId;
    saveChatSessions();
    if (typeof window.renderSessionsList === 'function') window.renderSessionsList();
    if (notifSessionId === window.activeChatSessionId) renderChatMessages();
    return;
  }

  if (notifSessionId === window.agentSessionId || notifSessionId === window.activeChatSessionId) {
    const activeSess = (window.chatSessions || []).find(s => s.id === window.activeChatSessionId);
    if (activeSess) {
      activeSess.history = activeSess.history || [];
      activeSess.history.push({ role: 'assistant', content: notifMessage });
      activeSess.updatedAt = Date.now();
      saveChatSessions();
      renderChatMessages();
      return;
    }
  }

  const taskTitle = msg.taskTitle || `Task — ${new Date().toLocaleTimeString()}`;
  const newSess = {
    id: notifSessionId, title: taskTitle,
    ...(needsInput ? { needsYou: true, attentionReason: 'task' } : {}),
    history: [{ role: 'assistant', content: notifMessage }],
    processLog: [], createdAt: Date.now(), updatedAt: Date.now(),
    automated: true, unread: true,
  };
  if (window.chatSessions) window.chatSessions.push(newSess);
  saveChatSessions();
  if (typeof window.renderSessionsList === 'function') window.renderSessionsList();
});

wsEventBus.on('coordinator_progress', (msg) => {
  const eventSessionId = String(msg.sessionId || '').trim();
  const activeSessionId = String(window.activeChatSessionId || '').trim();
  if (!eventSessionId || eventSessionId !== activeSessionId) return;
  const teamTag = msg.teamId ? ` [team:${msg.teamId}]` : '';
  addProcessEntry('info', `[coordinator${teamTag}] ${formatForwardedToolMessageForLog(msg.message).slice(0, 200)}`, { actor: 'Coordinator' });
  renderProcessLog();
});
