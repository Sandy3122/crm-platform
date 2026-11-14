import { i18n } from '@lingui/core';
import { I18nProvider, useLingui } from '@lingui/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { I18nProvider as AriaLocale } from 'react-aria-components';
import { createRoot } from 'react-dom/client';
import { RouterProvider } from 'react-router';
import { clearClientState, listenForClears } from '@/api/clear';
import { onSessionEnded } from '@/api/client';
import { queryClient } from '@/api/query';
import { signInContext } from '@/api/session';
import { Toaster } from '@/components/ui/toast';
import { initTheme } from '@/lib/theme';
import { registerServiceWorker } from './pwa.ts';
import { router } from './router.tsx';
import './lib/i18n';
import './index.css';

const toSignIn = () => {
  if (window.location.pathname !== '/sign-in') void router.navigate('/sign-in', { replace: true });
};
// a 401 outside sign-in: the session ended (idle, overall limit, logout elsewhere)
onSessionEnded(() => {
  clearClientState();
  signInContext.set({ reason: 'session_ended', returnTo: window.location.pathname });
  toSignIn();
});
// another tab signed out, switched tenant or signed in as someone else
listenForClears(() => {
  if (window.location.pathname === '/sign-in') return;
  signInContext.set({ reason: 'signed_out_elsewhere', returnTo: null });
  toSignIn();
});
registerServiceWorker();

/**
 * react-aria's overlays (popovers, menus, sheets) set their own text direction from react-aria's locale, which falls
 * back to the browser language and ignores the app's: in Arabic every popover stayed left-to-right inside a mirrored
 * page. This gives react-aria the app's language, and follows it when the language changes (M2-01, ui-reviewer).
 */
function AriaLanguage({ children }: { children: React.ReactNode }) {
  const { i18n: lingui } = useLingui();
  return <AriaLocale locale={lingui.locale || 'en'}>{children}</AriaLocale>;
}

// the saved light/dark choice, before the first render so the page never flashes the other theme
initTheme();

const root = document.getElementById('root');
if (!root) throw new Error('Root element not found');
createRoot(root).render(
  <StrictMode>
    <I18nProvider i18n={i18n}>
      <AriaLanguage>
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
          <Toaster />
        </QueryClientProvider>
      </AriaLanguage>
    </I18nProvider>
  </StrictMode>,
);
