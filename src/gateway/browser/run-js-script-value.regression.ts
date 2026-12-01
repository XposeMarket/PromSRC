/**
 * Regression (harness bench 2026-11-30): browser_extract run_js with
 * multi-statement code and no `return` ("el.click(); JSON.stringify(x)")
 * returned undefined, so the model had to re-run every check as an
 * expression. Script mode returns the last expression's value, like the
 * DevTools console; return/await code keeps the async function-body path.
 */
import assert from 'node:assert/strict';
import { buildBrowserRunJsEnvelopeSource, formatBrowserRunJsEnvelope } from './diagnostics';

const run = async (code: string): Promise<any> => (0, eval)(buildBrowserRunJsEnvelopeSource(code));

(async () => {
  const multi = await run("globalThis.__promClicked = true; JSON.stringify({ clicked: globalThis.__promClicked })");
  assert.equal(multi.ok, true);
  assert.equal(multi.mode, 'script');
  assert.equal(multi.text, '{"clicked":true}');
  assert.match(formatBrowserRunJsEnvelope(multi), /JS result \(script, string\):\n\{"clicked":true\}/);

  const expr = await run('1 + 2');
  assert.equal(expr.mode, 'expression');
  assert.equal(expr.text, '3');

  assert.equal((await run('const label="return"; label.toUpperCase()')).text, 'RETURN');
  assert.equal((await run('const xs=[2]; xs.map(x=>{return x*2}).join()')).text, '4');
  const withReturn = await run('const x = 4; return x * 2;');
  assert.equal(withReturn.mode, 'function-body');
  assert.equal(withReturn.text, '8');

  const withAwait = await run('const v = await Promise.resolve(3); return v + 1;');
  assert.equal(withAwait.mode, 'function-body');
  assert.equal(withAwait.text, '4');

  // Re-running code that declares const/let must not hit "already declared".
  assert.equal((await run('const y = 1; y + 1')).text, '2');
  assert.equal((await run('const y = 1; y + 1')).text, '2');

  const thrown = await run("const z = 1; throw new Error('boom')");
  assert.equal(thrown.ok, false);
  assert.match(formatBrowserRunJsEnvelope(thrown), /ERROR: JS execution failed \(script\): .*boom/);

  // Script-mode declarations stay local: an existing page global survives.
  (globalThis as any).applicationState = 1;
  assert.equal((await run('var applicationState = 42; applicationState')).text, '42');
  assert.equal((globalThis as any).applicationState, 1, 'script vars do not overwrite page globals');

  // Statements with no value stay "returned undefined" (not an error).
  const noValue = await run('let q = 1; q++;');
  assert.equal(noValue.ok, true);
  console.log('run_js script value regression passed');
})().catch((err) => { console.error(err); process.exit(1); });
