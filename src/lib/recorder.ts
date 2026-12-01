// Writes what the inbox sees and does into the history (src/lib/history.ts).
//
// Recording never gets in the inbox's way: every call here returns at once, the writes run one
// after another in the background, and a failure is logged and otherwise ignored. Where IndexedDB
// can't be opened (some private-browsing setups) nothing is recorded and db() resolves to null.
//
// Imports spell out `.ts` so tests/history.unit.mjs can load this file with Node's type stripping.
import {
  cachedLogin,
  clampDays,
  clearHistory,
  DAY_MS,
  type InfoPatch,
  openHistory,
  pruneHistory,
  recordInfo,
  recordSeen,
  recordStamp,
  rememberLogin,
  type Sighting,
  type Stamp,
  sha256,
} from './history.ts';
import type { SubjectInfo, Thread } from './types';
import { githubUrl, subjectHtmlUrl, subjectNumber } from './urls.ts';

/**
 * Whose history it is: history rows belong to a GitHub account (its login).
 *   login  "Sign in with GitHub": the login is known already, nothing is asked or hashed. Its access
 *          token is renewed every few hours; that changes nothing here, and the recorder never
 *          sees it. A sign-in that has to be renewed by signing in again still has its login, so
 *          its history stays readable (the inbox fetches nothing meanwhile, so nothing new is
 *          recorded either).
 *   token  A pasted personal access token: GitHub is asked whose it is (`login` below), once; the
 *          answer is remembered under a SHA-256 of the token, so the token isn't stored again.
 */
export type RecorderIdentity = { kind: 'login'; login: string } | { kind: 'token'; token: string };

export interface RecorderConfig {
  /** The history setting. Turning it off deletes what is stored. */
  enabled: boolean;
  /** The credential in use, as far as the history needs it; null if none. */
  identity: RecorderIdentity | null;
  /** Keep threads this many days after they were last seen. */
  days: number;
  /** Ask GitHub whose token it is (`token` identities only). Called at most once per token. */
  login: () => Promise<string>;
}

/** Compared, never shown or stored: changes when the account (or the pasted token) does. */
function identityKey(identity: RecorderIdentity | null | undefined): string {
  if (!identity) return '';
  return identity.kind === 'login' ? `login:${identity.login}` : `token:${identity.token}`;
}

function toSighting(n: Thread, info: SubjectInfo): Sighting {
  return {
    id: n.id,
    repo: n.repository.full_name,
    title: n.subject.title,
    type: n.subject.type,
    number: subjectNumber(n),
    reason: n.reason,
    updatedAt: n.updated_at,
    unread: n.unread,
    url: subjectHtmlUrl(n),
    canonicalUrl: githubUrl(info.url),
    author: info.author,
    state: info.state,
  };
}

export class Recorder {
  #config: RecorderConfig | null = null;
  #db: Promise<IDBDatabase | null> | null = null;
  /** The login of the current account; looked up on first use (a pasted token's). */
  #account: Promise<string | null> | null = null;
  /** The background writes, in order. */
  #tail: Promise<void> = Promise.resolve();
  #lastPrune = 0;
  readonly #listeners = new Set<() => void>();

  /** Called with every settings change. */
  configure(next: RecorderConfig) {
    const prev = this.#config;
    this.#config = next;
    const switched = identityKey(prev?.identity) !== identityKey(next.identity);
    if (switched) this.#account = null;
    if (prev?.enabled && !next.enabled) {
      // Turned off: delete everything, after whatever this tab is still writing. (The settings
      // page deletes too; this catches writes that were in flight when it did.)
      this.#account = null;
      this.#tail = this.#tail
        .then(async () => {
          const db = await this.db();
          if (db) await clearHistory(db);
        })
        .catch((e) => console.warn('history: could not delete the history', e))
        .then(() => this.#notify());
    }
    if (prev && (prev.enabled !== next.enabled || switched)) this.#notify();
  }

  /** The history database, or null if this browser won't give us one. Opened once per page. */
  db(): Promise<IDBDatabase | null> {
    this.#db ??= openHistory().catch((e) => {
      console.warn('history: unavailable, IndexedDB could not be opened', e);
      return null;
    });
    return this.#db;
  }

  /**
   * The GitHub login whose history this is, or null: history off, no credential, no database, or
   * GitHub could not be asked about a pasted token (that is retried the next time something asks).
   */
  account(): Promise<string | null> {
    const config = this.#config;
    if (!config?.enabled || !config.identity) return Promise.resolve(null);
    if (!this.#account) {
      const lookup: Promise<string | null> = this.#lookUp(config).catch((e) => {
        console.warn('history: could not find out which GitHub account this is', e);
        if (this.#account === lookup) this.#account = null;
        return null;
      });
      this.#account = lookup;
    }
    return this.#account;
  }

  async #lookUp(config: RecorderConfig): Promise<string | null> {
    const db = await this.db();
    const identity = config.identity;
    if (!db || !identity) return null;
    if (identity.kind === 'login') return identity.login;
    // Remembered under a hash of the token, so the token is not stored a second time.
    const hash = await sha256(identity.token);
    const cached = hash ? await cachedLogin(db, hash) : null;
    if (cached) return cached;
    const login = await config.login();
    if (hash) await rememberLogin(db, hash, login);
    return login;
  }

  /** Run `fn` after every change to the history made from this page. Returns the unsubscribe. */
  subscribe(fn: () => void): () => void {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  #notify() {
    for (const fn of this.#listeners) {
      try {
        fn();
      } catch (e) {
        console.warn(e);
      }
    }
  }

  #enqueue(write: (db: IDBDatabase, account: string) => Promise<unknown>) {
    if (!this.#config?.enabled) return;
    // The account as of now: a write must not land in the account of one signed in later.
    const whose = this.account();
    this.#tail = this.#tail
      .then(async () => {
        const [db, account] = [await this.db(), await whose];
        if (!db || !account || !this.#config?.enabled) return;
        await write(db, account);
        this.#notify();
      })
      .catch((e) => console.warn('history: recording failed', e));
  }

  /** The inbox fetched its list: upsert every thread on it. Also the moment retention is applied. */
  seen(threads: Thread[], infoFor: (n: Thread) => SubjectInfo) {
    if (!this.#config?.enabled) return;
    // Copied out now: the caller's threads are live objects that change later.
    const sightings = threads.map((n) => toSighting(n, infoFor(n)));
    const now = Date.now();
    this.#enqueue(async (db, account) => {
      await recordSeen(db, account, sightings, now);
      // Retention: when the page starts (its first fetch), then at most once a day.
      if (now - this.#lastPrune < DAY_MS) return;
      this.#lastPrune = now;
      await pruneHistory(db, { maxAgeMs: clampDays(this.#config?.days) * DAY_MS }, now);
    });
  }

  /** State, author and URL arrived for these threads. */
  enriched(threads: Thread[], infoFor: (n: Thread) => SubjectInfo) {
    if (!this.#config?.enabled) return;
    const patches: InfoPatch[] = [];
    for (const n of threads) {
      const { url, author, state } = infoFor(n);
      if (url || author || state) patches.push({ id: n.id, url: githubUrl(url), author, state });
    }
    if (patches.length) this.#enqueue((db, account) => recordInfo(db, account, patches));
  }

  /** The user did something with these threads (and GitHub accepted it). */
  stamp(ids: string[], stamp: Stamp) {
    const now = Date.now();
    if (ids.length) this.#enqueue((db, account) => recordStamp(db, account, ids, stamp, now));
  }
}

export const recorder = new Recorder();
