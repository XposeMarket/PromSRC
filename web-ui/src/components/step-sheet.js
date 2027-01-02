// Rows and a sheet with short steps, one look for the desktop and the phone:
// a list of rows in one card, and a solid dialog that shows one step at a time.
// Used by the Computers page, New project and Move to another computer.
// Styles: styles/step-sheet.css.

export const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const ICONS = {
  computer: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
  tower: '<rect x="5" y="2" width="14" height="20" rx="2"/><path d="M9 6h6M9 10h6M12 18h.1"/>',
  server: '<rect x="2" y="3" width="20" height="7" rx="2"/><rect x="2" y="14" width="20" height="7" rx="2"/><path d="M6 6.5h.1M6 17.5h.1"/>',
  house: '<path d="M3 10l9-8 9 8v11h-6v-7H9v7H3z"/>',
  gamepad: '<path d="M8 6h8q4 0 5 6l1 5q0 5-6-1H8q-6 6-6 1l1-5q1-6 5-6zM6 11h4M8 9v4M15 12h.1M18 10h.1"/>',

  laptop: '<rect x="4" y="5" width="16" height="11" rx="1.5"/><path d="M2 19h20"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  back: '<path d="M15 6l-6 6 6 6"/>',
  go: '<path d="M9 6l6 6-6 6"/>',
  up: '<path d="M12 19V5M6 11l6-6 6 6"/>',
  to: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  down: '<path d="M6 9l6 6 6-6"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  more: '<circle cx="5" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="19" cy="12" r="1.3"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/>',
  scan: '<path d="M4 8V6a2 2 0 0 1 2-2h2M16 4h2a2 2 0 0 1 2 2v2M20 16v2a2 2 0 0 1-2 2h-2M8 20H6a2 2 0 0 1-2-2v-2M4 12h16"/>',
};
export const icon = (name) => `<svg class="step-ico${name === 'more' ? ' is-dots' : ''}" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name] || ''}</svg>`;

const attributes = (data = {}) => Object.entries(data).map(([key, value]) => ` data-${key}="${esc(value)}"`).join('');

/**
 * One row. With `go` its main part is a button carrying those data attributes.
 * `end` is trusted HTML on the right that stays outside that button. A `tone` puts a colored dot before the text.
 */
export function rowHtml({ icon: name = '', title, sub = '', tone = '', titleTone = '', mark = '', wrap = false, go = null, end = '', disabled = false, danger = false, chosen, open = Boolean(go) && chosen === undefined && !danger }) {
  const main = `${name ? `<span class="step-tile">${icon(name)}</span>` : ''}<span class="step-copy"><span class="step-title">${titleTone ? `<i class="step-dot is-${titleTone}"></i>` : ''}${esc(title)}</span>${sub ? `<span class="step-sub${wrap ? ' is-wrap' : ''}">${tone ? `<i class="step-dot is-${tone}"></i>` : ''}<span>${esc(sub)}</span></span>` : ''}</span>${mark ? `<small class="step-mark">${esc(mark)}</small>` : ''}${open ? icon('go') : chosen ? icon('check') : ''}`;
  return `<div class="step-row${danger ? ' is-danger' : ''}">${go
    ? `<button type="button" class="step-main"${attributes(go)}${disabled ? ' disabled' : ''}${chosen === undefined ? '' : ` aria-pressed="${Boolean(chosen)}"`}>${main}</button>` : `<div class="step-main">${main}</div>`}${end ? `<div class="step-end">${end}</div>` : ''}</div>`;
}
export const listHtml = (rows) => `<div class="step-list">${rows.filter(Boolean).join('')}</div>`;
export const buttonHtml = (label, data, kind = '', disabled = false) => `<button type="button" class="step-btn${kind ? ` is-${kind}` : ''}"${attributes(data)}${disabled ? ' disabled' : ''}>${esc(label)}</button>`;
export const iconButtonHtml = (name, label, data) => `<button type="button" class="step-icon-btn"${attributes(data)} aria-label="${esc(label)}" title="${esc(label)}">${icon(name)}</button>`;
export const switchHtml = (on, label, data, disabled = false) => `<button type="button" class="step-switch" role="switch" aria-checked="${Boolean(on)}" aria-label="${esc(label)}"${attributes(data)}${disabled ? ' disabled' : ''}><span></span></button>`;

/**
 * Opens the sheet. `show({ title, back, body, foot })` puts a step in it; `back` is what the back
 * button does. Returns { el, show, close, open }.
 */
export function openStepSheet({ onClose } = {}) {
  const before = document.activeElement;
  const layer = document.createElement('div');
  layer.className = 'step-layer';
  layer.innerHTML = `<section class="step-sheet" role="dialog" aria-modal="true" tabindex="-1">
    <header><button type="button" class="step-icon-btn" data-step-back aria-label="Back" title="Back">${icon('back')}</button><h2></h2>
      <button type="button" class="step-icon-btn" data-step-close aria-label="Close" title="Close">${icon('close')}</button></header>
    <div class="step-body"></div><footer></footer></section>`;
  const [sheet, title, body, foot, backButton] = ['.step-sheet', 'h2', '.step-body', 'footer', '[data-step-back]'].map((part) => layer.querySelector(part));
  let back = null;
  let open = true;
  const viewport = window.visualViewport;
  // Above the keyboard of a phone.
  const fit = () => layer.style.setProperty('--step-keyboard', `${viewport ? Math.max(0, Math.round(window.innerHeight - viewport.height - viewport.offsetTop)) : 0}px`);
  const close = () => {
    if (!open) return;
    open = false;
    document.removeEventListener('keydown', onKey, true);
    for (const name of ['resize', 'scroll']) viewport?.removeEventListener(name, fit);
    layer.remove();
    before?.focus?.({ preventScroll: true });
    onClose?.();
  };
  const onKey = (event) => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); return; }
    if (event.key !== 'Tab') return;
    const stops = [...sheet.querySelectorAll('button, input, select, summary')].filter((item) => !item.disabled && item.offsetParent);
    const edge = event.shiftKey ? stops[0] : stops.at(-1);
    if (stops.length && (document.activeElement === edge || !sheet.contains(document.activeElement))) { event.preventDefault(); (event.shiftKey ? stops.at(-1) : stops[0]).focus(); }
  };
  // The keyboard closes when a field loses focus, and the sheet moves under the finger. A tap still belongs to the button it began on.
  let began = null;
  layer.addEventListener('pointerdown', (event) => { began = { button: event.target.closest('button, summary'), x: event.clientX, y: event.clientY }; }, true);
  layer.addEventListener('click', (event) => {
    const { button, x, y } = began || {};
    began = null;
    if (!event.detail || !button?.isConnected || button.contains(event.target) || Math.hypot(event.clientX - x, event.clientY - y) > 12) return;
    event.preventDefault();
    event.stopPropagation();
    button.click();
  }, true);
  // Only a press that also began beside the sheet closes it, not a selection dragged out of a field.
  let outside = false;
  layer.addEventListener('pointerdown', (event) => { outside = event.target === layer; });
  layer.addEventListener('click', (event) => {
    if ((event.target === layer && outside) || event.target.closest('[data-step-close]')) close();
    else if (event.target.closest('[data-step-back]')) back?.();
  });
  document.addEventListener('keydown', onKey, true);
  for (const name of ['resize', 'scroll']) viewport?.addEventListener(name, fit);
  fit();
  document.body.append(layer);
  requestAnimationFrame(() => layer.classList.add('is-open'));
  return {
    el: sheet, close, get open() { return open; },
    show(step) {
      back = step.back || null;
      backButton.hidden = !back;
      title.textContent = step.title;
      sheet.setAttribute('aria-label', step.title);
      body.innerHTML = step.body;
      body.scrollTop = 0;
      foot.innerHTML = step.foot || '';
      foot.hidden = !step.foot;
      (step.focus && sheet.querySelector(step.focus) || sheet).focus({ preventScroll: true });
    },
  };
}
