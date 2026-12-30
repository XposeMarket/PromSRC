/**
 * Runtime import cycles make a module's behavior depend on which file loads
 * first. This lists the groups that still exist; it fails when a new one
 * appears, when a listed group gains a file, or when one is fixed but still
 * listed. Type-only imports and requires inside functions do not count.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { transform } from 'esbuild';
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
type Resolve = (from: string, spec: string) => string | null;

/** Files a module loads as soon as it loads: the top-level requires left once its types are gone. */
async function runtimeImports(file: string, source: string, resolve: Resolve): Promise<Set<string>> {
  // esbuild drops type-only imports like TypeScript does, and compiles all files side by side.
  const { code } = await transform(source, { loader: 'ts', format: 'cjs', target: 'es2022', sourcefile: file, tsconfigRaw: '{}' });
  const out = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionLike(node)) return; // a lazy require does not decide load order
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require') {
      const spec = node.arguments[0];
      const target = spec && ts.isStringLiteralLike(spec) ? resolve(file, spec.text) : null;
      if (target && target !== file) out.add(target);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(`${file}.js`, code, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS));
  return out;
}

const runtimeGraph = async (sources: Map<string, string>, resolve: Resolve): Promise<Graph> =>
  new Map(await Promise.all([...sources].map(async ([file, source]) => [file, await runtimeImports(file, source, resolve)] as const)));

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
const resolve: Resolve = (from, spec) => {
  if (!spec.startsWith('.')) return null;
  const base = path.posix.join(path.posix.dirname(from), spec).replace(/\/$/, '').replace(/\.js$/, '');
  return [`${base}.ts`, `${base}/index.ts`].find((candidate) => files.has(candidate)) || null;
};

// a.ts needs b.ts; whether they form a cycle depends on what b.ts keeps of its import of a.ts at run time.
// FROM_A stands for './a', so the check that every written require path exists does not read these samples.
const sampleCycles = async (back: string): Promise<string[][]> => {
  const sample = new Map([['a.ts', "import { b } from './b'; b();"], ['b.ts', `${back.replace('FROM_A', "'./a'")}\nexport const b = () => 1;`]]);
  return findCycles(await runtimeGraph(sample, (_from, spec) => `${spec.slice(2)}.ts`));
};
async function main(): Promise<void> {
  for (const runs of ["import { a } from FROM_A; a();", "import FROM_A;", "export * from FROM_A;", "import a = require(FROM_A); a();", "const a = require(FROM_A);"]) {
    assert.deepEqual(await sampleCycles(runs), [['a.ts', 'b.ts']], `finds the cycle in: ${runs}`);
  }
  for (const erased of ["import type { A } from FROM_A;", "export { type A } from FROM_A;", "import { A } from FROM_A; export type { A };", "import { A } from FROM_A; const o = { A: 1 }; let x: A;", "const lazy = () => require(FROM_A);"]) {
    assert.deepEqual(await sampleCycles(erased), [], `no run-time cycle in: ${erased}`);
  }
  assert.equal(resolve('gateway/server-v2.ts', './creative/onnx/'), files.has('gateway/creative/onnx/index.ts') ? 'gateway/creative/onnx/index.ts' : null);

  // Compiling is slow, so first keep only files that could be in a cycle: every relative path they mention, types included.
  const mentioned: Graph = new Map([...files].map(([file, source]) => [
    file, new Set([...source.matchAll(/['"`](\.[^'"`\n]*)['"`]/g)].map((match) => resolve(file, match[1])).filter((target): target is string => !!target && target !== file)),
  ]));
  const suspects = new Set(findCycles(mentioned).flat());
  const cycles = findCycles(await runtimeGraph(new Map([...suspects].map((file) => [file, files.get(file)!])), resolve));
  assert.ok(files.size > 500);
  assert.deepEqual(
    cycles.sort((a, b) => a[0].localeCompare(b[0])),
    Object.values(KNOWN).map((group) => [...group].sort()).sort((a, b) => a[0].localeCompare(b[0])),
    'Move what both sides need into its own file. Remove a group from KNOWN once it is fixed.',
  );
  console.log(`import-cycles: ${files.size} files, ${suspects.size} compiled, ${cycles.length} known groups left`);
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
