/**
 * openai-compat-adapter.ts
 * Implements the OpenAI /v1/chat/completions protocol.
 * Used by: llama.cpp, LM Studio, OpenAI (API key).
 *
 * llama.cpp default:  http://localhost:8080
 * LM Studio default:  http://localhost:1234
 * OpenAI:             https://api.openai.com
 */

import { createHash } from 'node:crypto';
import type { LLMProvider, ChatMessage, ChatOptions, ChatResult, GenerateOptions, GenerateResult, ModelInfo, ModelUsage, ProviderID } from './LLMProvider';
import { responsesTurnAnchor } from './responses-turn-anchor';
import { isToolObservationMessage, pruneHistoryImages } from './history-image-prune';
import { contentToString, splitOnCacheMarker, stripCacheMarker } from './content-utils';
import { getConfig } from '../config/config';
import { appendsInstructionsAfterInput, hasReasoningCapabilityPolicy, isOpenAIResponsesFamily, lowestReasoningEffort, normalizeReasoningEffort, normalizeSpeed, requiresOpenAIResponses } from './reasoning-capabilities';
import { recoverLocalToolCalls } from './local-tool-calls';

// GPT-6.2+ rejects service_tier "flex"; warn once per model when we drop it.
const flexDropWarned = new Set<string>();

// Remove the prompt-cache sentinel from any string message content. OpenAI/xAI
// auto-cache on a stable prefix, so the marker has no API role here and must not
// leak into the model's view of the prompt.
function sanitizeCacheMarkers(messages: ChatMessage[]): ChatMessage[] {
  let touched = false;
  const out = messages.map((m) => {
    if (typeof m.content === 'string' && m.content.indexOf('␞') !== -1) {
      touched = true;
      return { ...m, content: stripCacheMarker(m.content) };
    }
    return m;
  });
  return touched ? out : messages;
}

// Chat Completions needs every result of a tool round right after its calls, but
// a tool's picture is added as a user message as soon as that tool finishes.
function toolResultsBeforeObservations(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  let held: ChatMessage[] = [];
  for (const message of messages) {
    if (message.role === 'tool') out.push(message);
    else if (message.role === 'user') held.push(message);
    else { out.push(...held, message); held = []; }
  }
  return [...out, ...held];
}

// Map Prometheus-internal think hints → OpenAI-style reasoning_effort literal.
// 'xhigh' / 'extra_high' are Codex-only for most providers; xAI additionally
// accepts xhigh for Grok 4.20 multi-agent, handled below by model slug.
const EFFORT_MAP: Record<string, string> = {
  // Legacy disabled/minimal spellings are recovered as the lowest public
  // level. They are not valid selector values or provider IDs anymore.
  none: 'low', minimal: 'low', fast: 'low',
  low: 'low', medium: 'medium', high: 'high',
  xhigh: 'xhigh', extra_high: 'xhigh', max: 'max',
};

// Providers that meaningfully accept a `reasoning_effort` parameter via the
// OpenAI-compat surface. lm_studio / llama_cpp ignore unknown fields, so we
// leave them alone to avoid confusing local servers.
const EFFORT_PROVIDERS = new Set<string>(['openai', 'perplexity', 'xai']);

function normalizeModelSlug(modelName: string): string {
  const name = String(modelName || '').trim().toLowerCase();
  return name.includes('/') ? name.split('/').filter(Boolean).pop() || name : name;
}

function xaiModelSupportsXHighReasoningEffort(modelName: string): boolean {
  const name = normalizeModelSlug(modelName);
  return /^grok-4\.(?:6|7)(?:-|$)/i.test(name)
    || /^grok-4\.20-multi-agent(?:-|$)/i.test(name);
}

function xaiModelSupportsReasoningEffort(modelName: string): boolean {
  const name = normalizeModelSlug(modelName);
  return name === 'grok-latest'
    || /^grok-4\.3(?:-|$)/i.test(name)
    || /^grok-4\.5(?:-|$)/i.test(name)
    || /^grok-4\.6(?:-|$)/i.test(name)
    || /^grok-4\.7(?:-|$)/i.test(name)
    || /^grok-4\.20-multi-agent(?:-|$)/i.test(name)
    || /^grok-3-mini(?:-|$)/i.test(name);
}

function normalizeReasoningEffortForProvider(providerId: string, rawEffort: string, modelName?: string): string {
  const id = String(providerId || '').trim().toLowerCase();
  const normalized = String(rawEffort || '').trim().toLowerCase();
  let effort = EFFORT_MAP[normalized] || 'medium';
  if (id === 'xai') {
    if (effort === 'minimal') effort = 'low';
    if ((normalized === 'xhigh' || normalized === 'extra_high' || normalized === 'max') && xaiModelSupportsXHighReasoningEffort(modelName || '')) {
      effort = 'xhigh';
    } else if (effort === 'xhigh' || effort === 'max') {
      effort = 'high';
    }
  }
  if (id === 'perplexity' && (effort === 'minimal' || effort === 'xhigh' || effort === 'max')) {
    effort = effort === 'minimal' ? 'low' : 'high';
  }
  return effort;
}

function shouldSendReasoningEffort(providerId: string, effort: string, modelName?: string): boolean {
  const id = String(providerId || '').trim().toLowerCase();
  // xAI accepts only real effort levels for supported Grok slugs. Other Grok
  // slugs reject the effort field.
  if (id === 'xai') {
    if (!xaiModelSupportsReasoningEffort(modelName || '')) return false;
    if (xaiModelSupportsXHighReasoningEffort(modelName || '')) {
      return effort === 'low' || effort === 'medium' || effort === 'high' || effort === 'xhigh';
    }
    return effort === 'low' || effort === 'medium' || effort === 'high';
  }
  if (id === 'openai') return !!normalizeReasoningEffort('openai', modelName || '', effort);
  return effort !== 'xhigh' && effort !== 'max';
}

function providerToolLimit(providerId: string): number | null {
  const id = String(providerId || '').trim().toLowerCase();
  if (id === 'xai') return 200;
  return null;
}

function getKnownProviderModelInfo(providerId: string, modelName: string): Partial<ModelInfo> {
  const id = String(providerId || '').trim().toLowerCase();
  const name = String(modelName || '').trim();
  if (id === 'xai') {
    if (/^grok-composer/i.test(name)) {
      return { contextWindowTokens: 200_000, tokenizer: 'openai' };
    }
    if (/^(grok-build-0\.1|grok-code-fast(?:-1)?(?:-\d{4})?)$/i.test(name)) {
      return { contextWindowTokens: 256_000, tokenizer: 'openai' };
    }
    if (/^grok-4\.5(?:-latest)?$/i.test(name)) {
      return { contextWindowTokens: 500_000, tokenizer: 'openai' };
    }
    if (/^grok-4\.6(?:-latest)?$/i.test(name)) {
      return { contextWindowTokens: 500_000, tokenizer: 'openai' };
    }
    if (/^grok-4\.7(?:-latest)?$/i.test(name)) {
      return { contextWindowTokens: 500_000, tokenizer: 'openai' };
    }
    if (/^(grok-4\.3(?:-latest)?|grok-latest)$/i.test(name) || /^grok-4\.20(?:$|-)/i.test(name)) {
      return { contextWindowTokens: 1_000_000, tokenizer: 'openai' };
    }
  }
  return {};
}

function capProviderTools(providerId: string, tools?: any[]): any[] | undefined {
  if (!Array.isArray(tools) || tools.length === 0) return undefined;
  const limit = providerToolLimit(providerId);
  if (!limit || tools.length <= limit) return tools;
  console.warn(`[${providerId}] Capping tool payload from ${tools.length} to ${limit} to respect provider limits.`);
  return tools.slice(0, limit);
}

function isOfficialOpenAIEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(String(endpoint || ''));
    return /(^|\.)api\.openai\.com$/i.test(url.hostname);
  } catch {
    return /api\.openai\.com/i.test(String(endpoint || ''));
  }
}

function supportsOpenAIResponsesReasoning(model: string): boolean {
  return isOpenAIResponsesFamily(model);
}

function parseUsage(data: any, provider: ProviderID): ModelUsage | undefined {
  const usage = data?.usage;
  if (!usage || typeof usage !== 'object') return undefined;
  const inputTokens = Number(usage.prompt_tokens || usage.input_tokens || 0);
  const outputTokens = Number(usage.completion_tokens || usage.output_tokens || 0);
  const reasoningTokens = Number(
    usage.completion_tokens_details?.reasoning_tokens
    || usage.output_tokens_details?.reasoning_tokens
    || usage.reasoning_tokens
    || 0,
  );
  // OpenAI + xAI/Grok auto-cache stable prefixes and report hits here. These are
  // a subset of prompt_tokens (already counted in inputTokens) — surfaced for
  // observability of cache hit-ratio, not added to the total again.
  const cacheReadTokens = Number(
    usage.prompt_tokens_details?.cached_tokens
    || usage.input_tokens_details?.cached_tokens
    || 0,
  );
  // OpenAI includes reasoning in completion tokens. Other compatible APIs can report it separately.
  const totalTokens = Number(usage.total_tokens) || inputTokens + outputTokens + (provider === 'openai' ? 0 : reasoningTokens);
  return {
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheReadTokens,
    totalTokens,
    source: 'provider',
  };
}

export interface OpenAICompatConfig {
  endpoint: string;
  /** Static Bearer token (API key). Leave undefined for OAuth-managed tokens. */
  apiKey?: string;
  /** Called just before each request to get a fresh token (OAuth providers). */
  getToken?: () => Promise<string>;
  /** Ordered Bearer tokens. Retryable auth/quota failures advance to the next token. */
  getAuthCandidates?: () => Promise<Array<{ token: string; label?: string }>>;
  providerId: ProviderID;
  chatCompletionsPath?: string;
  modelsPath?: string;
  defaultHeaders?: Record<string, string>;
  authLabel?: string;
  staticModels?: string[];
  supportsReasoningEffort?: boolean;
}

export class OpenAICompatAdapter implements LLMProvider {
  readonly id: ProviderID;
  private config: OpenAICompatConfig;

  constructor(config: OpenAICompatConfig) {
    this.id = config.providerId;
    this.config = config;
  }

  private async getAuthHeader(): Promise<string | null> {
    if (this.config.getToken) {
      const token = await this.config.getToken();
      return `Bearer ${token}`;
    }
    if (this.config.apiKey) {
      return `Bearer ${this.config.apiKey}`;
    }
    return null;
  }

  private async resolveAuthCandidates(): Promise<Array<{ token: string; label?: string }>> {
    if (this.config.getAuthCandidates) {
      const values = await this.config.getAuthCandidates();
      const seen = new Set<string>();
      return values.filter((candidate) => {
        const token = String(candidate?.token || '').trim();
        if (!token || seen.has(token)) return false;
        candidate.token = token;
        seen.add(token);
        return true;
      });
    }
    const auth = await this.getAuthHeader();
    return auth ? [{ token: auth.replace(/^Bearer\s+/i, ''), label: this.config.authLabel }] : [];
  }

  private isRetryableCredentialFailure(status: number, text: string): boolean {
    if ([401, 402, 403, 408, 409, 429].includes(status) || status >= 500) return true;
    return /(?:insufficient|exhausted|out of)\s+(?:credits?|quota)|(?:credits?|quota|balance|billing).{0,80}(?:insufficient|exhausted|empty|limit|required|too low)/i.test(text);
  }

  private async fetchWithAuthFallback(url: string, init: RequestInit): Promise<{ response: Response; errorText: string; label?: string }> {
    const candidates = await this.resolveAuthCandidates();
    const attempts: Array<{ token?: string; label?: string }> = candidates.length ? candidates : [{}];
    let last: { response: Response; errorText: string; label?: string } | null = null;
    for (let index = 0; index < attempts.length; index += 1) {
      const candidate = attempts[index];
      const headers = new Headers(init.headers || {});
      if (candidate.token) headers.set('Authorization', `Bearer ${candidate.token}`);
      const response = await fetch(url, { ...init, headers });
      if (response.ok) return { response, errorText: '', label: candidate.label };
      const errorText = await response.text().catch(() => '');
      last = { response, errorText, label: candidate.label };
      const hasNext = index + 1 < attempts.length;
      if (!hasNext || !this.isRetryableCredentialFailure(response.status, errorText)) break;
      console.warn(`[${this.id}] Credential ${candidate.label || index + 1} failed (${response.status}); trying the next configured account.`);
    }
    return last!;
  }

  /**
   * xAI routes a request to a server holding its prompt cache only when it
   * carries a conversation id; without one Grok calls landed on cold servers
   * (0% cache hit on 343 calls, 2026-12-02..09). Opaque per session + model.
   */
  private cacheRoutingHeaders(model: string, options?: ChatOptions): Record<string, string> {
    const sessionId = String(options?.sessionId || '').trim();
    if (this.id !== 'xai' || !sessionId) return {};
    const convId = createHash('sha256').update(JSON.stringify(['grok-conv-v1', sessionId, String(model || '')])).digest('hex').slice(0, 32);
    return { 'x-grok-conv-id': convId };
  }

  private async post(path: string, body: object, extraHeaders: Record<string, string> = {}): Promise<any> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(this.config.defaultHeaders || {}),
      ...extraHeaders,
    };

    const url = `${this.config.endpoint.replace(/\/$/, '')}${path}`;
    const result = await this.fetchWithAuthFallback(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(300_000),
    });
    const response = result.response;

    if (!response.ok) {
      const authLabel = result.label || this.config.authLabel;
      throw new Error(`${this.id} API error ${response.status}${authLabel ? ` via ${authLabel}` : ''}: ${result.errorText.slice(0, 200)}`);
    }
    return response.json();
  }

  private async get(path: string): Promise<any> {
    const headers: Record<string, string> = {
      ...(this.config.defaultHeaders || {}),
    };

    const url = `${this.config.endpoint.replace(/\/$/, '')}${path}`;
    const result = await this.fetchWithAuthFallback(url, {
      headers,
      signal: AbortSignal.timeout(10_000),
    });
    const response = result.response;

    if (!response.ok) {
      const authLabel = result.label || this.config.authLabel;
      throw new Error(`${this.id} API error ${response.status}${authLabel}`);
    }
    return response.json();
  }

  async chat(messages: ChatMessage[], model: string, options?: ChatOptions): Promise<ChatResult> {
    // OpenAI Codex OAuth requires a specific system prompt to validate CLI authorization
    const prunedMessages = pruneHistoryImages(messages).messages;
    let finalMessages = sanitizeCacheMarkers(prunedMessages);
    if (this.id === 'openai_codex') {
      const CODEX_SYSTEM = 'You are Codex, based on GPT-5. You are running as a coding agent in the Codex CLI on a user\'s local machine.';
      const hasSystem = prunedMessages.length > 0 && prunedMessages[0].role === 'system';
      const systemContent = hasSystem ? contentToString(prunedMessages[0].content) : '';
      if (!hasSystem) {
        finalMessages = [{ role: 'system', content: CODEX_SYSTEM }, ...prunedMessages];
      } else if (!systemContent.includes('Codex')) {
        const mergedSystem = systemContent ? `${CODEX_SYSTEM}\n\n${systemContent}` : CODEX_SYSTEM;
        finalMessages = [{ role: 'system', content: mergedSystem }, ...prunedMessages.slice(1)];
      }
    }
	    const body: any = {
	      model,
	      messages: toolResultsBeforeObservations(finalMessages),
	      temperature: options?.temperature ?? 0.25,
	      max_tokens: options?.max_tokens ?? 512,
	      stream: !!options?.onToken,
    };
    const speedCfg = (getConfig().getConfig() as any)?.llm?.providers?.[this.id] || {};
    const configuredSpeed = options?.speed || speedCfg.speed || (speedCfg.fast_mode === true ? 'fast' : 'standard');
    if (normalizeSpeed(this.id, model, configuredSpeed) === 'fast') body.service_tier = 'priority';
	    // frequency_penalty removed: grok-4.3+ rejects the parameter with a 400 error.
	    // Reasoning effort: only forward for providers that implement it.
    if (this.config.supportsReasoningEffort ?? EFFORT_PROVIDERS.has(this.id as string)) {
	      let rawEffort: string | undefined;
	      if (options?.think === false) {
	        rawEffort = undefined;
	      } else if (typeof options?.think === 'string') {
	        rawEffort = options.think;
	      } else {
	        const cfgRoot = getConfig().getConfig() as any;
	        const provCfg = cfgRoot?.llm?.providers?.[this.id] || {};
	        if (typeof provCfg.reasoning_effort === 'string') {
	          rawEffort = provCfg.reasoning_effort.trim();
	        }
	      }
	      if (rawEffort) {
	        // Explicit none: 'none' where the model lists it, else the lowest effort the model lists.
	        // Unlisted models get no effort field.
	        const explicitNone = rawEffort.trim().toLowerCase() === 'none' && hasReasoningCapabilityPolicy(this.id);
	        const effort = explicitNone ? lowestReasoningEffort(this.id, model) : normalizeReasoningEffortForProvider(this.id, rawEffort, model);
	        if (effort && shouldSendReasoningEffort(this.id, effort, model)) body.reasoning_effort = effort;
	      }
	    }
    const cappedTools = capProviderTools(this.id, options?.tools);
    if (cappedTools?.length) {
      body.tools = cappedTools;
      const cfgRoot2 = getConfig().getConfig() as any;
      const configuredToolChoice = String(cfgRoot2?.llm?.providers?.[this.id]?.tool_choice || '').trim();
      const lastMsg = finalMessages[finalMessages.length - 1];
      if (configuredToolChoice === 'auto') {
        // User opted in to auto — let model decide whether to call a tool or speak first.
        // After a tool result the model always needs 'auto' to write a final reply.
        body.tool_choice = 'auto';
      } else {
        // Default: force 'required' on the first user turn so the model acts immediately,
        // then 'auto' after tool results (and their pictures) so it can write a final reply.
        body.tool_choice = lastMsg?.role === 'user' && !isToolObservationMessage(lastMsg) ? 'required' : 'auto';
      }
    }

    // GPT-6.2+ Responses input keeps the cache marker so buildResponsesInput can
    // split the stable prompt from the per-turn tail (it strips markers itself).
    const responsesMessages = appendsInstructionsAfterInput(model) ? prunedMessages : finalMessages;
    // GPT-6+ (Astra/Sol/Luna/Terra, 6.x) tool calls require Responses. The SSE
    // reader also collects a complete result for callers without token callbacks.
    if (this.id === 'openai' && requiresOpenAIResponses(model)) {
      return this.streamOpenAIResponses(responsesMessages, model, body, options);
    }
	    if (body.stream) {
	      if (
	        this.id === 'openai'
	        && isOfficialOpenAIEndpoint(this.config.endpoint)
	        && supportsOpenAIResponsesReasoning(model)
	        && (options?.onThinking || options?.onReasoningSummary || body.reasoning_effort)
	      ) {
	        return this.streamOpenAIResponses(responsesMessages, model, body, options);
	      }
	      return this.streamChatCompletions(body, options);
	    }

		    const data = await this.post(this.config.chatCompletionsPath || '/v1/chat/completions', body, this.cacheRoutingHeaders(model, options));
    const choice = data.choices?.[0];
    const message: ChatMessage = {
      role: 'assistant',
      content: choice?.message?.content ?? '',
      tool_calls: ['lm_studio', 'llama_cpp'].includes(this.id)
        ? recoverLocalToolCalls(contentToString(choice?.message?.content ?? ''), choice?.message?.tool_calls, options?.tools)
        : choice?.message?.tool_calls,
    };
	    return { message, usage: parseUsage(data, this.id), ...(choice?.finish_reason === 'length' ? { stopReason: 'max_tokens' } : {}) };
	  }

	  private async streamChatCompletions(body: any, options?: ChatOptions): Promise<ChatResult> {
	    const headers: Record<string, string> = { 'Content-Type': 'application/json', ...this.cacheRoutingHeaders(body?.model, options) };

		    const url = `${this.config.endpoint.replace(/\/$/, '')}${this.config.chatCompletionsPath || '/v1/chat/completions'}`;
	    const result = await this.fetchWithAuthFallback(url, {
	      method: 'POST',
	      headers,
	      body: JSON.stringify(body),
	      signal: AbortSignal.timeout(300_000),
	    });
	    const response = result.response;

	    if (!response.ok) {
	      const authLabel = result.label || this.config.authLabel;
	      throw new Error(`${this.id} API error ${response.status}${authLabel ? ` via ${authLabel}` : ''}: ${result.errorText.slice(0, 200)}`);
	    }

	    const reader = response.body?.getReader();
	    if (!reader) throw new Error(`${this.id} API error: no streaming response body`);

	    const decoder = new TextDecoder();
	    let buffer = '';
	    let content = '';
	    let thinking = '';
	    const toolCalls: any[] = [];
	    let usage: ModelUsage | undefined;
        let truncated = false;

	    const ensureToolCall = (idx: number) => {
	      if (!toolCalls[idx]) {
	        toolCalls[idx] = {
	          id: '',
	          type: 'function',
	          function: { name: '', arguments: '' },
	        };
	      }
	      return toolCalls[idx];
	    };

	    try {
	      while (true) {
	        const { done, value } = await reader.read();
	        if (done) break;
	        buffer += decoder.decode(value, { stream: true });
	        const lines = buffer.split('\n');
	        buffer = lines.pop() || '';

	        for (const line of lines) {
	          if (!line.startsWith('data: ')) continue;
	          const data = line.slice(6).trim();
	          if (!data || data === '[DONE]') continue;
	          try {
	            const event = JSON.parse(data);
	            if (event.usage) usage = parseUsage(event, this.id);
	            if (event.choices?.[0]?.finish_reason === 'length') truncated = true;
                const delta = event.choices?.[0]?.delta || {};
	            const textDelta = delta.content || '';
	            if (textDelta) {
	              content += textDelta;
	              options?.onToken?.(textDelta);
	              options?.onModelEvent?.({ type: 'assistant_delta', text: textDelta, nativeType: 'chat.completion.chunk', provider: this.id, model: body.model });
	            }

	            const thinkingDelta =
	              delta.reasoning_summary
	              || delta.reasoning_content
	              || delta.reasoning
	              || delta.reasoning_text
	              || '';
	            const reasoningIsSummary = Boolean(delta.reasoning_summary)
	              || (this.id === 'xai' && Boolean(
	                delta.reasoning_content || delta.reasoning || delta.reasoning_text,
	              ));
	            // xAI exposes Grok's user-visible reasoning on the compatible
	            // chat-completions path as reasoning_content. Keep it on the
	            // same summary lane as OpenAI Responses so the UI can retain
	            // the active summary instead of dropping it as private thinking.
	            if (thinkingDelta) {
	              thinking += thinkingDelta;
	              if (reasoningIsSummary) options?.onReasoningSummary?.(thinkingDelta);
	              else options?.onThinking?.(thinkingDelta);
	              options?.onModelEvent?.({ type: 'reasoning_delta', text: thinkingDelta, summary: reasoningIsSummary, nativeType: 'chat.completion.chunk', provider: this.id, model: body.model });
	            }

	            if (Array.isArray(delta.tool_calls)) {
	              for (const tc of delta.tool_calls) {
	                const idx = Number.isFinite(Number(tc.index)) ? Number(tc.index) : toolCalls.length;
	                const acc = ensureToolCall(idx);
	                if (tc.id) acc.id = tc.id;
	                if (tc.type) acc.type = tc.type;
	                if (tc.function?.name) acc.function.name += tc.function.name;
	                if (tc.function?.arguments) acc.function.arguments += tc.function.arguments;
	                if (tc.function?.name) {
	                  options?.onModelEvent?.({ type: 'tool_call_start', id: acc.id || `call_${idx}`, name: acc.function.name, nativeType: 'delta.tool_calls', provider: this.id, model: body.model });
	                }
	                if (tc.function?.arguments) {
	                  options?.onModelEvent?.({ type: 'tool_call_delta', id: acc.id || `call_${idx}`, name: acc.function.name, argumentsDelta: tc.function.arguments, nativeType: 'delta.tool_calls', provider: this.id, model: body.model });
	                }
	              }
	            }
	          } catch {
	            // Skip malformed streaming chunks.
	          }
	        }
	      }
	    } finally {
	      reader.releaseLock();
	    }

	    const normalizedToolCalls = toolCalls
	      .filter(Boolean)
	      .map((tc, idx) => ({
	        id: tc.id || `call_${Date.now()}_${idx}`,
	        type: 'function' as const,
	        function: {
	          name: tc.function?.name || '',
	          arguments: tc.function?.arguments || '',
	        },
	      }))
	      .filter(tc => tc.function.name);
	    for (const tc of normalizedToolCalls) {
	      options?.onModelEvent?.({ type: 'tool_call_done', id: tc.id, name: tc.function.name, arguments: tc.function.arguments, nativeType: 'delta.tool_calls.done', provider: this.id, model: body.model });
	    }

	    const message: ChatMessage = {
	      role: 'assistant',
	      content,
	      tool_calls: ['lm_studio', 'llama_cpp'].includes(this.id)
          ? recoverLocalToolCalls(content, normalizedToolCalls, options?.tools)
          : normalizedToolCalls.length > 0 ? normalizedToolCalls : undefined,
	    };
	    return { message, thinking: thinking || undefined, usage, ...(truncated ? { stopReason: 'max_tokens' } : {}) };
	  }

	  private buildResponsesInput(messages: ChatMessage[], model = '', account = '', turnUserOrdinal?: number): { instructions: string; input: any[] } {
	    const leadingDeveloper = !!model && appendsInstructionsAfterInput(model);
	    const firstSystem = leadingDeveloper ? messages.find(m => m.role === 'system') : undefined;
	    const { stable, volatile } = splitOnCacheMarker(firstSystem ? contentToString(firstSystem.content) : '');
	    const systemParts: string[] = [];
	    const input: any[] = [];
	    for (const m of sanitizeCacheMarkers(messages)) {
	      if (m.role === 'system') {
	        const text = contentToString(m.content);
	        if (text.trim()) systemParts.push(text);
	        continue;
	      }
	      if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
	        // Replay native items (incl. encrypted reasoning) only on the exact
	        // provider/model/credential that produced them, and only while the
	        // replayed function_call ids still match tool_calls; else fall back.
	        const replay = m.providerReplay;
	        const replayCallIds = (replay?.blocks || []).filter((b: any) => b?.type === 'function_call').map((b: any) => b.call_id);
	        if (replay?.provider === this.id && replay.model === model && replay.account === account && replay.blocks?.length
	          && replayCallIds.length === m.tool_calls.length && m.tool_calls.every((tc, i) => tc.id === replayCallIds[i])) {
	          for (const item of replay.blocks) input.push(item);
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
	          input.push({
	            type: 'function_call',
	            call_id: tc.id || `call_${Date.now()}`,
	            name: tc.function?.name || '',
	            arguments: tc.function?.arguments || '{}',
	          });
	        }
	        continue;
	      }
	      if (m.role === 'tool') {
	        const callId = String(m.tool_call_id || '').trim();
	        if (!callId) {
	          input.push({
	            role: 'assistant',
	            content: `[tool-note:${String(m.name || 'tool').slice(0, 80)}] ${typeof m.content === 'string' ? m.content : contentToString(m.content)}`.slice(0, 12000),
	          });
	          continue;
	        }
	        input.push({
	          type: 'function_call_output',
	          call_id: callId,
	          output: typeof m.content === 'string' ? m.content : contentToString(m.content),
	        });
	        continue;
	      }
	      if (Array.isArray(m.content)) {
	        input.push({
	          role: m.role,
	          content: m.content.map((part: any) => {
	            if (part?.type === 'text') return { type: 'input_text', text: String(part.text || '') };
	            if (part?.type === 'image_url') return { type: 'input_image', image_url: String(part.image_url?.url || '') };
	            return { type: 'input_text', text: contentToString(part) };
	          }),
	        });
	        continue;
	      }
	      input.push({ role: m.role, content: typeof m.content === 'string' ? m.content : '' });
	    }
	    const instructions = systemParts.join('\n\n');
	    if (!leadingDeveloper || !instructions) return { instructions, input };
	    // GPT-6.2+ appends top-level instructions after input, outside the cached
	    // prefix. Lead with the stable prompt as a developer item and splice the
	    // per-turn tail at the turn boundary, as Codex does.
	    const lead = stripCacheMarker(stable).trim();
	    if (!lead || !volatile.trim()) return { instructions: '', input: [{ role: 'developer', content: instructions }, ...input] };
	    const tail = [stripCacheMarker(volatile).trim(), ...systemParts.slice(1)].filter(Boolean).join('\n\n');
	    const latestUser = responsesTurnAnchor(input, turnUserOrdinal);
	    const at = latestUser >= 0 ? latestUser : input.length;
	    return { instructions: '', input: [{ role: 'developer', content: lead }, ...input.slice(0, at), { role: 'developer', content: tail }, ...input.slice(at)] };
	  }

	  private async streamOpenAIResponses(
	    messages: ChatMessage[],
	    model: string,
	    chatBody: any,
	    options?: ChatOptions,
	  ): Promise<ChatResult> {
	    const requestedEffort = String(chatBody.reasoning_effort || options?.think || 'medium');
	    // Explicit none uses only the model's lowest listed effort; unlisted models get no effort.
	    const effort = requestedEffort.trim().toLowerCase() === 'none'
	      ? lowestReasoningEffort(this.id, model)
	      : (EFFORT_MAP[requestedEffort] || 'medium');
	    const body: any = {
	      model,
	      input: [],
	      stream: true,
	      store: false,
	      // store:false drops reasoning server-side; ask for the encrypted copy so
	      // tool rounds can replay it (same as openai-codex-adapter).
	      include: ['reasoning.encrypted_content'],
	      max_output_tokens: chatBody.max_tokens,
	      reasoning: effort ? { effort, summary: 'auto' } : { summary: 'auto' },
	    };
	    const leadingDeveloper = appendsInstructionsAfterInput(model);
    if (chatBody.service_tier === 'flex' && leadingDeveloper) {
      // GPT-6.2+ rejects flex; fall back to the default tier instead of failing.
      if (!flexDropWarned.has(model)) {
        flexDropWarned.add(model);
        console.warn(`[${this.id}] service_tier "flex" is not supported by ${model}; using the default tier.`);
      }
    } else if (chatBody.service_tier) body.service_tier = chatBody.service_tier;
	    if (!supportsOpenAIResponsesReasoning(model) && typeof chatBody.temperature === 'number') {
	      body.temperature = chatBody.temperature;
	    }
    const cappedTools = capProviderTools(this.id, options?.tools);
    if (cappedTools?.length) {
      // strict:false: see openai-codex-adapter. The Responses API otherwise
      // decodes as if every optional property were required.
      body.tools = cappedTools.map((t: any) => ({
	        type: 'function',
	        name: t.function?.name || t.name,
	        description: t.function?.description || t.description || '',
	        parameters: t.function?.parameters || t.parameters || {},
	        strict: false,
	      }));
	      body.tool_choice = chatBody.tool_choice || 'auto';
	      body.parallel_tool_calls = true;
	    }

	    const url = `${this.config.endpoint.replace(/\/$/, '')}/v1/responses`;
	    // Same credential failover as Chat Completions; the input (and its replay)
	    // is rebuilt per candidate so replay is keyed to the account that answers.
	    const candidates = await this.resolveAuthCandidates();
	    const attempts: Array<{ token?: string; label?: string }> = candidates.length ? candidates : [{}];
	    let response!: Response;
	    let account = '';
	    for (let index = 0; index < attempts.length; index += 1) {
	      const candidate = attempts[index];
	      const auth = candidate.token ? `Bearer ${candidate.token}` : '';
	      account = auth ? createHash('sha256').update(auth).digest('hex').slice(0, 16) : '';
	      const built = this.buildResponsesInput(messages, model, account, options?.turnUserOrdinal);
	      // Fresh input per candidate; on GPT-6.2+ the system prompt is already the
	      // leading developer item, so no top-level instructions are sent.
	      body.input = built.input;
	      if (built.instructions && !leadingDeveloper) body.instructions = built.instructions;
	      else delete body.instructions;
	      response = await fetch(url, {
	        method: 'POST',
	        headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: auth } : {}) },
	        body: JSON.stringify(body),
	        signal: options?.abortSignal || AbortSignal.timeout(300_000),
	      });
	      if (response.ok) break;
	      const text = await response.text().catch(() => '');
	      if (index + 1 < attempts.length && this.isRetryableCredentialFailure(response.status, text)) {
	        console.warn(`[${this.id}] Credential ${candidate.label || index + 1} failed (${response.status}); trying the next configured account.`);
	        continue;
	      }
	      throw new Error(`${this.id} Responses API error ${response.status}: ${text.slice(0, 300)}`);
	    }

	    const reader = response.body?.getReader();
	    if (!reader) throw new Error(`${this.id} Responses API error: no streaming response body`);

	    const decoder = new TextDecoder();
	    let buffer = '';
	    let content = '';
	    let thinking = '';
	    let usage: ModelUsage | undefined;
	    let toolCalls: any[] = [];
	    let assistantPhase: 'commentary' | 'final_answer' | undefined;
	    let assistantItemId = '';
	    let assistantOutputIndex: number | undefined;
	    const toolCallByOutputIndex = new Map<number, any>();
	    // Finished output items by output_index, kept verbatim for native replay.
	    const completedItems = new Map<number, any>();
	    let sawCompleted = false;
	    let failure = '';
	    let finalItemText = '';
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
	    const emitReasoning = (delta: any, summary = true) => {
	      const text = String(delta || '');
	      if (!text) return;
	      thinking += text;
	      if (summary) options?.onReasoningSummary?.(text);
	      else options?.onThinking?.(text);
	      options?.onModelEvent?.({ type: 'reasoning_delta', text, summary, nativeType: summary ? 'response.reasoning_summary_text.delta' : 'response.reasoning_text.delta', provider: this.id, model });
	    };

	    try {
	      while (true) {
	        const { done, value } = await reader.read();
	        if (done) break;
	        buffer += decoder.decode(value, { stream: true });
	        const lines = buffer.split('\n');
	        buffer = lines.pop() || '';
	        for (const line of lines) {
	          if (!line.startsWith('data: ')) continue;
	          const data = line.slice(6).trim();
	          if (!data || data === '[DONE]') continue;
	          try {
	            const event = JSON.parse(data);
	            const type = String(event.type || '');
	            if (type === 'response.failed' || type === 'error' || type === 'response.incomplete') {
	              // Do not pass a partial call to dispatch, or turn an explicit API error into empty success.
	              const code = event.response?.error?.code ?? event.code ?? event.error?.code ?? event.response?.incomplete_details?.reason;
	              failure = `${type}: ${/^[a-z0-9_]{1,64}$/i.test(String(code || '')) ? code : 'unknown'}`;
	            }
	            if (type === 'response.output_item.done' && event.item && typeof event.output_index === 'number') {
	              completedItems.set(event.output_index, event.item);
	            }
	            if (type === 'response.output_item.added' && event.item?.type === 'message') {
	              assistantPhase = event.item.phase === 'commentary' || event.item.phase === 'final_answer' ? event.item.phase : assistantPhase;
	              assistantItemId = String(event.item.id || event.item_id || assistantItemId || '');
	              assistantOutputIndex = typeof event.output_index === 'number' ? event.output_index : assistantOutputIndex;
	              options?.onModelEvent?.({ type: 'assistant_item_start', itemId: assistantItemId || undefined, outputIndex: assistantOutputIndex, phase: assistantPhase, nativeType: type, provider: this.id, model });
	            }
	            if (type === 'response.output_text.delta') {
	              const delta = String(event.delta || '');
	              if (delta) {
	                content += delta;
	                options?.onToken?.(delta);
	                options?.onModelEvent?.({ type: 'assistant_delta', text: delta, itemId: String(event.item_id || assistantItemId || '') || undefined, outputIndex: typeof event.output_index === 'number' ? event.output_index : assistantOutputIndex, phase: assistantPhase, nativeType: type, provider: this.id, model });
	              }
	            }
	            if (type === 'response.output_item.done' && event.item?.type === 'message') {
	              const itemText = Array.isArray(event.item.content)
	                ? event.item.content.filter((part: any) => part?.type === 'output_text').map((part: any) => part.text || '').join('')
	                : '';
	              assistantPhase = event.item.phase === 'commentary' || event.item.phase === 'final_answer' ? event.item.phase : assistantPhase;
	              assistantItemId = String(event.item.id || event.item_id || assistantItemId || '');
	              assistantOutputIndex = typeof event.output_index === 'number' ? event.output_index : assistantOutputIndex;
	              if (itemText && assistantPhase === 'final_answer') finalItemText = itemText;
	              options?.onModelEvent?.({ type: 'assistant_item_done', text: itemText || undefined, itemId: assistantItemId || undefined, outputIndex: assistantOutputIndex, phase: assistantPhase, nativeType: type, provider: this.id, model });
	            }
	            if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_summary.delta') {
	              emitReasoning(event.delta || event.text, true);
	            }
	            if (type === 'response.reasoning_text.delta' || type === 'response.reasoning.delta') {
	              emitReasoning(event.delta || event.text, false);
	            }
	            if (
	              type === 'response.reasoning_summary_text.done'
	              || type === 'response.reasoning_summary.done'
	              || type === 'response.reasoning_summary_part.done'
	              || type === 'response.reasoning_text.done'
	              || type === 'response.reasoning.done'
	            ) {
	              const text = String(event.text || event.delta || event.part?.text || '');
	              if (text && !thinking.includes(text)) emitReasoning(text, !type.includes('reasoning_text'));
	            }
	            if (type === 'response.output_item.done' && event.item?.type === 'reasoning') {
	              const summary = Array.isArray(event.item.summary) ? event.item.summary.map((s: any) => s.text || '').join('\n\n') : '';
	              const reasonText = Array.isArray(event.item.content) ? event.item.content.map((s: any) => s.text || '').join('\n\n') : '';
	              const merged = summary || reasonText;
	              if (merged && !thinking.includes(merged)) emitReasoning(merged, !!summary);
	            }
	            if (type === 'response.output_item.added' && event.item?.type === 'function_call') {
	              const tc = {
	                id: event.item.call_id || `call_${Date.now()}`,
	                type: 'function',
	                function: { name: event.item.name || '', arguments: event.item.arguments || '' },
	              };
	              toolCalls.push(tc);
	              rememberToolCall(tc, event.item, event.output_index);
	              options?.onModelEvent?.({ type: 'tool_call_start', id: tc.id, name: tc.function.name, nativeType: type, provider: this.id, model });
	            }
	            if (type === 'response.function_call_arguments.delta') {
	              const tc = findToolCallForEvent(event);
	              if (tc) {
	                const delta = event.delta || '';
	                tc.function.arguments += delta;
	                if (delta) options?.onModelEvent?.({ type: 'tool_call_delta', id: tc.id, name: tc.function.name, argumentsDelta: delta, nativeType: type, provider: this.id, model });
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
	            if (type === 'response.completed') {
	              usage = parseUsage(event.response, this.id);
	              sawCompleted = true;
	              const outputs = Array.isArray(event.response?.output) ? event.response.output : [];
	              outputs.forEach((item: any, index: number) => {
	                const streamed = completedItems.get(index);
	                if (item?.type === 'reasoning' && !item.encrypted_content && streamed?.encrypted_content && streamed.id === item.id) {
	                  completedItems.set(index, { ...item, encrypted_content: streamed.encrypted_content });
	                } else completedItems.set(index, item);
	              });
	              for (const item of outputs) {
	                if (item.type === 'message') {
	                  assistantPhase = item.phase === 'commentary' || item.phase === 'final_answer' ? item.phase : assistantPhase;
	                  assistantItemId = String(item.id || assistantItemId || '');
	                  content = (item.content || [])
	                    .filter((c: any) => c.type === 'output_text')
	                    .map((c: any) => c.text || '')
	                    .join('');
	                }
	                if (item.type === 'reasoning') {
	                  const summary = Array.isArray(item.summary) ? item.summary.map((s: any) => s.text || '').join('\n\n') : '';
	                  const reasonText = Array.isArray(item.content) ? item.content.map((s: any) => s.text || '').join('\n\n') : '';
	                  const merged = summary || reasonText;
	                  if (merged && !thinking.includes(merged)) emitReasoning(merged, !!summary);
	                }
	                if (item.type === 'function_call') {
	                  const existing = toolCallByCallId.get(String(item.call_id || '').trim()) || toolCalls.find(tc => tc.id === item.call_id);
	                  if (existing) {
	                    existing.function.name = item.name || existing.function.name;
	                    existing.function.arguments = item.arguments || existing.function.arguments;
	                  } else {
	                    const tc = {
	                      id: item.call_id || `call_${Date.now()}`,
	                      type: 'function',
	                      function: { name: item.name || '', arguments: item.arguments || '' },
	                    };
	                    toolCalls.push(tc);
	                    rememberToolCall(tc, item);
	                  }
	                }
	              }
	            }
	          } catch {
	            // Skip malformed SSE chunks.
	          }
	        }
	      }
	    } finally {
	      reader.releaseLock();
	    }

	    toolCalls = toolCalls.filter(tc => tc?.function?.name);
	    if (failure) throw new Error(`OpenAI Responses ${failure}`);
	    if (toolCalls.length) {
	      const finished = new Map<string, any>();
	      for (const item of completedItems.values()) {
	        if (item?.type !== 'function_call') continue;
	        if (!item.call_id || !item.name || typeof item.arguments !== 'string' || (item.status != null && item.status !== 'completed') || finished.has(item.call_id))
	          throw new Error('OpenAI Responses stream ended with unfinished tool calls');
	        finished.set(item.call_id, item);
	      }
	      const seen = new Set<string>();
	      toolCalls = toolCalls.filter(tc => {
	        const final = finished.get(tc.id);
	        if (!final || final.name !== tc.function.name) throw new Error('OpenAI Responses stream ended with unfinished tool calls');
	        if (seen.has(tc.id)) return false;
	        seen.add(tc.id);
	        tc.function.arguments = final.arguments;
	        return true;
	      });
	    }
	    if (!content.trim() && !toolCalls.length) {
	      if (sawCompleted && finalItemText) content = finalItemText;
	      else console.warn(`[OpenAI Responses] No text or tools: ${sawCompleted ? 'empty_completion' : 'missing_terminal_event'}`);
	    }
	    // Native replay (as openai-codex-adapter): finished items verbatim in output
	    // order, only for a completed response whose calls match toolCalls exactly.
	    const replayBlocks = [...completedItems.entries()].sort(([a], [b]) => a - b).map(([, item]) => item)
	      .filter(item => item?.type === 'message' || item?.type === 'function_call' || (item?.type === 'reasoning' && item.encrypted_content));
	    const nativeCalls = replayBlocks.filter(item => item.type === 'function_call');
	    const replayable = sawCompleted && toolCalls.length > 0 && nativeCalls.length === toolCalls.length
	      && nativeCalls.every((item, index) => item.call_id === toolCalls[index].id)
	      && replayBlocks.some(item => item.type === 'reasoning');
	    const message: ChatMessage = {
	      role: 'assistant',
	      content,
	      tool_calls: toolCalls.length > 0 ? toolCalls : undefined,
	      ...(assistantPhase ? { phase: assistantPhase } : {}),
	      ...(assistantItemId ? { item_id: assistantItemId } : {}),
	      ...(assistantOutputIndex !== undefined ? { output_index: assistantOutputIndex } : {}),
	      ...(replayable ? { providerReplay: { provider: this.id, model, account, blocks: replayBlocks } } : {}),
	    };
	    return { message, thinking: thinking || undefined, usage };
	  }

  async generate(prompt: string, model: string, options?: GenerateOptions): Promise<GenerateResult> {
    // OpenAI-compat servers don't have a /completions generate endpoint equivalent
    // so we wrap as a chat call with system + user message.
    const messages: ChatMessage[] = [];
    if (options?.system) messages.push({ role: 'system', content: options.system });
    messages.push({ role: 'user', content: prompt });

    const body: any = {
      model,
      messages,
      temperature: options?.temperature ?? 0.3,
      max_tokens: options?.max_tokens ?? 512,
      stream: false,
    };
    if (options?.format === 'json') {
      body.response_format = { type: 'json_object' };
    }
    if (this.id === 'openai' && requiresOpenAIResponses(model)) {
      delete body.temperature;
      body.max_completion_tokens = body.max_tokens;
      delete body.max_tokens;
      const effort = normalizeReasoningEffort('openai', model, options?.think);
      if (effort) body.reasoning_effort = effort;
    }

	    const data = await this.post(this.config.chatCompletionsPath || '/v1/chat/completions', body);
    const content = data.choices?.[0]?.message?.content ?? '';
    return { response: contentToString(content), usage: parseUsage(data, this.id) };
  }

	  async listModels(): Promise<ModelInfo[]> {
	    try {
	      const data = await this.get(this.config.modelsPath || '/v1/models');
	      const models: ModelInfo[] = (data.data || []).map((m: any) => ({
	        name: m.id,
	        contextWindowTokens: Number(m.context_window || m.contextWindowTokens || m.context_length || m.max_context_length) || undefined,
	        maxOutputTokens: Number(m.max_output_tokens || m.maxOutputTokens || m.output_token_limit) || undefined,
	      }));
        if (this.id === 'xai' && this.config.staticModels?.length) {
          const byName = new Map(models.map((model) => [model.name, model]));
          return this.config.staticModels.map((name): ModelInfo => ({
            ...(byName.get(name) || ({ name })),
            ...getKnownProviderModelInfo(this.id, name),
          }));
        }
        return models;
	    } catch {
	      return (this.config.staticModels || []).map((name) => ({ name, ...getKnownProviderModelInfo(this.id, name) }));
	    }
	  }

	  async testConnection(): Promise<boolean> {
	    try {
	      await this.get(this.config.modelsPath || '/v1/models');
	      return true;
	    } catch {
	      const fallbackModel = this.config.staticModels?.[0];
	      if (!fallbackModel) return false;
	      try {
	        await this.post(this.config.chatCompletionsPath || '/v1/chat/completions', {
	          model: fallbackModel,
	          messages: [{ role: 'user', content: 'Reply with pong only.' }],
	          max_tokens: 8,
	          temperature: 0,
	          stream: false,
	        });
	        return true;
	      } catch {
	        return false;
	      }
	    }
	  }
}
