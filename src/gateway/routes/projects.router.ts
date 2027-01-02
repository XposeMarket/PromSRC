/**
 * projects.router.ts — Projects REST API
 *
 * No external dependencies beyond express (already installed).
 * File uploads use the same base64 JSON pattern as canvas.router.ts.
 *
 * Endpoints:
 *   GET    /api/projects
 *   POST   /api/projects                            { name }
 *   POST   /api/projects/reorder                    { ids, projectId? } (top first; projectId scopes chat IDs)
 *   GET    /api/projects/:id
 *   GET    /api/projects/:id/context                (project notes, CONTEXT.md)
 *   PUT    /api/projects/:id/context                { content }
 *   PATCH  /api/projects/:id                        { name?, workspacePath?, instructions?, pinned? } (memorySnapshot: legacy, stored but not used)
 *   DELETE /api/projects/:id?deleteSessions=true|false   (default false: chats are kept, only membership is removed)
 *   POST   /api/projects/:id/sessions               { isOnboarding? }
 *   POST   /api/projects/:id/sessions/attach        { sessionId } (moves an existing chat in; leaves any other project)
 *   DELETE /api/projects/:id/sessions/:sessionId?deleteChat=true|false   (default false: detach only)
 *   GET    /api/projects/:id/files
 *   POST   /api/projects/:id/files                  { filename, content?, base64?, mimeType? }
 *   GET    /api/projects/:id/files/:fileId/content
 *   DELETE /api/projects/:id/files/:fileId
 *
 * Mounted by the gateway route index. Business logic lives in ../projects/project-store.ts.
 */

import { Router, Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

import {
  listSidebarProjects,
  reorderProjectSidebar,
  getProject,
  createProject,
  updateProject,
  deleteProject,
  addSessionToProject,
  attachSessionToProject,
  detachSessionFromProject,
  deleteSessionFromProject,
  resolveAllowedProjectDirectory,
  describeProjectFolderAccess,
  grantProjectFolderAccess,
  revokeProjectFolderAccess,
  addKnowledgeFile,
  removeKnowledgeFile,
  listKnowledgeFiles,
  getKnowledgeFileContent,
  getProjectKnowledgeFilePath,
  getProjectContextContent,
  getProjectContextFilePath,
  pruneUnstartedProjectChats,
  writeProjectNotes,
} from '../projects/project-store.js';
import { getSession, sessionExists, getSessionSummaryById } from '../session.js';
import { hydrateProjectSessions as hydrateProjectSessionsFromIndex } from '../projects/project-session-hydration.js';
import { withPendingChatModel } from '../chat/chat-model-route.js';
import { ComputerError } from '../computers/protocol.js';
import { transferFor } from '../computers/ownership-fence';
import { computerName } from '../computers/tool-def.js';
import { isStorageBoundaryError } from '../storage/storage-paths.js';

import { ownershipAccess } from '../computers/ownership-access';
import { relay } from '../computers/ownership-relay';
const router = Router();
router.post('/api/ownership/:action', ownershipAccess, async (req, res) => {
  try {
    const data = await relay(String(req.params.action), req.body);
    res.json({ success: true, ...data });
  } catch (err: any) {
    const message = String(err?.message || '');
    const safe = !err?.code && /^[A-Za-z0-9 ._-]{1,120}$/.test(message);
    res.status(409).json({ success: false, error: safe ? message : 'Transfer could not be verified. Check both gateways before continuing.' });
  }
});
router.use('/api/projects/:id', (req, res, next) => {
  if (req.method !== 'GET' && transferFor('project', String(req.params.id))) {
    res.status(409).json({ code: 'target_changed', error: 'This project is read-only. Check the transfer destination.' });
    return;
  }
  next();
});

function sendProjectError(res: Response, err: any, fallback: string): void {
  // A folder outside the allowed paths is a user choice to fix, not a server fault.
  const userError = isStorageBoundaryError(err) || err?.code === 'PROJECT_DIR_NOT_ALLOWED' || err?.code === 'PROJECT_DIR_NOT_GRANTABLE' || err instanceof ComputerError;
  res.status(userError ? 400 : 500).json({ error: err?.message || fallback });
}

/** Strict boolean query parsing: only "true" or "false" are accepted. Returns null when invalid. */
function parseStrictBooleanQuery(value: unknown, fallback: boolean): boolean | null {
  if (value === undefined) return fallback;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return null;
}

// Reads the session index only. Loading each chat in full here blocked the
// gateway for seconds on every project list request.
function hydrateProjectSessions(project: any): any {
  return withComputer(hydrateProjectSessionsFromIndex(pruneUnstartedProjectChats(project), (id) => withPendingChatModel(getSessionSummaryById(id))));
}

/** The pages show the computer a project lives on by its name now. */
const withComputer = (project: any): any => (project?.place ? { ...project, place: { ...project.place, name: computerName(project.place.computer) } } : project);

// A folder is text; null/'' mean no folder. Anything else would silently unlink it.
const FOLDER_PATH_ERROR = 'workspacePath must be a folder path (text).';
const isPlace = (value: any): value is { computer: string; folder: string } => typeof value?.computer === 'string' && typeof value?.folder === 'string';
const isFolderPathInput = (value: unknown) => value === undefined || value === null || typeof value === 'string' || isPlace(value);
/** A folder here, or one on another computer, which is looked up there. */
const folderFrom = async (value: unknown) => (isPlace(value) ? (require('../computers/place') as typeof import('../computers/place')).checkedPlace(value.computer, value.folder) : resolveAllowedProjectDirectory(value as string));

router.get('/api/projects', (_req: Request, res: Response) => {
  try { res.json(listSidebarProjects(hydrateProjectSessions)); }
  catch (err: any) { sendProjectError(res, err, 'Failed to list projects'); }
});

router.post('/api/projects/reorder', (req: Request, res: Response) => {
  try {
    if (!reorderProjectSidebar(req.body?.ids, req.body?.projectId)) {
      return res.status(400).json({ error: 'Choose distinct projects or chats in the same project. Refresh and try again.' });
    }
    res.json({ ok: true });
  } catch (err) { sendProjectError(res, err, 'Could not save project order'); }
});

router.post('/api/projects', async (req: Request, res: Response) => {
  try {
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: 'name is required' });
    if (!isFolderPathInput(req.body?.workspacePath)) return res.status(400).json({ error: FOLDER_PATH_ERROR });
    res.status(201).json(withComputer(createProject(name, await folderFrom(req.body?.workspacePath))));
  } catch (err: any) { sendProjectError(res, err, 'Failed to create project'); }
});

// Folder access for project links. Declared before /api/projects/:id so the path isn't
// read as a project id. Granting adds the folder to the file-tool allowed paths.
router.get('/api/projects/folder-access', (req: Request, res: Response) => {
  try { res.json(describeProjectFolderAccess(req.query.path)); }
  catch (err: any) { sendProjectError(res, err, 'Failed to check folder access'); }
});

router.post('/api/projects/folder-access', (req: Request, res: Response) => {
  try { res.json({ ok: true, ...describeProjectFolderAccess(grantProjectFolderAccess(req.body?.path)) }); }
  catch (err: any) { sendProjectError(res, err, 'Failed to allow folder access'); }
});

router.delete('/api/projects/folder-access', (req: Request, res: Response) => {
  try { res.json({ ok: true, ...revokeProjectFolderAccess(req.body?.path ?? req.query.path) }); }
  catch (err: any) { sendProjectError(res, err, 'Failed to remove folder access'); }
});

router.get('/api/projects/:id', (req: Request, res: Response) => {
  try {
    const project = getProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    res.json(hydrateProjectSessions(project));
  } catch (err: any) { sendProjectError(res, err, 'Failed to get project'); }
});

router.get('/api/projects/:id/context', (req: Request, res: Response) => {
  try {
    const content = getProjectContextContent(req.params.id);
    if (content === null) return res.status(404).json({ error: 'Project context not found' });
    // `path` lets a client open the real file (Canvas save writes it) instead of a copy.
    res.json({ filename: 'CONTEXT.md', path: getProjectContextFilePath(req.params.id), content });
  } catch (err: any) { sendProjectError(res, err, 'Failed to read project context'); }
});

// PUT /api/projects/:id/context { content } — replace the project notes (CONTEXT.md)
router.put('/api/projects/:id/context', (req: Request, res: Response) => {
  try {
    const content = req.body?.content;
    if (typeof content !== 'string') return res.status(400).json({ error: 'content must be a string' });
    if (content.length > 200_000) return res.status(400).json({ error: 'Notes are too long' });
    if (!writeProjectNotes(req.params.id, content)) return res.status(404).json({ error: 'Project not found' });
    res.json({ success: true });
  } catch (err: any) { sendProjectError(res, err, 'Failed to save project notes'); }
});

router.patch('/api/projects/:id', async (req: Request, res: Response) => {
  try {
    const updates: any = {};
    if (req.body?.name !== undefined) updates.name = String(req.body.name).trim();
    if (!isFolderPathInput(req.body?.workspacePath)) return res.status(400).json({ error: FOLDER_PATH_ERROR });
    // The same folder on the same computer needs no look there, so the rest can be saved while that computer is off.
    const now = getProject(req.params.id)?.place;
    const wanted = req.body?.workspacePath;
    if (wanted !== undefined && !(now && isPlace(wanted) && wanted.computer === now.computer && wanted.folder === now.folder)) updates.workspacePath = await folderFrom(wanted);
    if (req.body?.instructions !== undefined) updates.instructions = String(req.body.instructions);
    if (req.body?.memorySnapshot !== undefined) updates.memorySnapshot = String(req.body.memorySnapshot);
    if (req.body?.pinned !== undefined) updates.pinnedAt = req.body.pinned === true ? Date.now() : 0;
    const project = updateProject(req.params.id, updates);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    res.json(withComputer(project));
  } catch (err: any) { sendProjectError(res, err, 'Failed to update project'); }
});

// DELETE /api/projects/:id?deleteSessions=true|false (default false: chats are kept and only lose membership)
router.delete('/api/projects/:id', (req: Request, res: Response) => {
  try {
    const deleteSessions = parseStrictBooleanQuery(req.query.deleteSessions, false);
    if (deleteSessions === null) return res.status(400).json({ error: 'deleteSessions must be true or false' });
    const project = getProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const chatCount = project.sessions.length;
    if (!deleteProject(req.params.id, { keepSessions: !deleteSessions })) return res.status(404).json({ error: 'Project not found' });
    res.json({
      success: true,
      deletedSessions: deleteSessions ? chatCount : 0,
      keptSessions: deleteSessions ? 0 : chatCount,
    });
  } catch (err: any) { sendProjectError(res, err, 'Failed to delete project'); }
});

router.post('/api/projects/:id/sessions', async (req: Request, res: Response) => {
  try {
    if (!getProject(req.params.id)) return res.status(404).json({ error: 'Project not found' });
    const sessionId = crypto.randomUUID();
    const isOnboarding = req.body?.isOnboarding === true;
    // The row is pruned automatically if the first message never arrives (failed send).
    addSessionToProject(req.params.id, sessionId, isOnboarding ? 'Getting started' : 'New chat');
    res.status(201).json({ sessionId, projectId: req.params.id });
  } catch (err: any) { sendProjectError(res, err, 'Failed to create session'); }
});

// POST /api/projects/:id/sessions/attach — move an EXISTING chat into this project (removes it from any other project).
router.post('/api/projects/:id/sessions/attach', (req: Request, res: Response) => {
  try {
    const sessionId = String(req.body?.sessionId || '').trim();
    if (!sessionId) return res.status(400).json({ error: 'sessionId is required' });
    const project = attachSessionToProject(req.params.id, sessionId);
    if (!project) return res.status(404).json({ error: 'Project or session not found' });
    res.json({ success: true, projectId: project.id, sessionId });
  } catch (err: any) { sendProjectError(res, err, 'Failed to attach session'); }
});

// DELETE /api/projects/:id/sessions/:sessionId?deleteChat=true|false (default false: detach only; chat is kept)
router.delete('/api/projects/:id/sessions/:sessionId', (req: Request, res: Response) => {
  try {
    const deleteChat = parseStrictBooleanQuery(req.query.deleteChat, false);
    if (deleteChat === null) return res.status(400).json({ error: 'deleteChat must be true or false' });
    const project = getProject(req.params.id);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    if (!project.sessions.some((sess) => sess.id === req.params.sessionId))
      return res.status(404).json({ error: 'Session not found in project' });
    if (deleteChat) {
      const deleted = deleteSessionFromProject(req.params.id, req.params.sessionId);
      return res.json({ success: true, deleted });
    }
    detachSessionFromProject(req.params.id, req.params.sessionId);
    res.json({ success: true, deleted: false });
  } catch (err: any) { sendProjectError(res, err, 'Failed to remove session from project'); }
});

router.get('/api/projects/:id/files', (req: Request, res: Response) => {
  try {
    if (!getProject(req.params.id)) return res.status(404).json({ error: 'Project not found' });
    res.json(listKnowledgeFiles(req.params.id));
  } catch (err: any) { sendProjectError(res, err, 'Failed to list files'); }
});

// POST /api/projects/:id/files — JSON body: { filename, content? } or { filename, base64, mimeType? }
// This mirrors the canvas upload pattern — no multer needed.
router.post('/api/projects/:id/files', (req: Request, res: Response) => {
  try {
    if (!getProject(req.params.id)) return res.status(404).json({ error: 'Project not found' });
    const filename = String(req.body?.filename || '').trim();
    if (!filename) return res.status(400).json({ error: 'filename is required' });

    const safeName = path.basename(filename).replace(/[^a-zA-Z0-9._\-]/g, '_');
    if (!safeName || safeName === '.' || safeName === '..') return res.status(400).json({ error: 'filename is invalid' });
    const absPath = getProjectKnowledgeFilePath(req.params.id, safeName);
    let sizeBytes = 0;

    if (req.body?.base64) {
      const buf = Buffer.from(String(req.body.base64), 'base64');
      fs.writeFileSync(absPath, buf);
      sizeBytes = buf.length;
    } else if (req.body?.content !== undefined) {
      const content = String(req.body.content);
      fs.writeFileSync(absPath, content, 'utf-8');
      sizeBytes = Buffer.byteLength(content, 'utf-8');
    } else {
      return res.status(400).json({ error: 'Either content or base64 is required' });
    }

    const kf = addKnowledgeFile(req.params.id, safeName, absPath, sizeBytes);
    if (!kf) return res.status(500).json({ error: 'Failed to register file' });
    res.status(201).json(kf);
  } catch (err: any) { sendProjectError(res, err, 'Failed to upload file'); }
});

router.get('/api/projects/:id/files/:fileId/content', (req: Request, res: Response) => {
  try {
    const content = getKnowledgeFileContent(req.params.id, req.params.fileId);
    if (content === null) return res.status(404).json({ error: 'File not found' });
    res.json({ content });
  } catch (err: any) { sendProjectError(res, err, 'Failed to read file'); }
});

router.delete('/api/projects/:id/files/:fileId', (req: Request, res: Response) => {
  try {
    if (!removeKnowledgeFile(req.params.id, req.params.fileId))
      return res.status(404).json({ error: 'File not found' });
    res.json({ success: true });
  } catch (err: any) { sendProjectError(res, err, 'Failed to delete file'); }
});

export { router };
