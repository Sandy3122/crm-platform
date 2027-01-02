// The console's addresses: page names only, never a business name or anything about a person (PADR-102 point 8).

import { Layout } from '@ops/components/layout';
import { PageErrorBoundary } from '@ops/components/page-error-boundary';
import { ActivityPage } from '@ops/pages/activity';
import { BusinessPage } from '@ops/pages/business';
import { BusinessesPage } from '@ops/pages/businesses';
import { HomePage } from '@ops/pages/home';
import { NewBusinessPage } from '@ops/pages/new-business';
import { NewTestBusinessPage } from '@ops/pages/new-test-business';
import { NotFoundPage } from '@ops/pages/not-found';
import { PeoplePage } from '@ops/pages/people';
import { PlatformEmailPage } from '@ops/pages/platform/email';
import { PlatformIndexPage } from '@ops/pages/platform/index';
import { PlatformMaintenancePage } from '@ops/pages/platform/maintenance';
import { SectionPage } from '@ops/pages/section';
import { SignInPage } from '@ops/pages/sign-in';
import { TeamPage } from '@ops/pages/team';
import { lazy, type ReactNode, Suspense } from 'react';
import { BrowserRouter, type RouteObject, useLocation, useRoutes } from 'react-router';
import { LoadingState } from '@/components/patterns/states';

// M17-11 to M17-13: the money pages load on first visit (the console's bundle stays small)
const MoneyPage = lazy(() => import('@ops/pages/money'));
const PlatformPaymentsPage = lazy(() => import('@ops/pages/platform-payments'));
// M17-19: system health, loaded on first visit
const HealthPage = lazy(() => import('@ops/pages/health'));
// M17-22
const NoticesPage = lazy(() => import('@ops/pages/notices'));
const later = (page: ReactNode) => (
  <Suspense fallback={<LoadingState variant="table" rows={6} />}>{page}</Suspense>
);

// The plan editor is for the owner only and is opened rarely: it loads when it is opened, not with the first page.
const PlansPage = lazy(() => import('@ops/pages/plans').then((m) => ({ default: m.PlansPage })));
// Platform settings (sign-up limit, Unite live hosts) is opened rarely too: it loads when it is opened (ops entry budget, M15).
const PlatformSettingsPage = lazy(() =>
  import('@ops/pages/platform/settings').then((m) => ({ default: m.PlatformSettingsPage })),
);

export const routes: RouteObject[] = [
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
      { path: 'people', element: <PeoplePage /> },
      { path: 'money', element: later(<MoneyPage />) },
      { path: 'notices', element: later(<NoticesPage />) },
      { path: 'team', element: <TeamPage /> },
      // M17-20 / M17-21: the Platform pages (owners)
      { path: 'platform', element: <PlatformIndexPage /> },
      { path: 'platform/settings', element: later(<PlatformSettingsPage />) },
      { path: 'platform/maintenance', element: <PlatformMaintenancePage /> },
      { path: 'platform/email', element: <PlatformEmailPage /> },
      // the plan editor (M17-08): owner only, under Platform
      { path: 'platform/plans', element: later(<PlansPage />) },
      { path: 'platform/payments', element: later(<PlatformPaymentsPage />) },
      { path: 'health', element: later(<HealthPage />) },
      { path: 'activity', element: <ActivityPage /> },
      { path: '*', element: <NotFoundPage /> },
    ],
  },
];

function Pages() {
  // a page that fails to draw shows the error state; going to another page clears it
  const { pathname } = useLocation();
  return <PageErrorBoundary resetKey={pathname}>{useRoutes(routes)}</PageErrorBoundary>;
}

// The declarative router (BrowserRouter + useRoutes), not createBrowserRouter: the console uses no loaders, actions or
// fetchers, and the data router alone added about 16 kB gzip to the bundle (M17 bundle budget).
export function AppRouter() {
  return (
    <BrowserRouter>
      <Pages />
    </BrowserRouter>
  );
}
