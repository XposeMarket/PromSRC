import assert from 'node:assert/strict';
import { levelsFor, visibleModels, modes } from '../web-ui/src/components/effort-picker.js';
const groups = ['openai','openai_codex'].map(provider => ({ provider, name: provider === 'openai' ? 'API' : 'Subscription', models: [{ id: 'gpt-6.3-astra', label: 'Astra' }] }));
assert.deepEqual(visibleModels(groups, '*', '', new Set([JSON.stringify(['openai','gpt-6.3-astra'])])).map(m => m.group.provider), ['openai']);
assert.equal(visibleModels(groups, 'openai', ' SUBSCRIPTION ')[0].group.provider, 'openai_codex');
assert.equal(visibleModels(groups, 'openai', '').length, 1);
assert.equal(visibleModels(groups, '*', 'ASTRA').length, 2);
const ladder = ['','low','medium','high','xhigh','max'];
assert.deepEqual(levelsFor('openai_codex','gpt-6.3-astra').map(l => l.value), ladder);
assert.deepEqual(levelsFor('anthropic','claude-opus-5-5').map(l => l.value), ladder);
assert.deepEqual(levelsFor('ollama','local').map(l => l.value), ['']);
assert.equal(levelsFor('openai_codex','chatgpt').at(-1).label, 'Pro');
assert.deepEqual(modes.map(m => m.label), ['Default','Lite']);
console.log('Desktop model filters, provider isolation, capability labels and permission modes passed');

assert.deepEqual(levelsFor('xai','grok-4.6').map(l => l.value), ladder.slice(0,-1));
// Local discovery must be able to refresh a focused provider tab, not a live rail.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
const source = readFileSync(new URL('../web-ui/src/legacy-desktop-bootstrap.js', import.meta.url), 'utf8');
const document = {};
const busy = vm.runInNewContext(source.slice(source.indexOf('function _desktopPickerBusy('), source.indexOf('function _openDesktopSwitcher(')) + '\n_desktopPickerBusy', { document });
let permissions = false;
const host = { querySelector: () => ({ contains: () => true, querySelector: () => permissions }) };
for (const area of ['.ep-tabs', '.ep-search', '.ep-rail']) {
  document.activeElement = { closest: selector => selector.split(', ').includes(area) };
  assert.equal(busy(host), area === '.ep-rail');
}
permissions = true;
document.activeElement = null;
assert.equal(busy(host), true);

import { parseHTML } from 'linkedom';
import { mountPicker, rail } from '../web-ui/src/components/effort-picker.js';
const dom = parseHTML('<html><body></body></html>');
globalThis.document = dom.document;
dom.HTMLElement.prototype.focus = function () { dom.document.activeElement = this; };
const panel = dom.document.body;
const render = providers => mountPicker(panel, { groups: providers, current: { provider: 'openai' } });
render(groups);
panel.querySelector('[data-id="openai_codex"]').focus();
render([{provider:'ollama', name:'Local', models:[]}, ...groups]);
assert.equal(dom.document.activeElement.dataset.id, 'openai_codex');
render(groups.slice(0,1));
assert.equal(dom.document.activeElement.type, 'search');
let writes = 0;
rail(panel, modes, 'default', () => { writes++; });
const slider = panel.querySelector('.ep-track input');
slider.onpointerdown(); slider.value = '1'; slider.oninput();
assert.equal(slider.getAttribute('aria-valuetext'), 'Lite');
slider.onblur(); slider.onpointerup(); slider.onchange();
assert.equal(slider.value, '0');
assert.equal(slider.getAttribute('aria-valuetext'), 'Default');
assert.equal(panel.querySelector('.ep-labels [aria-pressed=true]').textContent, 'Default');
assert.equal(writes, 0);
