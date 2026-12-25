import assert from 'node:assert/strict';
import vm from 'node:vm';
import ts from 'typescript';
import { readPageSource } from './lib/page-source.cjs';

const file = 'web-ui/src/pages/ChatPage.js';
const page = ts.createSourceFile(file, readPageSource(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const functions = page.statements.filter(node => ts.isFunctionDeclaration(node) &&
  (node.name.text === 'ensureHyperframesFeature' || /apply.*ExtractionToElement/.test(node.name.text)));
const live = { meta: { name: 'Clip' } };
const feature = { openCatalog() {} };
let loads = 0;
const context = {
  hyperframesFeature: null, hyperframesFeaturePromise: null, api() {}, persistActiveChat() {}, showToast() {},
  ensureCreativeFeatureRuntime: async () => ({
    loadHyperframesFeature(options) {
      loads++;
      options.applyExtractionToElement(live, { layers: ['title'], durationMs: 1200 });
      return feature;
    },
  }),
};
vm.runInNewContext(functions.map(node => node.getText(page)).join('\n'), context);
assert.equal(await context.ensureHyperframesFeature(), feature);
assert.equal(await context.ensureHyperframesFeature(), feature);
assert.equal(loads, 1);
assert.equal(live.meta.name, 'Clip');
assert.deepEqual(live.meta.layers, ['title']);
assert.equal(live.meta.durationMs, 1200);
console.log('Desktop HyperFrames loader initialized once and applied clip metadata.');
