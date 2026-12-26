import { I18nProvider, useLingui } from '@lingui/react';
import { StepUpDialog } from '@ops/components/step-up-dialog';
import { i18n, ready } from '@ops/lib/i18n';
import { router } from '@ops/router';
import { boot } from '@ops/session/boot';
import { StrictMode } from 'react';
import { I18nProvider as AriaLocale } from 'react-aria-components';
import { createRoot } from 'react-dom/client';
import { RouterProvider } from 'react-router';
import { initTheme } from '@/lib/theme';
import './index.css';

// react-aria's overlays take their direction from react-aria's locale: give it the console's (as apps/web/src/main.tsx)
function AriaLanguage({ children }: { children: React.ReactNode }) {
  const { i18n: lingui } = useLingui();
  return <AriaLocale locale={lingui.locale || 'en'}>{children}</AriaLocale>;
}

initTheme();
// is there a session? (a session that ends later, by sign-out, idle or a 401, sends the layout to sign-in)
void boot.run();

const root = document.getElementById('root');
if (!root) throw new Error('Root element not found');
// the first render waits for the language, so no screen draws before its words are there
void ready.then(() =>
  createRoot(root).render(
    <StrictMode>
      <I18nProvider i18n={i18n}>
        <AriaLanguage>
          <RouterProvider router={router} />
          <StepUpDialog />
        </AriaLanguage>
      </I18nProvider>
    </StrictMode>,
  ),
);
