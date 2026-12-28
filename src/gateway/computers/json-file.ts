/** Small state files that must survive a crash: written beside the old one, then swapped in. */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

/** Windows refuses a rename while another program briefly has the file open. `check` runs in the same step as each try and may stop it. */
export async function replaceFile(from: string, to: string, check?: () => void): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    check?.();
    try { await fs.promises.rename(from, to); return; } catch (error: any) {
      if (error?.code === 'EXDEV') {
        // Another drive: copy beside the target first, so it is never seen half written.
        const near = `${to}.${crypto.randomBytes(4).toString('hex')}.tmp`;
        await fs.promises.copyFile(from, near);
        try { await replaceFile(near, to, check); } catch (failed) { await fs.promises.rm(near, { force: true }); throw failed; }
        await fs.promises.rm(from, { force: true });
        return;
      }
      if (attempt >= 8 || !['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
}

export async function writeJson(file: string, value: unknown, check?: () => void): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.promises.writeFile(temp, JSON.stringify(value), { mode: 0o600 });
  try { await replaceFile(temp, file, check); } catch (error) { await fs.promises.rm(temp, { force: true }); throw error; }
}

/** Null only when the file is not there. One that cannot be read is an error, never "nothing happened". */
export async function readJson<T>(file: string): Promise<T | null> {
  let text: string;
  try { text = await fs.promises.readFile(file, 'utf8'); } catch (error: any) { if (error?.code === 'ENOENT') return null; throw error; }
  return JSON.parse(text) as T;
}
