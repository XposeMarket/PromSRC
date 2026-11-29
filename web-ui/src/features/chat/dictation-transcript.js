// Builds composer text from one SpeechRecognition session's result list.
//
// The spec says final results never change, but iOS WebKit can restart the
// result list mid-session (after a pause) without firing onend. Rebuilding
// from event.results alone then silently drops everything said before the
// pause. When a previously final result changes or disappears, fold the text
// already shown into the base so it is kept.
function joinText(base, spoken) {
  const a = String(base || '');
  const b = String(spoken || '');
  return `${a}${a && b ? ' ' : ''}${b}`;
}

export function createDictationAccumulator(baseText = '') {
  let base = String(baseText || '').trimEnd();
  let finals = [];
  let spoken = '';
  return {
    update(results) {
      const list = [];
      const length = Number(results?.length || 0);
      for (let i = 0; i < length; i += 1) {
        const result = results[i];
        list.push({ text: String(result?.[0]?.transcript || ''), final: !!result?.isFinal });
      }
      const restarted = finals.some((text, index) => text !== null
        && (!list[index] || !list[index].final || list[index].text !== text));
      if (restarted && spoken) base = joinText(base, spoken);
      finals = list.map((entry) => (entry.final ? entry.text : null));
      const finalText = list.filter((entry) => entry.final).map((entry) => entry.text).join('');
      const interimText = list.filter((entry) => !entry.final).map((entry) => entry.text).join('');
      spoken = `${finalText}${interimText}`.trim();
      return joinText(base, spoken);
    },
    value() {
      return joinText(base, spoken);
    },
  };
}
