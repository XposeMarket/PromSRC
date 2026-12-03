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
let inputMode: 'ok' | 'refuse' | 'reset' | 'slow' | 'error' = 'ok';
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
    if (route === 'snapshot') {
      return reply({ url: 'http://127.0.0.1/fixture.html', title: 'Fixture', snapshot: 'Page: Fixture\n(text)', elements: snapshotElements });
    }
    if (INPUT_ROUTES.has(route)) {
      if (body.opId) {
        if (opStates.has(body.opId)) return reply('op_refused: this operation id was already used. No input was sent.', 500);
        opStates.set(body.opId, 'running');
      }
      const done = () => { if (body.opId) opStates.set(body.opId, 'done'); };
      if (inputMode === 'refuse') { done(); return reply('target_changed: the element under the point is not button "Continue". No input was sent. Take browser_observe(action:"snapshot") and retry with a ref from it.', 500); }
      if (inputMode === 'error') { done(); return reply('Page crashed during input.', 500); }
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
    assert.match(String(clicks[0].body.opId), /^op_[0-9a-f-]{36}$/);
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
    assert.match([a, b].find((r) => r.startsWith('ERROR')) || '', /NEEDS APPROVAL: Final-action approval is (in use by another action|already used)/);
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
    assert.match(await run('browser_click', { ref: 1, observe: 'none' }), /^Clicked @1/, 'terminal old op unlocks the tab');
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
    // Electron arms it inside the op and clears it on every exit.
    const op = mainSrc.slice(mainSrc.indexOf('async function runNativeOperation('), mainSrc.indexOf('async function routeNativeBrowserRpc('));
    assert.match(op, /dialogScope = await armNativeOperationDialog\(payload\);\s+return await run\(\);\s+\} finally \{\s+clearNativeOperationDialog\(dialogScope\);/);
    // A peer without scoped dialogs gets no answer at all (default answers), with a note.
    resetCaps({ finalAction: { ...FULL_CAPS.finalAction, scopedDialogs: false } });
    const noted = await run('browser_click', { ref: 1, dialog: 'accept', observe: 'none' });
    resetCaps(FULL_CAPS);
    assert.match(noted, /dialog\/dialog_text were not applied/);
    assert.equal(requests.filter((r) => r.route === 'click').at(-1)?.body.dialog, undefined);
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

  // --- composite paths and live classification ------------------------------------------------
  await check('the smoke runner and other composite clicks pass the same gate (live classification for selectors)', async () => {
    const from = requests.length;
    const blocked = JSON.parse(await browserTools.browserRunSmokeSteps(SID, [{ click: '#send' }]));
    assert.equal(blocked.ok, false);
    assert.match(String(blocked.results[0].details), /BLOCKED \(manual only\): Prometheus stopped at button "Send"/);
    const unreadable = JSON.parse(await browserTools.browserRunSmokeSteps(SID, [{ click: 'button.primary' }]));
    assert.match(String(unreadable.results[0].details), /UNSUPPORTED FORM: Prometheus could not read what is at selector/);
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
    const id = 'op_12345678-aaaa';
    g.begin(id);
    assert.equal(g.status(id).state, 'running');
    assert.throws(() => g.begin(id), /^Error: op_refused: this operation id was already used/);
    g.end(id);
    assert.equal(g.status(id).state, 'done');
    assert.throws(() => g.begin(id), /op_refused/, 'still once after it finished');
    const late = 'op_87654321-bbbb';
    assert.equal(g.status(late).state, 'unseen');
    assert.throws(() => g.begin(late), /op_refused/, 'a fenced id cannot start later');
    assert.throws(() => g.begin('not-an-op'), /malformed/);
    const capsSrc = mainSrc.slice(mainSrc.indexOf('const NATIVE_FINAL_ACTION_CAPABILITY'), mainSrc.indexOf('const NATIVE_INPUT_ROUTES'));
    assert.match(capsSrc, /identity: false/, 'PR A desktop app does not advertise identity delivery');
    assert.match(mainSrc, /case '\/capabilities': return \{ finalAction: NATIVE_FINAL_ACTION_CAPABILITY \};/);
    assert.match(mainSrc, /runNativeOperation\(pathName, payload, \(\) => routeNativeBrowserRpc\(pathName, payload\)\)/, 'every RPC passes the op envelope');
  });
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
