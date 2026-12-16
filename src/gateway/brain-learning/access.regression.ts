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
  app.post('/api/owner-consent/lock', (_req, res) => res.json({ ok: true }));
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

    // Native owner window: text comes from the signed body and a version-bound
    // gateway preview. Renderer-supplied detail is ignored and cannot widen consent.
    const { createOwnerConsent } = require('../../../electron/owner-consent.js');
    const handlers = new Map<string, any>();
    let shown = '';
    let windows = 0;
    class FakeWindow {
      d = false;
      webContents = { setWindowOpenHandler() {}, on() {} };
      constructor() {
        windows++;
      }
      setContentProtection() {}
      on() {}
      once() {}
      isDestroyed() {
        return this.d;
      }
      destroy() {
        this.d = true;
      }
      async loadURL(u: string) {
        shown = decodeURIComponent(u.slice(u.indexOf(',') + 1));
        const code = /const k="([A-Z0-9]{6})"/.exec(shown)![1];
        setImmediate(() => handlers.get('owner-consent:submit')({ sender: this.webContents }, code));
      }
    }
    const native = createOwnerConsent({
      BrowserWindow: FakeWindow,
      app: { commandLine: { hasSwitch: () => false } },
      ipcMain: { handle: (name: string, fn: any) => handlers.set(name, fn) },
      ownerToken: token,
      getGatewayUrl: () => origin,
      getParent: () => null,
    });
    const id2 = j.admit({ origin: 'owner', session: 's', turn: 'b', task: 'b', stamp: 2, message: 'Use metric units by default' })!;
    sources.set(id2, 'Use metric units by default');
    j.finish(id2, { errors: [], offered: [], read: [], outcome: 'unknown' });
    const g2 = j.view().gen;
    const listed: any = await (await call('paired-owner', { action: 'review', generation: g2 })).json();
    const target = listed.cases.find((c: any) => c.phase === 'open' && c.after.includes('Use metric'));
    assert(target, 'a reviewable memory case exists');
    const applyBody = { action: 'apply', generation: g2, id: target.id, version: target.version };
    const declineBody = { action: 'decline', generation: g2, id: target.id, version: target.version };
    const profile = () => fs.readFileSync(path.join(root, 'USER.md'), 'utf8');
    const before = profile();
    // 1. The renderer claims "apply" but the signed body is a decline: the window shows the decline.
    const declineHeader = await native.request({
      method: 'POST',
      path: base,
      body: JSON.stringify(declineBody),
      detail: 'Apply: remember Use metric units by default',
    });
    assert(shown.includes('Decline this Brain suggestion'));
    assert(!shown.includes('Apply: remember'), 'renderer detail is never shown for Brain decisions');
    assert(shown.includes('Lane: Memory'));
    // 2. That consent cannot authorize a different operation (apply) on the same case.
    const swapped = await call('desktop', applyBody, declineHeader);
    assert.equal(swapped.status, 403, 'consent for a decline cannot authorize an apply');
    assert.equal(profile(), before);
    // 3. A forged or stale version opens no window and mints no consent.
    const opened = windows;
    await assert.rejects(
      native.request({ method: 'POST', path: base, body: JSON.stringify({ ...applyBody, version: 'forged' }), detail: '' }),
      /changed/,
    );
    await assert.rejects(
      native.request({ method: 'POST', path: base, body: JSON.stringify({ ...applyBody, generation: 'old' }), detail: '' }),
      /changed/,
    );
    assert.equal(windows, opened, 'no approval window for a mismatched preview');
    assert.equal((await call('desktop', undefined, '', base + '/preview?id=' + target.id + '&version=forged')).status, 409);
    assert.equal((await call('agent', undefined, '', base + '/preview')).status, 403);
    // 4. The apply window shows the exact change from the gateway preview, not renderer text.
    const applyHeader = await native.request({
      method: 'POST',
      path: base,
      body: JSON.stringify(applyBody),
      detail: 'Snooze this suggestion',
    });
    assert(shown.includes('Apply this Brain change'));
    assert(shown.includes('After applying:') && shown.includes('Use metric units by default'));
    assert(!shown.includes('Snooze this suggestion'));
    // Settings: heading and lanes come from the body.
    await assert.rejects(
      native.request({ method: 'POST', path: base, body: JSON.stringify({ action: 'configure', generation: g2, mode: 'root', enabled: [] }), detail: '' }),
      /not valid/,
    );
    await native.request({
      method: 'POST',
      path: base,
      body: JSON.stringify({ action: 'configure', generation: g2, mode: 'observe', enabled: ['memory'] }),
      detail: 'Turn Brain off',
    });
    assert(shown.includes('Set Brain to Observe') && shown.includes('Lanes: Memory ('));
    assert(!shown.includes('Turn Brain off'));
    const applied = await call('desktop', applyBody, applyHeader);
    assert.equal(applied.status, 200);
    assert(profile().includes('Use metric units by default'));
    // Undo: the gateway's saved view is already oriented (before = live, after = restored).
    const state2: any = await (await call('desktop')).json();
    const saved = state2.cases.find((c: any) => c.id === target.id);
    assert.equal(saved.phase, 'saved');
    const undoBody = { action: 'undo', generation: state2.generation, id: saved.id, version: saved.version };
    const undoHeader = await native.request({ method: 'POST', path: base, body: JSON.stringify(undoBody), detail: '' });
    assert(shown.includes('Undo this saved Brain change'));
    const [current, restored] = shown.split('After undo:');
    assert(restored, 'undo preview names the restored state');
    assert(current.includes('Use metric units by default'), 'current text is the live saved change');
    assert(!restored.split('</p>')[0].includes('Use metric units by default'), 'undo result does not show the change it removes');
    assert.equal((await call('desktop', undoBody, undoHeader)).status, 200);
    assert(!profile().includes('Use metric units by default'));
    // Exact text only: an oversized change is refused, never shown truncated.
    const { brainConsentView, BRAIN_PREVIEW_MAX } = require('../../../electron/owner-consent.js');
    const big = { id: 'x', version: 'v', lane: 'memory', kind: 'add', before: '', after: 'a'.repeat(BRAIN_PREVIEW_MAX + 1) };
    assert.throws(
      () => brainConsentView({ action: 'apply', generation: 'g', id: 'x', version: 'v' }, { generation: 'g', case: big }),
      /too large/,
    );
    const fits = brainConsentView(
      { action: 'apply', generation: 'g', id: 'x', version: 'v' },
      { generation: 'g', case: { ...big, after: 'b'.repeat(BRAIN_PREVIEW_MAX - 1) + 'Z' } },
    );
    assert(fits.detail.endsWith('b'.repeat(10) + 'Z'), 'bounded text is shown in full');
    console.log('PASS native consent: body-derived action and lanes, version-bound preview, mismatched detail cannot authorize');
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
