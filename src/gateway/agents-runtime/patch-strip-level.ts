/**
 * git apply drops the first folder of every path, which is right for the a/ and
 * b/ prefixes git writes. The tool asks for workspace-relative paths, so a patch
 * without those prefixes must keep its paths whole. Mixed patches keep the default.
 */
export function patchStripArgument(patchText: string): '-p0' | '-p1' {
  const headers = [...patchText.matchAll(/^--- (\S+)[^\n]*\n\+\+\+ (\S+)[^\n]*\n@@/gm)];
  const paths = headers.flatMap((match) => [match[1], match[2]])
    .map((value) => value.replace(/^"/, ''))
    .filter((value) => value !== '/dev/null');
  return paths.length > 0 && !paths.some((value) => /^[ab]\//.test(value)) ? '-p0' : '-p1';
}
