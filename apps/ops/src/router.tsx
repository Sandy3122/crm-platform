// The console's addresses: page names only, never a business name or anything about a person (PADR-102 point 8).

import { Layout } from '@ops/components/layout';
import { NotFoundPage } from '@ops/pages/not-found';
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
      { path: 'platform', element: <SectionPage section="platform" key="platform" /> },
      { path: 'activity', element: <SectionPage section="activity" key="activity" /> },
      { path: '*', element: <NotFoundPage /> },
    ],
  },
]);
