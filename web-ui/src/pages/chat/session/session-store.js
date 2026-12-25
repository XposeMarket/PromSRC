// Look up, create and persist chat session records.
import { ACTIVE_CHAT_SESSION_KEY, AGENT_SESSION_KEY } from '../shared.js';
import { chatPerformanceRuntime, syncDesktopChatRuntime } from '../runtime.js';
import { syncActiveChat, syncDesktopComposerDraft } from './session-switch.js';
import { isSessionVisibleInChatSurface } from './side-chat.js';
import { scheduleChatContextWindowRefresh } from '../context-window.js';
import { isSessionThinking, resetSessionStreamState, syncActiveSessionRunState } from '../stream/stream-state.js';
import { updateQueuedPromptUI } from '../composer/queued-prompts.js';
import { restoreBrowserCanvasSessionState } from '../browser/session.js';
import { scheduleSaveChatSessions } from './session-storage.js';
import { applyAutoSessionTitleOnce } from './session-titles.js';
import { renderChatMessages } from '../messages/timeline.js';
import { renderMainGoalStrip } from '../goals.js';
import { patchStreamingChatBubble } from '../stream/live-trace-dom.js';
import { normalizeDeclaredRuntimeProgressState } from '../progress-panel.js';

export function generateSessionId() {
  return (crypto?.randomUUID?.() || ('sess_' + Math.random().toString(36).slice(2)));
}

function rememberActiveChatSessionId(id) {
  const sid = String(id || '').trim();
  if (!sid) return '';
  try { localStorage.setItem(ACTIVE_CHAT_SESSION_KEY, sid); } catch {}
  return sid;
}
export function recallActiveChatSessionId() {
  try {
    return String(
      localStorage.getItem(ACTIVE_CHAT_SESSION_KEY)
        || localStorage.getItem(AGENT_SESSION_KEY)
        || ''
    ).trim();
  } catch {
    return '';
  }
}
export function setAgentSessionId(id, options = {}) {
  const next = String(id || '').trim() || generateSessionId();
  window.agentSessionId = next;
  // An empty draft must not overwrite the remembered "last chat". Otherwise one
  // startup that fell back to a draft (gateway still warming up, summaries
  // timed out) permanently replaced the real last chat with a blank id, and
  // every later launch/refresh opened an empty New chat.
  if (options.remember === false) return next;
  try { localStorage.setItem(AGENT_SESSION_KEY, next); } catch {}
  rememberActiveChatSessionId(next);
  return next;
}

export function getChatSessionById(id) {
  return window.chatSessions.find(s => s.id === id) || null;
}

export function getActiveChatSessionRecord() {
  return (window.chatSessions || []).find(s => s.id === window.activeChatSessionId) || null;
}

function getChatMessageTimestamp(msg) {
  const ts = Number(msg?.timestamp || 0);
  return Number.isFinite(ts) && ts > 0 ? ts : 0;
}

export function getSessionLastMessageAt(session) {
  const explicit = Number(session?.lastMessageAt || 0);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const history = Array.isArray(session?.history) ? session.history : [];
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i];
    const role = String(msg?.role || '').toLowerCase();
    if (role !== 'user' && role !== 'assistant' && role !== 'ai') continue;
    const content = String(msg?.content || '').trim();
    if (!content || isInternalChatMessage(msg)) continue;
    const ts = getChatMessageTimestamp(msg);
    if (ts > 0) return ts;
  }
  return Number(session?.createdAt || session?.updatedAt || session?.lastActiveAt || 0) || 0;
}

export function createEmptyChatSession(id = generateSessionId()) {
  const now = Date.now();
  return {
    id,
    title: 'New chat',
    autoTitleLocked: false,
    channel: 'web',
    source: 'web',
    voiceRoom: null,
    history: [],
    processLog: [],
    creativeMode: null,
    canvasProjectRoot: null,
    canvasProjectLabel: null,
    canvasProjectLink: null,
    creativeSceneDoc: null,
    creativeSelectedId: null,
    creativeTimelineMs: 0,
    creativeHistoryPast: [],
    creativeHistoryFuture: [],
    creativeHtmlMotionClip: null,
    creativeComposition: null,
    mainChatGoal: null,
    mainChatGoalHistory: [],
    createdAt: now,
    updatedAt: now,
    lastMessageAt: 0,
  };
}

export function hasPersistableChatSessionContent(session) {
  if (!session || typeof session !== 'object') return false;
  if (session._needsServerLoad || session.automated) return true;
  if (session.source && session.source !== 'web') return true;
  if (Array.isArray(session.history) && session.history.length > 0) return true;
  if (Array.isArray(session.processLog) && session.processLog.length > 0) return true;
  return false;
}

export function ensureActiveChatSessionExists() {
  let id = String(window.activeChatSessionId || '').trim();
  if (!id) {
    id = generateSessionId();
    window.activeChatSessionId = id;
    setAgentSessionId(id);
  }
  let sess = getChatSessionById(id);
  if (!sess) {
    sess = createEmptyChatSession(id);
    window.chatSessions.unshift(sess);
  }
  return sess;
}

export function setDraftChatSession(id = generateSessionId()) {
  const nextId = String(id || '').trim() || generateSessionId();
  window.activeChatSessionId = nextId;
  syncDesktopComposerDraft();
  setAgentSessionId(nextId, { remember: false });
  // A draft is a new browser scope as well as a new message scope. Clear the
  // previous chat's registry before rendering the empty chat surface.
  restoreBrowserCanvasSessionState(null);
  window.chatHistory = [];
  window.processLogEntries = [];
  window.currentCreativeMode = null;
  window.runtimeProgressState = null;
  if (typeof resetSessionStreamState === 'function') resetSessionStreamState(nextId);
  // A fresh draft must not inherit the previous chat's presentation state.
  // In particular, `window.isThinking` is a compatibility mirror that may
  // still describe a background chat which is streaming.
  const draftIsThinking = syncActiveSessionRunState();
  if (typeof window.setButtonState === 'function') window.setButtonState(draftIsThinking);
  // The goal strip and the busy composer copy ("Prom is working. Enter steers
  // it in...") are composer chrome owned by the previous chat. A draft never
  // runs through syncActiveChat, so re-render both for the empty session.
  try { renderMainGoalStrip(); } catch {}
  try { updateQueuedPromptUI(); } catch {}
  return nextId;
}

export function isAssistantLikeMessage(msg) {
  return msg?.role === 'ai' || msg?.role === 'assistant';
}

export function isInternalChatSession(session) {
  return /^(brain_thought_|brain_dream_|brain_dream_cleanup_|subagent_chat_|task_recovery_|task_resume_brief_)/i.test(String(session?.id || ''));
}

export function isInternalChatMessage(msg) {
  const text = String(msg?.content || '').trim();
  const label = String(msg?.channelLabel || msg?.channel || '').toLowerCase();
  return label === 'internal_watch'
    || /^\[Internal watch\b/i.test(text)
    || /^\[BACKGROUND_TASK_RESULT\b/i.test(text)
    || /^Restart Context Packet\b/i.test(text);
}
window.isInternalChatMessage = isInternalChatMessage;

function syncSessionSidebarSummary(session) {
  if (!session || typeof session !== 'object') return;
  const history = Array.isArray(session.history) ? session.history : [];
  let visibleMessageCount = 0;
  let lastVisibleMessage = null;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const message = history[i];
    const role = String(message?.role || '').toLowerCase();
    if (role !== 'user' && role !== 'assistant' && role !== 'ai') continue;
    if (!isInternalChatMessage(message)) visibleMessageCount += 1;
    if (!lastVisibleMessage && !isInternalChatMessage(message) && String(message?.content || '').trim()) {
      lastVisibleMessage = message;
    }
  }
  const previousCount = Number(session.messageCount || 0);
  session.messageCount = Math.max(Number.isFinite(previousCount) ? previousCount : 0, visibleMessageCount);
  if (!lastVisibleMessage) return;
  const timestamp = Number(lastVisibleMessage.timestamp || 0);
  if (Number.isFinite(timestamp) && timestamp > Number(session.lastMessageAt || 0)) {
    session.lastMessageAt = timestamp;
  }
  const preview = String(lastVisibleMessage.content || '').replace(/\s+/g, ' ').trim().slice(0, 220);
  if (preview) {
    session.preview = preview;
    session.lastMessage = preview;
    session.lastMessagePreview = preview;
  }
}

// Persist a specific session by ID (used by SSE handler to target the right session even after a switch)
export function persistSession(id) {
  chatPerformanceRuntime.cancelProcessLogPersistence(id);
  const idx = window.chatSessions.findIndex(s => s.id === id);
  if (idx === -1) return;
  const s = window.chatSessions[idx];
  if (window.activeChatSessionId === id) {
    // A draft becomes the remembered "last chat" once it has real content.
    if (Array.isArray(s.history) && s.history.length > 0) rememberActiveChatSessionId(id);
    window.chatHistory = Array.isArray(s.history) ? s.history : (s.history = []);
    window.processLogEntries = Array.isArray(s.processLog) ? s.processLog : (s.processLog = []);
    window.runtimeProgressState = normalizeDeclaredRuntimeProgressState(s.progressState);
  }
  syncSessionSidebarSummary(s);
  applyAutoSessionTitleOnce(s, s.history);
  s.updatedAt = Date.now();
  syncDesktopChatRuntime(s, { source: 'desktop-persist' });
  scheduleSaveChatSessions({ background: id !== window.activeChatSessionId });
  // Persist runs per stream tick for every working thread; the coalesced refresh
  // renders the sidebar before the next paint, so a synchronous render here only
  // rebuilt the same 3k-node list twice.
  if (typeof window.scheduleSessionListRefresh === 'function') window.scheduleSessionListRefresh();
  else if (typeof window.renderSessionsList === 'function') window.renderSessionsList();
  if (typeof window.updateStats === 'function') window.updateStats([]);
  // Re-render messages only if user is currently viewing this session.
  if (isSessionVisibleInChatSurface(id)) {
    // While a turn is streaming, every tool event debounces into here. The live
    // bubble is already reconciled in place by patchStreamingChatBubble; a full
    // renderChatMessages() re-serialized every row and rewrote the live row's
    // innerHTML (the whole tool timeline) on each event. Use the patch path and
    // only fall back to a full render when the bubble cannot be patched.
    if (!(isSessionThinking(id) && patchStreamingChatBubble(id))) renderChatMessages();
    scheduleChatContextWindowRefresh(500);
  }
}

export function restoreActiveSessionIfStreamStoleFocus(previousActiveSessionId, streamSessionId) {
  const previous = String(previousActiveSessionId || '').trim();
  const streamSid = String(streamSessionId || '').trim();
  if (!previous || !streamSid || previous === streamSid) return false;
  if (String(window.activeChatSessionId || '') !== streamSid) return false;
  const previousSession = getChatSessionById(previous);
  if (!previousSession) return false;
  window.activeChatSessionId = previous;
  setAgentSessionId(previous);
  syncActiveChat();
  if (typeof window.renderSessionsList === 'function') window.renderSessionsList();
  if (typeof window.renderChatMessages === 'function') window.renderChatMessages();
  return true;
}
// ─── Expose on window for HTML onclick handlers ────────────────
window.generateSessionId = generateSessionId;
window.setAgentSessionId = setAgentSessionId;
