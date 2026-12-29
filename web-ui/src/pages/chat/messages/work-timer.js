// Assistant work duration labels.
import { escHtml } from '../../../utils.js';
import { getSessionStreamState, isSessionThinking } from '../stream/stream-state.js';
import { completedTraceOpen, desktopWorkflowTraceEntriesForMessage, liveTraceHasToolGroup, traceDrawerIdForMessage } from '../stream/live-trace.js';

function formatAssistantWorkDuration(ms) {
  const total = Math.max(0, Math.floor(Number(ms || 0) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function assistantWorkStartedAt(msg) {
  const explicit = Number(msg?.workStartedAt || msg?.startedAt || 0);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const ts = Number(msg?.timestamp || 0);
  return Number.isFinite(ts) && ts > 0 ? ts : 0;
}

export function renderAssistantWorkTimer(msg, { active = false, startedAt = 0 } = {}) {
  if (msg?.suppressWorkTimer === true || ['goal_restart_notice', 'goal_continuation_notice'].includes(msg?.messageKind)) return '';
  // A row that only carries a question/approval card did no work of its own:
  // no "Worked for 0s" header above each answered card.
  if (!active && msg && (msg.questionRequest || msg.approvalRequest)
    && !String(msg.content || '').trim()
    && !(msg.processEntries?.length || msg.liveTraceEntries?.length || msg.toolCalls?.length || msg.steps?.length)) return '';
  const start = Number(startedAt || assistantWorkStartedAt(msg) || 0);
  if (!start) return '';
  const endedAt = Number(msg?.workEndedAt || 0);
  const duration = active
    ? Date.now() - start
    : (Number.isFinite(Number(msg?.workDurationMs)) && Number(msg.workDurationMs) >= 0
      ? Number(msg.workDurationMs)
      : ((Number.isFinite(endedAt) && endedAt > 0 ? endedAt : Number(msg?.timestamp || Date.now())) - start));
  const label = `${active ? 'Working for' : 'Worked for'} ${formatAssistantWorkDuration(duration)}`;
  const traceEntries = active ? [] : desktopWorkflowTraceEntriesForMessage(msg);
  if (!liveTraceHasToolGroup(traceEntries)) return `<div class="assistant-work-timer">${escHtml(label)}</div>`;
  const drawerId = traceDrawerIdForMessage(msg);
  const open = completedTraceOpen(drawerId);
  return `<button type="button" class="assistant-work-timer assistant-work-timer--expandable${open ? ' expanded' : ''}" aria-expanded="${open ? 'true' : 'false'}" aria-controls="${escHtml(drawerId)}" onclick="toggleTraceDrawer('${escHtml(drawerId)}')">
    <span>${escHtml(label)}</span>
    <svg class="assistant-work-timer-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
  </button>`;
}

export function syncAssistantWorkTimer() {
  const thinking = isSessionThinking(window.activeChatSessionId);
  document.getElementById('chat-messages')?.classList.toggle('is-streaming', thinking);
  const hidden = Boolean(document.hidden || window.__promSidePaneSuspended);
  document.body?.classList?.toggle('chat-document-hidden', hidden);
  const active = !hidden && thinking;
  if (active) {
    if (!window._assistantWorkTimer) {
      window._assistantWorkTimer = setInterval(() => {
        // Stream events own body updates. Keep only the elapsed label alive;
        // never reparse markdown or reconcile history on this idle timer.
        if (document.hidden) return;
        const sid = window.activeChatSessionId;
        const startedAt = Number(getSessionStreamState(sid)?.turnStartedAt || 0);
        if (!startedAt) return;
        const timer = document.querySelector('[data-live-stream-content] .assistant-work-timer');
        const label = `Working for ${formatAssistantWorkDuration(Date.now() - startedAt)}`;
        if (timer && timer.textContent !== label) timer.textContent = label;
      }, 2500);
    }
  } else if (window._assistantWorkTimer) {
    clearInterval(window._assistantWorkTimer);
    window._assistantWorkTimer = null;
  }
}

document.addEventListener('visibilitychange', syncAssistantWorkTimer);
window.addEventListener('prometheus:pane-activity', syncAssistantWorkTimer);
