// What "the inbox" is, per workflow.
import { ApiError, type GitHub, runPool } from './api';
import type { OpenedMap, Settings } from './settings';
import type { Thread } from './types';

export interface InboxFetch {
  items: Thread[];
  truncated: boolean;
  /** Kept ids GitHub no longer knows about (deleted/inaccessible); safe to forget. */
  gone: string[];
}

export async function fetchInbox(
  gh: GitHub,
  settings: Pick<Settings, 'workflow' | 'showRead'>,
  kept: OpenedMap,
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
  await runPool(
    missing,
    async (id) => {
      try {
        extra.push(await gh.getThread(id));
      } catch (e) {
        if (e instanceof ApiError && (e.status === 404 || e.status === 410)) gone.push(id);
        else throw e;
      }
    },
    6,
  );
  return { items: [...items, ...extra], truncated, gone };
}
