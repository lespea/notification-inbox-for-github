// Headless smoke test of the BUILT inbox page (.output/firefox-mv3) in a simulated DOM (happy-dom).
//
// Live (default): against your real notifications. Read-only: GETs and GraphQL queries go to
// GitHub; every mutation (PATCH/PUT/DELETE) is intercepted, recorded and never sent.
// --fixtures[=scenario]: against the fake GitHub in tests/fake-github.mjs, with exact assertions.
// No token or network needed (CI).
//
// The inbox page runs with the BUILT background script beside it, which sends its GitHub requests
// (the page holds no credential): both are loaded here and talk through runtime messages. The fake
// GitHub (or, live, the guard that keeps mutations from being sent) sits at fetch(), where the
// background's requests come out. IndexedDB (the credentials and the history) runs on
// fake-indexeddb.
//
// Usage: [GITHUB_TOKEN=…] node tests/smoke.mjs [--fixtures[=no-discussions]] [--read] [--show-read]
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runInThisContext } from 'node:vm';
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { openCredentials, readCredentials, writeCredentials } from '../src/lib/credential-store.ts';
import { createFakeGitHub, expectedView } from './fake-github.mjs';

const OUT = resolve(import.meta.dirname, '../.output/firefox-mv3');
const fixturesArg = process.argv.find((a) => a.startsWith('--fixtures'));
const scenario = fixturesArg?.split('=')[1] ?? 'default';
const fake = fixturesArg ? createFakeGitHub({ scenario }) : null;
const token = fake ? 'fixture-token' : process.env.GITHUB_TOKEN;
if (!token) throw new Error('GITHUB_TOKEN is required (or pass --fixtures)');
// --read: mark-read workflow (add --show-read to include read items). Default: done workflow.
const showRead = process.argv.includes('--show-read');
const workflow = showRead || process.argv.includes('--read') ? 'read' : 'done';
const store = { workflow, showRead, repoCap: 3 };

// Done workflow, fixtures: threads opened from the inbox, as earlier versions and tabs left them.
const DAY = 24 * 60 * 60 * 1000;
const t0 = Date.now();
const byTitle = (title) => fake.threads.find((t) => t.subject.title === title);
const seed = fake &&
  workflow === 'done' && { legacyRead: byTitle('Support ARM64'), both: byTitle('Fix the build on Windows') };
if (seed) {
  // The old layout, one map: a read thread (so it is listed only because of this entry), a thread
  // that has a newer per-thread entry below, and an expired one.
  store.opened = { [seed.legacyRead.id]: t0 - DAY, [seed.both.id]: t0 - 2 * DAY, 424242: t0 - 31 * DAY };
  store[`opened:${seed.both.id}`] = t0 - DAY;
  store['opened:434343'] = t0 - 31 * DAY; // expired
  store['opened:444444'] = t0 - DAY; // GitHub no longer has this thread (404)
  // Not thread ids: storage.local is writable from github.com pages (the content script), and an
  // id becomes part of an API path. These would otherwise be GET /user.
  store['opened:../../user'] = t0 - DAY;
  store['restored:../../user'] = t0 - DAY;
}

const realFetch = globalThis.fetch;
GlobalRegistrator.register({ url: 'moz-extension://smoke/inbox.html' });
HTMLDialogElement.prototype.showModal ??= function () {
  this.open = true;
};
Element.prototype.scrollIntoView ??= () => {};
await import('fake-indexeddb/auto');

const mutations = [];
const badges = [];
/** The Authorization header of every API request, in order. */
const apiAuth = [];
/** GET /user requests (the history asks whose a pasted token is, once). */
let userLookups = 0;
/** Set by a test to delay or replace API responses: async (method, url, opts) => Response | undefined. */
let intercept = null;
/** What browser.permissions.contains answers: whether the api.github.com permission is granted. */
let apiPermission = true;
/**
 * The inbox's GitHub and history requests the background is serving right now, API requests made
 * outside one, and the history database opened outside one (the inbox must not open it itself).
 */
let relaying = 0;
let unrelayed = 0;
let historyOpenedOutside = 0;
/** History requests the inbox sent. */
let historyMessages = 0;
/** The test's own look into the database (historyRecords()) doesn't count. */
let inspecting = false;
const openDb = indexedDB.open.bind(indexedDB);
indexedDB.open = (name, ...rest) => {
  if (name === 'history' && !relaying && !inspecting) historyOpenedOutside++;
  return openDb(name, ...rest);
};
globalThis.fetch = async (url, opts = {}) => {
  const method = opts.method ?? 'GET';
  if (String(url).startsWith('https://api.github.com/')) {
    apiAuth.push(opts.headers?.Authorization ?? '');
    if (!relaying) unrelayed++;
  }
  if (String(url) === 'https://api.github.com/user') userLookups++;
  const read = method === 'GET' || String(url).endsWith('/graphql');
  if (!read)
    mutations.push(`${method} ${String(url).replace('https://api.github.com', '')}${opts.body ? ` ${opts.body}` : ''}`);
  const forced = await intercept?.(method, String(url), opts);
  if (forced) return forced;
  if (fake) {
    const r = fake.handle(method, String(url), opts.body ?? null, opts.headers);
    return new Response(r.body, { status: r.status, headers: r.headers });
  }
  return read ? realFetch(url, opts) : new Response(null, { status: 205 });
};
/** The page's runtime.onMessage listeners: `fromBackground` is the background sending it a message. */
const messageListeners = new Set();
const fromBackground = (message) => {
  for (const l of [...messageListeners]) l(message, { id: 'smoke@test' });
};
// The page's interval timers, so a test can fire one (the poll timer's period is minutes).
const intervals = new Map();
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;
globalThis.setInterval = (fn, ms, ...args) => {
  const id = realSetInterval(fn, ms, ...args);
  intervals.set(id, { fn, ms });
  return id;
};
globalThis.clearInterval = (id) => {
  intervals.delete(id);
  realClearInterval(id);
};
// storage.local over `store`, and storage.session over a store of its own. Like the real thing,
// every change is reported to the onChanged listeners of every extension page: here that is the
// inbox under test, so the test changing storage through this looks to the inbox exactly like
// another tab doing it.
const storageListeners = new Set();
/** `changed` runs after a change, before the listeners hear of it. */
const storageArea = (store, area, changed = async () => {}) => {
  const notify = async (changes) => {
    if (!Object.keys(changes).length) return;
    await changed();
    setTimeout(() => {
      for (const l of [...storageListeners]) l(changes, area);
    });
  };
  return {
    get: async (keys) => {
      if (keys == null) return structuredClone(store);
      // An object asks for exactly its keys, with its values as the defaults.
      const defaults = typeof keys === 'string' || Array.isArray(keys) ? {} : keys;
      const names = Object.keys(defaults).concat(typeof keys === 'string' ? keys : Array.isArray(keys) ? keys : []);
      const found = names.filter((k) => k in store).map((k) => [k, store[k]]);
      return structuredClone({ ...defaults, ...Object.fromEntries(found) });
    },
    set: async (o) => {
      const changes = {};
      for (const [k, newValue] of Object.entries(structuredClone(o))) {
        changes[k] = k in store ? { oldValue: store[k], newValue } : { newValue };
        store[k] = newValue;
      }
      await notify(changes);
    },
    remove: async (keys) => {
      const changes = {};
      for (const k of [keys].flat()) {
        if (!(k in store)) continue;
        changes[k] = { oldValue: store[k] };
        delete store[k];
      }
      await notify(changes);
    },
  };
};
const storage = storageArea(store, 'local');

// The credentials are in IndexedDB, not in storage (src/lib/credential-store.ts, which the test
// uses on the same database as the page). `creds` is what is stored, read again whenever anyone
// announces a change through storage.session, as the page does after it writes.
const credentialsDb = await openCredentials();
await writeCredentials(credentialsDb, { token });
const creds = await readCredentials(credentialsDb);
const session = storageArea({}, 'session', async () => Object.assign(creds, await readCredentials(credentialsDb)));
/** Another extension context (the settings page, another tab) changes the stored credentials. */
const setCredentials = async (patch) => {
  await writeCredentials(credentialsDb, patch);
  await session.set({ credentialsChanged: `${Date.now()}-${Math.random()}` });
};
// Two extension contexts, as in Firefox: the inbox page under test and the BUILT background
// (.output/firefox-mv3/background.js), each with its own `browser`, connected the way Firefox
// connects them. runtime.sendMessage reaches the other context's onMessage listeners with a
// structured clone each way, and the first listener that returns a promise answers. The inbox has
// no credential and sends every GitHub request as a message, so each one goes through the
// background's real code (its checks, the credentials database, token renewal) and out through
// the fetch() above, which is how the fake GitHub sees it: with the background's Authorization.
const EXT = 'moz-extension://smoke/';
/** The background's runtime.onMessage listeners. */
const backgroundListeners = new Set();
/** Deliver `message` to `listeners` as Firefox does; resolves to the answer (undefined if none). */
const deliver = async (listeners, message, sender) => {
  const relayed = listeners === backgroundListeners && (message?.type === 'github-api' || message?.type === 'history');
  if (relayed) relaying++;
  if (relayed && message.type === 'history') historyMessages++;
  try {
    return await answer(listeners, message, sender);
  } finally {
    if (relayed) relaying--;
  }
};
const answer = async (listeners, message, sender) => {
  const answers = [];
  for (const l of [...listeners]) {
    const r = l(structuredClone(message), sender);
    if (r && typeof r.then === 'function') answers.push(r);
  }
  if (!answers.length) return undefined;
  // A listener that rejects makes sendMessage reject with its message (as Firefox does).
  return structuredClone(await Promise.race(answers));
};
const runtime = (listeners, sendTo, sender) => ({
  id: 'smoke@test',
  getURL: (p) => `${EXT}${p.replace(/^\//, '')}`,
  sendMessage: (m) => deliver(sendTo, m, { id: 'smoke@test', ...sender }),
  onMessage: {
    addListener: (l) => listeners.add(l),
    removeListener: (l) => listeners.delete(l),
  },
});
const storageApi = (listeners) => ({
  local: storage,
  session,
  onChanged: {
    addListener: (l) => listeners.add(l),
    removeListener: (l) => listeners.delete(l),
  },
});
// The inbox page, in a tab, as Firefox describes it to the background.
const pageRuntime = runtime(messageListeners, backgroundListeners, {
  url: `${EXT}inbox.html`,
  tab: { id: 7, windowId: 1 },
});
// Only what a content script has too (runtime messages, storage.local and its changes), and
// storage.session, which the extension page's host (inbox/page-host.ts) reads for itself: the inbox
// must run without the rest (tabs, permissions…), which the background has instead.
const pageBrowser = {
  runtime: {
    ...pageRuntime,
    sendMessage: (m) => {
      if (m?.type === 'badge') badges.push(m.count);
      return pageRuntime.sendMessage(m);
    },
  },
  storage: storageApi(storageListeners),
};
/** Ignore a registration: what the background does on its own (below) is not under test here. */
const inert = { addListener() {}, removeListener() {} };
const backgroundBrowser = {
  runtime: {
    ...runtime(backgroundListeners, messageListeners, { url: `${EXT}background.html` }),
    onInstalled: inert,
    onStartup: inert,
  },
  // Its alarms never fire, and it isn't told of storage changes: the badge poll, which both start,
  // would add requests of its own to the ones the checks below count. tests/unit.mjs covers the
  // poll (pollUnread) and tests/firefox.mjs runs it for real.
  storage: storageApi(new Set()),
  alarms: { get: async () => undefined, create() {}, onAlarm: inert },
  action: { setBadgeText() {}, setBadgeBackgroundColor() {}, setBadgeTextColor() {}, onClicked: inert },
  // The tabs the inbox asks it to open (inbox-relay.ts).
  tabs: {
    create: async (o) => {
      mutations.push(`TAB ${o.url} active=${o.active}`);
    },
    update: async () => {},
  },
  permissions: {
    contains: async ({ origins }) => apiPermission || !origins.includes('https://api.github.com/*'),
  },
};
// The built scripts take `browser` from the global when they load: the background is loaded with
// its own, then the page with the page's.
globalThis.browser = backgroundBrowser;
runInThisContext(readFileSync(`${OUT}/background.js`, 'utf8'), { filename: `${OUT}/background.js` });
globalThis.browser = pageBrowser;

// Load the page script the same way inbox.html does.
const html = readFileSync(`${OUT}/inbox.html`, 'utf8');
const src = html.match(/<script[^>]+src="([^"]+)"/)[1];
await import(pathToFileURL(`${OUT}${src}`).href);

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 20_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await wait(100)) if (fn()) return true;
  return false;
};
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
/**
 * A capital letter comes with Shift, as from a keyboard. Caps Lock is a capital without it:
 * press('E', { shiftKey: false }); with Shift too, the lower-case letter: press('e', { shiftKey: true }).
 */
const press = async (key, { shiftKey = /^[A-Z]$/.test(key) } = {}) => {
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true }));
  await wait(20);
};
const click = async (el) => {
  el.click();
  await wait(20);
};
const step = (name, ok, extra = '') => {
  console.log(`${ok ? '✓' : '✗'} ${name}${extra ? `  (${extra})` : ''}`);
  assert.ok(ok, name);
};
const untilAsync = async (fn, ms = 10_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await wait(100)) if (await fn()) return true;
  return false;
};
/**
 * Every record in the history database, or [] if the background hasn't created it yet. (Opening it
 * here must not create it: an upgrade means it didn't exist, so that is aborted.)
 */
const historyRecords = () =>
  new Promise((resolve) => {
    inspecting = true;
    const req = indexedDB.open('history');
    inspecting = false;
    req.onupgradeneeded = () => req.transaction.abort();
    req.onerror = () => resolve([]);
    req.onsuccess = () => {
      const db = req.result;
      const all = db.transaction('threads').objectStore('threads').getAll();
      all.onsuccess = () => {
        db.close();
        resolve(all.result);
      };
    };
  });
const recordOf = async (id) => (await historyRecords()).find((r) => r.id === id);

await until(() => $('[data-row]'));
const enriched = await until(
  () => $$('[data-row] .text-open, [data-row] .text-merged, [data-row] .text-closed').length,
);

const rows = () => $$('[data-row]');
const rowByTitle = (t) => rows().find((r) => r.textContent.includes(t));
// The seeded opened thread is read but listed: for the expected view, as if it were unread.
const listed = fake?.threads.map((t) => (t === seed?.legacyRead ? { ...t, unread: true } : t));
const exp = fake && {
  ...expectedView(listed, { cap: store.repoCap, showRead, workflow }),
  unread: fake.threads.filter((t) => t.unread).length,
};
const repoCount = $$('section[data-repo]').length;
if (exp) {
  step(
    `fixtures (${scenario}): exact repos and rows`,
    repoCount === exp.repos && rows().length === exp.rows,
    `${repoCount}/${exp.repos} repos, ${rows().length}/${exp.rows} rows`,
  );
  step('title shows the inbox count', document.title === `(${exp.count}) Notifications`, document.title);
} else {
  step('renders groups and rows', rows().length > 0, `${repoCount} repos, ${rows().length} rows`);
  step('title shows unread count', /^\(\d+\) Notifications$|^Notifications$/.test(document.title), document.title);
}
step('enrichment colours state icons', enriched);
if (exp) {
  step('merged PR shows the merged icon', !!rowByTitle('Bump tokio')?.querySelector('.text-merged'));
  step('open issue shows the open icon', !!rowByTitle('Crash on startup')?.querySelector('.text-open'));
  step('author from GraphQL shown', rowByTitle('Bump tokio')?.textContent.includes('user99'));
  const latest = (title) => rowByTitle(title)?.querySelector('[data-latest]')?.textContent;
  step('latest activity: who commented', latest('Crash on startup') === 'alice commented', latest('Crash on startup'));
  step('...a review reads as what it decided', latest('Add retry') === 'carol approved', latest('Add retry'));
  step('...the close that ends a merge reads as merged', latest('Bump tokio') === 'bob merged', latest('Bump tokio'));
  // "Add retry" was opened before its last push and review; "Crash on startup" never was.
  const fresh = (title) => rowByTitle(title)?.querySelector('[data-new]')?.textContent ?? null;
  step('activity since the thread was last opened is counted', fresh('Add retry') === '2 new', fresh('Add retry'));
  step('...not for a thread never opened', fresh('Crash on startup') === null, fresh('Crash on startup'));
  const diff = (title) =>
    rowByTitle(title)?.querySelector('[data-diff]')?.textContent.trim().replace(/\s+/g, ' ') ?? null;
  step('an open pull request shows its size', /^\+1.?204 −8$/.test(diff('Add retry')), diff('Add retry'));
  step('...a merged one and an issue do not', diff('Bump tokio') === null && diff('Crash on startup') === null);
  if (scenario === 'default') {
    step('answered discussion shows as answered', !!rowByTitle('Roadmap for 2027')?.querySelector('.text-open'));
  }
}
if (seed) {
  const { legacyRead, both } = seed;
  step(
    'legacy opened map migrated to per-thread keys',
    !('opened' in store) && store[`opened:${legacyRead.id}`] === t0 - DAY && !('opened:424242' in store),
  );
  step('migration keeps a newer per-thread entry', store[`opened:${both.id}`] === t0 - DAY);
  step('expired opened entry deleted from storage', !('opened:434343' in store));
  step('opened thread GitHub no longer has is forgotten', !('opened:444444' in store));
  step(
    'stored keys whose id is not a thread id are deleted, and nothing was asked for them',
    !('opened:../../user' in store) && !('restored:../../user' in store) && userLookups <= 1,
    `${userLookups} GET /user`,
  );
  const row = $(`[data-row="${legacyRead.id}"]`);
  step('thread from the legacy map is listed, as read', !!row && !row.hasAttribute('data-unread'));
}
if (exp) {
  step(
    'history: every listed thread recorded, under the account',
    await untilAsync(async () => {
      const recs = await historyRecords();
      return recs.length === exp.items && recs.every((r) => r.account === 'octocat');
    }),
    `${(await historyRecords()).length}/${exp.items} records`,
  );
  const tokio = fake.threads.find((t) => t.subject.title.startsWith('Bump tokio'));
  step(
    'history: author and state from enrichment recorded',
    await untilAsync(async () => {
      const r = await recordOf(tokio.id);
      return r?.author === 'user99' && r.state === 'merged' && r.url === 'https://github.com/acme/rocket/pull/99';
    }),
  );
}
step('reason/type chips rendered', $$('.chip').length > 0, `${$$('.chip').length} chips`);

step('first row focused on open', $('[data-focused]') === rows()[0]);
await press('j');
step('j moves focus to the next row', rows().length < 2 || $('[data-focused]') === rows()[1]);
await press('k');

// The peek: p opens it under the focused row, it stays with the focus, Esc closes it.
{
  const peek = () => $('[data-peek]');
  const part = (name) => peek()?.querySelector(`[data-peek-${name}]`)?.textContent.replace(/\s+/g, ' ').trim() ?? null;
  const settled = () => until(() => peek() && peek().dataset.peekStatus !== 'loading', 15_000);
  const requests = apiAuth.length;
  await press('p');
  step(
    'p opens the peek under the focused row',
    $$('[data-peek]').length === 1 && peek().closest('[data-row]') === $('[data-focused]'),
  );
  step('the peek loads', (await settled()) && peek().dataset.peekStatus === 'ready', peek()?.textContent.trim());
  step('...with one request', apiAuth.length === requests + 1, `${apiAuth.length - requests}`);
  if (exp) {
    step('peek: who said what last', /^alice commented · \d+m$/.test(part('latest')), part('latest'));
    step('...and what they said', peek().querySelector('[data-peek-text]').textContent.includes('I can reproduce'));
    const labels = [...peek().querySelectorAll('[data-peek-label]')];
    step('...and its labels', labels.map((l) => l.textContent.trim()).join() === 'bug,needs repro');
    const colors = labels.map((l) => l.firstElementChild.style.backgroundColor);
    step(
      'a label colour is used only if it is six hex digits',
      /d73a4a|215, 58, 74/.test(colors[0]) && colors[1] === '' && !labels[1].outerHTML.includes('evil'),
      colors.join(' | '),
    );
    await press('j');
    step('the peek moves with the focus', $$('[data-peek]').length === 1 && peek().closest('[data-row]') === rows()[1]);
    await settled();
    step(
      'peek on an open pull request: checks and review',
      part('checks') === 'Checks passing' && part('review') === 'Approved',
    );
    step('...its size', /^\+1.?204 −8 in 4 files$/.test(part('diff')), part('diff'));
    step(
      '...what the review said',
      part('latest').startsWith('carol approved') && part('text') === 'Looks good to me.',
    );
    const before = apiAuth.length;
    await press('k');
    step('a peek seen a moment ago is shown at once', peek().dataset.peekStatus === 'ready');
    await wait(300);
    step('...without asking again', apiAuth.length === before);
  }
  const opened = mutations.length;
  await click(peek());
  step('a click inside the peek does not open the thread', mutations.length === opened);
  await press('x');
  await press('Escape');
  step('Esc closes the peek first', !peek() && $$('[data-row][data-selected]').length === 1);
  await press('Escape');
  step('...and the selection next', $$('[data-row][data-selected]').length === 0);
  await click($('[data-focused] button[title^="Peek"]'));
  step("a row's Peek button opens it too", !!peek() && mutations.length === opened);
  await press('p');
  step('p closes it again', !peek());
}

if (workflow === 'done') {
  step('done mode: no mark-read controls', !$('button[title^="Mark read"], button[title*="repo read"]'));
  const unreadBefore = $$('[data-row][data-unread]').length;
  await press('r');
  step('done mode: r does nothing', $$('[data-row][data-unread]').length === unreadBefore && !mutations.length);
}

const firstUnread = workflow === 'read' && $('[data-row][data-unread]');
if (firstUnread) {
  const id = firstUnread.dataset.row;
  await click(firstUnread.querySelector('button[title^="Mark read"]'));
  step('mark read flips row optimistically', !$(`[data-row="${id}"]`).hasAttribute('data-unread'));
  step(
    'mark read sent PATCH',
    mutations.some((m) => m === `PATCH /notifications/threads/${id}`),
  );
}

const moreBtn = $$('button').find((b) => /^Show \d+ more$/.test(b.textContent.trim()));
if (exp) step('repo above the cap offers "show more"', !!moreBtn && exp.hidden > 0, moreBtn?.textContent.trim());
if (moreBtn) {
  const before = rows().length;
  await click(moreBtn);
  step('show more expands group', rows().length > before, `${before} -> ${rows().length}`);
}

await click($('.chip'));
step('chip filters rows', rows().length > 0 && !!$$('button').find((b) => b.textContent.trim() === 'Clear filters'));
await click($$('button').find((b) => b.textContent.trim() === 'Clear filters'));

const filter = $('input[type=search]');
filter.value = 'zzzz-no-such-thing';
filter.dispatchEvent(new Event('input', { bubbles: true }));
await wait(20);
step('text filter can empty the list', rows().length === 0 && /Nothing matches/.test(document.body.textContent));
filter.value = '';
filter.dispatchEvent(new Event('input', { bubbles: true }));
await wait(20);

const openedId = $('[data-focused]')?.dataset.row;
await press('o');
step(
  'o opens focused row in background tab',
  mutations.some((m) => m.startsWith('TAB ') && m.endsWith('active=false')),
);
{
  const row = rows()[0];
  const tabs = () => mutations.filter((m) => m.startsWith('TAB ')).length;
  let before = tabs();
  await click(row.querySelector('time'));
  step('clicking anywhere on a row opens it', tabs() === before + 1 && mutations.at(-1).endsWith('active=true'));
  before = tabs();
  row.querySelector('time').dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true }));
  await wait(20);
  step(
    'middle-clicking a row opens it in the background',
    tabs() === before + 1 && mutations.at(-1).endsWith('active=false'),
  );
  before = tabs();
  await click(row.querySelector('input[type=checkbox]'));
  await click(row.querySelector('input[type=checkbox]'));
  step('row checkbox does not open it', tabs() === before);

  // Enter opens the focused row, unless a button or link has the keyboard focus: then it is theirs.
  await press('Enter');
  step('Enter opens the focused row', tabs() === before + 1 && mutations.at(-1).endsWith('active=true'));
  // With "open in a background tab" on, Enter does what a click does; Shift+Enter goes to the tab.
  await storage.set({ openInBackground: true });
  await wait(50);
  before = tabs();
  await press('Enter');
  step(
    'Enter opens in the background when the settings say so',
    tabs() === before + 1 && mutations.at(-1).endsWith('active=false'),
  );
  await press('Enter', { shiftKey: true });
  step('Shift+Enter goes to the tab anyway', tabs() === before + 2 && mutations.at(-1).endsWith('active=true'));
  await press('o');
  step('o is still the background', tabs() === before + 3 && mutations.at(-1).endsWith('active=false'));
  await storage.set({ openInBackground: false });
  await wait(50);
  before = tabs();
  await press('Enter', { shiftKey: true });
  step(
    'Shift+Enter goes to the tab with the setting off too',
    tabs() === before + 1 && mutations.at(-1).endsWith('active=true'),
  );
  const keyOn = async (el, key) => {
    const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
    el.dispatchEvent(e);
    await wait(20);
    return e;
  };
  const button = $('button[title="Keyboard shortcuts"]');
  before = tabs();
  const onButton = await keyOn(button, 'Enter');
  const onLink = await keyOn(row.querySelector('a'), 'Enter');
  step(
    'Enter on a button or link is left to that control',
    !onButton.defaultPrevented && !onLink.defaultPrevented && tabs() === before,
  );
  const focused = $('[data-focused]');
  const onButtonJ = await keyOn(button, 'j');
  step(
    'other shortcuts still work while a button has focus',
    onButtonJ.defaultPrevented && (rows().length < 2 || $('[data-focused]') !== focused),
  );
  await keyOn(button, 'k');
}
if (workflow === 'done' && openedId) {
  step('done mode: opened row stays listed', !!$(`[data-row="${openedId}"]`));
  step('done mode: opened row remembered', typeof store[`opened:${openedId}`] === 'number' && !('opened' in store));
  step('done mode: opening sends no API call', !mutations.some((m) => /^(PATCH|PUT) /.test(m)));
}
for (let i = rows().length; i > 0; i--) await press('k');
await press('x');
await press('j');
await press('x');
// x on the first two rows (with one row, the second x just toggles it back off).
const want = rows().length >= 2 ? 2 : 0;
step('x selects rows', $$('[data-selected]').length === want, `${want} selected`);
if (!want) await press('x');
const pick = want || 1;
const n = rows().length;
const countBefore = document.title;
await press('e');
step('e marks selection done (rows removed)', rows().length === n - pick && $$('[data-selected]').length === 0);
step('done sent DELETEs', mutations.filter((m) => m.startsWith('DELETE ')).length === pick);
if (fake) {
  const doneIds = mutations.filter((m) => m.startsWith('DELETE ')).map((m) => m.split('/').at(-1));
  step(
    'history: done is stamped on the record',
    await untilAsync(async () => (await Promise.all(doneIds.map(recordOf))).every((r) => r?.doneAt > 0)),
  );
}
if (exp && workflow === 'done') {
  await wait(50);
  step(
    'inbox count drops after done',
    document.title === `(${exp.count - pick}) Notifications`,
    `${countBefore} -> ${document.title}`,
  );
  step('fake GitHub received the done calls', fake.threads.filter((t) => t.unread).length === exp.unread - pick);
}

const refresh = async () => {
  await press('.');
  await until(() => !$('.animate-spin'));
  await wait(20);
};

// The list is asked for conditionally: a refresh with nothing new costs no rate limit (a 304), and
// shows what was there.
if (fake) {
  await refresh();
  const before = { rows: rows().length, ...fake.requests };
  await refresh();
  step(
    'a refresh with nothing changed: GitHub answers 304 and the list stays',
    fake.requests[304] > before[304] && fake.requests[200] === before[200] && rows().length === before.rows,
    `200: ${before[200]} -> ${fake.requests[200]}, 304: ${before[304]} -> ${fake.requests[304]}`,
  );
}

// The poll timer (every 2 min by default). It waits out GitHub's X-Poll-Interval, and a hidden tab
// doesn't poll at all: the background's badge poll tells it when the unread list has changed.
if (fake) {
  const timers = () => [...intervals.values()].filter((t) => t.ms === 2 * 60_000);
  const listRequests = () => fake.requests[200] + fake.requests[304];
  /** Fire the poll timer (or run `act`) and say how many list requests followed. */
  const requestsAfter = async (act = () => timers()[0].fn()) => {
    const before = listRequests();
    act();
    await wait(150);
    await until(() => !$('.animate-spin'));
    return listRequests() - before;
  };
  const show = (state) => Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  step('one poll timer, at the interval from the settings', timers().length === 1, `${timers().length}`);

  await refresh(); // answered with X-Poll-Interval: 60
  step("the poll timer does not ask again within GitHub's X-Poll-Interval", (await requestsAfter()) === 0);
  fake.api.pollInterval = 0;
  await refresh();
  step('...and polls once it is over', (await requestsAfter()) === 1);
  step(
    'the background reporting a change is nothing to a visible tab: it polls itself',
    (await requestsAfter(() => fromBackground({ type: 'unread-changed' }))) === 0,
  );

  show('hidden');
  step('a hidden tab does not poll', (await requestsAfter()) === 0);
  step(
    '...but loads when the background reports that the unread list changed',
    (await requestsAfter(() => fromBackground({ type: 'unread-changed' }))) === 1,
  );
  step(
    '...and at nothing else the background says',
    (await requestsAfter(() => fromBackground({ type: 'something-else' }))) === 0,
  );
  show('visible');
  step('shown again, it polls', (await requestsAfter()) === 1);
  delete document.visibilityState;
  fake.api.pollInterval = 60;
}

const toastTexts = () => $$('[aria-live] > div').map((t) => t.textContent.trim());
const hasToast = (re) => toastTexts().some((t) => re.test(t));

const undoBtn = () => $('[data-undo] button[title^="Undo"]');
/** Put a pending Undo toast away, so the next Undo covers only what follows. */
const dismissUndo = async () => {
  const b = $('[data-undo] button[title="Dismiss"]');
  if (b) await click(b);
};

let goneId = null; // a thread GitHub no longer has (set below)

// Undo after Done: the rows come back at once, are remembered as restored, and stay after a refresh.
if (fake) {
  const doneIds = mutations.filter((m) => m.startsWith('DELETE ')).map((m) => m.split('/').at(-1));
  const before = rows().length;
  step(
    'done offers an Undo toast',
    !!$('[data-undo]') && hasToast(new RegExp(`^Marked ${doneIds.length} notification\\(s\\) done`)),
    toastTexts().join(' | '),
  );
  await press('u');
  step(
    'u puts the rows back at once',
    doneIds.every((id) => $(`[data-row="${id}"]`)) && rows().length === before + doneIds.length && !$('[data-undo]'),
  );
  step(
    '...remembered as restored',
    doneIds.every((id) => typeof store[`restored:${id}`] === 'number'),
  );
  step('...with a toast saying so', await until(() => hasToast(/^Restored \d+ notification\(s\) to the inbox/)));
  await refresh();
  step(
    '...and they stay listed (read) after a refresh',
    doneIds.every((id) => $(`[data-row="${id}"]:not([data-unread])`)),
  );
  step(
    'history: restored, no longer done',
    await untilAsync(async () =>
      (await Promise.all(doneIds.map(recordOf))).every((r) => r.restoredAt > 0 && r.doneAt === undefined),
    ),
  );
  // Done again: back where the test was.
  for (const id of doneIds) await click($(`[data-row="${id}"] button[title^="Done"]`));
  await wait(50);
  step(
    'done again: gone, and forgotten',
    doneIds.every((id) => !$(`[data-row="${id}"]`) && !(`restored:${id}` in store)) && rows().length === before,
  );
  step(
    'one Done after another: a single Undo toast that counts them all',
    $$('[data-undo]').length === 1 && hasToast(new RegExp(`^Marked ${doneIds.length} notification\\(s\\) done`)),
    toastTexts().join(' | '),
  );
  await dismissUndo();
  step('the Undo toast can be dismissed (the threads stay done)', !$('[data-undo]') && rows().length === before);

  // Another tab restores a thread (all this tab sees is storage.onChanged), then marks it done.
  const [other] = doneIds;
  await storage.set({ [`restored:${other}`]: Date.now() });
  step(
    'a thread restored in another tab is listed here too',
    await until(() => !!$(`[data-row="${other}"]:not([data-unread])`)),
  );
  await storage.remove(`restored:${other}`);
  await wait(50);
  step('...and leaves when it is marked done there', !$(`[data-row="${other}"]`) && rows().length === before);

  // A thread GitHub no longer has by the time of the undo comes back and goes again, with a word why.
  goneId = rows()[0].dataset.row;
  await click($(`[data-row="${goneId}"] button[title^="Done"]`));
  fake.threads.splice(
    fake.threads.findIndex((t) => t.id === goneId),
    1,
  );
  await click(undoBtn());
  step(
    'undo of a thread GitHub no longer has: dropped again, and the toast says so',
    (await until(() => hasToast(/GitHub no longer has this notification/))) &&
      !$(`[data-row="${goneId}"]`) &&
      !(`restored:${goneId}` in store),
    toastTexts().join(' | '),
  );
}

// A second inbox tab: all this tab sees of it is storage.onChanged.
if (seed) {
  // The thread the other tab marks done: opened and read, here focused and selected.
  const { id } = seed.legacyRead;
  for (let i = rows().length; i > 0; i--) await press('j');
  await press('x');
  step(
    '(the opened row is last, focused and selected)',
    rows().at(-1).matches(`[data-row="${id}"][data-focused][data-selected]`),
  );
  const before = { rows: rows().length, title: document.title };
  await storage.remove(`opened:${id}`);
  await wait(50);
  step(
    'row marked done in another tab is dropped',
    !$(`[data-row="${id}"]`) && rows().length === before.rows - 1,
    `${before.title} -> ${document.title}`,
  );
  step(
    '...with its selection, and focus moves to a neighbour',
    !$('[data-selected]') && $('[data-focused]') === rows().at(-1),
  );
  await refresh();
  step('...and it stays gone after a refresh', !$(`[data-row="${id}"]`) && rows().length === before.rows - 1);

  // The other tab opens a thread; GitHub marks it read once that page loads.
  const other = byTitle('v2.0.0');
  step('(the row to open elsewhere is unread)', !!$(`[data-row="${other.id}"][data-unread]`));
  await storage.set({ [`opened:${other.id}`]: Date.now() });
  await wait(50);
  step('row opened in another tab shows as read', !!$(`[data-row="${other.id}"]:not([data-unread])`));
  other.unread = false;
  const mine = $('[data-focused]').dataset.row;
  await press('o');
  step(
    '...and is still remembered after this tab opens a row',
    mine !== other.id && store[`opened:${mine}`] >= t0 && `opened:${other.id}` in store,
  );
  await refresh();
  step('...and stays listed (read) after a refresh', !!$(`[data-row="${other.id}"]:not([data-unread])`));
}

// Unsubscribe reports what actually worked.
if (fake) {
  const toasts = (re) => $$('[aria-live] > div').filter((t) => re.test(t.textContent)).length;
  await press('Escape');
  for (let i = rows().length; i > 0; i--) await press('k');
  const [failing, working] = rows().map((r) => r.dataset.row);
  intercept = async (method, url) => {
    if (method === 'PUT' && url.endsWith(`/threads/${failing}/subscription`))
      return new Response('{}', { status: 500 });
  };
  const { warn } = console; // the inbox logs each failed call; expected here
  console.warn = () => {};
  await press('x');
  await press('j');
  await press('x');
  await press('m');
  await wait(50);
  step(
    'unsubscribe with one failure: the failed row is back, the other is gone',
    !!$(`[data-row="${failing}"]`) && !$(`[data-row="${working}"]`),
  );
  step(
    '...and the toasts count each',
    toasts(/Unsubscribed from 1 thread/) === 1 && toasts(/Couldn't unsubscribe from 1 notification/) === 1,
    $$('[aria-live] > div')
      .map((t) => t.textContent.trim())
      .join(' | '),
  );
  await press('Escape');
  for (let i = rows().length; i > 0; i--) await press('k');
  step('(the failing row is focused)', $('[data-focused]')?.dataset.row === failing);
  await press('m');
  await wait(50);
  step(
    'unsubscribe that fails entirely claims no success',
    !!$(`[data-row="${failing}"]`) && toasts(/Unsubscribed from/) === 1 && toasts(/Couldn't unsubscribe/) === 2,
  );
  intercept = null;
  console.warn = warn;

  // Undo after Unsubscribe: subscribed again (PUT ignored:false, not the DELETE that mutes) and back.
  await dismissUndo(); // not the unsubscribes above as well
  await press('Escape');
  const id = $('[data-focused]').dataset.row;
  await press('m');
  await wait(50);
  step('(unsubscribed: row gone, Undo offered)', !$(`[data-row="${id}"]`) && !!$('[data-undo]'));
  await click(undoBtn());
  step(
    'Undo after Unsubscribe resubscribes and puts the row back',
    (await until(() => mutations.includes(`PUT /notifications/threads/${id}/subscription {"ignored":false}`))) &&
      !!$(`[data-row="${id}"]`) &&
      !mutations.some((m) => m.startsWith(`DELETE /notifications/threads/${id}/subscription`)),
  );
}

// The History view: every recorded thread, searchable, and a way back into the inbox.
const historyRows = () => $$('[data-history-row]');
const historyIds = () => historyRows().map((r) => r.dataset.historyRow);
const type = async (el, value) => {
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  await wait(300); // the search waits for a pause in typing
};
const keyOn = async (el, key) => {
  el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  await wait(20);
};
const choose = async (label, value) => {
  const select = $(`[data-history] select[aria-label="${label}"]`);
  select.value = value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
  await wait(50);
};
if (fake) {
  await press('Escape');
  const inboxRows = rows().length;
  const sent = mutations.length;
  await press('h');
  const recs = await historyRecords();
  const newestFirst = [...recs]
    .sort((a, b) => b.lastSeen - a.lastSeen || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
    .map((r) => r.id);
  step(
    'h opens the History view: every recorded thread, most recently seen first',
    (await until(() => historyRows().length > 0)) && rows().length === 0 && historyIds().join() === newestFirst.join(),
    `${historyRows().length} rows, ${recs.length} records`,
  );
  const tokio = historyRows().find((r) => r.textContent.includes('Bump tokio'));
  step(
    'history rows show repo, number, reason, author and status',
    ['acme/rocket', '#99', 'Watching', 'user99'].every((t) => tokio?.textContent.includes(t)) &&
      !!tokio.querySelector('.text-merged') &&
      tokio.querySelector('a').href === 'https://github.com/acme/rocket/pull/99',
    tokio?.textContent.replace(/\s+/g, ' '),
  );
  await press('j');
  await press('j');
  step('j moves the focus in the history', $('[data-history-row][data-focused]') === historyRows()[1]);
  for (const k of ['e', 'E', 'm', 'r', 'R', 'x', '*']) await press(k);
  step('inbox actions do nothing in the History view', mutations.length === sent);
  await press('Enter');
  // One that is still unread in the inbox is marked read as well, as when it is opened there.
  const [openedTab, ...marked] = mutations.slice(sent);
  const openedId = historyRows()[1].dataset.historyRow;
  step(
    'Enter opens the focused thread',
    openedTab?.startsWith(`TAB ${historyRows()[1].querySelector('a').href}`) &&
      openedTab.endsWith('active=true') &&
      (!marked.length || marked.join() === `PATCH /notifications/threads/${openedId}`),
    mutations.slice(sent).join(', '),
  );

  const search = $('[data-history] input[type=search]');
  await press('/');
  step('/ focuses the history search', document.activeElement === search);
  search.blur();
  await type(search, 'TOKIO');
  step('search: title', historyIds().join() === tokio.dataset.historyRow);
  await type(search, 'user99 rocket');
  step('search: author and repo, every word', historyIds().join() === tokio.dataset.historyRow);
  await type(search, '#101');
  step('search: #number', historyRows().length === 1 && historyRows()[0].textContent.includes('Crash on startup'));
  await type(search, 'zzzz-nothing');
  step(
    'search: nothing matches',
    !historyRows().length && /Nothing in the history matches/.test($('[data-history]').textContent),
  );
  await type(search, '');

  // Repo picker: a combobox with autocomplete over the repos in the history.
  const combo = $('[data-history] input[role=combobox]');
  const options = () => $$('[role=listbox] [role=option]').map((o) => o.textContent.trim());
  combo.focus();
  await type(combo, 'o');
  step(
    'repo picker suggests the matching repos',
    combo.getAttribute('aria-expanded') === 'true' &&
      [...options()].sort().join() === 'acme/docs,acme/rocket,octo/tiny',
    options().join(),
  );
  await type(combo, 'tin');
  await keyOn(combo, 'Enter');
  const onlyRepo = (repo) => historyRows().length > 0 && historyRows().every((r) => r.textContent.includes(repo));
  step(
    'typing and Enter picks a repo: a chip, and only its threads',
    !!$('button[aria-label="Remove octo/tiny"]') && onlyRepo('octo/tiny') && combo.value === '',
  );
  await keyOn(combo, 'ArrowDown');
  await keyOn(combo, 'ArrowDown');
  const second = options()[1];
  step(
    'arrow keys move through the options (aria-activedescendant follows)',
    $(`#${CSS.escape(combo.getAttribute('aria-activedescendant'))}`)?.textContent.trim() === second &&
      !options().includes('octo/tiny'),
    second,
  );
  $$('[role=option]')
    .find((o) => o.textContent.trim() === 'acme/docs')
    .dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  await wait(50);
  step(
    'clicking an option picks it too',
    !!$('button[aria-label="Remove acme/docs"]') &&
      historyRows().every((r) => /octo\/tiny|acme\/docs/.test(r.textContent)) &&
      historyRows().some((r) => r.textContent.includes('acme/docs')),
  );
  await keyOn(combo, 'Backspace');
  step(
    'Backspace in the empty box removes the last chip',
    !$('button[aria-label="Remove acme/docs"]') && onlyRepo('octo/tiny'),
  );
  await click($('button[aria-label="Remove octo/tiny"]'));
  step('removing the last chip shows every repo again', historyRows().length === recs.length);
  await keyOn(combo, 'Escape');
  combo.blur();

  // Status filter, then the row actions.
  await choose('Status', 'done');
  const doneRows = historyRows();
  step(
    'status filter: done',
    doneRows.length > 0 && doneRows.every((r) => r.dataset.disposition === 'done'),
    `${doneRows.length} done`,
  );
  const back = doneRows[0].dataset.historyRow;
  await click(doneRows[0].querySelector('button[title^="List it in the inbox"]'));
  step(
    'Restore to inbox: listed again and remembered',
    (await until(() => hasToast(/^Restored to the inbox/))) && typeof store[`restored:${back}`] === 'number',
  );
  await choose('Status', 'inbox');
  step('...and the history shows it as in the inbox', historyIds().includes(back));
  await choose('Status', 'unsubscribed');
  const unsub = historyRows()[0];
  step('status filter: unsubscribed, with a Resubscribe button', !!unsub?.querySelector('button[title^="Subscribe"]'));
  await click(unsub.querySelector('button[title^="Subscribe"]'));
  step(
    'Resubscribe sends PUT ignored:false',
    await until(() =>
      mutations.includes(`PUT /notifications/threads/${unsub.dataset.historyRow}/subscription {"ignored":false}`),
    ),
  );
  step('...and the row is no longer unsubscribed', await until(() => !historyIds().includes(unsub.dataset.historyRow)));
  await choose('Status', 'all');
  await choose('Last seen', '7');
  step('date range: last 7 days', historyRows().length === recs.length);
  await choose('Last seen', '0');
  await click($(`[data-history-row="${goneId}"] button[title^="List it in the inbox"]`));
  step(
    'restoring a thread GitHub no longer has says so, and keeps the history row',
    (await until(() => hasToast(/GitHub no longer has this notification/))) &&
      !!$(`[data-history-row="${goneId}"]`) &&
      !(`restored:${goneId}` in store),
  );

  await press('h');
  step(
    'h goes back to the inbox, with the restored thread listed',
    !$('[data-history]') && rows().length === inboxRows + 1 && !!$(`[data-row="${back}"]`),
  );
  await click($(`[data-row="${back}"] button[title^="Done"]`)); // back to how it was
  await until(() => !(`restored:${back}` in store));
}

const groupRead = $$('button[title^="Mark everything in this repo read"]').find((b) => !b.disabled);
if (groupRead) {
  await click(groupRead);
  step(
    'repo mark-read sent a request',
    mutations.some((m) => /^(PUT \/repos\/|PATCH )/.test(m)),
  );
}

if (!showRead) step('badge updates pushed', badges.length > 0, `last=${badges.at(-1)}`);

// Settings changed while a load is in flight: the list request is held open, the setting changed,
// then the request released. What that request brings back answers the old settings and must not
// be shown; one follow-up load under the new settings must be.
if (fake) {
  const lists = []; // every list request: "<Authorization> <query>"
  let gate = null;
  intercept = async (method, url, opts) => {
    const mine = opts.headers.Authorization === `Bearer ${token}`;
    if (method === 'GET' && new URL(url).pathname === '/notifications') {
      lists.push(`${opts.headers.Authorization} ${new URL(url).search}`);
      const held = gate;
      gate = null;
      await held?.promise;
      if (!mine) return new Response('[]'); // another account: an empty inbox
    } else if (!mine) return new Response('{"message":"Not Found"}', { status: 404 });
  };
  const idle = async () => {
    await until(() => !$('.animate-spin'));
    await wait(50);
  };
  /** Start a refresh and hold its list request open; resolves to the function that releases it. */
  const hold = async () => {
    await idle();
    const sent = lists.length;
    gate = Promise.withResolvers();
    const { resolve } = gate;
    await press('.');
    await until(() => lists.length > sent);
    return resolve;
  };
  const text = () => document.body.textContent;

  if (workflow === 'read') {
    const want = !store.showRead;
    const box = $$('label')
      .find((l) => l.textContent.includes('Show read'))
      .querySelector('input');
    const release = await hold();
    const sent = lists.length;
    await press('.'); // more refreshes while it is in flight: together with the setting, one follow-up
    await press('.');
    box.checked = want;
    box.dispatchEvent(new Event('change', { bubbles: true }));
    await wait(50);
    release();
    await idle();
    step(
      '"Show read" toggled during a load: the list follows the setting',
      store.showRead === want && !!rowByTitle('Support ARM64') === want,
    );
    step(
      '...after exactly one follow-up load',
      lists.length === sent + 1 && lists.at(-1).includes(`all=${want}`),
      lists.slice(sent - 1).join(', '),
    );
  }

  await refresh();
  const before = rows().length;
  let release = await hold();
  await setCredentials({ token: '' });
  await wait(50);
  release();
  await idle();
  step(
    'token removed during a load: the list stays empty, with the notice',
    before > 0 && rows().length === 0 && text().includes('Not connected to GitHub'),
    `${before} -> ${rows().length} rows`,
  );
  step('...and the header is not left "Loading…"', !$('header').textContent.includes('Loading'));
  await setCredentials({ token });
  step('token back: the notifications are too', await until(() => rows().length === before));

  release = await hold();
  await setCredentials({ token: 'other-token' });
  await wait(50);
  release();
  await idle();
  step(
    "token switched during a load: the previous account's notifications are not shown",
    rows().length === 0 && text().includes('All caught up') && lists.at(-1).startsWith('Bearer other-token'),
    `${rows().length} rows, last list request: ${lists.at(-1)}`,
  );
  await setCredentials({ token });
  step('token switched back: notifications return', await until(() => rows().length > 0));

  // The load bar: only for a load somebody waits for, and only once it has taken a while.
  const bar = () => $('[data-load-bar]');
  let barSeen = false;
  const watcher = new MutationObserver(() => {
    barSeen ||= !!bar();
  });
  await until(() => !$('.animate-spin') && !bar());
  watcher.observe(document.body, { childList: true, subtree: true });
  await refresh();
  await idle();
  await wait(500);
  step('a quick refresh shows no load bar', !barSeen);
  watcher.disconnect();

  release = await hold();
  step('a slow one does not show it at once', !bar());
  step(
    '...but after a moment, with no value before the first page has come',
    (await until(() => bar(), 2000)) &&
      !bar().hasAttribute('aria-valuenow') &&
      !!bar().querySelector('.load-bar-moving'),
  );
  release();
  step('...and it goes when the load is done', await until(() => !bar(), 3000));

  await idle();
  const sentBefore = lists.length;
  gate = Promise.withResolvers();
  const poll = gate;
  fromBackground({ type: 'inbox-focused' });
  await until(() => lists.length > sentBefore);
  await wait(600);
  step('an automatic refresh shows none, however slow', !!$('.animate-spin') && !bar());
  await press('.');
  step('...until you ask for one meanwhile', await until(() => bar(), 2000));
  poll.resolve();
  await until(() => !$('.animate-spin') && !bar());

  // A first load: the empty page says how far it is. One kept thread's request is held open.
  await setCredentials({ token: '' });
  await until(() => !rows().length);
  const lists304 = intercept;
  const slow = Promise.withResolvers();
  const extra = fake.threads.find((t) => !t.unread && !t.done) ?? fake.threads.find((t) => !t.done);
  await storage.set({ [`restored:${extra.id}`]: Date.now() });
  intercept = async (method, url, opts) => {
    if (new URL(url).pathname === `/notifications/threads/${extra.id}`) await slow.promise;
    return lists304(method, url, opts);
  };
  await setCredentials({ token });
  step(
    'a slow first load says how far it is',
    await until(() => /Loading… \d+ of \d+/.test($('main').textContent) && bar()?.hasAttribute('aria-valuenow'), 3000),
    $('main').textContent.trim(),
  );
  slow.resolve();
  step('...and lists the notifications', await until(() => rows().length > 0 && !bar()));
  await storage.remove(`restored:${extra.id}`);
  await idle();
  intercept = null;
}

// GitHub can't be reached or answers with an error. The notice says so and stays (no toast that goes
// after a few seconds and comes back with every poll); rows already listed stay, said to be from the
// last refresh that worked. Try again loads in full.
if (fake) {
  const notice = () => $('[data-notice]')?.textContent.replace(/\s+/g, ' ').trim() ?? '';
  const tryAgain = () => $$('[data-notice] button').find((b) => /^Try(ing)? again/.test(b.textContent.trim()));
  const githubLink = () => $('[data-notice] a[href="https://github.com/notifications?native=1"]');
  /** Every error toast raised from here on. */
  const raised = [];
  const watcher = new MutationObserver((changes) => {
    for (const c of changes)
      for (const n of c.addedNodes) if (n.matches?.('.bg-danger-bg')) raised.push(n.textContent.trim());
  });
  watcher.observe($('[aria-live]'), { childList: true });
  const status = () => $('header .text-xs')?.textContent.trim();
  const idle = async () => {
    await until(() => !$('.animate-spin'));
    await wait(50);
  };
  /** Set: how the list request is answered instead (may throw, as fetch does when nothing came back). */
  let fail = null;
  let failures = 0;
  intercept = async (method, url) => {
    if (fail && method === 'GET' && new URL(url).pathname === '/notifications') {
      failures++;
      return fail();
    }
  };
  const http500 = () => new Response('{"message":"Server Error"}', { status: 500 });
  const offline = () => {
    throw new TypeError('NetworkError when attempting to fetch resource.');
  };
  const { error } = console; // the inbox logs each failed load; expected here
  console.error = () => {};

  fake.api.pollInterval = 0; // so the poll timer below asks every time it fires
  await refresh();
  await idle();
  const before = rows().length;
  fail = http500;
  await refresh();
  await idle();
  step(
    'a refresh fails (500): the rows stay, and the notice says so and how old they are',
    rows().length === before &&
      notice().startsWith(
        "Couldn't refresh the list: 500 Server Error. What's listed is from the last successful refresh, at",
      ),
    notice(),
  );
  step("...with Try again and a link to GitHub's own page", !!tryAgain() && !!githubLink());
  step(
    '...no error toast, and the header says the same',
    raised.length === 0 && status() === "Couldn't refresh",
    status(),
  );

  // Polls that fail too: no toast each time, and the notice stays the same element throughout.
  const box = $('[data-notice]');
  const timer = [...intervals.values()].find((t) => t.ms === 2 * 60_000);
  const sent = failures;
  for (let i = 0; i < 3; i++) {
    timer.fn();
    await wait(50);
    await idle();
  }
  step(
    'failing polls raise no toasts, and the notice stays put',
    failures === sent + 3 && raised.length === 0 && $('[data-notice]') === box,
    `${failures - sent} polls`,
  );

  // Try again that fails again: says it is trying, and the notice doesn't go away meanwhile.
  const gate = Promise.withResolvers();
  fail = async () => {
    await gate.promise;
    return http500();
  };
  await click(tryAgain());
  const trying = tryAgain()?.textContent.trim() === 'Trying again…' && !!$('.animate-spin');
  const stayed = $('[data-notice]') === box && notice().startsWith("Couldn't refresh");
  gate.resolve();
  await idle();
  step(
    'Try again failing again: "Trying again…" while it runs, the notice never goes',
    trying && stayed && $('[data-notice]') === box && tryAgain()?.textContent.trim() === 'Try again',
  );

  // Nothing came back at all: offline, or the host permission for api.github.com was revoked.
  fail = offline;
  await refresh();
  await idle();
  step(
    "no answer at all: the browser's message",
    notice().startsWith(
      "Couldn't refresh the list: NetworkError when attempting to fetch resource. What's listed is from",
    ),
    notice(),
  );
  apiPermission = false;
  await refresh();
  await idle();
  step(
    '...and without the api.github.com permission: that, with the way to the settings to grant it',
    notice().startsWith(
      "Couldn't refresh the list: the extension is not allowed to access api.github.com. Open settings to grant access. What's listed is from",
    ) &&
      !!$$('[data-notice] button').find((b) => b.textContent.trim() === 'Open settings') &&
      !!tryAgain() &&
      rows().length === before,
    notice(),
  );
  apiPermission = true;

  // A pasted token GitHub rejects: the 401 notice, as before (no Try again: the token is the problem).
  fail = () => new Response('{"message":"Bad credentials"}', { status: 401 });
  await refresh();
  await idle();
  step(
    'a token GitHub rejects (401): the "check settings" notice',
    notice() === 'GitHub rejected the token (401). Check settings.' && !tryAgain() && rows().length === before,
    notice(),
  );

  fail = null;
  await refresh();
  await idle();
  step(
    'GitHub answers again: the notice is gone, and the header says when the list is from',
    !$('[data-notice]') && rows().length === before && status().startsWith('Updated'),
    notice() || status(),
  );

  // The first load fails: no list to fall back on, and nothing but the notice to say what happened.
  // (Signing out and back in makes the next load a first one: the list belongs to the account.)
  fail = http500;
  await setCredentials({ token: '' });
  await until(() => notice().startsWith('Not connected'));
  await setCredentials({ token });
  step(
    'the first load fails: the notice says the notifications could not be loaded',
    (await until(() => notice().startsWith("Couldn't load your notifications: 500 Server Error."))) &&
      !notice().includes("What's listed") &&
      rows().length === 0 &&
      !!tryAgain() &&
      !!githubLink(),
    notice(),
  );
  await idle();
  step(
    '...and nothing claims the inbox is empty; the header agrees',
    !$('main').textContent.includes('All caught up') && status() === "Couldn't load",
    status(),
  );
  await wait(1000);
  step('...the notice stays, and no error toast came instead', !!tryAgain() && raised.length === 0);
  fail = null;
  await click(tryAgain());
  step(
    'Try again with GitHub answering: the list loads, the notice is gone, the top row focused',
    (await until(() => rows().length === before)) && !$('[data-notice]') && rows()[0].hasAttribute('data-focused'),
    `${rows().length}/${before} rows`,
  );
  await idle();
  watcher.disconnect();
  console.error = error;
  fake.api.pollInterval = 60;
  intercept = null;
}

// Done workflow: GitHub fails to answer for one thread that was opened and not marked done yet.
if (fake && workflow === 'done') {
  const idle = async () => {
    await until(() => !$('.animate-spin'));
    await wait(50);
  };
  const refresh = async () => {
    await press('.');
    await idle();
  };
  const notice = () => $('[data-notice]')?.textContent.replace(/\s+/g, ' ').trim() ?? '';
  const t = fake.threads.find((x) => x.id === rows()[0].dataset.row); // one that is not behind "show more"
  t.unread = false;
  await storage.set({ [`opened:${t.id}`]: Date.now() });
  const row = () => $(`[data-row="${t.id}"]`);
  await until(() => row()?.matches(':not([data-unread])')); // the page has heard of it
  await refresh();
  step('(an opened thread is listed)', !!row());
  const before = rows().length;
  let failAll = false;
  intercept = async (method, url) => {
    const path = url.replace('https://api.github.com', '');
    if (method === 'GET' && (path === `/notifications/threads/${t.id}` || (failAll && path.includes('all=true')))) {
      return new Response('{"message":"Bad Gateway"}', { status: 502 });
    }
  };
  const { warn } = console; // each failed request is logged; expected here
  console.warn = () => {};
  await refresh();
  step(
    'a refresh that fails for one opened thread (502) keeps its row',
    !!row() && rows().length === before && !notice(),
  );

  // Signing out and back in starts with an empty list, as a new inbox does.
  const reopen = async () => {
    await setCredentials({ token: '' });
    await until(() => notice().startsWith('Not connected'));
    await setCredentials({ token });
    await until(() => rows().length);
    await idle();
  };
  await reopen();
  step('a new inbox lists it too, from the list of all notifications', !!row() && !notice(), notice());
  failAll = true;
  await reopen();
  step(
    '...and if that fails as well, says one is missing, and still remembers it',
    !row() && notice().startsWith("Couldn't load 1 notification(s)") && `opened:${t.id}` in store,
    notice(),
  );
  intercept = null;
  console.warn = warn;
  await click($$('[data-notice] button').find((b) => b.textContent.trim() === 'Try again'));
  await idle();
  step('Try again with GitHub answering: it is back, and the notice is gone', !!row() && !notice(), notice());
}

// Signed in with GitHub instead of a pasted token: an expiring access token that is renewed (with
// a single-use refresh token) when it runs out, without the list starting over.
if (fake) {
  const text = () => document.body.textContent;
  const idle = async () => {
    await until(() => !$('.animate-spin'));
    await wait(50);
  };
  // A finished sign-in, as the settings page stores it (the sign-in itself is tested in Firefox).
  const login = (path, form) =>
    JSON.parse(fake.handle('POST', `https://github.com${path}`, new URLSearchParams(form).toString()).body);
  const device = login('/login/device/code', { client_id: 'smoke', scope: 'notifications repo offline_access' });
  fake.auth.approve(device.user_code);
  const tokens = login('/login/oauth/access_token', {
    client_id: 'smoke',
    device_code: device.device_code,
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
  });
  const at = Date.now();
  const oauth = {
    login: 'oauth-octocat', // what /user said at sign-in; distinct from the pasted token's account
    scopes: ['notifications', 'repo'],
    accessToken: tokens.access_token,
    obtainedAt: at,
    expiresAt: at + tokens.expires_in * 1000,
    refreshToken: tokens.refresh_token,
    refreshExpiresAt: at + tokens.refresh_token_expires_in * 1000,
  };
  const bearer = () => `Bearer ${creds.oauth?.accessToken}`;
  const signedInRecords = async () => (await historyRecords()).filter((r) => r.account === oauth.login);
  const lookupsBefore = userLookups;
  await idle();
  await setCredentials({ token: '', oauth });
  await until(() => rows().length > 0 && apiAuth.at(-1) === bearer());
  await idle();
  step(
    'signed in with GitHub: the inbox loads with the access token',
    rows().length > 0 && apiAuth.at(-1) === `Bearer ${tokens.access_token}`,
  );
  step(
    "...and the history files what it lists under the sign-in's login, without asking GitHub who that is",
    (await untilAsync(async () => (await signedInRecords()).length >= rows().length)) && userLookups === lookupsBefore,
    `${(await signedInRecords()).length} records, ${userLookups - lookupsBefore} /user request(s)`,
  );

  // GitHub ended the access token early (8 hours passed while the machine slept, say): the 401
  // renews it, and the request goes again with the new one.
  for (let i = rows().length; i > 0; i--) await press('k');
  await press('x');
  const keep = { row: rows()[0], count: rows().length };
  const sent = apiAuth.length;
  let refreshes = fake.auth.refreshes;
  fake.auth.expireAccessTokens();
  await refresh();
  await idle();
  step(
    'access token rejected (401): renewed once, the request retried with the new token',
    fake.auth.refreshes === refreshes + 1 &&
      creds.oauth.accessToken !== tokens.access_token &&
      creds.oauth.refreshToken !== tokens.refresh_token &&
      apiAuth.slice(sent).includes(bearer()),
    `${fake.auth.refreshes - refreshes} refresh(es)`,
  );
  step(
    '...and the list is not reset: same rows, selection kept',
    rows()[0] === keep.row && rows().length === keep.count && keep.row.hasAttribute('data-selected'),
  );
  await press('Escape');
  {
    const count = (await signedInRecords()).length;
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'h', bubbles: true }));
    await wait(0); // rendered, but the background has not answered yet
    step(
      "the History view doesn't show the pasted token's records while it reads the sign-in's",
      !$('[data-history-count]') || $('[data-history-count]').textContent.includes(`for ${oauth.login}`),
      `${historyRows().length} rows at first`,
    );
    step(
      "after the renewal: still the same account's history, and still no /user request",
      (await until(() => historyRows().length > 0)) &&
        historyRows().length === count &&
        $('[data-history]').textContent.includes(`for ${oauth.login}`) &&
        userLookups === lookupsBefore,
      `${historyRows().length} rows of ${count}`,
    );
    await press('h');
    await until(() => rows().length > 0);
  }

  // Done, then Undo, on the sign-in's token.
  {
    await idle();
    for (let i = rows().length; i > 0; i--) await press('k');
    const id = $('[data-focused]').dataset.row;
    const from = apiAuth.length;
    await press('e');
    await until(() => !!$('[data-undo]'));
    await press('u');
    await until(() => hasToast(/^Restored \d+ notification\(s\) to the inbox/));
    step(
      'signed in: Done then Undo puts the row back, every request with the access token',
      !!$(`[data-row="${id}"]`) &&
        mutations.includes(`DELETE /notifications/threads/${id}`) &&
        apiAuth.slice(from).length > 0 &&
        apiAuth.slice(from).every((a) => a === bearer()),
    );
  }

  // Close to expiry by the local clock: renewed before the request goes out, not after a 401.
  refreshes = fake.auth.refreshes;
  await idle();
  const firstRow = rows()[0];
  const before = creds.oauth.accessToken;
  await setCredentials({ oauth: { ...creds.oauth, expiresAt: Date.now() - 1 } });
  await wait(50);
  const from = apiAuth.length;
  await refresh();
  await idle();
  step(
    'access token about to expire: renewed first, the old one never sent again',
    fake.auth.refreshes === refreshes + 1 &&
      creds.oauth.accessToken !== before &&
      !apiAuth.slice(from).includes(`Bearer ${before}`) &&
      rows()[0] === firstRow,
  );

  // The refresh token is refused (revoked on GitHub, or six months unused): sign in again.
  const pushed = badges.length;
  fake.auth.revoke();
  await refresh();
  await idle();
  step(
    'refresh token rejected: the "sign in again" notice',
    text().includes('Your GitHub sign-in has expired or was revoked') &&
      !!$$('button').find((b) => b.textContent.trim() === 'Sign in again'),
  );
  step(
    '...the sign-in is marked invalid and its tokens are gone',
    creds.oauth.invalid === true && creds.oauth.accessToken === '' && creds.oauth.refreshToken === null,
  );
  step('...and no count overwrites the "!" badge', badges.length === pushed);
  refreshes = fake.auth.refreshes;
  await refresh();
  step('...with no further refresh attempts', fake.auth.refreshes === refreshes);

  // Signed out: no credential left; a pasted token brings the list back.
  await setCredentials({ oauth: null });
  await idle();
  step('signed out: the not-connected notice', rows().length === 0 && text().includes('Not connected to GitHub'));
  await setCredentials({ token });
  step(
    'a personal access token works again after that',
    (await until(() => rows().length > 0)) && apiAuth.at(-1) === `Bearer ${token}`,
  );
}

// Last, because it empties the inbox: Shift+A marks everything listed done, and the one Undo toast
// collects it together with what was done just before.
if (fake) {
  await dismissUndo();
  await until(() => !$('.animate-spin'));
  await press('Escape');
  const before = rows().length;
  const [a, b] = rows().map((r) => r.dataset.row);
  const from = mutations.length;
  await click($(`[data-row="${a}"] button[title^="Unsubscribe"]`));
  await until(() => hasToast(/^Unsubscribed from 1 thread\(s\)/));
  // (One configuration has only two threads left here: then A below is the Done that follows.)
  if (before > 2) {
    await click($(`[data-row="${b}"] button[title^="Done"]`));
    step(
      'Done after Unsubscribe: still one Undo toast, naming both',
      (await until(() => hasToast(/^Marked 1 notification\(s\) done, unsubscribed from 1 thread\(s\)/))) &&
        $$('[data-undo]').length === 1,
      toastTexts().join(' | '),
    );
  }
  // At or below the threshold (this inbox lists far fewer than 25 here), A asks nothing.
  await press('A');
  step('A with few threads listed does not ask first', !$('dialog[data-confirm][open]'));
  const markedDone = () => mutations.slice(from).filter((m) => /^DELETE \/notifications\/threads\/\d+$/.test(m)).length;
  step(
    'A marks everything listed done',
    (await until(() => rows().length === 0 && hasToast(/^Marked \d+ notification\(s\) done, unsubscribed from 1/))) &&
      markedDone() >= before &&
      hasToast(new RegExp(`^Marked ${markedDone() - 1} notification\\(s\\) done, unsubscribed from 1 thread\\(s\\)`)) &&
      $$('[data-undo]').length === 1,
    `${before} rows shown, ${markedDone()} requests; ${toastTexts().join(' | ')}`,
  );
  step('(nothing listed: no row is focused)', !$('[data-focused]'));
  await press('u');
  const resubscribed = () => mutations.slice(from).filter((m) => m.endsWith('/subscription {"ignored":false}'));
  step(
    'u takes all of it back: every row again, and only the unsubscribed thread is subscribed to again',
    (await until(() => rows().length === before && resubscribed().length === 1)) &&
      resubscribed()[0] === `PUT /notifications/threads/${a}/subscription {"ignored":false}` &&
      !$('[data-undo]'),
    `${rows().length} rows; ${resubscribed().join(' | ')}`,
  );
  step('rows put back into an empty list: the top one is focused', $('[data-focused]') === rows()[0]);
}

// Done while a refresh runs. The DELETEs are held open: a refresh meanwhile must not list the rows
// again, nor may one whose list GitHub answered before it had the DELETE; a Done that fails still
// comes back. The header counts what is still being sent, and closing the page asks first.
if (fake) {
  await until(() => !$('.animate-spin'));
  await dismissUndo();
  // Threads of their own, unread and newest (so listed at the top), leaving the others as they are.
  const template = fake.threads.find((t) => t.subject.type === 'Issue');
  const fresh = ['a', 'b', 'c', 'd', 'e', 'f'].map((k, i) => {
    const id = String(9001 + i);
    const t = {
      ...structuredClone(template),
      id,
      unread: true,
      done: false,
      updated_at: new Date(Date.now() + i).toISOString(),
      last_read_at: null,
      url: `https://api.github.com/notifications/threads/${id}`,
      subscription_url: `https://api.github.com/notifications/threads/${id}/subscription`,
    };
    t.subject.title = `Pending ${k}`;
    fake.threads.push(t);
    return id;
  });
  const [a, b, c, d, e, f] = fresh;
  const row = (id) => $(`[data-row="${id}"]`);
  const doneBtn = (id) => row(id).querySelector('button[title^="Done"]');
  const saving = () => $('[data-saving]')?.textContent.trim() ?? null;
  const unloadAsks = () => {
    const ev = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(ev);
    return ev.defaultPrevented;
  };
  /** DELETEs of these threads wait for their entry in `held` to be called (with a Response, or none: GitHub's). */
  const holding = new Set();
  const held = new Map();
  /** Set: the next list is answered as GitHub has it now, but only once this resolves. */
  let staleList = null;
  let listAsked = false;
  intercept = async (method, url, opts) => {
    const id = url.match(/\/notifications\/threads\/(\d+)$/)?.[1];
    if (method === 'DELETE' && holding.delete(id)) {
      const gate = Promise.withResolvers();
      held.set(id, gate.resolve);
      return gate.promise;
    }
    if (method === 'GET' && new URL(url).pathname === '/notifications' && staleList) {
      const gate = staleList;
      staleList = null;
      const r = fake.handle(method, url, null, opts.headers);
      listAsked = true;
      await gate.promise;
      return new Response(r.body, { status: r.status, headers: r.headers });
    }
  };

  await refresh();
  step(
    '(threads of its own listed, unread)',
    fresh.every((id) => row(id)?.hasAttribute('data-unread')),
  );
  step('nothing being sent: no "Saving", and closing does not ask', saving() === null && !unloadAsks());

  holding.add(a).add(b);
  await click(doneBtn(a));
  await click(doneBtn(b));
  await until(() => held.size === 2);
  step(
    'Done with its DELETEs out: rows gone, the header says "Saving 2…"',
    !row(a) && !row(b) && saving() === 'Saving 2…',
    saving(),
  );
  step('...and closing the page asks first', unloadAsks());
  await refresh();
  step(
    'a refresh meanwhile does not bring the rows back',
    !row(a) && !row(b) && !!$('header').textContent.includes('Updated'),
  );
  held.get(a)();
  step('...the count goes down as each is answered', await until(() => saving() === 'Saving 1…'), saving());
  held.get(b)();
  step(
    'all answered: no "Saving", closing does not ask, and the rows stay gone',
    (await until(() => saving() === null)) && !unloadAsks() && !row(a) && !row(b),
  );
  await refresh();
  step('...also after the next refresh', !row(a) && !row(b) && fake.threads.find((t) => t.id === a).done);

  // GitHub answers a list it put together before the DELETE arrived (its list lags behind).
  holding.add(c);
  await click(doneBtn(c));
  await until(() => held.has(c));
  staleList = Promise.withResolvers();
  const releaseList = staleList.resolve;
  await press('.');
  await until(() => listAsked);
  held.get(c)();
  await until(() => saving() === null);
  releaseList();
  await until(() => !$('.animate-spin'));
  await wait(20);
  step('a list asked for before the DELETE was answered does not bring the row back', !row(c));

  // A Done that fails, with a refresh while it is out.
  holding.add(d);
  await click(doneBtn(d));
  await until(() => held.has(d));
  await refresh();
  step('(failing Done: the refresh leaves the row out while the DELETE is out)', !row(d));
  const { warn } = console; // the inbox logs the failed call; expected here
  console.warn = () => {};
  held.get(d)(new Response('{}', { status: 500 }));
  step(
    'a Done that fails comes back, after a refresh too, with an error',
    (await until(() => !!row(d))) && hasToast(/^Couldn't mark done 1 notification/) && saving() === null,
    toastTexts().join(' | '),
  );
  console.warn = warn;
  await refresh();
  step('...and stays listed', !!row(d));

  // Undo after a refresh that ran while the DELETE was out.
  await dismissUndo();
  holding.add(e);
  await click(doneBtn(e));
  await until(() => held.has(e));
  await refresh();
  held.get(e)();
  await until(() => !!$('[data-undo]') && saving() === null);
  await press('u');
  step('Undo after a refresh meanwhile: the row is back', !!row(e));
  await refresh();
  step('...and stays listed after the next refresh', !!row(e) && `restored:${e}` in store);

  // Another tab restores a thread while this tab's Done of it is out: the restore wins.
  holding.add(f);
  await click(doneBtn(f));
  await until(() => held.has(f));
  await storage.set({ [`restored:${f}`]: Date.now() });
  step('restored in another tab while the Done is out: listed again', await until(() => !!row(f)));
  held.get(f)();
  await until(() => saving() === null);
  await wait(50);
  await refresh();
  step('...and still listed, and remembered, once the Done is answered', !!row(f) && `restored:${f}` in store);
  intercept = null;
}

// The selection and Caps Lock, on 30 threads of its own: enough for A to ask before marking done.
if (fake) {
  await until(() => !$('.animate-spin'));
  await dismissUndo();
  await press('Escape');
  const template = fake.threads.find((t) => t.subject.type === 'Issue');
  const bulk = Array.from({ length: 30 }, (_, i) => {
    const id = String(9101 + i);
    const t = {
      ...structuredClone(template),
      id,
      unread: true,
      done: false,
      updated_at: new Date(Date.now() + 1000 + i).toISOString(),
      last_read_at: null,
      url: `https://api.github.com/notifications/threads/${id}`,
      subscription_url: `https://api.github.com/notifications/threads/${id}/subscription`,
    };
    t.subject.title = `Bulk ${i < 10 ? 'kiwi' : 'plum'} ${i}`;
    fake.threads.push(t);
    return id;
  });
  const isBulk = new Set(bulk);
  const row = (id) => $(`[data-row="${id}"]`);
  await refresh();
  step('(30 threads of its own listed)', !!row(bulk[29]));
  const focused = () => $('[data-focused]')?.dataset.row;
  const sent = (re) => mutations.filter((m) => re.test(m));
  const deletes = () => sent(/^DELETE \/notifications\/threads\/\d+$/);
  const toTop = async () => {
    for (let i = rows().length; i > 0; i--) await press('k');
  };
  const setFilter = async (value) => {
    const input = $('input[type=search]');
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await wait(50);
  };
  const bulkLabel = () =>
    $$('label')
      .find((l) => /selected|Select all/.test(l.textContent))
      ?.textContent.trim();

  // A selection the filters hide: not counted, not acted on, and selected again once they're cleared.
  await toTop();
  const [s1, s2] = [focused(), rows()[1].dataset.row];
  await press('x');
  await press('j');
  await press('x');
  step(
    '(two rows selected)',
    isBulk.has(s1) && isBulk.has(s2) && $$('[data-selected]').length === 2 && bulkLabel() === '2 selected',
    bulkLabel(),
  );
  await setFilter('kiwi'); // the ten oldest: not the two newest, which are selected
  step(
    'selected rows the filter hides are not counted',
    !row(s1) && rows().length > 0 && !$('[data-selected]') && bulkLabel() === 'Select all',
    bulkLabel(),
  );
  const before = deletes().length;
  await press('e');
  step('...e with the focused row hidden too does nothing', deletes().length === before && !$('[data-focused]'));
  await press('j'); // onto the first row the filter shows
  const shownId = focused();
  await press('e');
  step(
    '...e acts on the focused row instead, not on them',
    deletes().length === before + 1 && deletes().at(-1).endsWith(`/${shownId}`) && !row(shownId),
    deletes().slice(before).join(' | '),
  );
  if (workflow === 'read') {
    const readId = focused();
    const patches = sent(/^PATCH /).length;
    await press('r');
    step(
      '...so does r',
      sent(/^PATCH /).length === patches + 1 && sent(/^PATCH /).at(-1) === `PATCH /notifications/threads/${readId}`,
    );
  }
  await press('*');
  step('select-all selects what the filter shows', bulkLabel() === '9 selected', bulkLabel());
  await press('*');
  await setFilter('');
  step(
    'clearing the filter: the hidden ones are selected again, and only they',
    $$('[data-selected]')
      .map((r) => r.dataset.row)
      .sort()
      .join() === [s1, s2].sort().join() && bulkLabel() === '2 selected',
    bulkLabel(),
  );
  await setFilter('kiwi');
  await press('Escape');
  await setFilter('');
  step('Esc clears the hidden selection too', !$('[data-selected]') && bulkLabel() === 'Select all');

  // Caps Lock: a capital without Shift is the lower-case shortcut.
  await toTop();
  const top = focused();
  const n = rows().length;
  const from = deletes().length;
  await press('E', { shiftKey: false });
  step(
    'Caps Lock + e marks the focused row done, not the whole repo',
    deletes().length === from + 1 && deletes().at(-1).endsWith(`/${top}`) && rows().length === n - 1,
    deletes().slice(from).join(' | '),
  );
  const next = rows()[1].dataset.row;
  await press('J', { shiftKey: false });
  step('Caps Lock + j moves to the next row', focused() === next);
  const repoOf = (id) => row(id)?.closest('section').dataset.repo;
  const repo = repoOf(focused());
  await press('j', { shiftKey: true }); // Caps Lock + Shift + j
  step('Caps Lock + Shift + j moves to the next repo', !!focused() && repoOf(focused()) !== repo);
  await toTop();
  await press('A', { shiftKey: false });
  await wait(50);
  step(
    'Caps Lock + a does nothing',
    deletes().length === from + 1 && rows().length === n - 1 && !$('dialog[data-confirm][open]'),
  );

  // Above the threshold, Shift+A asks first, in the page.
  const dialog = () => $('dialog[data-confirm][open]');
  const okBtn = () => $('dialog[data-confirm] [data-confirm-ok]');
  const asked = () => dialog()?.textContent.replace(/\s+/g, ' ').trim() ?? '';
  await press('A');
  const count = Number(/Mark all (\d+) notifications done\?/.exec(asked())?.[1]);
  step(
    'Shift+A with more than 25 listed asks first, with the number; the confirm button has the focus',
    count > 25 && count >= rows().length && document.activeElement === okBtn(),
    asked(),
  );
  await press('e');
  await press('Escape');
  step('...while it is open, other shortcuts do nothing', deletes().length === from + 1 && !!dialog());
  await click($$('dialog[data-confirm] button').find((b) => b.textContent.trim() === 'Cancel'));
  step('...Cancel: nothing marked done', !dialog() && deletes().length === from + 1 && rows().length === n - 1);
  await press('A');
  dialog().close(); // what Esc does (happy-dom has no Esc for dialogs; the Firefox test presses it)
  await wait(50);
  step('...Esc: nothing marked done', !dialog() && deletes().length === from + 1 && rows().length === n - 1);
  await setFilter('Bulk');
  await press('A');
  const left = bulk.filter((id) => !fake.threads.find((t) => t.id === id).done);
  step(
    'with filters, it says so',
    asked().startsWith(`Mark all ${left.length} notifications that match the filters done?`),
    asked(),
  );
  await click(okBtn());
  step(
    '...confirmed: every one of them marked done, and nothing else',
    (await until(() => deletes().length === from + 1 + left.length)) &&
      deletes()
        .slice(from + 1)
        .every((m) => isBulk.has(m.split('/').at(-1))) &&
      rows().length === 0,
    `${deletes().length - from - 1}/${left.length}`,
  );
  step(
    '...with the Undo toast as before',
    (await until(() => hasToast(/^Marked \d+ notification\(s\) done/))) && $$('[data-undo]').length === 1,
    toastTexts().join(' | '),
  );
  await setFilter('');
}

// E on a repo with more rows than it shows: only the shown ones are marked done, and the next ones
// take their place in the same card, which stays above a repo that is newer than they are.
if (fake) {
  await until(() => !$('.animate-spin') && !$('[data-saving]'));
  await dismissUndo();
  const template = fake.threads.find((t) => t.subject.type === 'Issue');
  const add = (id, repo, at) => {
    const t = {
      ...structuredClone(template),
      id,
      unread: true,
      done: false,
      updated_at: new Date(at).toISOString(),
      last_read_at: null,
      url: `https://api.github.com/notifications/threads/${id}`,
      subscription_url: `https://api.github.com/notifications/threads/${id}/subscription`,
    };
    t.subject.title = `Batch ${id}`;
    t.repository.full_name = repo;
    fake.threads.push(t);
    return id;
  };
  // Newest first: three rows of acme/batches, then acme/between, then the other five of acme/batches.
  const at = Date.now() + 30_000;
  const batch = Array.from({ length: 8 }, (_, i) => add(String(9701 + i), 'acme/batches', at - (i < 3 ? i : 100 + i)));
  const between = add('9711', 'acme/between', at - 50);
  const input = $('input[type=search]');
  const setFilter = async (value) => {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await wait(50);
  };
  const toTop = async () => {
    for (let i = rows().length; i > 0; i--) await press('k');
  };
  await refresh();
  await setFilter('Batch');
  const cards = () => $$('section[data-repo]').map((s) => s.dataset.repo);
  const shown = () => $$('section[data-repo="acme/batches"] [data-row]').map((r) => r.dataset.row);
  const same = (a, b) => a.join() === b.join();
  const doneIds = () => batch.filter((id) => fake.threads.find((t) => t.id === id).done);
  const focused = () => $('[data-focused]')?.dataset.row;
  const inPlace = () => same(cards(), ['acme/batches', 'acme/between']);
  step('(a repo with 8 threads shows 3, above another)', inPlace() && same(shown(), batch.slice(0, 3)));
  await toTop();
  await press('j'); // not the first row: the focus goes to the top of the next rows from anywhere
  await press('E');
  step('E: the next rows take the place of the shown ones', same(shown(), batch.slice(3, 6)), shown().join());
  step('...in the same card, still above the newer repo', inPlace(), cards().join());
  step('...with the first of them focused', focused() === batch[3], focused());
  await until(() => !$('[data-saving]'));
  step('...and only the shown ones were marked done', same(doneIds(), batch.slice(0, 3)), doneIds().join());

  await until(() => !!$('[data-undo]'));
  await press('u');
  step(
    'Undo: the first rows are back, and the focus is on a row that is shown',
    (await until(() => same(shown(), batch.slice(0, 3)))) && focused() === batch[0],
    `${shown().join()}; ${focused()}`,
  );
  await press('E');
  await until(() => !$('[data-saving]'));
  await refresh();
  step(
    'a refresh asked for sorts the repo by its newest thread again',
    same(cards(), ['acme/between', 'acme/batches']) && same(shown(), batch.slice(3, 6)),
    cards().join(),
  );

  // The button does the same, and leaves a focus elsewhere alone.
  await toTop();
  const button = () => $('section[data-repo="acme/batches"] header button[title*="done"]');
  step('the button says how many it marks', button().title.startsWith('Mark the 3 shown here done'), button().title);
  await click(button());
  step(
    'the Done button: the last two come up, the focus stays in the other repo',
    same(shown(), batch.slice(6)) && focused() === between,
    `${shown().join()}; ${focused()}`,
  );
  step('...and now it marks everything', button().title.startsWith('Mark everything'), button().title);
  await click(button());
  await until(() => !$('[data-saving]'));
  step(
    'the last rows: the repo is cleared, the other is untouched',
    same(cards(), ['acme/between']) && doneIds().length === 8 && !fake.threads.find((t) => t.id === between).done,
    cards().join(),
  );
  await setFilter('');
}

// What an automatic refresh adds to the repo you are on is marked, and clearing the repo or the list
// leaves it the first time.
if (fake) {
  await until(() => !$('.animate-spin') && !$('[data-saving]'));
  await dismissUndo();
  const template = fake.threads.find((t) => t.subject.type === 'Issue');
  const at = Date.now() + 40_000;
  const add = (id, repo, ms) => {
    const t = {
      ...structuredClone(template),
      id,
      unread: true,
      done: false,
      updated_at: new Date(at + ms).toISOString(),
      last_read_at: null,
      url: `https://api.github.com/notifications/threads/${id}`,
      subscription_url: `https://api.github.com/notifications/threads/${id}/subscription`,
    };
    t.subject.title = `Livelist ${id}`;
    t.repository.full_name = repo;
    fake.threads.push(t);
    return t;
  };
  const input = $('input[type=search]');
  const setFilter = async (value) => {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await wait(50);
  };
  const row = (t) => $(`[data-row="${t.id}"]`);
  const marked = () =>
    $$('[data-arrived]')
      .map((el) => el.closest('[data-row]').dataset.row)
      .sort()
      .join();
  const ids = (...ts) => ts.map((t) => t.id).join();
  const autoRefresh = async () => {
    fromBackground({ type: 'inbox-focused' });
    await wait(20);
    await until(() => !$('.animate-spin'));
    await wait(50);
  };
  const settled = async () => {
    await wait(50);
    await until(() => !$('[data-saving]'));
  };
  const LEFT = /^Left 1 notification\(s\) that just came in/;

  const a = add('9801', 'acme/live', 0);
  const b = add('9802', 'acme/live', -10);
  const other = add('9811', 'acme/live-other', -20);
  await refresh();
  await setFilter('Livelist');
  for (let i = rows().length; i > 0; i--) await press('k');
  step('(three rows, the first focused, none marked)', rows().length === 3 && !!row(a).dataset.focused && !marked());
  const c = add('9803', 'acme/live', 10);
  await autoRefresh();
  step('a thread that comes in is marked as just in', marked() === ids(c), marked());
  await autoRefresh();
  step('...and still is after another automatic refresh', marked() === ids(c), marked());

  if (workflow === 'read') {
    const from = mutations.length;
    await press('R');
    await settled();
    step('R leaves it unread and marks the others', c.unread && !a.unread && !b.unread && hasToast(LEFT));
    step(
      '...one by one, not with a call for the whole repo',
      mutations.slice(from).every((m) => m.startsWith('PATCH ')),
      mutations.slice(from).join(' | '),
    );
    await press('R');
    await settled();
    step('...and R again marks it too', !c.unread);
    // Not in the list any more in the plain read workflow after this: put them back as they were.
    for (const t of [a, b, c])
      Object.assign(t, { unread: true, updated_at: new Date(at + 100 + Number(t.id)).toISOString() });
    await refresh();
    for (let i = rows().length; i > 0; i--) await press('k');
    const d = add('9804', 'acme/live', 20_000);
    await autoRefresh();
    step('(another one comes in)', marked() === ids(d), marked());
    await press('E');
    await settled();
    step('E leaves it, focused', !d.done && !!row(d)?.dataset.focused, marked());
  } else {
    await press('E');
    await settled();
    step(
      'E marks the others done and leaves it, focused and no longer marked',
      a.done && b.done && !c.done && !!row(c)?.dataset.focused && !marked() && hasToast(LEFT),
      toastTexts().join(' | '),
    );
    await press('E');
    await settled();
    step('...and E again marks it done, and nothing of the other repo', c.done && !other.done);
  }
  await refresh();
  await dismissUndo();

  // New activity in a listed thread counts as well; seeing the row, or leaving the repo, ends it.
  const e = add('9821', 'acme/live-other', -30);
  await refresh();
  for (let i = rows().length; i > 0; i--) await press('k');
  while (!row(other).dataset.focused) await press('j');
  Object.assign(e, { updated_at: new Date(at + 30_000).toISOString() });
  await autoRefresh();
  step('new activity in a listed thread marks it', marked() === ids(e), marked());
  await press('j');
  step('...until the focus is on it', !!row(e).dataset.focused && !marked(), marked());
  Object.assign(e, { updated_at: new Date(at + 30_050).toISOString() });
  await autoRefresh();
  step('...and more of it does not mark the focused row', !!row(e).dataset.focused && !marked(), marked());

  // What comes in while the inbox is hidden is not marked, whether the hidden tab loads it or the
  // load on coming back does.
  const show = (state) => Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  const loaded = async () => {
    await wait(20);
    await until(() => !$('.animate-spin'));
    await wait(50);
  };
  show('hidden');
  const g = add('9822', 'acme/live-other', 30_100);
  fromBackground({ type: 'unread-changed' });
  await loaded();
  step('a thread that comes in while the tab is hidden is not marked', !!row(g) && !marked(), marked());
  step(
    '...but the focus is on the top row of the new list',
    $('[data-focused]') === rows()[0] && !!row(g).dataset.focused,
  );
  await press('o'); // opened: in the done workflow you come back to it to mark it done
  const h = add('9823', 'acme/live-other', 30_200);
  show('visible');
  const { now } = Date;
  Date.now = () => now() + 31_000; // the last load is long enough ago to load again
  document.dispatchEvent(new Event('visibilitychange'));
  Date.now = now;
  await loaded();
  step('...nor one found on coming back', !!row(h) && !marked(), marked());
  step(
    workflow === 'done'
      ? '...and the focus stays on a thread that was opened'
      : '...and the focus is on the top row again',
    !!row(workflow === 'done' ? g : h)?.dataset.focused,
  );
  delete document.visibilityState;

  // A: everything but what has just come in, in any repo.
  const f = add('9831', 'acme/live-new', 31_000);
  await autoRefresh();
  step('a repo that comes in is marked too', marked() === ids(f), marked());
  await press('A');
  await settled();
  step('A leaves it', other.done && e.done && !f.done && rows().length === 1, `${rows().length} rows`);
  await press('A');
  await settled();
  step('...and A again marks it done', f.done && rows().length === 0, `${rows().length} rows`);

  // Clearing one repo ends the mark in all of them.
  const p = add('9841', 'acme/live', 32_000);
  await refresh();
  const q = add('9842', 'acme/live', 32_100);
  const r = add('9843', 'acme/live-new', 32_200);
  await autoRefresh();
  step('(one comes in here, and one in another repo)', !!row(p).dataset.focused && marked() === ids(q, r), marked());
  await press('E');
  await settled();
  step('E leaves the one here, and none is marked any more', p.done && !q.done && !r.done && !marked(), marked());
  await press('A');
  await settled();
  step('...so what is cleared next includes them at once', q.done && r.done && !rows().length, `${rows().length} rows`);
  await setFilter('');
}

// Sorting: by newest activity, by name, by how much there is; kept as a setting, and steady while clearing.
if (fake) {
  await until(() => !$('.animate-spin') && !$('[data-saving]'));
  await dismissUndo();
  const template = fake.threads.find((t) => t.subject.type === 'Issue');
  const at = Date.now() + 90_000;
  const added = [];
  const add = (id, repo, ms) => {
    const url = `https://api.github.com/notifications/threads/${id}`;
    const t = {
      ...structuredClone(template),
      id,
      unread: true,
      done: false,
      updated_at: new Date(at + ms).toISOString(),
      last_read_at: null,
      url,
      subscription_url: `${url}/subscription`,
    };
    t.subject.title = `Sortable ${id}`;
    t.repository.full_name = repo;
    fake.threads.push(t);
    added.push(t);
    return t;
  };
  add('9851', 'sort/middle', 3000);
  add('9852', 'sort/alpha', 2000);
  const many = [add('9853', 'sort/zebra', 1000), add('9854', 'sort/zebra', 900)];
  const setFilter = async (value) => {
    const input = $('input[type=search]');
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await wait(50);
  };
  await refresh();
  await setFilter('Sortable');
  const order = () =>
    $$('section[data-repo]')
      .map((s) => s.dataset.repo.replace('sort/', ''))
      .join();
  const sortBy = async (sort) => {
    $(`[data-sort="${sort}"]`).click();
    await wait(50);
  };
  step('sorted by latest activity unless told otherwise', order() === 'middle,alpha,zebra', order());
  await sortBy('name');
  step(
    'sorted by name, from the top row, and kept as a setting',
    order() === 'alpha,middle,zebra' && $('[data-focused]') === rows()[0] && store.sort === 'name',
    order(),
  );
  step(
    '...which the pressed button shows',
    $$('[data-sort][aria-pressed="true"]')
      .map((b) => b.dataset.sort)
      .join() === 'name',
  );
  add('9855', 'sort/beta', 5000);
  fromBackground({ type: 'inbox-focused' });
  await until(() => order().includes('beta'));
  step('what comes in is sorted in by name', order() === 'alpha,beta,middle,zebra', order());
  await sortBy('updates');
  step('sorted by updates: the repo with the most first', order() === 'zebra,beta,middle,alpha', order());
  await press('e');
  await until(() => !$('[data-saving]'));
  step('...where it stays while it is being cleared', order() === 'zebra,beta,middle,alpha', order());
  step('...one row down', many.filter((t) => !$(`[data-row="${t.id}"]`)).length === 1);
  await press('j');
  await sortBy('updates');
  step(
    '...until the same button sorts it all again, back on the top row',
    order() === 'beta,middle,alpha,zebra' && $('[data-focused]') === rows()[0],
    order(),
  );
  await refresh();
  step('...or a refresh', order().startsWith('beta,middle,alpha'), order());
  await sortBy('latest');
  step('back to latest', store.sort === 'latest' && order() === 'beta,middle,alpha,zebra', order());
  for (const t of added) fake.threads.splice(fake.threads.indexOf(t), 1);
  await setFilter('');
  await refresh();
  await dismissUndo();
}

// A batch that comes into an empty list: its top row is focused, as on the first load, so the keys
// work straight away. Last: it empties the inbox once more.
if (fake) {
  await until(() => !$('.animate-spin') && !$('[data-saving]'));
  await dismissUndo();
  await press('Escape');
  $('input[type=search]').value = '';
  $('input[type=search]').dispatchEvent(new Event('input', { bubbles: true }));
  await wait(20);
  await press('A');
  await wait(20);
  $('dialog[data-confirm][open] [data-confirm-ok]')?.click(); // above the threshold it asks first
  step('(the inbox is empty again, nothing focused)', (await until(() => rows().length === 0)) && !$('[data-focused]'));
  await until(() => !$('[data-saving]'));
  const template = fake.threads.find((t) => t.subject.type === 'Issue');
  for (const [i, k] of ['x', 'y', 'z'].entries()) {
    const id = String(9901 + i);
    const t = {
      ...structuredClone(template),
      id,
      unread: true,
      done: false,
      updated_at: new Date(Date.now() + 60_000 + i).toISOString(),
      last_read_at: null,
      url: `https://api.github.com/notifications/threads/${id}`,
      subscription_url: `https://api.github.com/notifications/threads/${id}/subscription`,
    };
    t.subject.title = `Arrived ${k}`;
    fake.threads.push(t);
  }
  await refresh();
  step(
    'a batch arriving in an empty inbox: its top row is focused',
    rows().length === 3 && $('[data-focused]') === rows()[0],
    `${rows().length} rows`,
  );
  await press('j');
  await refresh();
  step('...and a later refresh goes back to the top row', $('[data-focused]') === rows()[0]);
  const refreshed = refresh(); // sent, not answered yet
  await press('j');
  await refreshed;
  step('...unless the focus was moved on while it loaded', $('[data-focused]') === rows()[1]);
}

step(
  'every API request was sent by the background, on a message from the inbox (which has no token)',
  apiAuth.length > 0 && unrelayed === 0,
  `${apiAuth.length} requests, ${unrelayed} outside a message`,
);
step(
  'the history was read and written by the background only, on messages from the inbox',
  historyMessages > 0 && historyOpenedOutside === 0,
  `${historyMessages} messages, ${historyOpenedOutside} opened elsewhere`,
);

console.log('\nintercepted (not sent):');
for (const m of mutations) console.log(`  ${m}`);
process.exit(0);
