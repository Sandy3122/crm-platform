// The Calendar screen, by route pattern (the pattern comes from nav/config.ts). A lazy module that exports
// `Component`, so the grid and everything it needs load only when someone opens the Calendar.
import type { RouteObject } from 'react-router';

export const routes: Record<string, NonNullable<RouteObject['lazy']>> = {
  '/calendar': () => import('./screen.tsx'),
};
