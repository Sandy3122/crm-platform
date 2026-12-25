// The Ads screens (M16-07), by route pattern (the patterns come from nav/config.ts, Ads module). Each is a lazy module that
// exports `Component`. Pages the config does not list yet are not here.
import type { RouteObject } from 'react-router';

export const routes: Record<string, NonNullable<RouteObject['lazy']>> = {
  '/ads/websites': () => import('./websites.tsx'),
  '/ads/url-values': () => import('./url-values.tsx'),
  '/ads/meaning': () => import('./meaning.tsx'),
};
