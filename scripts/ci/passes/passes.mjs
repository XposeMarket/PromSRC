// Which regressions already passed on main with exactly the inputs this checkout has.
//
// A push to main runs every regression and records, for each command, every repository file it read,
// directory it listed and path it probed (observe.cjs), as git blob ids. A pull request restores that
// record and skips a command only when every one of those inputs still has the same id. Anything that
// cannot be observed (git, a shell tool, a bundler or browser reading the checkout itself) makes the
// whole tree an input, so any edit reruns it. No record, a damaged or old one, or an input nobody can
// name all mean: run it. Pull requests never write the record.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const VERSION = 1;
const MAX_AGE_MS = 7 * 86_400_000; // dates, certificates and outside services drift
const sha = (value) => createHash('sha1').update(value).digest('hex');
const slash = (p) => p.replace(/\\/g, '/');

/** Git blob id of the file as it is on disk, line endings normalized like core.autocrlf. */
export function blobId(file, { raw = false } = {}) {
  let body;
  try { body = fs.readFileSync(file); } catch (error) { return error.code === 'EISDIR' ? 'dir' : 'absent'; }
  if (!raw && !body.includes(0) && body.includes(13)) body = Buffer.from(body.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
  return sha(Buffer.concat([Buffer.from(`blob ${body.length}\0`), body]));
}

/** The checkout's current content: git's index for unchanged files, the disk for everything else. */
const BUILD_SCRIPT = { backend: 'build:backend', 'web-ui': 'sync:web-ui' };
export function snapshot(root) {
  root = path.resolve(root);
  const git = (...args) => execFileSync('git', ['--no-optional-locks', '-c', 'core.quotepath=off', ...args], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28, windowsHide: true });
  const files = new Map();
  for (const line of git('ls-files', '-s', '-z').split('\0')) { const at = line.indexOf('\t'); if (at > 0) files.set(line.slice(at + 1), line.split(' ')[1]); }
  for (const item of git('status', '--porcelain', '-z', '--no-renames', '--untracked-files=all').split('\0')) {
    const rel = item.slice(3);
    if (!rel || rel.startsWith('.pr/') || /^(?:packages\/[^/]+\/)?node_modules(?:\/|$)/.test(rel)) continue;
    const id = blobId(path.join(root, rel));
    if (id === 'absent') files.delete(rel); else if (id !== 'dir') files.set(rel, id);
  }
  const memo = new Map();
  const cached = (key, make) => { if (!memo.has(key)) memo.set(key, make()); return memo.get(key); };
  const pkg = (() => { try { return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8').replace(/^\uFEFF/, '')); } catch { return {}; } })();
  const { scripts = {}, ...packageFields } = pkg;
  // A folder is its files that git would commit: build output and caches appearing in it are not edits.
  let folders = null;
  const children = (rel) => {
    if (!folders) {
      folders = new Map();
      for (const file of files.keys()) for (let at = file.length; at >= 0;) {
        const cut = file.lastIndexOf('/', at - 1);
        const parent = cut < 0 ? '' : file.slice(0, cut);
        if (!folders.has(parent)) folders.set(parent, new Set());
        const names = folders.get(parent);
        const name = file.slice(cut + 1, at);
        if (names.has(name)) break;
        names.add(name);
        at = cut;
      }
    }
    return folders.get(rel);
  };
  const tree = (prefix) => cached(`T${prefix}`, () => {
    const hash = createHash('sha1');
    for (const [rel, id] of [...files].sort((a, b) => (a[0] < b[0] ? -1 : 1))) if (!prefix || rel === prefix || rel.startsWith(`${prefix}/`)) hash.update(`${rel}\0${id}\0`);
    return hash.digest('hex');
  });
  const names = (prefix) => cached(`N${prefix}`, () => sha([...files.keys()].filter((rel) => !prefix || rel.startsWith(`${prefix}/`)).sort().join('\n')));
  return {
    root, files, scripts, tree, names, packageName: pkg.name,
    // What turns sources into a built output: the npm scripts that build it, the tests those run, and
    // every script that is not a test.
    producer: (output) => cached(`G${output}`, () => {
      const chain = commandKey(`npm run ${BUILD_SCRIPT[output]}`, scripts);
      return sha(JSON.stringify([chain, [...files].filter(([rel]) => /^scripts\//.test(rel) && (chain.includes(rel) || !/^scripts\/(?:ci\/|test-)|\.regression\./.test(rel))).sort()]));
    }),
    // Only what a fresh checkout has: a path git ignores is state left by an earlier run, so it is absent.
    file: (rel) => files.get(rel) ?? (children(rel) ? 'dir' : 'absent'),
    kind: (rel) => (files.has(rel) ? 'file' : children(rel) ? 'dir' : 'absent'),
    list: (rel) => cached(`D${rel}`, () => (children(rel) ? sha([...children(rel)].sort().join('\n')) : 'absent')),
    // Every package.json: node reads the nearest one inside its loader, unseen, to decide how a file loads.
    env: sha(JSON.stringify([VERSION, [...files].filter(([rel]) => rel.endsWith('/package.json')).sort(), process.version, process.platform, process.arch, process.env.ImageOS, files.get('package-lock.json'), files.get('.npmrc'), files.get('tsconfig.json'), packageFields, tree('scripts/ci/passes'), files.get('scripts/ci/run-regressions.mjs'), files.get('.github/workflows/pr-regression.yml')])),
  };
}

/** Outputs the command builds before it reads them. */
const buildsItself = (command, scripts) => { const text = commandKey(command, scripts); return [/build:backend|build-backend/.test(text) ? 'backend' : '', /sync:web-ui|prepare-public-build/.test(text) ? 'web-ui' : ''].filter(Boolean); };

/** The command plus the text of every npm script it reaches. */
export function commandKey(command, scripts = {}) {
  const parts = [command];
  const seen = new Set();
  const visit = (text) => {
    for (const [, name] of text.matchAll(/\bnpm(?:\.cmd)? run(?: -s| --silent)? ([\w:.-]+)/g)) {
      if (seen.has(name)) continue;
      seen.add(name);
      for (const key of [`pre${name}`, name, `post${name}`]) if (typeof scripts[key] === 'string') { parts.push(`${key}=${scripts[key]}`); visit(scripts[key]); }
    }
  };
  visit(command);
  return parts.join('\n');
}

const NODE_ONLY = /^(?:node|npm|npx|tsx|cmd|sh|bash)$/;
const HARMLESS = /^(?:taskkill|tasklist|where|which|reg|chcp|conhost|ps|kill|whoami|hostname|icacls)$/;
const BROWSER = /ms-playwright|chrome|chromium|msedge|webkit|firefox/i;

/**
 * A shell line that starts nothing but node, npm and tsx, whose own reads are observed. Only && chains:
 * after ||, ;, | or & the line can succeed although a program in it died without logging what it read.
 */
function onlyNode(args) {
  const line = args.filter((arg) => !/^(?:-\w*c|\/[dsc])$/i.test(arg)).join(' ').trim().replace(/^"([\s\S]*)"$/, '$1');
  if (/[`<;|\n]|\$\(|(?<![&>])&(?!&)/.test(line)) return false;
  return line.split('&&').map((part) => part.trim()).filter(Boolean).every((part) => {
    const word = /^(?:\w+=\S*\s+)*(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(part);
    const name = path.basename(slash(word?.[1] || word?.[2] || word?.[3] || '')).toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '');
    return NODE_ONLY.test(name) || HARMLESS.test(name) || /^(?:echo|exit|cd|set|true)$/.test(name) || /[\\/]node_modules[\\/]\.bin[\\/]/.test(part.split(' ')[0]);
  });
}

/**
 * Turns observation logs into inputs. Returns null when the run cannot be described. `fresh` names the
 * outputs (backend, web-ui) built from this checkout just before the run: a check that read an output
 * nobody rebuilt may have read an old one, so it says nothing about today's sources. `allow` names
 * unobservable programs known to add no input.
 */
export function readObservation(dir, snap, { fresh = [], allow = [] } = {}) {
  if (!fs.existsSync(path.join(dir, 'whole'))) return null; // a process could not log everything it read
  const inputs = { F: new Set(), K: new Set(), D: new Set(), T: new Set(), O: new Set(), N: new Set(), P: new Set() };
  const programs = [];
  let started = false;
  const rootKey = `${slash(snap.root).toLowerCase()}/`;
  const temps = [os.tmpdir(), fs.realpathSync.native(os.tmpdir()), dir].map((p) => `${slash(p).toLowerCase()}/`);
  const byLower = new Map([...snap.files.keys()].map((rel) => [rel.toLowerCase(), rel]));
  const add = (kind, file) => {
    let full = slash(file);
    let lower = full.toLowerCase();
    // A packed and installed copy of this repository: its files are this checkout's files.
    const installed = snap.packageName && !lower.startsWith(rootKey) ? lower.lastIndexOf(`/node_modules/${snap.packageName.toLowerCase()}/`) : -1;
    if (installed >= 0) {
      full = `${slash(snap.root)}/${full.slice(installed + `/node_modules/${snap.packageName}/`.length)}`;
      lower = full.toLowerCase();
    }
    if (`${lower}/` === rootKey) { if (kind === 'D' || kind === 'T') inputs[kind].add(''); return true; }
    if (!lower.startsWith(rootKey)) {
      // Outside the checkout: programs, dependencies and temp files and app data are not inputs; other user files are.
      if (temps.some((t) => lower.startsWith(t)) || /\/node_modules(?:\/|$)|\/program files|\/windows\/|\/appdata\/(?:local|roaming\/npm)\/|\/\.npm|\/nul$|^\/\/|\/scripts\/ci\/passes\//.test(lower)) return true;
      if (kind === 'R' && /^(?:[a-z]:\/users|\/home|\/etc)\//.test(lower) && !/\/\.prometheus\//.test(lower)) inputs.O.add(full);
      return true;
    }
    let rel = full.slice(rootKey.length).replace(/\/+$/, '');
    rel = byLower.get(rel.toLowerCase()) ?? rel;
    if (/(?:^|\/)node_modules(?:\/|$)|^\.pr(?:\/|$)|^\.prometheus(?:\/|$)/.test(rel)) return true; // dependencies are in env; the rest is runtime state left by earlier runs
    if (/^\.git(?:\/|$)/.test(rel)) return false; // repository state, not content
    if (kind === 'N' || kind === 'M') { // npm: names only
      if (/^dist(?:\/|$)/.test(rel)) inputs.N.add('src');
      else if (/^generated\/public-web-ui(?:\/|$)/.test(rel)) inputs.N.add('web-ui');
      else inputs[kind === 'M' ? 'D' : 'K'].add(rel);
      return true;
    }
    if (kind === 'S') { const now = snap.kind(rel); if (now !== 'file') { inputs.K.add(rel); return true; } kind = 'R'; }
    const compiled = /^dist\/(.+?)(?:\.d)?\.(?:js|ts)(?:\.map)?$/.exec(rel);
    if (/^dist(?:\/|$)/.test(rel)) { if (!fresh.includes('backend')) return false; inputs.P.add('backend'); }
    if (/^generated\/public-web-ui(?:\/|$)/.test(rel) && !fresh.includes('web-ui')) return false;
    if (compiled) {
      const source = ['.ts', '.tsx'].map((ext) => `src/${compiled[1]}${ext}`).find((file) => snap.files.has(file));
      if (source) inputs.F.add(source); else inputs.T.add('src');
      return true;
    }
    if (/^dist(?:\/|$)/.test(rel)) { inputs.T.add('src'); return true; }
    const generated = /^generated\/public-web-ui(?:\/(.*))?$/.exec(rel);
    if (generated) {
      inputs.P.add('web-ui');
      const source = /^static\/(.+)$/.exec(generated[1] || '');
      if (source && snap.files.has(`web-ui/src/${source[1]}`)) inputs.F.add(`web-ui/src/${source[1]}`);
      else inputs.T.add('web-ui');
      return true;
    }
    if (kind === 'R') inputs.F.add(rel); else inputs[kind].add(rel);
    return true;
  };
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.log')) continue;
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n')) {
      const [kind, value] = [line[0], line.slice(2)];
      if (kind === 'P') started = true;
      else if (kind === 'X') { try { programs.push(JSON.parse(value)); } catch { return null; } }
      else if (kind === 'L') { if (`${slash(value).toLowerCase()}/`.startsWith(rootKey) && !/node_modules/.test(value)) inputs.T.add(''); }
      else if (line && !add(kind, value)) return null;
    }
  }
  if (!started) return null;
  const sourceText = () => [...inputs.F].filter((rel) => /\.[cm]?[jt]sx?$/.test(rel)).map((rel) => { try { return fs.readFileSync(path.join(snap.root, rel), 'utf8'); } catch { return ''; } });
  let texts = null;
  // esbuild bundles by itself only through its API; a browser opens local files only when its driver says so.
  const mentions = (pattern, about = /./) => (texts ??= sourceText()).some((text) => about.test(text) && pattern.test(text));
  const why = new Set();
  for (const [file, args, cwd] of programs) {
    const words = `${file} ${args.join(' ')}`;
    // Listing tracked files depends on their names; whatever then reads one is observed itself.
    if (/(?:^|[\\/])git(?:\.exe)?$/i.test(file) && args[0] === 'ls-files' && !args.some((arg) => /^-(?!z$|-$)/.test(arg))) { inputs.N.add(''); continue; }
    const line = !args.length && /\s/.test(file.trim()); // execSync: a whole shell line
    const name = line ? 'sh' : path.basename(slash(file)).toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '');
    if (HARMLESS.test(name)) continue;
    if (/esbuild/.test(file) && args.some((a) => a.startsWith('--service'))) { if (mentions(/esbuild\)?\.(?:build|buildSync|context)\b|(?:from|require\(|import\()\s*['"]esbuild['"]/)) why.add('esbuild'); continue; }
    if (BROWSER.test(file)) { if (mentions(/file:\/\/|pathToFileURL\([^)]*\.html/, /playwright|chromium|webkit/)) why.add('browser reads files'); continue; }
    const nested = /(?:^|[\s"&|;/\\])(git|rg|powershell|pwsh|python3?|tar|electron|curl|ffmpeg|cscript|wscript)(?:\.exe)?(?=$|[\s"])/i.exec(words)?.[1]?.toLowerCase();
    if (!nested && NODE_ONLY.test(name) && !/^(?:cmd|sh|bash)$/.test(name)) continue;
    if (!nested && /^(?:cmd|sh|bash)$/.test(name) && onlyNode(line ? [file] : args)) continue;
    const inside = `${slash(cwd || snap.root).toLowerCase()}/`.startsWith(rootKey) || slash(words).toLowerCase().includes(rootKey);
    if (inside) why.add(nested || name);
  }
  for (const name of allow) why.delete(name);
  if (why.size) inputs.T.add('');
  return { inputs, why: [...why] };
}

function describe(inputs, snap) {
  const out = {};
  for (const rel of [...inputs.F].sort()) out[`F${rel}`] = snap.file(rel);
  for (const rel of [...inputs.K].sort()) out[`K${rel}`] = snap.kind(rel);
  for (const rel of [...inputs.D].sort()) out[`D${rel}`] = snap.list(rel);
  for (const rel of [...inputs.T].sort()) out[`T${rel}`] = snap.tree(rel);
  for (const rel of [...inputs.N].sort()) out[`N${rel}`] = snap.names(rel);
  for (const output of [...inputs.P].sort()) out[`P${output}`] = 'as built'; // see loadPasses
  for (const file of [...inputs.O].sort()) out[`O${file}`] = blobId(file);
  return out;
}
const current = (key, snap) => (key[0] === 'F' ? snap.file(key.slice(1)) : key[0] === 'K' ? snap.kind(key.slice(1)) : key[0] === 'D' ? snap.list(key.slice(1)) : key[0] === 'T' ? snap.tree(key.slice(1)) : key[0] === 'N' ? snap.names(key.slice(1)) : key[0] === 'G' ? snap.producer(key.slice(1)) : key[0] === 'O' ? blobId(key.slice(1)) : null);

/** Environment that makes a command observable, and the directory its logs land in. */
export function observedEnv(env = process.env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-obs-'));
  fs.writeFileSync(path.join(dir, 'whole'), '');
  const hook = `--require "${slash(path.join(here, 'observe.cjs'))}"`;
  return { dir, env: { ...env, PROM_OBS_DIR: dir, NODE_OPTIONS: env.NODE_OPTIONS ? `${env.NODE_OPTIONS} ${hook}` : hook } };
}

const recordKey = (command, snap) => sha(commandKey(command, snap.scripts));
// Outputs a shard builds before its regressions, and what decides them. One whose inputs changed is
// built (which is also its check: the backend build is the full type-check) even if no regression needs it.
const BUILD_INPUTS = { backend: 'src', 'web-ui': 'web-ui' };
const buildInputs = (output, snap) => ({ [`T${BUILD_INPUTS[output]}`]: snap.tree(BUILD_INPUTS[output]), [`G${output}`]: snap.producer(output) });

/** Collects passes while a suite runs. `write` saves them for the workflow to store from main. */
export function recorder(root) {
  const snap = snapshot(root);
  const passes = {};
  const builds = { 'web-ui': buildInputs('web-ui', snap) };
  return {
    /** Runs a shard's setup. The backend also compiles and copies files outside src, so its build is observed. */
    async build(output, execute, { env } = {}) {
      if (output !== 'backend') return execute(env);
      const observed = observedEnv(env);
      try {
        const result = await execute(observed.env);
        let seen = null;
        // git only stamps the commit into the build.
        try { seen = result.code === 0 && readObservation(observed.dir, snap, { fresh: ['backend'], allow: ['git'] }); } catch { /* incomplete: this build is never reused */ }
        if (seen) {
          const outside = Object.entries(describe(seen.inputs, snap)).filter(([key]) => key[0] !== 'P' && !/^.(?:src|dist|generated)(?:\/|$)/.test(key));
          builds.backend = { ...Object.fromEntries(outside), ...buildInputs('backend', snap) };
        }
        return result;
      } finally {
        try { fs.rmSync(observed.dir, { recursive: true, force: true }); } catch { /* a leftover child holds a log */ }
      }
    },
    async run(command, execute, { env, built = [] }) {
      const observed = observedEnv(env);
      const startedAt = Date.now();
      try {
        const result = await execute(observed.env);
        if (result.code === 0) {
          let seen = null;
          try { seen = readObservation(observed.dir, snap, { fresh: [...built, ...buildsItself(command, snap.scripts)] }); } catch { /* incomplete: not recorded */ }
          const edited = seen && [...seen.inputs.F].some((rel) => { try { const file = path.join(snap.root, rel); return fs.statSync(file).mtimeMs > startedAt && blobId(file) !== snap.file(rel) && blobId(file, { raw: true }) !== snap.file(rel); } catch { return false; } });
          const inputs = seen && !edited ? describe(seen.inputs, snap) : {};
          if (Object.keys(inputs).length) passes[recordKey(command, snap)] = { command, seconds: (Date.now() - startedAt) / 1000, why: seen.why, inputs };
        }
        return result;
      } finally {
        try { fs.rmSync(observed.dir, { recursive: true, force: true }); } catch { /* a leftover child holds a log */ }
      }
    },
    write(file) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ at: Date.now(), env: snap.env, builds, passes }));
      return Object.keys(passes).length;
    },
  };
}

/**
 * What main's record in `dir` lets this checkout skip. Every shard file must come from the same
 * environment as this one; anything unreadable, old or different is ignored, so its commands run.
 */
export function loadPasses(dir, root, { now = Date.now() } = {}) {
  let snap = null;
  const passes = new Map();
  const built = new Set(); // outputs whose every input is unchanged
  const sameBuild = new Set(); // outputs still built the same way; a reader names the sources it needs itself
  let files = [];
  try { files = fs.readdirSync(dir).filter((name) => name.endsWith('.json')); } catch { /* no record */ }
  for (const name of files) {
    try {
      const record = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      snap ??= snapshot(root);
      if (record.env !== snap.env || !(now - record.at < MAX_AGE_MS) || !(record.at <= now + 3_600_000)) continue;
      for (const [key, pass] of Object.entries(record.passes)) passes.set(key, pass);
      for (const [output, inputs] of Object.entries(record.builds)) {
        if (!BUILD_INPUTS[output] || !inputs[`G${output}`]) continue;
        const changed = Object.keys(inputs).filter((key) => current(key, snap) !== inputs[key]);
        if (!changed.length) built.add(output);
        if (changed.every((key) => key === `T${BUILD_INPUTS[output]}`)) sameBuild.add(output);
      }
    } catch { /* damaged: run its commands */ }
  }
  /** Why the command must run (the first input that changed), or null when it already passed. */
  const reason = (command) => {
    const pass = passes.size ? passes.get(recordKey(command, snap)) : null;
    if (!pass || !Object.keys(pass.inputs).length) return 'no recorded pass';
    const changed = Object.entries(pass.inputs).find(([key, id]) => (key[0] === 'P' ? !sameBuild.has(key.slice(1)) : current(key, snap) !== id));
    return changed ? `${changed[0][0] === 'P' ? 'how the output is built: ' : ''}${changed[0].slice(1) || 'any file'} changed` : null;
  };
  return {
    size: passes.size,
    passed: (command) => reason(command) === null,
    reason,
    unchanged: (setup) => built.has(setup),
  };
}
