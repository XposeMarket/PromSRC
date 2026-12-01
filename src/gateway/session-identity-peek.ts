import fs from 'fs';
import path from 'path';
import { findGitRootByWalk } from './coding/git-read-cache';
import { getConfig } from '../config/config';
import { isSafeStorageId } from './storage/storage-paths';
import { getLoadedSession, getSessionPath, normalizeCanvasProjectLink, type CanvasProjectLink } from './session';

export interface SessionWorkspaceIdentity {
  workspace: string;
  changedDirs: string[];
  canvasProjectRoot: string | null;
  canvasProjectLabel: string | null;
  canvasProjectLink: CanvasProjectLink | null;
}

// Retain only directory hints from the latest structured editing turn, never messages or diffs.
function latestChangedDirs(history: any): string[] {
  if (!Array.isArray(history)) return [];
  for (let i = history.length - 1; i >= 0; i--) {
    const files = history[i]?.role === 'assistant' && history[i]?.fileChanges?.files;
    if (!Array.isArray(files) || !files.length) continue;
    if (files.length > 128) return []; // Don't guess based on part of a large turn.
    const dirs = new Set<string>();
    for (const file of files) {
      const p = file?.path;
      if (typeof p === 'string' && path.isAbsolute(p) && !/^[\\/]{2}/.test(p)) dirs.add(path.dirname(p));
    }
    return dirs.size <= 24 ? [...dirs] : [];
  }
  return [];
}

export function singleEditedRepo(dirs: string[], defaultRoot: string): string | null {
  let match: string | null = null;
  for (const dir of dirs) {
    const root = findGitRootByWalk(dir);
    if (!root) continue;
    const rel = path.relative(root, defaultRoot);
    if (!rel || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel))) continue;
    if (match && path.relative(match, root) !== '') return null;
    match = root;
  }
  return match;
}

// Listing endpoints (sidebar branch badges) need only lightweight identity per chat. Reading them
// through getSession() pulled up to 80 cold transcripts per sidebar batch into the session
// cache: ~290 MB of retained heap right after the desktop reconnected (measured 2026-11-28).
// Cold chats are parsed once per file version and only these fields are kept.
const SESSION_IDENTITY_MEMO_MAX = 2000;
const sessionIdentityMemo = new Map<string, { mtimeMs: number; size: number; value: SessionWorkspaceIdentity }>();

/**
 * Workspace and Canvas identity of one chat without loading its transcript into the
 * session cache. A chat that is already loaded answers from memory, unsaved changes
 * included. Returns null for unsafe ids and chats without a readable file.
 */
export function peekSessionWorkspaceIdentity(id: string): SessionWorkspaceIdentity | null {
  const sessionId = String(id || '').trim();
  if (!isSafeStorageId(sessionId)) return null;
  const cached = getLoadedSession(sessionId);
  if (cached) {
    return {
      changedDirs: latestChangedDirs(cached.history),
      workspace: cached.workspace || getConfig().getWorkspacePath(),
      canvasProjectRoot: cached.canvasProjectRoot || null,
      canvasProjectLabel: cached.canvasProjectLabel || null,
      canvasProjectLink: cached.canvasProjectLink || null,
    };
  }
  const filePath = getSessionPath(sessionId);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    sessionIdentityMemo.delete(sessionId);
    return null;
  }
  const memo = sessionIdentityMemo.get(sessionId);
  if (memo && memo.mtimeMs === stat.mtimeMs && memo.size === stat.size) return memo.value;
  let data: any;
  try {
    data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch {
    return null;
  }
  // Same normalization as getSession().
  const value: SessionWorkspaceIdentity = {
    changedDirs: latestChangedDirs(data?.history),
    workspace: data?.workspace || getConfig().getWorkspacePath(),
    canvasProjectRoot: typeof data?.canvasProjectRoot === 'string' && data.canvasProjectRoot.trim() ? data.canvasProjectRoot : null,
    canvasProjectLabel: typeof data?.canvasProjectLabel === 'string' && data.canvasProjectLabel.trim() ? data.canvasProjectLabel : null,
    canvasProjectLink: normalizeCanvasProjectLink(data?.canvasProjectLink),
  };
  sessionIdentityMemo.delete(sessionId);
  sessionIdentityMemo.set(sessionId, { mtimeMs: stat.mtimeMs, size: stat.size, value });
  if (sessionIdentityMemo.size > SESSION_IDENTITY_MEMO_MAX) {
    const oldest = sessionIdentityMemo.keys().next().value;
    if (oldest !== undefined) sessionIdentityMemo.delete(oldest);
  }
  return value;
}
