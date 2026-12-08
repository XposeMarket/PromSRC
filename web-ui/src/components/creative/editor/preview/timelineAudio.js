// Imported audio clips are timeline items, not proxies for a single master audio element.
export function editorAudioTracks(scene) {
  const layers = (scene?.elements || []).filter(el => el.type === 'audio' || (el.type === 'video' && el.meta?.path));
  const tracks = layers.map(el => {
    const m = el.meta || {}, startMs = Number(m.startMs) || 0;
    return { id: el.id, source: m.source || el.src || el.source, path: m.path, startMs,
      durationMs: Math.max(0,(Number(m.endMs) || startMs + (m.durationMs || 0)) - startMs),
      trimStartMs: Number(m.trimStartMs) || 0, volume: m.volume ?? 1, muted: m.muted || m.hidden || el.hidden, optional: el.type === 'video' };
  });
  const fallback = scene?.audioTrack;
  if (fallback?.source && !layers.some(el => el.type === 'audio' && (el.meta?.source === fallback.source || el.src === fallback.source))) tracks.push({...fallback,id:'scene-audio'});
  return tracks.filter(t => t.source);
}

export function createTimelineAudio() {
  const active = new Map();
  function stop(id) { const node = active.get(id); node.pause(); node.removeAttribute('src'); node.load(); active.delete(id); }
  function sync(tracks, timeMs, playing) {
    const wanted = new Set();
    for (const track of tracks) {
      const local = timeMs - (track.startMs || 0);
      if (!playing || track.muted || local < 0 || (track.durationMs > 0 && local >= track.durationMs)) continue;
      wanted.add(track.id);
      let node = active.get(track.id);
      if (!node || node.dataset.source !== track.source) {
        if (node) stop(track.id);
        node = new Audio(); node.dataset.source = track.source; node.src = track.source.startsWith('/') || /^(blob:|data:|https?:)/.test(track.source) ? track.source : `/api/canvas/inline?path=${encodeURIComponent(track.source)}`;
        node.preload='auto'; active.set(track.id,node);
      }
      const t = (local + (track.trimStartMs || 0)) / 1000;
      node.volume = Math.min(1,Math.max(0,track.volume ?? 1));
      if (node.readyState && Math.abs(node.currentTime-t) > .12) node.currentTime=t;
      if (node.paused && !node.ended && !node.error && !node.pendingPlay) { node.pendingPlay=true; node.play().catch(()=>{}).finally(()=>{node.pendingPlay=false;}); }
    }
    for (const id of active.keys()) if (!wanted.has(id)) stop(id);
  }
  return {sync,dispose(){for(const id of active.keys()) stop(id);}};
}

export function snapshotEditorTimeline(comp, scene) {
  if (!comp || !scene) return comp;
  const captions = scene.captions || scene.subtitles || [];
  const elements = scene.elements || [];
  const audio = editorAudioTracks(scene);
  const end = Math.max(0,...elements.map(e=>Number(e.meta?.endMs)||0), ...captions.map(c=>Number(c.endMs)||0), ...audio.map(t=>(t.startMs||0)+(t.durationMs||0)));
  const audioTracks = (comp.audioTracks || []).filter(track => !audio.some(t => t.source === track.source));
  return {...comp, audioTracks, durationMs:Math.max(comp.clips?.length ? comp.durationMs : (scene.durationMs || comp.durationMs), end), meta:{...comp.meta, editorScene:{...scene, elements, captions}, editorAudio:audio}};
}
