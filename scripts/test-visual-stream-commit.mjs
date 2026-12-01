import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { chromium } from 'playwright';

// Interactive visuals must load once per turn. They used to reload when the
// live streaming row was swapped for the committed message row: the visual
// collapsed to min-height, went blank and replayed its Viz Kit entrance.
// This drives the real keyed reconciler + visual-preserving morph through the
// same row shapes ChatPage renders while streaming and at commit.
const src = resolve(process.env.VISUAL_STREAM_TEST_SOURCE || 'web-ui/src');
const browser = await chromium.launch({ channel: 'chromium' });
try {
  const page = await browser.newPage({ viewport: { width: 1050, height: 900 } });
  await page.route('http://visual.test/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith('/src/')) {
      return route.fulfill({ contentType: path.endsWith('.css') ? 'text/css' : 'text/javascript', body: await readFile(resolve(src, path.slice(5))) });
    }
    return route.fulfill({ contentType: 'text/html', body: '<link rel="stylesheet" href="/src/styles/components.css"><main style="max-width:760px;margin:auto"><div id="chat-messages"></div></main>' });
  });
  await page.route('**/api/**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
  await page.goto('http://visual.test/');

  const result = await page.evaluate(async () => {
    const { reconcileKeyedTimelineRows: reconcile } = await import('/src/features/chat/timeline/keyed-dom.js');
    const utils = await import('/src/utils.js');
    const frame = () => root.querySelector('iframe[data-prom-visual]');
    const root = document.getElementById('chat-messages');
    const options = {
      setContents: utils.setInnerHTMLPreservingVisuals,
      adoptRow: utils.canAdoptVisualRow,
      isTransientRow: (node) => String(node.getAttribute('data-chat-row-key') || '').startsWith('live:'),
    };
    const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
    // Grows after the commit, so a later resize proves the bridge still talks.
    const code = '<div id="box" style="height:220px;background:#345"></div><script>setTimeout(()=>{document.getElementById("box").style.height="420px"},900)<\/script>';
    const liveVisual = utils.buildVisualIframe('html', code);
    const savedVisual = utils.buildVisualIframe('html', code, { artifact: { id: 'visual_server_1', version: 1 } });
    const answer = (visual, tail) => `<div class="msg-content markdown-body"><p>Intro.</p>${visual}${tail}</div>`;
    const user = '<div class="msg-shell user" data-chat-row-key="request:user:1"><div class="msg user"><div class="msg-body">question</div></div></div>';
    const live = (tail) => `<div class="msg-shell ai" data-chat-row-key="live:s1"><div class="msg ai" id="thinking-msg"><div class="msg-bubble-stack"><div class="msg-body" data-live-stream-body="s1"><div data-live-stream-content data-visual-transparent><div class="assistant-work-timer">Working</div><div id="streaming-text-content" data-visual-transparent>${answer(liveVisual, tail)}</div></div></div></div></div></div>`;
    const committed = (tail) => `<div class="msg-shell ai has-visual" data-chat-row-key="request:assistant:1"><div class="msg ai has-visual"><div class="msg-bubble-stack"><div class="msg-body has-visual"><div class="assistant-work-timer">Worked for 3s</div>${answer(savedVisual, tail)}<div class="msg-actions">copy</div></div></div></div></div>`;

    let loads = 0;
    document.addEventListener('load', (event) => { if (event.target?.matches?.('iframe[data-prom-visual]')) loads += 1; }, true);

    reconcile(root, user + live(''), options);
    const original = frame();
    original.scrollIntoView();
    while (!loads) await sleep(20);
    await sleep(250);

    let streamRemounts = 0;
    let tail = '';
    for (let i = 0; i < 30; i += 1) {
      tail += i % 6 === 5 ? `<ul><li>item ${i}</li></ul>` : `<p>line ${i}</p>`;
      reconcile(root, user + live(tail), options);
      if (frame() !== original) streamRemounts += 1;
    }
    const heightBefore = Math.round(original.getBoundingClientRect().height);

    // Desktop commit, step 1: committed row appears while the live row is
    // still listed with the same answer. Step 2: the live row is dropped.
    const step1 = reconcile(root, user + committed(tail) + live(tail), options);
    const step2 = reconcile(root, user + committed(tail), options);
    const kept = frame() === original;
    const heightAtCommit = Math.round(frame().getBoundingClientRect().height);
    const liveLeftovers = root.querySelectorAll('[data-live-stream-body], [data-live-stream-content], #streaming-text-content, #thinking-msg').length;
    const carriers = Array.from(root.querySelectorAll('[data-visual-carrier]')).map((node) => getComputedStyle(node).display);
    const timer = root.querySelector('.assistant-work-timer')?.textContent;
    const actionsInside = !!root.querySelector('.msg-body > .msg-actions');
    const keptBlock = root.querySelector('.visual-block').getBoundingClientRect();
    await sleep(1300);
    const heightAfterGrowth = Math.round(frame().getBoundingClientRect().height);

    // Adornments (mobile save row / error pill) survive patches, then go with their visual.
    const block = root.querySelector('.visual-block');
    const adornment = document.createElement('div');
    adornment.className = 'pm-visual-save-row';
    adornment.setAttribute('data-visual-adornment', 'save');
    block.insertAdjacentElement('afterend', adornment);
    for (let i = 0; i < 5; i += 1) reconcile(root, user + committed(`${tail}<p>more ${i}</p>`), options);
    const adornmentKept = root.querySelectorAll('.pm-visual-save-row').length === 1 && block.nextElementSibling === adornment;

    // A changed source must not be mistaken for the same visual.
    const changed = utils.buildVisualIframe('html', code.replace('#345', '#543'), { artifact: { id: 'visual_server_1', version: 2 } });
    reconcile(root, user + committed(tail).replace(savedVisual, changed), options);
    const replacedOnSourceChange = frame() !== original;
    reconcile(root, user + `<div class="msg-shell ai" data-chat-row-key="request:assistant:1"><div class="msg ai"><div class="msg-body"><div class="msg-content markdown-body"><p>no visual</p></div></div></div></div>`, options);
    const adornmentPruned = !root.querySelector('.pm-visual-save-row');

    // Layout parity: the kept row must lay out like a freshly rendered one.
    root.innerHTML = user + committed(tail);
    const freshBlock = root.querySelector('.visual-block').getBoundingClientRect();

    return {
      streamRemounts,
      loadsThroughCommit: loads,
      kept,
      step1Adopted: step1.adopted,
      step2Removed: step2.removed,
      heightBefore,
      heightAtCommit,
      heightAfterGrowth,
      visualId: original.getAttribute('data-visual-id'),
      bridgeId: original.getAttribute('data-visual-bridge-id'),
      liveLeftovers,
      carriers,
      timer,
      actionsInside,
      widthDelta: Math.abs(keptBlock.width - freshBlock.width),
      leftDelta: Math.abs(keptBlock.left - freshBlock.left),
      adornmentKept,
      replacedOnSourceChange,
      adornmentPruned,
    };
  });
  console.log('visual stream commit', result);
  assert.equal(result.streamRemounts, 0, 'streaming text after a visual must not remount it');
  assert.equal(result.kept, true, 'the committed message must keep the streamed iframe');
  assert.equal(result.loadsThroughCommit, 1, 'the visual must load exactly once through streaming and commit');
  assert.equal(result.step1Adopted, 1, 'the committed row must adopt the live row');
  assert.equal(result.step2Removed, 1, 'the throwaway live stand-in must be removed');
  assert.equal(result.heightAtCommit, result.heightBefore, 'commit must not collapse the visual to min-height');
  assert.ok(result.heightAfterGrowth > result.heightBefore + 100, 'resize bridge must keep working after the id swap');
  assert.equal(result.visualId, 'visual_server_1', 'kept frame must adopt the persisted artifact id');
  assert.match(result.bridgeId, /^visual_local_/, 'kept frame must remember the id its document posts with');
  assert.equal(result.liveLeftovers, 0, 'no live-only ids or attributes may survive the commit');
  assert.ok(result.carriers.length > 0 && result.carriers.every((display) => display === 'contents'), 'live wrappers must become layout-neutral');
  assert.equal(result.timer, 'Worked for 3s');
  assert.equal(result.actionsInside, true, 'committed row chrome must be rendered around the kept answer');
  assert.ok(result.widthDelta < 1 && result.leftDelta < 1, 'kept row must lay out like a fresh committed row');
  assert.equal(result.adornmentKept, true, 'host adornments must survive patches');
  assert.equal(result.replacedOnSourceChange, true, 'a changed visual source must remount');
  assert.equal(result.adornmentPruned, true, 'adornments must go with their visual');
  await page.close();
} finally {
  await browser.close();
}
