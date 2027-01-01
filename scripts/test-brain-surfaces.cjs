// Real app UI in Electron and WebKit; disposable owner and gateway fixtures only.
const fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path'),
  assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { webkit, _electron } = require('playwright');
const express = require('express');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-ui-'));
const out = path.resolve(process.argv[2] || '.pr/brain-screens');
fs.mkdirSync(out, { recursive: true });
process.env.PROMETHEUS_DATA_DIR = tmp;
process.env.PROMETHEUS_WORKSPACE_DIR = tmp;
// Use the built gateway so its maintenance child also loads compiled JS.
const maintenance = require('../dist/gateway/memory-index/refresh-worker-client');
const { Journal, lanes } = require('../dist/gateway/brain-learning/journal');
const { Coordinator } = require('../dist/gateway/brain-learning/coordinator');
const { review } = require('../dist/gateway/brain-learning/observe');
const { createSecureAccessRouter } = require('../dist/gateway/routes/secure-access.router');
const { SkillsManager } = require('../dist/gateway/skills-runtime/skills-manager');
const { ensureRecallIndexWarm } = require('../dist/gateway/memory-index/recall-index');
const file = path.join(tmp, 'USER.md'),
  raw = '# Profile\n## preferences\n- The project name is Maple [2026-01-01] <!-- m:abcde -->\n';
fs.writeFileSync(file, raw);
ensureRecallIndexWarm(tmp);
const skill = 'invoice-workflow',
  dir = path.join(tmp, 'skills', skill);
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(
  path.join(dir, 'SKILL.md'),
  '---\nname: Ledger\ndescription: Reconcile accounts\n---\nCheck rows.',
);
fs.writeFileSync(
  path.join(dir, 'skill.json'),
  JSON.stringify({
    id: skill,
    name: 'Ledger',
    description: 'Reconcile accounts',
    triggers: ['billing archive', 'invoice workflow'],
    entrypoint: 'SKILL.md',
  }),
);
const manager = new SkillsManager(tmp);
manager.scanSkills();
const j = new Journal(tmp, 'test-owner'),
  map = new Map();
const make = () => new Coordinator(tmp, j, (e) => map.get(e.id), manager);
j.configure('approved', [...lanes]);
function add(text, receipt = {}) {
  const task = String(map.size);
  const id = j.admit({ origin: 'owner', task, turn: task, session: task, message: text, stamp: Date.now() });
  map.set(id, text);
  j.finish(id, { offered: [], read: [], errors: [], outcome: 'unknown', ...receipt });
  return id;
}
add('Prepare report', { errors: ['write_proposal'] });
add('Recreate report', { errors: ['write_proposal'] });
const training = add('invoice export', { read: [skill] });
add('The new project name is Cedar, replace Maple');
review(j, raw, make().resolve);
const svc = make(),
  route = svc.list().find((c) => c.kind === 'routing');
for (const e of [
  training,
  add('invoice export for April', { read: [skill] }),
  add('check billing archive', { offered: [skill] }),
])
  svc.label(route.id, e, 'relevant');
svc.label(route.id, add('water the garden'), 'irrelevant');
const owner = randomBytes(32).toString('hex'),
  device = randomBytes(32).toString('hex');
const app = express(),
  ui = path.resolve(__dirname, '../web-ui');
app.use(express.json());
app.use('/api/secure-access/brain', (_req, res, next) => {
  res.on('finish', () => console.log('review HTTP', res.statusCode));
  next();
});
app.use(
  createSecureAccessRouter(
    undefined,
    {
      ownerToken: () => owner,
      deviceTrusted: () => true,
      verifyDevice: (t) => t === device,
    },
    undefined,
    make,
  ),
);
app.use('/vendor/dompurify', express.static(path.resolve(__dirname, '../node_modules/dompurify/dist')));
app.use('/assets', express.static(path.resolve(__dirname, '../assets')));
app.get('/api/account/status', (_req, res) =>
  res.json({ authenticated: true, accountRequired: false, success: true }),
);
app.get('/mobile', (_req, res) => res.sendFile(path.join(ui, 'mobile.html')));
app.use(express.static(ui));
app.use('/api', (_req, res) =>
  res.json({
    success: true,
    configured: true,
    authenticated: true,
    sessions: [],
    models: [],
    agents: [],
    providers: [],
    messages: [],
    settings: {},
    devices: [],
    items: [],
    tasks: [],
    projects: [],
    enabled: false,
  }),
);
const server = app.listen(0, '127.0.0.1');
async function run(mobile) {
  const url = `http://127.0.0.1:${server.address().port}`;
  const b = mobile
    ? await webkit.launch()
    : await _electron.launch({
        executablePath: require('electron'),
        args: [path.resolve(__dirname, 'desktop-plan-electron.cjs')],
        timeout: 45000,
      });
  try {
    const p = mobile
      ? await b.newPage({
          viewport: { width: 390, height: 844 },
          isMobile: true,
          hasTouch: true,
          deviceScaleFactor: 2,
          colorScheme: 'dark',
          serviceWorkers: 'block',
          userAgent:
            'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1',
        })
      : await b.firstWindow();
    if (mobile) await p.addInitScript((token) => localStorage.setItem('pm_device_token', token), device);
    else {
      await p
        .context()
        .addCookies([
          { name: 'prom_sa_owner', value: owner, domain: '127.0.0.1', path: '/api/secure-access', httpOnly: true },
        ]);
      await p.setViewportSize({ width: 1350, height: 880 });
    }
    const errors = [];
    p.on('pageerror', (e) => errors.push(String(e).slice(0, 120)));
    p.on('console', (e) => {
      if (e.type() === 'error')
        errors.push(
          e
            .text()
            .replace(/\?pt=[a-f0-9]+/g, '')
            .slice(0, 120),
        );
    });
    await p.route('**/*', (r) =>
      r
        .request()
        .url()
        .startsWith(url + '/')
        ? r.continue()
        : r.abort(),
    );
    p.setDefaultTimeout(14000);
    try {
      await p.goto(url + (mobile ? '/mobile#mobile/settings/brain' : '/?desktop=1'), {
        waitUntil: 'domcontentloaded',
        timeout: 45000,
      });
      if (!mobile) {
        await p.waitForFunction(() => typeof window.setSettingsTab === 'function');
        await p.evaluate(() => window.openSettings('brain'));
      }
      await p.locator('.bl-root article').first().waitFor();
      await p.waitForTimeout(650);
      const panel = p.locator('.bl-root');
      assert((await panel.innerText()).includes('Cedar'));
      assert((await panel.innerText()).includes('invoice export'));
      assert.equal(await panel.locator('article').count(), 3);
      assert(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 2));
      await p.screenshot({ path: path.join(out, mobile ? 'mobile.png' : 'desktop.png') });
      if (mobile) {
        const memory = panel.locator('article').filter({ hasText: 'Update a fact' });
        await memory.getByText('Approve change', { exact: true }).click();
        await memory.getByText('Undo', { exact: true }).waitFor();
        assert(fs.readFileSync(file, 'utf8').includes('Cedar'));
        await memory.getByText('Undo', { exact: true }).click();
        await panel.getByText('Memory  /  undone', { exact: true }).waitFor();
        assert.equal(fs.readFileSync(file, 'utf8'), raw);
        await panel.getByText('Save local feedback', { exact: true }).click();
        await panel.getByText(/Pending locally/).waitFor();
        await panel
          .locator('article')
          .filter({ hasText: 'invoice export' })
          .getByText('Decline', { exact: true })
          .click();
        await panel.getByText(/Skills.*declined/).waitFor();
        await panel.getByText('Resolved elsewhere', { exact: true }).click();
        await panel.getByText(/No fix was performed or verified/).waitFor();
        await panel.getByLabel('Learning mode').selectOption('off');
        // Turning it off clears history: Cancel sends nothing, OK sends it.
        let posts = 0;
        p.on('request', (r) => { if (r.method() === 'POST' && r.url().endsWith('/api/secure-access/brain')) posts += 1; });
        p.once('dialog', (d) => d.dismiss());
        await panel.getByText('Save settings', { exact: true }).click();
        assert.equal(posts, 0);
        assert.equal(j.view().mode, 'approved');
        p.once('dialog', (d) => d.accept());
        await panel.getByText('Save settings', { exact: true }).click();
        await panel.getByText(/Off stops intake/).waitFor();
        await p.waitForFunction(() => !document.querySelector('.bl-root article'));
        assert.equal(j.view().mode, 'off');
        assert.equal(j.view().events.length, 0);
      }
      console.log(
        mobile
          ? 'PASS WebKit 390x844: preview, memory approval/undo, pending feedback, decline'
          : 'PASS Electron: three previews',
      );
    } catch (e) {
      console.log('surface', p.url().split('?')[0], (await p.locator('body').innerText()).slice(0, 600));
      await p.screenshot({ path: path.join(out, 'error.png') });
      throw e;
    } finally {
      console.log('console/page errors', errors.length, [...new Set(errors)].slice(0, 6));
      assert(!errors.some((e) => /brain\.js|mountBrain|bl-root/.test(e)));
    }
  } finally {
    await b.close();
  }
}
server.on('listening', async () => {
  try {
    await run(false);
    await run(true);
    const status = maintenance.getMemoryIndexRefreshWorkerStatus;
    const end = Date.now() + 30000;
    while ((status().runningKind || status().queuedJobs || status().queuedWorkspaces) && Date.now() < end)
      await new Promise((r) => setTimeout(r, 100));
    assert(!status().lastError, status().lastError);
    assert(!status().runningKind && !status().queuedJobs && !status().queuedWorkspaces);
    console.log('Memory refresh:', status().lastRunCompletedAt ? 'completed' : 'not requested');
  } catch (e) {
    console.error(e);
    process.exitCode = 1;
  } finally {
    await maintenance.shutdownMemoryIndexRefreshWorker();
    server.close();
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {}
    setTimeout(() => process.exit(process.exitCode || 0), 200);
  }
});
