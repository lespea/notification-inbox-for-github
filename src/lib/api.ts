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

/**
 * The time in a GitHub-Authentication-Token-Expiration header ("2026-12-30 08:00:00 UTC", or with
 * a numeric offset such as "-0700"), as epoch ms; null if it isn't in a form known here.
 */
export function parseTokenExpiration(header: string): number | null {
  const m = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)\s*(UTC|Z|[+-]\d\d:?\d\d)?$/.exec(header.trim());
  if (!m) return null;
  const zone = !m[3] || m[3] === 'UTC' ? 'Z' : m[3].replace(/^([+-]\d\d)(\d\d)$/, '$1:$2');
  const ms = Date.parse(`${m[1]}T${m[2]}${zone}`);
  return Number.isNaN(ms) ? null : ms;
}

export interface GraphQLResponse<T = unknown> {
  data?: T;
  errors?: { message: string }[];
}

/**
 * Where a client gets its token, asked before every request. A string given to the constructor is
 * a fixed token (a pasted personal access token); auth.ts has the source for a sign-in, whose
 * access token expires and is renewed.
 */
export interface TokenSource {
  /** The token to send now; an expiring one is renewed first when due. Rejects if there is none. */
  get(): Promise<string>;
  /**
   * A request sent with `used` was answered 401. Resolves to true if another token is available
   * now (renewed here, or by another extension page meanwhile), so the request is worth one retry.
   */
  rejected(used: string): Promise<boolean>;
}

export interface GitHubOptions {
  /** How often a rate-limited request is retried after waiting out the limit. Default 3; 0 = never. */
  retries?: number;
  /** Called once each time a new rate-limit pause begins, with its length in seconds. */
  onWait?: (seconds: number) => void;
}

/** The longest rate-limit wait (seconds) that is sat out; a longer one fails the request instead. */
const MAX_WAIT = 90;
/** GitHub's advice when a rate-limited response doesn't say when to come back: wait a minute. */
const DEFAULT_WAIT = 60;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Seconds to wait if `res` is a rate-limit response (primary or secondary), else null. Follows
 * https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api:
 * Retry-After if present; else the reset time if the primary limit is used up; else a minute.
 */
function rateLimitWait(res: Response, now: number): number | null {
  const retryAfter = res.headers.get('Retry-After')?.trim() || null;
  const exhausted = res.headers.get('X-RateLimit-Remaining') === '0';
  if (res.status !== 429 && !(res.status === 403 && (retryAfter || exhausted))) return null;
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) return Math.max(1, seconds);
    const date = Date.parse(retryAfter); // the header may also be an HTTP date
    if (!Number.isNaN(date)) return Math.max(1, (date - now) / 1000);
  }
  // Every response carries X-RateLimit-Reset; it only says when to retry if nothing is left.
  const reset = Number(res.headers.get('X-RateLimit-Reset'));
  if (exhausted && reset > 0) return Math.max(1, reset - now / 1000 + 1);
  return DEFAULT_WAIT;
}

/** "at 2:05 PM (in 35 min)" for a wait in seconds from `now`. */
function resetText(seconds: number, now: number): string {
  const at = new Date(now + seconds * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return `at ${at} (in ${seconds < 90 ? `${Math.ceil(seconds)} s` : `${Math.ceil(seconds / 60)} min`})`;
}

export class GitHub {
  readonly #source: TokenSource;
  readonly #retries: number;
  readonly #onWait: ((seconds: number) => void) | undefined;
  /** Rate-limit pause: no request of this client is sent before this time (epoch ms). */
  #pausedUntil = 0;
  /** getThread()'s cache, by thread id. Per client, so another account starts with an empty one. */
  readonly #threads = new Map<string, { etag: string; json: string }>();

  constructor(token: string | TokenSource, options: GitHubOptions = {}) {
    this.#source = typeof token === 'string' ? { get: async () => token, rejected: async () => false } : token;
    this.#retries = Math.max(0, options.retries ?? 3);
    this.#onWait = options.onWait;
  }

  /** Hold every request of this client for `seconds`, unless a pause already lasts that long. */
  #pause(seconds: number) {
    const now = Date.now();
    const until = now + seconds * 1000;
    if (until <= this.#pausedUntil) return;
    const isNew = this.#pausedUntil <= now;
    this.#pausedUntil = until;
    if (!isNew) return; // an extended pause was already announced
    try {
      this.#onWait?.(Math.ceil(seconds));
    } catch (e) {
      console.warn(e);
    }
  }

  async #whilePaused() {
    for (let ms = this.#pausedUntil - Date.now(); ms > 0; ms = this.#pausedUntil - Date.now()) await sleep(ms);
  }

  /**
   * `path` is an API path ("/user") or a full https://api.github.com URL; anything else throws.
   *
   * Rate limits (429, or 403 with Retry-After or no requests remaining): if GitHub asks for a wait
   * of at most MAX_WAIT seconds, every request of this client pauses that long and this one is
   * retried, up to `retries` times. Otherwise it fails with an ApiError saying when the limit resets.
   *
   * A 401 is retried once, with a new token, if the token source has one (see TokenSource).
   *
   * Any status but 2xx throws an ApiError, except a 304 answering a conditional request (an
   * If-None-Match in `headers`), which is returned for the caller to use its cached copy.
   */
  async req(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<Response> {
    const url = apiUrl(path);
    const what = `${method} ${url.pathname}${url.search}`;
    let renewed = false;
    for (let attempt = 0; ; attempt++) {
      await this.#whilePaused();
      const token = await this.#source.get();
      const res = await fetch(url.href, {
        method,
        cache: 'no-store',
        // GitHub 301s renamed repos to another api.github.com URL, so redirects are followed. Should
        // one ever point elsewhere, fetch drops Authorization on the cross-origin hop (Fetch
        // standard) and the response is refused below.
        redirect: 'follow',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'X-GitHub-Api-Version': '2022-11-28',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...headers,
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      // Where the response came from after redirects (empty for synthetic responses in tests).
      if (res.url && new URL(res.url).origin !== API) {
        throw new ApiError(0, `${what}: redirected away from api.github.com`);
      }
      const now = Date.now();
      const wait = rateLimitWait(res, now);
      if (wait !== null) {
        if (attempt >= this.#retries || wait > MAX_WAIT) {
          throw new ApiError(
            res.status,
            `${what}: ${res.status} rate limited by GitHub; the limit resets ${resetText(wait, now)}`,
          );
        }
        res.body?.cancel().catch(() => {});
        this.#pause(wait);
        continue;
      }
      if (res.status === 401 && !renewed && (await this.#source.rejected(token))) {
        renewed = true;
        attempt--; // not one of the rate-limit retries
        res.body?.cancel().catch(() => {});
        continue;
      }
      if (res.status === 304 && headers?.['If-None-Match']) return res;
      if (!res.ok) {
        let msg = res.statusText;
        try {
          msg = ((await res.json()) as { message?: string }).message || msg;
        } catch {}
        throw new ApiError(res.status, `${what}: ${res.status} ${msg}`);
      }
      return res;
    }
  }

  async user(): Promise<{ login: string; scopes: string[]; expiration: string | null }> {
    const res = await this.req('GET', '/user');
    const { login } = (await res.json()) as { login: string };
    const scopes = (res.headers.get('X-OAuth-Scopes') ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    // GitHub sends this header only for a token that has an expiration date.
    const expiration = res.headers.get('GitHub-Authentication-Token-Expiration')?.trim() || null;
    return { login, scopes, expiration };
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

  /**
   * One thread, as a conditional request: the client remembers each thread's ETag and body, and
   * GitHub answers 304 (which doesn't count against the rate limit) while it hasn't changed. The
   * done workflow asks for every opened thread on every refresh, so this is most of its requests.
   * Each call returns a fresh object; callers mutate threads and put them in reactive state.
   */
  async getThread(threadId: string): Promise<Thread> {
    const cached = this.#threads.get(threadId);
    let res: Response;
    try {
      res = await this.req(
        'GET',
        `/notifications/threads/${threadId}`,
        undefined,
        cached && { 'If-None-Match': cached.etag },
      );
    } catch (e) {
      if (e instanceof ApiError && (e.status === 404 || e.status === 410)) this.#threads.delete(threadId);
      throw e;
    }
    if (res.status === 304 && cached) return JSON.parse(cached.json) as Thread;
    const json = await res.text();
    const thread = JSON.parse(json) as Thread;
    const etag = res.headers.get('ETag');
    if (etag) this.#threads.set(threadId, { etag, json });
    else this.#threads.delete(threadId);
    return thread;
  }

  markRead(threadId: string) {
    return this.req('PATCH', `/notifications/threads/${threadId}`);
  }

  markDone(threadId: string) {
    this.#threads.delete(threadId);
    return this.req('DELETE', `/notifications/threads/${threadId}`);
  }

  unsubscribe(threadId: string) {
    return this.req('PUT', `/notifications/threads/${threadId}/subscription`, { ignored: true });
  }

  /**
   * Takes unsubscribe() back: "Set a thread subscription" with `ignored: false` subscribes to a
   * thread that was ignored. (DELETE on the subscription is not the undo; that one mutes the thread.)
   */
  resubscribe(threadId: string) {
    return this.req('PUT', `/notifications/threads/${threadId}/subscription`, { ignored: false });
  }

  /** Marks every notification in the repo updated at or before `lastReadAt` as read. */
  markRepoRead(fullName: string, lastReadAt: string) {
    return this.req('PUT', `/repos/${fullName}/notifications`, { last_read_at: lastReadAt });
  }

  markAllRead(lastReadAt: string) {
    return this.req('PUT', '/notifications', { last_read_at: lastReadAt, read: true });
  }

  async graphql<T>(query: string, variables?: Record<string, unknown>): Promise<GraphQLResponse<T>> {
    return (await this.req('POST', '/graphql', variables ? { query, variables } : { query })).json();
  }

  /** GET an API path or URL. URLs taken from response data are fine: req() checks the origin. */
  async getJson<T>(url: string): Promise<T> {
    return (await this.req('GET', url)).json();
  }
}

/**
 * Run fn over items with limited concurrency; resolves to the items whose fn threw.
 *
 * The default is what bulk actions (mark read / done / unsubscribe) use. GitHub's secondary rate
 * limits count a mutating request as 5 points of 900 per minute and penalise bursts of concurrent
 * requests, so it is kept low; the actions are optimistic, so nobody waits on them.
 */
export async function runPool<T>(items: T[], fn: (item: T) => Promise<unknown>, concurrency = 4): Promise<T[]> {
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
