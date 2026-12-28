/**
 * Work the owner approved once so it can run without being asked again: one
 * schedule or one agent, on one computer, in one project folder.
 *
 * Home signs each approval and keeps the list of active ones in its vault, so
 * editing the state file can neither create one nor bring a removed one back.
 */
import crypto from 'crypto';
import { ComputerError, sign, verify, type KeyPair } from './protocol';

export type Caller = {
  kind: 'chat' | 'schedule' | 'agent' | 'other';
  id: string;
  label: string;
  /** Where approval cards appear. */
  chatId: string;
  /** Fingerprint of what it was told to do. A changed one is a different workflow. */
  digest?: string;
};

export type Workflow = {
  v: 1; id: string; kind: 'schedule' | 'agent'; callerId: string; callerLabel: string; callerDigest: string;
  deviceId: string; deviceName: string; projectId: string; projectLabel: string;
  /** Exact commands. Empty means any command in that project folder. */
  commands: string[]; maxMinutes: number; approvedAt: number;
};
export type SavedWorkflow = { grant: Workflow; sig: string; uses: number; lastUsedAt?: number; recent: Array<{ at: number; jobId: string; command: string }> };

export type ActiveIds = { get: () => string[]; set: (ids: string[]) => void };

/**
 * Commands that reach outside the project: publishing, pushing, sending, paying.
 * An approved workflow does not cover them, so they ask each time. This reads
 * the command text only. A script it runs can still do these things, which is
 * why the approval card says what kind of trust is being given.
 */
export function reachesOutside(command: string): string {
  const text = command.toLowerCase().replace(/\s+/g, ' ');
  if (/\b(npm|pnpm|yarn|bun|cargo|gem)\s+(\S+\s+)*publish\b|\btwine\s+upload\b/.test(text)) return 'publishes a package';
  if (/\bgit\s+(\S+\s+)*push\b|\bgh\s+(pr|release|repo|issue|workflow|api)\b/.test(text)) return 'pushes to a remote repository';
  if (/\b(vercel|netlify|wrangler|firebase|flyctl|fly|railway|heroku|surge)\b|\bbutler\s+push\b|\bdocker\s+(\S+\s+)*push\b|\b(aws|gcloud|az|kubectl|terraform)\s/.test(text)) return 'deploys or changes an online service';
  if (/\b(ssh|scp|sftp|ftp)\s|\brsync\b[^;&|]*\S+:/.test(text)) return 'connects to another computer';
  if (/\bcurl\b[^;&|]*\s(-d|--data\S*|-f|--form\S*|-t|--upload-file|-x\s*(post|put|patch|delete)|--request[= ](post|put|patch|delete)|--json)(\s|=|$)/.test(text)
    || /\b(invoke-restmethod|invoke-webrequest|irm|iwr)\b[^;&|]*-(method\s+(post|put|patch|delete)|body|infile)\b/.test(text)) return 'sends data to the internet';
  if (/\b(send-mailmessage|sendmail|mailx?)\b|\bosascript\b[^;&|]*\b(mail|messages)\b/.test(text)) return 'sends a message';
  return '';
}

export class Workflows {
  constructor(private saved: SavedWorkflow[], private readonly keys: KeyPair, private readonly active: ActiveIds) {}

  all(): SavedWorkflow[] { return this.saved; }

  list(): SavedWorkflow[] {
    const active = new Set(this.active.get());
    return this.saved.filter((item) => active.has(item.grant.id) && verify(this.keys.publicKey, 'workflow', item.grant, item.sig));
  }

  /** The approval that covers this exact request, or why there is none. */
  match(caller: Caller, request: { deviceId: string; projectId?: string; command?: string; minutes: number }): { workflow: SavedWorkflow } | { why: string } {
    if (caller.kind !== 'schedule' && caller.kind !== 'agent') return { why: '' };
    const mine = this.list().filter(({ grant }) => grant.kind === caller.kind && grant.callerId === caller.id);
    if (!mine.length) return { why: 'The owner has not approved this workflow yet.' };
    const here = mine.filter(({ grant }) => grant.deviceId === request.deviceId && grant.projectId === request.projectId);
    if (!here.length) return { why: 'This workflow is approved for a different computer or project.' };
    const same = here.filter(({ grant }) => Boolean(caller.digest) && grant.callerDigest === caller.digest);
    if (!same.length) return { why: 'Its instructions changed after it was approved.' };
    const fits = same.find(({ grant }) => request.minutes <= grant.maxMinutes && (request.command === undefined || !grant.commands.length || grant.commands.includes(request.command)));
    if (!fits) return { why: 'This command or time limit is outside what was approved.' };
    const outside = request.command === undefined ? '' : reachesOutside(request.command);
    return outside ? { why: `This command ${outside}, which always needs its own approval.` } : { workflow: fits };
  }

  /** Only called after the owner approved exactly this. */
  add(grant: Omit<Workflow, 'v' | 'id' | 'approvedAt'>): SavedWorkflow {
    const full: Workflow = { v: 1, id: crypto.randomUUID(), ...grant, approvedAt: Date.now() };
    const item: SavedWorkflow = { grant: full, sig: sign(this.keys.privateKey, 'workflow', full), uses: 0, recent: [] };
    // A new approval for the same caller, computer and project replaces the old one.
    const replaced = this.list().filter(({ grant: old }) => old.kind === full.kind && old.callerId === full.callerId && old.deviceId === full.deviceId && old.projectId === full.projectId).map(({ grant: old }) => old.id);
    this.active.set([...this.active.get().filter((id) => !replaced.includes(id)), full.id]);
    this.saved = [...this.saved.filter(({ grant: old }) => !replaced.includes(old.id)), item];
    return item;
  }

  used(item: SavedWorkflow, jobId: string, command: string): void {
    item.uses += 1;
    item.lastUsedAt = Date.now();
    item.recent = [{ at: item.lastUsedAt, jobId, command: command.slice(0, 200) }, ...item.recent].slice(0, 20);
  }

  remove(match: (grant: Workflow) => boolean): Workflow[] {
    const gone = this.list().filter(({ grant }) => match(grant)).map(({ grant }) => grant);
    const ids = new Set(gone.map((grant) => grant.id));
    if (ids.size) this.active.set(this.active.get().filter((id) => !ids.has(id)));
    this.saved = this.saved.filter(({ grant }) => !ids.has(grant.id));
    return gone;
  }

  find(id: string): Workflow {
    const wanted = String(id || '').trim().toLowerCase();
    const found = wanted.length < 8 ? [] : this.list().filter(({ grant }) => grant.id.startsWith(wanted));
    if (found.length !== 1) throw new ComputerError('not_found', 'No approved workflow has that id.');
    return found[0].grant;
  }
}
