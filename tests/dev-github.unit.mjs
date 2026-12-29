// The fake GitHub of `just dev-fake` (dev-github.mjs).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ARRIVAL_MS, createDevGitHub, FIRST_ARRIVAL_MS } from './dev-github.mjs';

const API = 'https://api.github.com';
const T0 = Date.parse('2026-01-01T12:00:00Z');
const list = (gh, at, page = 1) =>
  JSON.parse(gh.handle('GET', `${API}/notifications?per_page=50&page=${page}`, null, {}, at).body);

test('something new comes in with time, on a request for the list', () => {
  const gh = createDevGitHub({ began: T0 });
  const before = gh.fake.threads.length;
  list(gh, T0 + FIRST_ARRIVAL_MS - 1);
  assert.equal(gh.fake.threads.length, before);
  const at = T0 + FIRST_ARRIVAL_MS;
  assert.equal(list(gh, at)[0].updated_at, new Date(at).toISOString());
  assert.equal(gh.fake.threads.length, before + 1);
  list(gh, at, 2);
  assert.equal(gh.state().arrivals.length, 1);
  list(gh, at + 2 * ARRIVAL_MS); // the third is activity on a thread there is
  assert.equal(gh.fake.threads.length, before + 2);
  list(gh, at + 1000 * ARRIVAL_MS);
  assert.equal(gh.state().arrivals.length, 6, 'only a few at once');
});

test('stored and built again, it is the same', () => {
  const gh = createDevGitHub({ began: T0 });
  for (let n = 1; n <= 8; n++) list(gh, T0 + n * ARRIVAL_MS);
  const [a, b] = list(gh, T0 + 8 * ARRIVAL_MS);
  gh.handle('DELETE', `${API}/notifications/threads/${a.id}`, null, {});
  gh.handle('PATCH', `${API}/notifications/threads/${b.id}`, null, {});
  const stored = JSON.parse(JSON.stringify(gh.state()));
  const again = createDevGitHub(stored);
  const plain = (g) => g.fake.threads.map((t) => ({ ...t, done: t.done ?? false }));
  assert.deepEqual(plain(again), plain(gh));
  assert.deepEqual(again.fake.nodes, gh.fake.nodes);
  assert.deepEqual(again.fake.timelines, gh.fake.timelines);
  assert.deepEqual(createDevGitHub(again.state()).state(), again.state());
});
