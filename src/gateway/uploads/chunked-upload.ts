// Large chat uploads arrive as small sequential pieces, so neither the phone nor
// the gateway ever holds the whole file. Pieces append to uploads/.partial/<id>.part;
// <id>.json records what is being uploaded and, once finished, where it went, so a
// retry after a lost response or a gateway restart gets the same answer.
import fs from 'node:fs';
import path from 'node:path';

const MAX_CHUNK_BYTES = 8 * 1024 * 1024;
const MAX_FILE_BYTES = 4 * 1024 * 1024 * 1024;
/** Room for every unfinished upload together, counted at full size. */
const MAX_UNFINISHED_BYTES = 8 * 1024 * 1024 * 1024;
/** An upload with no pieces for this long gives up its room when another needs it. */
const IDLE_MS = 60 * 60 * 1000;
const STALE_MS = 24 * 60 * 60 * 1000;

export type ChunkUploadResult =
  | { status: 200; body: { success: true; done: false; received: number } }
  | { status: 200; body: { success: true; done: true; received: number; filename: string; relPath: string; absPath: string } }
  | { status: 400 | 409 | 413; body: { success: false; error: string; received?: number } };

interface UploadRecord { filename: string; total: number; finalName?: string }

const inFlight = new Map<string, Promise<unknown>>();
let sweep: ReturnType<typeof setTimeout> | undefined;

const refuse = (status: 400 | 409 | 413, error: string, received?: number): ChunkUploadResult =>
  ({ status, body: { success: false, error, ...(received === undefined ? {} : { received }) } });

/** Run jobs with the same key one after another. */
async function inOrder<T>(key: string, job: () => Promise<T>): Promise<T> {
  const run = (inFlight.get(key) ?? Promise.resolve()).catch(() => {}).then(job);
  inFlight.set(key, run);
  try { return await run; }
  finally { if (inFlight.get(key) === run) inFlight.delete(key); }
}

const sizeOf = async (file: string) => (await fs.promises.stat(file).catch(() => null))?.size ?? 0;

async function readRecord(file: string): Promise<UploadRecord | null> {
  try { return JSON.parse(await fs.promises.readFile(file, 'utf8')); } catch { return null; }
}

async function writeRecord(file: string, record: UploadRecord): Promise<void> {
  await fs.promises.writeFile(`${file}.tmp`, JSON.stringify(record));
  for (let attempt = 1; ; attempt += 1) {
    try { return await fs.promises.rename(`${file}.tmp`, file); }
    catch (error: any) {
      // Windows refuses to replace a file while another upload's room check reads it.
      if (attempt >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 10 * attempt));
    }
  }
}

/** Drop day-old leftovers, then idle uploads until `needed` fits. Returns whether it does. */
async function makeRoom(dir: string, needed: number, budget: number): Promise<boolean> {
  const unfinished: Array<{ id: string; total: number; at: number }> = [];
  const remove = (id: string) => Promise.all(['part', 'json'].map((ext) => fs.promises.rm(path.join(dir, `${id}.${ext}`), { force: true }).catch(() => {})));
  for (const name of await fs.promises.readdir(dir)) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -5);
    const [record, saved, part] = await Promise.all([
      readRecord(path.join(dir, name)),
      fs.promises.stat(path.join(dir, name)).catch(() => null),
      fs.promises.stat(path.join(dir, `${id}.part`)).catch(() => null),
    ]);
    const at = Math.max(saved?.mtimeMs ?? 0, part?.mtimeMs ?? 0);
    if (Date.now() - at > STALE_MS) await remove(id);
    else if (record && !record.finalName) unfinished.push({ id, total: record.total, at });
  }
  let used = unfinished.reduce((sum, item) => sum + item.total, 0);
  for (const item of unfinished.sort((a, b) => a.at - b.at)) {
    if (used + needed <= budget) break;
    if (Date.now() - item.at <= IDLE_MS || inFlight.has(item.id)) continue;
    await remove(item.id);
    used -= item.total;
  }
  return used + needed <= budget;
}

/** Claim a free name. `wx` fails if it exists, so two uploads never get the same one. */
async function claimName(dir: string, filename: string): Promise<string> {
  const ext = path.extname(filename);
  for (let attempt = 0; ; attempt += 1) {
    const name = attempt ? `${path.basename(filename, ext)}_${Date.now()}${attempt > 1 ? `_${attempt}` : ''}${ext}` : filename;
    try {
      await (await fs.promises.open(path.join(dir, name), 'wx')).close();
      return name;
    } catch (error: any) {
      if (error?.code !== 'EEXIST' || attempt > 100) throw error;
    }
  }
}

async function writeChunk(workspacePath: string, id: string, input: Record<string, unknown>, budget: number): Promise<ChunkUploadResult> {
  const filename = String(input.filename || '').trim().replace(/[^a-zA-Z0-9._\-() ]/g, '_');
  if (!filename || filename === '.' || filename === '..') return refuse(400, 'filename required');
  const total = Number(input.total);
  const offset = Number(input.offset);
  if (!Number.isSafeInteger(total) || total <= 0 || !Number.isSafeInteger(offset) || offset < 0) return refuse(400, 'Invalid upload size.');
  if (total > MAX_FILE_BYTES) return refuse(413, 'This file is over the 4 GB upload limit.');
  const data = Buffer.from(String(input.base64 || ''), 'base64');
  if (!data.length || data.length > MAX_CHUNK_BYTES || offset + data.length > total) return refuse(400, 'Invalid upload piece.');

  const uploadsDir = path.join(workspacePath, 'uploads');
  const partialDir = path.join(uploadsDir, '.partial');
  await fs.promises.mkdir(partialDir, { recursive: true });
  const part = path.join(partialDir, `${id}.part`);
  const recordFile = path.join(partialDir, `${id}.json`);

  let record = await readRecord(recordFile);
  if (record && (record.filename !== filename || record.total !== total)) return refuse(400, 'This upload id belongs to a different file.');
  if (!record) {
    if (offset !== 0) return refuse(409, 'Upload is out of step.', 0);
    record = { filename, total };
    const opening = record;
    const admitted = await inOrder(`open:${partialDir}`, async () => {
      if (!await makeRoom(partialDir, total, budget)) return false;
      await fs.promises.rm(part, { force: true });
      await writeRecord(recordFile, opening);
      return true;
    });
    if (!admitted) return refuse(413, 'Too many unfinished uploads. Let one finish, or try again in an hour.');
    clearTimeout(sweep);
    sweep = setTimeout(() => { void makeRoom(partialDir, 0, budget).catch(() => {}); }, STALE_MS + 60_000);
    sweep.unref();
  }

  const finish = async (finalName: string): Promise<ChunkUploadResult> => {
    const absPath = path.join(uploadsDir, finalName);
    // Missing when the move already happened before a restart.
    if (fs.existsSync(part)) await fs.promises.rename(part, absPath);
    return { status: 200, body: { success: true, done: true, received: total, filename: finalName, relPath: path.relative(workspacePath, absPath), absPath } };
  };
  if (record.finalName) return finish(record.finalName);

  let received = await sizeOf(part);
  if (received < total) {
    // The sender resumes from `received` after a lost response or partial write.
    if (offset !== received) return refuse(409, 'Upload is out of step.', received);
    await fs.promises.appendFile(part, data);
    received += data.length;
    if (received < total) return { status: 200, body: { success: true, done: false, received } };
  }
  const finalName = await claimName(uploadsDir, filename);
  await writeRecord(recordFile, { ...record, finalName });
  return finish(finalName);
}

export async function receiveUploadChunk(workspacePath: string, input: Record<string, unknown>, budget = MAX_UNFINISHED_BYTES): Promise<ChunkUploadResult> {
  // One spelling per upload: Windows and macOS treat ids that differ only by case as the same file.
  const id = String(input?.uploadId || '').toLowerCase();
  if (!/^[a-z0-9_-]{16,80}$/.test(id)) return refuse(400, 'Invalid upload id.');
  // A retry can overlap a slow first attempt. Never append for one upload twice at once.
  return inOrder(id, () => writeChunk(workspacePath, id, input, budget));
}
