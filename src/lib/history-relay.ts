// What the inbox may ask of the notification history, which the extension's background keeps.
//
// The inbox may come to run in github.com pages (a content script), which can't open the
// extension's IndexedDB, so it reads and writes the history with runtime messages, like its API
// requests (api-relay.ts). Those messages can come from a web page's process: everything that would
// be stored is checked here first. Structure that is wrong (a field of the wrong type, an id that is
// no thread id, an unknown stamp, too many items) refuses the whole message; text that is merely
// too long is cut, and a URL that isn't on github.com is replaced by the repository's page or left
// out, as the History view would do when it links it.
//
// Nothing here touches the browser, so the unit tests load this file with Node's type stripping
// (hence the `.ts` imports and no TS-only syntax).
import { isThreadId } from './api.ts';
import type { HistoryRecord, InfoPatch, Sighting, Stamp } from './history.ts';
import type { SubjectState } from './types';
import { githubUrl, repoUrl } from './urls.ts';

/** The message type of every history request. */
export const HISTORY_MESSAGE = 'history';

/**
 * The most sightings, patches or ids one message may carry. The inbox lists up to about 2,000
 * threads, so a refresh is a few messages (Recorder sends them in order); a message this size is
 * some 200 KB.
 */
export const MAX_BATCH = 500;

/** Longest text kept per field. GitHub's titles stop at 256 characters; other names are shorter. */
const MAX_TITLE = 1024;
const MAX_NAME = 200;

// biome-ignore format: one variant per line reads better than a packed union
export type HistoryOp =
  /** The inbox listed these threads. `start`: the inbox page's first list, which applies retention. */
  | { op: 'seen'; sightings: Sighting[]; start?: boolean }
  /** Details arrived for threads already recorded. */
  | { op: 'info'; patches: InfoPatch[] }
  /** The user did something with these threads (and GitHub accepted it). */
  | { op: 'stamp'; ids: string[]; stamp: Stamp }
  /** Every record of the account. */
  | { op: 'load' };

/** A history request: the operation, for the account (AccountSummary.id) it names. */
export type HistoryMessage = { type: typeof HISTORY_MESSAGE; account: string } & HistoryOp;

/**
 * The background's answer. A write says whether it was stored (not with the history off, or where
 * IndexedDB can't be opened). A read: the account's records and its login, or why there are none.
 */
// biome-ignore format: one variant per line reads better than a packed union
export type HistoryReply =
  | { ok: true; stored: boolean }
  | { ok: true; status: 'ready'; account: string; records: HistoryRecord[] }
  | { ok: true; status: 'unavailable' | 'no-account' }
  | { ok: false; error: string };

const STAMPS: readonly Stamp[] = ['opened', 'read', 'done', 'unsubscribed', 'restored', 'resubscribed'];
const STATES: readonly SubjectState[] = [
  'open',
  'closed',
  'merged',
  'draft',
  'completed',
  'not_planned',
  'answered',
  'release',
];

/** Thrown for a message refused here. */
export class HistoryRefused extends Error {}

function refuse(why: string): never {
  throw new HistoryRefused(`Refused by the extension: ${why}`);
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function text(v: unknown, what: string, max = MAX_NAME): string {
  if (typeof v !== 'string') refuse(`${what} is not text`);
  return v.length > max ? v.slice(0, max) : v;
}

function optionalText(v: unknown, what: string): string | undefined {
  return v === undefined || v === null ? undefined : text(v, what);
}

function threadId(v: unknown): string {
  if (!isThreadId(v)) refuse('not a notification thread id');
  return v;
}

/** A known state; anything else is left out, as if it weren't known yet. */
function state(v: unknown): SubjectState | undefined {
  return STATES.includes(v as SubjectState) ? (v as SubjectState) : undefined;
}

function list(v: unknown, what: string): unknown[] {
  if (!Array.isArray(v)) refuse(`${what} is not a list`);
  if (v.length > MAX_BATCH) refuse(`more than ${MAX_BATCH} ${what} in one message`);
  return v;
}

/** An ISO time the inbox got from GitHub (`updated_at`). */
function timestamp(v: unknown): string {
  if (typeof v !== 'string' || v.length > 40 || !Number.isFinite(Date.parse(v))) refuse('updatedAt is not a time');
  return v;
}

function sighting(raw: unknown): Sighting {
  if (!isObject(raw)) refuse('a sighting is not an object');
  const repo = text(raw.repo, 'repo');
  const number = raw.number;
  if (number !== null && !(typeof number === 'number' && Number.isInteger(number) && number >= 0)) {
    refuse('number is not a whole number');
  }
  if (typeof raw.unread !== 'boolean') refuse('unread is not true or false');
  const s: Sighting = {
    id: threadId(raw.id),
    repo,
    title: text(raw.title, 'title', MAX_TITLE),
    type: text(raw.type, 'type'),
    number,
    reason: text(raw.reason, 'reason'),
    updatedAt: timestamp(raw.updatedAt),
    unread: raw.unread,
    // The History view opens and links these: github.com only, else the repository's page.
    url: githubUrl(raw.url, repoUrl({ html_url: '', full_name: repo })),
  };
  const canonicalUrl = githubUrl(raw.canonicalUrl);
  if (canonicalUrl) s.canonicalUrl = canonicalUrl;
  const author = optionalText(raw.author, 'author');
  if (author !== undefined) s.author = author;
  const st = state(raw.state);
  if (st) s.state = st;
  return s;
}

function patch(raw: unknown): InfoPatch {
  if (!isObject(raw)) refuse('a patch is not an object');
  const p: InfoPatch = { id: threadId(raw.id) };
  const url = githubUrl(raw.url);
  if (url) p.url = url;
  const author = optionalText(raw.author, 'author');
  if (author !== undefined) p.author = author;
  const st = state(raw.state);
  if (st) p.state = st;
  return p;
}

/**
 * The request a message makes, rebuilt from checked fields only; throws HistoryRefused otherwise.
 * Whether the account it names is the one in use is the background's to check.
 */
export function checkHistoryMessage(raw: unknown): HistoryMessage {
  if (!isObject(raw) || raw.type !== HISTORY_MESSAGE) refuse('not a history request');
  const { account } = raw;
  if (typeof account !== 'string' || account.length > 200) refuse('the request names no account');
  const base = { type: HISTORY_MESSAGE, account } as const;
  switch (raw.op) {
    case 'seen':
      return {
        ...base,
        op: 'seen',
        sightings: list(raw.sightings, 'sightings').map(sighting),
        start: raw.start === true,
      };
    case 'info':
      return { ...base, op: 'info', patches: list(raw.patches, 'patches').map(patch) };
    case 'stamp': {
      if (!STAMPS.includes(raw.stamp as Stamp)) refuse('not a known stamp');
      return { ...base, op: 'stamp', ids: list(raw.ids, 'ids').map(threadId), stamp: raw.stamp as Stamp };
    }
    case 'load':
      return { ...base, op: 'load' };
    default:
      refuse('not a known history operation');
  }
}

/** `items` in batches of at most MAX_BATCH, for as many messages. */
export function batches<T>(items: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += MAX_BATCH) out.push(items.slice(i, i + MAX_BATCH));
  return out;
}
