// Named subagent end-of-turn file cards, desktop (1440x900) + mobile (390x844),
// real web-ui served offline with a mocked gateway. The chat/runs responses are
// produced by the real backend helper (agent-chat-task-file-changes.ts) from
// fixture task sessions, so this covers data identity and rendering together.
// Run: npx tsx scripts/test-subagent-turn-file-cards.mjs
// Red check: SUBAGENT_CARDS_WEB=<old checkout>/web-ui npx tsx scripts/test-subagent-turn-file-cards.mjs
// Screenshots: SUBAGENT_CARDS_SHOTS=<dir>
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

let step = 'imports';
const at = (label) => { step = label; };

const card = (file, checkpointId) => ({
  summary: { fileCount: 1, insertions: 3, deletions: 1 },
  files: [{ path: `C:/workspace/${file}`, displayPath: file, status: 'modified', insertions: 3, deletions: 1 }],
  checkpoint: { id: checkpointId, createdAt: 1, snapshotCount: 1, restoreSnapshotIds: [`snap_${checkpointId}`] },
});
const histories = {
  task_A1: [{ role: 'user', content: 'Update the ledger' }, { role: 'assistant', content: 'done', fileChanges: card('pr-steward/ledger.md', 'ckpt_A1') }],
  task_A3: [{ role: 'user', content: 'Check only' }, { role: 'assistant', content: 'nothing to change' }],
  task_B1: [{ role: 'assistant', content: 'B work', fileChanges: card('agent-b/secret-b.md', 'ckpt_B1') }],
};
const tasks = {
  A1: { id: 'A1', title: 'Ledger update run', subagentProfile: 'agent_a', status: 'complete', finalSummary: 'Ledger updated.', journal: [], startedAt: Date.now() - 60000, completedAt: Date.now() - 50000 },
  A3: { id: 'A3', title: 'Read-only check run', subagentProfile: 'agent_a', status: 'complete', finalSummary: 'Nothing changed.', journal: [], startedAt: Date.now() - 40000, completedAt: Date.now() - 30000 },
  B1: { id: 'B1', title: 'B run', subagentProfile: 'agent_b', status: 'complete', journal: [] },
  // Scheduled run: executes in the agent chat session, so no task_S1 session; its card lives on its completion row.
  S1: { id: 'S1', title: 'Scheduled sweep run', subagentProfile: 'agent_a', status: 'complete', finalSummary: 'Sweep done.', journal: [], startedAt: Date.now() - 20000, completedAt: Date.now() - 10000 },
};
const t0 = Date.now() - 100000;
const rawRows = [
  { id: 'u1', agentId: 'agent_a', role: 'user', content: 'Review PR 1 and update the ledger.', ts: t0, metadata: { source: 'main_agent_dispatch', taskId: 'A1' } },
  { id: 'c1', agentId: 'agent_a', role: 'agent', content: 'Merged **PR 1** and updated the ledger.', ts: t0 + 1000, metadata: { source: 'main_agent_dispatch', taskId: 'A1', success: true } },
  { id: 'u2', agentId: 'agent_a', role: 'user', content: 'Direct question: tweak the notes file.', ts: t0 + 2000, metadata: { source: 'subagent_chat' } },
  { id: 'c2', agentId: 'agent_a', role: 'agent', content: 'Tweaked the notes.', ts: t0 + 3000, metadata: { source: 'subagent_chat', success: true, fileChanges: card('notes/direct.md', 'ckpt_direct') } },
  { id: 'u3', agentId: 'agent_a', role: 'user', content: 'Read-only check.', ts: t0 + 4000, metadata: { source: 'main_agent_dispatch', taskId: 'A3' } },
  { id: 'c3', agentId: 'agent_a', role: 'agent', content: 'Checked; *nothing* needed changing.', ts: t0 + 5000, metadata: { source: 'main_agent_dispatch', taskId: 'A3', success: true } },
  { id: 's1', agentId: 'agent_a', role: 'agent', content: 'Scheduled sweep finished.', ts: t0 + 5500, metadata: { source: 'schedule', taskId: 'S1', success: true, fileChanges: card('sched/sweep.md', 'ckpt_S1') } },
  { id: 'c4', agentId: 'agent_a', role: 'agent', content: 'Row that points at another agent run.', ts: t0 + 6000, metadata: { source: 'main_agent_dispatch', taskId: 'B1', success: true } },
];
const liveRow = { id: 'c5', agentId: 'agent_a', role: 'agent', content: 'Live completion arrived.', ts: Date.now(), metadata: { source: 'main_agent_dispatch', taskId: 'A9', success: true, fileChanges: card('live/after-ws.md', 'ckpt_live') } };

function fail(error) {
  console.error(`subagent-turn-file-cards failed at "${step}"`);
  console.error(error);
  process.exit(1);
}

async function main() {
  at('imports');
  const { chromium } = await import('playwright');
  const helper = await import('../src/gateway/agents-runtime/agent-chat-task-file-changes.ts');
  const deps = {
    loadTask: (id) => tasks[id] || null,
    ownsTask: (agentId, task) => String(task?.subagentProfile || '') === agentId,
    readHistory: (sid) => histories[sid] || null,
  };
  const web = path.resolve(process.env.SUBAGENT_CARDS_WEB || 'web-ui');
  const shots = process.env.SUBAGENT_CARDS_SHOTS || '';
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const purifyFile = path.join(path.dirname(createRequire(import.meta.url).resolve('dompurify')), 'purify.min.js');
  const agents = [{ id: 'agent_a', name: 'Steward A', model: 'fixture' }, { id: 'agent_b', name: 'Builder B', model: 'fixture' }];

  const browser = await chromium.launch();
  try {
    for (const surface of (process.env.SUBAGENT_CARDS_SURFACES || 'desktop,mobile').split(',')) {
      at(`${surface}: open`);
      const mobile = surface === 'mobile';
      const context = await browser.newContext(mobile
        ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }
        : { viewport: { width: 1440, height: 900 } });
      if (mobile) await context.addInitScript(() => { try { localStorage.setItem('pm_force_mobile', '1'); localStorage.setItem('pm_device_token', 'fixture'); } catch {} });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('dialog', (d) => d.accept());
      if (process.env.SUBAGENT_CARDS_DEBUG) page.on('console', (msg) => { if (['error', 'warning'].includes(msg.type())) console.log('CONSOLE', msg.type(), msg.text().slice(0, 300)); });
      let socket;
      let rows = rawRows.slice();
      const restores = [];
      let chatGets = 0;
      let liveViaWs = false;
      await page.routeWebSocket('**/*', (ws) => { socket = ws; });
      await page.route('**/*', async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (url.origin !== 'http://localhost:47283') return route.abort();
        if (req.isNavigationRequest() && req.frame().parentFrame()) return route.fulfill({ contentType: 'text/html', body: '<!doctype html>' });
        const p = url.pathname;
        if (p.endsWith('/vendor/dompurify/purify.min.js')) return route.fulfill({ path: purifyFile });
        if (p.startsWith('/api/')) {
          if (process.env.SUBAGENT_CARDS_DEBUG) console.log('API', req.method(), p + url.search);
          let data = { success: true, authenticated: true, accountRequired: false, nextStep: 'done', modelConnected: true, paired: true, tasks: [], sessions: [], projects: [], items: [], messages: [], runs: [] };
          const m = p.match(/^\/api\/agents\/([^/]+)(\/.*)?$/);
          if (p === '/api/agents') data.agents = agents;
          else if (p === '/api/canvas/history/restore') { restores.push(JSON.parse(req.postData() || '{}')); data = { success: true, restored: ['C:/workspace/x'], deleted: [] }; }
          else if (m) {
            const [, agentId, rest = ''] = m;
            if (rest === '/chat') { chatGets++; data.messages = helper.hydrateAgentChatTaskFileChanges(agentId, rows.filter((r) => r.agentId === agentId), deps); }
            else if (rest === '/runs') data.runs = Object.values(tasks).filter((t) => t.subagentProfile === agentId).map((t) => ({ ...t, taskId: t.id }));
            else if (rest.startsWith('/runs/')) {
              const id = decodeURIComponent(rest.slice(6));
              const task = tasks[id];
              if (!task || task.subagentProfile !== agentId) return route.fulfill({ status: 404, json: { success: false } });
              // Same call as the router: the already owner-checked task, then this agent's chat rows.
              data = { success: true, agentId, task, run: { ...task, taskId: id }, evidenceBus: null, fileChanges: helper.runDetailFileChanges(agentId, task, { chatHistory: () => rows.filter((r) => r.agentId === agentId), readHistory: deps.readHistory }) };
            } else if (rest === '') data.agent = agents.find((a) => a.id === agentId);
          }
          return route.fulfill({ json: data });
        }
        const file = path.resolve(web, '.' + (p === '/' || p === '/mobile' ? '/index.html' : p));
        if (file.startsWith(web + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) return route.fulfill({ path: file });
        if (process.env.SUBAGENT_CARDS_DEBUG) console.log('404', p);
        return route.fulfill({ status: 404, body: '' });
      });

      const chatHostSel = mobile ? '#pm-sa-chat-list' : '#subagent-chat-messages';
      const cardSel = mobile ? '.pm-file-changes-card' : '.file-changes-card';
      const undoSel = mobile ? '[data-pm-restore-checkpoint]' : '.file-change-restore-btn';
      const openChat = async () => {
        if (mobile) {
          // The cold mobile route can paint its locked chat before the shell
          // settles (pre-existing, unrelated to this fix); re-enter the route
          // like a user would if the history did not appear.
          for (let attempt = 0; attempt < 3; attempt++) {
            if (attempt === 0) await page.goto('http://localhost:47283/#mobile/subagents/agent_a/chat', { waitUntil: 'domcontentloaded' });
            else {
              await page.evaluate(() => { location.hash = '#mobile/subagents/agent_a'; });
              await page.waitForTimeout(400);
              await page.evaluate(() => { location.hash = '#mobile/subagents/agent_a/chat'; });
            }
            const ok = await page.locator(chatHostSel).getByText('Tweaked the notes.').first().waitFor({ state: 'attached', timeout: 6000 }).then(() => true, () => false);
            if (ok) break;
          }
        } else {
          await page.goto('http://localhost:47283/?desktop=1', { waitUntil: 'domcontentloaded' });
          await page.waitForFunction(() => !document.body.classList.contains('auth-pending') && typeof window.openSession === 'function' && typeof window.setMode === 'function', null, { timeout: 15000 });
          await page.evaluate(async () => {
            await window.setMode('subagents');
            await import('/src/pages/SubagentsPage.js');
            await window.refreshSubagents(); await window.openSubagentDetail('agent_a'); await window.switchSubagentTab('chat', 'agent_a');
          });
        }
        const host = page.locator(chatHostSel);
        await host.getByText('Tweaked the notes.').first().waitFor({ state: 'attached', timeout: 15000 });
        if (process.env.SUBAGENT_CARDS_DEBUG) console.log(await host.getByText('Tweaked the notes.').first().evaluate((el) => {
          const out = []; for (let n = el; n; n = n.parentElement) { const s = getComputedStyle(n); if (s.display === 'none' || s.visibility === 'hidden' || n.hidden || n.offsetHeight === 0) out.push(`${n.tagName}.${n.className}#${n.id} d=${s.display} v=${s.visibility} h=${n.offsetHeight}`); } return out.join('\n');
        }));
        await host.getByText('Tweaked the notes.').first().waitFor({ state: 'visible', timeout: 15000 });
        return host;
      };
      const cardFiles = async (host) => host.locator(cardSel).evaluateAll((els) => els.map((el) => el.innerText.replace(/\s+/g, ' ')));
      const undoIds = async (host) => host.locator(undoSel).evaluateAll((els, m) => els.map((el) => m
        ? el.getAttribute('data-pm-restore-checkpoint')
        : (el.getAttribute('onclick') || '').match(/restoreWorkspaceCheckpointFromDiff\((.*?),/)?.[1]?.replace(/["']/g, '')), mobile);

      try {
        at(`${surface}: chat cards on open`);
        let host = await openChat();
        await host.locator(cardSel).first().waitFor({ state: 'visible', timeout: 8000 });
        let files = await cardFiles(host);
        assert.equal(files.length, 3, `exactly three turns changed files: ${JSON.stringify(files)}`);
        assert.ok(files[0].includes('ledger.md') && files[1].includes('direct.md') && files[2].includes('sweep.md'), JSON.stringify(files));
        assert.deepEqual(await undoIds(host), ['ckpt_A1', 'ckpt_direct', 'ckpt_S1']);
        const text = await host.innerText();
        assert.ok(!text.includes('secret-b.md'), 'another agent run never shows here');
        assert.ok((await host.locator('strong', { hasText: 'PR 1' }).count()) >= 1, 'markdown still renders');
        // Cards sit on their own completion row, never on user rows or the no-edit run.
        const owners = await host.locator(cardSel).evaluateAll((els) => els.map((el) => (el.closest('.msg-shell, .pm-msg')?.innerText || '').slice(0, 80)));
        assert.ok(owners[0].includes('Merged') && owners[1].includes('Tweaked'), JSON.stringify(owners));
        if (shots) await page.screenshot({ path: path.join(shots, `${surface}-chat.png`) });

        at(`${surface}: undo targets the exact checkpoint`);
        await host.locator(undoSel).first().click();
        if (!mobile) {
          await page.locator('#__sc-confirm-ok').click({ timeout: 4000 });
        }
        await page.waitForFunction((n) => n, restores.length > 0 || null, { timeout: 100 }).catch(() => {});
        for (let i = 0; i < 40 && !restores.length; i++) await page.waitForTimeout(100);
        assert.deepEqual(restores.map((r) => r.checkpoint_id), ['ckpt_A1']);

        at(`${surface}: live WS completion`);
        rows = [...rawRows, liveRow];
        if (socket) socket.send(JSON.stringify({ type: 'subagent_chat_message', agentId: 'agent_a', message: liveRow }));
        liveViaWs = await host.getByText('Live completion arrived.').first().waitFor({ state: 'attached', timeout: 10000 }).then(() => true, () => false);
        if (!liveViaWs) throw new Error(`${surface} did not render the WS completion`);
        await host.locator(cardSel, { hasText: 'after-ws.md' }).first().waitFor({ state: 'visible', timeout: 8000 });

        at(`${surface}: reopen`);
        const before = chatGets;
        if (mobile) { await page.reload(); host = await openChat(); } else { host = await openChat(); }
        assert.ok(chatGets > before);
        files = await cardFiles(host);
        assert.equal(files.length, 4, JSON.stringify(files));
        assert.deepEqual(await undoIds(host), ['ckpt_A1', 'ckpt_direct', 'ckpt_S1', 'ckpt_live']);

        at(`${surface}: Runs detail`);
        if (mobile) {
          await page.goto('http://localhost:47283/#mobile/subagents/agent_a', { waitUntil: 'domcontentloaded' });
          await page.getByText('Runs', { exact: true }).first().click({ timeout: 10000 });
          await page.locator('[data-sa-run-id="A1"]').first().click({ timeout: 10000 });
        } else {
          await page.evaluate(async () => { await window.switchSubagentTab('runs', 'agent_a'); });
          await page.getByText('Ledger update run').first().click({ timeout: 10000 });
        }
        const runCard = page.locator(mobile ? '.pm-sa-run-file-changes' : '.subagent-run-file-changes');
        await runCard.first().waitFor({ state: 'visible', timeout: 8000 });
        assert.ok((await runCard.first().innerText()).includes('ledger.md'));
        if (shots) await page.screenshot({ path: path.join(shots, `${surface}-run.png`) });

        at(`${surface}: Runs Restore targets the exact checkpoint`);
        restores.length = 0;
        await runCard.first().locator(undoSel).first().click({ timeout: 5000 });
        if (!mobile) await page.locator('#__sc-confirm-ok').click({ timeout: 4000 });
        for (let i = 0; i < 40 && !restores.length; i++) await page.waitForTimeout(100);
        assert.deepEqual(restores.map((r) => r.checkpoint_id), ['ckpt_A1'], 'Runs Restore posts exactly this run checkpoint');
        // No-edit run: open it and expect no card.
        if (mobile) await page.locator('[data-sa-run-id="A3"]').first().click({ timeout: 10000 });
        else await page.getByText('Read-only check run').first().click({ timeout: 10000 });
        await page.getByText('Nothing changed.').first().waitFor({ state: 'visible', timeout: 8000 });
        const runText = await page.locator(mobile ? '[data-sa-run-id="A3"]' : 'article', { hasText: 'Read-only check run' }).first().innerText();
        assert.ok(!runText.includes('changed') || runText.includes('Nothing changed.'));
        assert.equal(await page.locator(`${mobile ? '[data-sa-run-id="A3"]' : 'article:has-text("Read-only check run")'} ${mobile ? '.pm-sa-run-file-changes' : '.subagent-run-file-changes'}`).count(), 0);

        at(`${surface}: scheduled run card in Runs`);
        if (mobile) await page.locator('[data-sa-run-id="S1"]').first().click({ timeout: 10000 });
        else await page.getByText('Scheduled sweep run').first().click({ timeout: 10000 });
        const schedCard = page.locator(`${mobile ? '[data-sa-run-id="S1"]' : 'article:has-text("Scheduled sweep run")'} ${mobile ? '.pm-sa-run-file-changes' : '.subagent-run-file-changes'}`);
        await schedCard.first().waitFor({ state: 'visible', timeout: 8000 });
        assert.ok((await schedCard.first().innerText()).includes('sweep.md'));
        restores.length = 0;
        await schedCard.first().locator(undoSel).first().click({ timeout: 5000 });
        if (!mobile) await page.locator('#__sc-confirm-ok').click({ timeout: 4000 });
        for (let i = 0; i < 40 && !restores.length; i++) await page.waitForTimeout(100);
        assert.deepEqual(restores.map((r) => r.checkpoint_id), ['ckpt_S1']);
      } catch (e) {
        console.error({ surface, errors, restores, url: page.url(), ids: await page.evaluate(() => [...document.querySelectorAll('[id*="chat"]')].map((e) => `${e.id}:${e.children.length}:${e.innerText.length}`).join(' ')).catch(() => ''), body: (await page.evaluate(() => `${document.body.className} | ${document.body.innerText}`).catch(() => '')).slice(0, 1200) });
        if (process.env.SUBAGENT_CARDS_DEBUG && mobile) console.error('PROBE', await page.evaluate(async () => {
          try { const api = await import('/src/mobile/mobile-api.js'); const rows = await api.loadSubagentChat('agent_a', 80); const ap = await api.loadMobileApprovals('pending'); return `rows=${rows.length} approvals=${ap.length}`; } catch (e) { return `ERR ${e?.message} ${e?.stack}`; }
        }).catch((e) => String(e)));
        if (shots) await page.screenshot({ path: path.join(shots, `${surface}-FAIL.png`) }).catch(() => {});
        throw e;
      }
      assert.deepEqual(errors.filter((e) => !/ResizeObserver/.test(e)), [], `${surface} page errors`);
      console.log(`PASS ${surface}: own completion cards (A1 delegated, direct), none for no-edit/foreign/user rows, Undo -> exact checkpoint, live WS card, reopen, Runs detail card + Restore -> exact checkpoint (delegated + scheduled)`);
      await context.close();
    }
  } finally {
    await browser.close();
  }
}

main().catch(fail);
