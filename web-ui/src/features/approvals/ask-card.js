// The one card Prometheus uses to ask for something: a title, at most one line,
// the exact thing being agreed to, and two buttons. Everything else sits under More.
// Desktop and mobile share this markup; styles/ask-card.css owns the look.

const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const askEsc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ENTITIES[c]);

const svg = (body) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${body}</svg>`;
export const ASK_ICONS = Object.freeze({
  close: svg('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>'),
  down: svg('<path d="m6 9 6 6 6-6"/>'),
  prev: svg('<path d="m15 18-6-6 6-6"/>'),
  next: svg('<path d="m9 18 6-6-6-6"/>'),
  check: svg('<path d="m5 12.5 4.5 4.5L19 7.5"/>'),
  eye: svg('<path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>'),
  pencil: svg('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>'),
});

/** The same icon for cards built from live nodes. */
export function askIconNode(name) {
  const holder = document.createElement('span');
  holder.innerHTML = ASK_ICONS[name];
  return holder.firstChild;
}

// Which cards have More open. Kept outside the DOM so a stream repaint does not close it.
const openCards = new Set();
export const isAskOpen = (id) => openCards.has(String(id || ''));

/** A button. `attrs` is trusted markup from the caller; labels are escaped here. */
export function askButton(button, kind) {
  if (!button) return '';
  return `<button type="button" class="ask-btn ask-${kind}${button.danger ? ' ask-danger' : ''}${button.waiting ? ' is-waiting' : ''}" ${button.attrs || ''}>${askEsc(button.label)}</button>`;
}

export function askMoreButton(id) {
  return `<button type="button" class="ask-more" data-ask-more="${askEsc(id)}" aria-expanded="${isAskOpen(id)}">More${ASK_ICONS.down}</button>`;
}

/** `rows` are [label, value]; a row without a label spans the card. `actions` are quiet buttons. */
export function askExtra(id, { rows = [], actions = [], html = '' } = {}) {
  return `<div class="ask-extra" data-ask-extra${isAskOpen(id) ? '' : ' hidden'}>${rows.map(([label, value]) => (label
    ? `<div class="ask-row"><span>${askEsc(label)}</span><div>${askEsc(value)}</div></div>`
    : `<div class="ask-row"><div>${askEsc(value)}</div></div>`)).join('')}${html}${actions.map((action) => `<button type="button" class="ask-line" ${action.attrs || ''}>${askEsc(action.label)}</button>`).join('')}</div>`;
}

/**
 * card: { id, title, note, code, quote, big, body, count, rows, actions, moreHtml, write, deny, allow, attrs, className }
 * `body`, `write`, `moreHtml` and every `attrs` are trusted markup. Everything else is escaped.
 */
export function renderAskCard(card) {
  const { id, rows = [], actions = [], moreHtml = '' } = card;
  const hasMore = rows.length || actions.length || moreHtml;
  return `<section class="ask-card ${card.className || ''}" role="group" aria-label="${askEsc(card.title)}" ${card.attrs || ''}>`
    + `<header class="ask-head"><div class="ask-title">${askEsc(card.title)}</div>${card.count ? `<span class="ask-count">${askEsc(card.count)}</span>` : ''}${hasMore ? askMoreButton(id) : ''}</header>`
    + (card.note ? `<div class="ask-note">${askEsc(card.note)}</div>` : '')
    + (card.code ? `<pre class="ask-code">${askEsc(card.code)}</pre>` : '')
    + (card.quote ? `<blockquote class="ask-code ask-quote">${askEsc(card.quote)}</blockquote>` : '')
    + (card.big ? `<div class="ask-big">${askEsc(card.big)}</div>` : '')
    + (card.body || '')
    + (hasMore ? askExtra(id, { rows, actions, html: moreHtml }) : '')
    + `<footer class="ask-foot">${card.write || ''}${askButton(card.deny, 'no')}${askButton(card.allow, 'yes')}</footer></section>`;
}

if (typeof document !== 'undefined' && !globalThis.__promAskMore) {
  globalThis.__promAskMore = true;
  document.addEventListener('click', (event) => {
    const button = event.target?.closest?.('[data-ask-more]');
    const extra = button?.closest('.ask-card')?.querySelector('[data-ask-extra]');
    if (!extra) return;
    const id = button.dataset.askMore;
    const open = extra.hidden;
    openCards[open ? 'add' : 'delete'](id);
    extra.hidden = !open;
    button.setAttribute('aria-expanded', String(open));
  });
}

/**
 * Puts one docked card in `host`, or empties it. An unchanged card keeps its DOM so focus and
 * More survive stream repaints, and only a different card plays the entrance.
 */
export function paintAskHost(host, id, markup) {
  if (host.__askMarkup === markup && host.firstElementChild) return false;
  // A revision being typed inside this card is never replaced underneath the owner.
  if (host.__askId === id && host.contains(document.activeElement) && document.activeElement.matches('textarea')) return false;
  host.classList.toggle('ask-enter', host.__askId !== id);
  host.__askId = id;
  host.__askMarkup = markup;
  host.innerHTML = markup;
  return true;
}
