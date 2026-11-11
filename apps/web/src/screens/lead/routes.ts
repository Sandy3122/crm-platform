// The Lead screens (API: inquiry), by route pattern (the patterns come from nav/config.ts). Each one is a lazy
// module that exports `Component`, so no screen is in the first download. A Lead cannot be merged (the API never
// answers 301 for an Inquiry), so there is no merge handling here beyond what useRecord does for every type.
import type { RouteObject } from 'react-router';

export const routes: Record<string, NonNullable<RouteObject['lazy']>> = {
  '/leads': () => import('./list.tsx'),
  '/leads/:id': () => import('./detail.tsx'),
  '/leads/:id/history': () => import('./history.tsx'),
};
