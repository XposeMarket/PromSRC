// A docked Canvas/browser narrows the chat column below 620px, which switches the
// desktop composer to its narrow rules (desktop-browser-layout.css). Those rules gave
// the model picker `width: 100%`. In the connected-agents composer
// (.ea-minimal-composer, a flex row built by external-agent-composer.js) that meant
// the whole footer, so the model picker filled the row and pushed the mic and
// Send/Stop out of the card (Dec 2026, in-app browser open). Covers that flex row
// and the default grid composer, with and without the agent picker. Real desktop
// cascade (desktop-entry.css), composer markup shaped like web-ui/index.html.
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

  const attach = '<span class="chat-attachment-controls"><button class="chat-attach-btn">A</button><button>S</button></span>';
  const voice = '<button class="chat-voice-btn" id="chat-voice-btn" type="button">M</button>';
  const input = '<div class="chat-composer-input-wrap" id="chat-composer-input-wrap"><textarea id="chat-input" rows="1" placeholder="Prom is working. Enter steers it in, Ctrl+Enter queues it."></textarea></div>';
  const send = '<button class="send-btn" id="send-btn">S</button>';
  const hint = '<div class="chat-hint" style="margin:0;flex:1"><span id="token-count-badge">12.4k tokens</span></div>';
  const model = `<div class="chat-model-switcher-wrap">
      <button id="model-switcher-btn" style="background:none;border:none;padding:0;cursor:pointer;font-size:11px;display:inline-flex;align-items:center;gap:3px">
        <span id="chat-model-name"><span class="composer-model-title">Claude Opus 5.5</span> <span class="composer-model-effort">High</span></span>
      </button>
      <button id="chat-context-window-btn" class="chat-context-window-btn" type="button"><span class="chat-context-window-dot"></span></button>
    </div>`;
  const picker = '<div class="ea-switcher" id="ea-agent-switcher"><button type="button" class="ea-switcher-btn"><span class="ea-switcher-name">Prometheus</span><span class="ea-caret">▾</span></button><span class="ea-quiet-line">Prometheus runs this chat in …/some/long/project/folder</span></div>';

  // minimal = the connected-agents layout: external-agent-composer.js moves the
  // attachments, mic and Send into the footer (.agent-toggle) next to the model.
  const composer = ({ minimal, agentPicker }) => minimal
    ? `<div class="chat-input-area ea-minimal-composer" id="area">
        <div class="chat-input-row">${input}</div>
        <div class="agent-toggle" style="margin-bottom:0;margin-top:6px">${attach}${agentPicker ? picker : ''}${hint}${model}${voice}${send}</div>
      </div>`
    : `<div class="chat-input-area" id="area">
        <div class="chat-input-row">${attach}${voice}${input}${send}</div>
        <div class="agent-toggle" style="margin-bottom:0;margin-top:6px">${agentPicker ? picker : ''}${hint}${model}</div>
      </div>`;

  const measure = async ({ workspaceWidth, panelWidth, minimal, agentPicker }) => {
    const panel = panelWidth
      ? `<div class="right-panel open canvas-open" id="right-panel" style="width:${panelWidth}px"><div id="canvas-panel"></div></div>`
      : '';
    await page.setContent(`<!doctype html><link rel="stylesheet" href="http://desktop-fixture.test/src/styles/desktop-entry.css">
      <style>html,body{margin:0;height:100%}</style>
      <div class="workspace" style="width:${workspaceWidth}px;height:900px;display:flex;flex:none">
        <div class="center-col" id="centerCol"><div class="main-shell-wrap"><div class="main-shell"><div id="chat-view">
          ${composer({ minimal, agentPicker })}
        </div></div></div></div>
        ${panel}
      </div>`);
    if (panelWidth) await page.evaluate(() => document.body.classList.add('right-canvas-open'));
    await page.waitForFunction(() => document.styleSheets.length > 0 && [...document.styleSheets].every((s) => { try { return !!s.cssRules; } catch { return false; } }));
    await page.waitForTimeout(150);
    return page.evaluate(() => {
      const box = (sel) => {
        const el = document.querySelector(sel);
        if (!el || getComputedStyle(el).display === 'none') return null;
        const b = el.getBoundingClientRect();
        return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width };
      };
      return {
        chat: Math.round(document.getElementById('centerCol').getBoundingClientRect().width),
        area: box('#area'),
        attach: box('.chat-attachment-controls'),
        picker: box('#ea-agent-switcher'),
        model: box('.chat-model-switcher-wrap'),
        voice: box('#chat-voice-btn'),
        send: box('#send-btn'),
      };
    });
  };

  const assertRowFits = (label, m, { agentPicker }) => {
    if (process.env.DEBUG_COMPOSER_ROW) console.log(label, JSON.stringify(m));
    assert.ok(m.area, `${label}: composer must render`);
    const keys = ['attach', 'model', 'voice', 'send', ...(agentPicker ? ['picker'] : [])];
    for (const key of keys) {
      const b = m[key];
      assert.ok(b && b.width > 0, `${label}: ${key} must be visible`);
      assert.ok(b.left >= m.area.left - 0.5 && b.right <= m.area.right + 0.5,
        `${label}: ${key} must stay inside the composer card (${Math.round(b.left)}-${Math.round(b.right)} vs card ${Math.round(m.area.left)}-${Math.round(m.area.right)}, chat ${m.chat}px)`);
    }
    // One control row: nothing lands on an extra row above or below Send.
    const mid = (b) => (b.top + b.bottom) / 2;
    for (const key of keys) assert.ok(Math.abs(mid(m[key]) - mid(m.send)) <= 8, `${label}: ${key} must share Send's row`);
    assert.ok(m.model.right <= m.voice.left + 0.5 && m.voice.right <= m.send.left + 0.5, `${label}: model, mic and Send must not overlap`);
  };

  for (const minimal of [true, false]) {
    const layout = minimal ? 'agents composer' : 'grid composer';
    // Docked Canvas/browser leaves a narrow chat column (the reported case is ~600px).
    for (const [workspaceWidth, panelWidth] of [[1600, 980], [1400, 820], [1300, 960]]) {
      for (const agentPicker of [false, true]) {
        const m = await measure({ workspaceWidth, panelWidth, minimal, agentPicker });
        assert.ok(m.chat <= 620, `fixture must hit the narrow composer (chat ${m.chat}px)`);
        assertRowFits(`${layout}, chat ${m.chat}px${agentPicker ? ' + agent picker' : ''}`, m, { agentPicker });
      }
    }
    // Wide chat (no docked panel) keeps the same row intact.
    const wide = await measure({ workspaceWidth: 1400, panelWidth: 0, minimal, agentPicker: false });
    assertRowFits(`${layout}, wide chat`, wide, { agentPicker: false });
  }

  // New-chat landing beside a docked Canvas (Raul, Dec 4 2026): the P1 mark, status
  // card, usage line and "Chat · This PC" caption sat ~18px inside the composer's
  // edges, because the empty-landing track was a % that each element resolved
  // against a different box. All five must share the composer's left and right edge.
  const landing = async ({ workspaceWidth, panelWidth }) => {
    const panel = panelWidth
      ? `<div class="right-panel open canvas-open" id="right-panel" style="width:${panelWidth}px"><div id="canvas-panel"></div></div>`
      : '';
    await page.setContent(`<!doctype html><link rel="stylesheet" href="http://desktop-fixture.test/src/styles/desktop-entry.css">
      <style>html,body{margin:0;height:100%}</style>
      <div class="workspace" style="width:${workspaceWidth}px;height:900px;display:flex;flex:none">
        <div class="center-col" id="centerCol"><div class="main-shell-wrap"><div class="main-shell"><div id="chat-view" class="chat-empty has-chat-welcome">
          <div id="chat-welcome" class="chat-welcome chat-welcome-glance"><div class="pm-glance">
            <div class="pm-glance-head">P1 Morning</div><div class="pm-glance-card">2 running</div><div class="pm-glance-usage">Claude 13% left</div>
          </div></div>
          ${composer({ minimal: true, agentPicker: true })}
          <div id="chat-new-context-dock" class="chat-new-context-dock ea-composer-caption"><button class="chat-new-context-trigger">Chat</button></div>
        </div></div></div></div>
        ${panel}
      </div>`);
    if (panelWidth) await page.evaluate(() => document.body.classList.add('right-canvas-open', 'right-canvas-docked'));
    await page.waitForFunction(() => [...document.styleSheets].every((s) => { try { return !!s.cssRules; } catch { return false; } }));
    await page.waitForTimeout(150);
    return page.evaluate(() => {
      const out = { chat: Math.round(document.getElementById('centerCol').getBoundingClientRect().width) };
      for (const [k, sel] of [['glance', '.pm-glance'], ['card', '.pm-glance-card'], ['usage', '.pm-glance-usage'], ['composer', '#area'], ['caption', '#chat-new-context-dock']]) {
        const b = document.querySelector(sel).getBoundingClientRect();
        out[k] = { left: Math.round(b.left), right: Math.round(b.right) };
      }
      return out;
    });
  };
  // Narrow only: the wide landing is centered by the page shell, which this fixture omits.
  for (const [workspaceWidth, panelWidth] of [[1600, 980], [1300, 900]]) {
    const m = await landing({ workspaceWidth, panelWidth });
    if (process.env.DEBUG_COMPOSER_ROW) console.log('landing', JSON.stringify(m));
    for (const k of ['glance', 'card', 'usage', 'caption']) {
      assert.ok(Math.abs(m[k].left - m.composer.left) <= 1 && Math.abs(m[k].right - m.composer.right) <= 1,
        `new-chat landing, chat ${m.chat}px: ${k} ${m[k].left}-${m[k].right} must share the composer's edges ${m.composer.left}-${m.composer.right}`);
    }
  }

  console.log('desktop narrow composer: model, mic and Send/Stop stay inside the card beside a docked panel (agents + grid composers, with and without the agent picker); new-chat landing shares the composer edges');
} finally {
  await browser.close();
}
