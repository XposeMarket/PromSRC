// src/gateway/routes/anthropic-key-route.ts
// Body of POST /api/auth/anthropic/setup-token (paste a setup-token or API key),
// split out of settings.router.ts. The router passes its lazily required
// anthropic-oauth helpers and config helpers in, so loading stays lazy.
import { normalizePastedApiKey } from '../../auth/api-key-normalize';
import { resolveAnthropicKeyAuthType, type AnthropicKeyProbeResult } from '../../auth/anthropic-key-probe';
import { pickFreeAccountId, resolveAnthropicKeyTarget, shouldAddAnthropicKeyAccount } from '../provider-accounts';

export interface AnthropicKeyPasteDeps {
  configDir: string;
  config: { getConfig(): unknown; updateConfig(patch: unknown): unknown };
  loadTokens(configDir: string, accountId?: string): any;
  saveTokens(configDir: string, tokens: unknown, accountId?: string): void;
  storeSetupToken(configDir: string, token: string, accountId?: string, authType?: string): any;
  normalizeAccountBlock(providerId: string, providerCfg: any): any;
  slugAccountId(providerId: string, label?: string): string;
  /** Called after the accounts map changed (provider reset + status cache). */
  onAccountsChanged(): void;
  probe?(token: string): Promise<AnthropicKeyProbeResult>;
}

export interface AnthropicKeyPasteReply { status: number; body: any }

/**
 * Body: { token, accountId?, addAccount?, label? }
 * An Anthropic Console API key pasted while the target account already holds a
 * Claude subscription token (or with addAccount:true) is stored as its OWN
 * account instead of replacing the subscription. The subscription stays the
 * default and the adapter's account failover falls back to the key when the
 * subscription hits its usage limit.
 */
export async function pasteAnthropicKey(reqBody: any, deps: AnthropicKeyPasteDeps): Promise<AnthropicKeyPasteReply> {
  const { configDir } = deps;
  const token = normalizePastedApiKey(String(reqBody?.token || ''));
  if (!token) {
    return { status: 400, body: { success: false, error: 'Missing token. Paste an Anthropic API key or the output of `claude setup-token`.' } };
  }
  try {
    // Unknown prefixes (e.g. plan-issued sk-user-...) are verified live, not rejected.
    const probe = await (deps.probe || resolveAnthropicKeyAuthType)(token);
    if (!probe.authType) return { status: 200, body: { success: false, error: probe.error } };
    const authType = probe.authType;
    const rawLlm = (deps.config.getConfig() as any)?.llm || {};
    const rawAnthropic = rawLlm?.providers?.anthropic && typeof rawLlm.providers.anthropic === 'object' ? rawLlm.providers.anthropic : {};
    const requestedId = String(reqBody?.accountId || '').trim();
    const { targetId, storeIds, hasAccountsMap } = resolveAnthropicKeyTarget(rawAnthropic, requestedId);
    const isApiKey = authType === 'api_key';
    const existing = deps.loadTokens(configDir, targetId || undefined);
    const addAccount = shouldAddAnthropicKeyAccount({ isApiKey, existingAuthType: existing?.auth_type, addAccount: reqBody?.addAccount === true });

    if (!addAccount) {
      const [firstId, ...moreIds] = storeIds;
      const stored = deps.storeSetupToken(configDir, token, firstId || undefined, authType);
      if (stored?.success) for (const id of moreIds) deps.storeSetupToken(configDir, token, id || undefined, authType);
      return { status: 200, body: stored };
    }

    const nextAnthropic = deps.normalizeAccountBlock('anthropic', { ...rawAnthropic }) || {};
    const baseLabel = String(reqBody?.label || '').trim().slice(0, 60) || (isApiKey ? 'Claude API key' : 'Claude account');
    const takenLabels = new Set(Object.values<any>(nextAnthropic.accounts || {}).map((a) => String(a?.label || '').trim()));
    let label = baseLabel;
    for (let n = 2; takenLabels.has(label); n += 1) label = `${baseLabel} ${n}`;
    const newId = pickFreeAccountId(deps.slugAccountId('anthropic', isApiKey ? 'api_key' : baseLabel), nextAnthropic);
    const stored = deps.storeSetupToken(configDir, token, newId, authType);
    if (!stored?.success) return { status: 200, body: stored };
    if (!hasAccountsMap && existing && !targetId) {
      // Moving from one account to several: the synthesized "default" account
      // must keep resolving the subscription token from its own slot.
      const legacyDefault = String(nextAnthropic.defaultAccountId || 'default');
      if (!deps.loadTokens(configDir, legacyDefault)) deps.saveTokens(configDir, existing, legacyDefault);
    }
    nextAnthropic.accounts = {
      ...(nextAnthropic.accounts || {}),
      [newId]: { id: newId, label, authType: isApiKey ? 'api_key' : 'setup_token', status: 'connected' },
    };
    // Keep the current default (the subscription) primary.
    if (!nextAnthropic.defaultAccountId) nextAnthropic.defaultAccountId = newId;
    deps.config.updateConfig({ llm: { ...rawLlm, providers: { ...(rawLlm.providers || {}), anthropic: nextAnthropic } } });
    deps.onAccountsChanged();
    return {
      status: 200,
      body: {
        success: true,
        accountId: newId,
        label,
        auth_type: isApiKey ? 'api_key' : 'setup_token',
        addedAsFallback: nextAnthropic.defaultAccountId !== newId,
      },
    };
  } catch (err: any) {
    return { status: 500, body: { success: false, error: err?.message || String(err) } };
  }
}
