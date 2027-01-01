import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import express from 'express';

async function worker(home: string) {
  process.env.PROMETHEUS_DATA_DIR = home;
  process.env.PROMETHEUS_WORKSPACE_DIR = path.join(home, 'workspace');
  process.env.PROMETHEUS_PREVIEW_MODE = '1';
  fs.mkdirSync(process.env.PROMETHEUS_WORKSPACE_DIR, { recursive: true });
  const { captureGatewayOwnerSecrets } = await import('../../security/secure-access-owner');
  captureGatewayOwnerSecrets({ PROMETHEUS_SECURE_ACCESS_OWNER_TOKEN: randomBytes(32).toString('hex'), PROMETHEUS_PAIRING_ADMIN_TOKEN: randomBytes(32).toString('hex') });
  const sessions = await import('../session');
  const projects = await import('../projects/project-store');
  const pairs = await import('../pairing/pairing-store');
  const grants = await import('../pairing/pairing-owner-provenance');
  const request = pairs.createPendingRequest({ challengeId: pairs.createPairingChallenge().id, deviceName: 'Test', deviceFingerprint: 'fixture', userAgent: 'fixture', ipHint: 'local' });
  const paired = pairs.approvePendingRequest(request.id)!;
  const app = express();
  app.use(express.json({ limit: '4mb' }), (await import('../routes/projects.router')).router);
  const portFile = path.join(home, 'fixture-port');
  const server = app.listen(fs.existsSync(portFile) ? Number(fs.readFileSync(portFile, 'utf8')) : 0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  fs.writeFileSync(portFile, new URL(origin).port);
  const post = (action: string, body: any) => fetch(`${origin}/api/ownership/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Pairing-Token': paired.deviceToken, Origin: home.endsWith('destination') ? 'https://sender.example' : origin }, body: JSON.stringify(body) });
  assert.equal((await post('identity', {})).status, 403);
  assert.ok(grants.grantDeviceOwnerProvenance(paired.device.id));
  const { getApprovalQueue } = require('../verification-flow') as typeof import('../verification-flow');
  const { resolveApprovalDecision } = require('../approval-actions') as typeof import('../approval-actions');
  process.on('message', async ({ action, body }: any) => {
    try {
      if (action === 'seed') {
        const p = projects.createProject('Studio');
        projects.updateProject(p.id, { instructions: 'Keep the studio inventory intact.' });
        sessions.addMessage('first_chat', { role: 'user', content: 'original', timestamp: Date.now() });
        sessions.flushSession('first_chat');
        projects.attachSessionToProject(p.id, 'first_chat');
        const store = (await import('../resources/resource-store')).getResourceStore();
        const upload = store.attachUploadedAttachment({ threadId: 'first_chat', name: 'example.png', mimeType: 'image/png', base64: 'AQIDBA==' });
        store.setPinned('first_chat', upload.resource.id, true);
        store.registerArtifact('first_chat', { id: 'report', title: 'Report', content: 'verified content' });
        store.flushSync();
        const raw = path.join(home, '.prometheus/tool-observations/raw/first_chat');
        fs.mkdirSync(raw, { recursive: true });
        fs.writeFileSync(path.join(raw, 'toolobs_test.txt'), Buffer.alloc(9 * 1024 * 1024, 65));
        process.send!({ value: p.id });
      } else if (action === 'warm') {
        projects.listProjects();
        assert.equal(projects.findProjectBySessionId('first_chat'), null);
        process.send!({ value: true });
      } else if (action === 'read') {
        const chat = sessions.getSession('first_chat');
        assert.equal(projects.findProjectBySessionId(chat.id)?.id, body.subject);
        assert.match(projects.buildProjectContextBlock(chat.id) || '', /Keep the studio inventory intact/);
        assert.equal((await import('./chat-location')).sessionLocation(chat).projectId, body.subject);
        const store = (await import('../resources/resource-store')).getResourceStore(chat.workspace);
        const rows = store.listThreadResources('first_chat');
        const image = rows.find(r => r.title === 'example.png')!;
        assert.ok(image.pinned);
        assert.equal(store.referenceContent(image.id, image.currentVersionId!).bytes.toString('base64'), 'AQIDBA==');
        assert.equal(store.getThreadResourceContent('first_chat', rows.find(r => r.title === 'Report')!.id).text, 'verified content');
        process.send!({ value: chat.history[0].content });
      } else {
        const answering = action === 'authorize' && home.endsWith('destination');
        const pending = post(action, body);
        if (answering) {
          for (let i = 0; ; i++) {
            if (i === 500) throw Error('No destination approval card');
            const card = getApprovalQueue().listPending().find(c => c.approvalKind === 'remote_computer');
            if (card) {
              assert.ok(card.remoteComputer?.facts?.includes(`Inventory ${body.plan.digest.slice(0, 12)}`));
              assert.ok(resolveApprovalDecision({ approvalId: card.id, decision: body.reject ? 'rejected' : 'approved', ownerVerified: true }).success);
              break;
            }
            await new Promise(resolve => setTimeout(resolve, 10));
          }
        }
        const response = await pending;
        const value: any = await response.json();
        if (!response.ok) throw Error(`${response.status}: ${value.error}`);
        process.send!({ value });
      }
    } catch (error: any) { process.send!({ error: error.message }); }
  });
}
async function run() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-test-'));
  const children = new Set<ReturnType<typeof fork>>();
  const keys = new Map<string, string>();
  function boot(name: string) {
    if (!keys.has(name)) keys.set(name, randomBytes(32).toString('hex'));
    const child = fork(__filename, [path.join(root, name)], { execArgv: ['--import', 'tsx'], stdio: ['pipe','inherit','inherit','ipc'], env: { ...process.env, PROMETHEUS_ELECTRON_MANAGED: '1', PROMETHEUS_VAULT_KEY_STDIN: '1', PROMETHEUS_VAULT_OS_PROTECTED: '1' } });
    child.stdin!.end(keys.get(name) + '\n');
    children.add(child);
    const send = (action: string, body: any = {}) => new Promise<any>((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error('No response: ' + action)), 90000);
      child.once('message', (msg: any) => { clearTimeout(timeout); if (msg.error) reject(Error(msg.error)); else resolve(msg.value); });
      child.send({ action, body });
    });
    return { send, stop: () => new Promise<void>(resolve => { child.once('exit', () => { children.delete(child); resolve(); }); child.kill(); }) };
  }
  try {
    let a = boot('source'), b = boot('destination');
    const [from, to] = await Promise.all([a.send('identity'), b.send('identity')]);
    const subject = await a.send('seed');
    // Wait for initial audit materialization before confirming the inventory.
    await new Promise(resolve => setTimeout(resolve, 2500));
    const { plan } = await a.send('preview', { source: from.gateway, destination: to.gateway, kind: 'project', subject });
    await a.send('authorize', { plan, confirm: plan.digest, peerKey: to.publicKey });
    await assert.rejects(b.send('authorize', { plan, confirm: plan.digest, peerKey: from.publicKey, reject: true }), /403/);
    await b.send('authorize', { plan, confirm: plan.digest, peerKey: from.publicKey });
    const data = await a.send('start', { plan });
    const { missing } = await b.send('receive', { plan, ...data });
    assert.ok(missing.length > 16);
    await assert.rejects(b.send('upload', { plan, signature: data.signature, index: 0, data: 'AAAA' }), /Corrupt part/);
    for (const index of missing) {
      const part = await a.send('part', { plan, index });
      await b.send('upload', { plan, signature: data.signature, index, ...part });
      if (index === 1) {
        await b.stop(); b = boot('destination');
        assert.deepEqual((await b.send('receive', { plan, ...data })).missing, missing.slice(2));
      }
    }
    const ready = await b.send('prepare', { plan, signature: data.signature });
    await assert.rejects(a.send('retire', { plan, signature: data.signature }), /Invalid peer/);
    const retired = await a.send('retire', { plan, signature: ready.signature });
    await assert.rejects(a.send('cancel', { plan }), /Conflicting/);
    await a.stop(); await b.stop();
    b = boot('destination');
    await b.send('warm');
    const active = await b.send('activate', { plan, signature: retired.signature });
    assert.equal(active.phase, 'active');
    assert.equal(await b.send('read', { subject }), 'original');
    await b.stop(); b = boot('destination');
    assert.equal(await b.send('read', { subject }), 'original');
    assert.ok(fs.readFileSync(path.join(root, 'destination/.prometheus/tool-observations/raw/first_chat/toolobs_test.txt')).equals(Buffer.alloc(9 * 1024 * 1024, 65)));
    a = boot('source');
    await assert.rejects(a.send('read'), /read-only/);
    assert.equal((await a.send('ack', { plan, signature: active.signature })).phase, 'forwarded');
    await a.stop(); await b.stop();
    console.log('PASS paired relay: stale receipt, restart after retirement, source offline, destination persistence and late acknowledgment');
  } finally { for (const child of children) child.kill(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); }
}
(process.argv[2] ? worker(process.argv[2]) : run()).catch(e => { console.error(e); process.exit(1); });
