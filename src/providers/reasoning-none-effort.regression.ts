// Regression: an explicit reasoning effort "none" must reach the provider as a
// real effort value. It must never be dropped, which left the provider on its
// own default (usually medium).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { saveTokens } from '../auth/openai-oauth';
import { OpenAICodexAdapter } from './openai-codex-adapter';
import { OpenAICompatAdapter } from './openai-compat-adapter';
import { acceptsExplicitNoneEffort, lowestReasoningEffort, resolveThinkForProvider } from './reasoning-capabilities';

function sseResponse(): Response {
  const completed = JSON.stringify({
    type: 'response.completed',
    response: {
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  });
  return new Response(`data: ${completed}\n\ndata: [DONE]\n\n`, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

const MESSAGES = [{ role: 'user' as const, content: 'hello' }];

async function main(): Promise<void> {
  // Which providers are allowed to turn think 'none' into an effort.
  assert.equal(acceptsExplicitNoneEffort('openai'), true);
  assert.equal(acceptsExplicitNoneEffort('openai_codex'), true);
  assert.equal(acceptsExplicitNoneEffort('xai'), true);
  assert.equal(acceptsExplicitNoneEffort('anthropic'), false, 'Anthropic none stays thinking-off (think=false)');
  assert.equal(acceptsExplicitNoneEffort('perplexity'), false, 'Perplexity none stays thinking-off (think=false)');

  // A requested 'none' is resolved per attempt against that attempt's provider.
  assert.equal(resolveThinkForProvider('none', 'openai'), 'none');
  assert.equal(resolveThinkForProvider('none', 'anthropic'), false, 'fallback to Anthropic must not forward none');
  assert.equal(resolveThinkForProvider('none', 'ollama'), false);
  assert.equal(resolveThinkForProvider('high', 'anthropic'), 'high', 'non-none modes pass through unchanged');

  // Lowest listed effort per model.
  assert.equal(lowestReasoningEffort('openai', 'gpt-6.1-terra'), 'none');
  assert.equal(lowestReasoningEffort('openai', 'gpt-5-pro'), 'high');
  assert.equal(lowestReasoningEffort('openai_codex', 'gpt-5-pro'), 'high');
  assert.equal(lowestReasoningEffort('openai', 'gpt-5-mini'), 'low');
  assert.equal(lowestReasoningEffort('openai', 'gpt-5.4-pro'), 'medium');
  assert.equal(lowestReasoningEffort('openai_codex', 'gpt-5.4-pro-2026-03-05'), 'medium');
  assert.equal(lowestReasoningEffort('openai', 'gpt-5.4-pro-2026-01-15'), 'medium');
  assert.equal(lowestReasoningEffort('openai_codex', 'gpt-5.4-pro'), 'medium');
  // Only bare/dated gpt-5.4-pro slugs get the pro rule; other suffixes fall back to generic gpt-5.4.
  assert.equal(lowestReasoningEffort('openai', 'gpt-5.4-pro-preview'), 'low');
  assert.equal(lowestReasoningEffort('openai_codex', 'gpt-5.4-pro-preview'), 'low');
  assert.equal(lowestReasoningEffort('openai', 'gpt-5.4'), 'low');
  assert.equal(lowestReasoningEffort('openai_codex', 'gpt-5.4'), 'low');
  assert.equal(lowestReasoningEffort('openai', 'o2'), undefined);

  const originalFetch = globalThis.fetch;
  const authDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-none-effort-'));
  try {
    let lastUrl = '';
    let lastBody: any;
    const capture = (url: string | URL | Request, init?: RequestInit) => {
      lastUrl = String(url);
      lastBody = JSON.parse(String(init?.body));
    };

    // OpenAI Codex (ChatGPT OAuth). Terra lists 'none'; Luna does not, so none -> low.
    saveTokens(authDir, { access_token: 'test-access-token', refresh_token: 'test-refresh-token', expires_at: Date.now() + 3_600_000 });
    const codex = new OpenAICodexAdapter({ configDir: authDir });
    globalThis.fetch = async (url, init) => {
      capture(url, init);
      return sseResponse();
    };
    await codex.chat(MESSAGES, 'gpt-6.1-terra', { think: 'none' });
    assert.equal(lastBody.reasoning?.effort, 'none', 'codex gpt-6.1-terra: explicit none must send effort none');
    await codex.chat(MESSAGES, 'gpt-5.6-luna', { think: 'none' });
    assert.equal(lastBody.reasoning?.effort, 'low', 'codex gpt-5.6-luna (no none level): explicit none must send the lowest effort, low');
    await codex.chat(MESSAGES, 'gpt-5-pro', { think: 'none' });
    assert.equal(lastBody.reasoning?.effort, 'high', 'codex gpt-5-pro lists only high: explicit none must send high');
    for (const model of ['gpt-5.4-pro', 'gpt-5.4-pro-2026-03-05', 'gpt-5.4-pro-2026-01-15']) {
      await codex.chat(MESSAGES, model, { think: 'none' });
      assert.equal(lastBody.reasoning?.effort, 'medium', `codex ${model} lists medium/high/xhigh: explicit none must send medium`);
    }
    // Undated non-snapshot suffixes are not gpt-5.4-pro: they keep the generic gpt-5.4 rule (low).
    for (const model of ['gpt-5.4', 'gpt-5.4-pro-preview']) {
      await codex.chat(MESSAGES, model, { think: 'none' });
      assert.equal(lastBody.reasoning?.effort, 'low', `codex ${model}: explicit none must still send low`);
    }

    // OpenAI API (compat adapter). Terra is GPT-6+ so it goes through Responses, and it lists 'none'.
    const openai = new OpenAICompatAdapter({ providerId: 'openai', endpoint: 'https://api.openai.com', apiKey: 'test' });
    globalThis.fetch = async (url, init) => {
      capture(url, init);
      return String(url).endsWith('/v1/responses')
        ? sseResponse()
        : Response.json({ choices: [{ message: { content: 'ok' } }] });
    };
    await openai.chat(MESSAGES, 'gpt-6.1-terra', { think: 'none' });
    assert.ok(lastUrl.endsWith('/v1/responses'), lastUrl);
    assert.equal(lastBody.reasoning?.effort, 'none', 'openai gpt-6.1-terra: explicit none must send reasoning.effort none');

    // Astra goes through Responses and has no none level, so none -> low.
    await openai.chat(MESSAGES, 'gpt-6-astra', { think: 'none' });
    assert.ok(lastUrl.endsWith('/v1/responses'), lastUrl);
    assert.equal(lastBody.reasoning?.effort, 'low', 'openai gpt-6-astra (no none level): explicit none must send low');

    // gpt-5-pro lists only high: explicit none sends high on both API surfaces, never low.
    await openai.chat(MESSAGES, 'gpt-5-pro', { think: 'none' });
    assert.ok(lastUrl.endsWith('/v1/chat/completions'), lastUrl);
    assert.equal(lastBody.reasoning_effort, 'high', 'openai gpt-5-pro: explicit none must send high');
    const streaming = { think: 'none' as const, onToken: () => {}, onThinking: () => {} };
    await openai.chat(MESSAGES, 'gpt-5-pro', streaming);
    assert.ok(lastUrl.endsWith('/v1/responses'), lastUrl);
    assert.equal(lastBody.reasoning?.effort, 'high', 'openai gpt-5-pro (Responses): explicit none must send high');

    // gpt-5.4-pro lists only medium/high/xhigh: explicit none sends medium on Responses, never low.
    for (const model of ['gpt-5.4-pro', 'gpt-5.4-pro-2026-03-05', 'gpt-5.4-pro-2026-01-15']) {
      await openai.chat(MESSAGES, model, streaming);
      assert.ok(lastUrl.endsWith('/v1/responses'), lastUrl);
      assert.equal(lastBody.reasoning?.effort, 'medium', `openai ${model} (Responses): explicit none must send medium`);
    }
    // Plain gpt-5.4, non-pro variants and undated pro suffixes keep the generic gpt-5.4 rule (lowest effort low).
    for (const model of ['gpt-5.4', 'gpt-5.4-2026-03-05', 'gpt-5.4-mini', 'gpt-5.4-pro-preview']) {
      await openai.chat(MESSAGES, model, streaming);
      assert.ok(lastUrl.endsWith('/v1/responses'), lastUrl);
      assert.equal(lastBody.reasoning?.effort, 'low', `openai ${model} (Responses): explicit none must still send low`);
    }

    // Unlisted Responses-routed slug, streaming with onThinking: no effort field at all.
    await openai.chat(MESSAGES, 'o2', streaming);
    assert.ok(lastUrl.endsWith('/v1/responses'), lastUrl);
    assert.ok(!('effort' in (lastBody.reasoning || {})), `openai o2 (unlisted) must not receive an effort: ${JSON.stringify(lastBody.reasoning)}`);

    // xAI: a Grok slug that accepts effort gets low. An unlisted slug gets no field.
    const xai = new OpenAICompatAdapter({ providerId: 'xai', endpoint: 'https://api.x.ai', apiKey: 'test' });
    await xai.chat(MESSAGES, 'grok-4.3', { think: 'none' });
    assert.equal(lastBody.reasoning_effort, 'low', 'xai grok-4.3: explicit none must send low');
    await xai.chat(MESSAGES, 'grok-4.1-fast', { think: 'none' });
    assert.ok(!('reasoning_effort' in lastBody), 'xai unlisted slug must not receive an effort field');
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(authDir, { recursive: true, force: true });
  }

  console.log('reasoning-none-effort regression: ok');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
