// The console's menu and who sees each entry (PADR-102 point 6). The server's ops permission point stays the judge of
// every action (403 role_forbidden); this table only keeps an entry out of sight for a role that could do nothing there,
// and gives a typed address its no-permission state. Kept free of words and React so it can be tested on its own.

export const ROLES = ['owner', 'support', 'billing'] as const;
export type OpsRole = (typeof ROLES)[number];

export type MenuKey =
  | 'home'
  | 'businesses'
  | 'people'
  | 'money'
  | 'notices'
  | 'team'
  | 'platform'
  | 'health'
  | 'activity';

export interface MenuEntry {
  key: MenuKey;
  path: string;
  roles: readonly OpsRole[];
}

const ALL = ROLES;

/** In menu order. */
export const MENU: readonly MenuEntry[] = [
  // the decision-due list and the shared overview: every role
  { key: 'home', path: '/', roles: ALL },
  // support creates and helps businesses; billing records bundles and payments on a business's page
  { key: 'businesses', path: '/businesses', roles: ALL },
  // staff users across businesses: reset a second factor, clear an IP list (no money)
  { key: 'people', path: '/people', roles: ['owner', 'support'] },
  // bundles, payments, invoices, payment links
  { key: 'money', path: '/money', roles: ['owner', 'billing'] },
  // M17-22: notices to businesses (planned work, new features): owner and support
  { key: 'notices', path: '/notices', roles: ['owner', 'support'] },
  // invite, disable, change roles: owners only
  { key: 'team', path: '/team', roles: ['owner'] },
  // settings, keys, maintenance, health, notices
  { key: 'platform', path: '/platform', roles: ['owner'] },
  // M17-19: failed and stuck background tasks, failing deliveries, broken connections, held messages (counts only)
  { key: 'health', path: '/health', roles: ['owner', 'support'] },
  // our team's activity log and its download
  { key: 'activity', path: '/activity', roles: ['owner'] },
];

export const isRole = (v: unknown): v is OpsRole =>
  typeof v === 'string' && (ROLES as readonly string[]).includes(v);

/** The entries a role sees, in menu order. A role the app does not know sees Home only. */
export function menuFor(role: unknown): MenuEntry[] {
  if (!isRole(role)) return MENU.filter((e) => e.key === 'home');
  return MENU.filter((e) => e.roles.includes(role));
}

/** Whether a role may open a menu address (a typed or old address of a hidden entry shows "no permission"). */
export function canOpen(role: unknown, key: MenuKey): boolean {
  return menuFor(role).some((e) => e.key === key);
}
