import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-title-'));
  process.env.PROMETHEUS_DATA_DIR = process.env.PROMETHEUS_CONFIG_DIR = process.env.PROMETHEUS_WORKSPACE_DIR = root;
  const { TitlePass, beginChatTitle, TITLE_HINT } = require('./routes/chat/pipeline/session-title') as typeof import('./routes/chat/pipeline/session-title');
  const store = require('./session') as typeof import('./session');
  try {
    // The hint must be a direct instruction, not an opt-in models routinely skip.
    assert.doesNotMatch(TITLE_HINT, /\boptional\b|\byou may\b|uncertain/i, 'title hint must not read as optional');
    assert.match(TITLE_HINT, /first line/i);
    // Its template and example lines, copied verbatim, are stripped but never saved as a title.
    const example = /Example first line: (\[\[prom-title:[^\]]+\]\])/.exec(TITLE_HINT)![1];
    const template = /exactly (\[\[prom-title:[^\]]+\]\])/.exec(TITLE_HINT)![1];
    assert.equal(template, '[[prom-title:Name In 3 To 7 Words]]');
    for (const copied of [example, template, '[[prom-title:e36 rear brake upgrade]]', '[[prom-title:NAME IN 3 TO 7 WORDS]]']) {
      assert.deepEqual(new TitlePass().finish(`${copied}\nAnswer`), { text: 'Answer', title: '', markerOnly: false }, copied);
    }
    const title = '修复 Phone Notifications', body = '```json\n{"a": "[[prom-title:literal]]"}\n```';
    const header = `[[prom-title:${title}]]\r\n`;
    for (const [raw, visible, name] of [
      [header + body, body, title], ['[[prom-title:Phone Alerts]]', '', 'Phone Alerts'],
      [body, body, ''], ['[Title:Keep this]', '[Title:Keep this]', ''], ['[', '[', ''],
      ['[[prom-ti', '', ''],
      // A marker that never closes keeps the answer (it used to end the turn as missing_final).
      ['[[prom-title:unterminated', 'unterminated', ''],
      ['[[prom-title: Yes, that works.', 'Yes, that works.', ''],
      ['[[prom-title:Yes, that works.\n', 'Yes, that works.', ''],
      ['**[[prom-title:Yes, that works.\r\n\r\n', 'Yes, that works.', ''],
      ['[[prom-title:' + 'x'.repeat(130) + '\nReal answer', 'x'.repeat(130) + '\nReal answer', ''],
      ['[[prom-title:Sure, ' + 'this answer keeps going on one line '.repeat(4) + 'and never closes.', 'Sure, ' + 'this answer keeps going on one line '.repeat(4) + 'and never closes.', ''],
      ['[[prom-title:' + 'y'.repeat(1100), 'y'.repeat(1100), ''],
      // A short unclosed line before more text is a forgotten ]]: dropped, not saved.
      ['[[prom-title:Kyoto Trip\nHello', 'Hello', ''],
      ['[[prom-title:Kyoto Trip\n\nHello', 'Hello', ''],
      ['[[prom-title:Kyoto Trip\r\n  indented code', '  indented code', ''],
      // An over-long header that does close is still stripped.
      ['[[prom-title:' + 'Long title words '.repeat(7) + ']]\nHello', 'Hello', ''],
      // An over-long header that closes keeps the answer text after its ]] (same line too).
      ['[[prom-title:' + 'Long title words '.repeat(7) + ']] Sure, the answer is 42.\nMore', 'Sure, the answer is 42.\nMore', ''],
      ['[[prom-title:' + 'Long title words '.repeat(7) + ']] Sure, the answer is 42.', 'Sure, the answer is 42.', ''],
      ['**[[prom-title:' + 'Long title words '.repeat(7) + ']]** Sure, the answer is 42.', 'Sure, the answer is 42.', ''],
      // A short unclosed line that reads as a sentence is answer text, not a forgotten ]].
      ['[[prom-title:Sure, the answer is 42.\nHere is why: math.', 'Sure, the answer is 42.\nHere is why: math.', ''],
      ['[[prom-title:Do not expose a@b.com]]\nHello', 'Hello', ''],
      ['[[prom-title:Kyoto Trip]] Sure, the answer is 42.', 'Sure, the answer is 42.', 'Kyoto Trip'],
      ['[[prom-title:Kyoto Trip]] Para one.\n\nPara two.', 'Para one.\n\nPara two.', 'Kyoto Trip'],
      ['[[prom-title:Kyoto Trip]]Hello there', 'Hello there', 'Kyoto Trip'],
      ['**[[prom-title:Kyoto Trip]]** Sure', 'Sure', 'Kyoto Trip'],
      [' [[prom-title:Kyoto Trip]]\nHello', 'Hello', 'Kyoto Trip'],
      ['\n[[prom-title:Kyoto Trip]]\nHello', 'Hello', 'Kyoto Trip'],
      ['  **[[prom-title:Kyoto Trip]]**\nHello', 'Hello', 'Kyoto Trip'],
      ['**[[prom-title:Kyoto Trip]]**\nHello', 'Hello', 'Kyoto Trip'],
      ['[[prom-title:Kyoto Trip]]\n\nHello', 'Hello', 'Kyoto Trip'],
      ['[[prom-title:Kyoto Trip]]\r\n\r\nHello', 'Hello', 'Kyoto Trip'],
      ['[[prom-title:CI/CD Pipeline]]\nHello', 'Hello', 'CI/CD Pipeline'],
      [' Hello there', ' Hello there', ''],
      ['\n*emphasis* stays', '\n*emphasis* stays', ''],
    ]) {
      for (let split = 0; split <= raw.length; split++) {
        const p = new TitlePass();
        assert.equal(p.push(raw.slice(0, split)) + p.push(raw.slice(split)) + p.endItem(), visible);
        assert.deepEqual(p.finish(raw), { text: visible, title: name, markerOnly: !visible });
        const chars = new TitlePass();
        let streamed = '';
        for (const ch of raw) streamed += chars.push(ch);
        assert.equal(streamed + chars.endItem(), visible, `char-by-char: ${JSON.stringify(raw)}`);
      }
    }
    const multi = new TitlePass();
    const lead = 'Looking at the setting.\n';
    assert.equal(multi.push(lead), lead);
    assert.equal(multi.startItem() + multi.push(header + body) + multi.endItem(), body);
    assert.equal(multi.finish(lead + header + body).text, lead + body);
    assert.equal(multi.finish(header + body).text, body);
    assert.equal(new TitlePass().finish(header + body).text, body, 'nonstreaming adapter');
    assert.equal(beginChatTitle('absent', 'hello'), undefined);
    assert.equal(store.sessionExists('absent'), false);
    const id = 'native-fixture', session = store.getSession(id);
    for (let i = 0; i < 8; i++) store.addMessage(id, { role: 'user', content: 'Can you look at this?', timestamp: Date.now() });
    assert.equal(beginChatTitle(id, 'Repeat [[prom-title:exactly]]'), undefined);
    const attempt = () => { const tx = beginChatTitle(id, 'It rings twice')!; tx.offer(title); return tx; };
    const first = attempt(), second = attempt(), activity = session.lastActiveAt;
    assert.equal(first.commit(), title); assert.equal(second.commit(), undefined);
    assert.equal(session.lastActiveAt, activity);
    assert.equal(JSON.parse(fs.readFileSync(store.getSessionPath(id), 'utf8')).autoTitleLocked, true);
    store.renameSession(id, 'Mine'); assert.equal(beginChatTitle(id, 'later'), undefined);
    for (const race of ['manual', 'delete', 'replace', 'write-failure']) {
      const owner = store.getSession(race); owner.title = 'Temporary';
      const tx = beginChatTitle(race, 'test')!; tx.offer(title);
      if (race === 'manual') store.renameSession(race, 'Personal name');
      if (race === 'delete' || race === 'replace') store.deleteSession(race);
      if (race === 'replace') store.getSession(race);
      if (race === 'write-failure') fs.mkdirSync(store.getSessionPath(race), { recursive: true });
      assert.equal(tx.commit(), undefined);
      if (race === 'delete') assert.equal(store.sessionExists(race), false);
      if (race === 'replace') assert.notEqual(store.getSession(race).title, title);
      if (race === 'manual') assert.equal(owner.title, 'Personal name');
      if (race === 'write-failure') { assert.equal(owner.title, 'Temporary'); assert.ok(!owner.autoTitleLocked); fs.rmdirSync(store.getSessionPath(race)); store.flushSession(race); }
    }
    console.log('PASS: all split boundaries, item and result-only replies; late, manual, overlapping, deleted/replaced and failed title saves');
  } finally { await store.flushPendingChatAuditWrites(); fs.rmSync(root, { recursive: true, force: true }); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
