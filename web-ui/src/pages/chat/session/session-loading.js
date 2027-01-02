// Load sessions from the server and normalize stored records.
import { attentionFieldsFromServer, applySharedReadState } from '../../../features/chat/thread-attention.js';
import { dropVerifiedLegacyDeliveryCopies } from '../../../features/chat/runtime/desktop-delivery-row.js';
import { CHAT_SESSIONS_KEY } from '../shared.js';
import { applyDesktopInitialHistoryPage, desktopManualCompact, syncDesktopChatRuntime } from '../runtime.js';
import { normalizeCreativeMode } from '../creative/mode.js';
import {
  desktopSessionOpenGeneration, isDesktopGatewayLoadError, setDesktopSessionLoadState, setDesktopSessionOpenGeneration,
  syncActiveChat,
} from './session-switch.js';
import {
  generateSessionId, getChatSessionById, getSessionLastMessageAt, hasPersistableChatSessionContent, isAssistantLikeMessage,
  isInternalChatMessage, isInternalChatSession, recallActiveChatSessionId, setAgentSessionId, setDraftChatSession,
} from './session-store.js';
import { fetchJsonWithTimeout, readDesktopActiveChatRun } from '../stream/active-runs.js';
import { scheduleChatContextWindowRefresh } from '../context-window.js';
import { hasSessionThinkingState } from '../stream/stream-state.js';
import { normalizeCanvasProjectLink } from '../canvas/project.js';
import { isOrphanDeliveryStubSession, saveChatSessions } from './session-storage.js';
import { applyAutoSessionTitleOnce } from './session-titles.js';
import { mergeProcessEntryLists, processEntriesForMessage } from '../stream/process-log.js';
import {
  collapseDuplicateAssistantMessages, mergeChatMessageMetadata, mergeRecoveredTraceLists, mergeServerAndLocalHistory,
  normalizeChatHistoryTimestamps, reconcileChatHistoryAfterMerge,
} from './history-merge.js';
import { isDesktopVoiceRoomSession, resetDesktopVoiceRoomState, syncDesktopVoiceRoomForSession } from '../voice/room.js';
import { normalizeCanvasPath } from '../canvas/paths.js';

async function fetchChatSessionSummariesWithRetry() {
  const url = '/api/sessions?scope=all&includeAutomated=1&limit=160&offset=0';
  // Don't discard a slow, healthy first response under load. Keep the original
  // 14.5s request + 2.7s backoff ceiling and four tries for fast warmup failures.
  const deadline = performance.now() + 17_200;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    const data = await fetchJsonWithTimeout(url, Math.min(5000, remaining));
    if (data && Array.isArray(data.sessions) && (data.sessions.length > 0 || Number(data.total || 0) === 0)) {
      return data;
    }
    const delay = 400 + attempt * 500;
    if (attempt === 3 || performance.now() + delay >= deadline) break;
    await new Promise(resolve => setTimeout(resolve, delay));
  }
  return null;
}

// Heartbeat output used to create one sidebar chat per run (heartbeat_<agent>_<ms>).
// It now lives in one stable thread per agent (auto_heartbeat_<agent>). Fold any
// legacy per-run entries into that thread so the sidebar shows one chat per agent.
const LEGACY_HEARTBEAT_RUN_ID_RE = /^heartbeat_(.+)_(\d{10,})$/;
function heartbeatMessageKey(m) {
  return `${m?.role === 'ai' ? 'assistant' : m?.role} ${String(m?.content || '').slice(0, 200)}`;
}
export function mergeHeartbeatHistories(base, extra) {
  const out = Array.isArray(base) ? base.slice() : [];
  const seen = new Set(out.map(heartbeatMessageKey));
  for (const m of Array.isArray(extra) ? extra : []) {
    const key = heartbeatMessageKey(m);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(m);
  }
  return out.sort((a, b) => (Number(a?.timestamp) || 0) - (Number(b?.timestamp) || 0));
}
export function foldLegacyHeartbeatSessions(list) {
  if (!Array.isArray(list) || !list.some((s) => LEGACY_HEARTBEAT_RUN_ID_RE.test(String(s?.id || '')))) return list;
  const kept = [];
  const threads = new Map();
  for (const s of list) {
    const id = String(s?.id || '');
    const legacy = LEGACY_HEARTBEAT_RUN_ID_RE.exec(id);
    const stableMatch = /^auto_heartbeat_(.+)$/.exec(id);
    const agentId = legacy ? legacy[1] : (stableMatch ? stableMatch[1] : '');
    if (!agentId) { kept.push(s); continue; }
    const threadId = `auto_heartbeat_${agentId}`;
    const prev = threads.get(threadId);
    if (!prev) {
      const seeded = { ...s, id: threadId, title: `💓 ${agentId} heartbeat`, automated: true };
      threads.set(threadId, seeded);
      kept.push(seeded);
      continue;
    }
    prev.history = mergeHeartbeatHistories(prev.history, s.history);
    prev.unread = Boolean(prev.unread || s.unread);
    prev.createdAt = Math.min(Number(prev.createdAt) || Date.now(), Number(s.createdAt) || Date.now());
    prev.updatedAt = Math.max(Number(prev.updatedAt) || 0, Number(s.updatedAt) || 0);
  }
  return kept;
}

function setChatSessions(next) {
  const sessions = foldLegacyHeartbeatSessions(Array.isArray(next) ? next : [])
    .filter((session) => !isInternalChatSession(session))
    .filter(hasPersistableChatSessionContent);
  if (typeof window.setChatSessionsRef === 'function') {
    return window.setChatSessionsRef(sessions);
  }
  window.chatSessions = sessions;
  return window.chatSessions;
}

function normalizeExternalImportSummary(value) {
  if (!value || typeof value !== 'object') return null;
  const source = value.source && typeof value.source === 'object' ? value.source : {};
  const provider = String(source.provider || '').trim().slice(0, 80);
  const adapter = String(source.adapter || '').trim().slice(0, 120);
  if (!provider && !adapter) return null;
  return {
    version: Number(value.version || 1) || 1,
    source: {
      provider,
      adapter,
      sourceLabel: String(source.sourceLabel || '').trim().slice(0, 120),
      sourceAccountId: String(source.sourceAccountId || '').trim().slice(0, 160) || undefined,
    },
    continuation: 'prometheus',
    sourceResume: 'unsupported',
    importedAt: Number(value.importedAt || 0) || 0,
  };
}

function isDesktopGatewayRestartCheckpointMessage(msg) {
  if (!isAssistantLikeMessage(msg)) return false;
  if (String(msg?.messageKind || '').trim().toLowerCase() === 'restart_checkpoint') return true;
  return /^\[(?:Hot restart checkpoint: planned by this chat|Interrupted by gateway restart)\]/i
    .test(String(msg?.content || '').trim());
}

function foldDesktopGatewayRestartCheckpoints(history) {
  const list = Array.isArray(history) ? history : [];
  const out = [];
  const prependedCheckpointTraces = new Map();
  for (let index = 0; index < list.length; index += 1) {
    const checkpoint = list[index];
    if (!isDesktopGatewayRestartCheckpointMessage(checkpoint)) {
      out.push(checkpoint);
      continue;
    }
    const checkpointRequest = String(checkpoint?.clientRequestId || checkpoint?._clientRequestId || '').trim();
    let target = null;
    for (let next = index + 1; next < list.length; next += 1) {
      const candidate = list[next];
      if (String(candidate?.role || '').toLowerCase() === 'user') break;
      if (isDesktopGatewayRestartCheckpointMessage(candidate)) continue;
      if (!isAssistantLikeMessage(candidate)) break;
      const candidateRequest = String(candidate?.clientRequestId || candidate?._clientRequestId || '').trim();
      if (checkpointRequest && candidateRequest && checkpointRequest !== candidateRequest) break;
      target = candidate;
      break;
    }
    if (!target) {
      for (let previous = out.length - 1; previous >= 0; previous -= 1) {
        const candidate = out[previous];
        if (String(candidate?.role || '').toLowerCase() === 'user') break;
        if (!isAssistantLikeMessage(candidate)) break;
        const candidateRequest = String(candidate?.clientRequestId || candidate?._clientRequestId || '').trim();
        if (checkpointRequest && candidateRequest && checkpointRequest !== candidateRequest) break;
        target = candidate;
        break;
      }
    }
    if (target) {
      // The checkpoint's trace happened BEFORE the target's when the target is
      // the resumed answer that follows it. Merging it after the target's own
      // entries put pre-restart work below post-restart work, and the newest-500
      // cap then cut the earliest pre-restart rows off entirely. Prepend it and
      // keep a wider window so the stream reads as one continuous run.
      const targetIsLater = !out.includes(target);
      if (targetIsLater) {
        // Several checkpoints can precede one resumed answer (initiated,
        // then succeeded). Accumulate them in order before the answer's own
        // entries instead of prepending each one in turn (which reversed them).
        let acc = prependedCheckpointTraces.get(target);
        if (!acc) {
          acc = {
            own: {
              processEntries: Array.isArray(target.processEntries) ? target.processEntries : [],
              liveTraceEntries: Array.isArray(target.liveTraceEntries) ? target.liveTraceEntries : [],
            },
            before: { processEntries: [], liveTraceEntries: [] },
          };
          prependedCheckpointTraces.set(target, acc);
        }
        for (const key of ['processEntries', 'liveTraceEntries']) {
          const before = Array.isArray(checkpoint[key]) ? checkpoint[key] : [];
          if (!before.length) continue;
          acc.before[key] = acc.before[key].concat(before);
          target[key] = mergeRecoveredTraceLists(acc.before[key], acc.own[key]).slice(-1500);
        }
        const { processEntries: _pe, liveTraceEntries: _lt, ...rest } = checkpoint;
        mergeChatMessageMetadata(target, rest);
        continue;
      }
      mergeChatMessageMetadata(target, checkpoint);
      continue;
    }
    // Folding is only safe once the checkpoint has actually been attached to the
    // turn it belongs to. With no assistant row to carry it, dropping it here
    // would erase the only visible evidence that anything happened: an
    // unexpected crash whose answer never arrived renders as a user message
    // followed by silence. Keep the row so a planned suspension and a real
    // interruption stay distinguishable, including for a client that loads
    // during the gap before a resumed answer exists.
    out.push(checkpoint);

  }
  return out;
}

function normalizeStoredSession(session) {
  const history = reconcileChatHistoryAfterMerge(
    collapseDuplicateAssistantMessages(
      normalizeChatHistoryTimestamps(
        foldDesktopGatewayRestartCheckpoints(dropVerifiedLegacyDeliveryCopies(Array.isArray(session?.history) ? session.history : []))
          .filter((msg) => !isInternalChatMessage(msg))
      )
    )
  );
  const normalizedTitleSession = {
    title: session?.title,
    autoTitleLocked: session?.autoTitleLocked === true,
  };
  applyAutoSessionTitleOnce(normalizedTitleSession, history);
  const title = normalizedTitleSession.title || 'New chat';
  // If processLog was cleared by a localStorage quota fallback but history messages still carry
  // their processEntries, rebuild the flat processLog from those entries so the process log
  // panel is not empty on the next page load.
  const existingProcessLog = Array.isArray(session?.processLog) ? session.processLog : [];
  const processLog = existingProcessLog.length > 0
    ? existingProcessLog
    : history.flatMap((m) => processEntriesForMessage(m));
  return {
    ...session,
    title,
    autoTitleLocked: normalizedTitleSession.autoTitleLocked === true,
    history,
    processLog,
    creativeMode: normalizeCreativeMode(session?.creativeMode),
    canvasProjectRoot: normalizeCanvasPath(session?.canvasProjectRoot) || null,
    canvasProjectLabel: session?.canvasProjectLabel || null,
    canvasProjectLink: normalizeCanvasProjectLink(session?.canvasProjectLink),
    creativeSceneDoc: session?.creativeSceneDoc || null,
    creativeSelectedId: session?.creativeSelectedId || null,
    creativeTimelineMs: Number.isFinite(Number(session?.creativeTimelineMs)) ? Number(session.creativeTimelineMs) : 0,
    creativeHistoryPast: Array.isArray(session?.creativeHistoryPast) ? session.creativeHistoryPast : [],
    creativeHistoryFuture: Array.isArray(session?.creativeHistoryFuture) ? session.creativeHistoryFuture : [],
    creativeHtmlMotionClip: session?.creativeHtmlMotionClip || null,
    mainChatGoal: session?.mainChatGoal || null,
    mainChatGoalHistory: Array.isArray(session?.mainChatGoalHistory) ? session.mainChatGoalHistory : [],
    sideChat: session?.sideChat === true,
    parentSessionId: session?.parentSessionId || null,
    voiceRoom: session?.voiceRoom && typeof session.voiceRoom === 'object' ? session.voiceRoom : null,
    externalImport: normalizeExternalImportSummary(session?.externalImport),
    sidebarOrder: Number.isFinite(Number(session?.sidebarOrder)) ? Number(session.sidebarOrder) : null,
  };
}

function normalizeStoredSessionStub(session) {
  const normalized = normalizeStoredSession(session);
  const stub = {
    ...normalized,
    history: [],
    processLog: [],
    _needsServerLoad: true,
  };
  // Keep the small durable snapshot available for a later click without
  // serializing it back into the lightweight startup index.
  Object.defineProperty(stub, '_startupCachedSession', {
    value: normalized,
    writable: true,
    configurable: true,
    enumerable: false,
  });
  return stub;
}

export function hydrateStoredSessionStubForOpen(session) {
  if (!session || !session._needsServerLoad || (Array.isArray(session.history) && session.history.length > 0)) return session;
  try {
    const cached = session._startupCachedSession;
    let hydrated = cached && typeof cached === 'object' ? cached : null;
    if (!hydrated) {
      const parsed = JSON.parse(localStorage.getItem(CHAT_SESSIONS_KEY) || '[]');
      if (!Array.isArray(parsed)) return session;
      const stored = parsed.find((entry) => String(entry?.id || '') === String(session.id || ''));
      if (!stored) return session;
      hydrated = normalizeStoredSession(stored);
    }
    if (Array.isArray(hydrated.history) && hydrated.history.length > 0) {
      session.history = hydrated.history;
      session.processLog = hydrated.processLog;
      session.historyPage = hydrated.historyPage;
      session.messageCount = Math.max(Number(session.messageCount || 0), hydrated.history.length);
    }
    delete session._startupCachedSession;
  } catch (error) {
    console.warn('[ChatPage] Could not hydrate selected session from local cache.', error);
  }
  return session;
}

function loadStoredSessionStubsForStartup() {
  try {
    const raw = localStorage.getItem(CHAT_SESSIONS_KEY) || '[]';
    if (raw.length > 250000) {
      console.warn('[ChatPage] Skipping large local session cache during startup; using server summaries instead.');
      return [];
    }
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((entry) => !isOrphanDeliveryStubSession(entry)).map(normalizeStoredSessionStub) : [];
  } catch {
    return [];
  }
}

export function sessionStubFromServer(s) {
  const channel = String(s.channel || 'web');
  const projectId = String(s.projectId || '').trim();
  const preview = String(s.lastMessagePreview || s.preview || '').replace(/\s+/g, ' ').trim();
  return normalizeStoredSession({
    id: s.id,
    title: s.title || preview || s.id,
    preview,
    lastMessage: preview,
    lastMessagePreview: preview,
    history: [],
    processLog: [],
    creativeMode: s.creativeMode,
    canvasProjectRoot: s.canvasProjectRoot,
    canvasProjectLabel: s.canvasProjectLabel,
    canvasProjectLink: s.canvasProjectLink,
    creativeSceneDoc: s.creativeSceneDoc,
    creativeSelectedId: s.creativeSelectedId,
    creativeTimelineMs: s.creativeTimelineMs,
    creativeHistoryPast: Array.isArray(s.creativeHistoryPast) ? s.creativeHistoryPast : [],
    creativeHistoryFuture: Array.isArray(s.creativeHistoryFuture) ? s.creativeHistoryFuture : [],
    creativeHtmlMotionClip: s.creativeHtmlMotionClip || null,
    mainChatGoal: s.mainChatGoal || null,
    pinnedAt: Number(s.pinnedAt || 0) || null,
    sidebarOrder: Number.isFinite(Number(s.sidebarOrder)) ? Number(s.sidebarOrder) : null,
    settledAt: Number(s.settledAt || 0) || null,
    settled: s.settled === true || Number(s.settledAt || 0) > 0,
    activeRun: s.activeRun === true,
    ...attentionFieldsFromServer(s),
    createdAt: s.createdAt || Date.now(),
    updatedAt: s.lastActiveAt || s.createdAt || Date.now(),
    lastMessageAt: s.lastMessageAt || s.lastActiveAt || s.createdAt || Date.now(),
    messageCount: Number.isFinite(Number(s.messageCount)) ? Math.max(0, Math.floor(Number(s.messageCount))) : 0,
    chatModelRoute: s.chatModelRoute && typeof s.chatModelRoute === 'object' ? s.chatModelRoute : null,
    channel,
    voiceRoom: s.voiceRoom && typeof s.voiceRoom === 'object' ? s.voiceRoom : null,
    lastOrigin: s.lastOrigin && typeof s.lastOrigin === 'object' ? s.lastOrigin : undefined,
    externalImport: normalizeExternalImportSummary(s.externalImport),
    projectId: projectId || null,
    projectName: projectId ? (String(s.projectName || '').trim() || null) : null,
    executionDeviceId: s.executionDeviceId || s.computer?.id || '',

    computerName: String(s.computerName || ''),
    source: projectId ? 'project' : (channel !== 'web' ? channel : undefined),
    automated: channel !== 'web',
    _needsServerLoad: true,
  });
}

export function mergeServerSessionSummaries(summaries) {
  if (!Array.isArray(summaries) || summaries.length === 0) return;
  window.chatSessions = Array.isArray(window.chatSessions) ? window.chatSessions : [];
  const byId = new Map(window.chatSessions.map(s => [String(s.id), s]));
  let pinsChanged = false;
  for (const serverSession of summaries) {
    if (!serverSession?.id) continue;
    if (isInternalChatSession(serverSession)) continue;
    if (Array.isArray(window._pinnedChats)) {
      const pinIndex = window._pinnedChats.indexOf(String(serverSession.id));
      const serverPinned = Number(serverSession.pinnedAt || 0) > 0;
      if (serverPinned && pinIndex === -1) {
        window._pinnedChats.push(String(serverSession.id));
        pinsChanged = true;
      } else if (!serverPinned && pinIndex !== -1) {
        window._pinnedChats.splice(pinIndex, 1);
        pinsChanged = true;
      }
    }
    const serverStub = sessionStubFromServer(serverSession);
    const sessionId = String(serverSession.id);
    const existing = byId.get(sessionId);
    const activeRun = hasSessionThinkingState(sessionId)
      ? window._sessionThinking[sessionId] === true
      : serverStub.activeRun === true;
    if (existing) {
      const serverUpdatedAt = Number(serverStub.updatedAt || 0);
      const localUpdatedAt = Number(existing.updatedAt || existing.createdAt || 0);
      const serverLastMessageAt = Number(serverStub.lastMessageAt || 0);
      const localLastMessageAt = Number(existing.lastMessageAt || getSessionLastMessageAt(existing) || 0);
      Object.assign(existing, {
        title: existing.autoTitleLocked === true ? existing.title : (serverStub.title || existing.title),
        autoTitleLocked: existing.autoTitleLocked === true || serverStub.autoTitleLocked === true,
        createdAt: existing.createdAt || serverStub.createdAt,
        updatedAt: Math.max(localUpdatedAt, serverUpdatedAt) || serverStub.updatedAt,
        lastMessageAt: Math.max(localLastMessageAt, serverLastMessageAt) || existing.lastMessageAt || serverStub.lastMessageAt || 0,
        preview: String(serverStub.preview || existing.preview || '').trim(),
        lastMessage: String(serverStub.lastMessage || existing.lastMessage || '').trim(),
        lastMessagePreview: String(serverStub.lastMessagePreview || existing.lastMessagePreview || '').trim(),
        messageCount: Math.max(Number(existing.messageCount || 0), Number(serverStub.messageCount || 0), Array.isArray(existing.history) ? existing.history.length : 0),
        chatModelRoute: serverStub.chatModelRoute || existing.chatModelRoute || null,
        channel: serverStub.channel || existing.channel,
        voiceRoom: serverStub.voiceRoom || existing.voiceRoom || null,
        lastOrigin: serverStub.lastOrigin || existing.lastOrigin,
        externalImport: serverStub.externalImport || existing.externalImport || null,
        source: serverStub.source || existing.source,
        projectId: serverStub.projectId || existing.projectId || null,
        projectName: serverStub.projectName || existing.projectName || null,
        executionDeviceId: serverStub.executionDeviceId,

        computerName: serverStub.computerName,
        automated: existing.automated || serverStub.automated,
        creativeMode: existing.creativeMode ?? serverStub.creativeMode,
        canvasProjectRoot: existing.canvasProjectRoot || serverStub.canvasProjectRoot,
        canvasProjectLabel: existing.canvasProjectLabel || serverStub.canvasProjectLabel,
        canvasProjectLink: existing.canvasProjectLink || serverStub.canvasProjectLink,
        mainChatGoal: serverStub.mainChatGoal || existing.mainChatGoal || null,
        pinnedAt: serverStub.pinnedAt || null,
        sidebarOrder: serverStub.sidebarOrder ?? existing.sidebarOrder ?? null,
        settledAt: serverStub.settledAt || null,
        settled: serverStub.settled === true,
        activeRun,
        ...attentionFieldsFromServer(serverSession),
      });
      applySharedReadState(existing, window.activeChatSessionId);
      const hasHistoryButNoProcessLog = Array.isArray(existing.history) && existing.history.length > 0
        && (!Array.isArray(existing.processLog) || existing.processLog.length === 0);
      if (serverUpdatedAt > localUpdatedAt + 250 || !Array.isArray(existing.history) || existing.history.length === 0 || hasHistoryButNoProcessLog) {
        existing._needsServerLoad = true;
      }
    } else {
      const newSession = { ...serverStub, activeRun };
      applySharedReadState(newSession, window.activeChatSessionId);
      window.chatSessions.push(newSession);
      byId.set(sessionId, newSession);
    }
  }
  if (pinsChanged) localStorage.setItem('prometheus_pinned_chats', JSON.stringify(window._pinnedChats || []));
  window.chatSessions.sort((a, b) => chatSessionSortTime(b) - chatSessionSortTime(a));
}

// ChatPage is an ES module. `getSessionSortTime` lives in the legacy sidebar
// module, so the bare call here threw a ReferenceError on every summary merge.
// That aborted desktop startup right after the summary fetch: the remembered
// chat never loaded its history (stuck on a 1-message stub, "my last message
// disappeared") and the 45s summary refresh silently failed forever.
function chatSessionSortTime(s) {
  if (typeof window.getSessionSortTime === 'function') {
    try { return Number(window.getSessionSortTime(s)) || 0; } catch {}
  }
  // Same rank as legacy-desktop-bootstrap getSessionSortTime: a drag rank holds
  // only until the chat has newer activity.
  const sidebarOrder = Number(s?.sidebarOrder);
  const activity = (Number(s?.lastMessageAt || s?.lastActiveAt || s?.updatedAt || s?.createdAt || 0) || 0) * 1000;
  if (s?.sidebarOrder !== null && s?.sidebarOrder !== undefined && Number.isFinite(sidebarOrder)) return Math.max(sidebarOrder, activity);
  return activity;
}

// Fetch a single session's full history from the server and populate the stub.
export async function _loadSessionFromServer(id, options = {}) {
  if (/^(brain_thought_|brain_dream_|brain_dream_cleanup_|subagent_chat_|task_recovery_|task_resume_brief_)/i.test(String(id || ''))) {
    return { ok: true, skipped: true };
  }
  const sess = window.chatSessions.find(s => s.id === id);
  const force = options.force === true;
  if (!sess) return { ok: false, reason: 'missing_session' };
  if (!force && !sess._needsServerLoad) return { ok: true, cached: true, session: sess };
  // An active SSE turn keeps a reference to these arrays while it appends the
  // final assistant message. Keep the references stable across an async
  // recovery fetch; assigning a new array here detaches that turn and makes it
  // appear to disappear until the next server refresh.
  const historyRef = Array.isArray(sess.history) ? sess.history : [];
  const processLogRef = Array.isArray(sess.processLog) ? sess.processLog : [];
  if (sess.history !== historyRef) sess.history = historyRef;
  if (sess.processLog !== processLogRef) sess.processLog = processLogRef;
  try {
    const params = new URLSearchParams();
    if (options.full === true) {
      params.set('full', '1');
    } else {
      params.set('historyLimit', String(Math.max(20, Math.min(300, Number(options.historyLimit || 80)))));
      params.set('processLimit', String(Math.max(40, Math.min(500, Number(options.processLimit || 240)))));
      params.set('includeToolLog', '0');
      // Only explicit full-trace refreshes ask for fullProcess. Opening a working
      // chat used to imply it via `recovery`, which pulled 5-10 MB (5-10 s) per
      // open; the active run's trace is replayed from the stream right after.
      if (options.fullProcess === true) params.set('fullProcess', '1');
    }
    const query = params.toString();
    const data = options.initialPage ?? await fetchJsonWithTimeout(
      `/api/sessions/${encodeURIComponent(id)}${query ? `?${query}` : ''}`,
      10000,
      { throwOnHttpError: true, throwOnError: true, signal: options.signal },
    );
    const s = data?.session;
    if (!s) throw new Error('The desktop gateway returned no session data.');
    const localHistory = historyRef.slice();
    const localProcessLog = processLogRef.slice();
    const serverHistory = (s.history || [])
      .filter((m) => !isInternalChatMessage(m))
      .map(m => ({
        ...m,
        role: m.role,
        content: m.content || '',
        timestamp: m.timestamp,
      }));
    // Include anything appended while the fetch was in flight, even if
    // another lifecycle path temporarily swapped the session field. Then
    // commit into the original array so the owning stream sees the merge.
    const currentHistory = Array.isArray(sess.history) ? sess.history : historyRef;
    const historyToMerge = currentHistory === historyRef
      ? currentHistory
      : [...localHistory, ...currentHistory];
    // The gateway already hides covered legacy delivery copies; a cached local
    // copy is dropped here once its keyed row has merged in.
    const mergedHistory = dropVerifiedLegacyDeliveryCopies(mergeServerAndLocalHistory(historyToMerge, serverHistory));
    historyRef.splice(0, historyRef.length, ...mergedHistory);
    sess.history = historyRef;
    applyDesktopInitialHistoryPage(sess, s, localHistory.length);
    const serverProcessLog = Array.isArray(s.processLog) ? s.processLog : [];
    const currentProcessLog = Array.isArray(sess.processLog) ? sess.processLog : processLogRef;
    const processLogToMerge = currentProcessLog === processLogRef
      ? currentProcessLog
      : [...localProcessLog, ...currentProcessLog];
    const messageProcessLog = historyRef.flatMap((m) => processEntriesForMessage(m));
    const mergedProcessLog = mergeProcessEntryLists(processLogToMerge, serverProcessLog, messageProcessLog);
    processLogRef.splice(0, processLogRef.length, ...mergedProcessLog);
    sess.processLog = processLogRef;
    sess.creativeMode = normalizeCreativeMode(s.creativeMode);
    sess.projectId = String(s.projectId || sess.projectId || '').trim() || null;
    sess.projectName = String(s.projectName || sess.projectName || '').trim() || null;
    sess.executionDeviceId = s.executionDeviceId || s.computer?.id || '';

    sess.computerName = String(s.computerName || '');
    sess.canvasProjectRoot = normalizeCanvasPath(s.canvasProjectRoot) || null;
    sess.canvasProjectLabel = s.canvasProjectLabel || null;
    sess.canvasProjectLink = normalizeCanvasProjectLink(s.canvasProjectLink);
    // Conversation refresh is not a video edit: this endpoint may omit the
    // client-owned scene, including captions just committed by a tool call.
    const hasLocalVideoEdit = sess.creativeMode === 'video' && sess.videoSceneIntentionallyEmpty !== undefined && sess.creativeSceneDoc;
    if (!hasLocalVideoEdit) sess.creativeSceneDoc = s.creativeSceneDoc || null;
    sess.creativeSelectedId = s.creativeSelectedId || null;
    sess.creativeTimelineMs = Number.isFinite(Number(s.creativeTimelineMs)) ? Number(s.creativeTimelineMs) : 0;
    sess.creativeHtmlMotionClip = s.creativeHtmlMotionClip || null;
    sess.mainChatGoal = s.mainChatGoal || null;
    sess.chatModelRoute = s.chatModelRoute && typeof s.chatModelRoute === 'object' ? s.chatModelRoute : (sess.chatModelRoute || null);
    sess.pinnedAt = Number(s.pinnedAt || 0) || null;
    sess.settledAt = Number(s.settledAt || 0) || null;
    sess.settled = s.settled === true || Number(s.settledAt || 0) > 0;
    sess.mainChatGoalHistory = Array.isArray(s.mainChatGoalHistory) ? s.mainChatGoalHistory : [];
    if (s.autoTitleLocked === true && String(s.title || '').trim()) {
      sess.title = String(s.title || '').trim();
      sess.autoTitleLocked = true;
    }
    const channel = String(s.channel || sess.source || '').trim();
    if (channel && channel !== 'web') {
      sess.source = channel;
      sess.automated = true;
    }
    sess.channel = channel || sess.channel || 'web';
    sess.voiceRoom = s.voiceRoom && typeof s.voiceRoom === 'object'
      ? s.voiceRoom
      : (sess.voiceRoom || null);
    sess.externalImport = normalizeExternalImportSummary(s.externalImport) || normalizeExternalImportSummary(sess.externalImport);
    applyAutoSessionTitleOnce(sess, sess.history);
    sess.createdAt = s.createdAt || sess.createdAt;
    sess.updatedAt = s.lastActiveAt || sess.updatedAt;
    sess.lastMessageAt = s.lastMessageAt || getSessionLastMessageAt(sess);
    const lastMessage = [...(sess.history || [])].reverse().find((message) => {
      const role = String(message?.role || '').toLowerCase();
      return ['user', 'assistant', 'ai'].includes(role) && String(message?.content || '').trim();
    });
    const preview = String(lastMessage?.content || '').replace(/\s+/g, ' ').trim();
    if (preview) {
      sess.preview = preview.slice(0, 220);
      sess.lastMessage = sess.preview;
      sess.lastMessagePreview = sess.preview;
    }
    delete sess._needsServerLoad;
    setDesktopSessionLoadState(id, 'ready');
    // A reload during /compact joins the same gateway operation by request id.
    desktopManualCompact.resumeFromTranscript(id);
    syncDesktopChatRuntime(sess, { source: 'desktop-initial-page', pageInfo: sess.historyPage });
    saveChatSessions();
    if (window.activeChatSessionId === id) {
      scheduleChatContextWindowRefresh(250);
      window.refreshActiveChatModelRoute?.();
    }
    return { ok: true, session: sess };
  } catch (error) {
    // Keep the stub eligible for a later refresh and keep the selected chat
    // visibly distinct from a real new-chat draft. A failed read must never
    // erase the cached transcript or silently fall through to the welcome UI.
    sess._needsServerLoad = true;
    if (options.signal?.aborted) {
      // Superseded by a newer chat open. Not an error: the next open of this
      // chat reloads it (opens always force a server refresh).
      return { ok: false, aborted: true };
    }
    // Only an explicit gateway signal (503 / GATEWAY_* code) counts as "gateway
    // down". A status-less error is usually a slow history read or a network
    // blip; Retry re-probes /api/health before claiming the gateway is gone.
    const gatewayUnavailable = isDesktopGatewayLoadError(error);
    setDesktopSessionLoadState(id, 'error', {
      message: gatewayUnavailable
        ? 'Prometheus could not reach the desktop gateway. Your local copy is still safe.'
        : 'Prometheus could not load this chat right now. Your local copy is still safe.',
      code: error?.code,
      statusCode: error?.status,
      gatewayUnavailable,
    });
    console.warn(`[ChatPage] Could not load session ${id} from the server.`, error);
    return { ok: false, error, gatewayUnavailable };
  }
}

async function loadChatSessions() {
  setChatSessions(loadStoredSessionStubsForStartup());
  // Claim startup navigation before doing any network work. The cached target
  // is painted immediately; if the user opens another chat while summaries or
  // history are loading, that click increments the generation and permanently
  // owns the visible page.
  const startupGeneration = setDesktopSessionOpenGeneration(desktopSessionOpenGeneration + 1);
  const rememberedSessionId = recallActiveChatSessionId();
  let startupSession = rememberedSessionId ? getChatSessionById(rememberedSessionId) : null;
  let rememberedRun = rememberedSessionId ? readDesktopActiveChatRun(rememberedSessionId) : null;
  let shouldRestoreRememberedSession = !!rememberedSessionId && !!startupSession && (
    !!rememberedRun
    || startupSession.activeRun === true
    || (String(startupSession.title || '').trim() && String(startupSession.title || '').trim() !== 'New chat')
  );
  let startupSessionId = shouldRestoreRememberedSession ? rememberedSessionId : generateSessionId();
  if (shouldRestoreRememberedSession) {
    hydrateStoredSessionStubForOpen(startupSession);
    setDesktopSessionLoadState(startupSessionId, 'loading', {
      message: 'Loading your last chat…',
    });
    window.activeChatSessionId = startupSessionId;
    setAgentSessionId(startupSessionId);
  } else {
    // While the remembered chat is still being looked up, this draft only fills
    // the page. The open-chat tabs must not list it, or every launch would leave
    // a "New chat" tab behind once the remembered chat arrives.
    window.__PROM_STARTUP_PLACEHOLDER_SESSION_ID = rememberedSessionId ? startupSessionId : '';
    setDraftChatSession(startupSessionId);
  }
  syncActiveChat();
  // Sidebar recovery belongs to the window, not startup navigation. A chat
  // click during the first request must not skip installing the poll.
  if (window._sessionListRefreshTimer) clearInterval(window._sessionListRefreshTimer);
  window._sessionListRefreshTimer = setInterval(async () => {
    try {
      const data = await fetchJsonWithTimeout('/api/sessions?scope=all&includeAutomated=1&limit=160&offset=0', 5000);
      if (!Array.isArray(data?.sessions) || !data.sessions.length) return;
      mergeServerSessionSummaries(data.sessions);
      window.renderSessionsList?.();
    } catch {}
  }, 45000);

  let serverSessions = [];
  try {
    const data = await fetchChatSessionSummariesWithRetry();
    if (data) {
      serverSessions = Array.isArray(data.sessions) ? data.sessions : [];
    }
  } catch {}

  if (serverSessions.length > 0) {
    mergeServerSessionSummaries(serverSessions);
    if (typeof window.renderSessionsList === 'function') window.renderSessionsList();
  }

  // A remembered session may exist only in the server summary. Adopt it only
  // while startup still owns navigation; never replace a user-selected chat.
  if (!shouldRestoreRememberedSession && rememberedSessionId && startupGeneration === desktopSessionOpenGeneration) {
    const serverRememberedSession = getChatSessionById(rememberedSessionId);
    if (serverRememberedSession) {
      startupSession = serverRememberedSession;
      rememberedRun = readDesktopActiveChatRun(rememberedSessionId);
      shouldRestoreRememberedSession = !!rememberedRun
        || serverRememberedSession.activeRun === true
        || (String(serverRememberedSession.title || '').trim() && String(serverRememberedSession.title || '').trim() !== 'New chat');
      if (shouldRestoreRememberedSession) {
        startupSessionId = rememberedSessionId;
        window.activeChatSessionId = startupSessionId;
        setAgentSessionId(startupSessionId);
        syncActiveChat();
      }
    }
  }
  // The summary list is capped (160 most recent). A remembered chat that fell
  // outside that window, or whose local stub was dropped because the local
  // cache exceeded the startup size guard, used to silently turn every launch
  // into a blank new chat. Ask the gateway for that one session directly.
  if (!shouldRestoreRememberedSession && rememberedSessionId && startupGeneration === desktopSessionOpenGeneration
    && !getChatSessionById(rememberedSessionId)
    && !/^(brain_thought_|brain_dream_|brain_dream_cleanup_|subagent_chat_|task_recovery_|task_resume_brief_)/i.test(rememberedSessionId)) {
    try {
      const probe = await fetchJsonWithTimeout(`/api/sessions/${encodeURIComponent(rememberedSessionId)}?historyLimit=20&processLimit=20&includeToolLog=0`, 4000);
      const probeSession = probe?.session;
      const probeCount = Number(probeSession?.totalHistoryCount || (Array.isArray(probeSession?.history) ? probeSession.history.length : 0)) || 0;
      if (probeSession?.id === rememberedSessionId && probeCount > 0 && startupGeneration === desktopSessionOpenGeneration) {
        window.chatSessions.unshift(sessionStubFromServer({ ...probeSession, lastActiveAt: probeSession.lastActiveAt }));
        startupSession = getChatSessionById(rememberedSessionId);
        rememberedRun = readDesktopActiveChatRun(rememberedSessionId);
        shouldRestoreRememberedSession = !!startupSession;
        if (shouldRestoreRememberedSession) {
          startupSessionId = rememberedSessionId;
          window.activeChatSessionId = startupSessionId;
          setAgentSessionId(startupSessionId);
          if (typeof window.renderSessionsList === 'function') window.renderSessionsList();
          syncActiveChat();
        }
      }
    } catch {}
  }
  window.__PROM_STARTUP_PLACEHOLDER_SESSION_ID = '';
  if (startupGeneration !== desktopSessionOpenGeneration) return;
  if (shouldRestoreRememberedSession) {
    await _loadSessionFromServer(startupSessionId, {
      force: true,
      historyLimit: 80,
      processLimit: 240,
      recovery: !!rememberedRun || startupSession?.activeRun === true,
    });
  }
  if (startupGeneration !== desktopSessionOpenGeneration || window.activeChatSessionId !== startupSessionId) return;
  if (!window.agentSessionId || window.agentSessionId !== window.activeChatSessionId) setAgentSessionId(window.activeChatSessionId);
  saveChatSessions();
  syncActiveChat();
  if (isDesktopVoiceRoomSession(window.activeChatSessionId)) {
    syncDesktopVoiceRoomForSession(window.activeChatSessionId, getChatSessionById(window.activeChatSessionId));
  } else {
    resetDesktopVoiceRoomState();
  }
}
window.loadChatSessions = loadChatSessions;
window._loadSessionFromServer = _loadSessionFromServer;
