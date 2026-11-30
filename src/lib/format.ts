const REASONS: Record<string, string> = {
  approval_requested: 'Approval requested',
  assign: 'Assigned',
  author: 'Author',
  ci_activity: 'CI',
  comment: 'Commented',
  invitation: 'Invitation',
  manual: 'Subscribed (manual)',
  member_feature_requested: 'Feature request',
  mention: 'Mention',
  review_requested: 'Review requested',
  security_advisory_credit: 'Advisory credit',
  security_alert: 'Security',
  state_change: 'State change',
  subscribed: 'Watching',
  team_mention: 'Team mention',
};

const TYPES: Record<string, string> = {
  PullRequest: 'PR',
  Issue: 'Issue',
  Discussion: 'Discussion',
  Release: 'Release',
  Commit: 'Commit',
  CheckSuite: 'CI',
  WorkflowRun: 'CI',
};

/** Reasons that mean "someone wants *you*" and get highlighted. */
export const DIRECT_REASONS = new Set(['mention', 'team_mention', 'review_requested', 'assign', 'approval_requested']);

export const reasonLabel = (r: string) => REASONS[r] ?? r.replace(/_/g, ' ');
export const typeLabel = (t: string) => TYPES[t] ?? t.replace(/([a-z])([A-Z])/g, '$1 $2');

export function relTime(iso: string, now = Date.now()): string {
  const s = (now - Date.parse(iso)) / 1000;
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)}d`;
  const d = new Date(iso);
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) });
}
