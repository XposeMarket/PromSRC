// Live tool trace, thoughts, progress and streaming text.
import { escapeHtml } from '../../mobile-shell.js';
import { loadMobileProcessRunLog, buildMobileVisionPreviewUrl } from '../../mobile-api.js';
import { wsEventBus } from '../../../ws.js';
import {
  appendCommandTerminalChunkToDom, applyCommandProcessEvent, applyToolActivityEvent, setToolActivityDisclosureState,
} from '../../../features/chat/optional/tool-activity-runtime.js';
import { appendFinalResponseDelta, beginFinalResponse, reconcileFinalResponse } from '../../../chat-final-response.js';
import { chatProgressVisibility } from '../../../features/chat/trace-visibility.js';
import { __pmChat, _nowTime } from '../state.js';
import {
  _isMobileHiddenRuntimeProcessEntry, _mobileCompactionStatusFromText, _mobileToolLabel, _normalizeMobileRecoveredTraceEntry,
} from './process-entries.js';
import { _openMobileMediaTarget } from '../messages/media.js';
import { _normalizeCollapsedAgentMarkdown, _pushMobileStreamProcessEntry } from '../renderer-bridge.js';

/** Match desktop ChatPage thinking policy: buffer raw thinking_delta, only live-show reasoning_summary + full thoughts. */
export function _flushMobilePendingThinkingBurst(message) {
  if (!message) return '';
  const text = String(message._pendingThinkingBurst || '').trim();
  message._pendingThinkingBurst = '';
  if (!text) return '';
  // Raw provider thinking remains private. It may be retained transiently for
  // turn bookkeeping, but only explicit reasoning summaries enter the UI.
  return text;
}

function _isMobileReasoningCompanionEvent(evt) {
  if (!evt || String(evt.type || '') !== 'model_stream_event') return false;
  const modelType = String(evt.event?.type || '').trim();
  return /^reasoning_/i.test(modelType);
}

export function _maybeFlushMobileThinkingBeforeEvent(message, evt) {
  if (!message || !evt) return;
  const type = String(evt.type || '');
  if (type === 'thinking_delta' || _isMobileReasoningCompanionEvent(evt)) return;
  _flushMobilePendingThinkingBurst(message);
}

export function _isMobileProgressNarration(value) {
  const text = _normalizeMobileTraceProseText(value).replace(/\s+/g, ' ').trim();
  return /^(?:Clarifying|Explaining|Confirming|Summarizing|Planning|Deciding|Inspecting|Preparing|Starting|Activating|Executing|Focusing|Prioritizing|Assessing|Attempting|Identifying|Verifying|Loading|Running|Capturing|Opening|Closing|Reading|Writing|Checking|Reviewing|Collecting|Invoking|Calling|Using|Searching|Coordinating|Waiting|Listing|Retrieving|Inferring|Implementing|Investigating|Exploring|Queuing|Dispatching)\b/i.test(text);
}

export function _isMobileTransientReasoningTraceEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const type = String(entry.type || entry.kind || '').trim().toLowerCase();
  const extra = entry.extra && typeof entry.extra === 'object' ? entry.extra : {};
  const event = String(entry.event || extra.event || extra.eventType || '').trim().toLowerCase();
  const source = String(entry.source || extra.source || '').trim().toLowerCase();
  const visibility = String(entry.visibility || extra.visibility || '').trim().toLowerCase();
  const reasoningKind = String(entry.reasoningKind || extra.reasoningKind || extra.presentationKind || '').trim().toLowerCase();
  // Full thoughts are durable journal entries even if a provider echoes a
  // summary field alongside them. Summary cleanup must never remove one.
  if (visibility === 'private' || visibility === 'internal') return true;
  if (reasoningKind === 'full_thought') return false;
  // Explicit public summaries are timeline content, not private thinking.
  // Keep them through cache/recovery so reasoning boundaries survive reload.
  if (source === 'agent_progress' || source === 'reasoning_summary'
    || type === 'reasoning_summary' || event === 'reasoning_summary'
    || (reasoningKind === 'summary' && ['user', 'summary'].includes(visibility))) return false;
  return source === 'agent_progress'
    || source === 'reasoning_summary'
    || type === 'reasoning_summary'
    || ['reasoning_summary', 'reasoning_summary_delta', 'reasoning_delta'].includes(type)
    || ['reasoning_summary', 'reasoning_summary_delta', 'reasoning_delta'].includes(event)
    || reasoningKind === 'summary'
    || (visibility === 'summary' && ['think', 'thinking', 'agent_thought'].includes(type));
}

export function _mobileDurableReasoningEntries(entries) {
  return (Array.isArray(entries) ? entries : []).filter((entry) => !_isMobileTransientReasoningTraceEntry(entry));
}

export function _setMobileLiveProgressNarration(message, text, { replace = false, visibility = 'summary', source = 'agent_progress', delta = false } = {}) {
  if (!message) return false;
  const incoming = String(text || '');
  if (!incoming) return false;
  if (!Array.isArray(message.liveTraceEntries)) message.liveTraceEntries = [];
  // Only the current tail can still be mutable. Reusing an older progress
  // row after a thought/tool boundary makes the next summary rewrite history.
  const activeProgressEntry = message.liveTraceEntries.at(-1);
  const existing = activeProgressEntry
    && String(activeProgressEntry?.extra?.source || activeProgressEntry?.source || '').toLowerCase() === source
    ? activeProgressEntry
    : null;
  if (source === 'reasoning_summary' && existing) {
    existing.text = delta && !replace ? String(existing.text || '') + incoming : incoming;
    existing.extra = { ...(existing.extra || {}), visibility: 'summary', source, reasoningKind: 'summary' };
    return true;
  }
  if (!existing) {
    message.liveTraceEntries.push({
      id: `mtrace_progress_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      type: 'think',
      text: incoming,
      ts: Date.now(),
      time: _nowTime(),
      extra: { visibility, source, reasoningKind: 'summary' },
    });
    return true;
  }
  const previous = String(existing.text || '');
  const next = incoming;
  if (!next) return false;
  const isSnapshot = next.length > previous.length && next.startsWith(previous);
  const canAppend = !replace
    && !isSnapshot
    && previous
    && !/[.!?:]\s*$/.test(previous)
    && (/^\s/.test(incoming) || /^[a-z0-9,'"‘’“”\-—.;:!?)}\]]/.test(next));
  const merged = canAppend
    ? _appendMobileStreamingText(previous, incoming)
    : next;
  const latest = merged;
  if (!latest) return false;
  const visibilityChanged = String(existing?.extra?.visibility || '') !== visibility;
  if (latest === String(existing.text || '').trim()) {
    if (visibilityChanged) existing.extra = { ...(existing.extra || {}), visibility, source };
    return visibilityChanged;
  }
  existing.text = latest;
  existing.time = _nowTime();
  existing.extra = { ...(existing.extra || {}), visibility, source };
  return true;
}

export function _handleMobileThinkingDelta(message, evt) {
  if (!message) return false;
  const chunk = String(evt?.thinking || evt?.text || '');
  if (!chunk) return false;
  const isSummary = chatProgressVisibility(evt) === 'summary';
  if (!isSummary) message._pendingThinkingBurst = `${message._pendingThinkingBurst || ''}${chunk}`;
  // Only explicit reasoning summaries stream live. Raw chain-of-thought stays
  // out of both the live trace and the durable process journal.
  if (isSummary) {
    // `reasoning_summary` is already an explicit user-safe progress channel.
    // Keep it in the single replaceable tool-stream status slot even when the
    // prose does not start with one of the action verbs in
    // `_isMobileProgressNarration`.
    _setMobileLiveProgressNarration(message, chunk, { source: 'reasoning_summary', delta: true });
  }
  return true;
}

export function _handleMobileReasoningSummaryDelta(message, evt) {
  if (!message) return false;
  const chunk = String(evt?.text || evt?.summary || '');
  if (!chunk) return false;
  // This event type is the authoritative, user-visible reasoning summary.
  // Complete summary packets replace the active label; delta packets append.
  // The shared renderer also retains their safe prose in each tool phase.
  _setMobileLiveProgressNarration(message, chunk, { source: 'reasoning_summary', delta: String(evt?.type || '') !== 'reasoning_summary', replace: String(evt?.type || '') === 'reasoning_summary' });
  return true;
}

export function _handleMobileCleanThought(message, evt) {
  if (!message) return false;
  const visibility = chatProgressVisibility(evt);
  if (visibility === 'private') return false;
  const text = String(evt?.thinking || evt?.text || '');
  if (!text.trim()) return false;
  const reasoningKind = String(evt?.reasoningKind || evt?.extra?.reasoningKind || evt?.extra?.presentationKind || '').trim().toLowerCase();
  const source = String(evt?.source || evt?.extra?.source || '').trim().toLowerCase();
  const isSummary = reasoningKind !== 'full_thought'
    && (visibility === 'summary' || reasoningKind === 'summary' || source === 'reasoning_summary');
  if (isSummary) {
    // Some gateways replay a safe summary through the legacy thought event.
    // Treat it exactly like the explicit summary channel: update one mutable
    // slot and never copy it into `_thinking`, live thoughts, or process rows.
    return _setMobileLiveProgressNarration(message, text, { replace: true, visibility: 'summary', source: 'reasoning_summary' });
  }
  const streamId = String(evt?.streamId || '').trim();
  const seq = Number(evt?.seq);
  const eventKey = String(evt?.eventKey || '').trim()
    || (streamId && Number.isFinite(seq) && seq >= 0 ? `${streamId}:${Math.floor(seq)}` : '');
  const thoughtExtra = {
    source: String(evt?.source || evt?.extra?.source || '').trim() || 'agent_thought',
    visibility,
    event: String(evt?.type || '').trim() || 'agent_thought',
    reasoningKind: String(evt?.reasoningKind || evt?.extra?.reasoningKind || evt?.extra?.presentationKind || '').trim().toLowerCase() || 'full_thought',
    ...(streamId ? { streamId } : {}),
    ...(eventKey ? { eventKey } : {}),
    ...(Number.isFinite(seq) && seq >= 0 ? { seq: Math.floor(seq) } : {}),
  };
  // Summary packets own the replaceable one-line progress slot. A curated
  // paragraph thought is a separate journal entry and must never replace that
  // slot; otherwise the renderer cannot keep the two presentation surfaces
  // distinct after a tool call or reconnect.
  message._thinking = message._thinking ? `${message._thinking}\n\n${text}` : text;
  const alreadyJournaled = eventKey && Array.isArray(message.liveTraceEntries)
    && message.liveTraceEntries.some((entry) => (
      String(entry?.eventKey || entry?.extra?.eventKey || '').trim() === eventKey
    ));
  if (!alreadyJournaled) {
    _appendMobileLiveTrace(message, 'think', text, { extra: thoughtExtra });
  }
  _pushMobileStreamProcessEntry(message, 'think', text, {
    ...evt,
    source: thoughtExtra.source,
    visibility,
  }, false);
  return true;
}

export function _handleMobileThinkingCallback(message, text, meta = null) {
  if (!message) return false;
  const chunk = String(text || '');
  if (!chunk) return false;
  const source = String(
    (meta && typeof meta === 'object' ? meta.source : meta) || ''
  ).toLowerCase();
  return _handleMobileThinkingDelta(message, { thinking: chunk, source });
}

export function _closeMobileTraceThoughts(message) {
  const entries = Array.isArray(message?.liveTraceEntries) ? message.liveTraceEntries : [];
  if (!entries.length) return;
  const endedAt = Date.now();
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!_isMobileTraceThoughtType(entry?.type)) break;
    if (!Number.isFinite(Number(entry.endTs)) || Number(entry.endTs) <= 0) entry.endTs = endedAt;
  }
}

export function _appendMobileLiveTrace(message, type, text, { append = false, extra = null } = {}) {
  if (!message) return;
  const content = String(text || '');
  if (!content) return;
  if (_isMobileStartupStatusText(content)) return;
  if (_isMobileBareThinkingTraceText(content)) return;
  if (!Array.isArray(message.liveTraceEntries)) message.liveTraceEntries = [];
  const normalizedType = String(type || 'info').toLowerCase();
  const traceExtra = extra && typeof extra === 'object' ? extra : {};
  const preparation = traceExtra.preparationId && message.liveTraceEntries.find(row => row.extra?.preparationId === traceExtra.preparationId);
  if (preparation) { Object.assign(preparation, { text: content, extra }); return; }
  const traceAction = String(traceExtra.action || traceExtra.toolName || traceExtra.extra?.action || traceExtra.extra?.toolName || '').trim().toLowerCase();
  const compactionStatus = traceAction === 'context_compaction'
    ? String(traceExtra.status || traceExtra.extra?.status || '').trim().toLowerCase() || _mobileCompactionStatusFromText(content) || 'compacted'
    : (normalizedType === 'info' ? _mobileCompactionStatusFromText(content) : '');
  if (compactionStatus) {
    _appendMobileCompactionTrace(message, compactionStatus, traceExtra.summary || traceExtra.extra?.summary || '', traceExtra);
    return;
  }
  const isThoughtLike = _isMobileTraceThoughtType(normalizedType);
  const thoughtKind = isThoughtLike ? _mobileTraceThoughtKind({ type: normalizedType, extra }) : '';
  if (!isThoughtLike) {
    _closeMobileTraceThoughts(message);
    _flushMobileTraceThoughtProbe(message, { force: true });
  }
  if (isThoughtLike && _mobileTraceShouldProbeThought(message, normalizedType, append, extra)) {
    const probe = message._pmTraceThoughtProbe;
    const nextProbeText = _appendMobileStreamingText(
      probe && probe.type === normalizedType ? String(probe.text || '') : '',
      content,
    );
    message._pmTraceThoughtProbe = {
      type: normalizedType,
      text: nextProbeText,
      time: probe?.time || _nowTime(),
      extra: extra && typeof extra === 'object' ? { ...(probe?.extra || {}), ...extra } : probe?.extra || null,
    };
    if (_mobileLiveTraceCompactionEnabled(message) && _mobileTraceThoughtCoveredByEarlier(message, nextProbeText, null, { type: normalizedType, extra: message._pmTraceThoughtProbe.extra })) {
      delete message._pmTraceThoughtProbe;
      return;
    }
    _flushMobileTraceThoughtProbe(message);
    return;
  }
  const last = message.liveTraceEntries[message.liveTraceEntries.length - 1];
  const existingThoughtText = isThoughtLike ? message.liveTraceEntries.some((entry) => {
    const entryType = String(entry?.type || '').toLowerCase();
    if (!_isMobileTraceThoughtType(entryType)) return false;
    if (_mobileTraceThoughtKind(entry) !== thoughtKind) return false;
    return _mobileTraceThoughtTextsSimilar(entry?.text || '', content);
  }) : false;
  if (existingThoughtText) return;
  if (append && last && last.type === normalizedType
    && (!isThoughtLike || _mobileTraceThoughtKind(last) === thoughtKind)) {
    last.text = _appendMobileStreamingText(last.text || '', content);
    if (isThoughtLike) {
      if (extra && typeof extra === 'object') last.extra = { ...(last.extra || {}), ...extra };
      last.text = _dedupeMobileTraceProseText(last.text);
      if (_mobileLiveTraceCompactionEnabled(message)) {
        if (_mobileTraceThoughtCoveredByEarlier(message, last.text, last, last)) {
          message.liveTraceEntries.pop();
        }
        _compactMobileTraceThoughtEntries(message);
      }
    }
  } else {
    const trimmed = content.trim();
    if (!trimmed) return;
    if (last && last.type === normalizedType && String(last.text || '').trim() === trimmed) return;
    if (isThoughtLike && _mobileLiveTraceCompactionEnabled(message) && _mobileTraceThoughtCoveredByEarlier(message, trimmed, null, { type: normalizedType, extra })) return;
    if (isThoughtLike) {
      _pushMobileTraceThoughtEntry(message, normalizedType, trimmed, '', extra);
      if (_mobileLiveTraceCompactionEnabled(message)) _compactMobileTraceThoughtEntries(message);
    }
    else {
      message.liveTraceEntries.push({
        id: `mtrace_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        type: normalizedType,
        text: trimmed,
        ts: Date.now(),
        time: _nowTime(),
        ...(extra && typeof extra === 'object' ? { extra } : {}),
      });
    }
  }
}

export function _applyMobileToolActivity(message, phase, payload = {}) {
  if (!message) return null;
  if (!Array.isArray(message.liveTraceEntries)) message.liveTraceEntries = [];
  _closeMobileTraceThoughts(message);
  // A result whose call was missed (replay gap) still names its tool when the
  // turn's cached/checkpoint process entries know the call id.
  return applyToolActivityEvent(message.liveTraceEntries, phase, payload, message.processEntries);
}

function _mobileCommandActivityCollections(sessionId) {
  const sid = String(sessionId || '').trim();
  const collections = [];
  const add = (entries) => {
    if (Array.isArray(entries) && !collections.includes(entries)) collections.push(entries);
  };
  for (const message of Array.isArray(__pmChat.threads?.[sid]) ? __pmChat.threads[sid] : []) {
    add(message?.liveTraceEntries);
    add(message?.metadata?.liveTraceEntries);
    add(message?.body?.liveTraceEntries);
  }
  return collections;
}

function _handleMobileInlineCommandProcessEvent(eventType, message = {}, attempt = 0) {
  const run = message.run && typeof message.run === 'object' ? message.run : {};
  const sessionId = String(run.sessionId || message.sessionId || '').trim();
  const runId = String(run.runId || message.runId || '').trim();
  if (!sessionId || !runId) return;
  if (eventType === 'process_run_exited') setToolActivityDisclosureState(`terminal:${runId}`, false);
  let applied = false;
  for (const entries of _mobileCommandActivityCollections(sessionId)) {
    if (applyCommandProcessEvent(entries, eventType, message)) applied = true;
  }
  if (eventType === 'process_run_output') {
    // Always cache/paint output immediately. It used to wait behind the retry
    // loop below until the command row existed, and was only painted into a
    // terminal <pre> that was already on screen, so live output stalled until
    // some unrelated stream event re-rendered the row.
    appendCommandTerminalChunkToDom(runId, message.chunk, message.sequence || run.outputSeq);
    const onScreen = typeof document !== 'undefined'
      && [...document.querySelectorAll('[data-command-terminal-output]')]
        .some((node) => node.getAttribute('data-command-terminal-output') === runId);
    // The chunk is cached above; the next row render reads it from that cache.
    // renderThreadSoon is coalesced by the adaptive scheduler, so a burst of
    // chunks costs one patch per frame budget, not one per chunk.
    if (!onScreen && String(__pmChat.activeSessionId || '') === sessionId) window.__pmRenderActiveChatThread?.();
    return;
  }
  if (!applied && attempt < 12) {
    setTimeout(() => _handleMobileInlineCommandProcessEvent(eventType, message, attempt + 1), 40 + attempt * 20);
    return;
  }
  if (applied && String(__pmChat.activeSessionId || '') === sessionId) window.__pmRenderActiveChatThread?.();
}

['process_run_started', 'process_run_update', 'process_run_exited'].forEach((eventType) => {
  wsEventBus.on(eventType, (message = {}) => _handleMobileInlineCommandProcessEvent(eventType, message));
});
wsEventBus.on('process_run_output', (message = {}) => _handleMobileInlineCommandProcessEvent('process_run_output', message));

document.addEventListener('toggle', async (event) => {
  // Mobile command rows are the disclosure for their terminal: the inner
  // terminal is always open and the row decides visibility. Load the log
  // when the row opens, never while it is still collapsed.
  const target = event.target;
  const terminal = target?.classList?.contains?.('tool-activity-terminal-row')
    ? (target.open ? target.querySelector('.tool-command-terminal.is-complete') : null)
    : target?.closest?.('.tool-command-terminal.is-complete');
  const row = terminal?.closest?.('.tool-activity-terminal-row');
  if (row && !row.open) return;
  if (!terminal?.open || terminal.dataset.logLoaded === '1' || terminal.dataset.logLoading === '1') return;
  const runId = String(terminal.dataset.commandRunId || '').trim();
  if (!runId) return;
  terminal.dataset.logLoading = '1';
  try {
    const log = await loadMobileProcessRunLog(runId);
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

// Trace screenshot thumbnails open in the shared mobile media viewer.
document.addEventListener('click', (event) => {
  const button = event.target?.closest?.('[data-pm-live-vision-preview]');
  if (!button) return;
  const img = button.querySelector('img');
  const src = String(img?.currentSrc || img?.src || '').trim();
  if (!src) return;
  event.preventDefault();
  event.stopPropagation();
  _openMobileMediaTarget({ kind: 'image', src, download: src, name: String(img?.alt || button.title || 'Screenshot').trim() });
}, true);

export function _appendMobileCompactionTrace(message, status = 'compacting', summary = '', extra = null) {
  if (!message) return;
  if (!Array.isArray(message.liveTraceEntries)) message.liveTraceEntries = [];
  _flushMobileTraceThoughtProbe(message, { force: true });
  const normalizedStatus = String(status || 'compacting').toLowerCase();
  const label = normalizedStatus === 'compacting'
    ? 'Compacting context'
    : normalizedStatus === 'failed'
      ? 'Context compaction failed'
      : normalizedStatus === 'skipped'
        ? 'Context compaction skipped'
        : 'Context compacted';
  const cleanSummary = String(summary || extra?.summary || '').trim();
  let index = message.liveTraceEntries.length - 1;
  while (index >= 0 && message.liveTraceEntries[index]?.type === 'info'
    && /^Processing(?:\.{3}|…)?$/i.test(String(message.liveTraceEntries[index].text || '').trim())) index--;
  const last = message.liveTraceEntries[index];
  const payload = {
    ...(extra && typeof extra === 'object' ? extra : {}),
    action: 'context_compaction',
  };
  if (last && String(last.type || '').toLowerCase() === 'compaction') {
    if (normalizedStatus !== 'compacting' || last.status === 'compacting') {
      last.text = label;
      last.status = normalizedStatus;
    }
    if (cleanSummary) last.summary = cleanSummary;
    last.extra = { ...(last.extra || {}), ...payload };
    return;
  }
  message.liveTraceEntries.push({
    id: `mtrace_compact_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    type: 'compaction',
    text: label,
    status: normalizedStatus,
    summary: cleanSummary,
    extra: payload,
    time: _nowTime(),
  });
}

function _isRenderableMobileTraceImageSource(value) {
  return !!buildMobileVisionPreviewUrl(value);
}

export function _appendMobileVisionTrace(message, evt) {
  if (!message || !evt) return;
  const preview = evt.preview && typeof evt.preview === 'object' ? evt.preview : {};
  const rawDataUrl = String(preview.dataUrl || evt.dataUrl || '').trim();
  const dataUrl = buildMobileVisionPreviewUrl(rawDataUrl);
  if (!_isRenderableMobileTraceImageSource(dataUrl)) return;
  const normalizedPreview = preview.dataUrl === dataUrl
    ? preview
    : { ...preview, dataUrl };
  if (!Array.isArray(message.liveTraceEntries)) message.liveTraceEntries = [];
  const sourceValue = String(evt.source || '').toLowerCase();
  if (sourceValue === 'generated_image') message._pmBackgroundImageGeneration = true;
  const source = sourceValue === 'browser' ? 'Browser' : sourceValue === 'media_analysis' ? 'Media analysis' : sourceValue === 'generated_image' ? 'Generated image' : 'Desktop';
  const tool = String(evt.tool || evt.action || evt.name || '').trim();
  const text = String(evt.label || `Vision injected: ${tool ? _mobileToolLabel({ ...evt, action: tool }) : `${source} observation`}`).trim();
  if (sourceValue === 'generated_image') {
    const incomingPreviewId = String(normalizedPreview.previewId || '').trim();
    const incomingGenerationId = String(normalizedPreview.generationId || '').trim();
    const incomingWorkspacePath = String(normalizedPreview.workspacePath || '').trim();
    const incomingCacheKey = String(normalizedPreview.cacheKey || '').trim();
    const priorIndex = message.liveTraceEntries.findIndex((entry) =>
      entry?.type === 'vision'
      && String(entry?.preview?.artifactKind || '') === 'generated_image_partial'
      && (
        (!!incomingPreviewId && String(entry?.preview?.previewId || '') === incomingPreviewId)
        || (!!incomingGenerationId && String(entry?.preview?.generationId || '') === incomingGenerationId)
        || (!incomingPreviewId && !incomingGenerationId && !!incomingWorkspacePath && String(entry?.preview?.workspacePath || '') === incomingWorkspacePath)
        || (!incomingPreviewId && !incomingGenerationId && !!incomingCacheKey && String(entry?.preview?.cacheKey || '') === incomingCacheKey)
      )
    );
    if (priorIndex >= 0) message.liveTraceEntries.splice(priorIndex, 1);
  }
  // A background poll, session snapshot, and SSE replay can deliver the same
  // preview after intervening tool events. The prior last-entry-only check
  // allowed the image to be appended again on every refresh.
  if (normalizedPreview.artifactKind !== 'generated_image_partial' && message.liveTraceEntries.some((entry) => entry?.type === 'vision'
    && _mobileVisionPreviewKey(entry?.preview?.dataUrl, entry?.preview) === _mobileVisionPreviewKey(dataUrl, normalizedPreview))) return;
  message.liveTraceEntries.push({
    id: `mtrace_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    type: 'vision',
    text,
    time: _nowTime(),
    preview: normalizedPreview,
    previewTitle: String(evt.previewTitle || normalizedPreview.title || `${source} preview`),
    previewKey: _mobileVisionPreviewKey(dataUrl, normalizedPreview),
  });
}

function _appendMobileStreamingText(existing, chunk) {
  return appendFinalResponseDelta(existing, chunk);
}

export function _clearMobileVisualStreamTimer(message) {
  if (!message || !message._pmVisualStreamTimer) return;
  try { clearTimeout(message._pmVisualStreamTimer); } catch {}
  message._pmVisualStreamTimer = 0;
}

function _flushMobileVisualStreamText(message, renderSoon = null) {
  if (!message) return;
  const full = String(message._pmVisualStreamFull || '');
  const pending = String(message._pmVisualStreamPending || '');
  if (!full && !pending) {
    _clearMobileVisualStreamTimer(message);
    return;
  }
  if (!message.body || typeof message.body !== 'object') message.body = { text: '' };
  const next = full || _appendMobileStreamingText(String(message.body.text || ''), pending);
  beginFinalResponse(message);
  message.body.text = next;
  message.content = next;
  message._pmVisualStreamPending = '';
  message._pmVisualStreamFull = '';
  _clearMobileVisualStreamTimer(message);
  if (typeof renderSoon === 'function') renderSoon();
}

function _scheduleMobileVisualStreamFlush(message, renderSoon) {
  if (!message || message._pmVisualStreamTimer) return;
  // Coalesce provider-sized token bursts into calm visual frames. Re-rendering
  // the entire Markdown tree for every token makes iOS text visibly jump.
  message._pmVisualStreamTimer = setTimeout(() => {
    message._pmVisualStreamTimer = 0;
    _flushMobileVisualStreamText(message, renderSoon);
  }, 42);
}

export function _appendMobileVisualStreamToken(message, chunk, renderSoon) {
  if (!message) return;
  const text = String(chunk || '');
  if (!text) return;
  if (!message.body || typeof message.body !== 'object') message.body = { text: '' };
  beginFinalResponse(message);
  const previousFull = String(message._pmVisualStreamFull || message.body.text || '');
  const nextFull = _appendMobileStreamingText(previousFull, text);
  const appended = nextFull.length >= previousFull.length ? nextFull.slice(previousFull.length) : '';
  if (!appended) return;
  message._pmVisualStreamPending = _appendMobileStreamingText(String(message._pmVisualStreamPending || ''), appended);
  message._pmVisualStreamFull = nextFull;
  _scheduleMobileVisualStreamFlush(message, renderSoon);
}

export function _finishMobileVisualStreamText(message, finalText = '', renderSoon = null) {
  if (!message) return;
  _clearMobileVisualStreamTimer(message);
  if (!message.body || typeof message.body !== 'object') message.body = { text: '' };
  const explicit = String(finalText || '');
  if (explicit) {
    const canonical = reconcileFinalResponse(String(message.body.text || message.content || ''), explicit);
    message.body.text = canonical;
    message.content = canonical;
  } else {
    _flushMobileVisualStreamText(message, renderSoon);
    message.content = String(message.body.text || message.content || '');
  }
  message._pmVisualStreamPending = '';
  message._pmVisualStreamFull = '';
}

export function _mobileVisionPreviewKey(dataUrl, preview = {}) {
  const raw = String(dataUrl || preview?.dataUrl || '').trim();
  if (!raw) return '';
  let hash = 0;
  const seed = `${raw.length}|${raw.slice(0, 96)}|${raw.slice(-96)}|${preview?.width || ''}x${preview?.height || ''}`;
  for (let i = 0; i < seed.length; i += 1) {
    hash = ((hash << 5) - hash + seed.charCodeAt(i)) | 0;
  }
  return `vision_${Math.abs(hash).toString(36)}_${raw.length.toString(36)}`;
}

function _isMobileStartupStatusText(value) {
  return /^(request received\. starting chat turn|preparing chat context|preparing prometheus runtime|building model context)/i
    .test(String(value || '').trim());
}

export function _isMobileVisionInjectionStatusText(value) {
  return /^vision screenshot injected \((?:desktop|browser)\) after\b/i
    .test(String(value || '').replace(/\s+/g, ' ').trim());
}

export function _isMobileBareThinkingTraceText(value) {
  return /^thinking(?:\.\.\.)?$/i.test(String(value || '').replace(/\s+/g, ' ').trim());
}

function _mobileTraceTextLooksLikeFinalAnswer(text, finalText) {
  const trace = String(text || '').replace(/\s+/g, ' ').trim();
  const final = String(finalText || '').replace(/\s+/g, ' ').trim();
  if (!trace || !final) return false;
  if (trace === final) return true;
  const traceLower = trace.toLowerCase();
  const finalLower = final.toLowerCase();
  if (trace.length >= 32 && finalLower.startsWith(traceLower)) return true;
  if (final.length >= 32 && traceLower.startsWith(finalLower)) return true;
  return false;
}

export function _mergeMobileLiveTraceIntoProcess(message) {
  if (!message) return;
  _flushMobileTraceThoughtProbe(message, { force: true });
  message.processEntries = _mobileDurableReasoningEntries(message.processEntries);
  const traces = Array.isArray(message.liveTraceEntries) ? message.liveTraceEntries : [];
  if (!traces.length) return;
  if (!Array.isArray(message.processEntries)) message.processEntries = [];
  const existing = new Set(message.processEntries.map((entry) =>
    `${String(entry?.type || '').toLowerCase()}|${_mobileTraceThoughtKind(entry)}|${String(entry?.text || entry?.content || '').replace(/\s+/g, ' ').trim()}`
  ));
  for (const trace of traces) {
    if (_isMobileTransientReasoningTraceEntry(trace)) continue;
    const type = String(trace?.type || 'info').toLowerCase();
    const rawText = String(trace?.text || '').trim();
    const text = (type === 'preamble' || type === 'think' || type === 'assistant')
      ? _dedupeMobileTraceProseText(rawText)
      : rawText;
    if (!text || (type !== 'preamble' && type !== 'think' && !_isMobileTraceReasoningSummaryType(type))) continue;
    const key = `${type}|${_mobileTraceThoughtKind({ ...trace, type })}|${text.replace(/\s+/g, ' ').trim()}`;
    if (existing.has(key)) continue;
    existing.add(key);
    message.processEntries.unshift({
      id: `trace_proc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      type,
      text,
      time: String(trace?.time || _nowTime()),
      ...(trace?.extra && typeof trace.extra === 'object' ? { extra: { ...trace.extra } } : {}),
    });
  }
}

function _mobileProcessEntriesWithLiveTrace(message, entries) {
  const out = _mobileDurableReasoningEntries(entries).map((entry) => ({ ...entry }));
  const traces = Array.isArray(message?.liveTraceEntries) ? message.liveTraceEntries : [];
  if (!traces.length) return out;
  const existing = new Set(out.map((entry) =>
    `${String(entry?.type || '').toLowerCase()}|${_mobileTraceThoughtKind(entry)}|${String(entry?.text || entry?.content || '').replace(/\s+/g, ' ').trim()}`
  ));
  const liveEntries = [];
  for (const trace of traces) {
    if (_isMobileTransientReasoningTraceEntry(trace)) continue;
    const type = String(trace?.type || 'info').toLowerCase();
    const rawText = String(trace?.text || '').trim();
    const text = (type === 'preamble' || type === 'think' || type === 'assistant')
      ? _dedupeMobileTraceProseText(rawText)
      : rawText;
    if (!text || (type !== 'preamble' && type !== 'think' && !_isMobileTraceReasoningSummaryType(type))) continue;
    const key = `${type}|${_mobileTraceThoughtKind({ ...trace, type })}|${text.replace(/\s+/g, ' ').trim()}`;
    if (existing.has(key)) continue;
    existing.add(key);
    liveEntries.push({
      id: `trace_proc_preview_${liveEntries.length}`,
      type,
      text,
      time: String(trace?.time || _nowTime()),
      ...(trace?.extra && typeof trace.extra === 'object' ? { extra: { ...trace.extra } } : {}),
    });
  }
  return liveEntries.length ? [...liveEntries, ...out] : out;
}

export function _mobileWorkflowTraceEntriesForMessage(message) {
  const out = [];
  const seen = new Set();
  const liveSources = Array.isArray(message?.liveTraceEntries) ? message.liveTraceEntries : [];
  // The durable process log is a recovery fallback, not a second narration
  // channel. When the stream already supplied thought text, replaying the
  // same planning updates from processEntries produces duplicate prose rows.
  const structuredCallIds = new Set(liveSources.map((entry) => String(
    entry?.activity?.callId
      || entry?.extra?.callId
      || entry?.extra?.toolCallId
      || entry?.extra?.tool_call_id
      || entry?.toolCallId
      || '',
  ).trim()).filter(Boolean));
  const finalText = String(message?.body?.text || message?.content || '').replace(/\s+/g, ' ').trim();
  const add = (entry, fallbackType = 'info', fromProcess = false) => {
    if (!entry || typeof entry !== 'object') return;
    entry = _normalizeMobileRecoveredTraceEntry(entry);
    if (_isMobileTransientReasoningTraceEntry(entry)) return;
    if (_isMobileHiddenRuntimeProcessEntry(entry)) return;
    let type = String(entry.type || entry.kind || fallbackType || 'info').toLowerCase();
    let text = String(entry.text || entry.content || entry.message || '').trim();
    const extra = entry.extra && typeof entry.extra === 'object' ? entry.extra : null;
    const action = String(extra?.action || extra?.toolName || entry.action || entry.toolName || '').trim();
    const callId = String(extra?.callId || extra?.toolCallId || extra?.tool_call_id || entry.callId || entry.toolCallId || '').trim();
    if (fromProcess && action && callId && structuredCallIds.has(callId)
      && (['tool', 'skill', 'info', 'progress'].includes(type)
        || (type === 'compaction' && out.some((candidate) => (
          String(candidate?.type || '').toLowerCase() === 'compaction'
          && String(candidate?.status || candidate?.extra?.status || '').toLowerCase() !== 'compacting'
        ))))) return;
    if (action === 'context_compaction') {
      const event = String(extra?.event || entry.event || '').toLowerCase();
      const status = String(extra?.extra?.status || extra?.status || '').toLowerCase()
        || (type === 'error' ? 'failed' : event === 'tool_call' || event === 'tool_progress' || (type === 'tool' && !event) ? 'compacting' : 'compacted');
      type = 'compaction';
      text = status === 'compacting'
        ? 'Compacting context'
        : status === 'failed'
          ? 'Context compaction failed'
          : status === 'skipped'
            ? 'Context compaction skipped'
            : 'Context compacted';
      entry = {
        ...entry,
        type,
        text,
        status,
        summary: String(extra?.extra?.summary || extra?.summary || entry.summary || '').trim(),
      };
    }
    if (type === 'preamble' || type === 'think' || type === 'assistant') {
      text = _dedupeMobileTraceProseText(text);
    }
    if (_isMobileTraceThoughtType(type) && !_isMobileUserVisibleReasoningTraceEntry({ ...entry, type, extra })) return;
    const preview = entry.preview && typeof entry.preview === 'object' ? entry.preview : null;
    const previewData = String(preview?.dataUrl || entry.dataUrl || '').trim();
    if (!text && !previewData) return;
    if (text && _isMobileStartupStatusText(text)) return;
    if (type === 'user' || type === 'final' || /^user\s*:/i.test(text)) return;
    const normalizedText = text.replace(/\s+/g, ' ').trim();
    if (_isMobileVisionInjectionStatusText(normalizedText)) return;
    if (_isMobileBareThinkingTraceText(normalizedText) && !previewData) return;
    if (_mobileTraceTextLooksLikeFinalAnswer(normalizedText, finalText) && !previewData) return;
    if (type === 'process' || type === 'info') {
      if (!previewData) return;
    }
    const thoughtKind = _mobileTraceThoughtKind({ ...entry, type, extra });
    const previewIdentity = type === 'vision' && previewData ? buildMobileVisionPreviewUrl(previewData) || previewData : previewData;
    const key = `${type}|${callId}|${thoughtKind}|${normalizedText}|${previewIdentity}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (type === 'compaction') {
      const previous = out[out.length - 1];
      const previousStatus = String(previous?.status || previous?.extra?.status || '').toLowerCase();
      if (previous?.type === 'compaction' && previousStatus === 'compacting') {
        out[out.length - 1] = {
          ...previous,
          ...entry,
          id: previous.id || entry.id,
          summary: entry.summary || previous.summary,
          extra: { ...(previous.extra || {}), ...(entry.extra || {}) },
        };
        return;
      }
    }
    out.push({
      ...entry,
      type,
      text,
      time: String(entry.time || entry.ts || entry.timestamp || _nowTime()),
    });
  };
  (Array.isArray(message?.liveTraceEntries) ? message.liveTraceEntries : []).forEach((entry) => add(entry, 'info'));
  (Array.isArray(message?.processEntries) ? message.processEntries : []).forEach((entry) => add(entry, 'process', true));
  const bodyEntries = Array.isArray(message?.body?.processEntries) ? message.body.processEntries : [];
  bodyEntries.forEach((entry) => add(entry, 'process', true));
  return out;
}

export function _mergeMobileWorkflowTraceFromProcessEntries(message) {
  if (!message) return false;
  if (!Array.isArray(message.liveTraceEntries)) message.liveTraceEntries = [];
  const derived = _mobileWorkflowTraceEntriesForMessage({
    ...message,
    liveTraceEntries: [],
  });
  if (!derived.length) return false;
  const traceDedupeKey = (entry) => {
    const type = String(entry?.type || '').toLowerCase();
    const text = _dedupeMobileTraceProseText(entry?.text || entry?.content || '').replace(/\s+/g, ' ').trim();
    const preview = _mobileVisionPreviewKey(entry?.preview?.dataUrl || entry?.dataUrl || '', entry?.preview || {});
    const thoughtType = type === 'preamble' || type === 'think' || type === 'assistant';
    const thoughtKind = thoughtType ? _mobileTraceThoughtKind(entry) : '';
    const callId = String(entry?.activity?.callId || entry?.extra?.callId || entry?.extra?.toolCallId || entry?.extra?.tool_call_id || '').trim();
    return `${thoughtType ? 'thought' : type}|${callId}|${thoughtKind}|${text}|${preview}`;
  };
  const isThoughtTraceEntry = (entry) => {
    const type = String(entry?.type || '').toLowerCase();
    return type === 'preamble' || type === 'think' || type === 'assistant';
  };
  // A cold recovery may have only process entries. Reconstruct every curated
  // visible thought in order; retaining only the latest one makes a recovered
  // turn look like a single flat tool stream and loses the reasoning between
  // tool calls. Explicit live thoughts remain authoritative when present.
  const existing = new Set(message.liveTraceEntries.map((entry) =>
    traceDedupeKey(entry)
  ));
  const structuredCallIds = new Set(message.liveTraceEntries
    .map((entry) => String(entry?.activity?.callId || '').trim())
    .filter(Boolean));
  const existingThoughts = message.liveTraceEntries
    .filter(isThoughtTraceEntry)
    .map((entry) => ({
      kind: _mobileTraceThoughtKind(entry),
      text: _dedupeMobileTraceProseText(entry?.text || entry?.content || ''),
    }))
    .filter((entry) => entry.text);
  let changed = false;
  for (let index = 0; index < derived.length; index += 1) {
    const entry = derived[index];
    // Persisted/live compaction already owns this event; process recovery
    // otherwise appends the call/result/status triple again at the tail.
    if (_normalizeMobileRecoveredTraceEntry(entry)?.type === 'compaction'
      && message.liveTraceEntries.some((item) => item.type === 'compaction')) continue;
    // Calls already owned by a live row need no duplicate operation. Results
    // must still reach the shared coalescer to complete an interrupted call.
    const derivedType = String(entry?.type || '').toLowerCase();
    const derivedCallId = String(entry?.extra?.toolCallId || entry?.extra?.tool_call_id || entry?.extra?.callId || entry?.toolCallId || '').trim();
    if (derivedCallId && structuredCallIds.has(derivedCallId)
      && ['tool', 'skill', 'progress'].includes(derivedType)) continue;
    const key = traceDedupeKey(entry);
    if (!key || existing.has(key)) continue;
    if (isThoughtTraceEntry(entry)) {
      const text = _dedupeMobileTraceProseText(entry?.text || entry?.content || '');
      const thoughtKind = _mobileTraceThoughtKind(entry);
      if (existingThoughts.some((seen) => seen.kind === thoughtKind && _mobileTraceThoughtTextsSimilar(seen.text, text))) continue;
      existingThoughts.push({ kind: thoughtKind, text });
    }
    existing.add(key);
    message.liveTraceEntries.push({
      ...entry,
      id: entry.id || `mtrace_proc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    });
    changed = true;
  }
  return changed;
}

function _moveMobilePreToolAnswerIntoPreamble(message) {
  if (!message || message.toolActivityStarted) return;
  _finishMobileVisualStreamText(message);
  const text = String(message.body?.text || message.content || '').trim();
  if (!text) return;
  if (_isMobileProgressNarration(text)) {
    _setMobileLiveProgressNarration(message, text);
  } else {
    _appendMobileLiveTrace(message, 'preamble', text, {
      extra: { visibility: 'user', source: 'agent_thought', reasoningKind: 'full_thought' },
    });
  }
  if (message.body) message.body.text = '';
  message.content = '';
  message.finalResponseStarted = false;
}

function _moveMobileAnswerTextIntoTrace(message, type = 'think') {
  if (!message) return;
  _finishMobileVisualStreamText(message);
  const text = String(message.body?.text || message.content || '').trim();
  if (!text) return;
  if (_isMobileProgressNarration(text)) {
    _setMobileLiveProgressNarration(message, text);
  } else {
    // Text that was already rendered in the assistant bubble is actual
    // reasoning/commentary. Tool activity may arrive after it, but that must
    // not turn it into a hidden raw-thought row.
    _appendMobileLiveTrace(message, type, text, {
      extra: {
        visibility: 'user',
        source: 'agent_thought',
        reasoningKind: 'full_thought',
      },
    });
  }
  if (message.body) message.body.text = '';
  message.content = '';
  message.finalResponseStarted = false;
}

export function _moveMobileVisibleAnswerIntoWorkflowTrace(message) {
  _moveMobileAnswerTextIntoTrace(message, message?.toolActivityStarted ? 'think' : 'preamble');
}

export function _shouldRouteMobileTokenToLiveTrace(message) {
  // Final answer deltas have an explicit transport boundary. Tool and
  // commentary events are never inferred from the timing of a text token.
  return false;
}

export function _moveMobileWorkflowBubbleBeforeTool(message) {
  if (!message) return;
  if (!message.toolActivityStarted) {
    _moveMobilePreToolAnswerIntoPreamble(message);
    return;
  }
  _moveMobileAnswerTextIntoTrace(message, 'think');
}

function _mobileLiveTraceCompactionEnabled(message) {
  // Do not compact user-visible reasoning while it is arriving. A provider may
  // send a longer replacement/update in the next frame; compacting live made
  // legitimate reasoning paragraphs vanish before the turn settled.
  return message?.streaming !== true;
}

export function _renderMobileLiveTracePreview(entry) {
  const preview = entry?.preview && typeof entry.preview === 'object' ? entry.preview : null;
  const dataUrl = String(preview?.dataUrl || entry?.dataUrl || '').trim();
  if (!_isRenderableMobileTraceImageSource(dataUrl)) return '';
  const source = buildMobileVisionPreviewUrl(dataUrl);
  if (!source) return '';
  const title = String(entry?.previewTitle || preview?.title || entry?.text || 'Vision preview').trim();
  const width = Number(preview?.width || entry?.width || 0);
  const height = Number(preview?.height || entry?.height || 0);
  const dims = width > 0 && height > 0 ? ` (${Math.round(width)}x${Math.round(height)})` : '';
  const aspect = width > 0 && height > 0 ? `${Math.max(1, Math.round(width))} / ${Math.max(1, Math.round(height))}` : '16 / 9';
  const key = String(entry?.previewKey || _mobileVisionPreviewKey(dataUrl, preview)).trim();
  return `<button type="button" class="pm-live-vision-preview" data-pm-live-vision-preview="${escapeHtml(key)}" title="${escapeHtml(title + dims)}" style="--pm-vision-aspect:${escapeHtml(aspect)}">
    <img src="${escapeHtml(source)}" alt="${escapeHtml(title)}" loading="eager" decoding="async"${width > 0 ? ` width="${escapeHtml(String(Math.round(width)))}"` : ''}${height > 0 ? ` height="${escapeHtml(String(Math.round(height)))}"` : ''}>
  </button>`;
}

function _normalizeMobileTraceProseText(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (/```/.test(raw)) return raw;
  // Some narration providers flatten Markdown boundaries while streaming
  // snapshots. A run of 3+ asterisks here is an interrupted separator, not
  // useful emphasis, and the known status verbs can otherwise get glued to the
  // preceding update ("workflowDeciding", "restartPlanning"). Repair only
  // those unmistakable shapes before handing the text to the Markdown parser.
  const repaired = raw
    .replace(/[ \t]*\*{3,}[ \t]*/g, '\n\n')
    .replace(/\*{2}(?=(?:Clarifying|Explaining|Confirming|Summarizing|Planning|Deciding|Inspecting|Preparing|Starting|Activating|Focusing|Prioritizing|Assessing|Attempting|Identifying|Verifying|Loading|Running|Capturing|Opening|Closing|Reading|Writing|Checking|Reviewing|Collecting|Invoking|Calling|Using|Searching|Coordinating|Waiting|Listing|Retrieving|Inferring|Implementing|Investigating|Exploring)\b)/g, '\n\n')
    .replace(
      /([a-z0-9_),.!?:])(?=(?:Clarifying|Explaining|Confirming|Summarizing|Planning|Deciding|Inspecting|Preparing|Starting|Activating|Focusing|Prioritizing|Evaluating|Assessing|Attempting|Identifying|Verifying|Loading|Running|Capturing|Opening|Closing|Reading|Writing|Checking|Reviewing|Collecting|Invoking|Calling|Using|Searching|Coordinating|Waiting|Listing|Retrieving|Inferring|Implementing|Investigating|Exploring)\b)/g,
      '$1\n\n',
    )
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  // Providers sometimes wrap an entire incremental thought in **...** over
  // several streamed lines. Marked cannot reliably parse that cross-line
  // emphasis while it is incomplete, so show the prose plainly instead of
  // leaking literal asterisks into the chat.
  const plainNarration = repaired
    .replace(/^\*\*/, '')
    .replace(/\*\*$/, '')
    .trim();
  const lines = plainNarration.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length < 5) return _normalizeCollapsedAgentMarkdown(plainNarration);

  const isShortWrappedLine = (line) => {
    const clean = String(line || '').trim();
    if (!clean) return false;
    if (/^[-*+]\s+/.test(clean) || /^\d+[.)]\s+/.test(clean)) return false;
    if (/^#{1,6}\s+/.test(clean)) return false;
    if (/^[,.;:!?)]$/.test(clean)) return true;
    const words = clean.split(/\s+/).filter(Boolean);
    return words.length <= 3 && clean.length <= 42;
  };
  const collapseWrappedLines = (items) => items
    .join(' ')
    .replace(/\s+([,.;:!?)])/g, '$1')
    .replace(/([([{])\s+/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  const out = [];
  let run = [];
  const flushRun = () => {
    if (!run.length) return;
    if (run.length >= 2) out.push(collapseWrappedLines(run));
    else out.push(...run);
    run = [];
  };
  for (const line of lines) {
    if (isShortWrappedLine(line)) {
      run.push(line);
    } else {
      if (
        run.length >= 2
        && out.length
        && /^[a-z0-9'"(]/.test(String(run[0] || '').trim())
        && !/[.!?:]$/.test(String(out[out.length - 1] || '').trim())
      ) {
        out[out.length - 1] = collapseWrappedLines([out[out.length - 1], ...run, line]);
        run = [];
        continue;
      }
      flushRun();
      out.push(line);
    }
  }
  flushRun();
  return _normalizeCollapsedAgentMarkdown(out.join('\n').trim());
}

export function _mobileTraceComparableText(value) {
  return _normalizeMobileTraceProseText(value)
    .replace(/\s+/g, ' ')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .trim()
    .toLowerCase();
}

export function _mobileTraceThoughtTextsSimilar(a, b) {
  const left = _mobileTraceComparableText(a);
  const right = _mobileTraceComparableText(b);
  if (!left || !right) return false;
  if (left === right) return true;
  if (Math.min(left.length, right.length) >= 40 && (left.includes(right) || right.includes(left))) return true;
  const leftTokens = new Set(left.split(/[^a-z0-9_']+/i).filter((token) => token.length > 2));
  const rightTokens = new Set(right.split(/[^a-z0-9_']+/i).filter((token) => token.length > 2));
  const smaller = Math.min(leftTokens.size, rightTokens.size);
  if (smaller < 8) return false;
  let overlap = 0;
  leftTokens.forEach((token) => { if (rightTokens.has(token)) overlap += 1; });
  return overlap / smaller >= 0.72;
}

export function _isMobileTraceThoughtFragmentText(value) {
  const raw = String(value || '').trim();
  const comparable = _mobileTraceComparableText(raw);
  if (!comparable) return true;
  const words = comparable.split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  if (/[.!?]\s*$/.test(raw) || /\n\s*\n/.test(raw)) return false;
  if (words.length === 1 && comparable.length <= 16) return true;
  return false;
}

function _compactMobileTraceThoughtEntries(message) {
  const entries = Array.isArray(message?.liveTraceEntries) ? message.liveTraceEntries : [];
  if (entries.length < 2) return false;
  const kept = [];
  let changed = false;
  for (const entry of entries) {
    if (!_isMobileTraceThoughtType(entry?.type) || _mobileTraceThoughtKind(entry) === 'full_thought') {
      kept.push(entry);
      continue;
    }
    const text = _dedupeMobileTraceProseText(entry?.text || entry?.content || '');
    const comparable = _mobileTraceComparableText(text);
    if (!comparable) {
      changed = true;
      continue;
    }
    if (_isMobileTraceThoughtFragmentText(text)) {
      changed = true;
      continue;
    }
    const thoughtKind = _mobileTraceThoughtKind(entry);
    const existingIndex = kept.findIndex((candidate) => {
      if (!_isMobileTraceThoughtType(candidate?.type)) return false;
      if (_mobileTraceThoughtKind(candidate) !== thoughtKind) return false;
      const existing = _mobileTraceComparableText(candidate?.text || candidate?.content || '');
      if (!existing) return false;
      return existing === comparable
        || (Math.min(existing.length, comparable.length) >= 18 && (existing.includes(comparable) || comparable.includes(existing)))
        || _mobileTraceThoughtTextsSimilar(existing, comparable);
    });
    if (existingIndex >= 0) {
      const existing = kept[existingIndex];
      const existingText = _dedupeMobileTraceProseText(existing?.text || existing?.content || '');
      const existingComparable = _mobileTraceComparableText(existingText);
      if (comparable.length > existingComparable.length && comparable.includes(existingComparable)) {
        kept[existingIndex] = { ...entry, text };
      }
      changed = true;
      continue;
    }
    kept.push({ ...entry, text });
  }
  if (changed) message.liveTraceEntries = kept;
  return changed;
}

export function _isMobileTraceThoughtType(type) {
  const value = String(type || '').toLowerCase();
  return value === 'preamble' || value === 'think' || value === 'assistant' || value === 'reasoning_summary';
}

function _mobileTraceThoughtKind(entry) {
  if (!_isMobileTraceThoughtType(entry?.type)) return '';
  if (String(entry?.type || '').toLowerCase() === 'preamble') return 'full_thought';
  const extra = entry?.extra && typeof entry.extra === 'object' ? entry.extra : {};
  const explicit = String(extra.reasoningKind || extra.presentationKind || entry?.reasoningKind || '').trim().toLowerCase();
  if (explicit === 'full_thought') return 'full_thought';
  if (explicit === 'summary') return 'summary';
  const source = String(extra.source || entry?.source || '').trim().toLowerCase();
  return String(entry?.type || '').toLowerCase() === 'reasoning_summary'
    || source === 'reasoning_summary'
    || source === 'agent_progress'
    || String(extra.visibility || entry?.visibility || '').trim().toLowerCase() === 'summary'
    ? 'summary'
    : 'full_thought';
}

export function _isMobileTraceReasoningSummaryType(type) {
  return String(type || '').toLowerCase() === 'reasoning_summary';
}

export function _isMobileUserVisibleReasoningTraceEntry(entry) {
  const type = String(entry?.type || '').toLowerCase();
  if (type === 'preamble' || type === 'assistant') return true;
  if (type !== 'think' && !_isMobileTraceReasoningSummaryType(type)) return false;
  const extra = entry?.extra && typeof entry.extra === 'object' ? entry.extra : {};
  const reasoningKind = String(extra.reasoningKind || '').trim().toLowerCase();
  if (reasoningKind === 'private') return false;
  if (reasoningKind === 'summary' || reasoningKind === 'full_thought') return true;
  const source = String(extra.source || entry?.source || '').toLowerCase();
  return type === 'reasoning_summary'
    ? source === 'reasoning_summary' || source === 'agent_progress' || extra.visibility === 'user' || extra.visibility === 'summary'
    : source === 'reasoning_summary' || source === 'agent_progress' || source === 'agent_thought' || extra.visibility === 'user';
}

function _mobileTraceThoughtCoveredByEarlier(message, text, excludeEntry = null, candidateEntry = null) {
  const candidate = _mobileTraceComparableText(text);
  if (!message || !candidate) return false;
  const candidateWords = candidate.split(/\s+/).filter(Boolean).length;
  const canUseContainedTail = candidate.length >= 18 && candidateWords >= 3;
  const canUseSimilarity = candidate.length >= 36;
  if (!canUseContainedTail && !canUseSimilarity) return false;
  const thoughtKind = _mobileTraceThoughtKind(candidateEntry || { type: excludeEntry?.type || 'think' });
  const entries = Array.isArray(message.liveTraceEntries) ? message.liveTraceEntries : [];
  return entries.some((entry) => {
    if (!entry || entry === excludeEntry) return false;
    if (!_isMobileTraceThoughtType(entry.type)) return false;
    if (_mobileTraceThoughtKind(entry) !== thoughtKind) return false;
    const existing = _mobileTraceComparableText(entry.text || entry.content || '');
    if (!existing || existing === candidate) return !!existing;
    if (canUseContainedTail && existing.length >= candidate.length && existing.includes(candidate)) return true;
    return canUseSimilarity && _mobileTraceThoughtTextsSimilar(existing, candidate);
  });
}

function _mobileTraceShouldProbeThought(message, type, append, extra = null) {
  if (!message || !append || !_isMobileTraceThoughtType(type)) return false;
  const entries = Array.isArray(message.liveTraceEntries) ? message.liveTraceEntries : [];
  const last = entries[entries.length - 1];
  if (!last || String(last.type || '').toLowerCase() !== String(type || '').toLowerCase()) return true;
  return _mobileTraceThoughtKind(last)
    !== _mobileTraceThoughtKind({ type, extra });
}

function _pushMobileTraceThoughtEntry(message, type, text, time = '', extra = null) {
  const trimmed = _dedupeMobileTraceProseText(text);
  if (!message || !trimmed) return null;
  if (!Array.isArray(message.liveTraceEntries)) message.liveTraceEntries = [];
  const entry = {
    id: `mtrace_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    type: String(type || 'preamble').toLowerCase(),
    text: trimmed,
    ts: Date.now(),
    time: String(time || _nowTime()),
    ...(extra && typeof extra === 'object' ? { extra } : {}),
  };
  message.liveTraceEntries.push(entry);
  return entry;
}

export function _flushMobileTraceThoughtProbe(message, { force = false } = {}) {
  const probe = message?._pmTraceThoughtProbe;
  if (!message || !probe || !probe.text) return false;
  const type = String(probe.type || 'think').toLowerCase();
  const text = String(probe.text || '');
  delete message._pmTraceThoughtProbe;
  if (_mobileTraceThoughtCoveredByEarlier(message, text, null, { type, extra: probe.extra })) return false;
  const comparable = _mobileTraceComparableText(text);
  const ready = force || comparable.length >= 48 || /[.!?]\s*$/.test(text) || /\n\s*\n/.test(text);
  if (!ready) {
    message._pmTraceThoughtProbe = {
      type,
      text,
      time: probe.time || _nowTime(),
      extra: probe.extra && typeof probe.extra === 'object' ? { ...probe.extra } : null,
    };
    return false;
  }
  _pushMobileTraceThoughtEntry(message, type, text, probe.time || _nowTime(), probe.extra);
  return true;
}

export function _dedupeMobileTraceProseText(value) {
  const normalized = _normalizeMobileTraceProseText(value);
  if (!normalized || /```/.test(normalized)) return normalized;
  const lines = normalized.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length < 3) return normalized;
  const isTitleLike = (line) => {
    const clean = String(line || '').replace(/^[#*_`\s]+|[*_`\s]+$/g, '').trim();
    if (!clean || clean.length > 96 || /[.!?]$/.test(clean)) return false;
    const words = clean.split(/\s+/).filter(Boolean);
    return words.length > 0 && words.length <= 9;
  };
  for (let i = 0; i < lines.length - 2; i += 1) {
    if (!isTitleLike(lines[i])) continue;
    const titleKey = _mobileTraceComparableText(lines[i]);
    if (!titleKey) continue;
    for (let j = i + 2; j < lines.length; j += 1) {
      const repeatedLineKey = _mobileTraceComparableText(lines[j]);
      if (repeatedLineKey !== titleKey && !repeatedLineKey.startsWith(`${titleKey} `)) continue;
      const firstBlock = lines.slice(i, j).join('\n');
      const duplicateTail = lines.slice(j).join('\n');
      const firstComparable = _mobileTraceComparableText(firstBlock);
      const tailComparable = _mobileTraceComparableText(duplicateTail);
      if (!tailComparable) continue;
      if (
        _mobileTraceThoughtTextsSimilar(firstBlock, duplicateTail)
        || (tailComparable.length >= titleKey.length && firstComparable.startsWith(tailComparable))
      ) {
        return lines.slice(0, j).join('\n').trim();
      }
    }
  }
  return normalized;
}

export function _mobileTraceJsonPayload(text) {
  const raw = String(text || '');
  const start = raw.search(/[\[{]/);
  if (start < 0) return null;
  const opener = raw[start];
  const closer = opener === '[' ? ']' : '}';
  const end = raw.lastIndexOf(closer);
  if (end <= start) return null;
  try { return JSON.parse(raw.slice(start, end + 1)); } catch { return null; }
}
