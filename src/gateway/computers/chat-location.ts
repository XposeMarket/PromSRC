import { createHash } from 'node:crypto';
import type { Response } from 'express';
import { assertSafeStorageId } from '../storage/storage-paths';
import { getGatewayIdentity } from '../gateway-identity';
import { findProjectBySessionId } from '../projects/project-store';
import { getLoadedSession, getSession, sessionExists } from '../session';
import { transferFor } from './ownership-fence';
import { computerName } from './tool-def';

export function sessionLocation(session: { id: string; computer?: { id: string; folder?: string } | null }) {
  const project = findProjectBySessionId(session.id);
  const executionDeviceId = (project ? project.place?.computer : session.computer?.id) || '';
  const folder = project ? project.place?.folder || project.workspacePath : session.computer?.folder;
  const ownerGatewayId = getGatewayIdentity().gatewayId;
  const placementRevision = createHash('sha256').update(JSON.stringify([ownerGatewayId, session.id, project?.id, executionDeviceId, folder])).digest('hex');
  return {
    ...(project ? { projectId: project.id, projectName: project.name } : {}),
    executionDeviceId, ownerGatewayId, placementRevision,
    computerName: executionDeviceId ? computerName(executionDeviceId) : '',
  };
}
export function destinationChanged(id: string, expected?: unknown) {
  if (transferFor('chat', id)) return true;
  if (expected === undefined) return false;
  if (!expected || typeof expected !== 'object') return true;
  const e = expected as Record<string, unknown>;
  const session = getLoadedSession(id) || (sessionExists(id) ? getSession(id) : { id });
  const current = sessionLocation(session);
  return (e.ownerGatewayId !== undefined && e.ownerGatewayId !== current.ownerGatewayId) || e.projectId !== (current.projectId || '') || e.executionDeviceId !== current.executionDeviceId
    || (e.placementRevision !== undefined && e.placementRevision !== current.placementRevision);
}
export const changedLocation = { success: false, code: 'target_changed', error: 'The destination changed. Reopen the chat and verify its location before sending again.' };

export function admitChatLocation(body: { sessionId?: unknown; expectedLocation?: unknown } | undefined, res: Response): string | undefined {
  try {
    const id = assertSafeStorageId(String(body?.sessionId || 'default'), 'session id');
    if (!destinationChanged(id, body?.expectedLocation)) return id;
    res.status(409).json(changedLocation);
  } catch { res.status(400).json({ error: 'Could not verify chat destination.' }); }
}
