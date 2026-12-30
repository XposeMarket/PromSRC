/**
 * Files of a project that lives on this computer, in its real folder. Runs on
 * the other computer, so a read, a search or an edit is one step there. Nothing
 * outside the folder is touched, and what an edit replaces is kept for a while.
 */
import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ComputerError } from './protocol';
import { SKIP_DIRS, listFiles, secretName } from './snapshot';

const MOST_BYTES = 8 * 1024 * 1024;
const MOST_COPIED = 32 * 1024 * 1024;
const MOST_TEXT = 60_000;
const KEPT_DAYS = 14;
/** What other coding agents read too, in the order that counts. */
const RULES = ['AGENTS.md', 'CLAUDE.md'];

const slash = (value: string): string => value.replace(/\\/g, '/');
const inside = (root: string, target: string): boolean => { const way = path.relative(root, target); return way === '' || (way !== '..' && !way.startsWith(`..${path.sep}`) && !path.isAbsolute(way)); };
const whole = (value: unknown, standard: number, most: number): number => { const n = Math.floor(Number(value)); return Number.isFinite(n) && n > 0 ? Math.min(n, most) : standard; };
const isMissing = (error: any): boolean => error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
const bad = (message: string): ComputerError => new ComputerError('bad_request', message);

function run(root: string, args: string[]): Promise<{ ok: boolean; text: string }> {
  return new Promise((resolve) => {
    execFile('git', ['-C', root, ...args], { maxBuffer: 16 * 1024 * 1024, windowsHide: true, timeout: 30_000, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' } },
      (error, stdout, stderr) => resolve({ ok: !error, text: String(error ? stderr || error.message : stdout) }));
  });
}

/** The same rules a linked folder on Home has: a project folder, never a disk, the system or everything a person has. */
export async function openFolder(wanted: unknown, own: string): Promise<string> {
  const given = String(wanted || '').trim().replace(/^~(?=$|[\\/])/, os.homedir());
  if (!path.isAbsolute(given)) throw new ComputerError('bad_folder', 'Choose the folder of the project on that computer, or give its full path.');
  const folder = await fs.promises.realpath(given).catch(() => '');
  if (!folder || !(await fs.promises.stat(folder)).isDirectory()) throw new ComputerError('no_folder', `There is no folder ${given} on that computer.`);
  if (path.parse(folder).root === folder) throw new ComputerError('bad_folder', 'A whole disk cannot be a project. Choose a folder inside it.');
  const system = process.platform === 'win32'
    ? [process.env.SystemRoot, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramData]
    : ['/bin', '/boot', '/dev', '/etc', '/lib', '/proc', '/sbin', '/sys', '/usr', '/System', '/Library'];
  if (system.some((dir) => dir && inside(dir, folder))) throw new ComputerError('bad_folder', 'A system folder cannot be a project.');
  const real = async (dir: string): Promise<string> => fs.promises.realpath(dir).catch(() => path.resolve(dir));
  if (inside(folder, await real(os.homedir()))) throw new ComputerError('bad_folder', 'That folder holds everything of the person signed in there. Choose a project folder inside it.');
  const program = await real(own);
  if (inside(program, folder) || inside(folder, program)) throw new ComputerError('bad_folder', 'That folder belongs to the Prometheus program there.');
  return folder;
}

/** What a chat should know before it starts there. */
export async function lookAt(wanted: unknown, own: string): Promise<object> {
  const folder = await openFolder(wanted, own);
  const rules: Array<{ name: string; text: string }> = [];
  for (const name of RULES) {
    const text = await fs.promises.readFile(path.join(folder, name), 'utf8').catch(() => '');
    // One often only points to the other.
    if (text.trim() && !rules.some((rule) => rule.text === text)) rules.push({ name, text: text.length > 24_000 ? `${text.slice(0, 24_000)}\n[The rest is left out. Read the file for it.]` : text });
  }
  const branch = await run(folder, ['rev-parse', '--abbrev-ref', 'HEAD']);
  return { folder, branch: branch.ok ? branch.text.trim() : '', rules };
}

/** For choosing a folder. Names of folders only. */
export async function foldersIn(wanted: unknown): Promise<object> {
  const start = String(wanted || '').trim().replace(/^~(?=$|[\\/])/, os.homedir()) || os.homedir();
  if (!path.isAbsolute(start)) throw new ComputerError('bad_folder', 'Give the full path of a folder on that computer.');
  const folder = path.resolve(start);
  const entries = await fs.promises.readdir(folder, { withFileTypes: true }).catch((error) => { throw new ComputerError('no_folder', isMissing(error) ? `There is no folder ${folder} on that computer.` : `The folder ${folder} cannot be opened there.`); });
  const names = entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !SKIP_DIRS.has(entry.name.toLowerCase()) && !/^(\$|AppData$|System Volume Information$)/i.test(entry.name)).map((entry) => entry.name).sort((a, b) => a.localeCompare(b)).slice(0, 400);
  const folders = await Promise.all(names.map(async (name) => ({ name, path: path.join(folder, name), git: await fs.promises.access(path.join(folder, name, '.git')).then(() => true, () => false) })));
  const disks = process.platform === 'win32' ? (await Promise.all([...'CDEFGHIJKLMNOPQRSTUVWXYZ'].map(async (letter) => (await fs.promises.access(`${letter}:\\`).then(() => true, () => false) ? `${letter}:\\` : '')))).filter(Boolean) : ['/'];
  const above = path.dirname(folder);
  return { folder, parent: above === folder ? '' : above, home: os.homedir(), disks, folders };
}

type File = { text: string; bytes: Buffer; mode: number };
/** What one request will change, worked out in full before the first file is touched. */
type Change = { name: string; was: File | null; now: string | null };

let queue: Promise<unknown> = Promise.resolve();
/** One at a time, so two edits of one file cannot lose each other. */
const inOrder = <T>(work: () => Promise<T>): Promise<T> => { const next = queue.then(work, work); queue = next.catch(() => { /* its caller hears of it */ }); return next; };

const lineEnding = (text: string): string => (/\r\n/.test(text) ? '\r\n' : '\n');
/** Lines with their endings, so untouched ones stay as they are. */
const linesOf = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) || [];
const bare = (line: string): string => line.replace(/\r?\n$/, '');
const matcher = (glob: string): RegExp => new RegExp(`^${glob.split(/(\*\*\/|\*\*|\*|\?|\{[^{}]*\})/).map((part) => (part === '**/' ? '(?:.*/)?' : part === '**' ? '.*' : part === '*' ? '[^/]*' : part === '?' ? '[^/]' : /^\{.*\}$/.test(part) ? `(?:${part.slice(1, -1).split(',').map((item) => item.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')).join('|')})` : part.replace(/[.+^${}()|[\]\\]/g, '\\$&'))).join('')}$`, process.platform === 'linux' ? '' : 'i');

export class PlaceFiles {
  private cleaned = '';
  /** `keep` is where replaced and deleted files stay for two weeks. */
  constructor(private readonly own: string, private readonly keep = path.join(own, 'replaced')) {}

  async perform(params: any): Promise<object> {
    const root = await openFolder(params?.folder, this.own);
    const args = params?.args && typeof params.args === 'object' ? params.args : {};
    if (params.do === 'get') return this.whole(root, args.path);
    const text = await this.act(root, String(params?.do || ''), args);
    return { text: text.length > MOST_TEXT ? `${text.slice(0, MOST_TEXT)}\n[Cut off here: the answer was ${text.length} characters. Ask for less at once.]` : text };
  }

  /** One whole file, whatever is in it, for a copy between the two computers. */
  private async whole(root: string, name: unknown): Promise<object> {
    const { full, shown } = await this.at(root, name);
    if (shown.split('/').some((part) => secretName(part))) throw new ComputerError('secret', `${shown} may hold secrets, so it is not copied.`);
    const stat = await fs.promises.stat(full).catch((error) => { throw this.missing(error, shown); });
    if (!stat.isFile() || stat.size > MOST_COPIED) throw new ComputerError('too_large', `Only one file of up to ${MOST_COPIED / 1048576} MB can be copied this way.`);
    return { data: (await fs.promises.readFile(full)).toString('base64') };
  }

  private async act(root: string, action: string, args: any): Promise<string> {
    const name = args.path ?? args.filename ?? args.file ?? args.name;
    switch (action) {
      case 'read': return this.show(root, name, args);
      case 'batch_read': return this.showSeveral(root, args);
      case 'exists': { const { full, shown } = await this.at(root, name ?? '.'); const stat = await fs.promises.stat(full).catch(() => null); return `${shown}: ${!stat ? 'does not exist' : stat.isDirectory() ? 'a folder' : `a file, ${stat.size} bytes`}`; }
      case 'stats': { const { full, shown } = await this.at(root, name); const stat = await fs.promises.stat(full).catch((error) => { throw this.missing(error, shown); }); return JSON.stringify({ path: shown, kind: stat.isDirectory() ? 'folder' : 'file', bytes: stat.size, changed: stat.mtime.toISOString(), ...(stat.isFile() && stat.size <= MOST_BYTES && !secretName(path.basename(full)) ? { lines: linesOf(await this.load(root, shown).then((file) => file.text, () => '')).length } : {}) }); }
      case 'list': case 'list_files': case 'tree': return this.list(root, name ?? args.directory ?? '.', whole(args.max_depth ?? args.depth, action === 'tree' ? 2 : 1, 8), whole(args.max_entries, 250, 2_000));
      case 'grep': case 'search': return this.search(root, name ?? args.directory ?? '.', args);
      case 'status': case 'diff': case 'log': return this.git(root, action, args);
      case 'create': case 'write': case 'append': case 'find_replace': case 'replace_lines': case 'insert_after': case 'delete_lines': case 'delete_file': return inOrder(() => this.edit(root, [{ ...args, op: action, path: name }]));
      case 'patchset': if (!Array.isArray(args.edits) || !args.edits.length) throw bad('edits must be a list of changes.'); return inOrder(() => this.edit(root, args.edits));
      case 'apply_patch': case 'preview_patch': return inOrder(() => this.patch(root, String(args.patch || ''), action === 'preview_patch' || args.check === true || args.dry_run === true));
      case 'put': return inOrder(() => this.receive(root, name, String(args.data || ''), args.overwrite === true));
      case 'mkdir': { const { full, shown } = await this.at(root, name); await fs.promises.mkdir(full, { recursive: true }); return `Created folder ${shown}.`; }
      case 'move': case 'copy': case 'move_directory': case 'copy_directory': return inOrder(() => this.transfer(root, action.startsWith('move'), args.source, args.destination, args.overwrite === true));
      default: throw new ComputerError('unsupported', `"${action}" does not work in a project on another computer. Use a command there instead.`);
    }
  }

  private missing(error: any, shown: string): Error { return isMissing(error) ? new ComputerError('not_found', `There is no ${shown} in the project there.`) : error; }

  /** Also through links: where a path really leads must be inside the project. */
  private async at(root: string, name: unknown): Promise<{ full: string; shown: string }> {
    const wanted = String(name ?? '').trim();
    if (!wanted || /\0/.test(wanted)) throw bad('Name the file or folder.');
    const full = path.resolve(root, wanted);
    if (!inside(root, full)) throw new ComputerError('outside', `${wanted} is outside the project folder ${root}. File tools stay inside it.`);
    let known = full;
    for (;;) {
      const real = await fs.promises.realpath(known).catch((error) => { if (isMissing(error)) return ''; throw error; });
      if (real) { if (!inside(root, real)) throw new ComputerError('outside', `${wanted} is a link that leads outside the project folder.`); break; }
      // A link to nothing: writing through it would create a file somewhere else.
      if (await fs.promises.lstat(known).then((stat) => stat.isSymbolicLink(), () => false)) throw new ComputerError('outside', `${wanted} is a link that leads nowhere.`);
      known = path.dirname(known);
    }
    return { full, shown: slash(path.relative(root, full)) || '.' };
  }

  private async load(root: string, name: unknown): Promise<File & { shown: string; full: string }> {
    const { full, shown } = await this.at(root, name);
    if (shown.split('/').some((part) => secretName(part))) throw new ComputerError('secret', `${shown} may hold secrets, so its content is not sent to a chat.`);
    const stat = await fs.promises.stat(full).catch((error) => { throw this.missing(error, shown); });
    if (!stat.isFile()) throw bad(`${shown} is not a file.`);
    if (stat.size > MOST_BYTES) throw new ComputerError('too_large', `${shown} is ${Math.round(stat.size / 1048576)} MB. Use a command to look at a part of it.`);
    const bytes = await fs.promises.readFile(full);
    const text = bytes.toString('utf8');
    if (bytes.includes(0) || !Buffer.from(text, 'utf8').equals(bytes)) throw new ComputerError('not_text', `${shown} is not a text file (${stat.size} bytes).`);
    return { full, shown, text, bytes, mode: stat.mode };
  }

  private async show(root: string, name: unknown, args: any, standard = 400): Promise<string> {
    const { shown, text } = await this.load(root, name);
    const lines = linesOf(text);
    const around = whole(args.around_line ?? args.line, 0, Number.MAX_SAFE_INTEGER);
    const from = around && !args.start_line ? Math.max(1, around - (args.line ? 0 : whole(args.before, 40, 2_000))) : whole(args.start_line, 1, Number.MAX_SAFE_INTEGER);
    const count = around && !args.start_line ? (args.line ? 1 : around - from + 1 + whole(args.after, 80, 2_000)) : whole(args.num_lines ?? args.max_lines, args.full === true ? 5_000 : standard, 5_000);
    const part = lines.slice(from - 1, from - 1 + count);
    const end = from + part.length - 1;
    return `${shown} (${lines.length} lines${part.length < lines.length ? `, showing ${part.length ? `${from}-${end}` : 'none: it ends before that line'}` : ''})\n${part.map((line, i) => `${from + i}: ${bare(line)}`).join('\n')}${end < lines.length && part.length ? `\n[More from line ${end + 1}.]` : ''}`;
  }

  private async showSeveral(root: string, args: any): Promise<string> {
    const items = (Array.isArray(args.files) && args.files.length ? args.files : Array.isArray(args.paths) ? args.paths : []).map((item: any) => (typeof item === 'string' ? { filename: item } : item || {}));
    if (!items.length) throw bad('files must name at least one file.');
    const most = whole(args.max_files, 8, 8);
    const parts = await Promise.all(items.slice(0, most).map((item: any) => this.show(root, item.filename ?? item.path ?? item.name, item, whole(args.max_lines_per_file, 160, 2_000)).catch((error) => `${item.filename ?? item.path}: ${error.message}`)));
    return [...parts, ...(items.length > most ? [`[${items.length - most} more files were not read. At most ${most} at once.]`] : [])].join('\n\n');
  }

  private async list(root: string, name: unknown, depth: number, most: number): Promise<string> {
    const { full, shown } = await this.at(root, name);
    const rows: string[] = [];
    let more = false;
    const add = async (dir: string, level: number): Promise<void> => {
      const entries = (await fs.promises.readdir(dir, { withFileTypes: true })).sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (rows.length >= most) { more = true; return; }
        rows.push(`${'  '.repeat(level)}${entry.name}${entry.isDirectory() ? '/' : entry.isSymbolicLink() ? ' (link)' : ''}`);
        if (entry.isDirectory() && level + 1 < depth && !SKIP_DIRS.has(entry.name.toLowerCase())) await add(path.join(dir, entry.name), level + 1);
      }
    };
    await add(full, 0).catch((error) => { throw this.missing(error, shown); });
    return `${shown === '.' ? root : shown}/\n${rows.join('\n') || '(empty)'}${more ? `\n[More than ${most} entries. Choose a folder in it, or raise max_entries.]` : ''}`;
  }

  private async search(root: string, name: unknown, args: any): Promise<string> {
    const wanted = String(args.pattern ?? args.query ?? '');
    if (!wanted) throw bad('pattern is required.');
    const { full, shown } = await this.at(root, name);
    let pattern: RegExp;
    try { pattern = new RegExp(args.regex === true && args.literal !== true ? wanted : wanted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), args.case_insensitive === true ? 'i' : ''); } catch (error: any) { throw bad(`The pattern is not valid: ${error.message}`); }
    const stat = await fs.promises.stat(full).catch((error) => { throw this.missing(error, shown); });
    const names = stat.isFile() ? [''] : (await listFiles(full, 100_000)).paths.sort();
    const glob = String(args.file_glob ?? args.glob ?? '').trim();
    const only = glob ? matcher(slash(glob)) : null;
    const most = whole(args.max_results, 100, 1_000);
    const near = Math.min(20, Math.max(0, Math.floor(Number(args.context ?? args.context_lines) || 0)));
    const until = Date.now() + 30_000;
    const rows: string[] = [];
    let hits = 0;
    let files = 0;
    let stopped = '';
    for (const relative of names) {
      if (hits >= most) { stopped = `Stopped at ${most} matches.`; break; }
      if (Date.now() > until) { stopped = `Stopped after 30 seconds, at ${relative}.`; break; }
      if (only && relative && !only.test(relative) && !only.test(path.posix.basename(relative))) continue;
      const file = relative ? (shown === '.' ? relative : `${shown}/${relative}`) : shown;
      // Links, secrets and what is not text are left out here, as everywhere.
      const text = await this.load(root, file).then((item) => item.text, () => null);
      if (text === null) continue;
      files += 1;
      const lines = linesOf(text).map(bare);
      for (let at = 0; at < lines.length && hits < most; at += 1) {
        // One very long line, such as in a built file, must not hold everything up.
        if (!pattern.test(lines[at].slice(0, 20_000))) continue;
        hits += 1;
        for (let line = Math.max(0, at - near); line <= Math.min(lines.length - 1, at + near); line += 1) rows.push(`${file}:${line + 1}${line === at ? ':' : '-'} ${lines[line].slice(0, 400)}`);
        if (near) rows.push('--');
      }
    }
    return `${hits} match${hits === 1 ? '' : 'es'} in ${files} file${files === 1 ? '' : 's'} searched.${stopped ? ` ${stopped}` : ''}${rows.length ? `\n${rows.join('\n')}` : ''}`;
  }

  /** Reading only. Everything else is a command, which the chat runs and sees like any other. */
  private async git(root: string, action: string, args: any): Promise<string> {
    const at = args.path ? ['--', (await this.at(root, args.path)).shown] : [];
    const given = action === 'status' ? ['status', '--short', '--branch', ...at]
      : action === 'log' ? ['log', `-${whole(args.limit, 20, 200)}`, '--date=iso', '--pretty=format:%h %ad %an: %s', ...at]
        : ['diff', '--no-ext-diff', '--no-textconv', ...(args.staged === true ? ['--cached'] : []), ...(args.stat === true ? ['--stat'] : []), ...at];
    const { ok, text } = await run(root, ['-c', 'core.fsmonitor=false', ...given]);
    if (!ok) throw new ComputerError('git', text.trim().slice(0, 600) || 'git failed there.');
    return text.trim() || (action === 'diff' ? 'No differences.' : 'Nothing to show.');
  }

  // ---- changing files --------------------------------------------------------

  /** Works out every change first. When one does not fit, nothing is written. */
  private async edit(root: string, edits: any[]): Promise<string> {
    const changes = new Map<string, Change>();
    const notes: string[] = [];
    for (const [i, item] of edits.entries()) {
      const which = edits.length > 1 ? `Change ${i + 1}: ` : '';
      try { notes.push(await this.plan(root, changes, item)); } catch (error: any) {
        throw new ComputerError(error?.code && typeof error.code === 'string' ? error.code : 'failed', `${which}${error.message}${edits.length > 1 ? ' Nothing was changed.' : ''}`);
      }
    }
    for (const change of changes.values()) await this.put(root, change);
    return notes.join('\n\n');
  }

  private async plan(root: string, changes: Map<string, Change>, item: any): Promise<string> {
    const op = String(item?.op ?? item?.action ?? '').replace(/^write_file$/, 'write').replace(/^create_file$/, 'create');
    const { shown } = await this.at(root, item?.path ?? item?.filename ?? item?.file);
    if (shown === '.') throw bad('Name a file.');
    if (shown.split('/').some((part) => secretName(part))) throw new ComputerError('secret', `${shown} may hold secrets. The owner changes it there.`);
    let change = changes.get(shown);
    if (!change) {
      const was = await this.load(root, shown).catch((error) => { if (error?.code === 'not_found') return null; throw error; });
      change = { name: shown, was, now: was?.text ?? null };
    }
    const save = (now: string | null): void => { changes.set(shown, { ...change!, now }); };
    const old = change.now;
    const content = String(item.content ?? item.new_content ?? '');
    if (op === 'create' || op === 'write') {
      if (op === 'create' && old !== null && item.overwrite !== true) throw new ComputerError('exists', `${shown} already exists.`);
      save(content);
      return `${old === null ? 'Created' : 'Replaced'} ${shown} (${linesOf(content).length} lines).`;
    }
    if (op === 'append') { save((old ?? '') + content); return `Added ${linesOf(content).length} lines to the end of ${shown}.`; }
    if (old === null) throw new ComputerError('not_found', `There is no ${shown} in the project there.`);
    if (op === 'delete_file') { save(null); return `Deleted ${shown}. It is kept for ${KEPT_DAYS} days in ${this.keep}.`; }
    if (op === 'rename_file') {
      const to = await this.at(root, item.new_path ?? item.newPath ?? item.destination);
      if (secretName(path.posix.basename(to.shown))) throw new ComputerError('secret', `${to.shown} may hold secrets. The owner changes it there.`);
      if (changes.get(to.shown)?.now ?? await fs.promises.lstat(to.full).catch(() => null)) throw new ComputerError('exists', `${to.shown} already exists.`);
      save(null);
      changes.set(to.shown, { name: to.shown, was: null, now: old });
      return `Renamed ${shown} to ${to.shown}.`;
    }
    const ending = lineEnding(old);
    const fit = (value: string): string => (ending === '\r\n' ? value.replace(/\r?\n/g, '\r\n') : value);
    if (op === 'find_replace') {
      const find = String(item.find ?? '');
      if (!find) throw bad('find is required.');
      const exact = old.includes(find);
      const from = exact ? find : fit(find);
      const count = old.split(from).length - 1;
      if (!count) throw new ComputerError('no_match', `The text was not found in ${shown}. Read that part again and copy it exactly.`);
      if (count > 1 && item.replace_all !== true) throw new ComputerError('several', `The text is in ${shown} ${count} times. Give more of it, or set replace_all.`);
      const to = fit(String(item.replace ?? ''));
      const now = old.split(from).join(to);
      save(now);
      const line = linesOf(old.slice(0, old.indexOf(from))).length + (/\n$/.test(old.slice(0, old.indexOf(from))) || old.startsWith(from) ? 1 : 0);
      return `${shown}: replaced ${count === 1 ? 'the text' : `${count} times`}.\n${this.near(now, line, line + linesOf(to).length - 1)}`;
    }
    const lines = linesOf(old);
    const number = (value: unknown, label: string, least: number, most: number): number => { const n = Number(value); if (!Number.isSafeInteger(n) || n < least || n > most) throw bad(`${label} must be between ${least} and ${most}; ${shown} has ${lines.length} lines.`); return n; };
    const block = linesOf(fit(content)).map((line, i, all) => (i === all.length - 1 && !/\n$/.test(line) ? line + ending : line));
    if (op === 'insert_after') {
      const after = number(item.after_line, 'after_line', 0, lines.length);
      if (after === lines.length && after && !/\n$/.test(lines[after - 1])) lines[after - 1] += ending;
      lines.splice(after, 0, ...block);
      save(lines.join(''));
      return `${shown}: added ${block.length} lines.\n${this.near(lines.join(''), after + 1, after + block.length)}`;
    }
    if (op !== 'replace_lines' && op !== 'delete_lines') throw bad(`"${op}" is not a change this can make.`);
    const start = number(item.start_line, 'start_line', 1, lines.length);
    const end = number(item.end_line, 'end_line', start, lines.length);
    const last = end === lines.length && !/\n$/.test(lines[end - 1]);
    const put = op === 'delete_lines' ? [] : block;
    if (last && put.length) put[put.length - 1] = bare(put[put.length - 1]);
    lines.splice(start - 1, end - start + 1, ...put);
    save(lines.join(''));
    return `${shown}: ${op === 'delete_lines' ? 'removed' : 'replaced'} lines ${start}-${end}.\n${this.near(lines.join(''), start, start + put.length - 1)}`;
  }

  /** The changed lines with a few around them, so nobody has to read the file again. */
  private near(text: string, from: number, to: number): string {
    const lines = linesOf(text);
    const start = Math.max(1, from - 3);
    const rows = lines.slice(start - 1, to + 3).map((line, i) => `${start + i >= from && start + i <= to ? '>' : ' '} ${start + i}: ${bare(line).slice(0, 300)}`);
    return rows.length > 60 ? [...rows.slice(0, 30), `  [${rows.length - 60} lines left out]`, ...rows.slice(-30)].join('\n') : rows.join('\n');
  }

  private async receive(root: string, name: unknown, data: string, overwrite: boolean): Promise<string> {
    const { full, shown } = await this.at(root, name);
    if (shown.split('/').some((part) => secretName(part))) throw new ComputerError('secret', `${shown} may hold secrets. The owner puts it there.`);
    const was = await fs.promises.stat(full).catch(() => null);
    if (was && (!overwrite || !was.isFile())) throw new ComputerError('exists', `${shown} already exists there.`);
    if (was && was.size <= MOST_COPIED) await this.keepOld(shown, await fs.promises.readFile(full));
    const bytes = Buffer.from(data, 'base64');
    await this.place(full, bytes, 0o666);
    return `Copied to ${shown} (${bytes.length} bytes).`;
  }

  /** Whole or not at all, also when this stops halfway. */
  private async place(full: string, content: string | Buffer, mode: number): Promise<void> {
    await fs.promises.mkdir(path.dirname(full), { recursive: true });
    const fresh = path.join(path.dirname(full), `.${crypto.randomBytes(6).toString('hex')}.tmp`);
    try {
      await fs.promises.writeFile(fresh, content, { mode });
      await this.settle(() => fs.promises.rename(fresh, full));
    } finally { await fs.promises.rm(fresh, { force: true }); }
  }

  private async put(root: string, change: Change): Promise<void> {
    const { full, shown } = await this.at(root, change.name);
    if (change.now === (change.was?.text ?? null)) return;
    if (change.now !== null && Buffer.byteLength(change.now) > MOST_BYTES) throw new ComputerError('too_large', `${shown} would be too large.`);
    // Someone may be working in that folder too.
    const now = await fs.promises.readFile(full).catch((error) => { if (isMissing(error)) return null; throw error; });
    if (now === null ? change.was !== null : !change.was || !now.equals(change.was.bytes)) throw new ComputerError('changed', `${shown} was changed by someone else just now, so it was left alone. Read it again.`);
    if (change.was) await this.keepOld(shown, change.was.bytes);
    if (change.now === null) { await this.settle(() => fs.promises.rm(full)); return; }
    await this.place(full, change.now, change.was ? change.was.mode & 0o777 : 0o666);
  }

  /** Windows refuses for a moment while a virus scanner or an editor has the file open. */
  private async settle(work: () => Promise<void>): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      try { await work(); return; } catch (error: any) {
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(error?.code) || attempt >= 12) throw error;
        await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
      }
    }
  }

  private async keepOld(name: string, bytes: Buffer): Promise<void> {
    const today = new Date().toISOString().slice(0, 10);
    const dir = path.join(this.keep, today, `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.promises.writeFile(path.join(dir, path.posix.basename(name)), bytes, { mode: 0o600 });
    if (this.cleaned === today) return;
    this.cleaned = today;
    const oldest = new Date(Date.now() - KEPT_DAYS * 86_400_000).toISOString().slice(0, 10);
    for (const day of await fs.promises.readdir(this.keep)) if (/^\d{4}-\d\d-\d\d$/.test(day) && day < oldest) await fs.promises.rm(path.join(this.keep, day), { recursive: true, force: true });
  }

  private async patch(root: string, patch: string, check: boolean): Promise<string> {
    const names = [...patch.matchAll(/^(?:---|\+\+\+) (?:[ab]\/)?([^\t\r\n]+)/gm)].map((match) => match[1].trim()).filter((name) => name !== '/dev/null');
    if (!names.length) throw bad('patch must be a unified diff with --- and +++ lines.');
    const held: Array<{ shown: string; bytes: Buffer }> = [];
    for (const name of new Set(names)) {
      const { full, shown } = await this.at(root, name);
      if (shown.split('/').some((part) => secretName(part) || part.toLowerCase() === '.git')) throw new ComputerError('secret', `${shown} is not changed from a chat.`);
      const bytes = await fs.promises.readFile(full).catch(() => null);
      if (bytes) held.push({ shown, bytes });
    }
    const file = path.join(os.tmpdir(), `prometheus-${crypto.randomBytes(8).toString('hex')}.patch`);
    await fs.promises.writeFile(file, patch.endsWith('\n') ? patch : `${patch}\n`, { mode: 0o600 });
    try {
      if (!check) for (const { shown, bytes } of held) await this.keepOld(shown, bytes);
      const { ok, text } = await run(root, ['apply', '--whitespace=nowarn', '--recount', ...(check ? ['--check'] : []), file]);
      if (!ok) throw new ComputerError('no_match', `The patch does not fit, so nothing was changed: ${text.trim().slice(0, 600)}`);
      return `${check ? 'The patch fits. Nothing was changed. It touches' : 'Applied the patch to'} ${[...new Set(names)].join(', ')}.`;
    } finally { await fs.promises.rm(file, { force: true }); }
  }

  private async transfer(root: string, move: boolean, source: unknown, destination: unknown, overwrite: boolean): Promise<string> {
    const from = await this.at(root, source);
    const to = await this.at(root, destination);
    if (from.shown === '.' || to.shown === '.' || inside(from.full, to.full)) throw bad('The source and the destination must be different places in the project.');
    const stat = await fs.promises.stat(from.full).catch((error) => { throw this.missing(error, from.shown); });
    const there = await fs.promises.stat(to.full).catch(() => null);
    if (there && (!overwrite || !there.isFile() || !stat.isFile())) throw new ComputerError('exists', `${to.shown} already exists.`);
    if (there) await this.keepOld(to.shown, await fs.promises.readFile(to.full));
    await fs.promises.mkdir(path.dirname(to.full), { recursive: true });
    if (move) await this.settle(() => fs.promises.rename(from.full, to.full));
    else await fs.promises.cp(from.full, to.full, { recursive: true, force: overwrite, errorOnExist: !overwrite, verbatimSymlinks: true });
    return `${move ? 'Moved' : 'Copied'} ${from.shown} to ${to.shown}.`;
  }
}
