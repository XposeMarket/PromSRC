/**
 * Regression: the ChatGPT-account Codex fallback is a single retry, so its target
 * must be a model the account actually serves. Dec 10 2026 a proposal executor
 * on openai_codex/gpt-5.5 was retried as gpt-5.4, which the account also rejects,
 * and the task died with "The 'gpt-5.4' model is not supported when using Codex
 * with a ChatGPT account."
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  CHATGPT_ACCOUNT_CURRENT_CODEX_MODEL,
  CHATGPT_ACCOUNT_RETIRED_CODEX_MODELS,
  OpenAICodexAdapter,
  resolveChatgptAccountCompatibleModel,
} from './openai-codex-adapter';

let failures = 0;
function check(name: string, fn: () => void): void {
  try {
    fn();
    console.log(`ok - ${name}`);
  } catch (err) {
    failures += 1;
    console.error(`not ok - ${name}\n  ${(err as Error).message}`);
  }
}

const retired = new Set<string>(CHATGPT_ACCOUNT_RETIRED_CODEX_MODELS);

check('the Dec 10 failure: gpt-5.5 no longer falls back to gpt-5.4', () => {
  assert.equal(resolveChatgptAccountCompatibleModel('gpt-5.5'), CHATGPT_ACCOUNT_CURRENT_CODEX_MODEL);
  assert.notEqual(resolveChatgptAccountCompatibleModel('gpt-5.5'), 'gpt-5.4');
});

check('every retired id resolves to a model outside the retired set', () => {
  for (const model of CHATGPT_ACCOUNT_RETIRED_CODEX_MODELS) {
    const target = resolveChatgptAccountCompatibleModel(model);
    assert.ok(!retired.has(target), `${model} -> ${target} is itself retired`);
    assert.notEqual(target, model, `${model} has no fallback`);
  }
});

check('the current model is not in the retired set', () => {
  assert.ok(!retired.has(CHATGPT_ACCOUNT_CURRENT_CODEX_MODEL));
});

check('current models and the web bridge are left alone', () => {
  for (const model of ['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-luna', 'chatgpt']) {
    assert.equal(resolveChatgptAccountCompatibleModel(model), model);
  }
  assert.equal(resolveChatgptAccountCompatibleModel('  gpt-6-luna  '), 'gpt-6-luna');
});

check('factory default for openai_codex is not a retired model', () => {
  const src = fs.readFileSync(path.join(__dirname, 'factory.ts'), 'utf8');
  const m = src.match(/const DEFAULT_OPENAI_CODEX_MODEL = '([^']+)'/);
  assert.ok(m, 'DEFAULT_OPENAI_CODEX_MODEL not found');
  assert.ok(!retired.has(m![1]), `default ${m![1]} is retired`);
});

async function checkAsync(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (err) {
    failures += 1;
    console.error(`not ok - ${name}\n  ${(err as Error).message}`);
  }
}

// Drives the real adapter retry path with a fake fetch: gpt-5.x always gets the
// ChatGPT-account 400; the current model succeeds unless `rejectCurrent` is set.
async function runChat(rejectCurrent: boolean): Promise<{ models: string[]; result?: any; error?: unknown }> {
  const adapter = new OpenAICodexAdapter(process.cwd());
  (adapter as any).getHeaders = async () => ({ 'Content-Type': 'application/json' });
  const models: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: any, init?: any) => {
    const model = String(JSON.parse(String(init?.body || '{}')).model);
    models.push(model);
    if (/^gpt-5/.test(model) || (rejectCurrent && model === CHATGPT_ACCOUNT_CURRENT_CODEX_MODEL)) {
      return new Response(
        JSON.stringify({ detail: `The '${model}' model is not supported when using Codex with a ChatGPT account.` }),
        { status: 400 },
      );
    }
    const event = {
      type: 'response.completed',
      response: {
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }],
        usage: { input_tokens: 5, output_tokens: 1 },
      },
    };
    return new Response('data: ' + JSON.stringify(event) + '\n\n', {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    });
  }) as typeof fetch;
  try {
    const result = await adapter.chat(
      [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }] as any,
      'gpt-5.5',
      { think: 'high' } as any,
    );
    return { models, result };
  } catch (error) {
    return { models, error };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function main(): Promise<void> {
  await checkAsync('end-to-end: rejected gpt-5.5 is retried once on the current model', async () => {
    const { models, result, error } = await runChat(false);
    assert.equal(error, undefined, `chat rejected: ${(error as Error)?.message}`);
    assert.deepEqual(models, ['gpt-5.5', CHATGPT_ACCOUNT_CURRENT_CODEX_MODEL]);
    assert.equal(result.usage?.actualModel, CHATGPT_ACCOUNT_CURRENT_CODEX_MODEL);
    assert.equal(result.usage?.fallbackFrom, 'gpt-5.5');
  });

  await checkAsync('end-to-end: the retry is single-shot when the current model is also rejected', async () => {
    const { models, error } = await runChat(true);
    assert.ok(error, 'expected chat to reject');
    assert.deepEqual(models, ['gpt-5.5', CHATGPT_ACCOUNT_CURRENT_CODEX_MODEL]);
  });

  if (failures) {
    console.error(`${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('codex account fallback: all checks passed');
}

void main();
