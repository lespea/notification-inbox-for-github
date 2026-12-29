import { resolve } from 'node:path';
import { defineWebExtConfig } from 'wxt';

// Runner config for `just dev`. "firefoxdeveloperedition" is web-ext's alias for the Developer
// Edition binary (firefox-developer-edition on Linux, the .app on macOS). Override with $FIREFOX.
export default defineWebExtConfig({
  binaries: { firefox: process.env.FIREFOX ?? 'firefoxdeveloperedition' },
  // Persistent dev profile (created by `just dev`) so the token and settings survive restarts.
  // Must be an absolute path: web-ext's launcher treats any value without a slash as a profile
  // *name* (-P) instead of a directory (-profile), and Firefox then never starts.
  firefoxProfile: resolve(process.env.DEV_PROFILE ?? '.dev-profile'), // just runs recipes from the project root
  keepProfileChanges: true,
});
