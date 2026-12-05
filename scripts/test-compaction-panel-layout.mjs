import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright';

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  for (const [file, card, md, width] of [
    ['components', 'live-turn-compaction', 'live-turn-md', 624],
    ['mobile-composer-stack', 'pm-trace-compaction', 'pm-live-md', 320],
  ]) {
    await page.setViewportSize({ width, height: 800 });
    await page.setContent(`<style>*{padding:0;margin:0} ${fs.readFileSync(`web-ui/src/styles/${file}.css`, 'utf8')}</style><body class="${width === 320 ? 'pm-mobile-active' : ''}"><details class="${card}" open><summary><i></i><strong>Context compacted</strong><i></i></summary><div class="${card}-body"><div class="${md}"><ol start="10"><li>${'long_path/'.repeat(40)}<ul><li>Nested detail</li></ul></li></ol></div></div></details>`);
    for (const list of await page.locator('ol,ul').all()) {
      const gutter = await list.evaluate(el => el.firstElementChild.getBoundingClientRect().left - el.getBoundingClientRect().left);
      assert.ok(gutter >= 20, `${file}: marker gutter was ${gutter}px`);
    }
    assert.ok(await page.locator(`.${card}-body`).evaluate(el => el.scrollWidth <= el.clientWidth), `${file}: clipped text`);
  }
  console.log('Desktop and mobile compaction list geometry passed');
} finally { await browser.close(); }
