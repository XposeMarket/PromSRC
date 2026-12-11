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

if (failures) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
console.log('codex account fallback: all checks passed');
