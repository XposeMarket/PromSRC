import fs from 'fs';
import path from 'path';

// PowerShell hands `rg text src/*.ts` and `rg text src/{a,b}` to rg as typed. rg then refuses the
// path, and with 2>$null that looks like "no matches". Bash would have expanded both, which is what
// the caller means, and no Windows file name can contain `*`. So expand exactly those path arguments.
// This runs before permission checks, so the checks, the approval card and the shell see one text.
// Anything uncertain is left exactly as typed.

const VALUE_FLAGS = new Set(('after-context before-context color colors context context-separator dfa-size-limit encoding engine '
  + 'field-context-separator field-match-separator file generate glob hostname-bin hyperlink-format iglob ignore-file max-columns '
  + 'max-count max-depth maxdepth max-filesize path-separator pre pre-glob regexp regex-size-limit replace sort sortr threads type '
  + 'type-add type-clear type-not').split(' ').map((name) => `--${name}`));
const SHORT_VALUE_FLAG = /^-[a-zA-Z.0-9]*?([ABCEMTdefgjmrt])(.*)$/;
const EXPANDABLE = /^[\w./\\:@+~=,{}*?-]+$/;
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

function expandBraces(text: string): string[] {
  const m = text.match(/^(.*?)\{([^{}]*,[^{}]*)\}(.*)$/);
  return m ? m[2].split(',').flatMap((part) => expandBraces(m[1] + part + m[3])) : [text];
}

function expandWildcards(text: string, cwd: string): string[] {
  const parts = text.split(/([/\\])/); // name, separator, name, ...
  let found = [''];
  for (let i = 0; i < parts.length; i += 2) {
    const name = parts[i];
    const separator = parts[i + 1] || '';
    if (!/[*?]/.test(name)) { found = found.map((base) => base + name + separator); continue; }
    const pattern = new RegExp(`^${name.replace(/[.+=@~{}]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');
    found = found.flatMap((base) => {
      try {
        return fs.readdirSync(path.resolve(cwd, base || '.'), { withFileTypes: true })
          .filter((entry) => pattern.test(entry.name) && (name.startsWith('.') || !entry.name.startsWith('.')) && (!separator || entry.isDirectory()))
          .map((entry) => base + entry.name + separator)
          .sort();
      } catch { return []; }
    });
    if (found.length > MAX_PATHS) return [];
  }
  return found;
}

const quoted = (text: string): string => (/^[\w./\\:+=-]+$/.test(text) ? text : `'${text.replace(/'/g, "''")}'`);

export function expandSearchPaths(command: string, cwd: string): string {
  if (!/\brg\b/i.test(command) || !/[*?{]/.test(command)) return command;
  const commands = commandWords(command);
  if (!commands) return command;
  let out = command;
  for (const statement of commands.reverse()) {
    const words = statement[1]?.text === '=' ? statement.slice(2) : statement; // $hits = rg ...
    if (!/^rg(\.exe)?$/i.test(words[0]?.text || '')) continue;
    for (const { text, start, end } of pathArguments(words).reverse()) {
      if (!EXPANDABLE.test(text) || text.startsWith('\\\\') || text.startsWith('//') || text.includes('**')) continue;
      const named = expandBraces(text);
      if (/[{}]/.test(named.join('')) || (named.length === 1 && !/[*?]/.test(text))) continue;
      const paths = named.flatMap((item) => (/[*?]/.test(item) ? expandWildcards(item, cwd) : [item]));
      // Nothing matched: keep the text, so rg still says which path is wrong.
      if (!paths.length || paths.length > MAX_PATHS) continue;
      out = out.slice(0, start) + paths.map(quoted).join(' ') + out.slice(end);
    }
  }
  return out.length > Math.max(MAX_COMMAND, command.length) ? command : out;
}
