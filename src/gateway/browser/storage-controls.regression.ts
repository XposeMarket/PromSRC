import assert from 'node:assert/strict';
import { managedCacheArgs, validCacheBudget } from './storage-controls';
for (const mib of [64, 128, 256, 512]) {
  assert(validCacheBudget(mib));
  assert.deepEqual(managedCacheArgs(mib), [`--disk-cache-size=${mib * 1048576}`]);
}
assert(validCacheBudget(0));
assert.deepEqual(managedCacheArgs(0), []);
for (const value of [undefined, -1, NaN, Infinity, 1, 64.5, 1024, '64', null, ['128'], {}, true]) {
  assert(!validCacheBudget(value));
  assert.deepEqual(managedCacheArgs(value), []);
}
console.log('PASS managed Chrome budget, defaults, disable, invalid values');
