// The Deal screens, by route pattern (the patterns come from nav/config.ts). Each one is a lazy module that
// exports `Component`, so no screen is in the first download. A Deal cannot be merged (the API never answers 301
// for a Deal), so there is no merge handling here beyond what useRecord does for every type.
import type { RouteObject } from 'react-router';

export const routes: Record<string, NonNullable<RouteObject['lazy']>> = {
  '/deals': () => import('./list.tsx'),
  '/deals/:id': () => import('./detail.tsx'),
  '/deals/:id/parties': () => import('./tabs').then((m) => ({ Component: m.Parties })),
  '/deals/:id/subjects': () => import('./tabs').then((m) => ({ Component: m.Subjects })),
};
