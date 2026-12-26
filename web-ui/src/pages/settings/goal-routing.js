// Models used for goals.
import { escHtml } from '../../utils.js';
import { fetchCredentialedModelProviderIds } from '../../components/model-provider-credentials.js';
import { effortOptions, validEffort } from '../../reasoning-capabilities.js';
import { fetchProviderModelsForPicker } from './provider-models.js';
import { ensureProviderCatalogUIReady, renderProviderSelectors } from './provider-panels.js';
import { getSettingsValue } from './save.js';

export function syncGoalRoutingReasoning(type, selectedValue) {
  const provider = getSettingsValue(`goal-${type}-prov`).trim();
  const model = getSettingsValue(`goal-${type}-model`).trim();
  const select = document.getElementById(`goal-${type}-reasoning`);
  if (!select) return;
  const current = selectedValue !== undefined ? String(selectedValue || '') : String(select.value || '');
  const options = provider && model ? effortOptions(provider, model, true).filter(value => value !== 'persistent') : [''];
  select.innerHTML = options.map((effort) => `<option value="${escHtml(effort)}">${escHtml(effort || 'provider default')}</option>`).join('');
  select.disabled = !provider || !model || options.length <= 1;
  select.value = current && validEffort(provider, model, current) ? current : '';
}

export async function goalRoutingProviderChange(type) {
  const providerSelect = document.getElementById(`goal-${type}-prov`);
  const modelSelect = document.getElementById(`goal-${type}-model`);
  if (!providerSelect || !modelSelect) return;
  const provider = String(providerSelect.value || '').trim();
  if (!provider) {
    modelSelect.innerHTML = '<option value="">uses current main-chat model</option>';
    syncGoalRoutingReasoning(type);
    return;
  }
  modelSelect.innerHTML = '<option value="">Loading...</option>';
  try {
    const models = await fetchProviderModelsForPicker(provider, {
      refreshOpenAI: provider === 'openai',
      includeLive: provider !== 'openai_codex',
    });
    modelSelect.innerHTML = models.length
      ? models.map((model) => `<option value="${escHtml(model)}">${escHtml(model)}</option>`).join('')
      : '<option value="">no models found</option>';
  } catch (err) {
    modelSelect.innerHTML = '<option value="">fetch failed</option>';
    console.warn('goalRoutingProviderChange error:', err);
  }
  syncGoalRoutingReasoning(type);
}

export async function applyGoalRoutingToForm(type, modelRef, reasoning) {
  await ensureProviderCatalogUIReady();
  await fetchCredentialedModelProviderIds();
  renderProviderSelectors();
  const raw = String(modelRef || '').trim();
  const slash = raw.indexOf('/');
  const provider = slash > 0 ? raw.slice(0, slash) : '';
  const model = slash > 0 ? raw.slice(slash + 1) : raw;
  const providerSelect = document.getElementById(`goal-${type}-prov`);
  const modelSelect = document.getElementById(`goal-${type}-model`);
  if (!providerSelect || !modelSelect) return;
  if (!provider || !model) {
    providerSelect.value = '';
    modelSelect.innerHTML = '<option value="">uses current main-chat model</option>';
    syncGoalRoutingReasoning(type);
    return;
  }
  if (!Array.from(providerSelect.options).some((option) => option.value === provider)) {
    const option = document.createElement('option');
    option.value = provider;
    option.textContent = `${provider} (not currently connected)`;
    providerSelect.appendChild(option);
  }
  providerSelect.value = provider;
  await goalRoutingProviderChange(type);
  if (!Array.from(modelSelect.options).some((option) => option.value === model)) {
    const option = document.createElement('option');
    option.value = model;
    option.textContent = model;
    modelSelect.appendChild(option);
  }
  modelSelect.value = model;
  syncGoalRoutingReasoning(type, reasoning);
}
window.goalRoutingProviderChange = goalRoutingProviderChange;
window.syncGoalRoutingReasoning = syncGoalRoutingReasoning;
