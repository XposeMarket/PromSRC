import { Coordinator } from './coordinator';
import { environment, originals } from './intake';
import { review } from './observe';
import { readProfile } from './profile-commit';
import { DAY } from './journal';

export function service() {
  const { j, root } = environment();
  let source: ReturnType<typeof originals> | undefined;
  return new Coordinator(
    root,
    j,
    (e) => (source ??= originals(root, j))(e),
    (globalThis as any).__prometheusSkillsManager,
    () => environment().j.scope === j.scope,
  );
}
export function publicStatus(workspace: string) {
  try {
    const { j, root } = environment();
    if (workspace === root) return { mode: j.view().mode, decisions: 'Owner only in Settings → Brain' };
  } catch {
    /* unavailable */
  }
  return { mode: 'unavailable' };
}
const fields: Record<string, string[]> = {
  configure: ['mode', 'enabled'],
  review: [],
  offers: [],
  reportOffer: ['event', 'skill'],
  later: ['id'],
  assess: ['id', 'event', 'result'],
  apply: ['id', 'version'],
  decline: ['id', 'version'],
  snooze: ['id', 'version'],
  withdraw: ['id', 'version'],
  resolve: ['id', 'version'],
  undo: ['id', 'version'],
  examples: ['id'],
  label: ['id', 'event', 'label'],
};
// Trusted text for the native owner window. Bound to the exact case id and
// version: a stale or mismatched version is refused, never substituted.
export function preview(svc: Coordinator, id?: string, version?: string) {
  const s = svc.j.view();
  const base = { generation: s.gen, mode: s.mode, enabled: s.enabled };
  if (id === undefined && version === undefined) return base;
  if (typeof id !== 'string' || typeof version !== 'string' || !id || !version || s.mode === 'off')
    throw Error('Stale decision');
  const c = svc.list().find((x) => x.id === id);
  if (!c || !c.version || c.version !== version) throw Error('Stale decision');
  return {
    ...base,
    case: {
      id: c.id,
      version: c.version,
      lane: c.lane,
      kind: c.kind,
      phase: c.phase,
      target: 'target' in c ? c.target : undefined,
      before: c.before,
      after: c.after,
      reason: c.reason,
    },
  };
}
export function request(svc: Coordinator, body?: any) {
  const { j } = svc;
  let examples;
  if (body !== undefined) {
    const { action, generation, id, version } = body;
    if (
      typeof action !== 'string' ||
      !Object.hasOwn(fields, action) ||
      Object.keys(body).sort().join() !== ['action', 'generation', ...fields[action]].sort().join() ||
      generation !== j.view().gen ||
      !svc.active()
    )
      throw Error('Stale decision');
    if (action === 'configure') j.configure(body.mode, body.enabled, generation);
    else if (action === 'review') {
      if (j.view().mode === 'off') throw Error('Disabled');
      review(j, j.view().enabled.includes('memory') ? readProfile(svc.file) : '', svc.resolve);
    } else if (action === 'offers') examples = svc.offers();
    else if (action === 'reportOffer') svc.reportOffer(body.event, body.skill);
    else if (action === 'later') examples = svc.opportunities(id);
    else if (action === 'assess') svc.assess(id, body.event, body.result);
    else if (action === 'examples') examples = svc.examples(id);
    else if (action === 'label') svc.label(id, body.event, body.label);
    else {
      const memory = j.view().cases.some((c) => c.id === id && c.lane === 'memory');
      svc.decide(id, action as Parameters<Coordinator['decide']>[1], version);
      if (memory && (action === 'apply' || action === 'undo')) {
        try {
          void require('../agents-runtime/capabilities/memory-executor')
            .syncMemoryFileIndexes(svc.file)
            .catch(() => {});
        } catch {
          /* The writer retains pending readback. */
        }
      }
    }
  }
  const s = j.view();
  return {
    mode: s.mode,
    generation: s.gen,
    enabled: s.enabled,
    inspected: s.inspected,
    cold: s.cold,
    coldResult: s.enabled.includes('memory') ? s.coldResult : undefined,
    oldest: s.events.find((e) => !e.inspected)?.at,
    gaps: s.gaps,
    deferred: s.deferred,
    waiting: s.events.filter((e) => !e.inspected).length,
    lastReview: s.lastReview,
    next: s.lastReview ? s.lastReview + DAY : 0,
    examples,
    cases: s.mode === 'off' ? [] : svc.list(),
  };
}
