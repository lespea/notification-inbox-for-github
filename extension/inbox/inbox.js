import { GitHub, runPool } from '../lib/api.js';
import { Enricher } from '../lib/enrich.js';
import { getSettings, setSettings } from '../lib/settings.js';
import { latestCommentUrl, subjectHtmlUrl, subjectNumber } from '../lib/urls.js';
import { h } from './dom.js';
import { icon, typeIconName } from './icons.js';

const $ = (s) => document.querySelector(s);

const REASONS = {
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
const TYPES = {
  PullRequest: 'PR',
  Issue: 'Issue',
  Discussion: 'Discussion',
  Release: 'Release',
  Commit: 'Commit',
  CheckSuite: 'CI',
  WorkflowRun: 'CI',
};
const reasonLabel = (r) => REASONS[r] ?? r.replace(/_/g, ' ');
const typeLabel = (t) => TYPES[t] ?? t.replace(/([a-z])([A-Z])/g, '$1 $2');

const S = {
  settings: null,
  gh: null,
  enricher: null,
  items: new Map(), // thread id -> notification
  localRead: new Map(), // thread id -> updated_at when we marked it read (masks API lag)
  selected: new Set(),
  collapsed: new Set(),
  expanded: new Set(),
  reasons: new Set(),
  types: new Set(),
  text: '',
  focusId: null,
  lastSelectId: null,
  truncated: false,
  loading: false,
  lastFetch: 0,
  view: [], // groups as last rendered
  nav: [], // visible row ids in order
};

const list = $('#list');

// ---------------------------------------------------------------- loading

async function init() {
  S.settings = await getSettings();
  $('#showRead').checked = S.settings.showRead;
  $('#refresh').append(icon('refresh'));
  setupClient();
  render();
  load({ full: true });
  schedulePoll();
}

function setupClient() {
  S.gh = S.settings.token ? new GitHub(S.settings.token) : null;
  S.enricher = S.gh ? new Enricher(S.gh) : null;
  S.items.clear();
  S.localRead.clear();
  S.selected.clear();
  if (S.gh) hideNotice();
  else showNotice('No GitHub token configured. ', optionsLink('Open settings'), ' to add one.');
}

let pollTimer = null;
function schedulePoll() {
  clearInterval(pollTimer);
  pollTimer = setInterval(() => load({ full: false }), Math.max(1, S.settings.pollMinutes) * 60_000);
}

/**
 * full=true replaces the list with what the server says.
 * full=false (auto-refresh) adds/updates items but keeps rows you marked read in place,
 * so the list doesn't jump around under you.
 */
async function load({ full }) {
  if (!S.gh || S.loading) return;
  S.loading = true;
  setStatus('Loading…');
  try {
    const showRead = S.settings.showRead;
    const { items, truncated } = await S.gh.listNotifications({
      all: showRead,
      maxPages: showRead ? 10 : 40,
    });
    S.truncated = truncated;
    const next = new Map();
    for (const n of items) {
      const lr = S.localRead.get(n.id);
      if (lr && n.unread) {
        if (n.updated_at <= lr) n.unread = false;
        else S.localRead.delete(n.id); // new activity since we read it
      }
      next.set(n.id, n);
    }
    if (full) {
      for (const id of S.localRead.keys()) if (!next.has(id)) S.localRead.delete(id);
    } else {
      for (const [id, n] of S.items) {
        if (!next.has(id) && !n.unread && S.localRead.has(id)) next.set(id, n);
      }
    }

    const prevFocus = S.focusId;
    const prevIdx = prevFocus ? S.nav.indexOf(prevFocus) : -1;
    S.items = next;
    for (const id of S.selected) if (!next.has(id)) S.selected.delete(id);
    S.lastFetch = Date.now();
    render();
    if (prevFocus && !S.nav.includes(prevFocus) && prevIdx >= 0) {
      setFocus(S.nav[Math.min(prevIdx, S.nav.length - 1)] ?? null, false);
    }
    if (truncated) showNotice(`Showing the first ${items.length} notifications (page limit reached).`);
    else hideNotice();
    pushBadge();
    setStatus(`Updated ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`);

    S.loading = false;
    if (await S.enricher.run([...S.items.values()])) render();
  } catch (e) {
    console.error(e);
    if (e.status === 401) {
      showNotice('GitHub rejected the token (401). ', optionsLink('Check settings'), '.');
    } else {
      toast(`Refresh failed: ${e.message}`, 'error');
    }
    setStatus('Error');
  } finally {
    S.loading = false;
  }
}

function pushBadge() {
  if (S.settings.showRead && S.truncated) return; // count would be wrong
  const count = [...S.items.values()].filter((n) => n.unread).length;
  browser.runtime.sendMessage({ type: 'badge', count }).catch(() => {});
}

// ---------------------------------------------------------------- view model

function filtersActive() {
  return S.reasons.size > 0 || S.types.size > 0 || S.text !== '';
}

function matches(n) {
  if (S.reasons.size && !S.reasons.has(n.reason)) return false;
  if (S.types.size && !S.types.has(n.subject.type)) return false;
  if (S.text) {
    const num = subjectNumber(n);
    const hay = `${n.subject.title} ${n.repository.full_name} ${num ? `#${num}` : ''}`.toLowerCase();
    if (!S.text.split(/\s+/).every((t) => hay.includes(t))) return false;
  }
  return true;
}

function buildGroups() {
  const groups = new Map();
  for (const n of S.items.values()) {
    if (!matches(n)) continue;
    const k = n.repository.full_name;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(n);
  }
  const out = [...groups].map(([repo, items]) => {
    items.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    return {
      repo,
      items,
      repository: items[0].repository,
      newest: items[0].updated_at,
      unread: items.filter((n) => n.unread).length,
    };
  });
  out.sort((a, b) => b.newest.localeCompare(a.newest));
  return out;
}

function shownItems(g) {
  if (S.collapsed.has(g.repo)) return [];
  const cap = S.settings.repoCap;
  return S.expanded.has(g.repo) || g.items.length <= cap ? g.items : g.items.slice(0, cap);
}

function visibleIds() {
  return S.view.flatMap((g) => g.items.map((n) => n.id));
}

function groupOf(id) {
  const n = S.items.get(id);
  return n ? S.view.find((g) => g.repo === n.repository.full_name) : null;
}

function rowUrl(n) {
  const info = S.enricher?.get(n);
  const base = info?.url ?? subjectHtmlUrl(n);
  return n.unread ? latestCommentUrl(n, base) : base;
}

// ---------------------------------------------------------------- rendering

function relTime(iso) {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)}d`;
  const d = new Date(iso);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) });
}

/** Icon + label button content. */
const label = (name, text) => [icon(name), h('span', {}, text)];

function render() {
  S.view = buildGroups();
  const nav = [];
  const groups = S.view.map((g) => renderGroup(g, nav));
  S.nav = nav;
  const scroll = window.scrollY;
  if (groups.length) list.replaceChildren(...groups);
  else list.replaceChildren(...[renderEmpty()].filter(Boolean));
  window.scrollTo(0, scroll);
  if (S.focusId && !S.items.has(S.focusId)) S.focusId = null;
  applyFocus();
  renderChips();
  renderBulk();
  renderCount();
}

function renderEmpty() {
  if (!S.gh) return null;
  if (S.loading && !S.items.size) return h('div', { class: 'empty' }, 'Loading…');
  if (S.items.size && filtersActive()) return h('div', { class: 'empty' }, 'Nothing matches the current filters.');
  if (!S.lastFetch) return null;
  return h('div', { class: 'empty' }, h('div', { class: 'big' }, icon('check')), 'All caught up.');
}

function renderGroup(g, nav) {
  const collapsed = S.collapsed.has(g.repo);
  const shown = shownItems(g);
  for (const n of shown) nav.push(n.id);
  const nSel = g.items.filter((n) => S.selected.has(n.id)).length;
  const hidden = g.items.length - shown.length;
  const avatar = g.repository.owner?.avatar_url;

  let more = null;
  if (!collapsed && hidden > 0) more = `Show ${hidden} more`;
  else if (!collapsed && g.items.length > S.settings.repoCap) more = 'Show fewer';

  return h(
    'section',
    { class: `group${collapsed ? ' collapsed' : ''}`, dataset: { repo: g.repo } },
    h(
      'header',
      { class: 'group-head' },
      h(
        'button',
        { type: 'button', class: 'chev', dataset: { act: 'collapse' }, title: 'Collapse / expand (z)' },
        icon('chevron'),
      ),
      h('input', {
        type: 'checkbox',
        dataset: { act: 'select-group' },
        title: 'Select all in repo',
        checked: nSel > 0 && nSel === g.items.length,
        indeterminate: nSel > 0 && nSel < g.items.length,
      }),
      avatar && h('img', { class: 'avatar', src: `${avatar}&s=40`, alt: '', loading: 'lazy' }),
      h('a', { class: 'repo-name', href: g.repository.html_url, target: '_blank', rel: 'noopener' }, g.repo),
      h(
        'span',
        { class: 'pill', title: 'unread / total' },
        String(g.unread),
        g.unread !== g.items.length && h('span', { class: 'dim' }, ` / ${g.items.length}`),
      ),
      h('span', { class: 'spacer' }),
      h(
        'button',
        {
          type: 'button',
          class: 'btn small',
          dataset: { act: 'group-read' },
          title: 'Mark everything in this repo read (R)',
          disabled: !g.unread,
        },
        label('check', 'Mark repo read'),
      ),
      h(
        'button',
        {
          type: 'button',
          class: 'btn small',
          dataset: { act: 'group-done' },
          title: 'Mark everything in this repo done (E)',
        },
        label('done', 'Done'),
      ),
    ),
    !collapsed && h('ul', { class: 'rows' }, shown.map(renderRow)),
    more && h('button', { type: 'button', class: 'more', dataset: { act: 'expand' } }, more),
  );
}

function renderRow(n) {
  const info = S.enricher?.get(n) ?? {};
  const state = info.state ?? '';
  const num = subjectNumber(n);
  const type = n.subject.type;
  const selected = S.selected.has(n.id);
  const actionBtn = (act, name, title, disabled = false) =>
    h('button', { type: 'button', class: 'icon-btn', dataset: { act }, title, disabled }, icon(name));

  return h(
    'li',
    { class: `row ${n.unread ? 'unread' : 'read'}${selected ? ' selected' : ''}`, dataset: { id: n.id } },
    h('input', { type: 'checkbox', dataset: { act: 'select' }, checked: selected }),
    h(
      'span',
      {
        class: `type-icon st-${state || 'none'}`,
        title: typeLabel(type) + (state ? ` (${state.replace('_', ' ')})` : ''),
      },
      icon(typeIconName(type, state)),
    ),
    h(
      'div',
      { class: 'main' },
      h(
        'a',
        { class: 'title', href: rowUrl(n), dataset: { act: 'open' }, target: '_blank', rel: 'noopener' },
        n.subject.title,
      ),
      h(
        'div',
        { class: 'meta' },
        num && h('span', { class: 'num' }, `#${num}`),
        h('span', { class: `reason r-${n.reason}` }, reasonLabel(n.reason)),
        info.author && h('span', { class: 'author' }, info.author),
      ),
    ),
    h('time', { datetime: n.updated_at, title: new Date(n.updated_at).toLocaleString() }, relTime(n.updated_at)),
    h(
      'div',
      { class: 'actions' },
      actionBtn('read', 'check', 'Mark read (r)', !n.unread),
      actionBtn('done', 'done', 'Done (e)'),
      actionBtn('mute', 'mute', 'Unsubscribe (m)'),
    ),
  );
}

function chipCounts(key) {
  const counts = new Map();
  for (const n of S.items.values()) {
    const v = key(n);
    counts.set(v, (counts.get(v) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1]);
}

function renderChips() {
  const box = $('#chips');
  if (!S.items.size) {
    box.replaceChildren();
    return;
  }
  const chip = (kind, value, text, count, on) =>
    h(
      'button',
      { type: 'button', class: `chip${on ? ' on' : ''}`, dataset: { chip: kind, value } },
      `${text} `,
      h('span', { class: 'dim' }, String(count)),
    );
  box.replaceChildren(
    h(
      'div',
      { class: 'chip-row' },
      h('span', { class: 'chip-label' }, 'Reason'),
      chipCounts((n) => n.reason).map(([r, c]) => chip('reason', r, reasonLabel(r), c, S.reasons.has(r))),
    ),
    h(
      'div',
      { class: 'chip-row' },
      h('span', { class: 'chip-label' }, 'Type'),
      chipCounts((n) => n.subject.type).map(([t, c]) => chip('type', t, typeLabel(t), c, S.types.has(t))),
      filtersActive() &&
        h('button', { type: 'button', class: 'chip clear', dataset: { chip: 'clear' } }, 'Clear filters'),
    ),
  );
}

function renderBulk() {
  const bar = $('#bulkbar');
  if (!S.items.size) {
    bar.replaceChildren();
    return;
  }
  const ids = visibleIds();
  const nSel = S.selected.size;
  const unreadVisible = ids.filter((id) => S.items.get(id)?.unread).length;
  const all = nSel > 0 && ids.every((id) => S.selected.has(id));
  const btn = (bulk, content, { ghost = false, disabled = false } = {}) =>
    h('button', { type: 'button', class: `btn${ghost ? ' ghost' : ''}`, dataset: { bulk }, disabled }, content);

  const actions = nSel
    ? [
        btn('read', label('check', 'Mark read')),
        btn('done', label('done', 'Done')),
        btn('mute', label('mute', 'Unsubscribe')),
        btn('clear', 'Clear selection', { ghost: true }),
      ]
    : [btn('all-read', label('check', `Mark all ${unreadVisible} read`), { disabled: !unreadVisible })];

  bar.replaceChildren(
    h(
      'label',
      { class: 'selall' },
      h('input', {
        type: 'checkbox',
        dataset: { bulk: 'select-all' },
        checked: all,
        indeterminate: nSel > 0 && !all,
      }),
      nSel ? ` ${nSel} selected` : ' Select all',
    ),
    ...actions,
    h('span', { class: 'spacer' }),
    btn('collapse-all', 'Collapse all', { ghost: true }),
    btn('expand-all', 'Expand all', { ghost: true }),
  );
}

function renderCount() {
  const unread = [...S.items.values()].filter((n) => n.unread).length;
  $('#count').textContent = S.items.size ? String(unread) : '';
  document.title = unread ? `(${unread}) Notifications` : 'Notifications';
}

// ---------------------------------------------------------------- focus

function rowEl(id) {
  return id ? list.querySelector(`.row[data-id="${CSS.escape(id)}"]`) : null;
}

function applyFocus() {
  list.querySelector('.row.focused')?.classList.remove('focused');
  rowEl(S.focusId)?.classList.add('focused');
}

function setFocus(id, scroll = true) {
  S.focusId = id;
  applyFocus();
  if (scroll) rowEl(id)?.scrollIntoView({ block: 'nearest' });
}

function moveFocus(delta) {
  if (!S.nav.length) return;
  const i = S.nav.indexOf(S.focusId);
  const next = i < 0 ? (delta > 0 ? 0 : S.nav.length - 1) : Math.max(0, Math.min(S.nav.length - 1, i + delta));
  setFocus(S.nav[next]);
}

function moveGroup(delta) {
  const withRows = S.view.filter((g) => shownItems(g).length);
  if (!withRows.length) return;
  const cur = groupOf(S.focusId);
  let i = withRows.indexOf(cur);
  i = i < 0 ? (delta > 0 ? 0 : withRows.length - 1) : Math.max(0, Math.min(withRows.length - 1, i + delta));
  setFocus(shownItems(withRows[i])[0].id);
  if (i === 0) window.scrollTo({ top: 0 });
}

/** The id focus should move to if `ids` disappear. */
function focusAfterRemoving(ids) {
  const gone = new Set(ids);
  if (!S.focusId || !gone.has(S.focusId)) return S.focusId;
  const i = S.nav.indexOf(S.focusId);
  return (
    S.nav.slice(i + 1).find((id) => !gone.has(id)) ??
    S.nav
      .slice(0, i)
      .reverse()
      .find((id) => !gone.has(id)) ??
    null
  );
}

// ---------------------------------------------------------------- actions

function targets() {
  if (S.selected.size) return [...S.selected];
  return S.focusId ? [S.focusId] : [];
}

/** Optimistically flip items to read, run `request`, revert on failure. */
async function optimisticRead(items, request, failMsg) {
  if (!items.length) return;
  for (const n of items) {
    n.unread = false;
    S.localRead.set(n.id, n.updated_at);
  }
  render();
  pushBadge();
  const failed = await request(items);
  if (failed.length) {
    for (const n of failed) {
      n.unread = true;
      S.localRead.delete(n.id);
    }
    render();
    pushBadge();
    toast(failMsg(failed), 'error');
  }
}

/** Runs one call for the whole batch; resolves to all items on failure, none on success. */
const batchCall = (fn) => async (items) => {
  try {
    await fn();
    return [];
  } catch (e) {
    console.warn(e);
    return items;
  }
};

function markRead(ids) {
  const items = ids.map((id) => S.items.get(id)).filter((n) => n?.unread);
  return optimisticRead(
    items,
    (xs) => runPool(xs, (n) => S.gh.markRead(n.id)),
    (f) => `Couldn't mark ${f.length} notification(s) read`,
  );
}

/**
 * Mark everything in a repo read. With no filters active this uses the single repo-level
 * endpoint (bounded by the newest timestamp we've seen, so nothing newer gets swallowed).
 */
function markGroupRead(repo) {
  const g = S.view.find((x) => x.repo === repo);
  if (!g) return;
  if (filtersActive() || S.truncated) return markRead(g.items.map((n) => n.id));
  return optimisticRead(
    g.items.filter((n) => n.unread),
    batchCall(() => S.gh.markRepoRead(repo, g.newest)),
    () => `Couldn't mark ${repo} read`,
  );
}

function markAllRead() {
  const ids = visibleIds();
  if (filtersActive() || S.truncated) return markRead(ids);
  const items = ids.map((id) => S.items.get(id)).filter((n) => n?.unread);
  const newest =
    items
      .map((n) => n.updated_at)
      .sort()
      .at(-1) ?? ''; // ISO strings sort chronologically
  return optimisticRead(
    items,
    batchCall(() => S.gh.markAllRead(newest)),
    () => "Couldn't mark all read",
  );
}

/** Optimistically remove rows, run `fn` per item, put failures back. */
async function removeWith(ids, fn, verb) {
  const items = ids.map((id) => S.items.get(id)).filter(Boolean);
  if (!items.length) return;
  const nextFocus = focusAfterRemoving(ids);
  for (const n of items) {
    S.items.delete(n.id);
    S.selected.delete(n.id);
  }
  S.focusId = nextFocus;
  render();
  pushBadge();
  const failed = await runPool(items, fn);
  if (failed.length) {
    for (const n of failed) S.items.set(n.id, n);
    render();
    pushBadge();
    toast(`Couldn't ${verb} ${failed.length} notification(s)`, 'error');
  }
}

const markDone = (ids) => removeWith(ids, (n) => S.gh.markDone(n.id), 'mark done');

async function unsubscribe(ids) {
  await removeWith(
    ids,
    async (n) => {
      await S.gh.unsubscribe(n.id);
      await S.gh.markDone(n.id);
    },
    'unsubscribe from',
  );
  toast(`Unsubscribed from ${ids.length} thread(s)`);
}

async function openItem(id, background) {
  const n = S.items.get(id);
  if (!n) return;
  await browser.tabs.create({ url: rowUrl(n), active: !background });
  onOpened(id);
}

function onOpened(id) {
  setFocus(id, false);
  if (S.settings.markReadOnOpen) markRead([id]);
}

function toggleSelect(id, range) {
  if (range && S.lastSelectId && S.nav.includes(S.lastSelectId)) {
    const a = S.nav.indexOf(S.lastSelectId);
    const b = S.nav.indexOf(id);
    const on = !S.selected.has(id);
    for (const x of S.nav.slice(Math.min(a, b), Math.max(a, b) + 1)) {
      if (on) S.selected.add(x);
      else S.selected.delete(x);
    }
  } else if (S.selected.has(id)) S.selected.delete(id);
  else S.selected.add(id);
  S.lastSelectId = id;
  render();
}

function selectGroup(repo) {
  const g = S.view.find((x) => x.repo === repo);
  if (!g) return;
  const all = g.items.every((n) => S.selected.has(n.id));
  for (const n of g.items) {
    if (all) S.selected.delete(n.id);
    else S.selected.add(n.id);
  }
  render();
}

function selectAllToggle() {
  const ids = visibleIds();
  const all = ids.length && ids.every((id) => S.selected.has(id));
  S.selected.clear();
  if (!all) for (const id of ids) S.selected.add(id);
  render();
}

function clearSelection() {
  S.selected.clear();
  render();
}

function toggleCollapse(repo) {
  if (S.collapsed.has(repo)) S.collapsed.delete(repo);
  else {
    S.collapsed.add(repo);
    const g = groupOf(S.focusId);
    if (g?.repo === repo) {
      const i = S.view.indexOf(g);
      const next = S.view.slice(i + 1).find((x) => shownItems(x).length);
      S.focusId = next ? shownItems(next)[0].id : null;
    }
  }
  render();
}

function toggleExpand(repo) {
  if (S.expanded.has(repo)) S.expanded.delete(repo);
  else S.expanded.add(repo);
  render();
}

function markGroupDone(repo) {
  const g = S.view.find((x) => x.repo === repo);
  if (g) markDone(g.items.map((n) => n.id));
}

// ---------------------------------------------------------------- events

list.addEventListener('click', (e) => {
  const t = e.target.closest('[data-act]');
  const row = e.target.closest('.row');
  const id = row?.dataset.id;
  const repo = e.target.closest('.group')?.dataset.repo;
  if (!t) {
    if (row && !e.target.closest('a')) setFocus(id, false);
    return;
  }
  switch (t.dataset.act) {
    case 'open':
      if (e.ctrlKey || e.metaKey || e.shiftKey) {
        onOpened(id); // browser handles modifier-click itself
      } else {
        e.preventDefault();
        openItem(id, S.settings.openInBackground);
      }
      break;
    case 'select':
      e.preventDefault();
      toggleSelect(id, e.shiftKey);
      break;
    case 'select-group':
      e.preventDefault();
      selectGroup(repo);
      break;
    case 'read':
      markRead([id]);
      break;
    case 'done':
      markDone([id]);
      break;
    case 'mute':
      unsubscribe([id]);
      break;
    case 'collapse':
      toggleCollapse(repo);
      break;
    case 'expand':
      toggleExpand(repo);
      break;
    case 'group-read':
      markGroupRead(repo);
      break;
    case 'group-done':
      markGroupDone(repo);
      break;
  }
});

// Middle-click on a title: browser opens it, we mark it read.
list.addEventListener('auxclick', (e) => {
  if (e.button !== 1) return;
  const a = e.target.closest('[data-act="open"]');
  if (a) onOpened(a.closest('.row').dataset.id);
});

$('#bulkbar').addEventListener('click', (e) => {
  const t = e.target.closest('[data-bulk]');
  if (!t) return;
  switch (t.dataset.bulk) {
    case 'select-all':
      e.preventDefault();
      selectAllToggle();
      break;
    case 'read':
      markRead([...S.selected]).then(clearSelection);
      break;
    case 'done':
      markDone([...S.selected]);
      break;
    case 'mute':
      unsubscribe([...S.selected]);
      break;
    case 'clear':
      clearSelection();
      break;
    case 'all-read':
      markAllRead();
      break;
    case 'collapse-all':
      for (const g of S.view) S.collapsed.add(g.repo);
      render();
      break;
    case 'expand-all':
      S.collapsed.clear();
      render();
      break;
  }
});

$('#chips').addEventListener('click', (e) => {
  const t = e.target.closest('[data-chip]');
  if (!t) return;
  const { chip, value } = t.dataset;
  if (chip === 'clear') {
    S.reasons.clear();
    S.types.clear();
    S.text = '';
    $('#filter').value = '';
  } else {
    const set = chip === 'reason' ? S.reasons : S.types;
    if (set.has(value)) set.delete(value);
    else set.add(value);
  }
  render();
});

$('#filter').addEventListener('input', (e) => {
  S.text = e.target.value.trim().toLowerCase();
  render();
});

$('#showRead').addEventListener('change', (e) => setSettings({ showRead: e.target.checked }));
$('#refresh').addEventListener('click', () => load({ full: true }));
$('#helpBtn').addEventListener('click', () => $('#help').showModal());

document.addEventListener('click', (e) => {
  if (e.target.closest('[data-open-options]')) {
    e.preventDefault();
    browser.runtime.openOptionsPage();
  }
});

const focusedGroup = (fn) => () => {
  const g = groupOf(S.focusId);
  if (g) fn(g.repo);
};

const KEYS = {
  j: () => moveFocus(1),
  k: () => moveFocus(-1),
  ArrowDown: () => moveFocus(1),
  ArrowUp: () => moveFocus(-1),
  J: () => moveGroup(1),
  K: () => moveGroup(-1),
  Enter: () => S.focusId && openItem(S.focusId, false),
  o: () => S.focusId && openItem(S.focusId, true),
  x: () => S.focusId && toggleSelect(S.focusId, false),
  '*': selectAllToggle,
  r: () => {
    if (S.selected.size) {
      markRead(targets()).then(clearSelection);
    } else {
      markRead(targets());
      moveFocus(1);
    }
  },
  R: focusedGroup(markGroupRead),
  e: () => markDone(targets()),
  E: focusedGroup(markGroupDone),
  m: () => {
    const ids = targets();
    if (ids.length) unsubscribe(ids);
  },
  z: focusedGroup(toggleCollapse),
  Z: () => {
    S.collapsed.clear();
    render();
  },
  '/': () => $('#filter').focus(),
  '.': () => load({ full: true }),
  '?': () => $('#help').showModal(),
  Escape: () => S.selected.size && clearSelection(),
};

document.addEventListener('keydown', (e) => {
  if (e.target instanceof Element && e.target.matches('input[type=search], input[type=text], textarea')) {
    if (e.key === 'Escape' || e.key === 'Enter') e.target.blur();
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey || $('#help').open) return;
  const fn = KEYS[e.key];
  if (fn) {
    e.preventDefault();
    fn();
  }
});

browser.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local') return;
  S.settings = await getSettings();
  if (changes.token) {
    setupClient();
    render();
    load({ full: true });
  } else if (changes.showRead) {
    $('#showRead').checked = S.settings.showRead;
    load({ full: true });
  } else render();
  if (changes.pollMinutes) schedulePoll();
});

// Toolbar button: focus this tab instead of opening another.
browser.runtime.onMessage.addListener((msg) => {
  if (msg?.type !== 'focus-inbox') return;
  return (async () => {
    const tab = await browser.tabs.getCurrent();
    await browser.tabs.update(tab.id, { active: true });
    await browser.windows.update(tab.windowId, { focused: true });
    load({ full: false });
    return true;
  })();
});

// Refresh when coming back to the tab after a while.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && Date.now() - S.lastFetch > 30_000) load({ full: false });
});

// Keep relative times fresh.
setInterval(() => {
  for (const t of list.querySelectorAll('time[datetime]')) t.textContent = relTime(t.getAttribute('datetime'));
}, 60_000);

// ---------------------------------------------------------------- misc ui

function setStatus(text) {
  $('#status').textContent = text;
}

function optionsLink(text) {
  return h('button', { type: 'button', class: 'link-btn', dataset: { openOptions: '' } }, text);
}

function showNotice(...parts) {
  const el = $('#notice');
  el.replaceChildren(...parts);
  el.hidden = false;
}

function hideNotice() {
  $('#notice').hidden = true;
}

function toast(msg, kind = 'info') {
  const el = h('div', { class: `toast ${kind}` }, msg);
  $('#toasts').append(el);
  setTimeout(() => el.remove(), kind === 'error' ? 8000 : 3000);
}

init();
