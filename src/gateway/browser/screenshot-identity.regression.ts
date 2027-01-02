/** Offline gateway exercise: a status frame must never stand in for a failed tool. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

async function run(root: string) {
  Object.assign(process.env, {
    PROMETHEUS_DATA_DIR: root, PROMETHEUS_APP_DATA_DIR: root,
    PROMETHEUS_RUNTIME_DIR: path.join(root, 'runtime'), PROMETHEUS_WORKSPACE_DIR: root,
    PROMETHEUS_ELECTRON_BROWSER_RPC_URL: 'http://mock.invalid', PROMETHEUS_ELECTRON_BROWSER_RPC_TOKEN: 'test',
    PROMETHEUS_DESKTOP_ACTIVITY: '0',
  });
  const sid = 'screenshot-test';
  let url = 'https://example.invalid/form'; // Both tabs have the same URL.
  let tab = 'A';
  let calls = 0;
  const inputs: any[] = [];
  const image = (marker: string) => ({ base64: Buffer.from(marker).toString('base64'), url, profile: 'main',
    width: 1600, height: 1200, viewportWidth: 800, viewportHeight: 600, cueDoc: '10:1' });
  let capture: () => Promise<any> = async () => image('A-only');
  globalThis.fetch = async (input, init) => {
    const body = JSON.parse(String(init?.body));
    const ok = (result: unknown) => Response.json({ ok: true, result });
    switch (String(input)) {
      case 'http://mock.invalid/screenshot': {
        calls++;
        const reply = await capture();
        return reply.error ? Response.json(reply, { status: 500 }) : ok(reply);
      }
      case 'http://mock.invalid/state': return ok({ sessionId: sid, attached: true, activeTabId: tab, url, profile: 'main' });
      case 'http://mock.invalid/snapshot': return ok({ tabId: tab, url, elements: [], framesScanned: 0, viewportWidth: 800, viewportHeight: 600 });
      case 'http://mock.invalid/capabilities': return ok({});
      case 'http://mock.invalid/input': inputs.push(body); return ok({ ok: true });
      case 'http://mock.invalid/navigate': return ok({});
      default: throw new Error(`Unexpected RPC ${input}`);
    }
  };

  const state = require('./state') as typeof import('./state');
  const browser = require('../browser-tools') as typeof import('../browser-tools');
  const { callInHouseBrowser } = require('./inhouse') as typeof import('./inhouse');
  const { upsertInHouseSession } = require('./inhouse-sessions') as typeof import('./inhouse-sessions');
  const { handleBrowserDesktopTool } = require('../agents-runtime/handlers/browser-desktop') as typeof import('../agents-runtime/handlers/browser-desktop');
  const { takeBrowserObservationScreenshot: observe } = require('../chat/browser-screenshot') as typeof import('../chat/browser-screenshot');
  const { buildVisionScreenshotMessage } = require('../chat/chat-helpers') as typeof import('../chat/chat-helpers');
  const voice = require('../routes/chat/voice/decision') as typeof import('../routes/chat/voice/decision');
  const tool = 'browser_vision_screenshot';
  const status: string[] = [];
  const screenshot = (save_path?: string) => handleBrowserDesktopTool({
    sessionId: sid, name: tool, args: { save_path }, workspacePath: root, deps: {},
    broadcastBrowserStatus: async (_, options) => {
      assert.ok(options?.captureId);
      status.push(state.getLastBrowserScreenshot(sid, options.captureId)!.base64);
    },
    maybeBroadcastBrowserStatus: async () => {},
  });
  state.inHouseSessions.set(sid, { sessionId: sid, profileId: 'main', activeTabId: tab, url, title: '', tabs: [],
    lastSnapshot: '', lastSnapshotAt: 0, createdAt: 1, updatedAt: 1 });
  function select(id: string) {
    tab = id;
    upsertInHouseSession(sid, { activeTabId: id, url });
  }
  const fresh = browser.browserVisionScreenshot;
  assert.equal((await fresh(sid))?.base64, image('A-only').base64, 'snapshot status populated A');
  select('B');
  capture = async () => ({ error: 'surface_not_rendered' });
  const failed = await screenshot('failed.png');
  assert.equal(failed.error, true);
  assert.match(failed.result, /surface_not_rendered/);
  const afterFailure = calls;
  assert.equal(await observe(sid, tool, failed, fresh), null);
  assert.equal(calls, afterFailure, 'observation must not retry the failed tool');
  assert.equal(state.getLastBrowserScreenshot(sid), null);
  assert.equal(fs.existsSync(path.join(root, 'failed.png')), false);
  assert.deepEqual(status, []);
  assert.match(await browser.browserVisionClick(sid, 50, 60), /^ERROR: .*stale/);
  assert.match(await browser.browserVisionType(sid, 50, 60, 'hi'), /^ERROR: .*stale/);
  assert.deepEqual(inputs, []);

  // Even a late same-URL response cannot overwrite a newer capture or authorize its own delivery.
  select('A');
  let finish!: (value: unknown) => void;
  capture = () => new Promise(resolve => { finish = resolve; });
  const late = fresh(sid);
  select('B');
  capture = async () => image('B-only');
  const beforeSave = calls;
  const good = await screenshot('good.png');
  assert.equal(good.error, false, good.result);
  assert.equal(calls, beforeSave + 1, 'saving the native viewport must not recapture');
  assert.equal(fs.readFileSync(path.join(root, 'good.png'), 'utf8'), 'B-only');
  assert.deepEqual(status, [image('B-only').base64]);
  finish(image('A-late'));
  await assert.rejects(late, /changed|superseded/);
  assert.equal(await observe(sid, tool, failed, fresh), null, 'a failure cannot borrow another success');
  assert.equal(await observe(sid, tool, {}, fresh), null, 'no handle, no frame');
  assert.equal(await observe('another-session', tool, good, fresh), null);
  const delivered = await observe(sid, tool, good, fresh);
  assert.ok(delivered);
  assert.equal(delivered.base64, image('B-only').base64);
  assert.equal(buildVisionScreenshotMessage(sid, delivered, false), null, 'preview available without vision');
  const message = buildVisionScreenshotMessage(sid, delivered, true);
  assert.ok(JSON.stringify(message).includes(image('B-only').base64));
  assert.equal(await observe(sid, tool, good, fresh), null, 'delivery is one-shot');
  assert.match(await browser.browserVisionClick(sid, 50, 60, 'left', { observe: 'none' }), /^Vision-clicked/);
  assert.deepEqual(inputs.map(({ tabId, x, y }) => [tabId, x, y]), [['B', 25, 30]], 'scale survives delivery');
  tab = 'A'; // Electron switched, but the gateway still has B selected.
  assert.match(await browser.browserVisionClick(sid, 50, 60), /^ERROR: .*stale/);
  assert.equal(inputs.length, 1, 'no dispatch against an unreported tab change');
  tab = 'B';

  const first = await screenshot();
  const second = await screenshot();
  assert.equal(await observe(sid, tool, first, fresh), null, 'same-tab requests are not interchangeable');
  assert.equal(await observe(sid, 'browser_click', {}, async () => null), null);
  assert.equal(await observe(sid, 'browser_click', {}, async () => { throw new Error('failed'); }), null);
  assert.ok(await observe(sid, tool, second, fresh), 'unrelated failures cannot consume the matching frame');
  assert.ok(await observe(sid, 'browser_click', { error: true }, fresh), 'automatic fresh previews still work');

  const preview = await fresh(sid);
  const voiceTool = 'voice_browser_screenshot';
  voice.broadcastVoiceScreenshotPreview(sid, 'browser', voiceTool, preview);
  assert.ok(voice.takeLastVoiceScreenshotPreview(sid, voiceTool)?.dataUrl.endsWith(image('B-only').base64));
  voice.broadcastVoiceScreenshotPreview(sid, 'browser', voiceTool, preview);
  capture = async () => ({ ...image('empty'), base64: '' });
  await assert.rejects(fresh(sid), /empty image/);
  assert.equal(voice.takeLastVoiceScreenshotPreview(sid, voiceTool), null, 'failed same-tool call cannot return a staged voice preview');
  assert.equal(state.getLastBrowserScreenshot(sid), null, 'failed same-tab capture clears pixels');
  capture = async () => ({ ...image('navigating'), cueDoc: null });
  await assert.rejects(fresh(sid), /changed/);
  capture = async () => image('B');
  tab = 'A'; // Native switch not yet reported to the gateway.
  await assert.rejects(fresh(sid), /changed/);
  tab = 'B';
  await fresh(sid);
  select('A'); select('B');
  assert.equal(state.getLastBrowserScreenshot(sid), null, 'A/B/A cannot revive a frame');
  // A page that changes its own address while the agent waits is still the same tab.
  const old = await fresh(sid);
  url = 'https://example.invalid/done';
  // The picture itself has to name its tab: the live tab can have changed back since, also to one with the same address.
  for (const from of [{ tabId: 'A' }, {}]) {
    capture = async () => ({ ...image('A-same-url'), ...from });
    await assert.rejects(fresh(sid), /changed/);
    assert.match(await browser.browserVisionClick(sid, 50, 60), /^ERROR: .*stale/);
  }
  const shell = fs.readFileSync(path.join(process.cwd(), 'electron', 'main.js'), 'utf8').replace(/\r/g, '').split('async function screenshotNativeBrowserSurface')[1].split('\n}\n')[0];
  assert.equal(shell.match(/tabId: meta\.tabId/g)?.length, shell.match(/cueDoc:sameDoc\(\)/g)?.length, 'a picture from the desktop app does not name its tab');
  capture = async () => ({ ...image('B-moved'), tabId: 'B' });
  const moved = await fresh(sid);
  assert.equal(moved?.base64, image('B-moved').base64, 'the first screenshot after the page moved failed');
  assert.equal(state.getLastBrowserScreenshot(sid, old!.captureId), null, 'a frame of the old page is still usable');
  const sent = inputs.length;
  assert.match(await browser.browserVisionClick(sid, 50, 60, 'left', { observe: 'none' }), /^Vision-clicked/);
  assert.equal(inputs.length, sent + 1);
  // Another tab, or a page that moved on since the picture, is not followed.
  tab = 'A';
  url = 'https://example.invalid/other-tab';
  capture = async () => ({ ...image('A'), tabId: 'A' });
  await assert.rejects(fresh(sid), /changed/);
  assert.deepEqual([state.inHouseSessions.get(sid)!.activeTabId, state.inHouseSessions.get(sid)!.url], ['B', 'https://example.invalid/done']);
  tab = 'B';
  capture = async () => { const taken = { ...image('B-before'), tabId: 'B' }; url = 'https://example.invalid/later'; return taken; };
  await assert.rejects(fresh(sid), /changed/);
  capture = async () => ({ ...image('B'), tabId: 'B' });
  await fresh(sid);
  await callInHouseBrowser('navigate', { sessionId: sid, action: 'reload' });
  assert.equal(state.getLastBrowserScreenshot(sid), null, 'same-URL reload invalidates the document');
  console.log('PASS browser screenshot identity: failure, delayed reply, delivery, save, input and navigation');
}

const root = fs.mkdtempSync(path.join(process.cwd(), '.browser-screenshot-'));
const originalFetch = globalThis.fetch;
run(root).catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  globalThis.fetch = originalFetch;
  // Page history is still written when the process ends. Added last, so this runs after that.
  process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));
});
