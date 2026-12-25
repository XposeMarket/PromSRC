'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createLoginStartup } = require('./login-startup');

// Mirrors what Electron 33 does on Windows: the command is stored exactly as
// given, then parsed back with switches dropped from args.
function windowsApp({ refuse = false } = {}) {
  const entries = new Map();
  return {
    entries,
    setLoginItemSettings(options) {
      if (refuse) return;
      if (!options.openAtLogin) { entries.delete(options.name); return; }
      entries.set(options.name, { command: [options.path, ...options.args].join(' '), enabled: options.enabled });
    },
    getLoginItemSettings: () => ({
      openAtLogin: false,
      launchItems: [...entries].map(([name, { command, enabled }]) => {
        const [path, ...args] = (command.match(/"[^"]*"|\S+/g) || []).map((part) => part.replace(/"/g, ''));
        return { name, path, args: args.filter((arg) => !arg.startsWith('--')), scope: 'user', enabled };
      }),
    }),
  };
}
const installed = { platform: 'win32', execPath: 'C:\\Users\\Ann Lee\\Prometheus\\Prometheus.exe', appRoot: 'C:\\Users\\Ann Lee\\Prometheus\\resources\\app', isPackaged: true };
const source = { platform: 'win32', execPath: 'C:\\My Code\\electron.exe', appRoot: 'C:\\My Code\\PromSRC', isPackaged: false };

test('Windows: off by default, one quoted entry when on, removed when off', () => {
  const app = windowsApp();
  const startup = createLoginStartup({ app, ...installed });
  assert.deepEqual(startup.status(), { supported: true, enabled: false, reason: '' });
  assert.equal(startup.set(true).enabled, true);
  assert.deepEqual([...app.entries.values()].map((entry) => entry.command), ['"C:\\Users\\Ann Lee\\Prometheus\\Prometheus.exe"']);
  startup.set(true);
  assert.equal(app.entries.size, 1);
  assert.equal(startup.set(false).enabled, false);
  assert.equal(app.entries.size, 0);
});

test('Windows source checkout starts the app folder, and another copy is not reported as this one', () => {
  const app = windowsApp();
  assert.equal(createLoginStartup({ app, ...source }).set(true).enabled, true);
  assert.equal([...app.entries.values()][0].command, '"C:\\My Code\\electron.exe" "C:\\My Code\\PromSRC" --source-dev');
  assert.equal(createLoginStartup({ app, ...installed }).status().enabled, false);
});

test('an entry disabled in Task Manager reads as off and can be turned back on', () => {
  const app = windowsApp();
  const startup = createLoginStartup({ app, ...installed });
  startup.set(true);
  app.entries.get('Prometheus').enabled = false;
  assert.equal(startup.status().enabled, false);
  assert.equal(startup.set(true).enabled, true);
});

test('macOS reports a login item that still needs approval', () => {
  let settings = { openAtLogin: false, status: 'not-registered' };
  const app = {
    getLoginItemSettings: () => settings,
    setLoginItemSettings: ({ openAtLogin }) => { settings = { openAtLogin, status: 'requires-approval' }; },
  };
  const next = createLoginStartup({ app, ...installed, platform: 'darwin' }).set(true);
  assert.equal(next.enabled, false);
  assert.match(next.reason, /Login Items/);
});

test('unsupported setups explain why and never write an entry', () => {
  for (const overrides of [{ isIsolated: true }, { platform: 'linux' }, { platform: 'darwin', isPackaged: false }]) {
    const app = windowsApp();
    const startup = createLoginStartup({ app, ...installed, ...overrides });
    const { supported, enabled, reason } = startup.status();
    assert.deepEqual([supported, enabled], [false, false]);
    assert.ok(reason);
    assert.throws(() => startup.set(true), { message: reason });
    assert.equal(app.entries.size, 0);
  }
});

test('only a real boolean changes anything, and a refused change is an error', () => {
  const app = windowsApp();
  assert.throws(() => createLoginStartup({ app, ...installed }).set('false'));
  assert.equal(app.entries.size, 0);
  assert.throws(() => createLoginStartup({ app: windowsApp({ refuse: true }), ...installed }).set(true), /did not accept/);
});
