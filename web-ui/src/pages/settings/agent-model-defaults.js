// Default models per agent type, voice agent default and templates.
import { api } from '../../api.js';
import { escHtml, showToast, showConfirm } from '../../utils.js';
import { fetchCredentialedModelProviderIds, isCredentialedModelProviderId } from '../../components/model-provider-credentials.js';
import { effortOptions, validEffort, supportsFastSpeed, PERSISTENT_NOTE } from '../../reasoning-capabilities.js';
import { refreshModelsPage } from '../../settings/models-page.js';
import { setSettingsStatus } from './settings-icons.js';
import { _markSettingsCacheBusted } from './settings-cache.js';
import { fetchProviderModelsForPicker } from './provider-models.js';
import { ensureProviderCatalogUIReady, renderProviderSelectors } from './provider-panels.js';
import { getProviderConfigFromCache } from './provider-catalog.js';
import { renderModelsUsage } from './provider-usage.js';
import { runModelsSaveStage } from './save.js';
import { providerAccountsForDefault } from './save-bar.js';

// --- Agent Model Defaults --------------------------------------------------

const AMD_SLOTS = {
  'main-chat':       'main_chat',
  'proposal-high':   'proposal_executor_high_risk',
  'proposal-low':    'proposal_executor_low_risk',
  'coordinator':     'coordinator',
  'manager':         'manager',
  'background-spawn': 'background_spawn',
  // Per-role-type subagent defaults
  'subagent-planner':       'subagent_planner',
  'subagent-orchestrator':  'subagent_orchestrator',
  'subagent-researcher':    'subagent_researcher',
  'subagent-analyst':       'subagent_analyst',
  'subagent-builder':       'subagent_builder',
  'subagent-operator':      'subagent_operator',
  'subagent-verifier':      'subagent_verifier',
  // Switch model tiers
  'switch-model-low':       'switch_model_low',
  'switch-model-medium':    'switch_model_medium',
  // "New agents": the generic subagent default the backend already resolves.
  'subagent':               'subagent',
};

// The subagent slot is sent only when it was saved before or the user set it,
// so a page that never touched it sends the same body as before the rebuild.
let amdSubagentLoadedValue = '';
function amdSlotEntries() {
  return Object.entries(AMD_SLOTS).filter(([slotId]) => {
    if (slotId !== 'subagent') return true;
    return !!amdSubagentLoadedValue || !!String(document.getElementById('amd-subagent-prov')?.value || '').trim();
  });
}

const AMD_STATIC_MODELS = {
  openai:       ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-5.4-pro', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.4-nano', 'gpt-5-pro', 'gpt-5', 'gpt-5-mini', 'gpt-5-nano', 'gpt-5-chat-latest', 'gpt-4.1', 'gpt-4.1-mini', 'gpt-4o', 'gpt-4o-mini', 'o4-mini', 'o3', 'o1'],
  openai_codex: ['chatgpt', 'gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-5.4-codex', 'gpt-5.4-codex-mini', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.3-codex', 'gpt-5.3-codex-spark', 'gpt-5.3', 'gpt-5.2-codex', 'gpt-5.2', 'gpt-5.1-codex-max', 'gpt-5.1-codex-mini', 'gpt-5.1-codex', 'gpt-5.1'],
  anthropic:    ['claude-fable-5-2', 'claude-mythos-5-2', 'claude-fable-5-1', 'claude-fable-5', 'claude-opus-5-6', 'claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-sonnet-5-6', 'claude-sonnet-5-5', 'claude-sonnet-5', 'claude-sonnet-4-6', 'claude-haiku-5-5', 'claude-haiku-4-5-20251001'],
  perplexity:   ['sonar-pro', 'sonar', 'sonar-reasoning-pro', 'sonar-reasoning', 'sonar-deep-research'],
  gemini:       ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash', 'gemini-1.5-pro', 'gemini-1.5-flash'],
};

const AMD_TEMPLATE_CACHE_KEY = 'prometheus_agent_model_default_templates_v1';
export let amdTemplatesCache = [];
export let amdActiveTemplateId = '';
export let amdDefaultTemplateId = '';

export function ensureModelsSections() {
  const column = document.getElementById('agent-model-defaults-col');
  if (!column || column.dataset.modelsSectionsReady === 'true') return;

  const sectionOrder = {
    'Switch Models': 30,
    'Teams & Agents': 40,
    'Subagent Role Defaults': 50,
    'Proposal Executors': 60,
    'Summary Compactor': 70,
    'Brain System': 80,
  };
  const sectionHelp = {
    'Switch Models': 'Models used when a turn needs a faster or more deliberate route.',
    'Teams & Agents': 'Defaults for the coordinator and manager roles used by team runs.',
    'Subagent Role Defaults': 'Per-role defaults for planner, research, build, and verification work.',
    'Proposal Executors': 'Defaults for high-risk and low-risk proposal execution.',
    'Summary Compactor': 'The route used to compact autonomous goal progress.',
    'Brain System': 'Routes used by autonomous Thought and Dream runs.',
  };
  const directChildren = Array.from(column.children);
  const legacyTitles = directChildren.filter((node) => node.classList.contains('model-default-section-title'));
  const sectionByLabel = new Map();

  for (const title of legacyTitles) {
    const label = String(title.textContent || '').trim();
    const section = document.createElement('section');
    section.className = 'settings-models-subsection settings-models-legacy-section';
    section.dataset.modelsSection = label;
    section.style.order = String(sectionOrder[label] || 60);

    const heading = document.createElement('div');
    heading.className = 'settings-section-heading';
    heading.innerHTML = escHtml(label === 'Switch Models' ? 'Switch Model' : label)
      + ' <span class="settings-help" tabindex="0" data-settings-help="'
      + escHtml(sectionHelp[label] || ('About ' + label))
      + '" aria-label="About ' + escHtml(label) + '">?</span>';
    section.appendChild(heading);

    const panel = document.createElement('div');
    panel.className = 'settings-section-panel';
    section.appendChild(panel);
    title.parentElement.insertBefore(section, title);

    let cursor = title.nextElementSibling;
    while (cursor && !cursor.classList.contains('model-default-section-title') && cursor.id !== 'amd-status') {
      const next = cursor.nextElementSibling;
      panel.appendChild(cursor);
      cursor = next;
    }
    title.remove();
    sectionByLabel.set(label, { section, panel });
  }

  const background = column.querySelector('#amd-background-spawn-prov')?.closest('div[style*="order:30"]');
  const switchSection = sectionByLabel.get('Switch Models');
  if (background && switchSection?.panel) {
    background.classList.add('settings-models-background-row');
    switchSection.panel.appendChild(background);
  }

  column.querySelector('.settings-model-defaults-intro')?.style?.setProperty('order', '0');
  column.querySelector('.settings-models-main-section')?.style?.setProperty('order', '10');
  column.querySelector('.settings-models-template-section')?.style?.setProperty('order', '20');
  column.dataset.modelsSectionsReady = 'true';
}

function ensureAmdAccountControls() {
  for (const slotId of Object.keys(AMD_SLOTS)) {
    const providerSelect = document.getElementById(`amd-${slotId}-prov`);
    if (!providerSelect || document.getElementById(`amd-${slotId}-account`)) continue;
    const wrapper = document.createElement('div');
    wrapper.id = `amd-${slotId}-account-wrap`;
    wrapper.style.marginBottom = '4px';
    wrapper.style.display = 'none';
    wrapper.innerHTML = `<select id="amd-${escHtml(slotId)}-account" class="settings-input" style="width:100%" aria-label="Provider account"></select>`;
    providerSelect.insertAdjacentElement('beforebegin', wrapper);
  }
  decorateModelRoutingRows();
}

function decorateModelRoutingRows() {
  const column = document.getElementById('agent-model-defaults-col');
  if (!column) return;
  for (const slotId of Object.keys(AMD_SLOTS)) {
    const providerSelect = document.getElementById('amd-' + slotId + '-prov');
    const row = providerSelect?.closest('div');
    if (row && row !== column) row.classList.add('settings-model-slot-row');
  }
  const background = column.querySelector('.settings-models-background-row');
  if (background) background.classList.add('settings-model-slot-row');
}

function syncAmdAccount(slotId, selectedValue) {
  ensureAmdAccountControls();
  const provider = String(document.getElementById(`amd-${slotId}-prov`)?.value || '').trim();
  const wrapper = document.getElementById(`amd-${slotId}-account-wrap`);
  const select = document.getElementById(`amd-${slotId}-account`);
  if (!wrapper || !select) return;
  const accounts = provider ? providerAccountsForDefault(provider) : [];
  wrapper.style.display = accounts.length > 1 ? '' : 'none';
  if (accounts.length <= 1) {
    select.innerHTML = '';
    select.value = '';
    return;
  }
  const current = String(selectedValue !== undefined ? selectedValue : select.value || '').trim();
  select.innerHTML = accounts.map((account) => `<option value="${escHtml(account.id)}">${escHtml(account.label || account.id)}</option>`).join('');
  select.value = accounts.some((account) => account.id === current)
    ? current
    : String(getProviderConfigFromCache(provider)?.defaultAccountId || accounts[0].id);
}

function getVoiceAgentDefaultFromForm() {
  return {
    provider: String(document.getElementById('amd-voice-agent-provider')?.value || '').trim(),
    voice: String(document.getElementById('amd-voice-agent-voice')?.value || '').trim(),
  };
}

export async function loadVoiceAgentDefaultOptions(preserveSelected = false) {
  const providerEl = document.getElementById('amd-voice-agent-provider');
  const voiceEl = document.getElementById('amd-voice-agent-voice');
  if (!providerEl || !voiceEl) return;
  const provider = String(providerEl.value || '').trim();
  const selected = preserveSelected ? String(voiceEl.value || voiceEl.dataset.current || '').trim() : '';
  let voices = {
    openai_realtime: ['alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse', 'marin', 'cedar'],
    xai: ['eve', 'ara', 'rex', 'sal', 'leo'],
  }[provider] || [];
  if (provider === 'openai_codex') {
    // Codex Voice/Live advertises the available AVAS voices at runtime. Keep a
    // safe fallback so the saved default remains editable while offline.
    voices = ['juniper', 'maple', 'spruce', 'ember', 'vale', 'breeze', 'arbor', 'sol', 'cove'];
    try {
      const status = await api('/api/realtime/status', { timeoutMs: 5000 });
      const liveVoices = Array.isArray(status?.codexBridgeActiveVoices)
        ? status.codexBridgeActiveVoices.map((voice) => String(voice || '').trim()).filter(Boolean)
        : [];
      if (status?.codexBridgeAvailable === true
        && status?.transport === 'codex_app_server'
        && liveVoices.length) {
        voices = Array.from(new Set(liveVoices));
      }
    } catch {}
  }
  voiceEl.disabled = !provider;
  voiceEl.innerHTML = `<option value="">use provider default</option>${Array.from(new Set([...voices, selected].filter(Boolean))).map((voice) => `<option value="${escHtml(voice)}">${escHtml(voice)}</option>`).join('')}`;
  voiceEl.value = selected && Array.from(voiceEl.options).some((option) => option.value === selected) ? selected : '';
}

function ensureAmdReasoningControls() {
  for (const slotId of Object.keys(AMD_SLOTS)) {
    const modelSel = document.getElementById('amd-' + slotId + '-model');
    if (!modelSel) continue;
    let select = document.getElementById('amd-' + slotId + '-reasoning');
    if (!select) {
      const wrapper = document.createElement('div');
      wrapper.style.marginTop = '4px';
      wrapper.innerHTML = `<div style="font-size:10px;color:var(--muted);margin-bottom:3px">Reasoning</div><select id="amd-${escHtml(slotId)}-reasoning" class="settings-input" style="width:100%"><option value="">provider default</option></select>`;
      modelSel.insertAdjacentElement('afterend', wrapper);
      select = wrapper.querySelector('select');
    }
    if (!modelSel.dataset.reasoningBound) {
      modelSel.addEventListener('change', () => syncAmdReasoning(slotId));
      modelSel.dataset.reasoningBound = '1';
    }
  }
  ensureAmdSpeedControls();
}

function ensureAmdSpeedControls() {
  for (const slotId of Object.keys(AMD_SLOTS)) {
    const modelSel = document.getElementById('amd-' + slotId + '-model');
    const reasoningSel = document.getElementById('amd-' + slotId + '-reasoning');
    if (!modelSel || !reasoningSel || document.getElementById('amd-' + slotId + '-speed')) continue;
    const anchor = reasoningSel.closest('div') || reasoningSel;
    const wrapper = document.createElement('div');
    wrapper.id = 'amd-' + slotId + '-speed-wrap';
    wrapper.className = 'settings-model-speed-wrap';
    wrapper.innerHTML = '<div class="settings-model-inline-label">Speed</div>'
      + '<select id="amd-' + escHtml(slotId) + '-speed" class="settings-input" style="width:100%">'
      + '<option value="standard">Standard</option><option value="fast">Fast</option></select>';
    wrapper.style.display = 'none';
    anchor.insertAdjacentElement('afterend', wrapper);
  }
}

export function syncAmdReasoning(slotId, selectedValue) {
  ensureAmdReasoningControls();
  const prov = document.getElementById('amd-' + slotId + '-prov')?.value?.trim() || '';
  const model = document.getElementById('amd-' + slotId + '-model')?.value?.trim() || '';
  const select = document.getElementById('amd-' + slotId + '-reasoning');
  if (!select) return;
  const current = selectedValue !== undefined ? String(selectedValue || '') : String(select.value || '');
  const options = prov && model ? effortOptions(prov, model, true).filter(value => value !== 'persistent' || !slotId.startsWith('switch-model-')) : [''];
  let cost = select.parentElement.querySelector('.ep-cost');
  if (options.includes('persistent')) {
    if (!cost) cost = select.parentElement.appendChild(document.createElement('small'));
    cost.className = 'ep-cost';
    cost.textContent = `Persistent ∞: ${PERSISTENT_NOTE}`;
  } else cost?.remove();
  select.innerHTML = options.map((effort) => `<option value="${escHtml(effort)}">${escHtml(effort === 'persistent' ? 'Persistent ∞' : effort || 'provider default')}</option>`).join('');
  select.disabled = !prov || !model || options.length <= 1;
  if (current && options.includes(current) && validEffort(prov, model, current)) select.value = current;
  else select.value = '';
  select.title = select.disabled ? 'This provider/model does not expose selectable reasoning effort.' : 'Reasoning effort for this agent default.';
  syncAmdSpeed(slotId);
}

export function syncAmdSpeed(slotId, selectedValue) {
  ensureAmdSpeedControls();
  const provider = String(document.getElementById('amd-' + slotId + '-prov')?.value || '').trim();
  const model = String(document.getElementById('amd-' + slotId + '-model')?.value || '').trim();
  const wrapper = document.getElementById('amd-' + slotId + '-speed-wrap');
  const select = document.getElementById('amd-' + slotId + '-speed');
  if (!wrapper || !select) return;
  const providerSupportsSpeed = ['openai', 'openai_codex', 'anthropic'].includes(provider) && !!model;
  const supportsFast = providerSupportsSpeed && supportsFastSpeed(provider, model);
  wrapper.style.display = providerSupportsSpeed ? '' : 'none';
  const fastOption = select.querySelector('option[value="fast"]');
  if (fastOption) {
    fastOption.disabled = !supportsFast;
    fastOption.hidden = !supportsFast;
  }
  const current = selectedValue !== undefined ? String(selectedValue || '') : String(select.value || 'standard');
  select.value = supportsFast && current === 'fast' ? 'fast' : 'standard';
  select.disabled = !providerSupportsSpeed;
}

export async function amdProviderChange(slotId) {
  ensureAmdReasoningControls();
  ensureAmdAccountControls();
  const provSel  = document.getElementById('amd-' + slotId + '-prov');
  const modelSel = document.getElementById('amd-' + slotId + '-model');
  if (!provSel || !modelSel) return;
  const prov = provSel.value;
  syncAmdAccount(slotId);
  if (typeof renderModelsUsage === 'function') renderModelsUsage();
  if (!prov) {
    modelSel.innerHTML = '<option value="">— same as main agent —</option>';
    syncAmdReasoning(slotId);
    return;
  }
  modelSel.innerHTML = '<option value="">Loading…</option>';
  try {
    await ensureProviderCatalogUIReady();
    await fetchCredentialedModelProviderIds();
    if (!isCredentialedModelProviderId(prov)) {
      modelSel.innerHTML = '<option value="">— provider not connected —</option>';
      syncAmdSpeed(slotId);
      return;
    }
    const models = await fetchProviderModelsForPicker(prov, { refreshOpenAI: prov === 'openai', includeLive: prov !== 'openai_codex' });
    if (!models.length) {
      modelSel.innerHTML = '<option value="">— no models found —</option>';
      syncAmdSpeed(slotId);
      return;
    }
    modelSel.innerHTML = models.map(m => `<option value="${escHtml(m)}">${escHtml(m)}</option>`).join('');
    syncAmdReasoning(slotId);
  } catch (e) {
    modelSel.innerHTML = '<option value="">— fetch failed —</option>';
    syncAmdReasoning(slotId);
    console.warn('amdProviderChange error:', e);
  }
}

function getAgentModelDefaultsFromForm() {
  const payload = {};
  for (const [slotId, field] of amdSlotEntries()) {
    const prov  = document.getElementById('amd-' + slotId + '-prov')?.value?.trim()  || '';
    const model = document.getElementById('amd-' + slotId + '-model')?.value?.trim() || '';
    payload[field] = (prov && model) ? `${prov}/${model}` : '';
  }
  return payload;
}

function getAgentAccountDefaultsFromForm() {
  const payload = {};
  for (const [slotId, field] of amdSlotEntries()) {
    const provider = String(document.getElementById(`amd-${slotId}-prov`)?.value || '').trim();
    const accounts = provider ? providerAccountsForDefault(provider) : [];
    const accountId = String(document.getElementById(`amd-${slotId}-account`)?.value || '').trim();
    if (accounts.length > 1 && accountId) payload[field] = accountId;
  }
  return payload;
}

function getAgentReasoningDefaultsFromForm() {
  const payload = {};
  for (const [slotId, field] of amdSlotEntries()) {
    const value = document.getElementById('amd-' + slotId + '-reasoning')?.value?.trim() || '';
    payload[field] = value;
  }
  return payload;
}

function getAgentSpeedDefaultsFromForm() {
  const payload = {};
  for (const [slotId, field] of amdSlotEntries()) {
    const value = document.getElementById('amd-' + slotId + '-speed')?.value?.trim() || '';
    payload[field] = value === 'fast' ? 'fast' : '';
  }
  return payload;
}

async function applyAgentModelDefaultsToForm(defaults = {}, reasoning = {}, accounts = {}, speed = {}, voiceAgent = {}) {
  ensureAmdReasoningControls();
  ensureAmdAccountControls();
  ensureAmdSpeedControls();
  await ensureProviderCatalogUIReady();
  await fetchCredentialedModelProviderIds();
  renderProviderSelectors();
  const d = defaults || {};
  amdSubagentLoadedValue = String(d.subagent || '').trim();
  for (const slotId of Object.keys(AMD_SLOTS)) {
    const provSel  = document.getElementById('amd-' + slotId + '-prov');
    const modelSel = document.getElementById('amd-' + slotId + '-model');
    if (provSel) provSel.value = '';
    if (modelSel) modelSel.innerHTML = '<option value="">select provider first</option>';
    syncAmdReasoning(slotId);
    syncAmdSpeed(slotId);
    syncAmdAccount(slotId);
  }
  for (const [slotId, field] of Object.entries(AMD_SLOTS)) {
    const val = d[field] || '';
    if (!val) continue;
    const slashIdx = String(val).indexOf('/');
    const hasProvider = slashIdx > 0;
    const prov = hasProvider ? String(val).slice(0, slashIdx) : '';
    const model = hasProvider ? String(val).slice(slashIdx + 1) : String(val);
    const provSel  = document.getElementById('amd-' + slotId + '-prov');
    const modelSel = document.getElementById('amd-' + slotId + '-model');
    if (provSel && prov) {
      // Always populate the configured value even if the provider is not currently credentialed.
      // Skipping here leaves the select empty, and a subsequent save would send an empty string
      // which causes the server to delete the key from agent_model_defaults.
      if (!Array.from(provSel.options).some(o => o.value === prov)) {
        const opt = document.createElement('option');
        opt.value = prov;
        opt.textContent = prov;
        provSel.appendChild(opt);
      }
      provSel.value = prov;
    }
    syncAmdAccount(slotId, accounts?.[field] || '');
    if (prov && modelSel) {
      await amdProviderChange(slotId);
    }
    if (modelSel && model) {
      if (!Array.from(modelSel.options).find(o => o.value === model)) {
        modelSel.innerHTML += `<option value="${escHtml(model)}">${escHtml(model)}</option>`;
      }
      modelSel.value = model;
    }
    syncAmdReasoning(slotId, reasoning?.[field] || '');
    syncAmdSpeed(slotId, speed?.[field] || 'standard');
  }
  const voiceProvider = document.getElementById('amd-voice-agent-provider');
  const voiceVoice = document.getElementById('amd-voice-agent-voice');
  if (voiceProvider) voiceProvider.value = String(voiceAgent?.provider || '').trim();
  if (voiceVoice) voiceVoice.dataset.current = String(voiceAgent?.voice || '').trim();
  await loadVoiceAgentDefaultOptions(true);
}

export function renderAgentModelDefaultTemplates() {
  const select = document.getElementById('amd-template-select');
  const nameInput = document.getElementById('amd-template-name');
  if (!select) return;
  const current = select.value || amdActiveTemplateId || '';
  select.innerHTML = `<option value="">Select template...</option>${amdTemplatesCache.map((template) => (
    `<option value="${escHtml(template.id)}" ${template.id === current ? 'selected' : ''}>${escHtml(template.name)}</option>`
  )).join('')}`;
  if (current && amdTemplatesCache.some((template) => template.id === current)) select.value = current;
  const selected = amdTemplatesCache.find((template) => template.id === select.value);
  if (nameInput && selected && !nameInput.value.trim()) nameInput.value = selected.name;
}

function rememberAgentModelDefaultTemplates() {
  try {
    localStorage.setItem(AMD_TEMPLATE_CACHE_KEY, JSON.stringify({
      activeTemplateId: amdActiveTemplateId,
      defaultTemplateId: amdDefaultTemplateId,
      templates: amdTemplatesCache,
    }));
  } catch {}
}

function setAgentModelTemplateStatus(type, text) {
  const status = document.getElementById('amd-template-status');
  if (!status) return;
  setSettingsStatus(status, type, text || '');
}

function updateAgentModelTemplateCache(data) {
  amdTemplatesCache = Array.isArray(data?.templates) ? data.templates : [];
  amdActiveTemplateId = String(data?.activeTemplateId || '');
  if ('defaultTemplateId' in (data || {})) amdDefaultTemplateId = String(data.defaultTemplateId || '');
  rememberAgentModelDefaultTemplates();
  renderAgentModelDefaultTemplates();
  updateApplyAsDefaultButtonState();
  refreshModelsPage();
}

async function loadAgentModelDefaultTemplates() {
  try {
    const data = await api('/api/settings/agent-model-default-templates');
    updateAgentModelTemplateCache(data);
  } catch (e) {
    try {
      const cached = JSON.parse(localStorage.getItem(AMD_TEMPLATE_CACHE_KEY) || '{}');
      amdTemplatesCache = Array.isArray(cached.templates) ? cached.templates : [];
      amdActiveTemplateId = String(cached.activeTemplateId || '');
      amdDefaultTemplateId = String(cached.defaultTemplateId || '');
      renderAgentModelDefaultTemplates();
      updateApplyAsDefaultButtonState();
    } catch {}
    console.warn('loadAgentModelDefaultTemplates error:', e);
  }
}

function onAgentModelTemplateSelect() {
  const select = document.getElementById('amd-template-select');
  const nameInput = document.getElementById('amd-template-name');
  const selected = amdTemplatesCache.find((template) => template.id === select?.value);
  if (nameInput) nameInput.value = selected?.name || '';
  updateApplyAsDefaultButtonState(select?.value || '');
}

export async function loadAgentModelDefaults() {
  try {
    const data = await api('/api/settings/agent-model-defaults');
    await applyAgentModelDefaultsToForm(data?.defaults || {}, data?.reasoning || {}, data?.accounts || {}, data?.speed || {}, data?.voiceAgent || {});
    if (data?.defaultTemplateId !== undefined) amdDefaultTemplateId = String(data.defaultTemplateId || '');
    updateAgentModelTemplateCache(data);
    window._agentModelDefaultsLoadedToUI = true;
  } catch (e) { console.warn('loadAgentModelDefaults error:', e); }
}

export async function persistAgentModelDefaultsFromForm({ showStatus = true, stage = '' } = {}) {
  const payload = getAgentModelDefaultsFromForm();
  const reasoning = getAgentReasoningDefaultsFromForm();
  const accounts = getAgentAccountDefaultsFromForm();
  const speed = getAgentSpeedDefaultsFromForm();
  const voiceAgent = getVoiceAgentDefaultFromForm();
  const status = document.getElementById('amd-status');
  const body = JSON.stringify({ ...payload, reasoning, accounts, speed, voiceAgent });
  try {
    const data = await runModelsSaveStage(stage, body, async () => {
      const response = await api('/api/settings/agent-model-defaults', { method: 'POST', body });
      if (response?.success === false) throw new Error(response.error || 'Model choices were not saved.');
      return response;
    });
    if (showStatus && status) {
      status.style.color = 'var(--ok)';
      setSettingsStatus(status, 'success', 'Saved');
      setTimeout(() => { setSettingsStatus(status, 'info', ''); }, 2500);
    }
    if (payload.main_chat) {
      showToast('Main model changed', payload.main_chat, 'success', 5000);
      // Force the next Settings open to read the authoritative live route.
      _markSettingsCacheBusted('settings-models');
    }
    return data;
  } catch(e) {
    if (showStatus && status) {
      status.style.color = 'var(--err)';
      setSettingsStatus(status, 'error', e.message);
    }
    throw e;
  }
}

async function saveAgentModelDefaults() {
  return persistAgentModelDefaultsFromForm({ showStatus: true });
}

export async function saveAgentModelDefaultTemplate() {
  const select = document.getElementById('amd-template-select');
  const nameInput = document.getElementById('amd-template-name');
  const status = document.getElementById('amd-template-status');
  const name = String(nameInput?.value || '').trim();
  if (!name) {
    setAgentModelTemplateStatus('error', 'Name the template first.');
    return;
  }
  if (status) status.textContent = 'Saving template...';
  try {
    const selectedId = String(select?.value || '').trim();
    const data = await api('/api/settings/agent-model-default-templates', {
      method: 'POST',
      body: JSON.stringify({
        id: selectedId || undefined,
        name,
        defaults: getAgentModelDefaultsFromForm(),
        reasoning: getAgentReasoningDefaultsFromForm(),
        accounts: getAgentAccountDefaultsFromForm(),
        speed: getAgentSpeedDefaultsFromForm(),
      }),
    });
    updateAgentModelTemplateCache(data);
    const savedId = data?.template?.id;
    if (select && savedId) select.value = savedId;
    // Also pin as startup default so this template survives gateway restarts.
    // Without this, clicking Save only snapshots the template blob but never sets
    // default_agent_model_template, so applyDefaultModelTemplate() on startup skips it.
    if (savedId) {
      try {
        const defData = await api(`/api/settings/agent-model-default-templates/${encodeURIComponent(savedId)}/set-default`, {
          method: 'POST',
        });
        updateAgentModelTemplateCache(defData);
        amdDefaultTemplateId = savedId;
        updateApplyAsDefaultButtonState(savedId);
      } catch (defErr) {
        console.warn('Could not pin template as startup default:', defErr);
      }
    }
    setAgentModelTemplateStatus('success', `Saved "${data?.template?.name || name}" and set as default.`);
    showToast('Model template saved & set as default', data?.template?.name || name, 'success', 3500);
  } catch (e) {
    setAgentModelTemplateStatus('error', e.message || String(e));
  }
}

export async function applyAgentModelDefaultTemplate() {
  const select = document.getElementById('amd-template-select');
  const id = String(select?.value || '').trim();
  if (!id) {
    setAgentModelTemplateStatus('error', 'Choose a template to apply.');
    return;
  }
  setAgentModelTemplateStatus('info', 'Applying template...');
  try {
    const data = await api(`/api/settings/agent-model-default-templates/${encodeURIComponent(id)}/apply`, {
      method: 'POST',
    });
    await applyAgentModelDefaultsToForm(data?.defaults || data?.template?.defaults || {}, data?.reasoning || data?.template?.reasoning || {}, data?.accounts || data?.template?.accounts || {}, data?.speed || data?.template?.speed || {}, data?.voiceAgent || {});
    await loadAgentModelDefaultTemplates();
    setAgentModelTemplateStatus('success', `Applied "${data?.template?.name || id}".`);
    showToast('Model template applied', data?.template?.name || id, 'success', 4000);
  } catch (e) {
    setAgentModelTemplateStatus('error', e.message || String(e));
  }
}

function updateApplyAsDefaultButtonState(selectedId) {
  const btn = document.getElementById('amd-set-default-btn');
  if (!btn) return;
  const sel = selectedId !== undefined ? selectedId : document.getElementById('amd-template-select')?.value || '';
  const isDefault = sel && sel === amdDefaultTemplateId;
  if (isDefault) {
    btn.textContent = 'Saved as Default ✓';
    btn.style.background = 'var(--ok, #16a34a)';
    btn.style.color = '#fff';
    btn.style.border = '1px solid var(--ok, #16a34a)';
  } else {
    btn.textContent = 'Apply as Default';
    btn.style.background = '#fff';
    btn.style.color = 'var(--text)';
    btn.style.border = '1px solid var(--line)';
  }
}

export async function applyAsDefaultTemplate() {
  const select = document.getElementById('amd-template-select');
  const id = String(select?.value || '').trim();
  if (!id) {
    setAgentModelTemplateStatus('error', 'Choose a template to set as default.');
    return;
  }
  setAgentModelTemplateStatus('info', 'Setting as default...');
  try {
    const data = await api(`/api/settings/agent-model-default-templates/${encodeURIComponent(id)}/set-default`, {
      method: 'POST',
    });
    amdDefaultTemplateId = String(data?.defaultTemplateId || data?.template?.id || id);
    await applyAgentModelDefaultsToForm(data?.defaults || data?.template?.defaults || {}, data?.reasoning || data?.template?.reasoning || {}, data?.accounts || data?.template?.accounts || {}, data?.speed || data?.template?.speed || {}, data?.voiceAgent || {});
    await loadAgentModelDefaultTemplates();
    updateApplyAsDefaultButtonState(id);
    setAgentModelTemplateStatus('success', `"${data?.template?.name || id}" set as startup default.`);
    showToast('Default template set', data?.template?.name || id, 'success', 4000);
  } catch (e) {
    setAgentModelTemplateStatus('error', e.message || String(e));
  }
}

export function deleteAgentModelDefaultTemplate() {
  const select = document.getElementById('amd-template-select');
  const id = String(select?.value || '').trim();
  const template = amdTemplatesCache.find((item) => item.id === id);
  if (!id || !template) {
    setAgentModelTemplateStatus('error', 'Choose a template to delete.');
    return;
  }
  showConfirm(
    `Delete model template "${template.name}"?`,
    async () => {
      try {
        await api(`/api/settings/agent-model-default-templates/${encodeURIComponent(id)}`, { method: 'DELETE' });
        const nameInput = document.getElementById('amd-template-name');
        if (nameInput) nameInput.value = '';
        await loadAgentModelDefaultTemplates();
        setAgentModelTemplateStatus('success', `Deleted "${template.name}".`);
      } catch (e) {
        setAgentModelTemplateStatus('error', e.message || String(e));
      }
    },
    null,
    { title: 'Delete Template', confirmText: 'Delete', danger: true }
  );
}

window.amdProviderChange = amdProviderChange;
window.loadAgentModelDefaults = loadAgentModelDefaults;
window.loadAgentModelDefaultTemplates = loadAgentModelDefaultTemplates;
window.loadVoiceAgentDefaultOptions = loadVoiceAgentDefaultOptions;
window.saveAgentModelDefaults = saveAgentModelDefaults;
window.saveAgentModelDefaultTemplate = saveAgentModelDefaultTemplate;
window.applyAgentModelDefaultTemplate = applyAgentModelDefaultTemplate;
window.applyAsDefaultTemplate = applyAsDefaultTemplate;
window.deleteAgentModelDefaultTemplate = deleteAgentModelDefaultTemplate;
window.onAgentModelTemplateSelect = onAgentModelTemplateSelect;
