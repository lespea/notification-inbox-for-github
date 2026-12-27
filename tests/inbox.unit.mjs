// Unit tests for what the inbox lists (fetchInbox()): `just unit`. No dependencies and no network.
//
// They run the real API client against the fake GitHub, with chosen requests failing. The source is
// imported as it is (see unit.mjs), which is why fetch-inbox.ts imports api.ts with its extension.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { GitHub } from '../src/lib/api.ts';
import { fetchInbox } from '../src/lib/fetch-inbox.ts';
import { createFakeGitHub } from './fake-github.mjs';

const DONE = { workflow: 'done', showRead: false };
const READ = { workflow: 'read', showRead: false };
const SHOW_READ = { workflow: 'read', showRead: true };

let fake;
let gh;
/** Paths (with query) of the requests sent, in order. */
let sent;
/** path -> the status it is answered with instead, or an Error fetch() rejects with. */
let failing;
/** Two threads that are read, so that only being kept lists them. */
let opened;
let other;
const { warn } = console;
const realFetch = globalThis.fetch;

beforeEach(() => {
  fake = createFakeGitHub();
  gh = new GitHub('unit-test-token', { retries: 0 });
  sent = [];
  failing = new Map();
  [opened, other] = fake.threads.filter((t) => !t.done);
  opened.unread = false;
  other.unread = false;
  console.warn = () => {}; // each failed request is logged; expected here
  globalThis.fetch = async (url, opts = {}) => {
    const path = String(url).replace('https://api.github.com', '');
    sent.push(path);
    const fail = failing.get(path);
    if (fail instanceof Error) throw fail;
    if (fail) return new Response('{"message":"Simulated"}', { status: fail });
    const r = fake.handle(opts.method ?? 'GET', String(url), opts.body ?? null, opts.headers);
    return new Response(r.body, { status: r.status, headers: r.headers });
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
  console.warn = warn;
});

const threadPath = (t) => `/notifications/threads/${t.id}`;
const ALL_LIST = '/notifications?all=true&per_page=50';
const kept = (...threads) => Object.fromEntries(threads.map((t) => [t.id, Date.now()]));
const find = (r, t) => r.items.find((n) => n.id === t.id);
/** What the page lists already: copies, as the inbox has them. */
const page =
  (...threads) =>
  (id) =>
    structuredClone(threads.find((t) => t.id === id));

test('unread threads are listed, plus the kept ones GitHub has as read', async () => {
  const r = await fetchInbox(gh, DONE, kept(opened));
  const unread = fake.threads.filter((t) => t.unread && !t.done);
  assert.deepEqual(r.items.map((n) => n.id).sort(), [...unread, opened].map((t) => t.id).sort());
  assert.deepEqual([r.gone, r.failed, r.truncated], [[], [], false]);
  assert.ok(!sent.includes(ALL_LIST));
});

for (const fail of [502, 403, new TypeError('NetworkError')]) {
  test(`refresh, one kept thread fails (${fail}): the row the page has stays, the rest is fresh`, async () => {
    const before = page(opened, other);
    failing.set(threadPath(opened), fail);
    other.subject.title = 'Renamed since';
    const r = await fetchInbox(gh, DONE, kept(opened, other), before);
    assert.deepEqual(find(r, opened), before(opened.id));
    assert.equal(find(r, other).subject.title, 'Renamed since');
    assert.deepEqual([r.gone, r.failed], [[], []]);
    assert.ok(!sent.includes(ALL_LIST), 'nothing more is asked for');
  });
}

test('a row that stays is shown as read: GitHub just left it out of the unread list', async () => {
  failing.set(threadPath(opened), 502);
  const r = await fetchInbox(gh, DONE, kept(opened), page({ ...opened, unread: true }));
  assert.equal(find(r, opened).unread, false);
});

test('new inbox, one kept thread fails: it is taken from the list of all notifications', async () => {
  failing.set(threadPath(opened), 502);
  const r = await fetchInbox(gh, DONE, kept(opened, other));
  assert.equal(find(r, opened).subject.title, opened.subject.title);
  assert.ok(find(r, other));
  assert.equal(r.items.length, new Set(r.items.map((n) => n.id)).size, 'nothing twice');
  assert.deepEqual([r.gone, r.failed], [[], []]);
  assert.equal(sent.filter((p) => p === ALL_LIST).length, 1);
});

test('new inbox, and that list fails too: the thread is reported, not forgotten; the rest is listed', async () => {
  failing.set(threadPath(opened), 502);
  failing.set(ALL_LIST, 502);
  const r = await fetchInbox(gh, DONE, kept(opened, other));
  assert.ok(find(r, other));
  assert.deepEqual([r.gone, r.failed], [[], [opened.id]]);
});

for (const status of [404, 410]) {
  test(`a kept thread GitHub no longer has (${status}) is gone, even if the page lists it`, async () => {
    failing.set(threadPath(opened), status);
    const r = await fetchInbox(gh, DONE, kept(opened, other), page(opened));
    assert.equal(find(r, opened), undefined);
    assert.deepEqual([r.gone, r.failed], [[opened.id], []]);
  });
}

test('read workflow: restored threads survive a failure in the same way', async () => {
  failing.set(threadPath(opened), 502);
  assert.ok(find(await fetchInbox(gh, READ, kept(opened), page(opened)), opened));
  assert.ok(find(await fetchInbox(gh, READ, kept(opened)), opened));
});

test('with read threads listed, the list of all is not asked for again', async () => {
  opened.done = true; // restored: the lists don't have it any more
  failing.set(threadPath(opened), 502);
  const r = await fetchInbox(gh, SHOW_READ, kept(opened));
  assert.deepEqual(r.failed, [opened.id]);
  assert.equal(sent.filter((p) => p === ALL_LIST).length, 1);
});

test('the unread list failing still fails the whole fetch', async () => {
  failing.set('/notifications?all=false&per_page=50', 502);
  await assert.rejects(fetchInbox(gh, DONE, kept(opened), page(opened)), { status: 502 });
});

test('kept threads are asked for while the list is coming; one that is in the list is taken from there', async () => {
  opened.unread = true; // something new happened in it
  failing.set(threadPath(opened), 404); // whatever its own request says
  const r = await fetchInbox(gh, DONE, kept(opened, other));
  assert.equal(r.items.filter((n) => n.id === opened.id).length, 1);
  assert.equal(find(r, opened).unread, true);
  assert.ok(find(r, other));
  assert.deepEqual([r.gone, r.failed], [[], []]);
});

test('the list fails: kept threads still waiting for their turn are not asked for', async () => {
  failing.set('/notifications?all=false&per_page=50', 502);
  const many = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [String(70_000 + i), Date.now()]));
  await assert.rejects(fetchInbox(gh, DONE, many), { status: 502 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(sent.length < 30, `${sent.length} requests`);
});

test('progress counts the pages and the kept threads, from the first page on, and reaches the total', async () => {
  failing.set(threadPath(opened), 404);
  failing.set(threadPath(other), 502); // one that fails is over too
  const told = [];
  await fetchInbox(gh, DONE, kept(opened, other), page(other), (...p) => told.push(p));
  assert.ok(told.length > 0);
  assert.ok(told.every(([done, total], i) => total === 3 && done >= 1 && (!i || done > told[i - 1][0])));
  assert.deepEqual(told.at(-1), [3, 3]);
});

test('no progress is told once the list has failed', async () => {
  failing.set('/notifications?all=false&per_page=50', 502);
  const told = [];
  await assert.rejects(fetchInbox(gh, DONE, kept(opened, other), page(), (...p) => told.push(p)));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(told, []);
});
