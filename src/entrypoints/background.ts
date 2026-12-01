import { type Browser, browser } from 'wxt/browser';
import { defineBackground } from 'wxt/utils/define-background';
import { GitHub } from '../lib/api';
import { getSettings, inboxUrl, openSettingsTab, setSettings } from '../lib/settings';

const ALARM = 'poll';

type Message =
  | { type: 'open-inbox'; newTab?: boolean; replace?: boolean }
  | { type: 'badge'; count: number }
  | { type: 'poll' };

/**
 * `loadReplace` is Firefox-only (the load replaces the tab's current history entry instead of
 * adding one) and is missing from the Chrome-derived wxt/browser types.
 */
type UpdateProperties = Browser.tabs.UpdateProperties & { loadReplace?: boolean };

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
    // No waiting out rate limits here: this is a suspendable event page, and the next alarm retries.
    setBadge(await new GitHub(token, { retries: 0 }).unreadCount());
  } catch (e) {
    console.warn('poll failed', e);
    if ((e as { status?: number }).status === 401) setBadge('!');
  }
}

/** Dev builds: give an empty profile the token from $DEV_GITHUB_TOKEN (fnox TEST_PAT via `just dev`). */
async function seedDevToken() {
  if (__DEV_GITHUB_TOKEN__ && !(await getSettings()).token) await setSettings({ token: __DEV_GITHUB_TOKEN__ });
}

/**
 * True for a message sent by one of the extension's own pages (inbox, settings). For a content
 * script, `sender.url` is the web page it runs in, so this is false for anything on github.com.
 */
function fromOwnPage(sender: Browser.runtime.MessageSender): boolean {
  return sender.url?.startsWith(browser.runtime.getURL('')) === true;
}

/** A count the badge can show: a non-negative (finite) integer. */
function isBadgeCount(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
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
    // Only this extension's own contexts. (onMessage shouldn't deliver anything else; checked anyway.)
    if (sender.id !== browser.runtime.id) return;
    // The content script runs in web pages, so a message is not trusted to be well-formed: the
    // type is only what it should look like, and every field is checked before use.
    const msg = raw as Message | null | undefined;
    switch (msg?.type) {
      // from the github.com content script
      case 'open-inbox': {
        if (msg.newTab === true || sender.tab?.id == null) {
          return browser.tabs.create({ url: inboxUrl(), active: true, openerTabId: sender.tab?.id });
        }
        const props: UpdateProperties = { url: inboxUrl() };
        // The tab is on github.com/notifications itself: take over that history entry, so Back
        // goes to the page before it instead of landing on the redirect again.
        if (msg.replace === true) props.loadReplace = true;
        return browser.tabs.update(sender.tab.id, props);
      }
      case 'badge': // from the inbox page after it changes things; never from a content script
        if (fromOwnPage(sender) && isBadgeCount(msg.count)) setBadge(msg.count);
        return;
      case 'poll': // extension pages only
        if (fromOwnPage(sender)) return poll();
        return;
    }
  });

  ensureAlarm();
});
