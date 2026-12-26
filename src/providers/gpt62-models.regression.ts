import assert from 'node:assert/strict';
import fs from 'node:fs';
import { resolveTaskModelRef } from '../gateway/tasks/task-model-ref.js';
import { CODEX_MODELS } from './openai-codex-adapter.js';
import { getReasoningCapability, normalizeReasoningEffort, requiresOpenAIResponses, supportsFastSpeed } from './reasoning-capabilities.js';
import { resolveModelPricing, estimateModelUsageCost } from './model-pricing.js';
import { resolveModelContextProfile } from '../gateway/context/model-context.js';
import { readPageSource } from '../../scripts/lib/page-source.cjs';

for (const [model, input, output, cacheRead, cacheWrite] of [
  ['gpt-6.3-astra', 8, 40, 0.4, 10],
  ['gpt-6.2-astra', 8, 40, 0.4, 10],
  ['gpt-6.2-sol', 2, 10, 0.1, 2.5],
] as const) {
  assert.ok(CODEX_MODELS.includes(model));
  for (const provider of ['openai', 'openai_codex']) {
    const manifest = JSON.parse(readPageSource(`src/extensions/bundled/providers/${provider}/prometheus.extension.json`));
    assert.ok(manifest.runtime.options.staticModels.includes(model), `${provider} offline catalog`);
    assert.equal(resolveTaskModelRef({ executorProvider: model }, { defaultProvider: () => 'anthropic' })?.providerId, 'openai_codex');
    const capability = getReasoningCapability(provider, model);
    assert.deepEqual(capability.efforts, provider === 'openai_codex' && model === 'gpt-6.3-astra'
      ? ['low', 'medium', 'high', 'xhigh', 'max', 'persistent'] : ['low', 'medium', 'high', 'xhigh', 'max']);
    assert.notEqual(normalizeReasoningEffort(provider, model, 'none'), 'none');
    assert.ok(supportsFastSpeed(provider, model));
    const profile = resolveModelContextProfile(provider, model, undefined, { llm: { providers: {} } });
    assert.equal(profile.standardContextWindowTokens, 272000);
    assert.equal(profile.maxContextWindowTokens, 1050000);
    assert.equal(profile.maxOutputTokens, 128000);
    const pricing = resolveModelPricing(provider, model);
    assert.equal(pricing.inputMicrosPerToken, input);
    assert.equal(pricing.outputMicrosPerToken, output);
    assert.equal(pricing.cacheReadMicrosPerToken, cacheRead);
    assert.equal(pricing.cacheWriteMicrosPerToken, cacheWrite);
    const standard = estimateModelUsageCost({ provider, model, inputTokens: 272000, outputTokens: 100, cacheReadTokens: 100, cacheWriteTokens: 100 });
    const long = estimateModelUsageCost({ provider, model, inputTokens: 272001, outputTokens: 100, cacheReadTokens: 100, cacheWriteTokens: 100 });
    assert.equal(standard.outputCostMicros, output * 100);
    assert.equal(long.outputCostMicros, output * 150);
    assert.equal(long.cacheReadCostMicros, cacheRead * 200);
    assert.equal(long.cacheWriteCostMicros, cacheWrite * 200);
    assert.equal(long.inputCostMicros, (272001 - 100) * input * 2);
  }
  for (const file of ['pages/SettingsPage.js', 'mobile/mobile-settings.js', 'mobile/mobile-model-badge.js', 'components/agent-model-picker.js', 'legacy-desktop-bootstrap.js']) {
    assert.ok(readPageSource(`web-ui/src/${file}`).includes(`'${model}'`), file);
  }
}
assert.ok(CODEX_MODELS.includes('gpt-6-astra'), 'preserve previous models');
// Catalog/routing drift guard: every GPT-6+ model offered on the openai API-key
// provider must take the Responses route (tool calls require it).
const openaiStatic: string[] = JSON.parse(fs.readFileSync('src/extensions/bundled/providers/openai/prometheus.extension.json', 'utf8')).runtime.options.staticModels;
for (const model of ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-terra']) assert.ok(openaiStatic.includes(model), `openai catalog lists ${model}`);
for (const model of openaiStatic.filter((m) => /^gpt-[6-9]/i.test(m))) {
  assert.ok(requiresOpenAIResponses(model), `${model} is in the openai catalog but would not route to /v1/responses`);
}
console.log('PASS GPT-6.2/6.3 catalog, capabilities, context, pricing and UI parity');
