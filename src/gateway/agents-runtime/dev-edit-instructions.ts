/** What an approved source-edit session is told to verify or apply after a write. */
import { getDevSourceEditGrant } from '../dev-source-approvals.js';
import { DEV_SRC_SELF_EDIT_MODE, DEV_SRC_SELF_EDIT_REPAIR_MODE } from '../proposals/dev-src-self-edit.js';
import { resolveTaskForSession } from './session-ownership';

function getSourceVerificationCommandForSession(sessionId: string): string {
  const task = resolveTaskForSession(sessionId);
  const explicit = String(
    task?.proposalExecution?.canonicalBuildCommand
    || task?.proposalExecution?.repairContext?.canonicalBuildCommand
    || '',
  ).trim();
  if (explicit) return explicit;
  const mode = task?.proposalExecution?.mode;
  return mode === DEV_SRC_SELF_EDIT_MODE || mode === DEV_SRC_SELF_EDIT_REPAIR_MODE
    ? 'npm run build:backend'
    : 'npm run build';
}

export function getPromApplySurfacesForFiles(files: string[]): string[] {
  const surfaces = new Set<string>();
  for (const raw of files || []) {
    const file = String(raw || '').replace(/\\/g, '/').trim();
    if (file.startsWith('src/')) surfaces.add('backend');
    if (file.startsWith('web-ui/src/mobile/')) surfaces.add('mobile');
    else if (file.startsWith('web-ui/')) surfaces.add('web-ui');
  }
  return Array.from(surfaces);
}

export function formatPromApplyDevChangesInstruction(files: string[], reason: string, mode: 'verify_only' | 'apply_live' = 'apply_live', devEditId?: string): string {
  const surfaces = getPromApplySurfacesForFiles(files);
  const safeReason = String(reason || 'Approved Prometheus dev source edits').replace(/"/g, '\\"');
  const idPart = devEditId ? `, dev_edit_id:"${String(devEditId).replace(/"/g, '\\"')}"` : '';
  const filesPart = files.length ? `, affected_files:${JSON.stringify(files)}` : '';
  return `prom_apply_dev_changes({changed_surfaces:${JSON.stringify(surfaces.length ? surfaces : ['backend'])}, mode:"${mode}", reason:"${safeReason}"${idPart}${filesPart}})`;
}

export function getPostSourceEditInstructionForSession(sessionId: string, files: string[]): string {
  const task = resolveTaskForSession(sessionId);
  const mode = task?.proposalExecution?.mode;
  if (mode === DEV_SRC_SELF_EDIT_MODE || mode === DEV_SRC_SELF_EDIT_REPAIR_MODE) {
    return `Pending: run sandbox verification "${getSourceVerificationCommandForSession(sessionId)}" before finalizing.`;
  }
  const grant = getDevSourceEditGrant(sessionId);
  const scopedFiles = files.length ? files : (grant?.allowedFiles || []);
  const surfaces = getPromApplySurfacesForFiles(scopedFiles);
  const surfaceText = (surfaces.length ? surfaces : ['backend']).join(',');
  const idText = grant?.devEditId ? ` dev_edit_id=${grant.devEditId}` : '';
  const tagText = grant?.plan?.completionNoteTag || 'dev_edit_complete';
  return `Pending: prom_apply_dev_changes verify_only then apply_live readiness; surfaces=${surfaceText}; write_note tag=${tagText} only after the coordinator reports the shared batch live.${idText} If an approved file is queued behind another edit, use dev_source_edit action=await_files and reread it after handoff.`;
}
