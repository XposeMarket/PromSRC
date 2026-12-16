// Index product copy only. Never scrape inputs, selected option text, keys or account names.
// Derive headings from the same public labels used for navigation, never account values.
export function updateDestinationTitle(destination) {
  const title = document.getElementById('settings-page-title');
  const item = document.getElementById(`settings-tab-${destination}`);
  const label = item?.querySelector('.settings-nav-icon + span')?.textContent?.trim();
  if (title) title.textContent = label || item?.textContent?.trim() || (destination === 'voice' ? 'Voice' : 'General');
}

const catalog = [
  ['system','settings-runtime-model','Runtime status','gateway diagnostics developer'],
  ['system','settings-onboarding-test','Onboarding dry run','developer test setup'],
  ['system','settings-external-import','Import conversations','storage migration'],
  ['channels','settings-ch-notify-summary','Include a summary','notification preview privacy'],
  ['channels','settings-ch-notify-link','Include a chat link','notification privacy'],
  ['channels','settings-ch-notify-maxchars','Summary length','notifications characters'],
  ['chat','settings-busy-composer-mode','Messages while working','queue steer send busy chat'],
  ['chat','chat-device-options','Chat on this device','follow-ups followups activity detail expand collapse scroll new output keyboard return Enter shortcut send modifier'],
  ['chat','settings-auto-settle-after','Auto-settle inactive chats','archive old conversations'],
  ['system','settings-auto-update-toggle','Automatic updates','install release'],
  ['system','settings-update-channel','Update channel','release version'],
  ['appearance','appearance-global-contrast','Contrast','accessibility borders'],
  ['appearance','reading-settings','Motion','reading accessibility reduce motion animations system'],
  ['appearance','appearance-loading-words','Loading words','thinking working progress'],
  ['appearance','appearance-system-dark','Dark system theme','automatic night'],
  ['appearance','appearance-system-light','Light system theme','automatic day'],
  ['heartbeat','settings-hb-enabled','Enable heartbeat','automation'],
  ['heartbeat','settings-hb-interval','Heartbeat interval','timer minutes frequency'],
  ['heartbeat','settings-hb-review-teams','Review teams','heartbeat'],
  ['search','settings-provider','Search provider','web search engine'],
  ['search','settings-browser-profile-default','Browser profile','default in-app sign in'],
  ['search','settings-browser-profile-import-toggle','Import browser profiles','chrome'],
  ['search','settings-chrome-signin-sync-toggle','Chrome sign-in sync','browser logins'],
  ['search','settings-inapp-awake-tabs','Tabs kept awake per chat','sleep memory browser inactive'],
  ['search','settings-inapp-block-ads','Block ads and trackers','browser adblock privacy'],
  ['search','settings-inapp-ad-allow','Sites allowed to show ads','browser allowlist exceptions'],
  ['search','settings-inapp-site-permissions','Site permissions','browser camera microphone location'],
  ['security','settings-allowed-paths','Allowed folders','paths workspace permissions'],
  ['security','settings-blocked-paths','Blocked folders','denied paths permissions'],
  ['security','settings-workspace-tools-enabled','Workspace tools','file permissions'],
  ['channels','settings-ch-notify-enabled','Notifications','alerts'],
  ['channels','settings-ch-notify-mobile','Mobile notifications','phone alerts'],
  ['channels','settings-ch-notify-desktop','Desktop notifications','alerts'],
  ['pairing','pairing-lan-enabled','Local network access','lan devices'],
  ['pairing','pairing-remote-enabled','Remote access','devices pairing'],
  ['shortcuts','sc-filter-host','Filter website shortcuts','sites hostname'],
].map(([tab,id,label,aliases])=>({tab,id,label,aliases}));
const normalize = s => s.toLowerCase().trim().replace(/[-\s]+/g,' ');
export function searchControls(query, all = false) {
  const q = normalize(query);
  if (!q) return all ? catalog.slice() : [];
  const words = q.split(' ');
  return catalog.filter(({label,aliases}) => {
    const text = normalize(`${label} ${aliases}`);
    return words.every(word => text.includes(word));
  }).sort((a,b)=>Number(normalize(b.label)===q)-Number(normalize(a.label)===q));
}

function reveal(entry, search) {
  const root = document.getElementById('settings-modal');
  search.value = '';
  search.dispatchEvent(new Event('input', { bubbles:true }));
  if (window.setSettingsTab(entry.id.startsWith('settings-ch-notify-') ? 'notifications' : entry.tab) === false) return;
  const panel = document.getElementById(`settings-panel-${entry.tab}`);
  const initialFocus = document.activeElement;
  const until = performance.now()+2500;
  function settle() {
    if (!root.getClientRects().length || window.settingsTab !== entry.tab || !panel ||
        (document.activeElement !== initialFocus && document.activeElement !== document.body)) return;
    if (root.classList.contains('smh-home')) return;
    const target = document.getElementById(entry.id);
    if (!panel.contains(target)) {
      if (performance.now()<until) setTimeout(settle,100);
      return;
    }
    for (let el = target.parentElement; el && el !== panel; el = el.parentElement) {
      if (el.matches('details:not([open])')) el.open = true;
      if (el.matches('[data-fold-body][hidden]')) {
        const toggle = panel.querySelector(`.sk-fold[data-fold="${CSS.escape(el.dataset.foldBody)}"][aria-expanded="false"]`);
        if (toggle && !toggle.disabled) toggle.click();
      }
    }
    const row = target.closest('.sk-row,.settings-row,.settings-search-row,.appearance-control');
    // Touch: orient the reader without summoning the software keyboard or opening a native picker.
    let focus = window.matchMedia('(pointer: coarse)').matches && row ? row : target;
    if (!target.getClientRects().length || target.disabled) {
      if (!target.getClientRects().length && performance.now()<until) return setTimeout(settle,100);
      focus = target.closest('.sk-row,.settings-row,.settings-search-row,.appearance-control,section');
      if (!focus?.getClientRects().length) focus = panel;
    }
    if (focus.tabIndex < 0 && !focus.hasAttribute('tabindex')) {
      focus.tabIndex = -1;
      focus.addEventListener('blur',()=>focus.removeAttribute('tabindex'),{once:true});
    }
    const marker = focus === panel ? panel : row || focus;
    marker.classList.add('settings-find-target');
    setTimeout(()=>marker.classList.remove('settings-find-target'),2200);
    focus.scrollIntoView({block:'center',behavior:'instant'});
    focus.focus({preventScroll:true});
  }
  requestAnimationFrame(settle);
}

export function installControlFinder() {
  const input = document.getElementById('settings-search-input');
  const strip = document.getElementById('settings-tabstrip');
  if (!input || !strip) return;
  if (input.dataset.finder) { document.querySelector('#settings-modal .settings-find-results')?.replaceChildren(); return; }
  input.dataset.finder = 'true';
  document.querySelectorAll('#settings-modal [data-settings-jump]').forEach(button => {
    const [tab,id] = button.dataset.settingsJump.split(':');
    button.addEventListener('click', () => reveal({tab,id},input));
  });
  const results = document.createElement('div');
  results.className = 'settings-find-results';
  results.setAttribute('role','group');
  results.setAttribute('aria-label','Matching settings');
  function render() {
    results.replaceChildren();
    const mobile = document.getElementById('settings-mobile-home');
    const phone = mobile && window.matchMedia('(max-width: 760px)').matches;
    if (phone) mobile.before(results); else strip.before(results);
    if (phone && mobile.parentElement) mobile.parentElement.scrollTop = 0;
    if (!input.value.trim()) return;
    for (const entry of searchControls(input.value)) {
      const tab = document.getElementById(`settings-tab-${entry.tab}`);
      if (!tab || tab.style.display==='none' || (!entry.id.startsWith('settings-inapp-') && !document.getElementById(entry.id))) continue;
      const item = document.createElement('button');
      item.type = 'button';
      item.textContent = entry.label;
      const context = document.createElement('small');
      context.textContent = tab.querySelector('.settings-nav-icon + span')?.textContent || '';
      item.append(context);
      item.addEventListener('click',()=>reveal(entry,input));
      results.append(item);
    }
    if (!results.children.length && !strip.querySelector('.settings-tab-item:not([hidden])')) {
      const note = document.createElement('p');
      note.setAttribute('role','status');
      note.textContent = 'No settings found. Try another name.';
      results.append(note);
    }
  }
  input.addEventListener('input',render);
  input.addEventListener('keydown',event=>{
    if (event.isComposing || !input.value.trim()) return;
    const first = results.querySelector('button');
    if (event.key==='Enter' && first) { event.preventDefault(); first.click(); }
    if (event.key==='ArrowDown' && first) { event.preventDefault(); first.focus(); }
  });
  window.matchMedia('(max-width: 760px)').addEventListener('change', render);
  render();
}
