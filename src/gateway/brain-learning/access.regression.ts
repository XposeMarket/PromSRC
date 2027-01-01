import './fixture-env';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { Journal, lanes } from './journal';
import { Coordinator } from './coordinator';
import { createSecureAccessRouter } from '../routes/secure-access.router';
import { randomBytes } from 'node:crypto';
async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'learning-access-')),
    j = new Journal(root, 'fixture');
  const sources = new Map<string, string>();
  const app = express(),
    token = randomBytes(32).toString('hex'),
    base = '/api/secure-access/brain';
  app.use(express.json());
  const proof = {
    ownerToken: () => token,
    deviceTrusted: () => true,
    verifyDevice: (s: string) => s === 'paired-owner',
  };
  app.use(
    createSecureAccessRouter(
      undefined,
      proof,
      undefined,
      () => new Coordinator(root, j, (e) => sources.get(e.id)),
    ),
  );
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', r));
  try {
    const origin = 'http://127.0.0.1:' + (server.address() as any).port;
    const call = async (who: string, body?: any, url = base) =>
      fetch(origin + url, {
        method: body ? 'POST' : 'GET',
        headers: {
          origin,
          'content-type': 'application/json',
          cookie: who === 'desktop' ? 'prom_sa_owner=' + token : '',
          'x-pairing-token': who,
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    for (const actor of ['agent', 'channel', 'paired', 'timer']) assert.equal((await call(actor)).status, 403);
    const state: any = await (await call('desktop')).json();
    assert.equal(state.mode, 'off');
    const settings = { action: 'configure', generation: state.generation, mode: 'approved', enabled: [...lanes] };
    assert.equal((await call('agent', settings)).status, 403);
    assert.equal((await call('desktop', settings)).status, 200);
    const id = j.admit({ origin: 'owner', session: 's', turn: 'a', task: 'a', stamp: 1, message: 'Use Celsius' })!;
    sources.set(id, 'Use Celsius');
    j.finish(id, { errors: [], offered: [], read: [], outcome: 'unknown' });
    const generation = j.view().gen;
    const resp = await call('paired-owner', { action: 'review', generation });
    assert.equal(resp.status, 200);
    const r: any = await resp.json();
    assert.equal(r.cases.length, 1);
    const apply = { action: 'apply', generation, id: r.cases[0].id, version: r.cases[0].version };
    assert.equal((await call('desktop', apply, base.toUpperCase())).status, 403);
    assert.equal((await call('paired-owner', { ...apply, owner: 'other' })).status, 409);
    assert.equal((await call('paired-owner', apply)).status, 200);
    assert.equal((await call('paired-owner', apply)).status, 409);
    assert(fs.readFileSync(path.join(root, 'USER.md'), 'utf8').includes('Use Celsius'));

    // The desktop window decides in one step, bound to the exact case version and generation.
    const id2 = j.admit({ origin: 'owner', session: 's', turn: 'b', task: 'b', stamp: 2, message: 'Use metric units by default' })!;
    sources.set(id2, 'Use metric units by default');
    j.finish(id2, { errors: [], offered: [], read: [], outcome: 'unknown' });
    const g2 = j.view().gen;
    const listed: any = await (await call('desktop', { action: 'review', generation: g2 })).json();
    const target = listed.cases.find((c: any) => c.phase === 'open' && c.after.includes('Use metric'));
    assert(target, 'a reviewable memory case exists');
    const applyBody = { action: 'apply', generation: g2, id: target.id, version: target.version };
    const profile = () => fs.readFileSync(path.join(root, 'USER.md'), 'utf8');
    assert.equal((await call('desktop', { ...applyBody, version: 'forged' })).status, 409);
    assert.equal((await call('desktop', { ...applyBody, generation: 'old' })).status, 409);
    assert.equal((await call('agent', applyBody)).status, 403);
    assert(!profile().includes('Use metric units by default'));
    assert.equal((await call('desktop', applyBody)).status, 200);
    assert(profile().includes('Use metric units by default'));
    // Undo: the gateway's saved view is already oriented (before = live, after = restored).
    const state2: any = await (await call('desktop')).json();
    const saved = state2.cases.find((c: any) => c.id === target.id);
    assert.equal(saved.phase, 'saved');
    assert(saved.before.includes('Use metric units by default') && !saved.after.includes('Use metric units by default'));
    const undoBody = { action: 'undo', generation: state2.generation, id: saved.id, version: saved.version };
    assert.equal((await call('desktop', undoBody)).status, 200);
    assert(!profile().includes('Use metric units by default'));
    console.log('PASS HTTP: no plain, agent, timer or channel authority; desktop window, paired owner and scope fences');
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
