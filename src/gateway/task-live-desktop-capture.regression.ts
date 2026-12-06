import assert from 'node:assert/strict';
import { captureTaskDesktop } from './task-live-desktop-capture';

async function regression() {
  const bounds = { left: -100, top: 20, width: 300, height: 200 };
  const shot = { png: Buffer.from('test pixels'), bounds, devicePixelRatio: 1 };
  const hits: string[] = [];
  let handles = [10,10], version = 3, refuse = false;
  const backend = {
    gatherContext: async () => ({activeWindow: {handle: handles.shift()}} as any),
    capture: async () => { hits.push('standard'); return shot; },
  };
  const helper = {
    available: false, protocolVersion: async () => version,
    foregroundWindow: async () => ({exists:true, handle:handles.shift()!}),
    capture: async () => { hits.push('helper'); if (refuse) throw Error('capture refused'); return shot; },
  };
  for (const [present, v, expected] of [[false,3,'standard'],[true,2,'standard'],[true,3,'helper']] as const) {
    helper.available = present; version = v; handles = [10,10];
    const result = await captureTaskDesktop(backend,helper);
    assert.deepEqual(result, { bytes:shot.png, bounds, target:'10', motionTarget:undefined });
    assert.deepEqual(hits.splice(0),[expected]);
  }
  handles = [10,11]; await assert.rejects(captureTaskDesktop(backend, helper), /changed/);
  assert.deepEqual(hits.splice(0), ['helper']);
  handles = [0]; await assert.rejects(captureTaskDesktop(backend,helper), /No foreground/);
  version = 0; await assert.rejects(captureTaskDesktop(backend,helper), /unavailable/); assert.deepEqual(hits,[]);
  version = 3; handles = [10]; refuse = true;
  await assert.rejects(captureTaskDesktop(backend,helper), /refused/); assert.deepEqual(hits,['helper']);
  console.log('PASS desktop capture selection, bounds, changed target and refusal isolation');
}
regression().catch(e=>{console.error(e);process.exitCode=1;});
