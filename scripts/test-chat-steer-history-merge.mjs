// Regression: a steered turn's original user message must not reappear below the
// steer after the client merges the gateway's history. The local copy is stamped
// after uploads and the gateway copy on receipt, so the timestamp merge key split
// one turn in two; rows now match on clientRequestId / chat-steer: messageId.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { readPageModuleWithHooks } from './lib/page-source.cjs';

const root = fileURLToPath(new URL('../web-ui/', import.meta.url));
const base = 'http://steer-merge.test';
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ serviceWorkers: 'block' });
  await page.route('**/*', async (route) => {
    const u = new URL(route.request().url());
    if (u.origin !== base) return route.abort();
    if (u.pathname.startsWith('/api/')) return route.fulfill({ json: u.pathname === '/api/account/status' ? { authenticated: true, accountRequired: false } : u.pathname === '/api/onboarding/status' ? { nextStep: 'done', modelConnected: true } : {} });
    const file = path.resolve(root, '.' + (u.pathname === '/' ? '/index.html' : u.pathname));
    if (!file.startsWith(path.resolve(root) + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return route.fulfill({ status: 404, body: '' });
    if (/^\/src\/pages\/(ChatPage\.js$|chat\/)/.test(u.pathname)) {
      return route.fulfill({ contentType: 'text/javascript', body: readPageModuleWithHooks(file, { mergeFixture: ['mergeServerAndLocalHistory', 'reconcileChatHistoryAfterMerge'] }) });
    }
    return route.fulfill({ path: file });
  });
  await page.goto(base + '/?desktop=1');
  await page.waitForFunction(() => window.mergeFixture, null, { timeout: 30000 });

  const result = await page.evaluate(() => {
    const t = 1796138800000;
    const preview = [{ name: 'shot.png', mimeType: 'image/png', path: 'uploads/shot.png' }];
    const original = { role: 'user', content: 'Can we fix this please', clientRequestId: 'req-1', messageId: 'req-1', timestamp: t, attachmentPreviews: preview };
    const before = { role: 'assistant', content: 'Reading the panel code.', workflowPart: 'before_interruption', timestamp: t + 30000 };
    const steer = (n, at) => ({ role: 'user', content: `steer ${n}`, messageId: `chat-steer:s${n}`, channelLabel: 'steer', timestamp: at });
    const local = [original, before, steer(1, t + 60000), steer(2, t + 90000)];
    // Gateway copy of the same turn: stamped ~15s later (after uploads), same request id.
    const server = [
      { role: 'user', content: 'Can we fix this please', clientRequestId: 'req-1', timestamp: t + 15000, attachmentPreviews: preview },
      { role: 'user', content: 'steer 1', messageId: 'chat-steer:s1', timestamp: t + 61000 },
      { role: 'user', content: 'steer 2', messageId: 'chat-steer:s2', timestamp: t + 91000 },
    ];
    const merged = window.mergeFixture.mergeServerAndLocalHistory(local, server);
    const reply = { role: 'assistant', content: 'Fixed.', clientRequestId: 'req-1', timestamp: t + 242000, fileChanges: { files: [{ path: 'style.css' }] } };
    const repaired = window.mergeFixture.mergeServerAndLocalHistory([reply], [original, reply]);
    const reopened = window.mergeFixture.mergeServerAndLocalHistory(repaired, [original, reply]);
    if (reopened.length !== 2 || reopened[0]?.attachmentPreviews?.[0]?.name !== 'shot.png' || reopened[1]?.content !== 'Fixed.' || !reopened[1]?.fileChanges?.files?.length) throw Error('Desktop reply moved above its prompt');
    const mobilePrompt = { ...original, clientRequestId: undefined, messageId: 'mobile-request:req-1:user' };
    const mobile = window.mergeFixture.mergeServerAndLocalHistory([reply], [mobilePrompt, reply]);
    const again = window.mergeFixture.mergeServerAndLocalHistory(mobile, [mobilePrompt, reply]);
    if (again.length !== 2 || again[0]?.messageId !== mobilePrompt.messageId || again[1]?.content !== reply.content) throw Error('Mobile-ID prompt must precede its reply after rehydration');
    const users = merged.filter((m) => m.role === 'user').map((m) => m.content);
    // A history that already holds the duplicate (persisted before the fix) is cleaned up too.
    const dup = window.mergeFixture.reconcileChatHistoryAfterMerge([original, before, steer(1, t + 60000), { ...original, messageId: undefined, timestamp: t + 15000 }]);
    // Different turns that share text stay separate.
    const distinct = window.mergeFixture.reconcileChatHistoryAfterMerge([
      { role: 'user', content: 'again', clientRequestId: 'a', timestamp: t },
      { role: 'assistant', content: 'ok', timestamp: t + 1000 },
      { role: 'user', content: 'again', clientRequestId: 'b', timestamp: t + 600000 },
    ]);
    // Realtime Voice: two exchanges may share a request id and stay separate; one exchange's copies collapse.
    const voice = (group, content) => ({ role: 'user', content, messageId: 'shared-id', clientRequestId: 'req-v', workflowGroupId: group, workflowPart: 'voice_user', timestamp: t });
    const voiceRows = window.mergeFixture.reconcileChatHistoryAfterMerge([voice('voice_exchange_1_a', 'first'), voice('voice_exchange_2_b', 'second'), voice('voice_exchange_2_b', 'second')]);
    // A sparse local copy keeps its content but picks up the gateway copy's ids, channel and workflow fields.
    const rich = window.mergeFixture.mergeServerAndLocalHistory(
      [{ role: 'user', content: 'local text', clientRequestId: 'req-r', timestamp: t }],
      [{ role: 'user', content: 'local text', clientRequestId: 'req-r', messageId: 'srv-1', channel: 'desktop', origin: 'composer', workflowGroupId: 'wf-1', timestamp: t + 20000 }],
    ).find((m) => m.clientRequestId === 'req-r');
    // A live user row recorded before hydration (no request id, history empty)
    // must move below the earlier turn once the gateway copy arrives, and pick
    // up its request id. It used to stay pinned at the top of the thread.
    const earlier = { role: 'user', content: 'List open prs', clientRequestId: 'req-a', timestamp: t };
    const earlierReply = { role: 'assistant', content: '20 open PRs.', clientRequestId: 'req-a', timestamp: t + 17000 };
    const liveRow = { role: 'user', content: 'Open a pr and merge it', timestamp: t + 96000, channelLabel: 'Desktop app' };
    const hydrated = window.mergeFixture.mergeServerAndLocalHistory([liveRow], [earlier, earlierReply, { ...liveRow, clientRequestId: 'req-b' }]);
    const hydratedAgain = window.mergeFixture.mergeServerAndLocalHistory(hydrated, [earlier, earlierReply, { ...liveRow, clientRequestId: 'req-b' }]);
    const order = (rows) => rows.map((m) => `${m.role}:${m.content}:${m.clientRequestId || ''}`);
    // A local-only streaming row stays right after the row it followed.
    const withPlaceholder = window.mergeFixture.mergeServerAndLocalHistory(
      [liveRow, { role: 'assistant', content: 'working', streaming: true, workflowPart: 'live', timestamp: t + 96500 }],
      [earlier, earlierReply, { ...liveRow, clientRequestId: 'req-b' }],
    );
    return { hydrated: order(hydrated), hydratedAgain: order(hydratedAgain), withPlaceholder: withPlaceholder.map((m) => m.content), users, previews: merged.find((m) => m.clientRequestId === 'req-1')?.attachmentPreviews?.length || 0, dupUsers: dup.filter((m) => m.role === 'user').map((m) => m.content), distinctUsers: distinct.filter((m) => m.role === 'user').length,
      voiceUsers: voiceRows.map((m) => m.content), rich: rich && { content: rich.content, messageId: rich.messageId, channel: rich.channel, origin: rich.origin, workflowGroupId: rich.workflowGroupId } };
  });
  const expectedHydrated = ['user:List open prs:req-a', 'assistant:20 open PRs.:req-a', 'user:Open a pr and merge it:req-b'];
  assert.deepEqual(result.hydrated, expectedHydrated, JSON.stringify(result));
  assert.deepEqual(result.hydratedAgain, expectedHydrated, JSON.stringify(result));
  assert.deepEqual(result.withPlaceholder, ['List open prs', '20 open PRs.', 'Open a pr and merge it', 'working'], JSON.stringify(result));
  assert.deepEqual(result.users, ['Can we fix this please', 'steer 1', 'steer 2'], JSON.stringify(result));
  assert.equal(result.previews, 1);
  assert.deepEqual(result.dupUsers, ['Can we fix this please', 'steer 1'], JSON.stringify(result));
  assert.equal(result.distinctUsers, 2);
  assert.deepEqual(result.voiceUsers, ['first', 'second'], JSON.stringify(result));
  assert.deepEqual(result.rich, { content: 'local text', messageId: 'srv-1', channel: 'desktop', origin: 'composer', workflowGroupId: 'wf-1' }, JSON.stringify(result));
  console.log('steer history merge: original stays above steers, no duplicate', JSON.stringify(result));
} finally {
  await browser.close();
}
