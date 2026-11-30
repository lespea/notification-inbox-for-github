// Fetches state (open/merged/closed/draft…), author and canonical URL for notifications.
// Issues/PRs/discussions are batched into GraphQL queries; releases use REST.
import { type GitHub, runPool } from './api';
import type { SubjectInfo, Thread } from './types';
import { type SubjectRef, subjectRef } from './urls';

const CHUNK = 40;

const FRAGMENTS = `
fragment IP on IssueOrPullRequest {
  __typename
  ... on Issue { state stateReason url author { login } }
  ... on PullRequest { state isDraft url author { login } }
}
fragment D on Discussion { __typename url closed isAnswered author { login } }`;

type Node =
  | { __typename: 'Issue'; state: string; stateReason: string | null; url: string; author: { login: string } | null }
  | { __typename: 'PullRequest'; state: string; isDraft: boolean; url: string; author: { login: string } | null }
  | {
      __typename: 'Discussion';
      closed: boolean;
      isAnswered: boolean | null;
      url: string;
      author: { login: string } | null;
    };

function toInfo(node: Node | null | undefined): SubjectInfo {
  if (!node) return {};
  const base = { url: node.url, author: node.author?.login };
  switch (node.__typename) {
    case 'Issue':
      return {
        ...base,
        state: node.state === 'OPEN' ? 'open' : node.stateReason === 'NOT_PLANNED' ? 'not_planned' : 'completed',
      };
    case 'PullRequest':
      return {
        ...base,
        state:
          node.state === 'MERGED' ? 'merged' : node.state === 'CLOSED' ? 'closed' : node.isDraft ? 'draft' : 'open',
      };
    case 'Discussion':
      return { ...base, state: node.closed ? 'closed' : node.isAnswered ? 'answered' : 'open' };
  }
}

export const infoKey = (n: Thread) => `${n.id}@${n.updated_at}`;

/**
 * Fills `cache` (keyed by infoKey) for threads it hasn't seen. The cache is passed in so the
 * caller can make it reactive.
 */
export class Enricher {
  constructor(
    private readonly gh: GitHub,
    private readonly cache: Record<string, SubjectInfo>,
  ) {}

  async run(items: Thread[]): Promise<void> {
    const need = items.filter((n) => !(infoKey(n) in this.cache));
    const gql = need.filter((n) => subjectRef(n));
    const rel = need.filter((n) => n.subject.type === 'Release' && n.subject.url);
    if (!gql.length && !rel.length) return;
    // Mark as pending so overlapping runs don't double-fetch.
    for (const n of [...gql, ...rel]) this.cache[infoKey(n)] = {};
    const chunks: Thread[][] = [];
    for (let i = 0; i < gql.length; i += CHUNK) chunks.push(gql.slice(i, i + CHUNK));
    await Promise.all([runPool(chunks, (c) => this.runChunk(c), 3), runPool(rel, (n) => this.runRelease(n), 4)]);
  }

  private async runChunk(chunk: Thread[]): Promise<void> {
    const byRepo = new Map<string, { ref: SubjectRef; list: { n: Thread; ref: SubjectRef }[] }>();
    for (const n of chunk) {
      const ref = subjectRef(n) as SubjectRef;
      const k = `${ref.owner}/${ref.name}`;
      if (!byRepo.has(k)) byRepo.set(k, { ref, list: [] });
      byRepo.get(k)?.list.push({ n, ref });
    }
    const slots: { n: Thread; r: string; a: string }[] = [];
    let q = 'query{';
    let ri = 0;
    for (const { ref, list } of byRepo.values()) {
      q += `r${ri}:repository(owner:${JSON.stringify(ref.owner)},name:${JSON.stringify(ref.name)}){`;
      list.forEach(({ n, ref: r }, ni) => {
        q +=
          r.kind === 'discussions'
            ? `n${ni}:discussion(number:${r.number}){...D}`
            : `n${ni}:issueOrPullRequest(number:${r.number}){...IP}`;
        slots.push({ n, r: `r${ri}`, a: `n${ni}` });
      });
      q += '}';
      ri++;
    }
    q += `}${FRAGMENTS}`;
    const res = await this.gh.graphql<Record<string, Record<string, Node | null> | null>>(q);
    for (const { n, r, a } of slots) this.cache[infoKey(n)] = toInfo(res.data?.[r]?.[a]);
  }

  private async runRelease(n: Thread): Promise<void> {
    const rel = await this.gh.getJson<{ html_url: string; author?: { login: string } }>(n.subject.url);
    this.cache[infoKey(n)] = { url: rel.html_url, author: rel.author?.login, state: 'release' };
  }
}
