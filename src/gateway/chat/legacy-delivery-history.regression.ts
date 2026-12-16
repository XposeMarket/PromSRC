// Legacy inline delivery copies: one visibility rule for the first page, older
// pages, edit offsets, history sync and model history. A covered copy is hidden
// everywhere; a sole copy (no keyed counterpart) is kept everywhere.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-delivery-'));
const source = process.cwd();

async function main(): Promise<void> {
  const { getConfig } = require(path.join(source, 'src/config/config.ts'));
  const config = getConfig();
  config.getConfigDir = () => root;
  config.getWorkspacePath = () => root;
  const sessions = require(path.join(source, 'src/gateway/session.ts'));
  const reconcile = require(path.join(source, 'src/gateway/history-reconciliation.ts'));
  const cursor = require(path.join(source, 'src/gateway/chat/history-cursor.ts'));
  const routes = require(path.join(source, 'src/gateway/routes/chat/sessions.ts'));
  const client = await import(pathToFileURL(path.join(source, 'web-ui/src/features/chat/runtime/desktop-delivery-row.js')).href);

  const router = require('express').Router();
  routes.registerSessionsDetailRoutes(router, { requireSafeSessionParam: () => {} });
  const handler = (p: string, method: 'get' | 'post') => router.stack
    .find((layer: any) => layer.route?.path === p && layer.route.methods[method]).route.stack.at(-1).handle;
  const call = (fn: any, req: any) => {
    let code = 200;
    let body: any = null;
    fn({ query: {}, headers: {}, ...req }, { status(n: number) { code = n; return this; }, json(v: any) { body = v; return this; } });
    return { code, body };
  };
  const getSessionRoute = handler('/api/sessions/:id', 'get');
  const getPage = handler('/api/sessions/:id/history-page', 'get');
  const postHistory = handler('/api/sessions/:id/history', 'post');

  const image = '![Shot](data:image/png;base64,AAAA)';
  const legacyAt = (ts: number, caption = 'Shot') => ({ role: 'assistant', channel: 'web', channelLabel: 'delivery', content: `${caption}\n\n${image}`, timestamp: ts });
  const keyedAt = (ts: number, id: string, caption = 'Shot', images = 1, batchCount?: number) => ({
    role: 'assistant', messageKind: 'delivery', channelLabel: 'delivery', messageId: id, content: caption, timestamp: ts,
    files: Array.from({ length: images }, (_, i) => ({ kind: 'image', path: `/w/${id}-${i}.png`, mimeType: 'image/png' })),
    canvasFiles: Array.from({ length: images }, (_, i) => `/w/${id}-${i}.png`),
    ...(batchCount ? { deliveryBatchCount: batchCount } : {}),
  });
  const rows80 = () => Array.from({ length: 80 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', messageId: `m${i}`, timestamp: 10_000 + i * 1000, content: `row ${i}` }));

  // 1. Matching rule, server and client mirror on the same fixtures.
  const fixtures: Array<{ name: string; rows: any[]; hidden: number[] }> = [];
  {
    const k = keyedAt(5000, 'delivery_a');
    fixtures.push({ name: 'covered copy', rows: [k, legacyAt(5003)], hidden: [1] });
    fixtures.push({ name: 'sole copy', rows: [legacyAt(5003)], hidden: [] });
    fixtures.push({ name: 'caption mismatch, single', rows: [keyedAt(5000, 'delivery_b', 'Other'), legacyAt(5003)], hidden: [] });
    fixtures.push({ name: 'too far apart', rows: [keyedAt(5000, 'delivery_c'), legacyAt(5000 + 11 * 60_000)], hidden: [] });
    // More copies than images: they cannot all be duplicates, so none is hidden (ambiguous rows are kept).
    fixtures.push({ name: 'capacity: two copies of a one-image delivery are both kept', rows: [keyedAt(5000, 'delivery_d'), legacyAt(5001), legacyAt(5002)], hidden: [] });
    // Only same-caption copies are attributed; items with their own caption stay visible.
    fixtures.push({ name: 'batch of 4 covers its same-caption copies', rows: [keyedAt(5000, 'delivery_e', 'Before and after', 4, 4), legacyAt(5001, 'Before and after'), legacyAt(5002, 'Before and after'), legacyAt(5003, 'After 2'), legacyAt(5004, 'After 3')], hidden: [1, 2] });
    fixtures.push({ name: 'PDF-only keyed row covers nothing', rows: [{ ...keyedAt(5000, 'delivery_pdf'), files: [{ kind: 'file', path: '/w/a.pdf', mimeType: 'application/pdf' }], canvasFiles: ['/w/a.pdf'] }, legacyAt(5003)], hidden: [] });
    fixtures.push({ name: 'PDF canvasFiles only covers nothing', rows: [{ ...keyedAt(5000, 'delivery_pdf2'), files: [], canvasFiles: ['a.pdf'] }, legacyAt(5003)], hidden: [] });
    fixtures.push({ name: 'image + PDF row counts one image, so two copies are kept', rows: [{ ...keyedAt(5000, 'delivery_mix'), files: [{ kind: 'image', path: '/w/a.png', mimeType: 'image/png' }, { kind: 'file', path: '/w/b.pdf' }] }, legacyAt(5001), legacyAt(5002)], hidden: [] });
    fixtures.push({ name: 'unrelated two-image batch 30s later keeps Invoice', rows: [keyedAt(5000, 'delivery_u', 'Charts', 2, 2), legacyAt(35_000, 'Invoice')], hidden: [] });
    fixtures.push({ name: 'nearest same-caption delivery claims the copy', rows: [keyedAt(5000, 'delivery_n1'), keyedAt(9000, 'delivery_n2'), legacyAt(8000), legacyAt(5100)], hidden: [2, 3] });
    fixtures.push({ name: 'no caption fallback', rows: [keyedAt(5000, 'delivery_f', 'File ready: shot.png'), legacyAt(5002, 'Screenshot/image delivered in Prometheus.')], hidden: [1] });
    fixtures.push({ name: 'keyed row without image', rows: [{ ...keyedAt(5000, 'delivery_g'), files: [], canvasFiles: [] }, legacyAt(5002)], hidden: [] });
  }
  for (const fixture of fixtures) {
    const server = reconcile.verifiedLegacyDeliveryCopies(fixture.rows);
    const browser = client.verifiedLegacyDeliveryCopies(fixture.rows);
    const idx = (set: Set<any>) => fixture.rows.map((row, i) => (set.has(row) ? i : -1)).filter((i) => i >= 0);
    assert.deepEqual(idx(server), fixture.hidden, `server: ${fixture.name}`);
    assert.deepEqual(idx(browser), fixture.hidden, `client mirror: ${fixture.name}`);
    // Idempotent: filtering the already filtered rows hides nothing more (GET -> hydrate -> sync -> GET).
    const visible = fixture.rows.filter((row) => !server.has(row));
    assert.equal(reconcile.verifiedLegacyDeliveryCopies(visible).size, 0, `server re-filter is a no-op: ${fixture.name}`);
    assert.equal(client.dropVerifiedLegacyDeliveryCopies(visible).length, visible.length, `client re-filter is a no-op: ${fixture.name}`);
  }

  // 2. Steward repro: 80 rows, sole legacy row at 20, first page 50, older page, edit.
  // capacity: a second copy of a one-image delivery is a sole copy; pre-filtered
  // input would re-match it and shift every index after it.
  for (const mode of ['sole', 'covered', 'capacity'] as const) {
    const covered = mode !== 'sole';
    const id = `legacy_paging_${mode}`;
    const durable: any[] = rows80();
    durable[20] = legacyAt(durable[20].timestamp);
    if (covered) durable.splice(20, 0, keyedAt(durable[20].timestamp - 1, 'delivery_k'));
    if (mode === 'capacity') durable.splice(22, 0, legacyAt(durable[21].timestamp + 1));
    sessions.replaceHistory(id, durable);
    // covered: +1 keyed, -1 hidden copy; capacity: +1 keyed and both copies stay (ambiguous)
    const visibleCount = mode === 'capacity' ? 82 : 80;
    const soleImages = mode === 'covered' ? 0 : mode === 'capacity' ? 2 : 1;
    const first = call(getSessionRoute, { params: { id }, query: { historyLimit: '50' } });
    assert.equal(first.code, 200);
    const page = first.body.session.historyPage;
    assert.equal(page.totalCount, visibleCount, `${id}: initial total`);
    assert.equal(first.body.session.history.length, 50);
    const older = call(getPage, { params: { id }, query: { limit: '80', before: page.olderCursor } });
    assert.equal(older.code, 200);
    assert.equal(older.body.pageInfo.totalCount, visibleCount, `${id}: older page total matches the first page`);
    const olderImages = older.body.items.filter((row: any) => /data:image/.test(String(row.content || ''))).length;
    assert.equal(olderImages, soleImages, 'covered copies never resurface; sole copies stay visible on the older page');
    const pageRows = [...older.body.items, ...first.body.session.history];
    assert.equal(new Set(pageRows.map((row: any) => cursor.historyMessageCursorKey(row))).size, visibleCount, `${id}: pages tile without overlap`);
    // Fresh edit from the first page cursor: no 409, prefix kept.
    const offset = cursor.historyWindowOffset(id, sessions.getSession(id).history, page.olderCursor);
    assert.equal(cursor.historyMessageCursorKey(sessions.getSession(id).history[offset]), page.startKey, `${id}: edit offset is the first loaded row`);
    const edit = call(postHistory, { params: { id }, body: { historyWindowCursor: page.olderCursor, history: first.body.session.history.slice(0, 4), resetCompaction: true } });
    assert.equal(edit.code, 200, `${id}: edit after a fresh load is accepted`);
    const after = sessions.getSession(id).history;
    assert.equal(after.length, offset + 4);
    assert.ok(after.slice(0, offset).every((row: any, i: number) => row === durable[i] || cursor.historyMessageCursorKey(row) === cursor.historyMessageCursorKey(durable[i])), 'loaded prefix, including the legacy row, is kept');
    assert.equal(after.filter((row: any) => /data:image/.test(String(row.content || ''))).length, mode === 'capacity' ? 2 : 1, 'stored legacy rows are not destroyed by an edit');
  }

  // 3. Sync: covered incoming copies are refused, sole copies are kept.
  {
    const id = 'legacy_sync';
    const user = { role: 'user', messageId: 'u1', content: 'send it', timestamp: 4000 };
    const keyed = keyedAt(5000, 'delivery_s');
    sessions.replaceHistory(id, [user, keyed]);
    const res = call(postHistory, { params: { id }, body: { history: [user, keyed, legacyAt(5002)] } });
    assert.equal(res.code, 200);
    assert.equal(sessions.getSession(id).history.filter((row: any) => /data:image/.test(String(row.content || ''))).length, 0, 'covered copy refused on sync');
    const soleId = 'legacy_sync_sole';
    sessions.replaceHistory(soleId, [user, legacyAt(5002)]);
    assert.equal(call(postHistory, { params: { id: soleId }, body: { history: [user, legacyAt(5002)] } }).code, 200);
    assert.equal(sessions.getSession(soleId).history.filter((row: any) => /data:image/.test(String(row.content || ''))).length, 1, 'sole copy kept on sync');
  }

  // 4. Model history: covered copies are excluded before message budgeting; sole copies stay.
  {
    const id = 'legacy_model';
    const rows: any[] = [];
    for (let i = 0; i < 6; i += 1) rows.push({ role: i % 2 ? 'assistant' : 'user', content: `turn ${i}`, timestamp: 1000 + i * 10 });
    rows.push(keyedAt(2000, 'delivery_m', 'Shot', 4, 4));
    for (let i = 0; i < 4; i += 1) rows.push(legacyAt(2001 + i));
    sessions.replaceHistory(id, rows);
    const api = sessions.getHistoryForApiCall(id, 60, { maxMessages: 6 });
    assert.equal(api.length, 6, 'covered copies do not take message slots');
    assert.ok(api.every((msg: any) => !/data:image/.test(String(msg.content || ''))));
    assert.ok(api.some((msg: any) => msg.content === 'turn 5'));
    const soleId = 'legacy_model_sole';
    sessions.replaceHistory(soleId, [{ role: 'user', content: 'hi', timestamp: 1 }, legacyAt(5)]);
    assert.equal(sessions.getHistoryForApiCall(soleId).filter((msg: any) => /data:image/.test(String(msg.content || ''))).length, 1, 'a sole copy is still the record of that delivery');
    const estimateCovered = sessions.getSession(id).contextTokenEstimate;
    sessions.replaceHistory('legacy_model_plain', rows.slice(0, 7));
    const estimatePlain = sessions.getSession('legacy_model_plain').contextTokenEstimate;
    if (Number.isFinite(estimateCovered) && Number.isFinite(estimatePlain)) {
      assert.equal(estimateCovered, estimatePlain, 'covered copies are excluded from the compaction estimate');
    }
  }

  // 5. Steward repro run_3b9116d2fecc47d0: one keyed image + two same-caption legacy rows with
  // different images. GET -> POST resetCompaction of exactly those rows -> GET keeps both, every time.
  {
    const id = 'legacy_round_trip';
    const user = { role: 'user', messageId: 'u_rt', content: 'send it', timestamp: 900 };
    const copyA = { role: 'assistant', channel: 'web', channelLabel: 'delivery', content: 'Shot\n\n![Shot](data:image/png;base64,AAAA)', timestamp: 1001 };
    const copyB = { role: 'assistant', channel: 'web', channelLabel: 'delivery', content: 'Shot\n\n![Shot](data:image/png;base64,BBBB)', timestamp: 1002 };
    sessions.replaceHistory(id, [user, keyedAt(1000, 'delivery_A'), copyA, copyB]);
    const images = (rows: any[]) => rows.map((row: any) => /base64,(\w+)/.exec(String(row.content || ''))?.[1]).filter(Boolean).sort();
    for (let round = 0; round < 3; round += 1) {
      const got = call(getSessionRoute, { params: { id }, query: { historyLimit: '50' } });
      assert.equal(got.code, 200);
      const shown = got.body.session.history;
      assert.deepEqual(images(shown), ['AAAA', 'BBBB'], `round ${round}: GET shows both ambiguous copies`);
      assert.deepEqual(images(client.dropVerifiedLegacyDeliveryCopies(shown)), ['AAAA', 'BBBB'], `round ${round}: client hydrate keeps both`);
      const posted = call(postHistory, { params: { id }, body: { history: JSON.parse(JSON.stringify(shown)), resetCompaction: true } });
      assert.equal(posted.code, 200);
      assert.deepEqual(images(sessions.getSession(id).history), ['AAAA', 'BBBB'], `round ${round}: sync keeps BBBB`);
    }
    // A stale client that only sends one copy cannot make it look covered: the stored other copy still counts.
    const partial = reconcile.withoutVerifiedLegacyDeliveryCopies([user, keyedAt(1000, 'delivery_A'), copyB], sessions.getSession(id).history);
    assert.deepEqual(images(partial), ['BBBB'], 'a partial sync keeps its copy');
    // Edit from the first page (80 rows, the delivery inside the loaded page) keeps both copies.
    const long: any[] = rows80();
    const at = long[40].timestamp;
    long.splice(40, 0, keyedAt(at - 3, 'delivery_A'), { ...copyA, timestamp: at - 2 }, { ...copyB, timestamp: at - 1 });
    sessions.replaceHistory(id, long);
    const first = call(getSessionRoute, { params: { id }, query: { historyLimit: '50' } });
    assert.equal(first.body.session.historyPage.totalCount, 83, 'all three delivery rows are visible');
    const edit = call(postHistory, { params: { id }, body: { historyWindowCursor: first.body.session.historyPage.olderCursor, history: first.body.session.history.slice(0, 12), resetCompaction: true } });
    assert.equal(edit.code, 200, 'edit after load is accepted');
    assert.deepEqual(images(sessions.getSession(id).history), ['AAAA', 'BBBB'], 'edit keeps both copies');
  }

  console.log('legacy delivery history visibility: ok');
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
