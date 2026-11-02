import { i18n } from '@lingui/core';
import { useEffect } from 'react';
import {
  createBrowserRouter,
  type LoaderFunctionArgs,
  Outlet,
  type RouteObject,
  redirect,
  useMatches,
  useRevalidator,
  useRouteError,
} from 'react-router';
import { loadSession } from '@/api/auth';
import { ApiError, problemMessage } from '@/api/errors';
import { sessionStore, signInContext } from '@/api/session';
import { AppShell } from '@/components/layout/app-shell';
import { ErrorState } from '@/components/patterns/states';
import { Spinner } from '@/components/ui/spinner';

/**
 * Every route names its title as a fixed message; document.title is built only from these, never from data
 * on the screen (PADR-070 §7: no personal data in titles). Route params are IDs only.
 */
export interface RouteHandle {
  title: { id: string; message: string };
}

const APP_NAME = { id: 'app.name', message: 'Clinic CRM' };
const title = (id: string, message: string): RouteHandle => ({ title: { id, message } });

function TitleSync() {
  const matches = useMatches();
  const handle = [...matches].reverse().find((m) => (m.handle as RouteHandle | undefined)?.title)?.handle as
    | RouteHandle
    | undefined;
  const page = handle ? i18n._(handle.title.id, undefined, { message: handle.title.message }) : null;
  useEffect(() => {
    const app = i18n._(APP_NAME.id, undefined, { message: APP_NAME.message });
    document.title = page ? `${page} · ${app}` : app;
  }, [page]);
  return null;
}

function RootLayout() {
  return (
    <>
      <TitleSync />
      <Outlet />
    </>
  );
}

function PlaceholderPage({ title }: { title: string }) {
  return (
    <div className="p-6">
      <h1 className="text-[length:var(--text-xl)] font-semibold text-[var(--color-ink)]">{title}</h1>
      <p className="mt-1 text-[length:var(--text-sm)] text-[var(--color-muted)]">
        This screen is not built yet.
      </p>
    </div>
  );
}

const t = (id: string, message: string) => i18n._(id, undefined, { message });

/** While the first session check runs: a calm, centred notice instead of a blank page (B1). */
function SessionCheck() {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-3 bg-[var(--color-canvas)]">
      <Spinner decorative />
      <p role="status" className="text-[length:var(--text-sm)] text-[var(--color-muted)]">
        {t('session.checking', 'Checking your session…')}
      </p>
    </main>
  );
}

/** The session check failed for a reason other than "not signed in": the server or the network (B1). */
function SessionCheckError() {
  const error = useRouteError();
  const { revalidate, state } = useRevalidator();
  const description =
    error instanceof ApiError
      ? problemMessage(error)
      : t('signIn.offline', 'We could not reach the server. Check your connection and try again.');
  return (
    <main className="flex min-h-screen items-center justify-center bg-[var(--color-canvas)] p-4">
      <ErrorState
        variant="full-page"
        title={t('session.checkFailed', 'We could not check your session')}
        description={description}
        correlationId={error instanceof ApiError ? (error.correlationId ?? undefined) : undefined}
        onRetry={state === 'idle' ? () => void revalidate() : undefined}
      />
    </main>
  );
}

/** The staff screens need a live session: ask the server once per page load, then trust the memory copy. */
export async function requireSession({ request }: LoaderFunctionArgs) {
  if (sessionStore.get()) return null;
  if (await loadSession()) return null;
  signInContext.set({ returnTo: new URL(request.url).pathname }); // ids only; the query string is dropped
  throw redirect('/sign-in');
}

/** Someone already signed in who opens /sign-in goes to the app (P1). */
async function signInLoader() {
  if (sessionStore.get() || (await loadSession().catch(() => null))) throw redirect('/');
  return null;
}

const devRoutes: RouteObject[] = import.meta.env.DEV
  ? [
      {
        path: '_gallery',
        lazy: () => import('./gallery/gallery-page.tsx'),
        handle: title('title.gallery', 'Gallery'),
      },
      {
        path: '_mock/today',
        lazy: () => import('./gallery/mock-today.tsx'),
        handle: title('title.today', 'Today'),
      },
      {
        path: '_mock/inbox',
        lazy: () => import('./gallery/mock-inbox.tsx'),
        handle: title('title.inbox', 'Inbox'),
      },
      {
        path: '_mock/patient',
        lazy: () => import('./gallery/mock-patient.tsx'),
        handle: title('title.patient', 'Patient'),
      },
    ]
  : [];

export const routes: RouteObject[] = [
  {
    element: <RootLayout />,
    hydrateFallbackElement: <SessionCheck />,
    children: [
      {
        path: 'sign-in',
        loader: signInLoader,
        lazy: () => import('./pages/sign-in.tsx'),
        handle: title('title.signIn', 'Sign in'),
      },
      {
        element: <AppShell />,
        loader: requireSession,
        errorElement: <SessionCheckError />,
        children: [
          { index: true, lazy: () => import('./pages/today.tsx'), handle: title('title.today', 'Today') },
          { path: 'today', lazy: () => import('./pages/today.tsx'), handle: title('title.today', 'Today') },
          {
            path: 'inbox',
            element: <PlaceholderPage title="Inbox" />,
            handle: title('title.inbox', 'Inbox'),
          },
          {
            path: 'calendar',
            element: <PlaceholderPage title="Calendar" />,
            handle: title('title.calendar', 'Calendar'),
          },
          {
            path: 'patients',
            element: <PlaceholderPage title="Patients" />,
            handle: title('title.patients', 'Patients'),
          },
          {
            path: 'enquiries',
            element: <PlaceholderPage title="Enquiries" />,
            handle: title('title.enquiries', 'Enquiries'),
          },
          {
            path: 'reports',
            element: <PlaceholderPage title="Reports" />,
            handle: title('title.reports', 'Reports'),
          },
          {
            path: 'settings',
            element: <PlaceholderPage title="Settings" />,
            handle: title('title.settings', 'Settings'),
          },
        ],
      },
      ...devRoutes,
    ],
  },
];

export const router = createBrowserRouter(routes);
