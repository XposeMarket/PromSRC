// Chrome profile import and in-app browser profile.
import { api } from '../../api.js';
import { showConfirm } from '../../utils.js';

let chromeProfileCatalog = { profiles: [], imported: [] };

function getChromeProfilesBridge() {
  return window.prometheusChromeProfiles && typeof window.prometheusChromeProfiles.detect === 'function'
    ? window.prometheusChromeProfiles
    : null;
}

function setChromeProfileImportStatus(message, tone = '') {
  const status = document.getElementById('settings-chrome-profile-status');
  if (!status) return;
  status.textContent = String(message || '');
  status.dataset.tone = String(tone || '').trim();
}

function getStoredInHouseProfileId() {
  try { return localStorage.getItem('prometheus.inhouse.profile') || 'main'; } catch { return 'main'; }
}

function setStoredInHouseProfileId(profileId) {
  const value = String(profileId || '').trim() || 'main';
  try { localStorage.setItem('prometheus.inhouse.profile', value); } catch {}
  return value;
}

function renderChromeProfileCatalog(catalog = chromeProfileCatalog) {
  chromeProfileCatalog = {
    profiles: Array.isArray(catalog?.profiles) ? catalog.profiles : [],
    imported: Array.isArray(catalog?.imported) ? catalog.imported : [],
  };
  const defaultSelect = document.getElementById('settings-browser-profile-default');
  const detectedSelect = document.getElementById('settings-chrome-profile-select');
  if (defaultSelect) {
    defaultSelect.replaceChildren(new Option('Prometheus profile', 'main'));
    chromeProfileCatalog.imported.forEach((profile) => {
      const option = new Option(`Imported Chrome · ${profile.name || profile.directory || profile.id}`, profile.id);
      defaultSelect.appendChild(option);
    });
    const stored = getStoredInHouseProfileId();
    defaultSelect.value = [...defaultSelect.options].some((option) => option.value === stored) ? stored : 'main';
    if (defaultSelect.value !== stored) setStoredInHouseProfileId('main');
  }
  if (detectedSelect) {
    detectedSelect.replaceChildren();
    if (!chromeProfileCatalog.profiles.length) {
      detectedSelect.appendChild(new Option('No Chrome profiles detected', ''));
      detectedSelect.disabled = true;
    } else {
      chromeProfileCatalog.profiles.forEach((profile) => {
        const suffix = profile.imported ? ' · already imported' : '';
        const option = new Option(`${profile.name || profile.directory} · ${profile.sourceLabel || 'Chrome'}${suffix}`, profile.id);
        detectedSelect.appendChild(option);
      });
      detectedSelect.disabled = false;
    }
  }
  const toggle = document.getElementById('settings-browser-profile-import-toggle');
  const panel = document.getElementById('settings-chrome-profile-import-panel');
  const bridge = getChromeProfilesBridge();
  if (!bridge) {
    if (toggle) toggle.disabled = true;
    if (defaultSelect) defaultSelect.disabled = true;
    if (panel) {
      panel.hidden = false;
      panel.style.display = 'block';
      // No bridge outside the desktop app: show only the note, not a dead select + Import button.
      const controls = panel.querySelector('.settings-chrome-profile-import-controls');
      if (controls) controls.hidden = true;
    }
    setChromeProfileImportStatus('Chrome profile import is available in the Prometheus desktop app.', 'muted');
    return;
  }
  if (toggle) toggle.disabled = false;
  if (defaultSelect) defaultSelect.disabled = false;
}

export async function loadChromeProfileSettings() {
  const bridge = getChromeProfilesBridge();
  if (!bridge) {
    renderChromeProfileCatalog({ profiles: [], imported: [] });
    return;
  }
  try {
    setChromeProfileImportStatus('Detecting Chrome profiles…');
    const catalog = await bridge.detect();
    renderChromeProfileCatalog(catalog);
    const count = Array.isArray(catalog?.profiles) ? catalog.profiles.length : 0;
    const importedCount = Array.isArray(catalog?.imported) ? catalog.imported.length : 0;
    setChromeProfileImportStatus(
      count
        ? `${count} Chrome profile${count === 1 ? '' : 's'} detected${importedCount ? ` · ${importedCount} imported` : ''}. Close Chrome before importing for the cleanest copy.`
        : 'No Chrome profiles were detected on this computer.',
      count ? '' : 'muted',
    );
  } catch (error) {
    renderChromeProfileCatalog({ profiles: [], imported: [] });
    setChromeProfileImportStatus(`Could not detect Chrome profiles: ${error?.message || error}`, 'error');
  }
}

// The toggle already shows on/off; the hint under the label only explains what "on" does.
function chromeSigninStatusText(data) {
  return data?.enabled ? 'Opening a site copies its Chrome sign-in.' : '';
}

export async function loadChromeSigninSync() {
  const toggle = document.getElementById('settings-chrome-signin-sync-toggle');
  const status = document.getElementById('settings-chrome-signin-sync-status');
  try {
    // api() adds the paired-device token; raw fetch fails with 401 through the funnel/phone.
    const data = await api('/api/browser/chrome-signin-sync', { dedupe: false });
    if (toggle) toggle.checked = data?.enabled === true;
    if (status) status.textContent = chromeSigninStatusText(data);
  } catch (error) {
    if (status) status.textContent = `Could not read this setting: ${error?.message || error}`;
  }
}

async function setChromeSigninSync(enabled) {
  const status = document.getElementById('settings-chrome-signin-sync-status');
  try {
    const data = await api('/api/browser/chrome-signin-sync', {
      method: 'POST',
      body: JSON.stringify({ enabled: enabled === true }),
    });
    if (data?.success === false) throw new Error(data?.error || 'Save failed');
    if (status) status.textContent = chromeSigninStatusText(data);
  } catch (error) {
    if (status) status.textContent = `Could not save: ${error?.message || error}`;
    await loadChromeSigninSync();
  }
}

export function toggleChromeProfileImportPanel(enabled) {
  const panel = document.getElementById('settings-chrome-profile-import-panel');
  const next = enabled === true;
  try { localStorage.setItem('prometheus.chrome-profile-import.open', next ? '1' : '0'); } catch {}
  if (panel) {
    panel.hidden = !next;
    panel.style.display = next ? 'block' : 'none';
  }
  if (next) void loadChromeProfileSettings();
}

function selectInHouseBrowserProfile(profileId) {
  const value = setStoredInHouseProfileId(profileId);
  window.dispatchEvent(new CustomEvent('prometheus-inhouse-profile-changed', { detail: { profileId: value } }));
  const sessionId = String(window.activeChatSessionId || window.agentSessionId || '').trim();
  if (sessionId && window.ws && window.ws.readyState === WebSocket.OPEN) {
    try {
      window.ws.send(JSON.stringify({
        type: 'browser:profile_preference',
        sessionId,
        profile: value,
        timestamp: Date.now(),
      }));
    } catch {}
  }
  setChromeProfileImportStatus(value === 'main' ? 'New in-app browser sessions use the Prometheus profile.' : 'New in-app browser sessions use the imported profile.', '');
}

async function importSelectedChromeProfile() {
  const bridge = getChromeProfilesBridge();
  const select = document.getElementById('settings-chrome-profile-select');
  const profileId = String(select?.value || '').trim();
  const profile = chromeProfileCatalog.profiles.find((entry) => entry.id === profileId);
  if (!bridge || !profileId || !profile) {
    setChromeProfileImportStatus('Choose a detected Chrome profile first.', 'error');
    return;
  }
  const confirmed = await new Promise((resolve) => showConfirm(
    `Prometheus will copy “${profile.name || profile.directory}” into its own persistent browser storage. Your Chrome profile will not be modified.`,
    () => resolve(true),
    () => resolve(false),
    {
      title: 'Import Chrome profile?',
      confirmText: 'Import profile',
      cancelText: 'Cancel',
      details: `Source: ${profile.sourceLabel || 'Chrome'} · ${profile.directory}\nClose Chrome before importing. Passwords and cookies may require signing in again when the operating system encrypts them for the original browser app.`,
    },
  ));
  if (!confirmed) return;
  try {
    setChromeProfileImportStatus('Copying profile data…');
    const imported = await bridge.import(profileId);
    await loadChromeProfileSettings();
    if (imported?.id) {
      setStoredInHouseProfileId(imported.id);
      const defaultSelect = document.getElementById('settings-browser-profile-default');
      if (defaultSelect) defaultSelect.value = imported.id;
    }
    setChromeProfileImportStatus(`Imported ${imported?.name || profile.name || profile.directory}. New in-app browser sessions can use it from the profile selector.`, 'success');
  } catch (error) {
    setChromeProfileImportStatus(`Chrome profile import failed: ${error?.message || error}`, 'error');
  }
}
window.loadChromeProfileSettings = loadChromeProfileSettings;
window.toggleChromeProfileImportPanel = toggleChromeProfileImportPanel;
window.setChromeSigninSync = setChromeSigninSync;
window.loadChromeSigninSync = loadChromeSigninSync;
window.selectInHouseBrowserProfile = selectInHouseBrowserProfile;
window.importSelectedChromeProfile = importSelectedChromeProfile;
