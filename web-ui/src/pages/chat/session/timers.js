// Timer messages and events in chat.
import { wsEventBus } from '../../../ws.js';
import { syncActiveChat } from './session-switch.js';
import { realtimeVoiceRepliesEnabled } from '../voice/settings.js';
import { saveChatSessions } from './session-storage.js';
import { applyAutoSessionTitleOnce } from './session-titles.js';
import { renderChatMessages } from '../messages/timeline.js';
import { voiceRepliesEnabled } from '../voice/dictation.js';
import { formatToolCallForLog, renderProcessLog } from '../stream/process-log.js';
import { chatResourcesState, loadChatResources } from '../sources/source-panel.js';
import { speakAssistantReply } from '../voice/speech-output.js';

function appendTimerMessageToSession(sessionId, message) {
  const sid = String(sessionId || '').trim();
  if (!sid || !message || !message.role) return;
  let sess = (window.chatSessions || []).find((s) => s.id === sid);
  if (!sess) {
    sess = {
      id: sid,
      title: 'Timer chat',
      history: [],
      processLog: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      unread: sid !== window.activeChatSessionId,
    };
    window.chatSessions.push(sess);
  }
  sess.history = Array.isArray(sess.history) ? sess.history : [];
  const next = {
    role: message.role === 'ai' ? 'assistant' : (message.role === 'assistant' ? 'assistant' : 'user'),
    content: String(message.content || ''),
    timestamp: Number(message.timestamp) || Date.now(),
    channel: 'system',
    channelLabel: 'timer',
  };
  const last = sess.history.length > 0 ? sess.history[sess.history.length - 1] : null;
  if (
    last
    && String(last.role || '') === String(next.role || '')
    && String(last.content || '') === String(next.content || '')
    && String(last.channelLabel || '').toLowerCase() === 'timer'
  ) {
    return;
  }
  sess.history.push(next);
  sess.updatedAt = Date.now();
  applyAutoSessionTitleOnce(sess, sess.history);
  if (sid !== window.activeChatSessionId) sess.unread = true;
  saveChatSessions();
  if (typeof window.renderSessionsList === 'function') window.renderSessionsList();
  if (sid === window.activeChatSessionId) {
  syncActiveChat();
  if (chatResourcesState.open) loadChatResources({ sessionId: sid });
    renderChatMessages();
  }
}

function appendTimerProcessEntry(sessionId, type, content) {
  const sid = String(sessionId || '').trim();
  const text = String(content || '').trim();
  if (!sid || !text) return;
  const sess = (window.chatSessions || []).find((s) => s.id === sid);
  if (!sess) return;
  sess.processLog = Array.isArray(sess.processLog) ? sess.processLog : [];
  sess.processLog.push({
    type,
    content: text,
    timestamp: Date.now(),
    actor: 'Timer',
  });
  sess.updatedAt = Date.now();
  saveChatSessions();
  if (sid === window.activeChatSessionId) {
    syncActiveChat();
    renderProcessLog();
  }
}

wsEventBus.on('timer_created', (msg) => {
  const timer = msg?.timer || {};
  const sid = String(msg?.sessionId || timer.sessionId || '').trim();
  const due = timer.dueAt ? new Date(timer.dueAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'later';
  appendTimerProcessEntry(sid, 'info', `Timer set: ${String(timer.label || timer.id || 'timer')} at ${due}.`);
});

wsEventBus.on('timer_waiting', (msg) => {
  const timer = msg?.timer || {};
  const sid = String(msg?.sessionId || timer.sessionId || '').trim();
  const label = String(timer.label || timer.id || 'timer');
  appendTimerProcessEntry(sid, 'info', msg?.reason === 'turn_ended_before_reading_timer'
    ? `Timer ${label}: the turn ended before reading it, so it runs on its own next.`
    : `Timer due and waiting for the current turn: ${label}.`);
});

wsEventBus.on('timer_cancelled', (msg) => {
  const timer = msg?.timer || {};
  const sid = String(msg?.sessionId || timer.sessionId || '').trim();
  appendTimerProcessEntry(sid, 'info', `Timer cancelled: ${String(timer.label || timer.id || 'timer')}.`);
});

wsEventBus.on('timer_fired', (msg) => {
  const sid = String(msg?.sessionId || msg?.timer?.sessionId || '').trim();
  const label = String(msg?.timer?.label || msg?.timerId || 'timer');
  const delivery = String(msg?.delivery || '');
  appendTimerProcessEntry(sid, 'info', delivery === 'live_steer'
    ? `Timer fired: ${label}. Added to the turn already running.`
    : delivery === 'notify'
      ? `Reminder: ${label}.`
      : `Timer fired: ${label}.`);
});

wsEventBus.on('timer_sse', (msg) => {
  const sid = String(msg?.sessionId || '').trim();
  const eventType = String(msg?.eventType || '').trim();
  if (eventType === 'tool_call') {
    appendTimerProcessEntry(sid, 'tool', `Timer: ${formatToolCallForLog(String(msg.action || msg.name || 'tool'), msg.args || {}, null)}`);
  } else if (eventType === 'tool_result') {
    appendTimerProcessEntry(sid, 'info', `Timer result: ${String(msg.result || '').slice(0, 160)}`);
  } else if (eventType === 'info' && msg.message) {
    appendTimerProcessEntry(sid, 'info', String(msg.message).slice(0, 220));
  }
});

wsEventBus.on('timer_done', (msg) => {
  const sid = String(msg?.sessionId || msg?.timer?.sessionId || '').trim();
  appendTimerMessageToSession(sid, msg?.message);
  const doneLabel = String(msg?.timer?.label || msg?.timerId || 'timer');
  appendTimerProcessEntry(sid, 'info', String(msg?.delivery || '') === 'live_steer'
    ? `Timer read by the running turn: ${doneLabel}.`
    : `Timer complete: ${doneLabel}.`);
  if (msg?.voiceIfActive === true && sid && sid === window.activeChatSessionId) {
    const text = String(msg?.result || msg?.message?.content || '').trim();
    if (text && (realtimeVoiceRepliesEnabled || voiceRepliesEnabled)) {
      speakAssistantReply(text).catch((err) => {
        console.warn('[timer voice] failed to speak timer result:', err?.message || err);
      });
    }
  }
});

wsEventBus.on('timer_failed', (msg) => {
  const sid = String(msg?.sessionId || msg?.timer?.sessionId || '').trim();
  appendTimerMessageToSession(sid, msg?.message);
  appendTimerProcessEntry(sid, 'warn', `Timer failed: ${String(msg?.error || '').slice(0, 220)}`);
});
