/**
 * Prompt-cache hit regressions (2026-12-09 audit of model-usage.jsonl).
 *
 * 1. Anthropic cross-turn reuse: the NEXT turn's real history shape (prior tool
 *    rounds collapsed into assistant text, sometimes with the turn's trigger not
 *    stored as a user message) must still read the previous turn's history from
 *    a cache entry inside Anthropic's 20-block lookback.
 * 2. Codex GPT-6.2+: the stable prompt leads `input` as a developer item because
 *    the backend renders `instructions` after the input.
 * 3. xAI: a stable per-session x-grok-conv-id routes requests to a warm cache.
 */
import assert from 'node:assert/strict';
import {
  AnthropicAdapter,
  ANTHROPIC_MAX_CACHE_BREAKPOINTS,
  anthropicStableCacheTtl,
  applyAnthropicHistoryAnchor,
} from './anthropic-adapter';
import { OpenAICodexAdapter, CODEX_LEADING_INSTRUCTIONS_POINTER, codexRendersInstructionsAfterInput } from './openai-codex-adapter';
import { OpenAICompatAdapter } from './openai-compat-adapter';
import { PROMPT_CACHE_MARKER, type ChatMessage } from './LLMProvider';

const LOOKBACK_BLOCKS = 20;

function flatten(body: any) {
  const blocks: string[] = [];
  const marks: Array<{ index: number; ttl: string }> = [];
  const push = (label: string, block: any) => {
    const { cache_control, ...rest } = block;
    blocks.push(JSON.stringify([label, rest]));
    if (cache_control) marks.push({ index: blocks.length - 1, ttl: cache_control.ttl === '1h' ? '1h' : '5m' });
  };
  for (const tool of body.tools || []) push('tool', tool);
  for (const block of body.system || []) push('system', block);
  for (const message of body.messages || []) {
    const content = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content;
    for (const block of content) push(message.role, block);
  }
  return { blocks, marks };
}

/** Largest number of prefix blocks `next` can read from entries `prev` wrote (exact prefix + lookback). */
function reusedBlocks(prev: any, next: any): number {
  const a = flatten(prev);
  const b = flatten(next);
  let best = 0;
  for (const mark of a.marks) {
    if (mark.index >= b.blocks.length) continue;
    if (!a.blocks.slice(0, mark.index + 1).every((block, i) => block === b.blocks[i])) continue;
    const reachable = b.marks.some(m => m.index >= mark.index && m.index - mark.index <= LOOKBACK_BLOCKS);
    if (reachable) best = Math.max(best, mark.index + 1);
  }
  return best;
}

function assertValidBreakpoints(body: any, label: string) {
  const { marks } = flatten(body);
  assert.ok(marks.length <= ANTHROPIC_MAX_CACHE_BREAKPOINTS, `${label}: at most 4 breakpoints (got ${marks.length})`);
  let seenFiveMinute = false;
  for (const mark of marks) {
    if (mark.ttl === '5m') seenFiveMinute = true;
    else assert.ok(!seenFiveMinute, `${label}: a 1h breakpoint must never follow a 5m one`);
  }
}

async function anthropicCrossTurn() {
  const adapter = new AnthropicAdapter({ providerId: 'anthropic', apiKey: '***' });
  const fetched: any[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: any, init: any) => {
    fetched.push(JSON.parse(String(init?.body)));
    return Response.json({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' });
  }) as typeof fetch;
  const system = (ctx: string): ChatMessage => ({ role: 'system', content: `${'Stable instructions. '.repeat(400)}${PROMPT_CACHE_MARKER}${ctx}` });
  const tools = [{ function: { name: 'read', parameters: { type: 'object', properties: {} } } }];
  const round = (id: string): ChatMessage[] => [
    { role: 'assistant', content: '', tool_calls: [{ id, type: 'function', function: { name: 'read', arguments: '{}' } }] },
    { role: 'tool', content: `Result ${id}`, tool_call_id: id },
  ];
  const history: ChatMessage[] = [];
  for (let i = 0; i < 6; i += 1) history.push({ role: 'user', content: `Older request ${i}` }, { role: 'assistant', content: `Older answer ${i}` });
  try {
    for (const cacheWorkload of ['interactive_main', undefined]) {
      fetched.length = 0;
      const call = (messages: ChatMessage[]) => adapter.chat(messages, 'claude-haiku-4-5', { think: false, cacheWorkload, tools });
      // Turn N: first request and two tool rounds.
      const turnN: ChatMessage[] = [system('ctx N'), ...history, { role: 'user', content: 'Request N' }];
      await call(turnN);
      await call([...turnN, ...round('a')]);
      await call([...turnN, ...round('a'), ...round('b')]);
      // Turn N+1 as the gateway really rebuilds it: tool rounds collapsed to assistant text.
      await call([system('ctx N+1'), ...history, { role: 'user', content: 'Request N' }, { role: 'assistant', content: 'Finished N' }, { role: 'user', content: 'Request N+1' }]);
      // Turn N+2 whose trigger (background result) was never stored as a user message.
      await call([system('ctx N+2'), ...history, { role: 'user', content: 'Request N' }, { role: 'assistant', content: 'Finished N' }, { role: 'assistant', content: 'Finished N+1' }, { role: 'user', content: 'Request N+2' }]);
      const [first, , last, nextTurn, triggerless] = fetched;
      for (const [index, body] of fetched.entries()) assertValidBreakpoints(body, `${cacheWorkload} request ${index}`);
      const historyBlocks = flatten(first).blocks.length - 2; // everything before "Request N" + its context
      assert.ok(reusedBlocks(last, nextTurn) >= historyBlocks, `${cacheWorkload}: next turn reads the prior history (got ${reusedBlocks(last, nextTurn)} of ${historyBlocks})`);
      assert.ok(reusedBlocks(nextTurn, triggerless) >= historyBlocks + 2, `${cacheWorkload}: a turn whose trigger was not stored still reads prior history`);
      const anchorTtl = flatten(nextTurn).marks.at(-2)?.ttl;
      assert.equal(anchorTtl, cacheWorkload === 'interactive_main' ? '1h' : '5m', `${cacheWorkload}: anchor TTL follows the stable prefix TTL`);
      assert.equal(flatten(nextTurn).marks.at(-1)?.ttl, '5m', 'rolling tail stays 5m');
    }
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(anthropicStableCacheTtl('interactive_main'), '1h');
  assert.equal(anthropicStableCacheTtl(undefined), '5m');
  assert.equal(anthropicStableCacheTtl('executor'), '5m', 'one-off/unknown callers keep 5m');

  // Stored replay blocks are shared objects: the anchor must clone, never mutate.
  const shared = { type: 'text', text: 'Stored assistant reply' };
  const stored = { role: 'assistant', content: [shared] };
  const body: any = { tools: [], system: [], messages: [stored, { role: 'user', content: [{ type: 'text', text: 'next', cache_control: { type: 'ephemeral' } }] }] };
  assert.equal(applyAnthropicHistoryAnchor(body), true);
  assert.equal((shared as any).cache_control, undefined, 'stored block untouched');
  assert.equal(stored.content[0], shared, 'stored message untouched');
  assert.deepEqual(body.messages[0].content[0].cache_control, { type: 'ephemeral' });
  assert.equal(applyAnthropicHistoryAnchor(body), false, 'idempotent');

  // Tool-result-only user messages are not "input": the anchor stays before the turn's real input.
  const inTurn: any = { tools: [], system: [], messages: [
    { role: 'assistant', content: 'Prior answer' },
    { role: 'user', content: 'Turn input' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'read', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
  ] };
  assert.equal(applyAnthropicHistoryAnchor(inTurn), true);
  assert.ok(inTurn.messages[0].content[0].cache_control, 'anchor on the end of prior history');

  // Never a 5th breakpoint, never 1h after 5m, never on thinking blocks.
  const full: any = { tools: [{ name: 'a', cache_control: { type: 'ephemeral' } }], system: [{ type: 'text', text: 's', cache_control: { type: 'ephemeral' } }], messages: [
    { role: 'assistant', content: 'x' },
    { role: 'user', content: [{ type: 'text', text: 'y', cache_control: { type: 'ephemeral' } }, { type: 'text', text: 'z', cache_control: { type: 'ephemeral' } }] },
  ] };
  assert.equal(applyAnthropicHistoryAnchor(full, '1h'), false, 'already at 4 breakpoints');
  const mixed: any = { tools: [{ name: 'a', cache_control: { type: 'ephemeral' } }], system: [], messages: [{ role: 'assistant', content: 'x' }, { role: 'user', content: 'y' }] };
  assert.equal(applyAnthropicHistoryAnchor(mixed, '1h'), true);
  assert.deepEqual(mixed.messages[0].content[0].cache_control, { type: 'ephemeral' }, 'downgraded to 5m after a 5m tool breakpoint');
  const thinkingOnly: any = { messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'hm', signature: 's' }] }, { role: 'user', content: 'y' }] };
  assert.equal(applyAnthropicHistoryAnchor(thinkingOnly), false, 'thinking blocks cannot carry cache_control');
  assert.equal(applyAnthropicHistoryAnchor({ messages: [{ role: 'user', content: 'only input' }] }), false, 'no history, no anchor');
}

async function codexLeadingInstructions() {
  for (const model of ['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.3', 'gpt-7-sol']) assert.equal(codexRendersInstructionsAfterInput(model), true, model);
  for (const model of ['gpt-6.1-sol', 'gpt-6-luna', 'gpt-6-astra', 'gpt-5.6-terra', 'gpt-5.4-mini', 'chatgpt', 'o3']) assert.equal(codexRendersInstructionsAfterInput(model), false, model);

  const adapter = new OpenAICodexAdapter(process.cwd());
  (adapter as any).getHeaders = async () => ({ 'Content-Type': 'application/json' });
  const requests: any[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: any, init: any) => {
    requests.push(JSON.parse(init.body));
    return new Response('data: ' + JSON.stringify({ type: 'response.completed', response: { output: [{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }], usage: { input_tokens: 10, output_tokens: 1 } } }) + '\n\n', { status: 200 });
  }) as typeof fetch;
  const base: ChatMessage[] = [
    { role: 'system', content: `Stable policy${PROMPT_CACHE_MARKER}Runtime context` },
    { role: 'user', content: 'Earlier' }, { role: 'assistant', content: 'Earlier answer' },
    { role: 'user', content: 'Current' },
  ];
  const withRound: ChatMessage[] = [...base,
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }] } as any,
    { role: 'tool', tool_call_id: 'c1', content: 'out' } as any,
  ];
  try {
    await adapter.chat(base, 'gpt-6.2-astra', { sessionId: 's' });
    await adapter.chat(withRound, 'gpt-6.2-astra', { sessionId: 's' });
    const [a, b] = requests;
    assert.equal(a.instructions, CODEX_LEADING_INSTRUCTIONS_POINTER);
    assert.deepEqual(a.input[0], { role: 'developer', content: 'Stable policy' }, 'stable prompt leads the input');
    assert.equal(a.input.at(-2).role, 'developer', 'volatile context stays right before the latest user message');
    assert.equal(a.input.at(-2).content, 'Runtime context');
    assert.deepEqual(b.input.slice(0, a.input.length), a.input, 'tool round only appends: whole prior request is a cacheable prefix');
    assert.equal(JSON.stringify(a).split('Stable policy').length - 1, 1, 'stable prompt sent once');

    requests.length = 0;
    await adapter.chat(base, 'gpt-6.1-sol', { sessionId: 's' });
    assert.equal(requests[0].instructions, 'Stable policy', 'older models keep instructions');
    assert.equal(requests[0].input[0].role, 'user', 'older models get no leading developer item');

    requests.length = 0;
    await adapter.chat([{ role: 'system', content: 'Unmarked policy' }, { role: 'user', content: 'Hi' }], 'gpt-6.2-sol');
    assert.deepEqual(requests[0].input[0], { role: 'developer', content: 'Unmarked policy' }, 'unmarked prompts also lead the input');
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function xaiConversationRouting() {
  const headersSeen: Array<Record<string, string>> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: any, init: any) => {
    headersSeen.push(Object.fromEntries(new Headers(init?.headers || {}).entries()));
    return Response.json({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 10, completion_tokens: 1 } });
  }) as typeof fetch;
  const make = (providerId: string) => new OpenAICompatAdapter({ providerId, endpoint: 'https://example.test', apiKey: 'test' } as any);
  const messages: ChatMessage[] = [{ role: 'user', content: 'hi' }];
  try {
    const xai = make('xai');
    await xai.chat(messages, 'grok-4.6', { sessionId: 'session-a' });
    await xai.chat(messages, 'grok-4.6', { sessionId: 'session-a' });
    await xai.chat(messages, 'grok-4.6', { sessionId: 'session-b' });
    await xai.chat(messages, 'grok-4.6');
    await make('openai').chat(messages, 'gpt-4.1', { sessionId: 'session-a' });
    const ids = headersSeen.map(h => h['x-grok-conv-id']);
    assert.match(ids[0] || '', /^[a-f0-9]{32}$/);
    assert.equal(ids[0], ids[1], 'stable per session');
    assert.notEqual(ids[0], ids[2], 'isolated between sessions');
    assert.equal(ids[3], undefined, 'no session, no affinity');
    assert.equal(ids[4], undefined, 'other providers unchanged');
    assert.ok(!String(ids[0]).includes('session-a'), 'opaque: never the raw session id');
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function main() {
  await anthropicCrossTurn();
  await codexLeadingInstructions();
  await xaiConversationRouting();
  console.log('PASS anthropic cross-turn history anchor (incl. untracked triggers, 1h interactive TTL, 4-breakpoint/TTL-order limits), codex 6.2 leading instructions, xAI conversation routing');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
