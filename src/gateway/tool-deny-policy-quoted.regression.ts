import assert from 'node:assert/strict';
import { evaluateHardToolDeny, stripQuotedLiterals } from './tool-deny-policy';

// Regression (2026-09-22): a read-only log search was blocked as
// machine_interruption because its quoted search pattern contained the words
// "restart" and "shutdown".

const category = (cmd: string): string => {
  const d: any = evaluateHardToolDeny({
    toolName: 'run_command',
    args: { command: cmd },
    executionPolicy: { mode: 'goal_autonomous' } as any,
  });
  return d && d.denied ? String(d.category || '') : '';
};

// Quoted mentions are allowed.
for (const cmd of [
  `Get-Content gateway.log | Select-String -Pattern "restart|shutdown|watchdog"`,
  `Select-String -Path x.log -Pattern 'shutdown'`,
  `echo "gateway shutdown observed at 14:54"`,
  `git commit -m "Handle interrupted restart and shutdown recovery"`,
  `rg "Restart-Computer" src`,
  // Windows paths ending in a backslash inside single quotes must not
  // misalign quote pairing and expose a later quoted pattern.
  `Get-ChildItem src | ForEach-Object { $_.FullName.Replace('C:\\Users\\rafel\\PromSRC\\','') }; Select-String -Path x.ts -Pattern 'shutdown|logoff|restart-computer'`,
  // Filenames that merely contain the word.
  `Get-ChildItem C:\\data -Recurse -Filter shutdown-timeline.jsonl -Depth 4`,
  `Get-Content .prometheus\\shutdown_hooks.log -Tail 5`,
]) {
  assert.notEqual(category(cmd), 'machine_interruption', `quoted mention must not be blocked: ${cmd}`);
}

// Real power-state commands are still blocked, including wrapped ones.
for (const cmd of [
  `shutdown /r /t 0`,
  `shutdown.exe -s -t 0`,
  `Restart-Computer -Force`,
  `Stop-Computer`,
  `cmd /c "shutdown /s /t 0"`,
  `powershell -Command "Restart-Computer -Force"`,
  `logoff`,
]) {
  assert.equal(category(cmd), 'machine_interruption', `power command must stay blocked: ${cmd}`);
}

assert.equal(stripQuotedLiterals(`a "b c" 'd' e`), `a "" '' e`);

// Regression (2026-12-27): a polling loop with a deadline in its body was refused as "stress or
// fork-bomb" with no hint that the same wait is allowed when the deadline is the condition.
const evaluate = (command: string): any => evaluateHardToolDeny({ toolName: 'run_command', args: { command } } as any);
const endless = evaluate('$end = (Get-Date).AddSeconds(60); while ($true) { if ((Get-Date) -gt $end) { break }; Start-Sleep 2 }');
assert.equal(endless.category, 'resource_exhaustion', 'while ($true) stays blocked');
assert.match(endless.reason, /while \(\$true\)/);
const advised = String(endless.safeAlternative).match(/\$end = .*Start-Sleep 5 \}/)?.[0] || '';
assert.ok(advised, 'the refusal shows a loop to use instead');
assert.equal(evaluate(advised).denied, false, 'the loop the refusal recommends must itself be allowed');
for (const cmd of ['stress -c 8', ':(){ :|:& };:', 'yes > /dev/null']) assert.equal(category(cmd), 'resource_exhaustion', `must stay blocked: ${cmd}`);

console.log('tool-deny-policy quoted-literal regression: ok');
