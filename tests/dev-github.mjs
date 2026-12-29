// `just dev-fake`: the fake GitHub of the tests (fake-github.mjs), inside the extension, for trying
// the inbox by hand without an account. It has more to look at than the tests' fixed set, and
// something new comes in every 15 seconds, the first after 5; the background has the inbox load it.
//
// Only that dev build contains this file: wxt.config.ts resolves `virtual:dev-github` to it there
// and to nothing in every other build, and scripts/check-release.sh fails on a release with MARKER in it.
import { createFakeGitHub } from './fake-github.mjs';

/** The storage.session key of the state, and what check-release.sh looks for. */
const MARKER = 'ghni-dev-fake-github';
const MIN = 60_000;
/** Every 15 s in effect: a little less than how often background.ts has the inbox load. */
export const ARRIVAL_MS = 14_000;
export const FIRST_ARRIVAL_MS = 5000;
/** At most this many at once, after a while without a request. */
const MAX_ARRIVALS = 3;
/** With this many unread, nothing more comes in until some are cleared. */
const MAX_UNREAD = 150;

const PEOPLE = ['alice', 'bob', 'carol', 'dave', 'erin', 'frank', 'gina'];
const REPOS = [
  ['acme/anvil', 9919, 8],
  ['acme/website', 9919, 5],
  ['blue/compiler', 1342004, 7],
  ['blue/zephyr', 1342004, 1],
  ['kite/api', 69631, 3],
  ['kite/mobile', 69631, 4],
  ['octo/dotfiles', 583231, 1],
  ['zebra/queue', 14957082, 2],
];
const TITLES = [
  'Crash when the config file is missing',
  'Support reading from stdin',
  'Flaky test on slow machines',
  'Document the retry settings',
  'Speed up the first load',
  'Wrong time zone in the log output',
  'Drop support for the old file format',
  'Add a dark theme',
  'Memory grows while idle',
  'Upgrade the parser to the next major version, and remove the workarounds that were needed for the current one',
];
const REASONS = ['subscribed', 'mention', 'review_requested', 'author', 'comment', 'subscribed', 'team_mention'];
const pick = (list, i) => list[i % list.length];

/**
 * The fake GitHub with that data. Everything follows from `state` (all of it plain data): when it
 * began, when each thing came in, and what has changed on the threads since. So state(), stored
 * and passed in again, continues where it was after the background was suspended.
 */
export function createDevGitHub({ began = Date.now(), arrivals = [], changed = {} } = {}) {
  const fake = createFakeGitHub({ now: began });
  fake.api.pollInterval = 0; // ask as often as you like
  fake.auth.deviceFlow = false; // a sign-in would be known to the settings page's copy only
  const came = [];
  let number = 1000;

  /** A new issue or pull request, `ago` ms before it all began (negative: since), with `fresh` new comments. */
  const thread = (i, [full, owner], ago, fresh = 0) => {
    number++;
    const pull = i % 3 !== 0;
    const by = pick(PEOPLE, i);
    fake.add(full, owner, {
      type: pull ? 'PullRequest' : 'Issue',
      number,
      title: pick(TITLES, i),
      state: pull ? pick(['open', 'merged', 'open', 'draft', 'closed'], i) : pick(['open', 'open', 'completed'], i),
      reason: pick(REASONS, i),
      ago,
      readAgo: fresh ? ago + fresh * MIN : null,
      body: 'Made up for `just dev-fake`.',
      labels: i % 4 ? [] : [['bug', 'd73a4a']],
      diff: [(i * 37) % 900, (i * 13) % 200, 1 + (i % 9)],
      checks: pick(['SUCCESS', 'FAILURE', 'PENDING'], i),
      events: Array.from({ length: fresh || 1 }, (_, k, n = fresh || 1) => ({
        type: 'IssueComment',
        by: pick(PEOPLE, i + k),
        ago: ago + (n - 1 - k) * 1000,
        text: `${by} has a point here.`,
      })),
    });
  };

  /** The `i`-th thing to come in: mostly new threads, each third time a comment on one there is. */
  const arrive = (i, at) => {
    came.push(at);
    if (i % 3 !== 2) return thread(i, pick(REPOS, i * 3 + 1), began - at);
    const t = pick(
      fake.threads.filter((x) => x.subject.type === 'Issue' || x.subject.type === 'PullRequest'),
      i * 7,
    );
    const key = `${t.repository.full_name}#${t.subject.url.split('/').at(-1)}`;
    const createdAt = new Date(at).toISOString();
    const node = fake.nodes[key];
    const comment = { author: { login: pick(PEOPLE, i) }, createdAt, bodyText: 'Any news on this?' };
    node.last = { nodes: [{ __typename: 'IssueComment', ...comment }] };
    node.comments.totalCount++;
    fake.timelines[key].push(createdAt);
    Object.assign(t, { unread: true, done: false, updated_at: createdAt });
  };

  let i = 0;
  for (const [r, repo] of REPOS.entries()) {
    for (let k = 0; k < repo[2]; k++, i++) thread(i, repo, (r * 45 + k * 17 + 3) * MIN, (i * 5) % 4);
  }
  for (const [k, at] of arrivals.entries()) arrive(k, at);
  const asBuilt = new Map(fake.threads.map((t) => [t.id, JSON.stringify(fieldsOf(t))]));
  for (const t of fake.threads) Object.assign(t, changed[t.id]);

  return {
    fake,
    state() {
      const now = {};
      for (const t of fake.threads) {
        const fields = fieldsOf(t);
        // What came in since this was built isn't in asBuilt: always written down, which is harmless.
        if (asBuilt.get(t.id) !== JSON.stringify(fields)) now[t.id] = fields;
      }
      return { began, arrivals: [...came], changed: now };
    },
    /** Like the fake's; before the list is answered, what has come in by `at` is added to it. */
    handle(method, url, body, headers, at = Date.now()) {
      const u = new URL(url);
      if (method === 'GET' && u.pathname === '/notifications' && (u.searchParams.get('page') ?? '1') === '1') {
        const due = Math.floor((at - (came.at(-1) ?? began + FIRST_ARRIVAL_MS - ARRIVAL_MS)) / ARRIVAL_MS);
        const room = MAX_UNREAD - fake.threads.filter((t) => t.unread).length;
        for (let n = Math.min(due, MAX_ARRIVALS, room); n > 0; n--) arrive(came.length, at);
      }
      return fake.handle(method, url, body, headers);
    },
  };
}

/** What a request, or something coming in, can change on a thread. */
function fieldsOf({ unread, done = false, updated_at, last_read_at }) {
  return { unread, done, updated_at, last_read_at };
}

/**
 * Answer every request of this context to GitHub with the fake. Resolves once the settings suit
 * it: the inbox is the extension's page, as github.com knows nothing of this account.
 */
export async function installDevGitHub(browser) {
  const realFetch = globalThis.fetch;
  const ready = (async () => {
    const stored = (await browser.storage.session.get(MARKER))[MARKER];
    if (!stored) {
      // A new browser session has new threads under the same ids: forget what was opened before.
      const local = await browser.storage.local.get(null);
      await browser.storage.local.remove(Object.keys(local).filter((k) => /^(opened|restored)(:|$)/.test(k)));
      if (!('pollMinutes' in local)) await browser.storage.local.set({ pollMinutes: 1 });
      await browser.storage.local.set({ takeover: false });
    }
    return createDevGitHub(stored);
  })();
  globalThis.fetch = async (input, opts = {}) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== 'api.github.com' && url.hostname !== 'github.com') return realFetch(input, opts);
    const github = await ready;
    const method = opts.method ?? 'GET';
    const res = github.handle(method, url.href, opts.body == null ? null : String(opts.body), opts.headers);
    if (url.pathname.includes('notifications')) await browser.storage.session.set({ [MARKER]: github.state() });
    return new Response(res.body, { status: res.status, headers: res.headers });
  };
  await ready;
}
