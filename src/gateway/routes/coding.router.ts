import express from 'express';
import path from 'path';
import fs from 'fs';
import { cachedGitRead, primeGitReads, runGitReadAsync, warmGitReads } from '../coding/git-read-cache';
import {
  getCodingWorkspaceSession,
  getCodingWorkspaceSessionAsync,
  gitCommit,
  gitCheckoutBranch,
  gitCreateBranch,
  getGitFileHistory,
  gitListBranches,
  gitRemoteOperation,
  gitCurrentStatus,
  getCodingRepositorySnapshot,
  gitStage,
  gitUnstage,
  resolveCodingRoot,
} from '../coding/workspace-session';
import {
  getCodingWorkspaceContextAsync,
  getCodingWorkspaceDiff,
  getCodingWorkspaceTree,
  findCodingGitRoot,
  type CodingScope,
} from '../coding/workspace-context';
import { callerFor } from '../computers/caller';
import { getComputerHome } from '../computers/runtime';
import { computersEnabled } from '../computers/tool-def';
import { findProjectBySessionId } from '../projects/project-store';
import { getConfig } from '../../config/config.js';
import { getSession, getSessionSummaryById, getWorkspace, sessionExists, getSessionStorageDirectory } from '../session';
import { peekSessionWorkspaceIdentity, singleEditedRepo } from '../session-identity-peek';
import { getConnector, isConnectorConnected } from '../../integrations/connector-registry';

export const router = express.Router();

function resolveRequestCodingRoot(rawRoot: string | undefined, rawSessionId: string | undefined): string {
  const sessionId = String(rawSessionId || '').trim();
  if (!rawRoot && sessionId) {
    const projectRoot = String(findProjectBySessionId(sessionId)?.workspacePath || '').trim();
    if (projectRoot) return resolveCodingRoot(projectRoot);
  }
  if (!rawRoot && sessionId && sessionExists(sessionId)) {
    const sessionWorkspace = String(getWorkspace(sessionId) || '').trim();
    if (sessionWorkspace) return resolveCodingRoot(sessionWorkspace);
  }
  return resolveCodingRoot(rawRoot);
}

/** Cold session files are read without blocking every other gateway request. */
async function resolveRequestCodingRootAsync(rawRoot: string | undefined, rawSessionId: string | undefined): Promise<string> {
  const sessionId = String(rawSessionId || '').trim();
  if (rawRoot || !sessionId) return resolveCodingRoot(rawRoot);
  if (!/^[a-zA-Z0-9_-]+$/.test(sessionId)) return resolveCodingRoot();
  const projectsDir = path.join(getConfig().getConfigDir(), 'projects');
  for (const entry of await fs.promises.readdir(projectsDir).catch(() => [])) {
    if (!/^[a-zA-Z0-9_-]+\.json$/.test(entry)) continue;
    const contents = await fs.promises.readFile(path.join(projectsDir, entry), 'utf8').catch(() => '');
    if (!contents) continue;
    try {
      const project = JSON.parse(contents);
      if (project.sessions?.some((session: { id?: string }) => session.id === sessionId) && project.workspacePath)
        return resolveCodingRoot(project.workspacePath);
    } catch { /* Ignore invalid project records. */ }
  }
  const file = path.join(getSessionStorageDirectory(), `${sessionId}.json`);
  const text = await fs.promises.readFile(file, 'utf8').catch(() => '');
  if (!text) return resolveCodingRoot();
  try { return resolveCodingRoot(String(JSON.parse(text)?.workspace || '')); }
  catch { return resolveCodingRoot(); }
}


function fileIsInsideRoot(root: string, file: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(file));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function resolveDiffRoot(rawRoot: string | undefined, sessionId: string | undefined, file: string): string {
  const resolved = resolveRequestCodingRoot(rawRoot, sessionId);
  // Canvas can open a native/dev-root file whose absolute path is outside the
  // session's default workspace. The mobile canvas resolves that file from its
  // own workspace endpoint; give desktop Coding Diff the same behavior by
  // deriving a Git root (or the file's directory) when the selected root cannot
  // contain the requested absolute file.
  if (path.isAbsolute(file) && !fileIsInsideRoot(resolved, file)) {
    try {
      const gitRoot = findCodingGitRoot(file);
      if (gitRoot) return resolveCodingRoot(gitRoot);
    } catch {}
    return resolveCodingRoot(path.dirname(file));
  }
  return resolved;
}

// Panel reads (status, branch, log, diff) are cached with async refreshers.
// Refresh any expired ones with non-blocking child processes before the
// synchronous assembly below, so an idle-then-switch request does not freeze
// the gateway on `git status` (measured 18.7 s on PromSRC, 503s for everyone).
async function warmPanelGitReads(): Promise<void> {
  try { await warmGitReads(undefined, 20_000); } catch { /* sync path still works */ }
}

router.get('/api/coding/session', async (req, res) => {
  try {
    res.json({
      session: await getCodingWorkspaceSessionAsync(await resolveRequestCodingRootAsync(
        req.query.root ? String(req.query.root) : undefined,
        req.query.sessionId ? String(req.query.sessionId) : undefined,
      )),
    });
  } catch (err: any) {
    res.status(400).json({ error: String(err?.message || err) });
  }
});

/**
 * Return lightweight branch identity for the sidebar's visible chat rows.
 *
 * This deliberately does not make `/api/sessions` run Git for every chat on
 * every refresh.  The desktop sidebar asks for the small batch it currently
 * needs, while the source panel remains the detailed coding-context owner.
 * A branch is considered chat-scoped when the session belongs to a project,
 * has a Canvas root, uses a non-default workspace, or edited one identifiable repo.
 */
router.get('/api/coding/session-metadata', async (req, res) => {
  try {
    const rawSessionIds = Array.isArray(req.query.sessionIds)
      ? req.query.sessionIds.join(',')
      : String(req.query.sessionIds || '');
    const sessionIds = Array.from(new Set(
      rawSessionIds
        .split(/[|,]/)
        .map((value) => value.trim())
        // Index first: one existsSync per id only for chats the session index does not know.
        .filter((value) => value && (getSessionSummaryById(value) !== null || sessionExists(value))),
    )).slice(0, 80);
    const configuredRoot = resolveCodingRoot(getConfig().getWorkspacePath());
    const branchByRoot = new Map<string, Promise<string>>();
    const branchByPlace = new Map<string, Promise<string>>();
    const readBranch = async (root: string) => {
      const args = ['branch', '--show-current'];
      await primeGitReads(root, [{ args }]);
      return cachedGitRead(root, args, () => '', 'trim', () => runGitReadAsync(root, args, { timeout: 5000, mode: 'trim' }));
    };
    const metadataFor = async (sessionId: string) => {
      // Identity and bounded directory hints, not the transcript: getSession() would pull every cold chat in the
      // batch into the session cache (~290 MB retained after one desktop reconnect).
      // A chat known only to the index (transcript missing/unreadable) keeps its project
      // badge: fall back to the configured workspace, as getSession()'s default did.
      const project = findProjectBySessionId(sessionId);
      if (project?.place) {
        // A remote project has no local checkout. Share only the branch, never a chat's permission.
        const absent = { sessionId, connected: false };
        const { computer, folder } = project.place;
        try {
          if (!computersEnabled()) return absent;
          const caller = callerFor(sessionId);
          const home = await getComputerHome();
          if (caller.kind !== 'chat' || !home.mayChat(caller, computer)) return absent;
          const key = JSON.stringify([computer, folder]);
          let pending = branchByPlace.get(key);
          if (!pending) {
            pending = home.lookQuietly(caller, computer, folder).then(look => look?.branch.trim() || '');
            branchByPlace.set(key, pending);
          }
          const branch = await pending;
          if (!branch || branch === 'HEAD' || !home.mayChat(caller, computer)) return absent;
          return { sessionId, connected: true, projectName: project.name, branch };
        } catch {
          return absent;
        }
      }
      const identity = peekSessionWorkspaceIdentity(sessionId) || {
        workspace: configuredRoot,
        changedDirs: [],
        canvasProjectRoot: null,
        canvasProjectLabel: null,
        canvasProjectLink: null,
      };
      const projectRoot = String(project?.workspacePath || '').trim();
      const canvasRoot = String(identity.canvasProjectRoot || '').trim();
      const sessionRoot = String(identity.workspace || '').trim();
      const rawRoot = projectRoot || canvasRoot || sessionRoot;
      const explicitRoot = resolveCodingRoot(rawRoot);
      const root = projectRoot || canvasRoot || path.relative(configuredRoot, explicitRoot) !== ''
        ? explicitRoot : singleEditedRepo(identity.changedDirs, configuredRoot);
      if (!root) return { sessionId, connected: false };
      let pending = branchByRoot.get(root);
      if (!pending) {
        pending = readBranch(root);
        branchByRoot.set(root, pending);
      }
      const branch = await pending.catch(() => '');
      if (!branch) return { sessionId, connected: false };
      return {
        sessionId,
        connected: true,
        root,
        branch,
        projectName: String(project?.name || identity.canvasProjectLabel || '').trim() || undefined,
        repositoryName: String(identity.canvasProjectLink?.github?.repoFullName || path.basename(root) || '').trim() || undefined,
      };
    };
    // A cold chat is still parsed once per file version (460 KB on average, tens of MB for
    // long chats). Mapping all ids in one Promise.all ran every parse back to back before the
    // first await, freezing the gateway ~345 ms per sidebar batch. Yield before each chat so
    // only one parse runs per tick; the Git reads per root still run concurrently.
    const pendingRows: ReturnType<typeof metadataFor>[] = [];
    for (const sessionId of sessionIds) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      const row = metadataFor(sessionId);
      // Observed now so a failure is not an unhandled rejection while later chats load;
      // Promise.all below still rejects with it.
      row.catch(() => undefined);
      pendingRows.push(row);
    }
    res.json({ sessions: await Promise.all(pendingRows) });
  } catch (err: any) {
    res.status(400).json({ error: String(err?.message || err) });
  }
});

router.get('/api/coding/status', (req, res) => {
  try {
    const root = resolveRequestCodingRoot(
      req.query.root ? String(req.query.root) : undefined,
      req.query.sessionId ? String(req.query.sessionId) : undefined,
    );
    res.json({ root, ...gitCurrentStatus(root) });
  } catch (err: any) {
    res.status(400).json({ error: String(err?.message || err) });
  }
});

router.get('/api/coding/repository', (req, res) => {
  try {
    const root = resolveRequestCodingRoot(
      req.query.root ? String(req.query.root) : undefined,
      req.query.sessionId ? String(req.query.sessionId) : undefined,
    );
    res.json({ root, repository: getCodingRepositorySnapshot(root) });
  } catch (err: any) {
    res.status(400).json({ error: String(err?.message || err) });
  }
});

router.get('/api/coding/diff', (req, res) => {
  try {
    const sessionId = req.query.sessionId ? String(req.query.sessionId) : undefined;
    const file = String(req.query.file || '');
    if (!file) {
      res.status(400).json({ error: 'file is required' });
      return;
    }
    const rawRoot = req.query.root ? String(req.query.root) : undefined;
    const root = resolveDiffRoot(rawRoot, sessionId, file);
    res.json(getCodingWorkspaceDiff({
      root,
      file,
      sessionId,
      view: req.query.view === 'staged' ? 'staged' : req.query.view === 'turn' ? 'turn' : 'working',
    }));
  } catch (err: any) {
    res.status(400).json({ error: String(err?.message || err) });
  }
});

router.get('/api/coding/context', async (req, res) => {
  try {
    const sessionId = req.query.sessionId ? String(req.query.sessionId) : undefined;
    const rawPaths = String(req.query.paths || '').trim();
    const paths = rawPaths ? rawPaths.split('|').map((value) => decodeURIComponent(value)).filter(Boolean) : [];
    const scope: CodingScope = req.query.scope === 'project' ? 'project' : 'thread';
    res.json(await getCodingWorkspaceContextAsync({
      sessionId,
      scope,
      root: req.query.root ? String(req.query.root) : undefined,
      paths,
    }));
  } catch (err: any) {
    res.status(400).json({ error: String(err?.message || err) });
  }
});

router.get('/api/coding/tree', (req, res) => {
  try {
    res.json(getCodingWorkspaceTree({
      root: req.query.root ? String(req.query.root) : undefined,
      relativePath: req.query.path ? String(req.query.path) : undefined,
      depth: req.query.depth ? Number(req.query.depth) : 1,
    }));
  } catch (err: any) {
    res.status(400).json({ error: String(err?.message || err) });
  }
});

router.get('/api/coding/branches', (req, res) => {
  try {
    const root = resolveRequestCodingRoot(
      req.query.root ? String(req.query.root) : undefined,
      req.query.sessionId ? String(req.query.sessionId) : undefined,
    );
    res.json({ root, branches: gitListBranches(root) });
  } catch (err: any) {
    res.status(400).json({ error: String(err?.message || err) });
  }
});

router.get('/api/coding/history', (req, res) => {
  try {
    const root = resolveRequestCodingRoot(
      req.query.root ? String(req.query.root) : undefined,
      req.query.sessionId ? String(req.query.sessionId) : undefined,
    );
    const file = String(req.query.file || '');
    if (!file) {
      res.status(400).json({ error: 'file is required' });
      return;
    }
    res.json({ root, file, history: getGitFileHistory(root, file, Number(req.query.limit) || 20) });
  } catch (err: any) {
    res.status(400).json({ error: String(err?.message || err) });
  }
});

function remoteRepoParts(repository: any): { owner: string; repo: string } | null {
  const match = String(repository?.repoFullName || '').trim().match(/^([^/]+)\/([^/]+)$/);
  return match ? { owner: match[1], repo: match[2] } : null;
}

function runGitBranchNameSafe(value: string): boolean {
  const branch = String(value || '').trim();
  return branch.length > 0
    && branch.length <= 200
    && /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(branch)
    && !branch.includes('..')
    && !branch.includes('@{')
    && !branch.endsWith('.')
    && !branch.endsWith('/');
}

function requireCodingConfirmation(req: express.Request, res: express.Response): boolean {
  if (req.body?.confirm === true) return true;
  res.status(409).json({ error: 'This coding action requires explicit confirmation.' });
  return false;
}

router.get('/api/coding/prs', async (req, res) => {
  try {
    const root = resolveRequestCodingRoot(
      req.query.root ? String(req.query.root) : undefined,
      req.query.sessionId ? String(req.query.sessionId) : undefined,
    );
    const repository = getCodingRepositorySnapshot(root);
    const parts = remoteRepoParts(repository);
    const connector = getConnector('github') as any;
    if (repository.provider !== 'GitHub' || !parts || !connector || !isConnectorConnected('github')) {
      res.json({ root, connected: false, prs: [] });
      return;
    }
    const state = req.query.state === 'all' || req.query.state === 'closed' ? String(req.query.state) : 'open';
    const prs = await connector.listPRs(parts.owner, parts.repo, state, 30);
    res.json({
      root,
      connected: true,
      repository: { owner: parts.owner, repo: parts.repo },
      prs: (Array.isArray(prs) ? prs : []).map((pr: any) => ({
        number: Number(pr?.number || 0),
        title: String(pr?.title || 'Pull request').slice(0, 240),
        state: String(pr?.state || state),
        draft: pr?.draft === true,
        author: String(pr?.user?.login || '').slice(0, 120),
        updatedAt: pr?.updated_at,
        url: String(pr?.html_url || ''),
        head: String(pr?.head?.ref || ''),
        base: String(pr?.base?.ref || ''),
      })).filter((pr: any) => pr.number && pr.title),
    });
  } catch (err: any) {
    res.status(400).json({ error: String(err?.message || err) });
  }
});

router.get('/api/coding/checks', async (req, res) => {
  try {
    const root = resolveRequestCodingRoot(
      req.query.root ? String(req.query.root) : undefined,
      req.query.sessionId ? String(req.query.sessionId) : undefined,
    );
    const repository = getCodingRepositorySnapshot(root);
    const parts = remoteRepoParts(repository);
    const connector = getConnector('github') as any;
    const ref = String(req.query.ref || repository.branch || '').trim();
    if (repository.provider !== 'GitHub' || !parts || !ref || !connector || !isConnectorConnected('github')) {
      res.json({ root, connected: false, ref, checks: [] });
      return;
    }
    const checks = await connector.listCheckRuns(parts.owner, parts.repo, ref, 30);
    res.json({
      root,
      connected: true,
      ref,
      checks: (Array.isArray(checks) ? checks : []).map((check: any) => ({
        name: String(check?.name || check?.app?.name || 'Check').slice(0, 180),
        status: String(check?.status || 'unknown'),
        conclusion: String(check?.conclusion || '').slice(0, 80),
        url: String(check?.html_url || check?.details_url || ''),
        startedAt: check?.started_at,
        completedAt: check?.completed_at,
      })),
    });
  } catch (err: any) {
    res.status(400).json({ error: String(err?.message || err) });
  }
});

router.post('/api/coding/branch', (req, res) => {
  try {
    if (!requireCodingConfirmation(req, res)) return;
    const root = resolveCodingRoot(req.body?.root ? String(req.body.root) : undefined);
    const branch = String(req.body?.branch || '').trim();
    if (!branch) {
      res.status(400).json({ error: 'branch is required' });
      return;
    }
    res.json({ root, output: gitCreateBranch(root, branch), status: gitCurrentStatus(root) });
  } catch (err: any) {
    res.status(400).json({ error: String(err?.message || err) });
  }
});

router.post('/api/coding/stage', (req, res) => {
  try {
    if (!requireCodingConfirmation(req, res)) return;
    const root = resolveCodingRoot(req.body?.root ? String(req.body.root) : undefined);
    const files = Array.isArray(req.body?.files) ? req.body.files.map(String).filter(Boolean) : [];
    res.json({ root, output: gitStage(root, files), status: gitCurrentStatus(root) });
  } catch (err: any) {
    res.status(400).json({ error: String(err?.message || err) });
  }
});

router.post('/api/coding/checkout', (req, res) => {
  try {
    if (!requireCodingConfirmation(req, res)) return;
    const root = resolveCodingRoot(req.body?.root ? String(req.body.root) : undefined);
    const branch = String(req.body?.branch || '').trim();
    if (!branch) {
      res.status(400).json({ error: 'branch is required' });
      return;
    }
    res.json({ root, output: gitCheckoutBranch(root, branch), status: gitCurrentStatus(root) });
  } catch (err: any) {
    res.status(400).json({ error: String(err?.message || err) });
  }
});

function remoteRoute(operation: 'push' | 'pull'): express.RequestHandler {
  return async (req, res) => {
    if (!requireCodingConfirmation(req, res)) return;
    const controller = new AbortController();
    const abort = () => controller.abort();
    res.once('close', abort);
    try {
      const root = resolveCodingRoot(req.body?.root ? String(req.body.root) : undefined);
      const output = await gitRemoteOperation(operation, root, String(req.body?.remote || 'origin'), req.body?.branch, controller.signal);
      // Warm branch and status asynchronously after the mutation invalidated the cache.
      await getCodingWorkspaceSessionAsync(root);
      if (!res.destroyed) res.json({ root, output, status: gitCurrentStatus(root) });
    } catch (err: any) {
      if (!res.destroyed) res.status(400).json({ error: String(err?.message || err) });
    } finally {
      res.off('close', abort);
    }
  };
}
router.post('/api/coding/push', remoteRoute('push'));
router.post('/api/coding/pull', remoteRoute('pull'));

router.post('/api/coding/pr', async (req, res) => {
  try {
    if (!requireCodingConfirmation(req, res)) return;
    const root = resolveCodingRoot(req.body?.root ? String(req.body.root) : undefined);
    const repository = getCodingRepositorySnapshot(root);
    const parts = remoteRepoParts(repository);
    const connector = getConnector('github') as any;
    if (repository.provider !== 'GitHub' || !parts || !connector || !isConnectorConnected('github')) throw new Error('GitHub is not connected for this repository');
    const title = String(req.body?.title || '').trim().slice(0, 240);
    const body = String(req.body?.body || '').trim().slice(0, 10000);
    const head = String(req.body?.head || repository.branch || '').trim();
    const base = String(req.body?.base || repository.defaultBranch || 'main').trim();
    if (!title || !head || !base) throw new Error('PR title, head branch, and base branch are required');
    if (!runGitBranchNameSafe(head) || !runGitBranchNameSafe(base)) throw new Error('Invalid PR branch name');
    const pr = await connector.createPullRequest(parts.owner, parts.repo, { title, body, head, base });
    res.json({ root, url: String(pr?.html_url || ''), number: Number(pr?.number || 0), title: String(pr?.title || title) });
  } catch (err: any) {
    res.status(400).json({ error: String(err?.message || err) });
  }
});

router.post('/api/coding/unstage', (req, res) => {
  try {
    if (!requireCodingConfirmation(req, res)) return;
    const root = resolveCodingRoot(req.body?.root ? String(req.body.root) : undefined);
    const files = Array.isArray(req.body?.files) ? req.body.files.map(String).filter(Boolean) : [];
    res.json({ root, output: gitUnstage(root, files), status: gitCurrentStatus(root) });
  } catch (err: any) {
    res.status(400).json({ error: String(err?.message || err) });
  }
});

router.post('/api/coding/commit', (req, res) => {
  try {
    if (!requireCodingConfirmation(req, res)) return;
    const root = resolveCodingRoot(req.body?.root ? String(req.body.root) : undefined);
    const message = String(req.body?.message || '').trim();
    if (!message) {
      res.status(400).json({ error: 'message is required' });
      return;
    }
    res.json({ root, output: gitCommit(root, message), status: gitCurrentStatus(root) });
  } catch (err: any) {
    res.status(400).json({ error: String(err?.message || err) });
  }
});
