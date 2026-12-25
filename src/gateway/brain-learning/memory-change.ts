import {
  findMemoryBulletById,
  removeMemoryBulletById,
  replaceMemoryBulletById,
  writeMemoryFact,
  categoryMayConflict,
  isPoisonMemoryFact,
  renderMemoryIdsForPrompt,
} from '../memory-index/memory-recall';
import { archiveNote } from '../memory/memory-archive';
import { digest, type Case, type Operation } from './journal';
import { bullets, memoryIntent } from './observe';
export interface MemoryDraft {
  before: string;
  next: string;
  id: string;
  removed: string;
  added: string;
  archive: string[];
}
// Never run the migrating memory_read path for a preview, and never silently
// sweep neighbouring facts, children, backlinks, project exceptions or scopes.
export function draftMemory(
  c: Pick<Case, 'kind' | 'at' | 'id' | 'target'>,
  source: string,
  raw: string,
): MemoryDraft | undefined {
  const m = memoryIntent(source),
    date = new Date(c.at).toISOString().slice(0, 10);
  const rows = bullets(raw);
  const before = digest(raw);
  if (c.kind === 'add' && m?.kind === 'add') {
    if (!m.value || raw.toLowerCase().includes(m.value.toLowerCase()) || isPoisonMemoryFact(m.value)) return;
    // Nobody reviews this write, so a possible contradiction stops it instead of leaving both facts.
    if (categoryMayConflict(raw, 'preferences', m.value)) return;
    const write = writeMemoryFact(raw || '# User\n\n---\n', 'preferences', m.value, date);
    if (write.flaggedAsUntrusted || write.nearDuplicates.some((d) => d.score >= 0.85))
      return;
    const id = digest([c.id, before]).slice(0, 5);
    if (raw.includes(`m:${id}`)) return;
    const next = write.content.replace(`<!-- m:${write.id} -->`, `<!-- m:${id} -->`);
    const added = findMemoryBulletById(next, id)?.line;
    if (!added || !renderMemoryIdsForPrompt(next).includes(m.value)) return;
    return { before, next, id, removed: '', added, archive: [] };
  }
  const duplicate = c.kind === 'duplicate';
  if (!duplicate && (!m || m.kind !== c.kind)) return;
  const matches = rows.filter((r) => (duplicate ? r.id === c.target : r.value === m!.old));
  if (matches.length !== 1) return;
  const { id, value, section, line } = matches[0];
  if (
    !/^(preferences|communication_style|projects)$/i.test(section) ||
    /except|unless|only when|do not|never|\[\[|memory-status:/i.test(value)
  )
    return;
  if (duplicate && rows.filter((r) => r.value === value && r.section === section).length !== 2) return;
  if (raw.split(`m:${id}`).length !== 2 || raw.includes(`[m:${id}]`)) return;
  const removed = removeMemoryBulletById(raw, id);
  if (removed.removedLines?.length !== 1) return;
  let next = removed.content,
    added = '';
  if (c.kind === 'replace') {
    if (!m?.value || isPoisonMemoryFact(m.value) || raw.includes(m.value)) return;
    next = replaceMemoryBulletById(raw, id, m.value, date).content;
    added = findMemoryBulletById(next, id)?.line || '';
    if (!added) return;
  }
  if (next === raw || (!duplicate && bullets(next).some((r) => r.value === value))) return;
  return { before, next, id, removed: line, added, archive: [archiveNote(date, section, c.kind), line] };
}
// Recreate the preimage from the canonical noncurrent archive only. Refuse
// absent history, displaced neighbours and edited targets rather than guessing.
export function reverseMemory(op: Operation, raw: string, archive: string): MemoryDraft | undefined {
  if (!op.item || digest(raw) !== op.after) return;
  const id = op.item,
    active = findMemoryBulletById(raw, id),
    live = active?.line || '';
  const marker = `<!-- profile-op:${op.id}:${op.after} -->`;
  const archived = archive.split(marker)[1]?.split('\n')[2] || '';
  if (op.archive && digest(archived) !== op.archive) return;
  const restored = op.archive ? archived : '';
  const offset = Number(op.proof);
  if (!Number.isSafeInteger(offset) || offset < 0) return;
  const changed = op.family?.split(',').map(Number);
  if (!changed || changed.length !== 2) return;
  const [length, ending] = changed;
  const replaced = restored + (ending === 2 ? '\r\n' : ending === 1 ? '\n' : '');
  const next = raw.slice(0, offset) + replaced + raw.slice(offset + length);
  if (digest(next) !== op.before) return;
  return {
    id,
    before: op.after,
    next,
    removed: live,
    added: restored,
    archive: active ? [archiveNote(new Date().toISOString().slice(0, 10), active.category, 'undo'), live] : [],
  };
}
export function inverseMetadata(raw: string, d: MemoryDraft) {
  let offset = 0,
    ending = 0;
  if (d.removed) {
    offset = raw.indexOf(d.removed);
    const tail = raw.slice(offset + d.removed.length);
    ending = tail.startsWith('\r\n') ? 2 : tail.startsWith('\n') ? 1 : 0;
  } else while (offset < raw.length && raw[offset] === d.next[offset]) offset++;
  const length = d.next.length - raw.length + d.removed.length + ending;
  const meta = {
    proof: String(offset),
    family: `${length},${ending}`,
    archive: d.removed ? digest(d.removed) : undefined,
  };
  if (
    d.next.slice(0, offset) +
      raw.slice(offset, offset + d.removed.length + ending) +
      d.next.slice(offset + length) !==
    raw
  )
    throw Error('Cannot reverse this profile layout');
  return meta;
}
