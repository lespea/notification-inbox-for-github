// The credential logic of auth.ts bound to this browser: the credentials database
// (credential-store.ts), the Web Locks API and the refresh request. Every extension context (inbox
// tabs, the settings page, the background) imports this and gets its own Auth; the database and
// the lock are what they share.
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
import { openCredentials, readCredentials, writeCredentials } from './credential-store';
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

let opened: Promise<IDBDatabase | null> | null = null;

/**
 * The credentials database, opened once per context. null where Firefox gives the extension no
 * IndexedDB (a private window, or "never remember history"): nothing can be kept there.
 */
function database(): Promise<IDBDatabase | null> {
  opened ??= openCredentials().then(
    (db) => {
      // Should the connection go away (a later version upgrading the schema, or the browser
      // closing it), the next read or write opens a new one.
      const forget = () => {
        opened = null;
      };
      db.onversionchange = () => {
        db.close();
        forget();
      };
      db.onclose = forget;
      return db;
    },
    (e) => {
      console.warn('credentials: IndexedDB could not be opened', e);
      return null;
    },
  );
  return opened;
}

async function read(): Promise<StoredAuth> {
  const db = await database();
  return db ? readCredentials(db) : { token: '', oauth: null };
}

/**
 * The storage.session key that tells the other contexts the credentials have changed. It holds no
 * credential, only a value that differs every time. storage.session is kept in memory, and unlike
 * storage.local it is not open to content scripts.
 */
const CHANGED = 'credentialsChanged';

async function write(patch: Partial<StoredAuth>): Promise<void> {
  const db = await database();
  if (!db) {
    throw new Error(
      "Firefox gives the extension nowhere to keep a credential here (a private window, or 'never remember history')",
    );
  }
  await writeCredentials(db, patch);
  await browser.storage.session.set({ [CHANGED]: `${Date.now()}-${Math.random()}` });
}

/**
 * Call `fn` whenever the stored credentials change, whichever context changed them (this one
 * included): signed in or out, a token saved or removed, a sign-in renewed or lapsed. Returns the
 * function that stops it.
 */
export function onCredentialsChanged(fn: () => void): () => void {
  const listener = (changes: Record<string, unknown>, area: string) => {
    if (area === 'session' && CHANGED in changes) fn();
  };
  browser.storage.onChanged.addListener(listener);
  return () => browser.storage.onChanged.removeListener(listener);
}

let instance: Auth | null = null;

/** This context's Auth. Made on first use: importing this module must not touch `browser`. */
function auth(): Auth {
  if (instance) return instance;
  instance = new Auth({
    read,
    write,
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

/** The pasted personal access token as stored ('' for none): the settings page tests it and shows its last characters. */
export async function getPat(): Promise<string> {
  return (await auth().stored()).token;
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
