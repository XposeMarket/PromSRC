import fs from 'fs';
import path from 'path';
import { ARGV_SUFFIX, literalNativeArgv } from './literal-command';

// PowerShell hands `rg text src/*.ts` and `rg text src/{a,b}` to rg as typed. rg then refuses the
// path, and with 2>$null that looks like "no matches". Bash would have expanded both, which is what
// the caller means, and no Windows file name can contain `*`. So expand exactly those path arguments.
// Callers run this after the folder and the command passed every permission check, like a shell would.
// It only names things below that folder, and anything uncertain is left exactly as typed.

const VALUE_FLAGS = new Set(('after-context before-context color colors context context-separator dfa-size-limit encoding engine '
  + 'field-context-separator field-match-separator file generate glob hostname-bin hyperlink-format iglob ignore-file max-columns '
  + 'max-count max-depth maxdepth max-filesize path-separator pre pre-glob regexp regex-size-limit replace sort sortr threads type '
  + 'type-add type-clear type-not').split(' ').map((name) => `--${name}`));
const SHORT_VALUE_FLAG = /^-[a-zA-Z.0-9]*?([ABCEMTdefgjmrt])(.*)$/;
const EXPANDABLE = /^[\w./\\@+=,{}*?-]+$/;
// Any other statement could change the folder rg runs in, so its presence keeps the command as typed.
const KEEPS_FOLDER = new RegExp('^(?:(?:rg|git)(?:\\.exe)?|select(?:-object|-string)?|measure(?:-object)?|sort(?:-object)?|group-object|out-(?:string|null|host)'
  + '|write-(?:output|host)|echo|get-(?:content|childitem|item|location|date)|gc|gci|cat|ls|dir|pwd|test-path|format-(?:table|list)|convertto-json|head|tail|wc|%|foreach-object|where-object|\\d[\\d.]*)$', 'i'); // what is inside { } is checked as its own statement
// Names go back into PowerShell text, so accept only characters that mean nothing inside single quotes.
const PLAIN_NAME = /^[\p{L}\p{N}_ ./\\+=@~,()&-]+$/u;
const MAX_PATHS = 200;
const MAX_COMMAND = 8000;

interface Word { text: string; start: number; end: number }

/** Words of each simple command. Null when the script uses quoting this scanner does not model. */
function commandWords(source: string): Word[][] | null {
  if (/`|@['"]|--%|[\u2018-\u201e]/.test(source)) return null;
  const commands: Word[][] = [[]];
  let i = 0;
  while (i < source.length) {
    const c = source[i];
    if (/[;|&\r\n(){}]/.test(c)) { commands.push([]); i += 1; continue; }
    if (/\s/.test(c)) { i += 1; continue; }
    if (c === '#') { while (i < source.length && source[i] !== '\n') i += 1; continue; }
    const start = i;
    let braces = 0;
    while (i < source.length) {
      const ch = source[i];
      if (ch === "'" || ch === '"') {
        const close = source.indexOf(ch, i + 1);
        if (close < 0) return null;
        i = close + 1;
        continue;
      }
      if (ch === '{') braces += 1;
      else if (ch === '}') { if (!braces) break; braces -= 1; }
      else if (/[\s;|&()]/.test(ch)) break;
      i += 1;
    }
    commands[commands.length - 1].push({ text: source.slice(start, i), start, end: i });
  }
  return commands;
}

/** The arguments rg reads as paths. */
function pathArguments(words: Word[]): Word[] {
  let patternGiven = false;
  let flags = true;
  const paths: Word[] = [];
  for (let i = 1; i < words.length; i += 1) {
    const { text } = words[i];
    if (/^\d?>>?&?\d?$/.test(text)) { i += 1; continue; } // redirect target
    if (/^\d?>/.test(text)) continue;
    if (flags && text === '--') { flags = false; continue; }
    if (flags && text.startsWith('-') && text !== '-') {
      const name = text.split('=')[0];
      const short = text.startsWith('--') ? null : text.match(SHORT_VALUE_FLAG);
      if (/^--(regexp|file|files|type-list)$/.test(name) || (short && /[ef]/.test(short[1]))) patternGiven = true;
      if (short ? !short[2] : VALUE_FLAGS.has(name) && !text.includes('=')) i += 1;
      continue;
    }
    if (!patternGiven) { patternGiven = true; continue; }
    paths.push(words[i]);
  }
  return paths;
}

/** Null when there are too many combinations. */
function expandBraces(text: string): string[] | null {
  let found = [text];
  for (;;) {
    const groups = found.map((item) => item.match(/^(.*?)\{([^{}]*,[^{}]*)\}(.*)$/));
    if (!groups[0]) return found;
    // Every item came from the same text, so all of them have the same number of parts here.
    if (found.length * groups[0][2].split(',').length > MAX_PATHS) return null;
    found = groups.flatMap((m) => m![2].split(',').map((part) => m![1] + part + m![3]));
  }
}

const isMissing = (error: any) => error?.code === 'ENOENT' || error?.code === 'ENOTDIR';

/** True unless the path stays below the folder without passing a link or a blocked place. A missing path is fine. */
function leadsElsewhere(cwd: string, name: string, isBlocked: (target: string) => boolean): boolean {
  const target = path.resolve(cwd, name || '.');
  if (isBlocked(target)) return true;
  try {
    const real = fs.realpathSync.native(target);
    const expected = path.join(fs.realpathSync.native(cwd), path.relative(path.resolve(cwd), target));
    return !!path.relative(expected, real) || isBlocked(real);
  } catch (error) {
    return !isMissing(error);
  }
}

/** Null when the folder may not be listed. */
function listFolder(cwd: string, base: string, isBlocked: (target: string) => boolean): fs.Dirent[] | null {
  if (leadsElsewhere(cwd, base, isBlocked)) return null;
  try {
    return fs.readdirSync(path.resolve(cwd, base || '.'), { withFileTypes: true });
  } catch (error) {
    return isMissing(error) ? [] : null;
  }
}

/** Null when there are too many matches, or one of them leads somewhere else. */
function expandWildcards(text: string, cwd: string, isBlocked: (target: string) => boolean): string[] | null {
  const parts = text.split(/([/\\])/); // name, separator, name, ...
  let found = [''];
  for (let i = 0; i < parts.length; i += 2) {
    const name = parts[i];
    const separator = parts[i + 1] || '';
    if (!/[*?]/.test(name)) { found = found.map((base) => base + name + separator); continue; }
    const pattern = new RegExp(`^${name.replace(/\*+/g, '*').replace(/[.+=@{}]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');
    const next: string[] = [];
    for (const base of found) {
      const entries = listFolder(cwd, base, isBlocked);
      if (!entries) return null;
      for (const entry of entries) {
        if (!pattern.test(entry.name) || (!name.startsWith('.') && entry.name.startsWith('.'))) continue;
        if (entry.isSymbolicLink()) return null; // rg follows a link it is given by name
        if (separator && !entry.isDirectory()) continue;
        if (next.push(base + entry.name + separator) > MAX_PATHS) return null;
      }
    }
    found = next.sort();
  }
  return found;
}

function asArgument(text: string): string {
  const plain = text.startsWith('-') ? `./${text}` : text; // a file named -n is not an option
  return /^[\w./\\+=-]+$/.test(plain) ? plain : `'${plain}'`;
}

export function expandSearchPaths(command: string, cwd: string, isBlocked: (target: string) => boolean = () => false): string {
  if (!/\brg\b/i.test(command) || !/[*?{]/.test(command) || command.length > MAX_COMMAND) return command;
  // program + argv arrives with quotes this app added, so there they do not mean "keep as typed".
  const literal = command.endsWith(ARGV_SUFFIX);
  const commands = commandWords(command);
  if (!commands) return command;
  if (!literal) {
    // $(...) and the & call operator can run anything, even inside double quotes.
    if (command.includes('$(') || /(?<![>&])&(?!&)/.test(command.replace(/'[^']*'/g, "''"))) return command;
    const keepsFolder = (words: Word[]) => {
      const [first, ...rest] = words[1]?.text === '=' && words[0].text.startsWith('$') ? words.slice(2) : words;
      return !first || KEEPS_FOLDER.test(first.text) || (!rest.length && /^(?:'[^']*'|"[^"]*"|\$\w+)$/.test(first.text));
    };
    if (!commands.every(keepsFolder)) return command;
  }
  let out = command;
  for (const statement of commands.reverse()) {
    const typed = statement[1]?.text === '=' ? statement.slice(2) : statement; // $hits = rg ...
    const words = literal ? typed.map((word) => ({ ...word, text: word.text.replace(/^'(.*)'$/s, (_, inner) => inner.replace(/''/g, "'")) })) : typed;
    if (!/^rg(\.exe)?$/i.test(words[0]?.text || '')) continue;
    // A quoted or computed option could take the next word as its value.
    if (!literal && words.some(({ text }) => /^(?:['"]{1,2}-|[$@])/.test(text)
      || (text.startsWith('-') && /^[^=]*[$'"]/.test(text) && !/^-[a-zA-Z]*[eg]['"]/.test(text)))) continue;
    for (const { text, start, end } of pathArguments(words).reverse()) {
      // Only below the folder: no drive, share, home or parent path.
      if (!EXPANDABLE.test(text) || /^[/\\]|\*\*|\.\./.test(text)) continue;
      if (fs.existsSync(path.resolve(cwd, text))) continue; // a file really has this name
      const named = expandBraces(text);
      if (!named) return command;
      if (/[{}]/.test(named.join('')) || (named.length === 1 && !/[*?]/.test(text))) continue;
      if (named.some((item) => !item || /^[/\\]|\.\./.test(item))) continue;
      const paths: string[] = [];
      for (const item of named) {
        const matches = /[*?]/.test(item) ? expandWildcards(item, cwd, isBlocked) : [item];
        if (!matches || paths.push(...matches) > MAX_PATHS) return command;
      }
      // Nothing matched: keep the text, so rg still says which path is wrong.
      if (!paths.length) continue;
      // The permission checks saw the typed text, so a name they would refuse must not appear now.
      if (!paths.every((name) => PLAIN_NAME.test(name) && !leadsElsewhere(cwd, name, isBlocked))) return command;
      out = out.slice(0, start) + paths.map(asArgument).join(' ') + out.slice(end);
    }
  }
  if (out.length > MAX_COMMAND) return command;
  // The supervisor refuses a program + argv call it cannot read back, for example past its argument limit.
  return literal && !literalNativeArgv(out.slice(0, -ARGV_SUFFIX.length)) ? command : out;
}

function blockedPathCheck(): (target: string) => boolean {
  const { getConfig } = require('../../config/config') as typeof import('../../config/config');
  const raw = (getConfig().getConfig() as any)?.tools?.permissions?.files?.blocked_paths;
  const roots: string[] = (Array.isArray(raw) ? raw : []).map((item: unknown) => String(item || '').trim()).filter(Boolean).map((item: string) => path.resolve(item));
  return (target) => roots.some((root) => {
    const below = path.relative(root, target);
    return !below || (below !== '..' && !below.startsWith(`..${path.sep}`) && !path.isAbsolute(below));
  });
}

/** For the shells that do not expand rg's paths. Call it only after the permission checks. */
export function expandSearchPathsForShell(command: string, cwd: string, shell: unknown): string {
  return process.platform === 'win32' && (!shell || shell === 'auto' || shell === 'powershell') ? expandSearchPaths(command, cwd, blockedPathCheck()) : command;
}
