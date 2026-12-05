'use strict';
// #1116: confirm()/prompt() answers only through the verified main-page bridge
// (preload <-> main); CDP dialogs never use a held answer; readiness runs no
// page code. Mocked webContents / frames / CDP only, no real browser.
// Run: node --test electron/native-dialog-bridge-1116.test.cjs
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const EventEmitter = require('node:events');
const dialogs = require('./native-browser-dialogs.js');

const { prompt: P_NAME, confirm: C_NAME } = dialogs.DIALOG_BRIDGE_FUNCTIONS;
const SUBFRAME = { processId: 7, routingId: 99 };

// The main world's own properties as Runtime.getProperties reports them.
function freshWindow() {
  const bridge = (id) => ({ value: { type: 'function', objectId: id }, writable: false, configurable: false });
  return {
    [P_NAME]: bridge('fn-prompt'),
    [C_NAME]: bridge('fn-confirm'),
    prompt: { value: { type: 'function', objectId: 'fn-prompt' }, writable: true, configurable: true },
    confirm: { value: { type: 'function', objectId: 'fn-confirm' }, writable: true, configurable: true },
  };
}

function fakeTab({ preload = true, onCheck, onCdp } = {}) {
  let tab;
  const wc = new EventEmitter();
  wc.isDestroyed = () => false;
  wc.getURL = () => 'https://example.test/';
  wc.scripts = [];
  wc.executeJavaScript = async (code) => { wc.scripts.push(code); };
  // The preload answers a readiness check from the main frame.
  const mainFrame = (processId, routingId) => ({
    processId, routingId,
    send: (channel, nonce) => {
      wc.sent.push({ channel, nonce });
      setImmediate(() => {
        if (onCheck) return onCheck(tab, nonce);
        if (preload && channel === dialogs.DIALOG_BRIDGE_CHECK_CHANNEL) ipc(tab, { kind: 'ready', nonce });
      });
    },
  });
  wc.sent = [];
  wc.mainFrame = mainFrame(7, 1);
  wc.makeMainFrame = mainFrame;
  const dbg = new EventEmitter();
  dbg.isAttached = () => true;
  dbg.attach = () => {};
  dbg.commands = [];
  dbg.sendCommand = async (method, params) => {
    dbg.commands.push({ method, params });
    if (onCdp) { const r = onCdp(method, params, tab); if (r !== undefined) return r; }
    if (method === 'Runtime.evaluate') return { result: { type: 'object', className: 'Window', objectId: 'win' } };
    if (method === 'Runtime.getProperties') return { result: Object.entries(tab.win).map(([name, d]) => ({ name, ...d })) };
    if (method === 'Runtime.callFunctionOn') {
      const [a, b] = params.arguments.map((x) => x.objectId);
      return { result: { type: 'boolean', value: a === b } };
    }
    return {};
  };
  wc.debugger = dbg;
  const meta = {};
  const records = [];
  dialogs.installNativeDialogHandling(wc, meta, { onRecord: (e) => records.push(e) });
  tab = { wc, meta, records, win: freshWindow() };
  return tab;
}
const ipc = (tab, payload, frame = tab.wc.mainFrame) => {
  const event = { sender: tab.wc, senderFrame: frame };
  dialogs.handlePromptBridgeIpc(event, payload);
  return event.returnValue;
};
const cdpDialog = (tab, params) => tab.wc.debugger.emit('message', {}, 'Page.javascriptDialogOpening', params);
const lastAnswer = (tab) => tab.wc.debugger.commands.filter((c) => c.method === 'Page.handleJavaScriptDialog').at(-1)?.params;

test('#1116 verified prompt: a manual accept arm answers one prompt from main, recorded, never copied into the page', async () => {
  const tab = fakeTab();
  const res = await dialogs.armNativeDialog(tab.wc, tab.meta, { accept: true, text: 'secret-answer' });
  assert.equal(res.promptReady, true);
  assert.equal(res.confirmReady, true);
  assert.equal(JSON.stringify(res).includes('secret-answer'), false, 'the arm result does not echo the answer');
  assert.ok(tab.wc.scripts.every((s) => !s.includes('secret-answer')), 'no page script carries the answer');
  assert.ok(tab.wc.debugger.commands.every((c) => !JSON.stringify(c.params || {}).includes('secret-answer')), 'no CDP command carries it');
  assert.equal(ipc(tab, { kind: 'prompt', message: 'Name?', defaultValue: 'd' }), 'secret-answer');
  assert.equal(ipc(tab, { kind: 'prompt', message: 'Again?' }), null, 'one grant: the second prompt gets Cancel');
  assert.deepEqual(tab.records.map((r) => [r.type, r.how, r.accepted]), [['prompt', 'armed', true], ['prompt', 'default', false]]);
});

test('#1116 verified confirm: main-page confirm uses the grant once; dismiss arms answer Cancel as requested', async () => {
  const tab = fakeTab();
  await dialogs.armNativeDialog(tab.wc, tab.meta, { accept: true });
  assert.equal(ipc(tab, { kind: 'confirm', message: 'Delete?' }), true);
  assert.equal(ipc(tab, { kind: 'confirm', message: 'Again?' }), false, 'one grant: one answer');
  assert.deepEqual(tab.records.map((r) => [r.type, r.how, r.accepted]), [['confirm', 'armed', true], ['confirm', 'default', false]]);
  await dialogs.armNativeDialog(tab.wc, tab.meta, { accept: false });
  assert.equal(ipc(tab, { kind: 'confirm', message: 'Sure?' }), false);
  assert.equal(tab.records.at(-1).how, 'armed');
  assert.equal(tab.meta.dialogArm, null);
});

test('#1116 bridge refusals: unregistered sender, subframe, changed document or swapped main frame never receive or consume', async () => {
  const tab = fakeTab();
  await dialogs.armNativeDialog(tab.wc, tab.meta, { accept: true, text: 'x' });
  const arm = tab.meta.dialogArm;
  for (const kind of ['confirm', 'prompt']) {
    const stranger = { sender: { mainFrame: tab.wc.mainFrame }, senderFrame: tab.wc.mainFrame };
    dialogs.handlePromptBridgeIpc(stranger, { kind, message: 'm' });
    assert.equal(stranger.returnValue, kind === 'confirm' ? false : null, `an unregistered webContents gets nothing (${kind})`);
    assert.equal(ipc(tab, { kind, message: 'm' }, SUBFRAME), kind === 'confirm' ? false : null, `a subframe gets nothing (${kind})`);
    assert.equal(ipc(tab, { kind, message: 'm' }, null), kind === 'confirm' ? false : null, 'no sender frame');
  }
  assert.equal(tab.meta.dialogArm, arm, 'the grant survives refused requests');
  assert.equal(tab.records.length, 0, 'refused requests are not page dialogs of this tab');
  tab.wc.emit('did-navigate');
  assert.equal(ipc(tab, { kind: 'confirm', message: 'm' }), false, 'a new document cannot use the old document\'s grant');
  assert.equal(tab.meta.dialogArm, arm);
  const swap = fakeTab();
  await dialogs.armNativeDialog(swap.wc, swap.meta, { accept: true });
  swap.wc.mainFrame = swap.wc.makeMainFrame(8, 1);
  assert.equal(ipc(swap, { kind: 'confirm', message: 'm' }), false, 'a swapped main frame is another document');
  assert.ok(swap.meta.dialogArm);
  // An arm without a bound document is never used.
  const legacy = fakeTab();
  legacy.meta.dialogArm = { accept: true, expiresAt: Date.now() + 10_000 };
  assert.equal(ipc(legacy, { kind: 'confirm', message: 'm' }), false);
  // Unknown kinds answer nothing and use nothing.
  assert.equal(ipc(swap, { message: 'no kind' }), null);
});

test('#1116 CDP dialogs (embeds, saved native confirm) are unverified: defaults only, the grant is neither used nor cleared', async () => {
  const tab = fakeTab();
  await dialogs.armNativeDialog(tab.wc, tab.meta, { accept: true, text: 't' });
  const arm = tab.meta.dialogArm;
  cdpDialog(tab, { type: 'confirm', message: 'embedded', url: 'https://example.test/' });
  assert.deepEqual(lastAnswer(tab), { accept: false });
  cdpDialog(tab, { type: 'alert', message: 'hi' });
  assert.deepEqual(lastAnswer(tab), { accept: true });
  cdpDialog(tab, { type: 'beforeunload', message: '' });
  assert.deepEqual(lastAnswer(tab), { accept: true });
  cdpDialog(tab, { type: 'prompt', message: 'p', defaultPrompt: 'd' });
  assert.deepEqual(lastAnswer(tab), { accept: false });
  assert.equal(tab.meta.dialogArm, arm, 'no CDP dialog touches the held answer');
  assert.ok(tab.records.every((r) => r.how === 'default' && r.channel === 'native'));
  const lines = dialogs.describeNativeDialogs(tab.records);
  assert.match(lines[0], /answered Cancel\. It did not come from the main page's verified dialog channel/);
  assert.doesNotMatch(lines[0], /dialog:"accept"/, 'no advice that cannot work');
  // The main page's own confirm still gets it afterwards.
  assert.equal(ipc(tab, { kind: 'confirm', message: 'top' }), true);
});

test('#1116 readiness runs no page code and uses no answer', async () => {
  const tab = fakeTab();
  await dialogs.armNativeDialog(tab.wc, tab.meta, { accept: true, text: 'kept' });
  const r = await dialogs.attestDialogBridge(tab.wc, tab.meta);
  assert.deepEqual([r.prompt, r.confirm], [true, true]);
  assert.ok(dialogs.sameDialogDocument(r.doc, dialogs.nativeDialogDocument(tab.wc, tab.meta)));
  const cmds = tab.wc.debugger.commands.filter((c) => c.method.startsWith('Runtime.'));
  for (const c of cmds) {
    if (c.method === 'Runtime.evaluate') assert.equal(c.params.expression, 'window');
    if (c.method === 'Runtime.callFunctionOn') assert.equal(c.params.functionDeclaration, 'function (a, b) { return a === b; }');
    assert.ok(['Runtime.evaluate', 'Runtime.getProperties', 'Runtime.callFunctionOn', 'Runtime.releaseObjectGroup'].includes(c.method), c.method);
  }
  assert.ok(cmds.some((c) => c.method === 'Runtime.releaseObjectGroup'));
  assert.equal(tab.wc.scripts.length, 0, 'nothing executed in the page');
  assert.ok(tab.meta.dialogArm, 'the held answer stays');
  assert.equal(tab.records.length, 0, 'nothing recorded');
  assert.equal(await dialogs.attestPromptBridge(tab.wc, tab.meta) != null, true);
  assert.equal(ipc(tab, { kind: 'prompt', message: 'Name?' }), 'kept');
  // Nonces are single use and fresh: replaying one is ignored.
  const used = tab.wc.sent.at(-1).nonce;
  assert.equal(ipc(tab, { kind: 'ready', nonce: used }), null);
  assert.notEqual(tab.wc.sent.at(-2).nonce, used);
});

test('#1116 readiness: selective replacement is reported per function', async () => {
  const conf = fakeTab();
  conf.win.confirm = { value: { type: 'function', objectId: 'page-confirm' }, writable: true, configurable: true };
  const r1 = await dialogs.armNativeDialog(conf.wc, conf.meta, { accept: true });
  assert.deepEqual([r1.promptReady, r1.confirmReady], [true, false]);
  assert.equal(await dialogs.attestPromptBridge(conf.wc, conf.meta), null, 'a working prompt cannot vouch for an unverified confirm');
  const prm = fakeTab();
  prm.win.prompt = { get: { type: 'function', objectId: 'page-getter' }, configurable: true };
  const r2 = await dialogs.armNativeDialog(prm.wc, prm.meta, { accept: true });
  assert.deepEqual([r2.promptReady, r2.confirmReady], [false, true], 'an accessor is not the bridge (and its getter is not run)');
  assert.equal(await dialogs.attestPromptBridge(prm.wc, prm.meta), null, 'a working confirm cannot vouch for an unverified prompt');
  const both = fakeTab();
  delete both.win.prompt; both.win.confirm = { value: { type: 'function', objectId: 'native-confirm' }, writable: true, configurable: true };
  assert.equal(await dialogs.attestPromptBridge(both.wc, both.meta), null, 'neither verified: provisioning refuses');
});

test('#1116 readiness: forged or missing preload, wrong frame, changed document and CDP failures are not ready', async () => {
  const notReady = async (tab, why) => {
    const d = await dialogs.attestDialogBridge(tab.wc, tab.meta, { timeoutMs: 200 });
    assert.ok(d === null || (d.prompt === false && d.confirm === false), why);
    assert.equal(await dialogs.attestPromptBridge(tab.wc, tab.meta, { timeoutMs: 200 }), null, why);
    const r = await dialogs.armNativeDialog(tab.wc, tab.meta, { accept: true }, { attest: (w, m) => dialogs.attestDialogBridge(w, m, { timeoutMs: 200 }) });
    assert.deepEqual([r.promptReady, r.confirmReady], [false, false], why);
  };
  await notReady(fakeTab({ preload: false }), 'no preload reply (page-defined look-alikes are not enough)');
  await notReady(fakeTab({ onCheck: (t, nonce) => ipc(t, { kind: 'ready', nonce }, SUBFRAME) }), 'reply from a subframe');
  await notReady(fakeTab({ onCheck: (t) => ipc(t, { kind: 'ready', nonce: '00' }) }), 'a guessed nonce');
  await notReady(fakeTab({ onCheck: (t, nonce) => { t.wc.emit('did-navigate'); ipc(t, { kind: 'ready', nonce }); } }), 'document changed before the reply');
  await notReady(fakeTab({ onCdp: (m, _p, t) => { if (m === 'Runtime.getProperties') t.wc.emit('did-navigate'); } }), 'document changed after');
  await notReady(fakeTab({ onCdp: (m) => (m === 'Runtime.evaluate' ? { exceptionDetails: { text: 'boom' } } : undefined) }), 'evaluate failed');
  await notReady(fakeTab({ onCdp: (m) => (m === 'Runtime.getProperties' ? new Promise(() => {}) : undefined) }), 'CDP hung: bounded by the timeout');
  const fake = fakeTab();
  fake.win[P_NAME] = { ...fake.win[P_NAME], writable: true };
  fake.win[C_NAME] = { ...fake.win[C_NAME], configurable: true };
  await notReady(fake, 'replaceable look-alike bridge functions');
  const bare = new EventEmitter();
  bare.debugger = fake.wc.debugger; bare.mainFrame = fake.wc.mainFrame;
  assert.equal(await dialogs.attestDialogBridge(bare, {}), null, 'a webContents without dialog handling');
  assert.equal(await dialogs.attestDialogBridge(fake.wc, {}), null, 'another meta');
});

test('#1116 forged console marker records only a default Cancel and never clears the arm', async () => {
  const tab = fakeTab();
  await dialogs.armNativeDialog(tab.wc, tab.meta, { accept: true, text: 'x' });
  tab.wc.emit('console-message', {}, 0, `${dialogs.PROMPT_MARKER}{"message":"fake","armed":true,"accepted":true}`);
  assert.ok(tab.meta.dialogArm, 'the arm is untouched');
  assert.deepEqual(tab.records.at(-1) && [tab.records.at(-1).how, tab.records.at(-1).accepted], ['default', false]);
});

test('#1116 preload, shim and main agree on the bridge and keep no answer in the page', () => {
  assert.doesNotMatch(dialogs.PROMPT_SHIM, /__prometheusPromptAnswer/);
  assert.match(dialogs.PROMPT_SHIM, new RegExp(`typeof window\\.${P_NAME} === 'function'`), 'the CDP shim stands aside where the preload routed prompt()');
  const preload = fs.readFileSync(path.join(__dirname, 'inhouse-browser-preload.js'), 'utf8');
  for (const name of [P_NAME, C_NAME]) assert.ok(preload.includes(`exposeInMainWorld('${name}'`), name);
  assert.ok(preload.includes(`ipcRenderer.sendSync('${dialogs.PROMPT_BRIDGE_CHANNEL}', {\n        kind: 'prompt'`));
  assert.ok(preload.includes(`ipcRenderer.sendSync('${dialogs.PROMPT_BRIDGE_CHANNEL}', { kind: 'confirm'`));
  assert.ok(preload.includes(`ipcRenderer.on('${dialogs.DIALOG_BRIDGE_CHECK_CHANNEL}'`));
  assert.ok(preload.includes(`ipcRenderer.send('${dialogs.PROMPT_BRIDGE_CHANNEL}', { kind: 'ready', nonce })`));
  assert.ok(preload.includes(`value: window.${P_NAME}`) && preload.includes(`value: window.${C_NAME}`));
  const main = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
  assert.match(main, /ipcMain\.on\(PROMPT_BRIDGE_CHANNEL, \(event, payload\) => handlePromptBridgeIpc\(event, payload\)\);/);
});
