// What "the inbox" is, per workflow.
import { ApiError, type GitHub, READS_AT_ONCE, runPool, slots } from './api.ts';
import type { OpenedMap, Settings } from './settings';
import type { Thread } from './types';

export interface InboxFetch {
  items: Thread[];
  truncated: boolean;
  /** Kept ids GitHub no longer knows about (deleted/inaccessible); safe to forget. */
  gone: string[];
  /** Kept ids that could not be fetched, and no other copy was found of: still kept, but not in `items`. */
  failed: string[];
}

/** How far down the list of all notifications a kept thread that could not be fetched is looked for. */
const FALLBACK_PAGES = 10;

/**
 * `listed` gives the page's own copy of a thread it lists already. A kept thread stays in the inbox
 * until it is marked done, so one GitHub fails to answer for (anything but "no such thread") is
 * taken from there, or else (a page that has just opened) from the list of all notifications.
 *
 * `onProgress` is told how many of the requests are done, and of how many: the list's pages and one
 * per kept thread. It is first called once the list's first page has come, which says how many
 * pages there are, and no more once the list has failed.
 */
export async function fetchInbox(
  gh: GitHub,
  settings: Pick<Settings, 'workflow' | 'showRead'>,
  kept: OpenedMap,
  listed: (id: string) => Thread | undefined = () => undefined,
  onProgress: (done: number, total: number) => void = () => {},
): Promise<InboxFetch> {
  // Read workflow: unread threads, optionally with the read ones. Done workflow: unread threads.
  const showRead = settings.workflow === 'read' && settings.showRead;
  const slot = slots(READS_AT_ONCE);
  const keptIds = Object.keys(kept);
  let pages = { done: 0, total: 0 };
  let keptDone = 0;
  let stopped = false;
  const progress = () => {
    if (pages.total && !stopped) onProgress(pages.done + keptDone, pages.total + keptIds.length);
  };
  const listing = gh.listNotifications({
    all: showRead,
    maxPages: showRead ? 10 : 40,
    slot,
    onPage: (done, total) => {
      pages = { done, total };
      progress();
    },
  });

  // Plus the threads the inbox keeps listing until they are marked done (`kept`): in the done
  // workflow the ones opened from it, and in both workflows the restored ones. GitHub marked them
  // read, so they're not in the unread list. That is one request per kept thread on every refresh;
  // getThread() makes them conditional, so the unchanged ones come back 304 from the client's cache
  // and don't use up the rate limit. They are asked for while the list is still coming, behind its
  // pages; the few that turn out to be in it (something new happened in them) are left to it.
  let have: Set<string> | null = null;
  const threads = new Map<string, Thread>();
  const goneIds = new Set<string>();
  const asking = runPool(
    keptIds,
    (id) =>
      slot(async () => {
        try {
          if (stopped || have?.has(id)) return;
          threads.set(id, await gh.getThread(id));
        } catch (e) {
          if (e instanceof ApiError && (e.status === 404 || e.status === 410)) goneIds.add(id);
          else throw e; // runPool() logs it and returns the id
        } finally {
          keptDone++;
          progress();
        }
      }),
    READS_AT_ONCE,
  );
  const { items, truncated } = await listing.catch((e) => {
    stopped = true; // no list, no inbox: the rest isn't asked for
    throw e;
  });
  const listedIds = new Set(items.map((n) => n.id));
  have = listedIds;
  const unanswered = (await asking).filter((id) => !listedIds.has(id));
  const gone = [...goneIds].filter((id) => !listedIds.has(id));
  const extra = [...threads].filter(([id]) => !listedIds.has(id)).map(([, n]) => n);

  const lost = new Set<string>();
  for (const id of unanswered) {
    const n = listed(id);
    // It isn't in the unread list just fetched, so it is read, unless that list was cut short.
    if (n) extra.push({ ...n, unread: n.unread && truncated });
    else lost.add(id);
  }
  // With read threads listed, the list of all is the one fetched above, and they aren't in it.
  if (lost.size && !showRead) {
    try {
      const all = await gh.listNotifications({ all: true, maxPages: FALLBACK_PAGES });
      for (const n of all.items) if (lost.delete(n.id)) extra.push(n);
    } catch (e) {
      console.warn(e); // what was fetched is still worth listing
    }
  }
  return { items: [...items, ...extra], truncated, gone, failed: [...lost] };
}
