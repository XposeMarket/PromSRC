// One save bar per page and the page controllers behind it.
import { combineChatSettings, deviceChatController } from '../../settings/chat-device.js';
import { api } from '../../api.js';
import { showToast } from '../../utils.js';
import { syncSettingsSaveBar, createSaveBar, createChangeTracker, wireKit } from '../../settings/settings-kit.js';
import { modelsChanges, modelsSaveNote, saveModelsPage, discardModelsPage } from '../../settings/models-page.js';
import { createReadingController } from '../../settings/reading.js';
import { fetchProviderModelsForPicker, loadModelSettings, modelsDeferredLoad, refreshCredentialedRoutingProviderChoices } from './provider-models.js';
import { loadHeartbeatSettings } from './heartbeat.js';
import { loadCredFields } from './credentials.js';
import { ACCOUNT_AWARE_PROVIDER_IDS, onProviderChange } from './provider-panels.js';
import {
  ensureSelectOption, getProviderCatalogItems, getProviderConfigFromCache, getProviderModelControl, getProviderModelFallbacks,
  getProviderStaticModels, normalizeProviderAccountsForUI, uniqueStrings,
} from './provider-catalog.js';
import { loadSecuritySettings } from './security.js';
import { loadChannelsStatus } from './channels.js';
import { getActiveSettingsTab, saveSettings, settingsTabLabel } from './save.js';
import { loadWebhookSettings, saveWebhookSettings } from './webhooks.js';
import {
  amdActiveTemplateId, amdDefaultTemplateId, amdProviderChange, amdTemplatesCache, applyAgentModelDefaultTemplate,
  applyAsDefaultTemplate, deleteAgentModelDefaultTemplate, loadVoiceAgentDefaultOptions, renderAgentModelDefaultTemplates,
  saveAgentModelDefaultTemplate, syncAmdReasoning, syncAmdSpeed,
} from './agent-model-defaults.js';
import { loadManagedCache, wireProblemReports } from './diagnostics.js';
import { loadAutoSettleSettings } from './auto-settle.js';
import { goalRoutingProviderChange, syncGoalRoutingReasoning } from './goal-routing.js';
import { brainProviderChange, setBrainScheduleEnabled, syncBrainReasoning } from './brain-models.js';
import { loadRemoteAccessSettings } from './remote-access.js';

// Each rebuilt page reports its unsaved changes; the bar at the bottom of the
// settings column saves or discards them through that page's existing code.
export const SETTINGS_PAGE_CONTROLLERS = {
  models: { changes: modelsChanges, note: modelsSaveNote, save: saveModelsPage, discard: discardModelsPage },
  pairing: createFieldPageController('settings-panel-pairing', {
    reload: () => loadRemoteAccessSettings(),
  }),
  channels: createFieldPageController('settings-panel-channels', {
    reload: () => loadChannelsStatus(),
  }),
  heartbeat: createFieldPageController('settings-panel-heartbeat', {
    reload: () => loadHeartbeatSettings(true),
  }),
  search: createFieldPageController('settings-panel-search', {
    reload: () => loadCredFields(),
  }),
  system: { wire: () => wireKit(document.getElementById('settings-panel-system')), changes: () => [] },
  storage: { wire: () => loadManagedCache(), changes: () => [] },
  diagnostics: { wire: wireProblemReports, changes: () => [] },
  developer: { changes: () => [] },
  chat: combineChatSettings(createFieldPageController('settings-panel-chat', {
    reload: () => loadAutoSettleSettings(),
    labels: { 'settings-busy-composer-mode': 'Messages while Prom is working', 'settings-auto-settle-after': 'Auto-settle', 'settings-auto-settle-custom-date': 'Auto-settle date' },
  }), deviceChatController(updateSettingsSaveBar)),
  security: createFieldPageController('settings-panel-security', {
    reload: () => loadSecuritySettings(),
  }),
  // Pages whose settings all apply instantly or through their own editors
  // (agent editor, shortcut list, theme picker): no page save bar, and the old
  // footer Save (which saved nothing there) is hidden.
  voice: { changes: () => [] },
  agents: { changes: () => [] },
  shortcuts: { changes: () => [] },
  appearance: createReadingController(updateSettingsSaveBar),
  // Only the webhook fields; the MCP server form keeps its own "Save server".
  integrations: createFieldPageController('settings-panel-integrations', {
    save: () => saveWebhookSettings({ throwOnError: true }),
    reload: () => loadWebhookSettings(),
  }),
};

/**
 * Save bar for pages whose fields are plain inputs/selects/checkboxes saved by
 * the existing saveSettings() path. It records each field's value before the
 * user first touches it, lists changed fields by their row label, and on
 * Discard puts the old values back and reloads the page. Fields inside
 * [data-sk-instant] apply on their own (as today) and are not tracked.
 */
function createFieldPageController(panelId, { reload = null, save = null, labels = {} } = {}) {
  const tracker = createChangeTracker();
  const originals = new Map();
  let wired = false;
  // Radio groups are tracked by group name with the chosen value.
  const keyOf = (el) => (el.type === 'radio' ? `radio:${el.name}` : el.id);
  const isSwitchButton = (el) => el?.tagName === 'BUTTON' && el.getAttribute('role') === 'switch' && !!el.id;
  const valueOf = (el) => {
    if (isSwitchButton(el)) return el.getAttribute('aria-checked') === 'true';
    if (el.type === 'checkbox') return el.checked;
    if (el.type === 'radio') return document.querySelector(`input[type="radio"][name="${CSS.escape(el.name)}"]:checked`)?.value ?? '';
    return el.value;
  };
  const tracked = (el) => !!(el?.id || el?.name) && (/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName) || isSwitchButton(el)) && el.type !== 'file' && !el.closest('[data-sk-instant]');
  const labelFor = (el) => labels[el.id]
    || el.closest('[data-sk-label]')?.getAttribute('data-sk-label')
    || el.closest('.sk-row')?.querySelector('.sk-name')?.textContent?.trim()
    || (() => {
      const row = el.closest('.settings-row, .settings-credential-row, .settings-search-row');
      return (row?.querySelector('label > span:first-child') || row?.querySelector('label, .settings-row-label'))?.textContent?.trim();
    })()
    || el.getAttribute('aria-label')
    || 'Setting';
  const remember = (event) => {
    const el = event.target;
    if (tracked(el) && !originals.has(keyOf(el))) originals.set(keyOf(el), valueOf(el));
  };
  const changed = (event) => {
    const el = event.target;
    if (!event.isTrusted || !tracked(el)) return;
    if (!originals.has(keyOf(el))) return;
    tracker.track(keyOf(el), labelFor(el), originals.get(keyOf(el)), valueOf(el));
    updateSettingsSaveBar();
  };
  const reset = () => { tracker.clear(); originals.clear(); };
  return {
    wire() {
      const panel = document.getElementById(panelId);
      if (!panel || wired) return;
      wired = true;
      wireKit(panel);
      panel.addEventListener('focusin', remember, true);
      panel.addEventListener('pointerdown', remember, true);
      panel.addEventListener('keydown', remember, true);
      panel.addEventListener('input', changed, true);
      panel.addEventListener('change', changed, true);
      // Switch buttons (role=switch) flip in their own onclick; read them after it ran.
      panel.addEventListener('click', (event) => {
        const el = event.target.closest?.('button[role="switch"][id]');
        if (el && panel.contains(el)) changed({ target: el, isTrusted: event.isTrusted });
      });
    },
    /** Mark a change that has no form field (e.g. a code editor). */
    mark(key, label) {
      tracker.track(key, label, 'saved', 'edited');
      updateSettingsSaveBar();
    },
    changes: () => tracker.labels(),
    /** Record a change made by code on the user's behalf (e.g. "Use this address"). */
    note(el, before) {
      if (!tracked(el)) return;
      if (!originals.has(keyOf(el))) originals.set(keyOf(el), before);
      tracker.track(keyOf(el), labelFor(el), originals.get(keyOf(el)), valueOf(el));
      updateSettingsSaveBar();
    },
    // Resets and reloads only after a confirmed save. A failed save throws (the
    // bar keeps the edits and shows the error); a cancelled confirmation
    // returns { cancelled } and leaves everything exactly as it was.
    async save() {
      const outcome = await (save ? save() : saveSettings({ stayOpen: true }));
      if (outcome?.cancelled) return outcome;
      reset();
      await reload?.();
      return outcome;
    },
    async discard() {
      for (const [key, value] of originals) {
        const node = document.getElementById(key);
        if (node && isSwitchButton(node)) {
          if (valueOf(node) !== !!value) node.click();
          continue;
        }
        if (key.startsWith('radio:')) {
          const radio = document.querySelector(`input[type="radio"][name="${CSS.escape(key.slice(6))}"][value="${CSS.escape(String(value))}"]`);
          if (radio) radio.checked = true;
          continue;
        }
        const el = document.getElementById(key);
        if (!el) continue;
        if (el.type === 'checkbox') el.checked = !!value; else el.value = value;
      }
      reset();
      await reload?.();
    },
  };
}
export let settingsSaveBar = null;

function ensureSettingsSaveBar() {
  if (settingsSaveBar) return settingsSaveBar;
  const main = document.querySelector('#settings-modal .settings-page-main');
  settingsSaveBar = createSaveBar(main);
  settingsSaveBar?.bind({
    save: async () => {
      const controller = SETTINGS_PAGE_CONTROLLERS[getActiveSettingsTab()];
      if (!controller) return;
      settingsSaveBar.busy(true);
      let outcome = null;
      try {
        outcome = await controller.save();
      } catch (err) {
        settingsSaveBar.busy(false);
        updateSettingsSaveBar();
        // A partial save already names what saved and what did not.
        const message = err?.partial ? err.message : `Not saved. ${err?.message || 'Try again.'}`;
        if (settingsSaveBar.el.hidden) showToast('Not everything saved', message, 'warning', 8000);
        else settingsSaveBar.error(message);
        return;
      }
      settingsSaveBar.busy(false);
      updateSettingsSaveBar();
      if (outcome?.cancelled) return;
      showToast('Saved', `${settingsTabLabel(getActiveSettingsTab())} settings saved.`, 'success', 2500);
    },
    discard: async () => {
      const controller = SETTINGS_PAGE_CONTROLLERS[getActiveSettingsTab()];
      if (!controller) return;
      settingsSaveBar.busy(true, 'Discarding…');
      try { await controller.discard(); } finally {
        settingsSaveBar.busy(false);
        updateSettingsSaveBar();
      }
    },
  });
  return settingsSaveBar;
}

export function updateSettingsSaveBar() {
  syncSettingsSaveBar(ensureSettingsSaveBar(), SETTINGS_PAGE_CONTROLLERS[getActiveSettingsTab()]);
}

async function reloadModelsStore() {
  await loadModelSettings();
  await (modelsDeferredLoad || Promise.resolve());
}

function setTemplateFormValue(id, name) {
  const select = document.getElementById('amd-template-select');
  const nameInput = document.getElementById('amd-template-name');
  if (select) {
    if (id && !Array.from(select.options).some((option) => option.value === id)) renderAgentModelDefaultTemplates();
    select.value = id || '';
  }
  if (nameInput && name !== undefined) nameInput.value = name;
}

const LIVE_EFFORT_IDS = { openai: 'settings-openai-effort', openai_codex: 'settings-codex-effort', anthropic: 'settings-anthropic-effort', perplexity: 'settings-perplexity-effort' };
const LIVE_SPEED_IDS = { openai: 'settings-openai-speed', openai_codex: 'settings-codex-speed', anthropic: 'settings-anthropic-speed' };

export function modelsPageDeps() {
  return {
    api,
    showToast,
    getLlm: () => window._llmSettingsCache || {},
    getCatalog: getProviderCatalogItems,
    providerModelControl: getProviderModelControl,
    liveEffortId: (provider) => LIVE_EFFORT_IDS[provider] || '',
    liveSpeedId: (provider) => LIVE_SPEED_IDS[provider] || '',
    normalizeAccounts: normalizeProviderAccountsForUI,
    accountAware: (provider) => ACCOUNT_AWARE_PROVIDER_IDS.has(provider),
    getUsage: () => window._modelsUsageById || {},
    getContext: () => window._contextSelection || null,
    listModels: (provider) => fetchProviderModelsForPicker(provider, { refreshOpenAI: provider === 'openai', includeLive: provider !== 'openai_codex' }),
    fallbackModels: (provider) => uniqueStrings([...getProviderModelFallbacks(provider), ...getProviderStaticModels(provider)]),
    amdProviderChange,
    syncAmdReasoning,
    syncAmdSpeed,
    goalRoutingProviderChange,
    syncGoalRoutingReasoning,
    brainProviderChange,
    syncBrainReasoning,
    setBrainScheduleEnabled,
    loadVoiceAgentDefaultOptions,
    showProviderPanel: (provider) => {
      const select = document.getElementById('settings-llm-provider');
      if (select) {
        ensureSelectOption(select, provider);
        select.value = provider;
      }
      onProviderChange();
    },
    accountsHost: () => document.getElementById('settings-provider-accounts'),
    refreshProviders: () => refreshCredentialedRoutingProviderChoices(),
    templates: () => ({ list: amdTemplatesCache, activeId: amdActiveTemplateId, defaultId: amdDefaultTemplateId }),
    templateOps: {
      apply: async (id) => { setTemplateFormValue(id); await applyAgentModelDefaultTemplate(); },
      saveNew: async (_id, name) => { setTemplateFormValue('', name); await saveAgentModelDefaultTemplate(); },
      update: async (id, name) => { setTemplateFormValue(id, name); await saveAgentModelDefaultTemplate(); },
      default: async (id) => { setTemplateFormValue(id); await applyAsDefaultTemplate(); },
      delete: async (id) => { setTemplateFormValue(id); deleteAgentModelDefaultTemplate(); },
    },
    saveSettings,
    reload: reloadModelsStore,
    onChange: () => updateSettingsSaveBar(),
  };
}

export function providerAccountsForDefault(providerId) {
  const accounts = normalizeProviderAccountsForUI(providerId, getProviderConfigFromCache(providerId));
  return accounts.filter((account) => account?.id && account.status !== 'disconnected');
}
