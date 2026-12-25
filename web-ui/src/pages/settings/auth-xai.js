// xAI Grok sign-in.
import { api } from '../../api.js';
import { setSettingsStatus } from './settings-icons.js';
import { refreshCredentialedRoutingProviderChoices } from './provider-models.js';
import { getSelectedProviderAccountId } from './provider-catalog.js';

// --- xAI Grok OAuth UI ---------------------------------------------

export async function refreshXaiStatus() {
  try {
    const accountId = getSelectedProviderAccountId('xai');
    const data = await api(`/api/auth/xai/status?accountId=${encodeURIComponent(accountId)}`);
    const disc = document.getElementById('xai-oauth-disconnected-state');
    const conn = document.getElementById('xai-oauth-connected-state');
    const acct = document.getElementById('xai-oauth-account-id');
    const oauthConnected = data?.oauthConnected ?? data?.auth === 'oauth';
    if (oauthConnected) {
      if (disc) disc.style.display = 'none';
      if (conn) conn.style.display = 'block';
      if (acct) {
        const renews = data.expires_at ? ` Access token renews around ${new Date(data.expires_at).toLocaleString()}.` : '';
        const rtExp = data.refresh_token_expires_at
          ? ` Session valid until ${new Date(data.refresh_token_expires_at).toLocaleString()} (auto-refreshed every 30 min).`
          : data.refresh_available ? ' Refresh token stored; session kept alive automatically.' : '';
        acct.textContent = `xAI OAuth connected for Grok models/media tools.${rtExp}${renews}`;
      }
    } else {
      if (disc) disc.style.display = 'block';
      if (conn) conn.style.display = 'none';
    }
  } catch {}
}

let _xaiPollTimer = null;

async function startXaiOAuth() {
  const statusEl = document.getElementById('xai-oauth-status');
  setSettingsStatus(statusEl, 'info', 'Starting xAI login...');
  if (_xaiPollTimer) { clearTimeout(_xaiPollTimer); _xaiPollTimer = null; }
  try {
    const data = await api('/api/auth/xai/start', { method: 'POST', body: JSON.stringify({ accountId: getSelectedProviderAccountId('xai') }) });
    if (data?.error) {
      setSettingsStatus(statusEl, 'error', data.error);
      return;
    }
    if (data?.authUrl) {
      if (typeof window.openPrometheusExternalLink === 'function') window.openPrometheusExternalLink(data.authUrl, { target: '_blank' });
      else window.open(data.authUrl, '_blank');
      setSettingsStatus(statusEl, 'info', 'Waiting for xAI browser authorization. If xAI shows a code, paste it below.');
      _xaiPollTimer = setTimeout(_pollXaiOAuth, 2000);
    } else {
      setSettingsStatus(statusEl, 'error', 'No xAI auth URL returned');
    }
  } catch (e) {
    setSettingsStatus(statusEl, 'error', e.message);
  }
}

async function _pollXaiOAuth() {
  _xaiPollTimer = null;
  const statusEl = document.getElementById('xai-oauth-status');
  try {
    const data = await api('/api/auth/xai/poll');
    if (data?.done) {
      if (data.success) {
        setSettingsStatus(statusEl, 'success', 'Connected. Auth Mode was switched to oauth.');
        await refreshXaiStatus();
        await refreshCredentialedRoutingProviderChoices();
      } else {
        setSettingsStatus(statusEl, 'error', data.error || 'xAI OAuth failed');
      }
    } else {
      _xaiPollTimer = setTimeout(_pollXaiOAuth, 2000);
    }
  } catch {
    _xaiPollTimer = setTimeout(_pollXaiOAuth, 3000);
  }
}

async function submitXaiOAuthCode() {
  const statusEl = document.getElementById('xai-oauth-status');
  const input = document.getElementById('xai-oauth-manual-code');
  const code = String(input?.value || '').trim();
  if (!code) {
    setSettingsStatus(statusEl, 'info', 'Paste the code from the xAI browser page first.');
    return;
  }
  setSettingsStatus(statusEl, 'info', 'Completing xAI OAuth...');
  try {
    const data = await api('/api/auth/xai/manual', { method: 'POST', body: JSON.stringify({ code, accountId: getSelectedProviderAccountId('xai') }) });
    if (data?.success) {
      if (input) input.value = '';
      setSettingsStatus(statusEl, 'success', 'Connected. Auth Mode was switched to oauth.');
      await refreshXaiStatus();
      await refreshCredentialedRoutingProviderChoices();
    } else {
      setSettingsStatus(statusEl, 'error', data?.error || 'xAI OAuth code exchange failed.');
    }
  } catch (e) {
    setSettingsStatus(statusEl, 'error', e.message);
  }
}

async function disconnectXaiOAuth() {
  await api('/api/auth/xai/disconnect', { method: 'POST', body: JSON.stringify({ accountId: getSelectedProviderAccountId('xai') }) });
  await refreshXaiStatus();
  await refreshCredentialedRoutingProviderChoices();
  setSettingsStatus(document.getElementById('xai-oauth-status'), 'info', 'xAI OAuth disconnected. You can reconnect whenever you need OAuth.');
}
window.refreshXaiStatus = refreshXaiStatus;
window.startXaiOAuth = startXaiOAuth;
window.submitXaiOAuthCode = submitXaiOAuthCode;
window.disconnectXaiOAuth = disconnectXaiOAuth;
