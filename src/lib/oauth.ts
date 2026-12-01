// "Sign in with GitHub": the OAuth device flow and token renewal.
//
// This is the only module that talks to github.com (everything else goes to api.github.com through
// api.ts), and it talks to exactly two URLs there. What they are sent: the app's public client ID,
// the scopes asked for, the device code of a sign-in in progress, and the refresh token when the
// access token is renewed. Never the access token, which only api.ts sends, to api.github.com.
//
// Plain fields instead of constructor parameter properties: the unit tests load this file with
// Node's type stripping (see api.ts).

/**
 * The OAuth app's client ID. Public by design: the device flow has no client secret, and there
 * must never be one in this code. This is the one place the ID lives; a production app's ID
 * replaces it here.
 */
export const CLIENT_ID = 'Ov23li3rjb3qCt1b1OjS';

const DEVICE_CODE_URL = 'https://github.com/login/device/code';
const TOKEN_URL = 'https://github.com/login/oauth/access_token';
/** The two URLs loginRequest() may reach; the manifest's CSP (wxt.config.ts) allows the same two. */
export const LOGIN_URLS: readonly string[] = [DEVICE_CODE_URL, TOKEN_URL];

/** Where the user types the code. Fixed here, not taken from the response. */
export const VERIFICATION_URL = 'https://github.com/login/device';
/** The user's page for this app on GitHub: review or revoke its access, request organization approval. */
export const AUTHORIZATION_URL = `https://github.com/settings/connections/applications/${CLIENT_ID}`;

/** A login request that hangs is given up on after this long (it may be holding the refresh lock). */
const TIMEOUT_MS = 20_000;
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

/**
 * `code` is GitHub's `error` value (`access_denied`, `expired_token`, `bad_refresh_token`, …) or
 * one of ours: `network` (no answer), `aborted` (cancelled by the caller), `app_unavailable` (404:
 * GitHub doesn't know the client ID), `bad_response`, `refused` (not one of the two login URLs).
 */
export class OAuthError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export interface DeviceCode {
  /** Secret half: identifies this sign-in when polling. Never shown. */
  deviceCode: string;
  /** What the user types at VERIFICATION_URL. */
  userCode: string;
  /** Seconds until both codes expire. */
  expiresIn: number;
  /** Seconds to leave between polls. */
  interval: number;
}

export interface TokenResponse {
  accessToken: string;
  /** null if the response didn't say (a renewal can't change them). */
  scopes: string[] | null;
  /** Seconds; null for a token that doesn't expire. */
  expiresIn: number | null;
  refreshToken: string | null;
  refreshExpiresIn: number | null;
}

type Json = Record<string, unknown>;

const seconds = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);

function errorFrom(body: Json): OAuthError {
  const code = String(body.error);
  const detail = typeof body.error_description === 'string' ? body.error_description : '';
  return new OAuthError(code, detail ? `${code}: ${detail}` : code);
}

/**
 * POST form parameters to one of the two login URLs and return the JSON answer, which may be an
 * `{ error }` object (GitHub sends those with status 200). Any other URL is refused before fetch().
 */
export async function loginRequest(url: string, params: Record<string, string>, signal?: AbortSignal): Promise<Json> {
  if (url !== DEVICE_CODE_URL && url !== TOKEN_URL) {
    throw new OAuthError('refused', "Refusing to send sign-in data anywhere but GitHub's two login URLs");
  }
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      cache: 'no-store',
      // No cookies: the request must not act as whoever is logged in to github.com in this browser.
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      // Neither URL redirects. Should one ever, what was posted is not sent on anywhere.
      redirect: 'error',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch {
    if (signal?.aborted) throw new OAuthError('aborted', 'Cancelled');
    throw new OAuthError(
      'network',
      timeout.aborted ? 'github.com did not answer in time' : 'Could not reach github.com',
    );
  }
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {}
  const isObject = typeof body === 'object' && body !== null && !Array.isArray(body);
  if (res.status === 404) {
    // What GitHub answers for a client ID it doesn't know (a deleted app, for one).
    throw new OAuthError('app_unavailable', "GitHub doesn't know this extension's OAuth app (404)");
  }
  if (!isObject || (!res.ok && typeof (body as Json).error !== 'string')) {
    throw new OAuthError(res.ok ? 'bad_response' : 'network', `Unexpected answer from github.com (${res.status})`);
  }
  return body as Json;
}

/**
 * Asked for with every sign-in, next to the real scopes: GitHub then hands out an expiring access
 * token and a refresh token even if the app's "expire user access tokens" setting is off. It is not
 * a permission and doesn't show on the consent screen; it is left out of the scopes shown.
 */
export const OFFLINE_ACCESS = 'offline_access';

/** Start a sign-in: ask GitHub for a device code and the user code that goes with it. */
export async function requestDeviceCode(scopes: readonly string[], signal?: AbortSignal): Promise<DeviceCode> {
  const scope = [...scopes, OFFLINE_ACCESS].join(' ');
  const body = await loginRequest(DEVICE_CODE_URL, { client_id: CLIENT_ID, scope }, signal);
  if (typeof body.error === 'string') throw errorFrom(body);
  const expiresIn = seconds(body.expires_in);
  if (typeof body.device_code !== 'string' || typeof body.user_code !== 'string' || !body.user_code || !expiresIn) {
    throw new OAuthError('bad_response', 'Unexpected answer from github.com (no device code)');
  }
  return {
    deviceCode: body.device_code,
    userCode: body.user_code,
    expiresIn,
    interval: seconds(body.interval) ?? 5,
  };
}

function tokenFrom(body: Json): TokenResponse {
  if (typeof body.access_token !== 'string' || !body.access_token) {
    throw new OAuthError('bad_response', 'Unexpected answer from github.com (no access token)');
  }
  return {
    accessToken: body.access_token,
    scopes:
      typeof body.scope === 'string'
        ? body.scope
            .split(/[\s,]+/)
            .map((s) => s.trim())
            .filter((s) => s && s !== OFFLINE_ACCESS)
        : null,
    expiresIn: seconds(body.expires_in),
    refreshToken: typeof body.refresh_token === 'string' && body.refresh_token ? body.refresh_token : null,
    refreshExpiresIn: seconds(body.refresh_token_expires_in),
  };
}

export interface PollOptions {
  /** Aborting it (Cancel, or the page going away) stops the polling. */
  signal?: AbortSignal;
  /** Called before each wait with the seconds until the next poll, and whether the last one got no answer. */
  onWait?: (seconds: number, offline: boolean) => void;
  /** For tests. */
  now?: () => number;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cancelled = () => reject(new OAuthError('aborted', 'Cancelled'));
    if (signal?.aborted) return cancelled();
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cancelled();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Wait for the user to enter the code and authorize: poll the token URL every `interval` seconds
 * until GitHub hands over the tokens. Resolves to them; rejects with an OAuthError when the user
 * denies access (`access_denied`), the code expires (`expired_token`), GitHub reports anything else
 * that ends the sign-in, or `signal` aborts (`aborted`). A poll that gets no answer (network) is not
 * the end: polling goes on until the code expires.
 */
export async function pollForToken(device: DeviceCode, options: PollOptions = {}): Promise<TokenResponse> {
  const { signal, onWait } = options;
  const now = options.now ?? Date.now;
  const deadline = now() + device.expiresIn * 1000;
  const expired = () => new OAuthError('expired_token', 'The code expired before it was used');
  let interval = device.interval;
  let offline = false;
  for (;;) {
    onWait?.(interval, offline);
    await sleep(interval * 1000, signal);
    if (now() >= deadline) throw expired();
    let body: Json;
    try {
      body = await loginRequest(
        TOKEN_URL,
        { client_id: CLIENT_ID, device_code: device.deviceCode, grant_type: DEVICE_GRANT },
        signal,
      );
      offline = false;
    } catch (e) {
      if (e instanceof OAuthError && e.code === 'network') {
        offline = true;
        continue;
      }
      throw e;
    }
    switch (body.error) {
      case undefined:
        return tokenFrom(body);
      case 'authorization_pending':
        break;
      case 'slow_down':
        // Polled too soon: wait 5 s longer from now on (RFC 8628). GitHub says so in `interval`
        // too; whichever is longer wins, so a missing or smaller value can't speed polling up.
        interval = Math.max(seconds(body.interval) ?? 0, interval + 5);
        break;
      case 'expired_token':
      case 'token_expired': // GitHub's docs use both spellings
        throw expired();
      default:
        throw errorFrom(body);
    }
  }
}

/**
 * Trade a refresh token for a new access token and a new refresh token. The refresh token is
 * single-use: after this request reached GitHub, the old pair no longer works, whether or not the
 * answer arrives. Rejects with code `bad_refresh_token` when GitHub no longer accepts it.
 */
export async function refreshAccessToken(refreshToken: string, signal?: AbortSignal): Promise<TokenResponse> {
  const body = await loginRequest(
    TOKEN_URL,
    { client_id: CLIENT_ID, grant_type: 'refresh_token', refresh_token: refreshToken },
    signal,
  );
  if (typeof body.error === 'string') throw errorFrom(body);
  return tokenFrom(body);
}

/** What to tell the user when a sign-in ends without tokens. */
export function signInErrorText(e: unknown): string {
  const code = e instanceof OAuthError ? e.code : '';
  switch (code) {
    case 'access_denied':
      return 'The sign-in was cancelled on GitHub. Nothing was changed.';
    case 'expired_token':
      return 'The code expired before it was used (codes last 15 minutes). Get a new one to try again.';
    case 'device_flow_disabled':
      return "GitHub says the device flow is switched off for this extension's OAuth app, so sign-in can't work right now. That is for the extension's developer to fix; a personal access token (below) works meanwhile.";
    case 'app_unavailable':
    case 'incorrect_client_credentials':
      return "GitHub doesn't recognise this extension's OAuth app, so sign-in can't work right now. A personal access token (below) works meanwhile.";
    case 'network':
      return `${(e as Error).message}. Check the connection and try again.`;
    default:
      return `Sign-in failed: ${e instanceof Error ? e.message : String(e)}`;
  }
}
