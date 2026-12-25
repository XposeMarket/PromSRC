// Chat error and abort presentation.
import { escapeHtml } from '../../mobile-shell.js';
import { clearMobileRecoveryPlaceholder } from '../../mobile-chat-recovery-state.js';
import { presentChatError } from '../../../chat-error-presentation.js';
import { _appendMobileProcess } from './process-entries.js';
import { _mobileChatRendererInvoke } from '../renderer-bridge.js';

export function _recordMobileChatError(message, error) {
  if (!message) return null;
  const presentation = error?.chatPresentation || presentChatError(error);
  // Transport recovery belongs to the connection pill, not the tool journal.
  if (error?.mobileStreamDisconnected || presentation.key === 'chat-connection-dropped') return presentation;
  const prior = message.errorPresentation;
  if (prior?.key === presentation.key) {
    prior.count = Math.max(1, Number(prior.count || 1)) + 1;
    return prior;
  }
  message.errorPresentation = { ...presentation, count: 1 };
  _appendMobileProcess(message, 'error', `${presentation.title}: ${presentation.summary}`, {
    code: presentation.code,
    technicalDetails: presentation.technicalDetails,
  });
  return message.errorPresentation;
}

export function _isMobileRuntimeAbortEvent(evt) {
  const code = String(evt?.code || evt?.error?.code || '').trim().toUpperCase();
  const reason = String(evt?.reason || '').trim().toLowerCase();
  return code === 'MAIN_CHAT_RUNTIME_ABORTED'
    || (String(evt?.type || '').toLowerCase() === 'error' && /^(operator_abort|user_abort|abort|aborted|stop)/.test(reason));
}

export function _findMobileExpectedAbortTurn(thread, evt = null) {
  if (!Array.isArray(thread)) return null;
  const runtimeId = String(evt?.runtimeId || evt?.data?.runtimeId || '').trim();
  const streamId = String(evt?.streamId || evt?.data?.streamId || '').trim();
  const clientRequestId = String(evt?.clientRequestId || evt?.data?.clientRequestId || '').trim();
  const hasIdentity = !!(runtimeId || streamId || clientRequestId);
  return [...thread].reverse().find((turn) => {
    if (turn?.role !== 'ai' || turn?._pmAbortRequested !== true) return false;
    if (clientRequestId && String(turn._clientRequestId || '').trim() === clientRequestId) return true;
    if (runtimeId && String(turn.runtimeId || '').trim() === runtimeId) return true;
    if (streamId && String(turn.streamId || turn._streamId || '').trim() === streamId) return true;
    // An identified late frame must never settle a newer queued turn. The
    // identity-less fallback is only for older gateways that cannot echo any
    // request/runtime/stream identifier.
    return !hasIdentity;
  }) || null;
}

export function _ackMobileAbort(...args) {
  return _mobileChatRendererInvoke('_ackMobileAbort', args) || false;
}

export function _clearRecoveredMobileChatError(message) {
  if (!message) return false;
  let changed = false;
  if (message.errorPresentation?.key === 'chat-connection-dropped') {
    delete message.errorPresentation;
    changed = true;
  }
  for (const key of ['processEntries', 'liveTraceEntries']) {
    if (!Array.isArray(message[key])) continue;
    const entries = message[key].filter((entry) => !(
      String(entry?.type || '').toLowerCase() === 'error'
      && (entry?.extra?.code === 'chat-connection-dropped'
        || /^Connection dropped: Recovery is checking whether Prometheus is still working\.?$/.test(String(entry?.text || '')))
    ));
    if (entries.length !== message[key].length) { message[key] = entries; changed = true; }
  }
  if (clearMobileRecoveryPlaceholder(message)) changed = true;
  return changed;
}

export function _coalesceMobileChatError(thread, message, presentation) {
  if (!Array.isArray(thread) || !message || !presentation?.key) return;
  const earlier = [...thread].reverse().find((item) => item !== message
    && item?.role === 'ai'
    && item?.errorPresentation?.key === presentation.key
    && !String(item?.body?.text || item?.content || '').trim());
  if (!earlier) return;
  earlier.errorPresentation.count = Math.max(1, Number(earlier.errorPresentation.count || 1)) + 1;
  message._pmCoalescedError = true;
}

export function _renderMobileChatErrorPresentation(presentation) {
  if (!presentation?.title) return '';
  const count = Math.max(1, Number(presentation.count || 1));
  const details = String(presentation.technicalDetails || '').trim();
  return `<section class="pm-chat-error-status" data-severity="${escapeHtml(presentation.severity || 'error')}" aria-live="polite">
    <div class="pm-chat-error-status-copy"><strong>${escapeHtml(presentation.title)}</strong><span>${escapeHtml(presentation.summary || '')}</span>${count > 1 ? `<em>Repeated ${escapeHtml(String(count))} times</em>` : ''}</div>
    ${details ? `<details class="pm-chat-error-details"><summary>Technical details</summary><pre>${escapeHtml(details)}</pre><button type="button" data-pm-copy-error-details>Copy details</button></details>` : ''}
  </section>`;
}

if (typeof document !== 'undefined' && !window.__pmMobileErrorDetailsCopyInstalled) {
  window.__pmMobileErrorDetailsCopyInstalled = true;
  document.addEventListener('click', (event) => {
    const button = event.target?.closest?.('[data-pm-copy-error-details]');
    if (!button) return;
    const details = button.closest('.pm-chat-error-details')?.querySelector('pre')?.textContent || '';
    navigator.clipboard?.writeText?.(details).then(() => { button.textContent = 'Copied'; }).catch(() => {});
  });
}
