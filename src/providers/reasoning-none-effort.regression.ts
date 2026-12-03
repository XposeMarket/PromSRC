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
import { acceptsExplicitNoneEffort } from './reasoning-capabilities';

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

    // OpenAI API (compat adapter). Terra uses chat completions and lists 'none'.
    const openai = new OpenAICompatAdapter({ providerId: 'openai', endpoint: 'https://api.openai.com', apiKey: 'test' });
    globalThis.fetch = async (url, init) => {
      capture(url, init);
      return String(url).endsWith('/v1/responses')
        ? sseResponse()
        : Response.json({ choices: [{ message: { content: 'ok' } }] });
    };
    await openai.chat(MESSAGES, 'gpt-6.1-terra', { think: 'none' });
    assert.ok(lastUrl.endsWith('/v1/chat/completions'), lastUrl);
    assert.equal(lastBody.reasoning_effort, 'none', 'openai gpt-6.1-terra: explicit none must send reasoning_effort none');

    // Astra goes through Responses and has no none level, so none -> low.
    await openai.chat(MESSAGES, 'gpt-6-astra', { think: 'none' });
    assert.ok(lastUrl.endsWith('/v1/responses'), lastUrl);
    assert.equal(lastBody.reasoning?.effort, 'low', 'openai gpt-6-astra (no none level): explicit none must send low');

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
