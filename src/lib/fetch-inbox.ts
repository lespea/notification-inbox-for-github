// What "the inbox" is, per workflow.
import { ApiError, type GitHub, runPool } from './api.ts';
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
 */
export async function fetchInbox(
  gh: GitHub,
  settings: Pick<Settings, 'workflow' | 'showRead'>,
  kept: OpenedMap,
  listed: (id: string) => Thread | undefined = () => undefined,
): Promise<InboxFetch> {
  // Read workflow: unread threads, optionally with the read ones. Done workflow: unread threads.
  const showRead = settings.workflow === 'read' && settings.showRead;
  const { items, truncated } = await gh.listNotifications({ all: showRead, maxPages: showRead ? 10 : 40 });

  // Plus the threads the inbox keeps listing until they are marked done (`kept`): in the done
  // workflow the ones opened from it, and in both workflows the restored ones. GitHub marked them
  // read, so they're not in the unread list. That is one request per kept thread on every refresh;
  // getThread() makes them conditional, so the unchanged ones come back 304 from the client's cache
  // and don't use up the rate limit.
  const have = new Set(items.map((n) => n.id));
  const missing = Object.keys(kept).filter((id) => !have.has(id));
  const gone: string[] = [];
  const extra: Thread[] = [];
  const unanswered = await runPool(
    missing,
    async (id) => {
      try {
        extra.push(await gh.getThread(id));
      } catch (e) {
        if (e instanceof ApiError && (e.status === 404 || e.status === 410)) gone.push(id);
        else throw e; // runPool() logs it and returns the id
      }
    },
    6,
  );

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
