// Unit tests for the API client, sign-in and credential logic, URL helpers, the reading of a
// thread's timeline and the peek: `just unit`. No
// dependencies and no network.
//
// The TypeScript sources are imported as they are: Node strips the types. That only works for
// modules whose sole TS-only syntax is erasable (type annotations, `import type`), which is why
// src/lib/api.ts, auth.ts, oauth.ts and urls.ts avoid constructor parameter properties and enums
// (and why auth.ts imports its neighbours with the `.ts` extension).
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { activityText, lastItem, newSince, TIMELINE_VARS, toActivity } from '../src/lib/activity.ts';
import { ApiError, GitHub, isThreadId, parseTokenExpiration, pollDue, pollUnread } from '../src/lib/api.ts';
import {
  Auth,
  accessKey,
  accountInfo,
  accountKey,
  activeCredential,
  EARLY_MS,
  needsRefresh,
  newCredential,
  RETRY_MS,
  renewedCredential,
  SIGN_IN_AGAIN,
} from '../src/lib/auth.ts';
import {
  CLIENT_ID,
  LOGIN_URLS,
  loginRequest,
  OAuthError,
  pollForToken,
  refreshAccessToken,
  requestDeviceCode,
  signInErrorText,
} from '../src/lib/oauth.ts';
import { clip, fetchPeek, peekQuery } from '../src/lib/peek.ts';
import { avatarUrl, githubUrl, repoUrl, subjectHtmlUrl } from '../src/lib/urls.ts';
import { createFakeGitHub } from './fake-github.mjs';

const API = 'https://api.github.com';
const TOKEN = 'unit-test-token';

/** Every request that reached fetch(), in order. */
let calls = [];
/** Answers for fetch(), consumed in order; a function gets the call and returns the Response. */
let replies = [];
const realFetch = globalThis.fetch;

const json = (body, status = 200, headers = {}) =>
  new Response([204, 205, 304].includes(status) ? null : JSON.stringify(body), { status, headers });

beforeEach(() => {
  calls = [];
  replies = [];
  globalThis.fetch = async (url, opts = {}) => {
    const call = { url: String(url), method: opts.method ?? 'GET', headers: { ...opts.headers }, opts };
    calls.push(call);
    const reply = replies.shift();
    assert.ok(reply, `unexpected request: ${call.method} ${call.url}`);
    return typeof reply === 'function' ? reply(call) : reply;
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

// ---------------------------------------------------------------- the token only goes to api.github.com

test('req() sends the token to api.github.com, for paths and full URLs', async () => {
  replies.push(json({ ok: 1 }), json({ ok: 2 }));
  const gh = new GitHub(TOKEN);
  await gh.req('GET', '/user');
  await gh.req('GET', `${API}/repos/acme/rocket/releases/1`);
  assert.deepEqual(
    calls.map((c) => c.url),
    [`${API}/user`, `${API}/repos/acme/rocket/releases/1`],
  );
  for (const c of calls) assert.equal(c.headers.Authorization, `Bearer ${TOKEN}`);
});

test('req() refuses every other origin before fetching', async () => {
  const gh = new GitHub(TOKEN);
  const hostile = [
    'https://evil.example/notifications',
    'https://api.github.com.evil.example/',
    'https://api.github.com@evil.example/',
    'https://evil.example/https://api.github.com/',
    'http://api.github.com/',
    'https://api.github.com:8443/',
    'https://API.GITHUB.COM.evil.example/user',
    'https://github.com/',
    'https://uploads.github.com/',
    'https://user:pass@api.github.com/user',
    '//evil.example/user',
    '\\\\evil.example\\user',
    'httpx://api.github.com/user',
    'javascript:alert(1)',
    'data:text/plain,hi',
    'https://',
  ];
  for (const url of hostile) {
    await assert.rejects(
      gh.req('GET', url),
      (e) => e instanceof ApiError && e.status === 0 && !e.message.includes(TOKEN),
      url,
    );
  }
  assert.equal(calls.length, 0, 'nothing reached fetch()');
});

test('listNotifications() does not follow a Link header that leaves api.github.com', async () => {
  replies.push(json([{ id: '1' }], 200, { Link: '<https://evil.example/notifications?page=2>; rel="next"' }));
  await assert.rejects(new GitHub(TOKEN).listNotifications(), (e) => e instanceof ApiError && e.status === 0);
  assert.deepEqual(
    calls.map((c) => c.url),
    [`${API}/notifications?all=false&per_page=50`],
  );
});

test('listNotifications() follows api.github.com Link headers', async () => {
  replies.push(
    json([{ id: '1' }], 200, { Link: `<${API}/notifications?all=false&per_page=50&page=2>; rel="next"` }),
    json([{ id: '2' }]),
  );
  const { items, truncated } = await new GitHub(TOKEN).listNotifications();
  assert.deepEqual(
    items.map((n) => n.id),
    ['1', '2'],
  );
  assert.equal(truncated, false);
  assert.equal(calls[1].url, `${API}/notifications?all=false&per_page=50&page=2`);
});

test('getJson() refuses a release URL that is not on api.github.com', async () => {
  await assert.rejects(new GitHub(TOKEN).getJson('https://evil.example/repos/acme/rocket/releases/1'), ApiError);
  assert.equal(calls.length, 0);
});

test('req() refuses a response that was redirected to another origin', async () => {
  const redirected = (url) => {
    const res = json({ secret: true });
    Object.defineProperty(res, 'url', { value: url });
    return res;
  };
  replies.push(redirected('https://evil.example/landing'), redirected(`${API}/repositories/1/releases/1`));
  const gh = new GitHub(TOKEN);
  await assert.rejects(gh.req('GET', '/repos/old/name/releases/1'), /redirected away from api\.github\.com/);
  assert.deepEqual(await gh.getJson('/repos/old/name/releases/1'), { secret: true });
});

test('errors carry the status and the API message', async () => {
  replies.push(json({ message: 'Bad credentials' }, 401));
  await assert.rejects(
    new GitHub(TOKEN).user(),
    (e) => e instanceof ApiError && e.status === 401 && e.message === 'GET /user: 401 Bad credentials',
  );
});

test('user(): scopes, and the expiration date GitHub reports for a token that has one', async () => {
  replies.push(
    json({ login: 'octocat' }, 200, {
      'X-OAuth-Scopes': 'notifications, repo',
      'GitHub-Authentication-Token-Expiration': '2026-12-30 08:00:00 UTC',
    }),
    json({ login: 'octocat' }, 200, { 'X-OAuth-Scopes': 'notifications' }),
  );
  assert.deepEqual(await new GitHub(TOKEN).user(), {
    login: 'octocat',
    scopes: ['notifications', 'repo'],
    expiration: '2026-12-30 08:00:00 UTC',
  });
  assert.deepEqual(await new GitHub(TOKEN).user(), { login: 'octocat', scopes: ['notifications'], expiration: null });
});

test('parseTokenExpiration reads the forms GitHub sends, and nothing else', () => {
  const at = Date.UTC(2026, 11, 30, 8, 0, 0);
  assert.equal(parseTokenExpiration('2026-12-30 08:00:00 UTC'), at);
  assert.equal(parseTokenExpiration(' 2026-12-30 08:00:00 UTC '), at);
  assert.equal(parseTokenExpiration('2026-12-30 01:00:00 -0700'), at);
  assert.equal(parseTokenExpiration('2026-12-30 09:00:00 +01:00'), at);
  assert.equal(parseTokenExpiration('2026-12-30T08:00:00Z'), at);
  assert.equal(parseTokenExpiration('2026-12-30 08:00:00'), at, 'no zone: UTC');
  assert.equal(parseTokenExpiration('next Tuesday'), null);
  assert.equal(parseTokenExpiration('2026-13-45 08:00:00 UTC'), null);
  assert.equal(parseTokenExpiration(''), null);
});

// ---------------------------------------------------------------- rate limits

const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);
const rateLimited = (status, headers) =>
  json({ message: 'You have exceeded a secondary rate limit.' }, status, headers);
/** Run everything that is ready (promise callbacks, the fake fetch) without moving the mocked clock. */
const settle = async () => {
  for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
};
/** A client on a mocked clock, the seconds its onWait hook was called with, and a way to pass time. */
function onMockedClock(t, options = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
  const waits = [];
  const gh = new GitHub(TOKEN, { ...options, onWait: (s) => waits.push(s) });
  const advance = async (seconds) => {
    t.mock.timers.tick(seconds * 1000);
    await settle();
  };
  return { gh, waits, advance };
}

test('a rate-limited request pauses the whole client, then is retried', async (t) => {
  const { gh, waits, advance } = onMockedClock(t);
  replies.push(rateLimited(403, { 'Retry-After': '30' }), json(null, 204), json(null, 204));
  const first = gh.markDone('1');
  await settle();
  assert.deepEqual(waits, [30]);
  const second = gh.markDone('2'); // starts during the pause
  await advance(29);
  assert.equal(calls.length, 1, 'nothing is sent while paused');
  await advance(1);
  await Promise.all([first, second]);
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`).sort(), [
    `DELETE ${API}/notifications/threads/1`,
    `DELETE ${API}/notifications/threads/1`,
    `DELETE ${API}/notifications/threads/2`,
  ]);
  assert.deepEqual(waits, [30], 'onWait is called once per pause');
});

test('requests rate-limited together share one pause and one onWait call', async (t) => {
  const { gh, waits, advance } = onMockedClock(t);
  const limited = () => rateLimited(429, { 'Retry-After': '5' });
  replies.push(limited(), limited(), limited(), json(null, 205), json(null, 205), json(null, 205));
  const all = Promise.all(['1', '2', '3'].map((id) => gh.markRead(id)));
  await settle();
  assert.equal(calls.length, 3);
  assert.deepEqual(waits, [5]);
  await advance(5);
  await all;
  assert.equal(calls.length, 6);
  assert.deepEqual(waits, [5]);
});

test('a rate-limited request is retried at most `retries` times', async (t) => {
  const { gh, waits, advance } = onMockedClock(t, { retries: 2 });
  replies.push(...[1, 2, 3].map(() => rateLimited(429, { 'Retry-After': '2' })));
  const failed = assert.rejects(
    gh.markDone('1'),
    (e) =>
      e instanceof ApiError &&
      e.status === 429 &&
      /rate limited by GitHub; the limit resets at .+ \(in 2 s\)/.test(e.message),
  );
  await settle();
  await advance(2);
  await advance(2);
  await failed;
  assert.equal(calls.length, 3);
  assert.deepEqual(waits, [2, 2], 'each new pause is announced');
});

test('retries: 0 fails a rate-limited request straight away', async (t) => {
  const { gh, waits } = onMockedClock(t, { retries: 0 });
  replies.push(rateLimited(429, { 'Retry-After': '1' }));
  await assert.rejects(gh.markDone('1'), (e) => e instanceof ApiError && e.status === 429);
  assert.equal(calls.length, 1);
  assert.deepEqual(waits, []);
});

test('an exhausted primary limit that resets soon is waited out', async (t) => {
  const { gh, waits, advance } = onMockedClock(t);
  const reset = String(NOW / 1000 + 10);
  replies.push(
    rateLimited(403, { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': reset }),
    json({ login: 'octocat' }),
  );
  const user = gh.user();
  await settle();
  assert.deepEqual(waits, [11], 'until the reset, plus a second of slack');
  await advance(10);
  assert.equal(calls.length, 1);
  await advance(1);
  assert.equal((await user).login, 'octocat');
});

test('a limit that resets beyond the cap fails with the reset time instead of waiting', async (t) => {
  const { gh, waits } = onMockedClock(t);
  const reset = String(NOW / 1000 + 34 * 60 + 30);
  replies.push(rateLimited(403, { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': reset }));
  await assert.rejects(
    gh.user(),
    (e) =>
      e instanceof ApiError &&
      e.status === 403 &&
      /^GET \/user: 403 rate limited by GitHub; the limit resets at .+ \(in 35 min\)$/.test(e.message),
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(waits, []);
});

test('rate-limit waits: an HTTP-date Retry-After, and a minute when GitHub gives no hint', async (t) => {
  const { gh, waits, advance } = onMockedClock(t);
  replies.push(
    rateLimited(429, { 'Retry-After': new Date(NOW + 20_000).toUTCString() }),
    // Requests remain, so the (always present) reset time says nothing about this limit.
    rateLimited(429, { 'X-RateLimit-Remaining': '4000', 'X-RateLimit-Reset': String(NOW / 1000 + 3000) }),
    json({ login: 'octocat' }),
  );
  const user = gh.user();
  await settle();
  assert.deepEqual(waits, [20]);
  await advance(20);
  assert.deepEqual(waits, [20, 60]);
  await advance(60);
  assert.equal((await user).login, 'octocat');
});

test('an ordinary 403 is not treated as a rate limit', async (t) => {
  const { gh, waits } = onMockedClock(t);
  replies.push(json({ message: 'Resource not accessible' }, 403, { 'X-RateLimit-Remaining': '4999' }));
  await assert.rejects(
    gh.user(),
    (e) => e instanceof ApiError && e.message === 'GET /user: 403 Resource not accessible',
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(waits, []);
});

test('new GitHub(token) retries rate limits by default', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
  replies.push(rateLimited(429, { 'Retry-After': '3' }), json({ login: 'octocat' }));
  const user = new GitHub(TOKEN).user();
  await settle();
  t.mock.timers.tick(3000);
  assert.equal((await user).login, 'octocat');
});

test('thread requests refuse an id that is not all digits, before fetching', async () => {
  const gh = new GitHub(TOKEN);
  const hostile = ['../../user', '7/../../../user', '7?x=1', '7#x', ' 7', '', '7/subscription', '%2e%2e', 7, null];
  for (const id of hostile) {
    for (const request of [
      () => gh.getThread(id),
      () => gh.markRead(id),
      () => gh.markDone(id),
      () => gh.unsubscribe(id),
      () => gh.resubscribe(id),
    ]) {
      await assert.rejects(request(), (e) => e instanceof ApiError && e.status === 0, JSON.stringify(id));
    }
  }
  assert.equal(calls.length, 0, 'nothing reached fetch()');
  assert.ok(isThreadId('7') && isThreadId('12345678901234567890'));
});

// ---------------------------------------------------------------- conditional thread requests

const thread = (extra = {}) => ({ id: '7', unread: true, subject: { title: 'Crash on startup' }, ...extra });
const sentEtags = () => calls.map((c) => c.headers['If-None-Match']);

test('getThread() revalidates with If-None-Match and answers a 304 with a fresh copy', async () => {
  replies.push(json(thread(), 200, { ETag: 'W/"v1"' }), json(null, 304, { ETag: 'W/"v1"' }), json(null, 304));
  const gh = new GitHub(TOKEN);
  const first = await gh.getThread('7');
  assert.deepEqual(first, thread());
  first.unread = false; // callers change the objects they get
  first.subject.title = 'changed';
  const second = await gh.getThread('7');
  const third = await gh.getThread('7');
  assert.deepEqual(sentEtags(), [undefined, 'W/"v1"', 'W/"v1"']);
  assert.deepEqual(second, thread(), 'the cached copy is what GitHub sent, not what the caller made of it');
  assert.deepEqual(third, thread());
  assert.notEqual(second, first);
  assert.notEqual(third, second);
  assert.notEqual(third.subject, second.subject);
});

test('getThread() replaces the cached copy when the thread changed', async () => {
  replies.push(
    json(thread(), 200, { ETag: 'W/"v1"' }),
    json(thread({ unread: false }), 200, { ETag: 'W/"v2"' }),
    json(null, 304),
  );
  const gh = new GitHub(TOKEN);
  await gh.getThread('7');
  assert.equal((await gh.getThread('7')).unread, false);
  assert.equal((await gh.getThread('7')).unread, false);
  assert.deepEqual(sentEtags(), [undefined, 'W/"v1"', 'W/"v2"']);
});

test('markDone() forgets the cached thread', async () => {
  replies.push(json(thread(), 200, { ETag: 'W/"v1"' }), json(null, 204), json(thread(), 200, { ETag: 'W/"v1"' }));
  const gh = new GitHub(TOKEN);
  await gh.getThread('7');
  await gh.markDone('7');
  await gh.getThread('7');
  assert.deepEqual(sentEtags(), [undefined, undefined, undefined]);
});

test('unsubscribe() ignores the thread and resubscribe() takes that back (no DELETE: that mutes)', async () => {
  const sent = [];
  globalThis.fetch = async (url, opts = {}) => {
    sent.push(`${opts.method} ${String(url).replace(API, '')} ${opts.body}`);
    return json({}, 200);
  };
  const gh = new GitHub(TOKEN);
  await gh.unsubscribe('7');
  await gh.resubscribe('7');
  assert.deepEqual(sent, [
    'PUT /notifications/threads/7/subscription {"ignored":true}',
    'PUT /notifications/threads/7/subscription {"ignored":false}',
  ]);
});

for (const status of [404, 410]) {
  test(`a ${status} forgets the cached thread`, async () => {
    replies.push(
      json(thread(), 200, { ETag: 'W/"v1"' }),
      json({ message: 'Gone' }, status),
      json(thread(), 200, { ETag: 'W/"v3"' }),
    );
    const gh = new GitHub(TOKEN);
    await gh.getThread('7');
    await assert.rejects(gh.getThread('7'), (e) => e instanceof ApiError && e.status === status);
    await gh.getThread('7');
    assert.deepEqual(sentEtags(), [undefined, 'W/"v1"', undefined]);
  });
}

test('the thread cache is per thread and per client, and needs an ETag', async () => {
  replies.push(
    json(thread(), 200, { ETag: 'W/"v1"' }),
    json(thread({ id: '8' })),
    json(thread({ id: '8' })),
    json(thread()),
  );
  const gh = new GitHub(TOKEN);
  await gh.getThread('7');
  await gh.getThread('8'); // answered without an ETag: not cached
  await gh.getThread('8');
  await new GitHub(TOKEN).getThread('7');
  assert.deepEqual(sentEtags(), [undefined, undefined, undefined, undefined]);
});

test('a 304 to an unconditional request is still an error', async () => {
  replies.push(json(null, 304));
  await assert.rejects(new GitHub(TOKEN).user(), (e) => e instanceof ApiError && e.status === 304);
});

test('getThread() against the fake GitHub: 304 until the thread changes', async () => {
  const fake = createFakeGitHub();
  const statuses = [];
  globalThis.fetch = async (url, opts = {}) => {
    const r = fake.handle(opts.method ?? 'GET', String(url), opts.body ?? null, opts.headers);
    statuses.push(r.status);
    return new Response(r.body, { status: r.status, headers: r.headers });
  };
  const gh = new GitHub(TOKEN);
  const id = fake.threads.find((t) => t.unread).id;
  const first = await gh.getThread(id);
  const second = await gh.getThread(id);
  assert.deepEqual(statuses, [200, 304]);
  assert.deepEqual(second, first);
  assert.notEqual(second, first);
  await gh.markRead(id);
  assert.equal((await gh.getThread(id)).unread, false);
  assert.equal((await gh.getThread(id)).unread, false);
  assert.deepEqual(statuses, [200, 304, 205, 200, 304]);
  // WebDriver BiDi's header format (tests/firefox.mjs) works too.
  const etag = fake.handle('GET', `${API}/notifications/threads/${id}`, null).headers.ETag;
  const bidi = [{ name: 'If-None-Match', value: { type: 'string', value: etag } }];
  assert.equal(fake.handle('GET', `${API}/notifications/threads/${id}`, null, bidi).status, 304);
});

// ---------------------------------------------------------------- conditional list and count requests

const LIST = `${API}/notifications?all=false&per_page=50`;
const COUNT = `${API}/notifications?per_page=50`;
const nextLink = (url) => ({ Link: `<${url}>; rel="next"` });
const fiftyThreads = () => Array.from({ length: 50 }, (_, i) => ({ id: String(100 + i) }));
const ids = (items) => items.map((n) => n.id);

test('listNotifications() revalidates every page, and a 304 stands for the page as it was', async () => {
  replies.push(
    json([{ id: '1' }], 200, { ETag: 'W/"p1"', ...nextLink(`${LIST}&page=2`) }),
    json([{ id: '2' }], 200, { ETag: 'W/"p2"' }),
    // As GitHub answers: the strong form of the ETag, and no Link header.
    json(null, 304, { ETag: '"p1"' }),
    json(null, 304, { ETag: '"p2"' }),
    json(null, 304),
    json(null, 304),
  );
  const gh = new GitHub(TOKEN);
  const first = await gh.listNotifications();
  const second = await gh.listNotifications();
  assert.deepEqual(second, first);
  assert.notEqual(second.items[0], first.items[0], 'callers mutate threads: each call gives fresh ones');
  assert.deepEqual(ids((await gh.listNotifications()).items), ['1', '2']);
  assert.deepEqual(
    calls.map((c) => c.url.slice(LIST.length)),
    ['', '&page=2', '', '&page=2', '', '&page=2'],
    'an unchanged first page says nothing about the second: it is asked for too',
  );
  assert.deepEqual(sentEtags(), [undefined, undefined, 'W/"p1"', 'W/"p2"', 'W/"p1"', 'W/"p2"']);
  for (const c of calls) assert.equal(c.headers['If-Modified-Since'], undefined, 'GitHub ignores it here');
});

test('listNotifications() takes a changed page, follows its new Link, and forgets pages that are gone', async () => {
  replies.push(
    json([{ id: '1' }], 200, { ETag: 'W/"p1"', ...nextLink(`${LIST}&page=2`) }),
    json([{ id: '2' }], 200, { ETag: 'W/"p2"' }),
    json([{ id: '1' }, { id: '2' }], 200, { ETag: 'W/"p1b"' }), // one page now
    json(null, 304),
    json([{ id: '3' }], 200, { ETag: 'W/"p1c"', ...nextLink(`${LIST}&page=2`) }), // two again
    json([{ id: '1' }], 200, { ETag: 'W/"p2"' }),
  );
  const gh = new GitHub(TOKEN);
  await gh.listNotifications();
  assert.deepEqual(ids((await gh.listNotifications()).items), ['1', '2']);
  assert.deepEqual(ids((await gh.listNotifications()).items), ['1', '2']);
  assert.deepEqual(ids((await gh.listNotifications()).items), ['3', '1']);
  assert.deepEqual(
    sentEtags(),
    [undefined, undefined, 'W/"p1"', 'W/"p1b"', 'W/"p1b"', undefined],
    'the second page was forgotten when the list shrank to one',
  );
});

test('listNotifications() asks for a full last page afresh: a 304 could not say that a page follows it now', async () => {
  replies.push(
    json(fiftyThreads(), 200, { ETag: 'W/"full"' }),
    json(fiftyThreads(), 200, { ETag: 'W/"full"', ...nextLink(`${LIST}&page=2`) }),
    json([{ id: '9' }], 200, { ETag: 'W/"p2"' }),
    json(null, 304), // no longer the last page, so it is revalidated like any other
    json(null, 304),
  );
  const gh = new GitHub(TOKEN);
  assert.equal((await gh.listNotifications()).items.length, 50);
  assert.equal((await gh.listNotifications()).items.length, 51);
  assert.equal((await gh.listNotifications()).items.length, 51);
  assert.deepEqual(sentEtags(), [undefined, undefined, undefined, 'W/"full"', 'W/"p2"']);
});

/** GitHub's list of `count()` threads, answered after a moment; what was asked for, and how many at once. */
function slowList(t, count) {
  const seen = { pages: [], most: 0 };
  let running = 0;
  const real = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = real;
  });
  globalThis.fetch = async (url) => {
    const page = Number(new URL(url).searchParams.get('page') ?? 1);
    seen.pages.push(page);
    seen.most = Math.max(seen.most, ++running);
    await new Promise((resolve) => setTimeout(resolve, 5));
    running--;
    const last = Math.ceil(count() / 50);
    const to = (n, rel) => `<${LIST}&page=${n}>; rel="${rel}"`;
    const items = Array.from({ length: count() }, (_, i) => ({ id: String(i) })).slice((page - 1) * 50, page * 50);
    return json(items, 200, page < last ? { Link: `${to(page + 1, 'next')}, ${to(last, 'last')}` } : {});
  };
  return seen;
}

test('listNotifications() asks for the pages after the first side by side, a few at a time, and keeps their order', async (t) => {
  const seen = slowList(t, () => 520);
  const { items, truncated } = await new GitHub(TOKEN).listNotifications();
  assert.deepEqual(
    items.map((n) => n.id),
    Array.from({ length: 520 }, (_, i) => String(i)),
  );
  assert.equal(truncated, false);
  assert.deepEqual(
    [...seen.pages].sort((a, b) => a - b),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
  );
  assert.equal(seen.most, 6);
});

test('listNotifications() tells how many pages have come, and of how many', async (t) => {
  let count = 520;
  const seen = slowList(t, () => (seen.pages.length > 1 ? count : 520));
  const pagesTold = async (options) => {
    const told = [];
    seen.pages.length = 0;
    await new GitHub(TOKEN).listNotifications({ ...options, onPage: (...p) => told.push(p.join('/')) });
    return told;
  };
  const upTo = (n, total = n) => Array.from({ length: n }, (_, i) => `${i + 1}/${total}`);
  assert.deepEqual(await pagesTold(), upTo(11));
  assert.deepEqual(await pagesTold({ maxPages: 4 }), upTo(4));
  count = 600; // grows meanwhile: a 12th page
  assert.deepEqual(await pagesTold(), [...upTo(11), '12/12']);
});

test('listNotifications(): a page limit holds side by side, and a list that grows meanwhile is followed', async (t) => {
  let count = 520;
  const seen = slowList(t, () => (seen.pages.length > 1 ? count : 520));
  const cut = await new GitHub(TOKEN).listNotifications({ maxPages: 4 });
  assert.deepEqual([cut.items.length, cut.truncated, seen.pages.length], [200, true, 4]);
  seen.pages.length = 0;
  count = 600;
  const grown = await new GitHub(TOKEN).listNotifications();
  assert.deepEqual([grown.items.length, grown.truncated, seen.pages.length], [600, false, 12]);
});

test('the list cache is per list and per client, and a page limit still truncates', async () => {
  replies.push(
    json([{ id: '1' }], 200, { ETag: 'W/"unread"', ...nextLink(`${LIST}&page=2`) }),
    json([{ id: '1' }, { id: '2' }], 200, { ETag: 'W/"all"' }),
    json(null, 304),
    json([{ id: '1' }], 200, { ETag: 'W/"unread"' }),
  );
  const gh = new GitHub(TOKEN);
  assert.deepEqual(await gh.listNotifications({ maxPages: 1 }), { items: [{ id: '1' }], truncated: true });
  await gh.listNotifications({ all: true });
  assert.deepEqual(await gh.listNotifications({ maxPages: 1 }), { items: [{ id: '1' }], truncated: true });
  await new GitHub(TOKEN).listNotifications({ maxPages: 1 });
  assert.deepEqual(sentEtags(), [undefined, undefined, 'W/"unread"', undefined]);
  assert.equal(calls[1].url, `${API}/notifications?all=true&per_page=50`);
});

test('unreadCount() counts the first page, and is a conditional request once it has an answer', async () => {
  replies.push(
    json([{ id: '1' }, { id: '2' }], 200, { ETag: 'W/"two"' }),
    json(null, 304, { ETag: '"two"' }),
    json([], 200, { ETag: '"none"' }),
    json(null, 304),
  );
  const gh = new GitHub(TOKEN);
  const first = await gh.unreadCount();
  assert.deepEqual(first, { count: 2, etag: 'W/"two"' });
  assert.deepEqual(await gh.unreadCount(first), first);
  const third = await gh.unreadCount(first);
  assert.deepEqual(third, { count: 0, etag: '"none"' });
  // The answer is all it needs: the background page is a new client on every poll.
  assert.deepEqual(await new GitHub(TOKEN).unreadCount(third), third);
  assert.deepEqual(
    calls.map((c) => c.url),
    [COUNT, COUNT, COUNT, COUNT],
  );
  assert.deepEqual(sentEtags(), [undefined, 'W/"two"', 'W/"two"', '"none"']);
});

test('unreadCount() with 50 or more: the total from the Link header, which no ETag covers', async () => {
  const total = (n) =>
    json([{ id: '1' }], 200, { ETag: 'W/"newest"', Link: `<${API}/notifications?per_page=1&page=${n}>; rel="last"` });
  replies.push(
    json(fiftyThreads(), 200, { ETag: 'W/"full"', ...nextLink(`${COUNT}&page=2`) }),
    total(73),
    total(72), // the same body (and ETag) as before: only the Link header says it is one less
    total(12),
    json(fiftyThreads().slice(0, 12), 200, { ETag: 'W/"twelve"' }),
    json(fiftyThreads(), 200, { ETag: 'W/"full"' }), // exactly 50, nothing after it
    total(50),
  );
  const gh = new GitHub(TOKEN);
  const big = await gh.unreadCount({ count: 3, etag: 'W/"three"' });
  assert.deepEqual(big, { count: 73, etag: null });
  assert.deepEqual(await gh.unreadCount(big), { count: 72, etag: null });
  const small = await gh.unreadCount(big);
  assert.deepEqual(small, { count: 12, etag: null });
  const cached = await gh.unreadCount(small);
  assert.deepEqual(cached, { count: 12, etag: 'W/"twelve"' });
  assert.deepEqual(await gh.unreadCount(cached), { count: 50, etag: null });
  const ONE = `${API}/notifications?per_page=1`;
  assert.deepEqual(
    calls.map((c) => c.url),
    [COUNT, ONE, ONE, ONE, COUNT, COUNT, ONE],
    'the first page is not asked for while it is known to be full',
  );
  assert.deepEqual(sentEtags(), ['W/"three"', undefined, undefined, undefined, undefined, 'W/"twelve"', undefined]);
});

test('pollAgainAt: when a list or count request was sent, plus its X-Poll-Interval', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  replies.push(
    json([], 200, { 'X-Poll-Interval': '60' }),
    json([{ id: '1' }], 200, { 'X-Poll-Interval': '120', ETag: 'W/"one"' }),
    json(null, 304, { 'X-Poll-Interval': '300' }),
    json([]),
  );
  const gh = new GitHub(TOKEN);
  assert.equal(gh.pollAgainAt, 0);
  await gh.unreadCount();
  assert.equal(gh.pollAgainAt, NOW + 60_000);
  await gh.listNotifications();
  assert.equal(gh.pollAgainAt, NOW + 120_000);
  await gh.listNotifications();
  assert.equal(gh.pollAgainAt, NOW + 300_000, 'a 304 carries it too');
  await gh.unreadCount();
  assert.equal(gh.pollAgainAt, 0, 'no header, no wish');
});

test('pollDue(): a timer may poll from a few seconds before GitHub wants it, and always before the first answer', () => {
  assert.equal(pollDue(0, NOW), true);
  assert.equal(pollDue(NOW + 60_000, NOW), false);
  assert.equal(pollDue(NOW + 60_000, NOW + 54_000), false);
  assert.equal(pollDue(NOW + 60_000, NOW + 55_000), true, 'a timer of the same period fires a little early or late');
  assert.equal(pollDue(NOW + 60_000, NOW + 120_000), true);
});

test('pollUnread(): what one badge poll leaves makes the next one conditional, timed ones wait, and a change is told', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const fake = createFakeGitHub();
  globalThis.fetch = async (url, opts = {}) => {
    const r = fake.handle(opts.method ?? 'GET', String(url), opts.body ?? null, opts.headers);
    return new Response(r.body, { status: r.status, headers: r.headers });
  };
  // A new client every time, as in the background page, which is suspended between polls.
  const poll = (last, options) => pollUnread(new GitHub(TOKEN), last, options);
  const unread = fake.threads.filter((x) => x.unread);

  const first = await poll(null, { timed: true });
  assert.equal(first.changed, true, 'nothing to compare with: tell');
  assert.deepEqual({ ...first.last, etag: '' }, { count: unread.length, etag: '', pollAgainAt: NOW + 60_000 });
  assert.deepEqual(fake.requests, { 200: 1, 304: 0 });

  // The alarm, a minute later at the earliest: before that it doesn't ask.
  t.mock.timers.tick(30_000);
  assert.equal(await poll(first.last, { timed: true }), null);
  assert.deepEqual(fake.requests, { 200: 1, 304: 0 });
  // Somebody asking (an extension page, a change of credentials) is answered whenever.
  const asked = await poll(first.last);
  assert.deepEqual(asked, { last: { ...first.last, pollAgainAt: NOW + 90_000 }, changed: false });
  assert.deepEqual(fake.requests, { 200: 1, 304: 1 });

  t.mock.timers.tick(60_000);
  unread[0].unread = false;
  const second = await poll(asked.last, { timed: true });
  assert.deepEqual([second.last.count, second.changed], [unread.length - 1, true]);
  assert.notEqual(second.last.etag, first.last.etag);
  assert.deepEqual(fake.requests, { 200: 2, 304: 1 });

  // GitHub under load asks for five minutes: three alarms in between are let go.
  fake.api.pollInterval = 300;
  t.mock.timers.tick(60_000);
  let last = (await poll(second.last, { timed: true })).last;
  for (let minute = 1; minute <= 4; minute++) {
    t.mock.timers.tick(60_000);
    last = (await poll(last, { timed: true }))?.last ?? last;
  }
  assert.deepEqual(
    fake.requests,
    { 200: 2, 304: 2 },
    'polled at 0 (which asked for 5 minutes), then not at 1, 2, 3 and 4',
  );
  t.mock.timers.tick(60_000);
  assert.deepEqual(await poll(last, { timed: true }), {
    last: { ...last, pollAgainAt: Date.now() + 300_000 },
    changed: false,
  });
});

test('lists and the count against the fake GitHub: 304 until something changes, wherever it is', async () => {
  const fake = createFakeGitHub();
  const statuses = [];
  globalThis.fetch = async (url, opts = {}) => {
    const r = fake.handle(opts.method ?? 'GET', String(url), opts.body ?? null, opts.headers);
    statuses.push(r.status);
    return new Response(r.body, { status: r.status, headers: r.headers });
  };
  const gh = new GitHub(TOKEN);
  const unread = fake.threads.filter((t) => t.unread).sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  const first = await gh.unreadCount();
  assert.equal(first.count, unread.length);
  assert.deepEqual(await gh.unreadCount(first), first);
  // Reading the oldest leaves the newest thread as it was, which is all a per_page=1 request shows.
  await gh.markRead(unread.at(-1).id);
  const second = await gh.unreadCount(first);
  assert.equal(second.count, unread.length - 1);
  assert.deepEqual(statuses, [200, 304, 205, 200]);

  statuses.length = 0;
  const before = await gh.listNotifications({ all: true });
  assert.deepEqual(await gh.listNotifications({ all: true }), before);
  await gh.markRead(unread[0].id);
  const after = await gh.listNotifications({ all: true });
  assert.equal(after.items.find((n) => n.id === unread[0].id).unread, false);
  assert.deepEqual(statuses, [200, 304, 205, 200]);
  assert.deepEqual(fake.requests, { 200: 4, 304: 2 });
  // If-Modified-Since is ignored, as on GitHub.
  const lm = [{ name: 'If-Modified-Since', value: { type: 'string', value: new Date().toUTCString() } }];
  assert.equal(fake.handle('GET', `${API}/notifications?per_page=50`, null, lm).status, 200);
});

// ---------------------------------------------------------------- sign-in: the two login URLs (oauth.ts)

const DEVICE_URL = 'https://github.com/login/device/code';
const TOKEN_URL = 'https://github.com/login/oauth/access_token';
const HOUR = 3_600_000;
const formOf = (call) => Object.fromEntries(new URLSearchParams(call.opts.body));
const deviceReply = (over = {}) =>
  json({
    device_code: 'device-1',
    user_code: 'WDJB-MJHT',
    verification_uri: 'https://github.com/login/device',
    expires_in: 899,
    interval: 5,
    ...over,
  });
const tokenReply = (n, over = {}) =>
  json({
    access_token: `access-${n}`,
    token_type: 'bearer',
    scope: 'notifications',
    expires_in: 28_800,
    refresh_token: `refresh-${n}`,
    refresh_token_expires_in: 15_897_600,
    ...over,
  });

test('the sign-in code may reach only the two login URLs', async () => {
  assert.deepEqual([...LOGIN_URLS].sort(), [DEVICE_URL, TOKEN_URL].sort());
  const refused = [
    'https://api.github.com/user',
    'https://github.com/login/oauth/authorize',
    'https://github.com/login/device',
    'https://github.com/login',
    'https://github.com/login/device/code/',
    'https://github.com/login/device/code?x=1',
    'https://github.com/login/oauth/access_token#x',
    'http://github.com/login/device/code',
    'https://github.com.evil.example/login/device/code',
    'https://github.com@evil.example/login/oauth/access_token',
    'https://evil.example/login/oauth/access_token',
    'https://GITHUB.COM/login/device/code',
    '/login/device/code',
    '',
  ];
  for (const url of refused) {
    await assert.rejects(
      loginRequest(url, { client_id: CLIENT_ID }),
      (e) => e instanceof OAuthError && e.code === 'refused',
      url,
    );
  }
  assert.equal(calls.length, 0, 'nothing reached fetch()');
});

test('requestDeviceCode() sends the client ID and scopes, and nothing else', async () => {
  replies.push(deviceReply());
  const device = await requestDeviceCode(['notifications', 'repo']);
  assert.deepEqual(device, { deviceCode: 'device-1', userCode: 'WDJB-MJHT', expiresIn: 899, interval: 5 });
  const [c] = calls;
  assert.equal(c.url, DEVICE_URL);
  assert.equal(c.method, 'POST');
  assert.deepEqual(formOf(c), { client_id: CLIENT_ID, scope: 'notifications repo offline_access' });
  assert.deepEqual(c.headers, { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' });
  assert.equal(c.opts.credentials, 'omit', 'no github.com cookies');
  assert.equal(c.opts.redirect, 'error');
});

test('requestDeviceCode() errors: unknown app, device flow off, no answer, garbage', async () => {
  const code = (c) => (e) => e instanceof OAuthError && e.code === c;
  replies.push(json({ error: 'Not Found' }, 404));
  await assert.rejects(requestDeviceCode(['notifications']), code('app_unavailable'));
  replies.push(json({ error: 'device_flow_disabled', error_description: 'Device Flow must be explicitly enabled' }));
  await assert.rejects(requestDeviceCode(['notifications']), code('device_flow_disabled'));
  replies.push(() => Promise.reject(new TypeError('NetworkError when attempting to fetch resource.')));
  await assert.rejects(requestDeviceCode(['notifications']), code('network'));
  replies.push(new Response('<html>Unicorn!</html>', { status: 503 }));
  await assert.rejects(requestDeviceCode(['notifications']), code('network'));
  replies.push(json({ hello: 'world' }));
  await assert.rejects(requestDeviceCode(['notifications']), code('bad_response'));
  // What the user is told.
  assert.match(signInErrorText(new OAuthError('device_flow_disabled', 'x')), /device flow is switched off/);
  assert.match(signInErrorText(new OAuthError('app_unavailable', 'x')), /doesn't recognise/);
  assert.match(signInErrorText(new OAuthError('access_denied', 'x')), /cancelled on GitHub/);
  assert.match(signInErrorText(new OAuthError('expired_token', 'x')), /expired/);
  assert.match(signInErrorText(new OAuthError('network', 'Could not reach github.com')), /Could not reach github\.com/);
});

/** Poll on a mocked clock; resolves to [seconds after the start of each poll, the outcome]. */
async function pollTimes(t, answers, device = {}, options = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
  const times = [];
  for (const a of answers) {
    replies.push(() => {
      times.push((Date.now() - NOW) / 1000);
      return typeof a === 'function' ? a() : a;
    });
  }
  const done = pollForToken(
    { deviceCode: 'device-1', userCode: 'WDJB-MJHT', expiresIn: 900, interval: 5, ...device },
    options,
  ).then(
    (v) => ({ ok: v }),
    (e) => ({ err: e }),
  );
  let outcome;
  done.then((o) => {
    outcome = o;
  });
  for (let i = 0; i < 1000 && !outcome; i++) {
    t.mock.timers.tick(1000);
    await settle();
  }
  return [times, await done];
}

test('pollForToken() polls every interval, adds 5 s on slow_down, and returns the tokens', async (t) => {
  const pending = json({ error: 'authorization_pending' });
  const [times, { ok }] = await pollTimes(t, [
    pending,
    json({ error: 'slow_down', interval: 10 }),
    json({ error: 'authorization_pending' }),
    json({ error: 'slow_down' }), // no interval given: 5 s more anyway
    json({ error: 'slow_down', interval: 3 }), // a smaller one doesn't speed polling up
    tokenReply(1),
  ]);
  assert.deepEqual(times, [5, 10, 20, 30, 45, 65]);
  assert.deepEqual(ok, {
    accessToken: 'access-1',
    scopes: ['notifications'],
    expiresIn: 28_800,
    refreshToken: 'refresh-1',
    refreshExpiresIn: 15_897_600,
  });
  for (const c of calls) {
    assert.equal(c.url, TOKEN_URL);
    assert.deepEqual(formOf(c), {
      client_id: CLIENT_ID,
      device_code: 'device-1',
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    });
    assert.equal(c.headers.Authorization, undefined);
  }
});

test('pollForToken() stops on access_denied and expired_token', async (t) => {
  let [, { err }] = await pollTimes(t, [json({ error: 'authorization_pending' }), json({ error: 'access_denied' })]);
  assert.equal(err.code, 'access_denied');
  t.mock.timers.reset();
  [, { err }] = await pollTimes(t, [json({ error: 'expired_token' })]);
  assert.equal(err.code, 'expired_token');
  t.mock.timers.reset();
  [, { err }] = await pollTimes(t, [json({ error: 'incorrect_device_code' })]);
  assert.equal(err.code, 'incorrect_device_code');
});

test('pollForToken() gives up when the code expires, without asking again', async (t) => {
  const pending = () => json({ error: 'authorization_pending' });
  const [times, { err }] = await pollTimes(t, [pending, pending], { expiresIn: 12 });
  assert.deepEqual(times, [5, 10]);
  assert.equal(err.code, 'expired_token');
});

test('pollForToken() keeps polling through network errors', async (t) => {
  const offline = [];
  const [times, { ok }] = await pollTimes(
    t,
    [() => Promise.reject(new TypeError('NetworkError')), new Response('bad gateway', { status: 502 }), tokenReply(1)],
    {},
    { onWait: (_s, off) => offline.push(off) },
  );
  assert.deepEqual(times, [5, 10, 15]);
  assert.deepEqual(offline, [false, true, true]);
  assert.equal(ok.accessToken, 'access-1');
});

test('pollForToken() stops when cancelled', async (t) => {
  const ctl = new AbortController();
  const [times, { err }] = await pollTimes(
    t,
    [
      () => {
        ctl.abort();
        return json({ error: 'authorization_pending' });
      },
    ],
    {},
    { signal: ctl.signal },
  );
  assert.deepEqual(times, [5]);
  assert.equal(err.code, 'aborted');
});

test('refreshAccessToken() sends the refresh token only, to the token URL', async () => {
  replies.push(tokenReply(2, { scope: 'notifications,repo' }));
  const res = await refreshAccessToken('refresh-1');
  assert.equal(calls[0].url, TOKEN_URL);
  assert.deepEqual(formOf(calls[0]), { client_id: CLIENT_ID, grant_type: 'refresh_token', refresh_token: 'refresh-1' });
  assert.equal(calls[0].headers.Authorization, undefined);
  assert.deepEqual(res.scopes, ['notifications', 'repo']);
  assert.equal(res.refreshToken, 'refresh-2');
  replies.push(
    json({ error: 'bad_refresh_token', error_description: 'The refresh token passed is incorrect or expired.' }),
  );
  await assert.rejects(
    refreshAccessToken('refresh-1'),
    (e) => e instanceof OAuthError && e.code === 'bad_refresh_token',
  );
});

// ---------------------------------------------------------------- credentials and renewal (auth.ts)

/** A stored sign-in: renewed 7 hours ago, so one hour left. */
const signedIn = (over = {}) => ({
  login: 'octocat',
  scopes: ['notifications'],
  accessToken: 'access-1',
  obtainedAt: NOW - 7 * HOUR,
  expiresAt: NOW + HOUR,
  refreshToken: 'refresh-1',
  refreshExpiresAt: NOW + 4000 * HOUR,
  ...over,
});
const renewal = (n) => ({
  accessToken: `access-${n}`,
  scopes: null,
  expiresIn: 28_800,
  refreshToken: `refresh-${n}`,
  refreshExpiresIn: 15_897_600,
});

/**
 * storage.local, the Web Lock, the refresh request and the clock as several extension contexts
 * share them. `ctx()` makes one context's Auth. The lock is one queue for all of them, like a Web
 * Lock for the whole extension origin.
 */
function world({ oauth = null, token = '' } = {}) {
  const w = {
    store: { token, oauth },
    now: NOW,
    /** Refresh tokens sent to GitHub, in order. */
    refreshes: [],
    /** What GitHub does with a refresh request: (refreshToken, n) => TokenResponse (or throws). */
    github: (_rt, n) => renewal(n),
  };
  let queue = Promise.resolve();
  const env = {
    read: async () => structuredClone(w.store),
    write: async (patch) => {
      Object.assign(w.store, structuredClone(patch));
    },
    lock: (fn) => {
      const run = queue.then(fn);
      queue = run.catch(() => {});
      return run;
    },
    refresh: async (rt) => {
      w.refreshes.push(rt);
      await settle(); // an answer takes a moment
      return w.github(rt, w.refreshes.length + 1);
    },
    now: () => w.now,
  };
  w.ctx = () => new Auth(env);
  return w;
}
const apiOk = () => json({ login: 'octocat' }, 200, { 'X-OAuth-Scopes': 'notifications' });
const badCredentials = () => json({ message: 'Bad credentials' }, 401);
const authHeaders = () => calls.map((c) => c.headers.Authorization);

test('expiry maths: renewed EARLY_MS before expiry, halfway for short lives, and after the clock jumps back', () => {
  const o = signedIn({ obtainedAt: NOW, expiresAt: NOW + 8 * HOUR });
  assert.equal(needsRefresh(o, NOW), false);
  assert.equal(needsRefresh(o, NOW + 8 * HOUR - EARLY_MS - 1), false);
  assert.equal(needsRefresh(o, NOW + 8 * HOUR - EARLY_MS), true);
  assert.equal(needsRefresh(o, NOW + 30 * 24 * HOUR), true, 'long expired');
  assert.equal(needsRefresh(o, NOW + 7 * HOUR, 2 * HOUR), true, 'a caller can ask for more margin');
  const short = signedIn({ obtainedAt: NOW, expiresAt: NOW + 60_000 });
  assert.equal(needsRefresh(short, NOW + 29_999), false);
  assert.equal(needsRefresh(short, NOW + 30_000), true);
  assert.equal(needsRefresh(o, NOW - 30_000), false, 'a little clock drift backwards is fine');
  assert.equal(needsRefresh(o, NOW - 2 * 60_000), true, 'clock set back: the expiry time means nothing');
  assert.equal(needsRefresh(signedIn({ expiresAt: null }), NOW + 1e12), false, 'does not expire');
  assert.equal(needsRefresh(signedIn({ refreshToken: null }), NOW + 1e12), false, 'cannot be renewed');
  assert.equal(needsRefresh(signedIn({ invalid: true }), NOW + 1e12), false);
});

test('new and renewed credentials: expiry times on the local clock from when the answer arrived', () => {
  const res = { ...renewal(1), scopes: ['notifications'] };
  const c = newCredential(res, { login: 'octocat', scopes: ['notifications', 'offline_access'] }, NOW);
  assert.deepEqual(c, {
    login: 'octocat',
    scopes: ['notifications'],
    accessToken: 'access-1',
    obtainedAt: NOW,
    expiresAt: NOW + 8 * HOUR,
    refreshToken: 'refresh-1',
    refreshExpiresAt: NOW + 15_897_600_000,
  });
  const forever = newCredential(
    {
      accessToken: 'a',
      scopes: ['notifications', 'repo'],
      expiresIn: null,
      refreshToken: null,
      refreshExpiresIn: null,
    },
    { login: 'octocat', scopes: [] },
    NOW,
  );
  assert.equal(forever.expiresAt, null);
  assert.deepEqual(forever.scopes, ['notifications', 'repo'], 'from the token response if /user lists none');
  const next = renewedCredential(c, renewal(2), NOW + HOUR);
  assert.deepEqual(next, {
    ...c,
    accessToken: 'access-2',
    refreshToken: 'refresh-2',
    obtainedAt: NOW + HOUR,
    expiresAt: NOW + 9 * HOUR,
    refreshExpiresAt: NOW + HOUR + 15_897_600_000,
  });
});

test('which credential is active: a sign-in over a pasted token; the account survives a renewal', () => {
  const o = signedIn();
  assert.equal(activeCredential({ token: '', oauth: null }), null);
  assert.deepEqual(activeCredential({ token: 'pat-1', oauth: null }), { kind: 'pat', token: 'pat-1' });
  assert.equal(activeCredential({ token: 'pat-1', oauth: o }).kind, 'oauth');
  assert.equal(activeCredential({ token: 'pat-1', oauth: { nonsense: true } }).kind, 'pat');
  assert.equal(activeCredential({ token: '', oauth: signedIn({ invalid: true, accessToken: '' }) }).kind, 'oauth');
  const key = (oauth, token = '') => accountKey(activeCredential({ token, oauth }));
  assert.equal(key(o), key(signedIn({ accessToken: 'access-2', refreshToken: 'refresh-2' })), 'renewed: same account');
  assert.notEqual(key(o), key(signedIn({ login: 'hubot' })));
  assert.notEqual(key(null, 'pat-1'), key(null, 'pat-2'));
  assert.notEqual(key(o), key(null, 'pat-1'));
  assert.equal(key(null), '');
  const access = (oauth) => accessKey(activeCredential({ token: '', oauth }));
  assert.equal(access(o), access(signedIn({ accessToken: 'access-2' })));
  assert.notEqual(access(o), access(signedIn({ scopes: ['notifications', 'repo'] })));
  assert.notEqual(access(o), access(signedIn({ invalid: true })));
  // What the settings page gets: no token in it.
  const info = JSON.stringify(accountInfo(activeCredential({ token: '', oauth: o })));
  assert.ok(!info.includes('access-1') && !info.includes('refresh-1'), info);
  assert.deepEqual(accountInfo(activeCredential({ token: 'pat-1', oauth: null })), { kind: 'pat' });
});

test('a 401 renews the access token and the request goes again, once, with the new one', async () => {
  const w = world({ oauth: signedIn() });
  const gh = new GitHub(w.ctx().source());
  replies.push(badCredentials(), apiOk());
  assert.equal((await gh.user()).login, 'octocat');
  assert.deepEqual(authHeaders(), ['Bearer access-1', 'Bearer access-2']);
  assert.deepEqual(w.refreshes, ['refresh-1']);
  assert.equal(w.store.oauth.accessToken, 'access-2');
  assert.equal(w.store.oauth.refreshToken, 'refresh-2', 'the new refresh token is stored');
  assert.equal(w.store.oauth.expiresAt, NOW + 8 * HOUR);
  // A second 401 straight after a renewal is an error, not another renewal.
  replies.push(badCredentials(), badCredentials());
  await assert.rejects(gh.user(), (e) => e instanceof ApiError && e.status === 401);
  assert.equal(w.refreshes.length, 2, 'one renewal per request');
  assert.equal(calls.length, 4);
});

test('a token that is about to expire is renewed before the request goes out', async () => {
  const w = world({ oauth: signedIn({ expiresAt: NOW + 60_000 }) });
  replies.push(apiOk());
  await new GitHub(w.ctx().source()).user();
  assert.deepEqual(authHeaders(), ['Bearer access-2']);
  assert.equal(w.refreshes.length, 1);
});

test('after days without the browser, the first request renews once and the rest reuse it', async () => {
  const w = world({ oauth: signedIn({ obtainedAt: NOW - 72 * HOUR, expiresAt: NOW - 64 * HOUR }) });
  const gh = new GitHub(w.ctx().source());
  replies.push(apiOk(), apiOk(), apiOk());
  await gh.user();
  await Promise.all([gh.user(), gh.user()]);
  assert.deepEqual(authHeaders(), ['Bearer access-2', 'Bearer access-2', 'Bearer access-2']);
  assert.deepEqual(w.refreshes, ['refresh-1']);
});

test('single flight: several contexts (and requests) that find it expired make exactly one refresh', async () => {
  const w = world({ oauth: signedIn({ expiresAt: NOW - 1000 }) });
  const contexts = [w.ctx(), w.ctx(), w.ctx()];
  const sources = contexts.flatMap((a) => [a.source(), a.source()]);
  const tokens = await Promise.all(sources.map((s) => s.get()));
  assert.deepEqual(new Set(tokens), new Set(['access-2']));
  assert.deepEqual(w.refreshes, ['refresh-1']);
  // And several 401s for the same old token at once: still one.
  w.store.oauth = signedIn();
  const before = w.refreshes.length;
  const again = await Promise.all(contexts.map((a) => a.source().rejected('access-1')));
  assert.deepEqual(again, [true, true, true]);
  assert.equal(w.refreshes.length, before + 1);
});

test('inside the lock, storage is read again: a context that saw the old token does not refresh again', async () => {
  const w = world({ oauth: signedIn() });
  const a = w.ctx();
  const b = w.ctx();
  assert.equal(await b.source().get(), 'access-1'); // b's request is on its way with it…
  assert.equal(await a.source().rejected('access-1'), true); // …while a renews after a 401
  assert.deepEqual(w.refreshes, ['refresh-1']);
  // b's request comes back 401 too (the old token died with the renewal): retry, no refresh.
  assert.equal(await b.source().rejected('access-1'), true);
  // Even when b went straight for the lock, it finds the new pair once inside.
  assert.equal((await b.refresh('access-1', true)).outcome, 'fresh');
  assert.equal(await b.source().get(), 'access-2');
  assert.deepEqual(w.refreshes, ['refresh-1'], 'the used refresh token is never sent twice');
});

test('refresh token rejected: the sign-in is kept as "sign in again", without its tokens', async () => {
  const w = world({ oauth: signedIn() });
  w.github = () => {
    throw new OAuthError('bad_refresh_token', 'bad_refresh_token: The refresh token passed is incorrect or expired.');
  };
  const gh = new GitHub(w.ctx().source());
  replies.push(badCredentials());
  await assert.rejects(gh.user(), (e) => e instanceof ApiError && e.status === 401);
  assert.deepEqual(w.store.oauth, {
    ...signedIn(),
    accessToken: '',
    expiresAt: null,
    refreshToken: null,
    refreshExpiresAt: null,
    invalid: true,
  });
  // From now on: no request, no refresh, a 401 that says what to do.
  await assert.rejects(gh.user(), (e) => e instanceof ApiError && e.status === 401 && e.message === SIGN_IN_AGAIN);
  assert.equal(calls.length, 1);
  assert.equal(w.refreshes.length, 1);
  // It does not quietly fall back to a pasted token either.
  w.store.token = 'pat-1';
  await assert.rejects(new GitHub(w.ctx().source()).user(), (e) => e.status === 401);
  assert.equal(calls.length, 1);
});

test('refresh token rejected on a proactive renewal: no API request at all', async () => {
  const w = world({ oauth: signedIn({ expiresAt: NOW - HOUR }) });
  w.github = () => {
    throw new OAuthError('bad_refresh_token', 'bad_refresh_token');
  };
  await assert.rejects(new GitHub(w.ctx().source()).unreadCount(), (e) => e.status === 401);
  assert.equal(calls.length, 0);
  assert.equal(w.store.oauth.invalid, true);
});

test('network failure while renewing: the old pair is kept and tried again later; nobody is signed out', async () => {
  const w = world({ oauth: signedIn({ expiresAt: NOW + 60_000 }) });
  let offline = true;
  w.github = (_rt, n) => {
    if (offline) throw new OAuthError('network', 'Could not reach github.com');
    return renewal(n);
  };
  const src = w.ctx().source();
  assert.equal(await src.get(), 'access-1', 'not expired yet: still used');
  assert.deepEqual(w.store.oauth, signedIn({ expiresAt: NOW + 60_000 }), 'storage untouched');
  assert.equal(await src.get(), 'access-1');
  assert.equal(w.refreshes.length, 1, 'no new attempt within RETRY_MS');
  // Expired meanwhile, still offline: an error that is not a 401 (the badge stays, no "sign in again").
  w.now += RETRY_MS + 60_000;
  await assert.rejects(src.get(), (e) => e instanceof ApiError && e.status === 0 && /renew/.test(e.message));
  assert.equal(w.store.oauth.refreshToken, 'refresh-1');
  assert.ok(!w.store.oauth.invalid);
  w.now += RETRY_MS;
  offline = false;
  assert.equal(await src.get(), 'access-4');
  assert.deepEqual(w.refreshes, ['refresh-1', 'refresh-1', 'refresh-1']);
});

test('a client tied to an account sends nothing once another account is signed in', async () => {
  const w = world({ oauth: signedIn() });
  const auth = w.ctx();
  const src = auth.source({ account: 'oauth:octocat' });
  assert.equal(await src.get(), 'access-1');
  w.store.oauth = signedIn({ login: 'hubot', accessToken: 'hubot-access' });
  await assert.rejects(src.get(), (e) => e instanceof ApiError && e.status === 0);
  assert.equal(await src.rejected('access-1'), false);
});

test('signing out while a renewal is in flight: the sign-out wins', async () => {
  const w = world({ oauth: signedIn({ expiresAt: NOW - 1000 }) });
  const auth = w.ctx();
  const renewing = auth.source().get();
  while (!w.refreshes.length) await new Promise((resolve) => setImmediate(resolve));
  await auth.replace({ oauth: null });
  assert.equal(await renewing, 'access-2');
  assert.equal(w.store.oauth, null);
  assert.equal(await auth.credential(), null);
});

test('sign-in and renewal against the fake GitHub', async (t) => {
  const fake = createFakeGitHub({ clientId: CLIENT_ID });
  globalThis.fetch = async (url, opts = {}) => {
    const r = fake.handle(opts.method ?? 'GET', String(url), opts.body ?? null, opts.headers);
    return new Response(r.body, { status: r.status, headers: r.headers });
  };
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: NOW });
  const device = await requestDeviceCode(['notifications']);
  assert.match(device.userCode, /^[A-Z]{4}-[A-Z]{4}$/);
  fake.auth.slowDown();
  const polled = pollForToken(device);
  for (let i = 0; i < 6; i++) {
    t.mock.timers.tick(1000);
    await settle();
  }
  fake.auth.approve(device.userCode);
  for (let i = 0; i < 20; i++) {
    t.mock.timers.tick(1000);
    await settle();
  }
  const first = await polled;
  t.mock.timers.reset();
  assert.deepEqual(fake.auth.requests, ['code', 'poll', 'poll']);
  assert.deepEqual(first.scopes, ['notifications']);
  assert.equal(first.expiresIn, 28_800);
  const gh = (tok) => new GitHub(tok, { retries: 0 });
  assert.deepEqual((await gh(first.accessToken).user()).scopes, ['notifications']);
  const second = await refreshAccessToken(first.refreshToken);
  await assert.rejects(gh(first.accessToken).user(), (e) => e.status === 401, 'the old access token died');
  await assert.rejects(refreshAccessToken(first.refreshToken), (e) => e.code === 'bad_refresh_token', 'single-use');
  await gh(second.accessToken).user();
  fake.auth.expireAccessTokens();
  await assert.rejects(gh(second.accessToken).user(), (e) => e.status === 401);
  await refreshAccessToken(second.refreshToken);
  fake.auth.revoke();
  await assert.rejects(refreshAccessToken(fake.auth.current.refresh), (e) => e.code === 'bad_refresh_token');
  assert.equal(fake.auth.refreshes, 4);
  // A personal access token is still taken as before; an unknown client ID is a 404.
  await gh('pat-1').user();
  const other = await fetch(DEVICE_URL, { method: 'POST', body: 'client_id=someone-else' });
  assert.equal(other.status, 404);
});

// ---------------------------------------------------------------- URLs that become links and images

const NOT_GITHUB = [
  'javascript:alert(1)',
  'data:text/html,<script>alert(1)</script>',
  'http://github.com/acme/rocket',
  'https://github.com.evil.example/acme/rocket',
  'https://evil.example/github.com/acme/rocket',
  'https://github.com@evil.example/acme/rocket',
  'https://user:pass@github.com/acme/rocket',
  'https://github.com:8443/acme/rocket',
  'https://gist.github.com/acme',
  'https://api.github.com/repos/acme/rocket',
  '//github.com/acme/rocket',
  '/acme/rocket',
  'github.com/acme/rocket',
  '',
  null,
  undefined,
  42,
  { href: 'https://github.com/' },
];

test('githubUrl() only lets https://github.com URLs through', () => {
  assert.equal(githubUrl('https://github.com/acme/rocket/pull/102'), 'https://github.com/acme/rocket/pull/102');
  assert.equal(
    githubUrl('https://github.com/acme/rocket/issues/1#issuecomment-5'),
    'https://github.com/acme/rocket/issues/1#issuecomment-5',
  );
  assert.equal(githubUrl('HTTPS://GitHub.com/acme/a b'), 'https://github.com/acme/a%20b', 'normalised');
  for (const url of NOT_GITHUB) {
    assert.equal(githubUrl(url), undefined, String(url));
    assert.equal(githubUrl(url, 'https://github.com/acme'), 'https://github.com/acme', String(url));
  }
});

test('repoUrl() falls back to the URL built from the full name', () => {
  assert.equal(
    repoUrl({ html_url: 'https://github.com/acme/rocket', full_name: 'acme/rocket' }),
    'https://github.com/acme/rocket',
  );
  assert.equal(
    repoUrl({ html_url: 'https://github.com/acme/rocket/?tab=x#y', full_name: 'acme/rocket' }),
    'https://github.com/acme/rocket',
  );
  for (const html_url of NOT_GITHUB) {
    assert.equal(repoUrl({ html_url, full_name: 'acme/rocket' }), 'https://github.com/acme/rocket', String(html_url));
  }
  for (const full_name of ['/evil.example/x', '\\\\evil.example\\x', '@evil.example/x', '../../x', undefined]) {
    const url = repoUrl({ html_url: 'javascript:alert(1)', full_name });
    assert.equal(new URL(url).origin, 'https://github.com', String(full_name));
  }
});

test('subjectHtmlUrl() always links to github.com', () => {
  const n = (subject, html_url = 'https://github.com/acme/rocket') => ({
    subject: { type: 'Issue', url: null, latest_comment_url: null, ...subject },
    repository: { html_url, full_name: 'acme/rocket' },
  });
  const sub = (rest) => `${API}/repos/acme/rocket/${rest}`;
  assert.equal(subjectHtmlUrl(n({ url: sub('issues/101') })), 'https://github.com/acme/rocket/issues/101');
  assert.equal(
    subjectHtmlUrl(n({ type: 'PullRequest', url: sub('pulls/102') })),
    'https://github.com/acme/rocket/pull/102',
  );
  assert.equal(
    subjectHtmlUrl(n({ type: 'Commit', url: sub('commits/abc123') })),
    'https://github.com/acme/rocket/commit/abc123',
  );
  assert.equal(
    subjectHtmlUrl(n({ type: 'Release', url: sub('releases/5551') })),
    'https://github.com/acme/rocket/releases',
  );
  assert.equal(subjectHtmlUrl(n({ type: 'CheckSuite' })), 'https://github.com/acme/rocket/actions');
  assert.equal(subjectHtmlUrl(n({ type: 'RepositoryVulnerabilityAlert' })), 'https://github.com/acme/rocket/security');
  assert.equal(subjectHtmlUrl(n({ type: 'Other' })), 'https://github.com/acme/rocket');
  assert.equal(
    subjectHtmlUrl(n({ url: 'https://evil.example/repos/acme/rocket/issues/1' })),
    'https://github.com/acme/rocket',
  );
  for (const html_url of NOT_GITHUB) {
    for (const subject of [{ url: sub('issues/101') }, { type: 'CheckSuite' }, { type: 'Other' }]) {
      const url = subjectHtmlUrl(n(subject, html_url));
      assert.ok(url.startsWith('https://github.com/acme/rocket'), `${String(html_url)} -> ${url}`);
    }
  }
});

test('avatarUrl() only lets GitHub avatar URLs through, and sets the size', () => {
  const host = 'https://avatars.githubusercontent.com';
  assert.equal(avatarUrl(`${host}/u/9919?v=4`, 40), `${host}/u/9919?v=4&s=40`);
  assert.equal(avatarUrl(`${host}/u/9919`, 40), `${host}/u/9919?s=40`, 'no query string to start with');
  assert.equal(avatarUrl(`${host}/u/9919?s=460&v=4`, 40), `${host}/u/9919?s=40&v=4`, 'an existing size is replaced');
  for (const url of [
    ...NOT_GITHUB,
    'https://github.com/acme.png',
    'http://avatars.githubusercontent.com/u/9919?v=4',
    'https://avatars.githubusercontent.com.evil.example/u/9919?v=4',
    'https://evil.example/avatars.githubusercontent.com/u/9919?v=4',
    'https://avatars.githubusercontent.com@evil.example/u/9919',
    'https://private-avatars.githubusercontent.com/u/9919',
  ]) {
    assert.equal(avatarUrl(url, 40), undefined, String(url));
  }
});

// ---------------------------------------------------------------- activity (a thread's timeline)

test('toActivity() says who did what last', () => {
  const one = (item, merged) => toActivity({ nodes: [item] }, merged);
  const at = '2026-11-30T10:00:00Z';
  assert.deepEqual(one({ __typename: 'IssueComment', author: { login: 'alice' }, createdAt: at }), {
    actor: 'alice',
    verb: 'commented',
    at,
    text: undefined,
  });
  for (const [reviewState, verb] of [
    ['APPROVED', 'approved'],
    ['CHANGES_REQUESTED', 'requested changes'],
    ['COMMENTED', 'commented'],
    ['DISMISSED', 'reviewed'],
  ]) {
    assert.equal(one({ __typename: 'PullRequestReview', author: { login: 'carol' }, reviewState }).verb, verb);
  }
  for (const [type, verb] of [
    ['ClosedEvent', 'closed'],
    ['ReopenedEvent', 'reopened'],
    ['MergedEvent', 'merged'],
    ['HeadRefForcePushedEvent', 'force-pushed'],
    ['ReviewRequestedEvent', 'requested a review'],
    ['ReadyForReviewEvent', 'marked ready for review'],
    ['AssignedEvent', 'assigned'],
  ]) {
    assert.deepEqual(one({ __typename: type, actor: { login: 'bob' }, createdAt: at }), {
      actor: 'bob',
      verb,
      at,
      text: undefined,
    });
  }
  // Merging closes the pull request as well, and that close is the last item of its timeline.
  assert.equal(one({ __typename: 'ClosedEvent', actor: { login: 'bob' } }, true).verb, 'merged');
  assert.equal(one({ __typename: 'IssueComment', author: { login: 'bob' } }, true).verb, 'commented');
});

test('toActivity(): commits, missing accounts, empty and unknown timelines', () => {
  const one = (item) => toActivity({ nodes: [item] });
  const commit = (author) => ({
    __typename: 'PullRequestCommit',
    commit: { author, committedDate: '2026-11-30T10:00:00Z', messageHeadline: 'Fix the build' },
  });
  assert.deepEqual(one(commit({ user: { login: 'dave' }, name: 'Dave D' })), {
    actor: 'dave',
    verb: 'pushed',
    at: '2026-11-30T10:00:00Z',
    text: 'Fix the build',
  });
  assert.equal(one(commit({ user: null, name: 'Dave D' })).actor, 'Dave D', 'a commit by nobody on GitHub');
  assert.equal(one(commit(null)).actor, undefined);
  // A deleted account has no author; it reads as GitHub shows it.
  const ghost = one({ __typename: 'IssueComment', author: null });
  assert.equal(ghost.actor, undefined);
  assert.equal(activityText(ghost), 'ghost commented');
  assert.equal(activityText({ actor: 'alice', verb: 'approved' }), 'alice approved');
  // What a review says: its body, else its first comment (a reply in a review thread has no body).
  const review = { __typename: 'PullRequestReview', author: { login: 'carol' }, reviewState: 'COMMENTED' };
  assert.equal(
    one({ ...review, bodyText: 'Overall fine', comments: { nodes: [{ bodyText: 'nit' }] } }).text,
    'Overall fine',
  );
  assert.equal(one({ ...review, bodyText: '', comments: { nodes: [{ bodyText: 'nit' }] } }).text, 'nit');
  for (const timeline of [null, undefined, {}, { nodes: null }, { nodes: [] }, { nodes: [null] }]) {
    assert.equal(toActivity(timeline), undefined);
  }
  assert.equal(one({ __typename: 'SomethingNewEvent', actor: { login: 'bob' } }), undefined);
});

test('lastItem() selects from the item types the query variables carry', () => {
  const [, issueVar, prVar] = TIMELINE_VARS.match(/^(\$\w+):\[IssueTimelineItemsItemType!\],(\$\w+):\[PullRequest/);
  assert.ok(lastItem(false).startsWith(`last:timelineItems(last:1,itemTypes:${issueVar})`));
  assert.ok(lastItem(true).startsWith(`last:timelineItems(last:1,itemTypes:${prVar})`));
  assert.ok(!lastItem(false).includes('PullRequestReview'), 'an issue has no reviews to select');
  // What a comment says is only fetched when asked for (the peek), not for every row.
  assert.ok(!lastItem(true).includes('bodyText') && lastItem(true, true).includes('bodyText'));
});

test('newSince() counts from an ISO time only (it becomes query text)', () => {
  assert.equal(
    newSince(false, '2026-11-30T10:00:00Z'),
    '... on Issue{new:timelineItems(since:"2026-11-30T10:00:00Z",itemTypes:$it){totalCount}}',
  );
  assert.equal(
    newSince(true, '2026-11-30T10:00:00.123Z'),
    '... on PullRequest{new:timelineItems(since:"2026-11-30T10:00:00.123Z",itemTypes:$pt){totalCount}}',
  );
  for (const since of [
    null,
    undefined,
    '',
    'yesterday',
    '2026-11-30',
    '2026-11-30T10:00:00Z"){id}#',
    '2026-11-30T10:00:00+01:00',
  ]) {
    assert.equal(newSince(true, since), '', String(since));
  }
});

// ---------------------------------------------------------------- peek

/** fetchPeek() for the fake GitHub's thread with this title; also the requests it took. */
async function peekOf(title, scenario) {
  const fake = createFakeGitHub({ scenario });
  const requests = [];
  globalThis.fetch = async (url, opts = {}) => {
    requests.push(`${opts.method ?? 'GET'} ${new URL(url).pathname}`);
    const r = fake.handle(opts.method ?? 'GET', String(url), opts.body ?? null, opts.headers);
    return new Response(r.body, { status: r.status, headers: r.headers });
  };
  const thread = fake.threads.find((t) => t.subject.title === title);
  return { peek: await fetchPeek(new GitHub(TOKEN), thread), requests, thread };
}

test('fetchPeek(): an issue shows the latest comment and its labels', async () => {
  const { peek, requests } = await peekOf('Crash on startup with an empty config');
  assert.deepEqual(requests, ['POST /graphql'], 'one request');
  assert.equal(peek.latest.actor, 'alice');
  assert.equal(peek.latest.verb, 'commented');
  assert.equal(
    peek.latest.text,
    'I can reproduce this on 2.3.1 with an empty config.toml.\n\nThe panic comes from the loader.',
  );
  assert.equal(peek.comments, 1);
  // A colour is six hex digits or it is dropped: it ends up in a style.
  assert.deepEqual(peek.labels, [
    { name: 'bug', color: 'd73a4a' },
    { name: 'needs repro', color: undefined },
  ]);
  assert.equal(peek.checks, undefined);
  assert.equal(peek.diff, undefined);
});

test('fetchPeek(): pull requests add checks, review and size while open', async () => {
  let { peek } = await peekOf('Add retry with exponential backoff');
  assert.deepEqual(
    { ...peek.latest, at: undefined },
    { actor: 'carol', verb: 'approved', at: undefined, text: 'Looks good to me.' },
  );
  assert.equal(peek.checks, 'passing');
  assert.equal(peek.review, 'approved');
  assert.deepEqual(peek.diff, { additions: 1204, deletions: 8, files: 4 });
  // A draft is open too.
  ({ peek } = await peekOf('Experimental async runtime'));
  assert.equal(peek.checks, 'failing');
  assert.equal(peek.review, 'changes requested');
  assert.equal(peek.latest.text, 'This blocks the executor.');
  // Merged: nobody is waiting on its checks any more. Its last word is the merge, with nothing to read.
  ({ peek } = await peekOf('Bump tokio to 1.48'));
  assert.equal(peek.latest.verb, 'merged');
  assert.equal(peek.latest.text, undefined);
  assert.equal(peek.checks, undefined);
  assert.equal(peek.review, undefined);
  assert.deepEqual(peek.diff, { additions: 3, deletions: 3, files: 1 });
});

test('fetchPeek(): a thread nothing has happened on shows its opening post', async () => {
  const { peek, thread } = await peekOf('Roadmap for 2027');
  assert.deepEqual(
    { ...peek.latest, at: undefined },
    { actor: 'user11', verb: 'opened this', at: undefined, text: 'What we plan to ship next year.' },
  );
  assert.ok(Date.parse(peek.latest.at) < Date.parse(thread.updated_at));
});

test('fetchPeek(): a discussion shows the last comment, or the last reply to it', async () => {
  const { peek } = await peekOf('How do I configure a proxy?');
  assert.equal(peek.latest.actor, 'user12');
  assert.equal(peek.latest.verb, 'replied');
  assert.equal(peek.latest.text, 'That worked, thanks!');
  assert.equal(peek.comments, 2);
  // A discussion has no timeline, so its query declares no variables (GraphQL rejects unused ones).
  const q = peekQuery({ owner: 'acme', name: 'docs', kind: 'discussions', number: 12 });
  assert.ok(q.query.startsWith('query{') && q.variables === undefined);
  assert.ok(peekQuery({ owner: 'acme', name: 'docs', kind: 'issues', number: 1 }).query.startsWith('query($it:'));
});

test('fetchPeek(): a release shows its notes; a kind with nothing behind it shows nothing', async () => {
  const { peek, requests } = await peekOf('v2.0.0');
  assert.deepEqual(requests, ['GET /repos/acme/docs/releases/5551']);
  assert.equal(peek.latest.actor, 'releasebot');
  assert.equal(peek.latest.verb, 'published this');
  assert.equal(peek.latest.text, '## Highlights\n\n- Faster startup\n- A plugin system');
  assert.deepEqual(peek.labels, []);

  calls = [];
  const ci = { subject: { type: 'CheckSuite', title: 'CI failed', url: null } };
  assert.equal(await fetchPeek(new GitHub(TOKEN), ci), null);
  // Not on api.github.com: refused, like every URL taken from response data.
  const hostile = { subject: { type: 'Release', title: 'v1', url: 'https://evil.example/releases/1' } };
  await assert.rejects(fetchPeek(new GitHub(TOKEN), hostile), (e) => e instanceof ApiError && e.status === 0);
});

test('fetchPeek(): no node (a repository this sign-in cannot read) is nothing to show; a failed query throws', async () => {
  const issue = { subject: { type: 'Issue', title: 'x', url: `${API}/repos/acme/secret/issues/1` } };
  replies.push(json({ data: { r0: null }, errors: [{ message: 'Could not resolve to a Repository' }] }));
  assert.equal(await fetchPeek(new GitHub(TOKEN), issue), null);
  replies.push(json({ errors: [{ message: 'Something went wrong' }] }));
  await assert.rejects(fetchPeek(new GitHub(TOKEN), issue), /GraphQL: Something went wrong/);
  // The repository's names are quoted into the query text.
  const q = peekQuery({ owner: 'ac"me', name: 'ro\\cket', kind: 'issues', number: 1 }).query;
  assert.ok(q.includes('repository(owner:"ac\\"me",name:"ro\\\\cket")'), q);
});

test('clip() tidies and bounds the text shown', () => {
  assert.equal(clip('  a\r\n\r\n\r\n\r\nb  '), 'a\n\nb');
  for (const nothing of [null, undefined, '', ' \n ']) assert.equal(clip(nothing), undefined);
  const long = clip('x'.repeat(5000));
  assert.ok(long.length === 1201 && long.endsWith('…'));
  assert.equal(clip('x'.repeat(1200)), 'x'.repeat(1200));
});
