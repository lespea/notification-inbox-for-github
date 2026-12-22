#!/usr/bin/env node
// Set the release notes of a version already on AMO to its CHANGELOG.md section: for versions
// published before `just publish` sent them, or after fixing a section. Run through
// `fnox exec --only 'API_JWT_*'` (`just amo-notes`), so the AMO keys stay in this process's
// environment only.
// Usage: node scripts/amo-release-notes.mjs [version] [--dry-run]   (default: package.json's)
import { execFileSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const version = (
  args.find((a) => !a.startsWith('--')) ?? JSON.parse(readFileSync('package.json', 'utf8')).version
).replace(/^v/, '');

// The add-on's id, from the manifest settings in wxt.config.ts.
const guid = readFileSync('wxt.config.ts', 'utf8').match(/id: '(\{[0-9a-f-]+\})'/)?.[1];
if (!guid) throw new Error('no gecko id found in wxt.config.ts');

const notes = execFileSync('scripts/changelog-section.sh', [version, '--text'], {
  encoding: 'utf8',
}).trimEnd();
// A `v` prefix makes AMO look the version up by number, not id.
const url = `https://addons.mozilla.org/api/v5/addons/addon/${encodeURIComponent(guid)}/versions/v${version}/`;

console.log(`${version} release notes on AMO:\n\n${notes}\n`);
if (dryRun) process.exit(0);

const issuer = process.env.API_JWT_ISSUER;
const secret = process.env.API_JWT_SECRET;
if (!issuer || !secret) {
  console.error('API_JWT_ISSUER / API_JWT_SECRET not set (run via: just amo-notes)');
  process.exit(1);
}

// AMO's API takes an HS256 JWT signed with the API secret, valid for at most five minutes.
const b64 = (data) => Buffer.from(data).toString('base64url');
const now = Math.floor(Date.now() / 1000);
const unsigned = `${b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64(
  JSON.stringify({ iss: issuer, jti: randomUUID(), iat: now, exp: now + 60 }),
)}`;
const jwt = `${unsigned}.${createHmac('sha256', secret).update(unsigned).digest('base64url')}`;

const res = await fetch(url, {
  method: 'PATCH',
  headers: { Authorization: `JWT ${jwt}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ release_notes: { 'en-US': notes } }),
});
if (!res.ok) {
  console.error(`✗ AMO answered ${res.status}: ${await res.text()}`);
  process.exit(1);
}
const saved = (await res.json()).release_notes?.['en-US'];
console.log(saved === notes ? `→ AMO ${version} now has these release notes` : '→ AMO accepted them');
