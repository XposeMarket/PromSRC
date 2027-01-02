// Load, refresh and test provider models; build the provider payload.
import { api } from '../../api.js';
import { escHtml } from '../../utils.js';
import { fetchCredentialedModelProviderIds } from '../../components/model-provider-credentials.js';
import { validEffort } from '../../reasoning-capabilities.js';
import { formatModelDisplayName, relabelModelSelect } from '../../model-display.js';
import { refreshModelsPage } from '../../settings/models-page.js';
import { setSettingsStatus } from './settings-icons.js';
import { SETTINGS_DATA_CACHE_TTL_MS, _withSettingsCache } from './settings-cache.js';
import {
  applyDynamicProviderConfig, collectDynamicProviderConfig, ensureProviderCatalogUIReady, hydrateBuiltInProviderAccountControls,
  onProviderChange, rememberSavedProviderAccountIds, renderDynamicProviderPanels, renderProviderAccountsList,
  renderProviderSelectors, syncProviderStateSummary,
} from './provider-panels.js';
import {
  ensureSelectOption, getProviderAccountLabelId, getProviderCatalogItems, getProviderConfigFromCache, getProviderModelControl,
  getProviderModelFallbacks, getProviderSettingsFieldId, getProviderStaticModels, getSelectOptionValues,
  getSelectedProviderAccountId, normalizeModelList, normalizeProviderAccountsForUI, setProviderStatusMessage, uniqueStrings,
} from './provider-catalog.js';
import { renderModelsUsage } from './provider-usage.js';
import { loadSessionCompactionSettings } from './chat-context.js';
import { refreshCodexStatus } from './auth-codex.js';
import { refreshXaiStatus } from './auth-xai.js';
import { refreshAnthropicStatus, syncAnthropicReasoningControls } from './auth-anthropic.js';
import { resetModelsSaveProgress } from './save.js';
import { ensureModelsSections, loadAgentModelDefaults } from './agent-model-defaults.js';
import { loadBrainModelConfig } from './brain-models.js';

let _pendingModelStatusProbeTimer = null;

// --- Provider-aware Model Settings ------------------------------------------

export const BUILTIN_PROVIDER_IDS = ['ollama', 'llama_cpp', 'lm_studio', 'openai', 'openai_codex', 'anthropic', 'perplexity', 'gemini'];

export async function fetchProviderModelsForPicker(providerId, options = {}) {
  const {
    refreshOpenAI = true,
    includeLive = true,
  } = options;

  let models = uniqueStrings([...getProviderModelFallbacks(providerId), ...getProviderModelsFromUI(providerId)]);

  if (providerId === 'openai' && refreshOpenAI) {
    try {
      await refreshOpenAIModels(true);
      models = uniqueStrings([...models, ...getProviderModelsFromUI(providerId)]);
    } catch {}
  }

  // Codex OAuth and OpenAI API-key catalogs are separate products. The generic
  // model-test endpoint can reflect the active OpenAI API config, so never merge
  // that response into an openai_codex picker.
  if (includeLive && providerId !== 'openai_codex') {
    try {
      const llm = buildProviderPayload();
      llm.provider = providerId;
      const data = await api('/api/models/test', { method: 'POST', body: JSON.stringify({ llm }) });
      models = uniqueStrings([...models, ...normalizeModelList(data?.models)]);
    } catch {}
  }

  return models;
}

function setProviderModelOptions(providerId, models) {
  const control = getProviderModelControl(providerId);
  if (!control || !Array.isArray(models) || !models.length) return;
  const unique = Array.from(new Set(models.map(v => String(v || '').trim()).filter(Boolean)));
  if (!unique.length) return;
  const current = String(control.value || '').trim();
  if (control.tagName === 'SELECT') {
    control.innerHTML = unique.map(m => `<option value="${escHtml(m)}">${escHtml(formatModelDisplayName(m, providerId))}</option>`).join('');
    if (current && unique.includes(current)) control.value = current;
    else if (current) {
      // Never swap a saved model for the first listed one; keep it (shown as unavailable).
      ensureSelectOption(control, current);
      const kept = Array.from(control.options).find((option) => option.value === current);
      if (kept) kept.dataset.injected = 'saved';
      control.value = current;
    } else control.value = unique[0];
  } else if (!current) {
    control.value = unique[0];
  }
}

function getProviderModelsFromUI(providerId) {
  const control = getProviderModelControl(providerId);
  const controlModels = control?.tagName === 'SELECT'
    ? Array.from(control.options || []).filter(o => o.dataset?.injected !== 'saved').map(o => o.value).filter(Boolean)
    : (control?.value ? [String(control.value).trim()] : []);
  return uniqueStrings([...getProviderStaticModels(providerId), ...controlModels]);
}

export async function refreshCredentialedRoutingProviderChoices() {
  await fetchCredentialedModelProviderIds(true);
  renderProviderSelectors();
}

function scheduleModelStatusRefresh(prov) {
  if (_pendingModelStatusProbeTimer) return;
  _pendingModelStatusProbeTimer = setTimeout(() => {
    _pendingModelStatusProbeTimer = null;
    if (document?.visibilityState === 'hidden') return;
    if (window.settingsTab !== 'models') return;
    Promise.allSettled([
      refreshCodexStatus(),
      refreshAnthropicStatus(),
      refreshXaiStatus(),
      prov === 'openai' ? refreshOpenAIModels(true) : Promise.resolve(),
    ]).catch(() => {});
  }, 120);
}

export async function loadModelSettings() {
  // Fresh values from the server: forget any half-finished save.
  resetModelsSaveProgress();
  ensureModelsSections();
  window._llmSettingsLoadedToUI = false;
  const providerBoot = ensureProviderCatalogUIReady()
    .then(() => fetchCredentialedModelProviderIds(true))
    .then(() => ({ ok: true }))
    .catch(() => ({ ok: false }));

  const loadFromApi = () => api('/api/settings/provider', { timeoutMs: 8000 });
  const cached = _withSettingsCache({
    key: 'settings-models',
    ttlMs: SETTINGS_DATA_CACHE_TTL_MS.modelSettings,
    fetcher: loadFromApi,
  });

  const applyModelPayload = async (payload) => {
    try {
      const llm = payload?.llm || { provider: 'ollama', providers: {} };
      const prov = llm.provider || 'ollama';
      window._llmSettingsCache = llm;
      rememberSavedProviderAccountIds(llm);
      renderProviderSelectors();
      renderDynamicProviderPanels();
      hydrateBuiltInProviderAccountControls();
      renderProviderAccountsList();
      const provSel = document.getElementById('settings-llm-provider');
      if (provSel) provSel.value = prov;

      const pc = llm.providers || {};
      const v = (id, val) => {
        const el = document.getElementById(id);
        if (el && val) el.value = val;
      };

      v('settings-ollama-endpoint',  pc.ollama?.endpoint);
      const primaryModelSel = document.getElementById('settings-primary-model');
      const savedOllamaModel = String(pc.ollama?.model || '').trim();
      if (primaryModelSel) {
        primaryModelSel.dataset.savedValue = savedOllamaModel;
        if (savedOllamaModel && !Array.from(primaryModelSel.options || []).find(o => o.value === savedOllamaModel)) {
          primaryModelSel.innerHTML = `<option value="${escHtml(savedOllamaModel)}">${escHtml(savedOllamaModel)}</option>${primaryModelSel.innerHTML}`;
        }
        if (savedOllamaModel) primaryModelSel.value = savedOllamaModel;
      }
      v('settings-llamacpp-endpoint', pc.llama_cpp?.endpoint);
      v('settings-llamacpp-model',    pc.llama_cpp?.model);
      v('settings-lmstudio-endpoint', pc.lm_studio?.endpoint);
      v('settings-lmstudio-model',    pc.lm_studio?.model);
      v('settings-openai-key',        pc.openai?.api_key);
      relabelModelSelect(document.getElementById('settings-openai-model'), 'openai');
      relabelModelSelect(document.getElementById('settings-codex-model'), 'openai_codex');
      if (pc.openai?.model) { const s = document.getElementById('settings-openai-model'); if (s) s.value = pc.openai.model; }
      { const s = document.getElementById('settings-openai-effort'); if (s) s.value = pc.openai?.reasoning_effort || ''; }
      { const s = document.getElementById('settings-openai-speed'); if (s) s.value = pc.openai?.speed || (pc.openai?.fast_mode ? 'fast' : 'standard'); }
      { const s = document.getElementById('settings-openai-tool-choice'); if (s) s.value = 'auto'; }
      if (pc.openai_codex?.model) { const s = document.getElementById('settings-codex-model'); if (s) s.value = pc.openai_codex.model; }
      { const s = document.getElementById('settings-codex-effort'); if (s) s.value = pc.openai_codex?.reasoning_effort || ''; }
      { const s = document.getElementById('settings-astra-low-verbosity'); if (s) s.checked = pc.openai_codex?.astra_low_verbosity !== false; }
      { const s = document.getElementById('settings-codex-speed'); if (s) s.value = pc.openai_codex?.speed || (pc.openai_codex?.fast_mode ? 'fast' : 'standard'); }
      { const s = document.getElementById('settings-codex-tool-choice'); if (s) s.value = pc.openai_codex?.tool_choice || 'auto'; }
      if (pc.anthropic?.model) { const s = document.getElementById('settings-anthropic-model'); if (s) s.value = pc.anthropic.model; }
      { const s = document.getElementById('settings-anthropic-effort'); if (s) s.value = pc.anthropic?.reasoning_effort || ''; }
      v('settings-perplexity-key',    pc.perplexity?.api_key);
      if (pc.perplexity?.model) { const s = document.getElementById('settings-perplexity-model'); if (s) s.value = pc.perplexity.model; }
      { const s = document.getElementById('settings-perplexity-effort'); if (s) s.value = pc.perplexity?.reasoning_effort || ''; }
      v('settings-gemini-key',        pc.gemini?.api_key);
      if (pc.gemini?.model) { const s = document.getElementById('settings-gemini-model'); if (s) s.value = pc.gemini.model; }
      // A saved model the static list no longer offers stays selected (shown as
      // "unavailable" on the Models page) instead of silently falling back on save.
      for (const [providerId, selectId] of [['openai', 'settings-openai-model'], ['openai_codex', 'settings-codex-model'], ['anthropic', 'settings-anthropic-model'], ['perplexity', 'settings-perplexity-model'], ['gemini', 'settings-gemini-model']]) {
        const saved = String(pc[providerId]?.model || '').trim();
        const select = document.getElementById(selectId);
        if (!saved || !select || getSelectOptionValues(select).includes(saved)) continue;
        ensureSelectOption(select, saved);
        const option = Array.from(select.options).find((item) => item.value === saved);
        if (option) option.dataset.injected = 'saved';
        select.value = saved;
      }

      if (pc.anthropic) {
        const resume = document.getElementById('settings-anthropic-resume');
        if (resume) resume.checked = pc.anthropic.resumable_messages !== false;
        const chk = document.getElementById('settings-anthropic-extended-thinking');
        if (chk) {
          chk.checked = !!pc.anthropic.extended_thinking;
          const row = document.getElementById('anthropic-thinking-budget-row');
          if (row) row.style.display = chk.checked ? 'block' : 'none';
        }
        if (pc.anthropic.thinking_budget) {
          const sel = document.getElementById('settings-anthropic-thinking-budget');
          if (sel) sel.value = String(pc.anthropic.thinking_budget);
        }
        const speedSel = document.getElementById('settings-anthropic-speed');
        if (speedSel) speedSel.value = pc.anthropic.speed || (pc.anthropic.fast_mode ? 'fast' : 'standard');
        syncAnthropicReasoningControls();
      }

      getProviderCatalogItems()
        .filter(item => !BUILTIN_PROVIDER_IDS.includes(item.id))
        .forEach(item => applyDynamicProviderConfig(item.id, pc[item.id]));

      window._llmSettingsLoadedToUI = true;
      setTimeout(() => onProviderChange(), 0);
      if (typeof window.applyReasoningPrefsFromProviderConfig === 'function') {
        window.applyReasoningPrefsFromProviderConfig(llm, prov);
      }
      window.syncProviderReasoningControls?.('openai');
      window.syncProviderReasoningControls?.('openai_codex');
      window.syncProviderReasoningControls?.('anthropic');
      syncProviderStateSummary(prov);

      modelsDeferredLoad = Promise.allSettled([
        loadAgentModelDefaults(),
        loadBrainModelConfig(),
        loadSessionCompactionSettings(),
      ]).then(() => { refreshModelsPage(); renderModelsUsage(); }).catch(() => {});
      refreshModelsPage();
      scheduleModelStatusRefresh(prov);
    } catch (e) {
      console.warn('loadModelSettings apply failed:', e);
      window._llmSettingsLoadedToUI = false;
    }
  };

  await providerBoot;

  if (cached.value) {
    await applyModelPayload(cached.value);
    scheduleModelStatusRefresh(cached.value?.llm?.provider || 'ollama');
    if (cached.refreshPromise) {
      cached.refreshPromise.then((fresh) => {
        if (fresh) {
          applyModelPayload(fresh);
          scheduleModelStatusRefresh(fresh?.llm?.provider || 'ollama');
        }
      }).catch((e) => {
        console.warn('loadModelSettings refresh failed:', e);
      });
    }
    return;
  }

  const fresh = await cached.refreshPromise;
  if (fresh) {
    await applyModelPayload(fresh);
    scheduleModelStatusRefresh(fresh?.llm?.provider || 'ollama');
  }
}

export async function refreshProviderModels(providerOverride) {
  const provider = providerOverride || document.getElementById('settings-llm-provider')?.value || 'ollama';
  setProviderStatusMessage(provider, 'info', 'Loading models...');
  try {
    if (!BUILTIN_PROVIDER_IDS.includes(provider)) {
      const models = await fetchProviderModelsForPicker(provider, { refreshOpenAI: provider === 'openai', includeLive: true });
      setProviderModelOptions(provider, models);
      setProviderStatusMessage(
        provider,
        models.length ? 'success' : 'info',
        models.length ? `${models.length} model(s) found.` : 'No models found. Check the provider connection and endpoint.'
      );
      return;
    }
    const llm = buildProviderPayload();
    if (llm.provider !== provider) llm.provider = provider;
    const data = await api('/api/models/test', { method: 'POST', body: JSON.stringify({ llm }) });
    let models = uniqueStrings([
      ...getProviderModelFallbacks(provider),
      ...normalizeModelList(data?.models),
      ...getProviderModelsFromUI(provider),
    ]);
    const primarySel = document.getElementById('settings-primary-model');
    if (provider === 'ollama' && primarySel) {
      const preferredValue = String(primarySel.dataset.savedValue || primarySel.value || '').trim();
      if (preferredValue && !models.includes(preferredValue)) models = [preferredValue, ...models];
      primarySel.innerHTML = models.map(m => `<option value="${escHtml(m)}">${escHtml(m)}</option>`).join('');
      if (preferredValue && models.includes(preferredValue)) primarySel.value = preferredValue;
      else if (models.length) primarySel.value = models[0];
      delete primarySel.dataset.savedValue;
    }
    setProviderStatusMessage(
      provider,
      models.length ? 'success' : 'info',
      models.length ? `${models.length} model(s) found.` : 'No models found. Check the provider connection and endpoint.'
    );
  } catch (e) {
    setProviderStatusMessage(provider, 'error', e?.message || 'Failed to fetch models.');
  }
}

async function testProviderConnection(providerOverride) {
  const provider = providerOverride || document.getElementById('settings-llm-provider').value;
  setProviderStatusMessage(provider, 'info', 'Testing...');

  if (provider === 'openai') {
    const ok = await refreshOpenAIModels(false);
    // On failure keep the specific reason refreshOpenAIModels already showed
    // (rejected key, no credits, timeout) instead of a generic message.
    if (ok) setProviderStatusMessage(provider, 'success', 'Connected');
    return;
  }

  try {
    if (!BUILTIN_PROVIDER_IDS.includes(provider)) {
      const llm = buildProviderPayload();
      llm.provider = provider;
      const data = await api('/api/models/test', { method: 'POST', body: JSON.stringify({ llm }) });
      if (!data?.success) throw new Error(data?.error || 'Connection failed');
      const models = normalizeModelList(data?.models);
      if (models.length) setProviderModelOptions(provider, uniqueStrings([...getProviderModelFallbacks(provider), ...models]));
      setProviderStatusMessage(provider, 'success', models.length ? `Connected (${models.length} models available)` : 'Connected');
      return;
    }
    const llm = buildProviderPayload();
    if (llm.provider !== provider) llm.provider = provider;
    const data = await api('/api/models/test', { method: 'POST', body: JSON.stringify({ llm }) });
    setProviderStatusMessage(provider, data?.success ? 'success' : 'error', data?.success ? 'Connected' : (data?.error || 'Connection failed'));
  } catch (e) {
    setProviderStatusMessage(provider, 'error', e?.message || 'Connection failed');
  }
}

function updateOpenAIModelDropdown(models) {
  const sel = document.getElementById('settings-openai-model');
  if (!sel) return;
  const current = String(sel.value || '').trim();
  const unique = Array.from(new Set((models || []).filter(Boolean).map(m => String(m).trim()).filter(Boolean)));
  if (!unique.length) return;
  if (current && !unique.includes(current)) unique.unshift(current);
  sel.innerHTML = unique.slice(0, 500).map(m => `<option value="${escHtml(m)}">${escHtml(formatModelDisplayName(m, 'openai'))}</option>`).join('');
  if (current) sel.value = current;
}

export async function refreshOpenAIModels(silent = false) {
  const statusEl = document.getElementById('provider-status-msg-openai');
  // Blank or masked field: the server tests the key already stored for this account.
  const apiKey = document.getElementById('settings-openai-key')?.value?.trim() || '';
  if (!silent) setSettingsStatus(statusEl, 'info', 'Fetching model list…');
  try {
    const data = await api('/api/openai/models', {
      method: 'POST',
      body: JSON.stringify({ api_key: apiKey, accountId: getSelectedProviderAccountId('openai') }),
    });
    if (!data?.success) {
      // Background refreshes stay quiet; Test/Refresh show the exact reason.
      if (!silent) setSettingsStatus(statusEl, 'error', data?.error || 'Failed to fetch models');
      return false;
    }
    const models = (data?.models || []).map(m => typeof m === 'string' ? m : (m.name || String(m)));
    updateOpenAIModelDropdown(models);
    setSettingsStatus(statusEl, models.length ? 'success' : 'info', models.length ? `${models.length} model(s) available` : 'Connected');
    return true;
  } catch (e) {
    setSettingsStatus(statusEl, 'error', e.message);
    return false;
  }
}

// Build the llm config object from current UI state
export function buildProviderPayload(providerOverride) {
  // The left selector only chooses which connection form is visible. Provider
  // saves must not activate it; use the currently-live main-chat route unless
  // a test/refresh explicitly asks for another provider.
  const provider = providerOverride || window._llmSettingsCache?.provider || document.getElementById('settings-llm-provider')?.value || 'ollama';
  const providers = {};
  providers.ollama    = { endpoint: document.getElementById('settings-ollama-endpoint')?.value  || 'http://localhost:11434', model: document.getElementById('settings-primary-model')?.value || 'qwen3:4b' };
  providers.llama_cpp = { endpoint: document.getElementById('settings-llamacpp-endpoint')?.value || 'http://localhost:8080',  model: document.getElementById('settings-llamacpp-model')?.value  || '' };
  providers.lm_studio = { endpoint: document.getElementById('settings-lmstudio-endpoint')?.value || 'http://localhost:1234',  model: document.getElementById('settings-lmstudio-model')?.value   || '' };
  const openaiModel = document.getElementById('settings-openai-model')?.value || 'gpt-4o';
  const openaiEffort = document.getElementById('settings-openai-effort')?.value || '';
  const openaiToolChoice = 'auto';
  providers.openai    = { api_key:  document.getElementById('settings-openai-key')?.value         || '', model: openaiModel };
  if (openaiEffort && validEffort('openai', openaiModel, openaiEffort)) providers.openai.reasoning_effort = openaiEffort;
  providers.openai.speed = document.getElementById('settings-openai-speed')?.value === 'fast' ? 'fast' : 'standard';
  providers.openai.tool_choice = openaiToolChoice;
  const codexModel = document.getElementById('settings-codex-model')?.value || 'gpt-6.1-sol';
  const codexEffort = document.getElementById('settings-codex-effort')?.value || '';
  const codexToolChoice = document.getElementById('settings-codex-tool-choice')?.value || 'auto';
  providers.openai_codex = { model: codexModel };
  if (codexEffort && validEffort('openai_codex', codexModel, codexEffort)) providers.openai_codex.reasoning_effort = codexEffort;
  providers.openai_codex.speed = document.getElementById('settings-codex-speed')?.value === 'fast' ? 'fast' : 'standard';
  providers.openai_codex.tool_choice = codexToolChoice;
  const concise = document.getElementById('settings-astra-low-verbosity');
  if (concise) providers.openai_codex.astra_low_verbosity = concise.checked;
  const anthropicExtThinking = document.getElementById('settings-anthropic-extended-thinking')?.checked || false;
  const anthropicBudget = parseInt(document.getElementById('settings-anthropic-thinking-budget')?.value || '10000', 10);
  const anthropicModel = document.getElementById('settings-anthropic-model')?.value || 'claude-sonnet-4-6';
  const anthropicEffortEl = document.getElementById('settings-anthropic-effort');
  const anthropicEffort = anthropicEffortEl?.disabled ? '' : (anthropicEffortEl?.value || '');
  providers.anthropic = {
    model: anthropicModel,
    extended_thinking: anthropicExtThinking,
    thinking_budget: anthropicBudget,
    resumable_messages: document.getElementById('settings-anthropic-resume')?.checked !== false,
    speed: document.getElementById('settings-anthropic-speed')?.value === 'fast' ? 'fast' : 'standard',
  };
  if (anthropicEffort && validEffort('anthropic', anthropicModel, anthropicEffort)) providers.anthropic.reasoning_effort = anthropicEffort;
  const perplexityEffort = document.getElementById('settings-perplexity-effort')?.value || '';
  const perplexityModel = document.getElementById('settings-perplexity-model')?.value || 'sonar-pro';
  providers.perplexity = {
    api_key: document.getElementById('settings-perplexity-key')?.value || '',
    model: perplexityModel,
  };
  if (perplexityEffort && validEffort('perplexity', perplexityModel, perplexityEffort)) providers.perplexity.reasoning_effort = perplexityEffort;
  providers.gemini = {
    api_key: document.getElementById('settings-gemini-key')?.value || '',
    model: document.getElementById('settings-gemini-model')?.value || 'gemini-2.5-pro',
  };
  for (const item of getProviderCatalogItems()) {
    if (BUILTIN_PROVIDER_IDS.includes(item.id)) continue;
    const config = collectDynamicProviderConfig(item.id, provider);
    if (config) providers[item.id] = config;
  }
  const applyAccountState = (providerId) => {
    const existing = getProviderConfigFromCache(providerId);
    const selected = getSelectedProviderAccountId(providerId);
    const accounts = {};
    for (const account of normalizeProviderAccountsForUI(providerId, existing)) {
      accounts[account.id] = { ...account };
    }
    if (!accounts[selected]) {
      accounts[selected] = { id: selected, label: selected, authType: providerId === 'anthropic' ? 'setup_token' : providerId === 'openai_codex' ? 'oauth' : 'api_key', status: 'disconnected' };
    }
    const label = document.getElementById(getProviderAccountLabelId(providerId))?.value?.trim();
    if (label) accounts[selected].label = label;
    if (providerId === 'xai') {
      const mode = String(document.getElementById(getProviderSettingsFieldId('xai', 'auth_mode'))?.value || 'api_key').trim() || 'api_key';
      accounts[selected].authType = mode === 'oauth' ? 'oauth' : 'api_key';
      const key = String(document.getElementById(getProviderSettingsFieldId('xai', 'api_key'))?.value || '').trim();
      if (key || accounts[selected].api_key) accounts[selected].api_key = key || accounts[selected].api_key;
      providers.xai = {
        ...(providers.xai || {}),
        auth_mode: mode,
        defaultAccountId: selected,
        accounts,
      };
    } else if (providerId === 'openai') {
      const key = String(document.getElementById('settings-openai-key')?.value || '').trim();
      accounts[selected].authType = 'api_key';
      if (key || accounts[selected].api_key) accounts[selected].api_key = key || accounts[selected].api_key;
      providers.openai = {
        ...(providers.openai || {}),
        api_key: key || providers.openai?.api_key || '',
        defaultAccountId: selected,
        accounts,
      };
    } else if (providerId === 'openai_codex') {
      const defaultAccountId = accounts[selected]?.status === 'connected'
        ? selected
        : (accounts[existing.defaultAccountId] ? existing.defaultAccountId : selected);
      providers.openai_codex = { ...(providers.openai_codex || {}), defaultAccountId, accounts };
    } else if (providerId === 'anthropic') {
      providers.anthropic = { ...(providers.anthropic || {}), defaultAccountId: selected, accounts };
    }
  };
  ['openai', 'xai', 'openai_codex', 'anthropic'].forEach(applyAccountState);
  const activeAccount = providers[provider]?.defaultAccountId || '';
  return { provider, accountId: activeAccount, providers };
}

// Legacy alias so any old references still work
async function refreshOllamaModels() { await refreshProviderModels(); }
window.buildProviderPayload = buildProviderPayload;
export let modelsDeferredLoad = null;
window.loadModelSettings = loadModelSettings;
window.refreshOllamaModels = refreshOllamaModels;
window.refreshOpenAIModels = refreshOpenAIModels;
window.refreshProviderModels = refreshProviderModels;
window.testProviderConnection = testProviderConnection;
window.updateOpenAIModelDropdown = updateOpenAIModelDropdown;
