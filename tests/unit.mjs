// Unit tests for the API client and URL helpers: `just unit`. No dependencies and no network.
//
// The TypeScript sources are imported as they are: Node strips the types. That only works for
// modules whose sole TS-only syntax is erasable (type annotations, `import type`), which is why
// src/lib/api.ts and src/lib/urls.ts avoid constructor parameter properties and enums.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { ApiError, GitHub } from '../src/lib/api.ts';

const API = 'https://api.github.com';
const TOKEN = 'unit-test-token';

/** Every request that reached fetch(), in order. */
let calls = [];
/** Answers for fetch(), consumed in order; a function gets the call and returns the Response. */
let replies = [];
const realFetch = globalThis.fetch;

const json = (body, status = 200, headers = {}) =>
  new Response(status === 204 || status === 304 ? null : JSON.stringify(body), { status, headers });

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
