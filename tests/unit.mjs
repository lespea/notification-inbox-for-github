// Unit tests for the API client and URL helpers: `just unit`. No dependencies and no network.
//
// The TypeScript sources are imported as they are: Node strips the types. That only works for
// modules whose sole TS-only syntax is erasable (type annotations, `import type`), which is why
// src/lib/api.ts and src/lib/urls.ts avoid constructor parameter properties and enums.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { ApiError, GitHub } from '../src/lib/api.ts';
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
    const call = { url: String(url), method: opts.method ?? 'GET', headers: { ...opts.headers } };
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
