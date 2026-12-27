import assert from 'node:assert/strict';
import { normalizeExternalAppWrapperTool } from './agents-runtime/wrapper-normalizers.js';
import { postIdList } from '../extensions/bundled/connectors/x/x-api-client.js';

// The x_posts schema advertises `ids` for get_posts; the connector reads `post_ids`.
const fromIds = normalizeExternalAppWrapperTool('x_posts', { action: 'get_posts', ids: ['1', '2'] });
assert.equal(fromIds?.name, 'x_api_get_posts');
assert.deepEqual(fromIds?.args, { post_ids: ['1', '2'] });

const explicit = normalizeExternalAppWrapperTool('x_posts', { action: 'get_posts', post_ids: ['3'], ids: ['4'] });
assert.deepEqual(explicit?.args.post_ids, ['3'], 'an explicit post_ids wins');

const single = normalizeExternalAppWrapperTool('x_posts', { action: 'get_post', post_id: '5', ids: ['6'] });
assert.deepEqual(single?.args, { post_id: '5', ids: ['6'] }, 'other actions are not rewritten');

// A comma-separated string used to be reported as "post_ids is required".
assert.deepEqual(postIdList('2135450206284214565,2133383049790562584'), ['2135450206284214565', '2133383049790562584']);
assert.deepEqual(postIdList('1, 2\n3'), ['1', '2', '3']);
assert.deepEqual(postIdList(['7', '8']), ['7', '8']);
assert.deepEqual(postIdList(undefined), [], 'missing ids still reach the "post_ids is required" error');
assert.deepEqual(postIdList(''), []);
assert.throws(() => postIdList('1,abc'), /numeric X ID/);
assert.throws(() => postIdList(2135450206284214565), /strings, not numbers/);

console.log('x-wrapper regression passed');
