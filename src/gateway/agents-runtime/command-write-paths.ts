// Which files a shell command writes, so relative paths meet the same boundary as
// absolute ones. This reads the command text: it is a best-effort check, not a sandbox.
import os from 'node:os';
import path from 'node:path';

const CHANGE_DIR = /^(?:cd|chdir|set-location|sl|push-location|pushd)$/i;
const RETURN_DIR = /^(?:pop-location|popd)$/i;
/** The first operand is the file; later ones are its content or encoding. */
const WRITES_FIRST = /^(?:set-content|sc|add-content|ac|clear-content|clc|out-file|new-item|ni)$/i;
const WRITES_ALL = /^(?:tee|tee-object|copy-item|copy|cp|cpi|xcopy|robocopy|move-item|move|mv|mi|remove-item|rm|ri|del|erase|rmdir|rd|rename-item|ren|rni|mkdir|md|touch)$/i;
const RENAMES = /^(?:rename-item|ren|rni)$/i;
/** Another command follows, possibly as one quoted argument. */
const RUNS_COMMAND = /^(?:powershell|pwsh|cmd|bash|sh|zsh|wsl|sudo|env|nohup|time|xargs|find|call|start|if|for|do|then|else)$/i;
const PATH_PARAM = /^-(?:pa(?:th?)?|lit\w*|lp|pspath|filep\w*|des\w*)$/i;
const NAME_PARAM = /^-(?:name|newn\w*)$/i;
const VALUE_PARAM = /^-(?:val\w*|enc\w*|fil\w*|inc\w*|exc\w*|itemt\w*|type|inp\w*|str\w*|del\w*|wid\w*|cred\w*|ea|erroraction|ev|errorvariable|wa|warningaction|ov|outvariable|ob|outbuffer|variable)$/i;

type Token = { kind: 'word' | 'end' | 'group' | 'redirect'; text: string; quoted: boolean };
type Command = { verb: string; positional: string[]; named: string[]; names: string[]; next?: 'path' | 'name' | 'skip' };

/** Split like a shell: quotes stay together. `\0` joins the items of a PowerShell list. */
function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let word = '';
  let quoted = false;
  let open = false;
  const flush = () => {
    if (open) tokens.push({ kind: 'word', text: word, quoted });
    word = ''; quoted = false; open = false;
  };
  const mark = (kind: Token['kind']) => { flush(); tokens.push({ kind, text: '', quoted: false }); };
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === '"' || char === "'") {
      let end = i + 1;
      let escaped = false;
      for (; end < text.length; end += 1) {
        if (char === '"' && text[end] === '`') { end += 1; continue; }
        if (text[end] !== char) continue;
        // `\"` is an escaped quote, except where it ends a folder such as "..\out\".
        const closes = char === "'" || text[end - 1] !== '\\' || (!escaped && /^(?:$|[\s;|&)>,])/.test(text.slice(end + 1, end + 2)));
        if (closes) break;
        escaped = true;
      }
      if (end >= text.length) continue; // Unbalanced: never let it hide the rest of the command.
      word += text.slice(i + 1, end);
      if (escaped) word = word.replace(/\\"/g, '"');
      if (!open) quoted = true;
      open = true;
      i = end;
    } else if (char === '`') {
      if (/\s/.test(text[i + 1] || ' ')) { flush(); if (text[i + 1] === '\r') i += 1; i += 1; }
    } else if (char === '\n' || char === ';' || char === '|' || char === '&') mark('end');
    else if (/[(){}]/.test(char)) mark('group');
    else if (char === '>' && !/[=-]/.test(text[i - 1] || '')) {
      if (/^[\d*]$/.test(word)) { word = ''; open = false; }
      flush();
      while (text[i + 1] === '>' || text[i + 1] === '|') i += 1;
      const duplicate = /^&[\d-]/.exec(text.slice(i + 1, i + 3)); // 2>&1 is not a file.
      if (duplicate) i += 2;
      else mark('redirect');
    } else if (char === '#' && !open) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i += 1;
    } else if (char === ',') {
      word += '\0'; open = true;
      while (/[ \t\r\n]/.test(text[i + 1] || '')) i += 1;
    } else if (/\s/.test(char) || char === '<') flush();
    else { word += char; open = true; }
  }
  flush();
  return tokens;
}

/** Drop the body of here-strings and heredocs: it is content, not a command. */
function withoutHereText(text: string): string {
  return text
    .replace(/@(['"])[ \t]*\r?\n[\s\S]*?\r?\n\1@/g, "''")
    .replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n[ \t]*\2(?=\s|$)/g, '$3\n');
}

/**
 * Every path the command writes, copies, moves or deletes, resolved from `cwd` and
 * following `cd`. Folders it changes into count too once it writes anything.
 */
export function commandWritePaths(command: string, cwd: string): string[] {
  const raw = String(command || '');
  const text = withoutHereText(raw);
  const out = new Set<string>();
  const visited = new Set<string>();
  const variables = new Map<string, string>();
  const stack: string[] = [];
  let base = cwd;

  const expand = (value: string) => value
    .replace(/%(\w+)%|\$\{?env:(\w+)\}?/gi, (whole, a, b) => process.env[a || b] || whole)
    .replace(/\$\{?(\w+)\}?/g, (whole, name) => variables.get(name.toLowerCase()) ?? whole)
    .replace(/^(?:~|\$\{?HOME\}?)(?=[\\/]|$)/i, () => os.homedir());
  // URLs, `x:` labels, /flags and discards are not paths.
  const isPath = (value: string) => /\w|\.\./.test(value) && !/^(?:[a-z][\w+.-]+:\/\/|\/\/|[a-z]:(?![\\/])|[\\/][^\\/]*$|\$null$|nul$|\/dev\/)/i.test(value);
  const items = (value: string) => value.split('\0').filter(Boolean);
  const add = (value: string) => {
    for (const item of items(value)) {
      const expanded = expand(item);
      if (isPath(expanded)) out.add(path.resolve(base, expanded));
      // "$(Join-Path .. x)": the folders inside still say where it goes.
      if (item.includes('$(')) for (const piece of item.split(/[\s()$"']+/)) if (isPath(piece)) out.add(path.resolve(base, expand(piece)));
    }
  };

  const finish = (command: Command | null) => {
    if (!command) return;
    const { verb, positional, named, names } = command;
    if (CHANGE_DIR.test(verb)) {
      const target = [...named, ...positional].map(expand).find(isPath);
      if (!target) return;
      if (/^push/i.test(verb)) stack.push(base);
      base = path.resolve(base, target);
      visited.add(base);
      return;
    }
    const targets = WRITES_FIRST.test(verb) ? (named.length ? named : positional.slice(0, 1)) : [...named, ...positional];
    if (RENAMES.test(verb)) {
      // The new name sits beside the old one.
      const [source = '', renamed = names[0]] = targets;
      add(source);
      if (renamed) add(path.join(path.dirname(expand(source)), expand(renamed)));
      return;
    }
    targets.forEach(add);
    for (const name of names) for (const folder of targets.length ? targets : ['.']) add(path.join(expand(folder), expand(name)));
  };

  const walk = (source: string) => {
    let current: Command | null = null;
    let starting = true;
    let redirect = false;
    let assign = '';
    let pendingName = '';
    for (const { kind, text: word, quoted } of tokenize(source)) {
      if (kind === 'redirect') { redirect = true; continue; }
      if (kind === 'end') { finish(current); current = null; starting = true; redirect = false; assign = ''; continue; }
      if (kind === 'group') { starting = true; continue; }
      if (redirect) { add(word); redirect = false; continue; }

      const runner = current && RUNS_COMMAND.test(current.verb);
      if (runner && quoted && /\s/.test(word)) { walk(word); continue; }
      const verb = path.win32.basename(word).replace(/\.(?:exe|cmd)$/i, '');
      if ((starting || runner) && !quoted) {
        if (RETURN_DIR.test(verb)) { finish(current); current = null; base = stack.pop() ?? base; starting = false; continue; }
        if (CHANGE_DIR.test(verb) || WRITES_FIRST.test(verb) || WRITES_ALL.test(verb) || RUNS_COMMAND.test(verb)) {
          finish(current);
          current = { verb, positional: [], named: [], names: [] };
          starting = false; assign = '';
          continue;
        }
      }
      if (assign) { variables.set(assign, expand(word)); assign = ''; starting = false; continue; }
      const assignment = starting && !quoted && /^\$?(\w+)=([\s\S]*)$/.exec(word);
      if (assignment) {
        if (assignment[2]) variables.set(assignment[1].toLowerCase(), expand(assignment[2]));
        else assign = assignment[1].toLowerCase();
        continue;
      }
      if (starting && !quoted && /^\$\w+$/.test(word)) { pendingName = word.slice(1).toLowerCase(); continue; }
      if (word === '=' && pendingName) { assign = pendingName; pendingName = ''; continue; }
      starting = false;
      if (!current || runner) continue;

      if (current.next) {
        if (current.next === 'path') current.named.push(word);
        if (current.next === 'name') current.names.push(word);
        current.next = undefined;
        continue;
      }
      const flag = !quoted && /^(--?[\w-]+)(?:[:=]([\s\S]+))?$/.exec(word);
      if (!flag) { current.positional.push(...items(word)); continue; }
      const next = PATH_PARAM.test(flag[1]) ? 'path' : NAME_PARAM.test(flag[1]) ? 'name' : VALUE_PARAM.test(flag[1]) ? 'skip' : undefined;
      if (!flag[2]) current.next = next;
      else if (next === 'name') current.names.push(flag[2]);
      else if (next !== 'skip') current.named.push(flag[2]);
    }
    finish(current);
  };
  walk(text);

  // Inline scripts (node -e, python -c, [IO.File]::WriteAllText). A script piped in as a here-string runs too.
  const code = /\b(?:node|deno|bun|tsx|python\d?|py|ruby|perl)\b/i.test(text) ? raw : text;
  const quote = '(\\\\?["\'`])([^"\'`]*)';
  const calls = [
    new RegExp(`\\b(?:(?:write|append)(?:file(?:sync)?|all(?:text|lines|bytes))|createwritestream)\\s*\\(\\s*(?:${quote}\\1\\s*[,)])?`, 'gi'),
    new RegExp(`\\bopen\\s*\\(\\s*(?:${quote}\\1|[^\\n;]*?)\\s*,\\s*(?:mode\\s*=\\s*)?\\\\?["'][wax][bt+]*\\\\?["']`, 'gi'),
    new RegExp(`(?:\\bPath\\s*\\(\\s*${quote}\\1\\s*\\))?\\.write(?:_text|_bytes|lines)\\b`, 'gi'),
  ];
  let computed = false;
  for (const call of calls) {
    for (const match of code.matchAll(call)) {
      if (match[2] && !match[2].includes('${')) add(match[2]);
      else computed = true;
    }
  }
  // The target is built elsewhere in the script, so any short string could be part of it.
  if (computed) for (const match of code.replace(/\\(["'])/g, '$1').matchAll(/(["'`])([^"'`\s]+)\1/g)) add(match[2]);

  if (out.size || computed) for (const folder of visited) out.add(folder);
  return Array.from(out);
}
