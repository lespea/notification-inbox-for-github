import { browser } from 'wxt/browser';
import { defineBackground } from 'wxt/utils/define-background';
import { GitHub } from '../lib/api';
import { getSettings, inboxUrl, openSettingsTab, setSettings } from '../lib/settings';

const ALARM = 'poll';

type Message = { type: 'open-inbox'; newTab?: boolean } | { type: 'badge'; count: number } | { type: 'poll' };

function setBadge(count: number | '!' | '') {
  const text = count === '' || count === 0 ? '' : typeof count === 'number' && count > 99 ? '99+' : String(count);
  browser.action.setBadgeText({ text });
  browser.action.setBadgeBackgroundColor({ color: count === '!' ? '#cf222e' : '#1f6feb' });
  browser.action.setBadgeTextColor({ color: '#ffffff' });
}

async function ensureAlarm(reset = false) {
  const { pollMinutes } = await getSettings();
  const existing = await browser.alarms.get(ALARM);
  if (reset || !existing || existing.periodInMinutes !== pollMinutes) {
    browser.alarms.create(ALARM, { periodInMinutes: Math.max(1, pollMinutes), delayInMinutes: 0.05 });
  }
}

async function poll() {
  const { token } = await getSettings();
  if (!token) return setBadge('');
  try {
    setBadge(await new GitHub(token).unreadCount());
  } catch (e) {
    console.warn('poll failed', e);
    if ((e as { status?: number }).status === 401) setBadge('!');
  }
}

/** Dev builds: give an empty profile the token from $DEV_GITHUB_TOKEN (fnox TEST_PAT via `just dev`). */
async function seedDevToken() {
  if (__DEV_GITHUB_TOKEN__ && !(await getSettings()).token) await setSettings({ token: __DEV_GITHUB_TOKEN__ });
}

/** Focus an existing inbox tab if there is one, otherwise open a new one. */
async function openInbox() {
  try {
    if (await browser.runtime.sendMessage({ type: 'focus-inbox' })) return;
  } catch {
    // no inbox page listening
  }
  await browser.tabs.create({ url: inboxUrl() });
}

export default defineBackground(() => {
  const seeded = seedDevToken();
  browser.runtime.onInstalled.addListener(async ({ reason }) => {
    ensureAlarm(true);
    await seeded;
    // First install: settings to add a token, or straight to the inbox if there already is one
    // (kept storage, or a dev profile with a seeded token).
    if (reason === 'install') await ((await getSettings()).token ? openInbox() : openSettingsTab());
  });
  browser.runtime.onStartup.addListener(() => ensureAlarm(true));

  browser.alarms.onAlarm.addListener((a) => {
    if (a.name === ALARM) poll();
  });

  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.pollMinutes) ensureAlarm(true);
    if (changes.token) poll();
  });

  browser.action.onClicked.addListener(() => openInbox());

  browser.runtime.onMessage.addListener((raw, sender) => {
    const msg = raw as Message;
    switch (msg?.type) {
      case 'open-inbox': // from the github.com content script
        if (msg.newTab || sender.tab?.id == null) {
          return browser.tabs.create({ url: inboxUrl(), active: true, openerTabId: sender.tab?.id });
        }
        return browser.tabs.update(sender.tab.id, { url: inboxUrl() });
      case 'badge': // from the inbox page after it changes things
        setBadge(msg.count);
        return;
      case 'poll':
        return poll();
    }
  });

  ensureAlarm();
});
