import assert from 'node:assert/strict';
import { normalizeExternalAppWrapperTool } from './agents-runtime/wrapper-normalizers.js';

// The x_posts schema advertises `ids` for get_posts; the connector reads `post_ids`.
const fromIds = normalizeExternalAppWrapperTool('x_posts', { action: 'get_posts', ids: ['1', '2'] });
assert.equal(fromIds?.name, 'x_api_get_posts');
assert.deepEqual(fromIds?.args, { post_ids: ['1', '2'] });

const explicit = normalizeExternalAppWrapperTool('x_posts', { action: 'get_posts', post_ids: ['3'], ids: ['4'] });
assert.deepEqual(explicit?.args.post_ids, ['3'], 'an explicit post_ids wins');

const single = normalizeExternalAppWrapperTool('x_posts', { action: 'get_post', post_id: '5', ids: ['6'] });
assert.deepEqual(single?.args, { post_id: '5', ids: ['6'] }, 'other actions are not rewritten');

console.log('x-wrapper regression passed');
