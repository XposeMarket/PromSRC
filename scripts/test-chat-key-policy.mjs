import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { readPageSource } from './lib/page-source.cjs';

globalThis.window = globalThis;
const { composerKeyAction: action, ignoresComposerKey, sendsChat } = await import('../web-ui/src/features/chat/composer-keys.js');
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = (rel) => readPageSource(join(root, rel));

// 1. Shared decision table.
const enter = { key: 'Enter' };
assert.equal(action(enter), 'send');
for (const prop of ['ctrlKey', 'metaKey']) assert.equal(action({ ...enter, [prop]: true }), 'alternate');
for (const event of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }, { defaultPrevented: true }, { key: 'Escape' }]) assert.equal(action({ ...enter, ...event }), 'none');
for (const event of [{ shiftKey: true }, { altKey: true }, { shiftKey: true, ctrlKey: true }]) assert.equal(action({ ...enter, ...event }), 'newline');
assert.equal(action(enter, { phone: true }), 'newline');
assert.equal(action(enter, { menu: true }), 'select');
assert.equal(action({ ...enter, isComposing: true }, { menu: true }), 'none');
assert.equal(window.pmSendsChat, sendsChat, 'composer-keys exposes the guard for inline card handlers');

// 2. The real rendered inline handlers (task card in ChatPage, agent chat in SubagentsPage), run as the browser runs them.
const negatives = [
  ['composing Enter', { isComposing: true }], ['keyCode 229', { keyCode: 229 }], ['repeat', { repeat: true }],
  ['Alt+Enter', { altKey: true }], ['Shift+Enter', { shiftKey: true }], ['Escape', { key: 'Escape' }],
];
function replayInline(code, name) {
  const run = (overrides) => {
    let calls = 0; let prevented = false;
    const event = { key: 'Enter', preventDefault() { prevented = true; }, ...overrides };
    const input = { value: 'hello' };
    new Function('event', name, code).call(input, event, () => { calls += 1; });
    return { calls, prevented };
  };
  const plain = run({});
  assert.deepEqual(plain, { calls: 1, prevented: true }, `${name}: plain Enter sends once`);
  for (const [label, overrides] of negatives) assert.equal(run(overrides).calls, 0, `${name}: ${label} must not send`);
}
const chatPage = src('web-ui/src/pages/ChatPage.js');
const taskKeydown = chatPage.match(/class="aw-msg-input"[^>]*onkeydown="([^"]+)"/)?.[1];
assert.ok(taskKeydown, 'task card input handler found');
replayInline(taskKeydown.replaceAll('${idArg}', "'task-1'"), 'awSendTaskMessage');
const taskSend = chatPage.match(/<button class="aw-act" onclick="(awSendTaskMessage\(\$\{idArg\}, this\))">Send<\/button>/)?.[1];
assert.ok(taskSend, 'task card Send button still calls awSendTaskMessage');
for (const fn of ['awToggleDetail', 'awTaskAction', 'awSendTaskMessage']) {
  assert.match(chatPage, new RegExp(`^window\\.${fn} = ${fn};$`, 'm'), `${fn} is reachable from inline card handlers`);
}
// Pause can replace the controls on either side of message settlement.
for (const [refreshFirst, success, edit] of [[true,false,''],[false,false,''],[true,false,'new'],[true,true,'new'],[true,true,'']]) {
  let resolvePause, settlePost, posts = 0;
  const api = url => url.endsWith('/message') ? new Promise((resolve,reject) => {
    posts++;
    settlePost = () => success ? resolve({}) : reject(Error('offline'));
  }) : url.endsWith('/pause') ? new Promise(resolve => { resolvePause = resolve; }) : Promise.resolve({ status:'paused' });
  const code = chatPage.slice(chatPage.indexOf('async function awLoadTaskDetail('), chatPage.indexOf('\nfunction renderArtifacts('));
  const [send, act] = new Function('api','showToast','escHtml','encodeInlineJsString', `${code}\nreturn [awSendTaskMessage,awTaskAction];`)(api,()=>{},String,JSON.stringify);
  let input, button;
  const detail = {
    setAttribute(){}, removeAttribute(){},
    set innerHTML(html) {
      input = html.includes('aw-msg-input') ? { value:'', closest:()=>detail } : null;
      button = input && { closest:()=>detail };
    },
    querySelector: s => s === '.aw-msg-input' ? input : button,
  };
  detail.innerHTML = 'aw-msg-input'; input.value = '  retry  ';
  const post = send('task',input);
  const pause = act('task','pause',{ closest:()=>detail });
  if (refreshFirst) {
    resolvePause(); await pause;
    assert.deepEqual([input.value,input.disabled,button.disabled],['  retry  ',true,true], 'Pause restores draft and busy controls');
    await send('task',button); assert.equal(posts,1);
    if (edit) input.value = edit;
  }
  settlePost(); await post;
  if (!refreshFirst) { resolvePause(); await pause; }
  assert.deepEqual([input.value,input.disabled,button.disabled],[edit || (success ? '' : '  retry  '),false,false]);
}
// 2b. The real awSendTaskMessage serializes Enter and Send per task (no duplicate POST while one is pending).
{
  const start = chatPage.indexOf('const awTaskComposers = new Map();');
  const end = chatPage.indexOf('\nfunction renderArtifacts(', start);
  assert.ok(start >= 0 && end > start, 'awSendTaskMessage source found');
  const posts = []; let pending = [];
  const api = (url, opts) => new Promise((resolve, reject) => { posts.push({ url, body: opts.body }); pending.push({ resolve, reject }); });
  const send = new Function('api', 'showToast', 'awLoadTaskDetail', `${chatPage.slice(start, end)}\nreturn awSendTaskMessage;`)(api, () => {}, async () => {});
  const card = (value) => {
    const detail = { removeAttribute() {}, querySelector: (s) => (s === '.aw-msg-input' ? input : s === '.aw-msg .aw-act' ? button : null) };
    const input = { value, disabled: false, closest: () => detail };
    const button = { disabled: false, closest: () => detail };
    return { input, button };
  };
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const settle = async (ok) => { const p = pending; pending = []; for (const d of p) ok ? d.resolve({ success: true }) : d.reject(new Error('offline')); await tick(); };

  let c = card('example');
  const first = send('task-a', c.input); await tick();
  assert.deepEqual([c.input.disabled, c.button.disabled], [true, true], 'input and Send disabled while pending');
  const second = send('task-a', c.button); await tick();
  assert.equal(posts.length, 1, 'Enter then Send while pending posts once');
  await settle(true); await Promise.all([first, second]);
  assert.deepEqual([c.input.value, c.input.disabled, c.button.disabled], ['', false, false], 'draft cleared and controls restored after success');

  c = card('twice');
  const a = send('task-b', c.button); const b = send('task-b', c.button); await tick();
  assert.equal(posts.length, 2, 'double click posts once');
  await settle(true); await Promise.all([a, b]);

  c = card('retry me');
  const failed = send('task-c', c.input); await tick(); await settle(false); await failed;
  assert.deepEqual([c.input.value, c.input.disabled, c.button.disabled], ['retry me', false, false], 'failure keeps the draft and re-enables controls');
  const retry = send('task-c', c.button); await tick();
  assert.equal(posts.length, 4, 'retry after failure posts again');
  await settle(true); await retry;
  assert.equal(c.input.value, '');
  assert.ok(posts.every((p) => /^\/api\/bg-tasks\/task-[abc]\/message$/.test(p.url)));
}
const agentKeydown = src('web-ui/src/pages/SubagentsPage.js').match(/onkeydown="(if\(window\.pmSendsChat\(event\)\)\{[^"]+)"/)?.[1];
assert.ok(agentKeydown, 'agent chat input handler found');
replayInline(agentKeydown.replaceAll('${agentArg}', "'agent-1'"), 'sendSubagentChat');

// 3. Mounted composer listeners: the guard runs before the slash/skill menu can select on Enter.
function listenerBody(text, head) {
  const start = text.indexOf(head);
  assert.ok(start >= 0, `listener ${head} found`);
  return text.slice(start, start + 2600);
}
const mobile = src('web-ui/src/mobile/mobile-chat-page-runtime.js');
for (const [label, body, menuEnter] of [
  ['desktop chat-input', listenerBody(chatPage, "document.getElementById('chat-input').addEventListener('keydown'"), "popoverVisible && (e.key === 'Enter'"],
  ['phone composer', listenerBody(mobile, "input?.addEventListener('keydown', (e) => {"), "if (e.key === 'Enter' || e.key === 'Tab')"],
]) {
  const guard = body.indexOf('if (ignoresComposerKey(e)) return;');
  assert.ok(guard > 0 && guard < 120, `${label}: guard is the first statement`);
  assert.ok(body.indexOf(menuEnter) > guard, `${label}: menu Enter selection comes after the guard`);
}

// 4. Phone side chat: Return is a newline like the main phone composer; only Send submits.
const sideTextarea = mobile.match(/<textarea[^>]*id="pm-mobile-side-input"[^>]*>/)?.[0];
assert.match(sideTextarea, /enterkeyhint="enter"/);
assert.match(mobile.match(/<textarea[^>]*id="pm-composer-input"[^>]*>/)?.[0], /enterkeyhint="enter"/);
const sideKeydown = listenerBody(mobile, "sideInput?.addEventListener('keydown', (event) => {").split('});')[0];
assert.doesNotMatch(sideKeydown, /requestSubmit|dispatchEvent/);
assert.match(sideKeydown, /ignoresComposerKey\(event\)/);
assert.equal(ignoresComposerKey({ key: 'Enter', keyCode: 229 }), true);

// 5. Clipboard extraction stays identical after the module move.
const { createPastedAttachments } = await import('../web-ui/src/features/chat/pasted-attachments.js');
const paste = createPastedAttachments(new Set(['png']), new Set(['mp4']), () => 'video/mp4');
const image = new File(['image'], 'image.png', { type: 'image/png' });
const mixed = paste.getClipboardAttachmentFiles({ files: [image], items: [{ kind: 'file', getAsFile: () => image }] });
assert.equal(mixed.length, 1); assert.equal(paste.getClipboardFileKind(mixed[0]), 'image');
assert.match(mixed[0].name, /^pasted-screenshot-.*\.png$/);
assert.equal(paste.getClipboardAttachmentFiles({ files: [], items: [] }).length, 0);
const fromItems = paste.getClipboardAttachmentFiles({ files: [], items: [{ kind: 'file', getAsFile: () => image }, { kind: 'string' }] });
assert.equal(fromItems.length, 1);

console.log('PASS key policy, task/agent card bindings, mounted composer guards, phone side newline and clipboard extraction');
