export function cleanVoiceTranscriptText(text) {
  const value = String(text ?? '').replace(/\r\n?/g, '\n')
    .replace(/^[ \t]*```followups\b[\s\S]*?(?:```|(?![\s\S]))/gim, ' ')
    .replace(/\s+/g, ' ').trim();
  return /[\p{L}\p{N}]/u.test(value) ? value : '';
}

function summarizeTables(text) {
  const lines = text.split('\n');
  const output = [];
  for (let i = 0; i < lines.length; i++) {
    const separator = lines[i + 1]?.trim() || '';
    if (!lines[i].includes('|') || !separator.includes('|') ||
        !separator.replace(/^\||\|$/g, '').split('|').every(cell => /^:?-+:?$/.test(cell.trim()))) {
      output.push(lines[i]);
      continue;
    }
    const start = i + 2;
    i = start;
    while (lines[i]?.includes('|')) i++;
    const count = i - start;
    output.push(`Table with ${count} ${count === 1 ? 'row' : 'rows'}.`);
    i--;
  }
  return output.join('\n');
}

export function cleanVoiceSpeechText(text) {
  // Keep line boundaries until block formatting is gone. An unfinished fence
  // in a streaming response must not leak its payload into speech either.
  const prose = String(text ?? '').replace(/\r\n?/g, '\n')
    .replace(/(`{3,}|~{3,})[\s\S]*?(?:\1|$)/g, ' ');
  return cleanVoiceTranscriptText(summarizeTables(prose)
    .replace(/!?\[([^\]\n]*)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, '$1')
    .replace(/\b(?:https?:\/\/|www\.)[^\s<>]*[^\s<>.,;:!?)]/gi, 'link')
    .replace(/^[ \t]*(?:>+[ \t]*)*(?:#{1,6}|[-+*•]|\d+[.)])[ \t]+/gm, '')
    .replace(/^[ \t]*>+[ \t]*/gm, '')
    .replace(/`|\*+|__|~~/g, '')
    .replace(/(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|\p{Emoji_Modifier})[\uFE0F\u200D]*/gu, ' ')
    .replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
    .replace(/[—–]/g, '-').replace(/…/g, '...')
    .replace(/(^|\s)[!?.,;:()[\]{}"'~@#$%^&*_+=|\\/<>]+(?=\s|$)/g, ' '));
}
