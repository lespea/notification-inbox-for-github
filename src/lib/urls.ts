import type { Thread } from './types';

const SUBJECT_RE = /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)\/(issues|pulls|discussions)\/(\d+)$/;

export interface SubjectRef {
  owner: string;
  name: string;
  kind: 'issues' | 'pulls' | 'discussions';
  number: number;
}

/** Owner/name/kind/number for issues, PRs and discussions, else null. */
export function subjectRef(n: Thread): SubjectRef | null {
  const m = n.subject.url?.match(SUBJECT_RE);
  return m ? { owner: m[1], name: m[2], kind: m[3] as SubjectRef['kind'], number: Number(m[4]) } : null;
}

export function subjectNumber(n: Thread): number | null {
  return subjectRef(n)?.number ?? null;
}

/** Best-effort github.com URL for a notification without extra API calls. */
export function subjectHtmlUrl(n: Thread): string {
  const repo = n.repository.html_url;
  const { type, url } = n.subject;
  if (!url) {
    if (type === 'CheckSuite' || type === 'WorkflowRun') return `${repo}/actions`;
    if (/Alert|Vulnerability|Security/i.test(type)) return `${repo}/security`;
    return repo;
  }
  const m = url.match(/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/(.+)$/);
  if (!m) return repo;
  const rest = m[1];
  if (/^releases\/\d+$/.test(rest)) return `${repo}/releases`;
  return `${repo}/${rest.replace(/^pulls\//, 'pull/').replace(/^commits\//, 'commit/')}`;
}

/** Append an anchor that jumps straight to the latest comment, when we can tell which one it is. */
export function latestCommentUrl(n: Thread, base: string): string {
  const c = n.subject.latest_comment_url;
  if (!c || c === n.subject.url) return base;
  let m = c.match(/\/issues\/comments\/(\d+)$/);
  if (m) return `${base}#issuecomment-${m[1]}`;
  m = c.match(/\/pulls\/comments\/(\d+)$/);
  if (m) return `${base}#discussion_r${m[1]}`;
  m = c.match(/\/comments\/(\d+)$/);
  if (m && n.subject.type === 'Commit') return `${base}#commitcomment-${m[1]}`;
  return base;
}
