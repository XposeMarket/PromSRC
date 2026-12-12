import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { getFileWebMemoryTools } from '../tools/defs/file-web-memory';
import { parseDirectExecCommand, ProcessSupervisor, resolveCommandEnv } from './supervisor';
import { ProcessRunStore } from './store';
import { CommandTiming } from './command-timing';
import { needsCleanSearchStdin } from './literal-command';
import { disposeWarmPowerShell, getWarmPowerShellStats, prewarmPowerShell } from './warm-powershell';
import type { ProcessSpawnInput } from './types';

assert.equal(needsCleanSearchStdin("cd dir; rg -n 'a|b' src -g '*.gd'; rg -F -e foo -- ."), false);
for (const cmd of ["rg -n 'a|b' -g '*.gd'", 'rg -e foo --glob bar', 'rg -n foo src; rg bar', 'rg --unknown value kind', 'rg.exe foo | select -First 2']) {
  assert.equal(needsCleanSearchStdin(cmd), true, cmd);
}

assert.deepEqual(parseDirectExecCommand("rg -n 'save_path|freight04.cfg' -g '*.gd' -g '!tests/**'"), ['rg','-n','save_path|freight04.cfg','-g','*.gd','-g','!tests/**']);
assert.deepEqual(parseDirectExecCommand("node -e 'console.log(''it works'')'"), ['node','-e',"console.log('it works')"]);
assert.deepEqual(parseDirectExecCommand("git.exe  log\t'--format=%h  %s'"), ['git','log','--format=%h  %s']);
for (const cmd of ["'git' status", '"node" script', 'rg "a"b', "rg 'a'b", 'rg "a$x"', 'rg `x', 'rg --% x', "rg 'a' | select -First 1", "rg 'x'; echo yes", "node -e 'a\"b'", "rg ''", "rg 'unclosed", "rg 'a' > x", "rg ‘x’", 'git status # comment', 'rg a\nrg b', 'npm test']) {
  assert.equal(parseDirectExecCommand(cmd), null, cmd);
}
const tools = getFileWebMemoryTools().map(t => t.function);
assert.match(tools.find(t => t.name === 'workspace_run').description, /workspace_read.*read_files_batch/);
assert.match(tools.find(t => t.name === 'workspace_read').description, /Get-Content.*batch_read/);
const input = 'warn\x01other\x01id:S\x02é\x01id:E\x02tail';
for (let i = 0; i <= input.length; i++) {
  const clock = new CommandTiming('id');
  assert.equal(clock.filterStderr(input.slice(0, i)) + clock.filterStderr(input.slice(i)) + clock.flush(), 'warn\x01otherétail');
}
const interrupted = new CommandTiming('id');
assert.equal(interrupted.filterStderr('x\x01id:') + interrupted.flush(), 'x\x01id:');
assert.equal(interrupted.report('cold-ps', true).drainMs, null);

async function main() {
  if (process.platform !== 'win32') return console.log('PASS: parser, native guidance and timing stream (Windows spawn checks skipped)');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-fast-'));
  const cwd = path.join(root, 'file space');
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(cwd, 'one.gd'), 'save_path\nfreight04.cfg\n');
  const sup = new ProcessSupervisor(new ProcessRunStore(path.join(root, 'runs')));
  const reports = new Map<string, ReturnType<CommandTiming['report']>>();
  const info = console.info;
  const previous = process.env.PROMETHEUS_COMMAND_TIMING;
  process.env.PROMETHEUS_COMMAND_TIMING = '1';
  console.info = (line, ...rest) => {
    if (typeof line !== 'string' || !line.startsWith('[command-timing] ')) return info(line, ...rest);
    const row = JSON.parse(line.slice('[command-timing] '.length));
    reports.set(row.runId, row);
  };
  async function run(command: string, extra: Partial<ProcessSpawnInput> = {}) {
    const chunks: string[] = [];
    const managed = await sup.spawn({ command, cwd, timeoutMs: 15000, onOutput: e => chunks.push(e.chunk), ...extra });
    const result = await managed.wait();
    assert.equal(managed.record.command, command);
    const phases = reports.get(managed.runId)!;
    assert.ok(phases && phases.totalMs! >= phases.launchToExitMs! && phases.drainMs !== null);
    assert.doesNotMatch(JSON.stringify(phases), /save_path|file space|warn/);
    assert.doesNotMatch(chunks.join('') + result.stderr + result.stdout, /\x01run_/);
    return { ...result, phases };
  }
  async function ready() {
    prewarmPowerShell('powershell.exe', resolveCommandEnv(), cwd);
    for (let i = 0; i < 100 && !getWarmPowerShellStats().ready; i++) await new Promise(r => setTimeout(r, 100));
    assert.ok(getWarmPowerShellStats().ready, 'need an available spare to exercise stdin regression');
  }
  try {
    await ready();
    const warm = await run("[Console]::Error.Write('warn'); Write-Output 'done'");
    assert.equal(warm.phases.route, 'warm-ps');
    assert.equal(warm.stderr, 'warn');
    assert.equal(warm.stdout, 'done');
    assert.ok(warm.phases.shellReadyMs !== null && warm.phases.scriptMs !== null && warm.phases.shellExitMs !== null);
    const silent = await run('$x = 9');
    assert.equal(silent.phases.firstOutputMs, null);
    assert.equal(silent.phases.lastOutputMs, null);
    assert.notEqual(silent.phases.scriptMs, null);
    const node = await run("node -e 'console.log(''it works'')'");
    assert.equal(node.stdout, 'it works');
    assert.equal(node.phases.route, 'direct');
    assert.equal((await run("git '--version'")).phases.route, 'direct');
    const failure = await run('cmd /c exit 7; Write-Output after');
    assert.equal(failure.exitCode, 7);
    assert.notEqual(failure.phases.scriptMs, null);
    assert.equal((await run('exit 6')).phases.scriptMs, null);
    if (spawnSync('rg', ['--version'], {env:resolveCommandEnv()}).error) return console.log('PASS: Windows timing/direct; no rg available, search spawn skipped');
    await ready();
    const query = "rg -n 'save_path|freight04.cfg' -g '*.gd'";
    const native = await run(query);
    const explicit = await run(query + ' .');
    assert.equal(native.phases.route, 'direct');
    assert.equal(native.exitCode, 0);
    assert.match(native.stdout, /save_path/);
    const normalize = (s:string) => s.replace(/^\.\\/gm, '').replace(/\r/g,'');
    assert.equal(normalize(native.stdout), normalize(explicit.stdout));
    await ready();
    const scoped = await run(query + ' .', {shell:'powershell'});
    assert.equal(scoped.phases.route, 'warm-ps');
    assert.equal(normalize(scoped.stdout), normalize(native.stdout));
    await ready();
    const ps = await run(query, {shell:'powershell'});
    assert.equal(ps.phases.route, 'cold-ps');
    assert.equal(normalize(ps.stdout), normalize(native.stdout));
    assert.equal(ps.stderr, '');
    assert.notEqual(ps.phases.scriptMs, null);
    await ready();
    const mixed = await run(`Set-Location .; ${query} | Select-Object -First 2`);
    assert.equal(normalize(mixed.stdout), normalize(native.stdout));
    assert.equal((await run("rg 'nothing-here' -g '*.gd'")).exitCode, 1);
    assert.equal((await run("'pipeonly' | rg 'pipeonly'")).stdout, 'pipeonly');
    assert.equal((await run("rg 'pipeonly'", {input:'pipeonly\n'})).stdout, 'pipeonly');
    console.log('PASS: implicit/explicit parity, warm/cold, pipes, native routing and phase integrity', {direct:native.phases, shell:ps.phases, warm:warm.phases});
  } finally {
    console.info = info;
    if (previous === undefined) delete process.env.PROMETHEUS_COMMAND_TIMING; else process.env.PROMETHEUS_COMMAND_TIMING = previous;
    disposeWarmPowerShell();
    fs.rmSync(root, { recursive:true, force:true });
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
