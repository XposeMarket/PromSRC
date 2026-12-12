import assert from 'node:assert/strict';
import { levelsFor, visibleModels, modes } from '../web-ui/src/components/effort-picker.js';
import { effortOptions } from '../web-ui/src/reasoning-capabilities.js';
const groups = ['openai','openai_codex'].map(provider => ({ provider, name: provider === 'openai' ? 'API' : 'Subscription', models: [{ id: 'gpt-6.3-astra', label: 'Astra' }] }));
assert.deepEqual(visibleModels(groups, '*', '', new Set([JSON.stringify(['openai','gpt-6.3-astra'])])).map(m => m.group.provider), ['openai']);
assert.equal(visibleModels(groups, 'openai', ' SUBSCRIPTION ')[0].group.provider, 'openai_codex');
assert.equal(visibleModels(groups, 'openai', '').length, 1);
assert.equal(visibleModels(groups, '*', 'ASTRA').length, 2);
for (const [p,m] of [['openai_codex','gpt-6.3-astra'],['anthropic','claude-opus-5-5'],['ollama','local'],['xai','grok-4.6']]) {
  assert.deepEqual(levelsFor(p,m).map(l => l.value), effortOptions(p,m,true));
}
assert.equal(levelsFor('openai_codex','chatgpt').at(-1).label, 'Pro');
assert.deepEqual(modes.map(m => m.label), ['Default','Lite']);
console.log('Desktop model filters, provider isolation, capability labels and permission modes passed');
