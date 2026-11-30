export const DEFAULTS = {
  token: '',
  pollMinutes: 2,
  takeover: true, // redirect github.com/notifications to the inbox
  repoCap: 25, // rows shown per repo before "show N more"
  openInBackground: false,
  markReadOnOpen: true,
  showRead: false,
};

export async function getSettings() {
  const stored = await browser.storage.local.get(DEFAULTS);
  return { ...DEFAULTS, ...stored };
}

export function setSettings(patch) {
  return browser.storage.local.set(patch);
}

export function inboxUrl() {
  return browser.runtime.getURL('inbox/inbox.html');
}
