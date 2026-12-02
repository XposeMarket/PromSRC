/**
 * browser_session(action:"ad_blocking") for agents: shows the in-app browser's
 * ad/tracker blocking and tab memory status, and lets an agent allow ads on ONE
 * site (or block them again) when a page breaks or asks to turn the ad blocker
 * off. Turning blocking off everywhere and the awake-tab limit stay user
 * settings (Settings > Browser).
 */
import { normalizeAdAllowSite, readInAppBrowserSettings, setAdsAllowedForSite } from './inapp-browser-settings.js';
import { pushInHouseBrowserPolicy, readInHouseBrowserMemory } from './inhouse.js';

export async function describeInAppAdBlockingForAgent(args: any): Promise<{ result: string; error: boolean }> {
  const siteArg = String(args?.site ?? '').trim();
  const allowArg = args?.allow_ads ?? args?.allowAds;
  const lines: string[] = [];
  let live: any = null;
  if (siteArg) {
    if (typeof allowArg !== 'boolean') {
      return { result: 'ERROR: with site, pass allow_ads:true to let that site show ads, or allow_ads:false to block them again.', error: true };
    }
    const site = normalizeAdAllowSite(siteArg);
    if (!site) return { result: `ERROR: "${siteArg}" is not a site name (example: example.com).`, error: true };
    setAdsAllowedForSite(site, allowArg);
    live = await pushInHouseBrowserPolicy();
    lines.push(allowArg
      ? `Ads and trackers are now allowed on ${site}. Reload the page to load them.`
      : `Ads and trackers are blocked on ${site} again. Reload the page to apply it.`);
  } else {
    live = await readInHouseBrowserMemory();
  }
  const settings = readInAppBrowserSettings();
  lines.push(`Ad and tracker blocking: ${settings.blockAds ? 'on' : 'off (the user turned it off in Settings > Browser)'}.`);
  lines.push(`Sites allowed to show ads: ${settings.adAllowSites.length ? settings.adAllowSites.join(', ') : 'none'}.`);
  lines.push(`Tabs kept awake per chat: ${settings.maxLiveTabsPerChat}. Older hidden tabs, and hidden tabs unused for 10 minutes, go to sleep (page unloaded) and reload when selected or used. Pages with unsaved typing or playing media stay awake.`);
  if (live) {
    const awake = Number(live.awakeTabs || 0);
    const asleep = Number(live.asleepTabs || 0);
    const blocked = Number(live.adBlocking?.blockedRequests || 0);
    lines.push(`Right now: ${awake} awake tab${awake === 1 ? '' : 's'}, ${asleep} asleep, ${blocked} ad/tracker request${blocked === 1 ? '' : 's'} blocked since the desktop app started.`);
  } else {
    lines.push('The in-app browser is not running here (it is part of the desktop app); these settings apply when it starts.');
  }
  return { result: lines.join('\n'), error: false };
}
