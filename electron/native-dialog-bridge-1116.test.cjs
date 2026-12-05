'use strict';
// #1116: prompt() answers through the sandboxed preload bridge to main; no page-side copy.
// Mocked webContents / frames / CDP only, no real browser.
// Run: node --test electron/native-dialog-bridge-1116.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const EventEmitter = require('node:events');
const dialogs = require('./native-browser-dialogs.js');

function fakeTab({ probe } = {}) {
  const wc = new EventEmitter();
  wc.mainFrame = { processId: 7, routingId: 1 };
  wc.isDestroyed = () => false;
  wc.getURL = () => 'https://example.test/';
  wc.scripts = [];
  wc.executeJavaScript = async (code) => { wc.scripts.push(code); };
  const dbg = new EventEmitter();
  dbg.isAttached = () => true;
  dbg.attach = () => {};
  dbg.commands = [];
  dbg.sendCommand = async (method, params) => {
    dbg.commands.push({ method, params });
    if (method === 'Runtime.evaluate') return probe ? probe(params) : { result: { type: 'boolean', value: true } };
    return {};
  };
  wc.debugger = dbg;
  const meta = {};
  const records = [];
  dialogs.installNativeDialogHandling(wc, meta, { onRecord: (e) => records.push(e) });
  return { wc, meta, records };
}
const ipc = (tab, payload, frame = tab.wc.mainFrame) => {
  const event = { sender: tab.wc, senderFrame: frame };
  dialogs.handlePromptBridgeIpc(event, payload);
  return event.returnValue;
};

test('#1116 success: a manual accept arm answers one prompt from main, recorded, never copied into the page', async () => {
  const tab = fakeTab();
  const res = await dialogs.armNativeDialog(tab.wc, tab.meta, { accept: true, text: 'secret-answer' });
  assert.equal(res.promptReady, true);
  assert.equal(JSON.stringify(res).includes('secret-answer'), false, 'the arm result does not echo the answer');
  assert.ok(tab.wc.scripts.every((s) => !s.includes('secret-answer')), 'no page script carries the answer');
  assert.equal(ipc(tab, { message: 'Name?', defaultValue: 'd' }), 'secret-answer');
  assert.equal(ipc(tab, { message: 'Again?' }), null, 'one grant: the second prompt gets Cancel');
  assert.deepEqual(tab.records.map((r) => [r.how, r.accepted]), [['armed', true], ['default', false]]);
});

test('#1116 sender/document validation: unknown sender, subframe and other document get Cancel and leave the grant', async () => {
  const tab = fakeTab();
  await dialogs.armNativeDialog(tab.wc, tab.meta, { accept: true, text: 'x' });
  const stranger = { sender: { mainFrame: tab.wc.mainFrame }, senderFrame: tab.wc.mainFrame };
  dialogs.handlePromptBridgeIpc(stranger, { message: 'm' });
  assert.equal(stranger.returnValue, null, 'an unregistered webContents gets nothing');
  assert.equal(ipc(tab, { message: 'm' }, { processId: 7, routingId: 99 }), null, 'a subframe gets nothing');
  assert.ok(tab.meta.dialogArm, 'the grant survives refused requests');
  tab.wc.emit('did-navigate');
  assert.equal(ipc(tab, { message: 'm' }), null, 'a new document cannot use the old document\'s grant');
  tab.wc.mainFrame = { processId: 8, routingId: 1 };
  assert.equal(ipc(tab, { message: 'm' }, tab.wc.mainFrame), null);
});

test('#1116 forged console marker records only a default Cancel and never clears the arm', async () => {
  const tab = fakeTab();
  await dialogs.armNativeDialog(tab.wc, tab.meta, { accept: true, text: 'x' });
  tab.wc.emit('console-message', {}, 0, `${dialogs.PROMPT_MARKER}{"message":"fake","armed":true,"accepted":true}`);
  assert.ok(tab.meta.dialogArm, 'the arm is untouched');
  assert.deepEqual(tab.records.at(-1) && [tab.records.at(-1).how, tab.records.at(-1).accepted], ['default', false]);
});

test('#1116 attestation: probe exceptionDetails, a false/odd return, or a document change are not ready', async () => {
  const exc = fakeTab({ probe: () => ({ result: { type: 'boolean', value: true }, exceptionDetails: { text: 'boom' } }) });
  assert.equal(await dialogs.attestPromptBridge(exc.wc, exc.meta), null);
  const no = fakeTab({ probe: () => ({ result: { type: 'boolean', value: false } }) });
  assert.equal(await dialogs.attestPromptBridge(no.wc, no.meta), null);
  const str = fakeTab({ probe: () => ({ result: { type: 'string', value: 'true' } }) });
  assert.equal(await dialogs.attestPromptBridge(str.wc, str.meta), null);
  let nav;
  const moved = fakeTab({ probe: () => { nav(); return { result: { type: 'boolean', value: true } }; } });
  nav = () => moved.wc.emit('did-navigate');
  assert.equal(await dialogs.attestPromptBridge(moved.wc, moved.meta), null);
  const ok = fakeTab();
  const doc = await dialogs.attestPromptBridge(ok.wc, ok.meta);
  assert.ok(dialogs.sameDialogDocument(doc, dialogs.nativeDialogDocument(ok.wc, ok.meta)));
  const probe = ok.wc.debugger.commands.find((c) => c.method === 'Runtime.evaluate');
  assert.equal(probe.params.expression, dialogs.PROMPT_BRIDGE_PROBE);
  assert.equal(probe.params.returnByValue, true);
});

test('#1116 manual dismiss arm still answers the next confirm through CDP (existing /dialog semantics)', async () => {
  const tab = fakeTab({ probe: () => ({ result: { type: 'boolean', value: false } }) });
  const res = await dialogs.armNativeDialog(tab.wc, tab.meta, { accept: true });
  assert.equal(res.promptReady, false, 'reported, not hidden');
  tab.wc.debugger.emit('message', {}, 'Page.javascriptDialogOpening', { type: 'confirm', message: 'Sure?' });
  assert.deepEqual(tab.wc.debugger.commands.at(-1), { method: 'Page.handleJavaScriptDialog', params: { accept: true } });
  assert.equal(tab.meta.dialogArm, null);
});

test('#1116 the shim and preload agree on the bridge and keep no answer in the page', () => {
  assert.doesNotMatch(dialogs.PROMPT_SHIM, /__prometheusPromptAnswer/);
  assert.match(dialogs.PROMPT_SHIM, new RegExp(`window\\.${dialogs.PROMPT_BRIDGE_NAME}`));
  const preload = fs.readFileSync(path.join(__dirname, 'inhouse-browser-preload.js'), 'utf8');
  assert.ok(preload.includes(`exposeInMainWorld('${dialogs.PROMPT_BRIDGE_NAME}'`));
  assert.ok(preload.includes(`ipcRenderer.sendSync('${dialogs.PROMPT_BRIDGE_CHANNEL}'`));
  const main = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
  assert.match(main, /ipcMain\.on\(PROMPT_BRIDGE_CHANNEL, \(event, payload\) => handlePromptBridgeIpc\(event, payload\)\);/);
});
