// In-app browser site permissions, desktop UI (plans/inapp-browser-permissions/PLAN.md):
//  - the bar above the page when the tab on screen waits for an answer
//    ("cnn.com wants to use your camera": Allow this time / Always allow / Block);
//  - the "Site permissions" list in Settings > Browser (remembered answers, Remove).
// Both talk to /api/browser/site-permissions*. The page itself is a native view
// drawn over the stage, so the bar sits ABOVE the stage, never on top of it.
import { api } from '../../api.js';
import { escHtml as E } from '../../utils.js';

const KIND_LABELS = {
  camera: 'Camera', microphone: 'Microphone', geolocation: 'Location', notifications: 'Notifications',
  'clipboard-read': 'Read clipboard', midi: 'MIDI', midiSysex: 'MIDI (full control)', openExternal: 'Open other apps',
  'idle-detection': 'Idle detection', 'window-management': 'Window management', 'speaker-selection': 'Speakers',
};
export const sitePermissionKindLabel = (kind) => {
  const k = String(kind || '');
  if (k.startsWith('openExternal:')) return `Open ${k.slice(13)}: links`;
  return KIND_LABELS[k] || k;
};
const hostOf = (origin) => { try { return new URL(origin).host; } catch { return String(origin || ''); } };

async function answer(id, decision) {
  const data = await api('/api/browser/site-permissions/answer', { method: 'POST', body: JSON.stringify({ id, decision }) });
  if (data?.success === false) throw new Error(data?.error || 'Could not answer');
  return data;
}

/**
 * Shows (or removes) the bar for the tab on screen. `prompts` is the
 * desktop app's permissionPrompts for that tab. onLayout runs when the bar
 * appears or goes away, so the native page can be moved under it.
 */
export function renderSitePermissionBar(prompts, { onLayout } = {}) {
  const stage = document.getElementById('browser-canvas-frame-stage');
  const wrap = stage?.parentElement;
  if (!stage || !wrap) return;
  const list = Array.isArray(prompts) ? prompts.filter((p) => p && p.id) : [];
  let bar = document.getElementById('rp-permission-bar');
  if (!list.length) {
    if (bar) { bar.remove(); onLayout?.(); }
    return;
  }
  const first = list[0];
  const signature = list.map((p) => p.id).join(',');
  if (bar && bar.dataset.signature === signature) return;
  const created = !bar;
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'rp-permission-bar';
    bar.className = 'rp-permission-bar';
    bar.setAttribute('role', 'alertdialog');
    bar.addEventListener('click', async (event) => {
      const button = event.target.closest('[data-permission-answer]');
      if (!button || button.disabled) return;
      bar.querySelectorAll('button').forEach((b) => { b.disabled = true; });
      try {
        await answer(button.dataset.permissionId, button.dataset.permissionAnswer);
      } catch (error) {
        const status = bar.querySelector('.rp-permission-status');
        if (status) status.textContent = `Could not answer: ${error?.message || error}`;
        bar.querySelectorAll('button').forEach((b) => { b.disabled = false; });
      }
    });
    wrap.insertBefore(bar, stage);
  }
  bar.dataset.signature = signature;
  const host = hostOf(first.origin);
  const more = list.length > 1 ? ` <span class="rp-permission-more">+${list.length - 1} more</span>` : '';
  bar.setAttribute('aria-label', String(first.text || 'Site permission request'));
  bar.innerHTML = `<span class="rp-permission-text">${E(first.text || `${host} asks for a permission`)}${more}</span>`
    + '<span class="rp-permission-status" aria-live="polite"></span>'
    + `<span class="rp-permission-actions">`
    + `<button type="button" class="rp-permission-btn" data-permission-id="${E(first.id)}" data-permission-answer="allow">Allow this time</button>`
    + (first.canAlways === false ? '' : `<button type="button" class="rp-permission-btn" data-permission-id="${E(first.id)}" data-permission-answer="allow-always">Always allow on ${E(host)}</button>`)
    + `<button type="button" class="rp-permission-btn is-block" data-permission-id="${E(first.id)}" data-permission-answer="block">Block</button>`
    + '</span>';
  if (created) onLayout?.();
}

// --- Settings > Browser > Site permissions -------------------------------------

function listHtml(data) {
  const remembered = Array.isArray(data?.remembered) ? data.remembered : [];
  const pending = Array.isArray(data?.pending) ? data.pending : [];
  if (!data?.running) return '<div class="settings-row-hint">The in-app browser is not running right now. Remembered answers show here while the desktop app is open.</div>';
  const rows = remembered.map((r) => `<li class="settings-site-permission">
      <span class="settings-site-permission-site">${E(hostOf(r.origin))}</span>
      <span class="settings-site-permission-kind">${E(sitePermissionKindLabel(r.kind))}</span>
      <span class="settings-site-permission-decision ${r.decision === 'allow' ? 'is-allow' : 'is-block'}">${r.decision === 'allow' ? 'Allowed' : 'Blocked'}</span>
      <button type="button" class="settings-site-permission-remove" data-forget-partition="${E(r.partition)}" data-forget-origin="${E(r.origin)}" data-forget-kind="${E(r.kind)}" aria-label="Remove: ask ${E(hostOf(r.origin))} again">Remove</button>
    </li>`).join('');
  const waiting = pending.length ? `<div class="settings-row-hint">${pending.length} waiting for an answer (shown above the page and as a card in its chat).</div>` : '';
  return `${waiting}${rows ? `<ul class="settings-site-permission-list">${rows}</ul>` : '<div class="settings-row-hint">No remembered answers. Sites ask before using your camera, microphone, location, notifications or clipboard.</div>'}`;
}

/** Fills the Site permissions row's list and wires Remove. */
export async function mountSitePermissionsList(container) {
  if (!container) return;
  if (container.dataset.wired !== '1') {
    container.dataset.wired = '1';
    container.addEventListener('click', async (event) => {
      const button = event.target.closest('[data-forget-origin]');
      if (!button) return;
      button.disabled = true;
      try {
        await api('/api/browser/site-permissions/forget', { method: 'POST', body: JSON.stringify({
          partition: button.dataset.forgetPartition, origin: button.dataset.forgetOrigin, kind: button.dataset.forgetKind,
        }) });
      } catch {}
      await mountSitePermissionsList(container);
    });
  }
  try {
    container.innerHTML = listHtml(await api('/api/browser/site-permissions', { dedupe: false }));
  } catch (error) {
    container.innerHTML = `<div class="settings-row-hint">Could not read site permissions: ${E(error?.message || error)}</div>`;
  }
}
