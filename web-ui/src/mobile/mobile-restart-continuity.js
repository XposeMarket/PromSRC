// Mobile handling for a planned mid-turn gateway restart.
//
// A planned restart suspends the active turn rather than ending it: the
// replacement gateway resumes the same work under a new stream id. The UI
// contract is therefore "the turn hangs, then continues" — the assistant row,
// its tool trace, and the busy composer must survive the process swap.
//
// This lives outside mobile-chat-page-runtime.js so the restart contract is
// reviewable on its own and the page runtime stays under its module ceiling.

import { foldMobileQuestionOnlyRows, isMobileQuestionOnlyRow } from './mobile-question-rows.js';
import { isMobileDeliveryRow } from './mobile-thread-order.js';

export const RESTART_CONTINUITY_FLAG = '_pmRestartContinuity';
export const RESTART_CONTINUITY_LABEL = 'Gateway restarting — turn will continue';

/**
 * True when a reconnect (snapshot or run recovery) must keep using `turn` as the
 * live row instead of allocating a new one. A connection gap can freeze the
 * owned row (streaming=false, workEndedAt set). Pushing a new row there and
 * replaying from seq 0 painted the whole tool stream a second time on every
 * reconnect. Revive only the trailing, unfinished row of the same request.
 */
export function canReviveRecoveryTurn(thread, turn, clientRequestId = '') {
  if (!turn || turn.role !== 'ai') return false;
  // A question-only placeholder is hidden (the composer owns the card); it
  // must never become the live row that recovery replays the stream into.
  if (isMobileQuestionOnlyRow(turn)) return false;
  // A delivery_send row is a side message, never the run's live row.
  if (isMobileDeliveryRow(turn)) return false;
  if (turn.streaming === true) return true;
  if (turn._pmFinalReceived === true || turn._pmServerAuthoredFinal === true || turn._pmAbortAcknowledged === true) return false;
  if (String(turn.workflowPart || '') === 'before_interruption') return false;
  const expected = String(clientRequestId || '').trim();
  const owned = String(turn._clientRequestId || '').trim();
  if (expected && owned && expected !== owned) return false;
  const sameRequest = !!expected && expected === owned;
  // Any visible answer text proves the row is a reply, not a live placeholder.
  // History/cache rows often lack workEndedAt and _clientRequestId; requiring
  // workEndedAt let recovery (e.g. a stale aborted runtime still reported
  // active after a restart) adopt the previous reply and replay-reset it blank.
  const answered = !!String(turn.body?.text || turn.content || '').trim();
  if (answered && !sameRequest && !turn.errorPresentation) return false;
  const list = Array.isArray(thread) ? thread : [];
  const index = list.lastIndexOf(turn);
  if (index < 0) return false;
  for (let i = index + 1; i < list.length; i += 1) {
    // The run's own question-only row sits after its live row; it is folded
    // onto the revived row, so it does not end the request.
    if (list[i]?.role === 'ai' && isMobileQuestionOnlyRow(list[i])) continue;
    // delivery_send rows land after the live row while the turn runs (e.g. a
    // login link before a question card); they do not end the request.
    if (isMobileDeliveryRow(list[i])) continue;
    // A stray empty placeholder of this request (left by an earlier reconnect)
    // is collapsed onto the revived row; reviving it instead hid the trace.
    if (isEmptyLiveRow(list[i]) && (!String(list[i]._clientRequestId || '').trim()
      || String(list[i]._clientRequestId || '').trim() === expected)) continue;
    if (list[i]?.role === 'user' || list[i]?.role === 'ai') return false;
  }
  return true;
}


/** `turn` when the run is active and the row is revivable for this request. */
export function revivableTurn(status, thread, turn, clientRequestId = '') {
  return status?.active && canReviveRecoveryTurn(thread, turn, clientRequestId) ? turn : null;
}

/** Revive `turn` in place when it is a frozen, revivable row of this request. */
export function reviveIfFrozen(thread, turn, clientRequestId = '') {
  if (turn && turn.streaming !== true && canReviveRecoveryTurn(thread, turn, clientRequestId)) reviveRecoveryTurn(turn);
  return turn;
}

/** Revive a frozen live row in place (see canReviveRecoveryTurn). */
export function reviveRecoveryTurn(turn) {
  if (!turn) return turn;
  turn.streaming = true;
  delete turn.workEndedAt;
  delete turn.workDurationMs;
  return turn;
}

/** Drop any previously painted restart notice from an assistant turn. */
export function clearRestartContinuityStatus(turn) {
  if (!turn || !Array.isArray(turn.processEntries)) return;
  turn.processEntries = turn.processEntries.filter((entry) => entry?.[RESTART_CONTINUITY_FLAG] !== true
    && entry?.extra?.[RESTART_CONTINUITY_FLAG] !== true);
}

/**
 * True when recovery must keep treating the local streaming turn as live.
 *
 * A planned restart's durable checkpoint is not a completed turn, so the
 * streaming row must survive until the replacement stream reports in.
 *
 * `gatewayRestartContinuity` marks exactly that case, so it must *extend* the
 * hold rather than cancel it. Treating it as a release condition tore the
 * streaming row down the moment recovery noticed the restart checkpoint, and
 * the later `restart_continuity` resume arrived with no row left to reattach
 * to — the turn silently vanished until the next manual message forced a
 * history reload. `resolveRestartRecoveryMerge` below reads the same flag as a
 * preserve signal; both must agree.
 */
export function shouldHoldStreamingTurn({
  replayStillActive = false,
  localTurnStreaming = false,
  completedDurableTurn = false,
  gatewayRestartContinuity = false,
} = {}) {
  if (replayStillActive) return true;
  if (!localTurnStreaming) return false;
  // A planned restart outranks a "completed" durable read: the checkpoint that
  // marks the suspension can look terminal while the turn is still resuming.
  if (gatewayRestartContinuity) return true;
  return !completedDurableTurn;
}

// Only a successful history read can expire an unresolved streaming row.
// During an outage keep the request attached, but back off foreground polling.
export function mobileRecoveryRetryDelay(elapsedMs, replayStillActive, session) {
  if (replayStillActive || elapsedMs < 15_000) return 2000;
  if (Array.isArray(session?.history)) return 0;
  return Math.min(30_000, 5000 * Math.floor(elapsedMs / 15_000));
}

/**
 * True when the remembered run is mid planned-restart suspension.
 *
 * A suspended run's dropped socket is expected, so callers must not surface it
 * as a chat error or reconnect toast.
 */
export function isRestartSuspendedRun(remembered) {
  return remembered?.restartSuspended === true;
}

/**
 * Decide how recovery should reconcile durable history with the local thread.
 *
 * A planned restart's durable acknowledgement completes the already-painted
 * restart row, so recovery must keep the pre-clear snapshot and preserve local
 * history instead of letting a "completed turn" read erase the live trace.
 */
export function resolveRestartRecoveryMerge({
  completedDurableTurn = false,
  gatewayRestartContinuity = false,
  localThread,
  localThreadBeforeClear,
  historyPageIsPartial = false,
  hasProtectedLocalContinuity = false,
} = {}) {
  return {
    thread: completedDurableTurn && !gatewayRestartContinuity ? localThread : localThreadBeforeClear,
    preserveLocalHistory: historyPageIsPartial
      || gatewayRestartContinuity
      || (!completedDurableTurn && hasProtectedLocalContinuity),
  };
}

/**
 * Own the reconnect banner for one mobile chat page.
 *
 * A planned restart is part of the active turn, so the global connection banner
 * would be false-alarm UI layered over an otherwise continuous row. Suppressing
 * it here keeps the "hanging turn" illusion intact while a genuine network drop
 * still surfaces normally.
 */
export function createReconnectStatusController(context = {}) {
  const {
    requestedSession,
    connectionStatus,
    readActiveRun,
    setChatConnectionStatus,
    setSuccessTimer,
    clearSuccessTimer,
  } = context;
  let wsReconnectPending = false;

  const hasPendingRestartContinuity = () => readActiveRun?.(requestedSession)?.restartSuspended === true;

  return {
    hasPendingRestartContinuity,
    isReconnectPending: () => wsReconnectPending,
    setReconnectPending: (value) => { wsReconnectPending = value === true; },
    showReconnectingStatus(msg = {}) {
      wsReconnectPending = true;
      if (hasPendingRestartContinuity()) return;
      const waitingForNetwork = String(msg?.type || '') === 'ws:waiting_for_network';
      setChatConnectionStatus?.(true, waitingForNetwork ? 'Waiting for network' : 'Reconnecting to Prometheus');
    },
    /** Own the ws reconnect-banner subscriptions; returns an unbind function. */
    bind(wsEventBus) {
      const show = (msg) => this.showReconnectingStatus(msg);
      const open = () => { wsReconnectPending = false; this.hideReconnectingStatus(); };
      const events = ['ws:reconnecting', 'ws:waiting_for_network', 'ws:timeout', 'ws:error'];
      for (const event of events) wsEventBus?.on?.(event, show);
      wsEventBus?.on?.('ws:open', open);
      return () => {
        for (const event of events) wsEventBus?.off?.(event, show);
        wsEventBus?.off?.('ws:open', open);
      };
    },
    hideReconnectingStatus() {
      if (wsReconnectPending) return;
      if (connectionStatus && !connectionStatus.hidden && connectionStatus.classList.contains('visible')) {
        setChatConnectionStatus?.(true, 'Prometheus Reconnected', { mode: 'success' });
        setSuccessTimer?.(setTimeout(() => {
          clearSuccessTimer?.();
          setChatConnectionStatus?.(false, 'Prometheus Reconnected', { mode: 'success', delayMs: 180 });
        }, 1500)); // spinner -> ring -> green fill -> check needs ~0.8s; hold it long enough to read
        return;
      }
      setChatConnectionStatus?.(false, 'Reconnecting to Prometheus', { delayMs: 180 });
    },
  };
}

/**
 * Build the `restart_continuity` websocket handler for one mobile chat page.
 *
 * `suspended` keeps the turn streaming and paints an inline notice; `resumed`
 * re-points the live run at the replacement stream and clears that notice, so
 * the same assistant row keeps streaming instead of rendering a second bubble.
 */
export function createRestartContinuityHandler(context = {}) {
  const {
    requestedSession,
    chatState,
    activeThread,
    findRecoverableAssistantTurn,
    findLatestAssistantTurn,
    appendProcess,
    readActiveRun,
    rememberActiveRun,
    markSessionRunning,
    setBusy,
    setChatConnectionStatus,
    renderThreadNow,
    onResumed,
  } = context;

  return function onRestartContinuity(msg = {}) {
    const sid = String(msg.sessionId || '').trim();
    if (sid !== requestedSession || chatState?.activeSessionId !== requestedSession) return;
    const phase = String(msg.phase || '').trim().toLowerCase();
    if (phase !== 'suspended' && phase !== 'resumed') return;
    const thread = activeThread?.();
    const remembered = readActiveRun?.(requestedSession) || {};
    const clientRequestId = String(msg.clientRequestId || remembered.clientRequestId || '').trim();
    const aiTurn = findRecoverableAssistantTurn?.(thread, clientRequestId)
      || findLatestAssistantTurn?.(thread);
    if (!aiTurn) return;

    clearRestartContinuityStatus(aiTurn);
    if (phase === 'suspended') {
      const priorStreamId = String(msg.priorStreamId || aiTurn._streamId || remembered.streamId || '').trim();
      const priorRuntimeId = String(msg.priorRuntimeId || aiTurn.runtimeId || remembered.runtimeId || '').trim();
      aiTurn.streaming = true;
      appendProcess?.(aiTurn, 'info', RESTART_CONTINUITY_LABEL, { [RESTART_CONTINUITY_FLAG]: true });
      const entry = aiTurn.processEntries?.[aiTurn.processEntries.length - 1];
      if (entry) entry[RESTART_CONTINUITY_FLAG] = true;
      rememberActiveRun?.(requestedSession, {
        restartSuspended: true,
        restartReason: String(msg.reason || ''),
        priorStreamId,
        priorRuntimeId,
        clientRequestId,
        disconnected: false,
      });
      markSessionRunning?.(requestedSession, true);
      setBusy?.(true);
      setChatConnectionStatus?.(false);
      renderThreadNow?.();
      return;
    }

    const newStreamId = String(msg.newStreamId || msg.streamId || '').trim();
    const runtimeId = String(msg.runtimeId || '').trim();
    // The resumed runtime continues this request. Drop any "completed" pin the
    // pre-restart stream left behind so its frames are not treated as replays.
    const pins = chatState?.completedAssistantTurns;
    const pinnedRequest = String(pins?.[requestedSession]?.turn?._clientRequestId || '').trim();
    if (pins && (!clientRequestId || !pinnedRequest || pinnedRequest === clientRequestId)) {
      delete pins[requestedSession];
    }
    delete aiTurn._pmFinalized;
    delete aiTurn._pmLiveActivityCompleted;
    if (chatState && (!chatState.activeRuns || typeof chatState.activeRuns !== 'object')) chatState.activeRuns = {};
    if (chatState?.activeRuns) {
      chatState.activeRuns[requestedSession] = {
        ...(chatState.activeRuns[requestedSession] || {}),
        busy: true,
        streamId: newStreamId,
        runtimeId,
        clientRequestId,
        lastSeq: 0,
      };
    }
    aiTurn.streaming = true;
    if (newStreamId) aiTurn._streamId = newStreamId;
    if (runtimeId) aiTurn.runtimeId = runtimeId;
    if (clientRequestId) aiTurn._clientRequestId = clientRequestId;
    rememberActiveRun?.(requestedSession, {
      restartSuspended: false,
      restartReason: '',
      priorStreamId: '',
      priorRuntimeId: '',
      streamId: newStreamId,
      runtimeId,
      clientRequestId,
      lastSeq: 0,
      disconnected: false,
    });
    onResumed?.();
    setChatConnectionStatus?.(false);
    markSessionRunning?.(requestedSession, true);
    setBusy?.(true);
    renderThreadNow?.();
  };
}

const isChatSteerUser = (row) => row?.role === 'user'
  && String(row.workflowPart || '') === 'interruption'
  && /^chat_steer_/i.test(String(row.workflowGroupId || ''));
const rowText = (row) => String(row?.body?.text || row?.content || '').trim();

/**
 * The live "Response after steer" row of the current request, or null.
 * Cache/server merges strip `_clientRequestId` and `streaming` from that row,
 * so request-id lookups miss it and a new "Working..." row was allocated
 * above the frozen pre-steer stream while the real continuation sat on "...".
 * Walks back from the end inside the current request only. With `create`, a
 * trailing steer row that has no continuation yet gets one.
 */
/**
 * A pre-steer row frozen by a live steer. It is not a completed turn: the
 * same request keeps streaming on the same stream into its continuation, so
 * completed-turn lookups must never match it (that dropped every tool event
 * after a steer as a duplicate until the chat was reopened).
 */
export function isSteerFrozenRow(row) {
  return !!row && row.role === 'ai'
    && (row._steerFrozenTrace === true || String(row.workflowPart || '') === 'before_interruption');
}

export function findLiveSteerContinuation(thread, clientRequestId = '', { create = false } = {}) {
  const list = Array.isArray(thread) ? thread : [];
  const cid = String(clientRequestId || '').trim();
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const row = list[i];
    if (!row) continue;
    if (row.role === 'user') {
      if (!isChatSteerUser(row)) return null;
      if (!create) return null;
      const before = list.slice(0, i).reverse().find((r) => r?.role === 'ai'
        && String(r.workflowGroupId || '') === String(row.workflowGroupId || ''));
      const at = Number(row.timestamp || Date.now()) || Date.now();
      const continuation = {
        role: 'ai', messageId: `${row.workflowGroupId}:continuation`, streaming: true,
        timestamp: at, workStartedAt: at, body: { sender: 'Prometheus', text: '' }, content: '',
        processEntries: [], liveTraceEntries: [], suppressWorkTimer: true,
        workflowGroupId: row.workflowGroupId, workflowPart: 'interruption_response',
        workflowLabel: 'Response after steer', workflowBoundarySeq: row.workflowBoundarySeq,
        workflowStreamId: row.workflowStreamId,
        _streamId: String(before?._streamId || row.workflowStreamId || ''),
        _clientRequestId: cid || String(before?._clientRequestId || ''),
      };
      list.splice(i + 1, 0, continuation);
      return continuation;
    }
    if (row.role !== 'ai') continue;
    const part = String(row.workflowPart || '');
    if (part === 'before_interruption') continue;
    if (part !== 'interruption_response') {
      // An empty stray live row (the old duplicate) does not own the request.
      if (row.streaming === true && !rowText(row)) continue;
      return null;
    }
    if (row._pmFinalReceived === true || row._pmAbortAcknowledged === true) return null;
    const own = String(row._clientRequestId || '').trim();
    if (cid && own && cid !== own) return null;
    if (cid && !own) row._clientRequestId = cid;
    return row;
  }
  return null;
}

function isEmptyLiveRow(row) {
  if (!row || row.role !== 'ai') return false;
  if (row._pmFinalReceived === true || row._pmServerAuthoredFinal === true || row._pmAbortAcknowledged === true) return false;
  if (row.questionRequest) return false;
  // A dropped-stream notice is transient recovery state, not content. Treating
  // it as content made every reconnect skip the old placeholder and push a new
  // one, stacking empty "Working for 2s / 4s / 7s" rows (IMG_0684).
  if (row.errorPresentation && row.errorPresentation.key !== 'chat-connection-dropped') return false;
  if (String(row.workflowPart || '') === 'before_interruption') return false;
  if (rowText(row)) return false;
  return !(Array.isArray(row.liveTraceEntries) && row.liveTraceEntries.length);
}

/**
 * Reuse the trailing empty live row of the current request instead of
 * allocating a new one. Each reconnect during a gateway restart froze the
 * previous placeholder (no request id, streaming=false) and pushed another,
 * stacking empty "Working for 3s / 7s / 10s" bubbles (IMG_0509/0510). Keeps
 * the oldest empty row (truthful work timer), revives it, stamps the request
 * id so request lookups find it next time, and removes the other empty rows.
 * Never crosses the last real user message, so answered turns are untouched.
 */
export function reuseEmptyLiveRow(thread, clientRequestId = '') {
  if (!Array.isArray(thread)) return null;
  const cid = String(clientRequestId || '').trim();
  const empties = [];
  for (let i = thread.length - 1; i >= 0; i -= 1) {
    const row = thread[i];
    if (row?.role === 'user' && !isChatSteerUser(row)) break;
    if (!isEmptyLiveRow(row)) continue;
    const own = String(row._clientRequestId || '').trim();
    if (cid && own && own !== cid) continue;
    empties.push(row);
  }
  if (!empties.length) return null;
  const keep = empties[empties.length - 1];
  for (const extra of empties.slice(0, -1)) {
    const index = thread.indexOf(extra);
    if (index >= 0) thread.splice(index, 1);
  }
  if (cid && !String(keep._clientRequestId || '').trim()) keep._clientRequestId = cid;
  if (keep.errorPresentation?.key === 'chat-connection-dropped') delete keep.errorPresentation;
  keep.streaming = true;
  delete keep.workEndedAt;
  delete keep.workDurationMs;
  return keep;
}

/**
 * Remove every empty live placeholder of the current request except `keep`.
 * One request owns exactly one live row; stale empty siblings left by earlier
 * reconnects stay "streaming" forever and keep run recovery (and its
 * Reconnecting pill) looping even while the socket is healthy.
 */
export function collapseEmptyLiveRows(thread, keep) {
  if (!Array.isArray(thread) || !keep) return 0;
  // The request's pending question belongs on its live row, not on a hidden
  // question-only sibling (which hid the trace and blocked cleanup).
  let removed = isMobileQuestionOnlyRow(keep) ? 0 : foldMobileQuestionOnlyRows(thread, keep);
  for (let i = thread.length - 1; i >= 0; i -= 1) {
    const row = thread[i];
    if (row?.role === 'user' && !isChatSteerUser(row)) break;
    if (row && row !== keep && isEmptyLiveRow(row)) {
      thread.splice(i, 1);
      removed += 1;
    }
  }
  return removed;
}

/**
 * Index of the steer message that owns the running turn, or -1. A steer from an
 * earlier turn stays in the chat forever; treating it as the live boundary made
 * recovery pick that old finished reply and add a new live row on every refresh.
 */
export function currentSteerIndex(thread, run = {}) {
  const list = Array.isArray(thread) ? thread : [];
  const index = list.findLastIndex(isChatSteerUser);
  if (index < 0 || list.slice(index + 1).some((row) => row?.role === 'user')) return -1;
  const groupId = String(list[index].workflowGroupId || '');
  const replyIndex = list.findIndex((row, i) => i > index && row?.role === 'ai'
    && String(row.workflowGroupId || '') === groupId);
  const reply = list[replyIndex];
  // A Goal keeps going without a new prompt: once the steered reply is done, a
  // later live row is the next turn.
  const finished = !!reply && reply.streaming !== true
    && (reply._pmFinalReceived === true || (!!rowText(reply) && Number(reply.workEndedAt || 0) > 0));
  if (!finished) return index;
  // That turn may have no row yet, so the run's own identity decides first.
  const steerStream = String(list[index].workflowStreamId || '');
  if (run.streamId && steerStream && run.streamId !== steerStream) return -1;
  if (run.startedAt > 0 && reply.workEndedAt > 0 && reply.workEndedAt <= run.startedAt) return -1;
  return list.slice(replyIndex + 1).some((row) => row?.role === 'ai'
    && row.streaming === true && !isEmptyLiveRow(row)) ? -1 : index;
}

/** Whether a row already shows text or activity. */
export function hasLiveContent(row) {
  return row?.streaming === true && !!(rowText(row) || row.processEntries?.length || row.liveTraceEntries?.length);
}

/**
 * Whether the chat still runs the turn a recovery adopted. A request id is the
 * same across a gateway restart; a Goal turn has none, so its runtime or stream
 * identifies it. An empty `current` means the turn ended, not that it changed.
 */
export function isAdoptedRunCurrent(adopted, current) {
  if (current.clientRequestId) return current.clientRequestId === adopted.clientRequestId;
  return ['runtimeId', 'streamId'].every((key) => !adopted[key] || !current[key] || adopted[key] === current[key]);
}

/**
 * The steer split recovery must resume: `{ steer, source, reply }`, or null when
 * the running turn was not steered. Adds the reply row if the steer has none yet.
 */
export function resolveRecoverySteer(thread, clientRequestId = '', run = {}) {
  const index = currentSteerIndex(thread, run);
  if (index < 0) return null;
  const steer = thread[index];
  const groupId = String(steer.workflowGroupId || '');
  const inGroup = (row, part) => row?.role === 'ai' && String(row.workflowGroupId || '') === groupId
    && String(row.workflowPart || '') === part;
  const source = thread.slice(0, index).findLast((row) => inGroup(row, 'before_interruption'));
  const after = thread.slice(index + 1);
  let reply = after.find((row) => inGroup(row, 'interruption_response'));
  const owner = String(source?._clientRequestId || reply?._clientRequestId || '').trim();
  if (clientRequestId && owner && owner !== clientRequestId) return null;
  if (!reply && !after.some((row) => row?.role === 'ai' && row.streaming !== true && rowText(row))) {
    const at = Number(steer.timestamp || Date.now()) || Date.now();
    reply = {
      role: 'ai', messageId: `${groupId}:continuation`, streaming: true,
      timestamp: at, workStartedAt: at, body: { sender: 'Prometheus', text: '' }, content: '',
      processEntries: [], liveTraceEntries: [], suppressWorkTimer: true,
      workflowGroupId: groupId, workflowPart: 'interruption_response',
      workflowLabel: 'Response after steer', workflowBoundarySeq: steer.workflowBoundarySeq,
      workflowStreamId: steer.workflowStreamId,
      _clientRequestId: source?._clientRequestId || clientRequestId,
    };
    thread.splice(index + 1, 0, reply);
  }
  return reply ? { steer, source, reply } : null;
}

const toolCallIdOf = (entry) => {
  const data = entry?.extra || entry?.data || {};
  return String(data.toolCallId || data.tool_call_id || data.callId || entry?.activity?.callId || '').trim();
};

// A call and its result share an id but are separate events.
const toolEventKeyOf = (entry) => {
  const id = toolCallIdOf(entry);
  const kind = /^(?:tool|skill|tool_call)$/.test(entry?.type) ? 'call'
    : /^(?:result|error|tool_result)$/.test(entry?.type) ? 'result' : '';
  return id && kind ? `${kind}|${id}` : '';
};

/**
 * Journal entries that neither the painted row nor the coming replay has. The
 * run's journal and its stream record the same activity; adding both listed each
 * call twice. Tool events match by call and kind. Narration has no id, so it is
 * covered only when the tool events on both sides of it are.
 */
export function uncoveredJournal(journal, row, events) {
  const replay = events || [];
  const keySet = (list) => new Set(list.map(toolEventKeyOf).filter(Boolean));
  const painted = keySet([...(row?.liveTraceEntries || []), ...(row?.processEntries || [])]);
  // A row ending at A and a replay starting at B cannot account for text between them.
  const segment = new Map();
  let run = 0;
  replay.forEach((frame, i) => {
    if (i && Number(frame.seq) !== Number(replay[i - 1].seq) + 1) run++;
    const key = toolEventKeyOf(frame);
    if (key) segment.set(key, run);
  });
  const keys = journal.map(toolEventKeyOf);
  let previous;
  return journal.filter((entry, i) => {
    if (keys[i]) {
      previous = keys[i];
      return !painted.has(previous) && !segment.has(previous);
    }
    const next = keys.slice(i + 1).find(Boolean);
    if (!previous && !next) return true;
    if (next && painted.has(next) && (!previous || painted.has(previous))) return false;
    const left = previous ? segment.get(previous) : Number(replay[0]?.seq) === 1 ? 0 : undefined;
    return left === undefined || left !== (next ? segment.get(next) : run);
  });
}

/**
 * A chat runs one turn at a time, so a second live row after the last prompt is
 * a copy of `keep`. Removes those copies, including ones an older build already
 * saved in the phone's cache. `merge(keep, copy)` keeps anything only a copy has.
 */
export function foldDuplicateLiveRows(thread, keep, merge) {
  if (!Array.isArray(thread) || keep?.streaming !== true || keep.workflowPart || !thread.includes(keep)) return 0;
  const keepRequest = String(keep._clientRequestId || '').trim();
  let removed = 0;
  for (let i = thread.length - 1; i >= 0; i -= 1) {
    const row = thread[i];
    if (row?.role === 'user') break;
    if (!row || row === keep || row.role !== 'ai' || row.streaming !== true || row.workflowPart
      || row._steerFrozenTrace || row._pmFinalReceived || row._pmAbortAcknowledged || row.questionRequest
      || row._voiceWorkerLocalTurn || row._pmBackgroundImageGeneration
      || row.messageKind === 'voice_foreground_worker' || isMobileDeliveryRow(row)) continue;
    const request = String(row._clientRequestId || '').trim();
    if (request && keepRequest && request !== keepRequest) continue;
    const text = rowText(row);
    const keepText = rowText(keep);
    if (text && keepText && !text.startsWith(keepText) && !keepText.startsWith(text)) continue;
    merge(keep, row);
    thread.splice(i, 1);
    removed += 1;
  }
  return removed;
}

/** Drop empty duplicate live rows of the current request that are not `keep`. */
export function dropOrphanLiveRows(thread, keep) {
  if (!Array.isArray(thread) || String(keep?.workflowPart || '') !== 'interruption_response') return 0;
  let removed = 0;
  for (let i = thread.length - 1; i >= 0; i -= 1) {
    const row = thread[i];
    if (row?.role === 'user' && !isChatSteerUser(row)) break;
    if (row && row !== keep && row.role === 'ai' && row.streaming === true
      && !String(row.workflowPart || '') && !rowText(row)) {
      thread.splice(i, 1);
      removed += 1;
    }
  }
  return removed;
}

/**
 * Track the lowest sequence a live row has applied for its current stream, so
 * recovery can tell when the row never saw the start of its run.
 */
export function noteRowStreamSeq(row, evt) {
  if (!row || !evt) return;
  const sid = String(evt.streamId || '').trim();
  const prior = String(row._streamId || '').trim();
  if (sid && prior && sid !== prior) {
    const hasContent = !!rowText(row)
      || (Array.isArray(row.processEntries) && row.processEntries.length > 0)
      || (Array.isArray(row.liveTraceEntries) && row.liveTraceEntries.length > 0);
    if (hasContent) row._pmMultiStream = true;
    delete row._pmMinSeq;
    delete row._pmHeadVerified;
  }
  const seq = Math.max(0, Math.floor(Number(evt.seq || 0)) || 0);
  if (seq > 0 && (!row._pmMinSeq || seq < row._pmMinSeq)) row._pmMinSeq = seq;
}

/**
 * True when the live row belongs to the replayed stream but never received
 * its head. A live frame that lands before recovery advances the replay
 * cursor to the newest seq, so the incremental replay returned nothing and
 * the earlier tool stream was never painted (IMG_2065-2068). Such a row must
 * be rebuilt from a full replay. Rows spanning several streams (gateway
 * restart) keep their earlier content and are never rebuilt this way.
 */
const HEAD_GAP_TOLERANCE = 25;

export function liveRowMissingStreamHead(row, { replayStreamId = '', firstSeq = 0, steer = null } = {}) {
  const sid = String(replayStreamId || '').trim();
  if (!row || !sid || String(row._streamId || '').trim() !== sid) return false;
  if (row._pmMultiStream === true || row._pmHeadVerified === sid) return false;
  if (String(row.workflowPart || '') === 'before_interruption') return false;
  let head = Math.max(0, Math.floor(Number(firstSeq || 0)) || 0);
  if (steer) {
    const steerStream = String(steer.workflowStreamId || '').trim();
    const boundary = Math.max(0, Math.floor(Number(steer.workflowBoundarySeq || 0)) || 0);
    head = steerStream === sid && boundary > 0 ? Math.max(head, boundary + 1) : 0;
  }
  if (!head) return false;
  // Only rows that applied live frames this page session carry _pmMinSeq;
  // a cache-restored row keeps the existing monotonic-preserve behavior.
  // A few leading preflight frames can legitimately bypass the row; only a
  // real gap (the earlier tool stream) forces a rebuild.
  const minSeq = Math.max(0, Math.floor(Number(row._pmMinSeq || 0)) || 0);
  return minSeq > head + HEAD_GAP_TOLERANCE;
}

/**
 * Whether a replayed frame belongs after a live steer boundary. Moved here from
 * mobile-chat-page-runtime.js (which re-exports it) to keep that file under its
 * architecture size ceiling.
 */
export function mobileReplayFrameAfterSteer(frame, steer, replayStreamId = '') {
  if (!steer) return true;
  const boundaryStreamId = String(steer.workflowStreamId || '').trim();
  const frameStreamId = String(frame?.streamId || replayStreamId || '').trim();
  const boundarySeq = Math.max(0, Math.floor(Number(steer.workflowBoundarySeq || 0) || 0));
  const frameSeq = Math.max(0, Math.floor(Number(frame?.seq || 0) || 0));
  if (boundaryStreamId && frameStreamId && frameStreamId !== boundaryStreamId) {
    // Steer boundaries are sequence-based only within their source stream. A
    // continued run can acquire a new stream ID, and comparing its gateway
    // timestamp with the phone's local steer timestamp drops every frame when
    // the device clock is ahead (common with mobile clocks).
    return true;
  }
  if (boundaryStreamId && frameStreamId === boundaryStreamId && boundarySeq > 0 && frameSeq > 0) {
    return frameSeq > boundarySeq;
  }
  const frameAt = Number(frame?.at || 0) || 0;
  const steerAt = Number(steer.timestamp || 0) || 0;
  return !frameAt || !steerAt || frameAt > steerAt;
}
