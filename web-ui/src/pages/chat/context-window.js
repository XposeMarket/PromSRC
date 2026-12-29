// Context window meter, breakdown popover and plan usage.
import { contextCredit, paintCredit } from '../../components/context-credits.js';
import { formatContextTokenCount } from '../../chat-context-formatters.js';
import { escHtml } from '../../utils.js';
import { readContextWindowCache, writeContextWindowCache } from '../../context-window-value.js';
import { fetchJsonWithTimeout } from './stream/active-runs.js';
import { closeVoiceSettingsPopover } from './voice/settings.js';
import { desktopVoiceOrbDock } from './voice/orb.js';
import { desktopVoiceRoomPopoverOpen, setDesktopVoiceRoomPopoverOpen } from './voice/room.js';

const chatContextWindowState = {
  loading: false,
  open: false,
  expanded: false,
  expandedRows: new Set(),
  lastSessionId: '',
  lastFetchAt: 0,
  refreshTimer: 0,
  data: null,
  cacheSessionId: '',
};
const chatContextWindowStatesBySession = new Map();
const planLimits = { data: null, at: 0, pending: null, warmed: false };

function getChatContextWindowElements(target = null) {
  const source = target instanceof Element ? target : null;
  const composer = source?.closest('.chat-input-area[data-canonical-secondary-composer="1"]') || null;
  if (composer) {
    const popover = composer.querySelector('.chat-context-window-popover');
    return {
      composer,
      button: composer.querySelector('.chat-context-window-btn'),
      popover,
      total: popover?.querySelector('.chat-context-window-total'),
      fill: popover?.querySelector('.chat-context-window-fill'),
      toggle: popover?.querySelector('.chat-context-window-toggle'),
      breakdown: popover?.querySelector('.chat-context-window-breakdown'),
      metrics: popover?.querySelector('.chat-context-window-metrics'),
      head: popover?.querySelector('.chat-context-window-head span:first-child'),
      plan: popover?.querySelector('.chat-context-window-plan'),
      planBody: popover?.querySelector('.ccw-plan-body'),
    };
  }
  const popover = document.getElementById('chat-context-window-popover');
  return {
    composer: document.querySelector('#chat-view > .chat-input-area'),
    button: document.getElementById('chat-context-window-btn'),
    popover,
    total: document.getElementById('chat-context-window-total'),
    fill: document.getElementById('chat-context-window-fill'),
    toggle: document.getElementById('chat-context-window-toggle'),
    breakdown: document.getElementById('chat-context-window-breakdown'),
    metrics: popover?.querySelector('.chat-context-window-metrics'),
    head: popover?.querySelector('.chat-context-window-head span:first-child'),
    plan: document.getElementById('chat-context-window-plan'),
    planBody: document.getElementById('chat-context-window-plan-body'),
  };
}

function getChatContextWindowTargetForSession(sessionId = '') {
  const sid = String(sessionId || '').trim();
  if (!sid || sid === String(window.activeChatSessionId || '').trim()) return null;
  return Array.from(document.querySelectorAll('[data-context-window-session-id]'))
    .find((node) => String(node.dataset.contextWindowSessionId || '') === sid) || null;
}

function getChatContextWindowStateForSession(sessionId = '') {
  const sid = String(sessionId || '').trim();
  if (!sid) return chatContextWindowState;
  if (sid === String(window.activeChatSessionId || '').trim()) {
    hydrateChatContextWindowState(chatContextWindowState, sid);
    return chatContextWindowState;
  }
  let state = chatContextWindowStatesBySession.get(sid);
  if (!state) {
    state = {
      loading: false,
      open: false,
      expanded: false,
      expandedRows: new Set(),
      lastSessionId: '',
      lastFetchAt: 0,
      data: null,
      cacheSessionId: '',
    };
    chatContextWindowStatesBySession.set(sid, state);
  }
  hydrateChatContextWindowState(state, sid);
  return state;
}

function hydrateChatContextWindowState(state, sessionId) {
  const sid = String(sessionId || '').trim();
  if (!state || !sid || state.cacheSessionId === sid) return;
  state.cacheSessionId = sid;
  state.data = readContextWindowCache(sid)?.data || null;
  state.loading = false;
  state.lastFetchAt = 0;
  state.lastSessionId = sid;
}

// Stream events invalidate the snapshot. Only a /context-window response can
// change its value; a large tool result may never enter the model request.
export function resetChatContextWindowLiveTurn() { scheduleChatContextWindowRefresh(0); }
export function settleChatContextWindowLiveTurn() { scheduleChatContextWindowRefresh(500); }
export function recordChatContextWindowToolResult() { scheduleChatContextWindowRefresh(1200); }

function getChatContextWindowSessionId(target = null) {
  const source = target instanceof Element ? target : null;
  return String(
    source?.dataset?.contextWindowSessionId
    || source?.closest?.('[data-composer-session-id]')?.dataset?.composerSessionId
    || window.activeChatSessionId
    || window.agentSessionId
    || '',
  ).trim();
}

function setChatContextWindowLoading(label = 'Loading...', target = null) {
  const total = getChatContextWindowElements(target).total;
  if (total) total.textContent = label;
}

// The gauge renders every few seconds during a turn, almost always with the same rows.
const contextWindowMarkup = new WeakMap();
function writeContextWindowMarkup(element, html) {
  if (contextWindowMarkup.get(element) === html) return false;
  contextWindowMarkup.set(element, html);
  element.innerHTML = html;
  return true;
}

function setChatContextWindowHeadLabel(label = 'Context window', target = null) {
  const headLabel = getChatContextWindowElements(target).head;
  if (!headLabel) return;
  writeContextWindowMarkup(headLabel, `${escHtml(label)}<svg class="ccw-chevron" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 6 15 12 9 18"/></svg>`);
}

function formatContextPercent(tokens, total) {
  const n = Number(tokens);
  const d = Number(total);
  if (!Number.isFinite(n) || !Number.isFinite(d) || d <= 0) return '0.0%';
  return `${Math.max(0, (n / d) * 100).toFixed(1)}%`;
}

function renderChatContextRows(rows, windowTokens, target = null) {
  const elements = getChatContextWindowElements(target);
  const state = getChatContextWindowStateForSession(getChatContextWindowSessionId(target));
  const metrics = elements.metrics;
  if (!metrics) return;
  const source = Array.isArray(rows) && rows.length ? rows : [];
  const renderRow = (row, depth = 0) => {
    const tokens = Math.max(0, Number(row?.tokens || 0));
    const active = row?.active !== false && tokens > 0;
    const muted = row?.outOfBand === true ? ' is-out-of-band' : '';
    const percentText = row?.percentLabel
      ? String(row.percentLabel)
      : (row?.percentBasis === 'window' ? formatContextPercent(tokens, windowTokens) : '');
    const children = Array.isArray(row?.children) ? row.children.filter(Boolean) : [];
    const rowId = String(row?.id || row?.label || `row_${depth}`);
    const expandable = children.length > 0;
    const expanded = expandable && state.expandedRows.has(rowId);
    const tag = expandable ? 'button' : 'div';
    const typeAttr = expandable ? ' type="button"' : '';
    const dataAttr = expandable ? ` data-ccw-row-id="${escHtml(rowId)}" aria-expanded="${expanded ? 'true' : 'false'}"` : '';
    const titleAttr = row?.estimated ? ' title="Estimated drill-down; parent total is authoritative."' : '';
    const caret = expandable ? `<span class="chat-context-window-caret" aria-hidden="true">${expanded ? '&#9662;' : '&#9656;'}</span>` : '';
    const estimate = row?.estimated ? '<span class="chat-context-window-estimate">est</span>' : '';
    const childHtml = expanded ? children.map((child) => renderRow(child, depth + 1)).join('') : '';
    return `
      <${tag}${typeAttr}${dataAttr}${titleAttr} class="chat-context-window-row${active ? ' is-active' : ''}${muted}${expandable ? ' is-expandable' : ''}${depth > 0 ? ' is-child' : ''}" style="--ccw-depth:${Math.max(0, depth)};">
        <span class="chat-context-window-label">${caret}<span class="chat-context-window-swatch"></span>${escHtml(row?.label || 'Context')}${estimate}</span>
        <span class="chat-context-window-value">${formatContextTokenCount(tokens)}</span>
        <span class="chat-context-window-percent">${escHtml(percentText)}</span>
      </${tag}>
      ${childHtml}
    `;
  };
  if (!writeContextWindowMarkup(metrics, source.map((row) => renderRow(row, 0)).join(''))) return;
  metrics.querySelectorAll('[data-ccw-row-id]').forEach((row) => {
    row.addEventListener('click', (event) => toggleChatContextWindowRow(event, target));
  });
}

function getChatContextWindowDisplayLimit(data, currentState = {}) {
  return Math.max(0, Number(
    data?.contextWindowTokens
    || currentState?.contextWindowTokens
    || data?.currentContextLimitTokens
    || data?.contextLimitTokens
    || currentState?.contextLimitTokens
    || data?.inputBudgetTokens
    || data?.compactionTriggerTokens
    || 0
  ));
}

function getChatContextWindowUsage(current, capacity) {
  const usedTokens = Math.max(0, Number(current) || 0);
  const capacityTokens = Math.max(0, Number(capacity) || 0);
  const percent = capacityTokens > 0 ? (usedTokens / capacityTokens) * 100 : 0;
  const overflowTokens = Math.max(0, usedTokens - capacityTokens);
  const status = capacityTokens <= 0 ? 'unavailable' : overflowTokens > 0 ? 'over_capacity' : usedTokens === capacityTokens ? 'full' : 'normal';
  return {
    usedTokens,
    capacityTokens,
    percent,
    progressPercent: Math.min(100, percent),
    overflowTokens,
    status,
  };
}

function formatChatContextWindowUsage(usage) {
  const base = `${formatContextTokenCount(usage.usedTokens)} / ${formatContextTokenCount(usage.capacityTokens)} (${Math.round(usage.percent)}%)`;
  return usage.status === 'over_capacity'
    ? `${base} · ${formatContextTokenCount(usage.overflowTokens)} over`
    : base;
}

function toggleChatContextWindowRow(event, target = null) {
  if (event) event.stopPropagation();
  const id = event?.currentTarget?.dataset?.ccwRowId;
  if (!id) return;
  const state = getChatContextWindowStateForSession(getChatContextWindowSessionId(target));
  if (state.expandedRows.has(id)) state.expandedRows.delete(id);
  else state.expandedRows.add(id);
  renderChatContextWindow(state.data, target);
}

function renderChatContextWindow(data, target = null) {
  const sessionId = getChatContextWindowSessionId(target);
  const state = getChatContextWindowStateForSession(sessionId);
  if (data === undefined) data = state.data;
  const currentState = data?.currentState || {};
  const rawCurrentStateTokens = data?.currentStateTokens ?? currentState.currentStateTokens;
  const windowTokens = getChatContextWindowDisplayLimit(data, currentState);
  const hasCurrentState = !!data
    && data.success !== false
    && rawCurrentStateTokens !== null
    && rawCurrentStateTokens !== undefined
    && Number.isFinite(Number(rawCurrentStateTokens)) && Number(rawCurrentStateTokens) >= 0
    && Number.isFinite(windowTokens) && windowTokens > 0;
  const elements = getChatContextWindowElements(target);
  const btn = elements.button;
  const fill = elements.fill;
  const total = elements.total;
  if (!btn) return;

  if (!hasCurrentState) {
    btn.title = 'Context window: unavailable';
    btn.style.setProperty('--chat-context-window-deg', '0deg');
    btn.classList.remove('is-over-capacity');
    if (fill) fill.style.width = '0%';
    if (fill) fill.classList.remove('is-over-capacity');
    if (total) total.textContent = 'Unavailable';
    setChatContextWindowHeadLabel('Context window', target);
    renderChatContextRows([], 0, target);
    return;
  }

  // The gateway reconciles provider-reported input and the model-call estimate.
  // Transcript pressure and cumulative tool I/O are not inputs to this gauge.
  const usage = getChatContextWindowUsage(rawCurrentStateTokens, windowTokens);
  const estimated = currentState.latestProviderReportedInputTokens === 0;
  const usageLabel = (estimated ? '~' : '') + formatChatContextWindowUsage(usage);
  // Only write what changed: this renders on a timer and every write
  // invalidates style for the composer.
  const ringDeg = `${Math.round(usage.progressPercent * 3.6)}deg`;
  if (btn.style.getPropertyValue('--chat-context-window-deg') !== ringDeg) btn.style.setProperty('--chat-context-window-deg', ringDeg);
  btn.classList.toggle('is-over-capacity', usage.status === 'over_capacity');
  const source = estimated ? 'model-call estimate' : currentState.latestProviderReportedInputTokens > 0 ? 'provider-reported input' : 'last context snapshot';
  const btnTitle = `Context window: ${usage.usedTokens.toLocaleString()} / ${usage.capacityTokens.toLocaleString()} tokens (${source})`;
  if (btn.title !== btnTitle) btn.title = btnTitle;
  const fillWidth = `${usage.progressPercent.toFixed(1)}%`;
  if (fill && fill.style.width !== fillWidth) fill.style.width = fillWidth;
  if (fill) fill.classList.toggle('is-over-capacity', usage.status === 'over_capacity');
  setChatContextWindowHeadLabel('Context window', target);
  if (total && total.textContent !== usageLabel) {
    total.textContent = usageLabel;
  }
  renderChatContextRows(currentState.rows, windowTokens, target);
}

async function refreshChatContextWindow(options = {}) {
  const target = options.target || getChatContextWindowTargetForSession(options.sessionId);
  const sid = String(options.sessionId || getChatContextWindowSessionId(target)).trim();
  if (sid !== getChatContextWindowSessionId(target)) return null;
  const state = getChatContextWindowStateForSession(sid);
  const btn = getChatContextWindowElements(target).button;
  if (!btn) return null;
  if (!sid) {
    state.data = null;
    state.cacheSessionId = state.lastSessionId = '';
    state.loading = false;
    renderChatContextWindow(null, target);
    return null;
  }
  const force = options.force === true;
  const now = Date.now();
  if (state.loading && state.lastSessionId === sid) return state.data;
  if (!force && state.lastSessionId === sid && now - state.lastFetchAt < 3500) {
    return state.data;
  }

  const request = Symbol();
  state.loading = request;
  state.lastSessionId = sid;
  if (!planLimits.warmed) {
    planLimits.warmed = true;
    void refreshChatContextPlanUsage(false, target);
  }
  renderChatContextWindow(state.data, target);
  if (!state.data) setChatContextWindowLoading('Loading...', target);
  try {
    const data = await fetchJsonWithTimeout(`/api/sessions/${encodeURIComponent(sid)}/context-window`, 5000);
    if (state.loading !== request || getChatContextWindowSessionId(target) !== sid) return null;
    state.lastFetchAt = Date.now();
    const tokens = data?.currentStateTokens ?? data?.currentState?.currentStateTokens;
    if (data && data.success !== false && (!data.sessionId || data.sessionId === sid)
        && Number.isFinite(tokens) && tokens >= 0 && getChatContextWindowDisplayLimit(data, data.currentState) > 0) {
      state.data = data;
      writeContextWindowCache(sid, { data });
    }
    renderChatContextWindow(state.data, target);
    return state.data;
  } finally {
    if (state.loading === request) state.loading = false;
  }
}

export function scheduleChatContextWindowRefresh(delayMs = 450) {
  if (chatContextWindowState.refreshTimer) clearTimeout(chatContextWindowState.refreshTimer);
  chatContextWindowState.refreshTimer = setTimeout(() => {
    chatContextWindowState.refreshTimer = 0;
    refreshChatContextWindow({ force: true }).catch(() => renderChatContextWindow(undefined));
    document.querySelectorAll('[data-context-window-session-id]').forEach((target) => {
      refreshChatContextWindow({ force: true, target }).catch(() => renderChatContextWindow(undefined, target));
    });
  }, Math.max(0, Number(delayMs) || 0));
}

function toggleChatContextWindowPopover(event, target = null) {
  if (event) event.stopPropagation();
  const source = target || event?.currentTarget || null;
  const elements = getChatContextWindowElements(source);
  const popover = elements.popover;
  const btn = elements.button;
  if (!popover || !btn) return;
  const state = getChatContextWindowStateForSession(getChatContextWindowSessionId(source));
  state.open = popover.hidden;
  popover.hidden = !state.open;
  btn.setAttribute('aria-expanded', state.open ? 'true' : 'false');
  if (state.open) {
    // Always open collapsed — the detailed breakdown expands only on bar click.
    setChatContextBreakdown(false, source);
    refreshChatContextWindow({ force: true, target: source }).catch(() => renderChatContextWindow(undefined, source));
    refreshChatContextPlanUsage(false, source).catch(() => {});
  }
}

function closeChatContextWindowPopover(target = null) {
  const source = target || null;
  const elements = getChatContextWindowElements(source);
  const popover = elements.popover;
  const btn = elements.button;
  if (popover) popover.hidden = true;
  if (btn) btn.setAttribute('aria-expanded', 'false');
  getChatContextWindowStateForSession(getChatContextWindowSessionId(source)).open = false;
}

// Collapsible detailed breakdown inside the popover (hidden until the user
// clicks the context-window bar — mirrors the Claude UI plan-usage popover).
function setChatContextBreakdown(expanded, target = null) {
  const state = getChatContextWindowStateForSession(getChatContextWindowSessionId(target));
  state.expanded = !!expanded;
  const elements = getChatContextWindowElements(target);
  const breakdown = elements.breakdown;
  const toggle = elements.toggle;
  if (breakdown) breakdown.hidden = !expanded;
  if (toggle) {
    toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    toggle.title = expanded ? 'Hide breakdown' : 'Show breakdown';
  }
}

function toggleChatContextBreakdown(event, target = null) {
  if (event) event.stopPropagation();
  const source = target || event?.currentTarget || null;
  const state = getChatContextWindowStateForSession(getChatContextWindowSessionId(source));
  setChatContextBreakdown(!state.expanded, source);
}

// ─── Plan usage (live provider limits) inside the context popover ─────────────
function ccwUsageGaugeClass(pct) {
  const p = Number(pct) || 0;
  if (p >= 90) return 'crit';
  if (p >= 75) return 'warn';
  return 'ok';
}

function ccwFmtReset(iso) {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diff = ts - Date.now();
  if (diff <= 0) return 'resets now';
  const mins = Math.round(diff / 60000);
  if (mins < 60) return `resets in ${mins}m`;
  const hrs = Math.round(mins / 60);
  if (hrs < 48) return `resets in ${hrs}h`;
  const days = Math.round(hrs / 24);
  return `resets in ${days}d`;
}

function getChatContextPlanProviderId(target = null) {
  const sid = getChatContextWindowSessionId(target);
  const route = sid !== String(window.activeChatSessionId || '').trim()
    ? window._activeChatModelRoutesBySession?.[sid]?.effective
    : (String(window._activeChatModelRouteSessionId || '') === String(window.activeChatSessionId || ''))
      ? window._activeChatModelRoute?.effective
      : null;
  const fromRoute = String(route?.providerId || route?.provider || '').trim().toLowerCase();
  if (fromRoute) return fromRoute;
  const modelRef = String(route?.modelRef || window._activeModel || '').trim();
  const slash = modelRef.indexOf('/');
  if (slash > 0) return modelRef.slice(0, slash).toLowerCase();
  return String(window._activeProvider || '').trim().toLowerCase();
}

function getChatContextPlanAccountId(target = null) {
  const sid = getChatContextWindowSessionId(target);
  const route = sid !== String(window.activeChatSessionId || '').trim()
    ? window._activeChatModelRoutesBySession?.[sid]?.effective
    : (String(window._activeChatModelRouteSessionId || '') === String(window.activeChatSessionId || ''))
      ? window._activeChatModelRoute?.effective
      : null;
  return String(route?.accountId || route?.account_id || (!route && sid === String(window.activeChatSessionId || '').trim() ? window._activeAccountId : '') || '').trim();
}

function renderChatContextPlanUsage(target = null) {
  const elements = getChatContextWindowElements(target);
  const wrap = elements.plan;
  const body = elements.planBody;
  if (!wrap || !body) return;
  const result = planLimits.data;
  const providerId = getChatContextPlanProviderId(target);
  const accountId = getChatContextPlanAccountId(target);
  const providers = (result && Array.isArray(result.providers)) ? result.providers : [];
  const credit = result?.credits && contextCredit(result, providerId, accountId);
  if (credit) return paintCredit(body, wrap, credit);
  const matches = providers.filter((p) => String(p.provider || '').toLowerCase() === providerId);
  const prov = (accountId
    ? matches.find((p) => String(p.account_id || p.accountId || '') === accountId)
    : null)
    || (accountId && ['anthropic','openai'].includes(providerId) ? null : matches.find(p => p.windows?.length) || matches[0]);

  if (!prov) {
    body.textContent = planLimits.pending ? 'Loading plan usage…' : 'Plan usage unavailable';
    wrap.hidden = false;
    return;
  }

  const windows = Array.isArray(prov.windows) ? prov.windows : [];
  let html = '';
  if (windows.length) {
    html += windows.map((w) => {
      const pct = Math.max(0, Math.min(100, Number(w.used_percent) || 0));
      const left = (100 - pct).toFixed(0);
      const reset = ccwFmtReset(w.reset_at || w.resets_at);
      return `
        <div class="ccw-plan-gauge">
          <div class="ccw-plan-gauge-head">
            <span class="ccw-plan-gauge-label">${escHtml(w.label || '')}${reset ? ` · ${escHtml(reset)}` : ''}</span>
            <span class="ccw-plan-gauge-pct">${left}% left</span>
          </div>
          <div class="ccw-plan-gauge-track"><div class="ccw-plan-gauge-fill ${ccwUsageGaugeClass(pct)}" style="width:${pct}%"></div></div>
        </div>`;
    }).join('');
  }
  if (!windows.length) {
    if (prov.usage_scope === 'model') {
      html += `<div class="ccw-plan-tokens">Codex Spark usage is currently unavailable.</div>`;
    } else {
      const tokens = prov.tokens || {};
      const total = Number(tokens.total || 0);
      const calls = Number(tokens.calls || 0);
      html += `<div class="ccw-plan-tokens">${formatContextTokenCount(total)} tokens · ${calls} calls tracked</div>`;
    }
  }
  body.innerHTML = html;
  wrap.hidden = false;
}

async function refreshChatContextPlanUsage(force = false, target = null) {
  if (force || !planLimits.data || Date.now() - planLimits.at >= 60000) {
    planLimits.pending ??= fetchJsonWithTimeout('/api/usage/limits', 6000).then(data => {
      if (Array.isArray(data?.providers) && data.success !== false) {
        planLimits.data = data;
        planLimits.at = Date.now();
      }
    }).catch(() => {}).finally(() => { planLimits.pending = null; });
  }
  renderChatContextPlanUsage(target);
  if (planLimits.pending) {
    await planLimits.pending;
    renderChatContextPlanUsage(target);
  }
}

if (!window.__promChatContextWindowHandlersInstalled) {
  window.__promChatContextWindowHandlersInstalled = true;
  document.addEventListener('click', (event) => {
    document.querySelectorAll('.chat-model-switcher-wrap').forEach((wrap) => {
      if (!wrap.contains(event.target)) closeChatContextWindowPopover(wrap);
    });
    const voiceWrap = document.querySelector('.voice-settings-wrap');
    if (!voiceWrap || !voiceWrap.contains(event.target)) closeVoiceSettingsPopover();
    if (desktopVoiceRoomPopoverOpen && desktopVoiceOrbDock && !desktopVoiceOrbDock.contains(event.target)) {
      setDesktopVoiceRoomPopoverOpen(false);
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      document.querySelectorAll('.chat-model-switcher-wrap').forEach((wrap) => closeChatContextWindowPopover(wrap));
      closeVoiceSettingsPopover();
      setDesktopVoiceRoomPopoverOpen(false);
    }
  });
  window.addEventListener('pm-model-changed', () => {
    scheduleChatContextWindowRefresh(150);
    refreshChatContextPlanUsage(true).catch(() => {});
  });
  // Keep the visible context chip/bar current even when no stream event is
  // emitted (for example after a background tool or a resumed PWA tab).
  setInterval(() => {
    if (document.visibilityState === 'hidden') return;
    // Idle chats only change on stream/model events (which refresh directly);
    // poll every 5s only while a run is live, otherwise every 30s.
    const liveRun = !!window._sessionThinking?.[window.activeChatSessionId];
    if (!liveRun && Date.now() - Number(chatContextWindowState.lastFetchAt || 0) < 30_000) return;
    refreshChatContextWindow({ force: true }).catch(() => {});
    if (chatContextWindowState.open) refreshChatContextPlanUsage().catch(() => {});
    document.querySelectorAll('[data-context-window-session-id]').forEach((target) => {
      const state = getChatContextWindowStateForSession(target.dataset.contextWindowSessionId);
      if (state.open) {
        refreshChatContextWindow({ force: true, target }).catch(() => {});
        refreshChatContextPlanUsage(false, target).catch(() => {});
      }
    });
  }, 5000);
  // Expose for status/model route refresh paths in index.html.
  window.refreshChatContextWindow = refreshChatContextWindow;
  window.refreshChatContextPlanUsage = refreshChatContextPlanUsage;
}
window.refreshChatContextWindow = refreshChatContextWindow;
window.scheduleChatContextWindowRefresh = scheduleChatContextWindowRefresh;
window.toggleChatContextWindowPopover = toggleChatContextWindowPopover;
window.closeChatContextWindowPopover = closeChatContextWindowPopover;
window.toggleChatContextBreakdown = toggleChatContextBreakdown;
