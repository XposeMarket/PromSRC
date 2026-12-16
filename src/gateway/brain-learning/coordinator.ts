import { join, resolve as absolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  DAY,
  digest,
  follow,
  screen,
  Journal,
  type Case,
  type Episode,
  type Operation,
  type State,
} from './journal';
import { investigation, type Original } from './observe';
import { archiveFor, commitProfile, readProfile } from './profile-commit';
import { draftMemory, inverseMetadata, reverseMemory, type MemoryDraft } from './memory-change';
import { currentRouting, routeDraft, type RoutingDraft } from './routing';
import type { SkillsManager } from '../skills-runtime/skills-manager';
import { promoteReviewedRouting } from '../skills-runtime/skill-curator';
import { reindexRecallMemoryFile, verifyProfileRecall } from '../memory-index/recall-index';
import { linkedWork } from './handoff';
import { checkProfile, checkHandoff, designReview } from './prombench';
import { renderMemoryIdsForPrompt } from '../memory-index/memory-recall';

type Decision = 'apply' | 'undo' | 'decline' | 'snooze' | 'withdraw' | 'resolve';
const refuse = (): never => {
  throw Error('Unavailable or stale review');
};
const asText = (value: unknown) => JSON.stringify(value, null, 2);
// Only the authenticated gateway constructs this capability. No body-provided
// owner, workspace, file path, checks, replacement text or prior receipt.
export class Coordinator {
  readonly file: string;
  constructor(
    readonly root: string,
    readonly j: Journal,
    readonly resolve: Original,
    readonly manager?: SkillsManager,
    readonly active: () => boolean = () => true,
  ) {
    this.file = join(root, 'USER.md');
  }
  private original = (e: Episode) => {
    const text = this.resolve(e);
    return text && this.j.fingerprint(text) === e.version ? text : undefined;
  };
  private terms(text: string) {
    const words = text.toLowerCase().match(/[\p{L}]{4,}/gu) || [];
    return [
      ...new Set(
        words.filter(
          (w) =>
            ![
              'please',
              'always',
              'never',
              'prefer',
              'default',
              'with',
              'that',
              'this',
              'temporary',
              'preference',
              'expired',
              'replace',
              'remember',
              'could',
              'show',
              'keep',
            ].includes(w),
        ),
      ),
    ]
      .slice(0, 16)
      .map((w) => this.j.fingerprint(['topic', w]));
  }
  private current(s: State, c: Case) {
    return this.active() && s.mode === 'approved' && s.enabled.includes(c.lane) && s.gen === c.gen;
  }
  private build(s: State, c: Case) {
    const events = c.sources.map((id) => s.events.find((e) => e.id === id));
    const texts = events.map((e) =>
      e?.receipt && e.purposes.includes(c.lane) && !e.receipt.partial ? this.original(e) : undefined,
    );
    const valid = texts.every(Boolean) && (texts.length > 0 || c.kind === 'duplicate');
    const prior = s.operations.find((o) => o.id === c.effect && o.action === 'apply');
    const undo = c.phase === 'saved';
    const live = undo || c.phase === 'open';
    let memory: MemoryDraft | undefined,
      routing: RoutingDraft | undefined,
      raw = '',
      before = '',
      after = '',
      reason = 'Original evidence unavailable',
      target = true;
    const handoff = c.lane === 'workflow' || (c.lane === 'skills' && c.kind !== 'routing');
    if (valid && handoff) {
      before = c.lane === 'workflow' ? 'Reported issue; cause unverified.' : 'Reusable method not yet proven.';
      after = asText(
        c.lane === 'workflow'
          ? investigation(c.target || 'reported issue')
          : designReview(
              c.kind,
              c.target,
              texts[0]!,
              events[0]?.receipt?.errors[0],
              this.manager && absolute(this.manager.getSkillsDir()) === absolute(this.root, 'skills')
                ? this.manager
                : undefined,
            ),
      );
      reason = 'Local handoff only. Not a repair or an installed skill.';
    } else if (valid && live && c.lane === 'memory') {
      raw = readProfile(this.file);
      if (undo && prior) {
        target = digest(raw) === prior.after;
        memory = reverseMemory(prior, raw, prior.archive ? readProfile(archiveFor(this.file)) : '');
      } else if (!undo && (!c.version || c.version === this.j.fingerprint(raw)))
        memory = draftMemory(c, texts[0] || '', raw);
      if (memory) {
        before = memory.removed;
        after = memory.added;
        if (!undo) inverseMetadata(raw, memory);
        reason =
          'USER.md · ' +
          memory.id +
          (memory.archive.length
            ? ' · displaced line retained in noncurrent history'
            : ' · no other facts removed');
      } else
        reason = undo
          ? 'Profile or archive changed. Undo withheld.'
          : 'Missing, ambiguous or protected fact. No safe change.';
    } else if (
      valid &&
      live &&
      c.kind === 'routing' &&
      this.manager &&
      absolute(this.manager.getSkillsDir()) === absolute(this.root, 'skills')
    ) {
      if (undo) target = !!prior && currentRouting(this.manager, c.target!) === prior.after;
      if (target) routing = routeDraft(this.manager, c, s.events, this.original, undo ? prior : undefined);
      if (routing) {
        before = routing.beforeTriggers.join(', ');
        after = routing.triggers.join(', ');
        reason =
          'Curator · ' +
          routing.id +
          ' · Triggers will be visible in the workspace skill catalog. Routing tested, not task execution.';
      } else
        reason =
          'Needs owner labels for a distinct target, preserved route and negative control. No installation.';
    } else if (valid) reason = 'No further action scheduled.';
    const linked = valid && c.lane === 'workflow' ? linkedWork(this.root, events) : undefined;
    if (linked) {
      reason = `Existing proposal ${linked.id}: ${linked.status}. Verify the outcome in Proposals; no duplicate will be created.`;
      after = '';
      target = false;
    }
    const behavior = memory
      ? checkProfile(raw, memory)
      : routing
        ? true
        : handoff && valid && !linked
          ? checkHandoff(c.lane, after)
          : null;
    if (c.phase === 'pending' && prior && !linked && digest(after) !== prior.artifact) {
      target = false;
      before = after = '';
      reason = 'Design or evidence changed. Withdraw this handoff and review the current version separately.';
    }
    if (c.phase === 'resolved') {
      before = after = '';
      reason = 'Owner marked resolved elsewhere. No fix was performed or verified by Brain.';
    }
    const check = screen({
      source: valid,
      target,
      authority: this.active() && s.enabled.includes(c.lane) && s.gen === c.gen,
      behavior,
    });
    const version = this.j.fingerprint([
      s.gen,
      s.mode,
      c.id,
      c.phase,
      c.until,
      c.sources,
      c.effect,
      events.map((e) => e?.version),
      before,
      after,
      memory,
      routing,
      check,
      linked,
    ]);
    const view = {
      linked,
      id: c.id,
      phase: c.phase,
      kind: c.kind,
      lane: c.lane,
      target: c.target,
      version,
      before,
      after,
      reason,
      check,
      at: c.at,
      effect: c.effect,
      receipt: prior?.state,
      evidence: c.sources.length,
      benefit: undo && !target ? 'superseded' : follow((c.observations || []).map((o) => o.result)),
      canApply: live && check === 'pass' && this.current(s, c),
    };
    return { view, memory, raw, routing, handoff };
  }
  list() {
    const s = this.j.view();
    return s.cases
      .slice()
      .reverse()
      .map((c) => {
        try {
          return this.build(s, c).view;
        } catch {
          return {
            receipt: undefined,
            linked: undefined,
            id: c.id,
            phase: c.phase,
            kind: c.kind,
            lane: c.lane,
            version: '',
            before: '',
            after: '',
            check: 'inconclusive',
            reason: 'Source or target unavailable',
            benefit: 'inconclusive',
            canApply: false,
            effect: c.effect,
            at: c.at,
          };
        }
      });
  }
  offers() {
    const s = this.j.view();
    if (!this.active() || s.mode !== 'approved' || !s.enabled.includes('skills')) return [];
    return s.events
      .filter((e) => e.receipt?.offered.length && !e.receipt.partial && !e.receipt.routingUnknown)
      .slice(-12)
      .flatMap((e) => {
        const text = this.original(e);
        return text && text.length <= 500 ? [{ id: e.id, text, skills: e.receipt!.offered }] : [];
      });
  }
  reportOffer(event: string, skill: string) {
    this.j.transact((s) => {
      const e = s.events.find((x) => x.id === event),
        key = this.j.fingerprint(['skills', 'routing', skill, 'over']);
      if (
        !e ||
        !this.offers().some((x) => x.id === event && x.skills.includes(skill)) ||
        !this.manager?.get(skill) ||
        s.cases.some((c) => c.key === key) ||
        s.cases.length >= 80 ||
        s.cases.filter((c) => ['open', 'blocked'].includes(c.phase)).length >= 3
      )
        return refuse();
      const id = randomUUID();
      e.labels = { ...e.labels, [id]: 'irrelevant' };
      s.cases.push({
        id,
        key,
        at: this.j.clock(),
        gen: s.gen,
        phase: 'open',
        kind: 'routing',
        lane: 'skills',
        target: skill,
        sources: [event],
      });
    });
  }
  examples(id: string) {
    const s = this.j.view(),
      c = s.cases.find((x) => x.id === id);
    if (!c || c.kind !== 'routing' || c.phase !== 'open' || !this.current(s, c)) return [];
    const eligible = s.events.filter((e) => e.receipt && !e.receipt.partial && !e.receipt.routingUnknown);
    return [...new Set([...eligible.filter((e) => e.id === c.sources[0]), ...eligible.slice(-31)])].flatMap(
      (e) => {
        const text = this.original(e);
        return text && text.length <= 500
          ? [{ id: e.id, text, label: e.labels?.[c.id], training: e.id === c.sources[0] }]
          : [];
      },
    );
  }
  label(id: string, event: string, label: 'relevant' | 'irrelevant') {
    this.j.transact((s) => {
      const c = s.cases.find((x) => x.id === id),
        e = s.events.find((x) => x.id === event);
      if (
        !c ||
        !e ||
        !e.receipt ||
        e.receipt.partial ||
        e.receipt.routingUnknown ||
        !this.current(s, c) ||
        c.phase !== 'open' ||
        c.kind !== 'routing' ||
        !c.target ||
        !this.original(e) ||
        !['relevant', 'irrelevant'].includes(label)
      )
        return refuse();
      if (!this.examples(id).some((x) => x.id === event)) return refuse();
      e.labels = { ...e.labels, [c.id]: label };
    });
  }
  // Owner attestation of comparability is explicit. Absence of an error,
  // a tool invocation or a generated report cannot establish a successful task.
  opportunities(id: string) {
    const s = this.j.view(),
      c = s.cases.find((x) => x.id === id),
      op = s.operations.find((o) => o.id === c?.effect);
    if (
      !c ||
      !op ||
      !this.current(s, c) ||
      c.phase !== 'saved' ||
      op.state !== 'verified' ||
      (c.observations || []).length >= 5 ||
      this.j.clock() - op.at >= 30 * DAY
    )
      return [];
    if (!this.build(s, c).view.canApply) return [];
    const originals = new Set(
      s.events
        .filter((e) => c.sources.includes(e.id) || c.observations?.some((o) => o.event === e.id))
        .map((e) => e.version),
    );
    const results: Array<{ id: string; text: string; partial: boolean }> = [];
    for (const e of s.events) {
      if (
        e.at <= op.at ||
        !e.purposes.includes(c.lane) ||
        !e.receipt ||
        originals.has(e.version) ||
        !op.matcher?.length
      )
        continue;
      const text = this.original(e);
      if (!text || text.length > 500 || !this.terms(text).some((t) => op.matcher!.includes(t))) continue;
      results.push({ id: e.id, text, partial: !!e.receipt.partial });
      originals.add(e.version);
      if (results.length + (c.observations?.length || 0) >= 5) break;
    }
    return results;
  }
  assess(id: string, event: string, result: 'verified' | 'failed' | 'unknown') {
    this.j.transact((s) => {
      const c = s.cases.find((x) => x.id === id),
        sample = this.opportunities(id).find((x) => x.id === event);
      if (
        !c ||
        !sample ||
        !['verified', 'failed', 'unknown'].includes(result) ||
        (sample.partial && result === 'verified')
      )
        return refuse();
      (c.observations ??= []).push({ event, result });
    });
  }
  private confirm(s: State, op: Operation) {
    const c = s.cases.find((x) => x.id === op.caseId);
    const actual =
      op.target === 'USER.md'
        ? digest(readProfile(this.file))
        : this.manager
          ? currentRouting(this.manager, op.target)
          : '';
    if (actual === op.after) {
      op.state = 'committed';
      if (c) {
        c.phase = op.action === 'undo' ? 'undone' : 'saved';
        c.effect = op.id;
      }
      if (op.target !== 'USER.md') {
        op.state = 'verified';
        return;
      }
      try {
        const indexed = reindexRecallMemoryFile(this.root, this.file);
        const marker = `<!-- m:${op.item} -->`,
          lines = readProfile(this.file)
            .split(/\r?\n/)
            .filter((line) => line.includes(marker));
        const prompt: string = require('../prompt-context').loadFullMemoryProfile(this.root, 'USER.md');
        if (
          indexed &&
          lines.length <= 1 &&
          (lines.length
            ? prompt.includes(renderMemoryIdsForPrompt(lines[0]))
            : !prompt.includes(`[m:${op.item}]`)) &&
          verifyProfileRecall(this.root, marker, lines[0])
        )
          op.state = 'verified';
      } catch {
        /* Keep a durable pending readback. Never repeat the write. */
      }
    } else {
      op.state = actual === op.before ? 'uncertain' : 'conflict';
      if (c) c.phase = op.state;
    }
  }
  reconcile() {
    if (!this.j.view().operations.some((o) => ['prepared', 'committed'].includes(o.state))) return;
    this.j.transact((s) => {
      for (const op of s.operations) {
        if (op.state !== 'prepared' && op.state !== 'committed') continue;
        // A later approved undo supersedes an earlier pending index check.
        if (
          op.action === 'apply' &&
          s.operations.some(
            (o) => o.caseId === op.caseId && o.action === 'undo' && ['verified', 'committed'].includes(o.state),
          )
        ) {
          op.state = 'uncertain';
          continue;
        }
        this.confirm(s, op);
      }
    });
  }
  decide(id: string, action: Decision, version: string) {
    const opId = this.j.fingerprint([id, action, version]);
    const prepare = this.j.transact((s) => {
      const c = s.cases.find((x) => x.id === id);
      if (!c || !this.current(s, c) || !version || s.operations.some((o) => o.id === opId)) return refuse();
      const d = this.build(s, c);
      if (d.view.version !== version) return refuse();
      if (c.phase === 'open' && (action === 'decline' || action === 'snooze')) {
        c.phase = action === 'decline' ? 'declined' : 'snoozed';
        c.until = this.j.clock() + 7 * DAY;
        return false;
      }
      if (action === 'resolve' && c.lane === 'workflow' && (c.phase === 'pending' || c.phase === 'open')) {
        // Close only our review. This is not permission to change the proposal or claim a fix.
        c.phase = 'resolved';
        return false;
      }
      if (c.phase === 'pending' && action === 'withdraw') {
        c.phase = 'declined';
        return false;
      }
      if (!d.view.canApply || action !== (c.phase === 'saved' ? 'undo' : 'apply')) return refuse();
      const m = d.memory,
        r = d.routing;
      const op: Operation = {
        id: opId,
        caseId: id,
        action: action as 'apply' | 'undo',
        at: this.j.clock(),
        state: 'prepared',
        target: r?.id || 'USER.md',
        artifact: digest(r || m || d.view.after),
        before: m?.before || r?.before || digest(null),
        after: m ? digest(m.next) : r?.after || digest(d.view.after),
        item: m?.id,
      };
      if (m && action === 'apply') Object.assign(op, inverseMetadata(d.raw, m));
      if (r && action === 'apply') {
        op.previous = r.beforeTriggers;
        op.dependencies = r.dependencies;
      }
      if (action === 'apply' && !d.handoff) {
        const source = s.events.find((e) => e.id === c.sources[0]);
        if (source) op.matcher = this.terms(this.original(source) || '');
      }
      if (d.handoff) {
        op.target = 'local-feedback';
        op.state = 'committed';
        c.effect = op.id;
        c.phase = 'pending';
        op.state = 'verified';
      }
      s.operations.push(op);
      return !d.handoff;
    });
    if (!prepare) return opId;
    // Intent is durable before canonical mutation. Keep the scope lock from the
    // final evidence check through readback. Recovery only observes, never retries.
    this.j.transact((s) => {
      const c = s.cases.find((x) => x.id === id),
        op = s.operations.find((o) => o.id === opId);
      if (!c || !op || op.state !== 'prepared') return refuse();
      const authorized = () => this.current(s, c) && this.build(s, c).view.version === version;
      if (!authorized()) return refuse();
      const d = this.build(s, c);
      if (d.memory && digest(d.memory) === op.artifact)
        commitProfile(this.file, d.memory.next, d.memory.archive, {
          id: opId,
          expected: op.before,
          check: authorized,
        });
      else if (d.routing && this.manager)
        promoteReviewedRouting(this.manager, op.artifact, opId, () => this.build(s, c).routing, authorized);
      else return refuse();
      this.confirm(s, op);
    });
    return opId;
  }
}
