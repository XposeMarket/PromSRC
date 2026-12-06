import type { CreativeClip, CreativeComposition } from '../contracts';

export interface TimelineSpan { clip: CreativeClip | null; startFrame: number; endFrame: number; muted: boolean }

/** Sample the same half-open intervals and track order as the source monitor. Quantize absolute boundaries, never individual lengths. */
export function visibleTimelineSpans(comp: CreativeComposition): TimelineSpan[] {
  const tracks = new Map(comp.tracks.filter(t => t.kind === 'video' && !t.hidden).map(t => [t.id, t]));
  const clips = comp.clips.filter(c => tracks.has(c.trackId)).sort((a, b) => tracks.get(a.trackId)!.index - tracks.get(b.trackId)!.index);
  const frame = (ms: number) => Math.ceil(ms * comp.frameRate / 1000);
  const end = frame(comp.durationMs);
  const bounds = [...new Set([0, end, ...clips.flatMap(c => [frame(c.inMs), frame(c.outMs)])])].filter(n => n >= 0 && n <= end).sort((a,b) => a-b);
  const spans: TimelineSpan[] = [];
  for (let i = 0; i + 1 < bounds.length; i++) {
    const startFrame = bounds[i], endFrame = bounds[i + 1];
    const clip = clips.filter(c => frame(c.inMs) <= startFrame && startFrame < frame(c.outMs)).pop() || null;
    const last = spans[spans.length - 1];
    if (last && last.clip === clip) last.endFrame = endFrame;
    else spans.push({clip, startFrame, endFrame, muted: !!clip && !!tracks.get(clip.trackId)?.muted});
  }
  return spans;
}
