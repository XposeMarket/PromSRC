// Regression: shell-path commands run through pre-warmed powershell.exe spares
// with identical semantics to the cold path (output, UTF-8, exit codes, cwd,
// per-command isolation, timeouts) and are faster.
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ProcessSupervisor, resolveCommandEnv } from './supervisor';
import { ProcessRunStore } from './store';
import {
  WARM_RUNNER_SCRIPT,
  disposeWarmPowerShell,
  getWarmPowerShellStats,
  getWarmScriptDirForTest,
  prewarmPowerShell,
  resetWarmPowerShellStatsForTest,
  setWarmRunnerScriptForTest,
  warmSpareArgs,
} from './warm-powershell';

if (process.platform !== 'win32') {
  console.log('warm powershell regression: skipped (not Windows)');
  process.exit(0);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-warm-ps-'));
const cwdA = path.join(root, 'a b');
fs.mkdirSync(cwdA, { recursive: true });
const cwdU = path.join(root, 'caf\u00e9 \u2713');
fs.mkdirSync(cwdU, { recursive: true });
const sup = new ProcessSupervisor(new ProcessRunStore(path.join(root, 'runs')));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function run(command: string, extra: Record<string, unknown> = {}) {
  const t = performance.now();
  const managed = await sup.spawn({ command, cwd: cwdA, ...extra } as any);
  const exit = await managed.wait();
  return { exit, ms: performance.now() - t, record: (managed as any).record ?? null };
}

(async () => {
  // Cold baseline with warm disabled.
  process.env.PROMETHEUS_DISABLE_WARM_SHELL = '1';
  const cold: number[] = [];
  for (let i = 0; i < 3; i += 1) cold.push((await run('$x = 1; "cold $x" | Select-Object -First 1')).ms);
  // What a program started by the command sees on stdin. rg searches an inherited
  // pipe instead of the folder, so a spare must look exactly like a cold start.
  fs.writeFileSync(path.join(cwdA, 'stdin-probe.js'), "const s = require('fs').fstatSync(0); process.stdin.on('data', () => {}).on('end', () => console.log('pipe=' + s.isFIFO() + ' file=' + s.isFile() + ' eof'));");
  const stdinProbe = '$x = 1; node stdin-probe.js';
  const coldStdin = (await run(stdinProbe, { timeoutMs: 15000 })).exit.stdout;
  assert.equal(coldStdin, 'pipe=false file=false eof');
  delete process.env.PROMETHEUS_DISABLE_WARM_SHELL;

  prewarmPowerShell('powershell.exe', resolveCommandEnv(), cwdA);
  for (let i = 0; i < 40 && getWarmPowerShellStats().ready < 1; i += 1) await sleep(150);
  assert(getWarmPowerShellStats().ready >= 1, `prewarm should create ready spares: ${JSON.stringify(getWarmPowerShellStats())}`);

  // Defender (Trojan:Win32/Commando.B!ml) flagged the old base64 + Invoke-Expression
  // bootstrap. Spares now run a fixed runner file with -File; no decode-and-run anywhere.
  const dir = getWarmScriptDirForTest();
  assert(dir && fs.existsSync(path.join(dir, 'runner.ps1')), 'runner.ps1 should exist in the private dir');
  const argLine = warmSpareArgs(path.join(dir!, 'runner.ps1'), 'pipe-name').join(' ');
  assert(argLine.includes('-File'), argLine);
  for (const bad of [/invoke-expression/i, /frombase64string/i, /encodedcommand/i, /\biex\b/i, /-Command/]) {
    assert(!bad.test(argLine), `spare argv must not match ${bad}: ${argLine}`);
    assert(!bad.test(WARM_RUNNER_SCRIPT), `runner must not match ${bad}`);
  }

  const claimedAtStart = getWarmPowerShellStats().claimed;
  assert.equal((await run(stdinProbe, { timeoutMs: 15000 })).exit.stdout, coldStdin, 'warm stdin must match a cold start');
  assert.equal(getWarmPowerShellStats().claimed, claimedAtStart + 1, 'stdin probe should use a warm spare');

  // Output, pipelines and variables.
  let r = await run('$n = 2 + 3; "sum=$n" | Select-Object -First 1');
  assert.equal(r.exit.exitCode, 0);
  assert.equal(r.exit.stdout, 'sum=5');

  // cwd with a space and a quote-free path, both PS location and .NET cwd.
  r = await run('(Get-Location).Path; [System.Environment]::CurrentDirectory');
  assert.deepEqual(r.exit.stdout.split(/\r?\n/).map((s) => s.trim()), [cwdA, cwdA]);

  // UTF-8 round trip (script text and output).
  r = await run('"caf\u00e9 \u2014 \u2713"');
  assert.equal(r.exit.stdout, 'caf\u00e9 \u2014 \u2713');

  // Non-ASCII working directory.
  await sleep(700);
  const claimedBefore = getWarmPowerShellStats().claimed;
  r = await run('(Get-Location).Path', { cwd: cwdU });
  assert.equal(r.exit.exitCode, 0);
  assert.equal(r.exit.stdout.trim(), cwdU);
  assert(getWarmPowerShellStats().claimed > claimedBefore, 'non-ASCII cwd run should use a warm spare');

  // Per-command script files are removed once the process exits.
  await sleep(400);
  const leftovers = fs.readdirSync(dir!).filter((n) => n !== 'runner.ps1');
  assert.deepEqual(leftovers, [], `temp scripts should be deleted: ${leftovers.join(',')}`);

  // Exit codes: explicit exit, native nonzero, cmdlet error, stderr-only native success.
  assert.equal((await run('exit 7')).exit.exitCode, 7);
  assert.equal((await run('cmd /c exit 3')).exit.exitCode, 3);
  assert.equal((await run('Get-Item C:\\definitely\\missing\\pm 2>$null')).exit.exitCode, 1);
  r = await run('cmd /c "echo warn 1>&2" 2>&1; "done"');
  assert.equal(r.exit.exitCode, 0, 'stderr-only native output must stay exit 0');
  assert.match(r.exit.stdout, /done/);

  // Commands that never reach the wrapper's own exit must end like a cold start.
  for (const command of ['rg x && rg y', '"before"; return; "after"', '"before"; throw "boom"', '"before"; Get-Item C:\\definitely\\missing\\pm -ErrorAction Stop; "after"']) {
    process.env.PROMETHEUS_DISABLE_WARM_SHELL = '1';
    const want = (await run(command)).exit;
    delete process.env.PROMETHEUS_DISABLE_WARM_SHELL;
    await sleep(700);
    const claimed = getWarmPowerShellStats().claimed;
    const got = (await run(command)).exit;
    assert.equal(getWarmPowerShellStats().claimed, claimed + 1, `should use a warm spare: ${command}`);
    assert.deepEqual([got.exitCode, got.stdout], [want.exitCode, want.stdout], command);
  }

  // A missing cwd must stop the command, not run it in the spare's own directory.
  await sleep(700);
  r = await run('"ran in $pwd" | Select-Object -First 1', { cwd: path.join(root, 'gone') });
  assert.notEqual(r.exit.exitCode, 0);
  assert.equal(r.exit.stdout, '');

  // Isolation: variables and location do not leak between commands.
  await run('$global:pmLeak = 1; Set-Location C:\\');
  r = await run('"[$global:pmLeak]"; (Get-Location).Path');
  assert.equal(r.exit.stdout.split(/\r?\n/)[0].trim(), '[]');
  assert.equal(r.exit.stdout.split(/\r?\n/)[1].trim(), cwdA);

  // Timeout still kills the process.
  r = await run('Start-Sleep -Seconds 20; "never"', { timeoutMs: 1500 });
  assert.equal(r.exit.timedOut, true);
  assert(r.ms < 8000, `timeout should kill promptly, took ${r.ms.toFixed(0)}ms`);

  // stdin-driven runs keep the cold path and still work.
  r = await run('$input | ForEach-Object { "got $_" }', { input: 'hello\n' });
  assert.match(r.exit.stdout, /got hello/);

  // Speed: steady-state warm runs vs cold.
  const warm: number[] = [];
  for (let i = 0; i < 5; i += 1) {
    await sleep(900); // let the refill finish, as between real tool calls
    warm.push((await run('$x = 1; "warm $x" | Select-Object -First 1')).ms);
  }
  const med = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
  const stats = getWarmPowerShellStats();
  assert(stats.claimed >= 5, `expected warm claims, got ${JSON.stringify(stats)}`);
  assert(med(warm) < med(cold), `warm ${med(warm).toFixed(0)}ms should beat cold ${med(cold).toFixed(0)}ms`);

  // A runner that cannot start (Group Policy execution policy blocking -File,
  // say) must never break commands: they run cold, and after 3 early deaths the
  // pool turns itself off.
  disposeWarmPowerShell();
  resetWarmPowerShellStatsForTest();
  setWarmRunnerScriptForTest('[Console]::Error.WriteLine("blocked by policy"); exit 5\r\n');
  prewarmPowerShell('powershell.exe', process.env, cwdA);
  for (let i = 0; i < 30 && !getWarmPowerShellStats().disabled; i += 1) {
    r = await run('"still works"');
    assert.equal(r.exit.exitCode, 0, 'a broken runner must not fail commands');
    assert.equal(r.exit.stdout, 'still works');
    await sleep(700);
  }
  const broken = getWarmPowerShellStats();
  assert.equal(broken.disabled, true, `pool should disable itself: ${JSON.stringify(broken)}`);
  assert.equal(broken.claimed, 0, 'never claim a spare that did not report ready');
  assert.match(broken.lastStartupError, /blocked by policy/);
  setWarmRunnerScriptForTest(null);
  resetWarmPowerShellStatsForTest();

  disposeWarmPowerShell();
  fs.rmSync(root, { recursive: true, force: true });
  console.log(`warm powershell regression: ok (cold median ${med(cold).toFixed(0)}ms, warm median ${med(warm).toFixed(0)}ms, ${JSON.stringify(stats)})`);
  process.exit(0);
})().catch((err) => {
  console.error(err);
  disposeWarmPowerShell();
  process.exit(1);
});
