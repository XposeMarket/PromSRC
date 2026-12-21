// Desktop sidebar UI for the thread attention model: snooze actions, the
// attention strip, compact Working rows, send-and-go-next and Ctrl+Z undo.
// Kept out of the desktop entry bundle; the bootstrap passes in what it owns.
import { attentionCountLabel, pickNextAttention, showUndoToast, runLastUndo, hasPendingUndo } from './thread-attention.js';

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

function createAttentionStrip(pinned) {
  const strip = document.createElement('div');
  strip.id = strip.className = 'sidebar-attention-strip';
  pinned.before(strip);
  for (const key of ['needs', 'ready', 'working']) createGroupButton(strip, key);
  new ResizeObserver(() => {
    if (!strip.offsetWidth) strip.querySelector(':popover-open')?.hidePopover();
  }).observe(strip);
  return strip;
}

function createGroupButton(strip, key) {
  const button = document.createElement('button');
  button.type = 'button';
  button.dataset.group = key;
  const menu = document.createElement('div');
  menu.className = 'prom-tab-menu attn-menu';
  menu.popover = 'auto';
  button.popoverTargetElement = menu;
  strip.append(button, menu);
  menu.addEventListener('beforetoggle', (event) => {
    if (event.newState !== 'open') return;
    const r = strip.getBoundingClientRect();
    const above = r.top > innerHeight - r.bottom;
    menu.style.top = above ? 'auto' : `${r.bottom + 4}px`;
    menu.style.bottom = above ? `${innerHeight - r.top + 4}px` : 'auto';
    menu.style.left = `${r.left}px`;
    menu.style.width = `${r.width}px`;
    menu.style.maxHeight = `${Math.min(420, (above ? r.top : innerHeight - r.bottom) - 12)}px`;
  });

}

let markingRead = false;
async function markAllRead(entries) {
  if (markingRead) return;
  markingRead = true;
  const snapshot = entries.map(({ session }) => ({ id: session.id, readAt: Number(session.lastAssistantAt || session.lastMessageAt) }));
  let failed = 0;
  try {
    for (const { id, readAt } of snapshot) {
      const chat = ctx.sessionById(id);
      if (!chat?.unread || chat.needsYou || chat.snoozed || ctx.isWorking(chat)) continue;
      try {
        if (!(readAt > 0)) throw new Error('Missing timestamp');
        const response = await fetch(`/api/sessions/${encodeURIComponent(id)}/mobile-read`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ readAt }),
        });
        const summary = (await response.json()).session;
        if (!response.ok || !(summary?.mobileLastReadAt >= readAt)) throw new Error('Read not confirmed');
        chat.readAt = Math.max(chat.readAt || 0, readAt);
        chat.unread = Math.max(chat.lastAssistantAt || 0, summary.lastAssistantAt || 0) > chat.readAt;
      } catch { failed++; }
    }
  } finally {
    markingRead = false;
    ctx.render();
  }
  if (failed) ctx.toast('Could not mark all as read', `${failed} failed. Please try again.`, 'error');
}

export function renderAttentionStrip(groups) {
  if (!groups.needs.length && !groups.ready.length && !groups.working.length) return hideAttentionStrip();
  const pinned = document.getElementById('sidebar-pinned-section');
  if (!pinned) return;
  const strip = document.getElementById('sidebar-attention-strip') || createAttentionStrip(pinned);
  strip.hidden = false;
  for (const button of strip.querySelectorAll(':scope > button')) {
    const key = button.dataset.group;
    const entries = groups[key];
    const menu = button.popoverTargetElement;
    button.hidden = !entries.length;
    if (button.hidden) { menu.hidePopover(); continue; }
    const label = attentionCountLabel(key, entries.length);
    if (button.textContent !== label) button.textContent = label;
    menu.setAttribute('aria-label', label);
    const action = key === 'ready' ? '<button type="button" class="prom-tab-menu-item attn-read-all">Mark all as read</button>' : '';
    ctx.setHtml(menu, action + entries.map(({ session }) => {
      const title = ctx.escHtml(String(session.title || '').trim() || 'New chat');
      return `<button type="button" class="prom-tab-menu-item${session.id === window.activeChatSessionId ? ' is-active' : ''}" data-attention-id="${ctx.escHtml(session.id)}" title="${title}">${title}</button>`;
    }).join(''));
    menu.onclick = (event) => {
      const item = event.target.closest('.prom-tab-menu-item');
      if (!item) return;
      menu.hidePopover();
      if (item.classList.contains('attn-read-all')) return void markAllRead(entries);
      openSessionEntry(entries.find(({ session }) => session.id === item.dataset.attentionId)?.session);
    };
  }
}

export function hideAttentionStrip() {
  const strip = document.getElementById('sidebar-attention-strip');
  if (!strip) return;
  strip.querySelector(':popover-open')?.hidePopover();
  strip.hidden = true;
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
