// Prometheus compaction owns long-turn context; Claude's tool-result clearing is a reported backstop.
//
// Dec 1 2026: a 98-round Opus 5.5 turn reached 437k real input tokens while the
// text estimate said ~228k, because every tool round replays the turn's thinking
// blocks and the estimate cannot see them. Mid-workflow compaction never ran;
// Claude's server-side clearing (trigger 450k) silently replaced all but the last
// 12 tool results instead. This pins: compaction anchors on the provider's own
// count, fires below the clearing trigger, and any clearing is reported.
import assert from 'node:assert/strict';
import { AnthropicAdapter } from '../../../../providers/anthropic-adapter';
import {
  TOOL_CLEARING_KEEP,
  anthropicToolClearingEdit,
  anthropicToolClearingTriggerTokens,
  parseAppliedContextEdits,
} from '../../../../providers/anthropic-context-editing';
import { estimateMessageTokenBreakdownForModel } from '../../../context/model-context';
import { midWorkflowTriggerTokens, observeProviderContext, observedContextTokens } from './compaction';

const opus: any = {
  providerId: 'anthropic', model: 'claude-opus-5-5', contextWindowTokens: 1_000_000,
  maxOutputTokens: 128_000, tokenizer: 'anthropic', supportsReasoningTokens: true,
};
const AUTO_BUDGET_TRIGGER = 953_136; // auto threshold for a 1M window (input budget)

async function main() {
  // --- Clearing trigger: one definition shared by the adapter and compaction.
  const savedEnv = process.env.PROMETHEUS_TOOL_RESULT_ELISION;
  delete process.env.PROMETHEUS_TOOL_RESULT_ELISION;
  assert.equal(anthropicToolClearingTriggerTokens('claude-opus-5-5', 1_000_000), 450_000);
  assert.equal(anthropicToolClearingTriggerTokens('claude-haiku-5-5', 1_000_000), 450_000);
  assert.equal(anthropicToolClearingTriggerTokens('claude-opus-5-5', 100_000), 50_000, 'floor for small custom budgets');
  assert.equal(anthropicToolClearingTriggerTokens('claude-opus-4-8', 1_000_000), 0, 'not enabled outside the 5.5 family');
  assert.equal(anthropicToolClearingTriggerTokens('claude-opus-5-5', 1_000_000, { context: { tool_result_elision: false } }), 0);
  assert.equal(anthropicToolClearingTriggerTokens('claude-opus-5-5', 0), 0);
  process.env.PROMETHEUS_TOOL_RESULT_ELISION = '0';
  assert.equal(anthropicToolClearingTriggerTokens('claude-opus-5-5', 1_000_000), 0, 'env kill switch');
  delete process.env.PROMETHEUS_TOOL_RESULT_ELISION;

  const edit = anthropicToolClearingEdit(450_000);
  assert.equal(edit.trigger.value, 450_000);
  assert.equal(edit.keep.value, TOOL_CLEARING_KEEP);
  assert.equal(edit.clear_at_least.value, 45_000, 'only clear an amount worth the cache rewrite');

  // --- Compaction fires before the backstop, never after it.
  const midTrigger = midWorkflowTriggerTokens(AUTO_BUDGET_TRIGGER, opus, {});
  assert.equal(midTrigger, 427_500, '450k clearing trigger minus 22.5k headroom');
  assert.ok(midTrigger < anthropicToolClearingTriggerTokens(opus.model, opus.contextWindowTokens));
  assert.equal(midWorkflowTriggerTokens(400_000, opus, {}), 400_000, 'a lower user threshold still wins');
  assert.equal(midWorkflowTriggerTokens(AUTO_BUDGET_TRIGGER, opus, { context: { tool_result_elision: false } }), AUTO_BUDGET_TRIGGER, 'no backstop, no cap');
  assert.equal(midWorkflowTriggerTokens(AUTO_BUDGET_TRIGGER, { ...opus, providerId: 'openai_codex', model: 'gpt-6.1-sol' }, {}), AUTO_BUDGET_TRIGGER);

  // --- The Dec 1 reproduction: the text estimate cannot see replayed thinking.
  const messages: any[] = [{ role: 'system', content: 'system prompt '.repeat(2_000) }];
  for (let i = 0; i < 40; i += 1) {
    messages.push({ role: 'assistant', content: `round ${i}`, tool_calls: [{ id: `t${i}`, type: 'function', function: { name: 'workspace_read', arguments: '{}' } }] });
    messages.push({ role: 'tool', tool_call_id: `t${i}`, content: 'file contents '.repeat(400) });
  }
  const estimate = estimateMessageTokenBreakdownForModel(messages, opus).totalTokens;
  assert.ok(estimate < midTrigger, `fixture: the text estimate (${estimate}) sits well under the trigger`);
  const observed = observeProviderContext(
    { usage: { inputTokens: 80, cacheReadTokens: 431_113, cacheWriteTokens: 5_687, outputTokens: 2_400, source: 'provider' } },
    messages.length,
    opus,
  );
  assert.equal(observed?.promptTokens, 436_880, 'Claude reports input + cache read + cache write');
  messages.push({ role: 'assistant', content: 'next', tool_calls: [{ id: 'tn', type: 'function', function: { name: 'workspace_edit', arguments: '{}' } }] });
  messages.push({ role: 'tool', tool_call_id: 'tn', content: 'ok '.repeat(500) });
  const projected = observedContextTokens(observed, messages, opus);
  assert.ok(projected > 436_880 + 2_400, 'new messages since the request are added on top');
  assert.ok(projected >= midTrigger, `compaction must fire (projected ${projected} vs trigger ${midTrigger})`);

  // A request Claude already cleared still re-sends the full history next round.
  const cleared = observeProviderContext(
    { usage: { inputTokens: 80, cacheReadTokens: 50_000, cacheWriteTokens: 205_000, outputTokens: 1_000, source: 'provider' }, contextEdits: { clearedToolUses: 30, clearedInputTokens: 181_000 } },
    messages.length,
    opus,
  );
  assert.equal(cleared?.promptTokens, 436_080, 'cleared tokens count toward the next request');
  assert.ok(observedContextTokens(cleared, messages, opus) >= midTrigger);

  // The anchor is dropped when it no longer describes this history or route.
  assert.equal(observedContextTokens(observed, messages.slice(0, 3), opus), 0, 'messages replaced by compaction');
  assert.equal(observedContextTokens(observed, messages, { ...opus, model: 'claude-sonnet-5-5' }), 0, 'model switched mid-turn');
  assert.equal(observeProviderContext({ usage: { inputTokens: 900, source: 'estimated' } }, 3, opus), undefined, 'estimates are not observations');
  assert.equal(observeProviderContext({}, 3, opus), undefined);
  // OpenAI-style usage reports cache as a subset of input, so it is not added twice.
  assert.equal(observeProviderContext({ usage: { inputTokens: 300_000, cacheReadTokens: 250_000, source: 'provider' } }, 3, { providerId: 'openai_codex', model: 'gpt-6.1-sol' })?.promptTokens, 300_000);

  // --- Applied edits are parsed, and only reported when something was cleared.
  assert.deepEqual(parseAppliedContextEdits({ applied_edits: [{ type: 'clear_tool_uses_20250919', cleared_tool_uses: 8, cleared_input_tokens: 180_000 }] }), { clearedToolUses: 8, clearedInputTokens: 180_000 });
  assert.equal(parseAppliedContextEdits({ applied_edits: [] }), undefined);
  assert.equal(parseAppliedContextEdits(undefined), undefined);
  assert.equal(parseAppliedContextEdits({ applied_edits: [{ cleared_tool_uses: 'x' }] }), undefined);

  // --- The real adapter sends the backstop edit and surfaces what Claude cleared.
  const adapter = new AnthropicAdapter({ providerId: 'anthropic', apiKey: 'test-not-a-secret' } as any);
  const tools = [{ type: 'function', function: { name: 'workspace_read', description: 'read', parameters: { type: 'object', properties: {} } } }];
  const originalFetch = globalThis.fetch;
  let request: any;
  let response: any;
  globalThis.fetch = (async (_url: any, init: any) => {
    request = JSON.parse(String(init?.body));
    return Response.json(response);
  }) as any;
  try {
    response = {
      content: [{ type: 'text', text: 'done' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 80, cache_read_input_tokens: 250_000, output_tokens: 10 },
      context_management: { applied_edits: [{ type: 'clear_tool_uses_20250919', cleared_tool_uses: 30, cleared_input_tokens: 181_000 }] },
    };
    const result = await adapter.chat([{ role: 'user', content: 'go' }], 'claude-opus-5-5', { max_tokens: 256, tools, num_ctx: 1_000_000 } as any);
    const sentEdit = request.context_management?.edits?.[0];
    assert.equal(sentEdit?.type, 'clear_tool_uses_20250919');
    assert.equal(sentEdit?.trigger?.value, 450_000);
    assert.equal(sentEdit?.clear_at_least?.value, 45_000);
    assert.deepEqual(result.contextEdits, { clearedToolUses: 30, clearedInputTokens: 181_000 });

    response = { content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 2 } };
    const quiet = await adapter.chat([{ role: 'user', content: 'go' }], 'claude-opus-5-5', { max_tokens: 256, tools, num_ctx: 1_000_000 } as any);
    assert.equal(quiet.contextEdits, undefined, 'nothing cleared, nothing reported');

    await adapter.chat([{ role: 'user', content: 'go' }], 'claude-opus-5-5', { max_tokens: 256, num_ctx: 1_000_000 } as any);
    assert.equal(request.context_management, undefined, 'no tools, no clearing');
  } finally {
    globalThis.fetch = originalFetch;
    if (savedEnv === undefined) delete process.env.PROMETHEUS_TOOL_RESULT_ELISION;
    else process.env.PROMETHEUS_TOOL_RESULT_ELISION = savedEnv;
  }

  console.log('compaction provider-anchor regression passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
