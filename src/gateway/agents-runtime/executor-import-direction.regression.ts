/**
 * The executor imports the tool handlers. Nothing it imports from this folder
 * may import it back, or both sides start depending on which file loaded first.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'executor-direction-'));
process.env.PROMETHEUS_DATA_DIR = process.env.PROMETHEUS_WORKSPACE_DIR = dataDir;

const runtimeImport = (statement: ts.Statement): string | null => {
  if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) return null;
  if (!statement.moduleSpecifier || !ts.isStringLiteral(statement.moduleSpecifier)) return null;
  if (ts.isExportDeclaration(statement) ? statement.isTypeOnly : statement.importClause?.isTypeOnly) return null;
  return statement.moduleSpecifier.text;
};
const importsExecutor = (source: string): boolean => ts.createSourceFile('m.ts', source, ts.ScriptTarget.Latest, true)
  .statements.some((statement) => /(^|\/)subagent-executor(\.js)?$/.test(runtimeImport(statement) || ''));

const files: string[] = [];
const walk = (dir: string): void => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(file);
    else if (entry.name.endsWith('.ts') && !entry.name.includes('.regression.') && entry.name !== 'subagent-executor.ts') files.push(file);
  }
};
walk(__dirname);

assert.ok(files.length > 40);
assert.equal(importsExecutor("import { executeTool } from '../subagent-executor';"), true, 'detects a runtime import');
assert.equal(importsExecutor("import type { ExecuteToolDeps } from '../subagent-executor';"), false, 'types are free');
assert.deepEqual(
  files.filter((file) => importsExecutor(fs.readFileSync(file, 'utf8'))).map((file) => path.relative(__dirname, file)),
  [],
  'Move the shared helper into its own file, or use execute-tool-again.ts to run another tool.',
);

// A handler loaded first, before the executor, can still run another tool through it.
const { executeTool } = require('./execute-tool-again') as typeof import('./execute-tool-again');
process.exitCode = 1; // a call that never settles must not look like a pass
void executeTool('spawn_subagent', { run_now: false, create_if_missing: { constraints: 'not-an-array' } }, dataDir, {} as any, 'executor_direction_test').then((result) => {
  assert.equal(result.error, true, 'the executor still checks the arguments of a tool started this way');
  assert.match(String(result.result), /INVALID_CREATE_SCHEMA/);
  console.log(`executor-import-direction: ${files.length} files checked, late lookup works`);
  process.exit(0);
}).catch((error) => { console.error(error); process.exit(1); });
