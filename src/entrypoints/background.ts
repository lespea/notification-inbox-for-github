import { type Browser, browser } from 'wxt/browser';
import { defineBackground } from 'wxt/utils/define-background';
import { ApiError, GitHub, type LastPoll, pollUnread, type Transport, tokenTransport } from '../lib/api';
import { ACCOUNT_MESSAGE, API_MESSAGE, serveApiMessage } from '../lib/api-relay';
import { ACCOUNT_CHANGED, accountKey, accountSummary } from '../lib/auth';
import { openHistory, pruneStoredHistory, sha256 } from '../lib/history';
import { HISTORY_MESSAGE } from '../lib/history-relay';
import { type HistoryAccount, HistoryService } from '../lib/history-service';
import { getAccountSummary, getCredential, onCredentialsChanged, savePat, tokenSource } from '../lib/session';
import { getSettings, inboxUrl, openSettingsTab } from '../lib/settings';

const ALARM = 'poll';
/**
 * The history's retention, about once a day. A separate alarm from the poll's, which is recreated
 * whenever the poll interval changes: that would keep pushing this one back.
 */
const PRUNE_ALARM = 'prune-history';
const PRUNE_MINUTES = 24 * 60;
/**
 * storage.session key: the last poll's answer (a count and the ETag of the list it was counted
 * from), which makes the next poll a conditional request, and when GitHub wants to be polled again.
 * In storage because this page is suspended between polls, and in the session's because it means
 * nothing after a restart.
 */
const LAST_POLL = 'lastPoll';
/**
 * storage.session key: when the history's retention last ran for an inbox (HistoryService), which
 * has to outlive this page being suspended between an inbox's requests.
 */
const PRUNED_AT = 'historyPrunedAt';

// biome-ignore format: one variant per line reads better than a packed union
type Message =
  | { type: 'open-inbox'; newTab?: boolean; replace?: boolean }
  | { type: 'badge'; count: number }
  | { type: 'poll' }
  | { type: typeof API_MESSAGE }
  | { type: typeof ACCOUNT_MESSAGE }
  | { type: typeof HISTORY_MESSAGE };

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

/**
 * Only created when missing, so each time this page wakes up it doesn't postpone the next run (and
 * after a restart that didn't keep it, it is simply created again). The first run comes a few
 * minutes after it is created, out of the way of startup.
 */
async function ensurePruneAlarm() {
  if (!(await browser.alarms.get(PRUNE_ALARM))) {
    browser.alarms.create(PRUNE_ALARM, { delayInMinutes: 5, periodInMinutes: PRUNE_MINUTES });
  }
}

/**
 * Apply the "keep for N days" setting (and the size cap) to the history, whether or not an inbox
 * tab ever opens. The inbox's recording prunes as well (HistoryService), but with no inbox open, or
 * signed out, nothing is recorded.
 */
async function applyRetention() {
  try {
    const removed = await pruneStoredHistory(await getSettings(), Date.now());
    if (removed) console.info(`history: ${removed} thread(s) past the retention removed`);
  } catch (e) {
    // No IndexedDB here (some private-browsing setups): then there is no history to prune.
    console.warn('history: retention could not run', e);
  }
}

/**
 * The badge count, with the same credential logic as the inbox's requests (a pasted token, or a
 * sign-in whose access token is renewed when due). A sign-in is renewed here once it would expire
 * before the next poll or so, which keeps it alive in a browser that stays open with no inbox tab;
 * the inbox's requests (sent from here too, see inboxTransport) and the settings page renew it as
 * well when they find it due.
 *
 * `fresh`: the credentials changed, so the last poll's answer may be another account's.
 * `timed`: the alarm asks, which waits for the X-Poll-Interval GitHub answered the last poll with
 * (a minute, normally: no more than the shortest period there is, but it is raised under load).
 */
async function poll({ fresh = false, timed = false } = {}) {
  if (fresh) await browser.storage.session.remove(LAST_POLL);
  if (!(await getCredential())) return setBadge('');
  try {
    const { pollMinutes } = await getSettings();
    const source = tokenSource({ earlyMs: (Math.max(1, pollMinutes) + 2) * 60_000 });
    const last = ((await browser.storage.session.get(LAST_POLL))[LAST_POLL] as LastPoll | undefined) ?? null;
    // No waiting out rate limits here: this is a suspendable event page, and the next alarm retries.
    const polled = await pollUnread(new GitHub(source, { retries: 0 }), last, { timed });
    if (!polled) return;
    await browser.storage.session.set({ [LAST_POLL]: polled.last });
    setBadge(polled.last.count);
    // Inbox tabs that are hidden don't poll; this is how they hear that there is something new.
    // (After a change of credentials every tab loads again by itself.)
    if (polled.changed && !fresh) {
      browser.runtime.sendMessage({ type: 'unread-changed' }).catch(() => {}); // no inbox tab: nobody listening
    }
  } catch (e) {
    console.warn('poll failed', e);
    // Rejected token, or a sign-in GitHub no longer renews: the user has to act (settings).
    if ((e as { status?: number }).status === 401) setBadge('!');
  }
}

/**
 * Dev builds: give an empty profile the token from $DEV_GITHUB_TOKEN (fnox TEST_PAT via `just dev`).
 * Always a personal access token, and not while a sign-in is stored.
 */
async function seedDevToken() {
  if (__DEV_GITHUB_TOKEN__ && !(await getCredential())) await savePat(__DEV_GITHUB_TOKEN__);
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

/**
 * How a request the inbox asked for (api-relay.ts) goes out: with the token of the account it
 * names, if that is still the account in use. The token source is tied to that account as well
 * (SourceOptions.account), so a change of account between this check and the request (or its
 * renewal and retry) fails it rather than sending it with another account's token.
 */
async function inboxTransport(account: string): Promise<Transport> {
  const cred = await getCredential();
  if (((await accountSummary(cred, sha256))?.id ?? '') !== account) throw new ApiError(0, ACCOUNT_CHANGED);
  return tokenTransport(tokenSource({ account: accountKey(cred) }));
}

let historyDb: Promise<IDBDatabase | null> | null = null;

/**
 * The history database, opened once while this page is awake (a suspended page lets go of it).
 * null where IndexedDB can't be opened (some private-browsing setups); asked again next time.
 */
function historyDatabase(): Promise<IDBDatabase | null> {
  historyDb ??= openHistory().then(
    (db) => {
      const forget = () => {
        historyDb = null;
      };
      // A later version upgrading the schema, or the browser closing it: the next request reopens.
      db.onversionchange = () => {
        db.close();
        forget();
      };
      db.onclose = forget;
      return db;
    },
    (e) => {
      console.warn('history: unavailable, IndexedDB could not be opened', e);
      historyDb = null;
      return null;
    },
  );
  return historyDb;
}

/**
 * The account in use as the history needs it: a sign-in's login, or a pasted token's hash and how
 * to ask GitHub whose it is. (The AccountSummary's id is what the inbox's requests name.)
 */
async function historyAccount(): Promise<HistoryAccount | null> {
  const cred = await getCredential();
  const summary = await accountSummary(cred, sha256);
  if (!cred || !summary) return null;
  if (cred.kind === 'oauth') return { id: summary.id, login: cred.oauth.login };
  const tokenHash = await sha256(cred.token);
  if (!tokenHash) return null;
  return {
    id: summary.id,
    tokenHash,
    // Tied to this token: should another credential be in use by the time it goes out, it fails.
    // No waiting out rate limits in this suspendable page; the next request asks again.
    lookUp: async () => (await new GitHub(tokenSource({ account: accountKey(cred) }), { retries: 0 }).user()).login,
  };
}

const history = new HistoryService({
  db: historyDatabase,
  settings: getSettings,
  account: historyAccount,
  prunedAt: async () => {
    const at = (await browser.storage.session.get(PRUNED_AT))[PRUNED_AT];
    return typeof at === 'number' ? at : 0;
  },
  setPrunedAt: (ms) => browser.storage.session.set({ [PRUNED_AT]: ms }),
  now: () => Date.now(),
});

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
    // First install: settings to sign in, or straight to the inbox if there already is a credential
    // (kept storage, or a dev profile with a seeded token).
    if (reason === 'install') await ((await getCredential()) ? openInbox() : openSettingsTab());
  });
  browser.runtime.onStartup.addListener(() => ensureAlarm(true));

  // The promise is returned: while a listener's promise is pending Firefox puts off suspending
  // this page (once), which matters when the poll is renewing the sign-in.
  browser.alarms.onAlarm.addListener((a) => {
    if (a.name === ALARM) return poll({ timed: true });
    if (a.name === PRUNE_ALARM) return applyRetention();
  });

  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.pollMinutes) ensureAlarm(true);
    // Turned off: delete it all, after the inbox's writes already under way (those that come later
    // find it off). The settings page deletes too; this catches what was in flight when it did.
    if (changes.historyEnabled && changes.historyEnabled.newValue === false) {
      history.clear().catch((e) => console.warn('history: could not delete the history', e));
    }
  });
  // Signed in or out, a token saved or removed, or the sign-in was renewed or has lapsed.
  onCredentialsChanged(() => poll({ fresh: true }));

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
      // The inbox's GitHub requests and whose account it is. Taken from any of the extension's
      // contexts: the inbox page now, and the inbox drawn in github.com by the content script
      // later. So the sender proves nothing, and what may be sent is decided by the request alone
      // (serveApiMessage checks it); the answer never holds a token.
      case API_MESSAGE:
        return serveApiMessage(raw, inboxTransport);
      case ACCOUNT_MESSAGE:
        return getAccountSummary();
      // The inbox's reads and writes of its history: the same senders, the same reasoning, and the
      // background decides whose history it is and whether there is one (HistoryService).
      case HISTORY_MESSAGE:
        return history.serve(raw);
    }
  });

  ensureAlarm();
  ensurePruneAlarm();
});
