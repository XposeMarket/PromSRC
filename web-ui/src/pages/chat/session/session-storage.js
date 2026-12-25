// Save sessions to local storage: sanitizing, quota handling, scheduling.
import { createSessionPersistenceScheduler } from '../../../features/chat/core/session-persistence-scheduler.js';
import { releaseBackgroundAgentWorkQuota } from '../../../background-agent-work.js';
import { CHAT_SESSIONS_KEY } from '../shared.js';
import { hasPersistableChatSessionContent, isInternalChatMessage } from './session-store.js';

function sanitizeBrowserCanvasStateForStorage(browserCanvasState) {
  if (!browserCanvasState || typeof browserCanvasState !== 'object') return browserCanvasState;
  const clean = { ...browserCanvasState };
  clean.frameBase64 = '';
  const registry = clean.browserSessions && typeof clean.browserSessions === 'object' && !Array.isArray(clean.browserSessions)
    ? clean.browserSessions
    : {};
  clean.browserSessions = Object.fromEntries(Object.entries(registry).map(([sessionId, record]) => {
    const next = record && typeof record === 'object' ? { ...record } : {};
    next.frameBase64 = '';
    return [sessionId, next];
  }));
  return clean;
}

function sanitizeChatSessionForStorage(session) {
  if (!session || typeof session !== 'object') return session;
  const history = Array.isArray(session.history)
    ? session.history
      .filter((msg) => !isInternalChatMessage(msg))
      .slice(-4)
      .map((msg) => {
        const next = sanitizeChatMessageForDurableStorage(msg);
        delete next.toolLog;
        delete next.processEntries;
        delete next.thinking;
        return next;
      })
    : [];
  return {
    ...session,
    history,
    processLog: [],
    creativeHistoryPast: [],
    creativeHistoryFuture: [],
    browserCanvasState: sanitizeBrowserCanvasStateForStorage(session.browserCanvasState),
  };
}

export function sanitizeAttachmentPreviewForDurableStorage(attachment) {
  if (!attachment || typeof attachment !== 'object') return attachment;
  const next = { ...attachment };
  const hasDurablePath = !!String(next.workspacePath || next.path || next.filePath || '').trim();
  if (hasDurablePath) {
    delete next.dataUrl;
    delete next.base64;
    delete next.file;
  }
  return next;
}

export function sanitizeChatMessageForDurableStorage(msg) {
  if (!msg || typeof msg !== 'object') return msg;
  const next = { ...msg };
  if (Array.isArray(next.attachmentPreviews)) {
    next.attachmentPreviews = next.attachmentPreviews.map(sanitizeAttachmentPreviewForDurableStorage);
  }
  return next;
}

/**
 * Old builds invented a local "Delivered update" chat for every delivery_send
 * from a task run or background worker. Those updates now live in the task's
 * Evidence tab (or the spawning chat), so the leftover stubs are dropped.
 */
export function isOrphanDeliveryStubSession(session) {
  return !!session
    && session.automated === true
    && String(session.title || '') === 'Delivered update'
    && /^(task_|background_)/.test(String(session.id || ''));
}

function sanitizeChatSessionsForStorage(sessions) {
  return Array.isArray(sessions)
    ? sessions.filter((session) => hasPersistableChatSessionContent(session) && !isOrphanDeliveryStubSession(session)).map((session) => sanitizeChatSessionForStorage(session))
    : [];
}

let lastSavedChatSessions = null;
// Full serialization that already went through the quota fallback ladder.
// Without it the same content re-ran full save -> compact -> minimal on every
// flush (a ~120 ms freeze every few seconds while the quota stayed full).
let lastQuotaLimitedChatSessions = null;
let quotaRetryAfter = 0;
const chatSessionsSaveScheduler = createSessionPersistenceScheduler({ save: saveChatSessions });
export function scheduleSaveChatSessions(options) { chatSessionsSaveScheduler.schedule(options); }
export function flushChatSessionsSave() { chatSessionsSaveScheduler.flush(); }
export function saveChatSessions() {
  const sanitized = sanitizeChatSessionsForStorage(window.chatSessions);
  let serialized = null;
  try {
    serialized = JSON.stringify(sanitized);
    if (serialized === lastSavedChatSessions || (serialized === lastQuotaLimitedChatSessions && Date.now() < quotaRetryAfter)) return;
    localStorage.setItem(CHAT_SESSIONS_KEY, serialized);
    lastSavedChatSessions = serialized;
    lastQuotaLimitedChatSessions = null;
  } catch (err) {
    if (err && (err.name === 'QuotaExceededError' || /quota/i.test(String(err.message || err)))) {
      lastQuotaLimitedChatSessions = serialized;
      quotaRetryAfter = Infinity; // A compact save is durable; only total failure needs another attempt.
      // The background-agent cache is rebuildable from the gateway; shrink it
      // before truncating the durable session index.
      if (serialized && releaseBackgroundAgentWorkQuota() > 0) {
        try {
          localStorage.setItem(CHAT_SESSIONS_KEY, serialized);
          lastSavedChatSessions = serialized;
          lastQuotaLimitedChatSessions = null;
          return;
        } catch {}
      }
      console.warn('[ChatPage] localStorage quota exceeded; saving compact session index without browser frames.');
      const compact = sanitized.map((session) => ({
        ...session,
        history: Array.isArray(session.history) ? session.history.slice(-24) : [],
        processLog: Array.isArray(session.processLog) ? session.processLog.slice(-80) : [],
        creativeCheckpoints: Array.isArray(session.creativeCheckpoints) ? session.creativeCheckpoints.slice(-6) : undefined,
      }));
      try {
        const compactSerialized = JSON.stringify(compact);
        localStorage.setItem(CHAT_SESSIONS_KEY, compactSerialized);
        lastSavedChatSessions = compactSerialized;
        // Fallback is durable only: never truncate the live session registry.
      } catch (fallbackErr) {
        console.warn('[ChatPage] compact session save also exceeded quota; saving minimal recent session index.', fallbackErr);
        const minimal = compact.slice(-8).map((session) => ({
          id: session.id,
          title: session.title,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
          unread: session.unread,
          automated: session.automated,
          history: Array.isArray(session.history) ? session.history.slice(-4) : [],
          processLog: [],
          browserCanvasState: null,
        }));
        try {
          const minimalSerialized = JSON.stringify(minimal);
          localStorage.setItem(CHAT_SESSIONS_KEY, minimalSerialized);
          lastSavedChatSessions = minimalSerialized;
          // Emergency index is durable only; leave live history intact.
        } catch (minimalErr) {
          quotaRetryAfter = Date.now() + 30_000; // Retry unchanged content on a later flush, not every tick.
          console.error('[ChatPage] unable to persist chat sessions after quota compaction; continuing without local persistence.', minimalErr);
        }
      }
      return;
    }
    throw err;
  }
}
window.saveChatSessions = saveChatSessions;
