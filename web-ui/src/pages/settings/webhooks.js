// Webhook settings.
import { api } from '../../api.js';
import { SETTINGS_DATA_CACHE_TTL_MS, _markSettingsCacheBusted, _withSettingsCache } from './settings-cache.js';
import { showIntegMsg } from './integrations.js';
import { SETTINGS_PAGE_CONTROLLERS } from './save-bar.js';

// --- Webhooks -----------------------------------------------------------------

function applyWebhookPayload(payload = {}) {
  const h = payload?.hooks || {};
  const cb = document.getElementById('wh-enabled');
  const inp = document.getElementById('wh-token');
  const pathInp = document.getElementById('wh-path');
  if (cb) cb.checked = h.enabled === true;
  if (inp) inp.value = h.tokenSet ? '••••••••' : '';
  if (pathInp) pathInp.value = h.path || '/hooks';
  updateWebhookStatus(h.enabled, h.tokenSet);
  updateWebhookUrlDisplay(h.enabled, h.tokenSet, h.path || '/hooks');
}

export async function loadWebhookSettings() {
  const cached = _withSettingsCache({
    key: 'settings-webhooks',
    ttlMs: SETTINGS_DATA_CACHE_TTL_MS.integrationsWebhook,
    fetcher: () => api('/api/settings/hooks'),
  });
  if (cached.value) {
    applyWebhookPayload(cached.value);
    if (!cached.refreshPromise) return;
    cached.refreshPromise.then((fresh) => {
      if (fresh) applyWebhookPayload(fresh);
    }).catch(() => {});
    return;
  }
  try {
    const data = await cached.refreshPromise;
    if (data) applyWebhookPayload(data);
  } catch(e) {
    console.warn('loadWebhookSettings:', e);
  }
}

function updateWebhookStatus(enabled, tokenSet) {
  const dot = document.getElementById('wh-status-dot');
  const txt = document.getElementById('wh-status-text');
  if (!dot || !txt) return;
  if (enabled && tokenSet) {
    dot.style.background = '#22c55e';
    txt.textContent = 'Active — endpoint is running';
    txt.style.color = '#166534';
  } else if (!enabled) {
    dot.style.background = '#ccc';
    txt.textContent = 'Disabled';
    txt.style.color = 'var(--muted)';
  } else {
    dot.style.background = '#f59e0b';
    txt.textContent = 'Enabled but no token set';
    txt.style.color = '#92400e';
  }
}

function updateWebhookUrlDisplay(enabled, tokenSet, hookPath) {
  const el = document.getElementById('wh-url-display');
  if (!el) return;
  if (enabled && tokenSet) {
    const origin = window.location.origin || 'http://localhost:18789';
    el.style.display = 'block';
    el.textContent = origin + hookPath + '/agent';
  } else {
    el.style.display = 'none';
  }
}

function generateWebhookToken() {
  const arr = new Uint8Array(24);
  crypto.getRandomValues(arr);
  const token = Array.from(arr).map(b => b.toString(16).padStart(2,'0')).join('');
  const inp = document.getElementById('wh-token');
  if (inp) {
    const before = inp.value;
    inp.value = token; inp.type = 'text'; setTimeout(() => { inp.type = 'password'; }, 4000);
    SETTINGS_PAGE_CONTROLLERS.integrations?.note?.(inp, before);
  }
}

export async function saveWebhookSettings({ throwOnError = false } = {}) {
  const enabled = document.getElementById('wh-enabled')?.checked ?? false;
  const rawToken = document.getElementById('wh-token')?.value?.trim() || '';
  const hookPath = document.getElementById('wh-path')?.value?.trim() || '/hooks';
  let r;
  try {
    r = await api('/api/settings/hooks', {
      method: 'POST',
      body: JSON.stringify({ enabled, token: rawToken, path: hookPath }),
    });
  } catch(e) {
    showIntegMsg('Save failed: ' + e.message, '#991b1b', '#fef2f2');
    if (throwOnError) throw e;
    return null;
  }
  if (!r?.success) {
    showIntegMsg('Error: ' + (r?.error || 'Unknown error'), '#991b1b', '#fef2f2');
    if (throwOnError) throw new Error(r?.error || 'Webhook settings were not saved.');
    return null;
  }
  try {
    _markSettingsCacheBusted('settings-webhooks');
    await loadWebhookSettings();
    showIntegMsg('? Webhook settings saved — restart gateway to apply', '#166534', '#f0fdf4');
  } catch(e) {
    // Saved on the gateway; only the refresh after it failed.
    showIntegMsg('Saved. Reload failed: ' + e.message, '#991b1b', '#fef2f2');
  }
  return r;
}

async function testWebhookEndpoint() {
  try {
    const r = await api('/api/settings/hooks/test', { method: 'POST' });
    if (r.success) {
      showIntegMsg('? ' + (r.message || 'Endpoint is active'), '#166534', '#f0fdf4');
    } else {
      showIntegMsg('? ' + (r.error || 'Test failed'), '#991b1b', '#fef2f2');
    }
  } catch(e) {
    showIntegMsg('Test failed: ' + e.message, '#991b1b', '#fef2f2');
  }
}

function copyWebhookCurl() {
  const origin = window.location.origin || 'http://localhost:18789';
  const hookPath = document.getElementById('wh-path')?.value?.trim() || '/hooks';
  const curl = `curl -X POST ${origin}${hookPath}/agent \\
  -H "x-prometheus-token: YOUR_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{"message": "Hello from webhook", "name": "MyApp", "deliver": true}'`;
  navigator.clipboard?.writeText(curl).then(() => {
    showIntegMsg('cURL example copied to clipboard', '#1e40af', '#eff6ff');
  }).catch(() => {
    showIntegMsg('Could not copy — check browser permissions', '#92400e', '#fffbeb');
  });
}
window.copyWebhookCurl = copyWebhookCurl;
window.generateWebhookToken = generateWebhookToken;
window.loadWebhookSettings = loadWebhookSettings;
window.saveWebhookSettings = saveWebhookSettings;
window.testWebhookEndpoint = testWebhookEndpoint;
window.updateWebhookStatus = updateWebhookStatus;
window.updateWebhookUrlDisplay = updateWebhookUrlDisplay;
