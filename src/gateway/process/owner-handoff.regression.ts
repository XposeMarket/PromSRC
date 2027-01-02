// Terminal commands across a gateway handoff (#1249 rebuild,
// plans/gateway-load/TERMINAL-HANDOFF.md). The predecessor gateway is a real
// child process with its own supervisor and real commands; this process is
// the replacement. Ownership is a gateway generation (id + pid + start time),
// never a bare PID; the replacement follows the predecessor's commands on
// disk (including ones started after its startup sweep), never controls them,
// and retires them only once that generation is gone.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generationAlive } from './owner-generation';
import { ProcessRunStore } from './store';
import { ProcessSupervisor } from './supervisor';
import type { ProcessRunRecord } from './types';

const [, script, role, rootArg] = process.argv;
const ownStart = Math.round(performance.timeOrigin);

function waitFor(file: string, ms = 30_000): string {
  const end = Date.now() + ms;
  while (!fs.existsSync(file)) {
    if (Date.now() > end) throw Error(`timed out waiting for ${path.basename(file)}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  return fs.readFileSync(file, 'utf8');
}
// A command that runs (in cwd = root) until its release file appears.
const held = (_root: string, release: string) => `node held.cjs ${release}`;
const HELD_SCRIPT = "const f=require('fs');setInterval(()=>{if(f.existsSync(process.argv[2]))process.exit(0)},20)";

async function predecessor(root: string): Promise<void> {
  const sup = new ProcessSupervisor(new ProcessRunStore(root));
  await sup.ready();
  const a = await sup.spawn({ command: held(root, 'release-a'), sessionId: 'session-a', cwd: root, timeoutMs: 60_000 });
  const c = await sup.spawn({ command: held(root, 'release-never'), sessionId: 'session-a', cwd: root, timeoutMs: 60_000 });
  fs.writeFileSync(path.join(root, 'owner-ready'), JSON.stringify({ a: a.record.runId, c: c.record.runId }));
  waitFor(path.join(root, 'spawn-late'));
  const b = await sup.spawn({ command: held(root, 'release-b'), sessionId: 'session-b', cwd: root, timeoutMs: 60_000 });
  fs.writeFileSync(path.join(root, 'late-ready'), b.record.runId);
  await a.wait(); await b.wait();
  waitFor(path.join(root, 'owner-exit'));
  process.exit(0); // C still running: the gateway is gone mid-command
}

// A run whose gateway is gone and whose PID now belongs to another program. The
// OS is asked in the background: never a synchronous process start on the main
// thread, and nothing is retired until the answer is in.
async function recycledPid(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'process-recycled-'));
  const childProcess = require('node:child_process');
  const { execFile, execFileSync, spawnSync } = childProcess;
  let blocking = 0;
  childProcess.execFileSync = (...args: unknown[]) => { blocking++; return execFileSync(...args); };
  childProcess.spawnSync = (...args: unknown[]) => { blocking++; return spawnSync(...args); };
  // Hold the OS answer until the "not known yet" checks are done: ps on Linux
  // can answer before the replacement is ready, PowerShell on Windows cannot.
  let release!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; });
  childProcess.execFile = (file: string, args: string[], options: object, done: (...result: unknown[]) => void) => execFile(file, args, options, (...result: unknown[]) => { void released.then(() => done(...result)); });
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  try {
    const gone = { id: crypto.randomUUID(), pid: other.pid!, start: Date.now() - 600_000 };
    const store = new ProcessRunStore(root);
    const at = new Date().toISOString();
    store.writeRecord({ runId: 'run_0000000000000004', ownerGeneration: gone, command: 'x', cwd: root, mode: 'foreground', shell: 'powershell', shellCommand: 'x', state: 'running', startedAt: at, updatedAt: at, stdoutBytes: 0, stderrBytes: 0, outputPreview: '', outputSeq: 0 } as ProcessRunRecord);
    const first = generationAlive(gone);
    assert.equal(blocking, 0, 'checking another gateway started a process on the main thread');
    assert.equal(first, 'uncertain', 'nothing is known until the OS answers');
    const replacement = new ProcessSupervisor(new ProcessRunStore(root), { discoveryMs: 50 });
    await replacement.ready();
    assert.equal(replacement.get('run_0000000000000004')?.state, 'running', 'a run was retired on a guess');
    release();
    const retired = await replacement.wait('run_0000000000000004', { timeoutMs: 30_000 });
    assert.equal(retired?.reason, 'gateway_exit', 'a recycled PID kept an old run alive');
    assert.equal(generationAlive(gone), false);
    assert.equal(blocking, 0);
  } finally {
    Object.assign(childProcess, { execFile, execFileSync, spawnSync });
    other.kill();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function main(): Promise<void> {
  if (role === 'predecessor') return predecessor(rootArg);
  await recycledPid();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'process-owner-'));
  fs.writeFileSync(path.join(root, 'held.cjs'), HELD_SCRIPT);
  const store = new ProcessRunStore(root);
  const base: ProcessRunRecord = { runId: '', command: 'x', cwd: root, mode: 'foreground', shell: 'powershell', shellCommand: 'x', state: 'running', startedAt: new Date(Date.now() - 3_600_000).toISOString(), updatedAt: new Date().toISOString(), stdoutBytes: 0, stderrBytes: 0, outputPreview: '', outputSeq: 0 } as ProcessRunRecord;
  // A record from an earlier process that happened to have THIS process's PID.
  store.writeRecord({ ...base, runId: 'run_0000000000000001', ownerGeneration: { id: crypto.randomUUID(), pid: process.pid, start: ownStart - 600_000 } });
  // Same PID recycled almost immediately (start within the 2 s clock slack):
  // a different generation id on our own PID is never alive.
  store.writeRecord({ ...base, runId: 'run_0000000000000003', ownerGeneration: { id: crypto.randomUUID(), pid: process.pid, start: ownStart - 1500 } });
  // Legacy record without an owner generation: retired as before.
  store.writeRecord({ ...base, runId: 'run_0000000000000002' });
  const child = spawn(process.execPath, ['--import', 'tsx', script, 'predecessor', root], { stdio: ['ignore', 'ignore', 'pipe'] });
  let childErr = '';
  child.stderr!.on('data', d => { childErr += d; });
  const childExit = new Promise<number | null>(resolve => child.on('exit', resolve));
  let cPid: number | undefined;
  try {
    const { a, c } = JSON.parse(waitFor(path.join(root, 'owner-ready')));
    const replacement = new ProcessSupervisor(new ProcessRunStore(root), { discoveryMs: 50 });
    await replacement.ready();

    assert.equal(replacement.get('run_0000000000000001')?.state, 'exited', 'recycled PID does not keep an old generation alive');
    assert.equal(replacement.get('run_0000000000000003')?.state, 'exited', 'near-immediate PID reuse is not mistaken for this generation');
    assert.equal(replacement.get('run_0000000000000002')?.state, 'exited', 'legacy abandoned record retired');
    assert.equal(replacement.get(a)?.state, 'running', 'live predecessor command kept');
    assert.equal(replacement.get(c)?.state, 'running');
    cPid = replacement.get(c)?.pid;
    // No control transfer.
    assert.equal(replacement.isCarried(a), true);
    assert.equal(replacement.write(a, 'x'), false);
    assert.equal(replacement.cancel(a), false);
    assert.equal(replacement.closeStdin(a), false);

    // Command started by the predecessor after the replacement's startup sweep.
    fs.writeFileSync(path.join(root, 'spawn-late'), '1');
    const b = waitFor(path.join(root, 'late-ready'));
    assert.equal(replacement.get(b)?.state, 'running', 'late command discovered');
    const waitB = replacement.wait(b);
    fs.writeFileSync(path.join(root, 'release-b'), '1');
    assert.equal((await waitB)?.exitCode, 0, 'wait resolves on the disk exit');
    assert.equal(replacement.get(b)?.state, 'exited', 'get flips to exited');

    // Bounded and cancellable waits on a still-running carried command.
    assert.equal(await replacement.wait(a, { timeoutMs: 120 }), null, 'timeout ends the wait');
    const stop = new AbortController();
    const aborted = replacement.wait(a, { signal: stop.signal });
    stop.abort();
    assert.equal(await aborted, null, 'abort ends the wait');
    fs.writeFileSync(path.join(root, 'release-a'), '1');
    assert.equal((await replacement.wait(a, { timeoutMs: 20_000 }))?.exitCode, 0, 'finished command returns its exit, never null');

    // Two populated sessions stay separate.
    assert.deepEqual(replacement.listForSession('session-a').map(r => r.runId).sort(), [a, c].sort());
    assert.deepEqual(replacement.listForSession('session-b').map(r => r.runId), [b]);

    // Predecessor exits mid-command: C is retired once its generation is gone.
    fs.writeFileSync(path.join(root, 'owner-exit'), '1');
    assert.equal(await childExit, 0, childErr);
    const retired = await replacement.wait(c, { timeoutMs: 20_000 });
    assert.equal(retired?.reason, 'gateway_exit', 'abandoned command retired after its gateway exits');
    assert.equal(replacement.get(c)?.state, 'exited');
    assert.equal(replacement.isCarried(c), false);
    await new Promise(r => setTimeout(r, 150));
    assert.deepEqual(fs.readdirSync(path.join(root, 'owners')), [], 'finished generation journal removed');
    console.log('PASS owner generation: recycled PID, late command, disk exit, bounded waits, no control transfer, sessions, owner exit');
  } finally {
    if (child.exitCode === null) child.kill();
    if (cPid) { try { process.kill(cPid); } catch { /* already gone */ } }
    fs.writeFileSync(path.join(root, 'release-a'), '1'); fs.writeFileSync(path.join(root, 'release-b'), '1');
    await new Promise(r => setTimeout(r, 100));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
