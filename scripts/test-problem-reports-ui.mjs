import assert from 'node:assert/strict';
import fs from 'node:fs';
import { readPageSource } from './lib/page-source.cjs';

const html = fs.readFileSync('web-ui/index.html', 'utf8');
const settings = readPageSource('web-ui/src/pages/SettingsPage.js');
const mobileNav = fs.readFileSync('web-ui/src/settings/settings-mobile-nav.js', 'utf8');
const styles = fs.readFileSync('web-ui/src/styles/settings.css', 'utf8');
const settingsRouter = fs.readFileSync('src/gateway/routes/settings.router.ts', 'utf8');
assert.match(settingsRouter, /registerProblemReports\(router\)/);
const routes = fs.readFileSync('src/gateway/routes/problem-reports.ts', 'utf8');

assert.match(html, /id="settings-tab-diagnostics"/);
assert.match(html, /id="settings-panel-diagnostics"/);
assert.match(html, /<option value="off">Off<\/option><option value="on_request">When I ask<\/option><option value="auto">Automatic<\/option>/);
assert.match(settings, /if \(t === 'diagnostics'\) pendingLoads\.push\(loadProblemReports\(\)\)/);
assert.match(settings, /diagnostics: \{ wire: wireProblemReports/);
assert.match(settings, /Copy as issue/);
assert.match(settings, /data-problem-dismiss/);
assert.match(settings, /data-problem-close-form/);
assert.match(settings, /data-problem-reopen/);
assert.match(settings, /settings-problem-reports-clear/);
assert.match(mobileNav, /settings-tabstrip/);
assert.match(mobileNav, /querySelectorAll/);
assert.match(styles, /settings-problem-report-group/);
assert.match(routes, /router\.get\('\/api\/problem-reports'/);
assert.match(routes, /router\.patch\('\/api\/problem-reports'/);
assert.match(routes, /Provide exactly one of: mode, close, reopen, dismiss, or clear/);
console.log('problem reports UI contract: PASS');
