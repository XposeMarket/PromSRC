/**
 * One tool, one implementation.
 *
 * executeToolRaw asks the capability registry first, so a `case 'x'` in the
 * executor switch or a handler for a tool the registry claims can never run.
 * About sixty tools used to exist in both places, and fixes landed in the copy
 * that never executes. This fails when a second copy comes back.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { getRegisteredCapabilityExecutors } from './capabilities/registry';

// Unreachable copies that open work is still editing. Delete the block, then its line here.
const PENDING_REMOVAL = new Set([
  'handlers/default-tools.ts: mcp__*',
  'handlers/default-tools.ts: mcp_server_manage',
  'handlers/default-tools.ts: set_agent_model',
  'handlers/default-tools.ts: get_agent_models',
]);

const claimed = (name: string) => getRegisteredCapabilityExecutors().some((executor) => executor.canHandle(name));
const isName = (node: ts.Node) => ts.isIdentifier(node) && node.text === 'name';

/** Tool names a dispatcher file implements: `switch (name) { case 'x' }` and `if (name === 'x')`. */
function implementedTools(source: string, includeIfs: boolean): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isSwitchStatement(node) && isName(node.expression)) {
      for (const clause of node.caseBlock.clauses) {
        if (ts.isCaseClause(clause) && ts.isStringLiteral(clause.expression)) found.push(clause.expression.text);
      }
    }
    if (includeIfs && ts.isIfStatement(node)) {
      const test = node.expression;
      if (ts.isBinaryExpression(test) && test.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
        && isName(test.left) && ts.isStringLiteral(test.right)) found.push(test.right.text);
      if (ts.isCallExpression(test) && ts.isPropertyAccessExpression(test.expression)
        && isName(test.expression.expression) && test.expression.name.text === 'startsWith'
        && ts.isStringLiteral(test.arguments[0])) found.push(`${test.arguments[0].text}*`);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile('dispatcher.ts', source, ts.ScriptTarget.Latest, true));
  return found;
}

const files = [
  'subagent-executor.ts',
  ...fs.readdirSync(path.join(__dirname, 'handlers'))
    .filter((file) => file.endsWith('.ts') && !file.endsWith('.regression.ts'))
    .map((file) => `handlers/${file}`),
];
let checked = 0;
const duplicates: string[] = [];
for (const file of files) {
  // `if (name === ...)` in the executor itself runs before the registry (wrappers, UI cards), so only its switch counts.
  for (const tool of implementedTools(fs.readFileSync(path.join(__dirname, file), 'utf8'), file.startsWith('handlers/'))) {
    checked += 1;
    if (claimed(tool)) duplicates.push(`${file}: ${tool}`);
  }
}

assert.ok(checked > 200, `expected to read the real dispatch tables, saw ${checked} tools`);
assert.ok(claimed('web_search') && claimed('schedule_job') && !claimed('read_file'), 'registry ownership probe');
assert.deepEqual(implementedTools("switch (name) { case 'web_search': break; } if (name === 'timer') {}", true), ['web_search', 'timer']);
assert.deepEqual(
  [...new Set(duplicates)].sort(),
  [...PENDING_REMOVAL].sort(),
  'A capability executor already answers these tools, so this copy never runs. Edit the capability executor instead.',
);
console.log(`tool-single-owner: ${checked} handler tools checked, ${PENDING_REMOVAL.size} copies pending removal`);
