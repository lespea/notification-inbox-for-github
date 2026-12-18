// Unit tests for the notification history store (src/lib/history.ts), the background's service that
// reads and writes it for the inbox (history-service.ts, with the checks in history-relay.ts), and
// the inbox's recorder that sends it what the inbox sees (recorder.ts): `just unit`.
//
// The source is imported as it is (Node strips the types). Node has no IndexedDB, so fake-indexeddb
// stands in for it: every test gets a database of its own from a fresh IDBFactory. The real
// IndexedDB is exercised by tests/firefox.mjs.
import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import {
  applyStamp,
  byRecent,
  cachedLogin,
  clampDays,
  clearHistory,
  DAY_MS,
  dispositionOf,
  filterRecords,
  historyStats,
  loadHistory,
  mergeSighting,
  openHistory,
  pruneHistory,
  pruneStoredHistory,
  recordInfo,
  recordSeen,
  recordStamp,
  rememberLogin,
  repoOptions,
  sha256,
} from '../src/lib/history.ts';
import { checkHistoryMessage, HistoryRefused, MAX_BATCH } from '../src/lib/history-relay.ts';
import { HistoryService } from '../src/lib/history-service.ts';
import { Recorder } from '../src/lib/recorder.ts';

const T0 = Date.UTC(2026, 10, 1, 12, 0, 0);
const iso = (ms) => new Date(ms).toISOString();
const open = () => openHistory(new IDBFactory());

let nextId = 1;
/** A sighting of one thread; `over` replaces fields. */
const seen = (over = {}) => {
  const id = String(over.id ?? nextId++);
  return {
    id,
    repo: 'acme/rocket',
    title: `Thread ${id}`,
    type: 'Issue',
    number: Number(id),
    reason: 'subscribed',
    updatedAt: iso(T0 - DAY_MS),
    unread: true,
    url: `https://github.com/acme/rocket/issues/${id}`,
    ...over,
  };
};
const byId = (records) => Object.fromEntries(records.map((r) => [r.id, r]));

// ---------------------------------------------------------------- upsert and merge

test('recordSeen() creates a record per thread and keeps firstSeen on later sightings', async () => {
  const db = await open();
  await recordSeen(db, 'octocat', [seen({ id: '1', title: 'Crash on startup' }), seen({ id: '2' })], T0);
  await recordSeen(
    db,
    'octocat',
    [seen({ id: '1', title: 'Crash on startup (again)', reason: 'mention', updatedAt: iso(T0 + 5000) })],
    T0 + 60_000,
  );
  const records = byId(await loadHistory(db, 'octocat'));
  assert.deepEqual(Object.keys(records).sort(), ['1', '2']);
  assert.deepEqual(records[1], {
    account: 'octocat',
    id: '1',
    repo: 'acme/rocket',
    title: 'Crash on startup (again)',
    type: 'Issue',
    number: 1,
    reason: 'mention',
    url: 'https://github.com/acme/rocket/issues/1',
    updatedAt: iso(T0 + 5000),
    firstSeen: T0,
    lastSeen: T0 + 60_000,
  });
  assert.equal(records[2].lastSeen, T0, 'a thread that was not listed again keeps its last-seen time');
});

test('one fetch that lists a thread twice still writes one record', async () => {
  const db = await open();
  await recordSeen(db, 'octocat', [seen({ id: '1', title: 'first' }), seen({ id: '1', title: 'second' })], T0);
  const records = await loadHistory(db, 'octocat');
  assert.equal(records.length, 1);
  assert.equal(records[0].title, 'second');
});

test('details survive a sighting without them, and are replaced by newer ones', async () => {
  const db = await open();
  const canonicalUrl = 'https://github.com/acme/rocket/releases/tag/v2.0.0';
  await recordSeen(db, 'octocat', [seen({ id: '1', canonicalUrl, author: 'hubot', state: 'open' })], T0);
  // The next fetch has a new updated_at, so its details are not in yet.
  await recordSeen(db, 'octocat', [seen({ id: '1', updatedAt: iso(T0) })], T0 + 1000);
  let [rec] = await loadHistory(db, 'octocat');
  assert.deepEqual([rec.url, rec.author, rec.state], [canonicalUrl, 'hubot', 'open']);
  await recordSeen(db, 'octocat', [seen({ id: '1', state: 'merged' })], T0 + 2000);
  [rec] = await loadHistory(db, 'octocat');
  assert.deepEqual([rec.url, rec.author, rec.state], [canonicalUrl, 'hubot', 'merged']);
});

test('recordInfo() fills in details of known threads only', async () => {
  const db = await open();
  await recordSeen(db, 'octocat', [seen({ id: '1' })], T0);
  await recordInfo(db, 'octocat', [
    { id: '1', url: 'https://github.com/acme/rocket/pull/1', author: 'hubot', state: 'draft' },
    { id: '404', author: 'nobody', state: 'open' },
  ]);
  const records = await loadHistory(db, 'octocat');
  assert.equal(records.length, 1, 'a thread that was never seen is not created by its details');
  assert.deepEqual(
    [records[0].url, records[0].author, records[0].state, records[0].lastSeen],
    ['https://github.com/acme/rocket/pull/1', 'hubot', 'draft', T0],
  );
  // A patch with nothing in it changes nothing.
  await recordInfo(db, 'octocat', [{ id: '1' }]);
  assert.deepEqual(await loadHistory(db, 'octocat'), records);
});

test('recordStamp() notes dispositions with their times, and merges with later sightings', async () => {
  const db = await open();
  await recordSeen(db, 'octocat', [seen({ id: '1' }), seen({ id: '2' }), seen({ id: '3' })], T0);
  await recordStamp(db, 'octocat', ['1'], 'opened', T0 + 1);
  await recordStamp(db, 'octocat', ['1', '2'], 'read', T0 + 2);
  await recordStamp(db, 'octocat', ['1', '1'], 'done', T0 + 3);
  await recordStamp(db, 'octocat', ['3', 'never-seen'], 'unsubscribed', T0 + 4);
  let r = byId(await loadHistory(db, 'octocat'));
  assert.deepEqual([r[1].openedAt, r[1].readAt, r[1].doneAt], [T0 + 1, T0 + 2, T0 + 3]);
  assert.deepEqual([r[2].openedAt, r[2].readAt, r[2].doneAt], [undefined, T0 + 2, undefined]);
  assert.deepEqual([r[3].unsubscribedAt, r[3].doneAt], [T0 + 4, T0 + 4], 'unsubscribe also marks done');
  assert.equal(Object.keys(r).length, 3, 'an unknown thread is not created by a stamp');

  // A sighting that is not newer than the action (a fetch that was in flight) keeps the stamps.
  await recordSeen(db, 'octocat', [seen({ id: '1' }), seen({ id: '3' })], T0 + 10);
  r = byId(await loadHistory(db, 'octocat'));
  assert.deepEqual([r[1].openedAt, r[1].readAt, r[1].doneAt], [T0 + 1, T0 + 2, T0 + 3]);
  assert.deepEqual([r[3].unsubscribedAt, r[3].doneAt], [T0 + 4, T0 + 4]);

  // Read again with newer activity (it is listed because it was restored): still done-stamped...
  await recordSeen(db, 'octocat', [seen({ id: '1', unread: false, updatedAt: iso(T0 + DAY_MS) })], T0 + DAY_MS);
  assert.equal(byId(await loadHistory(db, 'octocat'))[1].doneAt, T0 + 3);
  // ...but unread again with newer activity is a new notification.
  const fresh = { unread: true, updatedAt: iso(T0 + DAY_MS) };
  await recordSeen(db, 'octocat', [seen({ id: '1', ...fresh }), seen({ id: '3', ...fresh })], T0 + DAY_MS);
  r = byId(await loadHistory(db, 'octocat'));
  assert.deepEqual([r[1].doneAt, r[1].openedAt, r[1].readAt], [undefined, T0 + 1, T0 + 2]);
  assert.deepEqual([r[3].unsubscribedAt, r[3].doneAt], [undefined, undefined]);
});

test('restored and resubscribed take back done and unsubscribed', () => {
  const base = mergeSighting(undefined, 'octocat', seen({ id: '1' }), T0);
  const unsubscribed = applyStamp(base, 'unsubscribed', T0 + 1);
  assert.equal(dispositionOf(unsubscribed, false), 'unsubscribed');
  const resubscribed = applyStamp(unsubscribed, 'resubscribed', T0 + 2);
  assert.deepEqual([resubscribed.unsubscribedAt, resubscribed.doneAt], [undefined, T0 + 1]);
  assert.equal(dispositionOf(resubscribed, false), 'done');
  const restored = applyStamp(unsubscribed, 'restored', T0 + 3);
  assert.deepEqual([restored.doneAt, restored.restoredAt, restored.unsubscribedAt], [undefined, T0 + 3, T0 + 1]);
  assert.equal(base.doneAt, undefined, 'records are not changed in place');
});

test('dispositionOf(): the inbox wins, then unsubscribed, done, read, gone', () => {
  const base = mergeSighting(undefined, 'octocat', seen({ id: '1' }), T0);
  assert.equal(dispositionOf(base, false), 'gone');
  assert.equal(dispositionOf(base, true), 'inbox');
  assert.equal(dispositionOf(applyStamp(base, 'opened', T0), false), 'read');
  assert.equal(dispositionOf(applyStamp(base, 'read', T0), false), 'read');
  const done = applyStamp(applyStamp(base, 'read', T0), 'done', T0);
  assert.equal(dispositionOf(done, false), 'done');
  assert.equal(dispositionOf(done, true), 'inbox');
  assert.equal(dispositionOf(applyStamp(done, 'unsubscribed', T0), false), 'unsubscribed');
});

// ---------------------------------------------------------------- accounts

test('accounts are separate: the same thread id is one record per account', async () => {
  const db = await open();
  await recordSeen(db, 'octocat', [seen({ id: '1', title: 'mine' }), seen({ id: '2' })], T0);
  await recordSeen(db, 'hubot', [seen({ id: '1', title: 'theirs' })], T0 + 1);
  await recordStamp(db, 'hubot', ['1', '2'], 'done', T0 + 2);
  await recordInfo(db, 'hubot', [{ id: '2', author: 'x' }]);

  const mine = byId(await loadHistory(db, 'octocat'));
  const theirs = await loadHistory(db, 'hubot');
  assert.deepEqual(
    [mine[1].title, mine[1].doneAt, mine[2].doneAt, mine[2].author],
    ['mine', undefined, undefined, undefined],
  );
  assert.deepEqual(
    theirs.map((r) => [r.account, r.id, r.title, r.doneAt]),
    [['hubot', '1', 'theirs', T0 + 2]],
  );
  assert.deepEqual(await loadHistory(db, 'nobody'), []);
  assert.deepEqual(await loadHistory(db, 'OCTOCAT'), [], 'the account is matched exactly');
  assert.deepEqual(await historyStats(db), { count: 3, oldest: T0 });
});

test('the login is remembered for one token (by hash) only', async () => {
  const db = await open();
  const [a, b] = await Promise.all([sha256('token-a'), sha256('token-b')]);
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.notEqual(a, b);
  assert.equal(await cachedLogin(db, a), null);
  await rememberLogin(db, a, 'octocat');
  assert.equal(await cachedLogin(db, a), 'octocat');
  assert.equal(await cachedLogin(db, b), null, 'another token is another account until looked up');
  await rememberLogin(db, b, 'hubot');
  assert.equal(await cachedLogin(db, b), 'hubot');
  assert.equal(await cachedLogin(db, a), null);
});

// ---------------------------------------------------------------- retention

test('pruneHistory() deletes by age (last seen), over all accounts', async () => {
  const db = await open();
  await recordSeen(db, 'octocat', [seen({ id: 'old' })], T0 - 31 * DAY_MS);
  await recordSeen(db, 'hubot', [seen({ id: 'old-too' })], T0 - 40 * DAY_MS);
  await recordSeen(db, 'octocat', [seen({ id: 'edge' })], T0 - 30 * DAY_MS);
  await recordSeen(db, 'octocat', [seen({ id: 'new' })], T0);
  // First seen long ago, but seen again recently: kept.
  await recordSeen(db, 'octocat', [seen({ id: 'returning' })], T0 - 300 * DAY_MS);
  await recordSeen(db, 'octocat', [seen({ id: 'returning' })], T0 - DAY_MS);

  assert.equal(await pruneHistory(db, { maxAgeMs: 30 * DAY_MS }, T0), 2);
  assert.deepEqual((await loadHistory(db, 'octocat')).map((r) => r.id).sort(), ['edge', 'new', 'returning']);
  assert.deepEqual(await loadHistory(db, 'hubot'), []);
  assert.equal(await pruneHistory(db, { maxAgeMs: 30 * DAY_MS }, T0), 0, 'nothing left to prune');
  assert.deepEqual(await historyStats(db), { count: 3, oldest: T0 - 30 * DAY_MS });
});

test('pruneHistory() enforces the cap, least recently seen first', async () => {
  const db = await open();
  for (let i = 0; i < 10; i++) await recordSeen(db, i % 2 ? 'octocat' : 'hubot', [seen({ id: `t${i}` })], T0 + i);
  assert.equal(await pruneHistory(db, { maxAgeMs: 365 * DAY_MS, cap: 4 }, T0 + 100), 6);
  const left = [...(await loadHistory(db, 'octocat')), ...(await loadHistory(db, 'hubot'))];
  assert.deepEqual(left.map((r) => r.id).sort(), ['t6', 't7', 't8', 't9']);
  // Age first, then the cap on what remains.
  assert.equal(await pruneHistory(db, { maxAgeMs: 92, cap: 1 }, T0 + 100), 3);
  assert.deepEqual(await historyStats(db), { count: 1, oldest: T0 + 9 });
});

/** An IDBFactory that hands out `factory`'s connections and keeps them, to check they were closed. */
const watched = (factory) => {
  const opened = [];
  return {
    opened,
    open(...args) {
      const req = factory.open(...args);
      req.addEventListener('success', () => opened.push(req.result));
      return req;
    },
  };
};
const isClosed = (db) => {
  try {
    db.transaction(['threads']);
    return false;
  } catch (e) {
    return e.name === 'InvalidStateError';
  }
};

test('pruneStoredHistory() applies the days setting, then closes the database', async () => {
  const factory = new IDBFactory();
  const db = await openHistory(factory);
  await recordSeen(db, 'octocat', [seen({ id: 'old' })], T0 - 31 * DAY_MS);
  await recordSeen(db, 'hubot', [seen({ id: 'recent' })], T0 - 29 * DAY_MS);
  const spy = watched(factory);
  assert.equal(await pruneStoredHistory({ historyEnabled: true, historyDays: 30 }, T0, spy), 1);
  assert.equal(spy.opened.length, 1);
  assert.ok(isClosed(spy.opened[0]), 'its own connection is closed again');
  assert.deepEqual(await historyStats(db), { count: 1, oldest: T0 - 29 * DAY_MS });
  // A setting that is not a number counts as the default (365 days); out of bounds, as the bound.
  await recordSeen(db, 'octocat', [seen({ id: 'year-old' })], T0 - 366 * DAY_MS);
  assert.equal(await pruneStoredHistory({ historyEnabled: true, historyDays: 'x' }, T0, factory), 1);
  assert.equal(await pruneStoredHistory({ historyEnabled: true, historyDays: 0 }, T0, factory), 1, '1 day at least');
  assert.deepEqual(await historyStats(db), { count: 0, oldest: null });
});

test('pruneStoredHistory() with the history off opens nothing and deletes nothing', async () => {
  const factory = new IDBFactory();
  const db = await openHistory(factory);
  await recordSeen(db, 'octocat', [seen()], T0 - 3000 * DAY_MS);
  const spy = watched(factory);
  assert.equal(await pruneStoredHistory({ historyEnabled: false, historyDays: 1 }, T0, spy), 0);
  assert.equal(spy.opened.length, 0);
  assert.equal((await historyStats(db)).count, 1);
});

test('pruneStoredHistory() rejects where IndexedDB refuses, for the caller to log', async () => {
  const refusing = {
    open() {
      throw new DOMException('not in private browsing', 'InvalidStateError');
    },
  };
  await assert.rejects(pruneStoredHistory({ historyEnabled: true, historyDays: 30 }, T0, refusing), /private/);
});

test('clearHistory() deletes every account and the remembered login', async () => {
  const db = await open();
  await recordSeen(db, 'octocat', [seen(), seen()], T0);
  await recordSeen(db, 'hubot', [seen()], T0);
  await rememberLogin(db, 'hash', 'octocat');
  await clearHistory(db);
  assert.deepEqual(await historyStats(db), { count: 0, oldest: null });
  assert.equal(await cachedLogin(db, 'hash'), null);
  // ...and the store still works afterwards.
  await recordSeen(db, 'octocat', [seen({ id: 'after' })], T0 + 1);
  assert.equal((await loadHistory(db, 'octocat')).length, 1);
});

test('clampDays() keeps the retention setting within bounds', () => {
  assert.deepEqual(
    [365, 1, 0, -5, 30.4, '90', 99999, 'abc', undefined, null].map(clampDays),
    [365, 1, 1, 1, 30, 90, 3650, 365, 365, 1],
  );
});

test('openHistory() rejects where there is no IndexedDB', async () => {
  await assert.rejects(openHistory(null), /IndexedDB is not available/);
  const refusing = {
    open() {
      throw new DOMException('The operation is insecure.', 'SecurityError');
    },
  };
  await assert.rejects(openHistory(refusing), /insecure/);
});

test('a database opened twice (two tabs) shares the records', async () => {
  const factory = new IDBFactory();
  const [tab1, tab2] = await Promise.all([openHistory(factory), openHistory(factory)]);
  await Promise.all([
    recordSeen(tab1, 'octocat', [seen({ id: '1' }), seen({ id: '2' })], T0),
    recordSeen(tab2, 'octocat', [seen({ id: '2' }), seen({ id: '3' })], T0 + 1),
    recordStamp(tab2, 'octocat', ['9'], 'done', T0),
  ]);
  await recordStamp(tab1, 'octocat', ['3'], 'done', T0 + 2);
  const r = byId(await loadHistory(tab2, 'octocat'));
  assert.deepEqual(Object.keys(r).sort(), ['1', '2', '3']);
  assert.equal(r[3].doneAt, T0 + 2);
});

// ---------------------------------------------------------------- search and filters

/** Records for the search tests, straight from the merge (no database needed). */
function library() {
  const rec = (over, lastSeen, stamps = []) =>
    stamps.reduce((r, s) => applyStamp(r, s, lastSeen), mergeSighting(undefined, 'octocat', seen(over), lastSeen));
  return [
    rec({ id: '1', title: 'Crash on startup', number: 101, author: 'alice' }, T0 - 1 * DAY_MS),
    rec({ id: '2', title: 'Add retry with backoff', number: 12, author: 'bob', type: 'PullRequest' }, T0 - 2 * DAY_MS, [
      'done',
    ]),
    rec({ id: '3', title: 'Roadmap', number: 123, repo: 'acme/docs', author: 'alice' }, T0 - 10 * DAY_MS, [
      'unsubscribed',
    ]),
    rec({ id: '4', title: 'v2.0.0', number: null, repo: 'acme/docs', type: 'Release' }, T0 - 40 * DAY_MS, ['read']),
    rec({ id: '5', title: 'Startup time regression', number: 7, repo: 'octo/tiny' }, T0 - 100 * DAY_MS),
  ];
}
const ids = (records) => records.map((r) => r.id).join(',');

test('filterRecords(): text matches title, repo, #number and author; every word must match', () => {
  const lib = library();
  assert.equal(ids(filterRecords(lib, {})), '1,2,3,4,5');
  assert.equal(ids(filterRecords(lib, { text: 'startup' })), '1,5');
  assert.equal(ids(filterRecords(lib, { text: '  STARTUP   crash ' })), '1');
  assert.equal(ids(filterRecords(lib, { text: 'acme/docs' })), '3,4');
  assert.equal(ids(filterRecords(lib, { text: '#12' })), '2,3', '#12 also finds #123, like the inbox filter');
  assert.equal(ids(filterRecords(lib, { text: '#123' })), '3');
  assert.equal(ids(filterRecords(lib, { text: 'alice' })), '1,3');
  assert.equal(ids(filterRecords(lib, { text: 'alice docs' })), '3');
  assert.equal(ids(filterRecords(lib, { text: 'tiny startup' })), '5');
  assert.equal(ids(filterRecords(lib, { text: 'no-such-thing' })), '');
  assert.equal(ids(filterRecords(lib, { text: '#' })), '1,2,3,5', 'the release has no number');
});

test('filterRecords(): repositories, disposition and date range combine', () => {
  const lib = library();
  const inInbox = (id) => id === '1' || id === '2';
  assert.equal(ids(filterRecords(lib, { repos: new Set(['acme/docs', 'octo/tiny']) })), '3,4,5');
  assert.equal(ids(filterRecords(lib, { repos: new Set() })), '1,2,3,4,5', 'no repository picked = all');
  assert.equal(ids(filterRecords(lib, { disposition: 'inbox', inInbox })), '1,2');
  assert.equal(ids(filterRecords(lib, { disposition: 'done', inInbox })), '', 'a done thread back in the inbox');
  assert.equal(ids(filterRecords(lib, { disposition: 'done' })), '2');
  assert.equal(ids(filterRecords(lib, { disposition: 'unsubscribed', inInbox })), '3');
  assert.equal(ids(filterRecords(lib, { disposition: 'other', inInbox })), '4,5');
  assert.equal(ids(filterRecords(lib, { since: T0 - 30 * DAY_MS })), '1,2,3');
  assert.equal(ids(filterRecords(lib, { since: T0 - 10 * DAY_MS })), '1,2,3', 'the bound is inclusive');
  assert.equal(
    ids(
      filterRecords(lib, {
        text: 'alice',
        repos: new Set(['acme/docs']),
        disposition: 'unsubscribed',
        since: T0 - 30 * DAY_MS,
      }),
    ),
    '3',
  );
  assert.equal(ids(filterRecords(lib, { text: 'alice', repos: new Set(['octo/tiny']) })), '');
});

test('byRecent() and repoOptions(): most recently seen first', () => {
  const lib = library();
  const tie = mergeSighting(undefined, 'octocat', seen({ id: '6', updatedAt: iso(T0) }), T0 - 1 * DAY_MS);
  const sorted = [...lib, tie].reverse().sort(byRecent);
  assert.equal(ids(sorted), '6,1,2,3,4,5', 'seen together: the one with the newest activity first');
  assert.deepEqual(repoOptions(lib), ['acme/rocket', 'acme/docs', 'octo/tiny']);
  assert.deepEqual(repoOptions([]), []);
});

// ---------------------------------------------------------------- the recorder and the background

/** A thread as the API lists it. */
const apiThread = (id, title = `Thread ${id}`) => ({
  id: String(id),
  unread: true,
  reason: 'mention',
  updated_at: iso(T0),
  subject: { title, type: 'Issue', url: `https://api.github.com/repos/acme/rocket/issues/${id}` },
  repository: { full_name: 'acme/rocket', owner: { avatar_url: '' } },
});
const signIn = (login) => ({
  summary: {
    kind: 'oauth',
    id: `oauth:${login}`,
    access: 'ok:notifications',
    login,
    scopes: ['notifications'],
    invalid: false,
  },
  account: { id: `oauth:${login}`, login },
});

/**
 * The inbox's recorder and the background's service, connected as the extension connects them:
 * each message and answer is structured-cloned. `state` is the background's world: the account in
 * use, the settings, the clock, and the GET /user requests a pasted token caused.
 */
async function historyWorld({ db: given, as = signIn('octocat'), enabled = true } = {}) {
  const db = given ?? (await open());
  const state = {
    account: as.account,
    settings: { historyEnabled: enabled, historyDays: 365 },
    prunedAt: 0,
    now: T0,
    lookups: [],
    messages: [],
  };
  const service = () =>
    new HistoryService({
      db: async () => db,
      settings: async () => ({ ...state.settings }),
      account: async () => state.account,
      prunedAt: async () => state.prunedAt,
      setPrunedAt: async (ms) => {
        state.prunedAt = ms;
      },
      now: () => state.now,
    });
  const world = { db, state, background: service() };
  /** A new background (the event page was suspended and woke up): nothing kept in memory. */
  world.wake = () => {
    world.background = service();
  };
  const send = async (m) => {
    state.messages.push(m);
    return structuredClone(await world.background.serve(structuredClone(m)));
  };
  world.recorder = (summary = as.summary, on = enabled) => {
    const rec = new Recorder(send);
    rec.configure({ enabled: on, account: summary });
    return rec;
  };
  return world;
}
/** A pasted token: the summary the inbox gets, and what the background knows of it. */
const pasted = (hash, state, login = 'pat-user') => ({
  summary: { kind: 'pat', id: `pat:${hash}`, access: '' },
  account: {
    id: `pat:${hash}`,
    tokenHash: hash,
    lookUp: async () => {
      state.lookups.push(hash);
      return login;
    },
  },
});
const idsOf = (records) => records.map((r) => r.id).sort();

test('recorder: a sign-in files history under its login, without asking GitHub', async () => {
  const w = await historyWorld();
  const rec = w.recorder();
  rec.seen([apiThread(9001), apiThread(9002)], () => ({}));
  const read = await rec.load();
  assert.equal(read.status, 'ready');
  assert.equal(read.account, 'octocat');
  assert.deepEqual(idsOf(read.records), ['9001', '9002']);
  assert.deepEqual(w.state.lookups, []);
  assert.equal(await cachedLogin(w.db, await sha256('octocat')), null, 'no login remembered under any hash');
  // Another account signs in: its own history, and the old one's is not shown.
  const other = signIn('someone-else');
  w.state.account = other.account;
  const rec2 = w.recorder(other.summary);
  rec2.seen([apiThread(9003)], () => ({}));
  assert.deepEqual(idsOf((await rec2.load()).records), ['9003']);
  assert.equal((await loadHistory(w.db, 'octocat')).length, 2);
});

test('recorder: a request for an account no longer in use is refused, and nothing is written', async () => {
  const w = await historyWorld();
  const rec = w.recorder();
  w.state.account = signIn('hubot').account; // signed in as someone else in the meantime
  rec.seen([apiThread(9101)], () => ({}));
  rec.stamp(['9101'], 'done');
  assert.deepEqual(await rec.load(), { status: 'unavailable' });
  assert.equal((await loadHistory(w.db, 'octocat')).length, 0);
  assert.equal((await loadHistory(w.db, 'hubot')).length, 0);
  // The page never says which login to write under: a message naming one is not even a field.
  const reply = await w.background.serve({ type: 'history', account: 'oauth:hubot', op: 'load', login: 'octocat' });
  assert.equal(reply.account, 'hubot');
});

test('recorder: a pasted token is looked up once and remembered by hash; another token is asked again', async () => {
  const db = await open();
  const w = await historyWorld({ db });
  const one = pasted('hash-one', w.state);
  w.state.account = one.account;
  const rec = w.recorder(one.summary);
  // Several requests at once: still one GET /user (the background takes them one at a time).
  rec.seen([apiThread(9201)], () => ({}));
  rec.stamp(['9201'], 'opened');
  rec.seen([apiThread(9202)], () => ({}));
  assert.equal((await rec.load()).account, 'pat-user');
  assert.deepEqual(w.state.lookups, ['hash-one']);
  assert.equal(await cachedLogin(db, 'hash-one'), 'pat-user');
  // The background was suspended and woke up, and a new inbox page: from the database.
  w.wake();
  assert.equal((await w.recorder(one.summary).load()).account, 'pat-user');
  assert.deepEqual(w.state.lookups, ['hash-one']);
  // Another token: asked again.
  const two = pasted('hash-two', w.state, 'other');
  w.state.account = two.account;
  assert.equal((await w.recorder(two.summary).load()).account, 'other');
  assert.deepEqual(w.state.lookups, ['hash-one', 'hash-two']);
});

test('recorder: GitHub could not be asked whose the token is: nothing filed, asked again next time', async () => {
  const w = await historyWorld();
  let fail = true;
  w.state.account = {
    id: 'pat:h',
    tokenHash: 'h',
    lookUp: async () => {
      w.state.lookups.push('h');
      if (fail) throw new Error('offline');
      return 'pat-user';
    },
  };
  const rec = w.recorder({ kind: 'pat', id: 'pat:h', access: '' });
  rec.seen([apiThread(9301)], () => ({}));
  assert.deepEqual(await rec.load(), { status: 'no-account' });
  fail = false;
  rec.seen([apiThread(9301)], () => ({}));
  assert.deepEqual(idsOf((await rec.load()).records), ['9301']);
  assert.equal(w.state.lookups.length, 3);
});

test('recorder: writes stay in order, and this page hears of each one stored', async () => {
  const w = await historyWorld();
  const rec = w.recorder();
  let heard = 0;
  rec.subscribe(() => heard++);
  rec.seen([apiThread(9401)], () => ({}));
  rec.enriched([apiThread(9401)], () => ({
    url: 'https://github.com/acme/rocket/pull/9401',
    author: 'alice',
    state: 'merged',
  }));
  rec.stamp(['9401'], 'done');
  const [r] = (await rec.load()).records;
  assert.equal(r.url, 'https://github.com/acme/rocket/pull/9401');
  assert.equal(r.author, 'alice');
  assert.equal(r.state, 'merged');
  assert.equal(r.doneAt, T0);
  assert.equal(heard, 3);
});

test('recorder: a long list goes in batches, the first of them applying retention', async () => {
  const w = await historyWorld();
  const rec = w.recorder();
  const threads = Array.from({ length: MAX_BATCH * 2 + 7 }, (_, i) => apiThread(20_000 + i));
  let heard = 0;
  rec.subscribe(() => heard++);
  rec.seen(threads, () => ({}));
  assert.equal((await rec.load()).records.length, threads.length);
  assert.equal(heard, 1, 'subscribers hear of the list once');
  const seenMessages = w.state.messages.filter((m) => m.op === 'seen');
  assert.deepEqual(
    seenMessages.map((m) => [m.sightings.length, m.start]),
    [
      [MAX_BATCH, true],
      [MAX_BATCH, false],
      [7, false],
    ],
  );
});

test('history off: nothing is written or read, whatever the page sends', async () => {
  const w = await historyWorld({ enabled: true });
  const rec = w.recorder();
  w.state.settings.historyEnabled = false; // the page hasn't heard yet
  rec.seen([apiThread(9501)], () => ({}));
  assert.deepEqual(await rec.load(), { status: 'no-account' });
  assert.equal((await loadHistory(w.db, 'octocat')).length, 0);
  // A page that knows it is off sends nothing at all.
  const before = w.state.messages.length;
  w.recorder(undefined, false).seen([apiThread(9502)], () => ({}));
  assert.equal(w.state.messages.length, before);
});

test('history turned off while a write is under way: the database ends up empty', async () => {
  const w = await historyWorld();
  const rec = w.recorder();
  // The write gets past the setting (on) and then waits for the account: under way.
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  const account = w.state.account;
  let reached;
  const underWay = new Promise((r) => {
    reached = r;
  });
  w.state.account = undefined;
  Object.defineProperty(w.state, 'account', {
    get: () => {
      reached();
      return gate.then(() => account);
    },
  });
  rec.seen(
    Array.from({ length: 300 }, (_, i) => apiThread(30_000 + i)),
    () => ({}),
  );
  await underWay;
  // Now the setting goes off and the background is told (storage.onChanged); another write follows.
  w.state.settings.historyEnabled = false;
  const cleared = w.background.clear();
  rec.seen([apiThread(30_999)], () => ({}));
  release();
  await cleared;
  await rec.load();
  assert.equal((await loadHistory(w.db, 'octocat')).length, 0);
});

test('retention: when an inbox page starts, then at most once a day, remembered across a suspension', async () => {
  const w = await historyWorld();
  w.state.settings.historyDays = 30;
  // Seen 40 days ago, by an earlier version of the inbox.
  await recordSeen(w.db, 'octocat', [seen({ id: '777' })], T0 - 40 * DAY_MS);
  const rec = w.recorder();
  rec.seen([apiThread(9601)], () => ({}));
  assert.deepEqual(idsOf((await rec.load()).records), ['9601'], 'the first list of a page prunes');
  assert.equal(w.state.prunedAt, T0);
  await recordSeen(w.db, 'octocat', [seen({ id: '778' })], T0 - 40 * DAY_MS);
  w.wake();
  // Another page starting moments later (a reload): it ran just now.
  w.state.now = T0 + 30_000;
  const reloaded = w.recorder();
  reloaded.seen([apiThread(9601)], () => ({}));
  await reloaded.load();
  // The same page's later lists, within the day.
  w.state.now = T0 + 60 * 60_000;
  rec.seen([apiThread(9601)], () => ({}));
  assert.ok(idsOf((await rec.load()).records).includes('778'), 'not again within the day');
  w.state.now = T0 + DAY_MS + 1;
  rec.seen([apiThread(9601)], () => ({}));
  assert.ok(!idsOf((await rec.load()).records).includes('778'), 'a day later it runs again');
});

// ---------------------------------------------------------------- what the background stores

const msg = (op) => ({ type: 'history', account: 'oauth:octocat', ...op });
const sighting = (over = {}) => ({ ...seen({ id: '4242' }), ...over });

test('checkHistoryMessage(): refuses what is not well-formed', () => {
  const refused = [
    null,
    'seen',
    { ...msg({ op: 'load' }), type: 'github-api' },
    { type: 'history', op: 'load' },
    { type: 'history', account: 7, op: 'load' },
    msg({ op: 'drop-everything' }),
    msg({ op: 'stamp', ids: ['1'], stamp: 'deleted' }),
    msg({ op: 'stamp', ids: ['../../x'], stamp: 'done' }),
    msg({ op: 'stamp', ids: [1], stamp: 'done' }),
    msg({ op: 'stamp', ids: '1', stamp: 'done' }),
    msg({ op: 'stamp', ids: Array.from({ length: MAX_BATCH + 1 }, (_, i) => String(i + 1)), stamp: 'done' }),
    msg({ op: 'seen', sightings: [sighting({ id: 'abc' })] }),
    msg({ op: 'seen', sightings: [sighting({ title: 5 })] }),
    msg({ op: 'seen', sightings: [sighting({ number: -1 })] }),
    msg({ op: 'seen', sightings: [sighting({ number: 1.5 })] }),
    msg({ op: 'seen', sightings: [sighting({ unread: 'yes' })] }),
    msg({ op: 'seen', sightings: [sighting({ updatedAt: 'yesterday' })] }),
    msg({ op: 'seen', sightings: [sighting({ repo: undefined })] }),
    msg({ op: 'seen', sightings: [sighting({ author: {} })] }),
    msg({ op: 'seen', sightings: [null] }),
    msg({ op: 'seen', sightings: Array.from({ length: MAX_BATCH + 1 }, (_, i) => sighting({ id: String(i + 1) })) }),
    msg({ op: 'info', patches: [{ id: '1', author: ['x'] }] }),
    msg({ op: 'info', patches: [{ id: 'x' }] }),
  ];
  for (const raw of refused)
    assert.throws(() => checkHistoryMessage(raw), HistoryRefused, JSON.stringify(raw)?.slice(0, 120));
});

test('checkHistoryMessage(): text is cut, URLs only on github.com, unknown states and extra fields dropped', () => {
  const m = checkHistoryMessage(
    msg({
      op: 'seen',
      sightings: [
        sighting({
          title: 'x'.repeat(5000),
          author: 'a'.repeat(500),
          url: 'javascript:alert(1)',
          canonicalUrl: 'https://evil.example/acme/rocket/issues/1',
          state: 'pwned',
          account: 'someone-else',
          firstSeen: 0,
          doneAt: 1,
        }),
      ],
      start: 'yes',
    }),
  );
  const [s] = m.sightings;
  assert.equal(s.title.length, 1024);
  assert.equal(s.author.length, 200);
  assert.equal(s.url, 'https://github.com/acme/rocket', "the repository's page instead");
  assert.equal('canonicalUrl' in s, false);
  assert.equal('state' in s, false);
  assert.deepEqual(Object.keys(s).sort(), [
    'author',
    'id',
    'number',
    'reason',
    'repo',
    'title',
    'type',
    'unread',
    'updatedAt',
    'url',
  ]);
  assert.equal(m.start, false);
  const p = checkHistoryMessage(
    msg({ op: 'info', patches: [{ id: '1', url: 'https://github.com.evil.example/x', state: 'merged', extra: 1 }] }),
  ).patches[0];
  assert.deepEqual(p, { id: '1', state: 'merged' });
  assert.deepEqual(checkHistoryMessage(msg({ op: 'load', extra: 1 })), {
    type: 'history',
    account: 'oauth:octocat',
    op: 'load',
  });
});

test('the background refuses a bad message without touching the database', async () => {
  const w = await historyWorld();
  const reply = await w.background.serve(msg({ op: 'stamp', ids: ['../../user'], stamp: 'done' }));
  assert.equal(reply.ok, false);
  assert.match(reply.error, /^Refused by the extension/);
  assert.equal((await loadHistory(w.db, 'octocat')).length, 0);
});
