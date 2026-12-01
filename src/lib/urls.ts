import type { Thread } from './types';

const GITHUB = 'https://github.com';
const AVATARS = 'https://avatars.githubusercontent.com';

// URLs in API responses are data. Before one becomes a link or an image it goes through
// githubUrl() / repoUrl() / avatarUrl(), which only let through the origin we expect, so a
// response can't produce a javascript: link, a look-alike host or an image request elsewhere.

function parseOn(origin: string, url: unknown): URL | null {
  if (typeof url !== 'string') return null;
  try {
    const u = new URL(url);
    return u.origin === origin && !u.username && !u.password ? u : null;
  } catch {
    return null;
  }
}

/** `url` (normalised) if it is an https://github.com URL, otherwise `fallback`. */
export function githubUrl(url: unknown): string | undefined;
export function githubUrl(url: unknown, fallback: string): string;
export function githubUrl(url: unknown, fallback?: string): string | undefined {
  return parseOn(GITHUB, url)?.href ?? fallback;
}

/** The repository's page on github.com, without a trailing slash (so paths can be appended). */
export function repoUrl(repository: Pick<Thread['repository'], 'html_url' | 'full_name'>): string {
  const u = parseOn(GITHUB, repository.html_url) ?? parseOn(GITHUB, `${GITHUB}/${repository.full_name}`);
  return u ? u.origin + u.pathname.replace(/\/+$/, '') : GITHUB;
}

/** The avatar at `size` px if `url` is on GitHub's avatar host, otherwise undefined: show no image. */
export function avatarUrl(url: unknown, size: number): string | undefined {
  const u = parseOn(AVATARS, url);
  if (!u) return undefined;
  u.searchParams.set('s', String(size));
  return u.href;
}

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
  const repo = repoUrl(n.repository);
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
  return githubUrl(`${repo}/${rest.replace(/^pulls\//, 'pull/').replace(/^commits\//, 'commit/')}`, repo);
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
