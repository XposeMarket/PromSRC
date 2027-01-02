import * as fs from 'node:fs';
import * as path from 'node:path';
import { getConfig } from '../../config/config';
import { assertSafeStorageId, resolveConfinedStoragePath } from '../storage/storage-paths';
import type { Handoff } from './ownership';

// The gateway loads the small, private fence directory once, before the first
// store access. Only the owning gateway may make a transition while running.
const byRoot = new Map<string, Map<string, Handoff>>();
function fences(root: string) {
  const cached = byRoot.get(root);
  if (cached) return cached;
  const dir = resolveConfinedStoragePath(root, 'ownership/fences');
  const map = new Map<string, Handoff>();
  if (fs.existsSync(dir)) for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const record = JSON.parse(fs.readFileSync(resolveConfinedStoragePath(dir, name), 'utf8'));
    if (!record.plan?.id || !Array.isArray(record.keys)) throw new Error('Invalid transfer fence');
    for (const key of record.keys) {
      if (map.has(key)) throw new Error('Conflicting transfer fences');
      map.set(key, record.plan);
    }
  }
  byRoot.set(root, map);
  return map;
}
export function transferFor(kind: Handoff['kind'], id: string, root = getConfig().getConfigDir()) {
  return fences(root).get(`${kind}:${id}`);
}
export function assertWritable(kind: Handoff['kind'], id: string, root = getConfig().getConfigDir()) {
  const plan = transferFor(kind, id, root);
  if (plan) throw Object.assign(new Error('This item is read-only during or after transfer. Check its destination.'), { code: 'target_changed', status: 409, transferId: plan.id });
}
export function fence(root: string, plan: Handoff, members: string[]) {
  const keys = [...new Set([`${plan.kind}:${assertSafeStorageId(plan.subject)}`, ...members.map(id => `chat:${assertSafeStorageId(id)}`)])].sort();
  const map = fences(root);
  const record = JSON.stringify({ plan, keys });
  const dest = resolveConfinedStoragePath(root, `ownership/fences/${assertSafeStorageId(plan.id)}.json`);
  if (fs.existsSync(dest)) {
    if (fs.readFileSync(dest, 'utf8') !== record) throw new Error('Transfer membership changed');
    return;
  }
  if (keys.some(key => map.has(key))) throw new Error('Transfer already in progress');
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(dest, 'wx', 0o600);
  try { fs.writeFileSync(fd, record); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  for (const key of keys) map.set(key, plan);
}
export function unfence(root: string, plan: Handoff) {
  const map = fences(root);
  const dest = resolveConfinedStoragePath(root, `ownership/fences/${assertSafeStorageId(plan.id)}.json`);
  if (fs.existsSync(dest)) {
    const saved = JSON.parse(fs.readFileSync(dest, 'utf8'));
    if (JSON.stringify(saved.plan) !== JSON.stringify(plan)) throw new Error('Different transfer owns this fence');
    fs.unlinkSync(dest);
  }
  for (const [key, value] of map) if (value.id === plan.id) map.delete(key);
}
