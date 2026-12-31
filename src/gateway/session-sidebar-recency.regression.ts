import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readPageSource } from '../../scripts/lib/page-source.cjs';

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
    const some = sessionApi.listSessionSummaries({ scope: 'all', state: 'all', limit: 1, only: new Set(['recency_plain_old', 'recency_pin_old', 'gone']) });
    assert.deepEqual([some.sessions.map((session) => session.id), some.total, some.hasMore], [['recency_plain_old'], 2, true], 'a list of some chats counted others');
    const find = (only: string[]) => sessionApi.searchSessionSummaries('hello', { scope: 'all', state: 'all', only: new Set(only) }).map((session) => session.id);
    assert.deepEqual([find(['recency_pin_new']), find([])], [['recency_pin_new'], []], 'a search in some chats found others');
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
    // Checkouts may carry CRLF (Windows autocrlf); normalize before extraction so the
    // '\n}\n' terminator search works on either ending.
    const normalizeEol = (src: string) => src.replace(/\r\n?/g, '\n');
    const mobileSrcRaw = fs.readFileSync(path.join(repoRoot, 'web-ui/src/mobile/mobile-shell.js'), 'utf-8');
    const catalogSrcRaw = fs.readFileSync(path.join(repoRoot, 'web-ui/src/mobile/mobile-gateway-catalog.js'), 'utf-8');
    const mobileSrc = normalizeEol(mobileSrcRaw);
    const catalogSrc = normalizeEol(catalogSrcRaw);
    const extractFn = (rawSrc: string, header: string) => {
      const src = normalizeEol(rawSrc);
      const start = src.indexOf(header);
      assert.ok(start >= 0, `missing ${header}`);
      const end = src.indexOf('\n}\n', start);
      assert.ok(end > start, `unterminated ${header}`);
      return src.slice(start, end + 2);
    };
    // Both line endings must extract the identical function.
    const toLf = (src: string) => normalizeEol(src);
    const toCrlf = (src: string) => normalizeEol(src).replace(/\n/g, '\r\n');
    for (const [src, header] of [[mobileSrcRaw, 'async function _persistDrawerSessionOrder('], [catalogSrcRaw, 'export function parseTargetNamespacedId(']] as const) {
      const lf = extractFn(toLf(src), header);
      assert.ok(!lf.includes('\r'), `${header} extraction kept a CR`);
      assert.equal(extractFn(toCrlf(src), header), lf, `${header} extracted differently from a CRLF checkout`);
    }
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
    const posts: Array<{ gateway: string; path: string; method: string; body: any }> = [];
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
      async (p: string, o: any) => { posts.push({ gateway: '', path: p, method: o.method, body: JSON.parse(o.body) }); },
      (id: string) => ({ id, execution: { enabled: true } }),
      async (target: any, p: string, o: any) => { posts.push({ gateway: target.id, path: p, method: o.method, body: JSON.parse(o.body) }); },
    ) as (kind: string, ids: string[]) => Promise<void>;
    const draggedIds = ['mreq_plain_a', 'mreq_plain_c', 'mreq_plain_b'];
    await persist('sessions', draggedIds);
    assert.equal(posts.length, 1, 'regular drag sent an unexpected request set');
    assert.deepEqual(posts[0].body.sessionIds, draggedIds, 'regular drag POST must carry only the dragged section ids');
    assert.deepEqual(posts[0], {
      gateway: '', path: '/api/sessions/reorder', method: 'POST',
      body: { sessionIds: draggedIds, channel: 'mobile', state: 'all' },
    }, 'regular drag request was not the complete POST /api/sessions/reorder body');
    for (const id of pinnedBefore) assert.ok(!posts[0].body.sessionIds.includes(id), `regular drag POST included untouched pin ${id}`);
    assert.deepEqual(pageState.sessions.map((s) => s.id), draggedIds, 'regular drag no longer reorders the page state');
    // Replay the captured body exactly as the real POST /api/sessions/reorder route parses it
    // (channel validated against its list, state collapsed to settled|all). Pin that parsing
    // to the route source so the replay cannot drift from the server.
    const routeSrc = normalizeEol(fs.readFileSync(path.join(repoRoot, 'src/gateway/routes/chat/sessions.ts'), 'utf-8'));
    const routeStart = routeSrc.indexOf("router.post('/api/sessions/reorder', (req, res) => {");
    assert.ok(routeStart >= 0, 'missing POST /api/sessions/reorder route');
    const route = routeSrc.slice(routeStart, routeSrc.indexOf('\n});\n', routeStart));
    assert.match(route, /const requestedChannel = String\(req\.body\?\.channel \|\| 'web'\)\.trim\(\);/);
    assert.match(route, /const validChannels = \[[^\]]*'mobile'[^\]]*\];/);
    assert.match(route, /reorderSessionSidebar\(\s*Array\.isArray\(req\.body\?\.sessionIds\) \? req\.body\.sessionIds : \[\],\s*\{\s*channel: requestedChannel as any,\s*state: req\.body\?\.state === 'settled' \? 'settled' : 'all',/);
    const validChannels = JSON.parse(route.match(/const validChannels = (\[[^\]]*\]);/)![1].replace(/'/g, '"')) as string[];
    const replayReorder = (body: any) => {
      const requestedChannel = String(body?.channel || 'web').trim();
      assert.ok(validChannels.includes(requestedChannel), `server would reject channel ${requestedChannel}`);
      return sessionApi.reorderSessionSidebar(Array.isArray(body?.sessionIds) ? body.sessionIds : [], {
        channel: requestedChannel as any, state: body?.state === 'settled' ? 'settled' : 'all',
      });
    };
    const ordered = replayReorder(posts[0].body);
    assert.ok(draggedIds.every((id) => ordered.some((s: any) => s.id === id)), 'server did not apply the mobile-channel drag');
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
    assert.deepEqual(posts, [
      { gateway: 'gw1', path: '/api/sessions/reorder', method: 'POST', body: { sessionIds: ['remote_b', 'remote_a'], channel: 'mobile', state: 'all' } },
      { gateway: '', path: '/api/sessions/reorder', method: 'POST', body: { sessionIds: ['mreq_plain_a'], channel: 'mobile', state: 'all' } },
    ], 'regular drag was not grouped per gateway');

    // Desktop and mobile use the same rank; mobile no longer freezes pins locally.
    const repo = path.resolve(__dirname, '..', '..');
    const read = (rel: string) => readPageSource(path.join(repo, rel));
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
    // Desktop: activity and drag ranks share the millisecond*1000 clock, and the newer one wins.
    const desktop = read('web-ui/src/legacy-desktop-bootstrap.js');
    const desktopFn = (name: string) => desktop.match(new RegExp(`function ${name}\\([^)]*\\)\\s*\\{[\\s\\S]*?\\n\\}`))?.[0] || assert.fail(`${name} not found`);
    const desktopRows: any[] = [{ id: 'a' }, { id: 'b' }];
    const { sortTime, setOrder } = new Function('window', '_settledSessions', 'getSessionLastMessageAt',
      `${desktopFn('getSessionSortTime')}\n${desktopFn('setLocalSidebarOrder')}\nreturn { sortTime: getSessionSortTime, setOrder: setLocalSidebarOrder };`,
    )({ chatSessions: desktopRows }, [], (s: any) => s.at || 0);
    assert.equal(sortTime({ at: 10 }), 10_000, 'an unranked chat sorts by its activity on the rank clock');
    assert.equal(sortTime({ at: 10, sidebarOrder: 5_000 }), 10_000, 'newer activity beats an older drag');
    assert.equal(sortTime({ at: 10, sidebarOrder: 50_000 }), 50_000, 'a newer drag holds');
    const draggedAt = Date.now();
    setOrder(['b', 'a']);
    assert.ok(sortTime(desktopRows[1]) > sortTime(desktopRows[0]), 'the dragged order holds');
    for (const row of desktopRows) assert.ok(row.sidebarOrder >= draggedAt * 1000 && row.sidebarOrder < (Date.now() + 1000) * 1000, 'a drag rank uses the same clock');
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
