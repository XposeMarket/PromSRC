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
