import assert from 'node:assert/strict';
import { evaluateHardToolDeny, splitStatements } from './tool-deny-policy';

const category = (command: string): string => String((evaluateHardToolDeny({ toolName: 'run_command', args: { command } } as any) as any).category || '');

// Real refusals: a "/" later in the script, in some other command's text, was read as the folder to delete.
for (const command of [
  `cd games/a; Remove-Item tools/_two.mjs; rg -n "x" src; @'\nconst DT = 1 / 30;\n'@ | Set-Content tools/_idle.mjs`,
  `Remove-Item Env:HOUSE_DATA,Env:HOUSE_GAME -ErrorAction SilentlyContinue; node -e "console.log('a'.replace(/\\n+/g,' / '))"`,
  `Remove-Item "$d\\spec_tmp.txt" -Force\n$ideas = "strike / guard / flinch"`,
  `Remove-Item build -Recurse -Force; Get-ChildItem C:\\`,
  `Remove-Item tools/a.mjs, tools/b.mjs`,
]) assert.equal(category(command), '', `must run: ${command}`);

// Deleting a root stays refused, wherever it is in the script and however it is wrapped.
for (const command of [
  'Remove-Item -Recurse -Force C:\\',
  'Remove-Item -Recurse -Force C:/',
  'Remove-Item -Recurse -Force D:',
  'Remove-Item / -Recurse',
  'Remove-Item /* -Recurse -Force',
  'cd games/a; Remove-Item -Recurse -Force C:\\; echo done',
  'echo one\nRemove-Item -Recurse -Force C:\\\necho two',
  'Remove-Item -Recurse `\n  -Force `\r\n  C:\\',
  'Remove-Item -Exclude "a;b" -Recurse -Force C:\\',
  "Remove-Item -Exclude 'a|b' -Recurse /",
  'Remove-Item -Exclude ("a", (Get-Name; Get-Other)) -Recurse -Force C:\\',
  'powershell -Command "cd x; Remove-Item -Recurse -Force C:\\ "',
  'if ($x) { Remove-Item -Recurse -Force C:\\ }',
  "Write-Host don't; Remove-Item -Recurse -Force C:\\",
  'Remove-Item x 2>&1 -Recurse -Force C:\\',
  'rm -rf /',
  'rm -rf / ; echo done',
  'del /f /s /q c:\\',
  'rmdir /s /q c:\\',
]) assert.equal(category(command), 'root_or_drive_deletion', `must stay refused: ${command}`);

assert.deepEqual(splitStatements(`a "x;y" | b (c; d); e\nf 2>&1`), ['a "x;y"', 'b (c; d)', 'e', 'f 2>&1']);
console.log('PASS root deletion is judged per command, not across the whole script');
