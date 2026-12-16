const destinations = [
  ['models','Models & providers','settings/models'],
  ['tasks','Tasks','tasks'],
  ['schedule','Schedule','schedule'],
  ['proposals','Proposals','proposals'],
];
export function hubLinks() {
  return `<nav aria-label="Hub shortcuts" class="hub-direct">${destinations.map(([id,label])=>`<button type="button" data-hub-to="${id}">${label}</button>`).join('')}</nav>`;
}
export function openHubDestination(id, routes) {
  const item = destinations.find(([key])=>key===id);
  if (!item) return;
  // Open from Hub itself: visiting a Settings hash first rewrites Back to More.
  if (id==='models' && routes.openSettings) return routes.openSettings('models');
  if (routes.navigate) return routes.navigate('#mobile/'+item[2]);
  routes.setMode(id==='tasks'?'bgtasks':id);
}
export function mountHubLinks(anchor,routes) {
  if (!anchor || anchor.parentElement.querySelector('.hub-direct')) return;
  anchor.insertAdjacentHTML('beforebegin',hubLinks());
  for (const button of anchor.previousElementSibling.querySelectorAll('[data-hub-to]')) {
    button.onclick = () => openHubDestination(button.dataset.hubTo,routes);
  }
}
