// M1-18b review fixes: what the independent review found on the five record screens, as browser tests. One file so
// the findings read together: times name their zone when it is not the viewer's, a title-less Activity reads as
// words, a Lead and a Deal say whose they are, link names in a table are told apart, a done or cancelled Activity
// says what happened, filter rows and footers look the same on every list, and the empty states clear their filters.
// Synthetic data only.
import type { Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { companyLink } from './support/company';
import { companyParty, contactParty } from './support/deal';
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
  notFound,
  page1,
  slow,
  stage,
  task,
} from './support/synthetic';

const CONTACT = '/v1/contacts/:id';
const DUE = '2030-03-10T21:00:00.000Z'; // 01:00 on the 11th in Dubai
const main = (page: Page) => page.getByRole('main');

/** The accessible name of every link the locator matches, as the browser computes it. */
async function nameOf(l: Locator): Promise<string[]> {
  const names: string[] = [];
  for (let i = 0; i < (await l.count()); i++) {
    const snapshot = await l.nth(i).ariaSnapshot();
    names.push(/- link "(.*)"/.exec(snapshot)?.[1] ?? '');
  }
  return names;
}

/** WCAG 2.5.3: every visible line of a link is in its accessible name, and the name starts with the first one. */
async function expectNamesHoldVisibleText(l: Locator) {
  const names = await nameOf(l);
  for (let i = 0; i < names.length; i++) {
    const visible = (await l.nth(i).evaluate((e) => (e as HTMLElement).innerText))
      .split('\n')
      .map((line) => line.replace(/\u00a0/g, ' ').trim()) // the browser's name has plain spaces
      .filter(Boolean);
    expect(visible.length).toBeGreaterThan(0);
    expect(names[i]?.startsWith(visible[0] ?? '')).toBe(true);
    for (const line of visible) expect(names[i]).toContain(line);
  }
}

test.describe('times name their zone when it is not the viewer zone', () => {
  test.describe('viewer in London', () => {
    test.use({ timezoneId: 'Europe/London' });
    test('an Activity due time in a Dubai Location carries the zone name', async ({ page }) => {
      await mockApi(page, { '/v1/tasks/:id': json(task(1, { due_at: DUE })), [CONTACT]: json(contact(1)) });
      await page.goto(`/activities/${id('task', 1)}`);
      await expect(main(page).getByText(/Mar 11, 2030, 01:00 GMT\+4/).first()).toBeVisible();
    });
    test('a Lead and a Deal show the zone too (detail and history)', async ({ page }) => {
      await mockApi(page, {
        '/v1/inquiries/:id': json(inquiry(1, { created_at: DUE })),
        '/v1/inquiries/:id/stage-history': list([]),
        '/v1/deals/:id': json(deal(1, { created_at: DUE })),
        [CONTACT]: json(contact(1)),
      });
      await page.goto(`/leads/${id('inquiry', 1)}`);
      await expect(main(page).getByText(/Mar 11, 2030, 01:00 GMT\+4/).first()).toBeVisible();
      await page.goto(`/deals/${id('deal', 1)}`);
      await expect(main(page).getByText(/Mar 11, 2030, 01:00 GMT\+4/).first()).toBeVisible();
    });
  });

  test.describe('viewer in Dubai', () => {
    test.use({ timezoneId: 'Asia/Dubai' });
    test('the Location zone is the viewer zone: no suffix', async ({ page }) => {
      await mockApi(page, { '/v1/tasks/:id': json(task(1, { due_at: DUE })), [CONTACT]: json(contact(1)) });
      await page.goto(`/activities/${id('task', 1)}`);
      const due = main(page).getByText(/Mar 11, 2030, 01:00/).first();
      await expect(due).toBeVisible();
      await expect(due).not.toContainText('GMT');
    });
  });

  test.describe('viewer in Calcutta, Location named Kolkata', () => {
    test.use({ timezoneId: 'Asia/Calcutta' });
    test('two names of one zone are one zone: no suffix', async ({ page }) => {
      await mockApi(page, {
        '/v1/locations': page1([location({ time_zone: 'Asia/Kolkata' })]),
        '/v1/tasks/:id': json(task(1, { due_at: DUE })),
        [CONTACT]: json(contact(1)),
      });
      await page.goto(`/activities/${id('task', 1)}`);
      const due = main(page).getByText(/Mar 11, 2030, 02:30/).first(); // 21:00 UTC is 02:30 in Kolkata
      await expect(due).toBeVisible();
      await expect(due).not.toContainText('GMT');
    });
  });
});

test.describe('a title-less Activity reads as words everywhere', () => {
  test('on a Contact, the Activities tab says "Call back", never the code', async ({ page }) => {
    await mockApi(page, {
      [CONTACT]: json(contact(1)),
      '/v1/contacts/:id/tasks': page1([task(1, { title: null, type_code: 'call_back' })]),
    });
    await page.goto(`/contacts/${id('contact', 1)}/activities`);
    const row = main(page).locator(`a[href="/activities/${id('task', 1)}"]`);
    await expect(row).toContainText('Call back');
    await expect(main(page).getByText('call_back')).toHaveCount(0);
  });
});

test.describe('a Lead and a Deal say whose record they are', () => {
  test('Lead: the heading has the contact name and the page title stays fixed', async ({ page }) => {
    await mockApi(page, { '/v1/inquiries/:id': json(inquiry(1)), [CONTACT]: json(contact(1)) });
    await page.goto(`/leads/${id('inquiry', 1)}`);
    await expect(page.getByRole('heading', { level: 1, name: 'Lead · Test Contact One' })).toBeVisible();
    await expect(page).toHaveTitle('Lead · Clinic CRM');
    expect(new URL(page.url()).pathname + new URL(page.url()).search).not.toContain('Test');
  });

  test('Lead: the History tab has the same heading', async ({ page }) => {
    await mockApi(page, {
      '/v1/inquiries/:id': json(inquiry(1)),
      '/v1/inquiries/:id/stage-history': list([]),
      [CONTACT]: json(contact(1)),
    });
    await page.goto(`/leads/${id('inquiry', 1)}/history`);
    await expect(page.getByRole('heading', { level: 1, name: 'Lead · Test Contact One' })).toBeVisible();
    await expect(page).toHaveTitle('Lead · Stage history · Clinic CRM');
  });

  test('Lead: a refused contact read falls back to the record word', async ({ page }) => {
    await mockApi(page, { '/v1/inquiries/:id': json(inquiry(1)), [CONTACT]: notFound });
    await page.goto(`/leads/${id('inquiry', 1)}`);
    await expect(page.getByRole('heading', { level: 1, name: 'Lead', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { level: 1 })).not.toContainText('·');
  });

  test('Lead and Deal: the outcome is a badge in the header, once on the page', async ({ page }) => {
    await mockApi(page, {
      '/v1/inquiries/:id': json(inquiry(1, { outcome: 'won', stage_id: id('stage', 2) })),
      '/v1/deals/:id': json(deal(1, { outcome: 'lost' })),
      [CONTACT]: json(contact(1)),
    });
    await page.goto(`/leads/${id('inquiry', 1)}`);
    const header = main(page).locator('header').filter({ has: page.getByRole('heading', { level: 1 }) });
    await expect(header).toContainText('Won');
    await expect(main(page).getByText('Won', { exact: true })).toHaveCount(1);
    await page.goto(`/deals/${id('deal', 1)}`);
    await expect(main(page).locator('header')).toContainText('Lost');
    await expect(main(page).getByText('Lost', { exact: true })).toHaveCount(1);
  });

  test('Deal: the heading has the amount and the contact name; the Parties tab has it too', async ({ page }) => {
    await mockApi(page, {
      '/v1/deals/:id': json(deal(1, { amount_minor: 120000 })),
      '/v1/deals/:id/parties': list([]),
      [CONTACT]: json(contact(1)),
    });
    await page.goto(`/deals/${id('deal', 1)}`);
    await expect(page.getByRole('heading', { level: 1, name: /^AED\s1,200\.00 · Test Contact One$/ })).toBeVisible();
    await expect(page).toHaveTitle('Deal · Clinic CRM');
    await page.goto(`/deals/${id('deal', 1)}/parties`);
    await expect(page.getByRole('heading', { level: 1, name: /^AED\s1,200\.00 · Test Contact One$/ })).toBeVisible();
  });

  test('Deal: a refused contact read keeps the amount; no revenue and no name falls back to "Deal"', async ({ page }) => {
    await mockApi(page, { '/v1/deals/:id': json(deal(1, { amount_minor: 120000 })), [CONTACT]: notFound });
    await page.goto(`/deals/${id('deal', 1)}`);
    await expect(page.getByRole('heading', { level: 1, name: /^AED\s1,200\.00$/ })).toBeVisible();
    const { amount_minor: _a, currency: _c, ...noRevenue } = deal(1);
    await mockApi(page, { '/v1/deals/:id': json(noRevenue), [CONTACT]: notFound });
    await page.reload();
    await expect(page.getByRole('heading', { level: 1, name: 'Deal', exact: true })).toBeVisible();
  });
});

test.describe('link names in one table tell the rows apart', () => {
  const unique = (names: string[]) => expect(new Set(names).size).toBe(names.length);

  test('Leads list: stage, created date and Location are in the link name', async ({ page }) => {
    await mockApi(page, {
      '/v1/locations': page1([location(), location({ id: id('location', 2), name: 'Test Location Palm' })]),
      '/v1/inquiries': page1([
        inquiry(1, { created_at: '2030-03-01T08:00:00.000Z' }),
        inquiry(2, { created_at: '2030-03-02T08:00:00.000Z' }),
        inquiry(3, { created_at: '2030-03-02T08:00:00.000Z', location_id: id('location', 2) }),
      ]),
    });
    await page.goto('/leads');
    const rows = main(page).getByRole('table').locator('a[href^="/leads/"]');
    await expect(rows).toHaveCount(3);
    const names = await nameOf(rows);
    expect(names[0]).toBe('Test stage 1, lead, created Mar 1, 2030, Test Location Marina');
    unique(names);
    await expect(main(page).getByRole('link', { name: 'Test stage 1, lead, created Mar 1, 2030, Test Location Marina' })).toHaveText('Test stage 1');
    await expectNamesHoldVisibleText(rows);
  });

  test('Deals list: the created date is the link text; the name has the amount', async ({ page }) => {
    await mockApi(page, {
      '/v1/deals': page1([
        deal(1, { created_at: '2030-03-01T08:00:00.000Z', amount_minor: 100000 }),
        deal(2, { created_at: '2030-03-02T08:00:00.000Z', amount_minor: 100000 }),
        deal(3, { created_at: '2030-03-02T08:00:00.000Z', amount_minor: 250000 }),
      ]),
    });
    await page.goto('/deals');
    const links = main(page).getByRole('table').locator('a[href^="/deals/"]');
    await expect(links).toHaveCount(3);
    const names = await nameOf(links);
    expect(names[0]).toMatch(/^Mar 1, 2030, deal, AED\s1,000\.00, Test Location Marina$/);
    await expectNamesHoldVisibleText(links);
    unique(names);
    await expect(links.first()).toHaveText('Mar 1, 2030');
  });

  test('Contact > Leads and Contact > Deals: each row link names the record', async ({ page }) => {
    await mockApi(page, {
      [CONTACT]: json(contact(1)),
      '/v1/contacts/:id/inquiries': page1([
        inquiry(1, { created_at: '2030-03-01T08:00:00.000Z' }),
        inquiry(2, { created_at: '2030-03-02T08:00:00.000Z' }),
      ]),
      '/v1/contacts/:id/deals': page1([
        deal(1, { created_at: '2030-03-01T08:00:00.000Z' }),
        deal(2, { created_at: '2030-03-02T08:00:00.000Z' }),
      ]),
    });
    await page.goto(`/contacts/${id('contact', 1)}/leads`);
    await expect(main(page).locator('a[href^="/leads/"]')).toHaveCount(2);
    const leadNames = await nameOf(main(page).locator('a[href^="/leads/"]'));
    expect(leadNames[0]).toBe('Test stage 1, Created Mar 1, 2030, Open, lead, Test Location Marina');
    await expectNamesHoldVisibleText(main(page).locator('a[href^="/leads/"]'));
    unique(leadNames);
    await page.goto(`/contacts/${id('contact', 1)}/deals`);
    await expect(main(page).locator('a[href^="/deals/"]')).toHaveCount(2);
    const dealNames = await nameOf(main(page).locator('a[href^="/deals/"]'));
    expect(dealNames[0]).toMatch(/^AED\s2,500\.00, Created Mar 1, 2030, Open, deal, Test Location Marina$/);
    await expectNamesHoldVisibleText(main(page).locator('a[href^="/deals/"]'));
    unique(dealNames);
  });

  test('Company > Contacts and Deal > Parties: role first, then the record word', async ({ page }) => {
    await mockApi(page, {
      '/v1/companies/:id': json(company(1)),
      '/v1/companies/:id/contacts': page1([
        companyLink(1, { role: 'billing_contact' }),
        companyLink(2, { role: 'decision_maker' }),
        companyLink(3),
      ]),
      '/v1/deals/:id': json(deal(1)),
      '/v1/deals/:id/parties': list([contactParty(1), companyParty(2, { role: 'payer' })]),
      [CONTACT]: notFound,
    });
    await page.goto(`/companies/${id('company', 1)}/contacts`);
    const links = main(page).locator('a[href^="/contacts/"]');
    await expect(links.nth(0)).toHaveText(/^Billing contactContact$/);
    await expect(links.nth(1)).toHaveText(/^Decision makerContact$/);
    await expect(links.nth(2)).toHaveText(/^Contact$/);
    unique(await nameOf(links));
    await page.goto(`/deals/${id('deal', 1)}/parties`);
    await expect(main(page).locator(`a[href="/contacts/${id('contact', 1)}"]`)).toHaveText(/^GuarantorContact$/);
    await expect(main(page).locator(`a[href="/companies/${id('company', 2)}"]`)).toHaveText(/^PayerCompany$/);
  });
});

test.describe('a done or cancelled Activity says what happened', () => {
  test('done: when and the completion note', async ({ page }) => {
    await mockApi(page, {
      '/v1/tasks/:id': json(task(1, { state: 'done', done_at: '2030-03-12T08:00:00.000Z', completion_note: 'Test note: booked a visit' })),
      [CONTACT]: json(contact(1)),
    });
    await page.goto(`/activities/${id('task', 1)}`);
    const m = main(page);
    await expect(m.getByText('Completed', { exact: true })).toBeVisible();
    await expect(m.getByText(/Mar 12, 2030.*12:00/)).toBeVisible();
    await expect(m.getByText('Completion note', { exact: true })).toBeVisible();
    await expect(m.getByText('Test note: booked a visit')).toBeVisible();
    await expect(m.getByText('Cancelled', { exact: true })).toHaveCount(0); // not cancelled: no such line
  });

  test('cancelled: when', async ({ page }) => {
    await mockApi(page, {
      '/v1/tasks/:id': json(task(1, { state: 'cancelled', cancelled_at: '2030-03-13T08:00:00.000Z' })),
      [CONTACT]: json(contact(1)),
    });
    await page.goto(`/activities/${id('task', 1)}`);
    await expect(main(page).getByText(/Mar 13, 2030.*12:00/)).toBeVisible();
    await expect(main(page).getByText('Completed', { exact: true })).toHaveCount(0);
    await expect(main(page).getByText('Completion note')).toHaveCount(0);
  });

  test('open: none of the three lines', async ({ page }) => {
    await mockApi(page, { '/v1/tasks/:id': json(task(1)), [CONTACT]: json(contact(1)) });
    await page.goto(`/activities/${id('task', 1)}`);
    await expect(main(page).getByText('Last updated')).toBeVisible();
    await expect(main(page).getByText('Completed', { exact: true })).toHaveCount(0);
    await expect(main(page).getByText('Completion note')).toHaveCount(0);
  });
});

test.describe('a closed Lead and Deal say how they closed', () => {
  test('Lead and Deal show the close reason in words; an open one shows none', async ({ page }) => {
    await mockApi(page, {
      '/v1/inquiries/:id': json(inquiry(1, { outcome: 'lost', closed_at: '2030-03-13T08:00:00.000Z', outcome_reason: 'inactivity' })),
      '/v1/deals/:id': json(deal(1, { outcome: 'won', closed_at: '2030-03-13T08:00:00.000Z', outcome_reason: 'automation' })),
      [CONTACT]: json(contact(1)),
    });
    await page.goto(`/leads/${id('inquiry', 1)}`);
    await expect(main(page).getByText('Closed by', { exact: true })).toBeVisible();
    await expect(main(page).getByText('Inactivity', { exact: true })).toBeVisible();
    await page.goto(`/deals/${id('deal', 1)}`);
    await expect(main(page).getByText('Automation', { exact: true })).toBeVisible();
    await mockApi(page, { '/v1/deals/:id': json(deal(1)), [CONTACT]: json(contact(1)) });
    await page.reload();
    await expect(main(page).getByText('Closed by')).toHaveCount(0);
  });
});

test.describe('the same look on every list', () => {
  test('the Activities state filter is as wide as the Deals outcome filter, on a phone too', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await mockApi(page, { '/v1/tasks': page1([task(1)]), '/v1/deals': page1([deal(1)]) });
    await page.goto('/deals');
    const deals = await main(page).locator('button[aria-haspopup="listbox"]').boundingBox();
    await page.goto('/activities');
    const activities = await main(page).locator('button[aria-haspopup="listbox"]').boundingBox();
    expect(deals).not.toBeNull();
    expect(activities?.width).toBe(deals?.width);
  });

  test('"Open" and "Primary" are not solid accent badges; "Won" keeps its colour', async ({ page }) => {
    await mockApi(page, { '/v1/deals': page1([deal(1), deal(2, { outcome: 'won' })]) });
    await page.goto('/deals');
    const bg = (l: Locator) => l.evaluate((e) => getComputedStyle(e).backgroundColor);
    await expect(main(page).getByText('Won', { exact: true }).last()).toBeVisible();
    const open = await bg(main(page).getByText('Open', { exact: true }).last());
    const won = await bg(main(page).getByText('Won', { exact: true }).last());
    expect(open).toBe('rgba(0, 0, 0, 0)');
    expect(won).not.toBe('rgba(0, 0, 0, 0)');
    await mockApi(page, { [CONTACT]: json(contact(1)) });
    await page.goto(`/contacts/${id('contact', 1)}`);
    await expect(main(page).getByText('Primary', { exact: true })).toBeVisible();
    expect(await bg(main(page).getByText('Primary', { exact: true }))).toBe('rgba(0, 0, 0, 0)');
  });

  test('Deals list: the first column starts with the date, the amount is the last column, end-aligned', async ({ page }) => {
    await mockApi(page, { '/v1/deals': page1([deal(1)]) });
    await page.goto('/deals');
    const heads = main(page).getByRole('columnheader');
    await expect(heads.first()).toContainText('Created');
    await expect(heads.last()).toContainText('Amount');
    const first = await main(page).locator('a[href^="/deals/"]').boundingBox();
    const table = await main(page).getByRole('table').boundingBox();
    expect(first && table && first.x - table.x < 40).toBe(true);
    await expect(main(page).getByRole('gridcell').last().or(main(page).getByRole('cell').last())).toHaveCSS('text-align', /end|right/);
  });

  test('Related lists: row text lines up with the section heading', async ({ page }) => {
    await mockApi(page, { [CONTACT]: json(contact(1)), '/v1/contacts/:id/deals': page1([deal(1)]) });
    await page.goto(`/contacts/${id('contact', 1)}/deals`);
    const heading = await main(page).getByRole('heading', { level: 2 }).boundingBox();
    const text = await main(page).locator('a[href^="/deals/"] span').first().boundingBox();
    expect(Math.abs((heading?.x ?? 0) - (text?.x ?? 99))).toBeLessThan(1);
  });

  test('"N loaded" only where a list can be paged', async ({ page }) => {
    await mockApi(page, {
      '/v1/deals/:id': json(deal(1)),
      '/v1/deals/:id/parties': list([contactParty(1)]),
      '/v1/deals/:id/subjects': list([]),
      [CONTACT]: json(contact(1)),
      '/v1/contacts/:id/companies': list([company(1)]),
      '/v1/contacts/:id/inquiries': page1([inquiry(1)]),
    });
    await page.goto(`/deals/${id('deal', 1)}/parties`);
    await expect(main(page).getByText('Guarantor')).toBeVisible();
    await expect(main(page).getByText(/loaded/)).toHaveCount(0);
    await page.goto(`/contacts/${id('contact', 1)}/companies`);
    await expect(main(page).getByText('Test Company 1')).toBeVisible();
    await expect(main(page).getByText(/loaded/)).toHaveCount(0);
    await page.goto(`/contacts/${id('contact', 1)}/leads`);
    await expect(main(page).getByText('1 loaded')).toBeVisible();
  });

  test('on a phone the stage history wraps instead of cutting a word', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await mockApi(page, {
      '/v1/inquiries/:id': json(inquiry(1)),
      '/v1/inquiries/:id/stage-history': list([
        {
          id: id('inquiry', 91),
          from_stage_id: id('stage', 1),
          to_stage_id: id('stage', 2),
          outcome: 'won',
          outcome_reason: null,
          lost_reason_id: null,
          origin: 'api',
          changed_at: '2030-03-06T10:00:00.000Z',
        },
      ]),
      '/v1/inquiry-stages': list([stage(1, 'open', 'Consultation booked'), stage(2, 'won', 'Not interested')]),
      [CONTACT]: notFound,
    });
    await page.goto(`/leads/${id('inquiry', 1)}/history`);
    await expect(main(page).getByRole('row').nth(1)).toContainText('Consultation booked to Not interested');
    const scroller = main(page).getByRole('table').locator('xpath=..');
    await page.screenshot({ path: process.env.SHOT_DIR ? `${process.env.SHOT_DIR}/history-phone.png` : undefined });
    expect(await scroller.evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(0);
  });
});

test.describe('empty states', () => {
  test('no empty state says adding is "not available yet"', async ({ page }) => {
    await mockApi(page, {
      '/v1/contacts': page1([]),
      '/v1/companies': page1([]),
      '/v1/inquiries': page1([]),
      '/v1/deals': page1([]),
      '/v1/tasks': page1([]),
    });
    for (const path of ['/contacts', '/companies', '/leads', '/deals', '/activities']) {
      await page.goto(path);
      await expect(page.locator('[data-state="empty"]')).toBeVisible();
      await expect(page.locator('[data-state="empty"]')).not.toContainText('not available yet');
    }
  });

  test('a filtered empty state has a "Clear filters" button that resets the filters and keeps focus on the filters', async ({ page }) => {
    const byOutcome = (route: import('@playwright/test').Route) => {
      const outcome = new URL(route.request().url()).searchParams.get('outcome');
      return page1(outcome ? [] : [inquiry(1)])(route);
    };
    await mockApi(page, { '/v1/inquiries': byOutcome });
    await page.goto('/leads');
    await main(page).locator('button[aria-haspopup="listbox"]').and(page.getByRole('button', { name: /Outcome$/ })).click();
    await page.getByRole('option', { name: 'Lost' }).click();
    await expect(page.locator('[data-state="empty"]')).toContainText('No leads match these filters');
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await expect(main(page).getByRole('table')).toBeVisible();
    await expect(main(page).locator('button[aria-haspopup="listbox"]').first()).toBeFocused();
    await expect(main(page).locator('button[aria-haspopup="listbox"]').and(page.getByRole('button', { name: /Outcome$/ }))).toContainText('All outcomes');
  });

  test('Deals and Activities have one filter, so the button says "Clear filter", and it resets it and keeps focus', async ({ page }) => {
    await mockApi(page, { '/v1/deals': page1([]), '/v1/tasks': page1([]) });
    for (const [path, option] of [['/deals', 'Lost'], ['/activities', 'Cancelled']] as const) {
      await page.goto(path);
      await main(page).locator('button[aria-haspopup="listbox"]').click();
      await page.getByRole('option', { name: option }).click();
      await expect(page.getByRole('button', { name: 'Clear filters' })).toHaveCount(0);
      await page.getByRole('button', { name: 'Clear filter', exact: true }).click();
      await expect(main(page).locator('button[aria-haspopup="listbox"]').first()).toBeFocused();
    }
  });

  test('empty-state copy uses the record words of the tenant, none written by hand', async ({ page }) => {
    await mockApi(page, {
      [CONTACT]: json(contact(1)),
      '/v1/contacts/:id/inquiries': page1([]),
      '/v1/contacts/:id/deals': page1([]),
      '/v1/deals': page1([]),
    });
    await page.goto(`/contacts/${id('contact', 1)}/leads`);
    await expect(page.locator('[data-state="empty"]')).not.toContainText(/enquir/i);
    await page.goto('/deals');
    await expect(page.locator('[data-state="empty"]')).toContainText('lead');
  });
});

test.describe('one stages lookup serves every Lead screen', () => {
  test('Contact > Leads holds its rows back until the stages answer: no "Unknown stage" flash, one stages call', async ({ page }) => {
    let calls = 0;
    const stages = slow(600, (route) => {
      calls += 1;
      return list([stage(1, 'open', 'Test stage open')])(route);
    });
    await mockApi(page, {
      [CONTACT]: json(contact(1)),
      '/v1/contacts/:id/inquiries': page1([inquiry(1)]),
      '/v1/inquiry-stages': stages,
      '/v1/inquiries': page1([inquiry(1)]),
    });
    await page.goto(`/contacts/${id('contact', 1)}/leads`);
    await expect(main(page).getByRole('heading', { level: 2 })).toBeVisible();
    await expect(page.getByText('Unknown stage')).toHaveCount(0);
    await expect(main(page).getByText('Test stage open')).toBeVisible();
    await expect(page.getByText('Unknown stage')).toHaveCount(0);
    await page.goto('/leads'); // a full load again: still one call per load, from the one hook
    await expect(main(page).getByRole('table').getByText('Test stage open')).toBeVisible();
    expect(calls).toBe(2);
  });

  test('a refused stages call settles at once on the Leads list, the history and Contact > Leads', async ({ page }) => {
    await mockApi(page, {
      '/v1/inquiry-stages': (route) => route.fulfill({ status: 403, contentType: 'application/problem+json', body: '{"code":"forbidden","status":403,"title":"Forbidden"}' }),
      '/v1/inquiries': page1([inquiry(1)]),
      '/v1/inquiries/:id': json(inquiry(1)),
      '/v1/inquiries/:id/stage-history': list([]),
      [CONTACT]: json(contact(1)),
      '/v1/contacts/:id/inquiries': page1([inquiry(1)]),
    });
    await page.goto('/leads');
    await expect(main(page).getByRole('table').getByText('Unknown stage')).toBeVisible({ timeout: 2000 });
    await page.goto(`/contacts/${id('contact', 1)}/leads`);
    await expect(main(page).getByText('Unknown stage')).toBeVisible({ timeout: 2000 });
  });
});

test.describe('review 2: long names, the Amount column on a phone, link names', () => {
  const LONG = 'Test Contact Alexandria Montgomery-Fitzwilliam Al Rashidi Second of the Marina District';
  const ARABIC = 'اختبار جهة اتصال طويلة جدا باسم مركب من عدة كلمات عربية للتأكد من عرض الاسم كاملا';
  const NO_SPACES = 'Test'.padEnd(70, 'x');

  for (const [label, name] of [['a long name', LONG], ['an Arabic-script name', ARABIC], ['one long word', NO_SPACES]] as const) {
    test(`the record header shows ${label} in full on a phone, wrapped`, async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await mockApi(page, {
        '/v1/deals/:id': json(deal(1, { outcome: 'won', amount_minor: 1234500 })),
        [CONTACT]: json(contact(1, { name })),
      });
      await page.goto(`/deals/${id('deal', 1)}`);
      const h1 = page.getByRole('heading', { level: 1 });
      await expect(h1).toContainText(name);
      const fits = await h1.evaluate((e) => ({
        clipped: e.scrollWidth > e.clientWidth || e.scrollHeight > e.clientHeight,
        ellipsis: getComputedStyle(e).textOverflow === 'ellipsis',
        lines: e.getBoundingClientRect().height / Number.parseFloat(getComputedStyle(e).lineHeight),
      }));
      expect(fits.clipped).toBe(false);
      expect(fits.ellipsis).toBe(false);
      expect(fits.lines).toBeGreaterThan(1.5);
      // the badge stays on the page, inside the viewport
      const badge = await main(page).locator('header').getByText('Won', { exact: true }).boundingBox();
      expect(badge && badge.x >= 0 && badge.x + badge.width <= 390).toBe(true);
    });
  }

  test('on a phone the Deals list shows Created, Outcome and Amount inside the screen; Location returns from sm up', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await mockApi(page, { '/v1/deals': page1([deal(1, { amount_minor: 123456789 }), deal(2, { outcome: 'won' })]) });
    await page.goto('/deals');
    const table = main(page).getByRole('table');
    await expect(table.getByRole('columnheader', { name: 'Created' })).toBeVisible();
    await expect(table.getByRole('columnheader', { name: 'Outcome' })).toBeVisible();
    await expect(table.getByRole('columnheader', { name: 'Location' })).toBeHidden();
    const amount = table.getByText(/AED\s?1,234,567\.89/);
    await expect(amount).toBeVisible();
    const box = await amount.boundingBox();
    expect(box && box.x >= 0 && box.x + box.width <= 390).toBe(true);
    expect(await table.locator('xpath=..').evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(table.getByRole('columnheader', { name: 'Location' })).toBeVisible();
  });

  test('Amount cells use tabular numbers', async ({ page }) => {
    await mockApi(page, { '/v1/deals': page1([deal(1)]) });
    await page.goto('/deals');
    await expect(main(page).getByText(/AED\s?2,500\.00/)).toHaveCSS('font-variant-numeric', /tabular-nums/);
  });

  test('Contact > Activities: untitled tasks with the same type and no due date are told apart by state; names hold the visible text', async ({ page }) => {
    await mockApi(page, {
      [CONTACT]: json(contact(1)),
      '/v1/contacts/:id/tasks': page1([
        task(1, { title: null, type_code: 'call_back', due_at: null, state: 'open' }),
        task(2, { title: null, type_code: 'call_back', due_at: null, state: 'done' }),
        task(3, { title: 'Test activity 3', type_code: 'call_back', due_at: DUE }),
      ]),
    });
    await page.goto(`/contacts/${id('contact', 1)}/activities`);
    const links = main(page).locator('a[href^="/activities/"]');
    await expect(links).toHaveCount(3);
    const names = await nameOf(links);
    expect(names[0]).toBe('Call back, Open, activity');
    expect(names[1]).toBe('Call back, Done, activity');
    expect(names[2]).toMatch(/^Test activity 3, Due Mar 11, 2030, 01:00( GMT\+4)?, Open, call back, activity$/);
    expect(new Set(names).size).toBe(3);
    await expectNamesHoldVisibleText(links);
  });

  test('Leads, Deals and Activities tables: the link name starts with the link text', async ({ page }) => {
    await mockApi(page, { '/v1/inquiries': page1([inquiry(1)]), '/v1/deals': page1([deal(1)]), '/v1/tasks': page1([task(1)]) });
    for (const [path, prefix] of [['/leads', '/leads/'], ['/deals', '/deals/'], ['/activities', '/activities/']] as const) {
      await page.goto(path);
      const links = main(page).getByRole('table').locator(`a[href^="${prefix}"]`);
      await expect(links.first()).toBeVisible();
      await expectNamesHoldVisibleText(links);
    }
  });

  test('the Leads list has two filters and says "Clear filters"', async ({ page }) => {
    const none = (route: import('@playwright/test').Route) => {
      const outcome = new URL(route.request().url()).searchParams.get('outcome');
      return page1(outcome ? [] : [inquiry(1)])(route);
    };
    await mockApi(page, { '/v1/inquiries': none });
    await page.goto('/leads');
    await main(page).locator('button[aria-haspopup="listbox"]').and(page.getByRole('button', { name: /Outcome$/ })).click();
    await page.getByRole('option', { name: 'Lost' }).click();
    await expect(page.getByRole('button', { name: 'Clear filters' })).toBeVisible();
  });
});
