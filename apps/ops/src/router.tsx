// The console's addresses: page names only, never a business name or anything about a person (PADR-102 point 8).

import { Layout } from '@ops/components/layout';
import { NotFoundPage } from '@ops/pages/not-found';
import { PlatformEmailPage } from '@ops/pages/platform/email';
import { PlatformIndexPage } from '@ops/pages/platform/index';
import { PlatformMaintenancePage } from '@ops/pages/platform/maintenance';
import { PlatformSettingsPage } from '@ops/pages/platform/settings';
import { SectionPage } from '@ops/pages/section';
import { SignInPage } from '@ops/pages/sign-in';
import { createBrowserRouter } from 'react-router';

export const router = createBrowserRouter([
  { path: '/sign-in', element: <SignInPage /> },
  {
    path: '/',
    element: <Layout />,
    children: [
      { index: true, element: <SectionPage section="home" key="home" /> },
      { path: 'businesses', element: <SectionPage section="businesses" key="businesses" /> },
      { path: 'people', element: <SectionPage section="people" key="people" /> },
      { path: 'money', element: <SectionPage section="money" key="money" /> },
      { path: 'team', element: <SectionPage section="team" key="team" /> },
      // M17-20 / M17-21: the Platform pages (owners)
      { path: 'platform', element: <PlatformIndexPage /> },
      { path: 'platform/settings', element: <PlatformSettingsPage /> },
      { path: 'platform/maintenance', element: <PlatformMaintenancePage /> },
      { path: 'platform/email', element: <PlatformEmailPage /> },
      { path: 'activity', element: <SectionPage section="activity" key="activity" /> },
      { path: '*', element: <NotFoundPage /> },
    ],
  },
]);
