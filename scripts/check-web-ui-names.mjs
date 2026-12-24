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

// Globals set by classic vendor scripts. Functions published on window and called
// bare elsewhere are discovered from the source, see availableGlobals().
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
  // Published only once the Proposals or Settings page has been opened.
  'web-ui/src/pages/TeamsPage.js:loadProposals',
  'web-ui/src/pages/TeamsPage.js:checkPendingProposalsBadge',
  'web-ui/src/legacy-desktop-bootstrap.js:loadProposals',
  'web-ui/src/legacy-desktop-bootstrap.js:checkPendingProposalsBadge',
  'web-ui/src/legacy-desktop-bootstrap.js:refreshOpenAIModels',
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

// `typeof name === 'function' && name()` and the if/ternary forms are safe.
function isGuarded(node) {
  const tested = new RegExp(`\\btypeof ${node.text.replace(/\$/g, '\\$')}\\b`);
  for (let child = node, parent = node.parent; parent && !ts.isSourceFile(parent); child = parent, parent = parent.parent) {
    if (ts.isTypeOfExpression(parent)) return true;
    const condition = ts.isIfStatement(parent) && parent.thenStatement === child ? parent.expression
      : ts.isConditionalExpression(parent) && parent.whenTrue === child ? parent.condition
        : ts.isBinaryExpression(parent) && parent.right === child && parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ? parent.left : null;
    if (condition && tested.test(condition.getText())) return true;
  }
  return false;
}

function publishedNames(text) {
  const names = new Set();
  for (const match of text.matchAll(/\b(?:window|globalThis|global)\.([\w$]+)\s*(?:\|\||\?\?)?=[^=]/g)) names.add(match[1]);
  for (const match of text.matchAll(/Object\.assign\(\s*window\s*,\s*\{([^}]*)\}/g)) for (const part of match[1].split(',')) names.add(part.split(':')[0].trim());
  return names;
}

// desktop-entry.js always loads these, so what they publish on window exists for
// everyone. Any other page is loaded on demand: its globals only count for files
// that import it. A bare call elsewhere throws until that page is opened.
const STARTUP = ['desktop-entry.js', 'app.js', 'chat/external-agent-desktop.js', 'mobile/mobile-entry.js', 'pages/ChatPage.js'].map((file) => path.join(source, file));
const DOCUMENTS = ['index.html', 'mobile.html'].map((file) => path.join(root, 'web-ui', file));

function availableGlobals(own, startup, documents) {
  const byPath = new Map(own.map((file) => [path.resolve(file.fileName), file]));
  const published = new Map(own.map((file) => [file, publishedNames(file.text)]));
  const reach = (start) => {
    const seen = new Set();
    const queue = [...start];
    while (queue.length) {
      const file = queue.pop();
      if (!file || seen.has(file)) continue;
      seen.add(file);
      for (const statement of file.statements) {
        const specifier = statement.moduleSpecifier?.text;
        if (specifier?.startsWith('.')) queue.push(byPath.get(path.resolve(path.dirname(file.fileName), specifier)));
      }
    }
    return seen;
  };
  const always = new Set(VENDOR_GLOBALS);
  for (const file of reach(startup.map((name) => byPath.get(path.resolve(name))))) for (const name of published.get(file)) always.add(name);
  for (const document of documents) if (ts.sys.fileExists(document)) for (const name of publishedNames(ts.sys.readFile(document))) always.add(name);
  return (file) => {
    let local;
    return (name) => {
      if (always.has(name)) return true;
      local ??= [...reach([file])].map((reached) => published.get(reached));
      return local.some((names) => names.has(name));
    };
  };
}

export function checkWebUiNames(files = ts.sys.readDirectory(source, ['.js', '.mjs']), { startup = STARTUP, documents = DOCUMENTS } = {}) {
  const program = ts.createProgram(files, {
    allowJs: true, checkJs: true, noEmit: true, strict: false, skipLibCheck: true, types: [],
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    moduleDetection: ts.ModuleDetectionKind.Force, // every file is loaded as a module, even without imports
    lib: ['lib.es2023.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
  });
  const checker = program.getTypeChecker();
  const wanted = new Set(files.map((file) => path.resolve(file)));
  const own = program.getSourceFiles().filter((file) => wanted.has(path.resolve(file.fileName)) && !file.fileName.includes('/vendor/'));
  const globalsFor = availableGlobals(own, startup, documents);

  const problems = [];
  for (const file of own) {
    const isGlobal = globalsFor(file);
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
        if (!symbol && !isGlobal(node.text) && !isGuarded(node)) report(node, 'undefined name');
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
