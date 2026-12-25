// Live progress, reasoning summaries and inline command output.
import { api } from '../../../api.js';
import { wsEventBus } from '../../../ws.js';
import {
  appendCommandTerminalChunkToDom, applyCommandProcessEvent, applyToolActivityEvent, setToolActivityDisclosureState,
} from '../../../features/chat/optional/tool-activity-runtime.js';
import { appendFinalResponseDelta } from '../../../chat-final-response.js';
import { getChatSessionById } from '../session/session-store.js';
import { getSessionStreamState, isSessionThinking } from './stream-state.js';
import { renderChatMessages } from '../messages/timeline.js';
import {
  dedupeDesktopTraceProseText, desktopTraceThoughtKind, isBareThinkingLiveTraceText, isDesktopTraceThoughtType,
  normalizeLiveTraceProseText,
} from './live-trace.js';
import { patchStreamingChatBubble } from './live-trace-dom.js';

export function inferCurrentTurnProcessStartIndex(sess, userContent = '') {
  const log = Array.isArray(sess?.processLog) ? sess.processLog : [];
  if (!log.length) return 0;
  const direct = String(userContent || '').replace(/\s+/g, ' ').trim();
  let fallbackUserText = direct;
  if (!fallbackUserText) {
    for (let i = (Array.isArray(sess?.history) ? sess.history.length : 0) - 1; i >= 0; i -= 1) {
      const msg = sess.history[i];
      if (String(msg?.role || '') === 'user') {
        fallbackUserText = String(msg?.content || '').replace(/\s+/g, ' ').trim();
        break;
      }
    }
  }
  if (fallbackUserText) {
    for (let i = log.length - 1; i >= 0; i -= 1) {
      const entry = log[i] || {};
      const entryText = String(entry.content || entry.text || '').replace(/\s+/g, ' ').trim();
      const entryType = String(entry.type || '').toLowerCase();
      if (entryType === 'user' && entryText === fallbackUserText) return i + 1;
    }
  }
  return 0;
}

export function appendLiveTraceToStreamState(streamState, type, text, { append = false, extra = null } = {}) {
  const content = String(text || '');
  if (!content) return;
  const rawSummary = extra?.source === 'reasoning_summary' && extra?.visibility === 'summary';
  if (!rawSummary && isBareThinkingLiveTraceText(content)) return;
  if (!Array.isArray(streamState.liveTraceEntries)) streamState.liveTraceEntries = [];
  const normalizedType = String(type || 'info').toLowerCase();
  const isThoughtLike = isDesktopTraceThoughtType(normalizedType);
  const thoughtKind = isThoughtLike ? desktopTraceThoughtKind({ type: normalizedType, extra }) : '';
  const last = streamState.liveTraceEntries[streamState.liveTraceEntries.length - 1];
  if (append && last && last.type === normalizedType
    && (!isThoughtLike || desktopTraceThoughtKind(last) === thoughtKind)) {
    last.text = `${last.text || ''}${content}`;
    if (extra && typeof extra === 'object') last.extra = { ...(last.extra || {}), ...extra };
    return;
  }
  const trimmed = rawSummary ? content : content.trim();
  if (!trimmed) return;
  if (last && last.type === normalizedType
    && (!isThoughtLike || desktopTraceThoughtKind(last) === thoughtKind)
    && String(last.text || '').trim() === trimmed) return;
  streamState.liveTraceEntries.push({
    id: `trace_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    type: normalizedType,
    text: trimmed,
    ts: new Date().toLocaleTimeString(),
    ...(extra && typeof extra === 'object' ? { extra } : {}),
  });
}

export function desktopCompactionStatusFromText(value) {
  const text = String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (/^(?:context|thread) compacted\b/.test(text)) return 'compacted';
  if (/^(?:context|thread) compaction (?:failed|error)\b/.test(text)) return 'failed';
  if (/^(?:context|thread) compaction skipped\b/.test(text)) return 'skipped';
  if (/^(?:compacting context|compacting (?:the )?thread|preparing context compaction)\b/.test(text)) return 'compacting';
  return '';
}

export function appendCompactionTraceToStreamState(streamState, status = 'compacting', summary = '', extra = null) {
  if (!streamState) return;
  if (!Array.isArray(streamState.liveTraceEntries)) streamState.liveTraceEntries = [];
  const rawStatus = String(status || 'compacting').trim().toLowerCase();
  const normalizedStatus = rawStatus === 'failed' || rawStatus === 'error'
    ? 'failed'
    : rawStatus === 'skipped'
      ? 'skipped'
      : rawStatus === 'compacting' || rawStatus === 'running' || rawStatus === 'in_progress'
        ? 'compacting'
        : 'compacted';
  const label = normalizedStatus === 'compacting'
    ? 'Compacting context'
    : normalizedStatus === 'failed'
      ? 'Context compaction failed'
      : normalizedStatus === 'skipped'
        ? 'Context compaction skipped'
        : 'Context compacted';
  const cleanSummary = String(summary || extra?.summary || '').trim();
  const payload = {
    ...(extra && typeof extra === 'object' ? extra : {}),
    action: 'context_compaction',
    status: normalizedStatus,
    ...(cleanSummary ? { summary: cleanSummary } : {}),
  };
  const last = streamState.liveTraceEntries[streamState.liveTraceEntries.length - 1];
  if (last && String(last.type || '').toLowerCase() === 'compaction') {
    last.text = label;
    last.status = normalizedStatus;
    if (cleanSummary) last.summary = cleanSummary;
    last.extra = { ...(last.extra || {}), ...payload };
    return;
  }
  streamState.liveTraceEntries.push({
    id: `trace_compact_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    type: 'compaction',
    text: label,
    status: normalizedStatus,
    ...(cleanSummary ? { summary: cleanSummary } : {}),
    ts: new Date().toLocaleTimeString(),
    extra: payload,
  });
}

export function isDesktopProgressNarration(value) {
  const text = normalizeLiveTraceProseText(value).replace(/\s+/g, ' ').trim();
  return /^(?:Clarifying|Explaining|Confirming|Summarizing|Planning|Deciding|Inspecting|Preparing|Starting|Activating|Focusing|Prioritizing|Assessing|Attempting|Identifying|Verifying|Loading|Running|Capturing|Opening|Closing|Reading|Writing|Checking|Reviewing|Collecting|Invoking|Calling|Using|Searching|Coordinating|Waiting|Listing|Retrieving|Inferring|Implementing|Investigating|Exploring)\b/i.test(text);
}

export function setDesktopLiveProgressNarration(streamState, text, appendTrace, { replace = false, visibility = 'summary', source = 'agent_progress', delta = false } = {}) {
  if (!streamState) return false;
  const incoming = String(text || '');
  if (!incoming) return false;
  if (!Array.isArray(streamState.liveTraceEntries)) streamState.liveTraceEntries = [];
  // A progress narration is mutable only while it is the current trace
  // segment. Searching backwards here lets a later summary (after a tool
  // event) rewrite an older narration and collapse the visible timeline.
  const latestTraceEntry = streamState.liveTraceEntries.at(-1);
  const latestTraceExtra = latestTraceEntry?.extra || {};
  const existing = latestTraceEntry
    && String(latestTraceEntry.type || '').toLowerCase() === 'think'
    && String(latestTraceExtra.source || latestTraceEntry.source || '').toLowerCase() === source
    ? latestTraceEntry
    : null;
  if (source === 'reasoning_summary') {
    if (existing) {
      existing.text = delta && !replace ? String(existing.text || '') + incoming : incoming;
      existing.extra = { ...(existing.extra || {}), visibility: 'summary', source, reasoningKind: 'summary' };
    } else {
      appendTrace('think', incoming, { extra: { visibility: 'summary', source, reasoningKind: 'summary' } });
    }
    return true;
  }
  if (!existing) {
    appendTrace('think', incoming, { extra: { visibility, source, reasoningKind: 'summary' } });
    return true;
  }
  const previous = String(existing.text || '').trim();
  const next = incoming.trim();
  if (!next) return false;
  // Providers send both snapshots and token deltas on this channel. Treat a
  // growing snapshot as replacement, otherwise append only when the previous
  // sentence can safely continue. That keeps one mutable progress slot instead
  // of leaving every transport packet behind in the tool timeline.
  const isSnapshot = next.length > previous.length && next.startsWith(previous);
  const canAppend = !replace
    && !isSnapshot
    && previous
    && !/[.!?:]\s*$/.test(previous)
    && (/^\s/.test(incoming) || /^[a-z0-9,'"‘’“”\-—.;:!?)}\]]/.test(next));
  const merged = canAppend
    ? dedupeDesktopTraceProseText(appendFinalResponseDelta(previous, incoming))
    : normalizeLiveTraceProseText(next);
  const latest = canAppend
    ? (merged.split(/\n\s*\n/).map((part) => part.trim()).filter(Boolean).pop() || merged)
    : merged;
  if (!latest) return false;
  const visibilityChanged = String(existing?.extra?.visibility || '') !== visibility;
  if (latest === String(existing.text || '').trim()) {
    if (visibilityChanged) existing.extra = { ...(existing.extra || {}), visibility, source: 'agent_progress', reasoningKind: 'summary' };
    return visibilityChanged;
  }
  existing.text = latest;
  existing.ts = new Date().toLocaleTimeString();
  existing.extra = { ...(existing.extra || {}), visibility, source: 'agent_progress', reasoningKind: 'summary' };
  return true;
}

function shouldAppendDesktopReasoningSummary(streamState, chunk) {
  const incoming = String(chunk || '');
  if (!streamState || !incoming) return false;
  const last = [...(Array.isArray(streamState.liveTraceEntries) ? streamState.liveTraceEntries : [])]
    .reverse()
    .find((entry) => String(entry?.extra?.source || '').toLowerCase() === 'reasoning_summary');
  if (!last) return false;
  const previous = String(last.text || '').trim();
  const next = incoming.trimStart();
  if (!previous || !next || /[.!?:]\s*$/.test(previous)) return false;
  return /^\s/.test(incoming) || /^[a-z0-9,.;:)}\]]/.test(next);
}

function appendDesktopReasoningSummary(streamState, chunk, appendTrace) {
  return setDesktopLiveProgressNarration(streamState, chunk, appendTrace, { source: 'reasoning_summary', delta: true });
}

export function applyToolActivityToStreamState(streamState, phase, payload = {}) {
  if (!streamState) return null;
  if (!Array.isArray(streamState.liveTraceEntries)) streamState.liveTraceEntries = [];
  return applyToolActivityEvent(streamState.liveTraceEntries, phase, payload);
}

function inspectStreamingVisualFences(text) {
  const source = String(text || '');
  const completed = [...source.matchAll(/```(chart|svg|html|mermaid)\s*\r?\n[\s\S]*?```/gi)]
    .map((match) => String(match[1] || '').toLowerCase());
  const openRe = /```(chart|svg|html|mermaid)\s*\r?\n/gi;
  let lastOpen = null;
  for (const match of source.matchAll(openRe)) lastOpen = match;
  let pending = null;
  if (lastOpen && Number.isFinite(lastOpen.index)) {
    const bodyStart = Number(lastOpen.index) + String(lastOpen[0] || '').length;
    if (source.indexOf('```', bodyStart) < 0) {
      pending = {
        renderer: String(lastOpen[1] || '').toLowerCase(),
        ordinal: completed.length,
      };
    }
  }
  return { completed, pending };
}

export function syncStreamingVisualActivity(streamState, text, applyActivity, { finalize = false } = {}) {
  if (!streamState || typeof applyActivity !== 'function') return;
  const inspection = inspectStreamingVisualFences(text);
  const completeCount = inspection.completed.length;
  const active = streamState.visualGeneration;
  const finish = (generation) => {
    if (!generation) return;
    applyActivity('result', {
      action: 'present_visual',
      callId: generation.callId,
      args: { renderer: generation.renderer, ordinal: generation.ordinal },
      result: 'Rendered interactive visual.',
      ok: true,
      extra: { presentation: 'interactive_visual', renderer: generation.renderer },
    });
    streamState.visualCompletedCount = Math.max(Number(streamState.visualCompletedCount || 0), generation.ordinal + 1);
  };

  if (inspection.pending) {
    if (active && (active.ordinal !== inspection.pending.ordinal || active.renderer !== inspection.pending.renderer)) {
      if (completeCount > active.ordinal) finish(active);
      streamState.visualGeneration = null;
    }
    if (!streamState.visualGeneration) {
      const generation = {
        callId: `stream_visual_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        renderer: inspection.pending.renderer,
        ordinal: inspection.pending.ordinal,
      };
      applyActivity('call', {
        action: 'present_visual',
        callId: generation.callId,
        args: { renderer: generation.renderer, ordinal: generation.ordinal },
        extra: { presentation: 'interactive_visual', renderer: generation.renderer },
      });
      streamState.visualGeneration = generation;
    }
    return;
  }

  if (active && completeCount > active.ordinal) {
    finish(active);
    streamState.visualGeneration = null;
  }

  if (finalize) {
    let completedCount = Math.min(completeCount, Math.max(0, Number(streamState.visualCompletedCount || 0)));
    while (completedCount < completeCount) {
      const renderer = inspection.completed[completedCount] || 'interactive';
      const generation = {
        callId: `stream_visual_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        renderer,
        ordinal: completedCount,
      };
      applyActivity('call', {
        action: 'present_visual',
        callId: generation.callId,
        args: { renderer, ordinal: completedCount },
        extra: { presentation: 'interactive_visual', renderer },
      });
      finish(generation);
      completedCount += 1;
    }
    streamState.visualCompletedCount = completedCount;
  }
}

function desktopCommandActivityCollections(sessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid) return [];
  const collections = [];
  const add = (entries) => {
    if (Array.isArray(entries) && !collections.includes(entries)) collections.push(entries);
  };
  add(getSessionStreamState(sid)?.liveTraceEntries);
  const session = getChatSessionById(sid);
  for (const message of Array.isArray(session?.history) ? session.history : []) {
    add(message?.liveTraceEntries);
    add(message?.metadata?.liveTraceEntries);
  }
  return collections;
}

function handleDesktopInlineCommandProcessEvent(eventType, message = {}, attempt = 0) {
  const run = message.run && typeof message.run === 'object' ? message.run : {};
  const sessionId = String(run.sessionId || message.sessionId || '').trim();
  const runId = String(run.runId || message.runId || '').trim();
  if (!sessionId || !runId) return;
  if (eventType === 'process_run_exited') setToolActivityDisclosureState(`terminal:${runId}`, false);
  let applied = false;
  for (const entries of desktopCommandActivityCollections(sessionId)) {
    if (applyCommandProcessEvent(entries, eventType, message)) applied = true;
  }
  if (!applied && attempt < 12) {
    setTimeout(() => handleDesktopInlineCommandProcessEvent(eventType, message, attempt + 1), 40 + attempt * 20);
    return;
  }
  if (eventType === 'process_run_output') {
    appendCommandTerminalChunkToDom(runId, message.chunk, message.sequence || run.outputSeq);
    return;
  }
  if (applied && window.activeChatSessionId === sessionId) scheduleDesktopCommandActivityRender(sessionId);
}

// Every command sends started/update/exited events, and each one used to call
// renderChatMessages() directly: ~300ms on a long chat, several times per tool
// call, which froze the whole app while Prometheus worked. Coalesce to one
// update per frame and prefer the in-place streaming patch.
let desktopCommandActivityRenderFrame = 0;
let desktopCommandActivityRenderSession = '';
function scheduleDesktopCommandActivityRender(sessionId) {
  desktopCommandActivityRenderSession = String(sessionId || '');
  if (desktopCommandActivityRenderFrame) return;
  desktopCommandActivityRenderFrame = requestAnimationFrame(() => {
    desktopCommandActivityRenderFrame = 0;
    const sid = desktopCommandActivityRenderSession;
    if (!sid || window.activeChatSessionId !== sid) return;
    if (isSessionThinking(sid) && patchStreamingChatBubble(sid)) return;
    renderChatMessages();
  });
}

['process_run_started', 'process_run_update', 'process_run_exited'].forEach((eventType) => {
  wsEventBus.on(eventType, (message = {}) => handleDesktopInlineCommandProcessEvent(eventType, message));
});
wsEventBus.on('process_run_output', (message = {}) => handleDesktopInlineCommandProcessEvent('process_run_output', message));

document.addEventListener('toggle', async (event) => {
  const terminal = event.target?.closest?.('.tool-command-terminal.is-complete');
  if (!terminal?.open || terminal.dataset.logLoaded === '1' || terminal.dataset.logLoading === '1') return;
  const runId = String(terminal.dataset.commandRunId || '').trim();
  if (!runId) return;
  terminal.dataset.logLoading = '1';
  try {
    const log = await api(`/api/processes/${encodeURIComponent(runId)}/log`);
    const output = terminal.querySelector('[data-command-terminal-output]');
    if (output) output.textContent = String(log?.combined || '(no output)');
    terminal.dataset.logLoaded = '1';
  } catch {
    const output = terminal.querySelector('[data-command-terminal-output]');
    if (output && /Open to load output/.test(output.textContent || '')) output.textContent = 'Could not load terminal output.';
  } finally {
    delete terminal.dataset.logLoading;
  }
}, true);
