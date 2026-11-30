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

/** Extra details fetched per thread (GraphQL / REST). Empty object = fetched, nothing known. */
export interface SubjectInfo {
  url?: string;
  author?: string;
  state?: SubjectState;
}

export interface RepoGroup {
  repo: string;
  items: Thread[];
  repository: Thread['repository'];
  newest: string;
  unread: number;
}
