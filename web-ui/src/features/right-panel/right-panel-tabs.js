// Right panel tabs: one strip for files, terminals, the browser, creative work
// and the New tab launcher (plans/in-app-terminal/DECISIONS.md). ChatPage still
// owns the File Canvas, the browser surface and creative mode; this module owns
// the non-file tabs (launcher, terminal, changes), the strip markup and which
// surface is in front. Each in-app browser page is its own tab here (there is no
// second tab row inside the browser). Desktop only: the phone keeps its own Canvas sheet.
import { api } from '../../api.js';
import { escHtml as E, showToast } from '../../utils.js';
import { attachTabOverflow } from '../tab-overflow.js';

const STORE_KEY = 'prom.rightPanelTabs.v1';
const MAX_SESSIONS = 40;
const STROKE = 'fill="none" stroke="currentColor" stroke-width="1.7"';
const PATHS = {
  term: `<rect x="2.5" y="4" width="19" height="16" rx="3" fill="currentColor" opacity=".22"/><rect x="2.5" y="4" width="19" height="16" rx="3" ${STROKE}/><path d="M7 9.5l3 2.5-3 2.5M12.5 15h4.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>`,
  globe: `<circle cx="12" cy="12" r="9.2" fill="currentColor" opacity=".22"/><circle cx="12" cy="12" r="9.2" ${STROKE}/><path d="M2.8 12h18.4M12 2.8c2.6 2.6 3.8 5.6 3.8 9.2s-1.2 6.6-3.8 9.2c-2.6-2.6-3.8-5.6-3.8-9.2S9.4 5.4 12 2.8z" fill="none" stroke="currentColor" stroke-width="1.6"/>`,
  folder: `<path d="M3 7.5A2.5 2.5 0 015.5 5h3.6l2 2.2h7.4A2.5 2.5 0 0121 9.7v7.8a2.5 2.5 0 01-2.5 2.5h-13A2.5 2.5 0 013 17.5z" fill="currentColor" opacity=".22"/><path d="M3 7.5A2.5 2.5 0 015.5 5h3.6l2 2.2h7.4A2.5 2.5 0 0121 9.7v7.8a2.5 2.5 0 01-2.5 2.5h-13A2.5 2.5 0 013 17.5z" ${STROKE} stroke-linejoin="round"/><path d="M3 10.5h18" stroke="currentColor" stroke-width="1.6"/>`,
  diff: `<rect x="4" y="2.8" width="16" height="18.4" rx="3" fill="currentColor" opacity=".22"/><rect x="4" y="2.8" width="16" height="18.4" rx="3" ${STROKE}/><path d="M12 6.8v5M9.5 9.3h5M9.5 16.2h5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>`,
  image: `<rect x="2.8" y="4" width="18.4" height="16" rx="3" fill="currentColor" opacity=".22"/><rect x="2.8" y="4" width="18.4" height="16" rx="3" ${STROKE}/><circle cx="8.5" cy="9.3" r="1.8" fill="currentColor"/><path d="M3.5 17.5l5-4.5 3.6 3 3.4-3.2 5.2 4.7" ${STROKE} stroke-linejoin="round"/>`,
  video: `<rect x="2.8" y="8" width="18.4" height="12.2" rx="2.6" fill="currentColor" opacity=".22"/><rect x="2.8" y="8" width="18.4" height="12.2" rx="2.6" ${STROKE}/><path d="M3.2 8l1.4-3.6 16 0 .6 3.6M8 4.4L9.6 8M13.3 4.4L14.9 8" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M10.4 11.4v5.4l4.3-2.7z" fill="currentColor"/>`,
  gh: '<path fill="currentColor" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/>',
  file: `<path d="M6.5 2.8h7l4.7 4.7v11.2a2.5 2.5 0 01-2.5 2.5H6.5A2.5 2.5 0 014 18.7V5.3a2.5 2.5 0 012.5-2.5z" fill="currentColor" opacity=".22"/><path d="M6.5 2.8h7l4.7 4.7v11.2a2.5 2.5 0 01-2.5 2.5H6.5A2.5 2.5 0 014 18.7V5.3a2.5 2.5 0 012.5-2.5zM13.5 2.8v4.7h4.7" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/>`,
  search: '<circle cx="11" cy="11" r="6.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M16 16l4 4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
  plus: '<path d="M12 5v14M5 12h14" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
  x: '<path d="M7 7l10 10M17 7L7 17" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
  trash: '<path d="M5 7h14M10 7V5h4v2M7 7l1 12.5h8L17 7" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>',
  stop: '<rect x="6.5" y="6.5" width="11" height="11" rx="2.5" fill="currentColor"/>',
};

export function rpIcon(name, cls = 'rp-i') {
  return `<svg class="${cls}" viewBox="${name === 'gh' ? '0 0 16 16' : '0 0 24 24'}" aria-hidden="true">${PATHS[name] || ''}</svg>`;
}

export const isLiveRun = (run) => ['starting', 'running', 'exiting'].includes(String(run?.state || ''));

function ago(value) {
  const at = typeof value === 'number' ? value : Date.parse(value || '');
  if (!Number.isFinite(at) || at <= 0) return '';
  const minutes = Math.max(0, Math.round((Date.now() - at) / 60000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 24 ? `${hours} h ago` : `${Math.round(hours / 24)} d ago`;
}

const FILE_EXT = /\.(?:[cm]?[jt]sx?|json|md|css|s[ac]ss|html?|py|txt|ya?ml|ps1|sh|lock|png|jpe?g|gif|svg|webp|toml|xml|csv|log)$/i;
/** A typed URL (or bare host) the launcher should open in the browser, else ''. */
export function launcherUrl(query) {
  const value = String(query || '').trim();
  if (!value || /\s/.test(value)) return '';
  if (/^https?:\/\//i.test(value)) return value;
  if (/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(value)) return `http://${value}`;
  if (FILE_EXT.test(value.replace(/[?#].*$/, ''))) return '';
  if (/^[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}(?::\d+)?(?:[/?#]\S*)?$/i.test(value)) return `https://${value}`;
  return '';
}

/** First local dev-server URL a running process printed, e.g. http://localhost:5173/. */
export function devServerFrom(processes) {
  for (const run of Array.isArray(processes) ? processes : []) {
    if (!isLiveRun(run)) continue;
    const match = String(run.outputPreview || '').match(/https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0):\d+[^\s'"`<>)\]]*/i);
    if (!match) continue;
    const url = match[0].replace('0.0.0.0', 'localhost').replace(/[.,;:]+$/, '');
    try { return { url, host: new URL(url).host }; } catch { /* keep looking */ }
  }
  return null;
}

function loadStore() {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORE_KEY) || '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function createRightPanelTabs(deps) {
  const store = loadStore();
  const views = new Map();
  const W = window;
  let stripEl = null;
  let lastSid = '';
  let lastSurface = 'files';
  let lastSaved = '';
  let launcherSuggestions = [];
  let searchRows = [];
  let searchTimer = null;
  let browserSig = '';

  const sid = () => String(deps.sessionId?.() || W.activeChatSessionId || W.agentSessionId || '').trim();
  const newId = () => `rpt_${Math.random().toString(36).slice(2, 10)}`;
  const surfaceHost = () => document.getElementById('rp-tab-surface');
  const refresh = () => W.canvasRenderTabs?.();
  function state(id = sid()) {
    const key = id || '_draft';
    if (!store[key] || !Array.isArray(store[key].tabs)) store[key] = { tabs: [], activeId: null };
    return store[key];
  }
  const findTab = (id, st = state()) => (id ? st.tabs.find((tab) => tab.id === id) || null : null);
  function persist() {
    const entry = state();
    entry.at = Date.now();
    const keys = Object.keys(store).sort((a, b) => (store[b].at || 0) - (store[a].at || 0)).slice(0, MAX_SESSIONS);
    const out = {};
    for (const key of keys) {
      const { tabs, activeId, at, browserDismissed } = store[key];
      out[key] = {
        tabs: tabs.filter((tab) => tab.kind !== 'terminal' || tab.runId)
          .map(({ id, kind, runId, title, owner }) => ({ id, kind, runId, title, owner })),
        activeId, at, browserDismissed,
      };
    }
    const json = JSON.stringify(out);
    if (json === lastSaved) return;
    lastSaved = json;
    try { localStorage.setItem(STORE_KEY, json); } catch { /* storage full: tabs are a convenience */ }
  }
  function safeCtx() {
    try {
      const ctx = deps.chatContext?.() || {};
      return { root: ctx.root || '', edits: ctx.edits || [], prs: ctx.prs || [], processes: ctx.processes || [] };
    } catch {
      return { root: '', edits: [], prs: [], processes: [] };
    }
  }
  const nothingOpen = (st) => !deps.fileTabs().length && !st.tabs.length && !deps.browserActive() && !deps.creativeMode();
  function ensureCanvasOpen() {
    if (!deps.isCanvasOpen()) W.toggleCanvas?.(true);
  }
  async function leaveTakeovers() {
    if (deps.creativeMode()) { try { await W.exitCreativeModeFromUI?.(); } catch { /* stays in creative */ } }
    if (deps.browserActive()) W.showCanvasFilesSurface?.();
  }
  function removeTab(id, st = state()) {
    const index = st.tabs.findIndex((tab) => tab.id === id);
    if (index >= 0) st.tabs.splice(index, 1);
    if (st.activeId === id) st.activeId = null;
  }

  // ── Strip ────────────────────────────────────────────────────────────────
  function tabHtml({ id, kind, title, icon = '', iconCls = '', active = false, extra = '', tip = '', cls = '' }) {
    return `<div class="canvas-tab rp-tab${active ? ' active' : ''}${cls ? ` ${cls}` : ''}" role="tab" tabindex="${active ? 0 : -1}" aria-selected="${active}" data-rp-tab="${E(id)}" data-rp-kind="${kind}" title="${E(tip || title)}">`
      + `${icon ? `<span class="rp-tab-ic ${iconCls}">${icon}</span>` : ''}<span class="t">${E(title)}</span>${extra}`
      + `<button type="button" class="canvas-tab-close rp-tab-x" data-rp-close="${E(id)}" data-rp-kind="${kind}" title="Close" aria-label="Close ${E(title)}">${rpIcon('x')}</button></div>`;
  }
  function fileTabHtml(tab, active) {
    const tip = `${tab.externalChanged ? 'Changed outside Canvas · ' : ''}${tab.diskPath || tab.name}`;
    const cls = [tab.dirty ? 'canvas-tab-dirty' : '', tab.externalChanged ? 'canvas-tab-external' : ''].filter(Boolean).join(' ');
    return tabHtml({ id: tab.id, kind: 'file', title: tab.name, icon: rpIcon('file'), iconCls: 'is-file', active, tip, cls,
      extra: tab.dirty ? '<span class="rp-dirty" aria-label="Unsaved changes"></span>' : '' });
  }
  function terminalTabHtml(tab, active) {
    const record = views.get(tab.id)?.view?.record;
    const user = (record?.owner || tab.owner) === 'user';
    const live = record ? isLiveRun(record) : !!tab.runId;
    const title = record?.title || tab.title || (tab.runId ? 'Terminal' : 'Starting terminal…');
    // Owner is shown by the icon, not a text badge: your terminals use the plain icon,
    // Prom's use the accent color (a pulsing dot while running). Tooltip names the owner.
    const icon = !user && live ? '<span class="rp-dot" aria-label="Running"></span>' : rpIcon('term');
    return tabHtml({ id: tab.id, kind: 'terminal', title, icon, iconCls: `is-term${user ? '' : ' is-prom'}${live ? '' : ' is-ended'}`, active,
      tip: [title, user ? 'Your terminal' : 'Started by Prom', record?.cwd].filter(Boolean).join(' · ') });
  }
  // In-app browser pages ({ tabs, activeId } from deps.browserTabs) each get a
  // tab where the browser entry sits. Without them (stream/remote providers) the
  // single Browser tab stays.
  const browserPages = () => { const pages = deps.browserTabs?.(); return pages?.tabs?.length ? pages : null; };
  const sigOf = (pages) => (pages ? JSON.stringify([pages.activeId, pages.tabs.map((p) => [p.id, p.title, p.url, p.loading, !!p.asleep])]) : '');
  const activePageId = (pages) => pages.activeId || pages.tabs.find((page) => page.active)?.id || '';
  function pageTitle(page) {
    const url = String(page.url || '');
    if (!url || url === 'about:blank') return 'New tab';
    if (page.title && page.title !== 'New Tab') return page.title;
    try { return new URL(url).host || url; } catch { return url; }
  }
  function browserTabsHtml(tab, surface, browserLive) {
    const pages = browserPages();
    if (!pages) {
      return tabHtml({ id: tab.id, kind: 'browser', title: 'Browser', icon: rpIcon('globe'), iconCls: 'is-web', active: surface === 'browser',
        extra: browserLive ? '<span class="rp-dot" aria-label="Browser active"></span>' : '' });
    }
    const activeId = activePageId(pages);
    // A sleeping tab (unloaded to save memory) is dimmed and reloads when opened.
    return pages.tabs.map((page) => tabHtml({ id: page.id, kind: 'page', title: pageTitle(page), iconCls: 'is-web',
      tip: page.asleep ? `${page.url} · Asleep to save memory. Reloads when opened.` : page.url, cls: page.asleep ? 'is-asleep' : '',
      icon: page.loading ? '<span class="rp-dot is-loading" aria-label="Loading"></span>' : rpIcon('globe'),
      active: surface === 'browser' && page.id === activeId })).join('');
  }
  function specialTabHtml(tab, active, surface, browserLive) {
    if (tab.kind === 'terminal') return terminalTabHtml(tab, active);
    if (tab.kind === 'changes') return tabHtml({ id: tab.id, kind: 'changes', title: 'Changes', icon: rpIcon('diff'), iconCls: 'is-diff', active });
    if (tab.kind === 'browser') return browserTabsHtml(tab, surface, browserLive);
    return tabHtml({ id: tab.id, kind: 'launcher', title: 'New tab', icon: rpIcon('globe'), active });
  }

  /** Called by ChatPage.canvasRenderTabs for every surface ('files' | 'browser' | 'creative'). */
  function renderStrip(tabsEl, surface = 'files') {
    install(tabsEl);
    const id = sid();
    const st = state(id);
    if (id !== lastSid) launcherSuggestions = [];
    lastSid = id;
    lastSurface = surface;
    if (surface !== 'files') st.activeId = null;
    const browserLive = !!deps.browserLive();
    if (surface === 'browser') st.browserDismissed = false;
    if (!st.tabs.some((tab) => tab.kind === 'browser') && (surface === 'browser' || (browserLive && !st.browserDismissed))) {
      st.tabs.push({ id: newId(), kind: 'browser' });
    }
    let special = surface === 'files' ? findTab(st.activeId, st) : null;
    if (special?.kind === 'browser') special = null;
    if (st.activeId && !special) st.activeId = null;
    const activeFileId = surface === 'files' && !special ? deps.activeFileId() : null;
    browserSig = sigOf(browserPages());
    let html = deps.fileTabs().map((tab) => fileTabHtml(tab, tab.id === activeFileId)).join('');
    if (surface === 'creative') {
      const mode = deps.creativeMode() || 'canvas';
      html += tabHtml({ id: 'creative', kind: 'creative', title: deps.creativeLabel?.(mode) || (mode === 'video' ? 'Video' : 'Image'), active: true,
        icon: rpIcon(mode === 'video' ? 'video' : 'image'), iconCls: mode === 'video' ? 'is-vid' : 'is-img' });
    }
    html += st.tabs.map((tab) => specialTabHtml(tab, tab === special, surface, browserLive)).join('');
    html += `<button type="button" class="canvas-new-tab rp-tab-add" data-rp-new title="New tab" aria-label="New tab">${rpIcon('plus')}</button>`;
    const previous = tabsEl.contains(document.activeElement) ? document.activeElement : null;
    tabsEl.innerHTML = html;
    const stops = [...tabsEl.querySelectorAll('[data-rp-tab]')];
    const selected = stops.find(el => el.classList.contains('active')) || stops[0];
    if (selected) selected.tabIndex = 0;
    if (previous?.matches('[data-rp-tab],[data-rp-close],[data-rp-new]')) {
      const key = ['rpTab','rpClose','rpNew'].find(k => k in previous.dataset);
      const target = [...tabsEl.querySelectorAll('[data-rp-tab],[data-rp-close],[data-rp-new]')].find(el => el.dataset[key] === previous.dataset[key]);
      (target || selected || tabsEl.querySelector('[data-rp-new]'))?.focus({ preventScroll:true });
    }
    tabsEl.querySelector('.rp-tab.active')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    syncSurface(surface, special);
    persist();
  }

  function syncSurface(surface, special) {
    const kind = surface !== 'files' ? surface : special ? special.kind : (deps.activeFileId() ? 'file' : 'empty');
    const panel = document.getElementById('canvas-panel');
    if (panel) panel.dataset.rpKind = kind;
    const host = surfaceHost();
    if (!host) return;
    const show = !!special;
    host.hidden = !show;
    for (const [tabId, entry] of views) entry.host.hidden = !(show && special.id === tabId && special.kind === 'terminal');
    if (show) renderSpecial(special);
    renderTerminalBar(show && special.kind === 'terminal' ? special : null);
  }

  function pane() {
    const host = surfaceHost();
    let el = host?.querySelector(':scope > .rp-pane');
    if (host && !el) {
      el = document.createElement('div');
      el.className = 'rp-pane';
      host.prepend(el);
    }
    return el;
  }

  function renderSpecial(tab) {
    const el = pane();
    if (!el) return;
    if (tab.kind === 'terminal' && tab.runId) {
      el.hidden = true;
      const entry = ensureTerminal(tab);
      if (entry) entry.host.hidden = false;
      return;
    }
    el.hidden = false;
    const key = `${tab.id}:${tab.kind}:${tab.runId ? 'run' : 'pending'}`;
    if (el.dataset.for === key) return;
    el.dataset.for = key;
    if (tab.kind === 'terminal') el.innerHTML = '<div class="rp-empty rp-empty-center">Starting terminal…</div>';
    else el.innerHTML = tab.kind === 'changes' ? changesHtml() : launcherHtml();
  }

  function renderTerminalBar(tab) {
    const bar = document.getElementById('rp-terminal-bar');
    if (!bar) return;
    if (!tab) { if (bar.innerHTML) bar.innerHTML = ''; return; }
    const record = views.get(tab.id)?.view?.record || {};
    const user = (record.owner || tab.owner) === 'user';
    const live = record.state ? isLiveRun(record) : true;
    const label = user ? (record.command || 'Terminal') : (record.title || record.command || tab.title || 'Process');
    bar.innerHTML = `<b class="rp-bar-title" title="${E(label)}">${E(label)}</b><span class="rp-bar-cwd" title="${E(record.cwd || '')}">${E(record.cwd || '')}</span><span class="rp-ctx-spacer"></span>`
      + `<button type="button" class="rp-btn" data-rp-term="clear">${rpIcon('trash')}Clear</button>`
      + (live ? `<button type="button" class="rp-btn" data-rp-term="kill">${rpIcon('stop')}Kill</button>`
        : user ? `<button type="button" class="rp-btn rp-btn-gold" data-rp-term="reopen">${rpIcon('term')}Reopen</button>` : '');
  }

  // ── Launcher ─────────────────────────────────────────────────────────────
  const shellName = () => (/win/i.test(navigator.userAgentData?.platform || navigator.platform || '') ? 'PowerShell' : 'Your shell');
  const CARDS = () => [
    { k: 'terminal', cls: 'c-term', icon: 'term', title: 'Terminal', desc: `${shellName()} in this chat's project. Prom can read it.`, kbd: 'Ctrl `' },
    { k: 'browser', cls: 'c-web', icon: 'globe', title: 'Browser', desc: 'Open a page in the built-in browser, signed in as you.' },
    { k: 'files', cls: 'c-files', icon: 'folder', title: 'Files', desc: 'Browse and edit project files in File Canvas.' },
    { k: 'changes', cls: 'c-diff', icon: 'diff', title: 'Changes', desc: 'Everything this chat changed, as diffs.' },
    { k: 'image', cls: 'c-img', icon: 'image', title: 'Image', desc: 'Layers, edits and export on a canvas.' },
    { k: 'video', cls: 'c-vid', icon: 'video', title: 'Video', desc: 'Storyboard, takes and cuts.' },
  ];
  const baseName = (value) => String(value || '').split(/[\\/]/).filter(Boolean).pop() || String(value || '');

  function suggestions(ctx) {
    const out = [];
    const pr = ctx.prs.find((item) => item?.url);
    if (pr) out.push({ kind: 'pr', title: `PR #${pr.number}`, sub: `This chat's PR · ${pr.draft ? 'draft' : (pr.state || 'open')}`, url: pr.url });
    const server = devServerFrom(ctx.processes);
    if (server) out.push({ kind: 'server', title: server.host, sub: 'Dev server · running', url: server.url });
    const seen = new Set();
    const edits = [...ctx.edits].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    for (const item of edits) {
      if (out.length >= 4) break;
      const path = item.path || item.displayPath;
      if (!path || seen.has(path) || item.status === 'deleted') continue;
      seen.add(path);
      const when = ago(item.updatedAt);
      out.push({ kind: 'file', title: baseName(item.displayPath || path), sub: when ? `Edited ${when}` : 'Edited in this chat', path });
    }
    for (const tab of deps.fileTabs()) {
      if (out.length >= 4) break;
      if (!tab.diskPath || seen.has(tab.diskPath)) continue;
      seen.add(tab.diskPath);
      out.push({ kind: 'file', title: tab.name, sub: 'Open in File Canvas', path: tab.diskPath, tabId: tab.id });
    }
    return out;
  }
  const suggestionHtml = (item, index) => {
    const thumb = item.kind === 'server'
      ? '<span class="rp-th rp-th-site"><i class="n"></i><i class="h"></i><i class="l"></i><i class="l b"></i></span>'
      : `<span class="rp-th${item.kind === 'file' ? ' is-file' : ''}">${rpIcon(item.kind === 'pr' ? 'gh' : 'file', '')}</span>`;
    return `<button type="button" class="rp-s" data-rp-sugg="${index}" title="${E(item.url || item.path || item.title)}">${thumb}<span class="rp-meta"><b>${item.kind === 'server' ? '<span class="rp-dot"></span>' : ''}<span class="trunc">${E(item.title)}</span></b><span class="trunc">${E(item.sub)}</span></span></button>`;
  };

  function launcherHtml() {
    const ctx = safeCtx();
    const changes = ctx.edits.length;
    const cards = CARDS().map((card) => `<button type="button" class="rp-card ${card.cls}" data-rp-card="${card.k}">`
      + `${card.kbd ? `<span class="rp-kbd">${E(card.kbd)}</span>` : ''}<span class="rp-card-ic">${rpIcon(card.icon, '')}</span>`
      + `<span class="rp-card-t">${E(card.title)}${card.k === 'changes' && changes ? `<span class="rp-pill">${changes} file${changes === 1 ? '' : 's'}</span>` : ''}</span>`
      + `<span class="rp-card-d">${E(card.desc)}</span></button>`).join('');
    launcherSuggestions = suggestions(ctx);
    const suggested = launcherSuggestions.length
      ? `<div class="rp-lbl"><span>Suggested</span><em>from this chat</em></div><div class="rp-sugg">${launcherSuggestions.map(suggestionHtml).join('')}</div>`
      : '';
    return `<div class="rp-launch"><label class="rp-search">${rpIcon('search')}<input type="text" data-rp-search placeholder="Search files or enter a URL" aria-label="Search files or enter a URL" autocomplete="off" spellcheck="false"><span class="rp-kbd">Ctrl L</span></label>`
      + `<div class="rp-results" data-rp-results hidden></div><div class="rp-lbl"><span>New</span></div><div class="rp-grid">${cards}</div>${suggested}</div>`;
  }

  function changesHtml() {
    const items = [...safeCtx().edits].sort((a, b) => String(a.displayPath || a.path).localeCompare(String(b.displayPath || b.path)));
    const add = items.reduce((sum, item) => sum + (Number(item.insertions) || 0), 0);
    const del = items.reduce((sum, item) => sum + (Number(item.deletions) || 0), 0);
    const rows = items.map((item) => {
      const st = { added: 'A', untracked: 'A', deleted: 'D', renamed: 'R' }[item.status] || 'M';
      return `<button type="button" class="rp-chg" data-rp-change="${E(item.key)}" title="${E(item.displayPath || item.path)}"><span class="rp-st st-${st}">${st}</span><span class="rp-chg-p trunc">${E(item.displayPath || item.path)}</span><span class="rp-chg-n"><span class="add">+${Number(item.insertions) || 0}</span> <span class="del">−${Number(item.deletions) || 0}</span></span></button>`;
    }).join('');
    return `<div class="rp-changes"><div class="rp-changes-hd"><b>Changes in this chat</b><span>${items.length} file${items.length === 1 ? '' : 's'}${items.length ? ` · <span class="add">+${add}</span> <span class="del">−${del}</span>` : ''}</span></div>`
      + (items.length ? `<div class="rp-chg-list">${rows}</div>` : '<div class="rp-empty">Nothing has changed in this chat yet. Files Prom edits show up here as diffs.</div>') + '</div>';
  }

  // Bounded server-side name search (src/gateway/workspace-tree.ts). Never pull the
  // whole workspace tree here: on a big workspace that walk froze the gateway.
  async function searchFiles(query, limit) {
    const qs = new URLSearchParams({ q: query, limit: String(limit) });
    const id = sid();
    if (id) qs.set('sessionId', id);
    const data = await api(`/api/canvas/files/search?${qs.toString()}`, { timeoutMs: 8000, dedupe: false });
    return Array.isArray(data?.files) ? data.files : [];
  }

  async function renderResults(input) {
    const box = input.closest('.rp-launch')?.querySelector('[data-rp-results]');
    if (!box) return;
    const query = input.value.trim();
    if (!query) { box.hidden = true; box.innerHTML = ''; searchRows = []; return; }
    const url = launcherUrl(query);
    const rows = url ? [{ type: 'url', url, label: `Open ${url}`, sub: 'Browser' }] : [];
    let files = [];
    // A typed URL or a single character skips the workspace search.
    if (!/^https?:\/\//i.test(query) && query.length >= 2) {
      try { files = await searchFiles(query, 7); } catch { /* no file rows */ }
    }
    if (input.value.trim() !== query) return;
    for (const file of files) rows.push({ type: 'file', path: file.path, label: file.name || baseName(file.path), sub: file.path });
    searchRows = rows;
    box.innerHTML = rows.length
      ? rows.map((row, index) => `<button type="button" class="rp-res${index === 0 ? ' is-first' : ''}" data-rp-res="${index}">${rpIcon(row.type === 'url' ? 'globe' : 'file')}<span class="rp-res-t trunc">${E(row.label)}</span><span class="rp-res-s trunc">${E(row.sub)}</span></button>`).join('')
      : `<div class="rp-res-empty">No files match “${E(query)}”.</div>`;
    box.hidden = false;
  }

  // ── Actions ──────────────────────────────────────────────────────────────
  function focusSearchSoon() {
    setTimeout(() => surfaceHost()?.querySelector('.rp-pane:not([hidden]) [data-rp-search]')?.focus({ preventScroll: true }), 30);
  }
  function freshPane() { const el = pane(); if (el) delete el.dataset.for; }

  async function activate(id, kind) {
    const st = state();
    if (kind === 'creative') return;
    if (kind === 'file') {
      st.activeId = null;
      persist();
      await leaveTakeovers();
      W.canvasOpenTab?.(id);
      return;
    }
    if (kind === 'browser') {
      st.activeId = null;
      persist();
      W.openBrowserCanvasSurface?.();
      return;
    }
    if (kind === 'page') {
      st.activeId = null;
      persist();
      if (!deps.browserActive()) await W.openBrowserCanvasSurface?.();
      const pages = browserPages();
      if (pages && activePageId(pages) !== id) await W.selectNativeBrowserCanvasTab?.(id);
      return;
    }
    const tab = findTab(id, st);
    if (!tab) return;
    st.activeId = id;
    if (tab.kind !== 'terminal') freshPane();
    persist();
    ensureCanvasOpen();
    await leaveTakeovers();
    refresh();
    if (tab.kind === 'terminal') views.get(id)?.ready?.then((view) => view?.focus?.());
    if (tab.kind === 'launcher') focusSearchSoon();
  }

  function openLauncher() {
    const st = state();
    const tab = { id: newId(), kind: 'launcher' };
    st.tabs.push(tab);
    st.activeId = tab.id;
    freshPane();
    persist();
    ensureCanvasOpen();
    leaveTakeovers().then(refresh);
    focusSearchSoon();
  }

  function disposeView(tabId) {
    const entry = views.get(tabId);
    if (!entry) return;
    views.delete(tabId);
    entry.ready?.then((view) => view?.dispose?.()).catch(() => {});
    entry.host.remove();
  }

  // Closing the last tab closes the right panel; opening it again shows the New tab launcher.
  function closePanel(st) {
    st.activeId = null;
    persist();
    if (document.getElementById('right-panel')?.classList.contains('open')) W.toggleRightPanel?.();
    else if (deps.isCanvasOpen()) W.toggleCanvas?.(false);
  }

  function afterClose(st) {
    if (nothingOpen(st)) {
      closePanel(st);
      return;
    } else if (!st.activeId && !deps.activeFileId() && !deps.browserActive() && !deps.creativeMode()) {
      st.activeId = st.tabs.find((tab) => tab.kind !== 'browser')?.id || null;
    }
    persist();
    refresh();
  }

  function closeTab(id, kind) {
    const st = state();
    if (kind === 'file') { W.canvasCloseTab?.(id); afterClose(st); return; }
    if (kind === 'creative') {
      Promise.resolve(W.exitCreativeModeFromUI?.()).then(() => { if (nothingOpen(state())) closePanel(state()); }, () => {});
      return;
    }
    if (kind === 'page') {
      // Closing the last page hides the browser like the old Browser tab did; the session keeps its page.
      if ((browserPages()?.tabs.length || 0) > 1) { W.closeNativeBrowserCanvasTab?.(id); return; }
      const anchor = st.tabs.find((item) => item.kind === 'browser');
      if (anchor) closeTab(anchor.id, 'browser');
      return;
    }
    const tab = findTab(id, st);
    if (!tab) return;
    const index = st.tabs.indexOf(tab);
    const wasActive = st.activeId === id;
    if (tab.kind === 'browser') {
      st.browserDismissed = true;
      st.tabs.splice(index, 1);
      if (deps.browserActive()) W.showCanvasFilesSurface?.();
      afterClose(st);
      return;
    }
    if (tab.kind === 'terminal') {
      const record = views.get(id)?.view?.record;
      // Closing your own terminal ends its shell (like any editor). Closing a
      // tab of Prom's process only closes the view; the process keeps running.
      if ((record?.owner || tab.owner) === 'user' && tab.runId && (!record || isLiveRun(record))) {
        api(`/api/processes/${encodeURIComponent(tab.runId)}/kill`, { method: 'POST', body: {}, timeoutMs: 8000, dedupe: false }).catch(() => {});
      }
      disposeView(id);
    }
    st.tabs.splice(index, 1);
    if (wasActive) {
      const next = [...st.tabs.slice(index), ...st.tabs.slice(0, index).reverse()].find((item) => item.kind !== 'browser');
      st.activeId = next?.id || null;
      freshPane();
    }
    afterClose(st);
  }

  function ensureTerminal(tab) {
    let entry = views.get(tab.id);
    if (entry || !tab.runId) return entry;
    const host = document.createElement('div');
    host.className = 'rp-term-host';
    host.dataset.rpTerm = tab.id;
    surfaceHost()?.appendChild(host);
    entry = { host, view: null, ready: null };
    views.set(tab.id, entry);
    entry.ready = import('./terminal-view.js')
      .then(({ createTerminalView }) => createTerminalView({
        host,
        runId: tab.runId,
        onChange: (view) => {
          if (view.record) { tab.title = view.record.title || tab.title; tab.owner = view.record.owner || 'agent'; }
          if (views.get(tab.id) === entry) refresh();
        },
        onReopen: () => reopenTerminal(tab.id),
      }))
      .then((view) => {
        entry.view = view;
        // The view reported its record before this assignment; redraw the strip and bar with it.
        if (view && views.get(tab.id) === entry) refresh();
        return view;
      })
      .catch((error) => {
        host.innerHTML = `<div class="rp-empty rp-empty-center">Could not open this terminal: ${E(String(error?.message || error))}</div>`;
        return null;
      });
    return entry;
  }

  async function startTerminal(tab = null, cwd = '') {
    const id = sid();
    if (!id) { showToast('Open a chat first', 'Terminals belong to a chat.', 'info', 3000); return; }
    const st = state(id);
    const converted = !!tab;
    if (!tab) { tab = { id: newId(), kind: 'terminal' }; st.tabs.push(tab); }
    Object.assign(tab, { kind: 'terminal', owner: 'user', title: 'Starting terminal…' });
    delete tab.runId;
    st.activeId = tab.id;
    ensureCanvasOpen();
    await leaveTakeovers();
    refresh();
    const host = surfaceHost();
    const cols = Math.max(40, Math.floor(((host?.clientWidth || 880) - 40) / 7.8));
    const rows = Math.max(10, Math.floor(((host?.clientHeight || 600) - 40) / 15.6));
    try {
      const res = await api('/api/processes/terminal', {
        method: 'POST', timeoutMs: 15000, dedupe: false,
        body: { sessionId: id, cwd: cwd || safeCtx().root || '', cols, rows },
      });
      const run = res?.run;
      if (!run?.runId) throw new Error(res?.error || 'No terminal was started.');
      Object.assign(tab, { runId: run.runId, title: run.title, owner: 'user' });
      freshPane();
      persist();
      refresh();
      views.get(tab.id)?.ready?.then((view) => { if (state().activeId === tab.id) view?.focus?.(); });
    } catch (error) {
      if (converted && !cwd) Object.assign(tab, { kind: 'launcher', title: undefined });
      else removeTab(tab.id, st);
      freshPane();
      afterClose(st);
      showToast('Could not open a terminal', String(error?.message || error), 'error', 6000);
    }
  }

  function reopenTerminal(tabId) {
    const tab = findTab(tabId);
    if (!tab) return;
    const cwd = views.get(tabId)?.view?.record?.cwd || '';
    disposeView(tabId);
    startTerminal(tab, cwd);
  }

  function openOrFocusTerminal() {
    const st = state();
    const mine = st.tabs.filter((tab) => tab.kind === 'terminal' && tab.owner === 'user' && tab.runId);
    const live = mine.find((tab) => { const view = views.get(tab.id)?.view; return view ? view.isLive() : true; });
    if (live) { activate(live.id, 'terminal'); return; }
    startTerminal(null);
  }

  /** Sources > Background processes: one tab per process; a second click focuses it. */
  function openProcess(runId) {
    const id = String(runId || '').trim();
    if (!id) return false;
    const st = state();
    let tab = st.tabs.find((item) => item.kind === 'terminal' && item.runId === id);
    if (!tab) {
      const run = safeCtx().processes.find((item) => item?.runId === id);
      tab = { id: newId(), kind: 'terminal', runId: id, title: run?.title || run?.command || 'Process', owner: run?.owner === 'user' ? 'user' : 'agent' };
      st.tabs.push(tab);
    }
    activate(tab.id, 'terminal');
    return true;
  }

  function runCard(kind, tab) {
    const st = state();
    if (kind === 'terminal') { startTerminal(tab); return; }
    if (kind === 'changes') { tab.kind = 'changes'; st.activeId = tab.id; freshPane(); persist(); refresh(); return; }
    removeTab(tab.id, st);
    persist();
    if (kind === 'browser') { openBrowserPage(''); return; }
    if (kind === 'files') { refresh(); deps.showFiles?.(); return; }
    W.setCreativeModeFromUI?.(kind === 'video' ? 'video' : 'canvas');
  }

  // The launcher is a new tab, so a URL opened from it becomes a new browser tab
  // when the in-app browser already has pages. The Browser card adds a blank tab
  // only while the browser is showing; after it was closed it brings the pages back.
  async function openBrowserPage(url) {
    const showing = state().tabs.some((tab) => tab.kind === 'browser');
    if (browserPages() && W.newNativeBrowserCanvasTab && (url || showing)) {
      if (!deps.browserActive()) await W.openBrowserCanvasSurface?.();
      await W.newNativeBrowserCanvasTab(url);
      return;
    }
    if (url) W.openPrometheusBrowserLink?.(url);
    else W.openBrowserCanvasSurface?.();
  }

  function openFromLauncher(tab, target) {
    removeTab(tab.id);
    persist();
    if (target.url) { openBrowserPage(target.url); return; }
    if (target.tabId) { W.canvasOpenTab?.(target.tabId); return; }
    if (target.path) { refresh(); W.canvasPresentFile?.(target.path, baseName(target.path), { skipTreeFocus: true }); }
  }

  // ── Wiring ───────────────────────────────────────────────────────────────
  function activeSpecialTab() {
    return lastSurface === 'files' ? findTab(state().activeId) : null;
  }

  function onSurfaceClick(event) {
    const tab = activeSpecialTab();
    if (!tab) return;
    const card = event.target.closest('[data-rp-card]');
    if (card) { runCard(card.dataset.rpCard, tab); return; }
    const sugg = event.target.closest('[data-rp-sugg]');
    if (sugg) { const item = launcherSuggestions[Number(sugg.dataset.rpSugg)]; if (item) openFromLauncher(tab, item); return; }
    const result = event.target.closest('[data-rp-res]');
    if (result) { const row = searchRows[Number(result.dataset.rpRes)]; if (row) openFromLauncher(tab, row); return; }
    const change = event.target.closest('[data-rp-change]');
    if (change) W.openSourcePanelItem?.(change.dataset.rpChange);
  }

  function onSurfaceKeydown(event) {
    const input = event.target.closest?.('[data-rp-search]');
    if (!input) return;
    if (event.key === 'Escape') { input.value = ''; renderResults(input); return; }
    if (event.key !== 'Enter') return;
    event.preventDefault();
    const tab = activeSpecialTab();
    const query = input.value.trim();
    if (!tab || !query) return;
    clearTimeout(searchTimer);
    const url = launcherUrl(query);
    if (url) { openFromLauncher(tab, { url }); return; }
    renderResults(input).then(() => { const row = searchRows[0]; if (row && activeSpecialTab() === tab) openFromLauncher(tab, row); });
  }

  function onBarClick(event) {
    const button = event.target.closest('[data-rp-term]');
    const tab = activeSpecialTab();
    if (!button || !tab || tab.kind !== 'terminal') return;
    const view = views.get(tab.id)?.view;
    const action = button.dataset.rpTerm;
    if (action === 'clear') { view?.clear?.(); view?.focus?.(); }
    if (action === 'kill') view?.kill?.().catch((error) => showToast('Could not stop it', String(error?.message || error), 'error', 4000));
    if (action === 'reopen') reopenTerminal(tab.id);
  }

  function onKeydown(event) {
    if (document.body.classList.contains('pm-mobile-active') || event.altKey || event.metaKey) return;
    if (event.ctrlKey && !event.shiftKey && event.code === 'Backquote') {
      event.preventDefault();
      openOrFocusTerminal();
      return;
    }
    if (event.ctrlKey && !event.shiftKey && (event.key === 'l' || event.key === 'L')) {
      const input = activeSpecialTab()?.kind === 'launcher' ? surfaceHost()?.querySelector('.rp-pane:not([hidden]) [data-rp-search]') : null;
      if (input && !input.closest('[hidden]')) { event.preventDefault(); input.focus(); input.select(); }
    }
  }

  function install(tabsEl) {
    if (stripEl === tabsEl) return;
    stripEl = tabsEl;
    tabsEl.setAttribute('role', 'tablist');
    // Tabs past the edge: a +N button with a menu of every tab.
    attachTabOverflow(tabsEl, {
      itemSelector: '.rp-tab', className: 'rp-tab-overflow',
      labelOf: (el) => el.querySelector('.t')?.textContent || el.getAttribute('title') || 'Tab',
      isDim: (el) => el.classList.contains('is-asleep'),
      // The in-app browser page is a native view drawn above this menu.
      onOpenChange: (open) => window.promObscureNativeBrowser?.(open),
    });
    tabsEl.addEventListener('click', (event) => {
      if (event.target.closest('[data-rp-new]')) { openLauncher(); return; }
      const close = event.target.closest('[data-rp-close]');
      if (close) { event.stopPropagation(); closeTab(close.dataset.rpClose, close.dataset.rpKind); return; }
      const tab = event.target.closest('[data-rp-tab]');
      if (tab && !tab.classList.contains('active')) activate(tab.dataset.rpTab, tab.dataset.rpKind);
    });
    tabsEl.addEventListener('keydown', event => {
      const tab = event.target;
      if (!tab.matches('[data-rp-tab]') || event.altKey || event.metaKey || event.ctrlKey || event.isComposing) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        if (!event.repeat) tab.click();
        return;
      }
      if (!['ArrowRight','ArrowLeft','Home','End'].includes(event.key)) return;
      const tabs = [...tabsEl.querySelectorAll('[data-rp-tab]')];
      const next = event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs.at(-1)
        : tabs[(tabs.indexOf(tab) + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length];
      event.preventDefault();
      next.focus();
      next.scrollIntoView({block:'nearest',inline:'nearest'});
    });
    tabsEl.addEventListener('auxclick', (event) => {
      const tab = event.button === 1 ? event.target.closest('[data-rp-tab]') : null;
      if (tab) { event.preventDefault(); closeTab(tab.dataset.rpTab, tab.dataset.rpKind); }
    });
    const host = surfaceHost();
    host?.addEventListener('click', onSurfaceClick);
    host?.addEventListener('keydown', onSurfaceKeydown);
    host?.addEventListener('input', (event) => {
      const input = event.target.closest?.('[data-rp-search]');
      if (!input) return;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => renderResults(input), 150);
    });
    document.getElementById('rp-terminal-bar')?.addEventListener('click', onBarClick);
    document.addEventListener('keydown', onKeydown);
    // Chats switch without re-rendering Canvas; keep the strip on the right chat.
    setInterval(() => {
      const panel = document.getElementById('canvas-panel');
      if (!document.hidden && panel && panel.style.display !== 'none' && sid() !== lastSid) refresh();
    }, 800);
  }

  const api$ = {
    renderStrip,
    /** ChatPage.canvasOpenTab: a file tab took the view. */
    onFileActivated() { const st = state(); if (st.activeId) { st.activeId = null; persist(); } },
    /** ChatPage.toggleCanvas(true): restore the last tab, or show the launcher when nothing is open. */
    onPanelOpened() {
      const st = state();
      if (!nothingOpen(st)) return;
      const tab = { id: newId(), kind: 'launcher' };
      st.tabs.push(tab);
      st.activeId = tab.id;
      freshPane();
      persist();
    },
    /** ChatPage, after browser state changes: redraw the strip when the in-app browser's pages changed. */
    syncBrowserTabs() {
      if (sigOf(browserPages()) !== browserSig && stripEl?.isConnected) renderStrip(stripEl, lastSurface);
    },
    openProcess,
    openLauncher,
    openOrFocusTerminal,
    isProcessOpen: (runId) => state().tabs.some((tab) => tab.kind === 'terminal' && tab.runId === runId),
  };
  W.__promRightPanelTabs = api$;
  return api$;
}
