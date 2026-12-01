// Unit tests for the credentials database (src/lib/credential-store.ts): `just unit`.
//
// The source is imported as it is (Node strips the types), with fake-indexeddb standing in for the
// browser's IndexedDB: every test gets a database of its own from a fresh IDBFactory. The real
// IndexedDB is exercised by tests/firefox.mjs.
import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IDBFactory } from 'fake-indexeddb';
import { openCredentials, readCredentials, writeCredentials } from '../src/lib/credential-store.ts';

const oauth = {
  login: 'octocat',
  scopes: ['notifications'],
  accessToken: 'ghu_access',
  obtainedAt: 1,
  expiresAt: 2,
  refreshToken: 'ghr_refresh',
  refreshExpiresAt: 3,
};

test('an empty database holds no credentials', async () => {
  const db = await openCredentials(new IDBFactory());
  assert.deepEqual(await readCredentials(db), { token: '', oauth: null });
});

test('write() stores only the keys it is given', async () => {
  const db = await openCredentials(new IDBFactory());
  await writeCredentials(db, { token: 'ghp_pasted' });
  assert.deepEqual(await readCredentials(db), { token: 'ghp_pasted', oauth: null });
  await writeCredentials(db, { oauth });
  assert.deepEqual(await readCredentials(db), { token: 'ghp_pasted', oauth });
  await writeCredentials(db, { oauth: { ...oauth, accessToken: 'ghu_renewed' }, token: undefined });
  assert.deepEqual(await readCredentials(db), { token: 'ghp_pasted', oauth: { ...oauth, accessToken: 'ghu_renewed' } });
});

test('an empty value deletes the record: nothing of a removed credential is left', async () => {
  const db = await openCredentials(new IDBFactory());
  await writeCredentials(db, { token: 'ghp_pasted', oauth });
  await writeCredentials(db, { token: '', oauth: null });
  assert.deepEqual(await readCredentials(db), { token: '', oauth: null });
  const keys = await new Promise((resolve, reject) => {
    const req = db.transaction('auth').objectStore('auth').getAllKeys();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  assert.deepEqual(keys, []);
});

test('signing in replaces a pasted token in one write', async () => {
  const db = await openCredentials(new IDBFactory());
  await writeCredentials(db, { token: 'ghp_pasted' });
  await writeCredentials(db, { oauth, token: '' });
  assert.deepEqual(await readCredentials(db), { token: '', oauth });
});

test('every connection to the same database sees what another wrote', async () => {
  const factory = new IDBFactory();
  const [a, b] = [await openCredentials(factory), await openCredentials(factory)];
  await writeCredentials(a, { oauth });
  assert.deepEqual(await readCredentials(b), { token: '', oauth });
});

test('what is stored comes back as stored, whatever shape it has', async () => {
  const db = await openCredentials(new IDBFactory());
  // Not what the extension writes: checking it is the caller's job (activeCredential in auth.ts).
  await new Promise((resolve, reject) => {
    const tx = db.transaction('auth', 'readwrite');
    tx.objectStore('auth').put(42, 'token');
    tx.objectStore('auth').put('nonsense', 'oauth');
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
  assert.deepEqual(await readCredentials(db), { token: '', oauth: null });
});

test('without IndexedDB the database cannot be opened', async () => {
  const real = globalThis.indexedDB;
  delete globalThis.indexedDB;
  try {
    await assert.rejects(openCredentials(), /IndexedDB is not available/);
  } finally {
    globalThis.indexedDB = real;
  }
  const refusing = {
    open() {
      throw new DOMException(
        'A mutation operation was attempted on a database that did not allow mutations.',
        'InvalidStateError',
      );
    },
  };
  await assert.rejects(openCredentials(refusing), (e) => e.name === 'InvalidStateError');
});
