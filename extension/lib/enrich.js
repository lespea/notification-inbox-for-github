// Fetches state (open/merged/closed/draft…), author and canonical URL for notifications.
// Issues/PRs/discussions are batched into GraphQL queries; releases use REST.
import { runPool } from './api.js';
import { subjectRef } from './urls.js';

const CHUNK = 40;

const FRAGMENTS = `
fragment IP on IssueOrPullRequest {
  __typename
  ... on Issue { state stateReason url author { login } }
  ... on PullRequest { state isDraft url author { login } }
}
fragment D on Discussion { url closed isAnswered author { login } }`;

function toInfo(node) {
  if (!node) return {};
  const author = node.author?.login;
  const url = node.url;
  switch (node.__typename) {
    case 'Issue':
      return {
        url,
        author,
        state: node.state === 'OPEN' ? 'open' : node.stateReason === 'NOT_PLANNED' ? 'not_planned' : 'completed',
      };
    case 'PullRequest':
      return {
        url,
        author,
        state: node.state === 'MERGED' ? 'merged' : node.state === 'CLOSED' ? 'closed' : node.isDraft ? 'draft' : 'open',
      };
    default: // Discussion (fragment has no __typename)
      return { url, author, state: node.closed ? 'closed' : node.isAnswered ? 'answered' : 'open' };
  }
}

export class Enricher {
  constructor(gh) {
    this.gh = gh;
    this.cache = new Map();
  }

  key(n) {
    return `${n.id}@${n.updated_at}`;
  }

  get(n) {
    return this.cache.get(this.key(n));
  }

  /** Returns true if anything new was fetched. */
  async run(items) {
    const need = items.filter((n) => !this.cache.has(this.key(n)));
    const gql = need.filter((n) => subjectRef(n));
    const rel = need.filter((n) => n.subject.type === 'Release' && n.subject.url);
    if (!gql.length && !rel.length) return false;
    // Mark as pending so overlapping runs don't double-fetch.
    for (const n of [...gql, ...rel]) this.cache.set(this.key(n), {});
    const chunks = [];
    for (let i = 0; i < gql.length; i += CHUNK) chunks.push(gql.slice(i, i + CHUNK));
    await Promise.all([
      runPool(chunks, (c) => this.runChunk(c), 3),
      runPool(rel, (n) => this.runRelease(n), 4),
    ]);
    return true;
  }

  async runChunk(chunk) {
    const byRepo = new Map();
    for (const n of chunk) {
      const ref = subjectRef(n);
      const k = `${ref.owner}/${ref.name}`;
      if (!byRepo.has(k)) byRepo.set(k, { ref, list: [] });
      byRepo.get(k).list.push({ n, ref });
    }
    const slots = [];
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
    q += '}' + FRAGMENTS;
    const res = await this.gh.graphql(q);
    for (const { n, r, a } of slots) {
      this.cache.set(this.key(n), toInfo(res.data?.[r]?.[a]));
    }
  }

  async runRelease(n) {
    const rel = await this.gh.getJson(n.subject.url);
    this.cache.set(this.key(n), { url: rel.html_url, author: rel.author?.login, state: 'release' });
  }
}
