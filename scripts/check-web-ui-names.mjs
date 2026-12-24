#!/usr/bin/env node
// The web UI is plain JavaScript, so nothing fails at build time when a function
// is renamed, moved to another module or never imported. This check resolves
// every name in web-ui/src and reports only the mistakes that break at runtime:
// undefined names, imports that do not exist, and writes to an imported or
// constant binding. It resolves names without type checking, so it stays fast.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = path.join(root, 'web-ui', 'src');

// Globals set by classic vendor scripts. Functions that one module publishes on
// window and another calls bare are discovered from the source below.
const VENDOR_GLOBALS = ['CodeMirror', 'marked', 'DOMPurify', 'Chart', 'mermaid', 'maplibregl', 'fabric', 'GIF', 'Iconify', 'jsQR', 'arguments', 'undefined'];

// Already broken before this check existed. Fix and delete; never add to it.
const KNOWN = [
  'web-ui/src/pages/chat/voice/realtime-control.js:speakWithServerTts',
  'web-ui/src/pages/TasksPage.js:ENDPOINTS',
  'web-ui/src/pages/TasksPage.js:_errBackdrop',
  'web-ui/src/pages/TasksPage.js:_errTaskId',
  'web-ui/src/pages/TasksPage.js:_errTemplate',
  'web-ui/src/pages/TasksPage.js:_errSelectedAction',
  'web-ui/src/pages/TasksPage.js:_errCategory',
  'web-ui/src/legacy-desktop-bootstrap.js:renderJobsList',
  'web-ui/src/legacy-desktop-bootstrap.js:logLines',
  'web-ui/src/mobile/mobile-tasks-pages.js:tasks',
];

function assigned(node) {
  let current = node;
  let parent = node.parent;
  while (ts.isParenthesizedExpression(parent) || ts.isArrayLiteralExpression(parent) || ts.isObjectLiteralExpression(parent) || ts.isSpreadElement(parent)
    || (ts.isPropertyAssignment(parent) && parent.initializer === current) || (ts.isShorthandPropertyAssignment(parent) && parent.name === current)) {
    current = parent;
    parent = parent.parent;
  }
  if (ts.isBinaryExpression(parent)) return parent.left === current && ts.isAssignmentOperator(parent.operatorToken.kind);
  if (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) return parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken;
  return (ts.isForOfStatement(parent) || ts.isForInStatement(parent)) && parent.initializer === current;
}

// True for identifiers that read or write a variable (not property keys, labels or declarations).
function isReference(node) {
  const parent = node.parent;
  if (ts.isShorthandPropertyAssignment(parent)) return parent.name === node;
  if (ts.isPropertyAccessExpression(parent) || ts.isQualifiedName(parent) || ts.isMetaProperty(parent)) return parent.expression === node || parent.left === node;
  if (parent.name === node || parent.propertyName === node || parent.label === node) return false;
  return !ts.isImportSpecifier(parent) && !ts.isExportSpecifier(parent) && !ts.isImportClause(parent) && !ts.isNamespaceImport(parent) && !ts.isJSDocTag?.(parent);
}

export function checkWebUiNames(files = ts.sys.readDirectory(source, ['.js', '.mjs'])) {
  const program = ts.createProgram(files, {
    allowJs: true, checkJs: true, noEmit: true, strict: false, skipLibCheck: true, types: [],
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ['lib.es2023.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
  });
  const checker = program.getTypeChecker();
  const wanted = new Set(files.map((file) => path.resolve(file)));
  const own = program.getSourceFiles().filter((file) => wanted.has(path.resolve(file.fileName)) && !file.fileName.includes('/vendor/'));
  const published = new Set(VENDOR_GLOBALS);
  for (const file of own) {
    for (const match of file.text.matchAll(/\b(?:window|globalThis|global)\.([\w$]+)\s*(?:\|\||\?\?)?=[^=]/g)) published.add(match[1]);
    for (const match of file.text.matchAll(/Object\.assign\(\s*window\s*,\s*\{([^}]*)\}/g)) for (const part of match[1].split(',')) published.add(part.split(':')[0].trim());
  }

  const problems = [];
  for (const file of own) {
    const report = (node, kind) => problems.push({
      file: path.relative(root, file.fileName).split(path.sep).join('/'),
      line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1, kind, name: node.text,
    });
    const visit = (node) => {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
        const target = checker.getSymbolAtLocation(node.moduleSpecifier);
        if (!target) { // a file without imports or exports has no module symbol
          const specifier = node.moduleSpecifier.text;
          if (specifier.startsWith('.') && !ts.sys.fileExists(path.resolve(path.dirname(file.fileName), specifier))) report(node.moduleSpecifier, 'missing module');
          return;
        }
        const bindings = ts.isImportDeclaration(node) ? node.importClause?.namedBindings : node.exportClause;
        const available = new Set(checker.getExportsOfModule(target).map((symbol) => symbol.name));
        if (bindings?.elements) for (const element of bindings.elements) {
          const name = element.propertyName || element.name;
          if (!available.has(name.text)) report(name, 'missing export');
        }
        return;
      }
      if (ts.isIdentifier(node) && isReference(node)) {
        const symbol = ts.isShorthandPropertyAssignment(node.parent) ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
        const guarded = ts.isTypeOfExpression(node.parent);
        if (!symbol && !guarded && !published.has(node.text)) report(node, 'undefined name');
        else if (symbol && assigned(node)) {
          const declaration = symbol.valueDeclaration;
          if (symbol.flags & ts.SymbolFlags.Alias) report(node, 'write to an imported binding');
          else if (declaration && ts.isVariableDeclaration(declaration) && declaration.getSourceFile() === file && ts.getCombinedNodeFlags(declaration) & ts.NodeFlags.Const) report(node, 'write to a constant');
        }
      }
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(file, visit);
  }
  return { problems, fileCount: own.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { problems, fileCount } = checkWebUiNames();
  const known = new Set(KNOWN);
  const found = new Set(problems.map((problem) => `${problem.file}:${problem.name}`));
  const fresh = problems.filter((problem) => !known.has(`${problem.file}:${problem.name}`));
  const stale = KNOWN.filter((entry) => !found.has(entry));
  for (const problem of fresh) console.error(`${problem.file}:${problem.line} ${problem.kind}: ${problem.name}`);
  for (const entry of stale) console.error(`${entry} is fixed: remove it from KNOWN in scripts/check-web-ui-names.mjs`);
  if (fresh.length || stale.length) {
    console.error(`[check-web-ui-names] ${fresh.length} new problem(s) in ${fileCount} files. Import the name from the module that owns it; change another module's state through its exported setter.`);
    process.exit(1);
  }
  console.log(`[check-web-ui-names] ok: ${fileCount} files, ${KNOWN.length} known issue(s)`);
}
