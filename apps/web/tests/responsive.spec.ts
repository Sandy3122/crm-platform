// UI1: every main screen at four widths (phone, tablet, laptop, desktop), light and dark, against a mocked API.
// Each screen must (1) draw its heading, (2) not scroll sideways as a page (a table may scroll inside its own box),
// (3) have no serious axe violation, and (4) keep its main navigation reachable (the sidebar from md up, the bottom
// bar and the More sheet below it). With SHOTS_DIR set it saves a screenshot of each for looking at. Synthetic data.
import { expect, test } from './fixtures';
import { expectNoSeriousViolations, shot, themedPage } from './support/forms';
import {
  company,
  contact,
  deal,
  id,
  inquiry,
  json,
  list,
  location,
  mockApi,
  page1,
  stage,
  task,
} from './support/synthetic';
import { binding, connection, emptyWorld, SERVICES, uniteRoutes, visitType } from './support/unite';

const WIDTHS = [
  { name: 'phone', width: 390, height: 844 },
  { name: 'tablet', width: 768, height: 1024 },
  { name: 'laptop', width: 1280, height: 800 },
  { name: 'desktop', width: 1920, height: 1080 },
] as const;

// Today's heading is the greeting, so it is matched as a pattern
const SCREENS: { path: string; heading: string | RegExp }[] = [
  { path: '/today', heading: /^Good (morning|afternoon|evening)/ },
  { path: '/contacts', heading: 'Contacts' },
  { path: '/companies', heading: 'Companies' },
  { path: '/leads', heading: 'Leads' },
  { path: '/deals', heading: 'Deals' },
  { path: '/activities', heading: 'Activities' },
  { path: '/inbox', heading: 'Inbox' },
  { path: '/calendar', heading: 'Calendar' },
  { path: '/reports', heading: 'Reports' },
  { path: '/settings/workspace/locations', heading: 'Locations' },
  { path: '/settings/workspace/team', heading: 'Team' },
  { path: '/settings/workspace/roles', heading: 'Roles' },
  { path: '/settings/lead-settings/stages', heading: 'Stages' },
  { path: '/settings/lead-settings/sources', heading: 'Sources' },
  { path: '/settings/lead-settings/lost-reasons', heading: 'Lost reasons' },
  { path: '/settings/lead-settings/referrers', heading: 'Referrers' },
  { path: '/settings/lead-settings/inactivity', heading: 'Inactivity rule' },
  { path: '/settings/data/saved-views', heading: 'Saved views' },
  { path: '/settings/customisation/words', heading: 'Words' },
  { path: '/settings/customisation/custom-fields', heading: 'Custom fields' },
  { path: '/settings/account/profile', heading: 'Profile' },
  { path: '/settings/integrations/overview', heading: 'Integrations' },
  { path: '/settings/integrations/unite', heading: 'Unite' },
];

// one Unite connection, bound to the Location below, with a visit type to map
const UNITE = emptyWorld();
const UNITE_CONNECTION = connection(1);
UNITE.conns = [UNITE_CONNECTION];
UNITE.bindings[UNITE_CONNECTION.id] = [binding(1, UNITE_CONNECTION.id, location().id, 'CLINIC-1042')];
UNITE.visits[UNITE_CONNECTION.id] = [visitType(1, 'Check-up', null)];

const API = {
  ...uniteRoutes(UNITE),
  '/v1/scheduling/services': page1(SERVICES),
  '/v1/locations': page1([location()]),
  '/v1/inquiry-stages': list([stage(1, 'open'), stage(2, 'won'), stage(3, 'lost')]),
  '/v1/inquiry-sources': list([
    { id: id('stage', 70), key: 'site', label: 'Test site', category: 'website', retired_at: null, version: 1 },
  ]),
  '/v1/inquiry-lost-reasons': list([
    { id: id('stage', 71), key: 'price', label: 'Test price', retired_at: null, version: 1 },
  ]),
  '/v1/members': page1([
    {
      id: id('contact', 41),
      status: 'active',
      created_at: '2030-01-01T00:00:00.000Z',
      removed_at: null,
      etag: '"1"',
      email: 'test.staff1@example.test',
      role_assignments: [{ role_id: id('stage', 40), role_name: 'Test admin', scope_type: 'tenant', location_id: null }],
    },
  ]),
  '/v1/roles': json({
    data: [
      {
        id: id('stage', 40),
        name: 'Test admin',
        permissions: [{ key: 'inquiries.view', module: 'inquiries', description: 'See leads' }],
        member_count: 1,
      },
    ],
    catalogue: [{ key: 'inquiries.view', module: 'inquiries', description: 'See leads' }],
  }),
  '/v1/custom-field-definitions': json({
    data: [
      {
        id: id('contact', 71),
        key: 'field_1',
        label: 'Test field',
        field_type: 'choice',
        required: true,
        options: [{ id: id('stage', 81), label: 'Red', retired: false }],
        filterable: true,
        classification: 'normal',
        status: 'active',
        etag: '"1"',
      },
    ],
  }),
  '/v1/referrers': page1([
    { id: id('contact', 81), contact_id: id('contact', 1), company_id: null, status: 'active', version: 1 },
  ]),
  '/v1/saved-views': list([
    {
      id: id('contact', 61),
      entity_type: 'inquiry',
      owner_member_id: id('contact', 1),
      name: 'Test view',
      filters: { outcome: 'won' },
      shared: false,
      version: 1,
      created_at: '2030-01-01T00:00:00.000Z',
      updated_at: '2030-01-01T00:00:00.000Z',
    },
  ]),
  '/v1/inquiry-settings/inactivity': json({
    days: 30,
    min: 7,
    max: 90,
    platform_min: 1,
    platform_max: 365,
    version: 1,
    mode: 'forward',
    effective_from: '2030-01-01T00:00:00.000Z',
  }),
  '/v1/contacts': page1([contact(1), contact(2), contact(3)]),
  '/v1/companies': page1([company(1), company(2)]),
  '/v1/inquiries': page1([inquiry(1), inquiry(2)]),
  '/v1/deals': page1([deal(1), deal(2)]),
  '/v1/tasks': page1([task(1), task(2)]),
};

for (const w of WIDTHS) {
  for (const scheme of ['light', 'dark'] as const) {
    test.describe(`${w.name} ${scheme}`, () => {
      for (const s of SCREENS) {
        test(s.path, async ({ browser }) => {
          const { context, page } = await themedPage(browser, scheme, 'ltr', { width: w.width, height: w.height });
          await mockApi(page, API);
          await page.goto(s.path);
          await expect(page.getByRole('heading', { name: s.heading, level: 1 })).toBeVisible();
          // the page itself never scrolls sideways
          const overflow = await page.evaluate(() => ({
            doc: document.documentElement.scrollWidth - window.innerWidth,
            body: document.body.scrollWidth - window.innerWidth,
          }));
          expect(overflow.doc, 'the document is wider than the window').toBeLessThanOrEqual(0);
          expect(overflow.body, 'the body is wider than the window').toBeLessThanOrEqual(0);
          // navigation is reachable at this width
          if (w.width >= 768) {
            await expect(page.getByRole('navigation', { name: 'Main' }).first().getByRole('link', { name: 'Leads', exact: true })).toBeVisible();
          } else {
            await expect(page.getByRole('button', { name: 'More' })).toBeVisible();
          }
          await expectNoSeriousViolations(page);
          await shot(page, `resp-${w.name}-${scheme}-${s.path.replaceAll('/', '_')}`);
          await context.close();
        });
      }
    });
  }
}

test.describe('the phone can reach every Settings page through the More sheet', () => {
  test('More lists Settings pages and opens one', async ({ browser }) => {
    const { context, page } = await themedPage(browser, 'light', 'ltr', { width: 390, height: 844 });
    await mockApi(page, API);
    await page.goto('/today');
    await page.getByRole('button', { name: 'More' }).click();
    const sheet = page.getByRole('dialog');
    for (const name of ['Team', 'Roles', 'Stages', 'Sources', 'Lost reasons', 'Referrers', 'Inactivity rule', 'Locations', 'Saved views', 'Words', 'Profile', 'Overview', 'Unite']) {
      await expect(sheet.getByRole('link', { name, exact: true })).toBeVisible();
    }
    await sheet.getByRole('link', { name: 'Stages', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Stages', level: 1 })).toBeVisible();
    await context.close();
  });
});
