/**
 * A project that lives on another computer. Its chats use the same workspace
 * tools as any other chat; here those tools are carried out in the project's
 * real folder over there. A project without a computer never gets here.
 */
import fs from 'fs';
import path from 'path';
import { getConfig } from '../../config/config';
import { literalCommand } from '../process/literal-command';
import { normalizeWorkspacePatchsetArgs } from '../agents-runtime/wrapper-normalizers';
import { openToolWait } from '../chat/main-chat-execution-owner';
import { attachSessionToProject, createProject, findProjectBySessionId, listProjects, type Project, type ProjectPlace } from '../projects/project-store';
import type { ToolResult } from '../tool-builder';
import { evaluateHardToolDeny } from '../tool-deny-policy';
import { callerFor } from './caller';
import type { ComputerHome, Job } from './home';
import { ComputerError } from './protocol';
import { getComputerHome } from './runtime';
import { clipMiddle, ending, plain } from './tool';
import { computersEnabled } from './tool-def';

type Wanted = { tool: 'file'; action: string } | { tool: 'run'; action: string } | { tool: 'none' };
const file = (action: string): Wanted => ({ tool: 'file', action });
/** Older names of the same tools. Some models still call them directly. */
const OLDER: Record<string, Wanted> = {
  read_file: file('read'), read_files_batch: file('batch_read'), list_files: file('list'), list_directory: file('list'), file_tree: file('tree'), grep_file: file('grep'), grep_files: file('search'), search_files: file('search'),
  file_stats: file('stats'), path_exists: file('exists'), create_file: file('create'), write_file: file('write'), append_file: file('append'), find_replace: file('find_replace'), replace_lines: file('replace_lines'),
  insert_after: file('insert_after'), delete_lines: file('delete_lines'), delete_file: file('delete_file'), mkdir: file('mkdir'), move_file: file('move'), copy_file: file('copy'), move_directory: file('move_directory'), copy_directory: file('copy_directory'),
  apply_workspace_patchset: file('patchset'), apply_patch: file('apply_patch'), preview_patch: file('preview_patch'), git_status: file('status'), git_diff: file('diff'), show_diff: file('diff'), git_log: file('log'),
  run_command: { tool: 'run', action: 'run' },
  ...Object.fromEntries(['rename_file', 'validate_file', 'git_branch', 'git_commit', 'git_push', 'open_pr', 'snapshot_workspace', 'restore_snapshot', 'revert_last_tool_change', 'scan_secrets', 'scan_large_files', 'code_outline', 'get_symbols', 'go_to_definition', 'find_references'].map((name) => [name, { tool: 'none' } as Wanted])),
};
const RUNS = ['run', 'start', 'status', 'log', 'wait', 'kill', 'submit'];

function wantedFrom(name: string, args: any): Wanted | null {
  const action = String(args?.action || '').trim().toLowerCase();
  if (name === 'workspace_read' || name === 'workspace_edit') return file(action);
  if (name === 'workspace_run' || name === 'terminal') return { tool: 'run', action: action || 'run' };
  if (name === 'workspace_git') return ['status', 'diff', 'log'].includes(action) ? file(action) : { tool: 'none' };
  if (name === 'workspace_safety' || name === 'workspace_code_nav') return { tool: 'none' };
  return Object.prototype.hasOwnProperty.call(OLDER, name) ? OLDER[name] : null;
}

const same = (value: string): string => value.replace(/[\\/]+/g, '/').replace(/\/$/, '').toLowerCase();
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

/** Where the project of this chat lives, when that is another computer. */
export function placeOf(sessionId: string | undefined): ProjectPlace | null {
  try { return (sessionId && findProjectBySessionId(sessionId)?.place) || null; } catch { return null; }
}

/** Null when this call is not for the other computer. Otherwise it is carried out there, or fails: it never falls back to this computer. */
export async function executeInPlace(name: string, args: any, workspace: string, deps: any, sessionId: string | undefined): Promise<ToolResult | null> {
  const wanted = wantedFrom(name, args);
  const place = wanted ? placeOf(sessionId) : null;
  if (!wanted || !place) return null;
  const given = args && typeof args === 'object' ? args : {};
  const main = getConfig().getWorkspacePath() || workspace;
  const signal: AbortSignal | undefined = deps?.abortSignal?.signal;
  const wait = openToolWait(sessionId!, signal);
  let where = place.folder;
  const done = (result: string, error = false): ToolResult => ({ name, args, result, error, extra: { place: { computer: place.computer, folder: where } } });
  try {
    if (wanted.tool === 'none') throw new ComputerError('unsupported', 'This tool works only on the main computer, and this project lives on another one. Use workspace_run there, for example with git or the project\'s own tools.');
    if (wanted.tool === 'file' && !['move', 'copy'].includes(wanted.action) && named(given).length && named(given).every((item) => isHere(item, place, main))) return null;
    if (wanted.tool === 'run' && isHere(given.cwd, place, main)) return null;
    if (!computersEnabled()) throw new ComputerError('disabled', 'This project lives on another computer, and using other computers is turned off in Settings > Computers. Nothing was done here instead.');
    const home = await getComputerHome();
    if (wanted.tool === 'run') return await command(home, place, wanted.action, given, sessionId!, signal, done, (seconds) => wait.until(seconds * 1000), (folder) => { where = folder; });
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
  if (action === 'move') throw new ComputerError('bad_request', 'A file can be copied between the two computers, not moved.');
  const inMain = async (name: string): Promise<string> => {
    const real = await fs.promises.realpath(path.dirname(name)).catch(() => { throw new ComputerError('no_folder', `There is no folder ${path.dirname(name)} here.`); });
    if (!under(await fs.promises.realpath(main), real)) throw new ComputerError('outside', 'That path leads outside the workspace of this computer.');
    return path.join(real, path.basename(name));
  };
  if (from) {
    const source = await fs.promises.realpath(String(args.source)).catch(() => { throw new ComputerError('not_found', `There is no file ${args.source} here.`); });
    if (!under(await fs.promises.realpath(main), source)) throw new ComputerError('outside', 'That file is a link that leads outside the workspace.');
    const stat = await fs.promises.stat(source);
    if (!stat.isFile() || stat.size > 32 * 1024 * 1024) throw new ComputerError('too_large', 'Only one file of up to 32 MB can be copied this way.');
    return String((await step('put', { path: args.destination, data: (await fs.promises.readFile(source)).toString('base64'), overwrite: args.overwrite === true })).text);
  }
  const target = await inMain(String(args.destination));
  const { data } = await step('get', { path: args.source });
  await fs.promises.writeFile(target, Buffer.from(String(data), 'base64'), { flag: args.overwrite === true ? 'w' : 'wx' }).catch((error) => { throw error?.code === 'EEXIST' ? new ComputerError('exists', `${args.destination} already exists here.`) : error; });
  return `Copied ${args.source} from the project to ${target} on the main computer.`;
}

const finished = (job: Job): boolean => ['finished', 'unknown'].includes(job.state);

async function told(home: ComputerHome, job: Job): Promise<string> {
  const output = finished(job) && job.resultDir ? await fs.promises.readFile(path.join(job.resultDir, 'output.log'), 'utf8').catch(() => '') : home.liveOutput(job.id);
  const more = finished(job) ? '' : `\n[still running] Use workspace_run action "wait", "log" or "kill" with runId ${job.id}${job.interactive ? ', or "submit" to type into it' : ''}.`;
  return `On ${job.deviceName}: ${ending(job)}. run=${job.id} cwd=${job.place || job.source}\n${clipMiddle(plain(output), 24_000).trim() || '(no output)'}${more}`;
}

async function command(home: ComputerHome, place: ProjectPlace, action: string, args: any, sessionId: string, signal: AbortSignal | undefined, done: (result: string, error?: boolean) => ToolResult, until: (seconds: number) => void, at: (folder: string) => void): Promise<ToolResult | null> {
  if (!RUNS.includes(action)) throw new ComputerError('bad_action', `action must be one of: ${RUNS.join(', ')}.`);
  const failed = (job: Job): boolean => finished(job) && job.receipt?.state !== 'succeeded' && !job.stopRequested;
  const follow = async (job: Job, seconds: number): Promise<ToolResult> => {
    until(seconds);
    const now = await home.wait(job.id, seconds * 1000);
    return done(await told(home, now), failed(now));
  };
  const caller = callerFor(sessionId);
  if (action !== 'run' && action !== 'start') {
    const job = home.job(String(args.runId ?? args.process_id ?? args.id ?? ''));
    // A process on this computer, started before the chat joined this project or with a cwd here.
    if (!job) return null;
    if (job.chatId !== sessionId) throw new ComputerError('not_yours', 'That command belongs to another chat.');
    if (action === 'kill') { await home.cancel(job.id); return follow(job, 20); }
    if (action === 'wait') return follow(job, Math.min(1_800, Math.max(1, (Number(args.timeout_ms ?? args.timeoutMs) || 10_000) / 1000)));
    if (action === 'submit') {
      const text = `${String(args.data ?? '').replace(/\r\n/g, '\n')}\n`;
      const hard = evaluateHardToolDeny({ toolName: 'run_command', args: { command: text } } as any) as { denied: boolean; reason?: string };
      if (hard.denied) throw new ComputerError('not_allowed', hard.reason || 'This is not allowed.');
      const { from } = await home.sendInput({ caller, jobId: job.id, text, signal });
      until(5);
      return done(plain((await home.settledOutput(job.id, from, 5_000)).text).trim() || 'It has printed nothing since.');
    }
    return done(await told(home, job), failed(job));
  }
  if (args.elevated === true) throw new ComputerError('not_allowed', 'Administrator access is not available on another computer.');
  if (args.search?.text && !args.command) {
    const found = await home.inPlace({ caller, computer: place.computer, folder: place.folder, kind: 'file', params: { do: 'search', args: { pattern: args.search.text, regex: args.search.regex === true, path: args.search.directory || '.', glob: args.search.glob } }, what: `search ${String(args.search.text).slice(0, 200)}`, signal });
    return done(String(found.text ?? ''));
  }
  const windows = home.list().find((item) => item.id === place.computer)?.descriptor.platform === 'win32';
  const line = String(args.command || '').trim() || (args.program ? (windows ? literalCommand(args) : [args.program, ...(Array.isArray(args.argv) ? args.argv : [])].map((part) => `'${String(part).replace(/'/g, `'\\''`)}'`).join(' ')) : '');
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
  if (action === 'start') { until(5); await home.settledStart(job.id, 5_000); return done(await told(home, home.job(job.id)!), failed(home.job(job.id)!)); }
  const stop = (): void => { void home.cancel(job.id).catch(() => { /* already ended */ }); };
  signal?.addEventListener('abort', stop, { once: true });
  try { return await follow(job, Math.min(300, Math.max(1, (Number(args.yield_time_ms) || 30_000) / 1000))); } finally { signal?.removeEventListener('abort', stop); }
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

/** The project in that folder, made when there is none yet. */
export async function projectIn(computer: string, folder: string, sessionId: string, title = ''): Promise<Project> {
  const place = await checkedPlace(computer, folder, sessionId);
  return projectAt(place) || createProject(title || place.folder.split(/[\\/]/).filter(Boolean).pop() || 'Project', place);
}

export function putInProject(project: Project, sessionId: string): void {
  if (!attachSessionToProject(project.id, sessionId)) throw new ComputerError('not_found', `The project ${project.name} no longer exists.`);
}

export const projectsLivingOn = (ids: string[]): Project[] => listProjects().filter((project) => project.place && ids.includes(project.place.computer));
export const chatsLivingOn = (ids: string[]): Set<string> => new Set(projectsLivingOn(ids).flatMap((project) => project.sessions.map((session) => session.id)));

const looks = new Map<string, string>();
/** For the start of each turn of a chat that lives there. Short waits only: a computer that sleeps must not hold up a chat. */
export async function placeContext(sessionId: string): Promise<string> {
  const place = placeOf(sessionId);
  if (!place) return '';
  const main = getConfig().getWorkspacePath();
  if (!computersEnabled()) return `## Where this project lives\nIn ${place.folder} on another computer. Using other computers is turned off in Settings > Computers, so nothing can be read or done there now. Say so; do not do the work on this computer instead.`;
  const home = await getComputerHome();
  const device = home.list().find((item) => item.id === place.computer);
  if (!device) return `## Where this project lives\nIn ${place.folder} on a computer that was removed. Tell the user to add it again or to give the project another folder. Do not do the work on this computer instead.`;
  const key = `${place.computer}:${place.folder}`;
  const look = await home.lookQuietly(callerFor(sessionId), place.computer, place.folder).then((found) => {
    if (!found) return looks.get(key) || '';
    const text = [found.branch ? `Git branch: ${found.branch}` : '', ...found.rules.map((rule) => `## ${rule.name} (from that folder; follow it like Codex and Claude Code do)\n${rule.text}`)].filter(Boolean).join('\n\n');
    looks.set(key, text);
    return text;
  }).catch((error) => [`It could not be read just now: ${error instanceof Error ? error.message : String(error)}`, looks.get(key) || ''].filter(Boolean).join('\n\n'));
  return [
    `## Where this project lives\nOn ${device.name} (${device.descriptor.osVersion}, shell ${path.posix.basename(device.descriptor.shell)}), in ${place.folder}. ${device.name} is ${device.paused ? 'paused by the owner' : device.online ? 'online' : 'OFFLINE'} now.`,
    `workspace_read, workspace_edit, workspace_run and workspace_git status, diff and log work THERE, directly in that folder. Give paths relative to it, and write commands for that computer's shell. For other git work use workspace_run. Nothing of it is kept on this computer.`,
    `Full paths inside ${main} still mean this main computer, for attachments and your notes. workspace_edit action "copy" takes one file from one computer to the other when one of the two paths is such a full path; copy a picture here to show it to the user.`,
    `The browser and desktop tools show this main computer. For a page or the screen there use computer_screen, or computer_ops open_port with computer "${device.name}". Background agents and schedules work on this computer, so do work in that folder yourself.`,
    `When ${device.name} is offline, say so and stop. Never do its work here instead.`,
    look,
  ].filter(Boolean).join('\n');
}
