// What the peek (`p`) shows for one thread: what was said last, and how the thread stands. Asked for
// when you peek, so it is current (checks and reviews move without a notification) and costs
// nothing for the rows you never peek at.
//
// Neighbours are imported with the `.ts` extension, and GitHub only as a type: the unit tests load
// this file with Node's type stripping.
import { lastItem, TIMELINE_VARIABLES, TIMELINE_VARS, type Timeline, toActivity } from './activity.ts';
import type { GitHub } from './api';
import type { Activity, Thread } from './types';
import { type SubjectRef, subjectRef } from './urls.ts';

export interface Label {
  name: string;
  /** Six hex digits ("d73a4a"); left out if GitHub sent anything else. */
  color?: string;
}

export interface Peek {
  /** What to read: the latest activity, or the opening post if nothing has happened since. */
  latest?: Activity;
  labels: Label[];
  comments?: number;
  /** Open pull requests: how the checks of the last commit and the reviews stand. */
  checks?: 'passing' | 'failing' | 'running';
  review?: 'approved' | 'changes requested' | 'review required';
  /** Pull requests: lines added and removed, in how many files. */
  diff?: { additions: number; deletions: number; files: number };
}

/** The longest text kept: the peek shows a few lines, and a long post is megabytes of state otherwise. */
const MAX_TEXT = 1200;

/** Text for the peek: blank lines collapsed, cut at MAX_TEXT. Undefined if nothing is left. */
export function clip(text: string | null | undefined): string | undefined {
  const t = (text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!t) return undefined;
  return t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT).trimEnd()}…` : t;
}

const OPENING = 'bodyText createdAt author{login}';
const LABELS = 'labels(first:10){nodes{name color}}';
const POST = 'author{login} createdAt bodyText';

/** The query for one issue, pull request or discussion, as `r0.n0` (the shape the enrichment uses). */
export function peekQuery(ref: SubjectRef): { query: string; variables?: Record<string, unknown> } {
  const repo = `r0:repository(owner:${JSON.stringify(ref.owner)},name:${JSON.stringify(ref.name)})`;
  if (ref.kind === 'discussions') {
    const comments = `comments(last:1){totalCount nodes{${POST} replies(last:1){nodes{${POST}}}}}`;
    return {
      query: `query{${repo}{n0:discussion(number:${ref.number}){__typename ${OPENING} ${LABELS} ${comments}}}}`,
    };
  }
  const issue = `... on Issue{${OPENING} ${LABELS} comments{totalCount} ${lastItem(false, true)}}`;
  const checks = 'commits(last:1){nodes{commit{statusCheckRollup{state}}}}';
  const pr = `... on PullRequest{state ${OPENING} ${LABELS} comments{totalCount} additions deletions changedFiles reviewDecision ${checks} ${lastItem(true, true)}}`;
  return {
    query: `query(${TIMELINE_VARS}){${repo}{n0:issueOrPullRequest(number:${ref.number}){__typename ${issue} ${pr}}}}`,
    variables: TIMELINE_VARIABLES,
  };
}

interface Post {
  author?: { login: string } | null;
  createdAt?: string;
  bodyText?: string | null;
}

/** What peekQuery() selects, for any of the three types. */
export interface PeekNode extends Post {
  __typename: string;
  labels?: { nodes: ({ name: string; color: string } | null)[] | null } | null;
  /** Issues and pull requests: a count. Discussions: the last comment and its last reply as well. */
  comments?: {
    totalCount: number;
    nodes?: ((Post & { replies?: { nodes: (Post | null)[] | null } | null }) | null)[] | null;
  } | null;
  last?: Timeline | null;
  state?: string;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  reviewDecision?: string | null;
  commits?: { nodes: ({ commit: { statusCheckRollup: { state: string } | null } | null } | null)[] | null } | null;
}

const CHECKS: Record<string, Peek['checks']> = {
  SUCCESS: 'passing',
  FAILURE: 'failing',
  ERROR: 'failing',
  PENDING: 'running',
  EXPECTED: 'running',
};

const REVIEWS: Record<string, Peek['review']> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'changes requested',
  REVIEW_REQUIRED: 'review required',
};

const said = (post: Post, verb: string): Activity => ({
  actor: post.author?.login,
  verb,
  at: post.createdAt,
  text: clip(post.bodyText),
});

/** Null if GitHub returned no node: a repository this sign-in can't read, or a thread that is gone. */
export function toPeek(node: PeekNode | null | undefined): Peek | null {
  if (!node) return null;
  const peek: Peek = {
    labels: (node.labels?.nodes ?? []).flatMap((l) =>
      l ? [{ name: l.name, color: /^[0-9a-f]{6}$/i.test(l.color) ? l.color : undefined }] : [],
    ),
    comments: node.comments?.totalCount,
  };
  if (node.__typename === 'Discussion') {
    // Best effort: a discussion has no timeline, so this is the newest comment's newest reply (or
    // that comment). A reply under an older comment can be newer still; the time shown tells.
    const comment = node.comments?.nodes?.[0];
    const reply = comment?.replies?.nodes?.[0];
    peek.latest = reply ? said(reply, 'replied') : comment ? said(comment, 'commented') : undefined;
  } else {
    const latest = toActivity(node.last, node.state === 'MERGED');
    peek.latest = latest && { ...latest, text: clip(latest.text) };
  }
  peek.latest ??= said(node, 'opened this');
  if (node.__typename === 'PullRequest') {
    if (node.additions != null && node.deletions != null) {
      peek.diff = { additions: node.additions, deletions: node.deletions, files: node.changedFiles ?? 0 };
    }
    if (node.state === 'OPEN') {
      peek.checks = CHECKS[node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? ''];
      peek.review = REVIEWS[node.reviewDecision ?? ''];
    }
  }
  return peek;
}

interface Release {
  body?: string | null;
  published_at?: string | null;
  author?: { login: string } | null;
}

interface Commit {
  commit?: { message?: string; author?: { name?: string; date?: string } | null } | null;
  author?: { login: string } | null;
}

/**
 * The peek for one thread. Null if there is nothing to show: a kind of notification with nothing
 * behind it to read (CI runs, alerts, invitations), or a thread GitHub returns nothing for.
 */
export async function fetchPeek(gh: GitHub, n: Thread): Promise<Peek | null> {
  const ref = subjectRef(n);
  if (ref) {
    const { query, variables } = peekQuery(ref);
    const res = await gh.graphql<{ r0: { n0: PeekNode | null } | null }>(query, variables);
    if (!res.data && res.errors?.length) throw new Error(`GraphQL: ${res.errors[0].message}`);
    return toPeek(res.data?.r0?.n0);
  }
  // subject.url comes from the API; getJson() refuses it unless it is on api.github.com.
  if (n.subject.type === 'Release' && n.subject.url) {
    const r = await gh.getJson<Release>(n.subject.url);
    const latest = {
      actor: r.author?.login,
      verb: 'published this',
      at: r.published_at ?? undefined,
      text: clip(r.body),
    };
    return { latest, labels: [] };
  }
  if (n.subject.type === 'Commit' && n.subject.url) {
    const c = await gh.getJson<Commit>(n.subject.url);
    const by = c.commit?.author;
    const latest = {
      actor: c.author?.login ?? by?.name,
      verb: 'committed',
      at: by?.date,
      text: clip(c.commit?.message),
    };
    return { latest, labels: [] };
  }
  return null;
}
