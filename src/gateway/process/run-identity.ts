import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { setImmediate as yieldTurn } from 'node:timers/promises';

export interface RunIdentity { at: number; sessionId: string; codingSessionId: string; finalized: boolean }
const file = 'run-identity.v1.idx';
const MAX = 64 * 1024 * 1024;
const validId = /^[a-zA-Z0-9_.-]{1,256}$/;
const validChat = (s: unknown) => typeof s === 'string' && s.length <= 512 && s === s.trim();

// A checksum detects truncated or mixed generations. It is NOT authorization:
// every returned record must still be checked against the requested chat.
export async function readIdentities(root: string, names: Set<string>) {
  const target = path.join(root, file);
  try {
    const stat = await fs.promises.lstat(target);
    if (!stat.isFile() || stat.size > MAX) return;
    const text = await fs.promises.readFile(target, 'utf8');
    const hash = crypto.createHash('sha256');
    const rows = new Map<string, RunIdentity>();
    const header = text.slice(0, text.indexOf('\n') + 1);
    const scannedAt = Number(header);
    if (!Number.isSafeInteger(scannedAt) || scannedAt <= 0 || scannedAt > Date.now()) return;
    hash.update(header);
    let offset = header.length, removed = 0, last = Infinity;
    while (offset < text.length) {
      const end = text.indexOf('\n', offset);
      if (end < 0) break;
      if (end - offset > 16 * 1024 * 1024) return;
      const line = text.slice(offset, end);
      hash.update(line).update('\n');
      const block = JSON.parse(line);
      if (!Array.isArray(block) || block.length > 2048) return;
      for (const row of block) {
        if (!Array.isArray(row) || row.length !== 4) return;
        const [id, at, sessionId, codingSessionId] = row;
        if (typeof id !== 'string' || !validId.test(id) || !Number.isSafeInteger(at) || at > last ||
            !validChat(sessionId) || !validChat(codingSessionId) || rows.has(id)) return;
        last = at;
        if (names.has(`${id}.json`)) rows.set(id, { at, sessionId, codingSessionId, finalized: true });
        else removed++;
      }
      offset = end + 1;
      await yieldTurn();
    }
    if (hash.digest('hex') !== text.slice(offset)) return;
    return { rows, removed, scannedAt };
  } catch { return; }
}

export async function saveIdentities(root: string, ids: string[], entries: Map<string, RunIdentity>, scannedAt: number) {
  const target = path.join(root, file);
  const tmp = `${target}.${crypto.randomUUID()}.tmp`;
  let owned = false;
  try {
    const fd = await fs.promises.open(tmp, 'wx', 0o600);
    owned = true;
    try {
      const hash = crypto.createHash('sha256');
      const header = `${scannedAt}\n`;
      hash.update(header);
      await fd.writeFile(header);
      let size = header.length, last = Infinity;
      for (let i = 0; i < ids.length; i += 2048) {
        const block = [];
        for (const id of ids.slice(i, i + 2048)) {
          const entry = entries.get(id);
          if (!entry?.finalized || !validId.test(id)) continue;
          const { at, sessionId, codingSessionId } = entry;
          if (at > last) return; // order changed while yielding; skip this generation
          if (!validChat(sessionId) || !validChat(codingSessionId)) continue;
          last = at;
          block.push([id, at, sessionId, codingSessionId]);
        }
        const line = JSON.stringify(block) + '\n';
        size += Buffer.byteLength(line);
        if (size + 64 > MAX) return;
        hash.update(line);
        await fd.writeFile(line);
      }
      await fd.writeFile(hash.digest('hex'));
    } finally { await fd.close(); }
    for (let attempt = 0; ; attempt++) {
      try { await fs.promises.rename(tmp, target); owned = false; return; }
      catch (error: any) {
        if (attempt >= 3 || !['EPERM','EBUSY','EACCES'].includes(error?.code)) return;
        await new Promise(resolve => setTimeout(resolve, 25 << attempt));
      }
    }
  } catch { /* disposable accelerator, not a reason to fail startup */ }
  finally { if (owned) await fs.promises.unlink(tmp).catch(() => {}); }
}
