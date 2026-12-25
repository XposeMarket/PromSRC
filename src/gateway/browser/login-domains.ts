/** Which sites belong to one sign-in, for importing and syncing Chrome logins. */
// Auth providers a site's login may bounce through; their cookies are what
// make "already signed in with Google/Apple/Microsoft" work after import.
export const LOGIN_IMPORT_PROVIDER_DOMAINS = ['google.com', 'accounts.google.com', 'youtube.com', 'apple.com', 'appleid.apple.com', 'live.com', 'microsoftonline.com', 'github.com'];

// Sites whose sign-in session lives on a sibling domain. Without these a
// ChatGPT import only copied chatgpt.com + Google and missed auth.openai.com.
export const LOGIN_IMPORT_SIBLING_DOMAINS: Record<string, string[]> = {
  'chatgpt.com': ['openai.com'],
  'openai.com': ['chatgpt.com'],
  'x.com': ['twitter.com'],
  'twitter.com': ['x.com'],
  'claude.ai': ['anthropic.com'],
  'anthropic.com': ['claude.ai'],
};

export function registrableDomain(host: string): string {
  const parts = String(host || '').toLowerCase().replace(/^\.+/, '').split('.').filter(Boolean);
  if (parts.length <= 2) return parts.join('.');
  const twoPartTld = /^(co|com|org|net|gov|ac|edu)\.[a-z]{2}$/.test(parts.slice(-2).join('.'));
  return parts.slice(twoPartTld ? -3 : -2).join('.');
}
