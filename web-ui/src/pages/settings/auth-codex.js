// Codex sign-in.
import { api } from '../../api.js';
import { setSettingsStatus } from './settings-icons.js';
import { refreshCredentialedRoutingProviderChoices } from './provider-models.js';
import { getSelectedProviderAccountId } from './provider-catalog.js';

// --- Codex OAuth UI ------------------------------------------------

let codexStatusRevision = 0;
export async function refreshCodexStatus() {
  const revision = ++codexStatusRevision;
  try {
    const accountId = getSelectedProviderAccountId('openai_codex');
    const data = await api(`/api/auth/openai/status?accountId=${encodeURIComponent(accountId)}`);
    if (revision !== codexStatusRevision || getSelectedProviderAccountId('openai_codex') !== accountId) return;
    const account = window._llmSettingsCache?.providers?.openai_codex?.accounts?.[accountId];
    if (account) account.status = data?.connected ? 'connected' : 'disconnected';
    const disc = document.getElementById('codex-disconnected-state');
    const conn = document.getElementById('codex-connected-state');
    const acct = document.getElementById('codex-account-id');
    if (data?.connected) {
      if (disc) disc.style.display = 'none';
      if (conn) conn.style.display = 'block';
      if (acct) acct.textContent = data.account_id ? `Account: ${data.account_id}` : 'Account connected';
    } else {
      if (disc) disc.style.display = 'block';
      if (conn) conn.style.display = 'none';
    }
  } catch {}
}

let _codexPollTimer = null;

async function startCodexOAuth() {
  const statusEl = document.getElementById('codex-oauth-status');
  setSettingsStatus(statusEl, 'info', 'Starting…');
  if (_codexPollTimer) { clearTimeout(_codexPollTimer); _codexPollTimer = null; }
  try {
        const data = await api('/api/auth/openai/start', { method: 'POST', body: JSON.stringify({ accountId: getSelectedProviderAccountId('openai_codex') }) });
    if (data?.error) {
      setSettingsStatus(statusEl, 'error', data.error);
      return;
    }
    if (data?.authUrl) {
      // OAuth must stay in the system browser; this is an intentional external flow.
      if (typeof window.openPrometheusExternalLink === 'function') window.openPrometheusExternalLink(data.authUrl, { target: '_blank' });
      else window.open(data.authUrl, '_blank');
      setSettingsStatus(statusEl, 'info', 'Waiting for browser authorization…');
      _codexPollTimer = setTimeout(_pollCodexOAuth, 2000);
    } else {
      setSettingsStatus(statusEl, 'error', 'No auth URL returned');
    }
  } catch (e) {
    setSettingsStatus(statusEl, 'error', e.message);
  }
}

async function _pollCodexOAuth() {
  _codexPollTimer = null;
  const statusEl = document.getElementById('codex-oauth-status');
  try {
    const data = await api('/api/auth/openai/poll');
    if (data?.done) {
      if (data.success) {
        setSettingsStatus(statusEl, 'info', '');
        await refreshCodexStatus();
        await refreshCredentialedRoutingProviderChoices();
      } else {
        setSettingsStatus(statusEl, 'error', data.error || 'OAuth failed');
      }
    } else {
      // Still waiting — poll again
      _codexPollTimer = setTimeout(_pollCodexOAuth, 2000);
    }
  } catch (e) {
    // Network error — retry
    _codexPollTimer = setTimeout(_pollCodexOAuth, 3000);
  }
}

async function submitManualCodexUrl() {
  const url = document.getElementById('codex-manual-url')?.value?.trim();
  if (!url) return;
  const statusEl = document.getElementById('codex-oauth-status');
  setSettingsStatus(statusEl, 'info', 'Exchanging token…');
  try {
    const data = await api('/api/auth/openai/manual', { method: 'POST', body: JSON.stringify({ url, accountId: getSelectedProviderAccountId('openai_codex') }) });
    if (data?.success) {
      setSettingsStatus(statusEl, 'info', '');
      await refreshCodexStatus();
      await refreshCredentialedRoutingProviderChoices();
    } else {
      setSettingsStatus(statusEl, 'error', data?.error || 'Failed');
    }
  } catch (e) {
    setSettingsStatus(statusEl, 'error', e.message);
  }
}

async function disconnectCodex() {
  const button = document.getElementById('codex-disconnect');
  if (button?.disabled) return;
  const accountId = getSelectedProviderAccountId('openai_codex');
  const status = document.getElementById('codex-disconnect-status');
  if (button) button.disabled = true;
  setSettingsStatus(status, 'info', 'Disconnecting…');
  try {
    const result = await api('/api/auth/openai/disconnect', { method: 'POST', body: JSON.stringify({ accountId }) });
    if (!result?.success) throw new Error('Disconnect was not confirmed.');
    const account = window._llmSettingsCache?.providers?.openai_codex?.accounts?.[accountId];
    if (account) account.status = 'disconnected';
    if (getSelectedProviderAccountId('openai_codex') === accountId) {
      ++codexStatusRevision; // Ignore older status reads still in flight.
      document.getElementById('codex-connected-state').style.display = 'none';
      document.getElementById('codex-disconnected-state').style.display = 'block';
      setSettingsStatus(document.getElementById('codex-oauth-status'), 'success', 'Disconnected. You can sign in again.');
    }
    setSettingsStatus(status, 'info', '');
  } catch {
    setSettingsStatus(status, 'error', getSelectedProviderAccountId('openai_codex') === accountId
      ? 'Could not confirm disconnect. Check your connection and try again.' : '');
    return;
  } finally {
    if (button) button.disabled = false;
  }
  await refreshCredentialedRoutingProviderChoices();
}
window.disconnectCodex = disconnectCodex;
window.refreshCodexStatus = refreshCodexStatus;
window.startCodexOAuth = startCodexOAuth;
window.submitManualCodexUrl = submitManualCodexUrl;
