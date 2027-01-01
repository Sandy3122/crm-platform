// The one navigation config (05f §7.1 #23; owner spec in docs/build/TASKS-UI0.md:164-202). It drives the route
// table, the sidebar, the bottom bar, the breadcrumbs and the document titles, so they cannot drift apart.
//
// Four levels at most: module (sidebar) > group (optional) > page > tab. A record module (`recordLabel` set) is
// a list page at `/{path}` whose detail page is `/{path}/:id`, and each tab is a real route `/{path}/:id/{tab}`;
// the first tab has an empty path and is the detail page itself. URLs hold ids and fixed words only: the only
// dynamic segment is `:id` and search text never appears in a path.
//
// Pure data and pure functions (no i18n, no DOM, no router) so it is checked in plain node (config.test.ts).
// `permission` names a real catalogue key. It is carried for the day the browser has a permissions source;
// nothing is hidden by it yet, the API stays the one enforcement point (owner decision 2026-11-10).
import {
  BarChart3,
  Building2,
  CalendarDays,
  CodeXml,
  Handshake,
  Inbox,
  LayoutDashboard,
  ListChecks,
  type LucideIcon,
  Megaphone,
  Package,
  Plug,
  Settings,
  Target,
  UserCog,
  Users,
  Workflow,
} from 'lucide-react';
import { ENTITY_DEFAULTS, type EntityKey, type Msg } from './entities';

export type { EntityKey, Msg };

export interface NavTab {
  id: string;
  /** one URL segment; '' marks the first tab, which is the detail page itself */
  path: string;
  label: Msg;
  permission?: string;
}

export interface NavItem {
  id: string;
  label: Msg;
  icon: LucideIcon;
  /** Lucide name, for the right-to-left flip list in components/ui/icon.tsx */
  iconName: string;
  /** one URL segment under its parent */
  path: string;
  permission?: string;
  /**
   * How children show. Only a secondary list in the sidebar is built; the spec's `dropdown` arrives with the
   * first module that needs it, so the field is not offered before it does something.
   */
  subNav?: 'sidebar';
  children?: NavItem[];
  tabs?: NavTab[];
  /** set on a record module: the singular word for its detail page (breadcrumbs, titles) */
  recordLabel?: Msg;
  /** set on a record module: which core record it shows; `recordPath()` (paths.ts) finds the module by it */
  entity?: EntityKey;
  section?: 'main' | 'admin';
  bottomBar?: boolean;
  /** a page that opens one item in place by a search parameter holding its id (`?endpoint=<id>`): the page's crumb then links back to its list */
  inPlace?: string;
}

const m = (id: string, message: string): Msg => ({ id, message });

/** A Settings page: a leaf under a group, with the small icon the sidebar list does not draw. */
const page = (id: string, path: string, label: Msg, permission?: string): NavItem => ({
  id,
  label,
  icon: Settings,
  iconName: 'Settings',
  path,
  ...(permission ? { permission } : {}),
});

const OVERVIEW: NavTab = { id: 'overview', path: '', label: m('nav.tab.overview', 'Overview') };

export const NAV: NavItem[] = [
  {
    id: 'today',
    label: m('nav.today', 'Today'),
    icon: LayoutDashboard,
    iconName: 'LayoutDashboard',
    path: 'today',
    section: 'main',
    bottomBar: true,
  },
  {
    id: 'inbox',
    label: m('nav.inbox', 'Inbox'),
    icon: Inbox,
    iconName: 'Inbox',
    path: 'inbox',
    permission: 'conversations.view',
    section: 'main',
    bottomBar: true,
  },
  {
    id: 'calendar',
    label: m('nav.calendar', 'Calendar'),
    icon: CalendarDays,
    iconName: 'CalendarDays',
    path: 'calendar',
    section: 'main',
  },
  {
    id: 'contacts',
    label: ENTITY_DEFAULTS.contact.many,
    recordLabel: ENTITY_DEFAULTS.contact.one,
    entity: 'contact',
    icon: Users,
    iconName: 'Users',
    path: 'contacts',
    permission: 'contacts.view',
    section: 'main',
    bottomBar: true,
    tabs: [
      OVERVIEW,
      { id: 'leads', path: 'leads', label: ENTITY_DEFAULTS.inquiry.many },
      { id: 'deals', path: 'deals', label: ENTITY_DEFAULTS.deal.many },
      { id: 'activities', path: 'activities', label: ENTITY_DEFAULTS.task.many },
      { id: 'companies', path: 'companies', label: ENTITY_DEFAULTS.company.many },
    ],
  },
  {
    id: 'companies',
    label: ENTITY_DEFAULTS.company.many,
    recordLabel: ENTITY_DEFAULTS.company.one,
    entity: 'company',
    icon: Building2,
    iconName: 'Building2',
    path: 'companies',
    permission: 'companies.view',
    section: 'main',
    tabs: [OVERVIEW, { id: 'contacts', path: 'contacts', label: ENTITY_DEFAULTS.contact.many }],
  },
  {
    id: 'leads',
    label: ENTITY_DEFAULTS.inquiry.many,
    recordLabel: ENTITY_DEFAULTS.inquiry.one,
    entity: 'inquiry',
    icon: Target,
    iconName: 'Target',
    path: 'leads',
    permission: 'inquiries.view',
    section: 'main',
    bottomBar: true,
    tabs: [OVERVIEW, { id: 'history', path: 'history', label: m('nav.tab.history', 'Stage history') }],
  },
  {
    id: 'deals',
    label: ENTITY_DEFAULTS.deal.many,
    recordLabel: ENTITY_DEFAULTS.deal.one,
    entity: 'deal',
    icon: Handshake,
    iconName: 'Handshake',
    path: 'deals',
    permission: 'deals.view',
    section: 'main',
    tabs: [
      OVERVIEW,
      { id: 'parties', path: 'parties', label: m('nav.tab.parties', 'Parties') },
      { id: 'subjects', path: 'subjects', label: m('nav.tab.subjects', 'Linked records') },
    ],
  },
  {
    id: 'activities',
    label: ENTITY_DEFAULTS.task.many,
    recordLabel: ENTITY_DEFAULTS.task.one,
    entity: 'task',
    icon: ListChecks,
    iconName: 'ListChecks',
    path: 'activities',
    permission: 'tasks.view',
    section: 'main',
  },
  {
    id: 'reports',
    label: m('nav.reports', 'Reports'),
    icon: BarChart3,
    iconName: 'BarChart3',
    path: 'reports',
    permission: 'reports.view',
    section: 'main',
  },
  {
    id: 'automations',
    label: m('nav.automations', 'Automations'),
    icon: Workflow,
    iconName: 'Workflow',
    path: 'automations',
    section: 'main',
    children: [
      {
        ...page(
          'automations-workflows',
          'workflows',
          m('nav.automationsWorkflows', 'All automations'),
          'workflows.view',
        ),
        // with one automation open the crumb "All automations" is the link back to the list
        inPlace: 'workflow',
      },
      page(
        'automations-notifications',
        'standard-messages',
        m('nav.automationsStandardMessages', 'Standard messages'),
        'workflows.view',
      ),
    ],
  },
  {
    id: 'ads',
    label: m('nav.ads', 'Ads'),
    icon: Megaphone,
    iconName: 'Megaphone',
    path: 'ads',
    section: 'main',
    children: [
      {
        ...page('ads-websites', 'websites', m('nav.adsWebsites', 'Websites'), 'tracking.manage'),
        inPlace: 'website',
      },
      page('ads-url-values', 'url-values', m('nav.adsUrlValues', 'URL values'), 'tracking.manage'),
      page('ads-meaning', 'meaning', m('nav.adsMeaning', 'Meaning of values'), 'tracking.manage'),
      page('ads-connections', 'connections', m('nav.adsConnections', 'Connections'), 'ad_results.view'),
      page('ads-results', 'results', m('nav.adsResults', 'What is sent'), 'ad_results.view'),
      page('ads-log', 'log', m('nav.adsLog', 'Log'), 'ad_results.view'),
    ],
  },
  {
    id: 'products',
    label: m('nav.products', 'Products'),
    icon: Package,
    iconName: 'Package',
    path: 'products',
    permission: 'deals.manage',
    section: 'main',
  },
  {
    id: 'team',
    label: m('nav.team', 'Team'),
    icon: UserCog,
    iconName: 'UserCog',
    path: 'team',
    section: 'admin',
    children: [
      page('people', 'people', m('nav.people', 'People'), 'members.manage'),
      page('roles', 'roles', m('nav.roles', 'Roles'), 'roles.manage'),
      page(
        'field-visibility',
        'field-visibility',
        m('nav.fieldVisibility', 'Field visibility'),
        'roles.manage',
      ),
    ],
  },
  {
    id: 'integrations',
    label: m('nav.integrations', 'Integrations'),
    icon: Plug,
    iconName: 'Plug',
    path: 'integrations',
    section: 'admin',
    children: [
      page(
        'integrations-overview',
        'overview',
        m('nav.integrationsOverview', 'Overview'),
        'integrations.manage',
      ),
      page('integrations-unite', 'unite', m('nav.integrationsUnite', 'Unite'), 'integrations.view'),
      page(
        'integrations-whatsapp',
        'whatsapp',
        m('nav.integrationsWhatsapp', 'WhatsApp'),
        'integrations.view',
      ),
      page(
        'integrations-website-tracking',
        'website-tracking',
        m('nav.integrationsWebsiteTracking', 'Website tracking'),
        'integrations.view',
      ),
      page(
        'integrations-lead-forms',
        'lead-forms',
        m('nav.integrationsLeadForms', 'Lead forms'),
        'integrations.view',
      ),
      {
        ...page(
          'integrations-incoming',
          'incoming',
          m('nav.integrationsIncoming', 'Incoming webhooks'),
          'integrations.view',
        ),
        inPlace: 'source',
      },
      page(
        'integrations-attention',
        'attention',
        m('nav.integrationsAttention', 'Needs attention'),
        'integrations.view',
      ),
    ],
  },
  {
    id: 'developers',
    label: m('nav.developers', 'Developers'),
    icon: CodeXml,
    iconName: 'CodeXml',
    path: 'developers',
    section: 'admin',
    children: [
      {
        ...page('webhooks', 'webhooks', m('nav.webhooks', 'Webhooks'), 'webhooks.manage'),
        inPlace: 'endpoint',
      },
      {
        ...page('api-clients', 'api-clients', m('nav.apiClients', 'API clients'), 'service_clients.manage'),
        inPlace: 'client',
      },
    ],
  },
  {
    id: 'settings',
    label: m('nav.settings', 'Settings'),
    icon: Settings,
    iconName: 'Settings',
    path: 'settings',
    section: 'admin',
    subNav: 'sidebar',
    children: [
      {
        id: 'workspace',
        label: m('nav.workspace', 'Workspace'),
        icon: Settings,
        iconName: 'Settings',
        path: 'workspace',
        children: [
          page('locations', 'locations', m('nav.locations', 'Locations'), 'locations.view'),
          page('booking-setup', 'booking-setup', m('nav.bookingSetup', 'Booking setup'), 'scheduling.manage'),
          page(
            'operator-access',
            'operator-access',
            m('nav.operatorAccess', 'Operator access'),
            'operator_access.manage',
          ),
          page('usage', 'usage', m('nav.usage', 'Usage and plan'), 'usage.view'),
          page('billing', 'billing', m('nav.billing', 'Billing'), 'billing.view'),
        ],
      },
      {
        id: 'lead-settings',
        label: m('nav.leadSettings', 'Lead settings'),
        icon: Settings,
        iconName: 'Settings',
        path: 'lead-settings',
        children: [
          page('stages', 'stages', m('nav.stages', 'Stages'), 'inquiries.view'),
          page('sources', 'sources', m('nav.sources', 'Sources'), 'inquiries.view'),
          page('lost-reasons', 'lost-reasons', m('nav.lostReasons', 'Lost reasons'), 'inquiries.view'),
          page('referrers', 'referrers', m('nav.referrers', 'Referrers'), 'inquiries.view'),
          page('inactivity', 'inactivity', m('nav.inactivity', 'Inactivity rule'), 'inquiry_settings.manage'),
        ],
      },
      {
        id: 'inbox-settings',
        label: m('nav.inboxSettings', 'Inbox'),
        icon: Settings,
        iconName: 'Settings',
        path: 'inbox',
        children: [page('inbox-setup', 'setup', m('nav.inboxSetup', 'Inbox setup'), 'conversations.view')],
      },
      {
        id: 'ai-settings',
        label: m('nav.aiSettings', 'AI'),
        icon: Settings,
        iconName: 'Settings',
        path: 'ai',
        children: [
          page('ai-assistant', 'assistant', m('nav.aiAssistant', 'AI assistant'), 'ai.assistant.manage'),
        ],
      },
      {
        id: 'data',
        label: m('nav.data', 'Data'),
        icon: Settings,
        iconName: 'Settings',
        path: 'data',
        children: [
          page('saved-views', 'saved-views', m('nav.savedViews', 'Saved views'), 'inquiries.view'),
          page('held-records', 'held-records', m('nav.heldRecords', 'Held records'), 'retention_hold.view'),
          page(
            'erasure-review',
            'erasure-review',
            m('nav.erasureReview', 'Erasure review'),
            'retention.manage',
          ),
          page('lead-log', 'lead-log', m('nav.leadLog', 'Lead log'), 'integrations.view'),
        ],
      },
      {
        id: 'customisation',
        label: m('nav.customisation', 'Customisation'),
        icon: Settings,
        iconName: 'Settings',
        path: 'customisation',
        children: [
          page('words', 'words', m('nav.words', 'Words')),
          page(
            'custom-fields',
            'custom-fields',
            m('nav.customFields', 'Custom fields'),
            'custom_fields.manage',
          ),
          page('tags', 'tags', m('nav.tags', 'Tags'), 'contacts.manage'),
        ],
      },
      {
        id: 'account',
        label: m('nav.account', 'Account'),
        icon: Settings,
        iconName: 'Settings',
        path: 'account',
        children: [
          page('profile', 'profile', m('nav.profile', 'Profile')),
          page('second-factor', 'second-factor', m('nav.secondFactor', 'Second factor')),
          page(
            'sign-in-policy',
            'sign-in-policy',
            m('nav.signInPolicy', 'Sign-in policy'),
            'sign_in_policy.manage',
          ),
          page(
            'ip-restrictions',
            'ip-restrictions',
            m('nav.ipRestrictions', 'IP restrictions'),
            'security.manage',
          ),
        ],
      },
    ],
  },
];

/* ---- derived data ---- */

export type NavRouteKind = 'module' | 'group' | 'page' | 'detail' | 'tab';

export interface NavRoute {
  /** absolute path pattern, e.g. `/contacts/:id/deals` */
  path: string;
  itemId: string;
  kind: NavRouteKind;
  /**
   * The fixed title of this route as one or more messages, joined with " · " at render time through the labels
   * seam (labels.ts), so a tenant's own word reaches titles too. Never data from the screen (PADR-070 §7).
   */
  title: Msg[];
  permission?: string;
  /** for a group: the path of its first page, where the group redirects */
  redirectTo?: string;
}

/** Joins path parts into one absolute path: parts may or may not start with a slash, the result never has `//`. */
const join = (...parts: string[]): string =>
  `/${parts
    .flatMap((p) => p.split('/'))
    .filter(Boolean)
    .join('/')}`;

function firstPagePath(item: NavItem, base: string): string {
  const here = join(base, item.path);
  const first = item.children?.[0];
  return first ? firstPagePath(first, here) : here;
}

/** Every route the config defines, in order: parents before children. */
export function navRoutes(items: NavItem[], base = ''): NavRoute[] {
  const out: NavRoute[] = [];
  for (const item of items) {
    const path = join(base, item.path);
    const isModule = base === '';
    const hasChildren = (item.children?.length ?? 0) > 0;
    const kind: NavRouteKind = isModule ? 'module' : hasChildren ? 'group' : 'page';
    out.push({
      path,
      itemId: item.id,
      kind,
      title: [item.label],
      permission: item.permission,
      redirectTo: hasChildren ? firstPagePath(item, base) : undefined,
    });
    if (item.recordLabel) {
      const record = item.recordLabel;
      out.push({
        path: `${path}/:id`,
        itemId: item.id,
        kind: 'detail',
        title: [record],
        permission: item.permission,
      });
      for (const tab of item.tabs ?? []) {
        if (tab.path === '') continue; // the first tab is the detail page
        out.push({
          path: `${path}/:id/${tab.path}`,
          itemId: item.id,
          kind: 'tab',
          title: [record, tab.label],
          permission: tab.permission ?? item.permission,
        });
      }
    }
    if (hasChildren) out.push(...navRoutes(item.children ?? [], path));
  }
  return out;
}

/** The deepest level reached: module 1, then group or page, then tab (a record's detail page counts as a page). */
export function navDepth(items: NavItem[], level = 1): number {
  let deepest = 0;
  for (const item of items) {
    let here = level;
    if (item.recordLabel) here = Math.max(here, level + 1); // detail page
    if (item.tabs && item.tabs.length > 0) here = Math.max(here, item.recordLabel ? level + 2 : level + 1);
    if (item.children?.length) here = Math.max(here, navDepth(item.children, level + 1));
    deepest = Math.max(deepest, here);
  }
  return deepest;
}

export interface Crumb {
  label: Msg;
  /** absent on the last crumb (the current page) */
  to?: string;
}

/** Breadcrumbs for a pathname, from the config alone: labels are fixed messages, never record data. */
export function breadcrumbs(pathname: string, items: NavItem[]): Crumb[] {
  const segments = pathname.split('/').filter(Boolean);
  const crumbs: Crumb[] = [];
  let level: NavItem[] = items;
  let base = '';
  let i = 0;
  let item: NavItem | undefined;
  while (i < segments.length) {
    item = level.find((x) => x.path === segments[i]);
    if (!item) break;
    base = join(base, item.path);
    crumbs.push({ label: item.label, to: item.children?.length ? undefined : base }); // a group only redirects
    i += 1;
    if (item.children?.length && i < segments.length) {
      level = item.children;
      continue;
    }
    break;
  }
  if (crumbs.length === 0) return [];
  if (item?.recordLabel && i < segments.length) {
    const id = segments[i] ?? '';
    const detail = `${base}/${id}`;
    crumbs.push({ label: item.recordLabel, to: detail });
    const tabSegment = segments[i + 1];
    const tab = tabSegment ? item.tabs?.find((t) => t.path === tabSegment) : undefined;
    if (tab) crumbs.push({ label: tab.label, to: `${detail}/${tab.path}` });
  }
  const last = crumbs[crumbs.length - 1];
  if (last) delete last.to;
  return crumbs;
}
