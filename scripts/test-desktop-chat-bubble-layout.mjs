import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), 'utf8');
const css = [
  read('web-ui/src/styles/base.css'),
  read('web-ui/src/styles/components.css'),
  read('web-ui/src/styles/themes.css'),
  read('web-ui/src/styles/multi-chat-workspace.css'),
].join('\n');

async function launchLayoutBrowser() {
  const candidates = process.env.CI
    ? [{ channel: 'chrome' }, {}]
    : [{}, { channel: 'chrome' }];
  const failures = [];
  for (const candidate of candidates) {
    try { return await chromium.launch({ headless: true, ...candidate }); }
    catch (error) { failures.push(error); }
  }
  throw new AggregateError(failures, 'No Chromium-compatible browser is available for the desktop chat bubble layout regression.');
}

const browser = await launchLayoutBrowser();
const page = await browser.newPage({ viewport: { width: 1000, height: 720 } });

try {
  await page.setContent(`<!doctype html><html data-theme="dark" data-skin="blue"><head><style>${css}</style><style>
    html, body { margin: 0; width: 1000px; height: 720px; }
    #chat-view { width: 420px; height: 720px; }
    [hidden] { display: none !important; }
  </style></head><body class="right-canvas-open">
    <div id="chat-view">
      <div id="chat-messages">
        <div id="assistant-shell" class="msg-shell ai">
          <div class="msg ai"><div class="msg-bubble-stack"><div class="msg-body"><div id="assistant-content" class="msg-content">This assistant trace should use the complete conversation track so tool activity and reasoning do not collapse into a centered min-content column.</div></div></div></div>
        </div>
        <div id="user-shell" class="msg-shell user">
          <div class="msg user"><div class="msg-bubble-stack"><div class="msg-body"><div class="msg-content">Keep this user bubble intrinsic.</div></div></div></div>
        </div>
      </div>
      <div id="composer" class="chat-input-area"></div>
    </div>
  </body></html>`);

  const metrics = await page.evaluate(() => {
    const measure = (selector) => {
      const element = document.querySelector(selector);
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return { left: rect.left, right: rect.right, width: rect.width, widthCss: style.width };
    };
    return {
      assistantShell: measure('#assistant-shell'),
      assistantStack: measure('#assistant-shell .msg-bubble-stack'),
      assistantBody: measure('#assistant-shell .msg-body'),
      assistantContent: measure('#assistant-content'),
      userShell: measure('#user-shell'),
      userBody: measure('#user-shell .msg-body'),
      composer: measure('#composer'),
    };
  });

  const assistantTrackWidth = metrics.assistantShell.width;
  assert(assistantTrackWidth > 0, 'assistant message track collapsed');
  for (const key of ['assistantStack', 'assistantBody', 'assistantContent']) {
    assert(Math.abs(metrics[key].width - assistantTrackWidth) <= 1,
      `${key} should fill the assistant track (${metrics[key].width}px vs ${assistantTrackWidth}px)`);
  }
  assert(Math.abs(metrics.composer.width - assistantTrackWidth) <= 1,
    `assistant track and composer should share a width (${assistantTrackWidth}px vs ${metrics.composer.width}px)`);
  assert(metrics.userBody.width < metrics.userShell.width,
    'user bubble should remain intrinsic instead of becoming a full-width assistant track');
  // A narrow docked track must give up title space, not split the trailing count.
  const title = 'I’m checking how the panel resizes and where the new width gets applied. '.repeat(3);
  const content = page.locator('#assistant-content');
  await content.evaluate((el, title) => {
    el.innerHTML = `<p>Checking the panel layout.</p><details class="live-turn-tool-group">
      <summary class="live-turn-tool-summary"><span class="live-turn-tool-icon">⚒</span>
      <strong class="t-think is-reasoning"><span class="t-think-sizer">${title}</span><span class="t-think-text">${title}</span></strong>
      <span class="live-turn-tool-chevron">›</span><em>12 items</em></summary>
      <div class="live-turn-tool-body">Inspecting layout</div></details>`;
  }, title);
  for (const width of [320, 720]) {
    await content.evaluate((el, width) => { el.style.maxWidth = `${width}px`; }, width);
    await page.locator('#chat-view').evaluate((el, width) => { el.style.width = `${width + 100}px`; }, width);
    const row = await content.evaluate(el => {
      const rect = sel => el.querySelector(sel).getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(el.querySelector('em'));
      return { lines: range.getClientRects().length, iconInset: rect('.live-turn-tool-icon').left - rect('p').left,
        overflow: rect('em').right - rect('summary').right, titleWidth: rect('strong').width };
    });
    assert.equal(row.lines, 1, `count wraps at ${width}px`);
    assert(Math.abs(row.iconInset) <= 1, `icon indented ${row.iconInset}px from the prose`);
    assert(row.overflow <= 1 && row.titleWidth > 0, 'title and count both fit');
    if (width === 320 && process.env.TOOL_SUMMARY_SCREENSHOT) await content.screenshot({ path: process.env.TOOL_SUMMARY_SCREENSHOT });
  }
  await content.locator('summary').click();
  assert(await content.locator('.live-turn-tool-body').isVisible(), 'summary still opens');
} finally {
  await browser.close();
}

console.log('desktop chat bubble layout passed');
