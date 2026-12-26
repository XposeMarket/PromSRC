import assert from 'node:assert/strict';
import { getReasoningCapability, normalizeReasoningEffort, normalizeSpeed, supportsFastSpeed } from '../dist/providers/reasoning-capabilities.js';
import { reasoningCapability, supportsFastSpeed as browserSupportsFastSpeed } from '../web-ui/src/reasoning-capabilities.js';
import { persistentGoalLimitSeconds } from '../web-ui/src/components/persistent-goal.js';

import { require as tsxRequire } from 'tsx/cjs/api';

// Check the actual source on both sides, even in a checkout with an older dist/.
const { persistentDeadline } = tsxRequire('../src/providers/codex-persistent.ts', import.meta.url);
for (const [text, seconds] of [
  ['Review the PRs but stop after 10 minutes.', 600],
  ['Review the PRs (stop after 10 minutes).', 600],
  ['Review the PRs and stop after 10 minutes.', 600],
  ['Review the PRs. Stop after 10 minutes.', 600],
  ['Check results — please stop in 1.5 min.', 90],
  ['Review then stop   after 45s', 45],
  ['Review [task time budget: 2h] but stop after 20 min', 1200],
  ['Do not stop after 5 minutes.', 86400],
  ['Ensure retries stop after 5 seconds.', 86400],
  ['Optimize the API so p95 responds within 2 seconds', 86400],
  ['Finish in at most 90 seconds. Stop after 3 hours.', 10800],
  ['Keep each retry limited to 5 seconds', 86400],
  ['Stop after 0 minutes', 86400],
  ['Time budget: 3 hours. Stop after 45 seconds.', 45],
]) {
  assert.equal(persistentGoalLimitSeconds(text), seconds, `dialog: ${text}`);
  assert.equal(persistentDeadline(1000, text), 1000 + seconds * 1000, `runtime: ${text}`);
}

const efforts = (provider, model) => getReasoningCapability(provider, model).efforts;

const persistentModel = 'gpt-6.3-astra';
const persistentCap = { efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'persistent'], defaultEffort: 'medium' };
assert.deepEqual(getReasoningCapability('openai_codex', persistentModel), persistentCap);
assert.deepEqual(reasoningCapability('openai_codex', persistentModel), persistentCap);
for (const [provider, model] of [['openai', persistentModel], ['openai_codex', 'gpt-6.2-astra'], ['openai_codex', 'gpt-6.3-sol'], ['openai_codex', 'chatgpt']]) {
  assert.equal(normalizeReasoningEffort(provider, model, 'persistent'), undefined);
  assert.equal(reasoningCapability(provider, model).efforts.includes('persistent'), false);
}

for (const provider of ['openai', 'openai_codex']) {
  const astra = getReasoningCapability(provider, 'gpt-6-astra');
  assert.deepEqual(astra.efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(astra.defaultEffort, 'low');
  assert.deepEqual(reasoningCapability(provider, 'gpt-6-astra'), astra);
  assert.equal(normalizeReasoningEffort(provider, 'gpt-6-astra', 'none'), 'low');
  assert.equal(normalizeReasoningEffort(provider, 'gpt-6-astra', 'ultra'), undefined);
  assert.equal(supportsFastSpeed(provider, 'gpt-6-astra'), true);
  assert.equal(browserSupportsFastSpeed(provider, 'gpt-6-astra'), true);
  for (const model of ['gpt-5.6', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna']) {
    const expected = provider === 'openai_codex' && ['gpt-5.6-sol', 'gpt-5.6-terra'].includes(model)
      ? ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']
      : ['low', 'medium', 'high', 'xhigh', 'max'];
    assert.deepEqual(efforts(provider, model), expected);
    assert.equal(getReasoningCapability(provider, model).defaultEffort, 'medium');
  }
}
assert.equal(normalizeReasoningEffort('openai_codex', 'gpt-5.6-luna', 'ultra'), undefined);
assert.equal(normalizeReasoningEffort('openai_codex', 'gpt-5.6-sol', 'ultra'), 'ultra');
assert.deepEqual(efforts('openai', 'gpt-5.5'), ['low', 'medium', 'high', 'xhigh']);
assert.equal(normalizeReasoningEffort('openai', 'gpt-5.5', 'minimal'), 'low');
assert.deepEqual(efforts('openai', 'gpt-5'), ['low', 'medium', 'high']);
assert.equal(normalizeReasoningEffort('openai', 'gpt-5', 'none'), 'low');
assert.deepEqual(efforts('openai', 'gpt-4.1'), []);
assert.deepEqual(efforts('openai', 'o3'), ['low', 'medium', 'high']);

assert.deepEqual(efforts('anthropic', 'claude-opus-5'), ['low', 'medium', 'high', 'xhigh', 'max']);
assert.deepEqual(efforts('anthropic', 'claude-fable-5-1'), ['low', 'medium', 'high', 'xhigh', 'max']);
assert.deepEqual(efforts('anthropic', 'claude-fable-5'), ['low', 'medium', 'high', 'xhigh', 'max']);
assert.deepEqual(efforts('anthropic', 'claude-opus-4-8'), ['low', 'medium', 'high', 'xhigh', 'max']);
assert.deepEqual(efforts('anthropic', 'claude-sonnet-4-6'), ['low', 'medium', 'high', 'max']);
assert.deepEqual(efforts('anthropic', 'claude-opus-4-5'), ['low', 'medium', 'high']);
// Manual-budget models accept the base levels as a thinking-budget hint so
// background_spawn / task-runner do not reject "medium" on Sonnet 4.5 / Haiku 4.5.
assert.deepEqual(efforts('anthropic', 'claude-haiku-4-5-20251001'), ['low', 'medium', 'high']);
assert.deepEqual(efforts('anthropic', 'claude-sonnet-4-5-20250929'), ['low', 'medium', 'high']);
assert.deepEqual(efforts('anthropic', 'claude-sonnet-4-5'), ['low', 'medium', 'high']);
assert.equal(normalizeReasoningEffort('anthropic', 'claude-sonnet-4-5-20250929', 'medium'), 'medium');
assert.equal(normalizeReasoningEffort('anthropic', 'claude-sonnet-4-5-20250929', 'xhigh'), undefined);
assert.equal(getReasoningCapability('anthropic', 'claude-sonnet-4-5-20250929').thinkingMode, 'manual');
assert.deepEqual(reasoningCapability('anthropic', 'claude-sonnet-4-5-20250929'), getReasoningCapability('anthropic', 'claude-sonnet-4-5-20250929'));
// Sonnet 4 (no 4.5) has neither effort nor manual thinking policy.
assert.deepEqual(efforts('anthropic', 'claude-sonnet-4-20250514'), []);
// nativeEffort is independent of thinkingMode: Opus 4.5 is manual-thinking
// but still takes output_config.effort; Sonnet 4.5 / Haiku 4.5 do not.
assert.equal(getReasoningCapability('anthropic', 'claude-opus-4-5').nativeEffort, true);
assert.equal(getReasoningCapability('anthropic', 'claude-opus-4-5').thinkingMode, 'manual');
assert.equal(getReasoningCapability('anthropic', 'claude-fable-5-1').nativeEffort, true);
assert.equal(getReasoningCapability('anthropic', 'claude-sonnet-4-5-20250929').nativeEffort, false);
assert.equal(getReasoningCapability('anthropic', 'claude-haiku-4-5-20251001').nativeEffort, false);
assert.equal(getReasoningCapability('anthropic', 'claude-sonnet-4-20250514').nativeEffort, false);
assert.deepEqual(reasoningCapability('anthropic', 'claude-opus-4-5'), getReasoningCapability('anthropic', 'claude-opus-4-5'));
assert.equal(getReasoningCapability('anthropic', 'claude-opus-4-8').thinkingMode, 'adaptive');
assert.equal(getReasoningCapability('anthropic', 'claude-opus-5').thinkingMode, 'adaptive');
assert.equal(getReasoningCapability('anthropic', 'claude-fable-5-1').thinkingMode, 'adaptive');
assert.equal(getReasoningCapability('anthropic', 'claude-haiku-4-5-20251001').thinkingMode, 'manual');
assert.deepEqual(efforts('perplexity', 'sonar-reasoning-pro'), ['low', 'medium', 'high']);
assert.deepEqual(efforts('xai', 'grok-4.20-multi-agent'), ['low', 'medium', 'high', 'xhigh']);
assert.deepEqual(efforts('xai', 'grok-4.3'), ['low', 'medium', 'high']);
// docs.x.ai: xhigh is available on grok-4.6 and later; grok-4.5 caps at high.
assert.deepEqual(efforts('xai', 'grok-4.6'), ['low', 'medium', 'high', 'xhigh']);
assert.deepEqual(efforts('xai', 'grok-4.5'), ['low', 'medium', 'high']);
assert.deepEqual(efforts('anthropic', 'claude-sonnet-5-5'), ['low', 'medium', 'high', 'xhigh', 'max']);
assert.deepEqual(efforts('anthropic', 'claude-opus-5-5'), ['low', 'medium', 'high', 'xhigh', 'max']);
assert.equal(getReasoningCapability('anthropic', 'claude-opus-5-5').defaultEffort, 'medium');
assert.equal(getReasoningCapability('anthropic', 'claude-sonnet-5-5').defaultEffort, 'high');
assert.deepEqual(efforts('xai', 'grok-4.7'), ['low', 'medium', 'high', 'xhigh']);
for (const provider of ['openai', 'openai_codex', 'anthropic', 'perplexity', 'xai']) {
  for (const model of ['gpt-5.6', 'gpt-5.5', 'gpt-5', 'claude-sonnet-4-6', 'sonar-reasoning-pro', 'grok-4.6', 'grok-4.7']) {
    assert.ok(!efforts(provider, model).includes('none'), `${provider}/${model} must not expose none`);
    assert.ok(!efforts(provider, model).includes('minimal'), `${provider}/${model} must not expose minimal`);
    if (efforts(provider, model).length) assert.equal(efforts(provider, model)[0], 'low');
  }
}
assert.equal(supportsFastSpeed('openai', 'gpt-5.5'), true);
assert.equal(supportsFastSpeed('openai_codex', 'gpt-5.6-luna'), true);
assert.equal(supportsFastSpeed('openai', 'gpt-5.4-nano'), false);
assert.equal(supportsFastSpeed('anthropic', 'claude-opus-5'), true);
assert.equal(supportsFastSpeed('anthropic', 'claude-opus-4-8'), false);
assert.equal(supportsFastSpeed('anthropic', 'claude-opus-5-5'), true);
// Fast mode was removed on Opus 4.7 and Opus 4.8, and never existed on Fable.
assert.equal(supportsFastSpeed('anthropic', 'claude-opus-4-7'), false);
assert.equal(supportsFastSpeed('anthropic', 'claude-fable-5-1'), false);
assert.equal(supportsFastSpeed('anthropic', 'claude-opus-4-6'), false);
assert.equal(normalizeSpeed('anthropic', 'claude-opus-4-8', 'fast'), 'standard');
assert.equal(browserSupportsFastSpeed('anthropic', 'claude-opus-4-8'), false);
assert.equal(browserSupportsFastSpeed('anthropic', 'claude-opus-5-5'), true);
assert.equal(normalizeSpeed('openai', 'gpt-5.4-nano', 'fast'), 'standard');
assert.equal(normalizeSpeed('openai_codex', 'gpt-5.6-luna', 'fast'), 'fast');

console.log('reasoning capability policy: ok');
