// The Activity screens (API: task), by route pattern (the patterns come from nav/config.ts). Each one is a lazy
// module that exports `Component`. An Activity has no tabs and cannot be merged.
import type { RouteObject } from 'react-router';

export const routes: Record<string, NonNullable<RouteObject['lazy']>> = {
  '/activities': () => import('./list.tsx'),
  '/activities/:id': () => import('./detail.tsx'),
};
