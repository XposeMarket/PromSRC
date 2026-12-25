// Process entries: normalize, merge and render.
import { escapeHtml } from '../../mobile-shell.js';
import { formatMobileChatTime as _formatChatTime } from '../../mobile-format.js';
import { __pmChat, _nowTime } from '../state.js';
import { _appendMobileCompactionTrace, _isMobileTransientReasoningTraceEntry, _mobileTraceJsonPayload } from './live-trace.js';
import { _isMobileImageGenerationStreamEntry } from '../messages/media.js';

export function _safeJsonPreview(value, max = 130) {
  if (value == null) return '';
  let raw = '';
  try {
    raw = typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    raw = String(value || '');
  }
  raw = raw.replace(/\s+/g, ' ').trim();
  return raw.length > max ? `${raw.slice(0, max)}...` : raw;
}

export function _mobileToolLabel(evt) {
  const action = String(evt?.action || evt?.toolName || evt?.type || '').trim();
  if (!action) return 'Working';
  const normalized = action.toLowerCase();
  if (['workspace_run', 'run_command', 'terminal', 'shell', 'shell_command', 'terminal_run', 'start_process'].includes(normalized)) {
    const args = evt?.args && typeof evt.args === 'object'
      ? evt.args
      : evt?.params && typeof evt.params === 'object' ? evt.params : {};
    const command = String(args.command || args.cmd || args.script || '').replace(/\s+/g, ' ').trim();
    return command ? `Running command · ${command.length > 120 ? `${command.slice(0, 117)}...` : command}` : 'Running command';
  }
  return action.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

export function _mobileToolResultLabel(evt) {
  const action = String(evt?.action || evt?.toolName || evt?.name || '').trim().toLowerCase();
  if (['workspace_run', 'run_command', 'terminal', 'shell', 'shell_command', 'terminal_run', 'start_process'].includes(action)) {
    const args = evt?.args && typeof evt.args === 'object' ? evt.args : {};
    const command = String(args.command || args.cmd || args.script || '').replace(/\s+/g, ' ').trim();
    const compactCommand = command.length > 120 ? `${command.slice(0, 117)}...` : command;
    return evt?.error ? `Command failed${compactCommand ? ` · ${compactCommand}` : ''}` : `Ran command${compactCommand ? ` · ${compactCommand}` : ''}`;
  }
  return _mobileToolLabel(evt);
}

function _makeProcessEntry(type, text, extra = null) {
  const content = String(text || '').trim();
  if (!content) return null;
  return {
    id: `proc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    type: String(type || 'info'),
    text: content,
    extra,
    ts: Date.now(),
    time: _nowTime(),
  };
}

export function mobileCompactionEventAction(evt) {
  return String(evt?.action || evt?.name || evt?.toolName || evt?.extra?.action || evt?.extra?.toolName || '').trim().toLowerCase();
}

export function _mobileCompactionStatusFromText(value) {
  const text = String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (/^(?:context|thread) compacted\b/.test(text)) return 'compacted';
  if (/^(?:context|thread) compaction (?:failed|error)\b/.test(text)) return 'failed';
  if (/^(?:context|thread) compaction skipped\b/.test(text)) return 'skipped';
  if (/^(?:compacting context|compacting (?:the )?thread|preparing context compaction)\b/.test(text)) return 'compacting';
  return '';
}

export function _appendMobileProcess(message, type, text, extra = null) {
  if (!message) return;
  const payload = extra && typeof extra === 'object' ? extra : {};
  const nested = payload.extra && typeof payload.extra === 'object' ? payload.extra : {};
  const action = String(payload.action || payload.toolName || nested.action || nested.toolName || '').trim().toLowerCase();
  const textStatus = _mobileCompactionStatusFromText(text || payload.message || payload.content);
  if (action === 'context_compaction' || textStatus) {
    const explicitStatus = String(payload.status || nested.status || '').trim().toLowerCase();
    const status = explicitStatus || textStatus || (String(type || '').toLowerCase() === 'tool'
      ? 'compacting'
      : type === 'error' || payload.error === true || payload.ok === false || payload.success === false
        ? 'failed'
        : 'compacted');
    _appendMobileCompactionTrace(message, status, payload.summary || nested.summary || '', payload);
    return;
  }
  if (!Array.isArray(message.processEntries)) message.processEntries = [];
  const preparation = payload.preparationId && message.processEntries.find(row => row.extra?.preparationId === payload.preparationId);
  if (preparation) { Object.assign(preparation, { text, extra }); return; }
  const entry = _makeProcessEntry(type, text, extra);
  if (!entry) return;
  if (_isMobileTransientReasoningTraceEntry(entry)) return;
  const entryKey = _mobileProcessEntryKey(entry);
  if (entryKey && message.processEntries.some((existing) => _mobileProcessEntryKey(existing) === entryKey)) return;
  const prev = message.processEntries[message.processEntries.length - 1];
  if (prev && prev.type === entry.type && prev.text === entry.text) return;
  message.processEntries.push(entry);
  // Match the gateway's retained main-chat replay window. Recovery used to
  // fetch the whole turn and then silently discard everything before the last
  // 120 process rows while applying those frames on mobile.
  const maxRecoveredProcessEntries = 12_000;
  if (message.processEntries.length > maxRecoveredProcessEntries) {
    message.processEntries.splice(0, message.processEntries.length - maxRecoveredProcessEntries);
  }
}

function _mobileProcessEntryKey(entry) {
  if (!entry || typeof entry !== 'object') return '';
  const extra = entry.extra && typeof entry.extra === 'object' ? entry.extra : {};
  const streamId = String(extra.streamId || entry.streamId || '').trim();
  const seq = Number(extra.seq ?? entry.seq);
  const eventKey = String(extra.eventKey || entry.eventKey || '').trim()
    || (streamId && Number.isFinite(seq) && seq >= 0 ? `${streamId}:${Math.floor(seq)}` : '');
  if (eventKey) return `${String(entry.type || '').toLowerCase()}|event:${eventKey}`;
  const event = String(extra.event || entry.event || '').trim().toLowerCase();
  const callId = String(extra.callId || extra.call_id || extra.toolCallId || extra.tool_call_id || '').trim();
  if (event && callId) return `${String(entry.type || '').toLowerCase()}|${event}|call:${callId}`;
  return [
    String(entry.type || '').toLowerCase(),
    String(entry.text || entry.content || '').replace(/\s+/g, ' ').trim().slice(0, 500),
    String(entry.time || entry.ts || ''),
  ].join('|');
}

function _isInternalMobileRestartProcessEntry(entry) {
  const packetType = String(entry?.extra?.packetType || '').trim();
  return packetType === 'hot_restart_context'
    || packetType === 'restart_context_packet'
    || packetType === 'runtime_recovery_context';
}

function _isMobileInternalToolProtocolText(value) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return /^(?:latency:\s*provider_[a-z0-9_]+(?:\s+at\b.*)?|processing\.{0,3})$/i.test(text)
    || /^prepared\s+(?:skill|request|tool|provider)\b/i.test(text);
}

export function _isMobileHiddenRuntimeProcessEntry(entry) {
  if (_isInternalMobileRestartProcessEntry(entry)) return true;
  const extra = entry?.extra && typeof entry.extra === 'object' ? entry.extra : {};
  // Plan progress is rendered by the dedicated plan UI. Older runtime
  // checkpoints wrote it as generic `step` process rows, which made recovered
  // tool drawers show fake "Plan: Run …" tools.
  if (String(extra.source || '').toLowerCase() === 'runtime_checkpoint'
    && String(extra.event || '').toLowerCase() === 'progress_state') return true;
  // Background runtimes may persist provider lifecycle diagnostics as plain
  // process rows. They are implementation details, not user-facing tools;
  // real tool calls/results remain visible through the activity coalescer.
  return !entry?.activity && _isMobileInternalToolProtocolText(
    entry?.text || entry?.content || entry?.message,
  );
}

export function _normalizeMobileProcessEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const recovered = _normalizeMobileRecoveredTraceEntry(entry);
  if (_isMobileHiddenRuntimeProcessEntry(recovered)) return null;
  const text = String(recovered.text || recovered.content || recovered.message || '').trim();
  if (!text) return null;
  return {
    id: recovered.id || `proc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    type: String(recovered.type || 'info').toLowerCase(),
    text,
    status: String(recovered.status || recovered.extra?.status || '').trim() || undefined,
    summary: String(recovered.summary || recovered.extra?.summary || '').trim() || undefined,
    extra: recovered.extra || null,
    ...(recovered.activity ? { activity: recovered.activity } : {}),
    time: recovered.time || (recovered.ts ? _formatChatTime(recovered.ts) : ''),
    // Vision rows (analyze_image/analyze_video, screenshots) render from
    // preview; dropping it here left reloaded turns with an empty card.
    ...(recovered.preview && typeof recovered.preview === 'object' ? { preview: recovered.preview } : {}),
    ...(recovered.previewTitle ? { previewTitle: String(recovered.previewTitle) } : {}),
  };
}

function _mobileRecoveredTraceInference(entry) {
  const type = String(entry?.type || entry?.kind || '').toLowerCase();
  if (!['tool', 'skill', 'result', 'error', 'progress'].includes(type)) return null;
  const extra = entry?.extra && typeof entry.extra === 'object' ? entry.extra : {};
  const existingAction = String(extra.action || extra.toolName || entry?.action || entry?.toolName || '').trim();
  if (existingAction) return null;
  const text = String(entry?.text || entry?.content || entry?.message || '').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const payload = _mobileTraceJsonPayload(text);
  const commandMatch = text.match(/^(?:running|ran)\s+command\s*(?:·|:|->|=>|→)?\s*(.*)$/i);
  if (commandMatch) {
    const command = String(commandMatch[1] || '').trim();
    return { action: 'workspace_run', args: command ? { command } : {} };
  }
  const namedAction = text.match(/\b((?:browser|desktop|workspace|web|file|skill|run|request_tool|background)_[a-z0-9_]+)\b/i);
  if (namedAction?.[1]) {
    return { action: String(namedAction[1]).toLowerCase(), args: payload && typeof payload === 'object' ? payload : {} };
  }
  if (/^workspace\s+git\b/i.test(text)) {
    return { action: 'workspace_git', args: payload && typeof payload === 'object' ? payload : {} };
  }
  if (/^request\s+tool\s+category\b/i.test(text)) {
    return { action: 'request_tool_category', args: payload && typeof payload === 'object' ? payload : {} };
  }
  if (/^workspace\s+(?:read|write|edit|search)\b/i.test(text)) {
    const label = text.match(/^workspace\s+([a-z]+)/i)?.[1] || 'read';
    return { action: `workspace_${label}`, args: payload && typeof payload === 'object' ? payload : {} };
  }
  const payloadAction = payload && typeof payload === 'object'
    ? String(payload.action || payload.toolName || payload.name || '').trim()
    : '';
  return payloadAction ? { action: payloadAction, args: payload } : null;
}

function typeIsResultOrError(type) {
  const value = String(type || '').toLowerCase();
  return value === 'result' || value === 'error';
}

export function _isMobileReasoningSummaryTraceEntry(entry) {
  const type = String(entry?.type || entry?.kind || '').trim().toLowerCase();
  const extra = entry?.extra && typeof entry.extra === 'object' ? entry.extra : {};
  const event = String(extra.event || entry?.event || '').trim().toLowerCase();
  const source = String(extra.source || entry?.source || '').trim().toLowerCase();
  const reasoningKind = String(extra.reasoningKind || entry?.reasoningKind || extra.presentationKind || '').trim().toLowerCase();
  if (reasoningKind === 'full_thought') return false;
  return ['reasoning_summary', 'reasoning_summary_delta', 'reasoning_delta'].includes(type)
    || ['reasoning_summary', 'reasoning_summary_delta', 'reasoning_delta'].includes(event)
    || source === 'reasoning_summary';
}

export function _normalizeMobileRecoveredTraceEntry(entry) {
  if (!entry || typeof entry !== 'object') return entry;
  // Checkpoints wrap the SSE payload in extra (sometimes extra.extra).
  // Flatten once before inference so live and recovered rows keep identical
  // args, result, call identity and terminal metadata.
  const outerExtra = entry.extra && typeof entry.extra === 'object' ? entry.extra : {};
  const nestedExtra = outerExtra.extra && typeof outerExtra.extra === 'object' ? outerExtra.extra : {};
  const extra = { ...nestedExtra, ...outerExtra };
  for (const key of ['action', 'toolName', 'args', 'result', 'output', 'callId', 'tool_call_id', 'toolCallId', 'runId', 'terminal', 'durationMs']) {
    if (extra[key] == null && entry[key] != null) extra[key] = entry[key];
  }
  entry = { ...entry, extra };
  const rawType = String(entry.type || entry.kind || '').toLowerCase();
  const event = String(extra.event || entry.event || rawType || '').toLowerCase();
  const text = String(entry.text || entry.content || entry.message || '').trim();
  const action = String(extra.action || extra.toolName || entry.action || entry.toolName || nestedExtra.action || nestedExtra.toolName || '').trim().toLowerCase();
  if (rawType === 'compaction' || action === 'context_compaction'
    || (rawType === 'info' && _mobileCompactionStatusFromText(text))) {
    const explicitStatus = String(entry.status || extra.status || nestedExtra.status || '').trim().toLowerCase();
    const status = explicitStatus === 'skipped'
      ? 'skipped'
      : explicitStatus === 'failed' || explicitStatus === 'error'
        || entry.error === true || extra.error === true || nestedExtra.error === true
        || extra.ok === false || nestedExtra.ok === false || extra.success === false || nestedExtra.success === false
        ? 'failed'
        : explicitStatus === 'compacting' || explicitStatus === 'running' || explicitStatus === 'in_progress'
          ? 'compacting'
          : event === 'tool_call' || event === 'tool_progress' || /\bcompacting\b|\bpreparing context compaction\b/.test(text.toLowerCase())
            ? 'compacting'
            : /\bskipped\b/.test(text.toLowerCase())
              ? 'skipped'
              : /\bfailed\b|\berror\b/.test(text.toLowerCase())
                ? 'failed'
                : 'compacted';
    const summary = String(entry.summary || extra.summary || nestedExtra.summary || '').trim();
    const label = status === 'compacting'
      ? 'Compacting context'
      : status === 'failed'
        ? 'Context compaction failed'
        : status === 'skipped'
          ? 'Context compaction skipped'
          : 'Context compacted';
    return {
      ...entry,
      type: 'compaction',
      text: label,
      status,
      ...(summary ? { summary } : {}),
      extra: {
        ...extra,
        action: 'context_compaction',
        toolName: extra.toolName || 'context_compaction',
        status,
        ...(summary ? { summary } : {}),
        event: event || 'tool_result',
      },
    };
  }
  const normalizedType = event === 'tool_call' || rawType === 'tool_call'
    ? 'tool'
    : event === 'tool_result' || rawType === 'tool_result'
      ? (entry.error === true || extra.error === true ? 'error' : 'result')
      : event === 'tool_progress' || rawType === 'tool_progress'
        ? 'progress'
        : (event === 'reasoning_summary_delta' || event === 'reasoning_summary' || rawType === 'reasoning_summary_delta'
          || (event === 'thinking_delta' && String(extra.source || entry.source || '').toLowerCase() === 'reasoning_summary')
          || event === 'thinking' || event === 'agent_thought' || rawType === 'thinking' || rawType === 'agent_thought')
          ? 'think'
          : event === 'token_narration_boundary' || rawType === 'token_narration_boundary'
            ? 'preamble'
            : rawType;
  const normalized = normalizedType && normalizedType !== rawType
    ? { ...entry, type: normalizedType, extra: { ...extra, event: event || rawType } }
    : entry;
  const normalizedExtra = normalized.extra && typeof normalized.extra === 'object' ? normalized.extra : extra;
  if (_isMobileReasoningSummaryTraceEntry(entry) && text) {
    return {
      ...normalized,
      type: 'think',
      text,
      extra: {
        ...normalizedExtra,
        source: 'reasoning_summary',
        visibility: 'user',
        reasoningKind: 'summary',
        event: event || 'reasoning_summary',
      },
    };
  }
  if ((event === 'token_narration_boundary' || normalizedType === 'preamble') && text) {
    return {
      ...normalized,
      type: 'preamble',
      text,
      extra: {
        ...normalizedExtra,
        source: 'agent_thought',
        visibility: 'user',
        reasoningKind: 'full_thought',
        event: event || 'token_narration_boundary',
      },
    };
  }
  if ((normalizedType === 'think' || normalizedType === 'reasoning_summary') && text) {
    const source = String(normalizedExtra.source || entry.source || '').trim().toLowerCase();
    const kind = String(normalizedExtra.reasoningKind || normalizedExtra.presentationKind || entry.reasoningKind || entry.presentationKind || '').trim().toLowerCase()
      || (source === 'reasoning_summary' || source === 'agent_progress' || normalizedType === 'reasoning_summary'
        ? 'summary'
        : 'full_thought');
    return {
      ...normalized,
      type: 'think',
      text,
      extra: { ...normalizedExtra, reasoningKind: kind },
    };
  }
  const inference = _mobileRecoveredTraceInference(normalized);
  if (!inference) return normalized;
  return {
    ...normalized,
    extra: {
      ...normalizedExtra,
      action: normalizedExtra.action || inference.action,
      toolName: normalizedExtra.toolName || inference.action,
      args: normalizedExtra.args || inference.args || {},
      ...(typeIsResultOrError(normalized?.type) ? { result: normalizedExtra.result || text } : {}),
    },
  };
}

export function _mobileBackgroundStoredProcessEntries(record) {
  return (Array.isArray(record?.events) ? record.events : [])
    .map((entry) => _normalizeMobileRecoveredTraceEntry({
      ...entry,
      text: entry?.text || entry?.content || entry?.message,
      extra: entry?.extra || entry,
    }))
    .map(_normalizeMobileProcessEntry)
    .filter(Boolean)
    .filter((entry) => !_isMobileTransientReasoningTraceEntry(entry));
}

export function _mergeMobileProcessEntries(message, entries) {
  if (!message) return;
  if (!Array.isArray(message.processEntries)) message.processEntries = [];
  const existing = new Set(message.processEntries.map(_mobileProcessEntryKey).filter(Boolean));
  for (const raw of Array.isArray(entries) ? entries : []) {
    const entry = _normalizeMobileProcessEntry(raw);
    if (!entry) continue;
    if (_isMobileTransientReasoningTraceEntry(entry)) continue;
    const key = _mobileProcessEntryKey(entry);
    if (key && existing.has(key)) continue;
    if (key) existing.add(key);
    message.processEntries.push(entry);
  }
  if (message.processEntries.length > 500) {
    message.processEntries.splice(0, message.processEntries.length - 500);
  }
}

export function _filterMobileProcessEntriesForActiveRun(entries, aiTurn, status = null, remembered = null) {
  const list = Array.isArray(entries) ? entries : [];
  if (!list.length) return [];
  const runtimeId = String(
    status?.run?.id
    || status?.activeRun?.id
    || remembered?.runtimeId
    || aiTurn?.runtimeId
    || '',
  ).trim();
  const clientRequestId = String(
    aiTurn?._clientRequestId
    || status?.run?.clientRequestId
    || status?.activeRun?.clientRequestId
    || remembered?.clientRequestId
    || '',
  ).trim();
  if (!runtimeId && !clientRequestId) return [];
  return list.filter((raw) => {
    const entry = raw && typeof raw === 'object' ? raw : {};
    const extra = entry.extra && typeof entry.extra === 'object' ? entry.extra : {};
    const entryRuntimeId = String(
      entry.runtimeId
      || entry.runId
      || extra.runtimeId
      || extra.runId
      || extra.activeRunId
      || '',
    ).trim();
    const entryClientRequestId = String(
      entry.clientRequestId
      || extra.clientRequestId
      || extra.activeRequestId
      || '',
    ).trim();
    return !!(
      (runtimeId && entryRuntimeId && entryRuntimeId === runtimeId)
      || (clientRequestId && entryClientRequestId && entryClientRequestId === clientRequestId)
    );
  });
}

export function _appendMobileUserProcess(message, text, extra = null) {
  try {
    const value = String(text || '').replace(/\s+/g, ' ').trim();
    if (!message || !value) return;
    const clipped = value.length > 900 ? `${value.slice(0, 900)}...` : value;
    const line = `User: ${clipped}`;
    if (Array.isArray(message.processEntries) && message.processEntries.some((entry) =>
      String(entry?.type || '') === 'user' && String(entry?.text || entry?.content || '').trim() === line
    )) return;
    _appendMobileProcess(message, 'user', line, {
      actor: 'User',
      source: 'mobile_user_message',
      ...(extra || {}),
    });
  } catch (err) {
    console.warn('[mobile chat] failed to append user process entry', err);
  }
}

export function _normalizeVoiceAgentProcessEntry(entry) {
  const text = String(entry?.content || entry?.text || '').trim();
  if (!text) return null;
  return {
    id: String(entry?.id || `voice_proc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`),
    type: String(entry?.type || 'info'),
    text,
    extra: entry?.extra || null,
    time: String(entry?.time || entry?.ts || _nowTime()),
  };
}

export function _takePendingVoiceAgentProcessEntries(sessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid) return [];
  const bucket = __pmChat.voiceAgentProcessEntriesBySession || {};
  const entries = Array.isArray(bucket[sid]) ? bucket[sid].slice() : [];
  delete bucket[sid];
  __pmChat.voiceAgentProcessEntriesBySession = bucket;
  return entries.map(_normalizeVoiceAgentProcessEntry).filter(Boolean);
}

function _rememberVoiceAgentProcessEntry(sessionId, entry) {
  const sid = String(sessionId || '').trim();
  const normalized = _normalizeVoiceAgentProcessEntry(entry);
  if (!sid || !normalized) return;
  if (!__pmChat.voiceAgentProcessEntriesBySession || typeof __pmChat.voiceAgentProcessEntriesBySession !== 'object') {
    __pmChat.voiceAgentProcessEntriesBySession = {};
  }
  const list = Array.isArray(__pmChat.voiceAgentProcessEntriesBySession[sid])
    ? __pmChat.voiceAgentProcessEntriesBySession[sid]
    : [];
  const prev = list[list.length - 1];
  if (prev && prev.type === normalized.type && prev.text === normalized.text) return;
  list.push(normalized);
  __pmChat.voiceAgentProcessEntriesBySession[sid] = list.slice(-40);
}

export function _voiceAgentProcessEntriesFromResult(sessionId, result) {
  const pending = _takePendingVoiceAgentProcessEntries(sessionId);
  const returned = Array.isArray(result?.processEntries)
    ? result.processEntries.map(_normalizeVoiceAgentProcessEntry).filter(Boolean)
    : [];
  const out = [];
  const seen = new Set();
  for (const entry of [...pending, ...returned]) {
    const key = `${entry.type}|${entry.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}

function _mobileVoiceProcessEntryTextKey(entry) {
  return `${String(entry?.type || '').toLowerCase()}|${String(entry?.text || entry?.content || '').replace(/\s+/g, ' ').trim()}`;
}

export function _isMobileVoiceAgentAssistantTurn(turn) {
  if (!turn || turn.role !== 'ai') return false;
  const source = String(turn.source || '').toLowerCase();
  const channel = String(turn.channel || turn.channelLabel || '').toLowerCase();
  return source.includes('voice_agent') || channel.includes('voice') || !!turn.voiceInterruptionEventId;
}

export function _appendVoiceAgentProcessEntriesToTurn(turn, entries) {
  if (!turn) return false;
  const normalized = (Array.isArray(entries) ? entries : [])
    .map(_normalizeVoiceAgentProcessEntry)
    .filter(Boolean);
  if (!normalized.length) return false;
  turn.processEntries = Array.isArray(turn.processEntries) ? turn.processEntries : [];
  const seen = new Set(turn.processEntries.map(_mobileVoiceProcessEntryTextKey).filter(Boolean));
  let added = false;
  for (const entry of normalized) {
    const key = _mobileVoiceProcessEntryTextKey(entry);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    turn.processEntries.push(entry);
    if (turn.streaming === true) {
      if (!Array.isArray(turn.liveTraceEntries)) turn.liveTraceEntries = [];
      const traceType = String(entry.type || 'tool').toLowerCase();
      const traceText = String(entry.text || entry.content || '').trim();
      const traceKey = `${traceType}|${traceText.replace(/\s+/g, ' ').trim()}`;
      const alreadyLive = turn.liveTraceEntries.some((trace) => {
        const liveType = String(trace?.type || '').toLowerCase();
        const liveText = String(trace?.text || trace?.content || '').replace(/\s+/g, ' ').trim();
        return `${liveType}|${liveText}` === traceKey;
      });
      if (traceText && !alreadyLive) {
        turn.liveTraceEntries.push({
          ...entry,
          id: entry.id || `voice_trace_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          type: traceType,
          text: traceText,
          time: String(entry.time || entry.ts || _nowTime()),
        });
      }
    }
    added = true;
  }
  if (!added) return false;
  const now = Date.now();
  turn.workStartedAt = Number(turn.workStartedAt || turn.timestamp || now) || now;
  if (!turn.streaming && !turn.workEndedAt) turn.workEndedAt = now;
  if (!turn.streaming) turn.workDurationMs = Math.max(0, Number(turn.workEndedAt || now) - Number(turn.workStartedAt || now));
  return true;
}

export function _attachVoiceAgentProcessEntriesToMobileTurn(sessionId, entries) {
  const sid = String(sessionId || '').trim();
  const normalized = (Array.isArray(entries) ? entries : [])
    .map(_normalizeVoiceAgentProcessEntry)
    .filter(Boolean);
  if (!sid || !normalized.length) return false;
  const thread = __pmChat.threads?.[sid];
  let target = null;
  if (Array.isArray(thread)) {
    for (let i = thread.length - 1; i >= 0; i -= 1) {
      const turn = thread[i];
      if (turn?.role === 'user') break;
      if (_isMobileVoiceAgentAssistantTurn(turn)) {
        target = turn;
        break;
      }
    }
  }
  if (!target) {
    normalized.forEach((entry) => _rememberVoiceAgentProcessEntry(sid, entry));
    return false;
  }
  return _appendVoiceAgentProcessEntriesToTurn(target, normalized);
}

export function _renderMobileProcess(entries, options = {}) {
  const list = (Array.isArray(entries) ? entries : []).filter((entry) => !_isMobileImageGenerationStreamEntry(entry));
  if (!list.length) return '';
  const recent = list.slice(-5);
  const full = list.map((entry) => `
    <div class="pm-process-row ${escapeHtml(entry.type)}">
      <span>${escapeHtml(entry.type)}</span>
      <p>${escapeHtml(entry.text)}</p>
    </div>
  `).join('');
  // Keep collapsed by default on mobile; _renderThread restores panels the user opened.
  return `
    <details class="pm-process-stream">
      <summary><span>Process</span><em>${list.length} event${list.length === 1 ? '' : 's'}</em></summary>
      <div class="pm-process-latest">${recent.map((entry) => `<b>${escapeHtml(entry.text)}</b>`).join('')}</div>
      <div class="pm-process-full">${full}</div>
    </details>
  `;
}
