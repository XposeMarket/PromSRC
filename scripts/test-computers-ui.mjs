// The Computers page of the phone, New project and Move to another computer, used
// as a person would, on the real modules and styles. The gateway's answers are made up.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { chromium } from 'playwright';

const home = 'https://phone.example';
const HOME_DIR = 'C:\\Users\\me';
const state = { endpoint: home, old: false, slow: null, paused: false, chats: true, note: 'games', others: true, move: null, createFails: false };
const sent = [];
const took = (path) => sent.filter((item) => item.path === path).map((item) => item.body);
const group = (...names) => ({ count: names.length, names });
const computers = () => (state.others ? [
  { id: 'pc_g5', name: 'G5', online: true, paused: state.paused, chats: state.chats, note: state.note, host: 'g5', holdsProjects: true, keepsProjects: true, lastSeenAt: Date.now(), lives: [{ id: 'p1', name: 'Drift', folder: 'D:\\games\\drift' }], projects: ['Drift'], running: [], outOfReach: [], ports: [], system: { os: 'Windows 10.0.26100', memoryGb: 32, gpu: ['NVIDIA GeForce'] } },
  { id: 'pc_air', name: 'Air', online: false, paused: false, chats: false, note: '', host: 'air', holdsProjects: true, keepsProjects: true, lastSeenAt: Date.now() - 3 * 86400e3, lives: [], projects: [], running: [], outOfReach: [], ports: [], system: { os: 'macOS 15', memoryGb: 8, gpu: ['Intel Iris'] } },
] : []);
const folders = {
  '': { folder: HOME_DIR, home: HOME_DIR, parent: 'C:\\Users', disks: ['C:\\'], folders: [{ name: 'scrap-yard', path: `${HOME_DIR}\\scrap-yard`, git: true }] },
  [`${HOME_DIR}\\scrap-yard`]: { folder: `${HOME_DIR}\\scrap-yard`, home: HOME_DIR, parent: HOME_DIR, disks: ['C:\\'], folders: [] },
};
const move = (more) => ({ projectId: 'p2', name: 'Website', computer: 'pc_g5', to: 'G5', step: 'Packing the files', ...more });

function gateway(method, url, body) {
  const { pathname: path } = url;
  if (method !== 'GET') sent.push({ path, body });
  if (path === '/api/computers') return { success: true, enabled: true, endpoint: state.endpoint, homeName: 'Dell', invites: [], pairings: [], workflows: [], jobs: [], computers: computers() };
  if (path === '/api/computers/pc_g5') { Object.assign(state, body.paused === undefined ? {} : { paused: body.paused }, body.note === undefined ? {} : { note: body.note }); return { success: true }; }
  if (path.endsWith('/folders') && path.startsWith('/api/computers/')) return { success: true, ...folders[url.searchParams.get('path')] };
  if (path.endsWith('/new-folder')) return { success: true, computer: 'pc_g5', folder: `${HOME_DIR}\\prometheus-projects\\${body.name}` };
  if (path === '/api/projects/folder-access') return { allowed: false, grantable: true, path: url.searchParams.get('path') || body?.path };
  if (path === '/api/projects' && method === 'POST') return state.createFails ? { error: 'That folder is taken.' } : { id: 'p9', name: body.name };
  if (path === '/api/computers/moves/plan') return { success: true, plan: { from: 'C:\\work\\website', source: { computer: '', folder: 'C:\\work\\website' }, folder: 'D:\\website', files: 1200, bytes: 4e6, git: true, chats: 2, readOnlyChats: 0, stays: { secret: group('.env'), made: group('node_modules'), folders: group(), rest: group() } } };
  if (path === '/api/computers/moves') {
    state.move = body.keep ? move({ state: 'running' }) : move({ state: 'conflict', canChoose: true, differs: 'index.html' });
    return { success: true, move: state.move };
  }
  if (path === '/api/computers/moves/p2') {
    const now = state.move;
    if (now?.state === 'running') state.move = move({ state: 'done', done: { folder: 'D:\\website', from: 'C:\\work\\website', kept: '', detached: [], secret: group('.env'), made: group(), folders: group(), rest: group() } });
    return { success: true, move: now };
  }
  return {};
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', async (route) => {
    const request = route.request(), url = new URL(request.url());
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/src/styles/mobile.css"><link rel="stylesheet" href="/src/styles/step-sheet.css"><body class="pm-mobile-active"><div id="page" class="pm-page"></div>' });
    const file = `web-ui${url.pathname}`;
    if (url.pathname.startsWith('/src/') && fs.existsSync(file)) return route.fulfill({ path: file, contentType: file.endsWith('.css') ? 'text/css' : 'text/javascript' });
    if (state.old && url.pathname.startsWith('/api/computers')) return route.fulfill({ status: 404, contentType: 'text/html', body: 'Cannot GET' });
    if (state.slow && url.pathname.endsWith('/new-folder')) await state.slow;
    return route.fulfill({ json: gateway(request.method(), url, request.postDataJSON?.() || {}) });
  });
  await page.goto(home);

  // ---- Computers: a row for each, and a page for the one that is opened ----
  await page.evaluate(async () => {
    const catalog = window.catalog = await import('/src/mobile/mobile-gateway-catalog.js');
    catalog.upsertGateway({ gatewayId: 'home', name: 'Dell', origin: location.origin, platform: 'win32' }, { token: 't', deviceId: 'd' });
    window.went = [];
    const { renderMobileGatewaysPage } = await import('/src/mobile/mobile-gateways-page.js');
    await renderMobileGatewaysPage(document.querySelector('#page'), { navigate: (to) => window.went.push(to) });
  });
  const list = page.locator('#pm-computers');
  const row = (name) => list.locator('button.step-main').filter({ hasText: name });
  const back = page.locator('.pm-header [data-action="back"]');
  await row('Air').waitFor();
  assert.deepEqual(await list.locator('.step-list').first().locator('.step-title').allInnerTexts(), ['Dell', 'G5', 'Air']);
  assert.match(await row('Air').innerText(), /Offline · 3 days ago/);
  assert.equal(await list.evaluate((el) => [...el.querySelectorAll('*')].filter((item) => item.getBoundingClientRect().right > 390).length), 0, 'the page is wider than the phone');
  const use = list.getByRole('switch', { name: 'Use G5' });
  assert.equal(await use.getAttribute('aria-checked'), 'true');
  await list.evaluate(el => el.addEventListener('transitionrun', event => {
    if (event.target.matches('.step-switch > span') && event.propertyName === 'transform') el.dataset.knobMoved = 'yes';
  }));
  await use.click();
  await list.getByText('Turned off', { exact: true }).waitFor();
  await page.locator('[data-knob-moved="yes"]').waitFor({ timeout: 3000 });
  assert.deepEqual([took('/api/computers/pc_g5')[0].paused, await use.getAttribute('aria-checked')], [true, 'false']);
  await use.click();
  await list.getByText('Ready', { exact: true }).waitFor();

  await row('G5').click();
  await page.getByRole('heading', { name: 'G5', level: 1 }).waitFor();
  assert.match(await list.innerText(), /Your chats may work there[\s\S]*games[\s\S]*Windows 11 · NVIDIA GeForce · 32 GB memory[\s\S]*Drift[\s\S]*Remove G5/);
  // What someone types stays when the page is drawn again.
  await list.getByRole('button', { name: 'Change what G5 is for' }).click();
  const note = list.locator('input[data-computers-note]');
  await note.fill('games and video');
  await page.evaluate(() => { window.catalog.updateGatewayStatus('home', { status: 'suspect' }); window.catalog.updateGatewayStatus('home', { status: 'online' }); });
  assert.deepEqual([await note.inputValue(), await note.evaluate((el) => el === document.activeElement)], ['games and video', true]);
  await list.getByRole('button', { name: 'Save' }).click();
  await list.getByText('games and video', { exact: true }).waitFor();
  assert.equal(took('/api/computers/pc_g5').at(-1).note, 'games and video');
  // Back goes to all computers first, and only then away.
  // A switch for the phone's haptics lies over the button and takes the tap, once in 350 ms.
  const goBack = async () => { await page.waitForTimeout(400); await back.tap({ force: true }); };
  await goBack(); await row('Air').waitFor();
  await list.getByRole('button', { name: 'Add a computer' }).click();
  await list.getByRole('textbox', { name: 'Pairing link or code' }).waitFor();
  await goBack(); await row('Air').waitFor();
  assert.deepEqual(await page.evaluate(() => window.went), []);
  await goBack();
  await page.waitForFunction(() => window.went.length);
  assert.deepEqual(await page.evaluate(() => window.went), ['#mobile/chat']);
  await page.evaluate(() => { document.querySelector('#page')._pmCleanup(); });
  // One that cannot use other computers, or is older: the phone can still be paired with another.
  for (const cannot of [{ endpoint: '' }, { old: true }]) {
    Object.assign(state, cannot);
    await page.evaluate(async () => { window.went = []; const { renderMobileGatewaysPage } = await import('/src/mobile/mobile-gateways-page.js'); await renderMobileGatewaysPage(document.querySelector('#page'), { navigate: (to) => window.went.push(to) }); });
    if (state.old) await list.getByText('This Prometheus is too old for that. Update it first.').waitFor(); else await row('Air').waitFor();
    await list.getByRole('button', { name: 'Add a computer' }).click();
    assert.equal(await list.getByRole('button', { name: 'Scan its code' }).count(), 1);
    await list.getByRole('button', { name: 'Type its code' }).click();
    assert.deepEqual(await page.evaluate(() => window.went), ['#mobile/pair/add']);
    await page.evaluate(() => { document.querySelector('#page')._pmCleanup(); });
    Object.assign(state, { endpoint: home, old: false });
  }
  await page.evaluate(() => { document.querySelector('#page').innerHTML = ''; });

  // ---- New project ----
  const sheet = page.getByRole('dialog');
  const pick = (text) => sheet.locator('button.step-main').filter({ hasText: text });
  const open = (options) => page.evaluate(async (given) => {
    const [{ openNewProjectSheet }, { api }] = await Promise.all([import('/src/chat/new-project-sheet.js'), import('/src/api.js')]);
    window.made = null;
    openNewProjectSheet({ request: api, hereName: 'This PC', onCreated: (project) => { window.made = project; }, ...given });
  }, options);
  const create = sheet.locator('[data-pick="create"]');
  await open({ computer: 'pc_g5' });
  await sheet.getByRole('button', { name: 'Computer: G5' }).waitFor();
  assert.equal(await sheet.evaluate((el) => getComputedStyle(el).backgroundColor.startsWith('rgba')), false, 'the page behind shows through the sheet');
  await pick('Use an existing folder').click();
  await pick('scrap-yard').waitFor();
  assert.equal(await create.isDisabled(), true, 'a whole home folder became a project');
  await pick('scrap-yard').click();
  await sheet.getByText('No folders in here.').waitFor();
  assert.equal(await sheet.locator('[data-name]').inputValue(), 'scrap-yard');
  state.createFails = true;
  await create.click();
  await sheet.getByRole('alert').getByText('That folder is taken.').waitFor();
  state.createFails = false;
  await create.click();
  await sheet.waitFor({ state: 'detached' });
  assert.deepEqual([took('/api/projects').at(-1), (await page.evaluate(() => window.made)).id], [{ name: 'scrap-yard', workspacePath: { computer: 'pc_g5', folder: `${HOME_DIR}\\scrap-yard` } }, 'p9']);
  assert.equal(took('/api/projects/folder-access').length, 0, 'a folder over there was opened here');

  // Nothing chosen before: it asks where. One that is offline cannot be chosen. Its empty folder is made there.
  await open({});
  await pick('Air').waitFor();
  assert.equal(await pick('Air').isDisabled(), true);
  await pick('G5').click();
  await pick('Start empty').click();
  assert.equal(await create.isDisabled(), true);
  await sheet.locator('[data-name]').fill('Car Museum');
  // What is typed while it is made does not change what is made.
  let answer; state.slow = new Promise((resolve) => { answer = resolve; });
  await sheet.locator('[data-name]').press('Enter');
  assert.equal(await sheet.locator('[data-name]').evaluate((el) => { el.value = 'Second'; el.dispatchEvent(new Event('input', { bubbles: true })); return el.readOnly; }), true);
  state.createFails = true; answer(); state.slow = null;
  await sheet.getByRole('alert').getByText('That folder is taken.').waitFor();
  state.createFails = false;
  await sheet.locator('[data-name]').fill('Car Museum');
  await create.click();
  await sheet.waitFor({ state: 'detached' });
  assert.equal(took('/api/projects').at(-1).name, 'Car Museum');
  assert.deepEqual([took('/api/computers/pc_g5/new-folder'), took('/api/projects').at(-1).workspacePath], [[{ name: 'Car Museum' }], { computer: 'pc_g5', folder: `${HOME_DIR}\\prometheus-projects\\Car Museum` }]);

  // With one computer there is nothing to choose. Opening a folder outside the workspace is said first.
  state.others = false;
  await open({});
  await pick('Start empty').waitFor();
  assert.equal(await sheet.locator('[data-pick="computer"]').count(), 0);
  await pick('Use an existing folder').click();
  await pick('scrap-yard').click();
  await sheet.getByText('Every Prometheus chat and agent will be able to read and change files in this folder.').waitFor();
  assert.equal(await create.innerText(), 'Allow and add');
  await create.click();
  await sheet.waitFor({ state: 'detached' });
  assert.deepEqual([took('/api/projects/folder-access'), took('/api/projects').at(-1).workspacePath], [[{ path: `${HOME_DIR}\\scrap-yard` }], `${HOME_DIR}\\scrap-yard`]);
  await open({});
  await pick('Start empty').click();
  await sheet.locator('[data-name]').fill('Notes');
  // The keyboard closes under the finger: the sheet moves away, and the tap still counts for its button, once.
  const at = await create.evaluate((button) => {
    const layer = button.closest('.step-layer');
    layer.style.setProperty('--step-keyboard', '300px');
    button.closest('.step-sheet').querySelector('input').addEventListener('blur', () => layer.style.setProperty('--step-keyboard', '0px'), { once: true });
    const { x, y, width, height } = button.getBoundingClientRect();
    return [x + width / 2, y + height / 2];
  });
  const before = took('/api/projects').length;
  await page.touchscreen.tap(...at);
  await sheet.waitFor({ state: 'detached' });
  assert.deepEqual(took('/api/projects').slice(before), [{ name: 'Notes' }]);
  // An older Prometheus cannot show its folders. A typed one works.
  state.old = true;
  await open({});
  await pick('Use an existing folder').click();
  await sheet.getByText('Type the full path of the folder above.').waitFor();
  await sheet.locator('[data-path]').fill('C:\\work\\shop');
  await sheet.locator('[data-path]').press('Enter');
  await sheet.getByRole('button', { name: 'Allow and add' }).click();
  await sheet.waitFor({ state: 'detached' });
  assert.deepEqual(took('/api/projects').at(-1), { name: 'shop', workspacePath: 'C:\\work\\shop' });
  Object.assign(state, { others: true, old: false });

  // ---- Move to another computer: what goes and stays first, and a choice when both changed ----
  await page.evaluate(async () => {
    const [{ openMoveProjectSheet }, { api }] = await Promise.all([import('/src/chat/move-project-sheet.js'), import('/src/api.js')]);
    window.moved = 0;
    openMoveProjectSheet({ project: { id: 'p2', name: 'Website', workspacePath: 'C:\\work\\website' }, request: api, hereName: 'This PC', onMoved: () => { window.moved += 1; } });
  });
  await pick('G5').waitFor();
  assert.deepEqual([await pick('Air').isDisabled(), await pick('This PC').count()], [true, 0]);
  await pick('G5').click();
  await sheet.getByText('1,200 files, 4 MB').waitFor();
  assert.match(await sheet.innerText(), /2 chats[\s\S]*Stays on This PC[\s\S]*1 file that may hold passwords or keys[\s\S]*Installed packages/);
  assert.equal(took('/api/computers/moves').length, 0, 'it moved before the owner said so');
  await sheet.getByRole('button', { name: 'Move to G5' }).click();
  await sheet.getByText('Which version do you want to go on with?').waitFor();
  await pick('The one on This PC').click();
  await sheet.getByText('Website is on G5').waitFor();
  assert.deepEqual(took('/api/computers/moves').map((body) => [body.projectId, body.computer, body.source.folder, body.keep]), [['p2', 'pc_g5', 'C:\\work\\website', undefined], ['p2', 'pc_g5', 'C:\\work\\website', 'from']]);
  await sheet.getByRole('button', { name: 'Done' }).click();
  assert.equal(await page.evaluate(() => window.moved), 1);

  assert.deepEqual(errors, []);
  console.log('PASS: Computers page, New project and Move to another computer');
} finally { await browser.close(); }
