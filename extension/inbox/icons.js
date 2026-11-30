// Icons are built with DOM APIs (no innerHTML) from these shape lists. 16x16, stroked with currentColor.
const SVG_NS = 'http://www.w3.org/2000/svg';
const DOT = { fill: 'currentColor' };

const c = (cx, cy, r, extra = {}) => ['circle', { cx, cy, r, ...extra }];
const p = (d) => ['path', { d }];

const DEFS = {
  issue: [c(8, 8, 6.25), c(8, 8, 1.1, DOT)],
  issueClosed: [c(8, 8, 6.25), p('M5.4 8.2l1.8 1.8 3.4-3.7')],
  issueSkip: [c(8, 8, 6.25), p('M3.8 12.2l8.4-8.4')],
  pr: [c(4, 3.5, 1.5), c(4, 12.5, 1.5), c(12, 12.5, 1.5), p('M4 5v6M12 11V6.5a2 2 0 0 0-2-2H7.5M9 3L7.5 4.5 9 6')],
  prClosed: [c(4, 3.5, 1.5), c(4, 12.5, 1.5), c(12, 12.5, 1.5), p('M4 5v6M12 11V8.5M10.5 2.5l3 3M13.5 2.5l-3 3')],
  merge: [c(4, 3.5, 1.5), c(4, 12.5, 1.5), c(12, 8.5, 1.5), p('M4 5v6M4 5c0 2.5 2.2 3.5 6.5 3.5')],
  discussion: [
    p('M2 3.5A1.5 1.5 0 0 1 3.5 2h6A1.5 1.5 0 0 1 11 3.5v4A1.5 1.5 0 0 1 9.5 9H6l-3 2.5V9A1.5 1.5 0 0 1 2 7.5z'),
    p('M13 6h.5A1.5 1.5 0 0 1 15 7.5V11a1.5 1.5 0 0 1-1.5 1.5H13V14l-2.5-1.5H8'),
  ],
  tag: [p('M2 2.75v4.5L8.75 14 14 8.75 7.25 2H2.75z'), c(5, 5, 1, DOT)],
  commit: [c(8, 8, 2.5), p('M1 8h4.5M10.5 8H15')],
  play: [c(8, 8, 6.25), p('M6.6 5.6l3.8 2.4-3.8 2.4z')],
  shield: [p('M8 1.5l5.5 2v4c0 3.5-2.5 6-5.5 7-3-1-5.5-3.5-5.5-7v-4z')],
  bell: [p('M4 11V7a4 4 0 0 1 8 0v4l1.5 1.5h-11z'), p('M6.5 14a1.5 1.5 0 0 0 3 0')],
  check: [p('M3 8.5l3 3 7-7')],
  done: [p('M2 9.5V13a1 1 0 0 0 1 1h10a1 1 0 0 0 1-1V9.5'), p('M4.5 6l2.5 2.5L12.5 3')],
  mute: [p('M2.5 6h2.5l3-3v10l-3-3H2.5z'), p('M11 6l3.5 4M14.5 6L11 10')],
  chevron: [p('M4 6l4 4 4-4')],
  refresh: [p('M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2v3h-3')],
};

const BASE = {
  viewBox: '0 0 16 16',
  width: 16,
  height: 16,
  fill: 'none',
  stroke: 'currentColor',
  'stroke-width': 1.5,
  'stroke-linecap': 'round',
  'stroke-linejoin': 'round',
  'aria-hidden': 'true',
};

function svgEl(tag, attrs) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

/** A fresh <svg> element for the named icon. */
export function icon(name) {
  const svg = svgEl('svg', BASE);
  for (const [tag, attrs] of DEFS[name] ?? DEFS.bell) svg.append(svgEl(tag, attrs));
  return svg;
}

/** Icon name for a subject type + enriched state. */
export function typeIconName(type, state) {
  switch (type) {
    case 'PullRequest':
      return state === 'merged' ? 'merge' : state === 'closed' ? 'prClosed' : 'pr';
    case 'Issue':
      return state === 'completed' ? 'issueClosed' : state === 'not_planned' ? 'issueSkip' : 'issue';
    case 'Discussion':
      return 'discussion';
    case 'Release':
      return 'tag';
    case 'Commit':
      return 'commit';
    case 'CheckSuite':
    case 'WorkflowRun':
      return 'play';
    default:
      return /Alert|Vulnerability|Security/i.test(type) ? 'shield' : 'bell';
  }
}
