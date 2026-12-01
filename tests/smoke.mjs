// Headless smoke test of the BUILT inbox page (.output/firefox-mv3) against your real notifications.
// Read-only: GETs and GraphQL queries go to GitHub; every mutation (PATCH/PUT/DELETE) is intercepted,
// recorded and never sent. Usage: GITHUB_TOKEN=… node tests/smoke.mjs [--show-read]
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { GlobalRegistrator } from '@happy-dom/global-registrator';

const OUT = resolve(import.meta.dirname, '../.output/firefox-mv3');
const token = process.env.GITHUB_TOKEN;
if (!token) throw new Error('GITHUB_TOKEN is required');
// --read: mark-read workflow (add --show-read to include read items). Default: done workflow.
const showRead = process.argv.includes('--show-read');
const workflow = showRead || process.argv.includes('--read') ? 'read' : 'done';
const store = { token, workflow, showRead, repoCap: 3 };

const realFetch = globalThis.fetch;
GlobalRegistrator.register({ url: 'moz-extension://smoke/inbox.html' });
HTMLDialogElement.prototype.showModal ??= function () {
  this.open = true;
};
Element.prototype.scrollIntoView ??= () => {};

const mutations = [];
const badges = [];
globalThis.fetch = async (url, opts = {}) => {
  const method = opts.method ?? 'GET';
  if (method === 'GET' || String(url).endsWith('/graphql')) return realFetch(url, opts);
  mutations.push(`${method} ${String(url).replace('https://api.github.com', '')}${opts.body ? ` ${opts.body}` : ''}`);
  return new Response(null, { status: 205 });
};
const listeners = () => ({ addListener() {}, removeListener() {} });
globalThis.browser = {
  runtime: {
    id: 'smoke@test',
    getURL: (p) => p,
    sendMessage: async (m) => {
      if (m?.type === 'badge') badges.push(m.count);
    },
    onMessage: listeners(),
    openOptionsPage() {},
  },
  storage: {
    local: {
      get: async (keys) => {
        if (typeof keys === 'string') return keys in store ? { [keys]: store[keys] } : {};
        return { ...keys, ...store };
      },
      set: async (o) => {
        Object.assign(store, structuredClone(o));
      },
    },
    onChanged: listeners(),
  },
  tabs: {
    create: async (o) => {
      mutations.push(`TAB ${o.url} active=${o.active}`);
    },
  },
};

// Load the page script the same way inbox.html does.
const html = readFileSync(`${OUT}/inbox.html`, 'utf8');
const src = html.match(/<script[^>]+src="([^"]+)"/)[1];
await import(pathToFileURL(`${OUT}${src}`).href);

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 20_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await wait(100)) if (fn()) return true;
  return false;
};
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const press = async (key) => {
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
  await wait(20);
};
const click = async (el) => {
  el.click();
  await wait(20);
};
const step = (name, ok, extra = '') => {
  console.log(`${ok ? '✓' : '✗'} ${name}${extra ? `  (${extra})` : ''}`);
  assert.ok(ok, name);
};

await until(() => $('[data-row]'));
const enriched = await until(
  () => $$('[data-row] .text-open, [data-row] .text-merged, [data-row] .text-closed').length,
);

const rows = () => $$('[data-row]');
step('renders groups and rows', rows().length > 0, `${$$('section[data-repo]').length} repos, ${rows().length} rows`);
step('title shows unread count', /^\(\d+\) Notifications$|^Notifications$/.test(document.title), document.title);
step('enrichment colours state icons', enriched);
step('reason/type chips rendered', $$('.chip').length > 0, `${$$('.chip').length} chips`);

step('first row focused on open', $('[data-focused]') === rows()[0]);
await press('j');
step('j moves focus to the next row', rows().length < 2 || $('[data-focused]') === rows()[1]);
await press('k');

if (workflow === 'done') {
  step('done mode: no mark-read controls', !$('button[title^="Mark read"], button[title*="repo read"]'));
  const unreadBefore = $$('[data-row][data-unread]').length;
  await press('r');
  step('done mode: r does nothing', $$('[data-row][data-unread]').length === unreadBefore && !mutations.length);
}

const firstUnread = workflow === 'read' && $('[data-row][data-unread]');
if (firstUnread) {
  const id = firstUnread.dataset.row;
  await click(firstUnread.querySelector('button[title^="Mark read"]'));
  step('mark read flips row optimistically', !$(`[data-row="${id}"]`).hasAttribute('data-unread'));
  step(
    'mark read sent PATCH',
    mutations.some((m) => m === `PATCH /notifications/threads/${id}`),
  );
}

const moreBtn = $$('button').find((b) => /^Show \d+ more$/.test(b.textContent.trim()));
if (moreBtn) {
  const before = rows().length;
  await click(moreBtn);
  step('show more expands group', rows().length > before, `${before} -> ${rows().length}`);
}

await click($('.chip'));
step('chip filters rows', rows().length > 0 && !!$$('button').find((b) => b.textContent.trim() === 'Clear filters'));
await click($$('button').find((b) => b.textContent.trim() === 'Clear filters'));

const filter = $('input[type=search]');
filter.value = 'zzzz-no-such-thing';
filter.dispatchEvent(new Event('input', { bubbles: true }));
await wait(20);
step('text filter can empty the list', rows().length === 0 && /Nothing matches/.test(document.body.textContent));
filter.value = '';
filter.dispatchEvent(new Event('input', { bubbles: true }));
await wait(20);

const openedId = $('[data-focused]')?.dataset.row;
await press('o');
step(
  'o opens focused row in background tab',
  mutations.some((m) => m.startsWith('TAB ') && m.endsWith('active=false')),
);
{
  const row = rows()[0];
  const tabs = () => mutations.filter((m) => m.startsWith('TAB ')).length;
  let before = tabs();
  await click(row.querySelector('time'));
  step('clicking anywhere on a row opens it', tabs() === before + 1 && mutations.at(-1).endsWith('active=true'));
  before = tabs();
  row.querySelector('time').dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true }));
  await wait(20);
  step(
    'middle-clicking a row opens it in the background',
    tabs() === before + 1 && mutations.at(-1).endsWith('active=false'),
  );
  before = tabs();
  await click(row.querySelector('input[type=checkbox]'));
  await click(row.querySelector('input[type=checkbox]'));
  step('row checkbox does not open it', tabs() === before);
}
if (workflow === 'done' && openedId) {
  step('done mode: opened row stays listed', !!$(`[data-row="${openedId}"]`));
  step('done mode: opened row remembered', openedId in (store.opened ?? {}));
  step('done mode: opening sends no API call', !mutations.some((m) => /^(PATCH|PUT) /.test(m)));
}
for (let i = rows().length; i > 0; i--) await press('k');
await press('x');
await press('j');
await press('x');
// x on the first two rows (with one row, the second x just toggles it back off).
const want = rows().length >= 2 ? 2 : 0;
step('x selects rows', $$('[data-selected]').length === want, `${want} selected`);
if (!want) await press('x');
const pick = want || 1;
const n = rows().length;
await press('e');
step('e marks selection done (rows removed)', rows().length === n - pick && $$('[data-selected]').length === 0);
step('done sent DELETEs', mutations.filter((m) => m.startsWith('DELETE ')).length === pick);

const groupRead = $$('button[title^="Mark everything in this repo read"]').find((b) => !b.disabled);
if (groupRead) {
  await click(groupRead);
  step(
    'repo mark-read sent a request',
    mutations.some((m) => /^(PUT \/repos\/|PATCH )/.test(m)),
  );
}

if (!showRead) step('badge updates pushed', badges.length > 0, `last=${badges.at(-1)}`);

console.log('\nintercepted (not sent):');
for (const m of mutations) console.log(`  ${m}`);
process.exit(0);
