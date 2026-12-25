import fs from 'node:fs';
import path from 'node:path';
import { findOnPath, resolveWindowsShim } from './external-agents/executable.js';

function inside(dir: string, file: string): boolean {
  const rel = path.relative(fs.realpathSync(dir), fs.realpathSync(file));
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`);
}

/** Only native executables reach spawn. Never run the shim through a shell. */
export function resolveStdioLaunch(command: string, env: NodeJS.ProcessEnv) {
  const direct = { command, args: [] as string[] };
  const bare = path.basename(command) === command;
  const shim = /\.(cmd|ps1|bat)$/i.test(command);
  if (process.platform !== 'win32' || (!bare && !shim)) return direct;
  const candidates = bare ? findOnPath(command, { ...env, PATHEXT: shim || /\.exe$/i.test(command) ? ';' : '.exe;.cmd;.bat;.ps1' }) : [path.resolve(command)];
  const exe = candidates.find(file => path.isAbsolute(file) && /\.exe$/i.test(file));
  if (exe) return { command: exe, args: [] };
  for (const file of candidates) {
    if (!path.isAbsolute(file)) continue;
    const resolved = resolveWindowsShim(file);
    if (!resolved) continue;
    const dir = path.dirname(file);
    // Node's bundled npx.cmd probes npm-prefix.js before invoking the actual CLI.
    if (/^npx(?:\.(cmd|ps1|bat))?$/i.test(path.basename(file)) && path.basename(resolved.args[0] || '') === 'npm-prefix.js') {
      resolved.args[0] = path.join(path.dirname(resolved.args[0]), 'npx-cli.js');
    }
    const target = resolved.args[0] || resolved.command;
    if (!fs.existsSync(target) || !inside(dir, target) || !inside(dir, file)) continue;
    if (resolved.command !== process.execPath && !inside(dir, resolved.command)) continue;
    if (!resolved.args.length && path.basename(target, path.extname(target)).toLowerCase() !== path.basename(file, path.extname(file)).toLowerCase()) continue;
    return resolved;
  }
  const hint = /^npx(?:\.|$)|^node(?:\.|$)/i.test(command) ? 'Install Node.js or use an absolute path' : 'Install the program or use an absolute path';
  throw new Error(`"${command}" not found on PATH or not a supported Windows shim. ${hint}.`);
}
