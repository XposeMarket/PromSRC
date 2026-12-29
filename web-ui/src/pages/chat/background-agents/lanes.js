// Background agent lanes: events, trace and persistence.
import { mergeBackgroundReasoningSummary } from '../../../background-stream-summary.js';
import { applyToolActivityEvent } from '../../../features/chat/optional/tool-activity-runtime.js';
import { chatProgressVisibility } from '../../../features/chat/trace-visibility.js';
import {
  advanceBackgroundAgentLane, backgroundAgentFollowUpLink, backgroundAgentLaneKey, backgroundAgentLaneRoundState,
  findBackgroundAgentWork, resolveBackgroundAgentIdentity,
} from '../../../background-agent-work.js';
import { preferFullBackgroundPrompt } from '../../../features/chat/core/background-full-prompts.js';
import { appendBackgroundAgentEvent, chatPerformanceRuntime, persistBackgroundAgentWork } from '../runtime.js';
import { rememberBackgroundAgentSteer, renderBackgroundAgentDetail, renderBackgroundSpawnDock } from './detail.js';
import { scheduleAgentRowSync } from './agent-rows.js';
import { formatToolCallForLog, formatToolProgressForLog, formatToolResultForLog } from '../stream/process-log.js';
import { renderChecklistItemsHTML } from '../progress-panel.js';
import { renderSourcePanel, sourcePanelEnvironmentIsVisible } from '../sources/source-panel.js';

// ---- Background Spawn Dock (one-shot background_spawn agents only) ----

export function ensureBackgroundSpawnDockMap() {
  if (!(window.backgroundSpawnDockMap instanceof Map)) window.backgroundSpawnDockMap = new Map();
  return window.backgroundSpawnDockMap;
}

export function ensureBackgroundSpawnClearedIds() {
  if (!(window.backgroundSpawnClearedIds instanceof Set)) window.backgroundSpawnClearedIds = new Set();
  return window.backgroundSpawnClearedIds;
}

function backgroundSpawnIdentityForLane(lane, allLanes = []) {
  const usedNames = allLanes
    .filter((item) => item && item !== lane && String(item.sessionId || '') === String(lane?.sessionId || ''))
    .map((item) => item.agentName || item.label);
  const usedColors = allLanes
    .filter((item) => item && item !== lane && String(item.sessionId || '') === String(lane?.sessionId || ''))
    .map((item) => item.agentColor);
  return resolveBackgroundAgentIdentity(lane?.id, {
    existingName: lane?.agentName,
    existingColor: lane?.agentColor,
    usedNames,
    usedColors,
  });
}

export function backgroundSpawnWorkRecord(lane) {
  if (!lane) return null;
  const identity = backgroundSpawnIdentityForLane(lane, Array.from(ensureBackgroundSpawnDockMap().values()));
  return {
    id: lane.id,
    ...backgroundAgentLaneRoundState(lane),
    sessionId: lane.sessionId || window.activeChatSessionId,
    agentName: identity.name,
    agentColor: identity.color,
    task: lane.task,
    model: lane.model,
    providerId: lane.providerId,
    reasoningEffort: lane.reasoningEffort,
    plan: lane.plan,
    status: lane.status,
    startedAt: lane.startedAt,
    completedAt: lane.completedAt || (['completed', 'failed'].includes(String(lane.status || '').toLowerCase()) ? lane.updatedAt : 0),
    updatedAt: lane.updatedAt,
    result: lane.result,
    error: lane.error,
    fileChanges: lane.fileChanges,
    events: lane.events,
    liveTraceEntries: backgroundSpawnLaneLiveTrace(lane),
    streamId: lane.streamId,
    lastSeq: lane.lastSeq,
    steerMessages: lane.steerMessages,
  };
}

export function backgroundSpawnLaneForDetail(id, sessionId = window.activeChatSessionId) {
  const cleanId = String(id || '').trim();
  const activeLane = ensureBackgroundSpawnDockMap().get(cleanId);
  if (activeLane && (!sessionId || !activeLane.sessionId || activeLane.sessionId === String(sessionId))) return activeLane;
  return findBackgroundAgentWork(cleanId, sessionId);
}

function backgroundSpawnVoiceWorkgroupId(msg = {}) {
  const direct = String(msg.voiceWorkgroupId || msg.workgroupId || '').trim();
  if (direct) return direct;
  const tag = (Array.isArray(msg.tags) ? msg.tags : [])
    .find((value) => String(value || '').startsWith('voice_workgroup:'));
  return tag ? String(tag).slice('voice_workgroup:'.length).trim() : '';
}

function backgroundSpawnIsVoiceWorker(msg = {}) {
  return msg.voiceDispatch === true || !!backgroundSpawnVoiceWorkgroupId(msg);
}

function backgroundSpawnEventSessionMatches(msg = {}) {
  if (backgroundSpawnIsVoiceWorker(msg)) return false;
  const id = backgroundSpawnLaneId(msg);
  // A follow-up reopens a dismissed agent: it is new activity in that thread.
  if (id && ensureBackgroundSpawnClearedIds().has(id) && !backgroundSpawnFollowUpLink(msg)) return false;
  // Keep an open tab's lane current even when its pane is not visible.
  const sid = String(msg.spawnerSessionId || msg.sessionId || '').trim();
  if (!sid || sid === window.activeChatSessionId || sid === window.agentSessionId) return true;
  if (window.sideChatSplitOpen && sid === window.activeSideChatId) return true;
  return ensureBackgroundSpawnDockMap().get(id)?.sessionId === sid
    || !!window.__PROM_MULTI_CHAT_WORKSPACE?.hasTab?.(sid);
}

function backgroundSpawnExecutionId(msg = {}) {
  return String(msg.bgId || msg.backgroundId || msg.serverAgentId || msg.agentId || '').trim();
}

function backgroundSpawnFollowUpLink(msg = {}) {
  return backgroundAgentFollowUpLink(backgroundSpawnExecutionId(msg), msg, msg.data);
}

// Lanes are keyed by conversation root: a follow-up round lands in its agent.
function backgroundSpawnLaneId(msg = {}) {
  return backgroundAgentLaneKey(backgroundSpawnExecutionId(msg), msg, msg.data);
}

function upsertBackgroundSpawnLane(msg = {}) {
  const id = backgroundSpawnLaneId(msg);
  if (!id) return null;
  const executionId = backgroundSpawnExecutionId(msg) || id;
  const link = backgroundSpawnFollowUpLink(msg);
  const lanes = ensureBackgroundSpawnDockMap();
  if (link && !lanes.has(id)) {
    // The agent's lane was dismissed or cleared: continue its stored thread.
    ensureBackgroundSpawnClearedIds().delete(id);
    const stored = findBackgroundAgentWork(id, String(msg.sessionId || msg.spawnerSessionId || window.activeChatSessionId || '').trim()) || findBackgroundAgentWork(id);
    if (stored) lanes.set(id, { ...stored, label: stored.agentName, events: Array.isArray(stored.events) ? stored.events : [] });
  }
  const existing = lanes.get(id) || {};
  // Drop a stale (earlier-round) frame; a new round archives the current one.
  if (!advanceBackgroundAgentLane(existing, executionId, link, {
    startedAt: msg.startedAt,
    snapshot: () => ({ liveTraceEntries: backgroundSpawnLaneLiveTrace(existing), processEntries: existing.events }),
    reset: { events: [], liveTraceEntries: [], __liveTraceEventsRef: null, completedAt: 0 },
  })) return null;
  // A round's task text is its follow-up prompt; the lane's task stays the root assignment.
  const incomingTask = String(msg.task || msg.prompt || '').trim();
  // A later partial copy (capped live frame, poll preview) never replaces the full text.
  if (link && incomingTask) existing.roundPrompt = preferFullBackgroundPrompt(existing.roundPrompt, incomingTask);
  const identity = resolveBackgroundAgentIdentity(id, {
    existingName: existing.agentName,
    existingColor: existing.agentColor,
    usedNames: Array.from(lanes.values()).filter((lane) => lane !== existing).map((lane) => lane.agentName || lane.label),
    usedColors: Array.from(lanes.values()).filter((lane) => lane !== existing).map((lane) => lane.agentColor),
  });
  const lane = {
    id,
    ...backgroundAgentLaneRoundState(existing, id, executionId),
    sessionId: String(msg.spawnerSessionId || msg.sessionId || existing.sessionId || window.activeChatSessionId || '').trim(),
    label: identity.name,
    agentName: identity.name,
    agentColor: identity.color,
    task: String((link ? existing.task || incomingTask : preferFullBackgroundPrompt(existing.task, incomingTask)) || '').trim(),
    model: msg.model || existing.model || '',
    providerId: msg.providerId || existing.providerId || '',
    reasoningEffort: msg.reasoningEffort || msg.executor_reasoning_effort || existing.reasoningEffort || '',
    status: String(msg.state || existing.status || 'running').trim(),
    events: Array.isArray(existing.events) ? existing.events : [],
    liveTraceEntries: Array.isArray(existing.liveTraceEntries) ? existing.liveTraceEntries : [],
    expanded: existing.expanded === true,
    startedAt: Number(existing.startedAt || Date.now()),
    updatedAt: Date.now(),
    completedAt: Number(existing.completedAt || msg.completedAt || 0) || 0,
    result: existing.result || '',
    error: existing.error || '',
    fileChanges: msg.fileChanges || existing.fileChanges || null,
    plan: existing.plan || null,
    steerMessages: Array.isArray(existing.steerMessages) ? existing.steerMessages : [],
    streamId: String(existing.streamId || msg.streamId || msg.data?.streamId || '').trim(),
    lastSeq: Math.max(0, Math.floor(Number(existing.lastSeq || 0)) || 0),
  };
  lanes.set(id, lane);
  return lane;
}

function backgroundSpawnToolLabel(evt = {}) {
  const action = String(evt.action || evt.name || evt.toolName || evt.eventType || '').trim();
  if (!action) return 'Working';
  return action.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

function backgroundSpawnPreview(value, max = 180) {
  let raw = '';
  try {
    raw = typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    raw = String(value || '');
  }
  raw = raw.replace(/\s+/g, ' ').trim();
  return raw.length > max ? `${raw.slice(0, max - 3)}...` : raw;
}


export function backgroundAgentEventsToLiveTraceEntries(events = []) {
  const trace = [];
  let narration = '';
  let narrationEntry = null;
  const flushNarration = () => {
    if (narration.trim()) trace.push({
      id: narrationEntry?.id || `background_token_${narrationEntry?.seq || trace.length}`,
      type: 'preamble', text: narration,
      streamId: narrationEntry?.streamId, seq: narrationEntry?.seq,
      extra: { source: 'agent_thought', visibility: 'user', streamId: narrationEntry?.streamId, seq: narrationEntry?.seq },
    });
    narration = '';
    narrationEntry = null;
  };
  (Array.isArray(events) ? events : []).forEach((entry, index) => {
    if (!entry || typeof entry !== 'object') return;
    const extra = entry.extra && typeof entry.extra === 'object' ? entry.extra : entry;
    const eventType = String(extra.eventType || extra.event || entry.eventType || entry.type || '').trim().toLowerCase();
    const action = String(extra.action || extra.name || extra.toolName || '').trim();
    if (eventType === 'token') {
      narrationEntry ||= entry;
      narration += String(extra.text || entry.content || '');
      return;
    }
    if (['token_narration_boundary', 'final', 'done', 'final_response_start'].includes(eventType)) {
      // These frames repeat/replace the pending answer; the boundary owns it.
      narration = '';
      narrationEntry = null;
    } else if (['tool_call', 'tool_result', 'tool_progress', 'agent_thought', 'vision_injected'].includes(eventType)) flushNarration();
    if (eventType === 'agent_thought') {
      const text = String(extra.text || extra.thinking || entry.content || '');
      if (text.trim()) trace.push({ ...entry, type: 'preamble', text, extra: { ...extra, source: 'agent_thought', visibility: 'user', reasoningKind: undefined } });
      return;
    }
    if (eventType === 'vision_injected' || entry.type === 'vision') {
      const preview = extra.preview || entry.preview;
      if (preview?.dataUrl) trace.push({ id: entry.id || `background_trace_${index}`, type: 'vision', text: extra.label || entry.content || 'Image preview', preview, previewTitle: extra.previewTitle || preview.title, extra });
      return;
    }
    if (eventType === 'token_narration_boundary' || entry.type === 'preamble') {
      const text = String(extra.text || extra.narration || entry.content || '');
      if (text.trim()) trace.push({ id: entry.id || `background_trace_${index}`, type: 'preamble', text, extra: { ...extra, source: 'agent_thought', visibility: 'user' } });
      return;
    }
    const payload = {
      ...extra,
      action,
      args: extra.args || extra.params || extra.input,
      result: extra.result ?? extra.output ?? extra.error ?? (entry.type === 'result' || entry.type === 'error' ? entry.content : undefined),
      message: extra.message || (entry.type === 'info' ? entry.content : undefined),
      error: extra.error || entry.type === 'error',
      ok: extra.ok !== false && extra.success !== false && entry.type !== 'error' && !extra.error,
      callId: extra.callId || extra.toolCallId || extra.tool_call_id,
    };
    if (eventType === 'tool_call' || entry.type === 'tool' || entry.type === 'skill') {
      if (action) applyToolActivityEvent(trace, 'call', payload);
      return;
    }
    if (eventType === 'tool_result' || entry.type === 'result' || entry.type === 'error') {
      if (action) applyToolActivityEvent(trace, 'result', payload);
      else {
        const text = String(entry.content || extra.message || extra.error || '').trim();
        if (text) trace.push({
          id: `background_trace_${index}`,
          type: entry.type === 'error' ? 'error' : 'result',
          text,
          ts: String(entry.ts || ''),
        });
      }
      return;
    }
    if (eventType === 'tool_progress') {
      if (action) applyToolActivityEvent(trace, 'progress', payload);
      return;
    }
    // Stream chunks keep their own whitespace (see mergeBackgroundReasoningSummary).
    if (eventType === 'reasoning_summary' || eventType === 'reasoning_summary_delta' || eventType === 'reasoning_delta') {
      const text = String(extra.thinking || extra.text || extra.message || entry.content || '');
      mergeBackgroundReasoningSummary(trace, text, {
        ...extra,
        source: 'reasoning_summary',
        visibility: 'summary',
        reasoningKind: 'summary',
      }, entry.id || index, { delta: eventType.endsWith('_delta'), legacy: !extra.raw });
      return;
    }
    if (eventType === 'thinking' || eventType === 'agent_thought' || eventType === 'thinking_delta' || entry.type === 'think') {
      const rawThought = String(extra.thinking || extra.text || entry.content || '');
      const text = eventType === 'thinking_delta' ? rawThought : rawThought.trim();
      const visibility = chatProgressVisibility({ ...extra, type: eventType || entry.type });
      if (!text.trim() || visibility === 'private') return;
      const previous = trace[trace.length - 1];
      const visibleExtra = {
        ...extra,
        source: String(extra.source || (visibility === 'summary' ? 'reasoning_summary' : 'agent_thought')),
        visibility,
        ...(visibility === 'summary' ? { reasoningKind: 'summary' } : { reasoningKind: 'full_thought' }),
      };
      if (visibility === 'summary') {
        mergeBackgroundReasoningSummary(trace, text, extra, entry.id || index, { delta: eventType === 'thinking_delta', legacy: !extra.raw });
      } else if (previous?.type === 'think' && previous.extra?.source === visibleExtra.source
        && (eventType === 'thinking_delta' || !/[.!?:]\s*$/.test(previous.text || ''))) {
        previous.text = `${previous.text || ''}${text}`;
        previous.extra = visibleExtra;
      } else {
        trace.push({
          id: entry.id || `background_trace_${index}`,
          type: 'think',
          text,
          ts: String(entry.ts || ''),
          extra: visibleExtra,
        });
      }
      return;
    }
    // Runtime lifecycle packets belong to the working status, not the
    // chronological assistant/reasoning journal (same contract as mobile).
    if (eventType === 'info' || eventType === 'heartbeat' || eventType === 'ui_preflight') return;
  });
  flushNarration();
  return trace;
}

function backgroundSpawnProcessEntryFromEvent(msg = {}) {
  const entry = backgroundSpawnProcessEntryFromEventLegacy(msg);
  if (!entry) return null;
  const streamId = String(msg.streamId || msg.data?.streamId || '').trim();
  const seq = Math.max(0, Math.floor(Number(msg.seq || msg.data?.seq || 0)) || 0);
  return {
    ...entry,
    ...(streamId ? { streamId } : {}),
    ...(seq ? { seq } : {}),
    ...(msg.id || msg.eventId ? { id: String(msg.id || msg.eventId) } : {}),
    ...(msg.at ? { at: Number(msg.at) || Date.now() } : {}),
  };
}

function backgroundSpawnProcessEntryFromEventLegacy(msg = {}) {
  const eventType = String(msg.eventType || msg.type || '').trim();
  const ts = new Date().toLocaleTimeString();
  const action = String(msg.action || msg.name || msg.toolName || '').trim();
  const extra = { ...msg, event: eventType };
  const label = backgroundSpawnToolLabel({ ...msg, eventType: action || eventType });
  switch (eventType) {
    case 'vision_injected':
      return msg.preview?.dataUrl ? { ts, type: 'vision', actor: 'Background Agent', content: msg.label || 'Image preview', extra } : null;
    case 'token':
      return msg.text ? { ts, type: 'token', actor: 'Background Agent', content: msg.text, extra } : null;
    case 'token_narration_boundary':
      return msg.text ? { ts, type: 'preamble', actor: 'Background Agent', content: msg.text, extra } : null;
    case 'tool_call': {
      const args = msg.args || msg.params || msg.input;
      const content = action
        ? formatToolCallForLog(action, args && typeof args === 'object' ? args : {}, null)
        : label;
      const suffix = !action && args ? `: ${backgroundSpawnPreview(args, 140)}` : '';
      return { ts, type: action?.startsWith?.('skill_') ? 'skill' : 'tool', actor: 'Background Agent', content: `${content}${suffix}`, extra };
    }
    case 'tool_result': {
      const text = String(msg.result || msg.output || msg.error || '').trim();
      const ok = msg.ok !== false && msg.success !== false && !msg.error;
      const content = action
        ? formatToolResultForLog(action, backgroundSpawnPreview(text, 240), ok, null)
        : `${label}${text ? ` -> ${backgroundSpawnPreview(text, 220)}` : ok ? ' complete' : ' failed'}`;
      return { ts, type: ok ? 'result' : 'error', actor: 'Background Agent', content, extra };
    }
    case 'tool_progress': {
      const text = String(msg.message || '').trim();
      return text ? { ts, type: 'info', actor: 'Background Agent', content: action ? formatToolProgressForLog(action, text) : `${label}: ${text}`, extra } : null;
    }
    case 'agent_thought': {
      const text = String(msg.text || msg.thinking || '');
      return text.trim() ? { ts, type: 'preamble', actor: 'Background Agent', content: text, extra: { ...extra, source: 'agent_thought', visibility: 'user' } } : null;
    }
    case 'thinking': {
      const text = String(msg.thinking || msg.text || '').trim();
      const visibility = chatProgressVisibility(msg);
      return text && visibility !== 'private'
        ? {
          ts,
          type: 'think',
          actor: 'Background Agent',
          content: text,
          extra: {
            ...extra,
            source: visibility === 'summary' ? 'reasoning_summary' : 'agent_thought',
            visibility,
            reasoningKind: visibility === 'summary' ? 'summary' : 'full_thought',
          },
        }
        : null;
    }
    // Deltas keep their whitespace: a space-only or mid-word chunk is content.
    case 'thinking_delta': {
      const text = String(msg.thinking || msg.text || '');
      const visibility = chatProgressVisibility(msg);
      return text && visibility !== 'private'
        ? { ts, type: 'think', actor: 'Background Agent', content: text, extra: { ...extra, source: 'reasoning_summary', visibility } }
        : null;
    }
    case 'reasoning_summary':
    case 'reasoning_summary_delta':
    case 'reasoning_delta': {
      const rawSummary = String(msg.thinking || msg.text || msg.message || msg.summary || '');
      const text = eventType === 'reasoning_summary' ? rawSummary.trim() : rawSummary;
      return text
        ? {
          ts,
          type: 'think',
          actor: 'Background Agent',
          content: text,
          extra: {
            ...extra,
            eventType,
            source: 'reasoning_summary',
            visibility: 'summary',
            reasoningKind: 'summary',
          },
        }
        : null;
    }
    case 'info':
    case 'heartbeat':
    case 'ui_preflight': {
      const text = String(msg.message || msg.current_step || msg.state || '').trim();
      return text && !/^processing$/i.test(text) ? { ts, type: 'info', actor: 'Background Agent', content: text, extra } : null;
    }
    case 'final':
    case 'done': {
      const text = String(msg.text || msg.reply || '').trim();
      return text ? { ts, type: 'final', actor: 'Background Agent', content: text, extra } : null;
    }
    case 'error': {
      const text = String(msg.message || msg.error || 'Background spawn failed').trim();
      return { ts, type: 'error', actor: 'Background Agent', content: text, extra };
    }
    default:
      return null;
  }
}

function extractBackgroundPlanSteps(value) {
  if (Array.isArray(value)) return value.map((step) => String(step || '').trim()).filter(Boolean);
  if (value && typeof value === 'object') {
    if (Array.isArray(value.steps)) return extractBackgroundPlanSteps(value.steps);
    if (Array.isArray(value.plan)) return extractBackgroundPlanSteps(value.plan);
  }
  return [];
}

function updateBackgroundSpawnPlanFromEvent(lane, msg = {}) {
  if (!lane) return;
  const eventType = String(msg.eventType || msg.type || '').trim();
  const action = String(msg.action || msg.name || msg.toolName || '').trim();
  if (eventType === 'progress_state' && msg.source === 'declared' && Array.isArray(msg.items)) {
    lane.plan = { steps: msg.items.map(item => ({ text: String(item.text || item.label || ''), status: item.status || 'pending' })), activeIndex: Number(msg.activeIndex ?? -1) };
    return;
  }
  if (eventType === 'tool_call' && action === 'bg_plan_declare') {
    const steps = extractBackgroundPlanSteps(msg.args || msg.params || msg.input || msg);
    if (steps.length) {
      lane.plan = {
        steps: steps.map((text, index) => ({ text, status: index === 0 ? 'in_progress' : 'pending' })),
        activeIndex: 0,
      };
    }
    return;
  }
  if (eventType !== 'tool_result' || action !== 'bg_plan_advance') return;
  if (!lane.plan || !Array.isArray(lane.plan.steps) || !lane.plan.steps.length) return;
  const resultText = String(msg.result || msg.output || '').trim();
  const match = resultText.match(/Step\s+(\d+)\s*\/\s*(\d+)\s+complete/i);
  if (!match) return;
  const completedIndex = Math.max(0, Number(match[1]) - 1);
  const total = Math.max(lane.plan.steps.length, Number(match[2]) || lane.plan.steps.length);
  lane.plan.steps.forEach((step, index) => {
    if (index <= completedIndex) step.status = 'done';
    else if (index === completedIndex + 1 && index < total) step.status = 'in_progress';
    else step.status = 'pending';
  });
  lane.plan.activeIndex = completedIndex + 1 < lane.plan.steps.length ? completedIndex + 1 : -1;
}

function renderBackgroundSpawnPlan(lane) {
  const steps = Array.isArray(lane?.plan?.steps) ? lane.plan.steps : [];
  if (!steps.length) return '';
  return `
    <div class="background-spawn-plan">
      <div class="background-spawn-plan-head">
        <strong>Progress</strong>
        <span>${steps.filter((step) => step.status === 'done').length}/${steps.length}</span>
      </div>
      <div class="background-spawn-plan-list">
        ${renderChecklistItemsHTML(steps, { maxText: 160 })}
      </div>
    </div>
  `;
}

function renderBackgroundAgentUi() {
  // Persist matching frames, but never paint hidden panes.
  if (document.hidden || String(window.currentMode || 'chat') !== 'chat') return;
  const detailId = String(window.backgroundAgentDetailId || '').trim();
  if (detailId) renderBackgroundAgentDetail();
  renderBackgroundSpawnDock();
  scheduleAgentRowSync();
  if (typeof renderSourcePanel === 'function' && sourcePanelEnvironmentIsVisible()) renderSourcePanel();
}

function scheduleBackgroundAgentUiUpdate(options = {}) {
  chatPerformanceRuntime.scheduleBackgroundAgentUiUpdate(renderBackgroundAgentUi, options);
}

// Live trace is derived from lane.events. Rebuilding it on every streamed
// frame was O(events) per token; derive lazily and cache by events identity
// (appendBackgroundAgentEvent always returns a new array).
function backgroundSpawnLaneLiveTrace(lane) {
  if (!lane) return [];
  const events = Array.isArray(lane.events) ? lane.events : [];
  if (lane.__liveTraceEventsRef === events && Array.isArray(lane.liveTraceEntries)) return lane.liveTraceEntries;
  if (!events.length && Array.isArray(lane.liveTraceEntries) && lane.liveTraceEntries.length) return lane.liveTraceEntries;
  lane.liveTraceEntries = backgroundAgentEventsToLiveTraceEntries(events);
  lane.__liveTraceEventsRef = events;
  return lane.liveTraceEntries;
}

// Durable persistence normalizes and merges the full event buffer. Doing that
// per streamed frame pinned the main thread while agents ran; coalesce dirty
// lanes and persist each once per window instead.
const BACKGROUND_SPAWN_PERSIST_MS = 750;
const backgroundSpawnDirtyLaneIds = new Set();
let backgroundSpawnPersistTimer = null;
export function flushBackgroundSpawnLanePersistence({ immediate = true } = {}) {
  if (backgroundSpawnPersistTimer) { clearTimeout(backgroundSpawnPersistTimer); backgroundSpawnPersistTimer = null; }
  if (!backgroundSpawnDirtyLaneIds.size) return;
  const ids = [...backgroundSpawnDirtyLaneIds];
  backgroundSpawnDirtyLaneIds.clear();
  const lanes = ensureBackgroundSpawnDockMap();
  ids.forEach((id) => {
    const lane = lanes.get(id);
    if (lane) persistBackgroundAgentWork(backgroundSpawnWorkRecord(lane), immediate ? { immediate: true } : undefined);
  });
}
function scheduleBackgroundSpawnLanePersistence(laneId) {
  backgroundSpawnDirtyLaneIds.add(String(laneId || ''));
  if (backgroundSpawnPersistTimer) return;
  backgroundSpawnPersistTimer = setTimeout(() => {
    backgroundSpawnPersistTimer = null;
    flushBackgroundSpawnLanePersistence({ immediate: false });
  }, BACKGROUND_SPAWN_PERSIST_MS);
}
// Close/hide must not leave dirty lanes waiting on the 750ms timer: flush now.
window.addEventListener('pagehide', flushBackgroundSpawnLanePersistence);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) flushBackgroundSpawnLanePersistence();
});

export function pushBackgroundSpawnEvent(msg = {}) {
  if (!backgroundSpawnEventSessionMatches(msg)) return;
  const lane = upsertBackgroundSpawnLane(msg);
  if (!lane) return;
  const streamId = String(msg.streamId || msg.data?.streamId || '').trim();
  const seq = Math.max(0, Math.floor(Number(msg.seq || msg.data?.seq || 0)) || 0);
  if (streamId) {
    if (lane.streamId && lane.streamId !== streamId) lane.lastSeq = 0;
    lane.streamId = streamId;
    if (seq && seq <= Number(lane.lastSeq || 0)) return;
  }
  lane.status = lane.status === 'completed' || lane.status === 'failed' ? lane.status : 'running';
  if (msg.fileChanges) lane.fileChanges = msg.fileChanges;
  updateBackgroundSpawnPlanFromEvent(lane, msg);
  if (String(msg.eventType || msg.type || '').trim().toLowerCase() === 'user_message') {
    const userText = String(msg.message || msg.text || msg.data?.message || '').trim();
    if (userText) rememberBackgroundAgentSteer(lane.id, userText);
  }
  const entry = backgroundSpawnProcessEntryFromEvent(msg);
  if (entry) {
    lane.events = appendBackgroundAgentEvent(lane.events, entry);
  }
  if (streamId && seq) lane.lastSeq = seq;
  scheduleBackgroundSpawnLanePersistence(lane.id);
  if (!document.hidden && String(window.currentMode || 'chat') === 'chat'
    && (lane.sessionId === String(window.activeChatSessionId || '').trim()
      || (window.sideChatSplitOpen && lane.sessionId === window.activeSideChatId)

      || lane.id === String(window.backgroundAgentDetailId || '').trim())) {
    scheduleBackgroundAgentUiUpdate();
  }
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) scheduleBackgroundAgentUiUpdate({ immediate: true });
});
document.addEventListener('prom-mode-change', () => scheduleBackgroundAgentUiUpdate({ immediate: true }));

export function completeBackgroundSpawnLane(msg = {}) {
  const clearedId = backgroundSpawnLaneId(msg);
  const clearedSessionId = String(msg.sessionId || msg.spawnerSessionId || window.activeChatSessionId || '').trim();
  if (clearedId && ensureBackgroundSpawnClearedIds().has(clearedId) && !backgroundSpawnFollowUpLink(msg)) {
    const existing = findBackgroundAgentWork(clearedId, clearedSessionId) || {};
    const failed = msg.state === 'failed' || msg.state === 'timed_out' || !!msg.error;
    const completedAt = Number(msg.completedAt || Date.now()) || Date.now();
    const identity = resolveBackgroundAgentIdentity(clearedId, {
      existingName: existing.agentName,
      existingColor: existing.agentColor,
    });
    persistBackgroundAgentWork({
      ...existing,
      id: clearedId,
      sessionId: clearedSessionId || existing.sessionId || window.activeChatSessionId,
      agentName: identity.name,
      agentColor: identity.color,
      task: existing.task || msg.task || msg.prompt || '',
      status: failed ? 'failed' : 'completed',
      startedAt: existing.startedAt || msg.startedAt || completedAt,
      completedAt,
      updatedAt: Date.now(),
      result: String(msg.result || existing.result || '').trim(),
      error: String(msg.error || existing.error || '').trim(),
      fileChanges: msg.fileChanges || existing.fileChanges || null,
      events: existing.events || [],
    }, { immediate: true });
    scheduleBackgroundAgentUiUpdate({ immediate: true });
    return;
  }
  if (!backgroundSpawnEventSessionMatches(msg)) return;
  const lane = upsertBackgroundSpawnLane(msg);
  if (!lane) return;
  const failed = msg.state === 'failed' || !!msg.error;
  lane.status = failed ? 'failed' : 'completed';
  lane.completedAt = Number(msg.completedAt || Date.now()) || Date.now();
  lane.result = String(msg.result || '').trim();
  lane.error = String(msg.error || '').trim();
  if (msg.fileChanges) lane.fileChanges = msg.fileChanges;
  const ts = new Date().toLocaleTimeString();
  const content = failed
    ? `${lane.agentName || 'Agent'} failed${lane.error ? `: ${backgroundSpawnPreview(lane.error, 260)}` : ''}`
    : `${lane.agentName || 'Agent'} complete${lane.result ? `: ${backgroundSpawnPreview(lane.result, 260)}` : ''}`;
  lane.events = appendBackgroundAgentEvent(lane.events, {
    ts,
    type: failed ? 'error' : 'final',
    actor: 'Background Agent',
    content,
    extra: msg,
  });
  lane.updatedAt = Date.now();
  backgroundSpawnDirtyLaneIds.delete(lane.id);
  persistBackgroundAgentWork(backgroundSpawnWorkRecord(lane), { immediate: true });
  scheduleBackgroundAgentUiUpdate({ immediate: true });
}
