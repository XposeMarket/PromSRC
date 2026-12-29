/**
 * ollama-client.ts
 *
 * COMPATIBILITY SHIM — all existing code (reactor.ts, manager.ts, etc.)
 * continues to import this file unchanged. Internally it now delegates
 * to whichever LLMProvider is active in the factory.
 *
 * To switch providers, change config.llm.provider and restart (or call
 * resetProvider() from the settings API). No other files need touching.
 */

import {
  getProvider,
  getModelForRole,
  getPrimaryModel,
  getProviderRuntimeIdentity,
  resetProvider,
} from '../providers/factory';
import { currentTrace } from '../gateway/observability/turn-trace';
import { trimMessagesForModelWorker } from '../providers/anthropic-tool-continuation';
import { pruneHistoryImages } from '../providers/history-image-prune';
import { isChatGPTWebModel } from '../providers/chatgpt-web/chatgpt-web-models';
import type { LLMProvider } from '../providers/LLMProvider';
import type { ModelStreamEvent } from '../providers/LLMProvider';
export type { LLMProvider };

// Keep native signatures, encrypted items and wire history out of transcripts,
// prompt manifests, and providers that forward arbitrary message properties.
const toolRoundReplay = new WeakMap<object, import('../providers/LLMProvider').ProviderReplay>();
import {
  appendModelUsageEvent,
  estimateMessagesTokens,
  estimateTextTokens,
  estimateToolSchemaTokens,
  summarizeToolSchemaFootprint,
  normalizeUsage,
} from '../providers/model-usage';
import { AgentRole } from '../types';
import {
  captureRuntimePromptManifest,
  type RuntimePromptManifestContext,
} from '../runtime/prompt-manifest';
import {
  areModelCallWorkersEnabled,
  dispatchModelCallWorker,
  ModelCallWorkerError,
  noteModelCallWorkerFallback,
  shouldSuppressModelCallRetry,
} from '../gateway/process/model-call-worker-pool';
import type {
  ModelCallChatRequest,
  ModelCallGenerateRequest,
} from '../gateway/process/model-call-worker-protocol';

export interface GenerateOutput {
  response: string;
  thinking?: string;
}

export interface ChatOutput {
  message: any;
  thinking?: string;
  stopReason?: string;
  /** Why a streamed response ended as incomplete_stream (e.g. invalid_tool_json), when known. */
  incompleteCause?: string;
  /** Provider-reported (or estimated, source:'estimated') usage for per-round diagnostics and compaction. */
  usage?: import('../providers/LLMProvider').ModelUsage;
  /** Content the provider cleared server-side from this request (Claude context editing backstop). */
  contextEdits?: import('../providers/LLMProvider').ProviderContextEdits;
}

export class OllamaClient {

  private get provider(): LLMProvider {
    return getProvider();
  }

  private async prepareWorkerCredentials(providerId: string, accountId?: string): Promise<void> {
    const normalized = String(providerId || '').trim().toLowerCase();
    if (normalized === 'openai_codex') {
      const [{ getConfig }, { getValidToken }] = await Promise.all([
        import('../config/config.js'),
        import('../auth/openai-oauth.js'),
      ]);
      await getValidToken(getConfig().getConfigDir(), accountId);
      return;
    }
    if (normalized === 'xai') {
      const [{ getConfig }, { getValidXAIToken, isXAIConnected }] = await Promise.all([
        import('../config/config.js'),
        import('../auth/xai-oauth.js'),
      ]);
      const configDir = getConfig().getConfigDir();
      if (isXAIConnected(configDir, accountId)) {
        await getValidXAIToken(configDir, accountId);
      }
    }
  }

  /**
   * Provider-level call used by provider-specific Reactor shims. This performs
   * isolation/fallback only; callers remain responsible for usage accounting.
   */
  async callProviderChatRaw(
    activeProvider: LLMProvider,
    messages: Array<any>,
    model: string,
    options?: {
      temperature?: number;
      num_ctx?: number;
      num_predict?: number;
      think?: boolean | 'persistent' | 'ultra' | 'max' | 'extra_high' | 'xhigh' | 'high' | 'medium' | 'low' | 'minimal' | 'none';
      tools?: any[];
      speed?: 'standard' | 'fast';
      onToken?: (chunk: string) => void;
      onThinking?: (chunk: string) => void;
      onReasoningSummary?: (chunk: string) => void;
      onModelEvent?: (event: ModelStreamEvent) => void;
      onWorkerStage?: (stage: string, fields?: Record<string, number | string | boolean>) => void;
      cacheWorkload?: string;
      turnUserOrdinal?: number;
      persistentDeadlineAt?: number;
      workerPriority?: 'interactive' | 'background';
      abortSignal?: AbortSignal;
      omitIntradayNotes?: boolean;
      sessionId?: string;
      usageContext?: { sessionId?: string };
    },
  ): Promise<any> {
    const sessionId = options?.sessionId || options?.usageContext?.sessionId || currentTrace()?.sessionId;
    const direct = () => activeProvider.chat(messages, model, {
      sessionId,
      temperature: options?.temperature,
      max_tokens: options?.num_predict,
      num_ctx: options?.num_ctx,
      tools: options?.tools,
      think: options?.think,
      speed: options?.speed,
      onToken: options?.onToken,
      onThinking: options?.onThinking,
      onReasoningSummary: options?.onReasoningSummary,
      onModelEvent: options?.onModelEvent,
      abortSignal: options?.abortSignal,
      omitIntradayNotes: options?.omitIntradayNotes,
      cacheWorkload: options?.cacheWorkload,
      turnUserOrdinal: options?.turnUserOrdinal,
      persistentDeadlineAt: options?.persistentDeadlineAt,
    });
    if (!areModelCallWorkersEnabled()) return direct();
    const identity = getProviderRuntimeIdentity(activeProvider);
    if (!identity) {
      noteModelCallWorkerFallback(`Provider "${activeProvider.id}" is not reconstructable in a worker.`);
      return direct();
    }
    const request: ModelCallChatRequest = {
      operation: 'chat',
      providerId: identity.providerId,
      accountId: identity.accountId,
      model,
      // ChatGPT's web route uploads images itself, without the pruning rule.
      messages: isChatGPTWebModel(model) ? messages : trimMessagesForModelWorker(messages),
      options: {
        sessionId,
        temperature: options?.temperature,
        maxTokens: options?.num_predict,
        numCtx: options?.num_ctx,
        tools: options?.tools,
        think: options?.think,
        speed: options?.speed,
        omitIntradayNotes: options?.omitIntradayNotes,
        cacheWorkload: options?.cacheWorkload,
        turnUserOrdinal: options?.turnUserOrdinal,
        persistentDeadlineAt: options?.persistentDeadlineAt,
      },
    };
    try {
      await this.prepareWorkerCredentials(identity.providerId, identity.accountId);
      return await dispatchModelCallWorker(request, {
        onToken: options?.onToken,
        onThinking: options?.onThinking,
        onReasoningSummary: options?.onReasoningSummary,
        onModelEvent: options?.onModelEvent,
        onWorkerStage: options?.onWorkerStage,
        priority: options?.workerPriority,
        signal: options?.abortSignal,
      });
    } catch (error: any) {
      if (error instanceof ModelCallWorkerError && error.safeToFallback) {
        noteModelCallWorkerFallback(error.message);
        console.warn(`[model-call-workers] Using direct chat path before provider start: ${error.message}`);
        return direct();
      }
      throw error;
    }
  }

  /**
   * Provider-level call used by provider-specific Reactor shims. This performs
   * isolation/fallback only; callers remain responsible for usage accounting.
   */
  async callProviderGenerateRaw(
    activeProvider: LLMProvider,
    prompt: string,
    model: string,
    options?: {
      temperature?: number;
      format?: 'json';
      system?: string;
      num_ctx?: number;
      num_predict?: number;
      think?: boolean | 'ultra' | 'max' | 'extra_high' | 'xhigh' | 'high' | 'medium' | 'low' | 'minimal' | 'none';
      abortSignal?: AbortSignal;
    },
  ): Promise<any> {
    const direct = () => activeProvider.generate(prompt, model, {
      temperature: options?.temperature,
      format: options?.format,
      system: options?.system,
      num_ctx: options?.num_ctx,
      max_tokens: options?.num_predict,
      think: options?.think,
    });
    if (!areModelCallWorkersEnabled()) return direct();
    const identity = getProviderRuntimeIdentity(activeProvider);
    if (!identity) {
      noteModelCallWorkerFallback(`Provider "${activeProvider.id}" is not reconstructable in a worker.`);
      return direct();
    }
    const request: ModelCallGenerateRequest = {
      operation: 'generate',
      providerId: identity.providerId,
      accountId: identity.accountId,
      model,
      prompt,
      options: {
        temperature: options?.temperature,
        format: options?.format,
        system: options?.system,
        numCtx: options?.num_ctx,
        maxTokens: options?.num_predict,
        think: options?.think,
      },
    };
    try {
      await this.prepareWorkerCredentials(identity.providerId, identity.accountId);
      return await dispatchModelCallWorker(request, { signal: options?.abortSignal });
    } catch (error: any) {
      if (error instanceof ModelCallWorkerError && error.safeToFallback) {
        noteModelCallWorkerFallback(error.message);
        console.warn(`[model-call-workers] Using direct generate path before provider start: ${error.message}`);
        return direct();
      }
      throw error;
    }
  }

  // ─── Chat ───────────────────────────────────────────────────────────────────

  async chatWithThinking(
    messages: Array<any>,
    role: AgentRole,
    options?: {
      temperature?: number;
      num_ctx?: number;
      num_predict?: number;
      think?: boolean | 'persistent' | 'ultra' | 'max' | 'extra_high' | 'xhigh' | 'high' | 'medium' | 'low' | 'minimal' | 'none';
      tools?: any[];
      model?: string;
      speed?: 'standard' | 'fast';
      onToken?: (chunk: string) => void;
      onThinking?: (chunk: string) => void;
      onReasoningSummary?: (chunk: string) => void;
      onModelEvent?: (event: ModelStreamEvent) => void;
      onWorkerStage?: (stage: string, fields?: Record<string, number | string | boolean>) => void;
      workerPriority?: 'interactive' | 'background';
      abortSignal?: AbortSignal;
      /** Per-call provider override — used by switch_model tool for turn-scoped routing. Does NOT mutate global config. */
      provider?: LLMProvider;
      turnUserOrdinal?: number;
      persistentDeadlineAt?: number;
      /** Strip [TODAY_NOTES] from system prompt — set when switch_model is active to reduce context bloat. */
      omitIntradayNotes?: boolean;
      usageContext?: { sessionId?: string; agentId?: string; traceId?: string; promptManifest?: RuntimePromptManifestContext };
    }
  ): Promise<ChatOutput> {
    const model = String(options?.model || '').trim() || getModelForRole(role);
    const activeProvider = options?.provider ?? this.provider;
    const startedAt = Date.now();
    const promptManifest = captureRuntimePromptManifest({
      callType: 'chat',
      provider: activeProvider.id,
      model,
      role,
      sessionId: options?.usageContext?.sessionId,
      agentId: options?.usageContext?.agentId,
      // What the model receives: every adapter leaves these older screenshots out.
      messages: pruneHistoryImages(messages).messages,
      tools: options?.tools,
      context: options?.usageContext?.promptManifest,
    });
    const manifest = promptManifest;
    const session = options?.usageContext?.sessionId || '';
    const cacheWorkload = (manifest?.runtimeRole && !['main', 'unknown'].includes(manifest.runtimeRole) ? manifest.runtimeRole : undefined)
      || (manifest?.executionMode !== 'interactive' ? manifest?.executionMode : undefined)
      || (/^(?:background_|subagent_|team_|cron_|heartbeat[_:-]|schedule[_:-])/i.test(session) ? 'background' : undefined)
      // The interactive main chat gets 1h stable/history cache entries (see anthropicStableCacheTtl).
      || (manifest?.runtimeRole === 'main' && manifest?.executionMode === 'interactive' ? 'interactive_main' : role);
    const providerMessages = messages.map(message => {
      const replay = toolRoundReplay.get(message);
      return replay?.provider === activeProvider.id && replay.model === model
        ? { ...message, providerReplay: replay } : message;
    });
    const result = await this.callProviderChatRaw(activeProvider, providerMessages, model, { ...options, cacheWorkload });
    if (result.message.providerReplay) {
      toolRoundReplay.set(result.message, result.message.providerReplay);
      delete result.message.providerReplay;
    }
    const estimatedMessageInputTokens = estimateMessagesTokens(messages);
    const estimatedSystemPromptTokens = estimateMessagesTokens(messages.filter((message: any) => message?.role === 'system'));
    const estimatedConversationTokens = Math.max(0, estimatedMessageInputTokens - estimatedSystemPromptTokens);
    const estimatedToolSchemaTokens = estimateToolSchemaTokens(options?.tools);
    const toolSchemaFootprint = summarizeToolSchemaFootprint(options?.tools);
    const estimatedProviderInputTokens = estimatedMessageInputTokens + estimatedToolSchemaTokens;
    const usage = normalizeUsage(result.usage, {
      inputTokens: estimatedProviderInputTokens,
      outputTokens: estimateMessagesTokens([result.message]) + estimateTextTokens(result.thinking),
    });
    if (!usage.accountId) usage.accountId = getProviderRuntimeIdentity(activeProvider)?.accountId || '';
    appendModelUsageEvent({
      provider: activeProvider.id,
      model,
      callType: 'chat',
      phase: 'model',
      sessionId: options?.usageContext?.sessionId,
      agentId: options?.usageContext?.agentId,
      traceId: options?.usageContext?.traceId,
      ...usage,
      estimatedMessageInputTokens,
      estimatedSystemPromptTokens,
      estimatedConversationTokens,
      estimatedToolSchemaTokens,
      estimatedProviderInputTokens,
      ...toolSchemaFootprint,
      promptManifestId: promptManifest.id,
      promptManifestHash: promptManifest.hash,
      promptManifestVersion: promptManifest.version,
      runtimeRole: promptManifest.runtimeRole,
      executionMode: promptManifest.executionMode,
      systemSegmentIds: promptManifest.systemSegmentIds,
      activeToolCategories: promptManifest.toolSurface.activeCategories,
      durationMs: Date.now() - startedAt,
    });
    return { message: result.message, thinking: result.thinking, stopReason: result.stopReason, incompleteCause: result.incompleteCause, usage, ...(result.contextEdits ? { contextEdits: result.contextEdits } : {}) };
  }

  // ─── Generate ───────────────────────────────────────────────────────────────

  async generateWithThinking(
    prompt: string,
    role: AgentRole,
    options?: {
      temperature?: number;
      format?: 'json';
      system?: string;
      num_ctx?: number;
      num_predict?: number;
      think?: boolean | 'ultra' | 'max' | 'extra_high' | 'xhigh' | 'high' | 'medium' | 'low' | 'minimal' | 'none';
      model?: string;
      provider?: LLMProvider;
      abortSignal?: AbortSignal;
      usageContext?: { sessionId?: string; agentId?: string; traceId?: string; promptManifest?: RuntimePromptManifestContext };
    }
  ): Promise<GenerateOutput> {
    const model = String(options?.model || '').trim() || getModelForRole(role);
    const activeProvider = options?.provider ?? this.provider;
    const startedAt = Date.now();
    const promptManifest = captureRuntimePromptManifest({
      callType: 'generate',
      provider: activeProvider.id,
      model,
      role,
      sessionId: options?.usageContext?.sessionId,
      agentId: options?.usageContext?.agentId,
      system: options?.system,
      prompt,
      context: options?.usageContext?.promptManifest,
    });
    const result = await this.callProviderGenerateRaw(activeProvider, prompt, model, options);
    const usage = normalizeUsage(result.usage, {
      inputTokens: estimateTextTokens(`${options?.system || ''}\n${prompt}`),
      outputTokens: estimateTextTokens(result.response) + estimateTextTokens(result.thinking),
    });
    if (!usage.accountId) usage.accountId = getProviderRuntimeIdentity(activeProvider)?.accountId || '';
    appendModelUsageEvent({
      provider: activeProvider.id,
      model,
      callType: 'generate',
      phase: 'model',
      sessionId: options?.usageContext?.sessionId,
      agentId: options?.usageContext?.agentId,
      traceId: options?.usageContext?.traceId,
      ...usage,
      promptManifestId: promptManifest.id,
      promptManifestHash: promptManifest.hash,
      promptManifestVersion: promptManifest.version,
      runtimeRole: promptManifest.runtimeRole,
      executionMode: promptManifest.executionMode,
      systemSegmentIds: promptManifest.systemSegmentIds,
      activeToolCategories: promptManifest.toolSurface.activeCategories,
      durationMs: Date.now() - startedAt,
    });
    return result;
  }

  async generate(prompt: string, role: AgentRole, options?: Parameters<OllamaClient['generateWithThinking']>[2]): Promise<string> {
    const out = await this.generateWithThinking(prompt, role, options);
    return out.response;
  }

  async generateWithRetry(
    prompt: string,
    role: AgentRole,
    options?: Parameters<OllamaClient['generateWithThinking']>[2],
    maxRetries: number = 3
  ): Promise<string> {
    const out = await this.generateWithRetryThinking(prompt, role, options, maxRetries);
    return out.response;
  }

  async generateWithRetryThinking(
    prompt: string,
    role: AgentRole,
    options?: Parameters<OllamaClient['generateWithThinking']>[2],
    maxRetries: number = 3
  ): Promise<GenerateOutput> {
    let lastError: Error | null = null;
    for (let i = 0; i < maxRetries; i++) {
      try {
        return await this.generateWithThinking(prompt, role, options);
      } catch (error: any) {
        lastError = error;
        // A child may have already started a billable provider request. Retrying
        // that failure here would silently duplicate the call, so only the
        // direct/provider path retains the legacy retry behavior.
        if (shouldSuppressModelCallRetry(error)) {
          throw error;
        }
        console.warn(`Attempt ${i + 1}/${maxRetries} failed:`, error.message);
        if (i < maxRetries - 1) {
          await new Promise(r => setTimeout(r, Math.pow(2, i) * 1000));
        }
      }
    }
    throw lastError || new Error('Generation failed after retries');
  }

  // ─── Synthesis ──────────────────────────────────────────────────────────────

  async synthesize(facts: string[], originalQuestion: string, systemPrompt: string): Promise<string> {
    const out = await this.synthesizeWithThinking(facts, originalQuestion, systemPrompt);
    return out.response;
  }

  async synthesizeWithThinking(
    facts: string[],
    originalQuestion: string,
    systemPrompt: string,
    think: boolean | 'high' | 'medium' | 'low' = 'high'
  ): Promise<GenerateOutput> {
    const factsText = facts.map((f, i) => `[${i + 1}] ${f}`).join('\n\n');
    const prompt =
      `You found the following information to answer the user's question.\n\n` +
      `User asked: ${originalQuestion}\n\n` +
      `Facts gathered:\n${factsText}\n\n` +
      `Write a clear, complete response using these facts. ` +
      `Be specific. Use 2-5 sentences per topic. ` +
      `Do not say "based on search results" — just answer directly.`;

    const raw = await this.generateWithRetryThinking(prompt, 'executor', {
      temperature: 0.4,
      system: systemPrompt,
      num_ctx: 3072,
      think,
    });

    return {
      response: raw.response
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .replace(/<think>[\s\S]*/gi, '')
        .trim(),
      thinking: raw.thinking,
    };
  }

  // ─── Model Management (Ollama-only, graceful no-op for others) ──────────────

  async listModels(): Promise<string[]> {
    try {
      const models = await this.provider.listModels();
      return models.map(m => m.name);
    } catch { return []; }
  }

  async checkModelExists(modelName: string): Promise<boolean> {
    const models = await this.listModels();
    return models.includes(modelName);
  }

  async pullModel(modelName: string): Promise<void> {
    const p = this.provider as any;
    if (typeof p.pullModel === 'function') {
      await p.pullModel(modelName);
    } else {
      throw new Error(`pullModel is not supported for provider "${this.provider.id}". Download models via your provider's own tool.`);
    }
  }

  async testConnection(): Promise<boolean> {
    return this.provider.testConnection();
  }

  // ─── JSON Parser (unchanged) ─────────────────────────────────────────────────

  parseJSON<T>(response: string): T {
    let cleaned = response.trim();
    if (cleaned.startsWith('```')) {
      cleaned = cleaned.replace(/^```(?:json)?\n?/m, '').replace(/\n?```\s*$/m, '');
    }
    cleaned = cleaned.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    cleaned = cleaned.replace(/<think>[\s\S]*/gi, '').trim();

    const start = cleaned.indexOf('{');
    const end   = cleaned.lastIndexOf('}');

    if (start === -1) {
      throw new Error(`Invalid JSON response from model: SyntaxError: Unexpected end of JSON input`);
    }

    if (end !== -1 && end > start) {
      cleaned = cleaned.slice(start, end + 1);
    } else {
      cleaned = cleaned.slice(start);
      cleaned = cleaned.replace(/,\s*$/, '');
      let openBraces = 0, openBrackets = 0, inString = false, escaped = false;
      for (const ch of cleaned) {
        if (escaped)         { escaped = false; continue; }
        if (ch === '\\' && inString) { escaped = true; continue; }
        if (ch === '"')      { inString = !inString; continue; }
        if (inString)        continue;
        if (ch === '{')       openBraces++;
        else if (ch === '}')  openBraces  = Math.max(0, openBraces - 1);
        else if (ch === '[')  openBrackets++;
        else if (ch === ']')  openBrackets = Math.max(0, openBrackets - 1);
      }
      if (inString) cleaned += '"';
      cleaned += ']'.repeat(Math.max(0, openBrackets));
      cleaned += '}'.repeat(Math.max(0, openBraces));
    }

    return JSON.parse(cleaned) as T;
  }
}

// ─── Singleton ───────────────────────────────────────────────────────────────

let ollamaInstance: OllamaClient | null = null;

export function getOllamaClient(): OllamaClient {
  if (!ollamaInstance) ollamaInstance = new OllamaClient();
  return ollamaInstance;
}

export { resetProvider };
