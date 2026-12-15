import './fixture-env';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { Journal, lanes } from './journal';
import { Coordinator } from './coordinator';
import { createSecureAccessRouter } from '../routes/secure-access.router';
import { createHash, randomBytes } from 'node:crypto';
import { mintConsent, verifyConsent, setConsentKeySourceForTests } from '../../security/secure-access-consent';
async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'learning-access-')),
    j = new Journal(root, 'fixture');
  const sources = new Map<string, string>();
  const app = express(),
    token = randomBytes(32).toString('hex'),
    base = '/api/secure-access/brain';
  app.use(express.json({ verify: (req: any, _res, b) => (req.rawBody = b) }));
  setConsentKeySourceForTests(() => token);
  const proof = {
    ownerToken: () => token,
    deviceTrusted: () => true,
    verifyDevice: (s: string) => s === 'paired-owner',
    verifyConsent: (req: any) =>
      verifyConsent(req.headers['x-prom-owner-consent'], req.method, req.originalUrl, req.rawBody).ok,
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
    const call = async (who: string, body?: any, mac = '', url = base) =>
      fetch(origin + url, {
        method: body ? 'POST' : 'GET',
        headers: {
          origin,
          'content-type': 'application/json',
          cookie: who === 'desktop' ? 'prom_sa_owner=' + token : '',
          'x-pairing-token': who,
          'x-prom-owner-consent': mac,
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    for (const actor of ['agent', 'channel', 'paired', 'timer']) assert.equal((await call(actor)).status, 403);
    const state: any = await (await call('desktop')).json();
    assert.equal(state.mode, 'off');
    const settings = { action: 'configure', generation: state.generation, mode: 'approved', enabled: [...lanes] };
    assert.equal((await call('desktop', settings)).status, 403);
    assert.equal((await call('agent', settings)).status, 403);
    const mac = mintConsent(
      token,
      'POST',
      base,
      createHash('sha256').update(JSON.stringify(settings)).digest('hex'),
    );
    assert.equal((await call('desktop', { ...settings, mode: 'observe' }, mac)).status, 403);
    assert.equal((await call('desktop', settings, mac)).status, 200);
    assert.equal((await call('desktop', settings, mac)).status, 403);
    const id = j.admit({ origin: 'owner', session: 's', turn: 'a', task: 'a', stamp: 1, message: 'Use Celsius' })!;
    sources.set(id, 'Use Celsius');
    j.finish(id, { errors: [], offered: [], read: [], outcome: 'unknown' });
    const generation = j.view().gen;
    const resp = await call('paired-owner', { action: 'review', generation });
    assert.equal(resp.status, 200);
    const r: any = await resp.json();
    assert.equal(r.cases.length, 1);
    const apply = { action: 'apply', generation, id: r.cases[0].id, version: r.cases[0].version };
    assert.equal((await call('desktop', apply, '', base.toUpperCase())).status, 403);
    assert.equal((await call('paired-owner', { ...apply, owner: 'other' })).status, 409);
    assert.equal((await call('paired-owner', apply)).status, 200);
    assert.equal((await call('paired-owner', apply)).status, 409);
    assert(fs.readFileSync(path.join(root, 'USER.md'), 'utf8').includes('Use Celsius'));
    console.log(
      'PASS HTTP: no plain, agent, timer or channel authority; exact desktop proof, paired owner, replay and scope fences',
    );
  } finally {
    setConsentKeySourceForTests(null);
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
