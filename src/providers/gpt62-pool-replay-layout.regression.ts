import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { OpenAICompatAdapter } from './openai-compat-adapter';

// GPT-6.2 two-round tool loop on a 2-account pool where account 1 always fails.
// Every request must carry exactly ONE leading developer item (#1179 layout),
// no top-level instructions, and round 2's account-2 request must replay the
// encrypted reasoning verbatim right after the conversation prefix. Fails if
// the input is built once outside the failover loop (account 2 would get the
// lossy account-1 shape) or if the developer item is inserted twice.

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
const SYSTEM = 'You are Prom. Stable system prompt.';
const MODEL = 'gpt-6.2-sol';
const hash = (token: string) => createHash('sha256').update(`Bearer ${token}`).digest('hex').slice(0, 16);
const reasoning = { id: 'rs_9', type: 'reasoning', summary: [{ type: 'summary_text', text: 'Plan' }], encrypted_content: 'ENC_POOL_9' };
const call = { id: 'fc_9', type: 'function_call', call_id: 'call_9', name: 'lookup', arguments: '{}' };

function assertLayout(body: any, label: string): void {
  assert.ok(Array.isArray(body.input), `${label}: input must be an array`);
  assert.deepEqual(body.input[0], { role: 'developer', content: SYSTEM }, `${label}: input[0] must be the stable developer item`);
  assert.equal(body.input.filter((i: any) => i?.role === 'developer').length, 1, `${label}: exactly one developer item`);
  assert.equal(body.instructions, undefined, `${label}: GPT-6.2 must not send top-level instructions`);
  assert.deepEqual(body.include, ['reasoning.encrypted_content'], `${label}: must request encrypted reasoning`);
}

async function main(): Promise<void> {
  const original = globalThis.fetch;
  const sent: Array<{ auth: string; body: any }> = [];
  const pool = () => new OpenAICompatAdapter({
    providerId: 'openai', endpoint: 'https://api.test', apiKey: undefined,
    getAuthCandidates: async () => [{ token: 'acct-key-1', label: 'acct1' }, { token: 'acct-key-2', label: 'acct2' }],
  } as any);
  const mock = (answer: () => Response, failStatus: number) => {
    globalThis.fetch = (async (_u: any, init: any) => {
      const auth = String(init?.headers?.Authorization || '');
      sent.push({ auth, body: JSON.parse(String(init?.body)) });
      return auth === 'Bearer acct-key-2' ? answer() : new Response('{"error":"nope"}', { status: failStatus });
    }) as typeof fetch;
  };
  try {
    // Round 1: account 1 -> 401, account 2 answers with reasoning + tool call.
    mock(() => sse([
      { type: 'response.output_item.done', output_index: 0, item: reasoning },
      { type: 'response.output_item.added', output_index: 1, item: { ...call, arguments: '' } },
      { type: 'response.output_item.done', output_index: 1, item: call },
      { type: 'response.completed', response: { output: [reasoning, call] } },
    ]), 401);
    const user = { role: 'user' as const, content: 'go' };
    const r1 = await pool().chat([{ role: 'system', content: SYSTEM }, user], MODEL, { tools });
    assert.deepEqual(sent.map(s => s.auth), ['Bearer acct-key-1', 'Bearer acct-key-2'], 'round 1 must fail over to account 2');
    sent.forEach((s, i) => assertLayout(s.body, `round 1 attempt ${i + 1}`));
    sent.forEach((s, i) => assert.deepEqual(s.body.input[1], { role: 'user', content: 'go' }, `round 1 attempt ${i + 1}: user follows the developer item`));
    assert.notEqual(sent[0].body.input, sent[1].body.input);
    assert.equal(r1.message.providerReplay?.account, hash('acct-key-2'), 'round 1 replay must be stamped with account 2');
    assert.deepEqual(r1.message.providerReplay?.blocks, [reasoning, call], 'replay keeps items verbatim and in order');

    // Round 2: account 1 -> 429, account 2 answers. Only account 2 may get the replay.
    sent.length = 0;
    mock(() => sse([{ type: 'response.completed', response: { output: [{ type: 'message', content: [{ type: 'output_text', text: 'done' }] }] } }]), 429);
    const r2 = await pool().chat([
      { role: 'system', content: SYSTEM }, user, r1.message,
      { role: 'tool', tool_call_id: 'call_9', name: 'lookup', content: 'result' },
    ], MODEL, { tools });
    assert.equal(r2.message.content, 'done');
    assert.deepEqual(sent.map(s => s.auth), ['Bearer acct-key-1', 'Bearer acct-key-2'], 'round 2 must fail over to account 2');
    sent.forEach((s, i) => assertLayout(s.body, `round 2 attempt ${i + 1}`));
    assert.ok(!sent[0].body.input.some((i: any) => i.type === 'reasoning'), 'account 1 must not receive account 2 reasoning');
    const acct2 = sent[1].body.input;
    assert.deepEqual(acct2.slice(0, 5), [
      { role: 'developer', content: SYSTEM },
      { role: 'user', content: 'go' },
      reasoning,
      call,
      { type: 'function_call_output', call_id: 'call_9', output: 'result' },
    ], 'account 2: developer item, then the conversation with the reasoning replayed verbatim in order');
    assert.equal(acct2.length, 5);
  } finally {
    globalThis.fetch = original;
  }
  console.log('GPT-6.2 pool failover replay + leading developer layout regression passed');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
