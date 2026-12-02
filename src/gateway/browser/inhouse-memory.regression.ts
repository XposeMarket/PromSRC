/**
 * Gateway side of the in-app browser memory guardrails and ad blocking:
 * settings file, the policy stamp attached to every desktop-app request, tab
 * notes reaching the agent, run-end tab cleanup, the asleep marker in tab
 * lists, and browser_session(action:"ad_blocking").
 * Run: npx tsx src/gateway/browser/inhouse-memory.regression.ts
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  inAppBrowserPolicyPayload,
  normalizeAdAllowSite,
  readInAppBrowserSettings,
  sanitizeInAppBrowserSettings,
  setAdsAllowedForSite,
  writeInAppBrowserSettings,
} from './inapp-browser-settings';
import { callInHouseBrowser, normalizeInHouseTabs, takeInHouseDialogNotes } from './inhouse';
import { closeInHouseTabsForFinishedRun } from './inhouse-run-end';
import { inHouseSessions } from './state';
import { formatInHouseTabs } from './selection';
import { describeInAppAdBlockingForAgent } from './inapp-browser-agent';
import { normalizeBrowserWrapperTool } from '../agents-runtime/wrapper-normalizers';
import { getBrowserToolDefinitions } from './definitions';

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inapp-browser-settings-'));
  const file = path.join(dir, 'inapp-browser.json');
  const server = http.createServer();
  try {
    // --- settings file ---------------------------------------------------------
    assert.deepEqual(readInAppBrowserSettings(file), { blockAds: true, adAllowSites: [], maxLiveTabsPerChat: 6 }, 'missing file = defaults');
    fs.writeFileSync(file, '{ broken');
    assert.equal(readInAppBrowserSettings(file).blockAds, true, 'broken file = defaults');
    const saved = writeInAppBrowserSettings({ blockAds: false, adAllowSites: ['https://www.CNN.com/x', 'cnn.com', 'nope!', 'news.site'], maxLiveTabsPerChat: 99, extra: 1 }, file);
    assert.deepEqual(saved, { blockAds: false, adAllowSites: ['cnn.com', 'news.site'], maxLiveTabsPerChat: 30 });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), saved, 'unknown keys are not stored');
    assert.deepEqual(writeInAppBrowserSettings({ maxLiveTabsPerChat: 4 }, file), { blockAds: false, adAllowSites: ['cnn.com', 'news.site'], maxLiveTabsPerChat: 4 }, 'a patch keeps the other keys');
    assert.equal(sanitizeInAppBrowserSettings({ maxLiveTabsPerChat: 0 }).maxLiveTabsPerChat, 6);
    assert.equal(sanitizeInAppBrowserSettings({ maxLiveTabsPerChat: -3 }).maxLiveTabsPerChat, 6);
    assert.equal(normalizeAdAllowSite('localhost'), 'localhost');
    assert.equal(normalizeAdAllowSite('intranet'), '');
    assert.deepEqual(setAdsAllowedForSite('https://www.foxnews.com', true, file).adAllowSites, ['cnn.com', 'foxnews.com', 'news.site']);
    assert.deepEqual(setAdsAllowedForSite('cnn.com', false, file).adAllowSites, ['foxnews.com', 'news.site']);
    assert.throws(() => setAdsAllowedForSite('???', true, file), /not a site name/);
    const a = inAppBrowserPolicyPayload({ blockAds: true, adAllowSites: [], maxLiveTabsPerChat: 6 });
    const b = inAppBrowserPolicyPayload({ blockAds: false, adAllowSites: [], maxLiveTabsPerChat: 6 });
    assert.match(a.stamp, /^[0-9a-f]{12}$/);
    assert.notEqual(a.stamp, b.stamp, 'the stamp changes with the settings');
    assert.equal(a.stamp, inAppBrowserPolicyPayload({ blockAds: true, adAllowSites: [], maxLiveTabsPerChat: 6 }).stamp, 'and is stable');

    // --- fake desktop-app RPC ---------------------------------------------------
    const requests: Array<{ route: string; body: any }> = [];
    let closeReply: any = { sessionId: 'x', closedTabs: 3, timestamp: 1 };
    server.on('request', (req, res) => {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const route = String(req.url || '').replace(/^\//, '');
        const body = raw ? JSON.parse(raw) : {};
        requests.push({ route, body });
        const reply = (result: any, extra: any = {}) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, result, ...extra })); };
        if (route === 'close') return reply(closeReply);
        if (route === 'memory' || route === 'policy') return reply({ awakeTabs: 5, asleepTabs: 2, adBlocking: { enabled: true, blockedRequests: 41 } });
        if (route === 'tabs') return reply({ tabs: [] }, { tabNotes: ['Put "Docs" to sleep (unused for a while). It reloads when selected or used.'] });
        return reply({});
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as any).port;
    process.env.PROMETHEUS_ELECTRON_BROWSER_RPC_URL = `http://127.0.0.1:${port}`;
    process.env.PROMETHEUS_ELECTRON_BROWSER_RPC_TOKEN = 'test-token';

    // Every request carries the current settings + stamp; protected routes and /policy do not nest it.
    await callInHouseBrowser('tabs', { sessionId: 'chat-1' });
    const tabsReq = requests.find((r) => r.route === 'tabs');
    assert.equal(tabsReq?.body?.policy?.stamp, inAppBrowserPolicyPayload().stamp, 'policy rides along');
    assert.equal(typeof tabsReq?.body?.policy?.blockAds, 'boolean');
    await callInHouseBrowser('protected-status', {});
    assert.equal(requests.find((r) => r.route === 'protected-status')?.body?.policy, undefined, 'protected routes stay minimal');
    // Tab notes (sleep / wake / tab limit) reach the agent with the dialog notes.
    assert.deepEqual(takeInHouseDialogNotes('chat-1'), ['NOTE: Put "Docs" to sleep (unused for a while). It reloads when selected or used.']);

    // --- run end ----------------------------------------------------------------
    assert.equal(await closeInHouseTabsForFinishedRun('background_never_used_browser'), null, 'no request for a run that never opened the browser');
    assert.equal(requests.filter((r) => r.route === 'close').length, 0);
    const seed = (sid: string) => inHouseSessions.set(sid, { sessionId: sid, profileId: 'main', url: '', title: '', activeTabId: '', tabs: [], lastSnapshot: '', lastSnapshotAt: 0, createdAt: 0, updatedAt: 0 });
    seed('background_run_1');
    assert.deepEqual(await closeInHouseTabsForFinishedRun('background_run_1'), { closedTabs: 3, keptPresented: false });
    const closeReq = requests.find((r) => r.route === 'close');
    assert.equal(closeReq?.body?.keepPresented, true, 'the tab on screen is kept');
    assert.equal(closeReq?.body?.sessionId, 'background_run_1');
    assert.equal(inHouseSessions.has('background_run_1'), false, 'session forgotten when nothing was kept');
    seed('task_run_2');
    closeReply = { sessionId: 'task_run_2', keptPresented: true, closedTabs: 2 };
    assert.deepEqual(await closeInHouseTabsForFinishedRun('task_run_2'), { closedTabs: 2, keptPresented: true });
    assert.equal(inHouseSessions.has('task_run_2'), true, 'session kept while its tab is on screen');

    // --- asleep tabs in lists ---------------------------------------------------
    const tabs = normalizeInHouseTabs([{ id: 't1', title: 'Docs', url: 'https://docs.test/', asleep: true }, { id: 't2', title: 'Mail', url: 'https://mail.test/', active: true }]);
    assert.equal(tabs[0].asleep, true);
    assert.equal(tabs[1].asleep, false);
    const listing = formatInHouseTabs({ sessionId: 's', profileId: 'main', url: '', title: '', activeTabId: 't2', tabs, lastSnapshot: '', lastSnapshotAt: 0, createdAt: 0, updatedAt: 0 });
    assert.match(listing, /\[0\] Docs https:\/\/docs\.test\/ \(asleep: reloads when selected\)/);
    assert.doesNotMatch(listing.split('\n')[2], /asleep/);

    // --- agent tool -------------------------------------------------------------
    assert.deepEqual(normalizeBrowserWrapperTool('browser_session', { action: 'ad_blocking', site: 'cnn.com', allow_ads: true }), { name: 'browser_ad_blocking', args: { site: 'cnn.com', allow_ads: true } });
    const session = getBrowserToolDefinitions().find((d: any) => d?.function?.name === 'browser_session');
    assert.ok(session.function.parameters.properties.action.enum.includes('ad_blocking'));
    assert.equal(session.function.parameters.properties.allow_ads.type, 'boolean');
    const status = await describeInAppAdBlockingForAgent({});
    assert.equal(status.error, false);
    assert.match(status.result, /Ad and tracker blocking: (on|off)/);
    assert.match(status.result, /Right now: 5 awake tabs, 2 asleep, 41 ad\/tracker requests blocked/);
    assert.match((await describeInAppAdBlockingForAgent({ site: 'cnn.com' })).result, /pass allow_ads:true/);
    assert.match((await describeInAppAdBlockingForAgent({ site: '!!', allow_ads: true })).result, /not a site name/);

    console.log('in-app browser memory + ad blocking gateway regression passed');
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
