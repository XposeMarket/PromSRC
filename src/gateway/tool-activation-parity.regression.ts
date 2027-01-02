/**
 * Harness-parity round 2 (Nov 30 2026): tool activation, core diet, desktop OCR.
 * npx tsx src/gateway/tool-activation-parity.regression.ts
 */
import assert from 'node:assert/strict';
import { detectStrongToolCategoryIntent, canAutoLoadToolCategory, NEVER_AUTO_LOAD_TOOL_CATEGORIES } from '../runtime/tool-category-strong-intent';
import { detectKeywordToolCategories } from '../runtime/tool-category-keyword-router';
import { evaluateToolDispatch, type ToolDispatchRequest } from './chat/tool-dispatch-policy';
import { withDesktopVision, desktopOcrChoiceFromArgs, shouldSkipDesktopOcr } from './desktop/ocr-policy';
import { extractDesktopCaptureAfter } from './chat/chat-helpers';
import { buildToolCatalog, handleToolSearchTool, invalidateToolCatalog, searchToolCatalog, summarizeToolCatalog } from './tool-search';
import { getExtensionRuntimeRegistry } from '../extensions/runtime-registry';
import { isRegisteredToolName } from './tool-builder';

// ── 1. Strong intent: loads only on unambiguous operation wording ──────────────
const positives: Array<[string, string]> = [
  ['Complete a purchase in a web store using a web browser. It is a JavaScript web app, so use a real web browser to work through it.', 'browser_automation'],
  ['open localhost:3000 and check the signup form', 'browser_automation'],
  ['go to https://example.com and grab the pricing table', 'browser_automation'],
  ['A Windows desktop app window titled **Bench Desk** is open on this computer\'s screen. Click Reveal code.', 'desktop_automation'],
  ['take a screenshot of my screen', 'desktop_automation'],
  ['generate an image of a red fox in the snow', 'media_generation'],
  ['make me a short video of waves at sunset', 'media_generation'],
  ['switch to opus', 'model_management'],
  ['switch over to grok 4.3 for the main chat', 'model_management'],
  ['post the market recap every weekday at 9:30', 'automation_scheduling'],
  ['use browser_act to click the login button', 'browser_automation'],
];
for (const [message, category] of positives) {
  assert.ok(detectStrongToolCategoryIntent(message).includes(category as any), `strong intent ${category}: ${message}`);
}
const negatives = [
  'Do not open localhost:3000; just explain the setup',
  'Lets review it all and test improve anywhere that its lacking and make it as close to production grade as possible',
  "Why did the preview cut off? Didn't you open it in the browser or did you fetch it?",
  'Build a browser game called "Neon Breakout" as a single index.html',
  'what is the browser tool for',
  'Spawn a subagent on opus 5.5 high and debate this plan',
  "Can you make a game i can play on my phone at work, i cant use the pc",
  'make the image bigger on the website hero',
  "don't use the browser, just fetch the page",
  'If an existing sign in is there and the in app browser isnt logged in, what would be the flow?',
  'make an svg of a lighthouse with a sweeping beam',
  'hello',
];
for (const message of negatives) {
  assert.deepEqual(detectStrongToolCategoryIntent(message), [], `no strong intent: ${message}`);
}
assert.deepEqual(detectStrongToolCategoryIntent("don't use any tools, just open localhost:3000 in your head"), [], 'explicit tool suppression wins');
assert.ok(detectStrongToolCategoryIntent('open localhost:3000, take a screenshot of my screen, and generate an image of a cat').length <= 2, 'capped');
for (const category of NEVER_AUTO_LOAD_TOOL_CATEGORIES) assert.equal(canAutoLoadToolCategory(category), false, category);
assert.equal(canAutoLoadToolCategory('browser_automation'), true);
assert.ok(!detectStrongToolCategoryIntent('use dev_source_edit to patch it').includes('prometheus_source_write' as any));

// The hint tier no longer reads "as close to" as a desktop window action.
assert.ok(!detectKeywordToolCategories('make it as close to production grade as possible on the desktop').has('desktop_automation'));

// ── 2. Dispatch: calling a tool from an unloaded category loads it ──────────────
const baseRequest = (overrides: Partial<ToolDispatchRequest> = {}): ToolDispatchRequest => ({
  name: 'browser_act',
  rawArguments: '{"action":"click","ref":3}',
  offered: new Set(['memory']),
  mode: 'enforce',
  isKnownTool: () => true,
  categoryOf: (name) => (name.startsWith('browser_') ? 'browser_automation' : name.startsWith('dev_source') ? 'prometheus_source_write' : name.startsWith('connector_') ? 'external_apps' : null),
  isCategoryActive: () => false,
  canAutoActivateCategory: (category) => canAutoLoadToolCategory(category),
  isBridgeCatalogTool: (name) => name.startsWith('connector_'),
  ...overrides,
});
const loaded = evaluateToolDispatch(baseRequest());
assert.equal(loaded.ok, true);
assert.equal(loaded.ok && loaded.activateCategory, 'browser_automation');
assert.equal(loaded.ok && loaded.warning?.code, 'auto_loaded');
const sourceWrite = evaluateToolDispatch(baseRequest({ name: 'dev_source_edit', rawArguments: '{}' }));
assert.equal(sourceWrite.ok, false, 'source edits stay explicit');
assert.match(!sourceWrite.ok ? sourceWrite.message : '', /request_tool_category/);
const restricted = evaluateToolDispatch(baseRequest({ restricted: true }));
assert.equal(restricted.ok, false, 'restricted runs never auto-load');
const bridged = evaluateToolDispatch(baseRequest({ name: 'connector_github_list_prs', rawArguments: '{"owner":"a","repo":"b"}' }));
assert.equal(bridged.ok, true);
assert.equal(bridged.ok && bridged.activateCategory, undefined, 'catalog tools run like tool_call without loading external_apps');
const malformed = evaluateToolDispatch(baseRequest({ rawArguments: '{"action":' }));
assert.equal(malformed.ok, false, 'malformed arguments refuse before any activation');
const legacyRefusal = evaluateToolDispatch(baseRequest({ canAutoActivateCategory: undefined }));
assert.equal(legacyRefusal.ok, false, 'callers that do not opt in keep the old refusal');
const alreadyActive = evaluateToolDispatch(baseRequest({ isCategoryActive: () => true }));
assert.equal(alreadyActive.ok && alreadyActive.activateCategory, undefined);

// ── 3. Desktop OCR: only when someone will read it ─────────────────────────────
assert.equal(desktopOcrChoiceFromArgs({}), undefined);
assert.equal(desktopOcrChoiceFromArgs({ skip_ocr: true }), true);
assert.equal(desktopOcrChoiceFromArgs({ ocr: true }), false);
assert.equal(desktopOcrChoiceFromArgs({ ocr: false }), true);
assert.equal(desktopOcrChoiceFromArgs({ skipOcr: false }), false);
const savedOcrEnv = process.env.PROMETHEUS_DESKTOP_OCR;
delete process.env.PROMETHEUS_DESKTOP_OCR;
assert.equal(withDesktopVision(false, () => shouldSkipDesktopOcr()), false);
assert.equal(withDesktopVision(true, () => shouldSkipDesktopOcr()), true);
assert.equal(shouldSkipDesktopOcr(undefined, () => true), true, 'vision model: skip OCR (image is attached, OCR text was never shown)');
assert.equal(shouldSkipDesktopOcr(undefined, () => false), false, 'text-only model keeps OCR');
assert.equal(shouldSkipDesktopOcr(undefined, () => { throw new Error('unknown'); }), false, 'unknown capability keeps OCR');
assert.equal(shouldSkipDesktopOcr(false, () => true), false, 'explicit ocr:true wins');
assert.equal(shouldSkipDesktopOcr(true, () => false), true, 'explicit skip wins');
process.env.PROMETHEUS_DESKTOP_OCR = 'always';
assert.equal(shouldSkipDesktopOcr(undefined, () => true), false);
process.env.PROMETHEUS_DESKTOP_OCR = 'never';
assert.equal(shouldSkipDesktopOcr(undefined, () => false), true);
if (savedOcrEnv === undefined) delete process.env.PROMETHEUS_DESKTOP_OCR; else process.env.PROMETHEUS_DESKTOP_OCR = savedOcrEnv;

// ── 4. Post-action observation reuses capture_after instead of a 2nd screenshot ─
assert.equal(extractDesktopCaptureAfter('Clicked (412, 300).'), null);
assert.equal(extractDesktopCaptureAfter('Clicked.\n\nCapture after action:\nDesktop screenshot captured (2400x1005).'), 'Desktop screenshot captured (2400x1005).');
assert.equal(extractDesktopCaptureAfter('Clicked.\n\nCapture after action:\nERROR: capture failed'), null, 'failed capture falls back to a fresh one');
assert.equal(extractDesktopCaptureAfter('Clicked.\n\nCapture after action:\n[DESKTOP_CANCELLED] interrupted'), null);
assert.equal(extractDesktopCaptureAfter('Done.\n\nCapture after action:\nstatus: ok'), null, 'only a real capture is reused');

// Negated explicit tool names do not load anything.
assert.deepEqual(detectStrongToolCategoryIntent('Do not call browser_act, just summarize the page text'), []);
assert.deepEqual(detectStrongToolCategoryIntent('never use desktop_input here'), []);
assert.deepEqual(detectStrongToolCategoryIntent('Do not call media_generate.'), [], 'negation applies to every matching pass');
assert.deepEqual(detectStrongToolCategoryIntent('Never use media_generate.'), []);
assert.deepEqual(detectStrongToolCategoryIntent('Do not call media_generate to generate an image'), [], 'whole negated clause removed');
assert.deepEqual(detectStrongToolCategoryIntent('Do not use browser_act or media_generate'), []);

// ── 4b. Window focus P/Invoke: GetCurrentThreadId must come from kernel32 ──────
{
  const { readFileSync } = require('node:fs') as typeof import('node:fs');
  const stateSource = readFileSync(require.resolve('./desktop/state'), 'utf8');
  assert.ok(!/DllImport\("user32\.dll"\)\]\s*public static extern uint GetCurrentThreadId/.test(stateSource), 'GetCurrentThreadId is not exported by user32.dll (FOCUS_FAILED)');
  assert.match(stateSource, /DllImport\("kernel32\.dll"\)\]\s*public static extern uint GetCurrentThreadId/);
}

// ── 5. tool_search / tool_call reach native category tools ─────────────────────
(async () => {
  invalidateToolCatalog();
  const coldSummary = summarizeToolCatalog();
  const catalog = buildToolCatalog();
  assert.equal(coldSummary, summarizeToolCatalog(catalog), 'cold external summary matches full catalog');
  assert.equal(summarizeToolCatalog(), coldSummary, 'full cache preserves the summary');
  const native = catalog.filter((entry) => entry.source === 'native');
  assert.ok(native.length > 20, `native category tools are searchable (${native.length})`);
  for (const entry of native) assert.ok(canAutoLoadToolCategory(entry.category), `${entry.name} category ${entry.category} is loadable`);
  assert.ok(native.some((entry) => entry.name === 'set_current_model' && entry.category === 'model_management'));
  assert.ok(native.some((entry) => entry.name === 'request_final_action_approval' && entry.category === 'browser_automation'));
  assert.ok(!native.some((entry) => /^dev_source|request_dev_source_edit/.test(entry.name)), 'source tools never searchable as native');
  assert.ok(!summarizeToolCatalog(catalog).includes('browser_automation'), 'prompt summary lists connected apps only');
  assert.ok(searchToolCatalog('switch the live chat model', 5, catalog).some((hit) => hit.name === 'set_current_model'));

  for (const alias of ['file_tree', 'validate_file', 'search_files']) assert.ok(!native.some(e => e.name === alias), alias);
  assert.ok(native.some(e => e.name === 'workspace_read'));
  const calls: string[] = [];
  const activated: string[] = [];
  const execute = async (name: string, args: any) => { calls.push(name); return { name, args, result: 'ok', error: false }; };
  const registry = getExtensionRuntimeRegistry();
  const original = registry.getConnectorIdForTool;
  const originalDefinitions = registry.listConnectedConnectorToolDefinitions;
  const direct = 'connector_fixture_bulk';
  registry.getConnectorIdForTool = name => name === direct ? 'fixture' : original.call(registry, name);
  try {
    assert.equal(isRegisteredToolName(direct), true);
    assert.equal(isRegisteredToolName(direct + '_invented'), false);
    // Exercise real catalog rebuilds, including when initial discovery exceeds the cache TTL.
    const fixtureDefinitions = () => [{ name: direct, description: 'bulk', parameters: { properties: { ids: { type: 'array', items: { type: 'string' } } }, required: ['ids'] } }];
    registry.listConnectedConnectorToolDefinitions = fixtureDefinitions;
    invalidateToolCatalog();
    assert.ok(summarizeToolCatalog().includes('fixture(1)'), 'summary sees connected fixture');
    registry.listConnectedConnectorToolDefinitions = () => [];
    invalidateToolCatalog();
    assert.ok(!summarizeToolCatalog().includes('fixture(1)'), 'summary drops disconnected fixture');
    registry.listConnectedConnectorToolDefinitions = fixtureDefinitions;
    invalidateToolCatalog();
    const result = await handleToolSearchTool('tool_search', { query: direct }, execute);
    assert.match(result!.result, /ids:string\[\]/);
    const bad = await handleToolSearchTool('tool_call', { name: direct, arguments: { ids: 'one' } }, execute);
    assert.ok(bad?.error && /ids must be a JSON array/.test(bad.result));
    assert.equal(calls.length, 0);
    const valid = await handleToolSearchTool('tool_call', { name: direct, arguments: { ids: ['one'] } }, execute);
    assert.equal(valid?.error, false);
    assert.deepEqual(calls.splice(0), [direct]);
  } finally {
    registry.getConnectorIdForTool = original;
    registry.listConnectedConnectorToolDefinitions = originalDefinitions;
    invalidateToolCatalog();
  }
  const ok = await handleToolSearchTool('tool_call', { name: 'set_current_model', arguments: { model: 'anthropic/claude-haiku-5-5' } }, execute, { activateCategory: (category) => activated.push(category) });
  assert.equal(ok?.error, false);
  assert.deepEqual(calls, [], 'native tools are loaded, never proxied through tool_call');
  assert.deepEqual(activated, ['model_management'], 'tool_call on a native tool loads its category');
  assert.match(String(ok?.result), /call it directly/);
  const blocked = await handleToolSearchTool('tool_call', { name: 'set_current_model', arguments: { model: 'x/y' } }, execute, { toolCeiling: ['memory', 'web_*'] });
  assert.equal(blocked?.error, true, 'a restricted run cannot reach native tools outside its ceiling');
  assert.deepEqual(calls, [], 'blocked call never executed');
  const noActivator = await handleToolSearchTool('tool_call', { name: 'set_current_model', arguments: {} }, execute, {});
  assert.equal(noActivator?.error, true, 'callers without a session activator get request_tool_category guidance');
  const search = await handleToolSearchTool('tool_search', { query: 'take a desktop screenshot' }, execute, { toolCeiling: ['memory'] });
  assert.ok(!/desktop_screen/.test(String(search?.result || '')), 'search hides native tools outside the ceiling');
  console.log(JSON.stringify({ nativeSearchable: native.length, positives: positives.length, negatives: negatives.length }));
  console.log('tool activation parity regression: PASS');
})().catch((error) => { console.error(error); process.exit(1); });
