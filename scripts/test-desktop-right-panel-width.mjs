// The docked right panel (Canvas, browser, terminal) takes the width ChatPage and
// the drag handle set inline. desktop-browser-layout.css once gave it
// `flex: 0 1 var(--right-w)`: the 380px flex-basis outranked the inline width, so
// once index.html linked that sheet (Dec 1 2026) the panel stuck near 380px and
// dragging did nothing. Real desktop cascade (desktop-entry.css), isolated fixture.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const WEB_UI = path.resolve('web-ui');
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1700, height: 900 } });
  await page.route('http://desktop-fixture.test/**', (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === '/fixture.html') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>fixture</title>' });
    const file = path.resolve(WEB_UI, `.${pathname}`);
    if (file.startsWith(WEB_UI + path.sep) && fs.existsSync(file)) return route.fulfill({ path: file });
    return route.fulfill({ status: 404, body: '' });
  });
  await page.goto('http://desktop-fixture.test/fixture.html');

  const measure = async ({ workspaceWidth, panelWidth }) => {
    const inline = panelWidth ? ` style="width:${panelWidth}px"` : '';
    await page.setContent(`<!doctype html><link rel="stylesheet" href="http://desktop-fixture.test/src/styles/desktop-entry.css">
      <style>html,body{margin:0}</style>
      <div class="workspace" id="workspace" style="width:${workspaceWidth}px;flex:none">
        <div class="center-col" id="centerCol"></div>
        <div class="right-panel open canvas-open" id="right-panel"${inline}><div id="canvas-panel"></div></div>
      </div>`);
    await page.waitForFunction(() => document.styleSheets.length > 0 && [...document.styleSheets].every((s) => { try { return !!s.cssRules; } catch { return false; } }));
    await page.waitForTimeout(150);
    return page.evaluate(() => ({
      panel: Math.round(document.getElementById('right-panel').getBoundingClientRect().width),
      chat: Math.round(document.getElementById('centerCol').getBoundingClientRect().width),
    }));
  };

  // ChatPage's default Canvas/browser width (CANVAS_PANEL_MIN_WIDTH) must land as set.
  const opened = await measure({ workspaceWidth: 1600, panelWidth: 980 });
  assert.equal(opened.panel, 980, `docked panel must honor its inline width (got ${opened.panel}px, chat ${opened.chat}px)`);

  // A drag to a different width must take effect too.
  const dragged = await measure({ workspaceWidth: 1600, panelWidth: 1150 });
  assert.equal(dragged.panel, 1150, `dragged panel width must apply (got ${dragged.panel}px)`);

  // Too wide for the workspace: the panel gives way so chat keeps its 340px.
  const capped = await measure({ workspaceWidth: 1400, panelWidth: 1300 });
  assert.equal(capped.panel, 1400 - 340, `oversized panel must cap at workspace - 340px (got ${capped.panel}px)`);
  assert.ok(capped.chat >= 340, `chat column must keep at least 340px beside the panel (got ${capped.chat}px)`);

  // No inline width yet: falls back to the --right-w default.
  const fallback = await measure({ workspaceWidth: 1600, panelWidth: 0 });
  assert.equal(fallback.panel, 380, `panel without an inline width must use --right-w (got ${fallback.panel}px)`);

  console.log('desktop right panel width: inline/dragged width honored, 340px chat floor kept, --right-w fallback ok');
} finally {
  await browser.close();
}
