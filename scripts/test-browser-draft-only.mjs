// Draft-only contract for browserFill: a rich composer fill must stay a fill.
// Run: node --import tsx scripts/test-browser-draft-only.mjs
//
// Uses an isolated in-memory Chromium context (no persistent profile) on a local
// inert fixture. Every network request is aborted. The Post-style buttons only
// count clicks and never submit; the ordinary button is checked for actionability
// but is never clicked here, so a separate authorized click stays the caller's call.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

// Product modules load through require, not ESM import: under `node --import tsx` a .mjs entry
// gets a second instance of browser/state.ts, so a session registered here is invisible to
// browserFill. require shares one module cache with browser-tools, so the map is the same one.
const require = createRequire(import.meta.url);
// Isolate product state from the real app before any product module loads.
const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-draft-'));
process.env.PROMETHEUS_DATA_DIR = path.join(isolatedRoot, 'data');
process.env.PROMETHEUS_WORKSPACE_DIR = path.join(isolatedRoot, 'workspace');
const { browserFill } = require('../src/gateway/browser-tools.ts');
const { sessions } = require('../src/gateway/browser/state.ts');
const { resolveSessionId } = require('../src/gateway/browser/extraction.ts');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sessionId = `browser-draft-only-${process.pid}`;
const draft = 'Draft line for review only, not submitted';

const FIXTURE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Draft-only fixture</title></head>
<body>
  <main>
    <div id="composer" contenteditable="true" role="textbox" aria-label="Draft composer"></div>
    <button type="button" id="inert-post-inline" data-testid="tweetButtonInline" aria-label="Post">Post</button>
    <button type="button" id="inert-post-modal" data-testid="tweetButton" aria-label="Post">Post</button>
    <button type="button" id="ordinary-action">Save draft</button>
  </main>
  <script>
    window.__clicks = { postInline: 0, postModal: 0, ordinary: 0 };
    document.getElementById('inert-post-inline').addEventListener('click', () => { window.__clicks.postInline++; });
    document.getElementById('inert-post-modal').addEventListener('click', () => { window.__clicks.postModal++; });
    document.getElementById('ordinary-action').addEventListener('click', () => { window.__clicks.ordinary++; });
  </script>
</body></html>`;

// The implicit submit block is gone from the product source. These strings only ever came from that block.
const source = fs.readFileSync(path.join(root, 'src', 'gateway', 'browser-tools.ts'), 'utf8');
assert.ok(!source.includes('Auto-clicked Post button'), 'implicit Post auto-click log must be removed');
assert.ok(!source.includes('Tweet has been posted successfully'), 'implicit posted claim must be removed');

const browser = await chromium.launch({ headless: true });
const key = resolveSessionId(sessionId);
try {
  for (const observe of ['none', 'snapshot']) {
    // Fresh in-memory context per mode: no cookies, storage, or persistent profile carried between runs.
    const context = await browser.newContext({ viewport: { width: 900, height: 700 } });
    await context.route('**/*', (route) => route.abort());
    const page = await context.newPage();
    await page.setContent(FIXTURE, { waitUntil: 'load' });
    const urlBefore = page.url();
    sessions.set(key, { id: key, sessionId: key, page, context, browser, url: urlBefore, createdAt: Date.now() });

    const result = await browserFill(sessionId, { selector: '#composer' }, draft, { observe });

    // Wait past the old 2s post-submit window so any delayed implicit click would have fired.
    await page.waitForTimeout(2200);

    assert.match(result, /^Filled selector "#composer"/, `${observe}: fill must report a fill`);
    assert.doesNotMatch(result, /posted|clicked|post button|tweet/i, `${observe}: result must not claim a submit`);

    const state = await page.evaluate(() => ({
      draft: document.getElementById('composer')?.textContent || '',
      clicks: { ...window.__clicks },
      url: location.href,
    }));
    assert.ok(state.draft.includes(draft), `${observe}: draft must remain in the composer`);
    assert.equal(state.clicks.postInline, 0, `${observe}: inline Post button must NOT be activated`);
    assert.equal(state.clicks.postModal, 0, `${observe}: modal Post button must NOT be activated`);
    assert.equal(state.clicks.ordinary, 0, `${observe}: ordinary button must not be clicked by the fill`);
    assert.equal(state.url, urlBefore, `${observe}: fill must not navigate`);

    // Ordinary control stays actionable for a separate, explicitly authorized click (not performed here).
    const ordinary = page.locator('#ordinary-action');
    assert.equal(await ordinary.isVisible(), true, `${observe}: ordinary button must stay visible`);
    assert.equal(await ordinary.isEnabled(), true, `${observe}: ordinary button must stay enabled`);

    sessions.delete(key);
    await context.close();
    console.log(`  ok ${observe}: draft kept, no Post activation, ordinary control actionable`);
  }
  console.log('PASS: browserFill is fill-only (no implicit Post click, no posted claim, draft preserved)');
} finally {
  sessions.delete(key);
  await browser.close();
}
