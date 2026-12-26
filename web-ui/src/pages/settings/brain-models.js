// Brain models and schedule.
import { api } from '../../api.js';
import { escHtml, showToast } from '../../utils.js';
import { effortOptions, validEffort } from '../../reasoning-capabilities.js';
import { setSettingsStatus } from './settings-icons.js';
import { fetchProviderModelsForPicker } from './provider-models.js';
import { ensureProviderCatalogUIReady } from './provider-panels.js';
import { runModelsSaveStage } from './save.js';

// --- Brain System Model Config --------------------------------------------

export async function brainProviderChange(type) {
  const provSel  = document.getElementById(`brain-${type}-prov`);
  const modelSel = document.getElementById(`brain-${type}-model`);
  if (!provSel || !modelSel) return;
  const prov = provSel.value;
  if (!prov) {
    modelSel.innerHTML = '<option value="">— use primary model —</option>';
    syncBrainReasoning(type);
    return;
  }
  modelSel.innerHTML = '<option value="">Loading…</option>';
  try {
    await ensureProviderCatalogUIReady();
    const models = await fetchProviderModelsForPicker(prov, {
      refreshOpenAI: prov === 'openai',
      includeLive: prov !== 'openai_codex',
    });
    if (!models.length) { modelSel.innerHTML = '<option value="">— no models found —</option>'; syncBrainReasoning(type); return; }
    modelSel.innerHTML = models.map(m => `<option value="${m}">${m}</option>`).join('');
  } catch (e) {
    modelSel.innerHTML = '<option value="">— fetch failed —</option>';
  }
  syncBrainReasoning(type);
}

export function syncBrainReasoning(type, selectedValue) {
  const provider = String(document.getElementById(`brain-${type}-prov`)?.value || '').trim();
  const model = String(document.getElementById(`brain-${type}-model`)?.value || '').trim();
  const select = document.getElementById(`brain-${type}-reasoning`);
  if (!select) return;
  const current = selectedValue !== undefined ? String(selectedValue || '') : String(select.value || '');
  const options = provider && model ? effortOptions(provider, model, true).filter(value => value !== 'persistent') : [''];
  select.innerHTML = options.map((effort) => `<option value="${escHtml(effort)}">${escHtml(effort || 'provider default')}</option>`).join('');
  select.disabled = !provider || !model || options.length <= 1;
  select.value = current && validEffort(provider, model, current) ? current : '';
  select.title = select.disabled ? 'This provider/model does not expose selectable reasoning effort.' : 'Reasoning effort for this Brain run.';
}

export async function setBrainScheduleEnabled(type, enabled) {
  const checkbox = document.getElementById(`brain-${type}-enabled`);
  if (checkbox) checkbox.disabled = true;
  try {
    const result = await api('/api/brain/config', {
      method: 'PATCH',
      body: JSON.stringify({ [`${type}Enabled`]: !!enabled }),
    });
    if (result?.success === false) throw new Error(result.error || `Failed to update Brain ${type}`);
    return result;
  } catch (error) {
    if (checkbox) checkbox.checked = !enabled;
    showToast('Brain update failed', error.message || String(error), 'error');
    throw error;
  } finally {
    if (checkbox) checkbox.disabled = false;
  }
}

function wireBrainScheduleControls() {
  for (const type of ['thought', 'dream', 'cleanup']) {
    const checkbox = document.getElementById(`brain-${type}-enabled`);
    if (!checkbox || checkbox.dataset.brainScheduleWired === 'true') continue;
    checkbox.dataset.brainScheduleWired = 'true';
    checkbox.addEventListener('change', () => { setBrainScheduleEnabled(type, checkbox.checked).catch(() => {}); });
  }
}

export async function loadBrainModelConfig() {
  try {
    const data = await api('/api/brain/status');
    for (const type of ['thought', 'dream', 'cleanup']) {
      const checkbox = document.getElementById(`brain-${type}-enabled`);
      if (checkbox) checkbox.checked = data?.[type]?.enabled === true;
    }
    wireBrainScheduleControls();
    for (const type of ['thought', 'dream']) {
      const raw = type === 'thought'
        ? (data?.thoughtModel || data?.thought?.model || data?.thought?.thoughtModel || '')
        : (data?.dreamModel || data?.dream?.model || data?.dream?.dreamModel || '');
      const slashIdx = raw.indexOf('/');
      const prov  = slashIdx > 0 ? raw.slice(0, slashIdx) : '';
      const model = slashIdx > 0 ? raw.slice(slashIdx + 1) : raw;
      const provSel  = document.getElementById(`brain-${type}-prov`);
      const modelSel = document.getElementById(`brain-${type}-model`);
      if (provSel) provSel.value = prov;
      if (prov && modelSel) await brainProviderChange(type);
      if (modelSel && model) {
        if (!Array.from(modelSel.options).find(o => o.value === model)) {
          modelSel.innerHTML += `<option value="${model}">${model}</option>`;
        }
        modelSel.value = model;
      }
      const reasoning = type === 'thought'
        ? (data?.thoughtReasoning || data?.thought?.reasoning || '')
        : (data?.dreamReasoning || data?.dream?.reasoning || '');
      syncBrainReasoning(type, reasoning);
    }
    window._brainModelConfigLoadedToUI = true;
  } catch (e) { console.warn('loadBrainModelConfig error:', e); }
}

function getBrainModelConfigFromForm() {
  const payload = {};
  for (const type of ['thought', 'dream']) {
    const prov  = document.getElementById(`brain-${type}-prov`)?.value?.trim()  || '';
    const model = document.getElementById(`brain-${type}-model`)?.value?.trim() || '';
    const reasoning = document.getElementById(`brain-${type}-reasoning`)?.value?.trim() || '';
    if (type === 'thought') payload.thoughtModel = prov && model ? `${prov}/${model}` : '';
    else payload.dreamModel = prov && model ? `${prov}/${model}` : '';
    if (type === 'thought') payload.thoughtReasoning = reasoning;
    else payload.dreamReasoning = reasoning;
  }
  return payload;
}

export async function persistBrainModelConfigFromForm({ showStatus = true, stage = '' } = {}) {
  const payload = getBrainModelConfigFromForm();
  const status = document.getElementById('brain-model-status');
  const body = JSON.stringify(payload);
  try {
    const result = await runModelsSaveStage(stage, body, async () => {
      const response = await api('/api/brain/config', { method: 'PATCH', body });
      if (response?.success === false) throw new Error(response.error || 'Failed to save brain models');
      return response;
    });
    if (showStatus && status) {
      status.style.color = 'var(--ok)';
      setSettingsStatus(status, 'success', 'Saved');
      setTimeout(() => { setSettingsStatus(status, 'info', ''); }, 2500);
    }
    return result;
  } catch (e) {
    if (showStatus && status) {
      status.style.color = 'var(--err)';
      setSettingsStatus(status, 'error', e.message);
    }
    throw e;
  }
}

async function saveBrainModelConfig() {
  return persistBrainModelConfigFromForm({ showStatus: true });
}
window.brainProviderChange = brainProviderChange;
window.syncBrainReasoning = syncBrainReasoning;
window.loadBrainModelConfig = loadBrainModelConfig;
window.saveBrainModelConfig = saveBrainModelConfig;
window.setBrainScheduleEnabled = setBrainScheduleEnabled;
