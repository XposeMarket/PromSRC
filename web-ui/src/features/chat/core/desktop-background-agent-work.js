import { backgroundAgentFollowUpPromptMessage, backgroundAgentRecordToMessage, backgroundAgentRoundOf } from './background-agent-work.js';

const BACKGROUND_AGENT_WORK_PERSIST_DEBOUNCE_MS = 750;

// Text-delta frames arrive one token at a time. Stored one per event, a long
// run filled the 1200-event buffer with tokens and pushed its earlier tool
// calls out, so the side pane lost rows and every index-keyed row shifted
// ("things disappear and overwrite themselves", Raul, Dec 8 2026).
const BACKGROUND_AGENT_DELTA_KINDS = new Set(['token', 'thinking_delta', 'reasoning_summary_delta', 'reasoning_delta']);
const BACKGROUND_AGENT_DELTA_TEXT_KEYS = ['thinking', 'text', 'message', 'summary'];
// Per-event cap on folded text (the tail is kept) so localStorage stays bounded.
const BACKGROUND_AGENT_DELTA_TEXT_MAX = 8000;

export function backgroundAgentDeltaKind(event = {}) {
  const extra = event?.extra && typeof event.extra === 'object' ? event.extra : {};
  const kind = String(extra.eventType || extra.event || '').trim().toLowerCase();
  return BACKGROUND_AGENT_DELTA_KINDS.has(kind) ? kind : '';
}

/**
 * Fold a text delta into the previous event when both are the same kind of
 * chunk from the same stream. The merged event keeps its first seq/id (its
 * durable identity) and records the last folded seq in seqEnd.
 */
export function coalesceBackgroundAgentDelta(previous, next) {
  const kind = backgroundAgentDeltaKind(next);
  if (!kind || !previous || backgroundAgentDeltaKind(previous) !== kind) return null;
  if (String(previous.type || '') !== String(next.type || '')) return null;
  const streamId = String(next.streamId || '').trim();
  if (!streamId || streamId !== String(previous.streamId || '').trim()) return null;
  const prevExtra = previous.extra || {};
  const nextExtra = next.extra || {};
  if (String(prevExtra.visibility || '') !== String(nextExtra.visibility || '')) return null;
  const content = `${previous.content || ''}${next.content || ''}`.slice(-BACKGROUND_AGENT_DELTA_TEXT_MAX);
  // The folded text lives in `content` (+ the `text` mirror normalize adds);
  // renderers fall back to it once extra carries no per-chunk copy.
  const extra = { ...prevExtra };
  for (const key of BACKGROUND_AGENT_DELTA_TEXT_KEYS) delete extra[key];
  return {
    ...previous,
    content,
    text: content,
    seqEnd: Number(next.seq || 0) || previous.seqEnd || previous.seq,
    at: next.at || previous.at,
    extra,
  };
}

// The live buffer may replace the stored one only when, for every stored stream,
// it reaches back as far by seq (not count): folds, a reloaded page's short
// buffer and a new stream starting at seq 1 must not erase history.
export function backgroundAgentEventsCover(events = [], previous = []) {
  const first = {};
  for (const { streamId: s = '', seq } of events) if (seq && !(first[s] <= seq)) first[s] = seq;
  return previous.every(({ streamId: s = '', seq }) => first[s] <= seq);
}

// Folds are desktop-only, so their overlap pass lives here (out of the mobile
// slice): two windows can fold overlapping runs of one stream. After the keyed
// merge, a fold fully inside a kept fold is dropped; one running past the kept
// fold's end replaces it (it holds the later text).
export function dropOverlappingBackgroundAgentFolds(events = []) {
  const kept = [];
  const last = {};
  for (const event of events) {
    const { streamId: s, seq } = event;
    const prev = s && seq ? last[s] : null;
    const prevEnd = prev ? prev.seqEnd || prev.seq : 0;
    if (prev && seq <= prevEnd) {
      if ((event.seqEnd || seq) <= prevEnd) continue;
      kept.splice(kept.indexOf(prev), 1);
    }
    if (s && seq) last[s] = event;
    kept.push(event);
  }
  return kept;
}

/**
 * Desktop detail pane: earlier follow-up rounds rendered as one continuous
 * agent thread (each round's prompt, steers and answer), then the current
 * round's prompt. Desktop-only so it stays out of the mobile chat slice.
 */
export function backgroundAgentFollowUpThreadHistory(record, identity = {}, avatarHtml = '') {
  const history = [];
  (Array.isArray(record?.rounds) ? record.rounds : []).forEach((round) => {
    const prompt = round.round
      ? backgroundAgentFollowUpPromptMessage(round.prompt, { laneId: record.id, executionId: round.executionId, round: round.round, timestamp: round.startedAt })
      : null;
    if (prompt) history.push(prompt);
    (Array.isArray(round.steerMessages) ? round.steerMessages : []).forEach((steer) => {
      const content = String(steer?.content || '').trim();
      if (content) history.push({ role: 'user', content, timestamp: Number(steer.timestamp || 0) || Date.now(), channelLabel: 'steer', workflowGroupId: String(steer.workflowGroupId || `chat_steer_background_${round.executionId}`), workflowPart: 'interruption' });
    });
    history.push({
      ...backgroundAgentRecordToMessage({ ...round, id: record.id, agentName: identity.name, agentColor: identity.color, events: round.processEntries }),
      workflowLabel: identity.name,
      workflowAvatarHtml: avatarHtml,
      streaming: false,
    });
  });
  const current = backgroundAgentRoundOf(record)
    ? backgroundAgentFollowUpPromptMessage(record.roundPrompt, { laneId: record.id, executionId: record.executionId, round: record.followUpRound, timestamp: record.startedAt })
    : null;
  if (current) history.push(current);
  return history;
}

export function createDesktopBackgroundAgentWork({
  mergeBackgroundAgentEvents,
  mergeBackgroundAgentTraceEntries,
  mergeBackgroundAgentSteerMessages,
  normalizeBackgroundAgentWork,
  readBackgroundAgentWork,
  writeBackgroundAgentWork,
} = {}) {
  let backgroundAgentWorkPersistTimer = null;
  let backgroundAgentWorkPersistPending = false;

  // The live gateway stream is ordered by sequence number. Keep that hot path
  // append-only and reserve the Map/sort merge for replayed or out-of-order data.
  function appendBackgroundAgentEvent(existing = [], incoming = {}) {
    const normalized = normalizeBackgroundAgentWork({
      id: '__event__',
      sessionId: '__event__',
      events: [incoming],
    })?.events?.[0];
    if (!normalized) return Array.isArray(existing) ? existing.slice() : [];
    // `extra.raw` marks deltas stored by this build (chunks kept verbatim);
    // unmarked older records keep the legacy trimmed join when rendered.
    if (backgroundAgentDeltaKind(normalized)) normalized.extra = { ...normalized.extra, raw: 1 };
    const events = Array.isArray(existing) ? existing.slice() : [];
    const previous = events[events.length - 1];
    const streamId = String(normalized.streamId || '').trim();
    const seq = Number(normalized.seq || 0);
    const previousStreamId = String(previous?.streamId || '').trim();
    const previousSeq = Number(previous?.seqEnd || previous?.seq || 0);
    if (streamId && seq && previous && previousStreamId === streamId && seq <= previousSeq
      && seq >= Number(previous.seq || 0)) {
      // Already folded into the latest event (replay overlap).
      return events;
    }
    if (streamId && seq && (!previous || (previousStreamId === streamId && seq > previousSeq))) {
      const folded = coalesceBackgroundAgentDelta(previous, normalized);
      if (folded) {
        events[events.length - 1] = folded;
        return events;
      }
      events.push(normalized);
      return events.slice(-1200);
    }
    return dropOverlappingBackgroundAgentFolds(mergeBackgroundAgentEvents(events, [normalized]));
  }

  function clearBackgroundAgentWorkPersistTimer() {
    if (backgroundAgentWorkPersistTimer === null) return;
    if (typeof clearTimeout === 'function') clearTimeout(backgroundAgentWorkPersistTimer);
    backgroundAgentWorkPersistTimer = null;
  }

  function scheduleBackgroundAgentWorkPersistence() {
    backgroundAgentWorkPersistPending = true;
    clearBackgroundAgentWorkPersistTimer();
    if (typeof setTimeout !== 'function') {
      flushBackgroundAgentWorkPersistence();
      return;
    }
    backgroundAgentWorkPersistTimer = setTimeout(() => {
      backgroundAgentWorkPersistTimer = null;
      flushBackgroundAgentWorkPersistence();
    }, BACKGROUND_AGENT_WORK_PERSIST_DEBOUNCE_MS);
    backgroundAgentWorkPersistTimer?.unref?.();
  }

  function flushBackgroundAgentWorkPersistence() {
    clearBackgroundAgentWorkPersistTimer();
    if (!backgroundAgentWorkPersistPending) return;
    backgroundAgentWorkPersistPending = false;
    return writeBackgroundAgentWork(readBackgroundAgentWork());
  }

  function persistBackgroundAgentWork(record = {}, options = {}) {
    const normalized = normalizeBackgroundAgentWork(record);
    if (!normalized) return null;
    const records = readBackgroundAgentWork();
    const index = records.findIndex((item) => item.id === normalized.id && item.sessionId === normalized.sessionId);
    const roundOf = (item) => Math.max(0, Math.floor(Number(item?.followUpRound || 0)) || 0);
    if (index >= 0 && roundOf(normalized) !== roundOf(records[index])) {
      // A follow-up round replaces per-round buffers; an older round's late
      // write never overwrites a newer one.
      if (roundOf(normalized) > roundOf(records[index])) records[index] = { ...normalized, events: normalized.events.slice(-1200) };
    } else if (index >= 0) {
      const previous = records[index];
      const previousLastSeq = Number(previous.lastSeq || 0);
      const normalizedLastSeq = Number(normalized.lastSeq || 0);
      const sameStream = Boolean(normalized.streamId)
        && normalized.streamId === String(previous.streamId || '').trim();
      const previousEvents = Array.isArray(previous.events) ? previous.events : [];
      const hasCompleteEventBuffer = backgroundAgentEventsCover(normalized.events, previousEvents);
      records[index] = {
        ...previous,
        ...normalized,
        events: sameStream && normalizedLastSeq > previousLastSeq && hasCompleteEventBuffer
          ? normalized.events.slice(-1200)
          : dropOverlappingBackgroundAgentFolds(mergeBackgroundAgentEvents(previousEvents, normalized.events)),
        liveTraceEntries: mergeBackgroundAgentTraceEntries(previous.liveTraceEntries, normalized.liveTraceEntries),
        steerMessages: typeof mergeBackgroundAgentSteerMessages === 'function'
          ? mergeBackgroundAgentSteerMessages(previous.steerMessages, normalized.steerMessages)
          : (normalized.steerMessages.length ? normalized.steerMessages : previous.steerMessages),
        backgroundSessionId: normalized.backgroundSessionId || previous.backgroundSessionId,
        model: normalized.model || previous.model,
        providerId: normalized.providerId || previous.providerId,
        reasoningEffort: normalized.reasoningEffort || previous.reasoningEffort,
        plan: normalized.plan || previous.plan,
        streamId: normalized.streamId || previous.streamId,
        lastSeq: Math.max(previousLastSeq, normalizedLastSeq),
      };
    } else records.push({ ...normalized, events: mergeBackgroundAgentEvents([], normalized.events) });
    if (options.immediate === true) {
      backgroundAgentWorkPersistPending = true;
      flushBackgroundAgentWorkPersistence();
    } else scheduleBackgroundAgentWorkPersistence();
    return normalized;
  }

  if (typeof globalThis !== 'undefined' && typeof globalThis.addEventListener === 'function') {
    globalThis.addEventListener('pagehide', flushBackgroundAgentWorkPersistence);
  }

  return Object.freeze({ appendBackgroundAgentEvent, flushBackgroundAgentWorkPersistence, persistBackgroundAgentWork });
}
