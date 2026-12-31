// A gateway that hands over to its replacement can drain for a long time. It kept
// mirroring the audit folder meanwhile, so two gateways did the same work.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startAuditMaterializer, stopAuditMaterializer } from './materializer';

const pending = new Set<unknown>();
const real = { setTimeout, clearTimeout, setInterval, clearInterval };
const start = () => { const timer = { unref() {} }; pending.add(timer); return timer; };
const clear = (timer: unknown) => { pending.delete(timer); };
Object.assign(globalThis, { setTimeout: start, setInterval: start, clearTimeout: clear, clearInterval: clear });
try {
  delete process.env.PROMETHEUS_AUDIT_MATERIALIZER_DISABLED;
  const options = { workspacePath: 'unused', configDir: 'unused' };
  startAuditMaterializer(options);
  assert.equal(pending.size, 2, 'a first run and a repeating run are scheduled');
  stopAuditMaterializer();
  assert.equal(pending.size, 0, 'stopping cancels both, so no run can start later');
  startAuditMaterializer(options);
  assert.equal(pending.size, 2, 'it can start again');
  stopAuditMaterializer();
} finally {
  Object.assign(globalThis, real);
}

const server = fs.readFileSync(path.join(__dirname, '..', 'server-v2.ts'), 'utf8');
const hook = server.slice(server.indexOf('stopSchedulersForHandoff: () => {'));
assert.ok(hook.slice(0, hook.indexOf('return handOverComputers()')).includes('stopAuditMaterializer()'), 'the handover stops the mirror');
console.log('audit mirror handoff regression passed');
