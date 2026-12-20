import assert from 'node:assert/strict';
import { turnContracts } from './tools/turn-contracts';

import { evaluateToolDispatch, toolNameSetOf } from './chat/tool-dispatch-policy';
import { buildTools, getToolCategory, hideDuplicateWorkspaceSchemas } from './tool-builder';
import { autoActivateToolCategories } from './tool-category-auto-activation';
import { detectStrongToolCategoryIntent } from '../runtime/tool-category-strong-intent';
import { getAdditionalToolCategories } from '../runtime/tool-category-manifest';

// Broad keyword mentions never load tools; only strong intent does (tool-category-strong-intent.ts).
for (const message of ['hello', 'slack gmail connector schedule automation']) {
  const marks: string[] = [];
  assert.deepEqual(autoActivateToolCategories('isolated-test', message, 8, label => marks.push(label), { strongIntent: true }), []);
  assert.deepEqual(marks, ['pre_context.toolcats.strong_intent']);
}
// Callers that do not opt in (realtime voice) stay inert.
assert.deepEqual(autoActivateToolCategories('isolated-test', 'open localhost:3000 in the browser', 0), []);
assert.deepEqual(detectStrongToolCategoryIntent('edit the file and run a test in the browser'), ['browser_automation']);

const deps = { getMCPManager: () => ({ getAllTools: () => [] }), skipDynamicExtensionTools: true };
const surface = (categories: string[]) => buildTools(deps, new Set(categories));
const names = (tools: any[]) => tools.map(tool => tool.function.name);
const core = surface([]);
const workspace = surface(['workspace_write']);
assert.deepEqual(workspace.slice(0, core.length), core, 'activating workspace must preserve every core schema at the front');
const workspaceBrowser = surface(['workspace_write', 'browser_automation']);
assert.deepEqual(workspaceBrowser.slice(0, workspace.length), workspace, 'new browser category must append, not insert before workspace');
const browser = surface(['browser_automation']);
const browserWorkspace = surface(['browser_automation', 'workspace_write']);
assert.deepEqual(browserWorkspace.slice(0, browser.length), browser, 'ordered cache entries must not conflate category activation order');
assert.deepEqual(new Set(names(workspaceBrowser)), new Set(names(browserWorkspace)), 'activation order changes position, not capabilities');
assert.deepEqual(surface(['file_ops']), workspace, 'category aliases retain canonical ordering');
assert.equal(new Set(names(workspaceBrowser)).size, workspaceBrowser.length, 'no duplicate tools');
assert.ok(names(core).includes('request_tool_category'));
assert.ok(!names(core).includes('workspace_edit'));
assert.ok(names(workspace).includes('workspace_edit'));
assert.deepEqual(surface([]), core, 'expiry/removal returns exactly core, with no session leakage');
// Core diet (2026-11-30): UI gates ride with browser/desktop, the live model switch with model_management,
// and workspace_read covers tree/search/validate.
for (const moved of ['set_current_model', 'request_final_action_approval', 'request_browser_login']) assert.ok(!names(core).includes(moved), `${moved} is not core`);
// Duplicates stay dispatchable (buildTools keeps them) but are not advertised on the provider surface.
for (const hidden of ['file_tree', 'search_files', 'validate_file']) {
  assert.ok(names(workspace).includes(hidden), `${hidden} remains a known, dispatchable tool`);
  assert.ok(!names(hideDuplicateWorkspaceSchemas(workspace, ['workspace_write'])).includes(hidden), `${hidden} schema is off the file surface`);
  assert.ok(names(hideDuplicateWorkspaceSchemas(workspace, ['workspace_write', 'prometheus_source_read'])).includes(hidden), `${hidden} stays with source-read`);
  assert.ok(names(hideDuplicateWorkspaceSchemas(workspace, ['workspace_write'], [hidden])).includes(hidden), `${hidden} stays when allowlisted`);
  assert.ok(names(hideDuplicateWorkspaceSchemas(workspace, ['workspace_write'], ['file_*', 'search_*', 'validate_*'])).includes(hidden), `${hidden} stays under a wildcard allowlist`);
}
assert.ok(getAdditionalToolCategories('validate_file').includes('prometheus_source_read'), 'validate_file stays with source-read alone');
// The wrapper schemas advertise the explicit OCR opt-in.
for (const wrapper of ['desktop_screen', 'desktop_window']) {
  const def: any = surface(['desktop_automation']).find((tool: any) => tool.function.name === wrapper);
  assert.equal(def?.function?.parameters?.properties?.ocr?.type, 'boolean', `${wrapper} exposes ocr`);
}
assert.ok(names(workspace).includes('read_files_batch'));
const cold = evaluateToolDispatch({
  name: 'read_files_batch', rawArguments: '{"files":[{"filename":"a.ts"}]}', offered: toolNameSetOf(turnContracts(core)),
  mode: 'enforce', restricted: false, isKnownTool: name => names(workspace).includes(name), categoryOf: getToolCategory,
  isCategoryActive: () => false, canAutoActivateCategory: category => category === 'workspace_write',
});
assert.ok(cold.ok && cold.activateCategory === 'workspace_write');
const loaded = [cold.activateCategory];
assert.ok(toolNameSetOf(turnContracts(hideDuplicateWorkspaceSchemas(surface(loaded), loaded))).has('read_files_batch'));
const scheduling = hideDuplicateWorkspaceSchemas(surface(['workspace_write','automation_scheduling']), ['workspace_write','automation_scheduling']);
const original = JSON.stringify(scheduling);
const compact = turnContracts(scheduling);
assert.deepEqual(names(compact), names(scheduling), 'projection preserves callable names and order');
for (const message of ['show scheduled jobs', 'list schedules', 'check the scheduled job and rerun it']) {
  const categories = detectStrongToolCategoryIntent(message);
  assert.ok(categories.includes('automation_scheduling'), message);
  const active = surface(categories);
  assert.deepEqual(turnContracts(active).filter(t => /^(schedule_|update_heartbeat)/.test(t.function.name)),
    active.filter(t => /^(schedule_|update_heartbeat)/.test(t.function.name)), message);
}
assert.equal(JSON.stringify(scheduling), original, 'cached tools must not be mutated');
assert.ok(JSON.stringify(compact).length < original.length);
assert.deepEqual(turnContracts(workspace.filter(t => t.function.name === 'read_files_batch')).map(t => t.function.name), ['read_files_batch']);

assert.ok(names(browser).includes('request_final_action_approval') && names(browser).includes('request_browser_login'));
assert.ok(names(surface(['desktop_automation'])).includes('request_final_action_approval'), 'final-action approval also rides with desktop');
assert.ok(!names(surface(['desktop_automation'])).includes('request_browser_login'));
assert.ok(names(surface(['model_management'])).includes('set_current_model'));
console.log(JSON.stringify({ coreTools: core.length, workspaceTools: workspace.length, workspaceBrowserTools: workspaceBrowser.length, coreSchemaChars: JSON.stringify(core).length, expandedSchemaChars: JSON.stringify(workspaceBrowser).length }));
console.log('stable tool surface regression: PASS');
