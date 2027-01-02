import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { getConfig } from '../../config/config';

/** Private executable state, not the bounded public launch receipt. */
export interface BackgroundExecutionEnvelope {
  version: 1;
  id: string;
  ownerPid: number;
  ownerToken: string;
  savedAt: number;
  record: Record<string, any>;
}
const ownerToken = crypto.randomUUID();
function root(): string { return path.join(getConfig().getConfigDir(), 'background-executions'); }
function target(id: string): string {
  if (!/^bg_[a-zA-Z0-9-]+$/.test(id)) throw new Error('Invalid background execution ID');
  return path.join(root(), `${id}.json`);
}
function alive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid < 1) return true; // unknown ownership fails closed
  try { process.kill(pid, 0); return true; } catch (error: any) { return error?.code !== 'ESRCH'; }
}
/** Windows briefly refuses to replace a file another handle (AV, indexer, reader) has open. */
const sharingViolation = (error: any): boolean => ['EPERM', 'EBUSY', 'EACCES'].includes(String(error?.code));
function renameWithRetry(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try { fs.renameSync(from, to); return; } catch (error: any) {
      if (attempt >= 7 || !sharingViolation(error)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
    }
  }
}
export function saveBackgroundExecution(record: Record<string, any>): void {
  fs.mkdirSync(root(), { recursive: true, mode: 0o700 });
  const file = target(record.id);
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const { promise, abortSignal, abortController, backgroundStream, ...serializable } = record;
  const envelope: BackgroundExecutionEnvelope = {
    version: 1, id: record.id, ownerPid: process.pid, ownerToken, savedAt: Date.now(), record: serializable,
  };
  let fd: number | undefined;
  try {
    fd = fs.openSync(temp, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify(envelope)); fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    // Never delete/copy over authoritative executable state.
    renameWithRetry(temp, file);
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* preserve original error */ } }
    try { fs.unlinkSync(temp); } catch { /* renamed or failed creation */ }
  }
}
// Never retry the worker, a foreground delivery, or an ownership claim. A busy
// checkpoint file may stay locked longer than the synchronous rename window.
export function isExecutionRenameBusy(error: any, id: string): boolean {
  return sharingViolation(error) && error.syscall === 'rename' && error.dest === target(id);
}

export async function persistWorkerOutcome(record: Record<string, any>, current: () => boolean, save: () => void): Promise<boolean> {
  const state = record.state;
  for (let attempt = 0; ; attempt++) {
    if (attempt > 0) await new Promise(resolve => setTimeout(resolve, 250 * 2 ** (attempt - 1)));
    if (!current() || record.parentDeleted || record.operatorCancelled || record.state !== state) return false;
    if (attempt > 0) {
      // A sharing violation may also block the read. Never write without
      // confirming ownership, or throw into a failure path that would save.
      const existing = readBackgroundExecution(record.id);
      if (!existing && attempt < 3) continue;
      if (!existing || existing.ownerToken !== ownerToken || existing.ownerPid !== process.pid) {
        console.warn(`[Background Agent] ${record.id} checkpoint ownership could not be confirmed; stopped the retry`);
        return false;
      }
    }
    try { save(); return true; } catch (error) {
      if (!isExecutionRenameBusy(error, record.id) || attempt >= 3) throw error;
    }
  }
}

/** Removes a pruned execution snapshot; a missing file is already pruned. */
// Separate, monotone operator veto: never race a draining owner's envelope write.
export function vetoBackgroundRestart(id: string): void {
  fs.mkdirSync(root(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${target(id)}.cancel`, '', { mode: 0o600 });
}
export function backgroundRestartVetoed(id: string): boolean { return fs.existsSync(`${target(id)}.cancel`); }

export function deleteBackgroundExecution(id: string): void {
  fs.rmSync(`${target(id)}.cancel`, { force: true });
  try { fs.unlinkSync(target(id)); } catch (error: any) { if (error?.code !== 'ENOENT') throw error; }
}

const EXECUTION_FILE = /^bg_[a-zA-Z0-9-]+\.json$/;

// Boot prefetch: the gateway starts reading every snapshot on the libuv pool
// while its module graph and skills load, so startup recovery only parses.
// Consumed once, by the next readBackgroundExecutions() for the same folder.
let prefetch: { dir: string; promise: Promise<Map<string, string>> } | null = null;
let prefetched: { dir: string; raw: Map<string, string> } | null = null;

/** Start reading every snapshot asynchronously (idempotent). Never throws. */
export function prefetchBackgroundExecutions(): void {
  let dir: string;
  try { dir = root(); } catch { return; }
  if (prefetch?.dir === dir) return;
  prefetch = {
    dir,
    promise: (async () => {
      const raw = new Map<string, string>();
      const files = (await fs.promises.readdir(dir)).filter((name) => EXECUTION_FILE.test(name));
      await Promise.all(files.map(async (file) => {
        try { raw.set(file, await fs.promises.readFile(path.join(dir, file), 'utf8')); } catch { /* read again synchronously */ }
      }));
      return raw;
    })().catch(() => new Map<string, string>()),
  };
}

/** Wait for a started prefetch so the next read can use it. No-op without one. */
export async function awaitBackgroundExecutionPrefetch(): Promise<void> {
  const pending = prefetch;
  if (!pending) return;
  const raw = await pending.promise;
  if (prefetch === pending) prefetched = { dir: pending.dir, raw };
}

function parseExecutionEnvelope(file: string, raw: string): BackgroundExecutionEnvelope | null {
  try {
      const item = JSON.parse(raw);
      const r = item?.record;
      if (item.version !== 1 || item.id !== file.slice(0, -5) || r?.id !== item.id
        || !['queued', 'in_progress', 'completed', 'failed', 'timed_out'].includes(r.state)
        || typeof r.prompt !== 'string' || !r.prompt.trim() || !Number.isFinite(r.startedAt)
        || !Number.isFinite(r.timeoutMs) || !['wait_all', 'wait_until_timeout', 'best_effort_merge'].includes(r.joinPolicy)
        || !Array.isArray(r.toolCategories) || (r.toolCeiling !== undefined && (!Array.isArray(r.toolCeiling) || !r.toolCeiling.length))
        || !Array.isArray(r.outstandingTools) || typeof r.workDir !== 'string' || !path.isAbsolute(r.workDir)
        || !Number.isSafeInteger(item.ownerPid) || item.ownerPid < 1 || typeof item.ownerToken !== 'string' || !item.ownerToken
        || !r.toolCategories.every((v: any) => typeof v === 'string')
        || (r.toolCeiling !== undefined && !r.toolCeiling.every((v: any) => typeof v === 'string' && v.length > 0))
        || (r.allowedWorkPaths !== undefined && (!Array.isArray(r.allowedWorkPaths) || !r.allowedWorkPaths.every((v: any) => typeof v === 'string' && path.isAbsolute(v))))
        || (r.resourceIds !== undefined && (!Array.isArray(r.resourceIds) || !r.resourceIds.every((v: any) => typeof v === 'string')))
        || ['providerId', 'model', 'modelSource', 'reasoningEffort'].some((key) => r[key] !== undefined && typeof r[key] !== 'string')
        || (r.speed !== undefined && !['fast', 'standard'].includes(r.speed))
        || (r.continuationHistory !== undefined && (!Array.isArray(r.continuationHistory) || !r.continuationHistory.every((v: any) => v && typeof v.role === 'string')))
        || !r.outstandingTools.every((v: any) => v && typeof v.id === 'string' && typeof v.name === 'string')) return null;
      return item as BackgroundExecutionEnvelope;
  } catch { return null; } /* Corrupt/unsupported state is never executable. */
}

// Status polling only. Never cache executable state or skip a remote host.
// Writers publish by atomic rename, including replacements from another process.
const settledFiles = new Map<string, string>();
export function readForStatusList(id: string): BackgroundExecutionEnvelope | null | undefined {
  try {
    const file = target(id);
    const stat = fs.statSync(file, { bigint: true });
    const stamp = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
    if (settledFiles.get(file) === stamp) return undefined;
    settledFiles.delete(file);
    const envelope = readBackgroundExecution(id);
    const record = envelope?.record;
    if (!record || record.workerStopRequested || !['completed', 'failed', 'timed_out'].includes(record.state)) return envelope;
    if (settledFiles.size >= 4096) settledFiles.clear();
    settledFiles.set(file, stamp);
    return undefined;
  } catch { return readBackgroundExecution(id); }
}

// List without consuming the boot prefetch or parsing local workers' checkpoint histories.
export function backgroundExecutionIds(): string[] {
  try { return fs.readdirSync(root()).filter(name => EXECUTION_FILE.test(name)).map(name => name.slice(0, -5)); }
  catch { return []; }
}

export function readBackgroundExecutions(): BackgroundExecutionEnvelope[] {
  const dir = root();
  let files: string[];
  try { files = fs.readdirSync(dir); } catch { return []; }
  const cached = prefetched?.dir === dir ? prefetched.raw : null;
  prefetched = null;
  prefetch = null;
  const records: BackgroundExecutionEnvelope[] = [];
  for (const file of files.filter((name) => EXECUTION_FILE.test(name))) {
    let raw = cached?.get(file);
    if (raw === undefined) {
      try { raw = fs.readFileSync(path.join(dir, file), 'utf8'); } catch { continue; }
    }
    const item = parseExecutionEnvelope(file, raw);
    if (item) records.push(item);
  }
  return records;
}

/** The authoritative on-disk snapshot of one execution, or null when absent/invalid. */
export function readBackgroundExecution(id: string): BackgroundExecutionEnvelope | null {
  let file: string;
  try { file = target(id); } catch { return null; }
  let raw: string;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return null; }
  return parseExecutionEnvelope(path.basename(file), raw);
}
/** SQLite's process lock is automatically released even when a claimant dies. */
export function claimBackgroundExecution(item: BackgroundExecutionEnvelope): boolean {
  return !!claimBackgroundExecutionRecord(item);
}
/**
 * Claim a dead owner's execution and return the authoritative snapshot read
 * under the claim (null when not claimed). Callers must act on this record, not
 * on `item`: a boot prefetch can predate the previous owner's final save.
 */
export function claimBackgroundExecutionRecord(item: BackgroundExecutionEnvelope): BackgroundExecutionEnvelope | null {
  let db: import('better-sqlite3').Database | undefined;
  try {
    const Database = require('better-sqlite3') as typeof import('better-sqlite3');
    db = new Database(path.join(root(), 'claims.sqlite'), { timeout: 1000 });
    db.exec('BEGIN IMMEDIATE');
    // The JSON envelope remains authoritative. Serialize the complete re-read,
    // owner-liveness check and atomic owner rewrite across replacement processes.
    const current = readBackgroundExecution(item.id);
    if (!current || current.ownerToken !== item.ownerToken || current.ownerPid !== item.ownerPid
      || alive(current.ownerPid)) return null;
    saveBackgroundExecution(current.record);
    db.exec('COMMIT');
    return current;
  } catch { return null; } // unknown/busy ownership is never permission to execute
  finally {
    if (db) {
      try { if (db.inTransaction) db.exec('ROLLBACK'); } catch { /* close still releases the OS lock */ }
      try { db.close(); } catch { /* failed cleanup never grants execution */ }
    }
  }
}
