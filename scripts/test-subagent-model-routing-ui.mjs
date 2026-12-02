import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const picker = fs.readFileSync(path.join(root, 'web-ui/src/components/agent-model-picker.js'), 'utf8');
const modelRouting = fs.readFileSync(path.join(root, 'src/agents/model-routing.ts'), 'utf8');
const channels = fs.readFileSync(path.join(root, 'src/gateway/routes/channels.router.ts'), 'utf8');
const dispatch = fs.readFileSync(path.join(root, 'src/gateway/chat/chat-helpers.ts'), 'utf8');
const manager = fs.readFileSync(path.join(root, 'src/gateway/agents-runtime/subagent-manager.ts'), 'utf8');

assert.match(picker, /id=\"\$\{prefix\}-provider-/);
assert.match(picker, /id=\"\$\{prefix\}-modelselect-/);
assert.doesNotMatch(picker, /modelcustom|custom model id|type=\"text\"/i, 'subagent model controls must be dropdown-only');
assert.match(picker, /body: JSON\.stringify\(\{ model: fullModel \}\)/, 'model save must serialize the selected route');
assert.match(picker, /body: JSON\.stringify\(\{ model: '' \}\)/, 'clear must serialize an empty model override');
assert.match(picker, /body: JSON\.stringify\(\{ reasoning_effort: reasoningEffort \}\)/, 'reasoning save must serialize the per-agent override');
assert.match(picker, /Use Settings default/, 'reasoning selector must expose clear-to-inherit');
assert.match(picker, /Reasoning cleared \(using Settings default\)/, 'reasoning clear must be visible');

assert.match(modelRouting, /agent_model_defaults\.main_chat/, 'global Settings main-chat mirror must be a routing fallback');
assert.match(modelRouting, /resolveConfiguredAgentRouting/, 'model routing must expose complete route resolution');
assert.match(channels, /fallbackToPrimary: true/, 'manual agent runs must resolve the configured primary route');
assert.match(channels, /export async function runAgentTaskOnce/, 'Run task must use the shared chat runtime');
assert.doesNotMatch(channels, /agents\/spawner/, 'the retired Reactor spawner must stay gone');
assert.match(dispatch, /No model is configured for subagent/, 'no-model dispatch failure must be actionable');
assert.match(manager, /executorReasoningEffort: executorRouting\.reasoningEffort/, 'created subagent tasks must preserve inherited reasoning');

console.log('PASS: dropdown-only subagent UI, clear serialization, inherited routing, and actionable spawn contracts');

// Production mobile overview and cache, with a stateful gateway fixture. No live config writes.
const { chromium } = await import('playwright');
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  let override = 'high';
  const writes = [];
  const fixture = () => ({ id: 'test', name: 'Test agent', model: 'anthropic/claude-opus-5-5', reasoning_effort: override,
    effectiveModel: 'anthropic/claude-opus-5-5', effectiveReasoningEffort: override || 'medium',
    effectiveReasoningSource: override ? 'agent_override' : 'agent_model_default_reasoning.subagent' });
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== 'http://localhost:39999') return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<main id="page"></main>' });
    if (url.pathname.startsWith('/src/')) return route.fulfill({ contentType: 'text/javascript', path: path.join(root, 'web-ui', url.pathname) });
    if (url.pathname === '/api/agents/test/model') {
      writes.push([route.request().method(), route.request().postDataJSON()]);
      override = writes.at(-1)[1].reasoning_effort;
    }
    return route.fulfill({ json: url.pathname === '/api/agents' ? { agents: [fixture()] } : {} });
  });
  await page.goto('http://localhost:39999');
  const open = () => page.evaluate(async () => {
    const { renderSubagentDetailPage } = await import('/src/mobile/mobile-subagent-pages.js');
    await renderSubagentDetailPage(document.querySelector('#page'), { agentId: 'test' });
  });
  const effort = page.locator('#pm-sa-model-test-effort-test');
  await open();
  assert.equal(await effort.inputValue(), 'high');
  override = 'low'; // Another client changed the level after the list was cached.
  await open();
  assert.equal(await effort.inputValue(), 'low');
  for (const value of ['max', '', '']) {
    await effort.selectOption(value);
    const refreshed = page.waitForResponse(r => new URL(r.url()).pathname === '/api/agents');
    await page.locator('[onclick^="agentModelPickerSaveReasoning"]').click();
    await refreshed;
    await page.waitForFunction(v => document.querySelector('#pm-sa-model-test-effort-test')?.value === v, value);
    assert.deepEqual(writes.at(-1), ['PATCH', { reasoning_effort: value }]);
    if (!value) assert.equal(await effort.locator('option:checked').innerText(), 'Medium (inherited)');
  }
  await page.reload();
  await open();
  assert.equal(await effort.locator('option:checked').innerText(), 'Medium (inherited)');
  assert.equal(writes.length, 3);
  console.log('PASS: mobile reasoning edit, save, clear, and reopen');
} finally { await browser.close(); }
