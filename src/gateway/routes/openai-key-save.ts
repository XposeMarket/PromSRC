// src/gateway/routes/openai-key-save.ts
// Persist a verified OpenAI API key into an OpenAI account (Settings Test /
// mobile Test with save:true). Claude keys already save on paste
// (anthropic-key-route.ts); before this, an OpenAI key only survived if the
// user also pressed the page-level Save, so a key that tested fine silently
// vanished and OpenAI never appeared in the model pickers.
import { isPureSecretMask, normalizePastedApiKey } from '../../auth/api-key-normalize';
import { providerAccountVaultKey } from '../../providers/usage-awareness';

export interface OpenAIKeySaveDeps {
  config: { getConfig(): unknown; updateConfig(patch: unknown): unknown };
  vault: { set(key: string, value: string, caller?: string): void };
  normalizeAccountBlock(providerId: string, providerCfg: any): any;
  /** Called after the account map changed (provider reset + caches). */
  onAccountsChanged(): void;
}

export interface OpenAIKeySaveResult { saved: boolean; accountId?: string; label?: string; reason?: string }

const ACCOUNT_ID_RE = /^[A-Za-z0-9_.-]{1,80}$/;

/** True when the pasted value is a real new key (not blank and not the "••••" mask of the stored one). */
export function isFreshPastedKey(value: unknown): boolean {
  const key = normalizePastedApiKey(String(value ?? ''));
  return !!key && !isPureSecretMask(key) && !/^(?:vault|env):/i.test(key);
}

/**
 * Store `rawKey` as the API key of `requestedAccountId` (or the default account).
 * Call ONLY after the key verified successfully. The key goes to the vault and
 * the account keeps a `vault:` reference, the same shape Settings Save writes.
 * The account becomes the provider default only when the current default has
 * no key, so a working key is never displaced.
 */
export function saveVerifiedOpenAIKey(rawKey: unknown, requestedAccountId: unknown, label: unknown, deps: OpenAIKeySaveDeps): OpenAIKeySaveResult {
  if (!isFreshPastedKey(rawKey)) return { saved: false, reason: 'no_new_key' };
  const key = normalizePastedApiKey(String(rawKey ?? ''));
  const rawLlm = (deps.config.getConfig() as any)?.llm || {};
  const rawOpenAI = rawLlm?.providers?.openai && typeof rawLlm.providers.openai === 'object' && !Array.isArray(rawLlm.providers.openai)
    ? rawLlm.providers.openai : {};
  const block = deps.normalizeAccountBlock('openai', { ...rawOpenAI }) || {};
  const accounts: Record<string, any> = { ...(block.accounts || {}) };
  const requested = String(requestedAccountId || '').trim();
  if (requested && !ACCOUNT_ID_RE.test(requested)) return { saved: false, reason: 'invalid_account_id' };
  const accountId = requested || String(block.defaultAccountId || '').trim() || 'default';
  const vaultKey = providerAccountVaultKey('openai', accountId);
  deps.vault.set(vaultKey, key, 'settings:openai-key-connect');
  const prior = accounts[accountId] && typeof accounts[accountId] === 'object' ? accounts[accountId] : {};
  const nextLabel = String(label || '').trim().slice(0, 60) || String(prior.label || '').trim() || 'OpenAI API key';
  accounts[accountId] = { ...prior, id: accountId, label: nextLabel, authType: 'api_key', status: 'connected', api_key: `vault:${vaultKey}` };
  const currentDefault = String(block.defaultAccountId || '').trim();
  const defaultHasKey = !!(currentDefault && currentDefault !== accountId && String(accounts[currentDefault]?.api_key || '').trim());
  const nextOpenAI = { ...block, accounts, defaultAccountId: defaultHasKey ? currentDefault : accountId };
  deps.config.updateConfig({ llm: { ...rawLlm, providers: { ...(rawLlm.providers || {}), openai: nextOpenAI } } });
  deps.onAccountsChanged();
  return { saved: true, accountId, label: nextLabel };
}
