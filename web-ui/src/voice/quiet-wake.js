// null: keep listening. Empty string: wake without a follow-up command.
export function wakeRemainder(transcript, phrase) {
  const text = String(transcript ?? '').normalize('NFC');
  const tokens = [...text.matchAll(/[\p{L}\p{N}\p{M}]+/gu)];
  const words = String(phrase ?? '').normalize('NFC').match(/[\p{L}\p{N}\p{M}]+/gu)?.map(word => word.toLowerCase());
  if (!words?.length) return null;
  for (let i = 0; i <= tokens.length - words.length; i++) {
    if (!words.every((word, j) => word === tokens[i+j][0].toLowerCase())) continue;
    const end = tokens[i + words.length - 1];
    return text.slice(end.index + end[0].length).replace(/^[\s,.:;!?…—–-]+/u, '').trim();
  }
  return null;
}
