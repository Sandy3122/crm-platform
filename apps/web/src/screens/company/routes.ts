// Route patterns of this record type's screens (patterns from nav/config.ts) and the lazy module of each, for
// example `'/leads': () => import('./list.tsx')`. Each module exports `Component`. Not built yet: empty.
import type { RouteObject } from 'react-router';

export const routes: Record<string, NonNullable<RouteObject['lazy']>> = {};
