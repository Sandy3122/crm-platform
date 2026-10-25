import { createBrowserRouter, Outlet } from 'react-router';

function RootLayout() {
  return <Outlet />;
}

function Home() {
  return (
    <div className="min-h-screen bg-[var(--color-canvas)] text-[var(--color-ink)] p-4">
      <h1 className="text-2xl font-semibold">CRM Platform</h1>
      <p className="text-[var(--color-muted)] mt-2">Staff UI — scaffold ready.</p>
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
    children: [{ index: true, element: <Home /> }, ...devRoutes],
  },
]);
