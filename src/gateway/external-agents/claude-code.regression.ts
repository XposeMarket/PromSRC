import assert from 'assert';
import { ClaudeCodeAdapter, claudeRequestCard } from './adapters/claude-code';
async function main() {
  const command = { command: '/fixture/claude', args: [], source: '/fixture/claude' };
  const inputs: any[] = [];
  let closes = 0;
  let bound = '';
  let permission: any;
  const query = (input: any) => {
    inputs.push(input);
    assert.ok(bound, 'identity persisted before SDK launch');
    const session = input.options.resume || input.options.sessionId;
    return { close() { closes++; }, async interrupt() {}, async *[Symbol.asyncIterator]() {
      assert.equal(typeof input.prompt[Symbol.asyncIterator], 'function');
      const message = await input.prompt[Symbol.asyncIterator]().next();
      assert.equal(message.value.message.content[0].text, 'hi');
      yield { type: 'system', subtype: 'init', session_id: session, model: 'claude-default' };
      permission = await input.options.canUseTool('Bash', { command: 'npm test' }, { signal: new AbortController().signal });
      yield { type: 'stream_event', session_id: session, event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hello' } } };
      yield { type: 'assistant', session_id: session, message: { content: [{ type: 'text', text: 'Hello' }] } };
      yield { type: 'result', subtype: 'success', session_id: session, result: 'Hello' };
    } };
  };
  const adapter = new ClaudeCodeAdapter({ resolve: () => command, status: async () => true, query });
  assert.equal((await adapter.detect()).found, true);
  assert.equal(inputs.length, 0, 'detection does not launch SDK');
  assert.equal((await adapter.verify()).status, 'ready');
  assert.equal(inputs.length, 0, 'verification does not submit a model prompt');
  const events: any[] = [];
  const base = { sessionId: 's', cwd: '/fixture', text: 'hi', signal: new AbortController().signal, emit: (e: any) => events.push(e), onSessionBound: (id: string) => { bound = id; }, requestUser: async () => ({ optionId: 'allow' }) };
  const first = await adapter.runTurn(base);
  assert.equal(first.status, 'completed'); assert.equal(first.finalText, 'Hello');
  assert.equal(events.filter((e) => e.type === 'text_delta').length, 1);
  assert.equal(permission.behavior, 'allow');
  assert.equal(inputs[0].options.pathToClaudeCodeExecutable, command.command);
  for (const key of ['model', 'permissionMode', 'tools', 'mcpServers', 'settingSources']) assert.ok(!(key in inputs[0].options), `preserve own ${key}`);
  assert.deepEqual(inputs[0].options.systemPrompt, { type: 'preset', preset: 'claude_code' });
  await adapter.runTurn({ ...base, upstreamSessionId: first.upstreamSessionId, requestUser: async () => ({ optionId: 'deny' }) });
  assert.equal(inputs[1].options.resume, first.upstreamSessionId);
  assert.equal(permission.behavior, 'deny');
  assert.equal(closes, 2); assert.equal(adapter.isRunning(), false);
  // A restored background notification can finish before the new prompt is answered.
  for (const answer of ['Still checking.', '']) {
    const resumed = new ClaudeCodeAdapter({ resolve: () => command, query: () => ({
      close() {}, async *[Symbol.asyncIterator]() {
        yield { type: 'result', subtype: 'success', result: '' };
        if (!answer) return;
        yield { type: 'assistant', message: { content: [{ type: 'text', text: answer }] } };
        yield { type: 'result', subtype: 'success', result: '' };
      },
    }) });
    const reply = await resumed.runTurn({ ...base, upstreamSessionId: first.upstreamSessionId });
    assert.equal(reply.finalText, answer, 'an empty result must not discard the actual reply');
    assert.equal(reply.status, answer ? 'completed' : 'failed', 'never save an invisible success');
  }
  const abort = new AbortController(); abort.abort();
  const stopped = await adapter.runTurn({ ...base, signal: abort.signal });
  assert.equal(stopped.status, 'interrupted');
  assert.equal(stopped.upstreamSessionId, '', 'a new chat has no upstream session until launch');
  const stoppedResume = await adapter.runTurn({ ...base, upstreamSessionId: first.upstreamSessionId, signal: abort.signal });
  assert.equal(stoppedResume.upstreamSessionId, first.upstreamSessionId);
  const duringBinding = new AbortController();
  const neverStarted = await adapter.runTurn({ ...base, signal: duringBinding.signal, onSessionBound: (id) => { bound = id; duringBinding.abort(); } });
  assert.equal(neverStarted.upstreamSessionId, '');
  assert.equal(bound, '', 'remove the provisional binding when stopped before launch');
  assert.equal(inputs.length, 2);
  assert.equal((await new ClaudeCodeAdapter({ resolve: () => null }).verify()).status, 'not_installed');
  assert.equal((await new ClaudeCodeAdapter({ resolve: () => command, status: async () => false, query }).verify()).status, 'signed_out');
  const probe = (output: object, code: number) => new ClaudeCodeAdapter({
    resolve: () => ({ source: 'fixture', command: process.execPath, args: ['-e', `console.log(${JSON.stringify(JSON.stringify(output))}); process.exitCode = ${code}`, '--'] }),
    query,
  }).verify();
  assert.equal((await probe({ loggedIn: false }, 1)).status, 'signed_out');
  assert.equal((await probe({ loggedIn: true }, 0)).status, 'ready');
  assert.equal((await probe({}, 0)).status, 'error');
  assert.equal((await probe({}, 2)).status, 'error');
  await adapter.shutdown();
  // Import the installed real SDK without invoking query or launching the CLI.
  const load = new Function('return import("@prometheus/claude-driver")');
  assert.equal(typeof (await load()).createQuery, 'function');
  // Request cards show the real file and content, never raw JSON.
  const writePath = 'C:\\Users\\me\\My  Notes\\a.txt';
  const write = claudeRequestCard('Write', { file_path: writePath, content: 'hello' }, '/fixture');
  assert.equal(write.detail.files?.[0], writePath);
  assert.ok(!JSON.stringify(write.detail).includes('\\\\\\\\'), 'no four backslashes in a row');
  assert.equal(write.detail.reason, undefined);
  assert.equal(write.detail.preview, 'hello');
  assert.equal(claudeRequestCard('Edit', { file_path: 'f', old_string: 'a\nb', new_string: 'c' }, '/fixture').detail.preview, '- a\n- b\n+ c');
  assert.equal(claudeRequestCard('Mystery', { query: 'x', limit: 3 }, '/fixture').detail.preview, 'query: x\nlimit: 3');
  const long = claudeRequestCard('Write', { file_path: 'f', content: 'x'.repeat(5000) }, '/fixture');
  assert.ok(long.detail.preview?.endsWith('… (showing the first 2,000 of 5,000 characters)'));
  assert.ok(long.detail.preview?.startsWith('x'.repeat(2000)));
  const bash = claudeRequestCard('Bash', { command: 'ls', description: 'List files' }, '/fixture');
  assert.equal(bash.kind, 'command'); assert.equal(bash.detail.command, 'ls'); assert.equal(bash.detail.reason, 'List files');

  const notebookDelete = claudeRequestCard('NotebookEdit', { notebook_path: '/p/n.ipynb', cell_id: 'cell-7', edit_mode: 'delete' }, '/fixture');
  assert.equal(notebookDelete.title, 'Claude Code wants to delete a notebook cell');
  assert.ok(notebookDelete.detail.reason?.includes('Cell id: cell-7'), 'the cell id is shown');
  assert.equal(notebookDelete.detail.preview, undefined, 'a delete has no preview');
  assert.equal(notebookDelete.detail.files?.[0], '/p/n.ipynb');
  const notebookInsert = claudeRequestCard('NotebookEdit', { notebook_path: '/p/n.ipynb', cell_id: 'c2', cell_type: 'code', edit_mode: 'insert', new_source: 'print(1)' }, '/fixture');
  assert.equal(notebookInsert.title, 'Claude Code wants to insert a notebook cell');
  assert.ok(notebookInsert.detail.reason?.includes('Cell type: code'));
  assert.equal(notebookInsert.detail.preview, 'print(1)');
  assert.equal(claudeRequestCard('NotebookEdit', { notebook_path: '/p/n.ipynb', new_source: 'x' }, '/fixture').title, 'Claude Code wants to edit a notebook cell', 'edit is the default');
  const multi = claudeRequestCard('MultiEdit', { file_path: 'f', edits: [{ old_string: 'a', new_string: 'b' }], replace_all: true }, '/fixture');
  assert.ok(/all occurrences/.test(multi.detail.reason || ''), 'MultiEdit with replace_all says so');
  const perEdit = claudeRequestCard('MultiEdit', { file_path: 'f', edits: [{ old_string: 'a', new_string: 'b', replace_all: true }, { old_string: 'c', new_string: 'd' }] }, '/fixture');
  assert.equal((perEdit.detail.preview || '').match(/replaces all occurrences/g)?.length, 1, 'a per-edit replace_all is shown on that edit only');
  const extra = claudeRequestCard('Write', { file_path: 'f', content: 'x', mystery: { a: 1 } }, '/fixture');
  assert.ok(extra.detail.reason?.includes('mystery: {"a":1}'), 'an unknown argument is listed in the reason line');
  assert.equal(extra.detail.preview, 'x');
  console.log('claude-code regression: ok (fake SDK; real SDK module load only)');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
