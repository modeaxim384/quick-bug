// Settings live in chrome.storage.local on this computer only (never synced).
const DEFAULTS = {
  token: '',
  siteRepos: {}, // "http://localhost:3000" -> "owner/repo"
  lastRepo: '',
  labels: ['bug'],
  apiBase: 'https://api.github.com',
  webBase: '', // worked out from apiBase when empty
};

export async function getSettings() {
  const stored = await chrome.storage.local.get(Object.keys(DEFAULTS));
  const settings = { ...DEFAULTS, ...stored };
  settings.apiBase = (settings.apiBase || DEFAULTS.apiBase).replace(/\/+$/, '');
  settings.webBase = (settings.webBase || webBaseFor(settings.apiBase)).replace(/\/+$/, '');
  return settings;
}

export function saveSettings(patch) {
  return chrome.storage.local.set(patch);
}

function webBaseFor(apiBase) {
  if (/^https:\/\/api\.github\.com$/i.test(apiBase)) return 'https://github.com';
  return apiBase.replace(/\/api\/v3$/i, ''); // GitHub Enterprise Server
}
