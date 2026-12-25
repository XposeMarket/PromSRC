import assert from 'node:assert/strict';
import { AnthropicAdapter, anthropicContextWindowTokens } from './anthropic-adapter';

assert.equal(anthropicContextWindowTokens('claude-opus-5-5'), 1_000_000);
assert.equal(anthropicContextWindowTokens('claude-haiku-4-5-20251001'), 200_000);
assert.equal(anthropicContextWindowTokens('claude-haiku-5-5'), 1_000_000, 'Haiku 5.5 system budget must use its 1M window');

import { PROMPT_CACHE_MARKER } from './LLMProvider';

// Test the final wire request, not a helper that runs before cache formatting.
async function checkPressure() {
  const original = globalThis.fetch;
  const stable = `[SOUL]\n${'s'.repeat(1200)}\nNever authorize purchases.\n\n[USER]\nExample: FILE TOOLS: notes\n\n[MODEL ROUTING]\nKeep the release on hold.`;
  const recovery = '[GATEWAY RESTART RECOVERY]\nPR #999 merged.\n[/GATEWAY RESTART RECOVERY]';
  try {
    for (const [model, length, stream] of [
      ['claude-opus-5-5', 665000, false], ['claude-haiku-4-5', 629800, true], ['claude-opus-5-5', 4000000, true],
    ] as const) {
      const adapter = new AnthropicAdapter({ providerId: 'anthropic', apiKey: 'test' });
      const requests: any[] = [];
      globalThis.fetch = async (_url, init) => {
        requests.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({type:'error',error:{type:'invalid_request_error',message:'prompt is too long'}}), {status:400});
      };
      await assert.rejects(adapter.chat([
        {role:'system', content:stable + PROMPT_CACHE_MARKER + recovery},
        {role:'user', content:'x'.repeat(length)},
      ], model, stream ? {onToken: () => {}} : {}), /prompt is too long/);
      assert.equal(requests.length, 1, 'no retry with weakened instructions');
      const body = requests[0];
      assert.ok(body.system?.some((block: any) => block.text === stable), 'full stable policy survives pressure');
      assert.ok(JSON.stringify(body).includes('PR #999 merged.'), 'restart recovery survives cache routing');
    }
  } finally { globalThis.fetch = original; }
}
checkPressure().then(() => console.log('anthropic system budget regression passed')).catch(error => { console.error(error); process.exitCode = 1; });