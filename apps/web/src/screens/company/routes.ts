// The Company screens, by route pattern (the patterns come from nav/config.ts). Each one is a lazy module that
// exports `Component`, so no screen is in the first download. A Company cannot be merged (the API never answers
// 301 for it), so there is no merge handling here beyond what useRecord does for every type.
import type { RouteObject } from 'react-router';

export const routes: Record<string, NonNullable<RouteObject['lazy']>> = {
  '/companies': () => import('./list.tsx'),
  '/companies/:id': () => import('./detail.tsx'),
  '/companies/:id/contacts': () => import('./contacts.tsx'),
};
