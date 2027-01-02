// Switching tabs, opening and closing Settings, and per-tab loading.
import { returnFromMobileSettings } from '../../settings-return.js';
import { api } from '../../api.js';
import { mountBrain } from '../../settings/brain.js';
import { showConfirm } from '../../utils.js';
import { mountSavedAccessSettings } from '../../features/secure-access/secure-access-settings.js';
import { mountVoiceProviderSettings } from '../../voice/voice-provider-settings.js';
import { mountInAppBrowserSettings } from '../../features/browser-settings/inapp-browser-settings.js';
import { initSettingsMobileNav, showMobileSettingsPage } from '../../settings/settings-mobile-nav.js';
import { installControlFinder, updateDestinationTitle } from '../../settings/control-finder.js';
import { mountAgentsImports } from '../../settings/agents-imports.js';
import { keepSettingsDraft } from '../../settings/settings-kit.js';
import { mountModelsPage } from '../../settings/models-page.js';
import { renderSettingsIcon } from './settings-icons.js';
import { _scheduleSettingsVisibilityRefresh } from './settings-cache.js';
import { loadAgentsTab, setSettingsAgentsLoadedSelection } from './agents.js';
import { loadModelSettings } from './provider-models.js';
import { loadSearchSettingsSummary, quickSearchRigor } from './quick-mode.js';
import { loadDesktopStartup } from './desktop-startup.js';
import { loadDesktopUpdateSettings } from './desktop-updates.js';
import { loadHeartbeatSettings } from './heartbeat.js';
import { loadCredFields } from './credentials.js';
import { loadSecuritySettings, resetCommandPermissionListVisibility } from './security.js';
import { loadChromeProfileSettings, loadChromeSigninSync, toggleChromeProfileImportPanel } from './browser-profiles.js';
import { loadMigrationPanel } from './migration.js';
import { loadShortcutsPanel } from './site-shortcuts.js';
import { armChannelSwitchGuard, loadChannelsStatus, setChannelsStatusLoaded } from './channels.js';
import { setSettingsSaveFeedback } from './save.js';
import { loadIntegrationsTab } from './integrations.js';
import { loadProblemReports, loadStorageInventory } from './diagnostics.js';
import { SETTINGS_PAGE_CONTROLLERS, modelsPageDeps, updateSettingsSaveBar } from './save-bar.js';
import { loadAutoSettleSettings, wireAutoSettleControls } from './auto-settle.js';
import { loadPairingPanel } from './remote-access.js';
import { loadComputersPanel } from './computers.js';

// Saved access (secure-access foundation): same shared renderer as mobile.
let desktopSavedAccess = null;
function mountDesktopSavedAccess() {
  const host = document.getElementById('settings-secure-access-host');
  if (!host) return;
  if (desktopSavedAccess && host.firstChild) { desktopSavedAccess.refresh(); return; }
  desktopSavedAccess = mountSavedAccessSettings(host, {
    fetchJson: (path, opts = {}) => api(path, opts),
    getSessionId: () => String(window.activeChatSessionId || '').trim(),
    confirm: (message) => new Promise((resolve) => {
      showConfirm(message, () => resolve(true), () => resolve(false), {
        title: 'Delete saved access', confirmText: 'Delete', danger: true, onDismiss: () => resolve(false),
      });
    }),
  });
}

function setSettingsTab(tab) {
  if (keepSettingsDraft()) return false;
  if (tab === 'credentials') tab = 'search';
  // Saved access lives in Security; mobile deep links (#mobile/settings/saved-access)
  // hand off here through openMobileSettings.
  if (tab === 'saved-access') tab = 'security';
  if (tab !== 'security') desktopSavedAccess?.clearDrafts();
  if (tab !== 'brain') document.querySelector('#settings-modal .bl-root')?.remove();
  if (tab === 'migration') {
    // Keep the old navigation target working while the durable P11-37 flow
    // lives in General. The legacy migration service remains available to
    // existing callers, but users land on the reviewed import controls.
    window.settingsLegacyMigrationNotice = true;
    tab = 'system';
  }
  // Notifications is a focused view of the same app, fields and save transaction.
  const alertsOnly = tab === 'notifications';
  if (alertsOnly) tab = 'channels';
  const destination = alertsOnly ? 'notifications' : tab;
  const connection = document.getElementById('settings-channel-connection');
  if (connection) connection.hidden = alertsOnly;
  const lede = document.getElementById('settings-channel-lede');
  if (lede) lede.textContent = alertsOnly ? 'Choose a messaging app, then decide what to include when a reply finishes. Connect apps in Channels.' : 'Talk to Prometheus from a chat app you already use. Connect one channel at a time.';
  const previousTab = window.settingsTab;
  window.settingsTab = tab;
  ensureVoiceSettingsTab();
  // A newly opened section starts at its top, not at the previous section's scroll offset.
  if (previousTab !== tab || tab === 'channels') {
    const main = document.querySelector('#settings-modal .settings-page-main');
    if (main) main.scrollTop = 0;
  }
  document.getElementById('settings-modal')?.classList.toggle('sk-rebuilt', tab === 'brain' || tab === 'computers' || Object.prototype.hasOwnProperty.call(SETTINGS_PAGE_CONTROLLERS, tab));
  SETTINGS_PAGE_CONTROLLERS[tab]?.wire?.();
  // A programmatic tab switch (command palette, "open Models" links) while a
  // phone is showing the Settings home list must reveal that section.
  if (document.getElementById('settings-modal')?.classList.contains('smh-home')) showMobileSettingsPage();
  const tabs = ['system', 'appearance', 'chat', 'notifications', 'storage', 'diagnostics', 'developer', 'heartbeat', 'search', 'security', 'migration', 'models', 'brain', 'voice', 'agents', 'channels', 'integrations', 'shortcuts', 'pairing', 'computers'];
  updateDestinationTitle(destination);
  const pendingLoads = [];
  if (isPhoneHandoff()) loadSettingsExtras(tab);

  tabs.forEach(t => {
    const btn = document.getElementById(`settings-tab-${t}`);
    const panel = document.getElementById(`settings-panel-${t}`);
    if (btn) {
      btn.classList.toggle('active', t === destination);
    }
    if (panel) {
        if (t === tab) {
        const gridTabs = ['system', 'appearance', 'search', 'models'];
        panel.style.display = gridTabs.includes(t) ? 'block' : 'block';
        if (t === 'appearance' && typeof window.renderAppearanceSettings === 'function') window.renderAppearanceSettings();
        if (t === 'system') {
          pendingLoads.push(loadDesktopStartup());
          pendingLoads.push(loadDesktopUpdateSettings());
          pendingLoads.push(loadAgentsImportsPage());
        }
        if (t === 'chat') {
          wireAutoSettleControls();
          pendingLoads.push(loadAutoSettleSettings());
        }
        if (t === 'heartbeat') {
          if (!window.heartbeatSettingsLoaded) pendingLoads.push(loadHeartbeatSettings());
          else if (window.heartbeatEditor) window.heartbeatEditor.refresh();
        }
        if (t === 'channels') {
          armChannelSwitchGuard();
          pendingLoads.push(loadChannelsStatus());
        }
        if (t === 'models') {
          mountModelsPage(panel, modelsPageDeps());
          pendingLoads.push(loadModelSettings());
        }
        if (t === 'brain') pendingLoads.push(mountBrain(panel, api));
        if (t === 'voice') pendingLoads.push(loadVoiceSettings());
        if (t === 'agents') pendingLoads.push(loadAgentsTab());
        if (t === 'integrations') pendingLoads.push(loadIntegrationsTab());
        if (t === 'search') {
          pendingLoads.push(Promise.all([loadSearchSettingsSummary(), loadCredFields()]).then(() => {
            window._settingsSearchLoadedToUI = true;
          }).catch(() => {
            window._settingsSearchLoadedToUI = false;
          }));
        }
        if (t === 'security') {
          pendingLoads.push(loadSecuritySettings());
          mountDesktopSavedAccess();
        }
        if (t === 'migration') pendingLoads.push(loadMigrationPanel());
        if (t === 'shortcuts') pendingLoads.push(loadShortcutsPanel());
        if (t === 'pairing')   pendingLoads.push(loadPairingPanel());
        if (t === 'computers') loadComputersPanel();
        if (t === 'storage') pendingLoads.push(loadStorageInventory());
        if (t === 'diagnostics') pendingLoads.push(loadProblemReports());
      } else {
        panel.style.display = 'none';
      }
    }
  });

  if (pendingLoads.length) {
    Promise.allSettled(pendingLoads).catch(() => {});
  }
  updateSettingsSaveBar();
  if (tab === 'system' && window.settingsLegacyMigrationNotice) {
    window.settingsLegacyMigrationNotice = false;
    setTimeout(() => {
      const target = document.getElementById('settings-external-import');
      if (target) target.scrollIntoView({ block: 'start', behavior: 'smooth' });

    }, 0);
  }
}

function ensureVoiceSettingsTab() {
  const modal = document.getElementById('settings-modal');
  const modelTab = document.getElementById('settings-tab-models');
  const modelPanel = document.getElementById('settings-panel-models');
  if (!modal || document.getElementById('settings-panel-voice')) return;
  const tab = document.createElement('button');
  tab.id = 'settings-tab-voice';
  tab.className = modelTab?.className || 'settings-tab';
  tab.type = 'button';
  tab.dataset.settingsHint = 'Microphone, speech and playback';
  tab.dataset.settingsSearch = 'voice talk speak realtime microphone dictation audio';
  tab.innerHTML = `<span class="settings-nav-icon" data-settings-nav-icon="mic" aria-hidden="true">${renderSettingsIcon('mic', 15)}</span><span>Voice</span>`;
  tab.addEventListener('click', () => setSettingsTab('voice'));
  if (modelTab?.parentElement) modelTab.parentElement.insertBefore(tab, modelTab.previousElementSibling);
  const panel = document.createElement('div');
  panel.id = 'settings-panel-voice';
  panel.style.display = 'none';
  panel.innerHTML = '<div id="settings-voice-input"></div><div id="settings-voice-provider-settings"></div>';
  if (modelPanel?.parentElement) modelPanel.parentElement.insertBefore(panel, modelPanel.nextSibling);
  else modal.appendChild(panel);
}

async function loadVoiceSettings() {
  ensureVoiceSettingsTab();
  const inputHost = document.getElementById('settings-voice-input');
  if (inputHost) void import('../../voice/voice-input-settings.js').then(({mountVoiceInput})=>mountVoiceInput(inputHost)).catch(()=>{inputHost.textContent='Device audio controls are unavailable. Reopen Settings to retry.';});
  const container = document.getElementById('settings-voice-provider-settings');
  await mountVoiceProviderSettings(container, {
    request: api,
    onChatConnections: () => setSettingsTab('models'),
  });
}

async function openSettings(tab) {
  if (keepSettingsDraft()) return false;
  _scheduleSettingsVisibilityRefresh();
  document.getElementById('settings-modal').style.display = 'flex';
  document.body.classList.add('settings-page-open');
  window.queueNativeBrowserSurfaceSync?.({ force: true });
  const settingsSearch = document.getElementById('settings-search-input');
  if (settingsSearch) {
    settingsSearch.value = '';
    if (typeof window.filterSettingsTabs === 'function') window.filterSettingsTabs('');
  }
  window._settingsPathsLoadedToUI = false;
  window._settingsSearchLoadedToUI = false;
  window._settingsCredentialsLoadedToUI = false;
  resetCommandPermissionListVisibility();
  setSettingsSaveFeedback();
  const importToggle = document.getElementById('settings-browser-profile-import-toggle');
  let importPanelOpen = false;
  try { importPanelOpen = localStorage.getItem('prometheus.chrome-profile-import.open') === '1'; } catch {}
  if (importToggle) importToggle.checked = importPanelOpen;
  if (!isPhoneHandoff()) toggleChromeProfileImportPanel(importPanelOpen);
  loadedPhoneExtras.clear();
  pathsLoad = {};
  const targetTab = tab || window.settingsTab || 'system';
  // The inline shim always forwards a tab; it records whether the caller
  // actually asked for one so phones can open on the Settings home list.
  const explicitTab = typeof window.__promSettingsExplicitTab === 'boolean' ? window.__promSettingsExplicitTab : !!tab;
  window.__promSettingsExplicitTab = undefined;
  const homeOnly = isPhoneHandoff() && !explicitTab && window.matchMedia?.('(max-width: 760px)').matches;
  if (homeOnly) ensureVoiceSettingsTab();
  else setSettingsTab(targetTab);
  try { initSettingsMobileNav({ startOnHome: !explicitTab }); } catch (error) { console.warn('[settings] mobile nav init failed', error); if (homeOnly) setSettingsTab(targetTab); }
  installControlFinder();
  if (!isPhoneHandoff()) loadSettingsExtras();
}

const loadedPhoneExtras = new Set();
function isPhoneHandoff() {
  return document.documentElement.classList.contains('mobile-settings-handoff');
}
let pathsLoad = {};
function loadSettingsPaths() {
  if (window._settingsPathsLoadedToUI || pathsLoad.pending) return pathsLoad.pending;
  const load = pathsLoad;
  const status = document.getElementById('settings-paths-status');
  const retry = document.getElementById('settings-paths-retry');
  const fields = ['workspace-path', 'allowed-paths', 'blocked-paths'].map(id => document.getElementById(`settings-${id}`));
  for (const field of fields) if (field) field.disabled = true;
  if (status) status.textContent = 'Loading folders…';
  if (retry) { retry.hidden = true; retry.onclick = loadSettingsPaths; }
  load.pending = api('/api/settings/paths', { timeoutMs: 5000 }).then(paths => {
    if (load !== pathsLoad) return;
    const values = [paths.workspace_path || '', (paths.allowed_paths || []).join('\n'), (paths.blocked_paths || []).join('\n')];
    fields.forEach((field, i) => { if (field) { field.value = values[i]; field.disabled = false; } });
    window._settingsPathsLoadedToUI = true;
    loadedPhoneExtras.add('security');
    if (status) status.textContent = '';
  }).catch(() => {
    if (load !== pathsLoad) return;
    if (status) status.textContent = 'Could not load folder settings.';
    if (retry) retry.hidden = false;
  }).finally(() => { load.pending = null; });
  return load.pending;
}
function loadSettingsExtras(tab) {
  if (tab && loadedPhoneExtras.has(tab)) return;
  if (tab && tab !== 'security') loadedPhoneExtras.add(tab);
  // A phone opens on the section index. Initialize controls only when first
  // visited, without replacing edited form values on Back and re-entry.
  const bootJobs = [];
  if (!tab || tab === 'system') bootJobs.push(
    api('/api/status', { timeoutMs: 5000 }).then((status) => {
      const runtimeModelEl = document.getElementById('settings-runtime-model');
      const runtimeGatewayEl = document.getElementById('settings-runtime-gateway');
      const runtimeOllamaEl = document.getElementById('settings-runtime-ollama');
      if (runtimeModelEl) runtimeModelEl.textContent = status.currentModel || '-';
      if (runtimeGatewayEl) runtimeGatewayEl.textContent = status.gateway || '-';
      if (runtimeOllamaEl) runtimeOllamaEl.textContent = status.ollama ? 'Online' : 'Offline';
    }).catch(() => {}),
  );
  if (!tab || tab === 'security') bootJobs.push(loadSettingsPaths());
  if (tab === 'search') toggleChromeProfileImportPanel(!!document.getElementById('settings-browser-profile-import-toggle')?.checked);
  if (!tab || tab === 'search') bootJobs.push(
    loadSearchSettingsSummary().then(() => {
      const providerEl = document.getElementById('settings-provider');
      const rigorEl = document.getElementById('settings-search-rigor');
      const s = {
        preferred_provider: document.getElementById('r-failed')?.textContent || 'tavily',
        search_rigor: quickSearchRigor,
      };
      if (providerEl) providerEl.value = s.preferred_provider;
      if (rigorEl) rigorEl.value = s.search_rigor;
      window._settingsSearchLoadedToUI = true;
    }).catch(() => {
      window._settingsSearchLoadedToUI = false;
    }),
    loadChromeProfileSettings().catch(() => {}),
    loadChromeSigninSync().catch(() => {}),
    mountInAppBrowserSettings(document.getElementById('settings-inapp-browser-rows')).catch(() => {}),
  );
  if (!tab) bootJobs.push(loadAutoSettleSettings().catch(() => {}));
  Promise.allSettled(bootJobs).catch(() => {});
}

export function closeSettings() {
  if (keepSettingsDraft()) return false;
  document.querySelector('#settings-modal .bl-root')?.remove();
  // Navigate while Settings still covers the document; never paint desktop.
  if (returnFromMobileSettings(window.location)) return;
  setSettingsSaveFeedback();
  const modal = document.getElementById('settings-modal');
  if (modal) modal.style.display = 'none';
  document.body.classList.remove('settings-page-open');
  document.body.classList.remove('pm-mobile-overlay-open');
  window.queueNativeBrowserSurfaceSync?.({ force: true });
  setChannelsStatusLoaded(false);
  setSettingsAgentsLoadedSelection('');
  returnFromMobileSettings(window.location);
}

// -- Agents & imports (replaces the P11-37 external import panel) ---------------------------------------------------------------
// The page is rendered by ../settings/agents-imports.js, shared with mobile.
// It reuses /api/imports/* (jobs, confirm, retry, rollback) and adds the
// opened-row routes under /api/imports/agents.
function loadAgentsImportsPage() {
  const container = document.getElementById('settings-agents-imports');
  if (!container) return Promise.resolve();
  mountAgentsImports(container, {
    surface: 'desktop',
    request: (path, opts = {}) => api(path, opts),
    openPlugins: () => { if (typeof window.setMode === 'function') window.setMode('plugins'); },
  });
  return Promise.resolve();
}
window.closeSettings = closeSettings;
window.loadAgentsImportsPage = loadAgentsImportsPage;
window.openSettings = openSettings;
window.setSettingsTab = setSettingsTab;
