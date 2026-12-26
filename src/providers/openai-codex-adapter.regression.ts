import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { estimateModelUsageCost, usageRowCostMicros } from './model-pricing';
import { loadTokens, saveTokens } from '../auth/openai-oauth';
import { CodexIncompleteStreamError, OpenAICodexAdapter, codexHttpErrorDetail } from './openai-codex-adapter';
import { readChatRouterSource } from '../testing/chat-router-source';
import { persistentDeadline, remainingPersistentMs, utcClock } from './codex-persistent';
import { PersistentTurn, persistentTurnActive } from '../gateway/chat/persistent-turn';

assert.equal(codexHttpErrorDetail('{"error":{"message":"Unsupported model sol"}}'), 'Unsupported model sol');
assert.equal(codexHttpErrorDetail('not JSON'), '');
assert.equal(codexHttpErrorDetail('{"error":{"message":"Bearer secret123 sk-examplekey"}}'), 'Bearer [redacted] [redacted]');

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  }), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

async function parse(chunks: string[], options?: any) {
  const adapter = new OpenAICodexAdapter(process.cwd());
  return (adapter as any).parseSSEStream(sseResponse(chunks), 'gpt-5.6-sol', options);
}

async function main(): Promise<void> {
  const authDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-codex-accounts-'));
  try {
    const token = { access_token: 'test-access-token', refresh_token: 'test-refresh-token', expires_at: Date.now() + 3_600_000 };
    saveTokens(authDir, token, 'connected');
    const accountAdapter = new OpenAICodexAdapter({ configDir: authDir, accountId: 'unfinished', accountIds: ['connected'] });
    assert.equal(await accountAdapter.testConnection(), true, 'connection test must try a connected named account');
    assert.equal(await new OpenAICodexAdapter({ configDir: authDir, accountId: 'unfinished' }).testConnection(), false);
    saveTokens(authDir, token);
    assert.equal(loadTokens(authDir, 'unfinished'), null, 'an unfinished account must not inherit a legacy unscoped token');
    assert.ok(loadTokens(authDir, 'default'), 'the default account must retain legacy token compatibility');
  } finally {
    fs.rmSync(authDir, { recursive: true, force: true });
  }

  const completedTextEvent = JSON.stringify({
    type: 'response.completed',
    response: {
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'Actual final response.' }] }],
      usage: { input_tokens: 10, output_tokens: 4 },
    },
  });

  for (const total_tokens of [undefined, 0, 141]) {
    const frame = JSON.parse(completedTextEvent);
    frame.response.usage = { input_tokens: 100, output_tokens: 40, total_tokens,
      input_tokens_details: { cached_tokens: 60 }, output_tokens_details: { reasoning_tokens: 30 } };
    const { usage } = await parse([`data: ${JSON.stringify(frame)}`]);
    assert.equal(usage.totalTokens, total_tokens === 141 ? 141 : 140);
    assert.equal(usage.outputTokens, 40);
    assert.equal(usage.reasoningTokens, 30);
    const snapshot = { version: 'fixture', signature: 'fixture', overrides: { example: { input: 2, cache_read: 1, output: 5, reasoning: 7 } } };
    for (const provider of ['openai_codex', 'openai', 'xai']) {
      const row = { ...usage, model: 'example', provider };
      const cost = estimateModelUsageCost(row, snapshot);
      assert.equal(cost.outputCostMicros, provider === 'xai' ? 200 : 50);
      assert.equal(cost.reasoningCostMicros, 210);
      assert.equal(cost.totalCostMicros, provider === 'xai' ? 550 : 400);
      assert.equal(estimateModelUsageCost({ ...row, reasoningTokens: 0 }, snapshot).totalCostMicros, 340);
      assert.equal(usageRowCostMicros({ ...row, totalCostMicros: 123 }, snapshot), 123);
    }
  }
  const trailing = await parse([`data: ${completedTextEvent}`]);
  assert.equal(trailing.message.content, 'Actual final response.', 'an unterminated final SSE line must be parsed');

  await assert.rejects(
    () => parse(['data: {"type":"response.output_text.delta","delta":"partial"}\n\n']),
    (error: unknown) => error instanceof CodexIncompleteStreamError
      && /before response\.completed/.test(error.message),
    'a stream that closes before response.completed must be retryable failure, not a partial final',
  );

  for (const [frame, reason, retryable] of [
    [{ type: 'response.failed', response: { error: { code: 'server_error' } } }, 'server_error', true],
    [{ type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' } } }, 'max_output_tokens', false],
    [{ type: 'error', code: 'rate_limit_exceeded' }, 'rate_limit_exceeded', false],
    [{ type: 'error', error: { code: 'private_input', message: 'never echo' } }, 'unspecified', false],
  ] as const) {
    await assert.rejects(() => parse([`data:${JSON.stringify(frame)}\n\n`]), (err: any) =>
      err.code === 'CODEX_TERMINAL_EVENT' && err.message === `openai_codex reported ${frame.type}: ${reason}.` && err.retryable === retryable);
  }
  const emptyProviderEvents: any[] = [];
  await assert.rejects(
    () => parse(['data: {"type":"response.completed","response":{"output":[]}}\n\n'], {
      onModelEvent: (event: any) => emptyProviderEvents.push(event),
    }),
    (error: unknown) => error instanceof CodexIncompleteStreamError
      && /no assistant text or tool calls/.test(error.message)
      && error.diagnostics.failureClass === 'empty_completion'
      && error.diagnostics.outputItemCount === 0,
    'an empty completed response must be retryable failure with bounded diagnostics',
  );
  assert.equal(emptyProviderEvents[0]?.data?.failureClass, 'empty_completion');
  assert.deepEqual(emptyProviderEvents[0]?.data?.outputItemTypes, []);

  const toolCall = await parse([
    'data: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","call_id":"call_1","name":"example","arguments":""}}\n\n',
    'data: {"type":"response.completed","response":{"output":[{"type":"function_call","call_id":"call_1","name":"example","arguments":"{\\"ok\\":true}"}]}}\n\n',
  ]);
  assert.equal(toolCall.message.tool_calls?.[0]?.id, 'call_1', 'completed tool calls must remain valid output');
  assert.equal(toolCall.message.tool_calls?.[0]?.function.arguments, '{"ok":true}');

  const phasedEvents: any[] = [];
  const phasedCommentary = await parse([
    'data: {"type":"response.output_item.added","output_index":0,"item":{"id":"msg_commentary","type":"message","phase":"commentary","content":[]}}\n\n',
    'data: {"type":"response.output_text.delta","item_id":"msg_commentary","output_index":0,"delta":"I found the cause."}\n\n',
    'data: {"type":"response.output_item.done","output_index":0,"item":{"id":"msg_commentary","type":"message","phase":"commentary","content":[{"type":"output_text","text":"I found the cause."}]}}\n\n',
    'data: {"type":"response.completed","response":{"output":[{"id":"msg_commentary","type":"message","phase":"commentary","content":[{"type":"output_text","text":"I found the cause."}]}]}}\n\n',
  ], { onModelEvent: (event: any) => phasedEvents.push(event) });
  assert.equal(phasedCommentary.message.phase, 'commentary', 'assistant phase must survive stream completion');
  assert.equal(phasedCommentary.message.item_id, 'msg_commentary', 'assistant item identity must survive stream completion');
  assert.equal(phasedEvents.find((event) => event.type === 'assistant_delta')?.phase, 'commentary');

  // Native reasoning (including public summaries) is thinking, never assistant
  // commentary. Only actual output_text belongs to the assistant token lane.
  const sse = (event: any) => `data: ${JSON.stringify(event)}\n\n`;
  const encrypted = { type: 'reasoning', id: 'rs_native', summary: [], encrypted_content: 'opaque-test-reasoning' };
  const commentary = { type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: 'Looking.' }] };
  const fn = { type: 'function_call', call_id: 'call_native', name: 'lookup', arguments: '{}' };
  const codex = new OpenAICodexAdapter(process.cwd());
  (codex as any).getHeaders = async () => ({ 'ChatGPT-Account-ID': 'first' });
  const realFetch = globalThis.fetch;
  const sent: any[] = [];
  globalThis.fetch = async (_url, init) => {
    sent.push(JSON.parse(String(init?.body)));
    return sseResponse([
      sse({ type: 'response.output_item.done', output_index: 1, item: encrypted }),
      sse({ type: 'response.completed', response: { output: [commentary, { ...encrypted, encrypted_content: undefined }, fn] } }),
    ]);
  };
  try {
    const history: any[] = [{ role: 'user', content: 'Lookup' }];
    const first = await codex.chat(history, 'gpt-5.6-sol');
    history.push(structuredClone(first.message), { role: 'tool', tool_call_id: fn.call_id, content: 'found' });
    await codex.chat(history, 'gpt-5.6-sol');
    assert.deepEqual(sent[1].include, ['reasoning.encrypted_content']);
    assert.equal(sent[1].store, false);
    assert.deepEqual(sent[1].input.slice(1), [commentary, encrypted, fn, { type: 'function_call_output', call_id: fn.call_id, output: 'found' }]);
    (codex as any).getHeaders = async () => ({ 'ChatGPT-Account-ID': 'other' });
    await codex.chat(history, 'gpt-5.6-sol');
    assert.ok(!JSON.stringify(sent[2]).includes(encrypted.encrypted_content));

    const astra = 'gpt-6.3-astra';
    const started = Date.now();
    const deadline = persistentDeadline(started, 'Fix X. Done when tests pass. Stop after 10 minutes.');
    assert.equal(deadline, started + 600_000);
    assert.equal(persistentDeadline(started, 'Optimize the API so p95 responds within 2 seconds', 3_600_000), started + 3_600_000);
    assert.equal(persistentDeadline(started, 'Finish in at most 90 seconds. Stop after 3 hours.'), started + 10_800_000);
    assert.equal(persistentDeadline(started, 'Keep each retry limited to 5 seconds'), started + 86_400_000);
    assert.equal(persistentDeadline(started, 'Stop after 0 minutes', 60_000), started + 60_000);
    assert.equal(persistentDeadline(started, 'Time budget: 3 hours. Stop after 45 seconds.'), started + 45_000);
    assert.equal(remainingPersistentMs(persistentDeadline(started, ''), started + 43_200_000), 43_200_000);
    assert.throws(() => remainingPersistentMs(deadline, deadline), /expired/);
    await codex.chat(history, astra, { think: 'persistent', persistentDeadlineAt: deadline });
    assert.deepEqual(sent[3].reasoning, { effort: 'disabled', context: 'all_turns' });
    assert.deepEqual(sent[3].input.at(-1), { type: 'configuration_update', reasoning: { effort: 'disabled' } });
    assert.equal(sent[3].input.filter((m: any) => m.role === 'developer' && m.content.includes('<persistent_mode>') && m.content.includes(utcClock(deadline))).length, 1);
    assert.equal(sent[3].tools.filter((t: any) => t.name === 'clock__curr_time').length, 1);
    await codex.chat(history, astra, { think: 'max' });
    assert.deepEqual(sent[4].reasoning, { effort: 'max', summary: 'auto' });
    assert.doesNotMatch(JSON.stringify(sent[4]), /persistent_mode|clock__curr_time|configuration_update/);
    await assert.rejects(codex.chat(history, astra, { think: 'persistent' }), /deadline/);
    const stop = new AbortController();
    let expired = 0;
    const turn = new PersistentTurn('test', started, () => expired++, stop.signal);
    assert.equal(turn.route('openai_codex', astra, 'persistent', 'Stop after 10 minutes'), deadline);
    assert.equal(persistentTurnActive('test'), true);
    assert.equal(turn.route('openai', astra, 'persistent', ''), undefined);
    assert.equal(persistentTurnActive('test'), false);
    assert.equal(turn.route('openai_codex', astra, 'persistent', ''), deadline);
    stop.abort();
    assert.equal(turn.route('openai_codex', astra, 'persistent', ''), undefined);
    assert.equal(persistentTurnActive('test', deadline), false);
    assert.equal(expired, 0);
    await assert.rejects(codex.chat(history, astra, { think: 'persistent', persistentDeadlineAt: deadline, abortSignal: stop.signal }));
    assert.equal(sent.length, 5);
    const resumed = new PersistentTurn('resumed', started, () => expired++);
    assert.throws(() => resumed.route('openai_codex', astra, 'persistent', '', {}), /deadline/);
    resumed.route('openai_codex', astra, 'persistent', '', { persistentDeadlineAt: deadline });
    assert.equal(persistentTurnActive('resumed', deadline + 1), false);
    assert.equal(expired, 1);

    // Compress only the ordinary idle/request timers. The exact same slow
    // transport must time out for Max but complete under a confirmed deadline.
    const nativeTimer = globalThis.setTimeout;
    const slow = globalThis.fetch;
    try {
      globalThis.setTimeout = ((fn: (...args: any[]) => void, ms: number, ...args: any[]) =>
        nativeTimer(fn, ms >= 60_000 ? 5 : ms, ...args)) as typeof setTimeout;
      globalThis.fetch = async (url, init) => {
        await new Promise(resolve => nativeTimer(resolve, 30));
        return slow(url, init);
      };
      await assert.rejects(codex.chat(history, astra, { think: 'max' }), /exceeded|no activity/);
      await codex.chat(history, astra, { think: 'persistent', persistentDeadlineAt: Date.now() + 30_000 });
      const midstream = new AbortController();
      const late: string[] = [];
      const pending = codex.chat(history, astra, { think: 'persistent', persistentDeadlineAt: Date.now() + 30_000,
        abortSignal: midstream.signal, onToken: token => late.push(token) });
      nativeTimer(() => midstream.abort(), 5);
      await assert.rejects(pending, /canceled/);
      assert.deepEqual(late, []);
    } finally { globalThis.setTimeout = nativeTimer; }
  } finally { globalThis.fetch = realFetch; }

  const reasoningDeltaTypes = [
    'response.reasoning_summary_text.delta',
    'response.reasoning_summary.delta',
    'response.reasoning_text.delta',
    'response.reasoning.delta',
  ];
  for (const nativeType of reasoningDeltaTypes) {
    const summaries: string[] = [];
    const thoughts: string[] = [];
    const tokens: string[] = [];
    const events: any[] = [];
    const fragments = ['  Considering', ' ', 'the options.\n', '\n'];
    const commentary = '  I found the cause.\n';
    const isSummary = nativeType.includes('summary');
    const result = await parse([
      ...fragments.map((delta) => sse({ type: nativeType, delta })),
      sse({ type: 'response.output_item.added', output_index: 1, item: { id: 'msg_progress', type: 'message', phase: 'commentary', content: [] } }),
      sse({ type: 'response.output_text.delta', item_id: 'msg_progress', output_index: 1, delta: commentary }),
      sse({ type: 'response.completed', response: { output: [
        { id: 'msg_progress', type: 'message', phase: 'commentary', content: [{ type: 'output_text', text: commentary }] },
      ] } }),
    ], {
      onThinking: (text: string) => thoughts.push(text),
      onReasoningSummary: (text: string) => summaries.push(text),
      onToken: (text: string) => tokens.push(text),
      onModelEvent: (event: any) => events.push(event),
    });
    assert.deepEqual(summaries, isSummary ? fragments : [], `${nativeType}: summary lane must preserve raw fragments`);
    assert.deepEqual(thoughts, isSummary ? [] : fragments, `${nativeType}: raw thinking must stay separate from summaries`);
    assert.deepEqual(tokens, [commentary], `${nativeType}: reasoning must never become assistant output tokens`);
    assert.equal(result.thinking, fragments.join(''), `${nativeType}: accumulated thinking must preserve whitespace`);
    assert.equal(result.message.content, commentary);
    assert.equal(result.message.phase, 'commentary');
    assert.deepEqual(events.filter((event) => event.type === 'reasoning_delta').map((event) => ({ text: event.text, summary: event.summary, nativeType: event.nativeType })),
      fragments.map((text) => ({ text, summary: isSummary, nativeType })));
    assert.deepEqual(events.filter((event) => event.type === 'assistant_delta').map((event) => ({ text: event.text, phase: event.phase })),
      [{ text: commentary, phase: 'commentary' }], 'only actual output_text should produce assistant commentary events');
  }

  const summaryText = '  A reasoning summary.\n';
  const reasoningItem = { id: 'reasoning_1', type: 'reasoning', summary: [{ type: 'summary_text', text: summaryText }] };
  const summaryFallbacks = [
    { type: 'response.reasoning_summary_text.done', text: summaryText },
    { type: 'response.reasoning_summary.done', text: summaryText },
    { type: 'response.reasoning_summary_part.done', part: { type: 'summary_text', text: summaryText } },
    { type: 'response.output_item.done', item: reasoningItem },
  ];
  // Include snapshot-only completion, and ensure done/item/completed snapshots
  // do not replay a summary that was already emitted through deltas.
  for (const prefix of [[], ...summaryFallbacks.map((event) => [event]), [{ type: 'response.reasoning_summary_text.delta', delta: summaryText }, ...summaryFallbacks]]) {
    const summaries: string[] = [];
    const thoughts: string[] = [];
    const tokens: string[] = [];
    const events: any[] = [];
    const result = await parse([
      ...prefix.map(sse),
      sse({ type: 'response.completed', response: { output: [reasoningItem,
        { type: 'message', phase: 'final_answer', content: [{ type: 'output_text', text: 'Final answer.' }] },
      ] } }),
    ], {
      onReasoningSummary: (text: string) => summaries.push(text),
      onThinking: (text: string) => thoughts.push(text),
      onToken: (text: string) => tokens.push(text),
      onModelEvent: (event: any) => events.push(event),
    });
    assert.deepEqual(summaries, [summaryText], 'summary fallbacks must emit once without trimming or commentary promotion');
    assert.deepEqual(thoughts, []);
    assert.deepEqual(tokens, [], 'reasoning snapshots must not synthesize assistant token deltas');
    assert.equal(result.thinking, summaryText);
    assert.equal(result.message.content, 'Final answer.');
    assert.equal(result.message.phase, 'final_answer');
    assert.equal(events.filter((event) => event.type === 'reasoning_delta' || event.type === 'reasoning_done').length, 1);
    assert.ok(events.filter((event) => event.type === 'reasoning_delta' || event.type === 'reasoning_done').every((event) => event.summary === true));
    assert.equal(events.filter((event) => event.type === 'assistant_delta').length, 0);
  }

  const replayInput = (new OpenAICodexAdapter(process.cwd()) as any).buildInput([
    { role: 'user', content: 'Investigate' },
    {
      role: 'assistant',
      content: 'I found the cause.',
      phase: 'commentary',
      tool_calls: [{ id: 'call_replay', type: 'function', function: { name: 'inspect', arguments: '{}' } }],
    },
    { role: 'tool', tool_call_id: 'call_replay', content: 'evidence' },
  ]);
  assert.deepEqual(replayInput[1], { role: 'assistant', content: 'I found the cause.', phase: 'commentary' }, 'commentary preceding a tool call must be replayed');
  assert.equal(replayInput[2]?.type, 'function_call');

  const adapterSource = fs.readFileSync('src/providers/openai-codex-adapter.ts', 'utf8');
  assert.match(adapterSource, /allowIncompleteStreamRetry\s*=\s*true/, 'incomplete streams must have a one-retry guard');
  assert.match(adapterSource, /return runRequest\(requestedModel, allowFallback, fallbackFrom, fallbackReason, false, accountIndex\)/, 'the retry must disable itself after one attempt while staying on the same account');
  assert.match(adapterSource, /isRetryableAccountFailure\(response\.status, text\)/, 'quota and credential failures must advance to another configured account');
  assert.match(adapterSource, /accountId: activeAccountId/, 'the account that served the request must be recorded with usage');
  assert.doesNotMatch(adapterSource, /error:\s*text\.slice\(0,\s*400\)/, 'provider response bodies must not be persisted as runtime error text');

  const chatSource = readChatRouterSource();
  const fallbackStart = chatSource.indexOf('if (!finalText.trim())');
  const fallbackEnd = chatSource.indexOf('if (greetingLikeTurn', fallbackStart);
  assert.ok(fallbackStart >= 0 && fallbackEnd > fallbackStart, 'missing-final fallback block must exist');
  const fallbackBlock = chatSource.slice(fallbackStart, fallbackEnd);
  assert.match(fallbackBlock, /No final response was generated\. The task may still be unfinished/, 'missing finals must be reported explicitly');
  assert.doesNotMatch(fallbackBlock, /allToolResults|\.result\b|`Done\./, 'missing finals must never synthesize prose from tool results');

  const providerCatchStart = chatSource.indexOf("if (err?.code === 'CODEX_INCOMPLETE_STREAM'");
  const providerCatchEnd = chatSource.indexOf('let toolCalls', providerCatchStart);
  assert.ok(providerCatchStart >= 0 && providerCatchEnd > providerCatchStart, 'provider error handling block must exist');
  const providerCatchBlock = chatSource.slice(providerCatchStart, providerCatchEnd);
  assert.match(
    providerCatchBlock,
    /toolResults: preservedToolResults/,
    'provider failures must preserve tool results for Brain outcome verification and recovery',
  );

  const thoughtTerminalStart = chatSource.indexOf(
    "if (isBrainThoughtRuntime && toolName === 'brain_thought_submit' && !toolResult.error)",
  );
  const thoughtTerminalEnd = chatSource.indexOf("if (isSupervisionLoop && toolName === 'prometheus_thread_ops'", thoughtTerminalStart);
  assert.ok(thoughtTerminalStart >= 0 && thoughtTerminalEnd > thoughtTerminalStart, 'Brain Thought terminal submission guard must exist');
  const thoughtTerminalBlock = chatSource.slice(thoughtTerminalStart, thoughtTerminalEnd);
  assert.match(thoughtTerminalBlock, /type: 'execute'/, 'accepted Thought submissions must return an execution result');
  assert.match(thoughtTerminalBlock, /text: ''/, 'accepted Thought submissions must not request a prose final');
  assert.match(thoughtTerminalBlock, /toolResults: allToolResults/, 'accepted Thought submissions must return the completed tool history');

  {
    // Image parts must survive Codex serialization whatever shape produced them.
    // Regression: global provider anthropic + chat routed to Codex dropped screenshots.
    const { buildVisionImagePart } = await import('../gateway/vision-chat');
    const adapter = new OpenAICodexAdapter(process.cwd());
    const b64 = Buffer.from('fake-png-bytes').toString('base64');
    const canonical = buildVisionImagePart(b64, 'image/png');
    assert.equal(canonical.type, 'image_url', 'buildVisionImagePart must return the canonical image_url part');
    assert.equal(canonical.image_url.url, `data:image/png;base64,${b64}`);
    const legacy = { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b64 } };
    const input = (adapter as any).buildInput([
      { role: 'user', content: [{ type: 'text', text: 'what is this?' }, canonical, legacy, { type: 'mystery' }] },
    ]);
    const content = input.find((item: any) => item.role === 'user')?.content || [];
    const images = content.filter((part: any) => part.type === 'input_image');
    assert.equal(images.length, 2, 'canonical and legacy image parts must both serialize to input_image');
    assert.equal(images[0].image_url, `data:image/png;base64,${b64}`);
    assert.equal(images[1].image_url, `data:image/jpeg;base64,${b64}`);
    const omitted = content.find((part: any) => part.type === 'input_text' && /attachment omitted/.test(part.text));
    assert.ok(omitted, 'unknown parts must leave a visible omission notice, never silent empty text');
    assert.ok(!content.some((part: any) => part.type === 'input_text' && part.text === ''), 'no silent empty input_text parts');
  }

  console.log('openai-codex stream and commentary replay regressions passed');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
