import fs from 'node:fs';
import path from 'node:path';

const pendingByPath = new Map<string, Promise<void>>();
const knownSizeByPath = new Map<string, number>();

async function getFileSize(filePath: string): Promise<number | null> {
  try {
    return (await fs.promises.stat(filePath)).size;
  } catch (error: any) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

async function getKnownLogSize(logPath: string): Promise<number> {
  const knownSize = knownSizeByPath.get(logPath);
  if (knownSize !== undefined) return knownSize;
  const size = (await getFileSize(logPath)) || 0;
  knownSizeByPath.set(logPath, size);
  return size;
}

async function removeIfPresent(filePath: string): Promise<void> {
  try {
    await fs.promises.unlink(filePath);
  } catch (error: any) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

/**
 * Rotate before an append that would exceed the active-log limit. Every file
 * retained here is bounded, including any oversized legacy log encountered on
 * the first write after upgrading to always-on telemetry.
 */
async function rotateTimingLog(
  logPath: string,
  activeSize: number,
  maxLogBytes: number,
  maxRotatedLogs: number,
): Promise<void> {
  await removeIfPresent(`${logPath}.${maxRotatedLogs}`);
  for (let index = maxRotatedLogs - 1; index >= 1; index -= 1) {
    const source = `${logPath}.${index}`;
    const size = await getFileSize(source);
    if (size === null) continue;
    if (size > maxLogBytes) {
      await removeIfPresent(source);
      continue;
    }
    await fs.promises.rename(source, `${logPath}.${index + 1}`);
  }

  if (activeSize > maxLogBytes) {
    await fs.promises.truncate(logPath, 0);
  } else if (activeSize > 0) {
    await fs.promises.rename(logPath, `${logPath}.1`);
  }
  knownSizeByPath.set(logPath, 0);
}

export function appendBoundedLogLine(
  logPath: string,
  line: string,
  maxLogBytes: number,
  maxRotatedLogs: number,
): Promise<void> {
  const previous = pendingByPath.get(logPath) || Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(async () => {
      await fs.promises.mkdir(path.dirname(logPath), { recursive: true });
      const currentSize = await getKnownLogSize(logPath);
      const lineBytes = Buffer.byteLength(line, 'utf8');
      if (currentSize + lineBytes > maxLogBytes) {
        await rotateTimingLog(logPath, currentSize, maxLogBytes, maxRotatedLogs);
      }
      try {
        await fs.promises.appendFile(logPath, line, 'utf-8');
        const sizeAfterRotation = knownSizeByPath.get(logPath) || 0;
        knownSizeByPath.set(logPath, sizeAfterRotation + lineBytes);
      } catch (error) {
        // A failed external edit/delete should not poison future telemetry.
        knownSizeByPath.delete(logPath);
        throw error;
      }
    })
    .finally(() => {
      if (pendingByPath.get(logPath) === next) pendingByPath.delete(logPath);
    });
  pendingByPath.set(logPath, next);
  return next;
}

