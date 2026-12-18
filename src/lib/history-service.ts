// The background's side of the notification history: it reads and writes the database for the
// inbox (history-relay.ts says what the inbox may ask), and decides everything the inbox is not
// trusted with:
//   whose   Records are filed under the login of the credential in use, worked out here: a
//           sign-in's login as stored; for a pasted token the login remembered under its hash, or
//           else GitHub is asked once (GET /user) and the answer remembered. A request names the
//           account it is for and is refused once another one is in use.
//   whether The history setting is read for every request: with it off nothing is written.
//   when    Retention runs here: when an inbox page lists its first threads, and then at most once
//           a day (the background's daily alarm prunes too, with no inbox open).
// Requests run one at a time, in the order they came, and so does the delete when the history is
// turned off (clear()): a write already under way finishes first and is deleted with the rest, and
// one that comes after it finds the setting off.
//
// The browser comes in through HistoryDeps (background.ts binds it), so the unit tests run this file
// as it is, on fake-indexeddb.
import { ACCOUNT_CHANGED } from './auth.ts';
import {
  cachedLogin,
  clampDays,
  clearHistory,
  DAY_MS,
  loadHistory,
  pruneHistory,
  recordInfo,
  recordSeen,
  recordStamp,
  rememberLogin,
} from './history.ts';
import { checkHistoryMessage, type HistoryMessage, type HistoryReply } from './history-relay.ts';

/** The account in use, as the background knows it. Never sent to the inbox (it has the token's hash). */
// biome-ignore format: one variant per line reads better than a packed union
export type HistoryAccount =
  /** A sign-in: its login is known. */
  | { id: string; login: string }
  /** A pasted token: its SHA-256, and how to ask GitHub whose it is. */
  | { id: string; tokenHash: string; lookUp: () => Promise<string> };

export interface HistoryDeps {
  /** The history database, or null where IndexedDB can't be opened. */
  db(): Promise<IDBDatabase | null>;
  /** The history settings as stored now. */
  settings(): Promise<{ historyEnabled: boolean; historyDays: unknown }>;
  /** The account in use (AccountSummary.id and what goes with it), or null for none. */
  account(): Promise<HistoryAccount | null>;
  /**
   * When retention last ran (epoch ms; 0 if never), kept where it outlives a suspended event page
   * but not a restart.
   */
  prunedAt(): Promise<number>;
  setPrunedAt(ms: number): Promise<void>;
  now(): number;
}

/** Retention runs at least this often while an inbox records. */
const PRUNE_EVERY_MS = DAY_MS;
/** ...and when an inbox page starts, unless it ran this recently (a page reloaded over and over). */
const PRUNE_AT_START_GAP_MS = 60_000;

export class HistoryService {
  readonly #deps: HistoryDeps;
  /**
   * The requests and deletes, one after another. That also makes a pasted token's lookup a single
   * one: the requests behind it find the login remembered.
   */
  #tail: Promise<unknown> = Promise.resolve();

  constructor(deps: HistoryDeps) {
    this.#deps = deps;
  }

  #queue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#tail.then(fn, fn);
    this.#tail = run.catch(() => {});
    return run;
  }

  /** Answer one message from the inbox. Never rejects: a refusal or failure is in the reply. */
  async serve(raw: unknown): Promise<HistoryReply> {
    let msg: HistoryMessage;
    try {
      msg = checkHistoryMessage(raw);
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
    try {
      return await this.#queue(() => this.#run(msg));
    } catch (e) {
      console.warn('history: request failed', e);
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /** Delete the whole history once the requests before this one are done (the setting went off). */
  clear(): Promise<void> {
    return this.#queue(async () => {
      const db = await this.#deps.db();
      if (db) await clearHistory(db);
    });
  }

  async #run(msg: HistoryMessage): Promise<HistoryReply> {
    const read = msg.op === 'load';
    const settings = await this.#deps.settings();
    if (!settings.historyEnabled) return read ? { ok: true, status: 'no-account' } : { ok: true, stored: false };
    const db = await this.#deps.db();
    if (!db) return read ? { ok: true, status: 'unavailable' } : { ok: true, stored: false };
    const account = await this.#deps.account();
    if ((account?.id ?? '') !== msg.account) return { ok: false, error: ACCOUNT_CHANGED };
    if (!account) return read ? { ok: true, status: 'no-account' } : { ok: true, stored: false };
    let login: string;
    try {
      login = await this.#login(db, account);
    } catch (e) {
      // GitHub could not be asked: nothing is filed under a guess, and the next request asks again.
      console.warn('history: could not find out which GitHub account this is', e);
      return read ? { ok: true, status: 'no-account' } : { ok: true, stored: false };
    }
    const now = this.#deps.now();
    switch (msg.op) {
      case 'load':
        return { ok: true, status: 'ready', account: login, records: await loadHistory(db, login) };
      case 'seen':
        await recordSeen(db, login, msg.sightings, now);
        await this.#maybePrune(db, settings.historyDays, now, msg.start === true);
        break;
      case 'info':
        await recordInfo(db, login, msg.patches);
        break;
      case 'stamp':
        await recordStamp(db, login, msg.ids, msg.stamp, now);
        break;
    }
    return { ok: true, stored: true };
  }

  /** The login records are filed under (see HistoryAccount). */
  async #login(db: IDBDatabase, account: HistoryAccount): Promise<string> {
    if ('login' in account) return account.login;
    const { tokenHash } = account;
    const cached = await cachedLogin(db, tokenHash);
    if (cached) return cached;
    const login = await account.lookUp();
    // Remembered under the hash, so the token is not stored a second time.
    await rememberLogin(db, tokenHash, login);
    return login;
  }

  async #maybePrune(db: IDBDatabase, days: unknown, now: number, start: boolean) {
    const last = await this.#deps.prunedAt();
    const due = now - last >= PRUNE_EVERY_MS || (start && now - last >= PRUNE_AT_START_GAP_MS);
    if (!due) return;
    await this.#deps.setPrunedAt(now);
    await pruneHistory(db, { maxAgeMs: clampDays(days) * DAY_MS }, now);
  }
}
