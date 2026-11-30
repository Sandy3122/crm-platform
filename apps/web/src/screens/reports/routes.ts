// The Reports screens, by route pattern (the patterns come from nav/config.ts). Each one is a lazy module that
// exports `Component`, so none of it is in the first download.
import type { RouteObject } from 'react-router';

export const routes: Record<string, NonNullable<RouteObject['lazy']>> = {
  '/reports': () => import('./report.tsx'),
};
