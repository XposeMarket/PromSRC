// Anthropic sign-in, usage tracking and thinking controls.
import { api } from '../../api.js';
import { reasoningCapability } from '../../reasoning-capabilities.js';
import { addProcessEntry } from './missions.js';
import { setSettingsStatus } from './settings-icons.js';
import { _settingsDataCache } from './settings-cache.js';
import { loadModelSettings, refreshCredentialedRoutingProviderChoices } from './provider-models.js';
import { getSelectedProviderAccountId } from './provider-catalog.js';
import { renderModelsUsage } from './provider-usage.js';

// --- Anthropic Auth UI ------------------------------------------------

export async function refreshAnthropicStatus() {
  try {
    const accountId = getSelectedProviderAccountId('anthropic');
    const data = await api(`/api/auth/anthropic/status?accountId=${encodeURIComponent(accountId)}`);
    const disc = document.getElementById('anthropic-disconnected-state');
    const conn = document.getElementById('anthropic-connected-state');
    const authType = document.getElementById('anthropic-auth-type');
    if (data?.connected) {
      if (disc) disc.style.display = 'none';
      if (conn) conn.style.display = 'block';
      if (authType) {
        const typeLabel = data.auth_type === 'setup_token' ? 'Setup Token (subscription)' : 'API Key';
        const when = data.stored_at ? new Date(data.stored_at).toLocaleDateString() : '';
        authType.textContent = `${typeLabel}${when ? ' — connected ' + when : ''}`;
      }
    } else {
      if (disc) disc.style.display = 'block';
      if (conn) conn.style.display = 'none';
    }
    if (data?.connected) refreshAnthropicUsageTracking().catch(() => {});
  } catch {}
}

// ─── Anthropic usage tracking (separate read-only OAuth token) ───────────────
async function refreshAnthropicUsageTracking() {
  try {
    const data = await api('/api/settings/anthropic/usage-tracking');
    const chk = document.getElementById('settings-anthropic-usage-tracking');
    const statusEl = document.getElementById('anthropic-usage-oauth-status');
    if (chk) chk.checked = !!data?.connected;
    if (statusEl) statusEl.textContent = data?.reauthRequired
      ? 'Usage connection expired. Turn this on to reconnect. Claude chat is unaffected.'
      : data?.connected ? 'Live usage tracking is on.'
      : data?.configured ? 'Usage is temporarily unavailable. Try again shortly.' : '';
  } catch {}
}

async function onAnthropicUsageTrackingToggle(checked) {
  const flow = document.getElementById('anthropic-usage-oauth-flow');
  const statusEl = document.getElementById('anthropic-usage-oauth-status');
  if (!checked) {
    // Turning off → disconnect immediately.
    if (flow) flow.style.display = 'none';
    try {
      await api('/api/settings/anthropic/usage-tracking', { method: 'DELETE' });
      if (statusEl) statusEl.textContent = '';
    } catch (e) { if (statusEl) statusEl.textContent = e.message; }
    return;
  }
  // Turning on → start the OAuth flow and open the browser.
  if (statusEl) statusEl.textContent = 'Opening browser…';
  try {
    const data = await api('/api/settings/anthropic/usage-tracking/start', { method: 'POST', body: '{}' });
    if (data?.authorizeUrl) {
      if (typeof window.openPrometheusExternalLink === 'function') window.openPrometheusExternalLink(data.authorizeUrl, { target: '_blank', features: 'noopener' });
      else window.open(data.authorizeUrl, '_blank', 'noopener');
      if (flow) flow.style.display = 'block';
      if (statusEl) statusEl.textContent = 'Approve in the browser, then paste the code below.';
    } else {
      if (statusEl) statusEl.textContent = data?.error || 'Failed to start login';
    }
  } catch (e) { if (statusEl) statusEl.textContent = e.message; }
}

async function completeAnthropicUsageTracking() {
  const codeEl = document.getElementById('settings-anthropic-usage-code');
  const flow = document.getElementById('anthropic-usage-oauth-flow');
  const statusEl = document.getElementById('anthropic-usage-oauth-status');
  const code = (codeEl?.value || '').trim();
  if (!code) { if (statusEl) statusEl.textContent = 'Paste the code first.'; return; }
  if (statusEl) statusEl.textContent = 'Connecting…';
  try {
    const data = await api('/api/settings/anthropic/usage-tracking/complete', {
      method: 'POST', body: JSON.stringify({ code }),
    });
    if (data?.success) {
      if (codeEl) codeEl.value = '';
      if (flow) flow.style.display = 'none';
      if (statusEl) statusEl.textContent = 'Live usage tracking is on.';
      if (typeof renderModelsUsage === 'function') renderModelsUsage();
    } else {
      if (statusEl) statusEl.textContent = data?.error || 'Failed to connect';
    }
  } catch (e) { if (statusEl) statusEl.textContent = e.message; }
}

function cancelAnthropicUsageTracking() {
  const flow = document.getElementById('anthropic-usage-oauth-flow');
  const chk = document.getElementById('settings-anthropic-usage-tracking');
  const statusEl = document.getElementById('anthropic-usage-oauth-status');
  if (flow) flow.style.display = 'none';
  if (chk) chk.checked = false;
  if (statusEl) statusEl.textContent = '';
}

async function connectAnthropic() {
  const statusEl = document.getElementById('anthropic-oauth-status');
  const tokenInput = document.getElementById('settings-anthropic-token');
  const token = (tokenInput?.value || '').trim();
  if (!token) {
    setSettingsStatus(statusEl, 'info', 'Paste your setup-token first. Run `claude setup-token` in your terminal.');
    return;
  }
  setSettingsStatus(statusEl, 'info', 'Connecting…');
  try {
    const data = await api('/api/auth/anthropic/setup-token', {
      method: 'POST',
      body: JSON.stringify({ token, accountId: getSelectedProviderAccountId('anthropic') }),
    });
    if (data?.success) {
      setSettingsStatus(statusEl, 'info', '');
      if (tokenInput) tokenInput.value = '';
      await refreshAnthropicStatus();
      await refreshCredentialedRoutingProviderChoices();
      addProcessEntry('final', 'Anthropic connected.');
    } else {
      setSettingsStatus(statusEl, 'error', data?.error || 'Invalid token');
    }
  } catch (e) {
    setSettingsStatus(statusEl, 'error', e.message);
  }
}

let _anthropicOneClickSignal = null;

async function connectAnthropicOneClick() {
  const statusEl = document.getElementById('anthropic-oauth-status');
  const btn = document.getElementById('anthropic-oneclick-btn');
  const codeRow = document.getElementById('anthropic-oneclick-code-row');
  const { cancelClaudeConnect, connectClaudeOneClick } = await import('../../onboarding/claude-connect.js');
  const current = _anthropicOneClickSignal;
  if (current) {
    current.cancelled = true;
    // Before the button offers a new sign-in, or that one would join this and end with it.
    await cancelClaudeConnect();
    if (_anthropicOneClickSignal !== current) return; // a second click already finished this
    _anthropicOneClickSignal = null;
    if (btn) btn.textContent = 'Connect Claude account';
    if (codeRow) codeRow.style.display = 'none';
    setSettingsStatus(statusEl, 'info', 'Cancelled.');
    return;
  }
  const signal = { cancelled: false };
  _anthropicOneClickSignal = signal;
  if (btn) btn.textContent = 'Cancel';
  setSettingsStatus(statusEl, 'info', 'Starting Claude sign-in…');
  const labels = {
    cli_missing: 'Installing Claude Code (one time)…',
    installing: 'Installing Claude Code (one time)…',
    starting: 'Starting Claude sign-in…',
    awaiting_browser: 'Approve in your browser. Prom connects automatically.',
    awaiting_code: 'Paste the code shown on the Claude page.',
    connected: 'Claude approved.',
  };
  const result = await connectClaudeOneClick({
    signal,
    installIfMissing: true,
    accountId: getSelectedProviderAccountId('anthropic'),
    onState(state) {
      if (signal.cancelled) return;
      if (labels[state]) setSettingsStatus(statusEl, 'info', labels[state]);
      if (codeRow) codeRow.style.display = state === 'awaiting_code' ? 'flex' : 'none';
    },
  }).catch((e) => ({ ok: false, error: e.message }));
  if (signal.cancelled) return; // Cancel reset the controls, and a new sign-in may be using them.
  _anthropicOneClickSignal = null;
  if (btn) btn.textContent = 'Connect Claude account';
  if (codeRow) codeRow.style.display = 'none';
  if (result.ok) {
    setSettingsStatus(statusEl, 'info', '');
    await refreshAnthropicStatus();
    await refreshCredentialedRoutingProviderChoices();
    addProcessEntry('final', 'Anthropic connected.');
  } else {
    setSettingsStatus(statusEl, 'error', result.error || 'Could not connect Claude.');
  }
}

async function submitAnthropicOneClickCode() {
  const input = document.getElementById('anthropic-oneclick-code');
  const code = String(input?.value || '').trim();
  if (!code) return;
  const { submitClaudeCode } = await import('../../onboarding/claude-connect.js');
  const r = await submitClaudeCode(code).catch((e) => ({ error: e.message }));
  if (r?.error) setSettingsStatus(document.getElementById('anthropic-oauth-status'), 'error', r.error);
  else if (input) input.value = '';
}

async function addAnthropicFallbackKey() {
  const input = document.getElementById('settings-anthropic-fallback-key');
  const statusEl = document.getElementById('anthropic-fallback-key-status');
  const token = (input?.value || '').trim();
  if (!token) {
    setSettingsStatus(statusEl, 'info', 'Paste your Anthropic API key first.');
    return;
  }
  setSettingsStatus(statusEl, 'info', 'Saving…');
  try {
    const data = await api('/api/auth/anthropic/setup-token', {
      method: 'POST',
      body: JSON.stringify({ token, addAccount: true }),
    });
    if (!data?.success) {
      setSettingsStatus(statusEl, 'error', data?.error || 'Could not save the key.');
      return;
    }
    if (input) input.value = '';
    setSettingsStatus(statusEl, 'success', `Saved as "${data.label || 'Claude API key'}". It is used when your subscription hits its limit.`);
    addProcessEntry('final', 'Anthropic API key added as a fallback account.');
    _settingsDataCache.delete('settings-models');
    await loadModelSettings();
    await refreshCredentialedRoutingProviderChoices();
  } catch (e) {
    setSettingsStatus(statusEl, 'error', e.message);
  }
}

// A stored key shows as the mask "••••••••". Select it on focus so a paste replaces
// the mask instead of being appended to it.
export function wireMaskedSecretFieldSelection(root = document) {
  if (!root || root.__promMaskedSecretSelect) return;
  root.__promMaskedSecretSelect = true;
  root.addEventListener('focusin', (event) => {
    const el = event.target;
    if (!el || el.tagName !== 'INPUT' || el.type !== 'password') return;
    if (!/^[•●]+$/.test(String(el.value || ''))) return;
    setTimeout(() => { try { el.setSelectionRange(0, el.value.length); } catch { try { el.select(); } catch {} } }, 0);
    // Safari: the mouseup of the focusing click would collapse the selection again.
    const keepSelection = (e) => e.preventDefault();
    el.addEventListener('mouseup', keepSelection, { once: true });
    el.addEventListener('blur', () => el.removeEventListener('mouseup', keepSelection), { once: true });
  });
}

async function testAnthropicConnection() {
  const statusEl = document.getElementById('anthropic-oauth-status');
  setSettingsStatus(statusEl, 'info', 'Testing…');
  try {
    const model = document.getElementById('settings-anthropic-model')?.value || 'claude-haiku-4-5-20251001';
    const data = await api('/api/auth/anthropic/test', {
      method: 'POST',
      body: JSON.stringify({ accountId: getSelectedProviderAccountId('anthropic'), model }),
    });
    if (data?.success) {
      if (statusEl) statusEl.style.color = '#166534';
      setSettingsStatus(statusEl, 'success', `${model} responded successfully`);
      setTimeout(() => {
        if (statusEl) {
          setSettingsStatus(statusEl, 'info', '');
          statusEl.style.color = '';
        }
      }, 4000);
    } else {
      if (statusEl) statusEl.style.color = '#991b1b';
      const requestId = data?.requestId ? ` (request ${data.requestId})` : '';
      setSettingsStatus(statusEl, 'error', `${model}: ${data?.error || 'Connection failed'}${requestId}`);
    }
  } catch (e) {
    if (statusEl) statusEl.style.color = '#991b1b';
    setSettingsStatus(statusEl, 'error', e.message);
  }
}

async function disconnectAnthropic() {
  await api('/api/auth/anthropic/disconnect', { method: 'POST', body: JSON.stringify({ accountId: getSelectedProviderAccountId('anthropic') }) });
  await refreshAnthropicStatus();
  await refreshCredentialedRoutingProviderChoices();
  addProcessEntry('info', 'Anthropic disconnected.');
}

function isAnthropicAdaptiveThinkingModel(model) {
  return reasoningCapability('anthropic', model).thinkingMode === 'adaptive';
}

function supportsAnthropicEffort(model) {
  return reasoningCapability('anthropic', model).efforts.length > 0;
}

export function syncAnthropicReasoningControls() {
  const model = document.getElementById('settings-anthropic-model')?.value || '';
  const effort = document.getElementById('settings-anthropic-effort');
  if (effort) {
    effort.disabled = !!model && !supportsAnthropicEffort(model);
    const xhighOption = Array.from(effort.options || []).find((opt) => opt.value === 'xhigh');
    if (xhighOption) {
      const supportsXHigh = reasoningCapability('anthropic', model).efforts.includes('xhigh');
      xhighOption.disabled = !!model && !supportsXHigh;
      if (xhighOption.disabled && effort.value === 'xhigh') effort.value = 'high';
    }
  }
  const row = document.getElementById('anthropic-thinking-budget-row');
  const thinkingEnabled = !!document.getElementById('settings-anthropic-extended-thinking')?.checked;
  if (row) {
    row.style.display = thinkingEnabled && !isAnthropicAdaptiveThinkingModel(model) ? 'block' : 'none';
  }
}

function onAnthropicThinkingToggle(_checked) {
  syncAnthropicReasoningControls();
}

function onAnthropicModelChange() {
  syncAnthropicReasoningControls();
}
window.connectAnthropic = connectAnthropic;
window.addAnthropicFallbackKey = addAnthropicFallbackKey;
window.connectAnthropicOneClick = connectAnthropicOneClick;
window.submitAnthropicOneClickCode = submitAnthropicOneClickCode;
window.disconnectAnthropic = disconnectAnthropic;
window.onAnthropicUsageTrackingToggle = onAnthropicUsageTrackingToggle;
window.completeAnthropicUsageTracking = completeAnthropicUsageTracking;
window.cancelAnthropicUsageTracking = cancelAnthropicUsageTracking;
window.onAnthropicThinkingToggle = onAnthropicThinkingToggle;
window.onAnthropicModelChange = onAnthropicModelChange;
window.syncAnthropicReasoningControls = syncAnthropicReasoningControls;
window.refreshAnthropicStatus = refreshAnthropicStatus;
window.testAnthropicConnection = testAnthropicConnection;
