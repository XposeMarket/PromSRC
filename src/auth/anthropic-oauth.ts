/**
 * anthropic-oauth.ts
 * Handles Anthropic Claude subscription auth via the setup-token flow.
 *
 * Mirrors how OpenClaw handles Anthropic auth:
 *   - User runs `claude setup-token` from Claude Code CLI
 *   - Pastes the resulting token into Prometheus (Settings → Models → Anthropic)
 *   - Token is stored AES-256-GCM encrypted via SecretVault
 *   - Token is used as Bearer auth for api.anthropic.com/v1/messages
 *
 * The setup-token produces a long-lived OAuth token (sk-ant-oat-*)
 * that authenticates against the user's Claude Pro/Max subscription.
 *
 * Flow (same as OpenClaw):
 *   1. Run `claude setup-token` on any machine with Claude Code CLI
 *   2. Paste the token into Prometheus
 *   3. Stored as a token auth profile (no refresh needed — long-lived)
 *   4. If token expires/revoked, re-run `claude setup-token` and paste again
 *
 * Note: Anthropic setup-token auth is technical compatibility.
 * Anthropic has restricted subscription usage outside Claude Code in the past.
 * Use at your own discretion — see OpenClaw docs for current policy status.
 */

import { spawnSync } from 'child_process';
import { getVault } from '../security/vault';
import { log } from '../security/log-scrubber';
import { detectApiKeyProvider, normalizePastedApiKey } from './api-key-normalize';

// ─── Constants ──────────────────────────────────────────────────────────────────

const VAULT_KEY = 'anthropic.oauth_tokens';
const accountVaultKey = (accountId?: string): string => {
  const id = String(accountId || '').trim();
  return id ? `${VAULT_KEY}.${id}` : VAULT_KEY;
};

// Anthropic API endpoint
export const ANTHROPIC_API_BASE = 'https://api.anthropic.com';
export const ANTHROPIC_API_VERSION = '2023-06-01';

// OAuth requests behave much more reliably when we mirror Claude Code's
// header shape instead of sending only the bare oauth beta.
const OAUTH_BETA_HEADERS = [
  'claude-code-20250219',
  'oauth-2025-04-20',
  'fine-grained-tool-streaming-2025-05-14',
];
const CLAUDE_CLI_VERSION_FALLBACK = '2.1.75';
// The detected version used to be memoized for the whole gateway lifetime, so
// running `claude update` had no effect until a gateway restart and the only
// symptom was a provider 400 "claude_code_version_too_old". Re-detect on a TTL
// and immediately after that error.
const CLAUDE_CLI_VERSION_TTL_MS = 10 * 60_000;
let cachedClaudeCliVersion: string | null = null;
let cachedClaudeCliVersionAt = 0;

export function invalidateClaudeCliVersionCache(): void {
  cachedClaudeCliVersion = null;
  cachedClaudeCliVersionAt = 0;
}

/** True when a provider error says the reported Claude Code client is too old. */
export function isClaudeCodeVersionTooOldError(error: unknown): boolean {
  const text = typeof error === 'string'
    ? error
    : String((error as any)?.message || '') + ' ' + (() => { try { return JSON.stringify(error); } catch { return ''; } })();
  return /claude_code_version_too_old/i.test(text) || /Claude Code [\d.]+ does not support this model/i.test(text);
}

export function detectClaudeCliVersion(now: number = Date.now()): string {
  if (cachedClaudeCliVersion && now - cachedClaudeCliVersionAt < CLAUDE_CLI_VERSION_TTL_MS) {
    return cachedClaudeCliVersion;
  }

  for (const command of ['claude', 'claude-code']) {
    try {
      const result = spawnSync(command, ['--version'], {
        encoding: 'utf8',
        timeout: 5_000,
        windowsHide: true,
      });
      const stdout = String(result.stdout || '').trim();
      const version = stdout.split(/\s+/)[0] || '';
      if (/^\d/.test(version)) {
        cachedClaudeCliVersion = version;
        cachedClaudeCliVersionAt = now;
        return version;
      }
    } catch {
      // Fall through to the next command or the static fallback.
    }
  }

  cachedClaudeCliVersion = CLAUDE_CLI_VERSION_FALLBACK;
  cachedClaudeCliVersionAt = now;
  return cachedClaudeCliVersion;
}

// ─── Token Storage ──────────────────────────────────────────────────────────────

export interface AnthropicTokens {
  /** The setup-token (sk-ant-oat-*) — used as Bearer token */
  access_token: string;
  /** When the token was stored (Unix ms) */
  stored_at: number;
  /** Optional: account email or identifier */
  account_id?: string;
  /** Auth type: 'setup_token' or 'api_key' */
  auth_type: 'setup_token' | 'api_key';
}

// ─── Credential storage (vault-backed) ──────────────────────────────────────────

/**
 * Load Anthropic tokens from the encrypted vault.
 */
export function loadTokens(configDir: string, accountId?: string): AnthropicTokens | null {
  const vault  = getVault(configDir);
  const secret = vault.get(accountVaultKey(accountId), 'anthropic:load');
  if (!secret) return null;
  try {
    return JSON.parse(secret.expose()) as AnthropicTokens;
  } catch {
    return null;
  }
}

/** True when a token is stored for this account, without decrypting it or writing a vault GET audit entry. */
export function hasStoredTokens(configDir: string, accountId?: string): boolean {
  return getVault(configDir).has(accountVaultKey(accountId));
}

/**
 * Save Anthropic tokens to the encrypted vault.
 */
export function saveTokens(configDir: string, tokens: AnthropicTokens, accountId?: string): void {
  const vault = getVault(configDir);
  vault.set(accountVaultKey(accountId), JSON.stringify(tokens), 'anthropic:save');
  log.security('[anthropic-auth] Tokens saved to vault (type:', tokens.auth_type, ')');
}

/**
 * Clear Anthropic tokens from the vault.
 */
export function clearTokens(configDir: string, accountId?: string): void {
  getVault(configDir).delete(accountVaultKey(accountId), 'anthropic:clear');
  log.security('[anthropic-auth] Tokens cleared from vault');
}

/**
 * Check if Anthropic is connected (has valid tokens).
 */
export function isConnected(configDir: string, accountId?: string): boolean {
  return loadTokens(configDir, accountId) !== null;
}

/**
 * Get the valid access token for API calls.
 * For setup-tokens, these are long-lived — no refresh needed.
 * If the token is invalid/expired, the API will return 401 and the user
 * needs to re-run `claude setup-token` and paste a new one.
 */
export function getValidToken(configDir: string, accountId?: string): string {
  const tokens = loadTokens(configDir, accountId);
  if (!tokens) {
    throw new Error(
      'Not connected to Anthropic. Go to Settings → Models → Anthropic and paste your setup-token.\n' +
      'Run `claude setup-token` in your terminal to generate one.'
    );
  }
  return tokens.access_token;
}

/**
 * Store a setup-token from the user.
 * Validates format and saves to vault.
 */
export function storeSetupToken(
  configDir: string,
  token: string,
  accountId?: string,
  /** Auth style already verified against the API (see anthropic-key-probe). Skips the prefix check. */
  verifiedAuthType?: 'api_key' | 'setup_token',
): { success: boolean; error?: string } {
  // Quotes, line breaks, "Bearer " or "ANTHROPIC_API_KEY=" picked up while
  // copying (common on phones) are not part of the key.
  const trimmed = normalizePastedApiKey(token);

  if (!trimmed) {
    return { success: false, error: 'Token is empty.' };
  }

  // Setup tokens start with sk-ant-oat- (OAuth) or sk-ant-api- (API key)
  const isOAuthToken = trimmed.startsWith('sk-ant-oat');
  const isApiKey     = trimmed.startsWith('sk-ant-api');

  if (!verifiedAuthType && !isOAuthToken && !isApiKey) {
    const other = detectApiKeyProvider(trimmed);
    const hint = other === 'openai'
      ? ' That looks like an OpenAI key: add it under OpenAI API instead.'
      : other === 'xai'
        ? ' That looks like an xAI key: add it under xAI / Grok instead.'
        : '';
    return {
      success: false,
      error: `Invalid token format. Expected a token starting with "sk-ant-api" (Anthropic Console API key) or "sk-ant-oat" (claude setup-token).${hint}`,
    };
  }

  const tokens: AnthropicTokens = {
    access_token: trimmed,
    stored_at:    Date.now(),
    auth_type:    verifiedAuthType || (isOAuthToken ? 'setup_token' : 'api_key'),
  };

  saveTokens(configDir, tokens, accountId);
  return { success: true };
}

/**
 * Build the required headers for Anthropic API requests.
 * Handles the difference between OAuth tokens and API keys.
 */
export function buildAuthHeaders(configDir: string, accountId?: string, preloadedTokens?: AnthropicTokens | null): Record<string, string> {
  // Callers that also inspect the auth mode pass the same credential used for
  // the headers. A second vault read could otherwise disagree mid-request.
  const tokens = preloadedTokens === undefined ? loadTokens(configDir, accountId) : preloadedTokens;
  if (!tokens) throw new Error('No Anthropic credentials configured.');

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'anthropic-version': ANTHROPIC_API_VERSION,
  };

  if (tokens.auth_type === 'setup_token') {
    // OAuth tokens are routed more reliably when Prometheus mirrors the
    // Claude Code header shape instead of sending only Bearer + oauth beta.
    headers['Authorization'] = `Bearer ${tokens.access_token}`;
    headers['anthropic-beta'] = OAUTH_BETA_HEADERS.join(',');
    headers['user-agent'] = `claude-cli/${detectClaudeCliVersion()}`;
    headers['x-app'] = 'cli';
  } else {
    // API keys use x-api-key header
    headers['x-api-key'] = tokens.access_token;
  }

  return headers;
}
