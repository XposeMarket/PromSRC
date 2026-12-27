import assert from 'assert';
import { detectVisualOutputIntent, selectPresentationInstruction } from './visual-intent';
import { PROM_VIZ_REFERENCE } from '../gateway/prom-viz-reference';
import { assembleCacheAwareSystemPrompt } from '../gateway/prompt-cache';
import { buildRuntimePromptManifest } from './prompt-manifest';

assert.equal(detectVisualOutputIntent('fix the bug in foo.ts').visual, false);
assert.equal(detectVisualOutputIntent('chart my weekly spend').visual, true);
assert.equal(detectVisualOutputIntent('compare these 3 laptops').visual, true);
assert.equal(detectVisualOutputIntent('yo').visual, false);

const core = selectPresentationInstruction({ routingText: 'fix the bug' });
const routingText = 'chart my spend vs last month';
const visual = selectPresentationInstruction({ routingText });
assert.ok(core.stable.length > 0 && core.stable.length <= 1100);
assert.match(core.stable, /"questions":\[\{"text":.*"choices":\["/);
assert.match(core.stable, /"label":"Scenic","reply":"Take the scenic route\."/);

assert.ok(!core.stable.includes(PROM_VIZ_REFERENCE));
assert.equal(core.volatile, '');
assert.equal(visual.stable, core.stable);
assert.ok(visual.volatile.includes(PROM_VIZ_REFERENCE));
assert.deepStrictEqual(selectPresentationInstruction({ routingText: 'make it bigger', recentAssistantText: '```html\n<div></div>\n```' }), visual);
assert.deepStrictEqual(selectPresentationInstruction({ executionMode: 'heartbeat', routingText }), { stable: '', volatile: '' });
const small = selectPresentationInstruction({ smallContext: true, routingText });
assert.deepStrictEqual(small, { stable: 'Answer in plain text or markdown. Use tools to act; keep replies short.', volatile: '' });
assert.deepStrictEqual(selectPresentationInstruction({ smallContext: true, executionMode: 'heartbeat', routingText }), small);

function summary({ stable, volatile }: typeof core) {
  const system = assembleCacheAwareSystemPrompt({ stableParts: ['identity', stable], volatileAfterPersonality: [volatile, 'turn context'] });
  return buildRuntimePromptManifest({ callType: 'chat', provider: 'anthropic', model: 'test', messages: [{ role: 'system', content: system }] }).systemMessages[0];
}
const plainTurn = summary(core);
const visualTurn = summary(visual);
assert.ok(plainTurn.stablePrefixHash);
assert.equal(plainTurn.stablePrefixHash, visualTurn.stablePrefixHash);
assert.notEqual(plainTurn.volatileTailHash, visualTurn.volatileTailHash);

console.log('visual-intent: all assertions passed');
