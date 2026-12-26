// The console's addresses: page names only, never a business name or anything about a person (PADR-102 point 8).

import { Layout } from '@ops/components/layout';
import { BusinessPage } from '@ops/pages/business';
import { BusinessesPage } from '@ops/pages/businesses';
import { HomePage } from '@ops/pages/home';
import { NewBusinessPage } from '@ops/pages/new-business';
import { NewTestBusinessPage } from '@ops/pages/new-test-business';
import { NotFoundPage } from '@ops/pages/not-found';
import { PlansPage } from '@ops/pages/plans';
import { SectionPage } from '@ops/pages/section';
import { SignInPage } from '@ops/pages/sign-in';
import { createBrowserRouter } from 'react-router';

export const router = createBrowserRouter([
  { path: '/sign-in', element: <SignInPage /> },
  {
    path: '/',
    element: <Layout />,
    children: [
      // Needs a decision (M17-09): every role
      { index: true, element: <HomePage /> },
      // the business's id in the address, never its name
      { path: 'businesses', element: <BusinessesPage /> },
      { path: 'businesses/new', element: <NewBusinessPage /> },
      { path: 'businesses/new-test', element: <NewTestBusinessPage /> },
      { path: 'businesses/:businessId', element: <BusinessPage /> },
      { path: 'people', element: <SectionPage section="people" key="people" /> },
      { path: 'money', element: <SectionPage section="money" key="money" /> },
      { path: 'team', element: <SectionPage section="team" key="team" /> },
      { path: 'platform', element: <SectionPage section="platform" key="platform" /> },
      // the plan editor (M17-08): owner only, under Platform
      { path: 'platform/plans', element: <PlansPage /> },
      { path: 'activity', element: <SectionPage section="activity" key="activity" /> },
      { path: '*', element: <NotFoundPage /> },
    ],
  },
]);
