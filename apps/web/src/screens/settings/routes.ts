// The Settings screens (UI1), by route pattern (the patterns come from nav/config.ts, Settings module). Each is a
// lazy module that exports `Component`. Pages the config lists but nobody has built are not
// here: they show ComingSoon until their API exists (docs/build/TASKS-UI1.md).
import type { RouteObject } from 'react-router';

export const routes: Record<string, NonNullable<RouteObject['lazy']>> = {
  '/settings/workspace/team': () => import('./team.tsx'),
  '/settings/workspace/roles': () => import('./roles.tsx'),
  '/settings/workspace/locations': () => import('./locations.tsx'),
  '/settings/lead-settings/stages': () => import('./stages.tsx'),
  '/settings/lead-settings/sources': () => import('./sources.tsx'),
  '/settings/lead-settings/lost-reasons': () => import('./lost-reasons.tsx'),
  '/settings/customisation/custom-fields': () => import('./custom-fields.tsx'),
  '/settings/customisation/words': () => import('./words.tsx'),
  '/settings/account/profile': () => import('./profile.tsx'),
  '/settings/data/saved-views': () => import('./saved-views.tsx'),
  '/settings/data/held-records': () => import('./held-records.tsx'),
  '/settings/data/erasure-review': () => import('./erasure-review.tsx'),
  '/settings/lead-settings/referrers': () => import('./referrers.tsx'),
  '/settings/lead-settings/inactivity': () => import('./inactivity.tsx'),
  '/settings/automations/workflows': () => import('./automations.tsx'),
  '/settings/automations/standard-messages': () => import('./notification-types.tsx'),
  '/settings/integrations/overview': () => import('./integrations.tsx'),
  '/settings/integrations/unite': () => import('./unite.tsx'),
  '/settings/integrations/whatsapp': () => import('./whatsapp.tsx'),
  '/settings/integrations/lead-forms': () => import('./lead-forms.tsx'),
  '/settings/integrations/attention': () => import('./attention.tsx'),
};
