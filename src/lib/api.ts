import type { Thread } from './types';

const API = 'https://api.github.com';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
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
  constructor(private readonly token: string) {}

  async req(method: string, path: string, body?: unknown): Promise<Response> {
    const url = path.startsWith('http') ? path : API + path;
    const res = await fetch(url, {
      method,
      cache: 'no-store',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${this.token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      let msg = res.statusText;
      try {
        msg = ((await res.json()) as { message?: string }).message || msg;
      } catch {}
      throw new ApiError(res.status, `${method} ${url.replace(API, '')}: ${res.status} ${msg}`);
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
    let url: string | null = `${API}/notifications?all=${all}&per_page=50`;
    const items: Thread[] = [];
    let pages = 0;
    while (url) {
      if (pages >= maxPages) return { items, truncated: true };
      const res = await this.req('GET', url);
      items.push(...((await res.json()) as Thread[]));
      pages++;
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
    return this.getJson<Thread>(`${API}/notifications/threads/${threadId}`);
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
