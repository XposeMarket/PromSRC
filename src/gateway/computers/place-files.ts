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
import { ComputerError, sha256 } from './protocol';
import { hashFile, installNew, nameKey, noting, putBack, takeAside } from './safe-files';
import { SKIP_DIRS, listFiles, pathProblem, secretName } from './snapshot';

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

function run(dir: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<{ ok: boolean; text: string }> {
  return new Promise((resolve) => {
    execFile('git', ['-c', 'core.fsmonitor=false', '-C', dir, ...args], { maxBuffer: 16 * 1024 * 1024, windowsHide: true, timeout: 30_000, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', ...env } },
      (error, stdout, stderr) => resolve({ ok: !error, text: String(error ? stderr || error.message : stdout) }));
  });
}

/** Where a chat works that is in no project. Its own folder, so what it makes does not end up between a person's files. */
export const chatsFolder = (): string => path.join(os.homedir(), 'prometheus-chats');

/** The same rules a linked folder on Home has: a project folder, never a disk, the system or everything a person has. */
export async function openFolder(wanted: unknown, own: string): Promise<string> {
  const given = String(wanted || '').trim().replace(/^~(?=$|[\\/])/, os.homedir());
  if (!path.isAbsolute(given)) throw new ComputerError('bad_folder', 'Choose the folder of the project on that computer, or give its full path.');
  if (given === chatsFolder()) await fs.promises.mkdir(given, { recursive: true });
  const folder = await fs.promises.realpath(given).catch(() => '');
  if (!folder || !(await fs.promises.stat(folder)).isDirectory()) throw new ComputerError('no_folder', `There is no folder ${given} on that computer.`);
  return allowedFolder(folder, own);
}

/** The same for a folder that may not be there yet. */
export async function folderToBe(wanted: unknown, own: string): Promise<string> {
  const folder = await realPlace(String(wanted || '').trim().replace(/^~(?=$|[\\/])/, os.homedir()));
  if (await fs.promises.stat(folder).then((stat) => !stat.isDirectory(), () => false)) throw new ComputerError('bad_folder', `${folder} is a file, not a folder.`);
  return allowedFolder(folder, own);
}

/** A new folder for a project. One that is there already is somebody's, also when it is empty: two projects never get the same one. */
export async function makeFolder(wanted: unknown, own: string): Promise<string> {
  const folder = await folderToBe(wanted, own);
  await fs.promises.mkdir(path.dirname(folder), { recursive: true });
  await fs.promises.mkdir(folder).catch((error) => { throw error?.code === 'EEXIST' ? new ComputerError('exists', `There is already a folder ${folder}. Use another name, or choose it as an existing folder.`) : error; });
  return folder;
}

/** Where a path really leads, also when its last parts do not exist yet. */
export async function realPlace(given: string): Promise<string> {
  if (!path.isAbsolute(given)) throw new ComputerError('bad_folder', 'Give the full path of the folder.');
  const rest: string[] = [];
  for (let known = path.resolve(given); ; known = path.dirname(known)) {
    const real = await fs.promises.realpath(known).catch(() => '');
    const problem = rest.map(pathProblem).find(Boolean);
    if (problem) throw new ComputerError('unsafe_path', `The folder name ${problem}.`);
    if (real) return path.join(real, ...rest);
    if (path.dirname(known) === known) throw new ComputerError('no_folder', `There is no ${known} on that computer.`);
    rest.unshift(path.basename(known));
  }
}

async function allowedFolder(folder: string, own: string): Promise<string> {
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

type Text = { text: string; eol: '\n' | '\r\n'; bom: boolean };
type File = Text & { bytes: Buffer; mode: number };
/** A file while a set of changes is worked out: what is there now, and what it should become. */
type Plan = { shown: string; full: string; was: File | null; now: Text | null };
/** `old` is the content it must still have, null for nothing. `bytes` null deletes it. */
type Change = { shown: string; full: string; old: string | null; bytes: Buffer | null; mode: number };

let queue: Promise<unknown> = Promise.resolve();
/** One at a time, so two edits of one file cannot lose each other. */
const inOrder = <T>(work: () => Promise<T>): Promise<T> => { const next = queue.then(work, work); queue = next.catch(() => { /* its caller hears of it */ }); return next; };

/** Worked on with plain line ends. A file that uses the Windows ones throughout gets them back, and its mark at the start. */
function decode(bytes: Buffer): Text {
  const raw = bytes.toString('utf8');
  const bom = raw.startsWith('\ufeff');
  const text = bom ? raw.slice(1) : raw;
  return /\n/.test(text) && !/(^|[^\r])\n/.test(text) ? { text: text.replace(/\r\n/g, '\n'), eol: '\r\n', bom } : { text, eol: '\n', bom };
}
const encode = ({ text, eol, bom }: Text): Buffer => Buffer.from(`${bom ? '\ufeff' : ''}${eol === '\r\n' ? text.replace(/\n/g, '\r\n') : text}`, 'utf8');
/** Exactly this, whatever was there. */
const plain = (text: string): Text => ({ text, eol: '\n', bom: false });
const hides = (shown: string): boolean => shown.split('/').some((part) => secretName(part));
/** Lines with their endings, so untouched ones stay as they are. */
const linesOf = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) || [];
const bare = (line: string): string => line.replace(/\r?\n$/, '');
const matcher = (glob: string): RegExp => new RegExp(`^${glob.split(/(\*\*\/|\*\*|\*|\?|\{[^{}]*\})/).map((part) => (part === '**/' ? '(?:.*/)?' : part === '**' ? '.*' : part === '*' ? '[^/]*' : part === '?' ? '[^/]' : /^\{.*\}$/.test(part) ? `(?:${part.slice(1, -1).split(',').map((item) => item.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')).join('|')})` : part.replace(/[.+^${}()|[\]\\]/g, '\\$&'))).join('')}$`, process.platform === 'linux' ? '' : 'i');

export class PlaceFiles {
  private cleaned = '';
  /** The last request that was withdrawn, by chat ('' for every chat). Requests are numbered. */
  private readonly halted = new Map<string, number>();
  /** `keep` is where replaced and deleted files stay for two weeks. */
  constructor(private readonly own: string, private readonly keep = path.join(own, 'replaced')) {}

  /** The owner took the yes back, or the turn was stopped: nothing asked for before `seq` changes a file any more. */
  halt(seq: number, chat = ''): void { this.halted.set(chat, seq); }
  /** A new connection counts from the start again. */
  reset(): void { this.halted.clear(); }

  /** `alive` throws once the connection that asked is gone. */
  async perform(params: any, seq = 1, alive: () => void = () => {}): Promise<object> {
    const root = await openFolder(params?.folder, this.own);
    const args = params?.args && typeof params.args === 'object' ? params.args : {};
    const check = (): void => {
      alive();
      if (Math.max(this.halted.get('') ?? 0, this.halted.get(String(params?.chat || '')) ?? 0) >= seq) throw new ComputerError('ended', 'This was stopped before it changed anything.');
    };
    if (params.do === 'get') return this.whole(root, args.path);
    const text = await this.act(root, String(params?.do || ''), args, check);
    return { text: text.length > MOST_TEXT ? `${text.slice(0, MOST_TEXT)}\n[Cut off here: the answer was ${text.length} characters. Ask for less at once.]` : text };
  }

  /** What a chat should know before it starts there. */
  async look(wanted: unknown): Promise<object> {
    const root = await openFolder(wanted, this.own);
    const rules: Array<{ name: string; text: string }> = [];
    for (const name of RULES) {
      const text = await this.load(root, name).then((file) => file.text, () => '');
      // One often only points to the other.
      if (text.trim() && !rules.some((rule) => rule.text === text)) rules.push({ name, text: text.length > 24_000 ? `${text.slice(0, 24_000)}\n[The rest is left out. Read the file for it.]` : text });
    }
    const branch = await run(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
    return { folder: root, branch: branch.ok ? branch.text.trim() : '', rules };
  }

  /** One whole file, whatever is in it, for a copy between the two computers. */
  private async whole(root: string, name: unknown): Promise<object> {
    const { full, shown } = await this.at(root, name);
    if (hides(shown)) throw new ComputerError('secret', `${shown} may hold secrets, so it is not copied.`);
    const stat = await fs.promises.stat(full).catch((error) => { throw this.missing(error, shown); });
    if (!stat.isFile() || stat.size > MOST_COPIED) throw new ComputerError('too_large', `Only one file of up to ${MOST_COPIED / 1048576} MB can be copied this way.`);
    return { data: (await fs.promises.readFile(full)).toString('base64') };
  }

  private async act(root: string, action: string, args: any, check: () => void): Promise<string> {
    const name = args.path ?? args.filename ?? args.file ?? args.name;
    switch (action) {
      case 'read': return this.show(root, name, args);
      case 'batch_read': return this.showSeveral(root, args);
      case 'exists': { const { full, shown } = await this.at(root, name ?? '.'); const stat = await fs.promises.stat(full).catch(() => null); return `${shown}: ${!stat ? 'does not exist' : stat.isDirectory() ? 'a folder' : `a file, ${stat.size} bytes`}`; }
      case 'stats': { const { full, shown } = await this.at(root, name); const stat = await fs.promises.stat(full).catch((error) => { throw this.missing(error, shown); }); return JSON.stringify({ path: shown, kind: stat.isDirectory() ? 'folder' : 'file', bytes: stat.size, changed: stat.mtime.toISOString(), ...(stat.isFile() && stat.size <= MOST_BYTES && !secretName(path.basename(full)) ? { lines: linesOf(await this.load(root, shown).then((file) => file.text, () => '')).length } : {}) }); }
      case 'list': case 'list_files': case 'tree': return this.list(root, name ?? args.directory ?? '.', whole(args.max_depth ?? args.depth, action === 'tree' ? 2 : 1, 8), whole(args.max_entries, 250, 2_000));
      case 'grep': case 'search': return this.search(root, name ?? args.directory ?? '.', args);
      case 'status': case 'diff': case 'log': return this.git(root, action, args);
      case 'create': case 'write': case 'append': case 'find_replace': case 'replace_lines': case 'insert_after': case 'delete_lines': case 'delete_file': return inOrder(() => this.edit(root, [{ ...args, op: action, path: name }], check));
      case 'patchset': if (!Array.isArray(args.edits) || !args.edits.length) throw bad('edits must be a list of changes.'); return inOrder(() => this.edit(root, args.edits, check));
      case 'apply_patch': case 'preview_patch': return inOrder(() => this.patch(root, String(args.patch || ''), action === 'preview_patch', check));
      case 'put': return inOrder(() => this.receive(root, name, String(args.data || ''), args.overwrite === true, check));
      case 'mkdir': { const { full, shown } = await this.at(root, name); check(); await fs.promises.mkdir(full, { recursive: true }); return `Created folder ${shown}.`; }
      case 'move': case 'copy': case 'move_directory': case 'copy_directory': return inOrder(() => this.transfer(root, action.startsWith('move'), args.source, args.destination, args.overwrite === true, args.dry_run === true, check));
      default: throw new ComputerError('unsupported', `"${action}" does not work in a project on another computer. Use a command there instead.`);
    }
  }

  private missing(error: any, shown: string): Error { return isMissing(error) ? new ComputerError('not_found', `There is no ${shown} in the project there.`) : error; }

  /**
   * The real place of a path, also when it has links, short names or another case in
   * it. It must be inside the project, and not in what Git keeps for itself.
   */
  private async at(root: string, name: unknown): Promise<{ full: string; shown: string }> {
    const wanted = String(name ?? '').trim();
    if (!wanted || /\0/.test(wanted)) throw bad('Name the file or folder.');
    const asked = path.resolve(root, wanted);
    if (!inside(root, asked)) throw new ComputerError('outside', `${wanted} is outside the project folder ${root}. File tools stay inside it.`);
    // Windows takes "x:y", "x." and "con" for something else than they say.
    const given = slash(path.relative(root, asked));
    const problem = process.platform === 'win32' && given ? pathProblem(given) : '';
    if (problem) throw new ComputerError('unsafe_path', `"${wanted.slice(0, 200)}" ${problem}.`);
    let known = asked;
    let real = '';
    for (;;) {
      real = await fs.promises.realpath(known).catch((error) => { if (isMissing(error)) return ''; throw error; });
      if (real) break;
      // A link to nothing: writing through it would create a file somewhere else.
      if (await fs.promises.lstat(known).then((stat) => stat.isSymbolicLink(), () => false)) throw new ComputerError('outside', `${wanted} is a link that leads nowhere.`);
      known = path.dirname(known);
    }
    if (!inside(root, real)) throw new ComputerError('outside', `${wanted} is a link that leads outside the project folder.`);
    const full = path.join(real, path.relative(known, asked));
    const shown = slash(path.relative(root, full)) || '.';
    if (shown.split('/').some((part) => part.toLowerCase() === '.git')) throw new ComputerError('git', 'What Git keeps in .git is not read or changed as files. Use git commands.');
    return { full, shown };
  }

  private async load(root: string, name: unknown): Promise<File & { shown: string; full: string }> {
    const { full, shown } = await this.at(root, name);
    if (hides(shown)) throw new ComputerError('secret', `${shown} may hold secrets, so its content is not sent to a chat.`);
    const stat = await fs.promises.stat(full).catch((error) => { throw this.missing(error, shown); });
    if (!stat.isFile()) throw bad(`${shown} is not a file.`);
    if (stat.size > MOST_BYTES) throw new ComputerError('too_large', `${shown} is ${Math.round(stat.size / 1048576)} MB. Use a command to look at a part of it.`);
    const bytes = await fs.promises.readFile(full);
    if (bytes.includes(0) || !Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes)) throw new ComputerError('not_text', `${shown} is not a text file (${stat.size} bytes).`);
    return { full, shown, ...decode(bytes), bytes, mode: stat.mode };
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

  /** Reading only, and only the project's own part of a larger repository. Everything else is a command, which the chat runs and sees like any other. */
  private async git(root: string, action: string, args: any): Promise<string> {
    const { full: dir, shown: folder } = await this.at(root, args.cwd || '.');
    if (hides(folder)) throw new ComputerError('secret', `${folder} may hold secrets, so its content is not sent to a chat.`);
    const only = args.path ? slash(path.relative(dir, (await this.at(root, args.path)).full)) || '.' : '.';
    const at = ['--', `:(literal)${only}`];
    const ask = async (given: string[]): Promise<string> => {
      const { ok, text } = await run(dir, given);
      if (!ok) throw new ComputerError('git', text.trim().slice(0, 600) || 'git failed there.');
      return text;
    };
    if (action === 'status') return (await ask(['status', '--short', '--branch', ...at])).trim() || 'Nothing to show.';
    if (action === 'log') return (await ask(['log', `-${whole(args.limit, 20, 200)}`, '--date=iso', '--pretty=format:%h %ad %an: %s', ...at])).trim() || 'Nothing to show.';
    const diff = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--relative', ...(args.staged === true ? ['--cached'] : [])];
    const hidden = (await ask([...diff, '--name-only', '-z', ...at])).split('\0').filter((name) => name && hides(name));
    const text = (await ask([...diff, ...(args.stat === true ? ['--stat'] : []), ...at, ...hidden.map((name) => `:(exclude,literal)${name}`)])).trim();
    return [text || (hidden.length ? '' : 'No differences.'), ...(hidden.length ? [`Changed too, but not shown because they may hold secrets: ${hidden.slice(0, 20).join(', ')}`] : [])].filter(Boolean).join('\n\n');
  }

  // ---- changing files --------------------------------------------------------

  /** Works out every change first, then makes all of them or none. */
  private async edit(root: string, edits: any[], check: () => void): Promise<string> {
    const plans = new Map<string, Plan>();
    const notes: string[] = [];
    for (const [i, item] of edits.entries()) {
      try { notes.push(await this.plan(root, plans, item)); } catch (error: any) {
        throw edits.length > 1 ? new ComputerError(typeof error?.code === 'string' ? error.code : 'failed', `Change ${i + 1}: ${error.message} Nothing was changed.`) : error;
      }
    }
    await this.commit([...plans.values()].map(({ shown, full, was, now }) => ({ shown, full, old: was ? sha256(was.bytes) : null, bytes: now ? encode(now) : null, mode: was?.mode ?? 0o666 })), check);
    return notes.join('\n\n');
  }

  private async open(root: string, plans: Map<string, Plan>, name: unknown): Promise<Plan> {
    const { shown, full } = await this.at(root, name);
    if (shown === '.') throw bad('Name a file.');
    if (hides(shown)) throw new ComputerError('secret', `${shown} may hold secrets. The owner changes it there.`);
    // On Windows and most Macs "a" and "A" are one file.
    const key = process.platform === 'linux' ? shown : nameKey(shown);
    let plan = plans.get(key);
    if (!plan) {
      const was = await this.load(root, shown).catch((error) => { if (error?.code === 'not_found') return null; throw error; });
      plan = { shown, full, was, now: was };
      plans.set(key, plan);
    }
    return plan;
  }

  private async plan(root: string, plans: Map<string, Plan>, item: any): Promise<string> {
    const op = String(item?.op ?? item?.action ?? '').replace(/^write_file$/, 'write').replace(/^create_file$/, 'create');
    const plan = await this.open(root, plans, item?.path ?? item?.filename ?? item?.file);
    const { shown, now: old } = plan;
    const content = String(item.content ?? item.new_content ?? '');
    if (op === 'create' || op === 'write') {
      if (op === 'create' && old && item.overwrite !== true) throw new ComputerError('exists', `${shown} already exists.`);
      plan.now = plain(content);
      return `${old ? 'Replaced' : 'Created'} ${shown} (${linesOf(content).length} lines).`;
    }
    const fit = (value: string): string => (old?.eol === '\r\n' ? value.replace(/\r\n/g, '\n') : value);
    const save = (text: string): void => { plan.now = { ...(old || plain('')), text }; };
    if (op === 'append') { save((old?.text ?? '') + fit(content)); return `Added ${linesOf(content).length} lines to the end of ${shown}.`; }
    if (!old) throw new ComputerError('not_found', `There is no ${shown} in the project there.`);
    if (op === 'delete_file') { plan.now = null; return `Deleted ${shown}. It is kept for ${KEPT_DAYS} days in ${this.keep}.`; }
    if (op === 'rename_file') {
      const to = await this.open(root, plans, item.new_path ?? item.newPath ?? item.destination);
      if (to.now || await fs.promises.lstat(to.full).then(() => !to.was, () => false)) throw new ComputerError('exists', `${to.shown} already exists.`);
      to.now = old;
      plan.now = null;
      return `Renamed ${shown} to ${to.shown}.`;
    }
    if (op === 'find_replace') {
      const from = fit(String(item.find ?? ''));
      if (!from) throw bad('find is required.');
      const parts = old.text.split(from);
      const count = parts.length - 1;
      if (!count) throw new ComputerError('no_match', `The text was not found in ${shown}. Read that part again and copy it exactly.`);
      if (count > 1 && item.replace_all !== true) throw new ComputerError('several', `The text is in ${shown} ${count} times. Give more of it, or set replace_all.`);
      const to = fit(String(item.replace ?? ''));
      const now = parts.join(to);
      save(now);
      const line = parts[0].split('\n').length;
      return `${shown}: replaced ${count === 1 ? 'the text' : `${count} times`}.\n${this.near(now, line, line + Math.max(0, linesOf(to).length - 1))}`;
    }
    const lines = linesOf(old.text);
    const number = (value: unknown, label: string, least: number, most: number): number => { const n = Number(value); if (!Number.isSafeInteger(n) || n < least || n > most) throw bad(`${label} must be between ${least} and ${most}; ${shown} has ${lines.length} lines.`); return n; };
    const block = linesOf(fit(content)).map((line) => (/\n$/.test(line) ? line : `${line}\n`));
    if (op === 'insert_after') {
      const after = number(item.after_line, 'after_line', 0, lines.length);
      if (after === lines.length && after && !/\n$/.test(lines[after - 1])) lines[after - 1] += '\n';
      lines.splice(after, 0, ...block);
      save(lines.join(''));
      return `${shown}: added ${block.length} lines.\n${this.near(lines.join(''), after + 1, after + block.length)}`;
    }
    if (op !== 'replace_lines' && op !== 'delete_lines') throw bad(`"${op}" is not a change this can make.`);
    const start = number(item.start_line, 'start_line', 1, lines.length);
    const end = number(item.end_line, 'end_line', start, lines.length);
    const put = op === 'delete_lines' ? [] : block;
    // A file without a line end at its end stays that way.
    if (put.length && !/\n$/.test(lines[end - 1])) put[put.length - 1] = bare(put[put.length - 1]);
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

  private async receive(root: string, name: unknown, data: string, overwrite: boolean, check: () => void): Promise<string> {
    const { full, shown } = await this.at(root, name);
    if (hides(shown)) throw new ComputerError('secret', `${shown} may hold secrets. The owner puts it there.`);
    const was = await fs.promises.stat(full).catch(() => null);
    if (was && (!overwrite || !was.isFile())) throw new ComputerError('exists', `${shown} already exists there.`);
    const bytes = Buffer.from(data, 'base64');
    await this.commit([{ shown, full, old: was ? (await hashFile(full)).sha256 : null, bytes, mode: was?.mode ?? 0o666 }], check);
    return `Copied to ${shown} (${bytes.length} bytes).`;
  }

  /**
   * All of these or none. Everything that can fail early is done before the first
   * file moves. Each old file is taken aside in one step and must be the one that was
   * read, so what an editor there saves in between is kept, and then this stops.
   */
  private async commit(changes: Change[], check: () => void): Promise<void> {
    const id = crypto.randomBytes(6).toString('hex');
    const real = changes.filter((change) => (change.bytes ? sha256(change.bytes) : null) !== change.old);
    const side = (change: Change, i: number, kind: string): string => path.join(path.dirname(change.full), `.${id}-${i}.${kind}`);
    const done: Array<{ change: Change; aside: string; placed: string }> = [];
    const other = (change: Change): ComputerError => new ComputerError('changed', `${change.shown} was changed by someone else just now, so nothing was changed. Read it again.`);
    try {
      for (const [i, change] of real.entries()) {
        if (change.bytes && change.bytes.length > MOST_COPIED) throw new ComputerError('too_large', `${change.shown} would be too large.`);
        if (change.old !== null) await this.keepOld(change.full);
        if (!change.bytes) continue;
        await fs.promises.mkdir(path.dirname(change.full), { recursive: true });
        await fs.promises.writeFile(side(change, i, 'new'), change.bytes, { mode: change.mode & 0o777 });
      }
      for (const [i, change] of real.entries()) {
        // Withdrawn halfway means none of it.
        check();
        let aside = '';
        if (change.old !== null) {
          const taken = await takeAside(change.full, side(change, i, 'old'));
          if (!taken) throw other(change);
          aside = taken.kept;
          done.push({ change, aside, placed: '' });
          if (taken.sha256 !== change.old) throw other(change);
        } else done.push({ change, aside, placed: '' });
        check();
        if (change.bytes) {
          if (!await installNew(side(change, i, 'new'), change.full, check)) throw other(change);
          done[done.length - 1].placed = side(change, i, 'undo');
        }
      }
    } catch (error) {
      const left: string[] = [];
      for (const { change, aside, placed } of done.reverse()) {
        // Only what this put there is taken away again.
        const mine = placed ? await takeAside(change.full, placed).catch((failed) => { left.push(` ${change.shown} could not be undone: ${String(failed?.message || failed).replace(/\.?$/, '.')}`); return null; }) : null;
        if (mine?.sha256 === sha256(change.bytes || '')) await fs.promises.rm(mine.kept, { force: true }).catch(() => { /* not in the way */ });
        else if (mine) left.push(await putBack(mine.kept, change.full, change.shown));
        if (aside) left.push(await putBack(aside, change.full, change.shown));
      }
      throw noting(error, left);
    } finally { for (const [i, change] of real.entries()) await fs.promises.rm(side(change, i, 'new'), { force: true }).catch(() => { /* never in the way */ }); }
    for (const { aside } of done) if (aside) await fs.promises.rm(aside, { force: true }).catch(() => { /* a copy of it is kept */ });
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

  /** A copy, so it also works when the project is on another disk. */
  private async keepOld(full: string): Promise<void> {
    const today = new Date().toISOString().slice(0, 10);
    const dir = path.join(this.keep, today, `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.promises.copyFile(full, path.join(dir, path.basename(full)));
    if (this.cleaned === today) return;
    this.cleaned = today;
    const oldest = new Date(Date.now() - KEPT_DAYS * 86_400_000).toISOString().slice(0, 10);
    for (const day of await fs.promises.readdir(this.keep)) if (/^\d{4}-\d\d-\d\d$/.test(day) && day < oldest) await fs.promises.rm(path.join(this.keep, day), { recursive: true, force: true });
  }

  /** Git applies it to copies in an empty folder. What comes out is put in place like any other set of changes, so a patch reaches exactly the files it names. */
  private async patch(root: string, given: string, only: boolean, check: () => void): Promise<string> {
    const patch = given.replace(/\r\n/g, '\n');
    // Lines inside a change can look like any of these, so the numbers in "@@" say where each change ends, as they do for Git.
    const heads: Array<{ kind: string; name: string }> = [];
    let [less, more] = [0, 0];
    for (const line of patch.split('\n')) {
      if (less > 0 || more > 0) { if (!line.startsWith('\\')) { if (!line.startsWith('+')) less -= 1; if (!line.startsWith('-')) more -= 1; } continue; }
      const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
      if (hunk) { [less, more] = [Number(hunk[1] ?? 1), Number(hunk[2] ?? 1)]; continue; }
      const head = /^(--- |\+\+\+ |rename from |rename to |copy from |copy to )(.*)$/.exec(line);
      if (head) heads.push({ kind: head[1].trim(), name: head[2].replace(/\t.*$/, '').trim() });
    }
    if (!heads.some(({ kind }) => kind === '+++' || kind.startsWith('rename') || kind.startsWith('copy'))) throw bad('patch must be a unified diff with --- and +++ lines.');
    if (/^GIT binary patch$/m.test(patch) || heads.some(({ name }) => name.startsWith('"'))) throw bad('A patch with binary files or quoted names does not work here. Use other changes, or a command.');
    // "a/" and "b/" in front mean nothing when all have them. Rename and copy lines never have them.
    const sided = heads.filter(({ kind, name }) => (kind === '---' || kind === '+++') && name !== '/dev/null');
    const strip = sided.every(({ kind, name }) => name.startsWith(kind === '---' ? 'a/' : 'b/')) ? 1 : 0;
    if (!strip && heads.some(({ kind }) => /^(rename|copy)/.test(kind))) throw bad('A patch that renames or copies needs a/ and b/ in front of its names.');
    const names = new Set(heads.filter(({ name }) => name !== '/dev/null').map(({ kind, name }) => (strip && (kind === '---' || kind === '+++') ? name.slice(2) : name)));
    // What a new name came from, which also says how its lines end.
    const origin = new Map(heads.flatMap(({ kind, name }, i) => (kind.endsWith(' to') && heads[i - 1]?.kind.endsWith(' from') ? [[name, heads[i - 1].name] as const] : [])));
    const plans = new Map<string, Plan>();
    const base = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'prometheus-patch-')));
    const dir = path.join(base, 'files');
    try {
      await fs.promises.mkdir(dir);
      const found: Plan[] = [];
      for (const name of names) {
        const plan = await this.open(root, plans, name);
        if (found.includes(plan)) continue;
        found.push(plan);
        if (plan.shown !== path.posix.normalize(slash(name))) throw bad(`The patch says ${name}, but the file is ${plan.shown}. Use its exact name.`);
        if (!plan.was) continue;
        await fs.promises.mkdir(path.dirname(path.join(dir, plan.shown)), { recursive: true });
        await fs.promises.writeFile(path.join(dir, plan.shown), plan.was.text);
      }
      await fs.promises.writeFile(path.join(base, 'patch'), patch.endsWith('\n') ? patch : `${patch}\n`);
      const { ok, text } = await run(dir, ['-c', 'core.autocrlf=false', 'apply', `-p${strip}`, '--whitespace=nowarn', path.join(base, 'patch')], { GIT_CEILING_DIRECTORIES: base, GIT_DIR: path.join(base, 'none') });
      if (!ok) throw new ComputerError('no_match', `The patch does not fit, so nothing was changed: ${text.trim().slice(0, 600)}`);
      const sourceOf = (plan: Plan): File | null => found.find((item) => item.shown === origin.get(plan.shown))?.was || plan.was;
      for (const plan of found) {
        const now = await fs.promises.readFile(path.join(dir, plan.shown), 'utf8').catch((error) => { if (isMissing(error)) return null; throw error; });
        plan.now = now === null ? null : { ...(sourceOf(plan) || plain('')), text: now };
      }
      if (!only) await this.commit(found.map((plan) => ({ shown: plan.shown, full: plan.full, old: plan.was ? sha256(plan.was.bytes) : null, bytes: plan.now ? encode(plan.now) : null, mode: sourceOf(plan)?.mode ?? 0o666 })), check);
      return `${only ? 'The patch fits. Nothing was changed. It touches' : 'Applied the patch to'} ${found.map((plan) => plan.shown).join(', ')}.`;
    } finally { await fs.promises.rm(base, { recursive: true, force: true }); }
  }

  private async transfer(root: string, move: boolean, source: unknown, destination: unknown, overwrite: boolean, only: boolean, check: () => void): Promise<string> {
    const from = await this.at(root, source);
    const to = await this.at(root, destination);
    if (from.shown === '.' || to.shown === '.' || inside(from.full, to.full)) throw bad('The source and the destination must be different places in the project.');
    const stat = await fs.promises.stat(from.full).catch((error) => { throw this.missing(error, from.shown); });
    // Under another name it would no longer be known as one that may hold secrets.
    if (hides(from.shown) || hides(to.shown)) throw new ComputerError('secret', `${hides(from.shown) ? from.shown : to.shown} may hold secrets. The owner moves or copies it there.`);
    const there = await fs.promises.stat(to.full).catch(() => null);
    if (there && (!overwrite || !there.isFile() || !stat.isFile())) throw new ComputerError('exists', `${to.shown} already exists.`);
    if (only) return `Nothing was changed. This would ${move ? 'move' : 'copy'} ${from.shown} to ${to.shown}${there ? ' and replace what is there' : ''}.`;
    const old = there ? (await hashFile(to.full)).sha256 : '';
    if (there) await this.keepOld(to.full);
    await fs.promises.mkdir(path.dirname(to.full), { recursive: true });
    const near = path.join(path.dirname(to.full), `.${crypto.randomBytes(6).toString('hex')}`);
    const other = new ComputerError('changed', `${to.shown} was changed by someone else just now, so it was left alone.`);
    let [ready, aside] = ['', ''];
    try {
      check();
      // First everything that takes time, beside its new place. A file leaves its old name in one step, so what someone saves under that name after this is not touched.
      if (!move) { ready = `${near}.new`; await fs.promises.cp(from.full, ready, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true }); }
      else if (stat.isFile()) {
        ready = (await takeAside(from.full, `${near}.new`))?.kept || '';
        if (!ready) throw new ComputerError('changed', `${from.shown} was moved or deleted by someone else just now.`);
      }
      check();
      if (there) {
        const taken = await takeAside(to.full, `${near}.old`);
        aside = taken?.kept || '';
        if (taken?.sha256 !== old) throw other;
        check();
      }
      if (stat.isFile()) { if (!await installNew(ready, to.full, check)) throw other; }
      else await this.settle(async () => { check(); await fs.promises.rename(ready || from.full, to.full); });
    } catch (error) {
      const left: string[] = [];
      if (ready && move) left.push(await putBack(ready, from.full, from.shown));
      else if (ready) await fs.promises.rm(ready, { recursive: true, force: true }).catch(() => { /* only a copy */ });
      if (aside) left.push(await putBack(aside, to.full, to.shown));
      throw noting(error, left);
    }
    if (aside) await fs.promises.rm(aside, { force: true }).catch(() => { /* a copy of it is kept */ });
    return `${move ? 'Moved' : 'Copied'} ${from.shown} to ${to.shown}.`;
  }
}
