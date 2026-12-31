// New chat and new voice drafts, last open chat and context.
import { invalidateMobileDrawerSessions, refreshMobileDrawerSessions } from '../mobile-shell.js';
import { applyMobileDraftModelRouteToSession, resetMobileDraftModelRoute } from '../mobile-model-badge.js';
import {
  MOBILE_CHAT_SESSION_ID, createMobileChatSessionId, createMobileChatSession, updateMobileChatSessionHistory, mobileGatewayFetch,
} from '../mobile-api.js';
import { PM_MOBILE_LAST_CHAT_SESSION_KEY, __pmChat, _markMobileSessionRunning, mobileThreadCacheKey } from './state.js';
import { __pmRealtimeAgent, __pmVoice, _notifyMobileChatVoiceUpdate } from './voice/state.js';
import { _restoreTemporaryMobileSubagentVoiceProfile } from './voice/subagent-profile.js';
import { _clearMobileActiveRun } from './active-run.js';
import { _mobileHistoryForServer } from './history/server-mapping.js';
import {
  _exitMobileVoiceRoomForFreshChat, _loadVoiceRoomState, _normalizeVoiceRoomState, _saveVoiceRoomState, _voiceDebug,
} from './voice/runtime-bridge.js';

export function _isMobileChatSessionVisibleToUser(sessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid || sid === MOBILE_CHAT_SESSION_ID) return false;
  const activeSid = String(__pmChat.activeSessionId || '').trim();
  if (activeSid !== sid) return false;
  if (document.visibilityState && document.visibilityState !== 'visible') return false;
  const hash = String(location.hash || '');
  return hash === `#mobile/chat/${encodeURIComponent(sid)}` || hash === `#mobile/chat/${sid}`;
}


export function _rememberMobileLastChatSession(sessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid || sid === MOBILE_CHAT_SESSION_ID) return;
  try { localStorage.setItem(PM_MOBILE_LAST_CHAT_SESSION_KEY, mobileThreadCacheKey(sid)); } catch {}
}

export function _readMobileLastChatSession() {
  try {
    const sid = String(localStorage.getItem(PM_MOBILE_LAST_CHAT_SESSION_KEY) || '').trim();
    return sid && sid !== MOBILE_CHAT_SESSION_ID ? sid : '';
  } catch {
    return '';
  }
}

function _clearMobileLastChatSession() {
  try { localStorage.removeItem(PM_MOBILE_LAST_CHAT_SESSION_KEY); } catch {}
}

export function _clearMobileDraftSessionState() {
  __pmChat.threads[MOBILE_CHAT_SESSION_ID] = [];
  __pmChat.attachments[MOBILE_CHAT_SESSION_ID] = [];
  _clearMobileActiveRun(MOBILE_CHAT_SESSION_ID);
  _markMobileSessionRunning(MOBILE_CHAT_SESSION_ID, false);
  if (String(__pmChat.activeSessionId || '') === MOBILE_CHAT_SESSION_ID) {
    __pmChat.thread = __pmChat.threads[MOBILE_CHAT_SESSION_ID];
  }
}

export function _startMobileNewChat(navigate) {
  // A regular mobile chat is deliberately separate from a Voice Room.  Keep
  // the durable room session on disk, but tear down the *active* room binding
  // so entering voice from this fresh chat cannot silently route back there.
  _exitMobileVoiceRoomForFreshChat('new_mobile_chat');
  _clearMobileLastChatSession();
  // New Chat is the only action that should make the Chat tab land on a draft
  // (key owned by the session-route module; inlined to keep the chat slice lean).
  try { localStorage.removeItem('pm_mobile_chat_tab_route'); } catch {}
  __pmChat.activeSessionId = MOBILE_CHAT_SESSION_ID;
  resetMobileDraftModelRoute();
  _clearMobileDraftSessionState();
  __pmChat.editingMessageIndex = -1;
  __pmVoice.targetSessionId = MOBILE_CHAT_SESSION_ID;
  __pmVoice.targetSessionLabel = 'Mobile - New Chat';
  __pmVoice.targetSessionChannel = 'mobile';
  __pmVoice.targetSessionForced = true;
  __pmVoice.pendingInterruptContext = null;
  __pmVoice.lastInterruptionEvent = null;
  if (__pmVoice.activeVoiceRuntime) __pmVoice.activeVoiceRuntime.isStreamActive = false;
  __pmVoice.activeVoiceRuntime = null;
  invalidateMobileDrawerSessions('mobile');
  navigate?.('#mobile/chat');
  return MOBILE_CHAT_SESSION_ID;
}

export function _startMobileNewVoiceDraft() {
  _clearMobileLastChatSession();
  __pmChat.activeSessionId = MOBILE_CHAT_SESSION_ID;
  resetMobileDraftModelRoute();
  _clearMobileDraftSessionState();
  __pmChat.editingMessageIndex = -1;
  __pmVoice.target = { kind: 'main' };
  _restoreTemporaryMobileSubagentVoiceProfile({ applyLive: false });
  __pmVoice.target = { kind: 'main' };
  // Starting a standalone Voice conversation must reset its *chat context*,
  // but a configured multi-agent room is a separate, durable preference.  Do
  // not inherit its sticky speaker into a fresh room entry: the user must
  // address a participant again before an unaddressed follow-up can route.
  const room = _normalizeVoiceRoomState(__pmVoice?.room || _loadVoiceRoomState());
  __pmVoice.room = _saveVoiceRoomState({
    ...room,
    focusUntil: 0,
    recentRoutes: [],
  });
  __pmVoice.targetSessionId = MOBILE_CHAT_SESSION_ID;
  __pmVoice.targetSessionLabel = 'Mobile - New Chat';
  __pmVoice.targetSessionChannel = 'mobile';
  __pmVoice.targetSessionForced = true;
  __pmVoice.pendingInterruptContext = null;
  __pmVoice.lastInterruptionEvent = null;
  if (__pmVoice.activeVoiceRuntime) __pmVoice.activeVoiceRuntime.isStreamActive = false;
  __pmVoice.activeVoiceRuntime = null;
  invalidateMobileDrawerSessions('mobile');
  return MOBILE_CHAT_SESSION_ID;
}

export function _isMobileNewChatDraftActiveForVoice() {
  const chatSid = String(__pmChat.activeSessionId || '').trim();
  const voiceSid = String(__pmVoice?.targetSessionId || '').trim();
  const draftThread = Array.isArray(__pmChat.threads?.[MOBILE_CHAT_SESSION_ID])
    ? __pmChat.threads[MOBILE_CHAT_SESSION_ID]
    : [];
  const forcedDraftTarget = __pmVoice?.targetSessionForced === true
    && (!voiceSid || voiceSid === MOBILE_CHAT_SESSION_ID);
  return chatSid === MOBILE_CHAT_SESSION_ID
    || forcedDraftTarget
    || (voiceSid === MOBILE_CHAT_SESSION_ID && draftThread.length === 0);
}

export async function _rebindMobileCodexBridgeOwnerSession(ownerSessionId) {
  const owner = String(ownerSessionId || '').trim();
  const conn = __pmRealtimeAgent?.conn;
  const bridgeSessionId = String(conn?.codexBridgeSessionId || '').trim();
  if (!owner || !bridgeSessionId || conn?.transport !== 'codex_app_server') return false;
  try {
    const result = await mobileGatewayFetch('/api/realtime/codex-bridge/rebind-owner', {
      method: 'POST',
      body: JSON.stringify({ sessionId: bridgeSessionId, ownerSessionId: owner }),
    });
    if (!result?.success) return false;
    conn.sessionId = owner;
    if (__pmRealtimeAgent?.codexBridgeEventPoll?.conn === conn) {
      __pmRealtimeAgent.codexBridgeEventPoll.conn.sessionId = owner;
    }
    _voiceDebug('codex-bridge-owner-rebound', { bridgeSessionId, ownerSessionId: owner });
    return true;
  } catch (err) {
    _voiceDebug('codex-bridge-owner-rebind-failed', {
      bridgeSessionId,
      ownerSessionId: owner,
      message: String(err?.message || err),
    });
    return false;
  }
}

export async function _ensureDurableMobileVoiceSession({ title = 'Mobile chat', source = 'mobile_voice' } = {}) {
  const chatSid = String(__pmChat?.activeSessionId || '').trim();
  const voiceSid = String(__pmVoice?.targetSessionId || '').trim();
  const currentSid = voiceSid || chatSid || MOBILE_CHAT_SESSION_ID;
  if (currentSid && currentSid !== MOBILE_CHAT_SESSION_ID) {
    if (!Array.isArray(__pmChat.threads?.[currentSid])) __pmChat.threads[currentSid] = [];
    if (!Array.isArray(__pmChat.attachments?.[currentSid])) __pmChat.attachments[currentSid] = [];
    __pmChat.activeSessionId = currentSid;
    __pmChat.thread = __pmChat.threads[currentSid];
    _rememberMobileLastChatSession(currentSid);
    return currentSid;
  }

  const sid = createMobileChatSessionId();
  const draftThread = Array.isArray(__pmChat.threads?.[MOBILE_CHAT_SESSION_ID])
    ? __pmChat.threads[MOBILE_CHAT_SESSION_ID]
    : [];
  const draftAttachments = Array.isArray(__pmChat.attachments?.[MOBILE_CHAT_SESSION_ID])
    ? __pmChat.attachments[MOBILE_CHAT_SESSION_ID]
    : [];
  __pmChat.threads[sid] = draftThread;
  __pmChat.attachments[sid] = draftAttachments;
  __pmChat.threads[MOBILE_CHAT_SESSION_ID] = [];
  __pmChat.attachments[MOBILE_CHAT_SESSION_ID] = [];
  __pmChat.activeSessionId = sid;
  __pmChat.thread = __pmChat.threads[sid];
  _rememberMobileLastChatSession(sid);

  __pmVoice.targetSessionId = sid;
  __pmVoice.targetSessionLabel = 'Mobile - Chat';
  __pmVoice.targetSessionChannel = 'mobile';
  __pmVoice.targetSessionForced = true;
  if (__pmVoice.activeVoiceRuntime && String(__pmVoice.activeVoiceRuntime.sessionId || '').trim() === MOBILE_CHAT_SESSION_ID) {
    __pmVoice.activeVoiceRuntime.sessionId = sid;
  }
  await _rebindMobileCodexBridgeOwnerSession(sid);

  const cleanTitle = String(title || 'Mobile chat').replace(/\s+/g, ' ').trim().slice(0, 72) || 'Mobile chat';
  try {
    await createMobileChatSession(sid, { title: cleanTitle });
    await applyMobileDraftModelRouteToSession(sid);
    if (draftThread.length) {
      await updateMobileChatSessionHistory(sid, _mobileHistoryForServer(draftThread), { resetCompaction: true });
    }
  } catch (err) {
    if (window.__pmMobileNewChatComputer) throw err;
    const msg = String(err?.message || err || '');
    if (!/409|already exists|exists/i.test(msg)) {
      console.warn('[mobile voice] failed to create durable voice session:', err);
    }
  }

  try {
    if (location.hash === '#mobile/chat' || location.hash === `#mobile/chat/${encodeURIComponent(MOBILE_CHAT_SESSION_ID)}`) {
      window.history.replaceState(null, '', `${window.location.pathname || '/'}${window.location.search || ''}#mobile/chat/${encodeURIComponent(sid)}`);
    }
  } catch {}
  invalidateMobileDrawerSessions('mobile');
  refreshMobileDrawerSessions({ force: true, channel: 'mobile' }).catch(() => {});
  _notifyMobileChatVoiceUpdate(sid, { reason: source, force: true });
  try { _voiceDebug('mobile-voice-durable-session', { sessionId: sid, source }); } catch {}
  return sid;
}

const PM_MOBILE_LAST_CHAT_CONTEXT_KEY = 'pm_mobile_last_chat_context';

export function _readMobileLastChatContext() {
  try {
    const parsed = JSON.parse(localStorage.getItem(PM_MOBILE_LAST_CHAT_CONTEXT_KEY) || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch { return {}; }
}

export function _saveMobileLastChatContext(context = {}) {
  try {
    localStorage.setItem(PM_MOBILE_LAST_CHAT_CONTEXT_KEY, JSON.stringify({
      gatewayId: String(context.gatewayId || '').trim(),
      gatewayName: String(context.gatewayName || '').trim(),
      projectId: String(context.projectId || '').trim(),
      projectName: String(context.projectName || '').trim(),
      updatedAt: Date.now(),
    }));
  } catch {}
}
