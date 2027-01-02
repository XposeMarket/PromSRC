// Work duration labels.
import { escapeHtml } from '../../mobile-shell.js';
import { _isMobileAssistantMessage } from '../history/server-mapping.js';
import { _mobileWorkflowTraceEntriesForMessage } from '../trace/live-trace.js';

export function _formatMobileWorkDuration(ms) {
  const total = Math.max(0, Math.floor(Number(ms || 0) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

export function _mobileAssistantWorkStartedAt(msg) {
  const explicit = Number(msg?.workStartedAt || msg?.startedAt || 0);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const ts = Number(msg?.timestamp || 0);
  return Number.isFinite(ts) && ts > 0 ? ts : 0;
}

function _mobileTraceHasToolGroup(entries) {
  return (Array.isArray(entries) ? entries : []).some((entry) => {
    if (entry?.activity) return true;
    const type = String(entry?.type || '').toLowerCase();
    return ['tool', 'result', 'error', 'compaction', 'vision'].includes(type);
  });
}

export function _renderMobileWorkTimer(msg, opts = {}) {
  if (!_isMobileAssistantMessage(msg)) return '';
  if (msg?.suppressWorkTimer === true || ['goal_restart_notice', 'goal_continuation_notice'].includes(msg?.messageKind)) return '';
  // delivery_send creates an intermediate durable bubble during an existing
  // run. Its timestamp is a delivery time, not a model-work start.
  if (String(msg?.messageKind || '').trim() === 'delivery'
    || String(msg?.channelLabel || '').trim() === 'delivery') return '';
  const startedAt = _mobileAssistantWorkStartedAt(msg);
  if (!startedAt) return '';
  // A final frame is the UI completion boundary even if the transport's later
  // `done` callback has not cleared `streaming` yet. Keeping it "Working" in
  // that gap also removed the trace disclosure after the answer appeared.
  const active = msg?.streaming === true && msg?._pmFinalReceived !== true;
  const endedAt = Number(msg?.workEndedAt || 0);
  const duration = active
    ? Date.now() - startedAt
    : (Number.isFinite(Number(msg?.workDurationMs)) && Number(msg.workDurationMs) >= 0
      ? Number(msg.workDurationMs)
      : ((Number.isFinite(endedAt) && endedAt > 0 ? endedAt : Number(msg?.timestamp || Date.now())) - startedAt));
  // Relative audio clocks and epoch timestamps cannot be subtracted.
  if (!(duration >= 0 && duration < 1e12)) return '';
  const label = `${active ? 'Working for' : 'Worked for'} ${escapeHtml(_formatMobileWorkDuration(duration))}`;
  const traceEntries = _mobileWorkflowTraceEntriesForMessage(msg);
  const hasTrace = traceEntries.length > 0;
  if (hasTrace) {
    const isExpanded = typeof opts.expanded === 'boolean' ? opts.expanded : active;
    const expanded = isExpanded ? ' expanded' : '';
    return `<div class="pm-work-timer pm-work-timer--expandable${expanded}" data-expandable="trace" role="button" tabindex="0" aria-expanded="${isExpanded ? 'true' : 'false'}">
      ${label}
      <svg class="pm-work-timer-chevron" viewBox="0 0 12 12" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M2 4l4 4 4-4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>
    </div>`;
  }
  return `<div class="pm-work-timer">${label}</div>`;
}
