// A fake api.github.com with a fixed set of notifications, for deterministic tests and CI.
//
// `createFakeGitHub` must stay self-contained (no imports, no outer variables): tests/firefox.mjs
// injects its source text into the extension's pages, and tests/smoke.mjs calls it directly.
//
// Scenarios:
//   default         12 threads in 3 repos (10 unread): issues, PRs and discussions in every state, a
//                   release, a repo above the per-repo cap, and read threads. Issues and PRs have a
//                   timeline (comments, reviews, pushes, state changes), one of them by a deleted
//                   account; and what the peek asks for: opening posts, labels, checks, reviews.
//   no-discussions  the same minus discussions, so no batch needs the Discussion GraphQL fragment
//                   (an unused fragment makes GitHub reject the whole query).
//
// Like GitHub it is stateful: done (DELETE) takes a thread off the list (it stays readable by id,
// read, which is what restoring a done thread relies on; remove it from `threads` to make it gone),
// mark-read flips `unread`, and every mutating call is recorded in `mutations`. Thread and list
// GETs carry an ETag and answer 304 to a matching If-None-Match; pass the request headers as
// handle()'s fourth argument. A list's ETag is GitHub's in every way that matters (checked against
// the real API): it stands for the body alone, not the Link header, so two pages with the same
// threads share one whatever follows them; a 304 has no Link header; and If-Modified-Since is
// ignored. `requests` counts the list requests by how they were answered (200 or 304), and
// `api.pollInterval` is the X-Poll-Interval they carry (seconds; GitHub: 60, 0 for no header).
//
// It also fakes the two github.com login URLs of the OAuth device flow (see `auth` below): device
// codes, expiring access tokens and single-use refresh tokens. Nothing happens by time: a test
// approves, denies or expires a code and expires or revokes tokens through `auth`. API requests
// that carry a token of the kind it issues (`gho_…`) must carry a live one, or get a 401; any other
// token is taken for a personal access token and accepted, as before.
//
// Options: `clientId` makes every other client ID a 404 (what GitHub answers for an unknown app);
// `interval` is the polling interval a device code asks for, in seconds (GitHub: 5).

export function createFakeGitHub({ now = Date.now(), scenario = 'default', clientId = null, interval = 5 } = {}) {
  const API = 'https://api.github.com';
  const MIN = 60_000;
  const iso = (msAgo) => new Date(now - msAgo).toISOString();

  const repos = {};
  const repo = (full, ownerId) => {
    const [owner, name] = full.split('/');
    repos[full] ??= {
      id: ownerId * 10,
      name,
      full_name: full,
      private: false,
      html_url: `https://github.com/${full}`,
      owner: { login: owner, avatar_url: `https://avatars.githubusercontent.com/u/${ownerId}?v=4` },
    };
    return repos[full];
  };

  /** GraphQL nodes by "owner/name#number". */
  const nodes = {};
  /** When each item of a thread's timeline happened (ISO times), by the same key. */
  const timelines = {};
  const threads = [];
  let nextId = 1001;
  /**
   * A timeline item as GraphQL returns it, from { type, by, ago, state, text }: `type` is its
   * __typename, `by` a login (none: a deleted account), `state` a review's decision, `text` what a
   * comment, a review's first comment or a commit's headline says.
   */
  const timelineItem = ({ type, by, ago, state = 'COMMENTED', text = '' }) => {
    const who = by ? { login: by } : null;
    const at = iso(ago);
    if (type === 'PullRequestCommit') {
      return {
        __typename: type,
        commit: { author: { user: who, name: by ?? null }, committedDate: at, messageHeadline: text },
      };
    }
    if (type === 'IssueComment') return { __typename: type, author: who, createdAt: at, bodyText: text };
    if (type === 'PullRequestReview') {
      const comments = { nodes: text ? [{ bodyText: text }] : [] };
      return { __typename: type, author: who, createdAt: at, reviewState: state, bodyText: '', comments };
    }
    return { __typename: type, actor: who, createdAt: at };
  };
  const post = ({ by, ago, text }) => ({ author: by ? { login: by } : null, createdAt: iso(ago), bodyText: text });
  const add = (
    full,
    ownerId,
    {
      type,
      number,
      title,
      state,
      reason = 'subscribed',
      ago,
      read = false,
      readAgo = null,
      events = [],
      // Pull requests: lines added, lines removed, files changed.
      diff = [1, 1, 1],
      // What the peek asks for. `body`: the opening post. `labels`: [name, color]. `checks`: the
      // last commit's rollup state, `review`: the review decision (pull requests). `replies`: a
      // discussion's comments, oldest first, as { by, ago, text, replies: [the same] }.
      body = '',
      labels = [],
      checks = null,
      review = null,
      replies = [],
    },
  ) => {
    const r = repo(full, ownerId);
    const id = String(nextId++);
    const kind = { Issue: 'issues', PullRequest: 'pulls', Discussion: 'discussions' }[type];
    const subjectUrl = kind ? `${API}/repos/${full}/${kind}/${number}` : `${API}/repos/${full}/releases/${number}`;
    const comment = type === 'Issue' || type === 'PullRequest' ? `${API}/repos/${full}/issues/comments/${id}9` : null;
    threads.push({
      id,
      unread: !read,
      reason,
      updated_at: iso(ago),
      // `readAgo`: opened on GitHub that long ago, and unread again since. Without it an unread
      // thread was never opened, as GitHub reports most of them.
      last_read_at: readAgo !== null ? iso(readAgo) : read ? iso(ago - MIN) : null,
      subject: { title, url: subjectUrl, latest_comment_url: comment, type },
      repository: r,
      url: `${API}/notifications/threads/${id}`,
      subscription_url: `${API}/notifications/threads/${id}/subscription`,
    });
    const htmlKind = { issues: 'issues', pulls: 'pull', discussions: 'discussions' }[kind];
    const base = {
      url: `https://github.com/${full}/${htmlKind}/${number}`,
      author: { login: `user${number}` },
      bodyText: body,
      createdAt: iso(ago + 600 * MIN),
      labels: { nodes: labels.map(([name, color]) => ({ name, color })) },
      comments: { totalCount: events.filter((e) => e.type === 'IssueComment').length },
    };
    // Oldest first, as given. `last` is what `last:timelineItems(last:1, …)` selects.
    const last = { nodes: events.slice(-1).map(timelineItem) };
    timelines[`${full}#${number}`] = events.map((e) => iso(e.ago));
    if (type === 'Issue') {
      nodes[`${full}#${number}`] = {
        __typename: 'Issue',
        ...base,
        last,
        state: state === 'open' ? 'OPEN' : 'CLOSED',
        stateReason: state === 'not_planned' ? 'NOT_PLANNED' : state === 'open' ? null : 'COMPLETED',
      };
    } else if (type === 'PullRequest') {
      nodes[`${full}#${number}`] = {
        __typename: 'PullRequest',
        ...base,
        last,
        state: state === 'merged' ? 'MERGED' : state === 'closed' ? 'CLOSED' : 'OPEN',
        isDraft: state === 'draft',
        additions: diff[0],
        deletions: diff[1],
        changedFiles: diff[2],
        reviewDecision: review,
        commits: { nodes: [{ commit: { statusCheckRollup: checks && { state: checks } } }] },
      };
    } else if (type === 'Discussion') {
      nodes[`${full}#${number}`] = {
        __typename: 'Discussion',
        ...base,
        // As `comments(last:1){… replies(last:1)}` selects: the last comment with its last reply.
        comments: {
          totalCount: replies.length,
          nodes: replies.slice(-1).map((c) => ({
            ...post(c),
            replies: { nodes: (c.replies ?? []).slice(-1).map(post) },
          })),
        },
        closed: state === 'closed',
        isAnswered: state === 'answered',
      };
    }
  };

  // acme/rocket: 7 threads (6 unread), more than the tests' per-repo caps.
  const rocket = (o) => add('acme/rocket', 9919, o);
  rocket({
    type: 'Issue',
    number: 101,
    title: 'Crash on startup with an empty config',
    state: 'open',
    reason: 'mention',
    ago: 5 * MIN,
    body: 'Starting with an empty config.toml panics.',
    // GitHub sends six hex digits; anything else must not end up in a style.
    labels: [
      ['bug', 'd73a4a'],
      ['needs repro', 'red;background:url(https://evil.example)'],
    ],
    events: [
      {
        type: 'IssueComment',
        by: 'alice',
        ago: 5 * MIN,
        text: 'I can reproduce this on 2.3.1 with an empty config.toml.\n\nThe panic comes from the loader.',
      },
    ],
  });
  rocket({
    type: 'PullRequest',
    number: 102,
    title: 'Add retry with exponential backoff',
    state: 'open',
    reason: 'review_requested',
    ago: 20 * MIN,
    // Read after bob's comment; the push and the review are new.
    readAgo: 30 * MIN,
    diff: [1204, 8, 4],
    checks: 'SUCCESS',
    review: 'APPROVED',
    labels: [['enhancement', 'a2eeef']],
    events: [
      { type: 'IssueComment', by: 'bob', ago: 50 * MIN, text: 'Could you add a test?' },
      { type: 'PullRequestCommit', by: 'user102', ago: 25 * MIN, text: 'Add a test for the retry budget' },
      { type: 'PullRequestReview', by: 'carol', ago: 20 * MIN, state: 'APPROVED', text: 'Looks good to me.' },
    ],
  });
  rocket({
    type: 'PullRequest',
    number: 99,
    title: 'Bump tokio to 1.48',
    state: 'merged',
    ago: 60 * MIN,
    diff: [3, 3, 1],
    // Merging closes the pull request too: its timeline ends with both.
    events: [
      { type: 'PullRequestReview', by: 'dave', ago: 70 * MIN, state: 'APPROVED' },
      { type: 'MergedEvent', by: 'bob', ago: 60 * MIN },
      { type: 'ClosedEvent', by: 'bob', ago: 60 * MIN },
    ],
  });
  rocket({
    type: 'PullRequest',
    number: 98,
    title: 'Experimental async runtime',
    state: 'draft',
    reason: 'author',
    ago: 120 * MIN,
    diff: [640, 212, 18],
    checks: 'FAILURE',
    review: 'CHANGES_REQUESTED',
    events: [
      {
        type: 'PullRequestReview',
        by: 'carol',
        ago: 120 * MIN,
        state: 'CHANGES_REQUESTED',
        text: 'This blocks the executor.',
      },
    ],
  });
  rocket({
    type: 'Issue',
    number: 90,
    title: 'Typo in the configuration docs',
    state: 'completed',
    ago: 180 * MIN,
    events: [{ type: 'ClosedEvent', by: 'erin', ago: 180 * MIN }],
  });
  rocket({
    type: 'PullRequest',
    number: 88,
    title: 'Remove the legacy v1 API',
    state: 'closed',
    reason: 'comment',
    ago: 300 * MIN,
    events: [
      { type: 'ClosedEvent', by: 'frank', ago: 400 * MIN },
      // A deleted account: GraphQL returns no author.
      { type: 'IssueComment', by: null, ago: 300 * MIN, text: 'Why was this closed?' },
    ],
  });
  rocket({ type: 'Issue', number: 80, title: 'Plugin system', state: 'open', ago: 1440 * MIN, read: true });
  // acme/docs: discussions and a release.
  if (scenario !== 'no-discussions') {
    add('acme/docs', 9919, {
      type: 'Discussion',
      number: 12,
      title: 'How do I configure a proxy?',
      state: 'open',
      ago: 30 * MIN,
      body: 'I am behind a corporate proxy and every request times out.',
      replies: [
        { by: 'gina', ago: 90 * MIN, text: 'Which version?' },
        {
          by: 'gina',
          ago: 40 * MIN,
          text: 'Set HTTPS_PROXY.',
          replies: [{ by: 'user12', ago: 30 * MIN, text: 'That worked, thanks!' }],
        },
      ],
    });
    add('acme/docs', 9919, {
      type: 'Discussion',
      number: 11,
      title: 'Roadmap for 2027',
      state: 'answered',
      ago: 240 * MIN,
      body: 'What we plan to ship next year.',
    });
  }
  add('acme/docs', 9919, { type: 'Release', number: 5551, title: 'v2.0.0', ago: 360 * MIN });
  // octo/tiny: one unread, one read.
  add('octo/tiny', 583231, {
    type: 'PullRequest',
    number: 5,
    title: 'Fix the build on Windows',
    state: 'open',
    reason: 'team_mention',
    ago: 2880 * MIN,
    events: [
      { type: 'PullRequestCommit', by: 'user5', ago: 3000 * MIN, text: 'Use the MSVC linker' },
      { type: 'ReviewRequestedEvent', by: 'user5', ago: 2880 * MIN },
    ],
  });
  add('octo/tiny', 583231, {
    type: 'Issue',
    number: 3,
    title: 'Support ARM64',
    state: 'not_planned',
    ago: 4320 * MIN,
    read: true,
  });

  const mutations = [];
  const json = (body, status = 200, headers = {}) => ({
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers },
    body: JSON.stringify(body),
  });
  const empty = (status) => ({ status, headers: {}, body: null });
  const byNewest = (a, b) => b.updated_at.localeCompare(a.updated_at);

  /** Stands for the body and nothing else, as GitHub's ETags do. */
  const bodyTag = (text) => {
    let h = 5381;
    for (let i = 0; i < text.length; i++) h = (Math.imul(h, 33) ^ text.charCodeAt(i)) >>> 0;
    return `"${h.toString(16)}-${text.length}"`;
  };
  /** List requests so far, by status. */
  const requests = { 200: 0, 304: 0 };
  const api = { pollInterval: 60 };

  function list(u, headers) {
    const all = u.searchParams.get('all') === 'true';
    const perPage = Math.min(50, Number(u.searchParams.get('per_page') ?? 50));
    const page = Number(u.searchParams.get('page') ?? 1);
    const items = threads.filter((t) => !t.done && (all || t.unread)).sort(byNewest);
    const last = Math.max(1, Math.ceil(items.length / perPage));
    const link = (p, rel) => {
      const v = new URL(u);
      v.searchParams.set('page', String(p));
      return `<${v}>; rel="${rel}"`;
    };
    const links = [];
    if (page < last) links.push(link(page + 1, 'next'), link(last, 'last'));
    if (page > 1) links.push(link(1, 'first'), link(page - 1, 'prev'));
    const poll = api.pollInterval ? { 'X-Poll-Interval': String(api.pollInterval) } : {};
    const res = json(items.slice((page - 1) * perPage, page * perPage), 200, poll);
    // GitHub sends the weak form with a 200 and the strong one with a 304, and compares weakly.
    const tag = bodyTag(res.body);
    if ((header(headers, 'if-none-match') ?? '').replace(/^W\//, '') === tag) {
      requests[304]++;
      return { status: 304, headers: { ETag: tag, ...poll }, body: null };
    }
    requests[200]++;
    res.headers.ETag = `W/${tag}`;
    if (links.length) res.headers.Link = links.join(', ');
    return res;
  }

  function graphql(body) {
    const { query } = JSON.parse(body ?? '{}');
    // Mirror GitHub's validation of variables: each one declared is used, and the other way round.
    const head = query.match(/^query\(([^)]*)\)/)?.[0] ?? '';
    const declaredVars = [...head.matchAll(/\$(\w+):/g)].map((m) => m[1]);
    const usedVars = [...query.slice(head.length).matchAll(/\$(\w+)/g)].map((m) => m[1]);
    for (const v of declaredVars) {
      if (!usedVars.includes(v)) {
        return json({ errors: [{ message: `Variable $${v} is declared by anonymous query but not used` }] });
      }
    }
    for (const v of usedVars) {
      if (!declaredVars.includes(v)) {
        return json({ errors: [{ message: `Variable $${v} is used by anonymous query but not declared` }] });
      }
    }
    // And of fragments, which bit us once.
    const defined = [...query.matchAll(/fragment (\w+) on/g)].map((m) => m[1]);
    for (const f of defined) {
      if (!new RegExp(`\\.\\.\\.${f}\\b`).test(query)) {
        return json({ errors: [{ message: `Fragment ${f} was defined, but not used` }] });
      }
    }
    for (const m of query.matchAll(/\.\.\.(\w+)/g)) {
      if (!defined.includes(m[1])) return json({ errors: [{ message: `Fragment ${m[1]} was used, but not defined` }] });
    }
    const data = {};
    const repoRe = /(r\d+):repository\(owner:"([^"]+)",name:"([^"]+)"\)\{/g;
    const starts = [...query.matchAll(repoRe)];
    starts.forEach((m, i) => {
      const block = query.slice(m.index + m[0].length, starts[i + 1]?.index ?? query.length);
      const out = {};
      // A node may ask how much of its timeline is newer than a time: `new:timelineItems(since:…)`.
      const nodeRe =
        /(n\d+):(issueOrPullRequest|discussion)\(number:(\d+)\)\{(?:\.\.\.\w+ \.\.\. on (\w+)\{new:timelineItems\(since:"([^"]+)")?/g;
      for (const f of block.matchAll(nodeRe)) {
        const key = `${m[2]}/${m[3]}#${f[3]}`;
        const node = nodes[key];
        const fits =
          node && (f[2] === 'discussion' ? node.__typename === 'Discussion' : node.__typename !== 'Discussion');
        // The count sits in a type condition (`... on Issue`), and only applies to a node of that type.
        const counted = fits && f[5] && f[4] === node.__typename;
        const fresh = counted ? { new: { totalCount: timelines[key].filter((at) => at >= f[5]).length } } : {};
        out[f[1]] = fits ? { ...node, ...fresh } : null;
      }
      data[m[1]] = out;
    });
    return json({ data });
  }

  /** A request header; `headers` is a plain object (fetch) or WebDriver BiDi's [{ name, value: { value } }]. */
  const header = (headers, name) => {
    const list = Array.isArray(headers) ? headers.map((h) => [h.name, h.value?.value]) : Object.entries(headers ?? {});
    return list.find(([k]) => k.toLowerCase() === name)?.[1];
  };

  // ---------------------------------------------------------------- OAuth device flow

  let serial = 0;
  // Token-shaped, but put together here at run time: no token-like literal sits in the repository.
  const secret = (prefix) => `${prefix}_fake${++serial}x${Math.random().toString(36).slice(2)}`;
  const oauthError = (error, description) => json({ error, error_description: description, error_uri: 'about:blank' });
  const auth = {
    /** Off: asking for a device code answers `device_flow_disabled`. */
    deviceFlow: true,
    /** Seconds a device code asks to be left between polls, and what a `slow_down` raises it to. */
    interval,
    slowDownInterval: interval + 5,
    /** Lifetimes handed out with new tokens (seconds). `expiring = false`: tokens without expiry or refresh token. */
    expiring: true,
    expiresIn: 28_800,
    refreshExpiresIn: 15_897_600,
    /** { deviceCode, userCode, scopes, state: 'pending' | 'approved' | 'denied' | 'expired' | 'used' } */
    devices: [],
    /** { access, refresh, scopes, live, refreshUsed }: `live` is the access token, `refreshUsed` the refresh token. */
    tokens: [],
    /** Every request to the login URLs, in order: 'code', 'poll', 'refresh'. */
    requests: [],
    /** Refresh requests, whatever their outcome. */
    get refreshes() {
      return auth.requests.filter((r) => r === 'refresh').length;
    },
    /** The next `n` polls answer `slow_down`. */
    slowDown(n = 1) {
      slow += n;
    },
    /** What the user does at github.com/login/device, for the pending code (or the one given). */
    approve: (userCode) => settle(userCode, 'approved'),
    deny: (userCode) => settle(userCode, 'denied'),
    /** The 15 minutes are up. */
    expireCode: (userCode) => settle(userCode, 'expired'),
    /** Every access token stops working, as after 8 hours. Refresh tokens still work. */
    expireAccessTokens() {
      for (const t of auth.tokens) t.live = false;
    },
    /** The user revoked the app on GitHub: no token works, and no refresh token is accepted. */
    revoke() {
      for (const t of auth.tokens) {
        t.live = false;
        t.refreshUsed = true;
      }
    },
    /** The newest token pair. */
    get current() {
      return auth.tokens.at(-1);
    },
  };
  let slow = 0;
  const settle = (userCode, state) => {
    const device = auth.devices.findLast((d) => d.state === 'pending' && (!userCode || d.userCode === userCode));
    if (!device) throw new Error(`fake GitHub: no pending device code${userCode ? ` ${userCode}` : ''}`);
    device.state = state;
    return device;
  };
  const issue = (scopes) => {
    const t = {
      access: secret('gho'),
      refresh: auth.expiring ? secret('ghr') : null,
      scopes,
      live: true,
      refreshUsed: false,
    };
    auth.tokens.push(t);
    return json({
      access_token: t.access,
      token_type: 'bearer',
      scope: scopes.join(','),
      ...(auth.expiring
        ? { expires_in: auth.expiresIn, refresh_token: t.refresh, refresh_token_expires_in: auth.refreshExpiresIn }
        : {}),
    });
  };

  function login(method, path, body) {
    const form = Object.fromEntries(new URLSearchParams(body ?? ''));
    const known = path === '/login/device/code' || path === '/login/oauth/access_token';
    if (method !== 'POST' || !known || (clientId !== null && form.client_id !== clientId)) {
      return json({ error: 'Not Found' }, 404);
    }
    if (path === '/login/device/code') {
      auth.requests.push('code');
      if (!auth.deviceFlow) {
        return oauthError('device_flow_disabled', 'Device Flow must be explicitly enabled for this App');
      }
      const letters = () => Array.from({ length: 4 }, () => 'BCDFGHJKLMNPQRSTVWXZ'[Math.floor(Math.random() * 20)]);
      const device = {
        deviceCode: secret('device'),
        userCode: `${letters().join('')}-${letters().join('')}`,
        // offline_access asks for an expiring token; it is not a scope the token then has.
        scopes: (form.scope ?? '').split(/[\s,]+/).filter((x) => x && x !== 'offline_access'),
        state: 'pending',
      };
      auth.devices.push(device);
      return json({
        device_code: device.deviceCode,
        user_code: device.userCode,
        verification_uri: 'https://github.com/login/device',
        expires_in: 899,
        interval: auth.interval,
      });
    }
    if (form.grant_type === 'urn:ietf:params:oauth:grant-type:device_code') {
      auth.requests.push('poll');
      const device = auth.devices.find((d) => d.deviceCode === form.device_code);
      if (!device || device.state === 'used')
        return oauthError('incorrect_device_code', 'The device_code is incorrect.');
      if (slow > 0) {
        slow--;
        return json({ error: 'slow_down', error_description: 'Too many requests.', interval: auth.slowDownInterval });
      }
      if (device.state === 'pending')
        return oauthError('authorization_pending', 'The authorization request is still pending.');
      if (device.state === 'denied') return oauthError('access_denied', 'The authorization request was denied.');
      if (device.state === 'expired') return oauthError('expired_token', 'The device_code has expired.');
      device.state = 'used';
      return issue(device.scopes);
    }
    if (form.grant_type === 'refresh_token') {
      auth.requests.push('refresh');
      const t = auth.tokens.find((x) => x.refresh !== null && x.refresh === form.refresh_token);
      // Unknown, already used (they are single-use), or revoked.
      if (!t || t.refreshUsed)
        return oauthError('bad_refresh_token', 'The refresh token passed is incorrect or expired.');
      // Using it ends the old pair: its access token stops working at once.
      t.refreshUsed = true;
      t.live = false;
      return issue(t.scopes);
    }
    return oauthError('unsupported_grant_type', 'The grant_type is not supported.');
  }

  function handle(method, url, body, headers) {
    const u = new URL(url);
    const path = u.pathname;
    if (u.hostname === 'github.com') return login(method, path, body);
    // A token of the kind issued above has to be a live one. Anything else passes for a PAT.
    const bearer = /^Bearer (.+)$/.exec(header(headers, 'authorization') ?? '')?.[1] ?? '';
    const issued = auth.tokens.find((t) => t.access === bearer);
    if (bearer.startsWith('gho_') && !issued?.live) return json({ message: 'Bad credentials' }, 401);
    if (method !== 'GET' && path !== '/graphql') {
      mutations.push(`${method} ${path}${body ? ` ${body}` : ''}`);
    }
    if (method === 'GET' && path === '/user') {
      const scopes = issued ? issued.scopes.join(', ') : 'notifications, repo';
      return json({ login: 'octocat', id: 583231 }, 200, { 'X-OAuth-Scopes': scopes });
    }
    if (method === 'GET' && path === '/notifications') return list(u, headers);
    if (method === 'POST' && path === '/graphql') return graphql(body);

    let m = path.match(/^\/notifications\/threads\/(\d+)$/);
    if (m) {
      const t = threads.find((x) => x.id === m[1]);
      if (!t) return json({ message: 'Not Found' }, 404);
      if (method === 'GET') {
        // Conditional requests: the ETag changes whenever the thread does.
        const etag = `W/"${t.id}-${t.unread}-${t.updated_at}"`;
        if (header(headers, 'if-none-match') === etag) return { status: 304, headers: { ETag: etag }, body: null };
        return json(t, 200, { ETag: etag });
      }
      if (method === 'PATCH') {
        t.unread = false;
        t.last_read_at = new Date().toISOString();
        return empty(205);
      }
      if (method === 'DELETE') {
        t.done = true;
        t.unread = false;
        return empty(204);
      }
    }
    m = path.match(/^\/notifications\/threads\/(\d+)\/subscription$/);
    if (m && method === 'PUT') {
      const ignored = JSON.parse(body ?? '{}').ignored === true;
      return json({ subscribed: !ignored, ignored });
    }

    m = path.match(/^\/repos\/([^/]+\/[^/]+)\/notifications$/);
    if (m && method === 'PUT') {
      const { last_read_at } = JSON.parse(body ?? '{}');
      for (const t of threads) if (t.repository.full_name === m[1] && t.updated_at <= last_read_at) t.unread = false;
      return empty(205);
    }
    if (path === '/notifications' && method === 'PUT') {
      const { last_read_at } = JSON.parse(body ?? '{}');
      for (const t of threads) if (t.updated_at <= last_read_at) t.unread = false;
      return empty(205);
    }
    m = path.match(/^\/repos\/([^/]+\/[^/]+)\/releases\/(\d+)$/);
    if (m && method === 'GET') {
      return json({
        id: Number(m[2]),
        html_url: `https://github.com/${m[1]}/releases/tag/v2.0.0`,
        author: { login: 'releasebot' },
        published_at: iso(360 * MIN),
        body: '## Highlights\r\n\r\n- Faster startup\r\n- A plugin system',
      });
    }
    return json({ message: `fake GitHub: no route for ${method} ${path}` }, 404);
  }

  // `add`, `nodes` and `timelines` are for dev-github.mjs, which adds data of its own.
  return { handle, mutations, threads, auth, requests, api, add, nodes, timelines };
}

/** What the inbox should show for the fake's threads (not injected; used by the tests in Node). */
export function expectedView(threads, { cap, showRead = false, workflow = 'done' }) {
  const items = threads.filter((t) => !t.done && ((workflow === 'read' && showRead) || t.unread));
  const perRepo = new Map();
  for (const t of items) perRepo.set(t.repository.full_name, (perRepo.get(t.repository.full_name) ?? 0) + 1);
  const unread = items.filter((t) => t.unread).length;
  return {
    repos: perRepo.size,
    rows: [...perRepo.values()].reduce((sum, n) => sum + Math.min(cap, n), 0),
    hidden: [...perRepo.values()].reduce((sum, n) => sum + Math.max(0, n - cap), 0),
    items: items.length,
    unread,
    /** Header / title count: everything listed (done workflow) or unread (read workflow). */
    count: workflow === 'done' ? items.length : unread,
  };
}
