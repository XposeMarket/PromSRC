// Needs You on the Tasks page, desktop and phone: the same ask cards as a chat, each with the
// name of what is asking above it.
import { api } from '../../api.js';
import { askEsc, renderAskCard } from '../approvals/ask-card.js';
import { reviewParts } from '../../components/ContentReview.js';
import { questionWrite } from '../chat/questions/question-ask.js';
import { buildTeamReplyPayload } from '../../needs-you-team-reply.js';

const clean = (value) => String(value ?? '').trim();
const LONG = 180;

function videoCard(item) {
  const run = item.payload || {};
  const id = clean(run.id || item.id);
  const cost = `$${Number(run.quotedUsd || 0).toFixed(2)}`;
  const review = reviewParts(run);
  const act = (action) => `data-ask-video="${action}" data-ask-id="${askEsc(id)}"`;
  return renderAskCard({
    id: item.id, title: `Spend ${cost} on video?`, note: clean(run.summary), quote: review?.text, body: review?.media,
    rows: [['Model', clean(review?.model)], ['Length', clean(review?.timing)]].filter(([, value]) => value),
    deny: { label: 'Cancel', attrs: act('dismiss') },
    allow: { label: `Spend ${cost}`, attrs: act('approve') },
  });
}

function teamCard(item) {
  const ask = item.payload || {};
  const text = clean(ask.content || ask.message || ask.reason) || 'The team needs your answer.';
  const long = text.length > LONG;
  return renderAskCard({
    id: item.id, title: long ? 'What should the team do?' : text, quote: long ? text : '',
    write: questionWrite('<textarea class="pq-write-input" data-ask-reply rows="1" placeholder="Type your answer" aria-label="Your answer"></textarea>'),
    allow: { label: 'Submit', waiting: true, attrs: 'data-ask-team disabled' },
  });
}

/** One waiting item. `card` is the approval or question markup the surface already renders; '' when there is no ask card for it. */
export function taskAskHtml(entry, card = '') {
  const body = card || { video_approval: videoCard, team_escalation: teamCard }[entry.kind]?.(entry.item || {}) || '';
  return body && `<article class="ask-box bgt-ny-ask" data-kind="${askEsc(entry.kind)}" data-ny-entry="${askEsc(entry.id)}">${entry.source ? `<button type="button" class="ask-from" data-ask-from title="Open chat">${askEsc(entry.source)}</button>` : ''}${body}</article>`;
}

/** `open(entry)` shows where the request came from; `done()` refreshes the list; `fail(message)` says what went wrong. */
export function wireTaskAsks(root, entries, { open, done, fail }) {
  for (const node of root.querySelectorAll('.bgt-ny-ask')) {
    const entry = entries.find((item) => item.id === node.dataset.nyEntry);
    if (!entry || node.__askWired) continue;
    node.__askWired = true;
    const payload = entry.item?.payload || {};
    let sending = false;
    const send = async (path, body) => {
      if (sending) return;
      sending = true;
      const buttons = [...node.querySelectorAll('.ask-btn')];
      buttons.forEach((item) => { item.disabled = true; });
      try {
        await api(path, { method: 'POST', body: JSON.stringify(body), timeoutMs: 120000 });
        done();
      } catch (error) {
        sending = false;
        buttons.forEach((item) => { item.disabled = false; });
        fail(clean(error?.message || error) || 'That did not work. Try again.');
      }
    };
    node.querySelector('[data-ask-from]')?.addEventListener('click', () => open(entry));
    node.querySelectorAll('[data-ask-video]').forEach((button) => button.addEventListener('click', () => (
      send(`/api/video-approvals/${encodeURIComponent(button.dataset.askId)}/${button.dataset.askVideo}`, {}))));
    const reply = node.querySelector('[data-ask-reply]');
    const submit = node.querySelector('[data-ask-team]');
    if (!reply || !submit) continue;
    reply.addEventListener('input', () => {
      const empty = !reply.value.trim();
      submit.disabled = sending || empty;
      submit.classList.toggle('is-waiting', empty);
      reply.style.height = '';
      reply.style.height = `${Math.min(reply.scrollHeight, 132)}px`;
    });
    submit.addEventListener('click', () => {
      try {
        const body = buildTeamReplyPayload({ text: reply.value, memberId: payload.memberId, memberLabel: payload.memberLabel || payload.teamName });
        if (!payload.teamId) throw new Error('This request has no team to answer.');
        return send(`/api/teams/${encodeURIComponent(payload.teamId)}/chat`, body);
      } catch (error) { return fail(error.message); }
    });
  }
}
