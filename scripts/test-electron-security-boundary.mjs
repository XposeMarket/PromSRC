import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { readPageSource } from './lib/page-source.cjs';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(?:[A-Za-z]:)/, (value) => value.slice(1))), '..');
const require = createRequire(import.meta.url);
const {
  isLocalGatewayUrl,
  isTrustedRendererUrl,
  normalizeEmbeddedBrowserUrl,
  normalizeExternalUrl,
  normalizePassthroughExternalUrl,
  parseWindowsListeningPids,
} = require(path.join(root, 'electron', 'security.js'));
const { getNativeBrowserViewImplementations } = require(path.join(root, 'electron', 'native-browser-view.js'));

const { publishVerified } = require('../scripts/publish-verified-windows.cjs');
const calls = [];
const uploadMock = (complete) => (cmd, args) => {
  if (cmd === 'git') return args[0] === 'status' ? '' : 'same-head';
  if (cmd !== 'gh') return '';
  calls.push(args[1]);
  if (args[1] === 'create') assert.ok(args.includes('--notes') && !args.includes('--notes-file'));
  if (args[1] === 'upload') uploadMock.files = args.slice(3, -2).map(f => path.basename(f));
  if (args[1] === 'view') return JSON.stringify({tagName: args[2], isDraft: true, assets: complete ? uploadMock.files.map(name => ({name, state:'uploaded', digest:'sha256:fixture'})) : []});
  return '';
};
await assert.rejects(publishVerified(uploadMock(false), async () => 'sha256:fixture', () => false), /not all published/);
assert.ok(!calls.includes('edit'));
await publishVerified(uploadMock(true), async () => 'sha256:fixture', () => false);
assert.equal(calls.at(-1), 'edit');
const gateway = 'http://127.0.0.1:18789';
assert.equal(isTrustedRendererUrl(`${gateway}/chat?session=ok#turn`, gateway), true);
for (const candidate of [
  'http://127.0.0.1:18789@evil.example/',
  'http://user:pass@127.0.0.1:18789/',
  'http://127.0.0.1:18790/',
  'https://127.0.0.1:18789/',
  'http://localhost:18789/',
  'file:///C:/Prometheus/index.html',
  'data:text/html,owned',
  'not a url',
]) assert.equal(isTrustedRendererUrl(candidate, gateway), false, candidate);

assert.equal(isLocalGatewayUrl('http://localhost:18789/chat', gateway), true);
assert.equal(isLocalGatewayUrl('http://127.0.0.1:18790/chat', gateway), false);
assert.equal(normalizeExternalUrl('https://example.com/docs?q=1'), 'https://example.com/docs?q=1');
assert.equal(normalizeExternalUrl('http://example.com/docs?q=1'), 'http://example.com/docs?q=1');
for (const candidate of ['file:///tmp/a', 'javascript:alert(1)', 'mailto:test@example.com', 'https://u:p@example.com/']) {
  assert.equal(normalizeExternalUrl(candidate), null, candidate);
}
assert.equal(normalizePassthroughExternalUrl('mailto:test@example.com'), 'mailto:test@example.com');
assert.equal(normalizePassthroughExternalUrl('tel:+15551212'), 'tel:+15551212');
assert.equal(normalizePassthroughExternalUrl('javascript:alert(1)'), null);

assert.equal(normalizeEmbeddedBrowserUrl('example.com'), 'https://example.com/');
assert.equal(normalizeEmbeddedBrowserUrl('http://example.com/a'), 'http://example.com/a');
assert.equal(normalizeEmbeddedBrowserUrl('about:blank'), 'about:blank');
for (const candidate of ['file:///C:/secret.txt', 'data:text/html,owned', 'javascript:alert(1)', 'https://u:p@example.com/']) {
  assert.throws(() => normalizeEmbeddedBrowserUrl(candidate), undefined, candidate);
}

const netstat = [
  '  TCP    127.0.0.1:18789      0.0.0.0:0       LISTENING       4242',
  '  TCP    [::1]:18789          [::]:0          LISTENING       4242',
  '  TCP    127.0.0.1:187890     0.0.0.0:0       LISTENING       9999',
  '  UDP    0.0.0.0:18789        *:*                            7777',
].join('\r\n');
assert.deepEqual(parseWindowsListeningPids(netstat, 18789), [4242]);

const mainSource = fs.readFileSync(path.join(root, 'electron', 'main.js'), 'utf8');
const desktopPreloadSource = fs.readFileSync(path.join(root, 'electron', 'preload.js'), 'utf8');
const settingsPageSource = readPageSource(path.join(root, 'web-ui', 'src', 'pages', 'SettingsPage.js'));
const settingsHtml = fs.readFileSync(path.join(root, 'web-ui', 'index.html'), 'utf8');
const chatSource = readPageSource(path.join(root, 'web-ui', 'src', 'pages', 'ChatPage.js'));
const slashCommandsSource = fs.readFileSync(path.join(root, 'web-ui', 'src', 'features', 'chat', 'core', 'slash-commands.js'), 'utf8');
const mobileApiSource = fs.readFileSync(path.join(root, 'web-ui', 'src', 'mobile', 'mobile-api.js'), 'utf8');
const mobilePagesSource = [
  readPageSource(path.join(root, 'web-ui', 'src', 'mobile', 'mobile-pages.js')),
  fs.readFileSync(path.join(root, 'web-ui', 'src', 'mobile', 'mobile-chat-page-runtime.js'), 'utf8'),
].join('\n');
const cliSource = fs.readFileSync(path.join(root, 'src', 'cli', 'index.ts'), 'utf8');
const telegramSource = fs.readFileSync(path.join(root, 'src', 'gateway', 'comms', 'telegram-channel.ts'), 'utf8');
const settingsRouterSource = fs.readFileSync(path.join(root, 'src', 'gateway', 'routes', 'settings.router.ts'), 'utf8');
const serverSource = fs.readFileSync(path.join(root, 'src', 'gateway', 'server-v2.ts'), 'utf8');
const gatewayPortSource = fs.readFileSync(path.join(root, 'src', 'config', 'gateway-port.ts'), 'utf8');
const canonicalUpdaterSource = fs.readFileSync(path.join(root, 'src', 'update', 'canonical-updater.ts'), 'utf8');
const publicBuilderSource = fs.readFileSync(path.join(root, 'electron-builder-public.yml'), 'utf8');
function FakeWebContentsView() {}
function FakeBrowserView() {}
const modernHost = {
  isDestroyed: () => false,
  contentView: { addChildView() {}, removeChildView() {} },
  addBrowserView() {},
};
assert.deepEqual(
  getNativeBrowserViewImplementations({
    mainWindow: modernHost,
    WebContentsView: FakeWebContentsView,
    BrowserView: FakeBrowserView,
  }).map(({ kind }) => kind),
  ['web-contents', 'browser'],
);
assert.deepEqual(
  getNativeBrowserViewImplementations({
    mainWindow: { addBrowserView() {} },
    WebContentsView: FakeWebContentsView,
    BrowserView: FakeBrowserView,
  }).map(({ kind }) => kind),
  ['browser'],
);
assert.deepEqual(
  getNativeBrowserViewImplementations({
    mainWindow: modernHost,
    WebContentsView: undefined,
    BrowserView: undefined,
  }),
  [],
);
assert.doesNotMatch(mainSource, /url\.startsWith\(GATEWAY_URL\)/);
assert.doesNotMatch(mainSource, /killPortIfInUse/);
assert.match(mainSource, /selectGatewayPort\(\)/);
assert.match(mainSource, /GATEWAY_PORT_STATE_FILE/);
assert.match(mainSource, /selectAvailableGatewayPort\(\)/);
assert.match(mainSource, /synchronizeTailscaleFunnelTarget\(\)/);
assert.match(mainSource, /\['funnel', '--bg', `--https=\$\{funnel\.httpsPort\}`, String\(gatewayPort\)\]/);
assert.match(mainSource, /assertGatewayPortAvailable\(gatewayPort\)/);
assert.match(mainSource, /PROMETHEUS_GATEWAY_PORT/);
assert.match(gatewayPortSource, /return getRuntimeGatewayPort\(\) \|\| configured \|\| DEFAULT_GATEWAY_PORT/);
assert.equal((mainSource.match(/ipcMain\.handle\(/g) || []).length, 1, 'all privileged invoke handlers must register through handleTrustedMain');
for (const channel of ['get-app-version', 'external-link:open', 'select-canvas-paths', 'native-browser:navigate', 'native-browser:teach-capture', 'updater:check', 'updater:download', 'updater:set-auto-update', 'updater:install']) {
  assert.match(mainSource, new RegExp(`handleTrustedMain\\('${channel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`));
}
assert.match(mainSource, /autoUpdater\.autoDownload\s*=\s*false/);
assert.match(mainSource, /autoUpdater\.autoInstallOnAppQuit\s*=\s*false/);
assert.doesNotMatch(mainSource, /autoUpdater\.verifyUpdateCodeSignature\s*=/);
const { verifyWindowsPublisher } = require('../electron/windows-update-publisher');
await assert.rejects(verifyWindowsPublisher(['Expected'], 'fixture', async () => { throw Error('verification unavailable'); }), /unavailable/);
await assert.rejects(verifyWindowsPublisher(['Expected'], 'fixture', async () => ({stdout:'null'})), /verification failed/);
// Run the production cached-installer gate with controlled digest and publisher verifiers.
const gateSource = mainSource.slice(mainSource.indexOf('function getReleaseDigest('), mainSource.indexOf('function isCanonicalPathWithin('));
const fixture = { fs: { existsSync: () => true }, process: { platform: 'win32' }, updaterInstallerPath: 'cached.exe', updaterSha512Verified: false,
  require: () => ({ verifyWindowsPublisher: (names, file) => verifyWindowsPublisher(names, file, async () => ({stdout:'"Expected"'})) }),
  canonicalUpdaterApi: { verifyFileSha512: async () => true }, autoUpdater: { configOnDisk: { value: { publisherName: 'Expected' } } } };
const verifyCached = vm.runInNewContext(gateSource + '\nverifyDownloadedRelease', fixture);
assert.equal(await verifyCached({ sha512: 'fixture' }), true);
fixture.autoUpdater.configOnDisk.value.publisherName = 'Other';
await assert.rejects(verifyCached({ sha512: 'fixture' }), /publisher verification failed/);
fixture.autoUpdater.configOnDisk.value.publisherName = '';
await assert.rejects(verifyCached({ sha512: 'fixture' }), /publisher is missing/);
assert.match(mainSource, /canonicalUpdaterApi\.createVersionedStateBackup/);
assert.match(mainSource, /canonicalUpdaterApi\.writePendingValidation/);
assert.match(mainSource, /completePendingCanonicalValidation/);
assert.match(mainSource, /restart_validation_failed/);
assert.match(mainSource, /payload\?\.confirm !== true/);
assert.match(mainSource, /requestUpdateDrain\(\)/);
assert.doesNotMatch(mainSource, /hasConfiguredUpdatePublisher/);
assert.match(mainSource, /waitForGatewayProcessExitStrict/);
assert.match(mainSource, /autoUpdater\.quitAndInstall\(false, true\)/);
assert.doesNotMatch(mainSource, /autoUpdater\.autoInstallOnAppQuit\s*=\s*autoUpdateEnabled/);
const beforeQuitSource = mainSource.slice(mainSource.indexOf("app.on('before-quit'"));
assert.doesNotMatch(beforeQuitSource, /taskkill|SIGKILL/, 'normal quit must not force-kill the gateway');
assert.match(mainSource, /UPDATER_SETTINGS_FILE/);
assert.match(desktopPreloadSource, /downloadUpdate: \(\) => ipcRenderer\.invoke\('updater:download'\)/);
assert.match(desktopPreloadSource, /setAutoUpdateEnabled: \(enabled\) => ipcRenderer\.invoke\('updater:set-auto-update'/);
assert.match(desktopPreloadSource, /installUpdate: \(confirmed = false\) => ipcRenderer\.invoke\('updater:install', \{ confirm: confirmed === true \}\)/);
assert.match(settingsHtml, /settings-auto-update-toggle/);
assert.match(settingsHtml, /settings-update-download/);
const generalPanelStart = settingsHtml.indexOf('id="settings-panel-system"');
const agentsPanelStart = settingsHtml.indexOf('id="settings-panel-agents"');
const updatePanelStart = settingsHtml.indexOf('settings-updates-section');
assert.ok(generalPanelStart >= 0 && updatePanelStart > generalPanelStart && updatePanelStart < agentsPanelStart, 'update settings must live inside General, not Agents');
assert.match(settingsPageSource, /function loadDesktopUpdateSettings\(\)/);
assert.match(settingsPageSource, /function toggleDesktopAutoUpdate\(\)/);
assert.match(settingsPageSource, /showConfirm\(/, 'desktop update installation must use explicit confirmation');
assert.match(slashCommandsSource, /command: '\/update'/);
assert.match(chatSource, /handleDesktopUpdateCommand/);
assert.match(mobileApiSource, /export async function requestMobileUpdate/);
assert.match(mobilePagesSource, /command === '\/update'/);
assert.match(settingsRouterSource, /Explicit confirmation is required before installing an update/);
assert.doesNotMatch(settingsRouterSource, /req\.body\?\.configuredExternalPaths/);
assert.match(serverSource, /app\.post\('\/api\/internal\/update-drain'/);
assert.match(serverSource, /before\.activeOperations > 0/);
assert.match(canonicalUpdaterSource, /encrypted-manifest/);
assert.match(canonicalUpdaterSource, /acquireUpdateLock/);
assert.match(canonicalUpdaterSource, /verifyFileSha512/);
assert.match(canonicalUpdaterSource, /copyFileSync/);
assert.match(publicBuilderSource, /forceCodeSigning:\s*true/);
assert.match(publicBuilderSource, /verifyUpdateCodeSignature:\s*true/);
assert.match(publicBuilderSource, /signAndEditExecutable:\s*true/);
assert.match(cliSource, /requestRunningGatewayUpdate/);
assert.doesNotMatch(cliSource, /git fetch --quiet/);
assert.doesNotMatch(cliSource, /npm view .* version/);
assert.match(telegramSource, /requestCanonicalUpdate/);
assert.doesNotMatch(telegramSource, /git pull|npm install/i, 'Telegram update must not run source checkout/package-manager updates');
// The Reactor-only self_update tool (src/tools/self-update.ts) was retired with the second
// tool registry; updates now come from Settings, Telegram and the CLI, all via the canonical updater.
assert.equal(fs.existsSync(path.join(root, 'src', 'tools', 'self-update.ts')), false, 'legacy self-update tool must stay retired');
assert.match(settingsRouterSource, /requestCanonicalUpdate\(/, 'Settings update must use the canonical updater');
assert.doesNotMatch(settingsRouterSource, /cmd\.exe/i, 'Settings update must not launch a detached script');
assert.match(mainSource, /event\.sender !== mainWindow\.webContents/);
assert.match(mainSource, /event\.senderFrame !== event\.sender\.mainFrame/);
assert.match(mainSource, /view\.webContents !== event\.sender/);
assert.match(mainSource, /normalizeEmbeddedBrowserUrl\(url\)/, 'native browser loads must use the embedded URL boundary');
assert.match(mainSource, /refreshNativeBrowserAvailability\(\)/, 'native browser availability must use the live host capabilities');
// Inactive views are parked in an isolated hidden automation host; parking must
// first detach them from the main window so they never overlay app UI.
assert.match(mainSource, /else parkNativeBrowserView\(v\)/, 'inactive native browser views must be parked off the main window');
assert.match(mainSource, /function parkNativeBrowserView\(view\)[\s\S]{0,1200}?detachNativeBrowserView\(view\);/, 'parking must detach the view from the main window first');
assert.match(mainSource, /requestPrometheusBrowserNavigation\(url\)/, 'desktop external navigation must dispatch to the Prometheus Browser');
assert.match(mainSource, /isLocalGatewayUrl\(url, GATEWAY_URL\)/, 'local gateway links must remain internal');
assert.match(mainSource, /presentNativeView\(partition\)/, 'native browser navigation must present the session-keyed view');
assert.match(chatSource, /async function openDirectNativeBrowserSurface\(options = \{\}\)/, 'Browser surface must support direct Electron open');
assert.match(chatSource, /url: requestedUrl/, 'direct Electron open must start with a usable new-tab URL');
assert.match(chatSource, /function normalizeBrowserAddressInput\(value\)/, 'address entry must normalize and validate URLs');
assert.match(chatSource, /async function sendNativeBrowserNavigation\(action, url = ''\)/, 'native browser controls must remain on the embedded surface');
assert.match(chatSource, /state\.lastError = nextError/, 'native browser load errors must reach browser UI state');

const sent = [];
const ipcListeners = new Map();
const domListeners = new Map();
const ipcRenderer = {
  on(channel, fn) { ipcListeners.set(channel, fn); },
  send(channel, payload) { sent.push({ channel, payload }); },
};
const fakeWindow = {
  CSS: { escape: (value) => String(value) },
  location: { href: 'https://example.test/' },
  innerWidth: 1280,
  innerHeight: 720,
  addEventListener(type, fn) { domListeners.set(type, fn); },
};
const preloadSource = fs.readFileSync(path.join(root, 'electron', 'inhouse-browser-preload.js'), 'utf8');
const context = vm.createContext({
  console: { log() {} },
  window: fakeWindow,
  document: { title: '' },
  setTimeout,
  clearTimeout,
});
new vm.Script(`(function(require){${preloadSource}\n})`)
  .runInContext(context)((name) => {
    if (name === 'electron') return { ipcRenderer };
    throw new Error(`Unexpected require: ${name}`);
  });
ipcListeners.get('prometheus-teach-capture')({}, true);

function element({ type = 'text', name = '', value = '', autocomplete = '', placeholder = '' } = {}) {
  const attrs = { type, name, autocomplete, placeholder };
  return {
    nodeType: 1,
    tagName: 'INPUT',
    id: '',
    value,
    innerText: '',
    isContentEditable: false,
    parentElement: null,
    getAttribute(key) { return attrs[key] || ''; },
    getBoundingClientRect() { return { left: 1, top: 2, width: 100, height: 20 }; },
  };
}

const password = element({ type: 'password', name: 'password', value: 'never-record-me' });
domListeners.get('input')({ isTrusted: true, target: password });
domListeners.get('blur')({ isTrusted: true, target: password });
domListeners.get('click')({ isTrusted: true, target: password, button: 0, clientX: 5, clientY: 6 });
assert.equal(sent.some((entry) => JSON.stringify(entry).includes('never-record-me')), false);
assert.equal(sent.some((entry) => entry.channel === 'prometheus-teach-fill'), false);
assert.equal(sent.at(-1).payload.label, 'Sensitive field');
assert.equal(sent.at(-1).payload.text, '');

const recovery = element({ name: 'recovery_code', value: 'secret-recovery-code' });
domListeners.get('input')({ isTrusted: true, target: recovery });
domListeners.get('blur')({ isTrusted: true, target: recovery });
assert.equal(sent.some((entry) => JSON.stringify(entry).includes('secret-recovery-code')), false);

const normal = element({ name: 'display_name', value: 'Ada Lovelace' });
domListeners.get('input')({ isTrusted: true, target: normal });
domListeners.get('blur')({ isTrusted: true, target: normal });
assert.deepEqual(JSON.parse(JSON.stringify(sent.at(-1))), {
  channel: 'prometheus-teach-fill',
  payload: {
    selector: 'input',
    text: 'Ada Lovelace',
    label: 'display_name',
    tagName: 'input',
    role: '',
    bounds: { x: 1, y: 2, width: 100, height: 20 },
  },
});

const beforeSynthetic = sent.length;
const synthetic = element({ name: 'display_name', value: 'synthetic' });
domListeners.get('input')({ isTrusted: false, target: synthetic });
domListeners.get('blur')({ isTrusted: false, target: synthetic });
assert.equal(sent.length, beforeSynthetic);

console.log('Electron security boundary regression tests passed.');
