// Cached settings requests and refresh when the window is shown again.
import { loadAgentsTab } from './agents.js';
import { loadModelSettings } from './provider-models.js';
import { loadCredFields } from './credentials.js';
import { loadChannelsStatus } from './channels.js';
import { loadWebhookSettings } from './webhooks.js';
import { loadMCPServers } from './mcp-servers.js';

export const SETTINGS_DATA_CACHE_TTL_MS = {
  searchSummary: 30_000,
  modelSettings: 60_000,
  credentialsFields: 90_000,
  credentialsVaultStatus: 45_000,
  credentialsVaultLog: 45_000,
  channelsStatus: 45_000,
  integrationsWebhook: 45_000,
  integrationsMcp: 60_000,
  agents: 45_000,
};

export const _settingsDataCache = new Map();
const _settingsDataRequests = new Map();
let _settingsVisibilityRefreshTimer = null;
let _settingsVisibilityRefreshWired = false;

function _isSettingsCacheFresh(entry, now = Date.now()) {
  return !!entry && entry.expiresAt > now;
}

export function _withSettingsCache({ key, ttlMs, fetcher }) {
  const now = Date.now();
  const entry = _settingsDataCache.get(key);

  if (_isSettingsCacheFresh(entry, now)) {
    return { value: entry.value, refreshPromise: null };
  }

  const refreshPromise = _settingsDataRequests.get(key);
  if (refreshPromise) {
    return { value: entry?.value || null, refreshPromise };
  }

  const promise = Promise.resolve().then(() => fetcher()).then((value) => {
    if (value === undefined) return value;
    _settingsDataCache.set(key, {
      value,
      expiresAt: Date.now() + ttlMs,
    });
    return value;
  }).finally(() => {
    _settingsDataRequests.delete(key);
  });
  _settingsDataRequests.set(key, promise);
  return { value: entry?.value || null, refreshPromise: promise };
}

function _touchSettingsCache(key) {
  if (!_settingsDataCache.has(key)) return;
  const value = _settingsDataCache.get(key).value;
  _settingsDataCache.set(key, {
    value,
    expiresAt: Date.now() + SETTINGS_DATA_CACHE_TTL_MS.searchSummary,
  });
}

function _touchSettingsCacheWithTtl(key, ttlMs) {
  if (!_settingsDataCache.has(key)) return;
  const value = _settingsDataCache.get(key).value;
  _settingsDataCache.set(key, {
    value,
    expiresAt: Date.now() + (ttlMs || SETTINGS_DATA_CACHE_TTL_MS.searchSummary),
  });
}

export function _markSettingsCacheBusted(key) {
  _settingsDataCache.delete(key);
  _settingsDataRequests.delete(key);
}

function _touchSettingsCacheOnInteraction(key, ttlMs = SETTINGS_DATA_CACHE_TTL_MS.searchSummary) {
  _touchSettingsCacheWithTtl(key, ttlMs);
}

function _isCacheEntryStale(entry) {
  return !entry || !entry.expiresAt || entry.expiresAt <= Date.now();
}

function _withSWRCacheEntry({ key, ttlMs, fetcher }) {
  const cached = _withSettingsCache({ key, ttlMs, fetcher });
  const refreshExpired = _isCacheEntryStale(_settingsDataCache.get(key));
  return { ...cached, refreshExpired };
}

export function _scheduleSettingsVisibilityRefresh() {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  if (_settingsVisibilityRefreshWired) return;
  _settingsVisibilityRefreshWired = true;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    if (_settingsVisibilityRefreshTimer) clearTimeout(_settingsVisibilityRefreshTimer);
    _settingsVisibilityRefreshTimer = setTimeout(() => {
      _settingsVisibilityRefreshTimer = null;
      const activeTab = String(window.settingsTab || '').trim();
      const maybeRefresh = [];
      if (activeTab === 'models') {
        const cache = _settingsDataCache.get('settings-models');
        if (_isCacheEntryStale(cache)) maybeRefresh.push(loadModelSettings());
      }
      if (activeTab === 'agents') {
        const cache = _settingsDataCache.get('settings-agents');
        if (_isCacheEntryStale(cache)) maybeRefresh.push(loadAgentsTab());
      }
      if (activeTab === 'search') {
        const cache = _settingsDataCache.get('settings-credentials-fields');
        if (_isCacheEntryStale(cache)) maybeRefresh.push(loadCredFields());
      }
      if (activeTab === 'channels') {
        const cache = _settingsDataCache.get('settings-channels');
        if (_isCacheEntryStale(cache)) maybeRefresh.push(loadChannelsStatus());
      }
      if (activeTab === 'integrations') {
        const webhookCache = _settingsDataCache.get('settings-webhooks');
        const mcpCache = _settingsDataCache.get('settings-mcp');
        if (_isCacheEntryStale(webhookCache)) maybeRefresh.push(loadWebhookSettings());
        if (_isCacheEntryStale(mcpCache)) maybeRefresh.push(loadMCPServers());
      }
      if (maybeRefresh.length) {
        Promise.allSettled(maybeRefresh).catch(() => {});
      }
    }, 250);
  });
}
