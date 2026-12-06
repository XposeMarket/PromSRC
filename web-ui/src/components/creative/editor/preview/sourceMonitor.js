// One transient decoder per mounted monitor. The composition is the source of
// truth: a split can reuse the same URL with a different source-time offset.
export function sourceFrameAt(comp, timeMs) {
  if (!comp) return null;
  let chosen = null, rank = -Infinity;
  for (const clip of comp.clips || []) {
    if (clip.source?.kind !== 'source-video' || !clip.source.path || timeMs < clip.inMs || timeMs >= clip.outMs) continue;
    const track = comp.tracks?.find(t => t.id === clip.trackId);
    if (!track || track.kind !== 'video' || track.hidden || (track.index || 0) < rank) continue;
    chosen = clip; rank = track.index || 0;
  }
  return chosen ? { clip: chosen, muted: !!comp.tracks.find(t => t.id === chosen.trackId)?.muted, seconds: (Math.max(0, Number(chosen.trimStartMs) || 0) + timeMs - chosen.inMs) / 1000 } : null;
}

export function createSourceMonitor(markDirty) {
  let media = null, path = '', attemptedPlay = false;
  function release() {
    if (!media) return;
    media.onloadedmetadata = media.onloadeddata = media.onseeked = media.onerror = null;
    media.pause(); media.removeAttribute('src'); media.load();
    media = null; path = ''; attemptedPlay = false;
  }
  function draw(ctx, frame, playing, x, y, w, h, background) {
    if (!frame) { release(); return; }
    const source = frame.clip.source;
    if (path !== source.path) {
      release();
      media = document.createElement('video');
      media.muted = true; media.playsInline = true; media.preload = 'auto';
      media.onloadedmetadata = media.onloadeddata = media.onseeked = media.onerror = markDirty;
      path = source.path;
      media.src = `/api/canvas/inline?path=${encodeURIComponent(path)}`;
    }
    media.muted = !playing || frame.muted || source.preserveAudio === false;
    const target = Math.max(0, Math.min(frame.seconds, Number.isFinite(media.duration) ? Math.max(0, media.duration - .001) : frame.seconds));
    if (!playing) { if (!media.paused) media.pause(); attemptedPlay = false; }
    const drift = Math.abs(media.currentTime - target);
    if (media.readyState >= 1 && !media.seeking && drift > (playing && !media.paused ? .16 : .0005)) media.currentTime = target;
    if (playing && media.paused && !attemptedPlay && media.readyState >= 2) {
      attemptedPlay = true;
      media.play().catch(() => {}); // Clock-driven seeking still works when playback is unavailable.
    }
    ctx.save(); ctx.beginPath(); ctx.rect(x, y, w, h); ctx.clip();
    ctx.fillStyle = source.background || background || '#000'; ctx.fillRect(x, y, w, h);
    if (!media.seeking && media.readyState >= 2 && media.videoWidth && media.videoHeight) {
      const scale = (source.fit === 'contain' ? Math.min : Math.max)(w / media.videoWidth, h / media.videoHeight);
      const dw = media.videoWidth * scale, dh = media.videoHeight * scale;
      ctx.drawImage(media, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
    } else if (media.error) {
      ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.fillText('Source video unavailable', x + w / 2, y + h / 2);
    }
    ctx.restore();
  }
  return { draw, dispose: release };
}
