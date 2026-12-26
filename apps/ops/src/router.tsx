// The console's addresses: page names only, never a business name or anything about a person (PADR-102 point 8).

import { Layout } from '@ops/components/layout';
import { BusinessPage } from '@ops/pages/business';
import { BusinessesPage } from '@ops/pages/businesses';
import { NewBusinessPage } from '@ops/pages/new-business';
import { NewTestBusinessPage } from '@ops/pages/new-test-business';
import { NotFoundPage } from '@ops/pages/not-found';
import { SectionPage } from '@ops/pages/section';
import { SignInPage } from '@ops/pages/sign-in';
import { lazy, type ReactNode, Suspense } from 'react';
import { createBrowserRouter } from 'react-router';
import { LoadingState } from '@/components/patterns/states';

// M17-11 to M17-13: the money pages load on first visit (the console's bundle stays small)
const MoneyPage = lazy(() => import('@ops/pages/money'));
const PlatformPaymentsPage = lazy(() => import('@ops/pages/platform-payments'));
// M17-19: system health, loaded on first visit
const HealthPage = lazy(() => import('@ops/pages/health'));
const later = (page: ReactNode) => (
  <Suspense fallback={<LoadingState variant="table" rows={6} />}>{page}</Suspense>
);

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
      { path: 'people', element: <SectionPage section="people" key="people" /> },
      { path: 'money', element: later(<MoneyPage />) },
      { path: 'team', element: <SectionPage section="team" key="team" /> },
      { path: 'platform', element: <SectionPage section="platform" key="platform" /> },
      { path: 'platform/payments', element: later(<PlatformPaymentsPage />) },
      { path: 'health', element: later(<HealthPage />) },
      { path: 'activity', element: <SectionPage section="activity" key="activity" /> },
      { path: '*', element: <NotFoundPage /> },
    ],
  },
]);
