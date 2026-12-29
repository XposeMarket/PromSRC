import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

// Load both sides of the panel's circular import with only browser I/O stubbed.
const state = { sessionId: 'panel', frameBase64: 'image', frameViewportWidth: 800, frameViewportHeight: 600 };
const window = { browserCanvasState: state, getComputedStyle: () => ({
  borderLeftWidth: '2px', borderTopWidth: '2px', borderRightWidth: '2px', borderBottomWidth: '2px',
}) };
const frame = { getBoundingClientRect: () => ({ left: 10, top: 20, width: 404, height: 304 }) };
const document = { getElementById: id => id === 'browser-canvas-frame' ? frame : null };
const modules = {
  './session.js': {}, './control.js': {},
  '../../../source-panel-context.js': { SOURCE_PANEL_SURFACE: { SUBAGENT_CHAT: 'subagent' } },
};
function load(file, key) {
  const js = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  vm.runInNewContext(js, { exports: modules[key], require: id => modules[id] ?? {}, window, document }, { filename: file });
}
load('web-ui/src/pages/chat/browser/session.js', './session.js');
load('web-ui/src/pages/chat/browser/control.js', './control.js');
const { getBrowserCanvasControlSessionId: session, resolveBrowserCanvasViewportPointFromClient: point } = modules['./control.js'];
assert.equal(session(), 'panel');
window.agentSessionId = 'agent';
assert.equal(session(), 'agent');
window.activeChatSessionId = 'chat';
assert.equal(session(), 'chat');
window.__prometheusSourcePanelContext = { surface: 'subagent', sessionId: 'child' };
window.currentMode = 'subagents';
assert.equal(session(), 'child');
window.currentMode = 'chat';
assert.equal(session(), 'chat');
assert.deepEqual({ ...point(212, 172) }, { x: 400, y: 300 });
assert.equal(point(11, 22), null);
assert.equal(point(413, 172), null);
state.frameBase64 = '';
assert.equal(point(212, 172), null);
console.log('Browser control routing and frame coordinates passed');
