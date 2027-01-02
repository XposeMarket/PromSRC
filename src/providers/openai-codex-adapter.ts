/**
 * openai-codex-adapter.ts
 *
 * Dedicated adapter for OpenAI Codex via ChatGPT Plus/Pro OAuth.
 * Uses https://chatgpt.com/backend-api/codex/responses — NOT /v1/chat/completions.
 *
 * Required headers:
 *   Authorization: Bearer <api_token>        (from OAuth token exchange)
 *   ChatGPT-Account-Id: <account_id>         (from JWT claims)
 *   OpenAI-Beta: responses=experimental
 *
 * Response format: SSE stream, we read response.completed for the final output.
 * Tool calls come back as response.output items with type "function_call".
 */

import fs from 'fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'path';
import type { LLMProvider, ChatMessage, ContentPart, ChatOptions, ChatResult, GenerateOptions, GenerateResult, ModelInfo, ModelUsage } from './LLMProvider';
import { responsesTurnAnchor } from './responses-turn-anchor';
import { pruneHistoryImages } from './history-image-prune';
import { loadTokens, getValidToken, refreshTokens, buildCodexCloudflareHeaders } from '../auth/openai-oauth';
import { isRetryableAccountFailure } from '../auth/provider-account-pool';
import { contentToString, stripCacheMarker, splitOnCacheMarker } from './content-utils';
import { getConfig } from '../config/config';
import { appendsInstructionsAfterInput, lowestReasoningEffort, normalizeReasoningEffort, normalizeSpeed } from './reasoning-capabilities';
import { applyPersistentMode, isPersistentRoute, persistentClock, remainingPersistentMs } from './codex-persistent';
import { ChatGPTWebAdapter } from './chatgpt-web/chatgpt-web-adapter';
import { isChatGPTWebModel, CHATGPT_WEB_MODEL, resolveChatGPTWebMode } from './chatgpt-web/chatgpt-web-models';
import { getChatGPTBridgeSource, logBridgeEvent } from './chatgpt-web/chatgpt-bridge-registry';
import { saveChatGPTSandboxFile, findRecentChatGPTSandboxFile } from './chatgpt-web/chatgpt-sandbox-files';
import { chatGPTBridgeCatalogSignature, currentChatGPTBridgeCatalogSignature, hasActiveChatGPTBridgeTurn } from './chatgpt-web/chatgpt-bridge-sessions';

const CODEX_ENDPOINT = 'https://chatgpt.com/backend-api/codex/responses';
function envMs(name: string, fallback: number, minimum: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) ? Math.max(minimum, value) : fallback;
}
const CODEX_REQUEST_TIMEOUT_MS = envMs('PROMETHEUS_CODEX_REQUEST_TIMEOUT_MS', 900_000, 60_000);
const CODEX_STREAM_IDLE_TIMEOUT_MS = envMs('PROMETHEUS_CODEX_STREAM_IDLE_TIMEOUT_MS', 300_000, 60_000);
const DEFAULT_CODEX_INSTRUCTIONS = 'You are Prometheus, a helpful AI assistant. Answer the user directly and follow the conversation context.';
// GPT-6.2+: the real system prompt is input[0] (developer) so it stays in the
// cached prefix; top-level instructions is only a short constant the backend
// still expects. Must stay byte-stable across turns.
export const CODEX_LEADING_DEVELOPER_INSTRUCTIONS = 'Follow the developer message at the start of the input; it is your system prompt.';

export interface CodexStreamDiagnostics {
  failureClass?: 'missing_completed' | 'empty_completion' | 'transport_terminated';
  sawCompleted: boolean;
  eventTypes: string[];
  outputItemTypes: string[];
  outputItemCount: number;
  finalTextChars: number;
  toolCallCount: number;
  usage?: ModelUsage;
}

export class CodexIncompleteStreamError extends Error {
  readonly code = 'CODEX_INCOMPLETE_STREAM';
  readonly diagnostics: CodexStreamDiagnostics;

  constructor(message: string, diagnostics: CodexStreamDiagnostics) {
    super(message);
    this.name = 'CodexIncompleteStreamError';
    this.diagnostics = diagnostics;
  }
}

// Never include provider-controlled messages, identifiers, or arbitrary values in errors.
const knownTerminalReasons = new Set(['server_error', 'internal_server_error', 'service_unavailable', 'rate_limit_exceeded', 'insufficient_quota', 'invalid_request_error', 'context_length_exceeded', 'max_output_tokens', 'content_filter', 'model_not_found', 'invalid_prompt']);
class CodexTerminalEventError extends Error {
  readonly code = 'CODEX_TERMINAL_EVENT';
  readonly retryable: boolean;
  constructor(type: string, value: unknown) {
    const reason = typeof value === 'string' && knownTerminalReasons.has(value) ? value : 'unspecified';
    super(`openai_codex reported ${type}: ${reason}.`);
    this.name = 'CodexTerminalEventError';
    this.retryable = type !== 'response.incomplete' && ['server_error', 'internal_server_error', 'service_unavailable'].includes(reason);
  }
}

// Transport-level failures from the response body reader (socket closed mid-stream).
// Matches only recognized socket/terminated signatures; generic errors are not transient.
export function isTransientCodexReadError(err: unknown): boolean {
  const e = err as any;
  if (!e || e.name === 'AbortError') return false;
  const code = String(e.code || e.cause?.code || '');
  if (code === 'UND_ERR_SOCKET' || code === 'ECONNRESET' || code === 'UND_ERR_CONNECT_TIMEOUT') return true;
  return e instanceof TypeError && /^terminated$/i.test(String(e.message || ''));
}

// Models available via Codex OAuth (latest first; official OpenAI IDs only).
// Model access depends on the connected account's provisioning.
export const CODEX_MODELS = [
  CHATGPT_WEB_MODEL,
  'gpt-6.3-astra',
  'gpt-6.2-astra',
  'gpt-6.2-sol',
  'gpt-6.1-terra',
  'gpt-6.1-sol',
  'gpt-6-astra',
  'gpt-6-sol',
  'gpt-6-luna',
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'gpt-5.6-luna',
  'gpt-5.5',
  'gpt-5.4-codex',
  'gpt-5.4-codex-mini',
  'gpt-5.4',
  'gpt-5.4-mini',
  'gpt-5.3-codex',
  'gpt-5.3-codex-spark',
  'gpt-5.3',
  'gpt-5.2-codex',
  'gpt-5.2',
  'gpt-5.1-codex-max',
  'gpt-5.1-codex-mini',
  'gpt-5.1-codex',
  'gpt-5.1',
];

// Current model that ChatGPT-account Codex access serves. The fallback below is
// a single retry, so its target must itself be accepted: OpenAI dropped the
// GPT-5.x line for ChatGPT accounts in Oct 2026 (gpt-5.5 and gpt-5.4 both
// return "not supported when using Codex with a ChatGPT account"), and the old
// gpt-5.5 -> gpt-5.4 hop turned every legacy pin into a hard 400 (Dec 10 2026:
// a proposal executor on openai_codex/gpt-5.5 died at step 1).
export const CHATGPT_ACCOUNT_CURRENT_CODEX_MODEL = 'gpt-6.1-sol';

// Legacy ids a ChatGPT account rejects. Each maps straight to the current model.
// The fast/cheap pins (mini, spark, luna) also land on gpt-6.1-sol, which is
// slower/costlier but known to be served; deliberate, since the retry is single-shot.
export const CHATGPT_ACCOUNT_RETIRED_CODEX_MODELS = [
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'gpt-5.6-luna',
  'gpt-5.5',
  'gpt-5.4-codex',
  'gpt-5.4-codex-mini',
  'gpt-5.4',
  'gpt-5.4-mini',
  'gpt-5.3-codex',
  'gpt-5.3-codex-spark',
  'gpt-5.3',
  'gpt-5.2-codex',
  'gpt-5.2',
  'gpt-5.1-codex-max',
  'gpt-5.1-codex-mini',
  'gpt-5.1-codex',
  'gpt-5.1',
] as const;

const CHATGPT_ACCOUNT_CODEX_MODEL_FALLBACKS: Record<string, string> = Object.fromEntries(
  CHATGPT_ACCOUNT_RETIRED_CODEX_MODELS.map((model) => [model, CHATGPT_ACCOUNT_CURRENT_CODEX_MODEL]),
);

/** Model to retry with after a ChatGPT account rejects `model`; returns `model` itself when no fallback applies. */
export function resolveChatgptAccountCompatibleModel(model: string): string {
  return CHATGPT_ACCOUNT_CODEX_MODEL_FALLBACKS[String(model || '').trim()] || String(model || '').trim();
}

function getChatgptAccountCompatibleModel(model: string): string {
  return resolveChatgptAccountCompatibleModel(model);
}

function isUnsupportedChatgptAccountCodexModel(status: number, bodyText: string): boolean {
  return status === 400 && /not supported when using Codex with a ChatGPT account/i.test(String(bodyText || ''));
}

/** Only expose the structured provider message, never an arbitrary response body. */
export function codexHttpErrorDetail(bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText);
    // The ChatGPT Codex backend answers rejected requests with `{ detail }`
    // rather than the platform `{ error: { message } }` shape.
    const message = typeof parsed?.error?.message === 'string'
      ? parsed.error.message
      : typeof parsed?.detail === 'string'
        ? parsed.detail
        : typeof parsed?.error === 'string'
          ? parsed.error
          : '';
    if (!message) return '';
    return message
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
      .replace(/\bsk-[A-Za-z0-9_-]+\b/g, '[redacted]')
      .trim()
      .slice(0, 300);
  } catch {
    return '';
  }
}

function writeCodexModelRuntimeStatus(status: {
  configuredModel: string;
  requestedModel: string;
  actualModel?: string;
  replayedReasoningItems?: number;
  fallbackFrom?: string;
  fallbackReason?: string;
  ok: boolean;
  error?: string;
}): void {
  try {
    const filePath = path.join(getConfig().getConfigDir(), 'model-runtime-status.json');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify({
      provider: 'openai_codex',
      timestamp: new Date().toISOString(),
      ...status,
      fallback: !!status.fallbackFrom,
    }, null, 2), 'utf-8');
  } catch {
    // Diagnostics must never break model calls.
  }
}

function parseUsage(usage: any): ModelUsage | undefined {
  if (!usage || typeof usage !== 'object') return undefined;
  const inputTokens = Number(usage.input_tokens || usage.prompt_tokens || 0);
  const outputTokens = Number(usage.output_tokens || usage.completion_tokens || 0);
  const reasoningTokens = Number(
    usage.output_tokens_details?.reasoning_tokens
    || usage.completion_tokens_details?.reasoning_tokens
    || 0,
  );
  // Codex Responses API reports automatic prompt-cache hits here (subset of
  // input_tokens). Surfaced for cache hit-ratio observability only.
  const cacheReadTokens = Number(
    usage.input_tokens_details?.cached_tokens
    || usage.prompt_tokens_details?.cached_tokens
    || 0,
  );
  // Reasoning is a breakdown of output_tokens, not additional tokens.
  const totalTokens = Number(usage.total_tokens) || inputTokens + outputTokens;
  return {
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheReadTokens,
    totalTokens,
    source: 'provider',
  };
}

// Reasoning effort levels accepted by the Codex Responses API.
// Maps Prometheus-internal "think" hints → the literal effort string sent in the request body.
export const CODEX_EFFORT_MAP: Record<string, string> = {
  // Recover legacy values as the lowest supported public effort.
  none: 'low',
  minimal: 'low',
  fast: 'low',
  low: 'low',
  medium: 'medium',
  high: 'high',
  extra_high: 'xhigh',
  xhigh: 'xhigh',
  ultra: 'ultra',
  max: 'max',
};

export class OpenAICodexAdapter implements LLMProvider {
  readonly id = 'openai_codex' as const;
  private configDir: string;
  private accountId?: string;
  private accountIds: string[] = [];

  constructor(config: string | { configDir: string; accountId?: string; accountIds?: string[] }) {
    if (typeof config === 'string') {
      this.configDir = config;
      return;
    }
    this.configDir = config.configDir;
    this.accountId = String(config.accountId || '').trim() || undefined;
    this.accountIds = Array.isArray(config.accountIds)
      ? config.accountIds.map(id => String(id || '').trim()).filter(Boolean)
      : [];
  }

  /**
   * One line per ChatGPT turn: the selected mode, what we asked ChatGPT for,
   * and the model it actually answered with. Proves reasoning modes are
   * honoured end to end (logs/chatgpt-web-modes.ndjson).
   */
  private logChatGPTWebMode(think: unknown, actualModel: unknown): void {
    try {
      const mode = resolveChatGPTWebMode(think === false ? 'false' : (typeof think === 'string' ? think : undefined));
      const dir = path.join(this.configDir, 'logs');
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(path.join(dir, 'chatgpt-web-modes.ndjson'), JSON.stringify({
        at: new Date().toISOString(),
        requestedEffort: typeof think === 'string' ? think : (think === undefined ? null : String(think)),
        mode: mode.label,
        sentModel: mode.slug,
        sentThinkingEffort: mode.thinkingEffort || null,
        actualModel: String(actualModel || '') || null,
      }) + '\n', 'utf8');
    } catch { /* diagnostics only */ }
  }

  private async chatViaChatGPTWeb(messages: ChatMessage[], model: string, options?: ChatOptions): Promise<ChatResult> {
    const accountCandidates = this.getAccountCandidates();
    let lastError: unknown;
    for (const accountId of accountCandidates) {
      const adapter = new ChatGPTWebAdapter({
        providerId: this.id,
        getCredentials: async () => {
          const token = await getValidToken(this.configDir, accountId);
          const tokens = loadTokens(this.configDir, accountId);
          const chatgptAccountId = String(tokens?.account_id || buildCodexCloudflareHeaders(token)['ChatGPT-Account-ID'] || '').trim();
          if (!chatgptAccountId) throw new Error('OpenAI Codex session has no ChatGPT account id. Reconnect OpenAI Codex in Settings -> Models.');
          return { accessToken: token, accountId: chatgptAccountId };
        },
        getBridgeSource: async () => {
          // chatgpt_sandbox delegations run ChatGPT's own tools only; attaching
          // the Prometheus bridge would let the delegate call back into us.
          if ((options as any)?.chatgptNoBridge) return null;
          // Fingerprint the tools this call actually carries. The bridge-session
          // lookup can come back empty ("0:0"), which matched the empty
          // registration snapshot, so refresh_actions never ran and ChatGPT
          // saw no Prometheus tools (2026-09-26 probe).
          const turnTools = (Array.isArray(options?.tools) ? options!.tools! : [])
            .map((tool: any) => tool?.function || tool)
            .filter((fn: any) => fn && typeof fn.name === 'string' && fn.name)
            .map((fn: any) => ({ name: String(fn.name), description: '', parameters: undefined }));
          const signature = turnTools.length
            ? chatGPTBridgeCatalogSignature(turnTools as any)
            : currentChatGPTBridgeCatalogSignature();
          const source = await getChatGPTBridgeSource(accountId, signature);
          logBridgeEvent({ event: 'attach', accountId, signature, turnTools: turnTools.length, activeTurn: hasActiveChatGPTBridgeTurn(), attached: !!source, linkId: source?.linkId ? 'set' : 'none' });
          return source;
        },
        temporaryChats: () => {
          const cfg = (getConfig().getConfig() as any)?.llm?.providers?.openai_codex?.chatgpt || {};
          return cfg.temporary_chats !== false;
        },
        saveSandboxFile: (conversationId, fileName, data) => saveChatGPTSandboxFile(conversationId, fileName, data),
        findRecentSandboxFile: async (fileName) => findRecentChatGPTSandboxFile(fileName),
        traceDir: path.join(this.configDir, 'logs', 'chatgpt-web-traces'),
      });
      try {
        const result = await adapter.chat(messages, model, options);
        this.logChatGPTWebMode(options?.think, (result as any)?.actualModel);
        return result;
      } catch (error: any) {
        lastError = error;
        if (options?.abortSignal?.aborted) throw error;
        // Only rotate accounts for auth/usage failures before any output streamed.
        const code = String(error?.code || '');
        if (code !== 'CHATGPT_WEB_AUTH' && code !== 'CHATGPT_WEB_RATE_LIMIT') throw error;
        if (code === 'CHATGPT_WEB_AUTH') {
          try {
            await refreshTokens(this.configDir, accountId);
            return await adapter.chat(messages, model, options);
          } catch (retryError) {
            lastError = retryError;
          }
        }
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError || 'ChatGPT request failed'));
  }

  private getAccountCandidates(): Array<string | undefined> {
    const candidates = [this.accountId, ...this.accountIds]
      .map(id => String(id || '').trim())
      .filter((id, index, values) => id && values.indexOf(id) === index);
    return candidates.length ? candidates : [undefined];
  }

  private async getHeaders(accountId = this.accountId): Promise<Record<string, string>> {
    const token = await getValidToken(this.configDir, accountId);
    const tokens = loadTokens(this.configDir, accountId);
    const chatgptAccountId = tokens?.account_id || '';

    const headers: Record<string, string> = {
      ...buildCodexCloudflareHeaders(token, chatgptAccountId),
      'Content-Type':      'application/json',
      'Authorization':     `Bearer ${token}`,
      'OpenAI-Beta':       'responses=experimental',
      'Accept':            'text/event-stream',
    };
    return headers;
  }

  private buildContentParts(content: ContentPart[]): any[] {
    return content.map((part: ContentPart | any) => {
      if (part?.type === 'text') return { type: 'input_text', text: String(part.text ?? '') };
      if (part?.type === 'image_url') {
        const url = String(part.image_url?.url || '');
        // Codex endpoint accepts image_url as a string (data URL or HTTPS URL).
        if (url) return { type: 'input_image', image_url: url };
      }
      // Legacy Anthropic-shaped image block ({type:'image', source:{type:'base64'}}).
      // Older producers emitted this when the global provider was Anthropic; the
      // Codex route must still see the pixels instead of an empty string.
      if (part?.type === 'image' && part.source?.type === 'base64' && part.source?.data) {
        const mediaType = String(part.source.media_type || 'image/png');
        return { type: 'input_image', image_url: `data:${mediaType};base64,${part.source.data}` };
      }
      if (part?.type === 'image' && typeof part.source?.url === 'string' && part.source.url) {
        return { type: 'input_image', image_url: part.source.url };
      }
      console.warn(`[openai-codex] dropped unsupported content part type=${String(part?.type || 'unknown')}`);
      return { type: 'input_text', text: `[attachment omitted: unsupported content part ${String(part?.type || 'unknown')}]` };
    });
  }

  // Convert Prometheus ChatMessage[] -> Codex input[] format.
  // Handles both plain string content and ContentPart[] (multimodal vision calls).
  // Guarantees non-empty function call IDs for both function_call and function_call_output.
  private buildInput(messages: ChatMessage[], model?: string, account = ''): any[] {
    const input: any[] = [];
    const pendingCallIds: string[] = [];
    const knownCallIds = new Set<string>();
    const consumedCallIds = new Set<string>();
    let fallbackSeq = 0;
    const nextFallbackCallId = () => `autocall_${Date.now()}_${++fallbackSeq}`;
    const asJsonArgumentString = (value: any): string => {
      if (typeof value === 'string') return value.trim() || '{}';
      if (value == null) return '{}';
      try {
        return JSON.stringify(value);
      } catch {
        return '{}';
      }
    };

    for (const m of messages) {
      if (m.role === 'system') continue; // system handled separately as instructions

      if (m.role === 'assistant' && m.tool_calls?.length) {
        const replay = m.providerReplay;
        if (replay?.provider === this.id && replay.model === model && replay.account === account) {
          for (const item of replay.blocks) {
            input.push(item);
            if (item.type === 'function_call') {
              pendingCallIds.push(item.call_id);
              knownCallIds.add(item.call_id);
            }
          }
          continue;
        }
        const assistantText = typeof m.content === 'string' ? m.content.trim() : '';
        if (assistantText) {
          input.push({
            role: 'assistant',
            content: assistantText,
            ...(m.phase ? { phase: m.phase } : {}),
          });
        }
        for (const tc of m.tool_calls) {
          const callId = String(tc?.id || (tc as any)?.call_id || '').trim() || nextFallbackCallId();
          pendingCallIds.push(callId);
          knownCallIds.add(callId);
          input.push({
            type: 'function_call',
            call_id: callId,
            name: String(tc?.function?.name || ''),
            arguments: asJsonArgumentString(tc?.function?.arguments),
          });
        }
        continue;
      }

      if (m.role === 'tool') {
        let callId = String(m.tool_call_id || '').trim();
        if (!callId && pendingCallIds.length > 0) {
          callId = pendingCallIds.shift()!;
        }
        if (callId) {
          // Keep the pending queue in sync even when tool_call_id is explicitly provided.
          const idx = pendingCallIds.indexOf(callId);
          if (idx !== -1) pendingCallIds.splice(idx, 1);
        }
        if (!callId) {
          // Some internal orchestration paths emit informational "tool" messages
          // that are not outputs for a real function_call. Codex rejects those as
          // function_call_output without a matching call_id, so preserve them as
          // plain assistant text context instead.
          const toolName = String((m as any).tool_name || m.name || 'tool').slice(0, 80);
          const content = typeof m.content === 'string' ? m.content : '';
          input.push({
            role: 'assistant',
            content: `[tool-note:${toolName}] ${content}`,
          });
          continue;
        }
        if (!knownCallIds.has(callId) || consumedCallIds.has(callId)) {
          // Guard against desync: never send function_call_output for unknown/duplicate IDs.
          // Preserve context as assistant text instead of hard-failing the whole request.
          const toolName = String((m as any).tool_name || m.name || 'tool').slice(0, 80);
          const content = typeof m.content === 'string' ? m.content : '';
          input.push({
            role: 'assistant',
            content: `[tool-note:${toolName}] ${content}`,
          });
          continue;
        }
        consumedCallIds.add(callId);
        input.push({
          type: 'function_call_output',
          call_id: callId,
          output: Array.isArray(m.content) ? this.buildContentParts(m.content) : m.content || '',
        });
        continue;
      }

      // Multimodal content: convert ContentPart[] to Codex Responses API format.
      // The Codex endpoint accepts input_image with image_url as a string —
      // either an HTTPS URL or a data URL (data:image/...;base64,...).
      if (Array.isArray(m.content)) {
        const parts = this.buildContentParts(m.content);
        input.push({ role: m.role, content: parts });
        continue;
      }

      input.push({
        role: m.role,
        content: typeof m.content === 'string' ? m.content : '',
      });
    }

    return input;
  }

  async chat(messages: ChatMessage[], model: string, options?: ChatOptions): Promise<ChatResult> {
    // "chatgpt" is ChatGPT itself (chatgpt.com web backend), reached with this
    // same Codex login. It has no function-calling surface; Prometheus tools
    // reach it through the MCP bridge connector instead.
    if (isChatGPTWebModel(model)) return this.chatViaChatGPTWeb(messages, model, options);
    const accountCandidates = this.getAccountCandidates();

    // One fallback per call, stable across its retries but never shared by callers.
    const cacheSession = String(options?.sessionId || '').trim() || randomUUID();
    const systemMsg = messages.find(m => m.role === 'system');
    const systemText = systemMsg ? contentToString(systemMsg.content) : '';
    const { stable, volatile } = splitOnCacheMarker(systemText);
    const defaultInstructions = stripCacheMarker(systemText).trim() || DEFAULT_CODEX_INSTRUCTIONS;

    const hasTools = Array.isArray(options?.tools) && options!.tools!.length > 0;
    const _cfgRootCodex = getConfig().getConfig() as any;
    const _codexToolChoiceCfg = String(_cfgRootCodex?.llm?.providers?.openai_codex?.tool_choice || '').trim();
    const toolChoice = hasTools ? (_codexToolChoiceCfg === 'required' ? 'required' : 'auto') : 'auto';
    const prunedMessages = pruneHistoryImages(messages).messages;

    const configuredModel = String(model || '').trim();
    // Account indexes for which a forced token refresh has already been
    // attempted after a 401. A stored access token can be revoked server-side
    // (plan change, re-login from another Codex client) while its local
    // expires_at is still in the future, so getValidToken() happily reuses it
    // and every request 401s until the user manually reconnects. Refresh once
    // and retry before surfacing the error.
    const forcedRefreshAttempted = new Set<number>();
    const runRequest = async (
      requestedModel: string,
      allowFallback: boolean,
      fallbackFrom?: string,
      fallbackReason?: string,
      allowIncompleteStreamRetry = true,
      accountIndex = 0,
    ): Promise<ChatResult> => {
      const activeAccountId = accountCandidates[accountIndex];
      let headers: Record<string, string>;
      try {
        headers = await this.getHeaders(activeAccountId);
      } catch (error) {
        if (accountIndex + 1 < accountCandidates.length) {
          console.warn('[openai_codex] Selected account is unavailable; trying the next configured account.');
          return runRequest(requestedModel, allowFallback, fallbackFrom, fallbackReason, allowIncompleteStreamRetry, accountIndex + 1);
        }
        throw error;
      }
      options?.abortSignal?.throwIfAborted();
      const persistent = !fallbackFrom && isPersistentRoute('openai_codex', requestedModel, options?.think);
      const deadline = persistent ? options?.persistentDeadlineAt : undefined;
      if (persistent) remainingPersistentMs(deadline);
      const controller = new AbortController();
      const requestStartedAt = Date.now();
      let abortReason = '';
      let requestTimeout: ReturnType<typeof setTimeout> | null = null;
      let idleTimeout: ReturnType<typeof setTimeout> | null = null;
      const abortFor = (reason: string) => {
        if (controller.signal.aborted) return;
        abortReason = reason;
        controller.abort();
      };
      const clearTimers = () => {
        if (requestTimeout) clearTimeout(requestTimeout);
        if (idleTimeout) clearTimeout(idleTimeout);
        requestTimeout = null;
        idleTimeout = null;
      };
      const resetIdleTimer = () => {
        controller.signal.throwIfAborted();
        if (deadline) { remainingPersistentMs(deadline); return; }
        if (idleTimeout) clearTimeout(idleTimeout);
        idleTimeout = setTimeout(() => {
          abortFor(`openai_codex stream had no activity for ${Math.round(CODEX_STREAM_IDLE_TIMEOUT_MS / 1000)}s`);
        }, CODEX_STREAM_IDLE_TIMEOUT_MS);
      };
      const onExternalAbort = () => abortFor('openai_codex request canceled by client');

      const account = headers['ChatGPT-Account-ID'] || headers['ChatGPT-Account-Id'] || activeAccountId || '';
      let instructions = defaultInstructions;
      const input = this.buildInput(prunedMessages, requestedModel, account);
      const latestUser = responsesTurnAnchor(input, options?.turnUserOrdinal);
      const leadingDeveloper = appendsInstructionsAfterInput(requestedModel);
      if (stable.trim() && volatile.trim() && (latestUser >= 0 || leadingDeveloper)) {
        instructions = stripCacheMarker(stable).trim();
        input.splice(latestUser >= 0 ? latestUser : input.length, 0, { role: 'developer', content: stripCacheMarker(volatile).trim() });
      }
      // GPT-6.2+ appends top-level instructions after input (uncached). Lead with
      // the system prompt as a developer item so it is cached and read first.
      if (leadingDeveloper && stable.trim() && instructions && instructions !== DEFAULT_CODEX_INSTRUCTIONS) {
        input.unshift({ role: 'developer', content: instructions });
        instructions = CODEX_LEADING_DEVELOPER_INSTRUCTIONS;
      }
      const body: any = {
        model: requestedModel,
        store: false,
        include: ['reasoning.encrypted_content'],
        input,
        stream: true,
        tool_choice: toolChoice,
        parallel_tool_calls: true,
      };
      body.instructions = instructions;
      // Opaque prefix affinity, not conversation state. Deriving it avoids an
      // unbounded map and works across isolated model workers. Never log inputs.
      const cacheKey = 'prom-' + createHash('sha256').update(JSON.stringify([
        'codex-session-v2', cacheSession, activeAccountId || 'default', headers['ChatGPT-Account-ID'] || headers['ChatGPT-Account-Id'] || '', requestedModel,
      ])).digest('hex').slice(0, 48);
      body.prompt_cache_key = cacheKey;
      // OpenAI Codex CLI uses session_id for ChatGPT cache affinity as well.
      headers = { ...headers, session_id: cacheKey };
      // Reasoning effort support (Codex reasoning models).
      // Precedence: options.think (per-call override) → config reasoning_effort → default 'medium'.
      const cfgRoot = getConfig().getConfig() as any;
      const codexCfg = cfgRoot?.llm?.providers?.openai_codex || {};
      if (/^gpt-\d+(?:\.\d+)?-astra(?:-|$)/i.test(requestedModel) && codexCfg.astra_low_verbosity !== false) {
        body.text = { verbosity: 'low' };
      }
      const configuredSpeed = options?.speed || codexCfg.speed || (codexCfg.fast_mode === true ? 'fast' : 'standard');
      if (normalizeSpeed('openai_codex', requestedModel, configuredSpeed) === 'fast') body.service_tier = 'priority';
      const configuredEffort = typeof codexCfg.reasoning_effort === 'string' ? codexCfg.reasoning_effort.trim() : '';
      if (deadline) {
        applyPersistentMode(body, deadline);
      } else if (options?.think !== false && (options?.think || configuredEffort)) {
        const rawEffort = options?.think
          ? (typeof options.think === 'string' ? options.think : 'medium')
          : configuredEffort;
        // Explicit none is sent as 'none' where the model lists it, else as the lowest effort it lists.
        const effort = rawEffort.trim().toLowerCase() === 'none'
          ? lowestReasoningEffort('openai_codex', requestedModel)
          : normalizeReasoningEffort('openai_codex', requestedModel, CODEX_EFFORT_MAP[rawEffort] || rawEffort);
        if (effort && effort !== 'persistent') {
          body.reasoning = { effort, summary: 'auto' };
        }
      }
      if (process.env.PROMETHEUS_DEBUG_REASONING === '1') {
        console.log(`[openai_codex] reasoning ${body.reasoning ? `enabled effort=${body.reasoning.effort} summary=${body.reasoning.summary}` : 'disabled'} think=${String(options?.think)} configured=${configuredEffort || '(none)'}`);
      }
      if (Array.isArray(options?.tools) && options!.tools!.length) {
        // strict:false is explicit on purpose. Without it the Responses API
        // constrains decoding as if every property were required, so GPT
        // models filled EVERY optional field with placeholders (program:"node"
        // next to command, target:"inhouse", shell:"powershell", keys:["x"]),
        // which cost ~150-300 output tokens per call and caused most of the
        // harness-bench tool errors (2026-11-30). Prometheus schemas use real
        // optional fields, which is what Codex CLI also sends for MCP tools.
        body.tools = options!.tools.map((t: any) => ({
          type: 'function',
          name: t.function?.name || t.name,
          description: t.function?.description || t.description || '',
          parameters: t.function?.parameters || t.parameters || {},
          strict: false,
        }));
      }

      if (deadline) {
        body.tools ??= [];
        body.tools.push({ type: 'function', ...persistentClock.function, strict: false });
      }
      try {
        options?.abortSignal?.throwIfAborted();
        options?.abortSignal?.addEventListener?.('abort', onExternalAbort, { once: true });
        requestTimeout = deadline
          ? setTimeout(() => abortFor('Persistent deadline reached'), remainingPersistentMs(deadline))
          : setTimeout(() => abortFor(`openai_codex request exceeded ${Math.round(CODEX_REQUEST_TIMEOUT_MS / 1000)}s`), CODEX_REQUEST_TIMEOUT_MS);
        resetIdleTimer();
        const response = await fetch(CODEX_ENDPOINT, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: controller.signal,
        });
        resetIdleTimer();

        if (!response.ok) {
          const text = await response.text().catch(() => '');
          if (response.status === 401 && !forcedRefreshAttempted.has(accountIndex)) {
            forcedRefreshAttempted.add(accountIndex);
            clearTimers();
            options?.abortSignal?.removeEventListener?.('abort', onExternalAbort);
            try {
              await refreshTokens(this.configDir, activeAccountId);
              console.warn('[openai_codex] Request returned 401 with a non-expired stored token; refreshed the token and retrying once.');
              return runRequest(requestedModel, allowFallback, fallbackFrom, fallbackReason, allowIncompleteStreamRetry, accountIndex);
            } catch (refreshError: any) {
              console.warn(`[openai_codex] Token refresh after 401 failed: ${String(refreshError?.message || refreshError).slice(0, 200)}`);
              if (accountIndex + 1 >= accountCandidates.length) {
                writeCodexModelRuntimeStatus({ configuredModel, requestedModel, ok: false, error: 'HTTP_401_REAUTH_REQUIRED' });
                const reauthError = new Error('openai_codex API error 401: stored Codex session was rejected and could not be refreshed. Reconnect OpenAI Codex in Settings → Models.') as Error & { code?: string; status?: number };
                reauthError.name = 'CodexProviderHttpError';
                reauthError.code = 'CODEX_REAUTH_REQUIRED';
                reauthError.status = 401;
                throw reauthError;
              }
            }
          }
          if (isRetryableAccountFailure(response.status, text) && accountIndex + 1 < accountCandidates.length) {
            console.warn(`[openai_codex] Account request failed (${response.status}); trying the next configured account.`);
            return runRequest(requestedModel, allowFallback, fallbackFrom, fallbackReason, allowIncompleteStreamRetry, accountIndex + 1);
          }
          const fallbackModel = getChatgptAccountCompatibleModel(requestedModel);
          if (
            allowFallback
            && fallbackModel
            && fallbackModel !== requestedModel
            && isUnsupportedChatgptAccountCodexModel(response.status, text)
          ) {
            console.warn(`[openai_codex] Model "${requestedModel}" is unsupported for this ChatGPT account. Retrying with "${fallbackModel}".`);
            return runRequest(fallbackModel, false, requestedModel, 'unsupported_chatgpt_account_model', allowIncompleteStreamRetry, accountIndex);
          }
          writeCodexModelRuntimeStatus({
            configuredModel,
            requestedModel,
            ok: false,
            error: `HTTP_${response.status}`,
          });
          const detail = codexHttpErrorDetail(text);
          const providerError = new Error(`openai_codex API error ${response.status}${detail ? `: ${detail}` : ''}`) as Error & { code?: string; status?: number };
          providerError.name = 'CodexProviderHttpError';
          providerError.code = 'CODEX_HTTP_ERROR';
          providerError.status = response.status;
          if (response.status === 429) {
            let reset: unknown;
            try { reset = JSON.parse(text)?.error?.resets_at; } catch { /* optional field */ }
            Object.assign(providerError, { resets_at: reset, rateLimitHeaders: { 'retry-after': response.headers.get('retry-after') } });
          }
          throw providerError;
        }

        const result = await this.parseSSEStream(response, requestedModel, options, resetIdleTimer, account);
        controller.signal.throwIfAborted();
        if (deadline) remainingPersistentMs(deadline);
        result.usage = {
          ...(result.usage || {}),
          requestedModel: configuredModel,
          actualModel: requestedModel,
          fallbackFrom,
          fallbackReason,
          accountId: activeAccountId,
        };
        writeCodexModelRuntimeStatus({
          configuredModel,
          requestedModel: configuredModel,
          actualModel: requestedModel,
          fallbackFrom,
          fallbackReason,
          replayedReasoningItems: input.filter(item => item.type === 'reasoning' && item.encrypted_content).length,
          ok: true,
        });
        return result;
      } catch (err: any) {
        if (controller.signal.aborted || err?.name === 'AbortError') {
          throw new Error(abortReason || 'openai_codex request aborted');
        }
        if (err instanceof CodexTerminalEventError && err.retryable && allowIncompleteStreamRetry) {
          return runRequest(requestedModel, allowFallback, fallbackFrom, fallbackReason, false, accountIndex);
        }
        if (err instanceof CodexIncompleteStreamError && allowIncompleteStreamRetry) {
          options?.onModelEvent?.({
            type: 'provider_event',
            nativeType: 'codex_incomplete_stream',
            provider: this.id,
            model: requestedModel,
            data: {
              ...err.diagnostics,
              requestedModel,
              accountIndex,
              attempt: allowIncompleteStreamRetry ? 1 : 2,
              retrying: allowIncompleteStreamRetry,
              durationMs: Math.max(0, Date.now() - requestStartedAt),
            },
          });
          console.warn(`[openai_codex] ${err.message} Retrying once.`);
          return runRequest(requestedModel, allowFallback, fallbackFrom, fallbackReason, false, accountIndex);
        }
        if (err instanceof CodexIncompleteStreamError) {
          options?.onModelEvent?.({
            type: 'provider_event',
            nativeType: 'codex_incomplete_stream',
            provider: this.id,
            model: requestedModel,
            data: {
              ...err.diagnostics,
              requestedModel,
              accountIndex,
              attempt: 2,
              retrying: false,
              durationMs: Math.max(0, Date.now() - requestStartedAt),
            },
          });
        }
        throw err;
      } finally {
        clearTimers();
        options?.abortSignal?.removeEventListener?.('abort', onExternalAbort);
      }
    };

    return runRequest(configuredModel, true);
  }

	  private async parseSSEStream(
	    response: Response,
	    model: string,
	    options?: ChatOptions,
	    onActivity?: () => void,
      account = '',
	  ): Promise<ChatResult> {
    const reader = response.body?.getReader();
    if (!reader) throw new Error('No response body from Codex endpoint');

	    const decoder = new TextDecoder();
		    let buffer = '';
		    let finalContent = '';
		    let thinking = '';
    const completedItems = new Map<number, any>();
	    let toolCalls: any[] = [];
	    let assistantPhase: 'commentary' | 'final_answer' | undefined;
	    let assistantItemId = '';
	    let assistantOutputIndex: number | undefined;
	    let usage: ModelUsage | undefined;
	    let sawCompleted = false;
	    const eventTypes: string[] = [];
	    let outputItemTypes: string[] = [];
	    let outputItemCount = 0;
		    const toolCallByOutputIndex = new Map<number, any>();
		    const toolCallByItemId = new Map<string, any>();
		    const toolCallByCallId = new Map<string, any>();
		    const rememberToolCall = (tc: any, item?: any, outputIndex?: unknown): any => {
		      if (typeof outputIndex === 'number') toolCallByOutputIndex.set(outputIndex, tc);
		      const itemId = String(item?.id || item?.item_id || '').trim();
		      if (itemId) toolCallByItemId.set(itemId, tc);
		      const callId = String(item?.call_id || tc?.id || '').trim();
		      if (callId) toolCallByCallId.set(callId, tc);
		      return tc;
		    };
		    const findToolCallForEvent = (event: any): any | undefined => {
		      const callId = String(event?.call_id || event?.item?.call_id || '').trim();
		      if (callId && toolCallByCallId.has(callId)) return toolCallByCallId.get(callId);
		      const itemId = String(event?.item_id || event?.item?.id || '').trim();
		      if (itemId && toolCallByItemId.has(itemId)) return toolCallByItemId.get(itemId);
		      if (typeof event?.output_index === 'number' && toolCallByOutputIndex.has(event.output_index)) {
		        return toolCallByOutputIndex.get(event.output_index);
		      }
		      return toolCalls[toolCalls.length - 1];
		    };
	
	    try {
      let streamDone = false;
      while (!streamDone) {
        const { done, value } = await reader.read().catch((readErr: unknown) => {
          // A socket closed mid-body rejects the reader (TypeError 'terminated', cause UND_ERR_SOCKET).
          // Classify it as a transient incomplete stream so the single existing retry applies.
          // Aborts and nontransport errors are rethrown unchanged.
          if (!options?.abortSignal?.aborted && isTransientCodexReadError(readErr)) {
            // After response.completed the snapshot is already complete: end the stream instead of retrying (no replay).
            if (sawCompleted) return { done: true as const, value: undefined };
            throw new CodexIncompleteStreamError('openai_codex stream terminated before response.completed.', {
              sawCompleted,
              eventTypes: eventTypes.slice(),
              outputItemTypes: outputItemTypes.slice(),
              outputItemCount,
              finalTextChars: finalContent.trim().length,
              toolCallCount: toolCalls.length,
              usage,
              failureClass: 'transport_terminated',
            });
          }
          throw readErr;
        });
        streamDone = done;
        if (value) {
          onActivity?.();
          buffer += decoder.decode(value, { stream: !done });
        }
        if (done) buffer += decoder.decode();

        // Force the final unterminated SSE line through the same parser when the
        // body closes. Previously it remained stranded in `buffer` and could
        // turn a valid response.completed event into an empty assistant reply.
        const lines = (done ? `${buffer}\n` : buffer).split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (data === '[DONE]') continue;

          try {
            const event = JSON.parse(data);
            const type = event.type as string;
            if (type && eventTypes.length < 40 && !eventTypes.includes(type)) eventTypes.push(type);
            if (!sawCompleted && (type === 'error' || type === 'response.failed' || type === 'response.incomplete')) {
              const reason = type === 'response.incomplete' ? event.response?.incomplete_details?.reason : event.response?.error?.code ?? event.error?.code ?? event.code;
              throw new CodexTerminalEventError(type, reason);
            }

            if (type === 'response.output_item.done' && typeof event.output_index === 'number' && event.item) {
              completedItems.set(event.output_index, event.item);
            }
            if (type === 'response.output_item.added' && event.item?.type === 'message') {
              assistantPhase = event.item.phase === 'commentary' || event.item.phase === 'final_answer'
                ? event.item.phase
                : assistantPhase;
              assistantItemId = String(event.item.id || event.item_id || assistantItemId || '');
              assistantOutputIndex = typeof event.output_index === 'number' ? event.output_index : assistantOutputIndex;
              options?.onModelEvent?.({ type: 'assistant_item_start', itemId: assistantItemId || undefined, outputIndex: assistantOutputIndex, phase: assistantPhase, nativeType: type, provider: this.id, model });
            }

            // Accumulate text deltas
	            if (type === 'response.output_text.delta') {
	              finalContent += event.delta || '';
	              options?.onToken?.(event.delta || '');
	              if (event.delta) options?.onModelEvent?.({ type: 'assistant_delta', text: event.delta, itemId: String(event.item_id || assistantItemId || '') || undefined, outputIndex: typeof event.output_index === 'number' ? event.output_index : assistantOutputIndex, phase: assistantPhase, nativeType: type, provider: this.id, model });
	            }

            if (type === 'response.output_item.done' && event.item?.type === 'message') {
              const itemText = Array.isArray(event.item.content)
                ? event.item.content.filter((part: any) => part?.type === 'output_text').map((part: any) => part.text || '').join('')
                : '';
              assistantPhase = event.item.phase === 'commentary' || event.item.phase === 'final_answer' ? event.item.phase : assistantPhase;
              assistantItemId = String(event.item.id || event.item_id || assistantItemId || '');
              assistantOutputIndex = typeof event.output_index === 'number' ? event.output_index : assistantOutputIndex;
              options?.onModelEvent?.({ type: 'assistant_item_done', text: itemText || undefined, itemId: assistantItemId || undefined, outputIndex: assistantOutputIndex, phase: assistantPhase, nativeType: type, provider: this.id, model });
            }

	            if (
	              type === 'response.reasoning_summary_text.delta'
	              || type === 'response.reasoning_summary.delta'
	              || type === 'response.reasoning_text.delta'
	              || type === 'response.reasoning.delta'
	            ) {
	              const delta = event.delta || event.text || '';
	              if (delta) {
	                thinking += delta;
	                const isSummary = type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_summary.delta';
	                if (isSummary) options?.onReasoningSummary?.(delta);
	                else options?.onThinking?.(delta);
	                options?.onModelEvent?.({ type: 'reasoning_delta', text: delta, summary: isSummary, nativeType: type, provider: this.id, model });
	              }
	            }

	            if (
	              type === 'response.reasoning_summary_text.done'
	              || type === 'response.reasoning_summary.done'
	              || type === 'response.reasoning_summary_part.done'
	              || type === 'response.reasoning_text.done'
	              || type === 'response.reasoning.done'
	            ) {
	              const text = event.text || event.part?.text || '';
	              if (text && !thinking.includes(text)) {
	                thinking += (thinking ? '\n\n' : '') + text;
	                const isSummary = type === 'response.reasoning_summary_text.done'
	                  || type === 'response.reasoning_summary.done'
	                  || type === 'response.reasoning_summary_part.done';
	                if (isSummary) options?.onReasoningSummary?.(text);
	                else options?.onThinking?.(text);
	                options?.onModelEvent?.({ type: 'reasoning_done', text, summary: isSummary, nativeType: type, provider: this.id, model });
	              }
	            }

	            // Tool/function call detected
	            if (type === 'response.output_item.added' && event.item?.type === 'function_call') {
	              const tc = {
	                id:       event.item.call_id || `call_${Date.now()}`,
	                type:     'function',
	                function: {
	                  name:      event.item.name || '',
	                  arguments: event.item.arguments || '',
	                },
	                _idx: toolCalls.length,
	              };
	              toolCalls.push(tc);
	              rememberToolCall(tc, event.item, event.output_index);
	              options?.onModelEvent?.({ type: 'tool_call_start', id: tc.id, name: tc.function.name, nativeType: type, provider: this.id, model });
	            }
	
	            // Accumulate function call argument deltas
	            if (type === 'response.function_call_arguments.delta') {
	              const tc = findToolCallForEvent(event);
	              if (tc) {
	                const delta = event.delta || '';
	                tc.function.arguments += delta;
	                if (delta) options?.onModelEvent?.({ type: 'tool_call_delta', id: tc.id, name: tc.function.name, argumentsDelta: delta, nativeType: type, provider: this.id, model });
	              }
	            }

	            if (type === 'response.output_item.done' && event.item?.type === 'reasoning') {
	              const summary = Array.isArray(event.item.summary) ? event.item.summary.map((s: any) => s.text || '').join('\n\n') : '';
	              const reasonText = Array.isArray(event.item.content) ? event.item.content.map((s: any) => s.text || '').join('\n\n') : '';
	              const merged = summary || reasonText;
	              if (merged && !thinking.includes(merged)) {
	                thinking += (thinking ? '\n\n' : '') + merged;
	                if (summary) options?.onReasoningSummary?.(merged);
	                else options?.onThinking?.(merged);
	                options?.onModelEvent?.({ type: 'reasoning_done', text: merged, summary: !!summary, nativeType: type, provider: this.id, model });
	              }
	            }

	            if (
	              (type === 'response.function_call_arguments.done' || type === 'response.output_item.done')
	              && event.item?.type === 'function_call'
	            ) {
	              const tc = findToolCallForEvent(event);
	              if (tc) {
	                tc.function.name = event.item.name || tc.function.name;
	                tc.function.arguments = event.item.arguments || event.arguments || tc.function.arguments;
	                rememberToolCall(tc, event.item, event.output_index);
	                options?.onModelEvent?.({ type: 'tool_call_done', id: tc.id, name: tc.function.name, arguments: tc.function.arguments, nativeType: type, provider: this.id, model });
	              }
	            }
	
	            // response.completed contains the full final snapshot
            if (type === 'response.completed') {
              sawCompleted = true;
              usage = parseUsage(event.response?.usage);
              const outputs = Array.isArray(event.response?.output) ? event.response.output : [];
              outputs.forEach((item: any, index: number) => {
                const streamed = completedItems.get(index);
                if (item.type === 'reasoning' && !item.encrypted_content && streamed?.encrypted_content && streamed.id === item.id) {
                  completedItems.set(index, { ...item, encrypted_content: streamed.encrypted_content });
                } else completedItems.set(index, item);
              });
              outputItemCount = outputs.length;
              outputItemTypes = outputs
                .slice(0, 24)
                .map((item: any) => String(item?.type || 'unknown').slice(0, 80));
              for (const item of outputs) {
	                if (item.type === 'message') {
	                  assistantPhase = item.phase === 'commentary' || item.phase === 'final_answer' ? item.phase : assistantPhase;
	                  assistantItemId = String(item.id || assistantItemId || '');
	                  finalContent = (item.content || [])
	                    .filter((c: any) => c.type === 'output_text')
	                    .map((c: any) => c.text || '')
	                    .join('');
	                }
	                if (item.type === 'reasoning') {
	                  const summary = Array.isArray(item.summary) ? item.summary.map((s: any) => s.text || '').join('\n\n') : '';
	                  const reasonText = Array.isArray(item.content) ? item.content.map((s: any) => s.text || '').join('\n\n') : '';
	                  const merged = summary || reasonText;
	                  if (merged && !thinking.includes(merged)) {
	                    thinking += (thinking ? '\n\n' : '') + merged;
	                    if (summary) options?.onReasoningSummary?.(merged);
	                    else options?.onThinking?.(merged);
	                    options?.onModelEvent?.({ type: 'reasoning_done', text: merged, summary: !!summary, nativeType: 'response.completed', provider: this.id, model });
	                  }
	                }
	                if (item.type === 'function_call') {
	                  // Prefer the complete snapshot over accumulated deltas
	                  const existing = toolCallByCallId.get(String(item.call_id || '').trim())
	                    || toolCalls.find(tc => tc.id === item.call_id);
	                  if (existing) {
	                    existing.function.name      = item.name || existing.function.name;
	                    existing.function.arguments = item.arguments || existing.function.arguments;
	                  } else {
	                    const tc = {
	                      id:       item.call_id || `call_${Date.now()}`,
	                      type:     'function',
	                      function: { name: item.name || '', arguments: item.arguments || '' },
	                    };
	                    toolCalls.push(tc);
	                    rememberToolCall(tc, item);
	                  }
	                }
	              }
              options?.onModelEvent?.({
                type: 'provider_event',
                nativeType: type,
                provider: this.id,
                model,
                data: {
                  sawCompleted: true,
                  eventTypes: eventTypes.slice(),
                  outputItemTypes: outputItemTypes.slice(),
                  outputItemCount,
                  finalTextChars: finalContent.trim().length,
                  toolCallCount: toolCalls.length,
                  usage,
                  ...(finalContent.trim() || toolCalls.length > 0 ? {} : { failureClass: 'empty_completion' }),
                },
              });
            }
          } catch (err) {
            if (err instanceof CodexTerminalEventError) throw err;
            // Skip malformed SSE lines
          }
        }
      }
    } finally {
      reader.releaseLock();
    }

    // Clean up internal tracking index
    toolCalls = toolCalls.map(({ _idx, ...tc }) => tc);

    const diagnostics: CodexStreamDiagnostics = {
      sawCompleted,
      eventTypes: eventTypes.slice(),
      outputItemTypes: outputItemTypes.slice(),
      outputItemCount,
      finalTextChars: finalContent.trim().length,
      toolCallCount: toolCalls.length,
      usage,
    };

    if (!sawCompleted) {
      throw new CodexIncompleteStreamError('openai_codex stream ended before response.completed.', {
        ...diagnostics,
        failureClass: 'missing_completed',
      });
    }
    if (!finalContent.trim() && toolCalls.length === 0) {
      throw new CodexIncompleteStreamError('openai_codex response.completed contained no assistant text or tool calls.', {
        ...diagnostics,
        failureClass: 'empty_completion',
      });
    }

    for (const [index, call] of toolCallByOutputIndex) {
      if (!completedItems.has(index)) completedItems.set(index, {
        type: 'function_call', call_id: call.id, name: call.function.name, arguments: call.function.arguments,
      });
    }
    const blocks = [...completedItems.entries()].sort(([a], [b]) => a - b).map(([, item]) => item)
      .filter(item => item.type === 'message' || item.type === 'function_call' || (item.type === 'reasoning' && item.encrypted_content));
    const nativeCalls = blocks.filter(item => item.type === 'function_call');
    const replayable = toolCalls.length > 0 && nativeCalls.length === toolCalls.length
      && nativeCalls.every((item, index) => item.call_id === toolCalls[index].id)
      && blocks.some(item => item.type === 'reasoning');
    const message: ChatMessage = {
      role: 'assistant',
      ...(replayable ? { providerReplay: { provider: this.id, model, account, blocks } } : {}),
      content: finalContent || null,
      tool_calls: toolCalls.length > 0 ? toolCalls : undefined,
      ...(assistantPhase ? { phase: assistantPhase } : {}),
      ...(assistantItemId ? { item_id: assistantItemId } : {}),
      ...(assistantOutputIndex !== undefined ? { output_index: assistantOutputIndex } : {}),
    };

	    return { message, thinking: thinking || undefined, usage };
	  }

  async generate(prompt: string, model: string, options?: GenerateOptions): Promise<GenerateResult> {
    const messages: ChatMessage[] = [];
    if (options?.system) messages.push({ role: 'system', content: options.system });
    messages.push({ role: 'user', content: prompt });
    const result = await this.chat(messages, model, {
      max_tokens:  options?.max_tokens,
      think:       options?.think,
    });
    return { response: contentToString(result.message.content), usage: result.usage };
  }

  async listModels(): Promise<ModelInfo[]> {
    return CODEX_MODELS.map(name => ({ name }));
  }

  async testConnection(): Promise<boolean> {
    for (const accountId of this.getAccountCandidates()) {
      try {
        const token = await getValidToken(this.configDir, accountId);
        if (String(token || '').trim()) return true;
      } catch {
        // Another configured account may still be connected.
      }
    }
    return false;
  }
}
