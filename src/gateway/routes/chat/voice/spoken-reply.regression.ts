import assert from 'node:assert/strict';
import { ANTHROPIC_MODELS } from '../../../../providers/anthropic-adapter';
import { GEMINI_MODELS } from '../../../../providers/gemini-adapter';
import { CODEX_MODELS, CHATGPT_ACCOUNT_CURRENT_CODEX_MODEL, resolveChatgptAccountCompatibleModel } from '../../../../providers/openai-codex-adapter';
import { getProviderStaticModels } from '../../../../providers/provider-registry';
import { getVoiceAgentSynthModel } from './spoken-reply';

const catalogs: Record<string, readonly string[]> = {
  openai: getProviderStaticModels('openai'),
  openai_codex: CODEX_MODELS,
  anthropic: ANTHROPIC_MODELS,
  gemini: GEMINI_MODELS,
  xai: getProviderStaticModels('xai'),
};
for (const [provider, models] of Object.entries(catalogs)) {
  const model = getVoiceAgentSynthModel({ llm: { provider } });
  assert.ok(model && models.includes(model), `${provider}: invalid default ${model}`);
  console.log(`${provider}: ${model}`);
}
const llm = { provider: 'openai_codex' };
const fast = { switch_model_low: 'openai_codex/custom-fast' };
assert.equal(getVoiceAgentSynthModel({ llm, agent_model_defaults: fast }), 'custom-fast');
for (const pin of ['openai/custom-fast', 'openai_codex/', 'unqualified']) {
  assert.equal(getVoiceAgentSynthModel({ llm, agent_model_defaults: { switch_model_low: pin } }), CHATGPT_ACCOUNT_CURRENT_CODEX_MODEL);
}
const defaults = { ...fast, voice_agent_synth: 'synth' };
assert.equal(getVoiceAgentSynthModel({ llm, agent_model_defaults: defaults }), 'synth');
assert.equal(getVoiceAgentSynthModel({ llm, agent_model_defaults: defaults, voice: { agent: { synth_model: ' explicit ' } } }), 'explicit');
assert.equal(getVoiceAgentSynthModel({ llm: { provider: 'custom' } }), undefined);
assert.equal(resolveChatgptAccountCompatibleModel('gpt-4o-mini'), CHATGPT_ACCOUNT_CURRENT_CODEX_MODEL);
