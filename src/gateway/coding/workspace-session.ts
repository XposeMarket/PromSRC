import { gitStatusArgs, parseGitStatus } from './git-status';
import fs from 'fs';
import path from 'path';
import { execFile, execFileSync } from 'child_process';
import { promisify } from 'node:util';
import { getConfig } from '../../config/config';
import { cachedGitRead, invalidateGitReadCache, isCacheableGitRead, runGitReadAsync, primeGitReads, readCachedGitAsync } from './git-read-cache';
import { lockFreeGitReadOptions } from '../../runtime/git-read';

export type PackageManagerKind = 'npm' | 'pnpm' | 'yarn' | 'bun' | 'pip' | 'uv' | 'cargo' | 'go' | 'dotnet' | 'unknown';

export interface CodingWorkspaceSession {
  id: string;
  root: string;
  name: string;
  branch?: string;
  packageManager: PackageManagerKind;
  dirtyFiles: string[];
  testCommand?: string;
  testCommands?: string[];
  buildCommand?: string;
  devCommand?: string;
  previewUrl?: string;
}

export interface CodingRepositoryActivity {
  hash: string;
  shortHash: string;
  author: string;
  message: string;
  at: string;
}

export interface CodingRepositorySnapshot {
  root: string;
  connected: boolean;
  name: string;
  branch?: string;
  defaultBranch?: string;
  remoteName?: string;
  remoteUrl?: string;
  repoFullName?: string;
  provider?: string;
  htmlUrl?: string;
  cloneUrl?: string;
  statusText: string;
  dirtyFiles: string[];
  stagedFiles: number;
  unstagedFiles: number;
  untrackedFiles: number;
  ahead: number;
  behind: number;
  commitCount: number;
  commits: CodingRepositoryActivity[];
}

export interface CodingRepositoryBranch {
  name: string;
  current: boolean;
  upstream?: string;
  commit?: string;
}

function runGit(root: string, args: string[], timeout = 5000): string {
  if (isCacheableGitRead(args)) {
    return cachedGitRead(root, args, () => runGitUncached(root, args, timeout), 'trim',
      () => runGitReadAsync(root, args, { timeout, mode: 'trim' }));
  }
  return runGitUncached(root, args, timeout);
}

function runGitUncached(root: string, args: string[], timeout = 5000): string {
  const invocation = lockFreeGitReadOptions(args);
  try {
    return execFileSync('git', invocation.args, {
      cwd: root,
      env: invocation.env,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout,
      windowsHide: true,
    }).trim();
  } catch {
    return '';
  }
}

const activeRemotes = new Set<string>();
function worktreeKey(root: string): string {
  const canonical = fs.realpathSync.native(gitRepositoryRoot(root));
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}
function assertWorktreeAvailable(root: string): string {
  const key = worktreeKey(root);
  if (activeRemotes.has(key)) throw new Error('Git remote operation in progress for this worktree. Retry after it finishes.');
  return key;
}
function runGitCommand(root: string, args: string[], timeout = 30000): string {
  assertWorktreeAvailable(root);
  invalidateGitReadCache();
  try {
    return execFileSync('git', args, {
      cwd: root,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout,
      windowsHide: true,
    }).trim();
  } catch (error: any) {
    const stderr = Buffer.isBuffer(error?.stderr) ? error.stderr.toString('utf8') : String(error?.stderr || '');
    const stdout = Buffer.isBuffer(error?.stdout) ? error.stdout.toString('utf8') : String(error?.stdout || '');
    const detail = (stderr || stdout || error?.message || 'Git command failed').trim();
    throw new Error(detail.slice(0, 2000));
  }
}

function splitGitRecord(line: string): string[] {
  return String(line || '').replace(/%x1f/g, '\t').split('\t');
}

function gitRepositoryRoot(root: string): string {
  const detected = runGit(root, ['rev-parse', '--show-toplevel'], 5000);
  if (!detected) throw new Error('Selected workspace is not a Git repository');
  return path.resolve(detected);
}

function normalizeGitPathspec(root: string, rawPath: string): string {
  const repoRoot = gitRepositoryRoot(root);
  const candidate = path.resolve(path.isAbsolute(rawPath) ? rawPath : path.join(repoRoot, rawPath));
  const relative = path.relative(repoRoot, candidate);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('Git file is outside the selected repository');
  }
  return relative.split(path.sep).join('/');
}

function normalizeGitRemote(remote: string): { remoteUrl?: string; repoFullName?: string; provider?: string; htmlUrl?: string; cloneUrl?: string } {
  const value = String(remote || '').trim();
  if (!value) return {};
  const normalized = value.replace(/^git\+/, '').replace(/\.git(?:#.*)?$/i, '');
  const match = normalized.match(/^(?:https?:\/\/|ssh:\/\/git@|git@)([^/:]+)[/:](.+)$/i);
  if (!match) return { remoteUrl: value };
  const host = match[1].toLowerCase();
  const repoFullName = match[2].replace(/^\/+/, '').replace(/\.git$/i, '');
  const provider = host.includes('github') ? 'GitHub' : host.includes('gitlab') ? 'GitLab' : host.includes('bitbucket') ? 'Bitbucket' : host;
  const htmlUrl = host.includes('github') || host.includes('gitlab') || host.includes('bitbucket')
    ? `https://${host}/${repoFullName}`
    : undefined;
  return {
    remoteUrl: value,
    repoFullName,
    provider,
    htmlUrl,
    cloneUrl: htmlUrl ? `${htmlUrl}.git` : value,
  };
}

/** Single shared `git status` call (branch header + all untracked). Cached briefly via runGit. */
function gitStatusRaw(root: string): string {
  return runGit(root, gitStatusArgs, 8000);
}

function gitShortBranchText(root: string, raw = gitStatusRaw(root)): string {
  const { branch, rows } = parseGitStatus(raw);
  return [branch, ...rows.map(row => row.indexStatus + row.worktreeStatus + ' '
    + (row.oldPath ? row.oldPath + ' -> ' : '') + row.path)].filter(Boolean).join('\n');
}
function parseGitStatusLines(raw: string): { dirtyFiles: string[]; stagedFiles: number; unstagedFiles: number; untrackedFiles: number } {
  const { rows } = parseGitStatus(raw);
  let stagedFiles = 0;
  let unstagedFiles = 0;
  let untrackedFiles = 0;
  const dirtyFiles: string[] = [];
  for (const { indexStatus, worktreeStatus, path: displayPath } of rows) {
    if (indexStatus === '?' && worktreeStatus === '?') untrackedFiles += 1;
    else {
      if (indexStatus && indexStatus !== ' ') stagedFiles += 1;
      if (worktreeStatus && worktreeStatus !== ' ') unstagedFiles += 1;
    }
    if (displayPath) dirtyFiles.push(displayPath);
  }
  return { dirtyFiles: Array.from(new Set(dirtyFiles)), stagedFiles, unstagedFiles, untrackedFiles };
}

function readJson(filePath: string): any | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch {
    return null;
  }
}

export function resolveCodingRoot(rawRoot?: string): string {
  const workspace = path.resolve(getConfig().getWorkspacePath() || process.cwd());
  if (!rawRoot) return workspace;
  const resolved = path.resolve(path.isAbsolute(rawRoot) ? rawRoot : path.join(workspace, rawRoot));
  return resolved;
}

/**
 * Repository lookups may be scoped to a file rather than a directory. Git
 * requires a directory as its cwd, so walk to the nearest existing directory
 * before asking Git for the repository root. This also handles a newly-created
 * file whose parent directory already exists.
 */
function resolveGitStartPath(candidatePath: string): string {
  let current = path.resolve(candidatePath);
  try {
    if (fs.statSync(current).isFile()) return path.dirname(current);
    if (fs.existsSync(current)) return current;
  } catch {
    // Continue walking toward an existing parent.
  }
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return current;
}

export function detectPackageManager(root: string): PackageManagerKind {
  if (fs.existsSync(path.join(root, 'pnpm-lock.yaml'))) return 'pnpm';
  if (fs.existsSync(path.join(root, 'yarn.lock'))) return 'yarn';
  if (fs.existsSync(path.join(root, 'bun.lockb')) || fs.existsSync(path.join(root, 'bun.lock'))) return 'bun';
  if (fs.existsSync(path.join(root, 'package-lock.json')) || fs.existsSync(path.join(root, 'package.json'))) return 'npm';
  if (fs.existsSync(path.join(root, 'uv.lock'))) return 'uv';
  if (fs.existsSync(path.join(root, 'requirements.txt')) || fs.existsSync(path.join(root, 'pyproject.toml'))) return 'pip';
  if (fs.existsSync(path.join(root, 'Cargo.toml'))) return 'cargo';
  if (fs.existsSync(path.join(root, 'go.mod'))) return 'go';
  if (fs.readdirSync(root).some((name) => name.endsWith('.csproj') || name.endsWith('.sln'))) return 'dotnet';
  return 'unknown';
}

function packageScriptCommand(pm: PackageManagerKind, script: string): string {
  if (pm === 'pnpm') return `pnpm ${script}`;
  if (pm === 'yarn') return `yarn ${script}`;
  if (pm === 'bun') return `bun run ${script}`;
  return `npm run ${script}`;
}

async function detectPackageManagerAsync(root: string): Promise<PackageManagerKind> {
  const exists = async (name: string) => !!(await fs.promises.stat(path.join(root, name)).catch(() => null));
  for (const [name, pm] of [
    ['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['bun.lockb', 'bun'], ['bun.lock', 'bun'],
    ['package-lock.json', 'npm'], ['package.json', 'npm'], ['uv.lock', 'uv'],
    ['requirements.txt', 'pip'], ['pyproject.toml', 'pip'], ['Cargo.toml', 'cargo'], ['go.mod', 'go'],
  ] as Array<[string, PackageManagerKind]>) if (await exists(name)) return pm;
  const entries = await fs.promises.readdir(root).catch(() => []);
  return entries.some((name) => name.endsWith('.csproj') || name.endsWith('.sln')) ? 'dotnet' : 'unknown';
}

type WorkspaceCommands = Pick<CodingWorkspaceSession, 'testCommands' | 'testCommand' | 'buildCommand' | 'devCommand'>;

function resolveCommands(pkg: any, pm: PackageManagerKind): WorkspaceCommands {
  const scripts = pkg?.scripts;
  if (scripts && typeof scripts === 'object') {
    // These names become arguments in a shell command. Offer ordinary script identifiers.
    const names = Object.keys(scripts).filter(name =>
      (name === 'test' || /^test:[a-z0-9_.:-]+$/i.test(name)) && typeof scripts[name] === 'string' && scripts[name].trim());
    const priority = ['test', 'test:ci', 'test:unit'];
    const ordered = [...priority.filter(name => names.includes(name)), ...names.filter(name => !priority.includes(name)).sort()];
    const testCommands = ordered.map(name => packageScriptCommand(pm, name));
    return {
      testCommands,
      testCommand: testCommands[0],
      buildCommand: scripts.build ? packageScriptCommand(pm, 'build') : undefined,
      devCommand: scripts.dev ? packageScriptCommand(pm, 'dev') : scripts.start ? packageScriptCommand(pm, 'start') : undefined,
    };
  }
  if (pm === 'cargo') return { testCommand: 'cargo test', buildCommand: 'cargo build' };
  if (pm === 'go') return { testCommand: 'go test ./...', buildCommand: 'go build ./...' };
  if (pm === 'uv') return { testCommand: 'uv run pytest' };
  if (pm === 'pip') return { testCommand: 'pytest' };
  if (pm === 'dotnet') return { testCommand: 'dotnet test', buildCommand: 'dotnet build' };
  return {};
}

async function detectCommandsAsync(root: string, pm: PackageManagerKind): Promise<WorkspaceCommands> {
  let pkg;
  try { pkg = JSON.parse(await fs.promises.readFile(path.join(root, 'package.json'), 'utf8')); }
  catch { /* Missing or invalid package metadata. */ }
  return resolveCommands(pkg, pm);
}

export function detectCommands(root: string, pm: PackageManagerKind): WorkspaceCommands {
  return resolveCommands(readJson(path.join(root, 'package.json')), pm);
}

export function getDirtyFiles(root: string): string[] {
  return parseGitStatus(gitStatusRaw(root)).rows.map(row => row.path);
}

export async function getCodingWorkspaceSessionAsync(rawRoot?: string): Promise<CodingWorkspaceSession> {
  const root = resolveCodingRoot(rawRoot);
  const pm = await detectPackageManagerAsync(root);
  const branchArgs = ['branch', '--show-current'];
  const statusArgs = gitStatusArgs;
  await primeGitReads(root, [{ args: branchArgs }, { args: statusArgs }]);
  const [branch, status] = [
    cachedGitRead(root, branchArgs, () => '', 'trim'),
    cachedGitRead(root, statusArgs, () => '', 'trim'),
  ];
  return {
    id: Buffer.from(root).toString('base64url'), root, name: path.basename(root),
    branch: branch || undefined, packageManager: pm,
    dirtyFiles: parseGitStatus(status).rows.map(row => row.path),
    ...await detectCommandsAsync(root, pm),
  };
}

export function getCodingWorkspaceSession(rawRoot?: string): CodingWorkspaceSession {
  const root = resolveCodingRoot(rawRoot);
  const pm = detectPackageManager(root);
  const branch = runGit(root, ['branch', '--show-current'], 5000) || undefined;
  const commands = detectCommands(root, pm);
  return {
    id: Buffer.from(root).toString('base64url'),
    root,
    name: path.basename(root),
    branch,
    packageManager: pm,
    dirtyFiles: getDirtyFiles(root),
    ...commands,
  };
}

export function getGitDiff(root: string, file?: string): string {
  // diff-files: same worktree-vs-index patch, but never writes .git/index.
  const args = ['diff-files', '-p', '--'];
  if (file) args.push(file);
  return runGit(root, args, 30000);
}

export function gitStage(root: string, files: string[]): string {
  const args = ['add', '--', ...(files.length > 0 ? files.map((file) => normalizeGitPathspec(root, file)) : ['.'])];
  return runGitCommand(root, args, 30000);
}

export function gitUnstage(root: string, files: string[]): string {
  const selected = files.length > 0 ? files.map((file) => normalizeGitPathspec(root, file)) : ['.'];
  try {
    return runGitCommand(root, ['restore', '--staged', '--', ...selected], 30000);
  } catch {
    return runGitCommand(root, ['reset', 'HEAD', '--', ...selected], 30000);
  }
}

export function gitCommit(root: string, message: string): string {
  return runGitCommand(root, ['commit', '-m', message], 60000);
}

export function gitCreateBranch(root: string, branch: string): string {
  const name = String(branch || '').trim();
  if (!name || name.length > 200 || !runGit(root, ['check-ref-format', '--branch', name], 5000)) {
    throw new Error('Invalid Git branch name');
  }
  return runGitCommand(root, ['checkout', '-b', name], 30000);
}

export function gitListBranches(root: string): CodingRepositoryBranch[] {
  return runGit(root, [
    'for-each-ref',
    '--sort=-committerdate',
    '--format=%(refname:short)\t%(HEAD)\t%(upstream:short)\t%(objectname:short)',
    'refs/heads',
  ], 10000)
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [name, head, upstream, commit] = splitGitRecord(line);
      return {
        name: String(name || '').trim(),
        current: String(head || '').trim() === '*',
        ...(String(upstream || '').trim() ? { upstream: String(upstream).trim() } : {}),
        ...(String(commit || '').trim() ? { commit: String(commit).trim() } : {}),
      };
    })
    .filter((branch) => branch.name);
}

export function gitCheckoutBranch(root: string, branch: string): string {
  const name = String(branch || '').trim();
  if (!name || name.length > 200 || !runGit(root, ['check-ref-format', '--branch', name], 5000)) {
    throw new Error('Invalid Git branch name');
  }
  return runGitCommand(root, ['checkout', name], 30000);
}

function validateGitRemoteName(value: string): string {
  const name = String(value || '').trim();
  if (!name || name.length > 120 || !/^[A-Za-z0-9_.-]+$/.test(name)) throw new Error('Invalid Git remote name');
  return name;
}

const execGitAsync = promisify(execFile);

export async function gitRemoteOperation(operation: 'push' | 'pull', root: string, remote: string, branch?: string, signal?: AbortSignal): Promise<string> {
  const remoteName = validateGitRemoteName(remote || 'origin');
  const options = { cwd: root, windowsHide: true, encoding: 'utf8' as const, signal };
  const key = assertWorktreeAvailable(root);
  activeRemotes.add(key);
  try {
    const branchName = String(branch || (await execGitAsync('git', ['branch', '--show-current'], { ...options, timeout: 5000 })).stdout).trim();
    if (!branchName) throw new Error('A valid current branch is required');
    await execGitAsync('git', ['check-ref-format', '--branch', branchName], { ...options, timeout: 5000 });
    const args = operation === 'push' ? ['push', '--set-upstream'] : ['pull', '--ff-only'];
    const result = await execGitAsync('git', [...args, remoteName, branchName], { ...options, timeout: 120_000 });
    return result.stdout.trim();
  } catch (error: any) {
    throw new Error(String(error.stderr || error.stdout || error.message || 'Git command failed').trim().slice(0, 2000));
  } finally {
    activeRemotes.delete(key);
    invalidateGitReadCache();
  }
}

export function getGitFileHistory(root: string, file: string, limit = 20): CodingRepositoryActivity[] {
  const rawTarget = String(file || '');
  if (!rawTarget) return [];
  const target = normalizeGitPathspec(root, rawTarget);
  const safeLimit = Math.max(1, Math.min(50, Math.floor(Number(limit) || 20)));
  return runGit(root, ['log', `-${safeLimit}`, '--date=iso-strict', '--pretty=format:%H\t%h\t%an\t%ad\t%s', '--', target], 15000)
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [hash, shortHash, author, at, ...messageParts] = splitGitRecord(line);
      return {
        hash: String(hash || ''),
        shortHash: String(shortHash || ''),
        author: String(author || ''),
        at: String(at || ''),
        message: messageParts.join('\t').trim(),
      };
    })
    .filter((item) => item.hash && item.message);
}

export function gitCurrentStatus(root: string): { branch?: string; dirtyFiles: string[]; statusText: string } {
  return {
    branch: runGit(root, ['branch', '--show-current'], 5000) || undefined,
    dirtyFiles: getDirtyFiles(root),
    statusText: gitShortBranchText(root),
  };
}

export function getCodingRepositorySnapshot(rawRoot?: string): CodingRepositorySnapshot {
  const requestedRoot = resolveCodingRoot(rawRoot);
  const gitStartPath = resolveGitStartPath(requestedRoot);
  const gitRoot = runGit(gitStartPath, ['rev-parse', '--show-toplevel'], 5000);
  const root = path.resolve(gitRoot || gitStartPath);
  return projectRepository(root, gitRoot, gitStatusRaw(root), runGit);
}

export async function readContextRepository(rawRoot: string) {
  const start = resolveGitStartPath(resolveCodingRoot(rawRoot));
  const gitRoot = await readCachedGitAsync(start, ['rev-parse', '--show-toplevel']);
  const root = path.resolve(gitRoot || start);
  const reads = [['branch', '--show-current'], ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'], ['rev-list', '--count', '--all'], ['log', '-8', '--date=iso-strict', '--pretty=format:%H\t%h\t%an\t%ad\t%s']];
  const remote = gitRoot ? await readCachedGitAsync(root, ['remote']) : '';
  const remoteName = remote.split(/\r?\n/).map(s => s.trim()).find(Boolean);
  if (remoteName) reads.push(['remote', 'get-url', remoteName]);
  const values = new Map([['remote', remote]]);
  const [raw] = await Promise.all([gitRoot ? readCachedGitAsync(root, gitStatusArgs, 'raw') : '', ...reads.map(async args => {
    values.set(args.join('\0'), gitRoot ? await readCachedGitAsync(root, args) : '');
  })] as const);
  return { raw, repository: projectRepository(root, gitRoot, raw, (_root, args) => values.get(args.join('\0')) || '') };
}

function projectRepository(root: string, gitRoot: string, raw: string, runGit: (root: string, args: string[], timeout?: number) => string): CodingRepositorySnapshot {
  const name = path.basename(root) || 'Workspace';
  const status = parseGitStatusLines(raw);
  const statusText = gitRoot && !raw ? 'Git status unavailable' : gitShortBranchText(root, raw);
  const branch = runGit(root, ['branch', '--show-current'], 5000) || undefined;
  const remoteName = runGit(root, ['remote'], 5000).split(/\r?\n/).map((item) => item.trim()).find(Boolean) || undefined;
  const remote = remoteName ? normalizeGitRemote(runGit(root, ['remote', 'get-url', remoteName], 5000)) : {};
  const defaultBranch = runGit(root, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], 5000)
    .replace(/^origin\//, '') || undefined;
  const upstreamCounts = runGit(root, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'], 5000)
    .split(/\s+/)
    .map((value) => Number(value));
  const ahead = Number.isFinite(upstreamCounts[0]) ? Math.max(0, upstreamCounts[0]) : 0;
  const behind = Number.isFinite(upstreamCounts[1]) ? Math.max(0, upstreamCounts[1]) : 0;
  const commitCount = Number(runGit(root, ['rev-list', '--count', '--all'], 5000)) || 0;
  const commits = runGit(root, ['log', '-8', '--date=iso-strict', '--pretty=format:%H\t%h\t%an\t%ad\t%s'], 5000)
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [hashValue, shortHash, author, at, ...messageParts] = splitGitRecord(line);
      return {
        hash: String(hashValue || ''),
        shortHash: String(shortHash || ''),
        author: String(author || ''),
        at: String(at || ''),
        message: messageParts.join('\t').trim(),
      };
    })
    .filter((item) => item.hash && item.message);

  return {
    root,
    connected: Boolean(gitRoot),
    name,
    branch,
    defaultBranch,
    remoteName,
    ...remote,
    statusText,
    dirtyFiles: status.dirtyFiles,
    stagedFiles: status.stagedFiles,
    unstagedFiles: status.unstagedFiles,
    untrackedFiles: status.untrackedFiles,
    ahead,
    behind,
    commitCount,
    commits,
  };
}
