// What the inbox sees and does, sent to the notification history (src/lib/history.ts), which the
// extension's background keeps: the inbox never opens the database (history-relay.ts says why, and
// what it may send; history-service.ts is the other end).
//
// Recording never gets in the inbox's way: every call here returns at once, the messages go out
// one after another in the order they were made, and a failure is logged and otherwise ignored.
// Whose history it is, whether it is on and how long it is kept, the background decides.
//
// Imports spell out `.ts` and nothing touches the browser (the page's sender is given in), so
// tests/history.unit.mjs can load this file with Node's type stripping.
import type { AccountSummary } from './auth.ts';
import type { HistoryRecord, InfoPatch, Sighting, Stamp } from './history.ts';
import { batches, HISTORY_MESSAGE, type HistoryOp, type HistoryReply } from './history-relay.ts';
import type { SubjectInfo, Thread } from './types';
import { githubUrl, subjectHtmlUrl, subjectNumber } from './urls.ts';

export interface RecorderConfig {
  /** The history setting. (The background reads it too, and is the one that deletes.) */
  enabled: boolean;
  /** The account in use; null if none. Every message names it. */
  account: AccountSummary | null;
}

/** The History view's records: the account's (and its login), or why there are none. */
// biome-ignore format: one variant per line reads better than a packed union
export type HistoryRead =
  | { status: 'ready'; account: string; records: HistoryRecord[] }
  | { status: 'unavailable' | 'no-account' };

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
  readonly #send: (message: unknown) => Promise<unknown>;
  #config: RecorderConfig | null = null;
  /** The messages, in order. */
  #tail: Promise<unknown> = Promise.resolve();
  /** This page has recorded a list: the first one asks the background to apply retention. */
  #started = false;
  readonly #listeners = new Set<() => void>();

  /** `send` is runtime.sendMessage: the background answers. */
  constructor(send: (message: unknown) => Promise<unknown>) {
    this.#send = send;
  }

  /** The id (AccountSummary.id) of the account whose history this page records and reads, or null. */
  get accountId(): string | null {
    return this.#config?.enabled ? (this.#config.account?.id ?? null) : null;
  }

  /** Called with every settings change. */
  configure(next: RecorderConfig) {
    const prev = this.#config;
    this.#config = next;
    const switched = (prev?.account?.id ?? '') !== (next.account?.id ?? '');
    if (prev && (prev.enabled !== next.enabled || switched)) this.#notify();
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

  /** Send `op` after everything sent before it; resolves to the answer (null if there was none). */
  #request(account: string, op: HistoryOp): Promise<HistoryReply | null> {
    const run = this.#tail.then(async () => {
      const reply = (await this.#send({ type: HISTORY_MESSAGE, account, ...op })) as HistoryReply | undefined;
      if (!reply) throw new Error("the extension's background did not answer");
      if (!reply.ok) throw new Error(reply.error);
      return reply;
    });
    this.#tail = run.catch(() => {});
    return run.catch((e) => {
      console.warn('history: request failed', e);
      return null;
    });
  }

  /**
   * Send a write (in as many messages as it takes) for the account as of now: it must not land in
   * the account of one signed in later. Subscribers hear of it once, when the last part is stored.
   */
  #write(ops: HistoryOp[]) {
    const account = this.#config?.enabled ? this.#config.account : null;
    if (!account || !ops.length) return;
    Promise.all(ops.map((op) => this.#request(account.id, op))).then((replies) => {
      if (replies.some((r) => r && 'stored' in r && r.stored)) this.#notify();
    });
  }

  /** The inbox fetched its list: upsert every thread on it. */
  seen(threads: Thread[], infoFor: (n: Thread) => SubjectInfo) {
    if (!this.#config?.enabled) return;
    // Copied out now: the caller's threads are live objects that change later.
    const sightings = threads.map((n) => toSighting(n, infoFor(n)));
    const start = !this.#started;
    this.#started = true;
    this.#write(batches(sightings).map((s, i) => ({ op: 'seen', sightings: s, start: start && i === 0 })));
  }

  /** State, author and URL arrived for these threads. */
  enriched(threads: Thread[], infoFor: (n: Thread) => SubjectInfo) {
    if (!this.#config?.enabled) return;
    const patches: InfoPatch[] = [];
    for (const n of threads) {
      const { url, author, state } = infoFor(n);
      if (url || author || state) patches.push({ id: n.id, url: githubUrl(url), author, state });
    }
    this.#write(batches(patches).map((p) => ({ op: 'info', patches: p })));
  }

  /** The user did something with these threads (and GitHub accepted it). */
  stamp(ids: string[], stamp: Stamp) {
    this.#write(batches(ids).map((batch) => ({ op: 'stamp', ids: batch, stamp })));
  }

  /** Every record of the account, after whatever this page is still sending. */
  async load(): Promise<HistoryRead> {
    const account = this.#config?.enabled ? this.#config.account : null;
    if (!account) return { status: 'no-account' };
    const reply = await this.#request(account.id, { op: 'load' });
    if (reply && 'status' in reply) {
      return reply.status === 'ready'
        ? { status: 'ready', account: reply.account, records: reply.records }
        : { status: reply.status };
    }
    return { status: 'unavailable' };
  }
}
