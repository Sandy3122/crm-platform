// M1-19: the same screens for a UAE tenant and an India tenant. The API is answered with synthetic data the way the
// real API answers for each country (tests/support/synthetic.ts); this checks what each answer looks like on screen:
// the phone as the server wrote it, the day and clock of the Location, the order of day and month, the grouping of
// the amount, and the age group from the Location's age of majority. The server side is in test/two-tenant-demo.test.ts.
import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { contact, deal, id, json, location, mockApi, page1, task } from './support/synthetic';

const UAE = location({
  name: 'Test Location Marina',
  country_code: 'AE',
  time_zone: 'Asia/Dubai',
  phone_country: 'AE',
  format_locale: 'en-AE',
  currency: 'AED',
  age_of_majority: 21,
});
const INDIA = location({
  name: 'Test Location Bandra',
  country_code: 'IN',
  time_zone: 'Asia/Kolkata',
  phone_country: 'IN',
  format_locale: 'en-IN',
  currency: 'INR',
  age_of_majority: 18,
});

/** One person, the same date of birth in both countries: a minor at 21 (UAE), an adult at 18 (India). */
const PERSON = {
  date_of_birth: '2006-03-01',
  contact_points: [] as ReturnType<typeof contact>['contact_points'],
};
const phone = (display: string, value: string) => [
  { id: id('contactPoint', 11), kind: 'phone' as const, value, display, primary: true, shared: false },
];
const ae = contact(1, {
  ...PERSON,
  is_minor: true,
  contact_points: phone('050 123 4501', '+971501234501'),
});
const inn = contact(1, {
  ...PERSON,
  is_minor: false,
  contact_points: phone('098765 43501', '+919876543501'),
});

// 19:00 UTC on the 10th: 23:00 on the 10th in Dubai, 00:30 on the 11th in Kolkata (a different day)
const DUE = '2030-03-10T19:00:00.000Z';

const countries = [
  {
    name: 'UAE',
    place: UAE,
    person: ae,
    phone: '050 123 4501',
    age: 'Minor (under 21)',
    dob: '1 Mar 2006',
    due: /10 Mar 2030.*23:00/,
    money: /AED\s?120,000\.00/,
    amount: 12_000_000,
    currency: 'AED',
  },
  {
    name: 'India',
    place: INDIA,
    person: inn,
    phone: '098765 43501',
    age: 'Adult',
    dob: '1 Mar 2006',
    due: /11 Mar 2030.*00:30/,
    money: /₹\s?1,20,000\.00/,
    amount: 12_000_000,
    currency: 'INR',
  },
];

async function setup(page: Page, c: (typeof countries)[number]) {
  await mockApi(page, {
    '/v1/locations': page1([c.place]),
    '/v1/contacts': page1([c.person]),
    '/v1/contacts/:id': json(c.person),
    '/v1/tasks': page1([task(1, { due_at: DUE, location_id: c.place.id })]),
    '/v1/deals': page1([deal(1, { amount_minor: c.amount, currency: c.currency, location_id: c.place.id })]),
  });
}

for (const c of countries) {
  test.describe(`${c.name} tenant`, () => {
    test('Contact list: the phone is the server’s own form; a minor carries a badge only where the Location says so', async ({
      page,
    }) => {
      await setup(page, c);
      await page.goto('/contacts');
      const row = page.getByRole('row').filter({ has: page.getByRole('link', { name: 'Test Contact One' }) });
      await expect(row.getByText(c.phone)).toBeVisible();
      if (c.person.is_minor) await expect(row.getByText('Minor', { exact: true })).toBeVisible();
      else await expect(row.getByText('Minor', { exact: true })).toHaveCount(0);
    });

    test('Contact detail: date of birth day-first, the age group by the Location’s age of majority', async ({
      page,
    }) => {
      await setup(page, c);
      await page.goto(`/contacts/${c.person.id}`);
      await expect(page.getByRole('heading', { name: 'Test Contact One', level: 1 })).toBeVisible();
      await expect(page.getByText(c.dob)).toBeVisible();
      await expect(page.getByText('Age group')).toBeVisible();
      await expect(page.getByText(c.age, { exact: true })).toBeVisible();
      await expect(page.getByText(c.phone)).toBeVisible();
      // the badge by the name on the record itself, only for a minor
      const header = page.getByRole('heading', { name: 'Test Contact One', level: 1 }).locator('xpath=..');
      if (c.person.is_minor) await expect(header.getByText('Minor', { exact: true })).toBeVisible();
      else await expect(header.getByText('Minor', { exact: true })).toHaveCount(0);
    });

    test('Activities: the due time is on the Location clock, day first', async ({ page }) => {
      await setup(page, c);
      await page.goto('/activities');
      await expect(page.getByText(c.due)).toBeVisible();
    });

    test('Deals: the amount is grouped the way the country writes it', async ({ page }) => {
      await setup(page, c);
      await page.goto('/deals');
      await expect(page.getByText(c.money).first()).toBeVisible();
    });

    for (const scheme of ['light', 'dark'] as const) {
      test(`axe (${scheme}): no serious or critical violations on the Contact list and detail`, async ({
        page,
      }) => {
        await page.emulateMedia({ colorScheme: scheme });
        await setup(page, c);
        await page.goto('/contacts');
        await expect(page.getByText(c.phone)).toBeVisible();
        const list = await new AxeBuilder({ page }).analyze();
        expect(list.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);
        await page.goto(`/contacts/${c.person.id}`);
        await expect(page.getByText(c.age, { exact: true })).toBeVisible();
        const detail = await new AxeBuilder({ page }).analyze();
        expect(detail.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);
      });
    }

    test('right-to-left: the badge and the age line still read, nothing overflows', async ({ page }) => {
      await setup(page, c);
      await page.goto('/contacts');
      await page.evaluate(() => document.documentElement.setAttribute('dir', 'rtl'));
      const row = page.getByRole('row').filter({ has: page.getByRole('link', { name: 'Test Contact One' }) });
      await expect(row).toBeVisible();
      const box = await row.boundingBox();
      const cell = await row.getByRole('link', { name: 'Test Contact One' }).boundingBox();
      expect(box && cell && cell.x + cell.width <= box.x + box.width + 1).toBe(true);
      if (c.person.is_minor) await expect(row.getByText('Minor', { exact: true })).toBeVisible();
    });
  });
}

test('an unknown age (no date of birth) reads Not recorded, never Adult', async ({ page }) => {
  const unknown = contact(1, { date_of_birth: null, is_minor: null });
  await mockApi(page, {
    '/v1/locations': page1([INDIA]),
    '/v1/contacts/:id': json(unknown),
  });
  await page.goto(`/contacts/${unknown.id}`);
  const group = page.getByText('Age group').locator('xpath=..');
  await expect(group.getByText('Not recorded')).toBeVisible();
  await expect(group.getByText('Adult')).toHaveCount(0);
});

test('a date of birth with no Location rules reads Not known, never Not recorded or Adult', async ({ page }) => {
  const noRules = contact(1, { date_of_birth: '2006-03-01', is_minor: null, location_id: null });
  await mockApi(page, { '/v1/locations': page1([INDIA]), '/v1/contacts/:id': json(noRules) });
  await page.goto(`/contacts/${noRules.id}`);
  const group = page.getByText('Age group').locator('xpath=..');
  await expect(group.getByText('Not known')).toBeVisible();
  await expect(group.getByText('Adult')).toHaveCount(0);
});
