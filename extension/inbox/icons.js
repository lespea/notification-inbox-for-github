const svg = (body) =>
  `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

export const ICONS = {
  issue: svg('<circle cx="8" cy="8" r="6.25"/><circle cx="8" cy="8" r="1.1" fill="currentColor"/>'),
  issueClosed: svg('<circle cx="8" cy="8" r="6.25"/><path d="M5.4 8.2l1.8 1.8 3.4-3.7"/>'),
  issueSkip: svg('<circle cx="8" cy="8" r="6.25"/><path d="M3.8 12.2l8.4-8.4"/>'),
  pr: svg('<circle cx="4" cy="3.5" r="1.5"/><circle cx="4" cy="12.5" r="1.5"/><circle cx="12" cy="12.5" r="1.5"/><path d="M4 5v6M12 11V6.5a2 2 0 0 0-2-2H7.5M9 3L7.5 4.5 9 6"/>'),
  prClosed: svg('<circle cx="4" cy="3.5" r="1.5"/><circle cx="4" cy="12.5" r="1.5"/><circle cx="12" cy="12.5" r="1.5"/><path d="M4 5v6M12 11V8.5M10.5 2.5l3 3M13.5 2.5l-3 3"/>'),
  merge: svg('<circle cx="4" cy="3.5" r="1.5"/><circle cx="4" cy="12.5" r="1.5"/><circle cx="12" cy="8.5" r="1.5"/><path d="M4 5v6M4 5c0 2.5 2.2 3.5 6.5 3.5"/>'),
  discussion: svg('<path d="M2 3.5A1.5 1.5 0 0 1 3.5 2h6A1.5 1.5 0 0 1 11 3.5v4A1.5 1.5 0 0 1 9.5 9H6l-3 2.5V9A1.5 1.5 0 0 1 2 7.5z"/><path d="M13 6h.5A1.5 1.5 0 0 1 15 7.5V11a1.5 1.5 0 0 1-1.5 1.5H13V14l-2.5-1.5H8"/>'),
  tag: svg('<path d="M2 2.75v4.5L8.75 14 14 8.75 7.25 2H2.75z"/><circle cx="5" cy="5" r="1" fill="currentColor"/>'),
  commit: svg('<circle cx="8" cy="8" r="2.5"/><path d="M1 8h4.5M10.5 8H15"/>'),
  play: svg('<circle cx="8" cy="8" r="6.25"/><path d="M6.6 5.6l3.8 2.4-3.8 2.4z"/>'),
  shield: svg('<path d="M8 1.5l5.5 2v4c0 3.5-2.5 6-5.5 7-3-1-5.5-3.5-5.5-7v-4z"/>'),
  bell: svg('<path d="M4 11V7a4 4 0 0 1 8 0v4l1.5 1.5h-11z"/><path d="M6.5 14a1.5 1.5 0 0 0 3 0"/>'),
  check: svg('<path d="M3 8.5l3 3 7-7"/>'),
  done: svg('<path d="M2 9.5V13a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1V9.5"/><path d="M4.5 6l2.5 2.5L12.5 3"/>'),
  mute: svg('<path d="M2.5 6h2.5l3-3v10l-3-3H2.5z"/><path d="M11 6l3.5 4M14.5 6L11 10"/>'),
  chevron: svg('<path d="M4 6l4 4 4-4"/>'),
  refresh: svg('<path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2v3h-3"/>'),
  external: svg('<path d="M9 2.5h4.5V7M13.5 2.5L7.5 8.5M12 9.5v3a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3"/>'),
};

/** Pick the icon for a subject type + enriched state. */
export function typeIcon(type, state) {
  switch (type) {
    case 'PullRequest':
      return state === 'merged' ? ICONS.merge : state === 'closed' ? ICONS.prClosed : ICONS.pr;
    case 'Issue':
      return state === 'completed' ? ICONS.issueClosed : state === 'not_planned' ? ICONS.issueSkip : ICONS.issue;
    case 'Discussion':
      return ICONS.discussion;
    case 'Release':
      return ICONS.tag;
    case 'Commit':
      return ICONS.commit;
    case 'CheckSuite':
    case 'WorkflowRun':
      return ICONS.play;
    default:
      return /Alert|Vulnerability|Security/i.test(type) ? ICONS.shield : ICONS.bell;
  }
}
