// Pairing panel, remote access and LAN access.
import { escHtml, showToast } from '../../utils.js';
import {
  pairingAdminApi, refreshPairingQR, refreshPairingPending, refreshPairedDevices, _startPairingPolling, pairingChallenge,
  pairingBrowserAdminToken, setPairingBrowserAdminToken,
} from '../../settings/pairing-devices.js';
import { SETTINGS_PAGE_CONTROLLERS } from './save-bar.js';

// ─── Pairing panel ──────────────────────────────────────────────────────────
// Owns the desktop side of the mobile pairing handshake. Visible under
// Settings → Pairing. While the panel is open it polls /api/pairing/pending
// every 3s as a fallback for the pairing_pending WS event so an approval
// prompt always appears, even if the WS dropped.


export async function loadPairingPanel() {
  const browserAdminPanel = document.getElementById('pairing-browser-admin');
  const browserAdminInput = document.getElementById('pairing-browser-admin-token');
  const browserAdminApply = document.getElementById('pairing-browser-admin-apply');
  const browserAdminStatus = document.getElementById('pairing-browser-admin-status');
  const electronBridge = window.prometheusPairingAdmin;
  if (browserAdminPanel) browserAdminPanel.style.display = electronBridge ? 'none' : '';
  if (browserAdminInput) browserAdminInput.value = '';
  if (browserAdminStatus && pairingBrowserAdminToken()) browserAdminStatus.textContent = 'Credential active for this tab only.';
  if (browserAdminApply && !browserAdminApply.__wired) {
    browserAdminApply.__wired = true;
    browserAdminApply.addEventListener('click', async () => {
      const enteredToken = String(browserAdminInput?.value || '').trim();
      if (enteredToken) setPairingBrowserAdminToken(enteredToken);
      if (!pairingBrowserAdminToken()) {
        if (browserAdminStatus) browserAdminStatus.textContent = 'Enter the configured credential to continue.';
        return;
      }
      if (browserAdminInput) browserAdminInput.value = '';
      browserAdminApply.disabled = true;
      if (browserAdminStatus) browserAdminStatus.textContent = 'Applying for this tab…';
      try {
        await Promise.all([
          loadRemoteAccessSettings(),
          refreshPairingQR(),
          refreshPairingPending(),
          refreshPairedDevices(),
        ]);
        if (browserAdminStatus) browserAdminStatus.textContent = 'Credential active for this tab only.';
      } finally {
        browserAdminApply.disabled = false;
      }
    });
  }
  await loadRemoteAccessSettings();
  await refreshPairingQR();
  await refreshPairingPending();
  await refreshPairedDevices();
  _startPairingPolling();
  _startFunnelStatusPoll();

  _wireRemoteAccessHandlers();

  const regen = document.getElementById('pairing-regen-btn');
  if (regen && !regen.__wired) { regen.__wired = true; regen.addEventListener('click', refreshPairingQR); }

  const copyLink = document.getElementById('pairing-copy-link-btn');
  if (copyLink && !copyLink.__wired) {
    copyLink.__wired = true;
    copyLink.addEventListener('click', async () => {
      if (!pairingChallenge()?.pairUrl) return;
      try { await navigator.clipboard.writeText(pairingChallenge().pairUrl); showToast?.('Link copied', '', 'success'); }
      catch { showToast?.('Copy failed', '', 'error'); }
    });
  }

  const copyCode = document.getElementById('pairing-copy-code-btn');
  if (copyCode && !copyCode.__wired) {
    copyCode.__wired = true;
    copyCode.addEventListener('click', async () => {
      if (!pairingChallenge()?.pairCode) return;
      try { await navigator.clipboard.writeText(pairingChallenge().pairCode); showToast?.('Pair code copied', '', 'success'); }
      catch { showToast?.('Copy failed', '', 'error'); }
    });
  }
}

// ─── Remote access (Tailscale Funnel) ──────────────────────────────────────
// Optional layer on top of local pairing — encodes a public HTTPS URL in the
// QR so phones can pair off-LAN. Local Wi-Fi pairing still works the same.

let _remoteAccessLoaded = false;
let _funnelStatusPollTimer = null;

// Updates BOTH the top header pill (Funnel live/offline) and the right-panel
// mini-pill, and shows/hides the Enable/Disable buttons based on real funnel state.
function _applyFunnelLiveStatus(funnelActive) {
  // Both pills show the state the gateway reported (they used to start as
  // "Funnel offline" and only update after Detect, so a live Funnel read as off).
  for (const id of ['pairing-remote-status-pill', 'pairing-funnel-live-pill']) {
    const pill = document.getElementById(id);
    if (!pill) continue;
    pill.textContent = funnelActive ? 'On' : 'Off';
    pill.dataset.state = funnelActive ? 'on' : 'off';
  }
  // Show/hide action buttons
  const enableBtn  = document.getElementById('pairing-funnel-enable-btn');
  const disableBtn = document.getElementById('pairing-funnel-disable-btn');
  if (enableBtn)  enableBtn.style.display  = funnelActive ? 'none' : '';
  if (disableBtn) disableBtn.style.display = funnelActive ? '' : 'none';
}

// Poll actual funnel status from the server (fast endpoint, no full detect).
async function _refreshFunnelLiveStatus() {
  try {
    const r = await pairingAdminApi('/api/pairing/tailscale/funnel/status');
    if (r?.success != null) _applyFunnelLiveStatus(!!r.funnelActive);
  } catch {}
}

function _startFunnelStatusPoll() {
  _stopFunnelStatusPoll();
  _refreshFunnelLiveStatus();
  _funnelStatusPollTimer = setInterval(() => {
    if (window.settingsTab !== 'pairing') { _stopFunnelStatusPoll(); return; }
    _refreshFunnelLiveStatus();
  }, 30_000);
}
function _stopFunnelStatusPoll() {
  if (_funnelStatusPollTimer) { clearInterval(_funnelStatusPollTimer); _funnelStatusPollTimer = null; }
}

export async function loadRemoteAccessSettings() {
  try {
    const r = await pairingAdminApi('/api/pairing/remote-access');
    const ra = (r && r.remoteAccess) || { enabled: false, mode: 'tailscale-funnel', publicUrl: '', lanEnabled: true };
    const lanEnabledEl = document.getElementById('pairing-lan-enabled');
    const lanMsg = document.getElementById('pairing-lan-msg');
    if (lanEnabledEl) lanEnabledEl.checked = ra.lanEnabled !== false;
    if (lanMsg) lanMsg.textContent = ra.lanEnabled === false
      ? 'LAN pairing is off. Remote Tailscale URLs remain available when remote access is enabled.'
      : 'LAN pairing is enabled for this gateway.';
    _setPairingLanQrState(ra.lanEnabled !== false, ra.enabled === true, ra.lanRestartRequired === true);
    const enabledEl = document.getElementById('pairing-remote-enabled');
    const modeEl    = document.getElementById('pairing-remote-mode');
    const urlEl     = document.getElementById('pairing-remote-url');
    if (enabledEl) enabledEl.checked = !!ra.enabled;
    if (modeEl)    modeEl.value      = (ra.mode === 'custom') ? 'custom' : 'tailscale-funnel';
    if (urlEl)     urlEl.value       = String(ra.publicUrl || '');
    _remoteAccessLoaded = true;
  } catch (err) {
    const msg = document.getElementById('pairing-remote-msg');
    if (msg) msg.innerHTML = `<span style="color:#f87171">Failed to load remote access settings: ${escHtml(err.message || err)}</span>`;
  }
}

export async function _saveRemoteAccess({ throwOnError = false } = {}) {
  const enabledEl = document.getElementById('pairing-remote-enabled');
  const modeEl    = document.getElementById('pairing-remote-mode');
  const urlEl     = document.getElementById('pairing-remote-url');
  const msg       = document.getElementById('pairing-remote-msg');
  if (!enabledEl || !modeEl || !urlEl) return;
  const body = {
    enabled:   !!enabledEl.checked,
    mode:      modeEl.value,
    publicUrl: String(urlEl.value || '').trim(),
  };
  if (msg) msg.textContent = 'Saving…';
  try {
    const r = await pairingAdminApi('/api/pairing/remote-access', { method: 'PUT', body: JSON.stringify(body) });
    if (!r?.success) throw new Error(r?.error || 'Failed to save');
    if (msg) msg.innerHTML = `<span style="color:#15803d">Saved. Generate a new QR to use the ${r.remoteAccess?.enabled ? 'public' : 'local'} URL.</span>`;
    refreshPairingQR().catch(() => {});
    showToast?.('Remote access updated', '', 'success');
    return r;
  } catch (err) {
    if (msg) msg.innerHTML = `<span style="color:#f87171">${escHtml(err.message || 'Save failed')}</span>`;
    if (throwOnError) throw err;
    showToast?.('Save failed', String(err.message || err), 'error');
    return null;
  }
}

async function _enableFunnel() {
  const funnelMsg = document.getElementById('pairing-funnel-msg');
  const enableBtn = document.getElementById('pairing-funnel-enable-btn');
  if (enableBtn) { enableBtn.disabled = true; enableBtn.textContent = 'Enabling…'; }
  if (funnelMsg) funnelMsg.textContent = 'Running tailscale funnel command…';
  try {
    const r = await pairingAdminApi('/api/pairing/tailscale/funnel/enable', { method: 'POST', body: '{}' });
    if (!r?.success) throw new Error(r?.error || 'Failed to enable funnel');
    if (funnelMsg) funnelMsg.innerHTML = `<span style="color:#15803d">Funnel enabled on HTTPS ${r.httpsPort || 443} → local port ${r.port}. ✓</span>`;
    _applyFunnelLiveStatus(!!r.funnelActive);
    showToast?.('Tailscale funnel enabled', '', 'success');
  } catch (err) {
    if (funnelMsg) funnelMsg.innerHTML = `<span style="color:#f87171">${escHtml(err.message || 'Enable failed')}</span>`;
    showToast?.('Funnel enable failed', String(err.message || err), 'error');
  } finally {
    if (enableBtn) { enableBtn.disabled = false; enableBtn.textContent = 'Enable Funnel'; }
  }
}

async function _disableFunnel() {
  const funnelMsg = document.getElementById('pairing-funnel-msg');
  const disableBtn = document.getElementById('pairing-funnel-disable-btn');
  if (disableBtn) { disableBtn.disabled = true; disableBtn.textContent = 'Disabling…'; }
  if (funnelMsg) funnelMsg.textContent = 'Disabling this instance’s Tailscale Funnel listener…';
  try {
    const r = await pairingAdminApi('/api/pairing/tailscale/funnel/disable', { method: 'POST', body: '{}' });
    if (!r?.success) throw new Error(r?.error || 'Failed to disable funnel');
    if (funnelMsg) funnelMsg.innerHTML = `<span style="color:#f5c46b">Funnel listener on HTTPS ${r.httpsPort || 443} disabled.</span>`;
    _applyFunnelLiveStatus(false);
    showToast?.('Tailscale funnel disabled', '', 'success');
  } catch (err) {
    if (funnelMsg) funnelMsg.innerHTML = `<span style="color:#f87171">${escHtml(err.message || 'Disable failed')}</span>`;
  } finally {
    if (disableBtn) { disableBtn.disabled = false; disableBtn.textContent = 'Disable Funnel'; }
  }
}

async function _detectTailscale() {
  const out = document.getElementById('pairing-ts-status');
  const cmd = document.getElementById('pairing-ts-funnel-cmd');
  const urlEl = document.getElementById('pairing-remote-url');
  const modeEl = document.getElementById('pairing-remote-mode');
  if (out) out.textContent = 'Checking…';
  try {
    const r = await pairingAdminApi('/api/pairing/tailscale/status');
    if (!r?.installed) {
      if (out) out.innerHTML = `<span style="color:#f5c46b">${escHtml(r?.error || 'Tailscale CLI not found.')}</span><br><span style="font-size:11px">Install from <span style="font-family:ui-monospace">tailscale.com</span> and try again.</span>`;
      return;
    }
    const lines = [];
    lines.push(`<div><strong>Installed:</strong> <span style="color:#15803d">yes</span></div>`);
    lines.push(`<div><strong>Logged in:</strong> ${r.loggedIn ? '<span style="color:#15803d">yes</span>' : '<span style="color:#f5c46b">no — run <span style="font-family:ui-monospace">tailscale up</span></span>'}</div>`);
    if (r.hostname) lines.push(`<div><strong>Hostname:</strong> <span style="font-family:ui-monospace;word-break:break-all">${escHtml(r.hostname)}</span></div>`);
    if (r.suggestedUrl) lines.push(`<div><strong>Suggested URL:</strong> <span style="font-family:ui-monospace;word-break:break-all">${escHtml(r.suggestedUrl)}</span></div>`);
    lines.push(`<div><strong>Funnel:</strong> ${r.funnelActive ? `<span style="color:#15803d">active (HTTPS ${r.suggestedHttpsPort || 443} → local ${r.funnelPorts.join(', ')})</span>` : '<span style="color:#f5c46b">not active for this instance</span>'}</div>`);
    if (r.suggestedFunnelCommand) lines.push(`<div style="margin-top:4px;font-family:ui-monospace;word-break:break-all;font-size:11px">${escHtml(r.suggestedFunnelCommand)}</div>`);
    if (r.suggestedUrl) {
      lines.push(`<div style="margin-top:8px"><button class="btn btn-sm" id="pairing-ts-apply-btn" style="background:color-mix(in srgb, var(--brand) 14%, transparent);border:1px solid color-mix(in srgb, var(--brand) 30%, transparent);color:var(--brand)">Use this URL</button></div>`);
    }
    if (out) out.innerHTML = lines.join('');
    const port = (() => {
      try { return new URL(window.location.origin).port || '18789'; } catch { return '18789'; }
    })();
    if (cmd) cmd.textContent = r.suggestedFunnelCommand || `tailscale funnel --bg --https=443 ${port}`;
    _applyFunnelLiveStatus(!!r.funnelActive);
    const apply = document.getElementById('pairing-ts-apply-btn');
    if (apply && r.suggestedUrl) {
      apply.addEventListener('click', () => {
        const controller = SETTINGS_PAGE_CONTROLLERS.pairing;
        if (urlEl) { const before = urlEl.value; urlEl.value = r.suggestedUrl; controller?.note?.(urlEl, before); }
        if (modeEl) { const before = modeEl.value; modeEl.value = 'tailscale-funnel'; controller?.note?.(modeEl, before); }
        showToast?.('Address filled in', 'Save to use it.', 'success');
      });
    }
  } catch (err) {
    if (out) out.innerHTML = `<span style="color:#f87171">${escHtml(err.message || 'Detect failed')}</span>`;
  }
}

function _setPairingLanQrState(lanEnabled, remoteEnabled, restartRequired = false) {
  const disabled = document.getElementById('pairing-lan-disabled');
  const wrap = document.getElementById('pairing-qr-wrap');
  // A configured remote URL is deliberately allowed even with LAN disabled.
  // Newly enabled LAN remains unavailable until Electron restarts and rebinds.
  const blockLocalQr = (lanEnabled === false || restartRequired === true) && remoteEnabled !== true;
  if (disabled) disabled.style.display = blockLocalQr ? '' : 'none';
  if (wrap) wrap.style.display = blockLocalQr ? 'none' : 'flex';
}

async function _saveLanAccess() {
  const lanEnabledEl = document.getElementById('pairing-lan-enabled');
  const msg = document.getElementById('pairing-lan-msg');
  if (!lanEnabledEl) return;
  const lanEnabled = !!lanEnabledEl.checked;
  lanEnabledEl.disabled = true;
  if (msg) msg.textContent = 'Saving LAN access…';
  try {
    const r = await pairingAdminApi('/api/pairing/remote-access', {
      method: 'PUT', body: JSON.stringify({ lanEnabled }),
    });
    if (!r?.success) throw new Error(r?.error || 'Failed to save LAN access');
    const remote = r.remoteAccess || {};
    _setPairingLanQrState(remote.lanEnabled !== false, remote.enabled === true, remote.lanRestartRequired === true);
    if (msg) msg.textContent = remote.lanRestartRequired
      ? 'Saved. Restart Prometheus to apply the local network listener change.'
      : (lanEnabled ? 'LAN pairing is enabled.' : 'LAN pairing is off. Remote Tailscale URLs remain available.');
    refreshPairingQR().catch(() => {});
  } catch (err) {
    lanEnabledEl.checked = !lanEnabled;
    if (msg) msg.innerHTML = `<span style="color:var(--danger, #f87171)">${escHtml(err.message || 'Save failed')}</span>`;
  } finally {
    lanEnabledEl.disabled = false;
  }
}

function _wireRemoteAccessHandlers() {
  const save        = document.getElementById('pairing-remote-save-btn');
  const detect      = document.getElementById('pairing-remote-detect-btn');
  const enableBtn   = document.getElementById('pairing-funnel-enable-btn');
  const disableBtn  = document.getElementById('pairing-funnel-disable-btn');
  const lanEnabled  = document.getElementById('pairing-lan-enabled');
  if (lanEnabled && !lanEnabled.__wired) { lanEnabled.__wired = true; lanEnabled.addEventListener('change', _saveLanAccess); }
  if (save       && !save.__wired)       { save.__wired       = true; save.addEventListener('click', _saveRemoteAccess); }
  if (detect     && !detect.__wired)     { detect.__wired     = true; detect.addEventListener('click', _detectTailscale); }
  if (enableBtn  && !enableBtn.__wired)  { enableBtn.__wired  = true; enableBtn.addEventListener('click', _enableFunnel); }
  if (disableBtn && !disableBtn.__wired) { disableBtn.__wired = true; disableBtn.addEventListener('click', _disableFunnel); }
}


window.loadPairingPanel = loadPairingPanel;
