// Stand-ins for github.com's pages, for tests/firefox.mjs: the fixtures run answers every
// github.com document with one of these (through BiDi's network interception), so nothing loads
// from the real site and no sign-in is needed there.
//
// They have the structure the content scripts rely on, as found on the real site:
// <meta name="user-login"> in the head, html[data-color-mode], GitHub's header, and
// body > div[data-turbo-body] > div.application-main > main. The notifications page's <main> holds
// an element with a keyboard shortcut (data-hotkey="e", which is Done on the real page). Every page
// is sent with GitHub's real Content-Security-Policy, captured from github.com: no inline script
// runs in them, so what reaches the page is observed by listeners the test adds from outside.

/** GitHub's Content-Security-Policy, as github.com sends it with its pages. */
export const GITHUB_CSP = [
  "default-src 'none'",
  "base-uri 'self'",
  'child-src github.githubassets.com github.com/assets-cdn/worker/ github.com/assets/ gist.github.com/assets-cdn/worker/',
  "connect-src 'self' uploads.github.com www.githubstatus.com collector.github.com raw.githubusercontent.com api.github.com github-cloud.s3.amazonaws.com github-production-repository-file-5c1aeb.s3.amazonaws.com github-production-upload-manifest-file-7fdce7.s3.amazonaws.com github-production-user-asset-6210df.s3.amazonaws.com *.rel.tunnels.api.visualstudio.com wss://*.rel.tunnels.api.visualstudio.com github.githubassets.com objects-origin.githubusercontent.com copilot-proxy.githubusercontent.com proxy.individual.githubcopilot.com proxy.business.githubcopilot.com proxy.enterprise.githubcopilot.com *.actions.githubusercontent.com wss://*.actions.githubusercontent.com productionresultssa0.blob.core.windows.net productionresultssa1.blob.core.windows.net productionresultssa2.blob.core.windows.net productionresultssa3.blob.core.windows.net productionresultssa4.blob.core.windows.net productionresultssa5.blob.core.windows.net productionresultssa6.blob.core.windows.net productionresultssa7.blob.core.windows.net productionresultssa8.blob.core.windows.net productionresultssa9.blob.core.windows.net productionresultssa10.blob.core.windows.net productionresultssa11.blob.core.windows.net productionresultssa12.blob.core.windows.net productionresultssa13.blob.core.windows.net productionresultssa14.blob.core.windows.net productionresultssa15.blob.core.windows.net productionresultssa16.blob.core.windows.net productionresultssa17.blob.core.windows.net productionresultssa18.blob.core.windows.net productionresultssa19.blob.core.windows.net productionresultssa30.blob.core.windows.net productionresultssa31.blob.core.windows.net productionresultssa32.blob.core.windows.net github-production-repository-image-32fea6.s3.amazonaws.com github-production-release-asset-2e65be.s3.amazonaws.com insights.github.com wss://alive.github.com wss://alive-staging.github.com api.githubcopilot.com api.individual.githubcopilot.com api.business.githubcopilot.com api.enterprise.githubcopilot.com wss://*.wps.githubcopilot.com wss://production-copilot-host.webpubsub.azure.com wss://production-copilot-host-centralus.webpubsub.azure.com wss://production-copilot-host-centralus-02.webpubsub.azure.com wss://production-copilot-host-westus.webpubsub.azure.com wss://production-copilot-host-westus3.webpubsub.azure.com wss://production-copilot-host-eastasia.webpubsub.azure.com wss://production-copilot-host-austriaeast.webpubsub.azure.com api.github.com/cmc_internal/api/",
  'font-src github.githubassets.com',
  "form-action 'self' github.com gist.github.com copilot-workspace.githubnext.com objects-origin.githubusercontent.com",
  "frame-ancestors 'none'",
  'frame-src viewscreen.githubusercontent.com notebooks.githubusercontent.com www.youtube.com',
  "img-src 'self' data: blob: github.githubassets.com media.githubusercontent.com camo.githubusercontent.com identicons.github.com avatars.githubusercontent.com private-avatars.githubusercontent.com github-cloud.s3.amazonaws.com objects.githubusercontent.com release-assets.githubusercontent.com secured-user-images.githubusercontent.com user-images.githubusercontent.com private-user-images.githubusercontent.com opengraph.githubassets.com repository-images.githubusercontent.com marketplace-screenshots.githubusercontent.com copilotprodattachments.blob.core.windows.net/github-production-copilot-attachments/ github-production-user-asset-6210df.s3.amazonaws.com customer-stories-feed.github.com spotlights-feed.github.com explore-feed.github.com *.googleusercontent.com objects-origin.githubusercontent.com *.githubusercontent.com img.youtube.com",
  "manifest-src 'self'",
  "media-src github.com user-images.githubusercontent.com secured-user-images.githubusercontent.com private-user-images.githubusercontent.com github-production-user-asset-6210df.s3.amazonaws.com gist.github.com github.githubassets.com 'self'",
  "script-src github.githubassets.com 'sha256-QdOnYJzTY0VqH+PD+v5DFag1G4/RxFq5pgeWHSOSdGI='",
  "style-src 'unsafe-inline' github.githubassets.com",
  'upgrade-insecure-requests',
  'worker-src github.githubassets.com github.com/assets-cdn/worker/ github.com/assets/ gist.github.com/assets-cdn/worker/',
].join('; ');

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

/** The <body> of a page: GitHub's header (with a field of its own), then its <main>. */
export function standInBody({ path, title }) {
  const notifications = path.replace(/\/+$/, '') === '/notifications';
  return `<body class="logged-in env-production page-responsive">
  <div data-turbo-body class="logged-in env-production page-responsive">
    <header class="GlobalNav" data-stand-in-header>
      <a href="/notifications" id="gh-bell" aria-label="Notifications">bell</a>
      <a href="/octo/other" id="gh-other">other page</a>
      <input type="text" id="gh-search" placeholder="Search GitHub" />
    </header>
    <div class="application-main">
      <main>
        <h1>${esc(title)}</h1>
        ${
          notifications
            ? '<ul data-github-list><li>GitHub\'s own list <button type="button" data-hotkey="e">Done</button></li></ul>'
            : "<p data-github-page>Another page of GitHub's.</p>"
        }
      </main>
    </div>
  </div>
</body>`;
}

/**
 * The answer to a request for a github.com document at `url`: `login` is who the page says is
 * signed in ('' for nobody), `colorMode` GitHub's theme setting (light, dark or auto).
 */
export function standIn(url, { login = 'octocat', colorMode = 'auto' } = {}) {
  const { pathname } = new URL(url);
  if (pathname === '/favicon.ico') return { status: 404, headers: { 'Content-Type': 'text/plain' }, body: '' };
  const title = pathname.replace(/\/+$/, '') === '/notifications' ? 'Notifications' : 'GitHub';
  const body = `<!DOCTYPE html>
<html lang="en" data-color-mode="${esc(colorMode)}" data-light-theme="light" data-dark-theme="dark">
<head>
  <meta charset="utf-8">
  <title>${esc(title)}</title>
  <meta name="user-login" content="${esc(login)}">
</head>
${standInBody({ path: pathname, title })}
</html>`;
  return {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': GITHUB_CSP },
    body,
  };
}
