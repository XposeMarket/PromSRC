import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { getConfig } from '../config/config';

export type OperationStatus = 'intent' | 'committed' | 'failed' | 'uncertain';
export interface OperationRecord {
  opId: string; sessionId: string; toolName: string; idempotencyKey: string;
  status: OperationStatus; at: string; resultSummary?: string; error?: string;
}
export interface OperationInput { sessionId: string; toolName: string; args: unknown; idempotencyKey?: string }
const VOLATILE = new Set(['force_reexecute', 'idempotencyKey', 'idempotency_key', 'request_id', 'trace_id', 'final_action_approval_id']);
function stableValue(value: any): any {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort()
    .filter(key => !VOLATILE.has(key) && value[key] !== undefined).map(key => [key, stableValue(value[key])]));
  return value;
}
export function operationIdempotencyKey(sessionId: string, toolName: string, args: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify([sessionId, toolName, stableValue(args)])).digest('hex');
}
/**
 * True only for a POST to a `/graphql` `path` whose `body` holds only plain query documents: GraphQL
 * reads go over POST, so the HTTP method alone made each re-check of a PR's head or CI state look
 * like a repeat write and the ledger refused it for 24 h ("Already executed ... not repeating",
 * Dec 9 2026, three times in Steward and desk runs). Reads only `path` and `body`, the fields the
 * api_request connectors dispatch. Fails closed: any other method, a document not starting with `{`,
 * `query` or `fragment` (after `#` comments), the word `mutation` or `subscription` anywhere in the raw
 * query text (strings and comments included), an unparseable body, or any other shape stays a write.
 */
export function isGraphqlReadOnlyRequest(args: any = {}): boolean {
  if (String(args.method || args.http_method || '').toUpperCase() !== 'POST') return false;
  const target = String(args.path || '').split(/[?#]/)[0];
  if (!/(^|\/)graphql\/?$/i.test(target)) return false;
  let body = args.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { return false; } }
  const docs = Array.isArray(body) ? body : [body];
  return docs.length > 0 && docs.every(doc => {
    const query = doc && typeof doc === 'object' ? doc.query : undefined;
    if (typeof query !== 'string' || /\b(mutation|subscription)\b/i.test(query)) return false;
    return /^(\{|query\b|fragment\b)/.test(query.replace(/#[^\r\n]*/g, ' ').trim());
  });
}

/** Pure classification of direct tools and their public wrappers. Schedules/local writes are deliberately excluded. */
export function isExternalSideEffect(toolName: string, args: any = {}): boolean {
  const name = toolName.toLowerCase();
  const action = String(args.action || '').toLowerCase();
  const writeRequest = !['GET', 'HEAD', 'OPTIONS'].includes(String(args.method || args.http_method || 'GET').toUpperCase())
    && !isGraphqlReadOnlyRequest(args);
  if (/^connector_.*_api_request$/.test(name) || name === 'api_request') return writeRequest;
  if (/^connector_.*$/.test(name) && action === 'api_request') return writeRequest;
  if (name === 'connector_gmail') return action === 'send_email';
  if (name === 'connector_gmail_send_email') return true;
  const githubWrites = ['create_pr', 'merge_pr', 'comment', 'create_comment', 'create_issue', 'update_issue', 'update_pr', 'close_pr', 'create_repo'];
  if (name === 'connector_github') return githubWrites.includes(action);
  if (githubWrites.some(a => name === `connector_github_${a}`)) return true;
  if (name === 'x_posts') return ['create_post', 'delete_post', 'repost', 'like'].includes(action);
  if (['x_create_post', 'x_delete_post', 'x_repost', 'x_like', 'x_api_create_post', 'x_api_delete_post', 'x_api_repost', 'x_api_like_post'].includes(name)) return true;
  if (name === 'x_dm') return action === 'send';
  if (['x_send_dm', 'x_send', 'x_api_send_dm'].includes(name)) return true;
  if (name === 'vercel_ops') return action === 'create_deployment' || action.startsWith('delete_') || (action === 'api_request' && writeRequest);
  if (name === 'connector_vercel_create_deployment' || name.startsWith('connector_vercel_delete_')) return true;
  return name === 'vercel_create_deployment' || name.startsWith('vercel_delete_') || (name === 'vercel_api_request' && writeRequest);
}

/**
 * Tools whose one call is exactly one remote write request, so a 4xx answer from that request
 * proves the call wrote nothing. Each entry was verified against its implementation: the
 * bundled GitHub runtime (`src/extensions/bundled/connectors/github/runtime.ts`) calls a single
 * client method that issues a single `ghWrite`/`ghPost` (`src/integrations/connectors/github.ts`).
 * Deliberately absent: `connector_github_update_pr` and `connector_github_close_pr` (their
 * optional comment is posted before the PATCH, so a refused PATCH can follow a real write),
 * composite tools (several steps), and every tool nobody has verified. Add a tool only after
 * reading its implementation; for anything else an error stays `uncertain`.
 */
export const SINGLE_WRITE_TOOLS: ReadonlySet<string> = new Set([
  'connector_github_merge_pr',
  'connector_github_create_pr',
  'connector_github_create_issue',
  'connector_github_create_repo',
  'connector_github_comment',
  'connector_github_update_issue',
]);

/**
 * True when `toolName` is a verified single-write tool and its dispatch error is the remote
 * service's own 4xx answer (other than 408 Request Timeout): the service refused the only write,
 * so nothing happened and a corrected retry is safe. Connectors report these as
 * `<Service> API error <status>: <body>`, possibly behind the executor's `Error: ` /
 * `Tool execution failed: ` prefix. The match is anchored to the start, so a status quoted inside
 * some other error never counts. Timeouts, resets, 5xx and anything unrecognised stay uncertain.
 *
 * Nov 28 2026: GitHub's `405 Required status check "verify" is failing` on a PR merge was
 * recorded as uncertain, so the retry after CI passed was refused until forced.
 */
const DEFINITE_REFUSAL = /^(?:(?:Tool execution failed|Error|ERROR):\s*)*[A-Za-z][\w.-]{0,24}(?: [A-Za-z][\w.-]{0,24}){0,2} API error (4\d\d):/;
export function isDefiniteRemoteRefusal(toolName: unknown, errorText: unknown): boolean {
  if (!SINGLE_WRITE_TOOLS.has(String(toolName ?? ''))) return false;
  const match = DEFINITE_REFUSAL.exec(String(errorText ?? '').trimStart());
  return !!match && match[1] !== '408';
}
const blocksRetry = (r: OperationRecord) => r.status === 'intent' || (r.status === 'uncertain' && !isDefiniteRemoteRefusal(r.toolName, r.error));

/** Single gateway writer; synchronous append + fsync puts intent before dispatch and commit before returning. */
export class OperationLedger {
  private records = new Map<string, OperationRecord>();
  constructor(readonly filePath: string, readonly now: () => number = Date.now) {
    if (fs.existsSync(filePath)) this.load();
  }
  /**
   * Load and repair the file BEFORE any append is allowed. A crash mid-append can
   * leave a torn final line; appending after it would glue the next record onto
   * the fragment and make the following restart unparseable. So the tail is
   * repaired on disk first:
   *  - a complete JSON record missing only its newline is kept and the newline restored;
   *  - a torn fragment is copied to `<ledger>.torn-<ts>-<pid>` and truncated off.
   * A torn record never completed, so the dispatch it would have guarded never
   * started (intent is fsynced before dispatch; a torn commit leaves the intent
   * open, which recovery marks uncertain). Corruption before the final line still
   * fails closed: an intent is never silently discarded.
   */
  private load(attempt = 0): void {
    const buf = fs.readFileSync(this.filePath);
    const parsed = new Map<string, OperationRecord>();
    let start = 0;
    while (start < buf.length) {
      const nl = buf.indexOf(0x0a, start);
      const isTail = nl === -1;
      const line = buf.subarray(start, isTail ? buf.length : nl).toString('utf8').replace(/\r$/, '');
      if (line.trim()) {
        let record: any;
        let parseError: unknown;
        try { record = JSON.parse(line); } catch (err) { parseError = err; }
        const valid = !!record && typeof record === 'object' && !!record.opId && !!record.idempotencyKey && !!record.status;
        if (!valid) {
          if (!isTail) {
            if (parseError) throw parseError;
            throw new Error('Invalid operation ledger record');
          }
          // A live writer (e.g. a draining gateway during handoff) may be mid-write.
          // Its synchronous append finishes in microseconds; a crash fragment does not change.
          if (attempt < 3) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
            if (!fs.readFileSync(this.filePath).equals(buf)) return this.load(attempt + 1);
          }
          if (!this.quarantineTail(buf, start)) {
            // The file changed under us (a live writer appended). Never cut its records: re-read.
            if (attempt >= 6) throw new Error(`Operation ledger tail is torn and still changing: ${this.filePath}`);
            return this.load(attempt + 1);
          }
          break;
        }
        parsed.set(record.opId, record as OperationRecord);
        if (isTail) this.appendRaw('\n');
      }
      if (isTail) break;
      start = nl + 1;
    }
    this.records = parsed;
  }
  /** Returns false (and changes nothing) if the file is no longer exactly the bytes inspected. */
  private quarantineTail(buf: Buffer, offset: number): boolean {
    const fd = fs.openSync(this.filePath, 'r+');
    try {
      // Only cut the exact fragment we inspected. If anything was appended since,
      // truncating at `offset` would destroy those records, so bail and re-read.
      if (fs.fstatSync(fd).size !== buf.length) return false;
      const quarantine = `${this.filePath}.torn-${this.now()}-${process.pid}`;
      const qfd = fs.openSync(quarantine, 'w');
      try { fs.writeSync(qfd, buf.subarray(offset)); fs.fsyncSync(qfd); } finally { fs.closeSync(qfd); }
      fs.ftruncateSync(fd, offset);
      fs.fsyncSync(fd);
      console.warn(`[operation-ledger] Repaired torn final record (${buf.length - offset} bytes) before appending; fragment kept at ${quarantine}`);
      return true;
    } finally { fs.closeSync(fd); }
  }
  private appendRaw(text: string): void {
    const fd = fs.openSync(this.filePath, 'a');
    try { fs.writeSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }
  private append(record: OperationRecord): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const fd = fs.openSync(this.filePath, 'a');
    try { fs.writeSync(fd, JSON.stringify(record) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    this.records.set(record.opId, record);
  }
  beginOperation(input: OperationInput): string {
    const opId = crypto.randomUUID();
    this.append({ opId, sessionId: input.sessionId, toolName: input.toolName,
      idempotencyKey: input.idempotencyKey || operationIdempotencyKey(input.sessionId, input.toolName, input.args),
      status: 'intent', at: new Date(this.now()).toISOString() });
    return opId;
  }
  private finish(opId: string, status: OperationStatus, detail: Partial<OperationRecord> = {}): void {
    const record = this.records.get(opId);
    if (!record) throw new Error(`Unknown operation ${opId}`);
    this.append({ ...record, ...detail, status, at: new Date(this.now()).toISOString() });
  }
  commitOperation(opId: string, resultSummary: string): void { this.finish(opId, 'committed', { resultSummary: resultSummary.slice(0, 2000) }); }
  failOperation(opId: string, error: string): void { this.finish(opId, 'failed', { error: error.slice(0, 2000) }); }
  // A record left `uncertain` by a definite 4xx refusal (written before refusals became `failed`) is not open.
  findOpenOperations(): OperationRecord[] { return [...this.records.values()].filter(blocksRetry); }
  markInterruptedOperations(bootTime: number): OperationRecord[] {
    for (const r of this.findOpenOperations()) if (r.status === 'intent' && Date.parse(r.at) < bootTime) this.finish(r.opId, 'uncertain');
    return this.findOpenOperations().filter(r => r.status === 'uncertain');
  }
  refusal(input: OperationInput): string | undefined {
    const key = input.idempotencyKey || operationIdempotencyKey(input.sessionId, input.toolName, input.args);
    const matching = [...this.records.values()].filter(r => r.idempotencyKey === key).reverse();
    const open = matching.find(blocksRetry);
    if (open) {
      const why = open.status === 'uncertain' && open.error
        ? `previous attempt returned an error (${open.error.slice(0, 160)})`
        : 'no result was recorded (gateway stopped mid-call, or an identical call is still in flight)';
      return `Outcome uncertain after crash or error (op ${open.opId}): ${why}; held for review. Verify externally before retrying, then pass force_reexecute:true to override`;
    }
    const committed = matching.find(r => r.status === 'committed' && this.now() - Date.parse(r.at) < 24 * 60 * 60 * 1000);
    return committed ? `Already executed (op ${committed.opId}) at ${committed.at}; not repeating` : undefined;
  }
  async execute<T extends { error?: boolean; result: any }>(input: OperationInput, run: () => Promise<T>, force = false): Promise<T | { error: true; result: string }> {
    const held = !force && this.refusal(input);
    if (held) return { error: true, result: held };
    const opId = this.beginOperation(input); // No await between check and intent: concurrent dispatch cannot race.
    let result: T;
    try {
      result = await run();
    } catch (err: any) {
      // A thrown dispatch (Dec 19 2026: a registered connector threw GitHub's 405) used to leave the
      // intent open, so the corrected retry was held as "gateway stopped mid-call". Record it, rethrow.
      this.settleError(input.toolName, opId, String(err?.message ?? err ?? 'error'));
      throw err;
    }
    if (!result.error) this.commitOperation(opId, String(result.result ?? ''));
    else this.settleError(input.toolName, opId, String(result.result ?? 'error'));
    return result;
  }
  // A transport error may follow a successful remote write: mark it uncertain, never retryable.
  // A definite 4xx refusal from the service did not write anything: record it failed (retryable).
  private settleError(toolName: string, opId: string, errorText: string): void {
    if (isDefiniteRemoteRefusal(toolName, errorText)) this.failOperation(opId, errorText);
    else this.finish(opId, 'uncertain', { error: errorText.slice(0, 2000) });
  }
}
let ledger: OperationLedger | undefined;
export function getOperationLedger(): OperationLedger {
  return ledger ||= new OperationLedger(path.join(getConfig().getConfigDir(), 'operations', 'ledger.jsonl'));
}
export const beginOperation = (input: OperationInput): string => getOperationLedger().beginOperation(input);
export const commitOperation = (opId: string, summary: string): void => getOperationLedger().commitOperation(opId, summary);
export const failOperation = (opId: string, error: string): void => getOperationLedger().failOperation(opId, error);
export const findOpenOperations = (): OperationRecord[] => getOperationLedger().findOpenOperations();
export const getUncertainOperations = (): OperationRecord[] => findOpenOperations().filter(r => r.status === 'uncertain');
export function recoverOperationLedger(bootTime = Date.now() - process.uptime() * 1000): OperationRecord[] {
  const uncertain = getOperationLedger().markInterruptedOperations(bootTime);
  for (const r of uncertain) console.warn(`[operation-ledger] Outcome uncertain after crash: op ${r.opId} (${r.toolName}, session ${r.sessionId}); held for external review, not retried`);
  return uncertain;
}
