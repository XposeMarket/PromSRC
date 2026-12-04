import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {
  clearChromeSigninSyncCache,
  googleAccountsFromEmails,
  listChromeAccounts,
  maybeAutoSyncChromeSignins,
  parseGoogleListAccounts,
  readChromeSigninGrant,
  setChromeSigninGrant,
  summarizeChromeSites,
  syncDomainsFor,
  type ChromeSigninSyncDeps,
} from './chrome-signin-sync';

async function main() {
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-signin-sync-'));
try {
  // Google ListAccounts: XSSI prefix stripped, duplicates collapsed, signedIn from index 5.
  const raw = ")]}'\n" + JSON.stringify([
    [["Alice Example", "alice@example.com", null, null, null, 1]],
    [["Bob", "bob@example.com", null, null, null, 0]],
    [["Alice Example", "ALICE@example.com", null, null, null, 1]],
  ]);
  const accounts = parseGoogleListAccounts(raw);
  assert.deepEqual(accounts.map(a => a.email), ['alice@example.com', 'bob@example.com']);
  assert.equal(accounts[0].name, 'Alice Example');
  assert.equal(accounts[0].signedIn, true);
  assert.equal(accounts[1].signedIn, false);
  assert.deepEqual(parseGoogleListAccounts('not json'), []);
  assert.deepEqual(parseGoogleListAccounts(''), []);

  // Cookie counts group by registrable domain; leading dots are ignored.
  const sites = summarizeChromeSites([
    { domain: '.mail.google.com', count: 2 },
    { domain: 'google.com', count: 3 },
    { domain: 'example.co.uk', count: 4 },
    { domain: '', count: 9 },
  ]);
  assert.deepEqual(sites[0], { site: 'google.com', cookies: 5 });
  assert.ok(sites.some(s => s.site === 'example.co.uk' && s.cookies === 4));
  assert.equal(sites.some(s => s.site === ''), false);

  // Only syncable http(s) public hosts produce domains; the registrable domain comes first.
  assert.equal(syncDomainsFor('https://mail.google.com/inbox')[0], 'google.com');
  assert.ok(syncDomainsFor('https://mail.google.com/inbox').length <= 20);
  assert.deepEqual(syncDomainsFor('http://localhost:3000/'), []);
  assert.deepEqual(syncDomainsFor('http://127.0.0.1/'), []);
  assert.deepEqual(syncDomainsFor('file:///etc/hosts'), []);
  assert.deepEqual(syncDomainsFor('not a url'), []);

  // Grant file round-trip; a missing or broken file means off.
  const grantFile = path.join(dir, 'chrome-signin-sync.json');
  assert.equal(readChromeSigninGrant(grantFile).enabled, false);
  setChromeSigninGrant(true, grantFile, Date.UTC(2026, 9, 20));
  assert.equal(readChromeSigninGrant(grantFile).enabled, true);
  assert.equal(readChromeSigninGrant(grantFile).grantedAt, '2026-10-20T00:00:00.000Z');
  setChromeSigninGrant(false, grantFile);
  assert.equal(readChromeSigninGrant(grantFile).enabled, false);
  fs.writeFileSync(grantFile, '{broken');
  assert.equal(readChromeSigninGrant(grantFile).enabled, false);

  // Auto-sync decisions with injected deps. Each scenario uses its own profile id.
  const now = Date.UTC(2026, 9, 20, 12, 0, 0);
  // Fake opaque markers only: no real profile, tab or cookie data.
  const FAKE_TARGET = { profileId: 'fake-profile-marker', tabId: 'fake-tab-marker' };
  const makeDeps = (over: Partial<ChromeSigninSyncDeps> = {}) => {
    const calls = { requestCookies: 0, importCookies: 0, reload: 0 };
    const deps: ChromeSigninSyncDeps = {
      getGrant: () => ({ enabled: true }),
      isPaired: () => true,
      waitForPeer: async () => true,
      requestRelay: async () => null,
      requestCookies: async () => { calls.requestCookies++; return [{ name: 'sid', domain: '.google.com' }]; },
      importCookies: async () => { calls.importCookies++; return 3; },
      reload: async () => { calls.reload++; },
      now: () => now,
      ...over,
    };
    return { deps, calls };
  };
  const input = { sessionId: 's1', profileId: 'p-disabled', url: 'https://mail.google.com/' };

  let off = makeDeps({ getGrant: () => ({ enabled: false }) });
  let r = await maybeAutoSyncChromeSignins(off.deps, input);
  assert.equal(r.synced, false);
  assert.equal(r.reason, 'disabled');
  assert.equal(off.calls.requestCookies, 0, 'disabled grant must not request cookies');

  const on = makeDeps();
  const onInput = { sessionId: 's2', profileId: 'p-enabled', url: 'https://mail.google.com/', openedTarget: { ...FAKE_TARGET } };
  r = await maybeAutoSyncChromeSignins(on.deps, onInput);
  assert.deepEqual({ synced: r.synced, imported: r.imported, domain: r.domain }, { synced: true, imported: 3, domain: 'google.com' });
  assert.equal(on.calls.reload, 1, 'imported cookies reload the page once');
  r = await maybeAutoSyncChromeSignins(on.deps, onInput);
  assert.equal(r.reason, 'cached', 'second open inside the TTL must not sync again');
  assert.equal(on.calls.requestCookies, 1);

  const unpaired = makeDeps({ isPaired: () => false, waitForPeer: async () => false });
  r = await maybeAutoSyncChromeSignins(unpaired.deps, { ...onInput, profileId: 'p-unpaired' });
  assert.equal(r.reason, 'chrome-not-paired');
  assert.equal(unpaired.calls.requestCookies, 0);

  const failing = makeDeps({ requestCookies: async () => { throw new Error('relay down'); } });
  r = await maybeAutoSyncChromeSignins(failing.deps, { ...onInput, profileId: 'p-failing' });
  assert.equal(r.synced, false, 'auto-sync failure must not throw into the browser-open path');
  assert.equal(r.reason, 'relay down');

  // Agent inventory: emails and site counts only, never cookie names or values.
  const inv = makeDeps({
    requestRelay: async (method: string) => {
      if (method === 'google.accounts') return { raw: raw };
      if (method === 'cookies.sites') return [{ domain: '.github.com', count: 7 }];
      return null;
    },
  });
  const inventory = await listChromeAccounts(inv.deps);
  assert.equal(inventory.paired, true);
  assert.deepEqual(inventory.accounts.map(a => a.email), ['alice@example.com', 'bob@example.com']);
  assert.deepEqual(inventory.sites, [{ site: 'github.com', cookies: 7 }]);
  assert.equal(JSON.stringify(inventory).includes('sid'), false);

  // Unpaired Chrome: the second open inside the backoff must not wait again.
  let waits = 0;
  const backoff = makeDeps({ isPaired: () => false, waitForPeer: async () => { waits++; return false; } });
  await maybeAutoSyncChromeSignins(backoff.deps, { ...onInput, profileId: 'p-backoff-1' });
  r = await maybeAutoSyncChromeSignins(backoff.deps, { ...onInput, profileId: 'p-backoff-2' });
  assert.equal(r.reason, 'chrome-not-paired');
  assert.equal(waits, 1, 'unpaired backoff must skip the 3s wait on the next open');
  clearChromeSigninSyncCache();
  const paired = makeDeps();
  r = await maybeAutoSyncChromeSignins(paired.deps, { ...onInput, profileId: 'p-backoff-3' });
  assert.equal(r.synced, true, 'clearing the cache resets the unpaired backoff');

  // Old extension worker: the agent gets the reload instruction, not "none detected".
  const stale = makeDeps({ requestRelay: async (method: string) => { throw new Error(`Unsupported Personal Chrome relay method: ${method}`); } });
  const staleInv = await listChromeAccounts(stale.deps);
  assert.equal(staleInv.paired, true);
  assert.match(String(staleInv.reason), /chrome:\/\/extensions/);

  // 1.4.1+ extension returns { emails } from Google's account switcher (ListAccounts now 400/403s).
  assert.deepEqual(googleAccountsFromEmails(['A@x.com', 'a@x.com', 'not-an-email', 'b@y.org']).map(a => a.email), ['a@x.com', 'b@y.org']);
  assert.deepEqual(googleAccountsFromEmails(undefined), []);
  const modern = makeDeps({});
  modern.deps.requestRelay = async (method: string) => {
    if (method === 'google.accounts') return { emails: ['one@gmail.com', 'two@gmail.com'], status: 200 };
    if (method === 'cookies.sites') return [{ domain: 'stripe.com', count: 3 }];
    return null;
  };
  const modernInv = await listChromeAccounts(modern.deps);
  assert.deepEqual(modernInv.accounts.map(a => a.email), ['one@gmail.com', 'two@gmail.com']);
  assert.equal(modernInv.reason, undefined);
  // A 1.4.0 extension returns a rejected ListAccounts body: ask for a reload instead of "no accounts".
  const oldBody = makeDeps({});
  oldBody.deps.requestRelay = async (method: string) => method === 'google.accounts' ? { raw: '<html>Error 400</html>' } : [];
  const oldInv = await listChromeAccounts(oldBody.deps);
  assert.equal(oldInv.accounts.length, 0);
  assert.match(String(oldInv.reason), /chrome:\/\/extensions/);

  const notPaired = makeDeps({ isPaired: () => false, waitForPeer: async () => false });
  const missing = await listChromeAccounts(notPaired.deps);
  assert.deepEqual({ paired: missing.paired, reason: missing.reason }, { paired: false, reason: 'chrome-not-paired' });

  // Target identity: only the open-returned target is accepted; an unknown one stops before any relay request or write.
  for (const openedTarget of [null, undefined, { profileId: '', tabId: 'fake-tab-marker' }, { profileId: 'fake-profile-marker', tabId: '' }]) {
    const noTarget = makeDeps();
    r = await maybeAutoSyncChromeSignins(noTarget.deps, { ...onInput, profileId: 'p-no-target', openedTarget: openedTarget as any });
    assert.equal(r.reason, 'target-unknown');
    assert.deepEqual([noTarget.calls.requestCookies, noTarget.calls.importCookies, noTarget.calls.reload], [0, 0, 0]);
  }

  // The observed target is the one handed to the write and to the reload.
  const seen: any[] = [];
  const withTarget = makeDeps({
    importCookies: async (_sid: string, _cookies: any[], target: any) => { seen.push(['import', target]); return 2; },
    reload: async (_sid: string, target: any) => { seen.push(['reload', target]); },
  });
  r = await maybeAutoSyncChromeSignins(withTarget.deps, { ...onInput, profileId: 'p-target' });
  assert.equal(r.synced, true);
  assert.deepEqual(seen, [['import', FAKE_TARGET], ['reload', FAKE_TARGET]]);

  // Grant turned off then on while cookies are in flight: revoked before any write, not cached.
  const offOnFile = path.join(dir, 'chrome-signin-sync-offon.json');
  const offOn = makeDeps({
    requestCookies: async () => {
      setChromeSigninGrant(false, offOnFile);
      setChromeSigninGrant(true, offOnFile, now);
      return [{ name: 'sid', domain: '.google.com' }];
    },
  });
  r = await maybeAutoSyncChromeSignins(offOn.deps, { ...onInput, profileId: 'p-offon' });
  assert.deepEqual({ synced: r.synced, reason: r.reason, imported: r.imported }, { synced: false, reason: 'revoked', imported: 0 });
  assert.deepEqual([offOn.calls.importCookies, offOn.calls.reload], [0, 0]);
  const offOnRetry = makeDeps();
  r = await maybeAutoSyncChromeSignins(offOnRetry.deps, { ...onInput, profileId: 'p-offon' });
  assert.equal(r.synced, true, 'a revoked transfer must not be stamped as cached');

  // Grant disabled while waiting for the Chrome peer: no cookie request at all.
  let granted = true;
  const disabledInWait = makeDeps({
    getGrant: () => ({ enabled: granted }),
    isPaired: () => false,
    waitForPeer: async () => { granted = false; return true; },
  });
  r = await maybeAutoSyncChromeSignins(disabledInWait.deps, { ...onInput, profileId: 'p-wait-revoke' });
  assert.equal(r.reason, 'revoked');
  assert.equal(disabledInWait.calls.requestCookies, 0);

  // Grant turned off during the write call: the copy is not stamped cached and does not reload.
  const offAtWrite = makeDeps({
    importCookies: async () => { setChromeSigninGrant(false, offOnFile); return 2; },
  });
  r = await maybeAutoSyncChromeSignins(offAtWrite.deps, { ...onInput, profileId: 'p-offwrite' });
  assert.equal(r.reason, 'revoked');
  assert.equal(offAtWrite.calls.reload, 0);
  assert.equal((await maybeAutoSyncChromeSignins(makeDeps().deps, { ...onInput, profileId: 'p-offwrite' })).synced, true);

  // Electron rejects a changed tab/profile before writing: the error surfaces, nothing is cached.
  const mismatch = makeDeps({ importCookies: async () => { throw new Error('Browser tab changed; refusing to act on a different tab.'); } });
  r = await maybeAutoSyncChromeSignins(mismatch.deps, { ...onInput, profileId: 'p-mismatch' });
  assert.equal(r.synced, false);
  assert.match(String(r.reason), /tab changed/);
  assert.equal((await maybeAutoSyncChromeSignins(makeDeps().deps, { ...onInput, profileId: 'p-mismatch' })).synced, true);

  // Empty cookie list: no write and no reload.
  const empty = makeDeps({ requestCookies: async () => [] });
  r = await maybeAutoSyncChromeSignins(empty.deps, { ...onInput, profileId: 'p-empty' });
  assert.equal(r.imported, 0);
  assert.deepEqual([empty.calls.importCookies, empty.calls.reload], [0, 0]);
  assert.equal(r.synced, false);
  assert.equal((await maybeAutoSyncChromeSignins(makeDeps().deps, { ...onInput, profileId: 'p-empty' })).synced, true);

  // Relay returned cookies but Electron wrote none: not reported as synced, not cached, no reload.
  const nothingWritten = makeDeps({ importCookies: async () => 0 });
  r = await maybeAutoSyncChromeSignins(nothingWritten.deps, { ...onInput, profileId: 'p-nothing-written' });
  assert.deepEqual({ synced: r.synced, reason: r.reason, imported: r.imported }, { synced: false, reason: 'no-cookies-written', imported: 0 });
  assert.equal(nothingWritten.calls.reload, 0);
  assert.equal((await maybeAutoSyncChromeSignins(makeDeps().deps, { ...onInput, profileId: 'p-nothing-written' })).synced, true, 'a write that wrote nothing must not be cached');

  // Electron guard source check: the identity check comes before any write or reload,
  // and never goes through the view resolver (which can open or activate a tab).
  const main = fs.readFileSync(path.resolve(process.cwd(), 'electron', 'main.js'), 'utf8');
  const slice = (head: string, stop: string) => {
    const a = main.indexOf(head);
    const b = main.indexOf(stop, a + head.length);
    assert.ok(a > 0 && b > a, `${head} not found`);
    return main.slice(a, b);
  };
  const helper = slice('function assertNativeTargetIdentity(', 'function requireNativeViewForSession(');
  assert.equal(/ensureNativeBrowserView|requireNativeViewForSession/.test(helper), false, 'identity check must not open or activate views');
  const importBody = slice('async function importCookiesNativeBrowserSurface(', 'async function screenshotNativeBrowserSurface(');
  assert.equal(importBody.includes('requireNativeViewForSession('), false);
  assert.ok(importBody.indexOf('assertNativeTargetIdentity(') > 0);
  assert.ok(importBody.indexOf('assertNativeTargetIdentity(') < importBody.indexOf('ses.cookies.set('), 'identity check must precede the first cookie write');
  const navBody = slice('async function navigateNativeBrowserSurface(', 'function listNativeBrowserTabs(');
  assert.ok(navBody.indexOf('assertNativeTargetIdentity(') > 0);
  assert.ok(navBody.indexOf('assertNativeTargetIdentity(') < navBody.indexOf('requireNativeViewForSession('), 'expected-target check must precede view resolution');

  // Source-order checks for the gateway call sites.
  const chromeSrc = fs.readFileSync(path.resolve(process.cwd(), 'src', 'gateway', 'browser', 'chrome-signin-sync.ts'), 'utf8');
  assert.equal(chromeSrc.includes('deps.captureTarget'), false, 'auto-sync binds the open-returned target, not a later tab read');
  const inhouseSrc = fs.readFileSync(path.resolve(process.cwd(), 'src', 'gateway', 'browser', 'inhouse-actions.ts'), 'utf8');
  assert.ok(inhouseSrc.includes("openedTarget: { profileId: String(state.profile || ''), tabId: String(state.activeTabId || '') }"), 'auto-sync passes the open-returned target');
  const explicit = inhouseSrc.slice(inhouseSrc.indexOf('export async function browserLoginImportFromChrome('), inhouseSrc.indexOf('export function browserLoginChromePaired('));
  const capIdx = explicit.indexOf('captureInHouseWriteTarget(resolved)');
  assert.ok(capIdx > 0 && capIdx < explicit.indexOf('relay.waitForPeer('), 'explicit import captures the target before waiting for the Chrome peer');
  assert.ok(capIdx < explicit.indexOf("relay.request('cookies.forDomains'"), 'explicit import captures before any cookie request');

  // Behavioural Electron guard checks. The real helpers are copied out of electron/main.js by
  // name and run in a vm against fake views, fake cookie stores and fake profile fixtures.
  // Nothing is opened; no real profile, tab or cookie is touched.
  const extractFn = (name: string): string => {
    const head = new RegExp(`(^|\\n)(async )?function ${name}\\(`).exec(main);
    assert.ok(head, `${name} not found in electron/main.js`);
    const start = head.index + head[1].length;
    let p = main.indexOf('(', start);
    let depth = 0;
    for (; p < main.length; p++) {
      if (main[p] === '(') depth++;
      else if (main[p] === ')' && --depth === 0) break;
    }
    let j = main.indexOf('{', p);
    depth = 0;
    for (; j < main.length; j++) {
      const c = main[j];
      if (c === '/' && main[j + 1] === '/') { j = main.indexOf('\n', j) - 1; continue; }
      if (c === "'" || c === '"' || c === '`') {
        for (j++; j < main.length && main[j] !== c; j++) if (main[j] === '\\') j++;
        continue;
      }
      if (c === '{') depth++;
      else if (c === '}' && --depth === 0) break;
    }
    return main.slice(start, j + 1);
  };
  const noWake = /const NATIVE_RPC_NO_WAKE = new Set\(\[[\s\S]*?\]\);/.exec(main);
  assert.ok(noWake, 'NATIVE_RPC_NO_WAKE not found');
  const guardSource = [noWake[0], ...[
    'slugifyNativeProfile', 'partitionForNativeProfile', 'nativeProfileFromPartition', 'nativeImportedProfileId',
    'resolveNativeProfileDescriptor', 'resolveNativePartition', 'nativeSessionKey', 'getNativeTabRegistry', 'nativeTabKey',
    'nativeViewMeta', 'getNativeViewByPartition', 'assertNativeTargetIdentity', 'requireNativeViewForSession',
    'importCookiesNativeBrowserSurface', 'navigateNativeBrowserSurface', 'listNativeBrowserTabs', 'wakeNativeTabForRequest',
  ].map(extractFn)].join('\n');
  const FAKE_PARTITION = 'persist:prometheus-inhouse-fake-profile';
  const FAKE_SID = 'fake-session';
  const makeEnv = () => {
    const calls = { ensure: [] as any[], writes: [] as string[], flushes: 0, onWrite: null as null | ((n: number) => void) };
    const ctx: any = vm.createContext({
      console,
      NATIVE_BROWSER_DEFAULT_PROFILE: 'main',
      USER_DATA_DIR: 'fake-user-data',
      nativeBrowserViews: new Map(),
      nativeBrowserSessionPartitions: new Map(),
      nativeBrowserSessionTabs: new Map(),
      nativeBrowserProfileSessions: new Map(),
      nativeBrowserSleepingTabs: new Set(),
      presentedNativePartition: '',
      presentedNativeTabId: '',
      getImportedChromeProfile: (_dir: string, id: string) => (id === 'imported-ok' ? { id, name: 'Fake', importedPath: '/fake/imported' } : null),
      path: { resolve: (p: string) => p },
      session: { fromPath: (p: string) => ({ fakePath: p }) },
      nativeTabsForSession: () => [],
      normalizeBrowserUrlForLoad: (u: string) => u,
      nativeLoadBudgetMs: () => 1000,
      loadNativeUrlWithBudget: async () => ({ note: '' }),
      presentNativeView: () => {},
      emitNativeSessionState: (_s: string, _v: any, _p: string, extra: any) => ({ ok: true, ...extra }),
      // Stand-in for the resolver that may open or create a view. Every call is recorded.
      ensureNativeBrowserView: (s: string, _profileId: string, tabId: string, opts: any) => {
        calls.ensure.push({ s, tabId, replaceUrl: !!opts?.replaceUrl });
        const partition = ctx.resolveNativePartition(s, '');
        return { view: ctx.getNativeViewByPartition(partition, tabId), partition, tabId };
      },
    });
    vm.runInContext(guardSource, ctx);
    const makeView = (tabId: string) => {
      const reloads = { n: 0 };
      const wc: any = {
        isDestroyed: () => false,
        getURL: () => 'https://fake.example/',
        getTitle: () => '',
        canGoBack: () => false,
        canGoForward: () => false,
        reload: () => { reloads.n++; },
        session: { cookies: {
          set: async (d: any) => { calls.writes.push(d.name); calls.onWrite?.(calls.writes.length); },
          flushStore: async () => { calls.flushes++; },
        } },
      };
      const view: any = { webContents: wc, reloads };
      const meta = ctx.nativeViewMeta(view);
      meta.partition = FAKE_PARTITION;
      meta.tabId = tabId;
      ctx.nativeBrowserViews.set(`${FAKE_PARTITION}::${tabId}`, view);
      return view;
    };
    const seed = (active = 'fake-tab-a') => {
      ctx.nativeBrowserSessionPartitions.set(FAKE_SID, FAKE_PARTITION);
      ctx.nativeBrowserSessionTabs.set(ctx.nativeSessionKey(FAKE_SID, FAKE_PARTITION), { sessionId: FAKE_SID, partition: FAKE_PARTITION, tabIds: ['fake-tab-a', 'fake-tab-b'], activeTabId: active });
      return { a: makeView('fake-tab-a'), b: makeView('fake-tab-b') };
    };
    const setActive = (tabId: string) => { ctx.nativeBrowserSessionTabs.get(ctx.nativeSessionKey(FAKE_SID, FAKE_PARTITION)).activeTabId = tabId; };
    return { ctx, calls, seed, setActive };
  };
  const twoCookies = [{ name: 'fake-a', domain: '.fake.example' }, { name: 'fake-b', domain: '.fake.example' }];
  const expected = { profileId: 'fake-profile', tabId: 'fake-tab-a', expectedProfileId: 'fake-profile', expectedTabId: 'fake-tab-a' };

  // 1. An explicit imported profile that cannot be resolved fails closed; nothing falls through to another store.
  {
    const { ctx } = makeEnv();
    assert.throws(() => ctx.resolveNativeProfileDescriptor('imported-missing'), /refusing to open a different profile/);
    assert.throws(() => ctx.resolveNativeProfileDescriptor('imported:missing'), /refusing to open a different profile/);
    assert.throws(() => ctx.resolveNativeProfileDescriptor('imported:'), /refusing to open a different profile/);
    assert.throws(() => ctx.resolveNativePartition('', 'imported-missing'), /refusing to open a different profile/);
    assert.equal(ctx.resolveNativeProfileDescriptor('imported-ok').key, 'imported:imported-ok');
    assert.equal(ctx.resolveNativeProfileDescriptor('fake-profile').key, FAKE_PARTITION);
  }

  // A completed open reports the loaded view even when another tab became active during load.
  {
    const env = makeEnv();
    const { a } = env.seed('fake-tab-b');
    Object.assign(env.ctx, { refreshNativeViewMeta: () => ({ tabId: 'fake-tab-a', url: 'https://a.invalid/' }) });
    vm.runInContext([extractFn('nativeProfileDisplayLabel'), extractFn('nativeSessionStatePayload')].join('\n'), env.ctx);
    const state = env.ctx.nativeSessionStatePayload(FAKE_SID, a, FAKE_PARTITION);
    assert.deepEqual([state.activeTabId, state.url], ['fake-tab-a', 'https://a.invalid/']);
  }

  // 2. Identity check: rejects unknown, changed and missing targets; never resolves or opens a view.
  {
    const env = makeEnv();
    const { a } = env.seed();
    assert.throws(() => env.ctx.assertNativeTargetIdentity(FAKE_SID, {}), /identity is unknown/);
    assert.throws(() => env.ctx.assertNativeTargetIdentity(FAKE_SID, { profileId: 'fake-profile' }), /identity is unknown/);
    assert.throws(() => env.ctx.assertNativeTargetIdentity(FAKE_SID, { profileId: 'other-profile', tabId: 'fake-tab-a' }), /refusing/);
    assert.throws(() => env.ctx.assertNativeTargetIdentity(FAKE_SID, { profileId: 'fake-profile', tabId: 'fake-tab-b' }), /tab changed/);
    assert.throws(() => env.ctx.assertNativeTargetIdentity('unknown-session', expected), /refusing/);
    assert.equal(env.ctx.assertNativeTargetIdentity(FAKE_SID, expected).view, a);
    env.ctx.nativeBrowserViews.delete(`${FAKE_PARTITION}::fake-tab-a`);
    assert.throws(() => env.ctx.assertNativeTargetIdentity(FAKE_SID, expected), /not available/);
    assert.equal(env.calls.ensure.length, 0, 'identity check never resolves or opens a view');
  }

  // 3. Cookie writes: empty list touches nothing; a changed tab is refused before the next write; flush always runs.
  {
    const empty = makeEnv();
    empty.seed('fake-tab-b');
    const none = await empty.ctx.importCookiesNativeBrowserSurface({ sessionId: FAKE_SID, cookies: [], expectedProfileId: 'other', expectedTabId: 'x' });
    assert.equal(none.imported, 0);
    assert.deepEqual([empty.calls.writes.length, empty.calls.flushes, empty.calls.ensure.length], [0, 0, 0]);

    const ok = makeEnv();
    ok.seed();
    const done = await ok.ctx.importCookiesNativeBrowserSurface({ sessionId: FAKE_SID, cookies: twoCookies, ...expected, expectedProfileId: 'fake-profile' });
    assert.equal(done.imported, 2);
    assert.deepEqual([ok.calls.writes, ok.calls.flushes, ok.calls.ensure.length], [['fake-a', 'fake-b'], 1, 0]);

    const revoked = makeEnv();
    revoked.seed();
    Object.assign(revoked.ctx, { fs, path, RUNTIME_STATE_DIR: dir });
    const token = setChromeSigninGrant(true, grantFile).token;
    revoked.calls.onWrite = () => { setChromeSigninGrant(false, grantFile); setChromeSigninGrant(true, grantFile); };
    await assert.rejects(revoked.ctx.importCookiesNativeBrowserSurface({ sessionId: FAKE_SID, cookies: twoCookies, ...expected, grantToken: token }), /Consent revoked after 1/);
    assert.deepEqual(revoked.calls.writes, ['fake-a']);

    const switched = makeEnv();
    switched.seed();
    switched.calls.onWrite = (n) => { if (n === 1) switched.setActive('fake-tab-b'); };
    await assert.rejects(() => switched.ctx.importCookiesNativeBrowserSurface({ sessionId: FAKE_SID, cookies: twoCookies, ...expected, expectedProfileId: 'fake-profile' }), /tab changed/);
    assert.deepEqual([switched.calls.writes, switched.calls.flushes], [['fake-a'], 1]);

    const wrongFromStart = makeEnv();
    wrongFromStart.seed('fake-tab-b');
    await assert.rejects(() => wrongFromStart.ctx.importCookiesNativeBrowserSurface({ sessionId: FAKE_SID, cookies: twoCookies, ...expected, expectedProfileId: 'fake-profile' }), /tab changed/);
    assert.deepEqual([wrongFromStart.calls.writes.length, wrongFromStart.calls.flushes], [0, 0]);
    await assert.rejects(() => wrongFromStart.ctx.importCookiesNativeBrowserSurface({ sessionId: FAKE_SID, cookies: twoCookies }), /identity is unknown/);
    assert.equal(wrongFromStart.calls.writes.length, 0);
  }

  // 4. Guarded reload: a newly selected tab is never reloaded; the observed tab is reloaded only when still active.
  {
    const env = makeEnv();
    const { a, b } = env.seed('fake-tab-b');
    await assert.rejects(() => env.ctx.navigateNativeBrowserSurface({ action: 'reload', sessionId: FAKE_SID, ...expected, expectedProfileId: 'fake-profile' }), /tab changed/);
    assert.deepEqual([a.reloads.n, b.reloads.n, env.calls.ensure.length], [0, 0, 0]);
    env.setActive('fake-tab-a');
    await env.ctx.navigateNativeBrowserSurface({ action: 'reload', sessionId: FAKE_SID, ...expected, expectedProfileId: 'fake-profile' });
    assert.deepEqual([a.reloads.n, b.reloads.n], [1, 0]);
  }

  // 5. Wake: guarded navigate, cookie import and tabs never wake or replace a sleeping tab; unguarded open still does.
  {
    const env = makeEnv();
    env.seed();
    env.ctx.nativeBrowserViews.delete(`${FAKE_PARTITION}::fake-tab-a`);
    env.ctx.nativeBrowserSleepingTabs.add(env.ctx.nativeTabKey(FAKE_PARTITION, 'fake-tab-a'));
    await env.ctx.wakeNativeTabForRequest('/navigate', { action: 'reload', sessionId: FAKE_SID, ...expected, expectedProfileId: 'fake-profile' });
    await env.ctx.wakeNativeTabForRequest('/import-cookies', { sessionId: FAKE_SID, cookies: [] });
    await env.ctx.wakeNativeTabForRequest('/tabs', { sessionId: FAKE_SID });
    assert.equal(env.calls.ensure.length, 0, 'guarded navigate, import and tabs never wake a sleeping tab');
    await env.ctx.wakeNativeTabForRequest('/navigate', { action: 'open', url: 'https://fake.example/', sessionId: FAKE_SID });
    assert.deepEqual(env.calls.ensure.map((c: any) => c.replaceUrl), [true], 'unguarded open keeps the existing wake');
  }

  // 6. Tabs read never creates a session registry or a view.
  {
    const env = makeEnv();
    const tabsBefore = env.ctx.nativeBrowserSessionTabs.size;
    const listed = env.ctx.listNativeBrowserTabs({ sessionId: 'fake-unknown-session' });
    assert.equal(listed.activeTabId, '');
    assert.deepEqual([env.ctx.nativeBrowserSessionTabs.size, env.ctx.nativeBrowserViews.size, env.calls.ensure.length], [tabsBefore, 0, 0]);
  }

  console.log('chrome-signin-sync regression passed');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
}

main().catch(err => { console.error(err); process.exit(1); });
