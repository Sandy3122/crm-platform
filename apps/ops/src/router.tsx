// The console's addresses: page names only, never a business name or anything about a person (PADR-102 point 8).

import { Layout } from '@ops/components/layout';
import { ActivityPage } from '@ops/pages/activity';
import { BusinessPage } from '@ops/pages/business';
import { BusinessesPage } from '@ops/pages/businesses';
import { NewBusinessPage } from '@ops/pages/new-business';
import { NewTestBusinessPage } from '@ops/pages/new-test-business';
import { NotFoundPage } from '@ops/pages/not-found';
import { PeoplePage } from '@ops/pages/people';
import { SectionPage } from '@ops/pages/section';
import { SignInPage } from '@ops/pages/sign-in';
import { TeamPage } from '@ops/pages/team';
import { createBrowserRouter } from 'react-router';

export const router = createBrowserRouter([
  { path: '/sign-in', element: <SignInPage /> },
  {
    path: '/',
    element: <Layout />,
    children: [
      { index: true, element: <SectionPage section="home" key="home" /> },
      // the business's id in the address, never its name
      { path: 'businesses', element: <BusinessesPage /> },
      { path: 'businesses/new', element: <NewBusinessPage /> },
      { path: 'businesses/new-test', element: <NewTestBusinessPage /> },
      { path: 'businesses/:businessId', element: <BusinessPage /> },
      { path: 'people', element: <PeoplePage /> },
      { path: 'money', element: <SectionPage section="money" key="money" /> },
      { path: 'team', element: <TeamPage /> },
      { path: 'platform', element: <SectionPage section="platform" key="platform" /> },
      { path: 'activity', element: <ActivityPage /> },
      { path: '*', element: <NotFoundPage /> },
    ],
  },
]);
