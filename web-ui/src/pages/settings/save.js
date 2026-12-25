// Build each tab's payload and save Settings.
import { api } from '../../api.js';
import { showToast } from '../../utils.js';
import { fetchCredentialedModelProviderIds } from '../../components/model-provider-credentials.js';
import { addProcessEntry } from './missions.js';
import { setSettingsStatus } from './settings-icons.js';
import { _markSettingsCacheBusted } from './settings-cache.js';
import { buildProviderPayload } from './provider-models.js';
import { assignQuickSearchRigor, loadSearchSettingsSummary, updateQuickModeUI } from './quick-mode.js';
import { closeSettings } from './settings-tabs.js';
import { saveHeartbeatSettings } from './heartbeat.js';
import { extraSearchProviders, loadCredFields } from './credentials.js';
import { renderProviderSelectors } from './provider-panels.js';
import { getTerminalPermissionModeFromUI, getWorkspaceToolModeFromUI } from './security.js';
import { saveSelectedChannelSettings } from './channels.js';
import { persistAgentModelDefaultsFromForm } from './agent-model-defaults.js';
import { askAutoSettleActivationMode, buildAutoSettlePayloadFromUI, loadAutoSettleSettings } from './auto-settle.js';
import { persistBrainModelConfigFromForm } from './brain-models.js';
import { _saveRemoteAccess } from './remote-access.js';

export function setSettingsSaveFeedback(state = 'idle', label = 'Save') {
  const btn = document.getElementById('settings-save-btn');
  const status = document.getElementById('settings-save-status');
  if (btn) {
    btn.disabled = state === 'saving' || state === 'saved';
    btn.textContent = label;
    btn.dataset.saveState = state;
    btn.setAttribute('aria-busy', state === 'saving' ? 'true' : 'false');
    btn.classList.toggle('is-saving', state === 'saving');
    btn.classList.toggle('is-saved', state === 'saved');
    btn.classList.toggle('is-save-error', state === 'error');
  }
  if (status) {
    status.textContent = state === 'saving'
      ? 'Saving settings…'
      : state === 'saved'
        ? 'Saved'
        : state === 'error'
          ? 'Save failed'
          : '';
    status.dataset.saveState = state;
  }
}

function waitForSettingsSaveFeedback() {
  return new Promise((resolve) => setTimeout(resolve, 650));
}

export function getActiveSettingsTab() {
  const fromWindow = String(window.settingsTab || '').trim();
  if (fromWindow) return fromWindow === 'credentials' ? 'search' : fromWindow;
  const activePanel = Array.from(document.querySelectorAll('[id^="settings-panel-"]'))
    .find((panel) => panel && panel.style.display !== 'none');
  const activeTab = activePanel?.id?.replace(/^settings-panel-/, '') || 'system';
  return activeTab === 'credentials' ? 'search' : activeTab;
}

export function getSettingsValue(id, fallback = '') {
  const el = document.getElementById(id);
  if (!el || !('value' in el)) return fallback;
  return String(el.value ?? fallback);
}

function getSettingsLines(id) {
  return getSettingsValue(id)
    .split('\n')
    .map(s => s.trim())
    .filter(Boolean);
}

function buildSettingsPathsPayload() {
  return {
    workspace_path: getSettingsValue('settings-workspace-path').trim(),
    allowed_paths: getSettingsLines('settings-allowed-paths'),
    blocked_paths: getSettingsLines('settings-blocked-paths'),
  };
}

function buildSearchTabPayload() {
  const payload = {};
  const providerEl = document.getElementById('settings-provider');
  const rigorEl = document.getElementById('settings-search-rigor');
  if (providerEl) payload.preferred_provider = providerEl.value || '';
  if (rigorEl) payload.search_rigor = rigorEl.value || 'verified';
  return payload;
}

function buildCredentialTabPayload() {
  return {
    tinyfish_api_key: getSettingsValue('cred-tinyfish-key').trim(),
    tavily_api_key: getSettingsValue('cred-tavily-key').trim(),
    google_api_key: getSettingsValue('cred-google-key').trim(),
    google_cx: getSettingsValue('cred-google-cx').trim(),
    brave_api_key: getSettingsValue('cred-brave-key').trim(),
    ...Object.fromEntries(extraSearchProviders.map((p) => [p.field, getSettingsValue(`cred-extra-${p.id}`).trim()])),
  };
}

function buildLegacyModelPayload() {
  const primaryModel = getSettingsValue('settings-primary-model').trim();
  const payload = {
    ollama_endpoint: getSettingsValue('settings-ollama-endpoint', 'http://localhost:11434') || 'http://localhost:11434',
  };
  if (primaryModel) {
    payload.primary = primaryModel;
    payload.roles = {
      manager: primaryModel,
      executor: primaryModel,
      verifier: primaryModel,
    };
  }
  return payload;
}

function buildSessionSettingsPayload() {
  const goalRoute = (type) => {
    const provider = getSettingsValue(`goal-${type}-prov`).trim();
    const model = getSettingsValue(`goal-${type}-model`).trim();
    return provider && model ? `${provider}/${model}` : '';
  };
  return {
    rollingCompactionEnabled: document.getElementById('settings-rolling-compaction-enabled')?.checked !== false,
    rollingCompactionMessageCount: Number(getSettingsValue('settings-rolling-compaction-count', '20') || 20),
    rollingCompactionToolTurns: Number(getSettingsValue('settings-rolling-compaction-tools', '5') || 5),
    rollingCompactionSummaryMaxWords: Number(getSettingsValue('settings-rolling-compaction-words', '900') || 900),
    rollingCompactionModel: getSettingsValue('settings-rolling-compaction-model').trim(),
    mainChatGoals: {
      compactionModel: goalRoute('compactor'),
      compactionReasoning: getSettingsValue('goal-compactor-reasoning').trim(),
      completionVerificationEnabled: document.getElementById('goal-verifier-enabled')?.checked !== false,
      verifierModel: goalRoute('verifier'),
      verifierReasoning: getSettingsValue('goal-verifier-reasoning').trim(),
    },
  };
}

function buildSettingsBulkPayloadForTab(tab) {
  const activeTab = String(tab || '').trim();
  if (activeTab === 'chat') {
    const mode = document.getElementById('settings-busy-composer-mode');
    if (!mode || mode.disabled) throw new Error('Reopen Chat & composer to load settings.');
    return { session: { busyComposerMode: mode.value, autoSettle: buildAutoSettlePayloadFromUI() } };
  }
  if (activeTab === 'search') {
    if (!window._settingsSearchLoadedToUI || !window._settingsCredentialsLoadedToUI) throw new Error('Search settings are still loading.');
    const search = { ...buildSearchTabPayload(), ...buildCredentialTabPayload() };
    return Object.keys(search).length ? { search } : {};
  }
  if (activeTab === 'credentials') {
    if (!window._settingsCredentialsLoadedToUI) throw new Error('Credential fields are still loading.');
    return { search: buildCredentialTabPayload() };
  }
  if (activeTab === 'security') {
    if (!window._settingsSecurityLoadedToUI) throw new Error('Security settings are still loading.');
    const payload = {
      security: {
        terminalPermissionMode: getTerminalPermissionModeFromUI(),
        workspaceToolMode: getWorkspaceToolModeFromUI(),
      },
    };
    if (!window._settingsPathsLoadedToUI) throw new Error('Folder settings have not loaded. Retry loading folders before saving.');
    payload.paths = buildSettingsPathsPayload();
    return payload;
  }
  if (activeTab === 'models') {
    if (!window._llmSettingsLoadedToUI) throw new Error('Model settings are still loading.');
    const payload = {
      model: buildLegacyModelPayload(),
      llm: buildProviderPayload(),
    };
    if (window._settingsSessionLoadedToUI) {
      payload.session = buildSessionSettingsPayload();
    }
    return payload;
  }
  return {};
}

export function settingsTabLabel(tab) {
  return String(tab || 'settings').replace(/-/g, ' ').replace(/^./, c => c.toUpperCase());
}

/** Returned (not thrown) when the user cancels a confirmation: nothing was sent. */
const SETTINGS_SAVE_CANCELLED = Object.freeze({ cancelled: true });

// Models saves with up to three requests, in order. Only the current attempt is
// tracked, so a failure can say which requests went through. Nothing is skipped
// on a retry: all three requests are resent (each one writes the whole form, so
// resending is safe), and every change stays on the save bar until a full save.
// An earlier design skipped requests it believed were already saved; a preset
// applied in between or a re-edit made that record wrong (review of PR #973).
const MODELS_SAVE_STAGES = {
  bulk: 'Accounts, Main chat and Compaction Model',
  defaults: 'Job models',
  brain: 'Brain models',
};
const modelsSaveDone = [];
export function resetModelsSaveProgress() { modelsSaveDone.length = 0; }
export async function runModelsSaveStage(stage, body, send) {
  if (!stage) return send();
  let result;
  try {
    result = await send();
  } catch (err) {
    if (err && typeof err === 'object') err.failedStage = stage;
    throw err;
  }
  if (!modelsSaveDone.includes(stage)) modelsSaveDone.push(stage);
  return result;
}
/** A failure after earlier Models requests succeeded says plainly what saved and what did not. */
function modelsPartialSaveError(err) {
  const saved = modelsSaveDone.slice();
  if (!err?.failedStage || !saved.length) return err;
  const reason = String(err.message || '').trim();
  const out = new Error(`Part saved: ${saved.map((stage) => MODELS_SAVE_STAGES[stage]).join(', ')}. Not saved: ${MODELS_SAVE_STAGES[err.failedStage]}${reason ? ` (${reason})` : ''}. Your changes are kept; Save again to retry.`);
  out.partial = true;
  out.savedStages = saved;
  out.failedStage = err.failedStage;
  return out;
}

export async function saveSettings(options = {}) {
  // stayOpen: called by the page save bar. It keeps Settings open and lets the
  // bar show the error instead of the old footer. The request bodies are the same.
  const stayOpen = options?.stayOpen === true;
  const btn = document.getElementById('settings-save-btn');
  if (btn?.disabled && !stayOpen) return; // prevent double-submit
  setSettingsSaveFeedback('saving', 'Saving…');

  const resetBtn = () => setSettingsSaveFeedback();
  // Safety valve — re-enable button after 15s no matter what
  const safetyTimer = setTimeout(resetBtn, 15000);
  try {
    const activeTab = getActiveSettingsTab();
    resetModelsSaveProgress();
    const bulkPayload = buildSettingsBulkPayloadForTab(activeTab);
    if (activeTab === 'chat' && bulkPayload.session?.autoSettle?.afterDays === 'custom') {
      const activationMode = await askAutoSettleActivationMode();
      if (!activationMode) {
        resetBtn();
        return SETTINGS_SAVE_CANCELLED;
      }
      bulkPayload.session.autoSettle.activationMode = activationMode;
    }
    let savedAnything = false;
    let saveResponse = null;
    if (Object.keys(bulkPayload).length) {
      const bulkBody = JSON.stringify(bulkPayload);
      await runModelsSaveStage(activeTab === 'models' ? 'bulk' : '', bulkBody, async () => {
        saveResponse = await api('/api/settings/bulk', {
          method: 'POST',
          body: bulkBody,
        });
        if (saveResponse?.success === false) throw new Error(saveResponse.error || 'Settings were not saved.');
      });
      savedAnything = true;
    }
    if (activeTab === 'models') {
      await saveModelTabLiveSettings({ showStatus: false, staged: true });
      // Every Models request is now saved; a later save starts fresh.
      resetModelsSaveProgress();
      savedAnything = true;
      // A newly saved credential becomes available to all right-side routing
      // selectors immediately, without changing the live main-chat provider.
      await fetchCredentialedModelProviderIds(true);
      renderProviderSelectors();
      if (typeof window.applyReasoningPrefsFromProviderConfig === 'function' && bulkPayload.llm) {
        window.applyReasoningPrefsFromProviderConfig(bulkPayload.llm, window._llmSettingsCache?.provider || bulkPayload.llm.provider);
      }
    } else if (activeTab === 'heartbeat' && typeof saveHeartbeatSettings === 'function') {
      await saveHeartbeatSettings({ throwOnError: true });
      savedAnything = true;
    } else if (activeTab === 'channels' && typeof saveSelectedChannelSettings === 'function') {
      await saveSelectedChannelSettings({ throwOnError: true });
      savedAnything = true;
    } else if (activeTab === 'pairing' && typeof _saveRemoteAccess === 'function') {
      await _saveRemoteAccess({ throwOnError: true });
      savedAnything = true;
    }
    if (activeTab === 'chat') {
      _markSettingsCacheBusted('settings-system');
      await loadAutoSettleSettings().catch(() => {});
      if (saveResponse?.autoSettleRun) {
        const run = saveResponse.autoSettleRun;
        showToast('Auto-settle completed', `${Number(run.settled || 0)} eligible chat(s) moved to Settled Chats. Protected conversations were skipped.`, 'success', 5000);
      }
    }
    if (!savedAnything) {
      addProcessEntry('info', `${settingsTabLabel(activeTab)} has no footer-saved settings.`);
      setSettingsSaveFeedback('saved', 'Saved ✓');
      await waitForSettingsSaveFeedback();
      resetBtn();
      return;
    }
    if (activeTab === 'search') {
      _markSettingsCacheBusted('settings-search-summary');
      _markSettingsCacheBusted('settings-credentials-fields');
      loadSearchSettingsSummary().catch(() => {});
      loadCredFields().catch(() => {});
      if (bulkPayload.search?.search_rigor) assignQuickSearchRigor(bulkPayload.search.search_rigor);
    }
    if (activeTab === 'models') {
      _markSettingsCacheBusted('settings-models');
    }
    if (activeTab === 'channels') {
      _markSettingsCacheBusted('settings-channels');
    }
    if (activeTab === 'integrations') {
      _markSettingsCacheBusted('settings-webhooks');
      _markSettingsCacheBusted('settings-mcp');
    }
    const securityStatus = document.getElementById('settings-security-status');
    if (activeTab === 'security' && securityStatus) setSettingsStatus(securityStatus, 'success', 'Saved');
    updateQuickModeUI();
    addProcessEntry('final', `${settingsTabLabel(activeTab)} settings saved.`);
    if (stayOpen) {
      resetBtn();
      return;
    }
    setSettingsSaveFeedback('saved', 'Saved ✓');
    await waitForSettingsSaveFeedback();
    closeSettings();
  } catch (caught) {
    const err = getActiveSettingsTab() === 'models' ? modelsPartialSaveError(caught) : caught;
    addProcessEntry('error', `Failed to save settings: ${err.message}`);
    if (stayOpen) {
      resetBtn();
      throw err;
    }
    setSettingsSaveFeedback('error', 'Try again');
    setTimeout(resetBtn, 1800);
  } finally {
    clearTimeout(safetyTimer);
  }
}

async function saveModelTabLiveSettings({ showStatus = false, staged = false } = {}) {
  await persistAgentModelDefaultsFromForm({ showStatus, stage: staged ? 'defaults' : '' });
  await persistBrainModelConfigFromForm({ showStatus, stage: staged ? 'brain' : '' });
}
window.saveSettings = saveSettings;
