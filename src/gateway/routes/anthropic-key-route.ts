// src/gateway/routes/anthropic-key-route.ts
// Body of POST /api/auth/anthropic/setup-token (paste a setup-token or API key),
// split out of settings.router.ts. The router passes its lazily required
// anthropic-oauth helpers and config helpers in, so loading stays lazy.
import { normalizePastedApiKey } from '../../auth/api-key-normalize';
import { resolveAnthropicKeyAuthType, type AnthropicKeyProbeResult } from '../../auth/anthropic-key-probe';
import { isRemovedAccount, pickFreeAccountId, resolveAnthropicKeyTarget, shouldAddAnthropicKeyAccount } from '../provider-accounts';

export interface AnthropicKeyPasteDeps {
  configDir: string;
  config: { getConfig(): unknown; updateConfig(patch: unknown): unknown };
  loadTokens(configDir: string, accountId?: string): any;
  saveTokens(configDir: string, tokens: unknown, accountId?: string): void;
  clearTokens(configDir: string, accountId?: string): void;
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
    // A subscription in ANY slot this paste would write (legacy installs write
    // both "default" and the unscoped slot) must never be overwritten.
    const prior = new Map<string, any>([[targetId, existing]]);
    for (const id of storeIds) if (!prior.has(id)) prior.set(id, deps.loadTokens(configDir, id || undefined));
    const slotAuthTypes = Array.from(prior.values(), (t) => t?.auth_type);
    const addAccount = shouldAddAnthropicKeyAccount({ isApiKey, existingAuthType: slotAuthTypes, addAccount: reqBody?.addAccount === true });

    if (!addAccount) return writeAllSlots(deps, token, authType, storeIds, prior);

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

const anthropicConfig = (deps: AnthropicKeyPasteDeps) => (deps.config.getConfig() as any)?.llm?.providers?.anthropic;
const accountToUse = (requestedId: string, deps: AnthropicKeyPasteDeps): string =>
  requestedId || resolveAnthropicKeyTarget(anthropicConfig(deps)).targetId || 'default';

/**
 * Where a browser sign-in saves its credential. Approval can take minutes, so the
 * account is chosen when the sign-in starts: a default changed meanwhile must not
 * redirect the credential, and an account removed meanwhile must not get it.
 */
export function anthropicSignIn(requestedId: string, deps: AnthropicKeyPasteDeps) {
  const accountId = accountToUse(requestedId, deps);
  return {
    accountId,
    save: async (token: string): Promise<boolean> => {
      if (isRemovedAccount(anthropicConfig(deps), accountId)) return false;
      const reply = await pasteAnthropicKey({ token, accountId }, deps);
      if (!reply.body?.success) return false;
      deps.onAccountsChanged();
      return true;
    },
  };
}

/** Signs out. The unscoped slot is an older copy of "default": left behind, Claude would still be connected. */
export function disconnectAnthropic(requestedId: string, deps: AnthropicKeyPasteDeps): void {
  const accountId = accountToUse(requestedId, deps);
  deps.clearTokens(deps.configDir, accountId);
  if (accountId === 'default') deps.clearTokens(deps.configDir);
  deps.onAccountsChanged();
}

/**
 * Replacing paste: write the token to every slot, all or nothing. A failure
 * after an earlier slot was written restores the earlier slots to their prior
 * value so the slots never diverge, and answers 500.
 */
function writeAllSlots(
  deps: AnthropicKeyPasteDeps, token: string, authType: string, storeIds: string[], prior: Map<string, any>,
): AnthropicKeyPasteReply {
  const { configDir } = deps;
  let first: any;
  for (let i = 0; i < storeIds.length; i += 1) {
    let stored: any;
    let failure = '';
    try {
      stored = deps.storeSetupToken(configDir, token, storeIds[i] || undefined, authType);
      if (!stored?.success) failure = String(stored?.error || 'unknown error');
    } catch (err: any) {
      failure = err?.message || String(err);
    }
    if (!failure) { if (i === 0) first = stored; continue; }
    if (i === 0 && stored) return { status: 200, body: stored }; // nothing written: same reply as before
    let rollbackError = '';
    for (const id of storeIds.slice(0, i + 1)) {
      try {
        const before = prior.get(id);
        if (before) deps.saveTokens(configDir, before, id || undefined);
        else deps.clearTokens(configDir, id || undefined);
      } catch (err: any) {
        rollbackError = err?.message || String(err);
      }
    }
    const note = rollbackError ? ` Rolling back also failed: ${rollbackError}` : ' Nothing was changed.';
    return { status: 500, body: { success: false, error: `Could not save the token: ${failure}.${note}` } };
  }
  return { status: 200, body: first };
}
