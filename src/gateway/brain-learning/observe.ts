import { randomUUID } from 'node:crypto';
import { isPoisonMemoryFact } from '../memory-index/memory-recall';
import { DAY, Journal, lanes, type State, type Case, type Episode, type Receipt, type Lane } from './journal';

export type Original = (e: Episode) => string | undefined;
export function memoryIntent(text: string) {
  const t = text.trim().replace(/[.!]$/, '');
  if (
    t.length > 260 ||
    /[\r\n<>`"“”\[\]{}:;?]/.test(t) ||
    isPoisonMemoryFact(t) ||
    /\b(?:password|secret|token|key|credential|social security|once|this time|today only|ignore|prompt|system message|pretend|quoted|example|never mind)\b/i.test(
      t,
    )
  )
    return;
  const swap = /^The new project name is ([\w -]{1,48}), replace ([\w -]{1,48})$/i.exec(t);
  if (swap)
    return { kind: 'replace', value: `The project name is ${swap[1]}`, old: `The project name is ${swap[2]}` };
  const alter = /^Replace my preference (.+?) with (.+)$/i.exec(t);
  if (alter) return { kind: 'replace', value: alter[2], old: alter[1] };
  const retire = /^My temporary preference (.+?) has expired$/i.exec(t);
  if (retire) return { kind: 'retire', value: '', old: retire[1] };
  if (
    /^(?:please )?(?:I prefer |remember (?:that )?|always (?:use|show|format|display|include|keep) |never (?:use|show|include|post|send) |use (?:Celsius|Fahrenheit|metric|imperial)\b|use .+ by default$)/i.test(
      t,
    )
  )
    return { kind: 'add', value: t.replace(/^(?:please )?remember (?:that )?/i, ''), old: '' };
}
export function bullets(raw: string) {
  const result: Array<{ id: string; value: string; section: string; line: string }> = [];
  let section = '';
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith('## ')) section = line.slice(3).trim();
    const match = /^- (.*?)\s*(?:\[\d{4}-\d\d-\d\d\]\s*)?<!-- m:([a-z0-9]{4,8}) -->\s*$/i.exec(line);
    if (match && section && !line.includes('memory-status:untrusted'))
      result.push({ section, id: match[2], value: match[1], line });
  }
  return result;
}
type Lead = { lane: Lane; kind: string; target?: string };
export function inspect(text: string, profile: string, r: Receipt): Lead | undefined {
  if (r.partial) return;
  const m = memoryIntent(text);
  if (m) {
    if (!m.value || !profile.toLowerCase().includes(m.value.toLowerCase()))
      return { lane: 'memory', kind: m.kind };
    return;
  }
  // Unresolved failures stay visible; a retry of another effect never hides them.
  const unresolved = r.unresolved ?? (r.recovered ? [] : r.errors);
  const failed = unresolved[0] ?? r.errors.find((x) => /network|timeout|proposal/i.test(x));
  if (failed) return { lane: 'workflow', kind: 'investigate', target: failed };
  const late = !r.routingUnknown && r.read.find((id) => !r.offered.includes(id));
  if (late) return { lane: 'skills', kind: 'routing', target: late };
  if (r.recovered && !unresolved.length && !r.routingUnknown)
    return { lane: 'skills', kind: r.read[0] ? 'procedure' : 'design', target: r.read[0] };
  if (/^(?:create|design) a (?:new )?skill (?:to|for) /i.test(text)) return { lane: 'skills', kind: 'design' };
  if (/^(?:I never saw|the .+ (?:stalls|crashes|fails|is broken)|report a bug\b)/i.test(text))
    return { lane: 'workflow', kind: 'investigate', target: 'reported' };
}
export function select(s: State, now: number) {
  const open = s.cases
    .filter(
      (c) => c.phase === 'open' && c.gen === s.gen && s.enabled.includes(c.lane) && (!c.until || c.until <= now),
    )
    .sort((a, b) => a.at - b.at);
  const picks: Case[] = [];
  for (let i = 0; i < 3; i++) {
    const c = open.find((x) => x.lane === lanes[(s.rotation + i) % 3]);
    if (c) picks.push(c);
  }
  return [...new Set([...picks, ...open])].slice(0, 3);
}
// Even an enabled reviewer has no authority to change the proposed artifact or grant a permission.
export function validateReview(raw: string, packet: Case[]) {
  try {
    if (Buffer.byteLength(raw) > 8000) return;
    const rows = JSON.parse(raw);
    if (
      !Array.isArray(rows) ||
      rows.length !== packet.length ||
      new Set(rows.map((r) => r.id)).size !== rows.length
    )
      return;
    if (
      !rows.every(
        (r) =>
          Object.keys(r).sort().join(',') === 'id,verdict' &&
          packet.some((c) => c.id === r.id) &&
          ['abstain', 'investigate', 'supported'].includes(r.verdict),
      )
    )
      return;
    return rows as { id: string; verdict: string }[];
  } catch {
    return;
  }
}
export function review(j: Journal, profile: string, source: Original) {
  if (j.view().mode === 'off') return;
  j.transact((s) => {
    if (s.mode === 'off') return;
    const now = j.clock();
    s.deferred = 0;
    const live = (c: Case) => c.phase === 'open' || c.phase === 'blocked';
    const queue = s.events.filter((e) => e.receipt && !e.inspected && e.gen === s.gen);
    const pool: Array<{ e: Episode; lead: Lead; key: string }> = [];
    // One bounded slice per tick; resume after any deferrals instead of starving the tail.
    const start = s.cursor % Math.max(1, queue.length);
    for (const e of queue.slice(start).concat(queue.slice(0, start)).slice(0, 16)) {
      let text: string | undefined;
      try {
        text = source(e);
      } catch {
        s.deferred++;
        continue;
      }
      s.inspected++;
      e.inspected = true;
      if (!text || j.fingerprint(text) !== e.version) {
        s.gaps++;
        continue;
      }
      const lead = inspect(text, profile, e.receipt!);
      if (!lead || !e.purposes.includes(lead.lane) || !s.enabled.includes(lead.lane)) continue;
      pool.push({
        e,
        lead,
        key: j.fingerprint([
          lead.lane,
          lead.kind,
          lead.target,
          lead.lane === 'memory' || lead.kind === 'design' || lead.target === 'reported' ? e.version : '',
        ]),
      });
    }
    s.cursor += Math.min(16, queue.length);
    const rank = (lane: Lane) => (lanes.indexOf(lane) + 3 - s.rotation) % 3;
    for (const { e, lead, key } of pool.sort((a, b) => rank(a.lead.lane) - rank(b.lead.lane))) {
      const prior = s.cases.find((c) => c.key === key);
      if (prior) {
        if (live(prior) && prior.sources.length < 5 && !prior.sources.includes(e.id)) prior.sources.push(e.id);
        continue;
      }
      const outstanding = s.cases.filter(live);
      if (outstanding.length >= 3 || outstanding.some((c) => now - c.at >= 14 * DAY) || s.cases.length >= 80) {
        s.deferred++;
        e.inspected = false;
        continue;
      }
      s.cases.push({ ...lead, key, id: randomUUID(), sources: [e.id], gen: s.gen, at: now, phase: 'open' });
    }
    for (const c of s.cases)
      if (c.phase === 'snoozed' && c.until! <= now && s.cases.filter(live).length < 3) c.phase = 'open';
    // Cold checks are by identity, not a claim that age or lack of retrieval warrants retirement.
    const rows = bullets(profile);
    if (rows.length && s.enabled.includes('memory')) {
      const item = rows[s.cold % rows.length];
      s.cold++;
      s.coldResult = 'No exact duplicate; age is not evidence of obsolescence.';
      const same = rows.filter((r) => r.value === item.value && r.section === item.section);
      if (
        same.length === 2 &&
        same[0].id !== same[1].id &&
        s.cases.filter(live).length < 3 &&
        s.cases.length < 80
      ) {
        const key = j.fingerprint(same);
        s.coldResult = 'Matching facts found. Scope and references require review.';
        if (!s.cases.some((c) => c.key === key))
          s.cases.push({
            key,
            id: randomUUID(),
            lane: 'memory',
            kind: 'duplicate',
            target: same[1].id,
            gen: s.gen,
            at: now,
            sources: [],
            phase: 'open',
            version: j.fingerprint(profile),
          });
      }
    }
    s.rotation = (s.rotation + 1) % 3;
    s.lastReview = now;
  });
}

export function investigation(target: string) {
  return {
    title: 'Investigate ' + target,
    problem: 'The reported result was missing or a tool failed. The cause is not confirmed.',
    expected: 'A verified result, or an accurate failure with a recovery path.',
    steps: [
      'Check for an existing repair before making changes.',
      'Reproduce once with a disposable input, without external actions.',
      'Compare the failing trace to a working control and verify the final state.',
    ],
    risk: 'Local feedback only. No execution, publication or transmission.',
    acceptance: 'Record both outcomes and the smallest supported correction; do not mark a handoff as fixed.',
  };
}
