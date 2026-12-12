// Desktop sidebar UI for the thread attention model: snooze actions, the
// attention strip, compact Working rows, send-and-go-next and Ctrl+Z undo.
// Kept out of the desktop entry bundle; the bootstrap passes in what it owns.
import { pickNextAttention, showUndoToast, runLastUndo, hasPendingUndo } from './thread-attention.js';

let ctx = {
  render: () => {},
  sessionById: () => null,
  settledSessions: () => [],
  candidates: () => [],
  isWorking: () => false,
  openSession: () => {},
  escHtml: (v) => String(v ?? ''),
  setHtml: (node, html) => { if (node) node.innerHTML = html; },
  hidePreview: () => {},
  toast: () => {},
};

export function configureAttentionUi(next) {
  ctx = { ...ctx, ...next };
}

function stop(event) {
  event?.preventDefault?.();
  event?.stopPropagation?.();
}

export function openSessionEntry(s) {
  if (!s?.id) return;
  const projectId = String(s.projectId || '').trim();
  if (projectId && typeof window.openProjectSession === 'function') window.openProjectSession(projectId, s.id);
  else ctx.openSession(s.id);
}

export function openNextAttention(event) {
  stop(event);
  const next = pickNextAttention(ctx.candidates(), window.activeChatSessionId, { isWorking: ctx.isWorking });
  if (next) openSessionEntry(next);
  else ctx.toast('All caught up', 'Nothing else needs you right now.', 'info', 2500);
  return next;
}

// Send the composer message, then jump straight to the next chat that needs you.
export async function sendAndGoNext() {
  const from = window.activeChatSessionId;
  if (!from || typeof window.sendChat !== 'function') return;
  const accepted = await new Promise((resolve) => {
    const options = { composerSessionId: from, onAccepted: (id) => resolve(id === from) };
    Promise.resolve().then(() => window.sendChat(null, options)).then(() => resolve(false), () => resolve(false));
  });
  if (!accepted || window.activeChatSessionId !== from) return;
  const next = pickNextAttention(ctx.candidates(), from, { isWorking: ctx.isWorking });
  if (next) openSessionEntry(next);
  else ctx.toast('Sent', 'Nothing else needs you right now.', 'info', 2500);
}

function applyServerAttention(sessionId, server) {
  if (!server) return;
  [ctx.sessionById(sessionId), ...(ctx.settledSessions() || []).filter((item) => String(item.id) === sessionId)].forEach((s) => {
    if (!s) return;
    Object.assign(s, {
      snoozed: server.snoozed === true,
      snooze: server.snooze || null,
      needsYou: server.needsYou === true,
      attentionReason: server.attentionReason || null,
      attentionKey: server.attentionKey || null,
      attentionAt: server.attentionAt || null,
    });
  });
}

async function postSnooze(sessionId, route, body) {
  const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.error || `HTTP ${response.status}`);
  return data.session;
}

export async function snoozeChatSession(id, event, until = null) {
  stop(event);
  const sessionId = String(id || '').trim();
  if (!sessionId) return;
  ctx.hidePreview();
  try {
    applyServerAttention(sessionId, (await postSnooze(sessionId, 'snooze', { until })) || { snoozed: true });
    ctx.render();
    showUndoToast(until ? 'Snoozed' : 'Snoozed until it needs you', () => unsnoozeChatSession(sessionId));
  } catch (error) {
    ctx.toast('Could not snooze chat', error?.message || 'Please try again.', 'error');
  }
}

export async function unsnoozeChatSession(id, event) {
  stop(event);
  const sessionId = String(id || '').trim();
  if (!sessionId) return;
  try {
    applyServerAttention(sessionId, (await postSnooze(sessionId, 'unsnooze')) || { snoozed: false });
    ctx.render();
  } catch (error) {
    ctx.toast('Could not wake chat', error?.message || 'Please try again.', 'error');
  }
}

const SNOOZE_ICON = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 5h6l-6 7h6"/><path d="M13 12h5l-5 7h5"/></svg>';

export function snoozeButtonHtml(s) {
  const awake = s?.snoozed !== true;
  const label = awake ? 'Snooze until it needs you' : 'Wake chat';
  return `<button class="chat-session-action-btn chat-snooze-btn${awake ? '' : ' active'}" type="button" onclick="${awake ? 'snoozeChatSession' : 'unsnoozeChatSession'}('${s.id}', event)" title="${label}" aria-label="${label}">${SNOOZE_ICON}</button>`;
}

export function renderWorkingRow(s) {
  const esc = ctx.escHtml;
  const title = String(s.title || 'New chat').trim() || 'New chat';
  const projectId = String(s.projectId || '').trim();
  const open = projectId ? `openProjectSession('${esc(projectId)}','${s.id}')` : `openSession('${s.id}')`;
  return `<div class="priority-working-row${s.id === window.activeChatSessionId ? ' active' : ''}" data-session-id="${esc(s.id)}" data-session-title="${esc(title)}" role="button" tabindex="0" onclick="if (consumeSidebarClick(event)) return; ${open}"><span class="attn-spinner" aria-hidden="true"></span><span class="priority-working-title">${esc(title)}</span></div>`;
}

export function renderAttentionStrip(groups) {
  const pinnedSection = document.getElementById('sidebar-pinned-section');
  let strip = document.getElementById('sidebar-attention-strip');
  if (!strip && pinnedSection?.parentElement) {
    strip = document.createElement('div');
    strip.id = 'sidebar-attention-strip';
    strip.className = 'sidebar-attention-strip';
    pinnedSection.parentElement.insertBefore(strip, pinnedSection);
  }
  if (!strip) return;
  const needs = groups.needs.length;
  const ready = groups.ready.length;
  const working = groups.working.length;
  if (!needs && !ready) {
    strip.hidden = true;
    return;
  }
  const lead = needs ? `<b>${needs} need${needs === 1 ? 's' : ''} you</b>` : `<b>${ready} ready</b>`;
  const rest = [needs && ready ? `${ready} ready` : '', working ? `${working} working` : ''].filter(Boolean).join(' · ');
  ctx.setHtml(strip, `<span class="attn-dot${needs ? '' : ' is-ready'}" aria-hidden="true"></span><span class="attn-strip-text">${lead}${rest ? ` · ${rest}` : ''}</span><button class="attn-strip-next" type="button" onclick="openNextAttention(event)" title="Open the next chat that needs you">Next →</button>`);
  strip.hidden = false;
}

export function hideAttentionStrip() {
  const strip = document.getElementById('sidebar-attention-strip');
  if (strip) strip.hidden = true;
}

let keysInstalled = false;
// Ctrl+Z undoes the last settle/snooze/unpin (outside text fields).
// Ctrl+Shift+Enter in the composer sends and jumps to the next chat that needs you.
export function installAttentionKeys() {
  if (keysInstalled || typeof document === 'undefined') return;
  keysInstalled = true;
  document.addEventListener('keydown', (event) => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
    if (!event.shiftKey && String(event.key).toLowerCase() === 'z') {
      if (event.target?.closest?.('input, textarea, select, [contenteditable="true"], .CodeMirror') || !hasPendingUndo()) return;
      event.preventDefault();
      void runLastUndo();
      return;
    }
    if (event.shiftKey && event.key === 'Enter' && event.target?.id === 'chat-input') {
      event.preventDefault();
      event.stopImmediatePropagation();
      void sendAndGoNext();
    }
  }, true);
}
