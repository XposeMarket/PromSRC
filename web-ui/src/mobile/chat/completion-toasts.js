// Toasts for turns that finish in another chat.
import { escapeHtml } from '../mobile-shell.js';
import { pmHaptic } from '../mobile-model-badge.js';
import { wsEventBus } from '../../ws.js';
import { __pmChat } from './state.js';
import { _appendMobileQueuedSteerTurn } from './steer.js';
import { _pmCssEscape } from './approval-copy.js';

function _cleanMobileCompletionText(value, max = 180) {
  return String(value || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#*_`>~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

const pendingCompletions = new Map();
window.addEventListener('pm-route-ready', () => {
  const queued = [...pendingCompletions.values()];
  pendingCompletions.clear();
  for (const notice of queued) _showMobileCompletionToast(notice);
});
window.addEventListener('pm-device-revoked', () => pendingCompletions.clear());
function _showMobileCompletionToast({ key, title, summary, route } = {}) {
  if (window.__pmMobilePairingActive) return;
  if (document.getElementById('pm-page')?.dataset.mobileRouteState === 'loading') {
    pendingCompletions.set(key, { key, title, summary, route });
    if (pendingCompletions.size > 6) pendingCompletions.delete(pendingCompletions.keys().next().value);
    return;
  }
  if (!document.body?.classList?.contains('pm-mobile-active')) return;
  const target = String(route || '').trim();
  const toastKey = String(key || `${title}:${summary}:${target}`).trim();
  if (!toastKey) return;
  let host = document.getElementById('pm-completion-toast-host');
  if (!host) {
    host = document.createElement('div');
    host.id = 'pm-completion-toast-host';
    document.body.appendChild(host);
  }
  const existing = host.querySelector(`[data-pm-completion-key="${_pmCssEscape(toastKey)}"]`);
  if (existing) {
    clearTimeout(Number(existing.dataset.pmCompletionTimer || 0));
    existing.dataset.pmCompletionTimer = String(setTimeout(() => existing.remove(), 8000));
    return;
  }
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'pm-completion-toast';
  button.dataset.pmCompletionKey = toastKey;
  const heading = _cleanMobileCompletionText(title, 90) || 'Prometheus update';
  const detail = _cleanMobileCompletionText(summary, 180) || 'Tap to open.';
  button.setAttribute('aria-label', `${heading}. ${detail}. Open chat.`);
  button.innerHTML = `
    <span class="pm-completion-toast-copy">
      <strong class="pm-completion-toast-title">${escapeHtml(heading)}</strong>
      <span class="pm-completion-toast-detail">${escapeHtml(detail)}</span>
    </span>
    <span class="pm-completion-toast-chevron" aria-hidden="true">›</span>
  `;
  const dismiss = () => {
    clearTimeout(Number(button.dataset.pmCompletionTimer || 0));
    button.remove();
  };
  let pointerStartX = 0;
  let pointerStartY = 0;
  let pointerId = null;
  let swipedUp = false;
  button.addEventListener('click', (event) => {
    if (swipedUp) {
      swipedUp = false;
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    dismiss();
    if (target) window.location.hash = target.startsWith('#') ? target : `#${target}`;
  });
  button.addEventListener('pointerdown', (event) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    pointerId = event.pointerId;
    pointerStartX = event.clientX;
    pointerStartY = event.clientY;
    swipedUp = false;
    try { button.setPointerCapture?.(event.pointerId); } catch {}
    try { pmHaptic(8); } catch {}
  });
  button.addEventListener('pointerup', (event) => {
    if (pointerId !== event.pointerId) return;
    const deltaX = event.clientX - pointerStartX;
    const deltaY = event.clientY - pointerStartY;
    pointerId = null;
    try { button.releasePointerCapture?.(event.pointerId); } catch {}
    if (deltaY <= -36 && Math.abs(deltaY) > Math.abs(deltaX)) {
      swipedUp = true;
      event.preventDefault();
      clearTimeout(Number(button.dataset.pmCompletionTimer || 0));
      button.classList.add('is-dismissing-up');
      setTimeout(() => button.remove(), 180);
    }
  });
  button.addEventListener('pointercancel', (event) => {
    if (pointerId !== event.pointerId) return;
    pointerId = null;
    try { button.releasePointerCapture?.(event.pointerId); } catch {}
  });
  host.appendChild(button);
  button.dataset.pmCompletionTimer = String(setTimeout(dismiss, 8000));
}

function _mobileCompletionRoute(msg = {}) {
  const teamId = String(msg.teamId || msg.task?.teamId || '').trim();
  const agentId = String(msg.agentId || msg.task?.agentId || '').trim();
  const taskId = String(msg.taskId || msg.task?.id || '').trim();
  const sessionId = String(msg.sessionId || msg.spawnerSessionId || msg.originSessionId || '').trim();
  if (teamId) return `#mobile/teams/${encodeURIComponent(teamId)}`;
  if (agentId) return `#mobile/subagents/${encodeURIComponent(agentId)}`;
  if (taskId) return `#mobile/tasks/${encodeURIComponent(taskId)}`;
  return sessionId ? `#mobile/chat/${encodeURIComponent(sessionId)}` : '#mobile/chat';
}

if (!window.__pmMobileCompletionToastBridgeInstalled) {
  window.__pmMobileCompletionToastBridgeInstalled = true;
  wsEventBus.on('task_notification', (msg = {}) => {
    _showMobileCompletionToast({
      key: `task:${msg.taskId || ''}:${msg.status || 'complete'}:${msg.message || ''}`,
      title: ['needs_assistance', 'awaiting_user_input'].includes(msg.status) ? 'Task needs you' : String(msg.status || '').toLowerCase() === 'failed' ? 'Task failed' : 'Task complete',
      summary: msg.message || msg.taskTitle || 'A task finished.',
      route: _mobileCompletionRoute(msg),
    });
  });
  wsEventBus.on('bg_agent_done', (msg = {}) => {
    _showMobileCompletionToast({
      key: `background:${msg.bgId || ''}:${msg.state || 'completed'}`,
      title: String(msg.state || '').toLowerCase() === 'failed' ? 'Background agent failed' : 'Background agent finished',
      summary: msg.result || msg.error || msg.taskPrompt || msg.task || 'A background agent completed its work.',
      route: _mobileCompletionRoute(msg),
    });
  });
  // Every device (and a WS frame that beats the POST response) splits the
  // turn at the server's steer boundary; _appendMobileQueuedSteerTurn dedupes
  // by the durable messageId so the originating phone never splits twice.
  wsEventBus.on('chat_steer', (msg = {}) => {
    const sid = String(msg.sessionId || '').trim();
    const text = String(msg.displayMessage || msg.message || '').trim();
    if (!sid || !text || !msg.messageId || !Array.isArray(__pmChat.threads?.[sid])) return;
    // A restart can clear the local busy marker while the recovered runtime
    // waits on an agent. The accepted server steer is authoritative.
    try { _appendMobileQueuedSteerTurn(sid, text, msg); } catch (err) { console.warn('[mobile chat] steer split failed:', err); }
  });
  wsEventBus.on('main_chat_stream_event', (msg = {}) => {
    if (String(msg.event || '') !== 'final') return;
    const sessionId = String(msg.sessionId || '').trim();
    const onSameOpenChat = sessionId && sessionId === String(__pmChat.activeSessionId || '').trim()
      && /^#mobile\/chat(?:\/|$)/.test(String(location.hash || ''));
    if (onSameOpenChat) return;
    _showMobileCompletionToast({
      key: `chat:${sessionId}:${msg.streamId || ''}`,
      title: 'Response ready',
      summary: msg.data?.text || msg.text || 'Prometheus finished responding.',
      route: _mobileCompletionRoute(msg),
    });
  });
  wsEventBus.on('delivery_notification', (msg = {}) => {
    _showMobileCompletionToast({
      key: `delivery:${msg.batchId || msg.attachmentPath || msg.text || ''}`,
      title: 'New delivery',
      summary: msg.text || msg.caption || msg.fileName || 'Prometheus sent an update.',
      route: _mobileCompletionRoute(msg),
    });
  });
  // Reminder timers post without a model turn, so nothing streams: say it here.
  wsEventBus.on('timer_done', (msg = {}) => {
    if (String(msg.delivery || '') !== 'notify') return;
    _showMobileCompletionToast({
      key: `timer:${msg.timerId || msg.timer?.id || ''}`,
      title: 'Reminder',
      summary: msg.timer?.instruction || msg.result || 'Reminder',
      route: _mobileCompletionRoute(msg),
    });
  });
  wsEventBus.on('session_notification', (msg = {}) => {
    if (!['schedule', 'hot_restart', 'dev_apply'].includes(String(msg.source || ''))) return;
    _showMobileCompletionToast({
      key: `session:${msg.notificationId || `${msg.source}:${msg.sessionId}`}`,
      title: msg.source === 'schedule' ? 'Scheduled work finished' : 'Prometheus update',
      summary: msg.message || msg.text || 'An automated update is ready.',
      route: _mobileCompletionRoute(msg),
    });
  });
}

export function notifyMobileModelChanged(evt = {}, { sessionId = '' } = {}) {
  const type = String(evt?.type || '').trim();
  if (type !== 'model_switched' && type !== 'main_model_changed') return null;
  const rawModelRef = String(evt.modelRef || '').trim();
  const rawProvider = String(evt.provider || evt.providerId || '').trim();
  const rawModel = String(evt.model || '').trim();
  const slashIdx = rawModelRef.indexOf('/');
  const provider = rawProvider || (slashIdx > 0 ? rawModelRef.slice(0, slashIdx) : '');
  const model = rawModel || (slashIdx > 0 ? rawModelRef.slice(slashIdx + 1) : rawModelRef);
  const detail = {
    provider,
    providerId: provider,
    model,
    modelRef: rawModelRef || (provider && model ? `${provider}/${model}` : model),
    reason: String(evt.reason || '').trim(),
    tier: String(evt.tier || '').trim(),
    source: String(evt.source || '').trim(),
    reasoningEffort: String(evt.reasoningEffort || evt.reasoning_effort || '').trim(),
    sourceEventType: type,
    sessionId: String(sessionId || evt.sessionId || '').trim(),
    at: Date.now(),
  };
  try { window.__pmLastModelChange = detail; } catch {}
  try { window.dispatchEvent(new CustomEvent('pm-model-changed', { detail })); } catch {}
  try { console.info('[mobile model] live model change', detail); } catch {}
  return detail;
}
