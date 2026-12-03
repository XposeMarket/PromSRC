import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-delivery-router-'));
  process.env.PROMETHEUS_DATA_DIR = root;
  process.env.PROMETHEUS_WORKSPACE_DIR = root;

  try {
    const { deliverToTargets } = await import('./delivery-router');
    const { addMessage, getSession, flushSession, listSessionSummaries } = await import('./session');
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
    await new Promise<void>((resolve) => setTimeout(resolve, 650));
    let history = JSON.parse(fs.readFileSync(sessionPath, 'utf-8')).history;
    assert.equal(history.length, 1);
    assert.equal(history[0].messageKind, 'delivery');
    assert.equal(history[0].content, 'Delivery that must survive reconnect');
    assert.equal(history[0].files?.[0]?.path, attachmentPath);
    assert.deepEqual(history[0].canvasFiles, [attachmentPath]);
    assert.equal(events[0]?.type, 'delivery_notification');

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
    await new Promise<void>((resolve) => setTimeout(resolve, 650));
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
    await new Promise<void>((resolve) => setTimeout(resolve, 650));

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

    console.log('delivery router reconnect regression passed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
