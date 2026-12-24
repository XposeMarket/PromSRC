// Which sessions are running and reconciling stale runs.
import { reconcileMobileStaleRuns } from '../mobile-turn-lifecycle.js';
import { loadMobileChatRunStatuses } from '../mobile-api.js';
import { PM_MOBILE_ACTIVE_RUNS_KEY, PM_MOBILE_ACTIVE_RUN_KEY, __pmChat, _markMobileSessionRunning } from './state.js';
import { _clearMobileLiveRunForSession } from './history/merge.js';

// A mobile tab can observe a turn admitted by another tab.  Make the server's
// identity the local source of truth before replaying it; otherwise the
// observer keeps its speculative clientRequestId and noteChatStreamSeq rejects
// every legitimate replay frame as "foreign".
export function _adoptMobileActiveRunState(sessionId, { run = null, stream = null, fallback = null } = {}) {
  const sid = String(sessionId || '').trim();
  if (!sid) return null;
  const current = __pmChat.activeRuns?.[sid] && typeof __pmChat.activeRuns[sid] === 'object'
    ? __pmChat.activeRuns[sid]
    : {};
  const remembered = fallback || _readMobileActiveRun(sid) || {};
  const runtimeId = String(run?.id || run?.runtimeId || run?.runId || current.runtimeId || remembered.runtimeId || '').trim();
  const streamId = String(stream?.streamId || current.streamId || remembered.streamId || '').trim();
  const clientRequestId = String(run?.clientRequestId || current.clientRequestId || remembered.clientRequestId || '').trim();
  const startedAt = Number(run?.startedAt || current.startedAt || remembered.startedAt || 0) || 0;
  const lastSeq = Math.max(
    Number(current.lastSeq || 0) || 0,
    Number(remembered.lastSeq || 0) || 0,
    Number(stream?.lastSeq || 0) || 0,
  );
  const next = {
    ...current,
    busy: true,
    startedAt,
    runtimeId,
    streamId,
    clientRequestId,
    lastSeq,
  };
  if (!__pmChat.activeRuns || typeof __pmChat.activeRuns !== 'object') __pmChat.activeRuns = {};
  __pmChat.activeRuns[sid] = next;
  _markMobileSessionRunning(sid, true);
  if (clientRequestId) {
    if (!__pmChat.sentClientRequestIds || typeof __pmChat.sentClientRequestIds !== 'object') __pmChat.sentClientRequestIds = {};
    __pmChat.sentClientRequestIds[sid] = clientRequestId;
  }
  _rememberMobileActiveRun(sid, {
    startedAt: startedAt || undefined,
    disconnected: false,
    runtimeId,
    streamId,
    clientRequestId,
    lastSeq,
  });
  delete __pmChat.mobileRecoveryUncertainSince[sid];
  return next;
}

function _getMobileRunningSessionIds() {
  const ids = new Set();
  if (__pmChat.drawerRunSessionIds instanceof Set) {
    for (const id of __pmChat.drawerRunSessionIds) if (id) ids.add(String(id));
  }
  if (__pmChat.activeRuns && typeof __pmChat.activeRuns === 'object') {
    Object.entries(__pmChat.activeRuns).forEach(([id, run]) => {
      if (run?.busy) ids.add(String(id));
    });
  }
  return ids;
}

window.enrichMobileSessionGroupsForDrawer = enrichMobileSessionGroupsForDrawer;

// A local busy run is deleted only when a terminal frame is applied, so one
// missed final frame left the drawer on Working forever. Against an
// authoritative server run list: a run the server lists is kept, a run younger
// than the grace window is kept, otherwise it is cleared after 2 consecutive
// misses. The open foreground thread is recovered (which finalizes its live
// row) instead of having rows spliced out.
function _applyMobileStaleRunReconcile(serverIds = []) {
  if (!__pmChat.staleRunMisses || typeof __pmChat.staleRunMisses !== 'object') __pmChat.staleRunMisses = {};
  const { keep, clear } = reconcileMobileStaleRuns({
    localRuns: __pmChat.activeRuns || {},
    serverIds,
    misses: __pmChat.staleRunMisses,
  });
  for (const sid of clear) {
    const foreground = String(__pmChat.activeSessionId || '').trim() === sid;
    if (foreground) {
      if (__pmChat.activeRuns) delete __pmChat.activeRuns[sid];
      _clearMobileActiveRun(sid);
      _markMobileSessionRunning(sid, false);
      __pmChat.busy = Object.values(__pmChat.activeRuns || {}).some((run) => run?.busy);
      try { window.__pmMobileRecoverActiveChatRun?.(sid); } catch {}
    } else {
      _clearMobileLiveRunForSession(sid);
    }
  }
  const server = (Array.isArray(serverIds) ? serverIds : []).map((id) => String(id || '').trim()).filter(Boolean);
  return new Set([...keep, ...server]);
}

let _mobileStaleRunReconcileInFlight = null;
window.reconcileMobileStaleRunsFromServer = function reconcileMobileStaleRunsFromServer() {
  if (_mobileStaleRunReconcileInFlight) return _mobileStaleRunReconcileInFlight;
  if (typeof loadMobileChatRunStatuses !== 'function') return Promise.resolve(null);
  _mobileStaleRunReconcileInFlight = loadMobileChatRunStatuses()
    .then((status) => {
      if (!Array.isArray(status?.activeSessionIds)) return null;
      __pmChat.drawerRunSessionIds = _applyMobileStaleRunReconcile(status.activeSessionIds);
      return __pmChat.drawerRunSessionIds;
    })
    .catch(() => null)
    .finally(() => { _mobileStaleRunReconcileInFlight = null; });
  return _mobileStaleRunReconcileInFlight;
};

async function enrichMobileSessionGroupsForDrawer(loadSessions) {
  const data = typeof loadSessions === 'function' ? await loadSessions() : { mobile: [], channels: [] };
  let activeIds = _getMobileRunningSessionIds();
  let authoritative = false;
  try {
    const status = typeof loadMobileChatRunStatuses === 'function' ? await loadMobileChatRunStatuses() : null;
    // The server answer is authoritative. Re-unioning the previous drawer set
    // kept a finished chat on Working forever; only a local run that survives
    // the stale-run reconcile may add to it.
    if (Array.isArray(status?.activeSessionIds)) {
      authoritative = true;
      activeIds = _applyMobileStaleRunReconcile(status.activeSessionIds);
      __pmChat.drawerRunSessionIds = activeIds;
    }
  } catch {}
  const applyState = (session) => ({
    ...(session || {}),
    activeRun: activeIds.has(String(session?.id || ''))
      || (!authoritative && session?.activeRun === true),
    ...(authoritative ? { activeRunKnown: true } : {}),
  });
  return {
    ...data,
    mobile: Array.isArray(data?.mobile) ? data.mobile.map(applyState) : [],
    channels: Array.isArray(data?.channels)
      ? data.channels.map((channel) => ({
          ...channel,
          sessions: Array.isArray(channel?.sessions) ? channel.sessions.map(applyState) : [],
        }))
      : [],
  };
}

export function _rememberMobileActiveRun(sessionId, state = {}) {
  const sid = String(sessionId || '').trim();
  if (!sid) return;
  try {
    const runs = JSON.parse(localStorage.getItem(PM_MOBILE_ACTIVE_RUNS_KEY) || '{}') || {};
    const prev = runs[sid] || {};
    const has = (key) => Object.prototype.hasOwnProperty.call(state || {}, key);
    const entry = {
      sessionId: sid,
      startedAt: Number(state.startedAt || prev.startedAt || Date.now()),
      updatedAt: Date.now(),
      disconnected: has('disconnected') ? state.disconnected === true : prev.disconnected === true,
      streamId: has('streamId') ? String(state.streamId || '') : String(prev.streamId || ''),
      runtimeId: has('runtimeId') ? String(state.runtimeId || '') : String(prev.runtimeId || ''),
      clientRequestId: has('clientRequestId') ? String(state.clientRequestId || '') : String(prev.clientRequestId || ''),
      restartSuspended: has('restartSuspended') ? state.restartSuspended === true : prev.restartSuspended === true,
      restartReason: has('restartReason') ? String(state.restartReason || '') : String(prev.restartReason || ''),
      priorStreamId: has('priorStreamId') ? String(state.priorStreamId || '') : String(prev.priorStreamId || ''),
      priorRuntimeId: has('priorRuntimeId') ? String(state.priorRuntimeId || '') : String(prev.priorRuntimeId || ''),
      lastSeq: has('lastSeq')
        ? Math.max(0, Math.floor(Number(state.lastSeq || 0)) || 0)
        : Math.max(0, Math.floor(Number(prev.lastSeq || 0)) || 0),
    };
    runs[sid] = entry;
    localStorage.setItem(PM_MOBILE_ACTIVE_RUNS_KEY, JSON.stringify(runs));
    localStorage.setItem(PM_MOBILE_ACTIVE_RUN_KEY, JSON.stringify(entry));
  } catch {}
}

export function _readMobileActiveRun(sessionId = '') {
  try {
    const sid = String(sessionId || '').trim();
    const runs = JSON.parse(localStorage.getItem(PM_MOBILE_ACTIVE_RUNS_KEY) || '{}') || {};
    if (sid && runs[sid]?.sessionId) return runs[sid];
    const raw = JSON.parse(localStorage.getItem(PM_MOBILE_ACTIVE_RUN_KEY) || 'null');
    if (!raw || !raw.sessionId) return null;
    if (sid && String(raw.sessionId || '') !== sid) return null;
    return raw;
  } catch {
    return null;
  }
}

export function _clearMobileActiveRun(sessionId = '') {
  try {
    const sid = String(sessionId || '').trim();
    const runs = JSON.parse(localStorage.getItem(PM_MOBILE_ACTIVE_RUNS_KEY) || '{}') || {};
    if (sid) delete runs[sid];
    else Object.keys(runs).forEach((key) => delete runs[key]);
    localStorage.setItem(PM_MOBILE_ACTIVE_RUNS_KEY, JSON.stringify(runs));
    const current = _readMobileActiveRun();
    if (!sid || !current || String(current.sessionId || '') === sid) {
      localStorage.removeItem(PM_MOBILE_ACTIVE_RUN_KEY);
    }
  } catch {}
}
