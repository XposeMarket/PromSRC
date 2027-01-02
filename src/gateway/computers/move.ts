/**
 * Moves a project to another computer, or back, so that its work goes on there.
 * The files, the Git history, unfinished changes and all chats go along. The
 * folder it leaves stays as it was, and is brought up to date when it comes back.
 *
 * The project is only called moved when a last look at both folders finds the same
 * in them. Until then nothing is different.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { getConfig } from '../../config/config';
import { noteToolProgress } from '../chat/main-chat-execution-owner';
import { listLiveRuntimes } from '../live-runtime-registry';
import { closeRecallIndex } from '../memory-index/recall-index';
import { getProcessSupervisor } from '../process/supervisor';
import { createProject, findProjectByFolder, findProjectBySessionId, getProject, listProjects, resolveAllowedProjectDirectory, updateProject, usableProjectFolder, type Project, type ProjectCopy } from '../projects/project-store';
import { getSessionExternalAgent } from '../session';
import { megabytes, type ComputerHome } from './home';
import { sameSpot, takeMoveLock, within, type MoveLock, type Spot } from './move-lock';
import { realPlace } from './place-files';
import { HashCache, type Index, type Left } from './project-index';
import { OTHER_FOLDER, haveOf, holds, pack, survey, toWire, unpack, type Have, type WireState } from './project-move';
import { bringBack, copyToComputer, type OnConflict, type Wire } from './project-sync';
import { ComputerError, sha256 } from './protocol';
import type { Caller } from './workflows';

const LONG_MS = 60 * 60_000;
/** While the project is written to all the time, it cannot be moved whole. */
const ROUNDS = 3;

type Side = {
  survey: () => Promise<{ folder: string; state: WireState | null }>;
  /** Puts what the other side misses into this folder on Home. */
  pack: (have: Have, seal: string, into: string) => Promise<void>;
  unpack: (from: string, expect: string | null) => Promise<{ kept: string }>;
};
export type MoveInput = { caller: Caller; sessionId: string; computer: string; project: string; folder: string; toFolder: string; exclude?: string[]; onConflict?: OnConflict; signal?: AbortSignal;
  /** Where the project was when the owner saw what would go. Elsewhere now: nothing is moved. */
  source?: Spot;
  /** Says what it is doing, for a page that waits. */
  step?: (text: string) => void };

const some = (names: string[], most: number): string => `${names.slice(0, most).join(', ')}${names.length > most ? ` and ${names.length - most} more` : ''}`;
const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`;
const lastName = (folder: string): string => folder.split(/[\\/]/).filter(Boolean).pop() || 'project';

const homeOf = (project: Project): Spot | null => project.place || (project.workspacePath ? { computer: '', folder: project.workspacePath } : null);

/** The other project a folder belongs to: it lives there, or left an older copy there. */
function claimed(spot: Spot, except?: string): { project: Project; how: 'lives' | 'left' | 'inside' } | null {
  let other: { project: Project; how: 'left' | 'inside' } | null = null;
  for (const project of listProjects()) {
    if (project.id === except) continue;
    const at = homeOf(project);
    if (at && sameSpot(at, spot)) return { project, how: 'lives' };
    if (project.copies?.some((copy) => copy.digest && sameSpot(copy, spot))) other = { project, how: 'left' };
    // Its folder would go away with the one around it.
    else if (at && within(spot, at)) other ||= { project, how: 'inside' };
  }
  return other;
}
function mustBeFree(to: Spot, except: string | undefined, name: string): void {
  const other = claimed(to, except);
  if (!other) return;
  const how = { lives: 'belongs to the project', left: 'is an older copy of the project', inside: 'has a folder in it where another project lives:' }[other.how];
  throw new ComputerError('taken', `The folder ${to.folder} on ${name} ${how} ${other.project.name}. The project was not moved. ${other.how === 'inside' ? 'Move that project or give it another folder first.' : 'Choose another one with "to_folder".'}`);
}

/** The folder a chat works in on this computer, now. A project it is in can have moved since the turn began. */
export function workspaceNow(sessionId: string): string {
  return findProjectBySessionId(sessionId)?.workspacePath || getConfig().getWorkspacePath();
}

/** What a project is called, by its id, name or folder. Null for a folder that is no project yet. */
function wantedProject(input: MoveInput, workspace: string): { project: Project | null; folder: string } {
  const { project: wanted, sessionId } = input;
  // A folder it left long ago still says which project is meant.
  const byFolder = (folder: string): { project: Project | null; folder: string } => {
    const other = claimed({ computer: '', folder });
    return other && other.how !== 'inside' ? { project: other.project, folder: '' } : { project: null, folder };
  };
  const given = input.folder ? resolveAllowedProjectDirectory(path.resolve(workspace, input.folder)) : '';
  if (!wanted) {
    const own = findProjectBySessionId(sessionId);
    if (own || !given) { if (own) return { project: own, folder: given }; throw new ComputerError('no_project', 'This chat is in no project. Name the project, or its folder, in "project".'); }
    return byFolder(given);
  }
  const all = listProjects();
  const byId = all.find((project) => project.id === wanted);
  const named = byId ? [byId] : all.filter((project) => project.name.trim().toLowerCase() === wanted.toLowerCase());
  if (named.length > 1) throw new ComputerError('several', `More than one project is called "${wanted}". Use an id: ${named.map((project) => project.id).join(', ')}.`);
  if (named.length) return { project: named[0], folder: given };
  const folder = path.resolve(workspace, wanted);
  if (!fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) throw new ComputerError('no_project', `There is no project or folder called "${wanted}". Projects: ${some(all.map((project) => project.name), 20) || 'none yet'}.`);
  return byFolder(resolveAllowedProjectDirectory(folder));
}

/** Work that goes on in the folder while it is moved would be split over two computers. */
function mustBeQuiet(home: ComputerHome, project: Project | null, spots: Spot[], sessionId: string): void {
  const chats = new Map((project?.sessions || []).map((session) => [session.id, session.title]));
  const busy = listLiveRuntimes().filter((run) => run.sessionId && run.sessionId !== sessionId && chats.has(run.sessionId) && (run.status || 'running') === 'running');
  if (busy.length) throw new ComputerError('busy', `Another chat of this project is working now: ${some([...new Set(busy.map((run) => `"${chats.get(run.sessionId!)}"`))], 5)}. Wait until it is done, or stop it, then move the project.`);
  for (const spot of spots) {
    const running = spot.computer
      ? (home.list().find((device) => device.id === spot.computer)?.running || []).filter((job) => job.place && within(spot, { computer: spot.computer, folder: job.place })).map((job) => `${job.command.slice(0, 80)} (${job.id})`)
      : getProcessSupervisor().list(500).filter((run) => run.state === 'running' && run.cwd && within(spot, { computer: '', folder: run.cwd })).map((run) => `${String(run.command).slice(0, 80)} (${run.runId})`);
    if (running.length) throw new ComputerError('busy', `Something still runs in the project folder: ${some(running, 5)}. Stop it with workspace_run action "kill", then move the project.`);
  }
}

async function underLock<T>(input: MoveInput, work: (temp: string, lock: MoveLock) => Promise<T>): Promise<T> {
  if (input.caller.kind !== 'chat') throw new ComputerError('main_chat_only', 'Only a chat with the owner can move a project.');
  const temp = path.join(getConfig().getConfigDir(), 'computers', 'moves');
  await fs.promises.mkdir(temp, { recursive: true });
  const lock = takeMoveLock();
  try { return await work(temp, lock); } finally { lock.release(); }
}

/** Moves it, and says in words for the chat what happened. */
export const moveProject = async (home: ComputerHome, input: MoveInput): Promise<string> => report(await moveIt(home, input));
/** Moves it, and returns what happened. */
export const moveIt = (home: ComputerHome, input: MoveInput): Promise<Moved> => underLock(input, (temp, lock) => moveOne(home, input, temp, lock));

/** What would go along and what would stay, for the owner to see first. Changes nothing. */
export const planMove = (home: ComputerHome, input: MoveInput): Promise<{ from: Spot; wantedFolder: string; state: WireState }> => underLock(input, async (temp) => {
  const plan = prepare(home, input);
  const { state } = await reach(home, input, plan, temp)(plan.from, (side) => side.survey());
  if (!state) throw new ComputerError('empty', `There is nothing in ${plan.from.folder}.`);
  return { from: plan.from, wantedFolder: plan.wantedFolder, state };
});

/** Which project goes from where to where. Throws when that cannot be. */
function prepare(home: ComputerHome, input: MoveInput) {
  const { sessionId } = input;
  // Not the folder of this chat, which is the project itself when it is in one.
  const workspace = getConfig().getWorkspacePath();
  if (!input.computer) throw new ComputerError('bad_request', 'Name the computer the project goes to in "computer". This main computer is "main".');
  if (input.onConflict && !['stop', 'home', 'computer'].includes(input.onConflict)) throw new ComputerError('bad_request', 'on_conflict must be stop, home or computer.');
  const target = /^(main|home|here|this|this (computer|pc|mac))$/i.test(input.computer) || input.computer.toLowerCase() === home.name.toLowerCase() ? null : home.find(input.computer);
  if (target && !target.descriptor.features?.includes('move/1')) throw oldProgram(target.name);

  const { project, folder } = wantedProject(input, workspace);
  const linked = project && homeOf(project);
  if (project && folder && linked && !sameSpot(linked, { computer: '', folder })) throw new ComputerError('bad_request', `${project.name} already has the folder ${linked.folder}. Leave "folder" out.`);
  const from: Spot | null = linked || (folder ? { computer: '', folder } : null);
  if (!from) throw new ComputerError('no_folder', `${project!.name} has no folder linked, so there are no files to move. Say in "folder" which folder holds them, for example games/my-game.`);
  const name = project?.name || lastName(from.folder);
  if (input.source && !sameSpot(from, input.source)) throw new ComputerError('source_changed', `${name} is in another folder now: ${from.folder}. Nothing was moved. Look again at what would go.`);
  const nameOf = (id: string): string => (id ? home.deviceName(id) : 'this main computer');
  if (from.computer === (target?.id || '')) throw new ComputerError('already_there', `${name} is already on ${nameOf(from.computer)}, in ${from.folder}.`);
  if (!from.computer) {
    if (project && !folder && !usableProjectFolder(project)) throw new ComputerError('no_folder', `Prometheus may not use ${from.folder} now, or it is gone. Allow access again in the project's folder field.`);
    if (within(from, { computer: '', folder: workspace })) throw new ComputerError('bad_folder', 'That is the whole workspace. Name the folder of one project in it.');
    const other = claimed(from, project?.id);
    if (other && other.how !== 'inside') throw new ComputerError('taken', `The folder ${from.folder} ${other.how === 'lives' ? 'belongs to' : 'is an older copy of'} the project ${other.project.name}, so ${name} was not moved. Name the folder that holds ${name}.`);
  } else if (!home.find(from.computer).descriptor.features?.includes('move/1')) throw oldProgram(nameOf(from.computer));

  // Without a digest nothing is known to have arrived there yet.
  // The owner may want another folder there than the one from before, which is then left alone.
  const spot = { computer: target?.id || '', folder: input.toFolder };
  const last = project?.copies?.find((copy) => copy.computer === spot.computer && (!input.toFolder || sameSpot(copy, spot)));
  const before = last?.digest ? last : undefined;
  const wantedFolder = input.toFolder || last?.folder || (target ? `~/prometheus-projects/${lastName(from.folder)}` : path.join(workspace, lastName(from.folder)));
  // Compared by what it held, so what is left out must stay the same.
  const exclude = before?.exclude ?? project?.copies?.find((copy) => copy.digest)?.exclude ?? input.exclude ?? last?.exclude ?? [];
  if (input.exclude && JSON.stringify([...input.exclude].sort()) !== JSON.stringify([...exclude].sort())) throw new ComputerError('bad_request', `This project was moved before with ${exclude.length ? `these left out: ${exclude.join(', ')}` : 'nothing left out'}. Leave "exclude" out.`);
  mustBeQuiet(home, project, [from], sessionId);
  return { project, name, from, target, nameOf, last, before, wantedFolder, exclude };
}

/** Work in a folder on whichever computer it is, under the owner's yes for that one. */
const reach = (home: ComputerHome, { caller, signal }: MoveInput, { project, name, from, target, nameOf, exclude }: ReturnType<typeof prepare>, temp: string) =>
  <T>(spot: Spot, work: (side: Side, check: () => void) => Promise<T>): Promise<T> => {
    const id = `moving-${sha256(`${project?.id || from.folder}\0${spot.computer}`).slice(0, 24)}`;
    if (!spot.computer) {
      const check = (): void => { if (signal?.aborted) throw new ComputerError('cancelled', 'Cancelled.'); };
      return work(here(temp, spot.folder, exclude, check), check);
    }
    return home.withPlace({ caller, computer: spot.computer, folder: spot.folder, what: `Move ${name} from ${nameOf(from.computer)} to ${nameOf(target?.id || '')}`, signal }, ({ wire, check }) => work(there(wire, id, spot.folder, exclude, check, temp), check));
  };

async function moveOne(home: ComputerHome, input: MoveInput, temp: string, lock: MoveLock): Promise<Moved> {
  const { sessionId } = input;
  const plan = prepare(home, input);
  const { project, name, from, target, nameOf, last, before, wantedFolder, exclude } = plan;
  const at = reach(home, input, plan, temp);
  const parcel = path.join(temp, `parcel-${crypto.randomBytes(6).toString('hex')}`);
  // The other computer can be quiet for long while it reads or writes a big project.
  const sign = setInterval(() => noteToolProgress(sessionId), 20_000);
  try {
    return await at(from, (source, checkSource) => at({ computer: target?.id || '', folder: wantedFolder }, async (goal, checkGoal) => {
      const check = (): void => { checkSource(); checkGoal(); };
      const seen = await goal.survey();
      const to: Spot = { computer: target?.id || '', folder: seen.folder };
      const alone = (): void => {
        mustBeFree(to, project?.id, nameOf(to.computer));
        const other = from.computer ? null : claimed(from, project?.id);
        if (project && other && other.how !== 'inside') throw new ComputerError('taken', `The folder ${from.folder} belongs to the project ${other.project.name} now, so ${name} was not moved.`);
        mustBeQuiet(home, project, [from, to], sessionId);
      };
      // From here on no other project can get that folder.
      lock.reserve(to);
      alone();
      const result = await transfer({ step: input.step || (() => {}), source, goal, base: before && { digest: before.digest, seal: before.seal || '' }, sent: last && sameSpot(last, to) ? last.sent : undefined, prefer: choice(input.onConflict, from, to), parcel, check, alone, names: { from: nameOf(from.computer), to: nameOf(to.computer), folder: to.folder, both: Boolean(from.computer && to.computer) },
        // What both agreed on last stays the measure until this is there.
        sending: (sent, agreed) => { if (project) updateProject(project.id, { copies: [...(getProject(project.id)?.copies || []).filter((item) => item.computer !== to.computer), { ...to, digest: agreed?.digest || '', seal: agreed?.seal, sent, exclude, at: Date.now() }] }); } });

      // Nothing waits between the last look at both folders and this.
      check();
      alone();
      const now = project && getProject(project.id);
      if (project && !now) throw new ComputerError('not_found', `The project ${name} was deleted meanwhile. The copy in ${to.folder} stays.`);
      const spot = now && homeOf(now);
      if (spot && !sameSpot(spot, from)) throw new ComputerError('changed', `${name} got another folder meanwhile, so it was not moved. The copy in ${to.folder} stays.`);
      const place = to.computer ? to : to.folder;
      // A folder that was no project became one meanwhile: that is the one.
      const found = now || (from.computer ? null : findProjectByFolder(from.folder));
      const moved = found || lock.settle(() => createProject(name, place));
      const copies: ProjectCopy[] = [...(found?.copies || []).filter((copy) => copy.computer !== to.computer && copy.computer !== from.computer), { ...from, digest: result.left.digest, seal: result.left.seal, exclude, at: Date.now() }];
      lock.settle(() => updateProject(moved.id, { workspacePath: place, copies }));
      return { project: moved, name, from, to, nameOf, result, inside: findProjectBySessionId(sessionId)?.id === moved.id };
    }));
  } finally {
    clearInterval(sign);
    await fs.promises.rm(parcel, { recursive: true, force: true, maxRetries: 5 }).catch(() => { /* only temporary */ });
  }
}

const oldProgram = (name: string): ComputerError => new ComputerError('old_program', `${name} runs an older version of the Prometheus program that cannot move projects yet. It updates itself when it is online and not busy. Try again in a few minutes.`);
/** Whose version counts when both changed. */
function choice(wanted: OnConflict | undefined, from: Spot, to: Spot): 'stop' | 'from' | 'to' {
  if (!wanted || wanted === 'stop') return 'stop';
  if (from.computer && to.computer) throw new ComputerError('bad_request', 'on_conflict means this main computer or the other one, and this move is between two others. Move the project to "main" first, then from there.');
  return (wanted === 'home') === !from.computer ? 'from' : 'to';
}

/** A link on the way can be changed to lead somewhere else. Then it is not the folder that was looked at. */
function samePlace(before: string, now: string): string {
  if (before && before !== now) throw new ComputerError('changed', `${before} leads to another folder now (${now}), so the project was not moved. Try again.`);
  return now;
}

function here(temp: string, folder: string, exclude: string[], check: () => void): Side {
  const shop = { temp };
  let root = '';
  return {
    survey: async () => {
      root = samePlace(root, resolveAllowedProjectDirectory(await realPlace(path.resolve(folder))));
      // A memory search in one of its chats leaves this open, and Windows does not replace a folder with an open file in it.
      // Before the look, because closing it writes to it.
      closeRecallIndex(root);
      const state = await survey(shop, root, exclude);
      return { folder: root, state: state && toWire(state) };
    },
    pack: async (have, seal, into) => { await pack(shop, root, { exclude, have, seal, into, check }); },
    unpack: (from, expect) => unpack(shop, root, { from, expect, exclude, check }),
  };
}

function there(wire: Wire, id: string, folder: string, exclude: string[], check: () => void, temp: string): Side {
  const op = (kind: string, params: object): Promise<any> => wire.op(kind, { exclude, ...params }, { timeoutMs: LONG_MS, check });
  const drop = (): Promise<unknown> => wire.op('project.forget', { id }, { timeoutMs: 60_000 }).catch(() => { /* the next move uses that place again */ });
  let root = '';
  return {
    survey: async () => { const seen = await op('move.survey', { folder }); root = samePlace(root, String(seen.folder)); return { folder: root, state: seen.state }; },
    pack: async (have, seal, into) => {
      try {
        const { files } = await op('move.pack', { id, folder: root, have, seal });
        const names = (Array.isArray(files) ? files : []).map(String);
        await fs.promises.mkdir(into, { recursive: true });
        const got = await bringBack(wire, { id }, names, { dir: into, check });
        if (got.left.length || got.saved.length !== names.length) throw new ComputerError('incomplete', 'Not everything arrived. Try again.');
      } finally { await drop(); }
    },
    unpack: async (from, expect) => {
      const cache = new HashCache(path.join(temp, `${path.basename(from)}.json`));
      const index: Index = new Map();
      for (const name of await fs.promises.readdir(from)) index.set(name, (await cache.entry(from, name))!);
      await copyToComputer(wire, { id, name: 'A project on its way', root: from, index }, { onConflict: 'home', allowDeletes: true, check });
      const done = await op('move.unpack', { id, folder: root, expect });
      await drop();
      return { kept: String(done.kept || '') };
    },
  };
}

type Result = { fresh: boolean; sent: number; state: WireState; kept: string;
  /** Every earlier version there, and what is only in it. */
  older: WireState['kept'];
  /** The folder there had the chosen files, or the same, so nothing was sent. */
  used: '' | 'chosen' | 'same';
  /** What the folder it leaves holds. */
  left: Agreed };
type Agreed = { digest: string; seal: string };

function differing(a: WireState, b: WireState): string {
  const theirs = new Map(b.files.map((file) => [file.path, file.sha256]));
  const names = [...a.files.filter((file) => theirs.get(file.path) !== file.sha256).map((file) => file.path)];
  const mine = new Set(a.files.map((file) => file.path));
  names.push(...b.files.filter((file) => !mine.has(file.path)).map((file) => file.path));
  return names.length ? some(names.sort(), 12) : 'only what Git keeps: branches, commits, stashes or staged changes';
}

type Names = { from: string; to: string; folder: string; both: boolean };
async function transfer(input: { step: (text: string) => void; source: Side; goal: Side; base?: Agreed; sent?: string; prefer: 'stop' | 'from' | 'to'; parcel: string; check: () => void; alone: () => void; names: Names; sending: (sent: string, agreed?: Agreed) => void }): Promise<Result> {
  const { source, goal, check, names } = input;
  const result = { fresh: true, sent: 0, kept: '', older: [] as WireState['kept'] };
  let arrived = '';
  let agreed = input.base;
  // An empty folder is sent once. Then there can be something in it there that never travels.
  const emptied = new Set<string>();
  // Each round looks at both folders again, so what is called moved was there a moment ago, whole.
  for (let round = 0; ; round += 1) {
    check();
    input.step(round ? 'Checking the copy' : 'Looking at both folders');
    const { state } = await source.survey();
    if (!state || (!state.files.length && !state.repos.length)) throw new ComputerError('empty', `There is nothing in the project folder on ${names.from} that can go along${state?.left.length ? `, only ${some(state.left.map((item) => `${item.path} (${item.reason})`), 5)}` : ''}. The project was not moved.`);
    const { state: known } = await goal.survey();
    if (!round) result.fresh = !known;
    result.older = known?.kept || [];
    if (known && holds(known, state) && state.empty.every((dir) => known.empty.includes(dir) || emptied.has(dir))) {
      // Looking there took a while: what was saved here meanwhile goes along too.
      const { state: last } = await source.survey();
      if (last?.seal === state.seal && holds(known, last) && last.empty.every((dir) => state.empty.includes(dir))) {
        // What is saved there from now on is work in the project. But it must still be that folder.
        const { state: end } = await goal.survey();
        if (end?.id !== known.id) throw new ComputerError('changed', `The folder ${names.folder} on ${names.to} was moved or replaced just now, so the project is still on ${names.from}. Try again.`);
        return { ...result, older: end.kept, state, used: result.sent ? '' : 'same', left: state };
      }
      if (round === ROUNDS) throw new ComputerError('changed', `Files in the project kept changing on ${names.from} during the move, so the project is still there. Stop what writes to it, then try again.`);
      arrived = sentAs(state);
      continue;
    }
    if (round && !(known && arrivedAs(known, arrived))) throw new ComputerError('changed', `Something else changed the folder ${names.folder} on ${names.to} during the move, so the project is still on ${names.from}. Stop what writes there, then try again.`);
    if (round && known) agreed = { digest: known.digest, seal: known.seal };
    if (!round && known && !holds(known, state) && known.seal !== input.base?.seal && !arrivedAs(known, input.sent)) {
      if (!input.base && !input.sent) throw new ComputerError('exists', `There is already a folder ${names.folder} on ${names.to} with other files in it. Nothing was changed. Choose another one with "to_folder".`);
      if (input.prefer === 'to') return { ...result, state: known, used: 'chosen', left: state };
      if (input.prefer === 'stop') throw Object.assign(new ComputerError('conflict', conflict(state, known, state.digest === input.base?.digest, names)), { differs: differing(state, known) });
    }
    if (round === ROUNDS) throw new ComputerError('changed', `Files in the project kept changing on ${names.from} during the move, so the project is still there. Stop what writes to it, then try again; what was copied is used.`);
    const into = path.join(input.parcel, String(round));
    input.step('Packing the files');
    await source.pack(haveOf(known), state.seal, into);
    for (const dir of state.empty) emptied.add(dir);
    check();
    input.alone();
    for (const name of await fs.promises.readdir(into)) result.sent += (await fs.promises.stat(path.join(into, name))).size;
    arrived = sentAs(state);
    input.sending(arrived, agreed);
    input.step(`Copying ${megabytes(result.sent)}`);
    const done = await goal.unpack(into, known?.seal ?? null);
    result.kept ||= done.kept;
    await fs.promises.rm(into, { recursive: true, force: true, maxRetries: 5 }).catch(() => { /* removed at the end */ });
  }
}

/** What a folder will hold when it arrived, and which files can be run, as far as the sender knows. */
const sentAs = (state: WireState): string => `${state.digest} ${state.modes ?? ''}`;
const arrivedAs = (known: WireState, sent = ''): boolean => { const [digest, modes] = sent.split(' '); return digest === known.digest && (!modes || known.modes === null || modes === known.modes); };

/** Never decided for the owner: an older folder that changed can be newer work, or something else altogether. */
function conflict(state: WireState, known: WireState, onlyThere: boolean, names: Names): string {
  return `${onlyThere ? `The older folder ${names.folder} on ${names.to} changed since the project left it` : 'The project changed on both computers since it was moved'}, so nothing was changed. These differ: ${differing(state, known)}. Ask the owner which version to go on with: the one on ${names.from}, where the project is now, or the one on ${names.to}. `
    + (names.both ? 'This move is between two other computers, so move the project to "main" first, then from there, and answer the question then.'
      : 'Then repeat with on_conflict "home" (the one on this main computer) or "computer" (the other one). The one that is not chosen is kept.');
}

const reasons = (left: Left, reason: string): string[] => left.filter((item) => item.reason === reason).map((item) => item.path.replace(/\/$/, ''));

export type Moved = { project: Project; name: string; from: Spot; to: Spot; nameOf: (id: string) => string; result: Result; inside: boolean };

/** What does not go along, by why. */
export const staying = ({ left }: WireState) => ({
  secret: reasons(left, 'may hold secrets'), made: reasons(left, 'not copied'), folders: reasons(left, OTHER_FOLDER),
  rest: left.filter((item) => !['may hold secrets', 'not copied', 'left out as asked', OTHER_FOLDER].includes(item.reason)).map((item) => `${item.path} (${item.reason})`),
});
export const detachedIn = (result: Result): string[] => [...new Set(result.older.flatMap((item) => item.detached))];
/** Chats of other agents work only on the main computer. */
export const chatsOfOthers = (project: Project): number => project.sessions.filter((session) => Boolean(getSessionExternalAgent(session.id)?.agentId)).length;

function report({ project, name, from, to, nameOf, result, inside }: Moved): string {
  const { state } = result;
  const chats = project.sessions.length;
  const others = chatsOfOthers(project);
  const { secret, made, rest, ...left } = staying(state);
  // Not when the version there was chosen: then these are that computer's own.
  const folders = result.used === 'chosen' ? [] : left.folders;
  const detached = detachedIn(result);
  const how = result.used === 'chosen' ? `It goes on with the version there, as chosen. The changes made on ${nameOf(from.computer)} stay in its folder.`
      : result.used === 'same' ? 'The folder there already held exactly this.'
        : `${result.fresh ? 'Everything was copied' : 'Only what changed was copied'} (${megabytes(result.sent)}) and compared: ${plural(state.files.length, 'file')}${state.repos.length ? `, with the Git history, branches, stashes and unfinished changes${state.repos.length > 1 ? ` of ${state.repos.length} repositories` : ''}` : ''}.`;
  return [
    `${name} now lives on ${nameOf(to.computer)}, in ${to.folder} (project_id ${project.id}). ${how}`,
    `Its ${plural(chats, 'chat')} stay${chats === 1 ? 's' : ''} on this gateway, which must remain online. Project tools now work there.${inside ? ` This chat is one of them: from now on its file tools and commands work in ${to.folder}${to.computer ? ` on ${nameOf(to.computer)}, so write commands for that computer` : ' on this main computer'}.` : ' To go on there, open one of its chats, or start one with prometheus_thread_ops and this project_id.'}`,
    others && to.computer ? `${plural(others, 'chat')} of other agents, such as Codex, can be read but not continued while the project is not on the main computer.` : '',
    secret.length ? `Stayed behind, because they may hold passwords or keys: ${some(secret, 12)}. Tell the owner to put them there; do not copy or read them yourself.` : '',
    made.length ? `Not copied, because each computer makes its own: ${some(made, 8)}. Install the project's packages there before you run it, if they are missing.` : '',
    rest.length ? `Also not copied: ${some(rest, 12)}.` : '',
    folders.length ? `${plural(folders.length, 'other working folder')} of its Git repository (git worktree) stayed on ${nameOf(from.computer)}: ${some(folders, 6)}. All branches went along. What is not committed in them did not, and neither did commits on no branch. New commits and stashes made in them from now on count as a change on that computer when the project moves again.` : '',
    detached.length ? `These other working folders on ${nameOf(to.computer)} kept their files and commit, but a move took them off their branch, because it changed or the project itself is on it: ${detached.join(', ')}. Tell the owner: new commits there are on no branch until one is made or chosen.` : '',
    result.kept ? `The folder as it was there before is kept in ${result.kept}.` : '',
    ...result.older.filter((item) => item.only.length).map((item) => `Only in ${item.folder}, and not in the project now: ${some(item.only, 8)}. Tell the owner.`),
    result.older.length > 2 ? `${result.older.length} earlier versions of the folder are kept in ${result.older[0].folder.replace(/[\\/][^\\/]+[\\/]old$/, '')}. Nothing deletes them by itself; ask the owner whether the older ones can go.` : '',
    `The folder ${from.folder} on ${nameOf(from.computer)} stays as it is, as an older copy. Do not work in it; moving the project back brings it up to date. Schedules and agents that name that folder still use the older copy.`,
  ].filter(Boolean).join('\n');
}
