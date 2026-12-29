/** Set by wxt.config.ts: a token to seed in dev builds; always '' in production builds. */
declare const __DEV_GITHUB_TOKEN__: string;
/** Set by wxt.config.ts: `just dev-fake`, where a fake GitHub answers; always false in other builds. */
declare const __DEV_FAKE_GITHUB__: boolean;

/** tests/dev-github.mjs in `just dev-fake`, an empty module in every other build (wxt.config.ts). */
declare module 'virtual:dev-github' {
  export function installDevGitHub(browser: unknown): Promise<void>;
}
