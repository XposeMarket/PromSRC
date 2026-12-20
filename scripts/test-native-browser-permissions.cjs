'use strict';
// Pure-logic regression for in-app browser site permissions (runs in CI).
// The real-Chromium half is scripts/test-inapp-browser-permissions.mjs.
//   node scripts/test-native-browser-permissions.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const p = require(path.join(__dirname, '..', 'electron', 'native-browser-permissions.js'));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perm-unit-'));
const file = path.join(dir, 'inapp-site-permissions.json');
try {
  // --- classes ----------------------------------------------------------------
  for (const name of ['fullscreen', 'pointerLock', 'clipboard-sanitized-write', 'mediaKeySystem', 'storage-access', 'top-level-storage-access']) assert.equal(p.classifyNativePermission(name), 'allow', name);
  for (const name of ['hid', 'serial', 'usb', 'fileSystem', 'display-capture', 'sensors', 'unknown', '']) assert.equal(p.classifyNativePermission(name), 'deny', name || '(empty)');
  for (const name of ['media', 'geolocation', 'notifications', 'clipboard-read', 'midi', 'midiSysex', 'openExternal', 'idle-detection', 'window-management', 'some-new-permission']) assert.equal(p.classifyNativePermission(name), 'ask', name);
  assert.deepEqual(p.nativePermissionKinds('media', { mediaTypes: ['video'] }), ['camera']);
  assert.deepEqual(p.nativePermissionKinds('media', { mediaTypes: ['audio', 'video'] }), ['camera', 'microphone']);
  assert.deepEqual(p.nativePermissionKinds('media', {}), ['camera', 'microphone'], 'unknown media types ask for both');
  assert.deepEqual(p.nativePermissionKinds('openExternal', { externalURL: 'ms-msdt:/id x' }), ['openExternal:ms-msdt']);
  assert.equal(p.webOrigin('https://a.example/x?y'), 'https://a.example');
  for (const url of ['file:///c:/x', 'data:text/html,x', 'about:blank', 'chrome-error://x', 'junk']) assert.equal(p.webOrigin(url), '', url);
  assert.equal(p.describeNativePermissionRequest('https://meet.example', ['camera', 'microphone']), 'meet.example wants to use your camera and use your microphone');
  assert.equal(p.describeNativePermissionRequest('https://news.example', ['geolocation'], 'https://ads.example'), 'ads.example (embedded in news.example) wants to know your location');
  assert.equal(p.canRememberAllow(['camera'], ''), true);
  assert.equal(p.canRememberAllow(['camera'], 'https://ads.example'), false, 'never Always for a frame');
  assert.equal(p.canRememberAllow(['some-new-permission'], ''), false, 'never Always for an unlabeled kind');
  assert.equal(p.canRememberAllow(['openExternal:mailto'], ''), true);
  assert.equal(p.canRememberAllow(['openExternal:ms-msdt'], ''), false);

  // --- store ------------------------------------------------------------------
  fs.writeFileSync(file, '{ broken');
  let store = p.createSitePermissionStore(file);
  assert.deepEqual(store.list(), [], 'a broken file reads as empty');
  const moved = fs.readdirSync(dir).filter((n) => /^inapp-site-permissions\.json\.corrupt-\d+$/.test(n));
  assert.equal(moved.length, 1, 'a file that is not JSON is moved aside, not overwritten');
  assert.equal(fs.readFileSync(path.join(dir, moved[0]), 'utf8'), '{ broken');
  store.set('persist:main', 'https://meet.example', 'camera', 'allow');
  store.set('persist:main', 'https://meet.example', 'microphone', 'block');
  store.set('persist:main', '', 'camera', 'allow'); // ignored: no origin
  store.set('', 'https://x.example', 'camera', 'allow'); // ignored: no partition
  store.set('persist:main', 'https://x.example', 'camera', 'maybe'); // ignored
  store = p.createSitePermissionStore(file); // reread from disk
  assert.equal(store.get('persist:main', 'https://meet.example', 'camera'), 'allow');
  assert.equal(store.get('persist:other', 'https://meet.example', 'camera'), undefined, 'per profile');
  assert.deepEqual(store.list().map((e) => `${e.kind}:${e.decision}`), ['camera:allow', 'microphone:block']);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(saved.sites), ['persist:main|https://meet.example']);
  assert.equal(store.forget('persist:main', 'https://meet.example', 'camera'), 1);
  assert.equal(store.forget('persist:main', 'https://meet.example'), 1);
  assert.deepEqual(store.list(), []);
  // A read error other than "no file" never overwrites the real file.
  const unreadable = path.join(dir, 'unreadable.json');
  fs.mkdirSync(unreadable); // reading a directory fails with a non-ENOENT error
  const blocked = p.createSitePermissionStore(unreadable);
  blocked.set('persist:main', 'https://meet.example', 'camera', 'allow');
  assert.equal(blocked.get('persist:main', 'https://meet.example', 'camera'), undefined, 'nothing is remembered while unreadable');
  assert.ok(fs.statSync(unreadable).isDirectory(), 'the unreadable path was left alone');

  // --- broker -----------------------------------------------------------------
  const events = [];
  const broker = p.createNativePermissionBroker({ store, timeoutMs: 60_000, onChange: (e) => events.push(e.type) });
  const results = [];
  const cb = (tag) => (granted) => results.push(`${tag}:${granted}`);
  const base = { partition: 'persist:main', origin: 'https://meet.example', sessionId: 'chat-1', tabId: 't1' };
  const id1 = broker.request({ ...base, kinds: ['camera'] }, cb('a'));
  const id2 = broker.request({ ...base, kinds: ['camera'] }, cb('b'));
  assert.equal(id1, id2, 'a repeat shares the waiting request');
  assert.equal(broker.pendingForSession('chat-1').length, 1);
  assert.equal(broker.pendingForSession('chat-2').length, 0);
  const frameId = broker.request({ ...base, kinds: ['camera'], fromFrame: 'https://ads.example' }, cb('frame'));
  assert.notEqual(frameId, id1, 'a frame request is kept apart from the page');
  assert.equal(broker.all().find((r) => r.id === frameId).canAlways, false);
  broker.answer(frameId, 'allow-always');
  assert.equal(store.get('persist:main', 'https://meet.example', 'camera'), undefined, 'Always from a frame counts as this time only');
  assert.equal(broker.answer(id1, 'nonsense'), null);
  broker.answer(id1, 'allow-always');
  assert.deepEqual(results, ['frame:true', 'a:true', 'b:true']);
  assert.equal(store.get('persist:main', 'https://meet.example', 'camera'), 'allow');
  assert.equal(broker.request({ ...base, kinds: ['camera'] }, cb('c')), 'allow', 'remembered on screen');
  const hidden = broker.request({ ...base, kinds: ['camera'], onScreen: false, tabId: 't2' }, cb('hidden'));
  assert.equal(broker.all().find((r) => r.id === hidden)?.onScreen, false, 'a hidden tab is asked again for the camera');
  broker.dropTab('persist:main', 't2');
  assert.equal(results.at(-1), 'hidden:false', 'closing the tab denies');
  store.set('persist:main', 'https://meet.example', 'notifications', 'allow');
  assert.equal(broker.request({ ...base, kinds: ['notifications'], onScreen: false }, cb('n')), 'allow', 'not an on-screen-only kind');
  assert.equal(broker.request({ ...base, kinds: ['notifications'], fromFrame: 'https://ads.example' }, cb('fn')), 'deny', 'frames never get notifications');
  assert.equal(broker.request({ ...base, kinds: ['openExternal:mailto'], onScreen: false }, cb('ext')), 'deny', 'hidden tabs never open other apps');
  const ext = broker.request({ ...base, kinds: ['openExternal:ms-msdt'] }, cb('ms'));
  broker.answer(ext, 'allow-always');
  assert.equal(store.get('persist:main', 'https://meet.example', 'openExternal:ms-msdt'), undefined, 'unsafe app links are never remembered');
  const blk = broker.request({ ...base, kinds: ['geolocation'] }, cb('g'));
  broker.answer(blk, 'block');
  assert.equal(broker.request({ ...base, kinds: ['geolocation'], fromFrame: 'https://maps.example' }, cb('gf')), 'block', 'a blocked site stays blocked for its frames');

  // At most 3 waiting requests per tab: the 4th is denied at once and not stored.
  const capBroker = p.createNativePermissionBroker({ store, timeoutMs: 60_000 });
  const capResults = [];
  const capCb = (tag) => (granted) => capResults.push(`${tag}:${granted}`);
  const capTab = { partition: 'persist:main', origin: 'https://busy.example', tabId: 't9', sessionId: 'chat-1' };
  for (const kind of ['midi', 'clipboard-read', 'midiSysex']) capBroker.request({ ...capTab, kinds: [kind] }, capCb(kind));
  assert.equal(capBroker.request({ ...capTab, kinds: ['window-management'] }, capCb('fourth')), 'deny-cap', 'the 4th waiting request is denied at once');
  assert.deepEqual(capResults, ['fourth:false']);

  assert.equal(capBroker.pendingForTab('persist:main', 't9').length, 3, 'the denied request is not stored');
  // Frames of different origins wait apart; two asks from the same frame origin share one waiting request.
  const frameA = capBroker.request({ ...capTab, tabId: 't10', kinds: ['camera'], fromFrame: 'https://a-frame.example' }, capCb('fa'));
  const frameB = capBroker.request({ ...capTab, tabId: 't10', kinds: ['camera'], fromFrame: 'https://b-frame.example' }, capCb('fb'));
  const frameA2 = capBroker.request({ ...capTab, tabId: 't10', kinds: ['camera'], fromFrame: 'https://a-frame.example' }, capCb('fa2'));
  assert.notEqual(frameA, frameB, 'frames of different origins wait apart');
  assert.equal(frameA2, frameA, 'two asks from the same frame origin share one waiting request');
  assert.equal(capBroker.pendingForTab('persist:main', 't10').length, 2);

  capBroker.dropTab('persist:main', 't9');
  capBroker.dropTab('persist:main', 't10');
  assert.equal(capBroker.all().length, 0, 'closing the tabs ends every waiting request');

  // Frames hold at most 2 of the 3 slots, so the page always keeps one.
  const slotBroker = p.createNativePermissionBroker({ store, timeoutMs: 60_000 });
  const slot = { partition: 'persist:main', origin: 'https://slot.example', tabId: 't20', sessionId: 'chat-1' };
  const slotResults = [];
  const slotCb = (tag) => (granted) => slotResults.push(`${tag}:${granted}`);
  assert.notEqual(slotBroker.request({ ...slot, kinds: ['midi'], fromFrame: 'https://f1.example' }, slotCb('f1')), 'deny-cap');
  assert.notEqual(slotBroker.request({ ...slot, kinds: ['midi'], fromFrame: 'https://f2.example' }, slotCb('f2')), 'deny-cap');
  assert.equal(slotBroker.request({ ...slot, kinds: ['midi'], fromFrame: 'https://f3.example' }, slotCb('f3')), 'deny-cap', 'a third frame request is denied at once');
  assert.deepEqual(slotResults, ['f3:false']);
  const pageSlot = slotBroker.request({ ...slot, kinds: ['clipboard-read'] }, slotCb('page'));
  assert.notEqual(pageSlot, 'deny-cap', 'the page still gets a waiting request');
  assert.equal(slotBroker.pendingForTab('persist:main', 't20').length, 3);
  assert.equal(slotBroker.request({ ...slot, kinds: ['geolocation'] }, slotCb('extra')), 'deny-cap', 'the tab is full');
  slotBroker.dropTab('persist:main', 't20');

  // A child frame with a non-web URL (data:, about:srcdoc, blob:) is still a frame:
  // never the page's remembered allow, never notifications.
  const opaque = { partition: 'persist:main', origin: 'https://meet.example', tabId: 't30', sessionId: 'chat-1' };
  const opaqueResults = [];
  const opaqueCb = (tag) => (granted) => opaqueResults.push(`${tag}:${granted}`);
  const opaqueId = broker.request({ ...opaque, kinds: ['camera'], fromFrame: 'an embedded frame' }, opaqueCb('op'));
  assert.notEqual(opaqueId, 'allow', 'a remembered allow never applies to an embedded frame');
  assert.equal(broker.all().find((r) => r.id === opaqueId).canAlways, false);
  assert.equal(broker.request({ ...opaque, kinds: ['notifications'], fromFrame: 'an embedded frame' }, opaqueCb('on')), 'deny', 'frames are denied notifications');
  broker.answer(opaqueId, 'allow-always');
  assert.equal(store.get('persist:main', 'an embedded frame', 'camera'), undefined, 'an embedded frame is never stored as a site');
  broker.dropTab('persist:main', 't30');
  assert.deepEqual(opaqueResults, ['on:false', 'op:true'], 'the denied ask resolves at once; the answered one resolves on Allow');


  // Timeout denies.
  const quick = p.createNativePermissionBroker({ store, timeoutMs: 30 });
  let timedOut = null;
  quick.request({ ...base, kinds: ['midi'] }, (g) => { timedOut = g; });
  setTimeout(() => {
    assert.equal(timedOut, false, 'no answer = denied');
    // --- checks ---------------------------------------------------------------
    const check = (permission, extra = {}) => p.decideNativePermissionCheck({ store, partition: 'persist:main', origin: 'https://meet.example', permission, ...extra });
    assert.equal(check('fullscreen'), true);
    assert.equal(check('display-capture'), false);
    assert.equal(check('media', { mediaType: 'video' }), true, 'remembered camera, on screen');
    assert.equal(check('media', { mediaType: 'video', onScreen: false }), false, 'not for a hidden tab');
    assert.equal(check('media', { mediaType: 'audio' }), false);
    assert.equal(check('geolocation'), false, 'blocked');
    assert.equal(check('clipboard-read'), false, 'never asked = no');
    assert.equal(p.decideNativePermissionCheck({ store, partition: 'persist:main', origin: '', permission: 'notifications' }), false);
    // A cross-site frame never reads the page's remembered allow (notifications is allowed for meet.example).
    assert.equal(check('notifications'), true, 'the page itself reads its remembered allow');
    assert.equal(check('notifications', { requestingOrigin: 'https://meet.example' }), true, 'same-origin frames behave as today');
    assert.equal(check('notifications', { requestingOrigin: 'https://ads.example' }), false, 'a cross-site frame is refused');
    assert.equal(check('fullscreen', { requestingOrigin: 'https://ads.example' }), true, 'always-allowed kinds stay allowed for frames');
    console.log('native browser site permission checks passed');
    fs.rmSync(dir, { recursive: true, force: true });
  }, 80);
} catch (error) {
  fs.rmSync(dir, { recursive: true, force: true });
  throw error;
}
