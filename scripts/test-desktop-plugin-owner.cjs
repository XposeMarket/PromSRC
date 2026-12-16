// Exercise the production Electron request hook in an isolated application, with fixture-only endpoints.
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
if (!process.versions.electron) {
  const dir = path.resolve('.pr/native-fixture'); fs.mkdirSync(dir, { recursive: true });
  const env = { ...process.env, PLUGIN_FIXTURE_PROFILE: fs.mkdtempSync(path.join(dir, 'plugin-')) };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = require('node:child_process').spawnSync(require('electron'), [__filename], { env, timeout: 45000, stdio: 'inherit' });
  process.exitCode = result.status ?? 1;
} else {
  const { app, BrowserWindow } = require('electron');
  const { install } = require('../electron/plugin-owner-transport');
  const http = require('node:http');
  app.setPath('userData', process.env.PLUGIN_FIXTURE_PROFILE);
  const fixture = async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/') { res.setHeader('Content-Type', 'text/html'); return res.end('<title>Fixture</title>'); }
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.end(req.headers.cookie?.includes('prom_sa_owner=fixture-only') ? 'owner' : 'none');
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${server.address().port}`;
  };
  app.whenReady().then(async () => {
    const gateway = await fixture(), otherPort = await fixture();
    const owner = new BrowserWindow({ show: false });
    const sibling = new BrowserWindow({ show: false });
    install(owner, gateway, 'fixture-only');
    await owner.loadURL(gateway); await sibling.loadURL(gateway);
    const request = (win, url, method = 'GET') => win.webContents.executeJavaScript(`fetch(${JSON.stringify(url)}, {method:${JSON.stringify(method)}}).then(r=>r.text())`);
    assert.equal(await request(owner, '/api/protected-plugins'), 'owner');
    assert.equal(await request(owner, '/api/connection-attempts/test/prepare-input', 'POST'), 'owner');
    assert.equal(await request(owner, '/api/connection-secure-input/example', 'POST'), 'owner');
    assert.equal(await request(sibling, '/api/protected-plugins'), 'none');
    assert.equal(await request(owner, otherPort + '/api/protected-plugins'), 'none');
    assert.equal(await request(owner, '/api/settings'), 'none');
    assert.equal(await request(owner, '/api/chat', 'POST'), 'owner');
    assert.equal(await request(owner, '/api/chat'), 'none');
    assert.equal(await request(owner, '/api/chat/other', 'POST'), 'none');
    assert.equal(await request(sibling, '/api/chat', 'POST'), 'none');
    assert.equal(await request(owner, otherPort + '/api/chat', 'POST'), 'none');
    assert.equal(await request(owner, '/api/connection-secure-input/example'), 'none');
    assert.equal((await owner.webContents.session.cookies.get({name:'prom_sa_owner'})).length, 0);
    console.log('PASS isolated Electron: plugin catalog, prepare and save receive owner proof; sibling window, other port, unrelated route and wrong method do not. No owner cookie added to jar.');
    app.exit(0);
  }).catch(error => { console.error(error); app.exit(1); });
}
