// End-to-end test in a real (headless) Firefox, driven over WebDriver BiDi.
//
// Installs the BUILT extension (.output/firefox-mv3) as a temporary add-on in a throwaway profile,
// opens the inbox, exercises it, checks the inbox drawn in github.com/notifications (fixtures) and
// the about:addons settings, and saves screenshots to .output/screenshots/.
//
// Live (default): your token and real notifications. Mutating API calls are blocked twice: at the
// network layer every non-GET request to api.github.com except GraphQL queries is failed, and in the
// inbox page a guard on the messages that ask the background to send a request records the
// mutating ones instead of passing them on. The guard is verified before anything that could
// mutate is pressed.
// --fixtures[=scenario]: every API request (pages and background) is answered at the network layer by
// the fake GitHub in tests/fake-github.mjs, and the checks are exact. No token needed (CI). The fake
// also answers the two sign-in URLs, so these runs sign in with GitHub from the settings page too.
// Live runs never sign in: requests to the sign-in URLs are failed at the network layer.
// In every run, github.com's pages are stand-ins (tests/github-standin.mjs): no real github.com
// document is loaded. The inbox drawn in them is tested in fixtures runs only (it needs the
// stand-in to be signed in as the extension's account).
//
// Usage: [GITHUB_TOKEN=…] node tests/firefox.mjs [--fixtures[=no-discussions]] [--dark] [--read] [--keep]
//        FIREFOX=/path/to/firefox overrides the binary (default: firefox-developer-edition).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createFakeGitHub, expectedView } from './fake-github.mjs';
import { standIn, standInBody } from './github-standin.mjs';

const ROOT = resolve(import.meta.dirname, '..');
// --dev-build: test the `just dev` build, whose token must come from its own DEV_GITHUB_TOKEN seed.
const devBuild = process.argv.includes('--dev-build');
const OUT = join(ROOT, devBuild ? '.output/firefox-mv3-dev' : '.output/firefox-mv3');
const SHOTS = join(ROOT, '.output/screenshots');
const FIREFOX = process.env.FIREFOX ?? 'firefox-developer-edition';
const fixturesArg = process.argv.find((a) => a.startsWith('--fixtures'));
const scenario = fixturesArg?.split('=')[1] ?? 'default';
const fixtures = !!fixturesArg;
const token = fixtures ? 'fixture-token' : process.env.GITHUB_TOKEN;
if (!token) throw new Error('GITHUB_TOKEN is required (or pass --fixtures)');
const REPO_CAP = 5;
const fakeNow = Date.now();
const dark = process.argv.includes('--dark');
const keep = process.argv.includes('--keep');
const workflow = process.argv.includes('--read') ? 'read' : 'done';

const manifest = JSON.parse(readFileSync(join(OUT, 'manifest.json'), 'utf8'));
// The OAuth app's client ID, from the one place it is defined: the fake answers others with a 404.
const CLIENT_ID = /CLIENT_ID = '([^']+)'/.exec(readFileSync(join(ROOT, 'src/lib/oauth.ts'), 'utf8'))[1];
const EXT_ID = manifest.browser_specific_settings.gecko.id;
const UUID = '0b5e7a3c-1d2f-4e6a-9b8c-7d6e5f4a3b2c'; // fixed so moz-extension:// URLs are known
const BASE = `moz-extension://${UUID}`;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const step = (name, ok, extra = '') => {
  console.log(`${ok ? '✓' : '✗'} ${name}${extra ? `  (${extra})` : ''}`);
  assert.ok(ok, name);
};

// ---------------------------------------------------------------- launch Firefox

const port = await new Promise((res) => {
  const s = createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => res(port));
  });
});
const profile = mkdtempSync(join(tmpdir(), 'ghni-ff-'));
const prefs = {
  'extensions.webextensions.uuids': JSON.stringify({ [EXT_ID]: UUID }),
  'browser.shell.checkDefaultBrowser': false,
  'browser.startup.homepage_override.mstone': 'ignore',
  'datareporting.policy.dataSubmissionEnabled': false,
  'toolkit.telemetry.reportingpolicy.firstRun': false,
  'ui.systemUsesDarkTheme': dark ? 1 : 0,
  'layout.css.prefers-color-scheme.content-override': dark ? 0 : 1,
  // Fixtures: api.github.com resolves to this machine, so a request that some hook below missed
  // fails instead of reaching GitHub with the test token. (Answered requests never look it up.)
  ...(fixtures ? { 'network.dns.localDomains': 'api.github.com' } : {}),
};
writeFileSync(
  join(profile, 'user.js'),
  Object.entries(prefs)
    .map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`)
    .join('\n'),
);
const ff = spawn(
  FIREFOX,
  [
    '--headless',
    '--width=1280',
    '--height=900',
    '--no-remote',
    '--profile',
    profile,
    `--remote-debugging-port=${port}`,
  ],
  {
    stdio: ['ignore', 'ignore', 'pipe'],
    // Needed to script extension (moz-extension://) pages. Only affects this throwaway instance.
    env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' },
  },
);
let stderr = '';
ff.stderr.on('data', (d) => {
  stderr += d;
});
const cleanup = () => {
  ff.kill();
  if (!keep) rmSync(profile, { recursive: true, force: true });
};
process.on('exit', cleanup);

for (let i = 0; i < 100 && !stderr.includes('WebDriver BiDi listening'); i++) await wait(100);
assert.ok(stderr.includes('WebDriver BiDi listening'), `Firefox didn't start BiDi:\n${stderr}`);

// ---------------------------------------------------------------- BiDi client

const ws = new WebSocket(`ws://127.0.0.1:${port}/session`);
await new Promise((res, rej) => {
  ws.onopen = res;
  ws.onerror = rej;
});
let nextId = 0;
const pending = new Map();
const handlers = new Map();
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.type === 'event') handlers.get(msg.method)?.(msg.params);
  else {
    const p = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.type === 'error') p?.rej(new Error(`${msg.error}: ${msg.message}`));
    else p?.res(msg.result);
  }
};
const send = (method, params = {}) =>
  new Promise((res, rej) => {
    const id = ++nextId;
    pending.set(id, { res, rej: (e) => rej(new Error(`${method}: ${e.message}`)) });
    ws.send(JSON.stringify({ id, method, params }));
  });

await send('session.new', { capabilities: {} });

// Network level, for every API request, the two sign-in URLs and every github.com page:
//  - github.com pages: stand-ins (github-standin.mjs), in every run;
//  - live: let API reads through, fail anything that could change data, and every sign-in request;
//  - fixtures: answer everything from the fake GitHub (one shared state), so nothing reaches GitHub.
// Sign-in polls every second here (GitHub: 5 s).
//
// Two hooks, because BiDi's network interception only sees requests of the browsing contexts it
// knows (tabs and their frames). The extension's background page is none of those, and it sends
// all of the inbox's API requests and renews the sign-in. So requests BiDi does not see are caught
// in the parent process, by an observer installed below through BiDi's privileged ("chrome")
// scope, before the extension is installed. Both hooks answer through decide().
const netFake = fixtures ? createFakeGitHub({ now: fakeNow, scenario, clientId: CLIENT_ID, interval: 1 }) : null;
const LOGIN_URLS = ['https://github.com/login/device/code', 'https://github.com/login/oauth/access_token'];
const blocked = [];
/** The Authorization header of every API request, in order (fixtures). */
const apiAuth = [];
/** Milliseconds the fake takes to answer a token refresh (a test sets it to make contexts overlap). */
let refreshDelay = 0;
/** Fail the inbox's list requests at the network layer, as Firefox does offline (a test sets it). */
let failLists = false;
/** GET /user requests (fixtures): the history asks whose a pasted token is; a sign-in never needs to. */
let userLookups = 0;
/** Requests answered (or passed or failed) by each hook: `page` through BiDi, `background` in the parent process. */
const hooked = { page: 0, background: 0 };
/** github.com documents asked for (method, path and query), all answered by stand-ins (github-standin.mjs). */
const githubDocs = [];
/** Who the stand-ins say is signed in, and GitHub's theme setting in them (a test changes these). */
const standInAs = { login: 'octocat', colorMode: 'auto' };

/**
 * What the network layer does with one request: answer it (`{ status, headers, body }`), let it
 * through ('continue', live reads only) or fail it as Firefox does offline ('fail'). `headers`
 * are the request's, as an object.
 */
async function decide({ method, url, headers, body }) {
  // Every other github.com request is a page (or its favicon): a stand-in answers, in every run.
  if (new URL(url).hostname === 'github.com' && !LOGIN_URLS.includes(url)) {
    githubDocs.push(`${method} ${new URL(url).pathname}${new URL(url).search}`);
    return standIn(url, standInAs);
  }
  if (netFake) {
    if (failLists && method === 'GET' && new URL(url).pathname === '/notifications') return 'fail';
    if (method === 'GET' && url === 'https://api.github.com/user') userLookups++;
    if (url.startsWith('https://api.github.com/')) {
      apiAuth.push(Object.entries(headers).find(([k]) => k.toLowerCase() === 'authorization')?.[1] ?? '');
    }
    const r = netFake.handle(method, url, body, headers);
    if (refreshDelay && /grant_type=refresh_token/.test(body ?? '')) await wait(refreshDelay);
    return r;
  }
  const safe =
    url.startsWith('https://api.github.com/') && (method === 'GET' || (method === 'POST' && url.endsWith('/graphql')));
  if (safe) return 'continue';
  blocked.push(`${method} ${url}`);
  return 'fail';
}

// The page hook: BiDi's interception.
await send('session.subscribe', { events: ['network.beforeRequestSent'] });
// Request bodies (GraphQL queries) are only readable through a data collector.
if (netFake) await send('network.addDataCollector', { dataTypes: ['request'], maxEncodedDataSize: 1_000_000 });
await send('network.addIntercept', {
  phases: ['beforeRequestSent'],
  urlPatterns: [
    { type: 'pattern', protocol: 'https', hostname: 'api.github.com' },
    // The two login URLs, and every github.com page (stand-ins: no real github.com document loads).
    { type: 'pattern', protocol: 'https', hostname: 'github.com' },
  ],
});
const requestBody = async (id) => {
  const { bytes } = await send('network.getData', { dataType: 'request', request: id });
  return bytes.type === 'base64' ? Buffer.from(bytes.value, 'base64').toString('utf8') : bytes.value;
};
handlers.set('network.beforeRequestSent', async ({ request, isBlocked }) => {
  if (!isBlocked) return;
  hooked.page++;
  // A body-less PATCH/DELETE has no request data to collect.
  const body = netFake && request.method !== 'GET' ? await requestBody(request.request).catch(() => null) : null;
  const headers = Object.fromEntries(request.headers.map((h) => [h.name, h.value?.value ?? '']));
  const r = await decide({ method: request.method, url: request.url, headers, body });
  if (r === 'continue') await send('network.continueRequest', { request: request.request });
  else if (r === 'fail') await send('network.failRequest', { request: request.request });
  else {
    await send('network.provideResponse', {
      request: request.request,
      statusCode: r.status,
      reasonPhrase: r.status < 300 ? 'OK' : 'Error',
      headers: Object.entries(r.headers).map(([name, value]) => ({ name, value: { type: 'string', value } })),
      ...(r.body == null ? {} : { body: { type: 'string', value: r.body } }),
    });
  }
});

// The background hook: an observer in the parent process (system privileges, which this throwaway
// Firefox allows through MOZ_REMOTE_ALLOW_SYSTEM_ACCESS). It takes the requests to the same URLs
// whose browsing context BiDi doesn't know (it asks BiDi's own registry, so the two hooks never
// both take one), holds each before it connects, and hands it to decide() over a BiDi channel; the
// answer replaces the response the way BiDi's provideResponse does, so nothing goes out.
const chromeContext = (await send('browsingContext.getTree', { 'moz:scope': 'chrome' })).contexts[0]?.context;
assert.ok(chromeContext, 'no privileged (chrome) browsing context: is MOZ_REMOTE_ALLOW_SYSTEM_ACCESS set?');
const inChrome = (fn, args = []) =>
  send('script.callFunction', {
    target: { context: chromeContext },
    functionDeclaration: fn,
    arguments: args,
    awaitPromise: false,
  });
await send('session.subscribe', { events: ['script.message'] });
handlers.set('script.message', async ({ channel, data }) => {
  if (channel !== 'ghni-net') return;
  const { id, method, url, headers, body } = JSON.parse(data.value);
  hooked.background++;
  const r = await decide({ method, url, headers, body });
  const value = r === 'continue' || r === 'fail' ? { action: r } : { action: 'answer', ...r };
  await inChrome('(id, r) => window.__ghniNet.settle(id, JSON.parse(r))', [
    { type: 'number', value: id },
    { type: 'string', value: JSON.stringify(value) },
  ]);
});
const installed = await inChrome(
  `(emit, loginUrls) => {
    const { NetworkHelper } = ChromeUtils.importESModule('resource://devtools/shared/network-observer/NetworkHelper.sys.mjs');
    const { NavigableManager } = ChromeUtils.importESModule('chrome://remote/content/shared/NavigableManager.sys.mjs');
    const held = new Map();
    let next = 0;
    const settle = (id, r) => {
      const channel = held.get(id);
      held.delete(id);
      if (!channel) return;
      if (r.action === 'fail') {
        // As BiDi's failRequest does it: fetch() rejects as it does offline.
        channel.resume();
        channel.cancel(Cr.NS_ERROR_ABORT);
        return;
      }
      if (r.action === 'answer') {
        const res = Cc['@mozilla.org/network/replaced-http-response;1'].createInstance(Ci.nsIReplacedHttpResponse);
        res.responseStatus = r.status;
        res.responseStatusText = r.status < 300 ? 'OK' : 'Error';
        for (const [name, value] of Object.entries(r.headers ?? {})) res.setResponseHeader(name, String(value), true);
        res.responseBody = r.body ?? '';
        channel.QueryInterface(Ci.nsIHttpChannelInternal).setResponseOverride(res);
      }
      channel.resume();
    };
    const observe = (subject) => {
      const channel = subject.QueryInterface(Ci.nsIHttpChannel);
      const url = channel.URI.spec;
      if (!url.startsWith('https://api.github.com/') && !loginUrls.includes(url)) return;
      const context = BrowsingContext.get(channel.loadInfo.browsingContextID);
      if (NavigableManager.getBrowsingContextById(NavigableManager.getIdForBrowsingContext(context))) return;
      const headers = {};
      channel.visitRequestHeaders({ visitHeader: (name, value) => (headers[name] = value) });
      const body = NetworkHelper.readPostDataFromRequest(channel, 'UTF-8')?.data ?? null;
      const id = ++next;
      held.set(id, channel);
      channel.suspend();
      emit(JSON.stringify({ id, method: channel.requestMethod, url, headers, body }));
    };
    Services.obs.addObserver(observe, 'http-on-before-connect');
    window.__ghniNet = { settle };
    return true;
  }`,
  [
    { type: 'channel', value: { channel: 'ghni-net' } },
    { type: 'array', value: LOGIN_URLS.map((value) => ({ type: 'string', value })) },
  ],
);
assert.equal(installed.result?.value, true, `the background hook did not install: ${JSON.stringify(installed)}`);

const { extension } = await send('webExtension.install', { extensionData: { type: 'path', path: OUT } });
step('extension installs as a temporary add-on', extension === EXT_ID, extension);

// BiDi may not navigate a tab to moz-extension:// directly. The background script opens the
// options page on first install (no token yet), so attach to that tab and move between extension
// pages with same-origin navigations from inside it.
const allContexts = async () => (await send('browsingContext.getTree')).contexts;
// A dev build already has a (seeded) token, so it opens the inbox instead.
const entry = devBuild ? 'inbox.html' : 'options.html';
let ctx = null;
for (let i = 0; i < 75 && !ctx; i++, await wait(200)) {
  ctx = (await allContexts()).find((c) => c.url.startsWith(`${BASE}/${entry}`))?.context ?? null;
}
assert.ok(ctx, `${entry} did not open on install`);

const urlOf = async () => (await send('browsingContext.getTree', { root: ctx })).contexts[0].url;
const navigate = (url) => send('browsingContext.navigate', { context: ctx, url, wait: 'complete' });
const evaluateIn = async (context, expression) => {
  const r = await send('script.evaluate', { target: { context }, expression, awaitPromise: true });
  if (r.type === 'exception') throw new Error(`${expression}\n→ ${r.exceptionDetails.text}`);
  return r.result.value;
};
const evaluate = (expression) => evaluateIn(ctx, expression);
/** Navigate within the extension origin (allowed, unlike BiDi navigation to moz-extension://). */
const goExt = async (page) => {
  await evaluate(`(location.href = ${JSON.stringify(page)}, true)`);
  for (let i = 0; i < 50; i++, await wait(100)) {
    try {
      if ((await urlOf()) === `${BASE}/${page}` && (await evaluate('document.readyState')) === 'complete') return;
    } catch {}
  }
  throw new Error(`navigation to ${page} timed out`);
};
const until = async (expr, ms = 30_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await wait(200)) if (await evaluate(expr)) return true;
  return false;
};
const NAMED_KEYS = { Escape: '', Enter: '', Backspace: '\uE003' }; // WebDriver key codes
const SHIFT = '\uE008';
/** A capital letter is typed with Shift held, as on a keyboard: the inbox reads a letter's case from Shift. */
const key = (name) => keyIn(ctx, name);
const keyIn = async (context, name) => {
  const value = NAMED_KEYS[name] ?? name;
  const press = [
    { type: 'keyDown', value },
    { type: 'keyUp', value },
  ];
  const shift = /^[A-Z]$/.test(name);
  await send('input.performActions', {
    context,
    actions: [
      {
        type: 'key',
        id: 'kbd',
        actions: shift ? [{ type: 'keyDown', value: SHIFT }, ...press, { type: 'keyUp', value: SHIFT }] : press,
      },
    ],
  });
  await wait(100);
};
const screenshot = async (name) => {
  const { data } = await send('browsingContext.captureScreenshot', { context: ctx, origin: 'document' });
  mkdirSync(SHOTS, { recursive: true });
  const file = join(SHOTS, `${name}${dark ? '-dark' : ''}.png`);
  writeFileSync(file, Buffer.from(data, 'base64'));
  return file;
};

// ---------------------------------------------------------------- options page + token

step(
  'host permissions granted',
  await evaluate(`browser.permissions.contains({ origins: ['https://api.github.com/*', 'https://github.com/*'] })`),
);
// The credentials are not in storage but in an IndexedDB database of the extension's origin
// (src/lib/credential-store.ts). These read and change it from an extension page the way the
// extension's own contexts do: the same database, and the storage.session note that tells the
// other contexts of a change.
const CREDENTIALS_DB = `new Promise((res, rej) => {
  const req = indexedDB.open('credentials', 1);
  req.onupgradeneeded = () => req.result.createObjectStore('auth');
  req.onsuccess = () => res(req.result);
  req.onerror = () => rej(req.error);
})`;
/** The stored `token` or `oauth`; null if there is none. */
const stored = async (name) =>
  JSON.parse(
    await evaluate(`(async () => {
      const db = await ${CREDENTIALS_DB};
      try {
        return await new Promise((res, rej) => {
          const get = db.transaction('auth').objectStore('auth').get(${JSON.stringify(name)});
          get.onsuccess = () => res(JSON.stringify(get.result ?? null));
          get.onerror = () => rej(get.error);
        });
      } finally {
        db.close();
      }
    })()`),
  );
/** Store the given keys ('' or null deletes one), as another extension context would. */
const setStored = (patch) =>
  evaluate(`(async () => {
    const db = await ${CREDENTIALS_DB};
    await new Promise((res, rej) => {
      const tx = db.transaction('auth', 'readwrite');
      for (const [key, value] of Object.entries(${JSON.stringify(patch)})) {
        if (value) tx.objectStore('auth').put(value, key);
        else tx.objectStore('auth').delete(key);
      }
      tx.oncomplete = res;
      tx.onerror = () => rej(tx.error);
    });
    db.close();
    await browser.storage.session.set({ credentialsChanged: String(Math.random()) });
    return true;
  })()`);
/** Whether any of `secrets` appears anywhere in storage.local, which github.com's content script can read. */
const inLocalStorage = (secrets) =>
  evaluate(
    `browser.storage.local.get(null).then((all) => { const text = JSON.stringify(all); return ${JSON.stringify(secrets.filter(Boolean))}.some((s) => text.includes(s)); })`,
  );

await evaluate(
  `browser.storage.local.set({ repoCap: ${REPO_CAP}, workflow: ${JSON.stringify(workflow)}, opened: {} })`,
);
if (!devBuild) await setStored({ token });
await wait(300);
await goExt('options.html');
await until(`document.body.textContent.includes('Authenticated as')`, 15_000);
step(
  devBuild ? 'dev build seeded the token; options page validates it' : 'options page validates the token',
  await evaluate(`document.body.textContent.includes('Authenticated as')`),
);
if (fixtures) {
  step(
    'options page shows the (fake) user and scopes',
    await evaluate(`document.body.textContent.includes('Authenticated as octocat (scopes: notifications, repo)')`),
  );
  step(
    '...and warns that the token has no expiration date (GitHub reports none for it)',
    await evaluate(
      `[...document.querySelectorAll('[data-token-never-expires] a')].some((a) => a.href === 'https://github.com/settings/tokens')`,
    ),
  );
}
/** The history database's records as JSON, read in the page; [] if nothing has created it yet. */
const historyRecords = async () =>
  JSON.parse(
    await evaluate(`new Promise((resolve) => {
      const req = indexedDB.open('history');
      req.onupgradeneeded = () => req.transaction.abort(); // didn't exist: don't create it here
      req.onerror = () => resolve('[]');
      req.onsuccess = () => {
        const db = req.result;
        const all = db.transaction('threads').objectStore('threads').getAll();
        all.onsuccess = () => {
          db.close();
          resolve(JSON.stringify(all.result));
        };
      };
    })`),
  );
const historySection = `document.querySelector('[data-history-settings]')`;
step(
  'options page: history section right after the account and token sections, on by default, says what is stored where',
  await until(
    `(() => {
      const sec = ${historySection};
      const box = sec?.querySelector('input[type=checkbox]');
      const days = sec?.querySelector('input[type=number]');
      const pat = sec?.previousElementSibling;
      return !!sec && pat?.matches('details[data-pat]') &&
        pat.previousElementSibling?.matches('[data-sign-in]') &&
        pat.previousElementSibling.querySelector('h2')?.textContent === 'GitHub account' &&
        box.checked && days.value === '365' &&
        /private repositories/.test(sec.textContent) && /never sent anywhere/.test(sec.textContent) &&
        /Nothing stored/.test(sec.textContent);
    })()`,
    5000,
  ),
);
// The stored token must never be echoed back into the page: empty input, masked hint only.
const storedToken = async () => (await stored('token')) ?? '';
const savedToken = await storedToken();
step(
  'the token is kept out of storage.local, where the github.com content script could read it',
  savedToken !== '' && !(await inLocalStorage([savedToken])),
);
step(
  'options page does not put the stored token back into the page',
  await evaluate(`(() => {
    const input = document.querySelector('input[type="password"]');
    const hint = document.querySelector('[data-token-hint]');
    const token = ${JSON.stringify(savedToken)};
    return token !== '' && input.value === '' && !!hint && !document.documentElement.outerHTML.includes(token);
  })()`),
);
const clickButton = (label) =>
  evaluate(
    `([...document.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(label)}).click(), true)`,
  );
await clickButton('Save & test');
await wait(300);
await until(`document.body.textContent.includes('Authenticated as')`, 15_000);
step(
  'Save & test with an empty input keeps (and re-tests) the stored token',
  (await storedToken()) === savedToken && (await evaluate(`document.body.textContent.includes('Authenticated as')`)),
);
// The background takes badge updates from the extension's own pages only (this is one; the inbox
// sends them) and ignores counts that aren't non-negative integers. Retried, since a background
// poll may set the badge in between.
step(
  'background accepts a badge count from an extension page',
  await until(
    `(async () => {
      await browser.runtime.sendMessage({ type: 'badge', count: 42 });
      return (await browser.action.getBadgeText({})) === '42';
    })()`,
    5000,
  ),
);
const badBadges = JSON.parse(
  await evaluate(`(async () => {
    const seen = [];
    for (const count of [-5, 1.5, '7x']) {
      await browser.runtime.sendMessage({ type: 'badge', count });
      seen.push(await browser.action.getBadgeText({}));
    }
    return JSON.stringify(seen);
  })()`),
);
step(
  'background ignores malformed badge counts',
  !badBadges.some((t) => ['-5', '1.5', '7x'].includes(t)),
  badBadges.join(', '),
);
console.log(`  screenshot: ${await screenshot('options')}`);
// One thread in the history (the settings page has created the database by now), so removing the
// token, which signs out of everything, has some to mention.
await evaluate(`new Promise((resolve, reject) => {
  const req = indexedDB.open('history');
  req.onerror = () => reject(req.error);
  req.onsuccess = () => {
    const db = req.result;
    const tx = db.transaction('threads', 'readwrite');
    tx.objectStore('threads').put({
      account: 'octocat', id: 'seeded', repo: 'acme/secret', title: 'Private plans', type: 'Issue', number: 1,
      reason: 'mention', url: 'https://github.com/acme/secret/issues/1', updatedAt: new Date().toISOString(),
      firstSeen: Date.now(), lastSeen: Date.now(),
    });
    tx.oncomplete = () => (db.close(), resolve(true));
    tx.onerror = () => reject(tx.error);
  };
})`);
await clickButton('Remove token');
step(
  'Remove token clears the token, the hint and the status',
  (await until(
    `!document.querySelector('[data-token-hint]') && !document.body.textContent.includes('Authenticated as')`,
    5000,
  )) && (await storedToken()) === '',
);
const tokenNotice = `document.querySelector('[data-pat] [data-leftover-history]')`;
step(
  '...and, signed out of everything now, says the history is still stored',
  await until(
    `!!${tokenNotice}?.querySelector('[data-signed-out-history]')?.textContent.includes('1 thread(s)')`,
    5000,
  ),
);
const clickInTokenNotice = (label) =>
  evaluate(
    `([...${tokenNotice}.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(label)}).click(), true)`,
  );
await clickInTokenNotice('Delete the history');
await until(`!!${tokenNotice}.querySelector('[data-signed-out-confirm]')`, 3000);
await clickInTokenNotice('Delete');
step(
  '...deletes it from there, and the history section below shows it',
  (await until(`${tokenNotice}.textContent.includes('was deleted')`, 5000)) &&
    (await until(`${historySection}.textContent.includes('Nothing stored')`, 5000)) &&
    (await historyRecords()).length === 0,
);
// Put it back for the rest of the run: a credential again, so the notice goes.
await setStored({ token: savedToken });
step('...and the notice goes once a credential is back', await until(`!${tokenNotice}`, 5000));
await wait(300);

// ---------------------------------------------------------------- inbox

// Done workflow, fixtures: a read thread that was opened from the inbox under the old storage layout
// (one `opened` map; the settings seed above wrote an empty one). The inbox converts the map when it
// loads, and lists the thread only because of that entry.
const legacyOpened =
  netFake && workflow === 'done' ? netFake.threads.find((t) => t.subject.title === 'Support ARM64') : null;
if (legacyOpened) await evaluate(`browser.storage.local.set({ opened: { ${legacyOpened.id}: Date.now() } })`);
const openedKeys = async () =>
  JSON.parse(
    await evaluate(
      `browser.storage.local.get(null).then((all) => JSON.stringify(Object.keys(all).filter((k) => k.startsWith('opened')).sort()))`,
    ),
  );

await goExt('inbox.html');
// In-page guard (second layer): record mutating API calls instead of sending them. The inbox has no
// token: it asks the background to send each request with a runtime message (src/lib/api-relay.ts),
// so that is where the guard sits. Live, a mutating one is answered here, as GitHub answers a
// mark-read (205), and never reaches the background. With fixtures it is recorded and then passed
// on, so what the inbox does round-trips through the background to the fake GitHub.
const mutationGuard = `(() => {
  const real = browser.runtime.sendMessage.bind(browser.runtime);
  window.__mutations = [];
  browser.runtime.sendMessage = (message) => {
    if (message?.type !== 'github-api') return real(message);
    const path = String(message.path).replace('https://api.github.com', '');
    if (message.method === 'GET' || path.split('?')[0] === '/graphql') return real(message);
    window.__mutations.push(message.method + ' ' + path + (message.body === undefined ? '' : ' ' + JSON.stringify(message.body)));
    return ${fixtures} ? real(message) : Promise.resolve({ ok: true, status: 205, statusText: 'Reset Content', headers: [], body: '' });
  };
  return true;
})()`;
await evaluate(mutationGuard);
// Refused by the background (no such route) when passed on with fixtures; never sent either way.
await evaluate(
  `browser.runtime.sendMessage({ type: 'github-api', account: '', method: 'PATCH', path: '/guard-check' }).then(() => true)`,
);
step('mutation guard active before interacting', await evaluate(`window.__mutations.includes('PATCH /guard-check')`));

step('rows render', await until(`document.querySelectorAll('[data-row]').length > 0`));
await until(
  `document.querySelector('[data-row] .text-open, [data-row] .text-merged, [data-row] .text-closed')`,
  15_000,
);
const stats = await evaluate(`JSON.stringify({
  repos: document.querySelectorAll('section[data-repo]').length,
  rows: document.querySelectorAll('[data-row]').length,
  unread: document.querySelectorAll('[data-row][data-unread]').length,
  icons: document.querySelectorAll('[data-row] svg').length,
  title: document.title,
  bodyBg: getComputedStyle(document.body).backgroundColor,
})`);
const s = JSON.parse(stats);
if (fixtures) {
  // The opened thread is read but listed: for the expected view, as if it were unread.
  const listed = createFakeGitHub({ now: fakeNow, scenario }).threads.map((t) =>
    t.id === legacyOpened?.id ? { ...t, unread: true } : t,
  );
  const exp = expectedView(listed, { cap: REPO_CAP, workflow });
  step(
    `fixtures (${scenario}): exact repos, rows and count`,
    s.repos === exp.repos && s.rows === exp.rows && s.title === `(${exp.count}) Notifications`,
    `${s.repos}/${exp.repos} repos, ${s.rows}/${exp.rows} rows, title ${s.title}`,
  );
  step(
    'state icons coloured from GraphQL',
    await evaluate(
      `[...document.querySelectorAll('[data-row]')].find((r) => r.textContent.includes('Bump tokio'))?.querySelector('.text-merged') != null`,
    ),
  );
} else {
  step('inbox shows notifications', s.rows > 0, `${s.repos} repos, ${s.rows} rows, ${s.unread} unread`);
}
{
  const keys = await openedKeys();
  const want = legacyOpened ? [`opened:${legacyOpened.id}`] : [];
  step('legacy opened map converted to per-thread keys', keys.join() === want.join(), keys.join(' ') || 'none');
}
if (legacyOpened) {
  step(
    'thread from the legacy map is listed, as read',
    await evaluate(`!!document.querySelector('[data-row="${legacyOpened.id}"]:not([data-unread])')`),
  );
}
step('octicons render', s.icons >= s.rows);
step('tailwind theme applied', s.bodyBg !== 'rgba(0, 0, 0, 0)', s.bodyBg);
const layout = JSON.parse(
  await evaluate(`JSON.stringify({
    font: getComputedStyle(document.body).fontSize,
    // Exact, not offsetHeight (rounded): the inbox measures the header's border box.
    header: document.querySelector('body > div header, header').getBoundingClientRect().height,
    barTop: getComputedStyle(document.querySelector('.sticky.z-\\\\[9\\\\]') ?? document.body).top,
  })`),
);
step('larger base text', layout.font === '15px', layout.font);
step(
  'select-all bar sticks right below the header',
  Math.abs(Number.parseFloat(layout.barTop) - layout.header) < 0.01,
  `${layout.barTop} vs ${layout.header}px`,
);
console.log(`  screenshot: ${await screenshot('inbox')}`);

step(
  'first row focused on open',
  await evaluate(`document.querySelector('[data-row][data-focused]') === document.querySelector('[data-row]')`),
);
await key('j');
await key('k');
const focusedId = await evaluate(`document.querySelector('[data-row][data-focused]')?.dataset.row`);
await key('?');
step('? opens shortcut help', await evaluate(`!!document.querySelector('dialog[open]')`));
console.log(`  screenshot: ${await screenshot('help')}`);
// A click on the dialog itself changes nothing; one outside it (on the backdrop) closes it.
const clickAt = (x, y) =>
  send('input.performActions', {
    context: ctx,
    actions: [
      {
        type: 'pointer',
        id: 'mouse',
        parameters: { pointerType: 'mouse' },
        actions: [
          { type: 'pointerMove', x: Math.round(x), y: Math.round(y) },
          { type: 'pointerDown', button: 0 },
          { type: 'pointerUp', button: 0 },
        ],
      },
    ],
  });
const helpBox = JSON.parse(
  await evaluate(`JSON.stringify(document.querySelector('dialog[open]').getBoundingClientRect())`),
);
await clickAt(helpBox.left + 8, helpBox.top + 8); // its padding
await clickAt(helpBox.left + helpBox.width / 2, helpBox.top + helpBox.height / 2);
step('a click inside the shortcut help leaves it open', await evaluate(`!!document.querySelector('dialog[open]')`));
await clickAt(Math.max(2, helpBox.left / 2), helpBox.top + helpBox.height / 2);
step('a click outside it closes it', await until(`!document.querySelector('dialog[open]')`, 3000));
await key('?');
step('(open again for Escape)', await until(`!!document.querySelector('dialog[open]')`, 3000));
await key('Escape');
// A button with the keyboard focus keeps Enter for itself (it must not open the focused
// notification instead); the single-key shortcuts go on working.
await evaluate(`(document.querySelector('button[title="Keyboard shortcuts"]').focus(), true)`);
await key('Enter');
step('Enter on a focused button activates it', await evaluate(`!!document.querySelector('dialog[open]')`));
await key('Escape');
await key('j');
step(
  'other shortcuts still work while a button has focus',
  await evaluate(
    `document.activeElement?.tagName === 'BUTTON' && document.querySelector('[data-row][data-focused]') === document.querySelectorAll('[data-row]')[1]`,
  ),
);
await key('k');
await evaluate(`(document.activeElement.blur(), true)`);

// The inbox opens tabs through the background (it may be drawn where there is no tabs API): the
// settings page from its header, in the inbox's window; anything but github.com is refused.
const tabUrls = async () =>
  JSON.parse(await evaluate(`browser.tabs.query({}).then((t) => JSON.stringify(t.map((x) => x.url)))`));
{
  const before = await tabUrls();
  await evaluate(
    `([...document.querySelectorAll('header button')].find((b) => b.textContent === 'Settings').click(), true)`,
  );
  let opened = [];
  for (let i = 0; i < 50 && !opened.length; i++, await wait(100)) {
    opened = (await tabUrls())
      .filter((u) => u === `${BASE}/options.html`)
      .slice(before.filter((u) => u === `${BASE}/options.html`).length);
  }
  step('Settings opens the settings page in a new tab (the background opens it)', opened.length === 1);
  await evaluate(
    `browser.tabs.query({ url: ${JSON.stringify(`${BASE}/options.html`)} }).then((t) => browser.tabs.remove(t.map((x) => x.id))).then(() => true)`,
  );
  const refused = await evaluate(
    `browser.runtime.sendMessage({ type: 'open-tab', url: 'https://evil.example/', active: false }).then(() => 'opened', (e) => e.message)`,
  );
  await wait(300);
  step(
    '...and refuses to open anything but github.com',
    /Refused by the extension/.test(refused) && (await tabUrls()).length === before.length,
    refused,
  );
}

// The peek in a real browser: under the focused row, with label colours set through the CSSOM (the
// pages' Content-Security-Policy allows no inline style attributes).
const peekReady = `document.querySelector('[data-peek]')?.dataset.peekStatus === 'ready'`;
await key('p');
step('p opens the peek', await until(peekReady, 15_000));
if (fixtures) {
  const peek = JSON.parse(
    await evaluate(`JSON.stringify((() => {
      const peek = document.querySelector('[data-peek]');
      const row = peek.closest('[data-row]');
      const dot = peek.querySelector('[data-peek-label] > span');
      return {
        focused: row === document.querySelector('[data-row][data-focused]'),
        text: peek.querySelector('[data-peek-text]')?.textContent ?? '',
        dot: dot ? getComputedStyle(dot).backgroundColor : '',
        below: peek.getBoundingClientRect().top >= row.querySelector('a').getBoundingClientRect().bottom,
        inView: peek.getBoundingClientRect().bottom <= innerHeight,
      };
    })())`),
  );
  step(
    'peek: the latest comment, under the focused row and in view',
    peek.focused && peek.below && peek.inView && peek.text.includes('I can reproduce'),
    JSON.stringify(peek),
  );
  step('peek: a label has its colour (no inline style attribute needed)', peek.dot === 'rgb(215, 58, 74)', peek.dot);
  console.log(`  screenshot: ${await screenshot('peek')}`);
  await key('j');
  step(
    'the peek moves with the focus',
    await until(
      `document.querySelector('[data-peek]')?.closest('[data-row]') === document.querySelectorAll('[data-row]')[1] && ${peekReady}`,
      15_000,
    ),
  );
  step(
    'peek on a pull request shows its checks',
    await evaluate(`document.querySelector('[data-peek-checks]')?.textContent.trim() === 'Checks passing'`),
  );
  console.log(`  screenshot: ${await screenshot('peek-pr')}`);
  await key('k');
}
await key('Escape');
step('Esc closes the peek', await evaluate(`!document.querySelector('[data-peek]')`));

if (workflow === 'done') {
  step(
    'done mode: no mark-read controls',
    await evaluate(`!document.querySelector('button[title^="Mark read"], button[title*="repo read"]')`),
  );
}
const unreadId = await evaluate(`document.querySelector('[data-row][data-unread]')?.dataset.row ?? ''`);
if (workflow === 'read' && unreadId && unreadId === focusedId) {
  await key('r');
  step(
    'r marks focused row read (optimistic)',
    await evaluate(`!document.querySelector('[data-row="${unreadId}"][data-unread]')`),
  );
}
await key('x');
step('x selects', await evaluate(`document.querySelectorAll('[data-row][data-selected]').length === 1`));
console.log(`  screenshot: ${await screenshot('selected')}`);
await key('Escape');
step('Esc clears selection', await evaluate(`document.querySelectorAll('[data-row][data-selected]').length === 0`));
// Whatever is focused now (r moves focus on to the next row).
const doneId = await evaluate(`document.querySelector('[data-row][data-focused]')?.dataset.row ?? ''`);
if (doneId) {
  await key('e');
  step(
    'e marks focused row done (row removed, DELETE intercepted)',
    await evaluate(
      `!document.querySelector('[data-row="${doneId}"]') && window.__mutations.includes('DELETE /notifications/threads/${doneId}')`,
    ),
  );
}

/** Reload the page and wait for the new document (not the old one, still 'complete' while unloading). */
const reloadPage = async () => {
  await evaluate(`(window.__old = true, location.reload(), true)`);
  for (let i = 0; i < 100; i++, await wait(100)) {
    try {
      if ((await evaluate(`!window.__old && document.readyState === 'complete'`)) && (await urlOf()).startsWith(BASE))
        return;
    } catch {}
  }
  throw new Error('reload timed out');
};
const storageKeys = async (prefix) =>
  JSON.parse(
    await evaluate(
      `browser.storage.local.get(null).then((all) => JSON.stringify(Object.keys(all).filter((k) => k.startsWith(${JSON.stringify(prefix)})).sort()))`,
    ),
  );
const rowSel = (id, extra = '') => `!!document.querySelector('[data-row="${id}"]${extra}')`;

// Undo: the row comes back at once, is remembered, and is still there after a reload.
let unsubId = '';
if (fixtures && doneId) {
  step('Done offers an Undo toast', await until(`!!document.querySelector('[data-undo]')`, 5000));
  await key('u');
  step('u puts the row back', await until(rowSel(doneId), 5000));
  step('...remembered as restored', (await storageKeys('restored:')).includes(`restored:${doneId}`));
  await until(`document.body.textContent.includes('to the inbox')`, 5000);
  await reloadPage();
  await evaluate(mutationGuard);
  step(
    '...and still listed (read) after a reload',
    (await until(rowSel(doneId), 15_000)) && (await evaluate(rowSel(doneId, ':not([data-unread])'))),
  );
  // Done again, from its own button: gone and forgotten.
  await evaluate(`(document.querySelector('[data-row="${doneId}"] button[title^="Done"]').click(), true)`);
  step(
    'done again: gone and forgotten',
    (await until(`!document.querySelector('[data-row="${doneId}"]')`, 5000)) &&
      (await until(`browser.storage.local.get('restored:${doneId}').then((r) => !('restored:${doneId}' in r))`, 5000)),
  );

  // The Undo toast collects what follows within its 10 s: put it away, so the Undo below takes
  // back the Unsubscribe only.
  await evaluate(`(document.querySelector('[data-undo] button[title="Dismiss"]')?.click(), true)`);
  step('the Undo toast can be dismissed', await until(`!document.querySelector('[data-undo]')`, 3000));

  // Undo after Unsubscribe subscribes again: PUT ignored:false, never the DELETE that mutes.
  unsubId = await evaluate(`document.querySelector('[data-row][data-focused]')?.dataset.row ?? ''`);
  await key('m');
  await until(`!document.querySelector('[data-row="${unsubId}"]')`, 5000);
  await evaluate(`(document.querySelector('[data-undo] button[title^="Undo"]').click(), true)`);
  step(
    'Undo after Unsubscribe resubscribes and puts the row back',
    (await until(
      `window.__mutations.includes('PUT /notifications/threads/${unsubId}/subscription {"ignored":false}')`,
      5000,
    )) &&
      (await until(rowSel(unsubId), 5000)) &&
      !(await evaluate(
        `window.__mutations.some((m) => m.startsWith('DELETE /notifications/threads/${unsubId}/subscription'))`,
      )),
  );
  await evaluate(`(document.querySelector('[data-row="${unsubId}"] button[title^="Done"]').click(), true)`);
  await until(`!document.querySelector('[data-row="${unsubId}"]')`, 5000);
}

// Two inbox tabs at once (routine: an inbox page and github.com/notifications, or two of either).
if (legacyOpened) {
  await evaluate(
    `browser.tabs.create({ url: ${JSON.stringify(`${BASE}/inbox.html`)}, active: false }).then(() => true)`,
  );
  let tab2 = null;
  for (let i = 0; i < 50 && !tab2; i++, await wait(200)) {
    tab2 =
      (await allContexts()).find((c) => c.context !== ctx && c.url.startsWith(`${BASE}/inbox.html`))?.context ?? null;
  }
  assert.ok(tab2, 'second inbox tab did not open');
  const in2 = (expression) => evaluateIn(tab2, expression);
  for (let i = 0; i < 75 && !(await in2(`document.querySelectorAll('[data-row]').length > 0`)); i++) await wait(200);
  await in2(mutationGuard);

  // What a Ctrl-click on a row's title does (the browser opens the link itself), minus the new tab.
  const openRow = (id) => `(() => {
    addEventListener('click', (e) => e.preventDefault(), { capture: true, once: true });
    document.querySelector('[data-row="${id}"] a').dispatchEvent(new MouseEvent('click', { ctrlKey: true, bubbles: true, cancelable: true }));
    return true;
  })()`;
  const isRead = (id) => `!!document.querySelector('[data-row="${id}"]:not([data-unread])')`;
  const [x, y] = JSON.parse(
    await evaluate(
      `JSON.stringify([...document.querySelectorAll('[data-row][data-unread]')].map((r) => r.dataset.row))`,
    ),
  );
  await evaluate(openRow(x));
  await wait(300);
  await in2(openRow(y));
  await wait(300);
  const keys = await openedKeys();
  step(
    'two tabs each open a thread: both are remembered',
    [x, y, legacyOpened.id].every((id) => keys.includes(`opened:${id}`)) && keys.length === 3,
    keys.join(' '),
  );
  step(
    'a thread opened in one tab shows as read in the other',
    (await until(isRead(y), 5000)) && (await in2(isRead(x))),
  );
  await in2(`(document.querySelector('[data-row="${x}"] button[title^="Done"]').click(), true)`);
  step(
    'a thread marked done in one tab leaves the other',
    await until(`!document.querySelector('[data-row="${x}"]')`, 5000),
  );
  step('...and is forgotten', !(await openedKeys()).includes(`opened:${x}`));

  // The second tab is in the background: hidden, so it doesn't poll. The background's badge poll
  // tells it when the unread list has changed (`unread-changed`). This page asks the background for
  // a poll now (what its alarm does every few minutes), against the fake like everything else.
  const unreadChanged = () => evaluate(`browser.runtime.sendMessage({ type: 'poll' }).then(() => true)`);
  const listed2 = JSON.parse(
    await in2(`JSON.stringify([...document.querySelectorAll('[data-row]')].map((r) => r.dataset.row))`),
  );
  const arriving = netFake.threads.find((t) => !t.unread && !t.done && !listed2.includes(t.id));
  assert.ok(arriving, 'no read thread left to make unread');
  const was = arriving.updated_at;
  const in2Until = async (expression, ms = 10_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await wait(200)) if (await in2(expression)) return true;
    return false;
  };
  step('(the second tab is hidden)', (await in2(`document.visibilityState`)) === 'hidden');
  Object.assign(arriving, { unread: true, updated_at: new Date().toISOString() });
  await unreadChanged();
  step('a hidden tab loads when it is told that the unread list changed', await in2Until(rowSel(arriving.id)));
  Object.assign(arriving, { unread: false, updated_at: was });
  await unreadChanged();
  step('...each time', await in2Until(`!document.querySelector('[data-row="${arriving.id}"]')`));
  await send('browsingContext.close', { context: tab2 });
}
// ---------------------------------------------------------------- history (real IndexedDB)

const typeKeys = async (text) => {
  for (const ch of text) await key(ch);
  await wait(300); // the search waits for a pause in typing
};
const historyRowIds = async () =>
  JSON.parse(
    await evaluate(
      `JSON.stringify([...document.querySelectorAll('[data-history-row]')].map((r) => r.dataset.historyRow))`,
    ),
  );
const chooseIn = (label, value) =>
  evaluate(`(() => {
    const s = document.querySelector('[data-history] select[aria-label="${label}"]');
    s.value = ${JSON.stringify(value)};
    s.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
const hasToastText = (text) =>
  `[...document.querySelectorAll('[aria-live] > div')].some((t) => t.textContent.includes(${JSON.stringify(text)}))`;

if (fixtures) {
  const tokio = netFake.threads.find((t) => t.subject.title.startsWith('Bump tokio'));
  let recs = [];
  for (let i = 0; i < 50 && !recs.find((r) => r.id === tokio.id)?.author; i++, await wait(200))
    recs = await historyRecords();
  const tokioRec = recs.find((r) => r.id === tokio.id);
  step(
    'history recorded in IndexedDB: every thread listed, under the account, with details',
    recs.length >= s.rows &&
      recs.every((r) => r.account === 'octocat') &&
      tokioRec?.author === 'user99' &&
      tokioRec.state === 'merged' &&
      recs.find((r) => r.id === doneId)?.doneAt > 0,
    `${recs.length} records`,
  );

  await evaluate(`(document.activeElement?.blur(), true)`);
  await key('h');
  step(
    'h opens the History view',
    (await until(`document.querySelectorAll('[data-history-row]').length === ${recs.length}`, 5000)) &&
      !(await evaluate(`!!document.querySelector('[data-row]')`)),
  );
  console.log(`  screenshot: ${await screenshot('history')}`);
  // The view is its own entry in the tab's history: Back leaves it, Forward returns, a reload stays.
  const inHistory = `!!document.querySelector('[data-history]') && location.hash === '#history'`;
  const inInbox = `!document.querySelector('[data-history]') && location.hash === ''`;
  step('...at inbox.html#history', await evaluate(inHistory));
  await send('browsingContext.traverseHistory', { context: ctx, delta: -1 });
  step("the browser's Back button returns to the inbox", await until(inInbox, 5000));
  await send('browsingContext.traverseHistory', { context: ctx, delta: 1 });
  step('...and Forward to the History view', await until(inHistory, 5000));
  await key('h');
  step('h leaves it through the same entry (no hash left behind)', await until(inInbox, 5000));
  await key('h');
  await until(inHistory, 5000);
  await reloadPage();
  await evaluate(mutationGuard);
  step(
    'a reload stays on the History view',
    await until(`${inHistory} && document.querySelectorAll('[data-history-row]').length === ${recs.length}`, 15_000),
  );
  const sentBefore = await evaluate('window.__mutations.length');
  for (const k of ['e', 'm', 'E']) await key(k);
  step('inbox actions do nothing in the History view', (await evaluate('window.__mutations.length')) === sentBefore);
  await key('/');
  await typeKeys('tokio');
  step('search (typed): one match', (await historyRowIds()).join() === tokio.id);
  await evaluate(`(() => {
    const el = document.querySelector('[data-history] input[type=search]');
    el.value = '';
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.blur();
    return true;
  })()`);
  await wait(300);

  // Repo picker, by keyboard: type, then Enter picks the highlighted option.
  await evaluate(`(document.querySelector('[data-history] input[role=combobox]').focus(), true)`);
  await typeKeys('tiny');
  step(
    'repo picker opens a listbox of matching repos',
    await evaluate(
      `document.querySelector('[role=combobox]').getAttribute('aria-expanded') === 'true' && [...document.querySelectorAll('[role=option]')].map((o) => o.textContent.trim()).join() === 'octo/tiny'`,
    ),
  );
  await key('Enter');
  const tinyIds = recs.filter((r) => r.repo === 'octo/tiny').map((r) => r.id);
  const shownIds = await historyRowIds();
  step(
    'Enter picks it: a chip, and only its threads',
    (await evaluate(`!!document.querySelector('button[aria-label="Remove octo/tiny"]')`)) &&
      shownIds.length === tinyIds.length &&
      shownIds.every((id) => tinyIds.includes(id)),
    shownIds.join(),
  );
  await key('Backspace');
  step('Backspace removes the chip again', (await historyRowIds()).length === recs.length);
  await evaluate(`(document.activeElement.blur(), true)`);

  // Restore from the history (done and read workflows: the two e2e runs).
  await chooseIn('Status', 'done');
  const doneShown = await historyRowIds();
  step('status filter: done', doneShown.includes(doneId), doneShown.join());
  await evaluate(
    `(document.querySelector('[data-history-row="${doneId}"] button[title^="List it in the inbox"]').click(), true)`,
  );
  step(
    'Restore to inbox from the history',
    (await until(hasToastText('Restored to the inbox'), 5000)) &&
      (await storageKeys('restored:')).includes(`restored:${doneId}`),
  );
  // A thread GitHub no longer has.
  const goneIdx = netFake.threads.findIndex((t) => t.id === unsubId);
  netFake.threads.splice(goneIdx, 1);
  await chooseIn('Status', 'all');
  await evaluate(
    `(document.querySelector('[data-history-row="${unsubId}"] button[title^="List it in the inbox"]').click(), true)`,
  );
  step(
    'restoring a thread GitHub no longer has says so and keeps its history row',
    (await until(hasToastText('GitHub no longer has this notification'), 5000)) &&
      (await evaluate(`!!document.querySelector('[data-history-row="${unsubId}"]')`)) &&
      !(await storageKeys('restored:')).includes(`restored:${unsubId}`),
  );
  await key('h');
  step(
    'h goes back to the inbox, with the restored thread listed',
    (await until(rowSel(doneId), 5000)) && !(await evaluate(`!!document.querySelector('[data-history]')`)),
  );
  await reloadPage();
  await evaluate(mutationGuard);
  step('...and still listed after a reload', await until(rowSel(doneId, ':not([data-unread])'), 15_000));
}
const recorded = JSON.parse(await evaluate(`JSON.stringify(window.__mutations)`));

// The history on the settings page: its size, Clear (with Cancel), and Off, which deletes it.
if (fixtures) {
  const stored = (await historyRecords()).length;
  await goExt('options.html');
  step(
    'options page shows how much history is stored',
    await until(`${historySection}.textContent.includes('${stored} thread(s) stored, the oldest last seen')`, 5000),
    `${stored} records`,
  );
  console.log(`  screenshot: ${await screenshot('options-history')}`);
  const clickIn = (label) =>
    evaluate(
      `([...${historySection}.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(label)}).click(), true)`,
    );
  await clickIn('Clear history');
  step(
    'Clear history asks first, in the page',
    await until(
      `!!document.querySelector('[data-history-confirm]')?.textContent.includes('Delete all ${stored} thread(s)')`,
      3000,
    ),
  );
  await clickIn('Cancel');
  await wait(200);
  step(
    'Cancel keeps it',
    (await evaluate(`!document.querySelector('[data-history-confirm]')`)) && (await historyRecords()).length === stored,
  );
  await evaluate(`(${historySection}.querySelector('input[type=checkbox]').click(), true)`);
  step(
    'turning it off asks first, and stays on until confirmed',
    (await until(
      `!!document.querySelector('[data-history-confirm]')?.textContent.includes('Turn off the history and delete ${stored} thread(s)?')`,
      3000,
    )) &&
      (await evaluate(`${historySection}.querySelector('input[type=checkbox]').checked`)) &&
      (await evaluate(`browser.storage.local.get('historyEnabled').then((r) => r.historyEnabled !== false)`)),
  );
  await clickIn('Delete');
  step(
    'Delete turns it off and deletes the history',
    (await until(`${historySection}.textContent.includes('Nothing stored')`, 5000)) &&
      (await evaluate(`browser.storage.local.get('historyEnabled').then((r) => r.historyEnabled === false)`)) &&
      (await historyRecords()).length === 0 &&
      !(await evaluate(`${historySection}.querySelector('input[type=checkbox]').checked`)),
  );
  await goExt('inbox.html');
  await until(`document.querySelectorAll('[data-row]').length > 0`, 15_000);
  await key('h');
  step(
    'history off: no History link, h does nothing',
    await evaluate(`!document.querySelector('[data-nav-history]') && !document.querySelector('[data-history]')`),
  );
  await key('.');
  await until(`!document.querySelector('.animate-spin')`, 10_000);
  await wait(500);
  step('history off: nothing is recorded', (await historyRecords()).length === 0);
}

// Done for everything listed asks first above 25 threads, in a real <dialog>: Esc cancels, and
// Enter confirms (the confirm button has the focus). On 30 threads of its own, filtered to them.
if (netFake) {
  await evaluate(mutationGuard); // a new page since
  const template = netFake.threads.find((t) => t.subject.type === 'Issue');
  const bulk = Array.from({ length: 30 }, (_, i) => {
    const id = String(9201 + i);
    const t = {
      ...structuredClone(template),
      id,
      unread: true,
      done: false,
      updated_at: new Date(fakeNow + 1000 + i).toISOString(),
      last_read_at: null,
      url: `https://api.github.com/notifications/threads/${id}`,
      subscription_url: `https://api.github.com/notifications/threads/${id}/subscription`,
    };
    t.subject.title = `Bulkdone ${i}`;
    netFake.threads.push(t);
    return id;
  });
  await key('.');
  step(
    '(30 threads of its own listed)',
    await until(
      `!!document.querySelector('[data-row="${bulk[29]}"]') && !document.querySelector('.animate-spin')`,
      10_000,
    ),
  );
  await key('/');
  await typeKeys('bulkdone');
  await evaluate(`(document.activeElement.blur(), true)`);
  const deletes = `window.__mutations.filter((m) => /^DELETE \\/notifications\\/threads\\/\\d+$/.test(m)).length`;
  const sentBefore = await evaluate(deletes);
  const open = `!!document.querySelector('dialog[data-confirm][open]')`;
  await key('A');
  step(
    'Shift+A above 25 asks first; the confirm button has the focus',
    (await until(open, 3000)) &&
      (await evaluate(
        `document.activeElement?.matches('[data-confirm-ok]') && document.querySelector('dialog[data-confirm]').textContent.includes('Mark all 30 notifications that match the filters done?')`,
      )),
  );
  console.log(`  screenshot: ${await screenshot('confirm-all-done')}`);
  await key('Escape');
  await wait(300);
  step('...Esc cancels: nothing marked done', !(await evaluate(open)) && (await evaluate(deletes)) === sentBefore);
  await key('A');
  await until(open, 3000);
  await key('Enter');
  step(
    '...Enter confirms: all 30 marked done',
    (await until(`${deletes} === ${sentBefore + 30} && !document.querySelector('[data-row]')`, 10_000)) &&
      !(await evaluate(open)),
  );
  await evaluate(`(() => {
    const input = document.querySelector('input[type=search]');
    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await until(`document.querySelectorAll('[data-row]').length > 0`, 5000);
}

// A refresh that gets no answer at all (what Firefox reports offline): the rows stay, the notice says
// what failed in Firefox's own words and how old the list is, and Try again brings it back.
if (netFake) {
  const notice = `document.querySelector('[data-notice]')?.textContent.replace(/\\s+/g, ' ').trim() ?? ''`;
  const rowCount = await evaluate(`document.querySelectorAll('[data-row]').length`);
  failLists = true;
  await key('.');
  step(
    "a refresh with no answer: the notice, in the browser's words, and the rows stay",
    (await until(`(${notice}).startsWith("Couldn't refresh the list: NetworkError")`, 10_000)) &&
      (await evaluate(
        `(${notice}).includes("What's listed is from the last successful refresh") && document.querySelectorAll('[data-row]').length === ${rowCount}`,
      )),
    await evaluate(notice),
  );
  console.log(`  screenshot: ${await screenshot('refresh-failed')}`);
  failLists = false;
  await evaluate(
    `([...document.querySelectorAll('[data-notice] button')].find((b) => b.textContent.trim() === 'Try again').click(), true)`,
  );
  step(
    '...Try again with an answer: the notice is gone',
    await until(
      `!document.querySelector('[data-notice]') && document.querySelectorAll('[data-row]').length === ${rowCount}`,
      10_000,
    ),
  );
}

// ---------------------------------------------------------------- the focused row keeps its place

// A list several screens long, refreshed as when you come back to the tab: what is new must not
// move the focused row, and the keys that clear it or its repo need it on the screen.
if (netFake) {
  const template = netFake.threads.find((t) => t.subject.type === 'Issue');
  const mine = [];
  const MIN = 60_000;
  /** `count` unread threads in `repo`, the newest `ago` ms old and the others a second apart. */
  const arrive = (repo, count, ago) => {
    const added = Array.from({ length: count }, (_, i) => {
      const id = String(8001 + mine.length + i);
      const url = `https://api.github.com/notifications/threads/${id}`;
      const t = {
        ...structuredClone(template),
        id,
        unread: true,
        done: false,
        updated_at: new Date(Date.now() - ago - i * 1000).toISOString(),
        last_read_at: null,
        url,
        subscription_url: `${url}/subscription`,
      };
      t.subject.title = `${repo} ${i}`;
      Object.assign(t.repository, {
        name: repo,
        full_name: `place/${repo}`,
        html_url: `https://github.com/place/${repo}`,
      });
      return t;
    });
    netFake.threads.push(...added);
    mine.push(...added);
    return added.map((t) => t.id);
  };
  const byId = (id) => netFake.threads.find((t) => t.id === id);
  /** An automatic refresh with the inbox in front: the background brings it there and says so. */
  const refreshInFront = async (id) => {
    await evaluate(`browser.runtime.sendMessage({ type: 'show-inbox' }).then(() => true)`);
    const listed = await until(rowSel(id), 10_000);
    await wait(200);
    return listed;
  };
  /** One while the tab is hidden: the background says that the list changed. */
  const refreshHidden = async (id) => {
    await evaluate(
      `(Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' }), true)`,
    );
    await evaluate(`browser.runtime.sendMessage({ type: 'poll' }).then(() => true)`);
    const listed = await until(rowSel(id), 10_000);
    await evaluate(`(delete document.visibilityState, true)`);
    await wait(200);
    return listed;
  };
  const place = async () =>
    JSON.parse(
      await evaluate(`JSON.stringify((() => {
        const row = document.querySelector('[data-row][data-focused]');
        const box = row.getBoundingClientRect();
        return {
          id: row.dataset.row, top: Math.round(box.top), scroll: Math.round(scrollY),
          inView: box.top > 0 && box.bottom < innerHeight,
          repos: [...document.querySelectorAll('section[data-repo]')].map((s) => s.dataset.repo),
          active: [...document.querySelectorAll('[data-active]')].map((s) => s.dataset.repo).join(),
        };
      })())`),
    );
  const toast = (text) =>
    until(`[...document.querySelectorAll('[aria-live] > div')].some((t) => t.textContent.includes('${text}'))`, 3000);

  const [first] = arrive('first', 5, 0);
  const second = arrive('second', 5, MIN);
  for (const [i, repo] of ['third', 'fourth', 'fifth', 'sixth'].entries()) arrive(repo, 5, (i + 2) * MIN);
  await goExt('inbox.html');
  await until(rowSel(first), 15_000);
  await until(`!document.querySelector('.animate-spin')`, 10_000);

  // On the top row, at the top of the page.
  let was = await place();
  step('(on the top row, in the first repo)', was.id === first && was.active === 'place/first' && was.scroll === 0);
  const [newRepo] = arrive('arrived', 5, -2 * MIN);
  const [sameRepo] = arrive('first', 1, -MIN);
  step('(new threads come in on their own)', (await refreshInFront(newRepo)) && (await evaluate(rowSel(sameRepo))));
  let now = await place();
  step(
    'the row you are on stays on top, what is new comes in below it, and the page does not scroll',
    now.id === first &&
      now.top === was.top &&
      now.scroll === 0 &&
      now.repos.slice(0, 2).join() === 'place/first,place/arrived',
    `${was.top} -> ${now.top}, ${now.repos.slice(0, 3).join()}`,
  );
  console.log(`  screenshot: ${await screenshot('focus')}`);

  // Further down, with more coming in above: on the same spot of the screen.
  await key('J');
  await key('J');
  await key('j');
  await evaluate(`(document.querySelector('[data-focused]').scrollIntoView({ block: 'center' }), true)`);
  was = await place();
  step('(on the second row of a repo further down, the page scrolled)', was.id === second[1] && was.scroll > 0);
  for (const id of mine.filter((t) => t.repository.full_name === 'place/first').map((t) => t.id)) byId(id).done = true;
  await refreshInFront(arrive('later', 5, -2 * MIN)[0]);
  now = await place();
  step(
    'rows gone from above it: it stays on the same spot of the screen',
    now.id === was.id && Math.abs(now.top - was.top) <= 1 && !now.repos.includes('place/first'),
    `${was.top} -> ${now.top}`,
  );

  // Scrolled away from it.
  const done = () => mine.filter((t) => t.done).length;
  const before = done();
  await evaluate(`(scrollTo(0, document.body.scrollHeight), true)`);
  await wait(100);
  step('(scrolled away from the row)', !(await place()).inView);
  await key('E');
  step(
    'E with the row off screen marks nothing, says so and shows the row',
    (await toast('Nothing changed')) && done() === before && (await place()).inView && (await place()).id === was.id,
  );
  await evaluate(`(scrollTo(0, document.body.scrollHeight), true)`);
  await wait(100);
  await key('e');
  await wait(200);
  step('...nor does e', done() === before && (await place()).inView);
  await key('e');
  step('pressed again, it does', await until(`!document.querySelector('[data-row="${was.id}"]')`, 3000));
  await key('E');
  await until(`!document.querySelector('[data-saving]')`, 5000);
  now = await place();
  step(
    'E clears that repo only, and the next one is focused, on the screen',
    second.every((id) => byId(id).done) && done() === before + 5 && now.active === 'place/later' && now.inView,
    now.active,
  );

  // Scrolled away from the focused row, what is on the screen stays there as well.
  await evaluate(`(scrollTo(0, document.body.scrollHeight), true)`);
  await wait(100);
  const lastTop = () =>
    evaluate(`Math.round([...document.querySelectorAll('[data-row]')].at(-1).getBoundingClientRect().top)`);
  const lastWas = await lastTop();
  await refreshInFront(arrive('away', 3, -3 * MIN)[0]);
  step('...nor does what is on the screen when that row is not', Math.abs((await lastTop()) - lastWas) <= 1);

  // Away from the tab: the new list from its top.
  await refreshHidden(arrive('back', 1, -4 * MIN)[0]);
  now = await place();
  step(
    'something new while the tab is hidden: back at the top, on the top row',
    now.scroll === 0 && now.active === 'place/back' && now.repos[0] === 'place/back',
    `${now.scroll}, ${now.active}`,
  );

  // Clearing part of a repo whose other threads are older than every other repo's: it stays put.
  for (const t of mine) t.done = true;
  const [newest] = arrive('partly', 1, 0);
  const [older] = arrive('partly', 1, 60 * MIN);
  for (let i = 0; i < 30; i++) arrive(`other-${i}`, 2, (i + 1) * MIN);
  await goExt('options.html');
  await goExt('inbox.html');
  await until(rowSel(newest), 15_000);
  await until(`!document.querySelector('.animate-spin')`, 10_000);
  was = await place();
  step('(on the newest thread of the top repo)', was.id === newest && was.repos[0] === 'place/partly');
  await key('e');
  await until(`!document.querySelector('[data-row="${newest}"]')`, 3000);
  now = await place();
  step(
    'e: the repo stays where it is with its older threads, and the page does not move',
    now.id === older && now.repos[0] === 'place/partly' && now.scroll === was.scroll,
    `${was.scroll} -> ${now.scroll}, ${now.repos.indexOf('place/partly')}`,
  );

  // The refresh you ask for goes to the top, wherever the focus and the page were.
  for (let i = 0; i < 12; i++) await key('J');
  was = await place();
  const [top] = arrive('refreshed', 1, -MIN);
  await key('.');
  await until(rowSel(top), 10_000);
  await wait(200);
  now = await place();
  step(
    '. goes to the top of the page, on the top row of the new list',
    was.scroll > 0 && now.scroll === 0 && now.id === top && now.repos[0] === 'place/refreshed',
    `${was.scroll} -> ${now.scroll}, ${now.active}`,
  );
  await key('e');
  await until(`!document.querySelector('[data-row="${top}"]')`, 3000);
  // Back to that older thread, whose repo the refresh sorted by its date.
  byId(older).updated_at = new Date().toISOString();
  await key('.');
  await until(`document.querySelector('[data-focused]')?.dataset.row === '${older}'`, 10_000);

  // Collapsed repos between the one cleared and the next open one.
  await evaluate(
    `([...document.querySelectorAll('section[data-repo] > header > button:first-child')].slice(1, -1).forEach((b) => b.click()), true)`,
  );
  await wait(100);
  was = await place();
  await key('E');
  await until(`!document.querySelector('[data-row="${older}"]')`, 3000);
  now = await place();
  step(
    'E before collapsed repos: the page stays there instead of going to the next open one',
    now.active === was.repos.at(-1) && now.scroll === was.scroll,
    `${was.scroll} -> ${now.scroll}, ${now.active}`,
  );
  await until(`!document.querySelector('[data-saving]')`, 5000);

  // What comes in while you are looking is marked, and its bar drains while the row can be seen.
  for (const t of mine) t.done = true;
  const [calm] = arrive('calm', 2, 0);
  await goExt('options.html');
  await goExt('inbox.html');
  await until(rowSel(calm), 15_000);
  await until(`!document.querySelector('.animate-spin')`, 10_000);
  const [hot] = arrive('calm', 1, -MIN);
  for (let i = 0; i < 20; i++) arrive(`tall-${i}`, 2, (i + 60) * MIN);
  await refreshInFront(hot);
  const bar = `document.querySelector('[data-row="${hot}"] [data-arrived-bar]')`;
  /** How much of the bar is left: 1 to 0. */
  const level = async () =>
    Number(await evaluate(`${bar} ? ${bar}.offsetHeight / ${bar}.parentElement.offsetHeight : 0`));
  /** Whether the bar gets shorter within `ms`. */
  const drains = async (ms = 3000) => {
    const before = await level();
    for (const end = Date.now() + ms; Date.now() < end; await wait(100)) {
      if ((await level()) < before - 0.02) return true;
    }
    return false;
  };
  const stopped = async () => {
    await wait(400); // the last step's transition
    return !(await drains(1200));
  };
  const seeAs = (state) =>
    evaluate(
      `(Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => '${state}' }), document.dispatchEvent(new Event('visibilitychange')), true)`,
    );
  // It came in above what was on the screen.
  await evaluate(`(scrollTo(0, 0), true)`);
  await wait(200);
  step('a row that comes in is marked, and its bar is draining', await drains());
  console.log(`  screenshot: ${await screenshot('just-in')}`);
  await evaluate(`(scrollTo(0, document.body.scrollHeight), true)`);
  step('scrolled away from it, its bar stops draining', await stopped());
  step(
    '...and a button says that it is above',
    await until(`document.querySelector('[data-new-above]')?.textContent.trim().endsWith('new above')`, 3000),
    await evaluate(`document.querySelector('[data-new-above]')?.textContent.trim() ?? ''`),
  );
  console.log(`  screenshot: ${await screenshot('new-above')}`);
  await evaluate(`(document.querySelector('[data-new-above]').click(), true)`);
  step('...and goes there', (await drains()) && (await until(`!document.querySelector('[data-new-above]')`, 3000)));
  await seeAs('hidden');
  step('...not while the tab is hidden', await stopped());
  await seeAs('visible');
  await evaluate(`(delete document.visibilityState, true)`);
  step('...and again when it is back in front', await drains());
  // A refresh moves cards about in the page, which must not start it over.
  const left = await level();
  await evaluate(
    `(() => { const card = ${bar}.closest('section'); const next = card.nextSibling; card.remove(); next.before(card); return true; })()`,
  );
  await wait(400);
  step('moved in the page, it goes on from where it was', (await level()) <= left, `${left} -> ${await level()}`);
  step('run out, it is no longer just in', await until(`!${bar}`, 25_000));
  await evaluate(`(scrollTo(0, 0), true)`); // E needs the focused row, above it, on the screen
  await wait(200);
  await key('E');
  step(
    '...so E clears it with the rest of its repo the first time',
    await until(`!document.querySelector('[data-repo="place/calm"]')`, 3000),
  );
  await until(`!document.querySelector('[data-saving]')`, 5000);

  for (const t of mine) netFake.threads.splice(netFake.threads.indexOf(t), 1);
}

// ---------------------------------------------------------------- Sign in with GitHub (fixtures)

// The OAuth device flow from the settings page, against the fake's login URLs, then the inbox on
// that sign-in: renewal with several tabs open, a refused refresh token, a change of scopes and
// sign out. Fixtures only: a live run never starts a real sign-in (the login URLs fail there).
if (netFake) {
  const textOf = (sel) => evaluate(`document.querySelector(${JSON.stringify(sel)})?.textContent.trim() ?? ''`);
  /** Whether any token of the stored sign-in appears anywhere in the page. */
  const tokenInPage = async () => {
    const o = await stored('oauth');
    const tokens = [o?.accessToken, o?.refreshToken].filter(Boolean);
    return evaluate(
      `(() => { const html = document.documentElement.outerHTML; return ${JSON.stringify(tokens)}.some((t) => html.includes(t)); })()`,
    );
  };
  const waitFor = async (fn, ms = 20_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await wait(200)) if (await fn()) return true;
    return false;
  };

  // Signed out, no pasted token either; the history (turned off above) on again, and empty.
  await setStored({ token: '', oauth: null });
  await evaluate(`browser.storage.local.set({ historyEnabled: true }).then(() => true)`);
  await goExt('options.html');

  // The CSP lets extension pages reach the two login URLs (the fake answers 404 to a client ID
  // it doesn't know) and nothing else on github.com. A blocked request never leaves the browser.
  const probe = JSON.parse(
    await evaluate(`(async () => {
      const out = {};
      for (const [name, url, method] of [
        ['device code', 'https://github.com/login/device/code', 'POST'],
        ['access token', 'https://github.com/login/oauth/access_token', 'POST'],
        ['authorize', 'https://github.com/login/oauth/authorize', 'GET'],
        ['login', 'https://github.com/login', 'GET'],
        ['device page', 'https://github.com/login/device', 'GET'],
        ['notifications', 'https://github.com/notifications', 'GET'],
      ]) {
        try {
          const body = method === 'POST' ? 'client_id=csp-probe' : undefined;
          out[name] = (await fetch(url, { method, body, credentials: 'omit', headers: { Accept: 'application/json' } })).status;
        } catch (e) {
          out[name] = e.name;
        }
      }
      return JSON.stringify(out);
    })()`),
  );
  step(
    'CSP: extension pages reach the two login URLs and no other github.com path',
    probe['device code'] === 404 &&
      probe['access token'] === 404 &&
      ['authorize', 'login', 'device page', 'notifications'].every((k) => probe[k] === 'TypeError'),
    JSON.stringify(probe),
  );

  await until(`document.body.textContent.includes('Sign in with GitHub')`, 5000);
  step(
    'signed out: "Sign in with GitHub" first, the token form folded away under Advanced',
    await evaluate(`(() => {
      const signIn = document.querySelector('[data-sign-in]');
      const pat = document.querySelector('details[data-pat]');
      return !!signIn && !!pat && !pat.open && !!(signIn.compareDocumentPosition(pat) & Node.DOCUMENT_POSITION_FOLLOWING)
        && !document.querySelector('[data-want-repo]').checked;
    })()`),
  );
  console.log(`  screenshot: ${await screenshot('options-signed-out')}`);

  const started = netFake.auth.requests.length;
  netFake.auth.slowDown(1);
  await clickButton('Sign in with GitHub');
  step('Sign in shows a code', await until(`!!document.querySelector('[data-user-code]')`, 10_000));
  const device = netFake.auth.devices.at(-1);
  step(
    '...the one GitHub issued, for the notifications scope only',
    (await textOf('[data-user-code]')) === device.userCode && device.scopes.join(' ') === 'notifications',
    `${device.scopes.join(' ')}`,
  );
  step(
    '...with Copy, and github.com/login/device to open in a new tab',
    await evaluate(`(() => {
      const box = document.querySelector('[data-device-flow]');
      const a = [...box.querySelectorAll('a')].find((x) => x.textContent.includes('github.com/login/device'));
      return a?.href === 'https://github.com/login/device' && a.target === '_blank'
        && [...box.querySelectorAll('button')].some((b) => b.textContent.includes('Copy'));
    })()`),
  );
  console.log(`  screenshot: ${await screenshot('options-code')}`);
  await wait(2000); // the first poll: slow_down
  netFake.auth.approve(device.userCode);
  step(
    'approved on GitHub: signed in, and the account checked',
    await until(
      `document.querySelector('[data-login]')?.textContent === 'octocat' && document.body.textContent.includes('Authenticated as octocat (scopes: notifications)')`,
      20_000,
    ),
  );
  const polls = netFake.auth.requests.slice(started);
  step(
    '...after polling until approved, slower once told to',
    polls[0] === 'code' && polls.filter((r) => r === 'poll').length === 2,
    polls.join(' '),
  );
  const signedIn = await stored('oauth');
  step(
    '...an expiring token pair is stored, and no token is anywhere in the page',
    /^gho_/.test(signedIn?.accessToken) &&
      /^ghr_/.test(signedIn?.refreshToken) &&
      signedIn.expiresAt > Date.now() + 7 * 3_600_000 &&
      !(await tokenInPage()),
  );
  step(
    '...and neither token is in storage.local',
    !(await inLocalStorage([signedIn?.accessToken, signedIn?.refreshToken])),
  );
  console.log(`  screenshot: ${await screenshot('options-signed-in')}`);

  // The inbox on the sign-in, in three tabs at once.
  await goExt('inbox.html');
  const lookupsAtInbox = userLookups;
  step(
    'inbox loads with the OAuth access token',
    (await until(`document.querySelectorAll('[data-row]').length > 0`)) &&
      apiAuth.at(-1) === `Bearer ${signedIn.accessToken}`,
  );
  const rowCount = await evaluate(`document.querySelectorAll('[data-row]').length`);
  step(
    "the history files the sign-in's notifications under its login, without asking GitHub who that is",
    (await waitFor(async () => (await historyRecords()).filter((r) => r.account === 'octocat').length >= rowCount)) &&
      userLookups === lookupsAtInbox,
    `${(await historyRecords()).length} records, ${userLookups - lookupsAtInbox} /user request(s)`,
  );
  for (let i = 0; i < 2; i++) {
    await evaluate(
      `browser.tabs.create({ url: ${JSON.stringify(`${BASE}/inbox.html`)}, active: false }).then(() => true)`,
    );
  }
  let tabs = [];
  await waitFor(async () => {
    tabs = (await allContexts()).filter((c) => c.url.startsWith(`${BASE}/inbox.html`)).map((c) => c.context);
    return tabs.length === 3;
  });
  const rowsIn = (t) => evaluateIn(t, `document.querySelectorAll('[data-row]').length`);
  step(
    '(three inbox tabs, each listing notifications)',
    tabs.length === 3 && (await waitFor(async () => (await Promise.all(tabs.map(rowsIn))).every((n) => n > 0))),
  );

  // Expired by GitHub and by the local clock while all three tabs and the background run: every
  // one of them wants to renew, and the refresh token is single-use.
  const refreshesBefore = netFake.auth.refreshes;
  refreshDelay = 1000; // a slow answer, so the contexts overlap
  netFake.auth.expireAccessTokens();
  await setStored({ oauth: { ...(await stored('oauth')), expiresAt: Date.now() - 1000 } });
  const reload = `(window.dispatchEvent(new KeyboardEvent('keydown', { key: '.', bubbles: true })), true)`;
  await Promise.all(tabs.map((t) => evaluateIn(t, reload)));
  await waitFor(async () => netFake.auth.refreshes > refreshesBefore);
  await wait(3000);
  refreshDelay = 0;
  const renewed = await stored('oauth');
  step(
    'access token expired with three tabs and the background open: exactly one refresh',
    netFake.auth.refreshes === refreshesBefore + 1 && renewed.accessToken !== signedIn.accessToken,
    `${netFake.auth.refreshes - refreshesBefore} refresh(es)`,
  );
  await Promise.all(tabs.map((t) => evaluateIn(t, reload)));
  await wait(1500);
  const notices = await Promise.all(
    tabs.map((t) => evaluateIn(t, `document.body.textContent.includes('Sign in again')`)),
  );
  const recordsBefore = (await historyRecords()).filter((r) => r.account === 'octocat').length;
  await key('h');
  step(
    "after the renewal: the same account's history, rows listed, and still no /user request",
    (await until(`document.querySelectorAll('[data-history-row]').length === ${recordsBefore}`, 10_000)) &&
      (await evaluate(`document.querySelector('[data-history]').textContent.includes('for octocat')`)) &&
      userLookups === lookupsAtInbox,
    `${recordsBefore} records`,
  );
  await key('h');
  await until(`document.querySelectorAll('[data-row]').length > 0`, 10_000);
  step(
    '...every tab keeps working with the new token',
    (await Promise.all(tabs.map(rowsIn))).every((n) => n > 0) &&
      !notices.some(Boolean) &&
      apiAuth.at(-1) === `Bearer ${renewed.accessToken}`,
  );

  // GitHub refuses the refresh token (the app was revoked, or six months unused).
  netFake.auth.revoke();
  await evaluate(reload);
  const sayAgain = `document.body.textContent.includes('Your GitHub sign-in has expired or was revoked') && [...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Sign in again')`;
  step(
    'refresh token rejected: "Sign in again" in every tab',
    await waitFor(async () => (await Promise.all(tabs.map((t) => evaluateIn(t, sayAgain)))).every(Boolean)),
  );
  step(
    '...and the toolbar badge shows "!"',
    await until(`browser.action.getBadgeText({}).then((t) => t === '!')`, 10_000),
  );
  console.log(`  screenshot: ${await screenshot('inbox-sign-in-again')}`);
  for (const t of tabs) if (t !== ctx) await send('browsingContext.close', { context: t });

  // Sign in again from the settings page, this time with repo: the same account, other scopes.
  await goExt('options.html');
  step('settings say the sign-in has to be renewed', await until(`!!document.querySelector('[data-reauth]')`, 5000));
  step(
    '...and that a copied token does this too, with the link to revoke the access',
    await evaluate(
      `[...document.querySelectorAll('[data-reauth-copy] a')].some((a) => a.href === ${JSON.stringify(`https://github.com/settings/connections/applications/${CLIENT_ID}`)})`,
    ),
  );
  await evaluate(`(document.querySelector('[data-want-repo]').click(), true)`);
  await clickButton('Sign in with GitHub');
  await until(`!!document.querySelector('[data-user-code]')`, 10_000);
  const upgrade = netFake.auth.devices.at(-1);
  step('ticking the repo option asks for notifications and repo', upgrade.scopes.join(' ') === 'notifications repo');
  netFake.auth.approve(upgrade.userCode);
  step(
    '...signed in again with both scopes',
    await until(
      `document.querySelector('[data-scopes]')?.textContent === 'notifications, repo' && !document.querySelector('[data-reauth]')`,
      20_000,
    ),
  );

  // Change access, then cancel: the current sign-in stays.
  const kept = await stored('oauth');
  await clickButton('Change access…');
  await clickButton('Sign in again with GitHub');
  await until(`!!document.querySelector('[data-user-code]')`, 10_000);
  await clickButton('Cancel');
  const requestsAfterCancel = netFake.auth.requests.length;
  await wait(2500);
  step(
    'changing access and cancelling keeps the sign-in, and polling stops',
    (await stored('oauth'))?.accessToken === kept.accessToken &&
      (await evaluate(
        `!document.querySelector('[data-user-code]') && document.querySelector('[data-login]')?.textContent === 'octocat'`,
      )) &&
      netFake.auth.requests.length === requestsAfterCancel,
  );

  await clickButton('Sign out');
  step(
    'Sign out deletes the tokens and says how to revoke the access on GitHub',
    (await until(`!!document.querySelector('[data-signed-out]')`, 5000)) &&
      (await stored('oauth')) === null &&
      (await evaluate(
        `[...document.querySelectorAll('[data-signed-out] a')].some((a) => a.href === ${JSON.stringify(`https://github.com/settings/connections/applications/${CLIENT_ID}`)})`,
      )),
  );
  step('...and the badge clears', await until(`browser.action.getBadgeText({}).then((t) => t === '')`, 10_000));

  // The history outlives the sign-out: the notice says so, and deletes it on request (asking first).
  const leftBehind = (await historyRecords()).length;
  const signedOutText = `(document.querySelector('[data-signed-out-history]')?.textContent.replace(/\\s+/g, ' ') ?? '')`;
  step(
    '...and says the history is still stored, with its private-repository titles, until deleted or aged out',
    leftBehind > 0 &&
      (await until(`${signedOutText}.includes('${leftBehind} thread(s)')`, 5000)) &&
      /private repositories/.test(await evaluate(signedOutText)) &&
      /until you delete it, or until a thread has gone 365 day\(s\)/.test(await evaluate(signedOutText)),
    `${leftBehind} records`,
  );
  console.log(`  screenshot: ${await screenshot('options-signed-out-history')}`);
  const clickInNotice = (label) =>
    evaluate(
      `([...document.querySelectorAll('[data-signed-out] button')].find((b) => b.textContent.trim() === ${JSON.stringify(label)}).click(), true)`,
    );
  await clickInNotice('Delete the history');
  step(
    '...Delete the history asks first, in the page',
    await until(
      `!!document.querySelector('[data-signed-out-confirm]')?.textContent.includes('Delete all ${leftBehind} thread(s)')`,
      3000,
    ),
  );
  await clickInNotice('Cancel');
  await wait(200);
  step(
    '...Cancel keeps it',
    (await evaluate(`!document.querySelector('[data-signed-out-confirm]')`)) &&
      (await historyRecords()).length === leftBehind,
  );
  await clickInNotice('Delete the history');
  await until(`!!document.querySelector('[data-signed-out-confirm]')`, 3000);
  await clickInNotice('Delete');
  step(
    '...Delete deletes it, and the history section below shows it at once',
    (await until(`!!document.querySelector('[data-signed-out-deleted]')?.textContent.includes('was deleted')`, 5000)) &&
      (await until(`${historySection}.textContent.includes('Nothing stored')`, 5000)) &&
      (await evaluate(`!document.querySelector('[data-signed-out-history]')`)) &&
      (await historyRecords()).length === 0 &&
      (await evaluate(`browser.storage.local.get('historyEnabled').then((r) => r.historyEnabled !== false)`)),
  );
}

// Fixtures: nothing below needs the token, and the settings page embedded in about:addons (last
// step) makes its GET /user from a browser the BiDi intercept doesn't cover, so with a token set
// that one request would go to the real api.github.com (and with a sign-in, a refresh could go to
// the real github.com). The sign-in was signed out above; drop the token too while still on an
// extension page. (The in-page tests next store it again, and sign out at their end.)
if (fixtures) await setStored({ token: '' });

// ---------------------------------------------------------------- the inbox in github.com/notifications

// Fixtures only: the stand-in pages must be signed in as the extension's account. Every github.com
// document is a stand-in (github-standin.mjs) with GitHub's structure and its real CSP header, so
// no page script runs in it: what reaches the page is seen by listeners this test adds to it
// (script.evaluate and preload scripts run in the page's own realm, as GitHub's script would).
if (netFake) {
  const INBOX = 'https://github.com/notifications';
  /** In the page: the inbox's shadow root, or null. */
  const SHADOW = `document.querySelector('ghni-inbox')?.shadowRoot`;
  const waitFor = async (fn, ms = 20_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await wait(200)) {
      try {
        if (await fn()) return true;
      } catch {} // between documents
    }
    return false;
  };
  const untilIn = (context, expression, ms) => waitFor(() => evaluateIn(context, expression), ms);
  /** Load `url` in `context` and wait for the document that answers to be it, and loaded. */
  const load = async (context, url) => {
    await send('browsingContext.navigate', { context, url, wait: 'complete' });
    await untilIn(context, `location.href === ${JSON.stringify(url)} && document.readyState === 'complete'`, 10_000);
  };
  const drawn = (context) => evaluateIn(context, `!!${SHADOW}?.querySelector('[data-inbox-root] header')`);
  /** GitHub's page as it came: no inbox, its list shown and in place. */
  const untouched = (context) =>
    evaluateIn(
      context,
      `!document.querySelector('ghni-inbox') && !document.documentElement.classList.contains('ghni-inpage') &&
       getComputedStyle(document.querySelector('main')).display !== 'none' && document.querySelector('main').childElementCount > 0`,
    );

  // The account's login is published for the content scripts (storage.local) once a credential is stored.
  await setStored({ token });
  step(
    "the background publishes the account's login for github.com's content scripts",
    await until(`browser.storage.local.get('inboxLogin').then((r) => r.inboxLogin === 'octocat')`, 10_000),
  );

  // A tab in a container (a WebDriver BiDi user context), so that where opened tabs land can be checked.
  const { userContext } = await send('browser.createUserContext', {});
  const { context: gh } = await send('browsingContext.create', { type: 'tab', userContext });
  // In every document of this tab, before the page's own script would run: note every state of
  // GitHub's <main> as it is added and changed, and every key the page gets (GitHub listens on the
  // document).
  await send('script.addPreloadScript', {
    contexts: [gh],
    functionDeclaration: `() => {
      window.__mainShown = [];
      window.__keys = [];
      document.addEventListener('keydown', (e) => window.__keys.push(e.key));
      new MutationObserver(() => {
        const main = document.querySelector('main');
        if (main) window.__mainShown.push(getComputedStyle(main).display !== 'none' && !!main.offsetParent);
      }).observe(document, { childList: true, subtree: true, attributes: true });
    }`,
  });
  await load(gh, INBOX);
  step('the inbox is drawn in github.com/notifications', await waitFor(() => drawn(gh)));
  const rowsInPage = `${SHADOW}.querySelectorAll('[data-row]').length`;
  step('...with the rows from GitHub (the fake)', await untilIn(gh, `${rowsInPage} > 0`));
  const page = JSON.parse(
    await evaluateIn(
      gh,
      `JSON.stringify((() => {
        const host = document.querySelector('ghni-inbox');
        const main = document.querySelector('main');
        const root = host.shadowRoot.querySelector('[data-inbox-root]');
        const icon = root.querySelector('header img');
        return {
          beforeMain: host.nextElementSibling === main && host.parentElement === document.querySelector('.application-main'),
          mainHidden: getComputedStyle(main).display === 'none',
          mainEmpty: main.childElementCount === 0 && !document.querySelector('[data-hotkey]'),
          everShown: window.__mainShown.some(Boolean),
          seen: window.__mainShown.length,
          sticky: getComputedStyle(root.querySelector('header')).position,
          font: getComputedStyle(root).fontFamily,
          icon: icon?.complete && icon.naturalWidth > 0,
          title: document.title,
        };
      })())`,
    ),
  );
  step(
    "...in a shadow root before GitHub's <main>, which is hidden from the first moment and emptied",
    page.beforeMain && page.mainHidden && page.mainEmpty && !page.everShown && page.seen > 0,
    JSON.stringify(page),
  );
  step(
    "...styled under GitHub's Content-Security-Policy, with the extension's icon, and the count in the title",
    page.sticky === 'sticky' &&
      /Segoe UI|Noto Sans/.test(page.font) &&
      page.icon &&
      /^\(\d+\) Notifications$/.test(page.title),
    `${page.sticky}, icon ${page.icon}, ${page.title}`,
  );
  console.log(
    `  screenshot: ${await (
      async () => {
        const { data } = await send('browsingContext.captureScreenshot', { context: gh, origin: 'viewport' });
        const file = join(SHOTS, `in-page${dark ? '-dark' : ''}.png`);
        writeFileSync(file, Buffer.from(data, 'base64'));
        return file;
      }
    )()}`,
  );

  // GitHub's theme, not the OS's: light, dark, and auto (the OS's: this run's `dark`).
  const background = (mode) =>
    evaluateIn(
      gh,
      `(document.documentElement.setAttribute('data-color-mode', '${mode}'),
        new Promise((r) => setTimeout(r, 50)).then(() => getComputedStyle(${SHADOW}.querySelector('[data-inbox-root]')).backgroundColor))`,
    );
  const LIGHT = 'rgb(255, 255, 255)';
  const DARK = 'rgb(13, 17, 23)';
  const themes = [await background('dark'), await background('light'), await background('auto')];
  step(
    "the palette follows GitHub's theme: dark, light, and auto (the OS's)",
    themes[0] === DARK && themes[1] === LIGHT && themes[2] === (dark ? DARK : LIGHT),
    themes.join(' / '),
  );

  // Keys.
  const inbox = (expr) => evaluateIn(gh, `(() => { const r = ${SHADOW}; return ${expr}; })()`);
  const focusedRow = () => inbox(`r.querySelector('[data-row][data-focused]')?.dataset.row ?? null`);
  const pageKeys = async () => JSON.parse(await evaluateIn(gh, `JSON.stringify(window.__keys.splice(0))`));
  await evaluateIn(gh, `(document.activeElement?.blur(), window.__keys.length = 0, true)`);
  const first = await focusedRow();
  await keyIn(gh, 'j');
  const second = await focusedRow();
  step(
    "an inbox key is the inbox's, and GitHub's page never sees it",
    first !== null && second !== null && second !== first && (await pageKeys()).length === 0,
    `${first} -> ${second}`,
  );
  await keyIn(gh, 'g');
  await keyIn(gh, 'k');
  step(
    "g and the key after it are GitHub's (its chords), even where the inbox has that key",
    (await focusedRow()) === second && JSON.stringify(await pageKeys()) === '["g","k"]',
  );
  await keyIn(gh, '/');
  for (const ch of 'zzq') await keyIn(gh, ch);
  step(
    "typing in the inbox's filter stays in the inbox",
    (await inbox(`r.activeElement?.matches('input[type=search]') && r.activeElement.value === 'zzq'`)) &&
      (await pageKeys()).length === 0,
  );
  await keyIn(gh, 'Escape');
  await inbox(
    `(() => { const i = r.querySelector('input[type=search]'); i.value = ''; i.dispatchEvent(new Event('input')); return true; })()`,
  );
  await evaluateIn(gh, `(document.getElementById('gh-search').focus(), true)`);
  const beforeField = await focusedRow();
  await keyIn(gh, 'j');
  step(
    "a key typed in one of GitHub's own fields is GitHub's: the inbox doesn't act on it",
    (await focusedRow()) === beforeField &&
      (await pageKeys()).includes('j') &&
      (await evaluateIn(gh, `document.getElementById('gh-search').value === 'j'`)),
  );
  await evaluateIn(gh, `(document.activeElement.blur(), true)`);
  // Done, through the background, to the fake.
  await untilIn(gh, `!!${SHADOW}.querySelector('[data-row][data-focused]')`, 5000);
  const doneId = await focusedRow();
  await keyIn(gh, 'e');
  step(
    'e marks the focused thread done, in GitHub (the fake)',
    await waitFor(() => netFake.threads.find((t) => t.id === doneId)?.done === true, 10_000),
    doneId,
  );
  step('...and the page never saw the e', !(await pageKeys()).includes('e'));

  // A click on a row while some of its text is selected is a selection, not a click (Firefox's
  // getSelection() sees into the shadow root).
  const tabsIn = async () =>
    (await allContexts()).filter((c) => c.url.startsWith('https://github.com/') && c.context !== gh);
  const tabsBefore = (await tabsIn()).length;
  const rowId = await focusedRow();
  const selected = await inbox(`(() => {
    const walk = document.createTreeWalker(r.querySelector('[data-row="${rowId}"]'), NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (n.textContent.trim().length > 3 ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP),
    });
    const text = walk.nextNode();
    getSelection().setBaseAndExtent(text, 0, text, Math.min(4, text.textContent.length));
    const s = getSelection().toString();
    r.querySelector('[data-row="${rowId}"]').click();
    return s;
  })()`);
  await wait(800);
  step(
    'a click on a row with text selected in it opens nothing',
    selected.length > 0 && (await tabsIn()).length === tabsBefore,
    JSON.stringify(selected),
  );
  await evaluateIn(gh, `(getSelection().removeAllRanges(), true)`);
  await inbox(`(r.querySelector('[data-row="${rowId}"]').click(), true)`);
  let opened = [];
  await waitFor(async () => {
    opened = await tabsIn();
    return opened.length > tabsBefore;
  }, 10_000);
  const openedTab = opened.at(-1);
  step(
    'a row opened from a tab in a container opens in the same container',
    openedTab?.userContext === userContext && openedTab.userContext !== 'default',
    `${openedTab?.url} in ${openedTab?.userContext}`,
  );
  if (openedTab) await send('browsingContext.close', { context: openedTab.context });
  await send('browsingContext.activate', { context: gh });

  // The page replaces its body (a Turbo render): the same element goes back, with its state.
  await inbox(
    `(() => { const i = r.querySelector('input[type=search]'); i.value = 'keep me'; i.dispatchEvent(new Event('input')); return true; })()`,
  );
  await evaluateIn(gh, `(document.querySelector('ghni-inbox').__mark = 'same', true)`);
  const replaceBody = (path) =>
    evaluateIn(
      gh,
      `(() => {
        const doc = new DOMParser().parseFromString(${JSON.stringify(standInBody({ path, title: 'GitHub' }))}, 'text/html');
        document.body.replaceWith(document.adoptNode(doc.body));
        return true;
      })()`,
    );
  await replaceBody('/notifications');
  await wait(300);
  const afterRender = JSON.parse(
    await evaluateIn(
      gh,
      `JSON.stringify((() => {
        const host = document.querySelector('ghni-inbox');
        const main = document.querySelector('main');
        return {
          same: host?.__mark === 'same',
          before: host?.nextElementSibling === main,
          empty: main.childElementCount === 0,
          filter: host?.shadowRoot.querySelector('input[type=search]').value,
          shown: window.__mainShown.some(Boolean),
        };
      })())`,
    ),
  );
  step(
    'the body replaced under it: the same element back before the new <main>, which is emptied and never shown',
    afterRender.same &&
      afterRender.before &&
      afterRender.empty &&
      afterRender.filter === 'keep me' &&
      !afterRender.shown,
    JSON.stringify(afterRender),
  );

  // GitHub's own navigation away and back, in the same document.
  await evaluateIn(gh, `(history.pushState({}, '', '/octo/other'), true)`);
  await replaceBody('/octo/other');
  await evaluateIn(gh, `(document.dispatchEvent(new Event('turbo:load')), true)`);
  await wait(300);
  step(
    "leaving /notifications in the page takes the inbox out, and GitHub's next page is shown",
    await evaluateIn(
      gh,
      `!document.querySelector('ghni-inbox') && !document.documentElement.classList.contains('ghni-inpage') &&
       getComputedStyle(document.querySelector('main')).display !== 'none'`,
    ),
  );
  // As Turbo does it: the visit is announced, the address changes, the new page is about to be drawn, then is.
  await evaluateIn(
    gh,
    `(window.__mainShown.length = 0,
      document.dispatchEvent(new CustomEvent('turbo:before-visit', { detail: { url: ${JSON.stringify(INBOX)} } })),
      history.pushState({}, '', '/notifications'),
      document.dispatchEvent(new CustomEvent('turbo:before-render', { detail: {} })),
      true)`,
  );
  await replaceBody('/notifications');
  await evaluateIn(gh, `(document.dispatchEvent(new Event('turbo:load')), true)`);
  await wait(300);
  step(
    '...and coming back puts the same element back, with its state',
    await evaluateIn(
      gh,
      `document.querySelector('ghni-inbox')?.__mark === 'same' &&
       document.querySelector('ghni-inbox').shadowRoot.querySelector('input[type=search]').value === 'keep me' &&
       document.querySelector('main').childElementCount === 0 && !window.__mainShown.some(Boolean)`,
    ),
  );
  await inbox(
    `(() => { const i = r.querySelector('input[type=search]'); i.value = ''; i.dispatchEvent(new Event('input')); return true; })()`,
  );

  // Hidden (another tab in front), it loads when the background's poll says the unread list changed.
  const { context: front } = await send('browsingContext.create', { type: 'tab' });
  step('(the github.com tab is hidden)', (await evaluateIn(gh, 'document.visibilityState')) === 'hidden');
  const listedNow = JSON.parse(
    await inbox(`JSON.stringify([...r.querySelectorAll('[data-row]')].map((x) => x.dataset.row))`),
  );
  const arriving = netFake.threads.find((t) => !t.unread && !t.done && !listedNow.includes(t.id));
  assert.ok(arriving, 'no read thread left to make unread');
  Object.assign(arriving, { unread: true, updated_at: new Date().toISOString() });
  await evaluate(`browser.runtime.sendMessage({ type: 'poll' }).then(() => true)`);
  step(
    'a hidden in-page inbox loads when the background says the unread list changed',
    await untilIn(gh, `!!${SHADOW}.querySelector('[data-row="${arriving.id}"]')`, 10_000),
  );

  // The toolbar button's way (here from the settings page's link): the inbox already open comes to
  // the front (it is behind another tab now).
  // (The tab may be on the settings page already: wait for the new document, not the old one.)
  await evaluate(`(window.__left = true)`);
  await goExt('options.html');
  const openInboxLink = `[...document.querySelectorAll('button')].find((b) => b.textContent.includes('Open the inbox'))`;
  await until(`!window.__left && !!${openInboxLink}`, 10_000);
  await evaluate(`(${openInboxLink}.click(), true)`);
  step(
    "the settings page's Open the inbox brings the in-page inbox to the front",
    await untilIn(gh, `document.visibilityState === 'visible'`, 5000),
  );
  await send('browsingContext.close', { context: front });

  // The History view: its own entry (#history), Back leaves it, and a load on it starts in it.
  await evaluateIn(gh, `(document.activeElement?.blur(), true)`);
  await keyIn(gh, 'h');
  step(
    'h opens the History view, at github.com/notifications#history',
    await untilIn(gh, `location.hash === '#history' && !!${SHADOW}.querySelector('[data-history]')`, 5000),
  );
  await send('browsingContext.traverseHistory', { context: gh, delta: -1 });
  step(
    '...Back leaves it',
    await untilIn(
      gh,
      `location.hash === '' && !${SHADOW}.querySelector('[data-history]') && !!${SHADOW}.querySelector('[data-row]')`,
      5000,
    ),
  );
  await load(gh, `${INBOX}?from=test#history`);
  step(
    '...and a load on #history starts in it',
    await untilIn(gh, `!!${SHADOW}?.querySelector('[data-history]')`, 10_000),
  );
  await load(gh, INBOX);

  // Elsewhere on github.com, in a document without the inbox's script: a click on a link to
  // /notifications, and GitHub's in-page arrival there, become full loads.
  const { context: other } = await send('browsingContext.create', { type: 'tab', userContext });
  const docsFor = () => githubDocs.filter((d) => d.startsWith('GET /notifications')).length;
  await load(other, 'https://github.com/octo/other');
  await evaluateIn(other, `(window.__old = true, true)`);
  let docs = docsFor();
  await evaluateIn(other, `(document.getElementById('gh-bell').click(), true)`);
  step(
    'a click on a /notifications link elsewhere on github.com is a full load, into the inbox',
    (await untilIn(
      other,
      `!window.__old && location.pathname === '/notifications' && !!${SHADOW}?.querySelector('[data-row]')`,
      10_000,
    )) && docsFor() === docs + 1,
  );
  await load(other, 'https://github.com/octo/other');
  docs = docsFor(); // before it is set off: the reload may be under way by the time this returns
  await evaluateIn(
    other,
    `(window.__old = true, history.pushState({}, '', '/notifications'), dispatchEvent(new PopStateEvent('popstate')), true)`,
  );
  step(
    'arriving on /notifications in a document without the inbox script reloads into the inbox, once',
    (await untilIn(other, `!window.__old && !!${SHADOW}?.querySelector('[data-row]')`, 10_000)) &&
      (await wait(1000)) === undefined &&
      docsFor() === docs + 1,
  );

  // Where it is not drawn, GitHub's page is left as it is.
  standInAs.login = 'someone-else';
  await load(other, `${INBOX}?as=other`);
  await wait(500);
  step('not drawn where GitHub is signed in as another account', await untouched(other));
  standInAs.login = 'octocat';
  await load(other, `${INBOX}?native=1`);
  await wait(500);
  const native1 = await untouched(other);
  await load(other, INBOX);
  await wait(500);
  step('not drawn with ?native=1, and that sticks for the tab', native1 && (await untouched(other)));
  await load(other, `${INBOX}?native=0`);
  step('...until ?native=0', await waitFor(() => drawn(other)));
  await evaluate(`browser.storage.local.set({ takeover: false }).then(() => true)`);
  step(
    'turning the takeover setting off while it is drawn gives GitHub its page back',
    await waitFor(() => untouched(other), 10_000),
  );
  await load(other, `${INBOX}?takeover=off`);
  await wait(500);
  step('not drawn with the takeover setting off', await untouched(other));
  await evaluate(`browser.storage.local.set({ takeover: true }).then(() => true)`);
  await send('browsingContext.close', { context: other });

  // Signed out while it is open: GitHub's page comes back; and with no credential it isn't drawn.
  await setStored({ token: '' });
  step('signing out while it is open gives GitHub its page back', await waitFor(() => untouched(gh), 10_000));
  await load(gh, `${INBOX}?signed=out`);
  await wait(500);
  step('not drawn with no credential', await untouched(gh));
  await send('browsingContext.close', { context: gh });
  await send('browser.removeUserContext', { userContext });
}

if (!netFake) console.log('  (the inbox in github.com/notifications is checked in fixtures runs only)');

// ---------------------------------------------------------------- about:addons

// Settings should also be reachable from the add-on's page in about:addons (Preferences tab).
await navigate('about:addons');
await evaluate(
  `(gViewController.loadView('addons://detail/' + encodeURIComponent(${JSON.stringify(EXT_ID)}) + '/preferences'), true)`,
);
let prefsShown = false;
for (let i = 0; i < 50 && !prefsShown; i++, await wait(200)) {
  prefsShown = await evaluate(`(() => {
    const b = document.querySelector('inline-options-browser browser');
    return !!b && b.currentURI?.spec === '${BASE}/options.html' && b.getBoundingClientRect().height > 200;
  })()`);
}
step('about:addons shows the settings under Preferences', prefsShown);
await wait(1500);
console.log(`  screenshot: ${await screenshot('addons-preferences')}`);

// The inbox's requests are the background's: they must have come through the second hook, or
// they went out to GitHub unseen.
step(
  "the background's requests went through the network hook too",
  hooked.background > 0,
  `${hooked.page} from pages, ${hooked.background} from the background`,
);

console.log(
  fixtures
    ? '\nrecorded by the in-page guard (then answered by the fake):'
    : '\nintercepted by in-page guard (not sent):',
);
for (const m of recorded) console.log(`  ${m}`);
console.log('blocked at network level:', blocked.length ? blocked : 'none');
ws.close();
process.exit(0);
