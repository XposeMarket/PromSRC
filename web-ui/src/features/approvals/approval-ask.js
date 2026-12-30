// What an approval says. One reading of the record for every surface: the question, one line
// that matters before answering, the exact command or text, and the rest for More.
import { reviewParts } from '../../components/ContentReview.js';
import { ASK_ICONS, askEsc, renderAskCard } from './ask-card.js';

const clean = (value) => String(value ?? '').trim();
const list = (value) => (Array.isArray(value) ? value.map(clean).filter(Boolean) : []);
const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const sentence = (value) => { const text = clean(value).replace(/[.\s]+$/, ''); return text ? `${text}.` : ''; };
const clip = (value, max) => { const text = clean(value).replace(/\s+/g, ' '); return text.length > max ? `${text.slice(0, max - 1)}…` : text; };
const host = (value) => { try { return new URL(clean(value)).host; } catch { return clip(value, 60); } };
/** "C:\Users\me\Documents" reads as "Documents"; the full path is under More. */
const shortPath = (value) => clean(value).replace(/^(?:[a-z]:\\Users\\[^\\]+\\|\/(?:home|Users)\/[^/]+\/)(?=.)/i, '');
const joined = (items) => (items.length < 3 ? items.join(' and ') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`);
const time = (value) => (Number(value) > 0 ? new Date(Number(value)).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '');
// Older gateways put the policy rule that fired here. It explains the software, not the request.
const reasonOf = (record) => { const text = clean(record.reason); return /capabilit|failing closed|\b(?:COMMIT|PROPOSE)\b|needs your OK|asks before running|requires? (?:explicit )?approval|need proposal review|proposed (?:for|before)|^Routine /i.test(text) ? '' : text; };

const FINAL = {
  post: ['Post this', 'Post'], publish: ['Publish this', 'Publish'], send: ['Send this', 'Send'], submit: ['Submit this', 'Submit'],
  purchase: ['Place this order', 'Place order'], delete: ['Delete this', 'Delete'], transfer: ['Transfer this', 'Transfer'],
};
const ONE_TIME = new Set(['elevated_command', 'remote_computer', 'dev_source_edit', 'dev_apply_live', 'final_action']);
const file = (args) => shortPath(args.path || args.filename || args.file || args.destination) || 'a file';
const TOOLS = {
  git_push: (a) => `Push ${clip(a.branch, 60) || 'your commits'} to GitHub`,
  git_commit: () => 'Commit these changes',
  open_pr: () => 'Open a pull request',
  create_file: (a) => `Create ${file(a)}`,
  write_file: (a) => `Write ${file(a)}`,
  append_file: (a) => `Add to ${file(a)}`,
  find_replace: (a) => `Edit ${file(a)}`,
  replace_lines: (a) => `Edit ${file(a)}`,
  delete_file: (a) => `Delete ${file(a)}`,
  background_spawn: () => 'Start a background agent',
  spawn_subagent: () => 'Start an agent',
  clone_repo: (a) => `Download ${clip(a.repo, 80) || 'a repository'}`,
  set_current_model: (a) => `Switch this chat to ${clip(a.model, 60) || 'another model'}`,
};
// Tools whose title already says everything that matters.
const SAYS_IT_ALL = new Set(['git_push', 'delete_file', 'clone_repo', 'set_current_model']);

function argLines(args) {
  return Object.entries(args).filter(([, value]) => value !== '' && value != null)
    .map(([key, value]) => `${key.replace(/_/g, ' ')}: ${typeof value === 'object' ? JSON.stringify(value) : value}`);
}

function toolAsk(tool, args) {
  const unified = { workspace_git: `git_${clean(args.action)}`, workspace_edit: { create: 'create_file', write: 'write_file', append: 'append_file' }[args.action] || clean(args.action) }[tool] || tool;
  const key = unified === 'git_open_pr' ? 'open_pr' : unified;
  const known = Object.hasOwn(TOOLS, key) ? TOOLS[key](args) : '';
  if (known) return { title: known, whole: SAYS_IT_ALL.has(key) };
  const act = clean(args.action).replace(/^(?:browser|desktop)_/, '') || tool.replace(/^(?:browser|desktop)_/, '');
  if (tool.startsWith('browser_')) {
    const target = clip(args.element || args.text_match, 60);
    if (act === 'click') return { title: target ? `Click “${target}”` : 'Click on this page', whole: !!target };
    if (/type|fill/.test(act)) return { title: target ? `Type in “${target}”` : 'Type on this page' };
    if (/key/.test(act) && args.key) return { title: `Press ${clip(args.key, 30)} in the browser`, whole: true };
    if (/navigate|open/.test(act) && args.url) return { title: `Open ${host(args.url)}`, whole: true };
  }
  if (tool.startsWith('desktop_')) {
    const app = clip(args.window_name || args.app, 50);
    if (/click/.test(act)) return { title: app ? `Click in ${app}` : 'Click on your screen', whole: !!app };
    if (/type/.test(act)) return { title: app ? `Type in ${app}` : 'Type on your computer' };
    if (/key/.test(act)) return { title: app ? `Press keys in ${app}` : 'Press keys on your computer' };
  }
  return { title: `Use ${clip(tool.replace(/^(?:connector|mcp)_+/, '').replace(/_+/g, ' '), 70) || 'this tool'}` };
}

/** record: an approval as the gateway sends it. */
export function approvalAsk(record = {}) {
  const args = record.toolArgs && typeof record.toolArgs === 'object' ? record.toolArgs : {};
  const tool = clean(record.toolName);
  const kind = { request_final_action_approval: 'final_action', request_dev_source_edit: 'dev_source_edit', prom_apply_dev_changes: 'dev_apply_live' }[tool] || clean(record.approvalKind);
  const rows = [];
  const row = (label, value) => { const text = Array.isArray(value) ? list(value).join('\n') : clean(value); if (text) rows.push([label, text]); };
  const ask = { title: '', note: '', code: '', quote: '', big: '', media: '', deny: 'Deny', allow: 'Allow', danger: false, rows,
    // Only offered when the gateway can really remember it.
    save: record.oneShot !== true && !ONE_TIME.has(kind) && !!(record.commandBoundary || record.pathAccess) };
  const command = clean(args.command || record.command);

  if (kind === 'remote_computer') {
    const card = record.remoteComputer || {};
    ask.title = clean(card.title) || 'Use another computer?';
    ask.note = clean(card.note || card.summary);
    if (card.note) row('Why', card.summary);
    if (card.type === 'join') { ask.big = clean(card.detail); ask.allow = 'Add'; }
    else if (card.type === 'control' || card.type === 'clear') row('About', card.detail);
    else ask.code = clean(card.detail);
    for (const fact of list(card.facts)) {
      const [, label, text] = fact.match(/^([A-Z][^:.\n]{1,22}): ([\s\S]+)$/) || [null, '', fact];
      row(label, text);
    }
    row('Files sent', card.files);
  } else if (kind === 'final_action') {
    const final = record.finalAction || {};
    const review = reviewParts(record);
    const action = clean(final.actionKind || args.action_kind).toLowerCase();
    const target = clean(final.targetLabel || args.target_label);
    const [verb, allow] = Object.hasOwn(FINAL, action) ? FINAL[action] : [target || 'Go ahead with this', 'Allow'];
    const summary = clean(final.summary || record.reason);
    ask.title = `${verb}${review?.platform && /^(?:post|publish)$/.test(action) ? ` to ${review.platform}` : ''}?`;
    ask.note = review ? [review.account, review.visibility && `visible to ${review.visibility.toLowerCase()}`].filter(Boolean).join(', ') || summary : summary;
    Object.assign(ask, { allow, deny: 'Cancel', danger: action === 'delete', quote: review?.text || '', media: review?.media || '', edit: review?.edit || '' });
    if (review && ask.note !== summary) row('Why', summary);
    row('Button', target !== allow ? target : '');
    row('Where', final.surface);
    row('When', review?.timing);
    row('Model', review?.model);
    row('Cost', review?.cost);
    row('Ends', time(final.expiresAt) && `At ${time(final.expiresAt)} if you don’t answer`);
  } else if (kind === 'dev_source_edit') {
    const edit = record.devSourceEdit || {};
    const plan = edit.plan || {};
    const files = list(edit.allowedFiles);
    ask.title = 'Edit Prometheus?';
    ask.note = [sentence(record.reason), files.length ? `${count(files.length, 'file')}.` : ''].filter(Boolean).join(' ');
    row('Files', files);
    row('Docs', edit.allowedDirs);
    row('Why', plan.reasoning);
    row('Now', plan.currentState);
    row('Fix', plan.fix);
    row('Found', (plan.evidence || []).map((item) => `${clean(item.file)}${item.lines ? `:${clean(item.lines)}` : ''}: ${clean(item.finding)}`));
    row('Steps', list(plan.steps).map((step, i) => `${i + 1}. ${step}`));
    row('After', plan.expectedWorkflow || plan.expected_workflow);
    row('Check', edit.verificationCommand);
  } else if (kind === 'dev_apply_live') {
    const apply = record.devApplyLive || {};
    const files = list(apply.files);
    Object.assign(ask, { title: 'Restart to apply changes?', note: `${count(files.length, 'file')}, checked and ready`, deny: 'Not now', allow: 'Restart' });
    row('Files', files);
    row('Ends', time(apply.expiresAt) && `At ${time(apply.expiresAt)} if you don’t answer`);
  } else if (kind === 'path_access') {
    const paths = [...new Set([record.pathAccess?.requestedPath || args.path, ...list(record.pathAccess?.requestedPaths)].map(clean).filter(Boolean))];
    Object.assign(ask, { title: paths.length > 1 ? 'Allow access to these folders?' : 'Allow access to this folder?', code: paths.join('\n') });
    row('Why', reasonOf(record));
  } else if (kind === 'elevated_command') {
    Object.assign(ask, { title: 'Run as administrator?', code: command });
    row('Folder', args.cwd);
    row('Access', 'Full administrator access, this one time');
  } else if (kind === 'command' || command) {
    const boundary = record.commandBoundary || {};
    const outside = clean(boundary.scope) && boundary.scope !== 'workspace';
    const paths = [...new Set([...list(boundary.externalPaths), ...list(record.pathAccess?.requestedPaths)])];
    ask.title = outside ? 'Run this outside your workspace?' : 'Run this command?';
    if (outside) ask.note = paths.length > 3 ? `Uses ${paths.length} places outside it` : paths.length ? `Uses ${joined(paths.map(shortPath))}` : clip(boundary.reason, 140);
    ask.code = command;
    row('Folder', args.cwd);
    if (paths.some((path) => path !== shortPath(path)) || paths.length > 3) row('Uses', paths);
    row('Settings', boundary.environmentChanges);
    if (outside && paths.length) row('Why', boundary.reason); else if (!outside) row('Why', reasonOf(record));
  } else {
    const { title, whole } = toolAsk(tool, args);
    const lines = argLines(args);
    const review = reviewParts(record);
    const reason = reasonOf(record);
    ask.title = `${title}?`;
    // A short reason is worth reading before answering. The whole list of details is not.
    if (/^(?:browser|desktop)_/.test(tool) && reason.length <= 90) ask.note = reason; else row('Why', reason);
    if (review) {
      Object.assign(ask, { quote: review.text, media: review.media });
      if (!ask.note) ask.note = [review.model, review.cost].filter(Boolean).join(', ');
    } else if (!whole && lines.length) ask.code = lines.slice(0, 6).map((line) => (line.length > 240 ? `${line.slice(0, 239)}…` : line)).join('\n');
    row('Where', record.scopedTarget);
    const full = lines.join('\n');
    if (full !== ask.code) row('Details', full);
  }
  return ask;
}

/**
 * The approval card. `act(action)` returns the trusted attributes that make a button answer:
 * action is approve, deny, approve_session or approve_always.
 */
export function renderApprovalAsk(record, act, { count: waiting = '', attrs = '' } = {}) {
  const ask = approvalAsk(record);
  return renderAskCard({
    ...ask,
    id: record.id,
    count: waiting,
    className: 'ask-approval',
    attrs,
    quote: ask.quote,
    body: ask.media,
    moreHtml: ask.edit || '',
    actions: ask.save ? [
      { label: 'Allow in this chat', attrs: act('approve_session') },
      { label: 'Always allow', attrs: act('approve_always') },
    ] : [],
    deny: { label: ask.deny, attrs: act('deny') },
    allow: { label: ask.allow, danger: ask.danger, attrs: act('approve') },
  });
}

const DONE = { approved: 'Allowed', approving: 'Allowed', executing: 'Allowed', executed: 'Allowed', running: 'Allowed', complete: 'Allowed', rejected: 'Denied', denied: 'Denied', expired: 'Expired', failed: 'Failed' };
/** One quiet line once it is answered. */
export function approvalReceipt(record, status) {
  const label = DONE[status];
  if (!label) return '';
  return `${label === 'Allowed' ? ASK_ICONS.check : ASK_ICONS.close}<span>${label}</span><span class="ask-receipt-title">${askEsc(approvalAsk(record).title.replace(/\?$/, ''))}</span>`;
}
