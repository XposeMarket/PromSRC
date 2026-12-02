'use strict';

// Built-in ad and tracker blocking for in-app browser tabs.
//
// Why: ad-heavy news/sports/weather sites load one cross-site ad iframe after
// another, and Chromium's site isolation gives each one its own renderer
// process. That, more than the tab count, took the Dec 1 2026 pressure test to
// 98 processes. Blocking requests to a short list of well-known ad-serving and
// tracking hosts stops most of those iframes from ever starting.
//
// Deliberately small and predictable (no downloaded filter lists, so it works
// offline on a fresh install and cannot change under the user):
//   - only third-party requests are blocked (the page's own site is never
//     blocked, and neither is any top-level navigation);
//   - a host matches when it equals a listed domain or is a subdomain of one;
//   - the user can turn it off, or allow individual sites, in Settings.
// Login and payment providers (Google/Facebook/Apple sign-in, Stripe, PayPal)
// and tag managers are intentionally NOT listed, because blocking them breaks
// sign-in and checkout.

const NATIVE_AD_TRACKER_DOMAINS = Object.freeze([
  // Ad serving / exchanges
  'doubleclick.net', '2mdn.net', 'googlesyndication.com', 'googleadservices.com', 'adservice.google.com',
  'googletagservices.com', 'adnxs.com', 'adsrvr.org', 'amazon-adsystem.com', 'criteo.com', 'criteo.net',
  'taboola.com', 'outbrain.com', 'pubmatic.com', 'rubiconproject.com', 'openx.net', 'casalemedia.com',
  'indexww.com', 'smartadserver.com', 'adform.net', 'yieldmo.com', 'sharethrough.com', 'teads.tv',
  'triplelift.com', '33across.com', 'media.net', 'contextweb.com', 'bidswitch.net', 'sovrn.com', 'lijit.com',
  'gumgum.com', 'adroll.com', 'serving-sys.com', 'flashtalking.com', 'zedo.com', 'revcontent.com', 'mgid.com',
  'zergnet.com', 'nativo.com', 'kargo.com', 'undertone.com', 'yieldlab.net', 'spotxchange.com', 'spotx.tv',
  'springserve.com', 'connatix.com', 'primis.tech', 'aniview.com', 'adthrive.com', 'mediavine.com',
  'ezoic.net', 'carbonads.com', 'buysellads.com', 'popads.net', 'propellerads.com', 'exoclick.com',
  'trafficjunky.net', 'adsterra.com', 'advertising.com', 'ads.yahoo.com', 'ads-twitter.com', 'ads.linkedin.com',
  'bat.bing.com', 'adsafeprotected.com', 'moatads.com', 'doubleverify.com', 'adlightning.com', 'confiant-integrations.net',
  'districtm.io', 'improvedigital.com', 'onetag-sys.com', 'smaato.net', 'inmobi.com', 'adition.com',
  'emxdgt.com', 'richaudience.com', 'seedtag.com', 'minutemedia-prebid.com', 'adkernel.com', 'lkqd.net',
  // Trackers / data brokers / session replay
  'scorecardresearch.com', 'quantserve.com', 'quantcount.com', 'chartbeat.com', 'chartbeat.net',
  'hotjar.com', 'mouseflow.com', 'crazyegg.com', 'fullstory.com', 'google-analytics.com',
  'krxd.net', 'bluekai.com', 'exelator.com', 'agkn.com', 'rlcdn.com', 'adsymptotic.com', 'everesttech.net',
  'mathtag.com', 'eyeota.net', 'crwdcntrl.net', 'w55c.net', 'simpli.fi', 'dotomi.com', 'tapad.com',
  'demdex.net', 'omtrdc.net', 'analytics.tiktok.com', 'id5-sync.com', 'liadm.com',
  'pippio.com', 'bounceexchange.com', 'cxense.com', 'permutive.com', 'zemanta.com', 'tremorhub.com',
]);

// Common two-label public suffixes, so "bbc.co.uk" counts as one site.
const TWO_LABEL_SUFFIXES = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'com.au', 'net.au', 'org.au', 'co.nz', 'co.jp', 'ne.jp',
  'co.kr', 'co.in', 'com.br', 'com.mx', 'com.ar', 'com.tr', 'com.sg', 'com.hk', 'com.tw', 'com.cn', 'co.za',
]);

function nativeHostOf(url) {
  try {
    const parsed = new URL(String(url || ''));
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return '';
    return parsed.hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return '';
  }
}

/** Registrable site for a host (approximate eTLD+1). IPs and localhost stay whole. */
function nativeSiteOf(host) {
  const h = String(host || '').toLowerCase().replace(/^www\./, '');
  if (!h || /^[\d.]+$/.test(h) || h.includes(':') || !h.includes('.')) return h;
  const parts = h.split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  const lastTwo = parts.slice(-2).join('.');
  return TWO_LABEL_SUFFIXES.has(lastTwo) ? parts.slice(-3).join('.') : lastTwo;
}

/** "https://www.cnn.com/x", "cnn.com", " CNN.com " -> "cnn.com"; '' when not a site. */
function normalizeNativeAllowSite(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return '';
  const host = nativeHostOf(/^[a-z][a-z0-9+.-]*:\/\//.test(raw) ? raw : `https://${raw}`);
  if (!host || !/^[a-z0-9.-]+$/.test(host)) return '';
  return nativeSiteOf(host);
}

function hostMatchesDomain(host, domains) {
  let h = String(host || '');
  while (h) {
    if (domains.has(h)) return true;
    const dot = h.indexOf('.');
    if (dot < 0) return false;
    h = h.slice(dot + 1);
  }
  return false;
}

function createNativeAdBlocker({ domains = NATIVE_AD_TRACKER_DOMAINS, enabled = true, allowSites = [] } = {}) {
  const domainSet = new Set(domains.map((d) => String(d).toLowerCase()));
  const state = { enabled: enabled !== false, allowSites: new Set(), blocked: 0 };
  const configure = ({ enabled: nextEnabled, allowSites: nextSites } = {}) => {
    if (typeof nextEnabled === 'boolean') state.enabled = nextEnabled;
    if (Array.isArray(nextSites)) {
      state.allowSites = new Set(nextSites.map(normalizeNativeAllowSite).filter(Boolean));
    }
    return snapshot();
  };
  const snapshot = () => ({
    enabled: state.enabled,
    allowSites: [...state.allowSites].sort(),
    blockedRequests: state.blocked,
    listedDomains: domainSet.size,
  });
  /**
   * url: the request. topUrl: the tab's page (top frame) URL, '' if unknown.
   * resourceType: Electron webRequest resourceType ('mainFrame', 'subFrame', 'script', ...).
   */
  const decide = ({ url, topUrl = '', resourceType = '' } = {}) => {
    if (!state.enabled) return { block: false };
    if (resourceType === 'mainFrame') return { block: false };
    const host = nativeHostOf(url);
    if (!host) return { block: false };
    const topHost = nativeHostOf(topUrl);
    if (topHost) {
      const topSite = nativeSiteOf(topHost);
      if (state.allowSites.has(topSite)) return { block: false };
      if (nativeSiteOf(host) === topSite) return { block: false };
    }
    if (!hostMatchesDomain(host, domainSet)) return { block: false };
    state.blocked += 1;
    return { block: true, host };
  };
  configure({ allowSites });
  return { configure, snapshot, decide };
}

module.exports = {
  NATIVE_AD_TRACKER_DOMAINS,
  nativeHostOf,
  nativeSiteOf,
  normalizeNativeAllowSite,
  createNativeAdBlocker,
};
