import { esc, icon } from '../../components/step-sheet.js';

export const choices = ['computer', 'laptop', 'tower', 'server', 'gamepad', 'house'];
const catalogs = new Map();
const refreshAt = new Map();
export function computerIcon(scope = '', id = 'home') {
  const name = catalogs.get(scope)?.icons?.[id || 'home'];
  return choices.includes(name) ? name : 'computer';
}
export function computerGlyph(scope = '', id = 'home') {
  return `<span data-icon-scope="${esc(scope)}" data-icon-device="${esc(id || 'home')}">${icon(computerIcon(scope, id))}</span>`;
}
export function rememberIcons(scope, data) {
  if (!data?.icons) return;
  const prior = catalogs.get(scope);
  const next = { icons: data.icons, multiple: Boolean(data.computers?.length ?? prior?.multiple) };
  if (JSON.stringify(prior) === JSON.stringify(next)) return;
  catalogs.set(scope, next);
  if (typeof document === 'undefined') return;
  for (const el of document.querySelectorAll('[data-icon-scope]')) {
    if (el.dataset.iconScope === scope) el.innerHTML = icon(computerIcon(scope, el.dataset.iconDevice));
  }
  document.dispatchEvent(new CustomEvent('computer-icons', { detail: { scope, multipleChanged: !!prior?.multiple !== next.multiple } }));
}
export async function refreshIcons(scope, request) {
  if (Date.now() < refreshAt.get(scope)) return;
  refreshAt.set(scope, Date.now() + 30000);
  try { rememberIcons(scope, await request('/api/computers/icons')); } catch { refreshAt.delete(scope); }
}
export function computerMark(item, scope = '', home = 'Home', multiple = false) {
  const id = item?.place?.computer || item?.executionDeviceId || item?.computer?.id;
  const worker = item?.place?.name || item?.computerName || (id ? 'Another computer' : '');
  if (!worker && !multiple && !catalogs.get(scope)?.multiple) return '';
  const label = worker ? `Saved on ${home} · Work on ${worker}` : home;
  const path = worker ? `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 8h12m-5-5 5 5-5 5"/></svg>${computerGlyph(scope, id || 'unknown')}` : '';
  return `<span role="button" tabindex="0" class="computer-mark" data-owner="${esc(home)}" data-worker="${esc(worker)}" aria-haspopup="dialog" aria-label="${esc(label)}" title="${esc(label)}">${computerGlyph(scope)}${path}</span>`;
}
function handleMark(event) {
  const mark = event.target.closest?.('.computer-mark');
  if (!mark || (event.type === 'keydown' && !['Enter', ' '].includes(event.key))) return;
  event.stopPropagation();
  if (event.type === 'pointerdown') return;
  event.preventDefault();
  const { owner, worker } = mark.dataset;
  const dialog = document.createElement('dialog');
  dialog.className = 'computer-detail';
  dialog.setAttribute('aria-label', 'Computer');
  dialog.innerHTML = `<strong>${esc(owner)}</strong>${worker ? `<small>Saved here</small><strong>${esc(worker)}</strong><small>Work runs here</small>` : ''}<button type="button">Done</button>`;
  dialog.onclick = e => { if (e.target === dialog || e.target.tagName === 'BUTTON') dialog.close(); };
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
}
if (typeof document !== 'undefined') {
  for (const name of ['pointerdown', 'click', 'keydown']) document.addEventListener(name, handleMark, true);
}
