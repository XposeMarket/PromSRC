/** Tokenizing and small file rules shared by the memory indexes, so every index scores the same words. */

export const STOP = new Set(['a','an','and','are','as','at','be','by','for','from','had','has','have','i','if','in','is','it','its','of','on','or','that','the','their','them','they','this','to','was','we','were','what','when','where','who','why','will','with','you','your']);

export function stem(t: string): string { let x = t.toLowerCase(); if (x.endsWith('ing') && x.length > 5) x = x.slice(0, -3); else if (x.endsWith('ed') && x.length > 4) x = x.slice(0, -2); else if (x.endsWith('s') && x.length > 3) x = x.slice(0, -1); return x; }

export function terms(s: string): string[] { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').split(/\s+/).map(v => stem(v.trim())).filter(v => v.length > 2 && !STOP.has(v)); }

export function uniqTop(arr: string[], n: number): string[] { const m = new Map<string, number>(); for (const a of arr) m.set(a, (m.get(a) || 0) + 1); return [...m.entries()].sort((a,b) => b[1]-a[1]).slice(0, n).map(([k]) => k); }

export function lineAtOffset(text: string, offset: number): number {
  const capped = Math.max(0, Math.min(String(text || '').length, offset));
  return String(text || '').slice(0, capped).split('\n').length;
}
