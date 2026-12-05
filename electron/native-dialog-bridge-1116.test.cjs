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

const challengeOf = (expression) => JSON.parse(/window\.prompt\(("[^"]*")\)/.exec(expression)[1]);
// The installed shim: the probe's prompt(challenge) goes over the bridge from the main frame.
const realShim = (tab) => (params) => { ipc(tab, { message: challengeOf(params.expression), defaultValue: null }); return { result: { type: 'boolean', value: true } }; };

function fakeTab({ probe } = {}) {
  let tab;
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
    if (method === 'Runtime.evaluate') return (probe || realShim(tab))(params, tab);
    return {};
  };
  wc.debugger = dbg;
  const meta = {};
  const records = [];
  dialogs.installNativeDialogHandling(wc, meta, { onRecord: (e) => records.push(e) });
  tab = { wc, meta, records };
  return tab;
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

test('#1116 attestation: only the challenge reaching main over the bridge from this document attests', async () => {
  const ok = fakeTab();
  const doc = await dialogs.attestPromptBridge(ok.wc, ok.meta);
  assert.ok(dialogs.sameDialogDocument(doc, dialogs.nativeDialogDocument(ok.wc, ok.meta)));
  const probe = ok.wc.debugger.commands.find((c) => c.method === 'Runtime.evaluate');
  assert.equal(probe.params.returnByValue, true);
  const challenge = challengeOf(probe.params.expression);
  assert.ok(challenge.startsWith(dialogs.PROMPT_ATTEST_PREFIX) && challenge.length > dialogs.PROMPT_ATTEST_PREFIX.length + 30);
  assert.equal(ok.records.length, 0, 'the challenge is not recorded as a page dialog');
  // Single use: replaying it later is an ordinary prompt.
  assert.equal(ipc(ok, { message: challenge }), null);
  assert.equal(ok.records.at(-1).message, challenge);
  const again = await dialogs.attestPromptBridge(ok.wc, ok.meta);
  assert.ok(again);
  assert.notEqual(challengeOf(ok.wc.debugger.commands.filter((c) => c.method === 'Runtime.evaluate').at(-1).params.expression), challenge, 'fresh challenge each time');
});

test('#1116 attestation: forged page markers / stand-in prompt or bridge, subframes and races are not ready', async () => {
  // Page sets the old markers itself / a stand-in prompt that returns true without reaching main.
  const forged = fakeTab({ probe: () => ({ result: { type: 'boolean', value: true } }) });
  assert.equal(await dialogs.attestPromptBridge(forged.wc, forged.meta), null);
  // A guessed (not the issued) challenge over the real bridge.
  const guess = fakeTab({ probe: (_p, t) => { ipc(t, { message: `${dialogs.PROMPT_ATTEST_PREFIX}00` }); return { result: { type: 'boolean', value: true } }; } });
  assert.equal(await dialogs.attestPromptBridge(guess.wc, guess.meta), null);
  // The challenge arriving from a subframe.
  const sub = fakeTab({ probe: (p, t) => { ipc(t, { message: challengeOf(p.expression) }, { processId: 7, routingId: 99 }); return { result: { type: 'boolean', value: true } }; } });
  assert.equal(await dialogs.attestPromptBridge(sub.wc, sub.meta), null);
  // Reached main but the probe threw.
  const exc = fakeTab({ probe: (p, t) => { realShim(t)(p); return { exceptionDetails: { text: 'boom' } }; } });
  assert.equal(await dialogs.attestPromptBridge(exc.wc, exc.meta), null);
  // Document changed before / after the challenge arrived.
  const early = fakeTab({ probe: (p, t) => { t.wc.emit('did-navigate'); return realShim(t)(p); } });
  assert.equal(await dialogs.attestPromptBridge(early.wc, early.meta), null);
  const late = fakeTab({ probe: (p, t) => { const r = realShim(t)(p); t.wc.emit('did-navigate'); return r; } });
  assert.equal(await dialogs.attestPromptBridge(late.wc, late.meta), null);
  // A webContents whose handling was never installed has no bridge to attest.
  const bare = new EventEmitter();
  bare.debugger = forged.wc.debugger; bare.mainFrame = forged.wc.mainFrame;
  assert.equal(await dialogs.attestPromptBridge(bare, {}), null);
});

test('#1116 an attestation run while an arm is held neither records nor consumes it', async () => {
  const tab = fakeTab();
  await dialogs.armNativeDialog(tab.wc, tab.meta, { accept: true, text: 'kept' });
  assert.ok(await dialogs.attestPromptBridge(tab.wc, tab.meta));
  assert.ok(tab.meta.dialogArm);
  assert.equal(tab.records.length, 0);
  assert.equal(ipc(tab, { message: 'Name?' }), 'kept');
});

test('#1116 CDP dialogs: an arm is used only by the document it was armed for', async () => {
  const tab = fakeTab();
  await dialogs.armNativeDialog(tab.wc, tab.meta, { accept: true });
  const arm = tab.meta.dialogArm;
  tab.wc.emit('did-navigate');
  tab.wc.debugger.emit('message', {}, 'Page.javascriptDialogOpening', { type: 'confirm', message: 'other doc', url: 'https://example.test/' });
  assert.deepEqual(tab.wc.debugger.commands.at(-1), { method: 'Page.handleJavaScriptDialog', params: { accept: false } });
  assert.equal(tab.meta.dialogArm, arm, 'the other document\'s confirm leaves the grant');
  assert.deepEqual([tab.records.at(-1).how, tab.records.at(-1).accepted], ['default', false]);
  // Main frame swapped (cross-process) without did-navigate: still another document.
  const swap = fakeTab();
  await dialogs.armNativeDialog(swap.wc, swap.meta, { accept: true });
  swap.wc.mainFrame = { processId: 9, routingId: 1 };
  swap.wc.debugger.emit('message', {}, 'Page.javascriptDialogOpening', { type: 'confirm', message: 'x' });
  assert.deepEqual(swap.wc.debugger.commands.at(-1).params, { accept: false });
  assert.ok(swap.meta.dialogArm);
  // An arm without a bound document is never used through CDP.
  const legacy = fakeTab();
  legacy.meta.dialogArm = { accept: true, expiresAt: Date.now() + 10_000 };
  legacy.wc.debugger.emit('message', {}, 'Page.javascriptDialogOpening', { type: 'confirm', message: 'x' });
  assert.deepEqual(legacy.wc.debugger.commands.at(-1).params, { accept: false });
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
