// Settings → OpenAI API: after Test stored a freshly pasted key server-side
// (/api/openai/models with save:true), mirror the account into the in-page
// settings cache (masked) so a later page Save keeps it and the account picker
// shows it as connected. The server stays the source of truth.
const MASK = '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022';

export function mirrorSavedOpenAIAccount(data, selectedAccountId) {
  const cache = window._llmSettingsCache || (window._llmSettingsCache = { providers: {} });
  cache.providers = cache.providers || {};
  const cfg = cache.providers.openai && typeof cache.providers.openai === 'object' ? cache.providers.openai : {};
  const accounts = { ...(cfg.accounts || {}) };
  const savedId = data?.accountId || selectedAccountId || 'default';
  accounts[savedId] = {
    ...(accounts[savedId] || {}),
    id: savedId,
    label: data?.label || accounts[savedId]?.label || 'OpenAI API key',
    authType: 'api_key',
    status: 'connected',
    api_key: MASK,
  };
  // Same rule as the server: a default that already has a key stays the default.
  const keepDefault = cfg.defaultAccountId && cfg.defaultAccountId !== savedId && accounts[cfg.defaultAccountId]?.api_key;
  cache.providers.openai = { ...cfg, accounts, defaultAccountId: keepDefault ? cfg.defaultAccountId : savedId };
  const keyInput = document.getElementById('settings-openai-key');
  if (keyInput) keyInput.value = MASK;
}
