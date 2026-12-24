/**
 * Runtime import cycles make a module's behavior depend on which file loads
 * first. This lists the groups that still exist; it fails when a new one
 * appears, when a listed group gains a file, or when one is fixed but still
 * listed. Type-only imports and imports used only as types do not count.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const KNOWN: Record<string, string[]> = {
  'voice tools and planned chats': [
    'gateway/routes/chat/pipeline/interactive-turn.ts', 'gateway/routes/tasks.router.ts', 'gateway/tasks/planned-chat-resume.ts',
    ...['context', 'core-tools', 'decision', 'fallback', 'realtime', 'spoken-reply', 'task-tools', 'tool-definitions', 'tool-executor', 'tool-helpers']
      .map((name) => `gateway/routes/chat/voice/${name}.ts`),
  ],
  'desktop automation': [
    'gateway/desktop-platform-win32.ts', 'gateway/desktop-platform.ts', 'gateway/desktop-tools.ts',
    ...['accessibility', 'apps', 'interaction-actions', 'interaction-context', 'state', 'window-actions', 'window-core', 'window-mid']
      .map((name) => `gateway/desktop/${name}.ts`),
  ],
  'fal model catalog': ['media-engine/catalog.ts', 'media-engine/fal-catalog.ts', 'media-engine/providers.ts'],
  'creative transcription': ['gateway/creative/generative-pipeline.ts', 'tools/media-analysis.ts'],
};

type Graph = Map<string, Set<string>>;

/** Files a module needs at run time, as the compiler would keep them. */
export function runtimeImports(file: string, source: string, resolve: (from: string, spec: string) => string | null): Set<string> {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const used = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return;
    if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) return;
    if (ts.isIdentifier(node)) used.add(node.text);
    ts.forEachChild(node, visit);
  };
  visit(tree);
  const out = new Set<string>();
  for (const statement of tree.statements) {
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
    if (!statement.moduleSpecifier || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (ts.isExportDeclaration(statement)) { if (statement.isTypeOnly) continue; } else if (statement.importClause) {
      const clause = statement.importClause;
      if (clause.isTypeOnly) continue;
      const names = clause.name ? [clause.name.text] : [];
      if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) names.push(clause.namedBindings.name.text);
      else if (clause.namedBindings) names.push(...clause.namedBindings.elements.filter((item) => !item.isTypeOnly).map((item) => item.name.text));
      if (!names.some((name) => used.has(name))) continue;
    }
    const target = resolve(file, statement.moduleSpecifier.text);
    if (target && target !== file) out.add(target);
  }
  return out;
}

/** Strongly connected groups of two or more files. */
export function findCycles(graph: Graph): string[][] {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const groups: string[][] = [];
  const connect = (node: string): void => {
    index.set(node, index.size);
    low.set(node, index.get(node)!);
    stack.push(node);
    onStack.add(node);
    for (const next of graph.get(node) || []) {
      if (!index.has(next)) { connect(next); low.set(node, Math.min(low.get(node)!, low.get(next)!)); }
      else if (onStack.has(next)) low.set(node, Math.min(low.get(node)!, index.get(next)!));
    }
    if (low.get(node) !== index.get(node)) return;
    const group = stack.splice(stack.indexOf(node));
    group.forEach((member) => onStack.delete(member));
    if (group.length > 1) groups.push(group.sort());
  };
  for (const node of graph.keys()) if (!index.has(node)) connect(node);
  return groups;
}

const files = new Map<string, string>();
const walk = (dir: string): void => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) { if (entry.name !== 'testing') walk(file); continue; }
    if (!entry.name.endsWith('.ts') || entry.name.endsWith('.d.ts') || /\.(regression|stress|test)\./.test(entry.name)) continue;
    files.set(path.relative(__dirname, file).replace(/\\/g, '/'), fs.readFileSync(file, 'utf8'));
  }
};
walk(__dirname);
const resolve = (from: string, spec: string): string | null => {
  if (!spec.startsWith('.')) return null;
  const base = path.posix.join(path.posix.dirname(from), spec).replace(/\.js$/, '');
  return [`${base}.ts`, `${base}/index.ts`].find((candidate) => files.has(candidate)) || null;
};

const sample = new Map([['a.ts', "import { b } from './b'; b();"], ['b.ts', "import { a } from './a'; export const b = () => a;"], ['c.ts', "import { a } from './a'; type T = typeof a;"]]);
const sampleGraph: Graph = new Map([...sample].map(([file, source]) => [file, runtimeImports(file, source, (_from, spec) => `${spec.slice(2)}.ts`)]));
assert.deepEqual(findCycles(sampleGraph), [['a.ts', 'b.ts']], 'finds a real cycle and ignores a type-only import');

const cycles = findCycles(new Map([...files].map(([file, source]) => [file, runtimeImports(file, source, resolve)])));
assert.ok(files.size > 500);
assert.deepEqual(
  cycles.sort((a, b) => a[0].localeCompare(b[0])),
  Object.values(KNOWN).map((group) => [...group].sort()).sort((a, b) => a[0].localeCompare(b[0])),
  'Move what both sides need into its own file. Remove a group from KNOWN once it is fixed.',
);
console.log(`import-cycles: ${files.size} files, ${cycles.length} known groups left`);
