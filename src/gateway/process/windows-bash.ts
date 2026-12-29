import fs from 'fs';
import path from 'path';

function isFile(file: string): boolean {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

/**
 * bash.exe for a command that asks for bash on Windows. Git for Windows leaves
 * its bash off PATH, so look in its install folders and beside git.exe first.
 * A bash.exe on PATH (which can be the WSL launcher) is the last choice.
 */
export function findWindowsBash(env: NodeJS.ProcessEnv = process.env, exists: (file: string) => boolean = isFile): string | null {
  if (env.PROMETHEUS_BASH_PATH) return env.PROMETHEUS_BASH_PATH;
  const read = (name: string) => String(env[Object.keys(env).find((key) => key.toLowerCase() === name.toLowerCase()) || name] || '').trim();
  const { join, dirname, basename } = path.win32;
  const onPath = read('Path').split(';').map((dir) => dir.trim().replace(/^"|"$/g, '')).filter(Boolean);
  const roots = [read('ProgramFiles'), read('ProgramW6432'), read('ProgramFiles(x86)')].filter(Boolean).map((dir) => join(dir, 'Git'));
  if (read('LOCALAPPDATA')) roots.push(join(read('LOCALAPPDATA'), 'Programs', 'Git'));
  // git.exe sits in Git\cmd, Git\bin or Git\mingw64\bin. Any other layout says nothing about where bash is.
  for (const dir of onPath) {
    if (!/^(?:cmd|bin)$/i.test(basename(dir)) || !exists(join(dir, 'git.exe'))) continue;
    const parent = dirname(dir);
    roots.push(/^(?:mingw(?:32|64)|clangarm64|usr)$/i.test(basename(parent)) ? dirname(parent) : parent);
  }
  return [...roots.map((root) => join(root, 'bin', 'bash.exe')), ...onPath.map((dir) => join(dir, 'bash.exe'))].find(exists) || null;
}
