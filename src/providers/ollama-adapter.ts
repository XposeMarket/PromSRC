/**
 * ollama-adapter.ts
 * Wraps the existing Ollama SDK. This keeps backward compatibility —
 * all existing code that relied on the Ollama SDK still works unchanged.
 */

import { Ollama } from 'ollama';
import type { LLMProvider, ChatMessage, ContentPart, ChatOptions, ChatResult, GenerateOptions, GenerateResult, ModelInfo, ModelUsage } from './LLMProvider';
import { stripCacheMarker } from './content-utils';
import { pruneHistoryImages } from './history-image-prune';
import { recoverLocalToolCalls } from './local-tool-calls';
import { resolvePrimaryModelCapabilities } from '../gateway/vision-chat';

/**
 * Coerce a message's content to a plain string.
 * Ollama 4B models do not support multimodal content arrays.
 * Extract only the text parts; pictures travel separately (imagesOf).
 */
function contentToString(content: string | ContentPart[] | null): string {
  if (!content) return '';
  const text = typeof content === 'string'
    ? content
    : content
        .filter((p): p is Extract<ContentPart, { type: 'text' }> => p.type === 'text')
        .map(p => p.text)
        .join('\n');
  // Strip the prompt-cache sentinel (Ollama has no caching API; it must not leak).
  return text.indexOf('␞') !== -1 ? stripCacheMarker(text) : text;
}

/** Ollama takes pictures as raw base64 beside the text, and rejects them for text-only models. */
function imagesOf(content: string | ContentPart[] | null): string[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((part: any) => {
    const match = /^data:image\/[^,]*;base64,(.+)$/s.exec(String(part?.image_url?.url || ''));
    return match ? [match[1]] : [];
  });
}

function parseOllamaUsage(chunk: any): ModelUsage | undefined {
  const inputTokens = Number(chunk?.prompt_eval_count || 0);
  const outputTokens = Number(chunk?.eval_count || 0);
  const totalTokens = inputTokens + outputTokens;
  if (!totalTokens) return undefined;
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    source: 'provider',
  };
}

export class OllamaAdapter implements LLMProvider {
  readonly id = 'ollama' as const;
  private client: Ollama;
  private endpoint: string;

  constructor(endpoint: string) {
    this.endpoint = endpoint;
    this.client = new Ollama({ host: endpoint });
  }

  updateEndpoint(endpoint: string) {
    if (endpoint !== this.endpoint) {
      this.endpoint = endpoint;
      this.client = new Ollama({ host: endpoint });
    }
  }

  async chat(messages: ChatMessage[], model: string, options?: ChatOptions): Promise<ChatResult> {
    // Normalize all messages to string content before sending to Ollama.
    // Small models do not support ContentPart[] arrays.
    const hasVision = resolvePrimaryModelCapabilities({ providerId: this.id, model }).hasVision;
    const normalizedMessages = pruneHistoryImages(messages).messages.map(m => {
      const images = hasVision ? imagesOf(m.content) : [];
      return { ...m, content: contentToString(m.content), ...(images.length ? { images } : {}) };
    });

    const thinkCandidates = this.buildThinkCandidates(options?.think === 'persistent' ? undefined : options?.think);
    let lastError: any = null;

    for (const think of thinkCandidates) {
      try {
        const hasOnToken = typeof options?.onToken === 'function';

        if (hasOnToken) {
          // ── Streaming mode: pipe tokens live, collect full response ──────────
          // This fixes connection timeout errors on slow/small models — the HTTP
          // connection stays alive as tokens arrive instead of waiting for the
          // entire response before any bytes are returned.
          const stream = await (this.client.chat as any)({
            model,
            messages: normalizedMessages as any,
            tools: options?.tools,
            ...(Array.isArray(options?.tools) && options!.tools!.length ? { tool_choice: 'auto' } : {}),
            options: {
              temperature: options?.temperature ?? 0.25,
              top_p: 0.9,
              num_ctx: options?.num_ctx ?? 4096,
              num_predict: options?.max_tokens ?? 256,
            },
            ...(think === undefined ? {} : { think }),
            stream: true,
          });

          let fullContent = '';
          let fullThinking = '';
          let tool_calls: any[] | undefined;
          let lastMessage: any = null;
          let lastChunk: any = null;

          for await (const chunk of stream) {
            lastChunk = chunk;
            const delta = chunk?.message?.content || '';
            const thinkDelta = chunk?.message?.thinking || '';
            if (delta) {
              fullContent += delta;
              options!.onToken!(delta);
              options?.onModelEvent?.({ type: 'assistant_delta', text: delta, nativeType: 'message.content', provider: this.id, model });
            }
	            if (thinkDelta) {
	              fullThinking += thinkDelta;
	              if (options?.onThinking) {
	                options.onThinking(thinkDelta);
	                options.onModelEvent?.({ type: 'reasoning_delta', text: thinkDelta, nativeType: 'message.thinking', provider: this.id, model });
	              } else {
	                // Backward-compatible marker for older callers that only had onToken.
	                options!.onToken!(`<think_delta>${thinkDelta}</think_delta>`);
	              }
            }
            if (chunk?.message?.tool_calls?.length) {
              const calls = chunk.message.tool_calls;
              // Ollama streams complete calls in separate chunks; retain earlier calls.
              tool_calls = [...(tool_calls || []), ...calls];
              for (const [idx, tc] of calls.entries()) {
                const name = String(tc?.function?.name || tc?.name || '').trim();
                const args = typeof tc?.function?.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc?.function?.arguments || tc?.arguments || {});
                options?.onModelEvent?.({ type: 'tool_call_done', id: String(tc?.id || `ollama_tool_${idx}`), name, arguments: args, nativeType: 'message.tool_calls', provider: this.id, model });
              }
            }
            lastMessage = chunk?.message;
          }

	          const message = {
            role: 'assistant' as const,
            content: fullContent,
            ...(recoverLocalToolCalls(fullContent, tool_calls, options?.tools) ? { tool_calls: recoverLocalToolCalls(fullContent, tool_calls, options?.tools) } : {}),
          };
          return { message, thinking: fullThinking || undefined, usage: parseOllamaUsage(lastChunk), ...(lastChunk?.done_reason === 'length' ? { stopReason: 'max_tokens' } : {}) };
        }

        // ── Non-streaming mode (no onToken callback) ─────────────────────────
        // Always stream internally — resolves hanging promise issues with certain
        // Ollama models (e.g. Qwen3) that never resolve stream:false non-streaming calls.
        const internalStream = await (this.client.chat as any)({
          model,
          messages: normalizedMessages as any,
          tools: options?.tools,
          ...(Array.isArray(options?.tools) && options!.tools!.length ? { tool_choice: 'auto' } : {}),
          options: {
            temperature: options?.temperature ?? 0.25,
            top_p: 0.9,
            num_ctx: options?.num_ctx ?? 4096,
            num_predict: options?.max_tokens ?? 256,
          },
          ...(think === undefined ? {} : { think }),
          stream: true,
        });

        let fullContent = '';
        let fullThinking = '';
        let tool_calls: any[] | undefined;
        let lastChunk: any = null;
        for await (const chunk of internalStream) {
          lastChunk = chunk;
          fullContent += chunk?.message?.content || '';
          fullThinking += chunk?.message?.thinking || '';
          if (chunk?.message?.tool_calls?.length) tool_calls = [...(tool_calls || []), ...chunk.message.tool_calls];
        }
        const message = {
          role: 'assistant' as const,
          content: fullContent,
          ...(recoverLocalToolCalls(fullContent, tool_calls, options?.tools) ? { tool_calls: recoverLocalToolCalls(fullContent, tool_calls, options?.tools) } : {}),
        };
        return { message, thinking: fullThinking || undefined, usage: parseOllamaUsage(lastChunk), ...(lastChunk?.done_reason === 'length' ? { stopReason: 'max_tokens' } : {}) };
      } catch (error: any) {
        lastError = error;
        const msg = String(error?.message || error || '');
        if (!/think value .* not supported|invalid think|think .* not supported/i.test(msg)) {
          throw new Error(`Ollama chat failed: ${msg}`);
        }
      }
    }
    throw new Error(`Ollama chat failed: ${lastError?.message || 'Unknown'}`);
  }

  async generate(prompt: string, model: string, options?: GenerateOptions): Promise<GenerateResult> {
    const thinkCandidates = this.buildThinkCandidates(options?.think);
    let lastError: any = null;

    for (const think of thinkCandidates) {
      try {
        // Always stream generate calls — keeps the connection alive on slow models
        // and surfaces tokens as they arrive instead of blocking until completion.
        const stream = await this.client.generate({
          model,
          prompt,
          system: options?.system,
          format: options?.format as any,
          options: {
            temperature: options?.temperature ?? 0.3,
            top_p: 0.9,
            num_ctx: options?.num_ctx ?? 2048,
            num_predict: options?.max_tokens ?? 256,
          },
          ...(think === undefined ? {} : { think }),
          stream: true,
        });

        let fullResponse = '';
        let fullThinking = '';
        let lastChunk: any = null;
        for await (const chunk of stream) {
          lastChunk = chunk;
          if (chunk.response) fullResponse += chunk.response;
          if ((chunk as any).thinking) fullThinking += (chunk as any).thinking;
        }
        return { response: fullResponse, thinking: fullThinking || undefined, usage: parseOllamaUsage(lastChunk) };
      } catch (error: any) {
        lastError = error;
        const msg = String(error?.message || error || '');
        if (!/think value .* not supported|invalid think|think .* not supported/i.test(msg)) {
          throw new Error(`Ollama generate failed: ${msg}`);
        }
      }
    }
    throw new Error(`Ollama generate failed: ${lastError?.message || 'Unknown'}`);
  }

  async listModels(): Promise<ModelInfo[]> {
    const response = await this.client.list();
    return response.models.map((m: any) => ({
      name: m.name,
      size: m.size,
      parameter_size: m.details?.parameter_size || '',
      family: m.details?.family || '',
      modified_at: m.modified_at,
    }));
  }

  async testConnection(): Promise<boolean> {
    try { await this.listModels(); return true; } catch { return false; }
  }

  async pullModel(modelName: string): Promise<void> {
    await this.client.pull({ model: modelName, stream: false });
  }

  private buildThinkCandidates(requested?: boolean | 'ultra' | 'max' | 'extra_high' | 'xhigh' | 'high' | 'medium' | 'low' | 'minimal' | 'none') {
    // Ollama doesn't support Anthropic/Codex higher tiers — fall back to high.
    const normalized: boolean | 'high' | 'medium' | 'low' | undefined =
      requested === 'ultra' || requested === 'max' || requested === 'extra_high' || requested === 'xhigh'
        ? 'high'
        : requested === 'minimal'
          ? 'low'
          : requested === 'none'
            ? false
            : requested;
    const candidates: Array<boolean | 'high' | 'medium' | 'low' | undefined> = [];
    const push = (v: boolean | 'high' | 'medium' | 'low' | undefined) => {
      if (!candidates.some(x => x === v)) candidates.push(v);
    };
    push(normalized);
    if (normalized !== 'low') push('low');
    push(undefined);
    if (normalized !== true) push(true);
    push('medium');
    return candidates;
  }
}
