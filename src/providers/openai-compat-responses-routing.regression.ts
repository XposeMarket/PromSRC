import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { OpenAICompatAdapter } from './openai-compat-adapter';
import { isOpenAIResponsesFamily, requiresOpenAIResponses } from './reasoning-capabilities';

function sse(events: any[]): Response {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const e of events) controller.enqueue(encoder.encode(`data: ${JSON.stringify(e)}\n\n`));
      controller.close();
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const tools = [{ type: 'function', function: { name: 'lookup', description: 'Look up', parameters: { type: 'object', properties: {} } } }];
const chatCompletion = () => Response.json({ choices: [{ message: { content: 'ok' } }] });

async function routeOf(providerId: string, model: string): Promise<string> {
  const adapter = new OpenAICompatAdapter({ providerId: providerId as any, endpoint: 'https://api.test', apiKey: 'k' });
  let url = '';
  const original = globalThis.fetch;
  globalThis.fetch = async (u) => {
    url = String(u);
    return url.endsWith('/v1/responses')
      ? sse([{ type: 'response.completed', response: { output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }] } }])
      : chatCompletion();
  };
  try {
    await adapter.chat([{ role: 'user', content: 'hi' }], model, { tools });
  } finally {
    globalThis.fetch = original;
  }
  return url.replace('https://api.test', '');
}

async function main(): Promise<void> {
  // 1. Routing: every GPT-6+ family on the API-key provider uses Responses.
  for (const model of ['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-7-nova']) {
    assert.equal(await routeOf('openai', model), '/v1/responses', `${model} must route to Responses`);
  }
  assert.equal(await routeOf('openai', 'gpt-4o'), '/v1/chat/completions', 'gpt-4o stays on Chat Completions');
  assert.equal(await routeOf('xai', 'grok-4.7'), '/v1/chat/completions', 'xai stays on Chat Completions');
  assert.equal(await routeOf('xai', 'gpt-6.2-sol'), '/v1/chat/completions', 'Responses route is openai-only');
  assert.ok(isOpenAIResponsesFamily('gpt-6.2-astra') && isOpenAIResponsesFamily('o4-mini') && isOpenAIResponsesFamily('gpt-5.5'));
  assert.ok(!isOpenAIResponsesFamily('gpt-4o') && !requiresOpenAIResponses('gpt-5.5') && requiresOpenAIResponses('gpt-6.1-terra'));

  // 2. Encrypted reasoning replay across a two-round tool loop.
  const adapter = new OpenAICompatAdapter({ providerId: 'openai', endpoint: 'https://api.test', apiKey: 'k' });
  const original = globalThis.fetch;
  const bodies: any[] = [];
  const reasoning = { id: 'rs_1', type: 'reasoning', summary: [{ type: 'summary_text', text: 'Plan' }], encrypted_content: 'ENC_BLOB_1' };
  const call = { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{}' };
  try {
    globalThis.fetch = async (_u, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return sse([
        { type: 'response.output_item.done', output_index: 0, item: reasoning },
        { type: 'response.output_item.added', output_index: 1, item: { ...call, arguments: '' } },
        { type: 'response.output_item.done', output_index: 1, item: call },
        { type: 'response.completed', response: { output: [reasoning, call] } },
      ]);
    };
    const round1 = await adapter.chat([{ role: 'user', content: 'go' }], 'gpt-6.2-sol', { tools });
    assert.deepEqual(bodies[0].include, ['reasoning.encrypted_content'], 'request must ask for encrypted reasoning');
    assert.equal(bodies[0].store, false);
    assert.equal(round1.message.tool_calls?.[0].id, 'call_1');
    assert.equal(round1.message.providerReplay?.blocks[0].encrypted_content, 'ENC_BLOB_1');

    globalThis.fetch = async (_u, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return sse([{ type: 'response.completed', response: { output: [{ type: 'message', content: [{ type: 'output_text', text: 'done' }] }] } }]);
    };
    const history = [
      { role: 'user' as const, content: 'go' },
      round1.message,
      { role: 'tool' as const, tool_call_id: 'call_1', content: 'result' },
    ];
    const round2 = await adapter.chat(history, 'gpt-6.2-sol', { tools });
    assert.equal(round2.message.content, 'done');
    const input = bodies[1].input;
    const ri = input.findIndex((i: any) => i.type === 'reasoning');
    const fi = input.findIndex((i: any) => i.type === 'function_call' && i.call_id === 'call_1');
    assert.ok(ri !== -1 && input[ri].encrypted_content === 'ENC_BLOB_1', 'round 2 must replay encrypted reasoning');
    assert.ok(ri < fi, 'reasoning item must precede its function_call');
    assert.ok(input.some((i: any) => i.type === 'function_call_output' && i.call_id === 'call_1'));

    // Model change mid-chat drops the reasoning but keeps the call.
    await adapter.chat(history, 'gpt-6.2-astra', { tools });
    assert.ok(!bodies[2].input.some((i: any) => i.type === 'reasoning'), 'other model must not replay reasoning');
    assert.ok(bodies[2].input.some((i: any) => i.type === 'function_call' && i.call_id === 'call_1'));

    // A different credential must not replay another account's encrypted blob.
    const other = new OpenAICompatAdapter({ providerId: 'openai', endpoint: 'https://api.test', apiKey: 'k2' });
    await other.chat(history, 'gpt-6.2-sol', { tools });
    assert.ok(!bodies[3].input.some((i: any) => i.type === 'reasoning'), 'other credential must not replay reasoning');
  } finally {
    globalThis.fetch = original;
  }

  // 3. Interleaved output is replayed verbatim, in output order (F1), only for a
  //    completed response (F4), and only while tool_calls still match (F3).
  const rs1 = { id: 'rs_1', type: 'reasoning', summary: [], encrypted_content: 'ENC_1' };
  const msg = { id: 'msg_1', type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: 'Checking.' }] };
  const rs2 = { id: 'rs_2', type: 'reasoning', summary: [], encrypted_content: 'ENC_2' };
  const fcA = { id: 'fc_a', type: 'function_call', call_id: 'call_a', name: 'lookup', arguments: '{"q":"a"}' };
  const fcB = { id: 'fc_b', type: 'function_call', call_id: 'call_b', name: 'lookup', arguments: '{"q":"b"}' };
  const outputItems = [rs1, msg, rs2, fcA, fcB];
  const itemEvents = outputItems.flatMap((item, i) => [
    { type: 'response.output_item.added', output_index: i, item },
    { type: 'response.output_item.done', output_index: i, item },
  ]);
  const interleaved = (completed = true) => sse([...itemEvents, ...(completed ? [{ type: 'response.completed', response: { output: outputItems } }] : [])]);
  const finalAnswer = () => sse([{ type: 'response.completed', response: { output: [{ type: 'message', content: [{ type: 'output_text', text: 'done' }] }] } }]);
  const shape = (input: any[]) => input.map((i: any) => `${i.type || i.role}:${i.id || i.call_id || ''}`);
  const sent: Array<{ auth: string; body: any }> = [];
  const mockFetch = (handler: (auth: string, body: any) => Response) => {
    globalThis.fetch = async (_u, init) => {
      const auth = String((init?.headers as any)?.Authorization || '');
      const body = JSON.parse(String(init?.body));
      sent.push({ auth, body });
      return handler(auth, body);
    };
  };
  const toolResults = [
    { role: 'tool' as const, tool_call_id: 'call_a', content: 'A' },
    { role: 'tool' as const, tool_call_id: 'call_b', content: 'B' },
  ];
  try {
    const single = new OpenAICompatAdapter({ providerId: 'openai', endpoint: 'https://api.test', apiKey: 'k' });
    mockFetch(() => interleaved());
    const r1 = await single.chat([{ role: 'user', content: 'go' }], 'gpt-6.2-sol', { tools });
    assert.deepEqual(r1.message.tool_calls?.map(t => t.id), ['call_a', 'call_b']);
    mockFetch(() => finalAnswer());
    await single.chat([{ role: 'user', content: 'go' }, r1.message, ...toolResults], 'gpt-6.2-sol', { tools });
    assert.deepEqual(shape(sent.at(-1)!.body.input), [
      'user:', 'reasoning:rs_1', 'message:msg_1', 'reasoning:rs_2', 'function_call:fc_a', 'function_call:fc_b',
      'function_call_output:call_a', 'function_call_output:call_b',
    ], 'interleaved items must replay verbatim in output order');
    assert.equal(sent.at(-1)!.body.input[2].content?.[0]?.text, 'Checking.');

    // F3: tool_calls no longer match the replay -> lossy shape, no reasoning.
    const mutated = { ...r1.message, tool_calls: r1.message.tool_calls!.slice(0, 1) };
    await single.chat([{ role: 'user', content: 'go' }, mutated, toolResults[0]], 'gpt-6.2-sol', { tools });
    const lossy = sent.at(-1)!.body.input;
    assert.ok(!lossy.some((i: any) => i.type === 'reasoning'), 'mismatched tool_calls must not replay');
    assert.deepEqual(lossy.filter((i: any) => i.type === 'function_call').map((i: any) => i.call_id), ['call_a']);

    // F4: a stream that never reached response.completed yields no replay.
    mockFetch(() => interleaved(false));
    const partial = await single.chat([{ role: 'user', content: 'go' }], 'gpt-6.2-sol', { tools });
    assert.equal(partial.message.tool_calls?.length, 2);
    assert.equal(partial.message.providerReplay, undefined, 'incomplete stream must not produce a replay');

    const ask = () => single.chat([{ role: 'user', content: 'go' }], 'gpt-6.3-astra', { tools });
    mockFetch(() => sse([{ type: 'response.output_item.added', output_index: 0, item: fcA }]));
    await assert.rejects(ask(), /unfinished tool calls/);
    const added = { type: 'response.output_item.added', output_index: 0, item: { ...fcA, status: 'in_progress' } };
    for (const end of [{ type: 'response.completed', response: { output: [] } },
      { type: 'response.output_item.done', output_index: 0, item: { ...fcA, status: 'incomplete' } }]) {
      mockFetch(() => sse([added, end]));
      await assert.rejects(ask(), /unfinished tool calls/);
    }
    mockFetch(() => sse([added, added, { type: 'response.output_item.done', output_index: 0, item: { ...fcA, arguments: '{}' } }]));
    assert.deepEqual((await ask()).message.tool_calls?.map(t => t.function.arguments), ['{}']);
    for (const type of ['error', 'response.failed', 'response.incomplete']) {
      mockFetch(() => sse([{ type: 'response.output_item.added', output_index: 0, item: fcA },
        { type, response: { error: { code: 'server_error', message: 'private' } } }]));
      await assert.rejects(ask(), (e: Error) => e.message.includes(`${type}: server_error`) && !e.message.includes('private'));
    }
    mockFetch(() => sse([{ type: 'response.output_item.done', output_index: 0, item: { ...msg, phase: 'final_answer' } },
      { type: 'response.completed', response: { output: [] } }]));
    assert.equal((await ask()).message.content, 'Checking.');
    for (const events of [[], [{ type: 'response.completed', response: { output: [] } }]]) {
      mockFetch(() => sse(events));
      const empty = await ask();
      assert.equal(empty.message.content, '');
      assert.equal(empty.message.tool_calls, undefined);
    }

    // F2: account pool (factory: no apiKey, only getAuthCandidates) fails over
    //     on 401 and stamps the replay with the account that answered.
    const hash = (token: string) => createHash('sha256').update(`Bearer ${token}`).digest('hex').slice(0, 16);
    const pool = (tokens: string[]) => new OpenAICompatAdapter({
      providerId: 'openai', endpoint: 'https://api.test', apiKey: undefined,
      getAuthCandidates: async () => tokens.map((token, i) => ({ token, label: `acct${i + 1}` })),
    });
    sent.length = 0;
    mockFetch((auth) => auth === 'Bearer pool-key-2' ? interleaved() : new Response('{"error":"invalid key"}', { status: 401 }));
    const p1 = await pool(['pool-key-1', 'pool-key-2']).chat([{ role: 'user', content: 'go' }], 'gpt-6.2-sol', { tools });
    assert.deepEqual(sent.map(s => s.auth), ['Bearer pool-key-1', 'Bearer pool-key-2'], 'must fail over to key 2');
    assert.equal(p1.message.providerReplay?.account, hash('pool-key-2'), 'replay must be stamped with the answering account');

    // Round 2 on the same pool: key 1 (other account) gets the lossy shape,
    // key 2 (the producing account) gets the verbatim replay.
    sent.length = 0;
    mockFetch((auth) => auth === 'Bearer pool-key-2' ? finalAnswer() : new Response('rate limited', { status: 429 }));
    await pool(['pool-key-1', 'pool-key-2']).chat([{ role: 'user', content: 'go' }, p1.message, ...toolResults], 'gpt-6.2-sol', { tools });
    assert.ok(!sent[0].body.input.some((i: any) => i.type === 'reasoning'), 'key 1 must not get key 2 reasoning');
    assert.ok(sent[1].body.input.some((i: any) => i.encrypted_content === 'ENC_2'), 'key 2 must get its own reasoning');

    // When the pool's first candidate answers, key 2's replay is dropped.
    sent.length = 0;
    mockFetch(() => finalAnswer());
    await pool(['pool-key-1', 'pool-key-2']).chat([{ role: 'user', content: 'go' }, p1.message, ...toolResults], 'gpt-6.2-sol', { tools });
    assert.equal(sent.length, 1);
    assert.ok(!sent[0].body.input.some((i: any) => i.type === 'reasoning'), 'account mismatch must drop replay');
  } finally {
    globalThis.fetch = original;
  }

  console.log('OpenAI compat Responses routing + encrypted reasoning replay regressions passed');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
