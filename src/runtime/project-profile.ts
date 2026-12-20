/** Only route explicitly labelled project facts. Unknown prose, constraints,
 * global sections and continuation lines stay in the permitted profile. */
export function selectProjectProfile(profile: string, request: string, binding: string): string {
  if (!profile || /\b(recall|remember|history|previous|before|compare|both|all projects|other project|last time|decided|conflict|resume|continue)\b/i.test(request)) return profile;
  const lines = profile.split('\n');
  const labels = new Map<number, string>();
  let projects = false;
  for (const [i, line] of lines.entries()) {
    if (/^#{1,2}\s/.test(line)) projects = /^## projects\s*$/i.test(line);
    if (!projects || (lines[i + 1]?.trim() && !/^(?:- |#)/.test(lines[i + 1]))) continue;
    const match = /^- \[m:[\w-]+\] (?:\*\*)?([\p{Lu}][\p{L}\d-]+(?: [\p{Lu}][\p{L}\d-]+){0,3})(?:\*\*)?(?=\s*(?:[:(—]|\*\*))/u.exec(line);
    if (match && match[1].length >= 5) labels.set(i, match[1]);
  }
  const names = [...new Set(labels.values())];
  const mentions = (text: string) => names.filter(name => new RegExp(`(?<![\\p{L}\\d])${name}(?![\\p{L}\\d])`, 'iu').test(text));
  const named = mentions(request);
  const bound = mentions(binding);
  if (named.length !== 1 || (binding.trim() && (bound.length !== 1 || named[0] !== bound[0]))) return profile;
  const deferred: string[] = [];
  const retained = lines.filter((line, index) => {
    const label = labels.get(index);
    if (!label || label === named[0] || mentions(line).includes(named[0])) return true;
    if (/\b(no|not|never|must|only|always|avoid|require\w*|restrict\w*|cannot|don't|do not|permission\w*|approv\w*|authoriz\w*|block\w*|pending|safety|sensitive|private|budget|limit\w*|cap|global|accessibility|paused|hold|prohibit\w*|forbid\w*|stop|preserve)\b/i.test(line)) return true;
    deferred.push(`${label} L${index + 1}`);
    return false;
  });
  if (!deferred.length) return profile;
  const result = `${retained.join('\n')}\n[USER.md project index] ${deferred.join('; ')}. Read memory(action:"read",file:"user") before changing scope or relying on omitted facts.`;
  return result.length < profile.length ? result : profile;
}
