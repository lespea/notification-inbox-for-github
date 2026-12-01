// Fetches state (open/merged/closed/draft…), author, canonical URL and latest activity for
// notifications. Issues/PRs/discussions are batched into GraphQL queries; releases use REST.
import { lastItem, newSince, TIMELINE_VARIABLES, TIMELINE_VARS, type Timeline, toActivity } from './activity';
import { type GitHub, runPool } from './api';
import type { SubjectInfo, Thread } from './types';
import { githubUrl, type SubjectRef, subjectRef } from './urls';

const CHUNK = 40;

// GraphQL rejects the whole query if a fragment is defined but unused, so only the used ones are
// sent. The same goes for the variables IP's timelines use: declared only along with it.
const FRAGMENT_IP = `
fragment IP on IssueOrPullRequest {
  __typename
  ... on Issue { state stateReason url author { login } ${lastItem(false)} }
  ... on PullRequest { state isDraft url author { login } additions deletions ${lastItem(true)} }
}`;
const FRAGMENT_D = `
fragment D on Discussion { __typename url closed isAnswered author { login } }`;

type Node =
  | {
      __typename: 'Issue';
      state: string;
      stateReason: string | null;
      url: string;
      author: { login: string } | null;
      last?: Timeline | null;
      new?: { totalCount: number } | null;
    }
  | {
      __typename: 'PullRequest';
      state: string;
      isDraft: boolean;
      url: string;
      author: { login: string } | null;
      additions?: number;
      deletions?: number;
      last?: Timeline | null;
      new?: { totalCount: number } | null;
    }
  | {
      __typename: 'Discussion';
      closed: boolean;
      isAnswered: boolean | null;
      url: string;
      author: { login: string } | null;
    };

function toInfo(node: Node | null | undefined): SubjectInfo {
  if (!node) return {};
  // Not a github.com URL: leave it out, and the row links to the URL derived from the thread.
  const base = { url: githubUrl(node.url), author: node.author?.login };
  switch (node.__typename) {
    case 'Issue':
      return {
        ...base,
        state: node.state === 'OPEN' ? 'open' : node.stateReason === 'NOT_PLANNED' ? 'not_planned' : 'completed',
        latest: toActivity(node.last),
        newCount: node.new?.totalCount || undefined,
      };
    case 'PullRequest':
      return {
        ...base,
        state:
          node.state === 'MERGED' ? 'merged' : node.state === 'CLOSED' ? 'closed' : node.isDraft ? 'draft' : 'open',
        latest: toActivity(node.last, node.state === 'MERGED'),
        newCount: node.new?.totalCount || undefined,
        diff:
          node.additions == null || node.deletions == null
            ? undefined
            : { additions: node.additions, deletions: node.deletions },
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
    const [failedChunks, failedRel] = await Promise.all([
      runPool(chunks, (c) => this.runChunk(c), 3),
      runPool(rel, (n) => this.runRelease(n), 4),
    ]);
    // Drop the pending markers so the next refresh retries them.
    for (const n of [...failedChunks.flat(), ...failedRel]) delete this.cache[infoKey(n)];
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
    let q = '{';
    let ri = 0;
    for (const { ref, list } of byRepo.values()) {
      q += `r${ri}:repository(owner:${JSON.stringify(ref.owner)},name:${JSON.stringify(ref.name)}){`;
      list.forEach(({ n, ref: r }, ni) => {
        // Per thread: how much has happened since it was last read, which differs for each.
        const since = newSince(r.kind === 'pulls', n.last_read_at);
        q +=
          r.kind === 'discussions'
            ? `n${ni}:discussion(number:${r.number}){...D}`
            : `n${ni}:issueOrPullRequest(number:${r.number}){...IP${since && ` ${since}`}}`;
        slots.push({ n, r: `r${ri}`, a: `n${ni}` });
      });
      q += '}';
      ri++;
    }
    q += '}';
    const timelines = q.includes('...IP');
    q = (timelines ? `query(${TIMELINE_VARS})` : 'query') + q;
    if (timelines) q += FRAGMENT_IP;
    if (q.includes('...D}')) q += FRAGMENT_D;
    const res = await this.gh.graphql<Record<string, Record<string, Node | null> | null>>(
      q,
      timelines ? TIMELINE_VARIABLES : undefined,
    );
    if (!res.data && res.errors?.length) throw new Error(`GraphQL: ${res.errors[0].message}`);
    for (const { n, r, a } of slots) this.cache[infoKey(n)] = toInfo(res.data?.[r]?.[a]);
  }

  private async runRelease(n: Thread): Promise<void> {
    // subject.url comes from the API; getJson() refuses it unless it is on api.github.com.
    const rel = await this.gh.getJson<{ html_url?: string; author?: { login: string } }>(n.subject.url);
    this.cache[infoKey(n)] = { url: githubUrl(rel.html_url), author: rel.author?.login, state: 'release' };
  }
}
