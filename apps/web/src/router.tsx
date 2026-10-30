import { createBrowserRouter, Outlet } from 'react-router';
import { AppShell } from '@/components/layout/app-shell';

function RootLayout() {
  return <Outlet />;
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

const devRoutes = import.meta.env.DEV
  ? [
      {
        path: '_gallery',
        lazy: () => import('./gallery/gallery-page.tsx'),
      },
      {
        path: '_mock/today',
        lazy: () => import('./gallery/mock-today.tsx'),
      },
      {
        path: '_mock/inbox',
        lazy: () => import('./gallery/mock-inbox.tsx'),
      },
      {
        path: '_mock/patient',
        lazy: () => import('./gallery/mock-patient.tsx'),
      },
    ]
  : [];

export const router = createBrowserRouter([
  {
    element: <RootLayout />,
    children: [
      {
        element: <AppShell />,
        children: [
          { index: true, lazy: () => import('./pages/today.tsx') },
          { path: 'today', lazy: () => import('./pages/today.tsx') },
          { path: 'inbox', element: <PlaceholderPage title="Inbox" /> },
          { path: 'calendar', element: <PlaceholderPage title="Calendar" /> },
          { path: 'patients', element: <PlaceholderPage title="Patients" /> },
          { path: 'enquiries', element: <PlaceholderPage title="Enquiries" /> },
          { path: 'reports', element: <PlaceholderPage title="Reports" /> },
          { path: 'settings', element: <PlaceholderPage title="Settings" /> },
        ],
      },
      ...devRoutes,
    ],
  },
]);
