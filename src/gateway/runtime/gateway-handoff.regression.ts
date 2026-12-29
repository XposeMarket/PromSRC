/**
 * Warm handoff regression: protocol framing, manifest discovery, a real
 * host↔client session over the local socket (mirror, control round-trip,
 * broadcast relay, drain completion), host loss detection, and the registry's
 * remote-runtime behaviour against a temporary state directory.
 *
 *   npx tsx src/gateway/runtime/gateway-handoff.regression.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

// An emptied event loop ends the process with code 0 in the middle of main();
// without this guard that reads as a pass in CI.
let finished = false;
process.on('exit', (code) => {
  if (code === 0 && !finished) {
    console.error('gateway handoff regression: exited before finishing');
    process.exitCode = 1;
  }
});

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-gateway-handoff-'));
  process.env.PROMETHEUS_DATA_DIR = root;
  process.env.PROMETHEUS_WORKSPACE_DIR = root;
  const stateDir = path.join(root, '.prometheus');
  fs.mkdirSync(stateDir, { recursive: true });

  const protocol = await import('./gateway-handoff-protocol');
  const { GatewayHandoffHost } = await import('./gateway-handoff-host');
  const { GatewayHandoffClient, adoptGatewayHandoffHosts, missingListenerMeansNotHosting } = await import('./gateway-handoff-client');

  // ── Framing ────────────────────────────────────────────────────────────────
  {
    const seen: any[] = [];
    const errors: string[] = [];
    const parser = protocol.createGatewayHandoffFrameParser((m) => seen.push(m), (e) => errors.push(e.message), 200);
    const frame = protocol.encodeGatewayHandoffFrame({ protocolVersion: 1, type: 'heartbeat', at: 5, runningCount: 2 })!;
    // Split one frame across two chunks and follow it with garbage + an oversized frame.
    parser.push(frame.slice(0, 10));
    parser.push(frame.slice(10) + 'not json\n');
    parser.push('x'.repeat(300));
    parser.push('\n' + frame);
    assert.equal(seen.length, 2, 'both valid frames decode across chunk boundaries');
    assert.equal(seen[0].type, 'heartbeat');
    assert.ok(errors.some((e) => /Unrecognized|JSON/.test(e)), 'invalid JSON is reported');
    assert.ok(errors.some((e) => /exceeded/.test(e)), 'oversized frames are reported and dropped');
    assert.equal(protocol.encodeGatewayHandoffFrame({ protocolVersion: 1, type: 'broadcast', data: { big: 'y'.repeat(300) } }, 200), null);
    assert.ok(protocol.isGatewayHandoffLauncherNotice({ type: 'gateway_handoff', hostPid: 12, socketPath: 'x' }));
    assert.equal(protocol.isGatewayHandoffLauncherNotice({ type: 'gateway_handoff', hostPid: 0, socketPath: 'x' }), false);
    const winPath = protocol.resolveGatewayHandoffSocketPath('C:\\state', 42, 'win32');
    assert.ok(winPath.startsWith('\\\\.\\pipe\\prometheus-handoff-') && winPath.endsWith('-42'));
    const posixPath = protocol.resolveGatewayHandoffSocketPath('/state', 42, 'linux');
    assert.ok(posixPath.endsWith('-42.sock'));
  }

  // ── Manifests ──────────────────────────────────────────────────────────────
  {
    protocol.writeGatewayHandoffManifest(stateDir, {
      version: 1, hostPid: 999_999, processStartedAt: 1, socketPath: 'nope', startedAt: 1, reason: 'stale', runtimeIds: ['a'],
    });
    const listed = protocol.readGatewayHandoffManifests(stateDir);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].hostPid, 999_999);
    const adoption = await adoptGatewayHandoffHosts({
      stateDir,
      adapter: unusedAdapter(),
      isPidAlive: () => false,
    });
    assert.equal(adoption.staleManifests, 1, 'a dead host manifest is cleared');
    assert.equal(protocol.readGatewayHandoffManifests(stateDir).length, 0);
  }

  // ── Live host ↔ client session ─────────────────────────────────────────────
  {
    const hostPid = 4242;
    let running: any[] = [
      { id: 'rt-task', kind: 'background_task', label: 'long task', startedAt: 1, status: 'running', taskId: 'task-1', sessionId: 'task_task-1', abortable: true },
      { id: 'rt-chat', kind: 'main_chat', label: 'chat', startedAt: 2, status: 'running', sessionId: 'default', abortable: true },
    ];
    const controls: Array<{ op: string; args: any }> = [];
    const host = new GatewayHandoffHost({
      stateDir,
      hostPid,
      reason: 'test restart',
      socketPath: protocol.resolveGatewayHandoffSocketPath(stateDir, hostPid),
      listRunningRuntimes: () => running,
      onControl: (op, args) => {
        controls.push({ op, args });
        if (op === 'runtime_abort') {
          running = running.filter((r) => r.id !== args.runtimeId);
          return { ok: true };
        }
        return { ok: false, error: 'nope' };
      },
      heartbeatIntervalMs: 1_000,
      log: () => undefined,
    });
    await host.start();
    assert.equal(protocol.readGatewayHandoffManifests(stateDir).length, 1, 'host writes its manifest');

    // Broadcasts before the client connects are queued and flushed on connect.
    host.broadcast({ type: 'early', n: 1 });

    const events: string[] = [];
    const mirrored = new Map<string, any>();
    const adapter = {
      syncHostRuntimes(pid: number, runtimes: any[]) {
        events.push(`sync:${pid}:${runtimes.map((r) => r.id).join(',')}`);
        for (const r of runtimes) mirrored.set(r.id, r);
      },
      upsertHostRuntime(_pid: number, runtime: any, eventType: string) {
        events.push(`upsert:${runtime.id}:${eventType}`);
        mirrored.set(runtime.id, runtime);
      },
      deleteHostRuntime(_pid: number, runtimeId: string, eventType: string) {
        events.push(`delete:${runtimeId}:${eventType}`);
        mirrored.delete(runtimeId);
      },
      broadcast(data: any) { events.push(`broadcast:${data.type}`); },
      sessionFlushed(sessionId: string) { events.push(`flushed:${sessionId}`); },
      hostDrained(pid: number, ids: string[]) { events.push(`drained:${pid}:${ids.join(',')}`); },
      hostLost(pid: number, reason: string) { events.push(`lost:${pid}:${reason}`); },
      log: () => undefined,
    };
    const adoption = await adoptGatewayHandoffHosts({ stateDir, adapter, isPidAlive: () => true, connectTimeoutMs: 5_000 });
    assert.equal(adoption.hosts.length, 1, 'client adopts the live host');
    const client = adoption.hosts[0];
    assert.equal(client.hostPid, hostPid);
    assert.ok(events.includes(`sync:${hostPid}:rt-task,rt-chat`), `hello syncs the running set (${events.join(' | ')})`);
    await waitFor(() => events.includes('broadcast:early'), 2_000, 'queued broadcast flushed after connect');

    host.upsertRuntime(running[0], 'working');
    host.sessionFlushed('task_task-1');
    host.broadcast({ type: 'tool_call' });
    await waitFor(() => events.includes('upsert:rt-task:working') && events.includes('flushed:task_task-1') && events.includes('broadcast:tool_call'), 2_000, 'live events relayed');

    const abort = await client.control('runtime_abort', { runtimeId: 'rt-chat', reason: 'operator_abort' });
    assert.equal(abort.ok, true, 'control round-trip succeeds');
    assert.equal(controls[0]?.op, 'runtime_abort');
    const bad = await client.control('task_pause', { taskId: 'x' });
    assert.equal(bad.ok, false);
    assert.equal(bad.error, 'nope');

    host.deleteRuntime('rt-chat', 'aborted', running.find((r) => r.id === 'rt-chat'));
    await waitFor(() => events.includes('delete:rt-chat:aborted'), 2_000, 'delete relayed');

    await host.complete(['rt-late']);
    await waitFor(() => events.some((e) => e.startsWith(`drained:${hostPid}:rt-late`)), 2_000, 'drain_complete delivered');
    assert.equal(protocol.readGatewayHandoffManifests(stateDir).length, 0, 'manifest removed after drain');
    assert.equal(client.currentState, 'drained');
    const afterClose = await client.control('runtime_abort', { runtimeId: 'rt-task' });
    assert.equal(afterClose.ok, false, 'control after drain fails cleanly');
  }

  // ── Host loss (socket drops and pid is dead) ───────────────────────────────
  {
    const hostPid = 5151;
    const host = new GatewayHandoffHost({
      stateDir,
      hostPid,
      reason: 'crash test',
      socketPath: protocol.resolveGatewayHandoffSocketPath(stateDir, hostPid),
      listRunningRuntimes: () => [{ id: 'rt-x', kind: 'subagent', label: 'x', startedAt: 1, status: 'running' }],
      onControl: () => ({ ok: true }),
      log: () => undefined,
    });
    await host.start();
    const lost: string[] = [];
    let alive = true;
    const client = new GatewayHandoffClient({
      manifest: protocol.readGatewayHandoffManifests(stateDir)[0],
      adapter: { ...unusedAdapter(), syncHostRuntimes: () => undefined, hostLost: (_pid, reason) => lost.push(reason), log: () => undefined },
      isPidAlive: () => alive,
      stateDir,
      connectTimeoutMs: 3_000,
      connectRetryMs: 100,
      reconnectWindowMs: 2_000,
    });
    assert.equal(await client.connect(), true);
    alive = false;
    host.stop(); // simulate the host dying without drain_complete
    await waitFor(() => lost.length > 0, 5_000, 'client reports host loss');
    assert.equal(client.currentState, 'lost');
    assert.equal(protocol.readGatewayHandoffManifests(stateDir).length, 0, 'lost host manifest cleared');
    client.close();
  }

  // ── A hello larger than one frame still adopts (2026-12-02 incident) ───────
  {
    const hostPid = 6262;
    const tail = 'n'.repeat(200_000);
    const running = Array.from({ length: 8 }, (_, i) => ({
      id: `rt-big-${i}`, kind: 'main_chat', label: `chat ${i}`, startedAt: i + 1, status: 'running', sessionId: `big-${i}`, checkpoint: { narrationTail: tail },
    }));
    const fitted = protocol.fitGatewayHandoffHello({ protocolVersion: 1, type: 'hello', hostPid, processStartedAt: 1, runtimes: running });
    assert.equal(fitted.compacted, true, '8 busy turns overflow one frame');
    assert.equal(fitted.fits, true);
    assert.equal(fitted.hello.runtimes[0].sessionId, 'big-0', 'compact snapshots keep identity and ownership');
    assert.equal('checkpoint' in fitted.hello.runtimes[0], false, 'compact snapshots drop the heavy detail');
    assert.equal(protocol.fitGatewayHandoffHello(fitted.hello, 300).fits, false, 'a set that cannot fit at all is reported, not truncated');
    const host = new GatewayHandoffHost({
      stateDir,
      hostPid,
      reason: 'big hello',
      socketPath: protocol.resolveGatewayHandoffSocketPath(stateDir, hostPid),
      listRunningRuntimes: () => running,
      onControl: () => ({ ok: true }),
      log: () => undefined,
    });
    await host.start();
    const synced: string[] = [];
    const detail = new Map<string, any>();
    const adoption = await adoptGatewayHandoffHosts({
      stateDir,
      adapter: {
        ...unusedAdapter(),
        syncHostRuntimes: (_pid: number, runtimes: any[]) => { synced.push(...runtimes.map((r) => r.id)); },
        upsertHostRuntime: (_pid: number, runtime: any) => { detail.set(runtime.id, runtime); },
      },
      isPidAlive: () => true,
      connectTimeoutMs: 3_000,
    });
    assert.equal(adoption.hosts.length, 1, 'a host carrying more than one frame of state can still be adopted');
    assert.equal(synced.length, 8, 'the compact hello carries the whole running set');
    await waitFor(() => detail.size === 8, 2_000, 'per-runtime detail follows the compact hello');
    assert.equal(detail.get('rt-big-3')?.checkpoint?.narrationTail?.length, 200_000);
    adoption.hosts[0].close();
    host.stop();
  }

  // ── A host that never says hello (2026-12-02 incident) ─────────────────────
  {
    const hostPid = 6363;
    const preHello = protocol.encodeGatewayHandoffFrame({
      protocolVersion: 1, type: 'runtime_upsert', eventType: 'checkpoint',
      runtime: { id: 'rt-pre-hello', kind: 'main_chat', label: 'x', startedAt: 1, status: 'running' },
    })!;
    const silent = await startSilentHost(stateDir, protocol, hostPid, preHello);
    const upserts: string[] = [];
    const adoption = await adoptGatewayHandoffHosts({
      stateDir,
      adapter: { ...unusedAdapter(), upsertHostRuntime: (_pid: number, runtime: any) => { upserts.push(runtime.id); } },
      isPidAlive: (pid: number) => pid === hostPid,
      connectTimeoutMs: 1_000,
    });
    assert.equal(adoption.hosts.length, 0);
    assert.ok(silent.accepted() >= 1, 'the host listener accepted the connection');
    assert.deepEqual(adoption.unreachableLive.map((m) => m.hostPid), [hostPid], 'a live host with no hello still owns its turns');
    assert.deepEqual(upserts, [], 'frames sent before the hello never become mirrors');
    assert.ok(protocol.readGatewayHandoffManifests(stateDir).some((m) => m.hostPid === hostPid), 'the live host keeps its manifest');
    await silent.close();
    protocol.removeGatewayHandoffManifest(stateDir, hostPid);

    // A live pid with no handoff listener (stale manifest, reused pid) owns nothing.
    const stalePid = 6868;
    protocol.writeGatewayHandoffManifest(stateDir, {
      version: 1, hostPid: stalePid, processStartedAt: 1, socketPath: protocol.resolveGatewayHandoffSocketPath(stateDir, stalePid), startedAt: Date.now(), reason: 'stale', runtimeIds: [],
    });
    const stale = await adoptGatewayHandoffHosts({ stateDir, adapter: unusedAdapter(), isPidAlive: (pid: number) => pid === stalePid, connectTimeoutMs: 600 });
    if (missingListenerMeansNotHosting()) {
      assert.deepEqual(stale.unreachableLive, [], 'Windows: no handoff pipe for the pid, so it is not hosting anything');
    } else {
      assert.deepEqual(stale.unreachableLive.map((m) => m.hostPid), [stalePid], 'POSIX: a live pid is held even when its socket file is gone');
    }
    protocol.removeGatewayHandoffManifest(stateDir, stalePid);

    // Frames from a superseded attempt never count, the hello included.
    const superseded = new GatewayHandoffClient({
      manifest: { version: 1, hostPid: 2, processStartedAt: 1, socketPath: 'unused', startedAt: 1, reason: 'x', runtimeIds: [] },
      adapter: unusedAdapter(),
    });
    (superseded as any).latestSocket = { id: 'newer' };
    (superseded as any).handleHostMessage({ protocolVersion: 1, type: 'hello', hostPid: 2, processStartedAt: 1, runtimes: [{ id: 'z', kind: 'x', label: 'x', startedAt: 1 }] }, { id: 'older' });
    assert.equal(superseded.currentState, 'connecting', 'an old socket\'s hello never replaces a newer running set');
    superseded.close();

    const closed = new GatewayHandoffClient({
      manifest: { version: 1, hostPid: 1, processStartedAt: 1, socketPath: 'unused', startedAt: 1, reason: 'x', runtimeIds: [] },
      adapter: unusedAdapter(),
    });
    closed.close();
    (closed as any).handleHostMessage({ protocolVersion: 1, type: 'hello', hostPid: 1, processStartedAt: 1, runtimes: [{ id: 'z', kind: 'x', label: 'x', startedAt: 1 }] }, null);
    assert.equal(closed.currentState, 'closed', 'a closed client never comes back to life');
  }

  // ── Bridge: a live host owns its turns on a cold boot; mirrors never outlive it ─
  {
    delete process.env.PROMETHEUS_HOT_RESTART;
    process.env.PROMETHEUS_GATEWAY_HANDOFF_CONNECT_TIMEOUT_MS = '1000';
    process.env.PROMETHEUS_GATEWAY_HANDOFF_RETRY_TIMEOUT_MS = '1000';
    process.env.PROMETHEUS_GATEWAY_HANDOFF_WATCH_MS = '600000';
    // Import the registry first: under tsx, importing the bridge first loads the
    // registry through require() and a later import() gets a second instance.
    const registry = await import('../live-runtime-registry');
    const runtimeRecovery = await import('../runtime-recovery');
    const restartQueue = await import('./gateway-restart-queue');
    const bridge = await import('./gateway-handoff-bridge');
    const alive = new Set<number>();
    bridge.setHandoffPidAliveCheckForTest((pid) => alive.has(pid));
    let recoveries = 0;
    const releasedIds: string[] = [];
    const releasedPids: number[] = [];
    const handlerCalls: Array<{ ids: string[]; pids: number[] }> = [];
    bridge.setHandoffRecoveryHandler((ids, pids) => {
      recoveries += 1;
      releasedIds.push(...(ids || []));
      releasedPids.push(...(pids || []));
      handlerCalls.push({ ids: ids || [], pids: pids || [] });
    });
    try {
      // A fresh (cold) process: the ledger says gateway 6464 runs a turn, 6464 is
      // alive, and its handshake never arrives.
      const oldPid = 6464;
      alive.add(oldPid);
      registry.upsertRemoteLiveRuntime(oldPid, { id: 'rt-carried', kind: 'main_chat', label: 'carried', startedAt: 1, status: 'running', sessionId: 'carried-session' });
      registry.dropRemoteLiveRuntimesForHost(oldPid);
      assert.equal(registry.getLiveRuntime('rt-carried'), null, 'only the ledger entry exists at boot');
      const silent = await startSilentHost(stateDir, protocol, oldPid);
      const boot = await bridge.adoptGatewayHandoffHostsAtBoot();
      assert.equal(boot.hosts, 0);
      assert.equal(boot.unadopted, 1, 'the silent live host is kept as the owner');
      const ledgerEntry = registry.listDurableRuntimes().find((r) => r.id === 'rt-carried');
      assert.ok(ledgerEntry);
      assert.equal(bridge.isRuntimeHostedByLiveHandoffHost(ledgerEntry), true, 'a cold boot does not re-run a live host\'s turn');
      assert.equal(registry.getLiveRuntime('rt-carried')?.remoteHostPid, oldPid, 'its turn shows as busy here meanwhile');
      assert.equal(recoveries, 0);
      assert.equal(runtimeRecovery.deferredMainChatRecoveryOwnedHere('rt-carried', bridge.isRuntimeHostedByLiveHandoffHost), false, 'the deferred boot drain never starts a held turn');
      // Control that cannot reach the owner is reported, not faked.
      const stop = registry.abortLiveRuntime('rt-carried', 'operator_abort');
      assert.equal(stop.ok, false, 'stopping a turn whose host is unreachable is reported as unavailable');
      assert.equal(registry.getLiveRuntime('rt-carried')?.abortRequestedAt, undefined, 'so its mirror keeps blocking a queued restart');
      assert.equal(registry.addPendingRuntimeSteer('rt-carried', { sessionId: 'carried-session', message: 'hurry' } as any).ok, false, 'a steer is not silently dropped');

      // A held host that never answers blocks a queued restart only for a
      // bounded window (a hung host's pipe can stay open forever on Windows).
      // Past it, its turn still stays owned there: holding beats re-running.
      const heldMirror = registry.getLiveRuntime('rt-carried') as any;
      assert.equal(restartQueue.activeRestartBlockers([heldMirror], () => true).length, 1, 'a freshly held host still blocks a queued restart');
      assert.equal(bridge.handoffHostStillBlocksRestart(oldPid), true);
      process.env.PROMETHEUS_GATEWAY_HANDOFF_UNANSWERED_BLOCK_MS = '60';
      await new Promise((resolve) => setTimeout(resolve, 120));
      assert.equal(bridge.handoffHostStillBlocksRestart(oldPid), false, 'a host silent past the window stops blocking');
      assert.equal(restartQueue.activeRestartBlockers([heldMirror], () => true).length, 0, 'so its mirror no longer holds the restart queue');
      assert.equal(restartQueue.activeRestartBlockers([{ ...heldMirror, remoteHostPid: undefined, pid: oldPid }], () => true).length, 1, 'local runtimes are unaffected by the window');
      assert.equal(bridge.isRuntimeHostedByLiveHandoffHost(ledgerEntry), true, 'its turn still stays owned by the live host (never re-run)');
      assert.equal(registry.getLiveRuntime('rt-carried')?.remoteHostPid, oldPid, 'and still shows as busy here');
      delete process.env.PROMETHEUS_GATEWAY_HANDOFF_UNANSWERED_BLOCK_MS;
      assert.equal(bridge.handoffHostStillBlocksRestart(oldPid), true, 'the window comes from config (default 20 min)');

      // The host exits without ever answering: its turn is recovered once.
      alive.delete(oldPid);
      await silent.close();
      const watch = await bridge.runGatewayHandoffHostWatch();
      assert.deepEqual(watch.recovered, [oldPid]);
      assert.equal(registry.getLiveRuntime('rt-carried'), null, 'the mirror is gone with its host');
      assert.equal(registry.listDurableRuntimes().find((r) => r.id === 'rt-carried')?.status, 'interrupted');
      await waitFor(() => recoveries === 1, 2_000, 'recovery runs once the host is gone');
      assert.deepEqual(releasedIds, ['rt-carried'], 'the late pass is scoped to what the host released');
      assert.deepEqual(releasedPids, [oldPid], 'background recovery is scoped to the released host');
      assert.equal(runtimeRecovery.deferredMainChatRecoveryOwnedHere('rt-carried', bridge.isRuntimeHostedByLiveHandoffHost), true, 'once released, it is recoverable here');
      assert.equal(protocol.readGatewayHandoffManifests(stateDir).some((m) => m.hostPid === oldPid), false, 'its manifest is cleared');
      assert.deepEqual((await bridge.runGatewayHandoffHostWatch()).recovered, [], 'nothing is recovered twice');

      // A mirror whose host process is gone never outlives it.
      registry.upsertRemoteLiveRuntime(6565, { id: 'rt-orphan-mirror', kind: 'main_chat', label: 'orphan', startedAt: 1, status: 'running', sessionId: 'orphan-session' });
      assert.deepEqual((await bridge.runGatewayHandoffHostWatch()).recovered, [6565]);
      assert.equal(registry.getLiveRuntime('rt-orphan-mirror'), null);

      // A live pid whose handoff listener stays gone (reused pid, finished host)
      // is released, but only after two checks, and an unreadable manifest is
      // never the reason.
      const reusedPid = 6767;
      alive.add(reusedPid);
      registry.upsertRemoteLiveRuntime(reusedPid, { id: 'rt-reused-pid', kind: 'main_chat', label: 'reused', startedAt: 1, status: 'running', sessionId: 'reused-session' });
      assert.deepEqual((await bridge.runGatewayHandoffHostWatch()).recovered, [], 'one missing-listener check never releases a live pid');
      assert.equal(registry.getLiveRuntime('rt-reused-pid')?.remoteHostPid, reusedPid);
      const second = (await bridge.runGatewayHandoffHostWatch()).recovered;
      if (missingListenerMeansNotHosting()) {
        assert.deepEqual(second, [reusedPid], 'Windows: a second missing-pipe check releases it');
        assert.equal(registry.getLiveRuntime('rt-reused-pid'), null);
        alive.delete(reusedPid);
      } else {
        assert.deepEqual(second, [], 'POSIX: a live pid is held until it exits, socket file or not');
        assert.equal(registry.getLiveRuntime('rt-reused-pid')?.remoteHostPid, reusedPid);
        alive.delete(reusedPid);
        assert.deepEqual((await bridge.runGatewayHandoffHostWatch()).recovered, [reusedPid], 'POSIX: released once it exits');
      }

      // A held host with no running ledger rows still owns queued background
      // work: its death releases it, and the pass runs pid-scoped with no ids.
      const heldPid = 7171;
      alive.add(heldPid);
      const held = await startSilentHost(stateDir, protocol, heldPid);
      await bridge.adoptGatewayHandoffHostsAtBoot();
      await held.close();
      alive.delete(heldPid);
      assert.deepEqual((await bridge.runGatewayHandoffHostWatch()).recovered, [heldPid]);
      await waitFor(() => handlerCalls.some((call) => call.pids.includes(heldPid)), 2_000, 'a held host with no runtimes still runs its pid-scoped pass');
      const heldCalls = handlerCalls.filter((call) => call.pids.includes(heldPid));
      assert.equal(heldCalls.length, 1, 'the released host is recovered exactly once');
      assert.deepEqual(heldCalls[0].ids, [], 'no runtime ids were released');

      // A compact hello never erases the detail recovery needs.
      registry.upsertRemoteLiveRuntime(8181, {
        id: 'rt-detail', kind: 'main_chat', label: 'detail', startedAt: 1, status: 'running', sessionId: 'detail-session',
        recoveryData: { message: 'finish the deploy' }, checkpoint: { event: 'working', message: 'step 3' },
      });
      registry.syncRemoteLiveRuntimes(8181, [protocol.minimalGatewayHandoffRuntimeSnapshot({
        id: 'rt-detail', kind: 'main_chat', label: 'detail', startedAt: 1, status: 'running', sessionId: 'detail-session',
      } as any) as any]);
      assert.equal((registry.getLiveRuntime('rt-detail') as any)?.recoveryData?.message, 'finish the deploy', 'the mirror keeps its detail');
      const releasedDetail = registry.markRemoteHostRuntimesInterrupted(8181, 'test');
      assert.equal((releasedDetail.find((r) => r.id === 'rt-detail') as any)?.recoveryData?.message, 'finish the deploy', 'the interrupted record keeps the original request');
      assert.equal((releasedDetail.find((r) => r.id === 'rt-detail') as any)?.handoffCompact, undefined, 'the compact marker is never stored');

      // A live host that answers later is adopted on retry and mirrored normally.
      const latePid = 6666;
      alive.add(latePid);
      const controls: string[][] = [];
      const lateSilent = await startSilentHost(stateDir, protocol, latePid);
      assert.equal((await bridge.adoptGatewayHandoffHostsAtBoot()).unadopted, 1);
      await lateSilent.close();
      const host = new GatewayHandoffHost({
        stateDir,
        hostPid: latePid,
        reason: 'late answer',
        socketPath: protocol.resolveGatewayHandoffSocketPath(stateDir, latePid),
        listRunningRuntimes: () => [{ id: 'rt-late', kind: 'subagent', label: 'late', startedAt: 1, status: 'running' }],
        onControl: (op, args) => { controls.push([op, String(args.command)]); return { ok: true }; },
        log: () => undefined,
      });
      await host.start();
      const goals: string[][] = [];
      const retry = await bridge.runGatewayHandoffHostWatch();
      assert.deepEqual(retry.adopted, [latePid]);
      assert.equal(registry.getLiveRuntime('rt-late')?.remoteHostPid, latePid);
      assert.equal(bridge.isRuntimeHostedByLiveHandoffHost(registry.getLiveRuntime('rt-late')), true);
      // A Goal the host hands on waits until startup recovery is over, then goes on here at once.
      host.broadcast({ type: 'main_chat_goal_updated', event: 'turn_started', sessionId: 'goal-early' });
      host.broadcast({ type: 'main_chat_goal_updated', event: 'handed_over', sessionId: 'goal-early' });
      await new Promise((resolve) => setTimeout(resolve, 200));
      bridge.setGoalHandoverHandler((ids) => goals.push(ids));
      assert.deepEqual(goals, [['goal-early']]);
      host.broadcast({ type: 'main_chat_goal_updated', event: 'handed_over', sessionId: 'goal-later' });
      await waitFor(() => goals.length === 2, 1_000, 'a later handover goes on at once');
      // A Goal command goes to the gateway that runs the chat's turn, and only then.
      assert.equal(await registry.confirmRemoteChatControl('goal-running', 'goal_command', { command: '/goal pause' }), null);
      const goalRuntime = { id: 'rt-goal', kind: 'main_chat_goal', label: 'goal', startedAt: 1, status: 'running', sessionId: 'goal-running' };
      host.upsertRuntime(goalRuntime, 'registered');
      await waitFor(() => !!registry.getLiveRuntime('rt-goal'), 1_000, 'the Goal turn is mirrored');
      assert.equal((await registry.confirmRemoteChatControl('goal-running', 'goal_command', { command: '/goal pause' }))?.ok, true);
      assert.deepEqual(controls, [['goal_command', '/goal pause']]);
      // A turn a watchdog cut short right before the handover is not recovered on top of the Goal that goes on.
      const passes = recoveries;
      host.upsertRuntime({ ...goalRuntime, id: 'rt-cut', sessionId: 'goal-cut', status: 'interrupted', pid: latePid }, 'interrupted');
      host.broadcast({ type: 'main_chat_goal_updated', event: 'handed_over', sessionId: 'goal-cut', fromPid: latePid });
      await waitFor(() => goals.length === 3, 1_000, 'the cut Goal goes on');
      await waitFor(() => recoveries > passes, 1_000, 'the pass still runs for the host');
      assert.equal(releasedIds.includes('rt-cut'), false);
      assert.ok(registry.listDurableRuntimes().find((r) => r.id === 'rt-cut')?.recoveryData?.recoveredAt);
      await host.complete([]);
      await waitFor(() => registry.getLiveRuntime('rt-late') === null, 3_000, 'a drained host\'s mirrors are dropped');
      // Its message could have been lost: a Goal seen there is looked at once more when the host is gone.
      await waitFor(() => goals.length === 4, 3_000, 'the Goals of a host that ended are checked');
      assert.deepEqual(goals[3].sort(), ['goal-cut', 'goal-running']);

      alive.delete(latePid);
      // A host that never answered: its Goals come from the ledger, and go on after it died.
      const mutePid = 6868;
      alive.add(mutePid);
      registry.upsertRemoteLiveRuntime(mutePid, { ...goalRuntime, id: 'rt-mute', sessionId: 'goal-mute' });
      registry.dropRemoteLiveRuntimesForHost(mutePid);
      const mute = await startSilentHost(stateDir, protocol, mutePid);
      await bridge.adoptGatewayHandoffHostsAtBoot();
      await mute.close();
      alive.delete(mutePid);
      await bridge.runGatewayHandoffHostWatch();
      await waitFor(() => goals.length === 5, 3_000, 'the Goal of a host known from the ledger is checked');
      assert.deepEqual(goals[4], ['goal-mute']);
      bridge.setGoalHandoverHandler(null);

      // Retiring upstream hosts (this gateway starts handing off) cancels a
      // watch attempt that is still connecting: it never adopts afterwards.
      const cancelPid = 6969;
      alive.add(cancelPid);
      const cancelHost = new GatewayHandoffHost({
        stateDir,
        hostPid: cancelPid,
        reason: 'cancel',
        socketPath: protocol.resolveGatewayHandoffSocketPath(stateDir, cancelPid),
        listRunningRuntimes: () => [{ id: 'rt-cancel', kind: 'subagent', label: 'cancel', startedAt: 1, status: 'running' }],
        onControl: () => ({ ok: true }),
        log: () => undefined,
      });
      await cancelHost.start();
      registry.upsertRemoteLiveRuntime(cancelPid, { id: 'rt-cancel', kind: 'subagent', label: 'cancel', startedAt: 1, status: 'running' });
      const pendingWatch = bridge.runGatewayHandoffHostWatch();
      bridge.closeAdoptedHandoffHosts();
      const cancelled = await pendingWatch;
      assert.deepEqual(cancelled.adopted, [], 'an attempt in flight when hosts are retired never adopts');
      assert.deepEqual(bridge.listAdoptedHandoffHosts(), []);
      cancelHost.stop();
      alive.delete(cancelPid);
      registry.dropRemoteLiveRuntimesForHost(cancelPid);
    } finally {
      bridge.closeAdoptedHandoffHosts();
      bridge.setHandoffPidAliveCheckForTest(null);
      bridge.setHandoffRecoveryHandler(null);
    }
  }

  // ── Registry: remote mirrors, forwarding, sink freeze ──────────────────────
  {
    const registry = await import('../live-runtime-registry');
    const hostPid = 7777;
    const forwarded: Array<{ hostPid: number; op: string; args: any }> = [];
    registry.setRemoteRuntimeControlForwarder(async (pid, op, args) => {
      forwarded.push({ hostPid: pid, op, args });
      return { ok: true };
    });
    const local = registry.registerLiveRuntime({ kind: 'main_chat', label: 'local', sessionId: 'local-session', abortSignal: { aborted: false } });
    const sync = registry.syncRemoteLiveRuntimes(hostPid, [
      { id: 'remote-1', kind: 'background_task', label: 'remote task', startedAt: 10, status: 'running', taskId: 'task-remote', sessionId: 'task_task-remote', abortable: true },
      { id: local, kind: 'main_chat', label: 'shadow attempt', startedAt: 11, status: 'running' },
    ]);
    assert.deepEqual(sync.mirrored, ['remote-1'], 'only genuine remote runtimes are mirrored');
    const mirror = registry.getLiveRuntime('remote-1');
    assert.equal(mirror?.remoteHostPid, hostPid);
    assert.equal(mirror?.pid, hostPid);
    assert.equal(registry.getLiveRuntime(local)?.remoteHostPid, undefined, 'a local runtime is never shadowed by a mirror');
    assert.equal(registry.countLocalRunningRuntimes(), 1);
    assert.equal(registry.findRemoteLiveRuntimeForTask('task-remote')?.id, 'remote-1');

    const abort = registry.abortLiveRuntime('remote-1', 'operator_abort', { source: 'test' });
    assert.equal(abort.ok, true);
    await waitFor(() => forwarded.some((f) => f.op === 'runtime_abort' && f.hostPid === hostPid), 1_000, 'abort forwarded to host');
    const steer = registry.addPendingRuntimeSteer('remote-1', { sessionId: 'task_task-remote', message: 'hurry' });
    assert.equal(steer.ok, true);
    await waitFor(() => forwarded.some((f) => f.op === 'runtime_steer'), 1_000, 'steer forwarded to host');
    assert.equal(registry.interruptLiveRuntimeForRecovery('remote-1').ok, false, 'remote mirrors cannot be interrupted locally');
    registry.finishLiveRuntime('remote-1');
    assert.ok(registry.getLiveRuntime('remote-1'), 'finishLiveRuntime ignores mirrors');

    // A restart of the replacement must not interrupt mirrors.
    const interrupted = registry.markActiveRuntimesInterrupted('gateway_shutdown');
    assert.ok(interrupted.every((r) => r.id !== 'remote-1'), 'mirrors are not interrupted by the replacement');
    await registry.flushLiveRuntimePersistence();
    const ledgerPath = path.join(stateDir, 'runtimes', 'active-runtimes.json');
    let ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf-8'));
    assert.equal(ledger.runtimes['remote-1']?.pid, hostPid, 'mirror persisted under the host pid');

    registry.removeRemoteLiveRuntime(hostPid, 'remote-1', 'completed');
    await registry.flushLiveRuntimePersistence();
    ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf-8'));
    assert.equal(ledger.runtimes['remote-1'], undefined, 'finished mirror removed from ledger');

    // Host lost: running ledger entries become interrupted for crash recovery.
    registry.upsertRemoteLiveRuntime(hostPid, { id: 'remote-2', kind: 'subagent', label: 'r2', startedAt: 1, status: 'running' });
    const lostRuntimes = registry.markRemoteHostRuntimesInterrupted(hostPid, 'handoff_host_lost:test');
    assert.equal(lostRuntimes.length, 1);
    assert.equal(registry.getLiveRuntime('remote-2'), null);
    await registry.flushLiveRuntimePersistence();
    ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf-8'));
    assert.equal(ledger.runtimes['remote-2']?.status, 'interrupted');
    assert.ok(ledger.runtimes['remote-2']?.recoveryData?.restartEpoch > 0);

    // Persistence sink: the draining side stops writing the ledger file.
    const sinkEvents: string[] = [];
    registry.setLiveRuntimePersistenceSink({
      upsert: (runtime, eventType) => sinkEvents.push(`upsert:${runtime.id}:${eventType}`),
      delete: (id, eventType) => sinkEvents.push(`delete:${id}:${eventType}`),
    });
    const before = fs.statSync(ledgerPath).mtimeMs;
    const drained = registry.registerLiveRuntime({ kind: 'subagent', label: 'draining', abortSignal: { aborted: false } });
    registry.updateLiveRuntimeCheckpoint(drained, { event: 'working' });
    registry.finishLiveRuntime(drained);
    await registry.flushLiveRuntimePersistence();
    await new Promise<void>((resolve) => setTimeout(resolve, 300));
    assert.ok(sinkEvents.includes(`upsert:${drained}:registered`), 'registrations go to the sink');
    assert.ok(sinkEvents.includes(`delete:${drained}:completed`), 'completions go to the sink');
    assert.equal(fs.statSync(ledgerPath).mtimeMs, before, 'ledger file untouched while the sink is installed');
    assert.equal(registry.areLedgerWritesFrozen(), true);
    registry.setRemoteRuntimeControlForwarder(null);
  }

  // ── Lifecycle plan / initiating-runtime rules ──────────────────────────────
  {
    const lifecycle = await import('../lifecycle');
    const base = { reason: 'manual' as const, timestamp: Date.now() };
    // This process may itself run under the desktop app (its env carries the
    // app's stamp); the plan checks below need a run with no desktop app.
    const savedElectronEnv = { pid: process.env.PROMETHEUS_ELECTRON_PID, at: process.env.PROMETHEUS_ELECTRON_STARTED_AT };
    delete process.env.PROMETHEUS_ELECTRON_PID;
    delete process.env.PROMETHEUS_ELECTRON_STARTED_AT;
    const rt = (extra: Record<string, unknown>) => ({ id: 'r', kind: 'main_chat', label: 'x', startedAt: 1, abortable: true, status: 'running', ...extra }) as any;
    assert.equal(lifecycle.isRestartInitiatingRuntime(rt({ checkpoint: { toolName: 'gateway_restart' } }), base), true, 'the turn inside gateway_restart is the initiator');
    assert.equal(lifecycle.isRestartInitiatingRuntime(rt({ checkpoint: { toolName: 'prom_apply_dev_changes' } }), base), true);
    assert.equal(lifecycle.isRestartInitiatingRuntime(rt({ taskId: 't1' }), { ...base, taskId: 't1' }), true, 'the restart-owning task is the initiator');
    assert.equal(lifecycle.isRestartInitiatingRuntime(rt({ sessionId: 'dev' }), { ...base, devApplyBatch: { id: 'b', memberIds: [], memberSessionIds: ['dev'], files: [], members: [] } }), true);
    assert.equal(lifecycle.isRestartInitiatingRuntime(rt({ sessionId: 'default', checkpoint: { toolName: 'browser_click' } }), { ...base, previousSessionId: 'default' }), false, 'previousSessionId is a hint, not ownership');
    const queueFired = { ...base, queuedRestart: { id: 'q', requestedAt: 1, requesters: [], firedByQueue: true } };
    assert.equal(lifecycle.isRestartInitiatingRuntime(rt({ checkpoint: { toolName: 'gateway_restart' } }), queueFired), false, 'a turn that only queued or checked a restart keeps running when the queue fires it');
    const plan = lifecycle.planGatewayHandoff({ ...base, handoffPolicy: 'never' });
    assert.equal(plan.eligible, false);
    assert.equal(plan.reason, 'policy_never');
    assert.equal(lifecycle.planGatewayHandoff({ ...base, electronManaged: true }).reason, 'electron_without_ipc', 'an Electron main without the IPC channel keeps the code-42 restart');
    assert.equal(lifecycle.planGatewayHandoff({ ...base, restartScope: 'supervisor' }).reason, 'supervisor_replacement');
    assert.equal(lifecycle.planGatewayHandoff({ ...base, restartLauncher: 'external_supervisor' }).reason, 'supervisor_without_ipc', 'no IPC channel means no handoff under a supervisor');
    // Queued app relaunch: still pending only while the running app predates the request.
    const electronEnv = { PROMETHEUS_ELECTRON_PID: '4242', PROMETHEUS_ELECTRON_STARTED_AT: '1000' } as NodeJS.ProcessEnv;
    // Checkout fixtures: electron/ code older than the app (stamped 1000 ms), and newer.
    const electronFixture = (mtimeSec: number) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-electron-'));
      fs.mkdirSync(path.join(root, 'electron', 'node_modules'), { recursive: true });
      const touch = (rel: string, sec: number) => { const f = path.join(root, 'electron', rel); fs.writeFileSync(f, ''); fs.utimesSync(f, sec, sec); };
      touch('preload.js', mtimeSec);
      touch('update-channel.test.js', 50); // tests and node_modules never count
      touch(path.join('node_modules', 'dep.js'), 50);
      return root;
    };
    const oldCode = electronFixture(0.5), newCode = electronFixture(10);
    assert.equal(lifecycle.electronCodeChangedSinceAppStart(electronEnv, oldCode), false, 'electron/ unchanged since the app started');
    assert.equal(lifecycle.electronCodeChangedSinceAppStart(electronEnv, newCode), true, 'any electron/ file, not just main.js');
    assert.equal(lifecycle.electronCodeChangedSinceAppStart({} as NodeJS.ProcessEnv, newCode), false, 'no desktop app: nothing to relaunch');
    const relaunchReq = { createdAt: 5000, ctx: { affectedFiles: ['electron/main.js', 'src/gateway/core/app.ts'] } };
    assert.equal(lifecycle.restartNeedsAppRelaunch(relaunchReq.ctx), true);
    assert.equal(lifecycle.restartNeedsAppRelaunch({ restartScope: 'supervisor' }), true);
    assert.equal(lifecycle.restartNeedsAppRelaunch({ affectedFiles: ['src/gateway/core/app.ts'] }), false);
    assert.equal(lifecycle.electronAppStartedAtMs(electronEnv), 1000, 'Electron stamp wins over a pid lookup');
    assert.equal(lifecycle.queuedAppRelaunchStillPending(relaunchReq, electronEnv, oldCode), true, 'app started before the request: relaunch never happened');
    assert.equal(lifecycle.queuedAppRelaunchStillPending({ ...relaunchReq, createdAt: 500 }, electronEnv, oldCode), false, 'app relaunched after the request');
    assert.equal(lifecycle.queuedAppRelaunchStillPending({ createdAt: 5000, ctx: { restartScope: 'supervisor' } }, electronEnv, oldCode), true);
    assert.equal(lifecycle.queuedAppRelaunchStillPending({ createdAt: 5000, ctx: { affectedFiles: ['src/x.ts'] } }, electronEnv, oldCode), false, 'gateway-only restart is covered by any restart');
    assert.equal(lifecycle.queuedAppRelaunchStillPending({ createdAt: 5000, ctx: { affectedFiles: ['src/x.ts'] } }, electronEnv, newCode), true, 'a pull/deploy restart that named no electron/ files still relaunches when electron/ changed');
    assert.equal(lifecycle.queuedAppRelaunchStillPending({ createdAt: 5000, ctx: {} }, electronEnv, newCode), true, 'a restart with no file list at all, too');
    assert.equal(lifecycle.queuedAppRelaunchStillPending(relaunchReq, {} as NodeJS.ProcessEnv, newCode), false, 'no desktop app: nothing to relaunch');
    // A warm handoff keeps the old Electron main, so changed electron/ code on
    // disk refuses it even when the request lists no electron/ files. This
    // checkout's electron/ files are far newer than an app stamped at 1000 ms.
    process.env.PROMETHEUS_ELECTRON_PID = '4242';
    process.env.PROMETHEUS_ELECTRON_STARTED_AT = '1000';
    assert.equal(lifecycle.planGatewayHandoff({ ...base, electronManaged: true, restartLauncher: 'electron', affectedFiles: ['src/x.ts'] }).reason, 'electron_main_changed');
    assert.notEqual(lifecycle.planGatewayHandoff({ ...base, restartLauncher: 'external_supervisor' }).reason, 'electron_main_changed', 'no desktop app launcher: not an Electron concern');
    assert.equal(lifecycle.planGatewayHandoff({ ...base, reason: 'repair', electronManaged: true, restartLauncher: 'electron' }).reason, 'electron_without_ipc', 'a stall/memory recovery keeps its warm handoff');
    delete process.env.PROMETHEUS_ELECTRON_PID;
    delete process.env.PROMETHEUS_ELECTRON_STARTED_AT;
    // With a launcher IPC channel present, both Electron and the supervisor
    // hand off; a live non-initiating runtime is what makes it eligible.
    const originalSend = (process as any).send;
    const originalConnected = (process as any).connected;
    (process as any).send = () => true;
    try { Object.defineProperty(process, 'connected', { value: true, configurable: true, writable: true }); } catch {}
    try {
      const registry = await import('../live-runtime-registry');
      const carried = registry.registerLiveRuntime({ kind: 'background_task', label: 'carried', abortSignal: { aborted: false } });
      const electronPlan = lifecycle.planGatewayHandoff({ ...base, electronManaged: true, restartLauncher: 'electron' });
      assert.equal(electronPlan.eligible, true, `electron plan: ${electronPlan.reason}`);
      assert.equal(electronPlan.launcher, 'electron_ipc');
      assert.ok(electronPlan.carried.some((r) => r.id === carried));
      const supervisorPlan = lifecycle.planGatewayHandoff({ ...base, restartLauncher: 'external_supervisor' });
      assert.equal(supervisorPlan.launcher, 'supervisor_ipc');
      const savedLauncher = { electron: process.env.PROMETHEUS_ELECTRON_MANAGED, supervised: process.env.PROMETHEUS_SUPERVISED_GATEWAY_CHILD };
      delete process.env.PROMETHEUS_ELECTRON_MANAGED;
      process.env.PROMETHEUS_SUPERVISED_GATEWAY_CHILD = '1';
      assert.equal(lifecycle.restartKeepsRunningTurns(queueFired), true, 'the running turn is carried');
      assert.equal(lifecycle.restartKeepsRunningTurns({ ...queueFired, restartScope: 'supervisor' }), false, 'a supervisor replacement would interrupt it');
      assert.equal(lifecycle.restartKeepsRunningTurns({ ...queueFired, handoffPolicy: 'never' }), false);
      (process as any).send = undefined;
      assert.equal(lifecycle.restartKeepsRunningTurns(queueFired), false, 'no launcher channel, no handoff');
      (process as any).send = () => true;
      registry.finishLiveRuntime(carried);
      assert.equal(lifecycle.planGatewayHandoff({ ...base, restartLauncher: 'external_supervisor' }).reason, 'no_runtimes_to_carry');
      assert.equal(lifecycle.restartKeepsRunningTurns(queueFired), true, 'only turns of a previous gateway are left; they keep running there');
      if (savedLauncher.electron !== undefined) process.env.PROMETHEUS_ELECTRON_MANAGED = savedLauncher.electron;
      if (savedLauncher.supervised === undefined) delete process.env.PROMETHEUS_SUPERVISED_GATEWAY_CHILD;
      else process.env.PROMETHEUS_SUPERVISED_GATEWAY_CHILD = savedLauncher.supervised;

      // A draining host's queue request is queued here, not run at once.
      const queue = await import('./gateway-restart-queue');
      const queueDir = fs.mkdtempSync(path.join(root, 'queue-'));
      queue.setGatewayRestartQueueStateDir(() => queueDir);
      const replies: any[] = [];
      (process as any).send = (message: unknown) => { replies.push(message); return true; };
      const requester = { sessionId: 'chat_draining', reason: 'deploy', continuation: 'verify', requestedAt: 1 };
      (process as any).emit('message', {
        type: 'gateway_handoff_restart_request', id: 'relay-1', forwarded: true,
        context: { ...base, forwardedFromHandoff: true, queueRequester: requester },
      });
      const relayed = queue.readPendingGatewayRestart();
      assert.deepEqual(relayed?.requesters, [requester]);
      assert.equal(relayed?.ctx.forwardedFromHandoff, undefined);
      assert.equal(relayed?.ctx.queueRequester, undefined);
      assert.deepEqual(replies.map((reply) => [reply.id, reply.accepted]), [['relay-1', true]]);
      queue.clearPendingGatewayRestart();
    } finally {
      (process as any).send = originalSend;
      try { Object.defineProperty(process, 'connected', { value: originalConnected, configurable: true, writable: true }); } catch {}
      if (savedElectronEnv.pid !== undefined) process.env.PROMETHEUS_ELECTRON_PID = savedElectronEnv.pid;
      if (savedElectronEnv.at !== undefined) process.env.PROMETHEUS_ELECTRON_STARTED_AT = savedElectronEnv.at;
    }
  }

  // ── Two restarts in a row: the gateway in the middle passes a waiting Goal on and never resumes it itself ─
  {
    const bridge = await import('./gateway-handoff-bridge');
    const firstPid = 7373;
    bridge.setHandoffPidAliveCheckForTest((pid) => pid === firstPid);
    const first = new GatewayHandoffHost({
      stateDir, hostPid: firstPid, reason: 'first', socketPath: protocol.resolveGatewayHandoffSocketPath(stateDir, firstPid),
      listRunningRuntimes: () => [], onControl: () => ({ ok: true }), log: () => undefined,
    });
    await first.start();
    await bridge.adoptGatewayHandoffHostsAtBoot();
    first.broadcast({ type: 'main_chat_goal_updated', event: 'handed_over', sessionId: 'goal-chain', fromPid: firstPid });
    await new Promise((resolve) => setTimeout(resolve, 200));
    const middle = await bridge.beginGatewayHandoffHost({ reason: 'second' });
    const passedOn: string[] = [];
    const next = new GatewayHandoffClient({
      manifest: { version: 1, hostPid: process.pid, processStartedAt: 1, socketPath: middle.socketPath, startedAt: 1, reason: 'x', runtimeIds: [] },
      adapter: { ...unusedAdapter(), syncHostRuntimes: () => undefined, broadcast: (data: any) => { if (data.event === 'handed_over') passedOn.push(data.sessionId); } },
    });
    assert.ok(await next.connect());
    await waitFor(() => passedOn.length > 0, 2_000, 'the next gateway hears about the Goal');
    assert.deepEqual(passedOn, ['goal-chain']);
    const here: string[][] = [];
    bridge.setGoalHandoverHandler((ids) => here.push(ids));
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    assert.deepEqual(here, [], 'startup that ends late in the middle one does not resume it too');
    next.close();
    middle.stop();
    first.stop();
    bridge.setGoalHandoverHandler(null);
    bridge.setHandoffPidAliveCheckForTest(null);
  }

  finished = true;
  console.log('gateway handoff regression: ok');
  try { await (await import('../gateway-progress-lease')).flushRuntimeProgressLease(); } catch {}
  fs.rmSync(root, { recursive: true, force: true });
}

function unusedAdapter() {
  return {
    syncHostRuntimes: () => { throw new Error('unexpected sync'); },
    upsertHostRuntime: () => undefined,
    deleteHostRuntime: () => undefined,
    broadcast: () => undefined,
    sessionFlushed: () => undefined,
    hostDrained: () => undefined,
    hostLost: () => undefined,
    log: () => undefined,
  };
}

/** A host listener that accepts connections but never sends its hello (the 2026-12-02 failure mode). */
async function startSilentHost(
  stateDir: string,
  protocol: typeof import('./gateway-handoff-protocol'),
  hostPid: number,
  preHelloFrame?: string,
): Promise<{ accepted: () => number; close: () => Promise<void> }> {
  const socketPath = protocol.resolveGatewayHandoffSocketPath(stateDir, hostPid);
  const sockets = new Set<net.Socket>();
  let acceptedCount = 0;
  const server = net.createServer((socket) => {
    acceptedCount += 1;
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => sockets.delete(socket));
    if (preHelloFrame) socket.write(preHelloFrame);
  });
  if (process.platform !== 'win32') {
    try { fs.rmSync(socketPath, { force: true }); } catch {}
  }
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => resolve());
  });
  protocol.writeGatewayHandoffManifest(stateDir, {
    version: 1, hostPid, processStartedAt: 1, socketPath, startedAt: Date.now(), reason: 'silent host', runtimeIds: [],
  });
  return {
    accepted: () => acceptedCount,
    close: () => new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}

async function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(predicate(), `timed out waiting for: ${label}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
