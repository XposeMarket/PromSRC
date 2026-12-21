import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { webkit } from 'playwright';

// Exercise the shared sandbox with the bundled renderer, including a stale
// viewBox, a user reset, and Mermaid's processed flag on re-theme.
const browser = await webkit.launch();
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.route('http://visual.test/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith('/src/') || path === '/vendor/mermaid/mermaid.min.js' || path === '/vendor/chart/chart.umd.js') {
      return route.fulfill({ contentType: 'text/javascript', body: await readFile('web-ui' + path) });
    }
    return route.fulfill({ contentType: 'text/html', body: '<main></main>' });
  });
  await page.goto('http://visual.test/');
  // A flat chart config used to produce a full-size canvas with zero slices.
  await page.evaluate(async () => {
    const { buildVisualIframe } = await import('/src/utils.js');
    document.querySelector('main').innerHTML = buildVisualIframe('chart', JSON.stringify({
      type: 'doughnut', title: 'Usage', labels: ['A', 'B'], datasets: [{ data: [3, 7] }],
    }));
  });
  const chartFrame = await (await page.locator('iframe').elementHandle()).contentFrame();
  await chartFrame.waitForSelector('canvas');
  assert.deepEqual(await chartFrame.evaluate(() => {
    const chart = Chart.getChart('c');
    return [chart.getDatasetMeta(0).data.length, chart.data.labels, chart.options.plugins.title.text];
  }), [2, ['A', 'B'], 'Usage']);
  await page.evaluate(async () => {
    const { buildVisualIframe } = await import('/src/utils.js');
    document.querySelector('main').innerHTML = buildVisualIframe('mermaid', 'flowchart TD\nA --> B --> C --> D --> E --> F --> G\nG --> C');
  });
  const frame = await (await page.locator('iframe').elementHandle()).contentFrame();
  await page.waitForFunction(() => document.querySelector('iframe').clientHeight > 500, null, {timeout:5000});
  const check = async () => {
    await frame.waitForFunction(() => document.querySelectorAll('#mm-graph g.node').length === 7, null, {timeout:5000});
    const fits = await frame.evaluate(() => {
      const svg = document.querySelector('#mm-graph svg');
      const r = svg.getBoundingClientRect();
      return r.height > 500 && r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth && svg.viewBox.baseVal.height >= svg.getBBox().height;
    });
    assert.ok(fits, 'diagram must fit without clipping or thumbnail scaling');
  };
  await check();
  await frame.evaluate(() => {
    document.querySelector('#mm-graph svg').setAttribute('viewBox', '0 0 16 16');
    document.querySelector('#mm-reset').click();
  });
  await check();
  await frame.evaluate(() => dispatchEvent(new CustomEvent('prometheus:visual-theme-change', {detail:{}})));
  await check();
  // A sandboxed browser can report an opaque script error despite a valid SVG.
  await frame.evaluate(() => {
    dispatchEvent(new ErrorEvent('error', { message: 'Script error.' }));
    dispatchEvent(new ErrorEvent('error', { message: 'Specific interaction failure' }));
  });
  await page.waitForSelector('.pc-visual-error', {timeout: 2000});
  assert.match(await page.locator('.pc-visual-error').innerText(), /Specific interaction failure/);
  console.log('Mermaid fit, reset, theme refresh and error reporting passed');
} finally { await browser.close(); }
