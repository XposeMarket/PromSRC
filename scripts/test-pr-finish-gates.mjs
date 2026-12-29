// Regression: scripts/pr-finish.ps1 fails fast on paperwork, catches up with origin/main by itself,
// and adds unlisted files to the spec instead of failing. Runs the real script against throwaway repos.
// Windows only (pr-finish is a PowerShell + cmd script); other platforms skip.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'win32') {
  console.log('skip: pr-finish.ps1 is Windows-only');
  process.exit(0);
}

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'pr-finish.ps1');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pfg-'));
const env = { ...process.env, GIT_AUTHOR_NAME: 'pfg', GIT_AUTHOR_EMAIL: 'pfg@example.invalid', GIT_COMMITTER_NAME: 'pfg', GIT_COMMITTER_EMAIL: 'pfg@example.invalid' };

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${r.stderr}`);
  return r.stdout.trim();
}
function write(dir, rel, text) {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
function commitAll(dir, msg) { git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', msg); }

// origin with a main branch that carries the few things pr-finish calls into.
const origin = path.join(root, 'origin.git');
git(root, 'init', '-q', '--bare', '-b', 'main', origin);
const seed = path.join(root, 'seed');
git(root, 'clone', '-q', origin, seed);
git(seed, 'checkout', '-q', '-b', 'main');
write(seed, 'README.md', 'seed\n');
write(seed, 'notes.md', 'line A\n');
write(seed, 'package.json', JSON.stringify({ name: 'pfg', private: true, scripts: { 'check:file-budgets': 'node -e 0' } }, null, 2));
write(seed, 'scripts/ci/run-regressions.mjs', '// supports --related\nprocess.exit(0);\n');
commitAll(seed, 'seed');
git(seed, 'push', '-q', 'origin', 'main');

const SPEC_OK = (files) => [
  '## Problem', 'p', '', '## Chosen approach', 'a', '', '## Acceptance', 'x', '',
  '## Files', ...files.map((f) => `- \`${f}\``), '', '## Risks', 'none', '',
  'Surface: backend', 'Test: node check-x.mjs', '',
].join('\n');

let n = 0;
function lane(spec, edit) {
  const dir = path.join(root, 'promsrc-pr', `case${++n}`);
  git(root, 'clone', '-q', origin, dir);
  git(dir, 'checkout', '-q', '-b', `fix/case${n}`);
  fs.mkdirSync(path.join(dir, 'node_modules', 'typescript'), { recursive: true });
  write(dir, '.git/info/exclude', 'node_modules\n.pr/\n');
  write(dir, '.pr/SPEC.md', spec);
  write(dir, 'check-x.mjs', 'process.exit(0);\n');
  if (edit) edit(dir);
  commitAll(dir, 'change');
  return dir;
}
function finish(dir, live = path.join(root, 'no-live')) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Worktree', dir, '-NoPush', '-Live', live], { cwd: dir, env, encoding: 'utf8', timeout: 180_000 });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}
function moveMain(edit, msg) {
  git(seed, 'pull', '-q', 'origin', 'main');
  edit(seed);
  commitAll(seed, msg);
  git(seed, 'push', '-q', 'origin', 'main');
}

try {
  // 1. Paperwork fails fast: every preflight failure at once, nothing slow runs.
  {
    const spec = SPEC_OK(['check-x.mjs']).replace('Surface: backend\n', '').replace('Test: node check-x.mjs\n', '');
    const dir = lane(spec);
    const { code, out } = finish(dir);
    assert.equal(code, 1, out);
    assert.match(out, /PREFLIGHT BLOCKED/, out);
    assert.match(out, /\[FAIL\] surface-tag/, out);
    assert.match(out, /\[FAIL\] test: spec needs 'Test:/, out);
    assert.doesNotMatch(out, /file-budgets|ci-related|\[PASS\] tsc/, 'no build, budget or test step may run after a preflight FAIL');
    console.log('ok 1 - paperwork fails fast with every preflight failure listed');
  }

  // 2. Behind origin/main, clean merge: caught up automatically, full gates run.
  {
    const dir = lane(SPEC_OK(['check-x.mjs']));
    moveMain((d) => write(d, 'README.md', 'seed\nmain moved\n'), 'main moves');
    const { code, out } = finish(dir);
    assert.equal(code, 0, out);
    assert.match(out, /\[PASS\] rebased: caught up: merged 1 commits/, out);
    assert.match(out, /\[PASS\] file-budgets/, out);
    assert.match(out, /ALL GATES PASS/, out);
    assert.equal(git(dir, 'log', '-1', '--format=%P').split(' ').length, 2, 'catch-up is a plain merge commit');
    console.log('ok 2 - clean catch-up merges origin/main and passes');
  }

  // 3. Behind origin/main with a conflict: FAIL names the file, merge aborted, tree clean.
  {
    const dir = lane(SPEC_OK(['check-x.mjs', 'notes.md']), (d) => write(d, 'notes.md', 'line A from branch\n'));
    moveMain((d) => write(d, 'notes.md', 'line A from main\n'), 'main edits notes');
    const { code, out } = finish(dir);
    assert.equal(code, 1, out);
    assert.match(out, /\[FAIL\] rebased: .*conflicts on: notes\.md/, out);
    assert.match(out, /PREFLIGHT BLOCKED/, out);
    assert.equal(fs.existsSync(path.join(dir, '.git', 'MERGE_HEAD')), false, 'merge must be aborted');
    assert.equal(git(dir, 'status', '--porcelain', '--untracked-files=no'), '', 'tree left clean');
    console.log('ok 3 - conflicting catch-up aborts and fails with the file');
  }

  // 4. A changed file missing from spec Files is added under Files (WARN), and the run still passes.
  {
    const dir = lane(SPEC_OK(['check-x.mjs']), (d) => write(d, 'docs/extra.md', 'extra\n'));
    const { code, out } = finish(dir);
    assert.equal(code, 0, out);
    assert.match(out, /\[WARN\] scope: not in spec Files, added to \.pr\\SPEC\.md .*docs\/extra\.md/, out);
    const spec = fs.readFileSync(path.join(dir, '.pr', 'SPEC.md'), 'utf8').replace(/\r/g, '');
    const files = spec.split('## Files')[1].split('\n## ')[0];
    assert.match(files, /- `docs\/extra\.md` \(auto-added by pr-finish\)/, spec);
    assert.match(spec, /\n## Risks\nnone/, 'sections after Files are kept');
    const again = finish(dir);
    assert.equal(again.code, 0, again.out);
    assert.match(again.out, /\[PASS\] scope/, 'a rerun finds the file listed');
    console.log('ok 4 - unlisted files are added to the spec instead of failing');
  }
  // 5. Behind origin/main but the location gate FAILs (live checkout): never catches up, HEAD unchanged.
  {
    const dir = lane(SPEC_OK(['check-x.mjs']));
    moveMain((d) => write(d, 'README.md', 'seed\nmain moved again\n'), 'main moves again');
    const before = git(dir, 'rev-parse', 'HEAD');
    const { code, out } = finish(dir, dir);
    assert.equal(code, 1, out);
    assert.match(out, /\[FAIL\] location: running in the LIVE checkout/, out);
    assert.match(out, /\[FAIL\] rebased: .*not catching up because the location gate failed/, out);
    assert.match(out, /PREFLIGHT BLOCKED/, out);
    assert.equal(git(dir, 'rev-parse', 'HEAD'), before, 'HEAD must not move');
    assert.equal(fs.existsSync(path.join(dir, '.git', 'MERGE_HEAD')), false, 'no merge may start');
    console.log('ok 5 - never catches up outside a PR worktree');
  }
  // A suite summary alone cannot stand in for the required spec command.
  for (const mode of ['pass', 'fail', 'missing', 'wrong-case']) {
    const dir = lane(SPEC_OK(['check-x.mjs', 'scripts/ci/gate-plan.mjs', 'scripts/ci/run-regressions.mjs']), dir => {
      write(dir, 'scripts/ci/gate-plan.mjs', "console.log(JSON.stringify({covered:'example',unregistered:[]}))");
      write(dir, 'check-x.mjs', "import fs from 'node:fs';fs.appendFileSync('.pr/calls','x');" + (mode === 'pass' ? "" : "process.exit(1)"));
      write(dir, '.pr/ci-related.log', 'PASS example (1.0s)\n');
      write(dir, 'scripts/ci/run-regressions.mjs', '// --related\n' + (mode === 'wrong-case'
        ? "console.log('PASS Example (1.0s)')"
        : mode === 'missing'
        ? 'process.exit(0)'
        : "await import('../../check-x.mjs');console.log('PASS example (1.0s)')"));
    });
    const { code, out } = finish(dir);
    assert.equal(code, mode === 'pass' ? 0 : 1, out);
    assert.equal(fs.readFileSync(path.join(dir, '.pr/calls'), 'utf8'), 'x', out);
    assert.match(out, mode === 'pass' ? /covered by related suite/ : /\[FAIL\] test:/, out);
  }
  console.log('ok - exact spec runs once and missing proof falls back to the spec command');
  // A cached origin/main can look current even after the remote becomes unreachable.
  {
    const dir = lane(SPEC_OK(['check-x.mjs']));
    const before = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'remote', 'set-url', 'origin', path.join(root, 'missing-origin.git'));
    const { code, out } = finish(dir);
    assert.equal(code, 1, out);
    assert.match(out, /\[FAIL\] rebased: git fetch origin failed/, out);
    assert.match(out, /PREFLIGHT BLOCKED/, out);
    assert.doesNotMatch(out, /ALL GATES PASS|\[PASS\] test:|\[PASS\] file-budgets:/);
    assert.equal(git(dir, 'rev-parse', 'HEAD'), before);
    console.log('ok 6 - an unreachable origin blocks verification against stale refs');
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
console.log('pr-finish gates: all passed');
