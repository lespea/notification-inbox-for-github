// The latest thing that happened on an issue or pull request, read from its GraphQL timeline.
//
// Only type imports here: the unit tests load this file with Node's type stripping.
import type { Activity } from './types';

/**
 * The timeline items that count as activity: the ones GitHub notifies subscribers about. Labels,
 * renames, cross-references and the like are left out, so "the latest" is what a notification was
 * (most likely) about.
 */
const ISSUE_ITEMS = ['ISSUE_COMMENT', 'CLOSED_EVENT', 'REOPENED_EVENT', 'ASSIGNED_EVENT'];
const PR_ITEMS = [
  ...ISSUE_ITEMS,
  'PULL_REQUEST_REVIEW',
  'PULL_REQUEST_COMMIT',
  'HEAD_REF_FORCE_PUSHED_EVENT',
  'MERGED_EVENT',
  'REVIEW_REQUESTED_EVENT',
  'READY_FOR_REVIEW_EVENT',
];

/**
 * The selections below take their item types from these two query variables: declare them with
 * TIMELINE_VARS and send TIMELINE_VARIABLES. GraphQL rejects a query that declares a variable it
 * doesn't use, so only declare them in a query that selects from an issue *and* a pull request.
 */
export const TIMELINE_VARS = '$it:[IssueTimelineItemsItemType!],$pt:[PullRequestTimelineItemsItemType!]';
export const TIMELINE_VARIABLES = { it: ISSUE_ITEMS, pt: PR_ITEMS };

const event = (type: string) => `... on ${type}{actor{login} createdAt}`;

/**
 * Selection (on an Issue, or with `pr` on a PullRequest) of its latest activity, as `last`. With
 * `text` it includes what a comment, review or commit says.
 */
export function lastItem(pr: boolean, text = false): string {
  const items = [
    '__typename',
    `... on IssueComment{author{login} createdAt${text ? ' bodyText' : ''}}`,
    event('ClosedEvent'),
    event('ReopenedEvent'),
    event('AssignedEvent'),
  ];
  if (pr) {
    items.push(
      // A reply to a review comment is a review of its own, with an empty body and one comment.
      `... on PullRequestReview{author{login} createdAt reviewState:state${text ? ' bodyText comments(first:1){nodes{bodyText}}' : ''}}`,
      `... on PullRequestCommit{commit{author{user{login} name} committedDate${text ? ' messageHeadline' : ''}}}`,
      event('HeadRefForcePushedEvent'),
      event('MergedEvent'),
      event('ReviewRequestedEvent'),
      event('ReadyForReviewEvent'),
    );
  }
  return `last:timelineItems(last:1,itemTypes:${pr ? '$pt' : '$it'}){nodes{${items.join(' ')}}}`;
}

const ISO_TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/;

/**
 * Selection (inside an issueOrPullRequest) counting the activity since `since`, as `new`. Empty
 * unless `since` is an ISO time: it comes from response data and becomes part of the query text.
 */
export function newSince(pr: boolean, since: string | null | undefined): string {
  if (!since || !ISO_TIME.test(since)) return '';
  const [type, types] = pr ? ['PullRequest', '$pt'] : ['Issue', '$it'];
  return `... on ${type}{new:timelineItems(since:"${since}",itemTypes:${types}){totalCount}}`;
}

/** What lastItem() selects, for any of its item types. */
export interface TimelineItem {
  __typename: string;
  author?: { login: string } | null;
  actor?: { login: string } | null;
  createdAt?: string;
  reviewState?: string;
  bodyText?: string;
  comments?: { nodes: ({ bodyText: string } | null)[] | null } | null;
  commit?: {
    author: { user: { login: string } | null; name: string | null } | null;
    committedDate?: string;
    messageHeadline?: string;
  } | null;
}

export interface Timeline {
  nodes: (TimelineItem | null)[] | null;
}

const VERBS: Record<string, string> = {
  IssueComment: 'commented',
  ClosedEvent: 'closed',
  ReopenedEvent: 'reopened',
  AssignedEvent: 'assigned',
  PullRequestCommit: 'pushed',
  HeadRefForcePushedEvent: 'force-pushed',
  MergedEvent: 'merged',
  ReviewRequestedEvent: 'requested a review',
  ReadyForReviewEvent: 'marked ready for review',
};

const REVIEW_VERBS: Record<string, string> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'requested changes',
  COMMENTED: 'commented',
};

/**
 * Who did what last. `merged`: the pull request is merged; merging also closes it, and the
 * "closed" that then ends its timeline reads as what it was.
 */
export function toActivity(timeline: Timeline | null | undefined, merged = false): Activity | undefined {
  const item = timeline?.nodes?.[0];
  if (!item) return undefined;
  if (item.__typename === 'PullRequestCommit') {
    const author = item.commit?.author;
    return {
      actor: author?.user?.login ?? author?.name ?? undefined,
      verb: VERBS.PullRequestCommit,
      at: item.commit?.committedDate,
      text: item.commit?.messageHeadline || undefined,
    };
  }
  const base = { actor: (item.author ?? item.actor)?.login, at: item.createdAt };
  if (item.__typename === 'PullRequestReview') {
    return {
      ...base,
      verb: REVIEW_VERBS[item.reviewState ?? ''] ?? 'reviewed',
      text: item.bodyText || item.comments?.nodes?.[0]?.bodyText || undefined,
    };
  }
  const verb = merged && item.__typename === 'ClosedEvent' ? VERBS.MergedEvent : VERBS[item.__typename];
  // An item type this doesn't know (the lists above grew without it): say nothing rather than guess.
  return verb ? { ...base, verb, text: item.bodyText || undefined } : undefined;
}

/** "octocat commented". A deleted account has no login; GitHub shows those as "ghost". */
export const activityText = (a: Activity) => `${a.actor ?? 'ghost'} ${a.verb}`;
