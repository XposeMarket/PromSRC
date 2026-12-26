import type { ChatResult } from './LLMProvider';
import { addAnthropicBeta } from './anthropic-tool-continuation';

const beta = 'resumption-2026-10-08';
const supported = /^claude-(?:(?:fable|mythos)-5(?:-[12])?|(?:opus|sonnet)-5(?:-[56])?|haiku-5-5|opus-4-8)$/;
const pauses = new Set(['max_tokens', 'server_timeout', 'pause_turn']);

export function enableResumption(body: any, headers: Record<string, string>) {
  if (!supported.test(body.model)) return;
  addAnthropicBeta(headers, beta);
  body.resumption = { type: 'enabled' };
}

export function disableRejectedBeta(body: any, headers: Record<string, string>, error: string) {
  if (!body.resumption || body.resumption.token || !/resumption/i.test(error)) return false;
  delete body.resumption;
  const remaining = headers['anthropic-beta'].split(',').filter(v => v.trim() !== beta).join(',');
  if (remaining) headers['anthropic-beta'] = remaining;
  else delete headers['anthropic-beta'];
  return true;
}

// Transport-only fields. Never serialize a token to the worker parent or session.
export interface AnthropicSegment extends ChatResult {
  completeBlocks: any[];
  resumptionToken?: string;
}

export function availableToken(details: any): string | undefined {
  const r = details?.resumption;
  return r?.type === 'available' && typeof r.token === 'string' && r.token ? r.token : undefined;
}

export class ResumeRejected extends Error {}

/** Both streaming and JSON routes use the same account, request and callbacks. */
export async function resumeMessages(body: any, remaining: number, read: () => Promise<AnthropicSegment>,
  assemble: (blocks: any[], reason?: string) => ChatResult, signal?: AbortSignal): Promise<ChatResult> {
  const completed: any[] = [];
  let count = 0;
  let segment = await read();
  const original = body.messages;
  let total = segment.usage;
  let edits = segment.contextEdits;
  try {
    while (body.resumption && pauses.has(segment.stopReason || '') && segment.resumptionToken && count < Math.min(3, remaining)) {
      signal?.throwIfAborted();
      completed.push(...segment.completeBlocks);
      body.messages = completed.length ? [...original, { role: 'assistant', content: completed.slice() }] : original;
      body.resumption = { type: 'enabled', token: segment.resumptionToken };
      count++;
      try {
        segment = await read();
      } catch (error) {
        if (error instanceof ResumeRejected && !signal?.aborted) break;
        throw error;
      }
      edits = segment.contextEdits || edits;
      if (segment.usage) {
        total = { ...total, source: 'provider' };
        for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'cacheWrite1hTokens', 'totalTokens'] as const) {
          total[key] = (total[key] || 0) + (segment.usage[key] || 0);
        }
      }
    }
  } finally {
    // The thinking-prefix checkpoint records the input, not this turn's output.
    body.messages = original;
    delete body.resumption;
  }
  const { completeBlocks, resumptionToken, ...result } = segment;
  if (count) result.anthropicResumes = count;
  result.usage = total;
  if (edits) result.contextEdits = edits;
  if (pauses.has(result.stopReason || '') && (count || resumptionToken || result.stopReason !== 'max_tokens')) {
    // A partial batch must not be dispatched before ordinary recovery runs.
    result.message = { role: 'assistant', content: result.message.content };
    if (result.stopReason !== 'max_tokens') result.stopReason = 'incomplete_stream';
  } else if (count && !result.incompleteCause && ['end_turn', 'tool_use', 'stop_sequence'].includes(result.stopReason || '')) {
    const stitched = assemble([...completed, ...completeBlocks], result.stopReason);
    result.message = stitched.message;
    result.thinking = stitched.thinking;
  }
  return result;
}
