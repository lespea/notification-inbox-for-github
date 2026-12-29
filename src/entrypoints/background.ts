import { installDevGitHub } from 'virtual:dev-github';
import { type Browser, browser } from 'wxt/browser';
import { defineBackground } from 'wxt/utils/define-background';
import { ApiError, GitHub, type LastPoll, pollUnread, type Transport, tokenTransport } from '../lib/api';
import { ACCOUNT_MESSAGE, API_MESSAGE, serveApiMessage } from '../lib/api-relay';
import { ACCOUNT_CHANGED, accountKey, accountSummary, type Credential } from '../lib/auth';
import { cachedLogin, openHistory, pruneStoredHistory, sha256 } from '../lib/history';
import { HISTORY_MESSAGE } from '../lib/history-relay';
import { type HistoryAccount, HistoryService } from '../lib/history-service';
import {
  API_ACCESS_MESSAGE,
  CREDENTIALS_CHANGED_MESSAGE,
  checkOpenTab,
  INBOX_FOCUSED_MESSAGE,
  INBOX_HERE_MESSAGE,
  OPEN_TAB_MESSAGE,
  SHOW_INBOX_MESSAGE,
  UNREAD_CHANGED_MESSAGE,
} from '../lib/inbox-relay';
import { INBOX_LOGIN_KEY } from '../lib/inpage';
import { getAccountSummary, getCredential, onCredentialsChanged, savePat, tokenSource } from '../lib/session';
import { getSettings, inboxUrl, openSettingsTab, settingsUrl } from '../lib/settings';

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
  | { type: 'badge'; count: number }
  | { type: 'poll' }
  | { type: typeof OPEN_TAB_MESSAGE }
  | { type: typeof API_ACCESS_MESSAGE }
  | { type: typeof SHOW_INBOX_MESSAGE }
  | { type: typeof API_MESSAGE }
  | { type: typeof ACCOUNT_MESSAGE }
  | { type: typeof HISTORY_MESSAGE };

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
    publishLogin(); // a lookup that failed before (offline) is tried again
    // Inbox tabs that are hidden don't poll; this is how they hear that there is something new.
    // (After a change of credentials every tab loads again by itself.)
    if (polled.changed && !fresh) tellInboxes({ type: UNREAD_CHANGED_MESSAGE });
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
  if (__DEV_FAKE_GITHUB__) await installDevGitHub(browser);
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
    lookUp: () => loginOf(cred),
  };
}

/**
 * storage.session key: the login of the pasted token in use, under its SHA-256, once GitHub has
 * said whose it is. storage.session is not open to content scripts, so unlike the copy published
 * for them (INBOX_LOGIN_KEY) it can be trusted; it lasts until the browser closes.
 */
const TOKEN_LOGIN = 'tokenLogin';
/** Lookups under way while this page is awake, by token hash: one GET /user per token. */
const lookups = new Map<string, Promise<string>>();

/**
 * The login of `cred`: a sign-in's as stored; a pasted token's as GitHub said it once, remembered
 * in this session or (with the history on) in the history's database, else asked now.
 */
async function loginOf(cred: Credential): Promise<string> {
  if (cred.kind === 'oauth') return cred.oauth.login;
  const hash = await sha256(cred.token);
  if (!hash) throw new Error("Can't identify the personal access token: WebCrypto is unavailable");
  const known = (await browser.storage.session.get(TOKEN_LOGIN))[TOKEN_LOGIN] as
    | { hash?: string; login?: unknown }
    | undefined;
  if (known?.hash === hash && typeof known.login === 'string') return known.login;
  let lookup = lookups.get(hash);
  if (!lookup) {
    lookup = (async () => {
      let login: string | null = null;
      // The history remembers it too (HistoryService), across restarts; not opened when it is off.
      if ((await getSettings()).historyEnabled) {
        const db = await historyDatabase();
        if (db) login = await cachedLogin(db, hash);
      }
      // Tied to this token: should another credential be in use by the time it goes out, it fails.
      // No waiting out rate limits in this suspendable page; the next request asks again.
      login ??= (await new GitHub(tokenSource({ account: accountKey(cred) }), { retries: 0 }).user()).login;
      await browser.storage.session.set({ [TOKEN_LOGIN]: { hash, login } });
      return login;
    })().finally(() => lookups.delete(hash));
    lookups.set(hash, lookup);
  }
  return lookup;
}

/**
 * Publish the login of the account in use for the content scripts (INBOX_LOGIN_KEY says what for,
 * and why a wrong value there does no harm), or null for none. Run when the credentials change,
 * at startup, and after a poll (which retries one that failed, offline say).
 */
async function publishLogin() {
  const cred = await getCredential();
  let login: string | null = null;
  if (cred) {
    try {
      login = (await loginOf(cred)).toLowerCase();
    } catch (e) {
      console.warn('could not find out which GitHub account the token is', e);
    }
  }
  const stored = (await browser.storage.local.get(INBOX_LOGIN_KEY))[INBOX_LOGIN_KEY] ?? null;
  if (stored !== login) await browser.storage.local.set({ [INBOX_LOGIN_KEY]: login });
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

/** Where an inbox may be drawn in github.com's own page (by the content script). */
const IN_PAGE_INBOX = 'https://github.com/notifications';

/**
 * The tabs an inbox may be in: the extension's inbox page (`ownPages`), and github.com's
 * notifications page (`inPage`). Found by address, which this page may read without the "tabs"
 * permission: its own pages', and github.com's through the host permission.
 */
async function inboxTabs({ ownPages = true, inPage = true } = {}): Promise<Browser.tabs.Tab[]> {
  const page = inboxUrl();
  const isInPage = (url: string) => url === IN_PAGE_INBOX || /^[/?#]/.test(url.slice(IN_PAGE_INBOX.length));
  return (await browser.tabs.query({})).filter(
    (t) =>
      t.url != null &&
      ((ownPages && t.url.startsWith(page)) || (inPage && t.url.startsWith(IN_PAGE_INBOX) && isInPage(t.url))),
  );
}

/**
 * Tell every inbox something. A message to a tab reaches an extension page and a content script
 * alike, so this is one way to both kinds of inbox. A tab with nothing listening (GitHub's page
 * without the inbox drawn in it) just doesn't answer.
 */
async function tellInboxes(message: { type: string }, which?: { ownPages?: boolean; inPage?: boolean }) {
  try {
    for (const tab of await inboxTabs(which)) {
      if (tab.id != null) browser.tabs.sendMessage(tab.id, message).catch(() => {});
    }
  } catch (e) {
    console.warn('could not reach the inbox tabs', e);
  }
}

/** Whether the inbox is drawn in this github.com tab now (it answers when it is). */
const drawnIn = (tab: Browser.tabs.Tab) =>
  tab.id == null
    ? Promise.resolve(false)
    : browser.tabs.sendMessage(tab.id, { type: INBOX_HERE_MESSAGE }).then(
        (r) => r === true,
        () => false,
      );

/**
 * The toolbar button (and the settings page's "Open the inbox"). With takeover on and a credential,
 * the inbox is github.com/notifications: an inbox already open (drawn there, or the extension's
 * page) comes to the front, else that address opens. Otherwise the extension's page, as before.
 * The one brought to the front is the one in front in its window, else the one used last; it is
 * told, and loads.
 */
async function openInbox() {
  const inPage = (await getSettings()).takeover && (await getCredential()) !== null;
  const tabs = await inboxTabs({ inPage });
  const open = (
    await Promise.all(tabs.map(async (t) => (t.url?.startsWith(inboxUrl()) || (await drawnIn(t)) ? t : null)))
  ).filter((t) => t !== null);
  const tab = open.find((t) => t.active) ?? open.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0];
  if (tab?.id == null) {
    await browser.tabs.create({ url: inPage ? IN_PAGE_INBOX : inboxUrl() });
    return;
  }
  await browser.tabs.update(tab.id, { active: true });
  if (tab.windowId != null) await browser.windows.update(tab.windowId, { focused: true });
  browser.tabs.sendMessage(tab.id, { type: INBOX_FOCUSED_MESSAGE }).catch(() => {});
}

/**
 * Open the tab an inbox asked for (checkOpenTab says which) in the inbox's window. From an inbox
 * drawn in github.com, as the tab's opener: Firefox then places it next to that tab and opens it in
 * the same container (it would otherwise go to the default one; cookieStoreId would need the
 * "cookies" permission). From the extension's own page it goes at the end of the window, as when
 * that page opened tabs itself.
 */
async function openTabFor(raw: unknown, sender: Browser.runtime.MessageSender): Promise<true> {
  const want = checkOpenTab(raw);
  const where: Browser.tabs.CreateProperties = {};
  if (sender.tab?.windowId != null) where.windowId = sender.tab.windowId;
  if (sender.tab?.id != null && !fromOwnPage(sender)) where.openerTabId = sender.tab.id;
  if ('page' in want) await browser.tabs.create({ url: settingsUrl(), ...where });
  else await browser.tabs.create({ url: want.url, active: want.active, ...where });
  return true;
}

export default defineBackground(() => {
  const seeded = seedDevToken();
  if (__DEV_FAKE_GITHUB__) {
    // What the fake has come in (tests/dev-github.mjs) shows up by itself: no waiting for the poll.
    const show = async () => {
      for (const { id, active } of await inboxTabs()) {
        if (active && id != null) browser.tabs.sendMessage(id, { type: INBOX_FOCUSED_MESSAGE }).catch(() => {});
      }
    };
    setTimeout(() => {
      show();
      setInterval(show, 15_000);
    }, 6000);
  }
  browser.runtime.onInstalled.addListener(async ({ reason }) => {
    ensureAlarm(true);
    await seeded;
    // First install: settings to sign in, or straight to the inbox if there already is a credential
    // (kept storage, or a dev profile with a seeded token).
    publishLogin();
    if (reason === 'install') await ((await getCredential()) ? openInbox() : openSettingsTab());
  });
  browser.runtime.onStartup.addListener(() => {
    ensureAlarm(true);
    publishLogin();
  });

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
  // Signed in or out, a token saved or removed, or the sign-in was renewed or has lapsed. The
  // inboxes drawn in github.com are told (the extension's own pages hear it from storage.session).
  onCredentialsChanged(() => {
    poll({ fresh: true });
    publishLogin();
    tellInboxes({ type: CREDENTIALS_CHANGED_MESSAGE }, { ownPages: false });
  });

  browser.action.onClicked.addListener(() => openInbox());

  browser.runtime.onMessage.addListener((raw, sender) => {
    // Only this extension's own contexts. (onMessage shouldn't deliver anything else; checked anyway.)
    if (sender.id !== browser.runtime.id) return;
    // The content script runs in web pages, so a message is not trusted to be well-formed: the
    // type is only what it should look like, and every field is checked before use.
    const msg = raw as Message | null | undefined;
    switch (msg?.type) {
      // The settings page's "Open the inbox": what the toolbar button does.
      case SHOW_INBOX_MESSAGE:
        if (fromOwnPage(sender)) return openInbox();
        return;
      // From an inbox after it changes things, wherever it is drawn. So a github.com page's process
      // can set it too: all it can do is show a wrong number until the next poll or inbox update
      // (minutes at most), which tells it nothing and costs nothing.
      case 'badge':
        if (isBadgeCount(msg.count)) setBadge(msg.count);
        return;
      // Extension pages only (no inbox sends it; tests/firefox.mjs does): each one is a request to
      // GitHub with the token, which a web page's process should not be able to send at will.
      case 'poll':
        if (fromOwnPage(sender)) return poll();
        return;
      // An inbox opens a thread or the settings. Only github.com pages and the settings page are
      // opened (checkOpenTab), which a github.com page could open by itself anyway.
      case OPEN_TAB_MESSAGE:
        return openTabFor(raw, sender);
      // Whether the API can be reached (the inbox's notice when it can't): nothing to hide.
      case API_ACCESS_MESSAGE:
        return browser.permissions.contains({ origins: ['https://api.github.com/*'] });
      // The inbox's GitHub requests and whose account it is. Taken from any of the extension's
      // contexts: the inbox page, and the inbox drawn in github.com by the content script. So the sender proves nothing, and what may be sent is decided by the request alone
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
