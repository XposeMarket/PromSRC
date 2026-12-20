import express from 'express';
import { getProcessSupervisor } from '../process/supervisor';
import { validateShellRequest } from '../../tools/shell.js';
import { runTerminal } from '../terminal-service';
import type { ProcessShell } from '../process/types';
import { router as contextWindowPressureRouter } from './context-window-pressure.router';
import { isDirectLoopbackRequest } from '../gateway-auth';
import { getConfig } from '../../config/config';
import { clampTerminalSize, isUserTerminal, resolveInteractiveShell, resolveTerminalCwd } from '../process/user-terminal';
import path from 'path';

// A user terminal is a live shell on this computer. Opening or typing into one
// is limited to direct requests from this machine (the desktop app / local web
// UI), never a phone over Tailscale Funnel or another reverse proxy.
const USER_TERMINAL_LOCAL_ONLY = 'Terminals can only be used from Prometheus on this computer.';

function userTerminalBlocked(req: express.Request, runId: string): boolean {
  return isUserTerminal(getProcessSupervisor().get(runId)) && !isDirectLoopbackRequest(req);
}

export const router = express.Router();

// Runtime observability endpoints share this already-authenticated router. Keep
// context pressure separate from the large chat router so it can report the
// session compaction gate without changing the next-call breakdown contract.
router.use(contextWindowPressureRouter);

function normalizeLimit(value: unknown, fallback = 100): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(1, Math.min(500, Math.floor(parsed)));
}

function normalizeMaxChars(value: unknown, fallback = 200_000): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(1000, Math.min(1_000_000, Math.floor(parsed)));
}

router.get('/api/processes', async (req, res) => {
  const limit = normalizeLimit(req.query.limit);
  const supervisor = getProcessSupervisor();
  await supervisor.ready();
  // Optional session filter (source panel): returns that chat's runs instead of
  // the newest N across every chat (~400 KB per call on a busy install).
  const sessionId = String(req.query.sessionId || '').trim();
  if (sessionId) {
    res.json({ runs: supervisor.listForSession(sessionId, limit) });
    return;
  }
  res.json({ runs: supervisor.list(limit) });
});

router.post('/api/processes', async (req, res) => {
  try {
    const body = req.body || {};
    const validation = validateShellRequest({
      command: String(body.command || ''),
      cwd: body.cwd ? String(body.cwd) : undefined,
    });
    if (!validation.ok) {
      res.status(403).json({ error: validation.result.error || 'Command rejected by shell policy' });
      return;
    }
    const result = await runTerminal({
      command: validation.command,
      cwd: validation.cwd,
      workspacePath: validation.cwd,
      mode: body.background === true || body.mode === 'background' ? 'background' : 'foreground',
      shell: body.shell ? String(body.shell) as ProcessShell : 'auto',
      pty: body.pty === true,
      title: body.title ? String(body.title) : undefined,
      sessionId: body.sessionId ? String(body.sessionId) : undefined,
      taskId: body.taskId ? String(body.taskId) : undefined,
      codingSessionId: body.codingSessionId ? String(body.codingSessionId) : undefined,
      approvalId: body.approvalId ? String(body.approvalId) : undefined,
      rerunOf: body.rerunOf ? String(body.rerunOf) : undefined,
      timeoutMs: body.timeoutMs == null ? undefined : Number(body.timeoutMs),
      noOutputTimeoutMs: body.noOutputTimeoutMs == null ? undefined : Number(body.noOutputTimeoutMs),
      stdin: body.stdinMode === 'pipe' || body.stdin === true,
      input: body.input == null ? undefined : String(body.input),
    });
    if (result.exit) {
      res.json({ run: getProcessSupervisor().get(result.run.runId), exit: result.exit });
      return;
    }
    res.json({ run: result.run.record });
  } catch (err: any) {
    res.status(400).json({ error: String(err?.message || err) });
  }
});

// Open an interactive terminal (the person's own shell) for a chat.
router.post('/api/processes/terminal', async (req, res) => {
  if (!isDirectLoopbackRequest(req)) {
    res.status(403).json({ error: USER_TERMINAL_LOCAL_ONLY });
    return;
  }
  const sessionId = String(req.body?.sessionId || '').trim();
  if (!sessionId) {
    res.status(400).json({ error: 'sessionId is required' });
    return;
  }
  try {
    const supervisor = getProcessSupervisor();
    await supervisor.ready();
    const shell = await resolveInteractiveShell();
    const cwd = resolveTerminalCwd(req.body?.cwd);
    const size = clampTerminalSize(req.body?.cols, req.body?.rows);
    const run = await supervisor.spawn({
      command: shell.label,
      cwd,
      mode: 'background',
      pty: true,
      interactive: shell,
      owner: 'user',
      sessionId,
      title: `${shell.short} · ${path.basename(cwd) || cwd}`,
      captureOutput: false,
      ...size,
    });
    res.json({ run: run.record });
  } catch (err: any) {
    res.status(400).json({ error: String(err?.message || err) });
  }
});

router.post('/api/processes/:runId/resize', (req, res) => {
  const { cols, rows } = clampTerminalSize(req.body?.cols, req.body?.rows);
  const supervisor = getProcessSupervisor();
  const runId = String(req.params.runId || '');
  const ok = supervisor.resize(runId, cols, rows);
  if (!ok && supervisor.isCarried(runId)) { res.status(409).json({ ok: false, error: 'owned_by_draining_gateway' }); return; }
  res.json({ ok });
});

router.get('/api/processes/:runId', (req, res) => {
  const run = getProcessSupervisor().get(String(req.params.runId || ''));
  if (!run) {
    res.status(404).json({ error: 'run not found' });
    return;
  }
  // User terminals show whether Prom's typing asks first (Default) or not (Lite).
  if (!isUserTerminal(run)) { res.json({ run }); return; }
  const approvalMode = (getConfig().getConfig() as any)?.tools?.permissions?.shell?.approval_mode === 'lite' ? 'lite' : 'default';
  res.json({ run, approvalMode });
});

router.get('/api/processes/:runId/log', (req, res) => {
  const maxChars = normalizeMaxChars(req.query.maxChars, 200_000);
  res.json(getProcessSupervisor().log(String(req.params.runId || ''), maxChars));
});

router.post('/api/processes/:runId/rerun', async (req, res) => {
  try {
    const previous = getProcessSupervisor().get(String(req.params.runId || ''));
    if (!previous) {
      res.status(404).json({ error: 'run not found' });
      return;
    }
    if (isUserTerminal(previous)) {
      // Reopen a user terminal through POST /api/processes/terminal instead.
      res.status(400).json({ error: 'Use Reopen to start a new terminal.' });
      return;
    }
    const result = await runTerminal({
      command: previous.command,
      cwd: previous.cwd,
      workspacePath: previous.workspacePath || previous.cwd,
      mode: req.body?.mode === 'background' || previous.mode === 'background' ? 'background' : 'foreground',
      shell: previous.shell || 'auto',
      pty: previous.pty === true,
      title: previous.title || previous.command,
      sessionId: previous.sessionId,
      taskId: previous.taskId,
      codingSessionId: previous.codingSessionId,
      rerunOf: previous.runId,
      timeoutMs: req.body?.timeoutMs == null ? undefined : Number(req.body.timeoutMs),
      noOutputTimeoutMs: req.body?.noOutputTimeoutMs == null ? undefined : Number(req.body.noOutputTimeoutMs),
      stdin: previous.stdinOpen === true,
    });
    res.json({ run: result.run.record, exit: result.exit });
  } catch (err: any) {
    res.status(400).json({ error: String(err?.message || err) });
  }
});

for (const action of ['kill', 'write', 'submit', 'close'] as const) {
  router.post(`/api/processes/:runId/${action}`, (req, res) => {
    const runId = String(req.params.runId || '');
    if (userTerminalBlocked(req, runId)) {
      res.status(403).json({ ok: false, error: USER_TERMINAL_LOCAL_ONLY });
      return;
    }
    const supervisor = getProcessSupervisor();
    const data = String(req.body?.data || '');
    const ok = action === 'kill' ? supervisor.cancel(runId)
      : action === 'close' ? supervisor.closeStdin(runId)
      : supervisor.write(runId, data, action === 'submit');
    // Status only: a draining gateway keeps control of its own commands.
    if (!ok && supervisor.isCarried(runId)) { res.status(409).json({ ok: false, error: 'owned_by_draining_gateway' }); return; }
    res.json({ ok });
  });
}
