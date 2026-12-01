<script lang="ts">
  import { onMount } from 'svelte';
  import { browser } from 'wxt/browser';
  import { GitHub } from '../../lib/api';
  import { DEFAULTS, getSettings, inboxUrl, type Settings, setSettings } from '../../lib/settings';

  const ORIGINS = ['https://api.github.com/*', 'https://github.com/*'];
  const TOKEN_BASE = 'https://github.com/settings/tokens/new?description=Notification%20Inbox%20(Firefox)';
  /** Everything the inbox needs. */
  const TOKEN_URL = `${TOKEN_BASE}&scopes=notifications`;
  /** Opt-in: classic `repo` is full read/write on every private repository, used here only to read state. */
  const TOKEN_URL_REPO = `${TOKEN_BASE}&scopes=notifications,repo`;

  let s = $state<Settings>({ ...DEFAULTS });
  let tokenInput = $state('');
  let tokenStatus = $state<{ text: string; ok?: boolean }>({ text: '' });
  let savedMsg = $state('');
  let hasPerms = $state(true);

  async function checkPerms() {
    hasPerms = await browser.permissions.contains({ origins: ORIGINS });
  }

  async function grant() {
    await browser.permissions.request({ origins: ORIGINS });
    checkPerms();
  }

  async function testToken(token: string) {
    if (!token) {
      tokenStatus = { text: 'No token set.', ok: false };
      return;
    }
    tokenStatus = { text: 'Testing…' };
    try {
      const { login, scopes } = await new GitHub(token).user();
      if (!scopes.length && token.startsWith('github_pat_')) {
        tokenStatus = {
          text: `Authenticated as ${login}, but this is a fine-grained token; the notifications API needs a classic one.`,
          ok: false,
        };
        return;
      }
      const ok = scopes.includes('notifications') || scopes.includes('repo');
      tokenStatus = {
        text: `✓ Authenticated as ${login} (scopes: ${scopes.join(', ') || 'none'})${ok ? '' : ': missing the "notifications" scope!'}`,
        ok,
      };
    } catch (e) {
      tokenStatus = { text: `✗ ${(e as Error).message}`, ok: false };
    }
  }

  async function saveToken() {
    const token = tokenInput.trim();
    await setSettings({ token });
    testToken(token);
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

  onMount(async () => {
    s = await getSettings();
    tokenInput = s.token;
    checkPerms();
    if (s.token) testToken(s.token);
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

  <section class="mb-4 rounded-lg border border-line p-4">
    <h2 class="mb-2 text-base font-semibold">GitHub token</h2>
    <p class="mb-3">
      The notifications API needs a <strong>classic</strong> personal access token (fine-grained tokens can't read
      notifications). The <code>notifications</code> scope is all the inbox needs.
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
    <div class="flex gap-2">
      <input
        bind:value={tokenInput}
        type="password"
        class="field flex-1 font-mono text-[0.875rem]"
        placeholder="ghp_…"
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
    <p class="text-xs text-muted">Stored only in this browser profile's extension storage and sent only to api.github.com.</p>
  </section>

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
      Replace <code>github.com/notifications</code> with this inbox (bell icon, <kbd>g</kbd> <kbd>n</kbd>, direct links)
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
      Clicking a notification opens it in a background tab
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

  <button type="button" class="link-btn" onclick={() => browser.tabs.create({ url: inboxUrl() })}>Open the inbox →</button>
</main>
