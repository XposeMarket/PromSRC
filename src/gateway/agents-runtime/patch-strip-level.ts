import { execFile } from 'child_process';
import path from 'path';

type PathStyle = 'whole' | 'prefixed';

function headerStyle(from: string, to: string): PathStyle {
  if (/^"?[ab]\//.test(from) || /^"?[ab]\//.test(to)) return 'prefixed';
  if (from === '/dev/null' || to === '/dev/null') return 'whole';
  return from === to ? 'whole' : 'prefixed';
}

/**
 * git apply drops the first folder of every path, which is right for the prefixes
 * git writes (a/ and b/, or custom ones). The tool asks for workspace-relative
 * paths, so a patch that names the same path on both sides must keep it whole.
 */
export function patchStripArgument(patchText: string): '-p0' | '-p1' {
  const styles = new Set<PathStyle>();
  const gitHeaders = [...patchText.matchAll(/^diff --git ([^\r\n]+)/gm)].map((match) => match[1].trim());
  for (const names of gitHeaders) {
    const middle = (names.length - 1) / 2;
    const same = names[middle] === ' ' && names.slice(0, middle) === names.slice(middle + 1);
    styles.add(same && !/^"?[ab]\//.test(names) ? 'whole' : 'prefixed');
  }
  for (const match of patchText.matchAll(/^--- ([^\r\n]+)\r?\n\+\+\+ ([^\r\n]+)\r?\n@@/gm)) {
    const [from, to] = [match[1], match[2]].map((value) => value.split('\t')[0].trim());
    // A git header already describes added and deleted files.
    if (gitHeaders.length && (from === '/dev/null' || to === '/dev/null')) continue;
    styles.add(headerStyle(from, to));
  }
  if (styles.size > 1) {
    throw new Error('Patch mixes paths with and without a/ and b/ prefixes. Use one style for every file.');
  }
  return styles.has('whole') ? '-p0' : '-p1';
}

/** The workspace-relative files git will change, read by git itself. */
export async function patchTargets(patchFile: string, patchText: string, strip: '-p0' | '-p1', cwd: string): Promise<string[]> {
  const output = await new Promise<string>((resolve, reject) => {
    execFile('git', ['apply', strip, '--numstat', '-z', patchFile], {
      cwd,
      windowsHide: true,
      timeout: 120000,
      maxBuffer: 16 * 1024 * 1024,
      // Paths stay relative to cwd even when a parent folder is a repository.
      env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(path.resolve(cwd)) },
    }, (error, stdout, stderr) => (error ? reject(new Error(`Patch check failed:\n${String(stderr).trim() || error.message}`)) : resolve(stdout)));
  });
  const targets = output.split('\0').filter(Boolean).map((entry) => entry.split('\t').slice(2).join('\t'));
  // numstat names only the new side of a rename, and the old file is removed.
  for (const match of patchText.matchAll(/^rename from ([^\r\n]+)/gm)) {
    if (match[1].startsWith('"')) throw new Error('Patch renames a file whose name needs quoting. Rename it with the move action.');
    targets.push(match[1]);
  }
  return [...new Set(targets)];
}
