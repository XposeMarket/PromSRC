import assert from 'node:assert/strict';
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

  console.log('OpenAI compat Responses routing + encrypted reasoning replay regressions passed');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
