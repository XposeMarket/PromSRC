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

    // A drag writes only the index. After the transcripts leave the cache, settle/unsettle
    // rehydrates from disk; the stale transcript order must not overwrite the drag.
    sessionApi.reorderSessionSidebar(['recency_pin_new', 'recency_pin_old'], { channel: 'web', state: 'all' });
    assert.deepEqual(activePinned(), ['recency_pin_new', 'recency_pin_old']);
    sessionApi.evictSessionFromCache('recency_pin_new');
    sessionApi.evictSessionFromCache('recency_pin_old');
    sessionApi.settleSession('recency_pin_new', true);
    sessionApi.unsettleSession('recency_pin_new');
    assert.deepEqual(activePinned(), ['recency_pin_new', 'recency_pin_old'], 'a cache-cold settle/unsettle restored the stale transcript order');
    sessionApi.evictSessionFromCache('recency_pin_new');
    assert.equal(sessionApi.getSession('recency_pin_new').sidebarOrder,
      (sessionApi.listSessionSummaries({ channel: 'web', scope: 'all', state: 'all', limit: 50, offset: 0 } as any) as any)
        .sessions.find((s: any) => s.id === 'recency_pin_new').sidebarOrder,
      'cold hydration preferred the transcript order over the index');

    // An unrelated row a minute ahead of the clock must not lift dragged rows with it:
    // that froze them above every later message. The next genuine message still rises.
    const futureAt = Date.now() + 60_000;
    sessionApi.addMessage('recency_future', { role: 'user', content: 'bad clock', timestamp: futureAt });
    sessionApi.flushSession('recency_future');
    sessionApi.evictSessionFromCache('recency_future');
    sessionApi.evictSessionFromCache('recency_pin_old');
    const syncRead = fs.readFileSync;
    const reads: string[] = [];
    (fs as any).readFileSync = function (file: any, ...rest: any[]) {
      reads.push(path.basename(String(file)));
      return (syncRead as any).call(fs, file, ...rest);
    };
    try {
      sessionApi.reorderSessionSidebar(['recency_plain_new', 'recency_plain_old'], { channel: 'web', state: 'all' });
    } finally {
      (fs as any).readFileSync = syncRead;
    }
    assert.deepEqual(reads.filter((file) => /^recency_(future|pin_old|pin_new)\.json$/.test(file)), [], 'reorder read unrelated transcripts');
    const rows = (sessionApi.listSessionSummaries({ channel: 'web', scope: 'all', state: 'all', limit: 50, offset: 0 } as any) as any).sessions;
    const dragged = rows.find((s: any) => s.id === 'recency_plain_new');
    assert.ok(Number(dragged.sidebarOrder) < futureAt * 1000, 'an unrelated future row poisoned the drag rank');
    assert.ok(Number(dragged.sidebarOrder) < (Date.now() + 1) * 1000, 'the drag rank was lifted past the clock by an unmoved row');
    assert.deepEqual(list(false).slice(0, 3), ['recency_future', 'recency_plain_new', 'recency_plain_old']);
    await say('recency_pin_old', 'genuine message after the drag');
    assert.deepEqual(list(false).slice(0, 4), ['recency_future', 'recency_pin_old', 'recency_plain_new', 'recency_plain_old'],
      'the next genuine message did not rise above dragged rows');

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
    assert.deepEqual(list(false).filter((id) => id !== 'recency_future').slice(0, 5),
      ['recency_skew_c', 'recency_skew_a', 'recency_skew_e', 'recency_skew_d', 'recency_skew_b'],
      'rows with activity ahead of the clock outranked the drag');

    // Mobile regular drag, actual request: run the real _persistDrawerSessionOrder and replay its
    // POST on the server. An untouched pin with activity 60 s ahead used to ride along in the body;
    // the server treats every posted id as moved, so the dragged rows were lifted past that pin's
    // future activity and froze above every later message.
    const repoRoot = path.resolve(__dirname, '..', '..');
    const mobileSrc = fs.readFileSync(path.join(repoRoot, 'web-ui/src/mobile/mobile-shell.js'), 'utf-8');
    const catalogSrc = fs.readFileSync(path.join(repoRoot, 'web-ui/src/mobile/mobile-gateway-catalog.js'), 'utf-8');
    const extractFn = (src: string, header: string) => {
      const start = src.indexOf(header);
      assert.ok(start >= 0, `missing ${header}`);
      const end = src.indexOf('\n}\n', start);
      assert.ok(end > start, `unterminated ${header}`);
      return src.slice(start, end + 2);
    };
    const parseTargetNamespacedId = new Function(
      `${extractFn(catalogSrc, 'export function parseTargetNamespacedId(').replace(/^export /, '')}\nreturn parseTargetNamespacedId;`,
    )();
    const mreqFutureAt = Date.now() + 60_000;
    for (const id of ['mreq_pin_a', 'mreq_pin_b', 'mreq_plain_a', 'mreq_plain_b', 'mreq_plain_c']) await say(id, `hello ${id}`);
    sessionApi.addMessage('mreq_pin_future', { role: 'user', content: 'pin clock ahead', timestamp: mreqFutureAt });
    sessionApi.flushSession('mreq_pin_future');
    for (const id of ['mreq_pin_a', 'mreq_pin_b', 'mreq_pin_future']) sessionApi.setSessionPinned(id, true);
    const mreqPinned = () => list(true).filter((id) => id.startsWith('mreq_'));
    const pinnedBefore = mreqPinned();
    assert.deepEqual(pinnedBefore, ['mreq_pin_future', 'mreq_pin_b', 'mreq_pin_a']);
    const summaries = () => (sessionApi.listSessionSummaries({ channel: 'web', scope: 'all', state: 'all', limit: 100, offset: 0 } as any) as any).sessions as any[];
    const pinnedRows = summaries().filter((s) => pinnedBefore.includes(s.id)).map((s) => ({ ...s }));
    const pageState = { sessions: ['mreq_plain_c', 'mreq_plain_b', 'mreq_plain_a'].map((id) => ({ id })) };
    const posts: Array<{ gateway: string; path: string; body: any }> = [];
    const persist = new Function(
      'PM_PINNED_MANUAL_ORDER_KEY', 'localStorage', '_drawerPinnedSessions', '_drawerSessionPaging', '_drawerSessionRank',
      '_sortSessionsByIds', '_drawerPageStateFor', 'parseTargetNamespacedId', 'mobileGatewayFetch', 'getGateway', 'gatewayFetchJson',
      `${extractFn(mobileSrc, 'async function _persistDrawerSessionOrder(')}\nreturn _persistDrawerSessionOrder;`,
    )(
      'pm-pinned-order', { removeItem() {} }, pinnedRows, { all: { sessions: [] }, settled: { sessions: [] } },
      () => Date.now() * 1000,
      (rows: any[], ids: string[]) => {
        const byId = new Map(rows.map((s) => [String(s?.id || ''), s]));
        const placed = new Set(ids);
        return [...ids.map((id) => byId.get(id)).filter(Boolean), ...rows.filter((s) => !placed.has(String(s?.id || '')))];
      },
      () => pageState, parseTargetNamespacedId,
      async (p: string, o: any) => { posts.push({ gateway: '', path: p, body: JSON.parse(o.body) }); },
      (id: string) => ({ id, execution: { enabled: true } }),
      async (target: any, p: string, o: any) => { posts.push({ gateway: target.id, path: p, body: JSON.parse(o.body) }); },
    ) as (kind: string, ids: string[]) => Promise<void>;
    const draggedIds = ['mreq_plain_a', 'mreq_plain_c', 'mreq_plain_b'];
    await persist('sessions', draggedIds);
    assert.deepEqual(posts.map((post) => post.path), ['/api/sessions/reorder'], 'regular drag sent an unexpected request set');
    assert.deepEqual(posts[0].body.sessionIds, draggedIds, 'regular drag POST must carry only the dragged section ids');
    for (const id of pinnedBefore) assert.ok(!posts[0].body.sessionIds.includes(id), `regular drag POST included untouched pin ${id}`);
    assert.deepEqual(pageState.sessions.map((s) => s.id), draggedIds, 'regular drag no longer reorders the page state');
    // Replay the exact body on the server.
    sessionApi.reorderSessionSidebar(posts[0].body.sessionIds, { channel: 'web', state: posts[0].body.state });
    const afterDrag = summaries();
    for (const id of draggedIds) {
      const row = afterDrag.find((s) => s.id === id);
      assert.ok(Number(row.sidebarOrder) < mreqFutureAt * 1000, `dragged ${id} was lifted to the untouched pin's future activity`);
    }
    assert.deepEqual(mreqPinned(), pinnedBefore, 'a regular drag changed the pinned order');
    assert.deepEqual(list(false).filter((id) => draggedIds.includes(id)), draggedIds, 'the regular drag order did not stick');
    await say('mreq_plain_b', 'genuine message after the mobile drag');
    assert.deepEqual(list(false).filter((id) => draggedIds.includes(id)), ['mreq_plain_b', 'mreq_plain_a', 'mreq_plain_c'],
      'the next genuine message did not rise above the dragged rows');
    assert.deepEqual(mreqPinned(), pinnedBefore, 'pinned order changed after the next message');
    // Per gateway: remote ids group to their own gateway without the local pins.
    posts.length = 0;
    await persist('sessions', ['gw1::remote_b', 'mreq_plain_a', 'gw1::remote_a']);
    assert.deepEqual(posts.map((post) => [post.gateway, post.body.sessionIds]),
      [['gw1', ['remote_b', 'remote_a']], ['', ['mreq_plain_a']]], 'regular drag was not grouped per gateway');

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
    // Settled view: no active pins (the sheet would offer Unsettle on them).
    assert.match(mobile, /function _renderDrawerPinnedSessions\([^)]*\) \{[\s\S]{0,400}if \(_drawerSessionView === 'settled'\) \{ pinnedEl\.innerHTML = ''; return; \}/);
    // A pinned drag ranks the page copies too (the pinned render prefers them).
    assert.match(mobile, /async function _persistDrawerSessionOrder[\s\S]{0,900}_drawerSessionPaging\?\.all\?\.sessions[\s\S]{0,900}copies\.forEach\(\(s\) => \{ s\.sidebarOrder = rank\.get/);
    // The list normalizer keeps the server rank.
    assert.match(read('web-ui/src/mobile/mobile-api.js'), /function _normalizeSessionSummary\(s\) \{[\s\S]{0,1200}sidebarOrder: s\?\.sidebarOrder != null/);
    assert.match(read('web-ui/src/legacy-desktop-bootstrap.js'), /function getSessionSortTime\(s\)[\s\S]{0,800}Math\.max\(sidebarOrder, activity\)/);
    assert.match(read('web-ui/src/pages/ChatPage.js'), /return Math\.max\(sidebarOrder, activity\);/);
    console.log('session sidebar recency regression: ok');
  } finally {
    // Async transcript-audit writes can still land in the temp root. Cleanup is best
    // effort so a racing write can neither fail a passing run nor mask a real assertion.
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
