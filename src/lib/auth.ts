// Which GitHub credential is in use, and keeping an OAuth access token valid.
//
// Two kinds of credential, under two keys of the credentials database (credential-store.ts):
//   token  a classic personal access token the user pasted;
//   oauth  what "Sign in with GitHub" stored: an access token that expires after 8 hours, and the
//          single-use refresh token that renews it.
// The settings page keeps only one of them; should both exist anyway, the sign-in is the one used.
//
// Nothing here touches the browser or the network directly: storage, the cross-context lock, the
// refresh request and the clock come in through AuthEnv (session.ts binds them), so the unit tests
// can run this file as it is. That is also why its imports spell out `.ts` and it avoids TS-only
// syntax: Node loads it with type stripping (see api.ts).
import { ApiError, type TokenSource } from './api.ts';
import { OFFLINE_ACCESS, type TokenResponse } from './oauth.ts';

export interface OAuthCredential {
  login: string;
  /** Granted scopes, e.g. ['notifications'] or ['notifications', 'repo']. */
  scopes: string[];
  /** Sent only to api.github.com. Empty once `invalid`. */
  accessToken: string;
  /** When the access token arrived: epoch ms on this machine's clock, like the two expiry times. */
  obtainedAt: number;
  /** When the access token stops working; null if it doesn't expire. */
  expiresAt: number | null;
  /** Renews the access token, once: GitHub answers with a new pair. Sent only to github.com/login/oauth/access_token. */
  refreshToken: string | null;
  /** When the refresh token lapses if it is never used (about six months). Shown, not acted on. */
  refreshExpiresAt: number | null;
  /** GitHub rejected the refresh token: the tokens are gone, and only signing in again helps. */
  invalid?: boolean;
}

/** The two stored keys that hold credentials. */
export interface StoredAuth {
  token: string;
  oauth: OAuthCredential | null;
}

export type Credential = { kind: 'pat'; token: string } | { kind: 'oauth'; oauth: OAuthCredential };

function isOAuth(v: unknown): v is OAuthCredential {
  const o = v as Partial<OAuthCredential> | null | undefined;
  return typeof o === 'object' && o !== null && typeof o.login === 'string' && typeof o.accessToken === 'string';
}

/**
 * The credential in use, or null: the sign-in if there is one (even one that needs signing in
 * again: it does not fall back to a token silently), otherwise the pasted token.
 */
export function activeCredential(stored: Pick<StoredAuth, 'token' | 'oauth'>): Credential | null {
  if (isOAuth(stored.oauth)) return { kind: 'oauth', oauth: stored.oauth };
  if (typeof stored.token === 'string' && stored.token !== '') return { kind: 'pat', token: stored.token };
  return null;
}

/**
 * Identifies the account a credential belongs to ('' for none). A renewed access token keeps it;
 * another login, another pasted token, or switching between the two kinds changes it. Compared and
 * never shown: for a pasted token it contains the token.
 */
export function accountKey(cred: Credential | null): string {
  if (!cred) return '';
  return cred.kind === 'oauth' ? `oauth:${cred.oauth.login}` : `pat:${cred.token}`;
}

/** Changes when the same account was signed in again with other scopes, or its sign-in went (in)valid. */
export function accessKey(cred: Credential | null): string {
  if (cred?.kind !== 'oauth') return '';
  return `${cred.oauth.invalid ? 'invalid' : 'ok'}:${[...cred.oauth.scopes].sort().join(',')}`;
}

/**
 * What the inbox may know about the account in use, handed out by the background: no token, and
 * nothing a token could be rebuilt from. The inbox may come to run in github.com pages, which must
 * never hold a credential.
 *   id      Changes exactly when accountKey() does, but holds no secret: for a pasted token it
 *           carries a SHA-256 of the token instead of the token. The inbox names it in every
 *           request it asks the background to send, which refuses once it is no longer the account
 *           in use.
 *   access  accessKey(): changes when the same account signs in again with other scopes, or its
 *           sign-in lapses or comes back.
 *   tokenHash  The SHA-256 (hex) of a pasted token, under which the history remembers whose it is.
 */
// biome-ignore format: one variant per line reads better than a packed union
export type AccountSummary =
  | { kind: 'pat'; id: string; access: string; tokenHash: string }
  | { kind: 'oauth'; id: string; access: string; login: string; scopes: string[]; invalid: boolean };

/**
 * The summary of `cred`, or null for none. `sha256` hashes the pasted token (history.ts has one);
 * it is given in rather than imported so this file stays free of WebCrypto and IndexedDB code.
 */
export async function accountSummary(
  cred: Credential | null,
  sha256: (text: string) => Promise<string | null>,
): Promise<AccountSummary | null> {
  if (!cred) return null;
  const access = accessKey(cred);
  if (cred.kind === 'oauth') {
    const o = cred.oauth;
    return {
      kind: 'oauth',
      id: `oauth:${o.login}`,
      access,
      login: o.login,
      scopes: [...o.scopes],
      invalid: !!o.invalid,
    };
  }
  const tokenHash = await sha256(cred.token);
  // Without a hash there is no id that is safe to hand out, and an id shared by every token would
  // let one account's requests go out with another's.
  if (!tokenHash) throw new Error("Can't identify the personal access token: WebCrypto is unavailable");
  return { kind: 'pat', id: `pat:${tokenHash}`, access, tokenHash };
}

/** Why a client tied to one account (SourceOptions.account, or an inbox's AccountSummary) refuses to send. */
export const ACCOUNT_CHANGED = 'The GitHub account in use has changed';

/** An access token is renewed this long before it expires (or halfway through a shorter life). */
export const EARLY_MS = 5 * 60_000;
/** After a renewal that got no answer, the next attempt in this context waits this long. */
export const RETRY_MS = 30_000;
/** The clock may read this much less than when the token arrived before it counts as set back. */
const CLOCK_BACK_MS = 60_000;

const at = (now: number, secs: number | null) => (secs === null ? null : now + secs * 1000);

/** The credential for a finished sign-in. `now` is when the tokens arrived, on the local clock. */
export function newCredential(
  res: TokenResponse,
  user: { login: string; scopes: string[] },
  now: number,
): OAuthCredential {
  const granted = user.scopes.filter((s) => s !== OFFLINE_ACCESS);
  return {
    login: user.login,
    scopes: granted.length ? granted : (res.scopes ?? []),
    accessToken: res.accessToken,
    obtainedAt: now,
    expiresAt: at(now, res.expiresIn),
    refreshToken: res.refreshToken,
    refreshExpiresAt: at(now, res.refreshExpiresIn),
  };
}

/** `prev` after a renewal: the same account, with the new pair. A renewal can't change the scopes. */
export function renewedCredential(prev: OAuthCredential, res: TokenResponse, now: number): OAuthCredential {
  return {
    login: prev.login,
    scopes: res.scopes?.length ? res.scopes : prev.scopes,
    accessToken: res.accessToken,
    obtainedAt: now,
    expiresAt: at(now, res.expiresIn),
    refreshToken: res.refreshToken,
    refreshExpiresAt: at(now, res.refreshExpiresIn),
  };
}

/**
 * Whether the access token should be renewed now: it expires within `earlyMs` (which also covers a
 * clock that runs a little behind GitHub's), has expired, or the clock was set back to before the
 * token arrived, so its expiry time means nothing. Both times are local, so a constant offset
 * between this machine and GitHub cancels out; whatever this misses shows up as a 401, which
 * renews too. Never true for a token that doesn't expire or can't be renewed.
 */
export function needsRefresh(o: OAuthCredential, now: number, earlyMs = EARLY_MS): boolean {
  if (o.invalid || o.expiresAt === null || !o.refreshToken) return false;
  const early = Math.min(earlyMs, (o.expiresAt - o.obtainedAt) / 2);
  return now >= o.expiresAt - early || now < o.obtainedAt - CLOCK_BACK_MS;
}

/** What the settings page may know about the credential: everything but the tokens. */
export type AccountInfo =
  | { kind: 'pat' }
  | {
      kind: 'oauth';
      login: string;
      scopes: string[];
      expiresAt: number | null;
      renewable: boolean;
      refreshExpiresAt: number | null;
      invalid: boolean;
    };

export function accountInfo(cred: Credential | null): AccountInfo | null {
  if (!cred) return null;
  if (cred.kind === 'pat') return { kind: 'pat' };
  const o = cred.oauth;
  return {
    kind: 'oauth',
    login: o.login,
    scopes: [...o.scopes],
    expiresAt: o.expiresAt,
    renewable: !!o.refreshToken,
    refreshExpiresAt: o.refreshExpiresAt,
    invalid: !!o.invalid,
  };
}

export interface AuthEnv {
  /** The stored credentials, read from storage now. */
  read(): Promise<StoredAuth>;
  /** Write the given keys to storage, in one call. */
  write(patch: Partial<StoredAuth>): Promise<void>;
  /** Run `fn` holding the lock every extension context shares (the settings page, the background). */
  lock<T>(fn: () => Promise<T>): Promise<T>;
  /** The refresh request (oauth.ts). Rejects with `code: 'bad_refresh_token'` if GitHub refuses the token. */
  refresh(refreshToken: string): Promise<TokenResponse>;
  now(): number;
}

/**
 * fresh: the stored access token is good to use (renewed just now, by another context meanwhile,
 * or not due). invalid: GitHub rejected the refresh token; sign in again. failed: the renewal got
 * no usable answer; the old pair is kept for another try. none: no sign-in is stored.
 */
export type RefreshOutcome = 'fresh' | 'invalid' | 'failed' | 'none';

export interface SourceOptions {
  /**
   * accountKey() of the account the client is for. Its requests fail rather than go out with
   * another account's token once the credential in use has changed.
   */
  account?: string;
  /** How long before expiry to renew; default EARLY_MS. */
  earlyMs?: number;
}

export const SIGN_IN_AGAIN = 'The GitHub sign-in has expired or was revoked; sign in again';

/**
 * One per extension context. Hands the API client a valid token for every request and renews an
 * OAuth access token when it is due.
 *
 * Refresh tokens are single-use, and every context that holds the credential (each settings page,
 * the background) has its own Auth and may find the token due at the same moment. So a renewal runs
 * under the lock all contexts share, starts by reading storage again (another context may have
 * renewed while this one waited), and stores the new pair before letting go of the lock.
 */
export class Auth {
  readonly #env: AuthEnv;
  /** After a renewal that got no answer: no new attempt before this time (epoch ms). */
  #retryAt = 0;
  #lastFailure = '';

  constructor(env: AuthEnv) {
    this.#env = env;
  }

  /**
   * Storage, read afresh every time: no copy is kept in this context, so whatever another context
   * renewed, signed in or out is seen by the very next request (a local read is cheap next to the
   * request it goes with, and a copy kept up to date by change events would lag behind it).
   */
  stored(): Promise<StoredAuth> {
    return this.#env.read();
  }

  async credential(): Promise<Credential | null> {
    return activeCredential(await this.stored());
  }

  /** The token source for an API client (see TokenSource in api.ts). */
  source(options: SourceOptions = {}): TokenSource {
    return {
      get: () => this.#token(options),
      rejected: (used) => this.#rejected(used, options),
    };
  }

  /** The credential, if it is (still) the one the source was made for. */
  #bound(stored: StoredAuth, { account }: SourceOptions): Credential | null {
    const cred = activeCredential(stored);
    if (account !== undefined && accountKey(cred) !== account) {
      throw new ApiError(0, ACCOUNT_CHANGED);
    }
    return cred;
  }

  async #token(options: SourceOptions): Promise<string> {
    let cred = this.#bound(await this.stored(), options);
    let outcome: RefreshOutcome | null = null;
    const now = this.#env.now();
    if (cred?.kind === 'oauth' && needsRefresh(cred.oauth, now, options.earlyMs) && now >= this.#retryAt) {
      const done = await this.refresh(cred.oauth.accessToken, false, options.earlyMs);
      outcome = done.outcome;
      cred = this.#bound(done.stored, options);
    }
    if (!cred) throw new ApiError(401, 'Not connected to GitHub');
    if (cred.kind === 'pat') return cred.token;
    const o = cred.oauth;
    if (o.invalid) throw new ApiError(401, SIGN_IN_AGAIN);
    if (outcome === 'fresh' || !needsRefresh(o, now, options.earlyMs)) return o.accessToken;
    // Due but not renewed (no answer just now, or a moment ago), and the old pair is kept. A token
    // that hasn't expired yet still works, so an early renewal can wait for the next request.
    if (o.expiresAt === null || now < o.expiresAt) return o.accessToken;
    throw new ApiError(0, `Couldn't renew the GitHub sign-in (${this.#lastFailure}); it will be tried again`);
  }

  /** A request sent with `used` got a 401. True if there is another token now and it should go again. */
  async #rejected(used: string, options: SourceOptions): Promise<boolean> {
    let cred: Credential | null;
    try {
      cred = this.#bound(await this.stored(), options);
    } catch {
      return false;
    }
    if (cred?.kind !== 'oauth' || cred.oauth.invalid) return false;
    // Renewed in the meantime (here or elsewhere), which is what made the old token stop working.
    if (cred.oauth.accessToken !== used) return true;
    if (this.#env.now() < this.#retryAt) return false;
    const { outcome, stored } = await this.refresh(used, true, options.earlyMs);
    const after = activeCredential(stored);
    return outcome === 'fresh' && accountKey(after) === accountKey(cred);
  }

  /**
   * Renew the access token unless that turns out not to be needed. `seen` is the access token the
   * caller was looking at; `rejected` says GitHub answered it with a 401, so it is renewed whatever
   * its expiry time says.
   *
   * Everything happens under the shared lock, so only one context talks to GitHub: the others wait,
   * then find the new token in storage and return without a request of their own.
   */
  refresh(
    seen: string,
    rejected: boolean,
    earlyMs = EARLY_MS,
  ): Promise<{ outcome: RefreshOutcome; stored: StoredAuth }> {
    return this.#env.lock(async () => {
      // Read again now that the lock is held: whoever held it before may have just renewed.
      const stored = await this.#env.read();
      const cred = activeCredential(stored);
      if (cred?.kind !== 'oauth') return { outcome: 'none', stored };
      const o = cred.oauth;
      if (o.invalid) return { outcome: 'invalid', stored };
      const due = needsRefresh(o, this.#env.now(), earlyMs) || (rejected && o.accessToken === seen);
      if (!due) return { outcome: 'fresh', stored };
      if (!o.refreshToken) {
        this.#lastFailure = 'there is no refresh token';
        return { outcome: 'failed', stored };
      }
      let res: TokenResponse;
      try {
        res = await this.#env.refresh(o.refreshToken);
      } catch (e) {
        if ((e as { code?: unknown } | null)?.code === 'bad_refresh_token') {
          // The lock is held and storage was just read, so no other context used this token: it
          // lapsed (six months unused), was revoked on GitHub, or an earlier answer got lost. The
          // access token is dead with it. Keep who it was, drop the tokens.
          const dead: OAuthCredential = {
            ...o,
            accessToken: '',
            expiresAt: null,
            refreshToken: null,
            refreshExpiresAt: null,
            invalid: true,
          };
          await this.#env.write({ oauth: dead });
          return { outcome: 'invalid', stored: { ...stored, oauth: dead } };
        }
        // No answer, or one that says nothing about the token (network, timeout, a 5xx): the pair
        // stays as it is and a later request tries again.
        this.#retryAt = this.#env.now() + RETRY_MS;
        this.#lastFailure = e instanceof Error ? e.message : String(e);
        return { outcome: 'failed', stored };
      }
      const next = renewedCredential(o, res, this.#env.now());
      // Stored before the lock is released: the next holder's read above depends on it.
      await this.#env.write({ oauth: next });
      this.#retryAt = 0;
      return { outcome: 'fresh', stored: { ...stored, oauth: next } };
    });
  }

  /**
   * Replace stored credentials (sign in, sign out, save a pasted token). Under the same lock as a
   * renewal, so one that is in flight elsewhere finishes first instead of writing over this.
   */
  async replace(patch: Partial<StoredAuth>): Promise<void> {
    await this.#env.lock(() => this.#env.write(patch));
  }
}
