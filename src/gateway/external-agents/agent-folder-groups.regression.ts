import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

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
  for (const key of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'HERMES_HOME', 'OPENCLAW_STATE_DIR', 'OPENCLAW_CONFIG_PATH', 'XDG_CONFIG_HOME']) delete process.env[key];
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

  // --- 1b. Projects from each harness's own registry, merged with its history. ---
  const real = (name: string): string => {
    const dir = path.join(root, 'code', name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  const [named, trusted, claudeOnly, hermesNamed, hermesChat, clawed, gravity, cursed] =
    ['named', 'Trusted', 'claude-only', 'hermes-named', 'hermes-chat', 'clawed', "John's, gravity", 'cur sed'].map(real);
  const single = real('single-quoted');
  const commented = real('commented');
  write('.codex/.codex-global-state.json', JSON.stringify({ 'local-projects': { a: { name: 'My App', rootPaths: [named], updatedAt: 5 }, b: { name: 'Alpha App', rootPaths: [alpha] } } }));
  const trustedKey = process.platform === 'win32' ? trusted.toLowerCase() : trusted;
  write('.codex/config.toml', `[projects.'${trustedKey}']\ntrust_level = "trusted"\n[projects.${JSON.stringify(named)}]\n[projects.'${home}']\n`);
  write('.claude.json', JSON.stringify({ projects: { [`${claudeOnly}\0bad`]: {}, [claudeOnly]: {} } }));
  write('.openclaw/openclaw.json', `{ // JSON5\n gateway: { url: "http://x" }, agents: { defaults: { workspace: ${JSON.stringify(clawed)}, },\n // workspace: ${JSON.stringify(commented)}\n list: [{ id: 'a', workspace: '${single.replace(/\\/g, '\\\\').replace('single', '\\u0073ingl\\x65')}' }], }, other: { workspace: ${JSON.stringify(commented)} } }`);
  const Database = require('better-sqlite3') as typeof import('better-sqlite3');
  const sqlite = (file: string, sql: string): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new Database(file);
    db.exec(sql);
    db.close();
  };
  const local = process.env.LOCALAPPDATA as string;
  sqlite(path.join(local, 'hermes', 'projects.db'), `CREATE TABLE projects (id, name, archived); CREATE TABLE project_folders (project_id, path, is_primary);
    INSERT INTO projects VALUES ('p', 'Hermes App', 0), ('old', 'Archived', 1); INSERT INTO project_folders VALUES ('p', '${hermesNamed}', 1), ('old', '${named}', 1);`);
  sqlite(path.join(local, 'hermes', 'state.db'), `CREATE TABLE sessions (cwd, started_at); INSERT INTO sessions VALUES ('${hermesChat}', 10), ('${hermesChat}', 20), (NULL, 30);`);
  sqlite(path.join(home, '.gemini', 'antigravity-cli', 'conversation_summaries.db'), `CREATE TABLE conversation_summaries (workspace_uris, last_modified_time);
    INSERT INTO conversation_summaries VALUES ('${JSON.stringify([pathToFileURL(gravity).href]).replace(/'/g, "''")}', '2026-12-01 10:00:00');`);
  const editorBase = process.platform === 'win32' ? process.env.APPDATA as string : process.platform === 'darwin' ? path.join(home, 'Library', 'Application Support') : path.join(home, '.config');
  const workspaceJson = path.join(editorBase, 'Cursor', 'User', 'workspaceStorage', 'x', 'workspace.json');
  fs.mkdirSync(path.dirname(workspaceJson), { recursive: true });
  fs.writeFileSync(workspaceJson, JSON.stringify({ folder: pathToFileURL(cursed).href }));

  mod.resetAgentFolderGroupsForTests();
  const byPath = async (id: string) => new Map((await mod.getAgentFolderGroups(id)).map((group) => [group.path, group]));
  const codex = await byPath('codex');
  assert.equal(codex.get(named)?.label, 'My App', 'the Codex app project name is kept');
  assert.equal(codex.get(trusted)?.label, 'Trusted', 'a CLI folder without chats appears with its real casing');
  assert.equal(codex.get(alpha)?.label, 'Alpha App', 'a registered name replaces the folder label');
  assert.equal(codex.get(alpha)?.chatCount, 30, 'registry and history are one entry');
  assert.equal(codex.size, 4, 'no duplicates, and the home folder is not a project');
  assert.equal([...codex.keys()].pop(), beta, 'registered projects come before folders only used by chats');
  assert.ok((await byPath('claude-code')).has(claudeOnly));
  const hermes = await byPath('hermes');
  assert.equal(hermes.get(hermesNamed)?.label, 'Hermes App');
  assert.equal(hermes.get(hermesChat)?.chatCount, 2);
  assert.equal(hermes.has(named), false, 'archived projects stay hidden');
  const openclaw = await byPath('openclaw');
  assert.ok(openclaw.has(clawed) && openclaw.has(single), 'JSON5 strings in either quote style');
  assert.equal(openclaw.has(commented), false, 'comments and unrelated workspace keys are ignored');
  if (process.platform === 'linux') {
    const [upper, lower] = [real('Case'), real('case')];
    write('.claude.json', JSON.stringify({ projects: { [upper]: {}, [lower]: {} } }));
    mod.resetAgentFolderGroupsForTests();
    const pair = await byPath('claude-code');
    assert.ok(pair.has(upper) && pair.has(lower), 'folders that differ by case stay separate');
  }
  assert.ok((await byPath('antigravity')).has(gravity));
  assert.ok((await byPath('cursor')).has(cursed));
  // Broken configs are read in one pass (a retry per unclosed comment or string took minutes).
  for (const broken of ['/*x', '"\\"', "'\\'"]) {
    write('.openclaw/openclaw.json', broken.repeat(100_000));
    mod.resetAgentFolderGroupsForTests();
    const started = Date.now();
    await mod.getAgentFolderGroups('openclaw');
    assert.ok(Date.now() - started < 2_000, 'a broken config cannot hold the gateway');
  }
  write('.codex/.codex-global-state.json', '{broken');
  mod.resetAgentFolderGroupsForTests();
  assert.equal((await byPath('codex')).get(alpha)?.chatCount, 30, 'a corrupt registry leaves history working');

  // --- 1c. Switching computers drops the previous one's answers, even late ones. ---
  const ui: any = await import(pathToFileURL(path.resolve('web-ui/src/chat/external-agent-ui.js')).href);
  const waiting: Array<(value: unknown) => void> = [];
  ui.setExternalAgentRequest(() => new Promise((resolve) => waiting.push(resolve)));
  const oldAgents = ui.loadExternalAgents(true);
  ui.setAgentChoice('codex', '/old/project');
  const page: any = { location: { origin: 'http://home' }, __pmMobileActiveGatewayOrigin: 'http://home' };
  (globalThis as any).window = page;
  assert.equal(ui.agentComputerChanged(), false, 'the computer serving the page is the default one');
  page.__pmMobileActiveGatewayOrigin = 'http://mac';
  assert.equal(ui.agentComputerChanged(), true, 'picking another computer is noticed');
  const newAgents = ui.resetAgentComputer();
  assert.equal(ui.agentComputerChanged(), false);
  assert.deepEqual(ui.selectableAgents(), [], 'the old computer\'s agents are gone before the new ones arrive');
  delete (globalThis as any).window;
  assert.deepEqual(ui.getAgentChoice(), { id: 'prometheus', cwd: '' }, 'the old agent and folder are dropped at once');
  waiting[1]({ agents: [{ id: 'codex', name: 'New', selectable: true }] });
  await newAgents;
  assert.deepEqual(ui.getAgentChoice(), { id: 'codex', cwd: '' }, 'an agent the new computer also has stays selected');
  waiting[0]({ agents: [{ id: 'hermes', name: 'Old', selectable: true }] });
  await oldAgents;
  assert.deepEqual(ui.selectableAgents().map((agent: any) => agent.name), ['New'], 'a late answer cannot restore the old computer');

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
