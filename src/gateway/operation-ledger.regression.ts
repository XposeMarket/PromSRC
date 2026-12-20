import assert from 'assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { OperationLedger, operationIdempotencyKey, isExternalSideEffect, isDefiniteRemoteRefusal, isGraphqlReadOnlyRequest } from './operation-ledger';

async function main(): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'operation-ledger-'));
  let checks = 0;
  const check = (fn: () => void) => { fn(); checks++; };
  try {
    let now = Date.now();
    const file = path.join(dir, 'ledger.jsonl');
    const ledger = new OperationLedger(file, () => now);
    const input = { sessionId: 'session-a', toolName: 'connector_gmail_send_email', args: { to: 'test@example.invalid', body: 'hello' } };
    const id = ledger.beginOperation(input);
    check(() => assert.equal(ledger.findOpenOperations()[0].opId, id));
    ledger.commitOperation(id, 'sent');
    check(() => assert.equal(ledger.findOpenOperations().length, 0));
    let dispatches = 0;
    const dispatch = async () => { dispatches++; return { result: 'sent', error: false }; };
    const deduped = await ledger.execute(input, dispatch);
    check(() => assert.match(String(deduped.result), /Already executed.*not repeating/));
    check(() => assert.equal(dispatches, 0));
    now += 24 * 60 * 60 * 1000 + 1;
    await ledger.execute(input, dispatch);
    check(() => assert.equal(dispatches, 1));
    const crashedInput = { ...input, args: { ...input.args, body: 'crashed' } };
    const crashId = ledger.beginOperation(crashedInput);
    const restarted = new OperationLedger(file, () => now + 1);
    const held = await restarted.execute(crashedInput, dispatch);
    check(() => assert.match(String(held.result), /Outcome uncertain after crash.*held for review/));
    check(() => assert.equal(dispatches, 1));
    check(() => assert.equal(restarted.markInterruptedOperations(now + 1).find(r => r.opId === crashId)?.status, 'uncertain'));
    await restarted.execute(crashedInput, dispatch, true);
    check(() => assert.equal(dispatches, 2));
    // Explicit known failure is retryable; transport errors are not, because outcome may be uncertain.
    const failedInput = { ...input, args: { body: 'failed' } };
    const failedId = restarted.beginOperation(failedInput);
    restarted.failOperation(failedId, 'definitively rejected');
    check(() => assert.equal(restarted.refusal(failedInput), undefined));
    const errorInput = { ...input, args: { body: 'timeout' } };
    await restarted.execute(errorInput, async () => ({ result: 'timeout', error: true }));
    check(() => assert.match(restarted.refusal(errorInput)!, /Outcome uncertain/));
    // A definite 4xx answer from the service (the Nov 28 merge refused by a failing required check)
    // is recorded failed, so the identical call is allowed once the cause is fixed.
    const mergeInput = { sessionId: 'session-a', toolName: 'connector_github_merge_pr', args: { owner: 'o', repo: 'r', pr_number: 980 } };
    let merges = 0;
    const refused = await restarted.execute(mergeInput, async () => { merges++; return { result: 'Error: GitHub API error 405: {"message":"Required status check \\"verify\\" is failing."}', error: true }; });
    check(() => assert.equal(refused.error, true));
    check(() => assert.equal(restarted.refusal(mergeInput), undefined, 'a 405 refusal does not block the retry'));
    check(() => assert.equal(restarted.findOpenOperations().some(r => r.toolName === 'connector_github_merge_pr'), false, 'a refusal is not an open operation'));
    await restarted.execute(mergeInput, async () => { merges++; return { result: 'merged', error: false }; });
    check(() => assert.equal(merges, 2));
    check(() => assert.match(restarted.refusal(mergeInput)!, /Already executed/, 'the successful merge still dedupes'));
    // A dispatch that THROWS the refusal (registered connector tools, Dec 19 2026) is settled the same way.
    const thrownInput = { ...mergeInput, args: { ...mergeInput.args, pr_number: 1316 } };
    await assert.rejects(restarted.execute(thrownInput, async () => { throw new Error('GitHub API error 405: {"message":"Required status check \\"verify\\" is expected."}'); }));
    check(() => assert.equal(restarted.refusal(thrownInput), undefined, 'a thrown 405 does not hold the retry'));
    const thrownTransport = { ...mergeInput, args: { ...mergeInput.args, pr_number: 1317 } };
    await assert.rejects(restarted.execute(thrownTransport, async () => { throw new Error('socket hang up'); }));
    check(() => assert.match(restarted.refusal(thrownTransport)!, /previous attempt returned an error \(socket hang up\)/, 'a thrown transport error stays held as uncertain'));
    const single = 'connector_github_comment';
    for (const text of ['Tool execution failed: GitHub API error 422: Validation Failed', 'Error: GitHub API error 403: forbidden', 'GitHub API error 409: conflict', 'Error: GitHub API error 429: rate limited', 'GitHub API error 404: not found']) {
      check(() => assert.equal(isDefiniteRemoteRefusal(single, text), true, text));
    }
    for (const text of ['GitHub API error 408: timeout', 'GitHub API error 500: server', 'GitHub API error 502: bad gateway', 'Error: fetch failed', 'timeout', 'Error: socket hang up after GitHub API error 404 earlier', 'Error: socket hang up after GitHub API error 404: earlier', 'GitHub API error 4040: x', '', undefined]) {
      check(() => assert.equal(isDefiniteRemoteRefusal(single, text), false, String(text)));
    }
    // Only verified single-write tools: a multi-step tool, a composite, an unknown connector or no tool never qualify.
    for (const tool of ['connector_github_update_pr', 'connector_github_close_pr', 'composite_release_notes', 'x_create_post', 'connector_notion_create_page', '', undefined]) {
      check(() => assert.equal(isDefiniteRemoteRefusal(tool, 'Error: GitHub API error 422: Validation Failed'), false, String(tool)));
    }
    const serverErrorInput = { ...mergeInput, args: { ...mergeInput.args, pr_number: 981 } };
    await restarted.execute(serverErrorInput, async () => ({ result: 'Error: GitHub API error 502: Bad Gateway', error: true }));
    check(() => assert.match(restarted.refusal(serverErrorInput)!, /Outcome uncertain/, 'a 5xx may follow a write: still held'));
    // Partial success (review finding): update_pr posts its comment, then the PATCH is refused.
    // The comment is real, so the operation stays held and a retry cannot post it twice.
    let comments = 0;
    const updateInput = { sessionId: 'session-a', toolName: 'connector_github_update_pr', args: { owner: 'o', repo: 'r', pr_number: 7, base: 'gone', comment: 'Superseded by #8' } };
    await restarted.execute(updateInput, async () => { comments++; return { result: 'Error: GitHub API error 422: {"message":"Validation Failed","errors":[{"field":"base"}]}', error: true }; });
    check(() => assert.match(restarted.refusal(updateInput)!, /Outcome uncertain/, 'a refused PATCH after a posted comment stays held'));
    check(() => assert.equal(restarted.findOpenOperations().some(r => r.toolName === 'connector_github_update_pr'), true));
    check(() => assert.equal(comments, 1, 'no second comment without force_reexecute'));
    // Records written uncertain by an older build: a verified single-write refusal is released,
    // the same error on a multi-step tool stays held.
    const legacyFile = path.join(dir, 'legacy.jsonl');
    const legacyRecord = (opId: string, toolName: string, args: Record<string, unknown>) => JSON.stringify({ opId, sessionId: 'session-a', toolName, idempotencyKey: operationIdempotencyKey('session-a', toolName, args), status: 'uncertain', at: new Date(now).toISOString(), error: 'Error: GitHub API error 405: not mergeable' });
    fs.writeFileSync(legacyFile, legacyRecord('legacy-merge', 'connector_github_merge_pr', { pr: 1 }) + '\n' + legacyRecord('legacy-close', 'connector_github_close_pr', { pr: 2, comment: 'bye' }) + '\n');
    const legacy = new OperationLedger(legacyFile, () => now);
    check(() => assert.equal(legacy.refusal({ sessionId: 'session-a', toolName: 'connector_github_merge_pr', args: { pr: 1 } }), undefined));
    check(() => assert.match(legacy.refusal({ sessionId: 'session-a', toolName: 'connector_github_close_pr', args: { pr: 2, comment: 'bye' } })!, /Outcome uncertain/));
    check(() => assert.deepEqual(legacy.findOpenOperations().map(r => r.opId), ['legacy-close']));
    check(() => assert.equal(operationIdempotencyKey('s', 't', { b: 2, a: 1 }), operationIdempotencyKey('s', 't', { a: 1, b: 2, force_reexecute: true, final_action_approval_id: 'new' })));
    check(() => assert.notEqual(operationIdempotencyKey('s', 't', { body: 'a' }), operationIdempotencyKey('s', 't', { body: 'b' })));
    // Parallel calls share a synchronous check/intent boundary.
    const concurrentInput = { ...input, args: { body: 'concurrent' } };
    await Promise.all([restarted.execute(concurrentInput, dispatch), restarted.execute(concurrentInput, dispatch)]);
    check(() => assert.equal(dispatches, 3));
    const writes: Array<[string, any]> = [
      ['connector_gmail', { action: 'send_email' }], ['connector_gmail_send_email', {}],
      ...['create_pr', 'merge_pr', 'comment', 'create_issue', 'update_issue', 'update_pr', 'close_pr', 'create_repo'].flatMap(action => [[ 'connector_github', { action } ], [`connector_github_${action}`, {}]] as Array<[string, any]>),
      ['connector_github_api_request', { method: 'POST' }], ['connector_other_api_request', { method: 'DELETE' }],
      ['connector_other', { action: 'api_request', method: 'PATCH' }],
      ...['create_post', 'delete_post', 'repost', 'like'].map(action => ['x_posts', { action }] as [string, any]),
      ...['x_api_create_post', 'x_api_delete_post', 'x_api_repost', 'x_api_like_post', 'x_api_send_dm'].map(name => [name, {}] as [string, any]),
      ['x_dm', { action: 'send' }], ['vercel_ops', { action: 'create_deployment' }],
      ['vercel_ops', { action: 'delete_project' }], ['vercel_ops', { action: 'api_request', method: 'PUT' }],
      ['connector_vercel_create_deployment', {}], ['connector_vercel_delete_deployment', {}],
    ];
    for (const [name, args] of writes) check(() => assert.equal(isExternalSideEffect(name, args), true, name));
    for (const [name, args] of [['connector_gmail', { action: 'list_emails' }], ['connector_github_get_pr', {}], ['connector_other_api_request', { method: 'GET' }], ['connector_other_api_request', {}], ['x_posts', { action: 'get_post' }], ['x_dm', { action: 'get_events' }], ['vercel_ops', { action: 'list_deployments' }], ['timer', { action: 'create' }], ['workspace_edit', { action: 'write' }]] as Array<[string, any]>) check(() => assert.equal(isExternalSideEffect(name, args), false, name));
    // GraphQL reads go over POST (Dec 9 2026: re-checking a PR head was refused as "Already executed").
    const prQuery = '{ repository(owner:"o", name:"r") { pullRequest(number:1) { headRefOid } } }';
    const gqlReads: any[] = [
      { path: '/graphql', method: 'POST', body: { query: prQuery } },
      { path: '/graphql', method: 'POST', body: { query: `# poll\nquery PrHead { viewer { login } }`, variables: { n: 1 } } },
      { path: 'https://api.github.com/graphql?x=1', method: 'post', body: JSON.stringify({ query: prQuery }) },
      { path: '/graphql', method: 'POST', body: [{ query: prQuery }, { query: 'query { viewer { login } }' }] },
    ];
    for (const args of gqlReads) {
      check(() => assert.equal(isGraphqlReadOnlyRequest(args), true, JSON.stringify(args)));
      check(() => assert.equal(isExternalSideEffect('connector_github_api_request', args), false, JSON.stringify(args)));
    }
    const tailMutation = ' mutation B { addComment(input:{subjectId:"x",body:"y"}) {clientMutationId} }';
    const gqlHashInString: any[] = [
      { path: '/graphql', method: 'POST', body: { query: 'query A { search(query:"#x", type:ISSUE, first:1){issueCount} }' + tailMutation, operationName: 'B' } },
      { path: '/graphql', method: 'POST', body: { query: 'query A { a(x:"""#""") }' + tailMutation, operationName: 'B' } },
    ];
    for (const args of gqlHashInString) check(() => assert.equal(isGraphqlReadOnlyRequest(args), false, JSON.stringify(args)));
    const gqlWrites: any[] = [
      { path: '/graphql', method: 'POST', body: { query: 'mutation { addComment(input:{subjectId:"x", body:"y"}) { clientMutationId } }' } },
      { path: '/graphql', method: 'POST', body: { query: '  mutation M { mergePullRequest(input:{pullRequestId:"x"}) { clientMutationId } }' } },
      { path: '/graphql', method: 'POST', body: [{ query: prQuery }, { query: 'mutation { a }' }] },
      { path: '/graphql', method: 'POST', body: { query: 'query { search(query:"mutation") { issueCount } }' } },
      { path: '/graphql', method: 'POST', body: { query: 'subscription { x }' } },
      { path: '/graphql', method: 'POST', body: '{not json' },
      { path: '/graphql', method: 'POST', body: {} },
      { path: '/graphql', method: 'POST' },
      { path: '/repos/o/r/issues', method: 'POST', body: { query: prQuery } },
      { path: '/graphql/mutate', method: 'POST', body: { query: prQuery } },
      // A `#` inside a string or block string is not a comment: it must not hide a later mutation.
      ...gqlHashInString,
      { path: '/graphql', method: 'PUT', body: { query: prQuery } },
      { path: '/graphql', method: 'POST', data: { query: '{a}' } },
    ];
    for (const args of gqlWrites) {
      check(() => assert.equal(isGraphqlReadOnlyRequest(args), false, JSON.stringify(args)));
      check(() => assert.equal(isExternalSideEffect('connector_github_api_request', args), true, JSON.stringify(args)));
    }
    check(() => assert.equal(isExternalSideEffect('vercel_ops', { action: 'api_request', path: '/graphql', method: 'POST', body: { query: prQuery } }), false));
    check(() => assert.equal(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).every(line => JSON.parse(line).opId), true));
    // --- Crash durability: torn tail must be repaired on disk before anything appends after it. ---
    // Sequence from the 2026-10-15 review: intent -> torn commit -> reload -> recovery write -> second reload.
    const tornFile = path.join(dir, 'torn.jsonl');
    const t0 = Date.now() - 60_000;
    const first = new OperationLedger(tornFile, () => t0);
    const tornInput = { ...input, args: { body: 'torn-commit' } };
    const tornId = first.beginOperation(tornInput);
    const fullCommit = JSON.stringify({ opId: tornId, sessionId: 'session-a', toolName: input.toolName, idempotencyKey: 'k', status: 'committed', at: new Date(t0).toISOString() });
    fs.appendFileSync(tornFile, fullCommit.slice(0, 37)); // crash mid-append: partial commit, no newline
    const reload1 = new OperationLedger(tornFile, () => t0 + 1000);
    check(() => assert.equal(reload1.findOpenOperations()[0]?.opId, tornId, 'valid intent preserved; torn commit ignored'));
    check(() => assert.equal(fs.readFileSync(tornFile, 'utf8').endsWith('\n'), true, 'torn fragment truncated off before any append'));
    check(() => assert.equal(fs.readdirSync(dir).filter(f => f.startsWith('torn.jsonl.torn-')).length, 1, 'fragment quarantined, not silently lost'));
    const uncertain = reload1.markInterruptedOperations(t0 + 1000); // recovery write appends "uncertain"
    check(() => assert.equal(uncertain.find(r => r.opId === tornId)?.status, 'uncertain'));
    let reload2!: OperationLedger;
    check(() => assert.doesNotThrow(() => { reload2 = new OperationLedger(tornFile, () => t0 + 2000); }, 'second restart parses the ledger'));
    check(() => assert.equal(reload2.findOpenOperations().find(r => r.opId === tornId)?.status, 'uncertain'));
    check(() => assert.match(reload2.refusal(tornInput)!, /Outcome uncertain/, 'uncertain op still blocks a blind retry'));
    check(() => assert.equal(fs.readFileSync(tornFile, 'utf8').split('\n').filter(Boolean).every(line => !!JSON.parse(line).opId), true));

    // A complete final record that only lost its newline is kept, and the newline is restored.
    const nlFile = path.join(dir, 'no-newline.jsonl');
    const nl = new OperationLedger(nlFile, () => t0);
    const nlId = nl.beginOperation({ ...input, args: { body: 'nl' } });
    const commitLine = JSON.stringify({ ...nl.findOpenOperations()[0], status: 'committed', resultSummary: 'sent', at: new Date(t0).toISOString() });
    fs.appendFileSync(nlFile, commitLine); // fsync of the trailing "\n" never happened
    const nlReload = new OperationLedger(nlFile, () => t0 + 1000);
    check(() => assert.equal(nlReload.findOpenOperations().length, 0, 'complete record without newline is not discarded'));
    check(() => assert.match(nlReload.refusal({ ...input, args: { body: 'nl' } })!, new RegExp(`Already executed \\(op ${nlId}\\)`)));
    nlReload.beginOperation({ ...input, args: { body: 'after-nl' } });
    check(() => assert.equal(new OperationLedger(nlFile).findOpenOperations().length, 1, 'next append lands on its own line'));
    check(() => assert.equal(fs.readdirSync(dir).some(f => f.startsWith('no-newline.jsonl.torn-')), false));

    // Corruption before the final line still fails closed (an intent is never silently dropped).
    const midFile = path.join(dir, 'mid.jsonl');
    fs.writeFileSync(midFile, `{"opId":"a","idempotencyKey":"k","status":"intent","at":"x"}\n{"opId":"b",garbage\n{"opId":"c","idempotencyKey":"k","status":"intent","at":"x"}\n`);
    check(() => assert.throws(() => new OperationLedger(midFile)));

    // startup.ts isolates ledger recovery so a damaged ledger cannot skip runtime recovery.
    const startupSrc = fs.readFileSync(path.join(__dirname, 'core', 'startup.ts'), 'utf8');
    const ledgerAt = startupSrc.indexOf('recoverOperationLedger()');
    const runtimeAt = startupSrc.indexOf('recoverInterruptedRuntimes({');
    check(() => assert.ok(ledgerAt > 0 && runtimeAt > ledgerAt, 'ledger recovery precedes runtime recovery'));
    check(() => assert.match(startupSrc.slice(ledgerAt, runtimeAt), /\}\s*catch\s*\(/, 'ledger recovery has its own catch before runtime recovery'));
    console.log(`operation-ledger: ${checks}/${checks} passed`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
