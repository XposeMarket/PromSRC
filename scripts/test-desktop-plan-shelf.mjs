import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { _electron } from "playwright";
import { readPageModuleWithHooks } from "./lib/page-source.cjs";
const root = path.resolve("web-ui"),
  origin = "http://desktop-plan.test",
  out = process.env.PLAN_SHOTS;

const browser = await _electron.launch({args:[path.resolve('scripts/desktop-plan-electron.cjs')]});
try {
  const page = await browser.firstWindow();
  page.on('console', msg => { if (msg.type() === 'error') console.warn(msg.location().url, msg.text().slice(0,130)); });
  await page.routeWebSocket('**', socket => socket.close());
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname === 'fonts.googleapis.com') return route.fulfill({contentType:'text/css',body:''});
    if (url.origin !== origin) return route.abort();
    const p = url.pathname;
    if (p === '/vendor/dompurify/purify.min.js') return route.fulfill({path:path.resolve('node_modules/dompurify/dist/purify.min.js')});
    if (p === '/static/assets/prometheus-one/p1-mark-ring.png') return route.fulfill({path:path.join(root,'src/assets/prometheus-one/p1-mark-ring.png')});
    if (['/assets/Prometheus.png','/assets/icons8-sound-wave-50.png'].includes(p)) return route.fulfill({path:path.resolve('.'+p)});
    const id = p.match(/^\/api\/sessions\/(desktop-plan-preview|review|research)$/)?.[1];
    if (id) {
      const title = {'desktop-plan-preview':'Desktop chat layout',review:'Review changes',research:'Research'}[id];
      return route.fulfill({json:{session:{id,title,history:[{role:'user',content:title,timestamp:Date.now()-60000}],processLog:[],activeRun:true}}});
    }
    if (p.startsWith("/api/"))
      return route.fulfill({
        json:
          p === "/api/account/status"
            ? { authenticated: true, accountRequired: false }
            : p === "/api/onboarding/status"
              ? { nextStep: "done", modelConnected: true }
              : p === '/api/settings/security' ? { toolPermissionMode: 'lite' } : {},
      });
    const f = path.resolve(root, "." + (p === "/" ? "/index.html" : p));
    if (!f.startsWith(root + path.sep) || !existsSync(f))
      return route.fulfill({ status: 404, body: "" });
    if (/^\/src\/pages\/(ChatPage\.js$|chat\/)/.test(p))
      return route.fulfill({
        contentType: "text/javascript",
        body:
          readPageModuleWithHooks(f, { planFixture: ["getSessionStreamState", "getActiveQueuedPrompts", "renderChatMessages", "renderQueuedPromptsPanel", "renderBackgroundSpawnDock", "renderSlashCommandPopover", "renderProgressPanel", "pushBackgroundSpawnEvent", "completeBackgroundSpawnLane", "sourcePanelActiveSessionId"] }),
      });
    return route.fulfill({ path: f });
  });
  const theme = process.env.PLAN_THEME;
  if (theme) await page.addInitScript(id => { if (window === window.top) localStorage.setItem('prometheus_theme', id); }, theme);
  await page.goto(origin + "/?desktop=1");
  await page.waitForFunction(() => !!window.planFixture);
  await page.waitForTimeout(650);
  await page.evaluate(() => {
    const id = "desktop-plan-preview",
      f = window.planFixture;
    const message = {
      role: "user",
      content: "Please check the desktop chat layout and send me a comparison.",
      ts: Date.now() - 60000,
    };
    window.chatSessions = [
      {
        id,
        title: "Desktop chat layout",
        messages: [message],
        processLog: [],
        createdAt: Date.now(),
      },
    ];
    window.activeChatSessionId = id;
    window.chatHistory = [message];
    window._sessionThinking[id] = true;
    window.isThinking = true;
    const st = f.getSessionStreamState(id);
    Object.assign(st, {
      turnStartedAt: Date.now() - 24000,
      streamingAIText: '',
      finalResponseStarted: true,
      runtimeProgressState: {
        source: "declared",
        activeIndex: 1,
        items: [
          { text: "Inspect the current desktop layout", status: "done" },
          { text: "Check spacing around the composer", status: "in_progress" },
          { text: "Capture the comparison screenshots", status: "pending" },
        ],
      },
    });
    f.renderChatMessages();
  });
  const slot = page.locator("#desktop-plan-slot");
  await slot.getByText("Inspect the current desktop layout").waitFor();
  assert.equal(
    await page.locator("#chat-messages .inline-runtime-plan").count(),
    0,
  );
  const shot = async (name) => {
    if (out) {
      mkdirSync(out, { recursive: true });
      await page.screenshot({
        path: path.join(out, name + ".png"),
        animations: "disabled",
      });
    }
  };
  const area = page.locator("#chat-view > .chat-input-area");
  const toolbar = (enabled) =>
    page.evaluate(async (enabled) => {
      const { mountMinimalAgentComposer } =
        await import("/src/chat/external-agent-composer.js");
      mountMinimalAgentComposer(enabled);
    }, enabled);
  const access = area.locator('prom-chat-access #trigger');
  // Measure both elements in the same frame while the composer is animating.
  const boxes = async (a, b) => page.evaluate(elements => elements.map(el => {
    const { x, y, width, height } = el.getBoundingClientRect();
    return { x, y, width, height };
  }), await Promise.all([a.elementHandle(), b.elementHandle()]));
  const beside = async (selector) => {
    const [left, right] = await boxes(area.locator(selector), access);
    assert.ok(left && right && right.width > 0);
    const gap = right.x - left.x - left.width;
    assert.ok(gap >= -1 && gap <= 12, `shield gap: ${gap}px`);
    assert.ok(Math.abs(right.y + right.height / 2 - left.y - left.height / 2) <= 2, 'shield must be on the attachment row');
  };
  await toolbar(true);
  await beside('.agent-toggle .chat-attach-btn');
  const detached = async () => {
    const [shell, plan] = await boxes(area, slot);
    assert.ok(Math.abs(plan.width - shell.width) <= 2);
    assert.ok(Math.abs(shell.y - plan.y - plan.height - 10) <= 2);
  };
  await detached();
  if (theme) assert.equal(await page.locator('html').getAttribute('data-theme-choice'), theme);
  const borderless = async locator => assert.equal(await locator.evaluate(el => getComputedStyle(el).borderWidth), '0px');
  await borderless(slot);
  const spinner = async () => {
    const ring = slot.locator('.progress-spinner');
    assert.equal(await ring.isVisible(), true);
    assert.equal(await ring.evaluate(el => el.getAnimations().some(a => a.playState === 'running')), true);
  };
  await spinner();
  assert.equal(await slot.locator('button svg').count(), 1);
  await slot.getByText('Step 2 of 3').waitFor();
  await shot("after-plan");
  await page.evaluate(() => {
    window._activeProvider = 'openai_codex';
    window._activeModel = 'gpt-6.3-astra';
  });
  // #1216 replaced the old switcher with the .ep-picker quick view. Each check
  // proves the composer layout (grid or flex), then really clicks the first
  // picker control whose midpoint is inside the plan box. A plan that occludes
  // the control will receive the click instead.
  const checkReasoning = async (name, layoutDisplay) => {
    const picker = page.locator('#model-switcher-popover');
    for (let i = 0; i < 2 && !(await picker.isVisible()); i++) {
      await page.locator('#model-switcher-btn').click();
      await page.waitForTimeout(150);
    }
    await picker.locator('.ep-picker').waitFor();
    assert.equal(await area.evaluate(el => getComputedStyle(el).display), layoutDisplay, `${name}: composer layout`);
    await shot(name);
    const planBox = await slot.boundingBox();
    const midInPlan = box => !!box && box.width > 0 && box.height > 0 && box.y + box.height / 2 > planBox.y && box.y + box.height / 2 < planBox.y + planBox.height;
    let target = null, selectorUsed = null;
    // On a collapsed plan the Default label can overlap even when the range sits above it.
    for (const selector of ['.ep-tabs button', '.ep-search input', '.ep-track input[type=range]', '.ep-labels button:first-child']) {
      const loc = picker.locator(selector);
      for (let i = 0, n = await loc.count(); i < n && !target; i++) {
        if (midInPlan(await loc.nth(i).boundingBox())) target = loc.nth(i);
      }
      if (target) { selectorUsed = selector; break; }
    }
    assert.ok(target, `${name}: no picker control sits inside the plan box`);
    const isSlider = selectorUsed === '.ep-track input[type=range]';
    const tabBefore = await picker.locator('.ep-picker').getAttribute('data-tab');
    // The slider's left edge is the Default thumb: a real click there keeps the value.
    if (isSlider) await target.click({ position: { x: 8, y: (await target.boundingBox()).height / 2 } });
    else await target.click();
    await picker.locator('.ep-picker').waitFor({ state: 'visible' });
    const focused = await target.evaluate(el => el === document.activeElement).catch(() => false);
    const tabChanged = (await picker.locator('.ep-picker').getAttribute('data-tab')) !== tabBefore;
    assert.ok(focused || tabChanged, `${name}: picker control neither focused nor changed tab`);
    if (isSlider) assert.equal(await target.evaluate(el => el.value), '0');
    await page.locator('#model-switcher-btn').click();
    await picker.waitFor({ state: 'hidden' });
  };
  // Both layouts run over a collapsed plan; each check re-expands it and asserts that.
  const planButton = slot.locator('button[aria-expanded]').first();
  const ensurePlan = async (expanded) => {
    if ((await planButton.getAttribute('aria-expanded')) !== String(expanded)) await planButton.click();
    assert.equal(await planButton.getAttribute('aria-expanded'), String(expanded));
  };
  await toolbar(false);
  await ensurePlan(false);
  const transcript = page.locator('#chat-messages');
  await transcript.evaluate(el => {
    const spacer = document.createElement('div');
    spacer.id = 'plan-scroll-fixture';
    spacer.style.cssText = 'height:2400px;flex:none';
    el.prepend(spacer);
    el.scrollTop = el.scrollHeight;
  });
  const scrollState = () => transcript.evaluate(el => ({ top: el.scrollTop, gap: el.scrollHeight - el.clientHeight - el.scrollTop }));
  const compactTop = (await scrollState()).top;
  await ensurePlan(true);
  await page.waitForFunction(top => document.querySelector('#chat-messages').scrollTop > top + 30, compactTop);
  assert.ok(Math.abs((await scrollState()).gap) <= 2);
  await shot('pinned-open');
  await ensurePlan(false);
  await page.waitForFunction(top => Math.abs(document.querySelector('#chat-messages').scrollTop - top) <= 2, compactTop);
  await shot('pinned-closed');
  await ensurePlan(true);
  await page.waitForFunction(top => document.querySelector('#chat-messages').scrollTop > top + 30, compactTop);
  await transcript.hover({ position: { x: 120, y: 160 } });
  await page.mouse.wheel(0, -480);
  await page.waitForFunction(() => { const el = document.querySelector('#chat-messages'); return el.scrollHeight - el.clientHeight - el.scrollTop > 400; });
  const readingTop = (await scrollState()).top;
  for (const expanded of [false, true, false]) {
    await ensurePlan(expanded);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)))));
    assert.equal((await scrollState()).top, readingTop);
  }
  await page.locator('#plan-scroll-fixture').evaluate(el => el.remove());
  await checkReasoning('reasoning-grid', 'grid');
  await ensurePlan(true);
  await toolbar(true);
  await ensurePlan(false);
  await checkReasoning('reasoning-over-plan', 'flex');
  await ensurePlan(true);
  await toolbar(false);
  await page.evaluate(() => {
    const host = document.getElementById('chat-question-popover');
    host.innerHTML = '<div class="chat-question-card chat-question-card-pending">Choose a layout</div>';
    host.style.display = 'block';
  });
  assert.equal(await slot.isVisible(), false);
  await page.evaluate(() => {
    const host = document.getElementById('chat-question-popover');
    host.replaceChildren(); host.style.display = 'none';
  });
  assert.equal(await slot.isVisible(), true);
  await page.evaluate(() => {
    const f = window.planFixture;
    f.getActiveQueuedPrompts().push({
      message: "Also check the narrow desktop window.",
    });
    f.renderQueuedPromptsPanel();
    window.backgroundSpawnDockMap = new Map([
      [
        "layout",
        {
          id: "layout",
          sessionId: window.activeChatSessionId,
          status: "running",
          startedAt: Date.now(),
          events: [],
          prompt: "Check the desktop layout",
        },
      ],
    ]);
    f.renderBackgroundSpawnDock();
  });
  await page.waitForTimeout(250);
  const rect = async (sel) => {
    const r = await page.locator(sel).first().boundingBox();
    assert.ok(r?.height > 0, sel);
    return r;
  };
  const above = async (a, b) => {
    const x = await rect(a),
      y = await rect(b);
    assert.ok(
      x.y + x.height <= y.y + 1,
      `${a} overlaps ${b}: ${x.y + x.height} > ${y.y}`,
    );
  };
  const check = async () => {
    assert.equal(await page.locator('#background-spawn-dock').count(), 0);
    assert.equal(await page.locator('#drawerToggle').getAttribute('data-agent-count'), '1');
    await above("#desktop-plan-slot", ".queued-item-text");
    await above(".queued-item-text", "#chat-input");
    await page.locator(".queued-steer-btn").click({ trial: true });
  };
  await check();
  await shot("after-combined");
  await slot.locator('button').click();
  assert.equal(await slot.locator('.progress-item').count(), 0);
  await slot.getByText('Check spacing around the composer').waitFor();
  await spinner();
  await shot('compact');
  await slot.locator('button').click();
  await browser.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].setSize(960, 650));
  await check();
  await toolbar(false);
  await beside('.chat-attach-btn');
  await detached();
  await check();
  await page.evaluate(() => {
    const f = window.planFixture;
    f.getSessionStreamState(
      window.activeChatSessionId,
    ).runtimeProgressState.items[1].status = "done";
    f.renderProgressPanel();
  });
  await slot.getByText('Step 3 of 3').waitFor();
  await page.locator("#chat-input").fill("/");
  await page.evaluate(() => window.planFixture.renderSlashCommandPopover("/"));
  await page
    .locator("#chat-slash-command-popover .chat-slash-command-item")
    .first()
    .waitFor();
  await above(".queued-item-text", "#chat-slash-command-popover");
  await page
    .locator("#chat-slash-command-popover button")
    .first()
    .click({ trial: true });
  await page.locator("#chat-input").fill("");
  await page.evaluate(() => window.planFixture.renderSlashCommandPopover(""));
  await page.locator(".queued-remove-btn").click();
  await slot.getByText('Step 3 of 3').waitFor();
  assert.equal(await page.locator(".queued-item").count(), 0);
  await page.evaluate(() => {
    window._sessionThinking[window.activeChatSessionId] = false;
    window.planFixture.renderChatMessages();
  });
  assert.equal(await slot.isVisible(), false);
  assert.equal(
    await page
      .locator("#desktop-composer-shelf")
      .evaluate((e) => e.offsetHeight),
    0,
  );
  await toolbar(true);
  await beside('.agent-toggle .chat-attach-btn');
  await area.getByRole('button', { name: 'Permissions: Lite', exact: true }).waitFor();
  await access.click();
  await area.getByRole('dialog', { name: 'Composer permissions' }).waitFor();
  await page.keyboard.press('Escape');
  // The fixed height contract below measures the default theme, not palette-specific padding.
  if (theme) await page.evaluate(() => window.PROM_THEME_ENGINE.setTheme('p1'));
  await shot("empty");
  if (out) await area.screenshot({ path: path.join(out, 'composer.png') });
  const input = page.locator("#chat-input");
  const emptyHeight = (await area.boundingBox()).height;
  assert.ok(emptyHeight < 95, `empty composer is ${emptyHeight}px`);
  await input.fill("First line\nSecond line\nThird line\nFourth line");
  const grownHeight = (await area.boundingBox()).height;
  assert.ok(grownHeight > emptyHeight + 40);
  assert.ok(await input.evaluate((e) => e.scrollHeight <= e.clientHeight + 1));
  await above("#chat-input", ".agent-toggle .chat-attach-btn");
  await input.fill("");
  assert.ok(Math.abs((await area.boundingBox()).height - emptyHeight) <= 1);
  assert.equal(await area.locator('.ea-composer-plus, .ea-composer-add-menu').count(), 0);
  const attach = area.getByRole('button', { name: 'Attach file(s)', exact: true });
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), attach.click()]);
  assert.equal(await chooser.element().getAttribute('id'), 'chat-file-input');
  assert.equal(chooser.isMultiple(), true);
  console.log(`Empty ${emptyHeight}px, four lines ${grownHeight}px; paperclip opened the native multi-file picker directly`);
  await page.route('**/api/settings/security', route => route.fulfill({ json: { toolPermissionMode: 'default' } }));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await area.getByRole('button', { name: 'Permissions: Default', exact: true }).waitFor();
  await browser.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].setSize(1440, 920));
  if (theme) await page.evaluate(id => window.PROM_THEME_ENGINE.setTheme(id), theme);
  const badge = page.locator('#drawerToggle');
  const count = async n => page.waitForFunction(n => Number(document.querySelector('#drawerToggle').dataset.agentCount || 0) === n, n);
  const left = 'desktop-plan-preview', right = 'review', hidden = 'research';
  await page.evaluate(({left,right,hidden}) => {
    const w = window.__PROM_MULTI_CHAT_WORKSPACE;
    const f = window.planFixture;
    for (const [id, title] of [[left,'Desktop chat layout'], [right,'Review changes'], [hidden,'Research']]) {
      const history = [{role:'user', content:title, ts:Date.now()}];
      if (id !== left) window.chatSessions.push({id,title,history,messages:history,processLog:[],createdAt:Date.now()});
      window._sessionThinking[id] = true;
      const st = f.getSessionStreamState(id);
      st.turnStartedAt = Date.now() - 19000;
      st.runtimeProgressState = {source:'declared',activeIndex:1,items:[
        {text:'Inspect the current layout',status:'done'},
        {text:id === left ? 'Verify tab switching' : title,status:'in_progress'},
        {text:'Capture the results',status:'pending'}]};
    }
    w.openInNewTab(right,'Review changes');
  }, {left,right,hidden});
  const active = async id => page.waitForFunction(id => window.activeChatSessionId === id, id);
  const tab = async id => { await page.locator(`[data-tab-open="${id}"]`).click(); await active(id); };
  const event = (sessionId,bgId,done=false) => page.evaluate(({sessionId,bgId,done}) => {
    const f = window.planFixture;
    f[done ? 'completeBackgroundSpawnLane' : 'pushBackgroundSpawnEvent']({sessionId,bgId,eventType:'status',state:done?'completed':'running',task:'Check '+bgId});
  },{sessionId,bgId,done});
  await active(right);
  await count(0);
  await event(right,'review-a'); await event(right,'review-b'); await count(2);
  await page.evaluate(id => window.__PROM_MULTI_CHAT_WORKSPACE.openInNewTab(id,'Research'), hidden);
  await active(hidden); await event(hidden,'excluded'); await count(1);
  await event(right,'review-b',true); await event(left,'extra');
  await tab(right); await count(1);
  await tab(left); await count(2);
  await slot.getByText('Verify tab switching').waitFor();
  await slot.locator('button').click();
  for (const id of [right,left,right,left]) { await tab(id); await count(id === left ? 2 : 1); }
  assert.equal(await slot.locator('button').getAttribute('aria-expanded'),'false');
  await page.evaluate(id => window.__PROM_MULTI_CHAT_WORKSPACE.openSide(id), right);
  await count(3);
  await page.locator('.side-chat-pane .desktop-plan-card').getByText('Review changes').waitFor();
  await badge.click();
  const rows = page.locator('.desktop-source-picker button');
  assert.deepEqual(await rows.locator('b').allTextContents(), ['2 agents','1 agent']);
  assert.deepEqual(await rows.locator('small').allTextContents(), ['Left pane','Right pane']);
  assert.equal(await rows.locator('svg').count(), 2);
  assert.equal(await page.getByText('Retry loading',{exact:true}).count(),0);
  await borderless(page.locator('.desktop-source-picker'));
  await borderless(page.locator('.side-chat-pane .desktop-plan-card'));
  await shot('split');
  await event(right,'review-a',true); await count(2);
  assert.deepEqual(await rows.locator('b').allTextContents(), ['2 agents','']);
  for (const id of [right,left]) {
    if (id === left) await badge.click();
    await page.locator(`[data-source-chat="${id}"]`).click();
    await page.locator('#right-panel.open').waitFor();
    await page.evaluate(() => window.refreshSourcePanel());
    await page.waitForTimeout(300);
    assert.deepEqual(await page.evaluate(() => [window.activeChatSessionId,window.__prometheusSourcePanelContext.sessionId,window.planFixture.sourcePanelActiveSessionId()]),[left,id,id]);
  }
  await page.locator('#source-panel-close').click();
  await event(left,'layout',true); await event(left,'extra',true); await count(0);
  await badge.click(); assert.equal(await rows.count(),2);
  await page.keyboard.press('Escape'); assert.equal(await rows.count(),0);
  await page.evaluate(() => window.__PROM_MULTI_CHAT_WORKSPACE.closeSide());
  await page.evaluate(({right,left}) => {
    window.sideChatLinks = [{id:right,parentSessionId:left,title:'Review changes'}];
    window.showSideChatSplit(right);
  }, {right,left});
  await event(right,'native-side'); await count(1);
  await badge.click(); await rows.nth(1).click();
  await page.evaluate(() => window.openSourcePanelWork('background','native-side'));
  await page.locator('.background-agent-side-pane').waitFor({timeout:3000});
  assert.equal(await page.evaluate(() => window.backgroundAgentDetailId), 'native-side');
  await page.evaluate(() => window.closeBackgroundAgentDetail());
  await page.locator('#source-panel-close').click();
  await tab(hidden); await count(1);
  await badge.click(); await page.locator('#right-panel.open').waitFor();
  assert.equal(await rows.count(),0);
  console.log('PASS: Electron tabs, hidden lifecycle, split plans, live picker, both Sources contexts, zero and exit');
  assert.deepEqual(errors, []);
  console.log(
    "PASS: desktop plan, queue, agent toggle, slash suggestions, narrow window, progress update and cleanup",
  );
} finally {
  await browser.close();
}
