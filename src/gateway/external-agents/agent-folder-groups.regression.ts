import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Fixture-only regression for GET /api/external-agents/:id/folders' harness scan
// (agent-folder-groups.ts). Never touches a real user's agent folders: HOME,
// USERPROFILE, LOCALAPPDATA and APPDATA point at a temp root for the whole run.
async function main(): Promise<void> {
  // The scanner rejects symlinked ancestors. macOS spells its temp root /var -> /private/var.
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'prometheus-agent-folders-'));
  const home = path.join(root, 'home');
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.LOCALAPPDATA = path.join(root, 'local');
  process.env.APPDATA = path.join(root, 'roaming');
  process.env.PROMETHEUS_DATA_DIR = path.join(root, 'data');
  assert.equal(path.resolve(os.homedir()), path.resolve(home), 'os.homedir() follows the fixture home');

  const ts = '2026-11-28T12:00:00.000Z';
  const write = (relative: string, value: string): void => {
    const file = path.join(home, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value, 'utf8');
  };
  const alpha = process.platform === 'win32' ? 'C:\\work\\alpha' : '/work/alpha';
  const beta = process.platform === 'win32' ? 'C:\\work\\beta' : '/work/beta';
  for (let index = 0; index < 40; index += 1) {
    const cwd = index % 4 === 0 ? beta : alpha;
    write(`.codex/sessions/2026/11/${String((index % 9) + 10)}/rollout-f${index}.jsonl`, `${JSON.stringify({ timestamp: ts, type: 'session_meta', payload: { id: `s${index}`, cwd } })}\n`);
  }
  write('.claude/projects/-work-gamma/c1.jsonl', `${JSON.stringify({ type: 'user', sessionId: 'claude-1', cwd: '/work/gamma', message: { role: 'user', content: 'hi' } })}\n`);

  const mod = await import('./agent-folder-groups');
  const agents = await import('../imports/import-agents');

  // --- 1. Real scan: only the harness's own history, and it never blocks the loop. ---
  mod.resetAgentFolderGroupsForTests();
  agents.clearAgentFactsCache();
  let ticked = false;
  const pending = mod.getAgentFolderGroups('codex');
  setImmediate(() => { ticked = true; });
  const codexGroups = await pending;
  assert.equal(ticked, true, 'the cold harness scan yields to the event loop');
  assert.deepEqual(codexGroups.map((group) => group.chatCount).sort((a, b) => a - b), [10, 30], 'codex groups by recorded working folder');
  assert.ok(codexGroups.every((group) => typeof group.path === 'string' && group.path.length > 0));
  assert.equal(mod.agentFolderScanKey('claude-code'), 'claude');
  const claudeGroups = await mod.getAgentFolderGroups('claude-code');
  assert.equal(claudeGroups.length, 1, 'claude-code reads the claude history');
  assert.deepEqual(await mod.getAgentFolderGroups('antigravity'), [], 'a harness without history answers empty, never throws');
  assert.deepEqual(await mod.getAgentFolderGroups(''), []);

  // --- 2. Concurrent callers share one scan. ---
  let now = 1_000_000;
  let scans = 0;
  let nextGroups: any[] = [{ key: 'f:a', kind: 'folder', label: 'A', path: alpha, chatCount: 1, bytes: 1, updatedAt: 1 }];
  const slowScanner = async () => {
    scans += 1;
    const groups = nextGroups;
    await new Promise((resolve) => setTimeout(resolve, 40));
    return groups;
  };
  mod.resetAgentFolderGroupsForTests();
  mod.setAgentFolderGroupsTestHooks({ scanner: slowScanner, now: () => now });
  const [a, b, c] = await Promise.all([mod.getAgentFolderGroups('codex'), mod.getAgentFolderGroups('codex'), mod.getAgentFolderGroups('codex')]);
  assert.equal(scans, 1, 'three concurrent requests run one scan');
  assert.equal(a, b);
  assert.equal(b, c);

  // --- 3. Fresh cache: answered without scanning and without waiting. ---
  const raced = await Promise.race([mod.getAgentFolderGroups('codex').then(() => 'cache'), new Promise((resolve) => setTimeout(() => resolve('timer'), 20))]);
  assert.equal(raced, 'cache');
  assert.equal(scans, 1);

  // --- 4. Stale cache: old answer immediately, one background refresh, new answer next time. ---
  now += mod.AGENT_FOLDER_GROUPS_FRESH_MS + 1;
  const old = nextGroups;
  nextGroups = [{ key: 'f:b', kind: 'folder', label: 'B', path: beta, chatCount: 2, bytes: 2, updatedAt: 2 }];
  const staleRace = await Promise.race([mod.getAgentFolderGroups('codex'), new Promise((resolve) => setTimeout(() => resolve('timer'), 20))]);
  assert.equal(staleRace, old, 'a stale entry is served at once, not after the rescan');
  assert.equal(scans, 2, 'the stale read started exactly one background refresh');
  await mod.getAgentFolderGroups('codex');
  assert.equal(scans, 2, 'a read during the refresh joins it instead of scanning again');
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(await mod.getAgentFolderGroups('codex'), nextGroups, 'the refreshed groups are served afterwards');

  // --- 5. A failing scan is cached as empty, so it is not retried on every poll. ---
  let failures = 0;
  mod.resetAgentFolderGroupsForTests();
  mod.setAgentFolderGroupsTestHooks({ scanner: async () => { failures += 1; throw new Error('no history'); }, now: () => now });
  assert.deepEqual(await mod.getAgentFolderGroups('openclaw'), []);
  assert.deepEqual(await mod.getAgentFolderGroups('openclaw'), []);
  assert.equal(failures, 1, 'no rescan inside the fresh window after a failed scan');

  mod.resetAgentFolderGroupsForTests();
  fs.rmSync(root, { recursive: true, force: true });
  console.log('agent-folder-groups regression passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
