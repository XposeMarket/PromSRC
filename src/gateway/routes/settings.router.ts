import { requireProtectedOwner } from './secure-access.router';
import { requirePluginSetup } from './plugin-setup-access';
import { nativeAppSetup } from '../../connections/native-app-setup';
import { getConnectionRuntime as getPluginConnectRuntime } from '../../connections/runtime';
import { setPluginCredentialState } from '../../security/plugin-credential-state';
// src/gateway/routes/settings.router.ts
// Settings, Credentials, Model, Auth, Memory, Hooks routes
import { Router } from 'express';
import { getConfig } from '../../config/config';
import { getWorkspaceToolMode, normalizeWorkspaceToolMode } from '../../runtime/workspace-tool-mode.js';
import { mainChatRoutePatch, parseMainChatRoute, preserveLiveMainChatRoute } from '../../config/main-chat-route.js';
import { getVault } from '../../security/vault';
import { ACCOUNT_AWARE_PROVIDERS, dropRemovedAccounts, mergeProviderAccountMaps, planRemoveProviderAccount, planUpdateProviderAccount, resolveAnthropicKeyTarget, shouldAddAnthropicKeyAccount } from '../provider-accounts';
import { invalidateProviderStatusCache } from '../provider-status';
import { preferConnectedAccountId } from '../../auth/provider-account-pool';
import { getMCPManager } from '../mcp-manager';
import { resolveHookConfig, buildWebhookRouter } from '../comms/webhook-handler';
import { getOllamaClient } from '../../agents/ollama-client';
import { getCredentialHandler } from '../../security/credential-handler';
import { hasReasoningCapabilityPolicy, normalizeReasoningEffort, normalizeSpeed } from '../../providers/reasoning-capabilities';
import { resolveConfiguredAgentModel } from '../../agents/model-routing.js';
import { EXTRA_SEARCH_PROVIDERS, searchProviderCatalog } from '../../tools/search-provider-registry.js';

/** Copy new extra-provider credential fields from a request body. Masked/blank keys keep the stored value; url fields accept '' to clear. */
function pickExtraSearchFields(body: any): Record<string, string> {
  const out: Record<string, string> = {};
  if (!body || typeof body !== 'object') return out;
  for (const p of EXTRA_SEARCH_PROVIDERS) {
    const v = body[p.field];
    if (typeof v !== 'string') continue;
    if (p.kind === 'url') out[p.field] = v.trim();
    else if (v !== '' && v !== '••••••••') out[p.field] = v.trim();
  }
  return out;
}
import * as fs from 'fs';
import * as path from 'path';
import crypto from 'crypto';
import {
  getInstalledAppsInventory,
  searchInstalledApps,
  saveInstalledAppAlias,
  deleteInstalledAppAlias,
} from '../installed-apps.js';
// providers/factory and auth/openai-oauth are loaded lazily to avoid missing-module errors
const getProvider = (...args: any[]) => require('../../providers/factory').getProvider(...args);
const resetProvider = (...args: any[]) => require('../../providers/factory').resetProvider(...args);
const buildProviderForLLM = (...args: any[]) => require('../../providers/factory').buildProviderForLLM(...args);
const startOAuthFlow = (...args: any[]) => require('../../auth/openai-oauth').startOAuthFlow(...args);
const startOAuthFlowBackground = (...args: any[]) => require('../../auth/openai-oauth').startOAuthFlowBackground(...args);
const pollOAuthBackground = () => require('../../auth/openai-oauth').pollOAuthBackground();
const isConnected = (...args: any[]) => require('../../auth/openai-oauth').isConnected(...args);
const clearTokens = (...args: any[]) => require('../../auth/openai-oauth').clearTokens(...args);
const loadTokens = (...args: any[]) => require('../../auth/openai-oauth').loadTokens(...args);
const exchangeManualCodeFromPending = (...args: any[]) => require('../../auth/openai-oauth').exchangeManualCodeFromPending(...args);
const startXAIOAuthFlowBackground = (...args: any[]) => require('../../auth/xai-oauth').startXAIOAuthFlowBackground(...args);
const pollXAIOAuthBackground = () => require('../../auth/xai-oauth').pollXAIOAuthBackground();
const isXAIConnected = (...args: any[]) => require('../../auth/xai-oauth').isXAIConnected(...args);
const clearXAITokens = (...args: any[]) => require('../../auth/xai-oauth').clearXAITokens(...args);
const loadXAITokens = (...args: any[]) => require('../../auth/xai-oauth').loadXAITokens(...args);
const completeXAIOAuthWithCode = (...args: any[]) => require('../../auth/xai-oauth').completeXAIOAuthWithCode(...args);
const startXAITokenKeepAlive = (...args: any[]) => require('../../auth/xai-oauth').startXAITokenKeepAlive(...args);
const saveXApiCredentials = (...args: any[]) => require('../../auth/x-api-oauth').saveXApiCredentials(...args);
const startXApiOAuthFlowBackground = (...args: any[]) => require('../../auth/x-api-oauth').startXApiOAuthFlowBackground(...args);
const pollXApiOAuthBackground = () => require('../../auth/x-api-oauth').pollXApiOAuthBackground();
const getXApiOAuthStatus = (...args: any[]) => require('../../auth/x-api-oauth').getXApiOAuthStatus(...args);
const clearXApiTokens = (...args: any[]) => require('../../auth/x-api-oauth').clearXApiTokens(...args);
const clearXApiCredentials = (...args: any[]) => require('../../auth/x-api-oauth').clearXApiCredentials(...args);
const completeXApiOAuthWithCode = (...args: any[]) => require('../../auth/x-api-oauth').completeXApiOAuthWithCode(...args);
const refreshXAITools = () => require('../../extensions/xai-extension-adapter').refreshXAITools();
// Anthropic auth (setup-token flow)
const anthropicIsConnected = (...args: any[]) => require('../../auth/anthropic-oauth').isConnected(...args);
const anthropicLoadTokens  = (...args: any[]) => require('../../auth/anthropic-oauth').loadTokens(...args);
const anthropicClearTokens = (...args: any[]) => require('../../auth/anthropic-oauth').clearTokens(...args);
const anthropicStoreSetupToken = (...args: any[]) => require('../../auth/anthropic-oauth').storeSetupToken(...args);
const anthropicSaveTokens = (...args: any[]) => require('../../auth/anthropic-oauth').saveTokens(...args);
import { normalizeLlmApiKeys, normalizePastedApiKey, isPureSecretMask } from '../../auth/api-key-normalize';
import { detectGpu } from '../gpu-detector';
import { getApprovalQueue } from '../verification-flow';
import {
  addCommandPermissionGrant,
  listCommandPermissionGrants,
  revokeCommandPermissionGrant,
  type CommandPermissionScope,
} from '../command-permissions';
import { addSessionAllowedPath, addPersistentAllowedPath } from '../path-permissions';
import { appendAuditEntry } from '../audit-log';
import { requireGatewayAuth as sharedRequireGatewayAuth } from '../gateway-auth';
import { listProviderDescriptors, listProviderSecretFieldPaths } from '../../providers/provider-registry.js';
import { listCredentialedModelProviderIds, PROVIDER_OAUTH_VAULT_KEYS, providerAccountVaultKey, providerOAuthVaultKey } from '../../providers/usage-awareness';
import { broadcastWS, getLastMainSessionId } from '../comms/broadcaster';
import { createDevSourceEditApprovalScope, grantDevSourceEditApproval } from '../dev-source-approvals';
import { buildContextBudget, resolveCompactionThreshold, resolveActiveModelContextProfile, selectModelInfoForContextProfile, resolveModelContextProfile, rememberProviderContextMetadata } from '../context/model-context';
import { validateContextSelection } from '../context/context-selection';
import { resolveApprovalDecision } from '../approval-actions';
import {
  getPrometheusQuestionQueue,
  serializePrometheusQuestionForClient,
  submitPrometheusQuestionResponse,
} from '../prometheus-questions';
import {
  flushSession,
  touchSession,
  flushAllSessions,
  flushPendingSessionWrites,
  flushPendingChatAuditWrites,
  getChatAuditPersistenceStatus,
  getSessionPersistenceStatus,
} from '../session';
import { listLiveRuntimes, getLiveRuntimePersistenceStatus } from '../live-runtime-registry';
import {
  collectUserStateRoots,
  evaluateUpdatePreflight,
  readCanonicalUpdateStatus,
  requestCanonicalUpdate,
  waitForCanonicalUpdateStatus,
} from '../../update/canonical-updater';
import {
  AutoSettleSettingsError,
  getAutoSettleClientSettings,
  getAutoSettleStatus,
  hasAutoSettleInput,
  resolveAutoSettleUpdate,
  runAutoSettleSweep,
} from '../auto-settle';

export const router = Router();

const CONFIG_DIR_PATH = getConfig().getConfigDir();

function getUpdateStateRoot(): string {
  return path.resolve(String(process.env.PROMETHEUS_DATA_DIR || path.dirname(CONFIG_DIR_PATH)));
}

function getUpdatePreflight() {
  const runtimes = listLiveRuntimes();
  const activeOperations = runtimes.filter((runtime) => runtime.status === 'running' || runtime.status === 'interrupted').length;
  const sessions = getSessionPersistenceStatus();
  const chatAudit = getChatAuditPersistenceStatus();
  const runtimePersistence = getLiveRuntimePersistenceStatus();
  const pendingWrites = Number(sessions.pending || 0)
    + Number(chatAudit.pendingBatches || 0)
    + Number(chatAudit.pendingRecords || 0)
    + Number(runtimePersistence.pendingEvents || 0);
  const persistenceBusy = Boolean(
    sessions.active || sessions.scheduled
    || chatAudit.active || chatAudit.scheduled
    || runtimePersistence.active || runtimePersistence.scheduled || runtimePersistence.ledgerDirty,
  );
  return {
    ...evaluateUpdatePreflight({ activeOperations, pendingWrites, persistenceBusy }),
    persistence: { sessions, chatAudit, runtimePersistence },
  };
}

// Start the 30-minute keep-alive immediately so tokens stay fresh even when
// the user isn't actively chatting (prevents ~36-hour refresh-token expiry).
startXAITokenKeepAlive(CONFIG_DIR_PATH);

function setXAIAuthModeOAuth(): void {
  const configManager = getConfig();
  const current = configManager.getConfig() as any;
  const llm = current.llm || {};
  const providers = llm.providers || {};
  configManager.updateConfig({
    llm: {
      ...llm,
      providers: {
        ...providers,
        xai: {
          ...(providers.xai || {}),
          auth_mode: 'oauth',
        },
      },
    },
  } as any);
  resetProvider();
}

function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(String(p || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPathInside(basePath: string, targetPath: string): boolean {
  const base = normalizePathForCompare(basePath);
  const target = normalizePathForCompare(targetPath);
  if (!base || !target) return false;
  const rel = path.relative(base, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

let _requireGatewayAuth: any;
export function initSettingsRouter(deps: { requireGatewayAuth: any }): void {
  _requireGatewayAuth = deps.requireGatewayAuth;
}
const requireGatewayAuth = (...args: any[]) => _requireGatewayAuth ? _requireGatewayAuth(...args) : (sharedRequireGatewayAuth as any)(...args);

// ─── Settings API ────────────────────────────────────────────────────────────────

router.get('/api/settings/search', (_req, res) => {
  const cm = getConfig();
  const cfg = (cm.getConfig() as any).search || {};
  // Resolve then mask — never send actual key values to the browser.
  // Returns '••••••••' if a key is present (vault or plaintext), '' if not set.
  const maskIfSet = (val: string | undefined): string => {
    if (!val) return '';
    const resolved = cm.resolveSecret(val);
    return resolved ? '••••••••' : '';
  };
  res.json({
    preferred_provider: cfg.preferred_provider || 'tavily',
    search_rigor: cfg.search_rigor || 'verified',
    tinyfish_api_key: maskIfSet(cfg.tinyfish_api_key),
    tavily_api_key: maskIfSet(cfg.tavily_api_key),
    google_api_key: maskIfSet(cfg.google_api_key),
    // Stored in the vault for persistence, but returned resolved so the UI can
    // keep showing the saved CSE ID without making users re-enter it.
    google_cx: cm.resolveSecret(cfg.google_cx) || '',
    brave_api_key: maskIfSet(cfg.brave_api_key),
    ...Object.fromEntries(EXTRA_SEARCH_PROVIDERS.map((p) => [
      p.field,
      p.kind === 'url' ? String(cfg[p.field] || '') : maskIfSet(cfg[p.field]),
    ])),
    providers: searchProviderCatalog((field) => !!(cfg[field] && cm.resolveSecret(cfg[field]))),
  });
});

router.post('/api/settings/search', (req, res) => {
  const { preferred_provider, search_rigor, tinyfish_api_key, tavily_api_key, google_api_key, google_cx, brave_api_key } = req.body;
  const cm = getConfig();
  const current = cm.getConfig() as any;
  // Only write a key field if the user actually entered a new value.
  // '••••••••' means "leave existing vault entry alone".
  const isNew = (v: any) => v !== undefined && v !== '' && v !== '••••••••';
  const newSearch = {
    ...((current.search || {})),
    ...(preferred_provider !== undefined && { preferred_provider }),
    ...(search_rigor !== undefined && { search_rigor }),
    ...(isNew(tinyfish_api_key) && { tinyfish_api_key }),
    ...(isNew(tavily_api_key) && { tavily_api_key }),
    ...(isNew(google_api_key) && { google_api_key }),
    ...(google_cx !== undefined && { google_cx }),
    ...(isNew(brave_api_key) && { brave_api_key }),
    ...pickExtraSearchFields(req.body),
  };
  cm.updateConfig({ search: newSearch } as any);
  // migrateSecretsToVault() runs inside updateConfig → saveConfig, so any
  // plaintext key just entered is automatically encrypted and replaced with
  // a "vault:<key>" reference before hitting disk.
  res.json({ success: true });
});

// GET /api/credentials/status — list which vault keys are currently stored (names only, no values)
router.get('/api/credentials/status', (_req, res) => {
  try {
    const vault = getVault(getConfig().getConfigDir());
    res.json({ success: true, keys: vault.keys() });
  } catch (err: any) {
    res.json({ success: false, keys: [], error: err.message });
  }
});


function slugAccountId(providerId: string, label = ''): string {
  const base = String(label || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 30);
  return `${providerId}_${base || 'account'}_${Date.now().toString(36).slice(-5)}`;
}

function getProviderAccounts(providerId: string, providerCfg: any): Record<string, any> {
  const accounts = providerCfg?.accounts && typeof providerCfg.accounts === 'object' && !Array.isArray(providerCfg.accounts)
    ? { ...providerCfg.accounts }
    : {};
  if (Object.keys(accounts).length) return accounts;

  const legacyAuthType = providerId === 'openai' || providerId === 'xai'
    ? String(providerCfg?.auth_mode || '').trim() || 'api_key'
    : providerId === 'anthropic'
      ? 'setup_token'
      : 'oauth';
  return {
    default: {
      id: 'default',
      label: providerId === 'openai' ? 'OpenAI API account' : providerId === 'xai' ? 'xAI account' : providerId === 'anthropic' ? 'Claude account' : 'Codex account',
      authType: legacyAuthType,
      status: 'connected',
      ...(typeof providerCfg?.api_key === 'string' && providerCfg.api_key ? { api_key: providerCfg.api_key } : {}),
    },
  };
}

function normalizeProviderAccountBlock(providerId: string, providerCfg: any): any {
  if (!ACCOUNT_AWARE_PROVIDERS.has(providerId) || !providerCfg || typeof providerCfg !== 'object' || Array.isArray(providerCfg)) {
    return providerCfg;
  }
  const out = { ...providerCfg };
  const rawAccounts = getProviderAccounts(providerId, providerCfg);
  const accounts: Record<string, any> = {};
  for (const [rawId, rawAccount] of Object.entries(rawAccounts)) {
    const id = String((rawAccount as any)?.id || rawId || '').trim() || slugAccountId(providerId);
    const account = rawAccount && typeof rawAccount === 'object' && !Array.isArray(rawAccount) ? { ...(rawAccount as any) } : {};
    account.id = id;
    account.label = String(account.label || '').trim() || (id === 'default' ? 'Default account' : id);
    account.authType = String(account.authType || account.auth_mode || out.auth_mode || (providerId === 'anthropic' ? 'setup_token' : providerId === 'openai_codex' ? 'oauth' : 'api_key')).trim();
    account.status = String(account.status || 'connected').trim();
    accounts[id] = account;
  }
  const requestedDefault = String(out.defaultAccountId || '').trim();
  out.accounts = accounts;
  out.defaultAccountId = requestedDefault && accounts[requestedDefault] ? requestedDefault : Object.keys(accounts)[0];
  return out;
}

function normalizeLLMAccounts(llm: any): any {
  if (!llm || typeof llm !== 'object') return llm;
  const out = JSON.parse(JSON.stringify(llm));
  const providers = out.providers && typeof out.providers === 'object' ? out.providers : {};
  for (const providerId of ACCOUNT_AWARE_PROVIDERS) {
    if (providers[providerId]) providers[providerId] = normalizeProviderAccountBlock(providerId, providers[providerId]);
  }
  const activeProvider = String(out.provider || '').trim();
  if (activeProvider && providers[activeProvider]?.defaultAccountId && !out.accountId) {
    out.accountId = providers[activeProvider].defaultAccountId;
  }
  return out;
}

function preferConnectedCodexAccount(llm: any): any {
  const providerCfg = llm?.providers?.openai_codex;
  const accounts = providerCfg?.accounts;
  if (!accounts || typeof accounts !== 'object' || Array.isArray(accounts)) return llm;
  const requested = String(providerCfg.defaultAccountId || '').trim();
  const connectedId = preferConnectedAccountId(accounts, requested, id => isConnected(CONFIG_DIR_PATH, id));
  if (!connectedId) return llm;
  if (connectedId !== requested) providerCfg.defaultAccountId = connectedId;
  if (llm.provider === 'openai_codex' && !isConnected(CONFIG_DIR_PATH, String(llm.accountId || '').trim())) {
    llm.accountId = connectedId;
  }
  return llm;
}

function migrateAccountSecretsToVault(llm: any): any {
  if (!llm || typeof llm !== 'object') return llm;
  const out = JSON.parse(JSON.stringify(llm));
  const providers = out.providers && typeof out.providers === 'object' ? out.providers : {};
  const vault = getVault(getConfig().getConfigDir());
  for (const providerId of Object.keys(providers)) {
    const accounts = providers[providerId]?.accounts;
    if (!accounts || typeof accounts !== 'object' || Array.isArray(accounts)) continue;
    for (const [accountId, account] of Object.entries(accounts)) {
      if (!account || typeof account !== 'object' || Array.isArray(account)) continue;
      const value = String((account as any).api_key || '').trim();
      if (!value || value.startsWith('vault:') || value.startsWith('env:') || isMaskedSecretValue(value)) continue;
      const vaultKey = providerAccountVaultKey(providerId, accountId);
      vault.set(vaultKey, value, 'settings:provider-account-secret');
      (account as any).api_key = `vault:${vaultKey}`;
    }
  }
  return out;
}


router.get('/api/settings/credentialed-model-providers', (_req, res) => {
  try {
    res.json({ success: true, providers: listCredentialedModelProviderIds() });
  } catch (err: any) {
    res.json({ success: false, providers: [], error: err.message });
  }
});

const getProviderUsageLimits = (...args: any[]) =>
  require('../../providers/provider-usage-limits').getProviderUsageLimits(...args);

// GET /api/usage/limits - per-provider usage + subscription limits for every
// provider the user has saved credentials for (live windows where available,
// internal token totals + optional manual budget otherwise).
router.get('/api/usage/limits', async (_req, res) => {
  try {
    const ids = listCredentialedModelProviderIds();
    const data = await getProviderUsageLimits(ids);
    res.json({ success: true, ...data });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || String(err) });
  }
});

// Banked usage resets. Codex is the only provider with a known API today
// (Claude's "Reset for free" is claude.ai-only; xAI has none).
function codexResetAccountId(): string | undefined {
  try {
    const cfg: any = getConfig().getConfig();
    const pc = cfg?.llm?.providers?.openai_codex || {};
    return String(pc.defaultAccountId || (cfg?.llm?.provider === 'openai_codex' ? cfg?.llm?.accountId : '') || '').trim() || undefined;
  } catch { return undefined; }
}

// GET /api/usage/reset-credits - available banked resets per provider.
router.get('/api/usage/reset-credits', async (req, res) => {
  try {
    const { getCodexResetCredits } = require('../../providers/codex-reset-credits');
    const codex = await getCodexResetCredits(getConfig().getConfigDir(), codexResetAccountId(), req.query.force === '1');
    res.json({ success: true, providers: [codex] });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || String(err) });
  }
});

// POST /api/usage/reset-credits/consume { provider, credit_id, confirm: true }
// Irreversible. The UI shows a confirmation first; confirm:true is required.
router.post('/api/usage/reset-credits/consume', async (req, res) => {
  try {
    const provider = String(req.body?.provider || '').trim();
    const creditId = String(req.body?.credit_id || req.body?.creditId || '').trim();
    if (req.body?.confirm !== true) { res.status(400).json({ success: false, error: 'confirm:true is required' }); return; }
    if (provider !== 'openai_codex') { res.status(400).json({ success: false, error: `No banked-reset API for ${provider || 'that provider'}` }); return; }
    if (!creditId) { res.status(400).json({ success: false, error: 'credit_id is required' }); return; }
    const { consumeCodexResetCredit } = require('../../providers/codex-reset-credits');
    const out = await consumeCodexResetCredit(getConfig().getConfigDir(), creditId, codexResetAccountId());
    try { require('../../providers/provider-usage-limits').invalidateProviderUsageLive('openai_codex'); } catch {}
    if (out.outcome === 'reset') {
      try { require('../../providers/usage-awareness').clearProviderUsageExhausted?.('openai_codex'); } catch {}
    }
    res.json({ success: true, provider, ...out });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || String(err) });
  }
});
// GET /api/settings/usage-budgets - manual monthly token budgets per provider.
router.get('/api/settings/usage-budgets', (_req, res) => {
  try {
    const cfg = getConfig().getConfig() as any;
    const budgets = (cfg?.usage_budgets && typeof cfg.usage_budgets === 'object') ? cfg.usage_budgets : {};
    res.json({ success: true, budgets });
  } catch (err: any) {
    res.json({ success: false, budgets: {}, error: err.message });
  }
});

// POST /api/settings/usage-budgets - set or clear a provider's monthly token budget.
// Body: { provider: string, monthly_token_limit: number }  (0 clears the budget)
router.post('/api/settings/usage-budgets', (req, res) => {
  try {
    const provider = String(req.body?.provider || '').trim();
    if (!provider) return res.status(400).json({ success: false, error: 'provider required' });
    const limit = Math.max(0, Math.floor(Number(req.body?.monthly_token_limit || 0)));
    const conf = getConfig();
    const cfg = conf.getConfig() as any;
    const budgets = (cfg.usage_budgets && typeof cfg.usage_budgets === 'object') ? { ...cfg.usage_budgets } : {};
    if (limit > 0) budgets[provider] = { monthly_token_limit: limit };
    else delete budgets[provider];
    conf.updateConfig({ usage_budgets: budgets } as any);
    res.json({ success: true, budgets });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || String(err) });
  }
});

// ─── Anthropic usage-tracking OAuth (separate, read-only credential) ──────────
// This is NOT the chat credential. It carries the `user:profile` scope so the
// /api/oauth/usage endpoint works; Prometheus uses it only for usage reads.
const anthropicUsageOAuth = () => require('../../auth/anthropic-usage-oauth');

// GET status — whether usage tracking is connected.
router.get('/api/settings/anthropic/usage-tracking', async (_req, res) => {
  try {
    const configDir = getConfig().getConfigDir();
    const usageOAuth = anthropicUsageOAuth();
    const connected = !!(await usageOAuth.getValidUsageToken(configDir));
    res.json({ success: true, connected, ...usageOAuth.usageTrackingState(configDir) });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || String(err) });
  }
});

// POST start — returns the browser authorize URL to open.
router.post('/api/settings/anthropic/usage-tracking/start', (_req, res) => {
  try {
    const configDir = getConfig().getConfigDir();
    const { authorizeUrl } = anthropicUsageOAuth().beginUsageOAuth(configDir);
    res.json({ success: true, authorizeUrl });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || String(err) });
  }
});

// POST complete — body: { code } (the `code#state` string pasted from the browser).
router.post('/api/settings/anthropic/usage-tracking/complete', async (req, res) => {
  try {
    const code = String(req.body?.code || '').trim();
    if (!code) return res.status(400).json({ success: false, error: 'code required' });
    const configDir = getConfig().getConfigDir();
    await anthropicUsageOAuth().completeUsageOAuth(configDir, code);
    res.json({ success: true, connected: true });
  } catch (err: any) {
    res.status(400).json({ success: false, error: err?.message || String(err) });
  }
});

// DELETE — disconnect usage tracking.
router.delete('/api/settings/anthropic/usage-tracking', (_req, res) => {
  try {
    const configDir = getConfig().getConfigDir();
    anthropicUsageOAuth().clearUsageTokens(configDir);
    res.json({ success: true, connected: false });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || String(err) });
  }
});

// GET /api/credentials/audit - return last N lines of vault-audit.log (scrubbed)
router.get('/api/credentials/audit', (_req, res) => {
  const fs = require('fs');
  const path = require('path');
  try {
    const auditPath = path.join(process.cwd(), '.prometheus', 'vault', 'vault-audit.log');
    if (!fs.existsSync(auditPath)) { res.json({ success: true, lines: [] }); return; }
    const raw = fs.readFileSync(auditPath, 'utf-8');
    const lines = raw.split('\n').filter((l: string) => l.trim());
    res.json({ success: true, lines: lines.slice(-40) });
  } catch (err: any) {
    res.json({ success: false, lines: [], error: err.message });
  }
});

router.get('/api/settings/paths', (_req, res) => {
  const cfg = getConfig().getConfig();
  res.json({
    workspace_path: (cfg as any).workspace?.path || '',
    allowed_paths: (cfg as any).tools?.permissions?.files?.allowed_paths || [],
    blocked_paths: (cfg as any).tools?.permissions?.files?.blocked_paths || [],
  });
});

router.post('/api/settings/paths', (req, res) => {
  const { workspace_path, allowed_paths, blocked_paths } = req.body;
  const cm = getConfig();
  const current = cm.getConfig() as any;
  const workspacePath = typeof workspace_path === 'string' ? workspace_path.trim() : '';
  const normalizedAllowed = Array.from(new Set(
    [
      ...((Array.isArray(allowed_paths) ? allowed_paths : []).map((p: any) => String(p || '').trim()).filter(Boolean)),
      ...(workspacePath ? [workspacePath] : []),
    ].map((p) => path.resolve(p)),
  ));
  const normalizedBlocked = Array.from(new Set(
    (Array.isArray(blocked_paths) ? blocked_paths : [])
      .map((p: any) => String(p || '').trim())
      .filter(Boolean)
      .map((p: string) => path.resolve(p)),
  ));
  const tools = {
    ...current.tools,
    permissions: {
      ...current.tools?.permissions,
      files: {
        ...(current.tools?.permissions?.files || {}),
        allowed_paths: normalizedAllowed,
        blocked_paths: normalizedBlocked,
      },
    },
  };
  if (workspacePath) {
    try { fs.mkdirSync(workspacePath, { recursive: true }); } catch {}
  }
  cm.updateConfig({
    tools,
    ...(workspacePath ? { workspace: { ...(current.workspace || {}), path: workspacePath } } : {}),
  } as any);
  res.json({ success: true });
});

router.get('/api/installed-apps', async (req, res) => {
  try {
    const filter = String(req.query?.filter || '').trim();
    const refresh = String(req.query?.refresh || '').trim() === '1' || String(req.query?.refresh || '').trim().toLowerCase() === 'true';
    const limitRaw = Number(req.query?.limit || 250);
    const limit = Math.min(Math.max(Number.isFinite(limitRaw) ? Math.floor(limitRaw) : 250, 1), 1000);
    const inventory = await getInstalledAppsInventory({ refresh });
    const apps = filter
      ? await searchInstalledApps(filter, { limit, refresh: false })
      : inventory.apps.slice(0, limit);
    res.json({
      success: true,
      generatedAt: inventory.generatedAt,
      total: inventory.apps.length,
      apps,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/api/installed-apps/search', async (req, res) => {
  try {
    const query = String(req.query?.query || '').trim();
    const refresh = String(req.query?.refresh || '').trim() === '1' || String(req.query?.refresh || '').trim().toLowerCase() === 'true';
    const limitRaw = Number(req.query?.limit || 20);
    const limit = Math.min(Math.max(Number.isFinite(limitRaw) ? Math.floor(limitRaw) : 20, 1), 100);
    if (!query) {
      return res.status(400).json({ success: false, error: 'query is required' });
    }
    const inventory = await getInstalledAppsInventory({ refresh });
    const apps = await searchInstalledApps(query, { limit, refresh: false });
    res.json({
      success: true,
      generatedAt: inventory.generatedAt,
      total: inventory.apps.length,
      apps,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/api/installed-apps/aliases', async (req, res) => {
  try {
    const appId = String(req.body?.app_id || '').trim();
    const alias = String(req.body?.alias || '').trim();
    if (!appId || !alias) {
      return res.status(400).json({ success: false, error: 'app_id and alias are required' });
    }
    const app = await saveInstalledAppAlias(appId, alias);
    res.json({ success: true, app });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/api/installed-apps/aliases', async (req, res) => {
  try {
    const appId = String(req.body?.app_id || '').trim();
    const alias = String(req.body?.alias || '').trim();
    if (!appId || !alias) {
      return res.status(400).json({ success: false, error: 'app_id and alias are required' });
    }
    const app = await deleteInstalledAppAlias(appId, alias);
    res.json({ success: true, app });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── Model / Ollama Settings API ──────────────────────────────────────────────────

function getSessionDefaults() {
  return {
    maxMessages: 120,
    compactionThreshold: 'auto' as const,
    memoryFlushThreshold: 0.75,
    compactionMinMessages: 20,
    rollingCompactionEnabled: true,
    rollingCompactionMessageCount: 20,
    rollingCompactionToolTurns: 5,
    rollingCompactionSummaryMaxWords: 900,
    rollingCompactionModel: '',
    autoSettleAfterDays: 0,
    autoSettleAfterMs: 0,
    mainChatGoals: {
      compactionModel: '',
      compactionReasoning: '',
    },
  };
}

function normalizeAuxReasoning(value: unknown): string {
  const effort = String(value || '').trim().toLowerCase();
  if (effort === 'none' || effort === 'minimal') return 'low';
  return ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(effort) ? effort : '';
}

function mergeMainChatGoalRouting(incoming: any, existing: any): Record<string, any> {
  const source = incoming && typeof incoming === 'object' ? incoming : {};
  const current = existing && typeof existing === 'object' ? existing : {};
  const currentWithoutLegacyJudge = { ...current };
  delete currentWithoutLegacyJudge.judgeModel;
  delete currentWithoutLegacyJudge.judgeReasoning;
  return {
    ...currentWithoutLegacyJudge,
    compactionModel: String(source.compactionModel ?? current.compactionModel ?? '').trim(),
    compactionReasoning: normalizeAuxReasoning(source.compactionReasoning ?? current.compactionReasoning),
  };
}

function toBoundedInt(value: any, min: number, max: number, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function toBoundedFloat(value: any, min: number, max: number, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

router.get('/api/settings/features', (_req, res) => {
  const cfg = (getConfig().getConfig() as any);
  res.json({
    creativeEditorEnabled: cfg?.creative_editor?.enabled === true,
  });
});

router.post('/api/settings/context-window', async (req, res) => {
  try {
    const cm = getConfig();
    const current = cm.getConfig() as any;
    const active = resolveActiveModelContextProfile();
    const providerId = String(req.body?.providerId || active.providerId);
    const model = String(req.body?.model || active.model);
    if (providerId !== active.providerId || model !== active.model) return res.status(409).json({ success: false, error: 'Model changed. Reload settings before selecting context.' });
    if (req.body?.accountId && req.body.accountId !== active.contextAccountId) return res.status(409).json({ success: false, error: 'Account changed. Reload context settings.' });
    const models = await Promise.race([getProvider().listModels(), new Promise<any[]>(resolve => setTimeout(() => resolve([]), 1800))]);
    const info = selectModelInfoForContextProfile(models, model);
    if (info) rememberProviderContextMetadata(providerId, info, current, active.contextAccountId);
    const profile = resolveModelContextProfile(providerId, model, info, current, active.contextAccountId);
    const selection = validateContextSelection(req.body, profile);
    const accountId = active.contextAccountId || 'default';
    const session = { ...(current.session || {}), contextSelections: { ...(current.session?.contextSelections || {}), [`${providerId}/${model}/${accountId}`]: selection } };
    cm.updateConfig({ session } as any);
    const selected = resolveModelContextProfile(providerId, model, undefined, { ...current, session }, accountId);
    res.json({ success: true, contextProfile: selected, contextBudget: buildContextBudget(selected, session) });
  } catch (err: any) {
    res.status(400).json({ success: false, error: err.message || 'Invalid context selection' });
  }
});

router.get('/api/settings/session', async (_req, res) => {
  const cfg = (getConfig().getConfig() as any).session || {};
  const d = getSessionDefaults();
  let contextProfile = resolveActiveModelContextProfile();
  try {
    const provider = getProvider();
    const models = await Promise.race([
      provider.listModels(),
      new Promise<any[]>((resolve) => setTimeout(() => resolve([]), 1800)),
    ]);
    const modelInfo = selectModelInfoForContextProfile(models, contextProfile.model);
    if (modelInfo) { rememberProviderContextMetadata(contextProfile.providerId, modelInfo, undefined, contextProfile.contextAccountId); contextProfile = resolveActiveModelContextProfile(modelInfo); }
  } catch {
    // Keep settings fast and available even when provider metadata endpoints are offline.
  }
  const contextBudget = buildContextBudget(contextProfile, cfg);
  const autoSettleStatus = getAutoSettleStatus();
  res.json({
    success: true,
    session: {
      maxMessages: toBoundedInt(cfg.maxMessages, 20, 500, d.maxMessages),
      compactionThreshold: resolveCompactionThreshold(cfg.compactionThreshold, cfg.compactionThresholdMode),
      effectiveCompactionThreshold: contextBudget.compactionTriggerTokens / contextProfile.contextWindowTokens,
      memoryFlushThreshold: toBoundedFloat(cfg.memoryFlushThreshold, 0.5, 0.98, d.memoryFlushThreshold),
      compactionMinMessages: toBoundedInt(cfg.compactionMinMessages ?? cfg.rollingCompactionMessageCount, 2, 120, d.compactionMinMessages),
      rollingCompactionEnabled: cfg.rollingCompactionEnabled !== false,
      rollingCompactionMessageCount: toBoundedInt(cfg.rollingCompactionMessageCount, 10, 120, d.rollingCompactionMessageCount),
      rollingCompactionToolTurns: toBoundedInt(cfg.rollingCompactionToolTurns, 1, 12, d.rollingCompactionToolTurns),
      rollingCompactionSummaryMaxWords: toBoundedInt(cfg.rollingCompactionSummaryMaxWords, 80, 1500, d.rollingCompactionSummaryMaxWords),
      rollingCompactionModel: String(cfg.rollingCompactionModel || '').trim(),
      busyComposerMode: cfg.busyComposerMode === 'steer' ? 'steer' : 'queue',
      mainChatGoals: mergeMainChatGoalRouting(cfg.mainChatGoals, {}),
      autoSettle: autoSettleStatus.settings,
      contextProfile,
      contextBudget,
      autoSettleLastRun: autoSettleStatus.lastRun,
    },
  });
});

router.post('/api/settings/session', async (req, res) => {
  try {
    const cm = getConfig();
    const current = cm.getConfig() as any;
    const existing = (current.session || {}) as Record<string, any>;
    const d = getSessionDefaults();
    const body = req.body || {};

    const nextSession: Record<string, any> = {
      ...existing,
      maxMessages: toBoundedInt(body.maxMessages ?? existing.maxMessages, 20, 500, d.maxMessages),
      compactionThreshold: resolveCompactionThreshold(body.compactionThreshold ?? existing.compactionThreshold, body.compactionThresholdMode ?? existing.compactionThresholdMode),
      compactionThresholdMode: body.compactionThresholdMode ?? existing.compactionThresholdMode,
      memoryFlushThreshold: toBoundedFloat(body.memoryFlushThreshold ?? existing.memoryFlushThreshold, 0.5, 0.98, d.memoryFlushThreshold),
      compactionMinMessages: toBoundedInt(
        body.compactionMinMessages ?? existing.compactionMinMessages ?? body.rollingCompactionMessageCount ?? existing.rollingCompactionMessageCount,
        2,
        80,
        d.compactionMinMessages,
      ),
      rollingCompactionEnabled: body.rollingCompactionEnabled !== undefined
        ? !!body.rollingCompactionEnabled
        : (existing.rollingCompactionEnabled !== false),
      rollingCompactionMessageCount: toBoundedInt(
        body.rollingCompactionMessageCount ?? existing.rollingCompactionMessageCount,
        10,
        120,
        d.rollingCompactionMessageCount,
      ),
      rollingCompactionToolTurns: toBoundedInt(
        body.rollingCompactionToolTurns ?? existing.rollingCompactionToolTurns,
        1,
        12,
        d.rollingCompactionToolTurns,
      ),
      rollingCompactionSummaryMaxWords: toBoundedInt(
        body.rollingCompactionSummaryMaxWords ?? existing.rollingCompactionSummaryMaxWords,
        120,
        1500,
        d.rollingCompactionSummaryMaxWords,
      ),
      rollingCompactionModel: String(body.rollingCompactionModel ?? existing.rollingCompactionModel ?? '').trim(),
      busyComposerMode: body.busyComposerMode === undefined
        ? (existing.busyComposerMode === 'steer' ? 'steer' : 'queue')
        : (body.busyComposerMode === 'steer' ? 'steer' : 'queue'),
      mainChatGoals: mergeMainChatGoalRouting(body.mainChatGoals, existing.mainChatGoals),
    };

    let autoSettleRun: any = null;
    const autoSettleInput = body.autoSettle && typeof body.autoSettle === 'object'
      ? body.autoSettle
      : body;
    if (hasAutoSettleInput(autoSettleInput)) {
      const resolved = resolveAutoSettleUpdate(autoSettleInput);
      Object.assign(nextSession, resolved.persisted);
      cm.updateConfig({ session: nextSession } as any);
      if (resolved.applyExisting && resolved.immediateCutoffAt !== null) {
        autoSettleRun = await runAutoSettleSweep({
          reason: 'settings_apply_existing',
          cutoffAtOverride: resolved.immediateCutoffAt,
          maxBatches: 10,
        });
      }
    } else {
      cm.updateConfig({ session: nextSession } as any);
    }

    res.json({ success: true, session: nextSession, autoSettle: getAutoSettleClientSettings(), autoSettleRun });
  } catch (err: any) {
    if (err instanceof AutoSettleSettingsError) {
      res.status(err.statusCode).json({ success: false, error: err.message });
      return;
    }
    res.status(500).json({ success: false, error: err.message || 'Failed to save session settings' });
  }
});

router.get('/api/settings/auto-settle/status', (_req, res) => {
  res.json({ success: true, ...getAutoSettleStatus() });
});

router.post('/api/settings/auto-settle/preview', async (req, res) => {
  try {
    const input = req.body?.autoSettle;
    let settingsOverride: any = undefined;
    let cutoffAtOverride: number | undefined = undefined;
    if (hasAutoSettleInput(input)) {
      const resolved = resolveAutoSettleUpdate(input);
      settingsOverride = resolved.settings;
      if (resolved.applyExisting && resolved.immediateCutoffAt !== null) cutoffAtOverride = resolved.immediateCutoffAt;
    }
    const summary = await runAutoSettleSweep({
      dryRun: true,
      reason: 'settings_preview',
      settingsOverride,
      cutoffAtOverride,
      maxBatches: 10,
    });
    res.json({ success: true, summary });
  } catch (err: any) {
    if (err instanceof AutoSettleSettingsError) {
      res.status(err.statusCode).json({ success: false, error: err.message });
      return;
    }
    res.status(500).json({ success: false, error: err?.message || 'Failed to preview auto-settle' });
  }
});
router.get('/api/settings/model', (_req, res) => {
  const cfg = getConfig().getConfig();
  res.json({
    primary: cfg.models.primary,
    roles: cfg.models.roles,
    ollama_endpoint: (cfg as any).ollama?.endpoint || 'http://localhost:11434',
  });
});

router.post('/api/settings/model', (req, res) => {
  const { primary, roles, ollama_endpoint, provider, model } = req.body;
  const cm = getConfig();
  const current = cm.getConfig();

  // Provider+model switch from Telegram /model command (or web UI)
  if (provider && model) {
    cm.updateConfig(mainChatRoutePatch(current, { provider, model }) as any);
    resetProvider();
    res.json({ success: true, provider, model });
    return;
  }

  if (primary || roles) {
    cm.updateConfig({
      models: {
        primary: primary || current.models.primary,
        roles: { ...current.models.roles, ...(roles || {}) },
      }
    });
  }
  if (ollama_endpoint) {
    cm.updateConfig({
      ollama: { ...(current as any).ollama, endpoint: ollama_endpoint }
    } as any);
  }
  res.json({ success: true, model: getConfig().getConfig().models.primary });
});

// Fetch available Ollama models (proxies Ollama /api/tags)
router.get('/api/ollama/models', async (_req, res) => {
  try {
    const ollamaEndpoint = (getConfig().getConfig() as any).ollama?.endpoint || 'http://localhost:11434';
    const response = await fetch(`${ollamaEndpoint}/api/tags`);
    if (!response.ok) { res.json({ success: false, models: [], error: `Ollama returned ${response.status}` }); return; }
    const data = await response.json() as any;
    const models = (data.models || []).map((m: any) => ({
      name: m.name,
      size: m.size,
      parameter_size: m.details?.parameter_size || '',
      family: m.details?.family || '',
      modified_at: m.modified_at,
    }));
    res.json({ success: true, models });
  } catch (err: any) {
    res.json({ success: false, models: [], error: err.message });
  }
});

// ─── Agent Model Defaults API ─────────────────────────────────────────────────

const AGENT_MODEL_DEFAULT_KEYS = [
  'main_chat',
  'proposal_executor_high_risk',
  'proposal_executor_low_risk',
  'manager',
  'team_manager',
  'subagent',
  'team_subagent',
  'background_spawn',
  // Per-role-type subagent defaults
  'subagent_planner',
  'subagent_orchestrator',
  'subagent_researcher',
  'subagent_analyst',
  'subagent_builder',
  'subagent_operator',
  'subagent_verifier',
  'switch_model_low',
  'switch_model_medium',
  'coordinator',
] as const;

type AgentModelDefaultKey = typeof AGENT_MODEL_DEFAULT_KEYS[number];
type AgentModelDefaultTemplate = {
  id: string;
  name: string;
  defaults: Record<string, string>;
  reasoning: Record<string, string>;
  speed: Record<string, 'standard' | 'fast'>;
  accounts: Record<string, string>;
  created_at: string;
  updated_at: string;
};

function splitProviderModel(value: unknown): { provider: string; model: string } {
  const raw = String(value || '').trim();
  const slash = raw.indexOf('/');
  return slash > 0
    ? { provider: raw.slice(0, slash), model: raw.slice(slash + 1) }
    : { provider: '', model: raw };
}

function normalizeAgentModelReasoning(raw: any, defaults: any): Record<string, string> {
  const normalized: Record<string, string> = {};
  const source = raw && typeof raw === 'object' ? raw : {};
  const models = normalizeAgentModelDefaults(defaults || {});
  for (const key of AGENT_MODEL_DEFAULT_KEYS) {
    const value = source[key];
    if (typeof value !== 'string' || !value.trim() || !models[key]) continue;
    const { provider, model } = splitProviderModel(models[key]);
    const effort = normalizeReasoningEffort(provider, model, value);
    if (effort) normalized[key] = effort;
  }
  return normalized;
}

function normalizeAgentModelAccounts(raw: any, defaults: any): Record<string, string> {
  const normalized: Record<string, string> = {};
  const source = raw && typeof raw === 'object' ? raw : {};
  const models = normalizeAgentModelDefaults(defaults || {});
  for (const key of AGENT_MODEL_DEFAULT_KEYS) {
    const value = typeof source[key] === 'string' ? source[key].trim() : '';
    if (value && models[key] && value.length <= 256) normalized[key] = value;
  }
  return normalized;
}

function normalizeAgentModelSpeed(raw: any, defaults: any): Record<string, 'standard' | 'fast'> {
  const normalized: Record<string, 'standard' | 'fast'> = {};
  const source = raw && typeof raw === 'object' ? raw : {};
  const models = normalizeAgentModelDefaults(defaults || {});
  for (const key of AGENT_MODEL_DEFAULT_KEYS) {
    if (String(source[key] || '').trim().toLowerCase() !== 'fast' || !models[key]) continue;
    const { provider, model } = splitProviderModel(models[key]);
    if (normalizeSpeed(provider, model, source[key]) === 'fast') normalized[key] = 'fast';
  }
  return normalized;
}

function normalizeVoiceAgentDefault(raw: any): { provider: string; voice: string } {
  const provider = String(raw?.provider || '').trim();
  const voice = String(raw?.voice || '').trim();
  const allowed = new Set(['openai_codex', 'openai_realtime', 'xai']);
  if (!allowed.has(provider)) return { provider: '', voice: '' };
  return { provider, voice: /^[a-zA-Z0-9._:-]{1,80}$/.test(voice) ? voice : '' };
}

function validateAgentModelReasoning(raw: any, defaults: any): string | null {
  if (!raw || typeof raw !== 'object') return null;
  const models = normalizeAgentModelDefaults(defaults || {});
  for (const key of AGENT_MODEL_DEFAULT_KEYS) {
    const value = typeof raw[key] === 'string' ? raw[key].trim() : '';
    if (!value) continue;
    if (!models[key]) return `Reasoning for "${key}" requires a provider/model default.`;
    const { provider, model } = splitProviderModel(models[key]);
    if (!normalizeReasoningEffort(provider, model, value)) {
      return `Reasoning effort "${value}" is not supported by ${models[key]} for "${key}".`;
    }
  }
  return null;
}

function normalizeAgentModelDefaults(raw: any): Record<string, string> {
  const normalized: Record<string, string> = {};
  const source = raw && typeof raw === 'object' ? raw : {};
  for (const key of AGENT_MODEL_DEFAULT_KEYS) {
    const val = source[key];
    if (typeof val === 'string' && val.trim()) normalized[key] = val.trim();
  }
  return normalized;
}

function mainChatRoutePatchForDefaults(config: any, defaults: Record<string, string>, reasoning: Record<string, string>, explicitMainReasoning = false, accounts: Record<string, string> = {}): Record<string, any> {
  const parsed = parseMainChatRoute(defaults.main_chat);
  // A template/default without a main_chat slot is allowed; it must not alter
  // the live route. When present, it is the one deliberate route switch.
  if (!parsed) return {};
  const effort = String(reasoning.main_chat || '').trim();
  // mainChatRoutePatch rebuilds agent_model_defaults/agent_model_default_reasoning
  // from the config it is given. Callers spread this patch AFTER the freshly
  // normalized defaults, so passing the pre-save config silently reverted every
  // other key (e.g. switch_model_low) to its old value while still reporting
  // success. Seed it with the defaults being saved.
  const nextConfig = { ...(config || {}), agent_model_defaults: defaults, agent_model_default_reasoning: reasoning };
  return mainChatRoutePatch(nextConfig, {
    ...parsed,
    ...(effort || explicitMainReasoning ? { reasoningEffort: effort } : {}),
    ...(accounts.main_chat ? { accountId: accounts.main_chat } : {}),
  });
}

function slugTemplateId(name: string): string {
  const base = String(name || 'template')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'template';
  return `${base}-${Date.now().toString(36)}`;
}

function normalizeAgentModelTemplates(raw: any): AgentModelDefaultTemplate[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const now = new Date().toISOString();
  const templates: AgentModelDefaultTemplate[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const name = String(item.name || '').trim();
    if (!name) continue;
    let id = String(item.id || '').trim() || slugTemplateId(name);
    if (seen.has(id)) id = slugTemplateId(name);
    seen.add(id);
    templates.push({
      id,
      name,
      defaults: normalizeAgentModelDefaults(item.defaults || {}),
      reasoning: normalizeAgentModelReasoning(item.reasoning || {}, item.defaults || {}),
      speed: normalizeAgentModelSpeed(item.speed || {}, item.defaults || {}),
      accounts: normalizeAgentModelAccounts(item.accounts || {}, item.defaults || {}),
      created_at: String(item.created_at || now),
      updated_at: String(item.updated_at || item.created_at || now),
    });
  }
  return templates;
}

function findTemplateIndex(templates: AgentModelDefaultTemplate[], idOrName: string): number {
  const key = String(idOrName || '').trim();
  if (!key) return -1;
  const lower = key.toLowerCase();
  return templates.findIndex((template) => template.id === key || template.name.toLowerCase() === lower);
}

function readTemplateDefaultsFromBody(body: any, currentDefaults: any): Record<string, string> {
  if (body?.defaults && typeof body.defaults === 'object') return normalizeAgentModelDefaults(body.defaults);
  const direct: Record<AgentModelDefaultKey, string> = {} as any;
  let hasDirect = false;
  for (const key of AGENT_MODEL_DEFAULT_KEYS) {
    if (typeof body?.[key] === 'string') {
      direct[key] = body[key];
      hasDirect = true;
    }
  }
  return hasDirect ? normalizeAgentModelDefaults(direct) : normalizeAgentModelDefaults(currentDefaults || {});
}

function readTemplateReasoningFromBody(body: any, defaults: any, currentReasoning: any): Record<string, string> {
  if (body?.reasoning && typeof body.reasoning === 'object') {
    return normalizeAgentModelReasoning(body.reasoning, defaults);
  }
  return normalizeAgentModelReasoning(currentReasoning || {}, defaults);
}

function readTemplateAccountsFromBody(body: any, defaults: any, currentAccounts: any): Record<string, string> {
  if (body?.accounts && typeof body.accounts === 'object') return normalizeAgentModelAccounts(body.accounts, defaults);
  return normalizeAgentModelAccounts(currentAccounts || {}, defaults);
}

function readTemplateSpeedFromBody(body: any, defaults: any, currentSpeed: any): Record<string, 'standard' | 'fast'> {
  if (body?.speed && typeof body.speed === 'object') return normalizeAgentModelSpeed(body.speed, defaults);
  return normalizeAgentModelSpeed(currentSpeed || {}, defaults);
}

// GET /api/settings/agent-model-defaults
// Returns the stored per-type defaults and the per-agent overrides for reference.
router.get('/api/settings/agent-model-defaults', (_req, res) => {
  const cfg = getConfig().getConfig() as any;
  res.json({
    success: true,
    defaults: normalizeAgentModelDefaults(cfg.agent_model_defaults || {}),
    reasoning: normalizeAgentModelReasoning(cfg.agent_model_default_reasoning || {}, cfg.agent_model_defaults || {}),
    speed: normalizeAgentModelSpeed(cfg.agent_model_default_speed || {}, cfg.agent_model_defaults || {}),
    accounts: normalizeAgentModelAccounts(cfg.agent_model_default_accounts || {}, cfg.agent_model_defaults || {}),
    voiceAgent: normalizeVoiceAgentDefault(cfg?.voice?.agent || {}),
    templates: normalizeAgentModelTemplates(cfg.agent_model_default_templates || []),
    activeTemplateId: cfg.active_agent_model_default_template || '',
    defaultTemplateId: cfg.default_agent_model_template || '',
    agents: (cfg.agents || []).map((a: any) => ({
      id:    a.id,
      name:  a.name,
      model: a.model || null,
      reasoning_effort: a.reasoning_effort || null,
    })),
  });
});

// POST /api/settings/agent-model-defaults
// Merges supplied fields into the stored defaults. Send only the keys you want to change.
// Send an empty string for a key to clear that default.
router.post('/api/settings/agent-model-defaults', (req, res) => {
  const cm = getConfig();
  const current = cm.getConfig() as any;
  const incoming = req.body || {};
  const existing = current.agent_model_defaults || {};
  const patch: Record<string, string> = {};
  for (const key of AGENT_MODEL_DEFAULT_KEYS) {
    if (typeof incoming[key] === 'string') {
      const val = incoming[key].trim();
      // Empty string clears the key; non-empty sets it
      if (val) {
        patch[key] = val;
      } else {
        // explicitly clear — omit from merged object
        patch[key] = '';
      }
    }
  }
  // Merge: existing + patch (empty-string values are excluded from final object)
  const merged: Record<string, string> = { ...existing };
  for (const [k, v] of Object.entries(patch)) {
    if (v) merged[k] = v;
    else delete merged[k];
  }
  const normalizedDefaults = normalizeAgentModelDefaults(merged);
  const reasoningError = validateAgentModelReasoning(incoming.reasoning, normalizedDefaults);
  if (reasoningError) {
    res.status(400).json({ success: false, error: reasoningError });
    return;
  }
  const reasoningSource = incoming.reasoning && typeof incoming.reasoning === 'object'
    ? { ...(current.agent_model_default_reasoning || {}), ...incoming.reasoning }
    : (current.agent_model_default_reasoning || {});
  const normalizedReasoning = normalizeAgentModelReasoning(reasoningSource, normalizedDefaults);
  const speedSource: Record<string, unknown> = { ...(current.agent_model_default_speed || {}) };
  if (incoming.speed && typeof incoming.speed === 'object') {
    for (const key of AGENT_MODEL_DEFAULT_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(incoming.speed, key)) continue;
      if (String(incoming.speed[key] || '').trim().toLowerCase() === 'fast') speedSource[key] = 'fast';
      else delete speedSource[key];
    }
  }
  const normalizedSpeed = normalizeAgentModelSpeed(speedSource, normalizedDefaults);
  const accountsSource = incoming.accounts && typeof incoming.accounts === 'object'
    ? incoming.accounts
    : (current.agent_model_default_accounts || {});
  const normalizedAccounts = normalizeAgentModelAccounts(accountsSource, normalizedDefaults);
  const voiceAgent = Object.prototype.hasOwnProperty.call(incoming, 'voiceAgent')
    ? normalizeVoiceAgentDefault(incoming.voiceAgent)
    : normalizeVoiceAgentDefault(current?.voice?.agent || {});
  // A pinned startup template is the durable source of truth. Keep it in sync
  // with direct Settings/API/tool edits; otherwise startup would reapply a
  // stale snapshot and silently undo the values that were just saved.
  const templates = normalizeAgentModelTemplates(current.agent_model_default_templates || []);
  const defaultTemplateIdx = findTemplateIndex(templates, current.default_agent_model_template || '');
  if (defaultTemplateIdx >= 0) {
    templates[defaultTemplateIdx] = {
      ...templates[defaultTemplateIdx],
      defaults: normalizedDefaults,
      reasoning: normalizedReasoning,
      accounts: normalizedAccounts,
      updated_at: new Date().toISOString(),
    };
  }
  cm.updateConfig({
    agent_model_defaults: normalizedDefaults,
    agent_model_default_reasoning: normalizedReasoning,
    agent_model_default_speed: normalizedSpeed,
    agent_model_default_accounts: normalizedAccounts,
    voice: { ...(current.voice || {}), agent: voiceAgent },
    ...(defaultTemplateIdx >= 0 ? {
      agent_model_default_templates: templates,
      active_agent_model_default_template: templates[defaultTemplateIdx].id,
    } : {}),
    ...mainChatRoutePatchForDefaults(current, normalizedDefaults, normalizedReasoning, Object.prototype.hasOwnProperty.call(incoming.reasoning || {}, 'main_chat'), normalizedAccounts),
  } as any);
  if (normalizedDefaults.main_chat) resetProvider();
  res.json({ success: true, defaults: normalizedDefaults, reasoning: normalizedReasoning, speed: normalizedSpeed, accounts: normalizedAccounts, voiceAgent });
});

// GET /api/settings/agent-model-default-templates
// List saved named snapshots of agent_model_defaults.
router.get('/api/settings/agent-model-default-templates', (_req, res) => {
  const cfg = getConfig().getConfig() as any;
  res.json({
    success: true,
    templates: normalizeAgentModelTemplates(cfg.agent_model_default_templates || []),
    activeTemplateId: cfg.active_agent_model_default_template || '',
    defaultTemplateId: cfg.default_agent_model_template || '',
    currentDefaults: normalizeAgentModelDefaults(cfg.agent_model_defaults || {}),
    currentReasoning: normalizeAgentModelReasoning(cfg.agent_model_default_reasoning || {}, cfg.agent_model_defaults || {}),
    currentSpeed: normalizeAgentModelSpeed(cfg.agent_model_default_speed || {}, cfg.agent_model_defaults || {}),
    currentAccounts: normalizeAgentModelAccounts(cfg.agent_model_default_accounts || {}, cfg.agent_model_defaults || {}),
  });
});

// POST /api/settings/agent-model-default-templates
// Create or update a named template. Omit defaults to snapshot current defaults.
router.post('/api/settings/agent-model-default-templates', (req, res) => {
  const cm = getConfig();
  const current = cm.getConfig() as any;
  const body = req.body || {};
  const name = String(body.name || '').trim();
  if (!name) {
    res.status(400).json({ success: false, error: 'Template name is required' });
    return;
  }

  const templates = normalizeAgentModelTemplates(current.agent_model_default_templates || []);
  const id = String(body.id || '').trim();
  const idx = id ? findTemplateIndex(templates, id) : findTemplateIndex(templates, name);
  const now = new Date().toISOString();
  const defaults = readTemplateDefaultsFromBody(body, current.agent_model_defaults || {});
  const reasoning = readTemplateReasoningFromBody(body, defaults, current.agent_model_default_reasoning || {});
  const speed = readTemplateSpeedFromBody(body, defaults, current.agent_model_default_speed || {});
  const accounts = readTemplateAccountsFromBody(body, defaults, current.agent_model_default_accounts || {});
  const reasoningError = validateAgentModelReasoning(body.reasoning, defaults);
  if (reasoningError) {
    res.status(400).json({ success: false, error: reasoningError });
    return;
  }
  let template: AgentModelDefaultTemplate;

  if (idx >= 0) {
    template = {
      ...templates[idx],
      name,
      defaults,
      reasoning,
      speed,
      accounts,
      updated_at: now,
    };
    templates[idx] = template;
  } else {
    template = {
      id: id || slugTemplateId(name),
      name,
      defaults,
      reasoning,
      speed,
      accounts,
      created_at: now,
      updated_at: now,
    };
    templates.push(template);
  }

  const isStartupDefault = current.default_agent_model_template
    && findTemplateIndex([template], current.default_agent_model_template) === 0;
  cm.updateConfig({
    agent_model_default_templates: templates,
    ...(isStartupDefault ? {
      agent_model_defaults: defaults,
      agent_model_default_reasoning: reasoning,
      agent_model_default_speed: speed,
      agent_model_default_accounts: accounts,
      active_agent_model_default_template: template.id,
    } : {}),
    ...(isStartupDefault ? mainChatRoutePatchForDefaults(current, defaults, reasoning, false, accounts) : {}),
  } as any);
  if (isStartupDefault && defaults.main_chat) resetProvider();
  res.json({ success: true, template, templates });
});

// PATCH /api/settings/agent-model-default-templates/:id
// Rename or replace a template's defaults.
router.patch('/api/settings/agent-model-default-templates/:id', (req, res) => {
  const cm = getConfig();
  const current = cm.getConfig() as any;
  const templates = normalizeAgentModelTemplates(current.agent_model_default_templates || []);
  const idx = findTemplateIndex(templates, req.params.id);
  if (idx < 0) {
    res.status(404).json({ success: false, error: `Template "${req.params.id}" not found` });
    return;
  }

  const body = req.body || {};
  const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : templates[idx].name;
  const defaults = (body.defaults && typeof body.defaults === 'object') || AGENT_MODEL_DEFAULT_KEYS.some((key) => typeof body[key] === 'string')
    ? readTemplateDefaultsFromBody(body, templates[idx].defaults)
    : templates[idx].defaults;
  const reasoning = readTemplateReasoningFromBody(body, defaults, templates[idx].reasoning || {});
  const speed = readTemplateSpeedFromBody(body, defaults, templates[idx].speed || {});
  const accounts = readTemplateAccountsFromBody(body, defaults, templates[idx].accounts || {});
  const reasoningError = validateAgentModelReasoning(body.reasoning, defaults);
  if (reasoningError) {
    res.status(400).json({ success: false, error: reasoningError });
    return;
  }
  const template = {
    ...templates[idx],
    name,
    defaults,
    reasoning,
    speed,
    accounts,
    updated_at: new Date().toISOString(),
  };
  templates[idx] = template;
  const isStartupDefault = current.default_agent_model_template
    && findTemplateIndex([template], current.default_agent_model_template) === 0;
  cm.updateConfig({
    agent_model_default_templates: templates,
    ...(isStartupDefault ? {
      agent_model_defaults: defaults,
      agent_model_default_reasoning: reasoning,
      agent_model_default_speed: speed,
      agent_model_default_accounts: accounts,
      active_agent_model_default_template: template.id,
    } : {}),
    ...(isStartupDefault ? mainChatRoutePatchForDefaults(current, defaults, reasoning, false, accounts) : {}),
  } as any);
  if (isStartupDefault && defaults.main_chat) resetProvider();
  res.json({ success: true, template, templates });
});

// POST /api/settings/agent-model-default-templates/:id/apply
// Replace current defaults with the selected template snapshot.
router.post('/api/settings/agent-model-default-templates/:id/apply', (req, res) => {
  const cm = getConfig();
  const current = cm.getConfig() as any;
  const templates = normalizeAgentModelTemplates(current.agent_model_default_templates || []);
  const idx = findTemplateIndex(templates, req.params.id);
  if (idx < 0) {
    res.status(404).json({ success: false, error: `Template "${req.params.id}" not found` });
    return;
  }
  const template = templates[idx];
  const defaults = normalizeAgentModelDefaults(template.defaults);
  const reasoning = normalizeAgentModelReasoning(template.reasoning, template.defaults);
  const speed = normalizeAgentModelSpeed(template.speed, template.defaults);
  const accounts = normalizeAgentModelAccounts(template.accounts, template.defaults);
  cm.updateConfig({
    agent_model_defaults: defaults,
    agent_model_default_reasoning: reasoning,
    agent_model_default_speed: speed,
    agent_model_default_accounts: accounts,
    active_agent_model_default_template: template.id,
    // Applying/selecting a template is a durable selection. Without updating
    // this pointer, the next gateway start can restore a different old template.
    default_agent_model_template: template.id,
    ...mainChatRoutePatchForDefaults(current, defaults, reasoning, false, accounts),
  } as any);
  if (defaults.main_chat) resetProvider();
  res.json({
    success: true,
    template,
    defaults: (cm.getConfig() as any).agent_model_defaults || {},
    reasoning: (cm.getConfig() as any).agent_model_default_reasoning || {},
    speed: (cm.getConfig() as any).agent_model_default_speed || {},
    accounts: (cm.getConfig() as any).agent_model_default_accounts || {},
    activeTemplateId: template.id,
    defaultTemplateId: template.id,
  });
});

// POST /api/settings/agent-model-default-templates/:id/set-default
// Mark a template as the startup default AND apply it to the live agent_model_defaults.
// On server start, the default template is always re-applied so the config stays consistent.
router.post('/api/settings/agent-model-default-templates/:id/set-default', (req, res) => {
  const cm = getConfig();
  const current = cm.getConfig() as any;
  const templates = normalizeAgentModelTemplates(current.agent_model_default_templates || []);
  const idx = findTemplateIndex(templates, req.params.id);
  if (idx < 0) {
    res.status(404).json({ success: false, error: `Template "${req.params.id}" not found` });
    return;
  }
  const template = templates[idx];
  const defaults = normalizeAgentModelDefaults(template.defaults);
  const reasoning = normalizeAgentModelReasoning(template.reasoning, template.defaults);
  const speed = normalizeAgentModelSpeed(template.speed, template.defaults);
  const accounts = normalizeAgentModelAccounts(template.accounts, template.defaults);
  cm.updateConfig({
    agent_model_defaults: defaults,
    agent_model_default_reasoning: reasoning,
    agent_model_default_speed: speed,
    agent_model_default_accounts: accounts,
    active_agent_model_default_template: template.id,
    default_agent_model_template: template.id,
    ...mainChatRoutePatchForDefaults(current, defaults, reasoning, false, accounts),
  } as any);
  if (defaults.main_chat) resetProvider();
  res.json({
    success: true,
    template,
    defaults: (cm.getConfig() as any).agent_model_defaults || {},
    reasoning: (cm.getConfig() as any).agent_model_default_reasoning || {},
    speed: (cm.getConfig() as any).agent_model_default_speed || {},
    activeTemplateId: template.id,
    defaultTemplateId: template.id,
  });
});

// DELETE /api/settings/agent-model-default-templates/:id
router.delete('/api/settings/agent-model-default-templates/:id', (req, res) => {
  const cm = getConfig();
  const current = cm.getConfig() as any;
  const templates = normalizeAgentModelTemplates(current.agent_model_default_templates || []);
  const idx = findTemplateIndex(templates, req.params.id);
  if (idx < 0) {
    res.status(404).json({ success: false, error: `Template "${req.params.id}" not found` });
    return;
  }
  const [removed] = templates.splice(idx, 1);
  const nextActive = current.active_agent_model_default_template === removed.id ? '' : current.active_agent_model_default_template || '';
  const nextDefault = current.default_agent_model_template === removed.id ? '' : current.default_agent_model_template || '';
  cm.updateConfig({
    agent_model_default_templates: templates,
    active_agent_model_default_template: nextActive,
    default_agent_model_template: nextDefault,
  } as any);
  res.json({ success: true, removed, templates, activeTemplateId: nextActive, defaultTemplateId: nextDefault });
});

// PATCH /api/agents/:id/model
// Update a specific agent definition's model override.
// Send { model: "" } to clear the override (agent falls back to type default or primary).
router.patch('/api/agents/:id/model', (req, res) => {
  const agentId = req.params.id;
  const hasModel = typeof req.body?.model === 'string';
  const model = hasModel ? req.body.model.trim() : '';
  const hasReasoning = typeof req.body?.reasoning_effort === 'string' || typeof req.body?.reasoning === 'string';
  const requestedReasoning = String(req.body?.reasoning_effort ?? req.body?.reasoning ?? '').trim();
  if (!agentId) {
    res.status(400).json({ success: false, error: 'agent id required' });
    return;
  }
  const cm = getConfig();
  const current = cm.getConfig() as any;
  const agents: any[] = Array.isArray(current.agents) ? [...current.agents] : [];
  const idx = agents.findIndex((a: any) => a.id === agentId);
  if (idx === -1) {
    res.status(404).json({ success: false, error: `Agent "${agentId}" not found` });
    return;
  }
  if (hasModel && model) {
    agents[idx] = { ...agents[idx], model };
  } else if (hasModel) {
    // Empty string = clear override so it falls back to type defaults
    const { model: _removed, ...rest } = agents[idx];
    agents[idx] = rest;
  }
  if (hasReasoning) {
    const activeModel = model || agents[idx].model || resolveConfiguredAgentModel(current, agents[idx], {
      isManager: agents[idx].isTeamManager === true,
      isTeamMember: agents[idx].isTeamMember === true,
      fallbackToPrimary: true,
    }).model || '';
    const { provider, model: modelName } = splitProviderModel(activeModel);
    const effort = normalizeReasoningEffort(provider, modelName, requestedReasoning);
    if (requestedReasoning && !effort) {
      res.status(400).json({
        success: false,
        error: `Reasoning effort "${requestedReasoning}" is not supported by ${activeModel || 'the selected model'}`,
      });
      return;
    }
    if (effort) agents[idx] = { ...agents[idx], reasoning_effort: effort };
    else {
      const { reasoning_effort: _removedReasoning, ...rest } = agents[idx];
      agents[idx] = rest;
    }
  }
  cm.updateConfig({ agents } as any);
  broadcastWS({ type: 'agents_updated', source: 'agent_model_update', agentId });
  res.json({ success: true, agent: agents[idx] });
});

// ─── System Stats API ───────────────────────────────────────────────────────────

import * as osModule from 'os';
import { readSystemCpuPercent } from '../core/system-cpu';

router.get('/api/system-stats', async (_req, res) => {
  const totalMem = osModule.totalmem();
  const freeMem = osModule.freemem();
  const usedMem = totalMem - freeMem;
  const memPercent = (usedMem / totalMem) * 100;
  const cpuPercent = readSystemCpuPercent();
  const rss = process.memoryUsage().rss;

  // Check if Ollama is reachable
  let ollamaRunning = false;
  let ollamaMemMb = 0;
  let ollamaCount = 0;
  try {
    const ollamaEndpoint = (getConfig().getConfig() as any).ollama?.endpoint || 'http://localhost:11434';
    const r = await fetch(`${ollamaEndpoint}/api/tags`, { signal: AbortSignal.timeout(500) });
    if (r.ok) {
      ollamaRunning = true;
      const data = await r.json() as any;
      ollamaCount = (data.models || []).length;
    }
  } catch {}

  // GPU stats — use the cached detector (probed once at startup, never calls
  // nvidia-smi again). On non-NVIDIA systems this is instant and silent.
  const gpuInfo = detectGpu();
  let gpuStats = { available: false, gpu_util_percent: 0, vram_used_percent: 0, vram_used_gb: 0, vram_total_gb: 0, name: '' };
  if (gpuInfo.nvidiaAvailable) {
    // Re-query utilization metrics only when NVIDIA is confirmed present.
    // This is the *only* place nvidia-smi runs at runtime; startup detection
    // already verified the GPU exists so this call is guaranteed to succeed.
    try {
      const { execSync } = await import('child_process');
      const smiOut = execSync(
        'nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits',
        { timeout: 700, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
      const parts = smiOut.trim().split(',').map((s: string) => s.trim());
      if (parts.length >= 4) {
        const vramUsedMb = Number(parts[2]);
        const vramTotalMb = Number(parts[3]);
        gpuStats = {
          available: true,
          name: parts[0],
          gpu_util_percent: Number(parts[1]),
          vram_used_percent: vramTotalMb > 0 ? (vramUsedMb / vramTotalMb) * 100 : 0,
          vram_used_gb: vramUsedMb / 1024,
          vram_total_gb: vramTotalMb / 1024,
        };
      }
    } catch { /* nvidia-smi already confirmed working at startup; ignore transient errors */ }
  } else if (gpuInfo.amdAvailable) {
    gpuStats = { available: true, gpu_util_percent: 0, vram_used_percent: 0, vram_used_gb: 0, vram_total_gb: 0, name: gpuInfo.name ?? 'AMD GPU' };
  } else if (gpuInfo.appleSilicon) {
    gpuStats = { available: true, gpu_util_percent: 0, vram_used_percent: 0, vram_used_gb: 0, vram_total_gb: 0, name: gpuInfo.name ?? 'Apple Silicon' };
  }

  res.json({
    system: {
      cpu_percent: cpuPercent,
      memory_percent: memPercent,
      memory_used_gb: usedMem / (1024 ** 3),
      memory_total_gb: totalMem / (1024 ** 3),
    },
    gpu: gpuStats,
    ollama_process: { running: ollamaRunning, process_count: ollamaCount, total_memory_mb: ollamaMemMb },
    gateway_process: { rss_mb: rss / (1024 * 1024) },
    active_provider: (getConfig().getConfig() as any).llm?.provider || 'ollama',
    active_model: (() => { const c = getConfig().getConfig() as any; const p = c.llm?.provider || 'ollama'; return c.llm?.providers?.[p]?.model || c.models?.primary || 'unknown'; })(),
    timestamp: new Date().toISOString(),
  });
});

// Track agent mode per-session (simplified)
let useAgentMode = false;

// ─── Approvals API ───────────────────────────────────────────────────────────
// SECURITY: All approval endpoints require gateway auth. Approvals are the
// confirmation gate before the agent executes irreversible actions — an
// unauthenticated bypass here is a critical vulnerability.

// ─── Gateway Auth Middleware ──────────────────────────────────────────────────
// CRIT-03 / CRIT-01 fix: protects approval, memory-confirm, and open-path
// endpoints from unauthenticated access.
//
// Auth strategy (in priority order):
//   1. Bearer token in Authorization header  →  Authorization: Bearer <token>
//   2. X-Gateway-Token header                →  X-Gateway-Token: <token>
//   3. Localhost bypass (127.0.0.1 / ::1)    →  always trusted when no token configured
//
// Token is read from config at request time so it takes effect immediately
// after a config save without requiring a gateway restart.

router.get('/api/approvals', requireGatewayAuth, (req, res) => {
  const queue = getApprovalQueue();
  const status = String(req.query.status || 'pending').trim().toLowerCase();
  const taskId = String(req.query.taskId || '').trim();
  const sessionId = String(req.query.sessionId || '').trim();
  const approvals = (status === 'all'
    ? queue.listAll()
    : queue.listAll().filter((record) => record.status === status))
    .filter((record) => !taskId || String(record.taskId || '') === taskId)
    .filter((record) => !sessionId || String(record.sessionId || '') === sessionId)
    .map((record) => ({
      ...record,
      command: String(record.toolArgs?.command || ''),
      oneShot: record.approvalKind === 'elevated_command'
        || record.approvalKind === 'dev_source_edit'
        || record.approvalKind === 'dev_apply_live'
        || record.approvalKind === 'final_action',
      scopedAction: record.commandPermissionCandidate?.action || '',
      scopedTarget: record.commandPermissionCandidate?.targetDisplay || '',
      commandBoundary: record.commandPermissionCandidate ? {
        scope: record.commandPermissionCandidate.boundaryScope || 'workspace',
        reason: record.commandPermissionCandidate.boundaryReason || '',
        externalPaths: record.commandPermissionCandidate.externalPaths || [],
        environmentChanges: record.commandPermissionCandidate.environmentChanges || [],
        packageManager: record.commandPermissionCandidate.packageManager || '',
        requiresExplicitApproval: record.commandPermissionCandidate.requiresExplicitApproval === true,
        requiresAdmin: record.commandPermissionCandidate.requiresAdmin === true,
      } : record.approvalKind === 'elevated_command' ? {
        scope: 'admin_required',
        reason: 'This exact command will run through the installed administrator broker after one-shot approval. Broker setup may require UAC once.',
        externalPaths: [],
        environmentChanges: [],
        packageManager: '',
        requiresExplicitApproval: true,
        requiresAdmin: true,
      } : undefined,
      sourceSessionId: record.sessionId,
    }));
  res.json({ approvals });
});

function resolveApprovalRequest(req: any, res: any, decision: 'approved' | 'rejected' | undefined, resolvedBy: string) {
  const VALID_DECISIONS = ['approved', 'rejected'];
  const VALID_GRANT_SCOPES = ['session', 'always'];
  const requestedDecision = decision || req.body?.decision;
  if (!requestedDecision || !VALID_DECISIONS.includes(requestedDecision)) {
    res.status(400).json({ success: false, error: `decision must be one of: ${VALID_DECISIONS.join(', ')}` });
    return;
  }
  const grantScopeRaw = String(req.body?.grantScope || req.body?.permissionScope || '').trim().toLowerCase();
  const grantScope = VALID_GRANT_SCOPES.includes(grantScopeRaw) ? grantScopeRaw as CommandPermissionScope : '';
  if (grantScopeRaw && !grantScope) {
    res.status(400).json({ success: false, error: `grantScope must be one of: ${VALID_GRANT_SCOPES.join(', ')}` });
    return;
  }
  const result = resolveApprovalDecision({
    approvalId: req.params.id,
    decision: requestedDecision,
    resolvedBy,
    grantScope,
  });
  res.status(result.statusCode).json(result.statusCode === 200 ? {
    success: true,
    decision: result.decision,
    approval: result.approval,
    permissionGrant: result.permissionGrant,
    resumePrompt: result.resumePrompt,
    requiresChatResume: result.requiresChatResume,
  } : { success: false, error: result.error });
}

function approvalResolvedBy(req: any, fallback: string): string {
  const raw = String(req.body?.resolvedBy || req.body?.source || req.body?.resolutionSource || '').trim().toLowerCase();
  if (raw === 'voice' || raw === 'mobile_voice' || raw === 'voice_approval') return 'voice';
  if (raw === 'mobile') return 'mobile';
  return fallback;
}

router.get('/api/command-permissions', requireGatewayAuth, (req, res) => {
  const sessionId = String(req.query.sessionId || '').trim() || undefined;
  res.json({ grants: listCommandPermissionGrants(sessionId) });
});

router.delete('/api/command-permissions/:id', requireGatewayAuth, (req, res) => {
  const removed = revokeCommandPermissionGrant(req.params.id);
  if (!removed) {
    res.status(404).json({ success: false, error: 'Command permission not found' });
    return;
  }
  appendAuditEntry({
    actionType: 'approval_resolved',
    toolName: 'run_command',
    approvalStatus: 'rejected',
    resultSummary: `Revoked command permission ${req.params.id}`,
  });
  res.json({ success: true });
});

router.get('/api/chat/plugin-references', requireGatewayAuth, (_req, res) => {
  const { pluginGroups } = require('../chat/plugin-references') as typeof import('../chat/plugin-references');
  res.json({ plugins: [...pluginGroups().values()].map(({id,title}) => ({id,title})) });
});

router.get('/api/settings/security', requireGatewayAuth, (_req, res) => {
  const cfg = getConfig().getConfig() as any;
  const shell = cfg?.tools?.permissions?.shell || {};
  const mode = shell.approval_mode === 'lite' ? 'lite' : 'default';
  const workspaceMode = getWorkspaceToolMode(cfg);
  res.json({
    success: true,
    toolPermissionMode: mode,
    terminalPermissionMode: mode,
    workspaceToolMode: workspaceMode,
    workspaceMode,
    hardBlockedPatterns: Array.isArray(shell.blocked_patterns) ? shell.blocked_patterns : [],
    commandPermissions: listCommandPermissionGrants(),
  });
});

router.post('/api/settings/security', requireGatewayAuth, (req, res) => {
  try {
    const requestedMode = req.body?.toolPermissionMode ?? req.body?.terminalPermissionMode;
    const cm = getConfig();
    const current = cm.getConfig() as any;
    const mode = requestedMode === undefined
      ? (current?.tools?.permissions?.shell?.approval_mode === 'lite' ? 'lite' : 'default')
      : (requestedMode === 'lite' ? 'lite' : 'default');
    const requestedWorkspaceMode = req.body?.workspaceToolMode ?? req.body?.workspaceMode;
    const workspaceMode = requestedWorkspaceMode === undefined
      ? getWorkspaceToolMode(current)
      : normalizeWorkspaceToolMode(requestedWorkspaceMode);
    cm.updateConfig({
      tools: {
        ...(current.tools || {}),
        workspace_mode: workspaceMode,
        permissions: {
          ...(current.tools?.permissions || {}),
          shell: {
            ...(current.tools?.permissions?.shell || {}),
            approval_mode: mode,
          },
        },
      },
    } as any);
    appendAuditEntry({
      actionType: 'approval_resolved',
      toolName: 'settings_security',
      approvalStatus: 'auto_allowed',
      resultSummary: `Tool permission mode set to ${mode}; workspace tool mode set to ${workspaceMode}`,
    });
    res.json({ success: true, toolPermissionMode: mode, terminalPermissionMode: mode, workspaceToolMode: workspaceMode, workspaceMode });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || 'Failed to save security settings' });
  }
});

// Revision requests reject the old grant; the origin must prepare and request again.
router.post('/api/approvals/:id/content-changes', requireGatewayAuth, (req, res) => {
  const queue = getApprovalQueue();
  const approval = queue.get(req.params.id);
  if (!approval) { res.status(404).json({ success: false, error: 'Approval not found' }); return; }
  if (approval.status !== 'pending') { res.status(409).json({ success: false, error: 'Approval already resolved' }); return; }
  if (approval.approvalKind !== 'final_action' || !approval.finalAction?.contentReview) { res.status(400).json({ success: false, error: 'This request has no editable content preview' }); return; }
  const feedback = req.body?.feedback;
  if (typeof feedback !== 'string' || !feedback.trim() || feedback.length > 32000) { res.status(400).json({ success: false, error: 'Feedback must contain 1–32000 characters' }); return; }
  queue.update(approval.id, { contentReviewFeedback: feedback });
  const result = resolveApprovalDecision({ approvalId: approval.id, decision: 'rejected', resolvedBy: 'content_changes' });
  res.status(result.statusCode).json(result.statusCode === 200 ? { success: true, approval: result.approval } : { success: false, error: result.error });
});

router.patch('/api/approvals/:id', requireGatewayAuth, (req, res) => {
  try {
    const queue = getApprovalQueue();
    const approval = queue.get(req.params.id);
    if (!approval) {
      res.status(404).json({ success: false, error: 'Approval not found' });
      return;
    }
    if (approval.status !== 'pending') {
      res.status(409).json({ success: false, error: `Approval is already ${approval.status}` });
      return;
    }
    const body = req.body || {};
    const fields: Parameters<typeof queue.update>[1] = {};
    if (body.reason) fields.reason = String(body.reason);
    if (body.action) fields.action = String(body.action);
    if (body.files || body.plan) {
      fields.devSourceEdit = {} as any;
      if (Array.isArray(body.files)) (fields.devSourceEdit as any).allowedFiles = body.files.map(String);
      if (body.plan && typeof body.plan === 'object') (fields.devSourceEdit as any).plan = body.plan;
      if (Array.isArray(body.files)) {
        fields.toolArgs = { ...(approval.toolArgs || {}), files: body.files.map(String) };
      }
    }
    const updated = queue.update(req.params.id, fields);
    if (!updated) {
      res.status(500).json({ success: false, error: 'Update failed' });
      return;
    }
    const { broadcastWS } = require('../comms/broadcaster');
    try {
      broadcastWS({ type: 'approval_updated', approvalId: updated.id, approval: updated });
    } catch {}
    res.json({ success: true, approval: updated });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message || 'Failed to update approval' });
  }
});

router.post('/api/approvals/:id', requireGatewayAuth, (req, res) => {
  resolveApprovalRequest(req, res, req.body?.decision, approvalResolvedBy(req, 'web'));
});

router.post('/api/approvals/:id/approve', requireGatewayAuth, (req, res) => {
  req.body = { ...(req.body || {}), decision: 'approved' };
  resolveApprovalRequest(req, res, 'approved', approvalResolvedBy(req, 'web'));
});

router.post('/api/approvals/:id/deny', requireGatewayAuth, (req, res) => {
  req.body = { ...(req.body || {}), decision: 'rejected' };
  resolveApprovalRequest(req, res, 'rejected', approvalResolvedBy(req, 'web'));
});

// ─── Prometheus Questions API ─────────────────────────────────────────────────

router.get('/api/questions', requireGatewayAuth, (req, res) => {
  const queue = getPrometheusQuestionQueue();
  const status = String(req.query.status || 'pending').trim().toLowerCase();
  const sessionId = String(req.query.sessionId || '').trim();
  const taskId = String(req.query.taskId || '').trim();
  const questions = (status === 'all'
    ? queue.listAll()
    : queue.listAll().filter((record) => record.status === status))
    .filter((record) => !sessionId || String(record.sessionId || '') === sessionId)
    .filter((record) => !taskId || String(record.taskId || '') === taskId)
    .map(serializePrometheusQuestionForClient);
  res.json({ questions });
});

router.post('/api/questions/:id/submit', requireGatewayAuth, (req, res) => {
  const result = submitPrometheusQuestionResponse({
    questionId: req.params.id,
    answers: Array.isArray(req.body?.answers) ? req.body.answers : [],
    generalOther: String(req.body?.generalOther || req.body?.general_other || '').trim(),
    resolvedBy: 'web',
  });
  res.status(result.statusCode).json(result.statusCode === 200 ? {
    success: true,
    question: result.question ? serializePrometheusQuestionForClient(result.question) : undefined,
    resumePrompt: result.resumePrompt,
    requiresChatResume: result.requiresChatResume,
  } : { success: false, error: result.error });
});

router.post('/api/questions/:id/cancel', requireGatewayAuth, (req, res) => {
  const queue = getPrometheusQuestionQueue();
  const cancelled = queue.cancel(req.params.id, 'web');
  if (!cancelled) {
    res.status(404).json({ success: false, error: 'Pending question not found' });
    return;
  }
  try {
    const { broadcastWS } = require('../comms/broadcaster');
    broadcastWS({
      type: 'question_cancelled',
      sessionId: cancelled.sessionId,
      taskId: cancelled.taskId,
      questionId: cancelled.id,
      question: serializePrometheusQuestionForClient(cancelled),
    });
  } catch {}
  res.json({ success: true, question: serializePrometheusQuestionForClient(cancelled) });
});

// ─── Lifecycle / Restart ──────────────────────────────────────────────────────────

// The gateway never downloads, installs, pulls, or shells out for an update.
// It is only a local authenticated request broker for the trusted packaged
// Electron main process. The preflight intentionally refuses to cross an
// active runtime or an un-drained persistence queue.
router.get('/api/lifecycle/update', requireGatewayAuth, (_req, res) => {
  res.json({
    ok: true,
    status: readCanonicalUpdateStatus(CONFIG_DIR_PATH, {
      supported: process.env.PROMETHEUS_ELECTRON_MANAGED === '1'
        && process.env.PROMETHEUS_PUBLIC_BUILD === '1',
      currentVersion: String(process.env.PROMETHEUS_VERSION || '0.0.0'),
    }),
    preflight: getUpdatePreflight(),
  });
});

router.post('/api/lifecycle/update', requireGatewayAuth, async (req, res) => {
  const action = String(req.body?.action || 'check').trim().toLowerCase();
  if (action !== 'check' && action !== 'apply') {
    res.status(400).json({ ok: false, error: 'Use update action check or apply.' });
    return;
  }
  if (action === 'apply' && req.body?.confirm !== true) {
    res.status(400).json({ ok: false, error: 'Explicit confirmation is required before installing an update.' });
    return;
  }

  let preflight = getUpdatePreflight();
  if (action === 'apply' && preflight.activeOperations > 0) {
    res.status(409).json({
      ok: false,
      error: 'Update is blocked until active work and persistence writes have drained.',
      code: 'preflight_blocked',
      preflight,
    });
    return;
  }

  // Flush queues before the request is handed to Electron. This does not
  // cancel active work; active work was rejected above and the Electron main
  // process performs a second strict preflight at install time.
  if (action === 'apply') {
    try {
      flushAllSessions();
      await Promise.all([flushPendingSessionWrites(), flushPendingChatAuditWrites()]);
    } catch {
      res.status(500).json({ ok: false, error: 'Prometheus could not flush durable state safely; no update was queued.', code: 'persistence_flush_failed' });
      return;
    }
    preflight = getUpdatePreflight();
    if (!preflight.ready) {
      res.status(409).json({
        ok: false,
        error: 'Update is blocked until durable Prometheus writes have drained.',
        code: 'preflight_blocked',
        preflight,
      });
      return;
    }
  }

  const stateRoots = collectUserStateRoots(
    getUpdateStateRoot(),
    getConfig().getConfig(),
  );
  const queued = requestCanonicalUpdate(CONFIG_DIR_PATH, {
    action,
    source: String(req.body?.source || 'gateway').slice(0, 64),
    confirmed: req.body?.confirm === true,
    stateRoots,
  });
  if (!queued.ok) {
    res.status(queued.code === 'busy' ? 409 : 503).json({ ok: false, error: queued.message, code: queued.code });
    return;
  }

  if (action === 'check') {
    const status = await waitForCanonicalUpdateStatus(CONFIG_DIR_PATH, queued.request.requestId, 4500);
    res.json({ ok: true, accepted: true, requestId: queued.request.requestId, status, preflight });
    return;
  }

  res.status(202).json({
    ok: true,
    accepted: true,
    requestId: queued.request.requestId,
    message: 'Safe update accepted. Prometheus will verify, back up state, drain, install, relaunch, and validate before reporting success.',
    preflight,
  });
});

router.post('/api/lifecycle/restart', requireGatewayAuth, (req, res) => {
  const rebuild = req.body?.rebuild === true;
  const requestedSessionId = String(
    req.body?.previousSessionId
      || req.body?.sessionId
      || req.headers['x-prometheus-session-id']
      || req.headers['x-session-id']
      || '',
  ).trim();
  const origin = req.body?.origin && typeof req.body.origin === 'object' ? req.body.origin : {};
  const rawChannel = String(origin.channel || req.body?.originChannel || '').trim().toLowerCase();
  const originChannel = rawChannel === 'mobile'
    || rawChannel === 'web'
    || rawChannel === 'telegram'
    || rawChannel === 'discord'
    || rawChannel === 'whatsapp'
    ? rawChannel as any
    : requestedSessionId.startsWith('mobile_') || requestedSessionId === 'mobile_default' || !!req.headers['x-pairing-token'] ? 'mobile'
      : requestedSessionId.startsWith('telegram_') ? 'telegram'
        : requestedSessionId ? 'web'
          : 'unknown';
  const lastMainSessionId = String(getLastMainSessionId?.() || '').trim();
  let previousSessionId = requestedSessionId
    || lastMainSessionId
    || (originChannel === 'mobile' ? 'mobile_default' : undefined);
  // `mobile_default` is the mobile client's throwaway New Chat draft. It must
  // never own durable restart history. Current clients promote the draft
  // before calling this route; this server-side rotation protects older or
  // reconnecting clients that still submit the legacy id.
  if (previousSessionId === 'mobile_default') {
    previousSessionId = `mobile_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 6)}`;
    touchSession(previousSessionId, { channel: 'mobile', title: 'Mobile restart' });
    flushSession(previousSessionId);
  }
  res.json({
    ok: true,
    rebuild,
    sessionId: previousSessionId,
    message: rebuild ? 'Full rebuild + restart initiated.' : 'Quick restart initiated.',
  });
  setTimeout(async () => {
    try {
      const restartContext = {
        reason: 'manual' as const,
        timestamp: Date.now(),
        previousSessionId,
        originChannel,
        title: originChannel === 'mobile' ? 'Mobile quick restart' : 'Manual gateway restart',
        summary: previousSessionId
          ? `Manual restart requested from ${originChannel} session ${previousSessionId}.`
          : `Manual restart requested from ${originChannel}.`,
      };
      // require(), not import(): under tsx import() loads a hookless second lifecycle instance.
      const lifecycle = require('../lifecycle') as typeof import('../lifecycle');
      const outcome = rebuild
        ? (await lifecycle.buildAndRestart(restartContext)).restartOutcome
        : await lifecycle.gracefulRestart(restartContext);
      if (lifecycle.restartLeftProcessServing(outcome)) {
        console.warn(`[lifecycle] Manual restart did not take effect (${outcome}); this gateway is still serving.`);
      }
    } catch (e) {
      console.error('[lifecycle] restart error:', e);
    }
  }, 300);
});

// ─── Memory API (stub) ───────────────────────────────────────────────────────────

router.post('/api/memory/confirm', requireGatewayAuth, (req, res) => {
  // Memory persistence stub — can be wired to ChromaDB/vector store
  // SECURITY: req.body is user/agent-supplied content — never log it raw.
  // scrubSecrets runs inside sanitizeToolLog before any write.
  import('../../security/log-scrubber').then(({ log, sanitizeToolLog }: any) => {
    log.info('[Memory]', sanitizeToolLog('confirm', req.body));
  }).catch(() => {});
  res.json({ ok: true });
});

// Open a file path in the OS file explorer
// SECURITY: This endpoint uses execFile() (not exec()) so the path is passed
// as an argument, not interpolated into a shell string. The path is also
// validated to be inside the workspace before execution.
router.post('/api/open-path', requireGatewayAuth, async (req, res) => {
  const fp = (req.body?.path || '') as string;
  if (!fp) { res.status(400).json({ ok: false, error: 'Path required' }); return; }

  // Resolve and validate against workspace, config dir, and configured
  // file allowlist so Settings > Security governs explorer access too.
  const resolvedFp = path.resolve(fp);
  const workspacePath = getConfig().getWorkspacePath();
  const configDirPath = getConfig().getConfigDir();
  const cfg = getConfig().getConfig() as any;
  const allowedPaths = Array.isArray(cfg?.tools?.permissions?.files?.allowed_paths)
    ? cfg.tools.permissions.files.allowed_paths
    : [];
  const isInWorkspace = isPathInside(workspacePath, resolvedFp);
  const isInConfigDir = isPathInside(configDirPath, resolvedFp);
  const isInAllowedPath = allowedPaths.some((allowed: string) => isPathInside(allowed, resolvedFp));
  if (!isInWorkspace && !isInConfigDir && !isInAllowedPath) {
    res.status(403).json({ ok: false, error: 'Path is outside allowed directories' });
    return;
  }

  try {
    const { execFile } = await import('child_process');
    // execFile passes args as a list — no shell interpolation possible
    if (process.platform === 'win32') {
      execFile('explorer.exe', [resolvedFp]);
    } else if (process.platform === 'darwin') {
      execFile('open', [resolvedFp]);
    } else {
      execFile('xdg-open', [resolvedFp]);
    }
    res.json({ ok: true });
  } catch (err: any) { res.status(500).json({ ok: false, error: err.message }); }
});

// ─── Provider / Model Settings API ───────────────────────────────────────────
// Used by the Settings → Models tab to read/write provider config and
// trigger the OpenAI OAuth flow.

function sanitizeLLMConfig(llm: any): any {
  if (!llm || typeof llm !== 'object') return llm;
  const copy = JSON.parse(JSON.stringify(llm));
  const codexModel = copy?.providers?.openai_codex?.model;
  if (typeof codexModel === 'string' && codexModel.trim() === 'codex-davinci-002') {
    copy.providers.openai_codex.model = 'gpt-4o';
  }
  const providers = copy.providers && typeof copy.providers === 'object' ? copy.providers : {};
  for (const [providerId, providerConfig] of Object.entries(providers)) {
    if (!providerConfig || typeof providerConfig !== 'object' || Array.isArray(providerConfig)) continue;
    const model = String((providerConfig as any).model || '').trim();
    if (hasReasoningCapabilityPolicy(providerId) && typeof (providerConfig as any).reasoning_effort === 'string') {
      const effort = normalizeReasoningEffort(providerId, model, (providerConfig as any).reasoning_effort);
      if (effort) (providerConfig as any).reasoning_effort = effort;
      else delete (providerConfig as any).reasoning_effort;
    }
    const hasSpeedSetting = Object.prototype.hasOwnProperty.call(providerConfig, 'speed')
      || Object.prototype.hasOwnProperty.call(providerConfig, 'fast_mode');
    if (hasReasoningCapabilityPolicy(providerId) && hasSpeedSetting) {
      const configuredSpeed = String((providerConfig as any).speed || '').trim()
        || ((providerConfig as any).fast_mode === true ? 'fast' : 'standard');
      (providerConfig as any).speed = normalizeSpeed(providerId, model, configuredSpeed);
      delete (providerConfig as any).fast_mode;
    }
  }
  return copy;
}

function isMaskedSecretValue(value: any): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return trimmed === '••••••••' || /^[•]+$/.test(trimmed);
}

function preserveMaskedProviderSecrets(nextLlm: any, currentLlm: any): any {
  if (!nextLlm || typeof nextLlm !== 'object') return nextLlm;
  const out = JSON.parse(JSON.stringify(nextLlm));
  const nextProviders = out.providers || {};
  const currentProviders = (currentLlm && currentLlm.providers) || {};

  const secretPaths = listProviderSecretFieldPaths();

  for (const [providerId, field] of secretPaths) {
    const nextVal = nextProviders?.[providerId]?.[field];
    if (!isMaskedSecretValue(nextVal)) continue;
    const currentVal = currentProviders?.[providerId]?.[field];
    if (typeof currentVal === 'string') {
      out.providers = out.providers || {};
      out.providers[providerId] = out.providers[providerId] || {};
      out.providers[providerId][field] = currentVal;
    } else {
      delete out.providers?.[providerId]?.[field];
    }
  }

  const nextProvidersObj = out.providers || {};
  for (const [providerId, providerCfg] of Object.entries(nextProvidersObj)) {
    const nextAccounts = (providerCfg as any)?.accounts;
    const currentAccounts = currentProviders?.[providerId]?.accounts;
    if (!nextAccounts || typeof nextAccounts !== 'object' || Array.isArray(nextAccounts)) continue;
    for (const [accountId, account] of Object.entries(nextAccounts)) {
      if (!account || typeof account !== 'object' || Array.isArray(account)) continue;
      const nextVal = (account as any).api_key;
      if (!isMaskedSecretValue(nextVal)) continue;
      const currentVal = currentAccounts?.[accountId]?.api_key;
      if (typeof currentVal === 'string') {
        (account as any).api_key = currentVal;
      } else {
        delete (account as any).api_key;
      }
    }
  }

  return out;
}

function mergeProviderConfigs(currentProviders: any, nextProviders: any): any {
  const out: Record<string, any> = { ...(currentProviders || {}) };
  const incoming = nextProviders && typeof nextProviders === 'object' ? nextProviders : {};
  for (const [providerId, providerConfig] of Object.entries(incoming)) {
    if (providerConfig && typeof providerConfig === 'object' && !Array.isArray(providerConfig)) {
      const currentProvider = out[providerId] && typeof out[providerId] === 'object' && !Array.isArray(out[providerId])
        ? out[providerId]
        : {};
      const merged: any = {
        ...currentProvider,
        ...(providerConfig as any),
      };
      // Accounts are additive: a Settings surface loaded before an account was
      // added elsewhere (e.g. an API key added from the phone) must not drop it
      // on Save. Removals go through /provider-accounts/remove + tombstones
      // (dropRemovedAccounts), never through omission.
      const accounts = mergeProviderAccountMaps(currentProvider.accounts, (providerConfig as any).accounts);
      if (accounts) merged.accounts = accounts;
      out[providerId] = merged;
    } else {
      out[providerId] = providerConfig;
    }
  }
  return out;
}

// HIGH-02 fix: redact all api_key / token fields before sending to the UI.
// Vault references ("vault:...") and env references ("env:...") are also masked
// so neither the vault key name nor the env var name leaks to the browser.
const SENSITIVE_KEY_PATTERNS = /api[_-]?key|apikey|token|secret|password|passwd|credential/i;

function redactConfigForUI(obj: any, depth = 0): any {
  if (depth > 8 || obj === null || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(v => redactConfigForUI(v, depth + 1));
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (SENSITIVE_KEY_PATTERNS.test(k) && typeof v === 'string' && v.length > 0) {
      out[k] = '••••••••';
    } else {
      out[k] = redactConfigForUI(v, depth + 1);
    }
  }
  return out;
}

// GET /api/settings/provider  — return active provider config (keys redacted)
router.get('/api/settings/provider', (_req, res) => {
  const raw = getConfig().getConfig() as any;
  const llmRaw = raw.llm || {
    provider: 'ollama',
    providers: { ollama: { endpoint: raw.ollama?.endpoint || 'http://localhost:11434', model: raw.models?.primary || 'qwen3:4b' } },
  };
  const llm = redactConfigForUI(normalizeLLMAccounts(sanitizeLLMConfig(llmRaw)));
  res.json({ success: true, llm });
});

// POST /api/settings/provider  — update provider config
router.post('/api/settings/provider', (req, res) => {
  try {
    // Normalize pasted keys BEFORE the vault migration so a key copied with
    // quotes/line breaks, or pasted after the "••••••••" mask, is never stored verbatim.
    const llmIncoming = migrateAccountSecretsToVault(normalizeLLMAccounts(sanitizeLLMConfig(normalizeLlmApiKeys(req.body?.llm))));
    if (!llmIncoming?.provider) { res.status(400).json({ success: false, error: 'Missing llm.provider' }); return; }
    const configManager = getConfig();
    const current = (configManager.getConfig() as any).llm || {};
    const llm = preserveMaskedProviderSecrets(llmIncoming, current);
    const mergedLlm = preferConnectedCodexAccount(preserveLiveMainChatRoute(configManager.getConfig(), dropRemovedAccounts({
      ...current,
      ...llm,
      providers: mergeProviderConfigs(current.providers || {}, llm.providers || {}),
    }, current)));
    const activeModel = String(mergedLlm?.providers?.[mergedLlm.provider]?.model || '').trim();
    const legacyOllamaEndpoint = String(mergedLlm?.providers?.ollama?.endpoint || '').trim();
    const legacyModelSync = activeModel
      ? {
          models: {
            ...((configManager.getConfig() as any).models || {}),
            primary: activeModel,
            roles: { manager: activeModel, executor: activeModel, verifier: activeModel },
          },
        }
      : {};
    const legacyOllamaSync = legacyOllamaEndpoint
      ? {
          ollama: {
            ...((configManager.getConfig() as any).ollama || {}),
            endpoint: legacyOllamaEndpoint,
          },
        }
      : {};
    configManager.updateConfig({ llm: mergedLlm, ...legacyModelSync, ...legacyOllamaSync } as any);
    resetProvider();
    refreshXAITools();
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// The Settings UI lists accounts from the normalized shape (legacy configs get
// a synthesized "default" account). Plan against that same shape so
// rename/default/remove work on every row the user can see. Pure: secrets are
// moved to the vault only when a plan is actually persisted (persistedLlm),
// so dryRun and rejected requests have no side effects.
function configWithNormalizedAccounts(config: any): any {
  return { ...config, llm: normalizeLLMAccounts(config?.llm || {}) };
}

function persistedLlm(llm: any): any {
  return migrateAccountSecretsToVault(llm);
}

// updateConfig deep-merges in the canonical (desktop app) storage layout, so a
// deleted account or role mapping would survive the merge. Removal replaces
// whole sections on the live config object instead (both layouts return it).
function replaceConfigSections(configManager: ReturnType<typeof getConfig>, sections: Record<string, any>): void {
  const live = configManager.getConfig() as any;
  for (const [key, value] of Object.entries(sections)) live[key] = value;
  configManager.saveConfig();
}

// POST /api/settings/provider-accounts/remove — remove one account (dryRun previews affected agent roles)
router.post('/api/settings/provider-accounts/remove', (req, res) => {
  try {
    const providerId = String(req.body?.providerId || '').trim();
    const accountId = String(req.body?.accountId || '').trim();
    const configManager = getConfig();
    const plan = planRemoveProviderAccount(configWithNormalizedAccounts(configManager.getConfig()), providerId, accountId);
    if (!plan.ok) { res.status(400).json({ success: false, error: plan.error }); return; }
    if (req.body?.dryRun === true) {
      res.json({ success: true, dryRun: true, affectedRoles: plan.affectedRoles, nextDefaultAccountId: plan.nextDefaultAccountId });
      return;
    }
    replaceConfigSections(configManager, {
      llm: persistedLlm(plan.nextConfigPatch.llm),
      agent_model_default_accounts: plan.nextConfigPatch.agent_model_default_accounts,
    });
    // Clear only this account's credentials. accountId is validated non-empty
    // above, so clearTokens never receives undefined (which targets the
    // unscoped/default token).
    let credentialsCleared = true;
    try {
      if (providerId === 'anthropic') anthropicClearTokens(CONFIG_DIR_PATH, accountId);
      else if (providerId === 'openai_codex') clearTokens(CONFIG_DIR_PATH, accountId);
      else if (providerId === 'xai') clearXAITokens(CONFIG_DIR_PATH, accountId);
    } catch (err: any) {
      credentialsCleared = false;
      console.warn(`[settings] account remove: token clear failed for ${providerId}/${accountId}: ${err?.message || err}`);
    }
    try {
      getVault(getConfig().getConfigDir()).delete(providerAccountVaultKey(providerId, accountId), 'settings:account-remove');
    } catch (err: any) {
      credentialsCleared = false;
      console.warn(`[settings] account remove: vault key delete failed for ${providerId}/${accountId}: ${err?.message || err}`);
    }
    // Legacy credentials that only the removed "default" account used.
    if (plan.legacyCredentials.providerApiKey) {
      try {
        getVault(getConfig().getConfigDir()).delete(`llm.${providerId}.api_key`, 'settings:account-remove-legacy');
      } catch (err: any) {
        credentialsCleared = false;
        console.warn(`[settings] account remove: legacy provider key delete failed for ${providerId}: ${err?.message || err}`);
      }
    }
    if (plan.legacyCredentials.unscopedOAuth) {
      try {
        clearTokens(CONFIG_DIR_PATH);
      } catch (err: any) {
        credentialsCleared = false;
        console.warn(`[settings] account remove: legacy Codex token clear failed: ${err?.message || err}`);
      }
    }
    resetProvider();
    invalidateProviderStatusCache();
    res.json({ success: true, affectedRoles: plan.affectedRoles, nextDefaultAccountId: plan.nextDefaultAccountId, credentialsCleared });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/settings/provider-accounts/update — rename and/or make an account the default
router.post('/api/settings/provider-accounts/update', (req, res) => {
  try {
    const providerId = String(req.body?.providerId || '').trim();
    const accountId = String(req.body?.accountId || '').trim();
    const patch: { label?: string; makeDefault?: boolean } = {};
    if (req.body?.label !== undefined) patch.label = String(req.body.label);
    if (req.body?.makeDefault === true) patch.makeDefault = true;
    const configManager = getConfig();
    const plan = planUpdateProviderAccount(configWithNormalizedAccounts(configManager.getConfig()), providerId, accountId, patch);
    if (!plan.ok || !plan.nextConfigPatch) { res.status(400).json({ success: false, error: plan.error || 'Update failed' }); return; }
    configManager.updateConfig({ llm: persistedLlm(plan.nextConfigPatch.llm) } as any);
    resetProvider();
    invalidateProviderStatusCache();
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});
// POST /api/settings/bulk  — save the main Settings modal in one atomic-ish
// config update. The UI previously fired six POSTs in parallel; every route
// rewrote config.json, so whichever response finished last could clobber parts
// of the others and each fetch had its own retry/timeout path.
router.post('/api/settings/bulk', async (req, res) => {
  try {
    const body = req.body || {};
    const configManager = getConfig();
    const current = configManager.getConfig() as any;
    const updates: Record<string, any> = {};
    let autoSettleUpdate: ReturnType<typeof resolveAutoSettleUpdate> | null = null;

    if (body.paths) {
      const workspacePath = typeof body.paths.workspace_path === 'string' ? body.paths.workspace_path.trim() : '';
      const normalizedAllowed = Array.from(new Set(
        [
          ...((Array.isArray(body.paths.allowed_paths) ? body.paths.allowed_paths : []).map((p: any) => String(p || '').trim()).filter(Boolean)),
          ...(workspacePath ? [workspacePath] : []),
        ].map((p) => path.resolve(p)),
      ));
      const normalizedBlocked = Array.from(new Set(
        (Array.isArray(body.paths.blocked_paths) ? body.paths.blocked_paths : [])
          .map((p: any) => String(p || '').trim())
          .filter(Boolean)
          .map((p: string) => path.resolve(p)),
      ));
      updates.tools = {
        ...current.tools,
        permissions: {
          ...current.tools?.permissions,
          files: {
            ...(current.tools?.permissions?.files || {}),
            allowed_paths: normalizedAllowed,
            blocked_paths: normalizedBlocked,
          },
        },
      };
      if (workspacePath) {
        try { fs.mkdirSync(workspacePath, { recursive: true }); } catch {}
        updates.workspace = { ...(current.workspace || {}), path: workspacePath };
      }
    }

    if (body.search) {
      const { preferred_provider, search_rigor, tinyfish_api_key, tavily_api_key, google_api_key, google_cx, brave_api_key } = body.search;
      const isNew = (v: any) => v !== undefined && v !== '' && v !== '••••••••';
      updates.search = {
        ...((current.search || {})),
        ...(preferred_provider !== undefined && { preferred_provider }),
        ...(search_rigor !== undefined && { search_rigor }),
        ...(isNew(tinyfish_api_key) && { tinyfish_api_key }),
        ...(isNew(tavily_api_key) && { tavily_api_key }),
        ...(isNew(google_api_key) && { google_api_key }),
        ...(google_cx !== undefined && { google_cx }),
        ...(isNew(brave_api_key) && { brave_api_key }),
        ...pickExtraSearchFields(body.search),
      };
    }

    if (body.model) {
      const primary = body.model.primary || current.models?.primary;
      updates.models = {
        primary,
        roles: { ...(current.models?.roles || {}), ...(body.model.roles || {}) },
      };
      if (body.model.ollama_endpoint) {
        updates.ollama = { ...(current.ollama || {}), endpoint: body.model.ollama_endpoint };
      }
    }

    let providerChanged = false;
    if (body.llm) {
      const llmIncoming = migrateAccountSecretsToVault(normalizeLLMAccounts(sanitizeLLMConfig(body.llm)));
      if (!llmIncoming?.provider) { res.status(400).json({ success: false, error: 'Missing llm.provider' }); return; }
      const currentLlm = current.llm || {};
      const llm = preserveMaskedProviderSecrets(llmIncoming, currentLlm);
      const mergedLlm = preferConnectedCodexAccount(preserveLiveMainChatRoute(current, {
        ...currentLlm,
        ...llm,
        providers: mergeProviderConfigs(currentLlm.providers || {}, llm.providers || {}),
      }));
      updates.llm = mergedLlm;
      const activeModel = String(mergedLlm?.providers?.[mergedLlm.provider]?.model || '').trim();
      const legacyOllamaEndpoint = String(mergedLlm?.providers?.ollama?.endpoint || '').trim();
      if (activeModel) {
        updates.models = {
          ...((updates.models || current.models || {})),
          primary: activeModel,
          roles: { manager: activeModel, executor: activeModel, verifier: activeModel },
        };
      }
      if (legacyOllamaEndpoint) {
        updates.ollama = { ...((updates.ollama || current.ollama || {})), endpoint: legacyOllamaEndpoint };
      }
      providerChanged = true;
    }

    if (body.session) {
      const existing = (current.session || {}) as Record<string, any>;
      const d = getSessionDefaults();
      const s = body.session;
      updates.session = {
        ...existing,
        maxMessages: toBoundedInt(s.maxMessages ?? existing.maxMessages, 20, 500, d.maxMessages),
        compactionThreshold: resolveCompactionThreshold(s.compactionThreshold ?? existing.compactionThreshold, s.compactionThresholdMode ?? existing.compactionThresholdMode),
        compactionThresholdMode: s.compactionThresholdMode ?? existing.compactionThresholdMode,
        memoryFlushThreshold: toBoundedFloat(s.memoryFlushThreshold ?? existing.memoryFlushThreshold, 0.5, 0.98, d.memoryFlushThreshold),
        compactionMinMessages: toBoundedInt(s.compactionMinMessages ?? existing.compactionMinMessages ?? s.rollingCompactionMessageCount ?? existing.rollingCompactionMessageCount, 2, 120, d.compactionMinMessages),
        rollingCompactionEnabled: s.rollingCompactionEnabled !== undefined ? !!s.rollingCompactionEnabled : (existing.rollingCompactionEnabled !== false),
        rollingCompactionMessageCount: toBoundedInt(s.rollingCompactionMessageCount ?? existing.rollingCompactionMessageCount, 10, 120, d.rollingCompactionMessageCount),
        rollingCompactionToolTurns: toBoundedInt(s.rollingCompactionToolTurns ?? existing.rollingCompactionToolTurns, 1, 12, d.rollingCompactionToolTurns),
        rollingCompactionSummaryMaxWords: toBoundedInt(s.rollingCompactionSummaryMaxWords ?? existing.rollingCompactionSummaryMaxWords, 80, 1500, d.rollingCompactionSummaryMaxWords),
        rollingCompactionModel: String(s.rollingCompactionModel ?? existing.rollingCompactionModel ?? '').trim(),
        ...(s.busyComposerMode === undefined ? {} : { busyComposerMode: s.busyComposerMode === 'steer' ? 'steer' : 'queue' }),
        mainChatGoals: mergeMainChatGoalRouting(s.mainChatGoals, existing.mainChatGoals),
      };
      const autoSettleInput = s.autoSettle && typeof s.autoSettle === 'object' ? s.autoSettle : s;
      if (hasAutoSettleInput(autoSettleInput)) {
        autoSettleUpdate = resolveAutoSettleUpdate(autoSettleInput);
        Object.assign(updates.session, autoSettleUpdate.persisted);
      }
    }

    if (body.security) {
      const mode = body.security.terminalPermissionMode === 'lite' ? 'lite' : 'default';
      const requestedWorkspaceMode = body.security.workspaceToolMode ?? body.security.workspaceMode;
      const workspaceMode = requestedWorkspaceMode === undefined
        ? getWorkspaceToolMode(current)
        : normalizeWorkspaceToolMode(requestedWorkspaceMode);
      updates.tools = {
        ...((updates.tools || current.tools || {})),
        workspace_mode: workspaceMode,
        permissions: {
          ...((updates.tools?.permissions || current.tools?.permissions || {})),
          shell: {
            ...((updates.tools?.permissions?.shell || current.tools?.permissions?.shell || {})),
            approval_mode: mode,
          },
        },
      };
    }

    configManager.updateConfig(updates as any);
    let autoSettleRun: any = null;
    if (autoSettleUpdate?.applyExisting && autoSettleUpdate.immediateCutoffAt !== null) {
      autoSettleRun = await runAutoSettleSweep({
        reason: 'settings_apply_existing',
        cutoffAtOverride: autoSettleUpdate.immediateCutoffAt,
        maxBatches: 10,
      });
    }
    if (providerChanged) resetProvider();
    if (providerChanged) refreshXAITools();
    res.json({ success: true, autoSettle: getAutoSettleClientSettings(), autoSettleRun });
  } catch (err: any) {
    if (err instanceof AutoSettleSettingsError) {
      res.status(err.statusCode).json({ success: false, error: err.message });
      return;
    }
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/models/test  — test connectivity for the active (or a given) provider
router.post('/api/models/test', async (req, res) => {
  try {
    const current = (getConfig().getConfig() as any).llm || {};
    // A masked key in a test payload means "use the stored key".
    const llmOverride = req.body?.llm
      ? preserveMaskedProviderSecrets(sanitizeLLMConfig(normalizeLlmApiKeys(req.body.llm)), current)
      : null;
    const provider = llmOverride ? buildProviderForLLM(llmOverride) : getProvider();
    const ok = await provider.testConnection();
    const models = ok ? await provider.listModels() : [];
    res.json({ success: ok, models, error: ok ? undefined : 'Could not connect' });
  } catch (err: any) {
    res.json({ success: false, models: [], error: err.message });
  }
});

// POST /api/openai/models  — verify an OpenAI API key and list its models.
// Body: { api_key?, accountId? }. A blank or masked key uses the stored key for
// the account (or the legacy top-level key). Used by Settings → OpenAI API
// "Test Connection" / "Refresh Models"; the route was missing, so both always
// reported "Connection failed" even for a valid key.
router.post('/api/openai/models', async (req, res) => {
  try {
    let apiKey = normalizePastedApiKey(String(req.body?.api_key || ''));
    if (!apiKey || isPureSecretMask(apiKey)) {
      const openaiCfg = ((getConfig().getConfig() as any).llm?.providers?.openai) || {};
      const accountId = String(req.body?.accountId || openaiCfg.defaultAccountId || '').trim();
      const accountKey = accountId ? openaiCfg.accounts?.[accountId]?.api_key : undefined;
      apiKey = String(getConfig().resolveSecret(accountKey || openaiCfg.api_key || '') || '').trim();
    }
    if (!apiKey) {
      res.json({ success: false, models: [], error: 'Paste an OpenAI API key first (starts with sk-).' });
      return;
    }
    if (apiKey.startsWith('sk-ant-')) {
      res.json({ success: false, models: [], error: 'That is an Anthropic key. Add it under Anthropic instead.' });
      return;
    }
    const endpoint = String(((getConfig().getConfig() as any).llm?.providers?.openai?.endpoint) || 'https://api.openai.com/v1').replace(/\/+$/, '');
    const response = await fetch(`${endpoint}/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      let detail = '';
      try { detail = String(((await response.json()) as any)?.error?.message || ''); } catch { /* non-JSON body */ }
      const reason = response.status === 401
        ? 'OpenAI rejected the key (401). Check that you copied the whole key and that it is not revoked.'
        : response.status === 429
          ? 'OpenAI returned 429: the key works but has no quota or credits left.'
          : `OpenAI returned ${response.status}.`;
      res.json({ success: false, models: [], error: detail ? `${reason} ${detail}`.slice(0, 400) : reason });
      return;
    }
    const data: any = await response.json();
    const models = (Array.isArray(data?.data) ? data.data : [])
      .map((m: any) => String(m?.id || '').trim())
      .filter(Boolean)
      .sort();
    res.json({ success: true, models });
  } catch (err: any) {
    res.json({ success: false, models: [], error: err?.name === 'TimeoutError' ? 'OpenAI did not respond within 15s.' : (err?.message || String(err)) });
  }
});

// GET /api/auth/openai/status  — is the user connected via OAuth?
router.get('/api/auth/openai/status', (_req, res) => {
  const configDir = CONFIG_DIR_PATH;
  const accountId = String((_req.query as any)?.accountId || '').trim();
  const connected = isConnected(configDir, accountId || undefined);
  const tokens    = connected ? loadTokens(configDir, accountId || undefined) : null;
  res.json({ connected, account_id: tokens?.account_id || null, expires_at: tokens?.expires_at || null });
});

// POST /api/auth/openai/start  — start OAuth flow, return authUrl immediately (non-blocking)
// UI opens authUrl via window.open, then polls /api/auth/openai/poll for completion
router.post('/api/auth/openai/start', (req, res) => {
  const configDir = CONFIG_DIR_PATH;
  try {
    const accountId = String(req.body?.accountId || '').trim();
    const result = startOAuthFlowBackground(configDir, accountId || undefined);
    res.json(result); // { authUrl } or { error }
  } catch (err: any) {
    res.json({ error: err.message });
  }
});

// GET /api/auth/openai/poll  — check background OAuth completion
router.get('/api/auth/openai/poll', (_req, res) => {
  try {
    res.json(pollOAuthBackground());
  } catch (err: any) {
    res.json({ done: false, error: err.message });
  }
});

// POST /api/auth/openai/manual  — manual paste fallback token exchange
router.post('/api/auth/openai/manual', async (req, res) => {
  const configDir = CONFIG_DIR_PATH;
  const redirectedUrl = String(req.body?.url || '').trim();
  const accountId = String(req.body?.accountId || '').trim();
  if (!redirectedUrl) {
    res.status(400).json({ success: false, error: 'Missing redirect URL' });
    return;
  }
  try {
    const result = await exchangeManualCodeFromPending(configDir, redirectedUrl, accountId || undefined);
    res.json(result);
  } catch (err: any) {
    res.json({ success: false, error: err.message });
  }
});

// POST /api/auth/openai/disconnect  — revoke stored tokens
router.post('/api/auth/openai/disconnect', (req, res) => {
  const configDir = CONFIG_DIR_PATH;
  const accountId = String(req.body?.accountId || '').trim();
  clearTokens(configDir, accountId || undefined);
  res.json({ success: true });
});

// xAI Grok OAuth: account/subscription auth. xAI still enforces account tier
// and quota server-side; Prometheus only stores and forwards the bearer token.
router.get('/api/auth/xai/status', (_req, res) => {
  const configDir = CONFIG_DIR_PATH;
  const accountId = String((_req.query as any)?.accountId || '').trim();
  const accountConnected = isXAIConnected(configDir, accountId || undefined);
  // Older OAuth sessions were stored under the legacy key. Treat that token
  // as the selected account's fallback, matching the media/runtime resolver.
  const legacyConnected = !accountConnected && isXAIConnected(configDir);
  const connected = accountConnected || legacyConnected;
  const tokens = connected
    ? loadXAITokens(configDir, accountConnected ? accountId || undefined : undefined)
    : null;
  const providerCfg = ((getConfig().getConfig() as any)?.llm?.providers?.xai || {}) as Record<string, any>;
  const accountCfg = accountId && providerCfg.accounts?.[accountId] ? providerCfg.accounts[accountId] : {};
  const hasApiKey = !!(getConfig().resolveSecret(accountCfg.api_key || providerCfg.api_key) || process.env.XAI_API_KEY);
  res.json({
    connected: connected || hasApiKey,
    oauthConnected: connected,
    apiKeyConnected: hasApiKey,
    expires_at: tokens?.expires_at || null,
    refresh_token_expires_at: tokens?.refresh_token_expires_at || null,
    refresh_available: !!tokens?.refresh_token,
    auth: connected ? 'oauth' : hasApiKey ? 'api_key' : 'none',
    tokenSource: connected ? 'xai_oauth' : hasApiKey ? 'xai_api_key' : undefined,
  });
});

router.post('/api/auth/xai/start', async (req, res) => {
  try {
    const accountId = String(req.body?.accountId || '').trim();
    const result = await startXAIOAuthFlowBackground(CONFIG_DIR_PATH, accountId || undefined);
    res.json(result);
  } catch (err: any) {
    res.json({ error: err.message });
  }
});

router.get('/api/auth/xai/poll', (_req, res) => {
  try {
    const result = pollXAIOAuthBackground();
    if ((result as any)?.done && (result as any)?.success) {
      setXAIAuthModeOAuth();
    }
    res.json(result);
  } catch (err: any) {
    res.json({ done: false, error: err.message });
  }
});

router.post('/api/auth/xai/manual', async (req, res) => {
  try {
    const code = String(req.body?.code || '').trim();
    const accountId = String(req.body?.accountId || '').trim();
    const result = await completeXAIOAuthWithCode(CONFIG_DIR_PATH, code, accountId || undefined);
    if (result?.success) {
      setXAIAuthModeOAuth();
    }
    res.json(result);
  } catch (err: any) {
    res.json({ success: false, error: err.message });
  }
});

router.post('/api/auth/xai/disconnect', (req, res) => {
  const accountId = String(req.body?.accountId || '').trim();
  const accountConnected = accountId ? isXAIConnected(CONFIG_DIR_PATH, accountId) : false;
  clearXAITokens(CONFIG_DIR_PATH, accountId || undefined);
  // If the selected account was using the pre-named-account legacy token,
  // disconnect must clear that fallback too or the UI would reconnect it on
  // the next refresh.
  if (accountId && !accountConnected) clearXAITokens(CONFIG_DIR_PATH);
  res.json({ success: true });
});

// Official X API OAuth 2.0 PKCE flow (xurl/Hermes-style). This is for
// api.twitter.com/2 and is intentionally separate from xAI Grok OAuth.
router.get('/api/auth/x-api/status', (_req, res) => {
  res.json({ success: true, ...getXApiOAuthStatus(CONFIG_DIR_PATH) });
});

router.post('/api/auth/x-api/credentials', (req, res, next) => requirePluginSetup(req, res, next), (req, res) => {
  if (Object.keys(req.body || {}).some(key => !['clientId', 'clientSecret', 'attemptId'].includes(key))) {
    res.status(400).json({ success: false, error: 'X_OAUTH_APP_FIELDS_REQUIRED' }); return;
  }
  try {
    if (req.body?.attemptId) nativeAppSetup(getPluginConnectRuntime().orchestrator, String(req.body.attemptId), 'x');
    const credentials = saveXApiCredentials(CONFIG_DIR_PATH, {
      clientId: req.body?.clientId,
      clientSecret: req.body?.clientSecret,

    });
    if (req.body?.attemptId) getPluginConnectRuntime().orchestrator.confirmPreparedInputSaved(String(req.body.attemptId));
    res.json({
      success: true,
      redirect_uri: credentials.redirect_uri,
      scopes: credentials.scopes,
    });
  } catch (err: any) {
    res.status(400).json({ success: false, error: 'X_OAUTH_APP_FIELDS_INVALID' });
  }
});

router.post('/api/auth/x-api/start', async (_req, res) => {
  try {
    const result = await startXApiOAuthFlowBackground(CONFIG_DIR_PATH);
    res.json(result);
  } catch (err: any) {
    res.json({ error: err.message });
  }
});

router.get('/api/auth/x-api/poll', (_req, res) => {
  try {
    const result = pollXApiOAuthBackground();
    if ((result as any)?.done) refreshXAITools();
    res.json(result);
  } catch (err: any) {
    res.json({ done: false, error: err.message });
  }
});

router.post('/api/auth/x-api/manual', async (req, res) => {
  try {
    const code = String(req.body?.code || '').trim();
    const result = await completeXApiOAuthWithCode(CONFIG_DIR_PATH, code);
    if (result?.success) refreshXAITools();
    res.json(result);
  } catch (err: any) {
    res.json({ success: false, error: err.message });
  }
});

// N2: owner-gated like the other X disconnect paths. Lifecycle tombstone is written before any token/credential mutation;
// tombstone failure returns a fixed 503 and mutates nothing.
router.post('/api/auth/x-api/disconnect', (req, res, next) => requireProtectedOwner(req, res, next), (req, res) => {
  try { setPluginCredentialState(CONFIG_DIR_PATH, 'x', true, 'disconnect'); }
  catch { res.status(503).json({ error: 'CONNECTOR_STOP_FAILED' }); return; }
  clearXApiTokens(CONFIG_DIR_PATH);
  if (req.body?.clearCredentials === true) clearXApiCredentials(CONFIG_DIR_PATH);
  refreshXAITools();
  res.json({ success: true });
});

// ─── Anthropic Auth API ──────────────────────────────────────────────────────
// Uses the setup-token flow (same as OpenClaw):
//   1. User runs `claude setup-token` in their terminal
//   2. Pastes the token here
//   3. Token is stored encrypted in the vault
//   4. Used as Bearer auth for api.anthropic.com/v1/messages

// GET /api/auth/anthropic/status  — is the user connected?
router.get('/api/auth/anthropic/status', (_req, res) => {
  const configDir = CONFIG_DIR_PATH;
  const accountId = String((_req.query as any)?.accountId || '').trim();
  const connected = anthropicIsConnected(configDir, accountId || undefined);
  const tokens    = connected ? anthropicLoadTokens(configDir, accountId || undefined) : null;
  res.json({
    connected,
    auth_type:  tokens?.auth_type || null,
    stored_at:  tokens?.stored_at || null,
    account_id: tokens?.account_id || null,
  });
});

// POST /api/auth/anthropic/setup-token  — paste a setup-token or API key
// Body: { token, accountId?, addAccount?, label? }
// An Anthropic Console API key pasted while the target account already holds a
// Claude subscription token (or with addAccount:true) is stored as its OWN
// account instead of replacing the subscription. The subscription stays the
// default and the adapter's account failover falls back to the key when the
// subscription hits its usage limit.
router.post('/api/auth/anthropic/setup-token', (req, res) => {
  const configDir = CONFIG_DIR_PATH;
  const token = normalizePastedApiKey(String(req.body?.token || ''));
  if (!token) {
    res.status(400).json({ success: false, error: 'Missing token. Paste an Anthropic API key (sk-ant-api...) or the output of `claude setup-token`.' });
    return;
  }
  try {
    const configManager = getConfig();
    const rawLlm = (configManager.getConfig() as any).llm || {};
    const rawAnthropic = rawLlm?.providers?.anthropic && typeof rawLlm.providers.anthropic === 'object' ? rawLlm.providers.anthropic : {};
    const requestedId = String(req.body?.accountId || '').trim();
    const { targetId, hasAccountsMap } = resolveAnthropicKeyTarget(rawAnthropic, requestedId);
    const isApiKey = token.startsWith('sk-ant-api');
    const existing = anthropicLoadTokens(configDir, targetId || undefined);
    const addAccount = shouldAddAnthropicKeyAccount({ isApiKey, existingAuthType: existing?.auth_type, addAccount: req.body?.addAccount === true });

    if (!addAccount) {
      res.json(anthropicStoreSetupToken(configDir, token, targetId || undefined));
      return;
    }

    const nextAnthropic = normalizeProviderAccountBlock('anthropic', { ...rawAnthropic }) || {};
    const baseLabel = String(req.body?.label || '').trim().slice(0, 60) || (isApiKey ? 'Claude API key' : 'Claude account');
    const takenLabels = new Set(Object.values<any>(nextAnthropic.accounts || {}).map((a) => String(a?.label || '').trim()));
    let label = baseLabel;
    for (let n = 2; takenLabels.has(label); n += 1) label = `${baseLabel} ${n}`;
    const newId = slugAccountId('anthropic', isApiKey ? 'api_key' : baseLabel);
    const stored = anthropicStoreSetupToken(configDir, token, newId);
    if (!stored?.success) { res.json(stored); return; }
    if (!hasAccountsMap && existing && !requestedId) {
      // Moving from one account to several: the synthesized "default" account
      // must keep resolving the subscription token from its own slot.
      const legacyDefault = String(nextAnthropic.defaultAccountId || 'default');
      if (!anthropicLoadTokens(configDir, legacyDefault)) anthropicSaveTokens(configDir, existing, legacyDefault);
    }
    nextAnthropic.accounts = {
      ...(nextAnthropic.accounts || {}),
      [newId]: { id: newId, label, authType: isApiKey ? 'api_key' : 'setup_token', status: 'connected' },
    };
    // Keep the current default (the subscription) primary.
    if (!nextAnthropic.defaultAccountId) nextAnthropic.defaultAccountId = newId;
    configManager.updateConfig({ llm: { ...rawLlm, providers: { ...(rawLlm.providers || {}), anthropic: nextAnthropic } } } as any);
    resetProvider();
    invalidateProviderStatusCache();
    res.json({
      success: true,
      accountId: newId,
      label,
      auth_type: isApiKey ? 'api_key' : 'setup_token',
      addedAsFallback: nextAnthropic.defaultAccountId !== newId,
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || String(err) });
  }
});

// ─── One-click Claude connect (drives `claude setup-token` in the background) ──
// POST /api/auth/anthropic/cli/start   → { state, authUrl? } (UI opens authUrl)
// GET  /api/auth/anthropic/cli/status  → poll until state === 'connected'
// POST /api/auth/anthropic/cli/code    → fallback: forward a pasted code
// POST /api/auth/anthropic/cli/cancel
// POST /api/auth/anthropic/cli/install → install Claude Code if missing
const anthropicCli = () => require('../../auth/anthropic-cli-connect');

router.post('/api/auth/anthropic/cli/start', (req, res) => {
  try {
    const accountId = String(req.body?.accountId || '').trim();
    res.json({ success: true, ...anthropicCli().startAnthropicCliConnect(CONFIG_DIR_PATH, accountId || undefined) });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || String(err) });
  }
});

router.get('/api/auth/anthropic/cli/status', (_req, res) => {
  try {
    res.json({ success: true, ...anthropicCli().getAnthropicCliConnectStatus(), install: anthropicCli().getClaudeInstallStatus() });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || String(err) });
  }
});

router.post('/api/auth/anthropic/cli/code', (req, res) => {
  try {
    res.json({ success: true, ...anthropicCli().submitAnthropicCliCode(String(req.body?.code || '')) });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || String(err) });
  }
});

router.post('/api/auth/anthropic/cli/cancel', (_req, res) => {
  try {
    res.json({ success: true, ...anthropicCli().cancelAnthropicCliConnect() });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || String(err) });
  }
});

router.post('/api/auth/anthropic/cli/install', (_req, res) => {
  try {
    res.json({ success: true, ...anthropicCli().installClaudeCli() });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message || String(err) });
  }
});

// POST /api/auth/anthropic/disconnect  — clear stored tokens
router.post('/api/auth/anthropic/disconnect', (req, res) => {
  const configDir = CONFIG_DIR_PATH;
  const accountId = String(req.body?.accountId || '').trim();
  anthropicClearTokens(configDir, accountId || undefined);
  res.json({ success: true });
});

// POST /api/auth/anthropic/test  — verify the stored token works
router.post('/api/auth/anthropic/test', async (req, res) => {
  const configDir = CONFIG_DIR_PATH;
  const accountId = String(req.body?.accountId || '').trim();
  try {
    const { AnthropicAdapter } = require('../../providers/anthropic-adapter');
    const adapter = new AnthropicAdapter({ configDir, accountId: accountId || undefined });
    const configuredModel = String((getConfig().getConfig() as any)?.llm?.providers?.anthropic?.model || '').trim();
    const requestedModel = String(req.body?.model || configuredModel || 'claude-haiku-4-5-20251001').trim();
    if (!/^claude-[a-z0-9-]{1,100}$/.test(requestedModel)) {
      res.status(400).json({ success: false, error: 'Invalid Claude model.' });
      return;
    }
    const variant = req.body?.variant === 'matched-skill' ? 'matched-skill' : 'plain';
    res.json(await adapter.diagnoseConnection(requestedModel, variant));
  } catch (err: any) {
    res.json({ success: false, error: err.message });
  }
});

// ─── Webhook Settings API ────────────────────────────────────────────────────

router.get('/api/settings/hooks', (_req, res) => {
  const cfg = (getConfig().getConfig() as any).hooks || {};
  res.json({
    success: true,
    hooks: {
      enabled: cfg.enabled === true,
      token: cfg.token ? '••••••••' : '',           // never return the real token
      tokenSet: !!cfg.token,
      path: cfg.path || '/hooks',
    },
  });
});

router.post('/api/settings/hooks', (req, res) => {
  try {
    const { enabled, token, path: hookPath } = req.body || {};
    const current = (getConfig().getConfig() as any).hooks || {};
    const updated = {
      enabled: enabled === true,
      // If the user sent the masked placeholder, keep the existing token
      token: token && token !== '••••••••' ? String(token).trim() : (current.token || ''),
      path: hookPath ? String(hookPath).trim() : (current.path || '/hooks'),
    };
    getConfig().updateConfig({ hooks: updated } as any);
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/api/settings/hooks/test', async (req, res) => {
  try {
    const cfg = (getConfig().getConfig() as any).hooks || {};
    if (!cfg.enabled) { res.json({ success: false, error: 'Webhooks are disabled' }); return; }
    if (!cfg.token)   { res.json({ success: false, error: 'No token configured' }); return; }
    res.json({ success: true, message: 'Webhook endpoint is active', path: cfg.path || '/hooks' });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});
