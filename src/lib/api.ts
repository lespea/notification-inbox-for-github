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
export function apiUrl(path: string): URL {
  let url: URL | null = null;
  try {
    url = new URL(path, `${API}/`);
  } catch {}
  if (!url || url.origin !== API || url.username || url.password) {
    throw new ApiError(0, `Refusing to send the GitHub token to ${url ? url.origin : 'an invalid URL'}`);
  }
  return url;
}

/**
 * Whether `id` looks like a notification thread id: all digits, as GitHub's are. Thread ids don't
 * only come from GitHub: the opened and restored threads are kept in storage.local (settings.ts),
 * which the script the extension runs in github.com pages can write too.
 */
export function isThreadId(id: unknown): id is string {
  return typeof id === 'string' && /^\d{1,32}$/.test(id);
}

/**
 * The API path of a notification thread; throws an ApiError (status 0) for anything but a thread
 * id. The id becomes part of the path, so one like "../../user" would name any other API path, for
 * every method the thread requests use.
 */
function threadPath(threadId: string): string {
  if (!isThreadId(threadId)) throw new ApiError(0, 'Not a notification thread id');
  return `/notifications/threads/${threadId}`;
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

/** One HTTP exchange with the API, as GitHub.req() hands it to its transport. */
export interface ApiRequest {
  method: string;
  /** Always on api.github.com: req() has checked it. */
  url: URL;
  /** Sent as JSON. */
  body?: unknown;
  /** Extra request headers: only ever If-None-Match. */
  headers?: Record<string, string>;
}

/**
 * Sends one request with the user's token and resolves to GitHub's answer, whatever its status.
 * Everything else a client does (pagination, ETag caches, rate-limit pauses, error texts) stays in
 * GitHub, so the inbox can hand this single step to the extension's background (api-relay.ts),
 * which holds the token, while the settings page and the background use tokenTransport().
 */
export type Transport = (request: ApiRequest) => Promise<Response>;

/** "GET /notifications?all=false" for error messages. */
export function describeRequest(method: string, url: URL): string {
  return `${method} ${url.pathname}${url.search}`;
}

/**
 * The transport that holds the token: asks `source` for it before every request, refuses a
 * response that was redirected off api.github.com, and on a 401 retries once if the source has
 * another token by then (see TokenSource).
 */
export function tokenTransport(source: TokenSource): Transport {
  return async ({ method, url, body, headers }) => {
    let renewed = false;
    for (;;) {
      const token = await source.get();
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
        throw new ApiError(0, `${describeRequest(method, url)}: redirected away from api.github.com`);
      }
      if (res.status === 401 && !renewed && (await source.rejected(token))) {
        renewed = true;
        res.body?.cancel().catch(() => {});
        continue;
      }
      return res;
    }
  };
}

export interface GitHubOptions {
  /** How often a rate-limited request is retried after waiting out the limit. Default 3; 0 = never. */
  retries?: number;
  /** Called once each time a new rate-limit pause begins, with its length in seconds. */
  onWait?: (seconds: number) => void;
}

/** The page size of the notification lists: the most the API gives. */
const PER_PAGE = 50;

/** A page of a notifications list as it was last answered, for asking again conditionally. */
interface CachedPage {
  etag: string;
  json: string;
  /** The page after it (the Link header's "next"), or null if it was the last one. */
  next: string | null;
  /** It held PER_PAGE threads. */
  full: boolean;
  /** First page only: how many pages the list had (1 if that isn't known). */
  last: number;
}

/** Runs a task once fewer than the limit are running; `first`: ahead of those already waiting. */
export type Slots = <T>(task: () => Promise<T>, first?: boolean) => Promise<T>;

/** At most `limit` tasks at a time, over everything that is given the same Slots. */
export function slots(limit: number): Slots {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async (task, first = false) => {
    // A task that ends hands its slot straight to the next one, so `running` stays as it is.
    if (running >= limit) await new Promise<void>((go) => (first ? waiting.unshift(go) : waiting.push(go)));
    else running++;
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}

/** How many requests that only read are sent at a time when loading the inbox. */
export const READS_AT_ONCE = 6;

/** The number of the page a Link header URL names; 1 if there is none. */
function pageNumber(url: string | null): number {
  const n = Number(url ? new URL(url, API).searchParams.get('page') : 1);
  return Number.isInteger(n) && n > 0 ? n : 1;
}

/**
 * unreadCount()'s answer, which the next call can be given to ask conditionally. `etag` is that of
 * the list the count was read from; null if the count can't be had from one conditional request.
 */
export interface UnreadCount {
  count: number;
  etag: string | null;
}

/**
 * Whether a poll timer that fires at `now` may poll, given the client's `pollAgainAt` (the same
 * times: epoch ms). Timers fire a little early as well as late, so a few seconds short of it counts.
 */
export function pollDue(pollAgainAt: number, now = Date.now()): boolean {
  return now >= pollAgainAt - 5000;
}

/** What a badge poll leaves for the next one: its answer, and when GitHub wants to be polled again. */
export type LastPoll = UnreadCount & { pollAgainAt: number };

/**
 * One poll for the badge, given what the last one left (null: there was none, or it was another
 * account's). `changed` says the unread list is not what it was then. A `timed` poll (a timer's,
 * not one somebody asked for) resolves to null, without asking, while GitHub doesn't want one.
 */
export async function pollUnread(
  gh: GitHub,
  last: LastPoll | null,
  { timed = false, now = Date.now() } = {},
): Promise<{ last: LastPoll; changed: boolean } | null> {
  if (timed && last && !pollDue(last.pollAgainAt, now)) return null;
  const { count, etag } = await gh.unreadCount(last);
  return {
    last: { count, etag, pollAgainAt: gh.pollAgainAt },
    changed: !last || last.count !== count || last.etag !== etag,
  };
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
  readonly #transport: Transport;
  readonly #retries: number;
  readonly #onWait: ((seconds: number) => void) | undefined;
  /** Rate-limit pause: no request of this client is sent before this time (epoch ms). */
  #pausedUntil = 0;
  /** getThread()'s cache, by thread id. Per client, so another account starts with an empty one. */
  readonly #threads = new Map<string, { etag: string; json: string }>();
  /** listNotifications()'s cache: for the unread list (false) and the list of all (true), each page by URL. */
  readonly #lists = new Map<boolean, Map<string, CachedPage>>();
  /**
   * The earliest time (epoch ms) GitHub wants the notifications polled again: when the last list or
   * count request was sent, plus the X-Poll-Interval it was answered with. 0 before the first one.
   */
  pollAgainAt = 0;

  /**
   * `auth`: a fixed token (a pasted personal access token), a TokenSource (auth.ts has the one for
   * a sign-in), or a Transport that sends the requests some other way (the inbox's: api-relay.ts).
   */
  constructor(auth: string | TokenSource | Transport, options: GitHubOptions = {}) {
    this.#transport =
      typeof auth === 'function'
        ? auth
        : tokenTransport(typeof auth === 'string' ? { get: async () => auth, rejected: async () => false } : auth);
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
   * A 401 is retried once, with a new token, if the token source has one (tokenTransport()).
   *
   * Any status but 2xx throws an ApiError, except a 304 answering a conditional request (an
   * If-None-Match in `headers`), which is returned for the caller to use its cached copy.
   */
  async req(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<Response> {
    const url = apiUrl(path);
    const what = describeRequest(method, url);
    for (let attempt = 0; ; attempt++) {
      await this.#whilePaused();
      const res = await this.#transport({ method, url, body, headers });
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

  /** Note the X-Poll-Interval (seconds; GitHub raises it under load) of a poll sent at `sentAt`. */
  #polled(res: Response, sentAt: number) {
    const seconds = Number(res.headers.get('X-Poll-Interval'));
    this.pollAgainAt = Number.isFinite(seconds) && seconds > 0 ? sentAt + seconds * 1000 : 0;
  }

  /**
   * All notifications, following pagination (the API caps per_page at 50).
   *
   * Every page is a conditional request, like getThread(): the client remembers each page's ETag
   * and body, and GitHub answers 304 (not counted against the rate limit) while the page is the
   * same. GitHub does not honour If-Modified-Since here, whatever its documentation says; ETags it
   * does. An ETag covers the body only, so each page has to be asked for: an unchanged first page
   * says nothing about the second. Threads are fresh objects on every call.
   *
   * The first page says how many there are, so the others are asked for side by side, in `slot`s.
   * Whatever follows the last of them (the list grew, or the first page didn't say) is then
   * followed link by link. A thread may be on two pages if the list changes meanwhile.
   *
   * `onPage` is told after each page how many have come, and of how many (as far as is known: a
   * list that grows meanwhile has more).
   */
  async listNotifications({
    all = false,
    maxPages = 40,
    slot = slots(READS_AT_ONCE),
    onPage,
  }: {
    all?: boolean;
    maxPages?: number;
    slot?: Slots;
    onPage?: (done: number, total: number) => void;
  } = {}): Promise<{ items: Thread[]; truncated: boolean }> {
    const firstUrl = `/notifications?all=${all}&per_page=${PER_PAGE}`;
    const pages = this.#lists.get(all) ?? new Map<string, CachedPage>();
    this.#lists.set(all, pages);
    const asked = new Set<string>();
    let done = 0;
    let expected = 1;
    const get = async (url: string) => {
      asked.add(url);
      const page = await slot(() => this.#listPage(pages, url, url === firstUrl), true);
      if (url === firstUrl) expected = Math.min(Math.max(page.last, page.next ? 2 : 1), maxPages);
      onPage?.(++done, Math.max(expected, asked.size));
      return page;
    };

    const first = await get(firstUrl);
    const got = [first];
    const second = first.next;
    if (second && pageNumber(second) === 2) {
      const urls: string[] = [];
      for (let n = 2; n <= Math.min(first.last, maxPages); n++) {
        urls.push(second.replace(/([?&]page=)2(?=&|$)/, `$1${n}`));
      }
      got.push(...(await Promise.all(urls.map(get))));
    }
    let next = got[got.length - 1].next;
    while (next && !asked.has(next)) {
      if (asked.size >= maxPages) return { items: got.flatMap((p) => p.items), truncated: true };
      const page = await get(next);
      got.push(page);
      next = page.next;
    }
    // For a 304 of the first page, which can't say it: how many there turned out to be.
    const cached = pages.get(firstUrl);
    if (cached) cached.last = Math.max(1, got.findLastIndex((p) => p.items.length > 0) + 1);
    // The list got shorter: its last pages are gone.
    for (const key of pages.keys()) if (!asked.has(key)) pages.delete(key);
    return { items: got.flatMap((p) => p.items), truncated: false };
  }

  /** One page of a list, from `pages` if GitHub says that it is the same. */
  async #listPage(
    pages: Map<string, CachedPage>,
    url: string,
    isFirst: boolean,
  ): Promise<{ items: Thread[]; next: string | null; last: number }> {
    const cached = pages.get(url);
    // A full last page is asked for afresh: a 304 has no Link header, so it couldn't say that
    // another page follows it now.
    const etag = cached && (cached.next || !cached.full) ? cached.etag : null;
    const sentAt = Date.now();
    const res = await this.req('GET', url, undefined, etag ? { 'If-None-Match': etag } : undefined);
    if (isFirst) this.#polled(res, sentAt);
    if (res.status === 304 && cached) {
      return { items: JSON.parse(cached.json) as Thread[], next: cached.next, last: cached.last };
    }
    const json = await res.text();
    const items = JSON.parse(json) as Thread[];
    const link = res.headers.get('Link');
    // From response data: req() refuses it unless it is an api.github.com URL.
    const next = linkRel(link, 'next');
    const last = pageNumber(linkRel(link, 'last'));
    const tag = res.headers.get('ETag');
    if (tag) pages.set(url, { etag: tag, json, next, full: items.length >= PER_PAGE, last });
    else pages.delete(url);
    return { items, next, last };
  }

  /**
   * The number of unread notifications, for the price of one conditional request while there are
   * fewer than 50: the first page of the unread list, counted. Give it the previous answer and
   * GitHub answers 304 (not counted against the rate limit) until the list changes.
   *
   * With per_page=1 the "last" page number is the total, which is one small request, but it can't
   * be a conditional one: an ETag covers the body, not the Link header, so the 304 would hide
   * every change but one to the newest thread. That request is only made for 50 threads or more.
   */
  async unreadCount(prev?: UnreadCount | null): Promise<UnreadCount> {
    // Last time the first page was full: it is not asked for again until the count is below 50.
    if (!(prev && prev.etag === null && prev.count >= PER_PAGE)) {
      const sentAt = Date.now();
      const res = await this.req(
        'GET',
        `/notifications?per_page=${PER_PAGE}`,
        undefined,
        prev?.etag ? { 'If-None-Match': prev.etag } : undefined,
      );
      this.#polled(res, sentAt);
      if (res.status === 304 && prev) return prev;
      const page = (await res.json()) as unknown[];
      // A full page with nothing after it is counted below as well: were its ETag kept, a 304
      // couldn't say that a second page has appeared.
      if (page.length < PER_PAGE && !linkRel(res.headers.get('Link'), 'next')) {
        return { count: page.length, etag: res.headers.get('ETag') };
      }
    }
    const sentAt = Date.now();
    const res = await this.req('GET', '/notifications?per_page=1');
    this.#polled(res, sentAt);
    const last = linkRel(res.headers.get('Link'), 'last');
    const page = last ? new URL(last).searchParams.get('page') : null;
    return { count: page ? Number(page) : ((await res.json()) as unknown[]).length, etag: null };
  }

  /**
   * One thread, as a conditional request: the client remembers each thread's ETag and body, and
   * GitHub answers 304 (which doesn't count against the rate limit) while it hasn't changed. The
   * done workflow asks for every opened thread on every refresh, so this is most of its requests.
   * Each call returns a fresh object; callers mutate threads and put them in reactive state.
   */
  async getThread(threadId: string): Promise<Thread> {
    const path = threadPath(threadId);
    const cached = this.#threads.get(threadId);
    let res: Response;
    try {
      res = await this.req('GET', path, undefined, cached && { 'If-None-Match': cached.etag });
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

  async markRead(threadId: string) {
    return this.req('PATCH', threadPath(threadId));
  }

  async markDone(threadId: string) {
    const path = threadPath(threadId);
    this.#threads.delete(threadId);
    return this.req('DELETE', path);
  }

  async unsubscribe(threadId: string) {
    return this.req('PUT', `${threadPath(threadId)}/subscription`, { ignored: true });
  }

  /**
   * Takes unsubscribe() back: "Set a thread subscription" with `ignored: false` subscribes to a
   * thread that was ignored. (DELETE on the subscription is not the undo; that one mutes the thread.)
   */
  async resubscribe(threadId: string) {
    return this.req('PUT', `${threadPath(threadId)}/subscription`, { ignored: false });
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
