// Desktop app updates: channel, check, download, install.
import { showConfirm } from '../../utils.js';

let _desktopUpdaterState = { supported: false, autoUpdateEnabled: true, updateChannel: 'stable', status: 'unsupported' };
let _desktopUpdaterEventsBound = false;

function desktopUpdaterElements() {
  return {
    toggle: document.getElementById('settings-auto-update-toggle'),
    channel: document.getElementById('settings-update-channel'),
    status: document.getElementById('settings-update-status'),
    version: document.getElementById('settings-update-version'),
    check: document.getElementById('settings-update-check'),
    download: document.getElementById('settings-update-download'),
    install: document.getElementById('settings-update-install'),
  };
}

function applyDesktopUpdateState(nextState = {}) {
  _desktopUpdaterState = { ..._desktopUpdaterState, ...nextState };
  window._prometheusUpdaterSettingsState = _desktopUpdaterState;
  const els = desktopUpdaterElements();
  if (!els.toggle && !els.status) return;

  const supported = _desktopUpdaterState.supported === true;
  const enabled = _desktopUpdaterState.autoUpdateEnabled !== false;
  const channel = _desktopUpdaterState.updateChannel === 'beta' ? 'beta' : 'stable';
  const edition = _desktopUpdaterState.desktopEdition;
  const preview = edition === 'dev' || edition === 'beta';
  const label = edition === 'dev' ? 'Dev' : 'Beta';
  const status = String(_desktopUpdaterState.status || (supported ? 'idle' : 'unsupported'));
  const version = String(_desktopUpdaterState.version || '').trim();
  const currentVersion = String(_desktopUpdaterState.currentVersion || '').trim();
  const busy = ['checking', 'downloading', 'preparing', 'installing', 'relaunching'].includes(status);

  if (els.toggle) {
    els.toggle.disabled = !supported;
    els.toggle.classList.toggle('is-on', enabled);
    els.toggle.setAttribute('aria-checked', enabled ? 'true' : 'false');
  }
  if (els.channel) {
    els.channel.disabled = preview || !supported || busy;
    const hint = els.channel.closest('.settings-row')?.querySelector('.settings-row-description');
    if (hint) {
      hint.dataset.feedHint ??= hint.textContent;
      hint.textContent = preview ? 'This preview uses its own profile and does not follow public releases.' : hint.dataset.feedHint;
    }
    if (preview && !els.channel.querySelector('option[data-preview]')) {
      const option = new Option(`${label} preview`, 'preview');
      option.dataset.preview = 'true';
      els.channel.add(option);
    }
    if (!preview) els.channel.querySelector('option[data-preview]')?.remove();
    els.channel.value = preview ? 'preview' : channel;
  }
  if (els.version) {
    els.version.textContent = preview
      ? `Prometheus ${label} ${currentVersion} · Separate profile`
      : currentVersion
      ? `Installed version ${currentVersion} · ${channel === 'beta' ? 'Beta' : 'Stable'} channel${version ? ` · release ${version}` : ''}`
      : `Installed version — · ${channel === 'beta' ? 'Beta' : 'Stable'} channel`;
  }
  if (els.status) {
    els.status.textContent = preview
      ? `Install a newer ${label} build manually. This preview cannot update your main app.`
      : !supported
      ? 'Updates are available in installed public builds.'
      : String(_desktopUpdaterState.message || (
        status === 'ready' ? 'Update downloaded and ready to install.' :
        status === 'available' ? `Prometheus ${version || 'update'} is available.` :
        status === 'checking' ? 'Checking for updates…' :
        status === 'downloading' ? 'Downloading update…' :
        status === 'installing' ? 'Installing update…' :
        enabled ? 'Prometheus is up to date.' : 'Automatic updates are off.'
      ));
  }
  if (els.check) {
    els.check.disabled = !supported || busy;
    els.check.textContent = status === 'checking' ? 'Checking…' : 'Check for updates';
  }
  if (els.download) {
    els.download.hidden = !supported || status !== 'available';
    els.download.disabled = busy;
  }
  if (els.install) {
    els.install.hidden = !supported || status !== 'ready';
    els.install.disabled = busy;
  }
}

function bindDesktopUpdaterEvents() {
  const bridge = window.prometheusUpdater;
  if (!bridge || _desktopUpdaterEventsBound) return;
  _desktopUpdaterEventsBound = true;
  if (typeof bridge.onState === 'function') bridge.onState(applyDesktopUpdateState);
}

export async function loadDesktopUpdateSettings() {
  const bridge = window.prometheusUpdater;
  if (!bridge || typeof bridge.getState !== 'function') {
    applyDesktopUpdateState({ supported: false, status: 'unsupported' });
    return;
  }
  bindDesktopUpdaterEvents();
  try {
    applyDesktopUpdateState(await bridge.getState());
  } catch (error) {
    applyDesktopUpdateState({ supported: false, status: 'error', message: error?.message || 'Could not read update settings.' });
  }
}

async function setDesktopAutoUpdate(enabled) {
  const bridge = window.prometheusUpdater;
  if (!bridge || typeof bridge.setAutoUpdateEnabled !== 'function') return;
  const toggle = desktopUpdaterElements().toggle;
  if (toggle) toggle.disabled = true;
  try {
    applyDesktopUpdateState(await bridge.setAutoUpdateEnabled(enabled === true));
  } catch (error) {
    applyDesktopUpdateState({ status: 'error', message: error?.message || 'Could not save automatic update preference.' });
  }
}

function toggleDesktopAutoUpdate() {
  return setDesktopAutoUpdate(_desktopUpdaterState.autoUpdateEnabled === false);
}

async function setDesktopUpdateChannel(channel) {
  const bridge = window.prometheusUpdater;
  if (!bridge || typeof bridge.setUpdateChannel !== 'function') return;
  const requested = String(channel || '').trim().toLowerCase();
  if (requested !== 'stable' && requested !== 'beta') {
    applyDesktopUpdateState({ updateChannel: 'stable', status: 'error', message: 'Choose Stable or Beta for desktop updates.' });
    return;
  }
  const select = desktopUpdaterElements().channel;
  if (select) select.disabled = true;
  try {
    applyDesktopUpdateState(await bridge.setUpdateChannel(requested));
  } catch (error) {
    applyDesktopUpdateState({ status: 'error', message: error?.message || 'Could not save the update channel.' });
  }
}

async function checkDesktopForUpdates() {
  const bridge = window.prometheusUpdater;
  if (!bridge || typeof bridge.checkForUpdates !== 'function') return;
  try {
    applyDesktopUpdateState({ status: 'checking', message: 'Checking for updates…' });
    applyDesktopUpdateState(await bridge.checkForUpdates());
  } catch (error) {
    applyDesktopUpdateState({ status: 'error', message: error?.message || 'Update check failed.' });
  }
}

async function downloadDesktopUpdate() {
  const bridge = window.prometheusUpdater;
  if (!bridge || typeof bridge.downloadUpdate !== 'function') return;
  try {
    applyDesktopUpdateState({ status: 'downloading', message: 'Downloading update…' });
    applyDesktopUpdateState(await bridge.downloadUpdate());
  } catch (error) {
    applyDesktopUpdateState({ status: 'error', message: error?.message || 'Update download failed.' });
  }
}

async function installDesktopUpdate() {
  const bridge = window.prometheusUpdater;
  if (!bridge || typeof bridge.installUpdate !== 'function') return;
  const confirmed = await new Promise((resolve) => showConfirm(
    'Prometheus will flush durable writes, create a protected backup of user state, close, install the verified release, reopen, and validate it.',
    () => resolve(true),
    () => resolve(false),
    {
      title: 'Install Prometheus update?',
      confirmText: 'Install & reopen',
      cancelText: 'Cancel',
      danger: true,
      details: 'Vault and credentials, settings, workspace files, memory, sessions, projects, and configured external workspaces remain in the user-data directory and are included in the retained backup.',
    },
  ));
  if (!confirmed) return;
  try {
    applyDesktopUpdateState({ status: 'installing', message: 'Closing Prometheus to install the update…' });
    applyDesktopUpdateState(await bridge.installUpdate(true));
  } catch (error) {
    applyDesktopUpdateState({ status: 'error', message: error?.message || 'Update installation failed.' });
  }
}
window.loadDesktopUpdateSettings = loadDesktopUpdateSettings;
window.toggleDesktopAutoUpdate = toggleDesktopAutoUpdate;
window.setDesktopUpdateChannel = setDesktopUpdateChannel;
window.checkDesktopForUpdates = checkDesktopForUpdates;
window.downloadDesktopUpdate = downloadDesktopUpdate;
window.installDesktopUpdate = installDesktopUpdate;
