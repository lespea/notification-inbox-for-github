// Unit tests for what the background sends on the inbox's behalf (src/lib/api-relay.ts), the
// account summary the inbox gets instead of the credential (src/lib/auth.ts), the tabs it opens for
// the inbox (src/lib/inbox-relay.ts), the inbox's host helpers (src/lib/host.ts) and where the inbox
// is drawn in github.com (src/lib/inpage.ts): `just unit`.
//
// The sources are imported as they are (Node strips the types). The relay is run the way the
// extension runs it: the inbox's GitHub client sends a message, which is structured-cloned to the
// background's serveApiMessage(), whose transport fetches; the answer is cloned back. fetch() is
// the fake GitHub, or a stub that records what reached it.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { ApiError, GitHub, tokenTransport } from '../src/lib/api.ts';
import {
  API_MESSAGE,
  checkApiMessage,
  fromReply,
  isReadOnlyQuery,
  REPLY_HEADERS,
  relayTransport,
  serveApiMessage,
  toReply,
} from '../src/lib/api-relay.ts';
import { ACCOUNT_CHANGED, accessKey, accountKey, accountSummary } from '../src/lib/auth.ts';
import { sha256 } from '../src/lib/history.ts';
import { hashEntry, keyTarget } from '../src/lib/host.ts';
import { checkOpenTab, TabRefused } from '../src/lib/inbox-relay.ts';
import { drawsHere, isInboxUrl, isNative, noteNativeMode, pageLogin, parseUrl } from '../src/lib/inpage.ts';
import { fetchPeek } from '../src/lib/peek.ts';
import { createFakeGitHub } from './fake-github.mjs';

const API = 'https://api.github.com';
const TOKEN = 'relay-test-token';
const ACCOUNT = 'pat:account-under-test';

/** What reached fetch(): method, URL, headers and body. */
let fetched = [];
/** fetch()'s answer for each call; the fake GitHub's unless a test sets it. */
let answer = null;
let fake = null;
const realFetch = globalThis.fetch;

beforeEach(() => {
  fetched = [];
  answer = null;
  fake = createFakeGitHub();
  globalThis.fetch = async (url, opts = {}) => {
    const call = { method: opts.method ?? 'GET', url: String(url), headers: { ...opts.headers }, body: opts.body };
    fetched.push(call);
    if (answer) return answer(call);
    const r = fake.handle(call.method, call.url, opts.body ?? null, opts.headers);
    return new Response(r.body, { status: r.status, headers: r.headers });
  };
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** The background: sends for ACCOUNT only, with TOKEN. */
const background = (raw) =>
  serveApiMessage(raw, async (account) => {
    if (account !== ACCOUNT) throw new ApiError(0, ACCOUNT_CHANGED);
    return tokenTransport({ get: async () => TOKEN, rejected: async () => false });
  });

/** Every message the inbox sent and the background's answer, both as they crossed. */
let crossed = [];
const send = async (message) => {
  const reply = structuredClone(await background(structuredClone(message)));
  crossed.push({ message, reply });
  return reply;
};
/** The inbox's client, for `account`. */
const inboxClient = (account = ACCOUNT, options = {}) => new GitHub(relayTransport(send, account), options);
beforeEach(() => {
  crossed = [];
});

/** Ask the background directly; resolves to the reply. */
const ask = (message) => background(structuredClone({ type: API_MESSAGE, account: ACCOUNT, ...message }));
/** That the background refuses `message` without sending anything. */
async function refused(message, label = JSON.stringify(message)) {
  const before = fetched.length;
  const reply = await ask(message);
  assert.equal(reply.ok, false, `${label} was sent`);
  assert.equal(reply.error.name, 'ApiError', label);
  assert.equal(reply.error.status, 0, label);
  assert.equal(fetched.length, before, `${label} reached fetch()`);
}

// ---------------------------------------------------------------- what the inbox does goes through

test('every request the inbox makes passes, and goes out with the token', async () => {
  const gh = inboxClient();
  const { items } = await gh.listNotifications();
  await gh.listNotifications({ all: true });
  await gh.unreadCount();
  await gh.unreadCount({ count: 60, etag: null });
  const id = items[0].id;
  await gh.getThread(id);
  await gh.getThread(id); // conditional, answered 304
  await gh.markRead(id);
  await gh.unsubscribe(id);
  await gh.resubscribe(id);
  await gh.markDone(id);
  await gh.markRepoRead('acme/rocket', '2026-01-01T00:00:00Z');
  await gh.markAllRead('2026-01-01T00:00:00Z');
  await gh.user();
  // The peek's GraphQL (an issue's query has variables, a discussion's none) and a release's
  // subject.url, which comes as a full URL.
  for (const title of ['Crash on startup with an empty config', 'Roadmap for 2027']) {
    await fetchPeek(
      gh,
      fake.threads.find((t) => t.subject.title.startsWith(title)),
    );
  }
  await fetchPeek(
    gh,
    fake.threads.find((t) => t.subject.type === 'Release'),
  );
  // A commit's subject.url: the fake has no such route (404), but it is sent.
  await assert.rejects(gh.getJson(`${API}/repos/acme/rocket/commits/${'a1'.repeat(20)}`), (e) => e.status === 404);
  const refusals = crossed.filter((c) => !c.reply.ok && c.reply.error.status === 0);
  assert.deepEqual(refusals, [], 'nothing the inbox asks for is refused');
  assert.ok(fetched.length >= 17, `${fetched.length} requests`);
  for (const c of fetched) {
    assert.ok(c.url.startsWith(`${API}/`), c.url);
    assert.equal(c.headers.Authorization, `Bearer ${TOKEN}`);
  }
  assert.ok(fake.mutations.includes(`PUT /notifications/threads/${id}/subscription {"ignored":false}`));
});

test('the answer is plain data: the headers the client reads, the body as text, never the token', async () => {
  answer = () =>
    new Response('[{"id":"1"}]', {
      status: 200,
      statusText: 'OK',
      headers: {
        ETag: 'W/"abc"',
        Link: `<${API}/notifications?page=2>; rel="next"`,
        'X-Poll-Interval': '60',
        'X-RateLimit-Remaining': '4999',
        'X-RateLimit-Reset': '1700000000',
        'X-OAuth-Scopes': 'notifications',
        'Set-Cookie': 'session=secret',
        'X-GitHub-Request-Id': 'ABCD',
        Authorization: `Bearer ${TOKEN}`,
      },
    });
  const reply = await ask({ method: 'GET', path: '/notifications?all=false&per_page=50' });
  assert.equal(reply.ok, true);
  assert.equal(reply.status, 200);
  assert.equal(reply.body, '[{"id":"1"}]');
  assert.deepEqual(reply.headers.map(([name]) => name).sort(), [
    'ETag',
    'Link',
    'X-OAuth-Scopes',
    'X-Poll-Interval',
    'X-RateLimit-Remaining',
    'X-RateLimit-Reset',
  ]);
  for (const [name] of reply.headers) assert.ok(REPLY_HEADERS.includes(name), name);
  assert.ok(!JSON.stringify(reply).includes(TOKEN), 'the token is nowhere in the answer');
  // And it survives the message boundary, as the extension sends it.
  assert.deepEqual(structuredClone(reply), reply);
});

test('a 304, a GitHub error and a rate limit come back as GitHub sent them', async () => {
  const gh = inboxClient(ACCOUNT, { retries: 0 });
  answer = () => new Response(JSON.stringify({ message: 'Not Found' }), { status: 404, statusText: 'Not Found' });
  await assert.rejects(
    gh.getThread('42'),
    (e) => e instanceof ApiError && e.status === 404 && /Not Found/.test(e.message),
  );
  answer = () => new Response(null, { status: 429, headers: { 'Retry-After': '30' } });
  await assert.rejects(gh.user(), (e) => e instanceof ApiError && e.status === 429 && /rate limited/.test(e.message));
  answer = () => new Response(null, { status: 304, headers: { ETag: '"x"' } });
  const res = fromReply(structuredClone(await ask({ method: 'GET', path: '/notifications/threads/42' })), 'GET');
  assert.equal(res.status, 304);
  assert.equal(res.headers.get('ETag'), '"x"');
});

test('failures cross as data: a network failure is a TypeError again, an ApiError keeps its status', async () => {
  const gh = inboxClient();
  answer = () => {
    throw new TypeError('NetworkError when attempting to fetch resource.');
  };
  await assert.rejects(gh.user(), (e) => e instanceof TypeError && e.message.startsWith('NetworkError'));
  answer = null;
  // Another account is in use by now: refused before anything is sent, as tokenSource({ account }) does.
  const before = fetched.length;
  await assert.rejects(
    inboxClient('pat:another-account').user(),
    (e) => e instanceof ApiError && e.status === 0 && e.message === ACCOUNT_CHANGED,
  );
  assert.equal(fetched.length, before);
  // The background has nobody listening: an error, not a hang or a fake answer.
  assert.throws(() => fromReply(undefined, 'GET /user'), /did not answer/);
});

// ---------------------------------------------------------------- what is refused

test('refused: other origins, and routes the inbox does not use', async () => {
  for (const [method, path] of [
    ['GET', 'https://evil.example/user'],
    ['GET', 'https://uploads.github.com/user'],
    ['GET', 'http://api.github.com/user'],
    ['GET', 'https://user:pass@api.github.com/user'],
    ['GET', '//evil.example/user'],
    ['GET', '/user/repos'],
    ['GET', '/user/emails'],
    ['PATCH', '/user'],
    ['DELETE', '/user'],
    ['GET', '/repos/acme/rocket'],
    ['GET', '/repos/acme/rocket/contents/README.md'],
    ['PUT', '/repos/acme/rocket/contents/README.md'],
    ['POST', '/repos/acme/rocket/issues'],
    ['DELETE', '/repos/acme/rocket'],
    ['POST', '/user/repos'],
    ['GET', '/notifications/threads/1/subscription'],
    // Mutes a thread: the inbox never asks for it (Unsubscribe is PUT ignored:true).
    ['DELETE', '/notifications/threads/1/subscription'],
    ['PATCH', '/notifications'],
    ['DELETE', '/notifications'],
    ['POST', '/notifications'],
    ['GET', '/repos/acme/rocket/releases/latest'],
    ['GET', '/repos/acme/rocket/commits/main'],
    ['GET', '/repos/acme/rocket/releases/1/assets'],
    ['GET', '/repos/acme/rocket/issues/1'],
    ['get', '/user'],
    ['HEAD', '/user'],
    ['POST', '/graphql/'],
    ['GET', '/graphql'],
  ]) {
    await refused({ method, path }, `${method} ${path}`);
  }
});

test('refused: paths that only look like an allowed one', async () => {
  for (const [method, path] of [
    // Resolved by the URL parser to DELETE /user, PATCH /user.
    ['DELETE', '/notifications/threads/../../user'],
    ['PATCH', '/notifications/threads/1/../../../user'],
    ['DELETE', '/notifications/threads/%2e%2e/%2e%2e/user'],
    ['DELETE', '/notifications/threads/1%2F..%2F..%2Fuser'],
    ['GET', '/notifications/threads/abc'],
    ['GET', `/notifications/threads/${'1'.repeat(33)}`],
    ['PUT', '/repos/acme/../notifications'],
    ['PUT', '/repos/-acme/rocket/notifications'],
    ['PUT', '/repos/acme/rocket/x/notifications'],
    ['PUT', '/repos/acme/rocket%2Fx/notifications'],
    ['GET', '/user#fragment'],
  ]) {
    await refused({ method, path }, `${method} ${path}`);
  }
});

test('refused: query parameters the list does not use, or values not of their form', async () => {
  for (const path of [
    '/notifications?all=true&foo=1',
    '/notifications?per_page=lots',
    '/notifications?all=yes',
    '/notifications?all=true&all=false',
    '/notifications?since=yesterday',
    '/user?per_page=1',
    '/notifications/threads/1?all=true',
  ]) {
    await refused({ method: 'GET', path }, path);
  }
  // What GitHub's Link header carries into the next page is fine.
  assert.equal(
    checkApiMessage({
      type: API_MESSAGE,
      account: ACCOUNT,
      method: 'GET',
      path: `${API}/notifications?all=true&per_page=50&page=3&before=2026-01-01T00:00:00Z`,
    }).url.searchParams.get('page'),
    '3',
  );
});

test('refused: bodies with keys or types the route does not take', async () => {
  for (const [method, path, body] of [
    ['PATCH', '/notifications/threads/1', { read: true }],
    ['DELETE', '/notifications/threads/1', {}],
    ['GET', '/user', { x: 1 }],
    ['PUT', '/notifications/threads/1/subscription', { ignored: 'true' }],
    ['PUT', '/notifications/threads/1/subscription', { ignored: true, subscribed: true }],
    ['PUT', '/notifications/threads/1/subscription', [true]],
    ['PUT', '/notifications/threads/1/subscription', 'ignored=true'],
    ['PUT', '/notifications', { last_read_at: 5 }],
    ['PUT', '/notifications', { last_read_at: '2026-01-01T00:00:00Z', read: 'yes' }],
    ['PUT', '/repos/acme/rocket/notifications', { last_read_at: '2026-01-01T00:00:00Z', read: true }],
    ['PUT', '/notifications', { __proto__: { last_read_at: 'x' }, polluted: 1 }],
  ]) {
    await refused({ method, path, body }, `${method} ${path} ${JSON.stringify(body)}`);
  }
});

test('refused: request headers other than If-None-Match, and an If-None-Match that is no ETag', async () => {
  for (const headers of [
    { Authorization: 'Bearer someone-elses' },
    { 'if-none-match': '"x"' },
    { 'If-Modified-Since': 'Thu, 01 Jan 2026 00:00:00 GMT' },
    { 'X-GitHub-Api-Version': '2099-01-01' },
    { 'If-None-Match': '"x"\r\nX-Evil: 1' },
    { 'If-None-Match': 5 },
    ['If-None-Match', '"x"'],
  ]) {
    await refused({ method: 'GET', path: '/user', headers }, JSON.stringify(headers));
  }
  await ask({ method: 'GET', path: '/user', headers: { 'If-None-Match': 'W/"abc"' } });
  assert.equal(fetched.at(-1).headers['If-None-Match'], 'W/"abc"');
});

test('refused: messages that are not well-formed', async () => {
  const before = fetched.length;
  for (const raw of [
    null,
    'GET /user',
    { type: 'badge', method: 'GET', path: '/user', account: ACCOUNT },
    { type: API_MESSAGE, method: 'GET', path: '/user' },
    { type: API_MESSAGE, account: 7, method: 'GET', path: '/user' },
    { type: API_MESSAGE, account: ACCOUNT, method: 'GET' },
    { type: API_MESSAGE, account: ACCOUNT, method: ['GET'], path: '/user' },
    { type: API_MESSAGE, account: ACCOUNT, method: 'GET', path: `/user${'x'.repeat(3000)}` },
  ]) {
    const reply = await background(raw);
    assert.equal(reply.ok, false, JSON.stringify(raw));
    assert.equal(reply.error.status, 0);
  }
  assert.equal(fetched.length, before);
});

test('GraphQL: only queries that read, and only the query and its variables are sent', async () => {
  for (const query of [
    'mutation{addStar(input:{starrableId:"x"}){clientMutationId}}',
    'mutation Star { addStar(input:{starrableId:"x"}) { clientMutationId } }',
    'subscription{x}',
    'query{viewer{login}} mutation{addStar(input:{starrableId:"x"}){clientMutationId}}',
    '{viewer{login}}\nmutation{deleteRepository}',
    // A comment cannot hide where the document starts, nor a block string what follows it.
    '# query\nmutation{x}',
    'query{a} # """\nmutation{x} # """',
    '"""query"""mutation{x}',
    ' fragment F on User { login } query{viewer{...F}}',
    '',
    'queryX{a}',
  ]) {
    await refused({ method: 'POST', path: '/graphql', body: { query } }, query);
  }
  await refused({ method: 'POST', path: '/graphql', body: { query: 7 } }, 'a query that is no string');
  await refused({ method: 'POST', path: '/graphql' }, 'no body');
  await refused({ method: 'POST', path: '/graphql', body: { query: '{a}', variables: [1] } }, 'variables as an array');

  // A repository may be called anything, "mutation" included: string literals don't count.
  const query =
    'query{r0:repository(owner:"mutation",name:"subscription \\" mutation"){n0:issueOrPullRequest(number:1){__typename}}}';
  assert.ok(isReadOnlyQuery(query));
  assert.ok(isReadOnlyQuery('{viewer{login}}'));
  assert.ok(isReadOnlyQuery('query($n: Int!){viewer{login}} # a mutation in a comment'));
  answer = () => new Response('{"data":{}}', { status: 200 });
  const reply = await ask({
    method: 'POST',
    path: '/graphql',
    body: { query, variables: { n: 1 }, operationName: 'Other', extensions: { persistedQuery: 1 } },
  });
  assert.equal(reply.ok, true);
  assert.deepEqual(JSON.parse(fetched.at(-1).body), { query, variables: { n: 1 } });
});

test('isReadOnlyQuery(): what the inbox sends passes', () => {
  assert.ok(
    isReadOnlyQuery(
      'query($a: Int){r0:repository(owner:"o",name:"n"){n0:issueOrPullRequest(number:1){...IP}}}\nfragment IP on IssueOrPullRequest { __typename }',
    ),
  );
  assert.ok(
    isReadOnlyQuery(
      'query{r0:repository(owner:"o",name:"n"){n0:discussion(number:2){...D}}}\nfragment D on Discussion { url }',
    ),
  );
  assert.ok(!isReadOnlyQuery('mutation{x}'));
});

test('toReply() and fromReply() round-trip a body-less status', async () => {
  const back = fromReply(structuredClone(await toReply(new Response(null, { status: 204 }))), 'DELETE');
  assert.equal(back.status, 204);
  assert.equal(await back.text(), '');
});

// ---------------------------------------------------------------- the account summary

test('the account summary: an id that changes with the account, and no token anywhere', async () => {
  const pat = { kind: 'pat', token: 'ghp_secret-one' };
  const s = await accountSummary(pat, sha256);
  assert.equal(s.kind, 'pat');
  assert.equal(s.id, `pat:${await sha256('ghp_secret-one')}`);
  assert.ok(!JSON.stringify(s).includes('secret-one'));
  assert.notEqual((await accountSummary({ kind: 'pat', token: 'ghp_secret-two' }, sha256)).id, s.id);
  await assert.rejects(
    accountSummary(pat, async () => null),
    /WebCrypto/,
  );

  const oauth = (over = {}) => ({
    kind: 'oauth',
    oauth: {
      login: 'octocat',
      scopes: ['notifications'],
      accessToken: 'gho_access',
      obtainedAt: 0,
      expiresAt: 1,
      refreshToken: 'ghr_refresh',
      refreshExpiresAt: 2,
      ...over,
    },
  });
  const o = await accountSummary(oauth(), sha256);
  assert.deepEqual(o, {
    kind: 'oauth',
    id: 'oauth:octocat',
    access: accessKey(oauth()),
    login: 'octocat',
    scopes: ['notifications'],
    invalid: false,
  });
  // A renewal changes neither; other scopes or a lapsed sign-in change `access`, as accessKey() does.
  const renewed = await accountSummary(oauth({ accessToken: 'gho_new', refreshToken: 'ghr_new' }), sha256);
  assert.deepEqual(renewed, o);
  assert.equal(accountKey(oauth()), accountKey(oauth({ accessToken: 'gho_new' })));
  const lapsed = await accountSummary(oauth({ invalid: true, accessToken: '' }), sha256);
  assert.equal(lapsed.id, o.id);
  assert.notEqual(lapsed.access, o.access);
  assert.equal(lapsed.invalid, true);
  assert.equal(await accountSummary(null, sha256), null);
});

// ---------------------------------------------------------------- tabs the background opens for the inbox

test('open-tab: github.com pages (normalised) and the settings page', () => {
  assert.deepEqual(
    checkOpenTab({ type: 'open-tab', url: 'https://github.com/acme/rocket/pull/7#issuecomment-1', active: false }),
    {
      url: 'https://github.com/acme/rocket/pull/7#issuecomment-1',
      active: false,
    },
  );
  assert.deepEqual(checkOpenTab({ type: 'open-tab', url: 'https://GITHUB.com:443/acme', active: true }), {
    url: 'https://github.com/acme',
    active: true,
  });
  assert.deepEqual(checkOpenTab({ type: 'open-tab', page: 'settings', url: 'https://evil.example/' }), {
    page: 'settings',
  });
});

test('open-tab: refuses anything but github.com', () => {
  for (const url of [
    'javascript:alert(1)',
    'https://github.com.evil.example/x',
    'http://github.com/acme',
    'https://user:pass@github.com/acme',
    'https://api.github.com/user',
    'moz-extension://x/options.html',
    'about:config',
    'file:///etc/passwd',
    'data:text/html,hi',
    '/acme/rocket',
    7,
    undefined,
  ]) {
    assert.throws(() => checkOpenTab({ type: 'open-tab', url, active: true }), TabRefused, String(url));
  }
  assert.throws(() => checkOpenTab({ type: 'open-tab', url: 'https://github.com/a', active: 'yes' }), TabRefused);
  assert.throws(() => checkOpenTab({ type: 'open-tab', page: 'about:addons' }), TabRefused);
  assert.throws(() => checkOpenTab(null), TabRefused);
  assert.throws(() => checkOpenTab({ type: 'badge', url: 'https://github.com/a', active: true }), TabRefused);
});

// ---------------------------------------------------------------- the inbox's host

test('keyTarget(): the element typed in, also from inside a shadow root', () => {
  const input = { name: 'input' };
  const shadowHost = { name: 'host' };
  // As a window listener sees a key typed in a shadow root: target is the host, the path starts inside.
  assert.equal(keyTarget({ target: shadowHost, composedPath: () => [input, shadowHost] }), input);
  assert.equal(keyTarget({ target: shadowHost, composedPath: () => [] }), shadowHost);
});

test('hashEntry(): pushes its own entry, and leaves by Back only if it is its own', () => {
  const calls = [];
  const win = {
    location: { hash: '', pathname: '/inbox.html', search: '' },
    history: {
      state: null,
      pushState(state, _t, hash) {
        calls.push(`push ${hash}`);
        this.state = state;
        win.location.hash = hash;
      },
      back: () => calls.push('back'),
      replaceState: (_s, _t, url) => calls.push(`replace ${url}`),
    },
    addEventListener() {},
    removeEventListener() {},
  };
  const entry = hashEntry(win);
  assert.equal(entry.current(), false);
  entry.enter();
  assert.equal(entry.current(), true);
  entry.leave();
  // Opened on #history (a reload): nothing of ours to go back to.
  win.history.state = null;
  entry.leave();
  assert.deepEqual(calls, ['push #history', 'back', 'replace /inbox.html']);
});

// ---------------------------------------------------------------- where the inbox is drawn in github.com

test('isInboxUrl(): github.com/notifications with any query or hash, no sub-paths, no other host', () => {
  const yes = [
    'https://github.com/notifications',
    'https://github.com/notifications/',
    'https://github.com/notifications?query=is%3Aunread#history',
  ];
  const no = [
    'https://github.com/notifications/beta',
    'https://github.com/notificationsx',
    'https://github.com/acme/notifications',
    'https://gist.github.com/notifications',
    'http://github.com/notifications',
    'https://github.com.evil.example/notifications',
  ];
  for (const u of yes) assert.equal(isInboxUrl(new URL(u)), true, u);
  for (const u of no) assert.equal(isInboxUrl(new URL(u)), false, u);
});

test('drawsHere(): takeover on, not native, and the page signed in as the account (any case)', () => {
  const base = { takeover: true, native: false, account: 'octocat', page: 'octocat' };
  assert.equal(drawsHere(base), true);
  assert.equal(drawsHere({ ...base, account: 'OctoCat' }), true);
  assert.equal(drawsHere({ ...base, takeover: false }), false);
  assert.equal(drawsHere({ ...base, native: true }), false);
  assert.equal(drawsHere({ ...base, page: 'someone-else' }), false);
  assert.equal(drawsHere({ ...base, page: null }), false, 'signed out on github.com');
  assert.equal(drawsHere({ ...base, account: null }), false, 'no credential');
  assert.equal(drawsHere({ ...base, account: '' }), false);
  assert.equal(drawsHere({ ...base, account: 7 }), false, 'storage.local holds something else');
  assert.equal(drawsHere({ ...base, takeover: undefined }), true, 'the default is on');
});

test('native mode: ?native=1 sets it for the tab, ?native=0 clears it, anything else leaves it', () => {
  const store = new Map();
  const session = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, v),
    removeItem: (k) => store.delete(k),
  };
  noteNativeMode('?native=1', session);
  assert.equal(isNative(session), true);
  noteNativeMode('?query=x', session);
  assert.equal(isNative(session), true, 'sticks for the tab');
  noteNativeMode('?native=0', session);
  assert.equal(isNative(session), false);
});

test("pageLogin(): who GitHub's page says is signed in, lower-cased; nobody for an empty or missing tag", () => {
  const doc = (content) => ({
    querySelector: (sel) =>
      sel === 'meta[name="user-login"]' && content !== undefined ? { getAttribute: () => content } : null,
  });
  assert.equal(pageLogin(doc('OctoCat')), 'octocat');
  assert.equal(pageLogin(doc('')), null);
  assert.equal(pageLogin(doc(undefined)), null);
  assert.equal(parseUrl({ toString: () => 'x' }, 'https://github.com/'), null, 'only strings');
  assert.equal(parseUrl('/notifications', 'https://github.com/acme')?.href, 'https://github.com/notifications');
});
