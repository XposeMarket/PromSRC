import fs from 'fs';

/**
 * Rows of a JSON state file for callers that poll it.
 *
 * Several stores keep every finished record in one file, and the gateway asks
 * each of them for its few open records every few seconds. Reading and parsing
 * the whole file each time blocks the gateway for nothing while it is
 * unchanged, so only the selected rows are kept, for as long as the file on
 * disk is the same one. Another process's write is seen on the next call.
 */
export class PolledRows<T> {
  private readonly entries = new Map<string, { stamp: string; json: string }>();

  /**
   * `load` reads the file and selects the rows. It must throw, never return
   * defaults, when the file could not be read: the result is remembered.
   * Every call returns fresh objects, so callers may change them.
   */
  read(file: string, key: string, load: () => T[], keep: (rows: T[]) => boolean = () => true): T[] {
    const id = `${key}|${file}`;
    const stamp = fileStamp(file);
    const known = this.entries.get(id);
    if (known && stamp && known.stamp === stamp) return JSON.parse(known.json) as T[];
    this.entries.delete(id);
    const rows = load();
    // Unchanged across the read, or the rows may belong to another version.
    if (stamp && keep(rows) && fileStamp(file) === stamp) {
      if (this.entries.size >= 16) this.entries.clear();
      this.entries.set(id, { stamp, json: JSON.stringify(rows) });
    }
    return rows;
  }
}

function fileStamp(file: string): string {
  try {
    const stat = fs.statSync(file, { bigint: true });
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  } catch {
    return '';
  }
}
