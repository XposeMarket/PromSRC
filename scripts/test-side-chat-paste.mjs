import assert from 'node:assert/strict';
import { takePastedFiles } from '../web-ui/src/features/chat/clipboard-files.js';

const one = { name: 'one', size: 2, type: 'text/plain' };
const picture = { ...one, type: 'image/png' };
const item = f => ({ kind: 'file', getAsFile: () => f });
for (const [data, expected, consume] of [
  [undefined, [], false],
  [{ items: [{ kind: 'string', getAsFile: () => one }] }, [], false],
  [{ items: [item(null), { kind: 'file', getAsFile() { throw Error('unreadable'); } }, item(one)] }, [one], true],
  [{ files: [one, null], items: [item({ ...one }), item(picture)], getData: () => '   ' }, [one, picture], true],
  [{ files: [one], getData: t => t === 'text/plain' ? 'keep text' : '' }, [one], false],
]) {
  let prevented = 0;
  const files = takePastedFiles({ clipboardData: data, preventDefault() { prevented++; } });
  assert.deepEqual(files, expected);
  if (expected.length) assert.equal(files[0], expected[0], 'keep the first file object, not the duplicate');
  assert.equal(prevented, Number(consume));
}
console.log('PASS side chat clipboard files and plain-text paste contract');
