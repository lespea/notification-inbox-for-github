// The inbox's GitHub requests, sent by the extension's background on its behalf.
//
// The inbox page keeps the whole API client (api.ts: pagination, ETag caches, rate-limit pauses,
// error texts); only the single exchange that needs the token crosses to the background, as one
// runtime message per HTTP request, answered with plain data. So the inbox never holds a token,
// which it must not once it is drawn inside github.com pages: a content script runs in the web
// page's process. Each message is one short request, so the background (an event page Firefox
// suspends when idle) is never kept waiting; rate-limit waits happen in the page.
//
// A message is a request to spend the user's token, and it may come from a web page's process, so
// the background sends only what the inbox really asks for: the routes below, with the query
// parameters and bodies the client sends, GraphQL queries that read, and no request header but
// If-None-Match. The answer carries only the response headers the client reads.
//
// Nothing here touches the browser: background.ts and inbox-api.ts bind it, and the unit tests load
// this file with Node's type stripping (hence the `.ts` imports and no TS-only syntax).
import { ApiError, apiUrl, describeRequest, isThreadId, type Transport } from './api.ts';

/** The message type of a request for the background to send. */
export const API_MESSAGE = 'github-api';
/** The message type of a question for the AccountSummary of the account in use (auth.ts). */
export const ACCOUNT_MESSAGE = 'github-account';

/** What the inbox sends for one request. */
export interface ApiMessage {
  type: typeof API_MESSAGE;
  /** AccountSummary.id of the account the request is for: refused if that is no longer the one in use. */
  account: string;
  method: string;
  /** An API path with its query ("/notifications?all=false"), or a full https://api.github.com URL. */
  path: string;
  body?: unknown;
  headers?: { 'If-None-Match'?: string };
}

/**
 * A failure, as data. `TypeError` is fetch()'s "no answer at all" (offline, or Firefox refused to
 * send it), which the inbox tells apart from GitHub's errors (see Inbox.#failureNotice).
 */
// biome-ignore format: one variant per line reads better than a packed union
export type RelayError =
  | { name: 'ApiError'; status: number; message: string }
  | { name: 'TypeError'; message: string }
  | { name: 'Error'; message: string };

/** The background's answer: GitHub's response, or why there is none. */
// biome-ignore format: one variant per line reads better than a packed union
export type ApiReply =
  | { ok: true; status: number; statusText: string; headers: [string, string][]; body: string }
  | { ok: false; error: RelayError };

/** A message that passed checkApiMessage(): what the background sends. */
export interface CheckedRequest {
  account: string;
  method: string;
  url: URL;
  body?: unknown;
  headers?: Record<string, string>;
}

// ---------------------------------------------------------------- what may be sent

/** A repository owner: letters, digits and hyphens, not starting with a hyphen. */
const OWNER = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})';
/** A repository name: letters, digits, `.`, `_` and `-` (a name of only dots is refused below). */
const REPO = '[A-Za-z0-9._-]{1,100}';
const REPO_PATH = `/repos/${OWNER}/${REPO}`;

type Body = Record<string, 'string' | 'boolean'>;
type Query = Record<string, RegExp>;

interface Route {
  method: string;
  path: RegExp;
  /** The query parameters allowed, each with the form of its value; none if left out. */
  query?: Query;
  /** The body's keys and their types (every key optional), or a GraphQL query; no body if left out. */
  body?: Body | 'graphql';
}

const TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/;
const BOOL = /^(?:true|false)$/;
const COUNT = /^\d{1,4}$/;

/**
 * Every request the inbox makes, and nothing else (api.ts, enrich.ts, peek.ts, fetch-inbox.ts).
 * A captured thread id is checked again with isThreadId() below. The list's query is the client's
 * own (`all`, `per_page`) plus what GitHub's Link header adds for the next page (`page`, and the
 * `before`/`since`/`participating` GitHub may carry over into it); each is read-only.
 */
const ROUTES: Route[] = [
  {
    method: 'GET',
    path: /^\/notifications$/,
    query: { all: BOOL, participating: BOOL, per_page: COUNT, page: COUNT, before: TIMESTAMP, since: TIMESTAMP },
  },
  // Mark all read (Mark-read workflow), bounded by the newest timestamp shown.
  { method: 'PUT', path: /^\/notifications$/, body: { last_read_at: 'string', read: 'boolean' } },
  // getThread(), markRead(), markDone()
  { method: 'GET', path: /^\/notifications\/threads\/(\d+)$/ },
  { method: 'PATCH', path: /^\/notifications\/threads\/(\d+)$/ },
  { method: 'DELETE', path: /^\/notifications\/threads\/(\d+)$/ },
  // unsubscribe() and resubscribe(). (DELETE on a subscription mutes a thread; nothing asks for that.)
  { method: 'PUT', path: /^\/notifications\/threads\/(\d+)\/subscription$/, body: { ignored: 'boolean' } },
  { method: 'PUT', path: new RegExp(`^${REPO_PATH}/notifications$`), body: { last_read_at: 'string' } },
  // Whose a pasted token is (the history files it under the login).
  { method: 'GET', path: /^\/user$/ },
  // A release's and a commit's `subject.url`: the enrichment and the peek.
  { method: 'GET', path: new RegExp(`^${REPO_PATH}/releases/\\d{1,20}$`) },
  { method: 'GET', path: new RegExp(`^${REPO_PATH}/commits/[0-9a-fA-F]{7,64}$`) },
  // Reads only: see isReadOnlyQuery().
  { method: 'POST', path: /^\/graphql$/, body: 'graphql' },
];

/** Thrown for anything refused here: the inbox shows it like any other failed request. */
function refuse(why: string): never {
  throw new ApiError(0, `Refused by the extension: ${why}`);
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

/**
 * Whether a GraphQL document is a single read: it starts with `query` or `{` (a query either way),
 * and has no `mutation` or `subscription` keyword. String literals are removed before looking: the
 * inbox's queries spell repository names out as strings, and a repository may be called that. So
 * are comments, which could hide where the document really starts.
 */
export function isReadOnlyQuery(query: string): boolean {
  // One pass, left to right, as GraphQL reads it: a `#` inside a string is no comment, and a quote
  // inside a comment starts no string.
  const code = query
    .replace(/#[^\n\r]*|"""(?:\\"""|(?!""")[\s\S])*"""|"(?:[^"\\\n\r]|\\.)*"/g, (m) => (m.startsWith('#') ? ' ' : '""'))
    .trim();
  if (!/^(?:query(?![_0-9A-Za-z])|\{)/.test(code)) return false;
  return !/(?<![_0-9A-Za-z])(?:mutation|subscription)(?![_0-9A-Za-z])/.test(code);
}

function checkBody(method: string, path: string, body: unknown, shape: Body | undefined): unknown {
  if (body === undefined || body === null) return undefined;
  if (!shape) refuse(`${method} ${path} takes no body`);
  if (!isPlainObject(body)) refuse(`${method} ${path}: the body is not an object`);
  for (const [key, value] of Object.entries(body)) {
    if (!Object.hasOwn(shape, key)) refuse(`${method} ${path}: "${key}" is not a field it takes`);
    if (typeof value !== shape[key]) refuse(`${method} ${path}: "${key}" is not a ${shape[key]}`);
  }
  return { ...body };
}

function checkGraphQL(body: unknown): unknown {
  if (!isPlainObject(body)) refuse('a GraphQL request needs a body');
  const { query, variables } = body;
  if (typeof query !== 'string' || query.length > 100_000) refuse('a GraphQL request needs a query');
  if (!isReadOnlyQuery(query)) refuse('only GraphQL queries that read are sent');
  if (variables !== undefined && !isPlainObject(variables)) refuse('GraphQL variables must be an object');
  // Only these two: `operationName` could pick another operation of a document than the one checked.
  return variables === undefined ? { query } : { query, variables: structuredClone(variables) };
}

function checkQuery(method: string, url: URL, query: Query | undefined) {
  const what = `${method} ${url.pathname}`;
  if (url.hash) refuse(`${what}: a fragment`);
  const seen = new Set<string>();
  for (const [key, value] of url.searchParams) {
    if (!query || !Object.hasOwn(query, key)) refuse(`${what}: the query parameter "${key}"`);
    if (seen.has(key)) refuse(`${what}: "${key}" twice`);
    seen.add(key);
    if (!query[key].test(value)) refuse(`${what}: "${key}=${value}"`);
  }
}

function checkHeaders(headers: unknown): Record<string, string> | undefined {
  if (headers === undefined || headers === null) return undefined;
  if (!isPlainObject(headers)) refuse('the headers are not an object');
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (name !== 'If-None-Match') refuse(`the request header "${name}"`);
    // An ETag: printable ASCII, so nothing can end the header line.
    if (typeof value !== 'string' || !/^[\x20-\x7e]{1,256}$/.test(value)) refuse('an If-None-Match that is no ETag');
    out[name] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * The request a message asks for, if it is one the inbox makes; throws an ApiError (status 0)
 * saying why not otherwise. The message comes from another process, so nothing about it is
 * trusted: every field is checked, and only what is checked is passed on.
 */
export function checkApiMessage(raw: unknown): CheckedRequest {
  if (!isPlainObject(raw) || raw.type !== API_MESSAGE) refuse('not an API request');
  const { account, method, path, body, headers } = raw;
  if (typeof account !== 'string' || account.length > 200) refuse('the request names no account');
  if (typeof method !== 'string') refuse('no method');
  if (typeof path !== 'string' || path.length > 2048) refuse('no path');
  // An API path, or a full https://api.github.com URL (a `subject.url`); any other origin throws.
  const url = apiUrl(path);
  const route = ROUTES.find((r) => r.method === method && r.path.test(url.pathname));
  if (!route) refuse(`${method} ${url.pathname} is not a request the inbox makes`);
  // Not a name of dots ("." and ".." would be resolved away by now; this is belt and braces).
  if (url.pathname.split('/').some((seg) => /^\.+$/.test(seg))) refuse(`${method} ${url.pathname}`);
  const thread = route.path.exec(url.pathname)?.[1];
  if (thread !== undefined && !isThreadId(thread)) refuse('not a notification thread id');
  checkQuery(method, url, route.query);
  const checked = route.body === 'graphql' ? checkGraphQL(body) : checkBody(method, url.pathname, body, route.body);
  const out: CheckedRequest = { account, method, url };
  if (checked !== undefined) out.body = checked;
  const h = checkHeaders(headers);
  if (h) out.headers = h;
  return out;
}

// ---------------------------------------------------------------- the answer

/**
 * The response headers that cross back: those api.ts reads (the ETag caches, pagination, polling,
 * rate limits, and what GET /user says of the token). Nothing else, and never anything of the
 * request: its Authorization header stays in the background.
 */
export const REPLY_HEADERS = [
  'ETag',
  'Link',
  'X-Poll-Interval',
  'Retry-After',
  'X-RateLimit-Remaining',
  'X-RateLimit-Reset',
  'X-OAuth-Scopes',
  'GitHub-Authentication-Token-Expiration',
];

/** GitHub's response as plain data, for the message's answer. */
export async function toReply(res: Response): Promise<ApiReply> {
  const headers: [string, string][] = [];
  for (const name of REPLY_HEADERS) {
    const value = res.headers.get(name);
    if (value !== null) headers.push([name, value]);
  }
  return { ok: true, status: res.status, statusText: res.statusText, headers, body: await res.text() };
}

/** A failure as plain data: what the inbox needs to throw the same error again (fromReply()). */
export function toRelayError(e: unknown): RelayError {
  const message = e instanceof Error ? e.message : String(e);
  if (e instanceof ApiError) return { name: 'ApiError', status: e.status, message };
  if (e instanceof TypeError) return { name: 'TypeError', message };
  return { name: 'Error', message };
}

/** Statuses whose Response may not have a body (the Fetch standard's "null body status"). */
const NULL_BODY = new Set([101, 103, 204, 205, 304]);

/**
 * The Response the background got, rebuilt from its answer, or the error it ran into, thrown
 * again: an ApiError as an ApiError (with its status), a network failure as a TypeError, as fetch()
 * would have thrown it here.
 */
export function fromReply(reply: unknown, what: string): Response {
  const r = reply as ApiReply | null | undefined;
  if (r?.ok === true && typeof r.status === 'number' && r.status >= 200 && r.status <= 599) {
    return new Response(NULL_BODY.has(r.status) ? null : r.body, {
      status: r.status,
      statusText: r.statusText,
      headers: r.headers,
    });
  }
  if (r?.ok === false && r.error) {
    const { name, message } = r.error;
    if (name === 'ApiError') throw new ApiError(r.error.status, message);
    if (name === 'TypeError') throw new TypeError(message);
    throw new Error(message);
  }
  throw new Error(`${what}: the extension's background did not answer`);
}

/**
 * The inbox's transport: one message per request, for `account` (an AccountSummary's id). `send`
 * is runtime.sendMessage.
 */
export function relayTransport(send: (message: ApiMessage) => Promise<unknown>, account: string): Transport {
  return async ({ method, url, body, headers }) => {
    const message: ApiMessage = { type: API_MESSAGE, account, method, path: `${url.pathname}${url.search}` };
    if (body !== undefined) message.body = body;
    if (headers?.['If-None-Match']) message.headers = { 'If-None-Match': headers['If-None-Match'] };
    return fromReply(await send(message), describeRequest(method, url));
  };
}

/**
 * The background's side: check the message, send it with the token of the account it names
 * (`transportFor` throws if that is not the one in use), and answer with the response or the
 * failure, as data. Never rejects.
 */
export async function serveApiMessage(
  raw: unknown,
  transportFor: (account: string) => Promise<Transport>,
): Promise<ApiReply> {
  try {
    const request = checkApiMessage(raw);
    const transport = await transportFor(request.account);
    return await toReply(await transport(request));
  } catch (e) {
    return { ok: false, error: toRelayError(e) };
  }
}
