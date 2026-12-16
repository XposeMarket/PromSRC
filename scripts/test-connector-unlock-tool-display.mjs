// PR #1230: Slack connects with a bot token only, so connector_slack_search
// stays registered (it returns a clear "needs a user token" error) but must
// not be advertised as a tool that connecting unlocks. Checks the real display
// data behind the desktop "AI Tools (connect to unlock)" list and the mobile
// plugin sheet, fed from the real Slack manifest.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const manifest = JSON.parse(read('src/extensions/bundled/connectors/slack/prometheus.extension.json'));
const registered = manifest.ownership.tools;
const SEARCH = 'connector_slack_search';
const REMAINING = ['connector_slack_list_channels', 'connector_slack_send_message', 'connector_slack_get_history', 'connector_slack_api_request'];

// The handler stays registered: manifest ownership and runtime both keep it.
assert.ok(registered.includes(SEARCH), 'connector_slack_search stays registered in the manifest');
assert.match(read('src/extensions/bundled/connectors/slack/runtime.ts'), /name: 'connector_slack_search'/, 'runtime keeps the unavailable search handler');
// No scope change: search:read / user_scope are still not requested.
assert.doesNotMatch(JSON.stringify(manifest.connection), /search:read|user_scope/, 'Slack must not request search:read or a user scope');

const { connectorToolDisplay, unavailableConnectorToolReason } = await import('../web-ui/src/features/connectors/connector-tool-availability.js');

// Reason text matches the runtime's own unavailable message.
const runtimeMessage = read('src/integrations/connectors/slack.ts').match(/SLACK_SEARCH_UNAVAILABLE = '([^']+)'/)?.[1];
assert.ok(runtimeMessage, 'runtime SLACK_SEARCH_UNAVAILABLE message must exist');
assert.equal(unavailableConnectorToolReason(SEARCH), runtimeMessage, 'UI reason must match the runtime unavailable message');

// Desktop display data (unauthenticated "connect to unlock" list).
const desktop = connectorToolDisplay(registered);
assert.deepEqual(desktop.unlockable, REMAINING, 'all other Slack tools are still listed as unlockable, in manifest order');
assert.equal(desktop.unlockable.includes(SEARCH), false, 'search is absent from the connect-to-unlock list');
assert.deepEqual(desktop.unavailable, [{ tool: SEARCH, reason: runtimeMessage }], 'search is shown as clearly unavailable');

// Desktop renderer: the unlock branch must render from `unlockable`, not raw tools.
const connections = read('web-ui/src/pages/ConnectionsPage.js');
const unlockStart = connections.indexOf('AI Tools (connect to unlock)');
assert.ok(unlockStart > 0, 'desktop unlock list exists');
const unlockBranch = connections.slice(connections.lastIndexOf('} else if (tools.length) {', unlockStart), connections.indexOf('} else {', unlockStart));
assert.match(unlockBranch, /connectorToolDisplay\(tools\)/, 'desktop unlock list uses the shared display helper');
assert.match(unlockBranch, /unlockable\.map\(/, 'desktop unlock list renders only unlockable tools');
assert.doesNotMatch(unlockBranch, /\btools\.map\(/, 'desktop unlock list must not render raw registered tools');
assert.match(unlockBranch, /not available: /, 'desktop marks unavailable tools as not available');

// Mobile display data: the real buildPluginRows fed the real Slack manifest.
const src = read('web-ui/src/mobile/mobile-plugins-page.js');
const body = src.slice(src.indexOf('const collator'), src.indexOf('function logoMarkup')).replace(/export function /g, 'function ');
const { buildPluginRows } = new Function('connectorToolDisplay', `${body}; return { buildPluginRows };`)(connectorToolDisplay);
for (const state of [{ connected: false }, { connected: true }]) {
  const [row] = buildPluginRows({ connectors: [{ id: manifest.id, name: manifest.name, ownership: manifest.ownership, ui: manifest.ui, state }] });
  assert.equal(row.toolCount, REMAINING.length, 'mobile tool count excludes the unavailable search tool');
  assert.deepEqual(row.tools, REMAINING, 'mobile lists the remaining Slack tools');
  assert.deepEqual(row.unavailableTools, [{ tool: SEARCH, reason: runtimeMessage }], 'mobile marks search as unavailable');
}
assert.match(src, /Not available<\/span>/, 'mobile sheet renders unavailable tools as Not available');

// Other connectors are untouched.
assert.deepEqual(connectorToolDisplay(['connector_gmail_search', 'connector_x_search']).unlockable, ['connector_gmail_search', 'connector_x_search']);

console.log('test-connector-unlock-tool-display: ok');
