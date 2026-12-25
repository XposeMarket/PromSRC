'use strict';
// CI unit tests for the in-app browser helper modules (no Electron needed).
// Real-Chromium behaviour is covered by scripts/test-inapp-browser-correctness.mjs.
const assert = require('node:assert/strict');
const { createNativeBrowserLeaseManager } = require('../electron/native-browser-leases.js');
const { decideNativeDialog, describeNativeDialogs, takeUnreportedNativeDialogs, recordNativeDialog } = require('../electron/native-browser-dialogs.js');
const { verifyTypedFill, buildNativeFillScript } = require('../electron/native-browser-forms.js');
const { describeNativeLoadFailure, withNativePageTimeout, assertNativeTabUsable, loadNativeUrlWithBudget, describeRunJsCdpFallbackFailure } = require('../electron/native-browser-errors.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function leases() {
  const shown = new Set();
  const view = (id) => ({ id });
  const m = createNativeBrowserLeaseManager({
    max: 2, graceMs: 60, waitMs: 400,
    keyOf: (v) => v.id,
    activate: (v) => shown.add(v.id),
    deactivate: (v) => shown.delete(v.id),
  });

  // Three chats act at once with two slots: the third waits instead of failing.
  const order = [];
  const action = (id, ms) => m.runScoped(async () => {
    const got = await m.acquire(view(id));
    order.push(`start ${id}${got.waitedMs ? ' (waited)' : ''}`);
    await sleep(ms);
    order.push(`end ${id}`);
    return id;
  });
  const done = await Promise.all([action('a', 120), action('b', 120), action('c', 30)]);
  assert.deepEqual(done, ['a', 'b', 'c']);
  assert.ok(order.indexOf('start c (waited)') > order.indexOf('end a') || order.indexOf('start c (waited)') > order.indexOf('end b'), `c ran only after a slot freed: ${order}`);

  // Finished actions stay warm for the grace period, then hide.
  assert.ok(shown.size >= 1, 'warm leases stay shown during grace');
  await sleep(120);
  assert.equal(shown.size, 0, 'leases released after grace');
  assert.equal(m.snapshot().held.length, 0);

  // A warm (idle) lease is evicted when another tab needs the slot.
  await m.runScoped(() => m.acquire(view('w1')));
  await m.runScoped(() => m.acquire(view('w2')));
  assert.equal(m.snapshot().held.length, 2);
  const t0 = Date.now();
  await m.runScoped(() => m.acquire(view('w3')));
  assert.ok(Date.now() - t0 < 50, 'idle lease evicted immediately, no wait');
  assert.ok(m.has('w3') && !m.has('w1'), 'oldest idle lease evicted');

  // Every slot busy past waitMs: a clear "busy" error, not an instant failure.
  const hold = (id) => m.runScoped(async () => { await m.acquire(view(id)); await sleep(700); });
  const holders = [hold('h1'), hold('h2')];
  await sleep(10);
  const t1 = Date.now();
  await assert.rejects(m.runScoped(() => m.acquire(view('h3'))), /The in-app browser is busy: 2 other tabs are running actions right now and none finished within 0 s/);
  assert.ok(Date.now() - t1 >= 380, 'waited before giving up');
  await Promise.all(holders);

  // A tab that closes rejects its own queued actions.
  const busy = [hold('x1'), hold('x2')];
  await sleep(10);
  const queued = m.runScoped(() => m.acquire(view('x3')));
  await sleep(10);
  m.forget(view('x3'));
  await assert.rejects(queued, /closed while waiting/);
  await Promise.all(busy);

  // Same tab acting twice holds one slot, not two.
  await m.runScoped(async () => { await m.acquire(view('s')); await m.acquire(view('s')); });
  assert.equal(m.snapshot().held.filter((l) => l.key === 's').length, 1);
  console.log('ok   leases: queue (3 chats on 2 slots), grace release, idle eviction, busy timeout, closed-tab rejection');
}

function dialogs() {
  const now = 1_000_000;
  assert.deepEqual(decideNativeDialog({}, 'alert', '', now), { accept: true, how: 'default' });
  assert.deepEqual(decideNativeDialog({}, 'confirm', '', now), { accept: false, how: 'default' });
  assert.deepEqual(decideNativeDialog({}, 'prompt', 'd', now), { accept: false, how: 'default' });
  assert.deepEqual(decideNativeDialog({}, 'beforeunload', '', now), { accept: true, how: 'default' });
  const meta = { dialogArm: { accept: true, text: 'abc', expiresAt: now + 10 } };
  assert.deepEqual(decideNativeDialog(meta, 'prompt', 'd', now), { accept: true, how: 'armed', promptText: 'abc' });
  assert.equal(meta.dialogArm, null, 'an arm answers one dialog');
  assert.deepEqual(decideNativeDialog({ dialogArm: { accept: true, expiresAt: now - 1 } }, 'confirm', '', now), { accept: false, how: 'default' }, 'expired arm ignored');

  const tab = { tabId: 't1' };
  recordNativeDialog(tab, { ts: 1, type: 'confirm', message: 'Delete everything?', accepted: false, how: 'default' });
  recordNativeDialog(tab, { ts: 2, type: 'beforeunload', message: 'leave', accepted: true, how: 'default' });
  recordNativeDialog(tab, { ts: 3, type: 'beforeunload', message: 'dup', accepted: true, how: 'default' });
  const first = takeUnreportedNativeDialogs([tab]);
  assert.equal(first.length, 2, 'duplicate beforeunload collapsed');
  assert.equal(takeUnreportedNativeDialogs([tab]).length, 0, 'each dialog reported once');
  assert.deepEqual(describeNativeDialogs(first), [
    'Page dialog (confirm) "Delete everything?": answered Cancel. To answer OK instead, repeat the action with dialog:"accept".',
    'Page dialog (beforeunload) "leave": left the page.',
  ]);
  assert.match(describeNativeDialogs([{ type: 'prompt', message: 'Name?', accepted: true, answer: 'Raul', how: 'armed' }])[0], /answered "Raul" as requested/);
  console.log('ok   dialogs: default answers, single-use arms, expiry, one report per dialog, plain-language lines');
}

function forms() {
  assert.deepEqual(verifyTypedFill({ requested: 'hello', prepared: { before: '' }, readback: { ok: true, value: 'hello' } }), { verified: true });
  assert.throws(() => verifyTypedFill({ requested: 'hello', prepared: { before: 'old' }, readback: { ok: true, value: 'old' } }), /Fill had no effect: the field still reads "old"/);
  assert.match(verifyTypedFill({ requested: '5551234567', prepared: { before: '' }, readback: { ok: true, value: '(555) 123-4567' } }).warning, /formatted it as/);
  assert.deepEqual(verifyTypedFill({ requested: 'pw12', prepared: { secret: true, beforeLength: 0 }, readback: { ok: true, secret: true, length: 4 } }), { verified: true });
  assert.throws(() => verifyTypedFill({ requested: 'pw12', prepared: { secret: true, beforeLength: 0 }, readback: { ok: true, secret: true, length: 0 } }), /secret field still has 0 characters/);
  assert.equal(verifyTypedFill({ requested: 'x', readback: { ok: false } }).verified, false);
  const script = buildNativeFillScript('document.querySelector("#a")', 'th"ree');
  assert.ok(script.includes('"th\\"ree"'), 'value is JSON-escaped into the page script');
  console.log('ok   forms: verified, no-effect error, formatted, secret length-only, escaping');
}

async function errors() {
  assert.equal(describeNativeLoadFailure(new Error("ERR_NAME_NOT_RESOLVED (-105) loading 'https://nope.invalid/'"), 'https://nope.invalid/'),
    "Could not load https://nope.invalid/: the site's address could not be found (DNS) (ERR_NAME_NOT_RESOLVED -105).");
  assert.match(describeNativeLoadFailure(new Error('weird'), 'u'), /Could not load u: weird\./);
  const never = new Promise(() => {});
  await assert.rejects(withNativePageTimeout(never, 30, {}, 'the click'), /The page did not answer the click within 1 s/);
  await assert.rejects(withNativePageTimeout(never, 30, { unresponsiveSince: Date.now() - 4000 }, 'the click'), /The page is not responding: a script on it has been busy for 4 s/);
  await assert.rejects(withNativePageTimeout(never, 30, { crashed: { reason: 'oom', exitCode: 3 }, url: 'https://x.test/' }, 'the click'), /This tab's page crashed \(oom, exit code 3\)/);
  assert.equal(await withNativePageTimeout(Promise.resolve(7), 30, {}), 7);
  // run_js CDP retry on a CSP page timed out (x.com, Dec 25 2026): the reason
  // comes first, not after a multi-kilobyte EvalError about the CSP.
  const csp = `EvalError: Refused to evaluate a string ${'x'.repeat(3000)}`;
  const blocked = { ok: false, mode: 'function-body', expressionCompileError: csp, error: csp };
  const fallback = describeRunJsCdpFallbackFailure(blocked, new Error('The page did not answer the script within 26 s.'));
  assert.equal(fallback.ok, false);
  assert.equal(fallback.mode, 'cdp-fallback');
  assert.equal(fallback.expressionCompileError, '');
  assert.match(fallback.error, /^The page did not answer the script within 26 s\. \(Ran through CDP because this page's Content Security Policy blocks eval\.\)$/);
  assert.throws(() => assertNativeTabUsable({ crashed: { reason: 'crashed' }, url: 'https://x.test/' }), /browser_session\(action:"open", url:"https:\/\/x.test\/"\)/);
  assert.doesNotThrow(() => assertNativeTabUsable({}));
  // Slow load: returns after the budget with a note, does not reject.
  const slowWc = { loadURL: () => new Promise((r) => setTimeout(r, 300)), getURL: () => 'https://slow.test/' };
  const slow = await loadNativeUrlWithBudget(slowWc, 'https://slow.test/', 40);
  assert.equal(slow.stillLoading, true);
  // A redirect that aborts the original navigation still counts as loaded.
  const redirected = await loadNativeUrlWithBudget({ loadURL: () => Promise.reject(new Error('ERR_ABORTED (-3)')), getURL: () => 'https://landed.test/' }, 'https://start.test/', 500);
  assert.match(redirected.note, /redirected to https:\/\/landed.test\//);
  console.log('ok   errors: load-failure mapping, page timeout vs busy vs crashed, slow-load budget, redirect');
}

// The helpers unref() their timers (right inside Electron), so keep the loop
// alive here and treat an early, silent exit as a failure.
let finished = false;
const keepAlive = setInterval(() => {}, 1000);
process.on('exit', (code) => {
  if (!finished && code === 0) { console.error('FAIL native browser helpers: ended before every check ran'); process.exitCode = 1; }
});
(async () => {
  await leases();
  dialogs();
  forms();
  await errors();
  finished = true;
  clearInterval(keepAlive);
  console.log('PASS native browser helpers');
})().catch((error) => { console.error(error); process.exit(1); });
