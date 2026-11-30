import { defineWebExtConfig } from 'wxt';

// Runner config for `just dev`. "firefoxdeveloperedition" is web-ext's alias for the Developer
// Edition binary (firefox-developer-edition on Linux, the .app on macOS). Override with $FIREFOX.
export default defineWebExtConfig({
  binaries: { firefox: process.env.FIREFOX ?? 'firefoxdeveloperedition' },
  // Persistent dev profile (created by `just dev`) so the token and settings survive restarts.
  firefoxProfile: '.dev-profile',
  keepProfileChanges: true,
});
