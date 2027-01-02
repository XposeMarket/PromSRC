import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Isolated data dir: never touch the real timers.json or chat sessions.
delete process.env.PROMETHEUS_RUNTIME_DIR;
delete process.env.PROMETHEUS_STORAGE_LAYOUT;
delete process.env.PROMETHEUS_APP_DATA_DIR;
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-timer-steer-'));
process.env.PROMETHEUS_DATA_DIR = tempRoot;
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(tempRoot, 'workspace');
fs.mkdirSync(process.env.PROMETHEUS_WORKSPACE_DIR, { recursive: true });

async function waitFor(test: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!test()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function main(): Promise<void> {
  // require(): tsx import() would give the runner and this file separate registry instances.
  const store = {
    ...require('./timer-store') as typeof import('./timer-store'),
    ...require('./timer-create') as typeof import('./timer-create'),
  };
  const { MainChatTimerRunner } = require('./timer-runner') as typeof import('./timer-runner');
  const registry = require('../live-runtime-registry') as typeof import('../live-runtime-registry');
  const { buildChatSteerContextBlock } = await import('../routes/chat/voice/narrator');

  const past = () => new Date(Date.now() - 1000);
  const statusOf = (id: string) => store.listMainChatTimers({ includeDone: true }).find((t) => t.id === id)?.status;

  // A remote job can finish before the launching chat has returned its final reply.
  {
    let busy = true;
    const turns: string[] = [];
    const steers: string[] = [];
    const runner = new MainChatTimerRunner({
      hasSteerableTurn: () => busy,
      steerActiveTurn: request => { steers.push(request.sessionId); return { ok: true, eventId: 'early', runtimeId: 'launch' }; },
      runInteractiveTurn: async (_, sessionId) => { turns.push(sessionId); return { type: 'final', text: 'checked' }; },
    });
    const remote = (id: string) => store.createMainChatTimer({
      sessionId: 'chat_remote', instruction: 'Read the remote result', dueAt: past(),
      origin: { processRunId: `remote:${id}`, processExited: true },
    });
    const wake = remote('11111111-1111-4111-8111-111111111111');
    const read = remote('22222222-2222-4222-8222-222222222222');
    await runner.tick();
    assert.deepEqual(steers, [], 'remote completion must not be consumed by the launching turn');
    assert.deepEqual(turns, []);
    store.updateMainChatTimer(read.id, { status: 'cancelled' }, { onlyIfWaiting: true });
    busy = false;
    await runner.tick();
    await waitFor(() => statusOf(wake.id) === 'completed', 'dedicated remote wake');
    await runner.tick();
    assert.deepEqual(turns, ['chat_remote']);
    assert.equal(statusOf(read.id), 'cancelled');
    runner.dispose();
  }

  type Harness = {
    runner: InstanceType<typeof MainChatTimerRunner>;
    turns: string[];
    steers: any[];
    reminders: Array<{ sessionId: string; message: any }>;
    pushes: string[];
    events: any[];
    consume: (ids: string[]) => void;
    runtimeActive: { value: boolean };
  };

  function harness(opts: { steerable?: boolean; steerOk?: boolean } = {}): Harness {
    const h: any = { turns: [], steers: [], reminders: [], pushes: [], events: [], runtimeActive: { value: true } };
    let listener: ((ids: string[]) => void) | null = null;
    let steerCount = 0;
    h.runner = new MainChatTimerRunner({
      runInteractiveTurn: async (message: string) => { h.turns.push(message); return { type: 'final', text: 'did it' }; },
      hasSteerableTurn: () => opts.steerable === true,
      steerActiveTurn: (request) => {
        h.steers.push(request);
        steerCount += 1;
        return opts.steerOk === false
          ? { ok: false, error: 'No active steerable chat turn for this session.' }
          : { ok: true, eventId: `ev_${steerCount}`, runtimeId: 'rt_1' };
      },
      isRuntimeActive: () => h.runtimeActive.value,
      onSteersDelivered: (fn) => { listener = fn; return () => { listener = null; }; },
      postReminder: (sessionId, message) => { h.reminders.push({ sessionId, message }); },
      pushReminder: (_timer, text) => { h.pushes.push(text); },
      broadcast: (payload) => { h.events.push(payload); },
    });
    h.runner.subscribeSteerReads();
    h.consume = (ids: string[]) => listener?.(ids);
    return h as Harness;
  }

  // A busy chat must not block another chat, even behind an unread steer for the busy chat.
  for (const fallback of [false, true]) {
    const starts: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let steering = fallback;
    let event = 0;
    const runner = new MainChatTimerRunner({
      hasSteerableTurn: () => steering,
      steerActiveTurn: () => ({ ok: true, eventId: `wake_${++event}`, runtimeId: 'old' }),
      isRuntimeActive: () => steering,
      runInteractiveTurn: async (_, sessionId) => {
        starts.push(sessionId);
        if (starts.length === 1) {
          await held;
          throw new Error('interrupted wake');
        }
        return { type: 'final', text: 'done' };
      },
      broadcast: () => {},
    });
    const due = Date.now() - 5000;
    const [first, second, other] = ['wake_a', 'wake_a', 'wake_b'].map((sessionId, i) =>
      store.createMainChatTimer({ sessionId, dueAt: new Date(due + i), instruction: `Check ${i}`, origin: { processRunId: `run_${fallback}_${i}`, processExited: true } }));
    if (fallback) {
      await runner.tick();
      assert.equal(runner.listSteeredTimerIds().length, 3);
      steering = false;
    }
    await runner.tick();
    assert.deepEqual(starts, ['wake_a', 'wake_b']);
    await waitFor(() => statusOf(other.id) === 'completed', 'independent wake');
    await runner.tick();
    assert.deepEqual(starts, ['wake_a', 'wake_b'], 'finishing B cannot unlock A');
    release();
    await waitFor(() => statusOf(first.id) === 'failed', 'interrupted wake');
    await runner.tick();
    await waitFor(() => statusOf(second.id) === 'completed', 'same-chat follow-up');
    assert.deepEqual(starts, ['wake_a', 'wake_b', 'wake_a']);
    runner.dispose();
  }

  // A queued restart resumes its own plan, never as a steer into unrelated work.
  {
    let busy = true;
    const flags: any[] = [];
    const runner = new MainChatTimerRunner({
      hasSteerableTurn: () => busy,
      steerActiveTurn: () => assert.fail('plan resume must not become a steer'),
      runInteractiveTurn: async (...args) => { flags.push(args[9]); return { type: 'final', text: 'checked' }; },
    });
    const timer = store.createMainChatTimer({ sessionId: 'chat_restart', instruction: 'Verify', dueAt: past(), origin: { restartQueueKey: 'queue:chat_restart:1', predecessorRuntimeId: 'prior' } });
    await runner.tick();
    assert.equal(flags.length, 0);
    busy = false;
    await runner.tick();
    await waitFor(() => statusOf(timer.id) === 'completed', 'plan resume');
    assert.deepEqual(flags, [{ syntheticTimer: true, predecessorRuntimeId: 'prior' }]);
    const plain = store.createMainChatTimer({ sessionId: 'chat_restart', instruction: 'Verify', dueAt: past(), origin: { predecessorRuntimeId: 'untrusted' } });
    await runner.tick();
    await waitFor(() => statusOf(plain.id) === 'completed', 'ordinary timer');
    assert.deepEqual(flags[1], { syntheticTimer: true });
    runner.dispose();
  }

  // 1. Mode parsing and storage stay inside the existing `delivery` record.
  assert.equal(store.parseMainChatTimerModeArg(undefined), undefined);
  assert.equal(store.parseMainChatTimerModeArg('notify'), 'notify');
  assert.equal(store.parseMainChatTimerModeArg('Reminder'), 'notify');
  assert.equal(store.parseMainChatTimerModeArg('run'), 'run');
  assert.equal(store.parseMainChatTimerModeArg('bogus'), null);
  assert.deepEqual(store.withMainChatTimerMode({ telegram: true }, 'notify'), { telegram: true, mode: 'notify' });
  assert.deepEqual(store.withMainChatTimerMode({ telegram: true, mode: 'notify' }, 'run'), { telegram: true });
  assert.equal(store.withMainChatTimerMode({ mode: 'notify' }, 'run'), undefined);
  assert.equal(store.getMainChatTimerMode({ delivery: undefined }), 'run');

  // A timer can change after the due scan (including while another chat is posting).
  for (const route of ['notify', 'steer', 'turn']) {
    const h = harness({ steerable: route === 'steer' });
    const original = store.createMainChatTimer({ sessionId: 'chat_race', instruction: 'old text', dueAt: past(),
      delivery: route === 'notify' ? { mode: 'notify' } : undefined });
    const stale = store.getDueMainChatTimers().find(t => t.id === original.id)!;
    const fire = async () => {
      const runner = h.runner as any;
      if (route === 'notify') await runner.fireReminder(stale);
      else if (route === 'steer') runner.trySteerIntoActiveTurn(stale);
      else await runner.fireTimer(stale);
    };
    store.updateMainChatTimer(original.id, { dueAt: new Date(Date.now() + 3600000).toISOString() });
    await fire();
    assert.equal(statusOf(original.id), 'pending');
    store.updateMainChatTimer(original.id, { dueAt: past().toISOString(), delivery: route === 'notify' ? undefined : { mode: 'notify' } });
    await fire();
    assert.equal(statusOf(original.id), 'pending');
    assert.equal(h.events.length, 0);
    store.updateMainChatTimer(original.id, { instruction: 'new text', delivery: original.delivery });
    await fire();
    assert.match(h.reminders[0]?.message.content ?? h.steers[0]?.message ?? h.turns[0], /new text/);
    assert.equal(store.updateMainChatTimer(original.id, { status: 'pending' }, { onlyIfEditable: true }), null);
    if (route === 'steer') h.consume(['ev_1']);
    assert.equal(statusOf(original.id), 'completed');
    h.runner.dispose();
  }
  const cancelled = store.createMainChatTimer({ sessionId: 'chat_cancelled', instruction: 'not again', dueAt: past() });
  store.cancelMainChatTimer(cancelled.id);
  assert.equal(store.updateMainChatTimer(cancelled.id, { status: 'pending' }, { onlyIfEditable: true }), null);


  // 2. notify: posts + pushes, never calls the model, even while a turn is running.
  {
    const h = harness({ steerable: true });
    const t = store.createMainChatTimer({ sessionId: 'chat_notify', instruction: 'Call mom', dueAt: past(), delivery: { mode: 'notify' } });
    await h.runner.tick();
    assert.equal(statusOf(t.id), 'completed');
    assert.equal(h.turns.length, 0, 'a reminder must not start a model turn');
    assert.equal(h.steers.length, 0, 'a reminder must not steer the running turn');
    assert.equal(h.reminders.length, 1);
    assert.equal(h.reminders[0].message.content, '⏰ Reminder: Call mom');
    assert.equal(h.reminders[0].message.messageId, `timer-reminder:${t.id}`);
    await waitFor(() => h.pushes.length === 1, 'reminder push');
    assert.ok(h.events.some((e) => e.type === 'timer_done' && e.delivery === 'notify' && e.timerId === t.id));
    h.runner.dispose();
  }

  // 3. run + turn running: steered, stays `running` until read, then completed. No second turn.
  {
    const h = harness({ steerable: true });
    const t = store.createMainChatTimer({ sessionId: 'chat_steer', label: 'Build check', instruction: 'Check the build', dueAt: past() });
    await h.runner.tick();
    assert.equal(h.steers.length, 1);
    assert.match(h.steers[0].message, /Check the build/);
    assert.equal(h.steers[0].displayMessage, '⏰ Timer: Build check');
    assert.equal(statusOf(t.id), 'running', 'queued is not delivered: stay running until the turn reads it');
    assert.deepEqual(h.runner.listSteeredTimerIds(), [t.id]);
    await h.runner.tick();
    assert.equal(h.steers.length, 1, 'a steered timer is not steered again');
    h.consume(['ev_1']);
    assert.equal(statusOf(t.id), 'completed');
    assert.equal(h.turns.length, 0, 'a steered timer must not also run its own turn');
    assert.ok(h.events.some((e) => e.type === 'timer_done' && e.delivery === 'live_steer'));
    h.runner.dispose();
  }

  // 4. Steered but the turn ended before reading it: falls back to its own turn.
  {
    const h = harness({ steerable: true });
    const t = store.createMainChatTimer({ sessionId: 'chat_unread', instruction: 'Ping me', dueAt: past() });
    await h.runner.tick();
    assert.equal(statusOf(t.id), 'running');
    h.runtimeActive.value = false;
    await h.runner.tick();
    await waitFor(() => statusOf(t.id) === 'completed', 'fallback turn to finish');
    assert.equal(h.turns.length, 1);
    assert.match(h.turns[0], /^\[Timer fired\]/);
    assert.ok(h.events.some((e) => e.type === 'timer_waiting' && e.reason === 'turn_ended_before_reading_timer'));
    h.runner.dispose();
  }

  // 5. Steer refused after the check (turn just ended): claim released, runs as its own turn.
  {
    const h = harness({ steerable: true, steerOk: false });
    const t = store.createMainChatTimer({ sessionId: 'chat_refused', instruction: 'Look again', dueAt: past() });
    await h.runner.tick();
    await waitFor(() => statusOf(t.id) === 'completed', 'separate turn after refused steer');
    assert.equal(h.steers.length, 1);
    assert.equal(h.turns.length, 1);
    h.runner.dispose();
  }

  // 6. No turn running: unchanged separate-turn behavior. Telegram timers never steer.
  {
    const idle = harness({ steerable: false });
    const t = store.createMainChatTimer({ sessionId: 'chat_idle', instruction: 'Summarize', dueAt: past() });
    await idle.runner.tick();
    await waitFor(() => statusOf(t.id) === 'completed', 'idle separate turn');
    assert.equal(idle.steers.length, 0);
    assert.equal(idle.turns.length, 1);
    idle.runner.dispose();

    const busy = harness({ steerable: true });
    const tg = store.createMainChatTimer({ sessionId: 'chat_tg', instruction: 'Report', dueAt: past(), delivery: { telegram: true } });
    await busy.runner.tick();
    await waitFor(() => statusOf(tg.id) === 'completed', 'telegram timer turn');
    assert.equal(busy.steers.length, 0, 'telegram delivery needs the timer\'s own reply text');
    assert.equal(busy.turns.length, 1);
    busy.runner.dispose();
  }

  // 7. Without a steer dependency every run timer keeps the separate-turn path.
  {
    const turns: string[] = [];
    const runner = new MainChatTimerRunner({
      runInteractiveTurn: async (message: string) => { turns.push(message); return { type: 'final', text: 'ok' }; },
      hasSteerableTurn: () => true,
      broadcast: () => {},
    });
    const t = store.createMainChatTimer({ sessionId: 'chat_nowire', instruction: 'Do it', dueAt: past() });
    await runner.tick();
    await waitFor(() => statusOf(t.id) === 'completed', 'unwired separate turn');
    assert.equal(turns.length, 1);
  }

  // 7b. Warm handoff: stop() halts scheduling but a draining gateway still
  //     records delivery of timers already folded into its running turn.
  {
    const h = harness({ steerable: true });
    const t = store.createMainChatTimer({ sessionId: 'chat_drain', instruction: 'Finish up', dueAt: past() });
    await h.runner.tick();
    assert.equal(statusOf(t.id), 'running');
    h.runner.stop();
    h.consume(['ev_1']);
    assert.equal(statusOf(t.id), 'completed', 'stop() must keep the delivery listener');
    h.runner.dispose();
  }

  // 7c. The chat's turn still runs on the previous gateway: the timer waits, then runs once.
  {
    const h = harness({ steerable: false });
    const t = store.createMainChatTimer({ sessionId: 'chat_carried', instruction: 'Verify the restart', dueAt: past() });
    assert.ok(registry.upsertRemoteLiveRuntime(4242, { id: 'rt_carried', kind: 'main_chat', label: 'Main chat', sessionId: 'chat_carried', startedAt: 1, status: 'running' }));
    await h.runner.tick();
    assert.equal(h.turns.length, 0, 'no second turn beside the carried one');
    registry.dropRemoteLiveRuntimesForHost(4242);
    await h.runner.tick();
    await waitFor(() => statusOf(t.id) === 'completed', 'follow-up after the carried turn');
    await h.runner.tick();
    assert.equal(h.turns.length, 1);
    h.runner.dispose();
  }

  // 8. Dequeuing is not delivery: observers hear only markRuntimeSteersDelivered.
  {
    const runtimeId = registry.registerLiveRuntime({ kind: 'main_chat', sessionId: 'chat_registry', label: 'test turn' } as any);
    const seen: string[] = [];
    const unsubscribe = registry.onRuntimeSteersDelivered((events) => { for (const e of events) seen.push(`${e.id}:${e.kind}`); });
    const queued = registry.addPendingRuntimeSteerForSession('chat_registry', { message: 'User asked earlier: x', source: 'timer', kind: 'timer_fired' });
    assert.ok(queued.ok && queued.event, 'steer queued on the running main-chat runtime');
    const consumed = registry.consumePendingRuntimeSteersForSession('chat_registry', 16);
    assert.equal(consumed.length, 1);
    assert.deepEqual(seen, [], 'taking a steer from the inbox must not count as delivery');
    registry.markRuntimeSteersDelivered(consumed);
    assert.deepEqual(seen, [`${queued.event!.id}:timer_fired`]);
    unsubscribe();
    registry.markRuntimeSteersDelivered(consumed);
    assert.equal(seen.length, 1);
    // The chat turn acknowledges only after a provider call returns, never on Stop.
    const handleChatSource = fs.readFileSync(path.join(process.cwd(), 'src/gateway/routes/chat/pipeline/handle-chat.ts'), 'utf8');
    assert.match(handleChatSource, /undeliveredChatSteers\.push\(\.\.\.steers\)/);
    assert.match(handleChatSource, /if \(!abortSignal\?\.aborted && undeliveredChatSteers\.length\) \{\s*markRuntimeSteersDelivered\(undeliveredChatSteers\.splice\(0\)\);/);
    assert.ok(
      handleChatSource.indexOf('if (!abortSignal?.aborted && undeliveredChatSteers.length)') > handleChatSource.indexOf('const result = await generationPromise;'),
      'delivery is acknowledged after the provider call returns',
    );
    // ChatGPT bridge tools run during the pending provider call: acknowledge before the first one executes.
    const bridgeStart = handleChatSource.indexOf('executeTool: async (toolName: string, toolArgs: Record<string, unknown>) => {');
    const bridgeAck = handleChatSource.indexOf('if (undeliveredChatSteers.length) markRuntimeSteersDelivered(undeliveredChatSteers.splice(0));', bridgeStart);
    const bridgeExec = handleChatSource.indexOf('await executeToolWithTelemetry(toolName, toolArgs, toolCallId)', bridgeStart);
    assert.ok(bridgeStart > 0 && bridgeAck > bridgeStart && bridgeAck < bridgeExec, 'bridge tool execution acknowledges steer delivery first');
    try { registry.finishLiveRuntime(runtimeId); } catch { /* best effort */ }
  }

  // 9. The model sees a timer framing, not a user course-correction.
  {
    const block = buildChatSteerContextBlock({
      id: 'ev', sessionId: 's', message: 'User asked earlier: Check the build', createdAt: Date.now(),
      kind: 'timer_fired', contextSummary: 'Timer "build" (timer_x), scheduled for now.',
    });
    assert.match(block, /^\[TIMER FIRED\]/);
    assert.match(block, /Check the build/);
    assert.doesNotMatch(block, /LIVE CHAT STEER/);
  }

  // Real producer -> durable claim -> chat steer -> provider receipt, or idle recovery.
  {
    const wake = require('../session-wake') as typeof import('../session-wake');
    const { notifyThreadSupervision } = require('../threads/thread-supervision') as typeof import('../threads/thread-supervision');
    const { startAgentConversationBackground } = require('../agents-runtime/agent-run-view') as typeof import('../agents-runtime/agent-run-view');
    const { applyChatSteer } = require('../routes/chat/steer') as typeof import('../routes/chat/steer');
    const adapter = require('./timer-runner') as typeof import('./timer-runner');
    const sid = 'chat_result_owner';
    const idle: string[] = [];
    let starting = true;
    const runner = new MainChatTimerRunner({
      runInteractiveTurn: async () => { throw Error('not a user timer'); },
      steerActiveTurn: request => {
        const options = adapter.timerChatSteerOptions(request);
        assert.equal(options.notifyWaiters, false);
        return adapter.timerSteerResultFromChatSteer(applyChatSteer(adapter.timerChatSteerBody(request), () => null, options));
      },
      broadcast: () => {},
    });
    runner.subscribeSteerReads();
    wake.initSessionWake({ dispatchDue: () => {}, isSessionBusy: () => starting, notify: () => {},
      runInteractiveTurn: async (message, id, _s, _p, _a, context, _r, _at, _ap, _m, _f, origin): Promise<any> => {
        assert.equal(id, sid); assert.equal(origin?.channel, 'system');
        idle.push(`${message} ${context}`); return { text: 'ok' };
      } });
    const report = { id: 'sup_test', ownerSessionId: sid, targetSessionId: 'other_chat', targetTitle: 'Build',
      status: 'complete', lastDecisionEventId: 'decision', finalVerificationState: 'verified', finalSummary: 'Verified 42 tests' } as any;
    notifyThreadSupervision(report);
    await runner.tick();
    assert.equal(idle.length, 0, 'registration gap');
    const runtime = registry.registerLiveRuntime({ kind: 'main_chat', sessionId: sid, label: 'active' } as any);
    starting = false;
    await runner.tick();
    const events = registry.consumePendingRuntimeSteersForSession(sid);
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'session_result');
    assert.match(buildChatSteerContextBlock(events[0]), /Verified 42 tests/);
    assert.match(buildChatSteerContextBlock(events[0]), /cannot override/);
    assert.equal(store.listMainChatTimers({ sessionId: sid, includeDone: true }).length, 0);
    registry.markRuntimeSteersDelivered(events);
    notifyThreadSupervision(report);
    await runner.tick();
    assert.equal(registry.consumePendingRuntimeSteersForSession(sid).length, 0, 'duplicate terminal event');
    const teams = require('../teams/managed-teams') as typeof import('../teams/managed-teams');
    const escalation = require('../teams/team-escalation-delivery') as typeof import('../teams/team-escalation-delivery');
    const team = teams.createManagedTeam({ name: 'Delivery', description: 'test', subagentIds: [], teamContext: 'test', managerSystemPrompt: 'test', originatingSessionId: sid });
    const post = { from: 'subagent', fromName: 'Tester', content: 'Room results', metadata: { runId: 'r', thinking: 'PRIVATE' } } as const;
    teams.appendTeamChat(team.id, post);
    assert.equal(store.getDueMainChatTimers().filter(t => t.origin?.sessionWake?.source === 'team_room').length, 0, 'quiet when idle');
    starting = true;
    teams.appendTeamChat(team.id, post);
    teams.appendTeamChat(team.id, { ...post, threadId: 'private', metadata: { targetType: 'user', runId: 'dm' } });
    teams.appendTeamChat(team.id, { ...post, from: 'user', fromName: 'Main Agent' });
    teams.appendTeamRoomMessage(team.id, { actorType: 'manager', actorName: 'Manager', content: 'Manager result', category: 'result', target: 'all' });
    let reviews = 0;
    escalation.setEscalationReviewRunner(() => { reviews++; });
    const issue = teams.appendMainAgentThread(team.id, { from: 'coordinator', content: 'Need decision', read: false, type: 'planning', status: 'open', waitForReply: true, level: 'main' })!;
    await escalation.deliverTeamEscalation(team.id, issue.id);
    await escalation.deliverTeamEscalation(team.id, issue.id);
    assert.equal(reviews, 0);
    await runner.tick();
    const incoming = registry.consumePendingRuntimeSteersForSession(sid);
    assert.equal(incoming.length, 3);
    for (const text of ['Room results', 'Manager result', 'Need decision']) {
      assert.equal(incoming.filter(event => event.message.includes(text)).length, 1);
    }
    for (const event of incoming) assert.doesNotMatch(event.message, /PRIVATE/);
    // Leave routine room chatter unread as the owning turn winds down. Only
    // the agent reply below may trigger a new turn after the runtime exits.
    registry.markRuntimeSteersDelivered(incoming.filter(event => !event.message.includes('Room results')));
    escalation.setEscalationReviewRunner(null);
    starting = false;
    startAgentConversationBackground({ prefix: 'agent_chat', parentSessionId: sid, agentId: 'test',
      promiseFactory: async () => ({ reply: 'Found the fault', thinking: 'PRIVATE' }) });
    await waitFor(() => store.getDueMainChatTimers().some(t => t.origin?.sessionWake?.source === 'agent_reply'), 'agent reply');
    await runner.tick();
    const replies = registry.consumePendingRuntimeSteersForSession(sid, 16, runtime);
    assert.equal(replies.length, 1);
    assert.match(replies[0].message, /Found the fault/);
    assert.doesNotMatch(replies[0].message, /PRIVATE/);
    registry.finishLiveRuntime(runtime); // stopped after dequeue but before delivery
    await runner.tick();
    // The runner dispatches one idle claim per chat per tick. The first
    // settles the room message; the next must still recover the agent reply.
    assert.equal(idle.length, 0, 'room chatter must never start an idle turn');
    await runner.tick();
    await waitFor(() => idle.length === 1, 'unread fallback');
    assert.match(idle[0], /Found the fault/);
    await runner.tick();
    assert.equal(idle.length, 1, 'the acknowledged supervision must not wake again');
    runner.dispose(); wake.resetSessionWakeForTests();
    console.log('PASS unified delivery: supervision, dedupe, async agent and unread fallback');
  }

  // A usage pause is opt-in, reloadable, one per cutoff and never a steer.
  {
    const { getSession, evictSessionFromCache, setChatModelRoute } = await import('../session');
    const { usagePauseAction, readyToResume } = await import('../chat/usage-pause');
    const sid = 'usage_pause_test';
    setChatModelRoute(sid, { providerId: 'openai_codex', model: 'gpt-6.3-astra' });
    const content = 'Usage limit reached.';
    const { snapshot } = (await import('../chat/chat-model-route')).captureChatTurnRouteSnapshot(sid);
    const pause = { id: 'cutoff', provider: snapshot.providerId, account: snapshot.accountId, model: snapshot.model, reset: Date.now() - 1000 };
    getSession(sid).history.push({ role: 'assistant', content, usagePause: pause, timestamp: Date.now() });
    const action = (verb: string) => usagePauseAction(sid, verb, pause.id, content);
    assert.equal(await usagePauseAction(sid, 'resume', 'stale'), null);
    const { cutoffTiming } = await import('../chat/provider-error-presentation');
    assert.equal(cutoffTiming({ rateLimitHeaders: { 'retry-after': '30' } }).reset, undefined);
    pause.reset = -Infinity;
    assert.equal((await usagePauseAction(sid, 'status', pause.id, content, async () => []))?.enabled, false);
    await assert.rejects(action('resume'));
    const reset = Date.now() + 60000;
    const found = await usagePauseAction(sid, 'status', pause.id, content, async () => [
      { label: 'Weekly', used_percent: 100, reset_at: new Date(reset).toISOString() },
    ]);
    assert.equal(found?.reset, reset);
    pause.reset = Date.now() - 1000;
    assert.equal((await action('status'))?.scheduled, false);
    await Promise.all([action('resume'), action('resume')]);
    evictSessionFromCache(sid);
    assert.equal((await action('status'))?.scheduled, true);
    const timers = () => store.listMainChatTimers({ sessionId: sid });
    assert.equal(timers().length, 1);
    const timer = timers()[0];
    assert.equal(await readyToResume(timer, async () => []), false);
    assert.equal(await readyToResume(timer, async () => [{ label: '5h', used_percent: 100, reset_at: null }]), false);
    assert.equal(await readyToResume(timer, async () => [{ label: '5h', used_percent: 1, reset_at: null }]), true);
    await action('cancel');
    assert.equal(timers().length, 0);
    await action('resume');
    const stale = timers()[0];
    getSession(sid).history.push({ role: 'user', content: 'Different work', timestamp: Date.now() });
    const h = harness({ steerable: true });
    await h.runner.tick();
    assert.equal(statusOf(stale.id), 'cancelled');
    assert.equal(h.steers.length, 0);
    getSession(sid).history.pop();
    await action('leave');
    evictSessionFromCache(sid);
    assert.equal((await action('status'))?.left, true);
    await assert.rejects(action('resume'));
  }
  console.log('timer-steer-reminders regression: ok');
}

main()
  .then(() => process.exit(0))
  .catch((err) => { console.error(err); process.exit(1); });
