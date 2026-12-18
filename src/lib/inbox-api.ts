// The inbox's way to GitHub: every request goes through the extension's background, which holds
// the credential (api-relay.ts says what it will send and why). The inbox gets an AccountSummary
// instead of the credential, and a GitHub client whose requests are runtime messages.
import { browser } from 'wxt/browser';
import { GitHub, type GitHubOptions } from './api';
import { ACCOUNT_MESSAGE, relayTransport } from './api-relay';
import type { AccountSummary } from './auth';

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
