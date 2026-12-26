import { renderProviderLogo } from './provider-logo.js';
import { effortOptions, formatReasoningSelectorLabel, PERSISTENT_NOTE } from '../reasoning-capabilities.js';

// Shared across open panels, not written to the user's model configuration.
const stars = new Set();
const key = (provider, id) => JSON.stringify([provider, id]);
export const levelsFor = (provider, id) => effortOptions(provider, id, true).map(value => ({
  value, label: value ? formatReasoningSelectorLabel(value, provider, id) : 'Default',
}));
export function visibleModels(groups, tab, query, favorites = stars) {
  const q = query.trim().toLowerCase();
  return groups.flatMap(g => g.models.filter(m => q
    ? `${g.name} ${g.provider} ${m.id} ${m.label}`.toLowerCase().includes(q)
    : tab === '*' ? favorites.has(key(g.provider, m.id)) : g.provider === tab
  ).map(m => ({ ...m, group: g })));
}
function node(parent, tag, cls, text = '') {
  const el = document.createElement(tag);
  el.className = cls;
  el.textContent = text;
  parent.append(el);
  return el;
}
function button(parent, cls, text, label, action) {
  const el = node(parent, 'button', cls, text);
  el.type = 'button';
  el.title = label;
  el.setAttribute('aria-label', label);
  el.onclick = action;
  return el;
}
function logo(parent, group) {
  const mark = node(parent, 'span', 'ep-logo');
  mark.innerHTML = group.logo || renderProviderLogo(group.provider);
  parent.prepend(mark);
}
export function rail(parent, levels, value, commit, title = 'Reasoning effort') {
  if (levels.length < 2) return;
  const root = node(parent, 'div', 'ep-rail');
  const track = node(root, 'div', 'ep-track');
  levels.forEach(() => node(track, 'i', ''));
  const range = node(track, 'input', '');
  range.type = 'range'; range.min = '0'; range.max = String(levels.length - 1);
  range.setAttribute('aria-label', title);
  const labels = node(root, 'div', 'ep-labels');
  const controls = levels.map(({ label }, i) => button(labels, '', label, `${title}: ${label}`, () => { paint(i); apply(); }));
  // Settings swaps the rail for segmented buttons on phone. Keep the warning common to both.
  if (levels.some(l => l.value === 'persistent')) {
    node(parent.classList.contains('ep-inline') ? parent : root, 'div', 'ep-cost', `Persistent ∞: ${PERSISTENT_NOTE}`);
  }
  let start = Math.max(0, levels.findIndex(l => l.value === value));
  function paint(i) {
    range.value = String(i);
    range.setAttribute('aria-valuetext', levels[i].label);
    root.style.setProperty('--ep-progress', i / (levels.length - 1));
    controls.forEach((b, j) => b.setAttribute('aria-pressed', String(i === j)));
  }
  async function apply() {
    const next = +range.value;
    if (next === start) return;
    if (await commit(levels[next].value) === false) paint(start);
    else start = next;
  }
  // Keyboard steps only preview; pointer release or Enter commits.
  let dragging = false;
  range.oninput = () => paint(+range.value);
  range.onpointerdown = () => { dragging = true; };
  range.onpointerup = () => { if (dragging) { dragging = false; apply(); } };
  range.onchange = () => { if (dragging) { dragging = false; apply(); } };
  range.onblur = () => { if (dragging) { dragging = false; paint(start); } };
  range.onkeydown = e => { dragging = false; if (e.key === 'Enter') { e.preventDefault(); apply(); } };
  range.onpointercancel = () => { dragging = false; paint(start); };
  paint(start);
}

export function mountPicker(host, opts) {
  const { groups, current, close, same, reasoning, fast, account } = opts;
  const previous = host.querySelector('.ep-picker');
  const query = previous?.querySelector('input[type=search]')?.value || '';
  const oldTab = previous?.dataset.tab;
  const tabFocus = previous?.querySelector('.ep-tabs')?.contains(document.activeElement) ? document.activeElement.dataset.id : undefined;
  const root = document.createElement('div');
  root.className = 'ep-picker';
  host.replaceChildren(root);
  const search = node(root, 'label', 'ep-search');
  search.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/></svg>';
  const input = node(search, 'input', '');
  input.type = 'search'; input.placeholder = 'Search models…'; input.autocomplete = 'off'; input.value = query;
  input.setAttribute('aria-label', 'Search models');
  const tabs = node(root, 'div', 'ep-tabs');
  const list = node(root, 'div', 'ep-list');
  const selected = groups.find(g => g.provider === current.provider);
  let tab = oldTab === '*' || groups.some(g => g.provider === oldTab) ? oldTab : selected?.provider || groups[0]?.provider || '*';
  async function choose(next) {
    if (root.inert) return false;
    root.inert = true;
    try {
      await opts.pick(next);
      if (host.contains(root)) close();
      return true;
    } catch (err) {
      root.inert = false;
      const error = root.querySelector('.ep-error') || node(root, 'div', 'ep-error');
      error.setAttribute('role', 'alert'); error.textContent = err.message || 'Could not save selection';
      return false;
    }
  }
  function filter(id) { tab = id; input.value = ''; draw(); }
  const favorite = button(tabs, '', '★', 'Favorites', () => filter('*'));
  favorite.dataset.id = '*';
  for (const g of groups) {
    const b = button(tabs, '', g.provider === 'openai' ? 'API' : '', [g.name, g.note].filter(Boolean).join(' · '), () => filter(g.provider));
    b.dataset.id = g.provider; logo(b, g);
  }
  function draw() {
    root.dataset.tab = tab;
    for (const b of tabs.children) b.setAttribute('aria-pressed', String(!input.value.trim() && b.dataset.id === tab));
    list.replaceChildren();
    if (same && !input.value.trim()) {
      const b = button(list, 'ep-same sk-opt', same.label, same.label, () => choose({ provider: '', model: '' }));
      b.dataset.provider = ''; b.dataset.model = '';
      if (same.note) node(b, 'small', '', same.note);
      if (!current.provider) node(b, 'span', 'ep-check', '✓');
    }
    const rows = visibleModels(groups, tab, input.value);
    for (const { group, id, label, unavailable } of rows) {
      const { provider } = group;
      const active = current.provider === provider && current.model === id;
      const row = node(list, 'div', 'ep-row');
      const name = `${group.name}: ${label}`;
      const model = button(row, 'ep-model', '', name, () => choose({ provider, model: id }));
      model.dataset.provider = provider; model.dataset.model = id;
      logo(model, group);
      node(model, 'span', 'ep-title', label);
      if (provider === 'openai' && (tab === '*' || input.value)) node(model, 'small', '', 'API');
      if (active) node(model, 'span', 'ep-check', '✓');
      if (unavailable || group.disconnected) { model.disabled = true; node(row, 'small', '', 'Unavailable'); continue; }
      const meter = node(row, 'div', 'ep-meter');
      const levels = (opts.levels || levelsFor)(provider, id).filter(l => l.value);
      const hint = node(meter, 'span', 'ep-hint');
      const saved = active ? levels.findIndex(l => l.value === reasoning?.value) : -1;
      function preview(index, showing = true) {
        hint.textContent = showing && levels[index] ? `Preview: ${levels[index].label}` : '';
        bars.forEach((b, i) => b.classList.toggle('ep-lit', i <= index));
      }
      const bars = levels.map(({ value, label }, i) => {
        const b = button(meter, 'ep-bar', '', `${name}, ${label}`, () => choose({ provider, model: id, reasoning: value }));
        b.dataset.effort = value;
        node(b, 'i', '').style.height = `${5 + i * 2.5}px`;
        b.setAttribute('aria-pressed', String(i === saved));
        b.onmouseenter = b.onfocus = () => preview(i);
        b.onblur = b.onmouseleave = () => preview(saved, false);
        return b;
      });
      preview(saved, false);
      const k = key(provider, id);
      const star = button(meter, 'ep-star', stars.has(k) ? '★' : '☆', `Favorite ${name}`, () => {
        if (stars.has(k)) stars.delete(k); else stars.add(k);
        if (tab === '*') draw(); else { star.textContent = stars.has(k) ? '★' : '☆'; star.setAttribute('aria-pressed', String(stars.has(k))); }
      });
      star.setAttribute('aria-pressed', String(stars.has(k)));
    }
    if (!rows.length) node(list, 'div', 'ep-empty', tab === '*' && !input.value ? 'Star a model to keep it here.' : 'No matching models');
    list.scrollTop = 0;
    opts.place?.();
  }
  input.oninput = draw;
  root.onkeydown = e => {
    if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); close(); return; }
    if (e.target.type === 'range' || e.target.tagName === 'SELECT') return;
    const buttons = [...list.querySelectorAll('.ep-model:enabled,.ep-same')];
    if (e.key === 'Enter' && e.target === input && input.value.trim()) { e.preventDefault(); buttons[0]?.click(); }
    if (buttons.length && ['ArrowDown','ArrowUp'].includes(e.key)) {
      e.preventDefault(); const i = buttons.indexOf(e.target);
      buttons[(i + (e.key === 'ArrowDown' ? 1 : i < 0 ? 0 : -1) + buttons.length) % buttons.length].focus();
    }
  };
  if (reasoning?.options?.length > 1) {
    const title = node(root, 'div', 'ep-caption');
    if (selected) logo(title, selected);
    node(title, 'span', 'ep-title', opts.label || selected?.models.find(m => m.id === current.model)?.label || 'Provider default');
    node(title, 'span', '', 'Reasoning effort');
    rail(root, reasoning.options, reasoning.value, value => opts.onReasoning ? opts.onReasoning(value) : choose({ ...current, reasoning: value }));
  }
  const foot = node(root, 'div', 'ep-foot');
  if (fast?.supported) {
    const b = button(foot, '', 'ϟ  Fast', 'Fast mode · uses your allowance faster', () => {
      const enabled = b.getAttribute('aria-pressed') !== 'true';
      if (opts.onFast) { opts.onFast(enabled); b.setAttribute('aria-pressed', String(enabled)); }
      else choose({ ...current, speed: enabled ? 'fast' : 'standard' });
    });
    b.setAttribute('aria-pressed', String(fast.checked));
  }
  if (account?.options?.length > 1) {
    const select = node(foot, 'select', 'sk-select'); select.setAttribute('aria-label', 'Account');
    for (const o of account.options) select.add(new Option(o.label, o.value));
    select.value = account.value; select.onchange = () => opts.onAccount(select.value);
  }
  opts.extra?.(foot, root);
  draw();
  ([...tabs.children].find(b => b.dataset.id === tabFocus) || input).focus({ preventScroll: true });
  return root;
}

export const modes = [{ value: 'default', label: 'Default' }, { value: 'lite', label: 'Lite' }];
// The composer shield owns the existing write, response check and recovery.
export function permissionPreview(foot, root, shield, close) {
  if (!shield?.readMode) return;
  const access = button(foot, 'ep-access', 'Permissions  ⌃', 'Permissions', async () => {
    const old = root.querySelector('.ep-permissions');
    if (old) { old.remove(); return; }
    const panel = node(root, 'div', 'ep-permissions', 'App permissions');
    const track = node(panel, 'div', '');
    const note = node(panel, 'p', '', 'Loading…');
    try {
      const current = await shield.readMode();
      if (!panel.isConnected) return;
      if (!modes.some(m => m.value === current)) throw new Error();
      let selected = current;
      function preview(mode) {
        selected = mode;
        note.textContent = mode === 'lite' ? 'All chats: fewer prompts. Hard blocks still apply.' : 'All chats: ask before risky actions.';
        apply.disabled = selected === current;
        apply.textContent = `Apply ${mode === 'lite' ? 'Lite' : 'Default'} to all chats`;
      }
      const apply = button(panel, 'ep-review', '', 'Apply permissions to all chats', async () => {
        panel.inert = true;
        try {
          if (await shield.applyMode(selected)) { if (panel.isConnected) close(); return; }
        } catch { /* Unknown result: never retry a permission change automatically. */ }
        finally { panel.inert = false; }
        note.textContent = 'Change not confirmed. Reopen permissions to refresh.';
      });
      rail(track, modes, current, preview, 'Permissions'); preview(current);
    } catch { note.textContent = 'Could not read permissions. Open Settings → Security.'; }
  });
  access.setAttribute('aria-haspopup', 'dialog');
}
