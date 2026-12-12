/** A single assistant message can expand into many Responses items. Count only
 * users so tool replay cannot shift the turn boundary. Unanchored callers keep
 * the original last-user fallback (-1 when no user was sent). */
export function responsesTurnAnchor(input: readonly { role?: string }[], ordinal?: number): number {
  let last = -1;
  let seen = 0;
  for (let i = 0; i < input.length; i++) {
    if (input[i].role !== 'user') continue;
    last = i;
    if (seen++ === ordinal) break;
  }
  return last;
}
