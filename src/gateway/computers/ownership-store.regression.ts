import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

async function run() {
  const mode = process.argv[2] || 'source';
  const root = mode === 'source' ? fs.mkdtempSync(path.join(os.tmpdir(), 'two-stores-')) : process.argv[3];
  const home = path.join(root, mode === 'source' || mode === 'stale' ? 'a' : 'b');
  process.env.PROMETHEUS_DATA_DIR = home;
  process.env.PROMETHEUS_WORKSPACE_DIR = path.join(home, 'workspace');
  process.env.PROMETHEUS_PREVIEW_MODE = '1';
  fs.mkdirSync(process.env.PROMETHEUS_WORKSPACE_DIR, { recursive: true });
  const sessions = await import('../session');
  const projects = await import('../projects/project-store');
  const service = await import('./ownership-service');
  const { getGatewayIdentity } = await import('../gateway-identity');
  const roots = service.localRoots();
  assert(path.relative(home, roots.runtime).split(path.sep)[0] !== '..');
  assert.equal(roots.workspace, process.env.PROMETHEUS_WORKSPACE_DIR);
  const checkout = path.join(root, 'checkout');
  const child = (name: string, project = '') => {
    const result = spawnSync(process.execPath, ['--import', 'tsx', __filename, name, root, project], { encoding: 'utf8', timeout: 60000 });
    assert.equal(result.status, 0, result.stderr + result.stdout);
  };
  if (mode === 'setup') {
    fs.writeFileSync(path.join(root, 'peer.json'), JSON.stringify({ gateway: getGatewayIdentity().gatewayId, roots, approvedFolder: checkout }));
  } else if (mode === 'stale') {
    assert.throws(() => sessions.addMessage('thread_a', { role: 'user', content: 'stale', timestamp: 8 }), /read-only/);
    assert.throws(() => projects.deleteProject(process.argv[4]), /read-only/);
  } else if (mode === 'destination') {
    const p = projects.getProject(process.argv[4])!;
    assert.equal(p.workspacePath, checkout);
    assert.equal(fs.lstatSync(path.join(roots.runtime, 'sessions', 'thread_a.json')).nlink, 1);
    const location = await import('./chat-location');
    const actual = location.sessionLocation(sessions.getSession('thread_a'));
    assert.equal(actual.projectId, p.id);
    assert.equal(location.destinationChanged('thread_a', actual), false);
    assert.equal(location.destinationChanged('thread_a', { ...actual, ownerGatewayId: 'other' }), true);
    assert.equal(location.destinationChanged('thread_a', { ...actual, placementRevision: 'outdated' }), true);
    assert.equal(p.sessions.length, 2);
    assert.equal(fs.readFileSync(path.join(projects.getProjectWorkspaceDir(p.id), 'CONTEXT.md'), 'utf8'), 'notes');
    assert.deepEqual(sessions.getSession('thread_a').history.map(m => m.content), ['first', 'second']);
    assert.equal(sessions.getSession('single').history[0].content, 'standalone');
    assert(!sessions.sessionExists('unrelated'));
    sessions.addMessage('thread_a', { role: 'user', content: 'third', timestamp: Date.now() });
    assert(sessions.flushSession('thread_a'));
  } else if (mode === 'restart') {
    assert.equal(sessions.getSession('thread_a').history.at(-1)?.content, 'third');
  } else {
    try {
      fs.mkdirSync(checkout); fs.writeFileSync(path.join(checkout, 'work.txt'), 'unsaved work');
      child('setup');
      const peer = JSON.parse(fs.readFileSync(path.join(root, 'peer.json'), 'utf8'));
      const project = projects.createProject('Studio');
      for (const [id, content] of [['thread_a', 'first'], ['thread_a', 'second'], ['thread_b', 'other'], ['single', 'standalone'], ['unrelated', 'private']]) {
        sessions.addMessage(id, { role: 'user', content, timestamp: Date.now() });
        assert(sessions.flushSession(id));
      }
      for (const id of ['thread_a', 'thread_b']) assert(projects.attachSessionToProject(project.id, id));
      fs.writeFileSync(path.join(projects.getProjectWorkspaceDir(project.id), 'CONTEXT.md'), 'notes');
      assert.throws(() => service.transferPreview('chat', 'thread_a', peer.gateway), /containing project/);
      const { plan } = service.transferPreview('project', project.id, peer.gateway);
      assert.equal(await service.handoffToStore(plan, peer, 'start'), 'forwarded');
      assert.equal(await service.handoffToStore(plan, peer, 'resume'), 'forwarded');
      const single = service.transferPreview('chat', 'single', peer.gateway);
      assert.equal(await service.handoffToStore(single.plan, { ...peer, approvedFolder: undefined }, 'start'), 'forwarded');
      assert.throws(() => sessions.saveSession('single'), /read-only/);
      child('stale', project.id);
      child('destination', project.id);
      child('restart');
      assert.equal(fs.readFileSync(path.join(checkout, 'work.txt'), 'utf8'), 'unsaved work');
      console.log('PASS isolated source and destination stores: project, standalone, stale writes, restart, checkout preserved');
    } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }); }
  }
}
run().then(() => process.exit(0), e => { console.error(e); process.exit(1); });
