import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'learning-pipeline-'));
process.env.PROMETHEUS_DATA_DIR = tmp;
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(tmp, 'workspace');
process.env.PROMETHEUS_REQUIRE_ACCOUNT = '0';
const intake: typeof import('./intake') = require('./intake');
const { j, root } = intake.environment();
const session: typeof import('../session') = require('../session');
const { request, service } = require('./gateway');
const { inspectNow } = require('./maintenance');
try {
  assert(path.resolve(root) === path.join(tmp, 'workspace'));
  assert(j.file.startsWith(tmp));
  assert(session.getSessionStorageDirectory().startsWith(tmp));
  fs.mkdirSync(root, { recursive: true });
  const sessionId = 'native_owner',
    message = 'Use Celsius',
    t = { turnId: 'T1' },
    stamp = Date.now();
  j.configure('approved', ['memory', 'workflow', 'skills']);
  intake.startEpisode(t, sessionId, message, stamp);
  assert.equal(j.view().events.length, 0);
  intake.stampOrigin(t, 'client-1');
  j.configure('off', []);
  j.configure('approved', ['memory', 'workflow', 'skills']);
  intake.startEpisode(t, sessionId, message, stamp);
  assert.equal(j.view().events.length, 0, 'stale origin');
  session.getSession(sessionId);
  const proof = require('node:crypto').randomBytes(32).toString('hex');
  require('../../security/secure-access-owner').captureGatewayOwnerSecrets({
    PROMETHEUS_SECURE_ACCESS_OWNER_TOKEN: proof,
  });
  const owner = { headers: { cookie: `prom_sa_owner=${proof}` }, body: {} } as any;
  for (const req of [
    { headers: {}, body: {} },
    { ...owner, body: { callerContext: {} } },
    { ...owner, body: { selectedSkillIds: ['force'] } },
  ]) {
    intake.stampChat(req as any, t, sessionId, 'not-eligible', false);
    intake.startEpisode(t, sessionId, message, stamp);
    assert.equal(j.view().events.length, 0);
  }
  intake.stampChat(owner, t, sessionId, 'client-2', false);
  intake.startEpisode(t, sessionId, message, stamp);
  session.addMessage(
    sessionId,
    { role: 'user', content: message, timestamp: stamp },
    { disableCompactionCheck: true, disableMemoryFlushCheck: true },
  );
  intake.endEpisode(t, [], [], true, root);
  assert.equal(j.view().events.length, 1);
  inspectNow(true);
  const first = request(service()).cases[0];
  assert(first?.after.includes('Celsius'));
  const stored = session.getSession(sessionId);
  stored.history[0].content = 'Changed request';
  assert.throws(() =>
    request(service(), { generation: j.view().gen, action: 'apply', id: first.id, version: first.version }),
  );
  assert(
    !fs.existsSync(path.join(root, 'USER.md')) ||
      !fs.readFileSync(path.join(root, 'USER.md'), 'utf8').includes('Celsius'),
  );
  intake.revokeSession(sessionId);
  assert(!j.view().cases.length);
  process.env.PROMETHEUS_REQUIRE_ACCOUNT = '1';
  assert.throws(() => intake.environment(), /Account unavailable/);
  process.env.PROMETHEUS_REQUIRE_ACCOUNT = '0';
  console.log(
    'PASS native session message, stale generation, untrusted turn, exact source recheck, maintenance, revoke',
  );
} finally {
  try {
    fs.rmSync(tmp, { force: true, recursive: true });
  } catch {}
}
