import assert from 'node:assert/strict';
import { reviewFacts } from '../web-ui/src/components/proposal-review.js';
const blank = reviewFacts({status:'pending',executorPrompt:'private',notes:'private'});
assert.match(blank,/Impact not specified/);assert.doesNotMatch(blank,/private|Low risk|Reversible/);
const review = reviewFacts({status:'pending',estimatedImpact:'<b>faster</b>',riskTier:'high',requiresBuild:true,affectedFiles:[{action:'edit'},{action:'delete'}],diffPreview:'secret contents'});
for(const phrase of ['High risk','Requires build','2 files','1 deletion','Diff available','&lt;b&gt;']) assert(review.includes(phrase),phrase);
assert.doesNotMatch(review,/secret contents|<b>|can undo/i);
assert.doesNotMatch(reviewFacts({status:'executed'}),/Decision needed/);
import { reviewDiff } from '../web-ui/src/components/proposal-review.js';
assert.equal(reviewDiff({}),'');
assert.match(reviewDiff({diffPreview:'</pre><script>'}),/&lt;\/pre&gt;&lt;script&gt;/);

console.log('PASS proposal impact, scope, unknowns, escaping and status');
assert.match(reviewFacts({riskTier:'low'}),/Low risk/);
assert.doesNotMatch(reviewFacts({riskTier:'unknown'}),/Low risk|High risk/);
