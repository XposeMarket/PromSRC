import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Fixture-only regression for the Agents & imports page. Never touches a real
// user's agent folders: every path is under a temp root.
async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'prometheus-import-agents-'));
  const data = path.join(root, 'data');
  const workspace = path.join(data, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  process.env.PROMETHEUS_DATA_DIR = data;
  process.env.PROMETHEUS_WORKSPACE_DIR = workspace;
  const home = path.join(root, 'home');
  const localAppData = path.join(root, 'local');
  const appData = path.join(root, 'roaming');
  const opts = { homeDir: home, localAppData, appData };

  const write = (relative: string, value: string): string => {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value, 'utf8');
    return file;
  };
  const SECRET_TEXT = 'PREVIEW-ONLY-SENTINEL';
  const ts = '2026-08-09T12:00:00.000Z';
  const codex = (id: string, cwd: string, first: string, last: string): string => [
    JSON.stringify({ timestamp: ts, type: 'session_meta', payload: { id, cwd } }),
    JSON.stringify({ timestamp: ts, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: first }] } }),
    JSON.stringify({ timestamp: ts, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: last }] } }),
  ].join('\n') + '\n';

  const alpha = process.platform === 'win32' ? 'C:\\work\\alpha' : '/work/alpha';
  const beta = process.platform === 'win32' ? 'C:\\work\\beta' : '/work/beta';
  for (let index = 0; index < 5; index += 1) {
    write(`home/.codex/sessions/2026/08/0${index + 1}/rollout-a${index}.jsonl`, codex(`sess-a${index}`, alpha, `Alpha task ${index}`, `${SECRET_TEXT} alpha ${index}`));
  }
  write('home/.codex/sessions/2026/08/09/rollout-b0.jsonl', codex('sess-b0', beta, 'Beta task', `${SECRET_TEXT} beta`));
  write('home/.codex/sessions/2026/08/09/rollout-loose.jsonl', [
    JSON.stringify({ timestamp: ts, type: 'session_meta', payload: { id: 'sess-loose' } }),
    JSON.stringify({ timestamp: ts, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Loose chat' }] } }),
  ].join('\n') + '\n');
  write('home/.codex/config.toml', '[mcp_servers.node]\ncommand = "node"\n');
  // A credential-looking file inside the agent folder must never be opened.
  const authFile = write('home/.codex/sessions/2026/08/09/rollout-auth-token.jsonl', '{"token":"nope"}\n');
  write('home/.claude/projects/-work-gamma/c1.jsonl', JSON.stringify({ type: 'user', sessionId: 'claude-1', cwd: '/work/gamma', message: { role: 'user', content: 'Gamma hello' } }) + '\n');

  const agents = await import('./import-agents');
  const service = await import('./import-service');

  // --- 1. Discovery and the agent list read no file contents at all. -------
  const opened: string[] = [];
  const realOpen = fs.openSync;
  const realReadFile = fs.readFileSync;
  (fs as any).openSync = (file: any, ...rest: any[]) => { opened.push(String(file)); return (realOpen as any)(file, ...rest); };
  (fs as any).readFileSync = (file: any, ...rest: any[]) => { opened.push(String(file)); return (realReadFile as any)(file, ...rest); };
  const underRoot = () => opened.filter((file) => path.resolve(file).startsWith(path.resolve(home)));
  try {
    const listed = await agents.listImportAgents(opts);
    assert.equal(underRoot().length, 0, `discovery opened files: ${underRoot().join(', ')}`);
    const codexRow = listed.agents.find((agent) => agent.id === 'codex');
    assert.ok(codexRow, 'codex row present');
    assert.equal(codexRow!.state, 'found');
    assert.ok(codexRow!.setupSources.some((source) => source.id === 'codex-mcp-integrations'), 'MCP config merged into the agent row');
    assert.equal(listed.agents.filter((agent) => agent.id === 'codex').length, 1, 'one row per agent');
    assert.ok(listed.agents.find((agent) => agent.id === 'claude'), 'claude row present');
    assert.ok(!JSON.stringify(listed).includes(SECRET_TEXT));

    // --- 1b. The page's list is reused for 5 min; "Scan again" rescans. ---
    const first = await agents.listImportAgentsCached({ now: 1_000 }, opts);
    assert.equal(first.cached, false, 'first page open scans');
    const reused = await agents.listImportAgentsCached({ now: 1_000 + 60_000 }, opts);
    assert.equal(reused.cached, true, 'reopen within 5 min reuses the scan');
    assert.deepEqual(reused.agents.map((a) => a.id), first.agents.map((a) => a.id), 'reused list is unchanged');
    const otherHome = await agents.listImportAgentsCached({ now: 1_000 + 60_000 }, { ...opts, homeDir: path.join(root, 'home-other') });
    assert.equal(otherHome.cached, false, 'different discovery roots never share a cached list');
    const forced = await agents.listImportAgentsCached({ now: 1_000 + 61_000, refresh: true }, opts);
    assert.equal(forced.cached, false, 'Scan again always rescans');
    const expired = await agents.listImportAgentsCached({ now: 1_000 + 61_000 + agents.IMPORT_AGENT_LIST_FRESH_MS }, opts);
    assert.equal(expired.cached, false, 'an expired list rescans');
    // Overlapping opens share one scan (no second walk while the first is running).
    const [one, two] = await Promise.all([
      agents.listImportAgentsCached({ now: 1_000 + 62_000, refresh: true }, opts),
      agents.listImportAgentsCached({ now: 1_000 + 62_000, refresh: true }, opts),
    ]);
    assert.equal(one.agents, two.agents, 'concurrent opens get the same scan (same result object)');
    // Interleaved roots A/B/A: the second A joins the first A scan instead of starting another.
    const optsB = { ...opts, homeDir: path.join(root, 'home-other') };
    const [a1, b1, a2] = await Promise.all([
      agents.listImportAgentsCached({ now: 1_000 + 63_000, refresh: true }, opts),
      agents.listImportAgentsCached({ now: 1_000 + 63_000, refresh: true }, optsB),
      agents.listImportAgentsCached({ now: 1_000 + 63_000, refresh: true }, opts),
    ]);
    assert.equal(a1.agents, a2.agents, 'A/B/A shares the A scan');
    assert.notEqual(a1.agents, b1.agents, 'different roots scan separately');

    // --- 2. Opening a row: titles without preview do not read the tail. ----
    opened.length = 0;
    const page = agents.listAgentChats('codex', { ...opts, limit: 50 });
    assert.ok(!JSON.stringify(page).includes(SECRET_TEXT), 'no preview text unless requested');
    assert.ok(!underRoot().includes(authFile), 'credential-named file never opened');
    assert.equal(page.total, 7, 'auth-named file excluded from listing');
    // --- 3. Preview only on explicit request. ------------------------------
    const withPreview = agents.listAgentChats('codex', { ...opts, limit: 50, preview: true });
    assert.ok(withPreview.chats.some((chat) => String(chat.preview || '').includes(SECRET_TEXT)), 'preview read on request');
    assert.ok(!underRoot().includes(authFile));
  } finally {
    (fs as any).openSync = realOpen;
    (fs as any).readFileSync = realReadFile;
  }

  // Paging is stable and bounded.
  const first = agents.listAgentChats('codex', { ...opts, limit: 3 });
  const second = agents.listAgentChats('codex', { ...opts, limit: 3, offset: 3 });
  assert.equal(first.chats.length, 3);
  assert.equal(first.hasMore, true);
  assert.equal(new Set([...first.chats, ...second.chats].map((chat) => chat.id)).size, 6);

  // --- 4. Grouping: Codex cwd is a folder guess; Claude projects are projects.
  const groups = agents.listAgentGroups('codex', opts);
  const alphaGroup = groups.groups.find((group) => group.chatCount === 5)!;
  assert.equal(alphaGroup.kind, 'folder');
  assert.ok(alphaGroup.label.startsWith('Folder: '));
  assert.equal(groups.looseChats, 1);
  const claudeGroups = agents.listAgentGroups('claude', opts);
  assert.equal(claudeGroups.groups[0].kind, 'project');
  assert.ok(!claudeGroups.groups[0].label.startsWith('Folder:'));

  // --- 4b. Opening one agent never walks another agent's folders. ----------
  // The opened-row listing used to run full-machine discovery first (~3 s of
  // synchronous lstat/readdir on a real PC, inside HTTP handlers).
  const touched: string[] = [];
  const realLstatSync = fs.lstatSync;
  const realReaddirSync = fs.readdirSync;
  const realStatSync = fs.statSync;
  (fs as any).lstatSync = (file: any, ...rest: any[]) => { touched.push(String(file)); return (realLstatSync as any)(file, ...rest); };
  (fs as any).readdirSync = (file: any, ...rest: any[]) => { touched.push(String(file)); return (realReaddirSync as any)(file, ...rest); };
  (fs as any).statSync = (file: any, ...rest: any[]) => { touched.push(String(file)); return (realStatSync as any)(file, ...rest); };
  try {
    const codexOnly = agents.listAgentGroups('codex', opts);
    assert.equal(codexOnly.totalChats, 7);
    const codexRoot = path.resolve(home, '.codex', 'sessions');
    const outside = touched.map((file) => path.resolve(file)).filter((file) => file.startsWith(path.resolve(root)) && !file.startsWith(codexRoot) && !codexRoot.startsWith(file));
    assert.deepEqual(outside, [], `codex listing walked unrelated folders: ${outside.join(', ')}`);
  } finally {
    (fs as any).lstatSync = realLstatSync;
    (fs as any).readdirSync = realReaddirSync;
    (fs as any).statSync = realStatSync;
  }
  assert.throws(() => agents.listAgentGroups('cursor', opts), /no chats to list/, 'non-browsable agents are refused');
  assert.throws(() => agents.listAgentGroups('not-an-agent', opts), /no chats to list/);
  assert.throws(() => agents.listAgentGroups('hermes', opts), /no chats to list/, 'an agent whose folder is absent is refused');

  // --- 5. Selection to request mapping: whole, partial, loose. -------------
  const all = agents.listAgentChats('codex', { ...opts, limit: 100 }).chats;
  const alphaChats = all.filter((chat) => chat.groupKey === alphaGroup.key);
  const betaGroup = groups.groups.find((group) => group.chatCount === 1)!;
  const loose = all.find((chat) => !chat.groupKey)!;
  const selection = { groups: [betaGroup.key], chats: [alphaChats[0].id, alphaChats[1].id, loose.id] };
  const preflight = agents.preflightAgentSelection('codex', selection, () => false, opts);
  assert.equal(preflight.totalChats, 4);
  assert.equal(preflight.looseChats, 1);
  const partial = preflight.groups.find((group) => group.key === alphaGroup.key)!;
  assert.deepEqual([partial.selected, partial.total, partial.all], [2, 5, false], 'partial project: 2 of 5');
  const whole = preflight.groups.find((group) => group.key === betaGroup.key)!;
  assert.deepEqual([whole.selected, whole.total, whole.all], [1, 1, true], 'whole project: all');
  const requested = preflight.requests.flatMap((request) => request.sourceFiles).map((file) => path.basename(file)).sort();
  const expected = [alphaChats[0].id, alphaChats[1].id, loose.id, all.find((chat) => chat.groupKey === betaGroup.key)!.id].map((id) => path.basename(id)).sort();
  assert.deepEqual(requested, expected, 'requests contain exactly the selected files');
  assert.ok(preflight.requests.every((request) => request.kind === 'conversation' && request.adapter === 'codex-local' && request.conversationMode === 'projects'));
  assert.equal(preflight.requests.reduce((sum, request) => sum + request.chatCount, 0), 4);

  // Exact count: whole group counts unlisted chats too (no "select everything on agent").
  const wholeAlpha = agents.preflightAgentSelection('codex', { groups: [alphaGroup.key] }, () => false, opts);
  assert.equal(wholeAlpha.totalChats, 5);
  assert.equal(wholeAlpha.groups[0].all, true);
  // Whole project minus one unticked chat: "4 of 5" without listing all ids.
  const allBut = agents.preflightAgentSelection('codex', { groups: [alphaGroup.key], exclude: [alphaChats[0].id] }, () => false, opts);
  assert.deepEqual([allBut.totalChats, allBut.groups[0].selected, allBut.groups[0].total, allBut.groups[0].all], [4, 4, 5, false]);
  const empty = agents.preflightAgentSelection('codex', {}, () => false, opts);
  assert.equal(empty.totalChats, 0);
  assert.equal(empty.requests.length, 0);
  const unknown = agents.preflightAgentSelection('codex', { chats: ['../../etc/passwd'] }, () => false, opts);
  assert.equal(unknown.totalChats, 0, 'unknown chat ids never become file paths');
  assert.equal(unknown.unknownChats, 1);

  // Batching keeps each request bounded.
  const big = agents.buildAgentImportRequests('/r', 'codex-local', 'Codex', Array.from({ length: 3 }, (_, i) => ({ absolutePath: `/r/${i}`, bytes: agents.MAX_AGENT_BATCH_BYTES / 2 + 1 })));
  assert.equal(big.length, 3);

  // --- 6. Duplicate skip count, against the real stable key. ---------------
  const fake = agents.preflightAgentSelection('codex', { groups: [alphaGroup.key] }, (input) => input.sourceConversationId === 'sess-a0', opts);
  assert.equal(fake.alreadyImported, 1);
  assert.equal(fake.toImport, 4);
  const ownerId = 'local';
  const request = agents.preflightAgentSelection('codex', { groups: [betaGroup.key] }, () => false, opts).requests[0];
  const created = await service.createImportJob({
    ownerId, workspacePath: workspace, kind: 'conversation', sourcePath: request.sourcePath, requestedAdapter: request.adapter,
    sourceLabel: request.sourceLabel, conversationMode: 'projects', sourceFiles: request.sourceFiles, overwrite: false,
  });
  assert.equal(created.job.status, 'preview_ready', `fixture preview: ${created.job.error || ''}`);
  const ids = (created.job.preview?.conversationSummaries || []).map((item: any) => item.id);
  const committed = await service.confirmImportJob(created.job.id, ownerId, ids);
  assert.equal(committed.status, 'completed');
  const isDup = (input: any) => service.isConversationAlreadyImported({ ...input, ownerId, workspacePath: workspace });
  const after = agents.preflightAgentSelection('codex', { groups: [betaGroup.key, alphaGroup.key] }, isDup, opts);
  assert.equal(after.totalChats, 6);
  assert.equal(after.alreadyImported, 1, 'the imported fixture chat is counted as already imported');
  assert.equal(after.toImport, 5);
  assert.throws(() => service.requestCancelImportJob(committed.id, ownerId), /running import/);

  // --- 7. A native rollout cannot consume the fallback for another file. ---
  for (const order of ['native-first', 'legacy-first']) {
    const dir = `mixed/${order}`;
    const native = write(`${dir}/rollout-native.jsonl`, codex(`${order}-native`, alpha, 'Native turn', 'Native reply'));
    const legacy = write(`${dir}/${order === 'native-first' ? 'rollout-z' : 'a'}.jsonl`,
      JSON.stringify({ sessionId: `${order}-legacy`, role: 'user', content: 'Legacy turn' }) + '\n');
    const invalid = write(`${dir}/rollout-unreadable.jsonl`, 'bad json\n');
    const sourceFiles = order === 'native-first' ? [native, legacy, invalid] : [legacy, native, invalid];
    const input = { ownerId, workspacePath: workspace, kind: 'conversation' as const, sourcePath: path.dirname(native),
      requestedAdapter: 'codex-local' as const, sourceFiles, sourceLabel: 'Codex', overwrite: false };
    const { job } = await service.createImportJob(input);
    const selected = job.preview?.conversationSummaries?.map((item) => item.id) || [];
    assert.equal(new Set(selected).size, 2, `${order}: both formats in preview`);
    assert.ok(job.preview?.warnings.some((w) => w.includes('rollout-unreadable.jsonl')));
    const saved = await service.confirmImportJob(job.id, ownerId, selected);
    assert.equal(saved.status, 'completed');
    assert.equal(new Set(saved.result?.sessionIds).size, 2);
    assert.equal(saved.result?.skipped, 0, 'no duplicate conversations');
    assert.equal((await service.createImportJob(input)).idempotent, true);
    const duplicate = await service.createImportJob({ ...input, sourceFiles: [legacy] });
    const replay = await service.confirmImportJob(duplicate.job.id, ownerId, duplicate.job.preview!.conversationSummaries!.map((item) => item.id));
    assert.equal(replay.result?.skipped, 1, 'legacy identity survives rebatching');
  }

  // --- 8. Cancel mid-import: a 30-chat batch stops between chats. ----------
  const bigOpts = { homeDir: path.join(root, 'big-home'), localAppData: path.join(root, 'big-local'), appData: path.join(root, 'big-roaming') };
  const bigCwd = process.platform === 'win32' ? 'C:\\work\\big' : '/work/big';
  for (let index = 0; index < 30; index += 1) {
    write(`big-home/.codex/sessions/2026/09/01/rollout-big${index}.jsonl`, codex(`sess-big${index}`, bigCwd, `Big task ${index}`, `Big reply ${index}`));
  }
  const bigGroup = agents.listAgentGroups('codex', bigOpts).groups[0];
  assert.ok(bigGroup && bigGroup.chatCount >= 30, 'cancel fixture group has at least 30 chats');
  const bigRequest = agents.preflightAgentSelection('codex', { groups: [bigGroup.key] }, () => false, bigOpts).requests[0];
  const bigCreated = await service.createImportJob({
    ownerId, workspacePath: workspace, kind: 'conversation', sourcePath: bigRequest.sourcePath, requestedAdapter: bigRequest.adapter,
    sourceLabel: bigRequest.sourceLabel, conversationMode: 'projects', sourceFiles: bigRequest.sourceFiles, overwrite: false,
  });
  assert.equal(bigCreated.job.status, 'preview_ready', `cancel fixture preview: ${bigCreated.job.error || ''}`);
  const bigIds = (bigCreated.job.preview?.conversationSummaries || []).map((item: any) => item.id);
  assert.ok(bigIds.length >= 30, 'cancel fixture preview lists at least 30 chats');
  const bigJobId = bigCreated.job.id;
  const bigConfirm = service.confirmImportJob(bigJobId, ownerId, bigIds);
  // The cancel must arrive the way a real HTTP request does: as a separate macrotask.
  // Without a yield between chats the whole import finishes first and this cancel is refused.
  let cancelStatus = '';
  let cancelError: any = null;
  await new Promise<void>((resolve) => setImmediate(() => {
    cancelStatus = String(service.getImportJob(bigJobId, ownerId)?.status || '');
    try { service.requestCancelImportJob(bigJobId, ownerId); } catch (error) { cancelError = error; }
    resolve();
  }));
  assert.equal(cancelStatus, 'committing', 'a cancel arriving as a separate request finds the import still running');
  assert.equal(cancelError, null, `cancel is accepted mid-import: ${cancelError?.message || ''}`);
  const cancelled = await bigConfirm;
  const cancelledResult: any = cancelled.result || {};
  assert.ok(Number(cancelledResult.notStarted) >= 1 && Number(cancelledResult.notStarted) < bigIds.length, `cancel stops mid-import (notStarted=${cancelledResult.notStarted})`);
  assert.ok(cancelledResult.cancelledAt, 'cancelled import records cancelledAt');
  assert.notEqual(cancelled.status, 'completed', 'cancelled import is not reported as completed');


  // --- 7. Empty state: a fresh install with no agents. ---------------------
  const bare = path.join(root, 'bare');
  fs.mkdirSync(bare, { recursive: true });
  assert.deepEqual((await agents.listImportAgents({ homeDir: bare, localAppData: path.join(bare, 'l'), appData: path.join(bare, 'r') })).agents, []);

  fs.rmSync(root, { recursive: true, force: true });
  // --- 6. Large agent: cold warm-up yields; warm cache does not; sync path still right.
  const bigOpts2 = { homeDir: path.join(root, 'home-large'), localAppData, appData };
  for (let index = 0; index < 60; index += 1) {
    write(`home-large/.codex/sessions/2026/08/10/rollout-l${index}.jsonl`, codex(`sess-l${index}`, alpha, `Large task ${index}`, `large ${index}`));
  }
  agents.clearAgentFactsCache();
  let ticked = false;
  const pending = agents.warmAgentIndex('codex', bigOpts2);
  setImmediate(() => { ticked = true; });
  await pending;
  assert.equal(ticked, true, 'cold warm-up yields to the event loop');
  let ticked2 = false;
  const pending2 = agents.warmAgentIndex('codex', bigOpts2);
  setImmediate(() => { ticked2 = true; });
  await pending2;
  assert.equal(ticked2, true, 'warm filesystem enumeration also yields');
  assert.equal(agents.listAgentGroups('codex', bigOpts2).totalChats, 60, 'sync listing correct after warm-up');

  console.log('import-agents regression passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
