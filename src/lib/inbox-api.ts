// The inbox's way to GitHub, to its history and to the browser's tabs: every request goes through
// the extension's background, which holds the credential and the history database and may open
// tabs (api-relay.ts, history-relay.ts and inbox-relay.ts say what it will do and why). The inbox
// gets an AccountSummary instead of the credential, a GitHub client whose requests are runtime
// messages, and a recorder. Only runtime messages are used, which a content script has too.
import { browser } from 'wxt/browser';
import { GitHub, type GitHubOptions } from './api';
import { ACCOUNT_MESSAGE, relayTransport } from './api-relay';
import type { AccountSummary } from './auth';
import { API_ACCESS_MESSAGE, OPEN_TAB_MESSAGE, type OpenTabMessage } from './inbox-relay';
import { Recorder } from './recorder';

/** The account in use (no token: see AccountSummary), or null if there is none. */
export async function accountInUse(): Promise<AccountSummary | null> {
  const summary = (await browser.runtime.sendMessage({ type: ACCOUNT_MESSAGE })) as AccountSummary | null | undefined;
  if (summary === undefined) throw new Error("The extension's background did not answer");
  return summary;
}

/**
 * A client for `account`. The background sends its requests with that account's token, and
 * refuses them once another account is in use, so they fail instead of going out with its token.
 */
export function githubFor(account: AccountSummary, options?: GitHubOptions): GitHub {
  return new GitHub(
    relayTransport((message) => browser.runtime.sendMessage(message), account.id),
    options,
  );
}

/** The inbox's link to the notification history, which the background keeps (recorder.ts). */
export const recorder = new Recorder((message) => browser.runtime.sendMessage(message));

/** Open a github.com page in a new tab next to this one, in front or (`active` false) behind it. */
export async function openTab(url: string, active: boolean): Promise<void> {
  await browser.runtime.sendMessage({ type: OPEN_TAB_MESSAGE, url, active } satisfies OpenTabMessage);
}

/** Open the extension's settings page in a tab of its own. */
export async function openSettings(): Promise<void> {
  await browser.runtime.sendMessage({ type: OPEN_TAB_MESSAGE, page: 'settings' } satisfies OpenTabMessage);
}

/** Whether Firefox lets the extension reach the API. If it can't say, assume it does. */
export async function apiAccess(): Promise<boolean> {
  try {
    return (await browser.runtime.sendMessage({ type: API_ACCESS_MESSAGE })) !== false;
  } catch {
    return true;
  }
}
