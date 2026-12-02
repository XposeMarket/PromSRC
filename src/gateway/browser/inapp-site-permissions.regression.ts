/**
 * Gateway side of in-app browser site permissions: one question card per
 * waiting request, no duplicates, stale cards cancelled, a card answer reaches
 * the desktop app (and never queues a chat "resume" turn, even with no live
 * waiter, e.g. after a gateway restart), and agents only get a read-only list
 * without request ids.
 * Run: npx tsx src/gateway/browser/inapp-site-permissions.regression.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
// Static imports (like the gateway's own require graph): one instance of each
// module. The question queue is created lazily, after PROMETHEUS_DATA_DIR is set.
import { callInHouseBrowser } from './inhouse';
import * as sp from './inapp-site-permissions';
import * as questions from '../prometheus-questions';
import { normalizeBrowserWrapperTool } from '../agents-runtime/wrapper-normalizers';
import { getBrowserToolDefinitions } from './definitions';

async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'site-perm-cards-'));
  process.env.PROMETHEUS_DATA_DIR = dataDir;
  const server = http.createServer();
  const requests: Array<{ route: string; body: any }> = [];
  let pending: any[] = [];
  server.on('request', (req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const route = String(req.url || '').replace(/^\//, '');
      const body = raw ? JSON.parse(raw) : {};
      requests.push({ route, body });
      const reply = (result: any, extra: any = {}) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, result, ...extra })); };
      if (route === 'permission-answer') {
        const found = pending.find((r) => r.id === body.id);
        if (!found) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: 'That permission request is no longer waiting.' })); return; }
        pending = pending.filter((r) => r.id !== body.id);
        return reply({ ...found, granted: body.decision !== 'block', reason: `user:${body.decision}` });
      }
      if (route === 'permissions') return reply({ pending, remembered: [{ partition: 'persist:main', origin: 'https://maps.example', kind: 'geolocation', label: 'know your location', decision: 'block', at: 1 }] });
      return reply({}, { permissionRequests: pending.filter((r) => r.sessionId === body.sessionId) });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  process.env.PROMETHEUS_ELECTRON_BROWSER_RPC_URL = `http://127.0.0.1:${(server.address() as any).port}`;
  process.env.PROMETHEUS_ELECTRON_BROWSER_RPC_TOKEN = 'test-token';
  try {
    const queue = questions.getPrometheusQuestionQueue();
    const cardsFor = (sid: string) => queue.listPending().filter((q) => q.sessionId === sid && String(q.questions[0]?.id || '').startsWith(sp.SITE_PERMISSION_CARD_PREFIX));
    const now = Date.now();
    const camera = { id: 'req-cam', sessionId: 'chat-1', tabId: 't1', partition: 'persist:main', origin: 'https://meet.example', kinds: ['camera'], text: 'meet.example wants to use your camera', onScreen: false, canAlways: true, createdAt: now, expiresAt: now + 600_000 };
    const frame = { ...camera, id: 'req-frame', text: 'ads.example (embedded in meet.example) wants to know your location', kinds: ['geolocation'], fromFrame: 'https://ads.example', canAlways: false, onScreen: true };

    // --- card text and options ----------------------------------------------------
    const q1 = sp.sitePermissionCardQuestion(camera as any);
    assert.equal(q1.id, 'site_permission_req-cam');
    assert.match(q1.label, /^Site permission: meet\.example wants to use your camera \(a background tab in the in-app browser on your desktop\)\. Allow it\?$/);
    assert.deepEqual(q1.options, ['Allow this time', 'Always allow on meet.example', 'Block']);
    assert.deepEqual(sp.sitePermissionCardQuestion(frame as any).options, ['Allow this time', 'Block'], 'no Always for a frame');
    assert.equal(sp.decisionFromCardAnswer('Allow this time'), 'allow');
    assert.equal(sp.decisionFromCardAnswer('Always allow on meet.example'), 'allow-always');
    assert.equal(sp.decisionFromCardAnswer('Block'), 'block');
    assert.equal(sp.decisionFromCardAnswer('Sure'), null);

    // --- a reply carrying a waiting request posts exactly one card ------------------
    pending = [camera, frame];
    await callInHouseBrowser('snapshot', { sessionId: 'chat-1' });
    await callInHouseBrowser('snapshot', { sessionId: 'chat-1' });
    assert.equal(cardsFor('chat-1').length, 2, 'one card per request, no duplicates on repeat replies');
    await callInHouseBrowser('snapshot', { sessionId: 'chat-2' });
    assert.equal(cardsFor('chat-2').length, 0, 'never posted in another chat');

    // --- answering the card reaches the desktop app; no chat resume ----------------
    const camCard = cardsFor('chat-1').find((q) => q.questions[0].id === 'site_permission_req-cam')!;
    queue.clearWaiters(camCard.id); // like a gateway restart: no in-memory waiter
    const submitted = questions.submitPrometheusQuestionResponse({ questionId: camCard.id, answers: [{ id: camCard.questions[0].id, selected: ['Always allow on meet.example'] }] as any });
    assert.equal(submitted.success, true);
    assert.equal(submitted.resumePrompt, '', 'a permission card never starts a chat turn');
    assert.equal(submitted.requiresChatResume, false);
    await new Promise((r) => setTimeout(r, 150));
    const answerReq = requests.find((r) => r.route === 'permission-answer');
    assert.deepEqual(answerReq?.body, { id: 'req-cam', decision: 'allow-always', policy: answerReq?.body.policy });

    // --- answered on the desktop bar instead: the card is cancelled ----------------
    const settled = await sp.answerSitePermission('req-frame', 'allow');
    assert.equal(settled.granted, true);
    assert.equal(cardsFor('chat-1').length, 0, 'the frame card was cancelled once answered elsewhere');

    // --- a request that went away (timed out / tab closed): stale card cancelled ---
    const notif = { ...camera, id: 'req-notif', kinds: ['notifications'], text: 'meet.example wants to show notifications' };
    pending = [notif];
    await callInHouseBrowser('snapshot', { sessionId: 'chat-1' });
    assert.equal(cardsFor('chat-1').length, 1);
    pending = [];
    await callInHouseBrowser('snapshot', { sessionId: 'chat-1' });
    assert.equal(cardsFor('chat-1').length, 0, 'cancelled on the next reply');
    pending = [notif];
    await callInHouseBrowser('snapshot', { sessionId: 'chat-1' });
    pending = [];
    assert.equal(await sp.reconcileSitePermissionCards(), 1, 'the periodic check cancels it too');
    await assert.rejects(sp.answerSitePermission('req-notif', 'allow'), /no longer waiting/);
    await assert.rejects(sp.answerSitePermission('req-notif', 'maybe' as any), /decision must be/);

    // --- a card an agent creates with a permission id is an ordinary card --------------
    const answersBefore = requests.filter((r) => r.route === 'permission-answer').length;
    const agentInput: any = { sessionId: 'chat-1', questions: [{ id: 'site_permission_x', label: 'Pick one', options: ['A', 'B'] }], kind: sp.SITE_PERMISSION_KIND };
    const agentCard = queue.create(questions.createPrometheusQuestionPayload(agentInput));
    assert.equal(agentCard.kind, undefined, 'agent input never sets the server-only kind');
    sp.syncSitePermissionCards('chat-1', []); // would cancel permission cards that are no longer waiting
    assert.ok(queue.listPending().some((q) => q.id === agentCard.id), 'not treated as a permission card');
    const submittedAgent = questions.submitPrometheusQuestionResponse({ questionId: agentCard.id, answers: [{ id: 'site_permission_x', selected: ['A'] }] as any });
    assert.equal(submittedAgent.success, true);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(requests.filter((r) => r.route === 'permission-answer').length, answersBefore, 'an agent card never reaches the permission answer route');

    // --- agents: read-only, no ids --------------------------------------------------
    pending = [camera];
    const agent = await sp.describeSitePermissionsForAgent();
    assert.equal(agent.error, false);
    assert.match(agent.result, /Only the user can answer or change these/);
    assert.match(agent.result, /meet\.example wants to use your camera/);
    assert.match(agent.result, /maps\.example: blocked from know your location/);
    assert.doesNotMatch(agent.result, /req-cam/, 'no request ids for agents');
    assert.deepEqual(normalizeBrowserWrapperTool('browser_session', { action: 'site_permissions' }), { name: 'browser_site_permissions', args: {} });
    const session = getBrowserToolDefinitions().find((d: any) => d?.function?.name === 'browser_session');
    assert.ok(session.function.parameters.properties.action.enum.includes('site_permissions'));
    console.log('in-app browser site permission cards regression passed');
  } finally {
    server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

main().then(() => process.exit(0)).catch((error) => {
  console.error(error);
  process.exit(1);
});
