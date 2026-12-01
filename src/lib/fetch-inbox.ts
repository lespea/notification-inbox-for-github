// What "the inbox" is, per workflow.
import { ApiError, type GitHub, runPool } from './api';
import type { OpenedMap, Settings } from './settings';
import type { Thread } from './types';

export interface InboxFetch {
  items: Thread[];
  truncated: boolean;
  /** Opened ids GitHub no longer knows about (deleted/inaccessible); safe to forget. */
  gone: string[];
}

export async function fetchInbox(
  gh: GitHub,
  settings: Pick<Settings, 'workflow' | 'showRead'>,
  opened: OpenedMap,
): Promise<InboxFetch> {
  if (settings.workflow === 'read') {
    const showRead = settings.showRead;
    const r = await gh.listNotifications({ all: showRead, maxPages: showRead ? 10 : 40 });
    return { ...r, gone: [] };
  }

  // Done workflow: unread threads, plus threads opened from the inbox and not marked done yet
  // (GitHub marked those read when they were opened, so they're not in the unread list). That is
  // one request per opened thread on every refresh; getThread() makes them conditional, so the
  // unchanged ones come back 304 from the client's cache and don't use up the rate limit.
  const { items, truncated } = await gh.listNotifications({ all: false, maxPages: 40 });
  const have = new Set(items.map((n) => n.id));
  const missing = Object.keys(opened).filter((id) => !have.has(id));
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
