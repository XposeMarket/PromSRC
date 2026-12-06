import path from 'node:path';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveRuntimeBinary } from '../../../runtime/dependencies';
import type { CreativeComposition } from '../contracts';
import type { TimelineSpan } from './timeline-spans';

const exec = promisify(execFile);
export async function hasAudioStream(file: string): Promise<boolean> {
  const result = await exec(resolveRuntimeBinary('ffprobe', {allowPathFallback:true}), ['-v','error','-select_streams','a:0','-show_entries','stream=index','-of','csv=p=0',file], {windowsHide:true});
  return !!result.stdout.trim();
}
type Encode = (args: string[]) => Promise<void>;

/** Assemble small independent batches so a long edit never exhausts decoder handles or the Windows command line. */
export async function assembleTimeline(comp: CreativeComposition, spans: TimelineSpan[], media: Map<string,string>, dir: string, encode: Encode): Promise<string> {
  const audio = new Map<string,boolean>();
  const parts: string[] = [];
  const seconds = (frames: number) => (frames / comp.frameRate).toFixed(9);
  for (let i = 0; i < spans.length; i += 8) {
    const args = ['-y', '-filter_complex_threads', '2'];
    const filters: string[] = [], pairs: string[] = [];
    let input = 0;
    for (const [j, span] of spans.slice(i, i+8).entries()) {
      const count = span.endFrame - span.startFrame, duration = seconds(count);
      const file = span.clip && media.get(span.clip.id);
      let video: string, sound = 'anullsrc=r=48000:cl=stereo';
      if (file && span.clip) {
        if (!audio.has(file)) {
          audio.set(file, await hasAudioStream(file));
        }
        const offset = Math.max(0, span.startFrame / comp.frameRate - span.clip.inMs / 1000);
        args.push('-ss', offset.toFixed(9), '-threads','2','-i',file);
        video = `[${input}:v]fps=${comp.frameRate},tpad=stop_mode=clone:stop_duration=${duration}`;
        if (!span.muted && audio.get(file)) sound = `[${input}:a]aresample=48000,aformat=channel_layouts=stereo,apad`;
        input++;
      } else {
        const color = /^#[\da-f]{6}$/i.test(comp.background) ? comp.background : '#000000';
        video = `color=c=${color}:s=${comp.width}x${comp.height}:r=${comp.frameRate}`;
      }
      filters.push(`${video},trim=end_frame=${count},setpts=PTS-STARTPTS,setsar=1,format=yuv420p[v${j}]`, `${sound},atrim=duration=${duration},asetpts=PTS-STARTPTS[a${j}]`);
      pairs.push(`[v${j}][a${j}]`);
    }
    filters.push(`${pairs.join('')}concat=n=${pairs.length}:v=1:a=1[v][a]`);
    const part = path.join(dir, `timeline-${i}.mkv`);
    await encode([...args, '-filter_complex', filters.join(';'), '-map','[v]','-map','[a]', '-c:v','libx264','-preset','veryfast','-crf','17','-c:a','pcm_s16le',part]);
    parts.push(part);
  }
  const list = path.join(dir, 'master.ffconcat');
  fs.writeFileSync(list, parts.map(p => `file '${p.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'));
  return list;
}
