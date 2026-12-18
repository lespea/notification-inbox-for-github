<script lang="ts">
  // The settings page's account section: "Sign in with GitHub" (OAuth device flow), the signed-in
  // state and sign out. It never holds a stored token: session.ts hands it the account without them.
  // Signing out leaves the notification history alone; the notice says it is there (LeftoverHistory).
  import { onMount } from 'svelte';
  import { GitHub } from '../lib/api';
  import type { AccountInfo } from '../lib/auth';
  import { AUTHORIZATION_URL, pollForToken, requestDeviceCode, signInErrorText, VERIFICATION_URL } from '../lib/oauth';
  import { completeSignIn, getAccount, onCredentialsChanged, signOut, tokenSource } from '../lib/session';
  import LeftoverHistory from './LeftoverHistory.svelte';

  interface Props {
    /** Firefox has granted the host permissions (sign-in needs github.com). */
    hasPerms: boolean;
    /** Checks them again; resolves to the answer. */
    checkPerms: () => Promise<boolean>;
    /** Asks the user for them. */
    grant: () => void;
    /** A pasted token is saved: signing in replaces it. */
    hasPat: boolean;
    /** Called after signing in, which removed the pasted token. */
    onSignedIn?: () => void;
    /** Changes when another part of the page deleted the history. */
    historyRev?: number;
    /** Called after the sign-out notice deleted the history. */
    onHistoryDeleted?: () => void;
  }
  let { hasPerms, checkPerms, grant, hasPat, onSignedIn, historyRev = 0, onHistoryDeleted }: Props = $props();

  type Phase =
    | { name: 'idle' }
    | { name: 'starting' }
    | { name: 'code'; userCode: string; expiresAt: number; offline: boolean }
    | { name: 'finishing' }
    | { name: 'failed'; text: string };

  let account = $state<AccountInfo | null>(null);
  let phase = $state<Phase>({ name: 'idle' });
  /** Signed in and choosing other scopes: the current sign-in stays in use until a new one succeeds. */
  let changing = $state(false);
  let wantRepo = $state(false);
  let check = $state<{ text: string; ok?: boolean }>({ text: '' });
  let signedOut = $state(false);
  let copied = $state(false);
  /** Ticks every second while a code is shown, for the countdown. */
  let now = $state(Date.now());

  const oauth = $derived(account?.kind === 'oauth' ? account : null);
  const busy = $derived(phase.name !== 'idle' && phase.name !== 'failed');
  const chooser = $derived(!busy && (!oauth || oauth.invalid || changing));
  const time = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const day = (ms: number) => new Date(ms).toLocaleDateString([], { year: 'numeric', month: 'long', day: 'numeric' });
  const countdown = $derived.by(() => {
    if (phase.name !== 'code') return '';
    const left = Math.max(0, Math.ceil((phase.expiresAt - now) / 1000));
    return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
  });

  let checkSeq = 0;
  /** Ask GitHub who the stored sign-in is and what it may do (which also renews it if that is due). */
  async function validate() {
    const seq = ++checkSeq;
    if (!oauth || oauth.invalid) {
      check = { text: '' };
      return;
    }
    check = { text: 'Checking…' };
    let status: typeof check;
    try {
      const { login, scopes } = await new GitHub(tokenSource()).user();
      const ok = scopes.includes('notifications') || scopes.includes('repo');
      status = {
        text: `✓ Authenticated as ${login} (scopes: ${scopes.join(', ') || 'none'})${ok ? '' : ': missing the "notifications" scope!'}`,
        ok,
      };
    } catch (e) {
      status = { text: `✗ ${(e as Error).message}`, ok: false };
    }
    if (seq === checkSeq) check = status;
  }

  async function load() {
    account = await getAccount();
    if (oauth && !oauth.invalid && !changing) wantRepo = oauth.scopes.includes('repo');
  }

  /** The sign-in in progress; aborting it stops the polling. */
  let attempt: AbortController | null = null;

  function cancel() {
    attempt?.abort();
    attempt = null;
    phase = { name: 'idle' };
  }

  async function start() {
    attempt?.abort();
    signedOut = false;
    // Without the github.com permission the request would fail as a bare network error: ask for
    // the permission instead (the page's "Grant access" prompt).
    if (!(await checkPerms())) return;
    const mine = new AbortController();
    attempt = mine;
    phase = { name: 'starting' };
    try {
      const device = await requestDeviceCode(wantRepo ? ['notifications', 'repo'] : ['notifications'], mine.signal);
      now = Date.now();
      phase = { name: 'code', userCode: device.userCode, expiresAt: now + device.expiresIn * 1000, offline: false };
      copied = false;
      const tokens = await pollForToken(device, {
        signal: mine.signal,
        onWait: (_seconds, offline) => {
          if (phase.name === 'code') phase.offline = offline;
        },
      });
      phase = { name: 'finishing' };
      // Only now does anything stored change: the new sign-in replaces the old one in one write.
      account = await completeSignIn(tokens);
      if (mine.signal.aborted) return;
      changing = false;
      phase = { name: 'idle' };
      onSignedIn?.();
      validate();
    } catch (e) {
      if (!mine.signal.aborted) phase = { name: 'failed', text: signInErrorText(e) };
    } finally {
      if (attempt === mine) attempt = null;
    }
  }

  async function copyCode() {
    if (phase.name !== 'code') return;
    try {
      await navigator.clipboard.writeText(phase.userCode);
      copied = true;
    } catch {
      copied = false; // the code is selectable; copy it by hand
    }
  }

  async function leave() {
    cancel();
    checkSeq++;
    await signOut();
    changing = false;
    check = { text: '' };
    await load();
    signedOut = true;
  }

  onMount(() => {
    load().then(validate);
    const tick = setInterval(() => {
      if (phase.name === 'code') now = Date.now();
    }, 1000);
    // Another copy of this page, an inbox tab or the background changed the credential.
    const offCredentials = onCredentialsChanged(() => {
      if (phase.name === 'finishing') return;
      const was = oauth && !oauth.invalid;
      load().then(() => {
        // Renewals happen in the background all the time; only a real change is checked again.
        if (!!(oauth && !oauth.invalid) !== !!was) validate();
      });
    });
    // Closing the page ends a sign-in in progress (nothing was stored; the code just expires).
    const onHide = () => attempt?.abort();
    window.addEventListener('pagehide', onHide);
    return () => {
      clearInterval(tick);
      offCredentials();
      window.removeEventListener('pagehide', onHide);
      attempt?.abort();
    };
  });
</script>

<section class="mb-4 rounded-lg border border-line p-4" data-sign-in>
  <h2 class="mb-2 text-base font-semibold">GitHub account</h2>

  {#if oauth}
    <p class="mb-1">Signed in as <strong data-login>{oauth.login}</strong></p>
    {#if oauth.invalid}
      <p class="mb-2 text-closed" data-reauth>
        GitHub no longer accepts this sign-in: it was not used for six months, the extension's access was revoked on
        GitHub, or a renewal was cut off part-way. Sign in again to go on.
      </p>
      <p class="mb-3 text-[0.875rem]" data-reauth-copy>
        The same happens when a copy of the sign-in's token is used somewhere else, because each one works only once.
        If none of the above fits, <a href={AUTHORIZATION_URL} target="_blank" rel="noopener">revoke the access on GitHub</a>
        before you sign in again: that makes every copy worthless.
      </p>
    {:else}
      <ul class="mb-2 text-[0.875rem] text-muted">
        <li>Access: <span class="text-fg" data-scopes>{oauth.scopes.join(', ') || 'none'}</span></li>
        <li>
          Token:
          {#if oauth.expiresAt !== null && oauth.renewable}
            renewed automatically every few hours (the current one is valid until {time(oauth.expiresAt)}){#if oauth.refreshExpiresAt !== null}.
              If Firefox isn't started with this profile before {day(oauth.refreshExpiresAt)}, you will have to sign in
              again{/if}.
          {:else if oauth.expiresAt !== null}
            valid until {time(oauth.expiresAt)}; it can't be renewed, so you will have to sign in again then.
          {:else}
            does not expire.
          {/if}
        </li>
      </ul>
      <p
        class="mb-2 min-h-5 text-[0.875rem] {check.ok === true ? 'text-open' : check.ok === false ? 'text-closed' : ''}"
        data-sign-in-status
      >
        {check.text}
      </p>
    {/if}
    {#if !busy}
      <p class="mb-3 flex flex-wrap items-center gap-2">
        {#if !oauth.invalid && !changing}
          <button type="button" class="btn" onclick={() => (changing = true)}>Change access…</button>
        {/if}
        <button type="button" class="btn" onclick={leave}>Sign out</button>
        <a href={AUTHORIZATION_URL} target="_blank" rel="noopener">Review or revoke this access on GitHub →</a>
      </p>
    {/if}
  {:else if !busy}
    <p class="mb-3">
      Sign in with your GitHub account to let the inbox read your notifications. There is no token to create or paste.
    </p>
  {/if}

  {#if signedOut && !oauth}
    <div class="mb-3 rounded-md border border-line bg-subtle p-3 text-[0.875rem]" data-signed-out>
      <p>
        Signed out: the tokens stored in this browser were deleted. The extension can't revoke them on GitHub (that takes
        a client secret, which an extension can't keep), so the authorization is still listed there, and the deleted
        tokens would keep working for anyone who had a copy.
        <a href={AUTHORIZATION_URL} target="_blank" rel="noopener">Revoke it on GitHub →</a>
        That signs the extension out in every browser profile where you used it.
      </p>
      <LeftoverHistory {historyRev} {onHistoryDeleted} />
    </div>
  {/if}

  {#if chooser}
    {#if changing}
      <p class="mb-2">
        Sign in again to change what the extension may access. You stay signed in as you are until the new sign-in is
        complete; cancel and nothing changes.
      </p>
    {/if}
    <div class="mb-3 rounded-md border border-line bg-subtle p-3 text-[0.875rem]">
      <label class="mb-1 block font-semibold">
        <input type="checkbox" bind:checked={wantRepo} data-want-repo />
        Optional: also show state icons for private repositories (asks for the <code>repo</code> scope)
      </label>
      <p class="mb-1">
        The <code>notifications</code> scope is all the inbox needs, and all that is asked for unless you tick this.
        With it alone, notifications from private repositories are listed but without their open/merged/closed icon and
        author.
      </p>
      <p>
        <strong>Warning:</strong> <code>repo</code> gives the extension's token full read <em>and write</em> access to
        every private repository you can reach (code, issues, pull requests, settings), and the token is stored
        unencrypted in this browser profile. The extension only uses it to read issue and pull request state. Leave it
        out unless you want those icons.
      </p>
    </div>
    {#if !hasPerms}
      <p class="mb-3 text-closed" data-needs-permission>
        Signing in needs access to <code>github.com</code>, which Firefox hasn't granted.
        <button type="button" class="btn" onclick={grant}>Grant access</button>
      </p>
    {/if}
    <p class="mb-2 flex flex-wrap items-center gap-2">
      <button type="button" class="btn border-accent bg-accent text-white hover:enabled:bg-accent" onclick={start}>
        {oauth && !oauth.invalid ? 'Sign in again with GitHub' : 'Sign in with GitHub'}
      </button>
      {#if changing}
        <button type="button" class="btn" onclick={() => (changing = false)}>Cancel</button>
      {/if}
      {#if hasPat && !oauth}
        <span class="text-xs text-muted">Signing in replaces the saved personal access token.</span>
      {/if}
    </p>
  {/if}

  {#if phase.name === 'starting'}
    <p class="mb-3 text-muted">Asking GitHub for a code…</p>
  {:else if phase.name === 'code'}
    <div class="mb-3 rounded-md border border-line bg-subtle p-4" data-device-flow>
      <p class="mb-2">1. Copy this code:</p>
      <p class="mb-3 flex flex-wrap items-center gap-3">
        <code class="bg-canvas px-3 py-1 font-mono text-3xl font-semibold tracking-widest select-all" data-user-code
          >{phase.userCode}</code
        >
        <button type="button" class="btn" onclick={copyCode}>{copied ? 'Copied ✓' : 'Copy code'}</button>
      </p>
      <p class="mb-3">
        2. <a class="btn" href={VERIFICATION_URL} target="_blank" rel="noopener" onclick={copyCode}
          >Open github.com/login/device</a
        >, paste the code there and authorize the extension. This page notices by itself.
      </p>
      <p class="mb-3 text-[0.875rem] {phase.offline ? 'text-closed' : 'text-muted'}" aria-live="polite">
        {#if phase.offline}
          Can't reach github.com; still trying. The code expires in {countdown}.
        {:else}
          Waiting for you to finish on GitHub… The code expires in {countdown}.
        {/if}
      </p>
      <p class="mb-3 text-xs text-muted">
        Only ever enter a code that you asked for yourself, here, and only on github.com: whoever gets you to enter
        their code gets the access.
      </p>
      <button type="button" class="btn" onclick={cancel}>Cancel</button>
    </div>
  {:else if phase.name === 'finishing'}
    <p class="mb-3 text-muted">Authorized. Finishing the sign-in…</p>
  {:else if phase.name === 'failed'}
    <p class="mb-3 text-closed" data-sign-in-error>{phase.text}</p>
  {/if}

  <p class="mb-1 text-xs text-muted">
    Some organizations must approve an OAuth app before it sees their private repositories; until then their
    notifications are missing here. Request approval on the
    <a href={AUTHORIZATION_URL} target="_blank" rel="noopener">app's page on GitHub</a>, or use a personal access token
    instead (below).
  </p>
  <p class="text-xs text-muted">
    The tokens are kept only in this browser profile, in the extension's own database: not encrypted, but out of reach
    of web pages and of the script the extension runs in github.com pages. The access token is sent only to
    api.github.com. Signing in and renewing talk to github.com/login/device/code and
    github.com/login/oauth/access_token, which get the extension's public app ID, the scopes asked for, the code of a
    sign-in in progress and the refresh token: never the access token, and nothing else.
  </p>
</section>
