/**
 * Git normally drops one component. Matching plain headers already name
 * the paths we validated and snapshotted. Never guess from file existence.
 */
export function patchPathOptions(patch: string, recount = false): string[] {
  const lines = patch.split(/\r?\n/);
  let pairs = 0;
  let plain = true;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('diff --git ')) return recount ? ['--recount'] : [];
    if (/^(diff |rename |copy |Index: )/.test(line)) plain = false;
    // A deletion in the hunk body can itself start with "--- ".
    if (!line.startsWith('--- ') || !lines[i + 1]?.startsWith('+++ ') ||
        !lines[i + 2]?.startsWith('@@ ')) continue;
    const from = line.slice(4).split('\t')[0];
    const to = lines[i + 1].slice(4).split('\t')[0];
    if (from !== to || !from || /^(?:[ab]\/|\/)|["\\\s]/.test(from)) plain = false;
    pairs++;
  }
  const options = plain && pairs ? ['-p0'] : [];
  // Without diff --git separators, --recount consumes the next file's
  // headers as hunk text. Keep it for single-file and Git-format patches.
  if (recount && pairs < 2) options.push('--recount');
  return options;
}
