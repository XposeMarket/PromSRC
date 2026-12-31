import assert from 'node:assert/strict';
import { TOOL_BLOCKS } from '../gateway/prompt-context';

import {
  DEFAULT_RUN_YIELD_MS,
  type ParallelToolCall,
  canExecuteToolCallsInParallel,
  executeToolCallsInParallel,
  findRepeatedToolCalls,
  getParallelToolCallLimit,
  isParallelSafeToolCall,
  isReadOnlyShellCommand,
  partitionToolCallsForParallelExecution,
} from './parallel-tool-calls.js';

const runCall = (command: string, extra: Record<string, unknown> = {}) => ({
  name: 'workspace_run',
  args: { action: 'run', command, ...extra },
});

async function main(): Promise<void> {
  assert.equal(getParallelToolCallLimit(1), 2, 'the executor must keep a useful minimum width');
  assert.equal(getParallelToolCallLimit(20), 8, 'the executor must cap untrusted batch width');

  // Literal runs (search, or program with argv) overlap with other reads like the same command string does.
  // Unused forms arrive as "", [] and {text:""} from strict-schema providers.
  const literal = (args: Record<string, unknown>) => canExecuteToolCallsInParallel([
    { id: 'one', name: 'read_file', args: { path: 'a.ts' } },
    { id: 'two', name: 'workspace_run', args: { action: 'run', command: '', program: '', argv: [], search: { text: '' }, ...args } },
  ]);
  for (const args of [
    { search: { text: 'one|two; rm', directory: 'path with spaces', regex: true } },
    { program: 'rg', argv: ['-n', 'one|two', 'src'] },
    { program: 'git.exe', argv: ['status', '--short'] },
    { command: 'git status --short' },
    { program: 'node', argv: ['build.mjs'], parallel_safe: true, parallel_key: 'a' },
  ]) assert.equal(literal(args), !('parallel_key' in args), JSON.stringify(args));
  for (const args of [
    {}, { program: 'node', argv: ['build.mjs'] }, { program: 'git', argv: ['push'] }, { program: 'git', argv: ['diff', '--output=x'] }, { program: 'git', argv: ['diff', '--ext-diff', 'HEAD'] }, { command: 'git log -p --ext-d' },
    { program: 'rg', argv: ['--pre', 'helper', 'a', '.'] }, { program: 'rg', argv: ['--hostname-bin=x', 'a', '.'] }, { program: 'rg', argv: [1] },
    { search: { text: 'a' }, elevated: true }, { search: { text: 'a' }, pty: true }, { search: { text: 'a' }, action: 'start' },
  ]) assert.equal(literal(args), false, JSON.stringify(args));
  const node = (key: string) => ({ name: 'workspace_run', args: { action: 'run', program: 'node', argv: [`${key}.mjs`], parallel_safe: true, parallel_key: key } });
  assert.equal(canExecuteToolCallsInParallel([node('a'), node('b')]), true, 'declared independent literal runs overlap');
  assert.equal(canExecuteToolCallsInParallel([node('a'), node('a')]), false);

  const independentReads = [
    { id: 'read-1', name: 'read_file', args: { path: 'a.ts' } },
    { id: 'search-1', name: 'grep_files', args: { pattern: 'TODO' } },
    { id: 'web-1', name: 'web_search', args: { query: 'parallel tool calls' } },
  ];
  assert.equal(canExecuteToolCallsInParallel(independentReads), true);
  assert.equal(canExecuteToolCallsInParallel([
    { name: 'workspace_read', args: { action: 'grep', path: 'a.ts', pattern: 'TODO' } },
    { name: 'workspace_read', args: { action: 'stats', path: 'b.ts' } },
  ]), true, 'read-only workspace wrappers should overlap');
  const independentStarts = [
    { name: 'workspace_run', args: { action: 'start', command: 'npm run build', cwd: 'repo-a', parallel_safe: true, parallel_key: 'repo-a' } },
    { name: 'workspace_run', args: { action: 'start', command: 'npm run build', cwd: 'repo-b', parallel_safe: true, parallel_key: 'repo-b' } },
  ];
  assert.equal(canExecuteToolCallsInParallel(independentStarts), true, 'independent process starts should overlap');
  assert.equal(canExecuteToolCallsInParallel([
    { name: 'workspace_run', args: { action: 'run', command: 'git status', parallel_safe: true, parallel_key: 'repo-a' } },
    { name: 'workspace_run', args: { action: 'run', command: 'git status', parallel_safe: true, parallel_key: 'repo-b' } },
  ]), true, 'independent terminal probes should overlap');
  assert.equal(canExecuteToolCallsInParallel([
    { name: 'workspace_run', args: { action: 'wait', runId: 'run-a' } },
    { name: 'workspace_run', args: { action: 'wait', runId: 'run-b' } },
  ]), true, 'waits for distinct existing processes should overlap');
  assert.equal(canExecuteToolCallsInParallel([
    independentStarts[0],
    { name: 'workspace_run', args: { action: 'wait', runId: 'run-b' } },
  ]), false, 'start and wait should use separate tool-call rounds');
  assert.equal(canExecuteToolCallsInParallel([
    independentStarts[0],
    { name: 'workspace_read', args: { action: 'read', path: 'repo-a/output.txt' } },
  ]), false, 'a shell start must not race a separate file read');
  assert.equal(canExecuteToolCallsInParallel([
    independentStarts[0],
    { name: 'workspace_run', args: { action: 'start', command: 'npm test', parallel_safe: true, parallel_key: 'repo-a' } },
  ]), false, 'same mutable resource must remain serial');
  assert.equal(canExecuteToolCallsInParallel([
    independentStarts[0],
    { name: 'workspace_run', args: { action: 'start', command: 'npm test', parallel_key: 'repo-b' } },
  ]), false, 'shell parallelism must be explicitly marked');
  assert.equal(canExecuteToolCallsInParallel([
    independentStarts[0],
    { name: 'workspace_run', args: { action: 'start', command: 'npm test', parallel_safe: true, parallel_key: 'repo-b', elevated: true } },
  ]), false, 'elevated commands stay serial');
  let activeStarts = 0;
  let peakStarts = 0;
  const startedRuns = await executeToolCallsInParallel(independentStarts, async (_call, index) => {
    activeStarts += 1;
    peakStarts = Math.max(peakStarts, activeStarts);
    await new Promise((resolve) => setTimeout(resolve, 20));
    activeStarts -= 1;
    return `run-${index}`;
  });
  assert.equal(peakStarts, 2, 'admitted process starts must actually dispatch concurrently');
  assert.deepEqual(startedRuns.map((outcome) => outcome.result), ['run-0', 'run-1']);
  assert.equal(
    canExecuteToolCallsInParallel([
      ...independentReads,
      { id: 'write-1', name: 'write_file', args: { path: 'a.ts', content: 'changed' } },
    ]),
    false,
    'mutating calls must not be admitted to a parallel-only batch',
  );
  assert.equal(
    canExecuteToolCallsInParallel([
      { name: 'read_file', args: { path: 'a.ts' } },
      { name: 'read_file', args: { path: 'a.ts' } },
    ]),
    false,
    'duplicate calls should not be fanned out accidentally',
  );

  const groups = partitionToolCallsForParallelExecution([
    { name: 'read_file', args: { path: 'a.ts' } },
    { name: 'list_files', args: { path: '.' } },
    { name: 'write_file', args: { path: 'a.ts', content: 'changed' } },
    { name: 'read_file', args: { path: 'b.ts' } },
  ]);
  assert.deepEqual(groups.map((group) => [group.parallel, group.calls.map((call) => call.name)]), [
    [true, ['read_file', 'list_files']],
    [false, ['write_file']],
    [false, ['read_file']],
  ]);

  let active = 0;
  let maxActive = 0;
  const calls = Array.from({ length: 5 }, (_, index) => ({
    id: `call-${index}`,
    name: 'read_file',
    args: { path: `file-${index}.ts` },
  }));
  const outcomes = await executeToolCallsInParallel(
    calls,
    async (_call, index) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 8 + (index % 2) * 4));
      active -= 1;
      return `result-${index}`;
    },
    { maxConcurrency: 2 },
  );

  assert.equal(maxActive, 2, 'the bounded executor must respect maxConcurrency');
  assert.deepEqual(outcomes.map((outcome) => outcome.index), [0, 1, 2, 3, 4]);
  assert.deepEqual(outcomes.map((outcome) => outcome.result), [
    'result-0',
    'result-1',
    'result-2',
    'result-3',
    'result-4',
  ]);

  // Read-only shell classifier: every spec example, both polarities.
  const readOnlyYes = [
    'git status --short',
    "rg -n foo src -g '*.ts' | Select -First 20",
    'cd C:\\x; git log --oneline -3',
    'git status 2>$null',
    'git log --oneline -3 2>&1',
    'rg -n foo src 2>/dev/null',
    'Get-ChildItem src | Measure-Object',
    'git -C C:\\repo status',
    'node --version',
    'git remote -v',
    'git branch --show-current',
  ];
  const readOnlyNo = [
    'npm run build',
    'git commit -m x',
    'git checkout main',
    'git branch -D x',
    'git fetch',
    'rg foo --pre cat',
    'rg foo --replace x',
    'Get-Content a > b',
    'Get-ChildItem | % { Remove-Item $_ }',
    'Get-ChildItem | ForEach-Object { 1 }',
    'Remove-Item x',
    'node script.js',
    '$f=Get-Content a; $f',
    '$f = Get-Content a',
    'echo hi > out.txt',
    'rg foo 2>file',
    'echo $(whoami)',
    'echo `whoami`',
    'iex "dir"',
    'Start-Process calc',
    'function x { 1 }',
    'git status\ngit fetch',
    'git status && git commit -m x',
    'git remote add x y',
    'rg -n "a|b" src',
  ];
  for (const command of readOnlyYes) {
    assert.equal(isReadOnlyShellCommand(command), true, `expected read-only: ${command}`);
    assert.equal(isParallelSafeToolCall(runCall(command)), true, `expected parallel-safe without flags: ${command}`);
  }
  for (const command of readOnlyNo) {
    assert.equal(isReadOnlyShellCommand(command), false, `expected not read-only: ${command}`);
    assert.equal(isParallelSafeToolCall(runCall(command)), false, `expected serial without flags: ${command}`);
  }
  for (const flag of [{ elevated: true }, { pty: true }, { stdin: true }, { visible: true }]) {
    assert.equal(isParallelSafeToolCall(runCall('git status --short', flag)), false, `flag ${JSON.stringify(flag)} must stay serial`);
  }
  assert.equal(isParallelSafeToolCall({ name: 'workspace_run', args: { action: 'start', command: 'git status --short' } }), false, 'start without the flag stays serial');
  assert.equal(isParallelSafeToolCall(runCall('npm test', { parallel_safe: true, parallel_key: 'repo-a' })), true, 'explicit keyed run keeps old behavior');
  assert.equal(DEFAULT_RUN_YIELD_MS, 30_000, 'default run yield must be 30s');
  // File-writing filters and git output flags are never read-only.
  for (const command of ['rg -n foo src | sort -o out.txt', 'cat a.txt | sort --output=b.txt', 'cat a.txt | uniq', 'git show HEAD --output=x.patch']) {
    assert.equal(isReadOnlyShellCommand(command), false, `${command} must not be read-only`);
  }
  assert.equal(isReadOnlyShellCommand('rg -n foo src | sort'), true, 'plain sort filter stays read-only');

  // Review round 1 (Opus) false positives: each of these must NOT be read-only.
  for (const command of [
    "'rm' -rf build", '"calc.exe"', "echo hi; 'rm' -rf x", 'echo hi && "powershell" -c Remove-Item x',
    'git grep -Ocalc foo', 'git grep -nOcalc foo', 'git grep --open-files-in-pager=calc foo', 'git -C . grep -Ocalc foo',
    'git log --outp=x', 'git diff --ou=x', 'git cat-file --batch',
    'rg --hostname-bin=calc foo', 'rg -z foo', 'rg --search-zip foo', 'rg -nz foo',
    'tail -f app.log', 'Get-Content app.log -Wait', 'cat a.txt | tail -f',
    'tail -F app.log', 'tail -qf app.log', 'tail -nf app.log', 'Get-Content a -Wa', 'Get-Content a -Wai', 'Get-Content a -Wait:$true', 'gc a -wait',
  ]) {
    assert.equal(isReadOnlyShellCommand(command), false, `${command} must not be read-only`);
  }
  assert.equal(isParallelSafeToolCall(runCall("'rm' -rf build", { shell: 'bash' })), false, 'quoted program under bash is not a probe');
  // Lone section headers and normal probes still pass.
  assert.equal(isReadOnlyShellCommand("'---SELF'; git status --short; '---LOG'; git log --oneline -3", 'powershell'), true, 'section headers stay read-only in PowerShell');
  assert.equal(isReadOnlyShellCommand("'---SELF'; git status --short", 'bash'), false, 'bash executes bare quoted words');
  assert.equal(isReadOnlyShellCommand("'---SELF'; git status --short", 'cmd'), false, 'cmd executes bare quoted words');
  assert.equal(isReadOnlyShellCommand('"calc.exe"', 'powershell'), false, 'a literal that can name a program is rejected even in PowerShell');
  assert.equal(isReadOnlyShellCommand("'./run.sh'", 'powershell'), false, 'path-like literal rejected');
  assert.equal(isReadOnlyShellCommand('git grep -n foo'), true, 'plain git grep stays read-only');
  assert.equal(isReadOnlyShellCommand('tail -n 20 app.log'), true, 'bounded tail stays read-only');

  // Mixed-batch rule: only non-read-only shell runs/starts are refused with waits or other tools.
  assert.equal(canExecuteToolCallsInParallel([
    runCall('git status --short'),
    { name: 'workspace_read', args: { action: 'read', path: 'a.ts' } },
    { name: 'skill_read', args: { id: 'fast-coding-loop' } },
  ]), true, 'read-only shell probes may mix with reads');
  assert.equal(canExecuteToolCallsInParallel([
    runCall('git status --short', { cwd: 'repo-a' }),
    runCall('git log --oneline -3', { cwd: 'repo-a' }),
  ]), true, 'two read-only probes in the same cwd may overlap');
  assert.equal(canExecuteToolCallsInParallel([
    runCall('git status --short', { cwd: 'repo-a' }),
    runCall('git status --short', { cwd: 'repo-a' }),
  ]), false, 'identical fingerprints stay rejected by the duplicate check');
  assert.equal(canExecuteToolCallsInParallel([
    runCall('git status --short'),
    { name: 'workspace_run', args: { action: 'wait', runId: 'run-a' } },
  ]), true, 'read-only run plus wait may overlap');
  assert.equal(canExecuteToolCallsInParallel([
    runCall('npm run build', { parallel_safe: true, parallel_key: 'repo-a' }),
    { name: 'workspace_read', args: { action: 'read', path: 'a.ts' } },
  ]), false, 'mutating shell plus read stays serial');
  assert.equal(canExecuteToolCallsInParallel([
    runCall('git status --short'),
    runCall('git commit -m x', { parallel_safe: true, parallel_key: 'repo-a' }),
  ]), false, 'keyed mutating run never races an unkeyed read-only probe');
  assert.equal(canExecuteToolCallsInParallel([
    runCall('npm run build', { parallel_safe: true, parallel_key: 'repo-a' }),
    runCall('npm run build', { parallel_safe: true, parallel_key: 'repo-b' }),
  ]), true, 'distinct keyed shells still overlap (unchanged behavior)');

  const partitionInput: ParallelToolCall[] = [
    runCall('rg -n foo src'),
    { name: 'workspace_read', args: { action: 'read', path: 'a.ts' } },
    { name: 'workspace_edit', args: { action: 'find_replace', path: 'a.ts', find: 'a', replace: 'b' } },
    runCall('git status --short'),
  ];
  const partition = partitionToolCallsForParallelExecution(partitionInput);
  assert.deepEqual(partition.map((group) => [group.parallel, group.calls.map((call) => partitionInput.indexOf(call) + 1)]), [
    [true, [1, 2]],
    [false, [3]],
    [false, [4]],
  ]);

  const mixed = [
    ...independentReads.slice(0, 2),
    ...independentStarts,
    { name: 'workspace_run', args: { action: 'wait', runId: 'run-a' } },
    { name: 'workspace_run', args: { action: 'wait', runId: 'run-b' } },
  ];
  assert.equal(canExecuteToolCallsInParallel(mixed), false);
  assert.deepEqual(partitionToolCallsForParallelExecution(mixed), [
    { parallel: true, calls: mixed.slice(0, 2) },
    { parallel: true, calls: mixed.slice(2, 4) },
    { parallel: true, calls: mixed.slice(4) },
  ]);

  // Repeated reads and same-resource starts cannot overlap, but they do not
  // invalidate the useful group before or after the conflict.
  for (const pair of [independentReads.slice(0, 2), independentStarts]) {
    const repeated = [pair[0], pair[1], pair[1], pair[0]];
    assert.deepEqual(partitionToolCallsForParallelExecution(repeated), [
      { parallel: true, calls: repeated.slice(0, 2) },
      { parallel: true, calls: repeated.slice(2) },
    ]);
  }

  // Only a later twin is held back; the first of each identity keeps overlapping.
  const polls = [
    { name: 'background_ops', args: { action: 'status', id: 'bg-1' } },
    { name: 'background_ops', args: { action: 'status', id: 'bg-2' } },
    { name: 'background_ops', args: { id: 'bg-1', action: 'status' } },
  ];
  const sortedIdentity = (call: { name: string; args: Record<string, unknown> }) =>
    `${call.name}:${JSON.stringify(Object.keys(call.args).sort().map((key) => [key, call.args[key]]))}`;
  assert.deepEqual([...findRepeatedToolCalls(polls, sortedIdentity)], [polls[2]]);

  // The prompt promises that ordered steps can share a block. Hold the runtime to it:
  // edit, test, start, page check and stop each run alone and in written order.
  const chain = [
    { name: 'workspace_edit', args: { action: 'patchset', edits: [] } },
    { name: 'workspace_run', args: { action: 'run', command: 'npm test' } },
    { name: 'workspace_run', args: { action: 'start', command: 'npm start' } },
    { name: 'browser_session', args: { action: 'open', url: 'http://localhost:4173' } },
    { name: 'workspace_run', args: { action: 'kill', runId: 'run-a' } },
  ];
  assert.deepEqual(partitionToolCallsForParallelExecution(chain), chain.map((call) => ({ parallel: false, calls: [call] })));
  const rule = TOOL_BLOCKS.parallelism;
  assert.match(rule, /run one at a time in the order you wrote them, and each sees the effects of the ones before it/);
  assert.match(rule, /Start a new round only when you must read a result/);
  assert.doesNotMatch(rule, /Keep dependent work serial/, 'reads as "use another round"');
  assert.match(rule, /Never mark dependent or competing commands parallel_safe/);
  assert.match(rule, /A wait needs its runId first/);
  assert.match(rule, /Save write_note until you have seen the results it reports/);

  console.log('parallel tool call regression checks passed');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
