// Opening at sign-in. Read and changed through the gateway, so a paired phone
// controls the computer Prometheus runs on, not the phone.
import { api } from '../../api.js';

function renderDesktopStartup({ supported = false, enabled = false, reason = '' } = {}) {
  const toggle = document.getElementById('settings-startup-toggle');
  const status = document.getElementById('settings-startup-status');
  if (!toggle || !status) return;
  toggle.disabled = !supported;
  toggle.classList.toggle('is-on', enabled);
  toggle.setAttribute('aria-checked', String(enabled));
  status.textContent = reason || 'Opens Prometheus after the computer restarts and you sign in.';
}

export async function loadDesktopStartup() {
  try {
    renderDesktopStartup((await api('/api/settings/startup')).startup);
  } catch (error) {
    renderDesktopStartup({ reason: error?.message || 'Could not read the startup setting.' });
  }
}

async function toggleDesktopStartup() {
  const toggle = document.getElementById('settings-startup-toggle');
  if (!toggle || toggle.disabled) return;
  const enabled = toggle.getAttribute('aria-checked') === 'true';
  toggle.disabled = true;
  try {
    renderDesktopStartup((await api('/api/settings/startup', { method: 'POST', body: JSON.stringify({ enabled: !enabled }) })).startup);
  } catch (error) {
    renderDesktopStartup({ supported: true, enabled, reason: error?.message || 'Could not change the startup setting.' });
  }
}

window.toggleDesktopStartup = toggleDesktopStartup;
