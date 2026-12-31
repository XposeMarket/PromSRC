// Open, switch, create and delete chats; mode and sidebar tab switching.
import { postSharedRead } from '../../../features/chat/thread-attention.js';
import { dispatchDesktopChatLifecycle } from '../../../features/chat/lifecycle.js';
import { syncRightPanelDockState } from '../../../features/shell/shell-state.js';
import { showToast } from '../../../utils.js';
import { syncWsStreamFocus } from '../../../ws.js';
import { composerDraftKey, readComposerDraft, saveComposerDraft } from '../../../features/chat/composer-drafts.js';
import { swapKeyedTimelineSession } from '../../../features/chat/timeline/keyed-dom.js';
import {
  assignCreativeSceneDoc, creativeHistoryFuture, creativeHistoryPast, creativeSceneDoc, creativeSelectedId, creativeTimelineMs,
  setCreativeHistoryFuture, setCreativeHistoryPast, setCreativeSelectedId, setCreativeTimelineMs,
} from '../creative/scene-state.js';
import { createSceneDocument } from '../creative/scene-graph.js';
import {
  activateDesktopChatRuntime, addProcessEntry, applyDesktopInitialHistoryPage, chatPerformanceRuntime,
  setDesktopSecondaryChatRuntime, syncDesktopChatRuntime,
} from '../runtime.js';
import { applyCreativeModeUI, normalizeCreativeMode } from '../creative/mode.js';
import { restorePendingInlineQuestionsForSession } from '../approvals/questions.js';
import { resetDesktopNewChatContext } from './new-chat-context.js';
import { renderBrowserCanvasSurface } from '../browser/surface.js';
import {
  generateSessionId, getChatSessionById, getSessionLastMessageAt, isInternalChatSession, setAgentSessionId, setDraftChatSession,
} from './session-store.js';
import { getActiveSideChatLink } from './side-chat.js';
import { fetchJsonWithTimeout, readDesktopActiveChatRun } from '../stream/active-runs.js';
import { scheduleChatContextWindowRefresh } from '../context-window.js';
import { disableRealtimeVoiceMode, realtimeVoiceRepliesEnabled, realtimeVoiceStarting } from '../voice/settings.js';
import {
  applyStreamStateToWindow, getSessionStreamState, hasSessionThinkingState, resetSessionStreamState, syncActiveSessionRunState,
} from '../stream/stream-state.js';
import { updateQueuedPromptUI } from '../composer/queued-prompts.js';
import {
  canvasProjectLabel, canvasProjectLink, canvasProjectRoot, loadCanvasPublishState, normalizeCanvasProjectLink,
  renderCanvasPublishControls, setCanvasProjectLabel, setCanvasProjectLink, setCanvasProjectRoot, updateCanvasWorkspaceChrome,
} from '../canvas/project.js';
import { canvasOpen } from '../canvas/panel-layout.js';
import {
  applyCanvasViewMode, canvasEditor, canvasRenderTabs, canvasTabs, setActiveCanvasTabId, setCanvasEditorValue, setCanvasTabs,
} from '../canvas/editor.js';
import { closeBrowserModeForCreativeSwitch, restoreBrowserCanvasSessionState, snapshotBrowserCanvasSessionState } from '../browser/session.js';
import {
  _loadSessionFromServer, foldLegacyHeartbeatSessions, hydrateStoredSessionStubForOpen, mergeHeartbeatHistories,
  mergeServerSessionSummaries, sessionStubFromServer,
} from './session-loading.js';
import { saveChatSessions, scheduleSaveChatSessions } from './session-storage.js';
import { applyAutoSessionTitleOnce } from './session-titles.js';
import { renderChatMessages } from '../messages/timeline.js';
import { renderMainGoalStrip } from '../goals.js';
import {
  canvasFolderExpanded, canvasLoadWorkspaceFiles, canvasPresentFile, setCanvasWorkspaceRootPath, setCanvasWorkspaceTree,
} from '../canvas/workspace-files.js';
import { refreshActiveSlashCommandChrome, updateDesktopComposerRichPreview } from '../composer/slash-commands.js';
import { backendVoiceRecorder, dictationEpoch, setDictationEpoch, stopBackendDictation } from '../voice/dictation.js';
import { renderProcessLog } from '../stream/process-log.js';
import { normalizeDeclaredRuntimeProgressState, renderProgressPanel } from '../progress-panel.js';
import { resizeChatInput, updateDesktopComposerSendButton } from '../composer/composer-input.js';
import { chatResourcesState, loadChatResources } from '../sources/source-panel.js';
import { assignCreativeHtmlMotionClip, creativeHtmlMotionClip } from '../creative/html-motion-clips.js';
import { restoreCreativeCompositionForSession } from '../creative/composition.js';
import { showDesktopVoiceStatus } from '../voice/orb.js';
import { isDesktopVoiceRoomSession, resetDesktopVoiceRoomState, restoreDesktopVoiceRoomSession } from '../voice/room.js';
import { normalizeCanvasPath } from '../canvas/paths.js';
import { voiceAgentRealtimeConnecting, voiceAgentRealtimeConnection } from '../voice/agent-session.js';
import { restorePendingInlineApprovalsForSession } from '../approvals/approvals.js';
import { inferCurrentTurnProcessStartIndex } from '../stream/live-progress.js';
import { recoverDesktopMainChatSession } from '../stream/main-stream.js';

export let desktopSessionOpenGeneration = 0;
let desktopSessionOpenAbort = null;
const desktopSessionLoadStates = new Map();

export function getDesktopSessionLoadState(sessionId) {
  const sid = String(sessionId || '').trim();
  return sid ? (desktopSessionLoadStates.get(sid) || null) : null;
}

export function setDesktopSessionLoadState(sessionId, status, details = {}) {
  const sid = String(sessionId || '').trim();
  if (!sid) return null;
  const normalizedStatus = String(status || '').trim().toLowerCase();
  if (!normalizedStatus || normalizedStatus === 'idle' || normalizedStatus === 'ready') {
    desktopSessionLoadStates.delete(sid);
    return null;
  }
  const next = {
    status: normalizedStatus,
    message: String(details.message || '').trim(),
    code: String(details.code || '').trim(),
    statusCode: Number(details.statusCode || 0) || 0,
    gatewayUnavailable: details.gatewayUnavailable === true,
    offerGatewayRestart: details.offerGatewayRestart === true,
  };
  desktopSessionLoadStates.set(sid, next);
  return next;
}

export function isDesktopGatewayLoadError(error) {
  const code = String(error?.code || '').trim().toUpperCase();
  const statusCode = Number(error?.status || error?.statusCode || 0) || 0;
  return statusCode === 503
    || code === 'GATEWAY_UNAVAILABLE'
    || code === 'GATEWAY_RESTARTING'
    || code === 'GATEWAY_UPSTREAM_TIMEOUT';
}

let desktopComposerDraftSessionId = '';
export function syncDesktopComposerDraft() {
  const nextId = String(window.activeChatSessionId || '').trim();
  if (!nextId || desktopComposerDraftSessionId === nextId) return;
  const input = document.getElementById('chat-input');
  if (!input) return;
  if (desktopComposerDraftSessionId && input) {
    saveComposerDraft(composerDraftKey('desktop', desktopComposerDraftSessionId), input.value);
  }
  desktopComposerDraftSessionId = nextId;
  if (input) {
    input.value = readComposerDraft(composerDraftKey('desktop', nextId));
    resizeChatInput(input);
    updateDesktopComposerRichPreview(input);
    updateDesktopComposerSendButton();
  }
}

export function restoreDesktopComposerAfterFailedSend(sessionId, message) {
  const key = composerDraftKey('desktop', sessionId);
  // A newer draft takes precedence over an older failed request.
  if (readComposerDraft(key)) return;
  saveComposerDraft(key, message);
  if (window.activeChatSessionId !== sessionId) return;
  const input = document.getElementById('chat-input');
  if (!input || input.value.trim()) return;
  input.value = message;
  resizeChatInput(input);
  updateDesktopComposerRichPreview(input);
  updateDesktopComposerSendButton();
}

export function syncActiveChat(deferPanelsForGeneration = 0) {
  window.dispatchEvent(new Event('prometheus:creative-session-active'));
  syncWsStreamFocus();
  syncDesktopComposerDraft();
  const sess = window.chatSessions.find(s => s.id === window.activeChatSessionId);
  activateDesktopChatRuntime(sess);
  const visibleSideLink = window.sideChatSplitOpen ? getActiveSideChatLink() : null;
  if (!visibleSideLink) {
    const staleSideSessionId = String(window.activeSideChatId || '').trim();
    setDesktopSecondaryChatRuntime('');
    if (window.sideChatSplitOpen) {
      window.sideChatSplitOpen = false;
      window.activeSideChatId = '';
      dispatchDesktopChatLifecycle('side-chat-state', { open: false, sessionId: staleSideSessionId });
    }
  } else {
    setDesktopSecondaryChatRuntime(visibleSideLink.id);
    const visibleSideSession = getChatSessionById(visibleSideLink.id);
    if (visibleSideSession) syncDesktopChatRuntime(visibleSideSession, { source: 'desktop-secondary-session-switch' });
  }
  syncChatTopbarTitle();
  // Model/reasoning is per chat. Refresh it on every session switch instead of
  // letting the global provider-health poll overwrite the composer label.
  if (sess?.id && typeof window.refreshActiveChatModelRoute === 'function') {
    window.refreshActiveChatModelRoute().catch(() => {});
  }
  window.chatHistory = sess ? (sess.history || []) : [];
  window.processLogEntries = sess ? (sess.processLog || []) : [];
  window.currentCreativeMode = normalizeCreativeMode(sess?.creativeMode);
  setCanvasProjectRoot(normalizeCanvasPath(sess?.canvasProjectRoot) || null);
  setCanvasProjectLabel(sess?.canvasProjectLabel || null);
  setCanvasProjectLink(normalizeCanvasProjectLink(sess?.canvasProjectLink));
  const incomingCreativeSceneDoc = sess?.creativeSceneDoc ? createSceneDocument(sess.creativeSceneDoc) : createSceneDocument();
  const currentElements = Array.isArray(creativeSceneDoc?.elements) ? creativeSceneDoc.elements : [];
  const incomingElements = Array.isArray(incomingCreativeSceneDoc?.elements) ? incomingCreativeSceneDoc.elements : [];
  const currentHasHyperframesSource = currentElements.some((element) => (
    element?.type === 'hyperframes'
    && (
      String(element?.meta?.html || '').trim()
      || String(element?.meta?.projectPath || '').trim()
    )
  ));
  const incomingLooksLikeDefaultBlankVideoScene = incomingElements.length === 0
    && normalizeCreativeMode(sess?.creativeMode || window.currentCreativeMode) === 'video'
    && Math.round(Number(incomingCreativeSceneDoc?.durationMs) || 0) === 12000;
  const sameCreativeSceneSession = String(window._lastCreativeSceneSessionId || '') === String(sess?.id || '');
  if (sameCreativeSceneSession && currentHasHyperframesSource && incomingLooksLikeDefaultBlankVideoScene) {
    console.warn('Refused stale blank Creative scene rehydration while HyperFrames source is active.', { incomingCreativeSceneDoc });
    if (sess) sess.creativeSceneDoc = creativeSceneDoc;
  } else {
    assignCreativeSceneDoc(incomingCreativeSceneDoc);
  }
  window._lastCreativeSceneSessionId = sess?.id || '';
  setCreativeSelectedId(sess?.creativeSelectedId || null);
  setCreativeTimelineMs(Number.isFinite(Number(sess?.creativeTimelineMs)) ? Number(sess.creativeTimelineMs) : 0);
  setCreativeHistoryPast(Array.isArray(sess?.creativeHistoryPast) ? sess.creativeHistoryPast.slice() : []);
  setCreativeHistoryFuture(Array.isArray(sess?.creativeHistoryFuture) ? sess.creativeHistoryFuture.slice() : []);
  assignCreativeHtmlMotionClip(sess?.creativeHtmlMotionClip || null);
  restoreCreativeCompositionForSession(sess);
  restoreBrowserCanvasSessionState(sess?.browserCanvasState);
  if (window.currentCreativeMode) {
    closeBrowserModeForCreativeSwitch({ persist: false, syncRemote: false });
  }
  window.prometheusCreativeScene = creativeSceneDoc;
  window.prometheusCreativeSelectionId = creativeSelectedId;
  setCanvasWorkspaceTree([]);
  setCanvasWorkspaceRootPath('');
  canvasFolderExpanded.clear();
  window.runtimeProgressState = normalizeDeclaredRuntimeProgressState(sess?.progressState);
  if (sess?.activeRun === true && !hasSessionThinkingState(sess.id)) {
    window._sessionThinking[sess.id] = true;
    const st = getSessionStreamState(sess.id) || resetSessionStreamState(sess.id);
    st.currentTurnStartIndex = inferCurrentTurnProcessStartIndex(sess);
    st.turnStartedAt = Number(st.turnStartedAt || getSessionLastMessageAt(sess) || Date.now());
    recoverDesktopMainChatSession(sess.id, { recovery: true, fullRefresh: false }).catch(() => {});
  }
  if (sess) {
    if (window._sessionThinking && window._sessionThinking[sess.id]) {
      applyStreamStateToWindow(sess.id);
    } else {
      window.streamingAIText = '';
      window.streamingThinkingText = '';
      window.currentPreflightStatus = '';
      window.currentProgressLines = [];
      window.currentProgressThinkingActive = false;
      window.currentProgressThinkingText = '';
      window.currentTurnStartIndex = -1;
      window.activeModelBadge = null;
    }
  }
  renderMainGoalStrip();
  const timeline = document.getElementById('chat-messages');
  const restored = deferPanelsForGeneration && timeline && !window.sideChatSplitOpen && !window.backgroundAgentDetailId && !window.currentCreativeMode
    && swapKeyedTimelineSession(timeline, sess.id, { namespace: 'desktop-main', scroller: timeline, maxSessions: 8 })
    && !timeline.querySelector('.chat-session-load-notice');
  if (restored) {
    timeline.dataset.streamSession = sess.id;
    timeline.dataset.streamHistoryCount = String(window.chatHistory.length);
  } else renderChatMessages();
  const renderSecondaryPanels = () => {
    if (restored) renderChatMessages();
    renderProcessLog();
    renderProgressPanel();
    if (typeof window._sessionShowCount !== 'undefined') window._sessionShowCount = 20;
    window.renderSessionsList?.();
    window.updateStats?.([]);
  };
  if (deferPanelsForGeneration) {
    requestAnimationFrame(() => setTimeout(() => {
      if (deferPanelsForGeneration === desktopSessionOpenGeneration && sess?.id === window.activeChatSessionId) renderSecondaryPanels();
    }, 0));
  } else renderSecondaryPanels();
  // Restore canvas tabs for this session (re-fetch content from disk)
  setCanvasTabs([]);
  setActiveCanvasTabId(null);
  if (canvasEditor) setCanvasEditorValue('');
  canvasRenderTabs();
  applyCanvasViewMode('code', null);
  const savedPaths = sess && Array.isArray(sess.canvasFiles) ? sess.canvasFiles : [];
  if (savedPaths.length > 0) {
    // Show notify dot so user knows canvas has files for this session
    const dot = document.getElementById('canvas-notify-dot');
    if (dot && !canvasOpen) dot.style.display = 'block';
    // Silently load tabs in background (don't auto-open canvas)
    savedPaths.forEach(f => {
      canvasPresentFile(f.diskPath, f.name, { autoOpen: false }).catch(() => {});
    });
  } else {
    const dot = document.getElementById('canvas-notify-dot');
    if (dot) dot.style.display = 'none';
  }
  if (canvasProjectRoot) {
    canvasLoadWorkspaceFiles(canvasProjectRoot).catch(() => {});
    loadCanvasPublishState().catch(() => {});
  } else {
    updateCanvasWorkspaceChrome();
    renderCanvasPublishControls();
  }
  applyCreativeModeUI();
  renderBrowserCanvasSurface();
  // Instantly refresh pending actions for the new session
  if (typeof window.loadSessionApprovals === 'function') window.loadSessionApprovals();
  if (sess) {
    restorePendingInlineApprovalsForSession(sess.id).catch(() => {});
    restorePendingInlineQuestionsForSession(sess.id).catch(() => {});
  }
  // Sync button/input state for the newly active session
  const activeSessThinking = syncActiveSessionRunState();
  if (typeof window.setButtonState === 'function') window.setButtonState(activeSessThinking);
  updateQueuedPromptUI();
  scheduleChatContextWindowRefresh(250);
  dispatchDesktopChatLifecycle('chat-session-activated', {
    sessionId: String(sess?.id || ''),
    sideSessionId: window.sideChatSplitOpen ? String(window.activeSideChatId || '') : '',
  });
}

export function refreshVisibleChannelsList() {
  const channelPanel = document.getElementById('sidebar-channels');
  if (!channelPanel || channelPanel.style.display === 'none') return;
  if (typeof window.renderChannelsList === 'function') window.renderChannelsList();
}

export function persistActiveChat() {
  chatPerformanceRuntime.cancelProcessLogPersistence(window.activeChatSessionId);
  const idx = window.chatSessions.findIndex(s => s.id === window.activeChatSessionId);
  if (idx === -1) return;
  window.chatSessions[idx].history = window.chatHistory;
  window.chatSessions[idx].processLog = window.processLogEntries;
  window.chatSessions[idx].progressState = window.runtimeProgressState;
  applyAutoSessionTitleOnce(window.chatSessions[idx], window.chatHistory);
  window.chatSessions[idx].updatedAt = Date.now();
  window.chatSessions[idx].creativeMode = normalizeCreativeMode(window.currentCreativeMode);
  window.chatSessions[idx].canvasProjectRoot = canvasProjectRoot || null;
  window.chatSessions[idx].canvasProjectLabel = canvasProjectLabel || null;
  window.chatSessions[idx].canvasProjectLink = normalizeCanvasProjectLink(canvasProjectLink);
  window.chatSessions[idx].creativeSceneDoc = creativeSceneDoc || null;
  window.chatSessions[idx].creativeSelectedId = creativeSelectedId || null;
  window.chatSessions[idx].creativeTimelineMs = Number.isFinite(Number(creativeTimelineMs)) ? Number(creativeTimelineMs) : 0;
  window.chatSessions[idx].creativeHistoryPast = creativeHistoryPast.slice();
  window.chatSessions[idx].creativeHistoryFuture = creativeHistoryFuture.slice();
  window.chatSessions[idx].creativeHtmlMotionClip = creativeHtmlMotionClip || null;
  window.chatSessions[idx].browserCanvasState = snapshotBrowserCanvasSessionState();
  // Save canvas files for this session (diskPath + name only, content re-fetched from disk)
  window.chatSessions[idx].canvasFiles = canvasTabs
    .filter(t => t.diskPath)
    .map(t => ({ diskPath: t.diskPath, name: t.name }));
  // The in-memory session above is updated synchronously; the expensive parts are
  // coalesced. With several threads running, persistActiveChat fired per browser
  // frame / mode / status event and each call JSON-serialized every session into
  // localStorage (multi-MB) and rebuilt the sidebar on the UI thread. Lifecycle
  // (pagehide / beforeunload / hidden) still flushes the pending save.
  scheduleSaveChatSessions();
  schedulePersistActiveChatUi();
}

// var: persistActiveChat may run during module init, before these lines (no TDZ).
var _persistActiveChatStatsFrame = 0;
function schedulePersistActiveChatUi() {
  if (typeof window.scheduleSessionListRefresh === 'function') window.scheduleSessionListRefresh();
  else if (typeof window.renderSessionsList === 'function') window.renderSessionsList();
  if (_persistActiveChatStatsFrame || typeof window.updateStats !== 'function') return;
  const run = () => {
    _persistActiveChatStatsFrame = 0;
    if (typeof window.updateStats === 'function') window.updateStats([]);
  };
  _persistActiveChatStatsFrame = typeof requestAnimationFrame === 'function'
    ? requestAnimationFrame(run)
    : setTimeout(run, 0);
}

// Browser events for a session the user is not viewing only touch the browser
// session registry. Persist that at most once a second instead of per frame.
var HIDDEN_BROWSER_EVENT_PERSIST_MS = 1000;
var _hiddenBrowserEventPersistTimer = 0;
export function scheduleHiddenBrowserEventPersist() {
  if (_hiddenBrowserEventPersistTimer) return;
  _hiddenBrowserEventPersistTimer = setTimeout(() => {
    _hiddenBrowserEventPersistTimer = 0;
    persistActiveChat();
  }, HIDDEN_BROWSER_EVENT_PERSIST_MS);
}

// Load terminal sessions from the server
async function loadTerminalSessions() {
  try {
    const res = await fetch('/api/sessions?scope=all&includeAutomated=1&limit=200&offset=0');
    const data = await res.json();
    const sessions = Array.isArray(data.sessions) ? data.sessions : [];
    window.channelSessionsByChannel = {};
    window.terminalSessions = [];
    window.mobileSessions = [];
    window.telegramSessions = [];
    window.discordSessions = [];
    window.whatsappSessions = [];
    mergeServerSessionSummaries(sessions);
    saveChatSessions();
  } catch {
    window.terminalSessions = [];
    window.mobileSessions = [];
    window.telegramSessions = [];
    window.discordSessions = [];
    window.whatsappSessions = [];
    window.channelSessionsByChannel = {};
  }
  if (typeof window.renderSessionsList === 'function') window.renderSessionsList();
}

// Open a terminal session by loading it from the server and adding to chat sessions
async function openTerminalSession(id, source = 'terminal') {
  try {
    const res = await fetch(`/api/sessions/${id}`);
    const data = await res.json();
    if (!data.session) return;
    const s = data.session;
    source = String(s.channel || source || 'terminal').trim();

    // Check if already in chatSessions
    let existing = window.chatSessions.find(c => c.id === id);
    if (!existing) {
      existing = {
        id: s.id,
        title: s.title || s.id,
        history: (s.history || []).map(m => ({
          role: m.role === 'user' ? 'user' : 'assistant',
          content: m.content,
          clientRequestId: m.clientRequestId || m._clientRequestId || undefined,
          messageId: m.messageId || undefined,
          timestamp: m.timestamp,
          channel: m.channel || source,
          channelLabel: m.channelLabel || source,
          origin: m.origin && typeof m.origin === 'object' ? m.origin : undefined,
          source: m.source,
          voiceSpeaker: m.voiceSpeaker,
          voiceTargetKey: m.voiceTargetKey,
        })),
        processLog: [],
        creativeMode: normalizeCreativeMode(s.creativeMode),
        canvasProjectRoot: normalizeCanvasPath(s.canvasProjectRoot) || null,
        canvasProjectLabel: s.canvasProjectLabel || null,
        canvasProjectLink: normalizeCanvasProjectLink(s.canvasProjectLink),
        creativeSceneDoc: s.creativeSceneDoc || null,
        creativeSelectedId: s.creativeSelectedId || null,
        creativeTimelineMs: Number.isFinite(Number(s.creativeTimelineMs)) ? Number(s.creativeTimelineMs) : 0,
        creativeHistoryPast: Array.isArray(s.creativeHistoryPast) ? s.creativeHistoryPast : [],
        creativeHistoryFuture: Array.isArray(s.creativeHistoryFuture) ? s.creativeHistoryFuture : [],
        creativeHtmlMotionClip: s.creativeHtmlMotionClip || null,
        createdAt: s.createdAt,
        updatedAt: s.lastActiveAt,
        lastMessageAt: s.lastMessageAt || getSessionLastMessageAt({ history: (s.history || []), createdAt: s.createdAt, updatedAt: s.lastActiveAt }),
        automated: source !== 'web',
        source,
        voiceRoom: s.voiceRoom || null,
      };
      applyDesktopInitialHistoryPage(existing, s);
      window.chatSessions.unshift(existing);
      saveChatSessions();
    } else {
      existing.source = source !== 'web' ? source : existing.source;
      existing.channel = source || existing.channel || 'web';
      existing.automated = source !== 'web' ? true : existing.automated;
      existing.voiceRoom = s.voiceRoom && typeof s.voiceRoom === 'object' ? s.voiceRoom : (existing.voiceRoom || null);
      existing._needsServerLoad = true;
      await _loadSessionFromServer(id, { force: true });
    }

    if (window.currentMode !== 'chat') {
      if (typeof window.setMode === 'function') window.setMode('chat');
      else setMode('chat');
    }

    window.activeChatSessionId = id;
    setAgentSessionId(id);
    syncActiveChat();
    refreshVisibleChannelsList();
    if (source === 'voice_room') {
      restoreDesktopVoiceRoomSession(id).catch((error) => showDesktopVoiceStatus('Voice Room needs microphone access', error?.message || 'Enable microphone access to join this room.', 'error'));
    } else {
      resetDesktopVoiceRoomState();
    }
  } catch (e) {
    addProcessEntry('error', `Could not load terminal session: ${e.message}`);
  }
}

export function newChatSession() {
  return startDesktopDraftChatSession(generateSessionId(), { newTab: true });
}

// Re-open an unsent "New chat" tab under its original id. Drafts are not in the
// session registry yet, so openSession() would report them as missing.
function reopenDesktopDraftChatSession(sessionId) {
  const id = String(sessionId || '').trim();
  if (!id) return false;
  if (getChatSessionById(id)) {
    openSession(id);
    return true;
  }
  if (id === String(window.activeChatSessionId || '').trim()) return true;
  startDesktopDraftChatSession(id, { newTab: false });
  return true;
}

function startDesktopDraftChatSession(id, { newTab = false } = {}) {
  // Desktop chat tabs: the New chat button and the tab strip "+" open a new tab
  // instead of replacing the current one. Dispatched before the draft renders.
  if (newTab) {
    dispatchDesktopChatLifecycle('chat-new-tab-intent', {
      sessionId: id,
      previousSessionId: String(window.activeChatSessionId || '').trim(),
    });
  }
  if (realtimeVoiceRepliesEnabled || realtimeVoiceStarting || voiceAgentRealtimeConnection || voiceAgentRealtimeConnecting) {
    disableRealtimeVoiceMode();
  }
  resetDesktopVoiceRoomState({ resetTarget: true });
  if (window.currentMode !== 'chat') {
    if (typeof window.setMode === 'function') window.setMode('chat');
    else setMode('chat');
  }
  if (typeof window.setSidebarSegTab === 'function') window.setSidebarSegTab('chats');
  resetDesktopNewChatContext();
  setDraftChatSession(id);
  // New regular chat always exits project mode before the empty-state render;
  // otherwise a stale project dataset can suppress the desktop context dock
  // for the first frame of the new-chat screen.
  if (typeof window._maybeClearProjectState === 'function') {
    window._maybeClearProjectState(id);
  }
  saveChatSessions();
  if (typeof window.renderSessionsList === 'function') window.renderSessionsList();
  if (typeof window.renderChannelSessionsList === 'function') window.renderChannelSessionsList();
  renderChatMessages();
  if (chatResourcesState.open) loadChatResources({ sessionId: id });
  return id;
}

function toggleSessionsEditMode() {
  window.sessionsEditMode = !window.sessionsEditMode;
  const btn = document.getElementById('sessions-edit-btn');
  if (btn) btn.textContent = window.sessionsEditMode ? 'Done' : 'Edit';
  if (typeof window.renderSessionsList === 'function') window.renderSessionsList();
}

async function deleteChatSession(id, ev) {
  if (ev) ev.stopPropagation();
  try {
    const { deleteReferenceSession } = await import('../../MemoryReferences.js');
    if ((await deleteReferenceSession(id)).cancelled) return;
  } catch (err) {
    showToast(`Delete failed: ${err.message}`, 'error');
    return;
  }

  // The session list may have changed while the server delete was pending.
  const idx = window.chatSessions.findIndex(s => s.id === id);
  if (idx !== -1) window.chatSessions.splice(idx, 1);
  if (Array.isArray(window.terminalSessions)) {
    window.terminalSessions = window.terminalSessions.filter(s => s.id !== id);
  }
  if (Array.isArray(window.mobileSessions)) {
    window.mobileSessions = window.mobileSessions.filter(s => s.id !== id);
  }
  ['telegramSessions', 'discordSessions', 'whatsappSessions'].forEach((key) => {
    if (Array.isArray(window[key])) window[key] = window[key].filter(s => s.id !== id);
  });
  if (window.channelSessionsByChannel && typeof window.channelSessionsByChannel === 'object') {
    Object.keys(window.channelSessionsByChannel).forEach((channel) => {
      if (Array.isArray(window.channelSessionsByChannel[channel])) {
        window.channelSessionsByChannel[channel] = window.channelSessionsByChannel[channel].filter(s => s.id !== id);
      }
    });
  }
  if (window.chatSessions.length === 0) {
    const newId = generateSessionId();
    window.activeChatSessionId = newId;
    setAgentSessionId(newId);
  } else if (window.activeChatSessionId === id) {
    window.activeChatSessionId = window.chatSessions[0].id;
    setAgentSessionId(window.activeChatSessionId);
  }

  saveChatSessions();
  syncActiveChat();
  saveComposerDraft(composerDraftKey('desktop', id), '');
  dispatchDesktopChatLifecycle('chat-session-deleted', { sessionId: id });
  if (typeof window.loadProjects === 'function') window.loadProjects();
  if (typeof window.renderChannelsList === 'function') window.renderChannelsList();
}

async function _openSession(id, generation) {
  if (window.currentMode !== 'chat') {
    if (typeof window.setMode === 'function') window.setMode('chat');
    else setMode('chat');
  }
  resetDesktopNewChatContext();
  if (window.activeChatSessionId !== id) {
    setDictationEpoch(dictationEpoch + (1));
    if (backendVoiceRecorder) stopBackendDictation();
  }
  window.activeChatSessionId = id;
  setAgentSessionId(id);
  let sess = window.chatSessions.find(s => s.id === id);
  let initialPage;
  try { desktopSessionOpenAbort?.abort(); } catch {}
  const openAbort = new AbortController();
  desktopSessionOpenAbort = openAbort;
  if (!sess) {
    setDesktopSessionLoadState(id, 'loading', { message: 'Loading this chat…' });
    syncActiveChat();
    // Opened before startup summaries arrived (stream recovery, deep link,
    // restart continuity) or the chat is outside the 160-summary window. The
    // old path returned `missing_session` without ever fetching, and because
    // this open also claimed the navigation generation, startup gave up too:
    // the chat stayed stuck on whatever tiny local stub existed.
    try {
      const probe = await fetchJsonWithTimeout(`/api/sessions/${encodeURIComponent(id)}?historyLimit=80&processLimit=240&includeToolLog=0`, 10000, { signal: openAbort.signal });
      if (probe?.session?.id === id && generation === desktopSessionOpenGeneration) {
        initialPage = probe;
        sess = window.chatSessions.find(s => s.id === id);
        if (!sess) {
          window.chatSessions.unshift(sessionStubFromServer(probe.session));
          sess = window.chatSessions.find(s => s.id === id);
          if (typeof window.renderSessionsList === 'function') window.renderSessionsList();
        }
      }
    } catch {}
  }
  if (generation !== desktopSessionOpenGeneration || window.activeChatSessionId !== id) return null;
  // Startup keeps lightweight stubs for boot performance. Hydrate only the
  // selected session before its first paint so it cannot masquerade as a new
  // chat while the authoritative server refresh is in flight.
  hydrateStoredSessionStubForOpen(sess);
  const warm = !!sess?.history?.length;
  setDesktopSessionLoadState(id, warm ? 'ready' : 'loading', { message: 'Loading this chat…' });
  // Paint the locally cached session immediately. The server refresh below is
  // still authoritative, but opening a thread should never make the user wait
  // for history before the composer and selected model respond to the click.
  if (typeof window._maybeClearProjectState === 'function') {
    window._maybeClearProjectState(id);
  }
  if (!initialPage) syncActiveChat(warm ? generation : 0);
  const loadResult = sess
    ? await _loadSessionFromServer(id, {
        force: true,
        recovery: sess.activeRun === true || !!readDesktopActiveChatRun(id),
        signal: openAbort.signal,
        initialPage,
      })
    : { ok: false, reason: 'missing_session' };
  if (desktopSessionOpenAbort === openAbort) desktopSessionOpenAbort = null;
  // A newer click owns the page. An older history response may still finish
  // and update its own cached session, but it must not repaint the active view.
  if (generation !== desktopSessionOpenGeneration || window.activeChatSessionId !== id) return sess || null;
  if (!sess) {
    setDesktopSessionLoadState(id, 'error', {
      message: 'This chat is no longer available in the current session list.',
    });
    syncActiveChat();
    return null;
  }
  if (!loadResult?.ok) {
    // `_loadSessionFromServer` preserves the cached history and records the
    // failure state. Repaint here so a failed gateway request cannot look like
    // a successful empty-chat navigation.
    syncActiveChat();
    refreshVisibleChannelsList();
    return sess;
  }
  // Establish project/non-project chrome before rendering the active chat so
  // the empty composer dock reflects the session's real context immediately.
  syncActiveChat();
  if (chatResourcesState.open) loadChatResources({ sessionId: id });
  if (isDesktopVoiceRoomSession(id)) {
    restoreDesktopVoiceRoomSession(id).catch((error) => showDesktopVoiceStatus('Voice Room needs microphone access', error?.message || 'Enable microphone access to join this room.', 'error'));
  } else {
    resetDesktopVoiceRoomState();
    if (voiceAgentRealtimeConnection?.sessionId && voiceAgentRealtimeConnection.sessionId !== id) disableRealtimeVoiceMode();
  }
  recoverDesktopMainChatSession(id, { recovery: true, fullRefresh: false }).catch(() => {});
  refreshVisibleChannelsList();
  return getChatSessionById(id) || sess || null;
}

async function probeDesktopGatewayHealth(timeoutMs = 4000) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const response = await fetch('/api/health', { cache: 'no-store', signal: controller?.signal });
    return response.ok === true;
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// "Retry loading" only ever re-fetches the chat. It must never restart the
// gateway: a restart kills every running chat, job and agent, and a chat that
// failed to load is almost always a slow/failed read on a healthy gateway.
// When the gateway really does not answer /api/health, the notice offers a
// separate, explicitly confirmed "Restart gateway" action instead.
async function retryOpenSession(id = window.activeChatSessionId) {
  const sessionId = String(id || '').trim();
  if (!sessionId) return null;
  setDesktopSessionLoadState(sessionId, 'loading', { message: 'Retrieving the conversation from Prometheus.' });
  if (sessionId === window.activeChatSessionId) syncActiveChat();
  const healthy = await probeDesktopGatewayHealth();
  if (!healthy) {
    setDesktopSessionLoadState(sessionId, 'error', {
      message: 'The Prometheus gateway is not responding right now. Your local copy is still safe. Try again in a moment, or restart the gateway (this stops running chats and jobs).',
      gatewayUnavailable: true,
      offerGatewayRestart: typeof window.prometheusGateway?.restart === 'function',
      code: 'GATEWAY_UNAVAILABLE',
    });
    if (sessionId === window.activeChatSessionId) syncActiveChat();
    return { ok: false, gatewayUnavailable: true };
  }
  return openSession(sessionId);
}

async function restartGatewayForSession(id = window.activeChatSessionId) {
  const sessionId = String(id || '').trim();
  if (!sessionId || typeof window.prometheusGateway?.restart !== 'function') return null;
  const confirmed = window.confirm?.('Restart the Prometheus gateway? Running chats, jobs and agents will be interrupted.') ?? false;
  if (!confirmed) return null;
  {
    setDesktopSessionLoadState(sessionId, 'loading', {
      message: 'Restarting the desktop gateway…',
    });
    if (sessionId === window.activeChatSessionId) syncActiveChat();
    let result;
    try {
      result = await window.prometheusGateway.restart('User restarted gateway from chat load notice');
    } catch (error) {
      result = { ok: false, error: String(error?.message || error || 'The desktop gateway could not be restarted.') };
    }
    if (result?.ok !== true && result?.restarting !== true) {
      setDesktopSessionLoadState(sessionId, 'error', {
        message: String(result?.error || 'The desktop gateway could not be restarted. Your local copy is still safe.'),
        gatewayUnavailable: true,
        offerGatewayRestart: true,
        code: String(result?.code || 'GATEWAY_UNAVAILABLE'),
      });
      if (sessionId === window.activeChatSessionId) syncActiveChat();
    }
    // A successful Electron restart reloads the main window after the new
    // backend is ready. Startup then restores this same selected session.
    return result;
  }
}

export async function openSession(id) {
  const sessionId = String(id || '').trim();
  if (!sessionId) return null;
  // Navigation ownership belongs to the click, not to a reused network
  // promise. In particular A -> B -> A must reactivate A immediately even if
  // the first A history request is still pending.
  const generation = ++desktopSessionOpenGeneration;
  return _openSession(sessionId, generation);
}

function markSessionUnread(sessionId) {
  const sess = window.chatSessions.find(s => s.id === sessionId);
  if (sess && sessionId !== window.activeChatSessionId) {
    const becameUnread = !sess.unread;
    sess.unread = true;
    if (becameUnread) window.scheduleSessionListRefresh?.();
  }
}

function upsertAutomatedSession(as, opts = {}) {
  if (!as || !as.id) return false;
  if (isInternalChatSession(as) || /^brain_/i.test(String(as.jobId || ''))) return false;
  const markUnread = opts.markUnread !== false;
  const mappedHistory = Array.isArray(as.history)
    ? as.history.map((m) => ({
        role: m.role === 'ai' ? 'assistant' : (m.role === 'assistant' ? 'assistant' : 'user'),
        content: String(m.content || ''),
        timestamp: Number(m.timestamp) || Date.now(),
        workStartedAt: m.workStartedAt,
        fileChanges: m.fileChanges,
        channel: String(m.channel || ''),
        channelLabel: String(m.channelLabel || ''),
      }))
    : [];
  const nextSession = {
    id: as.id,
    title: as.title || 'Automated Session',
    history: mappedHistory,
    processLog: [],
    creativeMode: normalizeCreativeMode(as.creativeMode),
    canvasProjectRoot: normalizeCanvasPath(as.canvasProjectRoot) || null,
    canvasProjectLabel: as.canvasProjectLabel || null,
    canvasProjectLink: normalizeCanvasProjectLink(as.canvasProjectLink),
    creativeSceneDoc: as.creativeSceneDoc || null,
    creativeSelectedId: as.creativeSelectedId || null,
    creativeTimelineMs: Number.isFinite(Number(as.creativeTimelineMs)) ? Number(as.creativeTimelineMs) : 0,
    creativeHistoryPast: Array.isArray(as.creativeHistoryPast) ? as.creativeHistoryPast : [],
    creativeHistoryFuture: Array.isArray(as.creativeHistoryFuture) ? as.creativeHistoryFuture : [],
    creativeHtmlMotionClip: as.creativeHtmlMotionClip || null,
    createdAt: Number(as.createdAt) || Date.now(),
    updatedAt: Date.now(),
    automated: true,
    jobName: as.jobName || '',
    source: String(as.source || ''),
    unread: markUnread,
  };
  if (/^auto_heartbeat_/i.test(String(as.id))) {
    // Keep older runs (folded from legacy per-run chats) in the agent's single thread.
    window.chatSessions = foldLegacyHeartbeatSessions(window.chatSessions);
    const prior = window.chatSessions.find(s => s.id === as.id);
    if (prior) nextSession.history = mergeHeartbeatHistories(nextSession.history, prior.history);
  }
  const existingIdx = window.chatSessions.findIndex(s => s.id === as.id);
  if (existingIdx === -1) window.chatSessions.push(nextSession);
	  else window.chatSessions[existingIdx] = { ...window.chatSessions[existingIdx], ...nextSession };
  saveChatSessions();
  if (typeof window.renderSessionsList === 'function') window.renderSessionsList();
  if (window.activeChatSessionId === as.id) {
    renderChatMessages();
    if (chatResourcesState.sessionId === as.id) loadChatResources({ sessionId: as.id, background: true });
  }
  return true;
}

const DEFAULT_CHAT_TOPBAR_SUBTITLE = 'Prometheus operator workspace';

export function syncChatTopbarTitle() {
  const titleEl = document.getElementById('page-title-text');
  const subEl = document.getElementById('page-title-sub');
  const contextTitleEl = document.getElementById('chat-context-title');
  const contextProjectEl = document.getElementById('chat-context-project');
  const contextProjectNameEl = document.getElementById('chat-context-project-name');
  if (!titleEl && !subEl && !contextTitleEl && !contextProjectEl && !contextProjectNameEl) return;

  const sessions = Array.isArray(window.chatSessions) ? window.chatSessions : [];
  const session = sessions.find((candidate) => String(candidate?.id || '') === String(window.activeChatSessionId || '')) || null;
  const titleOverride = window.__PROM_CHAT_TITLE_OVERRIDE;
  const hasTitleOverride = Boolean(
    String(titleOverride?.sessionId || '').trim()
      && String(titleOverride.sessionId) === String(window.activeChatSessionId || '')
  );
  const sessionTitle = hasTitleOverride
    ? String(titleOverride?.title || '').trim() || 'Chat'
    : String(session?.title || '').trim() || 'New chat';
  const titleOverrideSubtitle = hasTitleOverride ? String(titleOverride?.subtitle || '').trim() : '';
  const projectName = String(
    session?.projectName
      || session?.canvasProjectLabel
      || document.body?.dataset?.projectName
      || ''
  ).trim();
  const isProjectSession = Boolean(
    session?.projectId
      || document.body?.classList?.contains('in-project-session')
      || projectName
  );

  if (titleEl) titleEl.textContent = sessionTitle;
  if (subEl) subEl.textContent = titleOverrideSubtitle || (isProjectSession && projectName
    ? `Project · ${projectName}`
    : DEFAULT_CHAT_TOPBAR_SUBTITLE);
  if (contextTitleEl) contextTitleEl.textContent = sessionTitle;
  // Without a project, the other computer this chat works on.
  const computer = !projectName && String(session?.computerName || '');
  if (contextProjectNameEl) contextProjectNameEl.textContent = projectName || computer || '';
  if (contextProjectEl) {
    const showProject = Boolean(computer) || (isProjectSession && Boolean(projectName));
    contextProjectEl.hidden = !showProject;
    contextProjectEl.setAttribute('aria-hidden', String(!showProject));
  }
}
export function markSessionRead(sessionId, marker) {
  const sess = window.chatSessions.find(s => s.id === sessionId);
  if (!sess || sess.unread !== true) return false;
  if (!marker || (Number(sess.lastAssistantAt) > marker.readAt && Number(sess.readAt) >= marker.readAt)) return false;
  sess.unread = Number(sess.lastAssistantAt) > marker.readAt;
  sess.readAt = Math.max(sess.readAt || 0, postSharedRead(sessionId, marker)); // clears it on mobile/other windows too
  saveChatSessions();
  window.scheduleSessionListRefresh?.();
  return true;
}

// ---- Mode switching ----
function setMode(mode) {
  const validModes = ['chat', 'bgtasks', 'schedule', 'teams', 'proposals', 'audit', 'memory'];
  if (!validModes.includes(mode)) mode = 'chat';
  window.currentMode = mode;

  // Activate v2 sidebar nav items
  validModes.forEach((m) => {
    const el = document.getElementById(`nav-${m}`);
    if (el) el.classList.toggle('active', m === mode);
  });
  // More popover items
  ['audit', 'memory'].forEach(m => {
    const el = document.getElementById(`nav-${m}`);
    if (el) el.classList.toggle('active', m === mode);
  });
  const moreBtn = document.getElementById('moreNavBtn');
  if (moreBtn) moreBtn.classList.toggle('active', mode === 'audit' || mode === 'memory');
  if (typeof window.closeMorePopover === 'function') window.closeMorePopover();

  // Update page title in topbar
  const pageTitles = {
    chat: ['Chat', 'Prometheus operator workspace'],
    bgtasks: ['Tasks', 'Background task queue'],
    schedule: ['Schedule', 'Recurring + one-off jobs'],
    teams: ['Teams', 'Managed agent teams'],
    proposals: ['Proposals', 'Awaiting approval'],
    audit: ['Audit Log', 'Non-main agent runs'],
    memory: ['Memory Graph', 'Knowledge web'],
  };
  const parts = pageTitles[mode] || ['Chat', ''];
  const titleEl = document.getElementById('page-title-text');
  const subEl = document.getElementById('page-title-sub');
  if (titleEl) titleEl.textContent = parts[0];
  if (subEl) subEl.textContent = parts[1];
  if (mode === 'chat') syncChatTopbarTitle();

  // Toggle view panels
  const viewMap = {
    chat: 'chat-view',
    bgtasks: 'bgtasks-view',
    schedule: 'schedule-view',
    teams: 'teams-view',
    proposals: 'proposals-view',
    audit: 'audit-view',
    memory: 'memory-view',
  };
  Object.entries(viewMap).forEach(([m, viewId]) => {
    const el = document.getElementById(viewId);
    if (el) el.style.display = m === mode ? 'flex' : 'none';
  });

  // In v2 layout: sidebar is always visible; main-shell hidden for non-chat modes
  const mainEl = document.querySelector('main.main-shell');
  if (mainEl) mainEl.style.display = mode === 'chat' ? '' : 'none';
  // Right panel: close when switching away from chat; hide toggle on non-chat pages
  const rightPanel = document.getElementById('right-panel');
  const toggleBtn = document.getElementById('drawerToggle');
  if (mode !== 'chat') {
    if (rightPanel) {
      rightPanel.classList.remove('open');
      syncRightPanelDockState();
      rightPanel.style.removeProperty('width');
      rightPanel.style.removeProperty('min-width');
      rightPanel.style.removeProperty('max-width');
    }
    document.body.classList.add('right-collapsed');
    if (toggleBtn) { toggleBtn.classList.remove('active'); toggleBtn.style.display = 'none'; }
  } else {
    document.body.classList.toggle('right-collapsed', !(rightPanel?.classList.contains('open')));
    if (toggleBtn) toggleBtn.style.display = '';
  }
  if (typeof window._syncPageViewPositions === 'function') window._syncPageViewPositions();

  // Load data for selected page
  if (mode === 'bgtasks' && typeof window.refreshBgTasks === 'function') window.refreshBgTasks();
  if (mode === 'schedule' && typeof window.refreshSchedules === 'function') window.refreshSchedules();
  if (mode === 'teams') {
    const badge = document.getElementById('teams-badge');
    if (badge) badge.style.display = 'none';
    if (typeof window.teamsPageActivate === 'function') window.teamsPageActivate();
    else if (typeof window.refreshTeams === 'function') window.refreshTeams();
  }
  if (mode === 'proposals') {
    if (typeof window.loadProposals === 'function') window.loadProposals();
    const badge = document.getElementById('proposals-badge');
    if (badge) badge.style.display = 'none';
  }
  if (mode === 'audit' && typeof window.loadAuditLog === 'function') window.loadAuditLog();
  if (mode === 'memory' && typeof window.memoryPageActivate === 'function') window.memoryPageActivate();
}

// ---- Proposals — EXTRACTED to src/pages/ProposalsPage.js (F3b) ----
// Functions: loadProposals, renderProposals, updateProposalBadge,
//            jumpToProposalSession, approveProposal, denyProposal

// ---- Sidebar tabs ----
function setSidebarTab(tab) {
  // Map old tab names to new seg tab names
  const tabMap = { jobs: 'chats', skills: 'skills', projects: 'projects' };
  const newTab = tabMap[tab] || tab;
  if (typeof window.setSidebarSegTab === 'function') {
    window.setSidebarSegTab(newTab);
  }
}

// ---- Agent mode toggle ----
function updateAgentMode() {
  window.useAgentMode = document.getElementById('agent-mode-toggle').checked;
  document.getElementById('agent-mode-label').textContent = window.useAgentMode ? 'Agent' : 'Chat';
  document.getElementById('agent-mode-badge').classList.toggle('visible', window.useAgentMode);
  refreshActiveSlashCommandChrome();
}

function clearChat() {
  window.chatHistory = [];
  persistActiveChat();
  renderChatMessages();
}
window.loadTerminalSessions = loadTerminalSessions;
window.syncActiveChat = syncActiveChat;
window.syncChatTopbarTitle = syncChatTopbarTitle;
window.persistActiveChat = persistActiveChat;
window.newChatSession = newChatSession;
window.reopenDesktopDraftChatSession = reopenDesktopDraftChatSession;
window.openTerminalSession = openTerminalSession;
window.toggleSessionsEditMode = toggleSessionsEditMode;
window.deleteChatSession = deleteChatSession;
window.openSession = openSession;
window.retryOpenSession = retryOpenSession;
window.restartGatewayForSession = restartGatewayForSession;
window.markSessionUnread = markSessionUnread;
window.upsertAutomatedSession = upsertAutomatedSession;
window.setSidebarTab = setSidebarTab;
window.updateAgentMode = updateAgentMode;
window.clearChat = clearChat;

// Imports are read-only bindings, so other modules change this state through its owner.
export function setDesktopSessionOpenGeneration(value) { return (desktopSessionOpenGeneration = value); }
