/**
 * Regression: final-action gate PR A (plans/final-action-gate-inapp/PLAN.md).
 * Zero-press containment for the in-app (Electron) browser plus scoped grants.
 *
 * Drives the real browser handler (handleBrowserDesktopTool) and gateway
 * helpers against a fake desktop-app RPC that records every request, and runs
 * the Electron-side pure checks extracted from electron/main.js.
 *
 * Run: npx tsx src/gateway/final-action-gate-a.regression.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-fag-a-'));
process.env.PROMETHEUS_DATA_DIR = tmp;
process.env.PROMETHEUS_APP_DATA_DIR = tmp;
process.env.PROMETHEUS_RUNTIME_DIR = path.join(tmp, 'runtime');
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(tmp, 'workspace');
fs.mkdirSync(process.env.PROMETHEUS_WORKSPACE_DIR, { recursive: true });
delete process.env.PROMETHEUS_FINAL_ACTION_GATE;

const repoRoot = process.cwd();
const failures: string[] = [];
let passed = 0;
async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
  try { await fn(); passed += 1; console.log(`ok - ${label}`); }
  catch (error: any) { failures.push(label); console.log(`not ok - ${label}: ${String(error?.message || error).replace(/\s+/g, ' ').slice(0, 700)}`); }
}

// --- fake desktop-app RPC -------------------------------------------------------------
type Req = { route: string; body: any };
const requests: Req[] = [];
const FULL_CAPS = { finalAction: { version: 1, strictRefs: true, opOnce: true, opStatus: true, scopedDialogs: true, identity: false } };
let caps: any = FULL_CAPS;
let inputMode: 'ok' | 'refuse' | 'reset' | 'slow' | 'error' | 'envelope' | 'tab-gone' | 'key-busy' | 'dl-timeout' | 'dl-cancelled' = 'ok';
const opStates = new Map<string, string>();
const box = (x: number, y: number) => ({ x, y, width: 100, height: 30 });
const SMALL_ELEMENTS = [
  { ref: 1, role: 'button', tag: 'button', name: 'Continue', isInput: false, selector: '#continue', bounds: box(0, 0) },
  { ref: 2, role: 'button', tag: 'button', name: 'Send', isInput: false, selector: '#send', bounds: box(0, 40) },
  { ref: 3, role: 'a', tag: 'a', name: 'Docs', isInput: false, selector: '', bounds: box(0, 80) },
  { ref: 4, role: 'textarea', tag: 'textarea', name: 'Message', isInput: true, selector: '', bounds: box(0, 120) },
  { ref: 5, role: 'div', tag: 'div', name: 'Card A', isInput: false, selector: '', bounds: box(200, 0) },
  { ref: 6, role: 'button', tag: 'button', name: 'Export report', isInput: false, selector: '', bounds: box(200, 40) },
  { ref: 7, role: 'button', tag: 'button', name: 'Buy and download', isInput: false, selector: '', bounds: box(200, 80) },
];
let snapshotElements: any[] = SMALL_ELEMENTS;
// Completeness facts Electron's snapshot returns (viewport, frames scanned).
const FULL_READ = { viewportWidth: 1280, viewportHeight: 800, framesScanned: 0 };
let snapshotFacts: any = FULL_READ;
// Reply identity the mock Electron names: undefined = the tab active when the request arrived; null = no identity; a string = that tab.
let snapshotReplyTab: string | null | undefined;
// The tab Electron's /state names as active; undefined = the mock answers nothing useful, as before.
let electronTab: string | undefined;
let snapshotDelayMs = 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const INPUT_ROUTES = new Set(['click', 'input', 'drag', 'click-download', 'fill', 'upload-file']);
const routesOf = (from = 0) => requests.slice(from).map((r) => r.route);

const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const route = String(req.url || '').replace(/^\//, '');
    const body = raw ? JSON.parse(raw) : {};
    requests.push({ route, body });
    const reply = (result: any, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(status === 200 ? { ok: true, result } : { error: result })); };
    if (route === 'capabilities') return caps ? reply(caps) : (res.writeHead(404, { 'content-type': 'application/json' }), res.end(JSON.stringify({ error: 'Unknown native browser RPC route.' })));
    if (route === 'op-status') {
      const state = opStates.get(body.opId);
      if (!state) { opStates.set(body.opId, 'fenced'); return reply({ state: 'unseen' }); }
      return reply({ state: state === 'fenced' ? 'unseen' : state });
    }
    if (route === 'state' && electronTab) {
      return reply({ sessionId: body.sessionId, profile: 'main', attached: true, activeTabId: electronTab, url: 'http://127.0.0.1/popup.html', title: 'Sign in', tabs: [] });
    }
    if (route === 'snapshot') {
      // Electron names the view that captured this reply: the session's active tab when the request arrived.
      const liveState = require('./browser/state') as typeof import('./browser/state');
      const capturedTab = String(liveState.inHouseSessions.get('fag-a-chat')?.activeTabId || '');
      const tabId = snapshotReplyTab === undefined ? capturedTab : snapshotReplyTab;
      const send = () => reply({ url: 'http://127.0.0.1/fixture.html', title: 'Fixture', snapshot: 'Page: Fixture\n(text)', elements: snapshotElements, ...snapshotFacts, ...(tabId === null ? {} : { tabId }) });
      if (snapshotDelayMs > 0) { setTimeout(send, snapshotDelayMs); return; }
      return send();
    }
    if (INPUT_ROUTES.has(route)) {
      if (body.opId) {
        if (opStates.has(body.opId)) return reply('op_refused: this operation id was already used. No input was sent.', 500);
        opStates.set(body.opId, 'running');
      }
      const done = () => { if (body.opId) opStates.set(body.opId, 'done'); };
      if (inputMode === 'refuse') { done(); return reply('target_changed: the element under the point is not button "Continue". No input was sent. Take browser_observe(action:"snapshot") and retry with a ref from it.', 500); }
      if (inputMode === 'error') { done(); return reply('Page crashed during input.', 500); }
      // Real pre-input refusals from electron/main.js inputNativeBrowserSurface.
      if (inputMode === 'tab-gone') { done(); return reply('Browser tab does not belong to this session.', 500); }
      if (inputMode === 'key-busy') { done(); return reply('Browser tab already has an active input sequence.', 500); }
      // Valid JSON without the success envelope: no usable reply (the op may still run).
      if (inputMode === 'envelope') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true })); return; }
      if (inputMode === 'dl-timeout') { done(); return reply('Timed out waiting for this tab to finish downloading.', 500); }
      if (inputMode === 'dl-cancelled') { done(); return reply('Download cancelled.', 500); }
      if (inputMode === 'reset') { req.socket.destroy(); return; }
      const ok = () => { done(); reply(route === 'click-download' ? { filename: 'report.txt' } : { ok: true, role: 'button', name: 'Continue' }); };
      if (inputMode === 'slow') { setTimeout(ok, 150); return; }
      if (route === 'click-download' && body.spool) fs.writeFileSync(path.join(os.tmpdir(), body.spool, 'payload'), 'expected');
      return ok();
    }
    return reply({});
  });
});

async function main() {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  process.env.PROMETHEUS_ELECTRON_BROWSER_RPC_URL = `http://127.0.0.1:${(server.address() as any).port}`;
  process.env.PROMETHEUS_ELECTRON_BROWSER_RPC_TOKEN = 'test-token';

  // require (not import()) so the test and the handler share one module graph
  // (grants, sessions, the capability cache), loaded after the env above.
  const gate = require('./final-action-gate') as typeof import('./final-action-gate');
  const approvals = require('./final-action-approvals') as typeof import('./final-action-approvals');
  const state = require('./browser/state') as typeof import('./browser/state');
  const sessionsMod = require('./browser/sessions') as typeof import('./browser/sessions');
  const inhouseActions = require('./browser/inhouse-actions') as typeof import('./browser/inhouse-actions');
  const inapp = require('./browser/inapp-final-action') as typeof import('./browser/inapp-final-action');
  const browserTools = require('./browser-tools') as typeof import('./browser-tools');
  const { handleBrowserDesktopTool } = require('./agents-runtime/handlers/browser-desktop') as typeof import('./agents-runtime/handlers/browser-desktop');
  const { getBrowserToolDefinitions } = require('./browser/definitions') as typeof import('./browser/definitions');
  const { renderInAppSnapshotRows } = require('./browser/snapshot-format') as typeof import('./browser/snapshot-format');

  const SID = 'fag-a-chat';
  state.inHouseSessions.set(SID, { sessionId: SID, profileId: 'main', url: '', title: '', activeTabId: 't1', tabs: [], lastSnapshot: '', lastSnapshotAt: 0, createdAt: 0, updatedAt: 0 } as any);
  const run = async (name: string, args: Record<string, any>, sessionId = SID): Promise<string> => {
    const out: any = await handleBrowserDesktopTool({ name, args, workspacePath: tmp, deps: {}, sessionId, broadcastBrowserStatus: async () => {}, maybeBroadcastBrowserStatus: async () => {} });
    return String(out?.result ?? '');
  };
  const publish = async (elements: any[] = SMALL_ELEMENTS) => {
    snapshotElements = elements;
    const text = await inhouseActions.browserSnapshotInHouse(SID);
    assert.doesNotMatch(text, /^ERROR/, text);
    snapshotElements = SMALL_ELEMENTS;
    return text;
  };
  let grantSeq = 0;
  const grant = (nextToolName: string, nextToolArgs: Record<string, any> | undefined, sessionId = SID) => {
    const id = `fa-a-${++grantSeq}`;
    approvals.grantFinalActionApproval(sessionId, id, { actionKind: 'send', targetLabel: 'x', summary: 'x', nextToolName, nextToolArgs, expiresAt: Date.now() + 60_000 } as any);
    return id;
  };
  const resetCaps = (next: any) => { caps = next; inapp.resetInAppCapabilityCache(); };

  await publish();

  // --- PR A acceptance ----------------------------------------------------------------
  await check('with a valid grant, a protected in-app click sends no press, returns the manual handoff, and the grant is unspent', async () => {
    const id = grant('browser_click', { ref: 2 });
    const from = requests.length;
    const out = await run('browser_click', { ref: 2, final_action_approval_id: id });
    assert.match(out, /^ERROR: BLOCKED \(manual only\): Prometheus stopped at button "Send"\. Press it yourself, or wait for the next update\. Nothing was sent\./);
    assert.deepEqual(routesOf(from).filter((r) => INPUT_ROUTES.has(r)), [], 'no input request reached the desktop app');
    assert.equal(approvals.finalActionGrantState(id), 'available', 'grant not spent');
    // Without a grant it is the same manual handoff (no approval card would help in PR A).
    assert.match(await run('browser_click', { ref: 2 }), /BLOCKED \(manual only\): Prometheus stopped at button "Send"/);
  });

  await check('a benign in-app ref click works: one click request with binding and an op id', async () => {
    const from = requests.length;
    const out = await run('browser_click', { ref: 1, observe: 'none' });
    assert.match(out, /^Clicked @1/);
    const clicks = requests.slice(from).filter((r) => r.route === 'click');
    assert.equal(clicks.length, 1);
    assert.equal(clicks[0].body.ref, 1);
    assert.match(String(clicks[0].body.opId), /^op_\d{13,16}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, 'op_<monotonic ms>-<uuid>');
    assert.equal('selector' in clicks[0].body, false, 'no unused selector sentinel');
    assert.deepEqual(clicks[0].body.expect.targets, [{ ref: 1, role: 'button', name: 'Continue', isInput: false, frame: '' }]);
  });

  await check('fractional and string refs are refused at the schema, the handler, and the RPC boundary', async () => {
    const defs = getBrowserToolDefinitions();
    const prop = (tool: string, key: string) => defs.find((d: any) => d?.function?.name === tool)?.function?.parameters?.properties?.[key];
    for (const [tool, key] of [['browser_act', 'ref'], ['browser_act', 'from_ref'], ['browser_act', 'to_ref'], ['browser_click', 'ref'], ['browser_fill', 'ref'], ['browser_click_and_download', 'ref'], ['browser_drag', 'from_ref'], ['browser_drag', 'to_ref'], ['browser_upload_file', 'ref']]) {
      assert.equal(prop(tool, key)?.type, 'integer', `${tool}.${key} type`);
      assert.equal(prop(tool, key)?.minimum, 1, `${tool}.${key} minimum`);
    }
    const from = requests.length;
    for (const ref of [1.5, '1', '@1', 0, -2]) {
      assert.match(await run('browser_click', { ref }), /^ERROR: UNSUPPORTED FORM: ref must be a whole number/, `handler ${JSON.stringify(ref)}`);
      assert.match(await run('browser_drag', { from_ref: ref, to_ref: 5 }), /^ERROR: UNSUPPORTED FORM: from_ref must be a whole number/);
      assert.match(await run('browser_click_and_download', { ref }), /^ERROR: UNSUPPORTED FORM: ref must be a whole number/);
      assert.match(await inhouseActions.browserClickInHouse(SID, { ref: ref as any }, { observe: 'none' }), /UNSUPPORTED FORM/, `executor ${JSON.stringify(ref)}`);
    }
    assert.deepEqual(routesOf(from).filter((r) => INPUT_ROUTES.has(r)), [], 'nothing reached the desktop app');
    assert.match(String(sessionsMod.buildInAppDispatchExpectation(SID, [1.5]).error), /not a whole number/, 'gateway RPC binding');
    assert.match(String(sessionsMod.buildInAppDispatchExpectation(SID, ['1']).error), /not a whole number/);
    assert.equal(sessionsMod.getBrowserRefLabel(SID, 1.5 as any), '', 'no floor to @1');
    // Electron: the RPC boundary and the dispatch check refuse, never skip.
    const refError = electronFn<(p: any) => string>('function nativeInputRefError(');
    for (const p of [{ ref: 1.5 }, { ref: '1' }, { from: { ref: 2.5 } }, { to: { ref: 'x' } }]) assert.match(refError(p), /^ref_refused: /, JSON.stringify(p));
    for (const p of [{ ref: 3 }, { ref: 0 }, { selector: '#a' }, { from: { x: 1, y: 2 }, to: { ref: 4 } }]) assert.equal(refError(p), '', JSON.stringify(p));
    const dispatch = electronFn<(e: any, refs: unknown[], at: any) => string>('function nativeDispatchTargetError(');
    for (const refs of [[3.5], ['3'], [3, 4.25]]) assert.match(dispatch(undefined, refs, {}), /not a whole number/, JSON.stringify(refs));
    assert.equal(dispatch(undefined, [], {}), '', 'no ref = selector/coordinate action');
  });

  await check('click-and-download is its own gated operation: needs approval on the Playwright lane, manual in-app, a click grant does not cover it', async () => {
    state.sessions.set('pw-chat', { sessionId: 'pw-chat', lastSnapshot: '[@3] button "Buy and download"\n[@4] button "Export report"', page: { url: () => 'http://127.0.0.1/' } } as any);
    try {
      const out = await run('browser_click_and_download', { ref: 3 }, 'pw-chat');
      assert.match(out, /^ERROR: NEEDS APPROVAL: final-action gate \(final_submit\) on target "button \\?"Buy and download/);
      assert.match(out, /next_tool_name:"browser_click_and_download"/);
      const clickGrant = grant('browser_click', { ref: 3 }, 'pw-chat');
      const wrong = await run('browser_click_and_download', { ref: 3, final_action_approval_id: clickGrant }, 'pw-chat');
      assert.match(wrong, /^ERROR: NEEDS APPROVAL: Final-action approval is for browser_click, not browser_click_and_download/);
      assert.equal(approvals.finalActionGrantState(clickGrant), 'available');
      assert.notEqual(approvals.finalActionOperation('browser_click', {}), approvals.finalActionOperation('browser_click_and_download', {}));
      assert.equal(approvals.finalActionOperation('browser_act', { action: 'click_and_download' }), 'browser:click_and_download');
      // A correct grant is reserved for this one operation (spent or released when it ends).
      const dl = grant('browser_click_and_download', { ref: 3 }, 'pw-chat');
      const g = gate.enforceBrowserRefFinalActionGate({ sessionId: 'pw-chat', toolName: 'browser_click_and_download', args: { ref: 3, final_action_approval_id: dl }, refs: [3], labelForRef: (r) => sessionsMod.getPlaywrightRefLabel('pw-chat', r), backend: 'playwright', opId: 'op_dl_1' });
      assert.ok(g.ok && g.approved && g.reservation, 'reserved');
      assert.equal(approvals.finalActionGrantState(dl), 'reserved');
    } finally { state.sessions.delete('pw-chat'); }
    const from = requests.length;
    assert.match(await run('browser_click_and_download', { ref: 7 }), /^ERROR: BLOCKED \(manual only\): Prometheus stopped at button "Buy and download"/);
    assert.deepEqual(routesOf(from).filter((r) => INPUT_ROUTES.has(r)), [], 'no click-download request');
  });

  await check('two concurrent uses of one grant: exactly one wins', async () => {
    await publish();
    const id = grant('browser_press_key', { key: 'Enter' });
    inputMode = 'slow';
    const from = requests.length;
    const [a, b] = await Promise.all([
      run('browser_press_key', { key: 'Enter', final_action_approval_id: id, observe: 'none' }),
      run('browser_press_key', { key: 'Enter', final_action_approval_id: id, observe: 'none' }),
    ]);
    inputMode = 'ok';
    const inputs = requests.slice(from).filter((r) => r.route === 'input');
    assert.equal(inputs.length, 1, `exactly one input reached the desktop app: ${a} | ${b}`);
    const winners = [a, b].filter((r) => !r.startsWith('ERROR'));
    assert.equal(winners.length, 1, `${a} | ${b}`);
    // The loser is stopped by the tab's input slot (taken synchronously) or by the grant reservation.
    assert.match([a, b].find((r) => r.startsWith('ERROR')) || '', /NEEDS APPROVAL: Final-action approval is (in use by another action|already used)|STALE \(observe again\): another input on this tab is still running/);
    assert.equal(approvals.finalActionGrantState(id), 'used');
    // The pure reservation is atomic too.
    const id2 = grant('browser_press_key', { key: 'Enter' });
    const r1 = approvals.reserveFinalActionApproval({ sessionId: SID, approvalId: id2, toolName: 'browser_press_key', toolArgs: { key: 'Enter' }, opId: 'op_x1' });
    const r2 = approvals.reserveFinalActionApproval({ sessionId: SID, approvalId: id2, toolName: 'browser_press_key', toolArgs: { key: 'Enter' }, opId: 'op_x2' });
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, false);
  });

  await check('a definitive native refusal releases the grant; the grant then works once', async () => {
    const id = grant('browser_press_key', { key: 'Enter' });
    inputMode = 'refuse';
    const out = await run('browser_press_key', { key: 'Enter', final_action_approval_id: id, observe: 'none' });
    inputMode = 'ok';
    assert.match(out, /^ERROR: STALE \(observe again\): .*Nothing was sent/);
    assert.equal(approvals.finalActionGrantState(id), 'available', 'released after the terminal refusal');
    const sentBefore = requests.filter((r) => r.route === 'input').length;
    // An approved action always returns post-action evidence (a fresh snapshot).
    assert.match(await run('browser_press_key', { key: 'Enter', final_action_approval_id: id, observe: 'none' }), /^Page: Fixture/);
    assert.equal(requests.filter((r) => r.route === 'input').length, sentBefore + 1);
    assert.equal(approvals.finalActionGrantState(id), 'used');
    assert.match(await run('browser_press_key', { key: 'Enter', final_action_approval_id: id, observe: 'none' }), /NEEDS APPROVAL: Final-action approval was already used/);
  });

  await check('a lost reply burns the grant and locks the tab until the old op is terminal, even after a fresh observe', async () => {
    const id = grant('browser_press_key', { key: 'Enter' });
    inputMode = 'reset';
    const lost = await run('browser_press_key', { key: 'Enter', final_action_approval_id: id, observe: 'none' });
    inputMode = 'ok';
    assert.match(lost, /^ERROR: OUTCOME UNKNOWN: the desktop app did not answer the key press/);
    assert.match(lost, /The approval was used up\./);
    assert.equal(approvals.finalActionGrantState(id), 'used');
    const lostOp = [...requests].reverse().find((r) => r.route === 'input')?.body.opId;
    assert.equal(opStates.get(lostOp), 'running');
    await publish(); // a fresh observe does not unlock the tab
    const from = requests.length;
    assert.match(await run('browser_click', { ref: 1, observe: 'none' }), /^ERROR: OUTCOME UNKNOWN: an earlier input on this tab got no reply/);
    assert.match(await run('browser_press_key', { key: 'Tab', observe: 'none' }), /OUTCOME UNKNOWN/);
    assert.deepEqual(routesOf(from).filter((r) => INPUT_ROUTES.has(r)), [], 'no input while the old op may still run');
    opStates.set(lostOp, 'done');
    // Finding 3: terminal is not enough; a snapshot taken after it is (PLAN "Failure and reverse states").
    assert.match(await run('browser_click', { ref: 1, observe: 'none' }), /^ERROR: STALE \(observe again\): an earlier input on this tab finished without a reply/, 'terminal but unobserved: still locked');
    assert.match(await run('browser_press_key', { key: 'Tab', observe: 'none' }), /finished without a reply/);
    assert.deepEqual(routesOf(from).filter((r) => INPUT_ROUTES.has(r)), [], 'still no input');
    await publish(); // the observe after the old op is terminal unlocks the tab
    assert.match(await run('browser_click', { ref: 1, observe: 'none' }), /^Clicked @1/, 'terminal + fresh observe unlocks the tab');
    assert.equal(inapp.inAppTabSlotState(SID, 't1'), '');
  });

  await check('finding 3: the per-tab input slot is taken atomically: two concurrent inputs, exactly one is sent', async () => {
    inputMode = 'slow';
    const from = requests.length;
    const [a, b] = await Promise.all([
      run('browser_click', { ref: 1, observe: 'none' }),
      run('browser_click', { ref: 1, observe: 'none' }),
    ]);
    inputMode = 'ok';
    assert.equal(requests.slice(from).filter((r) => r.route === 'click').length, 1, `${a} | ${b}`);
    assert.equal([a, b].filter((r) => /^Clicked @1/.test(r)).length, 1, `${a} | ${b}`);
    assert.match([a, b].find((r) => r.startsWith('ERROR')) || '', /^ERROR: STALE \(observe again\): another input on this tab is still running\. Nothing new was sent/);
    // A lost op being checked: concurrent callers both stay out while /op-status is asked.
    inputMode = 'reset';
    await run('browser_click', { ref: 1, observe: 'none' });
    inputMode = 'ok';
    const lostOp = [...requests].reverse().find((r) => r.route === 'click')?.body.opId;
    const before = requests.length;
    const send = () => inapp.callInAppInput('input', { sessionId: SID, action: 'key', key: 'Tab' }, { tabId: 't1' }).then(() => 'sent', (e: any) => String(e?.message || e));
    const [c, d] = await Promise.all([send(), send()]);
    assert.match(c, /OUTCOME UNKNOWN: an earlier click on this tab got no reply/);
    assert.match(d, /OUTCOME UNKNOWN: an earlier click on this tab got no reply/);
    assert.equal(requests.slice(before).filter((r) => INPUT_ROUTES.has(r.route)).length, 0);
    assert.equal(requests.slice(before).filter((r) => r.route === 'op-status').length, 1, 'one status check at a time');
    opStates.set(lostOp, 'done');
    assert.match(await run('browser_click', { ref: 1, observe: 'none' }), /finished without a reply/);
    await publish();
    assert.match(await run('browser_click', { ref: 1, observe: 'none' }), /^Clicked @1/);
  });

  await check('finding 9: a valid-JSON reply without the success envelope is a lost reply (tab stays locked, grant burned)', async () => {
    const id = grant('browser_press_key', { key: 'Enter' });
    inputMode = 'envelope';
    const out = await run('browser_press_key', { key: 'Enter', final_action_approval_id: id, observe: 'none' });
    inputMode = 'ok';
    assert.match(out, /^ERROR: OUTCOME UNKNOWN: the desktop app did not answer the key press \(Invalid response from in-house browser \(input\).*missing success result/);
    assert.equal(approvals.finalActionGrantState(id), 'used');
    assert.equal(inapp.inAppTabSlotState(SID, 't1'), 'lost');
    const lostOp = [...requests].reverse().find((r) => r.route === 'input')?.body.opId;
    await publish();
    assert.match(await run('browser_click', { ref: 1, observe: 'none' }), /OUTCOME UNKNOWN: an earlier input on this tab got no reply/);
    opStates.set(lostOp, 'done');
    assert.match(await run('browser_click', { ref: 1, observe: 'none' }), /finished without a reply/);
    await publish();
    assert.match(await run('browser_click', { ref: 1, observe: 'none' }), /^Clicked @1/);
  });

  await check('finding 10: the desktop app\'s real pre-input key refusals release the grant (tab closed, key sequence already active)', async () => {
    // The exact strings electron/main.js throws before any key event is dispatched.
    assert.ok(mainSrc.includes("throw new Error('Browser tab does not belong to this session.');"));
    assert.ok(mainSrc.includes("throw new Error('Browser tab already has an active input sequence.');"));
    for (const mode of ['tab-gone', 'key-busy'] as const) {
      const id = grant('browser_press_key', { key: 'Enter' });
      inputMode = mode;
      const out = await run('browser_press_key', { key: 'Enter', final_action_approval_id: id, observe: 'none' });
      inputMode = 'ok';
      assert.match(out, /^ERROR: STALE \(observe again\): Browser tab (does not belong to this session|already has an active input sequence)\. Nothing was sent\./, mode);
      assert.doesNotMatch(out, /approval was used up/);
      assert.equal(approvals.finalActionGrantState(id), 'available', `${mode}: released, not burned`);
      assert.equal(inapp.inAppTabSlotState(SID, 't1'), '', `${mode}: tab not locked`);
    }
    assert.equal(inapp.isDefinitiveInAppRefusal('input', 'Page crashed during input.'), false, 'other errors stay ambiguous');
    assert.equal(inapp.isDefinitiveInAppRefusal('click', 'Browser tab does not belong to this session.'), false, 'only on the route that throws it');
  });

  await check('a reply error (not a definitive refusal) burns the grant: input may have happened', async () => {
    const id = grant('browser_press_key', { key: 'Enter' });
    inputMode = 'error';
    const out = await run('browser_press_key', { key: 'Enter', final_action_approval_id: id, observe: 'none' });
    inputMode = 'ok';
    assert.match(out, /^ERROR: In-house browser key press failed: Page crashed during input\. The approval was used up\./);
    assert.equal(approvals.finalActionGrantState(id), 'used');
  });

  await check('no dialog is armed on a refused action; an allowed action carries its answer on its own op', async () => {
    const from = requests.length;
    const refused = await run('browser_click', { ref: 2, dialog: 'accept' });
    assert.match(refused, /BLOCKED \(manual only\)/);
    assert.deepEqual(routesOf(from), [], 'nothing at all was sent (no dialog-arm, no input)');
    const ok = await run('browser_click', { ref: 1, dialog: 'accept', observe: 'none' });
    assert.match(ok, /^Clicked @1/);
    const click = requests.slice(from).find((r) => r.route === 'click');
    assert.deepEqual(click?.body.dialog, { accept: true });
    assert.ok(click?.body.opId, 'answer is tied to the op id');
    assert.equal(requests.some((r) => r.route === 'dialog-arm'), false, 'the old pre-gate dialog-arm RPC is never used');
    // Electron reserves it inside the op and clears it (awaited) on every exit before the op is marked done.
    const op = mainSrc.slice(mainSrc.indexOf('async function runNativeOperation('), mainSrc.indexOf('async function routeNativeBrowserRpc('));
    assert.match(op, /dialogScope = nativeOperationDialogs\.reserve\(payload\);/);
    assert.match(op, /\} finally \{\s+await settleNativeOperationInputs\(payload\);\s+try \{ await clearNativeOperationDialog\(dialogScope\); \} finally \{ nativeOperationGate\.end\(payload\.opId\); \}/);
    // A peer without scoped dialogs gets no answer at all (default answers), with a note.
    resetCaps({ finalAction: { ...FULL_CAPS.finalAction, scopedDialogs: false } });
    const noted = await run('browser_click', { ref: 1, dialog: 'accept', observe: 'none' });
    resetCaps(FULL_CAPS);
    assert.match(noted, /dialog\/dialog_text were not applied/);
    assert.equal(requests.filter((r) => r.route === 'click').at(-1)?.body.dialog, undefined);
  });

  await check('finding 5 / #1116: Electron arms a dialog answer main-side only, after provisioning (attested bridge, re-checked guards), owned by one op per tab, cleared only by its own identity', async () => {
    const make = electronFn<(o: any) => any>('function createNativeOperationDialogs(');
    const calls: string[] = [];
    const meta: any = { docSeq: 1 };
    const wc = { isDestroyed: () => false, executeJavaScript: async (code: string) => { calls.push(code); } };
    let tab: any = { wc, meta };
    let attestResult: 'ok' | 'fail' = 'ok';
    let onAttest: () => void = () => {};
    let attests = 0;
    const doc = () => ({ d: meta.docSeq });
    const dialogs = make({
      resolveTab: () => tab,
      // Attests the document it probed; onAttest simulates a change landing right after the probe.
      attest: async () => { attests += 1; const probed = doc(); onAttest(); return attestResult === 'ok' ? probed : null; },
      documentOf: doc,
      sameDocument: (a: any, b: any) => !!a && !!b && a.d === b.d,
    });
    // Success: reserve arms nothing; provisioning attests; activation sets the main-side grant only.
    const a = dialogs.reserve({ opId: 'op_a', dialog: { accept: true, text: 'yes' } });
    assert.equal(meta.dialogArm, undefined);
    assert.equal(meta.dialogOwner, 'op_a');
    assert.throws(() => dialogs.reserve({ opId: 'op_b', dialog: { accept: false } }), /^Error: op_refused: another action on this tab still holds a page-dialog answer/);
    assert.equal(dialogs.reserve({ opId: 'op_c' }), null, 'an op without a dialog answer is unaffected');
    await dialogs.provision(a);
    assert.equal(attests, 1);
    assert.equal(meta.dialogArm, undefined, 'provisioning arms nothing');
    assert.equal(dialogs.activate(a), true);
    assert.equal(dialogs.activate(a), false, 'one-shot');
    assert.deepEqual({ opId: meta.dialogArm?.opId, accept: meta.dialogArm?.accept, text: meta.dialogArm?.text }, { opId: 'op_a', accept: true, text: 'yes' });
    assert.deepEqual(calls, [], 'no answer copy is written into the page');
    // Stale clear: a forged/other-op scope holding the same grant object cannot clear it.
    await dialogs.clear({ opId: 'op_b', wc, meta, armed: meta.dialogArm });
    assert.equal(meta.dialogArm?.opId, 'op_a');
    assert.equal(meta.dialogOwner, 'op_a');
    await dialogs.clear(a);
    assert.equal(meta.dialogArm, null);
    assert.equal(meta.dialogOwner, null);
    // Stale clear: an op whose grant was consumed must not clear a newer grant (a manual /dialog arm).
    const b = dialogs.reserve({ opId: 'op_b', dialog: { accept: false } });
    await dialogs.arm(b);
    assert.equal(attests, 1, 'a dismiss answer needs no bridge attestation');
    assert.equal(meta.dialogArm?.opId, 'op_b');
    const manual = { opId: null, accept: true, text: 'manual', expiresAt: Date.now() + 60_000 };
    meta.dialogArm = manual; // the dialog used op_b's grant; then a manual arm landed
    await dialogs.clear(b);
    assert.equal(meta.dialogArm, manual, 'a stale op clear leaves the manual arm alone');
    assert.equal(meta.dialogOwner, null);
    meta.dialogArm = null;
    // Failure: the bridge does not attest -> refused before any input, the answer text never in the error, nothing armed.
    attestResult = 'fail';
    const c = dialogs.reserve({ opId: 'op_c', dialog: { accept: true, text: 'hunter2-secret' } });
    await assert.rejects(dialogs.provision(c), (e: any) => /^op_refused: .*No input was sent/.test(e.message) && !e.message.includes('hunter2'));
    assert.throws(() => dialogs.activate(c), /not prepared/, 'an unprovisioned answer is never activated');
    assert.equal(meta.dialogArm, null);
    await dialogs.clear(c);
    assert.equal(meta.dialogOwner, null);
    // Guards re-checked after provisioning: the document or the tab changing during attestation refuses.
    attestResult = 'ok';
    const d = dialogs.reserve({ opId: 'op_d', dialog: { accept: true, text: 'x' } });
    onAttest = () => { meta.docSeq += 1; };
    await assert.rejects(dialogs.provision(d), /^Error: op_refused: the page changed while the dialog answer was prepared/);
    onAttest = () => { tab = { wc: {}, meta }; };
    await assert.rejects(dialogs.provision(d), /^Error: op_refused: the tab changed while the dialog answer was prepared/);
    tab = { wc, meta };
    onAttest = () => {};
    // The document changing between provisioning and the press refuses at activation (before the press).
    await dialogs.provision(d);
    meta.docSeq += 1;
    assert.throws(() => dialogs.activate(d), /^Error: op_refused: the page changed before the press/);
    assert.equal(meta.dialogArm, null);
    await dialogs.clear(d);
    // Source order: click provisions after assertNativeDispatchTarget and activates only as the click dispatches; drag arms after its check.
    const click = mainSrc.slice(mainSrc.indexOf('async function clickNativeBrowserSurface('), mainSrc.indexOf('async function fillNativeBrowserSurface('));
    const ci = (s: string) => click.indexOf(s);
    assert.ok(ci('await assertNativeDispatchTarget(') > 0 && ci('await assertNativeDispatchTarget(') < ci('await prepareNativeOperationDialog(payload)') && ci('await prepareNativeOperationDialog(payload)') < ci('clickNativeAt('), 'click: check, provision, then click');
    assert.ok(ci('dialog.activate') > ci('clickNativeAt('), 'click: the answer is activated only as the click dispatches');
    assert.doesNotMatch(click, /await armNativeOperationDialog\(/, 'click: never arms before dispatch');
    const press = mainSrc.slice(mainSrc.indexOf('async function sendNativeMouseClick('), mainSrc.indexOf('async function captureNativeBrowserFrame('));
    assert.ok(press.indexOf('if (activate) activate();') > 0 && press.indexOf('if (activate) activate();') < press.indexOf('pressed = true;'), 'activation precedes the press flag');
    assert.doesNotMatch(press, /Runtime\.evaluate/, '#1116: the press boundary sends nothing into the page');
    assert.doesNotMatch(mainSrc, /__prometheusPromptAnswer/, '#1116: no page-side answer copy remains');
    const drag = mainSrc.slice(mainSrc.indexOf('async function dragNativeBrowserSurface('));
    const di = (s: string) => drag.indexOf(s);
    assert.ok(di('await assertNativeDispatchTarget(') > 0 && di('await assertNativeDispatchTarget(') < di('await prepareNativeOperationDialog(payload);') && di('await prepareNativeOperationDialog(payload);') < di('dragWithCdp('), 'drag: check, provision, then drag');
    assert.ok(di("beforePress: () => { guard('press'); dialog.activate(); }") > di('dragWithCdp('), 'drag: the answer is activated only at the press boundary, after the pre-press guard');
    assert.doesNotMatch(drag.slice(0, drag.indexOf('async function viewportNativeBrowserSurface(')), /await armNativeOperationDialog\(/, 'drag: never arms before the press');
    const op = mainSrc.slice(mainSrc.indexOf('async function runNativeOperation('), mainSrc.indexOf('async function routeNativeBrowserRpc('));
    assert.match(op, /if \(!NATIVE_SELF_ARMING_ROUTES\.has\(pathName\)\) await armNativeOperationDialog\(payload\);/);
    assert.match(mainSrc, /const NATIVE_SELF_ARMING_ROUTES = new Set\(\['\/click', '\/click-download', '\/drag', '\/input'\]\);/);
    // Manual /dialog stays a separate path: armNativeDialog, not an operation grant.
    assert.match(mainSrc, /case '\/dialog-arm': \{[\s\S]{0,200}armNativeDialog\(wc, nativeViewMeta\(view\), \{ accept: payload\.accept === true, text: payload\.text \}\)/);
  });


  await check('finding 8: click-and-download re-checks the download waiter right before the click; a timeout is OUTCOME UNKNOWN', async () => {
    const click = mainSrc.slice(mainSrc.indexOf('async function clickNativeBrowserSurface('), mainSrc.indexOf('async function fillNativeBrowserSurface('));
    const assertAt = click.indexOf('await assertNativeDispatchTarget(');
    const recheckAt = click.indexOf("if (downloadTabChanged()) throw new Error('Download tab changed before the click.');", assertAt);
    // The waiter is re-checked after the awaited target check, and again at the dispatch itself: that guard is passed into clickNativeAt and runs before the first event.
    const dispatchAt = click.indexOf('() => { if (downloadTabChanged())');
    assert.ok(assertAt > 0 && recheckAt > assertAt && dispatchAt > click.indexOf('clickNativeAt('), 'active() re-checked after the awaited target check and at the dispatch');
    assert.match(click, /const downloadTabChanged = \(\) => !!expectedWC && \(!active\(\) \|\| wc !== expectedWC/);
    // Gateway: a timeout or a closed tab does not prove the click was sent.
    const E = inapp.InAppInputError;
    assert.match(inapp.describeInAppDownloadFailure(new E('Timed out waiting for this tab to finish downloading.', 'reply', 'op_x')), /^ERROR: OUTCOME UNKNOWN: Timed out waiting/);
    assert.match(inapp.describeInAppDownloadFailure(new E('The download tab closed.', 'reply', 'op_x')), /^ERROR: OUTCOME UNKNOWN:/);
    assert.match(inapp.describeInAppDownloadFailure(new E('Download cancelled.', 'reply', 'op_x')), /^ERROR: Click done, no file: Download cancelled\./, 'a download item that started proves the click');
    assert.match(inapp.describeInAppDownloadFailure(new E('Download tab changed before the click.', 'reply', 'op_x')), /^ERROR: STALE \(observe again\): .*No click was sent/);
  });

  await check('a protected drag sends no input (refs or live coordinates); an ordinary drag still runs', async () => {
    const id = grant('browser_drag', { from_ref: 5, to_ref: 2 });
    const from = requests.length;
    assert.match(await run('browser_drag', { from_ref: 5, to_ref: 2, final_action_approval_id: id }), /^ERROR: BLOCKED \(manual only\): Prometheus stopped at button "Send"\. Drag it yourself/);
    assert.equal(approvals.finalActionGrantState(id), 'available');
    assert.match(await run('browser_drag', { from_x: 250, from_y: 15, to_x: 50, to_y: 55 }), /BLOCKED \(manual only\): Prometheus stopped at button "Send"/, 'drop point over Send (live)');
    assert.deepEqual(routesOf(from).filter((r) => INPUT_ROUTES.has(r)), [], 'no drag input');
    assert.match(await run('browser_drag', { from_ref: 5, to_ref: 1, observe: 'none' }), /^Dragged/, 'ordinary drag');
  });

  await check('a ref past the display cutoff can neither act nor request approval', async () => {
    const many = Array.from({ length: 420 }, (_, i) => ({ ref: i + 1, role: 'button', tag: 'button', name: `Option ${i + 1} ${'x'.repeat(360)}`, isInput: false, selector: '', bounds: box(0, 2000 + i * 40) }));
    const text = await publish(many);
    assert.match(text, /\[Element list cut at \d+ of 420/);
    const shownRefs = [...text.matchAll(/^@(\d+) /gm)].map((m) => Number(m[1]));
    const last = Math.max(...shownRefs);
    const firstOmitted = last + 1;
    assert.ok(firstOmitted <= 420);
    const from = requests.length;
    assert.match(await run('browser_click', { ref: firstOmitted }), new RegExp(`STALE \\(observe again\\): Refused: @${firstOmitted} is not in the last browser snapshot rows you were shown`));
    assert.deepEqual(routesOf(from).filter((r) => INPUT_ROUTES.has(r)), []);
    assert.match(inapp.finalActionRequestRefusal(SID, 'browser_click', { ref: firstOmitted }), /^STALE \(observe again\): .*cannot be approved\. No approval was requested\./);
    assert.match(await run('browser_click', { ref: last, observe: 'none' }), /^Clicked @/, 'the last complete row still works');
    // Rows are whole: never a sliced row, and the renderer authorizes exactly what it printed.
    const r = renderInAppSnapshotRows({ title: 'T', url: 'u', elements: many }, 5000);
    assert.equal(r.text.split('\n').filter((l) => l.startsWith('@')).length, r.elements.length);
    await publish();
  });

  await check('the snapshot and frame reads do not run as a user gesture', async () => {
    const snap = mainSrc.slice(mainSrc.indexOf('async function snapshotNativeBrowserSurface('), mainSrc.indexOf('function nativeTargetSelector('));
    assert.match(snap, /wc\.executeJavaScript\(buildNativeSnapshotScript\(\), false\)/);
    assert.doesNotMatch(snap, /executeJavaScript\([^)]*,\s*true\)/);
    const frames = createRequire(path.join(repoRoot, 'package.json'))('./electron/native-browser-frames.js');
    let flag: unknown = 'unset';
    await frames.runInFrame({ executeJavaScript: (_code: string, gesture: unknown) => { flag = gesture; return Promise.resolve(1); } }, '1');
    assert.equal(flag, false, 'runInFrame passes userGesture false');
  });

  await check('a desktop app without the capability gets manual-only for approved input; ordinary clicks still work', async () => {
    resetCaps(null);
    try {
      const id = grant('browser_press_key', { key: 'Enter' });
      const from = requests.length;
      const out = await run('browser_press_key', { key: 'Enter', final_action_approval_id: id, observe: 'none' });
      assert.match(out, /^ERROR: BLOCKED \(manual only\): this desktop app version cannot run approved in-app browser actions safely/);
      assert.equal(requests.slice(from).filter((r) => r.route === 'input').length, 0, 'never a legacy dispatch');
      assert.equal(approvals.finalActionGrantState(id), 'available');
      assert.match(await run('browser_click', { ref: 2 }), /BLOCKED \(manual only\)/, 'protected click still manual');
      assert.match(await run('browser_click', { ref: 1, observe: 'none' }), /^Clicked @1/);
      assert.equal(requests.filter((r) => r.route === 'click').at(-1)?.body.opId, undefined, 'old peer: no op id sent');
    } finally { resetCaps(FULL_CAPS); }
  });

  // --- grants -------------------------------------------------------------------------------
  await check('an empty or legacy scope never matches; the target is evaluated before the grant (a mismatch spends nothing)', async () => {
    const empty = grant('browser_click', undefined);
    const c = approvals.checkFinalActionApproval({ sessionId: SID, approvalId: empty, toolName: 'browser_click', toolArgs: { ref: 1 } });
    assert.equal(c.ok, false);
    assert.equal(!c.ok && c.code, 'scope');
    const nameless = grant('', { ref: 1 });
    assert.equal(approvals.checkFinalActionApproval({ sessionId: SID, approvalId: nameless, toolName: 'browser_click', toolArgs: { ref: 1 } }).ok, false);
    assert.equal(approvals.consumeFinalActionApproval({ sessionId: SID, approvalId: empty, toolName: 'browser_click', toolArgs: {} }).ok, false);
    state.sessions.set('pw-chat-2', { sessionId: 'pw-chat-2', lastSnapshot: '[@3] button "Send"\n[@4] link "Docs"' } as any);
    try {
      const id = grant('browser_click', { ref: 3 }, 'pw-chat-2');
      const mismatch = gate.enforceBrowserRefFinalActionGate({ sessionId: 'pw-chat-2', toolName: 'browser_click', args: { ref: 4, final_action_approval_id: id }, refs: [4], labelForRef: (r) => sessionsMod.getPlaywrightRefLabel('pw-chat-2', r), backend: 'playwright', opId: 'op_m1' });
      assert.equal(mismatch.ok, false);
      assert.equal(approvals.finalActionGrantState(id), 'available', 'nothing spent');
      const unresolved = gate.enforceBrowserRefFinalActionGate({ sessionId: 'pw-chat-2', toolName: 'browser_click', args: { ref: 9, final_action_approval_id: id }, refs: [9], labelForRef: (r) => sessionsMod.getPlaywrightRefLabel('pw-chat-2', r), backend: 'playwright', opId: 'op_m2' });
      assert.match(!unresolved.ok ? unresolved.message : '', /^STALE \(observe again\)/);
      assert.equal(approvals.finalActionGrantState(id), 'available');
      const used = gate.enforceBrowserRefFinalActionGate({ sessionId: 'pw-chat-2', toolName: 'browser_click', args: { ref: 3, final_action_approval_id: id }, refs: [3], labelForRef: (r) => sessionsMod.getPlaywrightRefLabel('pw-chat-2', r), backend: 'playwright', opId: 'op_m3' });
      assert.ok(used.ok && used.reservation);
      if (used.ok) {
        gate.settleFinalActionReservation(used.reservation, 'ERROR: STALE (observe again): x');
        assert.equal(approvals.finalActionGrantState(id), 'available', 'a pre-press refusal releases');
        const again = gate.enforceBrowserRefFinalActionGate({ sessionId: 'pw-chat-2', toolName: 'browser_click', args: { ref: 3, final_action_approval_id: id }, refs: [3], labelForRef: (r) => sessionsMod.getPlaywrightRefLabel('pw-chat-2', r), backend: 'playwright', opId: 'op_m4' });
        assert.ok(again.ok);
        if (again.ok) gate.settleFinalActionReservation(again.reservation, 'Clicked @3 (button: "Send")');
        assert.equal(approvals.finalActionGrantState(id), 'used', 'a press burns');
      }
    } finally { state.sessions.delete('pw-chat-2'); }
  });

  await check('request_final_action_approval: same checks for human cards and goal-policy grants', async () => {
    assert.match(inapp.finalActionRequestRefusal(SID, 'browser_click', {}), /^UNSUPPORTED FORM: This approval does not name its target/);
    assert.match(inapp.finalActionRequestRefusal(SID, '', { ref: 1 }), /does not name the tool/);
    assert.match(inapp.finalActionRequestRefusal(SID, 'browser_click', { ref: '1' }), /^UNSUPPORTED FORM: next_tool_args\.ref must be a whole number.*No approval was requested\./);
    assert.match(inapp.finalActionRequestRefusal(SID, 'browser_click', { ref: 2 }), /^BLOCKED \(manual only\): Prometheus stopped at button "Send".*No approval was requested\./);
    assert.match(inapp.finalActionRequestRefusal(SID, 'browser_click_and_download', { ref: 7 }), /BLOCKED \(manual only\)/);
    assert.equal(inapp.finalActionRequestRefusal(SID, 'browser_press_key', { key: 'Enter' }), '');
    assert.equal(inapp.finalActionRequestRefusal('no-browser', 'desktop_click', { x: 1, y: 2 }), '');
    const src = fs.readFileSync(path.join(repoRoot, 'src/gateway/agents-runtime/handlers/default-tools.ts'), 'utf8');
    const block = src.slice(src.indexOf("if (name === 'request_final_action_approval') {"));
    const refusalAt = block.indexOf('finalActionRequestRefusal(');
    assert.ok(refusalAt > 0 && refusalAt < block.indexOf('isGoalAutonomousApprovalBypass') && refusalAt < block.indexOf('approvalQueue.create('), 'checked before the goal-policy grant and the card');
  });

  await check('finding 6: a grant must name its operation\'s target, and the call must match every action-defining argument', async () => {
    // A modifier alone names no control.
    assert.match(approvals.finalActionScopeError('browser_click', { button: 'left' }), /does not name the control/);
    assert.match(inapp.finalActionRequestRefusal(SID, 'browser_click', { button: 'left' }), /^UNSUPPORTED FORM: This approval does not name the control/);
    assert.match(approvals.finalActionScopeError('browser_press_key', { tab_id: 't1' }), /does not name/);
    assert.match(approvals.finalActionScopeError('browser_fill', { ref: 4 }), /field and text/);
    assert.match(approvals.finalActionScopeError('browser_drag', { from_ref: 5 }), /both ends/);
    assert.match(approvals.finalActionScopeError('desktop_click', { button: 'left' }), /does not name its target/);
    assert.equal(approvals.finalActionScopeError('browser_click', { ref: 3 }), '');
    assert.equal(approvals.finalActionScopeError('browser_press_key', { key: 'Enter' }), '');
    assert.equal(approvals.finalActionScopeError('browser_fill', { ref: 4, text: '' }), '', 'clearing a field names its text');
    state.sessions.set('pw-chat-3', { sessionId: 'pw-chat-3', lastSnapshot: '[@3] button "Send"' } as any);
    try {
      // The reported case: a {button:"left"} grant on a protected Playwright left click. Refused, nothing spent.
      const loose = grant('browser_click', { button: 'left' }, 'pw-chat-3');
      const r = gate.enforceBrowserRefFinalActionGate({ sessionId: 'pw-chat-3', toolName: 'browser_click', args: { ref: 3, button: 'left', final_action_approval_id: loose }, refs: [3], labelForRef: (x) => sessionsMod.getPlaywrightRefLabel('pw-chat-3', x), backend: 'playwright', opId: 'op_f6a' });
      assert.equal(r.ok, false);
      assert.match(!r.ok ? r.message : '', /^NEEDS APPROVAL: This approval does not name the control/);
      assert.equal(approvals.finalActionGrantState(loose), 'available');
      // A call that adds an argument the grant does not carry does not match.
      const exact = grant('browser_click', { ref: 3 }, 'pw-chat-3');
      const extra = approvals.checkFinalActionApproval({ sessionId: 'pw-chat-3', approvalId: exact, toolName: 'browser_click', toolArgs: { ref: 3, selector: '#other' } });
      assert.equal(extra.ok, false);
      assert.match(!extra.ok ? extra.message : '', /selector differs from the approved call/);
      assert.equal(approvals.checkFinalActionApproval({ sessionId: 'pw-chat-3', approvalId: exact, toolName: 'browser_click', toolArgs: { ref: 3, button: 'right' } }).ok, false, 'a right click is not the approved click');
      assert.equal(approvals.checkFinalActionApproval({ sessionId: 'pw-chat-3', approvalId: exact, toolName: 'browser_click', toolArgs: { ref: 3, dialog: 'accept' } }).ok, false, 'a dialog answer is part of the action');
      assert.equal(approvals.checkFinalActionApproval({ sessionId: 'pw-chat-3', approvalId: exact, toolName: 'browser_click', toolArgs: { ref: 3, observe: 'none', final_action_approval_id: exact } }).ok, true, 'observation options are not');
      assert.equal(approvals.checkFinalActionApproval({ sessionId: 'pw-chat-3', approvalId: exact, toolName: 'browser_act', toolArgs: { action: 'click', ref: 3 } }).ok, true, 'the wrapper action is the same operation');
    } finally { state.sessions.delete('pw-chat-3'); }
    const key = grant('browser_press_key', { key: 'Enter' });
    assert.equal(approvals.checkFinalActionApproval({ sessionId: SID, approvalId: key, toolName: 'browser_press_key', toolArgs: { key: 'Enter', tab_id: 't9' } }).ok, false, 'another tab is another action');
    assert.equal(approvals.checkFinalActionApproval({ sessionId: SID, approvalId: key, toolName: 'browser_press_key', toolArgs: { key: 'Enter' } }).ok, true);
  });

  await check('finding 7: every in-app ref must be in the rows returned to the agent (fill, upload, approval requests); internal reads publish nothing', async () => {
    const many = Array.from({ length: 420 }, (_, i) => ({ ref: i + 1, role: 'textbox', tag: 'input', name: `Field ${i + 1} ${'x'.repeat(360)}`, isInput: true, selector: '', bounds: box(0, 2000 + i * 40) }));
    const text = await publish(many);
    const shown = [...text.matchAll(/^@(\d+) /gm)].map((m) => Number(m[1]));
    const omitted = Math.max(...shown) + 1;
    const from = requests.length;
    assert.match(await run('browser_fill', { ref: omitted, text: 'hi' }), new RegExp(`^ERROR: STALE \\(observe again\\): @${omitted} is not in the browser snapshot rows you were shown`));
    assert.match(await inhouseActions.browserUploadFileInHouse(SID, { ref: omitted }, [path.join(tmp, 'a.txt')]), /^ERROR: STALE \(observe again\): @\d+ is not in the browser snapshot rows/);
    assert.deepEqual(routesOf(from).filter((r) => INPUT_ROUTES.has(r)), [], 'no fill/upload request');
    // request_final_action_approval checks row authority for every in-app browser operation.
    assert.match(inapp.finalActionRequestRefusal(SID, 'browser_fill', { ref: omitted, text: 'hi' }), /^STALE \(observe again\): .*cannot be approved/);
    assert.match(inapp.finalActionRequestRefusal(SID, 'browser_upload_file', { ref: omitted, file_path: 'a.txt' }), /^STALE \(observe again\): .*cannot be approved/);
    assert.equal(inapp.finalActionRequestRefusal(SID, 'browser_fill', { ref: shown[0], text: 'hi' }), '');
    // An internal read (scroll-collect deltas) neither widens nor replaces the published rows.
    const generation = sessionsMod.getInAppSnapshotGeneration(SID);
    snapshotElements = SMALL_ELEMENTS;
    await inhouseActions.browserSnapshotInHouse(SID, { publish: false });
    assert.equal(sessionsMod.getInAppSnapshotGeneration(SID), generation, 'no new publication');
    assert.equal(sessionsMod.getInAppRefTarget(SID, 2)?.name.startsWith('Field 2'), true, 'rows unchanged');
    const tools = fs.readFileSync(path.join(repoRoot, 'src/gateway/browser-tools.ts'), 'utf8');
    const collect = tools.slice(tools.indexOf('let previousSnapshot = includeSnapshots'), tools.indexOf('const isStructuredTweets'));
    assert.equal((collect.match(/browserSnapshotInHouse\(resolved, \{ publish: false \}\)/g) || []).length, 2, 'scroll-collect reads are internal');
    assert.doesNotMatch(collect, /browserSnapshotInHouse\(resolved\)/);
    // A shown ref fills, with only the target used.
    await publish();
    const before = requests.length;
    assert.match(await run('browser_fill', { ref: 4, text: 'hi', observe: 'none' }), /^(?!ERROR)/);
    const fill = requests.slice(before).find((r) => r.route === 'fill');
    assert.equal(fill?.body.ref, 4);
    assert.equal('selector' in (fill?.body || {}), false);
  });

  await check('finding 11: an explicitly supplied empty-string ref is refused at every boundary (never dropped for a selector)', async () => {
    const from = requests.length;
    assert.match(await run('browser_click', { ref: '', selector: '#continue' }), /^ERROR: UNSUPPORTED FORM: ref must be a whole number/);
    assert.match(await run('browser_drag', { from_ref: '', to_ref: 5 }), /^ERROR: UNSUPPORTED FORM: from_ref must be a whole number/);
    assert.match(await run('browser_click_and_download', { ref: '' }), /^ERROR: UNSUPPORTED FORM: ref must be a whole number/);
    assert.match(await run('browser_fill', { ref: '', selector: '#continue', text: 'a' }), /^ERROR: UNSUPPORTED FORM: ref must be a whole number/);
    assert.match(await inhouseActions.browserClickInHouse(SID, { ref: '' as any, selector: '#continue' }, { observe: 'none' }), /UNSUPPORTED FORM/);
    assert.match(await inhouseActions.browserFillInHouse(SID, { ref: '' as any, selector: '#continue' }, 'a', { observe: 'none' }), /UNSUPPORTED FORM/);
    assert.match(await inapp.inAppTargetRefusal(SID, 'browser_click', [{ ref: '' }]), /^UNSUPPORTED FORM: ref must be a whole number/);
    assert.deepEqual(routesOf(from).filter((r) => INPUT_ROUTES.has(r)), [], 'nothing reached the desktop app');
    assert.equal(gate.parseStrictRef('').kind, 'invalid');
    assert.match(String(sessionsMod.buildInAppDispatchExpectation(SID, ['']).error), /not a whole number/);
    assert.match(sessionsMod.inAppRefBindingRefusal(SID, ['']), /not a whole number/);
    assert.match(inapp.finalActionRequestRefusal(SID, 'browser_click', { ref: '', selector: '#continue' }), /^UNSUPPORTED FORM: next_tool_args\.ref must be a whole number/);
    const dispatch = electronFn<(e: any, refs: unknown[], at: any) => string>('function nativeDispatchTargetError(');
    assert.match(dispatch(undefined, [''], {}), /not a whole number/, 'Electron dispatch check');
    const refError = electronFn<(p: any) => string>('function nativeInputRefError(');
    assert.match(refError({ ref: '' }), /^ref_refused: /, 'Electron RPC boundary');
    const assertSrc = mainSrc.slice(mainSrc.indexOf('async function assertNativeDispatchTarget('), mainSrc.indexOf('async function clickNativeBrowserSurface('));
    assert.doesNotMatch(assertSrc, /p\.ref !== ''/, 'an explicit "" ref is not filtered out before the check');
    // A selector click sends no ref sentinel.
    const before = requests.length;
    assert.match(await run('browser_click', { selector: '#continue', observe: 'none' }), /^Clicked #continue/);
    const click = requests.slice(before).find((r) => r.route === 'click');
    assert.equal(click?.body.selector, '#continue');
    assert.equal('ref' in (click?.body || {}), false);
  });

  // --- composite paths and live classification ------------------------------------------------
  await check('the smoke runner and other composite clicks pass the same gate (live classification for selectors)', async () => {
    const from = requests.length;
    const blocked = JSON.parse(await browserTools.browserRunSmokeSteps(SID, [{ click: '#send' }]));
    assert.equal(blocked.ok, false);
    assert.match(String(blocked.results[0].details), /BLOCKED \(manual only\): Prometheus stopped at button "Send"/);
    const unreadable = JSON.parse(await browserTools.browserRunSmokeSteps(SID, [{ click: 'button.primary' }]));
    assert.match(String(unreadable.results[0].details), /UNSUPPORTED FORM: Prometheus could not read what is at selector/);
    assert.match(String(unreadable.results[0].details), /retry the same action/);
    assert.deepEqual(routesOf(from).filter((r) => INPUT_ROUTES.has(r)), [], 'no click for a protected or unreadable selector');
    const ok = JSON.parse(await browserTools.browserRunSmokeSteps(SID, [{ click: '#continue' }]));
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(requests.filter((r) => r.route === 'click').at(-1)?.body.selector, '#continue');
    // Teach replay and other helpers call browserClick, which runs the in-app gate itself.
    assert.match(await browserTools.browserClick(SID, { ref: 2 }, { observe: 'none' }), /BLOCKED \(manual only\)/);
    const helper = fs.readFileSync(path.join(repoRoot, 'src/gateway/browser/inhouse-actions.ts'), 'utf8');
    const clickFn = helper.slice(helper.indexOf('export async function browserClickInHouse('), helper.indexOf('export async function browserFillInHouse('));
    assert.ok(clickFn.indexOf('inAppTargetRefusal(') > 0 && clickFn.indexOf('inAppTargetRefusal(') < clickFn.indexOf("callInAppInput('click'"), 'gate before input in the executor');
  });

  await check('coordinate clicks are classified live by what is under the point (not identity-bound)', async () => {
    const from = requests.length;
    assert.match(await run('browser_vision_click', { x: 50, y: 55 }), /BLOCKED \(manual only\): Prometheus stopped at button "Send"/);
    assert.equal(requests.slice(from).filter((r) => r.route === 'input').length, 0);
    assert.match(await run('browser_vision_click', { x: 50, y: 15, observe: 'none' }), /^Vision-clicked \(50, 15\)/);
    // An incomplete read (page over the element cap) with nothing under the point is unreadable: refused.
    const crowded = Array.from({ length: 240 }, (_, i) => ({ ref: i + 1, role: 'a', tag: 'a', name: `Link ${i}`, isInput: false, selector: '', bounds: box(0, 5000 + i * 40) }));
    snapshotElements = crowded;
    const before = requests.length;
    assert.match(await run('browser_vision_click', { x: 500, y: 500 }), /UNSUPPORTED FORM: Prometheus could not read what is at \(500, 500\)/);
    snapshotElements = SMALL_ELEMENTS;
    assert.equal(requests.slice(before).filter((r) => r.route === 'input').length, 0);
  });

  await check('#1088: a failed frame scan (framesScanned null) is unknown coverage, never a complete read', async () => {
    // The producer reports null (not 0) when collectNativeFrameElements throws; an empty point must stay unreadable.
    snapshotElements = SMALL_ELEMENTS;
    snapshotFacts = { ...FULL_READ, framesScanned: null, frameScanFailed: true };
    assert.match(await run('browser_vision_click', { x: 500, y: 500 }), /^ERROR: UNSUPPORTED FORM: Prometheus could not read what is at \(500, 500\)/);
    // Restoring a real zero (a genuinely empty frame set) makes the same empty point trustworthy again.
    snapshotFacts = { ...FULL_READ, framesScanned: 0 };
    assert.doesNotMatch(await run('browser_vision_click', { x: 500, y: 500 }), /UNSUPPORTED FORM: Prometheus could not read what is at \(500, 500\)/, 'a real zero frame count is still trusted');
  });

  await check('finding 1: an empty point is trusted only when the read is complete (no child frame scanned, no frame rows)', async () => {
    const before = requests.length;
    // Same empty point (500, 500), but a child frame was scanned: its scan may have failed or hit its own limit.
    snapshotFacts = { ...FULL_READ, framesScanned: 1 };
    assert.match(await run('browser_vision_click', { x: 500, y: 500 }), /^ERROR: UNSUPPORTED FORM: Prometheus could not read what is at \(500, 500\)/);
    // Frame rows at their limit (and a scan count) elsewhere on the page: still unreadable.
    snapshotFacts = { ...FULL_READ, framesScanned: 1 };
    snapshotElements = [...SMALL_ELEMENTS, ...Array.from({ length: 120 }, (_, i) => ({ ref: 8 + i, role: 'a', tag: 'a', name: `Ad ${i}`, isInput: false, selector: '', frame: 'ads.example', bounds: box(900, 5000 + i * 40) }))];
    // (Round 2: coverage is checked before any hit, so the ordinary start (250, 15) is already unreadable here.)
    assert.match(await run('browser_drag', { from_x: 250, from_y: 15, to_x: 500, to_y: 500 }), /UNSUPPORTED FORM: Prometheus could not read what is at \(250, 15\)/, 'drag ends too');
    assert.match(await run('browser_drag', { from_x: 500, from_y: 500, to_x: 250, to_y: 15 }), /UNSUPPORTED FORM: Prometheus could not read what is at \(500, 500\)/, 'drag empty end');
    // A read without the completeness facts (older peer / unknown) is not trusted either.
    snapshotElements = SMALL_ELEMENTS;
    snapshotFacts = { viewportWidth: 1280, viewportHeight: 800 };
    assert.match(await run('browser_vision_click', { x: 500, y: 500 }), /could not read what is at \(500, 500\)/);
    snapshotFacts = FULL_READ;
    assert.equal(requests.slice(before).filter((r) => INPUT_ROUTES.has(r.route)).length, 0, 'no input');
    // The complete read: the empty point is ordinary.
    assert.match(await run('browser_vision_click', { x: 500, y: 500, observe: 'none' }), /^Vision-clicked \(500, 500\)/);
  });

  await check('finding 2: in-app coordinates must be finite, non-negative and inside the viewport (classified point = dispatched point)', async () => {
    const before = requests.length;
    // Electron clamps a negative x/y to 0: classifying (-30, 55) would check a different point than the one pressed.
    for (const [x, y] of [[-30, 55], [50, -1], [1280, 10], [10, 800], [5000, 5000]] as const) {
      assert.match(await run('browser_vision_click', { x, y }), /^ERROR: UNSUPPORTED FORM: (coordinates must be finite, non-negative|\(-?\d+, -?\d+\) is outside the page's visible area)/, `${x},${y}`);
    }
    assert.match(await run('browser_vision_click', { x: 'abc', y: 10 } as any), /^ERROR: x and y must be valid numbers/, 'never coerced to 0');
    assert.match(await run('browser_drag', { from_x: 250, from_y: 15, to_x: -50, to_y: 55 }), /^ERROR: UNSUPPORTED FORM: coordinates must be finite, non-negative/, 'drag end');
    assert.match(await run('browser_drag', { from_x: 250, from_y: 15, to_x: 50, to_y: 9000 }), /outside the page's visible area/, 'drag end off-page');
    assert.match(await inapp.inAppTargetRefusal(SID, 'browser_vision_click', [{ x: Number.NaN, y: 1 }]), /^UNSUPPORTED FORM: coordinates must be finite/);
    assert.equal(requests.slice(before).filter((r) => INPUT_ROUTES.has(r.route)).length, 0, 'no input');
    // Drag ends are sent as the whole pixels that were classified.
    const from = requests.length;
    assert.match(await run('browser_drag', { from_x: 250.4, from_y: 15.2, to_x: 520.6, to_y: 300.4, observe: 'none' }), /^Dragged/);
    const sent = requests.slice(from).find((r) => r.route === 'drag');
    assert.deepEqual([sent?.body.from, sent?.body.to], [{ x: 250, y: 15 }, { x: 521, y: 300 }]);
  });

  // --- outcomes and the Electron op gate --------------------------------------------------------
  await check('six distinct outcomes, none suggesting the gate be turned off', async () => {
    const lines = (['blocked', 'needs_approval', 'stale', 'unsupported', 'unknown'] as const).map((o) => gate.finalActionOutcomeLine(o, 'x'));
    assert.deepEqual(lines.map((l) => l.split(':')[0]), ['BLOCKED (manual only)', 'NEEDS APPROVAL', 'STALE (observe again)', 'UNSUPPORTED FORM', 'OUTCOME UNKNOWN']);
    for (const src of ['src/gateway/final-action-gate.ts', 'src/gateway/browser/inapp-final-action.ts']) {
      const text = fs.readFileSync(path.join(repoRoot, src), 'utf8');
      assert.doesNotMatch(text.replace(/^\s*(\/\/|\*|\/\*\*).*$/gm, ''), /final_action_gate\s*=\s*"?off|turn (the )?(final-action )?gate off|disable the (final-action )?gate/i, src);
    }
  });

  await check('Electron accepts an op id at most once, fences unseen ids, and reports status', async () => {
    const make = electronFn<(o?: any) => any>('function createNativeOperationGate(');
    const g = make();
    const opId = (seq: number, tail = '11111111-2222-4333-8444-555555555555') => `op_${seq}-${tail}`;
    const id = opId(1_796_000_000_001);
    g.begin(id);
    assert.equal(g.status(id).state, 'running');
    assert.throws(() => g.begin(id), /^Error: op_refused: this operation id was already used/);
    g.end(id);
    assert.equal(g.status(id).state, 'done');
    assert.throws(() => g.begin(id), /op_refused/, 'still once after it finished');
    const late = opId(1_796_000_000_002);
    assert.equal(g.status(late).state, 'unseen');
    assert.throws(() => g.begin(late), /op_refused/, 'a fenced id cannot start later');
    for (const bad of ['not-an-op', 'op_12345678-aaaa', 'op_abc-11111111-2222-4333-8444-555555555555', `${opId(5)}x`]) assert.throws(() => g.begin(bad), /malformed/, bad);
  });

  await check('finding 4: an op id evicted from the bounded gate is never accepted again (eviction watermark)', async () => {
    const make = electronFn<(o?: any) => any>('function createNativeOperationGate(');
    const g = make({ max: 2 });
    const opId = (seq: number, tail = '11111111-2222-4333-8444-555555555555') => `op_${seq}-${tail}`;
    const [a, b, c] = [opId(1000), opId(1001), opId(1002)];
    for (const id of [a, b, c]) { g.begin(id); g.end(id); }
    // a was evicted to keep the gate bounded; it stays refused.
    assert.throws(() => g.begin(a), /^Error: op_refused: this operation id was already used/, 'evicted done id');
    assert.equal(g.status(a).state, 'unseen', 'an evicted id reports as fenced (finished for the gateway)');
    assert.throws(() => g.begin(opId(999, 'aaaaaaaa-2222-4333-8444-555555555555')), /op_refused/, 'any id at or below the watermark');
    // Fenced ids are evicted under the same rule.
    const fenced = opId(1003);
    assert.equal(g.status(fenced).state, 'unseen');
    for (const id of [opId(1004), opId(1005), opId(1006)]) { g.begin(id); g.end(id); }
    assert.throws(() => g.begin(fenced), /op_refused/, 'evicted fenced id');
    g.begin(opId(5000));
    assert.equal(g.status(opId(5000)).state, 'running', 'newer ids still work');
    // Gateway ids are op_<monotonic ms>-<uuid>, strictly increasing even within one millisecond.
    const ids = [inapp.newInAppOperationId(1_796_000_000_000), inapp.newInAppOperationId(1_796_000_000_000), inapp.newInAppOperationId(1)];
    const seqs = ids.map((s) => Number(/^op_(\d+)-/.exec(s)?.[1]));
    assert.ok(seqs[0] < seqs[1] && seqs[1] < seqs[2], seqs.join(','));
    const real = make();
    for (const s of ids) real.begin(s);
  });

  await check('Electron gate wiring: capability, op envelope', async () => {
    const capsSrc = mainSrc.slice(mainSrc.indexOf('const NATIVE_FINAL_ACTION_CAPABILITY'), mainSrc.indexOf('const NATIVE_INPUT_ROUTES'));
    assert.match(capsSrc, /identity: false/, 'PR A desktop app does not advertise identity delivery');
    assert.match(mainSrc, /case '\/capabilities': return \{ finalAction: NATIVE_FINAL_ACTION_CAPABILITY \};/);
    assert.match(mainSrc, /runNativeOperation\(pathName, payload, \(\) => routeNativeBrowserRpc\(pathName, payload\)\)/, 'every RPC passes the op envelope');
  });

  // --- review round 2 (Astra): one check per finding ---------------------------------------------
  const lostClick = async () => {
    inputMode = 'reset';
    await run('browser_click', { ref: 1, observe: 'none' });
    inputMode = 'ok';
    assert.equal(inapp.inAppTabSlotState(SID, 't1'), 'lost');
    return [...requests].reverse().find((r) => r.route === 'click')?.body.opId as string;
  };

  await check('round 2 item 1: frame coverage is checked before an ordinary hit is trusted (framed, unconfirmed or capped reads refuse)', async () => {
    await publish();
    const from = requests.length;
    // An ordinary main-page row (Continue) is under the point, but a child frame was scanned:
    // a protected control in an unread or partly read frame could overlap it.
    snapshotFacts = { ...FULL_READ, framesScanned: 1 };
    assert.match(await run('browser_vision_click', { x: 50, y: 15 }), /^ERROR: UNSUPPORTED FORM: Prometheus could not read what is at \(50, 15\)/);
    // Frame coverage cannot be confirmed (frame read missing): same.
    snapshotFacts = { viewportWidth: 1280, viewportHeight: 800 };
    assert.match(await run('browser_vision_click', { x: 50, y: 15 }), /could not read what is at \(50, 15\)/);
    // Frame rows on the page (scan count 0 does not hide them).
    snapshotFacts = FULL_READ;
    snapshotElements = [...SMALL_ELEMENTS, { ref: 8, role: 'a', tag: 'a', name: 'Ad', isInput: false, selector: '', frame: 'ads.example', bounds: box(900, 700) }];
    const refusedDrag = await run('browser_drag', { from_x: 50, from_y: 15, to_x: 250, to_y: 15 });
    assert.match(refusedDrag, /could not read what is at \(50, 15\)/, 'drag ends too');
    assert.match(refusedDrag, /retry the same action/);
    assert.doesNotMatch(refusedDrag, /action:"click"/);
    // Main page at its element cap, ordinary row under the point.
    snapshotElements = [SMALL_ELEMENTS[0], ...Array.from({ length: 239 }, (_, i) => ({ ref: i + 2, role: 'a', tag: 'a', name: `Link ${i}`, isInput: false, selector: '', bounds: box(0, 5000 + i * 40) }))];
    assert.match(await run('browser_vision_click', { x: 50, y: 15 }), /could not read what is at \(50, 15\)/);
    // A protected hit on an unconfirmed read still gets the manual handoff.
    snapshotElements = SMALL_ELEMENTS;
    snapshotFacts = { ...FULL_READ, framesScanned: 1 };
    assert.match(await run('browser_vision_click', { x: 50, y: 55 }), /BLOCKED \(manual only\): Prometheus stopped at button "Send"/);
    snapshotFacts = FULL_READ;
    assert.deepEqual(routesOf(from).filter((r) => INPUT_ROUTES.has(r)), [], 'no input');
    // A main-frame page with full coverage keeps working (hits and empty points).
    assert.match(await run('browser_vision_click', { x: 50, y: 15, observe: 'none' }), /^Vision-clicked \(50, 15\)/);
    assert.match(await run('browser_vision_click', { x: 500, y: 500, observe: 'none' }), /^Vision-clicked \(500, 500\)/);
  });

  await check('round 2 item 2: browser_vision_type classifies its focus click live, like the vision click', async () => {
    const from = requests.length;
    assert.match(await run('browser_vision_type', { x: 50, y: 55, text: 'hi' }), /^ERROR: BLOCKED \(manual only\): Prometheus stopped at button "Send"/);
    snapshotFacts = { ...FULL_READ, framesScanned: 1 };
    const refusedType = await run('browser_vision_type', { x: 500, y: 500, text: 'hi' });
    assert.match(refusedType, /^ERROR: UNSUPPORTED FORM: Prometheus could not read what is at \(500, 500\)/);
    assert.doesNotMatch(refusedType, /action:"click"/);
    snapshotFacts = FULL_READ;
    assert.match(await run('browser_vision_type', { x: -5, y: 10, text: 'hi' }), /^ERROR: UNSUPPORTED FORM: coordinates must be finite, non-negative/);
    assert.deepEqual(routesOf(from).filter((r) => INPUT_ROUTES.has(r)), [], 'no focus click, no text');
    const before = requests.length;
    assert.match(await run('browser_vision_type', { x: 50, y: 135, text: 'hi', observe: 'none' }), /^Typed at \(50, 135\)/, 'an ordinary field still works');
    assert.deepEqual(requests.slice(before).filter((r) => r.route === 'input').map((r) => r.body.action), ['click', 'text']);
  });

  await check('round 2 item 3: a click-and-download op stays running until its click settles, not when the download waiter does', async () => {
    assert.match(mainSrc, /captureClickedDownload\(wc, payload,\s+active => trackNativeOperationInput\(payload, clickNativeBrowserSurface\(payload, wc, active, p => trackNativeOperationInput\(payload, p\)\)\)\)/, 'the click callback is tracked by the op, and its raw gesture is tracked too');
    const env = electronEnvelope({ wc: { isDestroyed: () => false, executeJavaScript: async () => {} }, meta: {} });
    assert.equal(typeof env.track, 'function', 'the envelope tracks route input');
    let finishClick!: () => void;
    const click = new Promise<void>((r) => { finishClick = r; });
    const opId = inapp.newInAppOperationId();
    const payload = { opId, sessionId: 's', ref: 3 };
    let replied = false;
    // The download waiter times out while the click is still running.
    const reply = env.runNativeOperation('/click-download', payload, async () => {
      env.track(payload, click);
      throw new Error('Timed out waiting for this tab to finish downloading.');
    }).catch((e: any) => e).finally(() => { replied = true; });
    await sleep(30);
    assert.equal(env.gate.status(opId).state, 'running', 'not done while the click can still send input');
    assert.equal(replied, false);
    finishClick();
    assert.match(String((await reply)?.message), /^Timed out waiting/);
    assert.equal(env.gate.status(opId).state, 'done');
    // A cancelled click (it refused itself) also ends the op.
    const op2 = inapp.newInAppOperationId();
    const p2 = { opId: op2, sessionId: 's', ref: 3 };
    await assert.rejects(env.runNativeOperation('/click-download', p2, async () => {
      env.track(p2, Promise.reject(new Error('Download tab changed before the click.')));
      throw new Error('Timed out waiting for this tab to finish downloading.');
    }), /Timed out/);
    assert.equal(env.gate.status(op2).state, 'done');
  });

  await check('round 2 item 4: a download or key op arms its dialog answer only after its last refusal check, and clears it on every exit', async () => {
    const calls: string[] = [];
    const meta: any = {};
    const env = electronEnvelope({ wc: { isDestroyed: () => false, executeJavaScript: async (code: string) => { calls.push(code); } }, meta });
    // A key op refused by its own pre-input check: nothing armed, the slot freed, the op done.
    const opId = inapp.newInAppOperationId();
    await assert.rejects(env.runNativeOperation('/input', { opId, sessionId: 's', action: 'key', key: 'Enter', dialog: { accept: true } }, async () => {
      throw new Error('Browser tab already has an active input sequence.');
    }), /active input sequence/);
    assert.equal(env.attests(), 0, 'a refused key op never provisions its answer');
    assert.equal(meta.dialogArm, undefined);
    assert.equal(meta.dialogOwner, null, 'dialog slot freed');
    assert.equal(env.gate.status(opId).state, 'done');
    // A key op that passed its checks arms through the route (main side only) and is cleared even when it then fails.
    const op2 = inapp.newInAppOperationId();
    const p2: any = { opId: op2, sessionId: 's', action: 'key', key: 'Enter', dialog: { accept: true, text: 'top-secret' } };
    let armedDuringRun: any = null;
    await assert.rejects(env.runNativeOperation('/input', p2, async () => { await env.arm(p2); armedDuringRun = meta.dialogArm; throw new Error('Page crashed during input.'); }), /Page crashed/);
    assert.equal(armedDuringRun?.opId, op2, 'the grant carries its operation identity');
    assert.equal(env.attests(), 1, 'an accept answer is attested before it is armed');
    assert.deepEqual(calls, [], '#1116: no answer copy (or reset) is ever written into the page');
    assert.equal(meta.dialogArm, null);
    // Source order: the key branch arms after its active-sequence refusal; the download click provisions after its last refusal, then re-checks.
    const input = mainSrc.slice(mainSrc.indexOf('async function inputNativeBrowserSurface('), mainSrc.indexOf('async function dragNativeBrowserSurface('));
    const busyAt = input.indexOf("throw new Error('Browser tab already has an active input sequence.');");
    assert.ok(busyAt > 0 && input.indexOf('await armNativeOperationDialog(payload);', busyAt) > busyAt && input.indexOf('await armNativeOperationDialog(payload);', busyAt) < input.indexOf("dbg.sendCommand('Input.dispatchKeyEvent'"), 'key: refusal check, arm, then keys');
    const click = mainSrc.slice(mainSrc.indexOf('async function clickNativeBrowserSurface('), mainSrc.indexOf('async function fillNativeBrowserSurface('));
    const armAt = click.indexOf('await prepareNativeOperationDialog(payload)');
    const preArmCheck = click.lastIndexOf("if (downloadTabChanged()) throw new Error('Download tab changed before the click.');", armAt);
    assert.ok(preArmCheck > 0 && armAt > preArmCheck, 'download: provisioned after its last pre-arm refusal check');
    // The only refusal between provisioning and the click is the post-provisioning guard re-check.
    const between = click.slice(armAt, click.indexOf('clickNativeAt('));
    assert.equal((between.match(/throw /g) || []).length, 1, between);
    assert.match(between, /if \(downloadTabChanged\(\) \|\| requireNativeViewForSession\(sessionId\)\.wc !== wc\) throw new Error\('target_changed: /);
    // The dispatch re-check is passed into clickNativeAt, so it runs before the first event and again before the press.
    assert.ok(click.indexOf('() => { if (downloadTabChanged())') > click.indexOf('clickNativeAt(') && click.indexOf('clickNativeAt(') > armAt, 'dispatch re-check runs after provisioning, before the first event');
  });


  await check('round 2 item 5: a snapshot that started before the lost op was reported done does not unlock the tab', async () => {
    await publish();
    const lostOp = await lostClick();
    snapshotDelayMs = 200;
    const snaps = () => requests.filter((r) => r.route === 'snapshot').length;
    const started = snaps();
    const early = inhouseActions.browserSnapshotInHouse(SID);
    for (let i = 0; i < 100 && snaps() === started; i += 1) await sleep(5);
    // The early snapshot is in flight; now the lost op is reported done.
    opStates.set(lostOp, 'done');
    assert.match(await run('browser_click', { ref: 1, observe: 'none' }), /^ERROR: STALE \(observe again\): an earlier click on this tab finished without a reply/);
    snapshotDelayMs = 0;
    assert.doesNotMatch(await early, /^ERROR/, 'the early snapshot returned (after the op was reported done)');
    const from = requests.length;
    assert.match(await run('browser_click', { ref: 1, observe: 'none' }), /finished without a reply/, 'it started before: still locked');
    assert.deepEqual(routesOf(from).filter((r) => INPUT_ROUTES.has(r)), []);
    await publish();
    assert.match(await run('browser_click', { ref: 1, observe: 'none' }), /^Clicked @1/, 'a snapshot started after it unlocks');
  });

  // #1088: freshness is credited only to the tab Electron names as the captured one, never to whichever tab is active at reply time.
  const waitForSnapshotRequest = async (from: number) => {
    for (let i = 0; i < 400 && !requests.slice(from).some((r) => r.route === 'snapshot'); i++) await sleep(5);
    assert.ok(requests.slice(from).some((r) => r.route === 'snapshot'), 'the snapshot request reached the gateway');
  };
  const resetSnapshotMock = () => { snapshotDelayMs = 0; snapshotReplyTab = undefined; };
  // Re-reads the live session each time: upserts during a snapshot replace the object, so a cached reference goes stale.
  const liveSession = () => new Proxy({} as any, {
    get: (_t, k) => (state.inHouseSessions.get(SID) as any)[k],
    set: (_t, k, v) => { (state.inHouseSessions.get(SID) as any)[k] = v; return true; },
  });
  await check('#1088 a tab switch during an in-flight snapshot never unlocks the other tab; ordinary success unlocks the origin', async () => {
    const sess = liveSession();
    try {
      // t1 holds a lost op that is now reported done; only a fresh snapshot of t1 may unlock it.
      sess.activeTabId = 't1';
      await publish();
      opStates.set(await lostClick(), 'done');
      // A snapshot is requested on t2 (B) and captured there; the user switches to t1 mid-flight.
      sess.activeTabId = 't2';
      snapshotDelayMs = 80;
      const from = requests.length;
      const pending = inhouseActions.browserSnapshotInHouse(SID);
      await waitForSnapshotRequest(from);
      sess.activeTabId = 't1';
      // The reply is B's view and the session moved to t1 before it arrived: refused, nothing credited.
      assert.match(await pending, /^ERROR: In-house browser snapshot is not from the active tab/);
      resetSnapshotMock();
      assert.match(await run('browser_click', { ref: 1, observe: 'none' }), /finished without a reply/, "t1 stays locked: B's snapshot did not credit t1");
      // Control: an ordinary snapshot of t1 with no switch unlocks t1.
      await publish();
      assert.match(await run('browser_click', { ref: 1, observe: 'none' }), /^Clicked @1/, 'ordinary success unlocks the originating tab');
    } finally {
      resetSnapshotMock();
      sess.activeTabId = 't1';
    }
  });

  await check('#1088 switching away and back during an in-flight snapshot never credits the other tab', async () => {
    const sess = liveSession();
    try {
      // t1 holds a lost op that is now reported done; a snapshot captured on t2 must not unlock it.
      sess.activeTabId = 't1';
      await publish();
      opStates.set(await lostClick(), 'done');
      // The snapshot is requested on t2; the user switches to t1 and back to t2 before the reply.
      sess.activeTabId = 't2';
      snapshotDelayMs = 80;
      const from = requests.length;
      const pending = inhouseActions.browserSnapshotInHouse(SID);
      await waitForSnapshotRequest(from);
      sess.activeTabId = 't1';
      await sleep(10);
      sess.activeTabId = 't2';
      assert.doesNotMatch(await pending, /^ERROR/);
      resetSnapshotMock();
      sess.activeTabId = 't1';
      assert.match(await run('browser_click', { ref: 1, observe: 'none' }), /finished without a reply/, "t1 stays locked: a snapshot that left and came back never credited t1");
    } finally {
      resetSnapshotMock();
      sess.activeTabId = 't1';
    }
  });


  await check('#1088 a snapshot that finishes while the session is on another tab is rejected before any cache write, and the mapping stays put', async () => {
    const sess = liveSession();
    try {
      sess.activeTabId = 't1';
      await publish();
      opStates.set(await lostClick(), 'done');
      // Requested on t2 (origin); the user moves to t1 while it is in flight, so the reply reports t2 but the session is on t1.
      sess.activeTabId = 't2';
      snapshotDelayMs = 80;
      const before = { lastSnapshot: sess.lastSnapshot, lastSnapshotAt: sess.lastSnapshotAt, url: sess.url };
      const from = requests.length;
      const pending = inhouseActions.browserSnapshotInHouse(SID);
      await waitForSnapshotRequest(from);
      sess.activeTabId = 't1';
      const out = await pending;
      assert.match(out, /^ERROR: In-house browser snapshot is not from the active tab/, `a reply finished on another tab is refused (got: ${out.slice(0, 200)})`);
      assert.equal(sess.activeTabId, 't1', 'the tab mapping is not rewritten by the rejected reply');
      assert.equal(sess.lastSnapshot, before.lastSnapshot, 'no cached snapshot text from the rejected reply');
      assert.equal(sess.lastSnapshotAt, before.lastSnapshotAt, 'no cache timestamp from the rejected reply');
      assert.equal(sess.url, before.url, 'no URL from the rejected reply');
      resetSnapshotMock();
      assert.match(await run('browser_click', { ref: 1, observe: 'none' }), /finished without a reply/, 't1 stays locked: nothing was credited');
    } finally {
      resetSnapshotMock();
      sess.activeTabId = 't1';
    }
  });

  await check('#1088 a reply from a tab other than the cached active tab, or with no tab identity, fails closed; an explicit true-origin reply unlocks', async () => {
    const sess = liveSession();
    try {
      sess.activeTabId = 't1';
      await publish();
      opStates.set(await lostClick(), 'done');
      for (const reply of ['t2', null] as const) {
        // The cache says t1, but the reply names t2 (stale cache) or names no tab at all.
        snapshotReplyTab = reply;
        assert.match(await inhouseActions.browserSnapshotInHouse(SID), /^ERROR: In-house browser snapshot is not from the active tab/, `refused reply=${reply}`);
        assert.equal(sess.activeTabId, 't1', 'the tab mapping is not moved by a mismatched reply');
        assert.match(await run('browser_click', { ref: 1, observe: 'none' }), /finished without a reply/, `t1 stays locked after reply=${reply}`);
      }
      // Explicit true origin: the reply names t1, the cached active tab.
      snapshotReplyTab = 't1';
      assert.doesNotMatch(await inhouseActions.browserSnapshotInHouse(SID), /^ERROR/);
      resetSnapshotMock();
      assert.match(await run('browser_click', { ref: 1, observe: 'none' }), /^Clicked @1/, 'an explicit true-origin reply unlocks t1');
    } finally {
      resetSnapshotMock();
      sess.activeTabId = 't1';
    }
  });


  await check('a sign-in popup that becomes the active tab is observed after the click, and so is the page behind it when it closes', async () => {
    const sess = liveSession();
    try {
      sess.activeTabId = 't1';
      await publish();
      // Electron moved to the popup; the gateway still believes t1.
      snapshotReplyTab = 't2'; electronTab = 't2';
      const clicked = await run('browser_click', { ref: 1, observe: 'snapshot' });
      assert.match(clicked, /^Clicked @1/, clicked);
      assert.match(clicked, /Page: Fixture/);
      assert.equal(sess.activeTabId, 't2');
      // The popup closed itself: back to t1, by a plain snapshot.
      snapshotReplyTab = 't1'; electronTab = 't1';
      assert.doesNotMatch(await inhouseActions.browserSnapshotInHouse(SID), /^ERROR/);
      assert.equal(sess.activeTabId, 't1');
      // Electron does not confirm the tab the reply names: still refused, after one look and no loop.
      snapshotReplyTab = 't2'; electronTab = 't1';
      const from = requests.length;
      assert.match(await inhouseActions.browserSnapshotInHouse(SID), /^ERROR: In-house browser snapshot is not from the active tab/);
      assert.deepEqual(routesOf(from), ['snapshot', 'state']);
      assert.equal(sess.activeTabId, 't1');
      // A tab that keeps changing is followed once, then refused.
      snapshotReplyTab = 't3'; electronTab = 't3'; sess.activeTabId = 't1';
      const again = requests.length;
      const pending = inhouseActions.browserSnapshotInHouse(SID);
      for (let i = 0; i < 400 && !routesOf(again).includes('state'); i++) await sleep(1);
      snapshotReplyTab = 't4';
      await pending;
      assert.ok(routesOf(again).filter((route) => route === 'snapshot').length <= 2, 'it followed more than once');
    } finally {
      resetSnapshotMock();
      electronTab = undefined;
      sess.activeTabId = 't1';
    }
  });

  await check('round 2 item 6: scroll and scroll-collect wheel input take the per-tab op slot', async () => {
    await publish();
    const lostOp = await lostClick();
    const from = requests.length;
    assert.match(await browserTools.browserScroll(SID, 'down', 1, { observe: 'none' }), /^ERROR: OUTCOME UNKNOWN: an earlier click on this tab got no reply/);
    assert.deepEqual(routesOf(from).filter((r) => INPUT_ROUTES.has(r)), [], 'no wheel while the old op may still run');
    const tools = fs.readFileSync(path.join(repoRoot, 'src/gateway/browser-tools.ts'), 'utf8');
    assert.doesNotMatch(tools, /callInHouseBrowser\('input', \{ sessionId: resolved, action: 'wheel'/, 'no raw wheel RPC left (scroll, scroll-collect, scroll-collect v2)');
    assert.equal((tools.match(/callInAppInput\('input', \{ sessionId: resolved, action: 'wheel'/g) || []).length, 3);
    opStates.set(lostOp, 'done');
    assert.match(await run('browser_click', { ref: 1, observe: 'none' }), /finished without a reply/);
    await publish();
    const before = requests.length;
    assert.match(await browserTools.browserScroll(SID, 'down', 1, { observe: 'none' }), /^Scrolled down/);
    const wheel = requests.slice(before).find((r) => r.route === 'input');
    assert.equal(wheel?.body.action, 'wheel');
    assert.ok(wheel?.body.opId, 'the wheel carries an op id');
  });
}

/**
 * The Electron op envelope (electron/main.js, from the dialog-scope map to
 * routeNativeBrowserRpc) with the real op gate and dialog scopes, against one
 * fake tab. Route bodies are supplied by the test as run().
 */
function electronEnvelope(tab: { wc: any; meta: any }): any {
  const fn = (sig: string) => { const s = mainSrc.indexOf(sig); assert.ok(s >= 0, sig); return mainSrc.slice(s, mainSrc.indexOf('\n}\n', s) + 2); };
  const routes = /const NATIVE_INPUT_ROUTES = new Set\([^)]*\);/.exec(mainSrc)?.[0] || '';
  assert.ok(routes, 'NATIVE_INPUT_ROUTES');
  const start = mainSrc.indexOf('const nativeOperationDialogScopes = new WeakMap();');
  const end = mainSrc.indexOf('async function routeNativeBrowserRpc(');
  assert.ok(start > 0 && end > start, 'op envelope region');
  const body = [
    fn('function createNativeOperationGate('), fn('function createNativeOperationDialogs('), fn('function nativeInputRefError('), routes,
    'const nativeOperationGate = createNativeOperationGate();',
    // Bridge attestation and document identity are mocked: one fixed document, always ready.
    'let attestCount = 0;',
    'const nativeOperationDialogs = createNativeOperationDialogs({ resolveTab: () => tab, attest: async () => { attestCount += 1; return { d: 1 }; }, documentOf: () => ({ d: 1 }), sameDocument: (a, b) => !!a && !!b && a.d === b.d });',
    mainSrc.slice(start, end),
    'return { runNativeOperation, gate: nativeOperationGate, arm: armNativeOperationDialog, attests: () => attestCount, track: typeof trackNativeOperationInput === "function" ? trackNativeOperationInput : null };',
  ].join('\n');
  return new Function('tab', body)(tab);
}

const mainSrc = fs.readFileSync(path.join(repoRoot, 'electron/main.js'), 'utf8');
function electronFn<T>(signature: string): T {
  const start = mainSrc.indexOf(signature);
  assert.ok(start >= 0, `${signature} exists in electron/main.js`);
  const name = signature.replace(/^function\s+/, '').replace(/\($/, '');
  return new Function(`${mainSrc.slice(start, mainSrc.indexOf('\n}\n', start) + 2)}; return ${name};`)() as T;
}

main()
  .catch((error) => { failures.push(`fatal: ${error?.stack || error}`); })
  .finally(() => {
    server.close();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
    if (failures.length) {
      console.error(`final-action gate PR A regression: ${failures.length} failed: ${failures.join('; ')}`);
      process.exit(1);
    }
    console.log(`final-action gate PR A regression: ${passed} passed`);
    process.exit(0);
  });
