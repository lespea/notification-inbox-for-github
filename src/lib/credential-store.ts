// Where the credentials are kept: an IndexedDB database of the extension's own origin.
//
// Not storage.local, where the settings are. Every content script of an extension can read its
// storage.local (Firefox has no way to switch that off), so the script this extension runs in
// github.com pages (content.ts) could, and so could whatever took over the process of such a page.
// IndexedDB belongs to the extension's origin: its own pages and its background reach it, a content
// script (which lives in the web page's origin) does not. On disk it is no more encrypted than
// storage.local was: this is about who can ask the browser for the tokens, not about the file.
//
// Firefox gives extension pages no IndexedDB in private windows, nor anywhere once it is set to
// never remember history: the database can't be opened there, and the extension is signed out.
//
// Only erasable TypeScript and no runtime imports, so the unit tests load this file as it is
// (Node's type stripping), with fake-indexeddb standing in for the browser's IndexedDB.
import type { StoredAuth } from './auth.ts';

const DB_NAME = 'credentials';
const DB_VERSION = 1;
/** One record per key of StoredAuth (`token`, `oauth`), under that name. An absent record is none. */
const STORE = 'auth';

/** The browser's IndexedDB, or undefined where there is none (or reading it throws). */
function defaultFactory(): IDBFactory | undefined {
  try {
    return globalThis.indexedDB;
  } catch {
    return undefined;
  }
}

/** Open (creating if needed) the credentials database. Rejects where IndexedDB is missing or refuses. */
export function openCredentials(factory: IDBFactory | undefined = defaultFactory()): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!factory) {
      reject(new Error('IndexedDB is not available'));
      return;
    }
    let req: IDBOpenDBRequest;
    try {
      req = factory.open(DB_NAME, DB_VERSION);
    } catch (e) {
      reject(e);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB: open failed'));
    req.onblocked = () => reject(new Error('IndexedDB: open blocked'));
  });
}

/** The stored credentials: '' and null for what isn't there. */
export function readCredentials(db: IDBDatabase): Promise<StoredAuth> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE], 'readonly');
    const fail = () => reject(tx.error ?? new Error('IndexedDB: transaction aborted'));
    tx.onerror = fail;
    tx.onabort = fail;
    const store = tx.objectStore(STORE);
    const token = store.get('token');
    const oauth = store.get('oauth');
    tx.oncomplete = () =>
      resolve({
        token: typeof token.result === 'string' ? token.result : '',
        oauth: typeof oauth.result === 'object' && oauth.result !== null ? oauth.result : null,
      });
  });
}

/**
 * Store the given keys, in one transaction: all of them are written or none. An empty value ('' or
 * null) deletes the record, so nothing of a removed credential is left behind. Resolves once the
 * transaction has committed, asked for with strict durability: a renewed refresh token replaces
 * one that no longer works, and must not be the write a crash loses.
 */
export function writeCredentials(db: IDBDatabase, patch: Partial<StoredAuth>): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE], 'readwrite', { durability: 'strict' });
    const fail = () => reject(tx.error ?? new Error('IndexedDB: transaction aborted'));
    tx.onerror = fail;
    tx.onabort = fail;
    tx.oncomplete = () => resolve();
    const store = tx.objectStore(STORE);
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) continue;
      if (value) store.put(value, key);
      else store.delete(key);
    }
  });
}
