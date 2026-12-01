import type { Thread } from './types';

const API = 'https://api.github.com';

// Plain fields instead of constructor parameter properties throughout this file: the unit tests
// load it with Node's type stripping, which only removes syntax and can't emit those.
export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * The absolute URL for an API path or URL; throws an ApiError (status 0) unless it is on
 * api.github.com. The token goes out with every request and some URLs come from response data
 * (the Link header, `subject.url`), so nothing else may ever reach fetch().
 */
function apiUrl(path: string): URL {
  let url: URL | null = null;
  try {
    url = new URL(path, `${API}/`);
  } catch {}
  if (!url || url.origin !== API || url.username || url.password) {
    throw new ApiError(0, `Refusing to send the GitHub token to ${url ? url.origin : 'an invalid URL'}`);
  }
  return url;
}

function linkRel(header: string | null, rel: string): string | null {
  const m = header?.match(new RegExp(`<([^>]+)>;\\s*rel="${rel}"`));
  return m ? m[1] : null;
}

export interface GraphQLResponse<T = unknown> {
  data?: T;
  errors?: { message: string }[];
}

export class GitHub {
  readonly #token: string;

  constructor(token: string) {
    this.#token = token;
  }

  /** `path` is an API path ("/user") or a full https://api.github.com URL; anything else throws. */
  async req(method: string, path: string, body?: unknown): Promise<Response> {
    const url = apiUrl(path);
    const what = `${method} ${url.pathname}${url.search}`;
    const res = await fetch(url.href, {
      method,
      cache: 'no-store',
      // GitHub 301s renamed repos to another api.github.com URL, so redirects are followed. Should
      // one ever point elsewhere, fetch drops Authorization on the cross-origin hop (Fetch
      // standard) and the response is refused below.
      redirect: 'follow',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${this.#token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    // Where the response came from after redirects (empty for synthetic responses in tests).
    if (res.url && new URL(res.url).origin !== API) {
      throw new ApiError(0, `${what}: redirected away from api.github.com`);
    }
    if (!res.ok) {
      let msg = res.statusText;
      try {
        msg = ((await res.json()) as { message?: string }).message || msg;
      } catch {}
      throw new ApiError(res.status, `${what}: ${res.status} ${msg}`);
    }
    return res;
  }

  async user(): Promise<{ login: string; scopes: string[] }> {
    const res = await this.req('GET', '/user');
    const { login } = (await res.json()) as { login: string };
    const scopes = (res.headers.get('X-OAuth-Scopes') ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    return { login, scopes };
  }

  /** All notifications, following pagination (the API caps per_page at 50). */
  async listNotifications({ all = false, maxPages = 40 } = {}): Promise<{ items: Thread[]; truncated: boolean }> {
    let url: string | null = `/notifications?all=${all}&per_page=50`;
    const items: Thread[] = [];
    let pages = 0;
    while (url) {
      if (pages >= maxPages) return { items, truncated: true };
      const res = await this.req('GET', url);
      items.push(...((await res.json()) as Thread[]));
      pages++;
      // From response data: req() refuses it unless it is an api.github.com URL.
      url = linkRel(res.headers.get('Link'), 'next');
    }
    return { items, truncated: false };
  }

  /** Cheap unread count: with per_page=1 the "last" page number is the total. */
  async unreadCount(): Promise<number> {
    const res = await this.req('GET', '/notifications?per_page=1');
    const last = linkRel(res.headers.get('Link'), 'last');
    const page = last ? new URL(last).searchParams.get('page') : null;
    if (page) return Number(page);
    return ((await res.json()) as unknown[]).length;
  }

  getThread(threadId: string): Promise<Thread> {
    return this.getJson<Thread>(`/notifications/threads/${threadId}`);
  }

  markRead(threadId: string) {
    return this.req('PATCH', `/notifications/threads/${threadId}`);
  }

  markDone(threadId: string) {
    return this.req('DELETE', `/notifications/threads/${threadId}`);
  }

  unsubscribe(threadId: string) {
    return this.req('PUT', `/notifications/threads/${threadId}/subscription`, { ignored: true });
  }

  /** Marks every notification in the repo updated at or before `lastReadAt` as read. */
  markRepoRead(fullName: string, lastReadAt: string) {
    return this.req('PUT', `/repos/${fullName}/notifications`, { last_read_at: lastReadAt });
  }

  markAllRead(lastReadAt: string) {
    return this.req('PUT', '/notifications', { last_read_at: lastReadAt, read: true });
  }

  async graphql<T>(query: string): Promise<GraphQLResponse<T>> {
    return (await this.req('POST', '/graphql', { query })).json();
  }

  /** GET an API path or URL. URLs taken from response data are fine: req() checks the origin. */
  async getJson<T>(url: string): Promise<T> {
    return (await this.req('GET', url)).json();
  }
}

/** Run fn over items with limited concurrency; resolves to the items whose fn threw. */
export async function runPool<T>(items: T[], fn: (item: T) => Promise<unknown>, concurrency = 8): Promise<T[]> {
  const failed: T[] = [];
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
