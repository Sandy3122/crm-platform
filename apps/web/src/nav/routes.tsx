// The route table, built from the one navigation config (config.ts). Every path, title and redirect comes from
// there, so the sidebar, the breadcrumbs and the router cannot disagree. A screen that is built registers itself
// in SCREENS by its path pattern; any other route in the config shows ComingSoon, never a blank page.
import {
  type IndexRouteObject,
  Navigate,
  Outlet,
  type RouteObject,
  redirect,
  useLocation,
} from 'react-router';
import { routes as activityRoutes } from '../screens/activity/routes';
import { routes as adsRoutes } from '../screens/ads/routes';
import { routes as calendarRoutes } from '../screens/calendar/routes';
import { routes as companyRoutes } from '../screens/company/routes';
import { routes as contactRoutes } from '../screens/contact/routes';
import { routes as conversationRoutes } from '../screens/conversation/routes';
import { routes as dealRoutes } from '../screens/deal/routes';
import { routes as leadRoutes } from '../screens/lead/routes';
import { routes as reportRoutes } from '../screens/reports/routes';
import { integrationRoutes, movedRoutes, routes as settingsRoutes } from '../screens/settings/routes';
import { NAV, type NavItem, type NavRoute, navRoutes } from './config';
import type { Msg } from './entities';
import { ComingSoon, NotFoundPage, ScreenFrame } from './frame';
import { LEGACY_PATHS, legacyTarget } from './legacy';

/**
 * Every route names its title as a fixed message; document.title is built only from these, never from data
 * on the screen (PADR-070 §7: no personal data in titles). Route params are IDs only.
 */
export interface RouteHandle {
  /** one or more fixed messages, joined with " · " through the labels seam (labels.ts) */
  title: Msg[];
}

type Lazy = NonNullable<RouteObject['lazy']>;

/**
 * Built screens by route path pattern (for example `/today`, `/contacts/:id`). Everything else is ComingSoon.
 * Each record type registers its own patterns in `screens/<type>/routes.ts` (spread here), so two people building
 * two record types never edit the same lines.
 */
export const SCREENS: Record<string, Lazy> = {
  '/today': () => import('../pages/today.tsx'),
  ...contactRoutes,
  ...companyRoutes,
  ...leadRoutes,
  ...dealRoutes,
  ...activityRoutes,
  ...calendarRoutes,
  ...conversationRoutes,
  ...reportRoutes,
  ...adsRoutes,
  ...settingsRoutes,
  ...movedRoutes,
  ...integrationRoutes,
};

export const NOT_FOUND_TITLE: Msg[] = [{ id: 'title.notFound', message: 'Page not found' }];

function flatten(items: NavItem[], out = new Map<string, NavItem>()): Map<string, NavItem> {
  for (const item of items) {
    out.set(item.id, item);
    flatten(item.children ?? [], out);
  }
  return out;
}

const ITEMS = flatten(NAV);

/** The frame (breadcrumbs, record tabs) around one screen, which is the index child so it loads lazily. */
function framed(
  item: NavItem,
  title: Msg[],
  screen: Pick<IndexRouteObject, 'lazy' | 'element'>,
  path: string,
): RouteObject {
  return {
    path,
    handle: { title } satisfies RouteHandle,
    element: (
      <ScreenFrame item={item}>
        <Outlet />
      </ScreenFrame>
    ),
    children: [{ index: true, ...screen }],
  };
}

function screenRoute(route: NavRoute, item: NavItem): RouteObject {
  if (route.redirectTo) {
    const to = route.redirectTo;
    // A loader redirect, like the session checks in router.tsx: it happens before anything renders.
    return {
      path: route.path,
      loader: () => redirect(to),
      element: null, // never rendered: the loader always redirects
      handle: { title: route.title } satisfies RouteHandle,
    };
  }
  const lazy = SCREENS[route.path];
  const screen: Pick<IndexRouteObject, 'lazy' | 'element'> = lazy
    ? { lazy }
    : { element: <ComingSoon title={route.title} /> };
  return framed(item, route.title, screen, route.path);
}

/**
 * A page that moved out of Settings: the old address opens the new one and keeps the search parameters and the hash
 * (the id of an open item). `replace`, so Back does not return to the address that only redirects.
 */
function MovedPage() {
  const { pathname, search, hash } = useLocation();
  const to = legacyTarget(pathname, search, hash);
  return to ? <Navigate to={to} replace /> : <NotFoundPage />;
}

/** The staff screens inside the signed-in shell: "/" shows Today, every config route, then the catch-all. */
export function appRoutes(): RouteObject[] {
  const routes = navRoutes(NAV).flatMap((route) => {
    const item = ITEMS.get(route.itemId);
    return item ? [screenRoute(route, item)] : [];
  });
  const today = ITEMS.get('today');
  const todayScreen = SCREENS['/today'];
  const home = today && todayScreen ? [framed(today, [today.label], { lazy: todayScreen }, '/')] : [];
  // The catch-all shows a fixed page and never reads the address, so nothing typed in a URL reaches the screen.
  const notFound: RouteObject = {
    path: '*',
    element: <NotFoundPage />,
    handle: { title: NOT_FOUND_TITLE } satisfies RouteHandle,
  };
  const moved = Object.keys(LEGACY_PATHS).map(
    (path): RouteObject => ({
      path,
      element: <MovedPage />,
      handle: { title: NOT_FOUND_TITLE } satisfies RouteHandle,
    }),
  );
  return [...home, ...routes, ...moved, notFound];
}
