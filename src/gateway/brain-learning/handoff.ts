import fs from 'node:fs';
import path from 'node:path';
import type { Episode } from './journal';
import type { LearningToolResult } from '../learning/turn-recorder';

// A tool result is only a locator. Never credit prose, scraped titles or a tool
// success flag. Only a unique same-task entry in the canonical store may appear.
const idPattern = /^prop_\d{13}_[0-9a-f]{6}$/;
export function proposalLocator(tools: LearningToolResult[]) {
  const found = new Set<string>();
  for (const tool of tools) {
    if (tool.name !== 'write_proposal' || tool.error || typeof tool.result !== 'string') continue;
    const id = /^Proposal (?:created|already submitted for this goal): (prop_\d{13}_[0-9a-f]{6})(?:\s|$)/.exec(
      tool.result,
    )?.[1];
    if (id) found.add(id);
  }
  return found.size === 1 ? [...found][0] : undefined;
}

// loadProposal creates missing directories even on read. Observation must not.
export function linkedWork(root: string, sources: Array<Episode | undefined>) {
  const receipts = sources.filter((e): e is Episode => !!e?.receipt?.proposal);
  if (!receipts.length) return;
  const id = receipts[0].receipt!.proposal!;
  if (!idPattern.test(id) || receipts.some((e) => e.receipt?.proposal !== id)) return;
  const dir = path.join(root, 'proposals');
  if (!fs.existsSync(dir)) return;
  if (!fs.lstatSync(dir).isDirectory()) throw Error('Unsafe proposal root');
  const buckets: Record<string, string[]> = {
    pending: ['pending'],
    approved: ['approved', 'executing', 'repairing'],
    denied: ['denied'],
    archive: ['failed', 'expired', 'executed'],
  };
  let match: { id: string; status: string } | undefined;
  for (const [bucket, states] of Object.entries(buckets)) {
    const folder = path.join(dir, bucket);
    if (!fs.existsSync(folder)) continue;
    if (!fs.lstatSync(folder).isDirectory()) throw Error('Unsafe proposal folder');
    const file = path.join(folder, id + '.json');
    if (!fs.existsSync(file)) continue;
    const st = fs.lstatSync(file);
    if (match || !st.isFile() || st.nlink !== 1 || st.size > 512 * 1024) throw Error('Ambiguous proposal');
    const p = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (
      p.id !== id ||
      !states.includes(p.status) ||
      p.sourceTeamId ||
      p.sourceAgentId !== p.sourceSessionId ||
      !receipts.every((e) => e.session === p.sourceSessionId)
    )
      return;
    match = { id, status: p.status };
  }
  return match;
}
