import assert from 'node:assert/strict';
import { findWindowsBash } from './windows-bash';

// shell:"bash" on Windows ran plain bash.exe, which Git for Windows leaves off
// PATH, so the command failed with "spawn bash.exe ENOENT".
const find = (env: NodeJS.ProcessEnv, files: string[]) => findWindowsBash(env, (file) => files.includes(file));
const base = { ProgramFiles: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local', Path: 'C:\\Windows\\System32;"D:\\Tools\\Git\\cmd"' };
const wsl = 'C:\\Windows\\System32\\bash.exe';
const installed = 'C:\\Program Files\\Git\\bin\\bash.exe';
const perUser = 'C:\\Users\\me\\AppData\\Local\\Programs\\Git\\bin\\bash.exe';

assert.equal(find({ ...base, PROMETHEUS_BASH_PATH: 'E:\\bash.exe' }, [installed]), 'E:\\bash.exe', 'the setting wins');
assert.equal(find(base, [wsl, installed]), installed, 'Git Bash comes before the WSL launcher');
assert.equal(find(base, [wsl, perUser]), perUser);
assert.equal(find(base, [wsl, 'D:\\Tools\\Git\\cmd\\git.exe', 'D:\\Tools\\Git\\bin\\bash.exe']), 'D:\\Tools\\Git\\bin\\bash.exe', 'found beside git on PATH');
assert.equal(find({ PATH: 'D:\\Git\\mingw64\\bin' }, ['D:\\Git\\mingw64\\bin\\git.exe', 'D:\\Git\\bin\\bash.exe']), 'D:\\Git\\bin\\bash.exe');
const besideGit = ['D:\\Tools\\Git\\cmd\\git.exe', 'D:\\Tools\\bin\\bash.exe'];
assert.equal(find(base, [wsl, ...besideGit]), wsl, 'a bash.exe outside the Git folder is not picked up');
assert.equal(find(base, besideGit), null);
assert.equal(find({ Path: 'D:\\shims' }, ['D:\\shims\\git.exe', 'D:\\bin\\bash.exe']), null, 'a git shim says nothing about bash');
assert.equal(find(base, [wsl]), wsl, 'a computer with only WSL keeps working');
assert.equal(find(base, []), null);

async function main(): Promise<void> {
  if (process.platform === 'win32' && findWindowsBash()) {
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const { ProcessRunStore } = await import('./store');
    const { ProcessSupervisor } = await import('./supervisor');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-bash-'));
    try {
      const run = await new ProcessSupervisor(new ProcessRunStore(root)).spawn({ command: 'echo "ok-$((40+2))"', shell: 'bash', cwd: root, timeoutMs: 20_000 } as any);
      const exit = await run.wait();
      assert.match(exit.stdout, /ok-42/, `bash runs: ${exit.stderr}`);
    } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); }
  }
  console.log('PASS bash is found on Windows');
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
