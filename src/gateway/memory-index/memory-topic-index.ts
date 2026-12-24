/** [[topic]] links between memory facts: parsing, indexing and expanding them. Reading MEMORY.md through them is memory-topics.ts. */
import type { MemoryAtom, MemoryAtomMatch } from './memory-atoms.js';

export function normalizeMemoryTopic(value: string): string {
  const topic = String(value || '').normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
  return topic.length > 0 && topic.length <= 80 && /^[\p{L}\p{N}][\p{L}\p{N} ._'-]*$/u.test(topic) ? topic : '';
}
export function memoryTopics(text: string): string[] {
  const topics = new Set<string>();
  for (const match of text.matchAll(/\[\[([^\[\]\r\n]{1,80})\]\]/g)) {
    const topic = normalizeMemoryTopic(match[1]);
    if (topic) topics.add(topic);
    if (topics.size >= 16) break;
  }
  return [...topics];
}
export type MemoryTopicIndex = { atoms: MemoryAtom[]; byTopic: Map<string, MemoryAtom[]> };
export function buildMemoryTopicIndex(atoms: MemoryAtom[]): MemoryTopicIndex {
  const byTopic = new Map<string, MemoryAtom[]>();
  for (const atom of atoms) for (const topic of memoryTopics(atom.rawText)) {
    const entries = byTopic.get(topic) || [];
    entries.push(atom);
    byTopic.set(topic, entries);
  }
  return { atoms, byTopic };
}
export function expandMemoryTopics(index: MemoryTopicIndex, anchors: MemoryAtomMatch[], excluded: Set<string>): MemoryAtomMatch[] {
  const found = new Map<string, MemoryAtomMatch>();
  for (const anchor of anchors.filter(a => a.score >= 0.40).slice(0, 6)) {
    for (const topic of memoryTopics(anchor.atom.rawText)) {
      for (const atom of index.byTopic.get(topic) || []) {
        if (excluded.has(atom.id) || found.has(atom.id)) continue;
        found.set(atom.id, { atom, score: Math.min(anchor.score, 0.65), matchedTerms: [], relation: 'related', relationReason: `topic:${topic}` });
        if (found.size >= 2) return [...found.values()];
      }
    }
  }
  return [...found.values()];
}
export function memoryTopicPointers(index: MemoryTopicIndex, selected: MemoryAtomMatch[]): Array<{ topic: string; remaining: number }> {
  const ids = new Set(selected.map(m => m.atom.id));
  const topics = new Set(selected.flatMap(m => memoryTopics(m.atom.rawText)));
  return [...topics].slice(0, 4).map(topic => ({ topic, remaining: (index.byTopic.get(topic) || []).filter(a => !ids.has(a.id)).length })).filter(p => p.remaining > 0);
}
