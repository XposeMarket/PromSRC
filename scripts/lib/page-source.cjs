'use strict';
// Source-text tests read a page together with the feature modules it was split
// into, as one file: glue imports and `export` keywords are removed, state
// setters read as plain assignments and outside imports are merged. Any other
// file is returned as is.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');

// page file -> folder that holds its feature modules
const SPLIT_PAGES = { 'pages/ChatPage.js': 'chat', 'pages/SettingsPage.js': 'settings', 'mobile/mobile-pages.js': 'chat' };

const IMPORT = /^import\s+(?:([\w$]+)\s+from\s+|\*\s+as\s+([\w$]+)\s+from\s+|\{([^}]*)\}\s+from\s+)?'([^']+)';[^\S\n]*\n?/gm;
const SETTER = /^export function (\w+)\(value\) \{ return \(([\w$]+) = value\); \}\n/gm;
const SETTER_NOTE = /^\/\/ Imports are read-only bindings[^\n]*\n/m;

function splitFolder(file) {
  const normalized = file.split(path.sep).join('/');
  const page = Object.keys(SPLIT_PAGES).find((name) => normalized.endsWith(`/${name}`));
  const folder = page && path.join(path.dirname(file), SPLIT_PAGES[page]);
  return folder && fs.existsSync(folder) ? folder : null;
}

function readPageSource(input) {
  const file = path.resolve(input instanceof URL || String(input).startsWith('file:') ? fileURLToPath(input) : String(input));
  const pageText = fs.readFileSync(file, 'utf8');
  const folder = splitFolder(file);
  if (!folder) return pageText;

  const outside = new Map();
  const bodies = [];
  const setters = new Map();
  const seen = new Set();
  const visit = (current, text) => {
    const next = [];
    const rebase = (spec) => {
      if (!spec.startsWith('.')) return spec;
      const relative = path.relative(path.dirname(file), path.resolve(path.dirname(current), spec)).split(path.sep).join('/');
      return relative.startsWith('.') ? relative : `./${relative}`;
    };
    const body = text.replace(/\r\n/g, '\n').replace(IMPORT, (_, single, namespace, names, spec) => {
      const target = spec.startsWith('.') ? path.resolve(path.dirname(current), spec) : spec;
      if (target === file || String(target).startsWith(folder + path.sep)) { if (target !== file) next.push(target); return ''; }
      const key = rebase(spec);
      if (!outside.has(key)) outside.set(key, { named: new Set(), lines: new Set() });
      const entry = outside.get(key);
      if (single) entry.lines.add(`import ${single} from '${key}';`);
      else if (namespace) entry.lines.add(`import * as ${namespace} from '${key}';`);
      else if (names) for (const name of names.split(',').map((part) => part.trim()).filter(Boolean)) entry.named.add(name);
      else entry.lines.add(`import '${key}';`);
      return '';
    }).replace(SETTER_NOTE, '').replace(SETTER, (_, setter, variable) => { setters.set(setter, variable); return ''; })
      .replace(/\bimport\('(\.[^']+)'\)/g, (_, spec) => `import('${rebase(spec)}')`);
    bodies.push(current === file ? body : body.replace(/^export (?=(?:async )?function|const|let|var|class)/gm, ''));
    return next;
  };
  // The page imports every module in its original top-to-bottom order.
  const queue = visit(file, pageText);
  while (queue.length) {
    const current = queue.shift();
    if (seen.has(current)) continue;
    seen.add(current);
    queue.push(...visit(current, fs.readFileSync(current, 'utf8')));
  }
  const imports = [...outside].flatMap(([spec, entry]) => [...entry.lines, ...(entry.named.size ? [`import { ${[...entry.named].join(', ')} } from '${spec}';`] : [])]);
  const [root, ...modules] = bodies;
  const joined = [imports.join('\n'), ...modules, root].join('\n');
  // setName(value) -> (name = value): the closing parenthesis already matches.
  return joined.replace(/(?<![\w$.])(\w+)\(/g, (call, name) => (setters.has(name) ? `(${setters.get(name)} = ` : call));
}

// Browser fixtures serve the real page and need handles on module-private names.
// `hooks` maps a window name to the names (or expressions ending in a name) it
// exposes; each is added by the file that declares it, and the page publishes
// the finished object after every module has run.
function readPageModuleWithHooks(input, hooks) {
  const file = path.resolve(String(input));
  const text = fs.readFileSync(file, 'utf8');
  const declares = (name) => new RegExp(`^(?:export )?(?:async )?(?:function|const|let|var) ${name}\\b`, 'm').test(text)
    || [...text.matchAll(/^(?:export )?const \{([^}]*)\} =/gm)].some((match) => new RegExp(`(?:^|[,:\\s])${name}\\s*(?:,|$)`).test(match[1]));
  let extra = '';
  for (const [target, names] of Object.entries(hooks)) {
    for (const [key, expression] of Object.entries(Array.isArray(names) ? Object.fromEntries(names.map((name) => [name, name])) : names)) {
      if (declares(/[\w$]+$/.exec(expression)[0])) extra += `(window.__pending_${target} ??= {}).${key} = ${expression};\n`;
    }
    if (Object.keys(SPLIT_PAGES).some((page) => file.split(path.sep).join('/').endsWith(`/${page}`))) extra += `window.${target} = window.__pending_${target};\n`;
  }
  return extra ? `${text}\n${extra}` : text;
}

// Load one web UI module in Node with stand-ins for the parts of the page it uses.
// Names found in `stubs`, and everything imported from `stubbedPaths` (files or folders), come from
// `stubs` (undefined when absent); other imports load the real module.
async function importWithStubs(input, stubs, stubbedPaths) {
  const file = path.resolve(input instanceof URL || String(input).startsWith('file:') ? fileURLToPath(input) : String(input));
  const absolute = (spec) => (spec.startsWith('.') ? pathToFileURL(path.resolve(path.dirname(file), spec)).href : spec);
  const paths = stubbedPaths.map((spec) => path.resolve(path.dirname(file), spec));
  const key = `__stubs_${process.pid}_${stubCount += 1}`;
  globalThis[key] = stubs;
  const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
    .replace(/^import\s+\{([^}]*)\}\s+from\s+'([^']+)';/gm, (_, list, spec) => {
      const entries = list.split(',').map((part) => part.trim()).filter(Boolean).map((part) => part.split(/\s+as\s+/));
      const stubbed = ([name, local = name]) => local in stubs || paths.some((stubbed) => path.resolve(path.dirname(file), spec).startsWith(stubbed));
      const real = entries.filter((entry) => !stubbed(entry)).map((entry) => entry.join(' as '));
      const fake = entries.filter(stubbed).map(([name, local = name]) => local);
      return [real.length ? `import { ${real.join(', ')} } from '${absolute(spec)}';` : '', fake.length ? `const { ${fake.join(', ')} } = globalThis.${key};` : ''].filter(Boolean).join('\n');
    })
    .replace(/\bimport\('(\.[^']+)'\)/g, (_, spec) => `import('${absolute(spec)}')`);
  const folderPath = fs.mkdtempSync(path.join(os.tmpdir(), 'web-ui-stubs-'));
  const copy = path.join(folderPath, `${path.basename(file, '.js')}.mjs`);
  try {
    fs.writeFileSync(copy, text);
    return await import(pathToFileURL(copy).href);
  } finally {
    fs.rmSync(folderPath, { recursive: true, force: true });
  }
}
let stubCount = 0;

module.exports = { importWithStubs, readPageModuleWithHooks, readPageSource };
