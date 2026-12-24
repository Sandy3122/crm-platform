// Addresses that moved out of Settings (M16-07a). A bookmark or a link in an old message must still open the page,
// with its search parameters (`?endpoint=<id>`, `?client=<id>&days=`) and its hash. Pure data and one pure
// function (no router, no DOM), so config.test.ts checks every row against the live route table.
//
// A row is exact: an old address that is not in this table is simply an unknown address. Never add a row for an
// address that is also a live route.

/** old path -> new path (the final page, not a group that would redirect a second time) */
export const LEGACY_PATHS: Readonly<Record<string, string>> = {
  '/settings/workspace/team': '/team/people',
  '/settings/workspace/roles': '/team/roles',
  '/settings/workspace/field-visibility': '/team/field-visibility',
  '/settings/automations': '/automations/workflows',
  '/settings/automations/workflows': '/automations/workflows',
  '/settings/automations/standard-messages': '/automations/standard-messages',
  '/settings/customisation/products': '/products',
  '/settings/developers': '/developers/webhooks',
  '/settings/developers/webhooks': '/developers/webhooks',
  '/settings/developers/api-usage': '/developers/api-clients',
  // never live: e-mails about usage and billing sent before M16-07a carried these two
  '/settings/usage': '/settings/workspace/usage',
  '/settings/billing': '/settings/workspace/billing',
};

/** Where an old address leads, keeping what came after the path; `undefined` when the path did not move. */
export function legacyTarget(pathname: string, search = '', hash = ''): string | undefined {
  // the router matches without regard to case, so the table is looked up in lower case
  const to = LEGACY_PATHS[(pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname).toLowerCase()];
  return to ? `${to}${search}${hash}` : undefined;
}
