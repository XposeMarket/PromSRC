/**
 * Moving a project with a button in the app. The page starts it, asks how it goes,
 * and may be closed meanwhile. The move itself is the one a chat does (move.ts).
 */
import { getProject } from '../projects/project-store';
import type { ComputerHome } from './home';
import { chatsOfOthers, detachedIn, moveIt, planMove, staying, type MoveInput } from './move';
import type { ProjectPlace } from '../projects/project-store';
import { ComputerError } from './protocol';
import type { Caller } from './workflows';

/** The owner's own app. It stands under the same yes as the owner's chats, and never asks for another one. */
const OWNER: Caller = { kind: 'chat', own: true, id: 'owner-page', chatId: 'owner-page', label: 'the Prometheus app', asks: false };
/** Enough to recognize them. The page says how many there are. */
const MOST = 40;
const few = (names: string[]): { count: number; names: string[] } => ({ count: names.length, names: names.slice(0, MOST) });
type Few = ReturnType<typeof few>;
type Staying = { secret: Few; made: Few; folders: Few; rest: Few };
const stays = (state: Parameters<typeof staying>[0], own = false): Staying => { const { secret, made, folders, rest } = staying(state); return { secret: few(secret), made: few(made), folders: few(own ? [] : folders), rest: few(rest) }; };

export type PageMove = {
  projectId: string; name: string; computer: string; to: string;
  state: 'running' | 'conflict' | 'failed' | 'done';
  step: string; startedAt: number;
  /** Where it was when the owner saw what would go. */
  source: ProjectPlace;
  /** Why not, for people. */
  error?: string; code?: string;
  /** On a conflict: which files, and whether the owner can choose one here. */
  differs?: string; canChoose?: boolean;
  done?: Staying & { folder: string; kept: string; detached: string[]; from: string };
};
/** The last one of each project, until this Prometheus restarts. A move that was cut off changed nothing for its project. */
const moves = new Map<string, PageMove>();
export const moveFor = (projectId: string): PageMove | null => moves.get(projectId) || null;

function inputFor(home: ComputerHome, projectId: string, computer: string, folder: string): MoveInput {
  const project = getProject(projectId);
  if (!project) throw new ComputerError('not_found', 'That project no longer exists.');
  for (const id of [project.place?.computer, computer === 'main' ? '' : computer]) {
    if (id && !home.mayChat(OWNER, id)) throw new ComputerError('chats_off', `Your chats may not work on ${home.deviceName(id)} yet. Turn that on in Computers first.`);
  }
  return { caller: OWNER, sessionId: '', computer, project: project.id, folder: '', toFolder: folder };
}
/** The advice to a chat names parameters a page does not have. */
const plainly = (error: unknown): string => (error instanceof Error ? error.message : 'It failed.').replace(/ Choose another one with "to_folder"\./, '').replace(/ Say in "folder" which folder holds them.*$/, ' Link its folder first.');

export async function lookBeforeMove(home: ComputerHome, projectId: string, computer: string, folder: string): Promise<object> {
  const input = inputFor(home, projectId, computer, folder);
  try {
    const { from, wantedFolder, state } = await planMove(home, input);
    const project = getProject(projectId)!;
    return { from: from.folder, source: { computer: from.computer, folder: from.folder }, folder: wantedFolder, files: state.files.length, bytes: state.bytes, git: state.repos.length > 0, chats: project.sessions.length, readOnlyChats: computer === 'main' ? 0 : chatsOfOthers(project), stays: stays(state) };
  } catch (error) { throw error instanceof ComputerError ? new ComputerError(error.code, plainly(error)) : error; }
}

export function startMove(home: ComputerHome, projectId: string, computer: string, { keep, folder, source }: { keep?: 'from' | 'to'; folder: string; source: ProjectPlace }): PageMove {
  const running = moves.get(projectId);
  if (running?.state === 'running') return running;
  if (!source.folder) throw new ComputerError('bad_request', 'Look first at what would go.');
  const input = { ...inputFor(home, projectId, computer, folder), source };
  const project = getProject(projectId)!;
  const elsewhere = Boolean(source.computer);
  const move: PageMove = { projectId, name: project.name, computer, to: computer === 'main' ? home.name : home.deviceName(computer), state: 'running', step: 'Starting', startedAt: Date.now(), source };
  moves.set(projectId, move);
  void moveIt(home, { ...input, ...(keep ? { onConflict: (keep === 'from') === !elsewhere ? 'home' : 'computer' } : {}), step: (text) => { move.step = text; } }).then(({ from, to, result }) => {
    move.state = 'done';
    move.done = { ...stays(result.state, result.used === 'chosen'), folder: to.folder, kept: result.kept, detached: detachedIn(result), from: from.folder };
  }).catch((error) => {
    move.state = error?.code === 'conflict' ? 'conflict' : 'failed';
    move.code = error instanceof ComputerError ? error.code : 'failed';
    move.error = plainly(error);
    move.differs = error?.differs;
    move.canChoose = !(elsewhere && computer !== 'main');
    if (!(error instanceof ComputerError)) console.warn('[computers] a move failed:', error);
  });
  return move;
}
