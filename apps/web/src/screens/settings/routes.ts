// The Settings screens (UI1), by route pattern (the patterns come from nav/config.ts, Settings module). Each is a
// lazy module that exports `Component`. Pages the config lists but nobody has built are not
// here: they show ComingSoon until their API exists (docs/build/TASKS-UI1.md).
import type { RouteObject } from 'react-router';

export const routes: Record<string, NonNullable<RouteObject['lazy']>> = {
  '/settings/workspace/operator-access': () =>
    import('./small-pages').then((m) => ({ Component: m.OperatorAccess })),
  '/settings/workspace/usage': () => import('./small-pages').then((m) => ({ Component: m.Usage })),
  '/settings/workspace/billing': () => import('./small-pages').then((m) => ({ Component: m.Billing })),
  '/settings/workspace/locations': () => import('./small-pages').then((m) => ({ Component: m.Locations })),
  '/settings/workspace/booking-setup': () =>
    import('./small-pages').then((m) => ({ Component: m.BookingSetup })),
  '/settings/lead-settings/stages': () => import('./small-pages').then((m) => ({ Component: m.Stages })),
  '/settings/lead-settings/sources': () => import('./small-pages').then((m) => ({ Component: m.Sources })),
  '/settings/lead-settings/lost-reasons': () =>
    import('./small-pages').then((m) => ({ Component: m.LostReasons })),
  '/settings/customisation/custom-fields': () =>
    import('./small-pages').then((m) => ({ Component: m.CustomFields })),
  '/settings/customisation/words': () => import('./small-pages').then((m) => ({ Component: m.Words })),
  '/settings/customisation/tags': () => import('./small-pages').then((m) => ({ Component: m.Tags })),
  '/settings/account/profile': () => import('./small-pages').then((m) => ({ Component: m.Profile })),
  '/settings/account/second-factor': () =>
    import('./small-pages').then((m) => ({ Component: m.SecondFactor })),
  '/settings/account/sign-in-policy': () =>
    import('./small-pages').then((m) => ({ Component: m.SignInPolicy })),
  '/settings/account/ip-restrictions': () =>
    import('./small-pages').then((m) => ({ Component: m.IpRestrictions })),
  '/settings/data/saved-views': () => import('./small-pages').then((m) => ({ Component: m.SavedViews })),
  '/settings/data/held-records': () => import('./small-pages').then((m) => ({ Component: m.HeldRecords })),
  '/settings/data/erasure-review': () =>
    import('./small-pages').then((m) => ({ Component: m.ErasureReview })),
  '/settings/data/lead-log': () => import('./lead-log.tsx'),
  '/settings/lead-settings/referrers': () =>
    import('./small-pages').then((m) => ({ Component: m.Referrers })),
  '/settings/lead-settings/inactivity': () =>
    import('./small-pages').then((m) => ({ Component: m.Inactivity })),
  '/settings/inbox/setup': () => import('./small-pages').then((m) => ({ Component: m.InboxSetup })),
  '/settings/ai/assistant': () => import('./small-pages').then((m) => ({ Component: m.AiAssistant })),
};

// Pages that came out of Settings into the side menu (M16-07a); the files stay here, the routes answer at the new
// addresses. The old addresses are redirected by nav/legacy.ts.
export const movedRoutes: Record<string, NonNullable<RouteObject['lazy']>> = {
  '/team/people': () => import('./small-pages').then((m) => ({ Component: m.Team })),
  '/team/roles': () => import('./small-pages').then((m) => ({ Component: m.Roles })),
  '/team/field-visibility': () => import('./small-pages').then((m) => ({ Component: m.FieldVisibility })),
  '/products': () => import('./small-pages').then((m) => ({ Component: m.Products })),
  '/automations/workflows': () => import('../automations/page.tsx'),
  '/automations/standard-messages': () =>
    import('./small-pages').then((m) => ({ Component: m.NotificationTypes })),
  '/developers/webhooks': () => import('./webhooks.tsx'),
  '/developers/api-clients': () => import('./api-usage.tsx'),
};

// Integrations (UI1-11) moved out of Settings to its own top-level module (owner decision, 2026-12-08); the
// files still live under screens/settings since they share the WhatsApp/Unite/lead-forms data and dialogs built
// there, but the routes answer at /integrations/* now, not /settings/integrations/*.
export const integrationRoutes: Record<string, NonNullable<RouteObject['lazy']>> = {
  '/integrations/overview': () => import('./integrations.tsx'),
  '/integrations/unite': () => import('./unite.tsx'),
  '/integrations/whatsapp': () => import('./whatsapp.tsx'),
  '/integrations/website-tracking': () => import('./website-tracking.tsx'),
  '/integrations/lead-forms': () => import('./lead-forms.tsx'),
  '/integrations/incoming': () => import('../integrations/incoming.tsx'),
  '/integrations/attention': () => import('./small-pages').then((m) => ({ Component: m.Attention })),
};
