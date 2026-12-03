import { compactFileChangesForCard } from './file-change-ownership.js';

const BACKGROUND_AGENT_WORK_KEY = 'prometheus_background_agent_work_v1';

let backgroundAgentWorkCacheRaw = null;
let backgroundAgentWorkCache = null;
const BACKGROUND_AGENT_WORK_PERSIST_DEBOUNCE_MS = 750;
let backgroundAgentWorkPersistTimer = null;
let backgroundAgentWorkPersistPending = false;

export const BACKGROUND_AGENT_NAMES = [
  'Atlas', 'Athena', 'Apollo', 'Artemis', 'Ares', 'Hermes',
  'Hera', 'Helios', 'Iris', 'Nyx', 'Orion', 'Daphne',
  'Mars', 'Venus', 'Juno', 'Minerva',
];

// This palette is intentionally fixed and high-contrast across the desktop
// preset skins and the mobile light/dark surfaces.
export const BACKGROUND_AGENT_COLORS = [
  '#1677d2', '#b52d68', '#8a6500', '#087a62',
  '#7147b8', '#b84d18', '#087f96', '#8a4d9e',
  '#3d7c1f', '#a13b3b', '#315da8', '#9a5a08',
  '#08706f', '#6b4a9f', '#a22c50', '#436b16',
];

function hashBackgroundAgent(value) {
  let hash = 5381;
  const text = String(value || '');
  for (let index = 0; index < text.length; index += 1) hash = ((hash << 5) + hash) ^ text.charCodeAt(index);
  return Math.abs(hash);
}

// Older background gateways stored the terminal answer under result,
// finalResult, reply, or output, and some replay adapters wrapped it in a
// small object. Normalize those aliases once so a cold mobile open cannot
// turn a valid completed run into an empty assistant bubble.
export function backgroundAgentText(...values) {
  const seen = new Set();
  const read = (value, depth = 0) => {
    if (typeof value === 'string') {
      const text = value.trim();
      return /^(?:undefined|null|nan|\[object object\])$/i.test(text) ? '' : text;
    }
    if (typeof value === 'number' || typeof value === 'boolean') return String(value).trim();
    if (Array.isArray(value)) {
      if (depth > 3 || seen.has(value)) return '';
      seen.add(value);
      return value.map((item) => read(item, depth + 1)).filter(Boolean).join('\n').trim();
    }
    if (!value || typeof value !== 'object' || depth > 3 || seen.has(value)) return '';
    seen.add(value);
    for (const key of ['text', 'content', 'reply', 'output', 'result', 'answer', 'finalText', 'finalResult', 'message']) {
      const nested = read(value[key], depth + 1);
      if (nested) return nested;
    }
    return '';
  };
  for (const value of values) {
    const text = read(value);
    if (text) return text;
  }
  return '';
}

function isGenericBackgroundAgentName(value) {
  return !String(value || '').trim()
    || /^(?:undefined|null|background\s*spawn|background\s*agent|agent|subagent)$/i.test(String(value || '').trim());
}

export function resolveBackgroundAgentIdentity(id, options = {}) {
  const usedNames = new Set((Array.isArray(options.usedNames) ? options.usedNames : []).map((value) => String(value || '').trim()).filter(Boolean));
  const usedColors = new Set((Array.isArray(options.usedColors) ? options.usedColors : []).map((value) => String(value || '').trim()).filter(Boolean));
  const existingName = String(options.existingName || '').trim();
  const existingColor = String(options.existingColor || '').trim();
  const seed = hashBackgroundAgent(id);
  let name = !isGenericBackgroundAgentName(existingName) ? existingName : '';
  if (!name) {
    for (let offset = 0; offset < BACKGROUND_AGENT_NAMES.length; offset += 1) {
      const candidate = BACKGROUND_AGENT_NAMES[(seed + offset) % BACKGROUND_AGENT_NAMES.length];
      if (!usedNames.has(candidate)) {
        name = candidate;
        break;
      }
    }
    name ||= BACKGROUND_AGENT_NAMES[seed % BACKGROUND_AGENT_NAMES.length];
  }
  let color = existingColor || '';
  if (!color || usedColors.has(color)) {
    for (let offset = 0; offset < BACKGROUND_AGENT_COLORS.length; offset += 1) {
      const candidate = BACKGROUND_AGENT_COLORS[(seed + offset) % BACKGROUND_AGENT_COLORS.length];
      if (!usedColors.has(candidate)) {
        color = candidate;
        break;
      }
    }
    color ||= BACKGROUND_AGENT_COLORS[seed % BACKGROUND_AGENT_COLORS.length];
  }
  return { name, color };
}

// ─── Follow-up rounds ────────────────────────────────────────────────────────
// A follow-up is a fresh execution (its own id and stream) inside the root
// agent's conversation. Clients keep ONE lane per conversation, keyed by the
// root id, so a follow-up continues the original agent's thread: the previous
// answer is archived as a finished round and the follow-up prompt becomes the
// next message, instead of a second agent appearing in the dock.
const MAX_BACKGROUND_AGENT_ROUNDS = 8;
const MAX_BACKGROUND_AGENT_ROUND_ENTRIES = 160;

function backgroundAgentRoundNumber(value) {
  return Math.max(0, Math.floor(Number(value || 0)) || 0);
}

/** The conversation link carried by a follow-up execution, or null for a root run. */
export function backgroundAgentFollowUpLink(executionId, ...sources) {
  const exec = String(executionId || '').trim();
  for (const source of sources) {
    if (!source || typeof source !== 'object') continue;
    const conversationId = String(source.conversationId || '').trim();
    if (conversationId && conversationId !== exec) {
      return { conversationId, round: backgroundAgentRoundNumber(source.followUpRound) };
    }
  }
  return null;
}

/** Lane key for an execution: its conversation root, or itself for a root run. */
export function backgroundAgentLaneKey(executionId, ...sources) {
  return backgroundAgentFollowUpLink(executionId, ...sources)?.conversationId || String(executionId || '').trim();
}

/** The execution a lane currently shows (steer, status and replay target it). */
export function backgroundAgentLaneExecutionId(lane) {
  return String(lane?.executionId || lane?.id || '').trim();
}

/**
 * How a frame from `executionId` relates to the lane: 'same' execution, a
 * 'new' follow-up round that should advance the lane, or 'stale' (an earlier
 * round, or the root run, arriving after the lane already moved on).
 */
export function backgroundAgentRoundTransition(lane, executionId, link = null) {
  const exec = String(executionId || '').trim();
  const current = lane && typeof lane === 'object' ? backgroundAgentLaneExecutionId(lane) : '';
  if (!current || !exec || exec === current) return 'same';
  if ((Array.isArray(lane.rounds) ? lane.rounds : []).some((round) => round?.executionId === exec)) return 'stale';
  if (!link) return 'stale';
  const laneRound = backgroundAgentRoundNumber(lane.followUpRound);
  if (link.round && link.round <= laneRound) return 'stale';
  return 'new';
}

export function normalizeBackgroundAgentRound(round = {}) {
  const executionId = String(round?.executionId || '').trim();
  if (!executionId) return null;
  const entries = (value) => (Array.isArray(value) ? value : [])
    .filter((entry) => entry && typeof entry === 'object')
    .slice(-MAX_BACKGROUND_AGENT_ROUND_ENTRIES);
  return {
    executionId,
    round: backgroundAgentRoundNumber(round.round),
    prompt: backgroundAgentText(round.prompt),
    result: backgroundAgentText(round.result),
    error: backgroundAgentText(round.error),
    status: String(round.status || 'completed').trim().toLowerCase() || 'completed',
    startedAt: Number(round.startedAt || 0) || 0,
    completedAt: Number(round.completedAt || 0) || 0,
    liveTraceEntries: entries(round.liveTraceEntries),
    processEntries: entries(round.processEntries),
    steerMessages: mergeBackgroundAgentSteerMessages([], Array.isArray(round.steerMessages) ? round.steerMessages : []),
    // Each round keeps only its own execution's edits and checkpoint.
    ...(compactFileChangesForCard(round.fileChanges) ? { fileChanges: compactFileChangesForCard(round.fileChanges) } : {}),
  };
}

export function normalizeBackgroundAgentRounds(rounds = []) {
  const byExecution = new Map();
  (Array.isArray(rounds) ? rounds : []).forEach((round) => {
    const normalized = normalizeBackgroundAgentRound(round);
    if (normalized) byExecution.set(normalized.executionId, normalized);
  });
  return [...byExecution.values()]
    .sort((a, b) => a.round - b.round || a.startedAt - b.startedAt)
    .slice(-MAX_BACKGROUND_AGENT_ROUNDS);
}

/** Archive the lane's current round; returns the new rounds list. */
export function archiveBackgroundAgentRound(lane, snapshot = {}) {
  return normalizeBackgroundAgentRounds([
    ...(Array.isArray(lane?.rounds) ? lane.rounds : []),
    {
      executionId: backgroundAgentLaneExecutionId(lane),
      round: backgroundAgentRoundNumber(lane?.followUpRound),
      prompt: backgroundAgentRoundNumber(lane?.followUpRound) ? lane?.roundPrompt : '',
      status: lane?.status,
      startedAt: lane?.startedAt,
      completedAt: lane?.completedAt,
      result: lane?.result,
      error: lane?.error,
      steerMessages: lane?.steerMessages,
      ...snapshot,
      fileChanges: snapshot.fileChanges || lane?.fileChanges || lane?.message?.fileChanges || null,
    },
  ]);
}

/** The follow-up prompt rendered as the next user message in the agent thread. */
export function backgroundAgentFollowUpPromptMessage(prompt, options = {}) {
  const content = backgroundAgentText(prompt);
  if (!content) return null;
  const timestamp = Number(options.timestamp || 0) || Date.now();
  return {
    role: 'user',
    content,
    body: { text: content },
    timestamp,
    backgroundFollowUpRound: backgroundAgentRoundNumber(options.round),
    _backgroundFollowUpRowKey: `background:${String(options.laneId || '')}:follow-up:${String(options.executionId || timestamp)}`,
  };
}

export function backgroundAgentRoundOf(record) {
  return backgroundAgentRoundNumber(record?.followUpRound);
}

/** Follow-up fields every lane, durable work record and detail record carries. */
export function backgroundAgentLaneRoundState(lane, laneId = lane?.id, executionId = '') {
  const exec = String(lane?.executionId || '').trim() || (executionId && executionId !== laneId ? String(executionId) : '');
  return {
    executionId: exec || undefined,
    followUpRound: backgroundAgentRoundOf(lane) || undefined,
    roundPrompt: lane?.roundPrompt || '',
    rounds: Array.isArray(lane?.rounds) ? lane.rounds : [],
  };
}

/** Durable work only counts for per-round fields when it records the round the lane shows. */
export function backgroundAgentWorkIsLaneRound(work, lane, laneId) {
  return !!work && backgroundAgentRoundOf(work) === backgroundAgentRoundOf(lane)
    && String(work.executionId || work.id) === String(lane?.executionId || laneId);
}

/** A lane that continues a dismissed or cold agent thread from its durable record. */
export function backgroundAgentLaneSeed(id, work) {
  return { id, sessionId: work.sessionId, task: work.task, prompt: work.task, ...backgroundAgentLaneRoundState(work, id), steerMessages: [] };
}

/** The finishing round, from the lane's live message, else its durable record of the same round. */
export function backgroundAgentMessageRoundSnapshot(lane, stored, storedProcessEntries = () => []) {
  const live = lane?.message && typeof lane.message === 'object' ? lane.message : null;
  const durable = stored && backgroundAgentRoundOf(stored) === backgroundAgentRoundOf(lane) ? stored : null;
  return {
    status: lane.status || durable?.status,
    startedAt: lane.startedAt || durable?.startedAt,
    completedAt: lane.completedAt || durable?.completedAt,
    result: backgroundAgentText(lane.result, live?.content, live?.body?.text, durable?.result),
    error: backgroundAgentText(lane.error, durable?.error),
    steerMessages: (lane.steerMessages?.length ? lane.steerMessages : durable?.steerMessages) || [],
    liveTraceEntries: live?.liveTraceEntries?.length ? live.liveTraceEntries : (durable?.liveTraceEntries || []),
    processEntries: live?.processEntries?.length ? live.processEntries : storedProcessEntries(durable),
    fileChanges: lane.fileChanges || live?.fileChanges || durable?.fileChanges || null,
  };
}

/**
 * Archive the lane's current round and reset its per-round state so the
 * follow-up streams into a fresh answer. `reset` adds client-specific fields.
 */
export function beginBackgroundAgentFollowUpRound(lane, executionId, link, snapshot = {}, options = {}) {
  lane.rounds = archiveBackgroundAgentRound(lane, snapshot);
  Object.assign(lane, {
    executionId,
    followUpRound: link?.round || backgroundAgentRoundOf(lane) + 1,
    roundPrompt: '',
    status: 'running',
    result: '',
    error: '',
    fileChanges: null,
    plan: null,
    approvalRequest: null,
    steerMessages: [],
    streamId: '',
    lastSeq: 0,
    startedAt: Number(options.startedAt || 0) || Date.now(),
    completedAt: null,
  }, options.reset || {});
  return lane;
}

/**
 * Apply a frame's round relationship to its lane. Returns false for a stale
 * frame (drop it). A new follow-up round archives the current one first;
 * `options.snapshot` (object or function) is read before the reset.
 */
export function advanceBackgroundAgentLane(lane, executionId, link, options = {}) {
  const transition = backgroundAgentRoundTransition(lane, executionId, link);
  if (transition === 'stale') return false;
  if (transition === 'new') {
    const snapshot = typeof options.snapshot === 'function' ? options.snapshot() : options.snapshot;
    beginBackgroundAgentFollowUpRound(lane, executionId, link, snapshot || {}, options);
  } else if (link && !lane.executionId) {
    Object.assign(lane, { executionId, followUpRound: link.round || 1 });
  }
  return true;
}

export function normalizeBackgroundAgentEvent(event = {}) {
  const data = event.data && typeof event.data === 'object' ? event.data : {};
  const source = { ...data, ...event };
  // Stream chunks are not labels: leading/trailing and space-only deltas matter.
  const content = String(source.content || source.text || source.message || source.reply || source.result || '');
  if (!content && !source.type && !source.eventType) return null;
  const streamId = String(source.streamId || data.streamId || '').trim();
  const seq = Math.max(0, Math.floor(Number(source.seq || data.seq || 0)) || 0);
  const eventId = String(source.id || source.eventId || data.eventId || (streamId && seq ? `background_trace_${streamId}_${seq}` : '')).trim();
  const extra = source.extra && typeof source.extra === 'object' ? source.extra : data;
  return {
    id: eventId || undefined,
    seq: seq || undefined,
    streamId: streamId || undefined,
    at: Number(source.at || data.at || 0) || undefined,
    ts: String(source.ts || source.time || '').trim(),
    type: String(source.type || source.eventType || 'info').trim(),
    actor: String(source.actor || '').trim(),
    text: content,
    content,
    ...(extra && Object.keys(extra).length ? { extra } : {}),
  };
}

function normalizeBackgroundAgentTrace(entry = {}) {
  if (!entry || typeof entry !== 'object') return null;
  const text = String(entry.text || entry.content || entry.message || '');
  if (!text && !entry.activity && !entry.preview) return null;
  const extra = entry.extra && typeof entry.extra === 'object' ? entry.extra : null;
  const streamId = String(entry.streamId || extra?.streamId || '').trim();
  const seq = Math.max(0, Math.floor(Number(entry.seq || extra?.seq || 0)) || 0);
  const id = String(entry.id || (streamId && seq ? `background_trace_${streamId}_${seq}` : '')).trim();
  return {
    ...entry,
    ...(id ? { id } : {}),
    type: String(entry.type || entry.kind || 'info').trim().toLowerCase(),
    ...(text ? { text } : {}),
    ...(streamId ? { streamId } : {}),
    ...(seq ? { seq } : {}),
    time: String(entry.time || entry.ts || '').trim(),
  };
}

function normalizeBackgroundAgentSteer(message = {}) {
  const content = String(message.content || message.text || message.message || '').trim();
  if (!content) return null;
  const timestamp = Number(message.timestamp || message.createdAt || Date.now()) || Date.now();
  const id = String(message.id || `background_steer_${timestamp}_${hashBackgroundAgent(content)}`).trim();
  const source = String(message.source || '').trim();
  const actor = String(message.actor || (/^(?:background_ops|agent_run_ops|task_|internal_)/i.test(source) ? 'Prometheus' : 'User')).trim();
  const groupId = String(message.workflowGroupId || '').trim();
  return {
    id,
    role: 'user',
    content,
    timestamp,
    streamId: String(message.streamId || '').trim(),
    seq: Math.max(0, Math.floor(Number(message.seq || 0) || 0)),
    source,
    actor,
    channelLabel: 'steer',
    workflowGroupId: /^chat_steer_background_/i.test(groupId) || !groupId ? `background_steer_${id}` : groupId,
    workflowPart: 'interruption',
    workflowLabel: actor === 'Prometheus' ? 'Prometheus steered agent' : 'Message sent as steer',
  };
}

export function mergeBackgroundAgentSteerMessages(existing = [], incoming = []) {
  const merged = [];
  for (const raw of [...existing, ...incoming]) {
    const steer = normalizeBackgroundAgentSteer(raw);
    if (!steer) continue;
    const priorIndex = merged.findIndex((item) => item.id === steer.id
      || ((!item.seq || !steer.seq)
        && item.content === steer.content
        && Math.abs(item.timestamp - steer.timestamp) < 10_000));
    if (priorIndex < 0) merged.push(steer);
    else merged[priorIndex] = {
      ...merged[priorIndex], ...steer,
      id: steer.seq ? steer.id : merged[priorIndex].id,
      seq: steer.seq || merged[priorIndex].seq,
      streamId: steer.streamId || merged[priorIndex].streamId,
    };
  }
  return merged.sort((a, b) => a.timestamp - b.timestamp).slice(-80);
}

export function normalizeBackgroundAgentWork(record = {}) {
  const id = String(record.id || record.bgId || record.backgroundId || record.agentId || '').trim();
  const sessionId = String(record.sessionId || record.spawnerSessionId || record.parentSessionId || '').trim();
  if (!id || !sessionId) return null;
  const identity = resolveBackgroundAgentIdentity(id, {
    existingName: record.agentName || record.name,
    existingColor: record.agentColor || record.color,
  });
  const status = String(record.status || record.state || 'completed').trim().toLowerCase();
  const updatedAt = Number(record.updatedAt || record.completedAt || record.workEndedAt || Date.now()) || Date.now();
  const terminal = ['completed', 'failed', 'timed_out'].includes(status);
  const completedAt = Number(record.completedAt || record.workEndedAt || 0) || (terminal ? updatedAt : 0);
  const stream = record.stream && typeof record.stream === 'object' ? record.stream : {};
  const events = (Array.isArray(record.events) ? record.events : Array.isArray(record.processEntries) ? record.processEntries : [])
    .map(normalizeBackgroundAgentEvent)
    .filter(Boolean);
  const liveTraceEntries = mergeBackgroundAgentTraceEntries(
    [],
    Array.isArray(record.liveTraceEntries) ? record.liveTraceEntries : [],
  );
  const executionId = String(record.executionId || '').trim();
  const followUpRound = backgroundAgentRoundOf(record);
  const rounds = normalizeBackgroundAgentRounds(record.rounds);
  return {
    id,
    sessionId,
    ...(executionId && executionId !== id ? { executionId } : {}),
    ...(followUpRound ? { followUpRound, roundPrompt: backgroundAgentText(record.roundPrompt) } : {}),
    ...(rounds.length ? { rounds } : {}),
    backgroundSessionId: String(record.backgroundSessionId || record.bgSessionId || '').trim(),
    agentName: identity.name,
    agentColor: identity.color,
    task: backgroundAgentText(record.task, record.prompt),
    model: String(record.model || record.executor_model || '').trim(),
    providerId: String(record.providerId || record.provider || '').trim(),
    reasoningEffort: String(record.reasoningEffort || record.executor_reasoning_effort || record.reasoning_effort || '').trim(),
    plan: record.plan && typeof record.plan === 'object' ? record.plan : null,
    status,
    startedAt: Number(record.startedAt || record.workStartedAt || record.createdAt || 0) || 0,
    completedAt,
    updatedAt,
    result: backgroundAgentText(record.result, record.finalResult, record.reply, record.output),
    streamingText: typeof record.streamingText === 'string' ? record.streamingText : backgroundAgentText(record.streamingText),
    error: backgroundAgentText(record.error),
    fileChanges: record.fileChanges || null,
    streamId: String(record.streamId || stream.streamId || '').trim(),
    lastSeq: Math.max(0, Math.floor(Number(record.lastSeq || stream.lastSeq || 0)) || 0),
    events: mergeBackgroundAgentEvents([], events),
    liveTraceEntries,
    steerMessages: mergeBackgroundAgentSteerMessages([], Array.isArray(record.steerMessages) ? record.steerMessages : Array.isArray(record.steers) ? record.steers : []),
  };
}

function backgroundAgentTraceKey(entry = {}) {
  const streamId = String(entry.streamId || '').trim();
  const seq = Math.max(0, Math.floor(Number(entry.seq || 0)) || 0);
  if (streamId && seq) return `stream:${streamId}:${seq}`;
  const id = String(entry.id || '').trim();
  if (id) return `id:${id}`;
  return [
    String(entry.type || ''),
    String(entry.extra?.source || ''),
    String(entry.text || entry.content || '').replace(/\s+/g, ' ').trim(),
    String(entry.time || entry.ts || ''),
  ].join('|');
}

export function mergeBackgroundAgentTraceEntries(existing = [], incoming = []) {
  const byKey = new Map();
  const add = (entry) => {
    const normalized = normalizeBackgroundAgentTrace(entry);
    if (!normalized) return;
    const key = backgroundAgentTraceKey(normalized);
    const previous = byKey.get(key);
    byKey.set(key, previous
      ? { ...previous, ...normalized, extra: { ...(previous.extra || {}), ...(normalized.extra || {}) } }
      : normalized);
  };
  (Array.isArray(existing) ? existing : []).forEach(add);
  (Array.isArray(incoming) ? incoming : []).forEach(add);
  return Array.from(byKey.values())
    .sort((a, b) => {
      const aStream = String(a.streamId || '');
      const bStream = String(b.streamId || '');
      if (aStream && aStream === bStream && Number(a.seq || 0) !== Number(b.seq || 0)) return Number(a.seq || 0) - Number(b.seq || 0);
      if (aStream && !bStream) return -1;
      if (!aStream && bStream) return 1;
      return (Number(a.at || 0) || Date.parse(a.ts || '') || 0)
        - (Number(b.at || 0) || Date.parse(b.ts || '') || 0);
    })
    .slice(-500);
}

function backgroundAgentEventKey(event = {}) {
  const streamId = String(event.streamId || '').trim();
  const seq = Math.max(0, Math.floor(Number(event.seq || 0)) || 0);
  if (streamId && seq) return `stream:${streamId}:${seq}`;
  const id = String(event.id || '').trim();
  if (id) return `id:${id}`;
  return [
    String(event.ts || event.at || ''),
    String(event.type || ''),
    String(event.actor || ''),
    String(event.content || ''),
  ].join('|');
}

export function mergeBackgroundAgentEvents(existing = [], incoming = []) {
  const byKey = new Map();
  const add = (event) => {
    const normalized = normalizeBackgroundAgentEvent(event);
    if (!normalized) return;
    const key = backgroundAgentEventKey(normalized);
    const previous = byKey.get(key);
    byKey.set(key, previous ? { ...previous, ...normalized, extra: { ...(previous.extra || {}), ...(normalized.extra || {}) } } : normalized);
  };
  (Array.isArray(existing) ? existing : []).forEach(add);
  (Array.isArray(incoming) ? incoming : []).forEach(add);
  return Array.from(byKey.values())
    .sort((a, b) => {
      const aStream = String(a.streamId || '');
      const bStream = String(b.streamId || '');
      if (aStream && aStream === bStream && Number(a.seq || 0) !== Number(b.seq || 0)) return Number(a.seq || 0) - Number(b.seq || 0);
      if (aStream && !bStream) return -1;
      if (!aStream && bStream) return 1;
      const aAt = Number(a.at || 0) || Date.parse(a.ts || '') || 0;
      const bAt = Number(b.at || 0) || Date.parse(b.ts || '') || 0;
      return aAt - bAt;
    })
    .slice(-1200);
}

function cacheBackgroundAgentWork(raw, records) {
  backgroundAgentWorkCacheRaw = raw;
  backgroundAgentWorkCache = records;
  return records;
}

export function readBackgroundAgentWork() {
  try {
    const raw = localStorage.getItem(BACKGROUND_AGENT_WORK_KEY) || '[]';
    if (raw === backgroundAgentWorkCacheRaw && Array.isArray(backgroundAgentWorkCache)) {
      return backgroundAgentWorkCache;
    }
    const parsed = JSON.parse(raw);
    const normalized = Array.isArray(parsed) ? parsed.map(normalizeBackgroundAgentWork).filter(Boolean) : [];
    return cacheBackgroundAgentWork(raw, normalized);
  } catch {
    return cacheBackgroundAgentWork(null, []);
  }
}

export function writeBackgroundAgentWork(records = []) {
  try {
    const normalized = (Array.isArray(records) ? records : [])
      .map(normalizeBackgroundAgentWork)
      .filter(Boolean)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 80);
    const raw = JSON.stringify(normalized);
    localStorage.setItem(BACKGROUND_AGENT_WORK_KEY, raw);
    return cacheBackgroundAgentWork(raw, normalized);
  } catch {
    return cacheBackgroundAgentWork(null, []);
  }
}

function cancelBackgroundAgentWorkPersistence() {
  if (backgroundAgentWorkPersistTimer === null) return;
  if (typeof clearTimeout === 'function') clearTimeout(backgroundAgentWorkPersistTimer);
  backgroundAgentWorkPersistTimer = null;
}

function flushBackgroundAgentWorkPersistence() {
  cancelBackgroundAgentWorkPersistence();
  if (!backgroundAgentWorkPersistPending) return;
  backgroundAgentWorkPersistPending = false;
  writeBackgroundAgentWork(readBackgroundAgentWork());
}

function scheduleBackgroundAgentWorkPersistence() {
  backgroundAgentWorkPersistPending = true;
  cancelBackgroundAgentWorkPersistence();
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

export function persistBackgroundAgentWork(record = {}, options = {}) {
  const normalized = normalizeBackgroundAgentWork(record);
  if (!normalized) return null;
  const records = readBackgroundAgentWork();
  const index = records.findIndex((item) => item.id === normalized.id && item.sessionId === normalized.sessionId);
  if (index >= 0 && backgroundAgentRoundOf(normalized) !== backgroundAgentRoundOf(records[index])) {
    // A follow-up round replaces the per-round buffers wholesale; merging would
    // pull the archived round's events back into the current one. A late write
    // from an older round never overwrites a newer one.
    if (backgroundAgentRoundOf(normalized) > backgroundAgentRoundOf(records[index])) records[index] = normalized;
  } else if (index >= 0) {
    const previous = records[index];
    const previousLastSeq = Number(previous.lastSeq || 0);
    const normalizedLastSeq = Number(normalized.lastSeq || 0);
    const sameStream = Boolean(normalized.streamId)
      && normalized.streamId === String(previous.streamId || '').trim();
    const previousEvents = Array.isArray(previous.events) ? previous.events : [];
    const hasCompleteEventBuffer = normalized.events.length >= previousEvents.length;
    records[index] = {
      ...previous,
      ...normalized,
      // The live lane already owns an ordered append-only process buffer. Keep
      // that hot path cheap and reserve the Map/sort merge for replayed or
      // out-of-order frames.
      events: sameStream && normalizedLastSeq > previousLastSeq && hasCompleteEventBuffer
        ? normalized.events.slice(-1200)
        : mergeBackgroundAgentEvents(previousEvents, normalized.events),
      liveTraceEntries: mergeBackgroundAgentTraceEntries(previous.liveTraceEntries, normalized.liveTraceEntries),
      steerMessages: mergeBackgroundAgentSteerMessages(previous.steerMessages, normalized.steerMessages),
      backgroundSessionId: normalized.backgroundSessionId || previous.backgroundSessionId,
      model: normalized.model || previous.model,
      providerId: normalized.providerId || previous.providerId,
      reasoningEffort: normalized.reasoningEffort || previous.reasoningEffort,
      plan: normalized.plan || previous.plan,
      streamId: normalized.streamId || previous.streamId,
      lastSeq: Math.max(previousLastSeq, normalizedLastSeq),
      streamingText: normalized.streamingText || previous.streamingText || '',
    };
  } else records.push(normalized);
  if (options.immediate === true) {
    backgroundAgentWorkPersistPending = true;
    flushBackgroundAgentWorkPersistence();
  } else {
    scheduleBackgroundAgentWorkPersistence();
  }
  return normalized;
}

if (typeof globalThis !== 'undefined' && typeof globalThis.addEventListener === 'function') {
  globalThis.addEventListener('pagehide', flushBackgroundAgentWorkPersistence);
}

// Lineage rows from live stream lanes. The stored list is debounced and
// /api/background cannot see agents that run in the runtime worker, so a
// streaming lane is the freshest copy of a running agent. Lanes without a
// session id belong to `fallbackSessionId` (the active chat).
export function backgroundAgentLaneRecords(lanes, sessionId = '', fallbackSessionId = '') {
  const sid = String(sessionId || '').trim();
  const out = [];
  for (const lane of lanes || []) {
    if (!sid || !lane?.id || (lane.sessionId || fallbackSessionId) !== sid) continue;
    const fields = { id: lane.id, sessionId: sid, status: lane.status, task: lane.task, model: lane.model, providerId: lane.providerId,
      reasoningEffort: lane.reasoningEffort, startedAt: lane.startedAt, updatedAt: lane.updatedAt, completedAt: lane.completedAt, result: lane.result, error: lane.error };
    out.push(Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined && value !== null && value !== '')));
  }
  return out;
}

export function backgroundAgentWorkForSession(sessionId = '') {
  const sid = String(sessionId || '').trim();
  return readBackgroundAgentWork()
    .filter((item) => !sid || item.sessionId === sid)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

export function findBackgroundAgentWork(id = '', sessionId = '') {
  const cleanId = String(id || '').trim();
  const cleanSessionId = String(sessionId || '').trim();
  return readBackgroundAgentWork().find((item) => item.id === cleanId && (!cleanSessionId || item.sessionId === cleanSessionId)) || null;
}

export function backgroundAgentPreview(value, max = 120) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, Math.max(1, max - 3))}...` : text;
}

export function backgroundAgentAgeLabel(timestamp, now = Date.now()) {
  const age = Math.max(0, Number(now || Date.now()) - Number(timestamp || 0));
  if (!Number(timestamp) || age < 45_000) return 'just now';
  const minutes = Math.floor(age / 60_000);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

export function backgroundAgentRecordToMessage(record = {}) {
  const identity = resolveBackgroundAgentIdentity(record.id, {
    existingName: record.agentName || record.name,
    existingColor: record.agentColor || record.color,
  });
  const agentName = identity.name || 'Background agent';
  const status = String(record.status || '').toLowerCase();
  const running = ['running', 'queued', 'in_progress'].includes(status);
  const terminalFallback = status === 'timed_out'
    ? 'Background agent timed out.'
    : status === 'failed'
      ? backgroundAgentText(record.error) || 'Background agent failed.'
      : status === 'completed'
        ? 'Background task completed with no textual output.'
        : '';
  const result = backgroundAgentText(
    record.result,
    record.finalResult,
    record.reply,
    record.output,
    record.error,
    running ? record.streamingText : '',
    terminalFallback,
  );
  return {
    role: 'ai',
    from: agentName,
    content: result,
    body: { sender: agentName, text: result },
    processEntries: Array.isArray(record.events) ? record.events.slice() : [],
    liveTraceEntries: Array.isArray(record.liveTraceEntries) ? record.liveTraceEntries.slice() : [],
    streaming: running,
    createdAt: Number(record.startedAt || Date.now()) || Date.now(),
    timestamp: Number(record.startedAt || Date.now()) || Date.now(),
    workStartedAt: Number(record.startedAt || Date.now()) || Date.now(),
    workEndedAt: Number(record.completedAt || 0) || undefined,
    workDurationMs: Number(record.completedAt || 0) && Number(record.startedAt || 0)
      ? Math.max(0, Number(record.completedAt) - Number(record.startedAt))
      : undefined,
    // The worker's own edits render on its own answer once it finishes.
    fileChanges: running ? null : (record.fileChanges || null),
  };
}
