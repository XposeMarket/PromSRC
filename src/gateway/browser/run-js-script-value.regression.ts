/**
 * Regression (harness bench 2026-11-30): browser_extract run_js with
 * multi-statement code and no `return` ("el.click(); JSON.stringify(x)")
 * returned undefined, so the model had to re-run every check as an
 * expression. Script mode returns the last expression's value, like the
 * DevTools console; return/await code keeps the async function-body path.
 */
import assert from 'node:assert/strict';
import { createContext, runInContext } from 'node:vm';
import { buildBrowserRunJsEnvelopeSource, formatBrowserRunJsEnvelope } from './diagnostics';

const run = async (code: string): Promise<any> => (0, eval)(buildBrowserRunJsEnvelopeSource(code));
// A page whose CSP omits 'unsafe-eval' (x.com, Dec 25 2026): eval and
// new Function throw EvalError, but the envelope itself is evaluated by
// CDP/executeJavaScript and still runs.
const cspPage = createContext({ marker: 'page', setTimeout }, { codeGeneration: { strings: false } });
const runCsp = async (code: string): Promise<any> => runInContext(buildBrowserRunJsEnvelopeSource(code), cspPage);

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

  // Wrapper locals never shadow page globals.
  assert.equal((await run('typeof serialize + typeof expressionFn')).text, 'undefinedundefined');

  // CSP pages: expression, async IIFE and return code all run without eval.
  assert.throws(() => runInContext('eval("1")', cspPage), { name: 'EvalError' });
  const cspExpr = await runCsp('marker + 1');
  assert.equal(cspExpr.ok, true, JSON.stringify(cspExpr));
  assert.equal(cspExpr.mode, 'expression');
  assert.equal(cspExpr.text, 'page1');
  const cspIife = await runCsp('(async()=>{const m=new Map([[1,2]]);await new Promise(r=>setTimeout(r,1));return JSON.stringify([...m])})()');
  assert.equal(cspIife.text, '[[1,2]]');
  const cspBody = await runCsp('const a = 2; return a * 3;');
  assert.equal(cspBody.mode, 'function-body');
  assert.equal(cspBody.text, '6');
  // Script code without return still runs once; the reply says how to get a value.
  const cspScript = await runCsp('globalThis.ran = (globalThis.ran || 0) + 1; ran');
  assert.equal(cspScript.ok, true);
  assert.equal(runInContext('ran', cspPage), 1);
  assert.match(formatBrowserRunJsEnvelope(cspScript), /CSP blocks eval.*return <value>/);
  const cspThrow = await runCsp("const z = 1; throw new Error('boom')");
  assert.equal(cspThrow.ok, false);
  assert.match(cspThrow.error, /boom/);

  // Unparseable code is a clean error envelope, not a broken wrapper.
  const bad = await run('const = ;');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /SyntaxError/);
  const breakout = await run('1); globalThis.__promBreak = 1; (2');
  assert.equal(typeof breakout.ok, 'boolean');
  console.log('run_js script value regression passed');
})().catch((err) => { console.error(err); process.exit(1); });
