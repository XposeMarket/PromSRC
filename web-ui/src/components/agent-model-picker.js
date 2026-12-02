/**
 * agent-model-picker.js — shared inline Model picker for the Subagents page
 * and the Team Subagents tab.
 *
 * Mirrors the Settings page: provider list comes from the live extensions
 * catalog (`/api/extensions/catalog?kind=provider`), so every provider the
 * user has installed shows up here too. Models per provider are sourced
 * from the catalog's `runtime.options.staticModels`, with hardcoded
 * fallbacks for the eight built-ins.
 *
 * Behaviour:
 *   - The agent's `model` field is stored as "provider/model" (matches
 *     the Settings agent edit form). Saved via PATCH /api/agents/:id/model.
 *   - Reasoning controls use the selected model's supported effort levels.
 *     They inherit the Settings route by default and save as an explicit
 *     per-agent override via PATCH /api/agents/:id/model.
 */

import { api } from '../api.js';
import { escHtml, bgtToast } from '../utils.js';
import { fetchCredentialedModelProviderIds, filterCredentialedProviderCatalogItems } from './model-provider-credentials.js';
import { formatModelDisplayName } from '../model-display.js';
import { effortOptions, formatReasoningSelectorLabel } from '../reasoning-capabilities.js';

// ── Built-in fallbacks (mirror SettingsPage) ────────────────────────────────
const BUILTIN_PROVIDER_IDS = ['ollama', 'llama_cpp', 'lm_studio', 'openai', 'openai_codex', 'anthropic', 'perplexity', 'gemini', 'xai'];

const BUILTIN_LABELS = {
  ollama:       'Ollama (local)',
  llama_cpp:    'llama.cpp (local)',
  lm_studio:    'LM Studio (local)',
  openai:       'OpenAI',
  openai_codex: 'OpenAI Codex (GPT Plus / Pro)',
  anthropic:    'Anthropic Claude',
  perplexity:   'Perplexity AI',
  gemini:       'Google Gemini',
  xai:          'xAI Grok',
};

const BUILTIN_STATIC_MODELS = {
  openai:       ['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-5.4-pro', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.4-nano', 'gpt-5-pro', 'gpt-5', 'gpt-5-mini', 'gpt-5-nano', 'gpt-5-chat-latest', 'gpt-4.1', 'gpt-4.1-mini', 'gpt-4o', 'gpt-4o-mini', 'o4-mini', 'o3', 'o1'],
  openai_codex: ['chatgpt', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-5.4-codex', 'gpt-5.4-codex-mini', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.3-codex', 'gpt-5.3-codex-spark', 'gpt-5.3', 'gpt-5.2-codex', 'gpt-5.2', 'gpt-5.1-codex-max', 'gpt-5.1-codex-mini', 'gpt-5.1-codex', 'gpt-5.1'],
  anthropic:    ['claude-fable-5-2', 'claude-mythos-5-2', 'claude-fable-5-1', 'claude-fable-5', 'claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-sonnet-5-5', 'claude-sonnet-5', 'claude-sonnet-4-6', 'claude-sonnet-4-5-20250514', 'claude-haiku-5-5', 'claude-haiku-4-5-20251001'],
  perplexity:   ['sonar-pro', 'sonar', 'sonar-reasoning-pro', 'sonar-reasoning', 'sonar-deep-research'],
  gemini:       ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash', 'gemini-1.5-pro', 'gemini-1.5-flash'],
  xai:          ['grok-4.7', 'grok-4.6', 'grok-4.5', 'grok-composer-2.5-fast', 'grok-4.3', 'grok-4.3-latest', 'grok-latest', 'grok-4.20-0309-reasoning', 'grok-4.20-0309-non-reasoning', 'grok-4.20-multi-agent-0309', 'grok-4.20-multi-agent', 'grok-build-0.1'],
};

function _providerSortRank(id) {
  const idx = BUILTIN_PROVIDER_IDS.indexOf(id);
  return idx >= 0 ? idx : BUILTIN_PROVIDER_IDS.length + 100;
}

// ── Caches ──────────────────────────────────────────────────────────────────
let _llmCache = null;
let _catalogCache = null;       // [{ id, name, runtime, ui, ... }]
let _catalogPromise = null;
let _liveModelCache = {};       // providerId -> [model, ...] (from /api/models/test)

async function _fetchCatalog(force) {
  if (_catalogCache && !force) return _catalogCache;
  if (!_catalogPromise || force) {
    _catalogPromise = api('/api/extensions/catalog?kind=provider')
      .then((d) => {
        let items = Array.isArray(d?.items) ? d.items.slice() : [];
        items.sort((a, b) => {
          const r = _providerSortRank(a.id) - _providerSortRank(b.id);
          if (r !== 0) return r;
          return String(a.name || a.id).localeCompare(String(b.name || b.id));
        });
        _catalogCache = items;
        return items;
      })
      .catch(() => {
        // Fallback: synthesize the eight builtins so the picker still works.
        _catalogCache = BUILTIN_PROVIDER_IDS.map((id) => ({
          id, name: BUILTIN_LABELS[id] || id, runtime: {}, ui: {},
        }));
        return _catalogCache;
      });
  }
  return _catalogPromise;
}

async function _fetchLlm(force) {
  if (_llmCache && !force) return _llmCache;
  try {
    const d = await api('/api/settings/provider');
    _llmCache = d?.llm || { providers: {} };
  } catch {
    _llmCache = { providers: {} };
  }
  return _llmCache;
}

function _getCatalogItem(providerId) {
  return (_catalogCache || []).find((p) => p.id === providerId) || null;
}

function _getModelsForProvider(providerId) {
  const item = _getCatalogItem(providerId);
  const fromCatalog = item?.runtime?.options?.staticModels;
  const fromBuiltin = BUILTIN_STATIC_MODELS[providerId];
  const fromLive = _liveModelCache[providerId];
  const merged = [];
  const push = (arr) => { if (Array.isArray(arr)) for (const m of arr) if (m && !merged.includes(String(m))) merged.push(String(m)); };
  // Catalog order is the product source of truth (e.g. xAI: 4.5 → composer → 4.3 → 4.20).
  // Live discovery and builtins only fill gaps so the list does not get jumbled.
  push(fromCatalog);
  push(fromBuiltin);
  push(fromLive);
  // Catalog default model (only if missing — do not reshuffle known lists)
  const def = item?.config?.defaults?.model;
  if (def && !merged.includes(String(def))) merged.unshift(String(def));
  return merged;
}

function _parseAgentModel(raw) {
  const s = String(raw || '').trim();
  if (!s) return { provider: '', model: '' };
  const slash = s.indexOf('/');
  if (slash <= 0) return { provider: '', model: s };
  return { provider: s.slice(0, slash), model: s.slice(slash + 1) };
}

function _providerOptionsHtml(currentProvider) {
  const items = filterCredentialedProviderCatalogItems(_catalogCache || []);
  if (currentProvider && !items.some((item) => item.id === currentProvider)) {
    items.unshift({ id: currentProvider, name: `${currentProvider} (not connected)` });
  }
  const opts = [`<option value="">— Use global default —</option>`];
  for (const p of items) {
    const label = p.name || BUILTIN_LABELS[p.id] || p.id;
    const cat = p.category ? ` · ${p.category}` : '';
    opts.push(`<option value="${escHtml(p.id)}" ${p.id===currentProvider?'selected':''}>${escHtml(label)}${escHtml(cat)}</option>`);
  }
  return opts.join('');
}

function _modelOptionsHtml(provider, currentModel) {
  const list = _getModelsForProvider(provider);
  const merged = Array.from(new Set([currentModel, ...list])).filter(Boolean);
  if (merged.length === 0) {
    return `<option value="">${provider ? '— no models available —' : '— Use global default —'}</option>`;
  }
  return merged.map((m) => `<option value="${escHtml(m)}" ${m===currentModel?'selected':''}>${escHtml(formatModelDisplayName(m, provider))}</option>`).join('');
}

function _reasoningRowHtml(prefix, agentId, provider, model, currentEffort = '', inheritedEffort = '') {
  if (!provider || !model) return '<div style="font-size:10px;color:var(--muted);margin-top:7px">No adjustable reasoning levels for the selected model.</div>';
  const opts = effortOptions(provider, model, true);
  if (!opts.some((value) => value)) return `<div style="font-size:10px;color:var(--muted);margin-top:7px">No adjustable reasoning levels for ${escHtml(formatModelDisplayName(model, provider))}.</div>`;
  const cur = String(currentEffort || '').trim().toLowerCase();
  const inherited = String(inheritedEffort || '').trim().toLowerCase();
  const selected = cur || inherited;
  return `
    <div style="display:flex;align-items:center;gap:8px;margin-top:7px;flex-wrap:wrap">
      <label style="font-size:11px;color:var(--muted);font-weight:700;text-transform:uppercase;letter-spacing:0.04em;min-width:110px;flex:0 0 110px">Reasoning</label>
      <select id="${prefix}-effort-${escHtml(agentId)}" style="flex:1 1 140px;min-width:0;max-width:100%;border:1px solid var(--line);border-radius:7px;padding:5px 8px;font-size:12px;background:var(--panel);color:var(--text)">
        ${opts.map((o) => `<option value="${escHtml(o)}" ${o===selected?'selected':''}>${escHtml(o ? formatReasoningSelectorLabel(o, provider, model) : '— Use provider default —')}${!cur && o === inherited ? ' (inherited)' : ''}</option>`).join('')}
      </select>
      <button onclick="agentModelPickerSaveReasoning('${prefix}','${escHtml(agentId)}')" style="border:1px solid var(--line);background:var(--panel-2);color:var(--muted);border-radius:6px;padding:5px 10px;font-size:11px;font-weight:700;cursor:pointer">Save</button>
    </div>
    <div style="font-size:10px;color:var(--muted);margin-top:3px">${cur ? 'Explicit per-agent override.' : 'Inherited from Settings; choose provider default to clear the override.'}</div>`;
}

// ── Flat "provider/model" choices for single-field forms (schedule editors) ──

/**
 * Model choices grouped by connected provider, for forms that store one
 * "provider/model" string (desktop + mobile schedule editors). Uses the same
 * catalog, credential filter and model lists as the agent picker above.
 */
export async function loadModelRouteChoices() {
  await Promise.all([_fetchCatalog(false), fetchCredentialedModelProviderIds()]);
  return filterCredentialedProviderCatalogItems(_catalogCache || [])
    .map((p) => ({
      providerId: p.id,
      label: p.name || BUILTIN_LABELS[p.id] || p.id,
      models: _getModelsForProvider(p.id).map((m) => ({ value: `${p.id}/${m}`, label: formatModelDisplayName(m, p.id) })),
    }))
    .filter((group) => group.models.length);
}

/** "xai/grok-4.6" -> "Grok 4.6"; '' -> ''. */
export function formatModelRouteLabel(value) {
  const { provider, model } = _parseAgentModel(value);
  return model ? formatModelDisplayName(model, provider) : '';
}

/**
 * <option> list: a default ("Same as main chat") first, then one optgroup per
 * provider. A saved value that is not in the list (provider disconnected, or a
 * model missing from the static list) stays selectable so saving never drops it.
 */
export function modelRouteOptionsHtml(groups, current = '', defaultLabel = 'Same as main chat') {
  const value = String(current || '').trim();
  const known = (groups || []).some((group) => group.models.some((m) => m.value === value));
  const option = (v, label, selected) => `<option value="${escHtml(v)}"${selected ? ' selected' : ''}>${escHtml(label)}</option>`;
  let html = option('', defaultLabel, !value);
  if (value && !known) html += option(value, `${formatModelRouteLabel(value) || value} (current)`, true);
  for (const group of groups || []) {
    html += `<optgroup label="${escHtml(group.label)}">${group.models.map((m) => option(m.value, m.label, m.value === value)).join('')}</optgroup>`;
  }
  return html;
}

// ── Public render ───────────────────────────────────────────────────────────

export function renderAgentModelPicker(agent, prefix) {
  const id = agent.id;
  const explicitRaw = String(agent.model || '').trim();
  const parsed = _parseAgentModel(explicitRaw);
  const eff = String(agent.effectiveModel || '').trim();
  const effSrc = String(agent.effectiveModelSource || '').trim();
  const effectiveParsed = _parseAgentModel(eff);
  // Older agent records may contain a bare model name even though the
  // effective route already resolved it through a concrete provider. Keep the
  // model override intact, but surface that provider so saving the form writes
  // the durable provider/model pair and the reasoning selector can hydrate.
  const effectiveProvider = String(agent.effectiveModelProvider || effectiveParsed.provider || '').trim();
  const effectiveModelName = String(agent.effectiveModelName || effectiveParsed.model || '').trim();
  const provider = parsed.provider || (explicitRaw && effectiveProvider ? effectiveProvider : '');
  const model = parsed.model;
  const reasoningProvider = provider || effectiveProvider;
  const reasoningModel = model || effectiveModelName;
  const inheritedReasoning = String(agent.effectiveReasoningEffort || '').trim();
  const agentReasoning = String(agent.reasoning_effort || '').trim();
  const item = _getCatalogItem(provider);
  const accent = item?.ui?.color || 'var(--brand)';
  return `
    <div id="${prefix}-wrap-${escHtml(id)}" style="background:var(--panel-2);border:1px solid var(--line);border-radius:10px;padding:10px 14px;border-left:3px solid ${escHtml(accent)};max-width:100%;box-sizing:border-box;overflow:hidden">
      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px">
        <div>
          <div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:var(--muted)">Model</div>
          <div style="font-size:11px;color:var(--muted);margin-top:2px">Effective: <code style="background:var(--panel);padding:1px 5px;border-radius:4px">${escHtml(eff || 'inherited')}</code>${effSrc ? ` <span style="opacity:0.7">(${escHtml(effSrc)})</span>` : ''}</div>
        </div>
        <div id="${prefix}-status-${escHtml(id)}" style="font-size:11px;color:var(--muted)"></div>
      </div>

      <div style="display:flex;gap:8px;align-items:center;margin-bottom:6px;flex-wrap:wrap">
        <label style="font-size:11px;color:var(--muted);font-weight:700;text-transform:uppercase;letter-spacing:0.04em;min-width:110px;flex:0 0 110px">Provider</label>
        <select id="${prefix}-provider-${escHtml(id)}" onchange="agentModelPickerOnProviderChange('${prefix}','${escHtml(id)}')" style="flex:1 1 150px;min-width:0;max-width:100%;border:1px solid var(--line);border-radius:7px;padding:5px 8px;font-size:12px;background:var(--panel);color:var(--text)">
          ${_providerOptionsHtml(provider)}
        </select>
        <button onclick="agentModelPickerRefreshLiveModels('${prefix}','${escHtml(id)}')" title="Fetch live models from this provider" style="border:1px solid var(--line);background:var(--panel-2);color:var(--muted);border-radius:6px;padding:5px 10px;font-size:11px;font-weight:600;cursor:pointer;flex:0 0 auto">Fetch models</button>
      </div>

      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        <label style="font-size:11px;color:var(--muted);font-weight:700;text-transform:uppercase;letter-spacing:0.04em;min-width:110px;flex:0 0 110px">Model</label>
        <select id="${prefix}-modelselect-${escHtml(id)}" style="flex:1 1 155px;min-width:0;max-width:100%;border:1px solid var(--line);border-radius:7px;padding:5px 8px;font-size:12px;background:var(--panel);color:var(--text);font-family:'IBM Plex Mono',monospace">
          ${_modelOptionsHtml(provider, model)}
        </select>
        <button onclick="agentModelPickerSaveModel('${prefix}','${escHtml(id)}')" style="border:1px solid var(--brand);background:var(--brand);color:#fff;border-radius:7px;padding:5px 14px;font-size:11px;font-weight:700;cursor:pointer;flex:0 0 auto">Save</button>
        <button onclick="agentModelPickerClearModel('${prefix}','${escHtml(id)}')" style="border:1px solid var(--line);background:var(--panel);color:var(--muted);border-radius:7px;padding:5px 10px;font-size:11px;font-weight:600;cursor:pointer;flex:0 0 auto">Clear</button>
      </div>

      <div id="${prefix}-reasoning-${escHtml(id)}">${_reasoningRowHtml(prefix, id, reasoningProvider, reasoningModel, agentReasoning, inheritedReasoning)}</div>
    </div>`;
}

/**
 * Call after injecting the rendered HTML. Loads the catalog and live provider
 * config, then re-renders the picker so the dropdowns include all installed
 * providers and the reasoning row reflects actual server state.
 */
export async function agentModelPickerHydrate(prefix, agent) {
  await Promise.all([_fetchCatalog(false), _fetchLlm(true), fetchCredentialedModelProviderIds()]);
  const wrap = document.getElementById(`${prefix}-wrap-${agent.id}`);
  if (!wrap) return;
  // Replace the whole inner HTML so provider+model dropdowns get the
  // catalog-sourced options.
  const newHtml = renderAgentModelPicker(agent, prefix);
  // Extract inner so we don't double-wrap; replace the wrap node.
  const tmp = document.createElement('div');
  tmp.innerHTML = newHtml.trim();
  const fresh = tmp.firstElementChild;
  if (fresh) wrap.replaceWith(fresh);
}

// ── Window-exposed handlers (called from inline onchange/onclick) ───────────

window.agentModelPickerOnProviderChange = function (prefix, agentId) {
  const provSel = document.getElementById(`${prefix}-provider-${agentId}`);
  const provider = provSel?.value || '';
  const mdlSel = document.getElementById(`${prefix}-modelselect-${agentId}`);
  if (mdlSel) mdlSel.innerHTML = _modelOptionsHtml(provider, '');
  const reasoningEl = document.getElementById(`${prefix}-reasoning-${agentId}`);
  if (reasoningEl) {
    reasoningEl.innerHTML = _reasoningRowHtml(prefix, agentId, provider, mdlSel?.value || '', '', '');
  }
};

window.agentModelPickerRefreshLiveModels = async function (prefix, agentId) {
  const provSel = document.getElementById(`${prefix}-provider-${agentId}`);
  const provider = provSel?.value || '';
  const status = document.getElementById(`${prefix}-status-${agentId}`);
  if (!provider) {
    if (status) status.textContent = 'Pick a provider first.';
    return;
  }
  if (status) status.textContent = 'Fetching live models…';
  try {
    const llm = await _fetchLlm(true);
    const cfg = (llm.providers || {})[provider] || {};
    // Build the same payload Settings sends.
    const payload = { llm: { provider, providers: { [provider]: cfg } } };
    const data = await api('/api/models/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const list = Array.isArray(data?.models) ? data.models.map((m) => (typeof m === 'string' ? m : (m?.name || String(m)))) : [];
    if (list.length) {
      _liveModelCache[provider] = list;
      const mdlSel = document.getElementById(`${prefix}-modelselect-${agentId}`);
      const selectedModel = mdlSel?.value || '';
      if (mdlSel) mdlSel.innerHTML = _modelOptionsHtml(provider, selectedModel);
      if (status) status.textContent = `Loaded ${list.length} live model(s).`;
    } else {
      if (status) status.textContent = data?.error ? `Error: ${data.error}` : 'No models returned. Provider may need credentials.';
    }
  } catch (err) {
    if (status) status.textContent = `Error: ${err?.message || err}`;
  }
};

function _findCachedAgentRefresher(prefix, agentId) {
  const fn = window.__agentModelPickerOnSaved && window.__agentModelPickerOnSaved[prefix];
  if (typeof fn === 'function') {
    try { fn(agentId); } catch {}
  }
}

window.agentModelPickerSaveModel = async function (prefix, agentId) {
  const provSel = document.getElementById(`${prefix}-provider-${agentId}`);
  const selectEl = document.getElementById(`${prefix}-modelselect-${agentId}`);
  const status = document.getElementById(`${prefix}-status-${agentId}`);
  const provider = (provSel?.value || '').trim();
  const mdl = (selectEl?.value || '').trim();
  if (provider && !mdl) { if (status) status.textContent = 'Pick a model from the dropdown.'; return; }
  const fullModel = provider ? (mdl ? `${provider}/${mdl}` : '') : mdl;
  if (status) status.textContent = 'Saving…';
  try {
    await api(`/api/agents/${encodeURIComponent(agentId)}/model`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: fullModel }),
    });
    if (status) status.textContent = `Saved: ${fullModel || '(default)'}`;
    bgtToast('Model updated', `${agentId} → ${fullModel || 'default'}`);
    _findCachedAgentRefresher(prefix, agentId);
  } catch (err) {
    if (status) status.textContent = `Error: ${err?.message || err}`;
  }
};

window.agentModelPickerClearModel = async function (prefix, agentId) {
  const status = document.getElementById(`${prefix}-status-${agentId}`);
  if (status) status.textContent = 'Clearing…';
  try {
    await api(`/api/agents/${encodeURIComponent(agentId)}/model`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: '' }),
    });
    if (status) status.textContent = 'Cleared (using default).';
    bgtToast('Model cleared', `${agentId} now uses the effective default`);
    _findCachedAgentRefresher(prefix, agentId);
  } catch (err) {
    if (status) status.textContent = `Error: ${err?.message || err}`;
  }
};

window.agentModelPickerSaveReasoning = async function (prefix, agentId) {
  const status = document.getElementById(`${prefix}-status-${agentId}`);
  if (status) status.textContent = 'Saving reasoning override…';
  const sel = document.getElementById(`${prefix}-effort-${agentId}`);
  const reasoningEffort = (sel?.value || '').trim();
  try {
    await api(`/api/agents/${encodeURIComponent(agentId)}/model`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reasoning_effort: reasoningEffort }),
    });
    if (status) status.textContent = reasoningEffort ? 'Reasoning override saved.' : 'Reasoning cleared (using Settings default).';
    bgtToast('Reasoning updated', reasoningEffort ? `${agentId} → ${reasoningEffort}` : `${agentId} now uses the Settings default`);
    _findCachedAgentRefresher(prefix, agentId);
  } catch (err) {
    if (status) status.textContent = `Error: ${err?.message || err}`;
  }
};

export function registerAgentModelPickerOnSaved(prefix, callback) {
  window.__agentModelPickerOnSaved = window.__agentModelPickerOnSaved || {};
  window.__agentModelPickerOnSaved[prefix] = callback;
}

// Pre-warm caches so the first hydrated picker uses the credentialed provider list.
_fetchCatalog(false);
_fetchLlm(false);
fetchCredentialedModelProviderIds();
