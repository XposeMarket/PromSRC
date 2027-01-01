// Official X API sign-in.
import { api } from '../../api.js';
import { openProtectedPluginCard } from '../../features/secure-access/protected-plugin-card.js';
import { postJson } from '../../features/secure-access/secure-access-core.js';
import { setSettingsStatus } from './settings-icons.js';

// --- Official X API OAuth UI -----------------------------------------

let _xApiPollTimer = null;

async function refreshXApiStatus() {
  const statusEl = document.getElementById('x-api-oauth-status');
  try {
    const data = await api('/api/auth/x-api/status');
    const redirect = document.getElementById('x-api-redirect-uri');
    const scopes = document.getElementById('x-api-scopes');
    const acct = document.getElementById('x-api-oauth-account-id');
    if (redirect && !redirect.value) redirect.value = data?.redirect_uri || 'http://localhost:8080/callback';
    if (scopes && !scopes.value) scopes.value = (data?.scopes || []).join(' ');
    if (acct) {
      if (data?.connected) {
        const who = data.username ? `@${data.username}` : (data.user_id ? `user ${data.user_id}` : 'account connected');
        const expires = data.expires_at ? ` - refreshes after ${new Date(data.expires_at).toLocaleString()}` : '';
        acct.textContent = `X API OAuth connected: ${who}${expires}`;
      } else if (data?.credentialsConfigured) {
        acct.textContent = 'X API app saved. Connect OAuth when ready.';
      } else {
        acct.textContent = '';
      }
    }
    if (statusEl && data?.redirect_uri) {
      setSettingsStatus(statusEl, 'info', `Redirect URI: ${data.redirect_uri}`);
    }
  } catch {}
}

async function saveXApiCredentials() {
  // Migrated: shared protected card (owner consent, fixed callback/scopes, no raw fields here).
  await openProtectedPluginCard((path, opts = {}) => api(path, opts), { serviceId: 'x', onSaved: () => refreshXApiStatus() });
}

async function startXApiOAuth() {
  const statusEl = document.getElementById('x-api-oauth-status');
  setSettingsStatus(statusEl, 'info', 'Starting X API OAuth...');
  if (_xApiPollTimer) { clearTimeout(_xApiPollTimer); _xApiPollTimer = null; }
  try {
    const data = await api('/api/auth/x-api/start', { method: 'POST', body: '{}' });
    if (data?.error) {
      setSettingsStatus(statusEl, 'error', data.error);
      return;
    }
    if (data?.authUrl) {
      if (typeof window.openPrometheusExternalLink === 'function') window.openPrometheusExternalLink(data.authUrl, { target: '_blank' });
      else window.open(data.authUrl, '_blank');
      setSettingsStatus(statusEl, 'info', 'Waiting for X browser authorization...');
      _xApiPollTimer = setTimeout(_pollXApiOAuth, 2000);
    } else {
      setSettingsStatus(statusEl, 'error', 'No X API auth URL returned.');
    }
  } catch (e) {
    setSettingsStatus(statusEl, 'error', e.message);
  }
}

async function _pollXApiOAuth() {
  _xApiPollTimer = null;
  const statusEl = document.getElementById('x-api-oauth-status');
  try {
    const data = await api('/api/auth/x-api/poll');
    if (data?.done) {
      if (data.success) {
        setSettingsStatus(statusEl, 'success', 'X API OAuth connected.');
        await refreshXApiStatus();
      } else {
        setSettingsStatus(statusEl, 'error', data.error || 'X API OAuth failed.');
      }
    } else {
      _xApiPollTimer = setTimeout(_pollXApiOAuth, 2000);
    }
  } catch {
    _xApiPollTimer = setTimeout(_pollXApiOAuth, 3000);
  }
}

async function submitXApiOAuthCode() {
  const statusEl = document.getElementById('x-api-oauth-status');
  const input = document.getElementById('x-api-manual-code');
  const code = String(input?.value || '').trim();
  if (!code) {
    setSettingsStatus(statusEl, 'info', 'Paste the X OAuth code first.');
    return;
  }
  setSettingsStatus(statusEl, 'info', 'Completing X API OAuth...');
  try {
    const data = await api('/api/auth/x-api/manual', { method: 'POST', body: JSON.stringify({ code }) });
    if (data?.success) {
      if (input) input.value = '';
      setSettingsStatus(statusEl, 'success', 'X API OAuth connected.');
      await refreshXApiStatus();
    } else {
      setSettingsStatus(statusEl, 'error', data?.error || 'X API OAuth code exchange failed.');
    }
  } catch (e) {
    setSettingsStatus(statusEl, 'error', e.message);
  }
}

async function disconnectXApiOAuth() {
  if (!confirm('Disconnect X? Prometheus loses access until you connect it again.')) return;
  await postJson(api, '/api/auth/x-api/disconnect');
  await refreshXApiStatus();
  setSettingsStatus(document.getElementById('x-api-oauth-status'), 'info', 'X API OAuth disconnected.');
}
window.saveXApiCredentials = saveXApiCredentials;
window.startXApiOAuth = startXApiOAuth;
window.submitXApiOAuthCode = submitXApiOAuthCode;
window.disconnectXApiOAuth = disconnectXApiOAuth;
