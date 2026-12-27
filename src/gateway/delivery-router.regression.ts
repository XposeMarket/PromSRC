import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-delivery-router-'));
  process.env.PROMETHEUS_DATA_DIR = root;
  process.env.PROMETHEUS_WORKSPACE_DIR = root;

  // Use the router's CommonJS cache: a second tsx module instance has its own write queue.
  const session = require('./session') as typeof import('./session');
  try {
    const { deliverToTargets } = require('./delivery-router') as typeof import('./delivery-router');
    const { addMessage, getSession, flushSession, flushPendingSessionWrites, listSessionSummaries, getHistoryForApiCall } = session;
    const sessionId = 'mobile_delivery_reconnect_regression';
    const sessionPath = path.join(root, '.prometheus', 'sessions', `${sessionId}.json`);
    const attachmentPath = path.join(root, 'proof.txt');
    fs.writeFileSync(attachmentPath, 'durable attachment', 'utf-8');
    const events: any[] = [];

    const textResult = await deliverToTargets({
      sessionId,
      target: 'mobile',
      text: 'Delivery that must survive reconnect',
      attachmentPath,
      fileName: 'proof.txt',
      mimeType: 'text/plain',
      source: 'delivery_send',
    }, { broadcastWS: (event) => events.push(event) });

    assert.equal(textResult.ok, true);
    await flushPendingSessionWrites();
    let history = JSON.parse(fs.readFileSync(sessionPath, 'utf-8')).history;
    assert.equal(history.length, 1);
    assert.equal(history[0].messageKind, 'delivery');
    assert.equal(history[0].content, 'Delivery that must survive reconnect');
    assert.equal(history[0].files?.[0]?.path, attachmentPath);
    assert.deepEqual(history[0].canvasFiles, [attachmentPath]);
    assert.equal(events[0]?.type, 'delivery_notification');
    // The live event names the durable row so clients paint it, not a copy.
    assert.equal(events[0]?.messageId, history[0].messageId);
    assert.equal(events[0]?.historyText, history[0].content);

    // Legacy desktop copies (inlined base64 image, no id) stay out of model history.
    const { isLegacyInlineDeliveryRow } = await import('./history-reconciliation');
    const legacyInline = { role: 'assistant', channel: 'web', channelLabel: 'delivery', content: 'Shot\n\n![Shot](data:image/png;base64,iVBORw0KGgoAAAA=)', timestamp: Date.now() };
    assert.equal(isLegacyInlineDeliveryRow(legacyInline), true);
    assert.equal(isLegacyInlineDeliveryRow({ ...legacyInline, messageId: 'delivery_x' }), false);
    assert.equal(isLegacyInlineDeliveryRow({ ...legacyInline, channelLabel: '' }), false);
    const legacySession = 'legacy_inline_delivery_regression';
    const keyedShot = { role: 'assistant', messageKind: 'delivery', channelLabel: 'delivery', messageId: 'delivery_shot', content: 'Shot', timestamp: legacyInline.timestamp - 2, files: [{ kind: 'image', path: '/w/shot.png' }], canvasFiles: ['/w/shot.png'] };
    getSession(legacySession).history = [{ role: 'user', content: 'hi', timestamp: 1 } as any, keyedShot as any, legacyInline as any];
    assert.equal(getHistoryForApiCall(legacySession).some((msg: any) => /data:image/.test(String(msg.content || ''))), false, 'a covered copy stays out of model history');
    getSession(legacySession).history = [{ role: 'user', content: 'hi', timestamp: 1 } as any, legacyInline as any];
    assert.equal(getHistoryForApiCall(legacySession).some((msg: any) => /data:image/.test(String(msg.content || ''))), true, 'a sole copy is the only record and is kept');

    // A later batch item publishes the saved row's (first item's) caption.
    const batchEvents: any[] = [];
    for (const [i, text] of ['Before and after', 'After only'].entries()) {
      await deliverToTargets({ sessionId: 'delivery_batch_regression', target: 'mobile', text, attachmentPath, fileName: `b${i}.txt`, mimeType: 'text/plain', batchId: 'regress_batch', batchIndex: i, batchCount: 2, source: 'delivery_send' },
        { broadcastWS: (event) => batchEvents.push(event) });
    }
    const batchNotes = batchEvents.filter((event) => event.type === 'delivery_notification');
    assert.equal(batchNotes.length, 2);
    assert.equal(batchNotes[0].messageId, batchNotes[1].messageId);
    assert.equal(batchNotes[1].historyText, 'Before and after', 'the event names the merged row text, not its own caption');

    const screenshotResult = await deliverToTargets({
      sessionId,
      target: 'mobile',
      text: 'Fresh screenshot',
      imageBase64: Buffer.from('fake-png').toString('base64'),
      mimeType: 'image/png',
      fileName: 'desktop-screenshot.png',
      source: 'delivery_send_screenshot',
    }, { broadcastWS: (event) => events.push(event) });

    assert.equal(screenshotResult.ok, true);
    await flushPendingSessionWrites();
    history = JSON.parse(fs.readFileSync(sessionPath, 'utf-8')).history;
    const screenshot = history.at(-1);
    const frozenPath = String(screenshot?.files?.[0]?.path || '');
    assert.equal(screenshot?.content, 'Fresh screenshot');
    assert.match(frozenPath.replace(/\\/g, '/'), /\.prometheus\/deliveries\/mobile_delivery_reconnect_regression\/.+\.png$/);
    assert.equal(fs.readFileSync(frozenPath, 'utf-8'), 'fake-png');

    const batchId = 'batch-reconnect-proof';
    for (const [batchIndex, name] of ['one.txt', 'two.txt'].entries()) {
      const filePath = path.join(root, name);
      fs.writeFileSync(filePath, name, 'utf-8');
      await deliverToTargets({
        sessionId,
        target: 'mobile',
        text: 'Two files ready',
        attachmentPath: filePath,
        fileName: name,
        mimeType: 'text/plain',
        source: 'delivery_send',
        batchId,
        batchIndex,
        batchCount: 2,
      }, { broadcastWS: (event) => events.push(event) });
    }
    await flushPendingSessionWrites();

    const stored = JSON.parse(fs.readFileSync(sessionPath, 'utf-8'));
    assert.equal(stored.history.length, 3);
    assert.equal(stored.history[0].files[0].path, attachmentPath);
    assert.equal(stored.history[1].files[0].path, frozenPath);
    assert.equal(stored.history[2].deliveryBatchId, batchId);
    assert.deepEqual(stored.history[2].files.map((file: any) => file.fileName), ['one.txt', 'two.txt']);

    const telegramSessionId = 'unified_session_origin_regression';
    addMessage(telegramSessionId, {
      role: 'user',
      content: 'Sent from Telegram before the gateway restarted.',
      timestamp: Date.now(),
      channel: 'telegram',
      origin: {
        channel: 'telegram',
        surface: 'bot',
        device: 'phone',
        chatId: '424242',
        label: 'Telegram',
      },
    });
    assert.equal(getSession(telegramSessionId).history.at(-1)?.origin?.chatId, '424242');
    flushSession(telegramSessionId);
    const unifiedPage = listSessionSummaries({ scope: 'all', limit: 20, offset: 0, includeAutomated: true });
    const unifiedSummary = unifiedPage.sessions.find((session) => session.id === telegramSessionId);
    assert.equal(unifiedSummary?.lastOrigin?.channel, 'telegram');
    assert.equal(unifiedSummary?.lastOrigin?.label, 'Telegram');
    const telegramMessages: Array<{ chatId: number; text: string }> = [];
    const telegramResult = await deliverToTargets({
      sessionId: telegramSessionId,
      target: 'telegram',
      text: 'Durable origin routing works.',
    }, {
      telegramChannel: {
        sendMessage: async (chatId: number, text: string) => {
          telegramMessages.push({ chatId, text });
        },
      },
    });
    assert.equal(telegramResult.ok, true, JSON.stringify(telegramResult));
    assert.deepEqual(telegramMessages, [{ chatId: 424242, text: 'Durable origin routing works.' }]);

    // Exercise the real splitter and fallback without connecting a bot.
    const { TelegramChannel } = await import('./comms/telegram-channel');
    const bot = Object.create(TelegramChannel.prototype);
    bot.config = { enabled: true, botToken: 'fixture', allowedUserIds: [10, 11] };
    const calls: any[] = [];
    const route = (text: string, id = telegramSessionId) => deliverToTargets({ sessionId: id, target: 'telegram', text }, { telegramChannel: bot });
    bot.apiCall = async (_: string, body: any) => { calls.push(body); };
    const unicode = 'a'.repeat(3999) + '🚗';
    assert.equal((await route(unicode)).ok, true);
    assert.deepEqual(calls.splice(0).map(c => c.text), ['a'.repeat(3999), '🚗']);
    bot.apiCall = async (_: string, body: any) => {
      calls.push(body);
      if (body.parse_mode) throw new Error("Bad Request: can't parse entities");
      if (body.text.startsWith('b') || body.chat_id === 11) throw new Error('rejected');
    };
    assert.deepEqual(await bot.sendTextWithReceipt(42, '<b>hello</b>', 7), { sent: 1, total: 1 });
    assert.deepEqual(calls.splice(0).map(c => [c.message_thread_id, c.text]), [[7, '<b>hello</b>'], [7, 'hello']]);
    const partial = await route('a'.repeat(4000) + 'b'.repeat(4000) + 'c');
    assert.equal(partial.ok, false);
    assert.deepEqual(partial.delivered, []);
    assert.match(partial.errors.join(), /partial delivery .*2\/3/);
    assert.equal(calls.splice(0).length, 6);
    assert.match((await route('bad')).errors.join(), /0\/1/);
    assert.match((await route('ok', 'fanout_fixture')).errors.join(), /1\/2/);
    bot.config.enabled = false;
    assert.equal((await route('disabled')).ok, false);
    bot.config.enabled = true;
    let attempts = 0;
    bot.apiCall = async () => { attempts++; throw new Error('timeout'); };
    assert.equal((await route('uncertain')).ok, false);
    assert.equal(attempts, 1, 'no duplicate on ambiguous failure');

    // target "all"/"mobile" must reach the phone with a web push that opens the
    // sending session (Dec 2026: the escalation desk's needs_raul question went
    // to a job session over websocket only and never reached Raul's phone).
    const { mobileRouteForSession } = await import('./notifications/session-route');
    const pushes: any[] = [];
    const webPush = async (push: any) => { pushes.push(push); return [{ ok: true }]; };
    const jobSession = 'auto_job_delivery_push_regression';
    const allResult = await deliverToTargets({
      sessionId: jobSession,
      target: 'all',
      text: 'PR #1094 needs you: merge with a follow-up, or rework?',
    }, { broadcastWS: () => {}, telegramChannel: { sendToAllowed: async () => {} }, webPush });
    assert.equal(pushes.length, 1, JSON.stringify(allResult));
    assert.equal(pushes[0].body, 'PR #1094 needs you: merge with a follow-up, or rework?');
    assert.equal(pushes[0].url, `/?source=pwa#${mobileRouteForSession(jobSession)}`);
    assert.equal(pushes[0].data.sessionId, jobSession);
    assert.ok(allResult.delivered.includes('mobile push (1/1 devices)'), JSON.stringify(allResult));

    await deliverToTargets({ sessionId: jobSession, target: 'mobile', text: 'x'.repeat(400) }, { broadcastWS: () => {}, webPush });
    assert.equal(pushes.length, 2);
    assert.ok(pushes[1].body.length <= 240 && pushes[1].body.endsWith('...'));

    // Only the first item of a multi-file batch pushes.
    await deliverToTargets({ sessionId: jobSession, target: 'mobile', text: 'Two files ready', batchId: 'b1', batchIndex: 1, batchCount: 2 }, { broadcastWS: () => {}, webPush });
    assert.equal(pushes.length, 2);

    // web and origin never push: the user is at a desk or already in that chat.
    await deliverToTargets({ sessionId: jobSession, target: 'web', text: 'FYI only' }, { broadcastWS: () => {}, webPush });
    await deliverToTargets({ sessionId: 'mobile_origin_no_push', target: 'origin', text: 'Mid-turn update' }, { broadcastWS: () => {}, webPush });
    assert.equal(pushes.length, 2);

    // No subscribed phone is not a failure; every device rejecting it is.
    const none = await deliverToTargets({ sessionId: jobSession, target: 'mobile', text: 'hi' }, { broadcastWS: () => {}, webPush: async () => [] });
    assert.equal(none.ok, true, JSON.stringify(none));
    assert.ok(none.delivered.includes('mobile push skipped (no subscribed devices)'));
    const rejected = await deliverToTargets({ sessionId: jobSession, target: 'mobile', text: 'hi' }, { broadcastWS: () => {}, webPush: async () => [{ ok: false }] });
    assert.equal(rejected.ok, false);
    assert.ok(rejected.errors.some((e) => e.startsWith('mobile push: 0/1')), JSON.stringify(rejected));

    // Dec 15 2026: delivery_send from a task run made the desktop invent empty
    // "Delivered update" chats. Task deliveries must land in the task's evidence
    // and tell clients which task sent them.
    // require, not import(): tsx can load an import() target as a second module
    // instance, and the router's task index cache must see these writes.
    const { createTask, getEvidenceBusSnapshot, updateTaskStatus } = require('./tasks/task-store') as typeof import('./tasks/task-store');
    const { taskDeliveryBackfill } = require('./tasks/task-delivery-evidence') as typeof import('./tasks/task-delivery-evidence');
    const task = createTask({ title: 'PR Steward deploy check', prompt: 'verify', sessionId: 'prom_parent_chat', channel: 'web', plan: [] });
    const taskEvents: any[] = [];
    const taskResult = await deliverToTargets({
      sessionId: `task_${task.id}`,
      target: 'origin',
      text: 'Deploy #1133 verified.',
      source: 'delivery_send',
    }, { broadcastWS: (event) => taskEvents.push(event) });
    assert.equal(taskResult.ok, true, JSON.stringify(taskResult));
    const taskNotice = taskEvents.find((event) => event.type === 'delivery_notification');
    assert.equal(taskNotice?.taskId, task.id);
    assert.equal(taskNotice?.taskTitle, 'PR Steward deploy check');
    assert.ok(taskEvents.some((event) => event.type === 'task_panel_update' && event.taskId === task.id));
    let bus = getEvidenceBusSnapshot(task.id);
    assert.equal(bus?.entries.length, 1);
    assert.equal(bus?.entries[0].category, 'delivery');
    assert.match(bus?.entries[0].value || '', /^Deploy #1133 verified\.\n\n_Sent via: Prometheus app_$/);

    // A multi-file batch stays one evidence row listing every file.
    for (const [batchIndex, name] of ['a.png', 'b.png'].entries()) {
      const filePath = path.join(root, name);
      fs.writeFileSync(filePath, name, 'utf-8');
      await deliverToTargets({
        sessionId: `task_${task.id}`, target: 'web', text: '2 files ready', attachmentPath: filePath, fileName: name,
        mimeType: 'text/plain', batchId: 'task-batch', batchIndex, batchCount: 2,
      }, { broadcastWS: () => {} });
    }
    bus = getEvidenceBusSnapshot(task.id);
    assert.equal(bus?.entries.length, 2);
    assert.match(bus?.entries[1].value || '', /Files: a\.png, b\.png/);

    // History backfill shows pre-existing deliveries once, never ones already on the bus.
    await flushPendingSessionWrites();
    const taskHistory = getSession(`task_${task.id}`).history;
    assert.equal(taskDeliveryBackfill(task.id, taskHistory).length, 0);
    const legacy = taskDeliveryBackfill(task.id, [...taskHistory, { role: 'assistant', messageKind: 'delivery', messageId: 'delivery_old', content: 'Old update', timestamp: 1, channel: 'web' }]);
    assert.equal(legacy.length, 1);
    assert.equal(legacy[0].title, 'Delivered update');
    assert.match(legacy[0].content, /^Old update/);

    // The chat that spawned a task keeps its own deliveries: no attribution.
    updateTaskStatus(task.id, 'running');
    const chatEvents: any[] = [];
    await deliverToTargets({ sessionId: 'prom_parent_chat', target: 'web', text: 'Main chat update' }, { broadcastWS: (event) => chatEvents.push(event) });
    assert.equal(chatEvents.find((event) => event.type === 'delivery_notification')?.taskId, undefined);
    assert.ok(!chatEvents.some((event) => event.type === 'task_panel_update'));
    assert.equal(getEvidenceBusSnapshot(task.id)?.entries.length, 2);

    // The live run of a scheduled job owns deliveries from its shared job session.
    const scheduled = createTask({ title: 'X Editor run', prompt: 'post', sessionId: 'auto_job_x_editor', channel: 'web', plan: [], scheduleId: 'job_x_editor' });
    updateTaskStatus(scheduled.id, 'running');
    const jobEvents: any[] = [];
    await deliverToTargets({ sessionId: 'auto_job_x_editor', target: 'web', text: 'Posted 1 draft' }, { broadcastWS: (event) => jobEvents.push(event) });
    assert.equal(jobEvents.find((event) => event.type === 'delivery_notification')?.taskId, scheduled.id);
    assert.equal(getEvidenceBusSnapshot(scheduled.id)?.entries.length, 1);

    // A background_ops worker delivers into the chat that spawned it.
    const bgEvents: any[] = [];
    await deliverToTargets({ sessionId: 'background_bg_regression', target: 'origin', text: 'Worker finding' }, {
      broadcastWS: (event) => bgEvents.push(event),
      resolveBackgroundSpawner: (id) => (id === 'bg_regression' ? 'prom_spawner_chat' : undefined),
    });
    const bgNotice = bgEvents.find((event) => event.type === 'delivery_notification');
    assert.equal(bgNotice?.sessionId, 'prom_spawner_chat');
    assert.equal(bgNotice?.taskId, undefined);
    await flushPendingSessionWrites();
    assert.equal(getSession('prom_spawner_chat').history.at(-1)?.content, 'Worker finding');
    assert.ok(!fs.existsSync(path.join(root, '.prometheus', 'sessions', 'background_bg_regression.json')));

    // Unknown non-task sessions get a real label instead of "Delivered update".
    const agentEvents: any[] = [];
    await deliverToTargets({ sessionId: 'subagent_chat_pr_steward', target: 'web', text: 'Steward note' }, { broadcastWS: (event) => agentEvents.push(event) });
    assert.equal(agentEvents.find((event) => event.type === 'delivery_notification')?.sessionTitle, 'Agent: pr steward');

    console.log('delivery router reconnect regression passed');
  } finally {
    await session.flushPendingSessionWrites();
    await session.flushPendingChatAuditWrites();
    require('./memory-index/recall-index').closeRecallIndex(root);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
