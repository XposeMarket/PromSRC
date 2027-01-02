import { openConnectFlow } from './connect-flow.js';
import { ASK_ICONS, askEsc, renderAskCard } from '../approvals/ask-card.js';
import { askDockSlot } from '../approvals/ask-dock.js';

// Chat history keeps the attempt as it was when the agent asked, so the live state is read once.
const states = new Map();
const DISMISSED = 'prom:connect-cards:dismissed';
const dismissed = new Set((() => { try { return JSON.parse(localStorage.getItem(DISMISSED)) || []; } catch { return []; } })());
const DONE = new Set(['connected', 'cancelled']);

function card(attempt, docked = false) {
  const { id, serviceId } = attempt;
  const name = attempt.serviceName || serviceId;
  const signIn = /oauth/.test(attempt.plan?.strategy?.adapter || '') || attempt.requiredUserAction?.type === 'oauth';
  const mark = `data-connection-attempt="${askEsc(id)}" data-connection-service="${askEsc(serviceId)}"`;
  return renderAskCard({
    id: `connect:${id}`, title: `Connect ${name}?`, note: signIn ? 'You choose what to share.' : 'Your keys stay out of the chat.',
    body: '<p class="ask-error" role="status" data-connection-status></p>',
    deny: docked ? { label: 'Not now', attrs: `data-connection-later="${askEsc(id)}"` } : null,
    allow: { label: 'Connect', attrs: mark },
  });
}

/** Render metadata only. Credentials and authorization actions are fetched after a user tap. */
export function renderConnectionChatCards(message) {
  const list = key => Array.isArray(message?.[key]) ? message[key] : Array.isArray(message?.metadata?.[key]) ? message.metadata[key] : [];
  const seen = new Set();
  return [...list('artifacts'), ...list('richArtifacts')].filter(a => a?.type === 'connection_card').map(({ attempt }) => {
    if (!attempt?.id || !attempt.serviceId || seen.has(attempt.id)) return '';
    seen.add(attempt.id);
    const state = states.get(attempt.id) || attempt.state;
    if (state === 'cancelled') return '';
    if (state === 'connected') return `<div class="ask-receipt" role="status">${ASK_ICONS.check}<span>Connected</span><span class="ask-receipt-title">${askEsc(attempt.serviceName || attempt.serviceId)}</span></div>`;
    return `<div class="ask-box" data-connection-chat-card data-connection-name="${askEsc(attempt.serviceName || attempt.serviceId)}" data-connection-adapter="${askEsc(attempt.plan?.strategy?.adapter || attempt.requiredUserAction?.type || '')}">${card(attempt)}</div>`;
  }).join('');
}

/**
 * The newest unanswered setup sits with the message box like every other question. Once the
 * conversation moves on, or after "Not now", it stays in its message instead.
 */
function syncConnectionDock(fetchJson) {
  const slot = askDockSlot('connect');
  if (!slot) return;
  const box = [...document.querySelectorAll('[data-connection-chat-card]')].filter(node => !slot.contains(node)).at(-1);
  const button = box?.querySelector('[data-connection-attempt]');
  const id = button?.dataset.connectionAttempt || '';
  const answered = !box || [...document.querySelectorAll('.msg-shell.user, .pm-msg.from-user')]
    .some(row => box.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING);
  const waiting = id && !answered && !dismissed.has(id) && states.has(id) && !DONE.has(states.get(id));
  document.querySelectorAll('[data-connection-chat-card].is-docked').forEach(node => { if (node !== box || !waiting) node.classList.remove('is-docked'); });
  if (id && !answered && !dismissed.has(id) && !states.has(id)) {
    states.set(id, '');
    void fetchJson(`/api/connection-attempts/${encodeURIComponent(id)}`)
      .then(result => { states.set(id, String(result?.attempt?.state || 'cancelled')); syncConnectionDock(fetchJson); })
      .catch(() => { /* It stays in its message. */ });
  }
  if (!waiting || !states.get(id)) { if (slot.childElementCount) slot.replaceChildren(); return; }
  box.classList.add('is-docked');
  if (slot.dataset.attempt === id && slot.childElementCount) return;
  slot.dataset.attempt = id;
  slot.innerHTML = card({
    id, serviceId: button.dataset.connectionService, serviceName: box.dataset.connectionName, plan: { strategy: { adapter: box.dataset.connectionAdapter } },
  }, true);
  slot.onclick = event => {
    const later = event.target.closest('[data-connection-later]');
    if (later) {
      dismissed.add(id);
      try { localStorage.setItem(DISMISSED, JSON.stringify([...dismissed].slice(-50))); } catch { /* This visit only. */ }
      syncConnectionDock(fetchJson);
      return;
    }
    const connect = event.target.closest('[data-connection-attempt]');
    if (connect) void activateConnectionCard(connect, fetchJson);
  };
}

// Desktop chat rows are replaced by live/history renders. Delegate once rather than
// wiring detached buttons, and keep the same activation path as the mobile renderer.
export function installDesktopConnectionCards(host, fetchJson) {
  host.addEventListener('click', event => {
    const button = event.target?.closest?.('[data-desktop-plugin-card] [data-connection-attempt]');
    if (button) void activateConnectionCard(button, fetchJson);
  });
  globalThis.addEventListener?.('prometheus:chat-rendered', () => syncConnectionDock(fetchJson));
}

export function renderDesktopConnectionCard(attempt) {
  return `<div data-desktop-plugin-card>${renderConnectionChatCards({ artifacts: [{ type: 'connection_card', attempt }] })}</div>`;
}

export function wireConnectionChatCards(host, fetchJson) {
  host.querySelectorAll('[data-connection-chat-card] [data-connection-attempt]').forEach(button => {
    if (button.dataset.connectionWired) return;
    button.dataset.connectionWired = 'true';
    button.addEventListener('click', () => activateConnectionCard(button, fetchJson));
  });
  syncConnectionDock(fetchJson);
}

async function activateConnectionCard(button, fetchJson) {
  if (button.disabled) return;
  button.disabled = true;
  const { connectionAttempt: id, connectionService: serviceId } = button.dataset;
  const status = button.closest('.ask-card')?.querySelector('[data-connection-status]');
  if (status) status.textContent = '';
  try {
    await openConnectFlow(fetchJson, { serviceId, attemptId: id }, {
      onChanged: () => { states.delete(id); syncConnectionDock(fetchJson); },
    });
  } catch {
    if (status) status.textContent = 'Setup could not open. Try again from Plugins.';
  } finally { button.disabled = false; }
}
