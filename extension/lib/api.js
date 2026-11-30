const API = 'https://api.github.com';

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function nextLink(header) {
  if (!header) return null;
  const m = header.match(/<([^>]+)>;\s*rel="next"/);
  return m ? m[1] : null;
}

function lastPage(header) {
  if (!header) return null;
  const m = header.match(/<([^>]+)>;\s*rel="last"/);
  if (!m) return null;
  const page = new URL(m[1]).searchParams.get('page');
  return page ? Number(page) : null;
}

export class GitHub {
  constructor(token) {
    this.token = token;
  }

  async req(method, path, { body, headers = {} } = {}) {
    const url = path.startsWith('http') ? path : API + path;
    const res = await fetch(url, {
      method,
      cache: 'no-store',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${this.token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      let msg = res.statusText;
      try {
        msg = (await res.json()).message || msg;
      } catch {}
      throw new ApiError(res.status, `${method} ${url.replace(API, '')}: ${res.status} ${msg}`);
    }
    return res;
  }

  async user() {
    const res = await this.req('GET', '/user');
    return { user: await res.json(), scopes: res.headers.get('X-OAuth-Scopes') ?? '' };
  }

  /** All notifications (follows pagination). The API caps per_page at 50. */
  async listNotifications({ all = false, maxPages = 40 } = {}) {
    let url = `${API}/notifications?all=${all}&per_page=50`;
    const items = [];
    let pages = 0;
    let truncated = false;
    while (url) {
      if (pages >= maxPages) {
        truncated = true;
        break;
      }
      const res = await this.req('GET', url);
      items.push(...(await res.json()));
      pages++;
      url = nextLink(res.headers.get('Link'));
    }
    return { items, truncated };
  }

  /** Cheap unread count: with per_page=1 the "last" page number is the total. */
  async unreadCount() {
    const res = await this.req('GET', '/notifications?per_page=1');
    const last = lastPage(res.headers.get('Link'));
    if (last != null) return last;
    return (await res.json()).length;
  }

  markRead(threadId) {
    return this.req('PATCH', `/notifications/threads/${threadId}`);
  }

  markDone(threadId) {
    return this.req('DELETE', `/notifications/threads/${threadId}`);
  }

  unsubscribe(threadId) {
    return this.req('PUT', `/notifications/threads/${threadId}/subscription`, {
      body: { ignored: true },
    });
  }

  markRepoRead(fullName, lastReadAt) {
    return this.req('PUT', `/repos/${fullName}/notifications`, {
      body: { last_read_at: lastReadAt },
    });
  }

  markAllRead(lastReadAt) {
    return this.req('PUT', '/notifications', { body: { last_read_at: lastReadAt, read: true } });
  }

  async graphql(query) {
    const res = await this.req('POST', '/graphql', { body: { query } });
    return res.json();
  }

  async getJson(url) {
    return (await this.req('GET', url)).json();
  }
}

/** Run fn over items with limited concurrency; resolves to the items whose fn threw. */
export async function runPool(items, fn, concurrency = 8) {
  const failed = [];
  let i = 0;
  const worker = async () => {
    while (i < items.length) {
      const item = items[i++];
      try {
        await fn(item);
      } catch (e) {
        console.warn(e);
        failed.push(item);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return failed;
}
