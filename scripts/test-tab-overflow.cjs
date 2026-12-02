// Real-Chromium check for web-ui/src/features/tab-overflow.js: a strip with
// more tabs than fit gets a "+N" button, the menu lists every tab, picking
// one selects it and brings it into view, the button hides when everything
// fits, and an "inside" button survives the strip re-rendering its children.
//   node scripts/test-tab-overflow.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const source = fs.readFileSync(path.join(__dirname, '../web-ui/src/features/tab-overflow.js'), 'utf8')
  .replace('export function attachTabOverflow', 'window.attachTabOverflow = function attachTabOverflow');

(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 800, height: 400 } });
    await page.setContent(`<!doctype html><style>
      .strip { display: flex; width: 300px; overflow-x: auto; }
      .tab { flex: 0 0 100px; height: 30px; }
      .prom-tab-overflow[hidden] { display: none; }
      .inside > .prom-tab-overflow { position: sticky; right: 0; }
    </style>
    <div id="row" style="display:flex"><div class="strip" id="a"></div></div>
    <div class="strip inside" id="b"></div>`);
    await page.addScriptTag({ content: source });
    const r = await page.evaluate(async () => {
      const frame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const picked = [];
      const fill = (el, n) => {
        el.innerHTML = Array.from({ length: n }, (_, i) => `<div class="tab${i === 0 ? ' active' : ''}" title="Tab ${i}">Tab ${i}</div>`).join('');
        el.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => {
          el.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === t));
          picked.push(t.textContent);
        }));
      };
      const a = document.getElementById('a');
      fill(a, 10);
      const api = window.attachTabOverflow(a, { itemSelector: '.tab', labelOf: (el) => el.textContent, onOpenChange: (open) => picked.push(`open:${open}`) });
      await frame();
      const out = { placedAfter: a.nextElementSibling === api.button, label: api.button.textContent, hiddenAttr: api.button.hidden };
      api.button.click();
      const menu = document.querySelector('.prom-tab-menu');
      out.menuItems = menu ? menu.querySelectorAll('.prom-tab-menu-item').length : 0;
      out.activeItem = menu?.querySelector('.is-active')?.textContent;
      menu.querySelectorAll('.prom-tab-menu-item')[8].click();
      await frame();
      const t8 = a.querySelectorAll('.tab')[8].getBoundingClientRect();
      const box = a.getBoundingClientRect();
      out.picked = picked.slice();
      out.pickedVisible = t8.left >= box.left - 1 && t8.right <= box.right + 1;
      out.menuClosed = !document.querySelector('.prom-tab-menu');
      fill(a, 2);
      await frame();
      out.hiddenWhenFits = api.button.hidden;

      const b = document.getElementById('b');
      fill(b, 8);
      const inner = window.attachTabOverflow(b, { itemSelector: '.tab', labelOf: (el) => el.textContent, placement: 'inside' });
      await frame();
      out.insideLast = b.lastElementChild === inner.button;
      fill(b, 9); // a re-render replaces the strip's children
      await frame();
      out.insideAfterRerender = b.lastElementChild === inner.button && !inner.button.hidden;
      out.insideLabel = inner.button.textContent;
      out.sameApi = window.attachTabOverflow(b, { itemSelector: '.tab', labelOf: () => '' }) === inner;
      return out;
    });
    assert.equal(r.placedAfter, true);
    assert.equal(r.hiddenAttr, false, 'the button shows when tabs overflow');
    assert.equal(r.label, '+7', '3 of 10 fit, 7 are out of view');
    assert.equal(r.menuItems, 10, 'the menu lists every tab');
    assert.equal(r.activeItem, 'Tab 0');
    assert.deepEqual(r.picked, ['open:true', 'open:false', 'Tab 8'], 'picking closes the menu and clicks that tab');
    assert.equal(r.pickedVisible, true, 'the picked tab is scrolled into view');
    assert.equal(r.menuClosed, true);
    assert.equal(r.hiddenWhenFits, true, 'no button when every tab fits');
    assert.equal(r.insideLast, true);
    assert.equal(r.insideAfterRerender, true, 'an inside button comes back after a re-render');
    assert.match(r.insideLabel, /^\+\d+$/);
    assert.equal(r.sameApi, true, 'attaching twice reuses the first button');
    console.log('PASS tab overflow: +N count, menu of every tab, pick selects and reveals, hides when it fits, survives re-render');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
