import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

// Write ordinary v1 JSON, consumable by existing readers. Never build a second
// store-sized UTF-16 string or expose a partial snapshot to concurrent readers.
export function writeIndexSnapshot(file: string, snapshot: Record<string, unknown>, limitBytes: number): void {
  const temp = `${file}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temp, 'wx', 0o600);
  let open = true;
  let bytes = 0;
  let buffer = '';
  function flush() {
    if (!buffer) return;
    const utf8 = Buffer.from(buffer);
    bytes += utf8.length;
    if (bytes > limitBytes) throw new Error(`Memory index store would exceed its safety limit of ${limitBytes} bytes.`);
    for (let offset = 0; offset < utf8.length;) {
      const written = fs.writeSync(fd, utf8, offset, utf8.length - offset);
      if (!written) throw new Error('Memory index snapshot write made no progress.');
      offset += written;
    }
    buffer = '';
  }
  function emit(text: string) {
    buffer += text;
    if (buffer.length >= 64 * 1024) flush();
  }
  try {
    emit('{');
    let first = true;
    for (const [name, value] of Object.entries(snapshot)) {
      if (value === undefined) continue;
      emit(`${first ? '' : ','}${JSON.stringify(name)}:`);
      first = false;
      if (Array.isArray(value)) {
        emit('[');
        for (let i = 0; i < value.length; i++) emit(`${i ? ',' : ''}${JSON.stringify(value[i]) ?? 'null'}`);
        emit(']');
      } else if (value && typeof value === 'object') {
        emit('{');
        let separator = '';
        for (const key of Object.keys(value)) {
          const json = JSON.stringify((value as Record<string, unknown>)[key]);
          if (json === undefined) continue;
          emit(`${separator}${JSON.stringify(key)}:${json}`);
          separator = ',';
        }
        emit('}');
      } else {
        emit(JSON.stringify(value));
      }
    }
    emit('}');
    flush();
    fs.closeSync(fd);
    open = false;
    fs.renameSync(temp, file);
  } finally {
    if (open) try { fs.closeSync(fd); } catch { /* preserve original error */ }
    try { fs.unlinkSync(temp); } catch { /* renamed or already gone */ }
  }
}
