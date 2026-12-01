import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import Icons from 'unplugin-icons/vite';
import type { Plugin } from 'vite';
import { defineConfig } from 'wxt';

const NAME = 'Notification Inbox for GitHub';
const PROJECT_ROOT = dirname(fileURLToPath(import.meta.url));

/**
 * Put the Svelte runtime in its own `chunks/svelte-*.js` so scripts/lint-addon.sh can allowlist
 * its one innerHTML warning by file. Only applies to the page builds; the background and content
 * script builds are single files (code splitting off) and are left alone.
 */
function svelteRuntimeChunk(): Plugin {
  return {
    name: 'svelte-runtime-chunk',
    outputOptions(opts) {
      if ((opts as { codeSplitting?: boolean }).codeSplitting === false) return;
      return {
        ...opts,
        manualChunks: (id: string) => (id.includes('/node_modules/') && id.includes('/svelte/') ? 'svelte' : undefined),
      };
    },
  };
}

/**
 * Bundlers leave module-id comments containing the absolute project path. Make them relative so
 * the output is byte-identical wherever it's built (AMO rebuilds from source) and doesn't embed
 * the builder's home directory.
 */
function relativePaths(): Plugin {
  // The project root is where this config file lives. (Not derived from Vite's root, which is
  // sometimes srcDir and sometimes the project: trimming a trailing "/src" broke when the project
  // folder itself is named src, e.g. a reviewer unzipping the sources into ./src.)
  const root = `${PROJECT_ROOT}/`;
  return {
    name: 'relative-paths',
    renderChunk(code) {
      return code.includes(root) ? { code: code.replaceAll(root, ''), map: null } : null;
    },
  };
}

/**
 * Content-Security-Policy for the extension's own pages (inbox, options, background). The code
 * only ever sends the token to api.github.com (src/lib/api.ts); this makes the browser enforce it
 * too: no connection to any other host, images only from the extension and GitHub's avatar host,
 * scripts and styles only from the extension's own files (so no inline `style="…"` attributes:
 * set styles through classes or the CSSOM).
 */
const EXTENSION_PAGES_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' https://avatars.githubusercontent.com",
  'connect-src https://api.github.com',
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

export default defineConfig({
  srcDir: 'src',
  modules: ['@wxt-dev/module-svelte'],
  // Explicit imports everywhere so Biome / svelte-check see every identifier.
  imports: false,
  manifestVersion: 3,
  manifest: (env) => ({
    name: NAME,
    description:
      'A fast, repo-grouped replacement for github.com/notifications: every notification, instant done / mark-read, keyboard driven.',
    homepage_url: 'https://github.com/lespea/notification-inbox-for-github',
    icons: { 48: '/icon.svg', 96: '/icon.svg' },
    permissions: ['storage', 'alarms'],
    host_permissions: ['https://api.github.com/*', 'https://github.com/*'],
    action: { default_title: 'GitHub notifications', default_icon: '/icon.svg' },
    // Every built extension (release builds and `wxt build --mode development`) gets the strict
    // policy. The dev server (`just dev`) is left with WXT's own dev policy: its pages load
    // scripts from and keep a WebSocket to localhost for hot reloading, and Vite injects styles
    // inline, all of which the strict policy forbids.
    ...(env.command === 'serve' ? {} : { content_security_policy: { extension_pages: EXTENSION_PAGES_CSP } }),
    browser_specific_settings: {
      gecko: {
        id: '{fcfc5f20-28ba-4bc5-9b5e-fba642c28708}',
        strict_min_version: '140.0',
        data_collection_permissions: { required: ['none'] },
      },
      // The extension is for desktop Firefox only (it uses browser.windows, for one), and
      // amo-metadata.json lists it for "firefox" alone. This key is not a claim of Android
      // support: it is here because Mozilla's add-on linter otherwise applies gecko's 140 to
      // Android as well and warns that data_collection_permissions needs Firefox for Android 142
      // (KEY_FIREFOX_ANDROID_UNSUPPORTED_BY_MIN_VERSION), which fails `just lint`.
      gecko_android: { strict_min_version: '142.0' },
    },
  }),
  vite: (env) => ({
    // Dev builds only (`just dev`, output in .output/firefox-mv3-dev): a GitHub token to seed into
    // an empty profile. Production builds always get '' so a token can't end up in a release.
    define: {
      __DEV_GITHUB_TOKEN__: JSON.stringify(env.mode === 'development' ? (process.env.DEV_GITHUB_TOKEN ?? '') : ''),
    },
    plugins: [tailwindcss(), Icons({ compiler: 'svelte', scale: 1 }), svelteRuntimeChunk(), relativePaths()],
    // Unminified output keeps AMO source review simple: the shipped code is readable as-is.
    build: { minify: false, sourcemap: false },
  }),
  zip: {
    artifactTemplate: '{{name}}-{{version}}-{{browser}}.zip',
    sourcesTemplate: '{{name}}-{{version}}-sources.zip',
    // fnox.toml holds (encrypted) signing keys and a test token: never upload it to AMO.
    excludeSources: ['tests/**', 'dist/**', 'fnox.toml', 'web-ext.config.ts', '.dev-profile/**'],
  },
});
