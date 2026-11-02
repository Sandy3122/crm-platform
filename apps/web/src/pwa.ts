// The service worker caches the app's own built files only (PADR-070 §7). It never stores an API answer: the
// workbox config in vite.config.ts has no runtime caching and sends /v1 straight to the network. It exists in
// the production build only (vite-plugin-pwa writes /sw.js).
//
// Updates: front-desk tabs stay open all day, so the page checks for a new version every hour. A new worker
// waits until the person presses "Reload" — never swapped in the middle of a form — then takes over
// (SKIP_WAITING) and the page reloads once.
import { i18n } from '@lingui/core';
import { toast } from '@/components/ui/toast';
import { watchForUpdates } from './sw-update';

const CHECK_EVERY_MS = 60 * 60_000;

function notifyNewVersion(apply: () => void): void {
  toast(i18n._('app.update.ready', undefined, { message: 'A new version is ready.' }), {
    duration: Number.POSITIVE_INFINITY,
    action: { label: i18n._('app.update.reload', undefined, { message: 'Reload' }), onClick: apply },
  });
}

export function registerServiceWorker(): void {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('/sw.js', { scope: '/' })
      .then((reg) => {
        watchForUpdates(reg, {
          container: navigator.serviceWorker,
          notify: notifyNewVersion,
          reload: () => window.location.reload(),
        });
        setInterval(() => void reg.update().catch(() => undefined), CHECK_EVERY_MS);
      })
      .catch(() => {
        // no worker means no offline shell; the app works the same online
      });
  });
}
