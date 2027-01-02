/**
 * What the Computers page reads and changes. Mounted behind gateway sign-in.
 * Stopping, limiting and removing work at once. Anything that gives more needs
 * the owner: an owner's phone, or the desktop window, whose page answers the
 * approval this returns.
 */
import { Router, type Request, type Response } from 'express';
import { getConfig } from '../../config/config';
import { ownerSurfaceState } from '../routes/secure-access.router';
import { ComputerError } from './protocol';
import { executorBundle, getComputerHome, homeEndpoint, joinLines, requestOwnerApproval, turnOffComputers } from './runtime';
import { chatsLivingOn, newPlace, projectsLivingOn } from './place';
import { foldersIn } from './place-files';
import { lookBeforeMove, moveFor, startMove } from './move-page';
import { pairings, readCode, startPairing, stopPairing } from './pair';
import { approveComputerRequest, getPendingRequest } from '../pairing/pairing-store';
import { joinHome, leaveHome, prepareSelf, selfState, startSelf } from './self';
import { computersEnabled } from './tool-def';

/** For the phone's list of chats: the computers of this Home, and the chats of projects that live on the asked ones. */
export async function chatsByComputer(asked: unknown): Promise<{ computers: Array<{ id: string; name: string; host: string; online: boolean }>; only?: Set<string> }> {
  const ids = String(asked || '').split(',').map((id) => id.trim()).filter(Boolean).slice(0, 50);
  if (!computersEnabled()) return { computers: [], ...(ids.length ? { only: new Set<string>() } : {}) };
  const home = await getComputerHome();
  return { computers: home.list().map(({ id, name, online, descriptor }) => ({ id, name, host: descriptor.host || '', online })), ...(ids.length ? { only: chatsLivingOn(ids) } : {}) };
}

const text = (value: unknown, most = 200): string => (typeof value === 'string' ? value.trim().slice(0, most) : '');

const route = (work: (req: Request, res: Response) => Promise<unknown>) => async (req: Request, res: Response): Promise<void> => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const value = await work(req, res);
    if (!res.headersSent) res.json({ success: true, ...(value as object) });
  } catch (error) {
    if (!(error instanceof ComputerError)) console.warn('[computers] request failed:', error);
    res.status(error instanceof ComputerError ? 409 : 500).json({ success: false, code: error instanceof ComputerError ? error.code : 'failed', error: error instanceof Error ? error.message : 'It failed.' });
  }
};

export function createComputersPageRouter(ownerSurface: (req: Request) => { surface: string } = ownerSurfaceState): Router {
const router = Router();
const phoneOfOwner = (req: Request): boolean => ownerSurface(req).surface === 'paired_device';

/** An owner's phone goes ahead. The desktop gets an approval to answer, and the change happens when the owner says yes. */
async function withOwner(req: Request, res: Response, card: { title: string; summary: string; detail: string; facts: string[] }, change: () => Promise<unknown>, signal: AbortSignal): Promise<unknown> {
  problem = '';
  if (phoneOfOwner(req)) return (await change()) || {};
  return new Promise((resolve, reject) => {
    let asked = false;
    requestOwnerApproval({ type: 'clear', chatId: text(req.body?.sessionId) || 'default', ...card }, signal, (approvalId) => {
      asked = true;
      res.status(202).json({ success: true, approvalId });
      resolve(undefined);
    }).then((approved) => {
      if (!asked) throw new ComputerError('ended', 'This is not possible right now. Try again.');
      return approved && !signal.aborted ? change() : undefined;
    }).then((result: any) => { problem = result?.self?.warning || ''; }).catch((error) => {
      // The page already has its answer, so it reads this with the next one.
      if (asked) problem = error instanceof Error ? error.message : 'It failed.'; else reject(error);
    });
  });
}
/** Why the last approved change did not work, until the next one. */
let problem = '';
let turningOn = new AbortController();

const setEnabled = async (enabled: boolean): Promise<void> => { const config = getConfig(); const now = config.getConfig() as any; config.updateConfig({ ...now, computers: { ...now.computers, enabled } } as any); };

const icons = () => getConfig().getConfig().computers?.icons || {};
router.get('/api/computers/icons', route(async () => ({ icons: icons(), computers: (await chatsByComputer('')).computers })));
router.post('/api/computers/icons', route(async (req) => {
  const { id, icon } = req.body || {};
  if (typeof id !== 'string' || !['computer', 'laptop', 'tower', 'server', 'gamepad', 'house'].includes(icon)
    || (id !== 'home' && !(await chatsByComputer('')).computers.some(item => item.id === id))) {
    throw new ComputerError('invalid_icon', 'Choose a computer and an icon.');
  }
  const config = getConfig();
  const current = config.getConfig();
  const next = { ...icons(), [id]: icon };
  config.updateConfig({ computers: { ...current.computers, icons: next } });
  return { icons: icons() };
}));

router.get('/api/computers', route(async (req) => {
  const enabled = computersEnabled();
  let endpoint = '';
  try { endpoint = homeEndpoint(); } catch { /* shown as "no address yet" */ }
  const base = { enabled, icons: icons(), endpoint, owner: ownerSurface(req).surface, self: await selfState(), problem, pairings: pairings() };
  if (!enabled) return { ...base, computers: [], workflows: [], jobs: [], invites: [] };
  const home = await getComputerHome();
  const ports = home.openPorts();
  return {
    ...base, homeName: home.name, invites: home.openJoins(),
    computers: home.list().map(({ id, name, online, paused, chats, note, lastSeenAt, descriptor, health, blockedBy, running, outOfReach, screen }) => ({
      id, name, online, screen: screen ? { by: screen.label, since: screen.since } : null, paused: paused === true, chats, host: descriptor.host || '', holdsProjects: descriptor.features?.includes('place/1') === true, holdsChats: Boolean(descriptor.chats), projects: projectsLivingOn([id]).map((project) => project.name), lives: projectsLivingOn([id]).map((project) => ({ id: project.id, name: project.name, folder: project.place!.folder })), note: note || '', lastSeenAt, health,
      system: { os: descriptor.osVersion, arch: descriptor.arch, cpus: descriptor.cpus, memoryGb: descriptor.memoryGb, gpu: descriptor.gpu || [] },
      keepsProjects: descriptor.features?.includes('projects/1') === true,
      blockedBy: blockedBy ? { id: blockedBy.id, command: blockedBy.command.slice(0, 200) } : null,
      outOfReach: outOfReach.map((job) => ({ id: job.id, title: job.purpose || job.command.slice(0, 120), stopping: job.stopRequested === true })),
      ports: ports.filter((item) => item.deviceId === id).map(({ id: port, port: there, local }) => ({ id: port, port: there, url: `http://127.0.0.1:${local}` })),
      running: running.map((job) => ({ id: job.id, title: job.purpose || job.command.slice(0, 120), project: job.project?.label || '', by: job.caller?.kind === 'chat' ? '' : job.caller?.label || '', state: job.state, progress: job.progress || '', startedAt: job.approvedAt || job.createdAt })),
    })),
    workflows: home.workflows.list().map(({ grant, uses, lastUsedAt, recent }) => ({ id: grant.id, kind: grant.kind, who: grant.callerLabel, computerId: grant.deviceId, computer: grant.deviceName, project: grant.projectLabel, commands: grant.commands, maxMinutes: grant.maxMinutes, approvedAt: grant.approvedAt, uses, lastUsedAt: lastUsedAt || 0, recent: recent.slice(0, 5) })),
    jobs: home.recentJobs(40).map((job) => ({ id: job.id, computerId: job.deviceId, computer: job.deviceName, title: job.purpose || job.command.slice(0, 120), project: job.project?.label || '', by: job.caller?.kind === 'chat' ? '' : job.caller?.label || '', state: job.state, result: job.receipt?.state || (job.notRun ? 'not run' : ''), reason: job.notRun || job.receipt?.detail || '', at: job.createdAt })),
  };
}));

router.post('/api/computers/enabled', route(async (req, res) => {
  const enabled = req.body?.enabled === true;
  const save = (): Promise<void> => setEnabled(enabled);
  // Saved first, so nothing new starts or connects while the rest ends. A card to turn it on closes too.
  if (!enabled) {
    turningOn.abort();
    stopPairing();
    turningOn = new AbortController();
    // Right after a restart nothing has asked for Home yet, and it is the one that knows which jobs may still run.
    if (computersEnabled()) await getComputerHome().catch((error) => console.warn('[computers] could not read what is running:', error));
    await save();
    await turnOffComputers();
    return {};
  }
  homeEndpoint();
  return withOwner(req, res, { title: 'Let other computers do work for this Prometheus?', summary: 'You choose each computer, and each chat, schedule or agent still needs your approval to use one.', detail: 'Turns on Computers', facts: ['Computers you add connect to this one. You can turn this off again at any time.'] }, save, turningOn.signal);
}));

router.post('/api/computers/invite', route(async (req) => {
  const home = await getComputerHome();
  const join = home.createJoin({ chatId: text(req.body?.sessionId) || 'default', name: text(req.body?.name, 60), endpoint: homeEndpoint() });
  return { id: join.id, ...joinLines(join) };
}));

/** Adds a computer with the pairing code it shows. Also turns this on, because that is what the owner says yes to. */
router.post('/api/computers/pair', route(async (req, res) => {
  const wanted = readCode(req.body?.code, req.body?.address);
  const endpoint = homeEndpoint();
  const { signal } = turningOn;
  return withOwner(req, res, {
    title: `Add ${wanted.name || 'that computer'} to this Prometheus?`, summary: 'Your chats may then work there: run commands and change files. You can turn that off again at any time.', detail: wanted.origin.replace(/^https?:\/\//, ''),
    facts: ['Someone must also press Allow on that computer.', 'Work there runs as the person signed in on it. It is not sandboxed.', 'Schedules and agents still need their own approval.'],
  }, async () => {
    if (!computersEnabled()) await setEnabled(true);
    return { pairing: await startPairing(await getComputerHome(), endpoint, wanted) };
  }, signal);
}));
router.post('/api/computers/pair/:id/cancel', route(async (req) => { stopPairing(String(req.params.id)); return {}; }));

/** Another computer's own key, read from it by a phone the owner paired with both. That computer needs no code. */
router.post('/api/computers/link', route(async (req) => {
  if (!phoneOfOwner(req)) throw new ComputerError('owner_phone', 'Only a phone that may give owner approvals can link computers. On this computer, add one with the line instead.');
  const deviceKey = text(req.body?.deviceKey);
  if (!/^[A-Za-z0-9_-]{40,120}$/.test(deviceKey)) throw new ComputerError('failed', 'That computer did not send a valid key.');
  const home = await getComputerHome();
  const join = home.createJoin({ chatId: 'default', name: text(req.body?.name, 60), endpoint: homeEndpoint(), deviceKey });
  return { joinId: join.id, endpoint: join.endpoint, homeKey: home.homeKey };
}));

router.post('/api/computers/workflows/:id/remove', route(async (req) => { await (await getComputerHome()).revokeWorkflow(String(req.params.id)); return {}; }));
router.post('/api/computers/ports/:id/close', route(async (req) => { (await getComputerHome()).closePort(String(req.params.id)); return {}; }));
router.post('/api/computers/jobs/:id/stop', route(async (req) => { await (await getComputerHome()).cancel(String(req.params.id)); return {}; }));

// This computer, when it works for another Home.
router.get('/api/computers/self', route(async () => ({ self: await selfState() })));
router.post('/api/computers/self/prepare', route(async (req) => {
  if (!phoneOfOwner(req)) throw new ComputerError('owner_phone', 'This phone may not give owner approvals on that computer. Allow it there in Settings > Connections, or use the line to paste instead.');
  return prepareSelf();
}));
/** The owner's yes to another Prometheus that claimed this computer's pairing code. */
router.post('/api/computers/self/allow', route(async (req, res) => {
  const asking = getPendingRequest(text(req.body?.requestId));
  if (!asking?.home || asking.status !== 'pending') throw new ComputerError('not_found', 'That request has ended. Show a new code to try again.');
  const address = asking.home.endpoint.replace(/^https?:\/\//, '');
  return withOwner(req, res, {
    title: `Let ${asking.home.name} use this computer?`, summary: 'Its owner\'s chats can then run commands and change files here. You can still start and continue chats here.', detail: address,
    facts: ['Work runs as the person signed in here. It is not sandboxed.', 'Allow it only if you just entered this computer\'s code there.', 'You can stop this at any time in Settings > Computers.'],
  }, async () => {
    const { deviceKey } = await prepareSelf();
    if (!approveComputerRequest(asking.id, deviceKey)) throw new ComputerError('not_found', 'That request has ended. Show a new code to try again.');
    return {};
  }, new AbortController().signal);
}));
router.post('/api/computers/self/join', route(async (req) => {
  if (!phoneOfOwner(req)) throw new ComputerError('owner_phone', 'This phone may not give owner approvals on that computer.');
  const program = executorBundle();
  if (!program) throw new ComputerError('not_built', 'That computer\'s Prometheus does not include this feature yet. Update it first.');
  return { self: await joinHome({ endpoint: text(req.body?.endpoint, 300), homeKey: text(req.body?.homeKey), joinId: text(req.body?.joinId, 40), name: text(req.body?.name, 60) }, program.text) };
}));
router.post('/api/computers/self/leave', route(async () => { const self = await leaveHome(); problem = self.warning || ''; return { self }; }));
router.post('/api/computers/self/start', route(async (req, res) => {
  const { joined, home } = await selfState();
  if (!joined) throw new ComputerError('not_joined', 'This computer does not work for a Prometheus Home yet.');
  return withOwner(req, res, { title: 'Run work for that Home here?', summary: `Starts the program that works for ${home}, now and each time you sign in.`, detail: home, facts: ['Work its owner approves runs as the person signed in here. It is not sandboxed.'] }, async () => ({ self: await startSelf() }), new AbortController().signal);
}));

const mustBeOwner = (req: Request, otherwise: string): void => { if (!['desktop', 'paired_device'].includes(ownerSurface(req).surface)) throw new ComputerError('owner_only', otherwise); };

// Moving a project with a button. The chat does the same with computer_ops move_project.
router.post('/api/computers/moves/plan', route(async (req) => {
  mustBeOwner(req, 'Only the owner can move a project. Do it in the desktop app or on a phone that may give owner approvals.');
  return { plan: await lookBeforeMove(await getComputerHome(), text(req.body?.projectId), text(req.body?.computer), text(req.body?.folder, 1_000)) };
}));
router.post('/api/computers/moves', route(async (req) => {
  mustBeOwner(req, 'Only the owner can move a project. Do it in the desktop app or on a phone that may give owner approvals.');
  const keep = req.body?.keep === 'from' || req.body?.keep === 'to' ? req.body.keep : undefined;
  return { move: startMove(await getComputerHome(), text(req.body?.projectId), text(req.body?.computer), { keep, folder: text(req.body?.folder, 1_000), source: { computer: text(req.body?.source?.computer), folder: text(req.body?.source?.folder, 1_000) } }) };
}));
router.get('/api/computers/moves/:projectId', route(async (req) => {
  mustBeOwner(req, 'Only the owner can see how a move goes.');
  return { move: moveFor(String(req.params.projectId)) };
}));

/** For choosing the folder of a project, there or on this computer ("this"). Names of folders only, and only for the owner. */
router.get('/api/computers/:id/folders', route(async (req) => {
  mustBeOwner(req, 'Only the owner can look for a folder there. Type its full path instead.');
  if (req.params.id === 'this') return foldersIn(text(req.query.path, 1_000));
  const home = await getComputerHome();
  return home.foldersOn(home.find(String(req.params.id)).id, text(req.query.path, 1_000));
}));
/** An empty folder for a new project there. */
router.post('/api/computers/:id/new-folder', route(async (req) => {
  mustBeOwner(req, 'Only the owner can make a folder there. Do it in the desktop app or on a phone that may give owner approvals.');
  return newPlace(String(req.params.id), text(req.body?.name, 120));
}));
router.post('/api/computers/:id/screen/stop', route(async (req) => { const home = await getComputerHome(); home.endControl(home.find(String(req.params.id)).id); return {}; }));
router.post('/api/computers/:id/remove', route(async (req) => { await (await getComputerHome()).remove(String(req.params.id)); return {}; }));
router.post('/api/computers/:id', route(async (req, res) => {
  const home = await getComputerHome();
  const device = home.find(String(req.params.id));
  const flag = (value: unknown): boolean | undefined => (typeof value === 'boolean' ? value : undefined);
  const change = { paused: flag(req.body?.paused), chats: flag(req.body?.chats), note: typeof req.body?.note === 'string' ? req.body.note : undefined, name: typeof req.body?.name === 'string' ? req.body.name : undefined };
  // The owner's yes counts for exactly what the card says.
  const lifting = home.lifts(device, change);
  const asked = home.limited(device.id);
  const apply = async (): Promise<void> => { await home.setDevice(device.id, change, { owner: true, lifting, asked }); };
  if (!lifting.length) { await apply(); return {}; }
  return withOwner(req, res, home.liftCard(device, lifting), apply, home.lifetime);
}));

return router;
}
export const computersPageRouter = createComputersPageRouter();
