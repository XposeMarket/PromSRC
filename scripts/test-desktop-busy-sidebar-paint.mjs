// Check the effective styles, not a frame/time budget that depends on the CI GPU.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';

const css = name => readFileSync(`web-ui/src/styles/${name}.css`, 'utf8');
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.setContent(`<html data-skin="p1" data-theme="dark"><style>
    ${css('theme-tokens')}
    ${css('components-sidebar')}\n${css('components')}\n${css('themes')}
  </style><body><aside class="sidebar"><div id="jobs-list"></div><div id="pinned-chats-list"></div>
    <section id="sidebar-projects-list"></section><section id="sidebar-priority-panel"></section></aside></body></html>`);
  const results = await page.evaluate(() => {
    const cases = [
      ['jobs-list', 'job-item chat-session-item'],
      ['pinned-chats-list', 'job-item chat-session-item'],
      ['sidebar-projects-list', 'job-item project-chat-session-card'],
      ['sidebar-priority-panel', 'session-card priority-chat-card'],
    ];
    return cases.map(([parent, classes]) => {
      const row = document.createElement('div');
      row.className = `${classes} is-working`;
      row.innerHTML = '<span class="session-working-sheen" aria-hidden="true"><i></i></span>Working chat';
      document.getElementById(parent).append(row);
      const ring = () => getComputedStyle(row, '::before');
      const working = ring().backgroundImage;
      const animated = ring().animationName !== 'none' && ring().animationPlayState !== 'paused';
      const sheenBox = getComputedStyle(row.querySelector('.session-working-sheen'));
      const sheen = getComputedStyle(row.querySelector('.session-working-sheen > i'));
      const sheenMoves = sheenBox.display !== 'none' && sheen.animationName === 'pmWorkingSheen';
      const visible = ring().display !== 'none' && Number(ring().opacity) > 0 && ring().content !== 'none';
      row.classList.replace('is-working', 'unread');
      const unread = ring().backgroundImage;
      row.classList.remove('unread');
      return { parent, animated, sheenMoves, visible, working, unread, idle: ring().backgroundImage };
    });
  });
  // The moving cue must be compositor-only: its keyframes touch transform and nothing else.
  const sidebarCss = css('components-sidebar');
  const keyframes = sidebarCss.match(/@keyframes pmWorkingSheen\s*\{([\s\S]*?)\n\}/)?.[1] || '';
  assert.ok(keyframes, 'pmWorkingSheen keyframes exist');
  const animatedProps = [...keyframes.matchAll(/([a-z-]+)\s*:/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(animatedProps)], ['transform'], 'working sheen animates transform only');
  assert.doesNotMatch(sidebarCss, /animation:[^;]*prometheus-liquid-spin/, 'no gradient-angle animation on desktop rows');
  for (const { parent, animated, sheenMoves, visible, working, unread, idle } of results) {
    assert.ok(visible && working.includes('gradient'), `${parent}: working ring remains visible`);
    assert.equal(animated, false, `${parent}: the ring itself never repaints per frame`);
    assert.equal(sheenMoves, true, `${parent}: a compositor-only highlight moves around the working ring`);
    assert.notEqual(unread, working, `${parent}: completion changes the working cue`);
    assert.notEqual(unread, idle, `${parent}: unread stays distinct until read`);
  }
  console.log('PASS static working rings and distinct completion/read states in all four desktop lists');
} finally { await browser.close(); }
