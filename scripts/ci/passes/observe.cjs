'use strict';
// Preloaded (NODE_OPTIONS=--require) into every node process a check starts. Appends each repository
// path the process reads, lists or probes, plus each program it starts, to one log per process.
// passes.mjs turns those logs into the inputs of a recorded pass. It must never change what the check
// does: every hook calls the original with the original arguments and swallows its own errors. The one
// exception: an entry that cannot be logged removes the "whole" marker, without which the observation is
// never used, and if even that fails the process is killed: an exception could be caught and the check still pass.
// Its observed parent then discards the marker or dies too, so ignoring a child's result hides nothing.
const dir = process.env.PROM_OBS_DIR;
if (dir && !globalThis.__promObserve) {
  globalThis.__promObserve = true;
  const fs = require('fs');
  const path = require('path');
  const cp = require('child_process');
  const Module = require('module');
  const { fileURLToPath } = require('url');
  const { isMainThread, threadId } = require('worker_threads');
  const { openSync, writeSync, unlinkSync } = fs;
  const self = __filename;
  let isNpm = false; // POSIX starts npm through a symlink called npm
  try { isNpm = /[\\/]npm[\\/]bin[\\/]np[mx]-cli\.js$/i.test(fs.realpathSync(process.argv[1])); } catch { /* node -e, or a path only node resolves */ }
  let fd = null;
  const seen = new Set();
  const discard = () => {
    try { unlinkSync(path.join(dir, 'whole')); } catch (error) { if (error.code !== 'ENOENT') process.kill(process.pid, 'SIGKILL'); }
  };
  // 137 is how a shell reports it. Windows reports neither, but only Linux runners record passes.
  const ended = (status, signal) => { if (signal === 'SIGKILL' || status === 137) discard(); };
  const log = (kind, value) => {
    const line = `${kind}\t${value}`;
    if (seen.has(line)) return;
    seen.add(line);
    try {
      if (fd === null) fd = openSync(path.join(dir, `${process.pid}-${isMainThread ? 0 : threadId}-${Date.now()}.log`), 'a');
      const bytes = Buffer.from(`${line.replace(/[\r\n]/g, ' ')}\n`);
      if (writeSync(fd, bytes) !== bytes.length) throw new Error('short write');
    } catch { discard(); }
  };
  const abs = (p) => {
    try {
      if (typeof p === 'number' || p == null) return '';
      if (p instanceof URL) return fileURLToPath(p);
      return path.resolve(Buffer.isBuffer(p) ? p.toString() : String(p));
    } catch { return ''; }
  };
  const note = (kind, p) => {
    const file = abs(p);
    if (!file) return;
    if (!isNpm || /[\\/](?:package-lock\.json|npm-shrinkwrap\.json|\.npmignore|\.gitignore|\.npmrc)$/i.test(file)) return log(kind, file);
    // npm reads package.json to find the script; the script text itself is part of the pass key. What it
    // packs decides nothing by content, only by name: the installed copy's readers are observed instead.
    if (!/[\\/]package\.json$/i.test(file)) log(kind === 'D' || kind === 'T' ? 'M' : 'N', file);
  };
  const wrap = (owner, name, kind) => {
    const original = owner[name];
    if (typeof original !== 'function') return;
    const hooked = function (...args) {
      if (kind === 'R' && (name === 'open' || name === 'openSync') && typeof args[1] === 'string' && /^(w|a)x?$/.test(args[1])) return original.apply(this, args);
      if (args.length && typeof args[0] !== 'number') note(kind === 'D' && args[1] && args[1].recursive ? 'T' : kind, args[0]);
      return original.apply(this, args);
    };
    Object.defineProperty(hooked, 'name', { value: original.name, configurable: true });
    Object.defineProperty(hooked, 'length', { value: original.length, configurable: true });
    for (const key of Reflect.ownKeys(original)) if (!(key in hooked)) try { Object.defineProperty(hooked, key, Object.getOwnPropertyDescriptor(original, key)); } catch { /* keep going */ }
    try { owner[name] = hooked; } catch { /* frozen: this one stays unobserved */ }
  };
  for (const [kind, names] of Object.entries({
    R: ['readFile', 'readFileSync', 'open', 'openSync', 'createReadStream', 'copyFile', 'copyFileSync'],
    D: ['readdir', 'readdirSync', 'opendir', 'opendirSync'],
    T: ['cp', 'cpSync'],
    S: ['existsSync', 'exists', 'stat', 'statSync', 'lstat', 'lstatSync', 'access', 'accessSync'],
  })) for (const name of names) { wrap(fs, name, kind); if (!/Sync$|^exists|^createRead/.test(name)) wrap(fs.promises, name, kind); }
  for (const owner of [fs, fs.promises]) for (const name of ['symlink', 'symlinkSync', 'link', 'linkSync']) wrap(owner, name, 'L');
  Module.syncBuiltinESMExports();

  // Programs. Node children inherit the hooks; a child started with its own env gets them added back.
  const need = { PROM_OBS_DIR: dir, NODE_OPTIONS: `--require "${self.replace(/\\/g, '/')}"` };
  const program = (file, args, cwd) => log('X', JSON.stringify([String(file || ''), [].concat(args || []).map((a) => String(a).slice(0, 1500)).slice(0, 40), String(cwd || process.cwd())]));
  // Node's permission mode refuses to load the hooks: leave that child alone and call it an unobserved program.
  const locked = (args) => [].concat(args || []).some((a) => /^--(?:experimental-)?permission$/.test(String(a)));
  const childSpawn = cp.ChildProcess.prototype.spawn;
  cp.ChildProcess.prototype.spawn = function (options) {
    try {
      program(locked(options.args) ? '?permission' : options.file, (options.args || []).slice(1), options.cwd);
      if (!locked(options.args) && Array.isArray(options.envPairs)) {
        const at = (key) => options.envPairs.findIndex((pair) => pair.toUpperCase().startsWith(`${key}=`));
        if (at('PROM_OBS_DIR') < 0) options.envPairs.push(`PROM_OBS_DIR=${dir}`);
        const i = at('NODE_OPTIONS');
        if (i < 0) options.envPairs.push(`NODE_OPTIONS=${need.NODE_OPTIONS}`);
        else if (!options.envPairs[i].includes('observe.cjs')) options.envPairs[i] += ` ${need.NODE_OPTIONS}`;
      }
    } catch { log('X', '["?",[],""]'); }
    const result = childSpawn.call(this, options);
    const handle = this._handle;
    if (handle && typeof handle.onexit === 'function') {
      const onexit = handle.onexit;
      handle.onexit = function (status, signal) { ended(status, signal); return onexit.apply(this, arguments); };
    }
    return result;
  };
  const withEnv = (options) => {
    if (!options || !options.env || options.env === process.env) return options;
    const env = { ...options.env, PROM_OBS_DIR: dir };
    const key = Object.keys(env).find((k) => k.toUpperCase() === 'NODE_OPTIONS') || 'NODE_OPTIONS';
    if (!String(env[key] || '').includes('observe.cjs')) env[key] = `${env[key] ? `${env[key]} ` : ''}${need.NODE_OPTIONS}`;
    return { ...options, env };
  };
  for (const name of ['spawnSync', 'execFileSync', 'execSync']) {
    const original = cp[name];
    cp[name] = function (file, ...rest) {
      const args = Array.isArray(rest[0]) ? rest[0] : [];
      const at = Array.isArray(rest[0]) || (name !== 'execSync' && rest.length > 1) ? 1 : 0;
      try { program(locked(args) ? '?permission' : file, args, rest[at] && rest[at].cwd); if (rest[at] && !locked(args)) rest[at] = withEnv(rest[at]); } catch { log('X', '["?",[],""]'); }
      let result;
      try { result = original.call(this, file, ...rest); } catch (error) { if (error) ended(error.status, error.signal); throw error; }
      if (name === 'spawnSync' && result) ended(result.status, result.signal);
      return result;
    };
  }
  Module.syncBuiltinESMExports();

  // ESM files are read inside node's own loader, out of reach of the fs hooks.
  try { Module.register(require('url').pathToFileURL(path.join(__dirname, 'observe-esm.mjs')).href, { data: { dir } }); } catch { log('X', '["?esm",[],""]'); }
  log('P', process.argv.slice(1).join(' ').slice(0, 300));
}
