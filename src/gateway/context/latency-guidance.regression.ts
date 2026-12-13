import assert from 'node:assert/strict';
import { runCompactionTransaction, selectCompactionBatch, adaptiveCompactionTargetTokens } from './compaction-safety';
import { estimateTextTokensForModel } from './model-context';
import { getFileWebMemoryTools } from '../tools/defs/file-web-memory';

async function main() {
  const edits = getFileWebMemoryTools().find(t => t.function.name === 'workspace_edit').function.parameters.properties.edits.description;
  for (const op of ['find_replace','replace_lines','insert_after','delete_lines','write_file','create_file','standalone append','successes persist']) assert.ok(edits.includes(op), op);
  const seen = new Set<string>();
  assert.equal(selectCompactionBatch(0, 12, (end, meta) => {
    const key = `${end}:${meta}`;
    assert.ok(!seen.has(key)); seen.add(key); return false;
  }), null);
  assert.equal(seen.size, 13);
  const previous = 'Prior constraint: preserve QA. ' + 'important decision. '.repeat(50) + 'prior-tail';
  const summary = ['Primary Request and Intent','Key Technical Concepts','Files and Code Sections','Errors, Fixes, and Test Results','Problem Solving and Decisions','Recent User Messages','Pending Tasks','Current Work','Recovery Artifacts','Continue From Here']
    .map((heading,i) => `${i+1}. ${heading}:\n- ${heading} retained. Preserve QA; see receipt.`).join('\n');
  for (const workflowFailures of [undefined, 0, 1]) for (const size of [600, 45000]) {
    const text = 'state data '.repeat(size) + 'newest request';
    const source = estimateTextTokensForModel(text), prior = estimateTextTokensForModel(previous);
    const old = adaptiveCompactionTargetTokens(source, prior, 54_400);
    let renders = 0, sources = 0, commits = 0, target = 0;
    const result = await runCompactionTransaction({
      workflowFailures, messages: [text], previousSummary: previous, maxWords: 1, numCtx: 1_000_000, numPredict: 54_400,
      renderSource(batch, meta) { sources++; assert.ok(meta); return batch.join(''); },
      renderPrompt(batch, handoff, meta) { renders++; assert.ok(meta); return handoff + batch.join('') + 'receipt'; },
      async summarize(prompt) {
        assert.ok(prompt.startsWith(previous + text + 'receipt'));
        assert.match(prompt, /Output capacity: 54400 tokens/);
        target = Number(prompt.match(/Aim for about (\d+)/)?.[1]);
        if (size === 600) assert.equal(target, old);
        else if (workflowFailures === undefined) assert.ok(target > 3000 && target < old);
        else {
          assert.match(prompt, /Rewrite the previous summary/);
          assert.equal(target, Math.floor(1200 + source * (workflowFailures ? 0.006 : 0.012) + prior * 0.04));
        }
        return summary;
      },
      commit(value, passes) { commits++; assert.equal(passes, 1); assert.match(value, /Preserve QA/); },
    });
    assert.ok(result.compacted);
    assert.deepEqual([renders,sources,commits], [1,1,1]);
    console.log({ source, prior, old, target, renders, sources, commits });
  }
}
main().then(() => process.exit(0), err => { console.error(err); process.exit(1); });
