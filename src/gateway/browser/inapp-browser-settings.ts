/**
 * In-app browser settings the desktop app enforces (Settings > Browser):
 *   - blockAds: built-in ad and tracker blocking, on by default;
 *   - adAllowSites: sites allowed to show ads anyway (a page that breaks or
 *     asks to turn the ad blocker off);
 *   - maxLiveTabsPerChat: tabs kept awake per chat or agent. Older hidden
 *     tabs go to sleep (page unloaded, URL kept) and reload when used.
 *
 * Stored in <config dir>/inapp-browser.json. The gateway attaches the current
 * settings with a short stamp to every in-app browser request
 * (callInHouseBrowser), so a restarted desktop app picks them up on its next
 * request; a saved change is also pushed right away.
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { getConfig } from '../../config/config';

export interface InAppBrowserSettings {
  blockAds: boolean;
  adAllowSites: string[];
  maxLiveTabsPerChat: number;
}

export interface InAppBrowserPolicyPayload extends InAppBrowserSettings {
  stamp: string;
}

export const INAPP_BROWSER_SETTINGS_DEFAULTS: Readonly<InAppBrowserSettings> = Object.freeze({
  blockAds: true,
  adAllowSites: [],
  maxLiveTabsPerChat: 6,
});

export const MAX_AD_ALLOW_SITES = 200;
export const LIVE_TABS_PER_CHAT_MIN = 1;
export const LIVE_TABS_PER_CHAT_MAX = 30;

export function inAppBrowserSettingsFile(): string {
  return path.join(getConfig().getConfigDir(), 'inapp-browser.json');
}

/** "https://www.cnn.com/x", "CNN.com", "www.cnn.com:443" -> "cnn.com"; '' when not a host. */
export function normalizeAdAllowSite(value: unknown): string {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw) return '';
  let host = '';
  try {
    host = new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(raw) ? raw : `https://${raw}`).hostname;
  } catch {
    return '';
  }
  host = host.replace(/\.$/, '').replace(/^www\./, '');
  if (!host || !/^[a-z0-9.-]+$/.test(host)) return '';
  if (!host.includes('.') && host !== 'localhost') return '';
  return host;
}

export function sanitizeInAppBrowserSettings(value: any): InAppBrowserSettings {
  const d = INAPP_BROWSER_SETTINGS_DEFAULTS;
  const rawSites: unknown[] = Array.isArray(value?.adAllowSites) ? value.adAllowSites : [];
  const sites = [...new Set(rawSites.map(normalizeAdAllowSite).filter(Boolean))].sort().slice(0, MAX_AD_ALLOW_SITES);
  const tabs = Math.round(Number(value?.maxLiveTabsPerChat));
  return {
    blockAds: typeof value?.blockAds === 'boolean' ? value.blockAds : d.blockAds,
    adAllowSites: sites,
    maxLiveTabsPerChat: Number.isFinite(tabs) && tabs > 0
      ? Math.min(LIVE_TABS_PER_CHAT_MAX, Math.max(LIVE_TABS_PER_CHAT_MIN, tabs))
      : d.maxLiveTabsPerChat,
  };
}

let cache: { file: string; mtimeMs: number; settings: InAppBrowserSettings } | null = null;

/** Missing or broken file means the defaults (ads blocked, 6 awake tabs per chat). */
export function readInAppBrowserSettings(file: string = inAppBrowserSettingsFile()): InAppBrowserSettings {
  let mtimeMs = -1;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    return sanitizeInAppBrowserSettings({});
  }
  if (cache && cache.file === file && cache.mtimeMs === mtimeMs) return cache.settings;
  let settings: InAppBrowserSettings;
  try {
    settings = sanitizeInAppBrowserSettings(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    settings = sanitizeInAppBrowserSettings({});
  }
  cache = { file, mtimeMs, settings };
  return settings;
}

/** Saves the known keys present in patch; anything else is ignored. */
export function writeInAppBrowserSettings(patch: any, file: string = inAppBrowserSettingsFile()): InAppBrowserSettings {
  const current = readInAppBrowserSettings(file);
  const next = sanitizeInAppBrowserSettings({
    blockAds: typeof patch?.blockAds === 'boolean' ? patch.blockAds : current.blockAds,
    adAllowSites: Array.isArray(patch?.adAllowSites) ? patch.adAllowSites : current.adAllowSites,
    maxLiveTabsPerChat: patch?.maxLiveTabsPerChat != null ? patch.maxLiveTabsPerChat : current.maxLiveTabsPerChat,
  });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(next, null, 2), 'utf8');
  cache = null;
  return next;
}

/** allowAds true adds the site to the allow list; false removes it. Returns the saved settings. */
export function setAdsAllowedForSite(site: string, allowAds: boolean, file: string = inAppBrowserSettingsFile()): InAppBrowserSettings {
  const normalized = normalizeAdAllowSite(site);
  if (!normalized) throw new Error(`"${site}" is not a site name (example: example.com).`);
  const current = readInAppBrowserSettings(file);
  const sites = current.adAllowSites.filter((entry) => entry !== normalized);
  if (allowAds) sites.push(normalized);
  return writeInAppBrowserSettings({ adAllowSites: sites }, file);
}

/** What the desktop app receives: the settings plus a stamp that changes with them. */
export function inAppBrowserPolicyPayload(settings: InAppBrowserSettings = readInAppBrowserSettings()): InAppBrowserPolicyPayload {
  const body: InAppBrowserSettings = {
    blockAds: settings.blockAds,
    adAllowSites: settings.adAllowSites,
    maxLiveTabsPerChat: settings.maxLiveTabsPerChat,
  };
  const stamp = crypto.createHash('sha1').update(JSON.stringify(body)).digest('hex').slice(0, 12);
  return { ...body, stamp };
}
