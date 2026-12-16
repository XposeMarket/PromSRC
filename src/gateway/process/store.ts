import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import type { ProcessRunRecord } from './types';

const RENAME_RETRY_DELAYS_MS = [5, 10, 20, 40, 80, 160];

function isRetryableRenameError(error: unknown): boolean {
  const code = String((error as NodeJS.ErrnoException)?.code || '').toUpperCase();
  return code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function renameWithRetries(source: string, target: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(source, target);
      return;
    } catch (error) {
      if (!isRetryableRenameError(error) || attempt >= RENAME_RETRY_DELAYS_MS.length) {
        throw error;
      }
      sleepSync(RENAME_RETRY_DELAYS_MS[attempt]);
    }
  }
}

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

function safeFileName(value: string): string {
  return String(value || '').replace(/[^a-zA-Z0-9_.-]/g, '_');
}

/** Runs whose record can still change; they always stay resident. */
function isUnfinished(record: ProcessRunRecord): boolean {
  return record.state === 'starting' || record.state === 'running' || record.state === 'exiting';
}

import { readIdentities, saveIdentities, type RunIdentity as ProcessRunIndexEntry } from './run-identity';

// Full records stay resident only for the newest runs, unfinished runs and a small
// recently-opened set. Every other run is indexed (id, start time, chat) and read from disk
// when asked for. Keeping every historical record resident grew with the store forever:
// 78k terminal runs held ~550 MB of gateway heap (measured 2026-11-28).
export const PROCESS_STORE_RESIDENT_NEWEST = 500; // listRecords() cap and the stale-run sweep
export const PROCESS_STORE_RESIDENT_RECENT = 200;
const RESIDENT_TRIM_AT = 2 * (PROCESS_STORE_RESIDENT_NEWEST + PROCESS_STORE_RESIDENT_RECENT);

export class ProcessRunStore {
  readonly rootDir: string;
  readonly recordsDir: string;
  readonly logsDir: string;
  // Every known run, newest-first order source. Small per entry; chat ids are pooled.
  private readonly index = new Map<string, ProcessRunIndexEntry>();
  // Full records held in memory (bounded by trimResident()).
  private readonly recordCache = new Map<string, ProcessRunRecord>();
  // Resident ids by last open/write, least recent first.
  private readonly touched = new Map<string, true>();
  private readonly chatIdPool = new Map<string, string>();
  // Resident count that triggers a trim. Grows with unfinished runs (never evicted) so a
  // store full of them trims every ~700 additions, not on every write.
  private residentLimit = RESIDENT_TRIM_AT;
  private trimCount = 0;
  private primePromise: Promise<void> | null = null;
  // Newest-first order of the index, rebuilt lazily. Sorting
  // ~25k records with Date.parse inside the comparator blocked the gateway
  // ~280 ms on every /api/processes call (measured 2026-10-01).
  // Holds run ids, so output-driven record rewrites (same startedAt) and new
  // runs (newest) keep the order without a re-sort.
  private sortedIds: string[] | null = null;

  private pooledChatId(value: unknown): string {
    const text = String(value || '').trim();
    if (!text) return '';
    const pooled = this.chatIdPool.get(text);
    if (pooled !== undefined) return pooled;
    this.chatIdPool.set(text, text);
    return text;
  }

  private touch(runId: string): void {
    this.touched.delete(runId);
    this.touched.set(runId, true);
  }

  private remember(record: ProcessRunRecord, touch = true): void {
    const at = Date.parse(record.startedAt) || 0;
    const previous = this.index.get(record.runId);
    this.index.set(record.runId, {
      at,
      finalized: !isUnfinished(record),
      sessionId: this.pooledChatId(record.sessionId),
      codingSessionId: this.pooledChatId((record as any).codingSessionId),
    });
    this.recordCache.set(record.runId, record);
    if (touch) this.touch(record.runId);
    if (this.sortedIds) {
      if (previous) {
        if (previous.at !== at) this.sortedIds = null;
      } else {
        const first = this.sortedIds.length ? this.index.get(this.sortedIds[0]) : undefined;
        if (!first || at >= first.at) this.sortedIds.unshift(record.runId);
        else this.sortedIds = null;
      }
    }
    if (this.recordCache.size > this.residentLimit) this.trimResident();
  }

  /** Drops full records that are not newest, unfinished or recently opened. The index stays. */
  private trimResident(): void {
    this.trimCount += 1;
    const keep = new Set<string>();
    const byNewest = Array.from(this.recordCache.keys())
      .sort((a, b) => (this.index.get(b)?.at || 0) - (this.index.get(a)?.at || 0));
    for (let i = 0; i < byNewest.length && i < PROCESS_STORE_RESIDENT_NEWEST; i += 1) keep.add(byNewest[i]);
    let pinned = 0;
    for (const [id, record] of this.recordCache) {
      if (!isUnfinished(record) || keep.has(id)) continue;
      keep.add(id);
      pinned += 1;
    }
    this.residentLimit = RESIDENT_TRIM_AT + pinned;
    const touchedIds = Array.from(this.touched.keys());
    for (let i = touchedIds.length - 1, recent = 0; i >= 0 && recent < PROCESS_STORE_RESIDENT_RECENT; i -= 1) {
      const id = touchedIds[i];
      if (keep.has(id) || !this.recordCache.has(id)) continue;
      keep.add(id);
      recent += 1;
    }
    for (const id of byNewest) {
      if (keep.has(id)) continue;
      this.recordCache.delete(id);
      this.touched.delete(id);
    }
  }

  private sortedOrder(): string[] {
    if (this.sortedIds) return this.sortedIds;
    const keyed = Array.from(this.index, ([id, entry]) => ({ id, at: entry.at }));
    keyed.sort((a, b) => b.at - a.at);
    this.sortedIds = keyed.map((item) => item.id);
    return this.sortedIds;
  }

  private readRecordFile(runId: string): ProcessRunRecord | null {
    try {
      const p = this.recordPath(runId);
      if (!fs.existsSync(p)) return null;
      const record = JSON.parse(fs.readFileSync(p, 'utf-8')) as ProcessRunRecord;
      return record?.runId === runId ? record : null;
    } catch {
      return null;
    }
  }

  /** Resident record, else the disk copy (kept resident in the recent set when `keep`). */
  private residentOrRead(runId: string, keep: boolean): ProcessRunRecord | null {
    const cached = this.recordCache.get(runId);
    if (cached) return cached;
    const record = this.readRecordFile(runId);
    if (record && (keep || !this.matches(record))) this.remember(record, keep);
    return record;
  }

  /** Diagnostics: runs known to the store, full records held in memory, trim limit and count. */
  unfinishedRecords(): ProcessRunRecord[] {
    return Array.from(this.recordCache.values()).filter(isUnfinished);
  }

  residentStats(): { indexed: number; resident: number; limit: number; trims: number } {
    return { indexed: this.index.size, resident: this.recordCache.size, limit: this.residentLimit, trims: this.trimCount };
  }

  constructor(rootDir: string) {
    this.rootDir = rootDir;
    this.recordsDir = path.join(rootDir, 'records');
    this.logsDir = path.join(rootDir, 'logs');
    ensureDir(this.recordsDir);
    ensureDir(this.logsDir);
  }

  recordPath(runId: string): string {
    return path.join(this.recordsDir, `${safeFileName(runId)}.json`);
  }

  stdoutPath(runId: string): string {
    return path.join(this.logsDir, `${safeFileName(runId)}.stdout.log`);
  }

  stderrPath(runId: string): string {
    return path.join(this.logsDir, `${safeFileName(runId)}.stderr.log`);
  }

  combinedPath(runId: string): string {
    return path.join(this.logsDir, `${safeFileName(runId)}.combined.log`);
  }

  writeRecord(record: ProcessRunRecord): void {
    ensureDir(this.recordsDir);
    const target = this.recordPath(record.runId);
    const tmp = `${target}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(record, null, 2), 'utf-8');
      renameWithRetries(tmp, target);
      this.remember(record);
    } finally {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
    }
  }

  appendStdout(runId: string, chunk: string): void {
    ensureDir(this.logsDir);
    fs.appendFileSync(this.stdoutPath(runId), chunk, 'utf-8');
  }

  appendStderr(runId: string, chunk: string): void {
    ensureDir(this.logsDir);
    fs.appendFileSync(this.stderrPath(runId), chunk, 'utf-8');
  }

  appendCombined(runId: string, chunk: string): void {
    ensureDir(this.logsDir);
    fs.appendFileSync(this.combinedPath(runId), chunk, 'utf-8');
  }

  readCombinedPage(runId: string, offset: number, limit: number) {
    const file = this.combinedPath(runId);
    if (!fs.existsSync(file)) return { text: '', next: null, total: 0 };
    const fd = fs.openSync(file, 'r');
    try {
      const total = fs.fstatSync(fd).size;
      const from = Math.min(total, Math.max(0, Math.floor(Number(offset) || 0)));
      const size = Math.min(total - from, Math.max(256, Math.min(100000, Math.floor(Number(limit) || 64000))));
      const buf = Buffer.alloc(size + 1);
      const n = fs.readSync(fd, buf, 0, Math.min(total - from, size + 1), from);
      let end = Math.min(size, n);
      while (end > 0 && end < n && (buf[end] & 0xc0) === 0x80) end--;
      return { text: buf.toString('utf8', 0, end), next: from + end < total && end ? from + end : null, total };
    } finally { fs.closeSync(fd); }
  }

  readLogFile(filePath: string, maxChars = 200_000): { text: string; bytes: number; truncated: boolean } {
    if (!fs.existsSync(filePath)) return { text: '', bytes: 0, truncated: false };
    const stat = fs.statSync(filePath);
    const bytes = stat.size;
    const fd = fs.openSync(filePath, 'r');
    try {
      const readBytes = Math.min(bytes, maxChars);
      const buffer = Buffer.alloc(readBytes);
      fs.readSync(fd, buffer, 0, readBytes, Math.max(0, bytes - readBytes));
      return { text: buffer.toString('utf-8'), bytes, truncated: bytes > readBytes };
    } finally {
      fs.closeSync(fd);
    }
  }

  /** A draining supervisor still owns these files. Never serve its initial image forever. */
  refreshOwnedRecord(runId: string): ProcessRunRecord | null {
    const record = this.readRecordFile(runId);
    if (!record || record.runId !== runId) return null;
    this.remember(record, false);
    return record;
  }

  loadRecord(runId: string): ProcessRunRecord | null {
    const cached = this.recordCache.get(runId);
    if (cached) {
      this.touch(runId);
      return cached;
    }
    const record = this.readRecordFile(runId);
    if (record?.runId) this.remember(record);
    return record;
  }

  private matches(r: ProcessRunRecord, entry = this.index.get(r.runId)): boolean {
    return !!entry && entry.at === (Date.parse(r.startedAt) || 0) &&
      entry.sessionId === String(r.sessionId || '').trim() &&
      entry.codingSessionId === String(r.codingSessionId || '').trim() && entry.finalized === !isUnfinished(r);
  }

  private async readBatch(names: string[]) {
    return Promise.all(names.map(async name => {
      try {
        const r = JSON.parse(await fs.promises.readFile(path.join(this.recordsDir, name), 'utf8')) as ProcessRunRecord;
        return typeof r?.runId === 'string' && r.runId && `${safeFileName(r.runId)}.json` === name ? r : null;
      } catch { return null; }
    }));
  }

  private scanStartedAt = Date.now();
  private async restore(names: string[]): Promise<boolean> {
    const saved = await readIdentities(this.rootDir, new Set(names));
    if (!saved) return false;
    const { rows, removed } = saved;
    const newest = Array.from(rows.keys()).slice(0, PROCESS_STORE_RESIDENT_NEWEST);
    const checked: ProcessRunRecord[] = [];
    for (let i = 0; i < newest.length; i += 32) {
      const batch = await this.readBatch(newest.slice(i, i + 32).map(id => `${id}.json`));
      for (const r of batch) {
        if (!r || !this.matches(r, rows.get(r.runId))) return false;
        checked.push(r);
      }
    }
    // An externally replaced historical record can change both rank and owner.
    // Reconcile before publishing any session index; never parse all logs synchronously.
    const older = Array.from(rows.keys()).slice(newest.length);
    for (let i = 0; i < older.length; i += 64) {
      await Promise.all(older.slice(i, i + 64).map(async id => {
        const stat = await fs.promises.stat(this.recordPath(id)).catch(() => null);
        if (!stat || Math.max(stat.mtimeMs, stat.ctimeMs, stat.birthtimeMs) >= saved.scannedAt) rows.delete(id);
      }));
    }
    // Publish in readdir order, the order a cold scan inserts runs. The stable sort keeps
    // that order for equal start times, so warm and cold listRecords(500) cut at the same
    // run. Unindexed files (unfinished runs, runs newer than the index) are read at their
    // own position, not appended after every indexed tie. Runs written meanwhile win.
    let unindexed = 0;
    for (let i = 0; i < names.length; i += 32) {
      const chunk = names.slice(i, i + 32);
      const toRead = chunk.filter(name => !rows.has(name.slice(0, -5)));
      unindexed += toRead.length;
      const batch = toRead.length ? await this.readBatch(toRead) : [];
      const read = new Map(toRead.map((name, k) => [name, batch[k]]));
      for (const name of chunk) {
        const entry = rows.get(name.slice(0, -5));
        if (!entry) {
          const record = read.get(name);
          if (record && !this.index.has(record.runId)) this.remember(record, false);
        } else if (!this.index.has(name.slice(0, -5))) {
          entry.sessionId = this.pooledChatId(entry.sessionId);
          entry.codingSessionId = this.pooledChatId(entry.codingSessionId);
          this.index.set(name.slice(0, -5), entry);
        }
      }
      if (i % 4096 === 0) await new Promise<void>(resolve => setImmediate(resolve));
    }
    this.sortedIds = null;
    for (const r of checked) if (!this.recordCache.has(r.runId) && this.matches(r)) this.remember(r, false);
    if (removed + unindexed >= 500) await this.saveIndex();
    return true;
  }

  private async saveIndex(): Promise<void> {
    if (this.index.size < 1000) return;
    await saveIdentities(this.rootDir, this.sortedOrder().slice(), this.index, this.scanStartedAt);
  }

  private async scan(names: string[]) {
    for (let offset = 0; offset < names.length; offset += 32) {
      const batch = await this.readBatch(names.slice(offset, offset + 32));
      for (const record of batch) {
        if (record && !this.index.has(record.runId)) this.remember(record, false);
      }
    }
  }

  /** Read historical records without blocking the gateway event loop. */
  prime(): Promise<void> {
    if (this.primePromise) return this.primePromise;
    this.primePromise = (async () => {
      const names = (await fs.promises.readdir(this.recordsDir)).filter((name) => name.endsWith('.json'));
      if (names.length >= 1000 && await this.restore(names)) return;
      await this.scan(names);
      await this.saveIndex();
    })();
    return this.primePromise;
  }

  listRecords(limit = 100): ProcessRunRecord[] {
    const max = Math.max(1, Math.min(500, limit));
    const out: ProcessRunRecord[] = [];
    for (const id of this.sortedOrder()) {
      // The newest PROCESS_STORE_RESIDENT_NEWEST are resident; the disk path is a fallback.
      const record = this.residentOrRead(id, false);
      if (record) out.push(record);
      if (out.length >= max) break;
    }
    return out;
  }

  /** Newest-first records for one chat, scanning the sorted view and stopping at `limit`. */
  listRecordsForSession(sessionId: string, limit = 100): ProcessRunRecord[] {
    const sid = String(sessionId || '').trim();
    if (!sid) return [];
    const max = Math.max(1, Math.min(500, limit));
    const out: ProcessRunRecord[] = [];
    for (const id of this.sortedOrder()) {
      const entry = this.index.get(id);
      if (!entry || (entry.sessionId !== sid && entry.codingSessionId !== sid)) continue;
      // Older runs of an open chat are read once, then stay in the recently-opened set.
      const record = this.residentOrRead(id, true);
      if (!record || record.runId !== id || (String(record.sessionId || '').trim() !== sid &&
          String(record.codingSessionId || '').trim() !== sid)) continue;
      out.push(record);
      if (out.length >= max) break;
    }
    return out;
  }
}
