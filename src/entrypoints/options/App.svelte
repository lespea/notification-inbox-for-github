<script lang="ts">
  import { onMount } from 'svelte';
  import { browser } from 'wxt/browser';
  import HistorySettings from '../../components/HistorySettings.svelte';
  import LeftoverHistory from '../../components/LeftoverHistory.svelte';
  import SignIn from '../../components/SignIn.svelte';
  import { GitHub, parseTokenExpiration } from '../../lib/api';
  import { SHOW_INBOX_MESSAGE } from '../../lib/inbox-relay';
  import { getCredential, getPat, onCredentialsChanged, savePat } from '../../lib/session';
  import { DEFAULTS, getSettings, type Settings, setSettings } from '../../lib/settings';

  const ORIGINS = ['https://api.github.com/*', 'https://github.com/*'];
  const TOKEN_BASE = 'https://github.com/settings/tokens/new?description=Notification%20Inbox%20(Firefox)';
  /** Everything the inbox needs. */
  const TOKEN_URL = `${TOKEN_BASE}&scopes=notifications`;
  /** Opt-in: classic `repo` is full read/write on every private repository, used here only to read state. */
  const TOKEN_URL_REPO = `${TOKEN_BASE}&scopes=notifications,repo`;
  /** The user's classic tokens on GitHub: regenerate one with an expiration date, or delete it. */
  const TOKENS_URL = 'https://github.com/settings/tokens';

  let s = $state<Settings>({ ...DEFAULTS });
  /** The saved personal access token ('' for none): tested, and hinted at by its last characters. */
  let pat = $state('');
  /** Only ever what the user typed: the stored token is never put back into the page. */
  let tokenInput = $state('');
  /** `neverExpires`: the token works, and GitHub says it has no expiration date. */
  let tokenStatus = $state<{ text: string; ok?: boolean; neverExpires?: boolean }>({ text: '' });
  let savedMsg = $state('');
  let hasPerms = $state(true);
  /** The personal access token section is folded away unless a token is saved. */
  let patOpen = $state(false);
  /**
   * Bumped when one section of this page deletes the history, so the other one (the sign-out notice
   * and the history section both say how much is stored) reads it again.
   */
  let historyRev = $state(0);
  const historyChanged = () => historyRev++;
  /**
   * Removing the token signed out of everything: like the sign-out notice, say what history it
   * left behind. Until a credential is back (saved here, a sign-in, or another page).
   */
  let tokenRemoved = $state(false);

  async function checkPerms() {
    hasPerms = await browser.permissions.contains({ origins: ORIGINS });
    return hasPerms;
  }

  async function grant() {
    await browser.permissions.request({ origins: ORIGINS });
    checkPerms();
  }

  /**
   * Enough to recognise the stored token without showing it: its type prefix (`ghp_`, …) and last
   * 4 characters. Anything too short to be a real GitHub token gets no tail at all.
   */
  function maskToken(token: string) {
    const prefix = /^(?:gh[a-z]_|github_pat_)/.exec(token)?.[0] ?? '';
    const tail = token.length >= 20 ? token.slice(-4) : '';
    return `${prefix}…${tail}`;
  }
  const tokenHint = $derived(pat ? maskToken(pat) : '');

  /** "30 December 2026" for the expiration GitHub reports; what it sent, if that isn't a date known here. */
  function expirationText(header: string) {
    const ms = parseTokenExpiration(header);
    return ms === null
      ? header
      : new Date(ms).toLocaleDateString([], { year: 'numeric', month: 'long', day: 'numeric' });
  }

  /** Bumped whenever the status is set from elsewhere, so a slower, older test can't overwrite it. */
  let testSeq = 0;
  async function testToken(token: string) {
    const seq = ++testSeq;
    if (!token) {
      tokenStatus = { text: 'No token set.', ok: false };
      return;
    }
    tokenStatus = { text: 'Testing…' };
    let status: typeof tokenStatus;
    try {
      const { login, scopes, expiration } = await new GitHub(token).user();
      if (!scopes.length && token.startsWith('github_pat_')) {
        status = {
          text: `Authenticated as ${login}, but this is a fine-grained token; the notifications API needs a classic one.`,
          ok: false,
        };
      } else {
        const ok = scopes.includes('notifications') || scopes.includes('repo');
        const expires = expiration === null ? '' : `, expires ${expirationText(expiration)}`;
        status = {
          text: `✓ Authenticated as ${login} (scopes: ${scopes.join(', ') || 'none'})${expires}${ok ? '' : ': missing the "notifications" scope!'}`,
          ok,
          neverExpires: expiration === null,
        };
      }
    } catch (e) {
      status = { text: `✗ ${(e as Error).message}`, ok: false };
    }
    if (seq === testSeq) tokenStatus = status;
  }

  async function saveToken() {
    const token = tokenInput.trim();
    if (token) {
      try {
        await savePat(token); // also signs out of a GitHub sign-in: one credential at a time
      } catch (e) {
        testSeq++;
        tokenStatus = { text: `✗ Could not save the token: ${(e as Error).message}`, ok: false };
        return;
      }
      pat = token;
      tokenInput = '';
      tokenRemoved = false;
    } else {
      // Nothing typed: never wipe the stored token, test it again. Read it fresh, since another
      // copy of this page (a tab and about:addons) may have changed it.
      pat = await getPat();
    }
    testToken(pat);
  }

  async function removeToken() {
    testSeq++;
    await savePat('');
    pat = '';
    tokenInput = '';
    tokenStatus = { text: '' };
    tokenRemoved = !(await getCredential());
  }

  let savedTimer: ReturnType<typeof setTimeout>;
  async function save(patch: Partial<Settings>) {
    await setSettings(patch);
    savedMsg = 'Saved.';
    clearTimeout(savedTimer);
    savedTimer = setTimeout(() => (savedMsg = ''), 1500);
  }

  function saveNumber(key: 'repoCap' | 'pollMinutes', el: HTMLInputElement) {
    const v = Math.round(Number(el.value));
    if (Number.isFinite(v) && v >= Number(el.min) && v <= Number(el.max)) save({ [key]: v });
  }

  /** Signing in removed the saved token. */
  async function signedIn() {
    testSeq++;
    pat = await getPat();
    tokenInput = '';
    tokenStatus = { text: '' };
    tokenRemoved = false;
  }

  onMount(() =>
    onCredentialsChanged(async () => {
      if (tokenRemoved && (await getCredential())) tokenRemoved = false;
    }),
  );

  onMount(async () => {
    [s, pat] = await Promise.all([getSettings(), getPat()]);
    patOpen = pat !== '';
    checkPerms();
    if (pat) testToken(pat);
  });
</script>

<main class="mx-auto max-w-3xl px-5 pt-6 pb-16">
  <h1 class="mb-5 text-2xl font-semibold">Notification Inbox settings</h1>

  {#if !hasPerms}
    <section class="mb-4 rounded-lg bg-danger-bg p-4 text-danger-fg">
      <p class="mb-3">
        Firefox hasn't granted access to <code>github.com</code> / <code>api.github.com</code> yet. The extension can't do
        anything without it.
      </p>
      <button type="button" class="btn" onclick={grant}>Grant access</button>
    </section>
  {/if}

  <SignIn
    {hasPerms}
    {checkPerms}
    {grant}
    hasPat={pat !== ''}
    onSignedIn={signedIn}
    {historyRev}
    onHistoryDeleted={historyChanged}
  />

  <details class="mb-4 rounded-lg border border-line p-4" bind:open={patOpen} data-pat>
    <summary class="cursor-pointer text-base font-semibold">Advanced: use a personal access token instead</summary>
    <p class="mt-3 mb-3">
      For when signing in isn't an option, such as an organization that won't approve the extension's OAuth app. Saving
      a token here replaces a GitHub sign-in. The notifications API needs a <strong>classic</strong> personal access
      token (fine-grained tokens can't read notifications). The <code>notifications</code> scope is all the inbox needs.
      <a href={TOKEN_URL} target="_blank" rel="noopener">Create one →</a>
    </p>
    <div class="mb-3 rounded-md border border-line bg-subtle p-3 text-[0.875rem]">
      <p class="mb-1 font-semibold">Optional: state icons for private repositories</p>
      <p class="mb-1">
        With <code>notifications</code> alone, notifications from private repositories are listed but without their
        open/merged/closed icon and author. Reading those needs the <code>repo</code> scope.
      </p>
      <p class="mb-1">
        <strong>Warning:</strong> <code>repo</code> gives the token full read <em>and write</em> access to every private
        repository you can reach (code, issues, pull requests, settings), and the token is stored unencrypted in this
        browser profile. The extension only uses it to read issue and pull request state. Leave it out unless you want
        those icons.
      </p>
      <a href={TOKEN_URL_REPO} target="_blank" rel="noopener">Create a token with <code>notifications</code> + <code>repo</code> →</a>
    </div>
    {#if pat}
      <p class="mb-2 flex flex-wrap items-center gap-2">
        <span>A token is saved: <code data-token-hint>{tokenHint}</code></span>
        <button type="button" class="btn btn-sm" onclick={removeToken}>Remove token</button>
      </p>
    {:else if tokenRemoved}
      <LeftoverHistory framed {historyRev} onHistoryDeleted={historyChanged} />
    {/if}
    <div class="flex flex-wrap gap-2">
      <input
        bind:value={tokenInput}
        type="password"
        class="field min-w-48 flex-1 font-mono text-[0.875rem]"
        aria-label={pat ? 'New GitHub token' : 'GitHub token'}
        placeholder={pat ? 'Paste a new token to replace it' : 'ghp_…'}
        autocomplete="off"
        spellcheck="false"
        onkeydown={(e) => e.key === 'Enter' && saveToken()}
      />
      <button type="button" class="btn" onclick={saveToken}>Save &amp; test</button>
    </div>
    <p
      class="mt-2 min-h-5 text-[0.875rem] {tokenStatus.ok === true ? 'text-open' : tokenStatus.ok === false ? 'text-closed' : ''}"
    >
      {tokenStatus.text}
    </p>
    {#if tokenStatus.neverExpires}
      <p class="mb-2 rounded-md border border-line bg-subtle p-3 text-[0.875rem]" data-token-never-expires>
        <strong>This token has no expiration date.</strong> A copy of it keeps working until you delete the token on
        GitHub. Consider replacing it with one that expires
        (<a href={TOKENS_URL} target="_blank" rel="noopener">your tokens on GitHub →</a>), or signing in with GitHub
        above, where the token in use is replaced every few hours.
      </p>
    {/if}
    <p class="text-xs text-muted">
      Kept only in this browser profile, in the extension's own database: not encrypted, but out of reach of web pages
      and of the script the extension runs in github.com pages. Sent only to api.github.com.
    </p>
  </details>

  <HistorySettings {historyRev} onHistoryDeleted={historyChanged} />

  <section class="mb-4 space-y-2 rounded-lg border border-line p-4">
    <h2 class="mb-2 text-base font-semibold">Behaviour</h2>
    <fieldset class="mb-3 space-y-1">
      <legend class="mb-1">How do you clear notifications?</legend>
      <label class="block">
        <input type="radio" name="workflow" value="done" bind:group={s.workflow} onchange={() => save({ workflow: s.workflow })} />
        <strong>Done</strong> (archive). No "mark read" anywhere; anything you open stays listed until you mark it done.
      </label>
      <label class="block">
        <input type="radio" name="workflow" value="read" bind:group={s.workflow} onchange={() => save({ workflow: s.workflow })} />
        <strong>Mark read</strong>. The inbox shows unread notifications; Done is still available.
      </label>
    </fieldset>
    <label class="block">
      <input type="checkbox" bind:checked={s.takeover} onchange={() => save({ takeover: s.takeover })} />
      Show this inbox in <code>github.com/notifications</code> (bell icon, <kbd>g</kbd> <kbd>n</kbd>, direct links) where
      GitHub is signed in as the same account. <code>github.com/notifications?native=1</code> shows GitHub's own list.
    </label>
    {#if s.workflow === 'read'}
      <label class="block">
        <input type="checkbox" bind:checked={s.markReadOnOpen} onchange={() => save({ markReadOnOpen: s.markReadOnOpen })} />
        Mark a notification read when I open it
      </label>
    {/if}
    <label class="block">
      <input
        type="checkbox"
        bind:checked={s.openInBackground}
        onchange={() => save({ openInBackground: s.openInBackground })}
      />
      Clicking a notification, or pressing <kbd>Enter</kbd> on it, opens it in a background tab (<kbd>Shift</kbd>
      <kbd>Enter</kbd> goes to the tab)
    </label>
    <label class="block">
      Show up to
      <input
        type="number"
        class="field w-16 px-1.5 py-0.5"
        min="1"
        max="500"
        value={s.repoCap}
        onchange={(e) => saveNumber('repoCap', e.currentTarget)}
      />
      notifications per repo before "show more"
    </label>
    <label class="block">
      Check for new notifications every
      <input
        type="number"
        class="field w-16 px-1.5 py-0.5"
        min="1"
        max="60"
        value={s.pollMinutes}
        onchange={(e) => saveNumber('pollMinutes', e.currentTarget)}
      />
      minute(s)
    </label>
    <p class="min-h-5 text-[0.875rem] text-open">{savedMsg}</p>
  </section>

  <button type="button" class="link-btn" onclick={() => browser.runtime.sendMessage({ type: SHOW_INBOX_MESSAGE })}
    >Open the inbox →</button
  >
</main>
