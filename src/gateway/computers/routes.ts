/**
 * What the Computers page reads and changes. Mounted behind gateway sign-in.
 * Stopping, limiting and removing work at once. Anything that gives more needs
 * the owner: an owner's phone, or the desktop's own approval window, which the
 * page opens for the approval this returns.
 */
import { Router, type Request, type Response } from 'express';
import { getConfig } from '../../config/config';
import { ownerSurfaceState } from '../routes/secure-access.router';
import { HOME, cleanRule } from './placement';
import { ComputerError } from './protocol';
import { executorBundle, getComputerHome, homeEndpoint, joinLines, requestOwnerApproval, turnOffComputers } from './runtime';
import { joinHome, leaveHome, prepareSelf, selfState } from './self';
import { computersEnabled } from './tool-def';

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
async function withOwner(req: Request, res: Response, card: { title: string; summary: string; detail: string; facts: string[] }, change: () => Promise<unknown>): Promise<unknown> {
  if (phoneOfOwner(req)) return (await change()) || {};
  await new Promise<void>((resolve) => {
    void requestOwnerApproval({ type: 'clear', chatId: text(req.body?.sessionId) || 'default', ...card }, new AbortController().signal, (approvalId) => {
      res.status(202).json({ success: true, approvalId });
      resolve();
    }).then((approved) => (approved ? change() : undefined)).catch((error) => console.warn('[computers] an approved change failed:', error));
  });
  return undefined;
}

router.get('/api/computers', route(async (req) => {
  const enabled = computersEnabled();
  let endpoint = '';
  try { endpoint = homeEndpoint(); } catch { /* shown as "no address yet" */ }
  const base = { enabled, endpoint, owner: ownerSurface(req).surface, self: await selfState() };
  if (!enabled) return { ...base, computers: [], rules: [], workflows: [], jobs: [] };
  const home = await getComputerHome();
  return {
    ...base, homeName: home.name,
    computers: home.list().map(({ id, name, online, paused, testsOnly, lastSeenAt, descriptor, health, blockedBy, running }) => ({
      id, name, online, paused: paused === true, testsOnly: testsOnly === true, lastSeenAt, health,
      system: { os: descriptor.osVersion, arch: descriptor.arch, cpus: descriptor.cpus, memoryGb: descriptor.memoryGb, gpu: descriptor.gpu || [] },
      keepsProjects: descriptor.features?.includes('projects/1') === true,
      blockedBy: blockedBy ? { id: blockedBy.id, command: blockedBy.command.slice(0, 200) } : null,
      running: running.map((job) => ({ id: job.id, title: job.purpose || job.command.slice(0, 120), project: job.project?.label || '', by: job.caller?.kind === 'chat' ? '' : job.caller?.label || '', state: job.state, progress: job.progress || '', startedAt: job.approvedAt || job.createdAt })),
    })),
    rules: home.listRules().map((rule) => ({ ...rule, computer: home.deviceName(rule.deviceId) })),
    workflows: home.workflows.list().map(({ grant, uses, lastUsedAt, recent }) => ({ id: grant.id, kind: grant.kind, who: grant.callerLabel, computer: grant.deviceName, project: grant.projectLabel, commands: grant.commands, maxMinutes: grant.maxMinutes, approvedAt: grant.approvedAt, uses, lastUsedAt: lastUsedAt || 0, recent: recent.slice(0, 5) })),
    jobs: home.recentJobs(12).map((job) => ({ id: job.id, computer: job.deviceName, title: job.purpose || job.command.slice(0, 120), project: job.project?.label || '', by: job.caller?.kind === 'chat' ? '' : job.caller?.label || '', state: job.state, result: job.receipt?.state || (job.notRun ? 'not run' : ''), reason: job.notRun || job.receipt?.detail || '', at: job.createdAt })),
  };
}));

router.post('/api/computers/enabled', route(async (req, res) => {
  const enabled = req.body?.enabled === true;
  const save = async (): Promise<void> => { const config = getConfig(); const now = config.getConfig() as any; config.updateConfig({ ...now, computers: { ...now.computers, enabled } } as any); };
  // Saved first, so nothing new starts or connects while the rest ends.
  if (!enabled) { await save(); await turnOffComputers(); return {}; }
  homeEndpoint();
  return withOwner(req, res, { title: 'Let other computers do work for this Prometheus?', summary: 'You choose each computer, and each chat, schedule or agent still needs your approval to use one.', detail: 'Turns on Computers', facts: ['Computers you add connect to this one. You can turn this off again at any time.'] }, save);
}));

router.post('/api/computers/invite', route(async (req) => {
  const home = await getComputerHome();
  const join = home.createJoin({ chatId: text(req.body?.sessionId) || 'default', name: text(req.body?.name, 60), endpoint: homeEndpoint() });
  return { ...joinLines(join), expiresAt: join.expiresAt };
}));

/** Another computer's own key, read from it by a phone the owner paired with both. That computer needs no code. */
router.post('/api/computers/link', route(async (req) => {
  if (!phoneOfOwner(req)) throw new ComputerError('owner_phone', 'Only a phone that may give owner approvals can link computers. On this computer, add one with the line instead.');
  const deviceKey = text(req.body?.deviceKey);
  if (!/^[A-Za-z0-9_-]{40,120}$/.test(deviceKey)) throw new ComputerError('failed', 'That computer did not send a valid key.');
  const home = await getComputerHome();
  const join = home.createJoin({ chatId: 'default', name: text(req.body?.name, 60), endpoint: homeEndpoint(), deviceKey });
  return { joinId: join.id, endpoint: join.endpoint, homeKey: home.homeKey };
}));

router.post('/api/computers/rules', route(async (req) => {
  const home = await getComputerHome();
  const target = text(req.body?.computer);
  const rule = cleanRule(req.body, !target || target === HOME ? HOME : home.find(target).id);
  if (req.body?.remove === true) await home.removeRule(rule); else await home.setRule(rule);
  return {};
}));
router.post('/api/computers/workflows/:id/remove', route(async (req) => { await (await getComputerHome()).revokeWorkflow(String(req.params.id)); return {}; }));
router.post('/api/computers/jobs/:id/stop', route(async (req) => { await (await getComputerHome()).cancel(String(req.params.id)); return {}; }));

// This computer, when it works for another Home.
router.get('/api/computers/self', route(async () => ({ self: await selfState() })));
router.post('/api/computers/self/prepare', route(async (req) => {
  if (!phoneOfOwner(req)) throw new ComputerError('owner_phone', 'This phone may not give owner approvals on that computer. Allow it there in Settings > Connections, or use the line to paste instead.');
  return prepareSelf();
}));
router.post('/api/computers/self/join', route(async (req) => {
  if (!phoneOfOwner(req)) throw new ComputerError('owner_phone', 'This phone may not give owner approvals on that computer.');
  const program = executorBundle();
  if (!program) throw new ComputerError('not_built', 'That computer\'s Prometheus does not include this feature yet. Update it first.');
  return { self: await joinHome({ endpoint: text(req.body?.endpoint, 300), homeKey: text(req.body?.homeKey), joinId: text(req.body?.joinId, 40), name: text(req.body?.name, 60) }, program.text) };
}));
router.post('/api/computers/self/leave', route(async () => ({ self: await leaveHome() })));

router.post('/api/computers/:id/remove', route(async (req) => { await (await getComputerHome()).remove(String(req.params.id)); return {}; }));
router.post('/api/computers/:id', route(async (req, res) => {
  const home = await getComputerHome();
  const device = home.find(String(req.params.id));
  const flag = (value: unknown): boolean | undefined => (typeof value === 'boolean' ? value : undefined);
  const change = { paused: flag(req.body?.paused), testsOnly: flag(req.body?.testsOnly), name: typeof req.body?.name === 'string' ? req.body.name : undefined };
  const apply = async (): Promise<void> => { await home.setDevice(device.id, change, { owner: true }); };
  const lifting = (device.paused && change.paused === false) || (device.testsOnly && change.testsOnly === false);
  if (!lifting) { await apply(); return {}; }
  return withOwner(req, res, { title: `Change ${device.name}?`, summary: change.paused === false ? 'Work can run there again.' : 'It can take all kinds of work, not only tests.', detail: device.name, facts: ['Each chat, schedule and agent still needs its own approval.'] }, apply);
}));

return router;
}
export const computersPageRouter = createComputersPageRouter();
