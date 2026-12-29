// Channels: status, fields, save and test.
import { api } from '../../api.js';
import { addProcessEntry } from './missions.js';
import { SETTINGS_DATA_CACHE_TTL_MS, _markSettingsCacheBusted, _withSettingsCache } from './settings-cache.js';
import { SETTINGS_PAGE_CONTROLLERS, settingsSaveBar, updateSettingsSaveBar } from './save-bar.js';

// --- Channels Settings Functions ---------------------------------------
let channelsStatusLoaded = false;
let channelsStatusCache = null;

function setChannelStatus(idPrefix, state, message) {
  const dot = document.getElementById(`${idPrefix}-status-dot`);
  const text = document.getElementById(`${idPrefix}-status-text`);
  if (!dot || !text) return;
  if (state === 'ok') {
    dot.style.background = 'var(--ok)';
    text.style.color = 'var(--text)';
  } else if (state === 'warn') {
    dot.style.background = '#f0ad4e';
    text.style.color = '#b87b00';
  } else {
    dot.style.background = '#ccc';
    text.style.color = 'var(--muted)';
  }
  text.textContent = message || 'Not configured';
}

function readChannelPayload(channel) {
  const completionNotifications = readCompletionNotificationPayload();
  if (channel === 'telegram') {
    const userIdStr = (document.getElementById('settings-tg-userid')?.value || '').trim();
    const allowedUserIds = userIdStr ? userIdStr.split(/[,\s]+/).map(Number).filter(n => !isNaN(n) && n > 0) : [];
    return {
      enabled: !!document.getElementById('settings-tg-enabled')?.checked,
      botToken: (document.getElementById('settings-tg-token')?.value || '').trim(),
      allowedUserIds,
      streamMode: 'full',
      completionNotifications,
    };
  }
  if (channel === 'discord') {
    return {
      enabled: !!document.getElementById('settings-dc-enabled')?.checked,
      botToken: (document.getElementById('settings-dc-token')?.value || '').trim(),
      applicationId: (document.getElementById('settings-dc-appid')?.value || '').trim(),
      guildId: (document.getElementById('settings-dc-guildid')?.value || '').trim(),
      channelId: (document.getElementById('settings-dc-channelid')?.value || '').trim(),
      webhookUrl: (document.getElementById('settings-dc-webhook')?.value || '').trim(),
      completionNotifications,
    };
  }
  return {
    enabled: !!document.getElementById('settings-wa-enabled')?.checked,
    accessToken: (document.getElementById('settings-wa-token')?.value || '').trim(),
    phoneNumberId: (document.getElementById('settings-wa-phoneid')?.value || '').trim(),
    businessAccountId: (document.getElementById('settings-wa-baid')?.value || '').trim(),
    verifyToken: (document.getElementById('settings-wa-verify')?.value || '').trim(),
    webhookSecret: (document.getElementById('settings-wa-secret')?.value || '').trim(),
    testRecipient: (document.getElementById('settings-wa-recipient')?.value || '').trim(),
    completionNotifications,
  };
}

function readCompletionNotificationPayload() {
  const maxChars = Number(document.getElementById('settings-ch-notify-maxchars')?.value || 420);
  return {
    enabled: !!document.getElementById('settings-ch-notify-enabled')?.checked,
    mobile: !!document.getElementById('settings-ch-notify-mobile')?.checked,
    desktop: !!document.getElementById('settings-ch-notify-desktop')?.checked,
    includeSummary: document.getElementById('settings-ch-notify-summary')?.checked !== false,
    includeLink: !!document.getElementById('settings-ch-notify-link')?.checked,
    summaryMaxChars: Number.isFinite(maxChars) ? Math.max(80, Math.min(1200, Math.floor(maxChars))) : 420,
  };
}

function applyCompletionNotificationFields(channelData) {
  const cfg = channelData?.completionNotifications || {};
  const setChecked = (id, value) => {
    const el = document.getElementById(id);
    if (el) el.checked = !!value;
  };
  setChecked('settings-ch-notify-enabled', cfg.enabled === true);
  setChecked('settings-ch-notify-mobile', cfg.mobile === true);
  setChecked('settings-ch-notify-desktop', cfg.desktop === true);
  setChecked('settings-ch-notify-summary', cfg.includeSummary !== false);
  setChecked('settings-ch-notify-link', cfg.includeLink === true);
  const maxEl = document.getElementById('settings-ch-notify-maxchars');
  if (maxEl) maxEl.value = String(Number.isFinite(Number(cfg.summaryMaxChars)) ? Number(cfg.summaryMaxChars) : 420);
}

function setButtonBusy(id, busy, busyLabel, normalLabel) {
  const btn = document.getElementById(id);
  if (!btn) return;
  btn.disabled = !!busy;
  btn.textContent = busy ? busyLabel : normalLabel;
}

function getSelectedChannelType() {
  return String(document.getElementById('settings-channel-select')?.value || 'telegram');
}

let channelShownType = '';
/** The app whose form is on screen right now (read from the page, not from the status load). */
function shownChannelFromPage() {
  for (const key of ['telegram', 'discord', 'whatsapp']) {
    const form = document.getElementById(`channel-form-${key}`);
    if (form && form.style.display !== 'none') return key;
  }
  return getSelectedChannelType();
}
/** Arms the app-switch guard as soon as Channels mounts, before any status request. */
export function armChannelSwitchGuard() {
  if (!channelShownType) channelShownType = shownChannelFromPage();
}
function onChannelTypeChange() {
  let ch = getSelectedChannelType();
  // Save posts only the app that is shown, so switching apps with unsaved
  // edits would leave them unsaved while the bar said "Saved". Ask for Save or
  // Discard first and keep the current app on screen. Works even if the status
  // load is still pending or failed.
  armChannelSwitchGuard();
  const pending = SETTINGS_PAGE_CONTROLLERS.channels?.changes?.() || [];
  if (ch !== channelShownType && pending.length) {
    const select = document.getElementById('settings-channel-select');
    if (select) select.value = channelShownType;
    ch = channelShownType;
    const name = { telegram: 'Telegram', discord: 'Discord', whatsapp: 'WhatsApp' }[ch] || ch;
    updateSettingsSaveBar();
    settingsSaveBar?.error(`Save or discard your ${name} changes before switching apps.`);
    return;
  }
  channelShownType = ch;
  const formMap = {
    telegram: 'channel-form-telegram',
    discord: 'channel-form-discord',
    whatsapp: 'channel-form-whatsapp',
  };
  const guideMap = {
    telegram: 'channel-guide-telegram',
    discord: 'channel-guide-discord',
    whatsapp: 'channel-guide-whatsapp',
  };
  const statusMap = {
    telegram: 'tg-status-bar',
    discord: 'dc-status-bar',
    whatsapp: 'wa-status-bar',
  };
  ['telegram', 'discord', 'whatsapp'].forEach((k) => {
    const form = document.getElementById(formMap[k]);
    const guide = document.getElementById(guideMap[k]);
    const status = document.getElementById(statusMap[k]);
    if (form) form.style.display = (k === ch) ? 'block' : 'none';
    if (guide) guide.style.display = (k === ch) ? 'block' : 'none';
    if (status) status.style.display = (k === ch) ? 'flex' : 'none';
  });
  applyCompletionNotificationFields(channelsStatusCache?.[ch] || null);
}

export async function saveSelectedChannelSettings(options = {}) {
  return saveChannelSettings(getSelectedChannelType(), options);
}

async function testSelectedChannel() {
  await testChannel(getSelectedChannelType());
}

async function sendSelectedChannelTest() {
  await sendChannelTest(getSelectedChannelType());
}

export async function loadChannelsStatus() {
  armChannelSwitchGuard();
  const cached = _withSettingsCache({
    key: 'settings-channels',
    ttlMs: SETTINGS_DATA_CACHE_TTL_MS.channelsStatus,
    fetcher: () => api('/api/channels/status'),
  });

  const apply = (data = {}) => {
    const tg = data.telegram || {};
    const dc = data.discord || {};
    const wa = data.whatsapp || {};
    channelsStatusCache = { telegram: tg, discord: dc, whatsapp: wa };

    if (tg.pollProblem) setChannelStatus('tg', 'warn', tg.pollProblem.summary);
    else if (tg.connected && tg.polling) setChannelStatus('tg', 'ok', `Connected as @${tg.username || 'bot'}`);
    else if (tg.hasToken) setChannelStatus('tg', 'warn', 'Token saved, not connected');
    else setChannelStatus('tg', 'off', 'Not configured');

    if (dc.hasToken || dc.hasWebhook) setChannelStatus('dc', 'warn', 'Credentials saved');
    else setChannelStatus('dc', 'off', 'Not configured');

    if (wa.hasAccessToken && wa.phoneNumberId) setChannelStatus('wa', 'warn', 'Credentials saved');
    else setChannelStatus('wa', 'off', 'Not configured');

    if (!channelsStatusLoaded) {
      channelsStatusLoaded = true;
      if (tg.hasToken) document.getElementById('settings-tg-token').placeholder = '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022 (saved)';
      if (dc.hasToken) document.getElementById('settings-dc-token').placeholder = '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022 (saved)';
      if (wa.hasAccessToken) document.getElementById('settings-wa-token').placeholder = '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022 (saved)';

      document.getElementById('settings-tg-enabled').checked = !!tg.enabled;
      document.getElementById('settings-tg-userid').value = (tg.allowedUserIds || []).join(', ');

      document.getElementById('settings-dc-enabled').checked = !!dc.enabled;
      document.getElementById('settings-dc-appid').value = dc.applicationId || '';
      document.getElementById('settings-dc-guildid').value = dc.guildId || '';
      document.getElementById('settings-dc-channelid').value = dc.channelId || '';

      document.getElementById('settings-wa-enabled').checked = !!wa.enabled;
      document.getElementById('settings-wa-phoneid').value = wa.phoneNumberId || '';
      document.getElementById('settings-wa-baid').value = wa.businessAccountId || '';
      document.getElementById('settings-wa-recipient').value = wa.testRecipient || '';
    }
    onChannelTypeChange();
  };

  if (cached.value) {
    apply(cached.value);
    if (!cached.refreshPromise) return;
    cached.refreshPromise.then((fresh) => {
      if (fresh) apply(fresh);
    }).catch((err) => {
      console.error('[Channels] Status refresh failed:', err);
    });
    return;
  }

  cached.refreshPromise.then((fresh) => {
    if (fresh) apply(fresh);
  }).catch((err) => {
    console.error('[Channels] Status load failed:', err);
  });
}

async function saveChannelSettings(channel, { throwOnError = false } = {}) {
  const payload = readChannelPayload(channel);
  try {
    const data = await api('/api/channels/config', {
      method: 'POST',
      headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ channels: { [channel]: payload } }),
    });
    if (!data?.success) throw new Error(data?.error || 'unknown error');
    addProcessEntry('final', `${channel} settings saved.`);
    channelsStatusLoaded = false;
    _markSettingsCacheBusted('settings-channels');
    await loadChannelsStatus();
    return data;
  } catch (err) {
    if (throwOnError) throw err;
    alert('Save failed: ' + err.message);
    return null;
  }
}

async function testChannel(channel) {
  const btnId = document.getElementById('channel-test-btn')
    ? 'channel-test-btn'
    : channel === 'telegram' ? 'tg-test-btn' : channel === 'discord' ? 'dc-test-btn' : 'wa-test-btn';
  setButtonBusy(btnId, true, 'Testing...', 'Test');
  try {
    const payload = readChannelPayload(channel);
    const data = await api(`/api/channels/test/${channel}`, {
      method: 'POST',
      headers:{'Content-Type':'application/json'},
      body: JSON.stringify(payload),
    });
    if (data?.success) {
      if (channel === 'telegram') setChannelStatus('tg', 'ok', `Valid bot @${data?.bot?.username || 'telegram'}`);
      if (channel === 'discord') setChannelStatus('dc', 'ok', `Valid bot @${data?.bot?.username || 'discord'}`);
      if (channel === 'whatsapp') setChannelStatus('wa', 'ok', `Valid phone ${data?.account?.display_phone_number || data?.account?.id || ''}`.trim());
      addProcessEntry('final', `${channel} connection test passed.`);
    } else {
      alert(`${channel} test failed: ${data?.error || 'unknown error'}`);
    }
  } catch (err) {
    alert(`${channel} test failed: ${err.message}`);
  }
  setButtonBusy(btnId, false, 'Testing...', 'Test');
}

async function sendChannelTest(channel) {
  const btnId = document.getElementById('channel-send-test-btn')
    ? 'channel-send-test-btn'
    : channel === 'telegram' ? 'tg-send-test-btn' : channel === 'discord' ? 'dc-send-test-btn' : 'wa-send-test-btn';
  setButtonBusy(btnId, true, 'Sending...', 'Send Test');
  try {
    const payload = readChannelPayload(channel);
    const data = await api(`/api/channels/send-test/${channel}`, {
      method: 'POST',
      headers:{'Content-Type':'application/json'},
      body: JSON.stringify(payload),
    });
    if (data?.success) {
      addProcessEntry('final', `Test message sent via ${channel}.`);
    } else {
      alert(`${channel} send-test failed: ${data?.error || 'unknown error'}`);
    }
  } catch (err) {
    alert(`${channel} send-test failed: ${err.message}`);
  }
  setButtonBusy(btnId, false, 'Sending...', 'Send Test');
}
window.getSelectedChannelType = getSelectedChannelType;
window.loadChannelsStatus = loadChannelsStatus;
window.onChannelTypeChange = onChannelTypeChange;
window.readChannelPayload = readChannelPayload;
window.saveChannelSettings = saveChannelSettings;
window.saveSelectedChannelSettings = saveSelectedChannelSettings;
window.sendChannelTest = sendChannelTest;
window.sendSelectedChannelTest = sendSelectedChannelTest;
window.setButtonBusy = setButtonBusy;
window.setChannelStatus = setChannelStatus;
window.testChannel = testChannel;
window.testSelectedChannel = testSelectedChannel;

// Imports are read-only bindings, so other modules change this state through its owner.
export function setChannelsStatusLoaded(value) { return (channelsStatusLoaded = value); }
