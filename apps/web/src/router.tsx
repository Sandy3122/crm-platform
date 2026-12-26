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
import { loadSession, logout } from '@/api/auth';
import { ApiError, problemMessage, suspendedWords } from '@/api/errors';
import { sessionStore, signInContext } from '@/api/session';
import { isSuspendedSessionCheck } from '@/api/standing';
import { AppShell } from '@/components/layout/app-shell';
import { ErrorState } from '@/components/patterns/states';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { label } from '@/nav/labels';
import { appRoutes, type RouteHandle } from '@/nav/routes';

export type { RouteHandle };

const APP_NAME = { id: 'app.name', message: 'CRM Platform' };
const title = (id: string, message: string): RouteHandle => ({ title: [{ id, message }] });

function TitleSync() {
  const matches = useMatches();
  const handle = [...matches].reverse().find((m) => (m.handle as RouteHandle | undefined)?.title)?.handle as
    | RouteHandle
    | undefined;
  const page = handle ? handle.title.map(label).join(' · ') : null;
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

const t = (id: string, message: string) => i18n._(id, undefined, { message });

/** While the first session check runs: a calm, centred notice instead of a blank page (B1). */
function SessionCheck() {
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-3 bg-[var(--color-canvas)]">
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
  // a member who is not an administrator of a suspended workspace: say so and offer sign-out, never a retry loop
  if (isSuspendedSessionCheck(error)) {
    const signOut = () => {
      void logout()
        .catch(() => undefined)
        .finally(() => window.location.assign('/sign-in'));
    };
    return (
      <main className="flex min-h-dvh flex-col items-center justify-center gap-2 bg-[var(--color-canvas)] p-4">
        <ErrorState
          variant="full-page"
          title={t('session.suspended', 'This workspace is suspended')}
          description={suspendedWords()}
          className="min-h-0"
        />
        <Button variant="outline" onPress={signOut}>
          {t('session.signOut', 'Sign out')}
        </Button>
      </main>
    );
  }
  const description =
    error instanceof ApiError
      ? problemMessage(error)
      : t('signIn.offline', 'We could not reach the server. Check your connection and try again.');
  return (
    <main className="flex min-h-dvh items-center justify-center bg-[var(--color-canvas)] p-4">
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
        path: '_mock/records/contacts',
        lazy: () => import('./gallery/mock-records.tsx'),
        handle: title('title.records', 'Records'),
      },
      {
        path: '_mock/records/contacts/:id',
        lazy: () => import('./gallery/mock-records.tsx'),
        handle: title('title.records', 'Records'),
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
        // self-serve signup (M11-16): public, like sign-in; someone already signed in goes to the app
        path: 'signup',
        loader: signInLoader,
        lazy: () => import('./pages/signup.tsx'),
        handle: title('title.signup', 'Create your workspace'),
      },
      {
        // the staff invite link (M10-13b): no session needed and no sign-in redirect; the page redeems the link
        path: 'invite',
        lazy: () => import('./pages/invite.tsx'),
        handle: title('title.invite', 'Join your team'),
      },
      {
        // M17-16/17: the operator hand-off (a one-time code in the fragment); no session needed, like the invite link
        path: 'handoff',
        lazy: () => import('./pages/handoff.tsx'),
        handle: title('title.handoff', 'Opening read-only view'),
      },
      {
        element: <AppShell />,
        loader: requireSession,
        errorElement: <SessionCheckError />,
        children: [...appRoutes()],
      },
      ...devRoutes,
    ],
  },
];

export const router = createBrowserRouter(routes);
