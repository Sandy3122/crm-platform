import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { RouterProvider } from 'react-router';
import { clearClientState, listenForClears } from '@/api/clear';
import { onSessionEnded } from '@/api/client';
import { queryClient } from '@/api/query';
import { signInContext } from '@/api/session';
import { Toaster } from '@/components/ui/toast';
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

const root = document.getElementById('root');
if (!root) throw new Error('Root element not found');
createRoot(root).render(
  <StrictMode>
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
        <Toaster />
      </QueryClientProvider>
    </I18nProvider>
  </StrictMode>,
);
