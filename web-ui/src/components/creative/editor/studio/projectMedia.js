// The bin exposes sources, not timeline instances. Reopening a project should
// neither duplicate an import nor place an unused take on the user's cut.
export function withProjectMedia(existing, project, mediaUrl) {
  const local = existing.filter(asset => !asset.studioProjectId);
  if (!project) return local;
  const paths = new Set(local.map(asset => asset.path).filter(Boolean));
  const items = [...local];
  const add = (path, type, name, durationSec, poster) => {
    if (!path || paths.has(path) || !['video','audio','image'].includes(type)) return;
    paths.add(path);
    const src = mediaUrl(path);
    items.push({id:`studio:${project.id}:${path}`, studioProjectId:project.id, path, src, type, name:name || path.split('/').pop(),
      duration:Math.round((durationSec || 0) * 1000), persisted:true,
      thumbnail: poster ? mediaUrl(poster) : type === 'image' ? src : undefined});
  };
  for (const shot of project.shots || []) {
    (shot.takes || []).forEach((take, i) => add(take.path, take.kind, `${shot.title} · Take ${i + 1}`, take.durationSec || shot.durationSec, take.poster));
    for (const path of [shot.storyboard, ...(shot.storyboardCandidates || []), shot.startImage, shot.endImage]) add(path, 'image', `${shot.title} · Still`);
  }
  for (const asset of project.assets || []) add(asset.path, asset.kind, asset.label);
  for (const ch of project.characters || []) {
    for (const path of [...(ch.anchors || []), ...(ch.refs || []), ...(ch.candidates || [])]) add(path, 'image', `${ch.name} · Reference`);
  }
  return items;
}


// Convert master-timeline coordinates from the editor tool into the same
// project operations used by a manual trim/drag. No second clip is created.
export function projectClipEdit(clip, command, p) {
  const id = clip.id, start = clip.startMs, end = start + clip.outMs - clip.inMs;
  if (command === 'composition_move_clip') {
    const at = p.atMs ?? (start + Number(p.deltaMs ?? 0));
    if (!Number.isFinite(at) || at < 0) throw new Error('Invalid clip position');
    return [{op:'clip.move',id,startMs:Math.round(at),trackId:p.trackId}];
  }
  if (command === 'composition_trim_clip') {
    const t = Math.round(p.toMs);
    if (!Number.isFinite(t) || t < 0) throw new Error('Invalid trim time');
    if (['start','left','head'].includes(p.edge) && t < end - 50 && clip.inMs+t-start >= 0) return [{op:'clip.trim',id,inMs:clip.inMs+t-start},{op:'clip.move',id,startMs:t}];
    if (['end','right','tail'].includes(p.edge) && t > start + 50) return [{op:'clip.trim',id,outMs:clip.inMs+t-start}];
    throw new Error('Invalid trim edge or clip interval');
  }
  throw new Error('Unsupported project edit');
}
