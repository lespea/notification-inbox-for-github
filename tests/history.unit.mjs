// Unit tests for the notification history store (src/lib/history.ts) and the recorder that files
// what the inbox sees under an account (src/lib/recorder.ts): `just unit`.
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

// ---------------------------------------------------------------- the recorder: whose history it is

/** A thread as the API lists it. */
const apiThread = (id, title = `Thread ${id}`) => ({
  id: String(id),
  unread: true,
  reason: 'mention',
  updated_at: iso(T0),
  subject: { title, type: 'Issue', url: `https://api.github.com/repos/acme/rocket/issues/${id}` },
  repository: { full_name: 'acme/rocket', owner: { avatar_url: '' } },
});
/** A recorder on the shared (fake) IndexedDB, and a way to wait until its writes are done. */
async function recorderUnderTest(config) {
  const rec = new Recorder();
  const lookups = [];
  rec.configure({
    enabled: true,
    days: 365,
    login: async () => {
      lookups.push('GET /user');
      return 'pat-user';
    },
    ...config,
  });
  const db = await rec.db();
  /** The records of `account` once they number `n` (writes run in the background). */
  const recordsOf = async (account, n) => {
    for (let i = 0; i < 100; i++, await new Promise((r) => setTimeout(r, 5))) {
      const rows = await loadHistory(db, account);
      if (rows.length >= n) return rows;
    }
    return loadHistory(db, account);
  };
  return { rec, db, lookups, recordsOf };
}
const login = (name) => ({ kind: 'login', login: name });

test('recorder: a sign-in files history under its login, without asking GitHub or hashing anything', async () => {
  await clearHistory(await openHistory());
  const { rec, db, lookups, recordsOf } = await recorderUnderTest({ identity: login('oauth-user') });
  assert.equal(await rec.account(), 'oauth-user');
  rec.seen([apiThread(9001)], () => ({}));
  assert.deepEqual(
    (await recordsOf('oauth-user', 1)).map((r) => r.id),
    ['9001'],
  );
  // The access token is renewed every few hours: the identity stays the same login.
  const before = rec.account();
  rec.configure({ enabled: true, days: 365, identity: login('oauth-user'), login: async () => 'x' });
  assert.equal(rec.account(), before, 'a renewal keeps the account (same lookup, nothing asked)');
  rec.seen([apiThread(9001), apiThread(9002)], () => ({}));
  assert.equal((await recordsOf('oauth-user', 2)).length, 2);
  // Another account signs in: its own history.
  rec.configure({ enabled: true, days: 365, identity: login('someone-else'), login: async () => 'x' });
  assert.equal(await rec.account(), 'someone-else');
  rec.seen([apiThread(9003)], () => ({}));
  assert.deepEqual(
    (await recordsOf('someone-else', 1)).map((r) => r.id),
    ['9003'],
  );
  assert.equal((await loadHistory(db, 'oauth-user')).length, 2);
  assert.deepEqual(lookups, [], 'GitHub was never asked who the user is');
  assert.equal(await cachedLogin(db, await sha256('oauth-user')), null, 'no login remembered under any hash');
  // No credential: nothing is filed anywhere.
  rec.configure({ enabled: true, days: 365, identity: null, login: async () => 'x' });
  assert.equal(await rec.account(), null);
});

test('recorder: a pasted token is looked up once and remembered by hash; another token is asked again', async () => {
  await clearHistory(await openHistory());
  // The recorder is given the token's hash (AccountSummary.tokenHash), never the token.
  const [one, two] = await Promise.all([sha256('pat-one'), sha256('pat-two')]);
  const { rec, db, lookups } = await recorderUnderTest({ identity: { kind: 'token', hash: one } });
  assert.equal(await rec.account(), 'pat-user');
  assert.equal(await rec.account(), 'pat-user');
  assert.deepEqual(lookups, ['GET /user']);
  assert.equal(await cachedLogin(db, one), 'pat-user');
  // A fresh page (new recorder) with the same token: from the cache.
  const again = await recorderUnderTest({ identity: { kind: 'token', hash: one } });
  assert.equal(await again.rec.account(), 'pat-user');
  assert.deepEqual(again.lookups, []);
  rec.configure({
    enabled: true,
    days: 365,
    identity: { kind: 'token', hash: two },
    login: async () => 'other',
  });
  assert.equal(await rec.account(), 'other');
  // Switching from the token to a sign-in of the same user: the login, as it is.
  rec.configure({ enabled: true, days: 365, identity: login('pat-user'), login: async () => 'never' });
  assert.equal(await rec.account(), 'pat-user');
});
