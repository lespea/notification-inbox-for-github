// A fake api.github.com with a fixed set of notifications, for deterministic tests and CI.
//
// `createFakeGitHub` must stay self-contained (no imports, no outer variables): tests/firefox.mjs
// injects its source text into the extension's pages, and tests/smoke.mjs calls it directly.
//
// Scenarios:
//   default         12 threads in 3 repos (10 unread): issues, PRs and discussions in every state, a
//                   release, a repo above the per-repo cap, and read threads.
//   no-discussions  the same minus discussions, so no batch needs the Discussion GraphQL fragment
//                   (an unused fragment makes GitHub reject the whole query).
//
// Like GitHub it is stateful: done (DELETE) takes a thread off the list (it stays readable by id,
// read, which is what restoring a done thread relies on; remove it from `threads` to make it gone),
// mark-read flips `unread`, and every mutating call is recorded in `mutations`. Thread GETs carry an ETag and answer 304 to a matching
// If-None-Match; pass the request headers as handle()'s fourth argument.

export function createFakeGitHub({ now = Date.now(), scenario = 'default' } = {}) {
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
  const threads = [];
  let nextId = 1001;
  const add = (full, ownerId, { type, number, title, state, reason = 'subscribed', ago, read = false }) => {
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
      last_read_at: read ? iso(ago - MIN) : null,
      subject: { title, url: subjectUrl, latest_comment_url: comment, type },
      repository: r,
      url: `${API}/notifications/threads/${id}`,
      subscription_url: `${API}/notifications/threads/${id}/subscription`,
    });
    const htmlKind = { issues: 'issues', pulls: 'pull', discussions: 'discussions' }[kind];
    const base = { url: `https://github.com/${full}/${htmlKind}/${number}`, author: { login: `user${number}` } };
    if (type === 'Issue') {
      nodes[`${full}#${number}`] = {
        __typename: 'Issue',
        ...base,
        state: state === 'open' ? 'OPEN' : 'CLOSED',
        stateReason: state === 'not_planned' ? 'NOT_PLANNED' : state === 'open' ? null : 'COMPLETED',
      };
    } else if (type === 'PullRequest') {
      nodes[`${full}#${number}`] = {
        __typename: 'PullRequest',
        ...base,
        state: state === 'merged' ? 'MERGED' : state === 'closed' ? 'CLOSED' : 'OPEN',
        isDraft: state === 'draft',
      };
    } else if (type === 'Discussion') {
      nodes[`${full}#${number}`] = {
        __typename: 'Discussion',
        ...base,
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
  });
  rocket({
    type: 'PullRequest',
    number: 102,
    title: 'Add retry with exponential backoff',
    state: 'open',
    reason: 'review_requested',
    ago: 20 * MIN,
  });
  rocket({ type: 'PullRequest', number: 99, title: 'Bump tokio to 1.48', state: 'merged', ago: 60 * MIN });
  rocket({
    type: 'PullRequest',
    number: 98,
    title: 'Experimental async runtime',
    state: 'draft',
    reason: 'author',
    ago: 120 * MIN,
  });
  rocket({ type: 'Issue', number: 90, title: 'Typo in the configuration docs', state: 'completed', ago: 180 * MIN });
  rocket({
    type: 'PullRequest',
    number: 88,
    title: 'Remove the legacy v1 API',
    state: 'closed',
    reason: 'comment',
    ago: 300 * MIN,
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
    });
    add('acme/docs', 9919, {
      type: 'Discussion',
      number: 11,
      title: 'Roadmap for 2027',
      state: 'answered',
      ago: 240 * MIN,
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

  function list(u) {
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
    return json(items.slice((page - 1) * perPage, page * perPage), 200, links.length ? { Link: links.join(', ') } : {});
  }

  function graphql(body) {
    const { query } = JSON.parse(body ?? '{}');
    // Mirror GitHub's validation of fragments, which bit us once.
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
      for (const f of block.matchAll(/(n\d+):(issueOrPullRequest|discussion)\(number:(\d+)\)/g)) {
        const node = nodes[`${m[2]}/${m[3]}#${f[3]}`];
        const fits =
          node && (f[2] === 'discussion' ? node.__typename === 'Discussion' : node.__typename !== 'Discussion');
        out[f[1]] = fits ? node : null;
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

  function handle(method, url, body, headers) {
    const u = new URL(url);
    const path = u.pathname;
    if (method !== 'GET' && path !== '/graphql') {
      mutations.push(`${method} ${path}${body ? ` ${body}` : ''}`);
    }
    if (method === 'GET' && path === '/user') {
      return json({ login: 'octocat', id: 583231 }, 200, { 'X-OAuth-Scopes': 'notifications, repo' });
    }
    if (method === 'GET' && path === '/notifications') return list(u);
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
      });
    }
    return json({ message: `fake GitHub: no route for ${method} ${path}` }, 404);
  }

  return { handle, mutations, threads };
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
