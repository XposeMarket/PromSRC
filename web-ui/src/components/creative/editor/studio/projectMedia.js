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
