// Telegram and other channel sessions in the sidebar.
import { wsEventBus } from '../../../ws.js';
import { syncActiveChat } from './session-switch.js';
import { createEmptyChatSession, getChatSessionById, isInternalChatSession } from './session-store.js';
import { applyStreamStateToWindow, makeEmptyStreamState, syncActiveSessionRunState } from '../stream/stream-state.js';
import { saveChatSessions } from './session-storage.js';
import { applyAutoSessionTitleOnce, isSessionTitleCommandMessage } from './session-titles.js';
import { renderChatMessages } from '../messages/timeline.js';

// ─── Sidebar Rendering - Channels/Skills ────────────────────────
// These are called from index.html's renderSessionsList() and setSidebarSegTab()
// Channels: delegates to existing _renderChannelsPanel in index.html
function renderChannelsList() {
  if (typeof window._renderChannelsPanel === 'function') {
    window._renderChannelsPanel();
  }
}
window.renderChannelsList = renderChannelsList;

function appendTelegramMessageToSession(sessionId, message) {
  const sid = String(sessionId || '').trim();
  if (!sid || !message || !message.role) return;
  const idx = (window.chatSessions || []).findIndex((s) => s.id === sid);
  if (idx < 0) return;
  const sess = window.chatSessions[idx];
  sess.history = Array.isArray(sess.history) ? sess.history : [];
  const next = {
    role: message.role === 'ai' ? 'assistant' : (message.role === 'assistant' ? 'assistant' : 'user'),
    content: String(message.content || ''),
    timestamp: Number(message.timestamp) || Date.now(),
    channel: 'telegram',
    channelLabel: 'telegram',
  };
  if (isSessionTitleCommandMessage(next)) return;
  const last = sess.history.length > 0 ? sess.history[sess.history.length - 1] : null;
  if (
    last
    && String(last.role || '') === String(next.role || '')
    && String(last.content || '') === String(next.content || '')
  ) {
    if (next.role === 'assistant') {
      delete window._sessionThinking[sid];
      sess.activeRun = false;
      sess.unread = true;
      window._sessionStreamState[sid] = makeEmptyStreamState();
      if (sid === window.activeChatSessionId) {
        syncActiveSessionRunState();
        applyStreamStateToWindow(sid);
        renderChatMessages();
      }
    }
    return;
  }
  sess.history.push(next);
  sess.updatedAt = Date.now();
  applyAutoSessionTitleOnce(sess, sess.history);
  if (next.role === 'assistant') {
    delete window._sessionThinking[sid];
    sess.activeRun = false;
    sess.unread = true;
    window._sessionStreamState[sid] = makeEmptyStreamState();
  }
  if (sid !== window.activeChatSessionId) sess.unread = true;
  if (sid === window.activeChatSessionId) {
    syncActiveSessionRunState();
    applyStreamStateToWindow(sid);
    renderChatMessages();
  }
}

export function inferChannelFromSessionId(sessionId, fallback = '') {
  const sid = String(sessionId || '');
  const fb = String(fallback || '').trim().toLowerCase();
  if (fb) return fb;
  if (sid.startsWith('telegram_')) return 'telegram';
  if (sid.startsWith('mobile_')) return 'mobile';
  if (sid.startsWith('discord_')) return 'discord';
  if (sid.startsWith('whatsapp_')) return 'whatsapp';
  if (sid.startsWith('cli_')) return 'terminal';
  if (/^(task_|cron_|brain_|auto_)/i.test(sid)) return 'system';
  return 'web';
}

export function ensureChannelChatSession(sessionId, options = {}) {
  const sid = String(sessionId || '').trim();
  if (!sid || isInternalChatSession({ id: sid })) return null;
  let sess = getChatSessionById(sid);
  const channel = inferChannelFromSessionId(sid, options.channel || options.source);
  if (!sess) {
    sess = {
      ...createEmptyChatSession(sid),
      title: options.title || (channel === 'web' ? 'New chat' : `${channel[0].toUpperCase()}${channel.slice(1)} chat`),
      source: channel !== 'web' ? channel : undefined,
      automated: channel !== 'web',
      unread: sid !== window.activeChatSessionId,
    };
    window.chatSessions = window.chatSessions || [];
    window.chatSessions.unshift(sess);
  }
  sess.history = Array.isArray(sess.history) ? sess.history : [];
  sess.processLog = Array.isArray(sess.processLog) ? sess.processLog : [];
  if (channel !== 'web') {
    sess.source = sess.source || channel;
    sess.automated = true;
  }
  return sess;
}

wsEventBus.on('telegram_message', (msg) => {
  const sid = String(msg?.sessionId || '').trim();
  if (!sid) return;
  const sessionExists = (window.chatSessions || []).some((s) => s.id === sid);
  if (!sessionExists) {
    window.chatSessions.push({
      id: sid,
      title: 'Telegram chat',
      history: [],
      processLog: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      automated: true,
      source: 'telegram_manual',
      unread: sid !== window.activeChatSessionId,
    });
  }
  appendTelegramMessageToSession(sid, msg.message);
  appendTelegramMessageToSession(sid, msg.responseMessage);
  saveChatSessions();
  if (typeof window.renderSessionsList === 'function') window.renderSessionsList();
  if (sid === window.activeChatSessionId) {
    syncActiveChat();
    renderChatMessages();
  }
});
