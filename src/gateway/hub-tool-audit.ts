import { open } from 'node:fs/promises';
import { createInterface } from 'node:readline';

function empty() {
  return { earliest: Infinity, count: 0, reads: 0, writes: 0, failures: 0, sessions: 0,
    days: {} as Record<string, number>, hours: new Map<number, number>(), tools: new Map<string, { count: number; errors: number }>() };
}
// One bounded set of completed/in-flight summaries, never raw lines. The opened file's identity
// prevents an atomic replacement from being mistaken for an append or the previous generation.
const cache = new Map<string, Promise<ReturnType<typeof empty>>>();
export async function readToolAudit(file: string, since: number, until: number) {
  const handle = await open(file, 'r').catch(err => { if (err.code !== 'ENOENT') throw err; return null; });
  if (!handle) return empty();
  let transferred = false;
  try {
    const s = await handle.stat({ bigint: true });
    const key = [file, s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs, since, until].join('|');
    const hit = cache.get(key);
    if (hit) return await hit;
    if (!s.size) return empty();
    const scan = async () => {
      const out = empty(), sessions = new Set<string>();
      const stream = handle.createReadStream({ end: Number(s.size) - 1, autoClose: false });
      const lines = createInterface({ input: stream, crlfDelay: Infinity });
      let n = 0;
      try {
        for await (const line of lines) {
          if ((++n & 511) === 0) await new Promise<void>(r => setImmediate(r));
          let e; try { e = JSON.parse(line); } catch { continue; }
          if (e?.actionType !== 'tool_call') continue;
          const t = Date.parse(e.timestamp || '');
          if (!Number.isFinite(t) || t < since || t >= until) continue;
          out.earliest = Math.min(out.earliest, t);
          const d = new Date(t), day = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
          out.days[day] = (out.days[day] || 0) + 1;
          out.hours.set(d.getHours(), (out.hours.get(d.getHours()) || 0) + 1);
          const session = String(e.sessionId || '').trim(); if (session && session !== 'unknown') sessions.add(session);
          const name = String(e.toolName || '').trim() || 'unknown';
          const row = out.tools.get(name) || { count: 0, errors: 0 };
          row.count++; if (e.error) { row.errors++; out.failures++; } out.tools.set(name, row);
          out.count++; if (e.policyTier === 'read') out.reads++; else out.writes++;
        }
        out.sessions = sessions.size;
        return out;
      } finally { lines.close(); stream.destroy(); }
    };
    transferred = true;
    const pending = scan().finally(() => handle.close());
    cache.set(key, pending);
    if (cache.size > 5) cache.delete(cache.keys().next().value!);
    try { return await pending; } catch (err) { if (cache.get(key) === pending) cache.delete(key); throw err; }
  } finally { if (!transferred) await handle.close(); }
}
