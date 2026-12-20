import { postJson } from '../features/secure-access/secure-access-core.js';

const endpoint = '/api/secure-access/brain';
const lanes = { memory: 'Memory', skills: 'Skills', workflow: 'Workflows' };
const modes = { off: 'Off', observe: 'Observe', approved: 'Owner approval' };
const kinds = {
  add: 'Remember a preference',
  replace: 'Update a fact',
  retire: 'Retire a preference',
  duplicate: 'Remove a duplicate',
  routing: 'Change when a skill is offered',
  investigate: 'Open an investigation',
  procedure: 'Review a procedure',
  design: 'Design a skill',
};
const benefits = {
  no_opportunity: 'No comparable task yet',
  inconclusive: 'Outcome unknown',
  mixed: 'Mixed results',
  observed_success: 'Success observed on a later task',
  repeated_failure: 'Failure observed on a later task',
  superseded: 'Replaced by another change',
};
const node = (name, text = '', cls = '') => {
  const el = document.createElement(name);
  el.className = cls;
  el.textContent = text;
  return el;
};
const row = (...nodes) => {
  const el = node('div', '', 'bl-row');
  el.append(...nodes);
  return el;
};
const button = (label, fn, primary = false) => {
  const b = node('button', label, primary ? 'bl-primary' : '');
  b.type = 'button';
  b.onclick = fn;
  return b;
};
const note = (text) => node('p', text);
const style = `.bl-root{max-width:740px;margin:0 auto;padding:4px 0 48px;color:var(--text,inherit);font-size:14px;line-height:1.48;overflow-wrap:anywhere}.bl-root *{box-sizing:border-box}.bl-root h2,.bl-root h3,.bl-root p{margin:0}.bl-root h2{font-size:19px;letter-spacing:-.4px}.bl-root h3{font-size:15px;font-weight:600}.bl-root p,.bl-root small{opacity:.77;font-size:13px}.bl-root .bl-row{display:flex;align-items:center;flex-wrap:wrap;gap:8px 12px}.bl-root label{display:flex;align-items:center;gap:6px;min-height:36px}.bl-root input{accent-color:var(--accent,#c4a15b)}.bl-root button,.bl-root select{min-height:36px;max-width:100%;border-radius:9px;background:transparent;border:1px solid color-mix(in srgb,currentColor 22%,transparent);padding:6px 12px;color:inherit;font:inherit;cursor:pointer}.bl-root select option{background:var(--bg,#222);color:var(--text,#eee)}.bl-root .bl-primary{background:var(--text,#eee);color:var(--bg,#191919);font-weight:600}.bl-root button:hover{opacity:.8}.bl-root button:disabled{opacity:.5}.bl-root section,.bl-root article{display:grid;gap:9px;padding:18px 0;border-bottom:1px solid color-mix(in srgb,currentColor 15%,transparent)}.bl-root .bl-diff{padding:10px 12px;white-space:pre-wrap;border-left:2px solid var(--accent,#b99b60);background:color-mix(in srgb,currentColor 4%,transparent);font:13px/1.5 ui-monospace,monospace}.bl-root .bl-old{opacity:.72;border-color:currentColor}.bl-root summary{cursor:pointer}.bl-root .bl-kicker{font-size:11px;letter-spacing:1.2px;text-transform:uppercase;opacity:.7}.bl-root .bl-alert{padding:8px 0;font-weight:600}.bl-root [hidden]{display:none}@media(max-width:600px){.bl-root{padding:0 4px 76px}.bl-root button,.bl-root select{min-height:44px}.bl-root .bl-row{gap:6px 9px}}`;

// No profile text, evidence, drafts or decisions in local storage or URL params.
export async function mountBrain(host, fetchJson) {
  const root = node('div', '', 'bl-root');
  host.replaceChildren(root);
  root.append(note('Loading review settings…'));
  const alert = node('div', '', 'bl-alert');
  alert.setAttribute('role', 'status');
  alert.hidden = true;
  let busy = false;
  function render(s, examplesFor) {
    if (!Object.hasOwn(modes, s?.mode) || !Array.isArray(s.cases)) throw Error('Unavailable');
    root.replaceChildren(node('style', style), alert);
    alert.hidden = true;
    const send = async (body, detail) => {
      if (busy || !root.isConnected) return;
      busy = true;
      root.inert = true;
      try {
        const data = await postJson(fetchJson, endpoint, { ...body, generation: s.generation }, detail);
        if (root.isConnected)
          render(
            data,
            body.action === 'offers' ? 'offers' : ['later', 'examples'].includes(body.action) ? body.id : null,
          );
      } catch {
        alert.textContent = 'Decision not confirmed. Refresh before trying again.';
        alert.hidden = false;
        alert.scrollIntoView({ block: 'nearest' });
      } finally {
        root.inert = false;
        busy = false;
      }
    };
    const mode = node('select');
    mode.setAttribute('aria-label', 'Learning mode');
    for (const [value, label] of Object.entries(modes))
      mode.add(new Option(label, value, false, s.mode === value));
    const choices = row();
    const boxes = {};
    for (const [value, label] of Object.entries(lanes)) {
      const input = node('input');
      input.type = 'checkbox';
      input.checked = s.mode === 'off' || s.enabled.includes(value);
      boxes[value] = input;
      const wrap = node('label', label);
      wrap.prepend(input);
      choices.append(wrap);
    }
    const description = note('');
    const settings = node('section');
    const save = button(
      'Save settings',
      () =>
        send(
          { action: 'configure', mode: mode.value, enabled: Object.keys(boxes).filter((k) => boxes[k].checked) },
          `Set Brain to ${modes[mode.value]}: ${Object.keys(boxes)
            .filter((k) => boxes[k].checked)
            .join(', ')}`,
        ),
      true,
    );
    const changed = () => {
      choices.hidden = mode.value === 'off';
      description.textContent =
        mode.value === 'off'
          ? 'Off stops intake and clears review history and undo links. Saved changes stay in place.'
          : mode.value === 'observe'
            ? 'Preview suggestions privately. Nothing is installed, sent or saved to your profile.'
            : 'Every change needs your approval. Only eligible personal chats are reviewed.';
    };
    mode.onchange = changed;
    changed();
    const controls = row(
      save,
      button('Refresh', () => mountBrain(host, fetchJson)),
    );
    if (s.mode !== 'off')
      controls.append(
        button('Review now', () => send({ action: 'review' }, 'Review recent eligible activity on this device')),
      );
    settings.append(
      row(node('h2', 'Learning'), mode),
      description,
      choices,
      controls,
      note('Local rules only · No model calls or automatic edits'),
      note(
        'Separate from chat history and the ordinary turn recorder. Turning off a category clears its reviews and undo links.',
      ),
    );
    root.append(settings);
    if (s.mode === 'off') return;
    const open = s.cases
      .filter((c) => c.phase === 'open')
      .sort((a, b) => Number(b.lane === 'memory') - Number(a.lane === 'memory'));
    const summary = node('section');
    summary.append(
      node('h3', open.length ? `For review · ${open.length}` : 'Nothing waiting for review'),
      note(
        `${s.inspected} inspected · ${s.cold} profile check${s.cold === 1 ? '' : 's'} · ${s.waiting} waiting · ${s.deferred} deferred · ${s.gaps} gaps`,
      ),
      note(
        s.next
          ? 'Next automatic review eligible ' + new Date(s.next).toLocaleString()
          : 'First review at the next daily check.',
      ),
    );
    if (s.oldest) summary.append(note('Oldest waiting: ' + new Date(s.oldest).toLocaleDateString()));
    if (s.coldResult) summary.append(note(s.coldResult));
    if (s.mode === 'approved' && s.enabled.includes('skills') && open.length < 3)
      summary.append(
        row(
          button('Review recent skill offers', () =>
            send({ action: 'offers' }, 'Show recent personal skill suggestions'),
          ),
        ),
      );
    if (examplesFor === 'offers') {
      if (!s.examples?.length) summary.append(note('No eligible offers.'));
      for (const ex of s.examples || [])
        summary.append(
          note(ex.text),
          row(
            ...ex.skills.map((skill) =>
              button('Unrelated: ' + skill, () =>
                send({ action: 'reportOffer', event: ex.id, skill }, 'Flag unrelated offer: ' + skill),
              ),
            ),
          ),
        );
    }
    root.append(summary);
    for (const c of [...open, ...s.cases.filter((c) => c.phase !== 'open')]) {
      const item = node('article');
      item.dataset.case = c.id;
      const action = (key, label, primary = false) =>
        button(
          label,
          () =>
            send(
              { action: key, id: c.id, version: c.version },
              `${label}: ${lanes[c.lane]} / ${c.kind} · ${c.id.slice(0, 8)}`,
            ),
          primary,
        );
      const isOpen = c.phase === 'open',
        saved = c.phase === 'saved';
      item.append(
        node(
          'div',
          `${lanes[c.lane]}  /  ${c.phase === 'pending' ? 'Pending locally · not executed' : c.phase}`,
          'bl-kicker',
        ),
        node('h3', (kinds[c.kind] || c.kind) + (c.target && c.kind !== 'duplicate' ? ' · ' + c.target : '')),
      );
      if (saved)
        item.append(
          note(
            `${c.receipt === 'verified' ? 'Readback verified' : 'Readback pending'} · Owner follow-up: ${benefits[c.benefit] || 'Outcome unknown'}`,
          ),
        );
      if (saved && (c.before || c.after)) item.append(node('strong', 'Undo preview'));
      if (c.before) item.append(node('div', '− ' + c.before, 'bl-diff bl-old'));
      if (c.after) {
        let text = c.after;
        try {
          const obj = JSON.parse(text);
          if (obj.steps)
            text = [
              obj.problem,
              obj.expected,
              ...obj.steps.map((x, i) => `${i + 1}. ${x}`),
              obj.acceptance,
              obj.risk || obj.authority,
            ]
              .filter(Boolean)
              .join('\n');
        } catch {
          /* literal line */
        }
        item.append(node('div', '+ ' + text, 'bl-diff'));
      }
      item.append(note(c.reason));
      if (c.effect) item.append(node('small', `Receipt · ${c.effect}`));
      if (isOpen || saved)
        item.append(
          note(
            `PromBench: ${c.check === 'pass' ? 'checks passed for this action' : c.check.replaceAll('_', ' ')} · ${c.evidence || 0} source tasks`,
          ),
        );
      const controls = row();
      if (s.mode === 'approved') {
        if (c.canApply)
          controls.append(
            action(
              saved ? 'undo' : 'apply',
              saved
                ? 'Undo'
                : c.lane === 'workflow'
                  ? 'Save local feedback'
                  : ['design', 'procedure'].includes(c.kind)
                    ? 'Approve design only'
                    : 'Approve change',
              true,
            ),
          );
        if (isOpen) {
          controls.append(action('decline', 'Decline'), action('snooze', 'Snooze 7 days'));
          if (c.kind === 'routing')
            controls.append(
              button('Review examples', () =>
                send({ action: 'examples', id: c.id }, 'Show recent personal examples for this skill'),
              ),
            );
        }
        if (saved && c.receipt === 'verified')
          controls.append(
            button('Check later work', () =>
              send({ action: 'later', id: c.id }, 'Review later tasks for this change'),
            ),
          );
        if (c.lane === 'workflow' && (isOpen || c.phase === 'pending'))
          controls.append(action('resolve', 'Resolved elsewhere'));
        if (c.phase === 'pending') controls.append(action('withdraw', 'Withdraw'));
      }
      if (controls.childElementCount) item.append(controls);
      if (examplesFor === c.id && !s.examples?.length) item.append(note('No eligible examples available.'));
      if (examplesFor === c.id)
        for (const ex of s.examples || []) {
          if (saved) {
            const assess = (result, title) =>
              button(title, () =>
                send(
                  { action: 'assess', id: c.id, event: ex.id, result },
                  `Comparable task ${ex.id.slice(0, 8)}: ${result}`,
                ),
              );
            item.append(
              note(ex.text),
              node('small', 'Only rate a comparable task. Leave unrelated tasks unrated.'),
              row(
                ...(ex.partial ? [] : [assess('verified', 'Worked')]),
                assess('failed', 'Failed'),
                assess('unknown', 'Unsure'),
              ),
            );
            continue;
          }
          const label = (v) =>
            button(v === 'relevant' ? 'Relevant' : 'Unrelated', () =>
              send(
                { action: 'label', id: c.id, event: ex.id, label: v },
                `Mark example ${ex.id.slice(0, 8)} ${v} for ${c.target}`,
              ),
            );
          item.append(
            note(ex.text),
            row(
              node('small', ex.training ? 'Source example' : 'Independent example'),
              node('small', ex.label || 'Unrated'),
              label('relevant'),
              label('irrelevant'),
            ),
          );
        }
      root.append(item);
    }
  }
  try {
    render(await fetchJson(endpoint, { cache: 'no-store' }));
  } catch {
    root.replaceChildren(
      note('Review unavailable. Use the Prometheus desktop app or an owner-paired phone.'),
      button('Try again', () => mountBrain(host, fetchJson)),
    );
  }
}
