// Provider catalog, field ids, accounts and model lists.
import { formatModelDisplayName } from '../../model-display.js';
import { setSettingsStatus } from './settings-icons.js';
import { BUILTIN_PROVIDER_IDS } from './provider-models.js';
import { providerCatalogCache } from './provider-panels.js';

const BUILTIN_STATIC_MODEL_FALLBACKS = {
  openai: ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-5.4-pro', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.4-nano', 'gpt-5-pro', 'gpt-5', 'gpt-5-mini', 'gpt-5-nano', 'gpt-5-chat-latest', 'gpt-4.1', 'gpt-4.1-mini', 'gpt-4o', 'gpt-4o-mini', 'o4-mini', 'o3', 'o1'],
  openai_codex: ['chatgpt', 'gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-5.4-codex', 'gpt-5.4-codex-mini', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.3-codex', 'gpt-5.3-codex-spark', 'gpt-5.3', 'gpt-5.2-codex', 'gpt-5.2', 'gpt-5.1-codex-max', 'gpt-5.1-codex-mini', 'gpt-5.1-codex', 'gpt-5.1'],
  anthropic: ['claude-fable-5-2', 'claude-mythos-5-2', 'claude-fable-5-1', 'claude-fable-5', 'claude-opus-5-6', 'claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-sonnet-5-6', 'claude-sonnet-5-5', 'claude-sonnet-5', 'claude-sonnet-4-6', 'claude-haiku-5-5', 'claude-haiku-4-5-20251001'],
  perplexity: ['sonar-pro', 'sonar', 'sonar-reasoning-pro', 'sonar-reasoning', 'sonar-deep-research'],
  gemini: ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash', 'gemini-1.5-pro', 'gemini-1.5-flash'],
};

export function providerSortRank(providerId) {
  const idx = BUILTIN_PROVIDER_IDS.indexOf(providerId);
  return idx >= 0 ? idx : BUILTIN_PROVIDER_IDS.length + 100;
}

function sanitizeProviderDomId(providerId) {
  return String(providerId || '').replace(/[^a-zA-Z0-9_-]/g, '-');
}

export function getProviderPanelId(providerId) {
  if (BUILTIN_PROVIDER_IDS.includes(providerId)) return 'prov-fields-' + providerId;
  return 'prov-fields-dynamic-' + sanitizeProviderDomId(providerId);
}

export function getProviderStatusElementId(providerId) {
  const builtins = {
    ollama: 'provider-status-msg',
    llama_cpp: 'provider-status-msg-llamacpp',
    lm_studio: 'provider-status-msg-lmstudio',
    openai: 'provider-status-msg-openai',
    openai_codex: 'codex-oauth-status',
    anthropic: 'anthropic-oauth-status',
    perplexity: 'provider-status-msg-perplexity',
    gemini: 'provider-status-msg-gemini',
  };
  return builtins[providerId] || `provider-status-msg-${sanitizeProviderDomId(providerId)}`;
}

export function getProviderSettingsFieldId(providerId, fieldKey) {
  return `settings-provider-${sanitizeProviderDomId(providerId)}-${sanitizeProviderDomId(fieldKey)}`;
}

export function getProviderAccountSelectId(providerId) {
  return `settings-provider-${sanitizeProviderDomId(providerId)}-account`;
}

export function getProviderAccountLabelId(providerId) {
  return `settings-provider-${sanitizeProviderDomId(providerId)}-account-label`;
}

export function getProviderCatalogItems() {
  return Array.isArray(providerCatalogCache) ? providerCatalogCache : [];
}

export function getKnownProviderIds() {
  const items = getProviderCatalogItems();
  return items.length ? items.map(item => item.id) : [...BUILTIN_PROVIDER_IDS];
}

export function getProviderCatalogItem(providerId) {
  return getProviderCatalogItems().find(item => item.id === providerId) || null;
}

export function getProviderStaticModels(providerId) {
  return Array.isArray(getProviderCatalogItem(providerId)?.runtime?.options?.staticModels)
    ? [...getProviderCatalogItem(providerId).runtime.options.staticModels]
    : [];
}

export function getProviderDefaultConfig(providerId) {
  const defaults = getProviderCatalogItem(providerId)?.config?.defaults;
  return defaults && typeof defaults === 'object' ? { ...defaults } : {};
}

export function readProviderFieldElementValue(providerId, fieldKey) {
  const el = document.getElementById(getProviderSettingsFieldId(providerId, fieldKey));
  if (!el) return undefined;
  if (el.type === 'checkbox') return !!el.checked;
  return el.value;
}

export function writeProviderFieldElementValue(providerId, fieldKey, value) {
  const el = document.getElementById(getProviderSettingsFieldId(providerId, fieldKey));
  if (!el) return;
  if (el.type === 'checkbox') {
    el.checked = !!value;
    return;
  }
  if (value !== undefined && value !== null) {
    el.value = String(value);
  }
}

export function getProviderModelControl(providerId) {
  const builtinIds = {
    ollama: 'settings-primary-model',
    openai: 'settings-openai-model',
    openai_codex: 'settings-codex-model',
    anthropic: 'settings-anthropic-model',
    perplexity: 'settings-perplexity-model',
    gemini: 'settings-gemini-model',
    llama_cpp: 'settings-llamacpp-model',
    lm_studio: 'settings-lmstudio-model',
  };
  const builtinId = builtinIds[providerId];
  if (builtinId) return document.getElementById(builtinId);
  return document.getElementById(getProviderSettingsFieldId(providerId, 'model'));
}

export function uniqueStrings(values) {
  return Array.from(new Set((Array.isArray(values) ? values : [values])
    .map(value => String(value || '').trim())
    .filter(Boolean)));
}

export function getSelectOptionValues(selectOrId) {
  const select = typeof selectOrId === 'string' ? document.getElementById(selectOrId) : selectOrId;
  if (!select || select.tagName !== 'SELECT') return [];
  return Array.from(select.options || []).map(option => String(option.value || '').trim()).filter(Boolean);
}

export function ensureSelectOption(selectOrId, value) {
  const select = typeof selectOrId === 'string' ? document.getElementById(selectOrId) : selectOrId;
  const normalized = String(value || '').trim();
  if (!select || select.tagName !== 'SELECT' || !normalized) return;
  if (getSelectOptionValues(select).includes(normalized)) return;
  const option = document.createElement('option');
  option.value = normalized;
  const provider = select.id === 'settings-openai-model' ? 'openai'
    : select.id === 'settings-codex-model' ? 'openai_codex' : '';
  option.textContent = provider ? formatModelDisplayName(normalized, provider) : normalized;
  select.appendChild(option);
}

export function getProviderSelectPlaceholder(selectId) {
  if (selectId === 'agent-edit-provider') return 'use effective default';
  if (selectId === 'amd-switch-model-low-prov' || selectId === 'amd-switch-model-medium-prov') return 'disabled';
  if (/^amd-subagent-.*-prov$/.test(selectId)) return 'inherit';
  if (/^amd-.*-prov$/.test(selectId)) return 'same as main agent';
  if (/^brain-.*-prov$/.test(selectId)) return 'use primary';
  return 'inherit / same as main agent';
}

export function getProviderConfigFromCache(providerId) {
  const providers = window._llmSettingsCache?.providers && typeof window._llmSettingsCache.providers === 'object'
    ? window._llmSettingsCache.providers
    : {};
  return providers[providerId] && typeof providers[providerId] === 'object' ? providers[providerId] : {};
}

export function normalizeProviderAccountsForUI(providerId, providerConfig) {
  const cfg = providerConfig && typeof providerConfig === 'object' ? providerConfig : {};
  const rawAccounts = cfg.accounts && typeof cfg.accounts === 'object' && !Array.isArray(cfg.accounts) ? cfg.accounts : null;
  const accounts = rawAccounts && Object.keys(rawAccounts).length ? rawAccounts : {
    default: {
      id: 'default',
      label: providerId === 'openai' ? 'OpenAI API account' : providerId === 'xai' ? 'xAI account' : providerId === 'anthropic' ? 'Claude account' : 'Codex account',
      authType: providerId === 'openai' || providerId === 'xai' ? (cfg.auth_mode || 'api_key') : providerId === 'anthropic' ? 'setup_token' : 'oauth',
      status: 'connected',
      ...(cfg.api_key ? { api_key: cfg.api_key } : {}),
    },
  };
  return Object.entries(accounts).map(([id, value]) => {
    const account = value && typeof value === 'object' ? value : {};
    return {
      ...account,
      id: String(account.id || id),
      label: String(account.label || id),
      authType: String(account.authType || account.auth_mode || cfg.auth_mode || (providerId === 'anthropic' ? 'setup_token' : providerId === 'openai_codex' ? 'oauth' : 'api_key')),
      status: String(account.status || 'connected'),
    };
  });
}

export function getSelectedProviderAccountId(providerId) {
  const select = document.getElementById(getProviderAccountSelectId(providerId));
  return String(select?.value || getProviderConfigFromCache(providerId)?.defaultAccountId || 'default').trim() || 'default';
}

export function getSelectedProviderAccount(providerId) {
  const selected = getSelectedProviderAccountId(providerId);
  return normalizeProviderAccountsForUI(providerId, getProviderConfigFromCache(providerId)).find(account => account.id === selected) || null;
}

export function syncProviderAccountLabel(providerId) {
  const account = getSelectedProviderAccount(providerId);
  const label = document.getElementById(getProviderAccountLabelId(providerId));
  if (label && account) label.value = account.label || account.id;
}

export function syncXaiAuthModeVisibility() {
  const mode = String(document.getElementById(getProviderSettingsFieldId('xai', 'auth_mode'))?.value || 'api_key').trim() || 'api_key';
  const apiWrap = document.getElementById('xai-api-key-auth-panel');
  const oauthWrap = document.getElementById('xai-oauth-auth-panel');
  if (apiWrap) apiWrap.style.display = mode === 'api_key' ? 'block' : 'none';
  if (oauthWrap) oauthWrap.style.display = mode === 'oauth' ? 'block' : 'none';
}

export function setProviderStatusMessage(providerId, type, text) {
  setSettingsStatus(document.getElementById(getProviderStatusElementId(providerId)), type, text);
}

export function normalizeModelList(models) {
  return uniqueStrings((Array.isArray(models) ? models : []).map(model => (
    typeof model === 'string' ? model : (model?.name || String(model || ''))
  )));
}

export function getProviderModelFallbacks(providerId) {
  return uniqueStrings([...(BUILTIN_STATIC_MODEL_FALLBACKS[providerId] || []), ...getProviderStaticModels(providerId)]);
}
window.syncXaiAuthModeVisibility = syncXaiAuthModeVisibility;
