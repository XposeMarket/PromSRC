// Mobile context-window chip — a free-floating ring under the header on the
// chat page. Tapping it opens a popover (sliding in from the right, over the
// chat) showing the live context-window fill, an expandable breakdown, and the
// current provider's plan-usage limits. Tapping outside closes it.
//
// Mirrors the desktop context-window popover (ChatPage.js) but self-contained
// for the mobile shell.

import { mobileGatewayFetch } from './mobile-api.js';
import { setBankedResetFetcher } from '../features/usage/banked-reset.js';

setBankedResetFetcher(mobileGatewayFetch);
import { escapeHtml } from './mobile-shell.js';
import { readContextWindowCache, resolveActiveContextTokens, writeContextWindowCache } from '../context-window-value.js';

let _open = false;
let _expanded = false;
let _expandedRows = new Set();
let _outsideHandler = null;
let _planFetchAt = 0;
let _planData = null;
let _activeProvider = '';
let _activeAccountId = '';
let _lastSessionId = '';
let _modelChangeListenerBound = false;
let _refreshSeq = 0;
let _refreshTimer = 0;
let _freshnessTimer = 0;
let _getSessionId = null;
let _getProvider = null;
let _getAccountId = null;
let _liveTurn = null;
const _contextSnapshotsBySession = new Map();

const MOBILE_CONTEXT_REFRESH_INTERVAL_MS = 5000;

function _fmtDuration(value) {
  const durationMs = Number(value);
  if (!Number.isFinite(durationMs) || durationMs <= 0) return '';
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  if (durationMs < 10_000) return `${(durationMs / 1000).toFixed(2)}s`;
  if (durationMs < 60_000) return `${(durationMs / 1000).toFixed(1)}s`;
  const minutes = Math.floor(durationMs / 60_000);
  const seconds = Math.round((durationMs % 60_000) / 1000);
  return `${minutes}m${seconds ? ` ${seconds}s` : ''}`;
}

function _toolDurationSuffix(tool) {
  const value = Math.max(0, Number(tool?.durationMsMax || tool?.durationMsAvg || tool?.durationMsTotal || 0));
  const label = _fmtDuration(value);
  if (!label) return '';
  return ` · ${label}${Number(tool?.durationMsMax || 0) > 0 && Number(tool?.calls || 0) > 1 ? ' max' : ''}`;
}

function _fmtTokens(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) { const m = n / 1_000_000; return `${m >= 10 ? m.toFixed(0) : m.toFixed(1)}m`; }
  if (n >= 1_000) { const k = n / 1_000; return `${k >= 100 ? k.toFixed(0) : k.toFixed(1)}k`; }
  return String(Math.round(n));
}

function _estimateTokensFromText(text) {
  const raw = String(text || '');
  if (!raw) return 0;
  return Math.max(1, Math.ceil(raw.length / 4));
}

function _displayLimit(data, currentState = {}) {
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

// Trailing debounce with a max-wait. A plain debounce (clear + re-arm on every
// event) never fired while tool events kept arriving faster than the delay, so
// the context meter froze for the whole working phase of a turn.
const MOBILE_CONTEXT_REFRESH_MAX_WAIT_MS = 1500;
let _refreshFirstQueuedAt = 0;
function _scheduleRefresh(sessionId, delayMs = 500) {
  const now = Date.now();
  if (!_refreshFirstQueuedAt) _refreshFirstQueuedAt = now;
  const maxDue = _refreshFirstQueuedAt + MOBILE_CONTEXT_REFRESH_MAX_WAIT_MS;
  const due = Math.min(now + Math.max(0, Number(delayMs) || 0), maxDue);
  if (_refreshTimer) clearTimeout(_refreshTimer);
  _refreshTimer = setTimeout(() => {
    _refreshTimer = 0;
    _refreshFirstQueuedAt = 0;
    _refresh(String(sessionId || (typeof _getSessionId === 'function' ? _getSessionId() : '') || _lastSessionId || ''), {});
  }, Math.max(0, due - now));
}

function _scheduleFreshnessRefresh(delayMs = _open || _liveTurn?.active ? MOBILE_CONTEXT_REFRESH_INTERVAL_MS : 30000) {
  if (_freshnessTimer) clearTimeout(_freshnessTimer);
  if (!document.getElementById('pm-ctx-chip')) return;
  _freshnessTimer = setTimeout(() => {
    _freshnessTimer = 0;
    const sessionId = String(typeof _getSessionId === 'function' ? _getSessionId() : _lastSessionId || '').trim();
    const refresh = document.visibilityState === 'hidden' || !sessionId || !document.getElementById('pm-ctx-chip')
      ? Promise.resolve()
      : _refresh(sessionId);
    Promise.resolve(refresh)
      .catch(() => {})
      .finally(() => _scheduleFreshnessRefresh());
  }, Math.max(1000, Number(delayMs) || MOBILE_CONTEXT_REFRESH_INTERVAL_MS));
}

function _resetLiveTurn(sessionId) {
  _scheduleFreshnessRefresh(MOBILE_CONTEXT_REFRESH_INTERVAL_MS);
  const sid = String(sessionId || '').trim();
  _liveTurn = sid ? {
    sessionId: sid,
    active: true,
    startedAt: Date.now(),
    settledAt: 0,
    toolResultTokens: 0,
    toolResultBytes: 0,
    toolDurationMsTotal: 0,
    toolDurationMsMax: 0,
    tools: new Map(),
  } : null;
  _scheduleRefresh(sid, 0);
}

function _settleLiveTurn(sessionId) {
  if (!_liveTurn || String(_liveTurn.sessionId || '') !== String(sessionId || '')) return;
  const live = _liveTurn;
  live.active = false;
  live.settledAt = Date.now();
  _scheduleRefresh(sessionId, 450);
  setTimeout(() => {
    if (_liveTurn !== live) return;
    if (Date.now() - Number(live.settledAt || 0) < 7000) return;
    _liveTurn = null;
    _scheduleRefresh(sessionId, 0);
  }, 7500);
}

function _recordLiveToolResult(sessionId, evt = {}) {
  const sid = String(sessionId || (typeof _getSessionId === 'function' ? _getSessionId() : '') || _lastSessionId || '').trim();
  if (!sid) return;
  if (!_liveTurn || String(_liveTurn.sessionId || '') !== sid) _resetLiveTurn(sid);
  if (!_liveTurn) return;
  const telemetry = evt?.extra?.telemetry || evt?.telemetry || {};
  const resultText = String(evt?.result || evt?.output || evt?.error || '');
  const resultTokens = Math.max(0, Number(telemetry.resultTokens || telemetry.result_tokens || 0))
    || _estimateTokensFromText(resultText);
  if (resultTokens <= 0) return;
  const resultBytes = Math.max(0, Number(telemetry.resultBytes || telemetry.result_bytes || resultText.length || 0));
  const durationMsRaw = Number(telemetry.durationMs || telemetry.duration_ms || evt?.durationMs || evt?.elapsedMs || evt?.elapsed_ms || 0);
  const durationMs = Number.isFinite(durationMsRaw) ? Math.max(0, Math.round(durationMsRaw)) : 0;
  const action = String(evt?.action || evt?.tool || evt?.name || 'tool').trim() || 'tool';
  _liveTurn.active = true;
  _liveTurn.toolResultTokens += resultTokens;
  _liveTurn.toolResultBytes += resultBytes;
  if (durationMs > 0) {
    _liveTurn.toolDurationMsTotal = Math.max(0, Number(_liveTurn.toolDurationMsTotal || 0)) + durationMs;
    _liveTurn.toolDurationMsMax = Math.max(Math.max(0, Number(_liveTurn.toolDurationMsMax || 0)), durationMs);
  }
  const tool = _liveTurn.tools.get(action) || { tool: action, calls: 0, resultTokens: 0, resultBytes: 0, durationMsTotal: 0, durationMsMax: 0 };
  tool.calls += 1;
  tool.resultTokens += resultTokens;
  tool.resultBytes += resultBytes;
  if (durationMs > 0) {
    tool.durationMsTotal += durationMs;
    tool.durationMsMax = Math.max(tool.durationMsMax, durationMs);
  }
  _liveTurn.tools.set(action, tool);
  _scheduleRefresh(sid, 900);
}

function _applyLiveOverlay(data) {
  // Live tool events schedule an authoritative server refresh; do not add
  // speculative tokens to the bar or breakdown between snapshots.
  return data;
}

function _contextSnapshotForSession(sessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid) return { data: null, pressure: null };
  let snapshot = _contextSnapshotsBySession.get(sid);
  if (!snapshot) {
    const cached = readContextWindowCache(sid);
    snapshot = {
      data: cached?.data || null,
      pressure: cached?.pressure || null,
    };
    _contextSnapshotsBySession.set(sid, snapshot);
  }
  return snapshot;
}

function _mergedContextSnapshot(snapshot) {
  const data = snapshot?.data;
  const pressure = snapshot?.pressure;
  if (data) {
    return {
      ...data,
      pressureTokens: pressure?.success !== false ? pressure?.pressureTokens : undefined,
      pressureContextWindowTokens: pressure?.success !== false ? pressure?.contextWindowTokens : undefined,
    };
  }
  if (pressure) {
    return {
      success: true,
      pressureTokens: pressure.pressureTokens,
      pressureContextWindowTokens: pressure.contextWindowTokens,
      contextWindowTokens: pressure.contextWindowTokens,
      currentState: { rows: [] },
    };
  }
  return null;
}

function _gaugeClass(pct) {
  const p = Number(pct) || 0;
  if (p >= 90) return 'crit';
  if (p >= 75) return 'warn';
  return 'ok';
}

function _fmtRelative(diffMs) {
  if (diffMs <= 0) return 'soon';
  const mins = Math.round(diffMs / 60000);
  if (mins < 60) return `in ${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 48) {
    const rem = mins % 60;
    return rem ? `in ${hrs}h ${rem}m` : `in ${hrs}h`;
  }
  return `in ${Math.round(hrs / 24)}d`;
}

// Exact reset time. Short windows show a clock time ("at 11:08 AM"); weekly /
// multi-day windows show date AND time ("Jun 18, 11:08 AM"). A relative hint is
// appended in parentheses. `label` lets us detect the weekly windows.
function _fmtReset(iso, label) {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diff = ts - Date.now();
  if (diff <= 0) return 'resets now';
  const d = new Date(ts);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const rel = _fmtRelative(diff);
  const isLong = /week|day|opus/i.test(String(label || '')) || diff >= 24 * 3600 * 1000;
  if (isLong) {
    const date = d.toLocaleDateString([], { month: 'short', day: 'numeric' });
    return `resets ${date}, ${time} (${rel})`;
  }
  return `resets at ${time} (${rel})`;
}

export function renderMobileContextChip() {
  return `
    <button type="button" class="pm-ctx-chip" id="pm-ctx-chip" aria-label="Context window" aria-expanded="false" title="Context window">
      <span class="pm-ctx-chip-ring" id="pm-ctx-chip-ring"></span>
    </button>
    <div class="pm-ctx-popover" id="pm-ctx-popover" hidden role="dialog" aria-label="Context window">
      <button type="button" class="pm-ctx-toggle" id="pm-ctx-toggle" aria-expanded="false">
        <div class="pm-ctx-head">
          <span id="pm-ctx-head-label">Context window<svg class="pm-ctx-chevron" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 6 15 12 9 18"/></svg></span>
          <span id="pm-ctx-total">…</span>
        </div>
        <div class="pm-ctx-track" aria-hidden="true"><div class="pm-ctx-fill" id="pm-ctx-fill"></div></div>
      </button>
      <div class="pm-ctx-metrics" id="pm-ctx-metrics" hidden></div>
      <div class="pm-ctx-plan" id="pm-ctx-plan" hidden>
        <div class="pm-ctx-plan-head">Plan usage</div>
        <div class="pm-ctx-plan-body" id="pm-ctx-plan-body"></div>
      </div>
    </div>
  `;
}

function _setExpanded(expanded) {
  _expanded = !!expanded;
  const metrics = document.getElementById('pm-ctx-metrics');
  const toggle = document.getElementById('pm-ctx-toggle');
  if (metrics) metrics.hidden = !expanded;
  if (toggle) toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
}

function _renderRows(rows, windowTokens, depth = 0) {
  const source = Array.isArray(rows) ? rows : [];
  return source.map((row) => {
    const tokens = Math.max(0, Number(row?.tokens || 0));
    const pct = windowTokens > 0 ? `${((tokens / windowTokens) * 100).toFixed(1)}%` : '';
    const pctText = row?.percentLabel ? String(row.percentLabel) : (row?.percentBasis === 'window' ? pct : '');
    const children = Array.isArray(row?.children) ? row.children.filter(Boolean) : [];
    const rowId = String(row?.id || row?.label || `row_${depth}`);
    const expandable = children.length > 0;
    const expanded = expandable && _expandedRows.has(rowId);
    const tag = expandable ? 'button' : 'div';
    const typeAttr = expandable ? ' type="button"' : '';
    const dataAttr = expandable ? ` data-pm-ctx-row-id="${escapeHtml(rowId)}" aria-expanded="${expanded ? 'true' : 'false'}"` : '';
    const caret = expandable ? `<span class="pm-ctx-caret" aria-hidden="true">${expanded ? '&#9662;' : '&#9656;'}</span>` : '';
    const estimate = row?.estimated ? '<span class="pm-ctx-estimate">est</span>' : '';
    const childHtml = expanded ? _renderRows(children, windowTokens, depth + 1) : '';
    return `<${tag}${typeAttr}${dataAttr} class="pm-ctx-row${expandable ? ' is-expandable' : ''}${depth > 0 ? ' is-child' : ''}" style="--pm-ctx-depth:${Math.max(0, depth)};"><span>${caret}${escapeHtml(row?.label || 'Context')}${estimate}</span><span class="pm-ctx-row-val">${_fmtTokens(tokens)}</span><span class="pm-ctx-row-pct">${escapeHtml(pctText)}</span></${tag}>${childHtml}`;
  }).join('');
}

function _renderContext(data) {
  data = _applyLiveOverlay(data);
  const ring = document.getElementById('pm-ctx-chip-ring');
  const chip = document.getElementById('pm-ctx-chip');
  const fill = document.getElementById('pm-ctx-fill');
  const total = document.getElementById('pm-ctx-total');
  const headLabel = document.getElementById('pm-ctx-head-label');
  const metrics = document.getElementById('pm-ctx-metrics');
  if (!data || data.success === false) {
    if (ring) ring.style.setProperty('--pm-ctx-deg', '0deg');
    if (fill) fill.style.width = '0%';
    if (total) total.textContent = 'Unavailable';
    if (headLabel) headLabel.innerHTML = 'Context window<svg class="pm-ctx-chevron" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 6 15 12 9 18"/></svg>';
    if (metrics) metrics.innerHTML = '';
    return;
  }
  const currentState = data.currentState || {};
  const current = resolveActiveContextTokens({
    currentStateTokens: data.currentStateTokens || currentState.currentStateTokens || data.currentInputTokens,
    pressureTokens: data.pressureTokens || currentState.pressureTokens,
    fallbackTokens: data.activeContextTokens || currentState.activeContextTokens,
  });
  const windowTokens = Math.max(0, Number(data.pressureContextWindowTokens || 0)) || _displayLimit(data, currentState);
  const percent = windowTokens > 0 ? Math.min(100, Math.max(0, (current / windowTokens) * 100)) : 0;
  if (ring) ring.style.setProperty('--pm-ctx-deg', `${Math.round(percent * 3.6)}deg`);
  if (chip) chip.title = `Context window: ${_fmtTokens(current)} / ${_fmtTokens(windowTokens)} tokens`;
  if (fill) fill.style.width = `${percent.toFixed(1)}%`;
  if (headLabel) headLabel.innerHTML = `Context window<svg class="pm-ctx-chevron" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 6 15 12 9 18"/></svg>`;
  if (total) total.textContent = `${_fmtTokens(current)} / ${_fmtTokens(windowTokens)} (${Math.round(percent)}%)`;

  const rows = Array.isArray(currentState.rows) ? currentState.rows : [];
  if (metrics) {
    metrics.innerHTML = _renderRows(rows, windowTokens);
  }
}

import { contextCredit, paintCredit } from '../components/context-credits.js';
function _renderPlan() {
  const wrap = document.getElementById('pm-ctx-plan');
  const body = document.getElementById('pm-ctx-plan-body');
  if (!wrap || !body) return;
  const providers = (_planData && Array.isArray(_planData.providers)) ? _planData.providers : [];
  const activeProvider = String(_activeProvider || '').toLowerCase();
  const activeAccount = String(_activeAccountId || '').trim();
  const credit = contextCredit(_planData,activeProvider,activeAccount);
  if (credit) return paintCredit(body,wrap,credit);
  const matches = providers.filter((p) => String(p.provider).toLowerCase() === activeProvider);
  const prov = (activeAccount
    ? matches.find((p) => String(p.account_id || '') === activeAccount)
    : null)
    || (activeAccount && ['anthropic','openai'].includes(activeProvider) ? null : matches.find(p => p.windows?.length) || matches[0]);
  if (!prov) { wrap.hidden = true; body.innerHTML = ''; return; }

  const windows = Array.isArray(prov.windows) ? prov.windows : [];
  let html = '';
  if (windows.length) {
    html += windows.map((w) => {
      const pct = Math.max(0, Math.min(100, Number(w.used_percent) || 0));
      const left = (100 - pct).toFixed(0);
      const reset = _fmtReset(w.reset_at || w.resets_at, w.label);
      return `
        <div class="pm-ctx-gauge">
          <div class="pm-ctx-gauge-head"><span>${escapeHtml(w.label || '')}</span><span class="pm-ctx-gauge-pct">${left}% left</span></div>
          <div class="pm-ctx-gauge-track"><div class="pm-ctx-gauge-fill ${_gaugeClass(pct)}" style="width:${pct}%"></div></div>
          ${w.detail ? `<div class="pm-ctx-gauge-reset">${escapeHtml(w.detail)}</div>` : ''}
          ${reset ? `<div class="pm-ctx-gauge-reset">${escapeHtml(reset)}</div>` : ''}
        </div>`;
    }).join('');
  }
  if (!windows.length) {
    if (prov.usage_scope === 'model') {
      html += `<div class="pm-ctx-plan-tokens">Codex Spark usage is currently unavailable.</div>`;
    } else {
      const t = prov.tokens || {};
      if (prov.error) html += `<div class="pm-ctx-plan-tokens">${escapeHtml(prov.error)}</div>`;
      if (Number(t.calls || 0) > 0) html += `<div class="pm-ctx-plan-tokens">${_fmtTokens(t.total || 0)} tokens · ${Number(t.calls || 0)} calls tracked</div>`;
    }
  }
  body.innerHTML = html;
  wrap.hidden = false;
}

async function _refresh(sessionId, { force = false, provider = '', accountId = '' } = {}) {
  if (document.visibilityState === 'hidden' || !document.getElementById('pm-ctx-chip')) return;
  const seq = ++_refreshSeq;
  const sid = String(sessionId || _lastSessionId || '').trim();
  _lastSessionId = sid;
  const providerOverride = String(provider || '').trim().toLowerCase();
  const accountOverride = String(accountId || '').trim();
  if (force) {
    _planFetchAt = 0;
    _planData = null;
    _renderPlan();
    if (providerOverride) _activeProvider = providerOverride;
    else if (typeof _getProvider === 'function') _activeProvider = String(_getProvider() || '').trim().toLowerCase();
    else _activeProvider = '';
    if (accountOverride) _activeAccountId = accountOverride;
    else if (typeof _getAccountId === 'function') _activeAccountId = String(_getAccountId() || '').trim();
    else _activeAccountId = '';
  } else {
    if (providerOverride) _activeProvider = providerOverride;
    else if (!_activeProvider && typeof _getProvider === 'function') {
      _activeProvider = String(_getProvider() || '').trim().toLowerCase();
    }
    if (accountOverride) _activeAccountId = accountOverride;
    else if (!_activeAccountId && typeof _getAccountId === 'function') {
      _activeAccountId = String(_getAccountId() || '').trim();
    }
  }

  // Context window for the active session.
  try {
    if (sid) {
      const snapshot = _contextSnapshotForSession(sid);
      // The composition endpoint is intentionally a bounded next-call slice.
      // The number in the gauge is the agent's full active context for this
      // thread, so pair those rows with the estimator used by compaction.
      const encodedSessionId = encodeURIComponent(sid);
      const [data, pressure] = await Promise.all([
        mobileGatewayFetch(`/api/sessions/${encodedSessionId}/context-window`),
        mobileGatewayFetch(`/api/sessions/${encodedSessionId}/context-pressure`).catch(() => null),
      ]);
      const hasData = !!(data && data.success !== false);
      const hasPressure = !!(pressure && pressure.success !== false);
      // Preserve the last good session snapshot when the gateway is briefly
      // restarting. Each endpoint can recover independently, so merge the
      // successful half instead of replacing the ring with zero/unavailable.
      if (hasData) snapshot.data = data;
      if (hasPressure) snapshot.pressure = pressure;
      if (hasData || hasPressure) writeContextWindowCache(sid, snapshot);
      const merged = _mergedContextSnapshot(snapshot);
      if (seq === _refreshSeq) _renderContext(merged);
    } else if (seq === _refreshSeq) {
      _renderContext(null);
    }
  } catch {
    // A transport exception (for example while the gateway reconnects) must
    // not erase the last good session snapshot from the ring.
    if (seq === _refreshSeq) _renderContext(_mergedContextSnapshot(_contextSnapshotForSession(sid)));
  }

  // Active provider/account (for plan-usage scoping) + usage limits. Model-change
  // events force this cache so plan usage updates with the context ring.
  try {
    if (sessionId && sessionId !== 'mobile_default' && (!providerOverride || !accountOverride)) {
      const routeData = await mobileGatewayFetch(`/api/sessions/${encodeURIComponent(sessionId)}/model-route`).catch(() => null);
      if (seq !== _refreshSeq) return;
      const effective = routeData?.chatModelRoute?.effective || {};
      if (!accountOverride && effective.providerId) _activeAccountId = '';
      if (!providerOverride && effective.providerId) _activeProvider = String(effective.providerId).trim().toLowerCase();
      if (!accountOverride && effective.accountId) _activeAccountId = String(effective.accountId).trim();
    }
    if (!_activeProvider || !_activeAccountId) {
      const scopedProvider = typeof _getProvider === 'function' ? String(_getProvider() || '').trim().toLowerCase() : '';
      const scopedAccount = typeof _getAccountId === 'function' ? String(_getAccountId() || '').trim() : '';
      if (!_activeProvider && scopedProvider) _activeProvider = scopedProvider;
      if (!_activeAccountId && scopedAccount && scopedProvider === _activeProvider) _activeAccountId = scopedAccount;
      if (!_activeProvider || !_activeAccountId) {
        const p = await mobileGatewayFetch('/api/settings/provider');
        if (seq !== _refreshSeq) return;
        if (!_activeProvider) _activeProvider = String(p?.llm?.provider || '').toLowerCase();
        if (!_activeAccountId) {
          const providerId = _activeProvider || String(p?.llm?.provider || '').toLowerCase();
          const providerCfg = p?.llm?.providers?.[providerId] || {};
          _activeAccountId = String(
            providerCfg.defaultAccountId
            || (p?.llm?.provider === providerId && p?.llm?.accountId)
            || '',
          ).trim();
        }
      }
    }
    const now = Date.now();
    if (force || !_planData || now - _planFetchAt > 60000) {
      const lim = await mobileGatewayFetch('/api/usage/limits');
      if (seq !== _refreshSeq) return;
      if (lim && lim.success !== false) { _planData = lim; _planFetchAt = now; }
    }
    if (seq === _refreshSeq) _renderPlan();
    if (force) console.info('[mobile context] refreshed after model change', { sessionId: sid, provider: _activeProvider, accountId: _activeAccountId });
  } catch { /* leave plan hidden */ }
}

function _providerFromModelChange(detail = {}) {
  const modelRef = String(detail?.modelRef || '').trim();
  const slashIdx = modelRef.indexOf('/');
  const provider = String(detail?.provider || detail?.providerId || (slashIdx > 0 ? modelRef.slice(0, slashIdx) : '') || '').trim().toLowerCase();
  const accountId = String(detail?.accountId || detail?.account_id || '').trim();
  if (provider) _activeProvider = provider;
  if (accountId) _activeAccountId = accountId;
  return provider;
}

function _bindModelChangeListener(getSessionId) {
  if (_modelChangeListenerBound) return;
  _modelChangeListenerBound = true;
  window.__pmMobileRefreshContextWindow = (detail = {}) => {
    const sid = String(detail?.sessionId || (typeof getSessionId === 'function' ? getSessionId() : '') || _lastSessionId || '');
    const provider = _providerFromModelChange(detail);
    const accountId = String(detail?.accountId || detail?.account_id || (typeof _getAccountId === 'function' ? _getAccountId() : '') || '').trim();
    return _refresh(sid, { force: true, provider, accountId });
  };
  window.addEventListener('pm-model-changed', (event) => {
    window.__pmMobileRefreshContextWindow?.(event?.detail || {});
  });
  window.addEventListener('pm-mobile-session-changed', (event) => {
    const detail = event?.detail || {};
    const sid = String(detail?.sessionId || '').trim();
    const currentSid = String(typeof _getSessionId === 'function' ? _getSessionId() : _lastSessionId || '').trim();
    if (sid && currentSid && sid !== currentSid) return;
    const provider = _providerFromModelChange(detail);
    const accountId = String(detail?.accountId || detail?.account_id || '').trim();
    _refresh(sid || currentSid, { force: true, provider, accountId });
  });
}

function _close() {
  const pop = document.getElementById('pm-ctx-popover');
  const chip = document.getElementById('pm-ctx-chip');
  if (pop) pop.hidden = true;
  if (chip) {
    chip.hidden = false;
    chip.setAttribute('aria-expanded', 'false');
  }
  _open = false;
  if (_outsideHandler) {
    document.removeEventListener('pointerdown', _outsideHandler, true);
    _outsideHandler = null;
  }
}

function _open_(getSessionId) {
  _scheduleFreshnessRefresh(MOBILE_CONTEXT_REFRESH_INTERVAL_MS);
  const pop = document.getElementById('pm-ctx-popover');
  const chip = document.getElementById('pm-ctx-chip');
  if (!pop || !chip) return;
  _open = true;
  pop.hidden = false;
  chip.setAttribute('aria-expanded', 'true');
  chip.hidden = true;
  _setExpanded(false);
  _refresh(typeof getSessionId === 'function' ? getSessionId() : '');
  // Close when tapping outside the popover or the chip.
  _outsideHandler = (e) => {
    if (pop.contains(e.target) || chip.contains(e.target)) return;
    _close();
  };
  document.addEventListener('pointerdown', _outsideHandler, true);
}

function resumeContextWindow() {
  if (!document.hidden && document.getElementById('pm-ctx-chip')) {
    _scheduleRefresh(_getSessionId?.() || _lastSessionId, 100);
    _scheduleFreshnessRefresh();
  }
}

export function wireMobileContextWindow(page, { getSessionId, getProvider, getAccountId } = {}) {
  const chip = page.querySelector('#pm-ctx-chip');
  const toggle = page.querySelector('#pm-ctx-toggle');
  if (!chip) return;
  _getSessionId = typeof getSessionId === 'function' ? getSessionId : null;
  _getProvider = typeof getProvider === 'function' ? getProvider : null;
  _getAccountId = typeof getAccountId === 'function' ? getAccountId : null;
  _bindModelChangeListener(getSessionId);
  document.addEventListener('visibilitychange', resumeContextWindow);
  window.__pmMobileContextTurnStart = (detail = {}) => _resetLiveTurn(String(detail?.sessionId || (typeof getSessionId === 'function' ? getSessionId() : '') || ''));
  window.__pmMobileContextTurnDone = (detail = {}) => _settleLiveTurn(String(detail?.sessionId || (typeof getSessionId === 'function' ? getSessionId() : '') || ''));
  window.__pmMobileContextStreamEvent = (evt = {}, detail = {}) => {
    const sid = String(detail?.sessionId || evt?.sessionId || (typeof getSessionId === 'function' ? getSessionId() : '') || '');
    if (String(evt?.type || '') === 'tool_result') _recordLiveToolResult(sid, evt);
    else if (['tool_call', 'tool_progress', 'vision_injected', 'runtime_registered'].includes(String(evt?.type || ''))) _scheduleRefresh(sid, 650);
  };
  // Reset transient state for the fresh page render.
  _open = false; _expanded = false; _expandedRows = new Set();
  if (_freshnessTimer) { clearTimeout(_freshnessTimer); _freshnessTimer = 0; }
  if (_outsideHandler) { document.removeEventListener('pointerdown', _outsideHandler, true); _outsideHandler = null; }

  chip.addEventListener('click', (e) => {
    e.stopPropagation();
    if (_open) _close(); else _open_(getSessionId);
  });
  if (toggle) toggle.addEventListener('click', (e) => { e.stopPropagation(); _setExpanded(!_expanded); });
  const metrics = page.querySelector('#pm-ctx-metrics');
  if (metrics) {
    metrics.addEventListener('click', (e) => {
      const row = e.target?.closest?.('[data-pm-ctx-row-id]');
      if (!row) return;
      e.stopPropagation();
      const id = row.dataset.pmCtxRowId;
      if (!id) return;
      if (_expandedRows.has(id)) _expandedRows.delete(id);
      else _expandedRows.add(id);
      _refresh(typeof getSessionId === 'function' ? getSessionId() : '');
    });
  }

  // Pre-load so the ring shows the real fill as soon as the chat opens,
  // not just after the popover is first tapped. Force plan-provider resolve so
  // model switches don't leave a stale OpenAI weekly window on xAI/Grok.
  _refresh(typeof getSessionId === 'function' ? getSessionId() : '', {
    force: true,
    provider: typeof getProvider === 'function' ? getProvider() : '',
    accountId: typeof getAccountId === 'function' ? getAccountId() : '',
  });
  _scheduleFreshnessRefresh();
}
