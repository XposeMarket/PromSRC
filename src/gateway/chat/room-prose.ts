// Ephemeral display projection only. Never copy recovery data, raw provider thinking,
// or arbitrary event metadata into the room view. A cursor counts public updates.
export type RoomProse = { id: string; seq: number; content: string; summary: string; notes: { text: string; time: number }[] };
export function newRoomProse(id: string): RoomProse { return { id, seq: 0, content: '', summary: '', notes: [] }; }
export function recordRoomProse(p: RoomProse, event: string, d: any, time = Date.now()): number {
  if (!d || [d.visibility, d.extra?.visibility, d.reasoningKind, d.extra?.reasoningKind, d.presentationKind].some(v => /^(private|internal)$/i.test(String(v)))) return 0;
  const text = String(d.text ?? d.summary ?? d.thinking ?? d.narration ?? d.message ?? '');
  if (!text) return 0;
  if (event === 'token') p.content = (p.content + text).slice(-96_000);
  else if (event === 'reasoning_summary') p.summary = text.slice(-4000);
  else if (['reasoning_summary_delta','reasoning_delta'].includes(event) || (event === 'thinking_delta' && d.source === 'reasoning_summary')) p.summary = (p.summary + text).slice(-4000);
  else if (event === 'agent_thought' || event === 'token_narration_boundary' || (event === 'thinking' && d.visibility === 'user')) {
    if (event === 'token_narration_boundary') p.content = '';
    if (p.notes.at(-1)?.text !== text) p.notes.push({ text: text.slice(0,4000), time });
    if (p.notes.length > 24) p.notes.shift();
  } else return 0;
  return ++p.seq;
}
// Runtime records own their display state; weak ownership means cleanup follows the
// The active run owns the preview. A non-enumerable symbol keeps it out of JSON,
// spreads and durable checkpoints, including when adapters use different loaders.
const preview = Symbol.for('prometheus.roomPublicProse');
type Holder = { [preview]?: RoomProse };
export function roomProseFor(record: object, id: string): RoomProse {
  const owner = record as Holder;
  if (owner[preview]?.id !== id) Object.defineProperty(owner,preview,{value:newRoomProse(id),configurable:true});
  return owner[preview]!;
}
export function readRoomProse(owner?: object) { return (owner as Holder | undefined)?.[preview]; }