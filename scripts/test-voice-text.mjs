import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

for (const path of ['pages/chat/voice/agent-session.js', 'mobile/mobile-voice-realtime-runtime.js']) {
  const source = readFileSync(new URL(`../web-ui/src/${path}`, import.meta.url), 'utf8');
  assert.match(source.match(/const transcript = _?cleanVoice\w+Text\(/)?.[0] || '', /cleanVoiceTranscriptText/, `${path}: handoff must not use speech cleanup`);
}
const { cleanVoiceSpeechText: speak, cleanVoiceTranscriptText: transcript } = await import('../web-ui/src/shared/voice-text.js');

const spanish = 'Está listo, mañana a las 9 — ¿vale?';
for (const text of [spanish, '明日の会議を移動して', '你好', '한국어', 'مرحبا', 'Привет', '٩', 'don’t']) {
  assert.equal(transcript(text), text);
  assert.ok(speak(text));
}
assert.equal(transcript('  uno\rdos\r\n```followups\n["más"]\n```'), 'uno dos');
assert.equal(transcript('Ver https://x.com 🚀'), 'Ver https://x.com 🚀');
const reply = [
  'Está listo.', '```chart', '{"type":"bar"}', '```', '```html', '<div>datos</div>', '```',
  '| Día | Total |', '| :--- | ---: |', '| lunes | 1 |', '| martes | 2 |', '| miércoles | 3 |',
  '```followups', '["más"]', '```', 'Hasta mañana.',
].join('\r\n');
assert.equal(speak(reply), 'Está listo. Table with 3 rows. Hasta mañana.');
for (const tag of ['', 'svg', 'mermaid', 'writing', 'quiz', 'flashcards', 'poll', 'reminder', 'convert', 'calculator', 'json', 'js']) {
  assert.equal(speak(`Sí.\n\`\`\`${tag}\nsecret\n\`\`\`\nFin.`), 'Sí. Fin.');
}
assert.equal(speak('Hello ```chart {"type":"pie"}'), 'Hello');
assert.equal(speak('A | B\n---|---\nx | y'), 'Table with 1 row.');
assert.equal(speak('Don’t stop 🚀 see https://x.com/a/b'), "Don't stop see link");
assert.equal(speak('use the `npm` command'), 'use the npm command');
assert.equal(speak('# **Hola**\n> - [aquí](https://x.com/a).'), 'Hola aquí.');
assert.equal(speak('“Mañana”…'), '"Mañana"...');
assert.equal(speak('明日の会議を移動して'), '明日の会議を移動して');
for (const clean of [speak, transcript]) assert.equal(clean('🚀 ❤️ 👩🏽‍💻'), '');
console.log('Voice transcript and speech regressions passed.');
