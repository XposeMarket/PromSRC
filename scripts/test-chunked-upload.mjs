import assert from 'node:assert/strict';
import { promises as files } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { chromium, webkit } from 'playwright';
import express from 'express';

// CI installs Chromium only; WebKit (the phone engine) runs where present.
const engine = existsSync(webkit.executablePath()) ? webkit : chromium;
const launchOptions = engine === chromium ? { channel: 'chromium' } : {};

// Real client module in WebKit against the real chunk receiver.
const { receiveUploadChunk } = await import('../src/gateway/uploads/chunked-upload.ts');
const workspace = mkdtempSync(join(tmpdir(), 'prom-chunk-upload-'));
const app = express();
let mode = 'normal';
let calls = 0;
let largestBody = 0;
app.use(express.json({ limit: '50mb', verify: (_req, _res, buf) => { largestBody = Math.max(largestBody, buf.length); } }));
app.get('/', (_req, res) => res.type('html').send('<!doctype html><title>upload</title>'));
app.get('/chunked-upload.js', (_req, res) => res.type('js').send(readFileSync(new URL('../web-ui/src/features/chat/core/chunked-upload.js', import.meta.url), 'utf8')));
app.use(express.static(new URL('../web-ui/src/', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')));
app.post('/api/canvas/upload-chunk', async (req, res) => {
  calls += 1;
  if (mode === 'old') { res.status(404).send('Cannot POST'); return; }
  if (mode === 'flaky' && calls % 4 === 0) { res.status(503).json({ error: 'restarting' }); return; }
  const result = await receiveUploadChunk(workspace, req.body);
  if (mode === 'truncated' && (calls === 1 || (result.body.done && calls === 3))) {
    res.status(200).type('json').send('{');
    return;
  }
  // The piece was saved, but the phone never hears about it.
  if (mode === 'flaky' && (calls % 5 === 0 || result.body.done) && !req.app.locals[`lost${req.body.offset}`]) {
    req.app.locals[`lost${req.body.offset}`] = true;
    req.socket.destroy();
    return;
  }
  res.status(result.status).json(result.body);
});
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const browser = await engine.launch(launchOptions);
try {
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const upload = (megabytes, stopAt = 0) => page.evaluate(async ([mb, stop]) => {
    const { uploadFileInChunks, requestUploadJson } = await import('/chunked-upload.js');
    const block = new Uint8Array(1024 * 1024 + 7);
    for (let i = 0; i < block.length; i += 1) block[i] = (i * 31 + (i >> 9)) & 255;
    const file = new File(Array(mb).fill(block), 'clip one.mov', { type: 'video/quicktime' });
    const progress = [];
    const controller = new AbortController();
    try {
      const result = await uploadFileInChunks(file, { filename: file.name, request: requestUploadJson, signal: controller.signal, retryDelayMs: 5,
        onProgress: (percent) => { progress.push(percent); if (stop && percent >= stop) controller.abort(); } });
      return { result, progress, size: file.size };
    } catch (error) { return { error: error.message, name: error.name, progress }; }
  }, [megabytes, stopAt]);
  const expected = (mb) => {
    const block = Buffer.alloc(1024 * 1024 + 7);
    for (let i = 0; i < block.length; i += 1) block[i] = (i * 31 + (i >> 9)) & 255;
    const hash = createHash('sha256');
    for (let i = 0; i < mb; i += 1) hash.update(block);
    return hash.digest('hex');
  };
  const sha = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

  // Far past the old ~37 MB ceiling, while every request stays small.
  const big = await upload(200);
  assert.equal(big.result?.done, true, big.error);
  assert.equal(statSync(big.result.absPath).size, big.size);
  assert.equal(sha(big.result.absPath), expected(200));
  assert.equal(big.progress.at(-1), 100);
  assert.ok(largestBody < 5 * 1024 * 1024, `request body reached ${largestBody}`);

  // Server errors and lost responses resume without corrupting or duplicating.
  mode = 'flaky'; calls = 0;
  const flaky = await upload(40);
  assert.equal(flaky.result?.done, true, flaky.error);
  assert.equal(sha(flaky.result.absPath), expected(40));
  assert.notEqual(flaky.result.absPath, big.result.absPath, 'same-named upload must not overwrite');
  assert.equal(readdirSync(join(workspace, 'uploads')).filter((name) => name.endsWith('.mov')).length, 2);
  assert.deepEqual(readdirSync(join(workspace, 'uploads', '.partial')).filter((name) => name.endsWith('.part')), []);

  // Lost acknowledgement bodies on the first and final piece must retry the original ID.
  mode = 'truncated'; calls = 0;
  const retried = await upload(4);
  assert.equal(retried.result?.done, true, retried.error);
  assert.equal(sha(retried.result.absPath), expected(4));
  assert.equal(calls, 4);
  assert.equal(readdirSync(join(workspace, 'uploads')).filter(name => name.endsWith('.mov')).length, 3);

  // A long outage (every request and file read failing) pauses, then finishes.
  mode = 'normal';
  const outage = await page.evaluate(async () => {
    const { uploadFileInChunks, requestUploadJson } = await import('/chunked-upload.js');
    const file = new File([new Uint8Array(12 * 1024 * 1024).fill(7)], 'outage.bin');
    const slice = file.slice.bind(file);
    let requests = 0, reads = 0, waits = 0;
    file.slice = (...range) => (requests > 21 && ++reads <= 3 ? { broken: true } : slice(...range));
    const read = FileReader.prototype.readAsDataURL;
    FileReader.prototype.readAsDataURL = function (blob) { if (blob.broken) queueMicrotask(() => this.onerror()); else read.call(this, blob); };
    const result = await uploadFileInChunks(file, { filename: file.name, retryDelayMs: 1,
      request: (path, init) => { requests += 1; if (requests > 1 && requests <= 21) throw new TypeError('Load failed'); return requestUploadJson(path, init); },
      onProgress: (_percent, state) => { if (state?.waiting) waits += 1; } });
    return { result, waits };
  });
  assert.equal(outage.result?.done, true);
  assert.equal(outage.waits, 23);

  // The same upload id continues from what the gateway kept, as after a reload.
  const resumed = await page.evaluate(async () => {
    const { newUploadId, uploadFileInChunks, requestUploadJson } = await import('/chunked-upload.js');
    const file = new File([new Uint8Array(15 * 1024 * 1024).fill(3)], 'resume.bin');
    const uploadId = newUploadId();
    const stop = new AbortController();
    await uploadFileInChunks(file, { filename: file.name, uploadId, request: requestUploadJson, signal: stop.signal, onProgress: (p) => { if (p >= 40) stop.abort(); } }).catch(() => {});
    const offsets = [];
    const result = await uploadFileInChunks(file, { filename: file.name, uploadId, request: (path, init) => { offsets.push(JSON.parse(init.body).offset / 1048576); return requestUploadJson(path, init); } });
    return { result, offsets };
  });
  assert.equal(resumed.result?.done, true);
  assert.deepEqual(resumed.offsets, [0, 6, 9, 12]);

  const stopped = await upload(40, 20);
  assert.equal(stopped.name, 'AbortError');
  assert.ok(stopped.progress.at(-1) < 50);

  // Older paired gateways: small files fall back, oversized ones say what to do.
  mode = 'old';
  assert.equal((await upload(10)).result, null);
  assert.match((await upload(40)).error, /Update and restart Prometheus/);

  const id = 'up_escape_test_0001';
  const escape = await receiveUploadChunk(workspace, { uploadId: id, filename: '../../evil.txt', offset: 0, total: 2, base64: 'aGk=' });
  assert.equal(escape.status, 200);
  assert.ok(existsSync(join(workspace, 'uploads', '.._.._evil.txt')));
  assert.equal((await receiveUploadChunk(workspace, { uploadId: '../../bad-upload-id', filename: 'a', offset: 0, total: 2, base64: 'aGk=' })).status, 400);
  await receiverChecks();
  await cleanupCheck();
  await recoveryChecks();
  console.log('Chunked upload: 200 MB, retry/resume, stop, fallback, path, restart, collision, storage and recovery checks passed.');
} finally {
  await browser.close();
  server.close();
  cleanUp(workspace);
}

// Never let a busy temp folder hide the real failure.
function cleanUp(dir) { try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch (error) { console.warn('cleanup:', error.message); } }

async function receiverChecks() {
  const dir = mkdtempSync(join(tmpdir(), 'prom-chunk-receiver-'));
  const send = (receive, uploadId, filename, text, extra = {}, budget) => receive(dir, { uploadId, filename, offset: 0, total: text.length, base64: Buffer.from(text).toString('base64'), ...extra }, budget);
  const names = () => readdirSync(join(dir, 'uploads')).filter((name) => name !== '.partial');
  try {
    // The last response is lost and the gateway restarts: a new process gives the same answer.
    const first = await send(receiveUploadChunk, 'up_restart_test_0001', 'clip.mov', 'hello');
    const restarted = async (...args) => JSON.parse(execFileSync(process.execPath, ['--require', 'tsx/cjs', '--input-type=commonjs', '-e',
      "require('./src/gateway/uploads/chunked-upload.ts').receiveUploadChunk(...JSON.parse(process.argv[1])).then((r) => console.log(JSON.stringify(r)))",
      JSON.stringify(args)], { encoding: 'utf8', cwd: new URL('..', import.meta.url) }).trim().split('\n').at(-1));
    assert.deepEqual(await send(restarted, 'up_restart_test_0001', 'clip.mov', 'hello'), JSON.parse(JSON.stringify(first)));
    assert.deepEqual(names(), ['clip.mov']);
    // Ids that differ only by case are one upload, even when their pieces race.
    const ids = ['UP_case_test_000001', 'up_CASE_test_000001'];
    await send(receiveUploadChunk, ids[0], 'case.bin', 'abc', { total: 9 });
    const raced = await Promise.all(ids.map((uploadId) => send(receiveUploadChunk, uploadId, 'case.bin', 'def', { total: 9, offset: 3 })));
    assert.deepEqual(raced.map((r) => [r.status, r.body.received]), [[200, 6], [409, 6]]);
    const cased = await send(receiveUploadChunk, ids[1], 'case.bin', 'ghi', { total: 9, offset: 6 });
    assert.equal(readFileSync(cased.body.absPath, 'utf8'), 'abcdefghi');
    rmSync(cased.body.absPath);
    // A lost acknowledgement and an I/O fault must not turn abc + def into abcabc.
    const piece = (text, offset = 0) => send(receiveUploadChunk, 'up_retry_test_00001', 'retry.bin', text, { offset, total: 6 });
    await piece('abc');
    for (const method of ['stat', 'readFile']) {
      const original = files[method];
      try {
        files[method] = async () => { throw Object.assign(new Error('disk busy'), { code: 'EIO' }); };
        await assert.rejects(piece('abc'), { code: 'EIO' });
      } finally { files[method] = original; }
    }
    assert.equal((await piece('abc')).status, 409);
    const saved = await piece('def', 3);
    assert.equal(readFileSync(saved.body.absPath, 'utf8'), 'abcdef');
    rmSync(saved.body.absPath);
    await assert.rejects(piece('def', 3), /size mismatch/);
    // Different uploads finishing together under one name both survive.
    const both = await Promise.all(Array.from({ length: 40 }, (_, i) => send(receiveUploadChunk, `up_collision_test_${i}`, 'same.txt', `body ${i}`)));
    assert.equal(new Set(both.map((r) => r.body.absPath)).size, 40);
    both.forEach((r, i) => assert.equal(readFileSync(r.body.absPath, 'utf8'), `body ${i}`));
    // One id is one file.
    await send(receiveUploadChunk, 'up_metadata_test_001', 'a.bin', 'abc', { total: 9 });
    assert.equal((await send(receiveUploadChunk, 'up_metadata_test_001', 'b.bin', 'abc', { total: 9, offset: 3 })).status, 400);
    assert.equal((await send(receiveUploadChunk, 'up_metadata_test_001', 'a.bin', 'abc', { total: 12, offset: 3 })).status, 400);
    assert.equal((await send(receiveUploadChunk, 'up_metadata_test_001', 'a.bin', 'defghi', { total: 9, offset: 3 })).body.done, true);
    // Unfinished uploads share a budget. Refusing one leaves the others and finished files alone.
    const before = names();
    assert.equal((await send(receiveUploadChunk, 'up_budget_test_00001', 'x.bin', 'abc', { total: 60 }, 100)).status, 200);
    const refused = await Promise.all(['2', '3'].map((n) => send(receiveUploadChunk, `up_budget_test_0000${n}`, 'y.bin', 'abc', { total: 60 }, 100)));
    assert.deepEqual(refused.map((r) => r.status), [413, 413]);
    assert.equal((await send(receiveUploadChunk, 'up_budget_test_00001', 'x.bin', 'def', { total: 60, offset: 3 }, 100)).body.received, 6);
    assert.deepEqual(names(), before);
    // An abandoned one gives up its room.
    const old = new Date(Date.now() - 2 * 3_600_000);
    for (const ext of ['part', 'json']) utimesSync(join(dir, 'uploads', '.partial', `up_budget_test_00001.${ext}`), old, old);
    assert.equal((await send(receiveUploadChunk, 'up_budget_test_00004', 'z.bin', 'abc', { total: 60 }, 100)).status, 200);
  } finally { cleanUp(dir); }
}

async function cleanupCheck() {
  const dir = mkdtempSync(join(tmpdir(), 'prom-chunk-expiry-'));
  const now = Date.now, timeout = globalThis.setTimeout;
  const id = 'up_expiry_test_0001';
  const partial = join(dir, 'uploads', '.partial');
  const hour = 3600000, start = now();
  let sweep;
  try {
    globalThis.setTimeout = (fn, ms, ...args) => {
      if (ms < 60000) return timeout(fn, ms, ...args);
      sweep = fn;
      return { unref() {} };
    };
    await receiveUploadChunk(dir, { uploadId: id, filename: 'late.bin', total: 6, offset: 0, base64: 'YWJj' });
    const later = new Date(start + 3 * hour);
    utimesSync(join(partial, id + '.part'), later, later);
    Date.now = () => start + 25 * hour;
    const first = sweep;
    await first();
    assert.equal(readdirSync(partial).length, 2);
    assert.notEqual(sweep, first);
    Date.now = () => start + 28 * hour;
    await sweep();
    assert.deepEqual(readdirSync(partial), []);
  } finally { Date.now = now; globalThis.setTimeout = timeout; cleanUp(dir); }
}

// Without Web Locks: a dead page's claim ends by itself, and a page that lost its claim stops.
async function claimChecks(a, b) {
  const claim = (tab, value) => tab.evaluate((next) => new Promise((resolve, reject) => {
    const open = indexedDB.open('pm-unsent-uploads', 1);
    open.onsuccess = () => {
      const tx = open.result.transaction('sends', 'readwrite');
      const store = tx.objectStore('sends');
      const read = store.get('claim:["g","s"]');
      if (next) store.put({ owner: next, until: Date.now() + (next === 'dead page' ? 1500 : 45000) }, 'claim:["g","s"]');
      tx.oncomplete = () => { open.result.close(); resolve(read.result?.owner); };
      tx.onerror = () => reject(tx.error);
    };
  }), value);
  await a.evaluate(async () => { await window.save('req-3'); await window.m.releaseUploadSend('g', 's'); });
  await claim(a, 'dead page');
  const sends = await b.evaluate(async () => {
    window.sent.length = 0;
    window.__pmMobileResumeUpload = () => void window.resume(false);
    window.__pmMobileResumeUpload();
    await new Promise((r) => setTimeout(r, 700));
    const early = window.sent.length;
    // A busy machine can be slow to get here; nothing but the retry can send it.
    for (let i = 0; i < 150 && !window.sent.length; i += 1) await new Promise((r) => setTimeout(r, 100));
    await new Promise((r) => setTimeout(r, 500));
    return [early, window.sent.length];
  });
  assert.deepEqual(sends, [0, 1], 'sent once, without a reload, after the old claim expired');
  // Another copy took over while this one was suspended.
  await a.evaluate(() => window.save('req-4'));
  await claim(b, 'other page');
  const lost = await a.evaluate(async () => {
    const uploads = window.m.createMobileUploads({ send: async () => [{}], isShown: () => false, setStatus() {}, pin: () => async () => ({}) });
    const result = await uploads.start('s', [{ name: 'v.mov', file: new File([new Uint8Array(4 << 20)], 'v.mov') }], 'g');
    await window.m.forgetUploadSend('g', 's');
    return result;
  });
  assert.deepEqual(lost, { results: [], stopped: true }, 'the old owner does not send');
  assert.equal(await claim(b), 'other page', 'and cannot remove the new claim');
  await claim(b, 'dead page');
  assert.deepEqual(await b.evaluate(async () => {
    window.sent.length = 0;
    await new Promise((r) => setTimeout(r, 1700));
    await window.resume(false);
    return window.sent;
  }), ['req-4'], 'the saved send is still there for its owner');
  // The takeover lands between the upload and the queue post: the old owner must not post.
  const post = (id) => a.evaluate(async (queueId) => {
    const files = [{ name: 'v.mov', uploadId: 'up_takeover_test_01', file: new File([new Uint8Array(4 << 20)], 'v.mov') }];
    window.files ||= files;
    if (queueId === 'mq_first') await window.m.rememberUploadSend({ gatewayId: 'g', sessionId: 's', message: 'look', options: {}, clientRequestId: '', files: window.files });
    return [await window.m.noteUploadQueueId('g', 's', queueId, window.files), await window.m.noteUploadQueueId('g', 's', queueId, [{ uploadId: 'up_another_message_1' }])];
  }, id);
  assert.deepEqual(await post('mq_first'), [true, true]);
  await claim(b, 'other page');
  assert.deepEqual(await post('mq_second'), [false, true], 'only the send that was taken over is refused');
  // The other copy closed without posting: this one may take the send back.
  await claim(b, 'dead page');
  await a.evaluate(() => new Promise((r) => setTimeout(r, 1700)));
  assert.equal(await a.evaluate(async () => {
    await window.m.rememberUploadSend({ gatewayId: 'g', sessionId: 's', message: 'look', options: {}, clientRequestId: '', files: window.files, saved: true });
    return window.m.noteUploadQueueId('g', 's', 'mq_first', window.files);
  }), true);
  assert.equal(await b.evaluate(() => new Promise((resolve) => {
    const open = indexedDB.open('pm-unsent-uploads', 1);
    open.onsuccess = () => { const read = open.result.transaction('sends').objectStore('sends').get('queue:["g","s"]'); read.onsuccess = () => { open.result.close(); resolve(read.result); }; };
  })), 'mq_first', 'the new owner still finds the id that may have been posted');
}

// The phone's saved-send module in two tabs of one browser profile.
async function recoveryChecks() {
  const url = `http://127.0.0.1:${server.address().port}/`;
  for (const locks of [true, false]) {
    // Private WebKit windows cannot store files, so use a real profile like the phone does.
    const context = await engine.launchPersistentContext(join(workspace, `profile-${locks}`), launchOptions);
    if (!locks) await context.addInitScript(() => Object.defineProperty(Navigator.prototype, 'locks', { get: () => undefined }));
    const [a, b] = [await context.newPage(), await context.newPage()];
    for (const tab of [a, b]) {
      await tab.goto(url);
      await tab.evaluate(async () => {
        const m = window.m = await import('/mobile/mobile-upload-progress.js');
        window.sent = [];
        window.save = (id) => m.rememberUploadSend({ gatewayId: 'g', sessionId: 's', message: 'look', options: {}, clientRequestId: id, files: [{ name: 'v.mov', file: new File([new Uint8Array(4 << 20)], 'v.mov') }] });
        window.resume = (accepted) => m.resumeUploadSend('g', 's', async (saved) => { window.sent.push(saved.clientRequestId); await window.save(saved.clientRequestId); await new Promise((r) => setTimeout(r, 80)); await m.forgetUploadSend('g', 's'); }, async () => { if (accepted === 'offline') throw new Error('offline'); return accepted; });
      });
    }
    const label = locks ? 'web locks' : 'database claim';
    const sent = async () => [...await a.evaluate(() => window.sent.splice(0)), ...await b.evaluate(() => window.sent.splice(0))];
    const saveOnly = (id) => a.evaluate(async (value) => { await window.save(value); await window.m.releaseUploadSend('g', 's'); }, id);
    // Two tabs open the chat together: one sends it, under its original id.
    await saveOnly('req-1');
    await Promise.all([a, b].map((tab) => tab.evaluate(() => window.resume(false))));
    await Promise.all([a, b].map((tab) => tab.evaluate(() => window.resume(false))));
    assert.deepEqual(await sent(), ['req-1'], label);
    // Closed after the gateway took it: never sent again. Unable to ask: kept for later.
    await saveOnly('req-2');
    await b.evaluate(() => window.resume('offline').catch(() => {}));
    assert.deepEqual(await sent(), [], label);
    await b.evaluate(() => window.resume(true));
    await b.evaluate(() => window.resume(false));
    assert.deepEqual(await sent(), [], label);
    // The gateway queued it and the phone closed before forgetting the saved copy: ask, never queue twice.
    // Not queued yet: it goes out again.
    const recover = (queued) => a.evaluate(async (inQueue) => {
      const m = window.m;
      await window.save('');
      await m.noteUploadQueueId('g', 's', 'mq_saved', []);
      await m.releaseUploadSend('g', 's');
      const asked = [];
      window.__pmMobileActiveGatewayId = 'g';
      window.ws = { readyState: 1 };
      m.createMobileUploads({ send: async () => [], isShown: () => false, setStatus() {}, pin: () => async (path) => { asked.push(path); return { id: inQueue ? 'mq_saved' : undefined, items: [] }; } });
      let sends = 0;
      const detach = m.attachUploadRecovery({ page: document.body, gatewayId: () => 'g', sessionId: () => 's', thread: () => [], showStatus() {}, send: async (_message, options) => { sends += options.queueId === 'mq_saved' ? 1 : 100; await window.save(''); await m.forgetUploadSend('g', 's'); } });
      await new Promise((r) => setTimeout(r, 600));
      window.__pmMobileResumeUpload();
      await new Promise((r) => setTimeout(r, 300));
      detach();
      return { sends, asked };
    }, queued);
    const wasQueued = await recover(true);
    assert.equal(wasQueued.sends, 0, label);
    assert.deepEqual(wasQueued.asked, ['/api/chat/mobile-queue?sessionId=s&receiptId=mq_saved'], label);
    assert.equal((await recover(false)).sends, 1, label);
    if (!locks) await claimChecks(a, b);
    await context.close();
  }
  const page = await browser.newPage();
  await page.goto(url);
  const result = await page.evaluate(async () => {
    const m = await import('/mobile/mobile-upload-progress.js');
    const { uploadFileInChunks } = await import('/features/chat/core/chunked-upload.js');
    const file = { name: 'v.mov', file: new File([new Uint8Array(12 << 20)], 'v.mov') };
    // Switching gateways after the first piece: the new one gets nothing.
    window.__pmMobileActiveGatewayId = 'A';
    const hits = [];
    const bound = m.uploadFetchFor('A', { pin: () => { throw new Error('not paired'); }, fetch: async (_path, init) => { hits.push(window.__pmMobileActiveGatewayId); window.__pmMobileActiveGatewayId = 'B'; return { success: true, received: 3 << 20 }; } });
    const switched = await uploadFileInChunks(file.file, { filename: 'v.mov', request: bound, retryDelayMs: 1 }).then(() => 'sent', (e) => e.message);
    const pinned = () => 'pinned';
    // Stop reaches queued uploads too, and only direct sends count as a pending turn.
    let signal, pinnedTo;
    const uploads = m.createMobileUploads({ pin: (id) => { pinnedTo = id; return pinned; }, send: (_files, o) => new Promise((_, reject) => { signal = o.signal; o.signal.addEventListener('abort', () => reject(new Error('aborted'))); }), isShown: () => false, setStatus() {} });
    const queued = uploads.queue('s', [file], pinned).then(() => 'queued', (e) => e.message);
    const queuedIsTurn = m.isSendUploading('s');
    const stoppedQueue = uploads.stop('s');
    const queueOutcome = await queued;
    const direct = uploads.start('s', [file], 'A');
    const directIsTurn = m.isSendUploading('s');
    uploads.stop('s');
    return { hits, switched, usesPin: m.uploadFetchFor('B', { pin: () => pinned }) === pinned, pinnedTo, queuedIsTurn, stoppedQueue, queueOutcome, directIsTurn, direct: await direct, idleStop: uploads.stop('s'),
      merged: m.mergeUnsentDraft('old', [1, 2], 'newer', [2, 3]), same: m.mergeUnsentDraft('old', [1], 'old', [1]),
      again: m.mergeUnsentDraft('old', [], 'old\n\nnewer').text, longer: m.mergeUnsentDraft('cat', [], 'catalog').text };
  });
  assert.deepEqual(result, { hits: ['A'], switched: 'This chat’s gateway changed.', usesPin: true, pinnedTo: 'A', queuedIsTurn: false, stoppedQueue: true, queueOutcome: 'Upload stopped. Your message was not queued.',
    directIsTurn: true, direct: { results: [], stopped: true }, idleStop: false, merged: { text: 'old\n\nnewer', files: [1, 2, 3] }, same: { text: 'old', files: [1] }, again: 'old\n\nnewer', longer: 'cat\n\ncatalog' });
}
