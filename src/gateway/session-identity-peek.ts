import fs from 'fs';
import { getConfig } from '../config/config';
import { isSafeStorageId } from './storage/storage-paths';
import { getLoadedSession, getSessionPath, normalizeCanvasProjectLink, type CanvasProjectLink } from './session';

export interface SessionWorkspaceIdentity {
  workspace: string;
  canvasProjectRoot: string | null;
  canvasProjectLabel: string | null;
  canvasProjectLink: CanvasProjectLink | null;
}

// Listing endpoints (sidebar branch badges) need four small fields per chat. Reading them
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
