import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Reversible chat membership: attach/move/detach/delete semantics, the session->project index,
// and the prometheus_thread_ops project actions. Chats must never be deleted by a membership action.

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-project-membership-'));
  process.env.PROMETHEUS_DATA_DIR = root;
  process.env.PROMETHEUS_WORKSPACE_DIR = root;

  try {
    const sessionApi = await import('../session');
    const storeApi = await import('./project-store');
    const threadOps = await import('../threads/thread-ops');

    const seed = (id: string): void => {
      sessionApi.addMessage(id, { role: 'user', content: `hello ${id}`, timestamp: Date.now() });
      sessionApi.flushSession(id);
    };

    // ── Store: attach / move / idempotent ─────────────────────────────────────
    seed('chat_one');
    seed('chat_two');
    const alpha = storeApi.createProject('Alpha');
    const beta = storeApi.createProject('Beta');

    assert.equal(storeApi.findProjectBySessionId('chat_one'), null, 'unowned chat has no project');
    assert.ok(storeApi.attachSessionToProject(alpha.id, 'chat_one'), 'attach existing unowned chat');
    assert.equal(storeApi.findProjectBySessionId('chat_one')?.id, alpha.id);
    storeApi.attachSessionToProject(alpha.id, 'chat_one');
    assert.equal(storeApi.getProject(alpha.id)!.sessions.filter((s) => s.id === 'chat_one').length, 1, 'attach is idempotent');

    storeApi.attachSessionToProject(beta.id, 'chat_one');
    assert.equal(storeApi.getProject(alpha.id)!.sessions.some((s) => s.id === 'chat_one'), false, 'source project loses the chat');
    assert.equal(storeApi.getProject(beta.id)!.sessions.filter((s) => s.id === 'chat_one').length, 1, 'target holds the chat once');
    assert.equal(storeApi.findProjectBySessionId('chat_one')?.id, beta.id, 'index follows the move, no stale owner');

    assert.equal(storeApi.attachSessionToProject('missing_project', 'chat_two'), null, 'unknown project returns null');
    assert.equal(storeApi.attachSessionToProject(beta.id, 'no_such_chat'), null, 'unknown session returns null');
    assert.equal(sessionApi.sessionExists('no_such_chat'), false, 'attach never creates a session');

    // ── Store: detach keeps the chat; explicit delete removes it ─────────────
    assert.equal(storeApi.detachSessionFromProject(beta.id, 'chat_one'), true);
    assert.equal(storeApi.findProjectBySessionId('chat_one'), null, 'detached chat has no stale owner');
    assert.equal(sessionApi.sessionExists('chat_one'), true, 'detach keeps the chat');
    assert.ok(sessionApi.getSession('chat_one').history.length > 0, 'detach keeps history');

    storeApi.attachSessionToProject(alpha.id, 'chat_two');
    assert.equal(storeApi.deleteSessionFromProject(alpha.id, 'chat_two'), true);
    assert.equal(sessionApi.sessionExists('chat_two'), false, 'explicit delete path removes the chat');

    // ── Store: project delete keeps chats by default ─────────────────────────
    seed('chat_keep');
    seed('chat_drop');
    const gamma = storeApi.createProject('Gamma');
    storeApi.attachSessionToProject(gamma.id, 'chat_keep');
    storeApi.attachSessionToProject(gamma.id, 'chat_drop');
    assert.equal(storeApi.deleteProject(gamma.id), true);
    assert.equal(sessionApi.sessionExists('chat_keep'), true, 'project delete keeps chats by default');
    assert.equal(sessionApi.sessionExists('chat_drop'), true, 'project delete keeps chats by default');
    assert.equal(storeApi.findProjectBySessionId('chat_keep'), null, 'deleted project owns nothing');

    const delta = storeApi.createProject('Delta');
    storeApi.attachSessionToProject(delta.id, 'chat_drop');
    assert.equal(storeApi.deleteProject(delta.id, { keepSessions: false }), true);
    assert.equal(sessionApi.sessionExists('chat_drop'), false, 'keepSessions:false deletes the chats');

    // ── prometheus_thread_ops project actions ────────────────────────────────
    seed('chat_ops');
    const run = (args: any, deps: any = {}) => threadOps.executePrometheusThreadOps('owner_main', args, deps);

    const shared1 = storeApi.createProject('Shared Name');
    const shared2 = storeApi.createProject('shared name');
    await assert.rejects(run({ action: 'move_to_project', session_id: 'chat_ops', project_name: 'SHARED NAME' }), (err: any) => {
      assert.match(err.message, /ambiguous/);
      assert.match(err.message, new RegExp(shared1.id));
      assert.match(err.message, new RegExp(shared2.id));
      return true;
    }, 'ambiguous name errors and lists candidates');
    await assert.rejects(run({ action: 'move_to_project', session_id: 'chat_ops', project_name: 'No Such Project' }), /No project named/, 'missing name errors');
    await assert.rejects(run({ action: 'move_to_project', session_id: 'chat_ops' }), /exactly one/, 'no locator errors');
    await assert.rejects(run({ action: 'move_to_project', session_id: 'chat_ops', project_id: beta.id, project_name: 'Beta' }), /exactly one/, 'two locators error');
    assert.equal(storeApi.findProjectBySessionId('chat_ops'), null, 'failed moves change nothing');

    const unique = storeApi.createProject('Unique Epsilon');
    const movedByName = await run({ action: 'move_to_project', session_id: 'chat_ops', project_name: 'unique epsilon' });
    assert.equal(movedByName.project.id, unique.id, 'move by case-insensitive exact name works');
    assert.equal(storeApi.findProjectBySessionId('chat_ops')?.id, unique.id);
    const movedAgain = await run({ action: 'move_to_project', session_id: 'chat_ops', project_id: unique.id });
    assert.equal(movedAgain.project.id, unique.id, 'same-project move is idempotent');

    const listed = await run({ action: 'list_projects' });
    const epsilonRow = listed.projects.find((p: any) => p.id === unique.id);
    assert.equal(epsilonRow.sessionCount, 1);
    assert.deepEqual(epsilonRow.sessions.map((s: any) => s.id), ['chat_ops']);
    assert.equal(listed.note, undefined, 'no truncation note when every chat is listed');

    // list_projects honors limit (chats per project) and says when more exist.
    const crowded = storeApi.createProject('Crowded Zeta');
    for (const id of ['chat_z1', 'chat_z2', 'chat_z3']) { seed(id); storeApi.attachSessionToProject(crowded.id, id); }
    const limited = await run({ action: 'list_projects', limit: 2 });
    const crowdedRow = limited.projects.find((p: any) => p.id === crowded.id);
    assert.equal(crowdedRow.sessionCount, 3, 'sessionCount keeps the full count');
    assert.equal(crowdedRow.sessions.length, 2, 'limit caps chats listed per project');
    assert.equal(crowdedRow.moreSessions, 1);
    assert.match(String(limited.note), /more chats than shown/);
    for (const id of ['chat_z1', 'chat_z2', 'chat_z3']) storeApi.detachSessionFromProject(crowded.id, id);
    storeApi.deleteProject(crowded.id);

    const removed = await run({ action: 'remove_from_project', session_id: 'chat_ops' });
    assert.deepEqual(removed, { removed: true, sessionId: 'chat_ops', projectId: unique.id });
    assert.equal(sessionApi.sessionExists('chat_ops'), true, 'remove_from_project never deletes the chat');
    assert.equal(storeApi.findProjectBySessionId('chat_ops'), null);
    const removedAgain = await run({ action: 'remove_from_project', session_id: 'chat_ops' });
    assert.deepEqual(removedAgain, { removed: false, reason: 'not_in_project', sessionId: 'chat_ops' });

    const created = await run({ action: 'create_project', title: 'Agent Made' });
    assert.ok(created.project.id && created.project.name === 'Agent Made', 'create_project makes a project');
    await assert.rejects(run({ action: 'create_project', title: 'Outside', workspace: os.tmpdir() }), /outside the folders Prometheus can access/, 'create_project rejects paths outside the workspace');

    await assert.rejects(
      run({ action: 'move_to_project', session_id: 'chat_ops', project_id: unique.id }, { ownerSessionIdOverride: 'owner_main', supervisionIdOverride: 'sup_1' }),
      /may only inspect/,
      'hidden supervisor cannot use project actions',
    );

    // ── Index recovery after an outside JSON edit (warm cache, then edit disk directly) ──
    const warm = storeApi.createProject('Warm A');
    const cold = storeApi.createProject('Warm B');
    seed('chat_ext');
    storeApi.attachSessionToProject(warm.id, 'chat_ext');
    assert.equal(storeApi.findProjectBySessionId('chat_ext')?.id, warm.id, 'warm cache sees the owner');
    const projectFile = (id: string): string => {
      const hit = (fs.readdirSync(root, { recursive: true }) as string[]).map(String).find((p) => p.endsWith(`${id}.json`));
      assert.ok(hit, `project file exists for ${id}`);
      return path.join(root, hit!);
    };
    const editOnDisk = (id: string, mutate: (sessions: any[]) => any[]): void => {
      const file = projectFile(id);
      const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
      parsed.sessions = mutate(parsed.sessions || []);
      fs.writeFileSync(file, JSON.stringify(parsed, null, 2), 'utf-8');
    };
    editOnDisk(warm.id, (sessions) => sessions.filter((s) => s.id !== 'chat_ext'));
    editOnDisk(cold.id, (sessions) => [...sessions, { id: 'chat_ext', title: 'External' }]);
    assert.equal(storeApi.findProjectBySessionId('chat_ext')?.id, cold.id, 'outside edit: returns the true owner, not the stale one');
    editOnDisk(cold.id, (sessions) => sessions.filter((s) => s.id !== 'chat_ext'));
    assert.equal(storeApi.findProjectBySessionId('chat_ext'), null, 'outside removal: never returns the stale owner');

    // ── Session-list membership map: per-file cache, every write path visible ──
    const membership = () => storeApi.listSessionProjectMembership();
    const sameAsListProjectsScan = (label: string): void => {
      const expected = new Map<string, { id: string; name: string }>();
      for (const project of storeApi.listProjects()) {
        for (const session of project.sessions) if (!expected.has(session.id)) expected.set(session.id, { id: project.id, name: project.name });
      }
      const byKey = (a: [string, unknown], b: [string, unknown]) => a[0].localeCompare(b[0]);
      assert.deepEqual([...membership()].sort(byKey), [...expected].sort(byKey), `${label}: same answer as the listProjects() scan it replaces`);
    };
    seed('chat_map');
    const mapA = storeApi.createProject('Map A');
    const mapB = storeApi.createProject('Map B');
    storeApi.attachSessionToProject(mapA.id, 'chat_map');
    assert.deepEqual(membership().get('chat_map'), { id: mapA.id, name: 'Map A' }, 'map sees the owner');
    sameAsListProjectsScan('after attach');

    const realReadFileSync = fs.readFileSync;
    let projectFileReads = 0;
    (fs as any).readFileSync = function patchedReadFileSync(this: unknown, file: any, ...rest: any[]) {
      if (/[\\/]projects[\\/][^\\/]+\.json$/.test(String(file))) projectFileReads += 1;
      return (realReadFileSync as any).call(this, file, ...rest);
    };
    try {
      projectFileReads = 0;
      membership();
      assert.equal(projectFileReads, 0, 'a warm call re-reads no project file');
      storeApi.updateProject(mapA.id, { name: 'Map A renamed' });
      projectFileReads = 0;
      assert.equal(membership().get('chat_map')?.name, 'Map A renamed', 'rename through the store is visible');
      assert.equal(projectFileReads, 1, 'only the changed project file is re-read');
    } finally {
      (fs as any).readFileSync = realReadFileSync;
    }

    editOnDisk(mapA.id, (sessions) => sessions.filter((s) => s.id !== 'chat_map'));
    editOnDisk(mapB.id, (sessions) => [...sessions, { id: 'chat_map', title: 'moved by hand' }]);
    assert.equal(membership().get('chat_map')?.id, mapB.id, 'a hand edit on disk is visible on the next call');
    sameAsListProjectsScan('after hand edit');
    editOnDisk(mapA.id, (sessions) => [...sessions, { id: 'chat_map', title: 'shared by hand' }]);
    sameAsListProjectsScan('chat listed in two projects');
    fs.unlinkSync(projectFile(mapA.id));
    assert.equal(membership().get('chat_map')?.id, mapB.id, 'a project file removed outside the store drops out');
    storeApi.deleteProject(mapB.id);
    assert.equal(membership().has('chat_map'), false, 'a deleted project owns nothing');
    sameAsListProjectsScan('after delete');

    // ── listProjects(): per-file stamp cache, private copies, outside edits visible ──
    seed('chat_list');
    const listA = storeApi.createProject('List A');
    storeApi.attachSessionToProject(listA.id, 'chat_list');
    const findListA = () => storeApi.listProjects().find((p) => p.id === listA.id);
    assert.deepEqual(findListA()?.sessions.map((s) => s.id), ['chat_list'], 'listed project carries its chats');
    const mutated = findListA()!;
    mutated.name = 'poisoned';
    mutated.sessions.push({ id: 'ghost', title: 'ghost', createdAt: 0, updatedAt: 0 });
    assert.equal(findListA()?.name, 'List A', 'mutating a listed project never changes the next listing');
    assert.deepEqual(findListA()?.sessions.map((s) => s.id), ['chat_list'], 'listed chats are a private copy');
    {
      const realRead = fs.readFileSync;
      let reads = 0;
      (fs as any).readFileSync = function countingRead(this: unknown, file: any, ...rest: any[]) {
        if (/[\\/]projects[\\/][^\\/]+\.json$/.test(String(file))) reads += 1;
        return (realRead as any).call(this, file, ...rest);
      };
      try {
        storeApi.listProjects();
        reads = 0;
        storeApi.listProjects();
        assert.equal(reads, 0, 'a warm listProjects() re-reads no project file');
        storeApi.updateProject(listA.id, { name: 'List A renamed' });
        reads = 0;
        assert.equal(findListA()?.name, 'List A renamed', 'a store write is visible on the next listing');
        assert.equal(reads, 1, 'only the changed project file is re-read');
      } finally {
        (fs as any).readFileSync = realRead;
      }
    }
    editOnDisk(listA.id, (sessions) => [...sessions, { id: 'chat_hand', title: 'added by hand', createdAt: Date.now(), updatedAt: Date.now() }]);
    assert.ok(findListA()?.sessions.some((s) => s.id === 'chat_hand'), 'a hand edit on disk is visible on the next listing');
    fs.unlinkSync(projectFile(listA.id));
    assert.equal(findListA(), undefined, 'a project file removed outside the store drops out of the listing');

    // Unstarted-chat pruning: an indexed chat is kept; a vanished row past the grace window is dropped.
    const pruneTarget = { id: 'not_on_disk', sessions: [
      { id: 'chat_list', title: 'real', createdAt: 0, updatedAt: 0 },
      { id: 'never_sent', title: 'gone', createdAt: 0, updatedAt: 0 },
      { id: 'just_created', title: 'fresh', createdAt: Date.now(), updatedAt: Date.now() },
    ] };
    assert.deepEqual(storeApi.pruneUnstartedProjectChats(pruneTarget).sessions!.map((s) => s.id), ['chat_list', 'just_created'], 'prune keeps indexed and in-grace chats, drops the vanished one');


    // ── Router: strict booleans, 400/404 paths, delete counts (real express app) ──
    const express = (await import('express')).default;
    const { router: projectsRouter } = await import('../routes/projects.router');
    const app = express();
    app.use(express.json());
    app.use(projectsRouter);
    const server = await new Promise<import('node:http').Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const base = `http://127.0.0.1:${(server.address() as any).port}`;
      const call = async (method: string, url: string, body?: unknown): Promise<{ status: number; json: any }> => {
        const res = await fetch(base + url, {
          method,
          headers: body === undefined ? undefined : { 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: res.status, json: await res.json().catch(() => null) };
      };

      const routed = storeApi.createProject('Routed');
      seed('chat_route');
      storeApi.attachSessionToProject(routed.id, 'chat_route');

      const peer = storeApi.createProject('Sidebar peer');
      seed('chat_peer');
      storeApi.attachSessionToProject(routed.id, 'chat_peer');
      const before = storeApi.getProject(routed.id)!;
      const order = (body: unknown) => call('POST', '/api/projects/reorder', body);
      const sidebar = async () => (await call('GET', '/api/projects')).json;
      const ids = [routed.id, peer.id];
      const chats = ['chat_route', 'chat_peer'];
      assert.equal((await order({ ids })).status, 200);
      assert.equal((await order({ ids: chats, projectId: routed.id })).status, 200);
      const future = Date.now() + 60_000;
      const active = storeApi.listSidebarProjects(p => ({
        ...p, updatedAt: p.id === peer.id ? future : p.updatedAt,
        sessions: p.sessions.map(s => s.id === 'chat_peer' ? { ...s, updatedAt: future, lastMessageAt: future } : s),
      }));
      assert.deepEqual(active.slice(0, 2).map(p => p.id), ids, 'activity respects manual project order');
      assert.deepEqual(active[0].sessions.map(s => s.id), chats, 'activity respects manual chat order');
      const sorted = await sidebar();
      assert.deepEqual(sorted.slice(0, 2).map((p: any) => p.id), ids);
      assert.deepEqual(sorted[0].sessions.map((s: any) => s.id), chats);
      assert.equal(storeApi.getProject(routed.id)!.updatedAt, before.updatedAt);
      for (const body of [{ ids: [peer.id, peer.id] }, { ids: [peer.id, 'missing'] }, { ids: chats, projectId: peer.id }, { ids, projectId: null }]) {
        assert.equal((await order(body)).status, 400);
      }
      assert.deepEqual(await run({ action: 'reorder_projects', ordered_ids: [...chats].reverse(), project_id: routed.id }), { reordered: 2 });
      assert.deepEqual((await sidebar())[0].sessions.map((s: any) => s.id), [...chats].reverse());
      await call('PATCH', `/api/projects/${peer.id}`, { pinned: true });
      assert.equal((await sidebar())[0].id, peer.id);
      assert.equal((await order({ ids })).status, 400, 'stale drag cannot cross pinned groups');
      await call('PATCH', `/api/projects/${peer.id}`, { pinned: false });
      assert.ok(!storeApi.getProject(peer.id)!.pinnedAt);
      const ranksFile = path.join(path.dirname(projectFile(peer.id)), 'sidebar.order');
      const savedRanks = fs.readFileSync(ranksFile, 'utf8');
      fs.writeFileSync(ranksFile, '{');
      assert.ok((await sidebar()).some((p: any) => p.id === peer.id), 'broken order does not hide projects');
      assert.equal((await order({ ids })).status, 500);
      assert.equal(fs.readFileSync(ranksFile, 'utf8'), '{', 'do not overwrite unreadable ranks');
      fs.writeFileSync(ranksFile, savedRanks);
      storeApi.detachSessionFromProject(routed.id, 'chat_peer');
      assert.equal((await order({ ids: chats, projectId: routed.id })).status, 400, 'stale drag cannot reattach');

      const badChat = await call('DELETE', `/api/projects/${routed.id}/sessions/chat_route?deleteChat=garbage`);
      assert.equal(badChat.status, 400, 'deleteChat=garbage is 400');
      assert.equal(storeApi.findProjectBySessionId('chat_route')?.id, routed.id, 'bad deleteChat changes nothing (still owned)');
      assert.equal(sessionApi.sessionExists('chat_route'), true, 'bad deleteChat changes nothing (chat kept)');

      const badProject = await call('DELETE', `/api/projects/${routed.id}?deleteSessions=garbage`);
      assert.equal(badProject.status, 400, 'deleteSessions=garbage is 400');
      assert.ok(storeApi.getProject(routed.id), 'bad deleteSessions changes nothing (project kept)');

      const noSession = await call('POST', `/api/projects/${routed.id}/sessions/attach`, {});
      assert.equal(noSession.status, 400, 'attach without sessionId is 400');
      const noProject = await call('POST', '/api/projects/missing_project_id/sessions/attach', { sessionId: 'chat_route' });
      assert.equal(noProject.status, 404, 'attach to unknown project is 404');
      const noChat = await call('POST', `/api/projects/${routed.id}/sessions/attach`, { sessionId: 'no_such_chat' });
      assert.equal(noChat.status, 404, 'attach unknown session is 404');
      assert.equal(sessionApi.sessionExists('no_such_chat'), false, 'failed attach creates nothing');

      seed('chat_count_a');
      seed('chat_count_b');
      const keepCounted = storeApi.createProject('Keep Counted');
      storeApi.attachSessionToProject(keepCounted.id, 'chat_count_a');
      storeApi.attachSessionToProject(keepCounted.id, 'chat_count_b');
      const keepRes = await call('DELETE', `/api/projects/${keepCounted.id}?deleteSessions=false`);
      assert.equal(keepRes.status, 200);
      assert.deepEqual([keepRes.json.deletedSessions, keepRes.json.keptSessions], [0, 2], 'keep mode counts 0 deleted, 2 kept');
      assert.equal(sessionApi.sessionExists('chat_count_a'), true, 'keep mode keeps chats');

      const dropCounted = storeApi.createProject('Drop Counted');
      seed('chat_drop_a');
      seed('chat_drop_b');
      storeApi.attachSessionToProject(dropCounted.id, 'chat_drop_a');
      storeApi.attachSessionToProject(dropCounted.id, 'chat_drop_b');
      const dropRes = await call('DELETE', `/api/projects/${dropCounted.id}?deleteSessions=true`);
      assert.equal(dropRes.status, 200);
      assert.deepEqual([dropRes.json.deletedSessions, dropRes.json.keptSessions], [2, 0], 'delete mode counts 2 deleted, 0 kept');
      assert.equal(sessionApi.sessionExists('chat_drop_a'), false, 'deleteSessions=true deletes the chats');

      const detachRes = await call('DELETE', `/api/projects/${routed.id}/sessions/chat_route?deleteChat=false`);
      assert.equal(detachRes.status, 200, 'deleteChat=false detaches');
      assert.equal(sessionApi.sessionExists('chat_route'), true, 'detach keeps the chat');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    console.log('project-membership regression passed');
  } finally {
    // The audit logger may still be flushing into the temp dir; retry instead of failing on ENOTEMPTY.
    // Best-effort: a Windows temp dir left behind must not turn a passing test into a failure.
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
    catch (error: any) { console.warn(`[project-membership] temp cleanup skipped: ${error?.code || error}`); }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
