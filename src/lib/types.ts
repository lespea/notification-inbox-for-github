import type { components } from '@octokit/openapi-types';

/** A notification thread as returned by GET /notifications. */
export type Thread = components['schemas']['thread'];

export type SubjectState =
  | 'open'
  | 'closed'
  | 'merged'
  | 'draft'
  | 'completed'
  | 'not_planned'
  | 'answered'
  | 'release';

/** Something that happened on a thread: who did what, and (when asked for) what it says. */
export interface Activity {
  /** A login; none for a deleted account. */
  actor?: string;
  /** "commented", "approved", "pushed"… */
  verb: string;
  at?: string;
  text?: string;
}

/** Extra details fetched per thread (GraphQL / REST). Empty object = fetched, nothing known. */
export interface SubjectInfo {
  url?: string;
  author?: string;
  state?: SubjectState;
  /** Issues and pull requests: the latest comment, review, push or state change. */
  latest?: Activity;
  /**
   * How much of that activity there has been since you last opened the thread on GitHub. Only for
   * threads you have opened before: the rest have no "last read" to count from.
   */
  newCount?: number;
  /** Pull requests: lines added and removed. */
  diff?: { additions: number; deletions: number };
}

export interface RepoGroup {
  repo: string;
  items: Thread[];
  repository: Thread['repository'];
  newest: string;
  unread: number;
}
