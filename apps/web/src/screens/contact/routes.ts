// The Contact screens, by route pattern (the patterns come from nav/config.ts). Each one is a lazy module that
// exports `Component`, so no screen is in the first download. nav/routes.tsx spreads this into SCREENS; a route
// the config defines but no file here registers shows "not built yet", never a blank page.
import type { RouteObject } from 'react-router';

export const routes: Record<string, NonNullable<RouteObject['lazy']>> = {
  '/contacts': () => import('./list.tsx'),
  '/contacts/:id': () => import('./detail.tsx'),
  '/contacts/:id/leads': () => import('./leads.tsx'),
  '/contacts/:id/deals': () => import('./deals.tsx'),
  '/contacts/:id/activities': () => import('./activities.tsx'),
  '/contacts/:id/companies': () => import('./companies.tsx'),
};
