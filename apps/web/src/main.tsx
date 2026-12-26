import { i18n } from '@lingui/core';
import { I18nProvider, useLingui } from '@lingui/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { I18nProvider as AriaLocale } from 'react-aria-components';
import { createRoot } from 'react-dom/client';
import { RouterProvider } from 'react-router';
import { clearClientState, listenForClears } from '@/api/clear';
import { onPolicyHold, onSessionEnded } from '@/api/client';
import { policyHold } from '@/api/hold';
import { queryClient } from '@/api/query';
import { signInContext } from '@/api/session';
import { Toaster } from '@/components/ui/toast';
import { initTheme } from '@/lib/theme';
import { registerServiceWorker } from './pwa.ts';
import { router } from './router.tsx';
import './lib/i18n';
import './index.css';

const toSignIn = () => {
  // the invite page (M10-13b) is outside the signed-in app, like sign-in: nothing there sends a person to sign-in
  const here = window.location.pathname;
  // the operator hand-off (M17-16/17) likewise: its page says when a code is not valid
  if (here !== '/sign-in' && here !== '/invite' && here !== '/handoff')
    void router.navigate('/sign-in', { replace: true });
};
// a 401 outside sign-in: the session ended (idle, overall limit, logout elsewhere)
onSessionEnded(() => {
  clearClientState();
  signInContext.set({ reason: 'session_ended', returnTo: window.location.pathname });
  toSignIn();
});
// a read refused 403 `second_factor_required`: the sign-in policy holds this session (one dialog asks, see policy-hold-dialog)
onPolicyHold((held) => (held ? policyHold.raise() : policyHold.clear()));
// another tab signed out, switched tenant or signed in as someone else
listenForClears(() => {
  // sign-in and the invite page are where a person is signed out: another tab clearing must not move them
  if (['/sign-in', '/invite', '/handoff'].includes(window.location.pathname)) return;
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
