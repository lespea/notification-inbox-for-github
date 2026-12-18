// The inbox drawn in github.com/notifications itself (in-page.ts does the work). Loaded only with a
// document that starts on that address; entrypoints/content.ts makes visits to it from elsewhere on
// github.com full loads, where the inbox would be drawn.
import '../../assets/app.css';
import { defineContentScript } from 'wxt/utils/define-content-script';
import { noteNativeMode } from '../../lib/inpage';
import { InPage } from './in-page';

export default defineContentScript({
  matches: ['https://github.com/notifications*'],
  runAt: 'document_start',
  // The stylesheet goes in the shadow root (WXT fetches it, so it is web-accessible).
  cssInjectionMode: 'ui',
  main(ctx) {
    // Also done by content.ts; done here too, so neither depends on which of the two runs first.
    noteNativeMode(location.search, sessionStorage);
    new InPage(ctx).start();
  },
});
