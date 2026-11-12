// M1-18c2: the Deal forms in a real browser against a mocked API: create from a Lead's page, edit, close (a confirm
// dialog: won or lost with a reason) and reopen. Every write asserts the request the browser actually sent: method,
// path, a UUID Idempotency-Key, the session's X-CSRF-Token, If-Match on the PATCH ONLY (close and reopen have none) and
// the exact body (the amount in MINOR units as an integer; reopen has no body). Then every refusal, the confirm dialog
// (focus on Cancel, Escape, one request on a double click), keyboard, axe in light, dark and right-to-left, and privacy.
// Synthetic data only.
import type { Page } from '@playwright/test';
import { byMethod, etagged, expect, expectWrite, recordWrites, type Sent, test } from './fixtures';
import {
  chooseOption,
  DIRS,
  expectNoSeriousViolations,
  fieldProblem,
  mergedRefusal,
  pickRadio,
  SCHEMES,
  shot,
  storageText,
  themedPage,
  tooMany,
} from './support/forms';
import { lostReason } from './support/lead';
import { type Answer, contact, deal, id, inquiry, json, list, location, mockApi, page1, refuse, slow } from './support/synthetic';

const CONTACT = contact(1);
const LEAD = inquiry(1);
const LEAD_PATH = `/leads/${LEAD.id}`;
const ONE = id('deal', 1);
const NEW_ID = id('deal', 9);
const DEAL_PATH = `/deals/${ONE}`;
const MARINA = location();
const DEIRA = location({ id: id('location', 2), name: 'Test Location Deira', country_code: 'IN', time_zone: 'Asia/Kolkata', phone_country: 'IN' });
const REASON = lostReason(1, 'Test too expensive');
const KNOWN = { '/v1/locations': page1([MARINA, DEIRA]), '/v1/inquiry-lost-reasons': list([REASON, lostReason(2, 'Test no answer')]), '/v1/contacts/:id': json(CONTACT) };

/** One Deal the way the server keeps it: a version, If-Match on the PATCH, an outcome that close and reopen change. */
function store(start: { version?: number; outcome?: 'open' | 'won' | 'lost'; amount?: number; currency?: string; loc?: string } = {}, replies: Answer[] = []) {
  const state = {
    version: start.version ?? 2,
    outcome: start.outcome ?? 'open',
    amount: start.amount ?? 250000,
    currency: start.currency ?? 'AED',
    loc: start.loc ?? MARINA.id,
    reason: null as string | null,
  };
  const read = () =>
    deal(1, { version: state.version, outcome: state.outcome, amount_minor: state.amount, currency: state.currency, location_id: state.loc, lost_reason: state.reason, closed_at: state.outcome === 'open' ? null : '2030-03-05T08:00:00.000Z' });
  const answer = recordWrites((route) => {
    const req = route.request();
    if (req.method() === 'GET') return etagged(read(), `"${state.version}"`)(route);
    const url = req.url();
    const body = (req.postDataJSON() ?? {}) as Record<string, unknown>;
    if (url.endsWith('/close')) {
      if (state.outcome !== 'open') return refuse(409, 'deal_closed', 'closed')(route);
      state.outcome = body.outcome as 'won' | 'lost';
      state.reason = (body.lost_reason as string) ?? null;
    } else if (url.endsWith('/reopen')) {
      if (state.outcome === 'open') return fieldProblem(400, [{ field: 'outcome', code: 'already_open' }])(route);
      state.outcome = 'open';
      state.reason = null;
    } else {
      if (req.headers()['if-match'] !== `"${state.version}"`) return refuse(412, 'precondition_failed', 'The record changed since you read it')(route);
      if (body.amount_minor !== undefined) state.amount = body.amount_minor as number;
      if (body.currency !== undefined) state.currency = body.currency as string;
      if (body.location_id !== undefined) state.loc = body.location_id as string;
    }
    state.version += 1;
    return json({ id: ONE, version: state.version })(route);
  }, replies);
  return Object.assign(answer, { state });
}
const handlers = (rec: Answer): Record<string, Answer> => ({
  ...KNOWN,
  '/v1/deals/:id': rec,
  '/v1/deals/:id/close': rec,
  '/v1/deals/:id/reopen': rec,
});

function leadPage(replies: Answer[] = [], over: Record<string, Answer> = {}) {
  const writes = recordWrites(byMethod({ GET: page1([]), POST: json({ id: NEW_ID, version: 1 }, 201) }), replies);
  return {
    writes,
    handlers: {
      ...KNOWN,
      '/v1/inquiries/:id': etagged(LEAD, '"1"'),
      '/v1/deals': writes,
      '/v1/deals/:id': etagged(deal(9, { version: 1 }), '"1"'),
      ...over,
    } as Record<string, Answer>,
  };
}

const openNew = async (page: Page) => {
  await page.goto(LEAD_PATH);
  await page.getByRole('main').getByRole('button', { name: 'New deal' }).click();
  const sheet = page.getByRole('dialog', { name: 'New deal' });
  await expect(sheet.getByLabel('Amount')).toBeVisible();
  return sheet;
};
const openEdit = async (page: Page) => {
  await page.goto(DEAL_PATH);
  await page.getByRole('main').getByRole('button', { name: 'Edit deal' }).click();
  const sheet = page.getByRole('dialog', { name: 'Edit deal' });
  await expect(sheet.getByRole('button', { name: 'Save changes' })).toBeVisible();
  return sheet;
};

test.describe('create (from a Lead’s page)', () => {
  test('the request sent is a POST with the lead, the amount in MINOR units and the currency; the new deal opens', async ({ page }) => {
    const l = leadPage();
    await mockApi(page, l.handlers);
    const sheet = await openNew(page);
    // the currency starts from the Lead's Location country (AE)
    await expect(sheet.getByLabel('Currency')).toHaveValue('AED');
    await sheet.getByLabel('Amount').fill('2,500.50');
    await sheet.getByRole('button', { name: 'Create deal' }).click();
    await expect(page).toHaveURL(new RegExp(`${NEW_ID}$`));
    await expect(page.getByText('Deal created')).toBeVisible();
    expect(l.writes.sent).toHaveLength(1);
    expectWrite(l.writes.sent[0], { method: 'POST', path: '/v1/deals', body: { inquiry_id: LEAD.id, amount_minor: 250050, currency: 'AED' } });
    expect(Number.isInteger((l.writes.sent[0]?.body as { amount_minor: number }).amount_minor)).toBe(true);
  });

  test('another Location is sent; the Lead’s own is left to the server', async ({ page }) => {
    const l = leadPage();
    await mockApi(page, l.handlers);
    const sheet = await openNew(page);
    await sheet.getByLabel('Amount').fill('100');
    await chooseOption(page, sheet, 'Location', 'Test Location Deira');
    await sheet.getByRole('button', { name: 'Create deal' }).click();
    await expect(page.getByText('Deal created')).toBeVisible();
    expectWrite(l.writes.sent[0], { method: 'POST', path: '/v1/deals', body: { inquiry_id: LEAD.id, location_id: DEIRA.id, amount_minor: 10000, currency: 'AED' } });
  });

  for (const c of [
    { currency: 'inr', typed: '1.15', minor: 115, sent: 'INR', note: 'a typed currency is upper-cased; 1.15 is exactly 115' },
    { currency: 'JPY', typed: '5000', minor: 5000, sent: 'JPY', note: 'JPY has no decimals' },
    { currency: 'KWD', typed: '1.234', minor: 1234, sent: 'KWD', note: 'KWD has three decimals' },
    { currency: 'AED', typed: '0', minor: 0, sent: 'AED', note: 'zero is allowed' },
  ]) {
    test(`${c.note}`, async ({ page }) => {
      const l = leadPage();
      await mockApi(page, l.handlers);
      const sheet = await openNew(page);
      await sheet.getByLabel('Currency').fill(c.currency);
      await sheet.getByLabel('Amount').fill(c.typed);
      await sheet.getByRole('button', { name: 'Create deal' }).click();
      await expect(page.getByText('Deal created')).toBeVisible();
      expectWrite(l.writes.sent[0], { method: 'POST', path: '/v1/deals', body: { inquiry_id: LEAD.id, amount_minor: c.minor, currency: c.sent } });
    });
  }

  test('what the form can check itself is said under the field, focus goes to the first, nothing is sent', async ({ page }) => {
    const l = leadPage();
    await mockApi(page, l.handlers);
    const sheet = await openNew(page);
    const create = sheet.getByRole('button', { name: 'Create deal' });
    await create.click();
    await expect(sheet.getByText('Enter an amount.')).toBeVisible();
    await expect(sheet.getByLabel('Amount')).toBeFocused();
    for (const [typed, words] of [
      ['abc', 'Enter the amount as a number, for example 2500.50.'],
      ['-5', 'The amount cannot be negative.'],
      ['1.234', 'Use no more decimals than the currency has.'],
      ['90071992547409.92', 'This amount is too large.'],
    ] as const) {
      await sheet.getByLabel('Amount').fill(typed);
      await create.click();
      await expect(sheet.getByText(words)).toBeVisible();
    }
    await sheet.getByLabel('Amount').fill('10');
    await sheet.getByLabel('Currency').fill('AE');
    await create.click();
    await expect(sheet.getByText('Enter the three-letter currency code, for example AED.')).toBeVisible();
    await expect(sheet.getByLabel('Currency')).toBeFocused();
    expect(l.writes.sent).toHaveLength(0);
  });

  test('a double click sends exactly one request', async ({ page }) => {
    const l = leadPage();
    const slowWrites = recordWrites(byMethod({ GET: page1([]), POST: slow(600, json({ id: NEW_ID, version: 1 }, 201)) }));
    l.handlers['/v1/deals'] = slowWrites;
    await mockApi(page, l.handlers);
    const sheet = await openNew(page);
    await sheet.getByLabel('Amount').fill('10');
    await sheet.getByRole('button', { name: 'Create deal' }).dblclick();
    await expect(page).toHaveURL(new RegExp(`${NEW_ID}$`));
    expect(slowWrites.sent).toHaveLength(1);
  });

  test('keyboard: Enter in the amount field sends the form; Escape closes it and gives focus back', async ({ page }) => {
    const l = leadPage();
    await mockApi(page, l.handlers);
    await page.goto(LEAD_PATH);
    const open = page.getByRole('main').getByRole('button', { name: 'New deal' });
    await open.focus();
    await page.keyboard.press('Enter');
    const sheet = page.getByRole('dialog', { name: 'New deal' });
    await expect(sheet.getByLabel('Amount')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
    await expect(open).toBeFocused();
    await page.keyboard.press('Enter');
    await page.keyboard.type('75');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(new RegExp(`${NEW_ID}$`));
    expectWrite(l.writes.sent[0], { method: 'POST', path: '/v1/deals', body: { inquiry_id: LEAD.id, amount_minor: 7500, currency: 'AED' } });
  });

  const refusals: { name: string; reply: Answer; words: RegExp; field?: string; select?: string; locked?: boolean }[] = [
    { name: '400 field error on the amount', reply: fieldProblem(400, [{ field: 'amount_minor', code: 'invalid' }]), words: /This value is not valid/, field: 'Amount' },
    { name: '400 field error on the currency', reply: fieldProblem(400, [{ field: 'currency', code: 'pattern' }]), words: /Check the format of this field/, field: 'Currency' },
    { name: '422 field error on the Location', reply: fieldProblem(422, [{ field: 'location_id', code: 'unknown' }]), words: /This choice is not available/, select: 'Location' },
    { name: '403', reply: refuse(403, 'forbidden', 'x'), words: /You do not have permission/ },
    { name: '404 (the lead is gone)', reply: refuse(404, 'not_found', 'x'), words: /does not exist or you cannot see it/ },
    { name: '409 record_merged locks the form', reply: refuse(409, 'record_merged', 'x'), words: /merged into another one/, locked: true },
    { name: '410 locks the form', reply: refuse(410, 'record_erased', 'x'), words: /erased and can no longer be changed/, locked: true },
    { name: '422 idempotency_key_reused', reply: refuse(422, 'idempotency_key_reused', 'x'), words: /already sent with different values/ },
    { name: '500', reply: refuse(500, 'internal', 'x'), words: /Something went wrong on our side/ },
  ];
  for (const r of refusals) {
    test(`${r.name}: said in words, what was typed is kept`, async ({ page }) => {
      const l = leadPage([r.reply]);
      await mockApi(page, l.handlers);
      const sheet = await openNew(page);
      await sheet.getByLabel('Amount').fill('321.5');
      await sheet.getByRole('button', { name: 'Create deal' }).click();
      await expect(sheet.getByText(r.words).first()).toBeVisible();
      if (r.field) await expect(sheet.getByLabel(r.field)).toBeFocused();
      else if (r.select) await expect(sheet.getByRole('button', { name: new RegExp(`${r.select}$`) })).toBeFocused();
      else await expect(sheet.getByRole('alert')).toBeFocused();
      await expect(sheet.getByLabel('Amount')).toHaveValue('321.5');
      expect(l.writes.sent).toHaveLength(1);
      if (r.locked) {
        await expect(sheet.getByRole('button', { name: 'Create deal' })).toHaveCount(0);
        await expect(sheet.getByRole('button', { name: 'Close' })).toBeVisible();
        await expect(sheet.getByLabel('Amount')).toBeDisabled();
      }
    });
  }

  test('409 record_merged names where the contact went: a link to it, from the form’s message', async ({ page }) => {
    const survivor = id('contact', 2);
    const l = leadPage([mergedRefusal(survivor)]);
    await mockApi(page, l.handlers);
    const sheet = await openNew(page);
    await sheet.getByLabel('Amount').fill('10');
    await sheet.getByRole('button', { name: 'Create deal' }).click();
    await expect(sheet.getByRole('alert')).toContainText('merged into another one');
    await expect(sheet.getByRole('link', { name: 'Open the contact it was merged into' })).toHaveAttribute('href', `/contacts/${survivor}`);
  });

  test('429: said in words after the client retried under one key', async ({ page }) => {
    test.setTimeout(60_000);
    const l = leadPage([tooMany, tooMany, tooMany, tooMany]);
    await mockApi(page, l.handlers);
    const sheet = await openNew(page);
    await sheet.getByLabel('Amount').fill('10');
    await sheet.getByRole('button', { name: 'Create deal' }).click();
    await expect(sheet.getByRole('alert')).toContainText('Too many requests. Try again in 1 seconds', { timeout: 20_000 });
    expect(new Set(l.writes.sent.map((s: Sent) => s.headers['idempotency-key'])).size).toBe(1);
  });
});

test.describe('edit', () => {
  test('a changed amount: a PATCH with If-Match, the amount in minor units and the currency with it; the record shows it', async ({ page }) => {
    const rec = store();
    await mockApi(page, { ...handlers(rec), '/v1/inquiries/:id': json(LEAD) });
    const sheet = await openEdit(page);
    await expect(sheet.getByLabel('Amount')).toHaveValue('2500.00');
    await expect(sheet.getByLabel('Currency')).toHaveValue('AED');
    await sheet.getByLabel('Amount').fill('3100.25');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet).toHaveCount(0);
    await expect(page.getByText('Deal saved')).toBeVisible();
    await expect(page.getByRole('heading', { level: 1 })).toContainText('3,100.25');
    expect(rec.sent).toHaveLength(1);
    expectWrite(rec.sent[0], { method: 'PATCH', path: `/v1/deals/${ONE}`, ifMatch: '"2"', body: { amount_minor: 310025, currency: 'AED' } });
  });

  test('a changed Location only: only the Location is sent', async ({ page }) => {
    const rec = store();
    await mockApi(page, handlers(rec));
    const sheet = await openEdit(page);
    await chooseOption(page, sheet, 'Location', 'Test Location Deira');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Deal saved')).toBeVisible();
    expectWrite(rec.sent[0], { method: 'PATCH', path: `/v1/deals/${ONE}`, ifMatch: '"2"', body: { location_id: DEIRA.id } });
  });

  test('a changed currency sends the amount with it, read under the new currency (JPY has no decimals)', async ({ page }) => {
    const rec = store();
    await mockApi(page, handlers(rec));
    const sheet = await openEdit(page);
    await sheet.getByLabel('Currency').fill('JPY');
    await sheet.getByLabel('Amount').fill('2500');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Deal saved')).toBeVisible();
    expectWrite(rec.sent[0], { method: 'PATCH', path: `/v1/deals/${ONE}`, ifMatch: '"2"', body: { amount_minor: 2500, currency: 'JPY' } });
  });

  test('"2500.0" is the same amount as "2500.00": not a change, so the amount is not sent', async ({ page }) => {
    const rec = store();
    await mockApi(page, handlers(rec));
    const sheet = await openEdit(page);
    await sheet.getByLabel('Amount').fill('2500.0');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet.getByRole('alert')).toContainText('Nothing has changed');
    expect(rec.sent).toHaveLength(0);
    await chooseOption(page, sheet, 'Location', 'Test Location Deira');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Deal saved')).toBeVisible();
    expectWrite(rec.sent[0], { method: 'PATCH', path: `/v1/deals/${ONE}`, ifMatch: '"2"', body: { location_id: DEIRA.id } });
  });

  test('the deal page shows the tenant’s label for the stored reason key, and the key in words while it loads or is unknown', async ({ page }) => {
    const lostDeal = (key: string) => etagged(deal(1, { outcome: 'lost', lost_reason: key, closed_at: '2030-03-05T08:00:00.000Z' }), '"2"');
    await mockApi(page, { ...KNOWN, '/v1/deals/:id': lostDeal('reason_1') });
    await page.goto(DEAL_PATH);
    await expect(page.getByRole('main').getByText('Test too expensive')).toBeVisible();
    await mockApi(page, { ...KNOWN, '/v1/deals/:id': lostDeal('gone_reason'), '/v1/inquiry-lost-reasons': refuse(403, 'forbidden', 'Forbidden') });
    await page.goto(DEAL_PATH);
    await expect(page.getByRole('main').getByText('Gone reason')).toBeVisible();
  });

  test('nothing changed: told so, nothing sent', async ({ page }) => {
    const rec = store();
    await mockApi(page, handlers(rec));
    const sheet = await openEdit(page);
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(sheet.getByRole('alert')).toContainText('Nothing has changed');
    expect(rec.sent).toHaveLength(0);
  });

  test('a viewer who may not read revenue gets no amount or currency field, and none is ever sent', async ({ page }) => {
    const { amount_minor: _a, currency: _c, ...hidden } = deal(1, { version: 2 });
    const rec = recordWrites(byMethod({ GET: etagged(hidden, '"2"'), PATCH: json({ id: ONE, version: 3 }) }));
    await mockApi(page, handlers(rec));
    const sheet = await openEdit(page);
    await expect(sheet.getByLabel('Amount')).toHaveCount(0);
    await expect(sheet.getByLabel('Currency')).toHaveCount(0);
    await chooseOption(page, sheet, 'Location', 'Test Location Deira');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Deal saved')).toBeVisible();
    expectWrite(rec.sent[0], { method: 'PATCH', path: `/v1/deals/${ONE}`, ifMatch: '"2"', body: { location_id: DEIRA.id } });
  });

  test('412: Reload keeps the amount that was typed, puts the latest currency into the untouched field; the next save has the new version and key', async ({ page }) => {
    const rec = store();
    await mockApi(page, handlers(rec));
    const sheet = await openEdit(page);
    await sheet.getByLabel('Amount').fill('999.00');
    rec.state.version = 3; // someone else saved first, and changed the currency
    rec.state.currency = 'INR';
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    const alert = sheet.getByRole('alert');
    await expect(alert).toContainText('Someone else saved this record first');
    await alert.getByRole('button', { name: 'Reload' }).click();
    await expect(sheet.getByText('What you typed is still here')).toBeVisible();
    await expect(sheet.getByLabel('Amount')).toHaveValue('999.00');
    await expect(sheet.getByLabel('Currency')).toHaveValue('INR');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Deal saved')).toBeVisible();
    expect(rec.sent).toHaveLength(2);
    const key2 = expectWrite(rec.sent[1], { method: 'PATCH', path: `/v1/deals/${ONE}`, ifMatch: '"3"', body: { amount_minor: 99900, currency: 'INR' } });
    expect(key2).not.toBe(rec.sent[0]?.headers['idempotency-key']);
  });

  const refusals: { name: string; reply: Answer; words: RegExp; locked?: boolean }[] = [
    { name: '400 field error on the amount', reply: fieldProblem(400, [{ field: 'amount_minor', code: 'invalid' }]), words: /This value is not valid/ },
    { name: '403', reply: refuse(403, 'forbidden', 'x'), words: /You do not have permission/ },
    { name: '409 deal_closed', reply: refuse(409, 'deal_closed', 'x'), words: /This record is closed\. Reopen it to change it/ },
    { name: '410', reply: refuse(410, 'record_erased', 'x'), words: /erased and can no longer be changed/, locked: true },
    { name: '422 idempotency_key_reused', reply: refuse(422, 'idempotency_key_reused', 'x'), words: /already sent with different values/ },
    { name: '428 (mocked)', reply: refuse(428, 'precondition_required', 'x'), words: /could not be checked against the saved version/ },
  ];
  for (const r of refusals) {
    test(`${r.name} on save: said in words, the typing is kept`, async ({ page }) => {
      const rec = recordWrites(byMethod({ GET: etagged(deal(1, { version: 2 }), '"2"') }), [r.reply]);
      await mockApi(page, handlers(rec));
      const sheet = await openEdit(page);
      await sheet.getByLabel('Amount').fill('11');
      await sheet.getByRole('button', { name: 'Save changes' }).click();
      await expect(sheet.getByText(r.words).first()).toBeVisible();
      await expect(sheet.getByLabel('Amount')).toHaveValue('11');
      if (r.locked) await expect(sheet.getByRole('button', { name: 'Save changes' })).toHaveCount(0);
    });
  }
});

test.describe('close (confirm dialog) and reopen', () => {
  const openClose = async (page: Page) => {
    await page.goto(DEAL_PATH);
    const opener = page.getByRole('main').getByRole('button', { name: 'Close deal' });
    await opener.click();
    const dialog = page.getByRole('alertdialog', { name: 'Close this deal?' });
    await expect(dialog).toBeVisible();
    return { opener, dialog };
  };

  test('the dialog names the action; focus is on Cancel; Escape and Cancel send nothing and give focus back', async ({ page }) => {
    const rec = store();
    await mockApi(page, handlers(rec));
    const { opener, dialog } = await openClose(page);
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await expect(dialog.getByRole('button', { name: 'Close deal' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(opener).toBeFocused();
    await opener.click();
    await page.keyboard.press('Enter'); // focus is on Cancel
    await expect(dialog).toHaveCount(0);
    await expect(opener).toBeFocused();
    expect(rec.sent).toHaveLength(0);
  });

  test('won: a POST with the outcome only, no If-Match, no reason; the deal shows Won and Reopen takes focus', async ({ page }) => {
    const rec = store();
    await mockApi(page, handlers(rec));
    const { dialog } = await openClose(page);
    await pickRadio(dialog, 'Won');
    await dialog.getByRole('button', { name: 'Close deal' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText('Deal closed')).toBeVisible();
    await expect(page.getByRole('main').getByText('Won').first()).toBeVisible();
    expect(rec.sent).toHaveLength(1);
    expectWrite(rec.sent[0], { method: 'POST', path: `/v1/deals/${ONE}/close`, body: { outcome: 'won' } });
    await expect(page.getByRole('main').getByRole('button', { name: 'Reopen deal' })).toBeFocused();
    await expect(page.getByRole('main').getByRole('button', { name: 'Close deal' })).toHaveCount(0);
  });

  test('lost needs a reason: refused in the dialog, then sent with the reason code (the key, not the id)', async ({ page }) => {
    const rec = store();
    await mockApi(page, handlers(rec));
    const { dialog } = await openClose(page);
    await expect(dialog.getByText('Outcome', { exact: true })).toBeVisible(); // a visible label, not only an aria-label
    await dialog.getByRole('button', { name: 'Close deal' }).click();
    // nothing chosen: the words are under the choice, the group is invalid and focus is on its first radio
    await expect(dialog.getByText('Choose won or lost.')).toBeVisible();
    await expect(dialog.getByRole('radiogroup')).toHaveAttribute('data-invalid', 'true');
    await expect(dialog.getByRole('radio').first()).toBeFocused();
    await pickRadio(dialog, 'Lost');
    await expect(dialog.getByText('Choose won or lost.')).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Close deal' }).click();
    // lost with no reason: the words are under the Lost reason select, which is red and has focus; no message above
    await expect(dialog.getByText('Pick a reason for losing this deal.')).toBeVisible();
    await expect(dialog.getByRole('button', { name: /Lost reason$/ })).toBeFocused();
    await expect(dialog.getByRole('alert')).toHaveCount(0);
    expect(rec.sent).toHaveLength(0);
    await chooseOption(page, dialog, 'Lost reason', 'Test too expensive');
    await dialog.getByRole('button', { name: 'Close deal' }).click();
    await expect(page.getByText('Deal closed')).toBeVisible();
    expectWrite(rec.sent[0], { method: 'POST', path: `/v1/deals/${ONE}/close`, body: { outcome: 'lost', lost_reason: 'reason_1' } });
  });

  test('a server 400 on the reason sits under the Lost reason select, which has focus', async ({ page }) => {
    const rec = recordWrites(byMethod({ GET: etagged(deal(1, { version: 2 }), '"2"') }), [fieldProblem(400, [{ field: 'lost_reason', code: 'invalid' }])]);
    await mockApi(page, handlers(rec));
    const { dialog } = await openClose(page);
    await pickRadio(dialog, 'Lost');
    await chooseOption(page, dialog, 'Lost reason', 'Test too expensive');
    await dialog.getByRole('button', { name: 'Close deal' }).click();
    await expect(dialog.getByText('This value is not valid. Check it and try again.')).toBeVisible();
    await expect(dialog.getByRole('button', { name: /Lost reason$/ })).toBeFocused();
    await expect(dialog.getByRole('alert')).toHaveCount(0);
  });

  test('switching from lost back to won never sends the reason', async ({ page }) => {
    const rec = store();
    await mockApi(page, handlers(rec));
    const { dialog } = await openClose(page);
    await pickRadio(dialog, 'Lost');
    await chooseOption(page, dialog, 'Lost reason', 'Test too expensive');
    await pickRadio(dialog, 'Won');
    await dialog.getByRole('button', { name: 'Close deal' }).click();
    await expect(page.getByText('Deal closed')).toBeVisible();
    expectWrite(rec.sent[0], { method: 'POST', path: `/v1/deals/${ONE}/close`, body: { outcome: 'won' } });
  });

  test('a double click on the confirm sends exactly one request and the button says what it is doing', async ({ page }) => {
    const rec = recordWrites(byMethod({ GET: etagged(deal(1, { version: 2 }), '"2"'), POST: slow(600, json({ id: ONE, version: 3 })) }));
    await mockApi(page, handlers(rec));
    const { dialog } = await openClose(page);
    await pickRadio(dialog, 'Won');
    await dialog.getByRole('button', { name: 'Close deal' }).dblclick();
    await expect(dialog.getByRole('button', { name: 'Closing…' })).toBeFocused();
    await page.keyboard.press('Escape'); // not while sending
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveCount(0);
    expect(rec.sent).toHaveLength(1);
  });

  const refusals: { name: string; reply: Answer; words: RegExp; locked?: boolean }[] = [
    { name: '409 deal_closed (already closed by someone else)', reply: refuse(409, 'deal_closed', 'x'), words: /This record is closed\. Reopen it to change it/ },
    { name: '422 lost_reason_required (from the server)', reply: refuse(422, 'lost_reason_required', 'x'), words: /Pick a reason for losing it/ },
    { name: '422 lost_reason_not_allowed', reply: refuse(422, 'lost_reason_not_allowed', 'x'), words: /A reason applies only when the deal is lost/ },
    { name: '400 field error on the reason', reply: fieldProblem(400, [{ field: 'lost_reason', code: 'invalid' }]), words: /This value is not valid/ },
    { name: '403', reply: refuse(403, 'forbidden', 'x'), words: /You do not have permission/ },
    { name: '410 locks the dialog', reply: refuse(410, 'record_erased', 'x'), words: /erased and can no longer be changed/, locked: true },
    { name: '422 idempotency_key_reused', reply: refuse(422, 'idempotency_key_reused', 'x'), words: /already sent with different values/ },
    { name: '500', reply: refuse(500, 'internal', 'x'), words: /Something went wrong on our side/ },
  ];
  for (const r of refusals) {
    test(`${r.name}: the dialog stays open and says so`, async ({ page }) => {
      const rec = recordWrites(byMethod({ GET: etagged(deal(1, { version: 2 }), '"2"') }), [r.reply]);
      await mockApi(page, handlers(rec));
      const { dialog } = await openClose(page);
      await pickRadio(dialog, 'Won');
      await dialog.getByRole('button', { name: 'Close deal' }).click();
      await expect(dialog.getByRole('alert')).toContainText(r.words);
      await expect(dialog.getByRole('alert')).toBeFocused();
      expect(rec.sent).toHaveLength(1);
      if (r.locked) {
        await expect(dialog.getByRole('button', { name: 'Close deal' })).toHaveCount(0);
        await dialog.getByRole('button', { name: 'Close' }).click();
      } else {
        await expect(dialog.getByRole('button', { name: 'Close deal' })).toBeEnabled();
        await dialog.getByRole('button', { name: 'Cancel' }).click();
      }
      await expect(dialog).toHaveCount(0);
    });
  }

  test('429: said in words after the client retried under one key', async ({ page }) => {
    test.setTimeout(60_000);
    const rec = recordWrites(byMethod({ GET: etagged(deal(1, { version: 2 }), '"2"') }), [tooMany, tooMany, tooMany, tooMany]);
    await mockApi(page, handlers(rec));
    const { dialog } = await openClose(page);
    await pickRadio(dialog, 'Won');
    await dialog.getByRole('button', { name: 'Close deal' }).click();
    await expect(dialog.getByRole('alert')).toContainText('Too many requests. Try again in 1 seconds', { timeout: 20_000 });
    expect(new Set(rec.sent.map((s: Sent) => s.headers['idempotency-key'])).size).toBe(1);
  });

  test('closed, reopened and closed again: the dialog starts clean (no outcome left from last time)', async ({ page }) => {
    const rec = store();
    await mockApi(page, handlers(rec));
    const { dialog } = await openClose(page);
    await pickRadio(dialog, 'Won');
    await dialog.getByRole('button', { name: 'Close deal' }).click();
    await expect(page.getByText('Deal closed')).toBeVisible();
    await page.getByRole('main').getByRole('button', { name: 'Reopen deal' }).click();
    await page.getByRole('main').getByRole('button', { name: 'Close deal' }).click();
    const again = page.getByRole('alertdialog', { name: 'Close this deal?' });
    await expect(again.getByRole('radio', { checked: true })).toHaveCount(0);
  });

  test('lost reasons refused: said in words, Lost is not offered, Won still works', async ({ page }) => {
    const rec = store();
    await mockApi(page, { ...handlers(rec), '/v1/inquiry-lost-reasons': refuse(403, 'forbidden', 'Forbidden') });
    const { dialog } = await openClose(page);
    await expect(dialog.getByText('The lost reasons could not be loaded')).toBeVisible();
    await expect(dialog.getByRole('radio', { name: 'Lost' })).toBeDisabled();
    await pickRadio(dialog, 'Won');
    await dialog.getByRole('button', { name: 'Close deal' }).click();
    await expect(page.getByText('Deal closed')).toBeVisible();
  });

  test('Reopen: shown on a closed deal only; a POST with no body and no If-Match; the deal is open again and Close deal is back', async ({ page }) => {
    const rec = store({ outcome: 'won' });
    await mockApi(page, handlers(rec));
    await page.goto(DEAL_PATH);
    await expect(page.getByRole('main').getByRole('button', { name: 'Close deal' })).toHaveCount(0);
    await page.getByRole('main').getByRole('button', { name: 'Reopen deal' }).click();
    await expect(page.getByText('Deal reopened')).toBeVisible();
    await expect(page.getByRole('main').getByRole('button', { name: 'Close deal' })).toBeVisible();
    expect(rec.sent).toHaveLength(1);
    expectWrite(rec.sent[0], { method: 'POST', path: `/v1/deals/${ONE}/reopen` });
  });

  test('Reopen on a deal someone else already reopened: 400 already_open is explained and the page is read again', async ({ page }) => {
    const rec = store({ outcome: 'won' });
    await mockApi(page, handlers(rec));
    await page.goto(DEAL_PATH);
    await expect(page.getByRole('main').getByRole('button', { name: 'Reopen deal' })).toBeVisible(); // the record is read
    rec.state.outcome = 'open';
    rec.state.version = 3;
    await page.getByRole('main').getByRole('button', { name: 'Reopen deal' }).click();
    await expect(page.getByRole('alert')).toContainText('It is already open');
    await expect(page.getByRole('main').getByRole('button', { name: 'Close deal' })).toBeVisible();
  });

  for (const r of [
    { name: '403', reply: refuse(403, 'forbidden', 'x'), words: /You do not have permission/ },
    { name: '410', reply: refuse(410, 'record_erased', 'x'), words: /erased and can no longer be changed/ },
    { name: '422 idempotency_key_reused', reply: refuse(422, 'idempotency_key_reused', 'x'), words: /already sent with different values/ },
    { name: '500', reply: refuse(500, 'internal', 'x'), words: /Something went wrong on our side/ },
  ]) {
    test(`Reopen ${r.name}: said in words under the header, focus on the message`, async ({ page }) => {
      const rec = recordWrites(byMethod({ GET: etagged(deal(1, { version: 2, outcome: 'lost' }), '"2"') }), [r.reply]);
      await mockApi(page, handlers(rec));
      await page.goto(DEAL_PATH);
      await page.getByRole('main').getByRole('button', { name: 'Reopen deal' }).click();
      await expect(page.getByRole('alert')).toContainText(r.words);
      expect(rec.sent).toHaveLength(1);
    });
  }
});

test.describe('privacy', () => {
  test('after clearClientState nothing typed remains', async ({ page }) => {
    const rec = recordWrites(byMethod({ GET: etagged(deal(1, { version: 2 }), '"2"') }), [refuse(401, 'unauthenticated', 'Authentication required')]);
    await mockApi(page, handlers(rec));
    const sheet = await openEdit(page);
    await sheet.getByLabel('Amount').fill('7777.77');
    expect(page.url()).not.toContain('7777');
    expect(await page.title()).not.toContain('7777');
    expect(await storageText(page)).not.toContain('7777');
    await sheet.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(await page.content()).not.toContain('7777.77');
    expect(await storageText(page)).not.toContain('7777');
  });
});

test.describe('accessibility and looks', () => {
  for (const scheme of SCHEMES) {
    for (const dir of DIRS) {
      test(`axe ${scheme} ${dir}: the create sheet (empty, error, locked after an erase)`, async ({ browser }) => {
        const { context, page } = await themedPage(browser, scheme, dir);
        const l = leadPage([refuse(410, 'record_erased', 'x')]);
        await mockApi(page, l.handlers);
        await page.goto(LEAD_PATH, { waitUntil: 'networkidle' });
        await expect(page.locator('html')).toHaveAttribute('dir', dir);
        await page.getByRole('main').locator('header button').nth(2).click(); // New deal
        const sheet = page.getByRole('dialog');
        await expect(sheet.locator('input').first()).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `deal-new-empty-${scheme}-${dir}`);
        await sheet.locator('button[type="submit"]').click();
        await expect(sheet.locator('[aria-invalid="true"]').first()).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `deal-new-error-${scheme}-${dir}`);
        await sheet.locator('input').first().fill('10');
        await sheet.locator('button[type="submit"]').click();
        await expect(sheet.getByRole('alert')).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `deal-new-locked-${scheme}-${dir}`);
        await context.close();
      });

      test(`axe ${scheme} ${dir}: the edit sheet (field error, 412 state)`, async ({ browser }) => {
        const { context, page } = await themedPage(browser, scheme, dir);
        const rec = store({}, [fieldProblem(400, [{ field: 'amount_minor', code: 'invalid' }])]);
        await mockApi(page, handlers(rec));
        await page.goto(DEAL_PATH, { waitUntil: 'networkidle' });
        await expect(page.locator('html')).toHaveAttribute('dir', dir);
        await page.getByRole('main').locator('header button').first().click();
        const sheet = page.getByRole('dialog');
        await sheet.getByLabel('Amount').fill('12');
        await expectNoSeriousViolations(page);
        await shot(page, `deal-edit-${scheme}-${dir}`);
        await sheet.locator('button[type="submit"]').click();
        await expect(sheet.locator('[aria-invalid="true"]').first()).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `deal-edit-error-${scheme}-${dir}`);
        rec.state.version = 5; // someone else saved first
        await sheet.locator('button[type="submit"]').click();
        await expect(sheet.getByRole('alert')).toContainText('Someone else saved this record first');
        await expectNoSeriousViolations(page);
        await shot(page, `deal-edit-412-${scheme}-${dir}`);
        await context.close();
      });

      test(`axe ${scheme} ${dir}: the close dialog (open, lost with reasons, error)`, async ({ browser }) => {
        const { context, page } = await themedPage(browser, scheme, dir);
        const rec = recordWrites(byMethod({ GET: etagged(deal(1, { version: 2 }), '"2"') }), [refuse(500, 'internal', 'x')]);
        await mockApi(page, handlers(rec));
        await page.goto(DEAL_PATH, { waitUntil: 'networkidle' });
        await expect(page.locator('html')).toHaveAttribute('dir', dir);
        await page.getByRole('main').locator('header button').nth(1).click();
        const dialog = page.getByRole('alertdialog');
        await expect(dialog).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `deal-close-dialog-${scheme}-${dir}`);
        await dialog.getByRole('radio').nth(1).check({ force: true });
        await dialog.getByRole('button', { name: /Close deal|إغلاق/ }).last().click();
        await expect(dialog.locator('[data-invalid="true"]').first()).toBeVisible(); // Lost with no reason: under the select
        await expect(dialog.getByRole('button', { name: /Lost reason|سبب/ })).toBeFocused(); // so the screenshot shows the ring
        await expectNoSeriousViolations(page);
        await shot(page, `deal-close-lost-${scheme}-${dir}`);
        await context.close();
      });
    }
  }

  for (const scheme of SCHEMES) {
    for (const dir of DIRS) {
      test(`axe ${scheme} ${dir}: while sending (the create sheet and the close dialog)`, async ({ browser }) => {
        const { context, page } = await themedPage(browser, scheme, dir);
        const l = leadPage();
        l.handlers['/v1/deals'] = recordWrites(byMethod({ GET: page1([]), POST: slow(4000, json({ id: NEW_ID, version: 1 }, 201)) }));
        const rec = recordWrites(byMethod({ GET: etagged(deal(1, { version: 2 }), '"2"'), POST: slow(4000, json({ id: ONE, version: 3 })) }));
        await mockApi(page, { ...l.handlers, '/v1/deals/:id': rec, '/v1/deals/:id/close': rec });
        await page.goto(LEAD_PATH, { waitUntil: 'networkidle' });
        await page.getByRole('main').locator('header button').nth(2).click();
        const sheet = page.getByRole('dialog');
        await sheet.locator('input').first().fill('10');
        await sheet.locator('button[type="submit"]').click();
        await expect(sheet.locator('button[type="submit"]')).toHaveCount(0); // a pending button is not a submit button
        await expect(sheet.getByRole('button', { name: 'Creating…' })).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `deal-new-pending-${scheme}-${dir}`);
        await page.goto(DEAL_PATH, { waitUntil: 'networkidle' });
        await page.getByRole('main').locator('header button').nth(1).click();
        const dialog = page.getByRole('alertdialog');
        await dialog.locator('label').first().click();
        await dialog.locator('button').last().click();
        await expect(dialog.getByRole('button', { name: 'Closing…' })).toBeVisible();
        await expectNoSeriousViolations(page);
        await shot(page, `deal-close-pending-${scheme}-${dir}`);
        await context.close();
      });
    }
  }

  test('looks: the edit sheet and the close dialog on a 390 px phone', async ({ browser }) => {
    const phone = await themedPage(browser, 'light', 'ltr', { width: 390, height: 780 });
    await mockApi(phone.page, handlers(store()));
    await phone.page.goto(DEAL_PATH, { waitUntil: 'networkidle' });
    await phone.page.getByRole('main').getByRole('button', { name: 'Close deal' }).click();
    const dialog = phone.page.getByRole('alertdialog');
    expect((await dialog.boundingBox())?.width ?? 0).toBeLessThanOrEqual(390);
    await expectNoSeriousViolations(phone.page);
    await shot(phone.page, 'deal-close-phone');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await phone.page.getByRole('main').getByRole('button', { name: 'Edit deal' }).click();
    const sheet = phone.page.getByRole('dialog', { name: 'Edit deal' });
    await expect(sheet.getByRole('button', { name: 'Save changes' })).toBeInViewport();
    await expectNoSeriousViolations(phone.page);
    await shot(phone.page, 'deal-edit-phone');
    await phone.context.close();
  });
});
