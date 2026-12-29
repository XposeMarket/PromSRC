import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

// Exercise the actual save/refresh functions with controllable network replies.
const source = file => readFileSync(new URL(`../web-ui/src/pages/chat/canvas/${file}.js`, import.meta.url), 'utf8');
const editor = source('editor');
const files = source('workspace-files');
const tab = { id: 1, name: 'note.txt', diskPath: 'note.txt', content: 'A', savedContent: 'A' };
const other = { id: 2, diskPath: 'other.txt', content: 'other' };
const requests = [], errors = [];
const noop = () => {};
const ui = {
  canvasTabs: [tab, other], activeCanvasTabId: 1, canvasEditor: null,
  canvasRenderTabs: noop, persistActiveChat: noop, closeCanvasSaveMenu: noop, showToast: noop,
  canvasNotifyClose: noop, canvasNotifyOpen: noop, document: { getElementById: () => null },
  addProcessEntry(level, msg) { if (level === 'error') errors.push(msg); },
  fetch(url, init) {
    return new Promise(resolve => requests.push({ url, body: init && JSON.parse(init.body),
      reply(data = {}) { resolve({ ok: true, json: async () => ({ success: true, ...data }) }); } }));
  },
};
const saveCode = editor.slice(editor.indexOf('const fileStates ='), editor.indexOf('function canvasSaveOriginal'));
const refreshCode = files.slice(files.indexOf('function normalizeCanvasChangePath'), files.indexOf('\n}', files.indexOf('export async function refreshOpenCanvasFiles')) + 2);
runInNewContext((saveCode + refreshCode).replaceAll('export ', ''), ui);
const tick = () => new Promise(resolve => setImmediate(resolve));
const edit = text => { tab.content = text; tab.dirty = text !== tab.savedContent; };
const refresh = () => ui.refreshOpenCanvasFiles({ files: [{ path: tab.diskPath }] });
const saved = (text, dirty) => assert.deepEqual([tab.savedContent, tab.dirty], [text, dirty]);
const late = refresh();
edit('B');
const first = ui.canvasSave();
edit('C');
const second = ui.canvasSave();
ui.activeCanvasTabId = 2;
await tick();
assert.equal(requests.length, 2, 'second write waits');
assert.equal(requests[1].body.content, 'B');
requests[1].reply(); await first; await tick(); saved('B', true);
assert.equal(requests[2].body.content, 'C');
requests[2].reply(); await second; saved('C', false);
requests[0].reply({ content: 'A' }); assert.equal(await late, 0);
assert.equal(tab.content, 'C'); assert.equal(other.content, 'other');
ui.activeCanvasTabId = 1;
const stale = refresh(); edit('D'); requests[3].reply({ content: 'old' });
assert.equal(await stale, 0); saved('C', true); assert.equal(tab.content, 'D');
const failed = ui.canvasSave(); await tick(); requests[4].reply({ success: false });
await failed; saved('C', true); assert.equal(errors.length, 1);
Object.assign(tab, { originalPath: 'note.txt', inWorkspace: false });
const copy = ui.canvasSave(); edit('E'); const again = ui.canvasSave();
await tick(); assert.equal(requests[5].url, '/api/canvas/workspace-copy');
assert.equal(requests[5].body.content, 'D'); requests[5].reply({ absPath: 'copy.txt' });
await copy; await tick(); saved('D', true);
assert.deepEqual(requests[6].body, { path: 'copy.txt', content: 'E' });
requests[6].reply(); await again; saved('E', false);
edit('F'); const original = ui.canvasSave('original'); await tick();
assert.deepEqual(requests[7].body, { path: 'note.txt', content: 'F' });
requests[7].reply(); await original; saved('E', true);
edit('E'); const slow = refresh(), fast = refresh();
requests[9].reply({ content: 'newer' }); assert.equal(await fast, 1);
requests[8].reply({ content: 'older' }); assert.equal(await slow, 0); saved('newer', false);
assert.equal(errors.length, 1);
console.log('Canvas save snapshots, serialization, copy/original, failures and stale reads: PASS');
