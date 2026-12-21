import fs from 'node:fs';
import path from 'node:path';

export function volumeStatus(dir: string, stat = fs.statfsSync) {
  try {
    const { bsize, blocks, bavail } = stat(dir);
    const total = Number(bsize) * Number(blocks);
    const available = Number(bsize) * Number(bavail);
    if (!Number.isSafeInteger(available) || !Number.isSafeInteger(total) || total <= 0 || available < 0 || available > total) return null;
    const reserve = Math.ceil(Math.min(3 * 1024 ** 3, total * .03));
    const low = Math.min(10 * 1024 ** 3, total * .1);
    return { available, total, reserve, state: available < reserve ? 'critical' : available < low ? 'low' : 'normal' };
  } catch { return null; }
}

// Only preflight native writes. Recovery operations must stay available on a full drive.
export function guardWorkspaceWrite(workspace: string, target: string, incoming: number, measure = volumeStatus) {
  const previous = fs.statSync(target, { throwIfNoEntry: false });
  const history = measure(workspace);
  const snapshotBytes = previous?.isFile() ? previous.size : 0;
  let parent = path.dirname(target);
  while (!fs.existsSync(parent) && parent !== path.dirname(parent)) parent = path.dirname(parent);
  const destination = previous ? target : parent;
  const same = fs.statSync(workspace).dev === fs.statSync(destination).dev;
  const output = same ? history : measure(destination);
  if ((history && history.available - snapshotBytes - (same ? incoming : 0) < history.reserve) ||
      (output && output.available - incoming < output.reserve)) {
    throw Error('Insufficient disk space to preserve Undo. Free space before retrying this write.');
  }
}
