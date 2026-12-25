import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPageSource } from './lib/page-source.cjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relativePath) => readPageSource(path.join(root, relativePath));

const settings = read('web-ui/src/pages/SettingsPage.js');
const index = read('web-ui/index.html');
const mobileRouter = read('web-ui/src/mobile/mobile-router.js');
const mobilePwa = read('web-ui/src/mobile/mobile-pwa.js');
const serviceWorker = read('web-ui/service-worker.js');

assert.match(
  settings,
  /^function syncGoalRoutingReasoning\(type, selectedValue\)/m,
  'goal-routing reasoning helper must be a module-scoped declaration',
);
assert.doesNotMatch(
  settings,
  /^\s*\+\s*\nfunction syncGoalRoutingReasoning/m,
  'a unary + must not turn the exported helper into an isolated function expression',
);
assert.match(index, /applySettingsTabFallback/, 'settings tabs need an immediate shell fallback');
assert.match(index, /window\.closeSettings = closeSettingsShim/, 'the lazy settings shell must always be closable');
assert.match(index, /import\('\.\/src\/pages\/SettingsPage\.js'\)/, 'desktop must load the canonical settings module identity');
assert.match(mobileRouter, /import\('\.\.\/pages\/SettingsPage\.js'\)/, 'mobile must share the canonical settings module identity');
assert.match(mobileRouter, /document\.body\.appendChild\(modal\)/, 'mobile must lift the shared modal out of the hidden desktop app shell');
assert.match(mobileRouter, /window\.openSettings\(tab \|\| undefined\)/, 'mobile must open the shared desktop settings controller');
assert.match(serviceWorker, /const RELEASE_VERSION = 'pm-v\d+-/, 'PWA cache must roll forward for the chat and Voice repair');
assert.match(mobilePwa, /PM_PWA_VERSION = 'pm-v\d+-/, 'mobile registration must request a versioned PWA release');
assert.match(index, /pm-v\d+-\d{4}-\d{2}-\d{2}-/, 'desktop/mobile shell registration must request a versioned PWA release');

const showModalAt = index.indexOf("modal.style.display = 'flex'", index.indexOf('const openSettingsShim'));
const awaitControllerAt = index.indexOf('await window.__PROM_LOAD_SETTINGS()', index.indexOf('const openSettingsShim'));
assert.ok(showModalAt >= 0 && showModalAt < awaitControllerAt, 'settings shell must open before awaiting the controller');

console.log('[settings-page-contract] settings boot and navigation contract passed');
