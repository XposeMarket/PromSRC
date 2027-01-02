import { assertWritable } from './ownership-fence';
/**
 * Chats that work on another computer: those of a project that lives there, and
 * those the owner started there without one. They use the same workspace tools as
 * any other chat; here those tools are carried out in the real folder over there.
 */
import fs from 'fs';
import path from 'path';
import { getConfig } from '../../config/config';
import { normalizeWorkspacePatchsetArgs } from '../agents-runtime/wrapper-normalizers';
import { openToolWait } from '../chat/main-chat-execution-owner';
import { attachSessionToProject, createProject, findProjectBySessionId, listProjects, type Project, type ProjectPlace } from '../projects/project-store';
import type { ToolResult } from '../tool-builder';
import { evaluateHardToolDeny } from '../tool-deny-policy';
import { callerFor } from './caller';
import type { ComputerHome, Job } from './home';
import { realPlace } from './place-files';
import { ComputerError } from './protocol';
import { secretName } from './snapshot';
import { getComputerHome } from './runtime';
import { cancelProcessExitWakes, wakeChatOnProcessExit } from '../process/exit-wake';
import { clipMiddle, ending, observeRemoteCommand, plain } from './tool';
import { computersEnabled } from './tool-def';
import { getSessionComputer, getSessionExternalAgent, sessionsWithComputer, setSessionComputer } from '../session';

type Wanted = { tool: 'file'; action: string } | { tool: 'run'; action: string } | { tool: 'none' };
const file = (action: string): Wanted => ({ tool: 'file', action });
/** Older names of the same tools. Some models still call them directly. */
const OLDER: Record<string, Wanted> = {
  read_file: file('read'), read_files_batch: file('batch_read'), list_files: file('list'), list_directory: file('list'), file_tree: file('tree'), grep_file: file('grep'), grep_files: file('search'), search_files: file('search'),
  file_stats: file('stats'), path_exists: file('exists'), create_file: file('create'), write_file: file('write'), append_file: file('append'), find_replace: file('find_replace'), replace_lines: file('replace_lines'),
  insert_after: file('insert_after'), delete_lines: file('delete_lines'), delete_file: file('delete_file'), mkdir: file('mkdir'), move_file: file('move'), copy_file: file('copy'), move_directory: file('move_directory'), copy_directory: file('copy_directory'),
  apply_workspace_patchset: file('patchset'), apply_patch: file('apply_patch'), preview_patch: file('preview_patch'), git_status: file('status'), git_diff: file('diff'), show_diff: file('diff'), git_log: file('log'),
  run_command: { tool: 'run', action: 'run' }, start_process: { tool: 'run', action: 'start' }, start_dev_server: { tool: 'run', action: 'start' },
  process_status: { tool: 'run', action: 'status' }, process_log: { tool: 'run', action: 'log' }, process_wait: { tool: 'run', action: 'wait' }, process_kill: { tool: 'run', action: 'kill' }, process_submit: { tool: 'run', action: 'submit' }, read_process_output: { tool: 'run', action: 'log' }, stop_process: { tool: 'run', action: 'kill' },
  ...Object.fromEntries(['run_tests', 'run_formatter', 'run_linter', 'run_typecheck', 'format_changed_files', 'revert_own_patch', 'inspect_console', 'run_accessibility_check', 'clone_repo', 'rename_file', 'validate_file', 'git_branch', 'git_commit', 'git_push', 'open_pr', 'snapshot_workspace', 'restore_snapshot', 'revert_last_tool_change', 'scan_secrets', 'scan_large_files', 'code_outline', 'get_symbols', 'go_to_definition', 'find_references'].map((name) => [name, { tool: 'none' } as Wanted])),
};
const READS = ['read', 'batch_read', 'exists', 'stats', 'list', 'list_files', 'tree', 'grep', 'search'];
const EDITS = ['create', 'write', 'append', 'find_replace', 'replace_lines', 'insert_after', 'delete_lines', 'delete_file', 'patchset', 'apply_patch', 'preview_patch', 'mkdir', 'move', 'copy', 'move_directory', 'copy_directory'];
const RUNS = ['run', 'start', 'status', 'log', 'wait', 'kill', 'submit'];

function wantedFrom(name: string, args: any): Wanted | null {
  const action = String(args?.action || '').trim().toLowerCase();
  if (name === 'workspace_read' || name === 'workspace_edit') return (name === 'workspace_read' ? READS : EDITS).includes(action) ? file(action) : { tool: 'none' };
  if (name === 'workspace_run' || name === 'terminal') return { tool: 'run', action: action || 'run' };
  if (name === 'workspace_git') return ['status', 'diff', 'log'].includes(action) ? file(action) : { tool: 'none' };
  if (name === 'workspace_safety' || name === 'workspace_code_nav') return { tool: 'none' };
  return Object.prototype.hasOwnProperty.call(OLDER, name) ? OLDER[name] : null;
}

/** One spelling of a full path. Case only means nothing in a Windows path; there is no telling for others, so there it counts. */
const same = (value: string): string => { const plain = value.replace(/[\\/]+/g, '/').replace(/\/$/, ''); return /^[a-z]:|^[\\/]{2}/i.test(value) ? plain.toLowerCase() : plain; };
const under = (dir: string, name: string): boolean => same(name) === same(dir) || same(name).startsWith(`${same(dir)}/`);
/** A full path in this computer's workspace, such as an attachment or the project notes. When the project has the same path there, the project counts. */
const isHere = (name: unknown, place: ProjectPlace, workspace: string): boolean => {
  const value = String(name ?? '').trim();
  return path.isAbsolute(value) && under(workspace, path.normalize(value)) && !under(place.folder, value);
};

function named(args: any): string[] {
  const from = (item: any): unknown[] => (typeof item === 'string' ? [item] : item ? [item.filename, item.path, item.file, item.name] : []);
  return [args.path, args.filename, args.file, args.directory, ...(Array.isArray(args.paths) ? args.paths : []), ...(Array.isArray(args.files) ? args.files.flatMap(from) : []), ...(Array.isArray(args.edits) ? args.edits.flatMap(from) : [])]
    .filter((item): item is string => typeof item === 'string' && Boolean(item.trim()));
}

/** Where this chat works, when that is another computer. A project it is in decides; without one, where it was started. */
export function placeOf(sessionId: string | undefined): ProjectPlace | null {
  if (!sessionId) return null;
  try {
    const project = findProjectBySessionId(sessionId);
    if (project) return project.place || null;
    const computer = getSessionComputer(sessionId);
    return computer ? { computer: computer.id, folder: computer.folder } : null;
  } catch { return null; }
}

/** Where a new chat without a project works on that computer. One that is off starts none. */
export async function chatPlace(computer: string): Promise<ProjectPlace> {
  if (!computersEnabled()) throw new ComputerError('disabled', 'Using other computers is turned off in Settings > Computers.');
  const home = await getComputerHome();
  const device = home.find(computer);
  if (device.paused) throw new ComputerError('paused', `${device.name} is paused. Resume it in Settings > Computers, or choose another computer.`);
  if (!home.list().some((item) => item.id === device.id && item.online)) throw new ComputerError('offline', `${device.name} is offline. Turn it on, or choose another computer.`);
  if (!device.descriptor.chats) throw new ComputerError('old_program', `${device.name} runs an older version of the Prometheus program. It updates itself when it is online and not busy. Try again in a few minutes.`);
  return { computer: device.id, folder: device.descriptor.chats };
}

/** Null when this call is not for the other computer. Otherwise it is carried out there, or fails: it never falls back to this computer. */
export async function executeInPlace(name: string, args: any, workspace: string, deps: any, sessionId: string | undefined): Promise<ToolResult | null> {
  if (sessionId) assertWritable('chat', sessionId);
  let wanted = wantedFrom(name, args);
  const place = wanted ? placeOf(sessionId) : null;
  if (!wanted || !place) return null;
  const given = args && typeof args === 'object' ? { ...args } : {};
  const main = getConfig().getWorkspacePath() || workspace;
  const signal: AbortSignal | undefined = deps?.abortSignal?.signal;
  const wait = openToolWait(sessionId!, signal);
  let where = place.folder;
  const done = (result: string, error = false): ToolResult => ({ name, args, result, error, extra: { place: { computer: place.computer, folder: where } } });
  try {
    if (wanted.tool === 'none') throw new ComputerError('unsupported', `${name}${given.action ? ` with action "${String(given.action).slice(0, 40)}"` : ''} does not work in a project that lives on another computer, and nothing was done here instead. Use workspace_read, workspace_edit, or workspace_run with git and the project's own tools.`);
    const only = wanted.tool === 'file' && (given.dry_run === true || given.check === true);
    if (only && !['apply_patch', 'preview_patch', 'move', 'copy', 'move_directory', 'copy_directory'].includes(wanted.action)) throw new ComputerError('bad_request', `No files changed: ${wanted.action} has no dry run. Use preview_patch with a unified diff.`);
    if (only && wanted.action === 'apply_patch') wanted = { tool: 'file', action: 'preview_patch' };
    if (only) given.dry_run = true;
    if (wanted.tool === 'file' && !['move', 'copy'].includes(wanted.action) && named(given).length && named(given).every((item) => isHere(item, place, main))) return null;
    if (wanted.tool === 'run' && isHere(given.cwd, place, main)) return null;
    if (!computersEnabled()) throw new ComputerError('disabled', 'This project lives on another computer, and using other computers is turned off in Settings > Computers. Nothing was done here instead.');
    const home = await getComputerHome();
    if (wanted.tool === 'run') return await command(home, place, wanted.action, given, sessionId!, deps, name, done, (seconds) => wait.until(seconds * 1000), (folder) => { where = folder; });
    const caller = callerFor(sessionId!);
    const step = (action: string, params: object): Promise<any> => home.inPlace({ caller, computer: place.computer, folder: place.folder, kind: 'file', params: { do: action, args: params }, what: `${action} ${String(named(params)[0] || '')}`.trim(), signal });
    if (wanted.action === 'copy' || wanted.action === 'move') {
      const between = await carry(wanted.action, given, place, main, step);
      if (between) return done(between);
    }
    const params = wanted.action === 'patchset' ? normalizeWorkspacePatchsetArgs(given) : given;
    return done(String((await step(wanted.action, params)).text ?? ''));
  } catch (error) {
    return done(`${name} on the other computer failed${error instanceof ComputerError ? ` (${error.code})` : ''}: ${error instanceof Error ? error.message : String(error)}`, true);
  } finally { wait.close(); }
}

/** One file from this computer into the project there, or back. */
async function carry(action: string, args: any, place: ProjectPlace, main: string, step: (action: string, params: object) => Promise<any>): Promise<string> {
  const [from, to] = [isHere(args.source, place, main), isHere(args.destination, place, main)];
  if (!from && !to) return '';
  if (from && to) throw new ComputerError('bad_request', 'Both are on the main computer. Use a command with cwd there.');
  if ([args.source, args.destination].some((name) => String(name).split(/[\\/]/).some(secretName))) throw new ComputerError('secret', 'That file may hold secrets, so it does not go from one computer to the other.');
  if (args.dry_run === true) return 'Nothing was changed. This would copy one file from one computer to the other.';
  if (action === 'move') throw new ComputerError('bad_request', 'A file can be copied between the two computers, not moved.');
  /** The real folder a file goes in. It may still be missing: it is made last, so a copy that fails leaves nothing behind. */
  const folderInMain = async (name: string): Promise<string> => {
    const real = await realPlace(path.dirname(name));
    if (!under(await fs.promises.realpath(main), real)) throw new ComputerError('outside', 'That path leads outside the workspace of this computer.');
    if (args.create_dirs === false && !await fs.promises.stat(real).catch(() => null)) throw new ComputerError('no_folder', `There is no folder ${path.dirname(name)} here.`);
    return real;
  };
  if (from) {
    const source = await fs.promises.realpath(String(args.source)).catch(() => { throw new ComputerError('not_found', `There is no file ${args.source} here.`); });
    if (!under(await fs.promises.realpath(main), source)) throw new ComputerError('outside', 'That file is a link that leads outside the workspace.');
    if (secretName(path.basename(source))) throw new ComputerError('secret', 'That file may hold secrets, so it does not go to the other computer.');
    const stat = await fs.promises.stat(source);
    if (!stat.isFile() || stat.size > 32 * 1024 * 1024) throw new ComputerError('too_large', 'Only one file of up to 32 MB can be copied this way.');
    return String((await step('put', { path: args.destination, data: (await fs.promises.readFile(source)).toString('base64'), overwrite: args.overwrite === true })).text);
  }
  const folder = await folderInMain(String(args.destination));
  const target = path.join(folder, path.basename(String(args.destination)));
  const { data } = await step('get', { path: args.source });
  const made = args.create_dirs === false ? undefined : await fs.promises.mkdir(folder, { recursive: true });
  try {
    // It can be gone, or a link, since the file was asked for.
    const now = await fs.promises.realpath(folder).catch(() => { throw new ComputerError('no_folder', `There is no folder ${folder} here.`); });
    if (now !== folder) throw new ComputerError('outside', 'That folder changed while the file was copied. Nothing was written.');
    await fs.promises.writeFile(target, Buffer.from(String(data), 'base64'), { flag: args.overwrite === true ? 'w' : 'wx' }).catch((error) => { throw error?.code === 'EEXIST' ? new ComputerError('exists', `${args.destination} already exists here.`) : error; });
  } catch (error) {
    // Only the folders made for it, and only while they are empty.
    for (let dir = folder; made && under(made, dir); dir = path.dirname(dir)) if (!await fs.promises.rmdir(dir).then(() => true, () => false)) break;
    throw error;
  }
  return `Copied ${args.source} from the project to ${target} on the main computer.`;
}

/** A program and its arguments as one line that shell passes on unchanged. */
function exactly(parts: string[], windows: boolean): string {
  if (!windows) return parts.map((part) => `'${part.replace(/'/g, `'\\''`)}'`).join(' ');
  // Windows PowerShell puts quotes around an argument with spaces, but does not protect the quotes in it, and drops an empty one.
  const word = (part: string): string => { const safe = part.replace(/(\\*)"/g, '$1$1\\"'); return part === '' ? '""' : /\s/.test(part) ? safe.replace(/(\\+)$/, '$1$1') : safe; };
  return `& ${parts.map((part, i) => `'${(i ? word(part) : part).replace(/['\u2018-\u201b]/g, '$&$&')}'`).join(' ')}`;
}

const finished = (job: Job): boolean => ['finished', 'unknown'].includes(job.state);

async function told(home: ComputerHome, job: Job): Promise<string> {
  const output = finished(job) && job.resultDir ? await fs.promises.readFile(path.join(job.resultDir, 'output.log'), 'utf8').catch(() => '') : home.liveOutput(job.id);
  const more = finished(job) ? '' : `\n[still running] Use workspace_run action "wait", "log" or "kill" with runId ${job.id}${job.interactive ? ', or "submit" to type into it' : ''}.`;
  return `On ${job.deviceName}: ${ending(job).replace(/\.$/, '')}. run=${job.id} cwd=${job.place || job.source}\n${clipMiddle(plain(output), 24_000).trim() || '(no output)'}${more}`;
}

async function command(home: ComputerHome, place: ProjectPlace, action: string, args: any, sessionId: string, deps: any, name: string, done: (result: string, error?: boolean) => ToolResult, until: (seconds: number) => void, at: (folder: string) => void): Promise<ToolResult | null> {
  if (!RUNS.includes(action)) throw new ComputerError('bad_action', `action must be one of: ${RUNS.join(', ')}.`);
  const failed = (job: Job): boolean => finished(job) && job.receipt?.state !== 'succeeded' && !job.stopRequested;
  const signal: AbortSignal | undefined = deps?.abortSignal?.signal;
  const wake = args.wake_on_exit === true || args.wakeOnExit === true;
  const follow = async (job: Job, seconds: number): Promise<ToolResult> => {
    const key = `remote:${job.id}`;
    let note = '';
    let kind;
    const explicit = wake && (action === 'start' || action === 'wait');
    const automatic = caller.kind === 'chat' && !job.interactive && !job.stopRequested
      && (action === 'run' || action === 'wait') && seconds >= 10
      && args.wake_on_exit !== false && args.wakeOnExit !== false && !args.yield_on_output;
    if (!explicit && seconds > 0) {
      const budget = automatic ? Math.min(seconds, 15) : seconds;
      until(budget);
      kind = await observeRemoteCommand(home, sessionId, job, budget * 1000, deps, name);
      if (kind === 'interrupted') note = 'New message: stopped waiting. Do not start the command again.';
      if (kind === 'cancelled') note = 'Stopped waiting.';
    }
    if (!finished(job) && !signal?.aborted && (explicit || (automatic && kind === 'deadline'))) {
      try {
        const { timer, created } = wakeChatOnProcessExit(sessionId, key);
        if (created) deps?.broadcastWS?.({ type: 'timer_created', timer, sessionId });
        note = `This chat will wake when ${job.id} finishes (timer ${timer.id}). If nothing else remains, end your turn now.`;
      } catch (error: any) {
        return done(`${await told(home, job)}\nWake was not armed: ${error.message}`, true);
      }
    }
    if (finished(job) || action === 'kill') {
      cancelProcessExitWakes(key, sessionId);
      note = '';
    }
    const result = done([await told(home, job), note].filter(Boolean).join('\n'), failed(job) || kind === 'cancelled');
    return { ...result, extra: { ...result.extra, runId: job.id, stillRunning: !finished(job), ...(job.state === 'finished' ? { terminal: { runId: job.id, completed: true, state: 'exited' } } : {}), interrupted: kind === 'interrupted', cancelled: kind === 'cancelled' } };
  };
  const caller = callerFor(sessionId);
  if (action !== 'run' && action !== 'start') {
    const job = home.job(String(args.runId ?? args.process_id ?? args.id ?? ''));
    // A process on this computer, started before the chat joined this project or with a cwd here.
    if (!job) return null;
    if (job.chatId !== sessionId) throw new ComputerError('not_yours', 'That command belongs to another chat.');
    if (action === 'kill') {
      cancelProcessExitWakes(`remote:${job.id}`, sessionId);
      await home.cancel(job.id);
      return follow(job, 20);
    }
    if (action === 'wait') return follow(job, Math.min(1_800, Math.max(1, (Number(args.timeout_ms ?? args.timeoutMs) || 10_000) / 1000)));
    if (action === 'submit') {
      const text = `${String(args.data ?? '').replace(/\r\n/g, '\n')}\n`;
      const hard = evaluateHardToolDeny({ toolName: 'run_command', args: { command: text } } as any) as { denied: boolean; reason?: string };
      if (hard.denied) throw new ComputerError('not_allowed', hard.reason || 'This is not allowed.');
      const { from } = await home.sendInput({ caller, jobId: job.id, text, signal });
      until(5);
      return done(plain((await home.settledOutput(job.id, from, 5_000)).text).trim() || 'It has printed nothing since.');
    }
    return follow(job, 0);
  }
  if (args.elevated === true) throw new ComputerError('not_allowed', 'Administrator access is not available on another computer.');
  if (args.search?.text && !args.command) {
    const found = await home.inPlace({ caller, computer: place.computer, folder: place.folder, kind: 'file', params: { do: 'search', args: { pattern: args.search.text, regex: args.search.regex === true, path: args.search.directory || '.', glob: args.search.glob } }, what: `search ${String(args.search.text).slice(0, 200)}`, signal });
    return done(String(found.text ?? ''));
  }
  const windows = home.list().find((item) => item.id === place.computer)?.descriptor.platform === 'win32';
  const line = String(args.command || '').trim() || (args.program ? exactly([args.program, ...(Array.isArray(args.argv) ? args.argv : [])].map(String), windows) : '');
  if (!line) throw new ComputerError('bad_request', 'command is required.');
  const hard = evaluateHardToolDeny({ toolName: 'run_command', args: { command: line } } as any) as { denied: boolean; reason?: string };
  if (hard.denied) throw new ComputerError('not_allowed', hard.reason || 'This command is not allowed.');
  // Its own kind of path, whatever this computer uses.
  const ways = windows ? path.win32 : path.posix;
  const folder = args.cwd ? ways.resolve(place.folder, String(args.cwd)) : place.folder;
  at(folder);
  const minutes = (Number(args.timeout_ms ?? args.timeoutMs) || 0) / 60_000;
  const job = await home.submit({
    chatId: sessionId, caller, computer: place.computer, command: line, purpose: args.title === undefined ? undefined : String(args.title), place: folder, sourceLabel: folder,
    maxMinutes: Math.min(240, minutes || (action === 'start' ? 240 : 30)), light: true, interactive: args.stdin === true || args.pty === true, signal,
    // Several at once are normal here. One that finds no room waits a little instead of failing.
    waitMs: 60_000,
  });
  // Stopping the turn stops what it started, as on this computer, also after this call has returned.
  const stop = (): void => {
    void home.cancel(job.id).catch(() => { /* already ended */ });
    cancelProcessExitWakes(`remote:${job.id}`, sessionId);
  };
  if (signal?.aborted) stop();
  else if (signal) { signal.addEventListener('abort', stop, { once: true }); void home.wait(job.id, 241 * 60_000).finally(() => signal.removeEventListener('abort', stop)).catch(() => { /* it is reported where it was asked */ }); }
  if (action === 'start' && wake) return follow(job, 0);
  if (action === 'start') { until(5); await home.settledStart(job.id, 5_000); return done(await told(home, home.job(job.id)!), failed(home.job(job.id)!)); }
  return follow(job, Math.min(300, Math.max(1, (Number(args.yield_time_ms) || 30_000) / 1000)));
}

// ---- which project, which chats --------------------------------------------

const sameFolder = (a: string, b: string): boolean => same(a) === same(b);
export const projectAt = (place: ProjectPlace): Project | null => listProjects().find((project) => project.place?.computer === place.computer && sameFolder(project.place.folder, place.folder)) || null;

/** Checks a folder over there and gives it its real name. With a chat, the owner may be asked first; without one, the owner is choosing. */
export async function checkedPlace(computer: string, folder: string, sessionId?: string, signal?: AbortSignal): Promise<ProjectPlace> {
  if (!computersEnabled()) throw new ComputerError('disabled', 'Using other computers is turned off.');
  const home = await getComputerHome();
  const device = home.find(computer);
  const look = sessionId ? await home.inPlace({ caller: callerFor(sessionId), computer: device.id, folder, kind: 'look', what: `Open the project folder ${folder}`, signal }) : await home.checkPlace(device.id, folder);
  return { computer: device.id, folder: String(look.folder) };
}

/** A new empty folder over there, named after the project it is for. */
export async function newPlace(computer: string, name: string): Promise<ProjectPlace> {
  if (!computersEnabled()) throw new ComputerError('disabled', 'Using other computers is turned off.');
  const home = await getComputerHome();
  const device = home.find(computer);
  const called = name.replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '-').slice(0, 60).replace(/^[. ]+|[. ]+$/g, '') || 'project';
  const folder = await home.makePlace(device.id, `~/prometheus-projects/${called}`);
  // Its folder was renamed or removed there, but the project still means this one.
  const there = projectsLivingOn([device.id]).find((project) => project.place!.folder.toLowerCase() === folder.toLowerCase());
  if (there) throw new ComputerError('exists', `The project ${there.name} already has the folder ${folder}. Use another name.`);
  return { computer: device.id, folder };
}

export async function refusedTurn(sessionId: string, asked?: string): Promise<{ code: string; error: string } | null> {
  const agent = getSessionExternalAgent(sessionId)?.agentId || asked;
  if (agent && agent !== 'prometheus' && placeOf(sessionId)) return { code: 'agent_not_there', error: 'Other agents, such as Codex, work only on the main computer. Start a chat with Prometheus for work on this one, or take this chat out of the project.' };
  return null;
}

/** A side chat or a copy of a chat works where that one works. */
export function workLike(sessionId: string, source: string): void {
  const place = placeOf(source);
  if (place && !findProjectBySessionId(sessionId) && !getSessionComputer(sessionId)) setSessionComputer(sessionId, { id: place.computer, folder: place.folder });
}

/** The project in that folder, made when there is none yet. */
export async function projectIn(computer: string, folder: string, sessionId: string, title = ''): Promise<Project> {
  const place = await checkedPlace(computer, folder, sessionId);
  return projectAt(place) || createProject(title || place.folder.split(/[\\/]/).filter(Boolean).pop() || 'Project', place);
}

/**
 * Before a chat hands work to one that lives on another computer: the chat that asks
 * must be allowed there itself, or the owner is asked now, in that chat. So a messenger
 * chat or a schedule cannot borrow what the owner's own chats may do.
 */
export async function mayHandOver(actor: string, place: ProjectPlace | null | undefined, signal?: AbortSignal): Promise<void> {
  if (!place) return;
  const home = computersEnabled() ? await getComputerHome() : null;
  if (home?.mayChat(callerFor(actor), place.computer)) return;
  await checkedPlace(place.computer, place.folder, actor, signal);
}

export function putInProject(project: Project, sessionId: string): void {
  if (!attachSessionToProject(project.id, sessionId)) throw new ComputerError('not_found', `The project ${project.name} no longer exists.`);
}

export const projectsLivingOn = (ids: string[]): Project[] => listProjects().filter((project) => project.place && ids.includes(project.place.computer));
export const chatsLivingOn = (ids: string[]): Set<string> => new Set([
  ...projectsLivingOn(ids).flatMap((project) => project.sessions.map((session) => session.id)),
  ...sessionsWithComputer().map((summary) => summary.id).filter((id) => { const place = placeOf(id); return Boolean(place && ids.includes(place.computer)); }),
]);

const looks = new Map<string, string>();
/** For the start of each turn of a chat that lives there. Short waits only: a computer that sleeps must not hold up a chat. */
export async function placeContext(sessionId: string): Promise<string> {
  const place = placeOf(sessionId);
  if (!place) return '';
  const main = getConfig().getWorkspacePath();
  const project = findProjectBySessionId(sessionId);
  const title = project ? 'Where this project lives' : 'Where this chat works';
  if (!computersEnabled()) return `## ${title}\nIn ${place.folder} on another computer. Using other computers is turned off in Settings > Computers, so nothing can be read or done there now. Say so; do not do the work on this computer instead.`;
  const home = await getComputerHome();
  const device = home.list().find((item) => item.id === place.computer);
  if (!device) return `## ${title}\nIn ${place.folder} on a computer that was removed. Tell the user to add it again${project ? ' or to give the project another folder' : ''}. Do not do the work on this computer instead.`;
  const key = `${place.computer}:${place.folder}`;
  const caller = callerFor(sessionId);
  // What was read there before is only for a chat that may read there now.
  const known = (): string => (home.mayChat(caller, place.computer) ? looks.get(key) || '' : '');
  const look = await home.lookQuietly(caller, place.computer, place.folder).then((found) => {
    if (!found) return known();
    const text = [found.branch ? `Git branch: ${found.branch}` : '', ...found.rules.map((rule) => `## ${rule.name} (from that folder; follow it like Codex and Claude Code do)\n${rule.text}`)].filter(Boolean).join('\n\n');
    looks.set(key, text);
    return text;
  }).catch((error) => [`It could not be read just now: ${error instanceof Error ? error.message : String(error)}`, known()].filter(Boolean).join('\n\n'));
  return [
    `## ${title}\nOn ${device.name} (${device.descriptor.osVersion}, shell ${path.posix.basename(device.descriptor.shell)}), in ${place.folder}. ${device.name} is ${device.paused ? 'paused by the owner' : device.online ? 'online' : 'OFFLINE'} now.`,
    `workspace_read, workspace_edit, workspace_run and workspace_git status, diff and log work THERE, directly in that folder. Give paths relative to it, and write commands for that computer's shell. For other git work use workspace_run. Nothing of it is kept on this computer.`,
    project ? '' : `The user started this chat on ${device.name}, without a project, so "this computer", "my Downloads" and the like mean ${device.name}. That folder is only for what such chats make. File tools stay inside it; look at anything else there, such as the user's own folders, with workspace_run and full paths or cwd. For lasting work in one folder, suggest a project there (prometheus_thread_ops create_project with computer and workspace, then move_to_project).`,
    `Full paths inside ${main} still mean this main computer, for attachments and your notes. workspace_edit action "copy" takes one file from one computer to the other when one of the two paths is such a full path; copy a picture here to show it to the user.`,
    `The browser and desktop tools show this main computer. For a page or the screen there use computer_screen, or computer_ops open_port with computer "${device.name}". Background agents and schedules work on this computer, so do work in that folder yourself.`,
    `When ${device.name} is offline, say so and stop. Never do its work here instead.`,
    look,
  ].filter(Boolean).join('\n');
}
