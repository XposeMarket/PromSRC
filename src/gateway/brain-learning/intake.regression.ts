import assert from 'node:assert/strict';
import { extractReceipt, resolveOriginal } from './intake';
import { digest } from './journal';
const row = { stamp: 77, version: digest('Never do that') };
const msg = { timestamp: 77, role: 'user', content: 'Never do that' };
assert.equal(resolveOriginal(row, [msg], digest), msg.content);
for (const history of [[msg, msg], [{ ...msg, role: 'assistant' }], [{ ...msg, content: 'changed' }], []])
  assert.equal(resolveOriginal(row, history, digest), undefined);
assert.equal(
  extractReceipt(
    [
      { name: 'send', error: true },
      { name: 'send', error: false },
    ],
    [],
    true,
  ).outcome,
  'unknown',
);
assert.equal(extractReceipt([{ name: 'send', error: true }], [], true).outcome, 'failed');
assert.equal(extractReceipt([], [], false).partial, true);
console.log('PASS exact originals, ambiguous source refusal and tool failure is not terminal success');
