import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import express from 'express';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-history-'));
process.env.PROMETHEUS_CONFIG_DIR = root;
process.env.PROMETHEUS_DATA_DIR = root;

async function main() {
  const { SkillsManager } = await import('./skills-manager');
  const { router, setSkillsRouterManager } = await import('../routes/skills.router');
  const dir = path.join(root, 'skills');
  const ledger = path.join(dir, '.history', 'skill-change-ledger.jsonl');
  fs.mkdirSync(path.dirname(ledger), { recursive: true });
  const ids = Array.from({ length: 220 }, (_, i) => `fixture-${i}`);
  const sm = new SkillsManager(dir);
  // Inject only the catalog, not the ledger reader or the route.
  const catalog = ids.map(id => ({ id, name: id, description: id })) as ReturnType<typeof sm.getAll>;
  sm.getAll = () => catalog;
  setSkillsRouterManager(sm);
  const line = (i: number, t: number, seq: number) => JSON.stringify({ skillId: ids[i], timestamp: `2026-12-0${t}`, seq });
  const lines = [1, 7, 3, 5, 7, 2, 4, 6].map((t, i) => line(0, t, i));
  lines.push('null', '{bad', '', line(1, 2, 1), ...Array.from({ length: 550 }, (_, i) => JSON.stringify({ skillId: 'other', timestamp: '2027' })));
  fs.writeFileSync(ledger, lines.join('\r\n') + '\n');
  const expected = ids.map(id => sm.listChangeLedger(id, 5));
  assert.equal(expected[0].length, 5);
  assert.deepEqual((await sm.recentChangesBySkill(['Fixture_0'], 5)).get('Fixture_0'), expected[0]);
  const app = express();
  app.use(router);
  app.use((_: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.sendStatus(500); });
  const server = app.listen(0, '127.0.0.1');
  const read = fs.promises.readFile, sync = fs.readFileSync;
  let asyncReads = 0, syncReads = 0;
  try {
    await once(server, 'listening');
    const address = server.address();
    assert(address && typeof address !== 'string');
    const url = `http://127.0.0.1:${address.port}/api/skills`;
    fs.promises.readFile = new Proxy(read, { apply(fn, self, args) {
      if (args[0] === ledger) asyncReads++;
      return Reflect.apply(fn, self, args);
    }});
    fs.readFileSync = new Proxy(sync, { apply(fn, self, args) {
      if (args[0] === ledger) syncReads++;
      return Reflect.apply(fn, self, args);
    }});
    const slim = await (await fetch(url)).json() as any;
    assert.equal(slim.skills.length, ids.length);
    assert.equal('recentChanges' in slim.skills[0], false);
    assert.equal(asyncReads, 0);
    const full = url + '?full=1';
    const first = await fetch(full);
    const body = await first.json() as any;
    assert.deepEqual(body.skills.map((s: any) => s.recentChanges), expected);
    assert.equal(asyncReads, 1);
    const headers = { 'If-None-Match': first.headers.get('etag')! };
    assert.equal((await fetch(full, { headers })).status, 304);
    fs.appendFileSync(ledger, line(1, 9, 2) + '\n');
    const changed = await (await fetch(full, { headers })).json() as any;
    assert.equal(changed.skills[1].recentChanges[0].seq, 2);
    fs.unlinkSync(ledger);
    const absent = await (await fetch(full)).json() as any;
    assert(absent.skills.every((s: any) => s.recentChanges.length === 0));
    assert.equal(asyncReads, 4);
    assert.equal(syncReads, 0);
    sm.recentChangesBySkill = async () => { throw new Error('fixture read failure'); };
    assert.equal((await fetch(full)).status, 500);
    console.log('PASS: 220 skills, 0 slim / 1 async full read; history parity, ties, malformed/missing, ETag, freshness, errors');
  } finally {
    fs.promises.readFile = read;
    fs.readFileSync = sync;
    server.close();
    server.closeAllConnections();
  }
}
main().finally(() => fs.rmSync(root, { recursive: true, force: true })).catch(error => { console.error(error); process.exitCode = 1; });
