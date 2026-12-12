import assert from 'node:assert/strict';
import { OpenAICodexAdapter, CODEX_LEADING_DEVELOPER_INSTRUCTIONS } from './openai-codex-adapter';
import { OpenAICompatAdapter } from './openai-compat-adapter';
import { PROMPT_CACHE_MARKER } from './LLMProvider';
import { appendsInstructionsAfterInput } from './reasoning-capabilities';

const done = (text = 'OK') => new Response('data: ' + JSON.stringify({ type: 'response.completed', response: { output: [{ type: 'message', content: [{ type: 'output_text', text }] }], usage: { input_tokens: 10, output_tokens: 1 } } }) + '\n\n', { status: 200 });

async function main() {
  for (const m of ['gpt-6.2-sol', 'gpt-6.2-astra', 'openai/gpt-6.2-sol', 'gpt-6.3-luna', 'gpt-7-sol', 'gpt-7.1']) assert.equal(appendsInstructionsAfterInput(m), true, m);
  for (const m of ['gpt-6.1-sol', 'gpt-6-astra', 'gpt-6.1-terra', 'gpt-5.4-mini', 'gpt-4o', 'o3', 'gpt-6.1', 'gpt-6']) assert.equal(appendsInstructionsAfterInput(m), false, m);

  const original = globalThis.fetch;
  const requests: any[] = [];
  globalThis.fetch = (async (_u: any, init: any) => { requests.push(JSON.parse(init.body)); return done(); }) as typeof fetch;
  try {
    // Codex adapter
    const codex = new OpenAICodexAdapter(process.cwd());
    (codex as any).getHeaders = async () => ({ 'Content-Type': 'application/json' });
    const msgs = (tail: string, turns: any[] = []): any[] => [{ role: 'system', content: 'Stable policy' + PROMPT_CACHE_MARKER + tail }, ...turns, { role: 'user', content: 'Q' }];
    await codex.chat(msgs('Now Monday'), 'gpt-6.2-sol', { sessionId: 's' });
    await codex.chat(msgs('Now Tuesday', [{ role: 'user', content: 'Earlier' }, { role: 'assistant', content: 'Ans' }]), 'gpt-6.2-sol', { sessionId: 's' });
    const [a, b] = requests;
    assert.deepEqual(a.input[0], { role: 'developer', content: 'Stable policy' }, '6.2 codex: stable prompt leads input');
    assert.deepEqual(a.input[0], b.input[0], 'input[0] byte-stable across turns');
    assert.equal(a.instructions, CODEX_LEADING_DEVELOPER_INSTRUCTIONS);
    assert.equal(a.instructions, b.instructions);
    assert.ok(!a.instructions.includes('Stable policy'), 'stable prompt must not stay in instructions');
    assert.deepEqual(a.input.slice(-2), [{ role: 'developer', content: 'Now Monday' }, { role: 'user', content: 'Q' }], 'volatile tail unchanged');
    assert.equal(a.prompt_cache_key, b.prompt_cache_key);
    await codex.chat([{ role: 'system', content: 'Unmarked policy' }, { role: 'user', content: 'Hi' }], 'gpt-6.2-astra');
    assert.deepEqual(requests[2].input[0], { role: 'developer', content: 'Unmarked policy' });
    await codex.chat([{ role: 'user', content: 'Hi' }], 'gpt-6.2-sol');
    assert.equal(requests[3].input[0].role, 'user', 'no system prompt: no empty developer item');
    assert.ok(requests[3].instructions.length > 0, 'instructions never empty');
    await codex.chat(msgs('Now Monday'), 'gpt-6.1-sol', { sessionId: 's' });
    assert.equal(requests[4].instructions, 'Stable policy', '6.1 layout unchanged');
    assert.equal(requests[4].input[0].role, 'developer');
    assert.equal(requests[4].input[0].content, 'Now Monday', '6.1: only the volatile developer item');
    assert.equal(requests[4].input.length, 2);

    // Compat adapter (Responses path)
    requests.length = 0;
    const compat = new OpenAICompatAdapter({ providerId: 'openai', endpoint: 'https://api.openai.com', apiKey: 'test' });
    const sys: any[] = [{ role: 'system', content: 'Compat stable' }, { role: 'user', content: 'Hi' }];
    const warn = console.warn; const warned: string[] = []; console.warn = (s: any) => warned.push(String(s));
    try {
      await (compat as any).streamOpenAIResponses(sys, 'gpt-6.2-sol', { service_tier: 'flex', max_tokens: 64 }, {});
      await (compat as any).streamOpenAIResponses(sys, 'gpt-6.2-sol', { service_tier: 'flex', max_tokens: 64 }, {});
    } finally { console.warn = warn; }
    assert.deepEqual(requests[0].input[0], { role: 'developer', content: 'Compat stable' });
    assert.ok(!('instructions' in requests[0]), '6.2 compat: instructions omitted');
    assert.ok(!('service_tier' in requests[0]), 'flex dropped on 6.2');
    assert.deepEqual(requests[0].input[0], requests[1].input[0]);
    assert.equal(warned.filter(w => w.includes('flex')).length, 1, 'flex warning logged once');
    await (compat as any).streamOpenAIResponses(sys, 'gpt-6.2-sol', { service_tier: 'priority', max_tokens: 64 }, {});
    assert.equal(requests[2].service_tier, 'priority', 'non-flex tiers pass through');
    await (compat as any).streamOpenAIResponses(sys, 'gpt-6.1-sol', { service_tier: 'flex', max_tokens: 64 }, {});
    assert.equal(requests[3].instructions, 'Compat stable', '6.1 compat unchanged');
    assert.equal(requests[3].input[0].role, 'user');
    assert.equal(requests[3].service_tier, 'flex', '6.1 keeps flex');

    // Compat 6.2: stable part leads, per-turn tail sits right before the last user item.
    requests.length = 0;
    const history: any[] = [
      { role: 'user', content: 'Earlier' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'file text' },
      { role: 'assistant', content: 'Ans' },
    ];
    const marked = (tail: string, turns: any[]): any[] => [{ role: 'system', content: 'Compat stable' + PROMPT_CACHE_MARKER + tail }, ...turns, { role: 'user', content: 'Q' }];
    await (compat as any).streamOpenAIResponses(marked('Notes Monday', []), 'gpt-6.2-sol', { max_tokens: 64 }, {});
    await (compat as any).streamOpenAIResponses(marked('Notes Tuesday', history), 'gpt-6.2-sol', { max_tokens: 64 }, {});
    const [c1, c2] = requests;
    assert.deepEqual(c1.input[0], { role: 'developer', content: 'Compat stable' }, '6.2 compat: stable part leads');
    assert.equal(JSON.stringify(c1.input[0]), JSON.stringify(c2.input[0]), '6.2 compat: input[0] byte-stable across turns');
    assert.ok(!('instructions' in c1) && !('instructions' in c2), '6.2 compat: no top-level instructions');
    assert.deepEqual(c1.input.slice(1), [{ role: 'developer', content: 'Notes Monday' }, { role: 'user', content: 'Q' }]);
    assert.deepEqual(c2.input.slice(-2), [{ role: 'developer', content: 'Notes Tuesday' }, { role: 'user', content: 'Q' }], 'per-turn tail right before last user');
    assert.deepEqual(c2.input.slice(1, -2).map((i: any) => i.role || i.type), ['user', 'function_call', 'function_call_output', 'assistant'], 'history between stable and tail');
    assert.ok(!JSON.stringify(c2).includes(PROMPT_CACHE_MARKER), 'marker never sent');
    const noUser = (compat as any).buildResponsesInput([{ role: 'system', content: 'S' + PROMPT_CACHE_MARKER + 'T' }, { role: 'assistant', content: 'A' }], 'gpt-6.2-sol');
    assert.deepEqual(noUser.input, [{ role: 'developer', content: 'S' }, { role: 'assistant', content: 'A' }, { role: 'developer', content: 'T' }], 'no user: tail appended');
    const old = (compat as any).buildResponsesInput(marked('Notes Monday', history), 'gpt-6.1-sol');
    assert.equal(old.instructions, 'Compat stable\n\nNotes Monday', '6.1 compat: joined instructions unchanged');
    assert.equal(old.input[0].role, 'user');

    // A runtime observation or live steer is a user item, not a new turn.
    for (const adapter of [codex, compat]) {
      requests.length = 0;
      const start = marked('Turn context', history);
      const loop = [...start, { role: 'assistant', content: '', tool_calls: [{ ...history[1].tool_calls[0], id: 'c2' }] }, { ...history[2], tool_call_id: 'c2' }];
      const extra = [...loop, { role: 'user', content: '[SYSTEM: tool observation]' }, { role: 'user', content: 'Change direction' }];
      const opts = { sessionId: 'same-session', turnUserOrdinal: 1 };
      for (const batch of [start, loop, extra]) await adapter.chat(batch, 'gpt-6.3-astra', opts);
      const [first, second, third] = requests.map(r => r.input);
      assert.deepEqual(second.slice(0, first.length), first);
      assert.deepEqual(third.slice(0, second.length), second, `${adapter.id}: moving the developer tail rewrites the cached prefix`);
      assert.deepEqual(third.slice(-2), extra.slice(-2));
      assert.equal(third.filter((i: any) => i.content === 'Turn context').length, 1);
      assert.ok(!JSON.stringify(requests).includes('turnUserOrdinal'));
      await adapter.chat([...extra, { role: 'user', content: 'Next turn' }], 'gpt-6.3-astra', { ...opts, turnUserOrdinal: 4 });
      assert.equal(requests[3].input.at(-2).content, 'Turn context');
      await adapter.chat(marked('After summary', []), 'gpt-6.3-astra', { ...opts, turnUserOrdinal: 0 });
      assert.equal(requests[4].input[1].content, 'After summary');
    }

    // Codex 6.2 edge cases: no user item, empty stable part.
    requests.length = 0;
    await codex.chat([{ role: 'system', content: 'Stable policy' + PROMPT_CACHE_MARKER + 'Now Monday' }, { role: 'assistant', content: 'A' }], 'gpt-6.2-sol');
    assert.deepEqual(requests[0].input[0], { role: 'developer', content: 'Stable policy' }, 'codex no user: stable leads');
    assert.deepEqual(requests[0].input.at(-1), { role: 'developer', content: 'Now Monday' }, 'codex no user: tail trails');
    await codex.chat([{ role: 'system', content: PROMPT_CACHE_MARKER + 'Tail only' }, { role: 'user', content: 'Q' }], 'gpt-6.2-sol');
    assert.equal(requests[1].input[0].role, 'user', 'codex empty stable: nothing moved to the front');
    assert.equal(requests[1].instructions, 'Tail only');
    console.log('PASS gpt-6.2 instructions layout: leading developer item (codex+compat), stable input[0], 6.1 unchanged, flex guard');
  } finally { globalThis.fetch = original; }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
