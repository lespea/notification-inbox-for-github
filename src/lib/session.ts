// The credential logic of auth.ts bound to this browser: storage.local, the Web Locks API and the
// refresh request. Every extension context (inbox tabs, the settings page, the background) imports
// this and gets its own Auth; storage and the lock are what they share.
import { browser } from 'wxt/browser';
import { GitHub, type TokenSource } from './api';
import {
  type AccountInfo,
  Auth,
  accountInfo,
  type Credential,
  newCredential,
  type SourceOptions,
  type StoredAuth,
} from './auth';
import { refreshAccessToken, type TokenResponse } from './oauth';

/** One name for every context: whoever holds it is the only one renewing or replacing the credentials. */
const LOCK = 'credentials';

/** Where there are no Web Locks (a test's simulated DOM): one at a time within this context, at least. */
let queue: Promise<unknown> = Promise.resolve();

/**
 * The Web Locks API is shared by everything on the extension's origin: a lock held in the
 * background page blocks the extension's tabs, and the other way round. A context that goes away
 * (a closed tab, the suspended background) releases what it held.
 */
function lock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = globalThis.navigator?.locks;
  if (locks) return locks.request(LOCK, fn) as Promise<T>;
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

async function read(): Promise<StoredAuth> {
  const { token, oauth } = await browser.storage.local.get({ token: '', oauth: null });
  return { token: typeof token === 'string' ? token : '', oauth: (oauth as StoredAuth['oauth']) ?? null };
}

let instance: Auth | null = null;

/** This context's Auth. Made on first use: importing this module must not touch `browser`. */
function auth(): Auth {
  if (instance) return instance;
  instance = new Auth({
    read,
    write: (patch) => browser.storage.local.set(patch),
    lock,
    refresh: (refreshToken) => refreshAccessToken(refreshToken),
    now: () => Date.now(),
  });
  return instance;
}

/** The credential in use (a sign-in, else a pasted token), or null. */
export function getCredential(): Promise<Credential | null> {
  return auth().credential();
}

/** The same without its tokens, for the settings page. */
export async function getAccount(): Promise<AccountInfo | null> {
  return accountInfo(await getCredential());
}

/**
 * The token source for a GitHub client: the credential in use at the time of each request, with
 * an OAuth access token renewed when due. Pass `account` to tie the client to one account.
 */
export function tokenSource(options?: SourceOptions): TokenSource {
  return auth().source(options);
}

/**
 * Finish a sign-in: ask GitHub who the new access token belongs to and what it may do, then store
 * it as the credential in use, replacing a previous sign-in and removing a pasted token.
 */
export async function completeSignIn(tokens: TokenResponse): Promise<AccountInfo> {
  const receivedAt = Date.now();
  const user = await new GitHub(tokens.accessToken).user();
  const oauth = newCredential(tokens, user, receivedAt);
  await auth().replace({ oauth, token: '' });
  return accountInfo({ kind: 'oauth', oauth }) as AccountInfo;
}

/** Forget the sign-in in this browser. (GitHub keeps the authorization: only the user can revoke it there.) */
export function signOut(): Promise<void> {
  return auth().replace({ oauth: null });
}

/** Use a pasted personal access token ('' removes it). Replaces a sign-in: one credential at a time. */
export function savePat(token: string): Promise<void> {
  return auth().replace(token ? { token, oauth: null } : { token });
}
