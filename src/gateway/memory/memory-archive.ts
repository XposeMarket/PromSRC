// Facts that left USER.md, SOUL.md or MEMORY.md are kept in memory-archive/*.archive.md.
// This reads those entries back so one can be restored, or erased for good.
import { rewriteArchive } from '../brain-learning/profile-commit';

export interface ArchivedFact {
  id: string;
  /** Fact text with its original date, without id or archive note. */
  text: string;
  /** Empty for entries archived before categories were recorded. */
  category: string;
  note: string;
  children: string[];
  start: number;
  end: number;
}

const NOTE_RE = /\s*\[archived ([^\]]*)\]\s*$/;
const LEADING_ID_RE = /^\[m:([a-z0-9]{4,8})\]\s*/i;
const COMMENT_ID_RE = /\s*<!--\s*m:([a-z0-9]{4,8})\s*-->/i;

export function archiveNote(date: string, category: string, reason: string): string {
  // A "]" in a heading would end the note early.
  const from = category.replace(/[\[\]]/g, ' ').trim();
  return `[archived ${date}: ${reason}${from ? `; from ${from}` : ''}]`;
}

/** Oldest first. Covers entries archived by the memory tool and by the learner. */
export function listArchivedFacts(archive: string): ArchivedFact[] {
  const lines = String(archive || '').split(/\r?\n/);
  const facts: ArchivedFact[] = [];
  for (let start = 0; start < lines.length; start += 1) {
    if (!lines[start].startsWith('- ')) continue;
    let end = start + 1;
    while (end < lines.length && /^[ \t]+\S/.test(lines[end])) end += 1;
    const note = lines[start].match(NOTE_RE)?.[1] || '';
    const body = lines[start].slice(2).replace(NOTE_RE, '');
    const id = (body.match(LEADING_ID_RE) || body.match(COMMENT_ID_RE))?.[1]?.toLowerCase() || '';
    facts.push({
      id,
      text: body.replace(LEADING_ID_RE, '').replace(COMMENT_ID_RE, '').replace(/\s*\[superseded\b[^\]]*\]/gi, '').trim(),
      category: note.match(/; from (.+)$/)?.[1].trim() || '',
      note,
      children: lines.slice(start + 1, end),
      start,
      end,
    });
    start = end - 1;
  }
  return facts;
}

/** Erases every archived copy of this id. Returns how many were removed. */
export function purgeArchivedFact(memoryPath: string, id: string): number {
  let removed = 0;
  rewriteArchive(memoryPath, (archive) => {
    const copies = listArchivedFacts(archive).filter((fact) => fact.id === id);
    removed = copies.length;
    const lines = archive.split('\n');
    for (const copy of copies.reverse()) lines.splice(copy.start, copy.end - copy.start);
    return lines.join('\n');
  });
  return removed;
}
