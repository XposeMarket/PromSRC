import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commitProfile } from './profile-commit';
import { digest } from './journal';
for (const crash of ['archived', 'replaced', 'ack']) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-'));
  try {
    const target = path.join(dir, 'USER.md'),
      archive = path.join(dir, 'memory-archive', 'USER.archive.md');
    fs.writeFileSync(target, 'before');
    const intent = { id: 'a'.repeat(64), expected: digest('before'), check: () => true };
    assert.throws(
      () =>
        commitProfile(target, 'after', ['old'], {
          ...intent,
          checkpoint: (p) => {
            if (p === crash) throw Error('crash');
          },
        }),
      /crash/,
    );
    assert.equal(commitProfile(target, 'after', ['old'], intent), 'verified');
    assert.equal(fs.readFileSync(target, 'utf8'), 'after');
    assert.equal(fs.readFileSync(archive, 'utf8').split('\nold\n').length, 2);
    assert.throws(() => commitProfile(target, 'other', ['old'], intent));
    fs.writeFileSync(target, 'third');
    assert.throws(() => commitProfile(target, 'after', ['old'], intent));
    assert.throws(() =>
      commitProfile(target, 'bad', [], { ...intent, expected: digest('third'), check: () => false }),
    );
    assert.equal(fs.readFileSync(target, 'utf8'), 'third');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
console.log('PASS crash after archive, replacement and before ACK; stale target and disable fences');
