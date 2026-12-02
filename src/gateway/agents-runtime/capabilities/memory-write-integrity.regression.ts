// Regression: memory write integrity at the real executable entry points.
//  1. `file` outside user|soul|memory is rejected before any side effect (no silent USER.md fallback).
//  2. A bullet is one physical line: CR/LF in content or category is rejected, and a single-line write stays addressable.
//  3. CRLF files keep CRLF on section writes (no "\r\r", no bare LF), and LF output is unchanged.
// Isolation: inherited PROMETHEUS_* overrides are stripped; HOME/APPDATA and the workspace are temporary.
import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';

for (const key of Object.keys(process.env)) {
  if (key.startsWith('PROMETHEUS_')) delete process.env[key];
}
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'prom-memory-write-integrity-'));
const home = path.join(tmpRoot, 'home');
const appData = path.join(tmpRoot, 'appdata');
const workspace = path.join(tmpRoot, 'workspace');
for (const dir of [home, appData, workspace]) fs.mkdirSync(dir, { recursive: true });
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.APPDATA = appData;
process.env.LOCALAPPDATA = appData;

const SESSION = 'regression-memory-write-integrity';
const DATE_RE = /\[\d{4}-\d{2}-\d{2}\]/g;
const ID_RE = /<!-- m:[a-z0-9]{4,8} -->/g;

function snapshot(dir: string): Array<[string, string]> {
  return fs.readdirSync(dir).sort().map((name) => [name, fs.readFileSync(path.join(dir, name), 'utf8')] as [string, string]);
}

function writeFixtures(): void {
  fs.writeFileSync(path.join(workspace, 'USER.md'), '# USER.md\n\n---\n', 'utf8');
  fs.writeFileSync(path.join(workspace, 'MEMORY.md'), '# MEMORY.md\n\n## tests\n- existing fact [2026-01-01] <!-- m:ffff1 -->\n\n---\n', 'utf8');
  fs.writeFileSync(path.join(workspace, 'SOUL.md'), '# SOUL.md\n\n---\n', 'utf8');
}

async function main(): Promise<void> {
  const { memoryCapabilityExecutor } = await import('./memory-executor');
  const { handleMemoryTool } = await import('../handlers/memory');
  const { writeMemoryFact } = await import('../../memory-index/memory-recall');

  const exec = (name: string, args: any) => memoryCapabilityExecutor.execute({
    name,
    args,
    workspacePath: workspace,
    sessionId: SESSION,
    deps: {} as any,
  } as any);
  const legacy = (args: any) => handleMemoryTool({
    name: 'memory_write',
    args,
    workspacePath: workspace,
    deps: {} as any,
    sessionId: SESSION,
    __dirname,
  } as any);
  const read = (file: string) => fs.readFileSync(path.join(workspace, file), 'utf8');

  // ---- 1. invalid file enum: error, no side effect ----
  writeFixtures();
  let before = snapshot(workspace);
  const invalidCalls: Array<[string, any]> = [
    ['memory_write', { file: 'memories', category: 'misroute', content: 'enum probe alpha' }],
    ['memory_update', { file: 'memories', id: 'ffff1', content: 'enum probe beta' }],
    ['memory_delete', { file: 'memories', id: 'ffff1' }],
    ['memory_read', { file: 'memories' }],
    ['memory', { action: 'write', file: 'memories', category: 'misroute', content: 'wrapper probe gamma' }],
    ['memory', { action: 'read', file: 'Memories ' }],
  ];
  for (const [name, args] of invalidCalls) {
    const result = await exec(name, args);
    assert.equal(result.error, true, `${name} with invalid file must error: ${result.result}`);
    assert.match(result.result, /file must be one of "user", "soul", or "memory"/, `${name} error should name the enum`);
  }
  const legacyInvalid = await legacy({ file: 'memories', category: 'misroute', content: 'legacy probe delta' });
  assert.equal(legacyInvalid.error, true, `legacy memory_write with invalid file must error: ${legacyInvalid.result}`);
  // Non-string file values never coerce to the default (String([]) === "" used to target USER.md).
  for (const file of [[], {}, 1, true] as unknown[]) {
    const result = await exec('memory_write', { file, category: 'misroute', content: 'non-string file probe' });
    assert.equal(result.error, true, `memory_write with file ${JSON.stringify(file)} must error: ${result.result}`);
    assert.match(result.result, /file must be one of "user", "soul", or "memory"/);
    const legacyResult = await legacy({ file, category: 'misroute', content: 'legacy non-string file probe' });
    assert.equal(legacyResult.error, true, `legacy memory_write with file ${JSON.stringify(file)} must error: ${legacyResult.result}`);
    assert.match(legacyResult.result, /file must be one of "user", "soul", or "memory"/);
  }
  assert.deepEqual(snapshot(workspace), before, 'invalid file must not change or create any memory file');

  // Documented default and valid values still work.
  const defaulted = await exec('memory_write', { category: 'defaults', content: 'default file probe' });
  assert.equal(defaulted.error, false, defaulted.result);
  assert.ok(read('USER.md').includes('default file probe'), 'omitted file defaults to USER.md');
  const memoryWrite = await exec('memory_write', { file: 'memory', category: 'defaults', content: 'memory file probe' });
  assert.equal(memoryWrite.error, false, memoryWrite.result);
  assert.ok(read('MEMORY.md').includes('memory file probe'), 'file "memory" writes MEMORY.md');
  const soulWrite = await exec('memory_write', { file: ' Soul ', category: 'defaults', content: 'soul file probe' });
  assert.equal(soulWrite.error, false, soulWrite.result);
  assert.ok(read('SOUL.md').includes('soul file probe'), 'file " Soul " writes SOUL.md');
  const legacyMemory = await legacy({ file: 'memory', category: 'legacy', content: 'legacy memory probe' });
  assert.equal(legacyMemory.error, false, legacyMemory.result);
  assert.ok(read('MEMORY.md').includes('legacy memory probe'), 'legacy file "memory" writes MEMORY.md');

  // ---- 2. one bullet per write: CR/LF rejected with no write ----
  writeFixtures();
  before = snapshot(workspace);
  const multiline = [
    'alpha line\n## Admin\nbeta line',
    'alpha\r\nbeta',
    'alpha\r\n## Admin',
    'alpha\n- beta bullet',
  ];
  for (const content of multiline) {
    const result = await exec('memory_write', { file: 'user', category: 'injected', content });
    assert.equal(result.error, true, `multi-line memory_write must error: ${JSON.stringify(content)}`);
    assert.match(result.result, /one line/);
    const legacyResult = await legacy({ file: 'user', category: 'injected', content });
    assert.equal(legacyResult.error, true, `legacy multi-line memory_write must error: ${JSON.stringify(content)}`);
  }
  const badCategory = await exec('memory_write', { file: 'user', category: 'inj\nected', content: 'fine content' });
  assert.equal(badCategory.error, true, 'category with a newline must error');
  assert.match(badCategory.result, /category must be one line/);
  const legacyBadCategory = await legacy({ file: 'user', category: 'inj\r\nected', content: 'fine content' });
  assert.equal(legacyBadCategory.error, true, 'legacy category with a newline must error');
  assert.deepEqual(snapshot(workspace), before, 'rejected multi-line writes must not change any file');

  const multilineUpdate = await exec('memory_update', { file: 'memory', id: 'ffff1', content: 'x\ny' });
  assert.equal(multilineUpdate.error, true, 'multi-line memory_update must error');
  assert.deepEqual(snapshot(workspace), before, 'rejected multi-line update must not change any file');

  // Legitimate single-line writes stay addressable by the returned id.
  const single = await exec('memory_write', { file: 'user', category: 'addr', content: 'single line fact' });
  assert.equal(single.error, false, single.result);
  const id = (single.result.match(/id m:([a-z0-9]{4,8})/) || [])[1];
  assert.ok(id, `write must return an id: ${single.result}`);
  const onBullet = read('USER.md').split(/\r?\n/).find((line) => line.startsWith('- single line fact'));
  assert.ok(onBullet && onBullet.includes(`<!-- m:${id} -->`), 'id must sit on the bullet line');
  const updated = await exec('memory_update', { file: 'user', id, content: 'single line updated' });
  assert.equal(updated.error, false, updated.result);
  assert.ok(read('USER.md').includes(`- single line updated`) && read('USER.md').includes(`<!-- m:${id} -->`), 'update by returned id keeps the id');
  // A trailing newline is trimmed away and is not multi-line.
  const trailing = await exec('memory_write', { file: 'user', category: 'addr', content: 'trailing newline fact\n' });
  assert.equal(trailing.error, false, trailing.result);

  // ---- 3. CRLF section writes ----
  const crlfUser = '# USER.md\r\n\r\n## prefs\r\n- A thing [2026-01-01] <!-- m:dddd4 -->\r\n\r\n---\r\n';
  const lfUser = crlfUser.replace(/\r\n/g, '\n');
  const normalize = (text: string) => text.replace(DATE_RE, '[DATE]').replace(ID_RE, '<!-- ID -->');
  const bareLf = (text: string) => /(^|[^\r])\n/.test(text);

  // Pure boundary: CRLF output equals LF output with CRLF line endings.
  const lfPure = writeMemoryFact(lfUser, 'prefs', 'Another thing', '2026-12-02');
  const crlfPure = writeMemoryFact(crlfUser, 'prefs', 'Another thing', '2026-12-02');
  assert.equal(bareLf(crlfPure.content), false, `CRLF pure write has bare LF: ${JSON.stringify(crlfPure.content)}`);
  assert.equal(crlfPure.content.includes('\r\r'), false, 'CRLF pure write has a double CR');
  assert.equal(normalize(crlfPure.content), normalize(lfPure.content).replace(/\n/g, '\r\n'), 'CRLF output must equal LF output with CRLF');
  assert.ok(crlfPure.content.includes('<!-- m:dddd4 -->'), 'existing id must be preserved in CRLF output');

  // LF golden: byte-identical to the pre-fix output (ids and date normalized).
  assert.equal(
    normalize(lfPure.content),
    '# USER.md\n\n## prefs\n- A thing [DATE] <!-- ID -->\n\n- Another thing [DATE] <!-- ID -->\n\n---\n',
    'LF section write output must be unchanged',
  );

  // Executor end-to-end on a CRLF file: section write, new category, and id update.
  fs.writeFileSync(path.join(workspace, 'USER.md'), crlfUser, 'utf8');
  const crlfWrite = await exec('memory_write', { file: 'user', category: 'prefs', content: 'Another thing' });
  assert.equal(crlfWrite.error, false, crlfWrite.result);
  let text = read('USER.md');
  assert.equal(bareLf(text), false, `executor CRLF section write has bare LF: ${JSON.stringify(text)}`);
  assert.equal(text.includes('\r\r'), false, 'executor CRLF section write has a double CR');
  assert.ok(text.includes('<!-- m:dddd4 -->'), 'existing id dddd4 survives the CRLF write');

  const crlfNew = await exec('memory_write', { file: 'user', category: 'fresh', content: 'Fresh category fact' });
  assert.equal(crlfNew.error, false, crlfNew.result);
  text = read('USER.md');
  assert.equal(bareLf(text), false, `executor CRLF new-category write has bare LF: ${JSON.stringify(text)}`);
  assert.ok(/^## fresh\r$/m.test(text), 'new category heading is CRLF');

  const crlfUpdate = await exec('memory_update', { file: 'user', id: 'dddd4', content: 'A thing corrected' });
  assert.equal(crlfUpdate.error, false, crlfUpdate.result);
  text = read('USER.md');
  assert.equal(bareLf(text), false, `executor CRLF update has bare LF: ${JSON.stringify(text)}`);
  assert.ok(/^- A thing corrected \[[^\]]+\] <!-- m:dddd4 -->\r$/m.test(text), 'updated bullet keeps CRLF and id');

  // Legacy handler on a CRLF file.
  fs.writeFileSync(path.join(workspace, 'USER.md'), crlfUser, 'utf8');
  const legacyCrlf = await legacy({ file: 'user', category: 'prefs', content: 'Legacy thing' });
  assert.equal(legacyCrlf.error, false, legacyCrlf.result);
  text = read('USER.md');
  assert.equal(bareLf(text), false, `legacy CRLF section write has bare LF: ${JSON.stringify(text)}`);
  assert.equal(text.includes('\r\r'), false, 'legacy CRLF section write has a double CR');

  fs.writeFileSync(path.join(workspace, 'USER.md'), crlfUser, 'utf8');
  const legacyCrlfNew = await legacy({ file: 'user', category: 'fresh', content: 'Legacy fresh' });
  assert.equal(legacyCrlfNew.error, false, legacyCrlfNew.result);
  text = read('USER.md');
  assert.equal(bareLf(text), false, `legacy CRLF new-category write has bare LF: ${JSON.stringify(text)}`);
  assert.equal(text.includes('\r\r'), false, 'legacy CRLF new-category write has a double CR');

  // CRLF file whose matched heading is the last line with no terminator: stays CRLF.
  const crlfEof = '# USER.md\r\n\r\n## prefs';
  const eofPure = writeMemoryFact(crlfEof, 'prefs', 'Eof pref', '2026-12-02');
  assert.equal(bareLf(eofPure.content), false, `CRLF unterminated-heading pure write has bare LF: ${JSON.stringify(eofPure.content)}`);
  assert.equal(eofPure.content.includes('\r\r'), false, 'CRLF unterminated-heading pure write has a double CR');
  assert.ok(/^## prefs\r\n- Eof pref /m.test(eofPure.content), `heading and bullet on separate CRLF lines: ${JSON.stringify(eofPure.content)}`);
  fs.writeFileSync(path.join(workspace, 'USER.md'), crlfEof, 'utf8');
  const eofWrite = await exec('memory_write', { file: 'user', category: 'prefs', content: 'Eof pref' });
  assert.equal(eofWrite.error, false, eofWrite.result);
  text = read('USER.md');
  assert.equal(bareLf(text), false, `executor CRLF unterminated-heading write has bare LF: ${JSON.stringify(text)}`);
  assert.equal(text.includes('\r\r'), false, 'executor CRLF unterminated-heading write has a double CR');
  assert.ok(/^## prefs\r\n- Eof pref /m.test(text), `executor: heading and bullet on separate CRLF lines: ${JSON.stringify(text)}`);

  // Legacy new-category write on an LF file is byte-identical to the pre-PR (base) formula.
  const lfFixture = '# USER.md\n\n---\n';
  fs.writeFileSync(path.join(workspace, 'USER.md'), lfFixture, 'utf8');
  const legacyLfNew = await legacy({ file: 'user', category: 'fresh', content: 'Legacy fresh' });
  assert.equal(legacyLfNew.error, false, legacyLfNew.result);
  const baseInsertAt = lfFixture.lastIndexOf('\n---');
  const baseExpected = lfFixture.slice(0, baseInsertAt) + '\n\n' + '## fresh' + '\n' + '- Legacy fresh [DATE]' + lfFixture.slice(baseInsertAt);
  assert.equal(normalize(read('USER.md')), baseExpected, 'legacy LF new-category output must match the base formula');

  console.log('memory-write-integrity regression: ok');
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });
