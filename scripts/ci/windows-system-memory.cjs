'use strict';
// Exercise the compiled gateway and the real Windows helper, not a fixture.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { chromium } = require('playwright');
const { getWin32DesktopHelperClient } = require('../../dist/gateway/desktop-platform-win32-helper.js');
const { createSystemMemoryMeter } = require('../../dist/gateway/core/system-memory.js');

async function check() {
  assert.equal(process.platform, 'win32');
  const helper = getWin32DesktopHelperClient();
  let browser;
  try {
    assert.ok(helper.available);
    assert.ok((await helper.ping()).methods.includes('system_memory'));
    // The runner shell is the desktop stand-in; this Node process is its gateway.
    const system = await createSystemMemoryMeter({ electron: process.ppid })();
    assert.equal(system.memory_basis, 'windows_available');
    assert.ok(['normal', 'warning'].includes(system.memory_pressure));
    assert.ok(system.memory_percent > 0 && system.memory_percent <= 100);
    assert.ok(system.app_rss_mb > 0);
    const unrelated = await helper.call('system_memory', { rootPid: process.ppid, gatewayPid: 0xffffffff });
    assert.equal(unrelated.workingSetBytes, 0, 'never report a tree missing the gateway');
    const standalone = await createSystemMemoryMeter({ electron: 0 })();
    assert.equal(standalone.app_rss_mb, undefined);
    assert.ok(standalone.memory_pressure);

    // Exercise the same renderer, styles and formatters as the desktop in Windows Edge.
    const js = fs.readFileSync('web-ui/src/legacy-desktop-bootstrap.js', 'utf8');
    const utils = fs.readFileSync('web-ui/src/utils.js', 'utf8');
    const renderer = js.slice(js.indexOf('function renderQuickSystemStats('), js.indexOf('let systemStatsFetchInFlight'));
    const format = utils.slice(utils.indexOf('export function fmtPercent('), utils.indexOf('export function meterWidth(')).replaceAll('export ', '');
    browser = await chromium.launch({ channel: 'msedge', headless: true });
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
    await page.setContent('<button popovertarget="quick-system-stats">System</button><span popover id="quick-system-stats"></span>');
    await page.addStyleTag({ path: 'web-ui/src/styles/base.css' });
    await page.addScriptTag({ content: format + '\n' + renderer });
    await page.getByRole('button').click();
    const panel = page.locator('#quick-system-stats');
    await page.evaluate(sample => renderQuickSystemStats({ system: sample }, '8%', fmtPercent(sample.memory_percent), '--%'), system);
    assert.equal(await panel.locator(':scope > span').count(), 4);
    assert.ok(await panel.isVisible());
    assert.equal(await panel.locator('[data-pressure]').getAttribute('data-pressure'), system.memory_pressure);
    assert.match(await panel.innerText(), /Prom \+ helpers/);
    assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth && getComputedStyle(el.firstElementChild).display === 'flex'));
    await page.keyboard.press('Escape');
    assert.equal(await panel.isVisible(), false);
    assert.deepEqual(errors, []);
    console.log('PASS native Windows pressure, process tree and System panel in Edge:', system);
  } finally {
    helper.dispose();
    await browser?.close();
  }
}
check().catch(error => { console.error(error); process.exitCode = 1; });
