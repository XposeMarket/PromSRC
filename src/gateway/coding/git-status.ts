export const gitStatusArgs = ['status', '--porcelain=v1', '-z', '--branch', '--untracked-files=all'];

// With -z the destination is first and a rename/copy consumes a second field.
export function parseGitStatus(raw: string) {
  const fields = raw.split('\0');
  const branch = fields[0]?.startsWith('## ') ? fields.shift() : undefined;
  const rows = [];
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (!field) continue;
    const indexStatus = field[0];
    const worktreeStatus = field[1];
    const path = field.slice(3);
    const oldPath = /[RC]/.test(field.slice(0, 2)) ? fields[++i] : undefined;
    rows.push({ indexStatus, worktreeStatus, path, oldPath });
  }
  return { branch, rows };
}

// Unquoted -z paths may start with spaces or contain tabs and newlines.
// Match v1 behavior by recording only the destination of a rename/copy.
export function parseTerminalStatus(raw: string): { head: string; paths: Set<string> } | null {
  if (!raw.endsWith('\0')) return null;
  const fields = raw.slice(0, -1).split('\0');
  const paths = new Set<string>();
  let head: string | undefined;
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (field.startsWith('# branch.oid ')) {
      const oid = field.slice('# branch.oid '.length);
      if (oid === '(initial)') head = '';
      else if (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid)) head = oid;
      else return null;
      continue;
    }
    if (field.startsWith('# ') || field.startsWith('! ')) continue;
    const kind = field[0];
    const columns = kind === '?' ? 1 : kind === '1' ? 8 : kind === '2' ? 9 : kind === 'u' ? 10 : 0;
    if (!columns || field[1] !== ' ') return null;
    let offset = 0;
    for (let n = 0; n < columns; n++) {
      offset = field.indexOf(' ', offset) + 1;
      if (!offset) return null;
    }
    if (offset === field.length) return null;
    paths.add(field.slice(offset));
    if (kind === '2' && !fields[++i]) return null;
  }
  return head === undefined ? null : { head, paths };
}
