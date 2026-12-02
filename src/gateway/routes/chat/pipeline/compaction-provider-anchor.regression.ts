// Prometheus compaction owns long-turn context; Claude's tool-result clearing is a reported backstop.
//
// Dec 1 2026: a 98-round Opus 5.5 turn reached 437k real input tokens while the
// text estimate said ~228k, because every tool round replays the turn's thinking
// blocks and the estimate cannot see them. Mid-workflow compaction never ran;
// Claude's server-side clearing (trigger 450k) silently replaced all but the last
// 12 tool results instead. This pins: compaction anchors on the provider's own
// count, actually starts below the clearing trigger, the pressure router reads
// what compaction records, and any clearing is reported (stream + non-stream).
//
// Same day, follow-up: the 45% backstop pulled every Claude 5.5 compaction down
// to 427.5k on a 1M window (Raul: "why is this compacting already"). The
// backstop now sits at the window's real limit, so compaction honors the memory
// size the user chose.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

type Profile = import('../../../context/model-context').ModelContextProfile;
type RouteSnapshot = import('../../../chat/turn-route-snapshot').TurnRouteSnapshot;
type Deps = Parameters<typeof import('./compaction').configureCompactionDependencies>[0];
type Adapter = import('../../../../providers/anthropic-adapter').AnthropicAdapter;
type ChatOptions = Parameters<Adapter['chat']>[2];
type Msg = Record<string, unknown>;
interface SentRequest { context_management?: { edits?: Array<{ type?: string; trigger?: { value?: number }; clear_at_least?: { value?: number } }> } }

// Isolate config, sessions and the usage ledger before any Prometheus module loads.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-compaction-anchor-'));
for (const [key, dir] of Object.entries({
  PROMETHEUS_DATA_DIR: 'data', PROMETHEUS_APP_DATA_DIR: 'app', PROMETHEUS_RUNTIME_DIR: 'runtime', PROMETHEUS_WORKSPACE_DIR: 'workspace',
})) process.env[key] = path.join(sandbox, dir);
delete process.env.PROMETHEUS_TOOL_RESULT_ELISION;

const opus = {
  providerId: 'anthropic', model: 'claude-opus-5-5', contextWindowTokens: 1_000_000,
  maxOutputTokens: 128_000, tokenizer: 'anthropic', supportsReasoningTokens: true,
} as unknown as Profile;
const AUTO_BUDGET_TRIGGER = 953_136; // auto threshold for a 1M window (input budget)
const budget = {
  contextWindowTokens: 1_000_000, reservedOutputTokens: 32_768, reservedReasoningTokens: 10_000, safetyHeadroomTokens: 4_096,
  inputBudgetTokens: AUTO_BUDGET_TRIGGER, compactionTriggerTokens: AUTO_BUDGET_TRIGGER, toolContextBudgetTokens: 152_501, summaryBudgetTokens: 76_250,
};
const incidentUsage = { inputTokens: 80, cacheReadTokens: 431_113, cacheWriteTokens: 5_687, outputTokens: 2_400, source: 'provider' as const };
// A turn that has reached the capped 1M trigger (what starts a compaction).
const fullUsage = { ...incidentUsage, cacheReadTokens: 916_848 };
const CLEARING_1M = 967_232; // 1M minus the 32,768 output reserve
const CLEARING_MARGIN_1M = 48_361; // 5% of the clearing trigger
const MID_TRIGGER_1M = 918_871; // clearing minus the proportional 5% margin
const clearedEdit = { type: 'clear_tool_uses_20250919', cleared_tool_uses: 30, cleared_input_tokens: 181_000 };

function toolTurn(rounds: number): Msg[] {
  const messages: Msg[] = [{ role: 'system', content: 'system prompt '.repeat(2_000) }];
  for (let i = 0; i < rounds; i += 1) {
    messages.push({ role: 'assistant', content: `round ${i}`, tool_calls: [{ id: `t${i}`, type: 'function', function: { name: 'workspace_read', arguments: '{}' } }] });
    messages.push({ role: 'tool', tool_call_id: `t${i}`, content: 'file contents '.repeat(400) });
  }
  return messages;
}

async function main() {
  // require (not import()) so every module shares the gateway's one CommonJS graph;
  // a dynamic import can load a second copy with its own in-memory pressure map.
  const editing = require('../../../../providers/anthropic-context-editing') as typeof import('../../../../providers/anthropic-context-editing');
  const { estimateMessageTokenBreakdownForModel } = require('../../../context/model-context') as typeof import('../../../context/model-context');
  const compaction = require('./compaction') as typeof import('./compaction');
  const { getCompactionRequestPressure } = require('../../../context/compaction-pressure') as typeof import('../../../context/compaction-pressure');
  const { getSession } = require('../../../session') as typeof import('../../../session');
  const { AnthropicAdapter } = require('../../../../providers/anthropic-adapter') as typeof import('../../../../providers/anthropic-adapter');

  // --- Clearing trigger: one definition shared by the adapter and compaction.
  assert.equal(editing.anthropicToolClearingTriggerTokens('claude-opus-5-5', 1_000_000), CLEARING_1M, 'backstop at the real limit, not 45%');
  assert.equal(editing.anthropicToolClearingTriggerTokens('claude-haiku-5-5', 1_000_000), CLEARING_1M);
  assert.equal(editing.anthropicToolClearingTriggerTokens('claude-opus-5-5', 200_000), 184_000, '200k keeps its 16k output reserve free');
  assert.equal(editing.anthropicToolClearingTriggerTokens('claude-opus-5-5', 100_000), 92_000, 'small custom budgets keep an 8% reserve');
  assert.equal(editing.anthropicToolClearingTriggerTokens('claude-opus-4-8', 1_000_000), 0, 'not enabled outside the 5.5 family');
  assert.equal(editing.anthropicToolClearingTriggerTokens('claude-opus-5-5', 1_000_000, { context: { tool_result_elision: false } }), 0);
  assert.equal(editing.anthropicToolClearingTriggerTokens('claude-opus-5-5', 0), 0);
  process.env.PROMETHEUS_TOOL_RESULT_ELISION = '0';
  assert.equal(editing.anthropicToolClearingTriggerTokens('claude-opus-5-5', 1_000_000), 0, 'env kill switch');
  delete process.env.PROMETHEUS_TOOL_RESULT_ELISION;
  const edit = editing.anthropicToolClearingEdit(450_000);
  assert.equal(edit.keep.value, editing.TOOL_CLEARING_KEEP);
  assert.equal(edit.clear_at_least.value, 45_000, 'only clear an amount worth the cache rewrite');

  // --- Compaction's in-turn trigger sits below the backstop.
  const midTrigger = compaction.midWorkflowTriggerTokens(AUTO_BUDGET_TRIGGER, opus, {});
  assert.equal(midTrigger, MID_TRIGGER_1M, '1M budget retains a proportional 5% margin before clearing');
  assert.equal(CLEARING_1M - midTrigger, CLEARING_MARGIN_1M, '1M margin is exactly 5% of the clearing trigger');
  assert.ok(midTrigger > 0.9 * 1_000_000, 'a 1M chat compacts past 90%, not at 427.5k (the Dec 1 regression)');
  // Small selected budgets already leave more than a 5% clearing margin.
  const { buildContextBudget } = require('../../../context/model-context') as typeof import('../../../context/model-context');
  const expectedSmallAutoTriggers = new Map([[32_000, 22_464], [64_000, 48_000]]);
  for (const window of [32_000, 64_000]) {
    const profile = { ...opus, contextWindowTokens: window, reasoningBudgetTokens: 10_000 } as unknown as Profile;
    const auto = buildContextBudget(profile, { compactionThreshold: 'auto' }).compactionTriggerTokens;
    const trigger = compaction.midWorkflowTriggerTokens(auto, profile, {});
    assert.equal(auto, expectedSmallAutoTriggers.get(window), `${window}: fixture base budget`);
    assert.equal(trigger, auto, `${window}: selected budget remains honored when its existing margin is safe`);
  }
  // A 1M profile whose advertised output budget is just 8k otherwise collides
  // with clearing. It must retain the same relative 5% margin, not a one-token gap.
  const shortOutputProfile = { ...opus, maxOutputTokens: 8_192 } as unknown as Profile;
  const shortOutputBudget = buildContextBudget(shortOutputProfile, { compactionThreshold: 'auto' }).compactionTriggerTokens;
  const shortOutputTrigger = compaction.midWorkflowTriggerTokens(shortOutputBudget, shortOutputProfile, {});
  assert.ok(shortOutputBudget > MID_TRIGGER_1M, '8k-output 1M profile needs a clearing cap');
  assert.equal(shortOutputTrigger, MID_TRIGGER_1M, '8k-output 1M profile keeps the exact relative-margin cap');
  assert.ok(shortOutputTrigger <= CLEARING_1M - 16_000, '8k-output 1M profile stays at least 16k below clearing');
  const shortOutput200kProfile = { ...opus, contextWindowTokens: 200_000, maxOutputTokens: 8_192 } as unknown as Profile;
  const shortOutput200kBudget = buildContextBudget(shortOutput200kProfile, { compactionThreshold: 'auto' }).compactionTriggerTokens;
  const shortOutput200kTrigger = compaction.midWorkflowTriggerTokens(shortOutput200kBudget, shortOutput200kProfile, {});
  assert.equal(shortOutput200kTrigger, 168_000, '8k-output 200k profile keeps the 16k absolute clearing margin');
  assert.ok(184_000 - shortOutput200kTrigger >= 16_000, '8k-output 200k profile stays at least 16k below clearing');
  assert.equal(compaction.midWorkflowTriggerTokens(400_000, opus, {}), 400_000, 'a lower user threshold still wins');
  assert.equal(compaction.midWorkflowTriggerTokens(AUTO_BUDGET_TRIGGER, opus, { context: { tool_result_elision: false } }), AUTO_BUDGET_TRIGGER, 'no backstop, no cap');
  assert.equal(compaction.midWorkflowTriggerTokens(AUTO_BUDGET_TRIGGER, { ...opus, providerId: 'openai_codex', model: 'gpt-6.1-sol' }, {}), AUTO_BUDGET_TRIGGER);

  // --- Observation arithmetic.
  const messages = toolTurn(40);
  assert.ok(estimateMessageTokenBreakdownForModel(messages, opus).totalTokens < midTrigger, 'fixture: the text estimate sits well under the trigger');
  const observed = compaction.observeProviderContext({ usage: incidentUsage }, messages.length, opus);
  assert.equal(observed?.promptTokens, 436_880, 'Claude reports input + cache read + cache write');
  messages.push({ role: 'assistant', content: 'next', tool_calls: [{ id: 'tn', type: 'function', function: { name: 'workspace_edit', arguments: '{}' } }] });
  messages.push({ role: 'tool', tool_call_id: 'tn', content: 'ok '.repeat(500) });
  assert.ok(compaction.observedContextTokens(observed, messages, opus) > 436_880 + 2_400, 'messages added since the request count on top');
  const cleared = compaction.observeProviderContext(
    { usage: { ...incidentUsage, cacheReadTokens: 50_000, cacheWriteTokens: 205_000 }, contextEdits: { clearedToolUses: 30, clearedInputTokens: 181_000 } },
    messages.length, opus,
  );
  assert.equal(cleared?.promptTokens, 436_080, 'cleared tokens are re-sent next round, so they still count');
  assert.equal(compaction.observedContextTokens(observed, messages.slice(0, 3), opus), 0, 'anchor dropped once compaction replaced messages');
  assert.equal(compaction.observedContextTokens(observed, messages, { ...opus, model: 'claude-sonnet-5-5' }), 0, 'anchor dropped on a model switch');
  assert.equal(compaction.observeProviderContext({ usage: { inputTokens: 900, source: 'estimated' } }, 3, opus), undefined, 'estimates are not observations');
  assert.equal(
    compaction.observeProviderContext({ usage: { inputTokens: 300_000, cacheReadTokens: 250_000, source: 'provider' } }, 3, { providerId: 'openai_codex', model: 'gpt-6.1-sol' })?.promptTokens,
    300_000, 'OpenAI-style usage reports cache inside input; not added twice',
  );

  // --- The real compaction entry point starts a compaction only with the observed count.
  compaction.configureCompactionDependencies({
    ROLLING_COMPACTION_SUMMARY_PREFIX: '[Rolling context summary]',
    LEGACY_COMPACTION_SUMMARY_PREFIX: '[Context summary]',
    resolveRollingCompactionPolicy: () => ({ enabled: true, toolTurns: 4, summaryMaxWords: 800, model: '' }),
    CONTEXT_COMPACTION_TOOL_NAME: 'context_compaction',
  } as unknown as Deps);
  const snapshot = { provider: 'anthropic', model: 'claude-opus-5-5', contextProfile: opus, contextBudget: budget } as unknown as RouteSnapshot;
  const sessionId = 'regression_compaction_anchor';
  const started: Array<Record<string, unknown>> = [];
  const run = (observedContext?: typeof observed) => compaction.maybeRunMidWorkflowCompaction({
    sessionId,
    messages,
    toolResults: [],
    sendSSE: (event: string, data: { args?: Record<string, unknown> }) => { if (event === 'tool_call' && data.args?.phase === 'start') started.push(data.args); },
    // Aborted before the summary request: proves the attempt without a model call.
    abortSignal: { aborted: true },
    routeSnapshot: snapshot,
    observed: observedContext,
  });
  const before = messages.length;
  const estimateOnly = await run();
  assert.equal(estimateOnly.compacted, false);
  assert.equal(estimateOnly.triggerTokens, MID_TRIGGER_1M);
  assert.equal(started.length, 0, 'text estimate alone (the old behavior) never starts a compaction here');
  assert.equal((await run(observed)).compacted, false);
  assert.equal(started.length, 0, 'the 437k incident turn no longer compacts a 1M chat early');
  const full = compaction.observeProviderContext({ usage: fullUsage }, messages.length, opus);
  const anchored = await run(full);
  assert.equal(started.length, 1, 'provider-observed size starts a compaction');
  assert.equal(started[0].trigger_tokens, MID_TRIGGER_1M);
  assert.ok(Number(started[0].projected_tokens) >= MID_TRIGGER_1M);
  assert.equal(anchored.projectedTokens, started[0].projected_tokens);
  assert.equal(messages.length, before, 'an aborted attempt leaves the transcript untouched');

  // --- The pressure router reads with the same route key compaction recorded under.
  const route = compaction.midWorkflowPressureRoute(opus, budget);
  assert.equal(route.compactionTriggerTokens, MID_TRIGGER_1M);
  assert.equal(getCompactionRequestPressure(sessionId, getSession(sessionId), route), anchored.projectedTokens, 'router key matches the recorded pressure');
  assert.equal(getCompactionRequestPressure(sessionId, getSession(sessionId), { ...route, compactionTriggerTokens: AUTO_BUDGET_TRIGGER - 1 }), undefined, 'a different trigger key misses');

  // --- Applied edits are parsed, and only reported when something was cleared.
  assert.deepEqual(editing.parseAppliedContextEdits({ applied_edits: [clearedEdit] }), { clearedToolUses: 30, clearedInputTokens: 181_000 });
  assert.equal(editing.parseAppliedContextEdits({ applied_edits: [] }), undefined);
  assert.equal(editing.parseAppliedContextEdits(undefined), undefined);
  assert.equal(editing.parseAppliedContextEdits({ applied_edits: [{ cleared_tool_uses: 'x' }] }), undefined);

  // --- The real adapter sends the backstop edit and surfaces what Claude cleared.
  const adapter = new AnthropicAdapter({ providerId: 'anthropic', apiKey: 'test-not-a-secret' } as unknown as ConstructorParameters<typeof AnthropicAdapter>[0]);
  const tools = [{ type: 'function', function: { name: 'workspace_read', description: 'read', parameters: { type: 'object', properties: {} } } }];
  const options = (extra: Record<string, unknown> = {}) => ({ max_tokens: 256, tools, num_ctx: 1_000_000, ...extra }) as unknown as ChatOptions;
  const sse = (events: Array<Record<string, unknown>>) => events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join('');
  const streamBody = (where: 'top' | 'delta') => sse([
    { type: 'message_start', message: { usage: { input_tokens: 80, cache_read_input_tokens: 250_000 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'done' } },
    { type: 'content_block_stop', index: 0 },
    where === 'top'
      ? { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 }, context_management: { applied_edits: [clearedEdit] } }
      : { type: 'message_delta', delta: { stop_reason: 'end_turn', context_management: { applied_edits: [clearedEdit] } }, usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  ]);
  const originalFetch = globalThis.fetch;
  let request: SentRequest | undefined;
  let reply: () => Response = () => Response.json({});
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    request = JSON.parse(String(init?.body)) as SentRequest;
    return reply();
  }) as typeof fetch;
  try {
    reply = () => Response.json({
      content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn',
      usage: { input_tokens: 80, cache_read_input_tokens: 250_000, output_tokens: 10 },
      context_management: { applied_edits: [clearedEdit] },
    });
    const result = await adapter.chat([{ role: 'user', content: 'go' }], 'claude-opus-5-5', options());
    const sentEdit = request?.context_management?.edits?.[0];
    assert.equal(sentEdit?.type, 'clear_tool_uses_20250919');
    assert.equal(sentEdit?.trigger?.value, CLEARING_1M);
    assert.equal(sentEdit?.clear_at_least?.value, 96_723);
    assert.deepEqual(result.contextEdits, { clearedToolUses: 30, clearedInputTokens: 181_000 }, 'non-stream report');

    for (const where of ['top', 'delta'] as const) {
      reply = () => new Response(streamBody(where), { headers: { 'content-type': 'text/event-stream' } });
      const streamed = await adapter.chat([{ role: 'user', content: 'go' }], 'claude-opus-5-5', options({ onToken: () => {} }));
      assert.equal(streamed.message.content, 'done');
      assert.deepEqual(streamed.contextEdits, { clearedToolUses: 30, clearedInputTokens: 181_000 }, `stream report on message_delta (${where})`);
    }

    reply = () => Response.json({ content: [{ type: 'text', text: 'done' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 2 } });
    const quiet = await adapter.chat([{ role: 'user', content: 'go' }], 'claude-opus-5-5', options());
    assert.equal(quiet.contextEdits, undefined, 'nothing cleared, nothing reported');
    await adapter.chat([{ role: 'user', content: 'go' }], 'claude-opus-5-5', { max_tokens: 256, num_ctx: 1_000_000 } as unknown as ChatOptions);
    assert.equal(request?.context_management, undefined, 'no tools, no clearing');
  } finally {
    globalThis.fetch = originalFetch;
  }

  console.log('compaction provider-anchor regression passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
