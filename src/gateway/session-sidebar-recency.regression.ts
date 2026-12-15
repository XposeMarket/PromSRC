import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Pinned (and regular) chats order by latest activity. A drag rank holds only
 * until a chat in the list gets a newer message. Before this, every chat's
 * creation-time sidebarOrder was absolute, so pinned chats never moved.
 */
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-session-sidebar-recency-'));
  process.env.PROMETHEUS_DATA_DIR = root;
  process.env.PROMETHEUS_WORKSPACE_DIR = root;
  try {
    const sessionApi = await import('./session');
    const say = async (id: string, content: string) => {
      await sleep(5);
      sessionApi.addMessage(id, { role: 'user', content, timestamp: Date.now() });
      sessionApi.flushSession(id);
    };
    const list = (pinnedOnly: boolean) => (sessionApi.listSessionSummaries({
      channel: 'web', scope: 'all', state: 'all', pinnedOnly, limit: 50, offset: 0,
    } as any) as any).sessions.map((session: any) => session.id) as string[];

    for (const id of ['recency_pin_old', 'recency_pin_new', 'recency_plain_old', 'recency_plain_new']) {
      await say(id, `hello ${id}`);
    }
    sessionApi.setSessionPinned('recency_pin_old', true);
    sessionApi.setSessionPinned('recency_pin_new', true);
    assert.deepEqual(list(true), ['recency_pin_new', 'recency_pin_old']);

    await say('recency_pin_old', 'a newer message');
    assert.deepEqual(list(true), ['recency_pin_old', 'recency_pin_new'], 'pinned chat did not rise on a new message');

    await say('recency_plain_old', 'bump');
    assert.equal(list(false)[0], 'recency_plain_old', 'regular chat did not rise on a new message');
    assert.ok(!list(true).includes('recency_plain_old'), 'an unpinned chat entered the pinned list');

    // A drag still places chats...
    sessionApi.reorderSessionSidebar(['recency_pin_new', 'recency_pin_old'], { channel: 'web', state: 'all' });
    assert.deepEqual(list(true), ['recency_pin_new', 'recency_pin_old'], 'manual drag rank was ignored');
    // ...until a chat gets a newer message.
    await say('recency_pin_old', 'after the drag');
    assert.deepEqual(list(true), ['recency_pin_old', 'recency_pin_new'], 'a drag rank froze the pinned chat in place');

    // Settling a pinned chat moves it out of the active pinned list; reopening brings it back.
    const activePinned = () => (sessionApi.listSessionSummaries({
      channel: 'web', scope: 'all', state: 'active', pinnedOnly: true, limit: 50, offset: 0,
    } as any) as any).sessions.map((session: any) => session.id) as string[];
    sessionApi.settleSession('recency_pin_old', true);
    assert.deepEqual(activePinned(), ['recency_pin_new'], 'a settled pinned chat stayed in the active pinned list');
    sessionApi.unsettleSession('recency_pin_old');
    assert.deepEqual(activePinned(), ['recency_pin_old', 'recency_pin_new'], 'a reopened pinned chat did not return to Pinned');

    assert.equal(sessionApi.sessionSidebarRank({ sidebarOrder: 5_000, lastMessageAt: 10 }), 10_000);
    assert.equal(sessionApi.sessionSidebarRank({ sidebarOrder: 50_000, lastMessageAt: 10 }), 50_000);
    assert.equal(sessionApi.sessionSidebarRank({ lastMessageAt: 10 }), 10_000);

    // Clock skew: rows whose activity is ahead of the reorder clock (fast machines hit this with
    // Date.now()+index) still yield to a drag. The base used to ignore activity, so they beat it.
    const skewIds = ['recency_skew_a', 'recency_skew_b', 'recency_skew_c', 'recency_skew_d', 'recency_skew_e'];
    const skewAt = Date.now() + 60_000;
    skewIds.forEach((id, index) => {
      sessionApi.addMessage(id, { role: 'user', content: `skew ${id}`, timestamp: skewAt + index });
      sessionApi.flushSession(id);
    });
    sessionApi.reorderSessionSidebar(['recency_skew_c', 'recency_skew_a'], { channel: 'web', state: 'all' });
    assert.deepEqual(list(false).slice(0, 5),
      ['recency_skew_c', 'recency_skew_a', 'recency_skew_e', 'recency_skew_d', 'recency_skew_b'],
      'rows with activity ahead of the clock outranked the drag');

    // Desktop and mobile use the same rank; mobile no longer freezes pins locally.
    const repo = path.resolve(__dirname, '..', '..');
    const read = (rel: string) => fs.readFileSync(path.join(repo, rel), 'utf-8');
    const mobile = read('web-ui/src/mobile/mobile-shell.js');
    assert.match(mobile, /function _drawerSessionRank\(session\)[\s\S]{0,400}Math\.max\(order, activity\)/);
    assert.match(mobile, /pinnedSessions\.sort\(function\(a, b\) \{[\s\S]{0,300}_drawerSessionRank\(b\) - _drawerSessionRank\(a\)/);
    assert.doesNotMatch(mobile, /_getManualPinnedOrder/);
    // Mobile: settled rows never render under Pinned, and settling drops the kept pinned row at once.
    assert.match(mobile, /var pinnedSessions = sessions\.filter\(function\(session\) \{[\s\S]{0,300}session\.settled === true/);
    assert.match(mobile, /await run\(pinned === true\);\s*markSettled\(\);/);
    assert.match(read('web-ui/src/legacy-desktop-bootstrap.js'), /function getSessionSortTime\(s\)[\s\S]{0,800}Math\.max\(sidebarOrder, activity\)/);
    assert.match(read('web-ui/src/pages/ChatPage.js'), /return Math\.max\(sidebarOrder, activity\);/);
    console.log('session sidebar recency regression: ok');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
