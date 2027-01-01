// Regression for legacy POST /api/connections/disconnect: owner gate, small body limit,
// X lifecycle tombstone fail-closed (no mutation after stop failure), and the desktop window's proof.
// Source checks here; runtime denial/approval HTTP proof lives in scripts/test-protected-plugin-http.ts.
import fs from 'fs';
import path from 'path';

const root = process.cwd();
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');
const failures: string[] = [];
const check = (name: string, ok: boolean) => {
  if (!ok) failures.push(name);
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
};

const conn = read('src/gateway/routes/connections.router.ts');
// The gate lets a paired phone through only for plugins it can itself connect (#873); everyone else needs owner
// proof. plugin-setup-access.regression.ts drives that gate over HTTP.
check('legacy disconnect route is gated before its handler', /router\.post\('\/api\/connections\/disconnect',\s*\(req: any, res: any, next: \(\) => void\) => requirePluginDisconnect\(req, res, next, undefined, pairedLegacyDisconnectAllowed\(String\(req\.body\?\.id \|\| ''\)\)\),/.test(conn));

const xStart = conn.indexOf("if (id === 'x')");
const tombstoneAt = conn.indexOf("setPluginCredentialState(getConfig().getConfigDir(), 'x', true, 'disconnect')", xStart);
const clearAt = conn.indexOf('clearXApiTokens(getConfig().getConfigDir())', xStart);
check('X legacy disconnect persists lifecycle tombstone before clearing tokens', xStart > 0 && tombstoneAt > xStart && clearAt > tombstoneAt);
check('tombstone sits in its own try, not the swallowed best-effort block', /if \(id === 'x'\) \{\s*try \{\s*$/.test(conn.slice(xStart, tombstoneAt)));
check('tombstone failure returns fixed-text 503 and returns before mutation', /^[\s\S]*?\} catch \{[\s\S]*?res\.status\(503\)\.json\(\{ error: 'CONNECTOR_STOP_FAILED' \}\);\s*return;\s*\}\s*clearXApiTokens/.test(conn.slice(tombstoneAt, clearAt + 40)));

const app = read('src/gateway/core/app.ts');
const rawLine = app.split('\n').find(l => l.includes("limit: '32kb'") && l.includes("'/api/connections-v2'")) || '';
check('app.ts 32kb parser lists /api/connections/disconnect', rawLine.includes("'/api/connections/disconnect'"));

// Without the proof on a route, its button fails in the desktop app; on any other route it would leak.
const { pluginOwnerRoute } = require('../electron/plugin-owner-transport.js');
for (const route of [
  '/api/connections/disconnect', '/api/connections/credentials', '/api/auth/x-api/disconnect', '/api/auth/x-api/credentials',
  '/api/connections-v2/conn_1/disconnect', '/api/connection-attempts/a-1/connect', '/api/connection-attempts/a-1/prepare-input', '/api/connection-secure-input/s-1',
  '/api/connector-accounts/gmail/add', '/api/connector-accounts/gmail/cancel-add', '/api/connector-accounts/gmail/work/default', '/api/connector-accounts/gmail/work/remove',
  '/api/protected-plugins/request', '/api/protected-plugins/x/delete', '/api/protected-plugins/x/disconnect', '/api/protected-plugins/connection/stripe/delete',
  '/api/protected-plugins/connection/stripe/disconnect', '/api/protected-plugins/phone-signin/gmail', '/api/approvals/ap-1/approve',
]) check(`desktop window proves itself on POST ${route}`, pluginOwnerRoute('POST', route) && !pluginOwnerRoute('GET', route));
for (const route of ['/api/settings', '/api/approvals/ap-1', '/api/approvals/ap-1/deny', '/api/connections/disconnect/x', '/x/api/connections/disconnect', '/api/pairing/devices/d/owner-approval']) check(`no proof is sent to ${route}`, !pluginOwnerRoute('POST', route));

if (failures.length) {
  console.error(`FAILED: ${failures.join('; ')}`);
  process.exit(1);
}
console.log('test-legacy-disconnect-owner: PASS');
